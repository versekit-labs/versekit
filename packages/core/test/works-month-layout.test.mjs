// 月视图（#688、#1216，ACC-layout-06）：宽屏七列月历，640px 以下按天列出；卡片先写作品名，再写时间和平台标志。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const WEB = new URL("../../web/public/", import.meta.url);
const readWeb = (file) => readFileSync(new URL(file, WEB), "utf8");

// 固定「现在」是 2026-12-02 周三 14:30（本地时区），测试不随运行日期变。
const NOW = new Date(2026, 11, 2, 14, 30).getTime();
class FixedDate extends Date {
  constructor(...a) { super(...(a.length ? a : [NOW])); }
  static now() { return NOW; }
}
const row = (id, month, day, h, extra = {}) => ({
  id, workId: "w1", cutId: "c1", cutCount: 1, title: "演示作品", platform: "bilibili",
  at: new Date(2026, month - 1, day, h).getTime(), cal: "sched", calLabel: "已确认", paused: false, ...extra,
});

async function renderMonth(rows, { hash = "#view=month" } = {}) {
  const byId = new Map();
  const clicks = [];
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
        return ok({ rows: rows.filter((r) => r.at >= Number(q.get("from")) && r.at <= Number(q.get("to"))), quota: [] });
      }
      return ok({});
    },
  });
  for (const js of ["api.js", "shell.js", "panel.js"]) vm.runInContext(readWeb(js), sandbox);
  for (const m of readWeb("works.html").matchAll(/<script>([\s\S]*?)<\/script>/g)) await vm.runInContext(m[1], sandbox);
  const settle = () => new Promise((r) => setTimeout(r, 10));
  await settle();
  return {
    list: () => getEl("list").innerHTML,
    nav: () => getEl("calnav").innerHTML,
    async click(attr, value) {
      const target = { closest: (sel) => (sel === `[${attr}]` ? { dataset: { [attr.slice(5)]: value } } : null) };
      for (const fn of clicks) fn({ target, preventDefault() {} });
      await settle();
    },
  };
}

/** 月历里的每一格：日期、class 和内容。 */
const cells = (html) => html.split('<div class="molist">')[0].split(/(?=<div class="mc\b)/)
  .map((s) => s.match(/^<div class="(mc[^"]*)" data-date="([^"]+)">([\s\S]*)<\/div>(?:<\/div>)?$/))
  .filter(Boolean).map((m) => ({ cls: m[1], date: m[2], body: m[3] }));
const cell = (html, date) => cells(html).find((c) => c.date === date);
const filled = (html) => cells(html).filter((c) => c.body.includes('class="mcard'));

test("ACC-layout-06 七列月历，卡片放在发布的那一天，写标题和当天的平台标志", async () => {
  const html = (await renderMonth([
    row("a", 12, 3, 10, { reschedulable: true }),
    row("b", 12, 3, 20, { platform: "youtube", cutId: "c2", reschedulable: true }),
    row("c", 12, 17, 9, { platform: "douyin" }),
  ])).list();
  assert.deepEqual([...html.matchAll(/<div class="mh">(周.)<\/div>/g)].map((m) => m[1]), ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]);
  assert.equal(cells(html).length, 35);
  assert.deepEqual([cells(html)[0].date, cells(html).at(-1).date], ["2026-11-30", "2027-01-03"]);
  assert.deepEqual(filled(html).map((c) => c.date), ["2026-12-03", "2026-12-17"]);
  const day = cell(html, "2026-12-03").body;
  assert.equal(day.match(/class="mcard/g).length, 1, "同一天同一作品收成一张卡");
  assert.match(day, /<a class="tt"[^>]*>演示作品<\/a>[\s\S]*<button class="tm"[^>]*>10:00<\/button>[\s\S]*data-logo="bilibili"/);
  assert.match(day, /data-logo="youtube"/);
  assert.match(day, /<a class="tt" href="\/work\?id=w1" /, "跨成片的卡进作品页，不指定成片");
  assert.doesNotMatch(day, /data-logo="douyin"/, "只写当天的平台");
  assert.match(cell(html, "2026-12-17").body, /data-logo="douyin"/);
  assert.doesNotMatch(html, /calnote|class="sub cnt"/, "没有图例和条数");
});

test("ACC-layout-06 等人处理的黄底、出问题红底、其余白底", async () => {
  const html = (await renderMonth([
    row("a", 12, 3, 10, { cal: "wait", calLabel: "等你确认" }),
    row("b", 12, 4, 10, { cal: "pub", calLabel: "已发布" }),
    row("c", 12, 5, 10, { cal: "bad", calLabel: "出了问题" }),
    row("d", 12, 6, 10, { calLabel: "暂停中", paused: true }),
    row("e", 12, 7, 10),
  ])).list();
  assert.match(cell(html, "2026-12-03").body, /class="mcard wait"[\s\S]*class="sdot"/);
  assert.match(cell(html, "2026-12-04").body, /class="mcard"/);
  assert.match(cell(html, "2026-12-05").body, /class="mcard bad"[\s\S]*class="sdot bad"/);
  assert.match(cell(html, "2026-12-06").body, /class="mcard wait"[\s\S]*暂停中/);
  assert.doesNotMatch(cell(html, "2026-12-07").body, /sdot/);
  assert.match(readWeb("works.html"), /\.mcard\.wait\{[^}]*background:var\(--mark-bg\)/);
});

test("ACC-layout-06 今天有标记", async () => {
  const html = (await renderMonth([])).list();
  assert.deepEqual(cells(html).filter((c) => /\btoday\b/.test(c.cls)).map((c) => c.date), ["2026-12-02"]);
  assert.match(readWeb("works.html"), /\.mo \.today \.mn span\{background:var\(--ink\)/);
});

test("ACC-layout-06 能换月，「今天」回到本月", async () => {
  const page = await renderMonth([row("p1", 11, 18, 20), row("p2", 1, 1, 9)]);
  assert.match(page.nav(), /2026 年 12 月/);
  assert.match(page.nav(), /data-go="0" disabled>今天</);
  assert.equal(filled(page.list()).length, 0);
  await page.click("data-go", "-1");
  assert.match(page.nav(), /2026 年 11 月/);
  assert.match(page.nav(), /data-go="0">今天</);
  assert.deepEqual(filled(page.list()).map((c) => c.date), ["2026-11-18"]);
  await page.click("data-go", "0");
  assert.match(page.nav(), /2026 年 12 月/);
});

test("ACC-layout-06 一天超过三个作品时要处理的排前面，其余点进那一周", async () => {
  const rows = [1, 2, 3, 4].map((n) => row(`p${n}`, 12, 10, 8 + n, { workId: `w${n}`, title: `作品${n}` }));
  rows[3] = { ...rows[3], cal: "wait", calLabel: "等你确认" };
  const body = cell((await renderMonth(rows)).list(), "2026-12-10").body;
  assert.deepEqual([...body.matchAll(/<a class="tt"[^>]*>([^<]+)</g)].map((m) => m[1]), ["作品4", "作品1", "作品2"]);
  assert.match(body, /class="mmore" href="#view=week&off=1" data-week="1">还有 1 个</);
});

test("ACC-layout-06 640px 以上保留七列，以下按天列出；任何宽度都不藏作品名和时间", () => {
  const css = readWeb("works.html");
  assert.match(css, /\.mo\{display:grid;grid-template-columns:repeat\(7,minmax\(0,1fr\)\)/);
  assert.match(css, /@media \(max-width:640px\)\{[^@]*\.mo\{display:none\}\s*\.molist\{display:block\}/);
  assert.doesNotMatch(css, /\.(tt|tm)\b[^{}]*\{[^}]*(display:none|width:1px)/);
});
