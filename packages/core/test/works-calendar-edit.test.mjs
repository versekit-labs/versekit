// 日历上直接改发布时间（#1216，ACC-cal-edit-01 至 09）。
// 页面脚本跑在一个最小的假 DOM 里，请求走真实的 HTTP 分发和真实命令；只用临时库和演示数据，不起后台。
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import vm from "node:vm";

process.env.TZ = "Asia/Shanghai";
process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-cal-edit-"));

const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { createDispatcher } = await import("../src/daemon.mjs");

const WEB = new URL("../../web/public/", import.meta.url);
const readWeb = (file) => readFileSync(new URL(file, WEB), "utf8");
const h = createCoreHandlers({ adapters: ["bilibili", "douyin", "xiaohongshu"].map((platform) => ({ platform })), log: () => {} });
const dispatch = createDispatcher({ handlers: h, offline: true });
const db = () => core.open();
const asset = join(mkdtempSync(join(tmpdir(), "vk-cal-edit-asset-")), "v.mp4");
writeFileSync(asset, "fixture");
before(() => core.migrate());

// ------------------------------------------------------------------ 数据

const p2 = (n) => String(n).padStart(2, "0");
/** 本机钟面，月份从 1 起。用很远的将来，测试不随运行日期变。 */
const wall = (y, mo, d, hh = 0, mi = 0) => new Date(y, mo - 1, d, hh, mi).getTime();
const clock = (t) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
};
const mondayOf = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7));
const weekHash = (t) => `#view=week&off=${Math.round((mondayOf(new Date(t)) - mondayOf(new Date())) / 6048e5)}`;
const monthHash = (t) => {
  const d = new Date(t), now = new Date();
  return `#view=month&off=${(d.getFullYear() - now.getFullYear()) * 12 + d.getMonth() - now.getMonth()}`;
};

let seq = 0;
function newGroup() {
  const n = ++seq;
  const group = store.addGroup({ name: `g${n}` });
  const add = (platform, tag = "") => store.addAccount({ platform, handle: `u${n}-${platform}${tag}`, groupId: group.id }).id;
  const accounts = { bilibili: add("bilibili"), douyin: add("douyin"), xiaohongshu: add("xiaohongshu") };
  return { group, accounts, add };
}
function newWork(title, cutTitles = ["成片一"]) {
  const { id: workId } = store.upsertWork({
    title,
    source: `${asset}#${++seq}`,
    cuts: cutTitles.map((t) => ({ title: t, copy: { title: "标题", body: "正文", tags: [] }, versions: [{ language: "zh", asset }] })),
  });
  return { workId, cuts: store.showWork(workId).cuts.map((c) => c.id) };
}
function draft(g, work, platform, at, { cut = 0, approve = true, account = g.accounts[platform] } = {}) {
  const { id } = store.createPublish({ timeSource: "user", workId: work.workId, accountId: account, cutId: work.cuts[cut], scheduledAt: at, mode: "auto" });
  if (approve) h["publish.approve"]({ publishId: id });
  return id;
}
/** 已经发布或出了问题的稿：直接落到那个状态。 */
function settled(g, work, platform, at, state, options = {}) {
  const id = draft(g, work, platform, at, { approve: false, ...options });
  db().prepare("UPDATE publish SET state = ?, published_at = ? WHERE id = ?").run(state, state === "published" ? at : null, id);
  return id;
}
const row = (id) => db().prepare("SELECT * FROM publish WHERE id = ?").get(id);
const times = (ids) => ids.map((id) => clock(row(id).scheduled_at));

// ------------------------------------------------------------------ 页面

async function openPage(g, hash, { zone = null, storage = null, width = 1360 } = {}) {
  const net = { mode: "ok", sent: [], hold: null };
  const windowListeners = new Map(), docListeners = new Map(), byId = new Map(), attached = [], buttons = new Map();
  const listen = (map) => (type, fn) => map.set(type, [...(map.get(type) ?? []), fn]);
  const document = {
    readyState: "loading", title: "", documentElement: { clientWidth: 1360 }, activeElement: null,
    under: null,
    elementFromPoint() { return this.under; },
    addEventListener: listen(docListeners),
    getElementById: (id) => (id === "resched-live" ? attached.find((e) => e.id === id) ?? null : byId.get(id) ?? byId.set(id, makeEl()).get(id)),
    createElement: () => makeEl(),
    querySelector: () => null,
    querySelectorAll(selector) {
      if (selector !== "[data-time]") return [];
      return [...document.getElementById("list").innerHTML.matchAll(/data-time="([^"]+)"/g)].map(([, key]) =>
        buttons.get(key) ?? buttons.set(key, Object.assign(makeEl(), { dataset: { time: key }, offsetParent: {}, closest: () => null })).get(key));
    },
  };
  function makeEl() {
    const children = new Map(), listeners = new Map(), attrs = new Map(), classes = new Set();
    const el = {
      innerHTML: "", textContent: "", value: "", hidden: false, disabled: false, id: "", className: "", style: {}, dataset: {},
      classList: { add: (c) => classes.add(c), remove: (...c) => c.forEach((x) => classes.delete(x)), toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)), contains: (c) => classes.has(c) },
      addEventListener: listen(listeners),
      fire(type, event = {}) { for (const fn of listeners.get(type) ?? []) fn({ preventDefault() {}, ...event }); },
      querySelector: (s) => children.get(s) ?? children.set(s, makeEl()).get(s),
      querySelectorAll: () => [],
      setAttribute: (k, v) => attrs.set(k, v), getAttribute: (k) => attrs.get(k) ?? null, removeAttribute: (k) => attrs.delete(k),
      focus() { document.activeElement = el; },
      remove() { const i = attached.indexOf(el); if (i >= 0) attached.splice(i, 1); },
    };
    return el;
  }
  document.body = Object.assign(makeEl(), { append: (el) => attached.push(el) });

  const ok = (body) => ({ ok: true, status: 200, json: async () => body });
  async function fetch(path, options = {}) {
    const key = String(path).split("?")[0];
    if (key === "/api/bootstrap") return ok({ current: { id: g.group.id, name: g.group.name }, groups: [g.group], accounts: [] });
    if (key === "/api/works") return ok({ works: [] });
    const write = options.method === "POST";
    if (write) net.sent.push(JSON.parse(options.body));
    if (write && net.hold) await net.hold;
    if (write && net.mode === "drop-request") throw new TypeError("Failed to fetch");
    const req = Object.assign(Readable.from(options.body ? [Buffer.from(options.body)] : []), {
      url: path, method: options.method ?? "GET", headers: options.headers ?? {}, socket: { remoteAddress: "127.0.0.1" },
    });
    let status, body;
    await dispatch(req, { writeHead(n) { status = n; }, end(data) { body = JSON.parse(data); } });
    if (write && net.mode === "drop-response") throw new TypeError("Failed to fetch");
    return { ok: status < 400, status, json: async () => body };
  }

  const zonedIntl = zone && { ...Intl, DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: zone }) }) };
  const sandbox = vm.createContext({
    window: {
      addEventListener: listen(windowListeners), innerWidth: width, innerHeight: 900, scrollY: 0,
      // "blocked"：浏览器禁了本地存储，连读这个属性都会抛错。
      localStorage: storage === "blocked" ? null : storage,
    },
    document, fetch, ...(zonedIntl ? { Intl: zonedIntl } : {}),
    location: { pathname: "/works", search: "", hash, replace() {} }, history: { replaceState() {} },
    URL, URLSearchParams, console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    MutationObserver: class { observe() {} }, CSS: { escape: (x) => x },
  });
  // 浏览器禁了本地存储时，连读这个属性都会抛错。
  if (storage === "blocked") Object.defineProperty(sandbox.window, "localStorage", { get() { throw new Error("SecurityError"); } });
  for (const js of ["api.js", "shell.js", "panel.js"]) vm.runInContext(readWeb(js), sandbox);
  for (const m of readWeb("works.html").matchAll(/<script>([\s\S]*?)<\/script>/g)) await vm.runInContext(m[1], sandbox);

  const settle = () => new Promise((r) => setTimeout(r, 25));
  const emit = (map, type, event) => { for (const fn of map.get(type) ?? []) fn(event); };
  const click = async (targets = {}) => {
    let prevented = false;
    emit(docListeners, "click", { target: { closest: (s) => targets[s] ?? null }, preventDefault() { prevented = true; } });
    await settle();
    return prevented;
  };
  const list = () => document.getElementById("list").innerHTML;
  const pop = () => attached.find((e) => e.className === "tp") ?? null;
  const toast = () => attached.find((e) => e.id === "resched-live")?.innerHTML ?? "";
  await settle();

  /** 页面上的卡（时间表或月历那一份）。 */
  const cards = () => {
    const html = list().split(/<div class="(?:agenda|molist)">/)[0];
    return [...html.matchAll(/<div class="([wm]card[^"]*)" data-card="([^"]*)"[\s\S]*?(?=<div class="(?:[wm]card|cell|hr|mc)\b|$)/g)]
      .map((m) => ({ cls: m[1], key: m[2], html: m[0], time: m[0].match(/class="tm"[^>]*>([\d:]+)</)?.[1] }));
  };
  const pointer = (type, extra = {}) => emit(windowListeners, type, { button: 0, pointerType: "mouse", buttons: 1, clientX: 0, clientY: 0, ...extra });
  const cellTarget = (data) => ({ closest: (s) => (s === ".wk .cell, .mo .mc" ? { dataset: data, classList: makeEl().classList } : null) });

  return {
    net, list, pop, toast, cards, click, settle, pointer, document,
    /** 浏览器事件要测试自己发：不发就等于这个页面还没收到。 */
    async storageEvent(key, newValue) { emit(windowListeners, "storage", { key, newValue }); await settle(); },
    async visible() { document.hidden = false; emit(docListeners, "visibilitychange", {}); await settle(); },
    async restored() { emit(windowListeners, "pageshow", { persisted: true }); await settle(); },
    card: (title) => cards().find((c) => c.html.includes(title)),
    ghost: () => attached.find((e) => e.className.startsWith("ghost")) ?? null,
    async key(name) { emit(windowListeners, "keydown", { key: name, preventDefault() {} }); await settle(); },
    openTime(card) {
      pointer("pointerdown", { target: { closest: () => null } });
      pointer("pointerup");
      return click({ "[data-time]": { dataset: { time: card.key } } });
    },
    async save(date, time) {
      if (date) pop().querySelector("[name=d]").value = date;
      if (time) pop().querySelector("[name=t]").value = time;
      pop().fire("submit");
      await settle();
    },
    error: () => pop()?.querySelector(".er").innerHTML ?? "",
    /** 按住一张卡拖到某一格；to 为 null 表示拖到日历外面。 */
    async drag(card, to, { release = true, pointerType = "mouse" } = {}) {
      const el = { dataset: { card: card.key }, className: card.cls, closest: (s) => (s === ".wk, .mo" ? {} : null), getBoundingClientRect: () => ({ left: 0, top: 0, width: 140 }) };
      emit(windowListeners, "pointerdown", { button: 0, pointerType, clientX: 0, clientY: 0, target: { closest: (s) => (s === "[data-card]" ? el : null) } });
      document.under = to ? cellTarget(to) : null;
      pointer("pointermove", { clientX: 30, clientY: 30, pointerType });
      if (release) pointer("pointerup", { pointerType });
      await settle();
    },
    /** 点结果条上的按钮。 */
    go() {
      pointer("pointerdown", { target: { closest: () => null } });
      pointer("pointerup");
      return click({ "[data-r]": { dataset: { r: "go" } } });
    },
  };
}

const gridOnly = (html) => html.split('<div class="agenda">')[0];

// ------------------------------------------------------------------ 合卡、分卡

test("ACC-cal-edit-01 同一作品能改的稿合成一张卡放在最早时间；时间相同不提示，时间不同写明", async () => {
  const g = newGroup();
  const same = newWork("时间相同的作品"), mixed = newWork("时间不同的作品");
  draft(g, same, "bilibili", wall(2031, 3, 4, 20));
  draft(g, same, "douyin", wall(2031, 3, 4, 20), { approve: false });
  draft(g, mixed, "bilibili", wall(2031, 3, 5, 21));
  draft(g, mixed, "xiaohongshu", wall(2031, 3, 5, 18, 30));
  const page = await openPage(g, weekHash(wall(2031, 3, 4)));
  assert.equal(page.cards().length, 2);
  assert.doesNotMatch(page.card("时间相同的作品").html, /各平台时间不同/);
  assert.equal(page.card("时间不同的作品").time, "18:30");
  assert.match(page.card("时间不同的作品").html, /各平台时间不同/);
});

test("ACC-cal-edit-01 已发布、出了问题、账号停着的各留原处并单独成卡；停着的写明原因，其他照常能改", async () => {
  const g = newGroup();
  const work = newWork("混合状态");
  settled(g, work, "bilibili", wall(2031, 3, 10, 9), "published");
  const failedWork = newWork("出问题的");
  settled(g, failedWork, "bilibili", wall(2031, 3, 11, 9), "failed");
  draft(g, work, "douyin", wall(2031, 3, 12, 10));
  draft(g, work, "xiaohongshu", wall(2031, 3, 12, 10));
  db().prepare("UPDATE account SET is_manual = 1 WHERE id = ?").run(g.accounts.douyin);
  const page = await openPage(g, weekHash(wall(2031, 3, 10)));
  const cards = page.cards();
  assert.equal(cards.length, 4);
  const [published, failed, ...queued] = cards;
  assert.doesNotMatch(published.cls, /\bcan\b/);
  assert.match(failed.cls, /\bbad\b/);
  assert.doesNotMatch(failed.cls, /\bcan\b/);
  const paused = queued.find((c) => !/\bcan\b/.test(c.cls));
  assert.match(paused.html, /账号已手动暂停/);
  assert.doesNotMatch(paused.html, /<button/);
  const movable = queued.find((c) => /\bcan\b/.test(c.cls));
  assert.match(movable.html, /data-logo="xiaohongshu"/);
  assert.doesNotMatch(movable.html, /data-logo="douyin"/);
});

for (const [name, early, late] of [
  ["跨周", wall(2031, 3, 16, 20), wall(2031, 3, 18, 20)],
  ["跨月", wall(2031, 3, 30, 20), wall(2031, 4, 2, 20)],
  ["跨年", wall(2031, 12, 27, 20), wall(2032, 1, 6, 20)],
]) {
  test(`ACC-cal-edit-01 ${name}：卡只出现在最早时间那一周，改时间时范围外的稿一起改`, async () => {
    const g = newGroup();
    const work = newWork(`${name}作品`);
    const ids = [draft(g, work, "bilibili", early), draft(g, work, "douyin", late)];
    const later = await openPage(g, weekHash(late));
    assert.equal(later.cards().length, 0);
    const page = await openPage(g, weekHash(early));
    assert.match(page.card(`${name}作品`).html, /data-logo="bilibili"[\s\S]*data-logo="douyin"/);
    await page.openTime(page.card(`${name}作品`));
    await page.save(clock(early).slice(0, 10), "21:15");
    assert.deepEqual(times(ids), [`${clock(early).slice(0, 10)} 21:15`, `${clock(early).slice(0, 10)} 21:15`]);
  });
}

test("ACC-cal-edit-01 打开之后一条刚被领取：整次拒绝，不缩小集合", async () => {
  const g = newGroup();
  const work = newWork("被领取");
  const ids = [draft(g, work, "bilibili", wall(2031, 3, 4, 20)), draft(g, work, "douyin", wall(2031, 3, 4, 20))];
  const page = await openPage(g, weekHash(wall(2031, 3, 4)));
  await page.openTime(page.card("被领取"));
  db().prepare("UPDATE run SET state = 'running' WHERE target_id = ?").run(ids[1]);
  await page.save("2031-03-05", "09:00");
  assert.match(page.error(), /没有存上：抖音：已经开始发布/);
  assert.equal(page.net.sent[0].items.length, 2);
  assert.deepEqual(times(ids), ["2031-03-04 20:00", "2031-03-04 20:00"]);
});

test("ACC-cal-edit-02 两支成片发同一账号分两张卡带版本名，移动一张另一张不变", async () => {
  const g = newGroup();
  const work = newWork("双版本作品", ["横版", "竖版"]);
  const a = draft(g, work, "bilibili", wall(2031, 3, 4, 10));
  const b = draft(g, work, "bilibili", wall(2031, 3, 5, 10), { cut: 1 });
  const page = await openPage(g, weekHash(wall(2031, 3, 4)));
  assert.equal(page.cards().length, 2);
  assert.match(page.card("横版").html, /双版本作品<\/a><span class="ver" title="横版">横版</);
  await page.openTime(page.card("竖版"));
  await page.save("2031-03-06", "11:00");
  assert.deepEqual(times([a, b]), ["2031-03-04 10:00", "2031-03-06 11:00"]);
  assert.deepEqual(page.net.sent[0].items.map((i) => i.publishId), [b]);
  // 只看其中一支所在的那一周，也还是分卡的写法。
  db().prepare("UPDATE publish SET scheduled_at = ? WHERE id = ?").run(wall(2031, 3, 20, 10), b);
  assert.match((await openPage(g, weekHash(wall(2031, 3, 4)))).cards()[0].html, /class="ver" title="横版"/);
});

test("ACC-cal-edit-02 两支成片发到不同账号仍是一张卡；按账号判断，不按昵称", async () => {
  // 一个组每个平台只有一个账号，不同账号即不同平台；昵称故意改成一样。
  const g = newGroup();
  const work = newWork("两个账号", ["横版", "竖版"]);
  db().prepare("UPDATE account SET handle = '同一个昵称' || rowid WHERE id IN (?, ?)").run(g.accounts.bilibili, g.accounts.douyin);
  draft(g, work, "bilibili", wall(2031, 3, 4, 10));
  draft(g, work, "douyin", wall(2031, 3, 4, 12), { cut: 1 });
  const page = await openPage(g, weekHash(wall(2031, 3, 4)));
  assert.equal(page.cards().length, 1);
  assert.doesNotMatch(page.list(), /class="ver"/);
});

test("ACC-cal-edit-01 不能改的稿：同一账号两支成片同一分钟各一条，按成片分卡带版本名；同一支成片跨平台仍是一张", async () => {
  const g = newGroup();
  const at = wall(2031, 3, 4, 9);
  const two = newWork("同刻发过", ["横版", "竖版"]);
  settled(g, two, "bilibili", at, "published");
  settled(g, two, "bilibili", at + 20e3, "published", { cut: 1 });
  settled(g, two, "douyin", at, "published");
  const one = newWork("单支跨平台", ["横版", "竖版"]);
  settled(g, one, "bilibili", wall(2031, 3, 5, 9), "published");
  settled(g, one, "douyin", wall(2031, 3, 5, 9), "published");
  const page = await openPage(g, weekHash(at));
  const cards = page.cards().filter((c) => c.html.includes("同刻发过"));
  assert.equal(cards.length, 2);
  const [wide, tall] = ["横版", "竖版"].map((v) => cards.find((c) => c.html.includes(`class="ver" title="${v}"`)));
  assert.match(wide.html, /data-logo="bilibili"/);
  assert.match(wide.html, /data-logo="douyin"/);
  assert.match(tall.html, /data-logo="bilibili"/);
  assert.doesNotMatch(tall.html, /data-logo="douyin"/);
  const single = page.cards().filter((c) => c.html.includes("单支跨平台"));
  assert.equal(single.length, 1);
  assert.doesNotMatch(single[0].html, /class="ver"/);
});

// ------------------------------------------------------------------ 卡片

test("ACC-cal-edit-03 ACC-v3-cal-07 周、月卡片都是作品名、时间、标志；时间以外进作品页，没有确认和新建", async () => {
  const g = newGroup();
  const title = "一个很长很长的作品名".repeat(4);
  draft(g, newWork(title), "bilibili", wall(2031, 3, 4, 20), { approve: false });
  for (const hash of [weekHash(wall(2031, 3, 4)), monthHash(wall(2031, 3, 4))]) {
    const page = await openPage(g, hash);
    const card = page.cards()[0];
    assert.match(card.html, new RegExp(`<a class="tt" href="/work\\?id=[^"]+" draggable="false" title="${title}">${title}</a><div class="meta">.*<button class="tm"[^>]*>20:00</button><span class="pfs">`));
    assert.doesNotMatch(page.list(), /确认发布|新建|data-approve/);
  }
});

test("ACC-cal-edit-03 ACC-layout-06 1360、800、390 三种宽度：作品名和时间都不藏，没有横向滚动的写法", () => {
  const css = readWeb("works.html").match(/<style>([\s\S]*?)<\/style>/)[1];
  const blocks = [...css.matchAll(/@media \(max-width:(\d+)px\)\{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)];
  const base = blocks.reduce((text, m) => text.replace(m[0], ""), css);
  for (const width of [1360, 800, 390]) {
    const active = base + blocks.filter((m) => width <= Number(m[1])).map((m) => m[2]).join("");
    /** 同一个选择器最后一次写的 display。 */
    const display = (name) => [...active.matchAll(new RegExp(`(?:^|[\\n}])\\s*\\${name}\\{[^}]*?display:(\\w+)`, "g"))].at(-1)?.[1] ?? "block";
    const hidden = [".wk", ".agenda", ".mo", ".molist"].filter((x) => display(x) === "none");
    assert.deepEqual(hidden, width === 390 ? [".wk", ".mo"] : [".agenda", ".molist"], `${width}px`);
    assert.doesNotMatch(active, /\.(?:tt|tm|meta)\b[^{}]*\{[^}]*(?:display:none|visibility:hidden|clip-path|width:1px)/, `${width}px`);
  }
  assert.match(css, /\.mo\{display:grid;grid-template-columns:repeat\(7,minmax\(0,1fr\)\)/);
  assert.match(css, /-webkit-line-clamp:2/);
});

test("ACC-cal-edit-03 月视图每天最多三张，出问题和等确认的先留；按天列出时过去已发布的先收起", async () => {
  const g = newGroup();
  for (const n of [1, 2, 3]) draft(g, newWork(`排好的${n}`), "bilibili", wall(2031, 3, 10, 8 + n));
  draft(g, newWork("等确认的"), "bilibili", wall(2031, 3, 10, 20), { approve: false });
  settled(g, newWork("坏了的"), "bilibili", wall(2031, 3, 10, 21), "failed");
  const page = await openPage(g, monthHash(wall(2031, 3, 10)));
  const day = page.list().match(/<div class="mc[^"]*" data-date="2031-03-10">[\s\S]*?(?=<div class="mc[ "])/)[0];
  assert.deepEqual([...day.matchAll(/<a class="tt"[^>]*>([^<]+)</g)].map((m) => m[1]), ["坏了的", "等确认的", "排好的1"]);
  assert.match(day, /data-week="\d+">还有 2 个</);
  // 按天列出（640px 以下）挑的是同样三张，其余点进那一周看全部。
  const listed = page.list().split('<div class="molist">')[1];
  assert.deepEqual([...listed.matchAll(/<a class="tt"[^>]*>([^<]+)</g)].map((m) => m[1]).sort(), ["坏了的", "等确认的", "排好的1"].sort());
  const [, week] = listed.match(/<a class="mmore" href="#view=week&off=(-?\d+)" data-week="\1">还有 2 个<\/a>/) ?? [];
  assert.ok(week, "按天列出时有看全部的入口");
  assert.match(readWeb("works.html"), /\.molist \.mmore\{[^}]*min-height:44px/);
  await page.click({ "[data-week]": { dataset: { week } } });
  assert.equal(page.cards().length, 5);

  const past = newGroup();
  const at = new Date(new Date().getFullYear(), new Date().getMonth() - 1, 5, 9).getTime();
  settled(past, newWork("上个月发过的"), "bilibili", at, "published");
  const old = await openPage(past, monthHash(at));
  assert.doesNotMatch(old.list().split('<div class="molist">')[1], /上个月发过的/);
  assert.match(old.list(), /前面还有 1 条已发布/);
  await old.click({ "[data-old]": {} });
  assert.match(old.list().split('<div class="molist">')[1], /上个月发过的/);
});

// ------------------------------------------------------------------ 拖动

function pair(title, at = wall(2031, 3, 4, 20, 25), options) {
  const g = newGroup();
  const work = newWork(title);
  const ids = [draft(g, work, "bilibili", at, options), draft(g, work, "douyin", at + 3600e3, options)];
  return { g, work, ids };
}

test("ACC-cal-edit-04 ACC-cal-edit-08 周视图拖动改日期和钟点、保留分钟，一次命令把每条改到同一时刻；之后的点击不进作品页", async () => {
  const f = pair("周里拖");
  const page = await openPage(f.g, weekHash(wall(2031, 3, 4)));
  await page.drag(page.card("周里拖"), { date: "2031-03-06", hour: "9" });
  assert.deepEqual(times(f.ids), ["2031-03-06 09:25", "2031-03-06 09:25"]);
  assert.equal(page.net.sent.length, 1);
  assert.deepEqual(page.net.sent[0].items.map((i) => i.to), ["2031-03-06T09:25", "2031-03-06T09:25"]);
  assert.equal(page.net.sent[0].days, undefined);
  assert.equal(page.net.sent[0].timeZone, "Asia/Shanghai");
  assert.equal(await page.click(), true, "拖完的那一下点击被拦下");
  assert.equal(await page.click(), false);
});

test("ACC-cal-edit-04 月视图拖动只改日期；拖到最早时间那格，原来不同的时间也算改动", async () => {
  const f = pair("月里拖");
  const page = await openPage(f.g, monthHash(wall(2031, 3, 4)));
  await page.drag(page.card("月里拖"), { date: "2031-03-12" });
  assert.deepEqual(times(f.ids), ["2031-03-12 20:25", "2031-03-12 20:25"]);
  const mixed = pair("拖回原格");
  const week = await openPage(mixed.g, weekHash(wall(2031, 3, 4)));
  await week.drag(week.card("拖回原格"), { date: "2031-03-04", hour: "20" });
  assert.deepEqual(times(mixed.ids), ["2031-03-04 20:25", "2031-03-04 20:25"]);
});

test("ACC-cal-edit-04 触屏不拖；Esc、拖到日历外面什么都不改；不能改的卡拖不动并说出原因", async () => {
  const f = pair("不动它");
  const published = newWork("发过了");
  settled(f.g, published, "bilibili", wall(2031, 3, 5, 9), "published");
  const page = await openPage(f.g, weekHash(wall(2031, 3, 4)));
  await page.drag(page.card("不动它"), { date: "2031-03-06", hour: "9" }, { pointerType: "touch" });
  await page.drag(page.card("不动它"), null);
  await page.drag(page.card("不动它"), { date: "2031-03-06", hour: "9" }, { release: false });
  assert.ok(page.ghost());
  await page.key("Escape");
  assert.equal(page.ghost(), null);
  page.pointer("pointerup");
  await page.settle();
  await page.drag(page.card("发过了"), { date: "2031-03-06", hour: "9" });
  assert.match(page.toast(), /已经发出去了/);
  assert.equal(page.net.sent.length, 0);
});

/** 某个宽度下生效的样式：基础规则加上命中的 max-width 段。 */
function cssAt(width) {
  const css = readWeb("works.html").match(/<style>([\s\S]*?)<\/style>/)[1];
  const blocks = [...css.matchAll(/@media \(max-width:(\d+)px\)\{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)];
  return blocks.reduce((text, m) => text.replace(m[0], ""), css) + blocks.filter((m) => width <= Number(m[1])).map((m) => m[2]).join("");
}

test("ACC-cal-edit-04 ACC-layout-05 641 到 860px 是七列时间表，能用鼠标拖动改日期和钟点；640px 及以下才按天列出", async () => {
  for (const width of [860, 800, 641]) {
    assert.doesNotMatch(cssAt(width), /\.wk\{display:none\}|\.agenda\{display:block\}/, `${width}px`);
  }
  assert.match(cssAt(640), /\.wk\{display:none\}\s*\.agenda\{display:block\}/);
  assert.match(cssAt(800), /\.wk\{display:grid;grid-template-columns:52px repeat\(7,minmax\(0,1fr\)\)/);
  const f = pair("中等宽度拖");
  const page = await openPage(f.g, weekHash(wall(2031, 3, 4)), { width: 800 });
  await page.drag(page.card("中等宽度拖"), { date: "2031-03-07", hour: "15" });
  assert.deepEqual(times(f.ids), ["2031-03-07 15:25", "2031-03-07 15:25"]);
});

test("ACC-cal-edit-05 640px 及以下时间按钮至少 44×44；桌面样式不变", () => {
  const size = (width, prop) => [...cssAt(width).matchAll(new RegExp(`button\\.tm\\{[^}]*?${prop}:(\\d+)px`, "g"))].at(-1)?.[1];
  for (const width of [390, 640]) assert.deepEqual([size(width, "min-width"), size(width, "min-height")], ["44", "44"], `${width}px`);
  for (const width of [641, 1360]) assert.deepEqual([size(width, "min-width"), size(width, "min-height")], ["44", "32"], `${width}px`);
});

// ------------------------------------------------------------------ 小窗

test("ACC-cal-edit-05 点时间打开小窗，精确到分钟；Esc、取消、点外面关闭，焦点回到时间上", async () => {
  const f = pair("小窗");
  const page = await openPage(f.g, monthHash(wall(2031, 3, 4)));
  const button = () => page.document.querySelectorAll("[data-time]")[0];
  for (const close of [() => page.key("Escape"), () => page.click({ "[data-ex]": {} }), () => page.click()]) {
    await page.openTime(page.card("小窗"));
    assert.match(page.pop().innerHTML, /type="date"[\s\S]*type="time"[^>]*step="60"[\s\S]*type="submit" class="btn pri">保存/);
    assert.equal(page.pop().querySelector("[name=t]").value, "20:25");
    page.document.activeElement = null;
    await close();
    assert.equal(page.pop(), null);
    assert.equal(page.document.activeElement, button());
  }
  await page.openTime(page.card("小窗"));
  await page.save("2031-03-07", "07:43");
  assert.deepEqual(times(f.ids), ["2031-03-07 07:43", "2031-03-07 07:43"]);
  assert.equal(page.pop(), null);
  assert.equal(page.document.activeElement.dataset.time, page.card("小窗").key);
  const css = readWeb("app.css");
  assert.match(css, /@media \(max-width:640px\)\{\.tp\{position:fixed;[^}]*bottom:0[\s\S]*?\.tp input\{height:44px[\s\S]*?\.tp \.btn,\.tp \.use\{min-height:44px\}/);
});

// ------------------------------------------------------------------ 结果与撤销

test("ACC-cal-edit-06 说清新时间、点名原来时间不同的平台、提醒还要确认，翻到那一周；撤销回到各自原时间", async () => {
  const f = pair("结果", wall(2031, 3, 4, 20, 25), { approve: false });
  const page = await openPage(f.g, weekHash(wall(2031, 3, 4)));
  await page.openTime(page.card("结果"));
  await page.save("2031-03-25", "12:00");
  assert.match(page.toast(), /已改到 3 月 25 日 周二 12:00。B站、抖音原来时间不同，现在都是这个时间。还要你确认才会发。/);
  assert.match(gridOnly(page.list()), /data-date="2031-03-25"[^>]*>(?:(?!data-date).)*结果/);
  assert.equal(row(f.ids[0]).state, "pending_confirm");
  await page.go();
  assert.deepEqual(times(f.ids), ["2031-03-04 20:25", "2031-03-04 21:25"]);
  assert.match(page.toast(), /已撤销，各平台回到原来各自的时间。/);
  assert.match(gridOnly(page.list()), /结果/);
});

test("ACC-cal-edit-06 撤销被拒绝时说明原因，不覆盖后来的修改", async () => {
  const f = pair("撤销不了");
  const page = await openPage(f.g, weekHash(wall(2031, 3, 4)));
  await page.openTime(page.card("撤销不了"));
  await page.save("2031-03-05", "12:00");
  db().prepare("UPDATE publish SET scheduled_at = ? WHERE id = ?").run(wall(2031, 3, 8, 8), f.ids[0]);
  await page.go();
  assert.match(page.toast(), /撤销不了：B站：时间在你打开之后变了。这次一条都没改。现在的时间没变。/);
  assert.deepEqual(times(f.ids), ["2031-03-08 08:00", "2031-03-05 12:00"]);
});

// ------------------------------------------------------------------ 拒绝与回执

/** 在目标时间旁边放一条别的稿，撞最小间隔。 */
const occupy = (g, at) => draft(g, newWork("占位"), "bilibili", at, { approve: false });

test("ACC-cal-edit-07 ACC-cal-edit-08 冲突：一条不改、错误在输入框下、已填的保留；建议点了才提交且各条同一时刻", async () => {
  const f = pair("撞了");
  occupy(f.g, wall(2031, 3, 6, 12));
  const page = await openPage(f.g, weekHash(wall(2031, 3, 4)));
  await page.openTime(page.card("撞了"));
  await page.save("2031-03-06", "12:05");
  assert.match(page.error(), /<p class="err">没有存上：B站：和.*隔得太近.*<\/p><button[^>]*data-use>改到最近可用时间（3 月 6 日 周四 12:10）/);
  assert.equal(page.pop().querySelector("[name=t]").value, "12:05");
  assert.equal(page.net.sent.length, 1);
  assert.deepEqual(times(f.ids), ["2031-03-04 20:25", "2031-03-04 21:25"]);
  await page.click({ "[data-use]": {}, ".tp": {} });
  assert.deepEqual(times(f.ids), ["2031-03-06 12:10", "2031-03-06 12:10"]);
  assert.notEqual(page.net.sent[1].requestId, page.net.sent[0].requestId);
});

test("ACC-cal-edit-07 拖动撞上：卡留在原位，结果条给建议按钮；时间已过没有建议就不显示按钮", async () => {
  const f = pair("拖了撞");
  occupy(f.g, wall(2031, 3, 6, 9, 25));
  const page = await openPage(f.g, weekHash(wall(2031, 3, 4)));
  await page.drag(page.card("拖了撞"), { date: "2031-03-06", hour: "9" });
  assert.match(page.toast(), /没有存上：.*时间还是原来的。/);
  assert.match(page.toast(), /class="go" data-r="go">改到最近可用时间/);
  assert.match(gridOnly(page.list()), /data-date="2031-03-04" data-hour="20">[^]*拖了撞/);
  assert.deepEqual(times(f.ids), ["2031-03-04 20:25", "2031-03-04 21:25"]);
  await page.openTime(page.card("拖了撞"));
  await page.save("2020-01-01", "09:00");
  assert.match(page.error(), /已经过去/);
  assert.doesNotMatch(page.error(), /data-use/);
});

test("ACC-cal-edit-07 提交期间不能重复提交", async () => {
  const f = pair("连点");
  const page = await openPage(f.g, weekHash(wall(2031, 3, 4)));
  await page.openTime(page.card("连点"));
  let release;
  page.net.hold = new Promise((r) => { release = r; });
  await page.save("2031-03-05", "12:00");
  assert.equal(page.pop().querySelector(".pri").disabled, true);
  assert.equal(page.pop().querySelector(".pri").textContent, "正在保存");
  page.pop().fire("submit");
  await page.drag(page.card("连点"), { date: "2031-03-07", hour: "9" });
  await page.key("Escape");
  assert.ok(page.pop());
  release();
  await page.settle();
  assert.equal(page.net.sent.length, 1);
});

for (const [name, mode, savedFirst] of [["请求没送到", "drop-request", false], ["存上了但回执丢了", "drop-response", true]]) {
  test(`ACC-cal-edit-07 ${name}：写「还不确定」，同一编号同一内容核实；查清前这几条不能再改`, async () => {
    const f = pair(name);
    const page = await openPage(f.g, weekHash(wall(2031, 3, 4)));
    page.net.mode = mode;
    await page.drag(page.card(name), { date: "2031-03-05", hour: "9" });
    assert.match(page.toast(), /还不确定有没有存上/);
    assert.doesNotMatch(page.toast() + page.list(), /已改到|没有存上：/);
    assert.equal(times(f.ids)[0], savedFirst ? "2031-03-05 09:25" : "2031-03-04 20:25");
    // 再拖、再点时间都只会回到核实。
    await page.drag(page.card(name), { date: "2031-03-07", hour: "9" });
    await page.openTime(page.card(name));
    assert.equal(page.pop(), null);
    assert.equal(page.net.sent.length, 1);
    await page.go();
    assert.match(page.toast(), /还不确定有没有存上/);
    page.net.mode = "ok";
    await page.go();
    assert.match(page.toast(), /已改到 3 月 5 日 周三 09:25/);
    assert.equal(page.net.sent.length, 3);
    assert.deepEqual(page.net.sent[2], page.net.sent[0]);
    assert.deepEqual(times(f.ids), ["2031-03-05 09:25", "2031-03-05 09:25"]);
    assert.doesNotMatch(page.list(), /还不确定/);
  });
}

test("ACC-cal-edit-07 核实时稿件已经变了：明确写没有存上，之后可以重新改", async () => {
  const f = pair("核实时变了");
  const page = await openPage(f.g, weekHash(wall(2031, 3, 4)));
  await page.openTime(page.card("核实时变了"));
  page.net.mode = "drop-request";
  await page.save("2031-03-05", "12:00");
  assert.match(page.error(), /还不确定有没有存上[\s\S]*data-verify>再核实一次/);
  assert.equal(page.pop().querySelector(".pri").disabled, true);
  db().prepare("UPDATE publish SET scheduled_at = ? WHERE id = ?").run(wall(2031, 3, 4, 22), f.ids[0]);
  page.net.mode = "ok";
  await page.click({ "[data-verify]": {}, ".tp": {} });
  assert.match(page.error(), /没有存上：B站：时间在你打开之后变了/);
  assert.deepEqual(times(f.ids), ["2031-03-04 22:00", "2031-03-04 21:25"]);
  await page.key("Escape");
  await page.openTime(page.card("核实时变了"));
  assert.ok(page.pop());
});

// ------------------------------------------------------------------ 时区和夏令时

test("ACC-cal-edit-09 浏览器和发布机时区不一致：周、月、小窗都整次拒绝，原时间保留", async () => {
  const f = pair("时区不同");
  for (const hash of [weekHash(wall(2031, 3, 4)), monthHash(wall(2031, 3, 4))]) {
    const page = await openPage(f.g, hash, { zone: "Asia/Tokyo" });
    await page.drag(page.card("时区不同"), { date: "2031-03-06", ...(hash.includes("week") ? { hour: "9" } : {}) });
    assert.match(page.toast(), /这台设备和发布机显示的时间不同，请核对时区后再改/);
    await page.openTime(page.card("时区不同"));
    await page.save("2031-03-06", "10:00");
    assert.match(page.error(), /这台设备和发布机显示的时间不同/);
  }
  assert.deepEqual(times(f.ids), ["2031-03-04 20:25", "2031-03-04 21:25"]);
});

test("ACC-cal-edit-09 夏令时不存在的钟点按输入原样交给发布机校验；撤销恢复精确原时间", async (t) => {
  process.env.TZ = "America/Los_Angeles";
  t.after(() => { process.env.TZ = "Asia/Shanghai"; });
  const f = pair("夏令时", wall(2031, 3, 4, 20, 25));
  const page = await openPage(f.g, weekHash(wall(2031, 3, 4)));
  await page.openTime(page.card("夏令时"));
  await page.save("2031-03-09", "02:30");
  assert.equal(page.net.sent[0].items[0].to, "2031-03-09T02:30");
  assert.match(page.error(), /夏令时不存在/);
  assert.deepEqual(times(f.ids), ["2031-03-04 20:25", "2031-03-04 21:25"]);
  const before = f.ids.map((id) => row(id).scheduled_at);
  await page.save("2031-03-09", "04:30");
  await page.go();
  assert.deepEqual(f.ids.map((id) => row(id).scheduled_at), before);
});

// ------------------------------------------------------------------ 刷新之后还不确定

function memoryStorage() {
  const map = new Map();
  return {
    map,
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

for (const [name, mode] of [["刷新前没送到", "drop-request"], ["刷新前丢了回执", "drop-response"]]) {
  test(`ACC-cal-edit-07 ${name}：刷新后仍是还不确定并锁住，用原编号原内容核实`, async () => {
    const f = pair(name);
    const storage = memoryStorage();
    const first = await openPage(f.g, weekHash(wall(2031, 3, 4)), { storage });
    first.net.mode = mode;
    await first.drag(first.card(name), { date: "2031-03-05", hour: "9" });
    assert.equal(storage.map.size, 1);

    const page = await openPage(f.g, weekHash(wall(2031, 3, 4)), { storage });
    assert.match(page.toast(), /还不确定有没有存上[\s\S]*再核实一次/);
    assert.match(page.list(), /还不确定有没有存上/);
    await page.drag(page.card(name), { date: "2031-03-07", hour: "9" });
    await page.openTime(page.card(name));
    assert.equal(page.pop(), null);
    assert.equal(page.net.sent.length, 0);
    await page.go();
    assert.deepEqual(page.net.sent, [first.net.sent[0]]);
    assert.match(page.toast(), /已改到 3 月 5 日 周三 09:25/);
    assert.deepEqual(times(f.ids), ["2031-03-05 09:25", "2031-03-05 09:25"]);
    assert.equal(storage.map.size, 0);
    assert.equal((await openPage(f.g, weekHash(wall(2031, 3, 4)), { storage })).toast(), "");
  });
}

test("ACC-cal-edit-07 撤销没查清就刷新：仍锁住，核实的还是那次撤销", async () => {
  const f = pair("撤销中刷新");
  const storage = memoryStorage();
  const first = await openPage(f.g, weekHash(wall(2031, 3, 4)), { storage });
  await first.openTime(first.card("撤销中刷新"));
  await first.save("2031-03-05", "12:00");
  assert.equal(storage.map.size, 0, "明确成功后删掉");
  first.net.mode = "drop-request";
  await first.go();
  assert.equal(storage.map.size, 1);

  const page = await openPage(f.g, weekHash(wall(2031, 3, 4)), { storage });
  assert.match(page.toast(), /还不确定有没有存上/);
  await page.openTime(page.card("撤销中刷新"));
  assert.equal(page.pop(), null);
  await page.go();
  assert.deepEqual(page.net.sent, [first.net.sent[1]]);
  assert.match(page.toast(), /已撤销/);
  assert.deepEqual(times(f.ids), ["2031-03-04 20:25", "2031-03-04 21:25"]);
  assert.equal(storage.map.size, 0);
});

test("ACC-cal-edit-07 另一个标签页刷新后看得到并锁住", async () => {
  const f = pair("两个页面");
  const storage = memoryStorage();
  const other = await openPage(f.g, weekHash(wall(2031, 3, 4)), { storage });
  const first = await openPage(f.g, weekHash(wall(2031, 3, 4)), { storage });
  first.net.mode = "drop-request";
  await first.drag(first.card("两个页面"), { date: "2031-03-05", hour: "9" });
  const reloaded = await openPage(f.g, weekHash(wall(2031, 3, 4)), { storage });
  await reloaded.drag(reloaded.card("两个页面"), { date: "2031-03-07", hour: "9" });
  assert.match(reloaded.toast(), /还不确定有没有存上/);
  assert.equal(reloaded.net.sent.length, 0);
  assert.equal(other.net.sent.length, 0);
});

test("ACC-cal-edit-07 发请求之前就存下，只存编号、稿件、时间、时区这类内容；明确拒绝后删掉", async () => {
  const f = pair("先存再发");
  const storage = memoryStorage();
  const page = await openPage(f.g, weekHash(wall(2031, 3, 4)), { storage });
  await page.openTime(page.card("先存再发"));
  let release;
  page.net.hold = new Promise((r) => { release = r; });
  await page.save("2031-03-05", "12:00");
  const [[key, value]] = [...storage.map];
  const stored = JSON.parse(value);
  assert.ok(key.endsWith(stored.request.requestId));
  assert.deepEqual(stored.request, page.net.sent[0]);
  assert.deepEqual(Object.keys(stored).sort(), ["kind", "request"]);
  assert.doesNotMatch(value, /先存再发|bilibili|douyin/);
  db().prepare("UPDATE publish SET scheduled_at = ? WHERE id = ?").run(wall(2031, 3, 4, 22), f.ids[0]);
  release();
  await page.settle();
  assert.match(page.error(), /没有存上/);
  assert.equal(storage.map.size, 0);
});

test("ACC-cal-edit-07 刷新后核实被明确拒绝：写没有存上，解锁", async () => {
  const f = pair("刷新后被拒");
  const storage = memoryStorage();
  const first = await openPage(f.g, weekHash(wall(2031, 3, 4)), { storage });
  first.net.mode = "drop-request";
  await first.drag(first.card("刷新后被拒"), { date: "2031-03-05", hour: "9" });
  db().prepare("UPDATE publish SET scheduled_at = ? WHERE id = ?").run(wall(2031, 3, 4, 22), f.ids[0]);
  const page = await openPage(f.g, weekHash(wall(2031, 3, 4)), { storage });
  await page.go();
  assert.match(page.toast(), /没有存上：B站：时间在你打开之后变了/);
  assert.equal(storage.map.size, 0);
  await page.openTime(page.card("刷新后被拒"));
  assert.ok(page.pop());
});

test("ACC-cal-edit-07 本地存储用不了或内容损坏：页面照常打开和改期，本页内仍锁住", async () => {
  const fail = () => { throw new Error("QuotaExceededError"); };
  const broken = memoryStorage();
  for (const [i, value] of ["{", "null", '{"kind":"drag"}', '{"kind":"drag","request":{"requestId":"x","timeZone":"a","items":[null]}}'].entries()) {
    broken.map.set(`hifabu.reschedule.x${i}`, value);
  }
  const cases = [["禁用", "blocked"], ["读写报错", { get length() { return fail(); }, key: fail, getItem: fail, setItem: fail, removeItem: fail }], ["内容损坏", broken]];
  for (const [name, storage] of cases) {
    const f = pair(`存储${name}`);
    const page = await openPage(f.g, weekHash(wall(2031, 3, 4)), { storage });
    assert.equal(page.toast(), "", name);
    await page.drag(page.card(`存储${name}`), { date: "2031-03-05", hour: "9" });
    assert.match(page.toast(), /已改到/, name);
    page.net.mode = "drop-request";
    await page.drag(page.card(`存储${name}`), { date: "2031-03-06", hour: "9" });
    await page.openTime(page.card(`存储${name}`));
    assert.equal(page.pop(), null, name);
  }
});

// ------------------------------------------------------------------ 两个已经打开的页面

/** A、B 同时开着同一周，共用一份本地存储；B 之后不刷新。 */
async function twoPages(title) {
  const f = pair(title);
  const storage = memoryStorage();
  const hash = weekHash(wall(2031, 3, 4));
  const b = await openPage(f.g, hash, { storage });
  const a = await openPage(f.g, hash, { storage });
  const lose = async () => {
    a.net.mode = "drop-request";
    await a.drag(a.card(title), { date: "2031-03-05", hour: "9" });
    a.net.mode = "ok";
  };
  return { f, a, b, storage, lose };
}
const LOCKED = /还不确定有没有存上/;

test("ACC-cal-edit-07 另一页没收到通知：拖动和小窗保存发送前重读，都发不出去；小窗保留填的内容，用原编号核实", async () => {
  const { f, a, b, storage, lose } = await twoPages("没通知");
  await lose();
  assert.equal(b.toast(), "");
  await b.drag(b.card("没通知"), { date: "2031-03-07", hour: "9" });
  assert.equal(b.net.sent.length, 0);
  assert.match(b.toast(), LOCKED);
  await b.openTime(b.card("没通知"));
  assert.equal(b.pop(), null);

  const second = await twoPages("小窗没通知");
  await second.b.openTime(second.b.card("小窗没通知"));
  await second.lose();
  await second.b.save("2031-03-08", "11:11");
  assert.equal(second.b.net.sent.length, 0);
  assert.match(second.b.error(), /还不确定有没有存上[\s\S]*data-verify/);
  assert.equal(second.b.pop().querySelector("[name=d]").value, "2031-03-08");
  assert.equal(second.b.pop().querySelector("[name=t]").value, "11:11");
  assert.equal(second.b.pop().querySelector(".pri").disabled, true);
  second.b.pop().fire("submit");
  await second.b.settle();
  assert.equal(second.b.net.sent.length, 0);
  await second.b.click({ "[data-verify]": {}, ".tp": {} });
  assert.deepEqual(second.b.net.sent, [second.a.net.sent[0]]);
  assert.deepEqual(times(second.f.ids), ["2031-03-05 09:25", "2031-03-05 09:25"]);
  assert.equal(second.storage.map.size, 0);
  assert.equal(second.b.pop().querySelector("[name=t]").value, "11:11");
  assert.equal(second.b.pop().querySelector(".pri").disabled, false);
  assert.equal(second.b.error(), "");
});

test("ACC-cal-edit-07 另一页手上的撤销和建议时间按钮也发不出新请求", async () => {
  const undo = await twoPages("撤销拦住");
  await undo.b.drag(undo.b.card("撤销拦住"), { date: "2031-03-06", hour: "9" });
  await undo.a.visible();
  await undo.a.restored();
  await undo.lose();
  await undo.b.go();
  assert.equal(undo.b.net.sent.length, 1);
  assert.match(undo.b.toast(), LOCKED);

  const hint = await twoPages("建议拦住");
  occupy(hint.f.g, wall(2031, 3, 6, 9, 25));
  await hint.b.drag(hint.b.card("建议拦住"), { date: "2031-03-06", hour: "9" });
  assert.match(hint.b.toast(), /改到最近可用时间/);
  await hint.lose();
  await hint.b.go();
  assert.equal(hint.b.net.sent.length, 1);
  assert.match(hint.b.toast(), LOCKED);
});

test("ACC-cal-edit-07 别的页面正常保存只静静锁住，改到时才提示；存完解锁并换成新时间", async () => {
  const { a, b, storage } = await twoPages("正常保存");
  let release;
  a.net.hold = new Promise((r) => { release = r; });
  await a.drag(a.card("正常保存"), { date: "2031-03-05", hour: "9" });
  const [[key, value]] = [...storage.map];
  await b.storageEvent(key, value);
  assert.equal(b.toast(), "");
  assert.match(b.card("正常保存").html, LOCKED);
  await b.drag(b.card("正常保存"), { date: "2031-03-07", hour: "9" });
  assert.match(b.toast(), LOCKED);
  assert.equal(b.net.sent.length, 0);
  // 自己正在提交的不算别人的。
  await a.visible();
  assert.doesNotMatch(a.list(), LOCKED);
  release();
  await a.settle();
  await b.storageEvent(key, null);
  assert.equal(b.toast(), "");
  assert.doesNotMatch(b.list(), LOCKED);
  assert.equal(b.card("正常保存").time, "09:25");
  await b.drag(b.card("正常保存"), { date: "2031-03-07", hour: "9" });
  assert.match(b.toast(), /已改到 3 月 7 日/);
});

test("ACC-cal-edit-07 通知来得晚、记录已经删了：仍重新取日历数据", async () => {
  const { a, b } = await twoPages("通知来晚");
  await a.drag(a.card("通知来晚"), { date: "2031-03-05", hour: "9" });
  assert.equal(b.card("通知来晚").time, "20:25");
  await b.storageEvent("hifabu.reschedule.gone", null);
  assert.equal(b.card("通知来晚").time, "09:25");
});

test("ACC-cal-edit-07 别的页面已经查清而通知还没到：点核实不再发请求，直接换成现在的时间", async () => {
  const { f, a, b, lose } = await twoPages("别处查清");
  await lose();
  await b.drag(b.card("别处查清"), { date: "2031-03-07", hour: "9" });
  db().prepare("UPDATE publish SET scheduled_at = ? WHERE id = ?").run(wall(2031, 3, 4, 22), f.ids[0]);
  await a.go();
  assert.match(a.toast(), /没有存上/);
  await b.go();
  assert.equal(b.net.sent.length, 0);
  assert.match(b.toast(), /另一个页面已经查清/);
  assert.doesNotMatch(b.list(), LOCKED);
  assert.equal(b.card("别处查清").time, "21:25");
});

for (const [name, wake] of [["页面重新可见", "visible"], ["从前进后退缓存恢复", "restored"]]) {
  test(`ACC-cal-edit-07 ${name}时重读本地记录`, async () => {
    const { b, lose } = await twoPages(name);
    await lose();
    assert.doesNotMatch(b.list(), LOCKED);
    await b[wake]();
    assert.match(b.card(name).html, LOCKED);
    assert.equal(b.toast(), "");
  });
}

test("ACC-cal-edit-07 自己的回执丢了，但另一页已经用同一编号查清：不再锁着", async () => {
  const { a, storage } = await twoPages("回执丢了别处清了");
  let release;
  a.net.hold = new Promise((r) => { release = r; });
  a.net.mode = "drop-response";
  await a.drag(a.card("回执丢了别处清了"), { date: "2031-03-05", hour: "9" });
  storage.map.clear();
  release();
  await a.settle();
  assert.doesNotMatch(a.list(), LOCKED);
  assert.equal(a.card("回执丢了别处清了").time, "09:25");
});

// ------------------------------------------------------------------ 还没人定过时间的稿（ACC-user-time-03）

const suggested = (ids) => ids.forEach((id) => db().prepare("UPDATE publish SET time_source = 'system' WHERE id = ?").run(id));

test("ACC-user-time-03 系统排的稿放在建议时间上，写「建议 <时间>」和「还没定」；拖动保存后去掉，撤销又回来", async () => {
  const f = pair("还没定的", wall(2031, 3, 4, 20, 25), { approve: false });
  suggested(f.ids);
  const page = await openPage(f.g, weekHash(wall(2031, 3, 4)));
  const card = page.card("还没定的");
  assert.equal(card.time, "20:25");
  const words = card.html.replace(/<[^>]+>/g, "");
  assert.match(words, /建议 20:25/);
  assert.match(words, /还没定/);
  assert.doesNotMatch(card.html, /\d\d:\d\d 发/);
  await page.drag(card, { date: "2031-03-06", hour: "9" });
  assert.deepEqual(times(f.ids), ["2031-03-06 09:25", "2031-03-06 09:25"]);
  assert.deepEqual(f.ids.map((id) => row(id).time_source), ["user", "user"]);
  assert.doesNotMatch(page.card("还没定的").html, /建议|还没定</);
  await page.go();
  assert.match(page.toast(), /已撤销，时间还没定/);
  assert.deepEqual(times(f.ids), ["2031-03-04 20:25", "2031-03-04 21:25"]);
  assert.deepEqual(f.ids.map((id) => row(id).time_source), ["system", "system"]);
  assert.match(page.card("还没定的").html.replace(/<[^>]+>/g, ""), /建议 20:25/);
});

test("ACC-user-time-03 小窗里时间不改直接保存也算选过；定过时间的稿不改就不提交", async () => {
  const g = newGroup();
  const work = newWork("原样保存");
  const id = draft(g, work, "bilibili", wall(2031, 3, 4, 20, 25), { approve: false });
  suggested([id]);
  const page = await openPage(g, weekHash(wall(2031, 3, 4)));
  await page.openTime(page.card("原样保存"));
  assert.match(page.pop().innerHTML, /还没定时间，这是建议的时间/);
  await page.save();
  assert.equal(page.net.sent.length, 1);
  assert.deepEqual([row(id).time_source, row(id).state, clock(row(id).scheduled_at)], ["user", "pending_confirm", "2031-03-04 20:25"]);
  assert.match(page.toast(), /已定在 3 月 4 日.*20:25/);
  assert.doesNotMatch(page.card("原样保存").html, /建议|还没定</);
  await page.openTime(page.card("原样保存"));
  await page.save();
  assert.equal(page.net.sent.length, 1);
});

test("ACC-user-time-03 一张卡里只有一部分没定：点名是哪个平台", async () => {
  const f = pair("部分没定", wall(2031, 3, 4, 20, 25), { approve: false });
  suggested([f.ids[1]]);
  const page = await openPage(f.g, weekHash(wall(2031, 3, 4)));
  assert.match(page.card("部分没定").html, /抖音还没定</);
  assert.doesNotMatch(page.card("部分没定").html.replace(/<[^>]+>/g, ""), /建议 20:25/);
});
