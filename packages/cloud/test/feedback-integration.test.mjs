import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { feedbackPolicyVersion } from "../src/feedback-api.mjs";
import { callFeedback } from "../src/feedback-client.mjs";
import { openControlStore } from "../src/control-store.mjs";
import { tokenHash } from "../src/google.mjs";
import { createCloudServer, sessionCookieName } from "../src/server.mjs";
import { cloudRoute } from "../src/transport.mjs";
import { close, listen } from "./fake-google.mjs";
import { demoPng } from "./feedback-image-fixture.mjs";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../../../", import.meta.url));
const day = 86_400_000;

async function packagedBundle(dir) {
  const output = join(dir, "plugin");
  if (process.platform === "win32") {
    // Exercise the standalone bundle on runners without the POSIX release tools.
    await exec(process.execPath, [join(root, "scripts/build-maker-client.mjs"), "--out-dir", output], { timeout: 15_000 });
    const metadata = join(output, ".claude-plugin");
    mkdirSync(metadata);
    copyFileSync(join(root, "plugins", "hifabu", ".claude-plugin", "plugin.json"), join(metadata, "plugin.json"));
    return join(output, "lib", "hifabu.mjs");
  }
  await exec(process.execPath, [join(root, "deploy/hifabu/publish-plugin.mjs"), "--dry-run", "--output-dir", output], {
    env: { ...process.env, GIT_ALLOW_PROTOCOL: "" }, timeout: 15_000,
  });
  const manifest = JSON.parse(readFileSync(join(output, "marketplace.json"), "utf8"));
  const installed = join(dir, "installed");
  await exec("unzip", ["-q", join(output, new URL(manifest.plugins[0].source.url).pathname.split("/").at(-1)), "-d", installed],
    { timeout: 15_000 });
  assert.ok(existsSync(join(installed, "skills", "user-feedback", "SKILL.md")));
  return join(installed, "lib", "hifabu.mjs");
}

test("ACC-userfb-open-01 打包插件、关闭入口、反馈进度、删号与重启离线联验", { timeout: 60_000 }, async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "hifabu-feedback-open-")));
  const dataDir = join(dir, "cloud");
  const bundle = await packagedBundle(dir).catch((error) => {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  });
  const listener = createServer();
  const origin = await listen(listener);
  let now = Date.UTC(2026, 11, 24);
  const clock = () => now;
  const ownerEmail = "owner@example.test";
  const google = { clientId: "demo", clientSecret: "demo" };
  let server;
  let failNextImage = false;
  let uploadFailures = 0;
  const unexpectedRequests = [];
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== origin) {
      unexpectedRequests.push(url.origin);
      throw new Error("离线联验禁止外部请求");
    }
    return realFetch(input, options);
  });
  listener.on("request", (req, res) => {
    const { pathname } = new URL(req.url, origin);
    if (failNextImage && req.method === "POST" && /^\/api\/feedback\/[^/]+\/images$/.test(pathname)) {
      failNextImage = false;
      uploadFailures++;
      req.resume();
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error_code: "feedback_image_failed", message: "演示补传：本次截图未收到。" }));
      return;
    }
    server.emit("request", req, res);
  });
  t.after(async () => {
    await close(listener);
    server?.emit("close");
    rmSync(dir, { recursive: true, force: true });
  });
  function restart(version = "") {
    server?.emit("close");
    server = undefined;
    server = createCloudServer({ origin, dataDir, clock, google, ownerEmail, feedbackPolicyVersion: version });
  }
  restart();

  function signIn(subject, withDevice = false) {
    const store = openControlStore(join(dataDir, "control.db"), { clock });
    try {
      const { user, token } = store.signIn({ provider: "google", subject, email: `${subject}@example.test` });
      const deviceToken = withDevice ? randomBytes(32).toString("base64url") : undefined;
      if (deviceToken) {
        store.addMachine(user.id, { name: "演示制作机", role: "maker", refreshTokenHash: tokenHash(deviceToken) });
      }
      return { user, session: { Cookie: `${sessionCookieName}=${token}` }, deviceToken };
    } finally {
      store.close();
    }
  }

  const maker = signIn("demo-maker", true);
  let owner = signIn("owner");
  const expiryUser = signIn("demo-expiry");
  const makerHeaders = { Authorization: `Bearer ${maker.deviceToken}` };
  const ownerCall = (name, args) => callFeedback(origin, `feedback.admin.${name}`, args, owner.session);
  const direct = (name, args, headers = makerHeaders, bytes) => callFeedback(origin, `feedback.${name}`, args, headers, bytes);
  const show = (id) => ownerCall("show", { id });
  const imageFile = join(dir, "demo.png");
  const png = demoPng();
  writeFileSync(imageFile, png);

  // Guard the bundle's own fetches in its separate Node process.
  const guard = `const fetchLocal = globalThis.fetch;
    globalThis.fetch = (input, options) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin !== ${JSON.stringify(origin)}) {
        process.stderr.write("unexpected external request\\n");
        process.exitCode = 2;
        throw new Error("离线联验禁止外部请求");
      }
      return fetchLocal(input, options);
    };`;
  const preload = `data:text/javascript;base64,${Buffer.from(guard).toString("base64")}`;
  async function plugin(action, target, input) {
    const args = ["--import", preload, bundle, "--data", join(dir, "maker"), "--offline", "--json", "user-feedback", action];
    if (target) args.push(target);
    const result = await new Promise((resolve, reject) => {
      const child = execFile(process.execPath, args, {
        cwd: dir, env: { ...process.env, HIFABU_HOME: dir, HIFABU_ORIGIN: origin, HIFABU_DEVICE_TOKEN: maker.deviceToken },
        encoding: "utf8", timeout: 10_000,
      }, (error, stdout, stderr) => {
        if (error && error.code !== 1) return reject(error);
        resolve({ code: error?.code ?? 0, stdout, stderr });
      });
      child.stdin.on("error", reject);
      child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
    });
    assert.doesNotMatch(result.stderr, /unexpected external request/);
    return { code: result.code, data: JSON.parse(result.stdout) };
  }
  async function runPlugin(action, target, input) {
    const { code, data } = await plugin(action, target, input);
    assert.equal(code, 0, JSON.stringify(data));
    return data;
  }
  const preview = (input) => runPlugin("preview", undefined, input);
  const send = (draft) => runPlugin("send", draft.draftId);
  const image = (id, clientId) => direct("image.get", { id, clientId });
  const imageDirectory = join(dataDir, "feedback-files", maker.user.id);
  const draft = await preview({ body: "演示甲：预览页少了一张图", files: [imageFile] });
  await assert.rejects(direct("submit", draft.payload), { status: 503, code: "feedback_closed" });
  const blockedDraft = await plugin("send", draft.draftId);
  assert.equal(blockedDraft.code, 1);
  assert.equal(blockedDraft.data.error.code, "feedback_closed");
  assert.deepEqual((await ownerCall("list", {})).feedback, []);

  restart(feedbackPolicyVersion);
  failNextImage = true;
  const first = await send(draft);
  const { id } = first;
  assert.equal(first.status, "received");
  assert.deepEqual(first.missingImages.map(({ code }) => code), ["feedback_image_failed"]);
  const original = (await show(id)).imageRequests[0].images[0].clientId;
  assert.equal((await runPlugin("list")).feedback[0].id, id);
  const asked = await ownerCall("ask", { id, revision: 1, body: "请补充演示步骤和截图" });
  const pending = await runPlugin("show", id);
  assert.equal(pending.status, "needs_info");
  assert.equal(pending.activeRound, asked.round);
  const answer = await preview({ operation: "reply", id, revision: asked.revision, round: asked.round,
    body: "演示补充：打开预览后查看第二栏", files: [imageFile] });
  const upload = { id, requestId: draft.payload.clientId, position: 1, policyVersion: feedbackPolicyVersion, mediaType: "image/png" };

  restart();
  await assert.rejects(direct("reply", answer.payload), { status: 503, code: "feedback_closed" });
  await assert.rejects(direct("image.upload", upload, makerHeaders, png), { status: 503, code: "feedback_closed" });
  assert.equal((await show(id)).revision, asked.revision);
  assert.equal((await show(id)).imageRequests[0].images[0].status, "missing");

  restart(feedbackPolicyVersion);
  const answered = await send(answer);
  assert.deepEqual(answered.missingImages, []);
  const supplemented = await show(id);
  assert.equal(supplemented.status, "received");
  assert.equal(supplemented.supplemented, true);
  assert.equal((await ownerCall("list", {})).feedback[0].supplemented, true);
  assert.equal(supplemented.messages.find(({ sender }) => sender === "submitter").body, answer.payload.body);
  const replyImage = supplemented.imageRequests[1].images[0].clientId;
  assert.deepEqual((await image(id, replyImage)).bytes, png);
  const patched = await send(draft);
  assert.equal(patched.id, id);
  assert.deepEqual(patched.missingImages, []);
  assert.deepEqual((await image(id, original)).bytes, png);
  assert.equal(uploadFailures, 1);
  assert.equal(readdirSync(imageDirectory).length, 2);

  const move = (entry, status, evidence) => ownerCall("move", { id, revision: entry.revision, status, evidence });
  const scheduled = await move(supplemented, "scheduled", { basis: "演示排期" });
  assert.equal((await runPlugin("show", id)).status, "scheduled");
  const progressing = await move(scheduled, "in_progress");
  assert.equal((await runPlugin("show", id)).status, "in_progress");
  const release = { components: { plugin: "0.0.1", executor: "0.0.2", website: "2026-12-24 09:00 UTC" }, confirmation: "演示核对三处版本" };
  const released = await move(progressing, "released", release);
  assert.equal(released.expiresAt, now + 90 * day);
  assert.deepEqual((await runPlugin("show", id)).releasedComponents, release.components);
  const undone = await ownerCall("undo", { id, revision: released.revision, reason: "演示撤回一次发布" });
  const corrected = await runPlugin("show", id);
  assert.equal(corrected.status, "in_progress");
  assert.equal(corrected.releasedComponents, null);
  const releasedAgain = await move(undone, "released", release);
  assert.equal((await show(id)).events.filter(({ kind }) => kind === "progress_undone").length, 1);

  const second = await send(await preview({ body: "演示乙：排期前撤回", files: [imageFile] }));
  const secondImage = (await show(second.id)).imageRequests[0].images[0].clientId;
  assert.deepEqual((await image(second.id, secondImage)).bytes, png);
  const expiry = await direct("submit", {
    clientId: "demo-expiry", body: "演示到期清理", policyVersion: feedbackPolicyVersion, expectedImages: 1,
  }, expiryUser.session);
  const expiryImage = await direct("image.upload", {
    ...upload, id: expiry.id, requestId: "demo-expiry",
  }, expiryUser.session, png);
  const expiryImages = join(dataDir, "feedback-files", expiryUser.user.id);
  const expiryMove = (entry, status, evidence) => ownerCall("move", { id: expiry.id, revision: entry.revision, status, evidence });
  const expiryScheduled = await expiryMove({ revision: 1 }, "scheduled", { basis: "演示到期排期" });
  const expiryProgress = await expiryMove(expiryScheduled, "in_progress");
  const expiryRelease = await expiryMove(expiryProgress, "released", release);

  restart();
  assert.equal((await runPlugin("show", id)).body, draft.payload.body);
  assert.deepEqual((await image(id, original)).bytes, png);
  const erase = await send(await preview({ operation: "erase", id }));
  assert.equal(erase.erased, true);
  const erased = await runPlugin("show", id);
  assert.equal(erased.status, "released");
  assert.equal(erased.body, null);
  assert.deepEqual(erased.messages, []);
  assert.deepEqual(erased.releasedComponents, release.components);
  for (const clientId of [original, replyImage]) await assert.rejects(image(id, clientId), { code: "feedback_not_found" });
  await assert.rejects(direct("withdraw", { id, revision: releasedAgain.revision }), { code: "feedback_state_conflict" });

  const withdraw = await send(await preview({ operation: "withdraw", id: second.id, revision: 1 }));
  assert.equal(withdraw.withdrawn, true);
  await assert.rejects(image(second.id, secondImage), { code: "feedback_not_found" });
  await assert.rejects(show(second.id), { code: "feedback_not_found" });
  assert.deepEqual(existsSync(imageDirectory) ? readdirSync(imageDirectory) : [], []);

  const deletion = cloudRoute("user.delete", { accountId: maker.user.id });
  const result = await fetch(new URL(deletion.path, origin), {
    method: deletion.method, headers: { ...owner.session, Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ confirmEmail: maker.user.email }),
  });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { deleted: true });
  restart();
  for (const deletedId of [id, second.id]) await assert.rejects(show(deletedId), { code: "feedback_not_found" });
  await assert.rejects(direct("list", {}), { code: "feedback_login_required" });
  assert.equal(existsSync(imageDirectory), false);

  now = expiryRelease.expiresAt - 1;
  owner = signIn("owner");
  assert.equal((await show(expiry.id)).body, "演示到期清理");
  const expiryFile = { id: expiry.id, clientId: expiryImage.clientId };
  assert.deepEqual((await direct("image.get", expiryFile, owner.session)).bytes, png);
  assert.equal(readdirSync(expiryImages).length, 1);
  now++;
  restart();
  const expired = await show(expiry.id);
  assert.equal(expired.body, null);
  assert.equal(expired.status, "released");
  await assert.rejects(direct("image.get", expiryFile, owner.session), { code: "feedback_not_found" });
  assert.deepEqual(existsSync(expiryImages) ? readdirSync(expiryImages) : [], []);
  assert.deepEqual(unexpectedRequests, []);
});
