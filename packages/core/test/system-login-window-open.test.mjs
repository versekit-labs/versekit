import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../../web/public/system.html", import.meta.url), "utf8");
const windowSource = source.slice(source.indexOf("  const WINDOW_OPEN_MS"), source.indexOf("  async function startLogin"));
const accountId = "acc_login";

function harness(post, remembered = []) {
  const ui = { login: {} };
  const history = {
    state: { windowLogins: remembered },
    replaceState(state) { this.state = state; },
  };
  const calls = [];
  const api = runInNewContext(windowSource + "\n({ startWindow, cancelWindow, restoreWindows });", {
    ui, history, POLL_MS: 1000, AbortController, setTimeout, clearTimeout, setInterval, clearInterval,
    QR_HINT: "", accPath: (_id, path) => path, acc: () => ({ platform: "shipinhao" }),
    draw() {}, startPoll() {}, stopPoll() {},
    post(path, args, signal) {
      calls.push({ path, args });
      return post(path, args, signal);
    },
  });
  return { ...api, ui, calls };
}

const flush = () => new Promise(setImmediate);

test("ACC-login-open-01 页面点开后最多等 60 秒，提示排队阶段与重试", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const opened = Promise.withResolvers();
  const view = harness(async (path, args) => {
    if (path === "login/open" && args.background) return { openingStage: "queue", attemptId: "first" };
    if (path === "login/open") return opened.promise;
    if (path === "login/status") return { openingStage: "queue", attemptId: "first" };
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
  opened.resolve({ opened: true });
  await attempt;
  assert.equal(view.ui.login[accountId].step, "windowfail");
});

test("标识还未返回时取消，收到标识后仅取消旧会话，再重试", async () => {
  const first = Promise.withResolvers();
  let starts = 0;
  const view = harness(async (path, args) => {
    if (path === "login/open" && args.background) {
      if (++starts === 1) return first.promise;
      return { openingStage: "launch", attemptId: "second" };
    }
    if (path === "login/open") return { opened: true, attemptId: args.attemptId };
    return {};
  });

  const pending = view.startWindow(accountId);
  await flush();
  const canceled = view.ui.login[accountId];
  delete view.ui.login[accountId];
  const cancel = view.cancelWindow(accountId, canceled);
  const retry = view.startWindow(accountId);
  assert.equal(view.calls.some(({ path }) => path === "login/cancel"), false);
  first.resolve({ openingStage: "queue", attemptId: "first" });
  await Promise.all([pending, cancel, retry]);
  assert.deepEqual(view.calls.filter(({ path }) => path === "login/cancel").map(({ args }) => args.attemptId), ["first"]);
  assert.equal(view.ui.login[accountId].attemptId, "second");
});

test("刷新从 status 恢复当前标识和剩余时限，不重新开始打开", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const opened = Promise.withResolvers();
  const view = harness(async (path) => {
    if (path === "login/status") return { openingState: "opening", openingStage: "page", attemptId: "same", remainingMs: 4000 };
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
