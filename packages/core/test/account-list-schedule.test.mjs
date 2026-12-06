import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "vk-list-schedule-"));
process.env.HIFABU_HOME = home;
process.env.TZ = "America/Los_Angeles";

const { enqueue, migrate, open } = await import("../src/index.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { createRunner, BACKOFF_MS } = await import("../src/runner.mjs");
const { dueAccounts, sweepAccountLists } = await import("../src/scheduler.mjs");
const { AdapterError } = await import("../src/errors.mjs");
const { getCollectBudget, recordAccountHealth, recordListPage } = await import("../src/store.mjs");
const { matchRoute } = await import("../src/routes.mjs");
const { executeAction } = await import("../src/notify.mjs");

const MINUTE = 60e3;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 11, 5, 4);
let at;
const now = () => at;
const random = () => 0;

before(() => migrate());
after(() => rmSync(home, { recursive: true, force: true }));
beforeEach(() => {
  at = START;
  open().exec(`DELETE FROM post_snapshot; DELETE FROM post; DELETE FROM collect_budget;
    DELETE FROM run; DELETE FROM event; DELETE FROM publish; DELETE FROM work; DELETE FROM account; DELETE FROM account_group;
    DELETE FROM meta WHERE key GLOB 'collect.*';`);
});

function account(id, platform = "bilibili", group = null) {
  open().prepare("INSERT INTO account (id, platform, handle, group_id, created_at) VALUES (?, ?, ?, ?, ?)").run(id, platform, id, group, at);
}

function publish(id, accountId, publishedAt, state = "published") {
  open().prepare("INSERT INTO work (id, title, asset_path, created_at) VALUES (?, ?, '/tmp/test.mp4', ?)").run(id, id, at);
  open().prepare("INSERT INTO publish (id, work_id, account_id, state, published_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(id, id, accountId, state, publishedAt, at, at);
}

const jobs = (kind) => open().prepare("SELECT * FROM run WHERE kind=? ORDER BY run_after, id").all(kind);
const adapter = (platform, list, fn) => ({ platform, collect: "none", list, adapter: { list: fn } });
const empty = { posts: [], pages: 1, complete: true, stopReason: "since" };
const post = (id, publishedAt = at - DAY) => ({ externalId: id, publishedAt, source: "api", metrics: { play: 41 } });
const setup = (adapters, clock = {}) => {
  const handlers = createCoreHandlers({ adapters, collectClock: { now, random, ...clock } });
  const runner = createRunner({ handlers, now, heldLanes: () => [] });
  const sweep = () => sweepAccountLists({ now: at, random, listPlatforms: handlers.listPlatforms });
  return { handlers, runner, sweep };
};

test("ACC-data-02 首次和每七天深翻，其余日轻翻；时段按平台且不补跑过夜队列", async () => {
  at = Date.UTC(2026, 11, 5, 8);
  const initial = at;
  account("cn");
  account("us", "youtube");
  const calls = [];
  const list = async (args) => { calls.push(args); return empty; };
  const { runner, sweep } = setup([adapter("bilibili", "web", list), adapter("youtube", "api", list)]);
  sweep();
  assert.deepEqual(jobs("list").map((run) => run.run_after), [at, new Date(2026, 11, 5, 9).getTime()]);
  assert.deepEqual(sweep(), []);
  assert.equal(await runner.tick(), 1);
  assert.equal(calls[0].since, at - 90 * DAY);
  assert.ok(!dueAccounts({ now: at + 7 * HOUR }).some(({ id }) => id === "cn"), "同一天列表成功已算登录检查");
  at = initial + DAY;
  sweep();
  assert.equal(await runner.tick(), 1);
  assert.equal(calls[1].since, at - 7 * DAY);
  assert.equal(calls[1].pageBudget, 3);
  assert.equal(jobs("list").find((run) => run.target_id === "list:us:2026-12-05").state, "canceled");
  at = initial + 7 * DAY;
  sweep();
  assert.equal(await runner.tick(), 1);
  assert.equal(calls[2].since, at - 90 * DAY);
});

test("ACC-data-02 24h 加密点合并只向后，浏览器无 1h 点，接口有", async () => {
  account("cn");
  publish("first", "cn", at - DAY + 3 * MINUTE);
  publish("second", "cn", at - DAY + 22 * MINUTE);
  publish("third", "cn", at - DAY + 50 * MINUTE);
  publish("one-hour", "cn", at - HOUR + 2 * MINUTE);
  const { sweep } = setup([adapter("bilibili", "web", async () => empty)]);
  const day = at;
  sweep();
  assert.deepEqual(jobs("list_head").map((run) => run.run_after), [day + 22 * MINUTE]);
  at += 40 * MINUTE;
  sweep();
  assert.deepEqual(jobs("list_head").map((run) => run.run_after), [day + 22 * MINUTE, day + 50 * MINUTE]);
  account("us", "youtube");
  at = new Date(2026, 11, 5, 11).getTime();
  publish("api-one-hour", "us", at - HOUR + 2 * MINUTE);
  const api = setup([adapter("youtube", "api", async () => empty)]);
  api.sweep();
  assert.equal(jobs("list_head").at(-1).run_after, at + 2 * MINUTE);
});

test("ACC-data-02 手动提前同一任务、保持未来加密点、每个账号只排一页并冷却 30 分钟", async () => {
  account("cn");
  account("xhs", "xiaohongshu");
  publish("first", "cn", at - DAY + 5 * MINUTE);
  publish("second", "cn", at - 30 * MINUTE);
  const calls = [];
  const list = async ({ accountId, pageBudget, beforePage, onPage }) => {
    calls.push(accountId);
    assert.equal(pageBudget, 1);
    assert.equal(await beforePage(), true);
    assert.equal(await beforePage(), false);
    onPage([post(accountId)]);
    return { ...empty, posts: [post(accountId)] };
  };
  const { handlers, runner, sweep } = setup([adapter("bilibili", "web", list), adapter("xiaohongshu", "web", list)]);
  sweep();
  open().exec("DELETE FROM run WHERE kind='list'");
  const future = jobs("list_head")[0];
  const manual = handlers["collect.now"]({});
  assert.equal(manual.queued, 2);
  assert.equal(manual.targets.find((target) => target.accountId === "cn").runId, future.id);
  assert.equal(jobs("list_head").find((run) => run.id === future.id).run_after, at);
  assert.equal(await runner.tick(), 1);
  assert.equal(await runner.tick(), 1);
  assert.deepEqual(calls.sort(), ["cn", "xhs"]);
  assert.equal(getCollectBudget("cn", "2026-12-05").pages, 1);
  const initial = at;
  at += MINUTE;
  sweep();
  assert.ok(jobs("list_head").some((run) => run.state === "queued" && run.run_after === initial + 5 * MINUTE));
  at += 28 * MINUTE;
  assert.match(handlers["collect.now"]({ publishId: "first" }).message, /30 分钟内刚取过/);
  at += MINUTE;
  assert.equal(handlers["collect.now"]({ publishId: "second" }).queued, 1);
});

test("ACC-data-02 分页前扣账和随机等待，全机串行，发布到点便留下已取页", async () => {
  account("cn");
  account("other", "xiaohongshu");
  const delays = [];
  const { runner, sweep } = setup([adapter("bilibili", "web", async ({ beforePage, onPage, shouldYield }) => {
    assert.equal(await beforePage(), true);
    assert.equal(getCollectBudget("cn", "2026-12-05").pages, 1);
    assert.equal(runner.claim(), undefined, "另一账号的列表要等本轮释放");
    onPage([post("page-one")]);
    assert.equal(await beforePage(), true);
    onPage([post("page-two")]);
    assert.equal(open().prepare("SELECT COUNT(*) AS count FROM post").get().count, 2);
    publish("waits", "cn", null, "queued");
    enqueue({ kind: "publish", targetType: "publish", targetId: "waits", lane: "cn" });
    assert.equal(shouldYield(), true);
    assert.equal(await beforePage(), false);
    return { posts: [], pages: 2, complete: false, stopReason: "yield" };
  }), adapter("xiaohongshu", "web", async () => empty)], { wait: async (ms) => { delays.push(ms); at += ms; } });
  sweep();
  open().prepare("UPDATE run SET priority=221 WHERE lane='other'").run();
  assert.equal(await runner.tick(), 1);
  assert.deepEqual(delays, [4000]);
  const budget = getCollectBudget("cn", "2026-12-05");
  assert.deepEqual({ ...budget }, { sessions: 1, pages: 2 });
  assert.equal(runner.claim().kind, "publish");
});

test("ACC-data-02 10 分钟中止、已保存的页不重试，租约中断不从第一页再翻", async () => {
  account("cn");
  let expire;
  const { runner, sweep } = setup([adapter("bilibili", "api", async ({ beforePage, onPage, deadline, signal }) => {
    assert.equal(deadline, at + 10 * MINUTE);
    assert.equal(await beforePage(), true);
    onPage([post("saved")]);
    expire();
    assert.equal(signal.aborted, true);
    return new Promise(() => {});
  })], { setTimer: (fn) => { expire = fn; }, clearTimer: () => {} });
  sweep();
  assert.equal(await runner.tick(), 1);
  assert.equal(jobs("list")[0].state, "done");
  assert.equal(open().prepare("SELECT external_id FROM post").get().external_id, "saved");
  at += DAY;
  sweep();
  const claimed = runner.claim();
  at = claimed.lease_until + 1;
  const restarted = createRunner({ now, handlers: { list: () => assert.fail("中断的列表不能重翻") } });
  assert.equal(await restarted.tick(), 0);
  assert.equal(jobs("list").find((run) => run.id === claimed.id).state, "failed");
});

test("ACC-data-02 零页只重试一次，次日仍排；登录过期沿用发布提醒，恢复后再排", async () => {
  account("cn");
  let error = new AdapterError("network_unreachable", "列表暂时连不上");
  const { runner, sweep, handlers } = setup([adapter("bilibili", "api", async ({ beforePage }) => {
    assert.equal(await beforePage(), true);
    throw error;
  })]);
  sweep();
  await runner.tick();
  at += BACKOFF_MS[0];
  await runner.tick();
  assert.deepEqual(jobs("list").map(({ state, attempts }) => [state, attempts]), [["failed", 2]]);
  assert.deepEqual({ ...getCollectBudget("cn", "2026-12-05") }, { sessions: 2, pages: 2 });
  at += DAY;
  error = new AdapterError("auth", "请重新登录");
  sweep();
  await runner.tick();
  assert.equal(jobs("list").at(-1).attempts, 1);
  assert.equal(open().prepare("SELECT dedupe_key FROM event WHERE type='account.expired'").get().dedupe_key, "account:cn:expired");
  assert.equal(handlers["collect.status"]({}).accounts[0].state, "expired");
  at += DAY;
  assert.deepEqual(sweep(), []);
  recordAccountHealth("cn", { state: "ok" }, at);
  assert.equal(sweep().length, 1);
});

test("ACC-data-02 查询作品尊重账号组和天数，状态显示回填、账本和暂停", async () => {
  open().exec("INSERT INTO account_group VALUES ('group-a', 'A', 1), ('group-b', 'B', 2)");
  account("one", "bilibili", "group-a");
  account("two", "bilibili", "group-b");
  recordListPage("one", [post("recent", at - DAY), post("older", at - 10 * DAY)], { capturedAt: at });
  recordListPage("two", [post("elsewhere")], { capturedAt: at });
  const { handlers, sweep } = setup([adapter("bilibili", "web", async () => empty)]);
  sweep();
  const until = at + 3 * DAY;
  open().prepare("UPDATE account SET paused_until=?, pause_reason='平台要求验证' WHERE id='one'").run(until);
  const status = handlers["collect.status"]({ group: "A" });
  assert.equal(status.accounts[0].backfill.state, "queued");
  assert.equal(status.accounts[0].backfill.posts, 2);
  assert.equal(status.accounts[0].lastCollectedAt, at);
  assert.equal(status.accounts[0].pausedUntil, until);
  assert.equal(status.accounts[0].pauseReason, "平台要求验证");
  assert.equal(status.accounts[0].budget.sessionLimit, 3);
  const stats = handlers["stats.posts"]({ group: "A", account: "one", days: 7 });
  assert.deepEqual(stats.rows.map((row) => [row.externalId, row.publishId, row.latest.metrics.play]), [["recent", null, 41]]);
  assert.deepEqual(handlers["stats.posts"]({ group: "A", account: "two" }).rows, []);
  assert.equal(matchRoute("GET", "/api/collect/status").command, "collect.status");
  assert.equal(matchRoute("GET", "/api/stats/posts?days=7").command, "stats.posts");
});

const december = (day) => Date.UTC(2026, 11, day, 12);
const pointValues = (period) => period.points.map(({ value }) => value);

test("ACC-bi-01 粉丝首尾差、作品涨粉回退、缺日与过期账号、上一段不足", async () => {
  at = december(8);
  open().exec("INSERT INTO account_group VALUES ('group-a', 'A', 1), ('group-b', 'B', 2)");
  account("yt", "youtube", "group-a");
  account("xhs", "xiaohongshu", "group-a");
  account("elsewhere", "youtube", "group-b");
  for (const [day, followersTotal] of [[3, 90], [5, 100], [7, 109]]) {
    recordListPage("yt", [], { capturedAt: december(day), followersTotal });
  }
  recordListPage("yt", [], { capturedAt: december(7) + MINUTE, followersTotal: 110 });
  recordListPage("yt", [], { capturedAt: december(7), followersTotal: 999 });
  recordListPage("elsewhere", [], { capturedAt: december(7), followersTotal: 1000 });
  recordAccountHealth("yt", { state: "expired", last_checked_at: at });
  for (const [day, fans_delta, play, interactions] of [
    [3, 1, 20, { like: 1, fav: 10 }],
    [5, 3, 40, { like: 3 }],
    [6, 4, 50, { like: 3, fav: 13 }],
    [8, 4, 55, { like: 3, fav: 13 }],
  ]) {
    recordListPage("xhs", [{ ...post("note", december(1)), metrics: { fans_delta, play, ...interactions } }], { capturedAt: december(day) });
  }
  const { handlers } = setup([]);
  const args = { group: "A", days: 4 };
  const result = handlers["stats.daily"](args);
  assert.deepEqual(result.group, { id: "group-a", name: "A" });
  assert.deepEqual(pointValues(result.current), [12, 1, 10, 0]);
  assert.equal(result.current.total, 13, "账号涨粉取段内首尾差，再加作品回退");
  assert.deepEqual(result.accounts, [
    { accountId: "xhs", platform: "xiaohongshu", state: "ok", source: "post_fans_delta", lastDay: "2026-12-08" },
    { accountId: "yt", platform: "youtube", state: "expired", source: "account_followers", lastDay: "2026-12-07" },
  ]);
  assert.deepEqual(result.previous.points.map(({ day }) => day), ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"]);
  assert.deepEqual(pointValues(result.previous), [null, null, null, null]);
  assert.equal(result.previous.total, null);
  assert.equal(result.previous.message, "没有上一段");
  const only = handlers["stats.daily"]({ ...args, account: "yt" });
  assert.deepEqual(pointValues(only.current), [10, null, 10, null]);
  assert.equal(only.current.total, 10);
  assert.deepEqual(handlers["stats.daily"]({ ...args, account: "elsewhere" }).accounts, []);

  const play = handlers["stats.daily"]({ ...args, metric: "play" });
  assert.deepEqual(pointValues(play.current), [20, 10, null, 5]);
  assert.equal(play.current.total, 35);
  const interactions = handlers["stats.daily"]({ ...args, metric: "interactions" });
  assert.deepEqual(pointValues(interactions.current), [2, 3, null, 0]);
  assert.equal(interactions.current.total, 5);
  assert.throws(() => handlers["stats.daily"]({ days: 91 }), { code: "invalid_days" });
  assert.throws(() => handlers["stats.daily"]({ metric: "toString" }), { code: "invalid_metric" });

  const binding = { external_user_id: "operator" };
  const card = await executeAction({ action: { cmd: "stats.daily", args, exp: at + MINUTE }, operator: "operator", binding, handlers, now: at });
  assert.deepEqual(card.result, result);
  assert.equal(matchRoute("GET", "/api/stats/daily?days=4").command, "stats.daily");
});

test("ACC-bi-01 新表迁移可重跑，区分缺失与真实零粉丝以及上一段零涨粉", () => {
  at = december(6);
  open().exec("DROP TABLE account_follower_snapshot");
  account("yt", "youtube");
  recordListPage("yt", [post("old")], { capturedAt: december(1) });
  migrate();
  for (const day of [1, 2, 4, 6]) recordListPage("yt", [], { capturedAt: december(day), followersTotal: 0 });
  recordListPage("yt", [], { capturedAt: december(5) });
  migrate();
  assert.equal(open().prepare("SELECT count(*) AS total FROM post_snapshot").get().total, 1);
  assert.equal(open().prepare("SELECT count(*) AS total FROM account_follower_snapshot").get().total, 4);
  const { handlers } = setup([]);
  const { current, previous } = handlers["stats.daily"]({ account: "yt", days: 3 });
  assert.deepEqual(pointValues(current), [0, null, 0]);
  assert.equal(current.total, 0);
  assert.equal(previous.total, 0);
  assert.equal(previous.message, undefined);
});
