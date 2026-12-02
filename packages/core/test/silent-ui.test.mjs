import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = (file) => readFileSync(new URL(`../../web/public/${file}`, import.meta.url), "utf8");
const settle = () => new Promise(setImmediate);
const clock = () => Date.now();
const reject = (message, code) => ({ ok: false, error: { message, code } });
const conflict = () => reject("这支成片刚在别处改过", "E_REV_CONFLICT");

async function openPage(page, routes, hash = "", history = { state: null, replaceState(state) { this.state = state; } }) {
  const requests = [];
  const toasts = [];
  const observers = [];
  const pageEvents = {};
  const documentEvents = {};
  const elements = new Map();
  let html = "";
  const element = (selector) => {
    if (!elements.has(selector)) {
      const tag = html.match(new RegExp(`<[^>]+ ${selector.slice(1, -1)}(?:[ >])[^>]*>`))?.[0] ?? "";
      elements.set(selector, {
        innerHTML: "", textContent: "", dataset: {},
        disabled: / disabled(?:\s|>)/.test(tag), hidden: / hidden(?:\s|>)/.test(tag),
        classList: { toggle() {} }, focus() {},
        querySelector: element, querySelectorAll: () => [],
      });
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
    querySelector: element,
    querySelectorAll: () => [],
  };
  const document = {
    getElementById: (id) => id === "main" ? main : null,
    addEventListener(type, listener) { (documentEvents[type] ??= []).push(listener); },
    querySelector: (selector) => selector === "[data-ed-root]" && html.includes("data-ed-root") ? element(selector) : null,
    documentElement: {},
  };
  const window = { addEventListener() {}, VKShell: { toast(message) { toasts.push(message); }, refreshHealth() {} } };
  const context = vm.createContext({
    window, document, history, URLSearchParams, location: { search: "?id=w1", hash },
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
  for (const file of ["api.js", "panel.js"]) vm.runInContext(source(file), context);
  await vm.runInContext(source(`${page}.html`).match(/<script>\s*([\s\S]+?)<\/script>/)[1], context);
  await settle();
  assert.doesNotMatch(html, /读不到(数据|这个作品|今天的待办)：/);
  const click = (dataset) => pageEvents.click({ target: { closest: () => ({ dataset }) } });
  const edit = (dataset) => {
    for (const listen of documentEvents.click) {
      listen({ target: { closest: (selector) => selector === "[data-ed]" ? { dataset } : null } });
    }
  };
  const input = (dataset, value) => {
    for (const listen of documentEvents.input) listen({ target: { dataset, value } });
  };
  return { main, click, edit, input, element, requests, toasts, history };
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

for (const [status, message] of [
  ["ok", "位置回到英国 伦敦了，已恢复发布"],
  ["paused", "还没回到平时的位置，继续暂停"],
  ["unknown", "没查到出口位置，发布不再因位置暂停"],
]) {
  test(`ACC-sysfix-01 用本次复查更新出口状态和提示 (${status})`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { routes } = systemRoutes();
    const baseline = { countryName: "英国", city: "伦敦" };
    const old = { accountId: "a1", platform: "xiaohongshu", status: "paused", baseline, now: { countryName: "美国" }, waiting: true };
    const view = (row, place) => ({ accounts: [row], paused: row.status === "paused" ? [row] : [],
      pausedCount: Number(row.status === "paused"), lines: [{ place }], notes: [] });
    routes["/api/egress?group=g1"] = () => view(old, "美国");
    routes["POST /api/egress/recheck"] = () => view({ ...old, status }, status === "ok" ? "英国 伦敦" : status === "paused" ? "美国" : "出口位置暂不可用");
    const ui = await openPage("system", routes, "#tab=devices");
    assert.match(ui.main.innerHTML, /出口位置变了.*美国/);
    assert.match(ui.main.innerHTML, /现在再查一次/);
    await ui.click({ ipx: "recheck" });
    assert.equal(ui.toasts.at(-1), message);
    assert.equal(ui.main.innerHTML.includes("出口位置变了"), status === "paused");
    if (status === "ok") assert.match(ui.main.innerHTML, /英国 伦敦/);
    if (status === "unknown") assert.match(ui.main.innerHTML, /出口位置暂不可用/);
  });
}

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
  const reloaded = await openPage("system", routes, "#tab=devices", ui.history);
  t.mock.timers.tick(3_000);
  await settle();
  assert.match(reloaded.main.innerHTML, /还在更新，好了这里会自己变/);
  assert.doesNotMatch(reloaded.main.innerHTML, /已更新到|已经是最新版本/);

  status.lastManualResult = { id: "update-a", at: clock(), result: { ok: true, updated: true, version: "0.9.2", display: "0.9.2+bbb" } };
  t.mock.timers.tick(3_000);
  await settle();
  assert.match(reloaded.main.innerHTML, /已更新到 0\.9\.2\+bbb/);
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
