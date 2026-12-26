// 数据页（ACC-bi-03 合计行和按天大图、ACC-bi-04 作品表、ACC-bi-05 单条作品抽屉、ACC-bi-06 不顺的时候、ACC-data-08 账号状况）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const readWeb = (file) => readFileSync(new URL(`../../web/public/${file}`, import.meta.url), "utf8");
const DAY = 864e5;
const NOW = Date.now();

const dayOf = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

// 按天的响应：points 从 days 天前到今天，每天一个值（null 表示这天没采到）。
function period(values, total, endDaysAgo = 0) {
  return { total, points: values.map((value, i) => ({ day: dayOf(NOW - (endDaysAgo + values.length - 1 - i) * DAY), value })) };
}
function dailyBody({ cur = 340, prev = 0, accounts = [], current = null, previous = null, days = 28 } = {}) {
  const flat = (v) => Array.from({ length: days }, () => v);
  return {
    current: current ?? period(flat(Math.round(cur / days)), cur),
    previous: previous ?? (prev == null ? { ...period(flat(null), null, days), message: "没有上一段" } : period(flat(Math.round(prev / days)), prev, days)),
    accounts,
  };
}

function row(id, platform, play, multiple, extra = {}) {
  const verdict = multiple == null ? null : multiple >= 2 ? "better" : multiple <= 0.5 ? "worse" : "normal";
  return {
    publishId: id, workId: `w_${id}`, cutId: `c_${id}`, title: `标题 ${id}`, cutTitle: "中文竖屏", platform,
    publishedAt: Date.now() - 2 * DAY,
    baseline: { play24h: play, multiple, verdict, verdictLabel: verdict, baselineMedian: multiple == null ? null : 100, reason: null },
    ...extra,
  };
}
function post(id, platform, daysAgo, metrics, extra = {}) {
  return {
    id: `post_${id}`, accountId: `a_${platform}`, platform, externalId: id, url: `https://example.com/v/${id}`, title: `平台 ${id}`,
    publishedAt: Date.now() - daysAgo * DAY, publishId: null, goneAt: null,
    latest: metrics == null ? null : { capturedAt: Date.now(), metrics }, ratios: {}, ...extra,
  };
}

async function render(rows, accounts = [], { posts = [], works = [], status = [], timers = null, migrationWarning, daily = null, dailyFails = false, requests = [], hash = "", detail = null, detailFails = false } = {}) {
  let click;
  let coverError;
  const urls = [], focused = [], docListeners = {}, winListeners = {};
  const loc = { pathname: "/data", search: "", hash, replace() {} };
  const main = {
    innerHTML: "", addEventListener: (type, fn, capture) => {
      if (type === "click") click = fn;
      if (type === "error" && capture) coverError = fn;
    },
    // 只模拟页面真正读的两处：行按钮（关上后焦点回到那一行）和抽屉（打开后焦点进关上按钮）。
    querySelectorAll: (sel) => (sel === "[data-row]" ? [...main.innerHTML.matchAll(/ data-row="([^"]+)"/g)].map((m) => ({ dataset: { row: m[1] }, focus: () => focused.push(`row:${m[1]}`) })) : []),
    querySelector: (sel) => (sel === ".d-drawer" && main.innerHTML.includes('class="d-drawer') ? { scrollTop: 0, querySelector: () => ({ focus: () => focused.push("close") }) } : null),
  };
  const other = () => ({ innerHTML: "", textContent: "", hidden: false, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null });
  const sandbox = vm.createContext({
    window: { addEventListener: (type, fn) => { winListeners[type] = fn; } },
    document: { readyState: "loading", title: "", getElementById: (id) => (id === "main" ? main : other()), addEventListener: (type, fn) => { docListeners[type] = fn; }, querySelectorAll: () => [], querySelector: () => null, documentElement: {} },
    location: loc,
    history: { replaceState: (_s, _t, url) => { urls.push(url); loc.hash = url.includes("#") ? url.slice(url.indexOf("#")) : ""; } },
    URL, URLSearchParams, console, setTimeout: timers ? (fn) => timers.push(fn) : setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    MutationObserver: class { observe() {} },
    CSS: { escape: (x) => x },
    async fetch(path) {
      const key = String(path).split("?")[0];
      requests.push(String(path));
      if (key === "/api/stats/post" && detailFails === true) return { ok: false, status: 500, json: async () => ({ ok: false, error: { message: "读不到" } }) };
      if (key === "/api/stats/daily" && dailyFails) return { ok: false, status: 500, json: async () => ({ ok: false, error: { message: "读不到" } }) };
      const query = new URLSearchParams(String(path).split("?")[1] ?? "");
      const body = key === "/api/stats/daily" ? (daily ? daily(query.get("metric"), query.get("account")) : dailyBody())
        : key === "/api/stats/works" ? { rows }
        : key === "/api/stats/posts" ? { rows: posts, migrationWarning }
        : key === "/api/collect/status" ? { accounts: status }
        : key === "/api/stats/post" ? (detailFails ? null : detail ? detail(query.get("id")) : { series: [] })
        : key === "/api/bootstrap" ? { current: { id: "g1", name: "演示组" }, groups: [{ id: "g1", name: "演示组" }], accounts }
          : { works };
      return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(body)) };
    },
  });
  for (const js of ["api.js", "shell.js", "panel.js"]) vm.runInContext(readWeb(js), sandbox);
  for (const [, code] of readWeb("data.html").matchAll(/<script>([\s\S]*?)<\/script>/g)) await vm.runInContext(code, sandbox);
  return {
    get html() { return main.innerHTML; },
    click: async (dataset) => { await click({ target: { closest: () => ({ dataset }) } }); await new Promise((r) => setTimeout(r, 5)); },
    press: async (key) => { await docListeners.keydown?.({ key }); },
    fire: async (type) => { await winListeners[type]?.(); await new Promise((r) => setTimeout(r, 5)); },
    coverError: (target) => coverError?.({ target }),
    urls, focused, requests, loc,
  };
}

const kpis = (html) => html.slice(html.indexOf('class="d-kpis"'), html.indexOf('class="d-filters"'));
const table = (html) => html.slice(html.indexOf('class="tblwrap d-tbl"'));
const titles = (html) => [...html.matchAll(/<b>([^<]*)<\/b><span class="sub">/g)].map((m) => m[1]);
const kpi = (html, key) => html.match(new RegExp(`<button type="button" class="d-kpi" data-k="${key}"[\\s\\S]*?</button>`))[0];

// 五条发布满 24 小时的作品，各个平台都有：够 5 条，合计行才给「多了少了」。
const ROWS = [
  row("good", "tiktok", 400, 4, { publishedAt: NOW - 3 * DAY }),
  row("mid", "bilibili", 100, 1),
  row("poor", "xiaohongshu", 30, 0.3, { publishedAt: NOW - 4 * DAY }),
  row("a", "tiktok", 120, 1.2, { publishedAt: NOW - 5 * DAY }),
  row("b", "bilibili", 90, 0.9, { publishedAt: NOW - 6 * DAY }),
];
const POSTS = [
  post("good", "tiktok", 3, { play: 900, like: 40, fav: 18, share: 9, fans_delta: 12, exit_2s_rate: 0.31, finish_rate: 0.22 }, { publishId: "good", ratios: { fav_rate: 0.02, share_rate: 0.01, fans_per_kplay: 13.3 } }),
  post("mid", "bilibili", 2, { play: 300, fans_delta: 2 }, { publishId: "mid" }),
  post("poor", "xiaohongshu", 4, { play: 60, fans_delta: 0, exit_2s_rate: 0.5 }, { publishId: "poor" }),
  post("a", "tiktok", 5, { play: 500, fans_delta: 5 }, { publishId: "a" }),
  post("b", "bilibili", 6, { play: 200 }, { publishId: "b" }),
  post("outside", "youtube", 9, { play: 1234 }),
];

test("ACC-bi-03 首屏：标题行、合计行三项、筛选行、作品表，从上到下", async () => {
  const { html } = await render(ROWS, [], { posts: POSTS });
  const order = [html.indexOf("<h1>数据</h1>"), html.indexOf('class="d-kpis"'), html.indexOf('class="d-filters"'), html.indexOf('class="tblwrap d-tbl"')];
  assert.ok(order.every((n, i) => n >= 0 && (i === 0 || n > order[i - 1])), `顺序不对：${order}`);
  assert.match(html, /<h1>数据<\/h1><span class="sub">演示组 · [^<]*<\/span>/);
  assert.match(html, /data-d="28" aria-pressed="true"/, "默认 28 天");
  assert.deepEqual([...kpis(html).matchAll(/data-k="(\w+)"/g)].map((m) => m[1]), ["fans_delta", "play", "interactions"]);
  assert.match(kpi(html, "fans_delta"), /涨粉 · 各平台合计/);
  assert.match(kpi(html, "play"), /播放 · 各平台合计/);
  assert.match(kpi(html, "interactions"), /互动 · 各平台合计/);
  assert.match(html, /<span class="d-hint|class="d-hint"/, "没点合计时不画大图");
  assert.doesNotMatch(html, /id="d-chart"/);
});

test("ACC-bi-03 和上一段比：写「多 340」「少 12」「和前 28 天一样」；没有上一段就明说", async () => {
  const more = (await render(ROWS, [], { posts: POSTS, daily: () => dailyBody({ cur: 840, prev: 500 }) })).html;
  assert.match(kpi(more, "play"), /<span>840<\/span>[\s\S]*比前 28 天 <b class="up">多 340<\/b>/);
  const less = (await render(ROWS, [], { posts: POSTS, daily: () => dailyBody({ cur: 488, prev: 500 }) })).html;
  assert.match(kpi(less, "play"), /比前 28 天 <b class="dn">少 12<\/b>/);
  const same = (await render(ROWS, [], { posts: POSTS, daily: () => dailyBody({ cur: 500, prev: 500 }) })).html;
  assert.match(kpi(same, "play"), /和前 28 天一样/);
  assert.doesNotMatch(kpi(same, "play"), /class="up"|class="dn"/);
  const none = (await render(ROWS, [], { posts: POSTS, daily: () => dailyBody({ cur: 500, prev: null }) })).html;
  assert.match(kpi(none, "play"), /没有上一段/);
  assert.doesNotMatch(kpi(none, "play"), /多|少/);
});

test("ACC-bi-03 作品少于 5 条：照给数字，写「条数少，只能看个大概」，不给多少", async () => {
  const { html } = await render(ROWS.slice(0, 2), [], { posts: POSTS.slice(0, 2), daily: () => dailyBody({ cur: 840, prev: 500 }) });
  assert.match(kpi(html, "play"), /<span>840<\/span>/);
  assert.match(kpi(html, "play"), /条数少，只能看个大概/);
  assert.doesNotMatch(kpis(html), /class="up"|class="dn"|多 \d|少 \d/);
});

test("ACC-bi-03 点合计展开按天大图，再点收起，点另一个换图；aria-expanded 跟着变", async () => {
  const page = await render(ROWS, [], { posts: POSTS });
  assert.match(kpi(page.html, "play"), /aria-expanded="false"/);
  await page.click({ k: "play" });
  assert.match(kpi(page.html, "play"), /aria-expanded="true" aria-controls="d-chart"/);
  assert.match(kpi(page.html, "fans_delta"), /aria-expanded="false"/);
  assert.match(page.html, /id="d-chart"/);
  // 纵轴从 0 起、只留三条刻度线；实线 + 虚线 + 发了作品那天的圆点。
  const chart = page.html.slice(page.html.indexOf('id="d-chart"'));
  assert.equal((chart.match(/class="gl"/g) ?? []).length, 3);
  assert.match(chart, /<span class="yl" style="top:100%">0<\/span>/);
  assert.match(chart, /stroke-dasharray/);
  assert.ok((chart.match(/class="mk"/g) ?? []).length >= 4, "发了作品的那几天有圆点");
  assert.match(chart, /最近 28 天，每天新增[\s\S]*前 28 天[\s\S]*这天发了作品/);
  await page.click({ k: "interactions" });
  assert.match(kpi(page.html, "interactions"), /aria-expanded="true"/);
  assert.match(kpi(page.html, "play"), /aria-expanded="false"/);
  await page.click({ k: "interactions" });
  assert.doesNotMatch(page.html, /id="d-chart"/);
});

test("ACC-bi-03 没有快照的那天断开，不是 0", async () => {
  const cur = period([5, 6, null, 7, 8], 26);
  const page = await render(ROWS, [], { posts: POSTS, daily: () => dailyBody({ current: cur, previous: period([1, 2, 3, 4, 5], 15, 5) }) });
  await page.click({ k: "play" });
  const path = page.html.match(/<path d="([^"]+)" fill="none" stroke="var\(--ink\)"/)[1];
  assert.equal((path.match(/M/g) ?? []).length, 2, "缺的那天把线断成两段");
});

test("ACC-bi-03 选了平台：合计只算这个平台（按账号取再相加），名字后面不再写「合计」", async () => {
  const requests = [];
  const status = [
    { accountId: "a_tiktok", platform: "tiktok", state: "ok", lastCollectedAt: NOW },
    { accountId: "a_tiktok2", platform: "tiktok", state: "ok", lastCollectedAt: NOW },
    { accountId: "a_bilibili", platform: "bilibili", state: "ok", lastCollectedAt: NOW },
  ];
  const daily = (metric, account) => dailyBody({ cur: account === "a_tiktok" ? 100 : account === "a_tiktok2" ? 40 : 7000, prev: account === "a_tiktok" ? 60 : 30 });
  const tiktokMore = [post("t1", "tiktok", 6, { play: 5 }), post("t2", "tiktok", 7, { play: 5 }), post("t3", "tiktok", 8, { play: 5 })];
  const page = await render(ROWS, [], { posts: [...POSTS, ...tiktokMore], status, daily, requests });
  assert.match(kpi(page.html, "play"), /<span>7,000<\/span>/, "全部平台：不带账号取一次");
  await page.click({ pf: "tiktok" });
  const html = page.html;
  assert.match(kpi(html, "play"), /<span>140<\/span>/);
  assert.match(kpi(html, "play"), /多 50/);
  assert.doesNotMatch(kpis(html), /合计/);
  assert.ok(requests.some((r) => /metric=play/.test(r) && /account=a_tiktok2/.test(r)));
  assert.equal(requests.filter((r) => /account=a_bilibili/.test(r)).length, 0);
  assert.match(html, /data-pf="tiktok" aria-pressed="true"/);
  assert.match(html, /class="d-posts"/);
  assert.doesNotMatch(table(html), /平台 mid/, "表格跟着换成这个平台的");
  assert.match(table(html), /平台 good/);
});

test("ACC-bi-03 登录过期：看全部时写明合计里不含它；只看它时停更之后画斜纹", async () => {
  const lastDay = dayOf(NOW - 3 * DAY);
  const status = [{ accountId: "a_youtube", platform: "youtube", state: "expired", lastCollectedAt: NOW - 3 * DAY, backfill: null, pausedUntil: null }];
  const accounts = [{ accountId: "a_youtube", platform: "youtube", state: "expired", lastDay }];
  const cur = period(Array.from({ length: 28 }, (_, i) => (i < 25 ? 10 : null)), 250);
  const daily = () => dailyBody({ current: cur, accounts });
  const page = await render(ROWS, [], { posts: POSTS, status, daily });
  assert.match(page.html, /YouTube 登录过期，数据停在 [^<]+。合计里不含 YouTube 这之后的数字<\/span><a class="link" href="system\.html#tab=accounts&account=a_youtube">去登录/);
  await page.click({ k: "play" });
  assert.doesNotMatch(page.html, /class="gap"/, "看全部时不画斜纹");
  await page.click({ pf: "youtube" });
  assert.doesNotMatch(page.html, /合计里不含/);
  assert.match(page.html, /class="gap" style="left:[\d.]+%"/);
  assert.match(page.html, /停更之后没有数据/);
});

test("ACC-bi-04 作品表：列、默认按播放降序、当前列加粗并带横条", async () => {
  const { html } = await render(ROWS, [], { posts: POSTS });
  const t = table(html);
  const heads = [...t.matchAll(/<th[^>]*>(?:<button[^>]*>)?([^<]*?)(?: [↓↑])?(?:<\/button>)?<\/th>/g)].map((m) => m[1]);
  assert.deepEqual(heads, ["作品 · 6 条", "播放", "涨粉", "收藏/播放", "分享/播放", "2 秒退出率", "完播率", "24 小时倍数"]);
  assert.match(t, /<th class="n" aria-sort="descending"><button type="button" class="d-th" data-sort="play"[^>]*>播放 ↓/);
  assert.deepEqual(titles(t), ["平台 outside", "平台 good", "平台 a", "平台 mid", "平台 b", "平台 poor"]);
  assert.match(t, /<td class="n srt">1,234<i class="mb" style="width:64px"><\/i><\/td>[\s\S]*<td class="n srt">900<i class="mb" style="width:46\.\d+px"><\/i><\/td>/);
  assert.match(t, /4\.0 倍/);
  assert.match(t, /2\.0%/, "收藏/播放 是比率");
  assert.equal((html.match(/不是从 Hifabu 发的/g) ?? []).length, 1, "平台上直接发的那一条带标记");
});

test("ACC-bi-04 点表头按这一列降序，再点升序；平台不提供的格子写「—」，排序时排最后", async () => {
  const page = await render(ROWS, [], { posts: POSTS });
  await page.click({ sort: "fans_delta" });
  assert.deepEqual(titles(table(page.html)), ["平台 good", "平台 a", "平台 mid", "平台 poor", "平台 b", "平台 outside"], "没有涨粉的排最后，之间按发布时间");
  assert.match(page.html, /aria-sort="descending"><button type="button" class="d-th" data-sort="fans_delta"/);
  await page.click({ sort: "fans_delta" });
  assert.deepEqual(titles(table(page.html)), ["平台 poor", "平台 mid", "平台 a", "平台 good", "平台 b", "平台 outside"], "升序，没有数的仍在最后");
  assert.match(page.html, /aria-sort="ascending"><button type="button" class="d-th" data-sort="fans_delta"[^>]*>涨粉 ↑/);
  const b = table(page.html).split("</tr>").find((r) => r.includes("平台 b</b>"));
  assert.match(b, /<span class="na" title="这个平台不提供">—<\/span>/);
  await page.click({ sort: "x" });
  assert.deepEqual(titles(table(page.html)).slice(0, 2), ["平台 good", "平台 a"]);
});

test("ACC-bi-04 默认 30 条，下面有「再看 30 条」", async () => {
  const posts = Array.from({ length: 70 }, (_, i) => post(`p${i}`, "bilibili", 1 + (i % 20), { play: 1000 - i }));
  const page = await render([], [], { posts });
  assert.equal(titles(table(page.html)).length, 30);
  assert.match(page.html, /<button type="button" class="link" data-more>再看 30 条<\/button>/);
  await page.click({ more: "" });
  assert.equal(titles(table(page.html)).length, 60);
  assert.match(page.html, /再看 10 条/);
  await page.click({ more: "" });
  assert.equal(titles(table(page.html)).length, 70);
  assert.doesNotMatch(page.html, /data-more/);
});

test("ACC-bi-04 平台上直接发的作品：带标记，点开是抽屉，抽屉里有平台链接；只看从 Hifabu 发的会去掉它们", async () => {
  const page = await render(ROWS, [], { posts: POSTS });
  await page.click({ d: "90" });
  const t = table(page.html);
  // 点一行打开抽屉，平台链接和作品链接在抽屉里（ACC-bi-05）；表里只留标记。
  assert.match(t, /<button type="button" class="wcell" data-row="post_outside"[^>]*>[\s\S]*平台 outside[\s\S]*不是从 Hifabu 发的/);
  assert.doesNotMatch(t, /<a class="wcell"/);
  await page.click({ hf: "hf" });
  assert.doesNotMatch(table(page.html), /平台 outside/);
  assert.match(page.html, /data-hf="hf" aria-pressed="true"/);
});

test("ACC-bi-04、ACC-bi-05 封面优先用作品封面，其次用帖子封面，没有就用占位", async () => {
  const rows = [
    row("mine", "bilibili", 100, 1),
    row("other", "youtube", 100, 1),
    row("sibling", "tiktok", 100, 1, { workId: "w_other" }),
  ];
  const posts = [
    post("mine", "bilibili", 2, { play: 100 }, { publishId: "mine", coverUrl: "https://example.com/mine.jpg" }),
    post("other", "youtube", 2, { play: 100 }, { publishId: "other" }),
    post("sibling", "tiktok", 2, { play: 80 }, { publishId: "sibling", coverUrl: "https://example.com/period.jpg" }),
    post("outside", "youtube", 2, { play: 60 }, { coverUrl: "https://example.com/outside.jpg?a=1&b=2" }),
    post("none", "youtube", 2, { play: 50 }),
  ];
  const works = [{ id: "w_mine", coverVersionId: "v_mine", cover: "cover.jpg" }];
  const page = await render(rows, [], { posts, works });
  const imageOf = (html) => html.match(/<img [^>]*class="cv"[^>]*>/)?.[0] ?? "";
  const rowImage = (id) => imageOf(page.html.split("</tr>").find((r) => r.includes(`data-row="${id}"`)) ?? "");
  const local = /src="\/media\/v_mine\?cover=1"/;
  const outside = /src="https:\/\/example\.com\/outside\.jpg\?a=1&amp;b=2"/;
  const blank = /src="data:image\/svg\+xml,/;
  const imageAttrs = (image) => {
    assert.match(image, /referrerpolicy="no-referrer"/);
    assert.match(image, /loading="lazy"/);
  };
  assert.match(rowImage("post_mine"), local);
  assert.match(rowImage("post_outside"), outside);
  imageAttrs(rowImage("post_outside"));
  assert.match(rowImage("post_none"), blank);

  for (const [id, src] of [["post_outside", outside], ["post_none", blank], ["post_mine", local]]) {
    await page.click({ row: id });
    const image = imageOf(page.html.split('class="d-dh"')[1] ?? "");
    assert.match(image, src);
    imageAttrs(image);
    await page.click({ close: "" });
  }

  await page.click({ by: "period" });
  const periodImage = (title) => imageOf(table(page.html).split("</tr>").find((r) => r.includes(`<b>${title}</b>`)) ?? "");
  assert.match(periodImage("标题 mine"), local);
  assert.match(periodImage("标题 other"), /src="https:\/\/example\.com\/period\.jpg"/);
  imageAttrs(periodImage("标题 other"));
});

test("ACC-bi-04、ACC-bi-05 平台封面加载失败时替换成同尺寸的占位图", async () => {
  const page = await render([]);
  const image = { width: 96, height: 72, matches: (selector) => selector === "img[data-post-cover]" };
  page.coverError(image);
  assert.match(image.outerHTML ?? "", /src="data:image\/svg\+xml,[^"]+" width="96" height="72"/);
  assert.doesNotMatch(image.outerHTML, /data-post-cover/);
});

test("ACC-bi-04 按期：一期一行，每个平台一格 24 小时倍数，没发的写「没发」，表下说明没有期的条数", async () => {
  const rows = [
    row("g1", "tiktok", 400, 4, { workId: "w1", cutId: "c1", title: "一期" }),
    row("g2", "bilibili", 100, 1, { workId: "w1", cutId: "c1", title: "一期" }),
    row("g3", "tiktok", 30, 0.3, { workId: "w2", cutId: "c1", title: "二期" }),
  ];
  const posts = [
    post("g1", "tiktok", 2, { play: 900, fans_delta: 10 }, { publishId: "g1" }),
    post("g2", "bilibili", 2, { play: 300, fans_delta: 2 }, { publishId: "g2" }),
    post("g3", "tiktok", 3, { play: 50 }, { publishId: "g3" }),
    post("o1", "youtube", 4, { play: 7 }), post("o2", "youtube", 5, { play: 7 }),
  ];
  const page = await render(rows, [], { posts });
  await page.click({ by: "period" });
  const t = table(page.html);
  assert.match(t, /期 · 2 期<\/th><th class="n">播放合计<\/th><th class="n">涨粉合计<\/th>[\s\S]*TikTok[\s\S]*B站/);
  const first = t.split("<tr>").find((r) => r.includes("一期"));
  assert.match(first, /1,200<\/td><td class="n">12<\/td><td class="n"><span class="x up">4\.0 倍[\s\S]*1\.0 倍/);
  const second = t.split("<tr>").find((r) => r.includes("二期"));
  assert.match(second, /<td class="n">—<\/td>|class="na" title="这个平台不提供">—/, "没有涨粉数据写「—」");
  assert.match(second, /没发/);
  assert.match(page.html, /另有 2 条不是从 Hifabu 发的，没有「期」，在「按条」里看/);
  await page.click({ by: "post" });
  assert.match(page.html, /class="d-posts"/);
});

test("ACC-bi-04 按期：一期合计所有成片，同一平台多条显示最高倍数和条数，悬停列出各条成片和倍数", async () => {
  const cut = (id, cutId, platform, play, multiple, cutTitle) => row(id, platform, play, multiple, { workId: "w1", cutId, cutTitle, title: "一期" });
  const rows = [
    cut("v1", "cv", "tiktok", 100, 1.5, '中文竖屏 "A&B"'),
    cut("h1", "ch", "bilibili", 100, 2, "中文横屏"),
    cut("h2", "ch", "tiktok", 100, 3, "中文横屏"),
  ];
  const posts = [
    post("v1", "tiktok", 3, { play: 100, fans_delta: 1 }, { publishId: "v1" }),
    post("h1", "bilibili", 2, { play: 200, fans_delta: 2 }, { publishId: "h1" }),
    post("h2", "tiktok", 2, { play: 300, fans_delta: 3 }, { publishId: "h2" }),
  ];
  const page = await render(rows, [], { posts });
  await page.click({ by: "period" });
  const t = table(page.html);
  assert.match(t, /期 · 1 期</);
  assert.equal(t.split("<tr>").filter((r) => r.includes("一期")).length, 1, "只出一行");
  const line = t.split("<tr>").find((r) => r.includes("一期"));
  assert.match(line, /2 个成片 · /);
  assert.match(line, /href="\/work\?id=w_v1"|href="\/work\?id=w1"/);
  assert.doesNotMatch(line, /&amp;cut=|&cut=/);
  assert.match(line, />600<\/td><td class="n">6<\/td>/, "播放、涨粉是三条相加");
  const platformCells = line.match(/<td class="n" title="([^"]+)">(.*?)<\/td><td class="n">(.*?)<\/td>/s);
  assert.ok(platformCells, "多条的平台有悬停说明，单条的平台无悬停说明");
  const [, tip, multiple, single] = platformCells;
  assert.match(tip, /中文竖屏 &quot;A&amp;B&quot;：1\.5 倍/);
  assert.match(tip, /中文横屏：3\.0 倍/);
  assert.match(multiple, /<span class="x up">3\.0 倍<\/span> <span class="[^"]+">共 2 条<\/span>/);
  assert.doesNotMatch(multiple, /1\.5 倍/);
  assert.match(single, /2\.0 倍/);
  assert.doesNotMatch(single, /共/);
});

test("ACC-bi-08 首屏有够三天的小曲线时，只取默认显示的 30 条", async () => {
  const requests = [];
  await render([], [], {
    posts: Array.from({ length: 40 }, (_, i) => post(`p${i}`, "bilibili", 8, { play: 1000 - i })),
    detail: () => ({ series: [{ day: 0, play: 0 }, { day: 1, play: 10 }, { day: 2, play: 20 }] }),
    requests,
  });
  await new Promise(setImmediate);
  const asked = requests.filter((r) => r.startsWith("/api/stats/post?"));
  assert.equal(asked.length, 30, "默认只取前 30 条");
});

test("ACC-bi-06 一条都没有：这段时间还没有作品数据", async () => {
  const { html } = await render([], [], {});
  assert.match(html, /<div class="panel empty">这段时间还没有作品数据。<\/div>/);
  assert.doesNotMatch(html, /class="d-kpis"/);
});

test("ACC-bi-06 读按天的数据失败：说一句，带重试，别的部分照常显示", async () => {
  const page = await render(ROWS, [], { posts: POSTS, dailyFails: true });
  assert.match(page.html, /data-note="read"><span>没读到按天的数据。<\/span><button type="button" class="link" data-retry>重试<\/button>/);
  assert.match(kpi(page.html, "play"), /<span>—<\/span>[\s\S]*没读到数据/);
  assert.match(table(page.html), /平台 good/);
});

test("ACC-bi-06 平台不提供的指标：格子是「—」，放上去说这个平台不提供", async () => {
  const { html } = await render(ROWS, [], { posts: [post("yt", "youtube", 3, { play: 10 }), ...POSTS.slice(0, 4)] });
  const yt = table(html).split("</tr>").find((r) => r.includes("平台 yt"));
  assert.equal((yt.match(/title="这个平台不提供">—/g) ?? []).length, 5, "涨粉、两个比率、退出率、完播率");
  assert.match(yt, /title="发布后 24 小时内没有采到数字，算不出">—/);
});

test("ACC-bi-08 只看历史作品时没有 24 小时倍数列", async () => {
  const page = await render(ROWS, [], { posts: POSTS });
  await page.click({ sort: "x" });
  await page.click({ pf: "youtube" });
  assert.deepEqual(sortKeys(page.html), ["play"]);
  assert.match(page.html, /这段时间的作品都没有[^<]*24 小时倍数/);
});

test("ACC-data-08 回填、暂停、登录过期在顶部说清楚；没事就不显示", async () => {
  const at = Date.now() - 3 * DAY;
  const status = [
    { accountId: "a1", platform: "bilibili", state: "ok", backfill: { state: "running", posts: 120 }, pausedUntil: null },
    { accountId: "a2", platform: "xiaohongshu", state: "ok", backfill: null, pausedUntil: Date.now() + DAY, pauseReason: "出现了验证码" },
    { accountId: "a3", platform: "youtube", state: "expired", lastCollectedAt: at, backfill: { state: "queued", posts: 3 }, pausedUntil: null },
    { accountId: "a4", platform: "tiktok", state: "ok", backfill: { state: "done", posts: 9 }, pausedUntil: Number.MAX_SAFE_INTEGER, pauseReason: "账号被限制" },
  ];
  const { html } = await render([], [], { status, timers: [] });
  assert.match(html, /正在取 B站 过去 90 天的作品，已取 120 条/);
  assert.match(html, /小红书 暂停到 明天 \d\d:\d\d：出现了验证码。合计里不含 小红书 这之后的数字/);
  assert.match(html, /YouTube 登录过期，数据停在 [^<]+。合计里不含 YouTube 这之后的数字<\/span><a class="link" href="system\.html#tab=accounts&account=a3">去登录/);
  assert.match(html, /TikTok 暂停中，要手动恢复：账号被限制/);
  assert.equal((html.match(/data-note=/g) ?? []).length, 4);
  assert.doesNotMatch((await render(ROWS, [], { posts: POSTS })).html, /data-note=/);
});

test("ACC-data-08 回填取完后页面自己重读，提示消失", async () => {
  const timers = [];
  const status = [{ accountId: "a1", platform: "bilibili", state: "ok", backfill: { state: "running", posts: 1 }, pausedUntil: null }];
  const page = await render([], [], { status, timers });
  assert.match(page.html, /正在取 B站/);
  assert.equal(timers.length, 1);
  status[0].backfill = { state: "done", posts: 2 };
  await timers.shift()();
  assert.doesNotMatch(page.html, /正在取/);
  assert.equal(timers.length, 0, "取完就不再轮询");
});

test("ACC-data-08 数据升级没完成时只加原有那一句，经 Hifabu 发的照常列出", async () => {
  const { html } = await render(ROWS, [], { migrationWarning: "数据升级没完成，已记录" });
  assert.match(html, /<p class="sub" role="status">数据升级没完成，已记录<\/p>/);
  assert.match(table(html), /标题 good/);
});

test("ACC-bi-03 页面里没有旧的点图和「值得说的」，也没有「不同平台播放不相加」", async () => {
  const { html } = await render(ROWS, [], { posts: POSTS });
  assert.doesNotMatch(html, /值得说的|class="strip"|不同平台的播放数不相加|最好的一条|最差的一条/);
  assert.doesNotMatch(readWeb("data.html"), /vk stats|hifabu stats/, "界面上不出现命令行");
});

// ---------------------------------------------------------------------------------------------
// ACC-bi-05 单条作品抽屉
// ---------------------------------------------------------------------------------------------

// stats.post 的返回：键的有无就是数据的有无（没有的指标不带这个键）。
function detailOf(id, extra = {}) {
  return {
    id: `post_${id}`, accountId: "a_tiktok", platform: "tiktok", externalId: id, url: `https://example.com/v/${id}`, title: `平台 ${id}`,
    publishedAt: Date.now() - 3 * DAY, publishId: id, fromHifabu: true,
    metrics: { play: 900, fans_delta: 12, like: 40, exit_2s_rate: 0.31, finish_rate: 0.22, avg_view_seconds: 8.5, ctr: 0.05 },
    ratios: { fav_rate: 0.02, share_rate: 0.01, fans_per_kplay: 13.33 },
    ranks: { play: { rank: 1, of: 12 }, fans_delta: { rank: 2, of: 12 }, fav_rate: { rank: 1, of: 12 }, exit_2s_rate: { rank: 5, of: 12 } },
    series: [{ day: 0, play: 100 }, { day: 1, play: 500 }, { day: 2, play: 900 }],
    multiple: 4,
    ...extra,
  };
}
const usual = [{ day: 0, p25: 50, p75: 150, n: 6 }, { day: 1, p25: 120, p75: 400, n: 6 }, { day: 2, p25: 200, p75: 600, n: 6 }];
const FULL = (id) => detailOf(id, {
  usualRange: usual,
  retention: { s1: 0.9, s2: 0.7, s3: 0.55, s5: 0.4, s10: 0.2 },
  sources: [{ source: "首页推荐", impressions: 5000 }, { source: "搜索", impressions: 3000 }, { source: "关注页", impressions: 2000 }],
  samePeriod: [{ id: "post_b", platform: "bilibili", title: "平台 b", url: "https://example.com/v/b", multiple: 0.9, ratios: { fav_rate: 0.01 } }],
  comments: [{ text: "这条讲得很清楚", likes: 7, at: Date.now() - DAY }, { text: "第二条评论", likes: 1, at: Date.now() - 2 * DAY }],
});
const FULLD = (id) => FULL(id.replace("post_", ""));
const drawerOf = (html) => html.slice(html.indexOf('<aside class="d-drawer'));
const asked = (requests) => requests.filter((r) => r.startsWith("/api/stats/post?id="));

test("ACC-bi-05 点一行：这一条从右边滑出，地址里带上它的 id，焦点进「关上」", async () => {
  const page = await render(ROWS, [], { posts: POSTS, detail: FULLD });
  assert.doesNotMatch(page.html, /d-drawer/, "没点之前没有抽屉");
  await page.click({ row: "post_good" });
  assert.match(page.html, /<aside class="d-drawer(?: in)?" role="dialog" aria-labelledby="d-title">/);
  assert.match(drawerOf(page.html), /<h2 id="d-title">平台 good<\/h2>/);
  assert.equal(page.urls.at(-1), "/data#post=post_good");
  assert.ok(asked(page.requests).includes("/api/stats/post?id=post_good"));
  assert.equal(page.focused.at(-1), "close");
  assert.match(page.html, /data-row="post_good"[^>]*aria-expanded="true"/);
  // 点行里别的格子（不是标题按钮）也一样。
  const other = await render(ROWS, [], { posts: POSTS, detail: FULLD });
  await other.click({ tr: "post_mid" });
  assert.match(drawerOf(other.html), /平台 mid/);
});

test("ACC-bi-05 抽屉里的顺序：结论 → 九个指标 → 播放曲线 → 留存 → 来源 → 同一期 → 评论 → 页底", async () => {
  const page = await render(ROWS, [], { posts: POSTS, detail: FULLD });
  await page.click({ row: "post_good" });
  const d = drawerOf(page.html);
  const marks = ['class="d-say"', 'class="d-facts"', "发布后播放怎么涨", "观众看到第几秒", "观众从哪来", "同一期在各平台", "评论在说什么", 'class="cmd"'].map((m) => d.indexOf(m));
  assert.ok(marks.every((n, i) => n >= 0 && (i === 0 || n > marks[i - 1])), `顺序不对：${marks}`);
  const facts = d.slice(d.indexOf('class="d-facts"'), d.indexOf("发布后播放怎么涨"));
  assert.deepEqual([...facts.matchAll(/<div class="k">([^<]+)<\/div>/g)].map((m) => m[1]),
    ["播放", "涨粉", "涨粉/千次播放", "收藏/播放", "分享/播放", "封面点击率", "2 秒退出率", "完播率", "平均观看时长"]);
  assert.match(facts, /<div class="k">涨粉<\/div><div class="v">12<\/div><div class="r">第 2 \/ 12<\/div>/);
  assert.match(facts, /<div class="k">2 秒退出率<\/div><div class="v">31\.0%<\/div><div class="r">第 5 \/ 12<\/div>/);
  assert.match(facts, /<div class="k">平均观看时长<\/div><div class="v">8\.5 秒<\/div>/);
  // 平台没给的指标：写「平台不提供」，不补 0。
  assert.match(facts, /<div class="k">分享\/播放<\/div><div class="v">1\.0%/);
  const bare = await render(ROWS, [], { posts: POSTS, detail: (id) => detailOf(id.replace("post_", ""), { metrics: { play: 900 }, ratios: {}, ranks: {} }) });
  await bare.click({ row: "post_good" });
  assert.match(drawerOf(bare.html), /<div class="k">完播率<\/div><div class="v"><span class="na">—<\/span><\/div><div class="r">平台不提供<\/div>/);
});

test("ACC-bi-05 结论句由规则拼出，只说数据里有的", async () => {
  const page = await render(ROWS, [], { posts: POSTS, detail: FULLD });
  await page.click({ row: "post_good" });
  assert.match(drawerOf(page.html), /<p class="d-say">发布 3 天，播放 900，24 小时是这个账号平时的 <b class="up">4\.0 倍<\/b>，涨粉在 TikTok 最近 90 天的 12 条里排第 2，收藏\/播放排第 1。<\/p>/);
  // 没有倍数、没有名次：这两样不出现。
  const lean = await render(ROWS, [], { posts: POSTS, detail: (id) => detailOf(id.replace("post_", ""), { multiple: undefined, ranks: {}, fromHifabu: false, publishId: null }) });
  await lean.click({ row: "post_outside" });
  const say = drawerOf(lean.html).match(/<p class="d-say">[^<]*(?:<b[^>]*>[^<]*<\/b>[^<]*)*<\/p>/)[0];
  assert.match(say, /发布 3 天，播放 900。/);
  assert.doesNotMatch(say, /倍|排第/);
  // 倍数 ≤ 0.5 用红。
  const poor = await render(ROWS, [], { posts: POSTS, detail: (id) => detailOf(id.replace("post_", ""), { multiple: 0.3 }) });
  await poor.click({ row: "post_good" });
  assert.match(drawerOf(poor.html), /<b class="dn">0\.3 倍<\/b>/);
});

test("ACC-bi-05 播放曲线：倍数 ≥ 2 是绿的；有「平时的范围」才画灰带，没有就在图例里说", async () => {
  const page = await render(ROWS, [], { posts: POSTS, detail: FULLD });
  await page.click({ row: "post_good" });
  const growth = drawerOf(page.html).split("发布后播放怎么涨")[1].split("观众看到第几秒")[0];
  assert.match(growth, /<path class="bandp" d="M[^"]+Z"\/>/);
  assert.match(growth, /stroke="var\(--good\)"/);
  assert.match(growth, /这个账号平时的范围/);
  assert.match(growth, /第 0 天[\s\S]*第 2 天/, "横轴是发布后第几天");
  const plain = await render(ROWS, [], { posts: POSTS, detail: (id) => detailOf(id.replace("post_", ""), { multiple: 1.2 }) });
  await plain.click({ row: "post_good" });
  const g2 = drawerOf(plain.html).split("发布后播放怎么涨")[1];
  assert.doesNotMatch(g2, /bandp/);
  assert.match(g2, /作品不到 5 条，画不出平时的范围/);
  assert.match(g2, /stroke="var\(--ink\)"/);
  assert.doesNotMatch(g2, /stroke="var\(--good\)"/);
});

test("ACC-bi-05 留存、来源、同一期、评论：没有数据的整块不出现，页底一句话说平台没给什么", async () => {
  const page = await render(ROWS, [], { posts: POSTS, detail: (id) => detailOf(id.replace("post_", ""), { metrics: { play: 900, fans_delta: 12 }, ratios: { fav_rate: 0.02 } }) });
  await page.click({ row: "post_good" });
  const d = drawerOf(page.html);
  assert.doesNotMatch(d, /观众看到第几秒|观众从哪来|同一期在各平台|评论在说什么/);
  assert.match(d, /<div class="cmd">TikTok 没给这一条：[^<]*逐秒留存、观众来源。<\/div>/);
  assert.match(d, /分享\/播放[^<]*[\s\S]*TikTok 没给这一条：[^<]*分享\/播放/);
});

test("ACC-bi-05 来源是一根分段横条加列表，不用饼图；评论只有文字、点赞数、时间", async () => {
  const page = await render(ROWS, [], { posts: POSTS, detail: FULLD });
  await page.click({ row: "post_good" });
  const d = drawerOf(page.html);
  const src = d.split("观众从哪来")[1].split("同一期在各平台")[0];
  assert.match(src, /class="d-src"/);
  assert.equal((src.match(/<i style="flex:/g) ?? []).length, 3);
  assert.match(src, /首页推荐<\/span><b>50%<\/b>[\s\S]*搜索<\/span><b>30%<\/b>[\s\S]*关注页<\/span><b>20%<\/b>/);
  assert.doesNotMatch(src, /conic-gradient|<circle|arc|pie/i);
  const cmt = d.split("评论在说什么")[1];
  assert.match(cmt, /<li>这条讲得很清楚<span class="m">赞 7 · \d\d\d\d-\d\d-\d\d<\/span><\/li>/);
  assert.doesNotMatch(cmt, /作者|用户|author|user/i);
  // 留存：画曲线，横轴是秒。
  assert.match(d.split("观众看到第几秒")[1].split("观众从哪来")[0], /1 秒[\s\S]*10 秒/);
});

test("ACC-bi-05 同一期在各平台：这一条在前，点别的平台换到那一条", async () => {
  const page = await render(ROWS, [], { posts: POSTS, detail: FULLD });
  await page.click({ row: "post_good" });
  const sib = drawerOf(page.html).split("同一期在各平台")[1].split("评论在说什么")[0];
  assert.match(sib, /<tr class="me">[\s\S]*（这一条）[\s\S]*4\.0 倍[\s\S]*<tr>[\s\S]*data-sib="post_b"[\s\S]*0\.9 倍/);
  assert.doesNotMatch(sib, /播放数|class="n">900/, "不并排播放数");
  await page.click({ sib: "post_b" });
  assert.equal(page.urls.at(-1), "/data#post=post_b");
  assert.ok(asked(page.requests).includes("/api/stats/post?id=post_b"));
});

test("ACC-bi-05 「去平台看原帖」新窗口打开；从 Hifabu 发的另有「打开这个作品」", async () => {
  const page = await render(ROWS, [], { posts: POSTS, detail: (id) => detailOf(id.replace("post_", ""), id === "post_outside" ? { fromHifabu: false, publishId: null, multiple: undefined } : {}) });
  await page.click({ row: "post_good" });
  const act = drawerOf(page.html).match(/<div class="d-act">[\s\S]*?<\/div>/)[0];
  assert.match(act, /<a class="link" href="https:\/\/example\.com\/v\/good" target="_blank" rel="noopener noreferrer">去平台看原帖<\/a>/);
  assert.match(act, /<a class="link" href="\/work\?id=w_good&amp;cut=c_good">打开这个作品<\/a>/);
  const out = await render(ROWS, [], { posts: POSTS, detail: (id) => detailOf(id.replace("post_", ""), id === "post_outside" ? { fromHifabu: false, publishId: null, multiple: undefined } : {}) });
  await out.click({ row: "post_outside" });
  const d = drawerOf(out.html);
  assert.match(d, /去平台看原帖/);
  assert.doesNotMatch(d.match(/<div class="d-act">[\s\S]*?<\/div>/)[0], /打开这个作品/);
});

test("ACC-bi-05 刷新后还在：地址里有 #post=<id> 就直接打开这一条；改地址也跟着变", async () => {
  const page = await render(ROWS, [], { posts: POSTS, detail: FULLD, hash: "#post=post_good" });
  await new Promise((r) => setTimeout(r, 10));
  assert.match(drawerOf(page.html), /<h2 id="d-title">平台 good<\/h2>[\s\S]*发布后播放怎么涨/);
  assert.ok(asked(page.requests).includes("/api/stats/post?id=post_good"));
  page.loc.hash = "#post=post_mid";
  await page.fire("hashchange");
  assert.match(drawerOf(page.html), /<h2 id="d-title">平台 mid<\/h2>/);
  page.loc.hash = "";
  await page.fire("hashchange");
  assert.doesNotMatch(page.html, /d-drawer/);
});

test("ACC-bi-05 关上：按钮和 Esc 都能关，地址去掉 id，焦点回到那一行", async () => {
  const byButton = await render(ROWS, [], { posts: POSTS, detail: FULLD });
  await byButton.click({ row: "post_good" });
  await byButton.click({ close: "" });
  assert.doesNotMatch(byButton.html, /d-drawer/);
  assert.equal(byButton.urls.at(-1), "/data");
  assert.equal(byButton.focused.at(-1), "row:post_good");
  const byEsc = await render(ROWS, [], { posts: POSTS, detail: FULLD });
  await byEsc.press("Escape");
  assert.match(byEsc.html, /tblwrap/, "没开抽屉时 Esc 什么也不做");
  await byEsc.click({ row: "post_mid" });
  await byEsc.press("a");
  assert.match(byEsc.html, /d-drawer/, "别的键不关");
  await byEsc.press("Escape");
  assert.doesNotMatch(byEsc.html, /d-drawer/);
  assert.equal(byEsc.focused.at(-1), "row:post_mid");
});

test("ACC-bi-05 抽屉盖在页面上，不另起一页：只有一个抽屉，窄屏占满", async () => {
  const html = readWeb("data.html");
  assert.match(html, /\.d-drawer\{position:fixed;top:0;right:0;bottom:0;[^}]*width:min\(600px,100vw\)/);
  assert.match(html, /@media \(max-width:860px\)\{[\s\S]*\.d-drawer\{width:100vw/);
  assert.match(html, /prefers-reduced-motion:reduce\)\{\.d-drawer\.in\{animation:none\}/);
  const page = await render(ROWS, [], { posts: POSTS, detail: FULLD });
  await page.click({ row: "post_good" });
  await page.click({ sib: "post_b" });
  assert.equal((page.html.match(/<aside class="d-drawer/g) ?? []).length, 1);
});

// ---------------------------------------------------------------------------------------------
// ACC-bi-06 不顺的时候：设计 §5 的每一行各有一条
// ---------------------------------------------------------------------------------------------

test("ACC-bi-06 ① 刚装好，还在取过去 90 天：顶部一句话，已取到的先显示", async () => {
  const status = [{ accountId: "a1", platform: "bilibili", state: "ok", backfill: { state: "running", posts: 120 }, pausedUntil: null }];
  const { html } = await render(ROWS, [], { posts: POSTS, status, timers: [] });
  assert.match(html, /<div class="note" role="status" data-note="backfill"><span>正在取 B站 过去 90 天的作品，已取 120 条<\/span><\/div>/);
  assert.match(table(html), /平台 good/, "已取到的先显示");
  assert.match(kpis(html), /data-k="play"/);
});

test("ACC-bi-06 ② 作品少（少于 5 条）：数字照给，写「条数少，只能看个大概」，不给涨跌结论", async () => {
  const { html } = await render(ROWS.slice(0, 3), [], { posts: POSTS.slice(0, 3), daily: () => dailyBody({ cur: 840, prev: 500 }) });
  assert.equal((kpis(html).match(/条数少，只能看个大概/g) ?? []).length, 3, "三个合计都这么写");
  assert.match(kpi(html, "play"), /<span>840<\/span>/);
  assert.doesNotMatch(kpis(html), /class="up"|class="dn"/);
});

test("ACC-bi-06 ③ 登录过期：写停在哪天，带「去登录」；只看这个平台时停更之后画斜纹、不连线", async () => {
  const stopped = Date.now() - 3 * DAY;
  const status = [{ accountId: "a_tiktok", platform: "tiktok", state: "expired", lastCollectedAt: stopped, backfill: null, pausedUntil: null }];
  const page = await render(ROWS, [], { posts: POSTS, status, daily: (metric, account) => dailyBody({ current: period([5, 6, 7, null, null, null], 18), previous: period([1, 1, 1, 1, 1, 1], 6, 6), accounts: account ? [{ accountId: account, lastDay: dayOf(stopped) }] : [] }) });
  assert.match(page.html, /data-note="expired"><span>TikTok 登录过期，数据停在 [^<]+。合计里不含 TikTok 这之后的数字<\/span><a class="link" href="system\.html#tab=accounts&account=a_tiktok">去登录<\/a>/);
  await page.click({ pf: "tiktok" });
  await page.click({ k: "play" });
  assert.match(page.html, /class="gap"[^>]*title="登录过期或暂停/);
  assert.match(page.html, /<i class="hatch"><\/i>停更之后没有数据/);
  assert.doesNotMatch(page.html, /合计里不含/, "只看这个平台时不再写合计里不含");
  const path = page.html.match(/<path d="([^"]+)" fill="none" stroke="var\(--ink\)"/)[1];
  assert.equal((path.match(/M/g) ?? []).length, 1, "停更之后不连线");
});

test("ACC-bi-06 ④ 账号被暂停：写暂停到什么时候和原因；要手动恢复的带「查看账号」", async () => {
  const status = [
    { accountId: "a_tiktok", platform: "tiktok", state: "ok", backfill: null, pausedUntil: Date.now() + DAY, pauseReason: "出现了验证码" },
    { accountId: "a_bili", platform: "bilibili", state: "ok", backfill: null, pausedUntil: Number.MAX_SAFE_INTEGER, pauseReason: "账号被限制" },
  ];
  const { html } = await render(ROWS, [], { posts: POSTS, status, timers: [] });
  assert.match(html, /data-note="paused"><span>TikTok 暂停到 明天 \d\d:\d\d：出现了验证码。合计里不含 TikTok 这之后的数字<\/span><\/div>/);
  assert.match(html, /data-note="paused"><span>B站 暂停中，要手动恢复：账号被限制。合计里不含 B站 这之后的数字<\/span><a class="link" href="system\.html#tab=accounts&account=a_bili">查看账号<\/a>/);
});

test("ACC-bi-06 ⑤ 平台不提供某个指标：表里写「—」，抽屉里这一格写「平台不提供」", async () => {
  const page = await render([], [], { posts: [post("yt", "youtube", 3, { play: 10 }), ...POSTS.slice(0, 4)], detail: (id) => detailOf("yt", { platform: "youtube", metrics: { play: 10 }, ratios: {}, ranks: {}, multiple: undefined, publishId: null, fromHifabu: false }) });
  assert.match(table(page.html).split("</tr>").find((r) => r.includes("平台 yt")), /title="这个平台不提供">—/);
  await page.click({ row: "post_yt" });
  const facts = drawerOf(page.html).split('class="d-facts"')[1].split("发布后播放怎么涨")[0];
  assert.equal((facts.match(/<div class="r">平台不提供<\/div>/g) ?? []).length, 7, "没有退出率就不画这两格");
});

test("ACC-bi-06 ⑥ 作品没有留存和来源（不是头部，或平台不给）：那两块不出现，不留空框", async () => {
  const page = await render(ROWS, [], { posts: POSTS, detail: (id) => detailOf(id.replace("post_", "")) });
  await page.click({ row: "post_good" });
  const d = drawerOf(page.html);
  assert.doesNotMatch(d, /观众看到第几秒|观众从哪来|d-src|class="empty"/);
  assert.match(d, /没给这一条：[^<]*逐秒留存、观众来源/);
});

test("ACC-bi-06 ⑦ 不是从 Hifabu 发的：有全部指标和曲线；没有倍数、没有「期」，标一句，并能去平台看原帖", async () => {
  const detail = (id) => detailOf("outside", { platform: "youtube", fromHifabu: false, publishId: null, multiple: undefined, url: "https://example.com/v/outside" });
  const page = await render(ROWS, [], { posts: POSTS, detail });
  await page.click({ row: "post_outside" });
  const d = drawerOf(page.html);
  assert.match(d, /<span class="d-tag">不是从 Hifabu 发的<\/span>/);
  assert.match(d, /不是从 Hifabu 发的，没有 24 小时倍数，也没有「期」。/);
  assert.match(d, /class="d-facts"[\s\S]*发布后播放怎么涨[\s\S]*<path d="/);
  assert.doesNotMatch(d, /24 小时是这个账号平时的|同一期在各平台|打开这个作品/);
  assert.match(d, /去平台看原帖/);
});

test("ACC-bi-06 ⑧ 一条都没有：这段时间还没有作品数据，没有可点的行", async () => {
  const { html } = await render([], [], {});
  assert.match(html, /<div class="panel empty">这段时间还没有作品数据。<\/div>/);
  assert.doesNotMatch(html, /data-row=|d-drawer/);
});

test("ACC-bi-06 ⑨ 读数据失败：合计那边说一句带「重试」；抽屉读失败也一样，行上已有的信息照常显示", async () => {
  const daily = await render(ROWS, [], { posts: POSTS, dailyFails: true });
  assert.match(daily.html, /data-note="read"><span>没读到按天的数据。<\/span><button type="button" class="link" data-retry>重试<\/button>/);
  const page = await render(ROWS, [], { posts: POSTS, detailFails: true });
  await page.click({ row: "post_good" });
  const d = drawerOf(page.html);
  assert.match(d, /data-note="detail"><span>没读到这一条的数据。<\/span><button type="button" class="link" data-dretry>重试<\/button>/);
  assert.match(d, /<h2 id="d-title">平台 good<\/h2>/);
  assert.match(d, /去平台看原帖/);
  assert.match(d, /发布 3 天，播放 900/, "表里已有的数字照常说");
  assert.doesNotMatch(d, /d-facts/);
});

test("ACC-bi-06 ⑩ 抽屉重试：读到了就换成这一条的内容", async () => {
  let fail = true;
  const page = await render(ROWS, [], { posts: POSTS, detail: (id) => (fail ? null : FULL(id.replace("post_", ""))), detailFails: false });
  // 先让第一次读失败：detail 返回 null 时页面按 {} 处理成没有内容，这里用 detailFails 的真实失败路径。
  const failing = await render(ROWS, [], { posts: POSTS, detailFails: true });
  await failing.click({ row: "post_good" });
  assert.match(drawerOf(failing.html), /data-dretry/);
  fail = false;
  await page.click({ row: "post_good" });
  assert.match(drawerOf(page.html), /class="d-facts"/);
});

test("ACC-bi-06 ⑪ 只有发布记录、还没有平台作品的行：能点开，不去请求，说明为什么只有这些", async () => {
  const page = await render(ROWS, [], { posts: [], detail: FULLD });
  await page.click({ row: "publish_good" });
  const d = drawerOf(page.html);
  assert.match(d, /这条发布还没有对应的平台作品记录/);
  assert.match(d, /打开这个作品/);
  assert.equal(asked(page.requests).filter((r) => r.includes("publish_")).length, 0);
});

test("ACC-bi-06 ⑫ 地址里的 id 找不到：说没找到这条作品，不是空白", async () => {
  const page = await render(ROWS, [], { posts: POSTS, hash: "#post=publish_nothere" });
  assert.match(drawerOf(page.html), /没找到这条作品。/);
  await page.click({ close: "" });
  assert.doesNotMatch(page.html, /d-drawer/);
});

test("#916：手机上作品表不画小曲线、首列收窄；图例的圆点是空心圈", () => {
  for (const html of [readWeb("data.html"), readFileSync(new URL("../../../docs/design/data.html", import.meta.url), "utf8")]) {
    const mobile = html.slice(html.indexOf("@media (max-width:860px)"));
    assert.match(mobile, /\.d-tbl \.wcell\{min-width:150px\}/);
    assert.match(mobile, /\.d-posts th\.n:not\(\[aria-sort\]\),\.d-posts td\.n:not\(\.srt\)\{display:none\}/);
    assert.match(html, /<th class="n sp">发布后 14 天<\/th>/);
    assert.match(html, /\.d-lg i\.dot\{[^}]*box-sizing:border-box[^}]*background:var\(--paper\)\}/);
  }
});

const sortKeys = (html) => [...table(html).matchAll(/data-sort="([^"]+)"/g)].map(([, key]) => key);

test("ACC-bi-08 列看整个筛选范围，零也算有数，隐藏当前排序后回到播放降序", async () => {
  const page = await render([], [], { posts: [
    post("recent", "bilibili", 3, { play: 7, exit_2s_rate: 0 }),
    post("older", "xiaohongshu", 12, { play: 900, exit_3s_rate: 0.31, finish_rate: 0.12 }),
  ] });
  assert.deepEqual(sortKeys(page.html), ["play", "exit_2s_rate", "exit_3s_rate", "finish_rate"]);
  assert.match(table(page.html), /<td class="n">0\.0%<\/td>/);
  await page.click({ sort: "exit_3s_rate" });
  await page.click({ d: "7" });
  assert.deepEqual(sortKeys(page.html), ["play", "exit_2s_rate"]);
  assert.match(page.html, /aria-sort="descending"><button[^>]*data-sort="play"/);
  assert.match(page.html, /这段时间的作品都没有[^<]*3 秒退出率、完播率[^<]*B站 的作品列表/);
  await page.click({ d: "28" });
  await page.click({ sort: "exit_2s_rate" });
  await page.click({ pf: "xiaohongshu" });
  assert.deepEqual(sortKeys(page.html), ["play", "exit_3s_rate", "finish_rate"]);
  assert.match(page.html, /aria-sort="descending"><button[^>]*data-sort="play"/);
});

test("ACC-bi-08 候选指标依序取七列，翻页前也计入后面的作品", async () => {
  const rows = [row("rich", "bilibili", 90, 1)];
  const posts = Array.from({ length: 30 }, (_, i) => post(`p${i}`, "bilibili", 3, { play: 1000 - i }));
  posts.push(post("rich", "bilibili", 3, {
    play: 1, fans_delta: 0, ctr: 0.05, avg_view_seconds: 9, exit_2s_rate: 0.2, exit_3s_rate: 0.4, finish_rate: 0.3,
  }, { publishId: "rich", ratios: { fav_rate: 0.05, share_rate: 0.01 } }));
  const page = await render(rows, [], { posts });
  assert.deepEqual(sortKeys(page.html), ["play", "fans_delta", "fav_rate", "share_rate", "ctr", "avg_view_seconds", "exit_2s_rate"]);
  assert.match(page.html, /这次省略了 3 秒退出率、完播率、24 小时倍数/);
  assert.doesNotMatch(page.html, /这段时间的作品都没有|data-row="post_rich"/);
  await page.click({ more: "" });
  assert.match(table(page.html), /5\.0%<\/td><td class="n">9\.0 秒<\/td><td class="n">20\.0%/);
});

test("ACC-bi-08 曲线看发布后 14 天的有效日点，只有后页够三天也画列", async () => {
  const posts = Array.from({ length: 31 }, (_, i) => post(`p${i}`, i === 30 ? "bilibili" : "youtube", 20, { play: 1000 - i }));
  const page = await render([], [], { posts, detail: (id) => ({
    series: [{ day: 1, play: 0 }, { day: 2, play: 10 }, { day: 3, play: id === "post_p30" ? 20 : null }, { day: 14, play: 30 }],
  }) });
  await new Promise(setImmediate);
  assert.match(page.html, /<th class="n sp">发布后 14 天<\/th>/);
  assert.match(page.html, /data-spark="post_p0"><\/td>/);
  await page.click({ more: "" });
  assert.match(page.html, /data-spark="post_p30"><svg[^>]*aria-label="发布后 14 天的播放"/);
  await page.click({ pf: "youtube" });
  assert.doesNotMatch(page.html, /发布后 14 天|data-spark/);
});

test("ACC-bi-09 账号没有作品也能筛选，未接采集的提示随平台变化", async () => {
  const status = [
    { accountId: "dy", platform: "douyin", backfill: { state: "pending" } },
    { accountId: "sph", platform: "shipinhao", backfill: null },
    { accountId: "bili", platform: "bilibili", backfill: { state: "pending" } },
    { accountId: "tt", platform: "tiktok", backfill: { state: "pending" } },
  ];
  const page = await render([], [], { status });
  assert.match(page.html, /data-pf="douyin"[^>]*>抖音<\/button><button[^>]*data-pf="shipinhao"[^>]*>视频号/);
  assert.match(page.html, /视频号还没有接上数据采集，接上后自动出现。/);
  await page.click({ pf: "shipinhao" });
  assert.match(page.html, /这段时间还没有作品数据。<\/div><div class="cmd">视频号还没有接上数据采集/);
  await page.click({ pf: "tiktok" });
  assert.doesNotMatch(page.html, /没有接上数据采集/);
});

test("ACC-douyin-data-02 数据页显示后台给的采集额度原因，随平台筛选", async () => {
  const blocked = "今天已经打开过一次作品列表，明天再取";
  const status = [
    { accountId: "dy", platform: "douyin", budget: { blocked } },
    { accountId: "tt", platform: "tiktok", budget: { blocked: null } },
  ];
  const page = await render([], [], { status });
  const note = `data-note="budget"><span>抖音 ${blocked}</span>`;
  assert.ok(page.html.includes(note));
  await page.click({ pf: "douyin" });
  assert.ok(page.html.includes(note));
  await page.click({ pf: "tiktok" });
  assert.doesNotMatch(page.html, /data-note="budget"/);
});

test("ACC-douyin-data-03 抖音进筛选、合计和作品表，不再说没接上；没给的列不画", async () => {
  const posts = [post("d1", "douyin", 3, { play: 1200, like: 12, comment: 3, share: 2, fav: 5 }, { ratios: { fav_rate: 0.01, share_rate: 0.002 } })];
  // 离线服务拿不到回填状态，也不能说抖音没接上。
  const page = await render([], [], { posts, status: [{ accountId: "dy", platform: "douyin", backfill: null }] });
  assert.match(page.html, /data-pf="douyin"[^>]*>抖音/);
  assert.match(table(page.html), /data-row="post_d1"/);
  assert.deepEqual(sortKeys(page.html), ["play", "fav_rate", "share_rate"]);
  assert.match(page.html, /这段时间的作品都没有 [^<]*涨粉[^<]*完播率[^<]*：抖音 的作品列表里没有这些数字/);
  assert.doesNotMatch(page.html, /没有接上数据采集/);
  await page.click({ pf: "douyin" });
  assert.match(table(page.html), /data-row="post_d1"/);
});

test("ACC-bi-08 抽屉单独显示 3 秒退出率或并排列出两项，3 秒越低名次越靠前", async () => {
  const posts = [
    post("a1", "tiktok", 3, { play: 40, exit_3s_rate: 0.3 }),
    post("a2", "tiktok", 4, { play: 30, exit_3s_rate: 0.2 }),
    post("a3", "tiktok", 5, { play: 20, exit_3s_rate: 0.3 }),
    post("b1", "bilibili", 3, { play: 40, exit_3s_rate: 0.1 }),
  ];
  const detail = (id) => detailOf(id.slice(5), { metrics: id === "post_a1"
    ? { play: 40, exit_3s_rate: 0.3 }
    : { play: 30, exit_2s_rate: 0.1, exit_3s_rate: 0.2 } });
  const page = await render([], [], { posts, detail });
  await page.click({ row: "post_a1" });
  assert.doesNotMatch(drawerOf(page.html), /2 秒退出率/);
  assert.match(drawerOf(page.html), /3 秒退出率<\/div><div class="v">30\.0%<\/div><div class="r">第 2 \/ 3/);
  await page.click({ row: "post_a2" });
  assert.match(drawerOf(page.html), /2 秒退出率<\/div><div class="v">10\.0%[\s\S]*3 秒退出率<\/div><div class="v">20\.0%<\/div><div class="r">第 1 \/ 3/);
});
