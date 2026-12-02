// 数据页版面（ACC-layout-13）：先看最好和最差，各平台一行，没法比的折起来。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const readWeb = (file) => readFileSync(new URL(`../../web/public/${file}`, import.meta.url), "utf8");
const DAY = 864e5;

function row(id, platform, play, multiple, extra = {}) {
  const verdict = multiple == null ? null : multiple >= 2 ? "better" : multiple <= 0.5 ? "worse" : "normal";
  return {
    publishId: id, workId: `w_${id}`, cutId: `c_${id}`, title: `标题 ${id}`, cutTitle: "中文竖屏", platform,
    publishedAt: Date.now() - 2 * DAY,
    baseline: {
      play24h: play, multiple, verdict, verdictLabel: verdict,
      baselineMedian: multiple == null ? null : 100,
      reason: multiple == null ? "这个账号历史不足 5 条（现在 1 条），先不比" : null,
    },
    ...extra,
  };
}

async function render(rows) {
  let click;
  const main = { innerHTML: "", addEventListener: (type, fn) => { if (type === "click") click = fn; }, querySelectorAll: () => [], querySelector: () => null };
  const other = () => ({ innerHTML: "", textContent: "", hidden: false, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null });
  const sandbox = vm.createContext({
    window: { addEventListener() {} },
    document: { readyState: "loading", title: "", getElementById: (id) => (id === "main" ? main : other()), addEventListener() {}, querySelectorAll: () => [], querySelector: () => null, documentElement: {} },
    location: { pathname: "/data", search: "", hash: "", replace() {} },
    history: { replaceState() {} },
    URL, URLSearchParams, console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    MutationObserver: class { observe() {} },
    CSS: { escape: (x) => x },
    async fetch(path) {
      const key = String(path).split("?")[0];
      const body = key === "/api/stats/works" ? { rows }
        : key === "/api/bootstrap" ? { current: { id: "g1", name: "演示组" }, groups: [{ id: "g1", name: "演示组" }], accounts: [] }
          : { works: [] };
      return { ok: true, status: 200, json: async () => body };
    },
  });
  for (const js of ["api.js", "shell.js", "panel.js"]) vm.runInContext(readWeb(js), sandbox);
  for (const [, code] of readWeb("data.html").matchAll(/<script>([\s\S]*?)<\/script>/g)) await vm.runInContext(code, sandbox);
  return {
    get html() { return main.innerHTML; },
    click: (dataset) => click({ target: { closest: () => ({ dataset }) } }),
  };
}

const cards = (html) => html.slice(html.indexOf('class="d-top"'), html.indexOf('class="d-sec"'));
const list = (html) => html.slice(html.indexOf('class="dbar"'));
const titles = (html) => [...html.matchAll(/<b class="d-clip">([^<]*)<\/b>/g)].map((m) => m[1]);

const ROWS = [
  row("good", "tiktok", 400, 4, { publishedAt: Date.now() - 3 * DAY }),
  row("mid", "bilibili", 100, 1),
  row("poor", "xiaohongshu", 30, 0.3, { publishedAt: Date.now() - 4 * DAY }),
  row("new1", "youtube", 12, null),
  row("new2", "bilibili", 15, null),
  row("old", "tiktok", 900, 9, { publishedAt: Date.now() - 40 * DAY }),
];

test("ACC-layout-13 顶部是最好和最差两张卡，点了进作品页", async () => {
  const { html } = await render(ROWS);
  assert.match(html, /<h1>数据<\/h1><span class="sub">发布满 24 小时的 5 条<\/span>/);
  const top = cards(html);
  assert.match(top, /href="\/work\?id=w_good&cut=c_good"><div class="d-k">最好的一条<\/div>[\s\S]*data-logo="tiktok"[\s\S]*class="x up">4\.0 倍[\s\S]*标题 good[\s\S]*24 小时 400 播放，平时 100/);
  assert.match(top, /href="\/work\?id=w_poor&cut=c_poor"><div class="d-k">最差的一条<\/div>[\s\S]*data-logo="xiaohongshu"[\s\S]*class="x dn">0\.3 倍[\s\S]*24 小时 30 播放，平时 100/);
  assert.ok(html.indexOf('class="d-top"') < html.indexOf("各平台"), "两张卡在最上面");
});

test("ACC-layout-13 各平台一行；历史不够的写一句话、不画点", async () => {
  const { html } = await render(ROWS);
  const plats = html.slice(html.indexOf('class="d-sec"'), html.indexOf('class="dbar"'));
  const lines = plats.split('<div class="d-pf').slice(1, -1);
  assert.equal(lines.length, 4);
  const youtube = lines.find((l) => l.includes('data-logo="youtube"'));
  assert.match(youtube, /还不够比，要发满 5 条/);
  assert.doesNotMatch(youtube, /class="strip"/);
  const bili = lines.find((l) => l.includes('data-logo="bilibili"'));
  assert.match(bili, /class="strip"[\s\S]*<span class="n">2 条<\/span>/);
  assert.doesNotMatch(html, /历史不够，没画|中位数是|这段时间值得说的/);
  assert.match(plats, /0\.25 倍[\s\S]*平时[\s\S]*4 倍/);
});

test("ACC-layout-13 口径说明只在「和平时比」的提示里出现一次", async () => {
  const { html } = await render(ROWS);
  assert.equal(html.match(/中位数/g).length, 1);
  assert.match(html, /<summary>和平时比 ⓘ<\/summary><p>平时 = 这个账号最近 20 条在发布 24 小时的播放中位数/);
});

test("ACC-layout-13 每一条默认只列能比的，其余折成一行并能展开收起", async () => {
  const page = await render(ROWS);
  assert.deepEqual(titles(list(page.html)), ["标题 good", "标题 mid", "标题 poor"]);
  assert.match(page.html, /aria-expanded="false"><span>另有 2 条还不够比<\/span><span>展开/);
  page.click({ more: "" });
  assert.deepEqual(titles(list(page.html)), ["标题 good", "标题 mid", "标题 poor", "标题 new1", "标题 new2"]);
  assert.match(page.html, /aria-expanded="true"/);
  page.click({ more: "" });
  assert.equal(titles(list(page.html)).length, 3);
});

test("ACC-layout-13 平台筛选、排序和时间范围照旧可用", async () => {
  const page = await render(ROWS);
  page.click({ s: "t" });
  assert.deepEqual(titles(list(page.html)), ["标题 mid", "标题 good", "标题 poor"]);
  page.click({ pf: "bilibili" });
  assert.deepEqual(titles(list(page.html)), ["标题 mid"]);
  assert.match(page.html, /另有 1 条还不够比/);
  assert.match(cards(page.html), /标题 good/, "筛选只管「每一条」");
  page.click({ d: "7" });
  assert.match(page.html, /data-pf="all" aria-pressed="true"/);
});

test("ACC-layout-13 能比的不足两条时不硬凑；平时是 0 时不说成发得不够", async () => {
  const one = (await render([row("good", "tiktok", 400, 4)])).html;
  assert.match(cards(one), /最差的一条<\/div><div class="sub">能和平时比的只有一条/);
  assert.doesNotMatch(one, /class="d-fold"/);
  const zero = row("z", "youtube", 5, null);
  zero.baseline.baselineMedian = 0;
  const html = (await render([zero])).html;
  assert.match(cards(html), /还没有能和平时比的/);
  assert.match(html, /平时播放是 0，没法比/);
});

test("ACC-layout-13 成片名只在同一个作品同一平台发了两支时注明", async () => {
  assert.doesNotMatch((await render(ROWS)).html, /中文竖屏/);
  const two = [row("a", "tiktok", 400, 4, { workId: "w", cutId: "c1" }), row("b", "tiktok", 100, 1, { workId: "w", cutId: "c2", cutTitle: "英文横屏" })];
  assert.match((await render(two)).html, /英文横屏/);
});
