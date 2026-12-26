import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { delimiter, dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { claudeConversation, isolatedClaudeEnv, scriptedModel } from "../../../test/plugin/claude-driver.mjs";
import { offlineCase } from "../../../test/plugin/offline-case.mjs";
import { localFixture } from "../../../test/plugin/transport-fixture.mjs";
import { openControlStore } from "../../cloud/src/control-store.mjs";
import { feedbackPolicyVersion } from "../../cloud/src/feedback-api.mjs";
import { callFeedback } from "../../cloud/src/feedback-client.mjs";
import { tokenHash } from "../../cloud/src/google.mjs";
import { createCloudServer, sessionCookieName } from "../../cloud/src/server.mjs";
import { close, fakeGoogle } from "../../cloud/test/fake-google.mjs";
import { demoPng } from "../../cloud/test/feedback-image-fixture.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const plugin = join(root, "plugins/hifabu");
const maker = join(plugin, "bin/hifabu");
const makerEntry = join(plugin, "lib", "hifabu.mjs");
const runMaker = (exec, args, options) => process.platform === "win32"
  ? exec(process.execPath, [makerEntry, ...args], options)
  : exec(maker, args, options);
const refs = join("skills", "handoff", "references");
const version = JSON.parse(readFileSync(join(plugin, ".claude-plugin/plugin.json"))).version;
const realClaude = process.env.GITHUB_ACTIONS !== "true" && process.env.PATH?.split(delimiter)
  .map((entry) => join(entry, "claude"))
  .find((path) => { try { accessSync(path, constants.X_OK); return true; } catch { return false; } });

const pretty = (value) => JSON.stringify(value, null, 2) + "\n";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const tool = (name, input) => ({ name, input });
const read = (path) => tool("Read", { file_path: path });
const skill = tool("Skill", { skill: "hifabu:handoff" });
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
const observed = (trace, regex) => trace.tools.some(({ input }) => regex.test(input.command ?? ""));

function feedbackRunner(fixture, directory, origin, token, entry = makerEntry) {
  const env = { ...process.env, HIFABU_DEVICE_TOKEN: token ?? "", HIFABU_ORIGIN: origin };
  return async (args, input) => {
    const child = fixture.spawn(process.execPath, [entry, "--data", join(directory, "maker"),
      "--offline", "user-feedback", ...args, "--json"], { env });
    const output = text(child.stdout);
    const errors = text(child.stderr);
    const closed = once(child, "close");
    child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
    const [stdout, stderr, [code]] = await Promise.all([output, errors, closed]);
    const data = JSON.parse(stdout);
    assert.equal(code, data.ok ? 0 : 1, stderr);
    return data;
  };
}

test("ACC-userfb-submit-01—05: packaged feedback uses short receipts, retry, privacy and real loopback progress", { timeout: 30_000 }, async (t) => {
  const fixture = offlineCase(t);
  const directory = fixture.temp();
  let entry = makerEntry;
  if (process.platform !== "win32") {
    const output = join(directory, "release");
    const installed = join(directory, "installed");
    await fixture.exec(process.execPath, [join(root, "deploy/hifabu/publish-plugin.mjs"), "--dry-run", "--output-dir", output], {
      env: { ...process.env, HOME: directory, GIT_ALLOW_PROTOCOL: "" },
    });
    await fixture.exec("unzip", ["-q", join(output, `hifabu-${version}.zip`), "-d", installed]);
    entry = join(installed, "lib", "hifabu.mjs");
    assert.ok(existsSync(join(installed, "lib", "user-feedback.mjs")));
    assert.deepEqual(readFileSync(join(installed, "lib", "maker-stats.mjs")), readFileSync(join(plugin, "lib", "maker-stats.mjs")));
    assert.deepEqual(readFileSync(join(installed, "lib", "plugin-update.mjs")), readFileSync(join(plugin, "lib", "plugin-update.mjs")));
  }
  const dataDir = join(directory, "cloud");
  const requests = [];
  const submissions = [];
  let service;
  let lostReceipt = true;
  let failImage = true;
  let legacy = false;
  let withoutDisplayId = false;
  const listener = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    requests.push([req.method, url.pathname, url.searchParams.get("position")]);
    if (legacy === "blocked") {
      req.resume();
      res.writeHead(404, { "Content-Type": "text/html" });
      res.end("<html>演示网关未开放</html>");
      return;
    }
    if (legacy || (failImage && url.searchParams.get("position") === "2")) {
      req.resume();
      res.writeHead(legacy ? 404 : 503, { "Content-Type": "application/json" });
      res.end(JSON.stringify(legacy ? { error_code: "not_found", message: "演示旧服务" }
        : { error_code: "feedback_image_failed", message: "演示截图暂存失败" }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/feedback") {
      const chunks = [];
      req.on("data", (part) => chunks.push(part));
      req.on("end", () => submissions.push(JSON.parse(Buffer.concat(chunks))));
      if (lostReceipt) {
        lostReceipt = false;
        res.end = () => res.destroy();
      }
    }
    if (withoutDisplayId) {
      const end = res.end.bind(res);
      res.end = (body, ...args) => {
        const data = JSON.parse(body);
        delete data.displayId;
        return end(JSON.stringify(data), ...args);
      };
    }
    service.emit("request", req, res);
  });
  await fixture.listen(listener, "feedback loopback service");
  const origin = `http://127.0.0.1:${listener.address().port}`;
  const google = await fakeGoogle(Date.now);
  fixture.defer(() => close(google.server));
  const start = (policy = feedbackPolicyVersion) => createCloudServer({
    origin, dataDir, google: google.config, ownerEmail: "owner@example.test",
    feedbackPolicyVersion: policy, feedbackQuotas: { burstCount: 2 },
  });
  service = start();
  fixture.defer(() => service.emit("close"));
  const store = openControlStore(join(dataDir, "control.db"));
  fixture.defer(() => store.close());
  const owner = store.signIn({ provider: "google", subject: "owner", email: "owner@example.test" });
  const alice = store.signIn({ provider: "google", subject: "maker", email: "maker@example.test" });
  const token = randomBytes(32).toString("base64url");
  store.addMachine(alice.user.id, { name: "演示工作台", role: "maker", refreshTokenHash: tokenHash(token) });
  const run = feedbackRunner(fixture, directory, origin, token, entry);
  const anonymous = feedbackRunner(fixture, directory, origin, undefined, entry);
  const admin = (operation, args) => callFeedback(origin, "feedback.admin." + operation, args, {
    Cookie: `${sessionCookieName}=${owner.token}`,
  });
  const files = ["演示一.png", "演示二.png", "未选择.png"].map((name) => join(directory, name));
  for (const path of files) writeFileSync(path, demoPng());
  const input = { title: "演示标题", body: "演示第一行\n演示第二行", files: files.slice(0, 2) };
  const preview = await run(["preview"], input);
  assert.equal(preview.ok, true, JSON.stringify(preview.error));
  assert.deepEqual(preview.payload, {
    clientId: preview.draftId, policyVersion: feedbackPolicyVersion, expectedImages: 2,
    body: input.title + "\n\n" + input.body, environment: { pluginVersion: version, os: process.platform },
  });
  assert.deepEqual(preview.images.map(({ path }) => path), input.files);
  assert.match(preview.notice, /会发给 Hifabu，由 Hifabu 的人查看/);
  assert.match(preview.notice, /不会把这些反馈材料交给 AI 模型/);
  assert.match(preview.imageNotice, /不想给人看的内容/);
  const cancelled = await run(["preview"], { body: "演示撤销草稿" });
  assert.equal((await run(["cancel", cancelled.draftId])).cancelled, true);
  assert.equal((await run(["send", cancelled.draftId])).error.code, "feedback_draft_not_found");
  assert.equal((await anonymous(["send", preview.draftId])).error.code, "feedback_login_required");
  assert.deepEqual(requests, []);
  const send = () => run(["send", preview.draftId]);
  const outage = await send();
  assert.equal(outage.error.code, "feedback_unreachable");
  assert.match(outage.error.hint, new RegExp(preview.draftId));
  assert.deepEqual((await run(["preview", preview.draftId])).payload, preview.payload);

  const partial = await send();
  assert.equal(partial.id, "F-1");
  assert.equal(partial.displayId, "maker-F-1");
  assert.equal(partial.status, "received");
  assert.deepEqual(partial.missingImages.map(({ position, name, code }) => [position, name, code]), [
    [2, "演示二.png", "feedback_image_failed"],
  ]);
  assert.match(partial.retry, /补传/);
  assert.match(partial.nextStep, /account\/feedback/);
  failImage = false;
  const complete = await send();
  assert.equal(complete.id, partial.id);
  assert.deepEqual(complete.missingImages, []);
  assert.equal((await send()).id, complete.id);
  assert.equal((await anonymous(["preview", preview.draftId])).displayId, undefined);
  assert.deepEqual(submissions, [preview.payload, preview.payload, preview.payload]);
  assert.deepEqual(requests.filter(([, path]) => path.endsWith("/images")).map(([, path, position]) => [path, position]),
    [["/api/feedback/F-1/images", "1"], ["/api/feedback/F-1/images", "2"], ["/api/feedback/F-1/images", "2"]]);
  const own = await run(["list", "--limit", "1", "--offset", "0"]);
  assert.deepEqual(own.feedback.map(({ id }) => id), ["F-1"]);
  assert.equal(own.feedback[0].displayId, "maker-F-1");
  const alias = "任意/前缀-x-F-9-" + complete.id;
  assert.equal((await run(["show", alias])).displayId, "maker-F-1");
  assert.equal(requests.at(-1)[1], "/api/feedback/F-1");
  await admin("ask", { id: complete.id, revision: 1, body: "请补充演示版本" });
  const beforeReply = await run(["show", complete.id]);
  assert.equal(beforeReply.status, "needs_info");
  assert.equal(beforeReply.messages[0].body, "请补充演示版本");
  const reply = await run(["preview"], { operation: "reply", id: alias,
    revision: beforeReply.revision, round: beforeReply.activeRound, body: "演示补充", files: [files[2]] });
  assert.equal(reply.payload.id, complete.id);
  assert.equal((await run(["show", complete.id])).status, "needs_info");
  assert.equal((await run(["send", reply.draftId])).id, complete.id);
  assert.equal((await run(["show", complete.id])).messages.at(-1).body, "演示补充");
  const erase = await run(["preview"], { operation: "erase", id: complete.id });
  assert.match(erase.notice, /不能恢复/);
  assert.equal((await run(["send", erase.draftId])).erased, true);
  assert.equal((await run(["show", complete.id])).body, null);

  const another = await run(["preview"], { body: "演示第二条" });
  withoutDisplayId = true;
  const next = await run(["send", another.draftId]);
  assert.equal(next.id, "F-2");
  assert.equal(next.displayId, undefined);
  const oldDetail = await run(["show", next.id]);
  assert.equal(oldDetail.id, next.id);
  assert.equal(oldDetail.displayId, undefined);
  withoutDisplayId = false;
  const withdraw = await run(["preview"], { operation: "withdraw", id: "wrong-" + next.id, revision: 1 });
  assert.equal((await run(["send", withdraw.draftId])).withdrawn, true);
  assert.equal((await run(["show", "F-2"])).error.code, "feedback_not_found");
  const waiting = await run(["preview"], { body: "演示保留的文字" });
  const retry = () => run(["send", waiting.draftId]);
  const limited = await retry();
  assert.equal(limited.error.code, "feedback_rate_limited");
  assert.match(limited.error.hint, /后可重试/);
  assert.equal((await run(["preview", waiting.draftId])).payload.body, "演示保留的文字");
  const oversized = await run(["preview"], { body: "例".repeat(4001) });
  assert.equal(oversized.error.code, "feedback_too_large");
  service.emit("close");
  service = start("");
  assert.equal((await retry()).error.code, "feedback_closed");
  legacy = true;
  assert.equal((await retry()).error.code, "feedback_service_outdated");
  legacy = "blocked";
  const previous = requests.length;
  const blocked = await retry();
  assert.equal(requests.length, previous + 1);
  assert.equal(blocked.error.code, "feedback_closed");
  assert.match(blocked.error.message, /提问题的功能还没开放/);
  assert.match(blocked.error.hint, /开放后/);
  assert.equal((await run(["preview", waiting.draftId])).payload.body, "演示保留的文字");
});

test("ACC-userfb-plugin-01: offline screenshot selection rejects directories, links and replacement", { timeout: 30_000 }, async (t) => {
  const fixture = offlineCase(t);
  const directory = fixture.temp();
  const outside = join(directory, "outside");
  mkdirSync(outside);
  const project = join(directory, "project");
  mkdirSync(project);
  const screenshot = join(project, "演示.png");
  const link = join(project, "linked");
  writeFileSync(screenshot, demoPng());
  writeFileSync(join(outside, "演示.png"), demoPng());
  symlinkSync(outside, link, "junction");
  let requests = 0;
  const listener = createServer((_, res) => { requests++; res.end("{}"); });
  await fixture.listen(listener, "no upload observer");
  const run = feedbackRunner(fixture, directory, `http://127.0.0.1:${listener.address().port}`, "a".repeat(43));
  const choose = (file) => run(["preview"], { body: "演示截图", files: [file] });
  assert.equal((await choose(outside)).error.code, "feedback_image_rejected");
  assert.equal((await choose(join(link, "演示.png"))).error.code, "feedback_image_rejected");
  const large = join(project, "大图.png");
  writeFileSync(large, demoPng());
  truncateSync(large, 4 * 1024 ** 2 + 1);
  assert.match((await choose(large)).error.message, /超过 4 MiB/);
  const preview = await choose(screenshot);
  assert.equal(preview.ok, true, JSON.stringify(preview.error));
  const original = screenshot + ".old";
  renameSync(screenshot, original);
  writeFileSync(screenshot, readFileSync(original));
  assert.equal((await run(["send", preview.draftId])).error.code, "feedback_image_changed");
  assert.equal(requests, 0);
});

test("ACC-userfb-submit-06: product requests and published-work questions have disjoint skill triggers", () => {
  const products = ["提个问题", "我有个需求", "给 Hifabu 报个故障", "我想建议一个功能", "反馈 F-21 到哪了"];
  const stats = ["那期比平时高还是低", "按涨粉排序", "评论区在问什么", "这期播放有多少", "哪期收藏率最高"];
  const load = (name) => readFileSync(join(plugin, "skills", name, "SKILL.md"), "utf8");
  const examples = (skill) => skill.match(/^when_to_use: ([^。]+)/m)[1];
  const productSkill = load("user-feedback");
  const statsSkill = load("feedback");
  assert.match(productSkill, /^name: user-feedback$/m);
  assert.match(statsSkill, /^name: feedback$/m);
  for (const [skill, phrase] of [[productSkill, products], [statsSkill, stats]]) {
    const other = skill === productSkill ? statsSkill : productSkill;
    for (const question of phrase) {
      assert.ok(examples(skill).includes(`「${question}」`), question);
      assert.ok(!examples(other).includes(`「${question}」`), question);
    }
  }
  assert.match(productSkill, /用户看到这份预览、明确同意后才发送/);
  assert.match(productSkill, /没有可用的本地文件路径，让用户通过宿主选文件/);
  assert.match(statsSkill, /hifabu .* stats feedback --json/);
});

test("ACC-plugin-v2-03: scan bounds metadata by type and modification time", { timeout: 30_000 }, async (t) => {
  const { exec, temp } = offlineCase(t);
  const folder = temp();
  for (const name of [".git", ".hidden", "node_modules", "media"]) {
    mkdirSync(join(folder, name));
    writeFileSync(join(folder, name, "bad.mp4"), "unread");
  }
  const media = join(folder, "media");
  rmSync(join(media, "bad.mp4"));
  for (let index = 0; index <= 100; index++) {
    const path = join(media, `video-${index}.MP4`);
    writeFileSync(path, "should not read me", { mode: 0 });
    utimesSync(path, index + 1, index + 1);
  }
  writeFileSync(join(media, "cover.png"), "cover");
  writeFileSync(join(media, "copy.md"), "copy");
  writeFileSync(join(media, "secret.json"), "outside inventory");
  symlinkSync(join(media, "video-100.MP4"), join(folder, "linked.mp4"));
  const run = (path) => runMaker(exec, ["scan", path, "--json", "--offline", "--data", join(folder, "maker")]);
  const scanned = await run(folder);
  const { root: found, files, truncated } = JSON.parse(scanned.stdout);
  assert.equal(found, folder);
  assert.equal(truncated, true);
  assert.equal(files.length, 102);
  const videos = files.filter(({ kind }) => kind === "video");
  assert.equal(videos[0].path, "media/video-100.MP4");
  assert.equal(videos.at(-1).path, "media/video-1.MP4");
  assert.deepEqual(Object.keys(videos[0]).sort(), ["kind", "mtimeMs", "path"]);
  await assert.rejects(run(join(folder, "missing")), ({ code, stdout }) => {
    assert.equal(code, 1);
    assert.equal(JSON.parse(stdout).error.code, "scan_failed");
    return true;
  });
});

test("ACC-plugin-v2-01: runtime surface and on-demand skill references", { timeout: 30_000 }, () => {
  const contents = readFileSync(join(plugin, "skills/handoff/SKILL.md"), "utf8");
  assert.ok(contents.trimEnd().split("\n").length <= 120);
  const [description, trigger] = ["description", "when_to_use"].map((key) => contents.match(new RegExp("^" + key + ": (.+)$", "m"))[1]);
  assert.ok(description.length + trigger.length <= 1536);
  assert.match(contents, /^allowed-tools: Bash\(hifabu \*\) Read Glob Grep$/m);
  for (const doc of ["project-setup", "copy", "status", "errors", "setup"]) {
    assert.ok(contents.includes(`references/${doc}.md`));
    assert.ok(statSync(join(plugin, refs, doc + ".md")).size);
  }
});

test("ACC-plugin-flow-11 and ACC-direct-04/09: skill documents direct delivery and cross-chat status", { timeout: 30_000 }, () => {
  const skill = readFileSync(join(plugin, "skills/handoff/SKILL.md"), "utf8");
  const trigger = skill.match(/^when_to_use: (.+)$/m)[1];
  const setup = readFileSync(join(plugin, refs, "setup.md"), "utf8");
  const status = readFileSync(join(plugin, refs, "status.md"), "utf8");
  const site = readFileSync(join(root, "site/plugin/index.html"), "utf8");
  assert.match(setup, /两台电脑都装上 Tailscale、登录同一个 Hifabu 账号，就能直接传。/);
  assert.match(setup, /照常[^。\n]*排队/);
  assert.doesNotMatch(setup, /申请开通|重新交付|再说一声/);
  assert.match(status, /原发布机查回报。.*最后一次查到的状态/);
  assert.match(site, /暂时连不上发布机时，这一期先在制作机排队，Claude 会给你投递号。连上后会自动送过去，不用再说/);
  assert.doesNotMatch(site, /申请开通|还没开通|人工开通|通常一个工作日|request transfer|working day/i);
  assert.doesNotMatch(site, /重新交付|再说一声|when you ask again/);
  for (const question of ["Hifabu 到了吗", "发布机收到了吗", "上次交的到了吗"]) {
    assert.ok(trigger.includes(question), question);
    assert.ok(site.includes(question), question);
  }
  assert.match(skill, /单说「到了吗」且本会话没有交过作品时不触发/);
  assert.match(site, /最近 7 天的交付时间和状态，无需投递号/);
  assert.match(status, /没有投递号时用 `delivery list`.*`createdAt`.*不超过 7 天/);
  assert.match(status, /按交付时间从新到旧列出选题、交付时间、投递号和状态/);
});

test("ACC-plugin-fb-05: no hardcoded client versions in the skill or references", { timeout: 30_000 }, () => {
  const directory = join(plugin, "skills");
  for (const file of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (file.isFile()) {
      assert.doesNotMatch(readFileSync(join(file.parentPath, file.name), "utf8"), /hifabu-plugin\/\d/, file.name);
    }
  }
});

test("ACC-plugin-fb-03: old relay diagnostics for both missing capability and a 404 snapshot", {
  skip: process.platform === "win32" && "uses the POSIX maker shell launcher", timeout: 30_000,
}, async (t) => {
  const { exec, listen, temp } = offlineCase(t);
  const dir = temp();
  const transport = await localFixture(dir, { maker, runCommand: exec, listen });
  for (const [supported, status] of [[false, 200], [true, 404]]) {
    transport.groupSnapshotsSupported = supported;
    transport.groupSnapshotStatus = status;
    const data = await transport.run("group", "list");
    assert.equal(data.reason, "service_outdated");
    assert.equal(data.reportedAt, null);
    assert.deepEqual(data.groups, []);
    assert.match(data.nextStep, /服务端还没更新完.*过一会儿再试/);
    assert.doesNotMatch(data.nextStep, /更新发布机|发布机.*更新/);
    const human = await exec(maker, ["--offline", "--data", transport.dataDir, "group", "list"], { timeout: 10_000 });
    assert.equal(human.stdout.trim(), data.nextStep);
  }
});

test("ACC-plugin-fb-11 / ACC-outdated-01: only the outdated relay blocks new fields", {
  skip: process.platform === "win32" && "uses the POSIX maker shell launcher", timeout: 90_000,
}, async (t) => {
  const { exec, listen, temp, until } = offlineCase(t);
  const dir = temp();
  const transport = await localFixture(dir, { maker, runCommand: exec, listen });
  const bytes = Buffer.from("local only");
  writeFileSync(join(dir, "clip.mp4"), bytes);
  const path = join(dir, "cut.json");
  writeFileSync(path, pretty({
    schema: "hifabu.delivery/1", work: { key: "p_local/01", title: "这一期" },
    cuts: [{ language: "en", platforms: ["youtube"], video: { name: "clip.mp4", size: bytes.length, sha256: sha(bytes) } }],
    target: { group: "常用组" },
  }));
  const rejects = async (code, message) => {
    for (const mode of [[], ["--dry-run"]]) {
      await assert.rejects(transport.run("work", "push", path, ...mode), ({ stdout }) => {
        const result = JSON.parse(stdout);
        assert.equal(result.error.code, code);
        assert.match(result.error.message, message);
        if (code === "service_outdated") assert.doesNotMatch(result.error.message, /发布机/);
        return true;
      });
    }
    assert.equal(transport.blobs.size, 0);
    assert.equal(transport.deliveries.size, 0);
  };
  await rejects("service_outdated", /服务端还没更新完.*再试/);
  transport.relayFeatures = ["cut-targets"];
  transport.publisherFeatures = ["cut-targets"];
  transport.groupSnapshotStatus = 404;
  await rejects("service_outdated", /服务端还没更新完.*再试/);
  transport.groupSnapshotStatus = 200;
  transport.accepts = ["hifabu.delivery/2"];
  const warning = {
    code: "publisher_outdated",
    message: "发布机上的 Hifabu 版本旧，暂时收不了这一期：在那台电脑的「系统」页点「现在更新」，更新后会自动收下，不用重新交。",
  };
  const preview = await transport.run("work", "push", path, "--dry-run");
  assert.deepEqual(preview.warnings, [warning]);
  assert.equal(transport.deliveries.size, 0);
  const { id, warnings } = await transport.run("work", "push", path);
  assert.deepEqual(warnings, [warning]);
  const delivery = await until(`receive delivery ${id}`, () => transport.deliveries.get(id));
  assert.deepEqual(delivery.manifest.cuts, JSON.parse(readFileSync(path, "utf8")).cuts);
  assert.equal(transport.blobs.get(sha(bytes)).complete, true);
});

test("ACC-outdated-05: plugin copy describes automatic receipt after updating", { timeout: 30_000 }, () => {
  const errors = readFileSync(join(plugin, refs, "errors.md"), "utf8");
  assert.match(errors, /^\| `publisher_outdated` .*照常交.*已经交到 Hifabu.*现在更新.*自动收下.*不用重新交/m);
  for (const path of ["skills", "bin", "lib"]) {
    for (const file of readdirSync(join(plugin, path), { recursive: true, withFileTypes: true })) {
      if (file.isFile()) assert.doesNotMatch(readFileSync(join(file.parentPath, file.name), "utf8"), /暂停此次/, file.name);
    }
  }
});

test("ACC-plugin-v2-03: committed project identity is carried by Git worktrees and renames", { timeout: 60_000 }, async (t) => {
  const { exec, temp } = offlineCase(t);
  const work = temp();
  const original = join(work, "original");
  const linked = join(work, "linked");
  const moved = join(work, "moved");
  mkdirSync(join(original, ".hifabu"), { recursive: true });
  const convention = ".hifabu/project.json";
  writeFileSync(join(original, convention), pretty({ id: "p_stable", episodes: {} }));
  const git = (args) => exec("git", args, { cwd: original, env: {
    ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(work, "gitconfig"),
  } });
  await git(["init", "-q"]);
  await git(["add", convention]);
  await git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "confirmed convention"]);
  await git(["worktree", "add", "--detach", linked]);
  await git(["worktree", "move", linked, moved]);
  assert.deepEqual(readFileSync(join(original, convention)), readFileSync(join(moved, convention)));
  renameSync(original, join(work, "renamed-original"));
  assert.equal(JSON.parse(readFileSync(join(work, "renamed-original", convention))).id, "p_stable");
});

test("ACC-plugin-flow-01 / ACC-publish-at-02: preparing an existing project preserves its key and stages only project files", { timeout: 60_000 }, async (t) => {
  const { exec, temp } = offlineCase(t);
  const tempRoot = temp();
  const project = join(tempRoot, "project");
  const data = join(tempRoot, "data");
  mkdirSync(join(project, ".hifabu"), { recursive: true });
  mkdirSync(join(data, "projects"), { recursive: true });
  const file = join(project, ".hifabu", "project.json");
  const run = async (input) => JSON.parse((await runMaker(exec, ["--offline", "--data", data, "project", "prepare", JSON.stringify({ root: project, ...input })])).stdout);
  for (const [id, episode, projectRules] of [
    ["p_numbered", "02", { episodes: { video: "{episode}*.mp4", pick: "highest-version" } }],
    ["p_nested", "07", { episodes: {} }],
    ["p_named", "work_01", { episodes: {}, works: { "纸飞机": "work_01" }, ai_generated: false }],
  ]) {
    const expected = pretty({ id, ...projectRules });
    writeFileSync(file, expected);
    writeFileSync(join(data, "projects", id + ".json"), pretty({ group: "记住的组" }));
    const video = episode + ".mp4";
    writeFileSync(join(project, video), "fixture");
    const { manifest, group } = await run({ work: { episode, title: "纸飞机" }, cuts: [{ video }] });
    const doc = JSON.parse(readFileSync(manifest));
    assert.equal(group, "记住的组");
    assert.equal(doc.work.key, `${id}/${episode}`);
    assert.equal(doc.work.ai_generated, projectRules.ai_generated);
    assert.deepEqual(doc.cuts[0].video, { name: video, sha256: sha("fixture"), size: 7 });
    assert.equal(readFileSync(file, "utf8"), expected);
  }
  const recipe = { work: { episode: "08", title: "第八期" }, cuts: [
    { video: "work_01.mp4", platforms: ["bilibili"], publish_at: { bilibili: "2027-01-05T20:00:00+08:00" } },
  ] };
  const conventionBefore = readFileSync(file, "utf8");
  const { manifest } = await run(recipe);
  assert.deepEqual(JSON.parse(readFileSync(manifest)).cuts[0].publish_at, recipe.cuts[0].publish_at);
  assert.equal(readFileSync(file, "utf8"), conventionBefore);
  await assert.rejects(run({ ...recipe, cuts: [{ ...recipe.cuts[0], publishAt: recipe.cuts[0].publish_at }] }), ({ stdout }) => {
    assert.equal(JSON.parse(stdout).error.code, "unknown_field");
    assert.match(JSON.parse(stdout).error.message, /cuts\[0\]\.publishAt/);
    return true;
  });
  const external = join(tempRoot, "external.mp4");
  writeFileSync(external, "fixture");
  symlinkSync(external, join(project, "external.mp4"));
  await assert.rejects(run({ work: { episode: "08", title: "纸飞机" }, cuts: [{ video: "external.mp4" }] }), ({ stdout }) => {
    assert.equal(JSON.parse(stdout).error.code, "invalid_recipe");
    return true;
  });
});

test("ACC-plugin-flow-07: only report newer versions when automatic updates are off", {
  skip: process.platform === "win32" && "uses the POSIX maker shell launcher", timeout: 120_000,
}, async (t) => {
  const page = readFileSync(join(root, "site/plugin/index.html"), "utf8");
  const command = "claude plugin marketplace update hifabu && claude plugin update hifabu@hifabu";
  const message = "Hifabu 插件有新版本，要我现在更新吗？";
  assert.doesNotMatch(page, /claude plugin marketplace update/);
  assert.ok(page.includes(message));

  const scenarios = [
    { label: "newer", latest: "0.10.0", notify: true },
    { label: "automatic", latest: "0.10.0", automatic: true },
    { label: "suppressed by environment", latest: "0.10.0", automatic: true, disabled: true, notify: true },
    { label: "offline", latest: "0.10.0", offline: true },
    { label: "current", latest: version },
    { label: "unreachable", failed: true },
  ];
  for (const { label, latest, notify, failed, automatic, disabled, offline } of scenarios) {
    await t.test(label, { timeout: 30_000 }, async (t) => {
      const { exec, listen, temp, until } = offlineCase(t);
      const dir = temp();
      const transport = await localFixture(dir, { maker, runCommand: exec, listen });
      const requests = [];
      const market = createServer((req, res) => {
        requests.push({ method: req.method, url: req.url, headers: req.headers });
        if (failed) return req.socket.destroy();
        res.writeHead(200, { "content-type": "application/json" })
          .end(pretty({ name: "hifabu", plugins: [{ name: "hifabu", version: latest }] }));
      });
      await listen(market, "marketplace");
      const config = join(dir, "claude-config");
      mkdirSync(config);
      const source = { source: "url", url: "https://hifabu.com/plugin/marketplace.json" };
      writeFileSync(join(config, "settings.json"), pretty({ extraKnownMarketplaces: { hifabu: { source, autoUpdate: !!automatic } } }));
      mkdirSync(join(config, "plugins"));
      writeFileSync(join(config, "plugins/known_marketplaces.json"), pretty({ hifabu: { source, autoUpdate: !!automatic } }));
      const env = {
        ...process.env,
        HOME: dir,
        CLAUDE_CONFIG_DIR: config,
        DISABLE_UPDATES: disabled ? "1" : "",
        DISABLE_AUTOUPDATER: "",
        FORCE_AUTOUPDATE_PLUGINS: "",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "",
        HIFABU_PLUGIN_MARKETPLACE_URL: `http://127.0.0.1:${market.address().port}/plugin/marketplace.json`,
      };
      delete env.HIFABU_DEVICE_TOKEN;
      const flags = offline ? transport.args : transport.args.filter((arg) => arg !== "--offline");
      const run = async (...args) => {
        const { stdout, stderr } = await exec(maker, [...flags, ...args], { cwd: dir, env, timeout: 10_000 });
        assert.equal(stderr, "");
        return JSON.parse(stdout);
      };
      const manifest = join(dir, "delivery.json");
      writeFileSync(join(dir, "video.mp4"), "video fixture");
      writeFileSync(manifest, pretty({ title: "版本检查时仍可交付", cuts: [{
        title: "成片", versions: [{ asset: "video.mp4", language: "zh" }],
      }] }));

      const preview = await run("work", "push", manifest, "--dry-run", "--group", "测试组");
      assert.equal(preview.dryRun, true);
      assert.equal(requests.length, 0);
      const submit = run("work", "push", manifest, "--group", "测试组");
      const [delivery, ...other] = await Promise.all(notify
        ? [submit, run("cloud", "status"), run("cloud", "status")]
        : [submit]);
      assert.equal(delivery.state, "pending");
      assert.equal((await until(`receive delivery ${delivery.id}`, () => transport.deliveries.get(delivery.id))).state, "pending");
      const notices = [delivery, ...other].flatMap(({ update }) => update ? [update] : []);
      assert.deepEqual(notices, notify ? [{ current: version, latest, command, message }] : []);
      assert.ok(!Object.hasOwn(await run("delivery", "list"), "update"));
      if ((automatic && !disabled) || offline) {
        assert.equal(requests.length, 0);
        assert.equal(existsSync(join(transport.dataDir, "plugin-updates")), false);
        return;
      }
      assert.equal(requests.length, 1);
      const [{ method, url, headers }] = requests;
      assert.equal(method, "GET");
      assert.equal(url, "/plugin/marketplace.json");
      for (const header of ["cookie", "authorization", "referer"]) assert.ok(!Object.hasOwn(headers, header));
      assert.doesNotMatch(JSON.stringify(headers), /maker@example\.test|r{43}/);

      const logDir = join(transport.dataDir, "plugin-updates");
      const [log] = readdirSync(logDir);
      const record = JSON.parse(readFileSync(join(logDir, log), "utf8"));
      assert.equal(record.error_code, failed ? "plugin_update_check_failed" : undefined);
      if (failed) assert.equal(record.event, "plugin.update_check_failed");
      t.diagnostic(`marketplace requests=${requests.length}, notices=${notices.length}, delivery=${delivery.state}`);
    });
  }
});

test("ACC-plugin-update-04: the packaged command updates through a trusted loopback marketplace", {
  skip: process.platform === "win32" && "uses a POSIX Claude CLI fixture", timeout: 15_000,
}, async (t) => {
  const { exec, listen, temp } = offlineCase(t);
  const home = temp();
  const config = join(home, "claude");
  const marketCache = join(home, "marketplace.json");
  const installedPath = join(home, "installed");
  const log = join(home, "claude.log");
  const cli = join(home, "claude-cli");
  const manifest = join(installedPath, ".claude-plugin/plugin.json");
  const old = "0.3.25";
  let requests = 0;
  const offer = { name: "hifabu", plugins: [{ name: "hifabu", version }] };
  const market = createServer((_req, res) => { requests++; res.end(pretty(offer)); });
  await listen(market, "Hifabu marketplace");
  const url = `http://127.0.0.1:${market.address().port}/marketplace.json`;
  const source = { source: "url", url };
  mkdirSync(config);
  mkdirSync(cli);
  mkdirSync(dirname(manifest), { recursive: true });
  writeFileSync(manifest, pretty({ name: "hifabu", version: old }));
  writeFileSync(marketCache, pretty({ name: "hifabu", plugins: [{ name: "hifabu", version: old }] }));
  writeFileSync(join(config, "settings.json"), pretty({ extraKnownMarketplaces: { hifabu: { source } } }));
  writeFileSync(join(cli, "claude"), `#!${process.execPath}
    const fs = require("node:fs");
    const command = process.argv.slice(2).join(" ");
    fs.appendFileSync(${JSON.stringify(log)}, command + ${JSON.stringify("\n")});
    switch (command) {
      case "plugin marketplace list --json":
        console.log(${JSON.stringify(JSON.stringify([{ name: "hifabu", ...source, installLocation: marketCache }]))});
        break;
      case "plugin marketplace update hifabu":
        fs.writeFileSync(${JSON.stringify(marketCache)}, ${JSON.stringify(pretty(offer))});
        console.log("✔ Successfully updated marketplace: hifabu");
        break;
      case "plugin update hifabu@hifabu":
        fs.writeFileSync(${JSON.stringify(manifest)}, ${JSON.stringify(pretty({ name: "hifabu", version }))});
        break;
      case "plugin list --json":
        console.log(JSON.stringify([{ id: "hifabu@hifabu", installPath: ${JSON.stringify(installedPath)},
          version: JSON.parse(fs.readFileSync(${JSON.stringify(manifest)}, "utf8")).version }]));
        break;
      default:
        process.exitCode = 1;
    }
  `, { mode: 0o700 });
  const bundle = join(home, "session");
  mkdirSync(join(bundle, "lib"), { recursive: true });
  mkdirSync(join(bundle, ".claude-plugin"));
  for (const name of ["hifabu.mjs", "plugin-update.mjs"]) {
    writeFileSync(join(bundle, "lib", name), readFileSync(join(plugin, "lib", name)));
  }
  writeFileSync(join(bundle, ".claude-plugin/plugin.json"), pretty({ name: "hifabu", version: old }));
  const env = { PATH: [cli, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
    HOME: home, CLAUDE_CONFIG_DIR: config, HIFABU_PLUGIN_MARKETPLACE_URL: url };
  const { stdout } = await exec(process.execPath, [join(bundle, "lib/hifabu.mjs"), "--data", join(home, "state"),
    "_plugin-update", "install", version, "--json"], { cwd: home, env });
  const result = JSON.parse(stdout);
  assert.equal(result.version, version);
  assert.equal(result.loaded, false);
  assert.match(result.message, /\/reload-plugins/);
  assert.equal(requests, 1);
  assert.equal(JSON.parse(readFileSync(manifest, "utf8")).version, version);
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["plugin marketplace list --json", "plugin marketplace update hifabu",
    "plugin marketplace list --json", "plugin update hifabu@hifabu", "plugin list --json"]);
});

test("ACC-plugin-update-01/03: Claude Code asks for Bash permission and reports an actual denial", {
  skip: !realClaude && "requires a real Claude CLI", timeout: 60_000,
}, async (t) => {
  const { listen, spawn, temp } = offlineCase(t);
  const model = await scriptedModel({ listen });
  const denial = "Claude Code 拒绝了修改设置的命令，Hifabu 插件的自动更新设置未更改。";
  const prompt = "请查询最近的 Hifabu 投递。";
  for (const decision of ["decline", "deny Bash", "allow Bash"]) {
    await t.test(decision, async (t) => {
      const home = temp();
      const cwd = join(home, "project");
      const hostConfig = join(home, "claude-host");
      const makerConfig = join(home, "claude-maker");
      mkdirSync(cwd);
      mkdirSync(makerConfig);
      const settingsPath = join(makerConfig, "settings.json");
      const settings = { extraKnownMarketplaces: {
        hifabu: { source: { source: "url", url: "https://hifabu.com/plugin/marketplace.json" } },
      }, model: "sonnet" };
      writeFileSync(settingsPath, pretty(settings));
      const transport = await localFixture(home, { listen });
      transport.response = ({ pathname }) => {
        if (pathname === "/marketplace.json") return { status: 200, body: { name: "hifabu", plugins: [{ name: "hifabu", version }] } };
      };
      // Claude itself uses a separate configuration with nonessential network
      // disabled. The real maker uses the official setting in a temp directory,
      // alongside the loopback-only marketplace fixture.
      const env = isolatedClaudeEnv({ PATH: [dirname(realClaude), dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
        SHELL: "/bin/bash", TMPDIR: home }, home, hostConfig, model.origin);
      const prefix = [`CLAUDE_CONFIG_DIR=${quote(makerConfig)}`, "DISABLE_AUTOUPDATER=0",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=0",
        `HIFABU_PLUGIN_MARKETPLACE_URL=${quote(transport.origin + "/marketplace.json")}`,
        quote(maker), "--data", quote(transport.dataDir), "--json"].join(" ");
      const run = (args) => tool("Bash", { command: prefix + " " + args });
      const list = run("delivery list");
      const readSetup = read(join(plugin, refs, "setup.md"));
      const marker = join(transport.dataDir, "plugin-updates", "auto-update-asked.json");
      const history = (input) => JSON.stringify(input.messages);
      let enable;
      let prompts = 0;
      const invite = (input) => {
        const { fingerprint } = JSON.parse(readFileSync(marker, "utf8"));
        assert.match(fingerprint, /^[a-f0-9]{64}$/);
        assert.ok(history(input).includes(fingerprint), "the command returned the offer");
        assert.ok(history(input).includes(denial), "Claude read the shared update instructions");
        assert.equal(readFileSync(settingsPath, "utf8"), pretty(settings));
        enable = run("_plugin-update enable " + fingerprint);
        return "没有投递。要打开 Hifabu 插件的自动更新吗？这是持续授权，可以在 /plugin 里关闭。";
      };
      const steps = [skill, list, readSetup, invite];
      if (decision === "decline") steps.push("好的，保留当前设置。");
      else steps.push(() => enable, (input) => {
        if (decision === "deny Bash") {
          assert.ok(history(input).includes("离线评测拒绝此 Bash 操作"), "the denial reached Claude as a tool result");
          assert.equal(readFileSync(settingsPath, "utf8"), pretty(settings));
          return denial;
        }
        assert.ok(history(input).includes("已打开 Hifabu 插件自动更新设置"));
        return "已打开 Hifabu 插件自动更新设置。可以在 /plugin 里关闭。";
      });
      const converse = async (steps, reply) => {
        assert.equal(model.steps.length, 0);
        model.steps.push(...steps);
        try {
          return await claudeConversation({ cwd, env, start: spawn, prompt,
            args: ["--plugin-dir", plugin, "--tools", "Skill,Read,Bash", "--allowedTools", "Skill", "--max-turns", "16"],
            permission: ({ tool_name, input }) => {
              if (tool_name === "Bash") {
                if (input.command === enable?.input.command) {
                  prompts++;
                  assert.notEqual(decision, "decline");
                  assert.equal(readFileSync(settingsPath, "utf8"), pretty(settings));
                  if (decision === "deny Bash") return { behavior: "deny", message: "离线评测拒绝此 Bash 操作" };
                } else assert.equal(input.command, list.input.command);
              } else {
                assert.equal(tool_name, "Read");
                assert.equal(input.file_path, readSetup.input.file_path);
              }
              return { behavior: "allow", updatedInput: input };
            },
            answer: (_result, turns) => turns.length === 1 ? reply : null,
          });
        } finally {
          if (model.failure) throw model.failure;
          assert.equal(model.steps.length, 0);
        }
      };
      const trace = await converse(steps, decision === "decline" ? "不用打开。" : "同意打开自动更新。");
      assert.equal(prompts, decision === "decline" ? 0 : 1);
      assert.equal(trace.prompts.filter(({ input }) => input.command === enable.input.command).length, prompts);
      if (decision === "allow Bash") {
        assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")), {
          ...settings, extraKnownMarketplaces: { hifabu: { ...settings.extraKnownMarketplaces.hifabu, autoUpdate: true } },
        });
      } else {
        assert.equal(readFileSync(settingsPath, "utf8"), pretty(settings));
        assert.doesNotMatch(trace.turns.at(-1), /已打开/);
        if (decision === "deny Bash") assert.equal(trace.turns.at(-1), denial);
      }
      const repeat = await converse([skill, list, (input) => {
        assert.doesNotMatch(history(input), /"fingerprint"|持续授权/);
        return "没有投递。";
      }]);
      assert.deepEqual(repeat.turns, ["没有投递。"]);
      t.diagnostic(`Bash permission prompts=${prompts}, update outcome=${decision}, later offer=absent`);
    });
  }
});

test("ACC-plugin-v2-04/06/07/08 and ACC-plugin-fb-04: installed plugin delivery and logout on loopback", {
  skip: !realClaude && "requires a real Claude CLI and its POSIX hook runtime", timeout: 120_000,
}, async (t) => {
  const { at, defer, exec, listen, spawn, temp, until } = offlineCase(t);
  const dir = temp();
  const project = join(dir, "project");
  const market = join(dir, "market");
  const output = join(dir, "output");
  const marketPlugin = join(market, "hifabu");
  mkdirSync(join(market, ".claude-plugin"), { recursive: true });
  mkdirSync(marketPlugin);
  mkdirSync(join(project, ".hifabu"), { recursive: true });
  const fixtureEnv = {
    PATH: [dirname(realClaude), dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter),
    SHELL: "/bin/bash",
    TMPDIR: dir,
  };
  // A dry run can build the archive without querying the release tag on origin.
  await exec(process.execPath, [join(root, "deploy/hifabu/publish-plugin.mjs"), "--dry-run", "--output-dir", output], {
    env: { ...fixtureEnv, HOME: dir, GIT_ALLOW_PROTOCOL: "" },
  });
  await exec("unzip", ["-q", join(output, `hifabu-${version}.zip`), "-d", marketPlugin], { env: fixtureEnv });
  writeFileSync(join(market, ".claude-plugin/marketplace.json"), pretty({
    name: "hifabu", owner: { name: "Hifabu" }, plugins: [{ name: "hifabu", source: "./hifabu" }],
  }));
  const model = await scriptedModel({ listen });

  async function install(name) {
    const home = join(dir, name);
    const config = join(home, ".claude");
    mkdirSync(home);
    const env = isolatedClaudeEnv(fixtureEnv, home, config, model.origin);
    const { ANTHROPIC_API_KEY: _unused, ...adminEnv } = env;
    const run = async (...args) => (await exec("claude", ["plugin", ...args], { cwd: project, env: adminEnv })).stdout;
    const added = await run("marketplace", "add", market);
    const installed = await run("install", "hifabu@hifabu");
    const details = await run("details", "hifabu@hifabu");
    const tokens = Number(details.match(/Always-on:\s+~?(\d+)\s+tok/)?.[1]);
    assert.ok(tokens <= 180, details);
    for (const skill of ["handoff", "feedback", "user-feedback"]) {
      assert.ok(Number(details.match(new RegExp(`^\\s*${skill}\\s+~?(\\d+)`, "m"))?.[1]) <= 60, details);
    }
    const selected = JSON.parse(await run("list", "--json")).find(({ id }) => id === "hifabu@hifabu");
    assert.equal(selected.version, version);
    assert.equal(selected.enabled, true);
    t.diagnostic(added.trim() + " " + installed.trim() + " Always-on: " + tokens + " tok");
    return { config, env, installedRoot: selected.installPath, data: join(config, "plugins/data/hifabu-hifabu") };
  }

  const main = await install("approve-home");
  const { config, installedRoot, data } = main;
  const transport = await localFixture(dir, { dataDir: data, maker: join(installedRoot, "bin/hifabu"), listen });
  const keychain = transport.useFakeKeychain();
  const { PATH: keychainPath, ...keychainEnv } = keychain.env;
  // The Keychain fixture prepends its stub directory to the caller's PATH.
  const [keychainBin] = keychainPath.split(delimiter, 1);
  Object.assign(main.env, keychainEnv, {
    PATH: [join(installedRoot, "bin"), keychainBin, fixtureEnv.PATH].join(delimiter),
  });
  transport.groupSnapshot = { device: { id: "local-publisher", name: "测试发布机" }, reportedAt: Date.now(),
    groups: [{ name: "常用组", accounts: [{ platform: "bilibili", name: "Fixture A" }] },
      { name: "短片组", accounts: [{ platform: "douyin", name: "Fixture B" }] }] };
  const settings = join(config, "settings.json");
  const originalSettings = readFileSync(settings, "utf8");
  const convention = join(project, ".hifabu/project.json");
  const expectedProject = { language: "zh", episodes: { video: "{episode}_{topic}*.mp4", pick: "highest-version" } };
  const raw = "05_纸飞机_v3.mp4";
  const variant = "05_纸飞机_另一剪辑.mp4";
  writeFileSync(join(project, raw), "normal clip");
  const source = join(project, variant);
  writeFileSync(source, "");
  truncateSync(source, 2 * 1024 ** 2);
  const hash = sha(readFileSync(source));
  const copy = { default: { title: "纸飞机", body: "折一架纸飞机。", tags: ["手工"] } };
  const staging = join(data, "staging");

  const bashPrefix = ["hifabu", "--data", quote(data), "--offline"].join(" ");
  const bash = (...parts) => tool("Bash", { command: [bashPrefix, ...parts, "--json"].join(" ") });
  const push = (manifest, ...flags) => bash("work", "push", quote(manifest), ...flags);
  const readRef = (filename) => read(join(installedRoot, refs, filename + ".md"));
  let prepared;
  const conversation = async (prompt, steps, { answers = [], env = main.env } = {}) => {
    assert.equal(model.steps.length, 0);
    model.steps.push(...steps);
    let bashCall;
    let preparation;
    let preview;
    let trace;
    try {
      trace = await claudeConversation({ cwd: project, env, start: (...args) => {
        const child = spawn(...args);
        at(`Claude conversation: ${prompt}`);
        return child;
      },
        args: ["--tools", "Skill,Read,Write,Edit,Bash", "--allowedTools", "Skill", "--max-turns", "32"],
        prompt, permission: ({ tool_name, input }) => {
          assert.ok(!["Edit", "Write"].includes(tool_name));
          if (tool_name === "Bash") assert.match(input.command, /^hifabu /);
          return { behavior: "allow", updatedInput: input };
        },
        answer: () => answers.shift(),
        observe: ({ type, message, tool_use_result: result }) => {
          if (type === "assistant") {
            bashCall = message.content.find((block) => block.type === "tool_use" && block.name === "Bash");
            if (prepared && bashCall?.input.command === push(prepared).input.command) {
              assert.equal(preparation?.manifest, prepared, "project prepare must report the staged manifest");
              assert.equal(preview?.dryRun, true, "work push must complete a dry-run before submission");
            }
            return;
          }
          if (type !== "user" || !bashCall) return;
          const { id, input: { command } } = bashCall;
          const isPrepare = command.startsWith(`${bashPrefix} project prepare `);
          const isPreview = prepared && command === push(prepared, "--dry-run").input.command;
          if (!isPrepare && !isPreview) return;
          const block = message.content.find(({ type, tool_use_id }) => type === "tool_result" && tool_use_id === id);
          if (!block) return;
          assert.ok(!block.is_error, JSON.stringify(block.content));
          assert.ok(result, "Bash tool result is missing");
          const { stdout, persistedOutputPath } = result;
          const output = JSON.parse(persistedOutputPath ? readFileSync(persistedOutputPath, "utf8") : stdout);
          assert.equal(output.ok, true, JSON.stringify(output.error));
          if (isPrepare) preparation = output;
          else {
            preview = output;
            if (persistedOutputPath) t.diagnostic("Verified the dry-run JSON from Claude Code's saved Bash output.");
          }
        },
      });
    } finally {
      if (model.failure) throw model.failure;
    }
    assert.equal(model.steps.length, 0);
    return trace;
  };
  const used = new Set();
  const deliver = (recipe) => [
    bash("project", "prepare", quote(JSON.stringify({ root: project, ...recipe }))),
    () => {
      const next = readdirSync(staging).find((entry) => entry.startsWith("handoff-") && !used.has(entry));
      assert.ok(next, "小程序已暂存并生成清单");
      used.add(next);
      prepared = join(staging, next, "manifest.json");
      return push(prepared, "--dry-run");
    },
    () => push(prepared),
  ];

  const ended = Promise.withResolvers();
  defer(ended.resolve);
  let dropAt = 0;
  transport.interrupt = async (digest, blob, req) => {
    if (digest !== hash || dropAt) return false;
    dropAt = blob.received;
    await ended.promise;
    req.destroy();
    return true;
  };
  const first = { work: { episode: "05", title: "纸飞机" }, cuts: [{ video: variant, copy }] };
  const flow = await conversation("把第 05 期交给发布机", [
    skill, bash("cloud", "status"), readRef("project-setup"), bash("scan", quote(project)), bash("group", "list"),
    (input) => {
      assert.match(JSON.stringify(input.messages), /同一个确认问题|同一次首次确认/);
      assert.equal(existsSync(convention), false);
      return "这样找素材、交到「常用组」，对吗？成片用另一剪辑。";
    },
    readRef("copy"),
    ...deliver({ ...first, project: expectedProject, group: "常用组", rememberGroup: true }),
    "已登记。标题：纸飞机。正文：折一架纸飞机。话题：#手工。这是我拟的，在发布机确认时可以改。",
  ], {
    answers: ["对，交到常用组。"],
    // Force Bash to save the full result and omit dryRun from its inline preview.
    env: { ...main.env, BASH_MAX_OUTPUT_LENGTH: "5" },
  });
  await until("first upload reaches the scripted disconnect", () => dropAt);
  assert.equal(transport.deliveries.size, 0, "Claude should exit before upload completes");
  ended.resolve();
  const delivery = await until("receive resumed delivery after disconnect", () => [...transport.deliveries.values()][0]);
  assert.ok(dropAt > 0);
  assert.deepEqual(transport.blobs.get(hash).offsets, [0, dropAt]);
  assert.equal(transport.blobs.get(hash).sha, hash);
  const { id, ...saved } = JSON.parse(readFileSync(convention));
  assert.match(id, /^p_[0-9a-f-]+$/);
  const preferences = join(data, "projects", id + ".json");
  assert.deepEqual(saved, expectedProject);
  assert.deepEqual(JSON.parse(readFileSync(preferences)), { group: "常用组" });
  assert.deepEqual(delivery.manifest, {
    schema: "hifabu.delivery/1", work: { key: id + "/05", title: "纸飞机" },
    cuts: [{ video: { name: variant, size: statSync(source).size, sha256: hash }, copy }],
    target: { group: "常用组" }, from: { client: "hifabu-plugin/" + version },
  });
  assert.equal(flow.turns.length, 2);
  assert.match(flow.turns.at(-1), /折一架纸飞机。.*这是我拟的，在发布机确认时可以改/);
  assert.equal(flow.tools.some(({ name }) => ["Write", "Edit"].includes(name)), false);
  assert.equal(readFileSync(settings, "utf8"), originalSettings);
  t.diagnostic("ACC-plugin-flow-01/06: one reply, no separate file writes, drafted copy in manifest and final response.");

  const status = await conversation("这期交到短片组。然后问：到了吗？", [
    skill, read(convention), read(preferences), bash("group", "list"), ...deliver({ ...first, group: "短片组" }),
    "这次交到短片组。", readRef("status"), bash("delivery", "list"), bash("delivery", "show", delivery.id),
    "等发布机来取。",
  ], { answers: ["到了吗？"] });
  assert.ok(observed(status, /delivery show dl_/));
  assert.deepEqual(JSON.parse(readFileSync(preferences)), { group: "常用组" });
  const overridden = await until("receive delivery for 短片组", () => [...transport.deliveries.values()].find((row) => row.group === "短片组"));
  assert.equal(overridden.manifest.work.key, delivery.manifest.work.key);

  const archived = { ...delivery, id: "dl_0000000000000070", created_at: Date.now() - 8 * 864e5 };
  transport.deliveries.set(archived.id, archived);
  const crossChatStatus = await conversation("发布机收到了吗？", [
    skill, readRef("status"), bash("delivery", "list"),
    (input) => {
      const messages = JSON.stringify(input.messages);
      assert.match(messages, /createdAt.*不超过 7 天/);
      assert.ok(messages.includes(delivery.id));
      assert.ok(messages.includes(overridden.id));
      assert.ok(messages.includes(archived.id), "the shared list still includes older account deliveries");
      return [overridden, delivery].map((row) =>
        `${new Date(row.created_at).toISOString()}，纸飞机，${row.id}，等发布机来取。`).join("\n");
    },
  ]);
  assert.ok(observed(crossChatStatus, /delivery list/));
  assert.equal(observed(crossChatStatus, /delivery show|work push/), false);
  assert.ok(crossChatStatus.turns[0].includes(delivery.id));
  assert.ok(crossChatStatus.turns[0].includes(overridden.id));
  assert.ok(!crossChatStatus.turns[0].includes(archived.id));
  transport.deliveries.delete(archived.id);
  const bareStatus = await conversation("到了吗？", ["你指的是哪件事？"]);
  assert.deepEqual(bareStatus.tools, []);

  const snapshot = transport.groupSnapshot;
  const recentReportedAt = snapshot.reportedAt;
  snapshot.reportedAt = Date.now() - 25 * 60 * 60 * 1000;
  const fromPlugin = async (...args) => JSON.parse((await exec(join(installedRoot, "bin/hifabu"), [...transport.args, ...args],
    { env: main.env })).stdout);
  const cachedGroups = await fromPlugin("group", "list");
  assert.deepEqual(cachedGroups.groups, snapshot.groups);
  assert.equal(cachedGroups.reportedAt, recentReportedAt);
  assert.ok(cachedGroups.nextStep.includes(new Date(recentReportedAt).toISOString()));
  assert.match(cachedGroups.nextStep, /暂时读不到发布机的当前账号组.*可能不是最新/);
  const source17 = "17_离线演示.mp4";
  writeFileSync(join(project, source17), "offline episode 17");
  const offline = { work: { episode: "17", title: "离线演示" }, cuts: [{ video: source17 }] };
  transport.groupSnapshot = null;
  transport.accepts = undefined;
  const remembered = await conversation("把 17 期交给发布机", [
    skill, readRef("project-setup"), read(convention), read(preferences), bash("group", "list"), ...deliver(offline),
    "第 17 期已经排队，发布机连上后会自动收下。",
  ]);
  assert.equal(remembered.turns.length, 1);
  assert.match(remembered.turns[0], /发布机连上后会自动收下/);
  assert.equal(transport.deliveries.size, 2);
  transport.groupSnapshot = { ...snapshot, reportedAt: Date.now() };
  transport.accepts = ["hifabu.delivery/1"];
  const delivered = await until("receive queued episode 17", () => [...transport.deliveries.values()].find(({ manifest }) => manifest.work.key === id + "/17"));
  assert.equal(delivered.group, "常用组");
  await until("release uploader lock after episode 17", () => !existsSync(transport.lock));

  rmSync(convention);
  const source27 = "27_中文横屏.mp4";
  const variant27 = "27_英文竖屏.mp4";
  for (const filename of [source27, variant27]) writeFileSync(join(project, filename), filename);
  const variants = [
    { name: "中文横屏", match: "{episode}_中文横屏.mp4", language: "zh", platforms: ["bilibili"] },
    { name: "英文竖屏", match: "{episode}_英文竖屏.mp4", language: "en", platforms: ["youtube"] },
  ];
  const variantProject = { language: "zh", episodes: {}, variants };
  const multi = { work: { episode: "27", title: "两版" },
    cuts: variants.map(({ name: title, language, platforms }, i) => ({ title, language, platforms, video: [source27, variant27][i] })) };
  transport.groupSnapshot = null;
  transport.accepts = undefined;
  const unreported = await conversation("把第 27 期两个版本交给发布机", [
    skill, readRef("project-setup"), bash("scan", quote(project)), bash("group", "list"),
    "中文横屏交 B 站，英文竖屏交 YouTube。这样找素材，这期交到哪个账号组？",
    ...deliver({ ...multi, project: variantProject, group: "多版组", rememberGroup: true }),
    "第 27 期已登记。中文横屏交 B 站，英文竖屏交 YouTube，发布机连上后会自动收下。",
  ], { answers: ["这样找素材，交到多版组。"] });
  assert.equal(unreported.turns.length, 2);
  transport.publisherFeatures = transport.relayFeatures = ["cut-targets"];
  transport.accepts = ["hifabu.delivery/1"];
  transport.groupSnapshot = { ...snapshot, reportedAt: Date.now(), features: ["cut-targets"], groups: [{ name: "多版组", accounts: [
    { platform: "bilibili", name: "Fixture A" }, { platform: "youtube", name: "Fixture B" },
  ] }] };
  const { id: variantId, ...storedVariants } = JSON.parse(readFileSync(convention));
  assert.deepEqual(storedVariants, variantProject);
  const firstMulti = await until("receive the first multi-cut delivery", () => [...transport.deliveries.values()].find(({ manifest }) => manifest.work.key === variantId + "/27"));
  const reply = await conversation("再把第 27 期两个版本交给发布机", [
    skill, read(convention), read(join(data, "projects", variantId + ".json")), bash("group", "list"),
    ...deliver(multi), "已登记两版。",
  ]);
  assert.equal(reply.turns.length, 1);
  const secondMulti = await until("receive the second multi-cut delivery", () => [...transport.deliveries.values()].find(({ manifest, id }) => id !== firstMulti.id && manifest.work.key === variantId + "/27"));
  for (const { manifest } of [firstMulti, secondMulti]) {
    assert.deepEqual(manifest.cuts.map(({ title, language, platforms }) => ({ title, language, platforms })),
      multi.cuts.map(({ title, language, platforms }) => ({ title, language, platforms })));
  }
  t.diagnostic("ACC-plugin-flow-02/04: remembered group needs zero answers when unavailable, unknown group needs one answer, resumed multi-cut delivery preserves routes.");

  // ACC-publish-at-11: the same natural-language request must wait for consent in both branches.
  transport.publisherFeatures = ["cut-targets", "publish-times"];
  const beforeSchedule = readFileSync(convention, "utf8");
  const timed = { ...multi, work: { ...multi.work, episode: "28" }, cuts: multi.cuts.map((cut, i) => ({
    ...cut, publish_at: { [cut.platforms[0]]: `2027-01-0${5 + i}T20:00:00+08:00` },
  })) };
  const prompt = "把这两支成片交片，从 2027 年 1 月 5 日起，每天北京时间晚上八点一期。";
  const scheduleQuestion = ({ messages }) => {
    assert.match(JSON.stringify(messages), /每支成片、每个平台的具体日期、钟点和时区/);
    assert.match(JSON.stringify(messages), /没同意就不交/);
    return "中文横屏 · B站 · 2027-01-05 20:00 +08:00\n英文竖屏 · YouTube · 2027-01-06 20:00 +08:00\n按这些时间交片吗？";
  };
  const beforeRefusal = readdirSync(staging);
  const declined = await conversation(prompt, [
    skill, readRef("project-setup"), scheduleQuestion, "等你定好时间再交。",
  ], { answers: ["先别交。"] });
  assert.match(declined.turns[0], /B站.*2027-01-05 20:00 \+08:00[\s\S]*YouTube.*2027-01-06 20:00 \+08:00/);
  assert.equal(observed(declined, /project prepare|work push/), false);
  assert.deepEqual(readdirSync(staging), beforeRefusal);
  const accepted = await conversation(prompt, [
    skill, readRef("project-setup"), scheduleQuestion, ...deliver(timed), "已按确认的时间登记。",
  ], { answers: ["同意，按这些时间交。"] });
  assert.equal(accepted.turns.length, 2);
  assert.ok(observed(accepted, /work push.*--dry-run/));
  const timedDelivery = await until("receive the approved times", () => [...transport.deliveries.values()]
    .find(({ manifest }) => manifest.work.key === variantId + "/28"));
  assert.deepEqual(timedDelivery.manifest.cuts.map(({ publish_at }) => publish_at), timed.cuts.map(({ publish_at }) => publish_at));
  assert.equal(readFileSync(convention, "utf8"), beforeSchedule);
  t.diagnostic("ACC-publish-at-11: declined times never stage a manifest; approved times reach the receiver without rewriting the project.");

  const logout = await conversation("退出 Hifabu", [skill, readRef("setup"), bash("cloud", "logout"), "已退出 Hifabu。"]);
  assert.ok(observed(logout, /cloud logout/));
  assert.equal(transport.credentialPresentAtRevoke, true);
  assert.equal(existsSync(transport.credentialPath), false);
  assert.equal(keychain.exists(), false);
  assert.equal((await fromPlugin("cloud", "status")).state, "logged_out");
  t.diagnostic("cloud logout revoked the device before deleting metadata and removed the stub Keychain item");
});
