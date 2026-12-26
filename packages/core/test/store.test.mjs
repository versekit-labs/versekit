// Store rules that the CLI relies on: one publish per work+account, a new publish waits for a
// person's confirmation (#146) and confirming it queues it, and a bad value fails with a sentence
// rather than a constraint error.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-store-"));

const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const { recordSnapshot } = await import("../src/publish-flow.mjs");
const { DatabaseSync } = await import("node:sqlite");

const db = () => core.open();

let groupId = null;

before(() => {
  core.migrate();
  groupId = store.addGroup({ name: "store 测试组" }).id;
  store.addAccount({ platform: "tiktok", handle: "@main", groupId });
  store.addAccount({ platform: "bilibili", handle: "@b", groupId });
});

test("ACC-arch-09 旧本机库只加暂停列和账本，已有账号数据保留", () => {
  const home = process.env.HIFABU_HOME;
  process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-old-account-"));
  try {
    const { db: file } = core.ensureDirs();
    const old = new DatabaseSync(file);
    old.exec(`
      CREATE TABLE account (
        id TEXT PRIMARY KEY, platform TEXT NOT NULL, handle TEXT NOT NULL, display_name TEXT,
        credential_ref TEXT, state TEXT NOT NULL DEFAULT 'ok', is_manual INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER, last_ok_at INTEGER, created_at INTEGER NOT NULL, UNIQUE(platform, handle)
      );
      INSERT INTO account (id, platform, handle, is_manual, created_at) VALUES ('old','douyin','@old',1,10);
    `);
    old.close();
    core.migrate();
    const row = db().prepare("SELECT handle, is_manual, paused_until, pause_reason FROM account WHERE id='old'").get();
    assert.deepEqual({ ...row }, { handle: "@old", is_manual: 1, paused_until: null, pause_reason: null });
    db().prepare("INSERT INTO collect_budget (account_id,day) VALUES ('old','2026-12-05')").run();
    core.migrate();
    assert.deepEqual({ ...store.getCollectBudget("old", "2026-12-05") }, { sessions: 0, pages: 0 });
  } finally {
    core.close();
    process.env.HIFABU_HOME = home;
  }
});

test("creating a publish waits for confirmation; confirming queues it on the account's lane", () => {
  const work = store.createWork({ title: "第一条", assetPath: "/tmp/a.mp4" });
  const { id, state, queued } = store.createPublish({ timeSource: "user", workId: work.id, accountId: store.listAccounts()[0].id });
  assert.equal(state, "pending_confirm");
  assert.equal(queued, false);
  assert.equal(db().prepare("SELECT COUNT(*) n FROM run WHERE target_id=?").get(id).n, 0, "未确认不排 run");
  store.approvePublishes({ publishId: id });
  const run = db().prepare("SELECT * FROM run WHERE target_id=?").get(id);
  assert.equal(run.kind, "publish");
  assert.equal(run.state, "queued");
  assert.ok(run.lane, "lane 决定同账号串行");
});

test("the same work cannot be published twice to the same account", () => {
  const work = store.createWork({ title: "重复", assetPath: "/tmp/a.mp4" });
  const account = store.listAccounts()[0];
  store.createPublish({ timeSource: "user", workId: work.id, accountId: account.id });
  assert.throws(() => store.createPublish({ timeSource: "user", workId: work.id, accountId: account.id }), /只能有一条发布/);
});

test("mode and visibility are validated, not stored blindly", () => {
  const work = store.createWork({ title: "校验", assetPath: "/tmp/a.mp4" });
  const account = store.listAccounts()[0];
  assert.throws(() => store.createPublish({ timeSource: "user", workId: work.id, accountId: account.id, mode: "yolo" }), /发布模式/);
  assert.throws(() => store.createPublish({ timeSource: "user", workId: work.id, accountId: account.id, visibility: "unlisted" }), /可见性/);
});

test("a scheduled publish, once confirmed, is queued but not runnable before its time", () => {
  const work = store.createWork({ title: "定时", assetPath: "/tmp/a.mp4" });
  const at = Date.now() + 3600e3;
  const { id } = store.createPublish({ timeSource: "user", workId: work.id, accountId: store.listAccounts()[0].id, scheduledAt: at });
  store.approvePublishes({ publishId: id });
  const run = db().prepare("SELECT run_after FROM run WHERE target_id=?").get(id);
  assert.equal(run.run_after, at);
});

test("manual mode does not queue work — nobody asked the machine to do anything", () => {
  const work = store.createWork({ title: "手动", assetPath: "/tmp/a.mp4" });
  const { id, queued } = store.createPublish({ timeSource: "user", workId: work.id, accountId: store.listAccounts()[0].id, mode: "manual" });
  assert.equal(queued, false);
  assert.equal(db().prepare("SELECT COUNT(*) n FROM run WHERE target_id=?").get(id).n, 0);
  // 人确认了也一样：manual 只记跟踪，不排 run。
  const [approved] = store.approvePublishes({ publishId: id }).approved;
  assert.equal(approved.runId, null);
  assert.equal(db().prepare("SELECT COUNT(*) n FROM run WHERE target_id=?").get(id).n, 0);
});

test("accountsForPlatforms reports what is missing instead of silently skipping it", () => {
  const { accounts, missing } = store.accountsForPlatforms(["tiktok", "youtube"]);
  assert.equal(accounts.length, 1);
  assert.deepEqual(missing, ["youtube"]);
});

test("stats returns the latest snapshot per publish, with source and status", () => {
  const work = store.createWork({ title: "数据", assetPath: "/tmp/a.mp4" });
  const account = store.listAccounts().find(({ platform }) => platform === "tiktok");
  const { id } = store.createPublish({ timeSource: "user", workId: work.id, accountId: account.id });
  store.approvePublishes({ publishId: id });
  core.transitionPublish(id, "auto_running");
  core.transitionPublish(id, "published", { patch: { external_id: "7200000000000000001", published_at: 100 } });
  recordSnapshot({ publishId: id, capturedAt: 1000, source: "intercept", status: "ok", metrics: { play: 1 } });
  recordSnapshot({ publishId: id, capturedAt: 2000, source: "intercept", status: "partial", metrics: { play: 9 } });

  const [row] = store.listStats({ publishId: id });
  assert.equal(row.latest.capturedAt, 2000);
  assert.equal(row.latest.metrics.play, 9);
  assert.equal(row.latest.status, "partial");
});

test("adding the same account twice is idempotent, not a crash", () => {
  const otherGroup = store.addGroup({ name: "store 幂等组" }).id;
  const first = store.addAccount({ platform: "tiktok", handle: "@again", groupId: otherGroup });
  const second = store.addAccount({ platform: "tiktok", handle: "@again", groupId: otherGroup });
  assert.equal(first.id, second.id);
  assert.equal(second.existed, true);
});

test("range parsing rejects nonsense instead of returning everything", () => {
  assert.throws(() => store.rangeCutoff("last-year"), /时间范围/);
  assert.equal(store.rangeCutoff("all"), 0);
});

test("ACC-publish-at-06/ACC-arch-09 新库与旧库都有可空 requested_at，重启保留数据", () => {
  const column = () => db().prepare("SELECT type, [notnull] FROM pragma_table_info('publish') WHERE name = 'requested_at'").get();
  assert.deepEqual({ ...column() }, { type: "INTEGER", notnull: 0 });
  const accountId = store.listAccounts({ groupId })[0].id;
  const work = store.createWork({ title: "迁移旧排期", assetPath: "/tmp/old-publish-times.mp4" });
  const scheduledAt = Date.now() + 3600e3;
  const { id } = store.createPublish({ timeSource: "user", workId: work.id, accountId, scheduledAt });
  assert.equal(store.getPublish(id).requested_at, null);
  const snapshot = () => db().prepare("SELECT * FROM publish ORDER BY id").all();
  db().exec("ALTER TABLE publish DROP COLUMN requested_at");
  const before = snapshot();
  core.close();
  core.migrate();
  assert.deepEqual({ ...column() }, { type: "INTEGER", notnull: 0 });
  assert.deepEqual(snapshot().map(({ requested_at, ...row }) => {
    assert.equal(requested_at, null);
    return row;
  }), before.map((row) => ({ ...row })));
  db().prepare("UPDATE publish SET requested_at = ? WHERE id = ?").run(scheduledAt - 60e3, id);
  const upgraded = snapshot();
  core.close();
  core.migrate();
  assert.deepEqual(snapshot(), upgraded);
  assert.equal(store.getPublish(id).requested_at, scheduledAt - 60e3);
});
