import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { findCommand, parseArgs } from "../../core/src/commands.mjs";

const source = readFileSync(new URL("../src/hifabu.mjs", import.meta.url), "utf8");
const handlersSource = source.slice(source.indexOf("const loginSessions ="), source.indexOf("/** 本机打开控制台"));
const account = { id: "acc_window", platform: "shipinhao", state: "expired" };
const flush = () => new Promise(setImmediate);

// 装入真实命令处理器，用本地替身代替数据库、浏览器和适配器。
function harness(t, openAccount, adapter = {}, platform = account.platform) {
  const emit = t.mock.fn();
  const closeAccount = t.mock.fn(async () => {});
  const setAccountState = t.mock.fn();
  const handlers = runInNewContext(handlersSource + `
    daemonHandlers([{ platform, adapter }], () => {}, { cloud: {} });
  `, {
    adapter, platform, AbortController, Date, setTimeout, clearTimeout, randomUUID, emit, closeAccount, setAccountState,
    getAccount: (id) => ({ ...account, id, platform }),
    createCoreHandlers: () => ({}), buildHandlers: () => ({}), daemonDoctorReport() {},
    service: { installLayout: () => ({}), status() {} },
    LOGIN_URL: { [platform]: "https://example.invalid/login" }, LOGIN_SITE: {}, SHIPINHAO_LOGIN: "https://example.invalid",
    openLoginBrowser: (_platform, options) => openAccount(options),
    windowLoginNext: () => "请在窗口登录",
    pageLoggedIn: async () => false,
    finishWindowLogin: ({ result }) => result,
  });
  const call = (method, args) => handlers[`account.login.${method}`]({ accountId: account.id, ...args });
  return { call, emit, closeAccount, setAccountState };
}

for (const [stage, label] of [
  ["queue", "等浏览器名额"], ["launch", "启动浏览器"], ["page", "打开登录页"],
]) {
  test(`ACC-login-open-01 在${label}时卡住，60 秒给出阶段与下一步`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const stuck = Promise.withResolvers();
    const close = t.mock.fn(async () => {});
    let signal;
    const { call, emit } = harness(t, (options) => {
      signal = options.signal;
      options.onOpenStage(stage);
      return stuck.promise;
    });
    const opening = call("open");
    const error = assert.rejects(opening, {
      code: `login_open_timeout_${stage}`,
      message: new RegExp(`超时（${label}）.*重试`),
    });
    await flush();
    assert.equal((await call("status")).openingStage, stage);
    t.mock.timers.tick(59_999);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1);
    await error;
    assert.equal(signal.aborted, true);
    assert.equal(emit.mock.calls[0].arguments[0].payload.error_code, `login_open_timeout_${stage}`);
    stuck.resolve({ close });
    await flush();
    assert.equal(close.mock.callCount(), 1);
  });
}

test("ACC-login-open-02 并发共用标识，旧的取消、状态和窗口都不影响重试", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const old = Promise.withResolvers();
  const oldTab = { close: t.mock.fn(async () => {}) };
  const newTab = { close: t.mock.fn(async () => {}) };
  const openAccount = t.mock.fn(({ onOpenStage }) => {
    onOpenStage("queue");
    return openAccount.mock.callCount() === 0 ? old.promise : Promise.resolve(newTab);
  });
  const { call, closeAccount } = harness(t, openAccount);
  const first = call("open");
  const error = assert.rejects(first, { code: "login_open_canceled" });
  await flush();
  const { attemptId: oldId } = await call("status");
  assert.match(oldId, /^[a-f0-9-]{36}$/);
  const concurrent = call("open");
  const sameError = assert.rejects(concurrent, { code: "login_open_canceled" });
  assert.equal(openAccount.mock.callCount(), 1);
  assert.equal((await call("cancel", { attemptId: oldId })).canceled, true);
  await Promise.all([error, sameError]);

  const second = await call("open");
  assert.equal(second.opened, true);
  assert.notEqual(second.attemptId, oldId);
  assert.equal((await call("cancel", { attemptId: oldId })).canceled, false);
  assert.equal((await call("status", { attemptId: oldId })).state, "idle");
  old.resolve(oldTab);
  await flush();
  assert.equal(oldTab.close.mock.callCount(), 1);
  assert.equal(newTab.close.mock.callCount(), 0);

  t.mock.timers.tick(60_000);
  assert.equal(newTab.close.mock.callCount(), 0, "打开的时限不影响扫码");
  assert.equal((await call("cancel")).canceled, true, "旧客户端仍能取消当前窗口");
  assert.equal(newTab.close.mock.callCount(), 1);
  assert.equal(closeAccount.mock.callCount(), 0, "取消只关这次登录的标签");
});

test("后台标识与生命周期可反复读，查询不会重置时限或消费结果", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const openAccount = t.mock.fn(({ onOpenStage }) => {
    onOpenStage("queue");
    return new Promise(() => {});
  });
  const { call } = harness(t, openAccount);
  const startId = "web-window-start-timeout";
  const first = await call("open", { background: true, startId });
  assert.equal(first.openingState, "opening");
  const { attemptId } = first;
  await flush();
  t.mock.timers.tick(30_000);
  const same = await call("open", { background: true });
  assert.equal(same.attemptId, attemptId);
  assert.equal(same.openingStage, "queue");
  assert.equal(same.remainingMs, 30_000);
  assert.equal((await call("status", { background: true })).attemptId, attemptId);
  assert.equal(openAccount.mock.callCount(), 1);

  t.mock.timers.tick(30_000);
  await flush();
  for (const args of [{ background: true }, { attemptId, background: true }]) {
    const result = await call("status", args);
    assert.equal(result.openingState, "timeout");
    assert.equal(result.reason, "login_open_timeout_queue");
    assert.match(result.note, /等浏览器名额.*重试/);
  }
  await assert.rejects(call("open", { attemptId }), { code: "login_open_timeout_queue" });
  assert.equal((await call("open", { startId, background: true })).openingState, "timeout");
  assert.equal(openAccount.mock.callCount(), 1);
  const second = await call("open", { background: true });
  assert.notEqual(second.attemptId, attemptId);
  assert.equal((await call("status", { attemptId, background: true })).openingState, "stale");
  await call("cancel");
  assert.equal((await call("status", { background: true })).openingState, "canceled");
});

test("后台打开报错和打开成功都保留结果及当前标识", async (t) => {
  const tab = { close: async () => {} };
  let broken = true;
  const { call } = harness(t, ({ onOpenStage }) => {
    onOpenStage("page");
    if (broken) throw new Error("Chrome 退出码（21），profile: /private/credentials");
    return tab;
  });
  const first = await call("open", { background: true });
  await flush();
  const failure = await call("status", { attemptId: first.attemptId, background: true });
  assert.equal(failure.openingState, "failed");
  assert.match(failure.note, /打开登录页.*重试/);
  assert.doesNotMatch(failure.note, /退出码|private/);

  broken = false;
  const second = await call("open", { background: true });
  await flush();
  const found = await call("status", { background: true });
  assert.equal(found.openingState, "opened");
  assert.equal(found.attemptId, second.attemptId);
  assert.equal(found.active, true);
  assert.equal((await call("open", { background: true })).attemptId, second.attemptId);
  assert.equal((await call("open", { attemptId: second.attemptId })).opened, true);
  assert.equal((await call("cancel", { attemptId: second.attemptId })).canceled, true);
  assert.equal((await call("status", { background: true })).openingState, "canceled");
});

test("ACC-login-open-02 请求编号按账号幂等，迟到的取消和替换只作用于旧尝试", async (t) => {
  const oldTab = Promise.withResolvers();
  const closeOld = t.mock.fn(async () => {});
  const closeNew = t.mock.fn(async () => {});
  const oldStartId = "web-window-start-old";
  const concurrentStartId = "web-window-start-parallel";
  const nextStartId = "web-window-start-new";
  const otherAccount = "acc_other";
  const openBrowser = t.mock.fn(async (options) => {
    if (options.accountId === account.id && openBrowser.mock.callCount() === 0) return oldTab.promise;
    return { close: closeNew };
  });
  const { call } = harness(t, openBrowser);
  const open = (startId, args) => call("open", { startId, background: true, ...args });
  const { attemptId } = await open(oldStartId);
  assert.notEqual(attemptId, oldStartId);
  assert.equal((await open(oldStartId)).attemptId, attemptId);
  assert.equal((await open(concurrentStartId)).attemptId, attemptId);
  await flush();
  assert.equal(openBrowser.mock.callCount(), 1);
  const other = await open(oldStartId, { accountId: otherAccount });
  assert.notEqual(other.attemptId, attemptId);

  const second = await open(nextStartId, { replaceAttemptId: concurrentStartId });
  assert.notEqual(second.attemptId, attemptId);
  const result = await call("open", { attemptId: second.attemptId });
  assert.equal(result.opened, true);
  assert.equal((await open(oldStartId)).openingState, "canceled");
  assert.equal((await call("cancel", { attemptId: oldStartId })).canceled, false);
  const lateStartId = "web-window-start-late";
  await assert.rejects(open(lateStartId, { replaceAttemptId: attemptId }), { code: "login_open_stale" });
  assert.equal((await call("cancel", { attemptId: lateStartId })).canceled, false);
  assert.equal((await open(nextStartId, { replaceAttemptId: concurrentStartId })).attemptId, second.attemptId);
  assert.equal((await open(lateStartId, {
    attemptId: second.attemptId, replaceAttemptId: attemptId,
  })).attemptId, second.attemptId, "带 attemptId 的旧读请求仍只读");
  assert.equal(openBrowser.mock.callCount(), 3);
  oldTab.resolve({ close: closeOld });
  await flush();
  assert.equal(closeOld.mock.callCount(), 1);
  assert.equal(closeNew.mock.callCount(), 0);
  assert.equal((await call("status", { background: true, accountId: otherAccount })).attemptId, other.attemptId);
});

test("取消先到时拦住打开，同编号在别的账号仍可用", async (t) => {
  const openBrowser = t.mock.fn(async () => ({ close: async () => {} }));
  const { call } = harness(t, openBrowser);
  const startId = "web-window-start-canceled";
  await call("cancel", { attemptId: startId });
  await assert.rejects(call("open", { startId, background: true }), { code: "login_open_canceled" });
  await assert.rejects(call("open", { startId: "不合法", background: true }), { code: "login_open_start_invalid" });
  assert.equal(openBrowser.mock.callCount(), 0);
  const { attemptId } = await call("open", { accountId: "acc_other", startId, background: true });
  assert.equal((await call("open", { accountId: "acc_other", attemptId })).opened, true);

  const replace = { accountId: "acc_early_retry", background: true };
  await call("open", { ...replace, startId: "web-window-start-retry", replaceAttemptId: startId });
  await assert.rejects(call("open", { ...replace, startId }), { code: "login_open_canceled" });
});

for (const cancelFirst of [true, false]) {
  test(`ACC-login-open-02 已有结束记录时，${cancelFirst ? "取消先到" : "重试先到"}`, async (t) => {
    const closeOld = t.mock.fn(async () => {});
    const closeNew = t.mock.fn(async () => {});
    const openBrowser = t.mock.fn(async () => ({
      close: openBrowser.mock.callCount() === 0 ? closeOld : closeNew,
    }));
    const { call, setAccountState } = harness(t, openBrowser);
    const open = (startId, args) => call("open", { startId, background: true, ...args });
    const prior = await open("web-prior-start-finished");
    assert.equal((await call("open", { attemptId: prior.attemptId })).opened, true);
    assert.equal((await call("cancel", { attemptId: prior.attemptId })).canceled, true);

    const heldStart = "web-just-canceled-in-transit";
    const cancelHeld = () => call("cancel", { attemptId: heldStart });
    if (cancelFirst) await cancelHeld();
    const retry = await open("web-next-user-login", { replaceAttemptId: heldStart });
    assert.notEqual(retry.attemptId, prior.attemptId);
    const opened = await call("open", { attemptId: retry.attemptId });
    assert.equal(opened.opened, true);
    await assert.rejects(open(heldStart), { code: "login_open_canceled" });
    if (!cancelFirst) await cancelHeld();

    const active = await call("status", { background: true });
    assert.equal(active.attemptId, retry.attemptId);
    assert.equal(active.active, true);
    assert.equal(openBrowser.mock.callCount(), 2);
    assert.equal(closeOld.mock.callCount(), 1);
    assert.equal(closeNew.mock.callCount(), 0);
    assert.equal(setAccountState.mock.callCount(), 0);
  });
}

test("替换请求只能影响明确指定的当前尝试", async (t) => {
  const close = t.mock.fn(async () => {});
  const openBrowser = t.mock.fn(async () => ({ close }));
  const { call } = harness(t, openBrowser);
  const open = (startId, args) => call("open", { startId, background: true, ...args });
  const oldStartId = "web-historical-start-id";
  const first = await open(oldStartId);
  await call("open", { attemptId: first.attemptId });
  const second = await open("web-current-start-id", { replaceAttemptId: first.attemptId });
  await call("open", { attemptId: second.attemptId });

  const lateStartId = "web-late-replacement";
  await assert.rejects(open(lateStartId, { replaceAttemptId: "web-unknown-prior-id" }), { code: "login_open_stale" });
  assert.equal((await call("status", { background: true })).attemptId, second.attemptId);
  assert.equal(close.mock.callCount(), 1);

  assert.equal((await call("cancel", { attemptId: second.attemptId })).canceled, true);
  for (const replaceAttemptId of [oldStartId, first.attemptId]) {
    await assert.rejects(open(lateStartId, { replaceAttemptId }), { code: "login_open_stale" });
  }
  assert.equal(openBrowser.mock.callCount(), 2);
});

test("容量满时保留有效的取消编号，五分钟后释放容量", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { call } = harness(t, async () => ({ close: async () => {} }));
  const id = (index) => `web-window-start-${index}`;
  for (let i = 0; i < 64; i++) await call("cancel", { attemptId: id(i) });
  await assert.rejects(call("open", { startId: id(64), background: true }), { code: "login_open_start_limit" });
  for (let a = 0; a < 15; a++) {
    for (let i = 0; i < 64; i++) await call("cancel", { accountId: `acc_${a}`, attemptId: id(i) });
  }
  const open = () => call("open", { accountId: "acc_additional", startId: id(64), background: true });
  await assert.rejects(open(), { code: "login_open_start_limit" });
  t.mock.timers.tick(299_999);
  await assert.rejects(call("open", { startId: id(0), background: true }), { code: "login_open_canceled" });
  t.mock.timers.tick(1);
  const { attemptId } = await open();
  assert.ok(attemptId);
});

for (const platform of ["xiaohongshu", "bilibili"]) {
  test(`${platform} 后台 status 只读快照，旧调用保留原有检查`, async (t) => {
    const openAccount = t.mock.fn(async () => ({}));
    const loginStatus = t.mock.fn(async () => ({ state: "pending" }));
    const { call, emit, setAccountState } = harness(t, openAccount, platform === "bilibili" ? { loginStatus } : {}, platform);
    const snapshot = await call("status", { background: true });
    assert.equal(snapshot.openingState, "idle");
    assert.equal(snapshot.attemptId, undefined);
    assert.equal((await call("status", { background: true, attemptId: "old" })).openingState, "stale");
    await assert.rejects(call("open", { background: true, attemptId: "caller-chosen" }), { code: "login_open_stale" });
    assert.equal(openAccount.mock.callCount(), 0);
    assert.equal(loginStatus.mock.callCount(), 0);
    assert.equal(emit.mock.callCount(), 0);
    assert.equal(setAccountState.mock.callCount(), 0);
    await call("status");
    assert.equal(platform === "bilibili" ? loginStatus.mock.callCount() : openAccount.mock.callCount(), 1);
  });
}

test("命令表接受后台读取和带标识的取消，旧请求仍然有效", () => {
  const parse = (method, args) => parseArgs(findCommand(`account.login.${method}`), { accountId: account.id, ...args });
  for (const method of ["open", "status", "cancel"]) {
    assert.deepEqual(parse(method), { accountId: account.id });
    assert.equal(parse(method, { attemptId: "server-generated" }).attemptId, "server-generated");
  }
  for (const method of ["open", "status"]) assert.equal(parse(method, { background: true }).background, true);
  const optIn = { startId: "window-request-new", replaceAttemptId: "window-request-old" };
  assert.deepEqual(parse("open", optIn), { accountId: account.id, ...optIn });
});
