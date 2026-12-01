import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// 直接跑生产用的 panel.js（假数据，不连服务）：ACC-cover-02/03/04/06。
const panelSrc = readFileSync(new URL("../../web/public/panel.js", import.meta.url), "utf8");

function load(accounts = []) {
  const listeners = {};
  const body = { children: [], appendChild(n) { this.children.push(n); } };
  const doc = {
    addEventListener: (t, f) => { (listeners[t] ??= []).push(f); }, querySelectorAll: () => [], documentElement: {}, body,
    querySelector: (sel) => (sel === "[data-cover-overlay]" ? { remove: () => { body.children.length = 0; } } : null),
    createElement: () => ({ attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } }),
  };
  const win = { VK: { works: async () => ({ works: [] }), media: (id) => `/media/${id}`, parseTags: () => [], snapshot: () => ({ accounts }) }, addEventListener: () => {} };
  const sandbox = { window: win, document: doc, MutationObserver: class { observe() {} }, console };
  vm.createContext(sandbox);
  vm.runInContext(panelSrc, sandbox);
  const ver = new Map();
  return { panel: win.VKPanel({ opened: new Set(), ver, mode: new Map() }), ver, listeners, body };
}

const pub = (id, platform, cover, extra = {}) => ({ id, platform, state: "pending_confirm", title: "标题", cover, ...extra });
const cutWith = (versions, publishes) => ({ id: "c1", title: "成片", versions, publishes });
const work = (cut) => ({ id: "w1", title: "作品", cuts: [cut] });
const text = (html) => html.replace(/<[^>]+>/g, "");

test("ACC-acctname-04：TikTok 官方接口块用平台昵称，缺昵称时用账号名", () => {
  const accounts = [{ platform: "tiktok-api", handle: "@old", display_name: "账号主号", platform_name: "昵称 <试用>" }];
  const { panel } = load(accounts);
  const cut = cutWith([], [pub("tt", "tiktok-api", null, { handle: "@old", accountName: "账号主号" })]);
  const title = () => panel.confirmPanel(work(cut), cut).match(/<div class="sh">(.*?)<\/div>/)[1];
  assert.match(title(), /TikTok · 昵称 &lt;试用&gt;/);
  assert.doesNotMatch(title(), /账号主号|@old/);
  accounts[0].platform_name = null;
  assert.match(title(), /TikTok · 账号主号/);
  assert.doesNotMatch(title(), /@old/);
  accounts[0].display_name = null;
  assert.doesNotMatch(title(), /TikTok ·|@old/);
});

test("ACC-cover-02 播放器：有封面带 poster，切语言跟着换；没有封面没有 poster", () => {
  const { panel, ver } = load();
  const cut = cutWith([{ id: "v_zh", language: "中文", cover: "/media/v_zh?cover=1" }, { id: "v_en", language: "English" }], []);
  assert.match(panel.confirmPanel(work(cut), cut), /<video[^>]*src="\/media\/v_zh#t=0\.1"[^>]*poster="\/media\/v_zh\?cover=1"/);
  ver.set("c1", "v_en");
  const en = panel.confirmPanel(work(cut), cut);
  assert.doesNotMatch(en.match(/<video controls[^>]*>/)[0], /poster/);
});

test("ACC-cover-03 封面一行在播放器下、平台稿上，三组文案、空组不写，Esc 关大图", () => {
  const { panel, listeners, body } = load();
  const v = { id: "v1", language: "中文", cover: "/media/v1?cover=1", coverWidth: 1080, coverHeight: 1920 };
  const cut = cutWith([v], [
    pub("p1", "xiaohongshu", { source: "version", url: v.cover }),
    pub("p2", "douyin", { source: "version", url: v.cover }),
    pub("p3", "tiktok-api", { source: "platform_default", reason: "TikTok 官方接口不能传封面" }),
  ]);
  const html = panel.confirmPanel(work(cut), cut);
  assert.ok(html.indexOf("<video controls") < html.indexOf("data-cover-row") && html.indexOf("data-cover-row") < html.indexOf('class="rows"'));
  assert.match(text(html), /小红书、抖音用它；TikTok 官方接口不能传封面，用平台从视频里选的一帧/);
  assert.doesNotMatch(text(html), /用单独的一张/);
  assert.match(html, /<img src="\/media\/v1\?cover=1" alt="封面" height="96">/);
  // 点缩略图 → 页面里出现浮层；Esc 关掉
  const btn = { dataset: { coverBig: "/media/v1?cover=1" } };
  listeners.click.forEach((f) => f({ target: { closest: (s) => (s === "[data-cover-big]" ? btn : null) } }));
  assert.equal(body.children.length, 1);
  listeners.keydown.forEach((f) => f({ key: "Escape" }));
  assert.equal(body.children.length, 0);
});

test("ACC-cover-03 平台单独指定的封面写「B 站用单独的一张」并带悬停图", () => {
  const { panel } = load();
  const v = { id: "v1", language: "中文", cover: "/media/v1?cover=1" };
  const cut = cutWith([v], [pub("p1", "bilibili", { source: "platform", url: "/media/publish/p1/cover" })]);
  const html = panel.confirmPanel(work(cut), cut);
  assert.match(html, /title="\/media\/publish\/p1\/cover">B站用单独的一张/);
});

test("ACC-cover-04 没交封面显示首帧角标和默认文案；比例差超 10% 提示；封面没设上红字", () => {
  const { panel } = load();
  const cut = cutWith([{ id: "v1", language: "中文" }], [pub("p1", "xiaohongshu", { source: "platform_default", reason: "没有交封面" })]);
  const html = panel.confirmPanel(work(cut), cut);
  assert.match(html, /class="cvtag">首帧/);
  assert.match(text(html), /没有交封面 · 各平台用自己的默认封面（通常是视频里的一帧）/);
  assert.doesNotMatch(text(html), /用平台从视频里选的一帧/);

  assert.equal(panel.coverRatioNote(1920, 1080, 1080, 1920), "封面是 16:9，视频是 9:16，平台可能会裁切");
  assert.equal(panel.coverRatioNote(1080, 1920, 1080, 1920), "");
  assert.equal(panel.coverRatioNote(1000, 1900, 1080, 1920), "", "相差不到 10% 不提示");
  assert.equal(panel.coverRatioNote(undefined, undefined, 1080, 1920), "");

  const v = { id: "v1", language: "中文", cover: "/media/v1?cover=1", coverWidth: 1920, coverHeight: 1080 };
  const bad = cutWith([v], [{ id: "p9", platform: "bilibili", state: "published", title: "t", cover: { source: "version", url: v.cover }, coverWarning: { at: 1, message: "封面没设上：封面文件不存在" } }]);
  const h2 = panel.confirmPanel(work(bad), bad);
  assert.match(h2, /data-cover-ratio data-cw="1920" data-ch="1080"/);
  assert.match(h2, /<div class="cvbad" role="alert">B站 封面没设上：封面文件不存在<\/div>/);
});

test("ACC-cover-06 平台稿详情有「封面」一项，标出来源", () => {
  const { panel } = load();
  const k = (p) => text(panel.detHtml(p));
  assert.match(k({ id: "a", platform: "bilibili", cover: { source: "version", url: "/media/v1?cover=1" } }), /封面跟成片/);
  assert.match(k({ id: "a", platform: "bilibili", cover: { source: "platform", url: "/media/publish/a/cover" } }), /封面单独的一张/);
  assert.match(k({ id: "a", platform: "tiktok-api", cover: { source: "platform_default", reason: "TikTok 官方接口不能传封面" } }), /封面平台默认 · TikTok 官方接口不能传封面/);
  assert.match(panel.detHtml({ id: "a", platform: "bilibili", cover: { source: "version", url: "/media/v1?cover=1" } }), /<img src="\/media\/v1\?cover=1"[^>]*height="64"/);
  assert.doesNotMatch(k({ id: "a", platform: "bilibili" }), /封面/);
});

test("ACC-covers-07 确认面板并排放多张封面，每张标比例和平台；设不上的 slot 写在说明里", () => {
  const { panel } = load();
  const v = { id: "v1", language: "中文", cover: "/media/v1?cover=1" };
  const u = (id, slot) => `/media/publish/${id}/cover?slot=${encodeURIComponent(slot)}`;
  const cut = cutWith([v], [
    pub("p1", "bilibili", null, { covers: [
      { slot: "4:3", source: "version", url: u("p1", "4:3") },
      { slot: "16:9", source: "platform_default", reason: "B站的 16:9 封面暂时传不上去，B站会自己从 4:3 那张裁" },
    ] }),
    pub("p2", "xiaohongshu", null, { covers: [{ slot: "3:4", source: "version", url: u("p2", "3:4") }] }),
    pub("p3", "douyin", null, { covers: [{ slot: "9:16", source: "version", url: u("p3", "9:16") }] }),
    pub("p4", "tiktok", null, { covers: [{ slot: "9:16", source: "version", url: u("p4", "9:16") }] }),
    pub("p5", "tiktok-api", null, { covers: [{ slot: "9:16", source: "platform_default", reason: "TikTok 官方接口不能传封面，交的 9:16 封面用不上，平台会从视频里选一帧" }] }),
  ]);
  const html = panel.confirmPanel(work(cut), cut);
  assert.equal((html.match(/<figure class="cvfig"/g) ?? []).length, 3, "9:16 被抖音和 TikTok 共用，只放一张");
  assert.match(html, /<figcaption>4:3 · B站<\/figcaption>/);
  assert.match(html, /<figcaption>3:4 · 小红书<\/figcaption>/);
  assert.match(html, /<figcaption>9:16 · 抖音、TikTok<\/figcaption>/);
  assert.match(html, /height="96"/);
  assert.match(text(html), /B站的 16:9 封面暂时传不上去，B站会自己从 4:3 那张裁/);
  assert.match(text(html), /TikTok 官方接口不能传封面/);
  assert.match(text(html), /发布时用这 3 张/);
  assert.ok(html.indexOf("<video controls") < html.indexOf("data-cover-row") && html.indexOf("data-cover-row") < html.indexOf('class="rows"'));
});

test("ACC-covers-07 平台自己指定的封面单独一张；全没有封面时写默认封面", () => {
  const { panel } = load();
  const v = { id: "v1", language: "中文" };
  const own = cutWith([v], [
    pub("p1", "bilibili", null, { covers: [{ slot: "4:3", source: "platform", url: "/media/publish/p1/cover?slot=4%3A3" }] }),
    pub("p2", "xiaohongshu", null, { covers: [{ slot: "3:4", source: "version", url: "/media/publish/p2/cover?slot=3%3A4" }] }),
  ]);
  assert.equal((panel.confirmPanel(work(own), own).match(/<figure class="cvfig"/g) ?? []).length, 2);
  const none = cutWith([v], [pub("p1", "bilibili", null, { covers: [{ slot: "4:3", source: "platform_default", reason: "没有交封面" }] })]);
  const html = panel.confirmPanel(work(none), none);
  assert.doesNotMatch(html, /<figure/);
  assert.match(html, /class="cvtag">首帧/);
  assert.match(text(html), /封面 · 没有交封面各平台用自己的默认封面/);
});

test("ACC-covers-07 平台稿详情列出每个 slot 用的那张", () => {
  const { panel } = load();
  const p = { id: "a", platform: "bilibili", covers: [
    { slot: "4:3", source: "version", url: "/media/publish/a/cover?slot=4%3A3" },
    { slot: "16:9", source: "platform_default", reason: "B站的 16:9 封面暂时传不上去" },
  ] };
  const html = panel.detHtml(p);
  assert.match(html, /<img src="\/media\/publish\/a\/cover\?slot=4%3A3"[^>]*height="64"/);
  assert.match(text(html), /4:3 · 跟成片/);
  assert.match(text(html), /16:9 · 平台默认 · B站的 16:9 封面暂时传不上去/);
});
