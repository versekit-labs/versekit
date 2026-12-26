// When to take the next snapshot (ARCHITECTURE §9.1).
//
// The cadence is front-loaded because that is when the curve is worth looking at: +1h, +6h,
// +24h, +3d, +7d, then daily until 30 days. It is a pure function of (published_at, now) so the
// schedule survives restarts and does not need a per-publish cursor in the database — a manual
// collection at 2h must not shift the 6h point.

export const COLLECT_OFFSETS = [3600e3, 6 * 3600e3, 24 * 3600e3, 3 * 24 * 3600e3, 7 * 24 * 3600e3];
export const DAILY_MS = 24 * 3600e3;
export const COLLECT_WINDOW_MS = 30 * DAILY_MS;

// A collection that runs a few milliseconds late must not make the next offset look "already
// passed" and skip from 1h straight to 6h.
const GRACE_MS = 60e3;

/**
 * Next capture time for a publish, or null when the 30-day window is over.
 * `now` is injectable so the rule can be tested without waiting three days.
 */
export function nextCollectAt(publishedAt, now = Date.now(), { list = null } = {}) {
  if (!Number.isFinite(publishedAt) || publishedAt <= 0) return null;
  const age = now - publishedAt;
  if (age > COLLECT_WINDOW_MS) return null;

  for (const offset of COLLECT_OFFSETS) {
    if (list === "web" && offset === COLLECT_OFFSETS[0]) continue;
    if (offset > age + GRACE_MS) return publishedAt + offset;
  }
  if (list) return null;

  // 七天之后进入每日档：第 n 天 = 7d + n*1d，直到 30 天。
  const last = COLLECT_OFFSETS.at(-1);
  const n = Math.floor((age - last) / DAILY_MS) + 1;
  const next = publishedAt + last + n * DAILY_MS;
  return next - publishedAt > COLLECT_WINDOW_MS ? null : next;
}

/** Human label for the schedule, used by docs and `hifabu now` later. */
export const COLLECT_SHAPE = "发布后 +1h · +6h · +24h · +3d · +7d，之后每天一次，最多 30 天";

export const LIST_WINDOW_MS = 10 * 60e3;
export const LIST_HEAD_INTERVAL_MS = 30 * 60e3;
export const DAILY_COLLECT_SESSIONS = 3;
export const dailyCollectPages = (platform) => ["douyin", "xiaohongshu"].includes(platform) ? 12 : 30;
/** 一天只开一次作品列表的平台（ACC-douyin-data-02）；其余返回 null。 */
export const dailyListSessions = (platform) => platform === "douyin" ? 1 : null;

/** 抖音作品列表明确回的普通业务拒绝；登录、风控、网络、解析和存储错误都不算。 */
export const isListRejection = (platform, error) => platform === "douyin" &&
  error?.code === "platform_reject" && /^douyin_work_list_-?\d+$/.test(error.platformCode ?? "");

/**
 * 今天这类任务还能不能开始；能就返回 null，不能返回给人看的原因。
 * 领取任务、手动刷新和页面显示都只用这一份。
 */
export function collectQuotaBlock(platform, kind, { sessions = 0, pages = 0, listSessions = 0 } = {}) {
  const lists = dailyListSessions(platform);
  if (lists != null && isListKind(kind) && listSessions >= lists) return "今天已经打开过一次作品列表，明天再取";
  // 列表那一次还没用时给它留一个位置，登录检查不能把它占掉。
  const reserved = lists != null && !isListKind(kind) ? Math.max(0, lists - listSessions) : 0;
  return sessions >= DAILY_COLLECT_SESSIONS - reserved || pages >= dailyCollectPages(platform)
    ? "账号今天的采集额度已用完，明天再运行" : null;
}
export const dailyCollectDetails = (platform) => platform === "xiaohongshu" ? 3 : 0;
const DETAIL_CHECKPOINTS = [1, 3, 7, 30];
const DETAIL_HISTORY_MS = 90 * DAILY_MS;
const DETAIL_HISTORY_LIMIT = 30;

/** The latest due checkpoint also covers earlier missed points when a session catches up. */
export function dueDetailCheckpoint(publishedAt, at) {
  if (!Number.isFinite(publishedAt)) return null;
  const days = DETAIL_CHECKPOINTS.findLast((day) => publishedAt + day * DAILY_MS <= at);
  return days == null ? null : publishedAt + days * DAILY_MS;
}

export function planCollectDetails(posts, at, startedAt) {
  const checkpoints = [];
  const history = [];
  for (const post of posts) {
    if (!Number.isFinite(post.publishedAt) || post.publishedAt < at - DETAIL_HISTORY_MS || post.publishedAt > at) continue;
    // Notes whose last checkpoint pre-dates detail collection join the historical backfill.
    if (post.linked && post.publishedAt + COLLECT_WINDOW_MS >= startedAt) {
      const due = dueDetailCheckpoint(post.publishedAt, at);
      if (due != null && (post.detailAt == null || post.detailAt < due)) checkpoints.push({ ...post, due });
    } else if (Number.isFinite(post.play)) {
      history.push(post);
    }
  }
  checkpoints.sort((a, b) => a.due - b.due || a.externalId.localeCompare(b.externalId));
  history.sort((a, b) => b.play - a.play || a.externalId.localeCompare(b.externalId));
  const backfill = history.slice(0, DETAIL_HISTORY_LIMIT).filter((post) => post.detailAt == null);
  return [...checkpoints, ...backfill].map((post) => post.externalId);
}

export const isListKind = (kind) => kind === "list" || kind === "list_head";
export const LIST_DAILY = "collect_daily";
export const LIST_DEEP = "collect_deep";
export const LIST_HEAD = "collect_head";
export const LIST_MANUAL = "collect_manual";
export const isScheduledList = (targetType) => [LIST_DAILY, LIST_DEEP, LIST_HEAD].includes(targetType);

const LOCAL_PLATFORMS = new Set(["tiktok", "tiktok-api", "youtube"]);

export function collectWindow(platform, at) {
  if (LOCAL_PLATFORMS.has(platform)) {
    const date = new Date(at);
    return { start: date.setHours(9, 0, 0, 0), end: date.setHours(23, 0, 0, 0) };
  }
  const beijingDay = new Date(at + 8 * 3600e3).toISOString().slice(0, 10);
  return { start: Date.parse(`${beijingDay}T09:00:00+08:00`), end: Date.parse(`${beijingDay}T23:00:00+08:00`) };
}

/** Return checkpoints through the next sweep and its complete 30-minute merge window. */
export function listHeadTimes(publishedAt, from, through, list) {
  const times = [];
  for (let next = nextCollectAt(publishedAt, from - GRACE_MS - 1, { list }); next != null && next <= through;
    next = nextCollectAt(publishedAt, next, { list })) {
    times.push(next);
  }
  return times;
}
