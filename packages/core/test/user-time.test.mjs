// issue #1286 · ACC-user-time-01 至 04：待确认的稿，只有人定过时间才显示发布时间；没定过的先选时间再确认。
// 真实的库、命令、HTTP 路由、飞书卡片和页面脚本；平台适配器是假的，不登录、不发布、不联网。
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import vm from "node:vm";
import { Worker } from "node:worker_threads";

process.env.TZ = "Asia/Shanghai";
process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-user-time-"));
// 假的 B站适配器不需要本机装命令行工具。
process.env.HIFABU_BILIUP_BIN = join(process.env.HIFABU_HOME, "missing-biliup");

const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const cards = await import("../src/cards.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { createDispatcher, startDaemon } = await import("../src/daemon.mjs");
const { validateAdapter } = await import("../src/contract.mjs");
const { createRunner } = await import("../src/runner.mjs");
const { buildHandlers } = await import("../src/adapters.mjs");
const { deliverPending, handleCardEvent, NEW_WORK_DELAY_MS } = await import("../src/notify.mjs");
const { formatDelivery } = await import("../src/maker-handlers.mjs");

const MIN = 60e3, HOUR = 60 * MIN, DAY = 24 * HOUR;
const calls = [];
const PLATFORMS = ["bilibili", "douyin", "xiaohongshu", "tiktok", "youtube"];
const adapters = PLATFORMS.map((platform) => ({ platform }));
/** 假平台：只记下谁被发了。 */
const runHandlers = buildHandlers(PLATFORMS.map((platform) => validateAdapter({
  platform, capabilities: { publish: "web", collect: "web" }, ready: () => null, collect: async () => ({}),
  async publish({ publishId }) { calls.push(publishId); return { id: `x_${publishId}`, url: "https://stub.test/x", visibility: "public", state: "published" }; },
}, `adapter-${platform}`)), { log: () => {} });
const runner = () => createRunner({ handlers: runHandlers, log: () => {} });
const h = createCoreHandlers({ adapters, offline: true, log: () => {} });
const dispatch = createDispatcher({ handlers: h, offline: true });
const db = () => core.open();
const asset = join(process.env.HIFABU_HOME, "v.mp4");
writeFileSync(asset, "fixture");
before(() => core.migrate());

let seq = 0;
const row = (id) => db().prepare("SELECT * FROM publish WHERE id = ?").get(id);
const runs = (id) => db().prepare("SELECT * FROM run WHERE kind = 'publish' AND target_id = ?").all(id);
const editedEvents = (id) => db().prepare("SELECT payload_json FROM event WHERE type = 'publish.edited' AND publish_id = ? ORDER BY rowid").all(id).map((e) => JSON.parse(e.payload_json));
const minute = (t) => Math.floor(t / MIN) * MIN;
const later = (ms) => minute(Date.now()) + ms;
const clock = (t) => new Date(t).toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" }).slice(0, 16);

/**
 * specs：每条平台稿一项 { platform, source, at, requestedAt?, cut?, account? }。
 * 同平台默认用同一个账号。返回的 ids 与 specs 同序。
 */
function fixture(title, specs, cutTitles = ["成片一"]) {
  const n = ++seq;
  const group = store.addGroup({ name: `组 ${n}` });
  const accounts = {};
  for (const { platform } of specs) accounts[platform] ??= store.addAccount({ platform, handle: `@${platform}${n}`, groupId: group.id }).id;
  const { id: workId } = store.upsertWork({
    title, source: `${asset}#${n}`,
    cuts: cutTitles.map((t) => ({ title: t, copy: { title: "标题", body: "正文", tags: [] }, versions: [{ language: "zh", asset }] })),
  });
  const cuts = store.showWork(workId).cuts.map((c) => c.id);
  const ids = specs.map(({ platform, source, at, requestedAt = null, cut = 0 }) => store.createPublish({
    workId, cutId: cuts[cut], accountId: accounts[platform], scheduledAt: at, requestedAt, timeSource: source, mode: "auto",
  }).id);
  return { group, accounts, workId, cuts, ids, title };
}
const views = (f) => h["work.show"]({ workId: f.workId }).work.cuts.flatMap((c) => c.publishes);
const view = (f, i) => views(f).find((p) => p.id === f.ids[i]);
const seen = (f, idx = f.ids.map((_, i) => i)) => idx.map((i) => view(f, i).seen);
const state = (ids) => ids.map((id) => { const { state: s, scheduled_at: at, time_source: source } = row(id); return [s, at, source]; });
const caught = (fn) => { try { fn(); } catch (err) { return err; } return assert.fail("应当被拒绝"); };

/** 三种来源各一条；交片指定的已经过了，读出来是顺延的。 */
const three = (title) => fixture(title, [
  { platform: "bilibili", source: "system", at: Date.now() - 3 * HOUR },
  { platform: "douyin", source: "delivery", at: Date.now() - 5 * HOUR, requestedAt: Date.now() - 5 * HOUR },
  { platform: "xiaohongshu", source: "user", at: later(2 * DAY) },
]);

// ------------------------------------------------------------------ 页面：真实的页面脚本接真实的命令路由

async function openPage(file, f, { hold = null, cut = null } = {}) {
  const listeners = {}, docEvents = {}, attached = [], posts = [], toasts = [];
  function makeEl() {
    const children = new Map(), own = {};
    const el = {
      innerHTML: "", textContent: "", value: "", className: "", disabled: false, style: {}, dataset: {}, offsetHeight: 200,
      addEventListener(type, fn) { (own[type] ??= []).push(fn); },
      fire: (type, event = {}) => { for (const fn of own[type] ?? []) fn({ preventDefault() {}, ...event }); },
      querySelector: (s) => children.get(s) ?? children.set(s, makeEl()).get(s),
      querySelectorAll: () => [], setAttribute() {}, removeAttribute() {}, focus() {}, contains: () => false,
      remove() { attached.splice(attached.indexOf(el), 1); },
    };
    return el;
  }
  const main = { innerHTML: "", addEventListener(type, fn) { listeners[type] = fn; }, querySelectorAll: () => [], querySelector: () => null };
  const document = {
    readyState: "loading", title: "", documentElement: { clientWidth: 1280 }, body: { append: (el) => attached.push(el) },
    getElementById: (id) => (id === "main" ? main : null), querySelector: () => null, querySelectorAll: () => [], createElement: makeEl,
    addEventListener(type, fn) { (docEvents[type] ??= []).push(fn); },
    removeEventListener(type, fn) { docEvents[type] = (docEvents[type] ?? []).filter((x) => x !== fn); },
  };
  const window = { addEventListener() {}, innerHeight: 900, scrollY: 0 };
  const group = encodeURIComponent(f.group.id);
  async function fetch(path, { method = "GET", body, headers = {} } = {}) {
    if (path === "/api/bootstrap") return { ok: true, status: 200, json: async () => ({ current: f.group, groups: [f.group], accounts: [] }) };
    if (method === "POST") { posts.push([path, JSON.parse(body)]); if (hold) await hold(); }
    const url = path === "/api/today" ? `/api/today?group=${group}` : path;
    const req = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), { url, method, headers, socket: { remoteAddress: "127.0.0.1" } });
    let status, data;
    await dispatch(req, { writeHead(n) { status = n; }, end(text) { data = JSON.parse(text); } });
    return { ok: status < 400, status, json: async () => data };
  }
  const sandbox = vm.createContext({
    window, document, fetch, URL, URLSearchParams, Intl, console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    location: { search: `?id=${f.workId}${cut ? `&cut=${cut}` : ""}`, hash: "", pathname: `/${file}` }, history: { replaceState() {} },
    CSS: { escape: (x) => x }, MutationObserver: class { observe() {} },
  });
  const web = (name) => readFileSync(new URL(`../../web/public/${name}`, import.meta.url), "utf8");
  for (const js of ["api.js", "shell.js", "panel.js"]) vm.runInContext(web(js), sandbox);
  window.VKShell.toast = (text) => toasts.push(text);
  const settle = () => new Promise((r) => setTimeout(r, 25));
  await vm.runInContext(web(`${file}.html`).match(/<script>\s*([\s\S]+?)<\/script>/)[1], sandbox);
  await settle();
  const pop = () => attached.find((e) => e.className === "tp") ?? null;
  const press = async (dataset) => {
    const el = { dataset, focus() {}, closest: () => null };
    for (const fn of docEvents.click ?? []) fn({ target: { closest: (s) => (s === "[data-ed]" && dataset.ed ? el : null) } });
    if (!dataset.ed) listeners.click({ target: { closest: () => el } });
    await settle();
  };
  return {
    main, posts, toasts, pop, settle, window,
    schedule: () => press(file === "today" ? { confirm: f.workId, mode: "scheduled" } : { ed: "confirm", arg: "scheduled" }),
    async slot(dataset) {
      const el = { dataset, focus() {} };
      for (const fn of docEvents.click ?? []) fn({ target: { closest: (s) => (s === "[data-slot-publish]" ? el : null) } });
      await settle();
    },
    async submit(day, time) {
      if (day) pop().querySelector("[name=d]").value = day;
      if (time) pop().querySelector("[name=t]").value = time;
      pop().fire("submit");
      await settle();
    },
    async inPop(selector) { pop().fire("click", { target: { closest: (s) => (s === selector ? {} : null) } }); await settle(); },
    error: () => pop()?.querySelector(".er").innerHTML ?? "",
  };
}

// ------------------------------------------------------------------ 飞书

const OWNER = "ou_owner";
const binding = { external_user_id: OWNER };
function channel() {
  const sent = [], updates = [];
  return {
    channel: "feishu", sent, updates,
    send: async ({ card }) => { sent.push(card); return { messageId: `om_${sent.length}` }; },
    updateCard: async ({ card }) => { updates.push(card); return { ok: true }; },
  };
}
const button = (card, cmd, i = 0) => cards.callbackValues(card).filter((v) => v.cmd === cmd)[i];
const click = (ch, value, now = Date.now(), form) => handleCardEvent({
  evt: { action_value: value, operator_id: OWNER, message_id: "om_1", form_value: form }, channel: ch, binding, handlers: h, now,
});
async function arrival(ch) {
  db().exec("DELETE FROM delivery");
  await deliverPending({ channel: ch, binding, handlers: h, now: Date.now() + NEW_WORK_DELAY_MS + 1e3 });
  return ch.sent.at(-1);
}
const clearEvents = () => db().exec("DELETE FROM delivery; DELETE FROM event");

// ================================================================== ACC-user-time-01

test("ACC-user-time-01 三种来源在作品页、今天页、成片面板：系统排的写「还没定时间」，另外两种照旧显示时间和原定", async () => {
  const f = three("三种来源");
  const [system, delivery, user] = [0, 1, 2].map((i) => view(f, i));
  assert.deepEqual([system, delivery, user].map((p) => p.timeSource), ["system", "delivery", "user"]);
  assert.equal(system.shifted, undefined);
  assert.equal(system.originalAt, undefined);
  assert.ok(system.suggestedAt > Date.now());
  assert.equal(delivery.shifted, true);
  assert.equal(user.scheduledAt, row(f.ids[2]).scheduled_at);

  const work = await openPage("work", f);
  const line = (id) => work.main.innerHTML.match(new RegExp(`data-publish-id="${id}"[\\s\\S]*?(?=<div class="plat-row|<div class="below"|$)`))[0];
  assert.match(line(f.ids[0]), /还没定时间/);
  assert.doesNotMatch(line(f.ids[0]), /\d\d:\d\d|原定|顺延/);
  assert.match(line(f.ids[1]), /\d\d:\d\d 发（原定.*\d\d:\d\d，已顺延）/);
  assert.match(line(f.ids[2]), new RegExp(`${clock(user.scheduledAt).slice(11)} 发`));

  // 成片面板：时间格和改内容里的时间输入框。
  const panel = work.window.VKPanel({ editing: new Set(), ver: new Map(), opened: new Set(), ed: null });
  const shown = h["work.show"]({ workId: f.workId }).work;
  const html = panel.confirmPanel(shown, shown.cuts[0]);
  const prow = (platform) => html.split('<div class="prow').find((x) => x.includes(`data-logo="${platform}"`));
  assert.match(prow("bilibili"), /class="tm unset">还没定时间/);
  assert.doesNotMatch(prow("bilibili"), /\d\d:\d\d|原定/);
  assert.match(prow("douyin"), /原定.*\d\d:\d\d，已顺延/);
  assert.match(prow("xiaohongshu"), new RegExp(clock(user.scheduledAt).slice(11)));

  const today = await openPage("today", f);
  const chips = today.main.innerHTML.match(/3 条等你确认：[\s\S]*?<\/div>/)[0].split('class="chipx"');
  const chip = (platform) => chips.find((x) => x.includes(`data-logo="${platform}"`));
  assert.match(chip("bilibili"), /还没定时间/);
  assert.doesNotMatch(chip("bilibili"), /\d\d:\d\d/);
  assert.match(chip("douyin"), /\d\d:\d\d/);
  assert.match(chip("xiaohongshu"), new RegExp(clock(user.scheduledAt).slice(11)));
});

test("ACC-user-time-01 飞书卡片：系统排的写「还没定时间」，另外两种显示时间和原定；改时间的选择器留空", async () => {
  clearEvents();
  const f = three("飞书三种来源");
  const ch = channel();
  const card = await arrival(ch);
  const block = (name) => card.body.elements.find((e) => e.content?.startsWith(`**${name}**`)).content;
  assert.match(block("B站"), /还没定时间/);
  assert.doesNotMatch(block("B站"), /\d\d:\d\d|原定/);
  assert.match(block("抖音"), /\d\d:\d\d.*原定.*已顺延/);
  assert.match(block("小红书"), new RegExp(clock(row(f.ids[2]).scheduled_at).slice(11)));

  await click(ch, button(card, "card.edit"));
  const form = ch.updates.at(-1).body.elements.find((e) => e.tag === "form");
  const pickers = form.elements.filter((e) => e.tag === "picker_datetime");
  assert.equal(pickers.filter((p) => p.initial_datetime == null).length, 1);
  // 空着的选择器填成和建议同一分钟，也算人选过。
  const at = later(3 * DAY);
  db().prepare("UPDATE publish SET scheduled_at = ? WHERE id = ?").run(at, f.ids[0]);
  await click(ch, button(ch.updates.at(-1), "publish.edit"), Date.now(), { [pickers.find((p) => p.initial_datetime == null).name]: `${clock(at)} +0800` });
  assert.deepEqual([row(f.ids[0]).scheduled_at, row(f.ids[0]).time_source], [at, "user"]);
});

test("ACC-user-time-01 制作机的交付进度：系统排的写「没定时间」，另外两种显示时间", () => {
  const at = later(DAY);
  const draft = (account, extra) => ({ cutId: "c", platform: "bilibili", account, state: "pending_confirm", ...extra });
  const lines = formatDelivery({ id: "d", label: "等确认", message: "到了", summary: { drafts: [
    draft("系统", { suggestedAt: null, timeSource: "system" }),
    draft("交片", { suggestedAt: at, timeSource: "delivery" }),
    draft("人选", { suggestedAt: at, timeSource: "user" }),
  ] } });
  const line = (name) => lines.find((l) => l.includes(name));
  assert.match(line("系统"), /没定时间/);
  assert.match(line("交片"), /\d:\d\d/);
  assert.match(line("人选"), /\d:\d\d/);
});

test("ACC-user-time-01 升级前的稿逐条判断来源；重复迁移不覆盖，已确认稿的时间、状态和任务不变", () => {
  const at = later(5 * DAY);
  const f = fixture("旧数据", [
    { platform: "bilibili", source: "system", at },
    { platform: "douyin", source: "delivery", at: at + HOUR, requestedAt: at },
    { platform: "xiaohongshu", source: "system", at },
    { platform: "tiktok", source: "system", at },
    { platform: "youtube", source: "delivery", at, requestedAt: at },
  ]);
  const [moved, delivered, copyOnly, same, confirmed] = f.ids;
  h["publish.approve"]({ publishId: confirmed });
  // 由人改过时间；只改过文案；改时间的记录里前后相同，都是旧版写下的事件。
  const edited = (publishId, changes) => core.emit({ type: "publish.edited", severity: "info", publishId, payload: { state: "pending_confirm", changes } });
  edited(moved, { at: { from: at - HOUR, to: at } });
  edited(copyOnly, { title: { from: "旧", to: "新" } });
  edited(same, { at: { from: at, to: at } });
  const before = { publish: row(confirmed), runs: runs(confirmed) };
  db().prepare("UPDATE publish SET time_source = NULL WHERE work_id = ?").run(f.workId);
  core.migrate();
  assert.deepEqual(f.ids.map((id) => row(id).time_source), ["user", "delivery", "system", "system", "delivery"]);
  assert.deepEqual({ publish: row(confirmed), runs: runs(confirmed) }, before);

  // 已有来源不再推断。
  db().prepare("UPDATE publish SET time_source = 'user' WHERE id = ?").run(copyOnly);
  db().prepare("UPDATE publish SET time_source = 'system' WHERE id = ?").run(moved);
  core.migrate();
  assert.deepEqual([copyOnly, moved].map((id) => row(id).time_source), ["user", "system"]);
  assert.equal(row(delivered).scheduled_at, at + HOUR);
});

test("ACC-user-time-01 旧版改过期又撤销的稿，按最后一次有效操作回到原来的来源", () => {
  const at = later(6 * DAY);
  const f = fixture("旧版撤销", [{ platform: "bilibili", source: "system", at }, { platform: "douyin", source: "system", at }]);
  const move = (id, from, to, rev) => core.emit({ type: "schedule.moved", severity: "info", payload: {
    workId: f.workId, publishIds: [id], via: "publish.reschedule", result: { moved: [{ publishId: id, from, to, rev }] },
  } });
  const [undone, kept] = f.ids;
  move(undone, at, at + HOUR, 1);
  move(undone, at + HOUR, at, 2);
  move(kept, at - HOUR, at, 3);
  db().prepare("UPDATE publish SET time_source = NULL WHERE work_id = ?").run(f.workId);
  core.migrate();
  assert.deepEqual(f.ids.map((id) => row(id).time_source), ["system", "user"]);
});

test("ACC-user-time-01 旧稿迁移时人主动改回原时间：在改内容里改的算人选；日历上改回同一时刻和撤销分不开，按撤销算", () => {
  const exact = later(7 * DAY), withMs = exact + 789;
  const f = fixture("改回原时间", [
    { platform: "bilibili", source: "system", at: exact }, { platform: "douyin", source: "system", at: exact },
    { platform: "xiaohongshu", source: "system", at: exact }, { platform: "tiktok", source: "system", at: exact },
  ]);
  const [sameInstant, viaEdit, roundedBack, later2] = f.ids;
  const move = (id, from, to, rev) => core.emit({ type: "schedule.moved", severity: "info", payload: {
    workId: f.workId, publishIds: [id], via: "publish.reschedule", result: { moved: [{ publishId: id, from, to, rev }] },
  } });
  const edit = (id, from, to) => core.emit({ type: "publish.edited", severity: "info", publishId: id, payload: { state: "pending_confirm", changes: { at: { from, to } } } });
  // 改走又改回一模一样的时刻，中间没有别的修改：旧记录里和撤销没有区别。
  move(sameInstant, exact, exact + HOUR, 1);
  move(sameInstant, exact + HOUR, exact, 2);
  // 在改内容里改回：撤销不走这条路，一定是人改的。
  move(viaEdit, exact, exact + HOUR, 3);
  edit(viaEdit, exact + HOUR, exact);
  // 系统排的带毫秒，人在日历上只能选到分钟，改回来差几毫秒：是人改的。
  move(roundedBack, withMs, exact + HOUR, 5);
  move(roundedBack, exact + HOUR, exact, 6);
  // 中间改过别的（版本不连着）：撤销提示早就没了，是人改的。
  move(later2, exact, exact + HOUR, 7);
  move(later2, exact + HOUR, exact, 9);
  db().prepare("UPDATE publish SET time_source = NULL WHERE work_id = ?").run(f.workId);
  core.migrate();
  assert.deepEqual(f.ids.map((id) => row(id).time_source), ["system", "user", "user", "user"]);
});

test("ACC-user-time-01 旧稿逐条判断：撤销只抵消它对应的那次改期，别的稿中间改过也不影响；重复迁移结果不变", () => {
  const at = later(5 * DAY);
  // 每一步是一次改期：m(稿, 从, 到)。版本按成片各自递增，和真实的 publish.reschedule 一样。
  const run = (title, steps, { edit } = {}) => {
    const f = fixture(title, [{ platform: "bilibili", source: "system", at, cut: 0 }, { platform: "douyin", source: "system", at, cut: 1 }], ["长片", "短片"]);
    const rev = [0, 0];
    for (const step of steps) {
      if (step === "改文案") {
        rev[0]++;
        core.emit({ type: "publish.edited", severity: "info", publishId: f.ids[0], payload: { state: "pending_confirm", changes: { title: { from: "旧", to: "新" } } } });
        continue;
      }
      const moved = step.map(([i, from, to]) => ({ publishId: f.ids[i], from: at + from * HOUR, to: at + to * HOUR, rev: ++rev[i] }));
      core.emit({ type: "schedule.moved", severity: "info", payload: { workId: f.workId, publishIds: moved.map((m) => m.publishId), via: "publish.reschedule", result: { moved } } });
    }
    edit?.(f);
    db().prepare("UPDATE publish SET time_source = NULL WHERE work_id = ?").run(f.workId);
    core.migrate();
    const got = f.ids.map((id) => row(id).time_source);
    core.migrate();
    assert.deepEqual(f.ids.map((id) => row(id).time_source), got, `${title}：再迁移一次不变`);
    db().prepare("UPDATE publish SET time_source = NULL WHERE work_id = ?").run(f.workId);
    core.migrate();
    assert.deepEqual(f.ids.map((id) => row(id).time_source), got, `${title}：清空后重新判断也一样`);
    return got;
  };
  const A = 0, B = 1;
  const cases = [
    ["改 A、改 B、撤销 A", [[[A, 0, 1]], [[B, 0, 2]], [[A, 1, 0]]], ["system", "user"]],
    ["改 A、改 B、撤销 B", [[[A, 0, 1]], [[B, 0, 2]], [[B, 2, 0]]], ["user", "system"]],
    ["改 A、改 B、都撤销", [[[A, 0, 1]], [[B, 0, 2]], [[A, 1, 0]], [[B, 2, 0]]], ["system", "system"]],
    ["连续改 A 两次撤销一次", [[[A, 0, 1]], [[A, 1, 3]], [[A, 3, 1]]], ["user", "system"]],
    ["连续改 A 两次，中间改 B，撤销一次", [[[A, 0, 1]], [[A, 1, 3]], [[B, 0, 2]], [[A, 3, 1]]], ["user", "user"]],
    ["一起改、一起撤销", [[[A, 0, 1], [B, 0, 1]], [[A, 1, 0], [B, 1, 0]]], ["system", "system"]],
    ["一起改，只把 A 改回：撤销总是整组的，这是人改的", [[[A, 0, 1], [B, 0, 1]], [[A, 1, 0]]], ["user", "user"]],
    ["一起改，再改 B，再把两条都改回", [[[A, 0, 1], [B, 0, 1]], [[B, 1, 2]], [[A, 1, 0], [B, 2, 0]]], ["user", "user"]],
    ["改 A、改文案、改回：撤销对不上版本，是人改的", [[[A, 0, 1]], "改文案", [[A, 1, 0]]], ["user", "system"]],
  ];
  for (const [title, steps, want] of cases) assert.deepEqual(run(title, steps), want, title);
});

test("ACC-user-time-01 旧记录没写是哪条稿：没有证据，不算人选过；有交片指定时间的仍算交片时指定", () => {
  const at = later(5 * DAY);
  const f = fixture("缺编号", [{ platform: "bilibili", source: "system", at }, { platform: "douyin", source: "delivery", at, requestedAt: at }, { platform: "xiaohongshu", source: "system", at }]);
  const emit = (payload) => core.emit({ type: "schedule.moved", severity: "info", payload: { workId: f.workId, ...payload } });
  emit({ from: at - HOUR, to: at });
  emit({ via: "publish.reschedule", result: { moved: [{ from: at - HOUR, to: at, rev: 1 }] } });
  // 同一次里认得出的那条照常算。
  emit({ via: "publish.reschedule", result: { moved: [{ from: at - HOUR, to: at, rev: 2 }, { publishId: f.ids[2], from: at - HOUR, to: at, rev: 2 }] } });
  core.emit({ type: "publish.edited", severity: "info", payload: { changes: { at: { from: at - HOUR, to: at } } } });
  db().prepare("UPDATE publish SET time_source = NULL WHERE work_id = ?").run(f.workId);
  core.migrate();
  assert.deepEqual(f.ids.map((id) => row(id).time_source), ["system", "delivery", "user"]);
});

test("ACC-user-time-01 系统自动顺延、只改文案都不算人选；改时间才算", () => {
  const f = three("只改文案");
  h["publish.edit"]({ publishId: f.ids[0], title: "新标题" });
  assert.equal(row(f.ids[0]).time_source, "system");
  const at = later(DAY);
  h["publish.edit"]({ publishId: f.ids[0], at });
  assert.deepEqual([row(f.ids[0]).time_source, row(f.ids[0]).scheduled_at], ["user", at]);
  h["publish.edit"]({ publishId: f.ids[1], at });
  assert.deepEqual([row(f.ids[1]).time_source, row(f.ids[1]).requested_at], ["user", null]);
});

// ================================================================== ACC-user-time-02

for (const file of ["work", "today"]) {
  test(`ACC-user-time-02 ${file === "work" ? "作品页" : "今天页"}点「按时间发」先出小窗，预填建议时间、写明谁不变；取消什么都不变，确认才排上`, async () => {
    const at = later(DAY + 7 * MIN) + 12345, own = later(2 * DAY);
    const f = fixture(`小窗 ${file}`, [
      { platform: "bilibili", source: "system", at },
      { platform: "xiaohongshu", source: "system", at: at - HOUR },
      { platform: "douyin", source: "user", at: own },
    ]);
    const before = state(f.ids);
    const page = await openPage(file, f);
    await page.schedule();
    assert.equal(page.posts.length, 0);
    assert.equal(`${page.pop().querySelector("[name=d]").value} ${page.pop().querySelector("[name=t]").value}`, clock(at));
    const who = page.pop().innerHTML.match(/class="who">([^<]*)/)[1];
    assert.match(who, /B站/);
    assert.match(who, /小红书/);
    assert.match(who, new RegExp(`已经定过时间的不变：抖音 .*${clock(own).slice(11)}`));
    await page.inPop("[data-ex]");
    assert.equal(page.pop(), null);
    assert.equal(page.posts.length, 0);
    assert.deepEqual(state(f.ids), before);

    await page.schedule();
    await page.submit(null, null);
    assert.equal(page.pop(), null, page.error());
    assert.deepEqual(state(f.ids), [["queued", at, "user"], ["queued", at, "user"], ["queued", own, "user"]], "没动过预填就是建议的精确时间，定过的不变");
    assert.equal(page.posts.length, 1);
    assert.match(page.toasts.at(-1), /已确认/);
  });
}

test("ACC-user-time-02 小窗里选的时间有冲突：一条都不排上，给建议，重新选后排上", async () => {
  const taken = later(3 * DAY);
  const f = fixture("冲突", [{ platform: "bilibili", source: "system", at: later(DAY) }, { platform: "douyin", source: "user", at: later(2 * DAY) }]);
  const other = store.createWork({ title: "占位", assetPath: asset });
  const busy = store.createPublish({ workId: other.id, accountId: f.accounts.bilibili, scheduledAt: taken, timeSource: "user", mode: "auto" }).id;
  const before = state([...f.ids, busy]);
  const page = await openPage("work", f);
  await page.schedule();
  await page.submit(clock(taken).slice(0, 10), clock(taken).slice(11));
  assert.match(page.error(), /隔得太近.*一条都没确认.*data-use>改到最近可用时间/);
  assert.deepEqual(state([...f.ids, busy]), before);
  assert.deepEqual(f.ids.flatMap(runs), []);
  await page.inPop("[data-use]");
  assert.equal(page.pop(), null, page.error());
  const [first] = f.ids.map(row);
  assert.deepEqual([first.state, first.time_source], ["queued", "user"]);
  assert.ok(Math.abs(first.scheduled_at - taken) >= 10 * MIN);
  assert.equal(row(f.ids[1]).state, "queued");
});

test("ACC-user-time-02 打开小窗后稿子变了：关掉小窗说明原因，一条都不确认，页面重读", async () => {
  const f = fixture("打开后变了", [{ platform: "bilibili", source: "system", at: later(DAY) }, { platform: "douyin", source: "system", at: later(DAY) }]);
  const page = await openPage("today", f);
  await page.schedule();
  h["publish.edit"]({ publishId: f.ids[1], at: later(4 * DAY) });
  await page.submit();
  assert.equal(page.pop(), null);
  assert.match(page.toasts.at(-1), /抖音.*在你看过之后变了，这次一条都没确认/);
  assert.deepEqual(state(f.ids).map(([s]) => s), ["pending_confirm", "pending_confirm"]);
  assert.match(page.main.innerHTML, new RegExp(clock(later(4 * DAY)).slice(11)));
});

test("ACC-user-time-02 时间、来源、确认状态和任务一起保存并留事件；重复提交不排第二次", () => {
  const f = fixture("一起保存", [{ platform: "bilibili", source: "system", at: later(DAY) }, { platform: "douyin", source: "system", at: later(DAY) }]);
  const at = later(2 * DAY + 3 * MIN);
  const marks = seen(f);
  const rev = store.showWork(f.workId).cuts[0].rev;
  h["publish.approve"]({ seen: marks, at });
  assert.deepEqual(state(f.ids), f.ids.map(() => ["queued", at, "user"]));
  assert.equal(store.showWork(f.workId).cuts[0].rev, rev + 1);
  for (const id of f.ids) {
    assert.deepEqual(runs(id).map((r) => r.run_after), [at]);
    assert.deepEqual(editedEvents(id).at(-1).timeSource, { from: "system", to: "user" });
  }
  assert.equal(h["publish.approve"]({ seen: marks, at }).already, true);
  assert.deepEqual(f.ids.map((id) => runs(id).length), [1, 1]);
});

test("ACC-user-time-02 第二条排队失败：前一条的时间、来源、状态、版本、任务和事件全部回滚", () => {
  const f = fixture("回滚", [{ platform: "bilibili", source: "system", at: later(DAY) }, { platform: "douyin", source: "system", at: later(DAY) }]);
  const before = state(f.ids), rev = store.showWork(f.workId).cuts[0].rev, marks = seen(f);
  db().exec(`CREATE TEMP TRIGGER fail_run BEFORE INSERT ON run WHEN NEW.target_id = '${f.ids[1]}' BEGIN SELECT RAISE(ABORT, 'disk'); END`);
  try {
    assert.throws(() => h["publish.approve"]({ seen: marks, at: later(2 * DAY) }), /disk/);
  } finally {
    db().exec("DROP TRIGGER fail_run");
  }
  assert.deepEqual(state(f.ids), before);
  assert.equal(store.showWork(f.workId).cuts[0].rev, rev);
  assert.deepEqual(f.ids.flatMap(runs), []);
  assert.deepEqual(f.ids.flatMap(editedEvents), []);
});

test("ACC-user-time-02 版本、状态、来源、时间任何一项和看过的不同，整次不确认并给出新的时间", () => {
  const changes = {
    版本: (f) => db().prepare("UPDATE cut SET rev = rev + 1 WHERE id = ?").run(f.cuts[0]),
    状态: (f) => core.transitionPublish(f.ids[1], "skipped"),
    来源: (f) => db().prepare("UPDATE publish SET time_source = 'user' WHERE id = ?").run(f.ids[1]),
    时间: (f) => db().prepare("UPDATE publish SET scheduled_at = scheduled_at + 60000 WHERE id = ?").run(f.ids[1]),
  };
  for (const [what, change] of Object.entries(changes)) {
    const f = fixture(`变了 ${what}`, [{ platform: "bilibili", source: "system", at: later(DAY) }, { platform: "douyin", source: "system", at: later(DAY) }]);
    const marks = seen(f);
    change(f);
    const before = state(f.ids);
    const err = caught(() => h["publish.approve"]({ seen: marks, at: later(2 * DAY) }));
    assert.equal(err.code, "confirm_stale", what);
    assert.match(err.message, /一条都没确认/);
    assert.ok(err.choice.at > Date.now(), what);
    assert.deepEqual(state(f.ids), before, what);
  }
});

test("ACC-user-time-02 两支成片用同一个账号：整次不确认，提示分开选时间，不错开；分开确认都能排上", () => {
  const at = later(DAY);
  const f = fixture("同账号", [
    { platform: "bilibili", source: "system", at, cut: 0 }, { platform: "bilibili", source: "system", at: at + HOUR, cut: 1 },
  ], ["长片", "短片"]);
  const before = state(f.ids);
  for (const args of [{ seen: seen(f), at: later(2 * DAY) }, { seen: seen(f) }]) {
    const err = caught(() => h["publish.approve"](args));
    assert.equal(err.code, "confirm_split");
    assert.match(err.message, /B站有几支成片用同一个账号.*分开选时间/);
    assert.equal(err.suggestion, undefined);
    assert.deepEqual(state(f.ids), before);
  }
  h["publish.approve"]({ seen: seen(f, [0]), at });
  h["publish.approve"]({ seen: seen(f, [1]), at: at + HOUR });
  assert.deepEqual(state(f.ids).map(([s, t]) => [s, t]), [["queued", at], ["queued", at + HOUR]]);
});

test("ACC-user-time-02 不带时间或核对标记的旧入口确认不了系统排的稿；定过时间的仍是一次确认，过期照常顺延", () => {
  const f = three("旧入口");
  const err = caught(() => h["publish.approve"]({ cutId: f.cuts[0] }));
  assert.equal(err.code, "time_not_chosen");
  assert.match(err.message, /B站还没定时间，这次一条都没确认。按建议时间发 · .*\d\d:\d\d/);
  assert.equal(caught(() => h["publish.approve"]({ publishId: f.ids[0], at: later(DAY) })).code, "time_not_chosen", "没看过就给时间也不行");
  assert.deepEqual(state(f.ids).map(([s]) => s), f.ids.map(() => "pending_confirm"));
  const { approved: [late] } = h["publish.approve"]({ publishId: f.ids[1] });
  assert.equal(late.shifted, true);
  assert.equal(row(f.ids[1]).time_source, "delivery");
  h["publish.approve"]({ publishId: f.ids[2] });
  assert.deepEqual([row(f.ids[2]).state, row(f.ids[2]).time_source], ["queued", "user"]);
});

test("ACC-user-time-02 飞书按钮写出具体时间，按看见的时间排上，来源改成人选的", async () => {
  clearEvents();
  const at = later(DAY), own = later(2 * DAY);
  const f = fixture("飞书确认", [{ platform: "bilibili", source: "system", at }, { platform: "douyin", source: "user", at: own }]);
  const ch = channel();
  const card = await arrival(ch);
  assert.match(JSON.stringify(card), new RegExp(`按建议时间发 · 明天 ${clock(at).slice(11)}`));
  assert.match(JSON.stringify(card), new RegExp(`抖音保持 [^"]*${clock(own).slice(11)}`));
  await click(ch, button(card, "publish.approve"));
  assert.deepEqual(state(f.ids), [["queued", at, "user"], ["queued", own, "user"]]);
});

test("ACC-user-time-02 飞书：看过之后时间不能用了或稿子变了，都不排上，卡片换成新的时间，再点一次才确认", async () => {
  clearEvents();
  const at = later(DAY);
  const f = fixture("飞书变了", [{ platform: "bilibili", source: "system", at }]);
  const ch = channel();
  const card = await arrival(ch);
  const other = store.createWork({ title: "后来占上的", assetPath: asset });
  store.createPublish({ workId: other.id, accountId: f.accounts.bilibili, scheduledAt: at, timeSource: "user", mode: "auto" });
  await click(ch, button(card, "publish.approve"));
  assert.deepEqual(state(f.ids), [["pending_confirm", at, "system"]]);
  const redrawn = ch.updates.at(-1);
  const next = button(redrawn, "publish.approve");
  assert.ok(next, JSON.stringify(redrawn));
  assert.notEqual(next.args.at, at);
  assert.match(JSON.stringify(redrawn), new RegExp(`按建议时间发 · [^"]*${clock(next.args.at).slice(11)}`));

  h["publish.edit"]({ publishId: f.ids[0], title: "别处改了标题" });
  const rev = store.showWork(f.workId).cuts[0].rev;
  db().prepare("UPDATE cut SET rev = ? WHERE id = ?").run(rev + 1, f.cuts[0]);
  await click(ch, next);
  assert.equal(row(f.ids[0]).state, "pending_confirm");
  const last = button(ch.updates.at(-1), "publish.approve");
  await click(ch, last);
  assert.deepEqual(state(f.ids), [["queued", last.args.at, "user"]]);
});

test("ACC-user-time-02 命令行：先打印具体时间和要运行的命令，看过再运行才确认；时间变了给出新的一条", async () => {
  const at = later(DAY) + 1234;
  const f = fixture("命令行", [{ platform: "bilibili", source: "system", at }, { platform: "douyin", source: "system", at }]);
  const daemon = await startDaemon({ handlers: h, port: 0, runQueue: false, offline: true });
  const cli = fileURLToPath(new URL("../../cli/src/hifabu.mjs", import.meta.url));
  const run = (args) => promisify(execFile)(process.execPath, [cli, ...args, "--human"]).then((r) => ({ ok: true, text: r.stdout }), (e) => ({ ok: false, text: e.stderr }));
  const command = (text) => text.match(/hifabu (publish approve .*)/)[1].trim().split(" ");
  try {
    const first = await run(["publish", "approve", "--cut", f.cuts[0]]);
    assert.equal(first.ok, false);
    assert.match(first.text, new RegExp(`按建议时间发 · 明天 ${clock(at).slice(11)}`));
    assert.deepEqual(state(f.ids).map(([s]) => s), ["pending_confirm", "pending_confirm"]);
    db().prepare("UPDATE publish SET scheduled_at = ? WHERE id = ?").run(at + HOUR, f.ids[0]);
    const second = await run(command(first.text));
    assert.equal(second.ok, false);
    assert.match(second.text, new RegExp(`变了.*${clock(at + HOUR).slice(11)}`));
    const third = await run(command(second.text));
    assert.equal(third.ok, true, third.text);
  } finally {
    await daemon.close();
  }
  assert.deepEqual(state(f.ids), f.ids.map(() => ["queued", at + HOUR, "user"]));
});

test("ACC-user-time-02 网页时区和发布机不同，或钟点不存在：拒绝，什么都不变", () => {
  const f = fixture("时区", [{ platform: "bilibili", source: "system", at: later(DAY) }]);
  const before = state(f.ids);
  const time = `${clock(later(DAY)).replace(" ", "T")}`;
  assert.equal(caught(() => h["publish.approve"]({ seen: seen(f), time, timeZone: "America/New_York" })).code, "E_TIMEZONE_MISMATCH");
  assert.throws(() => h["publish.approve"]({ seen: seen(f), time }), /时区/);
  const was = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    const err = caught(() => h["publish.approve"]({ seen: seen(f), time: "2031-03-09T02:30", timeZone: "America/New_York" }));
    assert.equal(err.code, "E_TIME_NONEXISTENT");
    assert.ok(err.suggestedAt > Date.now());
  } finally {
    process.env.TZ = was;
  }
  assert.deepEqual(state(f.ids), before);
});

/** 每条稿最多一个还要跑的发布任务，已排上的正好一个。 */
const activeRuns = (ids) => ids.map((id) => runs(id).filter((r) => ["queued", "leased", "running"].includes(r.state)).length);

test("ACC-user-time-02 按最近时间发：没人定过时间的先给具体时间，看过再确认；定过的照旧直接排上", () => {
  const f = fixture("最近时间", [{ platform: "bilibili", source: "system", at: later(DAY) }, { platform: "douyin", source: "user", at: later(DAY) }]);
  const before = state(f.ids);
  const err = caught(() => h["publish.approve"]({ publishId: f.ids[0], when: "next_available" }));
  assert.equal(err.code, "time_not_chosen");
  assert.ok(err.choice.at > Date.now() && err.choice.at < Date.now() + 5 * MIN, "给的是最近能用的，不是原来的建议");
  assert.match(err.hint, new RegExp(`--publish ${f.ids[0]} --at ${err.choice.at} --seen ${f.ids[0]}:`));
  assert.deepEqual(state(f.ids), before);
  assert.deepEqual(activeRuns(f.ids), [0, 0]);
  h["publish.approve"]({ publishId: f.ids[0], at: err.choice.at, seen: err.choice.seen });
  assert.deepEqual(state([f.ids[0]]), [["queued", err.choice.at, "user"]]);
  const { approved: [direct] } = h["publish.approve"]({ publishId: f.ids[1], when: "next_available" });
  assert.equal(direct.state, "queued");
  assert.ok(direct.scheduledAt < Date.now() + 5 * MIN);
  assert.deepEqual(activeRuns(f.ids), [1, 1]);
});

for (const file of ["work", "today"]) {
  test(`ACC-user-time-02 ${file === "work" ? "作品页" : "今天页"}点「按这个时间发」：没定过时间的打开同一个小窗，确认才排上`, async () => {
    const f = fixture(`按这个时间发 ${file}`, [
      { platform: "bilibili", source: "user", at: later(DAY), cut: 0 }, { platform: "bilibili", source: "system", at: later(DAY + HOUR), cut: 1 },
    ], ["长片", "短片"]);
    h["publish.approve"]({ publishId: f.ids[0], when: "now" });
    caught(() => h["publish.approve"]({ publishId: f.ids[1], when: "now" })); // 间隔不够，留下「按这个时间发」
    const { nextAt } = view(f, 1).nowBlock;
    const page = await openPage(file, f, file === "work" ? { cut: f.cuts[1] } : {});
    const tag = page.main.innerHTML.match(/<button[^>]*data-slot-publish[^>]*>/)[0];
    const attr = (name) => tag.match(new RegExp(`data-slot-${name}="([^"]*)"`))[1];
    await page.slot({ slotPublish: attr("publish"), slotAt: attr("at"), slotSeen: attr("seen"), slotPlatform: attr("platform") });
    assert.equal(page.posts.length, 0, "点了还没有提交");
    assert.equal(`${page.pop().querySelector("[name=d]").value} ${page.pop().querySelector("[name=t]").value}`, clock(nextAt));
    assert.equal(row(f.ids[1]).state, "pending_confirm");
    await page.submit();
    assert.equal(page.pop(), null, page.error());
    assert.deepEqual(state([f.ids[1]]), [["queued", nextAt, "user"]]);
    assert.match(page.toasts.at(-1), /已排到/);
    assert.deepEqual(activeRuns(f.ids), [1, 1]);
  });
}

test("ACC-user-time-02 看过的稿少了一条：不存在、已确认、先不发、取消、被挡住、账号移除，都整批不确认并给最新读数", () => {
  const gone = {
    不存在: null,
    已确认: (f) => h["publish.approve"]({ publishId: f.ids[1], when: "now" }),
    先不发: (f) => core.transitionPublish(f.ids[1], "skipped"),
    取消: (f) => core.transitionPublish(f.ids[1], "canceled"),
    被挡住: (f) => store.setAccountState(f.accounts.douyin, "banned"),
    账号移除: (f) => store.removeAccount(f.accounts.douyin),
  };
  for (const source of ["system", "user"]) {
    for (const [what, change] of Object.entries(gone)) {
      const f = fixture(`少了 ${what} ${source}`, [{ platform: "bilibili", source, at: later(DAY) }, { platform: "douyin", source, at: later(DAY) }]);
      const marks = change ? seen(f) : [...seen(f), "pub_nothere:0123456789ab"];
      change?.(f);
      const before = state(f.ids), had = activeRuns(f.ids);
      for (const target of [{}, { cutId: f.cuts[0] }]) {
        const err = caught(() => h["publish.approve"]({ ...target, seen: marks, ...(source === "system" ? { at: later(2 * DAY) } : {}) }));
        assert.equal(err.code, "confirm_stale", `${what} ${source}`);
        assert.match(err.message, /这次一条都没确认/);
        assert.deepEqual(err.current.map((c) => c.publishId).sort(), marks.map((m) => m.split(":")[0]).sort());
        assert.equal(err.current.find((c) => c.publishId === (change ? f.ids[1] : "pub_nothere")).state, change ? row(f.ids[1]).state : null);
        assert.deepEqual(state(f.ids), before, `${what} ${source}`);
        assert.deepEqual(activeRuns(f.ids), had);
      }
    }
  }
});

test("ACC-user-time-02 看过的全都不能确认了，也按变了处理；读数时就被挡住、没放进标记的照旧在回执里说明", () => {
  const f = fixture("全没了", [{ platform: "bilibili", source: "user", at: later(DAY) }]);
  const marks = seen(f);
  store.setAccountState(f.accounts.bilibili, "banned");
  assert.equal(caught(() => h["publish.approve"]({ cutId: f.cuts[0], seen: marks })).code, "confirm_stale");

  const g = fixture("早就挡住", [{ platform: "bilibili", source: "system", at: later(DAY) }, { platform: "douyin", source: "system", at: later(DAY) }]);
  store.setAccountState(g.accounts.douyin, "banned");
  const at = later(2 * DAY);
  const done = h["publish.approve"]({ cutId: g.cuts[0], seen: seen(g, [0]), at });
  assert.deepEqual(done.approved.map((a) => a.publishId), [g.ids[0]]);
  assert.deepEqual(done.blocked.map((b) => b.publishId), [g.ids[1]]);
  assert.match(done.message, /没带上/);
});

test("ACC-user-time-02 混合确认：过期稿按看到的顺延时间发；那个时间过去或被占了，整批不确认并给新时间", (t) => {
  const start = later(0) + 5e3;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const make = () => fixture("混合", [
    { platform: "bilibili", source: "system", at: start - HOUR }, { platform: "douyin", source: "delivery", at: start - 2 * HOUR, requestedAt: start - 2 * HOUR },
  ]);
  const at = start + DAY;
  const f = make();
  const marks = seen(f), shown = view(f, 1).scheduledAt;
  const today = h.today({ group: f.group.id }).awaiting[0].cuts[0].publishes.find((p) => p.publishId === f.ids[1]);
  assert.deepEqual([today.scheduledAt, today.seen], [shown, marks[1]], "今天页和作品页显示、核对的是同一个时间");
  assert.ok(shown > start);
  t.mock.timers.setTime(start + 20e3); // 看的时候时间在走，看到的时间还能用
  h["publish.approve"]({ seen: marks, at });
  assert.deepEqual(state(f.ids).map(([s, x]) => [s, x]), [["queued", at], ["queued", shown]]);

  const cases = { 过去了: (g, x) => t.mock.timers.setTime(x + 1), 被占了: (g, x) => {
    const other = store.createWork({ title: "占位", assetPath: asset });
    const id = store.createPublish({ workId: other.id, accountId: g.accounts.douyin, scheduledAt: x, timeSource: "user", mode: "auto" }).id;
    h["publish.approve"]({ publishId: id });
  } };
  for (const [what, change] of Object.entries(cases)) {
    t.mock.timers.setTime(start);
    const g = make();
    const old = seen(g), was = view(g, 1).scheduledAt;
    change(g, was);
    const before = state(g.ids);
    const err = caught(() => h["publish.approve"]({ seen: old, at }));
    assert.equal(err.code, "confirm_stale", what);
    const [{ at: next }] = err.choice.fixed;
    assert.ok(next > was, what);
    assert.match(err.message, new RegExp(`抖音 · .*${clock(next).slice(11)}`));
    assert.deepEqual(state(g.ids), before, what);
    h["publish.approve"]({ seen: err.choice.seen, at });
    assert.deepEqual(state(g.ids).map(([s, x]) => [s, x]), [["queued", at], ["queued", next]], what);
  }
});

test("ACC-user-time-02 没人定过时间的稿：建议随时间滚动不算变，由选的时间核对", (t) => {
  const start = later(0);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const f = fixture("滚动", [{ platform: "bilibili", source: "system", at: start - HOUR }]);
  const marks = seen(f), first = view(f, 0).suggestedAt;
  t.mock.timers.setTime(start + 30 * MIN);
  assert.notEqual(view(f, 0).suggestedAt, first);
  assert.deepEqual(seen(f), marks);
  assert.equal(caught(() => h["publish.approve"]({ seen: marks, at: first })).code, "E_TIME_PAST");
  h["publish.approve"]({ seen: marks, at: start + HOUR });
  assert.deepEqual(state(f.ids), [["queued", start + HOUR, "user"]]);
});

test("ACC-user-time-02 同一批稿换顺序、换时间先后提交：先到的算数，每条稿只有一个活动发布任务", () => {
  const f = fixture("先后", ["bilibili", "douyin", "xiaohongshu"].map((platform) => ({ platform, source: "system", at: later(DAY) })));
  const marks = seen(f), at = later(2 * DAY), other = later(3 * DAY);
  h["publish.approve"]({ seen: marks, at });
  assert.equal(h["publish.approve"]({ seen: [...marks].reverse(), at }).already, true);
  for (const order of [marks, [...marks].reverse(), [marks[1], marks[2], marks[0]]]) {
    assert.equal(caught(() => h["publish.approve"]({ seen: order, at: other })).code, "confirm_stale");
  }
  assert.equal(caught(() => h["publish.approve"]({ publishId: f.ids[0], seen: [marks[0]], at: other })).code, "confirm_stale");
  assert.deepEqual(state(f.ids), f.ids.map(() => ["queued", at, "user"]));
  assert.deepEqual(activeRuns(f.ids), [1, 1, 1]);
});

/**
 * 另一个连接真的握着写锁时执行 fn：走到 BEGIN IMMEDIATE 才拨钟、再让对方放锁，
 * 所以 fn 在等锁之前看到的是旧时间，拿到锁之后是新时间。
 */
async function whileLocked(onWait, fn, { approve = null, waitMs = 500 } = {}) {
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(`
    const { workerData: { path, flag, approve, storeUrl }, parentPort } = require("node:worker_threads");
    const wait = (finish) => {
      parentPort.postMessage("locked");
      if (Atomics.wait(flag, 0, 0, 20000) === "timed-out") throw new Error("没有收到放锁信号");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      finish();
    };
    if (approve) {
      import(storeUrl).then((store) => store.withPublishWriteLock(() => {
        store.approvePublishes(approve);
        wait(() => {});
      }, 500));
    } else {
      const conn = new (require("node:sqlite").DatabaseSync)(path);
      conn.exec("BEGIN IMMEDIATE");
      wait(() => conn.exec("ROLLBACK"));
      conn.close();
    }
  `, { eval: true, workerData: { path: core.paths().db, flag, approve, storeUrl: new URL("../src/store.mjs", import.meta.url).href } });
  const exited = once(worker, "exit");
  await once(worker, "message");
  const conn = db(), exec = conn.exec.bind(conn);
  assert.throws(() => exec("BEGIN IMMEDIATE"), /locked/, "写锁确实在别人手里");
  let waited = false;
  const timeout = () => conn.prepare("PRAGMA busy_timeout").get().timeout;
  const original = timeout();
  exec("PRAGMA busy_timeout = 37");
  conn.exec = (sql) => {
    if (sql === "BEGIN IMMEDIATE" && !waited) {
      waited = true;
      assert.equal(timeout(), waitMs);
      onWait();
      Atomics.store(flag, 0, 1);
      Atomics.notify(flag, 0);
    }
    return exec(sql);
  };
  try {
    return fn();
  } finally {
    delete conn.exec;
    const restored = timeout();
    exec(`PRAGMA busy_timeout = ${original}`);
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0);
    assert.deepEqual(await exited, [0]);
    assert.ok(waited, "没有走到写事务");
    assert.equal(restored, 37);
  }
}

test("ACC-confirm-busy-01 整批、单条、现在发和改期都等写锁，两个连接确认同一条只排一个任务", async () => {
  for (const mode of ["batch", "single", "now"]) {
    const f = fixture(mode, [{ platform: "bilibili", source: "user", at: later(DAY) }]);
    const confirm = mode === "batch" ? () => h["publish.approve"]({ cutId: f.cuts[0] })
      : mode === "single" ? () => h["publish.approve"]({ publishId: f.ids[0] })
        : () => h["publish.now"]({ publishId: f.ids[0] });
    await whileLocked(() => {}, confirm);
    assert.equal(row(f.ids[0]).state, "queued");
    assert.equal(runs(f.ids[0]).length, 1);
    if (mode !== "now") {
      const at = later(2 * DAY);
      const move = item(f.ids[0], at);
      const result = await whileLocked(() => {}, () => reschedule([move]), { waitMs: 5000 });
      assert.equal(result.saved, true);
      assert.equal(row(f.ids[0]).scheduled_at, at);
    }
  }
  const f = fixture("同时确认", [{ platform: "bilibili", source: "user", at: later(DAY) }]);
  const approve = { publishId: f.ids[0] };
  const result = await whileLocked(() => {}, () => h["publish.approve"](approve), { approve });
  assert.equal(result.already, true);
  assert.equal(runs(f.ids[0]).length, 1);
});

test("ACC-confirm-busy-01 事务内已恢复等待设置，嵌套不取锁，拒绝异步操作并回滚", (t) => {
  const conn = db();
  const exec = conn.exec.bind(conn);
  const timeout = () => conn.prepare("PRAGMA busy_timeout").get().timeout;
  const previous = timeout();
  const statements = [];
  exec("PRAGMA busy_timeout = 97");
  t.mock.method(conn, "exec", (sql) => { statements.push(sql); return exec(sql); });
  try {
    const result = store.withPublishWriteLock(() => {
      assert.equal(timeout(), 97);
      return store.withPublishWriteLock(timeout, 5000);
    }, 500);
    assert.equal(result, 97);
    assert.deepEqual(statements, ["PRAGMA busy_timeout = 500", "BEGIN IMMEDIATE", "PRAGMA busy_timeout = 97", "COMMIT"]);
    let called = false;
    assert.throws(() => store.withPublishWriteLock(async () => { called = true; }, 500), /同步/);
    assert.equal(called, false);
    assert.throws(() => store.withPublishWriteLock(() => {
      conn.prepare("INSERT INTO meta (key, value) VALUES ('async-test', '1')").run();
      return Promise.resolve();
    }, 500), /同步/);
    assert.equal(conn.prepare("SELECT 1 FROM meta WHERE key = 'async-test'").get(), undefined);
    assert.equal(timeout(), 97);
    assert.equal(statements.at(-1), "ROLLBACK");
  } finally {
    exec(`PRAGMA busy_timeout = ${previous}`);
  }
});

const busyMessage = "发布机正忙，这次什么都没排，请再点一次";
const publishFacts = (f) => ({
  drafts: f.ids.map(row), runs: f.ids.flatMap(runs),
  events: f.ids.flatMap((id) => db().prepare("SELECT * FROM event WHERE publish_id = ? ORDER BY rowid").all(id)),
});

test("ACC-confirm-busy-02 写锁超过 500ms 时，Web 和 CLI 返回相同提示，没有稿件、任务或事件写入", async () => {
  const f = fixture("锁超时", [{ platform: "bilibili", source: "user", at: later(DAY) }]);
  const page = await openPage("work", f);
  const daemon = await startDaemon({ offline: true, port: 0, handlers: h });
  const other = new DatabaseSync(core.paths().db);
  const before = publishFacts(f);
  const timeout = db().prepare("PRAGMA busy_timeout").get().timeout;
  try {
    other.exec("BEGIN IMMEDIATE");
    const started = performance.now();
    await assert.rejects(page.window.VK.approveCut(f.cuts[0]), { code: "publish_busy", message: busyMessage });
    assert.ok(performance.now() - started >= 450, "没有立即报错");
    assert.equal(db().prepare("PRAGMA busy_timeout").get().timeout, timeout);
    const cli = fileURLToPath(new URL("../../cli/src/hifabu.mjs", import.meta.url));
    const err = await promisify(execFile)(process.execPath, [cli, "publish", "now", f.ids[0]])
      .then(() => assert.fail("应当被拒绝"), (e) => JSON.parse(e.stdout).error);
    assert.deepEqual(err, { code: "publish_busy", message: busyMessage });
    assert.deepEqual(publishFacts(f), before);
  } finally {
    other.close();
    await daemon.close();
  }
});

test("ACC-confirm-busy-02 提交碰到真实读锁时先回滚，确认不重做，回滚报错则要求刷新核对", (t) => {
  const f = fixture("提交忙", [{ platform: "bilibili", source: "user", at: later(DAY) }]);
  const conn = db();
  const other = new DatabaseSync(core.paths().db);
  const before = publishFacts(f);
  const exec = conn.exec.bind(conn);
  conn.exec("PRAGMA journal_mode = DELETE");
  try {
    other.exec("BEGIN");
    other.prepare("SELECT * FROM publish WHERE id = ?").get(f.ids[0]);
    const operations = [];
    t.mock.method(conn, "exec", (sql) => { operations.push(sql); return exec(sql); });
    const confirm = () => h["publish.approve"]({ publishId: f.ids[0] });
    assert.throws(confirm, { code: "publish_busy", message: busyMessage });
    assert.deepEqual(operations.filter((sql) => !sql.startsWith("PRAGMA")), ["BEGIN IMMEDIATE", "COMMIT", "ROLLBACK"]);
    assert.deepEqual(publishFacts(f), before);
    t.mock.restoreAll();
    t.mock.method(conn, "exec", (sql) => {
      exec(sql);
      if (sql === "ROLLBACK") throw new Error("没有可靠的回滚回执");
    });
    assert.throws(confirm, { code: "publish_outcome_unknown", message: /先刷新核对/ });
    assert.deepEqual(publishFacts(f), before);
  } finally {
    other.close();
    exec("PRAGMA journal_mode = WAL");
  }
});

test("ACC-confirm-busy-02 事务中断后整批回滚，磁盘、约束和 SQLITE_LOCKED 保留原错误", (t) => {
  const f = fixture("事务中断", [
    { platform: "bilibili", source: "user", at: later(DAY) },
    { platform: "douyin", source: "user", at: later(DAY) },
  ]);
  const conn = db();
  const before = publishFacts(f);
  const prepare = conn.prepare.bind(conn);
  for (const errcode of [5, 6, 10, 19]) {
    const error = Object.assign(new Error(`SQLite ${errcode}`), { code: "ERR_SQLITE_ERROR", errcode });
    let inserts = 0;
    const mock = t.mock.method(conn, "prepare", (sql) => {
      if (/^INSERT INTO run /i.test(sql.trim()) && ++inserts === 2) throw error;
      return prepare(sql);
    });
    try {
      assert.throws(() => h["publish.approve"]({ cutId: f.cuts[0] }), (err) =>
        errcode === 5 ? err.code === "publish_busy" && err.message === busyMessage : err === error);
      assert.equal(inserts, 2);
      assert.deepEqual(publishFacts(f), before);
    } finally {
      mock.mock.restore();
    }
  }
});

test("ACC-confirm-busy-02 提交后的提前上传和登录检查失败，确认仍成功并保留队列", (t) => {
  const logs = [];
  const handlers = createCoreHandlers({ adapters: [{ platform: "youtube", adapter: { nativeSchedule: true } }], offline: true, log: (line) => logs.push(line) });
  const f = fixture("确认后附带操作失败", [
    { platform: "youtube", source: "user", at: later(DAY) },
    { platform: "bilibili", source: "user", at: later(DAY) },
  ]);
  const conn = db();
  const prepare = conn.prepare.bind(conn);
  t.mock.method(conn, "prepare", (sql) => {
    if (sql.includes("UPDATE run SET run_after = NULL") || sql.startsWith("SELECT DISTINCT p.account_id AS id")) throw new Error("附带操作失败");
    return prepare(sql);
  });
  assert.equal(handlers["publish.approve"]({ publishId: f.ids[0] }).approved[0].state, "queued");
  assert.equal(handlers["publish.now"]({ publishId: f.ids[1] }).state, "queued");
  assert.deepEqual(f.ids.map((id) => runs(id).length), [1, 1]);
  assert.ok(logs.some((line) => line.includes("提前上传排队失败")));
  assert.ok(logs.some((line) => line.includes("确认后的登录检查失败")));
});

for (const mode of ["整批", "单条"]) {
  const target = (f) => (mode === "整批" ? { cutId: f.cuts[0] } : { publishId: f.ids[0] });
  const marksOf = (f) => (mode === "整批" ? seen(f) : seen(f, [0]));

  test(`ACC-confirm-busy-01 / ACC-user-time-02 ${mode}确认等写锁时看过的时间过期：不排期，返回按拿到锁那一刻算的最新时间`, async (t) => {
    const start = later(0);
    t.mock.timers.enable({ apis: ["Date"], now: start });
    for (const source of ["delivery", "system"]) {
      t.mock.timers.setTime(start);
      const f = fixture(`等锁 ${mode} ${source}`, [
        { platform: "bilibili", source, at: start - HOUR, requestedAt: source === "delivery" ? start - HOUR : null },
        { platform: "douyin", source: "user", at: start + DAY },
      ]);
      const own = source === "system";
      const marks = marksOf(f), shown = own ? view(f, 0).suggestedAt : view(f, 0).scheduledAt;
      const args = { ...target(f), seen: marks, ...(own ? { at: shown } : {}) };
      const before = state(f.ids), after = shown + 5 * MIN;
      const err = await whileLocked(() => t.mock.timers.setTime(after), () => caught(() => h["publish.approve"](args)));
      assert.equal(err.code, own ? "E_TIME_PAST" : "confirm_stale");
      const next = own ? err.choice.at : err.choice.fixed.find((x) => x.publishId === f.ids[0]).at;
      assert.ok(next > after && next <= after + 2 * MIN, "按拿到锁之后的时刻算");
      assert.deepEqual(state(f.ids), before);
      assert.deepEqual(activeRuns(f.ids), [0, 0]);
      h["publish.approve"]({ ...target(f), seen: err.choice.seen, ...(own ? { at: next } : {}) });
      assert.deepEqual(state([f.ids[0]]).map(([s, x]) => [s, x]), [["queued", next]]);
    }
  });

  test(`ACC-user-time-02 ${mode}确认时 seen 里的顺延时间被改成过期、撞规则或已被占用的：都不排期`, (t) => {
    const noon = new Date(later(3 * DAY)).setHours(12, 0, 0, 0);
    t.mock.timers.enable({ apis: ["Date"], now: noon });
    const f = fixture(`改标记 ${mode}`, [
      { platform: "bilibili", source: "delivery", at: noon - HOUR, requestedAt: noon - HOUR }, { platform: "douyin", source: "user", at: noon + DAY },
    ]);
    let n = 0;
    const occupy = (at) => h["publish.approve"]({ publishId: store.createPublish({ workId: store.createWork({ title: `占位 ${++n}`, assetPath: `${asset}#busy-${mode}-${n}` }).id, accountId: f.accounts.bilibili, scheduledAt: at, timeSource: "user", mode: "auto" }).id });
    const taken = noon + 2 * DAY;
    occupy(taken);
    for (let i = 0; i < 10; i++) occupy(noon + DAY - 4 * HOUR + i * 20 * MIN); // 明天排满每日上限
    const marks = marksOf(f), [mark] = marks, r = row(f.ids[0]);
    const { rev } = store.showWork(f.workId).cuts[0];
    // seen 没有签名，客户端能把摘要一起重算出来，所以两种改法都要挡住。
    const forge = (at) => `${r.id}:${createHash("sha256").update(JSON.stringify([rev, r.state, r.time_source, r.scheduled_at, r.requested_at, at])).digest("hex").slice(0, 12)}:${at}`;
    assert.equal(forge(Number(mark.split(":")[2])), mark, "重算的摘要和读数里给的一致");
    const before = state(f.ids);
    const bad = { 过期: noon - MIN, 正好是现在: noon, 间隔不够: taken + 5 * MIN, 那天已满: noon + DAY + 8 * HOUR, 已被占用: taken };
    for (const [what, at] of Object.entries(bad)) {
      for (const changed of [mark.replace(/\d+$/, String(at)), forge(at)]) {
        const err = caught(() => h["publish.approve"]({ ...target(f), seen: [changed, ...marks.slice(1)] }));
        assert.equal(err.code, "confirm_stale", what);
        assert.ok(err.choice.fixed.find((x) => x.publishId === r.id).at > noon, what);
        assert.deepEqual(state(f.ids), before, what);
        assert.deepEqual(activeRuns(f.ids), [0, 0], what);
      }
    }
    h["publish.approve"]({ ...target(f), seen: marks });
    assert.equal(row(r.id).state, "queued", "没改过的标记照常确认");
  });
}

/** 别的作品先确认，占掉这个账号的这个时段。 */
const occupy = (accountId, at) => {
  const n = ++seq;
  const id = store.createPublish({ workId: store.createWork({ title: `占位 ${n}`, assetPath: `${asset}#busy-${n}` }).id, accountId, scheduledAt: at, timeSource: "user", mode: "auto" }).id;
  h["publish.approve"]({ publishId: id });
};
const TRIO = ["bilibili", "douyin", "xiaohongshu"];
const trio = (title, sources = {}) => fixture(title, TRIO.map((platform) => ({ platform, source: sources[platform] ?? "user", at: later(DAY) })));

test("ACC-user-time-02 看过后任一条的时段被别的作品占了：不论第几条，整批都不排，给最新读数；再看一次就按新的样子处理", () => {
  for (const [i, platform] of TRIO.entries()) {
    for (const byCut of [true, false]) {
      const f = trio(`被占 ${platform} ${byCut}`);
      const args = { ...(byCut ? { cutId: f.cuts[0] } : {}), seen: seen(f) };
      occupy(f.accounts[platform], later(DAY) + 2 * MIN);
      const before = state(f.ids);
      const err = caught(() => h["publish.approve"](args));
      assert.equal(err.code, "confirm_stale", platform);
      assert.match(err.message, /这次一条都没确认.*要隔 10 分钟/);
      assert.match(err.current.find((c) => c.publishId === f.ids[i]).reason, /要隔 10 分钟。最早/);
      assert.deepEqual(state(f.ids), before, platform);
      assert.deepEqual(f.ids.flatMap(runs), []);
      assert.match(view(f, i).nowBlock.reason, /要隔 10 分钟/, "原因留在那一行上");
      // 新读数里它本来就排不进去：没被挡的照常确认，它留在回执里（ACC-xhs-confirm-01）。
      // 同一毫秒建的稿按随机编号排序，先后不固定，只比内容。
      assert.deepEqual([...err.choice.seen].sort(), seen(f).sort());
      const done = h["publish.approve"]({ ...args, seen: err.choice.seen });
      assert.deepEqual(done.approved.map((a) => a.platform).sort(), TRIO.filter((p) => p !== platform).sort());
      assert.deepEqual(done.held.map((x) => [x.publishId, x.code]), [[f.ids[i], "plan_min_gap"]]);
      assert.deepEqual(activeRuns(f.ids), TRIO.map((p) => (p === platform ? 0 : 1)));
    }
  }
});

test("ACC-user-time-02 看的时候就排不进去的，后来空出来了：不算变得不能确认，照常确认", () => {
  const f = trio("空出来了");
  occupy(f.accounts.douyin, later(DAY));
  const marks = seen(f);
  db().prepare("UPDATE publish SET state = 'canceled' WHERE account_id = ? AND state = 'queued'").run(f.accounts.douyin);
  assert.equal(h["publish.approve"]({ cutId: f.cuts[0], seen: marks }).approved.length, 3);
});

test("ACC-user-time-02 不带标记的旧入口和「现在发」：排不进去的照旧单独留下", () => {
  for (const when of ["scheduled", "now"]) {
    const f = trio(`旧入口 ${when}`);
    occupy(f.accounts.bilibili, when === "now" ? Date.now() + MIN : later(DAY));
    const done = h["publish.approve"]({ cutId: f.cuts[0], when });
    assert.deepEqual([done.approved.length, done.held.map((x) => x.platform)], [2, ["bilibili"]], when);
  }
});

test("ACC-user-time-02 混着没定过时间的：定过的那条看过后被占，整批不排", () => {
  const f = trio("混合被占", { bilibili: "system", xiaohongshu: "system" });
  const marks = seen(f);
  occupy(f.accounts.douyin, later(DAY));
  const before = state(f.ids);
  assert.equal(caught(() => h["publish.approve"]({ seen: marks, at: later(2 * DAY) })).code, "confirm_stale");
  assert.deepEqual(state(f.ids), before);
  assert.deepEqual(f.ids.flatMap(runs), []);
});

test("ACC-user-time-02 先全部核对完再写：任何一条过不了，事务里一次状态写入都没有", () => {
  const wrote = [];
  db().function("spy_write", (id) => { wrote.push(id); return 0; });
  db().exec("CREATE TEMP TRIGGER spy AFTER UPDATE OF state ON publish BEGIN SELECT spy_write(new.id); END");
  try {
    const last = trio("最后一条被占"), lastMarks = seen(last);
    occupy(last.accounts.xiaohongshu, later(DAY));
    const mixed = trio("选的时间被占", { xiaohongshu: "system" }), mixedMarks = seen(mixed);
    occupy(mixed.accounts.xiaohongshu, later(2 * DAY));
    wrote.length = 0;
    assert.equal(caught(() => h["publish.approve"]({ seen: lastMarks })).code, "confirm_stale");
    assert.equal(caught(() => h["publish.approve"]({ seen: mixedMarks, at: later(2 * DAY) })).code, "plan_min_gap");
    assert.deepEqual(wrote, []);
  } finally {
    db().exec("DROP TRIGGER spy");
  }
});

test("ACC-user-time-02 几支成片里定过的时间互相撞：整批不排，提示分开选", () => {
  const at = later(DAY);
  const f = fixture("自己撞自己", [{ platform: "bilibili", source: "user", at, cut: 0 }, { platform: "bilibili", source: "user", at: at + 3 * MIN, cut: 1 }], ["长片", "短片"]);
  assert.equal(caught(() => h["publish.approve"]({ seen: seen(f) })).code, "confirm_split");
  assert.deepEqual(state(f.ids).map(([s]) => s), ["pending_confirm", "pending_confirm"]);
  assert.deepEqual(f.ids.flatMap(runs), []);
});

test("ACC-user-time-02 只交标记的多支成片：看的时候就被挡住的没在里面，回执里说明", () => {
  const f = fixture("多支回执", [{ platform: "bilibili", source: "user", at: later(DAY), cut: 0 }, { platform: "douyin", source: "user", at: later(DAY), cut: 1 }, { platform: "xiaohongshu", source: "user", at: later(DAY), cut: 1 }], ["长片", "短片"]);
  store.setAccountState(f.accounts.xiaohongshu, "banned");
  const done = h["publish.approve"]({ seen: seen(f, [0, 1]) });
  assert.equal(done.approved.length, 2);
  assert.deepEqual(done.blocked.map((b) => b.publishId), [f.ids[2]]);
  assert.match(done.message, /已确认 2 条；.*没带上/);
});

for (const file of ["work", "today"]) {
  test(`ACC-user-time-02 ${file === "work" ? "作品页" : "今天页"}：看过后被占，一支或几支成片都整批不排，页面说明原因`, async () => {
    for (const cuts of [["一支"], ["长片", "短片"]]) {
      const f = fixture(`页面被占 ${file} ${cuts.length}`, [
        { platform: "bilibili", source: "user", at: later(DAY), cut: 0 }, { platform: "douyin", source: "user", at: later(DAY), cut: cuts.length - 1 },
      ], cuts);
      const page = await openPage(file, f);
      occupy(f.accounts.douyin, later(DAY));
      await page.schedule();
      assert.deepEqual(state(f.ids).map(([s]) => s), ["pending_confirm", "pending_confirm"], `${cuts.length} 支`);
      assert.deepEqual(f.ids.flatMap(runs), []);
      assert.match(page.toasts.at(-1), /抖音在你看过之后变了，这次一条都没确认.*要隔 10 分钟/);
      // 页面已经重读，再点一次：能确认的确认，抖音留下。
      await page.schedule();
      assert.deepEqual(state(f.ids).map(([s]) => s), ["queued", "pending_confirm"]);
      assert.match(page.toasts.at(-1), /抖音 不能按这个时间发/);
    }
  });
}

test("ACC-user-time-02 飞书：发卡后时段被占，点按时间发整批不排，原卡换成最新的样子", async () => {
  clearEvents();
  const f = trio("飞书被占");
  const ch = channel();
  const card = await arrival(ch);
  occupy(f.accounts.xiaohongshu, later(DAY));
  const res = await click(ch, button(card, "publish.approve"));
  assert.equal(res.ok, false);
  assert.match(JSON.stringify(ch.updates.at(-1)), /这次一条都没确认/);
  assert.deepEqual(state(f.ids).map(([s]) => s), TRIO.map(() => "pending_confirm"));
  assert.deepEqual(f.ids.flatMap(runs), []);
  assert.equal((await click(ch, button(ch.updates.at(-1), "publish.approve"))).ok, true);
  assert.deepEqual(state(f.ids).map(([s]) => s), ["queued", "queued", "pending_confirm"]);
});

test("ACC-user-time-02 命令行带 --seen：看过后被占，整批不排并给最新读数", async () => {
  const f = trio("命令行被占"), marks = seen(f);
  occupy(f.accounts.bilibili, later(DAY));
  const daemon = await startDaemon({ offline: true, port: 0, handlers: h });
  try {
    const cli = fileURLToPath(new URL("../../cli/src/hifabu.mjs", import.meta.url));
    const err = await promisify(execFile)(process.execPath, [cli, "publish", "approve", "--cut", f.cuts[0], "--seen", marks.join(",")]).then(() => assert.fail("应当被拒绝"), (e) => JSON.parse(e.stdout).error);
    assert.equal(err.code, "confirm_stale");
    assert.equal(err.current.length, 3);
    assert.deepEqual(state(f.ids).map(([s]) => s), TRIO.map(() => "pending_confirm"));
    assert.deepEqual(f.ids.flatMap(runs), []);
  } finally {
    await daemon.close();
  }
});

// ================================================================== ACC-user-time-03（日历页面在 works-calendar-edit.test.mjs）

const item = (id, to) => {
  const [r] = h["publish.list"]({ group: null, from: row(id).scheduled_at, to: row(id).scheduled_at }).rows?.filter((x) => x.id === id) ?? [];
  const rev = r?.rev ?? store.showWork(row(id).work_id).cuts.find((c) => c.id === row(id).cut_id).rev;
  return { publishId: id, at: row(id).scheduled_at, state: row(id).state, rev, to };
};
const reschedule = (items) => h["publish.reschedule"]({ requestId: `req-${++seq}`, items });

test("ACC-user-time-03 选的时间和建议一样也算选过：只改来源、更新版本、留事件；再存一次不写库", () => {
  const at = later(8 * DAY);
  const f = fixture("同时间", [{ platform: "bilibili", source: "system", at }]);
  const rev = store.showWork(f.workId).cuts[0].rev;
  const moves = () => db().prepare("SELECT COUNT(*) n FROM event WHERE type = 'schedule.moved'").get().n;
  const events = moves();
  const done = reschedule([item(f.ids[0], at)]);
  assert.equal(done.saved, true);
  assert.deepEqual(state(f.ids), [["pending_confirm", at, "user"]]);
  assert.equal(store.showWork(f.workId).cuts[0].rev, rev + 1);
  assert.equal(moves(), events + 1);
  assert.equal(reschedule([item(f.ids[0], at)]).saved, false);
  assert.equal(store.showWork(f.workId).cuts[0].rev, rev + 1);
  assert.equal(moves(), events + 1);

  // 撤销把来源也还回去，时间一直没动。
  reschedule(done.undo);
  assert.deepEqual(state(f.ids), [["pending_confirm", at, "system"]]);
});

test("ACC-user-time-03 撤销逐条恢复精确时间、来源、交片指定时间和顺延提示", () => {
  const at = later(9 * DAY) + 789;
  const f = fixture("撤销", [
    { platform: "bilibili", source: "system", at },
    { platform: "douyin", source: "delivery", at: at + HOUR, requestedAt: at },
    { platform: "xiaohongshu", source: "user", at: at + 2 * HOUR },
  ]);
  const snap = () => f.ids.map((id) => { const r = row(id); return [r.scheduled_at, r.time_source, r.requested_at]; });
  const before = snap();
  const to = later(12 * DAY);
  const done = reschedule(f.ids.map((id) => item(id, to)));
  assert.deepEqual(snap(), f.ids.map(() => [to, "user", null]));
  assert.equal(view(f, 1).originalAt, undefined);
  reschedule(done.undo);
  assert.deepEqual(snap(), before);
  assert.equal(view(f, 1).originalAt, at);
});

test("ACC-user-time-03 撤销的原值以服务端记录为准，请求里改了就拒绝；版本变了、原时间被占照旧拒绝", () => {
  const at = later(14 * DAY), to = later(15 * DAY);
  const f = fixture("伪造", [{ platform: "bilibili", source: "delivery", at, requestedAt: at - HOUR }]);
  const { undo } = reschedule([item(f.ids[0], to)]);
  const moved = state(f.ids);
  assert.throws(() => reschedule([{ ...undo[0], to: at + HOUR }]), /记录对不上/);
  assert.throws(() => reschedule([{ ...undo[0], undoOf: "没有这次" }]), /记录对不上/);
  assert.deepEqual(state(f.ids), moved);
  const other = store.createWork({ title: "占了原时间", assetPath: asset });
  const busy = store.createPublish({ workId: other.id, accountId: f.accounts.bilibili, scheduledAt: at, timeSource: "user", mode: "auto" }).id;
  assert.equal(caught(() => reschedule(undo)).code, "plan_min_gap");
  db().prepare("DELETE FROM publish WHERE id = ?").run(busy);
  db().prepare("UPDATE cut SET rev = rev + 1 WHERE id = ?").run(f.cuts[0]);
  assert.throws(() => reschedule(undo), /变了/);
  assert.deepEqual(state(f.ids), moved);
});

test("ACC-user-time-03 升级前打开的页面发来的撤销没有 undoOf：认得出的拒绝并提示刷新，认不出的按普通改期", () => {
  const at = later(20 * DAY) + 321, to = later(21 * DAY);
  const f = fixture("旧页面撤销", [{ platform: "bilibili", source: "system", at }, { platform: "douyin", source: "system", at }]);
  const { undo } = reschedule(f.ids.map((id) => item(id, to)));
  // 旧版记录里没有 undoOf 和原值。
  const event = db().prepare("SELECT id, payload_json FROM event WHERE type = 'schedule.moved' ORDER BY rowid DESC LIMIT 1").get();
  const { originals: _, ...payload } = JSON.parse(event.payload_json);
  const old = undo.map(({ undoOf: __, ...u }) => u);
  db().prepare("UPDATE event SET payload_json = ? WHERE id = ?").run(JSON.stringify({ ...payload, result: { ...payload.result, undo: old } }), event.id);
  const moved = state(f.ids);
  for (const items of [old, [...old].reverse()]) {
    const err = caught(() => reschedule(items));
    assert.equal(err.code, "E_UNDO_OUTDATED");
    assert.match(err.message, /没有执行。请刷新页面后再改/);
    assert.deepEqual(state(f.ids), moved);
  }
  // 边界：只挪其中一条、或目标差一点，都不是那次撤销，存成人选的时间，不冒充撤销成功。
  const one = reschedule([old.find((u) => u.publishId === f.ids[0])]);
  assert.equal(one.moved[0].timeSource, "user");
  assert.deepEqual(state(f.ids)[0], ["pending_confirm", at, "user"]);
});

// ================================================================== ACC-user-time-04

test("ACC-user-time-04 三种来源的待确认稿到点后都没有发布尝试；已确认的稿不受来源影响", async () => {
  const past = Date.now() - HOUR;
  const f = fixture("到点", [
    { platform: "bilibili", source: "system", at: past },
    { platform: "douyin", source: "delivery", at: past, requestedAt: past },
    { platform: "xiaohongshu", source: "user", at: past },
  ]);
  const before = calls.length;
  db().exec("DELETE FROM run"); // 前面用例排的任务不参与
  for (let i = 0; i < 4; i++) await runner().tick();
  assert.deepEqual(state(f.ids).map(([s, at]) => [s, at]), f.ids.map(() => ["pending_confirm", past]));
  assert.deepEqual(f.ids.flatMap(runs), []);
  assert.equal(calls.length, before, "没有任何适配器调用");

  // 人确认之后才发：证明上面不是队列坏了。
  h["publish.approve"]({ seen: seen(f), at: later(DAY) });
  db().prepare("UPDATE run SET run_after = ? WHERE kind = 'publish' AND state = 'queued'").run(Date.now() - 1);
  for (let i = 0; i < 4; i++) await runner().tick();
  assert.deepEqual(calls.slice(before).sort(), [...f.ids].sort());

  // 选好时间确认的、升级前已确认的（来源是系统排的）都照常显示和排队。
  const g = fixture("已确认", [{ platform: "bilibili", source: "user", at: later(DAY) }]);
  h["publish.approve"]({ publishId: g.ids[0] });
  db().prepare("UPDATE publish SET time_source = 'system' WHERE id = ?").run(g.ids[0]);
  const page = await openPage("work", g);
  assert.match(page.main.innerHTML, new RegExp(`已确认 · .*${clock(later(DAY)).slice(11)} 发`));
  assert.deepEqual(state(g.ids).map(([s]) => s), ["queued"]);
  assert.equal(runs(g.ids[0]).length, 1);
});
