import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = (file) => readFileSync(new URL(`../../web/public/${file}`, import.meta.url), "utf8");
const settle = () => new Promise(setImmediate);
const clock = () => Date.now();
const reject = (message, code) => ({ ok: false, error: { message, code } });
const conflict = () => reject("这支成片刚在别处改过", "E_REV_CONFLICT");

async function openPage(page, routes, hash = "") {
  const requests = [];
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
  const window = { addEventListener() {}, VKShell: { toast() {}, refreshHealth() {} } };
  const context = vm.createContext({
    window, document, URLSearchParams, location: { search: "?id=w1", hash },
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
  return { main, click, edit, input, element, requests };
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
