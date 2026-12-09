// Adapter discovery + wiring: a real package on disk must be found, validated, and its publish
// handler must be reachable through the runner. This is the seam where a bad package would
// otherwise take down the whole daemon.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attachVersion } from "./fixtures/attach-version.mjs";

process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-adapter-"));

const core = await import("../src/index.mjs");
const { loadAdapters, buildHandlers } = await import("../src/adapters.mjs");
const { validateAdapter } = await import("../src/contract.mjs");
const { AdapterError } = await import("../src/errors.mjs");
const { createRunner } = await import("../src/runner.mjs");
const { showWork } = await import("../src/store.mjs");

function fakePackage(root, name, source) {
  const dir = join(root, name);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, type: "module", exports: { ".": { import: "./src/index.mjs" } } }));
  writeFileSync(join(dir, "src", "index.mjs"), source);
}

test("a valid adapter package is discovered and exposed", async () => {
  const root = mkdtempSync(join(tmpdir(), "vk-pkg-"));
  fakePackage(root, "adapter-fake", `
    export default {
      platform: "fake",
      capabilities: { publish: "web", collect: "web" },
      ready: () => null,
      async publish() { globalThis.__published = true; },
      async collect() { return {}; },
    };`);
  const { adapters, errors } = await loadAdapters({ root });
  assert.deepEqual(errors, []);
  assert.equal(adapters.length, 1);
  assert.equal(adapters[0].platform, "fake");
  assert.equal(adapters[0].publish, "web");
});

test("a broken adapter is reported, not fatal", async () => {
  const root = mkdtempSync(join(tmpdir(), "vk-pkg-"));
  fakePackage(root, "adapter-bad", `export default { platform: "bad" };`);
  const { adapters, errors } = await loadAdapters({ root });
  assert.equal(adapters.length, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /ready/);
});

test("publish handler routes to the adapter of the publish's platform", async () => {
  core.migrate();
  const db = core.open();
  db.prepare("INSERT INTO account (id, platform, handle, created_at) VALUES ('a9','fake','@f',1)").run();
  db.prepare("INSERT INTO work (id, title, asset_path, created_at) VALUES ('w9','t','/tmp/a.mp4',1)").run();
  db.prepare("INSERT INTO publish (id, work_id, account_id, created_at, updated_at) VALUES ('p9','w9','a9',1,1)").run();
  attachVersion(db, "p9");

  const root = mkdtempSync(join(tmpdir(), "vk-pkg-"));
  fakePackage(root, "adapter-fake", `
    export default {
      platform: "fake",
      capabilities: { publish: "web", collect: "web" },
      ready: () => null,
      async publish({ publishId }) { globalThis.__seen = publishId; return { id: "vid1", url: "https://t.test/vid1", visibility: "public", state: "published" }; },
      async collect() { return {}; },
    };`);
  const { adapters } = await loadAdapters({ root });
  const handlers = buildHandlers(adapters);

  core.enqueue({ kind: "publish", targetType: "publish", targetId: "p9", lane: "a9" });
  const runner = createRunner({ handlers, log: () => {} });
  await runner.tick();

  assert.equal(globalThis.__seen, "p9");
  assert.equal(db.prepare("SELECT state FROM run WHERE target_id='p9'").get().state, "done");
  const row = db.prepare("SELECT state, external_id, external_url FROM publish WHERE id='p9'").get();
  assert.equal(row.state, "published");
  assert.equal(row.external_id, "vid1");
  assert.match(row.external_url, /vid1$/);
});

test("a publish with no installed adapter fails with a readable reason", async () => {
  core.migrate();
  const db = core.open();
  db.prepare("INSERT INTO account (id, platform, handle, created_at) VALUES ('a8','douyin','@d',1)").run();
  db.prepare("INSERT INTO work (id, title, asset_path, created_at) VALUES ('w8','t','/tmp/a.mp4',1)").run();
  db.prepare("INSERT INTO publish (id, work_id, account_id, created_at, updated_at) VALUES ('p8','w8','a8',1,1)").run();

  const root = mkdtempSync(join(tmpdir(), "vk-pkg-"));
  fakePackage(root, "adapter-fake", `export default { platform: "fake", ready: () => null, async publish() {} };`);
  const { adapters } = await loadAdapters({ root });
  const handlers = buildHandlers(adapters);
  core.enqueue({ kind: "publish", targetType: "publish", targetId: "p8", lane: "a8" });
  const runner = createRunner({ handlers, log: () => {} });
  await runner.tick();

  const row = db.prepare("SELECT state, last_error FROM run WHERE target_id='p8'").get();
  assert.equal(row.state, "queued", "第一次失败应退避重试，而不是直接判死");
  assert.match(row.last_error, /没有 douyin 适配器/);
});

const leaveNote = "页面问是否离开，已离开";
const coverNote = "已把封面居中裁成 4:3";

function noteFixture(publish, timeoutOptions) {
  core.migrate();
  const db = core.open();
  const accountId = core.newId("acc");
  const workId = core.newId("work");
  const publishId = core.newId("pub");
  db.prepare("INSERT INTO account (id, platform, handle, created_at) VALUES (?, 'fake', ?, 1)").run(accountId, accountId);
  db.prepare("INSERT INTO work (id, title, asset_path, created_at) VALUES (?, '提示测试', '/tmp/a.mp4', 1)").run(workId);
  db.prepare("INSERT INTO publish (id, work_id, account_id, created_at, updated_at) VALUES (?, ?, ?, 1, 1)").run(publishId, workId, accountId);
  attachVersion(db, publishId);
  const adapter = validateAdapter({ platform: "fake", capabilities: { publish: "web" }, ready: () => null, publish });
  const handlers = buildHandlers([adapter], timeoutOptions);
  const run = { id: core.newId("run"), target_id: publishId, attempts: 0 };
  return {
    run,
    publish: () => handlers.publish(run),
    notes: () => showWork(workId).cuts[0].publishes[0].notes,
    events: () => db.prepare(`SELECT type, created_at, payload_json FROM event
      WHERE publish_id = ? AND type IN ('publish.needs_followup', 'publish.attempt_failed') ORDER BY created_at, rowid`).all(publishId),
  };
}

const resultWithNotes = (...notes) => ({ id: "note1", url: "https://example.test/note1", visibility: "public", state: "published", notes });

test("ACC-nav-dialog-02 合并回调和适配器结果提示，同一句只记一次", async () => {
  const fixture = noteFixture(async ({ onNote }) => {
    onNote(leaveNote);
    onNote(leaveNote);
    return resultWithNotes(leaveNote, coverNote);
  });
  await fixture.publish();
  const [event] = fixture.events();
  assert.equal(event.type, "publish.needs_followup");
  assert.deepEqual(fixture.notes(), [{ at: event.created_at, hint: `${leaveNote}；${coverNote}` }]);
});

test("ACC-nav-dialog-02 抛错后保留提示，同一 run 重试仍能记录新的提示", async () => {
  const fixture = noteFixture(async ({ onNote }) => {
    if (fixture.run.attempts === 0) {
      onNote(leaveNote);
      onNote(leaveNote);
      throw new AdapterError("network_unreachable", "离线测试：发布中断");
    }
    return resultWithNotes(coverNote);
  });
  await assert.rejects(fixture.publish(), { code: "network_unreachable" });
  const [first] = fixture.events();
  assert.equal(first.type, "publish.attempt_failed");
  assert.deepEqual(JSON.parse(first.payload_json), {
    error_code: "network_unreachable",
    message: "离线测试：发布中断",
    kind: "notes",
    hint: leaveNote,
  });

  fixture.run.attempts++;
  await fixture.publish();
  const [failed, retried] = fixture.events();
  assert.deepEqual(fixture.notes(), [
    { at: failed.created_at, hint: leaveNote },
    { at: retried.created_at, hint: coverNote },
  ]);
});

test("ACC-nav-dialog-02 超时仍保留中止前的提示", async () => {
  const fixture = noteFixture(async ({ onNote, signal }) => {
    onNote(leaveNote);
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    onNote("已中止后的提示");
  }, { publishTimeoutMs: 25 });
  await assert.rejects(fixture.publish(), { code: "timeout" });
  const [event] = fixture.events();
  assert.equal(event.type, "publish.attempt_failed");
  assert.equal(JSON.parse(event.payload_json).hint, leaveNote);
  assert.deepEqual(fixture.notes(), [{ at: event.created_at, hint: leaveNote }]);
});
