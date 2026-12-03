// issue #684 · ACC-layout-02 / ACC-layout-09
// 侧栏只显示当前账号组、切换/新建/改名都在侧栏切换菜单里完成；底部常驻城市和 IP，三种情况与离线可点直达系统页。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";

const shellSrc = readFileSync(new URL("../../web/public/shell.js", import.meta.url), "utf8");
const panelSrc = readFileSync(new URL("../../web/public/panel.js", import.meta.url), "utf8");
const todaySrc = readFileSync(new URL("../../web/public/today.html", import.meta.url), "utf8").match(/<script>([\s\S]*?)<\/script>/)[1];

const HOME = mkdtempSync(join(tmpdir(), "vk-sidebar-layout-"));
process.env.HIFABU_HOME = HOME;

const core = await import("../src/index.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
after(() => core.close());

/** 轻量 DOM 节点：支持 querySelector、closest、事件监听和 <details> 开关，用来在 vm 里直接跑 shell.js。 */
function makeElement(tag, attrs = {}) {
  const listeners = new Map();
  const children = [];
  let _innerHTML = "";
  let _text = "";
  const node = {
    tagName: tag.toUpperCase(),
    attrs: { ...attrs },
    dataset: {},
    classList: {
      _set: new Set((attrs.class ?? "").split(/\s+/).filter(Boolean)),
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      contains(c) { return this._set.has(c); },
    },
    children,
    parentNode: null,
    open: false,
    disabled: Boolean(attrs.disabled),
    hidden: "hidden" in attrs,
    value: attrs.value ?? "",
    defaultValue: attrs.value ?? "",
    get textContent() { return _text + children.map((c) => c.textContent).join(""); },
    set textContent(v) { _text = String(v ?? ""); children.length = 0; },
    _appendText(t) { _text += t; },
    focused: false,
    selected: false,
    clicked: 0,
    scrolled: false,
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k === "class") this.classList._set = new Set(String(v).split(/\s+/).filter(Boolean));
      if (k.startsWith("data-")) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[camel] = String(v);
      }
    },
    removeAttribute(k) { delete this.attrs[k]; },
    getAttribute(k) { return this.attrs[k] ?? null; },
    append(...items) {
      for (const item of items) {
        if (!item) continue;
        item.parentNode = this;
        children.push(item);
      }
    },
    after(item) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      item.parentNode = this.parentNode;
      this.parentNode.children.splice(idx + 1, 0, item);
    },
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    },
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    focus() { this.focused = true; },
    select() { this.selected = true; },
    scrollIntoView() { this.scrolled = true; },
    click() {
      this.clicked += 1;
      return dispatch(this, "click", {});
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    _listeners: listeners,
    matches(sel) { return matchesSelector(this, sel); },
    closest(sel) {
      let cur = this;
      while (cur) {
        if (matchesSelector(cur, sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; },
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (matchesSelector(c, sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    },
    get innerHTML() { return _innerHTML; },
    set innerHTML(html) {
      _innerHTML = String(html ?? "");
      for (const c of children) c.parentNode = null; // 与真实 DOM 一致：重画后旧节点脱离树
      children.length = 0;
      const parsed = parseFragment(_innerHTML);
      for (const c of parsed) {
        c.parentNode = this;
        children.push(c);
      }
    },
  };
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("data-")) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      node.dataset[camel] = String(v);
    }
  }
  return node;
}

function matchesSingle(node, sel) {
  sel = sel.trim();
  if (!sel) return false;
  const tagMatch = /^([a-z0-9]+)/i.exec(sel);
  if (tagMatch && node.tagName !== tagMatch[1].toUpperCase()) return false;
  for (const m of sel.matchAll(/\.([a-z0-9_-]+)/gi)) {
    if (!node.classList.contains(m[1])) return false;
  }
  for (const m of sel.matchAll(/\[([a-z0-9_-]+)(?:="([^"]*)")?\]/gi)) {
    const [, attr, val] = m;
    if (!(attr in node.attrs)) return false;
    if (val !== undefined && node.attrs[attr] !== val) return false;
  }
  return true;
}

function matchesSelector(node, selector) {
  return selector.split(",").some((part) => {
    const tokens = part.trim().split(/\s+/);
    if (!matchesSingle(node, tokens[tokens.length - 1])) return false;
    let cur = node.parentNode;
    for (let i = tokens.length - 2; i >= 0; i--) {
      while (cur && !matchesSingle(cur, tokens[i])) cur = cur.parentNode;
      if (!cur) return false;
      cur = cur.parentNode;
    }
    return true;
  });
}

function parseAttrs(raw) {
  const attrs = {};
  for (const m of raw.matchAll(/([a-z0-9_-]+)(?:="([^"]*)")?/gi)) {
    attrs[m[1]] = m[2] ?? "";
  }
  return attrs;
}

const VOID_TAGS = new Set(["input", "br", "hr", "img"]);
function parseFragment(html) {
  const root = { children: [], textContent: "" };
  const stack = [root];
  const re = /<\/([a-z0-9]+)>|<([a-z0-9]+)([^>]*)>|([^<]+)/gi;
  let m;
  while ((m = re.exec(html))) {
    const parent = stack[stack.length - 1];
    if (m[1]) {
      if (stack.length > 1) stack.pop();
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      const el = makeElement(tag, parseAttrs(m[3] ?? ""));
      el.parentNode = parent === root ? null : parent;
      parent.children.push(el);
      if (!VOID_TAGS.has(tag)) stack.push(el);
    } else if (m[4]) {
      if (parent._appendText) parent._appendText(m[4]);
      else parent.textContent += m[4];
    }
  }
  return root.children;
}

/** 与真实 DOM 一致：传播路径在派发开始时定下（处理中重画也照走），末端是 document，stopPropagation 有效。 */
async function dispatch(target, type, extra = {}) {
  let defaultPrevented = false;
  let stopped = false;
  const event = {
    type,
    target,
    preventDefault() { defaultPrevented = true; },
    stopPropagation() { stopped = true; },
    get defaultPrevented() { return defaultPrevented; },
    ...extra,
  };
  const path = [];
  for (let cur = target; cur; cur = cur.parentNode) path.push(cur);
  const documentListeners = path.at(-1).documentListeners;
  if (documentListeners) path.push({ _listeners: documentListeners });
  const pending = [];
  for (const cur of path) {
    // 监听器同步依次调用，不等异步处理完才冒泡。
    for (const fn of [...(cur._listeners?.get(type) ?? [])]) pending.push(fn(event));
    if (stopped) break;
  }
  await Promise.all(pending);
  return event;
}

function createShellHarness({
  page = "today",
  groups = [],
  current = null,
  snapshotAccounts = [],
  groupAccounts = async () => [],
  machine = { online: true, egress: { place: "美国 洛杉矶", ip: "95.163.196.32", pausedCount: 0 } },
  update = { version: "0.3.9", lastCheck: { latestVersion: "0.3.9", up_to_date: true } },
  today = { awaiting: [], problems: [], others: [] },
  onUseGroup = async () => {},
  onAddGroup = async () => {},
  onRenameGroup = async () => {},
  extraTabs = [],
} = {}) {
  const docListeners = new Map();
  const body = makeElement("body", { "data-page": page });
  body.documentListeners = docListeners;
  const nav = makeElement("nav", { class: "nav" });
  const brand = makeElement("div", { class: "brand" });
  nav.append(brand);
  for (const [key, href, label] of [["today", "today.html", "今天"], ["works", "works.html", "作品"], ["data", "data.html", "数据"], ["system", "system.html", "系统"]]) {
    const a = makeElement("a", { class: "nv", href, "data-key": key });
    a.textContent = label;
    if (key === "today") {
      const b = makeElement("b", { "data-todo": "", hidden: "" });
      a.append(b);
    }
    nav.append(a);
  }
  body.append(nav);
  for (const tabKey of extraTabs) {
    const btn = makeElement("button", { "data-tab": tabKey });
    body.append(btn);
  }

  let reloads = 0;
  const document = {
    readyState: "loading",
    body,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    querySelector: (sel) => (matchesSelector(nav, sel) ? nav : body.querySelector(sel)),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    createElement(tag) {
      if (tag === "template") {
        let html = "";
        return {
          set innerHTML(v) { html = v; },
          get content() { return { firstElementChild: parseFragment(html)[0] ?? null }; },
        };
      }
      return makeElement(tag);
    },
  };
  const VK = {
    ready: async () => {},
    bootstrap: async () => {},
    current: () => current,
    groups: () => groups,
    snapshot: () => ({ accounts: snapshotAccounts }),
    today: async () => today,
    groupAccounts,
    loginState(a) {
      const s = a.displayState ?? a.state ?? "unknown";
      if (s === "ok") return { key: "ok" };
      if (s === "unconfirmed") return { key: "unconfirmed" };
      if (s === "expiring" || s === "expired" || s === "banned") return { key: "relogin" };
      return { key: "down" };
    },
    request: async (path) => {
      if (path.startsWith("/api/machine")) return typeof machine === "function" ? machine() : machine;
      if (path === "/api/update") return typeof update === "function" ? update() : update;
      return {};
    },
    useGroup: onUseGroup,
    addGroup: onAddGroup,
    renameGroup: onRenameGroup,
  };
  const win = { VK, BroadcastChannel: undefined };
  const ctx = vm.createContext({
    window: win,
    document,
    location: { reload() { reloads += 1; } },
    EventSource: undefined,
    setTimeout,
    clearTimeout,
    console,
  });
  vm.runInContext(shellSrc, ctx);
  return {
    shell: win.VKShell,
    nav,
    body,
    get reloads() { return reloads; },
  };
}

// ---------------------------------------------------------------- ACC-layout-02

test("ACC-layout-02 今天页只显示当前账号组，不出现「账号组「X」里还有 N 件事」", async () => {
  const publish = { id: "p_a", platform: "bilibili", state: "pending_confirm", title: "A 组标题", scheduledAt: null };
  const cut = { id: "c_a", title: "A 组成片", versions: [], publishes: [publish] };
  const work = { id: "w_a", title: "AssureLane 本期作品", cuts: [cut] };
  const main = { addEventListener() {}, querySelectorAll: () => [] };
  const win = {
    VK: {
      ready: async () => {},
      current: () => ({ id: "g_a", name: "AssureLane" }),
      works: async () => ({ works: [] }),
      today: async () => ({
        awaiting: [{ workId: work.id, title: work.title, cuts: [cut] }],
        problems: [],
        scheduled: [],
        results: [],
        others: [{ group: { id: "g_b", name: "test" }, awaiting: 2, problems: 1, total: 3 }],
      }),
      work: async () => ({ work }),
      media: (id) => `/media/${id}`,
      request: async () => ({}),
      parseTags: () => [],
    },
    addEventListener() {},
  };
  const doc = { readyState: "loading", getElementById: () => main, addEventListener() {}, querySelectorAll: () => [], documentElement: {} };
  const sandbox = vm.createContext({ window: win, document: doc, MutationObserver: class { observe() {} }, console });
  vm.runInContext(shellSrc, sandbox);
  vm.runInContext(panelSrc, sandbox);
  await vm.runInContext(todaySrc, sandbox);

  assert.match(main.innerHTML, /AssureLane 本期作品/);
  assert.doesNotMatch(main.innerHTML, /账号组「test」里还有/);
  assert.doesNotMatch(main.innerHTML, /切过去/);
  assert.doesNotMatch(main.innerHTML, /这一页只显示当前账号组/);
});

test("ACC-layout-02 两个账号组各有作品与待办时，today / work.list / account.list 只返回当前组", () => {
  core.migrate();
  const h = createCoreHandlers({ adapters: ["bilibili", "xiaohongshu"].map((platform) => ({ platform })), log: () => {} });
  const asset = join(HOME, "clip.mp4");
  writeFileSync(asset, "fake");

  const gA = h["group.add"]({ name: "AssureLane" });
  const accA = h["account.add"]({ platform: "bilibili", name: "A-B站", group: gA.id }).id;
  const wA = h["work.add"]({ title: "A 组作品", source: join(HOME, "a.json"), cuts: [{ title: "主片", versions: [{ language: "zh", asset }] }] });
  core.open().prepare("INSERT INTO publish (id, work_id, account_id, cut_id, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
    .run("pub_a1", wA.id, accA, wA.work.cuts[0].id, "pending_confirm", 1, 1);

  const gB = h["group.add"]({ name: "test" });
  const accB = h["account.add"]({ platform: "xiaohongshu", name: "B-小红书", group: gB.id }).id;
  const wB = h["work.add"]({ title: "B 组作品", source: join(HOME, "b.json"), cuts: [{ title: "主片", versions: [{ language: "zh", asset }] }] });
  core.open().prepare("INSERT INTO publish (id, work_id, account_id, cut_id, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
    .run("pub_b1", wB.id, accB, wB.work.cuts[0].id, "pending_confirm", 2, 2);

  h["group.use"]({ group: gA.id });
  assert.deepEqual(h["today"]({}).awaiting.map((w) => w.title), ["A 组作品"]);
  assert.deepEqual(h["work.list"]({}).works.map((w) => w.title), ["A 组作品"]);
  assert.deepEqual(h["account.list"]({ group: gA.id }).accounts.map((a) => a.display_name), ["A-B站"]);

  h["group.use"]({ group: gB.id });
  assert.deepEqual(h["today"]({}).awaiting.map((w) => w.title), ["B 组作品"]);
  assert.deepEqual(h["work.list"]({}).works.map((w) => w.title), ["B 组作品"]);
  assert.deepEqual(h["account.list"]({ group: gB.id }).accounts.map((a) => a.display_name), ["B-小红书"]);
});

test("ACC-layout-02 侧栏切换菜单支持切换、直接点开新建并聚焦输入框、直接改名（走查 A20）", async () => {
  const calls = { use: [], add: [], rename: [] };
  const gA = { id: "g_a", name: "AssureLane" };
  const gB = { id: "g_b", name: "test" };
  const h = createShellHarness({
    groups: [gA, gB],
    current: gA,
    snapshotAccounts: [
      { id: "a1", groupId: "g_a" },
      { id: "a2", groupId: "g_a" },
      { id: "b1", groupId: "g_b" },
    ],
    today: { awaiting: [], problems: [], others: [{ group: gB, total: 5 }] },
    onUseGroup: async (id) => calls.use.push(id),
    onAddGroup: async (name) => calls.add.push(name),
    onRenameGroup: async (id, name) => calls.rename.push([id, name]),
  });

  await h.shell.render();
  const box = h.nav.querySelector("details.grp");
  assert.ok(box, "侧栏有账号组切换器");
  const summary = box.querySelector("summary");
  assert.match(summary.textContent, /AssureLane/);
  assert.match(summary.textContent, /2 个账号/);
  assert.doesNotMatch(summary.textContent, /个组/, "收起时只写组名和 N 个账号");
  const menu = box.querySelector(".menu");
  assert.doesNotMatch(menu.innerHTML, /件事等你/, "菜单里不展示别的组的待办数");

  // 1. 点「新建账号组」直接出现输入框并聚焦（A20），不跳转系统页
  const addBtn = menu.querySelector("[data-group-add]");
  assert.ok(addBtn);
  await addBtn.click();
  const addInput = menu.querySelector('form[data-group-form="add"] input[name="name"]');
  assert.ok(addInput, "点新建账号组直接出现输入框");
  assert.equal(addInput.focused, true, "输入框自动聚焦，直接能打字");
  addInput.value = "新矩阵";
  await dispatch(menu.querySelector('form[data-group-form="add"]'), "submit");
  assert.deepEqual(calls.add, ["新矩阵"]);
  assert.equal(h.reloads, 1);

  // 2. 点「改名」直接出现输入框并预填原名、聚焦选中；提交调 renameGroup
  box.open = true;
  const renameBtn = menu.querySelector('[data-group-rename="g_a"]');
  assert.ok(renameBtn);
  await renameBtn.click();
  const renInput = menu.querySelector('form[data-group-form="rename"] input[name="name"]');
  assert.ok(renInput);
  assert.equal(renInput.value, "AssureLane");
  assert.equal(renInput.focused, true);
  assert.equal(renInput.selected, true);
  renInput.value = "主频道";
  await dispatch(menu.querySelector('form[data-group-form="rename"]'), "submit");
  assert.deepEqual(calls.rename, [["g_a", "主频道"]]);
  assert.equal(h.reloads, 2);

  // 3. 切换账号组调用 useGroup 并刷新
  const pickB = menu.querySelector('[data-group="g_b"]');
  assert.ok(pickB);
  await pickB.click();
  assert.deepEqual(calls.use, ["g_b"]);
  assert.equal(h.reloads, 3);
});

test("ACC-layout-02 点「新建账号组」「改名」「取消」后事件冒泡到 document 也不收起菜单；点菜单外面才收起", async () => {
  const gA = { id: "g_a", name: "AssureLane" };
  const h = createShellHarness({ groups: [gA], current: gA });
  await h.shell.render();
  const box = h.nav.querySelector("details.grp");
  const menu = box.querySelector(".menu");
  box.open = true;

  await menu.querySelector("[data-group-add]").click();
  assert.equal(box.open, true);
  assert.equal(menu.querySelector('form[data-group-form="add"] input[name="name"]')?.focused, true);

  await menu.querySelector("[data-group-cancel]").click();
  assert.equal(box.open, true);
  assert.equal(menu.querySelector("form"), null);

  await menu.querySelector('[data-group-rename="g_a"]').click();
  assert.equal(box.open, true);
  assert.equal(menu.querySelector('form[data-group-form="rename"] input[name="name"]')?.focused, true);

  await h.nav.querySelector(".brand").click();
  assert.equal(box.open, false);
});

test("ACC-layout-09 / ACC-sysfix-06 待确认、从未登录、没连上、被平台限制的账号不算「要重新登录」", async () => {
  const gA = { id: "g_a", name: "AssureLane" };
  const quiet = [
    { id: "a1", platform: "bilibili", state: "ok", displayState: "unconfirmed" },
    { id: "a2", platform: "youtube", displayState: "unknown" },
    { id: "a3", platform: "tiktok", displayState: "banned" },
    { id: "a_new", platform: "shipinhao", displayState: "expired", last_ok_at: null, credential_ref: null },
  ];
  const none = createShellHarness({ groups: [gA], current: gA, groupAccounts: async () => quiet });
  await none.shell.render();
  assert.doesNotMatch(none.nav.querySelector(".health").innerHTML, /要重新登录/);

  const some = createShellHarness({
    groups: [gA],
    current: gA,
    groupAccounts: async () => [...quiet, { id: "a4", platform: "douyin", displayState: "expired" }, { id: "a5", platform: "bilibili", displayState: "ok", identityConflict: "登录到了别的号" }],
  });
  await some.shell.render();
  assert.match(some.nav.querySelector(".health").innerHTML, /2 个账号要重新登录/);
});

test("ACC-layout-02 还没有账号组时，点开侧栏入口直接出现新建输入框", async () => {
  const created = [];
  const h = createShellHarness({
    groups: [],
    current: null,
    onAddGroup: async (name) => created.push(name),
  });
  await h.shell.render();
  const box = h.nav.querySelector("details.grp");
  assert.ok(box);
  box.open = true;
  await dispatch(box, "toggle");
  const input = box.querySelector('form[data-group-form="add"] input[name="name"]');
  assert.ok(input, "打开空组入口直接显示新建输入框");
  assert.equal(input.focused, true);
  input.value = "第一组";
  await dispatch(box.querySelector('form[data-group-form="add"]'), "submit");
  assert.deepEqual(created, ["第一组"]);
  assert.equal(h.reloads, 1);
});

// ---------------------------------------------------------------- ACC-layout-09

test("ACC-layout-09 侧栏正常状态只常驻城市和 IP，不出现正常标签和今天还能发", async () => {
  const gA = { id: "g_a", name: "AssureLane" };
  const h = createShellHarness({
    groups: [gA],
    current: gA,
    groupAccounts: async () => [
      { id: "a1", platform: "bilibili", displayState: "ok", quota: { cap: 10, used: 1, left: 9 } },
      { id: "a2", platform: "youtube", displayState: "ok" },
    ],
    machine: { online: true, egress: { place: "美国 洛杉矶", ip: "95.163.196.32", pausedCount: 0 } },
    update: { version: "0.3.9", lastCheck: { latestVersion: "0.3.9", up_to_date: true } },
  });
  await h.shell.render();
  const health = h.nav.querySelector(".health");
  assert.ok(health);
  assert.match(health.innerHTML, /美国 洛杉矶 · 95\.163\.196\.32/);
  assert.equal(health.querySelectorAll("a").length, 0, "一切正常时没有提示链接");
  assert.doesNotMatch(health.innerHTML, /登录正常|发布机在线|今天还能发|要重新登录|位置变了|有新版本/);
});

test("ACC-layout-09 三种情况与离线各自出现一行可点提示直达系统页对应位置，且底部常驻城市和 IP（走查 A21）", async () => {
  const gA = { id: "g_a", name: "AssureLane" };
  const h = createShellHarness({
    page: "today",
    groups: [gA],
    current: gA,
    groupAccounts: async () => [
      { id: "a1", platform: "tiktok", displayState: "expired" },
      { id: "a2", platform: "youtube", displayState: "expiring" },
      { id: "a3", platform: "bilibili", displayState: "ok" },
    ],
    machine: { online: false, egress: { place: "日本 东京", ip: "103.5.140.12", pausedCount: 2 } },
    update: { version: "0.3.8", lastCheck: { latestVersion: "0.3.9", up_to_date: false } },
  });
  await h.shell.render();
  const health = h.nav.querySelector(".health");
  assert.ok(health);

  const links = health.querySelectorAll("a");
  assert.deepEqual(
    links.map((a) => [a.getAttribute("href"), a.textContent.trim()]),
    [
      ["/system#tab=accounts", "2 个账号要重新登录"],
      ["/system#tab=devices", "位置变了，暂停发布"],
      ["/system#tab=devices", "有新版本"],
      ["/system#tab=devices", "发布机不在线"],
    ],
  );
  const loc = health.querySelector(".loc");
  assert.ok(loc, "城市和 IP 照旧常驻在底部");
  assert.equal(loc.textContent.trim(), "日本 东京 · 103.5.140.12");
});

test("ACC-layout-09 已在系统页时点击侧栏提示直接切换到对应分段", async () => {
  const gA = { id: "g_a", name: "AssureLane" };
  const h = createShellHarness({
    page: "system",
    groups: [gA],
    current: gA,
    groupAccounts: async () => [{ id: "a1", platform: "tiktok", displayState: "expired" }],
    machine: { online: true, egress: { place: "日本 东京", ip: "103.5.140.12", pausedCount: 1 } },
    update: { version: "0.3.8", lastCheck: { latestVersion: "0.3.9", up_to_date: false } },
    extraTabs: ["accounts", "devices"],
  });
  await h.shell.render();
  const accountsTab = h.body.querySelector('[data-tab="accounts"]');
  const devicesTab = h.body.querySelector('[data-tab="devices"]');
  const [reloginLink, movedLink, updateLink] = h.nav.querySelectorAll(".health a");

  const e1 = await reloginLink.click();
  assert.equal(e1.defaultPrevented, true);
  assert.equal(accountsTab.clicked, 1);

  const e2 = await movedLink.click();
  assert.equal(e2.defaultPrevented, true);
  assert.equal(devicesTab.clicked, 1);

  const e3 = await updateLink.click();
  assert.equal(e3.defaultPrevented, true);
  assert.equal(devicesTab.clicked, 2);
});

test("ACC-layout-02 新建或改名失败时留在表单内显示原因，不静默失败", async () => {
  const gA = { id: "g_a", name: "AssureLane" };
  const h = createShellHarness({
    groups: [gA],
    current: gA,
    onAddGroup: async () => { throw new Error("组名已存在"); },
    onRenameGroup: async () => { throw new Error("不能和别的组重名"); },
  });
  await h.shell.render();
  const menu = h.nav.querySelector("details.grp .menu");

  await menu.querySelector("[data-group-add]").click();
  const addForm = menu.querySelector('form[data-group-form="add"]');
  addForm.querySelector('input[name="name"]').value = "   ";
  await dispatch(addForm, "submit");
  assert.equal(menu.querySelector(".grp-err").textContent, "请填写账号组名称");
  assert.equal(menu.querySelector(".grp-err").hidden, false);

  addForm.querySelector('input[name="name"]').value = "AssureLane";
  await dispatch(addForm, "submit");
  assert.equal(menu.querySelector(".grp-err").textContent, "组名已存在");
  assert.equal(menu.querySelector(".grp-err").hidden, false);
  assert.equal(h.reloads, 0);

  await menu.querySelector("[data-group-cancel]").click();
  await menu.querySelector('[data-group-rename="g_a"]').click();
  const renForm = menu.querySelector('form[data-group-form="rename"]');
  renForm.querySelector('input[name="name"]').value = "重复名";
  await dispatch(renForm, "submit");
  assert.equal(menu.querySelector(".grp-err").textContent, "不能和别的组重名");
  assert.equal(menu.querySelector(".grp-err").hidden, false);
  assert.equal(h.reloads, 0);
});
