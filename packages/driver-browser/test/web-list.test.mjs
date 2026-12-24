import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import tiktok, { createTikTokList } from "../../adapter-tiktok/src/index.mjs";
import xiaohongshu, { createXiaohongshuList } from "../../adapter-xiaohongshu/src/index.mjs";
import { normaliseCapabilities } from "../../core/src/contract.mjs";
import { accountProfile, closeAllAccounts, findChrome, openAccount } from "../src/index.mjs";
import { fixtureResponse, SINCE, TIKTOK_LIST, XHS_DETAIL, XHS_LIST } from "./fixtures/list-pages.mjs";

const chrome = findChrome();
const deadline = () => Date.now() + 45e3;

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
  process.env.HIFABU_HOME = home;
  process.env.HIFABU_CHROME_BIN = process.env.HIFABU_TEST_CHROME_BIN ?? chrome;
  process.env.HIFABU_TEST_CHROME_ARGS = JSON.stringify([
    "--no-sandbox", "--no-proxy-server", "--disable-background-networking",
    "--enable-logging", "--force-device-scale-factor=1",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  ]);
  process.env.HIFABU_BROWSER_IDLE_MS = "60000";

  let mode = null;
  let heldRequest;
  const requests = [];
  const trace = [];
  const accountId = "list-fixture";
  const networks = ["system", "direct"];
  const diagnose = async (scenario, traceStart = 0) => {
    t.diagnostic(JSON.stringify({ scenario, requests, trace: trace.slice(traceStart) }));
    for (const network of networks) {
      const profile = accountProfile(`${accountId}-${network}`);
      for (const name of [".vk-driver.json", "chrome_debug.log"]) {
        const contents = await readFile(join(profile, name), "utf8").catch((error) => error.message);
        t.diagnostic(`Chrome (${network}) ${name}: ${contents.slice(-8000)}`);
      }
    }
  };
  const withDiagnostics = async (scenario, run) => {
    const traceStart = trace.length;
    try {
      return await run();
    } catch (error) {
      await diagnose(scenario, traceStart);
      throw error;
    }
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://fixture.invalid");
    const fixture = fixtureResponse(url, mode);
    trace.push([Date.now(), "server", req.method, req.url, fixture.hold ? "held" : fixture.status ?? (fixture.redirect ? 302 : 200)]);
    if (fixture.page) requests.push([url.pathname, fixture.page]);
    if (fixture.detail) requests.push([url.pathname, fixture.detail]);
    if (fixture.hold) {
      trace.push([Date.now(), "server", "holding response", url.pathname, fixture.page]);
      heldRequest?.();
      return;
    }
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
    } catch (error) {
      t.diagnostic(`closeAllAccounts: ${error.stack}`);
      throw error;
    } finally {
      if (t.signal.aborted) await diagnose(mode);
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
      await rm(home, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const loginTabs = await Promise.all(networks.map((network) => openAccount({
    accountId: `${accountId}-${network}`, network, headless: true, url: `${origin}/login`,
    onNote: (note) => trace.push([Date.now(), network, note]),
  })));

  const offlineDriver = (platformOrigin) => ({
    async open(options) {
      assert.equal(options.accountId, accountId);
      assert.equal(options.background, true);
      const network = platformOrigin.includes("xiaohongshu.com") ? "direct" : "system";
      assert.equal(options.network ?? "system", network);
      const tab = await openAccount({
        ...options, accountId: `${accountId}-${network}`,
        onNote: (note) => trace.push([Date.now(), network, note]),
      });
      if (network === "direct") {
        tab.onEvent(({ method, params }) => {
          if (method === "Runtime.consoleAPICalled" && params.args[0]?.value === "vk-list-mouse") {
            trace.push([params.timestamp, network, "page input", JSON.parse(params.args[1].value)]);
          }
        });
        await tab.send("Runtime.enable");
      }
      return {
        ...tab,
        goto(url, options) {
          const target = new URL(url);
          assert.equal(target.origin, platformOrigin);
          return tab.goto(`${origin}${target.pathname}${target.search}${target.hash}`, options);
        },
        collectJson(match, run, options) {
          const started = Date.now();
          return tab.collectJson({ test: (url) => url.startsWith(`${origin}/`) && match.test(platformOrigin + url.slice(origin.length)) }, run, options)
            .finally(() => trace.push([started, network, "collectJson", Date.now() - started]));
        },
        async click(point, options) {
          trace.push([Date.now(), network, "click", point]);
          try {
            const hit = await tab.eval(([x, y]) => ({
              target: document.elementFromPoint(x, y)?.outerHTML.slice(0, 250) ?? null,
              readyState: document.readyState,
              viewport: [innerWidth, innerHeight],
              paints: performance.getEntriesByType("paint").map(({ name, startTime }) => [name, startTime]),
              visibility: document.visibilityState,
            }), point);
            trace.push([Date.now(), network, "click target", hit]);
          } catch (error) {
            trace.push([Date.now(), network, "click target error", error.message]);
          }
          try {
            const result = await tab.click(point, {
              ...options,
              beforePress() {
                trace.push([Date.now(), network, "before press"]);
                return options?.beforePress?.();
              },
            });
            trace.push([Date.now(), network, "click returned", result]);
            return result;
          } catch (error) {
            trace.push([Date.now(), network, "click error", error.message]);
            throw error;
          }
        },
      };
    },
  });
  const studio = createTikTokList(offlineDriver("https://www.tiktok.com"));
  const dashboard = createXiaohongshuList(offlineDriver("https://creator.xiaohongshu.com"));

  const timeline = [];
  const studioResult = await studio({
    accountId, since: SINCE, pageBudget: 3, deadline: deadline(),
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

  const dashboardResult = await withDiagnostics("dashboard", async () => {
    const result = await dashboard({ accountId, pageBudget: 3, deadline: deadline() });
    assert.deepEqual(requests.splice(0), [[XHS_LIST, 1], [XHS_LIST, 2]], `小红书停在第 ${result.pages} 页（${result.stopReason}）`);
    assert.equal(result.complete, true);
    assert.equal(result.pages, 2);
    assert.equal(result.posts.length, 11);
    assert.equal(result.posts[0].title, result.posts[1].title);
    assert.notEqual(result.posts[0].externalId, result.posts[1].externalId);
    assert.deepEqual(result.posts[0].metrics, { play: 19, like: 0, ctr: 0.24 });
    assert.deepEqual(result.posts[1].metrics, { play: 99 });
    assert.equal(result.posts[0].pinned, true);
    assert.equal(result.oldestSeenAt, SINCE - 100e3);
    return result;
  });

  let yielded = false;
  for (const [scenario, expected, options] of [
    ["page budget", "budget", { pageBudget: 1 }],
    ["yield", "yield", { onPage: () => { yielded = true; }, shouldYield: () => yielded }],
    ["beforePage budget", "budget", { beforePage: () => requests.length === 0 }],
  ]) {
    await withDiagnostics(scenario, async () => {
      const result = await dashboard({ accountId, pageBudget: 3, deadline: deadline(), ...options });
      assert.deepEqual([result.complete, result.stopReason, result.pages], [false, expected, 1]);
      assert.deepEqual(requests.splice(0), [[XHS_LIST, 1]]);
    });
  }

  mode = "hold";
  const controller = new AbortController();
  heldRequest = () => {
    trace.push([Date.now(), "server", "aborting collection"]);
    controller.abort();
  };
  await withDiagnostics("hold", async () => {
    const aborted = await dashboard({ accountId, pageBudget: 3, deadline: deadline(), signal: controller.signal });
    assert.deepEqual([aborted.complete, aborted.stopReason, aborted.pages], [false, "deadline", 1]);
    assert.deepEqual(requests, [[XHS_LIST, 1], [XHS_LIST, 2]]);
    assert.equal(controller.signal.aborted, true, "第 2 页请求必须触发主动取消");
    requests.length = 0;
  }).finally(() => { heldRequest = undefined; });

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
    await t.test(fixture, () => withDiagnostics(fixture, async () => {
      mode = fixture;
      requests.length = 0;
      const saved = [];
      await assert.rejects(list({ accountId, pageBudget: 3, deadline: deadline(), onPage: (posts) => saved.push(posts) }), (err) => {
        assert.equal(err.code, riskCode ? "platform_reject" : "auth");
        assert.equal(err.platformCode, riskCode);
        return true;
      });
      assert.equal(saved.length, pages);
      assert.equal(requests.length, expectedRequests);
    }));
  }

  const [first, second, missing, last] = [0, 1, 2, 10].map((index) => dashboardResult.posts[index].externalId);
  await t.test("ACC-bi-11 列表原有标签拦截按钮和前页链接触发的详情", () => withDiagnostics("detail", async () => {
    mode = "detail";
    requests.length = 0;
    const saved = [];
    const skipped = [];
    const charges = [];
    await dashboard({
      accountId, pageBudget: 3, deadline: deadline(),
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
  }));

  for (const fixture of ["detail-captcha", "detail-slider", "detail-risk-page", "detail-frequency", "detail-http-risk"]) {
    await t.test(`ACC-bi-11 ${fixture} 立即停止本轮详情`, async () => {
      mode = fixture;
      requests.length = 0;
      let charges = 0;
      await assert.rejects(dashboard({
        accountId, pageBudget: 1, deadline: deadline(),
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

  // Temporary Windows CI investigation for #1095.
  if (process.platform === "win32") {
    for (let iteration = 1; iteration <= 16; iteration++) {
      const scenario = `later-risk stress ${iteration}`;
      await t.test(scenario, async (subtest) => {
        mode = "later-risk";
        requests.length = 0;
        const traceStart = trace.length;
        await withDiagnostics(scenario, async () => {
          await assert.rejects(dashboard({ accountId, pageBudget: 3, deadline: deadline() }), {
            code: "platform_reject", platformCode: "xiaohongshu_risk_control",
          });
          assert.deepEqual(requests, [[XHS_LIST, 1], [XHS_LIST, 2]]);
        });
        subtest.diagnostic(JSON.stringify({ scenario, trace: trace.slice(traceStart) }));
      });
    }
  }
});
