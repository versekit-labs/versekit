import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const { createAdapter, parseWorkPage } = await import("../src/index.mjs");
const { normaliseCapabilities } = await import("../../core/src/contract.mjs");
const driver = await import("../../driver-browser/src/index.mjs");
const { fakeSite, work, workPage } = await import("./fixtures/work-list.mjs");

const SINCE = Date.parse("2031-01-01T00:00:00Z");
const run = (site, options = {}) => {
  const saved = [];
  const adapter = createAdapter({ driver: site.driver, env: {} });
  const promise = adapter.list({ accountId: "dy", since: SINCE, pageBudget: 12, onPage: (posts) => saved.push(...posts), ...options });
  return { saved, promise };
};

test("ACC-douyin-data-01 打开作品管理页后台读两页，靠滚动翻页，到最后一页停；缺的字段不写不补 0", async () => {
  const site = fakeSite({ responses: [
    workPage([work("7000000000000000001", "2031-03-04T02:00:00Z")], { hasMore: true, cursor: 111 }),
    workPage([work("7000000000000000002", "2031-03-03T02:00:00Z", {
      item_title: undefined, desc: undefined, create_time: undefined, statistics: { play_count: 0, digg_count: 7 },
    })]),
  ] });
  assert.equal(normaliseCapabilities(createAdapter({ driver: site.driver })).list, "web");
  const { saved, promise } = run(site);
  const result = await promise;

  assert.deepEqual([result.pages, result.complete, result.stopReason], [2, true, null]);
  assert.deepEqual(site.gotos, ["https://creator.douyin.com/creator-micro/content/manage"]);
  assert.equal(site.scrolls, 1, "第二页靠滚动，最后一页之后不再滚");
  assert.equal(site.opened[0].background, true, "不抢焦点");
  assert.equal(site.opened[0].network, "direct");
  const [first, second] = saved;
  assert.deepEqual(first.metrics, { play: 120, like: 12, comment: 3, share: 2, fav: 5, forward: 1 });
  assert.equal(first.publishedAt, Date.parse("2031-03-04T02:00:00Z"));
  assert.equal(first.url, "https://www.douyin.com/video/7000000000000000001");
  assert.deepEqual(second.metrics, { play: 0, like: 7 });
  assert.equal(second.publishedAt, null);
  assert.equal(Object.hasOwn(second, "title"), false);
});

test("ACC-douyin-data-01 只认 creator.douyin.com 的作品列表响应", async () => {
  let pattern;
  const site = fakeSite();
  const open = site.driver.openAccount;
  site.driver.openAccount = async (options) => ({
    ...await open(options),
    async collectJson(match) { pattern = match; return []; },
  });
  await assert.rejects(run(site).promise, { code: "flaky_ui" });
  assert.ok(pattern.test("https://creator.douyin.com/janus/douyin/creator/pc/work_list?count=12"));
  assert.ok(!pattern.test("https://creator.douyin.com/janus/douyin/creator/pc/work_list/config"));
  assert.ok(!pattern.test("https://evil.example/janus/douyin/creator/pc/work_list"));
});

test("ACC-douyin-data-02 风控页和明确的风控回答带着次日零点暂停和现场抛出，不再翻页", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "vk-douyin-list-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const options of [
    { state: "risk", responses: [] },
    { responses: [{ status_code: 2154, status_msg: "操作太频繁，请稍后" }] },
    { responses: [{ status_code: 5, status_msg: "需要身份验证" }] },
    { responses: [{ httpStatus: 429, body: {} }] },
  ]) {
    const site = fakeSite(options);
    site.evidence = join(home, "risk.png");
    await assert.rejects(run(site).promise, (error) => {
      assert.equal(error.platformCode, "douyin_risk_control");
      assert.ok(error.pause.until > Date.now());
      assert.equal(new Date(error.pause.until).getHours(), 0);
      assert.match(error.message, /过一下验证/);
      assert.equal(error.evidence.screenshot, site.evidence);
      return true;
    });
    assert.equal(site.scrolls, 0);
  }
});

test("ACC-douyin-data-02 失败截图自己出错时，抛出的还是原来的错误", async () => {
  for (const [options, code] of [[{ state: "risk" }, "platform_reject"], [{ signedOut: true }, "auth"], [{ responses: [] }, "flaky_ui"]]) {
    const site = fakeSite(options);
    const open = site.driver.openAccount;
    site.driver.openAccount = async (args) => ({ ...await open(args), screenshot: async () => { throw new Error("截图失败"); } });
    await assert.rejects(run(site).promise, (error) => error.code === code && !error.evidence && !/截图失败/.test(error.message));
  }
});

test("ACC-douyin-data-02 普通业务码不是登录失效；只有明确退出登录才算", async () => {
  const site = fakeSite({ responses: [workPage([work("7000000000000000001", "2031-03-04T02:00:00Z")], { hasMore: true }),
    { status_code: 2053, status_msg: "系统繁忙" }] });
  const { saved, promise } = run(site);
  await assert.rejects(promise, (error) => error.code === "platform_reject" && error.quiet === true &&
    error.platformCode === "douyin_work_list_2053" && !error.pause && !error.evidence);
  assert.equal(saved.length, 1, "已收到的数据保留");

  for (const options of [{ signedOut: true }, { responses: [{ status_code: 8, status_msg: "用户未登录" }] }, { responses: [{ httpStatus: 401, body: {} }] }]) {
    await assert.rejects(run(fakeSite(options)).promise, { code: "auth" });
  }
  assert.equal(parseWorkPage({ status_code: 0 }), null, "没有列表的响应不当成一页");
});

const chrome = process.env.HIFABU_TEST_CHROME_BIN ?? driver.findChrome();
test("ACC-douyin-data-01 真实 Chrome 打开离线假页面：滚动让页面自己请求下一页", {
  skip: chrome ? false : "Chrome/Chromium is not installed",
}, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "vk-douyin-scroll-"));
  process.env.HIFABU_HOME = home;
  process.env.HIFABU_CHROME_BIN = chrome;
  process.env.HIFABU_TEST_CHROME_ARGS = JSON.stringify(["--no-sandbox", "--no-proxy-server", "--disable-background-networking",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"]);
  const requests = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://fixture.invalid");
    if (url.pathname === "/janus/douyin/creator/pc/work_list") {
      const cursor = Number(url.searchParams.get("max_cursor"));
      requests.push(cursor);
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(workPage([work(`700000000000000000${cursor + 1}`, "2031-03-04T02:00:00Z")], { hasMore: cursor === 0, cursor: cursor + 1 })));
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><div id="box" style="height:200px;overflow:auto"><div id="rows" style="height:900px">作品</div></div>
      <script>
        let cursor = 0, busy = false;
        async function load() {
          busy = true;
          const body = await (await fetch("/janus/douyin/creator/pc/work_list?max_cursor=" + cursor)).json();
          cursor = body.max_cursor; busy = false;
        }
        box.addEventListener("scroll", () => { if (!busy && box.scrollTop + box.clientHeight >= box.scrollHeight - 2) load(); });
        load();
      </script>`);
  });
  t.after(async () => {
    await driver.closeAllAccounts();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const env = { HIFABU_DOUYIN_BASE: `http://127.0.0.1:${server.address().port}` };
  const result = await createAdapter({ env }).list({ accountId: "dy", since: SINCE, pageBudget: 12, deadline: Date.now() + 45e3 });
  assert.equal(result.pages, 2);
  assert.equal(result.posts.length, 2);
  assert.deepEqual(requests, [0, 1]);
});
