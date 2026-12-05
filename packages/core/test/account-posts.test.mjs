import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as core from "../src/index.mjs";
import * as store from "../src/store.mjs";
import { createCoreHandlers } from "../src/handlers.mjs";
import { applyPublishResult, recordSnapshot } from "../src/publish-flow.mjs";
import { baselineFor, DAY_MS } from "../src/baseline.mjs";
import { listAccountViews } from "../src/overview.mjs";
import { listSinceReached, validateAdapter } from "../src/contract.mjs";

const NOW = 1_795_000_000_000;
const BV = "BV1AB2345678";
const conn = () => core.open();
let home;

beforeEach(() => {
  home = process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-posts-"));
});
afterEach(() => {
  core.close();
  rmSync(home, { recursive: true, force: true });
});

function oldSchema() {
  core.ensureDirs();
  const old = readFileSync(new URL("../src/schema.sql", import.meta.url), "utf8")
    .split("-- account posts migration v1")[0].replace("  last_collected_at INTEGER,\n", "");
  conn().exec(old);
}

function publish(accountId, { state = "published", externalId = null, at = NOW, title = "标题", copy = null } = {}) {
  const work = store.createWork({ title, assetPath: "/tmp/post-test.mp4" });
  const { id } = store.createPublish({ workId: work.id, accountId });
  conn().prepare(
    "UPDATE publish SET state = ?, external_id = ?, published_at = ?, updated_at = ?, overrides_json = ? WHERE id = ?",
  ).run(state, externalId, ["published", "published_limited"].includes(state) ? at : null, at,
    copy ? JSON.stringify({ copy }) : null, id);
  return id;
}

function account(platform, handle = "@post-test") {
  const groupId = store.addGroup({ name: `${platform} ${handle}` }).id;
  return store.addAccount({ platform, handle, groupId }).id;
}

function legacySnapshot(publishId, at, metricsJson, status = "ok") {
  conn().prepare("INSERT INTO snapshot VALUES (?,?,?,?,?,?)").run(core.newId("old"), publishId, at, "api", status, metricsJson);
}

const item = (externalId, publishedAt, extra = {}) => ({ externalId, publishedAt, source: "intercept", metrics: { play: 11 }, ...extra });
const post = (accountId, externalId) => conn().prepare("SELECT * FROM post WHERE account_id = ? AND external_id = ?").get(accountId, externalId);
const snapshots = () => conn().prepare("SELECT * FROM post_snapshot ORDER BY captured_at, id").all();

test("ACC-data-01 古库切换保留 stats.works 和 series 输出，同时统一新表里的键名", () => {
  oldSchema();
  const bili = account("bilibili");
  const id = publish(bili, { externalId: BV });
  legacySnapshot(id, NOW + 1000, '{"views":0,"likes":3,"unmapped":"原样返回"}', "partial");
  legacySnapshot(id, NOW + DAY_MS, '{"views":10,"shares":3,"人均观看秒":8}');
  const skipped = [
    publish(account("shipinhao"), { externalId: "平台草稿短标题" }),
    publish(account("tiktok-api"), { externalId: "7200000000000000001" }),
    publish(bili, { externalId: "草稿占位" }),
    publish(bili, { externalId: "BV0123456788", state: "queued" }),
  ];
  for (const skip of skipped) legacySnapshot(skip, NOW + 1234, '{"play":9}');
  const onlyFailed = publish(bili, { externalId: "BV0123456789" });
  legacySnapshot(onlyFailed, NOW + 2345, '{}', "failed");
  const handlers = createCoreHandlers();
  const args = { publishId: id, group: store.getAccount(bili).group_id };
  const previous = handlers["stats.works"](args);
  const series = store.seriesFor({ publishId: id });

  core.migrate();
  assert.equal(store.postStorageReady(), true);
  assert.deepEqual(handlers["stats.works"](args), previous);
  assert.deepEqual(store.seriesFor({ publishId: id }), series);
  assert.deepEqual(snapshots().map((s) => JSON.parse(s.metrics_json)), [
    { play: 0, like: 3 }, { play: 10, share: 3, avg_view_seconds: 8 },
  ]);
  assert.equal(post(bili, BV).publish_id, id);
  assert.equal(post(bili, BV).last_checked_at, NOW + DAY_MS);
  assert.equal(listAccountViews().find(({ id }) => id === bili).lastCollectedAt, NOW + DAY_MS);
  assert.equal(conn().prepare("SELECT COUNT(*) AS n FROM post").get().n, 2);
  assert.deepEqual(store.seriesFor({ publishId: onlyFailed }), []);
  for (const skip of skipped) assert.deepEqual(store.seriesFor({ publishId: skip }), []);
  assert.equal(conn().prepare("SELECT COUNT(*) AS n FROM snapshot").get().n, 7);
  const afterUpgrade = snapshots();
  core.migrate();
  assert.deepEqual(snapshots(), afterUpgrade);
});

test("ACC-data-01 迁移中途失败则回滚表和标记，旧读写继续并提示，修复后可重跑", () => {
  oldSchema();
  const bili = account("bilibili");
  const id = publish(bili, { externalId: BV });
  legacySnapshot(id, NOW + 1, '{"play":9}');
  legacySnapshot(id, NOW + 2, 'broken JSON');
  core.migrate();
  assert.equal(store.postStorageReady(), false);
  assert.equal(conn().prepare("SELECT 1 FROM sqlite_master WHERE name = 'post'").get(), undefined);
  assert.equal(conn().prepare("PRAGMA table_info(account)").all().some(({ name }) => name === "last_collected_at"), false);
  const ev = store.listEvents().find(({ type }) => type === "collect.post_migration_failed");
  assert.equal(ev.payload.error_code, "post_migration_failed");
  assert.equal(ev.payload.message, "数据升级没完成，已记录");
  const handlers = createCoreHandlers();
  assert.equal(handlers["stats.works"]({ publishId: id }).rows[0].latest.metrics.play, 9, "坏行本身不应挡住旧数据页");

  recordSnapshot({ publishId: id, capturedAt: NOW + 3, source: "api", status: "ok", metrics: { play: 11 } });
  const fallback = handlers["stats.works"]({ publishId: id });
  assert.equal(fallback.migrationWarning, "数据升级没完成，已记录");
  assert.equal(fallback.rows[0].latest.metrics.play, 11);
  assert.equal(listAccountViews().find(({ id }) => id === bili).lastCollectedAt, NOW + 3);
  conn().prepare("UPDATE snapshot SET metrics_json = ? WHERE captured_at = ?").run('{"play":10}', NOW + 2);
  core.migrate();
  assert.equal(store.postMigrationWarning(), null);
  assert.deepEqual(store.seriesFor({ publishId: id }).map(({ metrics }) => metrics.play), [9, 10, 11]);
});

test("ACC-data-01 发布回执挂已见作品；相同指标刷新时间，24 小时点仍可用", () => {
  core.migrate();
  const bili = account("bilibili");
  store.recordListPage(bili, [item(BV, NOW)], { capturedAt: NOW + 100 });
  const originalPost = post(bili, BV).id;
  const other = account("bilibili", "@other");
  store.recordListPage(other, [item(BV, NOW)], { capturedAt: NOW + 100 });
  const id = publish(bili, { state: "auto_running" });
  applyPublishResult(id, { id: BV, url: "https://test.invalid/video", visibility: "public", state: "published" }, undefined, { collect: false });
  assert.equal(post(bili, BV).id, originalPost);
  assert.equal(post(bili, BV).publish_id, id);
  assert.equal(post(other, BV).publish_id, null);

  const { published_at: publishedAt } = store.getPublish(id);
  const at = publishedAt + DAY_MS;
  store.recordListPage(bili, [item(BV, publishedAt, { metrics: { views: 11 } })], { capturedAt: at });
  assert.equal(snapshots().filter((s) => s.post_id === originalPost).length, 1);
  assert.equal(post(bili, BV).last_checked_at, at);
  assert.equal(store.getAccount(bili).last_checked_at, at);
  assert.equal(listAccountViews({ now: at }).find(({ id }) => id === bili).lastCollectedAt, at);
  assert.equal(baselineFor({ publishId: id, accountId: bili, publishedAt }).play24h, 11);
  assert.equal(baselineFor({ publishId: id, accountId: bili, publishedAt }).historyCount, 0);
});

test("ACC-data-01 按平台文案和时间匹配，歧义与唯一键冲突留事件", () => {
  core.migrate();
  const channels = account("shipinhao");
  const draft = publish(channels, { state: "draft_pending", externalId: "短标题" });
  store.recordListPage(channels, [item("different-post", NOW - 1, { shortTitle: "短标题" })], { capturedAt: NOW + 1 });
  assert.equal(post(channels, "different-post").publish_id, null);
  store.recordListPage(channels, [item("true-post", NOW, { shortTitle: "短标题" })], { capturedAt: NOW + 2 });
  assert.equal(post(channels, "true-post").publish_id, draft);
  store.recordListPage(channels, [item("collision", NOW + 1, { shortTitle: "短标题" })], { capturedAt: NOW + 3 });
  assert.equal(post(channels, "collision").publish_id, null);

  const bili = account("bilibili");
  publish(bili, { title: "两个发布同名" });
  publish(bili, { title: "两个发布同名" });
  store.recordListPage(bili, [item(BV, NOW, { title: "两个发布同名" })], { capturedAt: NOW + 1 });
  assert.equal(post(bili, BV).publish_id, null);
  const errs = store.listEvents().filter(({ type }) => type === "collect.post_link_conflict");
  assert.equal(errs.length, 2);
  assert.deepEqual(errs.map(({ payload }) => payload.publishIds.length).sort(), [1, 2]);

  const douyin = account("douyin");
  const description = "这段文字足够长并且需要校验三十字截断再核对作品管理里展示的原文";
  const manual = publish(douyin, { copy: { body: description + "结尾不同 #标签" } });
  store.recordListPage(douyin, [item("7300000000000000001", NOW, { title: "其他标题", description: "#置前 " + description })], { capturedAt: NOW + 1 });
  assert.equal(post(douyin, "7300000000000000001").publish_id, manual);
});

test("ACC-data-01 页面写入原子化，gone 只累计有覆盖的完整轮次，重放与置顶不扩大区间", () => {
  core.migrate();
  const bili = account("bilibili");
  assert.throws(() => store.recordListPage(bili, [item("first", 60), item("bad", 70, { metrics: null })], { capturedAt: 100 }), /metrics/);
  assert.equal(post(bili, "first"), undefined);
  assert.equal(store.getAccount(bili).last_collected_at, null);
  store.recordListPage(bili, [item("ancient", 10), item("inside", 60), item("remains", 70)], { capturedAt: 100 });
  const persist = (posts, capturedAt, final = {}) => store.recordListPage(bili, posts, { capturedAt, ...final });
  const complete = { complete: true, oldestSeenAt: 50, stopReason: "since" };
  persist([item("remains", 70)], 200);
  persist([item("boundary", 50), item("pinned", 5, { pinned: true })], 200, complete);
  persist([], 200, complete);
  for (const [i, stopReason] of ["budget", "yield", "deadline"].entries()) {
    persist([], 230 + i, { ...complete, stopReason });
  }
  assert.equal(post(bili, "inside").missing_rounds, 1);
  assert.equal(post(bili, "inside").gone_at, null);
  persist([item("remains", 70), item("boundary", 50)], 300, complete);
  assert.equal(post(bili, "inside").gone_at, 300);
  assert.equal(post(bili, "ancient").missing_rounds, 0);
  assert.equal(post(bili, "remains").missing_rounds, 0);
  persist([item("inside", 60)], 400);
  assert.equal(post(bili, "inside").gone_at, null);
  assert.equal(post(bili, "inside").missing_rounds, 0);
});

test("ACC-data-01 list 能力可选，since 忽略置顶并要求三条连续旧作", () => {
  const base = { platform: "x", ready() {}, publish() {} };
  assert.equal(validateAdapter(base).list, "none");
  assert.throws(() => validateAdapter({ ...base, capabilities: { list: "cli" } }), /list/);
  assert.throws(() => validateAdapter({ ...base, capabilities: { list: "api" } }), /没有 list/);
  assert.equal(validateAdapter({ ...base, capabilities: { list: "web" }, list() {} }).list, "web");
  const dated = (publishedAt, pinned = false) => ({ publishedAt, pinned });
  assert.equal(listSinceReached([dated(9, true), dated(9), dated(8)], 10), false);
  assert.equal(listSinceReached([dated(9), dated(50, true), dated(8), dated(7)], 10), true);
  assert.equal(listSinceReached([dated(9), dated(50), dated(8), dated(7)], 10), false);
});
