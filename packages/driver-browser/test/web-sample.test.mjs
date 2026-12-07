import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import bilibili, { createBilibiliSample } from "../../adapter-bilibili/src/index.mjs";
import douyin, { createAdapter as createDouyin } from "../../adapter-douyin/src/index.mjs";
import shipinhao from "../../adapter-shipinhao/src/index.mjs";
import { SAMPLE_LIMITS, SAMPLE_REQUESTS } from "../../core/src/samples.mjs";
import { createBrowserSample } from "../src/web-sample.mjs";

const accountId = "fixture-account";
const douyinPage = SAMPLE_REQUESTS.douyin.page;
const biliPage = SAMPLE_REQUESTS.bilibili.page;
const detailPage = `${biliPage}/fixture-detail?bvid=BV1aa411c7mA`;
const json = (url, body = '{"count":1}', options = {}) => ({ url, body, ...options });

function mockBrowser(pages) {
  const actions = [];
  const listeners = new Set();
  const bodies = new Map();
  let current;
  let location;
  let requestNumber = 0;

  function emit(method, params) {
    for (const listener of listeners) listener({ method, params });
  }

  function sendFixture({ url, body, method = "GET", mimeType = "application/json", status = 200, bytes, base64Encoded, from }) {
    const requestId = String(++requestNumber);
    if (from) emit("Network.requestWillBeSent", { requestId, request: { url: from, method: "POST" } });
    emit("Network.requestWillBeSent", { requestId, request: { url, method, headers: { Cookie: "secret" }, postData: "private" } });
    emit("Network.responseReceived", { requestId, type: "XHR", response: { url, status, mimeType } });
    emit("Network.dataReceived", { requestId, dataLength: bytes ?? Buffer.byteLength(body) });
    bodies.set(requestId, { url, body: base64Encoded ? Buffer.from(body).toString("base64") : body, base64Encoded });
    emit("Network.loadingFinished", { requestId });
  }

  const root = {
    clientHeight: 900,
    scrollHeight: 1800,
    scrollBy({ top }) {
      actions.push(["scroll", top]);
      current.onScroll?.forEach(sendFixture);
    },
  };
  const tab = {
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send(method, params) {
      switch (method) {
        case "Network.enable":
          actions.push(["listen"]);
          return {};
        case "Page.navigate":
          actions.push(["navigate", params.url]);
          assert.ok(listeners.size, "listen before starting initial page requests");
          current = pages[params.url];
          assert.ok(current, "only offline fixture pages can be opened");
          location = new URL(current.redirect ?? params.url);
          current.responses?.forEach(sendFixture);
          return {};
        case "Network.getResponseBody": {
          const { url, body, base64Encoded } = bodies.get(params.requestId);
          actions.push(["read", url]);
          return { body, base64Encoded };
        }
        default:
          assert.fail(`Unexpected browser command ${method}`);
      }
    },
    async eval(fn, ...args) {
      const body = { innerText: current.text ?? "Works" };
      const document = {
        body, readyState: "complete", title: current.title ?? "Creator center", scrollingElement: root,
        querySelector: (selector) => selector === "body" ? body : null,
        querySelectorAll: (selector) => selector === "a[href]" ? (current.links ?? []).map((href) => ({ href })) : [],
      };
      return runInNewContext(`(${fn})(...args)`, { args, URL, URLSearchParams, location, document });
    },
    async close() { actions.push(["close", "sample-tab"]); },
  };
  return {
    actions, listeners,
    async open(opts) {
      assert.equal(opts.accountId, accountId);
      assert.equal(opts.background, true);
      if (opts.platformLabel) assert.equal(opts.network, "direct");
      actions.push(["open", "sample-tab"]);
      return tab;
    },
  };
}

function fixtureSample(mock, platform = "douyin") {
  const driver = { open: mock.open, pollMs: 1, settleMs: 1 };
  return platform === "bilibili" ? createBilibiliSample(driver) : createBrowserSample({ platform, label: platform }, driver);
}

function capture(sample, platform = "douyin", opts = {}) {
  const responses = [];
  const done = sample({
    accountId, ...SAMPLE_REQUESTS[platform], limits: SAMPLE_LIMITS,
    onResponse: (entry) => responses.push(entry), ...opts,
  });
  return { responses, done };
}

test("ACC-bi-12: all three adapters expose opt-in sample methods", () => {
  for (const adapter of [bilibili, douyin, shipinhao]) assert.equal(typeof adapter.sample, "function");
});

test("ACC-bi-12: only exact HTTPS hosts and JSON responses are read, including page-generated POST and scroll requests", async () => {
  const allowed = "https://creator.douyin.com/api/works?cursor=private";
  const scrolled = "https://creator.douyin.com/api/more";
  const mock = mockBrowser({ [douyinPage]: {
    responses: [
      json(allowed, '{"count":1}', { method: "POST", base64Encoded: true }),
      json("https://other.invalid/api", "{}", { from: allowed }),
      json("https://creator.douyin.com.other.invalid/api"),
      json("https://creator.douyin.com:444/api"),
      json("http://creator.douyin.com/api"),
      json("https://creator.douyin.com/asset", "{}", { mimeType: "text/plain" }),
      json("https://creator.douyin.com/invalid", "not json"),
    ],
    onScroll: [json(scrolled)],
  } });
  const { done, responses } = capture(fixtureSample(mock));
  await done;
  assert.deepEqual(responses, [
    { url: allowed, method: "POST", body: '{"count":1}' },
    ...Array(2).fill({ url: scrolled, method: "GET", body: '{"count":1}' }),
  ]);
  assert.deepEqual(mock.actions, [
    ["open", "sample-tab"], ["listen"], ["navigate", douyinPage],
    ["read", allowed], ["read", "https://creator.douyin.com/invalid"],
    ["scroll", 900], ["read", scrolled], ["scroll", 900], ["read", scrolled], ["close", "sample-tab"],
  ]);
  assert.equal(mock.listeners.size, 0);
});

test("ACC-bi-12: Bilibili uses the first same-origin archive data link from the page, then reads both configured hosts", async () => {
  const listApi = "https://member.bilibili.com/x/video";
  const detailApi = "https://api.bilibili.com/x/data";
  const initial = {
    responses: [json(listApi)],
    links: [
      "https://api.bilibili.com/platform/data-up/fixture-detail?bvid=BV1bb411c7mB",
      "https://member.bilibili.com/platform/upload/edit?bvid=BV1bb411c7mB",
      detailPage,
      `${biliPage}/BV1bb411c7mB`,
    ],
  };
  const mock = mockBrowser({ [biliPage]: initial, [detailPage]: { responses: [json(detailApi)] } });
  const { done, responses } = capture(fixtureSample(mock, "bilibili"), "bilibili");
  await done;
  assert.deepEqual(responses.map(({ url }) => url), [listApi, detailApi]);
  assert.deepEqual(mock.actions.filter(([action]) => action === "navigate"), [["navigate", biliPage], ["navigate", detailPage]]);
  assert.deepEqual(mock.actions.filter(([action]) => action === "open" || action === "close"), [["open", "sample-tab"], ["close", "sample-tab"]]);

  const capped = mockBrowser({ [biliPage]: initial });
  await capture(fixtureSample(capped, "bilibili"), "bilibili", { limits: { ...SAMPLE_LIMITS, responses: 1 } }).done;
  assert.deepEqual(capped.actions.filter(([action]) => action === "navigate"), [["navigate", biliPage]]);
});

test("ACC-bi-12: Bilibili keeps the index sample if the DOM has no detail link", async () => {
  const raw = "https://member.bilibili.com/x/video";
  const mock = mockBrowser({ [biliPage]: { responses: [json(raw)] } });
  const { done, responses } = capture(fixtureSample(mock, "bilibili"), "bilibili");
  await done;
  assert.deepEqual(responses, [{ url: raw, method: "GET", body: '{"count":1}' }]);
  assert.deepEqual(mock.actions.filter(([action]) => action === "navigate"), [["navigate", biliPage]]);
});

test("ACC-bi-12: stop at the count, byte and callback limits before reading more responses or scrolling", async (t) => {
  const first = "https://creator.douyin.com/api/first";
  const second = "https://creator.douyin.com/api/second";
  for (const [name, limits, keepGoing] of [
    ["count", { responses: 1 }, true],
    ["bytes", { bytes: 4 }, true],
    ["callback", {}, false],
  ]) {
    await t.test(name, async () => {
      const mock = mockBrowser({ [douyinPage]: { responses: [json(first, "{}"), json(second, '{"key":"值"}')] } });
      const accepted = [];
      await capture(fixtureSample(mock), "douyin", {
        limits: { ...SAMPLE_LIMITS, ...limits },
        onResponse(entry) { accepted.push(entry.url); return keepGoing; },
      }).done;
      assert.deepEqual(accepted, [first]);
      assert.deepEqual(mock.actions.filter(([action]) => action === "read").map(([, url]) => url), [first]);
      assert.ok(!mock.actions.some(([action]) => action === "scroll"));
      assert.deepEqual(mock.actions.at(-1), ["close", "sample-tab"]);
    });
  }
});

test("ACC-bi-12: the deadline interrupts an idle tab before the first scroll, and pre-aborted captures never open one", async () => {
  const mock = mockBrowser({ [douyinPage]: {} });
  const sample = createBrowserSample({ platform: "douyin", label: "抖音" }, { open: mock.open, settleMs: 1000 });
  await capture(sample, "douyin", { limits: { ...SAMPLE_LIMITS, timeoutMs: 40 } }).done;
  assert.deepEqual(mock.actions, [["open", "sample-tab"], ["listen"], ["navigate", douyinPage], ["close", "sample-tab"]]);
  const controller = new AbortController();
  controller.abort();
  await capture(sample, "douyin", { signal: controller.signal }).done;
  assert.equal(mock.actions.filter(([action]) => action === "open").length, 1);
});

test("ACC-bi-12: stop immediately on HTTP risk, a validation page, Bilibili risk codes, or login expiry", async (t) => {
  for (const [name, platform, spec, code, platformCode] of [
    ["429", "shipinhao", { responses: [json("https://channels.weixin.qq.com/api", "", { status: 429, mimeType: "text/html" })] }, "platform_reject", "shipinhao_risk_control"],
    ["validation", "douyin", { title: "请完成安全验证", responses: [json("https://creator.douyin.com/api")] }, "platform_reject", "douyin_risk_control"],
    ["-352", "bilibili", { responses: [json("https://member.bilibili.com/x/data", '{"code":-352}')] }, "platform_reject", "-352"],
    ["login", "shipinhao", { redirect: "https://channels.weixin.qq.com/login.html", text: "输入验证码" }, "auth", undefined],
  ]) {
    await t.test(name, async () => {
      const { page } = SAMPLE_REQUESTS[platform];
      const mock = mockBrowser({ [page]: spec });
      const { done, responses } = capture(fixtureSample(mock, platform), platform);
      await assert.rejects(done, platformCode ? { code, platformCode } : { code });
      assert.deepEqual(responses, []);
      assert.ok(!mock.actions.some(([action]) => action === "scroll"));
      assert.deepEqual(mock.actions.at(-1), ["close", "sample-tab"]);
    });
  }
});

test("ACC-bi-12: the Douyin adapter uses its existing pause until local midnight", async () => {
  const now = new Date(2026, 11, 6, 16).getTime();
  const mock = mockBrowser({ [douyinPage]: { title: "请完成安全验证" } });
  const adapter = createDouyin({ driver: { openAccount: mock.open }, now: () => now });
  await assert.rejects(capture(adapter.sample).done, {
    code: "platform_reject",
    platformCode: "douyin_risk_control",
    pause: { code: "douyin_risk_control", until: new Date(2026, 11, 7).getTime() },
  });
});
