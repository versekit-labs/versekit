import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const panelSrc = readFileSync(new URL("../public/panel.js", import.meta.url), "utf8");
const todaySrc = readFileSync(new URL("../public/today.html", import.meta.url), "utf8").match(/<script>([\s\S]*?)<\/script>/)[1];

function work(id, platforms) {
  return {
    workId: id,
    title: id,
    cuts: [{
      cutId: `cut-${id}`,
      publishes: platforms.map((platform) => ({
        publishId: `${id}-${platform}`, platform, state: "pending_confirm",
      })),
    }],
  };
}

const old = work("old", ["bilibili", "douyin", "tiktok-api"]);
const current = work("current", ["bilibili"]);
const problem = { workId: "old", publishId: "old-failed", platform: "youtube", state: "failed" };
const nextTurn = () => new Promise(setImmediate);

async function render({ awaiting, problems = [], staleWorkIds = [] }) {
  const listeners = [];
  const main = {
    innerHTML: "",
    addEventListener(type, handler) { if (type === "click") listeners.push(handler); },
    querySelector: () => null,
  };
  const calls = [];
  const toasts = [];
  const dialog = {
    open: false,
    showModal() { this.open = true; },
    close() { this.open = false; },
  };
  const data = { awaiting, problems, staleWorkIds, results: [{
    workId: "recent", workTitle: "最近发出的作品", platform: "bilibili", multiple: 3,
  }] };
  const window = {
    addEventListener() {},
    VK: {
      ready: async () => {},
      current: () => ({ name: "演示组" }),
      works: async () => ({ works: [] }),
      today: async () => data,
      request: async () => ({}),
      publishNow: async (id) => { calls.push(["now", id]); },
      settleWork: async (id) => {
        calls.push(["settle", id]);
        data.awaiting = data.awaiting.filter((row) => row.workId !== id);
        data.problems = data.problems.filter((row) => row.workId !== id);
        data.staleWorkIds = data.staleWorkIds.filter((workId) => workId !== id);
        return { canceled: ["a", "b"], editsCleared: [], running: [] };
      },
    },
    VKShell: {
      retryRead: (read) => read(),
      subscribeStream() {},
      watchPublishes() {},
      toast: (message) => toasts.push(message),
    },
  };
  const document = {
    getElementById: () => main,
    addEventListener() {},
  };
  const sandbox = vm.createContext({ window, document, console, MutationObserver: class { observe() {} } });
  vm.runInContext(panelSrc, sandbox);
  await vm.runInContext(todaySrc, sandbox);

  const clickWorkAction = async (dataset) => {
    listeners[0]({ target: { closest: () => ({
      dataset,
      closest: (selector) => selector === "[data-task]" ? { querySelector: () => dialog } : dialog.open ? dialog : null,
    }) } });
    await nextTurn();
  };
  return { main, calls, toasts, dialog, clickWorkAction };
}

test("ACC-today-stale-02 旧作品把现在就发放进菜单，先核对发往平台并提醒重复", async () => {
  const { main, calls, dialog, clickWorkAction } = await render({
    awaiting: [old], problems: [problem], staleWorkIds: ["old"],
  });
  assert.match(main.innerHTML, /这个已经发过了吗？/);
  assert.match(main.innerHTML, /<button class="btn" type="button" data-settle-work="old">都处理完了/);
  assert.match(main.innerHTML, /<summary class="more"[^>]*>⋯<\/summary><div class="more-pop"><button class="more-item"[^>]+data-confirm="old" data-mode="now">现在就发/);
  assert.doesNotMatch(main.innerHTML, /确认，按时间发/);
  assert.match(main.innerHTML, /去设置/);
  assert.match(main.innerHTML, /再试一次/);

  const confirmation = main.innerHTML.match(/<dialog[^>]*>(.*?)<\/dialog>/)[1];
  assert.match(confirmation, /B站/);
  assert.match(confirmation, /抖音/);
  assert.match(confirmation, /已.*发过.*重复/);
  assert.doesNotMatch(confirmation, /TikTok|YouTube/);
  assert.match(confirmation, /<form method="dialog"><button class="btn" autofocus>取消/);
  assert.equal(dialog.open, false);
  await clickWorkAction({ staleSend: "old" });
  assert.deepEqual(calls, []);

  await clickWorkAction({ confirm: "old", mode: "now" });
  assert.equal(dialog.open, true);
  assert.deepEqual(calls, []);
  dialog.close();
  assert.deepEqual(calls, []);

  await clickWorkAction({ confirm: "old", mode: "now" });
  await clickWorkAction({ staleSend: "old" });
  assert.equal(dialog.open, false);
  assert.deepEqual(calls, [["now", "old-douyin"], ["now", "old-bilibili"]]);
});

test("ACC-today-stale-02 都处理完了直接执行现有作品操作", async () => {
  const { main, calls, dialog, toasts, clickWorkAction } = await render({ awaiting: [old], staleWorkIds: ["old"] });
  await clickWorkAction({ settleWork: "old" });
  assert.deepEqual(calls, [["settle", "old"]]);
  assert.equal(dialog.open, false);
  assert.deepEqual(toasts, ["已收起 2 条，作品页里可以逐条恢复"]);
  assert.doesNotMatch(main.innerHTML, /早就过期的作品/);
});

test("ACC-today-stale-03 只有旧作品时，上面是空态，旧作品默认收起并排在最后", async () => {
  const { main } = await render({ awaiting: [old], problems: [problem], staleWorkIds: ["old"] });
  assert.match(main.innerHTML, /今天没有要你处理的/);
  assert.match(main.innerHTML, /最近发的[\s\S]*<details[^>]+data-stale-works><summary[^>]*>早就过期的作品（1）<\/summary>[\s\S]*data-task="old"/);
});

test("ACC-today-stale-03 当期待办和旧作品各在一处且只有一个深色按钮", async () => {
  const { main } = await render({ awaiting: [old, current], staleWorkIds: ["old"] });
  assert.doesNotMatch(main.innerHTML, /今天没有要你处理的/);
  assert.match(main.innerHTML, /data-task="current"[\s\S]*data-stale-works[\s\S]*data-task="old"/);
  assert.equal((main.innerHTML.match(/class="btn pri"/g) ?? []).length, 1);
});

test("ACC-today-stale-03 没有旧作品时不显示折叠段", async () => {
  const { main } = await render({ awaiting: [current] });
  assert.doesNotMatch(main.innerHTML, /早就过期的作品/);
  assert.match(main.innerHTML, /确认，按时间发/);
});
