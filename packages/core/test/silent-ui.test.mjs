import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import vm from "node:vm";

const source = (file) => readFileSync(new URL(`../../web/public/${file}`, import.meta.url), "utf8");
const settle = () => new Promise(setImmediate);
const clock = () => Date.now();
const reject = (message, code) => ({ ok: false, error: { message, code } });
const conflict = () => reject("这支成片刚在别处改过", "E_REV_CONFLICT");

async function openPage(page, routes, hash = "", {
  deferReady = false,
  tkBox,
  localStorage,
  history = { state: null, replaceState(state) { this.state = state; } },
} = {}) {
  const requests = [];
  const observers = [];
  const pageEvents = {};
  const documentEvents = {};
  const elements = new Map();
  const toasts = [];
  let html = "";
  const element = (selector) => {
    if (!elements.has(selector)) {
      const attr = /^\[([^\[\]]+)\]$/.exec(selector)?.[1];
      const tag = attr ? html.match(new RegExp(`<[^>]+ ${attr}(?:[ >])[^>]*>`))?.[0] ?? "" : "";
      elements.set(selector, {
        innerHTML: "", textContent: "", dataset: {},
        disabled: / disabled(?:\s|>)/.test(tag), hidden: / hidden(?:\s|>)/.test(tag),
        classList: { toggle() {} }, focus() {},
        addEventListener() {},
        querySelector: element, querySelectorAll: () => [],
      });
      if (selector === "[data-reconnecting]") {
        elements.get(selector).textContent = html.match(/data-reconnecting>([^<]*)/)?.[1] ?? "";
      }
    }
    return elements.get(selector);
  };
  const main = {
    get innerHTML() { return html; },
    set innerHTML(value) {
      html = value;
      elements.clear();
      queueMicrotask(() => observers.forEach((notify) => notify([])));
    },
    addEventListener(type, listener) { pageEvents[type] = listener; },
    querySelector(selector) {
      if (selector === "[data-reconnecting]" && !html.includes("data-reconnecting")) return null;
      if (selector.includes("[data-action-controls]:disabled") &&
          !html.includes("<form data-review-form") &&
          !/<dialog[^>]*data-stale-confirm-dialog[^>]* open/.test(html) &&
          !/<fieldset data-action-controls[^>]* disabled/.test(html)) return null;
      return element(selector);
    },
    querySelectorAll: () => [],
  };
  const document = {
    readyState: "loading",
    getElementById: (id) => id === "main" ? main : page === "works" ? element("#" + id) : null,
    addEventListener(type, listener) { (documentEvents[type] ??= []).push(listener); },
    querySelector(selector) {
      if (selector === "[data-ed-root]" && html.includes("data-ed-root") || selector === ".legend" && page === "works") return element(selector);
      if (tkBox && selector === `[data-tk="${tkBox.dataset.tk}"]`) return tkBox;
      return null;
    },
    querySelectorAll: (selector) => tkBox && selector === "[data-tk]:not([data-tk-ready])" ? [tkBox] : [],
    documentElement: {},
  };
  const window = { addEventListener() {} };
  const streams = [];
  let reloads = 0;
  const context = vm.createContext({
    window, document, history, URLSearchParams, location: { search: "?id=w1", hash, reload() { reloads++; } },
    EventSource: class { constructor(path) { this.path = path; streams.push(this); } },
    CSS: { escape: (value) => value },
    Date, setInterval, clearInterval, setTimeout, clearTimeout, localStorage,
    MutationObserver: class { constructor(notify) { observers.push(notify); } observe() {} },
    async fetch(path, { method, body }) {
      const args = body ? JSON.parse(body) : undefined;
      requests.push({ method, path, args });
      const route = routes[`${method} ${path}`] ?? routes[path];
      const data = route ? await route(args) : path === "/api/bootstrap"
        ? { current: { id: "g1", name: "演示组" }, groups: [{ id: "g1", name: "演示组" }] }
        : reject("找不到请求");
      return { ok: data.ok !== false, json: async () => structuredClone(data) };
    },
  });
  for (const file of ["api.js", "shell.js", "panel.js"]) vm.runInContext(source(file), context);
  window.VKShell.toast = (message) => toasts.push(message);
  window.VKShell.refreshHealth = () => {};
  const ready = vm.runInContext(source(`${page}.html`).match(/<script>\s*([\s\S]+?)<\/script>/)[1], context);
  if (!deferReady) await ready;
  await settle();
  assert.doesNotMatch(html, /读不到(数据|这个作品|今天的待办)：/);
  const click = (dataset) => pageEvents.click({ target: { closest: () => ({ dataset }) } });
  const edit = (dataset) => {
    for (const listen of documentEvents.click) {
      listen({ target: { closest: (selector) => selector === "[data-ed]" ? { dataset } : null } });
    }
  };
  const scheduleNext = (id) => {
    for (const listen of documentEvents.click) {
      listen({ target: { closest: (selector) => selector === "[data-slot-publish]" ? { dataset: { slotPublish: id } } : null } });
    }
  };
  const input = (dataset, value, id) => {
    const event = { target: { dataset, value, id } };
    pageEvents.input?.(event);
    for (const listen of documentEvents.input ?? []) listen(event);
  };
  const domReady = () => documentEvents.DOMContentLoaded.forEach((listener) => listener());
  const frame = async (publishes, commit = "initial", status, egressRevision) => {
    assert.equal(streams.length, 1);
    assert.equal(streams[0].path, "/api/stream");
    streams[0].onmessage({ data: JSON.stringify({ build: { commit }, publishes, status, egressRevision }) });
    await settle();
  };
  return { main, click, edit, scheduleNext, input, element, requests, toasts, history, ready, domReady, frame, reloads: () => reloads };
}

function workFixture() {
  const work = { id: "w1", title: "一支成片", createdAt: clock(), cuts: [{
    id: "c1", rev: 1, title: "横屏",
    versions: [{ id: "v1", language: "中文", generic: { title: "原标题", body: "原正文", tags: [] } }],
    publishes: [{ id: "p1", platform: "bilibili", state: "pending_confirm", versionId: "v1", ownFields: [] }],
  }] };
  return { work, cut: work.cuts[0], routes: {
    "/api/works/w1": () => ({ work }),
    "/api/today": () => ({ awaiting: [{ workId: work.id, title: work.title, cuts: work.cuts }] }),
    "/api/works": () => ({ works: [] }),
  } };
}

test("ACC-flowfix-02：改已确认稿的时间才在底栏写新时间", async () => {
  const { routes, cut } = workFixture();
  const [draft] = cut.publishes;
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 20, 30);
  const date = [next.getFullYear(), next.getMonth() + 1, next.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
  Object.assign(draft, { state: "queued", scheduledAt: next.getTime() - 3600e3 });
  const ui = await openPage("work", routes);
  ui.edit({ ed: "start" });
  await settle();

  ui.input({ edf: "c", f: "body" }, "换正文");
  assert.match(ui.element("[data-efoot]").innerHTML, /改了 1 处/);
  assert.doesNotMatch(ui.element("[data-efoot]").innerHTML, /原来的时间|改到|还要你确认/);

  ui.input({ edf: "c", f: "body" }, "原正文");
  ui.edit({ ed: "open", arg: draft.id });
  ui.input({ edf: "at", id: draft.id }, `${date}T20:30`);
  assert.match(ui.element("[data-efoot]").innerHTML, /改了 1 处。B站改到明天 20:30，不用再确认。/);
  assert.doesNotMatch(ui.element("[data-efoot]").innerHTML, /原来的时间/);

  ui.input({ edf: "at", id: draft.id }, `${date}T19:30`);
  assert.match(ui.element("[data-efoot]").innerHTML, /还没有改动/);
});

test("ACC-flowfix-03：按这个时间发只送单条确认请求，并展示实际排上的时间", async () => {
  const { routes, cut } = workFixture();
  const [draft] = cut.publishes;
  draft.nowBlock = { reason: "先前建议的时间已过", nextAt: clock() - 60e3 };
  const now = new Date();
  const at = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 20, 30).getTime();
  routes["POST /api/publishes/approve"] = () => {
    Object.assign(draft, { state: "queued", scheduledAt: at, nowBlock: undefined });
    return { approved: [{ publishId: draft.id, scheduledAt: at }] };
  };
  const ui = await openPage("work", routes);
  assert.match(ui.main.innerHTML, /data-slot-publish="p1">按这个时间发/);

  ui.scheduleNext(draft.id);
  await settle();
  assert.deepEqual(ui.requests.filter((request) => request.method === "POST"), [
    { method: "POST", path: "/api/publishes/approve", args: { publishId: draft.id, when: "next_available" } },
  ]);
  assert.equal(ui.toasts.at(-1), "已排到 明天 20:30");
  assert.doesNotMatch(ui.main.innerHTML, /按这个时间发/);
});

test("ACC-silent-01 不同字段冲突自动合并，只重试本次改过的字段", async () => {
  const { routes, cut } = workFixture();
  const generic = cut.versions[0].generic;
  routes["/api/cuts/c1/edit"] = ({ rev, generic: patch }) => {
    if (rev !== cut.rev) return conflict();
    Object.assign(generic, patch);
    return { rev: ++cut.rev, publishes: [] };
  };
  const ui = await openPage("work", routes);
  ui.edit({ ed: "start" });
  await settle();
  ui.input({ edf: "c", f: "title" }, "我的标题");
  generic.body = "别处的新正文";
  cut.rev++;
  ui.edit({ ed: "save" });
  await settle();

  const saves = ui.requests.filter(({ path }) => path === "/api/cuts/c1/edit").map(({ args }) => args);
  assert.deepEqual(saves, [1, 2].map((rev) => ({ cutId: "c1", rev, language: "中文", generic: { title: "我的标题" } })));
  assert.deepEqual(generic, { title: "我的标题", body: "别处的新正文", tags: [] });
  assert.doesNotMatch(ui.main.innerHTML, /data-ed-root/);
});

for (const [choice, finalTitle] of [["keep-mine", "我的标题"], ["use-theirs", "别处的<标题>"]]) {
  test(`ACC-silent-01 同字段冲突在字段下选择 ${choice}，并保留其他改动`, async () => {
    const { routes, cut } = workFixture();
    const generic = cut.versions[0].generic;
    routes["/api/cuts/c1/edit"] = ({ rev, generic: patch }) => {
      if (rev !== cut.rev) return conflict();
      Object.assign(generic, patch);
      return { rev: ++cut.rev, publishes: [] };
    };
    const ui = await openPage("work", routes);
    ui.edit({ ed: "start" });
    await settle();
    ui.input({ edf: "c", f: "title" }, "我的标题");
    ui.input({ edf: "c", f: "body" }, "我的正文");
    generic.title = "别处的<标题>";
    cut.rev++;
    ui.edit({ ed: "save" });
    await settle();

    const title = ui.element('[data-cerr="title"]').innerHTML;
    assert.match(title, /这里刚在别处改成了「别处的&lt;标题&gt;」.*用我的.*用它的/);
    assert.doesNotMatch(ui.element('[data-cerr="body"]').innerHTML, /用我的/);
    assert.match(ui.element("[data-efoot]").innerHTML, /data-edit-error[^>]*>还没保存/);
    assert.match(ui.element("[data-efoot]").innerHTML, /data-ed="save" disabled/);
    assert.equal(ui.requests.filter(({ method }) => method === "POST").length, 1);

    ui.edit({ ed: choice, arg: JSON.stringify(["v1", null, "title"]) });
    await settle();
    ui.edit({ ed: "save" });
    await settle();
    assert.equal(generic.title, finalTitle);
    assert.equal(generic.body, "我的正文");
    assert.doesNotMatch(ui.main.innerHTML, /data-ed-root/);
  });
}

test("ACC-silent-01 重试又冲突时不继续自动覆盖，保留编辑并显示失败", async () => {
  const { routes, cut } = workFixture();
  routes["/api/cuts/c1/edit"] = () => { cut.rev++; return conflict(); };
  const ui = await openPage("work", routes);
  ui.edit({ ed: "start" });
  await settle();
  ui.input({ edf: "c", f: "title" }, "我的标题");
  ui.edit({ ed: "save" });
  await settle();
  assert.match(ui.element("[data-efoot]").innerHTML, /data-edit-error[^>]*>没保存成功.*再点一次/);
  assert.match(ui.main.innerHTML, /value="我的标题"/);
  assert.equal(ui.requests.filter(({ method }) => method === "POST").length, 2);
  assert.doesNotMatch(source("panel.js"), /\bed\.note\b/);
});

test("ACC-silent-01 普通保存失败时在编辑区显示原因，保留原输入", async () => {
  const { routes } = workFixture();
  routes["/api/cuts/c1/edit"] = () => reject("服务暂时不可用");
  const ui = await openPage("work", routes);
  ui.edit({ ed: "start" });
  await settle();
  ui.input({ edf: "c", f: "title" }, "我的标题");
  ui.edit({ ed: "save" });
  await settle();
  assert.match(ui.element("[data-efoot]").innerHTML, /data-edit-error[^>]*>没保存成功：服务暂时不可用/);
  assert.match(ui.main.innerHTML, /value="我的标题"/);
  assert.match(ui.element("[data-efoot]").innerHTML, /data-ed="save" >保存改动/);
});

function systemRoutes() {
  const account = { id: "a1", platform: "xiaohongshu", display_name: "演示账号", state: "expired" };
  return {
    account,
    routes: {
      "/api/accounts?group=g1": () => ({ accounts: [account] }),
      "/api/platforms": () => ({ platforms: [{ platform: account.platform, qrLogin: { scanWith: "用小红书 App 扫", sms: true } }] }),
      "/api/machine?group=g1": () => ({ online: true, name: "演示发布机" }),
      "/api/today": () => ({ awaiting: [], problems: [] }),
      "/api/components": () => ({ components: [] }),
    },
  };
}

test("ACC-sysfix-06 进入账号分段后台检查，掉线才提示重登，失败一小时内不重试", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: new Date("2026-12-03T08:00:00Z") });
  const { routes } = systemRoutes();
  const old = clock() - 25 * 3600e3;
  const stale = { state: "ok", displayState: "unconfirmed", lastCheckedAt: old, last_ok_at: old };
  const rows = [
    { ...stale, id: "healthy", platform: "xiaohongshu" },
    { ...stale, id: "expired", platform: "douyin" },
    { ...stale, id: "network", platform: "shipinhao" },
    { ...stale, id: "new", platform: "bilibili", lastCheckedAt: null, last_ok_at: null },
  ];
  const data = new Map();
  const localStorage = { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
  routes["/api/accounts?group=g1"] = () => ({ accounts: rows });
  routes["/api/platforms"] = () => ({ platforms: rows.map(({ platform }) => ({ platform })) });
  let finishHealthy;
  routes["POST /api/accounts/healthy/check"] = async () => {
    await new Promise((resolve) => { finishHealthy = resolve; });
    Object.assign(rows[0], { displayState: "ok", lastCheckedAt: clock() });
    return { state: "ok" };
  };
  routes["POST /api/accounts/network/check"] = () => reject("连不上平台", "network");
  routes["POST /api/accounts/expired/check"] = () => {
    Object.assign(rows[1], { state: "expired", displayState: "expired", lastCheckedAt: clock() });
    return reject("登录过期", "auth");
  };
  for (const account of rows) routes[`/api/accounts/${account.id}`] = () => ({ account });

  const ui = await openPage("system", routes, "#tab=devices", { localStorage });
  const checks = (view) => view.requests.filter(({ path }) => path.endsWith("/check"));
  const row = (id) => ui.main.innerHTML.split('<div class="acc-item').find((part) => part.includes(`data-acc="${id}"`));
  assert.deepEqual(checks(ui), []);
  await ui.click({ tab: "accounts" });
  await settle();
  assert.doesNotMatch(row("healthy"), /待确认|要重新登录|data-login/);
  assert.doesNotMatch(row("network"), /待确认|要重新登录|data-login|dot bad/);
  assert.match(row("new"), /还没登录.*data-login="new">登录/s);
  assert.match(row("expired"), /要重新登录.*data-login="expired">重新登录/s);
  assert.match(ui.main.innerHTML, /有 1 件事要处理.*>账号 1</s);
  finishHealthy();
  await settle();
  assert.doesNotMatch(row("healthy"), /待确认|要重新登录|data-login/);
  assert.equal(checks(ui).length, 3);

  const reload = await openPage("system", routes, "", { localStorage });
  assert.deepEqual(checks(reload), []);
  t.mock.timers.tick(3600e3);
  await settle();
  const later = await openPage("system", routes, "", { localStorage });
  assert.deepEqual(checks(later).map(({ path }) => path), ["/api/accounts/network/check"]);
});

test("ACC-sysfix-09 / 06 手机确认后收起二维码，保存成功后账号无需再处理", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { account, routes } = systemRoutes();
  Object.assign(account, { state: "ok", displayState: "unconfirmed", lastCheckedAt: null, last_ok_at: null });
  let confirmed = false;
  routes["POST /api/accounts/a1/login/qr"] = () => ({ mode: "qr", state: "waiting", qr: "data:image/png;base64,dGVzdA==" });
  routes["POST /api/accounts/a1/login/status"] = () => {
    if (!confirmed) return { mode: "qr", state: "pending", note: "已在手机上确认，正在进入创作平台…" };
    account.last_ok_at = clock();
    return { mode: "qr", state: "ok", persisted: true };
  };
  const ui = await openPage("system", routes, "#pollms=100");
  assert.match(ui.main.innerHTML, /还没登录/);
  await ui.click({ login: "a1" });
  await settle();
  assert.match(ui.main.innerHTML, /alt="登录二维码".*用小红书 App 扫这个码/s);
  t.mock.timers.tick(100);
  await settle();
  assert.match(ui.main.innerHTML, /已确认，正在保存登录…/);
  assert.doesNotMatch(ui.main.innerHTML, /登录二维码|用小红书 App 扫这个码/);
  confirmed = true;
  t.mock.timers.tick(100);
  await settle();
  assert.doesNotMatch(ui.main.innerHTML, /还没登录|待确认|正在保存登录|data-login="a1"/);
  assert.equal(ui.requests.some(({ path }) => path === "/api/accounts/a1/check"), false);
});

// ── ACC-layout-08：系统 · 这台发布机 ─────────────────────────────────────
const FORBIDDEN = /线路类型|机房|家庭或办公室线路|位置库|拉取|提交号|组件|biliup|lark-cli|\+aaaaaaa|\+bbbbbbb/;
/** 看得见的字：属性里的内部名字不算。 */
const visible = (html) => html.replace(/<[^>]+>/g, " ");

function publisherRoutes() {
  const { routes } = systemRoutes();
  const state = {
    update: { version: "0.9.1", display: "0.9.1+aaaaaaa", short: "aaaaaaa", auto: true, intervalHours: 6, lastCheckAt: clock(), lastCheck: { latestVersion: "0.9.1", up_to_date: true } },
    egress: { paused: [], notes: ["位置库说明"], probedAt: clock(), geoDb: { hasCity: true, cityDate: clock() }, source: "线路类型：IPinfo Lite",
      lines: [{ label: "海外平台", place: "美国 洛杉矶", ip: "192.0.2.7", datacenter: true }] },
    cloud: { state: "ok", loggedIn: true, email: "demo@example.com", role: "executor", relayEnabled: true, reachable: true },
    relay: { configured: true, url: "http://127.0.0.1:1", intervalMinutes: 5, connection: "ok", lastPullAt: clock(), downloading: [], pending: 0, failures: [], recent: [{ state: "ingested", title: "演示成片", at: clock() }] },
    components: [{ name: "biliup", installed: true, lockedVersion: "1.0", size: 5e6, source: "示例来源" }],
  };
  routes["GET /api/update"] = () => state.update;
  routes["/api/egress?group=g1"] = () => state.egress;
  routes["/api/cloud/status"] = () => state.cloud;
  routes["/api/relay"] = () => state.relay;
  routes["/api/components"] = () => ({ components: state.components });
  const open = (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    return openPage("system", routes, "#tab=devices");
  };
  return { state, routes, open };
}
const noticesOf = (html) => html.split('<div class="panel pub">')[0].split('class="note pub-note').slice(1);
const buttonsOf = (html) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);

test("ACC-direct-09 未启用中转时只显示直接传片指引", async (t) => {
  const { state, open } = publisherRoutes();
  state.cloud.relayEnabled = false;
  const ui = await open(t);
  assert.match(ui.main.innerHTML, /<dt>接收成片<\/dt><dd><span>两台电脑都装上 Tailscale、登录同一个 Hifabu 账号，就能直接传。<\/span><\/dd>/);
  assert.doesNotMatch(ui.main.innerHTML, /申请开通|还没开通|人工开通|通常一个工作日/);
  assert.equal(ui.requests.some(({ method }) => method === "POST"), false);
  state.cloud.relayEnabled = true;
  t.mock.timers.tick(30_000);
  await settle();
  assert.doesNotMatch(ui.main.innerHTML, /两台电脑都装上 Tailscale/);
  assert.match(ui.main.innerHTML, /正常 · 上次收到/);
});

test("ACC-sysfix-10 登录资料读不到时一个按钮依次退出和登录", async (t) => {
  const { routes, open } = publisherRoutes();
  routes["/api/cloud/status"] = () => reject("这台电脑上的 Hifabu 登录资料读不到了，重新登录一次就好", "cloud_credential_unreadable");
  routes["POST /api/cloud/logout"] = () => ({ state: "logged_out", loggedIn: false });
  routes["POST /api/cloud/login"] = () => ({ state: "waiting", url: "http://127.0.0.1/allow", code: "9812" });
  const ui = await open(t);
  assert.match(ui.main.innerHTML, /这台电脑上的 Hifabu 登录资料读不到了，重新登录一次就好/);
  assert.match(ui.main.innerHTML, /data-cloud-action="relogin"[^>]*>重新登录 Hifabu<\/button>/);
  assert.doesNotMatch(ui.main.innerHTML, /退出这台|data-cloud-action="login"/);
  await ui.click({ cloudAction: "relogin" });
  assert.deepEqual(ui.requests.filter(({ method }) => method === "POST").map(({ path }) => path), ["/api/cloud/logout", "/api/cloud/login"]);
  assert.match(ui.main.innerHTML, /核对码 <strong class="mono">9812<\/strong>/);
});

test("ACC-sysfix-11 最近一次检查更新失败只在详情显示时间，后续成功恢复最新", async (t) => {
  const { routes, state, open } = publisherRoutes();
  state.update.lastCheckAt -= 3600e3;
  state.update.lastCheckError = { at: clock() - 60e3, message: "连不上" };
  const ui = await open(t);
  let [summary, details] = ui.main.innerHTML.split('<details class="pub-more"');
  assert.doesNotMatch(summary, /已是最新|上次检查更新没连上/);
  assert.match(details, /^><summary.*上次检查更新没连上（[^）]+），会自动再试/s);
  await ui.click({ details: "" });
  assert.match(ui.main.innerHTML, /<details class="pub-more" open>/);
  routes["POST /api/update"] = () => { state.update.lastCheckAt = clock(); return {}; };
  await ui.click({ updcheck: "" });
  [summary, details] = ui.main.innerHTML.split('<details class="pub-more"');
  assert.match(summary, /已是最新/);
  assert.doesNotMatch(details, /上次检查更新没连上/);
});

test("ACC-sysfix-12 组件清单按 1、2、4 秒自动重读，仍失败可原位再读", async (t) => {
  const { routes, open } = publisherRoutes();
  let readable = false;
  routes["/api/components"] = () => readable ? { components: [] } : reject("暂时读不到");
  const ui = await open(t);
  const reads = () => ui.requests.filter(({ path }) => path === "/api/components").length;
  assert.equal(reads(), 1);
  assert.match(ui.main.innerHTML, /data-component-reload[^>]*>再读一次/);
  for (const [delay, count] of [[1000, 2], [2000, 3], [4000, 4]]) {
    t.mock.timers.tick(delay - 1);
    await settle();
    assert.equal(reads(), count - 1);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(reads(), count);
  }
  t.mock.timers.tick(8000);
  await settle();
  assert.equal(reads(), 4);
  assert.doesNotMatch(ui.main.innerHTML, /刷新页面|正在重读/);
  readable = true;
  await ui.click({ componentReload: "" });
  assert.equal(reads(), 5);
  assert.doesNotMatch(ui.main.innerHTML, /查不到发布机装得全不全/);
});

test("ACC-sysfix-12 组件清单读失败也能接入 B 站，安装后继续登录", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { routes } = systemRoutes();
  const account = { id: "b1", platform: "bilibili", display_name: "演示号", state: "ok", displayState: "unconfirmed", last_ok_at: null };
  let added = false;
  let installed = false;
  routes["/api/platforms"] = () => ({ platforms: [{ platform: "bilibili", ready: installed ? null : "B 站投稿组件未安装" }] });
  routes["/api/components"] = () => installed ? { components: [{ name: "biliup", installed: true }] } : reject("暂时读不到");
  routes["/api/accounts?group=g1"] = () => ({ accounts: added ? [account] : [] });
  routes["POST /api/accounts"] = ({ name }) => {
    assert.equal(name, "演示号");
    added = true;
    return { id: account.id };
  };
  routes["POST /api/components/biliup/install"] = () => { installed = true; return { installed }; };
  routes["POST /api/accounts/b1/login/status"] = () => ({ startIdSupported: true });
  routes["POST /api/accounts/b1/login/open"] = () => ({ mode: "browser-qrcode" });
  const ui = await openPage("system", routes);
  await ui.click({ addopen: "" });
  assert.match(ui.main.innerHTML, /data-component-reload[^>]*>再读一次/);
  ui.input({}, "演示号", "add-name");
  await ui.click({ add: "" });
  await settle();
  assert.match(ui.main.innerHTML, /这台发布机还没装B站的登录组件.*>现在装上<\/button>/s);
  assert.doesNotMatch(ui.main.innerHTML, /账号已登记但没法登录/);
  await ui.click({ component: "biliup", componentFlow: "login", id: "b1" });
  assert.deepEqual(ui.requests.filter(({ method }) => method === "POST").map(({ path }) => path),
    ["/api/accounts", "/api/components/biliup/install", "/api/accounts/b1/login/status", "/api/accounts/b1/login/open"]);
  assert.match(ui.main.innerHTML, /用 B 站 App 扫码并确认/);
});

test("ACC-layout-08 平时只有三行和收起的「详情」，页面上没有内部信息", async (t) => {
  const { open } = publisherRoutes();
  const ui = await open(t);
  const html = ui.main.innerHTML;
  assert.equal(noticesOf(html).length, 0);
  assert.equal([...html.matchAll(/class="pub-row"/g)].length, 3);
  assert.match(html, /这台发布机<\/div>.*demo@example\.com.*在线.*版本 0\.9\.1<\/div>.*已是最新.*检查更新.*自动更新.*有新版本时，在不发布的时候自己更新/s);
  assert.match(html, /<details class="pub-more"><summary[^>]*>详情<\/summary>/);
  assert.match(html, /网络位置<\/dt>.*美国 洛杉矶.*192\.0\.2\.7.*城市数据：.*DB-IP.*接收成片<\/dt>.*正常 · 上次收到「演示成片」.*登录的账号<\/dt>.*demo@example\.com.*退出这台/s);
  assert.doesNotMatch(html, /接入中转|断开中转/, "用 Hifabu 账号收片的机器没有旧接法");
  assert.doesNotMatch(visible(html), FORBIDDEN);
  assert.doesNotMatch(html, /<table\b/);
  await ui.click({ details: "" });
  assert.match(ui.main.innerHTML, /<details class="pub-more" open>/);
  assert.doesNotMatch(visible(ui.main.innerHTML), FORBIDDEN);
});

test("ACC-layout-08 有新版本：一条提示，「看更新了什么」「现在更新」", async (t) => {
  const { state, open } = publisherRoutes();
  state.update.lastCheck = { latestVersion: "0.9.2", up_to_date: false, notes: "新内容" };
  const ui = await open(t);
  const notes = noticesOf(ui.main.innerHTML);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /<b>有新版本 0\.9\.2<\/b>/);
  assert.deepEqual(buttonsOf(notes[0]), ["看更新了什么", "现在更新"]);
  assert.doesNotMatch(ui.main.innerHTML, /data-updcheck/);
  await ui.click({ notes: "" });
  assert.match(ui.main.innerHTML, /0\.9\.2 · 更新内容<\/b><div class="release-notes">新内容/);
});

test("ACC-outdated-04 版本行显示被挡期数和现在更新，拉取归零后提示消失", async (t) => {
  const { state, routes, open } = publisherRoutes();
  state.relay.waitingForPublisherUpdateCount = 2;
  routes["POST /api/update"] = () => ({ queued: true, message: "等这条发完就更新" });
  const ui = await open(t);
  const version = () => ui.main.innerHTML.split("版本 0.9.1</div>")[1].split("自动更新</div>")[0];
  assert.match(version(), /有 2 期新内容要更新后才能收.*data-updnow[^>]*>现在更新/s);
  assert.equal(noticesOf(ui.main.innerHTML).length, 0);
  await ui.click({ updnow: "" });
  await settle();
  assert.ok(ui.requests.some(({ method, path }) => method === "POST" && path === "/api/update"));
  assert.match(version(), /更新已排上/);
  assert.doesNotMatch(version(), /data-updnow/);

  state.relay.waitingForPublisherUpdateCount = 0;
  t.mock.timers.tick(30_000);
  await settle();
  assert.doesNotMatch(ui.main.innerHTML, /期新内容要更新后才能收/);
});

test("ACC-layout-08 更新在排队：只说等哪一条发完，没有按钮", async (t) => {
  const { state, open } = publisherRoutes();
  state.update.waiting = { message: "等抖音「演示号」这条发完就更新" };
  const ui = await open(t);
  const notes = noticesOf(ui.main.innerHTML);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /等抖音「演示号」这条发完就更新/);
  assert.deepEqual(buttonsOf(notes[0]), []);
});

test("ACC-egress-auto-04 系统页两条提示分开确认，自动复查恢复后自己消失", async (t) => {
  const { state, routes, open } = publisherRoutes();
  const domestic = {
    line: "cn", confirmationCode: "cn-code", accountPlaces: [],
    title: "国内平台先停发：这台电脑现在的网络位置在日本，平时在中国",
    detail: "如果开着 VPN 或代理，关掉就行。发布机会每分钟检查一次，确认位置恢复后自动接着发，已确认的稿不会丢。",
    consequence: "以后把日本当作这 1 个账号平时的位置，并恢复发布。",
  };
  const overseas = {
    ...domestic, line: "intl", confirmationCode: "intl-code",
    title: "海外平台先停发：现在的网络位置在日本，平时在美国",
    detail: "如果换了代理线路，切回原来的线路就行。发布机会每分钟检查一次，确认位置恢复后自动接着发，已确认的稿不会丢。",
  };
  state.egress = { ...state.egress, notices: [domestic, overseas] };
  const accept = [];
  routes["POST /api/egress/accept"] = (args) => {
    accept.push(args);
    state.egress = { ...state.egress, notices: [overseas] };
    return state.egress;
  };
  const ui = await open(t);
  const notes = noticesOf(ui.main.innerHTML);
  assert.equal(notes.length, 2);
  assert.ok(notes[0].includes(domestic.title));
  assert.ok(notes[1].includes(overseas.detail));
  assert.deepEqual(notes.map(buttonsOf), [["是我换了地方"], ["是我换了地方"]]);
  await ui.click({ ipx: "stay", ipLine: "cn" });
  assert.equal(accept.length, 0);
  assert.match(ui.main.innerHTML, /继续用新位置/);
  await ui.click({ ipx: "stay-ok", ipLine: "cn" });
  assert.deepEqual(accept, [{ group: "g1", line: "cn", confirm: true, confirmationCode: "cn-code" }]);
  assert.equal(noticesOf(ui.main.innerHTML).length, 1);
  state.egress = { ...state.egress, notices: [] };
  ui.domReady();
  await ui.frame([], "initial", null, "restored");
  assert.equal(noticesOf(ui.main.innerHTML).length, 0);
});

test("ACC-layout-08 更新没成功：一句人话和「再试一次」，不带提交号", async (t) => {
  const { state, open } = publisherRoutes();
  state.update.lastFailure = { at: clock(), to: "x", reason: "新版本 0.9.2+bbbbbbb 自检没通过" };
  const ui = await open(t);
  const notes = noticesOf(ui.main.innerHTML);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /更新没成功.*没更新成功：新版本 0\.9\.2 自检没通过/s);
  assert.deepEqual(buttonsOf(notes[0]), ["再试一次"]);
  assert.doesNotMatch(visible(ui.main.innerHTML), FORBIDDEN);
});

for (const [name, change, title, button] of [
  ["查城市的数据没下载下来", (s) => { s.egress.geoDb = { hasCity: false, error: "x", reason: "连续 30 秒没有收到数据" }; }, /还查不到发布机在哪个城市/, "重新下载"],
  ["缺了用得上的东西", (s) => { s.components = [{ name: "biliup", installed: false, installError: "biliup 下载失败" }]; }, /B 站上传要用的东西还没装好/, "重试"],
  ["连不上传片服务", (s) => { s.relay = { ...s.relay, connection: "error", lastError: { message: "中转连不上" } }; }, /发布机暂时收不到新内容/, "现在再收一次"],
  ["有一条没收下", (s) => { s.relay.failures = [{ id: "d1", title: "坏掉的一条", message: "文件不完整", at: clock() }]; }, /坏掉的一条」没收下：文件不完整.*在制作机上重新交一次，再点「现在再收一次」/s, "现在再收一次"],
]) {
  test(`ACC-layout-08 ${name}：同样的形式，一句话加一个按钮`, async (t) => {
    const { state, open } = publisherRoutes();
    change(state);
    const ui = await open(t);
    const notes = noticesOf(ui.main.innerHTML);
    assert.equal(notes.length, 1);
    assert.match(notes[0], title);
    assert.doesNotMatch(notes[0], /中转/);
    assert.deepEqual(buttonsOf(notes[0]), [button]);
    assert.doesNotMatch(visible(ui.main.innerHTML), FORBIDDEN);
  });
}

test("ACC-layout-08 「现在再收一次」「检查更新」调用已有接口", async (t) => {
  const { state, routes, open } = publisherRoutes();
  routes["POST /api/relay/pull"] = () => ({});
  routes["POST /api/update"] = ({ check }) => {
    assert.equal(check, true);
    state.update = { ...state.update, lastCheck: { latestVersion: "0.9.2", up_to_date: false } };
    return {};
  };
  const ui = await open(t);
  await ui.click({ updcheck: "" });
  assert.match(ui.main.innerHTML, /有新版本 0\.9\.2/);
  await ui.click({ receive: "" });
  await settle();
  assert.ok(ui.requests.some((r) => r.path === "/api/relay/pull"));
});

test("ACC-sysfix-08 接收提醒的三个本机入口与单期重试", async (t) => {
  const { state, routes, open } = publisherRoutes();
  const groups = [{ id: "g1", name: "演示组" }, { id: "g2", name: "空账号组" }];
  let current = groups[0];
  state.relay.waiting = [
    { id: "d1", title: "缺组的一期", reason: "没有同名组", errorCode: "delivery_group_missing", action: { group: "新<组>" } },
    { id: "d2", title: "缺账号的一期", reason: "组里没有账号", errorCode: "delivery_group_empty", action: { groupId: "g2" } },
    { id: "d3", title: "缺方案的一期", reason: "方案里缺一行", errorCode: "delivery_plan_row_missing", action: { groupId: "g1", kind: "video", language: "en" } },
  ];
  routes["/api/bootstrap"] = () => ({ current, groups });
  routes["/api/accounts?group=g2"] = routes["/api/accounts?group=g3"] = () => ({ accounts: [] });
  routes["POST /api/groups"] = ({ name }) => {
    assert.equal(name, "新<组>");
    current = { id: "g3", name };
    groups.push(current);
    return { group: current };
  };
  routes["POST /api/groups/current"] = ({ group }) => {
    current = groups.find(({ id }) => id === group);
    return { current };
  };
  routes["/api/plan?group=g1"] = () => ({ rows: [], groupPlatforms: [], installedPlatforms: [] });
  routes["POST /api/relay/deliveries/d1/retry"] = () => {
    state.relay.waiting.shift();
    return { id: "d1", state: "ingested" };
  };
  const dismissPath = "/api/relay/deliveries/d2/dismiss";
  routes[`POST ${dismissPath}`] = () => {
    state.relay.waiting = state.relay.waiting.filter(({ id }) => id !== "d2");
    return { id: "d2", state: "failed", errorCode: "publisher_declined" };
  };
  const ui = await open(t);
  assert.deepEqual(noticesOf(ui.main.innerHTML).map(buttonsOf), [
    ["建「新&lt;组&gt;」组", "再收一次", "不收了"], ["去接入账号", "再收一次", "不收了"], ["到发布方案加上", "再收一次", "不收了"],
  ]);
  assert.doesNotMatch(ui.main.innerHTML, /再让制作机重新送一次|重新 push|再从制作机重新交付/);
  await ui.click({ relayfix: "d1" });
  assert.equal(current.id, "g3");
  assert.match(ui.main.innerHTML, /id="addrow"/);
  await ui.click({ tab: "devices" });
  await ui.click({ relayfix: "d2" });
  assert.equal(current.id, "g2");
  assert.match(ui.main.innerHTML, /id="addrow"/);
  await ui.click({ tab: "devices" });
  await ui.click({ relayfix: "d3" });
  assert.equal(current.id, "g1");
  assert.match(ui.main.innerHTML, /<option value="video" selected>视频.*<option value="en" selected>English/s);
  await ui.click({ tab: "devices" });
  await ui.click({ relayretry: "d1" });
  assert.doesNotMatch(ui.main.innerHTML, /缺组的一期/);
  assert.match(ui.main.innerHTML, /缺账号的一期|缺方案的一期/);
  assert.ok(ui.requests.some(({ path, method }) => path === "/api/relay/deliveries/d1/retry" && method === "POST"));
  await ui.click({ relaydismiss: "d2" });
  assert.match(ui.main.innerHTML, /这台发布机不再收这一期，制作机会看到没收下/);
  assert.doesNotMatch(ui.main.innerHTML, /data-relaydismiss-yes="d3"/);
  await ui.click({ relaydismissNo: "d2" });
  assert.doesNotMatch(ui.main.innerHTML, /这台发布机不再收这一期/);
  assert.match(ui.main.innerHTML, /缺账号的一期/);
  assert.ok(!ui.requests.some(({ path }) => path === dismissPath));
  await ui.click({ relaydismiss: "d2" });
  await ui.click({ relaydismissYes: "d2" });
  assert.deepEqual(ui.requests.filter(({ path }) => path === dismissPath).map(({ method }) => method), ["POST"]);
  assert.doesNotMatch(ui.main.innerHTML, /缺账号的一期/);
  assert.match(ui.main.innerHTML, /缺方案的一期/);
});

test("ACC-layout-08 旧的接法只对配过的机器显示在「详情」里", async (t) => {
  const { state, open } = publisherRoutes();
  state.cloud = { state: "off", loggedIn: false };
  const ui = await open(t);
  assert.match(ui.main.innerHTML.split('<details class="pub-more"')[1], /旧的接法.*断开中转/s);
  state.relay = { configured: false, url: null, failures: [], downloading: [], recent: [] };
  const fresh = await openPage("system", { ...publisherRoutes().routes, "/api/relay": () => state.relay, "/api/cloud/status": () => state.cloud }, "#tab=devices");
  assert.doesNotMatch(fresh.main.innerHTML, /接入中转|断开中转/);
  assert.match(fresh.main.innerHTML, /登录 Hifabu/);
});

test("ACC-egress-auto-03 系统页确认前位置改变，从第一步重新问", async (t) => {
  const { state, open } = publisherRoutes();
  const notice = { line: "cn", confirmationCode: "old-code", accountPlaces: [], title: "国内平台先停发：现在在美国", detail: "", consequence: "使用美国" };
  state.egress = { ...state.egress, notices: [notice] };
  const ui = await open(t);
  await ui.click({ ipx: "stay", ipLine: "cn" });
  assert.match(ui.main.innerHTML, /使用美国/);
  state.egress = { ...state.egress, notices: [{ ...notice, confirmationCode: "new-code", title: "国内平台先停发：现在在日本", consequence: "使用日本" }] };
  ui.domReady();
  await ui.frame([], "initial", null, "new");
  assert.match(ui.main.innerHTML, /现在在日本.*是我换了地方/s);
  assert.doesNotMatch(ui.main.innerHTML, /继续用新位置|使用美国/);
  await ui.click({ ipx: "stay-ok", ipLine: "cn" });
  assert.equal(ui.requests.filter(({ method }) => method === "POST").length, 0);
});

test("ACC-sysfix-02 读不到更新状态、过了旧超时或页面重载，仍等同一次更新的结果", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  const { routes } = systemRoutes();
  let status = { display: "0.9.1+aaa", commit: "old" };
  routes["GET /api/update"] = () => status;
  routes["POST /api/update"] = () => ({ started: true, requestId: "update-a" });
  const ui = await openPage("system", routes, "#tab=devices");
  await ui.click({ updnow: "" });
  for (let i = 0; i < 6; i++) {
    t.mock.timers.tick(3_000);
    await settle();
  }
  status = reject("服务正在重启");
  t.mock.timers.tick(300_000);
  await settle();
  assert.match(ui.main.innerHTML, /还在更新，好了这里会自己变/);

  status = { display: "0.9.2+bbb", commit: "new", lastManualResult: { id: "另一次", at: clock(), result: { ok: true, updated: false } } };
  const reloaded = await openPage("system", routes, "#tab=devices", { history: ui.history });
  t.mock.timers.tick(3_000);
  await settle();
  assert.match(reloaded.main.innerHTML, /还在更新，好了这里会自己变/);
  assert.doesNotMatch(reloaded.main.innerHTML, /已更新到|已经是最新版本/);

  status.lastManualResult = { id: "update-a", at: clock(), result: { ok: true, updated: true, version: "0.9.2", display: "0.9.2+bbb" } };
  t.mock.timers.tick(3_000);
  await settle();
  assert.match(reloaded.main.innerHTML, /已更新到 0\.9\.2</);
  assert.doesNotMatch(reloaded.main.innerHTML, /0\.9\.2\+bbb/);
  assert.doesNotMatch(reloaded.main.innerHTML, /还在更新|data-updnow>再试一次/);
});

test("ACC-sysfix-02 查完已经是最新时用固定结果文案", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  const { routes } = systemRoutes();
  const status = { display: "0.9.1+aaa" };
  routes["GET /api/update"] = () => status;
  routes["POST /api/update"] = () => ({ started: true, requestId: "up-to-date" });
  const ui = await openPage("system", routes, "#tab=devices");
  await ui.click({ updnow: "" });
  await settle();
  status.lastManualResult = { id: "up-to-date", at: clock(), result: { ok: true, updated: false, message: "已是最新" } };
  t.mock.timers.tick(3_000);
  await settle();
  assert.match(ui.main.innerHTML, /role="status">已经是最新版本/);
});

test("ACC-sysfix-03 失败行按失败结果命名，记住失败版本时说明不会自动重试", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { routes } = systemRoutes();
  const status = { display: "0.9.1+aaa", lastCheck: { latest: "latest", latestVersion: "0.9.2" },
    lastFailure: { at: clock(), to: "latest", reason: "自检没通过", message: "自动更新失败，已回到 0.9.1：自检没通过" } };
  routes["GET /api/update"] = () => status;
  const ui = await openPage("system", routes, "#tab=devices");
  assert.match(ui.main.innerHTML, /<b>更新没成功<\/b>.*没更新成功：自检没通过.*这个版本不会再自动重试.*data-updnow>再试一次/);
  assert.doesNotMatch(ui.main.innerHTML, /自动更新失败/);
});

for (const [scenario, latest, checkedAfterFailure, stillStopped] of [
  ["同一版本", "bbb", true, true],
  ["新版本", "ccc", true, false],
  ["检查早于失败记录", "aaa", false, true],
  ["还没有检查记录", null, false, true],
]) {
  test(`ACC-sysfix-03 手动重试下载失败后，按发布机记录显示自动重试说明（${scenario}）`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
    const { routes } = systemRoutes();
    const status = {
      display: "0.9.1+aaa",
      lastCheck: latest ? { latest } : null,
      lastCheckAt: latest ? clock() - (checkedAfterFailure ? 30_000 : 90_000) : null,
      lastFailure: { at: clock() - 60_000, to: "bbb", reason: "自检没通过" },
    };
    routes["GET /api/update"] = () => status;
    routes["POST /api/update"] = () => ({ started: true, requestId: "retry" });
    const ui = await openPage("system", routes, "#tab=devices");
    assert.match(ui.main.innerHTML, /自检没通过.*这个版本不会再自动重试.*再试一次/);

    await ui.click({ updnow: "" });
    await settle();
    assert.match(ui.main.innerHTML, /还在更新，好了这里会自己变/);
    status.lastManualResult = { id: "retry", at: clock() + 10, result: { ok: false, reason: "下载新版本失败（HTTP 503）" } };
    t.mock.timers.tick(3_000);
    await settle();

    assert.match(ui.main.innerHTML, /<b>更新没成功<\/b>.*没更新成功：下载新版本失败（HTTP 503）.*data-updnow>再试一次/);
    assert.doesNotMatch(ui.main.innerHTML, /自检没通过/);
    assert.equal(ui.main.innerHTML.includes("这个版本不会再自动重试"), stillStopped);
  });
}

test("ACC-sysfix-04 平台清单最多自动重读三次，间隔逐次拉长，也能就地手动重读", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  const { account, routes } = systemRoutes();
  account.platform = "youtube";
  let ready = false;
  const reads = [];
  routes["/api/platforms"] = () => {
    reads.push(clock());
    if (reads.length === 1) return reject("发布机没返回清单");
    return { platforms: [{ platform: account.platform, ...(ready ? { credentials: { configured: true } } : {}) }] };
  };
  const ui = await openPage("system", routes);
  assert.match(ui.main.innerHTML, /读不到平台信息.*再读一次/);
  for (const delay of [1_000, 2_000, 4_000, 60_000]) {
    t.mock.timers.tick(delay);
    await settle();
  }
  assert.deepEqual(reads, [1_000_000, 1_001_000, 1_003_000, 1_007_000]);
  assert.match(ui.main.innerHTML, /应用凭证状态.*再读一次/);
  assert.doesNotMatch(ui.main.innerHTML, /正在重读|Connect YouTube/);
  ready = true;
  await ui.click({ platformsRetry: "" });
  assert.equal(reads.length, 5);
  assert.match(ui.main.innerHTML, /Connect YouTube/);
  assert.doesNotMatch(ui.main.innerHTML, /读不到平台信息/);
});

test("ACC-sysfix-04 平台清单自动读通后，登录入口原地恢复并停止重读", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  const { account, routes } = systemRoutes();
  account.platform = "youtube";
  let reads = 0;
  routes["/api/platforms"] = () => ++reads === 1 ? reject("连接关闭") : { platforms: [{ platform: "youtube", credentials: { configured: true } }] };
  const ui = await openPage("system", routes);
  assert.doesNotMatch(ui.main.innerHTML, /Connect YouTube/);
  t.mock.timers.tick(1_000);
  await settle();
  assert.match(ui.main.innerHTML, /Connect YouTube/);
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(reads, 2);
});

for (const [platform, name] of [["youtube", "YouTube"], ["tiktok-api", "TikTok"]]) {
  test(`ACC-sysfix-04 ${name} 的主操作是用户点击的授权链接，授权结果自动显示`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { account, routes } = systemRoutes();
    account.platform = platform;
    routes["/api/cloud/status"] = () => ({ loggedIn: false, state: "off" });
    routes["/api/platforms"] = () => ({ platforms: [{ platform, credentials: { configured: true } }] });
    let complete;
    const wait = new Promise((resolve) => { complete = resolve; });
    routes["POST /api/accounts/a1/connect"] = ({ timeoutMs }) => timeoutMs ? wait : { state: "waiting", url: "http://127.0.0.1/authorize" };
    const ui = await openPage("system", routes);
    assert.match(ui.main.innerHTML, new RegExp(`Connect ${name}`));
    await ui.click({ login: "a1" });
    await settle();
    assert.match(ui.main.innerHTML, new RegExp(`<a class="btn pri" href="http://127\\.0\\.0\\.1/authorize" target="_blank" rel="noopener">打开 ${name} 授权页</a>`));
    assert.equal([...ui.main.innerHTML.matchAll(/class="btn pri"/g)].length, 1);
    assert.doesNotMatch(ui.main.innerHTML, /已经在新标签页打开/);
    account.state = "ok";
    account.credential_ref = "fixture";
    complete({ state: "connected" });
    await settle();
    assert.match(ui.main.innerHTML, /正常/);
    assert.doesNotMatch(ui.main.innerHTML, /授权页<\/a>/);
  });
}

for (const result of ["lastCheckError", "lastFailure", "lastManualResult", "request"]) {
  test(`ACC-silent-02 ${result} 的失败原因在版本行里显示并可重试`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
    const { routes } = systemRoutes();
    const status = { display: "0.9.1", lastCheckError: { at: clock() - 10, message: "上一次检查失败" } };
    let calls = 0;
    routes["GET /api/update"] = () => status;
    routes["POST /api/update"] = () => {
      calls++;
      return result === "request" && calls === 1 ? reject("提交失败") : { started: true };
    };
    const ui = await openPage("system", routes, "#tab=devices");
    assert.doesNotMatch(ui.main.innerHTML, /上一次检查失败/);

    await ui.click({ updnow: "" });
    await settle();
    if (result !== "request") {
      assert.match(ui.main.innerHTML, /正在更新…/);
      t.mock.timers.tick(3_000);
      await settle();
      assert.match(ui.main.innerHTML, /正在更新…/);
      assert.doesNotMatch(ui.main.innerHTML, /上一次检查失败/);
      const at = clock() + 10;
      status[result] = result === "lastManualResult"
        ? { at, result: { ok: false, error: { message: "下载失败" } } }
        : { at, message: "下载失败" };
      if (result === "lastManualResult") status.lastFailure = { at, message: "已自动回到原版本" };
      t.mock.timers.tick(3_000);
      await settle();
    }
    assert.match(ui.main.innerHTML, /role="alert">没更新成功：(下载|提交)失败<\/div>/);
    assert.match(ui.main.innerHTML, /data-updnow>再试一次/);
    assert.doesNotMatch(ui.main.innerHTML, /正在更新…|已自动回到原版本/);
    await ui.click({ updnow: "" });
    await settle();
    assert.equal(calls, 2);
    assert.match(ui.main.innerHTML, /正在更新…/);
    assert.doesNotMatch(ui.main.innerHTML, /没更新成功：/);
  });
}

test("ACC-login-uni-02 追加验证继续轮询，支持打开窗口、取消和显示过期", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { routes } = systemRoutes();
  let verificationPolls = 0;
  let expired = false;
  routes["POST /api/accounts/a1/login/qr"] = () => ({ mode: "qr", state: "waiting", qr: "demo-qr" });
  routes["POST /api/accounts/a1/login/status"] = ({ background }) => {
    if (background) return { startIdSupported: true };
    verificationPolls++;
    if (expired) return { mode: "qr", state: "expired" };
    return { mode: "qr", state: "failed", reason: "verification_required" };
  };
  routes["POST /api/accounts/a1/login/open"] = () => ({ opened: true });
  routes["POST /api/accounts/a1/login/cancel"] = () => ({ canceled: true });
  const ui = await openPage("system", routes, "#pollms=100");
  const poll = async () => { t.mock.timers.tick(100); await settle(); };
  async function enterVerification() {
    await ui.click({ login: "a1" });
    await settle();
    await poll();
    assert.match(ui.main.innerHTML, /小红书要再验证一次/);
    assert.doesNotMatch(ui.main.innerHTML, /alt="登录二维码"/);
  }

  await enterVerification();
  await poll();
  assert.equal(verificationPolls, 2);
  assert.match(ui.main.innerHTML, /小红书要再验证一次/);
  await ui.click({ loginmode: "win", id: "a1" });
  await settle();
  assert.match(ui.main.innerHTML, /请在窗口里继续这次验证/);
  assert.ok(ui.requests.some(({ path }) => path.endsWith("/login/open")));
  await ui.click({ cancel: "a1" });
  await settle();

  await enterVerification();
  const before = ui.requests.filter(({ path }) => path.endsWith("/login/cancel")).length;
  await ui.click({ cancel: "a1" });
  await settle();
  assert.equal(ui.requests.filter(({ path }) => path.endsWith("/login/cancel")).length, before + 1);

  await enterVerification();
  expired = true;
  await poll();
  assert.match(ui.main.innerHTML, /二维码过期了.*换一个/s);
});

test("ACC-silent-03 登录连接失败三次才提示，恢复后继续，持续断线超时如实显示", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1_000_000 });
  const { account, routes } = systemRoutes();
  let response = "offline";
  routes["/api/accounts/a1/login/qr"] = () => ({ state: "waiting", qr: "demo-qr" });
  routes["/api/accounts/a1/login/status"] = () => {
    if (response === "offline") return reject("连接关闭");
    if (response === "ok") account.state = "ok";
    return { state: response, qr: "demo-qr" };
  };
  const ui = await openPage("system", routes);
  await ui.click({ login: "a1" });
  await settle();
  const poll = async () => { t.mock.timers.tick(2_000); await settle(); };
  await poll();
  await poll();
  assert.doesNotMatch(ui.main.innerHTML, /连不上发布机，正在重试/);
  await poll();
  assert.match(ui.main.innerHTML, /alt="登录二维码".*连不上发布机，正在重试/);

  response = "waiting";
  await poll();
  assert.doesNotMatch(ui.main.innerHTML, /连不上发布机，正在重试/);
  response = "scanned";
  await poll();
  assert.match(ui.main.innerHTML, /在手机上点「确认登录」/);
  response = "ok";
  await poll();
  assert.doesNotMatch(ui.main.innerHTML, /在手机上点「确认登录」/);
  assert.match(ui.main.innerHTML, /正常/);

  response = "offline";
  await ui.click({ login: "a1" });
  await settle();
  for (let i = 0; i < 3; i++) await poll();
  t.mock.timers.tick(600_000);
  await settle();
  assert.match(ui.main.innerHTML, /连不上发布机：连接恢复后/);
  assert.doesNotMatch(ui.main.innerHTML, /没有检测到登录完成/);
});

for (const page of ["work"]) {
  test(`ACC-live-01 ${page} 编辑面板打开时不重画，关闭后显示已发布`, async () => {
    const { routes, cut } = workFixture();
    const running = { ...cut.publishes[0], id: "running", platform: "youtube", state: "auto_running" };
    cut.publishes.unshift(running);
    const ui = await openPage(page, routes);
    ui.domReady();
    const push = () => ui.frame(cut.publishes);
    await push();
    assert.match(ui.main.innerHTML, /正在发，停不下来了/);

    const reads = () => ui.requests.filter(({ path }) => path === "/api/works/w1").length;
    const before = reads();
    ui.edit({ ed: "start" });
    await settle();
    assert.match(ui.main.innerHTML, /data-ed-root/);
    const editing = ui.main.innerHTML;
    running.state = "published";
    await push();
    assert.equal(reads(), before);
    assert.equal(ui.main.innerHTML, editing);

    ui.edit({ ed: "cancel" });
    await settle();
    await push();
    assert.equal(reads(), before + 1);
    assert.match(ui.main.innerHTML, /class="say">已发布<\/span>/);
    assert.doesNotMatch(ui.main.innerHTML, /data-ed-root|正在发，停不下来了/);
    assert.equal(ui.reloads(), 0);
    await ui.frame(cut.publishes, "release");
    assert.equal(ui.reloads(), 1, "网页版本监听使用同一条流");
  });
}

test("ACC-live-01 today 发布状态变了就按服务端重画", async () => {
  const { routes, cut } = workFixture();
  const upcoming = { publishId: "q", workId: "w1", workTitle: "一支成片", platform: "youtube", state: "queued", scheduledAt: clock() + 3600e3 };
  routes["/api/today"] = () => ({ awaiting: [], problems: [], scheduled: upcoming.state === "queued" ? [upcoming] : [] });
  const ui = await openPage("today", routes);
  ui.domReady();
  await ui.frame([{ ...cut.publishes[0], id: "q", state: "queued" }]);
  assert.match(ui.main.innerHTML, /接下来要发/);
  upcoming.state = "published";
  await ui.frame([{ id: "q", state: "published" }]);
  assert.doesNotMatch(ui.main.innerHTML, /接下来要发/);
  assert.equal(ui.reloads(), 0);
});

test("ACC-live-01 空的作品列表自动显示新作品和后续发布状态", async () => {
  const works = [];
  const ui = await openPage("works", { "/api/works": () => ({ works }) });
  ui.domReady();
  await ui.frame([]);
  assert.match(ui.element("#list").innerHTML, /新作品送到后会出现在这里/);
  const publish = { id: "p", platform: "bilibili", state: "auto_running" };
  const work = {
    id: "w", title: "新到的作品", publishes: 1, cuts: 1, platformList: [publish], status: { key: "scheduled" },
  };
  works.push(work);
  await ui.frame([publish]);
  assert.match(ui.element("#list").innerHTML, /新到的作品.*已确认，等时间/);
  publish.state = "published";
  work.status.key = "done";
  await ui.frame([publish]);
  assert.match(ui.element("#list").innerHTML, /新到的作品/);
  assert.match(ui.element("#list").innerHTML, /aria-label="B站：已发布"/);
  assert.doesNotMatch(ui.element("#list").innerHTML, /已确认，等时间|都发完了/);
  await ui.frame([publish]);
  assert.equal(ui.requests.filter(({ path }) => path === "/api/works").length, 3);
  assert.equal(ui.reloads(), 0);
});

test("ACC-live-01 不在最近 20 条里的作品也能收到发布结果", async () => {
  const older = { id: "older", platform: "bilibili", state: "auto_running" };
  const work = { id: "w", title: "早先的作品", publishes: 1, cuts: 1, platformList: [older], status: { key: "scheduled" } };
  const ui = await openPage("works", { "/api/works": () => ({ works: [work] }) });
  const recent = Array.from({ length: 20 }, (_, n) => ({ id: String(n), state: "published" }));
  ui.domReady();
  await ui.frame(recent, "initial", { publishes: { published: 20 } });
  assert.match(ui.element("#list").innerHTML, /已确认，等时间/);
  older.state = "published";
  work.status.key = "done";
  await ui.frame(recent, "initial", { publishes: { published: 21 } });
  assert.match(ui.element("#list").innerHTML, /aria-label="B站：已发布"/);
  assert.doesNotMatch(ui.element("#list").innerHTML, /已确认，等时间|都发完了/);
});

for (const resultAt of [300_000, 610_000]) {
  test(`ACC-live-02 TikTok 在 ${resultAt / 1000} 秒后收到结果时更新原行`, async (t) => {
    const started = 1_000_000;
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: started });
    const { routes, cut } = workFixture();
    const publish = cut.publishes[0];
    Object.assign(publish, { platform: "tiktok-api", state: "auto_running", handle: "test" });
    let online = true;
    const work = routes["/api/works/w1"];
    routes["/api/works/w1"] = () => {
      if (!online) return reject("暂时连不上");
      if (clock() - started >= resultAt) publish.state = "published";
      return work();
    };
    const tkBox = {
      dataset: { tk: publish.id, handle: publish.handle },
      querySelector: () => null, querySelectorAll: () => [],
      insertAdjacentHTML(_, html) { this.result = html; },
    };
    const ui = await openPage("work", routes, "", { tkBox });
    assert.match(ui.main.innerHTML, /正在发，停不下来了/);
    ui.domReady();
    await settle();

    async function tick(ms) { t.mock.timers.tick(ms); await settle(); }
    for (let elapsed = 0; elapsed < 240_000; elapsed += 1200) await tick(1200);
    online = false;
    await tick(10_000);
    assert.doesNotMatch(tkBox.result ?? "", /没发出去/);
    online = true;
    for (let elapsed = 250_000; elapsed < resultAt; elapsed += 10_000) {
      if (elapsed === 600_000) assert.match(tkBox.result, /还在处理，TikTok 有时要十几分钟，好了会在这里更新/);
      await tick(10_000);
    }
    assert.match(tkBox.result, /已发布到 TikTok/);
    const reads = ui.requests.length;
    await tick(10_000);
    assert.equal(ui.requests.length, reads, "到终态后停止查询");
    assert.equal(ui.reloads(), 0);
  });
}

const reconnectCases = [
  ["today", "/api/today", () => ({ awaiting: [], problems: [] }), /今天没有要你处理的/],
  ["data", "/api/stats/works", () => ({ rows: [] }), /这段时间还没有作品数据/],
  ["system", "/api/accounts?group=g1", systemRoutes().routes["/api/accounts?group=g1"], /演示账号/],
];
for (const [page, path, response, rendered] of reconnectCases) {
  test(`ACC-live-03 ${page} 每五秒重试，一分钟后加提示，恢复时自动重画`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
    let online = false;
    const routes = { ...systemRoutes().routes };
    // 数据页还读全部作品和账号状况两条。
    routes["/api/stats/posts?days=90"] = () => ({ rows: [] });
    routes["/api/collect/status"] = () => ({ accounts: [] });
    routes[path] = () => online ? response() : reject("服务暂时不可用");
    const ui = await openPage(page, routes, "", { deferReady: true });
    const status = () => ui.element("[data-reconnecting]").textContent;
    const reads = () => ui.requests.filter((entry) => entry.path === path).length;
    assert.equal(reads(), 1);
    assert.equal(status(), "发布机没响应，正在重连…");
    assert.equal((ui.main.innerHTML.match(/data-reconnecting/g) ?? []).length, 1);
    t.mock.timers.tick(4999);
    await settle();
    assert.equal(reads(), 1);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(reads(), 2);
    for (let elapsed = 5000; elapsed < 60_000; elapsed += 5000) {
      assert.doesNotMatch(status(), /重新打开/);
      t.mock.timers.tick(5000);
      await settle();
    }
    assert.equal(status(), "发布机没响应，正在重连…重新打开 Hifabu 应用试试。");
    online = true;
    t.mock.timers.tick(5000);
    await ui.ready;
    await settle();
    assert.match(ui.main.innerHTML, rendered);
    assert.doesNotMatch(ui.main.innerHTML, /data-reconnecting/);
  });
}

test("ACC-live-03 断线时不再让用户打开系统页或手动刷新", () => {
  const files = readdirSync(new URL("../../web/public/", import.meta.url)).filter((name) => /\.(html|js)$/.test(name));
  for (const file of files) assert.doesNotMatch(source(file), /到「系统」里看|过一会儿再刷新/, file);
});

for (const page of ["today", "work"]) {
  test(`ACC-silent-04 ${page} 有请求在进行时锁住其他按钮，完成后恢复`, async () => {
    const { routes } = workFixture();
    const pending = Promise.withResolvers();
    routes["/api/cuts/c1/skip"] = () => pending.promise;
    const ui = await openPage(page, routes);
    assert.match(ui.main.innerHTML, page === "today" ? /<button[^>]*data-confirm="w1"/ : /<button[^>]*data-ed="confirm"/);
    assert.equal(ui.element("[data-action-controls]").disabled, false);
    assert.equal(ui.element("[data-action-status]").hidden, true);
    const skip = page === "today" ? { skipWork: "w1" } : { skip: "c1" };
    ui.click(skip);
    assert.equal(ui.element("[data-action-controls]").disabled, true);
    assert.equal(ui.element("[data-action-status]").hidden, false);
    assert.match(ui.main.innerHTML, /role="status"[^>]*>等上一个操作完成/);
    ui.click(skip);
    assert.equal(ui.requests.filter(({ method }) => method === "POST").length, 1);

    pending.resolve({});
    await settle();
    assert.equal(ui.element("[data-action-controls]").disabled, false);
    assert.equal(ui.element("[data-action-status]").hidden, true);
    assert.doesNotMatch(source(`${page}.html`), /if \(busy\) return/);
  });
}

for (const page of ["today", "work"]) {
  test(`ACC-xhs-verify-02 ${page} 随实时流显示和清除扫码提示，发布状态不变`, async () => {
    const { work, cut, routes } = workFixture();
    const publish = cut.publishes[0];
    Object.assign(publish, { platform: "xiaohongshu", state: "queued", scheduledAt: clock() - 1000 });
    routes["/api/today"] = () => ({
      awaiting: [],
      scheduled: [{ ...publish, publishId: publish.id, workId: work.id, workTitle: work.title, cutId: cut.id }],
    });
    const ui = await openPage(page, routes);
    ui.domReady();
    const message = "小红书要你扫码验证：在发布机打开的窗口里扫一下，扫完会自动接着发";

    // This publish is older than the stream's newest 20 rows, even after the queue starts it.
    await ui.frame([]);
    assert.ok(!ui.main.innerHTML.includes(message));
    publish.state = "auto_running";
    publish.verificationMessage = message;
    await ui.frame([]);
    assert.ok(ui.main.innerHTML.includes(message));
    delete publish.verificationMessage;
    await ui.frame([]);
    assert.ok(!ui.main.innerHTML.includes(message));
  });
}

test("ACC-xhs-verify-02 今天页的旧作品确认框关闭后才刷新扫码提示", async () => {
  const { work, routes } = workFixture();
  const message = "小红书要你扫码验证：在发布机打开的窗口里扫一下，扫完会自动接着发";
  const running = { publishId: "running", workId: "w2", workTitle: "另一支成片", platform: "xiaohongshu", state: "auto_running" };
  routes["/api/today"] = () => ({
    awaiting: [{ workId: work.id, title: work.title, cuts: work.cuts }],
    staleWorkIds: [work.id],
    scheduled: [running],
  });
  const ui = await openPage("today", routes);
  ui.domReady();
  assert.match(ui.main.innerHTML, /<dialog[^>]*data-stale-confirm-dialog/);
  ui.main.innerHTML = ui.main.innerHTML.replace("data-stale-confirm-dialog", "data-stale-confirm-dialog open");

  const before = ui.main.innerHTML;
  running.verificationMessage = message;
  await ui.frame([]);
  assert.equal(ui.main.innerHTML, before);

  ui.main.innerHTML = before.replace("data-stale-confirm-dialog open", "data-stale-confirm-dialog");
  await ui.frame([]);
  assert.ok(ui.main.innerHTML.includes(message));
  assert.match(ui.main.innerHTML, /<dialog[^>]*data-stale-confirm-dialog/);
});

test("ACC-egress-auto-04 今天页原地确认，提交已过期时重问，恢复后自动去掉待办", async () => {
  let notices = [{
    line: "intl", confirmationCode: "seen-code",
    title: "海外平台先停发：现在的网络位置在日本，平时在美国",
    detail: "如果换了代理线路，切回原来的线路就行。",
    accountPlaces: [], consequence: "以后把日本当作这 1 个账号平时的位置，并恢复发布。",
  }];
  const ui = await openPage("today", {
    "/api/today": () => ({ group: { id: "g1" }, awaiting: [], problems: [], egress: { notices, pausedCount: notices.length } }),
    "/api/works": () => ({ works: [] }),
    "POST /api/egress/accept": () => {
      notices = [{ ...notices[0], title: "海外平台先停发：现在的网络位置在英国，平时在美国", confirmationCode: "new-code" }];
      return reject("待确认的位置或账号已变化，请重新确认。", "egress_accept_stale");
    },
  });
  assert.match(ui.main.innerHTML, /日本.*是我换了地方/s);
  await ui.click({ ipAction: "ask", ipLine: "intl" });
  assert.match(ui.main.innerHTML, /以后把日本当作.*继续用新位置/s);
  await ui.click({ ipAction: "accept", ipLine: "intl" });
  await settle();
  assert.deepEqual(ui.requests.filter(({ method }) => method === "POST").map(({ args }) => args),
    [{ group: "g1", line: "intl", confirm: true, confirmationCode: "seen-code" }]);
  assert.match(ui.toasts.at(-1), /请重新确认/);
  assert.match(ui.main.innerHTML, /英国.*是我换了地方/s);
  assert.doesNotMatch(ui.main.innerHTML, /继续用新位置|再查一次/);

  notices = [];
  ui.domReady();
  await ui.frame([], "initial", null, "restored");
  assert.doesNotMatch(ui.main.innerHTML, /data-egress-todo/);
  assert.equal(ui.reloads(), 0);
});
