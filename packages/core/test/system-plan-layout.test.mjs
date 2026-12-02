// ACC-layout-14：系统 · 发布方案一行一种成片，没有表头；平台规则默认收起可展开；文案用「送到」。
// 离线运行，不碰任何真实平台。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const pub = (file) => readFileSync(new URL(`../../web/public/${file}`, import.meta.url), "utf8");
const settle = () => new Promise((r) => setTimeout(r, 15));

const DEFAULT_PLAN = () => ({
  group: { id: "g1", name: "AssureLane" },
  isDefault: true,
  rows: [
    {
      kind: "*",
      language: "*",
      label: "成片 · 所有语言",
      platformList: null,
      platforms: [
        { platform: "xiaohongshu", name: "小红书", connected: true },
        { platform: "bilibili", name: "B站", connected: true },
        { platform: "douyin", name: "抖音", connected: true },
      ],
      delayDays: 0,
      rhythm: "每支成片发到所有接入的平台（默认方案）",
    },
  ],
  groupPlatforms: [
    { platform: "xiaohongshu", name: "小红书" },
    { platform: "bilibili", name: "B站" },
    { platform: "douyin", name: "抖音" },
  ],
  installedPlatforms: [
    { platform: "xiaohongshu", name: "小红书" },
    { platform: "bilibili", name: "B站" },
    { platform: "douyin", name: "抖音" },
    { platform: "tiktok", name: "TikTok" },
    { platform: "youtube", name: "YouTube" },
  ],
  rules: [
    { platform: "xiaohongshu", name: "小红书", dailyCap: 10, capIsDefault: true, minGapMinutes: 10, gapIsDefault: true },
    { platform: "bilibili", name: "B站", dailyCap: 10, capIsDefault: true, minGapMinutes: 10, gapIsDefault: true },
  ],
});

async function openPlan({
  current = { id: "g1", name: "AssureLane" },
  plan = DEFAULT_PLAN(),
  planError = null,
  onPost = null,
} = {}) {
  const requests = [];
  const mainEvents = {};
  const toasts = [];
  let html = "";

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
    getElementById: (id) => (id === "main" ? main : null),
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const window = { addEventListener() {} };
  const context = vm.createContext({
    window,
    document,
    history: { state: null, replaceState(s) { this.state = s; } },
    URLSearchParams,
    location: { search: "", hash: "#tab=plan", reload() {}, replace() {} },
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
      if (path === "/api/bootstrap") return ok({ current, groups: current ? [current] : [], accounts: [] });
      if (path.startsWith("/api/accounts?")) return ok({ accounts: [] });
      if (path === "/api/platforms") return ok({ platforms: [] });
      if (path.startsWith("/api/machine")) return ok({ online: true, name: "演示发布机" });
      if (path === "/api/today") return ok({ awaiting: [], problems: [], others: [] });
      if (path === "/api/components") return ok({ components: [] });
      if (path === "/api/cloud/status") return ok({ loggedIn: true, email: "demo@example.com", role: "executor", relayEnabled: true, reachable: true });
      if (path === "/api/relay") return ok({ configured: false, failures: [], downloading: [], recent: [] });
      if (path === "/api/update") return ok({ version: "0.3.9" });
      if (path.startsWith("/api/egress")) return ok({ paused: [], lines: [], notes: [] });
      if (method === "GET" && path.startsWith("/api/plan")) {
        if (planError) return fail(planError, 500);
        return ok(typeof plan === "function" ? plan() : plan);
      }
      if (method === "POST" && onPost) {
        const res = await onPost(path, args);
        if (res) return res.error ? fail(res.error) : ok(res);
      }
      if (path === "/api/login-check/time") return ok({ time: "09:00" });
      if (path === "/api/channels/feishu/status") return ok({ state: "off" });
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

  const click = async (dataset) => {
    const target = { closest: () => ({ dataset }) };
    for (const fn of mainEvents.click ?? []) await fn({ target, preventDefault() {}, stopPropagation() {} });
    await settle();
  };
  const input = async (target) => {
    for (const fn of mainEvents.input ?? []) await fn({ target });
    await settle();
  };
  const change = async (target) => {
    for (const fn of mainEvents.change ?? []) await fn({ target });
    await settle();
  };

  return {
    get html() { return html; },
    requests,
    toasts,
    click,
    input,
    change,
  };
}

test("ACC-layout-14：一行一种成片，没有表头和表格；默认收起平台规则；文案用「送到」", async () => {
  const custom = DEFAULT_PLAN();
  custom.isDefault = false;
  custom.rows = [
    {
      kind: "video",
      language: "zh",
      label: "视频 · 中文",
      platformList: ["xiaohongshu", "bilibili", "douyin"],
      platforms: [
        { platform: "xiaohongshu", name: "小红书", connected: true },
        { platform: "bilibili", name: "B站", connected: true },
        { platform: "douyin", name: "抖音", connected: true },
      ],
      delayDays: 0,
      rhythm: "尽快：送到后马上排最近的可用时间",
    },
    {
      kind: "video",
      language: "en",
      label: "视频 · English",
      platformList: ["tiktok", "youtube"],
      platforms: [
        { platform: "tiktok", name: "TikTok", connected: true },
        { platform: "youtube", name: "YouTube", connected: true },
      ],
      delayDays: 2,
      rhythm: "送到后第 2 天起排",
    },
  ];
  const ui = await openPlan({ plan: custom });

  assert.match(ui.html, /哪一版成片发到哪些平台。新作品送到时按这个排，每条仍然要你确认。/);
  assert.match(ui.html, /data-planadd[^>]*>加一行<\/button>/);
  assert.match(ui.html, /data-planreset[^>]*>恢复默认方案<\/button>/);

  // 无表格、无表头、无「入库」、无虚构的横竖缩略图占位块
  assert.doesNotMatch(ui.html, /<table\b|<thead\b|<th\b/, "发布方案不用表格与表头");
  assert.doesNotMatch(ui.html, /入库/, "文案里不能出现「入库」");
  assert.doesNotMatch(ui.html, /class="th\b/, "数据里没有横竖屏维度，不画假缩略图");

  // 一行一种成片，带平台标志与平台名，节奏为「送到后马上排」或「送到后第 N 天起排」
  assert.equal((ui.html.match(/class="plan-row"/g) ?? []).length, 2);
  assert.match(ui.html, /class="plan-name">视频 · 中文<\/div>/);
  assert.match(ui.html, /class="plan-name">视频 · English<\/div>/);
  assert.match(ui.html, /aria-label="小红书"[^>]*><\/span>小红书/);
  assert.match(ui.html, /aria-label="B站"[^>]*><\/span>B站/);
  assert.match(ui.html, /aria-label="TikTok"[^>]*><\/span>TikTok/);
  assert.match(ui.html, /class="plan-rhythm">送到后马上排<\/span>/);
  assert.match(ui.html, /class="plan-rhythm">送到后第 2 天起排<\/span>/);
  assert.match(ui.html, /data-plan="0"[^>]*>改<\/button>/);
  assert.match(ui.html, /data-plan="1"[^>]*>改<\/button>/);

  // 平台规则默认收起，内容完整保留（含 TikTok 官方接口与改时间说明），点击可展开/收起
  assert.match(ui.html, /<details class="panel plan-rules"><summary id="plan-rules" data-planrules>平台规则<\/summary>/);
  assert.match(ui.html, /<dt>确认<\/dt><dd>每一条都要你确认后才会发<\/dd>/);
  assert.match(ui.html, /<dt>TikTok 官方接口<\/dt><dd>单独确认，由你选择隐私级别<\/dd>/);
  assert.match(ui.html, /<dt>每天最多<\/dt><dd><div>每个账号 10 条 <span class="sub">默认值<\/span><\/div><\/dd>/);
  assert.match(ui.html, /<dt>间隔<\/dt><dd><div>同一个账号两条之间至少隔 10 分钟 <span class="sub">默认值<\/span><\/div><\/dd>/);
  assert.match(ui.html, /<dt>AI 标注<\/dt><dd>每个平台按它的要求标注<\/dd>/);
  assert.match(ui.html, /你改的时间碰到规则时，会当场告诉你并给出最近的可用时间。/);

  await ui.click({ planrules: "" });
  assert.match(ui.html, /<details class="panel plan-rules" open><summary id="plan-rules" data-planrules>平台规则<\/summary>/);
  await ui.click({ planrules: "" });
  assert.match(ui.html, /<details class="panel plan-rules"><summary id="plan-rules" data-planrules>平台规则<\/summary>/);
});

test("ACC-layout-14：默认方案隐藏「恢复默认方案」，改一行、加一行、删一行、恢复默认都照旧工作", async () => {
  let state = DEFAULT_PLAN();
  const ui = await openPlan({
    plan: () => state,
    onPost(path, args) {
      if (path === "/api/plan" && args.remove) {
        state = { ...state, rows: state.rows.filter((r) => !(r.kind === args.kind && r.language === args.language)) };
        return state;
      }
      if (path === "/api/plan") {
        const nextRow = {
          kind: args.kind,
          language: args.language,
          label: `${args.kind === "video" ? "视频" : args.kind === "image" ? "图片" : "成片"} · ${args.language === "zh" ? "中文" : args.language === "en" ? "English" : "所有语言"}`,
          platformList: args.platforms,
          platforms: args.platforms.map((p) => state.installedPlatforms.find((x) => x.platform === p) ?? { platform: p, name: p }),
          delayDays: args.delayDays,
          rhythm: args.delayDays > 0 ? `送到后第 ${args.delayDays} 天起排` : "尽快：送到后马上排最近的可用时间",
        };
        const idx = state.rows.findIndex((r) => r.kind === args.kind && r.language === args.language);
        const rows = idx < 0 ? [...state.rows, nextRow] : state.rows.map((r, i) => (i === idx ? nextRow : r));
        state = { ...state, isDefault: false, rows };
        return state;
      }
      if (path === "/api/plan/reset") {
        state = DEFAULT_PLAN();
        return state;
      }
      return null;
    },
  });

  // 默认方案：不显示「恢复默认方案」，节奏显示「送到后马上排」
  assert.doesNotMatch(ui.html, /data-planreset/);
  assert.match(ui.html, /class="plan-name">成片 · 所有语言<\/div>/);
  assert.match(ui.html, /class="plan-rhythm">送到后马上排<\/span>/);

  // 1) 点「改」，改天数和平台后保存
  await ui.click({ plan: "0" });
  assert.match(ui.html, /class="plan-edit"/);
  assert.match(ui.html, /节奏：送到后第 <input type="number" id="pe-days"/);
  await ui.change({ dataset: { pePf: "douyin" }, checked: false });
  await ui.input({ id: "pe-days", value: "3" });
  await ui.click({ plansave: "" });

  const editReq = ui.requests.find((r) => r.method === "POST" && r.path === "/api/plan");
  assert.deepEqual(editReq.args, { group: "g1", kind: "*", language: "*", platforms: ["xiaohongshu", "bilibili"], delayDays: 3 });
  assert.match(ui.html, /class="plan-rhythm">送到后第 3 天起排<\/span>/);
  assert.match(ui.html, /data-planreset[^>]*>恢复默认方案<\/button>/);

  // 2) 点「加一行」，选视频 + 中文 + 平台后保存
  await ui.click({ planadd: "" });
  assert.match(ui.html, /id="pe-kind"/);
  assert.match(ui.html, /id="pe-lang"/);
  await ui.change({ id: "pe-kind", value: "video" });
  await ui.change({ id: "pe-lang", value: "zh" });
  await ui.click({ plansave: "" });

  assert.equal((ui.html.match(/class="plan-row"/g) ?? []).length, 2);
  assert.match(ui.html, /class="plan-name">视频 · 中文<\/div>/);

  // 3) 多于一行时可以删掉一行
  await ui.click({ plan: "1" });
  assert.match(ui.html, /data-planremove[^>]*>删掉这一行<\/button>/);
  await ui.click({ planremove: "" });
  assert.equal((ui.html.match(/class="plan-row"/g) ?? []).length, 1);

  // 4) 恢复默认方案
  await ui.click({ planreset: "" });
  assert.ok(ui.requests.some((r) => r.method === "POST" && r.path === "/api/plan/reset"));
  assert.doesNotMatch(ui.html, /data-planreset/);
});

test("ACC-layout-14：无账号组与读不到发布方案时的兜底状态", async () => {
  const noGroup = await openPlan({ current: null });
  assert.match(noGroup.html, /先建一个账号组，再设发布方案。/);

  const broken = await openPlan({ planError: "后端暂时不可用" });
  assert.match(broken.html, /读不到发布方案：后端暂时不可用/);
  assert.match(broken.html, /哪一版成片发到哪些平台/);
});
