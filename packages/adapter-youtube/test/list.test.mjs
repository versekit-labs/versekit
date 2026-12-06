// YouTube 作品列表：fixture 按 Data API v3 的响应形状写，只连 127.0.0.1 的 mock。
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-yt-list-"));
process.env.HIFABU_NO_BROWSER = "1";
process.env.HIFABU_YOUTUBE_BACKOFF_MS = "1";

const core = await import("../../core/src/index.mjs");
const store = await import("../../core/src/store.mjs");
const { validateAdapter } = await import("../../core/src/contract.mjs");
const { createCoreHandlers } = await import("../../core/src/handlers.mjs");
const { createRunner } = await import("../../core/src/runner.mjs");
const { startMock, ALL_SCOPES } = await import("./mock-youtube.mjs");
const adapter = (await import("../src/index.mjs")).default;
const quota = await import("../src/quota.mjs");
const { credentialPath, credentialRefFor, writeTokens } = await import("../src/settings.mjs");

const library = JSON.parse(readFileSync(new URL("./fixtures/uploads.json", import.meta.url), "utf8"));
const db = () => core.open();
const at = (day) => Date.parse(`${day}T08:00:00Z`);
let mock;

before(async () => {
  core.migrate();
  mock = await startMock({ library });
  process.env.YOUTUBE_API_BASE = mock.base;
  process.env.GOOGLE_TOKEN_BASE = mock.base;
  process.env.YOUTUBE_CLIENT_ID = mock.state.clientId;
  process.env.YOUTUBE_CLIENT_SECRET = mock.state.clientSecret;
  mock.state.tokens.add("at_list");
});
after(() => mock.close());

beforeEach((t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-05T08:00:00Z") });
  db().exec("DELETE FROM post_snapshot; DELETE FROM post; DELETE FROM account;");
  const ref = credentialRefFor("a1");
  writeTokens(ref, { access_token: "at_list", expires_at: Date.now() + 3600e3, scope: ALL_SCOPES.join(" ") });
  db().prepare("INSERT INTO account (id, platform, handle, credential_ref, created_at) VALUES ('a1','youtube','@y',?,?)").run(ref, Date.now());
  const quotaFile = credentialPath("youtube/_quota.json");
  if (existsSync(quotaFile)) writeFileSync(quotaFile, JSON.stringify({ version: 1, projects: {} }));
  mock.state.requests.length = 0;
  mock.state.playlistStatuses = [];
});

const paths = () => mock.state.requests.map((r) => r.path.replace("/youtube/v3/", ""));
const brief = ({ posts, pages, complete, stopReason }) => ({ posts: posts.length, pages, complete, stopReason });
const deep = (extra) => adapter.list({ accountId: "a1", since: Date.now() - 90 * 864e5, pageBudget: 10, ...extra });
const daily = (extra) => adapter.list({ accountId: "a1", since: Date.now() - 7 * 864e5, pageBudget: 10, ...extra });
const seed = (ids) => store.recordListPage("a1", ids.map((externalId) => ({ externalId, publishedAt: at("2026-10-20"), metrics: { play: 1 }, source: "api" })), { capturedAt: Date.now() - 864e5 });

test("ACC-data-03 YouTube 深翻：uploads 播放列表逐页取详情，翻到 since 为止，结果能直接入库", async () => {
  assert.equal(validateAdapter(adapter).list, "api");
  const saved = [];
  let granted = 0;
  const result = await deep({ beforePage: async () => ++granted > 0, onPage: (p) => saved.push(p.length) });
  assert.deepEqual(brief(result), { posts: 6, pages: 2, complete: true, stopReason: "since" });
  assert.equal(result.oldestSeenAt, at("2026-08-01"));
  assert.deepEqual(result.posts[0], {
    externalId: "vidNew00001", url: "https://www.youtube.com/watch?v=vidNew00001", title: "New one", publishedAt: at("2026-12-04"),
    durationS: 3723, coverUrl: "https://mock.test/1.jpg", metrics: { play: 100, like: 10, comment: 3 }, source: "api", pinned: false,
  });
  assert.deepEqual(result.posts[1].metrics, { play: 7 }, "没有的字段省略");
  assert.equal(result.posts[5].durationS, null);
  assert.deepEqual(paths(), ["channels", "playlistItems", "videos", "playlistItems", "videos"]);
  assert.equal(mock.state.requests[1].query.maxResults, "50");
  assert.equal(granted, 2);
  assert.deepEqual(saved, [2, 4]);
  assert.equal(quota.usage(mock.state.clientId).units, 5);
  assert.equal(db().prepare("SELECT COUNT(*) n FROM post").get().n, 0, "落库是 core 的事");
  assert.equal(store.recordListPage("a1", result.posts, { capturedAt: Date.now(), complete: true, oldestSeenAt: result.oldestSeenAt, stopReason: "since" }).snapshots, 6);
});

test("ACC-bi-01 YouTube 在同一个频道请求取订阅数，隐藏或缺失时省略", async (t) => {
  const channel = library.channels.items[0];
  t.after(() => delete channel.statistics);
  channel.statistics = { subscriberCount: "0", hiddenSubscriberCount: false };
  assert.equal((await deep()).followersTotal, 0);
  assert.deepEqual(paths(), ["channels", "playlistItems", "videos", "playlistItems", "videos"]);
  assert.equal(mock.state.requests[0].query.part, "contentDetails,statistics");

  for (const statistics of [{ subscriberCount: "100", hiddenSubscriberCount: true }, {}, { subscriberCount: "" }]) {
    channel.statistics = statistics;
    assert.equal(Object.hasOwn(await deep(), "followersTotal"), false);
  }
});

test("ACC-data-03 YouTube 日常：播放列表只拉第 1 页，其余已知作品按 id 每 50 个批量取", async () => {
  seed(["vidNew00002", "vidMid00003", ...Array.from({ length: 50 }, (_, i) => `vidGone${i}`)]);
  // 第 1 页没翻到 7 天前（fixture 里只有一条更早）：批量照取，这一轮不算完整。
  const result = await daily();
  assert.deepEqual(brief(result), { posts: 3, pages: 3, complete: false, stopReason: "budget" });
  assert.deepEqual(paths(), ["channels", "playlistItems", "videos", "videos", "videos"]);
  assert.deepEqual(mock.state.requests.slice(3).map((r) => r.query.id.split(",").length), [50, 1]);
  assert.equal(mock.state.requests[1].query.pageToken, undefined);
});

test("ACC-data-03 YouTube 日常：第 1 页翻到 since 且已知作品都问过，才算完整", async (t) => {
  const first = library.pages[""];
  t.after(() => (library.pages[""] = first));
  library.pages[""] = { items: first.items };
  seed(["vidMid00003"]);
  const result = await daily();
  assert.deepEqual(brief(result), { posts: 3, pages: 2, complete: true, stopReason: "since" });
  assert.equal(result.oldestSeenAt, at("2026-10-20"));
});

test("ACC-data-03 YouTube list：页数上限、扣账被拒、让路、时限都算未完成，且不多发请求", async () => {
  assert.deepEqual(brief(await deep({ pageBudget: 1 })), { posts: 2, pages: 1, complete: false, stopReason: "budget" });
  assert.deepEqual(brief(await deep({ shouldYield: () => true })), { posts: 2, pages: 1, complete: false, stopReason: "yield" });
  mock.state.requests.length = 0;
  assert.deepEqual(brief(await deep({ beforePage: async () => false })), { posts: 0, pages: 0, complete: false, stopReason: "budget" });
  assert.deepEqual(brief(await deep({ deadline: Date.now() - 1 })), { posts: 0, pages: 0, complete: false, stopReason: "deadline" });
  assert.equal(mock.state.requests.length, 0);
});

test("ACC-data-03 YouTube list：429 按风控上报且不退避重试", async () => {
  mock.state.playlistStatuses = [429];
  await assert.rejects(deep(), (err) => err.code === "platform_reject" && err.platformCode === "youtube_risk_control" && err.httpStatus === 429);
  assert.deepEqual(paths(), ["channels", "playlistItems"]);
});

test("ACC-data-03 YouTube list：配额用完记下暂停，暂停期内不联网", async () => {
  mock.state.playlistStatuses = [200, 403];
  const saved = [];
  await assert.rejects(deep({ onPage: (p) => saved.push(p.length) }), (err) => err.platformCode === "quotaExceeded");
  assert.deepEqual(saved, [2]);
  assert.ok(quota.pausedUntil(mock.state.clientId));
  mock.state.requests.length = 0;
  await assert.rejects(deep(), (err) => err.code === "quota" && err.retryAt > Date.now());
  assert.equal(mock.state.requests.length, 0);
});

test("ACC-data-03 YouTube list：没有授权抛 auth", async () => {
  db().prepare("UPDATE account SET credential_ref = NULL").run();
  await assert.rejects(deep(), (err) => err.code === "auth");
});

test("ACC-data-03 YouTube list 经 core 排程：逐页扣账、当场入库", async (t) => {
  const channel = library.channels.items[0];
  t.after(() => delete channel.statistics);
  channel.statistics = { subscriberCount: "42" };
  db().exec("DELETE FROM run; DELETE FROM collect_budget;");
  core.enqueue({ kind: "list", targetType: "collect_manual", targetId: "list_manual:a1", lane: "a1", runAfter: Date.now() });
  const handlers = createCoreHandlers({ adapters: [validateAdapter(adapter)], collectClock: { wait: async () => {} } });
  assert.equal(await createRunner({ handlers, heldLanes: () => [] }).tick(), 1);
  assert.equal(db().prepare("SELECT state FROM run").get().state, "done");
  assert.equal(db().prepare("SELECT COUNT(*) n FROM post").get().n, 6);
  assert.equal(db().prepare("SELECT pages FROM collect_budget").get().pages, 2);
  assert.equal(db().prepare("SELECT followers_total FROM account_follower_snapshot WHERE account_id='a1'").get().followers_total, 42);
});
