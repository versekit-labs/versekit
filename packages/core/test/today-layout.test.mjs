// issue #691 · ACC-layout-11 / ACC-layout-12：今天页一个作品一块，整页一个主按钮。
// 页面脚本在 vm 里跑真实的 api.js / shell.js / panel.js，接口用假数据：不登录、不发布、不联网。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = (file) => readFileSync(new URL(`../../web/public/${file}`, import.meta.url), "utf8");
const settle = () => new Promise(setImmediate);
const HOUR = 3600e3;

async function openToday(today, extra = {}) {
  const requests = [];
  const toasts = [];
  const listeners = {};
  const documentClicks = [];
  const main = {
    innerHTML: "",
    addEventListener(type, listener) { listeners[type] = listener; },
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  const window = { addEventListener() {} };
  const document = {
    readyState: "loading", getElementById: () => main, querySelector: () => null, querySelectorAll: () => [], documentElement: {},
    addEventListener(type, listener) { if (type === "click") documentClicks.push(listener); },
  };
  const sandbox = vm.createContext({
    window, document, URLSearchParams, location: { search: "" }, CSS: { escape: (text) => text },
    MutationObserver: class { observe() {} },
    async fetch(path, { method, body } = {}) {
      const args = body ? JSON.parse(body) : undefined;
      requests.push({ method, path, args });
      const ok = (value) => ({ ok: true, json: async () => value });
      if (path === "/api/today") return ok(today());
      if (path === "/api/bootstrap") return ok({ current: { id: "g1", name: "AssureLane" } });
      if (extra[path]) return ok(extra[path](args));
      if (method === "POST") return ok({ approved: [] });
      return { ok: false, status: 404, json: async () => ({ error: { message: "找不到请求" } }) };
    },
  });
  for (const file of ["api.js", "shell.js", "panel.js"]) vm.runInContext(source(file), sandbox);
  window.VKShell.toast = (message) => toasts.push(message);
  await vm.runInContext(source("today.html").match(/<script>\s*([\s\S]+?)<\/script>/)[1], sandbox);
  await settle();
  const click = async (dataset) => { listeners.click({ target: { closest: () => ({ dataset }) } }); await settle(); };
  /** 共用部件挂在 document 上的操作（撤回、按这个时间发、结果核对）。 */
  const shared = async (attribute, dataset) => {
    const target = { dataset, closest: () => target };
    for (const listen of documentClicks) {
      await listen({ target: { closest: (selector) => selector.includes(`[${attribute}]`) ? target : null } });
    }
    await settle();
  };
  const posts = () => requests.filter((r) => r.method === "POST");
  return { main, click, shared, requests, posts, toasts };
}

const pending = (publishId, platform, scheduledAt, fields = {}) =>
  ({ publishId, platform, state: "pending_confirm", scheduledAt, blockers: [], ...fields });
const awaitingWork = (workId, title, cuts) => ({ workId, title, cuts });
const result = (n, multiple) => ({
  publishId: `r${n}`, workId: `rw${n}`, workTitle: `结果 ${n}`, platform: "tiktok", multiple, play24h: 400, baselineMedian: 100,
});
const count = (html, pattern) => (html.match(pattern) ?? []).length;
const blockOf = (html, workId) => html.split('<div class="task-wrap" ').find((part) => part.startsWith(`data-task="${workId}"`)) ?? "";

const GONE = /<video|data-ed-root|data-ed="start"|改内容<\/|封面 ·|AI 生成|现在发」确认后|按时间发」确认之后|账号组「|支成片已处理|最近结果|<table|test 账号组/;

test("ACC-layout-11 有要确认的：一个作品一块，按最早要发的时间排，整页只有一个深色主按钮", async () => {
  const soon = Date.now() + HOUR;
  const data = () => ({
    awaiting: [
      awaitingWork("w_late", "晚一点的作品", [{ cutId: "c3", title: "晚一点的作品", publishes: [pending("p4", "youtube", soon + 5 * HOUR)] }]),
      awaitingWork("w_soon", "马上要发的作品", [
        { cutId: "c1", title: "中文横屏", publishes: [pending("p1", "bilibili", soon)] },
        { cutId: "c2", title: "英文竖屏", publishes: [pending("p2", "youtube", soon + HOUR), pending("p3", "tiktok-api", soon)] },
      ]),
    ],
    problems: [], scheduled: [], results: [],
    others: [{ group: { id: "g2", name: "test" }, awaiting: 2, total: 2 }],
    arrivals: [{ workId: "w_soon", message: "新到 1 期：马上要发的作品" }],
  });
  const ui = await openToday(data);
  const html = ui.main.innerHTML;
  assert.ok(html.indexOf("马上要发的作品") < html.indexOf("晚一点的作品"), "按最早要发的时间排");
  assert.equal(count(html, /class="task-wrap"/g), 2);
  assert.equal(count(html, /btn pri/g), 1, "整页只有一个深色主按钮");
  assert.match(blockOf(html, "w_soon"), /class="btn pri" type="button" data-confirm="w_soon" data-mode="scheduled">确认，按时间发/);
  assert.match(blockOf(html, "w_late"), /class="btn" type="button" data-confirm="w_late" data-mode="scheduled">确认，按时间发/);
  const block = blockOf(html, "w_soon");
  assert.match(block, /<img class="cv"|<video class="cv"/);
  assert.match(block, /2 条等你确认：/);
  assert.match(block, /data-logo="bilibili"[^]*?\d\d:\d\d[^]*?data-logo="youtube"[^]*?\d\d:\d\d/);
  assert.match(block, /TikTok 要单独设置后发[^]*?href="\/work\?id=w_soon&amp;cut=c2">去设置/);
  assert.match(block, /href="\/work\?id=w_soon">看内容、改标题或时间/);
  assert.doesNotMatch(html, GONE);
  assert.doesNotMatch(html, /新到 1 期|接下来要发|最近发的|今天没有要你处理的/);

  await ui.click({ confirm: "w_soon", mode: "scheduled" });
  assert.deepEqual(ui.posts().map((r) => [r.path, r.args]), [
    ["/api/publishes/approve", { cutId: "c1" }],
    ["/api/publishes/approve", { cutId: "c2" }],
  ]);
  assert.equal(ui.toasts.at(-1), "已确认，会按时间发");
});

test("ACC-layout-11 现在就发、先不发走原有命令；一支没确认上要说清是哪支", async () => {
  const data = () => ({ awaiting: [awaitingWork("w", "两支成片", [
    { cutId: "c1", title: "中文横屏", publishes: [pending("p1", "bilibili", null)] },
    { cutId: "c2", title: "英文竖屏", publishes: [pending("p2", "youtube", null)] },
  ])] });
  let calls = 0;
  const ui = await openToday(data, {
    "/api/publishes/approve": () => {
      if (++calls === 2) return { approved: [], held: [{ platform: "youtube", reason: "今天发满了" }] };
      return { approved: [{ publishId: "p1" }] };
    },
    "/api/cuts/c1/skip": () => ({}),
    "/api/cuts/c2/skip": () => ({}),
  });
  await ui.click({ confirm: "w", mode: "now" });
  assert.deepEqual(ui.posts().map((r) => r.args), [{ cutId: "c1", when: "now" }, { cutId: "c2", when: "now" }]);
  assert.match(ui.toasts.at(-1), /YouTube 现在发不了：今天发满了/);
  await ui.click({ skipWork: "w" });
  assert.deepEqual(ui.posts().slice(2).map((r) => r.path), ["/api/cuts/c1/skip", "/api/cuts/c2/skip"]);
  assert.equal(ui.toasts.at(-1), "好，先不发");
});

test("ACC-layout-11 有一条没发出去：和要核对的各占一行，带能解决它的按钮", async () => {
  const problems = [
    { publishId: "bad", workId: "w", workTitle: "出了问题的作品", cutId: "c", platform: "tiktok", state: "failed", error: { message: "TikTok 处理视频超时了" } },
    { publishId: "unsure", workId: "w", workTitle: "出了问题的作品", cutId: "c", platform: "douyin", state: "notify_pending", error: { code: "result_unconfirmed" } },
  ];
  const ui = await openToday(() => ({
    awaiting: [awaitingWork("w", "出了问题的作品", [{ cutId: "c", title: "成片", publishes: [pending("p", "bilibili", Date.now() + HOUR)] }])],
    problems: [...problems],
  }), { "/api/publishes/bad/retry": () => ({}) });
  const html = ui.main.innerHTML;
  assert.equal(count(html, /class="task-wrap"/g), 1);
  assert.equal(count(html, /btn pri/g), 1);
  assert.match(html, /data-row="bad"[^]*?TikTok[^]*?没发出去：TikTok 处理视频超时了[^]*?data-retry="bad">再试一次[^]*?⋯[^]*?看经过[^]*?data-drop="bad">不发了/);
  assert.match(html, /data-row="unsure"[^]*?可能已经发出去了，结果没确认到[^]*?data-review-action="confirm">已经发出去了[^]*?data-review-action="retry">没发出去，重发[^]*?⋯[^]*?data-review-action="drop">不发了/);
  assert.doesNotMatch(html, GONE);
  await ui.click({ retry: "bad" });
  assert.deepEqual(ui.posts().map((r) => r.path), ["/api/publishes/bad/retry"]);
  await ui.click({ retry: "unsure" });
  assert.equal(ui.posts().length, 1, "要核对的稿不能走普通重试");
});

test("ACC-layout-11 不能直接确认的稿：原因和一个按钮各占一行，只有它时没有主按钮", async () => {
  const blockers = [{ code: "copy_too_long", message: "抖音的标题太长。", nextStep: "改短", blocksConfirm: true }];
  const ui = await openToday(() => ({
    awaiting: [awaitingWork("w", "要先改的作品", [{
      cutId: "c", title: "成片", publishes: [pending("p", "douyin", null, { blockers })],
      missing: [{ accountId: "a", platform: "youtube", reason: "YouTube · 送到时没生成", canApply: true }],
    }])],
    egress: { pausedCount: 1, notices: [{ line: "cn", confirmationCode: "code", accountPlaces: [],
      title: "国内平台先停发：这台电脑现在的网络位置在日本，平时在中国", detail: "发布机会每分钟检查一次" }] },
    relogin: [{ accountId: "s", platform: "shipinhao", text: "视频号要重新扫码" }],
    notify: { why: "failed", reason: "网络超时" },
  }));
  const html = ui.main.innerHTML;
  assert.equal(count(html, /btn pri/g), 0);
  assert.doesNotMatch(html, /确认，按时间发|0 条等你确认/);
  assert.match(html, /抖音的标题太长。[^]*?href="\/work\?id=w&amp;cut=c">去改/);
  assert.match(html, /data-miss="a" data-cut="c">补上/);
  assert.match(html, /data-egress-todo[^]*?国内平台先停发[^]*?是我换了地方[^]*?视频号要重新扫码[^]*?去扫码[^]*?data-notify-note[^]*?去看通知[^]*?data-task="w"/);
});

test("ACC-layout-11 同一个平台会发两条：一个平台只说一句，能选不发哪一条", async () => {
  const dup = [{ code: "duplicate_pending", message: "这个作品的B站在另一支里也有一条" }];
  const ui = await openToday(() => ({ awaiting: [awaitingWork("w", "两支都发 B站", [
    { cutId: "c1", title: "长片", publishes: [pending("p1", "bilibili", null, { notes: dup })] },
    { cutId: "c2", title: "短片", publishes: [pending("p2", "bilibili", null, { notes: dup })] },
  ])] }));
  const html = ui.main.innerHTML;
  assert.equal(count(html, /会发两条同一个作品/g), 1);
  assert.match(html, /会发两条同一个作品：长片、短片[^]*?data-skip-pub="p1">不发「长片」这条[^]*?data-skip-pub="p2">不发「短片」这条/);
  assert.match(html, /data-logo="bilibili"[^]*?<small>长片<\/small>[^]*?<small>短片<\/small>/);
});

test("ACC-layout-11/12 都处理完了：一句话；没内容的两段整段不出现", async () => {
  const ui = await openToday(() => ({ awaiting: [], problems: [], scheduled: [], results: [result(1, 1.2), result(2, null)] }));
  assert.match(ui.main.innerHTML, /今天没有要你处理的。新作品送到后会出现在这里。/);
  assert.doesNotMatch(ui.main.innerHTML, /接下来要发|最近发的|看全部数据|btn pri|task-wrap/);
});

test("ACC-layout-12 接下来要发只列已确认还没发的，按时间排，行尾能改时间或不发", async () => {
  const now = Date.now();
  const row = (publishId, state, scheduledAt, fields = {}) =>
    ({ publishId, workId: "w", cutId: "c", workTitle: `稿 ${publishId}`, platform: "bilibili", state, scheduledAt, ...fields });
  const scheduled = [
    row("later", "queued", now + 3 * HOUR), row("sooner", "queued", now + HOUR),
    row("sending", "queued", now - 1000), row("running", "auto_running", now + HOUR),
    row("held", "queued", now - 1000, { paused: true }),
  ];
  const ui = await openToday(() => ({ awaiting: [], problems: [], scheduled, results: [] }), {
    "/api/publishes/sooner/drop": () => ({}),
  });
  const html = ui.main.innerHTML;
  assert.match(html, /今天没有要你处理的/);
  assert.deepEqual([...html.matchAll(/data-withdraw="([^"]+)"/g)].map((m) => m[1]), ["held", "sooner", "later"]);
  assert.match(html, /暂停中/);
  assert.match(html, /href="\/work\?id=w&amp;cut=c">改时间/);
  assert.doesNotMatch(html, /稿 sending|稿 running/);
  await ui.shared("data-withdraw", { withdraw: "sooner" });
  assert.deepEqual(ui.posts().map((r) => r.path), ["/api/publishes/sooner/drop"]);
});

test("ACC-layout-12 最近发的只列 2 倍以上或一半以下的，最多 3 行", async () => {
  const results = [result(1, 4), result(2, 1.9), result(3, 0.3), result(4, 0.51), result(5, 2), result(6, 0.5)];
  const ui = await openToday(() => ({ awaiting: [], problems: [], scheduled: [], results }));
  const section = ui.main.innerHTML.match(/<section data-recent>[^]*?<\/section>/)[0];
  assert.deepEqual([...section.matchAll(/<span>(结果 \d)<\/span>/g)].map((m) => m[1]), ["结果 1", "结果 3", "结果 5"]);
  assert.match(section, /class="say good">4\.0 倍，比平时好/);
  assert.match(section, /class="say bad">0\.3 倍，比平时差/);
  assert.match(section, /href="data\.html">看全部数据/);
});

test("ACC-restore-01 今天可以恢复没发出过的取消稿，恢复后在待确认行提示核对", async () => {
  const note = "上次可能已经发出去了，先到抖音里看一眼再确认";
  const base = { state: "canceled", platform: "douyin", workId: "w", workTitle: "抖音作品", cutId: "c" };
  const dropped = { ...base, publishId: "dropped", restorable: true };
  const sent = { ...base, publishId: "sent", restorable: false };
  let restored = false;
  const ui = await openToday(() => ({
    canceled: restored ? [sent] : [dropped, sent],
    awaiting: restored ? [awaitingWork("w", "抖音作品", [
      { cutId: "c", title: "成片", publishes: [pending(dropped.publishId, "douyin", null, { reconfirmReason: note })] },
    ])] : [],
  }), {
    "/api/publishes/dropped/restore": () => { restored = true; return { state: "pending_confirm" }; },
  });
  assert.match(ui.main.innerHTML, /不发了 · <button[^>]*data-restore-pub="dropped">恢复/);
  assert.doesNotMatch(ui.main.innerHTML, /data-restore-pub="sent"/);
  await ui.shared("data-restore-pub", { restorePub: "dropped" });
  assert.deepEqual(ui.posts(), [{ method: "POST", path: "/api/publishes/dropped/restore", args: { publishId: "dropped" } }]);
  assert.match(blockOf(ui.main.innerHTML, "w"), new RegExp(note));
  assert.doesNotMatch(ui.main.innerHTML, /data-restore-pub/);
});
