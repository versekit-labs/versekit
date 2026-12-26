// ACC-layout-07：系统 · 账号重排，网页上能移除账号（走查 A2、A18）。
// 离线运行，不碰任何真实平台。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";

const pub = (file) => readFileSync(new URL(`../../web/public/${file}`, import.meta.url), "utf8");
const settle = () => new Promise((r) => setTimeout(r, 15));

async function openSystem({
  current = { id: "g1", name: "AssureLane" },
  groups = [
    { id: "g1", name: "AssureLane" },
    { id: "g2", name: "另一个组" },
  ],
  accounts = [],
  platforms = [
    { platform: "bilibili" },
    { platform: "douyin" },
    { platform: "tiktok" },
    { platform: "xiaohongshu" },
    { platform: "youtube", credentials: { configured: true } },
  ],
  machine = { online: true, name: "演示发布机" },
  onDelete = null,
  onPost = null,
  samples = null,
  eventRows = [],
  hash = "",
  search = "",
  components = [],
} = {}) {
  const requests = [];
  const mainEvents = {};
  const docEvents = {};
  const toasts = [];
  let healthRefreshes = 0;
  let html = "";
  let focused = null;

  const main = {
    get innerHTML() { return html; },
    set innerHTML(v) { html = v; },
    addEventListener(type, fn) { (mainEvents[type] ??= []).push(fn); },
    contains: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const document = {
    activeElement: null,
    readyState: "complete",
    documentElement: {},
    // 平台按钮和选项：页面要给它们焦点、滚动到可见，这里记下焦点在谁身上。
    getElementById: (id) => (id === "main" ? main : /^add-p(latform|f-)/.test(id) && html.includes(`id="${id}"`)
      ? { focus() { focused = id; }, scrollIntoView() {} } : null),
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
    location: { search, hash, reload() {}, replace() {} },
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
      const fail = (message, status = 400, code) => ({ ok: false, status, json: async () => ({ ok: false, error: { message, code } }) });
      if (path === "/api/bootstrap") return ok({ current, groups, accounts: accounts.map((a) => ({ ...a, groupId: a.groupId ?? current?.id })) });
      if (path === "/api/samples" && samples) return ok(samples);
      if (path === "/api/events?limit=200") return ok({ rows: eventRows });
      if (method === "DELETE" && path.startsWith("/api/samples/")) return ok({ deleted: true });
      if (path.startsWith("/api/accounts?")) {
        const gid = new URLSearchParams(path.split("?")[1]).get("group");
        return ok({ accounts: accounts.filter((a) => (a.groupId ?? current?.id) === gid) });
      }
      if (method === "DELETE" && path.startsWith("/api/accounts/")) {
        const id = decodeURIComponent(path.slice("/api/accounts/".length));
        if (onDelete) {
          const res = await onDelete(id);
          if (res?.error) return fail(res.error);
          return ok(res ?? { accountId: id, removed: true });
        }
        const idx = accounts.findIndex((a) => a.id === id);
        if (idx >= 0) accounts.splice(idx, 1);
        return ok({ accountId: id, removed: true });
      }
      if (method === "POST" && onPost) {
        const res = await onPost(path, args);
        if (res) return res.error ? fail(res.error, 400, res.code) : ok(res);
      }
      if (path === "/api/platforms") return ok({ platforms });
      if (path.startsWith("/api/machine")) return ok(machine);
      if (path === "/api/today") return ok({ awaiting: [], problems: [], others: [{ group: groups[1], total: 3 }] });
      if (path === "/api/components") return ok({ components });
      if (path === "/api/cloud/status") return ok({ loggedIn: true, email: "demo@example.com", role: "executor", relayEnabled: true, reachable: true });
      if (path === "/api/relay") return ok({ configured: false, failures: [], downloading: [], recent: [] });
      if (path === "/api/update") return ok({ version: "0.3.9" });
      if (path.startsWith("/api/egress")) return ok({ paused: [], lines: [], notes: [] });
      if (path.startsWith("/api/plan")) return ok({ rows: [], rules: [], installedPlatforms: [], groupPlatforms: [], isDefault: true });
      if (path === "/api/login-check/time") return ok({ time: "09:00" });
      if (path === "/api/channels/feishu/status") return ok({ state: "off" });
      return ok({});
    },
  });

  vm.runInContext(pub("api.js"), context);
  vm.runInContext(pub("panel.js"), context);
  window.VKShell = {
    toast: (m) => toasts.push(m),
    refreshHealth: () => { healthRefreshes++; },
    retryRead: (fn) => fn(),
    showReconnect() {},
  };
  await vm.runInContext(pub("system.html").match(/<script>\s*([\s\S]+?)<\/script>/)[1], context);
  await settle();

  const click = async (dataset, { inWrap = false } = {}) => {
    let stopped = false;
    const target = {
      closest: (sel) => {
        if (sel === "[data-accmenu-wrap]") return inWrap ? {} : null;
        if (sel === "[data-pfsel]") return "pftoggle" in dataset || "pfopt" in dataset ? {} : null;
        if (sel.includes("cover")) return null;
        const attribute = (name) => `[data-${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}]`;
        return Object.keys(dataset).some((name) => sel.includes(attribute(name))) ? { dataset } : null;
      },
    };
    for (const fn of mainEvents.click ?? []) await fn({ target, stopPropagation() { stopped = true; } });
    if (!stopped) for (const fn of docEvents.click ?? []) await fn({ target });
    await settle();
  };
  // control=true：点的是列表外的另一个可聚焦控件。
  const clickOutside = async ({ control = false } = {}) => {
    const target = { closest: (sel) => (control && sel.startsWith("a[href]") ? {} : null) };
    for (const fn of docEvents.click ?? []) await fn({ target });
    await settle();
  };
  const pressEscape = async () => {
    for (const fn of docEvents.keydown ?? []) await fn({ key: "Escape" });
    await settle();
  };

  const key = async (name, id = "add-platform") => {
    let prevented = false;
    const event = { key: name, target: { id }, preventDefault() { prevented = true; } };
    for (const fn of mainEvents.keydown ?? []) await fn(event);
    for (const fn of docEvents.keydown ?? []) await fn(event);
    await settle();
    return prevented;
  };
  const type = (id, value) => { for (const fn of mainEvents.input ?? []) fn({ target: { id, value } }); };
  // 只触发页面自己的整页重画（展开详情的开关），不算「点外面」。
  const redraw = async () => {
    const target = { closest: () => ({ dataset: { details: "" } }) };
    for (const fn of mainEvents.click ?? []) await fn({ target });
    await settle();
  };

  return {
    key,
    type,
    redraw,
    get focused() { return focused; },
    blur() { focused = null; },
    get html() { return html; },
    requests,
    toasts,
    get healthRefreshes() { return healthRefreshes; },
    click,
    clickOutside,
    pressEscape,
  };
}

test("ACC-layout-07：账号分段没有账号组表格、不显示别的组、Hifabu 账号搬到「这台发布机」", async () => {
  const ui = await openSystem({
    accounts: [
      { id: "a_bili", platform: "bilibili", display_name: "AssureLane", state: "ok", displayState: "ok", groupId: "g1" },
      { id: "a_other", platform: "douyin", display_name: "别的组账号", state: "expired", displayState: "expired", groupId: "g2" },
    ],
  });

  assert.match(ui.html, /AssureLane 的平台账号/);
  assert.match(ui.html, /data-addopen[^>]*>接入账号<\/button>/);
  assert.doesNotMatch(ui.html, /<table\b/, "账号分段不用表格（没有账号组表格，也不用账号表）");
  assert.doesNotMatch(ui.html, /另一个组|别的组账号|新建账号组|切过去/);
  assert.doesNotMatch(ui.html, /Hifabu 账号/, "Hifabu 账号已搬离账号分段");

  await ui.click({ tab: "devices" });
  assert.match(ui.html, /<dt>登录的账号<\/dt><dd><span>demo@example\.com[\s\S]*退出这台/, "Hifabu 账号在「这台发布机」的详情里");
});

test("ACC-layout-07：正常账号行不带状态标签和颜色；要重新登录的有红字和主按钮「重新登录」", async () => {
  const ui = await openSystem({
    accounts: [
      { id: "a_ok", platform: "bilibili", display_name: "AssureLane", state: "ok", displayState: "ok", lastCheckedAt: Date.now() },
      { id: "a_bad", platform: "tiktok", display_name: "AssureLane", state: "expired", displayState: "expired", lastCheckedAt: Date.now() },
    ],
  });

  const parts = ui.html.split('<div class="acc-item');
  const okBlock = parts.find((p) => p.includes('data-acc="a_ok"')) ?? "";
  assert.ok(okBlock, "找到正常账号行");
  assert.match(okBlock, /data-logo="bilibili"/);
  assert.match(okBlock, /B站/);
  assert.match(okBlock, /AssureLane/);
  assert.doesNotMatch(okBlock, /class="st\b|say bad|dot bad|正常|检查过|今天还能发|data-login|退出登录/, "正常账号不带状态标签、颜色和操作按钮");
  assert.match(okBlock, /data-accmenu="a_ok"[^>]*aria-label="更多：改名、换号、移除">⋯<\/button>/);

  const badBlock = parts.find((p) => p.includes('data-acc="a_bad"')) ?? "";
  assert.ok(badBlock, "找到要重新登录的账号行");
  assert.match(badBlock, /class="say bad"><i class="dot bad"><\/i>要重新登录<\/span>/);
  assert.match(badBlock, /class="btn pri" data-login="a_bad">重新登录<\/button>/);
});

test("ACC-layout-07：「⋯」菜单含改名、换号、移除（无独立退出登录），点外面或 Esc 收起", async () => {
  const ui = await openSystem({
    accounts: [{ id: "a_bili", platform: "bilibili", display_name: "AssureLane", state: "ok", displayState: "ok" }],
  });

  assert.doesNotMatch(ui.html, /class="more-menu"/, "默认菜单收起");
  await ui.click({ accmenu: "a_bili" }, { inWrap: true });
  const menu = ui.html.match(/<div class="more-menu"[\s\S]*?<\/div>/)?.[0] ?? "";
  assert.ok(menu, "点「⋯」展开菜单");
  const items = [...menu.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map((m) => m[1]);
  assert.deepEqual(items, ["改名", "换号", "移除"]);
  assert.doesNotMatch(ui.html, />退出登录</, "退出登录已合并进换号（A18）");

  await ui.clickOutside();
  assert.doesNotMatch(ui.html, /class="more-menu"/, "点菜单外面收起");

  await ui.click({ accmenu: "a_bili" }, { inWrap: true });
  assert.match(ui.html, /class="more-menu"/);
  await ui.pressEscape();
  assert.doesNotMatch(ui.html, /class="more-menu"/, "按 Esc 收起");
});

test("ACC-layout-07（走查 A2）：网页上移除账号要确认一次，确认后调用 DELETE 并刷新，报错原地可见", async () => {
  let blocked = true;
  const accounts = [
    { id: "a_bili", platform: "bilibili", display_name: "主号", state: "ok", displayState: "ok" },
    { id: "a_xhs", platform: "xiaohongshu", display_name: "小红书号", state: "ok", displayState: "ok" },
  ];
  const ui = await openSystem({
    accounts,
    onDelete: (id) => {
      if (blocked) return { error: "这个账号还有 1 条发布在队列里或正在跑：等它们结束，或先取消对应排期，再移除账号" };
      const idx = accounts.findIndex((a) => a.id === id);
      if (idx >= 0) accounts.splice(idx, 1);
      return { accountId: id, removed: true };
    },
  });

  // 点「⋯」→「移除」：先出确认，不直接删
  await ui.click({ accmenu: "a_bili" }, { inWrap: true });
  await ui.click({ remove: "a_bili" }, { inWrap: true });
  assert.equal(ui.requests.filter((r) => r.method === "DELETE").length, 0, "未确认前不发 DELETE");
  assert.match(ui.html, /从「AssureLane」移除 B站 账号「主号」/);
  assert.match(ui.html, /data-removeyes="a_bili"[^>]*>确认移除/);

  // 取消不删
  await ui.click({ removeno: "" });
  assert.doesNotMatch(ui.html, /data-removeyes/);
  assert.equal(ui.requests.filter((r) => r.method === "DELETE").length, 0);

  // 后端拒绝移除（有排队发布）：原地提示原因，不静默
  await ui.click({ accmenu: "a_bili" }, { inWrap: true });
  await ui.click({ remove: "a_bili" }, { inWrap: true });
  await ui.click({ removeyes: "a_bili" });
  assert.equal(ui.requests.filter((r) => r.method === "DELETE").length, 1);
  assert.match(ui.html, /还有 1 条发布在队列里或正在跑/);
  assert.match(ui.html, /data-acc="a_bili"/, "失败时账号仍在列表里");

  // 允许移除后确认：发出 DELETE，账号从列表消失并刷新侧栏计数
  blocked = false;
  const beforeHealth = ui.healthRefreshes;
  await ui.click({ removeyes: "a_bili" });
  assert.equal(ui.requests.filter((r) => r.method === "DELETE" && r.path === "/api/accounts/a_bili").length, 2);
  assert.doesNotMatch(ui.html, /data-acc="a_bili"/, "确认移除后账号从页面消失");
  assert.match(ui.html, /data-acc="a_xhs"/, "其他账号保留");
  assert.ok(ui.healthRefreshes > beforeHealth, "刷新侧栏账号计数");
  assert.equal(ui.toasts.at(-1), "已移除账号");
});

test("ACC-layout-07：没有账号组时不画账号组表格，提示去左上角新建", async () => {
  const ui = await openSystem({ current: null, groups: [], accounts: [] });
  assert.doesNotMatch(ui.html, /<table\b/);
  assert.match(ui.html, /还没有账号组/);
});

test("ACC-layout-07（HTTP 闭环）：真实 daemon 的 DELETE /api/accounts/:id 移除账号并保留发布历史", async () => {
  const home = mkdtempSync(join(tmpdir(), "vk-acc-remove-"));
  const prevHome = process.env.HIFABU_HOME;
  process.env.HIFABU_HOME = home;
  let daemon;
  const core = await import("../src/index.mjs");
  try {
    const store = await import("../src/store.mjs");
    const { createCoreHandlers } = await import("../src/handlers.mjs");
    const { startDaemon } = await import("../src/daemon.mjs");
    core.migrate();
    const handlers = createCoreHandlers({ adapters: [{ platform: "bilibili", adapter: { ready: () => null } }], log: () => {} });
    const g = handlers["group.add"]({ name: "AssureLane" });
    const added = handlers["account.add"]({ platform: "bilibili", name: "AssureLane", group: g.id });
    daemon = await startDaemon({ handlers, port: 0, offline: true, runQueue: false, log: () => {} });
    const base = `http://127.0.0.1:${daemon.port}`;

    const res = await fetch(`${base}/api/accounts/${encodeURIComponent(added.id)}`, {
      method: "DELETE",
      headers: { "x-vk-origin": "web" },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.removed, true);
    assert.equal(body.accountId, added.id);

    const afterList = await fetch(`${base}/api/accounts?group=${encodeURIComponent(g.id)}`).then((r) => r.json());
    assert.deepEqual(afterList.accounts, [], "移除后账号列表不再包含该账号");
    assert.ok(core.open().prepare("SELECT removed_at FROM account WHERE id = ?").get(added.id)?.removed_at > 0, "数据库仅软移除");
  } finally {
    await daemon?.close?.();
    core.close();
    if (prevHome === undefined) delete process.env.HIFABU_HOME;
    else process.env.HIFABU_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test("ACC-bi-12：系统页只给支持取样的账号显示入口，能审核、删除或明确发送", async () => {
  const capturedAt = Date.now();
  const sample = {
    id: "sample-one", accountId: "bili", platform: "bilibili", capturedAt, fieldCount: 1, responseCount: 1,
    responses: [{ request: { method: "GET" }, response: { "<unsafe-key>": "<x>" } }],
  };
  const page = await openSystem({
    accounts: [
      { id: "bili", platform: "bilibili", state: "ok", last_ok_at: capturedAt },
      { id: "dy", platform: "douyin", state: "ok", last_ok_at: capturedAt },
    ],
    samples: { platforms: [{ platform: "bilibili", purpose: "需要 B 站的数据样本。" }], samples: [] },
    onPost(path) {
      if (path === "/api/samples/capture") return { sample };
      if (path === "/api/samples/sample-one/send") return { id: sample.id, sentAt: Date.now() };
    },
  });
  assert.match(page.html, /data-sample-capture="bili"/);
  assert.doesNotMatch(page.html, /data-sample-capture="dy"/);

  await page.click({ sampleCapture: "bili" });
  assert.match(page.html, /取到 1 个接口响应、1 个字段/);
  assert.match(page.html, /<summary>查看要发送的内容<\/summary>/);
  assert.match(page.html, /&lt;unsafe-key&gt;/);
  assert.doesNotMatch(page.html, /<unsafe-key>/);
  assert.equal(page.requests.filter(({ path }) => path.endsWith("/send")).length, 0);

  await page.click({ sampleDelete: sample.id });
  assert(!page.html.includes("查看要发送的内容"));
  assert.match(page.html, /data-sample-capture="bili"/);
  assert(page.requests.some(({ path, method }) => path === "/api/samples/sample-one" && method === "DELETE"));

  await page.click({ sampleCapture: "bili" });
  await page.click({ sampleSend: sample.id });
  assert.match(page.html, /已发送，谢谢/);
  assert(!page.html.includes("查看要发送的内容"));
  assert.equal(page.requests.filter(({ path }) => path.endsWith("/send")).length, 1);
});

test("ACC-sample-done-01：系统页不再请用户取 B 站、抖音样本，视频号保留，已有样本照常能审核", async () => {
  const capturedAt = Date.now();
  const pending = (accountId, platform) => ({
    id: `pending-${accountId}`, accountId, platform, capturedAt, fieldCount: 1, responseCount: 1, responses: [],
  });
  const failure = (accountId) => ({
    type: "component.failed", created_at: capturedAt + 1,
    payload: { component: "samples.capture", accountId, error_code: "samples_login_required",
      message: "先去登录，再取样本。不影响发布。",
      diagnostic: { stage: "wait_for_api", reason: "login_page", responses: [] } },
  });
  for (const state of ["ok", "expired"]) {
    for (const samples of [[], [pending("bili", "bilibili"), pending("dy", "douyin")]]) {
      const page = await openSystem({
        accounts: [["bili", "bilibili"], ["dy", "douyin"], ["sph", "shipinhao"]]
          .map(([id, platform]) => ({ id, platform, state, last_ok_at: capturedAt })),
        samples: {
          platforms: [{ platform: "shipinhao", purpose: "需要视频号的数据样本。" }],
          done: ["bilibili", "douyin"], samples,
        },
        eventRows: [failure("bili"), failure("dy")],
      });
      assert.doesNotMatch(page.html, /data-sample-capture="(bili|dy)"/);
      assert.doesNotMatch(page.html, /data-sample-diagnostic="(bili|dy)"|这份样本是在本次取样失败前取得的/);
      // 剩下唯一一处「取样本」提示属于视频号。
      assert.equal((page.html.match(/需要视频号的数据样本|再取样本/g) ?? []).length, 1);
      assert.equal(page.html.includes('data-sample-capture="sph"'), state === "ok");
      for (const { id } of samples) {
        assert.match(page.html, new RegExp(`data-sample-full="${id}"`));
        assert.match(page.html, new RegExp(`data-sample-send="${id}"`));
        assert.match(page.html, new RegExp(`data-sample-delete="${id}"`));
      }
    }
  }
});

test("ACC-bi-13：取样失败后系统页保留技术诊断，并给需要登录的账号一个登录入口", async () => {
  const now = Date.now();
  const eventRows = [];
  const page = await openSystem({
    accounts: [{ id: "dy", platform: "douyin", state: "ok", last_ok_at: now }],
    samples: { platforms: [{ platform: "douyin", purpose: "需要抖音的数据样本。" }], samples: [] },
    eventRows,
    onPost(path) {
      if (path !== "/api/samples/capture") return;
      const error = "先去登录，再取样本。不影响发布。";
      const code = "samples_login_required";
      eventRows.push({
        created_at: now + 1,
        payload: { component: "samples.capture", accountId: "dy", error_code: code, message: error, diagnostic: {
          stage: "wait_for_api", reason: "login_request",
          location: { domain: "creator.douyin.com", path: "/content/<x>" },
          responses: [{ domain: "creator.douyin.com", type: "XHR", status: 200, count: 13 }],
        } },
      });
      return { error, code };
    },
  });
  await page.click({ sampleCapture: "dy" });
  assert.match(page.html, /先去登录，再取样本。不影响发布。/);
  assert.match(page.html, /data-login="dy"[^>]*>去登录/);
  assert.match(page.html, /<summary>取样诊断<\/summary>/);
  assert.match(page.html, /samples_login_required · 等接口 · 页面请求登录二维码或轮询扫码结果/);
  assert.match(page.html, /creator\.douyin\.com\/content\/&lt;x&gt;/);
  assert.match(page.html, /creator\.douyin\.com · XHR · 200（13 次）/);
  assert.doesNotMatch(page.html, /data-sample-send/);
});

for (const { label, offsets, showFailure } of [
  { label: "只有失败，没有待发送样本", offsets: [], showFailure: true },
  { label: "待发送样本比失败早 5 秒", offsets: [-5_000], showFailure: true },
  { label: "最新的待发送样本比失败晚 5 秒", offsets: [-5_000, 5_000], showFailure: false },
]) {
  test(`ACC-bi-13：重新打开系统页，${label}`, async () => {
    const failedAt = Date.now() - 10_000;
    const message = "先去登录，再取样本。不影响发布。";
    const samples = offsets.map((offset, index) => ({
      id: `sample-${index}`, accountId: "dy", platform: "douyin", capturedAt: failedAt + offset,
      fieldCount: 1, responseCount: 1, responses: [],
    }));
    const page = await openSystem({
      accounts: [{ id: "dy", platform: "douyin", state: "expired", last_ok_at: failedAt - 60_000 }],
      samples: { platforms: [{ platform: "douyin", purpose: "需要抖音的数据样本。" }], samples },
      eventRows: [{
        created_at: failedAt,
        payload: { component: "samples.capture", accountId: "dy", error_code: "samples_login_required", message, diagnostic: {
          stage: "wait_for_api", reason: "login_request", responses: [],
        } },
      }],
    });

    assert.equal(page.html.includes(message), showFailure);
    assert.equal(page.html.includes('<details class="sample-diagnostic" data-sample-diagnostic="dy"'), showFailure);
    assert.equal(page.html.includes("samples_login_required · 等接口 · 页面请求登录二维码或轮询扫码结果"), showFailure);
    assert.equal(page.html.includes("这份样本是在本次取样失败前取得的。"), showFailure && samples.length > 0);
    assert.equal((page.html.match(/data-sample-send=/g) ?? []).length, samples.length);
    for (const { id } of samples) {
      assert.match(page.html, new RegExp(`<button[^>]*data-sample-send="${id}"[^>]*>发送</button>`));
    }
  });
}

// ── ACC-add-logo-01 / 02：接入账号选平台的列表 ────────────────────────────

const PICK_PLATFORMS = ["bilibili", "douyin", "shipinhao", "tiktok", "tiktok-api", "xiaohongshu"].map((platform) => ({ platform }));
const BILI = { id: "a_bili", platform: "bilibili", display_name: "主号", state: "ok", displayState: "ok" };
const TK = { id: "a_tk", platform: "tiktok", display_name: "主号", state: "ok", displayState: "ok" };

async function openPickerPage(options = {}) {
  const ui = await openSystem({ platforms: PICK_PLATFORMS, accounts: [BILI, TK], ...options });
  if (!ui.html.includes('id="addrow"')) await ui.click({ addopen: "" });
  return ui;
}
const pickButton = (ui) => ui.html.match(/<button[^>]*id="add-platform"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? "";
const pickOptions = (ui) => [...ui.html.matchAll(/<li ([^>]*)>([\s\S]*?)<\/li>/g)].map((m) => ({
  platform: m[1].match(/data-pfopt="([^"]+)"/)[1],
  selected: /aria-selected="true"/.test(m[1]),
  disabled: /aria-disabled="true"/.test(m[1]),
  active: /class="[^"]*\bactive\b/.test(m[1]),
  text: m[2].replace(/<[^>]+>/g, ""),
  html: m[2],
}));
const shownPlatform = (ui) => pickButton(ui).match(/data-logo="([^"]+)"/)?.[1];
const isOpen = (ui) => /role="listbox"/.test(ui.html);
const activeOf = (ui) => ui.html.match(/aria-activedescendant="add-pf-([^"]+)"/)?.[1];

test("ACC-add-logo-01：每个平台前有标志、按钮上也有；已接入的仍列出、写「已接入」、不能选（TikTok 两种接法算一个）", async () => {
  const ui = await openPickerPage();
  assert.doesNotMatch(ui.html, /<select id="add-platform"/);
  assert.equal(shownPlatform(ui), "douyin", "默认是第一个可接的，按钮上带它的标志");
  assert.match(pickButton(ui), /<\/span><span>抖音<\/span>/);
  await ui.click({ pftoggle: "" });
  const options = pickOptions(ui);
  assert.deepEqual(options.map((o) => o.platform), PICK_PLATFORMS.map((p) => p.platform), "来源仍是平台清单，顺序不变");
  for (const o of options) assert.match(o.html, /^<span aria-hidden="true"><span class="pf [^"]+" data-logo="[^"]+"/, `${o.platform} 前面是标志`);
  assert.deepEqual(options.filter((o) => o.disabled).map((o) => o.platform), ["bilibili", "tiktok", "tiktok-api"]);
  for (const o of options) assert.equal(o.text.endsWith("已接入"), o.disabled);
  await ui.click({ pfopt: "bilibili" });
  assert.equal(shownPlatform(ui), "douyin", "已接入的点了不选");
  assert.ok(isOpen(ui));
});

test("ACC-add-logo-02：回车、空格、方向键打开；上下键跳过不能选的；回车选中，焦点回按钮", async () => {
  for (const open of ["Enter", " ", "ArrowDown", "ArrowUp"]) {
    const ui = await openPickerPage();
    ui.blur();
    assert.equal(await ui.key(open), true, "拦掉默认动作，不会再触发一次点击");
    assert.ok(isOpen(ui), `${JSON.stringify(open)} 打开`);
    assert.equal(activeOf(ui), "douyin");
    assert.equal(ui.focused, "add-platform");
  }
  const ui = await openPickerPage();
  await ui.key("Enter");
  await ui.key("ArrowUp");
  assert.equal(activeOf(ui), "douyin", "到头停住（上面是已接入的 B 站）");
  await ui.key("ArrowDown");
  assert.equal(activeOf(ui), "shipinhao");
  await ui.key("ArrowDown");
  assert.equal(activeOf(ui), "xiaohongshu", "跳过两个 TikTok");
  await ui.key("ArrowDown");
  assert.equal(activeOf(ui), "xiaohongshu");
  assert.equal(shownPlatform(ui), "douyin", "只移动高亮，还没改选择");
  ui.blur();
  await ui.key("Enter");
  assert.equal(isOpen(ui), false);
  assert.equal(shownPlatform(ui), "xiaohongshu");
  assert.equal(ui.focused, "add-platform");
  await ui.key("Enter");
  assert.deepEqual(pickOptions(ui).filter((o) => o.selected).map((o) => o.platform), ["xiaohongshu"]);
});

test("ACC-add-logo-02：Esc、点外面、Tab 关闭且不改选择；Esc 和点空白处焦点回按钮，点别的控件不抢焦点", async () => {
  const ui = await openPickerPage();
  const moved = async () => { await ui.key("Enter"); await ui.key("ArrowDown"); ui.blur(); };
  await moved();
  await ui.key("Escape");
  assert.deepEqual([isOpen(ui), shownPlatform(ui), ui.focused], [false, "douyin", "add-platform"]);
  await moved();
  await ui.clickOutside();
  assert.deepEqual([isOpen(ui), shownPlatform(ui), ui.focused], [false, "douyin", "add-platform"]);
  await moved();
  await ui.clickOutside({ control: true });
  assert.deepEqual([isOpen(ui), shownPlatform(ui), ui.focused], [false, "douyin", null]);
  await moved();
  assert.equal(await ui.key("Tab"), false, "Tab 照常移到下一个控件");
  assert.deepEqual([isOpen(ui), shownPlatform(ui)], [false, "douyin"]);
});

test("ACC-add-logo-02：列表开着时整页重画，打开状态、高亮和焦点都还在", async () => {
  const ui = await openPickerPage();
  await ui.key("Enter");
  await ui.key("ArrowDown");
  await ui.redraw();
  assert.ok(isOpen(ui));
  assert.equal(activeOf(ui), "shipinhao");
  assert.deepEqual(pickOptions(ui).filter((o) => o.active).map((o) => o.platform), ["shipinhao"]);
  // 焦点靠按钮固定的 id：draw() 重画后按 id 放回去。
  assert.match(pickButton(ui), /id="add-platform"[^>]*aria-expanded="true"/);
});

test("ACC-add-logo-01：看到的和提交的是同一个平台（默认、链接带了已接入的平台、选过之后）", async () => {
  for (const [options, pick, expected] of [
    [{}, null, "douyin"],
    [{ search: "?platform=bilibili" }, null, "douyin"],
    [{ search: "?platform=shipinhao" }, null, "shipinhao"],
    [{}, "xiaohongshu", "xiaohongshu"],
  ]) {
    const ui = await openPickerPage({ ...options, onPost: (path) => (path === "/api/accounts" ? { id: "a_new", existed: true } : null) });
    if (pick) { await ui.click({ pftoggle: "" }); await ui.click({ pfopt: pick }); }
    assert.equal(shownPlatform(ui), expected);
    ui.type("add-name", "新号");
    await ui.click({ add: "" });
    assert.equal(ui.requests.find((r) => r.method === "POST" && r.path === "/api/accounts").args.platform, expected);
  }
});

test("ACC-add-logo-01：选别的平台收起安装步骤，重选原来的不收", async () => {
  const ui = await openPickerPage({ accounts: [TK], components: [{ name: "biliup", installed: false, size: 1000 }] });
  assert.equal(shownPlatform(ui), "bilibili");
  ui.type("add-name", "新号");
  await ui.click({ add: "" });
  const installing = () => /class="subin wait"/.test(ui.html);
  assert.ok(installing());
  await ui.click({ pftoggle: "" });
  await ui.click({ pfopt: "bilibili" });
  assert.ok(installing());
  await ui.click({ pftoggle: "" });
  await ui.click({ pfopt: "douyin" });
  assert.equal(installing(), false);
});

test("ACC-add-logo-01：正在安装组件时平台按钮禁用", async () => {
  const ui = await openPickerPage({
    accounts: [TK],
    components: [{ name: "biliup", installed: false, size: 1000 }],
    onPost: (path) => (path.startsWith("/api/components/") ? new Promise(() => {}) : null),
  });
  ui.type("add-name", "新号");
  await ui.click({ add: "" });
  void ui.click({ component: "biliup" });
  await settle();
  assert.match(pickButton(ui), / disabled>/);
});
