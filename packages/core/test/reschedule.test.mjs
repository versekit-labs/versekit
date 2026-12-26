// publish.reschedule：一张日历卡上的多条平台稿一起改发布时间（ACC-reschedule-01 至 05、ACC-publish-at-06）。
//
// 并发一律用另一个真实的 Node 进程；先后顺序靠事务钩子固定。只用 fixture，不碰任何真实账号或平台。
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

process.env.TZ = "Asia/Shanghai";
process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-reschedule-"));

const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const { reschedulePublishes, describeReschedule } = await import("../src/reschedule.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { findCommand, parseArgs } = await import("../src/commands.mjs");
const { createDispatcher } = await import("../src/daemon.mjs");

const PLATFORMS = ["bilibili", "douyin", "xiaohongshu", "youtube"];
let onNativeSchedule = null;
const adapters = PLATFORMS.map((platform) => platform === "youtube"
  ? { platform, adapter: { get nativeSchedule() { onNativeSchedule?.(); return true; } } }
  : { platform });
const h = createCoreHandlers({ adapters, log: () => {} });
const db = () => core.open();
const MIN = 60e3;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const asset = join(mkdtempSync(join(tmpdir(), "vk-reschedule-assets-")), "v.mp4");
writeFileSync(asset, "fixture");
before(() => core.migrate());

/** 本机钟面（跟着当时的 TZ 走）。月份从 1 起。 */
const wall = (y, mo, d, hh = 0, mi = 0) => new Date(y, mo - 1, d, hh, mi).getTime();
const clock = (t) => {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
function inZone(timeZone, fn) {
  const was = process.env.TZ;
  process.env.TZ = timeZone;
  try {
    return fn();
  } finally {
    process.env.TZ = was;
  }
}

// ------------------------------------------------------------------ fixture

let seq = 0;
let requests = 0;
const nextId = () => `req-${++requests}`;

function newGroup() {
  const n = ++seq;
  const group = store.addGroup({ name: `g${n}` });
  const accounts = Object.fromEntries(PLATFORMS.map((platform) => [platform, store.addAccount({ platform, handle: `u${n}-${platform}`, groupId: group.id }).id]));
  return { group, accounts };
}

function newWork(cutTitles = ["成片一"]) {
  const title = `作品 ${++seq}`;
  const { id: workId } = store.upsertWork({
    title,
    source: `${asset}#${seq}`,
    cuts: cutTitles.map((t) => ({ title: t, copy: { title: "通用标题", body: "通用正文", tags: ["通用"] }, versions: [{ language: "zh", asset }] })),
  });
  return { workId, cuts: store.showWork(workId).cuts.map((c) => c.id) };
}

/** 一条平台稿。approve 为假时停在待确认。 */
function draft(g, work, platform, at, { cut = 0, approve = true, mode = "auto" } = {}) {
  const { id } = store.createPublish({ timeSource: "user", workId: work.workId, accountId: g.accounts[platform], cutId: work.cuts[cut], scheduledAt: at, mode });
  if (approve) h["publish.approve"]({ publishId: id });
  return id;
}

/** 占名额的别的作品。 */
function occupy(g, platform, at) {
  return draft(g, newWork(), platform, at, { approve: false });
}

/** 默认的一张卡：三个平台、两支成片，都已确认。 */
function card({ approve = true, at = Date.now() + 30 * DAY } = {}) {
  const g = newGroup();
  const work = newWork(["成片一", "成片二"]);
  const base = Math.floor(at / MIN) * MIN;
  const pub = {
    bilibili: draft(g, work, "bilibili", base, { approve }),
    xiaohongshu: draft(g, work, "xiaohongshu", base + HOUR, { approve }),
    douyin: draft(g, work, "douyin", base + 2 * HOUR, { cut: 1, approve }),
  };
  return { g, work, pub, ids: Object.values(pub), base };
}

const row = (id) => db().prepare("SELECT * FROM publish WHERE id = ?").get(id);
const runsOf = (id) => db().prepare("SELECT * FROM run WHERE kind = 'publish' AND target_id = ? AND state IN ('queued','running')").all(id);
const revOf = (id) => db().prepare("SELECT c.rev FROM publish p JOIN cut c ON c.id = p.cut_id WHERE p.id = ?").get(id).rev;
const seen = (id, to) => ({ publishId: id, at: row(id).scheduled_at, state: row(id).state, rev: revOf(id), ...(to === undefined ? {} : { to }) });
const shift = (ids, extra = { days: 1 }) => ({ requestId: nextId(), items: ids.map((id) => seen(id)), ...extra });
const moveTo = (pairs, extra = {}) => ({ requestId: nextId(), items: pairs.map(([id, to]) => seen(id, to)), ...extra });
const run = (args, ctx) => reschedulePublishes(args, ctx);

const TABLES = ["publish", "run", "work", "cut", "cut_version", "event", "account"];
const snapshot = () => Object.fromEntries(TABLES.map((t) => [t, db().prepare(`SELECT * FROM ${t} ORDER BY id`).all().map((r) => ({ ...r }))]));

/** 整次拒绝：返回错误，且库里一行都没变。 */
function rejected(fn, code) {
  const was = snapshot();
  let error;
  assert.throws(fn, (err) => {
    error = err;
    if (code) assert.equal(err.code, code, err.message);
    return true;
  });
  assert.deepEqual(snapshot(), was);
  return error;
}

// ------------------------------------------------------------------ 另一个进程

const src = (name) => new URL(`../src/${name}`, import.meta.url).href;
const PEER = `
  const input = JSON.parse(process.env.RESCHEDULE_PEER);
  const core = await import(input.src.index);
  const { reschedulePublishes } = await import(input.src.reschedule);
  const { createRunner } = await import(input.src.runner);
  let out;
  try {
    if (input.deadline) {
      const { existsSync } = await import("node:fs");
      const { at, passed } = input.deadline;
      const conn = core.open();
      const exec = conn.exec.bind(conn);
      Date.now = () => existsSync(passed) ? at + 1 : at - 1;
      conn.exec = (sql) => {
        if (sql === "BEGIN IMMEDIATE") process.stdout.write("ready\\n");
        return exec(sql);
      };
    } else {
      process.stdout.write("ready\\n");
    }
    if (input.claim) {
      const { publishId, at } = input.claim;
      const mine = core.open().prepare("SELECT account_id AS id FROM publish WHERE id = ?").get(publishId).id;
      const others = core.open().prepare("SELECT id FROM account WHERE id <> ?").all(mine).map(({ id }) => id);
      const claimed = createRunner({ now: () => at, heldLanes: () => others }).claim();
      out = { claimed: claimed ? { runAfter: claimed.run_after, target: claimed.target_id } : null };
    } else {
      const result = reschedulePublishes(input.args);
      if (input.dieAfterCommit) process.exit(7);
      out = { result };
    }
  } catch (err) {
    out = { error: err.message, code: err.code };
  }
  process.stdout.write(JSON.stringify(out));
`;
const peerEnv = (input) => ({
  ...process.env,
  RESCHEDULE_PEER: JSON.stringify({ ...input, src: { index: src("index.mjs"), reschedule: src("reschedule.mjs"), runner: src("runner.mjs") } }),
});
const parsePeer = (stdout) => JSON.parse(stdout.slice(stdout.indexOf("\n") + 1));
function peer(input) {
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", PEER], { encoding: "utf8", env: peerEnv(input) });
  assert.equal(res.status, 0, res.stderr);
  return parsePeer(res.stdout);
}
function startPeer(input) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", PEER], { env: peerEnv(input) });
  let stdout = "";
  let stderr = "";
  let ready;
  const isReady = new Promise((resolve) => { ready = resolve; });
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    if (stdout.includes("\n")) ready();
  });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const done = new Promise((resolve, reject) => child.on("close", (code) => (code === 0 ? resolve(parsePeer(stdout)) : reject(new Error(stderr)))));
  return { ready: isReady, done };
}

/** 握着写锁让两个进程都走到事务门口，再放开，让它们真正撞在一起。 */
async function together(a, b) {
  db().exec("BEGIN IMMEDIATE");
  const peers = [startPeer(a), startPeer(b)];
  await Promise.all(peers.map((p) => p.ready));
  await new Promise((resolve) => setTimeout(resolve, 300));
  db().exec("COMMIT");
  return Promise.all(peers.map((p) => p.done));
}

/** 子进程走到 BEGIN IMMEDIATE 后，让截止时刻过去，再释放本进程的写锁。 */
async function rejectAfterLock(args, at, code) {
  const was = snapshot();
  const passed = join(process.env.HIFABU_HOME, args.requestId + ".deadline");
  db().exec("BEGIN IMMEDIATE");
  const peer = startPeer({ args, deadline: { at, passed } });
  try {
    await Promise.race([
      peer.ready,
      peer.done.then((out) => assert.fail(`改期进程还没等锁就结束了：${JSON.stringify(out)}`)),
    ]);
    writeFileSync(passed, "");
  } finally {
    db().exec("ROLLBACK");
  }
  const out = await peer.done;
  assert.equal(out.code, code, JSON.stringify(out));
  assert.deepEqual(snapshot(), was);
  return out.error;
}

/** 在本进程下一个写事务开始前 / 拿到写锁后插一段操作。 */
function atNextBegin({ before: ahead, after }, fn) {
  const conn = db();
  const exec = conn.exec.bind(conn);
  conn.exec = (sql) => {
    if (sql !== "BEGIN IMMEDIATE") return exec(sql);
    delete conn.exec;
    ahead?.();
    exec(sql);
    after?.();
  };
  try {
    return fn();
  } finally {
    delete conn.exec;
  }
}

// ------------------------------------------------------------------ ACC-reschedule-01

test("ACC-reschedule-01：命令登记为本机命令，留审计，没有强制参数", () => {
  const command = findCommand("publish.reschedule");
  assert.deepEqual([command.remote, command.card, command.audit], [false, null, "always"]);
  assert.deepEqual(command.http, { method: "POST", path: "/api/publishes/reschedule" });
  assert.throws(() => parseArgs(command, { requestId: "r", items: [], force: true }), /不认识参数：force/);
});

test("ACC-reschedule-01：跨成片整组平移天数和小时，保留各条分钟，不改确认状态", () => {
  const f = card();
  const waiting = draft(f.g, f.work, "youtube", f.base + 3 * HOUR + 17 * MIN, { cut: 1, approve: false });
  const ids = [...f.ids, waiting];
  const was = ids.map((id) => row(id));
  const out = run(shift(ids, { days: 2, hours: 3 }));
  assert.equal(out.saved, true);
  ids.forEach((id, i) => {
    assert.equal(row(id).scheduled_at, was[i].scheduled_at + 2 * DAY + 3 * HOUR);
    assert.equal(row(id).state, was[i].state);
  });
  assert.equal(row(waiting).state, "pending_confirm");
  assert.equal(runsOf(waiting).length, 0, "改时间不确认、不排任务");
  for (const id of f.ids) assert.equal(runsOf(id)[0].run_after, row(id).scheduled_at);
});

test("ACC-reschedule-01：逐条给精确时间；和整组平移只能二选一", () => {
  const f = card();
  const [a, b] = [f.pub.bilibili, f.pub.douyin];
  run(moveTo([[a, f.base + DAY + 123], [b, clock(f.base + 2 * DAY).replace(" ", "T")]]));
  assert.equal(row(a).scheduled_at, f.base + DAY + 123);
  assert.equal(row(b).scheduled_at, f.base + 2 * DAY);
  rejected(() => run(moveTo([[a, f.base + 3 * DAY]], { days: 1 })), "E_BAD_REQUEST");
  rejected(() => run({ requestId: nextId(), items: [seen(a)] }), "E_BAD_REQUEST");
  rejected(() => run(shift([a], { days: 1.5 })), "E_BAD_REQUEST");
  rejected(() => run(shift([a], { days: 1e9 })), "E_BAD_REQUEST");
  rejected(() => run(moveTo([[a, Number.MAX_SAFE_INTEGER]])), "E_BAD_REQUEST");
  rejected(() => run(moveTo([[a, "2027-02-30T20:00"]])), "E_BAD_REQUEST");
  rejected(() => run(moveTo([[a, "2027-03-01T20:00:00Z"]])), "E_BAD_REQUEST");
});

test("ACC-reschedule-01：编号重复、跨作品、跨账号组都整次拒绝", () => {
  const f = card();
  const other = card();
  const a = f.pub.bilibili;
  rejected(() => run(shift([a, a])), "E_BAD_REQUEST");
  rejected(() => run(shift([a, other.pub.bilibili])), "E_BAD_REQUEST");
  const elsewhere = newGroup();
  const outsider = draft(elsewhere, f.work, "youtube", f.base);
  assert.match(rejected(() => run(shift([a, outsider])), "E_BAD_REQUEST").message, /账号组/);
  rejected(() => run({ requestId: nextId(), items: [{ publishId: "pub_missing", at: f.base, state: "queued", rev: 0 }], days: 1 }), "E_NOT_FOUND");
});

test("ACC-reschedule-01：没有实际移动：不写库、不加版本、不产生事件，也不留请求记录", () => {
  const f = card();
  const was = snapshot();
  for (const args of [shift(f.ids, { days: 0, hours: 0 }), moveTo(f.ids.map((id) => [id, row(id).scheduled_at])),
    moveTo(f.ids.map((id) => [id, clock(row(id).scheduled_at).replace(" ", "T")]))]) {
    const out = run(args);
    assert.equal(out.saved, false);
    assert.deepEqual(out.undo, []);
  }
  assert.deepEqual(snapshot(), was);
});

test("ACC-reschedule-01：网页必须带时区；时区钟点和发布机不一致时拒绝", () => {
  const f = card();
  const ids = [f.pub.bilibili];
  assert.match(rejected(() => run(shift(ids), { origin: "web" }), "E_BAD_REQUEST").message, /时区/);
  rejected(() => run(shift(ids, { days: 1, timeZone: "Europe/London" }), { origin: "web" }), "E_TIMEZONE_MISMATCH");
  rejected(() => run(shift(ids, { days: 1, timeZone: "America/Los_Angeles" })), "E_TIMEZONE_MISMATCH");
  rejected(() => run(shift(ids, { days: 1, timeZone: "Mars/Olympus" })), "E_BAD_REQUEST");
  // 名字不同、钟点相同的时区可以。
  assert.equal(run(shift(ids, { days: 1, timeZone: "Asia/Hong_Kong" }), { origin: "web" }).saved, true);
  // 命令行不给时区，按发布机本机时区算。
  assert.equal(run(shift(ids), { origin: "cli" }).saved, true);
});

test("ACC-reschedule-01：HTTP 网页重放 CLI 的无时区请求仍返回 400", async () => {
  const f = card({ approve: false });
  const args = shift([f.pub.bilibili]);
  const dispatch = createDispatcher({ handlers: h, offline: true });
  const call = async (origin) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(args))]), {
      url: "/api/publishes/reschedule",
      method: "POST",
      headers: { "x-vk-origin": origin, "content-type": "application/json" },
      socket: { remoteAddress: "127.0.0.1" },
    });
    let status, body;
    await dispatch(req, { writeHead(n) { status = n; }, end(data) { body = JSON.parse(data); } });
    return { status, body };
  };
  const first = await call("cli");
  assert.equal(first.status, 200);
  assert.equal(first.body.saved, true);
  const replay = await call("web");
  assert.equal(replay.status, 400);
  assert.equal(replay.body.error.code, "E_BAD_REQUEST");
  assert.match(replay.body.error.message, /缺少时区/);
  assert.deepEqual(await call("cli"), first);
});

const DST = [
  // 时区, 拨快日 [月, 日, 不存在的钟点], 拨回日 [月, 日, 出现两次的钟点]
  { zone: "America/Los_Angeles", spring: [3, 14, 2], fall: [11, 7, 1] },
  { zone: "Europe/London", spring: [3, 28, 1], fall: [10, 31, 1] },
];

for (const { zone, spring: [sm, sd, sh], fall: [fm, fd, fh] } of DST) {
  test(`ACC-reschedule-01：${zone} 拨快日：平移保留钟点；不存在的钟点整次拒绝并给建议`, () => inZone(zone, () => {
    const now = wall(2027, 1, 1);
    const f = card({ approve: false });
    const [a, b] = [f.pub.bilibili, f.pub.douyin];
    db().prepare("UPDATE publish SET scheduled_at = ? WHERE id = ?").run(wall(2027, sm, sd - 1, 20, 30), a);
    db().prepare("UPDATE publish SET scheduled_at = ? WHERE id = ?").run(wall(2027, sm, sd - 1, sh, 30), b);

    for (const args of [shift([a, b]), moveTo([[a, `2027-0${sm}-${sd}T20:30`], [b, `2027-0${sm}-${sd}T0${sh}:30`]])]) {
      const err = rejected(() => run(args, { now }), "E_TIME_NONEXISTENT");
      assert.deepEqual(err.conflicts.map((c) => c.publishId), [b]);
      assert.match(err.message, /抖音.*不存在/);
      const suggested = Object.fromEntries(err.suggestion.map((s) => [s.publishId, clock(s.to)]));
      assert.deepEqual(suggested, { [a]: `2027-0${sm}-${sd} 20:30`, [b]: `2027-0${sm}-${sd} 0${sh + 1}:30` });
    }
    run(shift([a]), { now });
    assert.equal(clock(row(a).scheduled_at), `2027-0${sm}-${sd} 20:30`);
    assert.equal(row(a).scheduled_at - wall(2027, sm, sd - 1, 20, 30), 23 * HOUR, "按钟面平移，不是加 24 小时");
  }));

  test(`ACC-reschedule-01：${zone} 拨回日：出现两次的钟点取第一次；本来在第二次、没移动的保留`, () => inZone(zone, () => {
    const now = wall(2027, 1, 1);
    const f = card({ approve: false });
    const a = f.pub.bilibili;
    const month = String(fm).padStart(2, "0");
    const day = String(fd).padStart(2, "0");
    const first = wall(2027, fm, fd, fh, 30);
    db().prepare("UPDATE publish SET scheduled_at = ? WHERE id = ?").run(wall(2027, fm, fd - 1, fh, 30), a);
    run(shift([a]), { now });
    assert.equal(row(a).scheduled_at, first);
    assert.equal(clock(first + HOUR), clock(first), "确实出现两次");
    run(shift([a], { days: -1 }), { now });
    run(moveTo([[a, `2027-${month}-${day}T0${fh}:30`]]), { now });
    assert.equal(row(a).scheduled_at, first);

    db().prepare("UPDATE publish SET scheduled_at = ? WHERE id = ?").run(first + HOUR, a);
    for (const args of [shift([a], { days: 0 }), moveTo([[a, `2027-${month}-${day}T0${fh}:30`]])]) {
      assert.equal(run(args, { now }).saved, false);
      assert.equal(row(a).scheduled_at, first + HOUR);
    }
  }));
}

test("ACC-reschedule-01：伦敦拨回日：加一天减 24 小时保留第二次 01:30", () => inZone("Europe/London", () => {
  const at = Date.parse("2027-10-31T01:30:00Z");
  const now = Date.parse("2027-10-01T00:00:00Z");
  const publishId = draft(newGroup(), newWork(), "bilibili", at, { approve: false });
  const was = snapshot();
  const out = run({
    requestId: "zero-wall-shift",
    days: 1,
    hours: -24,
    items: [{ publishId, at, state: "pending_confirm", rev: 0 }],
  }, { now });

  assert.equal(out.saved, false);
  assert.deepEqual(out.moved, []);
  assert.deepEqual(out.undo, []);
  assert.deepEqual(snapshot(), was);
}));

test("ACC-reschedule-01：上海没有夏令时，钟面平移就是整 24 小时", () => {
  const f = card({ approve: false });
  const a = f.pub.bilibili;
  db().prepare("UPDATE publish SET scheduled_at = ? WHERE id = ?").run(wall(2027, 3, 13, 2, 30), a);
  run(shift([a]), { now: wall(2027, 1, 1) });
  assert.equal(row(a).scheduled_at, wall(2027, 3, 13, 2, 30) + DAY);
});

// ------------------------------------------------------------------ ACC-reschedule-02

const sql = (text, ...params) => db().prepare(text).run(...params);
const account = (f) => f.g.accounts.bilibili;
const setReason = (id, reason) => sql(
  "UPDATE event SET payload_json = json_set(payload_json, '$.reason', ?) WHERE publish_id = ? AND json_extract(payload_json, '$.to') = 'queued'", reason, id);

const BLOCKED = {
  "任务已被领取": { code: "publish_started", apply: (f, id) => sql("UPDATE run SET state = 'running' WHERE target_id = ?", id) },
  "稿件正在发": { apply: (f, id) => sql("UPDATE publish SET state = 'auto_running' WHERE id = ?", id) },
  "稿件已发布": { apply: (f, id) => sql("UPDATE publish SET state = 'published' WHERE id = ?", id) },
  "已经到点": { apply: (f, id) => sql("UPDATE publish SET scheduled_at = ? WHERE id = ?", Date.now() - MIN, id) },
  "确认现在发": { apply: (f, id) => setReason(id, "approved_now_by_operator") },
  "人工重试排队": { apply: (f, id) => setReason(id, "manual_retry") },
  "等配额后回到队列": { apply: (f, id) => setReason(id, "waiting_for_quota_reset") },
  "没有排队记录": { apply: (f, id) => sql("DELETE FROM event WHERE publish_id = ?", id) },
  "任务缺失": { apply: (f, id) => sql("DELETE FROM run WHERE target_id = ?", id) },
  "任务重复": { apply: (f, id) => core.open().prepare("INSERT INTO run (id, kind, target_type, target_id, state, created_at) VALUES (?, 'publish', 'publish', ?, 'queued', 1)").run(core.newId("run"), id) },
  "任务重试过": { apply: (f, id) => sql("UPDATE run SET attempts = 1 WHERE target_id = ?", id) },
  "任务在等网络恢复": { apply: (f, id) => sql("UPDATE run SET last_error = '网络不通' WHERE target_id = ?", id) },
  "手动发布却有任务": { apply: (f, id) => sql("UPDATE publish SET mode = 'manual' WHERE id = ?", id) },
  "风控暂停": { apply: (f) => sql("UPDATE account SET paused_until = ?, pause_reason = '要验证' WHERE id = ?", Date.now() + DAY, account(f)) },
  "账号被封": { apply: (f) => sql("UPDATE account SET state = 'banned' WHERE id = ?", account(f)) },
  "手动暂停": { apply: (f) => store.setAccountMode(account(f), "manual") },
  "登录失效": { apply: (f) => sql("UPDATE account SET state = 'expired' WHERE id = ?", account(f)) },
  "账号已移除": { apply: (f) => sql("UPDATE account SET removed_at = 1 WHERE id = ?", account(f)) },
  "位置暂停": { apply: (f) => store.setEgressHolds({ [account(f)]: { current: "US" } }) },
};

const calendar = (f) => h["publish.list"]({ from: 0, to: 8.64e15, group: f.g.group.id }).rows;

for (const [name, c] of Object.entries(BLOCKED)) {
  test(`ACC-reschedule-02：${name} → 整次拒绝，日历读数给出同样的原因`, () => {
    store.setEgressHolds({});
    const f = card();
    const a = f.pub.bilibili;
    const request = shift(f.ids);
    c.apply(f, a);
    // 调用方看到的是改变之后的样子，拒绝只能来自能不能改的判断。
    const current = { ...request, items: f.ids.map((id) => seen(id)) };
    const err = rejected(() => run(current), c.code ?? "E_NOT_RESCHEDULABLE");
    assert.deepEqual(err.conflicts.map((x) => x.publishId), [a]);
    assert.match(err.message, /^B站：/);
    const reading = describeReschedule(f.ids.map((id) => ({ id })));
    assert.deepEqual(reading.map((r) => r.reschedulable), [false, true, true]);
    assert.equal(reading[0].rescheduleReason, err.conflicts[0].reason);
    const listed = calendar(f).find((r) => r.id === a);
    if (listed) assert.deepEqual([listed.reschedulable, listed.rescheduleReason], [false, err.conflicts[0].reason]);
    store.setEgressHolds({});
  });
}

test("ACC-reschedule-02：日历读数带版本和能不能改；手动发布且没有任务的可以改", () => {
  const f = card();
  const manual = draft(f.g, f.work, "youtube", f.base + 5 * HOUR, { cut: 1, mode: "manual" });
  assert.equal(runsOf(manual).length, 0);
  const rows = calendar(f);
  assert.equal(rows.length, 4);
  for (const r of rows) assert.deepEqual([r.rev, r.reschedulable, r.rescheduleReason], [revOf(r.id), true, null]);
  assert.equal(run(shift([...f.ids, manual])).moved.length, 4);
  assert.equal(runsOf(manual).length, 0);
});

test("ACC-reschedule-02：账号停着时待确认的稿可以改，不解除暂停、不自动确认", () => {
  const f = card({ approve: false });
  const id = account(f);
  sql("UPDATE account SET paused_until = ?, pause_reason = '要验证', is_manual = 1, state = 'expired' WHERE id = ?", Date.now() + DAY, id);
  store.setEgressHolds({ [id]: { current: "US" } });
  const was = { ...db().prepare("SELECT * FROM account WHERE id = ?").get(id) };
  run(shift([f.pub.bilibili]));
  assert.equal(row(f.pub.bilibili).state, "pending_confirm");
  assert.deepEqual({ ...db().prepare("SELECT * FROM account WHERE id = ?").get(id) }, was);
  assert.ok(store.getEgressHolds()[id]);
  assert.equal(runsOf(f.pub.bilibili).length, 0);
  store.setEgressHolds({});
});

test("ACC-reschedule-02：时间、状态、版本任何一条和看到的不一样，整次拒绝，不少改几条", () => {
  for (const stale of [{ at: 1 }, { state: "pending_confirm" }, { rev: 99 }]) {
    const f = card();
    const request = shift(f.ids);
    Object.assign(request.items[1], stale);
    const err = rejected(() => run(request), "E_STALE");
    assert.deepEqual(err.conflicts.map((c) => c.publishId), [f.ids[1]]);
  }
});

test("ACC-reschedule-02：等写锁期间原定时间已到，整次拒绝", async () => {
  const f = card();
  const args = shift([f.pub.bilibili, f.pub.xiaohongshu], { hours: 1 });
  const message = await rejectAfterLock(args, f.base, "E_NOT_RESCHEDULABLE");
  assert.match(message, /已经到发布时间/);
});

// ------------------------------------------------------------------ ACC-reschedule-03

test("ACC-reschedule-03：同一成片多条稿只加一次版本；请求记录和事件同一条", () => {
  const f = card();
  const was = f.ids.map(revOf);
  const request = shift(f.ids);
  const out = run(request);
  assert.deepEqual(f.ids.map(revOf), was.map((rev) => rev + 1));
  assert.deepEqual(out.moved.map((m) => m.rev), out.moved.map((m) => revOf(m.publishId)));
  const events = db().prepare("SELECT * FROM event WHERE dedupe_key = ?").all(`publish.reschedule:${request.requestId}`);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "schedule.moved");
});

test("ACC-reschedule-03：同一编号同样内容返回第一次结果，不再平移；换内容拒绝", () => {
  const f = card();
  const request = shift(f.ids);
  const first = run(request);
  const was = snapshot();
  // 条目顺序不算内容。此时稿件的时间、版本早已不是请求里的值。
  assert.deepEqual(run({ ...request, items: [...request.items].reverse() }), first);
  assert.deepEqual(snapshot(), was);
  // 记录在前：账号后来停了、网页重试，仍返回第一次结果。
  sql("UPDATE account SET state = 'expired' WHERE id = ?", account(f));
  assert.deepEqual(run(request), first);
  rejected(() => run({ ...request, days: 2 }), "E_REQUEST_REUSED");
});

test("ACC-reschedule-03：第二条写入失败 → 全部回滚", () => {
  const f = card();
  const second = [...f.ids].sort()[1];
  db().exec(`CREATE TRIGGER fail_second BEFORE UPDATE OF scheduled_at ON publish WHEN NEW.id = '${second}' BEGIN SELECT RAISE(ABORT, 'boom'); END`);
  try {
    assert.match(rejected(() => run(shift(f.ids))).message, /boom/);
  } finally {
    db().exec("DROP TRIGGER fail_second");
  }
});

test("ACC-reschedule-03：记请求和事件失败 → 全部回滚", () => {
  const f = card();
  db().exec("CREATE TRIGGER fail_event BEFORE INSERT ON event WHEN NEW.type = 'schedule.moved' BEGIN SELECT RAISE(ABORT, 'boom'); END");
  try {
    assert.match(rejected(() => run(shift(f.ids))).message, /boom/);
  } finally {
    db().exec("DROP TRIGGER fail_event");
  }
});

test("ACC-reschedule-03：领取先提交 → 整次拒绝", () => {
  const f = card();
  const request = shift(f.ids);
  assert.ok(peer({ claim: { publishId: f.pub.bilibili, at: f.base + 5 * MIN } }).claimed);
  assert.match(rejected(() => run(request), "publish_started").message, /B站/);
});

test("ACC-reschedule-03：改期命令已开始、事务还没开始时被另一个进程领走 → 整次拒绝", () => {
  const f = card();
  const request = shift(f.ids);
  assert.throws(() => atNextBegin({ before: () => peer({ claim: { publishId: f.pub.bilibili, at: f.base + 5 * MIN } }) }, () => run(request)), { code: "publish_started" });
  assert.equal(row(f.pub.bilibili).scheduled_at, f.base);
});

test("ACC-reschedule-03：改期先拿到写锁 → 期间领不走，之后只能按新时间领", () => {
  const f = card();
  let during;
  atNextBegin({ after: () => { during = peer({ claim: { publishId: f.pub.bilibili, at: f.base + 5 * MIN } }); } }, () => run(shift(f.ids)));
  assert.match(during.error, /locked/);
  assert.equal(peer({ claim: { publishId: f.pub.bilibili, at: f.base + 5 * MIN } }).claimed, null, "旧时间不能领，不提前发");
  assert.equal(peer({ claim: { publishId: f.pub.bilibili, at: f.base + DAY } }).claimed.runAfter, f.base + DAY);
});

test("ACC-reschedule-03：两端同时改 → 一个成功，另一个按过期拒绝", async () => {
  const f = card();
  const outs = await together({ args: shift(f.ids, { days: 1 }) }, { args: shift(f.ids, { days: 2 }) });
  assert.equal(outs.filter((o) => o.result).length, 1, JSON.stringify(outs));
  assert.equal(outs.find((o) => !o.result).code, "E_STALE");
  const days = outs[0].result ? 1 : 2;
  assert.equal(row(f.pub.bilibili).scheduled_at, f.base + days * DAY);
});

test("ACC-reschedule-03：同一请求同时提交两次 → 都返回同一结果，只平移一次", async () => {
  const f = card();
  const args = shift(f.ids);
  const [a, b] = await together({ args }, { args });
  assert.ok(a.result, JSON.stringify(a));
  assert.deepEqual(a.result, b.result);
  assert.equal(row(f.pub.bilibili).scheduled_at, f.base + DAY);
});

test("ACC-reschedule-03：提交后进程没来得及回话 → 同一请求重试拿到第一次结果", () => {
  const f = card();
  const args = shift(f.ids);
  const lost = spawnSync(process.execPath, ["--input-type=module", "-e", PEER], { encoding: "utf8", env: peerEnv({ args, dieAfterCommit: true }) });
  assert.equal(lost.status, 7, lost.stderr);
  const retry = peer({ args }).result;
  assert.equal(retry.saved, true);
  assert.equal(row(f.pub.bilibili).scheduled_at, f.base + DAY);
});

test("ACC-reschedule-03：YouTube 确认已提交、还没放行提前上传时改期 → 迟到的放行不清掉新时间", () => {
  const g = newGroup();
  const work = newWork();
  const at = Math.floor(Date.now() / MIN) * MIN + 40 * DAY;
  const id = draft(g, work, "youtube", at, { approve: false });
  let moved;
  onNativeSchedule = () => {
    onNativeSchedule = null;
    moved = peer({ args: shift([id]) });
  };
  h["publish.approve"]({ publishId: id });
  assert.ok(moved?.result, JSON.stringify(moved));
  assert.equal(row(id).scheduled_at, at + DAY);
  assert.deepEqual(runsOf(id).map((r) => r.run_after), [at + DAY]);
});

test("ACC-reschedule-03：已经放行提前上传、还没被领走时改期 → 任务开始时间是新时间", () => {
  const g = newGroup();
  const at = Math.floor(Date.now() / MIN) * MIN + 41 * DAY;
  const id = draft(g, newWork(), "youtube", at);
  assert.equal(runsOf(id)[0].run_after, null);
  run(moveTo([[id, at - DAY]]));
  assert.equal(runsOf(id)[0].run_after, at - DAY);
});

test("ACC-reschedule-03：改期后重复确认不覆盖新时间", () => {
  const f = card();
  run(shift(f.ids));
  h["publish.approve"]({ publishId: f.pub.bilibili });
  assert.equal(row(f.pub.bilibili).scheduled_at, f.base + DAY);
  assert.equal(runsOf(f.pub.bilibili)[0].run_after, f.base + DAY);
});

test("ACC-reschedule-03：改期后重新登录触发补排，只补错过的稿，不覆盖改好的时间", () => {
  const g = newGroup();
  const work = newWork(["一", "二"]);
  const at = Math.floor(Date.now() / MIN) * MIN + 60 * DAY;
  const [kept, missed] = [0, 1].map((cut) => draft(g, work, "bilibili", at + cut * HOUR, { cut }));
  run(shift([kept]));
  const overdue = Date.now() - HOUR;
  sql("UPDATE publish SET scheduled_at = ? WHERE id = ?", overdue, missed);
  sql("UPDATE run SET run_after = ? WHERE target_id = ?", overdue, missed);
  store.setAccountState(g.accounts.bilibili, "expired");
  store.setAccountState(g.accounts.bilibili, "ok");
  assert.ok(row(missed).scheduled_at > overdue, "补排确实执行了");
  assert.equal(row(kept).scheduled_at, at + DAY);
  assert.equal(runsOf(kept)[0].run_after, at + DAY);
});

// ------------------------------------------------------------------ ACC-reschedule-04
// 默认规则：每日 10 条、间隔 10 分钟。2027-01-04 是周一。

const MON = (hh, mi = 0) => wall(2027, 1, 4, hh, mi);
const TUE = (hh, mi = 0) => wall(2027, 1, 5, hh, mi);
const NOW = wall(2027, 1, 1);
const fill = (g, platform, day, count = 10) => {
  for (let i = 0; i < count; i++) occupy(g, platform, wall(2027, 1, day, 6 + i));
};
/** 一张停在上周末的卡，方便挪到周一。 */
function lone(platforms = ["bilibili"]) {
  const g = newGroup();
  const work = newWork();
  return { g, ids: platforms.map((p, i) => draft(g, work, p, wall(2027, 1, 2, 12 + i), { approve: false })) };
}
function suggestion(ids, targets, now = NOW) {
  const err = rejected(() => run(moveTo(ids.map((id, i) => [id, targets[i]])), { now }));
  return { err, at: err.suggestion ? ids.map((id) => clock(err.suggestion.find((s) => s.publishId === id).to)) : null };
}

test("ACC-reschedule-04：当天已满 → 次日同一钟点；次日被占再按间隔往后", () => {
  const f = lone();
  fill(f.g, "bilibili", 4);
  const first = suggestion(f.ids, [MON(20)]);
  assert.equal(first.err.code, "plan_daily_cap");
  assert.match(first.err.message, /B站：那天已经排了 10 条，每日上限 10 条/);
  assert.deepEqual(first.at, ["2027-01-05 20:00"]);
  occupy(f.g, "bilibili", TUE(20, 5));
  assert.deepEqual(suggestion(f.ids, [MON(20)]).at, ["2027-01-05 20:15"]);
});

test("ACC-reschedule-04：当天没满只撞间隔 → 前后最近；一样近取晚的", () => {
  const f = lone();
  occupy(f.g, "bilibili", MON(19, 55));
  const near = suggestion(f.ids, [MON(20)]);
  assert.equal(near.err.code, "plan_min_gap");
  assert.deepEqual(near.at, ["2027-01-04 20:05"]);
  const tie = lone();
  occupy(tie.g, "bilibili", MON(20));
  assert.deepEqual(suggestion(tie.ids, [MON(20)]).at, ["2027-01-04 20:10"]);
});

test("ACC-reschedule-04：一组里只有一条当天已满 → 整组都挪到周二同一钟点", () => {
  const f = lone(["bilibili", "douyin"]);
  fill(f.g, "bilibili", 4);
  assert.deepEqual(suggestion(f.ids, [MON(20), MON(21, 30)]).at, ["2027-01-05 20:00", "2027-01-05 21:30"]);
});

test("ACC-reschedule-04：间隔和每日上限同时违反，按每日上限处理", () => {
  const f = lone();
  fill(f.g, "bilibili", 4);
  occupy(f.g, "bilibili", MON(20, 5));
  const out = suggestion(f.ids, [MON(20)]);
  assert.equal(out.err.code, "plan_daily_cap");
  assert.deepEqual(out.at, ["2027-01-05 20:00"]);
});

test("ACC-reschedule-04：这个日期组合里往后找不到 → 看下一个组合，不跨到零点", () => {
  const f = lone();
  fill(f.g, "bilibili", 4);
  occupy(f.g, "bilibili", TUE(23, 55));
  assert.deepEqual(suggestion(f.ids, [MON(23, 55)]).at, ["2027-01-06 23:55"]);
});

test("ACC-reschedule-04：搜索跨夏令时仍保留钟点，跳过没有这个钟点的那天", () => inZone("America/Los_Angeles", () => {
  const g = newGroup();
  const work = newWork();
  const [a, b] = ["bilibili", "douyin"].map((p, i) => draft(g, work, p, wall(2027, 3, 1, 12 + i), { approve: false }));
  for (let i = 0; i < 10; i++) occupy(g, "bilibili", wall(2027, 3, 13, 6 + i));
  assert.deepEqual(suggestion([a, b], [wall(2027, 3, 13, 20), wall(2027, 3, 13, 21)]).at, ["2027-03-14 20:00", "2027-03-14 21:00"]);
  assert.deepEqual(suggestion([a, b], [wall(2027, 3, 13, 20), wall(2027, 3, 13, 2, 30)]).at, ["2027-03-15 20:00", "2027-03-15 02:30"]);
}));

test("ACC-reschedule-04：先排除移动稿原来的时段；批内间隔也要查，挪整组解不开就不给建议", () => {
  const f = lone(["bilibili"]);
  const [a] = f.ids;
  db().prepare("UPDATE publish SET scheduled_at = ? WHERE id = ?").run(MON(20), a);
  assert.equal(run(moveTo([[a, MON(20, 5)]]), { now: NOW }).saved, true);

  const g = newGroup();
  const work = newWork(["一", "二"]);
  const pair = [0, 1].map((cut) => draft(g, work, "bilibili", wall(2027, 1, 2, 12 + cut), { cut, approve: false }));
  const out = suggestion(pair, [MON(20), MON(20, 5)]);
  assert.equal(out.err.code, "plan_min_gap");
  assert.equal(out.err.conflicts.length, 2);
  assert.equal(out.at, null);
  assert.match(out.err.message, /没有整组都能用的时间/);
});

test("ACC-reschedule-04：批内一起超过每日上限也拒绝", () => {
  const g = newGroup();
  const work = newWork(["一", "二"]);
  const pair = [0, 1].map((cut) => draft(g, work, "bilibili", wall(2027, 1, 2, 12 + cut), { cut, approve: false }));
  fill(g, "bilibili", 4, 9);
  const out = suggestion(pair, [MON(20), MON(21)]);
  assert.equal(out.err.code, "plan_daily_cap");
  assert.deepEqual(out.at, ["2027-01-05 20:00", "2027-01-05 21:00"]);
});

test("ACC-reschedule-04：14 天都排满就不给建议", () => {
  const f = lone();
  for (let day = 4; day <= 18; day++) fill(f.g, "bilibili", day);
  assert.equal(suggestion(f.ids, [MON(20)]).at, null);
});

test("ACC-reschedule-04：目标时间已过 → 拒绝，建议刚过现在的时间", () => {
  const f = lone();
  const out = suggestion(f.ids, [MON(20)], MON(20, 30));
  assert.equal(out.err.code, "E_TIME_PAST");
  assert.match(out.err.message, /已经过去了/);
  assert.equal(out.err.suggestedAt, MON(20, 30) + 1);
});

test("ACC-reschedule-04：当天只剩不到一秒、之后 14 天已满，仍建议最早可用的毫秒", () => {
  const config = core.paths().configFile;
  const was = existsSync(config) ? readFileSync(config, "utf8") : "{}";
  writeFileSync(config, JSON.stringify({ plan: { rules: { default: { daily_cap: 1 } } } }));
  try {
    const f = lone();
    for (let day = 5; day <= 18; day++) fill(f.g, "bilibili", day, 1);
    const now = TUE(0) - 500;
    const { err } = suggestion(f.ids, [TUE(0) - 1000], now);
    assert.equal(err.code, "E_TIME_PAST");
    assert.equal(err.suggestedAt, now + 1);
    assert.deepEqual(err.suggestion, [{ publishId: f.ids[0], to: now + 1 }]);
    assert.equal(run(moveTo(err.suggestion.map(({ publishId, to }) => [publishId, to])), { now }).saved, true);
  } finally {
    writeFileSync(config, was);
  }
});

test("ACC-reschedule-04：建议不自动保存；接受时用新编号重新校验", () => {
  const f = lone();
  fill(f.g, "bilibili", 4);
  const { err } = suggestion(f.ids, [MON(20)]);
  assert.equal(row(f.ids[0]).scheduled_at, wall(2027, 1, 2, 12));
  const accept = () => run(moveTo(err.suggestion.map((s) => [s.publishId, s.to])), { now: NOW });
  const taken = occupy(f.g, "bilibili", TUE(20));
  rejected(accept, "plan_min_gap");
  sql("DELETE FROM event WHERE publish_id = ?", taken);
  sql("DELETE FROM publish WHERE id = ?", taken);
  assert.equal(accept().saved, true);
  assert.equal(row(f.ids[0]).scheduled_at, TUE(20));
});

test("ACC-reschedule-04：从目标时间前后各最多找 14 天，早的更近就取早的", () => {
  const config = core.paths().configFile;
  const was = existsSync(config) ? readFileSync(config, "utf8") : "{}";
  const gapDays = (days) => writeFileSync(config, JSON.stringify({ plan: { rules: { platforms: { douyin: { min_gap_minutes: days * 1440 } } } } }));
  const now = wall(2026, 12, 1);
  try {
    const f = lone(["douyin"]);
    db().prepare("UPDATE publish SET scheduled_at = ? WHERE id = ?").run(wall(2027, 3, 1), f.ids[0]);
    occupy(f.g, "douyin", MON(20, 1));
    gapDays(13);
    assert.deepEqual(suggestion(f.ids, [MON(20)], now).at, [clock(MON(20, 1) - 13 * DAY)]);
    gapDays(15);
    assert.equal(suggestion(f.ids, [MON(20)], now).at, null);
  } finally {
    writeFileSync(config, was);
  }
});

// ------------------------------------------------------------------ ACC-reschedule-05

test("ACC-reschedule-05：撤销用同一个命令，恢复精确原时间（含秒和毫秒）", () => {
  const f = card();
  sql("UPDATE publish SET scheduled_at = scheduled_at + 12345 WHERE id = ?", f.pub.bilibili);
  const was = f.ids.map((id) => row(id).scheduled_at);
  const moved = run(shift(f.ids, { days: 3 }));
  const undone = run({ requestId: nextId(), items: moved.undo });
  assert.equal(undone.saved, true);
  assert.deepEqual(f.ids.map((id) => row(id).scheduled_at), was);
  for (const id of f.ids) assert.equal(runsOf(id)[0].run_after, row(id).scheduled_at);
});

test("ACC-reschedule-05：原时间已过、被占，或后来又改过 → 整次拒绝，不覆盖后来的修改", () => {
  const past = card();
  const moved = run(shift(past.ids));
  const err = rejected(() => run({ requestId: nextId(), items: moved.undo }, { now: past.base + 3 * HOUR }), "E_TIME_PAST");
  assert.match(err.message, /已经过去了/);

  const taken = card();
  const second = run(shift(taken.ids));
  occupy(taken.g, "bilibili", taken.base);
  const blocked = rejected(() => run({ requestId: nextId(), items: second.undo }), "plan_min_gap");
  assert.ok(blocked.conflicts.length && blocked.suggestion && blocked.suggestedAt);

  const again = card();
  const third = run(shift(again.ids));
  run(shift([again.pub.bilibili], { hours: 1 }));
  rejected(() => run({ requestId: nextId(), items: third.undo }), "E_STALE");
});

test("ACC-reschedule-05：撤销等写锁期间原定时间已过，保留改期结果", async () => {
  const f = card();
  const moved = run(shift(f.ids, { hours: 3 }));
  const args = { requestId: nextId(), items: moved.undo };
  const message = await rejectAfterLock(args, f.base, "E_TIME_PAST");
  assert.match(message, /已经过去了/);
});

// ------------------------------------------------------------------ ACC-publish-at-06

test("ACC-publish-at-06：改期后不再显示「原定…」，撤销恢复原来的来源、交片指定时间和「原定…」", () => {
  const g = newGroup();
  const work = newWork(["一", "二"]);
  const at = Math.floor(Date.now() / MIN) * MIN + 50 * DAY;
  const [a, b] = [0, 1].map((cut) => draft(g, work, "bilibili", at + cut * HOUR, { cut, approve: false }));
  const setRequested = () => sql("UPDATE publish SET requested_at = scheduled_at - ?, time_source = 'delivery' WHERE id IN (?, ?)", HOUR, a, b);
  const shown = (id) => store.suggestedSchedule({ ...row(id), platform: "bilibili" });

  setRequested();
  assert.equal(shown(a).originalAt, at - HOUR);
  // b 没移动：保留它的「原定」。
  const moved = run(moveTo([[a, at + DAY], [b, at + HOUR]]));
  assert.equal(row(a).requested_at, null);
  assert.equal(shown(a).originalAt, null);
  assert.equal(row(b).requested_at, at);

  run({ requestId: nextId(), items: moved.undo });
  assert.deepEqual([row(a).scheduled_at, row(a).requested_at, row(a).time_source], [at, at - HOUR, "delivery"]);
  assert.equal(shown(a).originalAt, at - HOUR);
});
