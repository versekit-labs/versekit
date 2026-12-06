// 数据页（ACC-bi-03 合计行和按天大图、ACC-bi-04 作品表、ACC-bi-06 不顺的时候、ACC-data-08 账号状况）。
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

async function render(rows, accounts = [], { posts = [], status = [], timers = null, migrationWarning, daily = null, dailyFails = false, requests = [] } = {}) {
  let click;
  const main = { innerHTML: "", addEventListener: (type, fn) => { if (type === "click") click = fn; }, querySelectorAll: () => [], querySelector: () => null };
  const other = () => ({ innerHTML: "", textContent: "", hidden: false, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null });
  const sandbox = vm.createContext({
    window: { addEventListener() {} },
    document: { readyState: "loading", title: "", getElementById: (id) => (id === "main" ? main : other()), addEventListener() {}, querySelectorAll: () => [], querySelector: () => null, documentElement: {} },
    location: { pathname: "/data", search: "", hash: "", replace() {} },
    history: { replaceState() {} },
    URL, URLSearchParams, console, setTimeout: timers ? (fn) => timers.push(fn) : setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    MutationObserver: class { observe() {} },
    CSS: { escape: (x) => x },
    async fetch(path) {
      const key = String(path).split("?")[0];
      requests.push(String(path));
      if (key === "/api/stats/daily" && dailyFails) return { ok: false, status: 500, json: async () => ({ ok: false, error: { message: "读不到" } }) };
      const query = new URLSearchParams(String(path).split("?")[1] ?? "");
      const body = key === "/api/stats/daily" ? (daily ? daily(query.get("metric"), query.get("account")) : dailyBody())
        : key === "/api/stats/works" ? { rows }
        : key === "/api/stats/posts" ? { rows: posts, migrationWarning }
        : key === "/api/collect/status" ? { accounts: status }
        : key === "/api/bootstrap" ? { current: { id: "g1", name: "演示组" }, groups: [{ id: "g1", name: "演示组" }], accounts }
          : { works: [] };
      return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(body)) };
    },
  });
  for (const js of ["api.js", "shell.js", "panel.js"]) vm.runInContext(readWeb(js), sandbox);
  for (const [, code] of readWeb("data.html").matchAll(/<script>([\s\S]*?)<\/script>/g)) await vm.runInContext(code, sandbox);
  return {
    get html() { return main.innerHTML; },
    click: async (dataset) => { await click({ target: { closest: () => ({ dataset }) } }); },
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
  assert.match(html, /发布后 14 天/);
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
  assert.deepEqual(heads, ["作品 · 6 条", "发布后 14 天", "播放", "涨粉", "收藏/播放", "分享/播放", "2 秒退出率", "完播率", "24 小时倍数"]);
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

test("ACC-bi-04 平台上直接发的作品：带标记，点开是平台链接；只看从 Hifabu 发的会去掉它们", async () => {
  const page = await render(ROWS, [], { posts: POSTS });
  await page.click({ d: "90" });
  const t = table(page.html);
  assert.match(t, /<a class="wcell" href="https:\/\/example\.com\/v\/outside" target="_blank" rel="noopener noreferrer">[\s\S]*平台 outside[\s\S]*不是从 Hifabu 发的/);
  assert.match(t, /<a class="wcell" href="\/work\?id=w_good&amp;cut=c_good|<a class="wcell" href="\/work\?id=w_good&cut=c_good"/);
  await page.click({ hf: "hf" });
  assert.doesNotMatch(table(page.html), /平台 outside/);
  assert.match(page.html, /data-hf="hf" aria-pressed="true"/);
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
  assert.match(page.html, /发布后 14 天/);
});

test("ACC-bi-04 每行发布后 14 天的曲线按需取，只取看得见的行", async () => {
  const requests = [];
  await render([], [], { posts: Array.from({ length: 40 }, (_, i) => post(`p${i}`, "bilibili", 1 + (i % 20), { play: 1000 - i })), requests });
  await new Promise((r) => setTimeout(r, 20));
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
  const { html } = await render([], [], { posts: [post("yt", "youtube", 3, { play: 10 }), ...POSTS.slice(0, 4)] });
  const yt = table(html).split("</tr>").find((r) => r.includes("平台 yt"));
  assert.equal((yt.match(/title="这个平台不提供">—/g) ?? []).length, 5, "涨粉、两个比率、退出率、完播率");
  assert.match(yt, /title="只有从 Hifabu 发、满 24 小时的作品才有">—/);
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
