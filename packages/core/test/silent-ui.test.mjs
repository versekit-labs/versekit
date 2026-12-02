import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import vm from "node:vm";

const source = (file) => readFileSync(new URL(`../../web/public/${file}`, import.meta.url), "utf8");
const settle = () => new Promise(setImmediate);
const clock = () => Date.now();
const reject = (message, code) => ({ ok: false, error: { message, code } });
const conflict = () => reject("这支成片刚在别处改过", "E_REV_CONFLICT");

async function openPage(page, routes, hash = "", { deferReady = false, tkBox } = {}) {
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
      if (selector === "[data-review-form], [data-action-controls]:disabled" &&
          !html.includes("<form data-review-form") && !/<fieldset data-action-controls[^>]* disabled/.test(html)) return null;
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
    window, document, URLSearchParams, location: { search: "?id=w1", hash, reload() { reloads++; } },
    EventSource: class { constructor(path) { this.path = path; streams.push(this); } },
    CSS: { escape: (value) => value },
    Date, setInterval, clearInterval, setTimeout, clearTimeout,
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
  const input = (dataset, value) => {
    for (const listen of documentEvents.input) listen({ target: { dataset, value } });
  };
  const domReady = () => documentEvents.DOMContentLoaded.forEach((listener) => listener());
  const frame = async (publishes, commit = "initial", status) => {
    assert.equal(streams.length, 1);
    assert.equal(streams[0].path, "/api/stream");
    streams[0].onmessage({ data: JSON.stringify({ build: { commit }, publishes, status }) });
    await settle();
  };
  return { main, click, edit, scheduleNext, input, element, requests, toasts, ready, domReady, frame, reloads: () => reloads };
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
      "/api/platforms": () => ({ platforms: [{ platform: account.platform }] }),
      "/api/machine?group=g1": () => ({ online: true, name: "演示发布机" }),
      "/api/today": () => ({ awaiting: [], problems: [] }),
      "/api/components": () => ({ components: [] }),
    },
  };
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

for (const page of ["today", "work"]) {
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
    assert.match(ui.main.innerHTML, /class="st pub">已发布<\/span>/);
    assert.doesNotMatch(ui.main.innerHTML, /data-ed-root|正在发，停不下来了/);
    assert.equal(ui.reloads(), 0);
    await ui.frame(cut.publishes, "release");
    assert.equal(ui.reloads(), 1, "网页版本监听使用同一条流");
  });
}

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
  assert.match(ui.element("#list").innerHTML, /新到的作品.*都发完了/);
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
  assert.match(ui.element("#list").innerHTML, /都发完了/);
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
  ["data", "/api/stats/works", () => ({ rows: [] }), /还没有发布满 24 小时的内容/],
  ["system", "/api/accounts?group=g1", systemRoutes().routes["/api/accounts?group=g1"], /演示账号/],
];
for (const [page, path, response, rendered] of reconnectCases) {
  test(`ACC-live-03 ${page} 每五秒重试，一分钟后加提示，恢复时自动重画`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
    let online = false;
    const routes = { ...systemRoutes().routes };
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
    assert.match(ui.main.innerHTML, /<button[^>]*data-ed="confirm"/);
    assert.equal(ui.element("[data-action-controls]").disabled, false);
    assert.equal(ui.element("[data-action-status]").hidden, true);
    ui.click({ skip: "c1" });
    assert.equal(ui.element("[data-action-controls]").disabled, true);
    assert.equal(ui.element("[data-action-status]").hidden, false);
    assert.match(ui.main.innerHTML, /role="status"[^>]*>等上一个操作完成/);
    ui.click({ skip: "c1" });
    assert.equal(ui.requests.filter(({ method }) => method === "POST").length, 1);

    pending.resolve({});
    await settle();
    assert.equal(ui.element("[data-action-controls]").disabled, false);
    assert.equal(ui.element("[data-action-status]").hidden, true);
    assert.doesNotMatch(source(`${page}.html`), /if \(busy\) return/);
  });
}
