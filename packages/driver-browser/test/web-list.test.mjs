import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import tiktok, { createTikTokList } from "../../adapter-tiktok/src/index.mjs";
import xiaohongshu, { createXiaohongshuList } from "../../adapter-xiaohongshu/src/index.mjs";
import { normaliseCapabilities } from "../../core/src/contract.mjs";
import { closeAllAccounts, findChrome, openAccount } from "../src/index.mjs";
import { fixtureResponse, SINCE, TIKTOK_LIST, XHS_DETAIL, XHS_LIST } from "./fixtures/list-pages.mjs";

const chrome = findChrome();

test("ACC-data-04: 作品列表可测，平台能力按 §8 分批开启（小红书已开，TikTok 仍关）", () => {
  for (const adapter of [tiktok, xiaohongshu]) assert.equal(typeof adapter.list, "function");
  assert.equal(normaliseCapabilities(tiktok).list, "none");
  assert.equal(normaliseCapabilities(xiaohongshu).list, "web");
  assert.equal(normaliseCapabilities(xiaohongshu).collect, "none");
});

test("ACC-data-04: Studio 滚动和小红书翻页只读离线页面自身的响应", {
  skip: chrome ? false : "Chrome/Chromium is not installed",
}, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "vk-web-list-"));
  const launcher = join(home, "chrome");
  const shellChrome = `'${chrome.replaceAll("'", "'\\''")}'`;
  await writeFile(launcher, `#!/bin/sh\nexec ${shellChrome} --no-sandbox --no-proxy-server --disable-background-networking '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1' "$@"\n`, { mode: 0o700 });
  process.env.HIFABU_HOME = home;
  process.env.HIFABU_CHROME_BIN = launcher;
  process.env.HIFABU_BROWSER_IDLE_MS = "60000";

  let mode = null;
  const requests = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://fixture.invalid");
    const fixture = fixtureResponse(url, mode);
    if (fixture.page) requests.push([url.pathname, fixture.page]);
    if (fixture.detail) requests.push([url.pathname, fixture.detail]);
    if (fixture.hold) return;
    if (fixture.redirect) {
      res.writeHead(302, { location: fixture.redirect }).end();
      return;
    }
    res.writeHead(fixture.status ?? 200, { "content-type": fixture.json ? "application/json" : "text/html; charset=utf-8" });
    res.end(fixture.json ? JSON.stringify(fixture.json) : fixture.html);
  });
  t.after(async () => {
    try {
      await closeAllAccounts();
    } finally {
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
      await rm(home, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const accountId = "list-fixture";
  const loginTabs = await Promise.all(["system", "direct"].map((network) => openAccount({
    accountId: `${accountId}-${network}`, network, headless: true, url: `${origin}/login`,
  })));

  const offlineDriver = (platformOrigin) => ({
    async open(options) {
      assert.equal(options.accountId, accountId);
      assert.equal(options.background, true);
      const network = platformOrigin.includes("xiaohongshu.com") ? "direct" : "system";
      assert.equal(options.network ?? "system", network);
      const tab = await openAccount({ ...options, accountId: `${accountId}-${network}` });
      return {
        ...tab,
        goto(url, options) {
          const target = new URL(url);
          assert.equal(target.origin, platformOrigin);
          return tab.goto(`${origin}${target.pathname}${target.search}${target.hash}`, options);
        },
        collectJson(match, run, options) {
          return tab.collectJson({ test: (url) => url.startsWith(`${origin}/`) && match.test(platformOrigin + url.slice(origin.length)) }, run, options);
        },
      };
    },
  });
  const studio = createTikTokList(offlineDriver("https://www.tiktok.com"));
  const dashboard = createXiaohongshuList(offlineDriver("https://creator.xiaohongshu.com"));

  const timeline = [];
  const studioResult = await studio({
    accountId, since: SINCE, pageBudget: 3, deadline: Date.now() + 15e3,
    beforePage: () => timeline.push(["charge", requests.length]),
    onPage: (posts) => timeline.push(["save", requests.length, posts.length]),
  });
  assert.deepEqual(requests.splice(0), [[TIKTOK_LIST, 1], [TIKTOK_LIST, 2]]);
  assert.deepEqual(timeline, [["charge", 0], ["save", 1, 3], ["charge", 1], ["save", 2, 2]]);
  assert.equal(studioResult.posts[0].pinned, true);
  assert.deepEqual(studioResult.posts[1], {
    externalId: "7000000000000000002", url: "https://www.tiktok.com/@fixture/video/7000000000000000002",
    title: "Studio 视频", publishedAt: SINCE + 100e3, durationS: 30, coverUrl: "https://example.invalid/tiktok.jpg",
    metrics: { play: 1200, like: 0 }, source: "intercept", pinned: false,
  });
  assert.equal(studioResult.oldestSeenAt, SINCE - 20e3);
  assert.equal(studioResult.stopReason, "since");
  assert.equal(studioResult.complete, true);

  const dashboardResult = await dashboard({ accountId, pageBudget: 3, deadline: Date.now() + 15e3 });
  assert.deepEqual(requests.splice(0), [[XHS_LIST, 1], [XHS_LIST, 2]]);
  assert.equal(dashboardResult.complete, true);
  assert.equal(dashboardResult.pages, 2);
  assert.equal(dashboardResult.posts.length, 11);
  assert.equal(dashboardResult.posts[0].title, dashboardResult.posts[1].title);
  assert.notEqual(dashboardResult.posts[0].externalId, dashboardResult.posts[1].externalId);
  assert.deepEqual(dashboardResult.posts[0].metrics, { play: 19, like: 0, ctr: 0.24 });
  assert.deepEqual(dashboardResult.posts[1].metrics, { play: 99 });
  assert.equal(dashboardResult.posts[0].pinned, true);
  assert.equal(dashboardResult.oldestSeenAt, SINCE - 100e3);

  let yielded = false;
  for (const [expected, options] of [
    ["budget", { pageBudget: 1 }],
    ["yield", { onPage: () => { yielded = true; }, shouldYield: () => yielded }],
    ["budget", { beforePage: () => requests.length === 0 }],
  ]) {
    const result = await dashboard({ accountId, pageBudget: 3, deadline: Date.now() + 15e3, ...options });
    assert.deepEqual([result.complete, result.stopReason, result.pages], [false, expected, 1]);
    assert.deepEqual(requests.splice(0), [[XHS_LIST, 1]]);
  }

  mode = "hold";
  const controller = new AbortController();
  const trigger = setInterval(() => {
    if (requests.length === 2) controller.abort();
  }, 30);
  try {
    const aborted = await dashboard({ accountId, pageBudget: 3, deadline: Date.now() + 15e3, signal: controller.signal });
    assert.deepEqual([aborted.complete, aborted.stopReason, aborted.pages], [false, "deadline", 1]);
    assert.deepEqual(requests.splice(0), [[XHS_LIST, 1], [XHS_LIST, 2]]);
  } finally {
    clearInterval(trigger);
  }

  for (const [fixture, list, riskCode, expectedRequests, pages = 0] of [
    ["login", dashboard, undefined, 0],
    ["operation-frequency-login", dashboard, "xiaohongshu_risk_control", 0],
    ["challenge", dashboard, "xiaohongshu_risk_control", 0],
    ["operation-frequency-page", dashboard, "xiaohongshu_risk_control", 0],
    ["slider-page", dashboard, "xiaohongshu_risk_control", 0],
    ["captcha-page", dashboard, "xiaohongshu_risk_control", 0],
    ["operation-frequency-dashboard", dashboard, "xiaohongshu_risk_control", 1],
    ["operation-too-frequent", dashboard, "xiaohongshu_risk_control", 1],
    ["operation-frequency-studio", studio, "tiktok_risk_control", 1],
    ["http-risk", studio, "tiktok_risk_control", 1],
    ["later-risk", dashboard, "xiaohongshu_risk_control", 2, 1],
  ]) {
    await t.test(fixture, async () => {
      mode = fixture;
      requests.length = 0;
      const saved = [];
      await assert.rejects(list({ accountId, pageBudget: 3, deadline: Date.now() + 15e3, onPage: (posts) => saved.push(posts) }), (err) => {
        assert.equal(err.code, riskCode ? "platform_reject" : "auth");
        assert.equal(err.platformCode, riskCode);
        return true;
      });
      assert.equal(saved.length, pages);
      assert.equal(requests.length, expectedRequests);
    });
  }

  const [first, second, missing, last] = [0, 1, 2, 10].map((index) => dashboardResult.posts[index].externalId);
  await t.test("ACC-bi-11 列表原有标签拦截按钮和前页链接触发的详情", async () => {
    mode = "detail";
    requests.length = 0;
    const saved = [];
    const skipped = [];
    const charges = [];
    await dashboard({
      accountId, pageBudget: 3, deadline: Date.now() + 15e3,
      detail: {
        candidates: () => [missing, last, first, second],
        beforeRequest: () => { charges.push(requests.length); return true; },
        onResult: (id, { metrics }) => saved.push([id, metrics]),
        onMissingEntry: (id) => skipped.push(id),
      },
    });
    assert.deepEqual(charges, [2, 3, 4]);
    assert.deepEqual(skipped, [missing]);
    assert.deepEqual(requests, [[XHS_LIST, 1], [XHS_LIST, 2], [XHS_DETAIL, last], [XHS_DETAIL, first], [XHS_DETAIL, second]]);
    assert.deepEqual(saved, [
      [last, { exit_2s_rate: 0, exit_3s_rate: 1 }],
      [first, { exit_2s_rate: 35.2 / 100, finish_5s_rate: 0.625, finish_rate: 0.008, fans_delta: 12 }],
      [second, { exit_3s_rate: 0.405 }],
    ]);
  });

  for (const fixture of ["detail-captcha", "detail-slider", "detail-risk-page", "detail-frequency", "detail-http-risk"]) {
    await t.test(`ACC-bi-11 ${fixture} 立即停止本轮详情`, async () => {
      mode = fixture;
      requests.length = 0;
      let charges = 0;
      await assert.rejects(dashboard({
        accountId, pageBudget: 1, deadline: Date.now() + 15e3,
        detail: {
          candidates: () => [first, second],
          beforeRequest: () => { charges++; return true; },
          onResult: () => assert.fail("风控结果不能写成详情快照"),
        },
      }), { code: "platform_reject", platformCode: "xiaohongshu_risk_control" });
      assert.equal(charges, 1);
      assert.ok(requests.length <= 2);
    });
  }

  for (const loginTab of loginTabs) {
    assert.equal(await loginTab.url(), `${origin}/login`);
    const targets = await (await fetch(`http://127.0.0.1:${loginTab.port}/json/list`)).json();
    assert.deepEqual(targets.filter((target) => target.type === "page").map((target) => target.url), [`${origin}/login`]);
  }
});
