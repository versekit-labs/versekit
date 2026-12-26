import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, before, beforeEach, test } from "node:test";
import { createCloudHandlers } from "../../cli/src/cloud.mjs";
import { openControlStore } from "../../cloud/src/control-store.mjs";
import { tokenHash } from "../../cloud/src/google.mjs";
import { createCloudServer } from "../../cloud/src/server.mjs";
import { callCloud } from "../../cloud/src/transport.mjs";
import { close as closeServer, fakeGoogle, listen } from "../../cloud/test/fake-google.mjs";
import { createBilibiliSample } from "../../adapter-bilibili/src/index.mjs";
import { createAdapter as createDouyin } from "../../adapter-douyin/src/index.mjs";
import { createShipinhaoSample } from "../../adapter-shipinhao/src/index.mjs";
import { json, mockBrowser } from "../../driver-browser/test/fixtures/sample-browser.mjs";
import { ADAPTER_SAMPLE_REQUESTS } from "../../driver-browser/test/fixtures/sample-requests.mjs";
import { cardCallbackValue } from "../src/commands.mjs";
import { DAILY_MS } from "../src/collect-plan.mjs";
import { createDispatcher } from "../src/daemon.mjs";
import { lineOf, recordProbe } from "../src/egress.mjs";
import { AdapterError } from "../src/errors.mjs";
import { createCoreHandlers } from "../src/handlers.mjs";
import { close, ensureDirs, migrate, open, paths } from "../src/index.mjs";
import { executeAction } from "../src/notify.mjs";
import { SAMPLE_LIMITS } from "../src/samples.mjs";
import { collectBudgetDay, getAccount, getCollectBudget, pauseAccount, setEgressBaselines } from "../src/store.mjs";

const posixKeyFile = process.platform === "win32" && "requires the cloud signing-key loader with POSIX 0600 permissions";

const account = "fixture-account";
const platform = "bilibili";
const request = (json = { play: 12 }, url = "https://member.bilibili.com/x/stats") => ({
  method: "GET", url, body: JSON.stringify(json),
});
let root;
let time;
let databaseFixture;
const previousHome = process.env.HIFABU_HOME;

function cleanHome(home) {
  close();
  try {
    rmSync(home, { recursive: true, force: true });
  } finally {
    if (previousHome === undefined) delete process.env.HIFABU_HOME;
    else process.env.HIFABU_HOME = previousHome;
  }
}

before(() => {
  const fixtureHome = mkdtempSync(join(tmpdir(), "vk-samples-fixture-"));
  process.env.HIFABU_HOME = fixtureHome;
  try {
    const { db } = migrate();
    // Closing checkpoints the WAL so the database file alone is a complete fixture.
    close();
    databaseFixture = readFileSync(db);
  } finally {
    cleanHome(fixtureHome);
  }
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vk-samples-"));
  process.env.HIFABU_HOME = root;
  time = Date.now();
  const { db } = ensureDirs();
  writeFileSync(db, databaseFixture, { mode: 0o600 });
  open().prepare("INSERT INTO account (id, platform, handle, created_at, last_ok_at) VALUES (?, ?, ?, ?, ?)")
    .run(account, platform, "PRIVATE_LOCAL_HANDLE", time, time);
});

afterEach(() => cleanHome(root));

const handlersFor = (sample, { access, timeoutMs, offline, samplePlatform = platform } = {}) => createCoreHandlers({
  offline,
  collectClock: { now: () => time },
  samples: { access, timeoutMs, requests: ADAPTER_SAMPLE_REQUESTS, done: [] },
  adapters: [
    { platform: samplePlatform, adapter: { sample } },
    { platform: "xiaohongshu", adapter: { sample } },
  ],
});
const capture = (handlers) => handlers["samples.capture"]({ account });
const list = (handlers) => handlers["samples.list"]();
const budget = () => ({ ...getCollectBudget(account, collectBudgetDay(platform, time)) });

test("ACC-bi-12: capture filters domains and stores only the redacted platform response and request projection", async () => {
  const privateText = "评论和标题不能上传";
  const token = "0dd80a8957b631d4a62777e6e6d84e37";
  const fixture = {
    code: 0, state: "pubed", enum: "wait_review", date: "2026-12-06",
    timestamp: "2026-12-06T09:01:02Z", numeric: "000394", badDate: "2026-02-30",
    data: [{ metrics: { play: 12, avg: 0.25, active: true, missing: null }, nest: { uid: 98765 } }, false, null],
    id: 1099, authorId: 123, OPEN_ID: "abc", mid: 1000, nickname: "Amy", avatarUrl: "tiny", phone: 12345,
    mobile: "12345678901", token: "brief", opaqueValue: token, title: "ShortTitle", comment: privateText,
  };
  const expected = {
    ...fixture, badDate: "<str:10>",
    data: [{ ...fixture.data[0], nest: { uid: "<x>" } }, false, null],
    id: "<x>", authorId: "<x>", OPEN_ID: "<x>", mid: "<x>", nickname: "<x>", avatarUrl: "<x>",
    phone: "<x>", mobile: "<x>", token: "<x>", opaqueValue: "<str:32>", title: "<str:10>", comment: "<str:9>",
  };
  let uploads = 0;
  const handlers = handlersFor(({ accountId, latestPost, page, hosts, limits, onResponse }) => {
    assert.equal(accountId, account);
    assert.equal(latestPost, true);
    assert.equal(page, ADAPTER_SAMPLE_REQUESTS.bilibili.page);
    assert.deepEqual(hosts, ["member.bilibili.com", "api.bilibili.com"]);
    assert.deepEqual(limits, { responses: 30, bytes: 2 * 1024 * 1024, timeoutMs: 90_000 });
    for (const url of ["https://evil.test/", "https://member.bilibili.com.evil.test", "http://api.bilibili.com/", "https://api.bilibili.com:9999/"]) {
      assert.equal(onResponse(request({ wrongHost: 1 }, url)), true);
    }
    onResponse({ ...request(fixture), body: "<html>" });
    onResponse({
      ...request(fixture, "https://PRIVATE_USER:PRIVATE_PASSWORD@api.bilibili.com/x/stats?csrf=private&filter=personal&csrf=again#PRIVATE_FRAGMENT"),
      method: "post", headers: { Authorization: "PRIVATE_AUTH", Cookie: "PRIVATE_COOKIE" }, requestBody: "PRIVATE_BODY",
    });
  }, { access: () => ({ pushSample() { uploads++; } }) });

  assert.deepEqual(list(handlers).platforms.map(({ platform }) => platform), ["bilibili"]);
  const { sample } = await capture(handlers);
  assert.deepEqual(sample.responses, [{
    request: { method: "POST", domain: "api.bilibili.com", path: "/x/stats", query: [["csrf", "<x>"], ["filter", "<x>"], ["csrf", "<x>"]] },
    response: expected,
  }]);
  assert.equal(sample.responseCount, 1);
  assert.equal(sample.fieldCount, 27);
  assert.deepEqual(budget(), { pages: 1, sessions: 0 });
  close();
  assert.deepEqual(list(handlersFor()).samples, [sample], "local review survives restart");
  const stored = open().prepare("SELECT value FROM meta WHERE key = ?").get(`samples.local.${sample.id}`).value;
  assert.doesNotMatch(stored, /PRIVATE_|private|personal|again|wrongHost|98765|ShortTitle|Amy|0dd80a|评论和标题/);
  assert.equal(uploads, 0);

  assert.deepEqual(handlers["samples.delete"]({ id: sample.id }), { id: sample.id, deleted: true });
  assert.deepEqual(list(handlers).samples, []);
  assert.equal(open().prepare("SELECT value FROM meta WHERE key = ?").get(`samples.local.${sample.id}`), undefined);
  await assert.rejects(handlers["samples.send"]({ id: sample.id }), { code: "samples_not_found" });
  assert.equal(uploads, 0);
});

test("ACC-bi-12: stop collecting at the response, total byte and time limits", async () => {
  let capped = handlersFor(({ signal, onResponse }) => {
    for (let i = 0; i < SAMPLE_LIMITS.responses - 1; i++) assert(onResponse(request({ i })));
    assert.equal(onResponse(request({ last: true })), false);
    assert(signal.aborted);
    assert.equal(onResponse(request({ tooLate: true })), false);
  });
  assert.equal((await capture(capped)).sample.responseCount, 30);

  capped = handlersFor(({ signal, onResponse }) => {
    const big = request({ n: "a".repeat(Math.ceil(SAMPLE_LIMITS.bytes * 0.6)) });
    assert(onResponse(big));
    assert.equal(onResponse(big), false);
    assert(signal.aborted, "raw bytes count before long strings shrink in redaction");
  });
  assert.equal((await capture(capped)).sample.responseCount, 1);

  capped = handlersFor(({ signal, onResponse }) => {
    const big = request({ ["a".repeat(SAMPLE_LIMITS.bytes - 50)]: true });
    assert.equal(onResponse(big), false);
    assert(signal.aborted, "the serialized upload also includes its envelope and request fields");
  });
  await assert.rejects(capture(capped), { code: "samples_too_large" });

  let captureSignal;
  let lateResponse;
  capped = handlersFor(({ signal, onResponse }) => {
    captureSignal = signal;
    lateResponse = onResponse;
    return new Promise(() => {});
  }, { timeoutMs: 10 });
  await assert.rejects(capture(capped), { code: "samples_timeout" });
  assert(captureSignal.aborted);
  assert.equal(lateResponse(request()), false);
  assert.equal(list(capped).samples.length, 2);
});

test("ACC-bi-12: preflight rejects pauses, egress changes, depleted budgets and offline use", async () => {
  let runs = 0;
  const sample = () => { runs++; throw new Error("unexpected capture"); };
  const handlers = handlersFor(sample);
  pauseAccount(account, { until: time + 1_000, reason: "暂停", source: "fixture" });
  await assert.rejects(capture(handlers), { code: "samples_account_paused" });
  time += 1_001;

  setEgressBaselines({ [account]: { country: "GB" } });
  recordProbe({ at: time, lines: [{ key: lineOf(platform), countryCode: "US" }] });
  await assert.rejects(capture(handlers), { code: "samples_egress_changed" });
  recordProbe({ at: ++time, lines: [{ key: lineOf(platform), countryCode: "GB" }] });
  await assert.rejects(capture(handlersFor()), { code: "samples_unsupported" });
  await assert.rejects(capture(handlersFor(sample, { offline: true })), { code: "offline_mode" });
  assert.deepEqual(list(handlersFor(sample, { offline: true })).platforms, []);
  assert.deepEqual(budget(), { pages: 0, sessions: 0 });

  open().prepare("INSERT INTO collect_budget (account_id, day, pages, sessions) VALUES (?, ?, 30, 1)")
    .run(account, collectBudgetDay(platform, time));
  await assert.rejects(capture(handlers), { code: "samples_daily_limit" });
  assert.equal(runs, 0);
});

test("ACC-bi-12: platform risk discards the partial capture, records the pause and leaves a safe event", async () => {
  const handlers = handlersFor(({ onResponse }) => {
    onResponse(request());
    throw Object.assign(new AdapterError("platform_reject", "PRIVATE_PLATFORM_PAGE"), { httpStatus: 429 });
  });
  await assert.rejects(capture(handlers), { code: "samples_risk_control" });
  assert.deepEqual(list(handlers).samples, []);
  assert.equal(getAccount(account).paused_until, time + 3 * DAILY_MS);
  assert.deepEqual(budget(), { pages: 1, sessions: 0 });
  const { payload_json } = open().prepare("SELECT payload_json FROM event WHERE type='component.failed'").get();
  const payload = JSON.parse(payload_json);
  assert.equal(payload.component, "samples.capture");
  assert.equal(payload.error_code, "samples_risk_control");
  assert.match(payload.message, /暂停/);
  assert.doesNotMatch(payload_json, /PRIVATE_PLATFORM_PAGE/);
});

test("ACC-bili-auth-04/06: direct browser auth only requires a fresh web login", async () => {
  await assert.rejects(capture(handlersFor(() => {})), { code: "samples_empty" });
  const handlers = handlersFor(() => {
    throw Object.assign(new AdapterError("auth", "PRIVATE_PLATFORM_PAGE /private/cookies.json"), { platformCode: -101 });
  });
  await assert.rejects(capture(handlers), { code: "samples_login_required", message: biliLoginCopy });
  assert.equal(getAccount(account).state, "ok");
  assert.deepEqual(list(handlers).samples, []);
  const { payload, payload_json } = handlers["event.list"]({}).rows.find(({ payload }) => payload.error_code === "samples_login_required");
  assert.equal(payload.source, "sample");
  assert.equal(payload.platform_error, -101);
  assert.doesNotMatch(payload_json, /PRIVATE_PLATFORM_PAGE|\/private\//);
});

test("ACC-bili-auth-04/06: a deadline with a login page diagnostic leaves B 站 credentials usable", async () => {
  const before = getAccount(account);
  const handlers = handlersFor(({ onDiagnostic }) => {
    onDiagnostic({ stage: "wait_for_api", reason: "login_page", url: "https://passport.bilibili.com/login?token=PRIVATE_TOKEN" });
    return new Promise(() => {});
  }, { timeoutMs: 10 });
  await assert.rejects(capture(handlers), { code: "samples_login_required", message: biliLoginCopy });
  assert.deepEqual(getAccount(account), before);
  const { payload, payload_json } = handlers["event.list"]({}).rows.find(({ type }) => type === "component.failed");
  assert.equal(payload.source, "sample");
  assert.equal(payload.diagnostic.reason, "login_page");
  assert.equal(payload.platform_error, undefined);
  assert.doesNotMatch(payload_json, /PRIVATE_TOKEN/);
});

const dyHost = "creator.douyin.com";
const dyUrl = `https://${dyHost}`;
const loginCopy = "先去登录，再取样本。不影响发布。";
const biliLoginCopy = "请重新登录 B 站网页后再取样本。不影响发布和采集。";
const failureCopy = "这次没取到，不用处理，我们会查。不影响发布。";
const responseCount = (domain, count) => [{ domain, type: "XHR", status: 200, count }];
const douyinFixtureSample = (browser, settleMs = 1) => createDouyin({
  driver: { openAccount: browser.open },
  sampleTiming: { pollMs: 1, settleMs },
}).sample;

for (const fixture of [
  {
    name: "inline QR notice on a long creator page",
    page: { text: "PRIVATE_PLATFORM_PAGE".repeat(40), inline: ["请使用抖音 APP 扫码登录"] },
    state: "expired", code: "samples_login_required", message: loginCopy, stage: "wait_for_api",
    reason: "login_page", path: "/creator-micro/content/manage",
  },
  {
    name: "QR polling with a ready-looking page",
    page: { responses: Array.from({ length: 30 }, () =>
      json(`${dyUrl}/passport/web/check_qrconnect/?token=PRIVATE_QUERY`, '{"msg":"PRIVATE_BODY"}')) },
    state: "expired", code: "samples_login_required", message: loginCopy, stage: "wait_for_api",
    reason: "login_request", path: "/creator-micro/content/manage", responses: responseCount(dyHost, 30),
  },
  {
    name: "the account browser is already occupied",
    openError: Object.assign(new Error("PRIVATE_PLATFORM_PAGE"), { code: "browser_window_open" }),
    code: "samples_browser_busy", message: "先关掉那个窗口，再取样本。不影响发布。",
    stage: "open_browser", reason: "browser_in_use",
  },
  {
    name: "redirect off the platform",
    page: { redirect: "https://example.invalid/video/123456789?auth=PRIVATE_QUERY#PRIVATE_HASH" },
    code: "samples_capture_failed", message: failureCopy, stage: "wait_for_api",
    reason: "unexpected_site", domain: "example.invalid", path: "/video/<x>",
  },
  {
    name: "no network responses",
    page: {}, code: "samples_empty", message: failureCopy, stage: "wait_for_api",
    reason: "no_responses", path: "/creator-micro/content/manage",
  },
  {
    name: "only non-work JSON",
    page: { responses: [json(`${dyUrl}/api/config?key=PRIVATE_QUERY`, '{"notice":"PRIVATE_BODY"}')] },
    code: "samples_empty", message: failureCopy, stage: "wait_for_api",
    reason: "no_data_responses", path: "/creator-micro/content/manage", responses: responseCount(dyHost, 1),
  },
]) {
  test(`ACC-bi-13: ${fixture.name}`, async () => {
    open().prepare("UPDATE account SET platform = ?, state = 'ok' WHERE id = ?").run("douyin", account);
    const mock = mockBrowser({ [ADAPTER_SAMPLE_REQUESTS.douyin.page]: fixture.page }, { openError: fixture.openError });
    const handlers = handlersFor(douyinFixtureSample(mock), { samplePlatform: "douyin" });
    await assert.rejects(capture(handlers), { code: fixture.code, message: fixture.message });
    assert.deepEqual(list(handlers).samples, []);
    assert.equal(getAccount(account).state, fixture.state ?? "ok");
    const { rows } = handlers["event.list"]({});
    const event = rows.find(({ payload }) => payload?.component === "samples.capture");
    assert.equal(event.payload.error_code, fixture.code);
    assert.equal(event.payload.message, fixture.message);
    assert.deepEqual(event.payload.diagnostic, {
      stage: fixture.stage, reason: fixture.reason,
      ...(fixture.path && { location: { domain: fixture.domain ?? dyHost, path: fixture.path } }),
      responses: fixture.responses ?? [],
    });
    assert.doesNotMatch(event.payload_json, /PRIVATE_|Cookie|secret|postData/);
    if (fixture.reason.startsWith("login")) {
      assert.ok(!mock.actions.some(([action]) => action === "read" || action === "scroll"));
    }
  });
}

const wxHost = "channels.weixin.qq.com";
const wxPosts = `https://${wxHost}/micro/content/cgi-bin/mmfinderassistant-bin/post/post_list`;
const emptyShipinhaoList = (errCode) => ({ errCode, data: { list: [], totalCount: 0 } });

const sampleResponseFixtures = [
  {
    platform: "bilibili",
    makeSample: (browser, settleMs = 1) => createBilibiliSample({ open: browser.open, pollMs: 1, settleMs }),
    configUrl: "https://api.bilibili.com/x/data/config",
    configBody: { code: 0, data: { theme: "light" } },
    workUrl: "https://member.bilibili.com/x/web/archives",
    workList: (code) => ({ code, data: { arc_audits: [] } }),
  },
  {
    platform: "douyin",
    makeSample: douyinFixtureSample,
    configUrl: `${dyUrl}/janus/douyin/creator/pc/work_list/config`,
    configBody: { status_code: 0, data: { theme: "light" } },
    workUrl: `${dyUrl}/janus/douyin/creator/pc/work_list`,
    workList: (status_code) => ({ status_code, aweme_list: [] }),
  },
  {
    platform: "shipinhao",
    makeSample: (browser, settleMs = 1) => createShipinhaoSample({ open: browser.open, pollMs: 1, settleMs }),
    configUrl: `https://${wxHost}/micro/content/cgi-bin/mmfinderassistant-bin/post/list/config`,
    configBody: { errCode: 0, data: { theme: "light" } },
    workUrl: wxPosts,
    workList: emptyShipinhaoList,
  },
];

for (const { platform, makeSample, configUrl, configBody, workUrl, workList } of sampleResponseFixtures) {
  for (const { name, url, body, success } of [
    { name: "configuration JSON only", url: configUrl, body: configBody },
    { name: "work response with an error code", url: workUrl, body: workList(1) },
    { name: "work response without a status code", url: workUrl, body: workList(undefined) },
    { name: "known work endpoint without a work list", url: workUrl, body: configBody },
    { name: "successful empty work list", url: workUrl, body: workList(0), success: true },
  ]) {
    test(`ACC-bi-13: ${platform} handles ${name}`, async () => {
      open().prepare("UPDATE account SET platform = ?, state = 'ok' WHERE id = ?").run(platform, account);
      const browser = mockBrowser({
        [ADAPTER_SAMPLE_REQUESTS[platform].page]: { responses: [json(url, JSON.stringify(body))] },
      });
      const handlers = handlersFor(makeSample(browser), { samplePlatform: platform });
      if (success) {
        const { sample } = await capture(handlers);
        assert.equal(sample.responseCount, 1);
        assert.deepEqual(sample.responses[0].response, body);
        assert.deepEqual(list(handlers).samples, [sample]);
      } else {
        await assert.rejects(capture(handlers), { code: "samples_empty", message: failureCopy });
        assert.deepEqual(list(handlers).samples, []);
        const { rows } = handlers["event.list"]({});
        const { payload } = rows.find(({ type }) => type === "component.failed");
        assert.equal(payload.diagnostic.reason, "no_data_responses");
        assert.deepEqual(payload.diagnostic.responses, responseCount(new URL(url).hostname, 1));
      }
      assert.equal(getAccount(account).state, "ok");
    });
  }
}

const wechatFrame = "https://open.weixin.qq.com/connect/qrconnect";

function afterQrPoll(browser, workUrl, result, body) {
  const requestId = "work-list-request";
  return {
    ...browser,
    async open(options) {
      const tab = await browser.open(options);
      let started = false;
      let timer;
      return {
        ...tab,
        onEvent(listener) {
          const unlisten = tab.onEvent((event) => {
            listener(event);
            if (started || event.method !== "Network.loadingFinished") return;
            started = true;
            const emit = (method, params = {}) => listener({ method, params: { requestId, ...params } });
            emit("Network.requestWillBeSent", { request: { url: workUrl, method: "POST" } });
            if (result === "failed") emit("Network.loadingFailed");
            if (result === "valid") {
              timer = setTimeout(() => {
                emit("Network.responseReceived", {
                  type: "XHR", response: { url: workUrl, status: 200, mimeType: "application/json" },
                });
                emit("Network.loadingFinished");
              }, 20);
            }
          });
          return () => {
            clearTimeout(timer);
            unlisten();
          };
        },
        async send(method, params) {
          if (method === "Network.getResponseBody" && params.requestId === requestId && result === "valid") {
            browser.actions.push(["read", workUrl]);
            return { body: JSON.stringify(body) };
          }
          return tab.send(method, params);
        },
      };
    },
  };
}

async function assertQrSampleLoginFailure(handlers, platform) {
  const message = platform === "bilibili" ? biliLoginCopy : loginCopy;
  await assert.rejects(capture(handlers), { code: "samples_login_required", message });
  assert.deepEqual(list(handlers).samples, []);
  assert.equal(getAccount(account).state, platform === "bilibili" ? "ok" : "expired");
  const { payload } = handlers["event.list"]({}).rows.find(({ type }) => type === "component.failed");
  const { hostname, pathname } = new URL(ADAPTER_SAMPLE_REQUESTS[platform].page);
  assert.equal(payload.error_code, "samples_login_required");
  assert.equal(payload.message, message);
  assert.equal(payload.diagnostic.reason, "login_request");
  assert.deepEqual(payload.diagnostic.location, { domain: hostname, path: pathname });
}

for (const pending of [true, false]) {
  test(`ACC-bi-13: Douyin round 3 inline QR and completed poll ${pending ? "with a hung work request" : "without a work request"}`, async () => {
    open().prepare("UPDATE account SET platform = 'douyin', state = 'ok' WHERE id = ?").run(account);
    const browser = mockBrowser({ [ADAPTER_SAMPLE_REQUESTS.douyin.page]: {
      inline: ["请使用抖音 APP 扫码登录"],
      responses: [json(`${dyUrl}/passport/web/check_qrconnect/`)],
    } });
    const workUrl = `${dyUrl}/janus/douyin/creator/pc/work_list`;
    const driver = pending ? afterQrPoll(browser, workUrl, "pending") : browser;
    const { sample } = createDouyin({ driver: { openAccount: driver.open } });
    let endedBeforeDeadline;
    const handlers = handlersFor(async (options) => {
      try {
        await sample(options);
      } finally {
        endedBeforeDeadline = !options.signal.aborted;
      }
    }, { samplePlatform: "douyin", timeoutMs: 3200 });
    await assertQrSampleLoginFailure(handlers, "douyin");
    assert.equal(endedBeforeDeadline, true);
    assert.deepEqual(browser.actions.at(-1), ["close", "sample-tab"]);
  });
}

for (const [name, result] of [
  ["valid data takes precedence over login evidence", "valid"],
  ["login evidence takes precedence over timeout", "pending"],
  ["no evidence is a timeout", "none"],
]) {
  test(`ACC-bi-13: at the total deadline ${name}`, async () => {
    open().prepare("UPDATE account SET platform = 'douyin', state = 'ok' WHERE id = ?").run(account);
    const url = result === "none" ? `${dyUrl}/api/config` : `${dyUrl}/passport/web/check_qrconnect/`;
    const browser = mockBrowser({ [ADAPTER_SAMPLE_REQUESTS.douyin.page]: { responses: [json(url)] } });
    const body = { status_code: 0, aweme_list: [] };
    const driver = afterQrPoll(browser, `${dyUrl}/janus/douyin/creator/pc/work_list`, result, body);
    const { sample } = createDouyin({ driver: { openAccount: driver.open } });
    const handlers = handlersFor(sample, { samplePlatform: "douyin", timeoutMs: 1000 });
    if (result === "valid") {
      const { sample: captured } = await capture(handlers);
      assert.equal(captured.responseCount, 1);
      assert.deepEqual(captured.responses[0].response, body);
      assert.deepEqual(list(handlers).samples, [captured]);
      assert.equal(getAccount(account).state, "ok");
      assert.ok(!handlers["event.list"]({}).rows.some(({ type }) => type === "component.failed"));
    } else if (result === "pending") {
      await assertQrSampleLoginFailure(handlers, "douyin");
    } else {
      await assert.rejects(capture(handlers), { code: "samples_timeout", message: failureCopy });
      assert.deepEqual(list(handlers).samples, []);
      assert.equal(getAccount(account).state, "ok");
      const { payload } = handlers["event.list"]({}).rows.find(({ type }) => type === "component.failed");
      assert.equal(payload.diagnostic.reason, "timeout");
    }
    assert.deepEqual(browser.actions.at(-1), ["close", "sample-tab"]);
  });
}

for (const fixture of [
  {
    platform: "bilibili",
    loginPage: "https://passport.bilibili.com/login",
    qrResponses: [json("https://passport.bilibili.com/x/passport-login/web/qrcode/generate")],
  },
  {
    platform: "douyin",
    loginPage: `${dyUrl}/creator-micro/login`,
    qrResponses: [json(`${dyUrl}/passport/web/get_qrcode/`)],
  },
  {
    platform: "shipinhao",
    loginPage: `https://${wxHost}/login.html`,
    qrResponses: [
      json(wechatFrame, "", { mimeType: "text/html", type: "Document" }),
      json("https://open.weixin.qq.com/connect/qrcode/fixture", "", { mimeType: "image/png", type: "Image" }),
    ],
  },
]) {
  const { platform, loginPage, qrResponses } = fixture;
  const { makeSample, workUrl, workList } = sampleResponseFixtures.find((entry) => entry.platform === platform);
  const loginPath = new URL(loginPage).pathname;
  const platformPage = new URL(ADAPTER_SAMPLE_REQUESTS[platform].page);
  for (const [result, name] of [
    ["pending", "login evidence with a hung work request"],
    ["failed", "login evidence with a failed work request"],
    ["valid", "login evidence with valid work data during grace"],
  ]) {
    test(`ACC-bi-13: ${platform} handles ${name}`, async () => {
      open().prepare("UPDATE account SET platform = ?, state = 'ok' WHERE id = ?").run(platform, account);
      const browser = mockBrowser({ [platformPage.href]: { responses: qrResponses } });
      const body = workList(0);
      const driver = afterQrPoll(browser, workUrl, result, body);
      const sample = makeSample(driver, 100);
      let endedBeforeDeadline;
      const handlers = handlersFor(async (options) => {
        try {
          await sample(options);
        } finally {
          endedBeforeDeadline = !options.signal.aborted;
        }
      }, { samplePlatform: platform, timeoutMs: 3200 });
      const reads = () => browser.actions.filter(([action]) => action === "read");
      if (result === "valid") {
        const { sample: captured } = await capture(handlers);
        assert.equal(captured.responseCount, 1);
        assert.deepEqual(captured.responses[0].response, body);
        assert.deepEqual(list(handlers).samples, [captured]);
        assert.equal(getAccount(account).state, "ok");
        assert.deepEqual(reads(), [["read", workUrl]]);
        assert.ok(!handlers["event.list"]({}).rows.some(({ type }) => type === "component.failed"));
      } else {
        await assertQrSampleLoginFailure(handlers, platform);
        assert.equal(endedBeforeDeadline, true);
        assert.deepEqual(reads(), []);
      }
      assert.deepEqual(browser.actions.at(-1), ["close", "sample-tab"]);
    });
  }
  for (const { name, page, code, reason, location, state } of [
    {
      name: "foreign login redirect",
      page: { redirect: "https://example.invalid/login?token=fixture" },
      code: "samples_capture_failed", reason: "unexpected_site",
      location: { domain: "example.invalid", path: "/login" }, state: "ok",
    },
    {
      name: "foreign challenge redirect",
      page: { redirect: "https://example.invalid/captcha", title: "请完成安全验证" },
      code: "samples_capture_failed", reason: "unexpected_site",
      location: { domain: "example.invalid", path: "/captcha" }, state: "ok",
    },
    {
      name: "platform login page", page: { redirect: loginPage },
      code: "samples_login_required", reason: "login_page",
      location: { domain: new URL(loginPage).hostname, path: loginPath }, state: "expired",
    },
    {
      name: "embedded QR requests only", page: { responses: qrResponses },
      code: "samples_login_required", reason: "login_request",
      location: { domain: platformPage.hostname, path: platformPage.pathname }, state: "expired",
    },
    {
      name: "valid list alongside QR requests",
      page: { responses: [...qrResponses, json(workUrl, JSON.stringify(workList(0)), { method: "POST" })] },
      state: "ok",
    },
  ]) {
    test(`ACC-bi-13: ${platform} classifies ${name}`, async () => {
      open().prepare("UPDATE account SET platform = ?, state = 'ok' WHERE id = ?").run(platform, account);
      const browser = mockBrowser({ [platformPage.href]: page });
      const handlers = handlersFor(makeSample(browser), { samplePlatform: platform });
      const read = () => browser.actions.filter(([action]) => action === "read");
      if (code) {
        const message = state === "expired" ? (platform === "bilibili" ? biliLoginCopy : loginCopy) : failureCopy;
        await assert.rejects(capture(handlers), { code, message });
        assert.deepEqual(list(handlers).samples, []);
        const { rows } = handlers["event.list"]({});
        const { payload, payload_json } = rows.find(({ type }) => type === "component.failed");
        assert.equal(payload.error_code, code);
        assert.equal(payload.message, message);
        assert.equal(payload.diagnostic.stage, "wait_for_api");
        assert.equal(payload.diagnostic.reason, reason);
        assert.deepEqual(payload.diagnostic.location, location);
        assert.deepEqual(payload.diagnostic.responses, (page.responses ?? []).map(({ url, type = "XHR" }) => ({
          domain: new URL(url).hostname, type, status: 200, count: 1,
        })));
        assert.doesNotMatch(payload_json, /token=|\?token|SECRET_BODY/);
        assert.deepEqual(read(), []);
      } else {
        const { sample } = await capture(handlers);
        assert.equal(sample.responseCount, 1);
        assert.deepEqual(sample.responses[0].response, workList(0));
        assert.deepEqual(list(handlers).samples, [sample]);
        assert.deepEqual(read(), [["read", workUrl]]);
        assert.ok(!handlers["event.list"]({}).rows.some(({ type }) => type === "component.failed"));
      }
      assert.equal(getAccount(account).state, platform === "bilibili" && state === "expired" ? "ok" : state);
      assert.ok(!getAccount(account).paused_until);
    });
  }
}

test("ACC-bi-13: shipinhao detects a visible QR frame without its network event", async () => {
  open().prepare("UPDATE account SET platform = 'shipinhao', state = 'ok' WHERE id = ?").run(account);
  const browser = mockBrowser({ [ADAPTER_SAMPLE_REQUESTS.shipinhao.page]: { frames: [{ src: wechatFrame }] } });
  const sample = createShipinhaoSample({ open: browser.open, pollMs: 1, settleMs: 1 });
  const handlers = handlersFor(sample, { samplePlatform: "shipinhao" });
  await assert.rejects(capture(handlers), { code: "samples_login_required", message: loginCopy });
  assert.deepEqual(list(handlers).samples, []);
  const { rows } = handlers["event.list"]({});
  const { payload } = rows.find(({ type }) => type === "component.failed");
  assert.equal(payload.diagnostic.reason, "login_page");
  assert.deepEqual(payload.diagnostic.responses, []);
  assert.equal(getAccount(account).state, "expired");
});

test("ACC-bi-13: shipinhao ignores hidden and foreign QR frames", async () => {
  open().prepare("UPDATE account SET platform = 'shipinhao', state = 'ok' WHERE id = ?").run(account);
  const foreign = "https://example.invalid/connect/qrconnect";
  const browser = mockBrowser({
    [ADAPTER_SAMPLE_REQUESTS.shipinhao.page]: {
      frames: [{ src: wechatFrame, visible: false }, { src: foreign }],
      responses: [json(foreign, "", { mimeType: "text/html", type: "Document" })],
    },
  });
  const sample = createShipinhaoSample({ open: browser.open, pollMs: 1, settleMs: 1 });
  const handlers = handlersFor(sample, { samplePlatform: "shipinhao" });
  await assert.rejects(capture(handlers), { code: "samples_empty", message: failureCopy });
  assert.deepEqual(list(handlers).samples, []);
  assert.equal(getAccount(account).state, "ok");
  const { rows } = handlers["event.list"]({});
  const { payload } = rows.find(({ type }) => type === "component.failed");
  assert.equal(payload.diagnostic.reason, "no_data_responses");
  assert.deepEqual(payload.diagnostic.responses, [{ domain: "example.invalid", type: "Document", status: 200, count: 1 }]);
});

test("ACC-bi-13: video channel can sample the work list after more than 30 irrelevant JSON responses", async () => {
  open().prepare("UPDATE account SET platform = 'shipinhao', state = 'ok' WHERE id = ?").run(account);
  const config = `https://${wxHost}/api/config`;
  const oversized = { bytes: SAMPLE_LIMITS.bytes + 1 };
  const body = JSON.stringify(emptyShipinhaoList(0));
  const browser = mockBrowser({
    [ADAPTER_SAMPLE_REQUESTS.shipinhao.page]: {
      responses: [
        json(config, '{"errCode":0,"data":{"theme":"light"}}', oversized),
        ...Array.from({ length: 34 }, () => json(config, '{"errCode":0}')),
        json(wxPosts, body, { method: "POST" }),
      ],
    },
  });
  const sampleFromBrowser = createShipinhaoSample({ open: browser.open, pollMs: 1, settleMs: 1 });
  let diagnostic;
  const handlers = handlersFor((options) => sampleFromBrowser({
    ...options,
    onDiagnostic: (state) => { diagnostic = state; options.onDiagnostic(state); },
  }), { samplePlatform: "shipinhao" });
  const { sample } = await capture(handlers);
  assert.deepEqual(sample.responses.map(({ request }) => request.path), [new URL(wxPosts).pathname]);
  assert.deepEqual(list(handlers).samples, [sample]);
  assert.deepEqual(browser.actions.filter(([action]) => action === "read"), [["read", wxPosts]]);
  assert.deepEqual(diagnostic.responses, responseCount(wxHost, 36));
});

test("ACC-bi-13: core projects only allowlisted diagnostic fields", async () => {
  const handlers = handlersFor(() => {
    throw Object.assign(new Error("PRIVATE_PAGE_TEXT"), {
      sampleDiagnostic: {
        stage: "open_page", reason: "navigation_failed", cookie: "PRIVATE_COOKIE",
        url: "https://user:PRIVATE_PASS@member.bilibili.com/platform/BV1aa411c7mA/%E5%AD%97?id=PRIVATE_QUERY",
        responses: [
          { domain: "member.bilibili.com", type: "XHR", status: 404, count: 2, body: "PRIVATE_BODY" },
          { domain: "member.bilibili.com", type: "PRIVATE_TYPE", status: 404, count: 1 },
          { domain: "PRIVATE_HEADER=value", type: "XHR", status: 200, count: 1 },
        ],
      },
    });
  });
  await assert.rejects(capture(handlers), { code: "samples_capture_failed", message: failureCopy });
  const { rows } = handlers["event.list"]({});
  const { payload, payload_json } = rows.find(({ type }) => type === "component.failed");
  assert.deepEqual(payload.diagnostic, {
    stage: "open_page", reason: "navigation_failed",
    location: { domain: "member.bilibili.com", path: "/platform/<x>/<x>" },
    responses: [{ domain: "member.bilibili.com", type: "XHR", status: 404, count: 2 }],
  });
  assert.doesNotMatch(payload_json, /PRIVATE_|cookie|body/i);
});

test("ACC-bi-12: only an approved send uploads, receipt failure can be retried and a concurrent discard is refused", async () => {
  const calls = [];
  let succeed;
  const handlers = handlersFor(({ onResponse }) => onResponse(request()), {
    access: () => ({ pushSample(payload) {
      calls.push(payload);
      if (calls.length === 1) return { id: "different" };
      return new Promise((resolve) => { succeed = () => resolve({ id: payload.id, expiresAt: time + 30 * DAILY_MS }); });
    } }),
  });
  const { sample } = await capture(handlers);
  const send = () => handlers["samples.send"]({ id: sample.id });
  assert.deepEqual(list(handlers).samples, [sample]);
  assert.equal(calls.length, 0);
  await assert.rejects(send(), { code: "samples_receipt_invalid" });
  assert.deepEqual(list(handlers).samples, [sample]);

  const sent = send();
  assert.throws(() => handlers["samples.delete"]({ id: sample.id }), { code: "samples_send_busy" });
  await assert.rejects(send(), { code: "samples_send_busy" });
  succeed();
  assert.equal((await sent).sentAt, time);
  assert.deepEqual(calls, [
    { id: sample.id, platform, capturedAt: time, responses: sample.responses },
    { id: sample.id, platform, capturedAt: time, responses: sample.responses },
  ]);
  assert.equal((await send()).sentAt, time);
  assert.equal(calls.length, 2);
  assert.equal(list(handlers).samples[0].responses, undefined, "only the receipt remains");
  time += DAILY_MS;
  assert.deepEqual(list(handlers).samples, [], "the acknowledgement is visible for one day");
});

test("ACC-cloud-13: the publisher reports quota messages verbatim and retains the sample for retry", async () => {
  const rejections = [
    ["samples_daily_quota", "今天的样本已经够了，明天再发"],
    ["samples_account_quota", "样本存满了，旧的满 30 天会自动清掉，到时再发"],
    ["samples_total_quota", "服务器暂时收不了样本，过几天再试"],
  ];
  const handlers = handlersFor(({ onResponse }) => onResponse(request()), {
    access: () => ({ pushSample(payload) {
      const rejection = rejections.shift();
      if (rejection) {
        const [code, message] = rejection;
        throw Object.assign(new Error(message), { code });
      }
      return { id: payload.id, expiresAt: time + 30 * DAILY_MS };
    } }),
  });
  const { sample } = await capture(handlers);
  const send = () => handlers["samples.send"]({ id: sample.id });
  for (const [code, message] of [...rejections]) {
    await assert.rejects(send(), { code, message });
    assert.deepEqual(list(handlers).samples, [sample]);
  }
  assert.equal((await send()).sentAt, time);
});

test("ACC-bi-12: HTTP and the paired owner's card callback use the same publisher handlers", async (t) => {
  const upload = [];
  const handlers = handlersFor(({ onResponse }) => onResponse(request()), {
    access: () => ({ pushSample(payload) {
      upload.push(payload);
      return { id: payload.id, expiresAt: time + 30 * DAILY_MS };
    } }),
  });
  const local = createServer(createDispatcher({ handlers }));
  const origin = await listen(local);
  t.after(() => closeServer(local));
  const respond = async (path, method, body) => {
    const res = await fetch(origin + path, { method, body: JSON.stringify(body) });
    assert.equal(res.status, 200);
    return res.json();
  };
  const { sample } = await respond("/api/samples/capture", "POST", { account });
  assert.deepEqual((await respond("/api/samples")).samples, [sample]);
  assert.equal((await respond(`/api/samples/${sample.id}`, "DELETE")).deleted, true);

  const click = (cmd, args, operator = "owner") => executeAction({
    action: cardCallbackValue(cmd, args, { now: time, ttlMs: DAILY_MS }),
    binding: { external_user_id: "owner" }, operator, handlers, now: time,
  });
  assert.equal((await click("samples.capture", { account }, "stranger")).code, "operator");
  const captured = await click("samples.capture", { account });
  assert.equal(captured.ok, true);
  const id = captured.result.sample.id;
  assert.equal((await click("samples.list", {})).result.samples[0].id, id);
  assert.equal(upload.length, 0);
  assert.equal((await click("samples.send", { id })).result.id, id);
  assert.equal(upload.length, 1);
  const discarded = (await click("samples.capture", { account })).result.sample.id;
  assert.equal((await click("samples.delete", { id: discarded })).result.deleted, true);
});

test("ACC-bi-12: publisher cloud transport uses the refresh credential and the merged upload API", { skip: posixKeyFile }, async (t) => {
  const google = await fakeGoogle();
  t.after(() => closeServer(google.server));
  const listener = createServer();
  const origin = await listen(listener);
  t.after(() => closeServer(listener));
  const signingKeyFile = join(root, "test-key.pem");
  writeFileSync(signingKeyFile, generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  const cloud = createCloudServer({ origin, dataDir: root, google: google.config, signingKeyFile });
  t.after(() => cloud.emit("close"));
  const requests = [];
  listener.on("request", (req, res) => {
    requests.push(req.url);
    cloud.emit("request", req, res);
  });
  const controls = openControlStore(join(root, "control.db"));
  t.after(() => controls.close());
  const { user } = controls.signIn({ provider: "google", subject: "fixture-owner", email: "owner@example.test" });
  const refreshToken = randomBytes(32).toString("base64url");
  controls.addMachine(user.id, { name: "fixture-publisher", role: "executor", refreshTokenHash: tokenHash(refreshToken) });
  const credential = await callCloud(origin, "device.refresh", {}, { Authorization: `Bearer ${refreshToken}` });
  const credentialsDir = paths().credentials;
  const saveCredential = (origin) => {
    writeFileSync(join(credentialsDir, "hifabu-machine.json"), JSON.stringify({ ...credential, refreshToken, origin }), { mode: 0o600 });
    return createCloudHandlers({ credentialsDir, offline: true, publisherInbox: true, log() {} }).publisherStatsAccess;
  };
  const handlers = handlersFor(({ onResponse }) => onResponse(request()), { access: saveCredential(origin) });
  const { sample } = await capture(handlers);
  assert.deepEqual(requests, ["/api/devices/refresh"]);
  const wrongOrigin = handlersFor(() => {}, { access: saveCredential("https://example.test") });
  await assert.rejects(wrongOrigin["samples.send"]({ id: sample.id }), { code: "samples_destination_invalid" });
  const validOrigin = handlersFor(() => {}, { access: saveCredential(origin) });
  const receipt = await validOrigin["samples.send"]({ id: sample.id });
  assert(receipt.expiresAt > time);
  assert.deepEqual(requests, ["/api/devices/refresh", "/api/samples/push"]);
});

const doneCopy = "这个平台的样本已经够了，不用再取。";
const releaseHandlers = (sample, { access, offline } = {}) => createCoreHandlers({
  offline,
  collectClock: { now: () => time },
  samples: { access },
  adapters: ["bilibili", "douyin", "shipinhao"].map((platform) => ({ platform, adapter: { sample } })),
});
const setPlatform = (value) => open().prepare("UPDATE account SET platform = ?, state = 'ok' WHERE id = ?").run(value, account);

test("ACC-sample-done-01: the release asks only for video channel samples", async () => {
  let runs = 0;
  const handlers = releaseHandlers(({ onResponse }) => {
    runs++;
    onResponse(request({ play: 1 }, wxPosts));
  });
  assert.deepEqual(list(handlers).platforms.map(({ platform }) => platform), ["shipinhao"]);
  assert.deepEqual(list(handlers).done, ["bilibili", "douyin"]);
  setPlatform("shipinhao");
  assert.equal((await capture(handlers)).sample.platform, "shipinhao");
  assert.equal(runs, 1);
});

for (const platform of ["bilibili", "douyin"]) {
  test(`ACC-sample-done-01: capturing ${platform} only says enough, without a browser or a budget entry`, async () => {
    setPlatform(platform);
    const sample = () => assert.fail("样本够了的平台不能打开浏览器");
    const rejected = async (options) => {
      const before = getAccount(account);
      await assert.rejects(capture(releaseHandlers(sample, options)), { code: "samples_enough", message: doneCopy });
      assert.deepEqual(getAccount(account), before);
    };
    await rejected();
    await rejected({ offline: true });
    open().prepare("UPDATE account SET state = 'expired' WHERE id = ?").run(account);
    await rejected();
    pauseAccount(account, { until: time + 1_000, reason: "暂停", source: "fixture" });
    await rejected();
    assert.equal(open().prepare("SELECT COUNT(*) AS n FROM collect_budget").get().n, 0);
  });

  test(`ACC-sample-done-01: an unsent ${platform} sample can still be seen, sent and deleted`, async () => {
    setPlatform(platform);
    const host = platform === "bilibili" ? "api.bilibili.com" : dyHost;
    const earlier = handlersFor(({ onResponse }) => onResponse(request({ play: 1 }, `https://${host}/x/stats`)),
      { samplePlatform: platform });
    const { sample: first } = await capture(earlier);
    time++;
    const { sample: second } = await capture(earlier);
    close();

    const uploads = [];
    const handlers = releaseHandlers(() => assert.fail("不应取样"), { access: () => ({ pushSample(payload) {
      uploads.push(payload);
      return { id: payload.id, expiresAt: time + 30 * DAILY_MS };
    } }) });
    assert.deepEqual(list(handlers).samples, [second, first]);
    assert.equal((await handlers["samples.send"]({ id: first.id })).id, first.id);
    assert.deepEqual(uploads, [{ id: first.id, platform, capturedAt: first.capturedAt, responses: first.responses }]);
    assert.deepEqual(handlers["samples.delete"]({ id: second.id }), { id: second.id, deleted: true });
    assert.deepEqual(list(handlers).samples.map(({ id }) => id), [first.id]);
  });
}
