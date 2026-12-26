// B 站作品列表：fixture 按稿件列表接口的响应形状写，fetch 全部替换，不访问真实站点。
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromeUserAgent } from "../../driver-browser/src/index.mjs";
import { mockChromeVersion } from "./fixtures/chrome-version.mjs";

mockChromeVersion();

process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-bili-list-"));

const core = await import("../../core/src/index.mjs");
const { resolveRoute } = await import("../../core/src/network-route.mjs");
const { readSystemProxy } = await import("../../core/src/system-proxy.mjs");
const store = await import("../../core/src/store.mjs");
const { validateAdapter } = await import("../../core/src/contract.mjs");
const { createCoreHandlers } = await import("../../core/src/handlers.mjs");
const { createRunner } = await import("../../core/src/runner.mjs");
const adapter = (await import("../src/index.mjs")).default;

const fixture = JSON.parse(readFileSync(new URL("./fixtures/archives.json", import.meta.url), "utf8"));
const db = () => core.open();
const credential = join(process.env.HIFABU_HOME, "cookies.json");
const DAY = 864e5;

test("ACC-net-route-02 列表保留线路不可用和主机冲突的错误码", async (t) => {
  const salt = "0123456789abcdef";
  const unknown = core.resolveDomesticRoute({ env: { HIFABU_DOMESTIC_PROXY: "system" }, salt });
  const restricted = resolveRoute({
    env: { HTTPS_PROXY: "http://private-proxy.test:8080", NO_PROXY: "elsewhere.test" },
    system: await readSystemProxy({
      platform: "darwin", env: {}, run: async () => "<dictionary> {\n HTTPSEnable : 0\n}",
    }),
    hosts: ["elsewhere.test"], salt,
  });
  const noFetch = t.mock.method(globalThis, "fetch", () => assert.fail("线路错误时不应请求"));
  const noConnect = t.mock.method(net, "connect", () => assert.fail("线路错误时不应连接"));
  const onPage = t.mock.fn();
  for (const [route, code] of [[unknown, "route_unknown"], [restricted, "route_conflict"]]) {
    await assert.rejects(adapter.list({ accountId: "a1", route, onPage }), (err) => {
      assert.equal(err.code, code);
      assert.equal(err.cause, undefined);
      assert.doesNotMatch(JSON.stringify(err), /private-proxy/);
      return true;
    });
  }
  assert.equal(noFetch.mock.callCount(), 0);
  assert.equal(noConnect.mock.callCount(), 0);
  assert.equal(onPage.mock.callCount(), 0);
  assert.equal(db().prepare("SELECT state FROM account WHERE id='a1'").get().state, "ok");
});

before(() => {
  core.migrate();
  writeFileSync(credential, JSON.stringify({ cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }] } }));
});
beforeEach(() => {
  db().exec("DELETE FROM post_snapshot; DELETE FROM post; DELETE FROM account;");
  db().prepare("INSERT INTO account (id, platform, handle, credential_ref, created_at) VALUES ('a1','bilibili','@b',?,?)").run(credential, Date.now());
});

/** 满页（50 条），发布时间从 newest 起每条早一小时。 */
const fullPage = (pn, newest) => ({
  code: 0,
  data: { arc_audits: Array.from({ length: 50 }, (_, i) => ({ Archive: { bvid: `BV${pn}_${i}`, ptime: Math.floor((newest - i * 3600e3) / 1000) }, stat: { view: i } })) },
});

test("ACC-data-03 B 站 list：只取已发布稿件，保留标题、时间、时长、封面和指标，结果能直接入库", async (t) => {
  const urls = [];
  const userAgent = chromeUserAgent();
  assert.match(userAgent, /Chrome\/149\.0\.0\.0/);
  t.mock.method(globalThis, "fetch", async (url, { headers }) => {
    assert.equal(headers["User-Agent"], userAgent);
    urls.push(new URL(url));
    return Response.json(fixture);
  });
  assert.equal(validateAdapter(adapter).list, "api");
  const saved = [];
  const result = await adapter.list({ accountId: "a1", since: 0, pageBudget: 5, beforePage: async () => true, onPage: (p) => saved.push(p) });

  assert.equal(urls.length, 1);
  assert.equal(urls[0].searchParams.get("status"), "pubed");
  assert.equal(urls[0].searchParams.get("ps"), "50");
  assert.deepEqual(result.posts[0], {
    externalId: "BV1aa411c7mA", url: "https://www.bilibili.com/video/BV1aa411c7mA/", title: "第一条稿件",
    publishedAt: 1796284800000, durationS: 95, coverUrl: "https://i0.hdslb.com/bfs/archive/a.jpg",
    metrics: { play: 1234, like: 56, fav: 7, coin: 8, share: 9, comment: 10 }, source: "intercept", pinned: false,
  });
  assert.equal(result.posts[1].durationS, null);
  assert.equal(result.posts[1].coverUrl, "https://i0.hdslb.com/bfs/archive/b.jpg");
  assert.deepEqual(result.posts[1].metrics, { play: 3 });
  assert.deepEqual({ ...result, posts: result.posts.length }, { posts: 2, pages: 1, complete: true, oldestSeenAt: 1795852800000, stopReason: "since" });
  assert.deepEqual(saved, [result.posts]);
  assert.equal(db().prepare("SELECT COUNT(*) n FROM post").get().n, 0, "落库是 core 的事");
  assert.deepEqual(store.recordListPage("a1", result.posts, { capturedAt: Date.now(), complete: true, oldestSeenAt: result.oldestSeenAt, stopReason: result.stopReason }), { posts: 2, snapshots: 2 });
});

test("ACC-data-03 B 站 list：翻到 since 为止；页数上限、扣账被拒、让路、时限都算未完成", async (t) => {
  const now = Date.now();
  const fetchMock = t.mock.method(globalThis, "fetch", async (url) => {
    const pn = Number(new URL(url).searchParams.get("pn"));
    return Response.json(fullPage(pn, now - (pn - 1) * 3 * DAY));
  });
  const run = (extra) => adapter.list({ accountId: "a1", since: now - 7 * DAY, pageBudget: 10, ...extra });
  const brief = ({ pages, complete, stopReason }) => ({ pages, complete, stopReason });

  assert.deepEqual(brief(await run()), { pages: 3, complete: true, stopReason: "since" });
  assert.deepEqual(brief(await run({ pageBudget: 2 })), { pages: 2, complete: false, stopReason: "budget" });
  let grants = 1;
  assert.deepEqual(brief(await run({ beforePage: async () => grants-- > 0 })), { pages: 1, complete: false, stopReason: "budget" });
  assert.deepEqual(brief(await run({ shouldYield: () => true })), { pages: 1, complete: false, stopReason: "yield" });
  const before = fetchMock.mock.callCount();
  assert.deepEqual(brief(await run({ deadline: Date.now() - 1 })), { pages: 0, complete: false, stopReason: "deadline" });
  assert.equal(fetchMock.mock.callCount(), before);
});

for (const [status, code] of [[200, -412], [200, -352], [412, 412], [429, 429]]) {
  test(`ACC-data-03 B 站 list 风控 ${status}/${code}：结构化上报，不翻下一页，已收的页先交出`, async (t) => {
    let calls = 0;
    t.mock.method(globalThis, "fetch", async () => {
      if (++calls === 1) return Response.json(fullPage(1, Date.now()));
      return status === 200 ? Response.json({ code }) : new Response("风控", { status });
    });
    const saved = [];
    await assert.rejects(
      adapter.list({ accountId: "a1", since: 0, pageBudget: 5, onPage: (p) => saved.push(p.length) }),
      (err) => err.code === "platform_reject" && err.platformCode === "bilibili_risk_control",
    );
    assert.equal(calls, 2);
    assert.deepEqual(saved, [50]);
    assert.ok(store.pauseForPlatformError("a1", "bilibili", Object.assign(new Error("风控"), { platformCode: "bilibili_risk_control" }), "list"));
  });
}

test("ACC-data-03 B 站 list：登录失效抛 auth", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ code: -101, message: "账号未登录" }));
  await assert.rejects(adapter.list({ accountId: "a1", since: 0 }), (err) => err.code === "auth");
});

test("ACC-data-03 B 站 list 经 core 排程：逐页扣账、当场入库", async (t) => {
  const now = Date.now();
  t.mock.method(globalThis, "fetch", async (url) => {
    const pn = Number(new URL(url).searchParams.get("pn"));
    return Response.json(pn === 1 ? fullPage(1, now) : fixture);
  });
  await runList("a1");
  assert.equal(db().prepare("SELECT state FROM run").get().state, "done");
  assert.equal(db().prepare("SELECT COUNT(*) n FROM post").get().n, 52);
  assert.equal(db().prepare("SELECT pages FROM collect_budget").get().pages, 2);
});

async function runList(accountId, now = Date.now) {
  db().exec("DELETE FROM run; DELETE FROM collect_budget;");
  core.enqueue({ kind: "list", targetType: "collect_manual", targetId: `list_manual:${accountId}`, lane: accountId, runAfter: now() });
  const handlers = createCoreHandlers({ adapters: [validateAdapter(adapter)], collectClock: { now, wait: async () => {} } });
  assert.equal(await createRunner({ handlers, now, heldLanes: () => [] }).tick(), 1);
}

test("ACC-data-03 B 站 list 经 core 排程：风控暂停账号三天，任务不重试", async (t) => {
  const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({ code: -352 }));
  const started = Date.now();
  await runList("a1");
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.equal(db().prepare("SELECT state FROM run").get().state, "failed");
  assert.ok(db().prepare("SELECT paused_until FROM account").get().paused_until >= started + 3 * 864e5);
});

function withAccountMid(t) {
  const previous = readFileSync(credential);
  t.after(() => writeFileSync(credential, previous));
  writeFileSync(credential, JSON.stringify({ cookies: [{ name: "SESSDATA", value: "x" }, { name: "DedeUserID", value: "123" }] }));
  db().exec("DELETE FROM meta WHERE key = 'collect.followers_requested:a1'");
}

test("ACC-bi-01 B 站先扣账，每个账号每天最多取一次粉丝总数", async (t) => {
  withAccountMid(t);
  let at = Date.UTC(2026, 11, 5, 8);
  t.mock.timers.enable({ apis: ["Date"], now: at });
  const now = () => at;
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    const request = new URL(url);
    if (request.pathname === "/x/web/archives") return Response.json(fixture);
    assert.equal(request.pathname, "/x/relation/stat");
    assert.equal(request.searchParams.get("vmid"), "123");
    assert.equal(store.getCollectBudget("a1", store.collectBudgetDay("bilibili", at)).pages, 2);
    return Response.json({ code: 0, data: { mid: 123, follower: requests++ === 0 ? 42 : 0 } });
  });
  const budgeted = await adapter.list({ accountId: "a1", since: 0, pageBudget: 1, beforeFollowers: () => assert.fail("没额度不能取粉丝") });
  assert.equal(Object.hasOwn(budgeted, "followersTotal"), false);
  await runList("a1", now);
  await runList("a1", now);
  assert.equal(requests, 1);
  assert.equal(db().prepare("SELECT pages FROM collect_budget").get().pages, 1);
  at += DAY;
  t.mock.timers.setTime(at);
  await runList("a1", now);
  assert.equal(requests, 2);
  assert.deepEqual(db().prepare("SELECT followers_total FROM account_follower_snapshot ORDER BY day").all().map((row) => row.followers_total), [42, 0]);
});

for (const code of [-412, -352]) {
  test(`ACC-bi-01 B 站粉丝接口风控 ${code} 走列表暂停，保留已取作品`, async (t) => {
    withAccountMid(t);
    t.mock.method(globalThis, "fetch", async (url) => new URL(url).pathname === "/x/relation/stat"
      ? Response.json({ code })
      : Response.json(fixture));
    const started = Date.now();
    await runList("a1");
    assert.equal(db().prepare("SELECT state FROM run").get().state, "failed");
    assert.ok(store.getAccount("a1").paused_until >= started + 3 * DAY);
    assert.equal(db().prepare("SELECT COUNT(*) AS total FROM post").get().total, 2);
    assert.equal(db().prepare("SELECT COUNT(*) AS total FROM account_follower_snapshot").get().total, 0);
    assert.equal(db().prepare("SELECT pages FROM collect_budget").get().pages, 2);
  });
}
