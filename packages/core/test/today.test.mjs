// issue #147 · ACC-v2-today-01 / ACC-v2-group-01 / ACC-v2-base-01
// hifabu today 四块、work / today / stats 默认只看当前账号组、和平时比的倍数。
// 只用临时库和假数据：不登录、不发布、不采集任何真实账号。
import { test, after, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";

const HOME = mkdtempSync(join(tmpdir(), "vk-today-"));
process.env.HIFABU_HOME = HOME;

const core = await import("../src/index.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { buildToday } = await import("../src/overview.mjs");
const { queuePublish } = await import("../src/runner.mjs");
const { buildConfirmCard, buildEventCard } = await import("../src/cards.mjs");
const { baselineFor, median, play24hOf, BASELINE_DEFAULTS } = await import("../src/baseline.mjs");
const { updateConfig } = await import("../src/config.mjs");
const { recordSnapshot } = await import("../src/publish-flow.mjs");

after(() => core.close());

const handlers = createCoreHandlers({ adapters: ["tiktok", "bilibili", "xiaohongshu"].map((platform) => ({ platform })), log: () => {} });
const asset = join(HOME, "a.mp4");
writeFileSync(asset, "fake video");

const HOUR = 3600e3;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 10, 15, 12, 0, 0);
let seq = 0;
const id = (p) => `${p}_t${++seq}`;

core.migrate();
const conn = () => core.open();

function group(name) {
  return handlers["group.add"]({ name });
}
const account = (g, platform, name) => handlers["account.add"]({ platform, name, group: g.name }).id;

/** 直接写一条发布与它的快照：测的是聚合口径，不经过调度和适配器。 */
function insertPublish({ workId, accountId, state = "published", publishedAt = null, scheduledAt = null, updatedAt = null, cutId = null, play = null, snapshotAt = null, error = null }) {
  const pid = id("pub");
  const { platform } = conn().prepare("SELECT platform FROM account WHERE id = ?").get(accountId);
  const externalId = play == null ? null : platform === "bilibili" ? `BV${String(seq).padStart(10, "0")}` : String(720_000_000_000_000 + seq);
  conn()
    .prepare(
      `INSERT INTO publish (id, work_id, account_id, state, scheduled_at, published_at, cut_id, error_code, error_message, created_at, updated_at, external_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(pid, workId, accountId, state, scheduledAt, publishedAt, cutId, error?.code ?? null, error?.message ?? null, 1 + seq, updatedAt ?? 1 + seq, externalId);
  if (play != null) {
    recordSnapshot({ publishId: pid, capturedAt: snapshotAt ?? publishedAt + DAY, source: "api", status: "ok", metrics: { play } });
  }
  return pid;
}

const newWork = (title, cutTitles = [title]) =>
  handlers["work.add"]({
    title,
    source: join(HOME, `${title}.json`),
    cuts: cutTitles.map((t) => ({ title: t, versions: [{ language: "zh", asset }] })),
  });

/** 在一个账号上依次造 n 条各隔一天、24 小时播放为 plays[i] 的已发布发布，返回最后一条之后的时间点。 */
function history(accountId, plays, { endAt = NOW - 10 * DAY } = {}) {
  const w = newWork(`历史-${accountId}`).id;
  return plays.map((play, i) =>
    insertPublish({ workId: w, accountId, publishedAt: endAt - (plays.length - i) * DAY, play }),
  );
}

test("ACC-done-01/02 收走混合待办、保留已发布记录，恢复抖音时仍提示核对", () => {
  const g = group("都处理完了");
  const { id: workId, work: { cuts: [{ id: cutId }] } } = newWork("作品 A");
  const publish = (platform, state, fields) => insertPublish({
    workId, cutId, accountId: account(g, platform, `settle-${platform}`), state, ...fields,
  });
  const pending = publish("bilibili", "pending_confirm");
  const uncertain = publish("douyin", "notify_pending", { error: { code: "result_unconfirmed", message: "结果待确认" } });
  const blocked = publish("tiktok", "blocked");
  const draft = publish("shipinhao", "draft_pending");
  const sent = publish("xiaohongshu", "published", { publishedAt: NOW - 2 * DAY });
  const overrides = { title: "原文案", pendingEdit: { title: "新文案", deliveryId: "delivery_a" } };
  conn().prepare("UPDATE publish SET overrides_json = ? WHERE id = ?").run(JSON.stringify(overrides), sent);

  const today = () => buildToday({ groupId: g.id, now: NOW });
  assert.ok(today().awaiting.some((w) => w.workId === workId));
  assert.ok(today().problems.some((p) => p.publishId === sent));
  assert.ok(today().results.some((p) => p.publishId === sent));

  const result = handlers["work.settle"]({ workId });
  assert.deepEqual(result, { canceled: [pending, uncertain, blocked, draft], editsCleared: [sent], running: [] });
  assert.equal(result.canceled.length + result.editsCleared.length, 5);
  const row = (id) => conn().prepare("SELECT * FROM publish WHERE id = ?").get(id);
  for (const id of result.canceled) {
    assert.equal(row(id).state, "canceled");
    const event = conn().prepare("SELECT payload_json FROM event WHERE type = 'publish.state_changed' AND publish_id = ?").get(id);
    assert.equal(JSON.parse(event.payload_json).reason, "你标了这个作品都处理完了");
  }
  assert.equal(row(sent).state, "published");
  assert.deepEqual(JSON.parse(row(sent).overrides_json), { title: "原文案" });
  const trace = conn().prepare("SELECT payload_json FROM event WHERE type = 'publish.edit_discarded' AND publish_id = ?").get(sent);
  assert.deepEqual(JSON.parse(trace.payload_json), { deliveryId: "delivery_a", message: "你选了不改了" });
  const workEvents = conn().prepare("SELECT payload_json FROM event WHERE type = 'work.settled' AND publish_id IS NULL").all();
  const workEvent = workEvents.map((e) => JSON.parse(e.payload_json)).filter((e) => e.workId === workId);
  assert.equal(workEvent.length, 1);
  for (const key of ["canceled", "editsCleared", "running"]) assert.deepEqual(workEvent[0][key], result[key]);
  assert.ok(!JSON.stringify(today()).includes(workId));
  assert.ok(!handlers.today({ group: g.id }).canceled.some((p) => p.workId === workId));
  const workPublishes = handlers["work.show"]({ workId, group: g.id }).work.cuts.flatMap((c) => c.publishes);
  assert.ok(workPublishes.filter((p) => p.state === "canceled").every((p) => p.restorable));
  assert.ok(workPublishes.some((p) => p.id === sent && p.state === "published"));

  assert.deepEqual(handlers["work.settle"]({ workId }), { canceled: [], editsCleared: [], running: [] });
  const fresh = publish("youtube", "pending_confirm");
  const pendingIds = () => today().awaiting.flatMap((w) => w.cuts.flatMap((c) => c.publishes.map((p) => p.publishId)));
  assert.deepEqual(pendingIds(), [fresh]);
  const restored = handlers["publish.restore"]({ publishId: uncertain });
  assert.equal(restored.state, "pending_confirm");
  assert.match(restored.reconfirmReason, /先到抖音里看一眼/);
  assert.ok(pendingIds().includes(uncertain));
});

test("ACC-done-01/02 正在发布的稿继续，排队的发布任务一起取消", () => {
  const g = group("一边发一边收");
  const { id: workId } = newWork("作品 B");
  const pending = insertPublish({ workId, accountId: account(g, "bilibili", "running-pending"), state: "pending_confirm" });
  const running = insertPublish({ workId, accountId: account(g, "douyin", "running-now"), state: "auto_running" });
  const result = handlers["work.settle"]({ workId });
  assert.deepEqual(result, {
    canceled: [pending], editsCleared: [],
    running: [{ publishId: running, platform: "douyin", message: "抖音正在发，没收" }],
  });
  const today = buildToday({ groupId: g.id });
  assert.deepEqual(today.awaiting, []);
  assert.deepEqual(today.scheduled.map((p) => [p.publishId, p.state]), [[running, "auto_running"]]);

  const extraWorkId = newWork("其他可收状态").id;
  const queuedAccount = account(g, "youtube", "settle-queued");
  const queued = insertPublish({ workId: extraWorkId, accountId: queuedAccount, state: "queued" });
  const runId = queuePublish({ id: queued, account_id: queuedAccount }, { runAfter: Date.now() + HOUR });
  const shipinhao = account(g, "shipinhao", "settle-remaining");
  const additional = ["skipped", "failed", "expired", "notify_pending", "canceled", "draft_running"].map((state) =>
    insertPublish({ workId: extraWorkId, accountId: shipinhao, state }));
  const privateId = insertPublish({
    workId: extraWorkId, accountId: account(g, "xiaohongshu", "settle-private"), state: "published_limited",
    error: { code: "visibility_forced_private", message: "平台锁成私享" },
  });
  assert.ok(buildToday({ groupId: g.id }).problems.some((p) => p.publishId === privateId));
  const extra = handlers["work.settle"]({ workId: extraWorkId });
  assert.deepEqual(extra.canceled, [queued, ...additional.slice(0, 4)]);
  assert.deepEqual(extra.running, [{ publishId: additional[5], platform: "shipinhao", message: "视频号正在发，没收" }]);
  assert.equal(conn().prepare("SELECT state FROM run WHERE id = ?").get(runId).state, "canceled");
  assert.ok(!buildToday({ groupId: g.id }).problems.some((p) => p.publishId === privateId));
  assert.equal(conn().prepare("SELECT state FROM publish WHERE id = ?").get(privateId).state, "published_limited");
});

// ---------------------------------------------------------------- 倍数口径

test("ACC-v2-base-01 median：奇偶个数", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([]), null);
});

test("ACC-v2-base-01 历史不足 5 条不给倍数；够 5 条才给", () => {
  const g = group("基线组");
  const acc = account(g, "tiktok", "@base");
  history(acc, [100, 100, 100, 100]); // 4 条
  const w = newWork("目标").id;
  const target = insertPublish({ workId: w, accountId: acc, publishedAt: NOW - 2 * DAY, play: 500 });

  const few = baselineFor({ publishId: target, accountId: acc, publishedAt: NOW - 2 * DAY });
  assert.equal(few.multiple, null, "4 条历史不给倍数");
  assert.equal(few.verdict, null);
  assert.equal(few.historyCount, 4);
  assert.match(few.reason, /历史不足 5 条/);
  assert.equal(few.play24h, 500, "播放数本身还是给的");

  history(acc, [100]); // 补到 5 条（更早的）
  const enough = baselineFor({ publishId: target, accountId: acc, publishedAt: NOW - 2 * DAY });
  assert.equal(enough.historyCount, 5);
  assert.equal(enough.multiple, 5);
  assert.equal(enough.verdict, "better");
  assert.equal(enough.verdictLabel, "比平时好");
});

test("ACC-v2-base-01 倍数 = 24 小时播放 ÷ 最近 20 条的中位数；2 倍以上好、一半以下差、阈值可配", () => {
  const g = group("阈值组");
  const acc = account(g, "bilibili", "@thr");
  // 25 条：最早的 5 条是 1000（窗口外），最近 20 条中位数是 100。
  history(acc, [...Array(5).fill(1000), ...Array(20).fill(100)]);
  const at = NOW - 3 * DAY;
  const w = newWork("阈值作品").id;
  const mk = (play) => insertPublish({ workId: w, accountId: acc, publishedAt: at, play });
  const probe = (pid) => baselineFor({ publishId: pid, accountId: acc, publishedAt: at });

  const good = probe(mk(200));
  assert.equal(good.baselineMedian, 100, "只取最近 20 条，窗口外的 1000 不参与");
  assert.equal(good.historyCount, 20);
  assert.equal(good.multiple, 2);
  assert.equal(good.verdict, "better", "正好 2 倍算好");

  const bad = probe(mk(50));
  assert.equal(bad.multiple, 0.5);
  assert.equal(bad.verdict, "worse", "正好一半算差");
  assert.equal(bad.verdictLabel, "比平时差");

  const normal = probe(mk(120));
  assert.equal(normal.multiple, 1.2);
  assert.equal(normal.verdict, "normal");

  updateConfig({ baseline: { good: 1.1, bad: 0.9 } });
  try {
    assert.equal(probe(mk(120)).verdict, "better", "阈值写在 config.json 的 baseline 里，可以改");
  } finally {
    updateConfig({ baseline: { good: BASELINE_DEFAULTS.good, bad: BASELINE_DEFAULTS.bad } });
  }
});

test("ACC-v2-base-01 平时是 0 不给倍数；只在 7 天时采过一次的不冒充 24 小时", () => {
  const g = group("边界组");
  const acc = account(g, "tiktok", "@edge");
  history(acc, [0, 0, 0, 0, 0]);
  const w = newWork("边界作品").id;
  const target = insertPublish({ workId: w, accountId: acc, publishedAt: NOW - 3 * DAY, play: 10 });
  const zero = baselineFor({ publishId: target, accountId: acc, publishedAt: NOW - 3 * DAY });
  assert.equal(zero.multiple, null);
  assert.match(zero.reason, /中位数是 0/);

  const late = insertPublish({ workId: w, accountId: acc, publishedAt: NOW - 20 * DAY, play: 999, snapshotAt: NOW - 13 * DAY });
  assert.equal(play24hOf(late, NOW - 20 * DAY), null, "+7d 的快照不是 24 小时的数");
  const none = baselineFor({ publishId: late, accountId: acc, publishedAt: NOW - 20 * DAY });
  assert.equal(none.multiple, null);
  assert.match(none.reason, /24 小时/);
});

test("ACC-v2-base-01 不同平台不相加、不互相比：基线只来自同一个账号", () => {
  const g = group("跨平台组");
  const tt = account(g, "tiktok", "@cross-tt");
  const bili = account(g, "bilibili", "@cross-bili");
  history(tt, Array(10).fill(10000)); // 抖音类账号很大
  history(bili, [10, 10, 10]); // B 站账号只有 3 条
  const w = newWork("跨平台作品").id;
  const at = NOW - 2 * DAY;
  const biliPub = insertPublish({ workId: w, accountId: bili, publishedAt: at, play: 50 });
  const ttPub = insertPublish({ workId: w, accountId: tt, publishedAt: at, play: 30000 });

  const b = baselineFor({ publishId: biliPub, accountId: bili, publishedAt: at });
  assert.equal(b.historyCount, 3, "B 站账号只数自己的 3 条，不借抖音的历史凑数");
  assert.equal(b.multiple, null);
  const t = baselineFor({ publishId: ttPub, accountId: tt, publishedAt: at });
  assert.equal(t.baselineMedian, 10000);
  assert.equal(t.multiple, 3);

  // today 的 results 也一样：每行是一条平台稿自己的数，没有任何合计字段。
  const today = handlers["today"]({ group: g.name });
  const rows = today.results.filter((r) => r.workId === w);
  assert.equal(rows.length, 2);
  assert.equal(rows.find((r) => r.platform === "bilibili").multiple, null);
  assert.equal(rows.find((r) => r.platform === "tiktok").multiple, 3);
  const flat = JSON.stringify(today);
  assert.ok(!/"(total|sum)Play|"totalViews|"plays"/.test(flat), "没有跨平台合计");
});

test("stats.works 每条带 24 小时播放与倍数", () => {
  const g = group("统计组");
  const acc = account(g, "tiktok", "@stat");
  history(acc, Array(5).fill(100));
  const w = newWork("统计作品").id;
  const pid = insertPublish({ workId: w, accountId: acc, publishedAt: NOW - 2 * DAY, play: 300 });
  const { rows } = handlers["stats.works"]({ group: g.name });
  const row = rows.find((r) => r.publishId === pid);
  assert.equal(row.baseline.multiple, 3);
  assert.ok(!("accountId" in row), "内部键不外泄");
});

// ---------------------------------------------------------------- 账号组

test("ACC-v2-group-01 两个账号组互不串；默认当前组，--group 指定；能看到其他组各有几件事", () => {
  const a = group("互不串 A");
  const accA = account(a, "tiktok", "@iso-a");
  const wa = newWork("A 的作品", ["A 长片", "A 短片", "A 第三支"]);
  const [ca1, ca2, ca3] = wa.work.cuts.map((c) => c.id);
  insertPublish({ workId: wa.id, accountId: accA, state: "pending_confirm", cutId: ca1 });
  insertPublish({ workId: wa.id, accountId: accA, state: "pending_confirm", cutId: ca2 });
  insertPublish({ workId: wa.id, accountId: accA, state: "failed", cutId: ca3, error: { code: "E_A", message: "A 失败了" } });

  const b = group("互不串 B"); // group.add 会把 B 设成当前组
  const accB = account(b, "bilibili", "@iso-b");
  const wb = newWork("B 的作品");
  insertPublish({ workId: wb.id, accountId: accB, state: "pending_confirm", cutId: wb.work.cuts[0].id });
  insertPublish({ workId: wb.id, accountId: accB, state: "queued", scheduledAt: NOW + HOUR });

  // 默认：当前组 B
  const dflt = handlers["today"]({});
  assert.equal(dflt.group.name, b.name);
  assert.deepEqual(dflt.awaiting.map((w) => w.title), ["B 的作品"]);
  assert.equal(dflt.problems.length, 0, "A 的失败不串进 B");
  assert.equal(dflt.scheduled.length, 1);
  const otherA = dflt.others.find((o) => o.group.name === a.name);
  assert.equal(otherA.awaiting, 2, "A 有 2 支成片等确认");
  assert.equal(otherA.problems, 1);
  assert.equal(otherA.total, 3);
  assert.ok(!dflt.others.some((o) => o.group.name === b.name), "others 不含当前组自己");

  // --group A
  const asA = handlers["today"]({ group: a.name });
  assert.deepEqual(asA.awaiting.map((w) => w.title), ["A 的作品"]);
  assert.equal(asA.awaiting[0].cuts.length, 2, "按成片分（第三支是失败的，不在等确认里）");
  assert.equal(asA.problems.length, 1);
  assert.equal(asA.problems[0].error.message, "A 失败了");
  assert.equal(asA.scheduled.length, 0);
  assert.equal(asA.others.find((o) => o.group.name === b.name).total, 1);

  // work.list / work.show 同样按组
  const titles = (res) => res.works.map((w) => w.title);
  assert.ok(titles(handlers["work.list"]({})).includes("B 的作品"));
  assert.ok(!titles(handlers["work.list"]({})).includes("A 的作品"), "work.list 默认只看当前组");
  assert.ok(titles(handlers["work.list"]({ group: a.name })).includes("A 的作品"));
  assert.ok(!titles(handlers["work.list"]({ group: a.name })).includes("B 的作品"));
  const shownB = handlers["work.show"]({ workId: wa.id, group: b.name }).work;
  assert.equal(shownB.cuts.flatMap((c) => c.publishes).length, 0, "B 组看 A 的作品，看不到 A 账号的平台稿");
  const shownA = handlers["work.show"]({ workId: wa.id, group: a.name }).work;
  assert.equal(shownA.cuts.flatMap((c) => c.publishes).length, 3);
  assert.equal(shownA.status.key, "problem", "状态按这个组的平台稿推出");

  assert.throws(() => handlers["today"]({ group: "没有这个组" }), /没有这个账号组/);
});

// ---------------------------------------------------------------- today 四块

test("ACC-today-stale-01 用每条待办的计划时间或更新时间判断整张作品卡片", () => {
  const g = group("今天旧作品");
  const accounts = [
    account(g, "bilibili", "@old-bili"),
    account(g, "tiktok", "@old-tiktok"),
  ];
  const cutoff = NOW - 3 * DAY;
  const pending = { state: "pending_confirm", scheduledAt: cutoff - 1, updatedAt: NOW };
  const cases = [
    ["全部过期", [pending, { state: "blocked", scheduledAt: cutoff - DAY }], true],
    ["一条将来", [pending, { ...pending, scheduledAt: NOW + DAY }], false],
    ["一条近期待办", [pending, { state: "blocked", scheduledAt: cutoff + 1 }], false],
    ["正好 72 小时", [{ ...pending, scheduledAt: cutoff }], true],
    ["差 1 毫秒满 72 小时", [{ ...pending, scheduledAt: cutoff + 1 }], false],
    ["未排期但更新时间过期", [{ state: "pending_confirm", updatedAt: cutoff - 1 }], true],
    ["未排期但更新时间较近", [{ state: "pending_confirm", updatedAt: cutoff + 1 }], false],
    ["正在自动发布", [pending, { state: "auto_running", scheduledAt: cutoff - DAY }], false],
    ["正在发平台草稿", [pending, { state: "draft_running", scheduledAt: cutoff - DAY }], false],
    ["有已确认的新计划", [pending, { state: "queued", scheduledAt: NOW + DAY }], false],
    ["只有已经发布的稿", [{ state: "published", publishedAt: cutoff - DAY }], false],
  ];
  const expected = [];
  const awaitingIds = [];
  for (const [title, rows, stale] of cases) {
    const { id: workId, work: { cuts: [{ id: cutId }] } } = newWork(title);
    if (stale) expected.push(workId);
    if (rows.some((row) => row.state === "pending_confirm")) awaitingIds.push(workId);
    rows.forEach((row, index) => insertPublish({ workId, cutId, accountId: accounts[index], ...row }));
  }
  const today = buildToday({ groupId: g.id, now: NOW });
  assert.deepEqual(today.staleWorkIds, expected);
  assert.deepEqual(today.awaiting.map((w) => w.workId), awaitingIds, "旧作品照常进入待确认计数");
  assert.equal(today.problems.length, 2, "旧作品的失败稿照常进入问题计数");
});

test("ACC-v2-today-01 四块：等确认按成片、出了问题、等时间按时间排、满 24 小时的结果", () => {
  const g = group("今天组");
  const tt = account(g, "tiktok", "@today-tt");
  const xhs = account(g, "xiaohongshu", "@today-xhs");
  history(tt, Array(5).fill(100));

  const w = newWork("今天作品", ["长片", "短片"]);
  const [long, short] = w.work.cuts.map((c) => c.id);
  insertPublish({ workId: w.id, accountId: tt, state: "pending_confirm", cutId: long });
  insertPublish({ workId: w.id, accountId: xhs, state: "pending_confirm", cutId: long });
  insertPublish({ workId: w.id, accountId: tt, state: "skipped", cutId: short });
  insertPublish({ workId: w.id, accountId: xhs, state: "blocked", cutId: short, error: { code: "E_X", message: "需要重新登录" } });

  const late = insertPublish({ workId: w.id, accountId: tt, state: "queued", scheduledAt: NOW + 5 * HOUR });
  const early = insertPublish({ workId: w.id, accountId: tt, state: "queued", scheduledAt: NOW + HOUR });
  const nodate = insertPublish({ workId: w.id, accountId: tt, state: "queued", scheduledAt: null });

  const old = insertPublish({ workId: w.id, accountId: tt, publishedAt: NOW - 2 * DAY, play: 400 });
  const fresh = insertPublish({ workId: w.id, accountId: tt, publishedAt: NOW - 3 * HOUR }); // 还没满 24 小时

  // 用例里的时间都相对固定的 NOW；把 Date 钉在 NOW，否则真实日期一过，"没满 24 小时"就会翻成满了。
  mock.timers.enable({ apis: ["Date"], now: NOW });
  let today;
  try { today = handlers["today"]({ group: g.name }); } finally { mock.timers.reset(); }
  assert.deepEqual(Object.keys(today).filter((k) => ["awaiting", "problems", "scheduled", "results"].includes(k)).sort(), ["awaiting", "problems", "results", "scheduled"]);

  // 等确认：只有长片；先不发的短片不催。
  assert.equal(today.awaiting.length, 1);
  assert.deepEqual(today.awaiting[0].cuts.map((c) => c.title), ["长片"]);
  const pubs = today.awaiting[0].cuts[0].publishes;
  assert.deepEqual(pubs.map((p) => p.platform).sort(), ["tiktok", "xiaohongshu"]);
  assert.ok(pubs.every((p) => !Object.hasOwn(p, "perItem")));

  assert.equal(today.problems.length, 1);
  assert.equal(today.problems[0].error.message, "需要重新登录");

  assert.deepEqual(today.scheduled.map((p) => p.publishId), [early, late, nodate], "按时间排，没有时间的最后");

  const ids = today.results.map((r) => r.publishId);
  assert.ok(ids.includes(old));
  assert.ok(!ids.includes(fresh), "没满 24 小时的不在结果里");
  const row = today.results.find((r) => r.publishId === old);
  assert.equal(row.play24h, 400);
  assert.equal(row.multiple, 4);
  assert.equal(row.verdictLabel, "比平时好");
});

test("ACC-v3-fid-02 stats.works 每条带作品 / 成片 / 发布时间，数据页据此画点图并链到作品", () => {
  const g = group("数据页组");
  const acc = account(g, "tiktok", "@datapage");
  const work = newWork("数据页作品", ["长版", "短版"]);
  const cut = work.cuts?.[1] ?? null;
  const cutId = cut?.id ?? conn().prepare("SELECT id FROM cut WHERE work_id = ? ORDER BY rowid DESC").get(work.id).id;
  const at = NOW - 2 * DAY;
  const pid = insertPublish({ workId: work.id, accountId: acc, publishedAt: at, cutId, play: 800 });

  const rows = handlers["stats.works"]({ group: g.name }).rows;
  const row = rows.find((r) => r.publishId === pid);
  assert.equal(row.workId, work.id);
  assert.equal(row.cutId, cutId);
  assert.equal(row.cutTitle, "短版");
  assert.equal(row.cutCount, 2);
  assert.equal(row.publishedAt, at);
  assert.equal(row.platform, "tiktok");
  assert.equal(row.baseline.play24h, 800);
  assert.ok(!("accountId" in row), "accountId 是内部键，不外泄");
});

// ---------------------------------------------------------------- 抖音直接发布与旧草稿

test("ACC-douyin-pub-04 旧草稿照常进入今天页，可逐条取消而不影响其他平台稿", () => {
  const g = group("抖音草稿组");
  const dy = account(g, "douyin", "@douyin-draft");
  const sph = account(g, "shipinhao", "视频号");
  const w = newWork("抖音草稿作品");
  const cutId = w.work.cuts[0].id;
  const pid = insertPublish({ workId: w.id, accountId: dy, state: "draft_pending", cutId });
  const pending = insertPublish({ workId: w.id, accountId: sph, state: "pending_confirm", cutId });

  const today = () => handlers["today"]({ group: g.name });
  const rows = () => today().awaiting.flatMap((x) => x.cuts).flatMap((c) => c.publishes);
  const old = rows().find((p) => p.publishId === pid);
  assert.equal(old.platform, "douyin");
  assert.equal(old.state, "draft_pending");
  assert.doesNotMatch(today().definitions.awaiting, /抖音草稿箱|去手机上发/);
  assert.deepEqual(handlers["publish.drop"]({ publishId: pid }), { publishId: pid, state: "canceled" });
  assert.deepEqual(rows().map(({ publishId, state }) => ({ publishId, state })), [{ publishId: pending, state: "pending_confirm" }]);
});

test("ACC-shipinhao-pub-05 视频号旧草稿照常进入今天页，可逐条取消而不影响其他平台稿", () => {
  const g = group("视频号草稿组");
  const dy = account(g, "shipinhao", "旧稿视频号");
  const sph = account(g, "douyin", "抖音");
  const w = newWork("视频号草稿作品");
  const cutId = w.work.cuts[0].id;
  const pid = insertPublish({ workId: w.id, accountId: dy, state: "draft_pending", cutId });
  const pending = insertPublish({ workId: w.id, accountId: sph, state: "pending_confirm", cutId });

  const today = () => handlers["today"]({ group: g.name });
  const rows = () => today().awaiting.flatMap((x) => x.cuts).flatMap((c) => c.publishes);
  const old = rows().find((p) => p.publishId === pid);
  assert.equal(old.platform, "shipinhao");
  assert.equal(old.state, "draft_pending");
  assert.doesNotMatch(today().definitions.awaiting, /视频号草稿箱|去手机上发/);
  assert.deepEqual(handlers["publish.drop"]({ publishId: pid }), { publishId: pid, state: "canceled" });
  assert.deepEqual(rows().map(({ publishId, state }) => ({ publishId, state })), [{ publishId: pending, state: "pending_confirm" }]);
});

test("ACC-unconfirmed-01/04 今天读模型按结果码区分三平台的待核对稿", () => {
  const g = group("发布回读组");
  const w = newWork("回读作品");
  const error = { code: "result_unconfirmed", message: "没能核对发布结果" };
  const expected = ["douyin", "xiaohongshu", "youtube"].map((platform) => {
    const accountId = account(g, platform, `${platform} 回读号`);
    const publishId = insertPublish({ workId: w.id, accountId, state: "notify_pending", cutId: w.work.cuts[0].id, error });
    return { platform, publishId, error };
  });
  const today = handlers["today"]({ group: g.name });
  assert.equal(today.awaiting.length, 0);
  assert.deepEqual(new Set(today.problems.map(({ platform, publishId, error }) => ({ platform, publishId, error }))), new Set(expected));
});

test("ACC-relogin-01/04 今天单独数等待重登的平台稿，确认面板链接到对应账号", async () => {
  const g = group("等登录组");
  const xhs = account(g, "xiaohongshu", "等登录小红书");
  const bili = account(g, "bilibili", "B站");
  const w = newWork("等重新登录", ["第一支", "第二支"]);
  const [first, second] = w.work.cuts;
  const add = (accountId, cutId, state, error) => insertPublish({ workId: w.id, accountId, cutId, state, error });
  const held = [add(xhs, first.id, "queued"), add(xhs, second.id, "queued")];
  const pending = add(bili, first.id, "pending_confirm");
  const review = add(bili, second.id, "notify_pending", { code: "result_unconfirmed", message: "需要核对" });
  conn().prepare("UPDATE account SET state = 'expired' WHERE id = ?").run(xhs);

  const today = handlers.today({ group: g.name });
  assert.deepEqual(today.waitingForLogin.map(({ platform, count }) => ({ platform, count })), [{ platform: "xiaohongshu", count: 2 }]);
  assert.deepEqual(today.waitingForLogin[0].publishes.map((p) => p.publishId), held);
  assert.deepEqual(today.awaiting.flatMap((work) => work.cuts.flatMap((cut) => cut.publishes.map((p) => p.publishId))), [pending]);
  assert.deepEqual(today.problems.map((p) => p.publishId), [review]);
  const work = handlers["work.show"]({ workId: w.id, group: g.name }).work;

  const main = { addEventListener() {}, querySelectorAll: () => [] };
  const win = { VK: {
    ready: async () => {}, current: () => ({ name: g.name }), works: async () => ({ works: [] }),
    today: async () => today, work: async () => ({ work }), media: () => "/media", request: async () => ({}),
  }, addEventListener() {} };
  const doc = { readyState: "loading", getElementById: () => main, addEventListener() {}, querySelectorAll: () => [], documentElement: {} };
  const sandbox = vm.createContext({ window: win, document: doc, MutationObserver: class { observe() {} }, console });
  for (const file of ["shell.js", "panel.js", "today.html"]) {
    const source = readFileSync(new URL(`../../web/public/${file}`, import.meta.url), "utf8");
    await vm.runInContext(file.endsWith(".html") ? source.match(/<script>([\s\S]*?)<\/script>/)[1] : source, sandbox);
  }
  assert.match(main.innerHTML, /2 条已确认，等你重新登录小红书/);
  assert.match(main.innerHTML, /已确认，等你重新登录小红书后发/);
  const loginLink = `href="system.html#tab=accounts&account=${xhs}">重新登录`;
  assert.equal(main.innerHTML.slice(main.innerHTML.indexOf("<section data-waiting-for-login")).split(loginLink).length - 1, 2);
  const panel = win.VKPanel({ opened: new Set(), ver: new Map() });
  const confirmation = panel.confirmPanel(work, work.cuts.find((cut) => cut.id === first.id));
  assert.ok(confirmation.includes(loginLink), confirmation);
  assert.match(confirmation, /已确认，等你重新登录小红书后发/);
  assert.doesNotMatch(main.innerHTML, /正在发/);
});

test("ACC-douyin-pub-04 今天页、Web 确认面板和飞书卡片只对旧抖音稿提示草稿", async () => {
  const shellSrc = readFileSync(new URL("../../web/public/shell.js", import.meta.url), "utf8");
  const panelSrc = readFileSync(new URL("../../web/public/panel.js", import.meta.url), "utf8");
  const todaySrc = readFileSync(new URL("../../web/public/today.html", import.meta.url), "utf8").match(/<script>([\s\S]*?)<\/script>/)[1];
  const publish = { id: "p_dy", platform: "douyin", state: "pending_confirm", title: "抖音标题", scheduledAt: null };
  const cut = { id: "c_dy", title: "抖音成片", versions: [], publishes: [publish] };
  const work = { id: "w_dy", title: "抖音作品", cuts: [cut] };
  const main = { addEventListener() {}, querySelectorAll: () => [] };
  const win = {
    VK: {
      ready: async () => {}, current: () => ({ name: "测试组" }), works: async () => ({ works: [] }),
      today: async () => ({ awaiting: [{ workId: work.id, cuts: [cut] }], problems: [] }),
      work: async () => ({ work }), media: (id) => `/media/${id}`, request: async () => ({}), parseTags: () => [],
    },
    addEventListener() {},
  };
  const doc = { readyState: "loading", getElementById: () => main, addEventListener() {}, querySelectorAll: () => [], documentElement: {} };
  const sandbox = vm.createContext({ window: win, document: doc, MutationObserver: class { observe() {} }, console });
  vm.runInContext(shellSrc, sandbox);
  vm.runInContext(panelSrc, sandbox);
  const panel = win.VKPanel({ opened: new Set(), ver: new Map(), mode: new Map() });
  const renderedToday = async () => {
    await vm.runInContext(todaySrc, sandbox);
    return main.innerHTML;
  };
  const words = /抖音草稿箱|去手机上发/;
  assert.doesNotMatch(panel.confirmPanel(work, cut), words);
  assert.match(panel.confirmPanel(work, cut), /抖音[\s\S]*?公开发布/);
  assert.doesNotMatch(await renderedToday(), words);
  assert.match(main.innerHTML, /公开发布/);
  const confirmCard = JSON.stringify(buildConfirmCard({ cut, index: 1, total: 1, workTitle: work.title, rows: [publish] }));
  assert.doesNotMatch(confirmCard, words);
  assert.match(confirmCard, /公开发布/);

  publish.state = "draft_pending";
  const msg = /这条是之前送进抖音草稿箱的，在手机上发，或者在这里取消/;
  assert.match(panel.confirmPanel(work, cut), msg);
  assert.match(panel.confirmPanel(work, cut), /data-drop="p_dy"/);
  assert.match(await renderedToday(), msg);
  assert.equal(panel.progressText(work), "1 条抖音旧草稿");
  const oldDraft = { type: "publish.needs_human", payload: { kind: "draft_sent", message: "去手机上发" } };
  assert.match(JSON.stringify(buildEventCard(oldDraft, { publish })), msg);
  assert.equal(buildEventCard(oldDraft, { publish: { ...publish, state: "canceled" } }), null);

  cut.publishes.push({ ...publish, id: "p_sph", platform: "shipinhao" });
  const sph = cut.publishes.at(-1);
  const sphWords = /这条是之前送进视频号草稿箱的，在手机上发，或者在这里取消/;
  assert.match(panel.confirmPanel(work, cut), sphWords);
  assert.match(await renderedToday(), sphWords);
  assert.match(panel.progressText(work), /1 条视频号旧草稿/);
  assert.match(JSON.stringify(buildEventCard(oldDraft, { publish: sph })), sphWords);
  sph.state = "pending_confirm";
  assert.doesNotMatch(await renderedToday(), /视频号草稿箱/);
  assert.doesNotMatch(panel.confirmPanel(work, cut), /视频号草稿箱/);
  assert.match(panel.confirmPanel(work, cut), /视频号[\s\S]*?公开发布/);
  const sphCard = JSON.stringify(buildConfirmCard({ cut, index: 1, total: 1, workTitle: work.title, rows: [sph] }));
  assert.doesNotMatch(sphCard, /视频号草稿箱|去手机上发/);
  assert.match(sphCard, /公开发布/);
});

test("ACC-douyin-pub-03 飞书结果待确认卡片在重试前要求先到抖音核对", () => {
  const publish = { id: "p_dy", platform: "douyin", state: "notify_pending", error_code: "result_unconfirmed", error_message: "已点发布，尚未核对到作品" };
  const event = { id: "e_dy", type: "publish.needs_human", payload: { reason: "result_unconfirmed" } };
  const card = buildEventCard(event, { publish, approvalUrl: "http://localhost/approval" });
  assert.match(card.header.title.content, /结果待确认/);
  const actions = card.elements.find((element) => element.tag === "action").actions;
  const retry = actions.find((action) => action.value?.cmd === "publish.retry");
  assert.match(retry.confirm.text.content, /先到抖音「内容管理 → 作品」核对.*可能发两次/);
  assert.ok(!actions.some((action) => action.url));
  const sphCard = buildEventCard(event, { publish: { ...publish, platform: "shipinhao" } });
  const sphRetry = sphCard.elements.find((element) => element.tag === "action").actions.find((action) => action.value?.cmd === "publish.retry");
  assert.match(sphRetry.confirm.text.content, /先到视频号助手「内容管理 → 视频」核对.*可能发两次/);
});

test("ACC-edit-14、ACC-partial-01 文案或预检有问题时打开编辑并聚焦命中的字段", () => {
  const source = readFileSync(new URL("../../web/public/panel.js", import.meta.url), "utf8");
  for (const [platform, field, code] of [
    ["douyin", "title", "copy_too_long"],
    ["shipinhao", "title", "preflight_failed"], ["shipinhao", "body", "preflight_failed"],
  ]) {
    const clicks = [];
    let html = "";
    let focused;
    const win = { VK: { request: async () => ({}), media: () => "/media/v1", parseTags: () => [] }, addEventListener() {} };
    const doc = {
      addEventListener(type, fn) { if (type === "click") clicks.push(fn); },
      querySelectorAll: () => [],
      querySelector(selector) {
        if (!selector.startsWith('[data-edf="p"]') || !html.includes(`data-f="${field}"`)) return null;
        return { focus() { focused = selector; } };
      },
      documentElement: {},
    };
    vm.runInNewContext(source, { window: win, document: doc, MutationObserver: class { observe() {} }, CSS: { escape: (text) => text } });
    const panel = win.VKPanel({ opened: new Set(), ver: new Map(), mode: new Map() });
    const publish = {
      id: "p_link", platform, title: "参见 assurelane.ai", body: "更多见 assurelane.ai", tags: ["assurelane.ai"],
      versionId: "v1", state: "pending_confirm",
      blockers: [{ code, field, message: "文案需要修改", nextStep: { copy_too_long: "改短", preflight_failed: "改" }[code] }],
    };
    const cut = { id: "c1", title: "成片", versions: [{ id: "v1", generic: {} }], publishes: [publish] };
    const work = { id: "w1", title: "作品", cuts: [cut] };
    const render = () => { html = panel.confirmPanel(work, cut); };
    panel.bind({ current: () => ({ work, cut }), render });
    render();
    const button = /data-ed="([^"]+)" data-arg="(p_link)" data-field="([^"]+)">改(?:短)?<\/button>/.exec(html);
    assert.ok(button);
    if (code === "preflight_failed") {
      assert.equal([...html.matchAll(/data-ed="[^"]+" data-arg="p_link"/g)].length, 1);
      assert.match(html, /有 1 条要先改才能发：视频号/);
    }
    const [, ed, arg, clickedField] = button;
    assert.equal(clickedField, field);
    for (const click of clicks) click({ target: { closest: (sel) => sel === "[data-ed]" ? { dataset: { ed, arg, field: clickedField } } : null } });
    assert.match(html, /aria-label="改内容"/);
    assert.match(html, /assurelane\.ai/);
    assert.equal(focused, `[data-edf="p"][data-id="p_link"][data-f="${field}"]`);
  }
});

test("ACC-edit-14 / ACC-nolink-01 底栏只汇总受阻平台，带链接的 B 站稿照常可确认", async () => {
  const { copyBlockers } = await import("../src/blockers.mjs");
  const source = readFileSync(new URL("../../web/public/panel.js", import.meta.url), "utf8");
  const win = { VK: { request: async () => ({}), media: () => "/media/v1" }, addEventListener() {} };
  vm.runInNewContext(source, {
    window: win, document: { addEventListener() {} }, MutationObserver: class { observe() {} },
  });
  const panel = win.VKPanel({ opened: new Set(), ver: new Map(), mode: new Map() });
  const platforms = [
    { platform: "bilibili", title: "B站标题", body: "参见 assurelane.ai", tags: ["example.com"] },
    { platform: "douyin", title: "长".repeat(1001), body: "有正文也要聚焦超长标题" },
    { platform: "xiaohongshu", title: "小红书标题" },
  ];
  const publishes = platforms.map((copy) => ({
    ...copy, id: copy.platform, versionId: "v1", state: "pending_confirm", blockers: copyBlockers(copy.platform, copy),
  }));
  const cut = { id: "c1", title: "成片", versions: [{ id: "v1", generic: {} }], publishes };
  const work = { id: "w1", title: "作品", cuts: [cut] };
  const render = () => panel.confirmPanel(work, cut);
  const row = (html, id) => html.split('<div class="prow ').find((part) => part.includes(`data-more="${id}"`));
  const html = render();
  assert.match(html, /有 1 条要先改才能发：抖音/);
  assert.doesNotMatch(html, /不能放链接|删掉链接/);
  const biliRow = row(html, "bilibili");
  assert.match(biliRow, /data-ed="start" data-arg="bilibili"/);
  assert.ok(panel.batchOf(cut).includes(publishes[0]));
  const douyinRow = row(html, "douyin");
  assert.equal([...douyinRow.matchAll(/data-ed="[^"]+" data-arg="douyin"/g)].length, 1);
  assert.match(douyinRow, /data-ed="fix" data-arg="douyin" data-field="title"/);
  assert.equal([...douyinRow.matchAll(/data-skip-pub="douyin"/g)].length, 1);
  publishes[2].accountId = "acc-xhs";
  publishes[2].blockers = [{ code: "account_expired", message: "小红书登录过期了", nextStep: "重新登录", accountId: "acc-xhs", blocksConfirm: false }];
  const accountRow = row(render(), "xiaohongshu");
  assert.match(accountRow, /data-ed="start" data-arg="xiaohongshu"/);
  assert.match(accountRow, /href="system.html#tab=accounts&account=acc-xhs">重新登录/);
  assert.match(accountRow, /可以先确认，重新登录小红书后发/);
  assert.ok(panel.batchOf(cut).includes(publishes[2]));
  for (const p of publishes) p.blockers = [];
  assert.doesNotMatch(render(), /条要先改才能发/);
});
