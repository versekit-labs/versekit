import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { hashFile } from "../../relay/src/client.mjs";
import { localFixture } from "../../../test/plugin/transport-fixture.mjs";
import { windowsProcessCommands } from "../../../scripts/ci/test-service-processes.mjs";

const maker = fileURLToPath(new URL("../../../plugins/hifabu/bin/hifabu", import.meta.url));
const makerEntry = fileURLToPath(new URL("../../../plugins/hifabu/lib/hifabu.mjs", import.meta.url));
const exec = promisify(execFile);
const mib = 1024 ** 2;

async function makeAssets(directory, size, { withSmallFile = false } = {}) {
  const names = withSmallFile ? ["first.mp4", "fixture.mp4"] : ["fixture.mp4"];
  const file = join(directory, names.at(-1));
  writeFileSync(file, "");
  truncateSync(file, size);
  if (withSmallFile) writeFileSync(join(directory, names[0]), "fixture first file");
  const manifest = join(directory, "manifest.json");
  writeFileSync(manifest, JSON.stringify({ title: "离线上传测试", cuts: names.map((asset, i) => ({
    title: `成片 ${i + 1}`, versions: [{ asset, language: "zh" }],
  })) }));
  const hashes = await Promise.all(names.map((name) => hashFile(join(directory, name))));
  return { manifest, hashes };
}

function pidOf(lock) {
  try {
    return Number(readFileSync(lock, "utf8").trim());
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    return 0;
  }
}

function processLine(pid) {
  if (process.platform === "win32") {
    return windowsProcessCommands().find(({ ProcessId }) => ProcessId === pid)?.CommandLine ?? "";
  }
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).trim();
  } catch (err) {
    if (err.status !== 1) throw err;
    return "";
  }
}

function caffeinateFor(pid) {
  return execFileSync("ps", ["ax", "-o", "command="], { encoding: "utf8" })
    .split("\n").some((line) => line.trim().endsWith(`/usr/bin/caffeinate -i -w ${pid}`));
}

async function eventually(probe) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result) return result;
    await wait(30);
  }
  assert.fail("等待上传进程或本机中转超时");
}

async function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), "hf-uploader-"));
  const fixture = await localFixture(directory, { maker, runCommand: (command, args, options) =>
    process.platform === "win32" ? exec(process.execPath, [makerEntry, ...args], options) : exec(command, args, options),
  });
  t.after(async () => {
    const pid = pidOf(fixture.lock);
    if (pid && processLine(pid).includes(" _uploader ")) process.kill(pid, "SIGKILL");
    await fixture.close();
    rmSync(directory, { force: true, recursive: true });
  });
  return { directory, fixture };
}

if (process.argv[2] === "--interactive-fixture") {
  const directory = process.argv[3];
  const fixture = await localFixture(directory, { maker, interactive: true });
  const size = 220 * mib;
  const { manifest, hashes: [sha] } = await makeAssets(directory, size);
  console.log(`FIXTURE ${fixture.origin} bytes=${size} sha256=${sha}`);
  console.log("RUN " + [maker, ...fixture.args, "work", "push", manifest, "--group", "本地测试"].map(JSON.stringify).join(" "));
} else {
  test("ACC-maker-06/07: parent SIGKILL, partial upload retry, one delivery, worker and caffeinate exit", {
    skip: process.platform === "win32" && "requires POSIX process inspection and SIGKILL semantics", timeout: 30_000,
  }, async (t) => {
    const { directory, fixture } = await setup(t);
    const size = 96 * mib;
    const { manifest, hashes: [smallSha, sha] } = await makeAssets(directory, size, { withSmallFile: true });
    // Use a live PID with a stale heartbeat to exercise both parts of the lease.
    writeFileSync(fixture.lock, String(process.pid));
    const stale = new Date(Date.now() - 61_000);
    utimesSync(fixture.lock, stale, stale);
    const gate = Promise.withResolvers();
    let disconnectedAt = 0;
    fixture.interrupt = async (file, blob, req) => {
      if (file !== sha || disconnectedAt || blob.received < mib) return false;
      await gate.promise;
      disconnectedAt = blob.received;
      req.destroy();
      return true;
    };

    const metering = join(directory, "measure-hash.mjs");
    const measurements = join(directory, "hash-ms");
    writeFileSync(metering, `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      if (process.argv.includes("work") && process.argv.includes("push")) {
        const createReadStream = fs.createReadStream;
        fs.createReadStream = (path, ...args) => {
          const started = performance.now();
          const stream = createReadStream(path, ...args);
          stream.on("close", () => fs.appendFileSync(${JSON.stringify(measurements)}, String(performance.now() - started) + "\\n"));
          return stream;
        };
        syncBuiltinESMExports();
      }
    `);
    execFileSync(maker, [...fixture.args, "--help"]);
    const parent = spawn(process.execPath, ["-e", `
      const { spawnSync } = require("node:child_process");
      const started = performance.now();
      const [command, ...args] = process.argv.slice(1);
      const result = spawnSync(command, args, { encoding: "utf8" });
      process.send({ status: result.status, stdout: result.stdout, elapsed: Math.round(performance.now() - started) });
      setInterval(() => {}, 1000);
    `, maker, ...fixture.args, "work", "push", manifest, "--group", "测试"], {
      stdio: ["ignore", "ignore", "inherit", "ipc"],
      env: { ...process.env, NODE_OPTIONS: [process.env.NODE_OPTIONS, "--import=" + pathToFileURL(metering)].filter(Boolean).join(" ") },
    });
    const parentExit = once(parent, "exit");
    t.after(() => parent.kill("SIGKILL"));
    const [{ status, stdout, elapsed }] = await once(parent, "message");
    assert.equal(status, 0, stdout);
    const { id, state } = JSON.parse(stdout);
    assert.equal(state, "pending");
    const hashMs = Math.round(readFileSync(measurements, "utf8").trim().split("\n").reduce((sum, ms) => sum + Number(ms), 0));
    assert.ok(elapsed - hashMs < 1000, `96 MiB work push took ${elapsed} ms, including ${hashMs} ms for SHA-256`);
    const pid = await eventually(() => pidOf(fixture.lock) !== process.pid && pidOf(fixture.lock));
    assert.match(processLine(pid), / _uploader /);
    if (process.platform === "darwin") await eventually(() => caffeinateFor(pid));
    assert.equal(fixture.deliveries.size, 0);
    parent.kill("SIGKILL");
    assert.deepEqual(await parentExit, [null, "SIGKILL"]);
    gate.resolve();

    await eventually(() => fixture.deliveries.has(id) && !existsSync(fixture.lock));
    assert.equal(fixture.deliveries.size, 1);
    assert.equal(fixture.blobs.get(sha).sha, sha);
    assert.deepEqual(fixture.blobs.get(sha).offsets, [0, disconnectedAt]);
    assert.ok(disconnectedAt >= mib);
    assert.deepEqual(fixture.blobs.get(smallSha).offsets, [0], "completed blob must not be sent again");
    await eventually(() => !processLine(pid));
    if (process.platform === "darwin") await eventually(() => !caffeinateFor(pid));
    t.diagnostic(`work push pending in ${elapsed} ms including ${hashMs} ms for SHA-256; parent=${parent.pid} SIGKILL; worker=${pid} exited`);
    t.diagnostic(`PUT offsets [0,${disconnectedAt}]; completed blob offsets [0]; deliveries=1 id=${id} SHA-256=${sha}`);
  });

  test("ACC-maker-08: delivery list takes over after uploader SIGKILL and reports persisted progress", {
    skip: process.platform === "win32" && "requires POSIX process inspection and SIGKILL semantics", timeout: 30_000,
  }, async (t) => {
    const { directory, fixture } = await setup(t);
    const { manifest, hashes: [sha] } = await makeAssets(directory, 32 * mib);
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    let resumedAt;
    fixture.interrupt = async (_file, blob) => {
      if (blob.offsets.length === 1 && blob.received >= mib) {
        await first.promise;
        return true;
      }
      if (blob.offsets.length === 2 && blob.received >= resumedAt + mib) await second.promise;
      return false;
    };
    const { id, state } = await fixture.run("work", "push", manifest, "--group", "测试");
    assert.equal(state, "pending");
    await eventually(() => fixture.blobs.get(sha)?.received >= mib);
    const before = pidOf(fixture.lock);
    resumedAt = fixture.blobs.get(sha).received;
    process.kill(before, "SIGKILL");
    await eventually(() => !processLine(before));
    first.resolve();
    assert.ok(existsSync(fixture.lock), "SIGKILL leaves a stale lock");

    await Promise.all(Array.from({ length: 6 }, () => fixture.run("delivery", "list")));
    const after = await eventually(() => pidOf(fixture.lock) !== before && pidOf(fixture.lock));
    const running = await eventually(async () => {
      const view = await fixture.run("delivery", "show", id);
      if (view.state === "uploading" && view.progress.bytes > resumedAt && view.progress.percent < 100) return view;
    });
    assert.ok(running.progress.etaSeconds > 0);
    assert.equal(pidOf(fixture.lock), after);
    assert.deepEqual(fixture.blobs.get(sha).offsets, [0, resumedAt]);
    second.resolve();

    await eventually(() => fixture.deliveries.has(id) && !existsSync(fixture.lock));
    assert.equal(fixture.deliveries.size, 1);
    assert.equal(fixture.blobs.get(sha).sha, sha);
    assert.equal((await fixture.run("delivery", "show", id)).state, "waiting");
    t.diagnostic(`uploader ${before} SIGKILL; delivery list started ${after}; resumed offset=${resumedAt}; local bytes=${running.progress.bytes}, ETA=${running.progress.etaSeconds}s; remote state=waiting`);
  });

  async function versionedAsset(directory, group, key = "offline/17") {
    const { manifest, hashes: [sha256] } = await makeAssets(directory, 1024);
    const doc = {
      schema: "hifabu.delivery/1", work: { key, title: "分组检查" },
      cuts: [{ video: { name: "fixture.mp4", size: 1024, sha256 } }], target: { group }, from: { client: "maker-test" },
    };
    writeFileSync(manifest, JSON.stringify(doc));
    return { manifest, doc };
  }

  const recordOf = (fixture, id) => JSON.parse(readFileSync(join(fixture.dataDir, "queue", id + ".json"), "utf8"));
  const queuedWith = async (fixture, id, code) => eventually(() => {
    const row = recordOf(fixture, id);
    return row.job?.errorCode === code && row;
  });

  test("ACC-plugin-flow-03: missing group is replaced or chosen on the original delivery", { timeout: 15_000 }, async (t) => {
    for (const groups of [["已有组"], ["甲组", "乙组"]]) {
      await t.test(groups.join("、"), async (t) => {
        const { directory, fixture } = await setup(t);
        const group = "以前的组";
        const { manifest } = await versionedAsset(directory, group);
        fixture.groupSnapshot = { groups: groups.map((name) => ({ name, accounts: [] })) };
        const { id, state } = await fixture.run("work", "push", manifest);
        assert.equal(state, "pending");
        const target = groups.at(-1);
        if (groups.length > 1) {
          const { event, job } = await queuedWith(fixture, id, "group_not_found");
          assert.deepEqual(event, { type: "delivery.upload_queued", at: job.updatedAt, error_code: "group_not_found" });
          const waiting = await fixture.run("delivery", "show", id);
          assert.equal(waiting.state, "queued");
          assert.deepEqual(waiting.groupOptions, groups);
          assert.match(waiting.message, /请选择账号组/);
          assert.equal(fixture.deliveries.size, 0);
          await assert.rejects(fixture.run("delivery", "retarget", id, "--group", "无效组"), ({ stdout }) => {
            assert.equal(JSON.parse(stdout).error.code, "group_not_found");
            return true;
          });
          assert.equal((await fixture.run("delivery", "retarget", id, "--group", target)).id, id);
        }
        const row = await eventually(() => fixture.deliveries.get(id));
        assert.equal(row.group, target);
        assert.equal(row.manifest.target.group, target);
        assert.equal(fixture.deliveries.size, 1);
        await eventually(() => !existsSync(fixture.lock));
        assert.match((await fixture.run("delivery", "show", id)).notice, new RegExp(target));
      });
    }
  });

  test("ACC-plugin-flow-03: upload renews login once, keeps a rejected job, and resumes after login", { timeout: 15_000 }, async (t) => {
    for (const limit of [1, 2]) {
      await t.test(limit === 1 ? "automatic refresh" : "login required", async (t) => {
        const { directory, fixture } = await setup(t);
        const { manifest } = await versionedAsset(directory, "已有组");
        const tokens = [];
        const refreshCounts = [];
        let rejects = 0;
        fixture.response = (url, req) => {
          if (!url.pathname.startsWith("/v1/blobs/") || req.method !== "PUT") return;
          tokens.push(req.headers.authorization);
          refreshCounts.push(fixture.refreshRequests);
          if (rejects++ < limit) return { status: 401, body: { error: "unauthorized", message: "internal" } };
        };
        const { id } = await fixture.run("work", "push", manifest);
        if (limit === 2) {
          const { job } = await queuedWith(fixture, id, "unauthorized");
          assert.equal(job.hold, "login");
          assert.equal(tokens.length, 2);
          assert.equal((await fixture.run("delivery", "show", id)).message, "请重新登录 Hifabu，已排队的投递会接着传。");
          assert.equal(fixture.deliveries.size, 0);
          await eventually(() => !existsSync(fixture.lock));
          await fixture.run("cloud", "login");
        }
        await eventually(() => fixture.deliveries.has(id));
        assert.equal(tokens.length, limit + 1);
        assert.notEqual(tokens[0], tokens[1]);
        assert.equal(refreshCounts[1], refreshCounts[0] + 1);
        assert.equal(fixture.deliveries.size, 1);
      });
    }
  });

  test("ACC-plugin-flow-03/10: capacity and a disabled upload stay queued with a longer delay", { timeout: 15_000 }, async (t) => {
    for (const [code, status, message] of [
      ["disk_low", 507, "Hifabu 传片空间暂时满了，已排队，空出来会自动接着传。"],
      ["relay_disabled", 403, "传片还没开通：到 hifabu.com 的「我的 Hifabu」点「申请开通」，通常一个工作日。开通后会自动接着传，不用再说"],
    ]) {
      await t.test(code, async (t) => {
        const { directory, fixture } = await setup(t);
        const { manifest } = await versionedAsset(directory, "已有组");
        fixture.response = (url, req) => {
          const blocked = code === "relay_disabled" ? url.pathname.startsWith("/v1/")
            : url.pathname.startsWith("/v1/blobs/") && req.method === "PUT";
          if (blocked) return { status, body: { error: code } };
        };
        if (code === "relay_disabled") {
          const preview = await fixture.run("work", "push", manifest, "--dry-run");
          assert.equal(preview.dryRun, true);
          assert.deepEqual(preview.warnings.find((warning) => warning.code === code), { code, message });
        }
        const submission = await fixture.run("work", "push", manifest);
        const { id } = submission;
        assert.equal(submission.state, "pending");
        if (code === "relay_disabled") assert.ok(submission.message.includes(message));
        const { job, event } = await queuedWith(fixture, id, code);
        assert.equal(job.retryAt - job.updatedAt, 30_000);
        assert.equal(event.error_code, code);
        const view = await fixture.run("delivery", "show", id);
        assert.equal(view.state, "queued");
        assert.equal(view.message, message);
        assert.equal(view.reason, message);
        if (code === "relay_disabled") {
          assert.equal((await fixture.run("delivery", "list")).deliveries.find((row) => row.id === id)?.message, message);
        }
        assert.equal(fixture.deliveries.size, 0);
        // Simulate the retry deadline passing while this computer was off.
        const pid = pidOf(fixture.lock);
        process.kill(pid, "SIGKILL");
        const queueFile = join(fixture.dataDir, "queue", id + ".json");
        writeFileSync(queueFile, JSON.stringify({ job: { ...job, retryAt: Date.now() - 1 }, event }));
        fixture.response = null;
        await fixture.run("delivery", "show", id);
        await eventually(() => fixture.deliveries.has(id));
        assert.equal(fixture.deliveries.size, 1);
      });
    }
  });

  test("ACC-plugin-flow-04/05/08: a multi-version delivery with multiple covers survives offline and normalizes on upload", { timeout: 15_000 }, async (t) => {
    const { directory, fixture } = await setup(t);
    const { manifest, doc } = await versionedAsset(directory, "已有组");
    const cover = async (name, width, height) => {
      const bytes = Buffer.alloc(33);
      Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(bytes);
      bytes.writeUInt32BE(width, 16);
      bytes.writeUInt32BE(height, 20);
      const path = join(directory, name);
      writeFileSync(path, bytes);
      return { name, size: bytes.length, sha256: await hashFile(path) };
    };
    const portrait = await cover("封面.png", 1080, 1440);
    const other = await cover("通用.png", 1650, 1000);
    Object.assign(doc.cuts[0], { title: "B站版", platforms: ["bilibili"], covers: { "16:9": portrait, "1:1": other } });
    doc.cuts.push({ video: doc.cuts[0].video, title: "英文版", language: "en", platforms: ["youtube"] });
    writeFileSync(manifest, JSON.stringify(doc));
    fixture.response = (url) => url.pathname === "/v1/ping" ? "incomplete" : null;
    assert.ok((await fixture.run("work", "push", manifest, "--dry-run")).warnings.some(({ code }) => code === "interrupted"));
    fixture.response = (url) => url.pathname.startsWith("/v1/") ? "disconnect" : null;

    const preview = await fixture.run("work", "push", manifest, "--dry-run");
    assert.equal(preview.dryRun, true);
    assert.ok(preview.warnings.some(({ message }) => message === "封面.png 实际是 3:4，按 3:4 用了。"));
    assert.ok(preview.warnings.some(({ message }) => message === "通用.png 实际是 1650×1000，按通用封面用了。"));
    const delivery = await fixture.run("work", "push", manifest);
    const resumeText = "已经排队。这台电脑开着就会接着传；重启后，下次用 Hifabu 时接着传。";
    assert.ok(delivery.message.includes(resumeText));
    await queuedWith(fixture, delivery.id, "unreachable");
    assert.equal((await fixture.run("delivery", "show", delivery.id)).message, resumeText);
    assert.equal(fixture.deliveries.size, 0);

    fixture.publisherFeatures = fixture.relayFeatures = ["cut-covers", "cut-targets"];
    fixture.groupSnapshot = { features: fixture.publisherFeatures, groups: [{ name: "已有组", accounts: [
      { platform: "bilibili", name: "B" }, { platform: "youtube", name: "Y" },
    ] }] };
    fixture.response = null;
    const row = await eventually(() => fixture.deliveries.get(delivery.id));
    assert.equal(row.manifest.cuts.length, 2);
    assert.deepEqual(row.manifest.cuts[0].covers, { "3:4": portrait });
    assert.deepEqual(row.manifest.cuts[0].cover, other);
    assert.equal(row.manifest.cuts[1].language, "en");
    assert.equal(fixture.deliveries.size, 1);
  });

  test("ACC-plugin-flow-09: use same-episode published evidence only when a history record is missing", { timeout: 15_000 }, async (t) => {
    const { directory, fixture } = await setup(t);
    const { manifest, doc } = await versionedAsset(directory, "已有组");
    const preview = () => fixture.run("work", "push", manifest, "--dry-run");
    assert.equal((await preview()).publishedChangedPreviewNote, null);

    const add = (id, key, summary) => fixture.deliveries.set(id, {
      id, manifest: { ...doc, work: { ...doc.work, key } }, group: doc.target.group, state: "ingested", summary,
    });
    const published = { kept: [{ cut: doc.work.title, platform: "bilibili", state: "published_limited" }] };
    const missing = "dl_1111111111111111";
    add(missing, doc.work.key);
    add("dl_2222222222222222", "offline/another", published);
    assert.equal((await preview()).publishedChangedPreviewNote, null);
    add("dl_3333333333333333", doc.work.key, published);
    fixture.response = (url) => url.pathname.endsWith(missing) ? { status: 404, body: { error: "not_found" } } : null;
    assert.equal((await preview()).publishedChangedPreviewNote, "找不到上次交付记录，以正式回报为准。");
  });
}
