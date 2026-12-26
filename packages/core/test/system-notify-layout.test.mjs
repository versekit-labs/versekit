// ACC-layout-15：系统 · 通知重排：接好了不标状态，三类通知开关调 channel.settings，
// 没接好与发不出去各有提示和主按钮，断开与重新接在「⋯」里且断开前二次确认。
// 离线运行，不碰任何真实平台。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const pub = (file) => readFileSync(new URL(`../../web/public/${file}`, import.meta.url), "utf8");
const settle = () => new Promise((r) => setTimeout(r, 15));

const OK_FS = () => ({
  state: "ok",
  installed: true,
  configured: true,
  authorized: true,
  bound: true,
  skipped: false,
  kinds: { confirm: true, issue: true, daily: true },
  lastOkAt: Date.now() - 120e3,
  failure: null,
  create: { running: false, url: null, qr: null, error: null },
  subscription: { subscribed: true, url: null },
});

async function openNotify({
  fs = OK_FS(),
  onPost = null,
  tab = "notify",
  egress = { paused: [], lines: [], notes: [] },
} = {}) {
  const requests = [];
  const mainEvents = {};
  const docEvents = {};
  const toasts = [];
  let html = "";
  let focused = null;

  const main = {
    get innerHTML() { return html; },
    set innerHTML(v) { html = v; },
    addEventListener(type, fn) { (mainEvents[type] ??= []).push(fn); },
    contains: () => false,
    querySelector: (sel) => ({ focus() { focused = sel; } }),
    querySelectorAll: () => [],
  };
  const document = {
    activeElement: null,
    readyState: "complete",
    documentElement: {},
    getElementById: (id) => (id === "main" ? main : null),
    addEventListener(type, fn) { (docEvents[type] ??= []).push(fn); },
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const window = { addEventListener() {} };
  const context = vm.createContext({
    window,
    document,
    history: { state: null, replaceState(s) { this.state = s; } },
    URLSearchParams,
    location: { search: "", hash: `#tab=${tab}`, reload() {}, replace() {} },
    CSS: { escape: (s) => s },
    MutationObserver: class { observe() {} },
    Date,
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
    clearTimeout,
    setInterval: (fn, ms) => setInterval(fn, ms).unref(),
    clearInterval,
    async fetch(path, { method = "GET", body } = {}) {
      const args = body ? JSON.parse(body) : undefined;
      requests.push({ method, path, args });
      const ok = (data) => ({ ok: true, status: 200, json: async () => structuredClone(data) });
      const fail = (message, status = 400) => ({ ok: false, status, json: async () => ({ ok: false, error: { message } }) });
      if (path === "/api/bootstrap") return ok({ current: { id: "g1", name: "AssureLane" }, groups: [{ id: "g1", name: "AssureLane" }], accounts: [] });
      if (path.startsWith("/api/accounts?")) return ok({ accounts: [] });
      if (path === "/api/platforms") return ok({ platforms: [] });
      if (path.startsWith("/api/machine")) return ok({ online: true, name: "演示发布机" });
      if (path === "/api/today") return ok({ awaiting: [], problems: [], others: [] });
      if (path === "/api/components") return ok({ components: [{ name: "lark-cli", installed: true }] });
      if (path === "/api/cloud/status") return ok({ loggedIn: true, email: "demo@example.com", role: "executor", relayEnabled: true, reachable: true });
      if (path === "/api/relay") return ok({ configured: false, failures: [], downloading: [], recent: [] });
      if (path === "/api/update") return ok({ version: "0.3.9" });
      if (method === "GET" && path.startsWith("/api/egress")) return ok(egress);
      if (path.startsWith("/api/plan")) return ok({ group: { id: "g1", name: "AssureLane" }, isDefault: true, rows: [], groupPlatforms: [], installedPlatforms: [], rules: [] });
      if (path === "/api/login-check/time") return ok({ time: "09:00" });
      if (method === "GET" && path === "/api/channels/feishu/status") return ok(typeof fs === "function" ? fs() : fs);
      if (method === "POST" && onPost) {
        const res = await onPost(path, args);
        if (res) return res.error ? fail(res.error) : ok(res);
      }
      return ok({});
    },
  });

  vm.runInContext(pub("api.js"), context);
  vm.runInContext(pub("panel.js"), context);
  window.VKShell = {
    toast: (m) => toasts.push(m),
    refreshHealth() {},
    retryRead: (fn) => fn(),
    showReconnect() {},
  };
  await vm.runInContext(pub("system.html").match(/<script>\s*([\s\S]+?)<\/script>/)[1], context);
  await settle();

  const click = async (dataset, attrs = {}) => {
    const btn = { dataset, getAttribute: (k) => attrs[k] ?? null };
    const target = { closest: () => btn };
    for (const fn of mainEvents.click ?? []) await fn({ target, preventDefault() {}, stopPropagation() {} });
    await settle();
  };
  const docClickOutside = async () => {
    for (const fn of docEvents.click ?? []) await fn({ target: { closest: () => null } });
    await settle();
  };
  const docKeydown = async (key) => {
    for (const fn of docEvents.keydown ?? []) await fn({ key });
    await settle();
  };

  return {
    get html() { return html; },
    get focused() { return focused; },
    requests,
    toasts,
    click,
    docClickOutside,
    docKeydown,
  };
}

test("ACC-egress-hold-03 系统页区分查不到、上次位置和平时位置，继续暂停并禁用确认按钮", async () => {
  const held = {
    accountId: "acc1", platform: "douyin", paused: true, waiting: true,
    baseline: { country: "CN", countryName: "中国" }, now: null,
    lastKnown: { country: "JP", countryName: "日本" },
    locationUnknown: true, note: "这次没查到位置，先继续暂停。查到当前位置后才能确认用新位置。",
  };
  const egress = {
    paused: [held], pausedCount: 1, accounts: [held], lines: [],
    geoDb: { hasCity: false, error: "下载超时" },
    notices: [{ line: "cn", confirmationCode: null, accountPlaces: [],
      title: "国内平台先停发：现在查不到，上次在日本，平时在中国", detail: "", reason: held.note }],

  };
  const ui = await openNotify({
    tab: "devices", egress,
  });
  assert.match(ui.html, /现在查不到，上次在日本，平时在中国/);
  assert.match(ui.html, /这次没查到位置，先继续暂停。查到当前位置后才能确认用新位置/);
  assert.match(ui.html, /data-ipx="stay"[^>]* disabled/);
  assert.doesNotMatch(ui.html, /data-ipx="recheck"|再查一次/);
  assert.doesNotMatch(ui.html, /不会因为位置变了暂停发布|现在在 日本/);
  await ui.click({ ipx: "stay", ipLine: "cn" });
  assert.doesNotMatch(ui.html, /继续用新位置/);
});

test("ACC-layout-15：接好了不标状态标签，无表格；三类通知开关调 channel.settings；上一张卡片收进详情", async () => {
  let state = OK_FS();
  const ui = await openNotify({
    fs: () => state,
    onPost(path, args) {
      if (path === "/api/channels/feishu/settings") {
        state = { ...state, kinds: { ...state.kinds, ...args } };
        return { kinds: state.kinds };
      }
      if (path === "/api/channels/feishu/test") return { ok: true };
      return null;
    },
  });

  // 无表格、无「接好了」状态标签、无「发 / 不发」文字
  assert.doesNotMatch(ui.html, /<table\b|<thead\b|<tr\b/, "通知分段不用表格");
  assert.doesNotMatch(ui.html, /class="st\b|接好了/, "接好了不显示状态标签");
  assert.doesNotMatch(ui.html, /发\s*\/\s*不发|<input type="checkbox"/, "用和自动更新同款的 switch 控件");

  // 第一行：飞书 + 说明 + 发一张测试卡片 + ⋯（默认收起）
  assert.match(ui.html, /class="t">飞书<\/div><div class="say">要你确认的会发到手机上，在卡片上就能确认<\/div>/);
  assert.match(ui.html, /data-fs="test"[^>]*>发一张测试卡片<\/button>/);
  assert.match(ui.html, /data-fsmenu[^>]*aria-expanded="false"[^>]*aria-label="更多：重新接、不用飞书"/);
  assert.doesNotMatch(ui.html, /role="menuitem"/, "菜单默认收起");

  // 三类通知各一个开关（role="switch"，.pub-switch）
  assert.match(ui.html, /class="pub-switch" role="switch" aria-checked="true" aria-label="要你确认的" data-fson="confirm"/);
  assert.match(ui.html, /class="pub-switch" role="switch" aria-checked="true" aria-label="出了问题的" data-fson="issue"/);
  assert.match(ui.html, /class="pub-switch" role="switch" aria-checked="true" aria-label="每天的结果" data-fson="daily"/);

  // 「上一张卡片」默认收进 <details class="pub-more">
  assert.match(ui.html, /<details class="pub-more"><summary id="fs-details" data-fsdetails>详情<\/summary><dl class="pub-kv"><dt>上一张卡片<\/dt>/);
  await ui.click({ fsdetails: "" });
  assert.match(ui.html, /<details class="pub-more" open>/);

  // 底部链接保留
  assert.match(ui.html, /href="feishu\.html">看飞书卡片长什么样<\/a>/);

  // 点击三类开关分别调用 POST /api/channels/feishu/settings
  await ui.click({ fson: "confirm" }, { "aria-checked": "true" });
  assert.deepEqual(ui.requests.find((r) => r.path === "/api/channels/feishu/settings")?.args, { confirm: false });
  assert.match(ui.html, /aria-checked="false" aria-label="要你确认的" data-fson="confirm"/);
  assert.match(ui.html, /已关闭，确认只在网页的「今天」里做/);

  await ui.click({ fson: "issue" }, { "aria-checked": "true" });
  assert.deepEqual(ui.requests.filter((r) => r.path === "/api/channels/feishu/settings").at(-1)?.args, { issue: false });
  assert.match(ui.html, /aria-checked="false" aria-label="出了问题的" data-fson="issue"/);

  await ui.click({ fson: "daily" }, { "aria-checked": "true" });
  assert.deepEqual(ui.requests.filter((r) => r.path === "/api/channels/feishu/settings").at(-1)?.args, { daily: false });
  assert.match(ui.html, /aria-checked="false" aria-label="每天的结果" data-fson="daily"/);

  await ui.click({ fson: "confirm" }, { "aria-checked": "false" });
  assert.deepEqual(ui.requests.filter((r) => r.path === "/api/channels/feishu/settings").at(-1)?.args, { confirm: true });
  assert.match(ui.html, /aria-checked="true" aria-label="要你确认的" data-fson="confirm"/);

  // 发一张测试卡片
  await ui.click({ fs: "test" });
  assert.ok(ui.requests.some((r) => r.method === "POST" && r.path === "/api/channels/feishu/test"));
});

test("ACC-layout-15：断开与重新接在「⋯」里，断开前有行内二次确认，取消不解绑", async () => {
  let state = OK_FS();
  const ui = await openNotify({
    fs: () => state,
    onPost(path) {
      if (path === "/api/channels/feishu/unbind") {
        state = { ...state, state: "off", bound: false, skipped: true };
        return { removed: 1 };
      }
      if (path === "/api/channels/feishu/app/create") {
        state = { ...state, state: "qr", create: { running: true, qr: "data:image/png;base64,AA", url: "https://feishu.invalid/qr", error: null } };
        return { running: true };
      }
      return null;
    },
  });

  // 打开「⋯」菜单，含「重新接」和「断开飞书」
  await ui.click({ fsmenu: "" });
  assert.match(ui.html, /role="menuitem" data-fs="connect"[^>]*>重新接<\/button>/);
  assert.match(ui.html, /role="menuitem" class="bad" data-fs="drop"[^>]*>断开飞书<\/button>/);

  // 按 Escape 收起菜单并将焦点交回按钮
  await ui.docKeydown("Escape");
  assert.doesNotMatch(ui.html, /role="menuitem"/);
  assert.equal(ui.focused, "[data-fsmenu]");

  // 再次打开并点击外部收起
  await ui.click({ fsmenu: "" });
  assert.match(ui.html, /role="menuitem"/);
  await ui.docClickOutside();
  assert.doesNotMatch(ui.html, /role="menuitem"/);

  // 点「断开飞书」→ 行内二次确认（此时尚未调用 unbind）
  await ui.click({ fsmenu: "" });
  await ui.click({ fs: "drop" });
  assert.equal(ui.requests.filter((r) => r.path === "/api/channels/feishu/unbind").length, 0);
  assert.match(ui.html, /断开后不再往飞书发卡片/);
  assert.match(ui.html, /data-fs="keep"[^>]*>取消<\/button>/);
  assert.match(ui.html, /data-fs="drop-ok"[^>]*>断开<\/button>/);

  // 点「取消」不解绑
  await ui.click({ fs: "keep" });
  assert.doesNotMatch(ui.html, /断开后不再往飞书发卡片/);
  assert.equal(ui.requests.filter((r) => r.path === "/api/channels/feishu/unbind").length, 0);

  // 点「断开飞书」→「断开」才调 unbind，页面切到不用飞书
  await ui.click({ fsmenu: "" });
  await ui.click({ fs: "drop" });
  await ui.click({ fs: "drop-ok" });
  assert.equal(ui.requests.filter((r) => r.path === "/api/channels/feishu/unbind").length, 1);
  assert.match(ui.html, /已选不用飞书/);
});

test("ACC-layout-15 / ACC-sysfix-07：卡片发不出去时重发测试卡，发成功后清除失败提示", async () => {
  let state = { ...OK_FS(), state: "bad", failure: { at: Date.now() - 60e3, reason: "飞书授权失效了" } };
  const auth = await openNotify({
    fs: () => state,
    onPost(path) {
      if (path === "/api/channels/feishu/test") {
        state = { ...OK_FS(), lastOkAt: Date.now() };
        return { ok: true };
      }
      return null;
    },
  });
  assert.doesNotMatch(auth.html, /<table\b/);
  assert.match(auth.html, /class="note pub-note bad"[\s\S]*卡片发不出去：飞书授权失效了/);
  assert.match(auth.html, /class="btn pri" data-fs="test"[^>]*>再发一张试试<\/button>/);
  assert.match(auth.html, /class="btn" data-fs="connect"[^>]*>重新接<\/button>/);
  assert.doesNotMatch(auth.html, /class="st bad">发不出去/);
  // 下方保留三类开关
  assert.match(auth.html, /data-fson="confirm"/);
  assert.match(auth.html, /data-fson="issue"/);
  assert.match(auth.html, /data-fson="daily"/);
  await auth.click({ fs: "test" });
  assert.ok(auth.requests.some((r) => r.method === "POST" && r.path === "/api/channels/feishu/test"));
  assert.doesNotMatch(auth.html, /卡片发不出去|飞书授权失效了/);
  assert.match(auth.html, /data-fs="test"[^>]*>发一张测试卡片/);

  // 网络原因：只给「再发一张试试」并保留自动重发说明。
  const net = await openNotify({
    fs: {
      ...OK_FS(),
      state: "bad",
      failure: { at: Date.now() - 60e3, reason: "发布机连不上飞书，可能是网络断了" },
    },
  });
  assert.match(net.html, /卡片发不出去：发布机连不上飞书，可能是网络断了/);
  assert.match(net.html, /网络恢复后会自动重发，不用重新接/);
  assert.match(net.html, /class="btn pri" data-fs="test"[^>]*>再发一张试试<\/button>/);
  assert.doesNotMatch(net.html, /data-fs="connect"/);
});

test("ACC-layout-15：没接好各态（还差一次扫码 / 首次没接 / 不用飞书 / 缺组件 / 差一步 / 离线）统一去表格", async () => {
  // 1) 还差一次扫码（half）
  let halfState = { ...OK_FS(), state: "none", configured: true, bound: false };
  const half = await openNotify({
    fs: () => halfState,
    onPost(path) {
      if (path === "/api/channels/feishu/skip") { halfState = { ...halfState, state: "off", skipped: true }; return { skipped: true }; }
      return null;
    },
  });
  assert.doesNotMatch(half.html, /<table\b/);
  assert.match(half.html, /class="note pub-note wait"[\s\S]*飞书还差一次扫码/);
  assert.match(half.html, /class="btn pri" data-fs="connect"[^>]*>扫码接上<\/button>/);
  assert.match(half.html, /data-fsmenu[^>]*aria-label="更多：不用飞书"/);
  await half.click({ fsmenu: "" });
  assert.match(half.html, /role="menuitem" data-fs="off"[^>]*>不用飞书<\/button>/);
  await half.click({ fs: "off" });
  assert.ok(half.requests.some((r) => r.method === "POST" && r.path === "/api/channels/feishu/skip"));
  assert.match(half.html, /已选不用飞书/);

  // 2) 首次没接
  const fresh = await openNotify({ fs: { ...OK_FS(), state: "none", configured: false, bound: false } });
  assert.doesNotMatch(fresh.html, /<table\b/);
  assert.match(fresh.html, /还没接飞书/);
  assert.match(fresh.html, /class="btn pri" data-fs="connect"[^>]*>接飞书<\/button>/);

  // 3) 缺飞书组件（已绑定与未绑定）
  const missBound = await openNotify({ fs: { ...OK_FS(), state: "missing", installed: false, bound: true,
    failure: { at: Date.now(), reason: "发布机上还没有飞书组件" } } });
  assert.doesNotMatch(missBound.html, /<table\b/);
  assert.match(missBound.html, /发布机上还没有飞书组件/);
  assert.match(missBound.html, /class="btn pri" data-fs="connect"[^>]*>恢复飞书<\/button>/);
  assert.doesNotMatch(missBound.html, /到「这台发布机」里点「安装」|data-component=/);

  // 4) 差一步：去飞书里开通
  const sub = await openNotify({ fs: { ...OK_FS(), state: "sub", subscription: { subscribed: false, url: "https://open.feishu.cn/sub" } } });
  assert.doesNotMatch(sub.html, /<table\b/);
  assert.match(sub.html, /飞书还差一步：让卡片上的按钮能点/);
  assert.match(sub.html, /class="btn pri" href="https:\/\/open\.feishu\.cn\/sub"[^>]*>去飞书里开通<\/a>/);
  await sub.click({ fsmenu: "" });
  assert.match(sub.html, /role="menuitem" data-fs="drop-ok"[^>]*>先不接了<\/button>/);

  // 5) 离线模式
  const offline = await openNotify({ fs: { offline: true, state: "offline", ready: "离线模式，不连飞书" } });
  assert.doesNotMatch(offline.html, /<table\b/);
  assert.match(offline.html, /离线模式，不连飞书/);
  assert.doesNotMatch(offline.html, /接好了|发一张测试卡片/);
});
