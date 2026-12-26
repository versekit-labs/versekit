// publish.reschedule：一张日历卡上的多条平台稿一起改发布时间，要么全改，要么全不改
// （ACC-reschedule-01 至 05）。能不能改只在 blockReason() 判一次，日历读数和命令共用。

import { emit, newId, open, sha256 } from "./index.mjs";
import { inTransaction, markPublishTimeChosen, publishStateMessage, violationText, whenLabel } from "./store.mjs";
import { atWall, groupViolations, planRules, suggestGroup, takenSlots, wallOf } from "./schedule-rules.mjs";
import { pausedAccountIds } from "./egress.mjs";
import { timeSourceOf, timeUnset } from "./time-source.mjs";

/** 另一个进程正在写时等它提交，让后来者看到结果后按原规则判断，而不是直接报库被锁。 */
const BUSY_WAIT_MS = 5000;

const coded = (code, message, extra = {}) => Object.assign(new Error(message), { code }, extra);
const invalid = (message) => coded("E_BAD_REQUEST", message);

const PLATFORM_LABELS = { douyin: "抖音", xiaohongshu: "小红书", bilibili: "B站", shipinhao: "视频号", youtube: "YouTube", tiktok: "TikTok", "tiktok-api": "TikTok" };
export const platformLabel = (platform) => PLATFORM_LABELS[platform] ?? platform;

// ------------------------------------------------------------------ 能不能改

/** 一批稿的判断材料。用 SELECT *：旧库缺哪一列就当没有，读数不因此失败。 */
function loadFacts(ids) {
  const conn = open();
  const json = JSON.stringify(ids);
  const all = (sql) => conn.prepare(sql).all(json);
  const byId = (rows) => new Map(rows.map((r) => [r.id, r]));
  const rows = byId(all("SELECT * FROM publish WHERE id IN (SELECT value FROM json_each(?))"));
  const accounts = byId(all("SELECT * FROM account WHERE id IN (SELECT account_id FROM publish WHERE id IN (SELECT value FROM json_each(?)))"));
  const cuts = byId(all("SELECT * FROM cut WHERE id IN (SELECT cut_id FROM publish WHERE id IN (SELECT value FROM json_each(?)))"));
  const runs = new Map();
  for (const run of all(
    `SELECT * FROM run WHERE state IN ('queued','running') AND kind = 'publish' AND target_type = 'publish'
        AND target_id IN (SELECT value FROM json_each(?))`,
  )) runs.set(run.target_id, [...(runs.get(run.target_id) ?? []), run]);
  return { rows, accounts, cuts, runs, held: new Set(pausedAccountIds()) };
}

const revOf = (facts, row) => facts.cuts.get(row.cut_id)?.rev ?? 0;

/** 最近一次进入排队的原因；没有记录返回 null。 */
const queuedReason = (publishId) =>
  open().prepare(
    `SELECT json_extract(payload_json, '$.reason') AS reason FROM event
      WHERE publish_id = ? AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.to') END = 'queued'
      ORDER BY rowid DESC LIMIT 1`,
  ).get(publishId)?.reason ?? null;

/** 这条稿现在为什么不能改时间；能改返回 null。 */
function blockReason(facts, row, now) {
  const no = (reason, code = "E_NOT_RESCHEDULABLE") => ({ code, reason });
  const runs = facts.runs.get(row.id) ?? [];
  if (runs.some((r) => r.state === "running")) return no("已经开始发布", "publish_started");
  if (row.state === "pending_confirm") return null;
  const account = facts.accounts.get(row.account_id);
  if (row.state !== "queued") return no(publishStateMessage({ ...row, platform: account?.platform }));
  if (row.scheduled_at == null || row.scheduled_at <= now) return no("已经到发布时间了");
  if (account?.removed_at != null) return no("账号已经移除");
  if (account?.state === "expired") return no("账号登录失效，停着呢");
  if (account?.state === "banned" || account?.paused_until > now) return no(`账号被风控暂停${account.pause_reason ? `：${account.pause_reason}` : ""}`);
  if (account?.is_manual) return no("账号已手动暂停");
  if (facts.held.has(row.account_id)) return no("发布机网络位置变了，这个账号暂停中");
  const why = queuedReason(row.id);
  if (why !== "approved_by_operator") return no(why == null ? "查不到这条是怎么排上队的，不能当作还没执行过" : "这条不是按时间确认后排队的");
  if (row.mode === "manual") return runs.length ? no("手动发布的稿不该有发布任务") : null;
  if (runs.length !== 1) return no(runs.length ? "发布任务重复了" : "发布任务找不到了");
  if (runs[0].attempts !== 0) return no("发布任务重试过了");
  if (runs[0].last_error) return no("发布任务在等配额或网络恢复");
  return null;
}

/** 日历读数：每条补上版本号、能不能改和原因。 */
export function describeReschedule(rows, now = Date.now()) {
  const facts = loadFacts(rows.map((r) => r.id));
  return rows.map((item) => {
    const row = facts.rows.get(item.id);
    const block = blockReason(facts, row, now);
    return { ...item, rev: revOf(facts, row), reschedulable: !block, rescheduleReason: block?.reason ?? null, timeSource: timeSourceOf(row) };
  });
}

// ------------------------------------------------------------------ 请求

const WALL_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/;

const pad = (n) => String(n).padStart(2, "0");
const clockText = ([y, mo, d, h, mi]) => `${y}-${pad(mo + 1)}-${pad(d)} ${pad(h)}:${pad(mi)}`;
const localClock = (at) => clockText(wallOf(at));

function zoneClock(timeZone) {
  let format;
  try {
    format = new Intl.DateTimeFormat("en-CA", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  } catch {
    throw invalid(`不认识这个时区：${timeZone}`);
  }
  return (at) => {
    const p = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, value]));
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
  };
}

/** 只整理出能比对请求内容的样子；时间、状态、版本对不对留到查过请求记录之后。 */
function normalise({ requestId, items, days = null, hours = null, timeZone = null }) {
  if (typeof requestId !== "string" || !requestId.trim() || requestId.length > 200) throw invalid("请求编号不能为空，最长 200 个字符");
  if (!Array.isArray(items) || !items.length || items.length > 500) throw invalid("要给 1 到 500 条平台稿");
  const list = items.map((item) => {
    const { publishId, at, state, rev, to = null, undoOf = null } = item ?? {};
    if (typeof publishId !== "string" || !publishId) throw invalid("每一条都要有平台稿编号 publishId");
    if (undoOf != null && typeof undoOf !== "string") throw invalid("撤销要带原来那次改期的请求编号");
    return { publishId, at: at ?? null, state: state ?? null, rev: rev ?? null, to, ...(undoOf == null ? {} : { undoOf }) };
  });
  list.sort((a, b) => (a.publishId < b.publishId ? -1 : a.publishId > b.publishId ? 1 : 0));
  return { requestId, content: { items: list, days, hours, timeZone } };
}

function checkShape({ items, days, hours }) {
  if (new Set(items.map((i) => i.publishId)).size !== items.length) throw invalid("平台稿编号重复了");
  const shifting = days != null || hours != null;
  if (shifting && items.some((i) => i.to != null)) throw invalid("整组平移和逐条给目标时间只能选一种");
  // 上限只为挡住算出无效时刻的输入。
  const within = (n, max) => Number.isSafeInteger(n) && Math.abs(n) <= max;
  if (shifting && !(within(days ?? 0, 3660) && within(hours ?? 0, 3660 * 24))) throw invalid("平移的天数和小时必须是整数，且不超过十年");
  for (const i of items) {
    if (!Number.isSafeInteger(i.at) || typeof i.state !== "string" || !Number.isSafeInteger(i.rev)) {
      throw invalid("每一条都要带看到的时间 at、状态 state 和版本 rev");
    }
    if (!shifting && !((Number.isSafeInteger(i.to) && Number.isFinite(new Date(i.to).getTime())) || (typeof i.to === "string" && WALL_RE.test(i.to)))) {
      throw invalid("没有整组平移时，每一条都要给目标时间 to（毫秒时间戳，或发布机钟面 2027-03-14T20:00）");
    }
  }
  return shifting;
}

/**
 * 一条的目标时刻 { at, exists, wall? }。wall 是调用方要的钟面 [年, 月(0 起), 日, 时, 分, …]；
 * exists 为假表示发布机本机没有这个钟点。
 */
function targetOf(item, shifting, { days, hours }) {
  const from = item.at;
  const resolve = (wall) => ({ ...atWall(wall), wall });
  if (shifting) {
    // 净平移为零时保留原时刻，避免把拨回日的第二次钟点解析成第一次。
    if ((days ?? 0) * 24 + (hours ?? 0) === 0) return { at: from, exists: true };
    const [y, mo, d, h, mi, s, ms] = wallOf(from);
    const carried = new Date(Date.UTC(y, mo, d + (days ?? 0), h + (hours ?? 0), mi));
    return resolve([carried.getUTCFullYear(), carried.getUTCMonth(), carried.getUTCDate(), carried.getUTCHours(), mi, s, ms]);
  }
  if (typeof item.to === "number") return { at: item.to, exists: true };
  const [, y, mo, d, h, mi] = WALL_RE.exec(item.to).map(Number);
  const wall = [y, mo - 1, d, h, mi];
  const text = item.to.replace("T", " ");
  if (new Date(Date.UTC(...wall)).toISOString().slice(0, 16).replace("T", " ") !== text) throw invalid(`没有这个时间：${item.to}`);
  // 填的就是原来的钟面：没有移动，不把重复钟点的第二次换成第一次。
  return localClock(from) === text ? { at: from, exists: true } : resolve(wall);
}

/**
 * 撤销：每一条都要对得上服务端那次改期的记录，恢复成什么由记录决定，请求里给的只用来核对（ACC-user-time-03）。
 * 返回 平台稿编号 → { timeSource, requestedAt }；不是撤销返回空表。
 */
function recordedOriginals(conn, items) {
  const out = new Map();
  for (const item of items) {
    if (item.undoOf == null) continue;
    const event = conn.prepare("SELECT payload_json FROM event WHERE dedupe_key = ?").get(`publish.reschedule:${item.undoOf}`);
    const { result, originals } = event ? JSON.parse(event.payload_json) : {};
    const undo = result?.undo?.find((u) => u.publishId === item.publishId);
    const original = originals?.find((o) => o.publishId === item.publishId);
    if (!undo || !original || ["at", "state", "rev", "to"].some((key) => undo[key] !== item[key])) {
      throw invalid("这条撤销和原来的改期记录对不上");
    }
    out.set(item.publishId, original);
  }
  if (out.size && out.size !== items.length) throw invalid("撤销和改期不能放在同一次请求里");
  return out;
}

/**
 * 升级前打开的页面发来的撤销没有 undoOf，不知道原来的来源，照普通改期存就成了「人选的」，不能当撤销成功。
 * 认得出来的（整组逐条和同一次改期记下的 undo 完全一致）就拒绝，请人刷新后再改。
 * 边界：只认精确时刻的目标，拖动和小窗交的是钟面，不会误认；对不上任何记录的按普通改期处理，
 * 结果是人选的时间。命令行手写的条目恰好和某次 undo 一致，也会被当成旧撤销拒绝。
 */
function assertNotOldUndo(conn, items, workId) {
  if (items.some((i) => i.undoOf != null || typeof i.to !== "number")) return;
  if (items.every((i) => i.to === i.at)) return; // 旧版同时间保存不产生撤销，这只能是再存一次
  const same = (undo) => undo.length === items.length && items.every((i) => undo.some((u) => ["publishId", "at", "state", "rev", "to"].every((key) => u[key] === i[key])));
  for (const { payload_json: json } of conn.prepare("SELECT payload_json FROM event WHERE type = 'schedule.moved' AND json_extract(payload_json, '$.workId') = ?").iterate(workId)) {
    const { result } = JSON.parse(json);
    if (result?.undo && same(result.undo)) throw coded("E_UNDO_OUTDATED", "这个撤销是旧页面发来的，没有执行。请刷新页面后再改时间");
  }
}

const suggestionExtra = (entries, ats) =>
  ats ? { suggestedAt: Math.min(...ats), suggestion: entries.map((e, i) => ({ publishId: e.row.id, to: ats[i] })) } : {};

const suggestionText = (ats, now) => (ats ? `。建议改到：${[...new Set(ats)].map((at) => whenLabel(at, now)).join("、")}` : "。前后 14 天没有整组都能用的时间");

/** 确认时选的时间：时刻，或网页小窗给的发布机钟面（总要带时区）。和改期用同一套核对。 */
export function resolveChosenTime({ at = null, time = null, timeZone = null }) {
  if (at == null && time == null) return {};
  if (at != null && time != null) throw invalid("发布时间只能给一种写法");
  if (time != null && !timeZone) throw invalid("缺少时区，请刷新页面再试");
  if (time != null && !WALL_RE.test(time)) throw invalid(`看不懂这个时间：${time}`);
  if (at != null && !Number.isFinite(new Date(at).getTime())) throw invalid("发布时间必须是毫秒时间戳");
  const target = targetOf({ at: at ?? 0, to: at ?? time }, false, {});
  if (timeZone && target.exists && zoneClock(timeZone)(target.at) !== localClock(target.at)) {
    throw coded("E_TIMEZONE_MISMATCH", "这台设备和发布机显示的时间不同，请核对时区后再确认");
  }
  return { at: target.at, missingClock: !target.exists };
}

function apply({ requestId, content }, { origin, now }) {
  const conn = open();
  const dedupeKey = `publish.reschedule:${requestId}`;
  const requestHash = sha256(JSON.stringify(content));
  const recorded = conn.prepare("SELECT payload_json FROM event WHERE dedupe_key = ?").get(dedupeKey);
  const { items, timeZone } = content;
  // 网页即使重放命令行已保存的请求，也必须带时区。
  if (origin === "web" && !timeZone) throw invalid("缺少时区，请刷新页面再试");
  if (recorded) {
    const payload = JSON.parse(recorded.payload_json);
    if (payload.requestHash !== requestHash) throw coded("E_REQUEST_REUSED", "这个请求编号已经用于另一份内容，换一个新编号");
    return payload.result;
  }

  const shifting = checkShape(content);
  const originals = recordedOriginals(conn, items);
  if (originals.size && shifting) throw invalid("撤销不能同时平移");
  const seenClock = timeZone == null ? null : zoneClock(timeZone);

  const facts = loadFacts(items.map((i) => i.publishId));
  const rows = items.map((i) => {
    const row = facts.rows.get(i.publishId);
    if (!row) throw coded("E_NOT_FOUND", `没有这条平台稿：${i.publishId}`);
    return row;
  });
  const platformOf = (row) => platformLabel(facts.accounts.get(row.account_id)?.platform);
  if (new Set(rows.map((r) => r.work_id)).size > 1) throw invalid("一次只能改同一个作品的平台稿");
  assertNotOldUndo(conn, items, rows[0].work_id);
  if (new Set(rows.map((r) => facts.accounts.get(r.account_id)?.group_id ?? null)).size > 1) throw invalid("一次只能改同一个账号组的平台稿");

  const conflictError = (code, conflicts, message, extra = {}) => coded(code, message, { conflicts, ...extra });
  const rejected = [];
  items.forEach((item, i) => {
    const row = rows[i];
    const changed = [
      row.scheduled_at !== item.at && "时间",
      row.state !== item.state && "状态",
      revOf(facts, row) !== item.rev && "内容版本",
    ].filter(Boolean);
    const block = blockReason(facts, row, now);
    const problem = block?.code === "publish_started" ? block
      : changed.length ? { code: "E_STALE", reason: `${changed.join("、")}在你打开之后变了` }
      : block;
    if (problem) rejected.push({ publishId: row.id, platform: facts.accounts.get(row.account_id)?.platform, code: problem.code, reason: problem.reason });
  });
  if (rejected.length) {
    const names = rejected.map((r) => `${platformLabel(r.platform)}：${r.reason}`).join("；");
    throw conflictError(rejected[0].code, rejected, `${names}。这次一条都没改`);
  }

  const targets = items.map((item) => targetOf(item, shifting, content));
  if (seenClock) {
    const same = (at) => seenClock(at) === localClock(at);
    const differs = items.some((item, i) => !same(item.at) || (targets[i].exists && !same(targets[i].at)));
    if (differs) throw coded("E_TIMEZONE_MISMATCH", "这台设备和发布机显示的时间不同，请核对时区后再改");
  }

  // 先排除这次移动的稿原来占用的时段。
  const moving = new Set(items.map((i) => i.publishId));
  const takenOf = (accountId) => takenSlots(accountId, "").filter((slot) => !moving.has(slot.publishId)).map((slot) => slot.t);
  // 没人定过时间的稿，选的时间和建议一样也算选过；撤销时按记录恢复来源。这两种时间不动也要写库。
  const changesSource = (row) => originals.has(row.id)
    ? timeSourceOf(row) !== originals.get(row.id).timeSource
    : !shifting && row.state === "pending_confirm" && timeUnset(row);
  const entries = items.map((item, i) => ({
    row: rows[i],
    accountId: rows[i].account_id,
    rules: planRules(facts.accounts.get(rows[i].account_id).platform),
    at: targets[i].at,
    wall: targets[i].wall,
    moved: targets[i].at !== item.at || !targets[i].exists || changesSource(rows[i]),
    taken: takenOf(rows[i].account_id),
  }));

  const missing = entries.filter((_, i) => !targets[i].exists);
  if (missing.length) {
    const ats = suggestGroup(entries, now);
    const conflicts = missing.map((e) => ({ publishId: e.row.id, platform: facts.accounts.get(e.accountId).platform, code: "E_TIME_NONEXISTENT", reason: "那个钟点因夏令时不存在" }));
    throw conflictError("E_TIME_NONEXISTENT", conflicts,
      `${[...new Set(missing.map((e) => platformOf(e.row)))].join("、")}：目标钟点因夏令时不存在，这次一条都没改${suggestionText(ats, now)}`,
      suggestionExtra(entries, ats));
  }

  const violations = groupViolations(entries, now);
  if (violations.length) {
    const conflicts = violations.map((v) => {
      const e = entries[v.index];
      const reason = violationText(v, e, now);
      return { publishId: e.row.id, platform: facts.accounts.get(e.accountId).platform, code: v.code, at: e.at, reason };
    });
    const ats = suggestGroup(entries, now);
    const code = (conflicts.find((c) => c.code === "plan_daily_cap") ?? conflicts[0]).code;
    throw conflictError(code, conflicts,
      `${conflicts.map((c) => `${platformLabel(c.platform)}：${c.reason}`).join("；")}。这次一条都没改${suggestionText(ats, now)}`,
      suggestionExtra(entries, ats));
  }

  const changed = entries.filter((e) => e.moved);
  const workId = rows[0].work_id;
  const result = { requestId, workId, saved: changed.length > 0, moved: [], unchanged: entries.filter((e) => !e.moved).map((e) => e.row.id), undo: [] };
  // 时间和来源都没变：不写库、不加版本、不产生事件。
  if (!changed.length) return result;

  const cutIds = new Set(changed.map((e) => e.row.cut_id).filter(Boolean));
  const bump = conn.prepare("UPDATE cut SET rev = rev + 1 WHERE id = ?");
  for (const cutId of cutIds) bump.run(cutId);
  const save = conn.prepare("UPDATE publish SET scheduled_at = ?, updated_at = ? WHERE id = ?");
  // 任务换一个编号：确认后还没来得及放行提前上传等手里拿着旧编号的操作，就改不到改期后的任务。
  const saveRun = conn.prepare("UPDATE run SET id = ?, run_after = ? WHERE id = ?");
  const restore = conn.prepare("UPDATE publish SET requested_at = ?, time_source = ? WHERE id = ?");
  const stamp = Date.now();
  const before = [];
  for (const e of changed) {
    const { row, at } = e;
    save.run(at, stamp, row.id);
    before.push({ publishId: row.id, timeSource: timeSourceOf(row), requestedAt: row.requested_at ?? null });
    const original = originals.get(row.id);
    if (original) restore.run(original.requestedAt, original.timeSource, row.id);
    else markPublishTimeChosen(conn, row.id);
    for (const run of facts.runs.get(row.id) ?? []) saveRun.run(newId("run"), at, run.id);
    const rev = revOf(facts, row) + (cutIds.has(row.cut_id) ? 1 : 0);
    result.moved.push({ publishId: row.id, platform: facts.accounts.get(row.account_id).platform, cutId: row.cut_id, from: row.scheduled_at, to: at, state: row.state, rev, timeSource: original?.timeSource ?? "user" });
    result.undo.push({ publishId: row.id, at, state: row.state, rev, to: row.scheduled_at, undoOf: requestId });
  }
  const recordedId = emit({
    type: "schedule.moved",
    payload: { workId, publishIds: changed.map((e) => e.row.id), via: "publish.reschedule", requestHash, result, originals: before },
    dedupeKey,
  });
  if (!recordedId) throw coded("E_REQUEST_REUSED", "这个请求编号已经用过了，换一个新编号");
  return result;
}

/**
 * publish.reschedule。校验、写入、请求记录和事件在同一个 BEGIN IMMEDIATE 事务里。
 * origin 为 "web" 时必须带时区。
 */
export function reschedulePublishes(args, { origin = "cli", now } = {}) {
  const request = normalise(args);
  const conn = open();
  const { timeout } = conn.prepare("PRAGMA busy_timeout").get();
  conn.exec(`PRAGMA busy_timeout = ${BUSY_WAIT_MS}`);
  try {
    // 等到写锁后再取时间，排期和撤销的截止时刻可能在等锁时经过。
    return inTransaction(() => apply(request, { origin, now: now ?? Date.now() }), { immediate: true });
  } finally {
    conn.exec(`PRAGMA busy_timeout = ${Number(timeout)}`);
  }
}
