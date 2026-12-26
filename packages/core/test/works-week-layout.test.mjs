// 周视图是时间表（#687，ACC-layout-05）：列是周一到周日，行是钟点，卡片落在要发的那一天、那个钟点。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const WEB = new URL("../../web/public/", import.meta.url);
const readWeb = (file) => readFileSync(new URL(file, WEB), "utf8");

// 固定「现在」是周三 14:30（本地时区），测试不随运行日期变。
const NOW = new Date(2026, 11, 2, 14, 30).getTime();
class FixedDate extends Date {
  constructor(...a) { super(...(a.length ? a : [NOW])); }
  static now() { return NOW; }
}
const at = (day, h, m = 0) => new Date(2026, 11, day, h, m).getTime();
const row = (id, day, h, extra = {}) => ({
  id, workId: "w1", cutId: "c1", cutCount: 1, title: "演示作品", platform: "bilibili",
  at: at(day, h), cal: "sched", calLabel: "已确认", paused: false, ...extra,
});

async function renderWeek(rows, { quota = [], hash = "#view=week" } = {}) {
  const byId = new Map();
  const clicks = [];
  const asked = [];
  const makeEl = () => ({ innerHTML: "", textContent: "", hidden: false, value: "", addEventListener() {}, querySelectorAll: () => [], querySelector: () => null });
  const getEl = (id) => (byId.get(id) ?? byId.set(id, makeEl()).get(id));
  const sandbox = vm.createContext({
    Date: FixedDate,
    window: { addEventListener() {} },
    document: {
      readyState: "loading", title: "", getElementById: getEl, querySelectorAll: () => [], querySelector: () => null, documentElement: {},
      addEventListener(type, fn) { if (type === "click") clicks.push(fn); },
    },
    location: { pathname: "/works", search: "", hash, replace() {} }, history: { replaceState() {} },
    URL, URLSearchParams, console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    MutationObserver: class { observe() {} }, CSS: { escape: (x) => x },
    async fetch(path) {
      const key = String(path).split("?")[0];
      const ok = (body) => ({ ok: true, status: 200, json: async () => body });
      if (key === "/api/bootstrap") return ok({ current: { id: "g1", name: "演示组" }, groups: [{ id: "g1", name: "演示组" }], accounts: [] });
      if (key === "/api/works") return ok({ works: [] });
      if (key === "/api/publishes") {
        const q = new URL(path, "http://x").searchParams;
        asked.push([Number(q.get("from")), Number(q.get("to"))]);
        return ok({ rows: rows.filter((r) => r.at >= Number(q.get("from")) && r.at <= Number(q.get("to"))), quota });
      }
      return ok({});
    },
  });
  for (const js of ["api.js", "shell.js", "panel.js"]) vm.runInContext(readWeb(js), sandbox);
  for (const m of readWeb("works.html").matchAll(/<script>([\s\S]*?)<\/script>/g)) await vm.runInContext(m[1], sandbox);
  const settle = () => new Promise((r) => setTimeout(r, 10));
  await settle();
  return {
    asked,
    list: () => getEl("list").innerHTML,
    nav: () => getEl("calnav").innerHTML,
    async click(attr, value) {
      const target = { closest: (sel) => (sel === `[${attr}]` ? { dataset: { [attr.slice(5)]: value } } : null) };
      for (const fn of clicks) fn({ target, preventDefault() {} });
      await settle();
    },
  };
}

const grid = (html) => html.slice(html.indexOf('<div class="wk">'), html.indexOf('<div class="agenda">'));
const agenda = (html) => html.slice(html.indexOf('<div class="agenda">'));
/** 时间表里的每一格：日期、钟点、class 和内容。 */
const cells = (html) => grid(html).split(/(?=<div class="(?:cell|hr)\b)/)
  .map((s) => s.match(/^<div class="(cell[^"]*)" data-date="([^"]+)" data-hour="(\d+)"[^>]*>([\s\S]*)<\/div>$/))
  .filter(Boolean).map((m) => ({ cls: m[1], date: m[2], hour: Number(m[3]), body: m[4] }));
const cell = (html, date, hour) => cells(html).find((c) => c.date === date && c.hour === hour);
const hourRows = (html) => [...grid(html).matchAll(/<div class="hr[^"]*">(\d\d):00<\/div>/g)].map((m) => Number(m[1]));

test("ACC-layout-05 周三 20:00 的一条出现在周三列、20 点那一行", async () => {
  const page = await renderWeek([row("p1", 2, 20)]);
  const html = page.list();
  const heads = [...grid(html).matchAll(/<div class="wh[^"]*" data-date="([^"]+)">(周.)/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(heads.map((h) => h[1]), ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]);
  assert.equal(heads[2][0], "2026-12-02");
  const filled = cells(html).filter((c) => c.body.includes('class="wcard'));
  assert.deepEqual(filled.map((c) => [c.date, c.hour]), [["2026-12-02", 20]]);
  assert.match(filled[0].body, /<a class="tt"[^>]*>演示作品<\/a>[\s\S]*<span class="tm">20:00<\/span>[\s\S]*data-logo="bilibili"/);
  assert.match(filled[0].body, /href="\/work\?id=w1&cut=c1"|href="\/work\?id=w1&amp;cut=c1"/);
});

test("ACC-layout-05 默认 8 到 22 点；更早或更晚的发布让范围跟着扩", async () => {
  const plain = await renderWeek([row("p1", 3, 9)]);
  assert.deepEqual([hourRows(plain.list())[0], hourRows(plain.list()).at(-1)], [8, 22]);
  const wide = await renderWeek([row("p1", 3, 6), row("p2", 4, 23)]);
  assert.deepEqual([hourRows(wide.list())[0], hourRows(wide.list()).at(-1)], [6, 23]);
  assert.match(cell(wide.list(), "2026-12-03", 6).body, /wcard/);
  assert.match(cell(wide.list(), "2026-12-04", 23).body, /wcard/);
});

test("ACC-layout-05 同一钟点同一作品收成一张卡；等人处理黄底、已发布和已确认白底、出问题红底", async () => {
  const page = await renderWeek([
    row("a", 3, 20, { cal: "wait", calLabel: "等你确认", reschedulable: true }),
    row("b", 3, 20, { platform: "youtube", cutId: "c2", reschedulable: true }),
    row("c", 4, 10, { cal: "pub", calLabel: "已发布" }),
    row("d", 5, 10),
    row("e", 6, 10, { cal: "bad", calLabel: "出了问题" }),
    row("f", 6, 11, { cal: "sched", calLabel: "暂停中", paused: true }),
  ]);
  const html = page.list();
  const merged = cell(html, "2026-12-03", 20).body;
  assert.equal(merged.match(/class="wcard/g).length, 1);
  assert.match(merged, /class="wcard wait can"[\s\S]*class="sdot"[\s\S]*data-logo="bilibili"[\s\S]*data-logo="youtube"/);
  assert.match(merged, /href="\/work\?id=w1"/, "跨成片的卡进作品页，不指定成片");
  assert.match(cell(html, "2026-12-04", 10).body, /class="wcard"/);
  assert.doesNotMatch(cell(html, "2026-12-04", 10).body, /sdot/);
  assert.match(cell(html, "2026-12-05", 10).body, /class="wcard"/);
  assert.match(cell(html, "2026-12-06", 10).body, /class="wcard bad"/);
  assert.match(cell(html, "2026-12-06", 11).body, /class="wcard wait"[\s\S]*暂停中/);
  assert.doesNotMatch(html, /calnote/, "周视图没有图例");
  assert.match(readWeb("works.html"), /\.wcard\.wait\{[^}]*background:var\(--mark-bg\)/);
});

test("ACC-layout-05 今天和现在有标记，过去的钟点变淡", async () => {
  const html = (await renderWeek([])).list();
  assert.match(grid(html), /<div class="wh today" data-date="2026-12-02">/);
  const now = cells(html).filter((c) => /\bnow\b/.test(c.cls));
  assert.deepEqual(now.map((c) => [c.date, c.hour]), [["2026-12-02", 14]]);
  assert.match(grid(html), /data-hour="14" style="--at:50%"/);
  assert.match(cell(html, "2026-12-01", 20).cls, /past/);
  assert.match(cell(html, "2026-12-02", 13).cls, /today past/);
  assert.doesNotMatch(cell(html, "2026-12-02", 14).cls, /past/);
  assert.doesNotMatch(cell(html, "2026-12-03", 8).cls, /past|today/);
});

test("ACC-layout-05 能换周，「今天」回到本周", async () => {
  const page = await renderWeek([row("p1", 9, 20)]);
  assert.match(page.nav(), /11 月 30 日 – 12 月 6 日/);
  assert.match(page.nav(), /data-go="0" disabled>今天</);
  assert.doesNotMatch(page.list(), /class="wcard/);
  await page.click("data-go", "1");
  assert.match(page.nav(), /12 月 7 日 – 12 月 13 日/);
  assert.match(page.nav(), /data-go="0">今天</);
  assert.match(cell(page.list(), "2026-12-09", 20).body, /wcard/);
  assert.doesNotMatch(page.list(), /\bnow\b/);
  await page.click("data-go", "0");
  assert.match(page.nav(), /11 月 30 日 – 12 月 6 日/);
});

test("ACC-layout-05 窄屏按天列出：只列有内容的日子，时间表隐藏", async () => {
  const page = await renderWeek([row("late", 4, 21), row("early", 4, 9), row("p", 1, 10)]);
  const list = agenda(page.list());
  assert.deepEqual([...list.matchAll(/<section data-date="([^"]+)">/g)].map((m) => m[1]), ["2026-12-01", "2026-12-04"]);
  assert.deepEqual([...list.matchAll(/<span class="tm">([\d:]+)</g)].map((m) => m[1]), ["10:00", "09:00", "21:00"]);
  assert.match(readWeb("works.html"), /@media \(max-width:640px\)\{\s*\.wk\{display:none\}\s*\.agenda\{display:block\}/);
});

test("超过当天上限才在表头用红字提示，点了列出是哪几条；平时不显示计数", async () => {
  const rows = [row("a", 3, 10, { platform: "douyin" }), row("b", 3, 15, { platform: "douyin" })];
  const calm = await renderWeek(rows, { quota: [{ day: "2026-12-03", platform: "douyin", used: 2, cap: 2, over: false }] });
  assert.doesNotMatch(calm.list(), /qover|超了|2 \/ 2/);
  const page = await renderWeek(rows, { quota: [{ day: "2026-12-03", platform: "douyin", used: 3, cap: 2, over: true }] });
  assert.match(grid(page.list()), /data-over="2026-12-03\|douyin" aria-expanded="false">抖音超了 1 条</);
  assert.doesNotMatch(page.list(), /qlist/);
  await page.click("data-over", "2026-12-03|douyin");
  const open = page.list().match(/<div class="qlist">[\s\S]*?<div class="wk">/)[0];
  assert.match(open, /每天最多 2 条/);
  assert.equal(open.match(/<a href="\/work\?id=w1/g).length, 2);
  assert.match(open, /另有 1 条是现在发或自己发的，不在日历上/);
  await page.click("data-over", "2026-12-03|douyin");
  assert.doesNotMatch(page.list(), /qlist/);
});
