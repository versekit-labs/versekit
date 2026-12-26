// 平台排期规则：每个账号每日上限、两条之间的最小间隔（ACC-v2-confirm-06）。
//
// 默认值由所有者定（2026-11-15）：每个平台、每个账号每日 10 条，最小间隔 10 分钟，所有平台同一组。
// 数字只在 DEFAULT_PLAN_RULES 里出现一次；要改写进 config.json，可按平台覆盖：
//   { "plan": { "rules": { "default": { "daily_cap": 10, "min_gap_minutes": 10 },
//                          "platforms": { "xiaohongshu": { "daily_cap": 3, "min_gap_minutes": 60 } } } } }
// 配错的值（非正整数）退回默认，不会变成「不限制」。
//
// 「一天」按本机时区的自然日算。建议时间包含同账号的待确认稿，好让建议错开。
// 确认时只计入已排期、正在发和已发出的平台稿（ACC-confirm-fb-11）。

import { open } from "./index.mjs";
import { readConfig } from "./config.mjs";

export const DEFAULT_PLAN_RULES = Object.freeze({ daily_cap: 10, min_gap_minutes: 10 });

/** 不占名额的状态：人没打算发，或已经没发出去。 */
export const SLOT_FREE_STATES = ["skipped", "canceled", "failed", "blocked", "expired"];

const CONFIRMED_SLOT_STATES = ["queued", "auto_running", "draft_running", "published", "published_limited"];

// Both range queries must match the expression in idx_publish_effective_at.
export const PUBLISH_EFFECTIVE_AT = "COALESCE(p.published_at, p.scheduled_at)";

const ALIAS_OF = { "tiktok-api": "tiktok" };

const posInt = (v) => (Number.isInteger(v) && v > 0 ? v : null);

/** 某平台生效的规则：平台覆盖 > 配置里的 default > 内置默认。返回 { dailyCap, minGapMs, minGapMinutes }。 */
export function planRules(platform, config = readConfig()) {
  const rules = config?.plan?.rules ?? {};
  // 同一个对人展示的平台的另一个后端沿用它的覆盖：tiktok-api（官方接口）与 tiktok 用同一套每日上限、最小间隔。
  const pick = (key) =>
    posInt(rules.platforms?.[platform]?.[key])
    ?? posInt(rules.platforms?.[ALIAS_OF[platform]]?.[key]) ?? posInt(rules.default?.[key]) ?? DEFAULT_PLAN_RULES[key];
  const dailyCap = pick("daily_cap");
  const minGapMinutes = pick("min_gap_minutes");
  return { dailyCap, minGapMinutes, minGapMs: minGapMinutes * 60e3 };
}

const dayStart = (t) => {
  const d = new Date(t);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};
const nextDayStart = (t) => {
  const d = new Date(t);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
};

/**
 * 纯函数：时间 `at` 在已占用时间 `taken`（毫秒数组）旁边合不合规则。
 * 返回 null 表示合规，否则 { reason: "daily_cap" | "min_gap", ... }。
 */
export function violationAt(at, taken, { dailyCap, minGapMs }) {
  const near = taken.filter((t) => Math.abs(t - at) < minGapMs);
  if (near.length) return { reason: "min_gap", conflictAt: near.sort((a, b) => Math.abs(a - at) - Math.abs(b - at))[0] };
  const from = dayStart(at);
  const to = nextDayStart(at);
  const sameDay = taken.filter((t) => t >= from && t < to).length;
  if (sameDay >= dailyCap) return { reason: "daily_cap", count: sameDay };
  return null;
}

/**
 * 纯函数：离 `at` 最近、晚于 `now` 且满足两条规则的时间（离得一样远取晚的）。
 * 可行区间的边界只会是「别的时间 ± 最小间隔」或自然日的边界，所以只试这些点。
 */
export function nearestAvailable(at, taken, rules, now = Date.now()) {
  const days = Math.ceil((taken.length + 1) / rules.dailyCap) + 2;
  const candidates = new Set([at]);
  for (const t of taken) {
    candidates.add(t + rules.minGapMs);
    candidates.add(t - rules.minGapMs);
  }
  let d = dayStart(at);
  for (let i = 0; i < days; i++) {
    candidates.add(d);
    candidates.add(d - 1);
    d = nextDayStart(d);
  }
  d = dayStart(at);
  for (let i = 0; i < days; i++) {
    d = dayStart(d - 1);
    candidates.add(d);
    candidates.add(d - 1);
  }
  let best = null;
  for (const c of candidates) {
    if (c <= now || violationAt(c, taken, rules)) continue;
    if (best == null || Math.abs(c - at) < Math.abs(best - at) || (Math.abs(c - at) === Math.abs(best - at) && c > best)) best = c;
  }
  return best;
}

/**
 * 制作机指定时间只往后排。遇到满额日，按发布机本地钟点跳到次日。
 * 从起始时间取钟点，避免连续满额或夏令时缺失钟点时逐日漂移。
 */
export function placeRequestedTime(requestedAt, taken, rules, now) {
  const start = Math.max(requestedAt, now + 60e3);
  const clock = new Date(start);
  let at = start;
  let reason = start === requestedAt ? null : "too_soon";
  while (Number.isFinite(at)) {
    const day = dayStart(at);
    const nextDay = nextDayStart(at);
    if (taken.filter((t) => t >= day && t < nextDay).length >= rules.dailyCap) {
      const next = new Date(nextDay);
      at = next.setHours(clock.getHours(), clock.getMinutes(), clock.getSeconds(), clock.getMilliseconds());
      reason ??= "daily_cap";
      continue;
    }
    const near = violationAt(at, taken, rules);
    if (!near) return { suggestedAt: at, scheduleReason: reason };
    at = near.conflictAt + rules.minGapMs;
    reason ??= "min_gap";
  }
  return { suggestedAt: null, scheduleReason: "full" };
}

/** 这个账号上除 `excludePublishId` 外已占名额的时间点。确认时传 `confirmedOnly`。 */
export function takenTimes(accountId, excludePublishId, { confirmedOnly = false } = {}) {
  const states = confirmedOnly ? CONFIRMED_SLOT_STATES : SLOT_FREE_STATES;
  const operator = confirmedOnly ? "IN" : "NOT IN";
  const placeholders = states.map(() => "?").join(",");
  return open()
    .prepare(
      `SELECT COALESCE(published_at, scheduled_at) AS t FROM publish
        WHERE account_id = ? AND id != ? AND state ${operator} (${placeholders})
          AND COALESCE(published_at, scheduled_at) IS NOT NULL`,
    )
    .all(accountId, excludePublishId, ...states)
    .map((r) => r.t);
}

/**
 * 同 takenTimes，但带上占着这个时段的那条平台稿是什么（作品名、成片名、状态），
 * 好让「被挡住」的原因说清是哪一条（ACC-confirm-fb-12）。
 */
export function takenSlots(accountId, excludePublishId, { confirmedOnly = false } = {}) {
  const states = confirmedOnly ? CONFIRMED_SLOT_STATES : SLOT_FREE_STATES;
  const operator = confirmedOnly ? "IN" : "NOT IN";
  const placeholders = states.map(() => "?").join(",");
  return open()
    .prepare(
      `SELECT p.id AS publishId, p.state, COALESCE(p.published_at, p.scheduled_at) AS t, p.work_id AS workId, w.title AS workTitle, p.cut_id AS cutId, c.title AS cutTitle
         FROM publish p LEFT JOIN work w ON w.id = p.work_id LEFT JOIN cut c ON c.id = p.cut_id
        WHERE p.account_id = ? AND p.id != ? AND p.state ${operator} (${placeholders})
          AND COALESCE(p.published_at, p.scheduled_at) IS NOT NULL`,
    )
    .all(accountId, excludePublishId, ...states);
}

/** 挡住 `at` 的那一条：最小间隔挡的是冲突时间那条；每日上限挡的是当天离它最近的一条。 */
export function blockingSlot(violation, at, slots) {
  if (!violation) return null;
  if (violation.reason === "min_gap") return slots.find((s) => s.t === violation.conflictAt) ?? null;
  const from = dayStart(at);
  const to = nextDayStart(at);
  return slots.filter((s) => s.t >= from && s.t < to).sort((a, b) => Math.abs(a.t - at) - Math.abs(b.t - at))[0] ?? null;
}

const fmt = (t) => {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

/**
 * publish.edit 改时间前调用：违规就抛错，信息里带最近的可用时间；错误对象上有 code、suggestedAt。
 * `row` 是 store.getPublish 的结果（要有 id、account_id、platform）。
 */
export function assertPlanSlot(row, at, { now = Date.now(), config } = {}) {
  const rules = planRules(row.platform, config);
  const taken = takenTimes(row.account_id, row.id);
  const v = violationAt(at, taken, rules);
  if (!v) return { ok: true, rules };
  const suggestedAt = nearestAvailable(at, taken, rules, now);
  const why =
    v.reason === "daily_cap"
      ? `${row.platform} 这个账号那天已经排了 ${v.count} 条，每日上限 ${rules.dailyCap} 条`
      : `和 ${fmt(v.conflictAt)} 那条隔得太近，最小间隔 ${rules.minGapMinutes} 分钟`;
  const hint = suggestedAt != null ? `最近的可用时间：${fmt(suggestedAt)}` : "近期没有可用时间";
  const err = new Error(`改的时间违反平台规则：${why}。${hint}`);
  err.code = v.reason === "daily_cap" ? "plan_daily_cap" : "plan_min_gap";
  err.suggestedAt = suggestedAt;
  throw err;
}

/** 给页面和 `hifabu plan show` 看的：某平台生效的规则，以及它是不是还是内置默认值（没被 config 改过）。 */
export function describeRules(platform, config = readConfig()) {
  const r = planRules(platform, config);
  return {
    platform,
    dailyCap: r.dailyCap,
    minGapMinutes: r.minGapMinutes,
    // 「还是内置默认」对这个平台而言：有平台内置默认的（抖音 3 条）按它比，不是和全局 10 条比。
    capIsDefault: r.dailyCap === DEFAULT_PLAN_RULES.daily_cap,
    gapIsDefault: r.minGapMinutes === DEFAULT_PLAN_RULES.min_gap_minutes,
    isDefault:
      r.dailyCap === DEFAULT_PLAN_RULES.daily_cap && r.minGapMinutes === DEFAULT_PLAN_RULES.min_gap_minutes,
  };
}

const dayKey = (t) => {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

/**
 * 日历列头的「平台额度」（ACC-v3-cal-06）：[from, to] 里每个「天 × 平台」已占几条、上限几条。
 * 占名额的口径和排期一样（takenTimes：除 SLOT_FREE_STATES 外都占，含现在发、我自己发的），
 * 上限来自同一个 planRules()；「一天」同样按本机时区的自然日。同一天同一平台有几个账号时取最多的那个账号，
 * 因为上限是按账号算的（violationAt）。`over` = 已占超过上限，和 assertPlanSlot 拒绝的条件一致（>= 上限再加一条才拒，所以超 = used > cap）。
 */
export function dayUsage({ from, to, groupId = null, config } = {}) {
  const placeholders = SLOT_FREE_STATES.map(() => "?").join(",");
  const rows = open()
    .prepare(
      `SELECT p.account_id, a.platform, ${PUBLISH_EFFECTIVE_AT} AS t
         FROM publish p JOIN account a ON a.id = p.account_id
        WHERE p.state NOT IN (${placeholders})
          AND ${PUBLISH_EFFECTIVE_AT} BETWEEN ? AND ?
          AND (? IS NULL OR a.group_id = ?)`,
    )
    .all(...SLOT_FREE_STATES, from, to, groupId, groupId);
  const per = new Map();
  for (const r of rows) {
    const k = `${dayKey(r.t)}|${r.platform}|${r.account_id}`;
    per.set(k, (per.get(k) ?? 0) + 1);
  }
  const out = new Map();
  for (const [k, n] of per) {
    const [day, platform] = k.split("|");
    const key = `${day}|${platform}`;
    out.set(key, { day, platform, used: Math.max(out.get(key)?.used ?? 0, n) });
  }
  return [...out.values()]
    .map((u) => {
      const { dailyCap } = planRules(u.platform, config);
      return { ...u, cap: dailyCap, over: u.used > dailyCap };
    })
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.platform < b.platform ? -1 : 1));
}

// ------------------------------------------------------------------ 整组改发布时间（publish.reschedule，ACC-reschedule-01、04）
// 「钟面」一律指发布机本机时区的年月日时分。

/** 时刻 → 本机钟面各项 [年, 月(0 起), 日, 时, 分, 秒, 毫秒]。 */
export function wallOf(t) {
  const d = new Date(t);
  return [d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()];
}

/**
 * 本机钟面 → 时刻。各项可以越界（32 号、25 点），先按日历进位。
 * 同一钟点出现两次取第一次；夏令时跳过、不存在的钟点返回 exists: false，at 是往后挪过缺口的时刻。
 */
export function atWall([y, mo, d, h = 0, mi = 0, s = 0, ms = 0]) {
  const utc = Date.UTC(y, mo, d, h, mi, s, ms);
  const want = new Date(utc);
  const candidates = [-1, 1].map((side) => utc + new Date(utc + side * 86400e3).getTimezoneOffset() * 60e3);
  const hits = candidates.filter((t) => {
    const got = new Date(t);
    return got.getDate() === want.getUTCDate() && got.getHours() === want.getUTCHours() && got.getMinutes() === want.getUTCMinutes();
  });
  return hits.length ? { at: Math.min(...hits), exists: true } : { at: candidates[0], exists: false };
}

/** 按钟面平移天数和小时，分钟不变。 */
export function shiftWall(t, days, hours = 0) {
  const [y, mo, d, h, mi, s, ms] = wallOf(t);
  return atWall([y, mo, d + days, h + hours, mi, s, ms]);
}

export const SUGGEST_RANGE_DAYS = 14;

const calendarDay = (t) => {
  const [y, mo, d] = wallOf(t);
  return Date.UTC(y, mo, d) / 86400e3;
};

/** 第 index 条放在 ats[index] 时：除它以外占着同一账号时段的时间。 */
function takenBeside(entries, ats, index) {
  const { accountId, taken } = entries[index];
  return [...taken, ...ats.filter((_, i) => i !== index && entries[i].accountId === accountId)];
}

const fullDay = (at, taken, { dailyCap }) => {
  const from = dayStart(at);
  const to = nextDayStart(at);
  return taken.filter((t) => t >= from && t < to).length >= dailyCap;
};

/**
 * 一组目标时间里不合规的条目。entries: [{ accountId, rules, at, moved, taken, wall? }]，
 * taken 是这次移动的稿以外的已占时间，wall 是调用方要的钟面（目标钟点不存在时和 at 不同）；只检查 moved 的条目，没动的条目只占时段。
 * 每日上限优先于最小间隔。返回 [{ index, code, count?, conflictAt? }]。
 */
export function groupViolations(entries, now) {
  const ats = entries.map((e) => e.at);
  const out = [];
  entries.forEach((e, index) => {
    if (!e.moved) return;
    const taken = takenBeside(entries, ats, index);
    if (e.at <= now) return out.push({ index, code: "E_TIME_PAST" });
    if (fullDay(e.at, taken, e.rules)) {
      const from = dayStart(e.at);
      const to = nextDayStart(e.at);
      return out.push({ index, code: "plan_daily_cap", count: taken.filter((t) => t >= from && t < to).length });
    }
    const v = violationAt(e.at, taken, e.rules);
    if (v) out.push({ index, code: "plan_min_gap", conflictAt: v.conflictAt });
  });
  return out;
}

/**
 * 整组一起可用的建议时间（与 entries 一一对应），没有解返回 null。
 * 有条目撞每日上限：整组按日历向后平移整数天（次日起），钟点不变；在整组满足每日上限的日期组合上
 * 按最小间隔往后找，不换日期。这个组合没有共同可用时间就看下一个组合。
 * 否则整组平移同一段时长，取离目标最近的；一样近取晚的。前后最多各 14 个自然日。
 */
export function suggestGroup(entries, now) {
  const targets = entries.map((e) => e.at);
  const nextMinute = Math.ceil((now + 1) / 60e3) * 60e3;
  const inRange = (at, i) => Math.abs(calendarDay(at) - calendarDay(targets[i])) <= SUGGEST_RANGE_DAYS;
  const fits = (ats) =>
    ats.every((at, i) => at > now && inRange(at, i) && !violationAt(at, takenBeside(entries, ats, i), entries[i].rules));
  const edges = (base, sides) => {
    const out = new Set([0]);
    entries.forEach((e, i) => {
      out.add(nextMinute - base[i]);
      const others = [...e.taken, ...base.filter((_, j) => j !== i && entries[j].accountId === e.accountId)];
      // 批内两条一起平移，间距不变，只有和批外稿的边界能解开冲突。
      for (const t of others) for (const side of sides) out.add(t + side * e.rules.minGapMs - base[i]);
    });
    return out;
  };

  if (entries.some((e, i) => e.moved && fullDay(e.at, takenBeside(entries, targets, i), e.rules))) {
    for (let k = 1; k <= SUGGEST_RANGE_DAYS; k++) {
      const shifted = entries.map((e) => {
        const [y, mo, d, h, mi, s, ms] = e.wall ?? wallOf(e.at);
        return atWall([y, mo, d + k, h, mi, s, ms]);
      });
      if (shifted.some((x) => !x.exists)) continue;
      const base = shifted.map((x) => x.at);
      if (base.some((at, i) => fullDay(at, takenBeside(entries, base, i), entries[i].rules))) continue;
      const deltas = [...edges(base, [1])].filter((d) => d >= 0).sort((a, b) => a - b);
      for (const delta of deltas) {
        const ats = base.map((at) => at + delta);
        if (ats.every((at, i) => calendarDay(at) === calendarDay(base[i])) && fits(ats)) return ats;
      }
    }
    return null;
  }

  const deltas = edges(targets, [1, -1]);
  // 相邻日期排满时，最近的可用点在自然日边界上。
  targets.forEach((at) => {
    for (let k = -SUGGEST_RANGE_DAYS; k <= SUGGEST_RANGE_DAYS; k++) {
      const [y, mo, d] = wallOf(at);
      const start = atWall([y, mo, d + k]).at;
      deltas.add(start - at);
      deltas.add(start - 60e3 - at);
    }
  });
  for (const delta of [...deltas].sort((a, b) => Math.abs(a) - Math.abs(b) || b - a)) {
    const ats = targets.map((at) => at + delta);
    if (fits(ats)) return ats;
  }
  return null;
}
