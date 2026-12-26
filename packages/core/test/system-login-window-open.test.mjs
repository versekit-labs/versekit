import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../../web/public/system.html", import.meta.url), "utf8");
const windowSource = source.slice(source.indexOf("  const WINDOW_OPEN_MS"), source.indexOf("  async function startLogin"));
const clickSource = source.slice(source.indexOf("  const CLICKABLE"), source.indexOf("  async function fsAction"));
const accountId = "acc_login";

function harness(post, remembered = []) {
  const ui = { login: {} };
  const history = {
    state: { windowLogins: remembered },
    replaceState(state) { this.state = state; },
  };
  const calls = [];
  let onClick;
  const api = runInNewContext(windowSource + clickSource + "\n({ startWindow, cancelWindow, restoreWindows });", {
    ui, history, POLL_MS: 1000, AbortController, setTimeout, clearTimeout, setInterval, clearInterval,
    QR_HINT: "", accPath: (_id, path) => path, acc: () => ({ platform: "shipinhao" }),
    main: { addEventListener(_event, handler) { onClick = handler; } },
    draw() {}, startPoll() {}, stopPoll() {},
    post(path, args, signal) {
      calls.push({ path, args });
      return post(path, args, signal);
    },
  });
  return {
    ...api, ui, calls,
    retry() {
      return onClick({ target: {
        closest(selector) {
          return selector.split(",").includes("[data-window-retry]") ? { dataset: { windowRetry: accountId } } : null;
        },
      } });
    },
  };
}

const flush = () => new Promise(setImmediate);

test("ACC-login-open-01 页面点开后最多等 60 秒，提示排队阶段与重试", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const opened = Promise.withResolvers();
  let starts = 0;
  const view = harness(async (path, args) => {
    if (path === "login/open" && args.background) {
      if (++starts === 1) return { openingStage: "queue", attemptId: "first" };
      return { opened: true, attemptId: "second" };
    }
    if (path === "login/open") return opened.promise;
    if (path === "login/status") return { openingStage: "queue", attemptId: "first", startIdSupported: true };
    return { canceled: true };
  });
  const attempt = view.startWindow(accountId);
  await flush();
  assert.equal(view.ui.login[accountId].text, "正在等其他账号用完浏览器");
  t.mock.timers.tick(59_999);
  assert.equal(view.ui.login[accountId].opening, true);
  t.mock.timers.tick(1);
  assert.equal(view.ui.login[accountId].step, "windowfail");
  assert.match(view.ui.login[accountId].text, /等浏览器名额.*重试/);
  assert.equal(view.calls.filter(({ path }) => path === "login/cancel").at(0).args.attemptId, "first");
  await view.retry();
  assert.equal(starts, 2);
  assert.equal(view.ui.login[accountId].attemptId, "second");
  opened.resolve({ opened: true });
  await attempt;
  assert.equal(view.ui.login[accountId].attemptId, "second");
});

test("旧打开和取消的响应未返回时，立即用新编号重试", async () => {
  const first = Promise.withResolvers();
  const canceledReply = Promise.withResolvers();
  let starts = 0;
  const view = harness(async (path, args) => {
    if (path === "login/open" && args.background) {
      if (++starts === 1) return first.promise;
      return { openingStage: "launch", attemptId: "second" };
    }
    if (path === "login/open") return { opened: true, attemptId: args.attemptId };
    if (path === "login/cancel") return canceledReply.promise;
    if (path === "login/status") return { startIdSupported: true };
    return {};
  });

  const pending = view.startWindow(accountId);
  await flush();
  const canceled = view.ui.login[accountId];
  delete view.ui.login[accountId];
  const cancel = view.cancelWindow(accountId, canceled);
  await view.startWindow(accountId);
  const [oldStart, newStart] = view.calls.filter(({ path, args }) => path === "login/open" && args.background);
  assert.notEqual(oldStart.args.startId, newStart.args.startId);
  assert.equal(newStart.args.replaceAttemptId, oldStart.args.startId);
  assert.equal(view.ui.login[accountId].attemptId, "second");
  assert.deepEqual(view.calls.filter(({ path }) => path === "login/cancel").map(({ args }) => args.attemptId), [oldStart.args.startId]);
  first.resolve({ openingStage: "queue", attemptId: "first" });
  canceledReply.resolve({ canceled: true });
  await Promise.all([pending, cancel]);
  assert.equal(view.ui.login[accountId].attemptId, "second");
});

test("新版网页遇到旧版发布机时提示更新，只发只读探测", async () => {
  const view = harness(async () => ({ state: "idle", openingState: "idle" }));
  await view.startWindow(accountId);
  await view.retry();
  assert.match(view.ui.login[accountId].text, /发布机版本较旧，请更新后重试/);
  assert.deepEqual(view.calls.map(({ path }) => path), ["login/status", "login/status"]);
});

test("旧发布机拒绝后台探测时提示更新，连接失败时提示检查发布机", async () => {
  for (const [code, hint] of [["bad_request", /发布机版本较旧/], [undefined, /连不上发布机/]]) {
    const view = harness(async () => { throw Object.assign(new Error("请求失败"), { code }); });
    await view.startWindow(accountId);
    assert.match(view.ui.login[accountId].text, hint);
    assert.deepEqual(view.calls.map(({ path }) => path), ["login/status"]);
  }
});

test("探测期间取消或超时后，迟到的响应不会打开窗口", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  for (const action of ["cancel", "timeout"]) {
    const probe = Promise.withResolvers();
    const view = harness(async () => probe.promise);
    const pending = view.startWindow(accountId);
    if (action === "cancel") {
      const login = view.ui.login[accountId];
      delete view.ui.login[accountId];
      await view.cancelWindow(accountId, login);
    } else {
      t.mock.timers.tick(60_000);
      assert.match(view.ui.login[accountId].text, /连接发布机超时/);
    }
    probe.resolve({ startIdSupported: true });
    await pending;
    assert.deepEqual(view.calls.map(({ path }) => path), ["login/status"]);
  }
});

test("打开期间连点两次只发一次后台打开请求", async () => {
  const probe = Promise.withResolvers();
  const view = harness(async (path) => {
    if (path === "login/status") return probe.promise;
    return { opened: true, attemptId: "first" };
  });
  const pending = view.startWindow(accountId);
  await view.startWindow(accountId);
  probe.resolve({ startIdSupported: true });
  await pending;
  assert.deepEqual(view.calls.map(({ path }) => path), ["login/status", "login/open"]);
});

test("刷新从 status 恢复当前标识和剩余时限，不重新开始打开", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const opened = Promise.withResolvers();
  const view = harness(async (path) => {
    if (path === "login/status") return { openingState: "opening", openingStage: "page", attemptId: "same", remainingMs: 4000, startIdSupported: true };
    if (path === "login/open") return opened.promise;
    return {};
  }, [accountId]);
  await view.restoreWindows();
  await flush();
  assert.equal(view.ui.login[accountId].attemptId, "same");
  assert.equal(view.calls.some(({ path, args }) => path === "login/open" && args.background), false);
  t.mock.timers.tick(4000);
  assert.match(view.ui.login[accountId].text, /打开登录页.*重试/);
  opened.resolve({ opened: true });
  await flush();
});
