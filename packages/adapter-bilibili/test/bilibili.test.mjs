// B站适配器测试：不碰真网络、不碰真 biliup —— 用一个假的 biliup 脚本 + 一个假的 archives 接口。
//
// 这里验的是**契约**，不是平台：适配器只返回结果或抛 AdapterError，绝不自己写 publish 状态、
// 快照、事件。落库是 core 的事（packages/core/src/publish-flow.mjs），所以断言的是「什么都没写」。
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:https";
import net from "node:net";
import tls from "node:tls";
import { once } from "node:events";
import childProcess, { execFile } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import { mockChromeVersion } from "./fixtures/chrome-version.mjs";

mockChromeVersion();
import { attachVersion } from "../../core/test/fixtures/attach-version.mjs";

const posixOnly = process.platform === "win32" && "requires the POSIX shebang biliup fixture";

process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-bili-"));

const core = await import("../../core/src/index.mjs");
const { createCoreHandlers } = await import("../../core/src/handlers.mjs");
const { AdapterError, describeError } = await import("../../core/src/errors.mjs");
const { applyPublishError, publishSubmissionLedger } = await import("../../core/src/publish-flow.mjs");
const { readSystemProxy } = await import("../../core/src/system-proxy.mjs");
const { buildHandlers, checkAccount, setLoginRecording } = await import("../../core/src/adapters.mjs");
const { validateAdapter } = await import("../../core/src/contract.mjs");
const { collectBudgetDay, showWork } = await import("../../core/src/store.mjs");
const { BACKOFF_MS, MAX_ATTEMPTS, createRunner, queueCollect, queueListNow, queuePublish } = await import("../../core/src/runner.mjs");
const { CHECK_INTERVAL_MS, sweepAccountChecks } = await import("../../core/src/scheduler.mjs");
const adapter = (await import("../src/index.mjs")).default;

const db = () => core.open();
const validated = validateAdapter(adapter);
const accountState = (accountId) => db().prepare("SELECT state FROM account WHERE id=?").get(accountId).state;
const expiredEvents = () => db().prepare("SELECT payload_json FROM event WHERE type='account.expired'").all()
  .map(({ payload_json }) => JSON.parse(payload_json));
const callLog = join(process.env.HIFABU_HOME, "biliup-calls.log");
const acceptedLog = join(process.env.HIFABU_HOME, "biliup-accepted.log");
const envLog = join(process.env.HIFABU_HOME, "biliup-env.log");
const calls = () => readFileSync(callLog, "utf8").trim().split("\n").filter(Boolean);
const refreshUrl = "https://passport.bilibili.com/x/passport-login/oauth2/refresh_token";
// 声明了 list 的平台 core 不再调单条 collect；它仍是账号作品表没就绪时的退路，这些用例按那条路测。
const singleCollect = { ...adapter, capabilities: { ...adapter.capabilities, list: "none" } };
// Test-only TLS identity for the loopback Bilibili target.
const fakeTargetTls = {
  key: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgWiLhesx7zvkn+4mv
TQZQBoCBJf2B0FX+kubCXtqtx92hRANCAASR9m/XidjdYa3YCBxRu1KlMsf8Agcm
vEvzWDYvVF0sGEuqf31C/xeyX4XPqZDKv2ccwOXT7BKS5qJnPdI8wVEO
-----END PRIVATE KEY-----`,
  cert: `-----BEGIN CERTIFICATE-----
MIIBVjCB/qADAgECAgEBMAoGCCqGSM49BAMCMA8xDTALBgNVBAMMBGZha2UwHhcN
MjAwMTAxMDAwMDAwWhcNNDkxMjMxMjM1OTU5WjAPMQ0wCwYDVQQDDARmYWtlMFkw
EwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEkfZv14nY3WGt2AgcUbtSpTLH/AIHJrxL
81g2L1RdLBhLqn99Qv8Xsl+Fz6mQyr9nHMDl0+wSkuaiZz3SPMFRDqNLMEkwRwYD
VR0RBEAwPoIVcGFzc3BvcnQuYmlsaWJpbGkuY29tghNtZW1iZXIuYmlsaWJpbGku
Y29tghBhcGkuYmlsaWJpbGkuY29tMAoGCCqGSM49BAMCA0cAMEQCICoG/b8rJLDt
mba16SaPudlYTTJO+AX0AeGz399p6rBRAiAaZaqiRbsYFS/obH9VdG+SRu/Heft1
bZ/0kpn6MwYREA==
-----END CERTIFICATE-----`,
};

let seq = 0;

/** 一个只会照剧本说话的 biliup：STYLE 决定是成功、登录失效还是拿不到 BV 号。 */
function fakeBiliup() {
  const dir = mkdtempSync(join(tmpdir(), "vk-biliup-"));
  const bin = join(dir, "biliup");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
const mode = process.env.STYLE || "ok";
const command = args[2];
appendFileSync(${JSON.stringify(callLog)}, command + "\\n");
if (process.env.TEST_BILIUP_ENV) {
  const proxy = Object.fromEntries(Object.entries(process.env).filter(([name]) => /(?:^|_)proxy$/i.test(name)));
  appendFileSync(${JSON.stringify(envLog)}, JSON.stringify({ command, proxy, marker: process.env.TEST_BILIUP_ENV }) + "\\n");
}
const reject = (message) => { console.error("Error: " + message); process.exit(1); };
if (command === "renew") {
  if (mode === "auth") {
    console.log("更新cookie");
    reject(JSON.stringify({ code: -400, message: "PRIVATE_TOKEN /private/cookies.json" }));
  }
  if (mode === "offline" || mode === "eof") {
    reject("error sending request for url (${refreshUrl})" +
      (mode === "eof" ? "\\n\\nCaused by:\\n    unexpected eof while tunneling" : ""));
  }
  if (mode === "renew401") reject("HTTP status client error (401 Unauthorized): not JSON");
  process.exit(0);
}
if (command === "list") {
  if (mode === "list-failed") reject("PRIVATE_TOKEN /private/cookies.json");
  console.log("BV1xx411c7mD  固定标题");
  process.exit(0);
}
if (mode === "cover" && args.includes("--cover")) reject("cover_up error");
if (mode === "stalled") { setInterval(() => {}, 1000); }
else {
  if (mode === "progress") console.error("上传中 12%\\r上传中 12%\\r上传中 40%\\nUpload completed: clip.mp4");
  if (mode === "lease") console.error("Upload completed: clip.mp4");
  if (mode === "submit" || mode === "disconnect") {
    if (mode === "disconnect") appendFileSync(${JSON.stringify(acceptedLog)}, "accepted\\n");
    reject("error sending request for url (https://member.bilibili.com/x/vu/app/add)\\n\\nCaused by:\\n    unexpected eof while tunneling");
  }
  if (mode === "upload400") reject(JSON.stringify({ code: -400, message: "PRIVATE_TOKEN" }));
  if (mode === "upload101") reject('ResponseData { code: -101, message: "PRIVATE_TOKEN" }');
  if (["nobv", "list-failed", "lease"].includes(mode)) {
    console.log("上传完成");
    process.exit(0);
  }
  const receipt = (bvid) => '2026-12-25 12:34:56  INFO biliup::uploader::bilibili: ResponseData { code: 0, data: Some(Object {"aid": Number(123), "bvid": String("' + bvid + '")}), message: "0", ttl: Some(1) }';
  if (mode === "colored" || mode === "conflicting") {
    const esc = String.fromCharCode(27);
    console.log(esc + '[2m2026-12-25 12:34:55' + esc + '[0m ' + esc + '[33m WARN' + esc + '[0m ' + esc + '[2mbiliup::uploader::bilibili' + esc + '[0m' + esc + '[2m:' + esc + '[0m 客户端接口已失效, 将使用APP接口');
    const colored = (line) => line.replace(" INFO ", " " + esc + "[32m INFO" + esc + "[0m ")
      .replace("biliup::uploader::bilibili:", esc + "[2mbiliup::uploader::bilibili" + esc + "[0m" + esc + "[2m:" + esc + "[0m");
    console.log(colored(receipt("BV1yy411c7mF")));
    console.log(colored(receipt(mode === "conflicting" ? "BV1xx411c7mD" : "BV1yy411c7mF")));
    console.log(colored('2026-12-25 12:34:56  INFO biliup::uploader::bilibili: APP接口投稿成功'));
  } else {
    console.log(receipt("BV1yy411c7mF"));
    console.log("2026-12-25 12:34:56  INFO biliup::uploader::bilibili: APP接口投稿成功");
  }
}
`,
  );
  chmodSync(bin, 0o755);
  process.env.HIFABU_BILIUP_BIN = bin;
  return bin;
}

function seed({ state = "queued", credential = true, scheduledAt = null, title = null, aiGenerated } = {}) {
  const n = ++seq;
  const credPath = `${process.env.HIFABU_HOME}/cookies-${n}.json`;
  if (credential) {
    writeFileSync(credPath, JSON.stringify({
      cookie_info: { cookies: [{ name: "SESSDATA", value: "PRIVATE_COOKIE" }, { name: "bili_jct", value: "y" }] },
      sso: [],
      token_info: { access_token: "PRIVATE_TOKEN", refresh_token: "PRIVATE_REFRESH", expires_in: 0, mid: 0 },
    }));
  }
  const asset = `${process.env.HIFABU_HOME}/cut-${n}.mp4`;
  writeFileSync(asset, "fake video");
  db().prepare("INSERT INTO work (id, title, asset_path, meta_json, created_at) VALUES (?,?,?,?,?)").run(
    `w${n}`,
    `第 ${n} 期`,
    asset,
    JSON.stringify({ title: title ?? `测试标题 ${n}`, description: "描述", tags: ["AI", "效率"], ai_generated: aiGenerated }),
    Date.now(),
  );
  db().prepare("INSERT INTO account (id, platform, handle, credential_ref, created_at) VALUES (?,?,?,?,?)").run(`a${n}`, "bilibili", `@bili${n}`, credential ? credPath : null, Date.now());
  db()
    .prepare("INSERT INTO publish (id, work_id, account_id, state, scheduled_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
    .run(`p${n}`, `w${n}`, `a${n}`, state, scheduledAt, Date.now(), Date.now());
  attachVersion(db(), `p${n}`);
  return { publishId: `p${n}`, accountId: `a${n}`, credPath };
}

before(() => {
  core.migrate();
  setLoginRecording(false);
  fakeBiliup();
});

beforeEach(() => {
  db().exec("DELETE FROM collect_budget; DELETE FROM post_snapshot; DELETE FROM post; DELETE FROM snapshot; DELETE FROM followup; DELETE FROM publish; DELETE FROM work; DELETE FROM account; DELETE FROM run; DELETE FROM event;");
  process.env.STYLE = "ok";
  writeFileSync(callLog, "");
  writeFileSync(acceptedLog, "");
  writeFileSync(envLog, "");
});

function changeEnv(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  const set = (entries) => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  t.after(() => set(previous));
  set(values);
}

const domesticRoute = (options = {}) => core.resolveDomesticRoute({ env: {}, salt: "0123456789abcdef", ...options });

test("ACC-net-route-01/03 假 biliup 的继承环境、固定快照和封面回退", { skip: posixOnly }, async (t) => {
  const env = {
    HTTPS_PROXY: "http://upper.test:8080",
    hTtP_pRoXy: "http://mixed.test:8081",
    all_proxy: "http://all.test:8082",
    nO_pRoXy: "local.test",
    NODE_USE_ENV_PROXY: "1",
    TEST_BILIUP_ENV: "same-snapshot",
    HIFABU_NETWORK_MODE: "auto",
  };
  changeEnv(t, env);
  writeFileSync(core.paths().configFile, JSON.stringify({ network: { mode: "auto" } }));
  t.after(() => unlinkSync(core.paths().configFile));
  const logged = () => readFileSync(envLog, "utf8").trim().split("\n").map(JSON.parse);

  const legacy = seed();
  await adapter.publish(legacy);
  db().prepare("UPDATE publish SET external_id='BV1yy411c7mF' WHERE id=?").run(legacy.publishId);
  const legacyFetch = t.mock.method(globalThis, "fetch", async () => Response.json({
    code: 0, data: { arc_audits: [{ Archive: { bvid: "BV1yy411c7mF" }, stat: { view: 3 } }] },
  }));
  assert.equal((await adapter.collect(legacy)).metrics.play, 3);
  assert.equal(legacyFetch.mock.callCount(), 1);
  const [url, options] = legacyFetch.mock.calls[0].arguments;
  assert.equal(url, "https://member.bilibili.com/x/web/archives?status=is_pubing,pubed,not_pubed&pn=1&ps=50");
  assert.deepEqual(Object.keys(options), ["headers", "signal"]);
  assert.equal(options.headers.Cookie, "SESSDATA=PRIVATE_COOKIE; bili_jct=y");
  for (const { proxy } of logged()) {
    for (const key of ["HTTPS_PROXY", "hTtP_pRoXy", "all_proxy", "nO_pRoXy", "NODE_USE_ENV_PROXY"]) {
      assert.equal(proxy[key], env[key]);
    }
  }
  assert.deepEqual(logged().map(({ command }) => command), ["renew", "upload"]);
  writeFileSync(envLog, "");

  const route = core.resolveDomesticRoute({ env, salt: core.loadRouteSalt() });
  const routed = seed();
  const cover = join(process.env.HIFABU_HOME, "route-cover.png");
  writeFileSync(cover, "fake cover");
  process.env.STYLE = "cover";
  const result = await adapter.publish({
    ...routed, route, covers: { "4:3": cover },
    onStep(step) {
      const record = publishSubmissionLedger("bilibili").read(routed.publishId);
      if (step === "续期 B 站登录") {
        assert.equal(record, null);
        process.env.TEST_BILIUP_ENV = "changed-after-snapshot";
      }
      if (step === "等待视频上传完成") {
        assert.ok(record.at > 0);
        assert.equal(record.routeFingerprint, route.fingerprint);
      }
    },
  });
  assert.match(result.notes[0], /上传封面失败/);
  assert.deepEqual(logged(), ["renew", "upload", "upload"].map((command) => ({
    command, proxy: { NO_PROXY: "*", no_proxy: "*" }, marker: env.TEST_BILIUP_ENV,
  })));
  assert.equal(process.env.HTTPS_PROXY, env.HTTPS_PROXY);
  assert.equal(process.env.nO_pRoXy, env.nO_pRoXy);
  await adapter.check({ accountId: routed.accountId, route });
  assert.deepEqual(logged().at(-1), { command: "renew", proxy: { NO_PROXY: "*", no_proxy: "*" }, marker: "changed-after-snapshot" });

  process.env.STYLE = "submit";
  await assert.rejects(adapter.publish({ ...seed(), route, covers: { "4:3": cover } }), { code: "result_unconfirmed" });
  assert.deepEqual(calls(), ["renew", "upload", "renew", "upload", "upload", "renew", "renew", "upload"]);
});

test("ACC-net-route-11 B 站队列使用本机盐，盐缺失时已提交和新稿均不再启动投稿", { skip: posixOnly }, async () => {
  const resolveSubmissionRoute = ({ salt }) => core.resolveDomesticRoute({ env: {}, salt });
  const handlers = buildHandlers([validated], { resolveSubmissionRoute });
  const runner = createRunner({ handlers });
  const old = seed();
  process.env.STYLE = "disconnect";
  queuePublish({ id: old.publishId, accountId: old.accountId });
  await runner.tick();
  const ledger = publishSubmissionLedger("bilibili");
  const submission = ledger.read(old.publishId);
  assert.ok(submission, JSON.stringify(db().prepare("SELECT state, error_code, error_message FROM publish WHERE id=?").get(old.publishId)));
  assert.equal(submission.routeFingerprint, resolveSubmissionRoute({ salt: core.loadRouteSalt() }).fingerprint);
  unlinkSync(join(core.paths().state, "route-salt"));

  // Model the durable state after the CLI already tried to submit but the result was never saved.
  db().prepare("UPDATE publish SET state='auto_running' WHERE id=?").run(old.publishId);
  db().prepare("UPDATE run SET state='running', lease_until=0, attempts=1 WHERE target_id=?").run(old.publishId);
  const fresh = seed();
  queuePublish({ id: fresh.publishId, accountId: fresh.accountId });
  await runner.tick();

  assert.deepEqual(calls(), ["renew", "upload"]);
  assert.equal(db().prepare("SELECT attempts FROM run WHERE target_id=?").get(old.publishId).attempts, 1);
  assert.equal(db().prepare("SELECT error_code FROM publish WHERE id=?").get(old.publishId).error_code, "result_unconfirmed");
  assert.equal(db().prepare("SELECT error_code FROM publish WHERE id=?").get(fresh.publishId).error_code, "route_unknown");
  assert.equal(ledger.read(fresh.publishId), null);
});

test("ACC-net-route-11 B 站记录冲突或写入失败时不启动投稿", { skip: posixOnly }, async () => {
  const ledger = publishSubmissionLedger("bilibili");
  const route = domesticRoute({ env: {} });
  const old = seed();
  assert.ok(ledger.recordPublishClick(old.publishId, 42));
  await assert.rejects(adapter.publish({ ...old, route: {} }), { code: "result_unconfirmed" });
  assert.equal(ledger.read(old.publishId).at, 42);

  const missing = seed();
  await assert.rejects(adapter.publish({ ...missing, route: { kind: "direct" } }), { code: "route_unknown" });
  assert.equal(ledger.read(missing.publishId), null);
  assert.deepEqual(calls(), []);

  const competing = seed();
  await assert.rejects(adapter.publish({
    ...competing, route,
    onStep(step) {
      if (step === "续期 B 站登录") assert.ok(ledger.recordPublishClick(competing.publishId, 43));
    },
  }), { code: "result_unconfirmed" });
  assert.equal(ledger.read(competing.publishId).at, 43);

  const broken = seed();
  db().exec(`CREATE TEMP TRIGGER failed_submission BEFORE INSERT ON meta
    WHEN NEW.key GLOB 'publish.submission.bilibili.*' BEGIN SELECT RAISE(ABORT, 'ledger unavailable'); END`);
  try {
    await assert.rejects(adapter.publish({ ...broken, route }), (error) => {
      assert.equal(error.code, "flaky_ui");
      assert.match(error.message, /投稿记录无法写入/);
      assert.equal(error.cause, undefined);
      return true;
    });
  } finally {
    db().exec("DROP TRIGGER failed_submission");
  }
  assert.equal(ledger.read(broken.publishId), null);
  assert.deepEqual(calls(), ["renew", "renew"]);
});

test("ACC-net-route-02 线路不可用时停止，已有提交记录优先转结果待确认", async (t) => {
  const target = seed();
  // Give ready() a valid executable path on Windows as well as POSIX. Nothing may start it.
  changeEnv(t, {
    HIFABU_BILIUP_BIN: process.execPath,
    HIFABU_DOMESTIC_PROXY: "system",
    HTTPS_PROXY: "http://private-proxy.test:8080",
  });
  const route = domesticRoute({ env: process.env });
  const noSpawn = t.mock.method(childProcess, "execFile", () => assert.fail("线路不可用时不应启动 biliup"));
  syncBuiltinESMExports();
  t.after(() => {
    noSpawn.mock.restore();
    syncBuiltinESMExports();
  });
  const noFetch = t.mock.method(globalThis, "fetch", () => assert.fail("线路不可用时不应请求"));
  const noConnect = t.mock.method(net, "connect", () => assert.fail("线路不可用时不应连接"));
  const ledger = publishSubmissionLedger("bilibili");
  const reason = (err) => {
    assert.equal(err.code, "route_unknown");
    assert.match(err.message, /HIFABU_DOMESTIC_PROXY=system/);
    assert.doesNotMatch(JSON.stringify(err), /private-proxy/);
    assert.equal(err.cause, undefined);
    return true;
  };
  for (const code of ["route_unknown", "route_conflict"]) assert.equal(describeError(code).retryable, false);
  await assert.rejects(adapter.publish({ ...target, route }), reason);
  assert.equal(ledger.hasPublishClick(target.publishId), false);
  const routed = validateAdapter({
    ...adapter,
    check: (context) => adapter.check({ ...context, route }),
    publish: (context) => adapter.publish({ ...context, route }),
  });
  await assert.rejects(checkAccount([routed], target.accountId), reason);
  assert.equal(accountState(target.accountId), "ok");
  assert.deepEqual(expiredEvents(), []);
  const runner = createRunner({ handlers: buildHandlers([routed]) });
  const blocked = seed();
  const blockedRun = queuePublish({ id: blocked.publishId, accountId: blocked.accountId });
  assert.equal(await runner.tick(), 1);
  assert.equal(await runner.tick(), 0);
  assert.equal(db().prepare("SELECT error_code FROM publish WHERE id=?").get(blocked.publishId).error_code, "route_unknown");
  assert.equal(db().prepare("SELECT state FROM run WHERE id=?").get(blockedRun).state, "done");
  assert.equal(db().prepare("SELECT state FROM publish WHERE id=?").get(blocked.publishId).state, "failed");
  assert.equal(ledger.hasPublishClick(blocked.publishId), false);
  assert.equal(accountState(blocked.accountId), "ok");
  assert.equal(ledger.recordPublishClick(target.publishId, Date.now()), true);
  await assert.rejects(adapter.publish({ ...target, route }), { code: "result_unconfirmed" });
  const runId = queuePublish({ id: target.publishId, accountId: target.accountId });
  assert.equal(await runner.tick(), 1);
  assert.equal(db().prepare("SELECT state FROM publish WHERE id=?").get(target.publishId).state, "notify_pending");
  assert.equal(db().prepare("SELECT state FROM run WHERE id=?").get(runId).state, "done");
  assert.equal(noFetch.mock.callCount(), 0);
  assert.equal(noConnect.mock.callCount(), 0);
  assert.equal(noSpawn.mock.callCount(), 0);
  assert.deepEqual(calls(), []);
});

test("两个线路错误只结束尚未提交的稿件，每条稿只发一次失败事件", () => {
  for (const code of ["route_unknown", "route_conflict"]) {
    for (const state of ["queued", "auto_running", "draft_running"]) {
      const { publishId, accountId } = seed({ state });
      const error = new AdapterError(code, "线路设置需要检查");
      assert.equal(applyPublishError(publishId, error).retryable, false);
      applyPublishError(publishId, error); // 迟到的同一错误不能再次改状态或发事件。
      const publish = db().prepare("SELECT state, error_code, error_message FROM publish WHERE id=?").get(publishId);
      assert.deepEqual({ ...publish }, { state: "failed", error_code: code, error_message: error.message });
      assert.equal(accountState(accountId), "ok");
      const events = db().prepare("SELECT payload_json FROM event WHERE type='publish.failed' AND publish_id=?").all(publishId);
      assert.deepEqual(events.map(({ payload_json }) => JSON.parse(payload_json).reason), [code]);
    }
  }
});

test("已有提交记录或线路错误报告请求已发出时，结果待确认且普通重试不再投稿", async () => {
  const ledger = publishSubmissionLedger("bilibili");
  const handlers = { ...buildHandlers([validated]), ...createCoreHandlers({ adapters: [validated] }) };
  const runner = createRunner({ handlers });
  for (const code of ["route_unknown", "route_conflict"]) {
    for (const recorded of [true, false]) {
      const { publishId, accountId } = seed({ state: "auto_running" });
      if (recorded) assert.equal(ledger.recordPublishClick(publishId, Date.now()), true);
      const error = Object.assign(new AdapterError(code), { requestSent: !recorded });
      assert.equal(applyPublishError(publishId, error).code, "result_unconfirmed");
      const publish = db().prepare("SELECT state, error_code FROM publish WHERE id=?").get(publishId);
      assert.deepEqual({ ...publish }, { state: "notify_pending", error_code: "result_unconfirmed" });
      assert.equal(ledger.hasPublishClick(publishId), recorded);
      assert.equal(accountState(accountId), "ok");
      assert.equal(db().prepare("SELECT count(*) n FROM event WHERE type='publish.failed' AND publish_id=?").get(publishId).n, 0);
      assert.equal((await handlers["publish.retry"]({ publishId })).requiresConfirmation, true);
      assert.equal(await runner.tick(), 0);
      assert.equal(ledger.hasPublishClick(publishId), recorded);
    }
  }
  assert.deepEqual(calls(), []);
});

test("已有提交记录的失败稿先进入待确认，核对后才允许明确重发一次", async () => {
  const ledger = publishSubmissionLedger("bilibili");
  const handlers = { ...buildHandlers([validated]), ...createCoreHandlers({ adapters: [validated] }) };
  const retry = handlers["publish.retry"];
  const runner = createRunner({ handlers });
  for (const again of [false, true]) {
    const { publishId } = seed({ state: "failed" });
    assert.equal(ledger.recordPublishClick(publishId, Date.now()), true);
    assert.equal((await retry({ publishId, again })).requiresConfirmation, true);
    const row = db().prepare("SELECT state, error_code FROM publish WHERE id=?").get(publishId);
    assert.deepEqual({ ...row }, { state: "notify_pending", error_code: "result_unconfirmed" });
    assert.equal(ledger.hasPublishClick(publishId), true);
    assert.equal(await runner.tick(), 0);
    assert.equal((await retry({ publishId, again: true })).state, "queued");
    assert.equal((await retry({ publishId, again: true })).already, true);
    assert.equal(ledger.hasPublishClick(publishId), false);
    assert.equal(db().prepare("SELECT count(*) n FROM run WHERE kind='publish' AND target_id=? AND state='queued'").get(publishId).n, 1);
    db().prepare("DELETE FROM run WHERE target_id=?").run(publishId);
  }
  const fresh = seed({ state: "failed" });
  assert.equal((await retry({ publishId: fresh.publishId })).state, "queued");
  for (const state of ["blocked", "expired", "notify_pending"]) {
    const { publishId } = seed({ state });
    assert.equal(ledger.recordPublishClick(publishId, Date.now()), true);
    assert.throws(() => retry({ publishId }), { code: "result_unconfirmed" });
    assert.equal(ledger.hasPublishClick(publishId), true);
    assert.equal(db().prepare("SELECT state FROM publish WHERE id=?").get(publishId).state, state);
  }
  assert.deepEqual(calls(), []);
});

test("迟到的线路错误保留原稿状态和错误信息，旧错误码仍按原规则处理", () => {
  for (const code of ["route_unknown", "route_conflict"]) {
    for (const state of ["draft_pending", "published", "published_limited", "notify_pending"]) {
      const { publishId } = seed({ state });
      const previous = state === "notify_pending" ? "result_unconfirmed" : "unknown";
      db().prepare("UPDATE publish SET error_code=?, error_message=? WHERE id=?").run(previous, "原有提示", publishId);
      applyPublishError(publishId, new AdapterError(code));
      const publish = db().prepare("SELECT state, error_code, error_message FROM publish WHERE id=?").get(publishId);
      assert.deepEqual({ ...publish }, { state, error_code: previous, error_message: "原有提示" });
      assert.equal(db().prepare("SELECT count(*) n FROM event WHERE publish_id=?").get(publishId).n, 0);
    }
  }
  for (const [code, state, retryable] of [["flaky_ui", "auto_running", true], ["platform_reject", "notify_pending", false], ["timeout", "failed", false]]) {
    const { publishId } = seed({ state: "auto_running" });
    assert.equal(applyPublishError(publishId, new AdapterError(code)).retryable, retryable);
    const publish = db().prepare("SELECT state, error_code FROM publish WHERE id=?").get(publishId);
    assert.deepEqual({ ...publish }, { state, error_code: code });
  }
});

test("ACC-net-route-02 登录换令牌、采集、列表和粉丝数直达本机假目标", async (t) => {
  const { accountId, publishId, credPath } = seed();
  const bvid = "BV1yy411c7mF";
  db().prepare("UPDATE publish SET state='published', external_id=? WHERE id=?").run(bvid, publishId);
  const credentials = JSON.parse(readFileSync(credPath, "utf8"));
  credentials.cookie_info.cookies.push({ name: "DedeUserID", value: "42" });
  writeFileSync(credPath, JSON.stringify(credentials));
  const requests = [];
  const target = createServer(fakeTargetTls, async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, `https://${req.headers.host}`);
    requests.push({ url, method: req.method, cookie: req.headers.cookie, body });
    const data = {
      auth_code: { auth_code: "fake-tv-code" },
      confirm: {},
      poll: credentials,
      archives: { arc_audits: [{ Archive: { bvid }, stat: { view: 21 } }] },
      stat: { mid: 42, follower: 7 },
    }[url.pathname.split("/").at(-1)];
    res.end(JSON.stringify({ code: data === undefined ? -1 : 0, data }));
  });
  let proxyConnections = 0;
  const proxy = net.createServer((socket) => {
    proxyConnections++;
    socket.destroy();
  });
  for (const server of [target, proxy]) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise((resolve) => server.close(resolve)));
  }
  const proxyPort = proxy.address().port;
  changeEnv(t, { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`, NO_PROXY: "", no_proxy: "" });
  const system = await readSystemProxy({
    platform: "darwin", env: {},
    run: async () => `<dictionary> {
      HTTPSEnable : 1
      HTTPSProxy : 127.0.0.1
      HTTPSPort : ${proxyPort}
    }`,
  });
  assert.equal(system.status, "configured");
  const route = domesticRoute({ env: process.env, system });

  // Retain the original HTTPS host and certificate checks, mapping only the test dial to loopback.
  const connect = net.connect;
  const hosts = ["passport.bilibili.com", "member.bilibili.com", "api.bilibili.com"];
  t.mock.method(net, "connect", (options) => {
    if (hosts.includes(options.host)) return connect({ host: "127.0.0.1", port: target.address().port });
    assert.deepEqual([options.host, options.port], ["127.0.0.1", proxyPort]);
    return connect(options);
  });
  const tlsConnect = tls.connect;
  let ca = fakeTargetTls.cert;
  t.mock.method(tls, "connect", (options) => tlsConnect({ ...options, ca }));
  const noFetch = t.mock.method(globalThis, "fetch", () => assert.fail("显式线路不能走全局 fetch"));
  const tab = {
    url: async () => "https://passport.bilibili.com/login",
    waitFor: async () => {},
    cookies: async () => credentials.cookie_info.cookies.map(({ name, value }) => ({ name, value, expires: -1 })),
  };
  await adapter.login({ accountId, route, openTab: async () => tab });
  assert.equal((await adapter.loginStatus({ accountId, credentialRef: credPath })).state, "ok");
  assert.equal((await adapter.collect({ publishId, route })).metrics.play, 21);
  const listed = await adapter.list({ accountId, route, beforeFollowers: async () => true });
  assert.equal(listed.posts[0].externalId, bvid);
  assert.equal(listed.followersTotal, 7);
  assert.deepEqual(requests.map(({ url, method }) => [url.host, url.pathname.split("/").at(-1), method]), [
    ["passport.bilibili.com", "auth_code", "POST"],
    ["passport.bilibili.com", "confirm", "POST"],
    ["passport.bilibili.com", "poll", "POST"],
    ["member.bilibili.com", "archives", "GET"],
    ["member.bilibili.com", "archives", "GET"],
    ["api.bilibili.com", "stat", "GET"],
  ]);
  assert.match(requests[1].body, /auth_code=fake-tv-code&csrf=y&scanning_type=3/);
  assert.equal(requests[1].cookie, "SESSDATA=PRIVATE_COOKIE; bili_jct=y");
  assert.equal(requests[3].url.searchParams.get("status"), "is_pubing,pubed,not_pubed");
  assert.equal(requests[4].url.searchParams.get("status"), "pubed");
  ca = [];
  await assert.rejects(adapter.collect({ publishId, route }), (err) => {
    assert.equal(err.code, "network_unreachable");
    assert.equal(err.cause, undefined);
    return true;
  });
  assert.equal(requests.length, 6);
  assert.equal(proxyConnections, 0);
  assert.equal(noFetch.mock.callCount(), 0);
});

test("publish 返回 BV 号与 published，但自己不落库", { skip: posixOnly }, async () => {
  const { publishId } = seed();
  const res = await adapter.publish({ publishId });

  assert.match(res.id, /^BV[0-9A-Za-z]{10}$/);
  assert.equal(res.state, "published");
  assert.match(res.url, /bilibili\.com\/video\//);
  assert.equal(res.visibility, "public");

  const row = db().prepare("SELECT state, external_id FROM publish WHERE id=?").get(publishId);
  assert.equal(row.state, "queued", "状态迁移必须由 core 做");
  assert.equal(row.external_id, null);
  assert.equal(db().prepare("SELECT COUNT(*) n FROM run WHERE target_id=?").get(publishId).n, 0, "排采集也是 core 的事");
});

test("ACC-aigc-03 AI 作品和旧作品提醒勾声明，非 AI 作品无提醒", { skip: posixOnly }, async () => {
  for (const [aiGenerated, expected] of [[true, ["declare_ai_generated"]], [undefined, ["declare_ai_generated"]], [false, []]]) {
    const { publishId } = seed({ aiGenerated });
    const res = await adapter.publish({ publishId });
    assert.equal(res.state, "published");
    assert.deepEqual(res.followups.map((f) => f.kind), expected);
  }
  assert.equal(db().prepare("SELECT COUNT(*) n FROM followup").get().n, 0);
  assert.equal(db().prepare("SELECT COUNT(*) n FROM event").get().n, 0);
});

test("合集是可选 followup：配置了才返回，并带核实方式", { skip: posixOnly }, async () => {
  const { publishId } = seed();
  db().prepare("UPDATE publish SET overrides_json=? WHERE id=?").run(JSON.stringify({ collection: "出海合规" }), publishId);
  const res = await adapter.publish({ publishId });
  const collection = res.followups.find((f) => f.kind === "add_to_collection");
  assert.ok(collection);
  assert.equal(collection.verify, "collection");
});

test("延时发布不足 4 小时就不传 --dtime（平台怪癖归适配器）", async () => {
  const soon = seed({ scheduledAt: Date.now() + 30 * 60e3 });
  const later = seed({ scheduledAt: Date.now() + 6 * 3600e3 });
  const a = await adapter.publish({ publishId: soon.publishId, dryRun: true });
  const b = await adapter.publish({ publishId: later.publishId, dryRun: true });
  assert.ok(!a.args.includes("--dtime"));
  assert.ok(b.args.includes("--dtime"));
});

test("dry-run 不触碰平台状态，也不调用 biliup", async () => {
  const { publishId } = seed();
  const res = await adapter.publish({ publishId, dryRun: true });
  assert.equal(res.dryRun, true);
  assert.equal(db().prepare("SELECT state FROM publish WHERE id=?").get(publishId).state, "queued");
});

test("ACC-cover-01 带版本封面的投稿传绝对路径，平台专属值优先", async () => {
  const { publishId } = seed();
  const cover = join(process.env.HIFABU_HOME, "version.png");
  const platformCover = join(process.env.HIFABU_HOME, "bilibili.png");
  const overrideCover = join(process.env.HIFABU_HOME, "override.png");
  for (const file of [cover, platformCover, overrideCover]) writeFileSync(file, "cover");
  const setMeta = (meta) => db().prepare("UPDATE cut_version SET meta_json = ? WHERE id = (SELECT version_id FROM publish WHERE id = ?)").run(JSON.stringify(meta), publishId);
  const planned = async () => {
    const { args } = await adapter.publish({ publishId, dryRun: true });
    assert.ok(args.includes("--cover"));
    return args[args.indexOf("--cover") + 1];
  };
  setMeta({ cover });
  assert.equal(await planned(), cover);
  setMeta({ cover, bilibili: { cover: platformCover } });
  assert.equal(await planned(), platformCover);
  db().prepare("UPDATE publish SET overrides_json = ? WHERE id = ?").run(JSON.stringify({ cover: overrideCover }), publishId);
  assert.equal(await planned(), overrideCover);
});

test("ACC-cover-01 封面文件缺失仍发布成功，发布记录关联封面警告且无发布错误", { skip: posixOnly }, async () => {
  const { publishId } = seed();
  db().prepare("UPDATE cut_version SET meta_json = ? WHERE id = (SELECT version_id FROM publish WHERE id = ?)")
    .run(JSON.stringify({ cover: join(process.env.HIFABU_HOME, "missing.png") }), publishId);
  const preview = await adapter.publish({ publishId, dryRun: true });
  assert.ok(!preview.args.includes("--cover"));
  assert.match(preview.notes[0], /封面没设上.*文件不存在/);

  await buildHandlers([validateAdapter(adapter, "adapter-bilibili")]).publish({ id: "run_cover", target_id: publishId });
  const stored = db().prepare("SELECT work_id, state, error_code, error_message FROM publish WHERE id = ?").get(publishId);
  assert.equal(stored.state, "published");
  assert.equal(stored.error_code, null);
  assert.equal(stored.error_message, null);
  const { payload_json } = db().prepare("SELECT payload_json FROM event WHERE publish_id = ? AND type = 'publish.cover_not_set'").get(publishId);
  const { message } = JSON.parse(payload_json);
  assert.match(message, /封面没设上.*文件不存在/);
  const work = showWork(stored.work_id);
  assert.equal(work.status.key, "done");
  const [view] = work.cuts[0].publishes;
  assert.equal(view.error, null);
  assert.equal(view.coverWarning.message, message);
  assert.ok(view.coverWarning.at > 0);
});

test("ACC-cover-01 投稿组件只有确认卡在传封面时才改用平台默认封面", { skip: posixOnly }, async () => {
  const { publishId } = seed();
  const cover = join(process.env.HIFABU_HOME, "rejected-cover.png");
  writeFileSync(cover, "cover");
  db().prepare("UPDATE publish SET overrides_json = ? WHERE id = ?").run(JSON.stringify({ cover }), publishId);
  process.env.STYLE = "cover";
  const result = await adapter.publish({ publishId });
  assert.equal(result.state, "published");
  assert.match(result.notes[0], /封面没设上.*上传封面失败/);

  assert.deepEqual(calls(), ["renew", "upload", "upload"]);
  process.env.STYLE = "submit";
  const next = seed();
  db().prepare("UPDATE publish SET overrides_json = ? WHERE id = ?").run(JSON.stringify({ cover }), next.publishId);
  await assert.rejects(adapter.publish(next), { code: "result_unconfirmed" });
  assert.deepEqual(calls(), ["renew", "upload", "upload", "renew", "upload"]);
});

test("ACC-v2-confirm-07：上传的是平台稿自己那个语言版本的文件，不是作品表里的第一支成片", { skip: posixOnly }, async () => {
  const { publishId } = seed();
  // 平台稿改挂到另一支成片（短片）上：作品表素材列仍是长片。
  const short = `${process.env.HIFABU_HOME}/short-${publishId}.mp4`;
  writeFileSync(short, "fake short");
  const workId = db().prepare("SELECT work_id FROM publish WHERE id=?").get(publishId).work_id;
  db().prepare("INSERT INTO cut (id, work_id, title, position, created_at) VALUES (?,?,?,1,?)").run(`cut_short_${publishId}`, workId, "短片", Date.now());
  db().prepare("INSERT INTO cut_version (id, cut_id, language, asset_path, created_at) VALUES (?,?, 'default', ?, ?)").run(`ver_short_${publishId}`, `cut_short_${publishId}`, short, Date.now());
  db().prepare("UPDATE publish SET cut_id=?, version_id=? WHERE id=?").run(`cut_short_${publishId}`, `ver_short_${publishId}`, publishId);

  // 直接调用：适配器问 core 解析素材。
  const direct = await adapter.publish({ publishId, dryRun: true });
  assert.equal(direct.args[1], short);
  // 经 core 组装入参：用传进来的 asset。
  const viaCore = await adapter.publish({ publishId, asset: short, dryRun: true });
  assert.equal(viaCore.args[1], short);
  assert.notEqual(db().prepare("SELECT asset_path FROM work WHERE id=?").get(workId).asset_path, short);
});

test("ACC-pubtimeout-01 B 站只在上传子进程的百分比变化时上报", { skip: posixOnly }, async () => {
  process.env.STYLE = "progress";
  const { publishId } = seed();
  const progress = [];
  const steps = [];
  const result = await adapter.publish({ publishId, onStep: (step) => steps.push(step), onUploadProgress: (value) => progress.push(value) });
  assert.equal(result.state, "published");
  assert.deepEqual(progress, [12, 40]);
  assert.equal(steps.at(-1), "向 B 站提交稿件");
});

test("ACC-pubtimeout-01 B 站上传子进程无百分比时每分钟上报，中止后停止上报", { skip: posixOnly, timeout: 5000 }, async (t) => {
  process.env.STYLE = "stalled";
  const { publishId } = seed();
  const controller = new AbortController();
  t.after(() => controller.abort());
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  const started = Promise.withResolvers();
  const progress = [];
  const result = adapter.publish({
    publishId, signal: controller.signal,
    onStep: (step) => { if (step === "等待视频上传完成") started.resolve(); },
    onUploadProgress: (value) => progress.push(value),
  });
  const stopped = assert.rejects(result, { code: "result_unconfirmed" });
  await started.promise;
  t.mock.timers.tick(59e3);
  assert.deepEqual(progress, []);
  t.mock.timers.tick(1e3);
  t.mock.timers.tick(60e3);
  assert.deepEqual(progress, [null, null]);
  controller.abort();
  await stopped;
  t.mock.timers.tick(60e3);
  assert.deepEqual(progress, [null, null]);
});

test("登录失效抛 auth，交给 core 去 block 和过期账号", { skip: posixOnly }, async () => {
  process.env.STYLE = "auth";
  const { publishId } = seed();
  await assert.rejects(
    () => adapter.publish({ publishId }),
    (err) => err instanceof AdapterError && err.code === "auth",
  );
  assert.equal(db().prepare("SELECT state FROM publish WHERE id=?").get(publishId).state, "queued");
});

test("没有凭证时立刻报人话，不去调 biliup", async () => {
  const { publishId } = seed({ credential: false });
  await assert.rejects(
    () => adapter.publish({ publishId }),
    (err) => err instanceof AdapterError && err.code === "auth",
  );
});

test("ACC-bili-auth-02 60 秒期限传给每次续期子进程", { skip: posixOnly }, async () => {
  // This observes execFile's actual options and simulates its timeout callback.
  const { accountId } = seed();
  const timeouts = [];
  const real = childProcess.execFile;
  try {
    childProcess.execFile = (_bin, args, options, done) => {
      assert.equal(args[2], "renew");
      timeouts.push(options.timeout);
      done(Object.assign(new Error("PRIVATE stderr"), { killed: true }), "", "");
    };
    syncBuiltinESMExports();
    await assert.rejects(adapter.check({ accountId }), { code: "network_unreachable" });
    assert.deepEqual(timeouts, [60_000, 60_000]);
  } finally {
    childProcess.execFile = real;
    syncBuiltinESMExports();
  }
});

test("ACC-bili-auth-03 解析有颜色的 biliup 0.2.4 回执，同一个 BV 重复输出仍确认成功", { skip: posixOnly }, async () => {
  process.env.STYLE = "colored";
  const confirmed = await adapter.publish(seed());
  assert.equal(confirmed.id, "BV1yy411c7mF");

  process.env.STYLE = "conflicting";
  await assert.rejects(adapter.publish(seed()), { code: "result_unconfirmed" });
});

for (const [mode, code, expectedCalls, evidence] of [
  ["offline", "network_unreachable", 2, null],
  ["eof", "network_unreachable", 2, null],
  ["auth", "auth", 1, { platform_error: -400 }],
  ["renew401", "auth", 1, { http_status: 401 }],
]) {
  test(`ACC-bili-auth-01/02/06 续期 ${mode} 保留明确证据，错误不含原始输出`, { skip: posixOnly }, async () => {
    const { accountId } = seed();
    process.env.STYLE = mode;
    await assert.rejects(checkAccount([validated], accountId), (err) => {
      assert.equal(err.code, code);
      assert.doesNotMatch(err.message, /PRIVATE_|passport-login|cookies-\d|unexpected eof/);
      return true;
    });
    assert.deepEqual(calls(), Array(expectedCalls).fill("renew"));
    assert.equal(accountState(accountId), evidence ? "expired" : "ok");
    const events = expiredEvents();
    if (!evidence) assert.deepEqual(events, []);
    else {
      assert.equal(events.length, 1);
      assert.equal(events[0].source, "check");
      for (const [key, value] of Object.entries(evidence)) assert.equal(events[0][key], value);
    }
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE_|passport-login|cookies-\d|更新cookie/);
  });
}

for (const mode of ["offline", "auth", "upload101"]) {
  test(`ACC-bili-auth-01/02/06 发布队列 ${mode} 不放大续期重试或泄露凭证`, { skip: posixOnly }, async () => {
    const { publishId, accountId } = seed();
    process.env.STYLE = mode;
    const id = queuePublish({ id: publishId, accountId });
    let now = Date.now();
    const runner = createRunner({ handlers: buildHandlers([validated]), now: () => now });
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      assert.equal(await runner.tick(), mode === "offline" || attempt === 0 ? 1 : 0);
      now += BACKOFF_MS[attempt] + 1;
    }
    assert.equal(await runner.tick(), 0);
    const row = db().prepare("SELECT state, error_code FROM publish WHERE id=?").get(publishId);
    if (mode === "offline") {
      assert.deepEqual(calls(), Array(MAX_ATTEMPTS).fill("renew"));
      assert.equal(row.error_code, "network_unreachable");
      assert.equal(db().prepare("SELECT state FROM run WHERE id=?").get(id).state, "failed");
      assert.equal(accountState(accountId), "ok");
      assert.deepEqual(expiredEvents(), []);
      assert.equal(db().prepare("SELECT count(*) n FROM event WHERE type='publish.attempt_failed'").get().n, MAX_ATTEMPTS);
    } else {
      assert.deepEqual(calls(), mode === "auth" ? ["renew"] : ["renew", "upload"]);
      assert.equal(row.state, "blocked");
      assert.equal(row.error_code, "auth");
      assert.equal(accountState(accountId), "expired");
      const [event] = expiredEvents();
      assert.equal(event.source, "publish");
      assert.equal(event.platform_error, mode === "auth" ? -400 : -101);
    }
    const records = db().prepare("SELECT payload_json FROM event").all();
    assert.doesNotMatch(JSON.stringify(records), /PRIVATE_|passport-login|cookies-\d|unexpected eof/);
  });
}

function assertUnconfirmed(publishId, accountId, runId) {
  const row = db().prepare("SELECT state, error_code, error_message, external_id FROM publish WHERE id=?").get(publishId);
  assert.equal(row.state, "notify_pending");
  assert.equal(row.error_code, "result_unconfirmed");
  assert.match(row.error_message, /B 站创作中心/);
  assert.equal(row.external_id, null);
  assert.equal(db().prepare("SELECT state FROM run WHERE id=?").get(runId).state, "done");
  assert.equal(accountState(accountId), "ok");
  assert.deepEqual(expiredEvents(), []);
  assert.deepEqual(calls(), ["renew", "upload"]);
}

for (const [mode, name] of [
  ["disconnect", "提交后断线"],
  ["list-failed", "无 BV 且假列表接口失败"],
  ["nobv", "无 BV 且假列表存在同名旧稿"],
  ["upload400", "投稿返回 -400"],
  ["stalled", "core 先超时"],
]) {
  test(`ACC-bili-auth-03 ${name}，推进退避后投稿仍只调用一次`, { skip: posixOnly, timeout: 15_000 }, async () => {
    const { publishId, accountId } = seed({ title: "固定标题" });
    const cover = join(process.env.HIFABU_HOME, "valid-cover.png");
    writeFileSync(cover, "cover");
    db().prepare("UPDATE publish SET overrides_json=? WHERE id=?").run(JSON.stringify({ cover }), publishId);
    process.env.STYLE = mode;
    const runId = queuePublish({ id: publishId, accountId });
    let now = Date.now();
    const runner = createRunner({ handlers: buildHandlers([validated], { publishMaxMs: 3000 }), now: () => now });
    assert.equal(await runner.tick(), 1);
    for (const delay of BACKOFF_MS) {
      now += delay + 1;
      assert.equal(await runner.tick(), 0);
    }
    assertUnconfirmed(publishId, accountId, runId);
    if (mode === "disconnect") assert.equal(readFileSync(acceptedLog, "utf8"), "accepted\n");
  });
}

test("ACC-bili-auth-03 人工核对确认未发后可明确重发", { skip: posixOnly }, async () => {
  const { publishId, accountId } = seed();
  process.env.STYLE = "disconnect";
  const adapterHandlers = buildHandlers([validated]);
  const handlers = { ...adapterHandlers, ...createCoreHandlers({ adapters: [validated] }) };
  const runner = createRunner({ handlers });
  const runId = queuePublish({ id: publishId, accountId });
  await runner.tick();
  assertUnconfirmed(publishId, accountId, runId);

  const retry = handlers["publish.retry"];
  assert.equal((await retry({ publishId })).requiresConfirmation, true);
  assert.equal(await runner.tick(), 0);
  process.env.STYLE = "ok";
  await retry({ publishId, again: true });
  assert.equal(await runner.tick(), 1);
  assert.deepEqual(calls(), ["renew", "upload", "renew", "upload"]);
  assert.equal(db().prepare("SELECT state FROM publish WHERE id=?").get(publishId).state, "published");
});

for (const attempts of [0, 1, MAX_ATTEMPTS - 1]) {
  test(`ACC-bili-auth-03 进程退出后租约重领仍待确认（此前已尝试 ${attempts} 次）`, { skip: posixOnly }, async () => {
    const { publishId, accountId } = seed({ state: "auto_running" });
    const runId = queuePublish({ id: publishId, accountId });
    let now = Date.now();
    db().prepare("UPDATE run SET state='running', attempts=?, lease_until=? WHERE id=?").run(attempts, now + 100, runId);
    const adapterUrl = new URL("../src/index.mjs", import.meta.url);
    await assert.rejects(promisify(execFile)(process.execPath, ["--input-type=module", "--eval", `
      import adapter from ${JSON.stringify(adapterUrl.href)};
      await adapter.publish({
        publishId: ${JSON.stringify(publishId)}, onUploadProgress() {},
        onStep(step) { if (step === "向 B 站提交稿件") process.exit(72); },
      });
    `], { env: { ...process.env, STYLE: "lease" }, timeout: 10_000 }), { code: 72 });

    now += 101;
    const runner = createRunner({ handlers: buildHandlers([validated]), now: () => now });
    assert.equal(await runner.tick(), 0);
    assert.equal(db().prepare("SELECT attempts FROM run WHERE id=?").get(runId).attempts, attempts);
    for (const delay of BACKOFF_MS) {
      now += delay + 1;
      assert.equal(await runner.tick(), 0);
    }
    assertUnconfirmed(publishId, accountId, runId);
  });
}

test("ACC-bili-auth-05 周期检查使仍有凭证的过期账号恢复，随后可采集", { skip: posixOnly }, async (t) => {
  const { accountId, publishId } = seed({ state: "published" });
  db().prepare("UPDATE publish SET external_id='BV1yy411c7mF' WHERE id=?").run(publishId);
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  process.env.STYLE = "auth";
  await assert.rejects(checkAccount([validated], accountId), { code: "auth" });
  assert.equal(accountState(accountId), "expired");
  const collectId = queueCollect(publishId, accountId);
  const runner = createRunner({ now: () => Date.now(), handlers: buildHandlers([validateAdapter(singleCollect)]) });
  assert.equal(await runner.tick(), 0);
  t.mock.timers.tick(CHECK_INTERVAL_MS - 1);
  assert.deepEqual(sweepAccountChecks(), []);
  t.mock.timers.tick(1);
  process.env.STYLE = "ok";
  assert.deepEqual(sweepAccountChecks(), [accountId]);
  const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({
    code: 0, data: { arc_audits: [{ Archive: { bvid: "BV1yy411c7mF" }, stat: { view: 42 } }] },
  }));
  await runner.tick();
  await runner.tick();
  assert.equal(accountState(accountId), "ok");
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.equal(db().prepare("SELECT state FROM run WHERE id=?").get(collectId).state, "done");
});

test("ACC-bili-auth-01/06 凭证文件或字段缺失才过期，凭证解析错误保留状态", async () => {
  for (const [contents, code, issue] of [
    [null, "auth", "missing_file"], ["{}", "auth", "missing_fields"], ["PRIVATE_TOKEN", "flaky_ui", undefined],
  ]) {
    const { accountId, credPath } = seed();
    if (contents == null) unlinkSync(credPath);
    else writeFileSync(credPath, contents);
    await assert.rejects(checkAccount([validated], accountId), { code });
    assert.equal(accountState(accountId), issue ? "expired" : "ok");
    const event = expiredEvents().find((payload) => payload.accountId === accountId);
    assert.equal(event?.credential_issue, issue);
    assert.equal(event?.platform_error, undefined);
    assert.equal(event?.http_status, undefined);
  }
  assert.deepEqual(calls(), []);
});

test("ACC-bili-auth-01/06 缺少 biliup 0.2.4 续期必填字段时在本机判定过期", async () => {
  for (const field of ["expires_in", "mid", "access_token", "refresh_token", "token_info", "sso", "cookie_info"]) {
    const { accountId, credPath } = seed();
    const credential = JSON.parse(readFileSync(credPath, "utf8"));
    const owner = Object.hasOwn(credential, field) ? credential : credential.token_info;
    delete owner[field];
    writeFileSync(credPath, JSON.stringify(credential));

    await assert.rejects(checkAccount([validated], accountId), { code: "auth" }, field);
    assert.equal(accountState(accountId), "expired", field);
    const event = expiredEvents().find((payload) => payload.accountId === accountId);
    assert.equal(event?.source, "check", field);
    assert.equal(event?.credential_issue, "missing_fields", field);
    assert.equal(event?.platform_error, undefined, field);
    assert.equal(event?.http_status, undefined, field);
    assert.doesNotMatch(JSON.stringify(event), /PRIVATE_|cookies-\d/, field);
  }
  assert.deepEqual(calls(), []);
});

test("ACC-bili-auth-01 续期缺 expires_in 时投稿停止，单独采集仍可使用网页 Cookie", { skip: posixOnly }, async (t) => {
  const { accountId, publishId, credPath } = seed();
  const credential = JSON.parse(readFileSync(credPath, "utf8"));
  delete credential.token_info.expires_in;
  writeFileSync(credPath, JSON.stringify(credential));
  const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({ code: 0, data: { arc_audits: [] } }));
  assert.equal((await adapter.list({ accountId })).complete, true);
  assert.equal(fetchMock.mock.callCount(), 1);

  queuePublish({ id: publishId, accountId });
  const runner = createRunner({ handlers: buildHandlers([validated]) });
  assert.equal(await runner.tick(), 1);
  assert.equal(db().prepare("SELECT state FROM publish WHERE id=?").get(publishId).state, "blocked");
  assert.equal(accountState(accountId), "expired");
  assert.deepEqual(calls(), []);
});

for (const [label, makeResponse, auth] of [
  ["401 空正文", () => new Response(null, { status: 401 }), { http_status: 401 }],
  ["401 非 JSON", () => new Response("PRIVATE_TOKEN /private/cookies", { status: 401 }), { http_status: 401 }],
  ["-101", () => Response.json({ code: -101, message: "PRIVATE_TOKEN" }), { platform_error: -101 }],
  ["-400", () => Response.json({ code: -400, message: "PRIVATE_TOKEN login 401" }), null],
  ["5xx", () => Response.json({ code: -101, message: "PRIVATE_TOKEN" }, { status: 503 }), null],
  ["网络断开", () => { throw new TypeError("PRIVATE_TOKEN login 401"); }, null],
  ["非 JSON", () => new Response("PRIVATE_TOKEN login 401"), null],
]) {
  test(`ACC-bili-auth-01/06 采集列表 ${label} 按明确证据判断登录`, async (t) => {
    const { accountId } = seed();
    t.mock.method(globalThis, "fetch", async () => makeResponse());
    queueListNow({ id: accountId, platform: "bilibili" });
    const runner = createRunner({ handlers: createCoreHandlers({ adapters: [validated] }) });
    assert.equal(await runner.tick(), 1);
    assert.equal(accountState(accountId), auth ? "expired" : "ok");
    const [event] = expiredEvents();
    if (auth) {
      assert.equal(event.source, "collect");
      for (const [key, value] of Object.entries(auth)) assert.equal(event[key], value);
    } else {
      assert.equal(event, undefined);
    }
    const records = db().prepare("SELECT payload_json FROM event").all();
    assert.doesNotMatch(JSON.stringify(records), /PRIVATE_|\/private\//);
  });
}

test("collect 返回指标与来源，不写快照", async () => {
  const { publishId } = seed();
  db().prepare("UPDATE publish SET state='published', external_id='BV1yy411c7mF' WHERE id=?").run(publishId);

  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    json: async () => ({
      code: 0,
      data: { arc_audits: [{ Archive: { bvid: "BV1yy411c7mF" }, stat: { view: 1234, like: 56, favorite: 7, coin: 8, share: 9, reply: 10 } }] },
    }),
  });
  let res;
  try {
    res = await adapter.collect({ publishId });
  } finally {
    globalThis.fetch = realFetch;
  }

  assert.deepEqual(res.metrics, { play: 1234, like: 56, fav: 7, coin: 8, share: 9, comment: 10 });
  assert.equal(res.source, "intercept");
  assert.equal(res.status, "ok");
  assert.equal(db().prepare("SELECT COUNT(*) n FROM post_snapshot").get().n, 0, "快照由 core 落库");
});

test("collect 遇到登录失效抛 auth，不自己发事件", { skip: posixOnly }, async () => {
  const { publishId } = seed();
  db().prepare("UPDATE publish SET state='published', external_id='BV1yy411c7mF' WHERE id=?").run(publishId);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => ({ code: -101, message: "账号未登录" }) });
  try {
    await assert.rejects(
      () => adapter.collect({ publishId }),
      (err) => err instanceof AdapterError && err.code === "auth",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(db().prepare("SELECT COUNT(*) n FROM event").get().n, 0);
});

test("ACC-data-00 B 站每次翻页先扣账，耗尽不再发请求，任务顺延", async (t) => {
  const { accountId, publishId } = seed({ state: "published" });
  db().prepare("UPDATE publish SET external_id='BV_missing' WHERE id=?").run(publishId);
  const at = Date.UTC(2026, 11, 5, 8);
  db().prepare("INSERT INTO collect_budget VALUES (?, ?, 0, 28)").run(accountId, collectBudgetDay("bilibili", at));
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    calls.push(new URL(url).searchParams.get("pn"));
    const page = db().prepare("SELECT pages FROM collect_budget WHERE account_id=?").get(accountId).pages;
    assert.equal(page, 28 + calls.length, "请求前已经扣页");
    const archives = Array.from({ length: 50 }, (_, i) => ({ Archive: { bvid: `BV${i}` }, stat: {} }));
    return Response.json({ code: 0, data: { arc_audits: archives } });
  });
  const id = queueCollect(publishId, accountId);
  const runner = createRunner({ now: () => at, handlers: buildHandlers([validateAdapter(singleCollect)]) });
  assert.equal(await runner.tick(), 1);
  assert.deepEqual(calls, ["1", "2"]);
  const run = db().prepare("SELECT state, attempts, run_after, last_error FROM run WHERE id=?").get(id);
  assert.equal(run.state, "queued");
  assert.equal(run.attempts, 0);
  assert.equal(run.run_after, Date.UTC(2026, 11, 6, 1));
  assert.match(run.last_error, /翻页额度已用完/);
});

for (const [status, code] of [[200, -412], [200, -352], [412, 412], [429, 429]]) {
  test(`ACC-data-00 B 站风控 ${status}/${code} 暂停三天，不翻下一页也不重试`, async (t) => {
    const { accountId, publishId } = seed({ state: "published" });
    db().prepare("UPDATE publish SET external_id='BV_missing' WHERE id=?").run(publishId);
    const fetchMock = t.mock.method(globalThis, "fetch", async () =>
      status === 200 ? Response.json({ code }) : new Response("风控", { status }));
    const id = queueCollect(publishId, accountId);
    const runner = createRunner({ handlers: buildHandlers([validateAdapter(singleCollect)]) });
    const startedAt = Date.now();
    assert.equal(await runner.tick(), 1);
    assert.equal(await runner.tick(), 0);
    assert.equal(fetchMock.mock.callCount(), 1);
    const run = db().prepare("SELECT state, attempts FROM run WHERE id=?").get(id);
    assert.deepEqual({ ...run }, { state: "failed", attempts: 1 });
    const account = db().prepare("SELECT paused_until, pause_reason, is_manual FROM account WHERE id=?").get(accountId);
    assert.ok(account.paused_until >= startedAt + 3 * 864e5 && account.paused_until <= Date.now() + 3 * 864e5);
    assert.equal(account.is_manual, 0);
    assert.match(account.pause_reason, /风控/);
    const event = db().prepare("SELECT payload_json FROM event WHERE type='collect.degraded' AND publish_id=?").get(publishId);
    const payload = JSON.parse(event.payload_json);
    assert.equal(payload.platform_error, String(code));
    assert.equal(payload.error_code, "platform_reject");
  });
}

test("同一账号里找不到稿件时，错误里带 external_id 便于排障", async () => {
  const { publishId } = seed();
  db().prepare("UPDATE publish SET state='published', external_id='BV_not_there' WHERE id=?").run(publishId);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => ({ code: 0, data: { arc_audits: [] } }) });
  try {
    await assert.rejects(() => adapter.collect({ publishId }), /BV_not_there/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("ready() 按 PATH 找 biliup，而不是只看 cwd 的相对路径", () => {
  const saved = { bin: process.env.HIFABU_BILIUP_BIN, path: process.env.PATH };
  try {
    delete process.env.HIFABU_BILIUP_BIN;
    process.env.PATH = mkdtempSync(join(tmpdir(), "vk-emptypath-"));
    assert.match(adapter.ready(), /未配置/);

    const dir = mkdtempSync(join(tmpdir(), "vk-path-"));
    const bin = join(dir, process.platform === "win32" ? "biliup.exe" : "biliup");
    writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    process.env.PATH = dir;
    assert.equal(adapter.ready(), null);
  } finally {
    if (saved.bin === undefined) delete process.env.HIFABU_BILIUP_BIN;
    else process.env.HIFABU_BILIUP_BIN = saved.bin;
    process.env.PATH = saved.path;
  }
});
