// Writes that the CLI, the web console and the card handlers all share.
//
// Nothing above the core touches SQL directly: this module is where "create a publish" means the
// same five things everywhere (work row, publish row, queue entry, validation, readable error).

import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { types } from "node:util";
import { open, newId, paths, DEFAULT_LANGUAGE, transitionPublish, emit, MISSED_WHILE_LOGGED_OUT, SHIPINHAO_PUBLIC_RECONFIRM, RESTORED_BY_OPERATOR, TIKTOK_APP_RECONFIRM, PUBLISH_TRANSITIONS } from "./index.mjs";
import { queueCollect, queuePublish } from "./runner.mjs";
import { INTERNATIONAL_SUBMISSION_PLATFORMS, publishSubmissionLedger } from "./publish-flow.mjs";
import {
  RANGE_DAYS, RANGE_MATURE_DAYS, RANK_WINDOW_DAYS, dailyCumulative, play24hWindow, postRatios, postValues, rankPosts, usualRange, withBaselines,
} from "./baseline.mjs";
import { collectWindow, DAILY_MS, isScheduledList, planCollectDetails } from "./collect-plan.mjs";
import { planRules, takenTimes, takenSlots, blockingSlot, groupViolations, nearestAvailable, suggestGroup, violationAt, PUBLISH_EFFECTIVE_AT } from "./schedule-rules.mjs";
import { TIME_SOURCES, timeSourceOf, timeUnset } from "./time-source.mjs";
import { copyBlockers } from "./blockers.mjs";
import { aiGeneratedOfWork, asObject, changedPublishedFields, checkWorkPlan, COPY_LIMITS, PUBLISHED_EDIT_FIELDS, copyFieldLabel, copyPlatformOf, copyViolations, effectiveCopy, nonEmpty, requireString, samePublishedField, textList } from "./plan-rules.mjs";
import { isVersionedDelivery } from "../../relay/src/delivery-v1.mjs";
import { deliveryWorkPlan } from "./maker-handlers.mjs";
import { readCoverDimensions } from "./cover-dimensions.mjs";
import { selectCovers } from "./cover-selection.mjs";
import { XHS_VERIFICATION_TIMEOUT } from "./events.mjs";

export { checkWorkPlan, COPY_LIMITS, copyFor, copyPlatformOf, copyViolations, effectiveCopy, normaliseCopy, unverifiedCopyPlatforms } from "./plan-rules.mjs";

export const PUBLISH_MODES = ["auto", "draft", "notify", "manual"];
export const PUBLISH_VISIBILITIES = ["public", "private", "friends", "private_then_public"];
export const BILIBILI_MANUAL_FOLLOWUP_KINDS = ["declare_ai_generated", "add_to_collection"];
const YOUTUBE_VISIBILITIES = ["public", "friends", "private"];

/** 旧稿可能在平台参数或素材元数据里设置了 YouTube 的可见范围。 */
export function youtubeVisibilityOf({ visibility = "public", overrides_json, work_meta_json, version_meta }) {
  const meta = { ...asObject(work_meta_json), ...asObject(version_meta) };
  const params = { ...asObject(meta.youtube), ...asObject(asObject(overrides_json).youtube) };
  const wanted = params.privacy ?? visibility;
  if (wanted === "unlisted") return "friends";
  return YOUTUBE_VISIBILITIES.includes(wanted) ? wanted : "private";
}

/**
 * 已失效 = 这个账号现在发不出去，不是「快过期了提醒一下」。expired 需要重登，banned 需要换号/申诉；
 * 两种都必须从发布选择里排除，并且把原因带回去，不能静默跳过让用户以为发出去了。
 */
export const UNUSABLE_ACCOUNT_STATES = ["expired", "banned"];

/** Handles are stored with or without a leading @; the person should never see `@@`. */
export const handleLabel = (handle) => (String(handle ?? "").startsWith("@") ? String(handle) : `@${handle}`);

/**
 * 同一个对人展示的平台可以有两个后端：tiktok = TikTok Studio 浏览器自动化，tiktok-api = 官方接口
 * （#143）。内部 id 不同，对人展示一律叫「TikTok」；同一个账号只能挂其中一个。
 */
export const PLATFORM_BACKENDS = { tiktok: ["tiktok", "tiktok-api"], "tiktok-api": ["tiktok", "tiktok-api"] };
export const backendsOf = (platform) => PLATFORM_BACKENDS[platform] ?? [platform];
const BACKEND_LABEL = { tiktok: "浏览器自动化", "tiktok-api": "官方接口" };
export const TIKTOK_API = "tiktok-api";
const MANUAL_RESUME = Number.MAX_SAFE_INTEGER;

/** 对人展示的平台名：两个 TikTok 后端都叫 TikTok，不出现内部 id。 */
export const platformLabelOf = (platform) => (backendsOf(platform).includes("tiktok") ? "TikTok" : platform);

const normHandle = (handle) => String(handle ?? "").replace(/^@/, "").trim().toLowerCase();

export function accountUnusableReason(account) {
  if (account.state === "expired") {
    return `${account.platform} ${account.display_name || handleLabel(account.handle)} 已失效（登录过期）：先到系统页重新登录`;
  }
  if (account.state === "banned") {
    return `${account.platform} ${account.display_name || handleLabel(account.handle)} 已失效（被平台封禁）：换号或申诉解封后再发`;
  }
  return null;
}

const fail = (message, hint) => {
  throw Object.assign(new Error(message), hint ? { hint } : {});
};


/**
 * `groupId` 为空时返回全部在用账号（引入账号组之前的读法）；给了就只看这个组。
 * 已移除（removed_at 非空）的账号不再出现在任何"当前账号"列表里：它不占槽位，
 * 但行还留着，历史发布与快照仍能通过 publish.account_id 追到。
 */
export function listAccounts({ groupId = null, includeRemoved = false } = {}) {
  const conn = open();
  const live = includeRemoved ? "" : " AND removed_at IS NULL";
  return groupId
    ? conn.prepare(`SELECT * FROM account WHERE group_id = ?${live} ORDER BY platform, handle`).all(groupId)
    : conn.prepare(`SELECT * FROM account WHERE 1=1${live} ORDER BY platform, handle`).all();
}

// ------------------------------------------------------------------ account groups
//
// 账号组是第一层导航：进去先选组，之后所有页面只看该组（docs/design/HANDOFF.md §3）。
// 「当前组」是本机状态，放 meta 表，不是每个请求都要带的参数。

const CURRENT_GROUP_KEY = "current_group";

export function listGroups() {
  return open()
    .prepare(
      `SELECT g.id, g.name, g.created_at, COUNT(a.id) AS account_count
         FROM account_group g LEFT JOIN account a ON a.group_id = g.id AND a.removed_at IS NULL
        GROUP BY g.id ORDER BY g.created_at, g.name`,
    )
    .all();
}

/** 按 id 或名字找组；找不到返回 null。 */
export function findGroup(ref) {
  if (typeof ref !== "string" || !ref.trim()) return null;
  return open().prepare("SELECT * FROM account_group WHERE id = ? OR name = ?").get(ref.trim(), ref.trim()) ?? null;
}

export function addGroup({ name }) {
  const n = requireString(name, "组名", { max: 64 });
  const existing = open().prepare("SELECT id FROM account_group WHERE name = ?").get(n);
  if (existing) return { id: existing.id, name: n, existed: true };
  const id = newId("grp");
  open().prepare("INSERT INTO account_group (id, name, created_at) VALUES (?,?,?)").run(id, n, Date.now());
  return { id, name: n, existed: false };
}

/** 改组名：只改显示名，不动 id（排期、发布、账号都按 id 关联）。
 *  重名与新建组同一套规则：名字唯一，撞到自己不算冲突（幂等改名）。 */
export function renameGroup({ id, name }) {
  const target = findGroup(id);
  if (!target) fail(`没有这个账号组：${id}（在系统页的账号组里看有哪些）`, "vk group list");
  const n = requireString(name, "组名", { max: 64 });
  if (n === target.name) return { id: target.id, name: n, changed: false };
  const clash = open().prepare("SELECT id FROM account_group WHERE name = ? AND id != ?").get(n, target.id);
  if (clash) fail(`已经有一个叫「${n}」的账号组了，换个名字`);
  open().prepare("UPDATE account_group SET name = ? WHERE id = ?").run(n, target.id);
  return { id: target.id, name: n, changed: true, previous: target.name };
}

/** 当前组；记录的组已不存在时当作没有当前组，而不是返回一个悬空 id。 */
export function currentGroup() {
  const row = open().prepare("SELECT value FROM meta WHERE key = ?").get(CURRENT_GROUP_KEY);
  if (!row) return null;
  return open().prepare("SELECT * FROM account_group WHERE id = ?").get(row.value) ?? null;
}

export function useGroup(ref) {
  const group = findGroup(ref);
  if (!group) fail(`没有这个账号组：${ref}（先到系统页建一个）`, "vk group add <名字>");
  open()
    .prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(CURRENT_GROUP_KEY, group.id);
  return group;
}

export function getAccount(accountId, { includeRemoved = false } = {}) {
  const sql = includeRemoved ? "SELECT * FROM account WHERE id = ?" : "SELECT * FROM account WHERE id = ? AND removed_at IS NULL";
  return open().prepare(sql).get(accountId) ?? null;
}

export function findAccount(platform, handle = null) {
  const conn = open();
  return handle
    ? conn.prepare("SELECT * FROM account WHERE platform = ? AND handle = ? AND removed_at IS NULL").get(platform, handle)
    : conn.prepare("SELECT * FROM account WHERE platform = ? AND removed_at IS NULL ORDER BY created_at LIMIT 1").get(platform);
}

/** 组里当前占用某个平台槽位的账号；没有就返回 null。箭头指向的就是「被谁占用」。 */
export function occupantOf(groupId, platform) {
  return (
    open()
      .prepare("SELECT id, handle, display_name FROM account WHERE group_id = ? AND platform = ? AND removed_at IS NULL")
      .get(groupId, platform) ?? null
  );
}

/** 账号名是 Hifabu 里给自己看的名字，不影响平台：只要求去掉首尾空格后非空、不超过 40 个字。
 *  不要求和组名不同，也不要求和同组其他平台的账号不同（一个平台在一组里只有一个位置，靠平台区分）。
 *  添加与改名共用这一处，网页不另加限制。 */
export const ACCOUNT_NAME_MAX = 40;
export function accountName(name) {
  if (typeof name !== "string" || !name.trim()) fail("账号名不能为空：填一个你自己认得出的名字（不影响平台）");
  const n = name.trim();
  if ([...n].length > ACCOUNT_NAME_MAX) fail(`账号名太长（最多 ${ACCOUNT_NAME_MAX} 个字）`);
  return n;
}

export function addAccount({ platform, handle, displayName = null, credentialRef = null, groupId = null }) {
  if (displayName !== null) displayName = accountName(displayName);
  const p = requireString(platform, "platform", { max: 32 });
  const h = handle == null ? null : requireString(handle, "handle", { max: 200 });
  if (!groupId) fail("接入账号要先选账号组：先建一个账号组，或在已有的组里接入", "vk group add <名字>");
  const group = open().prepare("SELECT id, name FROM account_group WHERE id = ?").get(groupId);
  if (!group) fail(`没有这个账号组：${groupId}`);

  // 同一个 TikTok 账号不能同时挂两个后端（ACC-tiktok-api-04）：由 core 强制，不靠「平台名不同所以天然不冲突」。
  const family = backendsOf(p);
  if (family.length > 1) {
    const others = open()
      .prepare(`SELECT * FROM account WHERE platform IN (${family.map(() => "?").join(",")}) AND platform != ? AND removed_at IS NULL`)
      .all(...family, p);
    const same = h === null ? null : others.find((a) => normHandle(a.handle) === normHandle(h));
    if (same) {
      fail(`${same.display_name || handleLabel(same.handle)} 已经用「${BACKEND_LABEL[same.platform]}」接入 TikTok（${same.id}）：同一个账号不能同时挂两个后端；要换，先到系统页退出并移除旧账号`, `vk account remove ${same.id}`);
    }
    const slot = others.find((a) => a.group_id === groupId);
    if (slot) {
      fail(`账号组「${group.name}」的 TikTok 已被 ${slot.display_name || handleLabel(slot.handle)} 占用（${slot.id}，${BACKEND_LABEL[slot.platform]}）：一个组每个平台只能有一个；要换号或换后端，先到系统页移除旧账号`, `vk account remove ${slot.id}`);
    }
  }

  const existing = h === null ? null : open().prepare("SELECT * FROM account WHERE platform = ? AND handle = ?").get(p, h);
  if (existing && !existing.removed_at) {
    if (existing.group_id !== groupId) {
      const other = open().prepare("SELECT name FROM account_group WHERE id = ?").get(existing.group_id);
      fail(`账号 ${existing.display_name || h}（${existing.id}）已经在账号组「${other?.name ?? existing.group_id}」里：同一个账号不能同时挂两个组`);
    }
    return { id: existing.id, existed: true };
  }

  const taken = occupantOf(groupId, p);
  if (taken) {
    const who = taken.display_name || taken.handle;
    fail(`账号组「${group.name}」的 ${p} 已被 ${who} 占用（${taken.id}）：一个组每个平台只能有一个；要换号，先到系统页移除旧账号`, `vk account remove ${taken.id}`);
  }

  // 同一个 handle 之前被移除过：复活那一行，保留它的发布历史，不造一个"新账号"把旧数据割裂。
  if (existing?.removed_at) {
    open()
      .prepare(
        "UPDATE account SET group_id = ?, display_name = ?, credential_ref = ?, state = 'ok', removed_at = NULL, last_checked_at = NULL, last_ok_at = NULL WHERE id = ?",
      )
      .run(groupId, displayName, credentialRef, existing.id);
    return { id: existing.id, existed: false, revived: true };
  }

  const id = newId("acc");
  // 未提供平台 handle 时，用内部值占位；实际平台身份由登录后的 recordPlatformUid 判断。
  open()
    .prepare("INSERT INTO account (id, platform, handle, display_name, credential_ref, state, created_at, group_id) VALUES (?,?,?,?,?, 'ok', ?, ?)")
    .run(id, p, h ?? `internal:${id}`, displayName, credentialRef, Date.now(), groupId);
  return { id, existed: false };
}

/** 改账号名：只改 display_name（Hifabu 里的名字）。id、handle / 平台用户 id、登录状态、凭据、
 *  平台稿与发布记录都不碰。撞到自己的名字不算错（幂等）。 */
export function renameAccount(accountId, name) {
  const n = accountName(name);
  const account = open().prepare("SELECT * FROM account WHERE id = ?").get(accountId);
  if (!account) fail(`没有这个账号：${accountId}`, "vk account list");
  if (account.removed_at) fail(`账号 ${account.display_name || platformName(account.platform)}（${accountId}）已经移除，不能改名`);
  const previous = account.display_name || account.handle;
  if (account.display_name === n) return { accountId, name: n, changed: false, previous };
  open().prepare("UPDATE account SET display_name = ? WHERE id = ?").run(n, accountId);
  return { accountId, name: n, changed: true, previous, platform: account.platform };
}

/**
 * 移除账号：不删行。把 removed_at 写上后它不再占组里的平台槽位（唯一索引只看在用账号），
 * 但 publish/snapshot 仍然能通过 account_id 找到它——换号不该把历史一起烧掉。
 * 队列里还没跑完的发布会拒绝移除：否则移除之后它仍在后台发出去，人以为已经停了。
 */
export function removeAccount(accountId) {
  const conn = open();
  return inTransaction(() => {
    const account = conn.prepare("SELECT * FROM account WHERE id = ?").get(accountId);
    if (!account) fail(`没有这个账号：${accountId}`);
    if (account.removed_at != null) fail(`账号 ${account.display_name || account.handle}（${accountId}）已经移除，不用再移一次`);

    const pending = conn
      .prepare("SELECT COUNT(*) n FROM publish WHERE account_id = ? AND state IN ('queued','auto_running','draft_running')")
      .get(accountId).n;
    if (pending) {
      fail(`这个账号还有 ${pending} 条发布在队列里或正在跑：等它们结束，或先取消对应排期，再移除账号`);
    }

    const group = account.group_id ? conn.prepare("SELECT name FROM account_group WHERE id = ?").get(account.group_id) : null;
    conn.prepare("UPDATE account SET removed_at = ? WHERE id = ?").run(Date.now(), accountId);
    const holds = getEgressHolds();
    if (holds?.[accountId]) {
      delete holds[accountId];
      setEgressHolds(holds);
    }
    const waits = getEgressWaits();
    if (waits[accountId] != null) {
      delete waits[accountId];
      setEgressWaits(waits);
    }
    const canceledCount = cancelRemovedAccountDrafts(conn, accountId);
    const historyKept = conn.prepare("SELECT COUNT(*) n FROM publish WHERE account_id = ?").get(accountId).n;
    return {
      accountId,
      removed: true,
      platform: account.platform,
      handle: account.handle,
      group: group ? { id: account.group_id, name: group.name } : null,
      historyKept,
      canceledCount,
    };
  }, { immediate: true });
}

const ACCOUNT_REMOVED_REASON = "账号已移除";

function cancelRemovedAccountDrafts(conn, accountId = null) {
  const drafts = conn.prepare(
    `SELECT p.id FROM publish p JOIN account a ON a.id = p.account_id
      WHERE a.removed_at IS NOT NULL AND (? IS NULL OR p.account_id = ?)
        AND p.state IN ('pending_confirm','skipped','blocked','failed','expired','notify_pending','draft_pending')`,
  ).all(accountId, accountId);
  for (const { id } of drafts) {
    transitionPublish(id, "canceled", { reason: ACCOUNT_REMOVED_REASON });
    cancelQueuedPublishRuns(conn, id);
  }
  return drafts.length;
}

export function migrateRemovedAccountDrafts() {
  const conn = open();
  const key = "migration.removed_account_drafts";
  if (conn.prepare("SELECT 1 FROM meta WHERE key = ?").get(key)) return;
  inTransaction(() => {
    const migration = conn.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, '1')").run(key);
    if (migration.changes) cancelRemovedAccountDrafts(conn);
  }, { immediate: true });
}

export function setAccountMode(accountId, mode) {
  if (!["auto", "manual"].includes(mode)) fail("模式只能是 auto 或 manual");
  const account = getAccount(accountId);
  if (!account) fail(`没有这个账号：${accountId}`);
  if (mode === "auto" && backendsOf(account.platform).includes(TIKTOK_API)) {
    // #143 的「恢复自动发布」同一次写操作解除人工暂停。
    open().prepare(
      `UPDATE account SET is_manual=0,
       pause_reason=CASE WHEN paused_until=? THEN NULL ELSE pause_reason END,
       paused_until=CASE WHEN paused_until=? THEN NULL ELSE paused_until END WHERE id=?`,
    ).run(MANUAL_RESUME, MANUAL_RESUME, accountId);
  } else {
    open().prepare("UPDATE account SET is_manual = ? WHERE id = ?").run(mode === "manual" ? 1 : 0, accountId);
  }
  return { id: accountId, mode };
}

/**
 * 授权完成后记录凭据引用与平台昵称。只有账号没有名字时，才用昵称初始化 display_name。
 * 头像不进表：留在凭证文件的 profile 里，由 accountProfile 读出来给界面显示。
 */
export function applyAccountConnection({ accountId, credentialRef, displayName: platformName = null, expiresAt = null }) {
  const now = Date.now();
  const nickname = typeof platformName === "string" && platformName.trim() ? platformName : null;
  const account = withReloginScheduling(accountId, "ok", now, () => open()
    .prepare(
      `UPDATE account SET credential_ref = ?, platform_name = COALESCE(?, platform_name),
              display_name = CASE WHEN NULLIF(TRIM(display_name), '') IS NULL THEN COALESCE(?, display_name) ELSE display_name END,
              state = 'ok', expires_at = COALESCE(?, expires_at), last_ok_at = ?, last_checked_at = ?
        WHERE id = ? AND removed_at IS NULL RETURNING display_name`,
    )
    .get(requireString(credentialRef, "credentialRef", { max: 512 }), nickname, nickname, expiresAt, now, now, accountId));
  if (!account) fail(`没有这个账号：${accountId}`);
  return { accountId, state: "ok", displayName: account.display_name };
}

/** 账号的头像与昵称（来自 user.info.basic）。只读凭证文件里的 profile 字段，绝不把 token 带出去。 */
export function accountProfile(account) {
  if (account?.platform !== TIKTOK_API || !account.credential_ref) return null;
  const ref = normalize(String(account.credential_ref));
  if (isAbsolute(ref) || ref.split(sep).includes("..")) return null;
  const file = join(paths().credentials, ref);
  if (!existsSync(file)) return null;
  try {
    const profile = JSON.parse(readFileSync(file, "utf8")).profile ?? null;
    return profile ? { avatarUrl: profile.avatar_url ?? null, displayName: profile.display_name ?? null } : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ 平台侧用户标识（#220）
//
// 登录成功后读出平台那边的用户 id（小红书 = 创作者账号 id），存在 meta 表（不改表结构）。
// 同一个平台号接在两个账号上，等于第二个账号「直接登进了第一个号」：不标正常，就地写清楚。

const UID_KEY = (accountId) => `acct_uid:${accountId}`;
const CONFLICT_KEY = (accountId) => `acct_uid_conflict:${accountId}`;

export function getPlatformUid(accountId) {
  return open().prepare("SELECT value FROM meta WHERE key = ?").get(UID_KEY(accountId))?.value ?? null;
}

/** 这个账号当前的串号提示（人话）；没有冲突返回 null。 */
export function getIdentityConflict(accountId) {
  const row = open().prepare("SELECT value FROM meta WHERE key = ?").get(CONFLICT_KEY(accountId));
  if (!row) return null;
  try {
    return JSON.parse(row.value);
  } catch {
    return null;
  }
}

export function clearPlatformIdentity(accountId) {
  open().prepare("DELETE FROM meta WHERE key IN (?, ?)").run(UID_KEY(accountId), CONFLICT_KEY(accountId));
}

/**
 * 记下登录后读到的平台标识。同平台（含 TikTok 两个后端）已有别的在用账号用着同一个标识 → 冲突：
 * 账号状态压成 expired（发布会被拦），并写下人话；否则存下标识、清掉旧冲突。
 * 返回 { ok: true } 或 { ok: false, message, other }。
 */
export function recordPlatformUid(accountId, uid) {
  const account = getAccount(accountId);
  if (!account) fail(`没有这个账号：${accountId}`);
  const id = requireString(String(uid ?? ""), "平台用户标识", { max: 200 });
  const conn = open();
  const family = backendsOf(account.platform);
  const rows = conn
    .prepare(`SELECT key, value FROM meta WHERE key LIKE 'acct_uid:%' AND value = ?`)
    .all(id)
    .map((r) => r.key.slice("acct_uid:".length))
    .filter((other) => other !== accountId);
  for (const otherId of rows) {
    const other = getAccount(otherId);
    if (!other || !family.includes(other.platform)) continue;
    const group = other.group_id ? conn.prepare("SELECT name FROM account_group WHERE id = ?").get(other.group_id) : null;
    const otherName = other.display_name || other.handle;
    const label = account.platform === "xiaohongshu" ? "小红书号" : `${platformLabelOf(account.platform)} 号`;
    const message = `这个${label}已经接在「${group?.name ?? "未分组"}」的 ${otherName} 上；要接另一个号，先点「退出登录」，再扫码或短信登录另一个号`;
    conn
      .prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(CONFLICT_KEY(accountId), JSON.stringify({ message, otherAccountId: otherId, otherName, group: group?.name ?? null }));
    conn.prepare("DELETE FROM meta WHERE key = ?").run(UID_KEY(accountId));
    conn.prepare("UPDATE account SET state = 'expired' WHERE id = ?").run(accountId);
    return { ok: false, message, other: { accountId: otherId, name: otherName, group: group?.name ?? null } };
  }
  conn
    .prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(UID_KEY(accountId), id);
  conn.prepare("DELETE FROM meta WHERE key = ?").run(CONFLICT_KEY(accountId));
  return { ok: true, uid: id };
}

/** 退出登录后的账号状态：没连上（expired = 要重新登录），并清掉标识与冲突。 */
export function markAccountLoggedOut(accountId) {
  const account = getAccount(accountId);
  if (!account) fail(`没有这个账号：${accountId}`);
  clearPlatformIdentity(accountId);
  open().prepare("UPDATE account SET state = 'expired', last_ok_at = NULL, last_checked_at = NULL WHERE id = ?").run(accountId);
  return { accountId, state: "expired" };
}

/** 暂停账号的自动任务。有限期的暂停独立于用户选择的手动模式。 */
export function pauseAccount(accountId, { until, reason, source, banned = false } = {}) {
  if (until === undefined) {
    // 兼容旧的仅切换发布模式的调用方式。
    open().prepare(`UPDATE account SET is_manual = 1${banned ? ", state = 'banned'" : ""} WHERE id = ?`).run(accountId);
    return;
  }
  const deadline = until === Infinity ? MANUAL_RESUME : until;
  if (!Number.isSafeInteger(deadline) || deadline <= 0) fail("账号暂停需要有效的截止时间");
  const message = requireString(reason, "暂停原因", { max: 500 });
  const saved = open().prepare(
    `UPDATE account SET paused_until=?, pause_reason=?,
       is_manual=CASE WHEN ? AND platform IN ('tiktok','tiktok-api') THEN 1 ELSE is_manual END,
       state=CASE WHEN ? THEN 'banned' ELSE state END
     WHERE id=? AND (paused_until IS NULL OR paused_until <= ?)`,
  ).run(deadline, message, Number(until === Infinity), Number(banned), accountId, deadline);
  return saved.changes ? { accountId, until: deadline, reason: message, source } : null;
}

/** 适配器保留平台的原始码，core 统一决定暂停时长。 */
export function pauseForPlatformError(accountId, platform, error, source, at = Date.now()) {
  const code = String(error?.pause?.code ?? error?.platformCode ?? "");
  if (platform === "youtube" && code === "quotaExceeded") return null;
  const httpStatus = error?.httpStatus ?? error?.status;
  const isRisk = error?.pause || code.endsWith("_risk_control") || code.startsWith("spam_risk_")
    || (platform === "bilibili" && ["-412", "-352"].includes(code))
    || [412, 429].includes(httpStatus);
  if (!isRisk) return null;
  const manual = backendsOf(platform).includes(TIKTOK_API);
  const until = error.pause?.until ?? (manual ? Infinity : at + 3 * 24 * 60 * 60_000);
  const reason = String(error.message || error.detail || "平台要求停止自动操作").slice(0, 500);
  const paused = pauseAccount(accountId, { until, reason, source, banned: Boolean(error.pause?.banned) });
  return {
    ...(paused ?? { accountId, until: getAccount(accountId, { includeRemoved: true })?.paused_until, reason, source }),
    code: code || String(httpStatus ?? "risk_control"),
  };
}

/** 旧版抖音把暂停放在凭证目录，并复用了 is_manual。迁完后凭证文件仍留给旧版本和发布点击记账。 */
export function migrateDouyinPauses() {
  const conn = open();
  const key = "migration.douyin_account_pauses";
  if (conn.prepare("SELECT 1 FROM meta WHERE key=?").get(key)) return;
  let accounts;
  try {
    const data = JSON.parse(readFileSync(join(paths().credentials, "douyin", "_state.json"), "utf8"));
    if (!data?.accounts || typeof data.accounts !== "object" || Array.isArray(data.accounts)) {
      throw new Error("账号记账格式无效");
    }
    accounts = data.accounts;
  } catch (err) {
    if (err.code !== "ENOENT") {
      emit({
        type: "component.failed",
        severity: "warn",
        payload: { error_code: "douyin_pause_migration_failed", message: "旧版抖音暂停记账读取失败，请检查发布机上的抖音记账文件" },
        dedupeKey: "migration:douyin_pauses:unreadable",
      });
    }
    return;
  }
  const now = Date.now();
  inTransaction(() => {
    if (conn.prepare("SELECT 1 FROM meta WHERE key=?").get(key)) return;
    const event = conn.prepare(
      `SELECT json_extract(payload_json, '$.message') AS message FROM event
       WHERE type='publish.needs_human' AND json_extract(payload_json, '$.accountId')=?
         AND json_extract(payload_json, '$.platform')='douyin'
         AND json_extract(payload_json, '$.platform_error')='douyin_risk_control'
         AND json_extract(payload_json, '$.accountPaused')=1
         AND json_extract(payload_json, '$.pausedUntil')=?
       ORDER BY created_at DESC LIMIT 1`,
    );
    const lastMode = conn.prepare(
      `SELECT json_extract(args_json, '$.mode') AS mode FROM command_audit
       WHERE name='account.mode' AND result='ok' AND json_extract(args_json, '$.accountId')=?
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    );
    const restoreMode = conn.prepare("UPDATE account SET is_manual=0 WHERE id=?");
    for (const [accountId, entry] of Object.entries(accounts)) {
      const until = entry?.paused_until;
      if (!Number.isSafeInteger(until) || until <= 0) continue;
      const account = getAccount(accountId, { includeRemoved: true });
      if (account?.platform !== "douyin") continue;
      const history = event.get(accountId, until);
      if (until > now) {
        pauseAccount(accountId, { until, reason: history?.message || "抖音风控暂停，等待次日本机零点恢复", source: "migration" });
      }
      if (history && lastMode.get(accountId)?.mode !== "manual") restoreMode.run(accountId);
    }
    conn.prepare("INSERT INTO meta (key, value) VALUES (?, '1') ON CONFLICT(key) DO NOTHING").run(key);
  });
}

const LOCAL_COLLECT_DAYS = new Set(["tiktok", "tiktok-api", "youtube"]);
const BEIJING_OFFSET = 8 * 60 * 60_000;

export function collectBudgetDay(platform, at) {
  const date = new Date(at);
  const offset = LOCAL_COLLECT_DAYS.has(platform) ? -date.getTimezoneOffset() * 60_000 : BEIJING_OFFSET;
  return new Date(at + offset).toISOString().slice(0, 10);
}

/** 额度已满的任务排在第二天 09:00，按账号平台的采集日历计算。 */
export function nextCollectBudgetWindow(platform, at) {
  const date = new Date(at);
  if (LOCAL_COLLECT_DAYS.has(platform)) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, 9).getTime();
  }
  const beijing = new Date(at + BEIJING_OFFSET);
  return Date.UTC(beijing.getUTCFullYear(), beijing.getUTCMonth(), beijing.getUTCDate() + 1, 9) - BEIJING_OFFSET;
}

export function getCollectBudget(accountId, day) {
  return open().prepare("SELECT sessions, pages FROM collect_budget WHERE account_id=? AND day=?")
    .get(accountId, day) ?? { sessions: 0, pages: 0 };
}

/** 与领取事务一起提交。重试或租约过期不会退回这次会话。 */
export function recordCollectSession(accountId, day) {
  open().prepare(
    `INSERT INTO collect_budget (account_id, day, sessions, pages) VALUES (?, ?, 1, 0)
     ON CONFLICT(account_id, day) DO UPDATE SET sessions=sessions+1`,
  ).run(accountId, day);
}

/** 发请求前记账，失败的请求和中断都占用额度。 */
export function reserveCollectPage(accountId, day, limit) {
  return open().prepare(
    `INSERT INTO collect_budget (account_id, day, sessions, pages) VALUES (?, ?, 0, 1)
     ON CONFLICT(account_id, day) DO UPDATE SET pages=pages+1 WHERE pages < ?`,
  ).run(accountId, day, limit).changes === 1;
}

const listSessionKey = (accountId) => `collect.list_session:${accountId}`;

/** 额度账本的当天读数，含限一次平台的列表会话数。 */
export function collectUsage(accountId, day) {
  const list = readMeta(listSessionKey(accountId));
  return { ...getCollectBudget(accountId, day), listSessions: list?.day === day ? list.count : 0 };
}

/** 打开作品列表前记下这次会话和首页；失败、重启都不退。 */
export function reserveListSession(accountId, day, pageLimit, sessionLimit) {
  return inTransaction(() => {
    const { listSessions } = collectUsage(accountId, day);
    if (listSessions >= sessionLimit || !reserveCollectPage(accountId, day, pageLimit)) return false;
    putMeta(listSessionKey(accountId), { day, count: listSessions + 1 });
    return true;
  }, { immediate: true });
}

/** 请求没有发出就让出时退回刚记的这一页；首页连同列表会话一起退。 */
export function releaseListPage(accountId, day, releaseSession) {
  inTransaction(() => {
    open().prepare("UPDATE collect_budget SET pages=pages-1 WHERE account_id=? AND day=? AND pages>0").run(accountId, day);
    const list = releaseSession && readMeta(listSessionKey(accountId));
    if (list?.day === day && list.count > 0) putMeta(listSessionKey(accountId), { day, count: list.count - 1 });
  }, { immediate: true });
}

/** 让出且什么都没访问的任务，退回领取时记的总会话。 */
export function refundCollectSession(accountId, day) {
  open().prepare("UPDATE collect_budget SET sessions=sessions-1 WHERE account_id=? AND day=? AND sessions>0").run(accountId, day);
}

/** Charge a detail against both limits before the page triggers its request. */
export function reserveCollectDetail(accountId, day, pageLimit, detailLimit) {
  const key = `collect.detail_budget:${accountId}`;
  return inTransaction(() => {
    const previous = readMeta(key);
    const details = previous?.day === day ? previous.details : 0;
    if (details >= detailLimit || !reserveCollectPage(accountId, day, pageLimit)) return false;
    putMeta(key, { day, details: details + 1 });
    return true;
  }, { immediate: true });
}

const followerRequestKey = (accountId) => `collect.followers_requested:${accountId}`;

export const followerRequestDay = (accountId) => readMeta(followerRequestKey(accountId));

export function recordFollowerRequest(accountId, day) {
  putMeta(followerRequestKey(accountId), day);
}

export function setAccountState(accountId, state) {
  const allowed = ["ok", "expiring", "expired", "banned", "manual"];
  if (!allowed.includes(state)) fail(`账号状态只能是 ${allowed.join(" / ")}`);
  recordAccountHealth(accountId, { state });
  return { id: accountId, state };
}

export function recordAccountCredentialRef(accountId, credentialRef) {
  open().prepare("UPDATE account SET credential_ref = ? WHERE id = ?").run(credentialRef, accountId);
}

export function recordAccountHealth(accountId, patch, now = Date.now()) {
  const sets = Object.keys(patch).map((key) => `${key} = ?`).join(", ");
  return withReloginScheduling(accountId, patch.state, now, () =>
    open().prepare(`UPDATE account SET ${sets} WHERE id = ?`).run(...Object.values(patch), accountId));
}

function withReloginScheduling(accountId, nextState, now, save) {
  if (!["ok", "expiring"].includes(nextState)) return save();
  return inTransaction(() => {
    const account = getAccount(accountId);
    const result = save();
    if (account?.state === "expired") rescheduleAfterRelogin(account, now);
    return result;
  });
}

// ------------------------------------------------------------------ work / publish

/**
 * publish.create 的快捷方式：1 作品 + 1 成片 + 1 语言版本。
 * 每次都新建（不按来源去重）——重复入库是 `work.add` 的语义，不改 publish.create 对外的行为。
 */
export function createWork({ title, assetPath, meta = null }) {
  const t = requireString(title, "标题", { max: 200 });
  const a = requireString(assetPath, "素材路径", { max: 4096 });
  const id = newId("work");
  const now = Date.now();
  const conn = open();
  conn.exec("BEGIN");
  try {
    conn
      .prepare("INSERT INTO work (id, title, asset_path, meta_json, created_at) VALUES (?,?,?,?,?)")
      .run(id, t, a, meta ? JSON.stringify(meta) : null, now);
    const cutId = newId("cut");
    conn.prepare("INSERT INTO cut (id, work_id, title, position, created_at) VALUES (?,?,?,0,?)").run(cutId, id, t, now);
    conn
      .prepare("INSERT INTO cut_version (id, cut_id, language, asset_path, meta_json, created_at) VALUES (?,?,?,?,?,?)")
      .run(newId("ver"), cutId, DEFAULT_LANGUAGE, a, meta ? JSON.stringify(meta) : null, now);
    conn.exec("COMMIT");
  } catch (err) {
    conn.exec("ROLLBACK");
    throw err;
  }
  return { id, title: t, assetPath: a };
}

export function getWork(workId) {
  return open().prepare("SELECT * FROM work WHERE id = ?").get(workId) ?? null;
}

export function setWorkAiGenerated(workId, ai_generated) {
  const result = open().prepare("UPDATE work SET meta_json = json_set(COALESCE(meta_json, '{}'), '$.ai_generated', json(?)) WHERE id = ?")
    .run(JSON.stringify(ai_generated), workId);
  if (!result.changes) fail(`没有这个作品：${workId}（到作品页看有哪些）`, "vk work list");
  return { workId, ai_generated };
}

const editedList = (json) => {
  try {
    const list = JSON.parse(json ?? "[]");
    return Array.isArray(list) ? list.filter((f) => ["title", "body", "tags"].includes(f)) : [];
  } catch {
    return [];
  }
};

const relayVersionCopyKey = (versionId) => `relay.version_copy.${versionId}`;
const makerCopyAtPublish = Symbol("makerCopyAtPublish");

function relayMakerCopy(latest, platform) {
  const platformCopy = latest.versionMeta?.copy?.[copyPlatformOf(platform)];
  return effectiveCopy({ ...latest, overrides: { copy: platformCopy } });
}

/** 再次入库时：人改过的通用字段取库里现有的值（现有没有就保持没有），其余取这次入库的。 */
function keepEditedCopy(meta, have, replace = false) {
  const edited = editedList(have.edited_fields);
  if (!edited.length || (!meta?.copy && !replace)) return meta;
  const current = asObject(have.meta_json)?.copy?.default ?? {};
  const def = { ...meta?.copy?.default };
  for (const f of edited) {
    if (f in current) def[f] = current[f];
    else delete def[f];
  }
  return { ...meta, copy: { ...meta?.copy, default: def } };
}

/**
 * 更新制作机提供的文案并保留人工编辑及排期。变更去向时，撤下不再投递的待确认稿，
 * 清单明确排除的失败稿和被挡稿取消并保留记录。冻结已确认和已发布稿。
 * 返回更新和撤下的稿，供投递回报使用。
 */
function refreshRelayDrafts(conn, cutId, versionId, { copy, latest, now, draftTargets, explicitPlatforms, delivery, publishedTargets }) {
  const rows = conn.prepare(
    `SELECT p.id, p.overrides_json, p.state, p.work_id, p.version_id, p.account_id, a.platform, a.display_name, a.removed_at
       FROM publish p JOIN account a ON a.id = p.account_id
      WHERE p.cut_id = ? AND p.version_id = ? AND p.state <> 'canceled'`,
  ).all(cutId, versionId);
  const removed = [];
  const changed = [];
  const publishedChanged = [];
  for (const row of rows) {
    if (PUBLISHED_STATES.has(row.state)) {
      if (delivery) {
        const fields = refreshPublishedEdit(conn, row, latest, delivery.id, now, row.removed_at == null && publishedTargets.has(row.account_id));
        if (fields.length) publishedChanged.push({ cutId, publishId: row.id, fields });
      }
      continue;
    }
    if (row.removed_at != null) continue;
    const removeProblem = draftTargets && explicitPlatforms
      && (row.state === "failed" || row.state === "blocked")
      && !explicitPlatforms.includes(copyPlatformOf(row.platform));
    if (draftTargets && !CONFIRMABLE_STATES.includes(row.state)) {
      // Shared defaults and media will change. Keep what this draft was confirmed with.
      if (!asObject(row.overrides_json).relayPublishedV1) {
        const frozen = frozenDeliveryOverrides(conn, row, row.overrides_json, undefined, { recordAi: false });
        conn.prepare("UPDATE publish SET overrides_json = ? WHERE id = ?").run(frozen, row.id);
      }
      if (!removeProblem) continue;
    }
    if (removeProblem || (draftTargets && !draftTargets.has(row.account_id))) {
      transitionPublish(row.id, "canceled", { reason: "delivery_targets_changed" });
      if (removeProblem) cancelQueuedPublishRuns(conn, row.id);
      else conn.prepare("DELETE FROM publish WHERE id = ?").run(row.id);
      removed.push({ publishId: row.id, platform: row.platform, account: row.display_name ?? row.platform });
      continue;
    }
    const overrides = asObject(row.overrides_json);
    const own = copy?.[copyPlatformOf(row.platform)];
    if (own && Object.keys(own).length) overrides.copy = own;
    else delete overrides.copy;
    const json = Object.keys(overrides).length ? JSON.stringify(overrides) : null;
    if (json !== row.overrides_json) {
      conn.prepare("UPDATE publish SET overrides_json = ?, updated_at = ? WHERE id = ?").run(json, now, row.id);
      changed.push(row.id);
    }
  }
  return { removed, changed, publishedChanged };
}

/**
 * 入库一个作品（`hifabu work add`）：作品 → 成片 → 语言版本。
 *
 * 「同一来源、同一标题」是同一个作品：重复入库只更新（成片按标题认、版本按语言认，素材路径换成新的），
 * 不新建，也不删掉这次没提到的成片/版本——入库是追加与更新，不是整体替换，
 * 已经挂在成片下的平台稿因此不会被悄悄丢掉。
 *
 * cuts: [{ title, copy?, versions: [{ language, asset, meta?, copy? }] }]。校验在写任何行之前做完。
 * copy 是 Claude 入库时写好的各平台文案（见 normaliseCopy）；成片级打底、版本级覆盖，
 * 整理后存进每个语言版本的 meta_json.copy。
 */
export function upsertWork({ title, source = null, cuts, meta = null, ai_generated }, {
  relay = false, deliveryKey, relayScope = "", relayTargetIds, applyRelayDrafts, relayDelivery,
} = {}) {
  const deliveryV1 = deliveryKey != null;
  const { t, plan, sourceKey } = checkWorkPlan({ title, source, cuts, ai_generated }, { deliveryV1, allowCopyOverlimit: relay });

  const conn = open();
  const now = Date.now();
  const stats = { cuts: { created: 0, updated: 0 }, versions: { created: 0, updated: 0 } };
  const cutIds = [];
  const refreshed = [];
  const publishedChanged = [];
  conn.exec(relay ? "BEGIN IMMEDIATE" : "BEGIN");
  try {
    let work = deliveryV1
      ? conn.prepare("SELECT work_id AS id FROM relay_work_key WHERE scope = ? AND work_key = ?").get(relayScope, deliveryKey)
      : conn.prepare("SELECT id FROM work WHERE source = ? AND title = ?").get(sourceKey, t);
    if (relay && !deliveryV1 && !work) {
      const matches = conn.prepare("SELECT id FROM work WHERE source = ? LIMIT 2").all(sourceKey);
      if (matches.length > 1) fail(`同一来源有多个作品，无法确定要更新哪一个：请用已有作品的标题重新交付「${t}」`);
      work = matches[0];
    }
    const existed = Boolean(work);
    const primary = plan[0].versions[0];
    if (!work) {
      const id = newId("work");
      conn
        .prepare("INSERT INTO work (id, title, asset_path, meta_json, created_at, source) VALUES (?,?,?,?,?,?)")
        .run(id, t, primary.asset, meta ? JSON.stringify(meta) : null, now, deliveryV1 ? null : sourceKey);
      if (deliveryV1) conn.prepare("INSERT INTO relay_work_key (scope, work_key, work_id) VALUES (?,?,?)").run(relayScope, deliveryKey, id);
      work = { id };
    }
    // 交付通常只有一支成片。改了片名也沿用原成片和平台稿，多成片清单继续按片名匹配。
    const priorCuts = relay && existed && plan.length === 1
      ? conn.prepare("SELECT id FROM cut WHERE work_id = ? LIMIT 2").all(work.id)
      : [];
    let position = (conn.prepare("SELECT COALESCE(MAX(position), -1) m FROM cut WHERE work_id = ?").get(work.id).m ?? -1) + 1;
    const submitted = [];
    for (const c of plan) {
      const matchingCut = conn.prepare("SELECT id FROM cut WHERE work_id = ? AND title = ?").get(work.id, c.title);
      const explicit = c.versions[0].meta?.deliveryPlatforms;
      let cut = matchingCut ?? (!explicit && priorCuts.length === 1 ? priorCuts[0] : undefined);
      const isExistingCut = Boolean(cut);
      const removed = [];
      let targeted = Boolean(explicit);
      if (cut) stats.cuts.updated++;
      else {
        cut = { id: newId("cut") };
        conn.prepare("INSERT INTO cut (id, work_id, title, position, created_at) VALUES (?,?,?,?,?)").run(cut.id, work.id, c.title, position++, now);
        stats.cuts.created++;
      }
      cutIds.push(cut.id);
      const targetVersion = c.versions.find(({ language }) => language === "zh") ?? c.versions[0];
      let publishedTargets;
      for (const v of c.versions) {
        const fields = "SELECT id, meta_json, edited_fields FROM cut_version WHERE cut_id = ?";
        const have = deliveryV1
          ? conn.prepare(fields).get(cut.id) // v1 has one video per cut, including when its language is corrected.
          : conn.prepare(fields + " AND language = ?").get(cut.id, v.language);
        // 人改过的通用文案字段不被再次入库覆盖（ACC-v3-edit-07）。
        const versionMeta = have ? keepEditedCopy(v.meta, have, relay) : v.meta;
        const versionId = have?.id ?? newId("ver");
        const latest = { versionMeta: v.meta, cutTitle: c.title, workTitle: t };
        const metaJson = versionMeta ? JSON.stringify(versionMeta) : null;
        if (have) {
          const wasTargeted = deliveryV1 && Array.isArray(asObject(have.meta_json).deliveryPlatforms);
          targeted ||= wasTargeted;
          if (relay) {
            if (relayDelivery) publishedTargets ??= relayTargetIds(targetVersion, explicit);
            const draftChanges = refreshRelayDrafts(conn, cut.id, have.id, {
              copy: versionMeta?.copy, now, explicitPlatforms: explicit,
              draftTargets: targeted ? publishedTargets ?? relayTargetIds?.(v, explicit) : null,
              delivery: relayDelivery, publishedTargets,
              latest,
            });
            removed.push(...draftChanges.removed);
            refreshed.push(...draftChanges.changed);
            publishedChanged.push(...draftChanges.publishedChanged);
          }
          conn.prepare("UPDATE cut_version SET language = ?, asset_path = ?, meta_json = ? WHERE id = ?")
            .run(v.language, v.asset, metaJson ?? (relay ? null : have.meta_json), have.id);
          stats.versions.updated++;
        } else {
          conn
            .prepare("INSERT INTO cut_version (id, cut_id, language, asset_path, meta_json, created_at) VALUES (?,?,?,?,?,?)")
            .run(versionId, cut.id, v.language, v.asset, metaJson, now);
          stats.versions.created++;
        }
        // Freeze confirmed drafts before replacing the source values for this language version.
        if (deliveryV1) {
          const { copy, title, body, description, tags } = v.meta ?? {};
          putMeta(relayVersionCopyKey(versionId), { ...latest, versionMeta: { copy, title, body, description, tags } });
        }
      }
      if (isExistingCut) conn.prepare("UPDATE cut SET title = ?, rev = rev + 1 WHERE id = ?").run(c.title, cut.id);
      submitted.push({ id: cut.id, platforms: explicit, targeted, removed });
    }
    if (existed) {
      conn.prepare("UPDATE work SET title = ?, meta_json = COALESCE(?, meta_json) WHERE id = ?").run(t, meta ? JSON.stringify(meta) : null, work.id);
    }
    if (ai_generated !== undefined) setWorkAiGenerated(work.id, ai_generated);
    // work.asset_path 跟着第一支成片的第一个版本走：适配器至今仍直接读这一列。
    const first = conn
      .prepare(
        `SELECT v.asset_path FROM cut c JOIN cut_version v ON v.cut_id = c.id
          WHERE c.work_id = ? ORDER BY c.position, v.rowid LIMIT 1`,
      )
      .get(work.id);
    if (first) conn.prepare("UPDATE work SET asset_path = ? WHERE id = ?").run(first.asset_path, work.id);
    const changes = { cutIds, refreshed, ...(publishedChanged.length ? { publishedChanged } : {}) };
    applyRelayDrafts?.(work.id, submitted, changes);
    conn.exec("COMMIT");
    return { id: work.id, existed, updated: existed, ...stats, ...changes };
  } catch (err) {
    conn.exec("ROLLBACK");
    throw err;
  }
}

/** 一支成片的默认语言版本：最早建的那个。publish.create 的快捷方式靠它挂版本。 */
function defaultCutOf(workId) {
  const conn = open();
  const cut = conn.prepare("SELECT id FROM cut WHERE work_id = ? ORDER BY position, created_at LIMIT 1").get(workId);
  if (!cut) return null;
  const version = conn.prepare("SELECT id FROM cut_version WHERE cut_id = ? ORDER BY rowid LIMIT 1").get(cut.id);
  return { cutId: cut.id, versionId: version?.id ?? null };
}

/**
 * 作品状态由平台稿推出，只取最要紧的一个（ACC-v2-work-01）：
 * 出了问题 > 等确认 > 已确认等时间 > 都发完了。
 * 已取消的不参与；没有平台稿（或全取消）不假装「都发完了」。
 */
export const PUBLISH_STATE_GROUP = {
  failed: "problem",
  blocked: "problem",
  expired: "problem",
  notify_pending: "awaiting_confirm",
  draft_pending: "awaiting_confirm",
  pending_confirm: "awaiting_confirm",
  // 「这支先不发」：不催人（不算等确认），但也不是取消——以后还能在作品里再确认。
  skipped: "skipped",
  queued: "scheduled",
  auto_running: "scheduled",
  draft_running: "scheduled",
  published: "done",
  published_limited: "done",
  // 不是真实状态：statusState() 把「已发出但被平台锁成私享」映射到这里，作品不能算「都发完了」。
  forced_private: "problem",
  covered: "covered",
};
export const DROPPABLE_PUBLISH_STATES = new Set(["failed", "blocked", "expired"]);
export const isDirectPublishPlatform = (platform) => ["douyin", "shipinhao"].includes(platform);
export const legacyDirectPublishDraft = (row) => isDirectPublishPlatform(row.platform) && row.state === "draft_pending";
export const publishReviewDestination = (platform, fallback) => ({
  douyin: "抖音「内容管理 → 作品」",
  shipinhao: "视频号助手「内容管理 → 视频」",
})[platform] ?? fallback;
export const resultUnconfirmed = (row) => row.state === "notify_pending" && row.error_code === "result_unconfirmed";

function hasPublishedRecord(conn, row) {
  if (row.external_id != null || row.external_url != null || row.published_at != null) return true;
  return Boolean(conn.prepare("SELECT 1 FROM post WHERE publish_id = ?").get(row.id) ||
    conn.prepare(`SELECT 1 FROM event WHERE publish_id = ?
      AND (type = 'publish.published' OR
        (type = 'publish.state_changed' AND json_extract(payload_json, '$.to') IN ('published', 'published_limited')))
      LIMIT 1`).get(row.id));
}

const restoredReviewMessage = (platform) => `上次可能已经发出去了，先到${platformName(platform)}里看一眼再确认`;

const droppedAtSql = `SELECT CASE WHEN json_extract(e.payload_json, '$.reason') = '你选了不发了' THEN e.created_at END
  FROM event e
  WHERE e.publish_id = p.id AND e.type = 'publish.state_changed'
    AND json_extract(e.payload_json, '$.to') = 'canceled'
  ORDER BY e.rowid DESC LIMIT 1`;

// 跳过后再恢复时也保留核对提示，直到有一笔新的待确认原因。
export function restoredReviewReason(conn, publishId, platform) {
  const transition = conn.prepare(
    `SELECT json_extract(payload_json, '$.restoredAfterUnconfirmed') AS uncertain,
            json_extract(payload_json, '$.reason') AS reason, json_extract(payload_json, '$.message') AS message
       FROM event WHERE publish_id = ? AND type = 'publish.state_changed'
        AND json_extract(payload_json, '$.to') = 'pending_confirm'
        AND json_extract(payload_json, '$.from') != 'skipped'
       ORDER BY rowid DESC LIMIT 1`,
  ).get(publishId);
  if (transition?.reason === SHIPINHAO_PUBLIC_RECONFIRM) return transition.message;
  return transition?.uncertain ? restoredReviewMessage(platform) : null;
}

const COVERING_STATES = ["published", "published_limited", "queued", "auto_running", "draft_running", "draft_pending", "notify_pending"];
export const isForcedPrivate = (p) => p.state === "published_limited" && (p.error?.code ?? p.error_code) === "visibility_forced_private";

export function statusState(p) {
  if (p.coveredBy) return "covered";
  if (isForcedPrivate(p) && (p.ackedAt ?? p.acked_at) == null) return "forced_private";
  return p.state;
}

/** 同一作品同一账号优先用已发出的稿说明覆盖关系。 */
export function publishCoverage(rows) {
  const best = new Map();
  const keyOf = (r) => `${r.workId}:${r.accountId}`;
  for (const r of rows) {
    const rank = COVERING_STATES.indexOf(r.state);
    if (rank < 0) continue;
    const key = keyOf(r);
    if (!best.has(key) || rank < COVERING_STATES.indexOf(best.get(key).state)) best.set(key, r);
  }
  const covered = new Map();
  for (const r of rows) {
    if (!DROPPABLE_PUBLISH_STATES.has(r.state)) continue;
    const covering = best.get(keyOf(r));
    if (covering) covered.set(r.id, { publishId: covering.id, cutTitle: covering.cutTitle, state: covering.state });
  }
  return covered;
}

/** 待确认的稿在其他成片也有一条时，只提醒。 */
export function duplicatePublishNotes(rows) {
  const pending = new Map();
  for (const row of rows) {
    if (row.state !== "pending_confirm" || !row.cutId) continue;
    const key = `${row.workId}:${row.accountId}`;
    if (!pending.has(key)) pending.set(key, []);
    pending.get(key).push(row);
  }
  const notes = new Map();
  for (const siblings of pending.values()) {
    for (const row of siblings) {
      const others = siblings.filter((other) => other.cutId !== row.cutId);
      if (!others.length) continue;
      notes.set(row.id, others.map((other) => ({
        code: "duplicate_pending",
        publishId: other.id,
        cutId: other.cutId,
        cutTitle: other.cutTitle,
        message: `这个作品的${platformName(row.platform)}在「${other.cutTitle}」里也有一条`,
      })));
    }
  }
  return notes;
}

function workPublishRows(workId) {
  return open().prepare(
    `SELECT p.id, p.state, p.overrides_json, p.account_id AS accountId, p.work_id AS workId, p.cut_id AS cutId, a.platform,
            COALESCE(c.title, w.title) AS cutTitle
       FROM publish p JOIN account a ON a.id = p.account_id JOIN work w ON w.id = p.work_id
       LEFT JOIN cut c ON c.id = p.cut_id
      WHERE p.work_id = ? ORDER BY c.position, p.created_at, p.id`,
  ).all(workId);
}

export function coveredByFor(row) {
  if (DROPPABLE_PUBLISH_STATES.has(row.state)) return publishCoverage(workPublishRows(row.work_id)).get(row.id);
}
export const WORK_STATUS_ORDER = ["problem", "awaiting_confirm", "scheduled", "skipped", "done", "covered"];
export const WORK_STATUS_LABEL = {
  problem: "出了问题",
  awaiting_confirm: "等确认",
  scheduled: "已确认等时间",
  done: "都发完了",
  none: "还没有平台稿",
  skipped: "先不发",
  canceled: "已取消",
  covered: "已用其他成片补上",
};

export function deriveStatus(publishStates) {
  const groups = new Set();
  let any = false;
  for (const state of publishStates) {
    any = true;
    const g = PUBLISH_STATE_GROUP[state];
    if (g) groups.add(g);
  }
  const key = WORK_STATUS_ORDER.find((g) => groups.has(g)) ?? (any ? "canceled" : "none");
  return { key, label: WORK_STATUS_LABEL[key] };
}

/** 这条平台稿哪些字段是「单独写的」（不跟通用）：页面据此标「跟通用」或「单独写的」。 */
export function ownCopyFields(overrides) {
  const ov = asObject(overrides);
  const oc = ov.copy && typeof ov.copy === "object" ? ov.copy : {};
  return [
    ...(nonEmpty(ov.title) || nonEmpty(oc.title) ? ["title"] : []),
    ...(typeof ov.body === "string" || nonEmpty(oc.body) ? ["body"] : []),
    ...(textList(ov.tags) || textList(oc.tags) ? ["tags"] : []),
  ];
}

/**
 * 一条平台稿「现在点确认，实际会发出去」的标题（ACC-v2-title-01 / ACC-v2-confirm-04）。
 *
 * 不另写回退链：直接取 effectiveCopy().title，也就是 resolvePublishCopy 交给适配器的那个值。
 * 页面（workView）、确认卡片（notify.mjs）、适配器三处读同一个来源。
 * 入参是带 overrides_json / version_meta / work_meta_json（或 work_meta）/ cut_title / work_title 的查询行。
 */
export function effectiveTitle(row) {
  return effectiveCopyOfRow(row).title;
}

/** 兼容旧版退回待确认时仍留着发布快照的平台稿。 */
function effectiveOverrides(overrides, state) {
  const ov = asObject(overrides);
  if (!CONFIRMABLE_STATES.includes(state) || !Object.hasOwn(ov, "relayPublishedV1")) return ov;
  const { relayPublishedV1: _snapshot, ...live } = ov;
  return live;
}

export function effectiveCopyOfRow(row) {
  return effectiveCopy({
    overrides: effectiveOverrides(row?.overrides_json ?? row?.overrides, row?.state),
    versionMeta: row?.version_meta,
    workMeta: row?.work_meta_json ?? row?.work_meta,
    cutTitle: row?.cut_title ?? row?.cutTitle,
    workTitle: row?.work_title ?? row?.workTitle,
  });
}

/**
 * core 解析好、交给适配器的文案（ACC-v2-copy-03）：适配器不再 JOIN `work` 表取标题/元数据。
 * 返回 { title, body, tags, language, cutId, cutTitle, workTitle, metaJson, overridesJson }：
 * `metaJson` 是作品 meta 叠语言版本 meta、再用解析后的标题/正文/话题盖住同名字段（平台专属字段原样保留），
 * AI 声明来自作品。已发的交付稿保留发出时的值。
 * 适配器里原有的纯函数（planNote / planPost / postSettings）读它就行；`overridesJson` 是这条平台稿自己的。
 */
export function resolvePublishCopy(publishId) {
  const row = open()
    .prepare(
      `SELECT p.id, p.state, p.overrides_json, p.version_id, a.platform, c.title AS cut_title, c.id AS cut_id, v.language, v.meta_json AS version_meta,
              w.title AS work_title, w.meta_json AS work_meta
         FROM publish p
         JOIN account a ON a.id = p.account_id
         JOIN work w ON w.id = p.work_id
         LEFT JOIN cut c ON c.id = p.cut_id
         LEFT JOIN cut_version v ON v.id = p.version_id
        WHERE p.id = ?`,
    )
    .get(publishId);
  if (!row) fail(`没有这条发布：${publishId}`);
  const copy = effectiveCopyOfRow(row);
  const { copy: _planCopy, deliveryPlatforms: _deliveryPlatforms, ...versionRest } = asObject(row.version_meta);
  const frozen = effectiveOverrides(row.overrides_json, row.state).relayPublishedV1;
  // 重交时的文案和素材快照也可能挂在待发稿上，只有已发稿才从快照读取 AI 标记。
  const aiMeta = PUBLISHED_STATES.has(row.state) ? frozen ?? row.work_meta : row.work_meta;
  const meta = { ...asObject(row.work_meta), ...versionRest, ai_generated: aiGeneratedOfWork(aiMeta),
    title: copy.title, body: copy.body, description: copy.body, tags: copy.tags };
  if (frozen) {
    delete meta.cover;
    delete meta.covers;
    if (frozen.cover) meta.cover = frozen.cover;
    if (frozen.covers) meta.covers = frozen.covers;
  }
  const resolved = {
    ...copy,
    language: frozen?.language ?? row.language ?? null,
    cutId: row.cut_id ?? null,
    cutTitle: frozen?.cutTitle ?? row.cut_title ?? null,
    workTitle: frozen?.workTitle ?? row.work_title,
    metaJson: JSON.stringify(meta),
    overridesJson: overridesForState(row.overrides_json, row.state),
  };
  const baseline = frozen ? asObject(row.overrides_json).relayEditBaseV1 : currentRelayEditBase(row);
  Object.defineProperty(resolved, makerCopyAtPublish, { value: baseline });
  return resolved;
}

function currentRelayEditBase(row) {
  const latest = readMeta(relayVersionCopyKey(row.version_id));
  return latest ? relayMakerCopy(latest, row.platform) : null;
}

function publishedSnapshot(conn, row, input) {
  const { title, body, tags, language, workTitle, cutTitle, metaJson } = input?.copy ?? resolvePublishCopy(row.id);
  const asset = input?.asset ?? conn.prepare("SELECT asset_path FROM cut_version WHERE id = ?").get(row.version_id)?.asset_path;
  const { cover, covers } = asObject(metaJson);
  return { title, body, tags, language, workTitle, cutTitle, asset, cover, ...(covers ? { covers } : {}), ai_generated: aiGeneratedOfWork(metaJson) };
}

function overridesForState(json, state) {
  const overrides = asObject(json);
  const effective = effectiveOverrides(overrides, state);
  if (effective === overrides) return json ?? null;
  return Object.keys(effective).length ? JSON.stringify(effective) : null;
}

/** Freeze the v1 draft's copy and media. Record the AI setting when publication succeeds. */
export function frozenDeliveryOverrides(conn, row, overridesJson, input, { recordAi = true } = {}) {
  const key = conn.prepare("SELECT scope, work_key FROM relay_work_key WHERE work_id = ?").get(row.work_id);
  if (!key) return overridesJson;
  const copy = input?.copy ?? resolvePublishCopy(row.id);
  const snapshot = publishedSnapshot(conn, row, { ...input, copy });
  if (!recordAi) delete snapshot.ai_generated;
  const baseline = copy[makerCopyAtPublish] ?? historicalRelayEditBase({
    ...key, ...row, published_at: row.published_at ?? Date.now(),
    platform: conn.prepare("SELECT platform FROM account WHERE id = ?").get(row.account_id)?.platform,
  }, snapshot);
  const overrides = { ...asObject(overridesJson), relayPublishedV1: snapshot };
  if (baseline) overrides.relayEditBaseV1 = baseline;
  return JSON.stringify(overrides);
}

/** A direct inbox retains the original manifest. The frozen asset identifies its exact delivery. */
function historicalRelayEditBase(row, snapshot) {
  if (typeof snapshot?.asset !== "string" || !row.published_at || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(row.scope ?? "")) return null;
  const inbox = join(paths().state, "inbox-files", row.scope);
  if (!snapshot.asset.startsWith(inbox + sep)) return null;
  const [id] = snapshot.asset.slice(inbox.length + 1).split(sep);
  if (!/^dl_[0-9a-f]{12,32}$/.test(id)) return null;
  const receipt = getRelayDelivery(`${row.scope}.${id}`);
  if (receipt?.state !== "ingested" || receipt.workId !== row.work_id || !Number.isFinite(receipt.at) || receipt.at > row.published_at) return null;
  const path = join(paths().state, "inbox-relay", row.scope, "deliveries", `${id}.json`);
  try {
    const { id: manifestId, manifest } = JSON.parse(readFileSync(path, "utf8"));
    if (manifestId !== id || !isVersionedDelivery(manifest) || manifest.work?.key !== row.work_key) return null;
    const plan = deliveryWorkPlan(manifest, (file) => join(inbox, id, file.sha256.toLowerCase(), file.name), DEFAULT_LANGUAGE);
    const { t, plan: cuts } = checkWorkPlan(plan, { deliveryV1: true, allowCopyOverlimit: true });
    const matches = cuts.filter((cut) => cut.title === snapshot.cutTitle && cut.versions[0].asset === snapshot.asset);
    if (matches.length !== 1) return null;
    return relayMakerCopy({ versionMeta: matches[0].versions[0].meta, cutTitle: matches[0].title, workTitle: t }, row.platform);
  } catch (err) {
    if (err.code === "ENOENT") return null;
    emit({
      type: "inbox.failed", severity: "warn", publishId: row.id,
      payload: { error_code: "edit_base_unreadable", message: "历史交片记录读不了，已保留待改提示。" },
      dedupeKey: `publish:${row.id}:edit_base_unreadable`,
    });
    return null;
  }
}

function coverIdentity(path) {
  if (typeof path !== "string" || !path) return null;
  // Verified relay files are stored under their content hash, even if the filename changes.
  const hash = basename(dirname(path));
  if (path.startsWith(join(paths().state, "relay-inbox") + sep) && /^[a-f0-9]{64}$/.test(hash)) return hash;
  return availableCoverFile(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : path;
}

const pendingEditFields = (edit) => Object.keys(PUBLISHED_EDIT_FIELDS).filter((field) => Object.hasOwn(edit ?? {}, field));
const relayPendingEditKey = (publishId, deliveryId) => `relay.publish_edit.${publishId}.${deliveryId}`;
const latestRelayEditKey = (publishId) => `relay.latest_publish_edit.${publishId}`;

function clearRelayEditHistory(conn, publishId) {
  conn.prepare("DELETE FROM meta WHERE key = ? OR key GLOB ?")
    .run(latestRelayEditKey(publishId), relayPendingEditKey(publishId, "*"));
}

function backfillPublishedEditBase(row, overrides) {
  const baseline = historicalRelayEditBase(row, overrides.relayPublishedV1);
  if (!baseline) return false;
  overrides.relayEditBaseV1 = baseline;
  const pending = overrides.pendingEdit;
  const fields = pendingEditFields(pending);
  const cleared = fields.filter((field) => Object.hasOwn(baseline ?? {}, field)
    && samePublishedField(field, pending[field], baseline[field], coverIdentity));
  const unknown = fields.filter((field) => !Object.hasOwn(baseline ?? {}, field));
  if (unknown.length) overrides.relayUnverifiedEditV1 = unknown;
  if (!cleared.length) return true;
  if (fields.length === cleared.length) delete overrides.pendingEdit;
  else for (const field of cleared) delete pending[field];
  emit({
    type: "publish.edit_discarded", publishId: row.id,
    payload: { via: "edit_base_migration", fields: cleared, deliveryId: pending.deliveryId, message: "已按历史交片记录清除误报的待改字段。" },
  });
  return true;
}

export function migratePublishedEditBases() {
  return inTransaction(() => {
    const conn = open();
    const rows = conn.prepare(`
      SELECT p.id, p.work_id, p.published_at, p.overrides_json, a.platform, k.scope, k.work_key
      FROM publish p JOIN account a ON a.id = p.account_id
      JOIN relay_work_key k ON k.work_id = p.work_id
      WHERE p.state IN ('published', 'published_limited')
        AND CASE WHEN json_valid(p.overrides_json)
          THEN json_type(p.overrides_json, '$.relayEditBaseV1') IS NULL ELSE 0 END
    `).all();
    for (const row of rows) {
      const overrides = asObject(row.overrides_json);
      if (backfillPublishedEditBase(row, overrides)) {
        conn.prepare("UPDATE publish SET overrides_json = ? WHERE id = ?").run(JSON.stringify(overrides), row.id);
      }
    }
  }, { immediate: true });
}

function samePendingField(field, before, next) {
  if (!Object.hasOwn(before, field) || !Object.hasOwn(next, field)) return false;
  if (!samePublishedField(field, before[field], next[field], coverIdentity)) return false;
  if (field !== "cover") return true;
  const slots = new Set([...Object.keys(before.covers ?? {}), ...Object.keys(next.covers ?? {})]);
  return [...slots].every((slot) => coverIdentity(before.covers?.[slot]) === coverIdentity(next.covers?.[slot]));
}

function compareDeliveryEdit(overrides, platform, latest, deliveryId, now) {
  const before = overrides.relayPublishedV1;
  const versionMeta = latest.versionMeta;
  const after = { ...relayMakerCopy(latest, platform), cover: versionMeta?.cover ?? null };
  const ratioCovers = before.covers || versionMeta?.covers;
  let fields;
  if (ratioCovers) {
    const choices = (meta) => selectCovers({ platform, meta, overrides }).choices
      .filter(({ path }) => path).map(({ slot, path }) => [slot, coverIdentity(path)]);
    fields = changedPublishedFields({ ...before, cover: choices(before) }, { ...after, cover: choices(versionMeta) }, JSON.stringify);
  } else {
    fields = changedPublishedFields(before, after, coverIdentity);
  }
  const base = overrides.relayEditBaseV1 ?? {};
  fields = fields.filter((field) => field === "cover" || !Object.hasOwn(base, field)
    || !samePublishedField(field, base[field], after[field], coverIdentity));

  const prior = overrides.pendingEdit;
  const retained = (overrides.relayUnverifiedEditV1 ?? []).filter((field) => Object.hasOwn(prior ?? {}, field));
  const pending = Object.fromEntries(retained.map((field) => [field, prior[field]]));
  if (retained.includes("cover") && Object.hasOwn(prior, "covers")) pending.covers = prior.covers;
  for (const field of fields) pending[field] = after[field];
  if (ratioCovers && fields.includes("cover")) pending.covers = versionMeta?.covers ?? null;

  delete overrides.pendingEdit;
  if (fields.length || retained.length) {
    const priorFields = pendingEditFields(prior);
    const nextFields = pendingEditFields(pending);
    const same = priorFields.length === nextFields.length && priorFields.every((field) => samePendingField(field, prior, pending));
    overrides.pendingEdit = same ? prior : { ...pending, at: now, deliveryId };
  }
  return fields;
}

function refreshPublishedEdit(conn, row, latest, deliveryId, now, inDelivery) {
  const overrides = asObject(row.overrides_json);
  const stored = overrides.relayPublishedV1;
  const before = stored ?? publishedSnapshot(conn, row);
  // Preserve the old effective copy before updating shared metadata, including for legacy deliveries.
  overrides.relayPublishedV1 = before;
  let fields = [];
  if (inDelivery) {
    const prior = overrides.pendingEdit;
    if (prior && !Object.hasOwn(overrides, "relayEditBaseV1")) {
      overrides.relayUnverifiedEditV1 ??= pendingEditFields(prior);
    }
    fields = compareDeliveryEdit(overrides, row.platform, latest, deliveryId, now);
    const current = overrides.pendingEdit;
    // A delivery can hide a reminder while the operator is still using it to edit the platform.
    if (prior?.deliveryId && prior !== current) putMeta(relayPendingEditKey(row.id, prior.deliveryId), prior);
    const key = latestRelayEditKey(row.id);
    const previousDelivery = readMeta(key);
    if (prior || current || previousDelivery) {
      let stableDeliveryId = null;
      if (current && !prior && !previousDelivery) stableDeliveryId = deliveryId;
      else if (current && prior === current) stableDeliveryId = previousDelivery?.stableDeliveryId ?? null;
      putMeta(key, { latest, deliveryId, at: now, stableDeliveryId });
    }
  }
  const json = JSON.stringify(overrides);
  if (json !== row.overrides_json) conn.prepare("UPDATE publish SET overrides_json = ? WHERE id = ?").run(json, row.id);
  return fields;
}

/** 适配器 load() 用：把解析后的文案摊成它原来读的那几列（work_title / meta_json / overrides_json）。 */
export const copyRowFields = (copy) => ({ work_title: copy.title, meta_json: copy.metaJson, overrides_json: copy.overridesJson });

const PUBLISHED_STATES = new Set(["published", "published_limited"]);

export function publishedEditStatus(row) {
  const overrides = asObject(row.overrides_json);
  const pendingEdit = PUBLISHED_STATES.has(row.state) ? overrides.pendingEdit ?? null : null;
  const before = overrides.relayPublishedV1 ?? {};
  return {
    pendingEdit,
    ...(pendingEdit && { publishedEditBefore: Object.fromEntries(pendingEditFields(pendingEdit).map((field) => [field, before[field] ?? null])) }),
  };
}

/**
 * 发过的平台稿补「和平时比」：24 小时播放、平时的中位数、倍数、结论（口径只在 baseline.mjs 一处）。
 * 没发过的不带这些字段；发了但数据不足时 multiple 为 null、reason 说清为什么（页面显示「还没法比」）。
 * accountId 是内部键，算完就拿掉，不外泄。
 */
function attachBaselines(cuts) {
  const rows = cuts.flatMap((c) => c.publishes).filter((p) => PUBLISHED_STATES.has(p.state) && p.publishedAt != null);
  const byId = new Map(withBaselines(rows.map((p) => ({ ...p, publishId: p.id }))).map((r) => [r.id, r.baseline]));
  for (const c of cuts) {
    for (const p of c.publishes) {
      const b = byId.get(p.id);
      if (b) Object.assign(p, { play24h: b.play24h, baselineMedian: b.baselineMedian, multiple: b.multiple, verdict: b.verdict, verdictLabel: b.verdictLabel, reason: b.reason });
      delete p.accountId;
    }
  }
}

/** 语言版本上的通用文案（meta.copy.default），给改内容的界面用；没写的字段是空。 */
function genericCopyOf(metaJson) {
  const vm = asObject(metaJson);
  const d = vm.copy && typeof vm.copy.default === "object" && vm.copy.default ? vm.copy.default : {};
  return { title: d.title ?? vm.title ?? "", body: d.body ?? vm.body ?? vm.description ?? "", tags: textList(d.tags) ?? textList(vm.tags) ?? [] };
}

const versionCoverUrl = (versionId, slot = null) =>
  slot ? `/media/${versionId}?cover=1&slot=${encodeURIComponent(slot)}` : `/media/${versionId}?cover=1`;
const coverPath = (value) => typeof value === "string" && value.trim() ? resolve(value.trim()) : null;

/** The same metadata layers the adapter receives through resolvePublishCopy. */
function publishCoverChoice(row, workMeta) {
  const overrides = effectiveOverrides(row.overrides_json, row.state);
  const version = asObject(row.version_meta);
  const meta = { ...asObject(workMeta), ...version };
  const platformMeta = meta[row.platform];
  const platformOverrides = overrides[row.platform];
  const frozen = overrides.relayPublishedV1;
  if (row.platform === "shipinhao") {
    const fields = { ...platformMeta, ...platformOverrides };
    const profile = coverPath(fields.cover34);
    const share = coverPath(fields.cover43);
    if (profile || share) {
      return { source: "platform", path: profile ?? share, ...(profile && share && profile !== share ? { reason: "视频号另有 4:3 封面" } : {}) };
    }
  }
  const custom = overrides.cover ?? platformOverrides?.cover ?? platformMeta?.cover;
  if (custom != null) return { source: "platform", path: coverPath(custom) };
  return { source: "version", path: coverPath(frozen ? frozen.cover : meta.cover) };
}

function availableCoverFile(path) {
  if (!path) return null;
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() ? path : null;
  } catch {
    return null;
  }
}

function publishCoverView(row, workMeta, coverSupport) {
  const platform = [platformName(row.platform), BACKEND_LABEL[row.platform]].filter(Boolean).join(" ");
  if (coverSupport !== true && !coverSupport?.slots?.length) {
    const reason = coverSupport === false || coverSupport?.slots ? `${platform}不能传封面` : `无法确认${platform}是否支持自定义封面`;
    return { source: "platform_default", reason };
  }
  const { source, path, reason } = publishCoverChoice(row, workMeta);
  if (!path) return { source: "platform_default", reason: "没有交封面" };
  if (!availableCoverFile(path)) return { source: "platform_default", reason: "封面文件不在这台电脑上" };
  const versionCover = asObject(row.version_meta).cover;
  const versionUrl = source === "version" && row.version_id && typeof versionCover === "string" && versionCover && path === resolve(versionCover);
  const url = versionUrl ? versionCoverUrl(row.version_id) : `/media/publish/${row.id}/cover`;
  return { source, url, ...(reason ? { reason } : {}) };
}

function publishCoverRow(publishId) {
  return open().prepare(
    `SELECT p.state, p.overrides_json, a.platform, v.meta_json AS version_meta, w.meta_json AS work_meta
       FROM publish p JOIN account a ON a.id = p.account_id JOIN work w ON w.id = p.work_id
       LEFT JOIN cut_version v ON v.id = p.version_id WHERE p.id = ?`,
  ).get(publishId);
}

function coverSelectionOf(row, workMeta, capability) {
  const overrides = effectiveOverrides(row.overrides_json, row.state);
  const meta = { ...asObject(workMeta), ...asObject(row.version_meta) };
  const frozen = overrides.relayPublishedV1;
  if (frozen) {
    meta.cover = frozen.cover;
    meta.covers = frozen.covers;
  }
  return selectCovers({ platform: row.platform, capability, meta, overrides });
}

export function publishCoverSelection(publishId, capability) {
  const row = publishCoverRow(publishId);
  return row ? coverSelectionOf(row, row.work_meta, capability) : { choices: [], problems: [] };
}

function publishCoversView(row, workMeta, capability) {
  return coverSelectionOf(row, workMeta, capability).choices.map(({ path, ...choice }) => ({
    ...choice,
    ...(path ? { url: `/media/publish/${row.id}/cover?slot=${encodeURIComponent(choice.slot)}` } : {}),
  }));
}

/** Local media requests identify a publish row and an optional ratio. */
export function publishCoverFile(publishId, slot = null) {
  const row = publishCoverRow(publishId);
  if (!row) return null;
  if (slot !== null) return coverSelectionOf(row, row.work_meta).choices.find((choice) => choice.slot === slot)?.path ?? null;
  return publishCoverChoice(row, row.work_meta).path;
}

function workView(work, coverAdapters, preflightDraft) {
  const conn = open();
  const rows = workPublishRows(work.id);
  const covered = publishCoverage(rows);
  const notes = duplicatePublishNotes(rows);
  const cuts = conn.prepare("SELECT * FROM cut WHERE work_id = ? ORDER BY position, created_at").all(work.id).map((c, ci) => {
    const versions = conn
      .prepare("SELECT id, language, asset_path, created_at, meta_json FROM cut_version WHERE cut_id = ? ORDER BY rowid")
      .all(c.id)
      .map((v) => {
        const versionMeta = asObject(v.meta_json);
        const cover = versionMeta.cover;
        const size = coverAdapters && readCoverDimensions(cover);
        // 未生成平台稿的成片也要能看全部比例封面（#685，ACC-layout-03）：只读映射，不落库、不改已有字段。
        const covers = Object.entries(asObject(versionMeta.covers))
          .filter(([, p]) => typeof p === "string" && p.trim() && (!coverAdapters || availableCoverFile(coverPath(p))))
          .map(([slot]) => ({ slot, url: versionCoverUrl(v.id, slot) }));
        return {
          id: v.id,
          language: v.language,
          asset: v.asset_path,
          generic: genericCopyOf(v.meta_json),
          ...(typeof cover === "string" && cover ? { cover: versionCoverUrl(v.id) } : {}),
          ...(covers.length ? { covers } : {}),
          ...(size ? { coverWidth: size.width, coverHeight: size.height } : {}),
        };
      });
    const publishes = conn
      .prepare(
        `SELECT p.id, p.state, p.mode, p.visibility, p.version_id, p.scheduled_at, p.requested_at, p.time_source, p.external_id, p.external_url, p.error_code, p.error_message, p.acked_at, p.skipped_individually,
                p.overrides_json, p.published_at, p.account_id, a.platform, a.handle, COALESCE(NULLIF(a.display_name, ''), a.handle) AS account_name,
                a.state AS account_state, a.last_ok_at AS account_last_ok_at, a.removed_at, v.language, v.meta_json AS version_meta,
                CASE WHEN p.state = 'canceled' THEN (${droppedAtSql}) END AS dropped_at
           FROM publish p
           JOIN account a ON a.id = p.account_id
           LEFT JOIN cut_version v ON v.id = p.version_id
          WHERE p.cut_id = ? OR (? = 1 AND p.cut_id IS NULL AND p.work_id = ?)
          ORDER BY p.created_at, p.id`,
      )
      // 没挂成片的平台稿（早期数据、手工入库）算在作品的第一支成片上：和数据页、今天页数的是同一批发布，倍数才对得上（ACC-v3-fid-12）。
      .all(c.id, ci === 0 ? 1 : 0, work.id)
      .map((p) => {
        const overrides = effectiveOverrides(p.overrides_json, p.state);
        const copy = effectiveCopy({ overrides, versionMeta: p.version_meta, workMeta: work.meta_json, cutTitle: c.title, workTitle: work.title });
        const pendingEdit = PUBLISHED_STATES.has(p.state) ? overrides.pendingEdit : null;
        const now = Date.now();
        const schedule = suggestedSchedule(p, now);
        const capability = coverAdapters?.get(p.platform)?.cover ?? null;
        const reconfirmReason = p.state === "pending_confirm" ? restoredReviewReason(conn, p.id, p.platform) : null;
        return {
        id: p.id,
        platform: p.platform,
        handle: p.handle,
        accountName: p.account_name,
        state: p.state,
        mode: p.mode,
        ...(p.platform === "youtube" ? { visibility: youtubeVisibilityOf({ ...p, work_meta_json: work.meta_json }) } : {}),
        ...(p.platform === TIKTOK_API && overrides.tiktok?.commercial_content != null
          ? { tiktok: { ...overrides.tiktok, caption: overrides.caption ?? null } } : {}),
        title: copy.title,
        body: copy.body,
        tags: copy.tags,
        // 哪些是空的：标题总有回退（成片标题），正文、话题没写就是空，页面据此提示。
        empty: [...(copy.title ? [] : ["title"]), ...(copy.body ? [] : ["body"]), ...(copy.tags.length ? [] : ["tags"])],
        titleEdited: Boolean(nonEmpty(overrides.title)),
        ownFields: ownCopyFields(p.overrides_json),
        ...(coverAdapters ? { cover: publishCoverView(p, work.meta_json, capability), covers: publishCoversView(p, work.meta_json, capability) } : {}),
        versionId: p.version_id,
        language: overrides.relayPublishedV1?.language ?? p.language ?? null,
        ...(pendingEdit ? { pendingEdit } : {}),
        ...(pendingEdit && Object.hasOwn(pendingEdit, "cover") ? { publishedCover: overrides.relayPublishedV1?.cover ?? null } : {}),
        // 建议时间过了还没确认的，读出来按平台规则顺延（ACC-v3-time-03）；原定时间一并给出，页面写「原定…，已顺延」。
        scheduledAt: schedule.at,
        ...(schedule.shifted ? { originalAt: schedule.originalAt, shifted: true } : {}),
        ...timeView({ ...p, rev: c.rev }, now),
        url: p.external_url,
        error: p.error_code ? { code: p.error_code, message: p.error_message } : null,
        ...(p.state === "queued" && p.account_state === "expired" ? { waitingForLogin: true, reloginAccountId: p.account_id } : {}),
        ...(covered.has(p.id) ? { coveredBy: covered.get(p.id) } : {}),
        ...(p.acked_at != null ? { ackedAt: p.acked_at } : {}),
        ...(p.dropped_at != null ? { droppedAt: p.dropped_at } : {}),
        ...(p.state === "canceled" ? { restorable: p.removed_at == null && !hasPublishedRecord(conn, p) } : {}),
        ...(reconfirmReason ? { reconfirmReason } : {}),
        ...(p.state === "skipped" && p.skipped_individually ? { skippedIndividually: true } : {}),
        ...(notes.has(p.id) ? { notes: notes.get(p.id) } : {}),
        publishedAt: p.published_at ?? null,
        accountId: p.account_id,
        // 现算：文案、账号与适配器预检的阻断和提醒。
        blockers: CONFIRMABLE_STATES.includes(p.state) ? blockersFor({ id: p.id, platform: p.platform, accountId: p.account_id, accountState: p.account_state, lastOkAt: p.account_last_ok_at, copy }, preflightDraft) : [],
        // 点过「现在发」却被平台规则挡住、至今仍挡着的：原因和最近能发的时间留在行上，刷新后还在（ACC-confirm-fb-08）。
        ...nowBlockField(p.id, p.state),
        };
      });
    // 改内容的界面要知道各平台的文案限制：数字只从 COPY_LIMITS 取，页面不另写一份（ACC-v3-edit-04）。
    const copyLimit = {};
    for (const p of publishes) {
      const limit = COPY_LIMITS[copyPlatformOf(p.platform)];
      if (limit && limit.verified !== false) copyLimit[p.platform] = { ...limit, tags: limit.tags ? { ...limit.tags } : undefined };
    }
    for (const v of versions) v.copyLimit = copyLimit;
    return { id: c.id, title: c.title, rev: c.rev ?? 0, status: deriveStatus(publishes.map(statusState)), versions, publishes };
  });
  attachBaselines(cuts);
  const allStates = cuts.flatMap((c) => c.publishes.map(statusState));
  return {
    id: work.id,
    title: work.title,
    ai_generated: aiGeneratedOfWork(work.meta_json),
    source: work.source ?? null,
    asset: work.asset_path,
    createdAt: work.created_at,
    status: deriveStatus(allStates),
    cuts,
  };
}

export function listWorks({ limit = 100 } = {}) {
  return open()
    .prepare("SELECT * FROM work ORDER BY created_at DESC, id LIMIT ?")
    .all(boundedLimit(limit))
    .map((w) => {
      const v = workView(w);
      return {
        id: v.id,
        title: v.title,
        status: v.status,
        cuts: v.cuts.length,
        versions: v.cuts.reduce((n, c) => n + c.versions.length, 0),
        publishes: v.cuts.reduce((n, c) => n + c.publishes.length, 0),
        createdAt: v.createdAt,
        platformList: v.cuts.flatMap((c) =>
          c.publishes.map((p) => ({
            publishId: p.id,
            platform: p.platform,
            state: p.state,
            cutId: c.id,
            ...(p.error ? { error: p.error } : {}),
            ...(p.coveredBy ? { coveredBy: p.coveredBy } : {}),
            ...(p.ackedAt != null ? { ackedAt: p.ackedAt } : {}),
          })),
        ),
        coverVersionId: (v.cuts.flatMap((c) => c.versions).find((x) => x.cover) ?? v.cuts.flatMap((c) => c.versions)[0])?.id ?? null,
        // 入库封面（ACC-v3-fid-10）：有就给地址，没有是 null，页面退回首帧。
        cover: v.cuts.flatMap((c) => c.versions).find((x) => x.cover)?.cover ?? null,
        // 有倍数的已发平台稿（页面取最大的一条当「最好的一条」；按组过滤要靠 publishId，所以带上）。
        compared: v.cuts.flatMap((c) =>
          c.publishes.filter((p) => p.multiple != null).map((p) => ({ publishId: p.id, platform: p.platform, cutId: c.id, multiple: p.multiple, verdictLabel: p.verdictLabel })),
        ),
      };
    });
}

/** 按 id 找作品；找不到时抛带下一步的错。 */
export function showWork(workId, { coverAdapters = new Map(), preflightDraft } = {}) {
  const work = getWork(workId);
  if (!work) fail(`没有这个作品：${workId}（到作品页看有哪些）`, "vk work list");
  const view = workView(work, coverAdapters, preflightDraft);
  const conn = open({ readonly: true });
  const followups = conn.prepare(
    `SELECT f.publish_id, f.kind, f.verify_hint AS hint
       FROM followup f JOIN publish p ON p.id = f.publish_id JOIN account a ON a.id = p.account_id
      WHERE p.work_id = ? AND a.platform = 'bilibili' AND f.state = 'open' AND f.kind IN (?, ?)
      ORDER BY f.rowid`,
  ).all(workId, ...BILIBILI_MANUAL_FOLLOWUP_KINDS);
  const byPublish = new Map();
  for (const { publish_id, kind, hint } of followups) {
    const kinds = byPublish.get(publish_id) ?? new Map();
    if (!kinds.has(kind)) kinds.set(kind, { kind, hint });
    byPublish.set(publish_id, kinds);
  }
  const attempts = conn.prepare(`SELECT id, type, created_at, payload_json FROM event
    WHERE publish_id = ? AND type IN ('publish.attempt_failed', 'publish.cover_not_set', 'publish.cover_set', 'publish.needs_followup')
    ORDER BY created_at, rowid`);
  for (const publish of view.cuts.flatMap((cut) => cut.publishes)) {
    const kinds = byPublish.get(publish.id);
    if (kinds) publish.followups = [...kinds.values()];
    let reviewScreenshot;
    if (resultUnconfirmed({ state: publish.state, error_code: publish.error?.code })) {
      const review = latestUnconfirmedEvent(conn, publish.id);
      if (review) {
        const payload = asObject(review.payload_json);
        const message = payload.message ?? publish.error.message;
        reviewScreenshot = unconfirmedScreenshot(payload, message);
        publish.unconfirmedHistory = {
          at: review.created_at,
          message,
          ...(localEvidenceFile(review.account_id, reviewScreenshot, /\.png$/) ?
            { screenshot: `/media/publish-attempt/${encodeURIComponent(review.id)}/screenshot` } : {}),
        };
      }
    }
    const failures = [];
    const coverHistory = [];
    for (const row of attempts.all(publish.id)) {
      const { message, evidence, filename, kind, hint, error_code: errorCode } = asObject(row.payload_json);
      const at = row.created_at;
      if (["publish.attempt_failed", "publish.needs_followup"].includes(row.type) && kind === "notes" && typeof hint === "string" && hint) {
        (publish.notes ??= []).push({ at, hint });
      }
      if (row.type === "publish.attempt_failed" && (evidence || kind !== "notes")) {
        // 扫码超时的两条事件共用一张截图，当前待核对的经过已展示这张图。
        if ((publish.platform === "shipinhao" || (publish.platform === "xiaohongshu" &&
            typeof message === "string" && message.startsWith(XHS_VERIFICATION_TIMEOUT))) && errorCode === "result_unconfirmed" && publish.unconfirmedHistory?.screenshot &&
            evidence?.screenshot === reviewScreenshot && !evidence.description) continue;
        const url = `/media/publish-attempt/${encodeURIComponent(row.id)}`;
        failures.push({
          at,
          message,
          ...(evidence?.screenshot ? { screenshot: `${url}/screenshot` } : {}),
          ...(evidence?.description ? { description: `${url}/description` } : {}),
        });
      } else if (row.type === "publish.cover_not_set" && message) {
        coverHistory.push({ at, message });
      } else if (row.type === "publish.cover_set" && filename) {
        coverHistory.push({ at, filename });
      }
    }
    if (failures.length) publish.failureEvidence = failures;
    const latest = coverHistory.at(-1);
    if (latest?.message) publish.coverWarning = latest;
    if (latest?.filename) publish.coverSet = latest;
    if (coverHistory.length > 1) publish.coverHistory = coverHistory;
  }
  return view;
}

function latestUnconfirmedEvent(conn, publishId) {
  return conn.prepare(`SELECT e.id, e.created_at, e.payload_json, p.account_id FROM event e
    JOIN publish p ON p.id = e.publish_id WHERE e.publish_id = ? AND e.type = 'publish.needs_human'
    AND json_extract(e.payload_json, '$.reason') = 'result_unconfirmed' AND json_extract(e.payload_json, '$.to') = 'notify_pending'
    ORDER BY e.created_at DESC, e.rowid DESC LIMIT 1`).get(publishId);
}

function unconfirmedScreenshot(payload, message) {
  return payload.evidence?.screenshot ?? /^页面截图：([^\r\n]+)/m.exec(message ?? "")?.[1]?.trim();
}

/** 本机只按事件取现场。路径必须是发布账号 evidence 目录里的原始文件。 */
export function publishAttemptEvidenceFile(eventId, kind) {
  if (kind !== "screenshot" && kind !== "description") return null;
  const conn = open({ readonly: true });
  const row = conn.prepare(`SELECT e.type, e.payload_json, p.id AS publish_id, p.account_id, p.state, p.error_code, p.error_message, a.platform
    FROM event e JOIN publish p ON p.id = e.publish_id JOIN account a ON a.id = p.account_id WHERE e.id = ?
    AND e.type IN ('publish.attempt_failed', 'publish.needs_human')`).get(eventId);
  if (!row) return null;
  const payload = asObject(row.payload_json);
  if (row.type === "publish.attempt_failed") {
    if (["xiaohongshu", "shipinhao"].includes(row.platform)) {
      return kind === "screenshot" ? localEvidenceFile(row.account_id, payload.evidence?.screenshot,
        row.platform === "shipinhao" ? /^shipinhao-publish-\d+\.png$/ : /^xiaohongshu-publish-\d+\.png$/) : null;
    }
    const filename = kind === "screenshot" ? /^douyin-publish-\d+\.png$/ : /^douyin-description-\d+\.json$/;
    return localEvidenceFile(row.account_id, payload.evidence?.[kind], filename);
  }
  if (kind !== "screenshot" || payload.reason !== "result_unconfirmed" || payload.to !== "notify_pending") return null;

  // 旧事件没存自己的错误文字。只允许当前稿的最新一次待核对事件使用行上的原因。
  const legacyMessage = payload.message == null && resultUnconfirmed(row) &&
    latestUnconfirmedEvent(conn, row.publish_id)?.id === eventId ? row.error_message : null;
  return localEvidenceFile(row.account_id, unconfirmedScreenshot(payload, payload.message ?? legacyMessage), /\.png$/);
}

function localEvidenceFile(accountId, file, filename) {
  if (typeof file !== "string" || !isAbsolute(file) || !filename.test(basename(file))) return null;
  const { state } = paths();
  const evidenceRoot = resolve(state, "evidence");
  const accountDir = join(evidenceRoot, accountId);
  if (dirname(accountDir) !== evidenceRoot || dirname(resolve(file)) !== accountDir) return null;
  try {
    const actual = realpathSync(file);
    const expected = join(realpathSync(state), "evidence", accountId, basename(file));
    return actual === expected && statSync(actual).isFile() ? actual : null;
  } catch {
    return null;
  }
}

/**
 * One publish row per (cut, account). 平台稿生成后先停在「待确认」（pending_confirm，#146）：
 * 不排队、不发——到了建议时间也一样。只有人确认（publish.approve / now / manual）才进队列，
 * 见 handlers.mjs 的确认命令。所有者定的口径是「不能不经过人同意就发了」。
 *
 * 不给 cutId/versionId 就是 publish.create 的快捷方式：挂在作品唯一（或第一支）成片的默认版本上。
 */
export function createPublish({
  workId,
  accountId,
  cutId = null,
  versionId = null,
  mode = "auto",
  visibility = "public",
  scheduledAt = null,
  requestedAt = null,
  timeSource = requestedAt != null ? "delivery" : "system",
  overrides = null,
  fromRelay = false,
}) {
  if (!getWork(workId)) fail(`没有这条内容：${workId}`);
  const account = getAccount(accountId);
  if (!account) fail(`没有这个账号：${accountId}`);
  if (!PUBLISH_MODES.includes(mode)) fail(`发布模式只能是 ${PUBLISH_MODES.join(" / ")}`);
  if (!PUBLISH_VISIBILITIES.includes(visibility)) fail(`可见性只能是 ${PUBLISH_VISIBILITIES.join(" / ")}`);
  if (scheduledAt != null && (!Number.isInteger(scheduledAt) || scheduledAt < 0)) fail("定时时间必须是毫秒时间戳");
  if (!TIME_SOURCES.includes(timeSource)) fail(`时间来源只能是 ${TIME_SOURCES.join(" / ")}`);

  let cut = cutId, version = versionId;
  if (cut) {
    const row = open().prepare("SELECT id FROM cut WHERE id = ? AND work_id = ?").get(cut, workId);
    if (!row) fail(`成片 ${cut} 不属于作品 ${workId}`);
  } else {
    const d = defaultCutOf(workId);
    cut = d?.cutId ?? null;
    version = version ?? d?.versionId ?? null;
  }
  if (cut && !version) version = open().prepare("SELECT id FROM cut_version WHERE cut_id = ? ORDER BY rowid LIMIT 1").get(cut)?.id ?? null;
  if (version && !open().prepare("SELECT 1 FROM cut_version WHERE id = ? AND cut_id = ?").get(version, cut)) {
    fail(`语言版本 ${version} 不属于成片 ${cut}`);
  }

  const id = newId("pub");
  const now = Date.now();
  try {
    const inserted = open()
      .prepare(
        `INSERT INTO publish (id, work_id, cut_id, version_id, account_id, mode, visibility, state, scheduled_at, requested_at, time_source, overrides_json, created_at, updated_at)
         SELECT ?,?,?,?, id, ?,?, 'pending_confirm', ?,?,?,?,?,? FROM account WHERE id = ? AND removed_at IS NULL`,
      )
      .run(id, workId, cut, version, mode, visibility, scheduledAt, requestedAt, timeSource, overrides ? JSON.stringify(overrides) : null, now, now, accountId);
    if (!inserted.changes) fail(`没有这个账号：${accountId}`);
  } catch (err) {
    if (String(err.message).includes("UNIQUE")) {
      const target = [platformName(account.platform), account.display_name].filter(Boolean).join(" ");
      fail(`这支成片已经发过 ${target}：同一支成片对同一账号只能有一条发布`);
    }
    throw err;
  }

  // 新作品等确认（#150）：一个作品只发一次（dedupe_key），之后再建的平台稿不会重复打扰。
  emit({
    type: "work.awaiting_confirm",
    severity: "info",
    publishId: id,
    payload: { workId, ...(fromRelay ? { fromRelay: true } : {}) },
    dedupeKey: `work:${workId}:awaiting_confirm`,
  });

  return { id, workId, cutId: cut, versionId: version, accountId, mode, visibility, state: "pending_confirm", queued: false };
}

export function getPublish(publishId) {
  return open()
    .prepare(
      `SELECT p.*, a.platform, a.handle, COALESCE(NULLIF(a.display_name, ''), a.handle) AS account_name, a.state AS account_state, w.title AS work_title, w.asset_path, w.meta_json
         FROM publish p
         JOIN account a ON a.id = p.account_id
         JOIN work w ON w.id = p.work_id
        WHERE p.id = ?`,
    )
    .get(publishId) ?? null;
}

export function publishAttemptStartedAt(publishId) {
  return open().prepare(
    `SELECT created_at FROM event WHERE publish_id = ? AND type = 'publish.state_changed'
     AND json_extract(payload_json, '$.to') IN ('auto_running', 'draft_running')
     ORDER BY created_at DESC LIMIT 1`,
  ).get(publishId)?.created_at ?? null;
}

/**
 * Accounts per platform, so `--to tiktok,bilibili` does not need account ids on the command line.
 *
 * `groupId` scopes the lookup (publish.create defaults to the current group). Accounts in
 * `UNUSABLE_ACCOUNT_STATES` are never returned as selectable: they are reported separately with
 * a reason, which is what the caller turns into a readable error instead of a silent skip.
 */
export function accountsForPlatforms(platforms, { groupId = null } = {}) {
  const found = [];
  const missing = [];
  const unusable = [];
  const blocked = [];
  for (const platform of platforms) {
    // 已移除的账号不占槽位，也不能进候选：软删除和 group 作用域是两个独立条件，二者都在这里过滤。
    // --to tiktok 同时覆盖两个后端（浏览器自动化 / 官方接口）：同一个账号只会挂其中一个。
    const family = backendsOf(platform);
    const inList = family.map(() => "?").join(",");
    const accounts = groupId
      ? open()
          .prepare(`SELECT * FROM account WHERE platform IN (${inList}) AND group_id = ? AND removed_at IS NULL ORDER BY created_at`)
          .all(...family, groupId)
      : open()
          .prepare(`SELECT * FROM account WHERE platform IN (${inList}) AND removed_at IS NULL ORDER BY created_at`)
          .all(...family);
    if (!accounts.length) {
      missing.push(platform);
      continue;
    }
    const usable = accounts.filter((a) => !UNUSABLE_ACCOUNT_STATES.includes(a.state));
    if (!usable.length) {
      blocked.push(platform);
      for (const a of accounts) {
        unusable.push({ platform: a.platform, accountId: a.id, handle: a.handle, state: a.state, reason: accountUnusableReason(a) });
      }
      continue;
    }
    found.push(...usable);
    // 同一平台还有别的失效号（未分组的旧数据）不影响这次发布：列出来只是为了解释，不是拦截。
    for (const a of accounts.filter((x) => !usable.includes(x))) {
      unusable.push({ platform: a.platform, accountId: a.id, handle: a.handle, state: a.state, reason: accountUnusableReason(a) });
    }
  }
  return { accounts: found, missing, unusable, blocked };
}

// ------------------------------------------------------------------ status / stats

export function countPublished() {
  return open().prepare("SELECT COUNT(*) n FROM publish WHERE state IN ('published','published_limited')").get().n;
}

export function statusSnapshot() {
  const conn = open();
  const count = (sql, ...params) => conn.prepare(sql).get(...params)?.n ?? 0;
  return {
    accounts: {
      total: count("SELECT COUNT(*) n FROM account WHERE removed_at IS NULL"),
      by_state: Object.fromEntries(
        ["ok", "expiring", "expired", "banned", "manual"].map((s) => [
          s,
          count("SELECT COUNT(*) n FROM account WHERE state = ? AND removed_at IS NULL", s),
        ]),
      ),
      list: listAccounts(),
    },
    queue: {
      queued: count("SELECT COUNT(*) n FROM run WHERE state='queued'"),
      running: count("SELECT COUNT(*) n FROM run WHERE state='running'"),
      failed: count("SELECT COUNT(*) n FROM run WHERE state='failed'"),
    },
    publishes: {
      published: count("SELECT COUNT(*) n FROM publish WHERE state='published'"),
      published_limited: count("SELECT COUNT(*) n FROM publish WHERE state='published_limited'"),
      needs_human: count("SELECT COUNT(*) n FROM publish WHERE state='notify_pending'"),
      failed: count("SELECT COUNT(*) n FROM publish WHERE state='failed'"),
    },
    channel: (() => {
      const binding = getBinding("feishu");
      return {
        feishu: binding ? "bound" : "unbound",
        binding: binding ? { external_user_id: binding.external_user_id, paired_at: binding.paired_at } : null,
      };
    })(),
  };
}

// ------------------------------------------------------------------ 账号作品和采集

const POST_MIGRATION_KEY = "migration.account_posts";
const POST_MIGRATION_ERROR_KEY = "migration.account_posts.error";
const POST_METRIC_KEYS = {
  play: ["views", "view_count", "播放"],
  like: ["likes", "like_count", "点赞"],
  comment: ["comments", "reply", "评论"],
  fav: ["favorites", "favorite", "收藏"],
  share: ["shares", "分享"],
  coin: ["coins", "投币"],
  forward: [],
  fans_delta: ["涨粉"],
  impressions: ["曝光"],
  ctr: ["封面点击率"],
  avg_view_seconds: ["人均观看秒"],
  finish_rate: ["完播率"],
  exit_2s_rate: ["2秒退出率"],
  exit_3s_rate: [],
  finish_5s_rate: ["5秒完播率"],
  watch_minutes: [],
};
const DETAIL_RATES = ["exit_2s_rate", "exit_3s_rate", "finish_5s_rate", "finish_rate"];

function withoutDetailRates(metrics) {
  return Object.fromEntries(Object.entries(metrics).filter(([key]) => !DETAIL_RATES.includes(key)));
}

function normalisePostMetrics(metrics) {
  if (!metrics || typeof metrics !== "object" || Array.isArray(metrics)) throw new Error("快照缺少有效的 metrics");
  const out = {};
  for (const [key, aliases] of Object.entries(POST_METRIC_KEYS)) {
    for (const field of [key, ...aliases]) {
      const value = metrics[field];
      if ((typeof value === "number" || (typeof value === "string" && value.trim())) && Number.isFinite(Number(value))) {
        out[key] = Number(value);
        break;
      }
    }
  }
  return JSON.stringify(out);
}

// Each old adapter has its own receipt format. Video Channels stored a title, and the
// official TikTok adapter could store an upload ticket instead of a video ID.
const RECEIPT_IDS = {
  bilibili: /^BV[\da-zA-Z]{10}$/,
  douyin: /^\d{15,}$/,
  tiktok: /^\d{15,}$/,
  xiaohongshu: /^[\da-f]{24}$/i,
  youtube: /^[\w-]{11}$/,
};

function hasPlatformReceipt({ platform, external_id }) {
  return typeof external_id === "string" && RECEIPT_IDS[copyPlatformOf(platform)]?.test(external_id)
    && platform !== "tiktok-api";
}

export function postStorageReady(conn = open()) {
  return conn.prepare("SELECT value FROM meta WHERE key = ?").get(POST_MIGRATION_KEY)?.value === "1";
}

export function postMigrationWarning(conn = open()) {
  return conn.prepare("SELECT value FROM meta WHERE key = ?").get(POST_MIGRATION_ERROR_KEY)?.value ?? null;
}

function postLinkConflict(accountId, externalId, publishIds) {
  emit({
    type: "collect.post_link_conflict", severity: "warn",
    payload: { error_code: "post_link_conflict", message: "平台作品与发布记录无法唯一对应，已保留为账号作品", accountId, externalId, publishIds },
    dedupeKey: `post:link:${accountId}:${externalId}`,
  });
}

function linkPost(conn, post, publishIds) {
  if (!publishIds.length) return false;
  if (publishIds.length === 1 && post.publish_id === publishIds[0]) return true;
  if (publishIds.length === 1 && !post.publish_id) {
    const { changes } = conn.prepare(
      `UPDATE post SET publish_id = ? WHERE id = ?
         AND NOT EXISTS (SELECT 1 FROM post WHERE publish_id = ?)`,
    ).run(publishIds[0], post.id, publishIds[0]);
    if (changes) return true;
  }
  postLinkConflict(post.account_id, post.external_id, publishIds);
  return false;
}

function postForReceipt(conn, row, at) {
  conn.prepare(
    `INSERT INTO post (id, account_id, external_id, url, title, published_at, first_seen_at, last_seen_at, last_checked_at)
       VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT (account_id, external_id) DO NOTHING`,
  ).run(newId("post"), row.account_id, row.external_id, row.external_url, resolvePublishCopy(row.id).title,
    row.published_at, at, at, at);
  return conn.prepare("SELECT * FROM post WHERE account_id = ? AND external_id = ?").get(row.account_id, row.external_id);
}

function bumpCollection(conn, accountId, at, list = false) {
  conn.prepare(
    `UPDATE account SET last_collected_at = MAX(COALESCE(last_collected_at, ?), ?)
       ${list ? ", last_checked_at = MAX(COALESCE(last_checked_at, ?), ?)" : ""} WHERE id = ?`,
  ).run(at, at, ...(list ? [at, at] : []), accountId);
}

export function migrateAccountPosts(conn, schema) {
  if (postStorageReady(conn)) return;
  try {
    inTransaction(() => {
      if (postStorageReady(conn)) return;
      conn.exec(schema);
      if (!conn.prepare("PRAGMA table_info(account)").all().some(({ name }) => name === "last_collected_at")) {
        conn.exec("ALTER TABLE account ADD COLUMN last_collected_at INTEGER");
      }
      const rows = conn.prepare(
        `SELECT p.*, a.platform FROM publish p JOIN account a ON a.id = p.account_id
          WHERE p.state IN ('published', 'published_limited') AND p.external_id IS NOT NULL
          ORDER BY p.account_id, p.external_id, p.id`,
      ).all().filter(hasPlatformReceipt);
      const posts = new Map();
      for (const row of rows) {
        const key = JSON.stringify([row.account_id, row.external_id]);
        if (!posts.has(key)) posts.set(key, []);
        posts.get(key).push(row);
      }
      const old = conn.prepare(
        "SELECT * FROM snapshot WHERE publish_id = ? AND status IN ('ok', 'partial') ORDER BY captured_at",
      );
      const insert = conn.prepare(
        `INSERT INTO post_snapshot (id, post_id, captured_at, source, status, metrics_json, legacy_metrics_json)
           VALUES (?,?,?,?,?,?,?) ON CONFLICT (post_id, captured_at) DO NOTHING`,
      );
      for (const samePost of posts.values()) {
        const row = samePost[0];
        const snapshots = samePost.flatMap(({ id }) => old.all(id)).sort((a, b) => a.captured_at - b.captured_at);
        const first = Math.min(row.published_at ?? Infinity, snapshots[0]?.captured_at ?? Infinity);
        const post = postForReceipt(conn, row, Number.isFinite(first) ? first : row.updated_at);
        linkPost(conn, post, samePost.map(({ id }) => id));
        for (const s of snapshots) {
          const original = JSON.stringify(JSON.parse(s.metrics_json));
          const metrics = normalisePostMetrics(JSON.parse(original));
          insert.run(s.id, post.id, s.captured_at, s.source, s.status, metrics, metrics === original ? null : original);
        }
        const last = snapshots.at(-1)?.captured_at;
        if (last == null) continue;
        conn.prepare("UPDATE post SET last_seen_at = MAX(last_seen_at, ?), last_checked_at = MAX(last_checked_at, ?) WHERE id = ?")
          .run(last, last, post.id);
        bumpCollection(conn, row.account_id, last);
      }
      conn.prepare("INSERT INTO meta (key, value) VALUES (?, '1')").run(POST_MIGRATION_KEY);
      conn.prepare("DELETE FROM meta WHERE key = ?").run(POST_MIGRATION_ERROR_KEY);
    }, { immediate: true });
  } catch (err) {
    const message = "数据升级没完成，已记录";
    conn.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
      .run(POST_MIGRATION_ERROR_KEY, message);
    emit({
      type: "collect.post_migration_failed", severity: "warn",
      payload: { error_code: "post_migration_failed", message, detail: String(err.message).slice(0, 500) },
      dedupeKey: "migration:account_posts:failed",
    });
  }
}

/** Link a verified receipt without turning it into a successful collection. */
export function recordPublishedPost(conn, publishId) {
  if (!postStorageReady(conn)) return null;
  const row = conn.prepare(
    `SELECT p.*, a.platform FROM publish p JOIN account a ON a.id = p.account_id
       WHERE p.id = ? AND p.state IN ('published', 'published_limited')`,
  ).get(publishId);
  if (!row || !hasPlatformReceipt(row)) return null;
  const post = postForReceipt(conn, row, row.published_at ?? row.updated_at);
  const matches = conn.prepare(
    `SELECT id FROM publish WHERE account_id = ? AND external_id = ? AND state IN ('published', 'published_limited') ORDER BY id`,
  ).all(row.account_id, row.external_id);
  return linkPost(conn, post, matches.map(({ id }) => id)) ? post : null;
}

function capturePost(conn, post, { capturedAt, source, status, metrics }, { legacy = false, recordCheckpoint = true, carryDetailRates = false } = {}) {
  let json = normalisePostMetrics(metrics);
  const previous = conn.prepare(
    `SELECT captured_at, metrics_json FROM post_snapshot WHERE post_id = ? AND captured_at <= ?
       ORDER BY captured_at DESC LIMIT 1`,
  ).get(post.id, capturedAt);
  if (previous?.captured_at === capturedAt) return { id: null, capturedAt, duplicate: true };
  const observed = JSON.parse(json);
  if (carryDetailRates && previous) {
    // List pages carry the last sampled rates until the detail endpoint refreshes them.
    const lastMetrics = JSON.parse(previous.metrics_json);
    for (const key of DETAIL_RATES) {
      if (observed[key] == null && lastMetrics[key] != null) observed[key] = lastMetrics[key];
    }
    json = normalisePostMetrics(observed);
  }
  const { play } = observed;

  if (recordCheckpoint && post.publish_id) {
    const { published_at: publishedAt } = conn.prepare("SELECT published_at FROM publish WHERE id = ?").get(post.publish_id);
    const window = play24hWindow(publishedAt);
    if (window && capturedAt >= window.from && capturedAt <= window.to) {
      // Even when the value is unchanged, keep evidence that it was observed at 24h.
      conn.prepare(
        `UPDATE post SET checkpoint_24h_at = ?, checkpoint_24h_play = ?
           WHERE id = ? AND (checkpoint_24h_at IS NULL OR checkpoint_24h_at > ?)`,
      ).run(capturedAt, play ?? null, post.id, capturedAt);
    }
  }
  if (previous?.metrics_json === json) return { id: null, capturedAt, duplicate: true };
  const id = newId("snap");
  const original = legacy ? JSON.stringify(metrics) : json;
  conn.prepare(
    `INSERT INTO post_snapshot (id, post_id, captured_at, source, status, metrics_json, legacy_metrics_json)
       VALUES (?,?,?,?,?,?,?)`,
  ).run(id, post.id, capturedAt, source, status ?? (play == null ? "partial" : "ok"), json, original === json ? null : original);
  return { id, capturedAt, duplicate: false };
}

export function recordCollectedSnapshot(input) {
  const { publishId, capturedAt, status } = input;
  const conn = open();
  const recorded = inTransaction(() => {
    if (status === "failed") return { id: null, capturedAt, duplicate: false };
    const post = conn.prepare("SELECT * FROM post WHERE publish_id = ?").get(publishId) ?? recordPublishedPost(conn, publishId);
    if (!post) return null;
    // recordPublishedPost returns the receipt as read before attaching it.
    const result = capturePost(conn, { ...post, publish_id: publishId }, input, { legacy: true });
    conn.prepare("UPDATE post SET last_seen_at = MAX(last_seen_at, ?), last_checked_at = MAX(last_checked_at, ?) WHERE id = ?")
      .run(capturedAt, capturedAt, post.id);
    bumpCollection(conn, post.account_id, capturedAt);
    return result;
  }, { immediate: true });
  if (!recorded) throw coded("post_unlinked", "这条发布还没有可对应的平台作品，没法保存采集数据");
  return recorded;
}

const LIST_SOURCES = new Set(["api", "intercept", "csv"]);
const INCOMPLETE_LIST_STOPS = new Set(["budget", "yield", "deadline"]);
const textOf = (value) => typeof value === "string" ? value.trim() : "";
const douyinMatchText = (value) => [...textOf(value).replace(/#[^\s#]+/gu, "").replace(/\s+/gu, " ").trim()].slice(0, 30).join("");

function titleMatchKey(platform, item, copy = null) {
  switch (copyPlatformOf(platform)) {
    case "bilibili": return textOf(copy ? copy.title : item.title);
    case "douyin": return douyinMatchText(copy ? copy.body : item.description ?? item.title);
    case "shipinhao": return textOf(copy
      ? item.external_id || asObject(asObject(copy.metaJson).shipinhao).shortTitle || copy.title
      : item.shortTitle ?? item.title);
    default: return "";
  }
}

function listPublishMatches(conn, accountId, platform) {
  const exact = new Map();
  const byTitle = new Map();
  const rows = conn.prepare(
    `SELECT p.id, p.state, p.external_id, p.published_at, p.updated_at,
            (SELECT MAX(e.created_at) FROM event e WHERE e.publish_id = p.id
               AND (json_extract(e.payload_json, '$.to') = 'draft_pending'
                    OR json_extract(e.payload_json, '$.to') = 'notify_pending')) AS attempted_at
       FROM publish p WHERE p.account_id = ? AND
            (p.state IN ('published','published_limited','draft_pending')
                OR (p.state = 'notify_pending' AND p.error_code = 'result_unconfirmed'))`,
  ).all(accountId);
  for (const row of rows) {
    if (PUBLISHED_STATES.has(row.state) && hasPlatformReceipt({ ...row, platform })) {
      if (!exact.has(row.external_id)) exact.set(row.external_id, []);
      exact.get(row.external_id).push(row.id);
      continue;
    }
    if (!["bilibili", "douyin", "shipinhao"].includes(copyPlatformOf(platform))) continue;
    const key = titleMatchKey(platform, row, resolvePublishCopy(row.id));
    if (!key) continue;
    if (!byTitle.has(key)) byTitle.set(key, []);
    byTitle.get(key).push({ id: row.id, earliest: row.attempted_at ?? row.published_at ?? row.updated_at });
  }
  return (item) => {
    if (exact.has(item.externalId)) return exact.get(item.externalId);
    const key = titleMatchKey(platform, item);
    return (byTitle.get(key) ?? []).filter(({ earliest }) => item.publishedAt != null && item.publishedAt >= earliest).map(({ id }) => id);
  };
}

/** Commit one page. All pages of a round share capturedAt, including any final empty page. */
export function recordListPage(accountId, posts, { capturedAt = Date.now(), complete = false, oldestSeenAt = null, stopReason = null, followersTotal = null, markCollected = true } = {}) {
  if (!Array.isArray(posts) || !Number.isSafeInteger(capturedAt) || capturedAt < 0) throw coded("invalid_list_page", "作品列表页或采集时间无效");
  if (followersTotal != null && (!Number.isSafeInteger(followersTotal) || followersTotal < 0)) {
    throw coded("invalid_followers_total", "适配器返回了无效的账号粉丝总数");
  }
  const conn = open();
  return inTransaction(() => {
    if (!postStorageReady(conn)) throw coded("post_storage_unavailable", postMigrationWarning(conn) ?? "账号作品表还没有初始化");
    const account = conn.prepare("SELECT platform FROM account WHERE id = ?").get(accountId);
    if (!account) throw coded("account_not_found", "没有这个平台账号，无法保存作品列表");
    const matches = listPublishMatches(conn, accountId, account.platform);
    const upsert = conn.prepare(
      `INSERT INTO post (id, account_id, external_id, url, title, published_at, duration_s, cover_url, first_seen_at, last_seen_at, last_checked_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT (account_id, external_id) DO UPDATE SET
           url = COALESCE(excluded.url, post.url), title = COALESCE(excluded.title, post.title),
           published_at = COALESCE(excluded.published_at, post.published_at),
           duration_s = COALESCE(excluded.duration_s, post.duration_s), cover_url = COALESCE(excluded.cover_url, post.cover_url),
           last_seen_at = excluded.last_seen_at, last_checked_at = excluded.last_checked_at,
           gone_at = NULL, missing_rounds = 0
         WHERE excluded.last_seen_at >= post.last_seen_at AND (post.gone_at IS NULL OR excluded.last_seen_at >= post.gone_at)`,
    );
    const get = conn.prepare("SELECT * FROM post WHERE account_id = ? AND external_id = ?");
    const candidates = posts.map((item) => {
      if (!textOf(item?.externalId) || !LIST_SOURCES.has(item.source)) {
        throw coded("invalid_list_post", "作品列表缺少平台作品 ID 或有效的采集来源");
      }
      return { item, publishIds: matches(item) };
    });
    const postsByPublish = new Map();
    for (const { item, publishIds } of candidates) {
      for (const id of publishIds) {
        if (!postsByPublish.has(id)) postsByPublish.set(id, new Set());
        postsByPublish.get(id).add(item.externalId);
      }
    }
    let snapshots = 0;
    for (const { item, publishIds } of candidates) {
      const { externalId, url = null, title = null, publishedAt = null, durationS = null, coverUrl = null, source, metrics, status } = item;
      upsert.run(newId("post"), accountId, externalId, url, title, publishedAt, durationS, coverUrl, capturedAt, capturedAt, capturedAt);
      const post = get.get(accountId, externalId);
      if (publishIds.some((id) => postsByPublish.get(id).size > 1)) postLinkConflict(accountId, externalId, publishIds);
      else if (linkPost(conn, post, publishIds)) post.publish_id = publishIds[0];
      if (capturePost(conn, post, { capturedAt, source, metrics, status }, { carryDetailRates: account.platform === "xiaohongshu" }).id) {
        snapshots += 1;
      }
    }
    if (followersTotal != null) {
      conn.prepare(
        `INSERT INTO account_follower_snapshot (account_id, day, captured_at, followers_total) VALUES (?, ?, ?, ?)
           ON CONFLICT (account_id, day) DO UPDATE SET captured_at = excluded.captured_at, followers_total = excluded.followers_total
           WHERE excluded.captured_at > account_follower_snapshot.captured_at`,
      ).run(accountId, collectBudgetDay(account.platform, capturedAt), capturedAt, followersTotal);
    }
    if (markCollected) bumpCollection(conn, accountId, capturedAt, true);
    const completeKey = `collect.list_complete:${accountId}`;
    const previous = conn.prepare("SELECT value FROM meta WHERE key = ?").get(completeKey);
    if (complete === true && !INCOMPLETE_LIST_STOPS.has(stopReason)
        && Number.isSafeInteger(oldestSeenAt) && oldestSeenAt >= 0 && oldestSeenAt <= capturedAt
        && (!previous || Number(previous.value) < capturedAt)) {
      conn.prepare(
        `UPDATE post SET missing_rounds = missing_rounds + 1,
                         gone_at = CASE WHEN missing_rounds = 1 THEN ? ELSE NULL END
           WHERE account_id = ? AND published_at >= ? AND last_seen_at < ? AND gone_at IS NULL`,
      ).run(capturedAt, accountId, oldestSeenAt, capturedAt);
      conn.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
        .run(completeKey, String(capturedAt));
    }
    return { posts: posts.length, snapshots };
  }, { immediate: true });
}

/** 整轮采完才知道算不算成功的平台，最后记一次采集和登录检查时间。 */
export function markListCollected(accountId, at) {
  bumpCollection(open(), accountId, at, true);
}

const detailSeenKey = (postId) => `collect.detail_seen:${postId}`;

export function collectDetailCandidates(accountId, at) {
  const conn = open();
  const key = `collect.detail_started:${accountId}`;
  conn.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING").run(key, String(at));
  const rows = conn.prepare(
    `SELECT p.external_id AS externalId, COALESCE(pub.published_at, p.published_at) AS publishedAt,
            p.publish_id IS NOT NULL AS linked, CAST(d.value AS INTEGER) AS detailAt,
            (SELECT json_extract(s.metrics_json, '$.play') FROM post_snapshot s
              WHERE s.post_id = p.id ORDER BY s.captured_at DESC LIMIT 1) AS play
       FROM post p LEFT JOIN publish pub ON pub.id = p.publish_id
       LEFT JOIN meta d ON d.key = 'collect.detail_seen:' || p.id
      WHERE p.account_id = ? AND p.gone_at IS NULL`,
  ).all(accountId);
  return planCollectDetails(rows, at, readMeta(key));
}

export function recordListPostDetail(accountId, externalId, { capturedAt, metrics, fields }) {
  const conn = open();
  return inTransaction(() => {
    const post = conn.prepare("SELECT * FROM post WHERE account_id = ? AND external_id = ? AND gone_at IS NULL").get(accountId, externalId);
    if (!post) throw coded("post_unlinked", "没有对应的小红书作品，无法保存详情数据");
    const last = conn.prepare(
      "SELECT id, captured_at, metrics_json FROM post_snapshot WHERE post_id = ? AND captured_at <= ? ORDER BY captured_at DESC LIMIT 1",
    ).get(post.id, capturedAt);
    const observed = withoutDetailRates(last ? JSON.parse(last.metrics_json) : {});
    const merged = { ...observed, ...metrics };
    if (last?.captured_at === capturedAt) {
      conn.prepare("UPDATE post_snapshot SET metrics_json = ? WHERE id = ?").run(normalisePostMetrics(merged), last.id);
    } else {
      capturePost(conn, post, { capturedAt, source: "intercept", metrics: merged }, { recordCheckpoint: false });
    }
    const key = detailSeenKey(post.id);
    if (capturedAt > (readMeta(key) ?? -1)) putMeta(key, capturedAt);
    emit({
      type: "collect.detail_fields",
      payload: { accountId, fields },
      dedupeKey: `collect.detail_fields:${accountId}`,
    });
  }, { immediate: true });
}

const DAILY_METRICS = {
  fans_delta: ["fans_delta"],
  play: ["play"],
  interactions: ["like", "comment", "fav", "share"],
};

function addDailyValue(values, day, value) {
  values.set(day, (values.get(day) ?? 0) + value);
}

function followerDays(conn, accountId, from, through) {
  const prior = conn.prepare(
    `SELECT day, followers_total AS value FROM account_follower_snapshot
      WHERE account_id = ? AND day < ? AND captured_at <= ? ORDER BY day DESC LIMIT 1`,
  ).get(accountId, from, through);
  const totals = new Map(conn.prepare(
    `SELECT day, followers_total AS value FROM account_follower_snapshot
      WHERE account_id = ? AND day >= ? AND captured_at <= ? ORDER BY day`,
  ).all(accountId, from, through).map(({ day, value }) => [day, value]));
  if (!prior && !totals.size) return null;
  const values = new Map();
  let previous = prior?.value;
  let lastDay = prior?.day;
  for (const [day, value] of totals) {
    if (previous !== undefined) values.set(day, value - previous);
    previous = value;
    lastDay = day;
  }
  return { values, observed: totals, lastDay, source: "account_followers" };
}

function postMetricDays(conn, account, fields, from, through) {
  const values = new Map();
  const observed = new Set();
  let lastDay = null;
  // Include each post's last observation before the window, even when snapshots were sparse.
  // Read the fields independently so a partial snapshot cannot replace another metric with zero.
  if (!postStorageReady(conn) || through == null) return { values, observed, lastDay };
  const samples = conn.prepare(
    `SELECT p.id AS postId, s.captured_at AS at, json_extract(s.metrics_json, :path) AS value
       FROM post p JOIN post_snapshot s ON s.post_id = p.id
      WHERE p.account_id = :id AND s.captured_at BETWEEN :from AND :through
        AND json_extract(s.metrics_json, :path) IS NOT NULL
      UNION ALL
     SELECT p.id, s.captured_at, json_extract(s.metrics_json, :path)
       FROM post p JOIN post_snapshot s ON s.id = (
         SELECT prior.id FROM post_snapshot prior WHERE prior.post_id = p.id AND prior.captured_at < :from
          AND prior.captured_at <= :through AND json_extract(prior.metrics_json, :path) IS NOT NULL
          ORDER BY prior.captured_at DESC LIMIT 1
       ) WHERE p.account_id = :id
      ORDER BY postId, at`,
  );
  for (const field of fields) {
    const byPost = new Map();
    for (const { postId, at, value } of samples.iterate({ id: account.id, from, through, path: `$.${field}` })) {
      const day = collectBudgetDay(account.platform, at);
      if (!lastDay || day > lastDay) lastDay = day;
      if (!byPost.has(postId)) byPost.set(postId, new Map());
      byPost.get(postId).set(day, value);
    }
    for (const totals of byPost.values()) {
      let previous;
      for (const [day, value] of totals) {
        observed.add(day);
        if (previous !== undefined) addDailyValue(values, day, value - previous);
        previous = value;
      }
    }
  }
  return { values, observed, lastDay };
}

function dailyPeriod(days, series, { comparison = false } = {}) {
  const values = new Map();
  let total = null;
  for (const { values: accountValues, observed, source } of series) {
    const samples = days.filter((day) => observed.has(day));
    const deltas = days.filter((day) => accountValues.has(day));
    for (const day of deltas) addDailyValue(values, day, accountValues.get(day));
    if (comparison && samples.length < 2) continue;
    if (source === "account_followers") {
      if (samples.length >= 2) total = (total ?? 0) + observed.get(samples.at(-1)) - observed.get(samples[0]);
    } else if (deltas.length) {
      total = deltas.reduce((sum, day) => sum + accountValues.get(day), total ?? 0);
    }
  }
  return { total, points: days.map((day) => ({ day, value: values.get(day) ?? null })) };
}

export function dailyStats({ groupId = null, accountId = null, days, metric, now }) {
  if (!Number.isSafeInteger(days) || days < 1 || days > 90) throw coded("invalid_days", "天数必须是 1 到 90 的整数");
  if (!Object.hasOwn(DAILY_METRICS, metric)) throw coded("invalid_metric", "指标必须是 fans_delta、play 或 interactions");
  const conn = open();
  const accounts = listAccounts({ groupId }).filter(({ id }) => accountId == null || accountId === id);
  const today = new Date(now);
  const end = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  const start = end - (2 * days - 1) * DAILY_MS;
  const dates = Array.from({ length: 2 * days }, (_, i) => new Date(start + i * DAILY_MS).toISOString().slice(0, 10));
  const series = accounts.map((account) => {
    const { id, platform, state, last_collected_at: lastCollectedAt } = account;
    const through = UNUSABLE_ACCOUNT_STATES.includes(state) && lastCollectedAt != null ? Math.min(now, lastCollectedAt) : now;
    const followers = metric === "fans_delta" && followerDays(conn, id, dates[0], through);
    // Allow for time zone offsets before bucketing by each platform's collection calendar.
    const data = followers || postMetricDays(conn, account, DAILY_METRICS[metric], start - DAILY_MS, through);
    return { accountId: id, platform, state, source: metric === "fans_delta" ? "post_fans_delta" : "post_snapshots", ...data };
  });
  const previous = dailyPeriod(dates.slice(0, days), series, { comparison: true });
  return {
    metric, days,
    current: dailyPeriod(dates.slice(days), series),
    previous: { ...previous, ...(previous.total == null && { message: "没有上一段" }) },
    accounts: series.map(({ accountId, platform, state, source, lastDay }) => ({ accountId, platform, state, source, lastDay })),
  };
}

/** "7d" / "24h" / "all" → a cutoff timestamp. Unknown values are rejected rather than ignored. */
export function rangeCutoff(range = "all", now = Date.now()) {
  if (range === "all") return 0;
  const m = /^(\d+)([hd])$/.exec(String(range));
  if (!m) throw new Error(`时间范围只能是 24h / 7d / 30d / all，收到 ${range}`);
  const unit = m[2] === "h" ? 3600e3 : 24 * 3600e3;
  return now - Number(m[1]) * unit;
}

/** Latest snapshot per publish, joined with what the row is. One row per work, not per capture. */
/**
 * 平台稿没记 cut_id 时，作品只有一支成片就用它的名字（数据页每条标题下的成片名）；
 * 有多支又说不清是哪支的，不猜，返回 null。
 */
export function soleCutTitles(workIds) {
  const ids = [...new Set(workIds.filter(Boolean))];
  if (!ids.length) return new Map();
  const rows = open()
    .prepare(`SELECT work_id, MIN(title) AS title FROM cut WHERE work_id IN (${ids.map(() => "?").join(",")}) GROUP BY work_id HAVING COUNT(*) = 1`)
    .all(...ids);
  return new Map(rows.map((r) => [r.work_id, r.title]));
}

export function listStats({ range = "all", publishId = null, groupId = null } = {}) {
  const cutoff = rangeCutoff(range);
  const conn = open();
  const posts = postStorageReady(conn);
  const latest = posts
    ? `LEFT JOIN post ON post.publish_id = p.id
       LEFT JOIN post_snapshot s ON s.post_id = post.id
        AND s.captured_at = (SELECT MAX(captured_at) FROM post_snapshot WHERE post_id = post.id)`
    : `LEFT JOIN snapshot s ON s.publish_id = p.id
        AND s.captured_at = (SELECT MAX(captured_at) FROM snapshot WHERE publish_id = p.id AND json_valid(metrics_json))`;
  const rows = conn
    .prepare(
      `SELECT p.id, p.state, p.visibility, p.external_url, a.platform, a.handle, COALESCE(NULLIF(a.display_name, ''), a.handle) AS account_name,
              w.title,
              s.captured_at, s.source, s.status, ${posts ? "COALESCE(s.legacy_metrics_json, s.metrics_json)" : "s.metrics_json"} AS metrics_json
         FROM publish p
         JOIN account a ON a.id = p.account_id
         JOIN work w ON w.id = p.work_id
         ${latest}
        WHERE (? IS NULL OR p.id = ?)
          AND (? IS NULL OR a.group_id = ?)
          AND (? = 0 OR p.created_at >= ?)
        ORDER BY p.created_at DESC`,
    )
    .all(publishId, publishId, groupId, groupId, cutoff, cutoff);

  return rows.map((r) => ({
    publishId: r.id,
    platform: r.platform,
    handle: r.handle,
    accountName: r.account_name,
    title: r.title,
    state: r.state,
    url: r.external_url,
    latest: r.captured_at
      ? { capturedAt: r.captured_at, source: r.source, status: r.status, metrics: JSON.parse(r.metrics_json) }
      : null,
  }));
}

/**
 * 本机库里的账号作品，整成 stats.query 的记录形状给 stats.feedback 用（ACC-data-06b）。
 * 账号的 accountKey 用本机账号 id；期就是作品，`works` 记它的标题，供历史作品按标题对回。
 */
export function feedbackRecords({ groupId = null, publishedOnly = false, days = 90, now = Date.now() } = {}) {
  const conn = open();
  if (!postStorageReady(conn)) throw coded("post_storage_unavailable", postMigrationWarning(conn) ?? "账号作品表还没有初始化");
  const groups = new Map(listGroups().map(({ id, name }) => [id, name]));
  const accounts = listAccounts({ groupId }).map((a) => {
    const state = a.state === "expired" ? "auth_expired" : a.paused_until > now ? "paused" : "ok";
    return {
      platform: a.platform, accountKey: a.id, groupName: groups.get(a.group_id), lastCollectedAt: a.last_collected_at ?? undefined,
      state, ...(state === "paused" && { pausedUntil: a.paused_until }),
    };
  });
  const rows = conn.prepare(
    `SELECT post.*, a.platform, s.captured_at, s.metrics_json, p.id AS publishId, p.published_at AS sentAt,
            w.id AS workId, w.title AS workTitle, c.title AS cutTitle, v.language
       FROM post
       JOIN account a ON a.id = post.account_id AND a.removed_at IS NULL
       LEFT JOIN publish p ON p.id = post.publish_id
       LEFT JOIN work w ON w.id = p.work_id
       LEFT JOIN cut c ON c.id = p.cut_id
       LEFT JOIN cut_version v ON v.id = p.version_id
       LEFT JOIN post_snapshot s ON s.post_id = post.id
        AND s.captured_at = (SELECT MAX(captured_at) FROM post_snapshot WHERE post_id = post.id)
      WHERE (? IS NULL OR a.group_id = ?) AND (? = 0 OR post.publish_id IS NOT NULL)
        AND COALESCE(post.published_at, p.published_at, post.first_seen_at) >= ?
      ORDER BY a.platform, post.external_id`,
  ).all(groupId, groupId, Number(publishedOnly), now - days * 24 * 3600e3);
  const baselines = new Map(withBaselines(rows.filter((r) => r.publishId)
    .map((r) => ({ publishId: r.publishId, accountId: r.account_id, publishedAt: r.sentAt })))
    .map((r) => [r.publishId, r.baseline]));
  const posts = rows.map((r) => {
    const baseline = baselines.get(r.publishId);
    return {
      platform: r.platform, accountKey: r.account_id, externalId: r.external_id, url: r.url, title: r.title,
      publishedAt: r.published_at ?? r.sentAt, durationS: r.duration_s,
      metrics: r.metrics_json ? JSON.parse(r.metrics_json) : {},
      checkpoints: baseline?.play24h != null ? { h24: { play: baseline.play24h } } : null,
      multiple: baseline?.multiple ?? null,
      delivery: r.workId ? { workKey: r.workId, cut: r.cutTitle, language: r.language === DEFAULT_LANGUAGE ? null : r.language } : null,
      gone: r.gone_at != null, at: r.captured_at ?? r.last_checked_at,
    };
  });
  const works = {};
  for (const w of conn.prepare("SELECT w.id, w.title, c.title AS cutTitle FROM work w LEFT JOIN cut c ON c.work_id = w.id").all()) {
    works[w.id] ??= { title: w.title, titles: [] };
    if (w.cutTitle) works[w.id].titles.push(w.cutTitle);
  }
  return { posts, accounts, works };
}

export function statsPushAccounts(now = Date.now()) {
  // TikTok risk pauses also set is_manual. Keep the sign-in registered until the pause ends.
  return open().prepare(
    `SELECT a.id, a.platform, a.handle, uid.value AS platform_uid, g.name AS group_name,
            a.last_collected_at, a.state, a.paused_until
       FROM account a
       LEFT JOIN account_group g ON g.id = a.group_id
       LEFT JOIN meta uid ON uid.key = 'acct_uid:' || a.id
      WHERE a.removed_at IS NULL AND (a.is_manual = 0 OR a.paused_until > ?)
        AND (uid.value IS NOT NULL OR a.last_ok_at IS NOT NULL OR a.credential_ref IS NOT NULL
             OR a.last_collected_at IS NOT NULL)
      ORDER BY a.id`,
  ).all(now);
}

export function statsPushCollectionDue(accountIds, now) {
  const due = open().prepare(
    `SELECT r.target_type, r.run_after, a.platform FROM run r JOIN account a ON a.id = r.lane
      WHERE r.kind IN ('list', 'list_head', 'collect') AND r.state = 'queued'
        AND (r.run_after IS NULL OR r.run_after <= ?)
        AND (a.paused_until IS NULL OR a.paused_until <= ?) AND a.state NOT IN ('expired', 'banned')
        AND r.lane IN (SELECT value FROM json_each(?))`,
  ).iterate(now, now, JSON.stringify(accountIds));
  for (const { target_type, run_after, platform } of due) {
    if (!isScheduledList(target_type)) return true;
    const { start, end } = collectWindow(platform, now);
    if (run_after >= start && now < end) return true;
  }
  return false;
}

export function statsPushPosts(accountIds, now) {
  if (!accountIds.length) return [];
  const conn = open();
  if (!postStorageReady(conn)) throw coded("post_storage_unavailable", postMigrationWarning(conn) ?? "账号作品表还没有初始化");
  const rows = conn.prepare(
    `SELECT post.*, s.metrics_json, p.published_at AS sent_at, p.work_id, c.title AS cut_title, v.language,
            delivery.scope, delivery.work_key
       FROM post
       LEFT JOIN post_snapshot s ON s.post_id = post.id AND s.captured_at =
         (SELECT MAX(captured_at) FROM post_snapshot WHERE post_id = post.id)
       LEFT JOIN publish p ON p.id = post.publish_id
       LEFT JOIN cut c ON c.id = p.cut_id
       LEFT JOIN cut_version v ON v.id = p.version_id
       LEFT JOIN relay_work_key delivery ON delivery.work_id = p.work_id
      WHERE post.account_id IN (SELECT value FROM json_each(?))
        AND COALESCE(post.published_at, p.published_at, post.first_seen_at) >= ?
      ORDER BY post.account_id, post.external_id`,
  ).all(JSON.stringify(accountIds), now - 400 * DAILY_MS);
  const firstSnapshot = conn.prepare(
    `SELECT captured_at, metrics_json FROM post_snapshot WHERE post_id = ? AND captured_at BETWEEN ? AND ?
       ORDER BY captured_at LIMIT 1`,
  );
  const childTables = new Set(conn.prepare(
    "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('post_detail', 'post_comment')",
  ).all().map(({ name }) => name));
  const detail = childTables.has("post_detail") ? conn.prepare(
    "SELECT captured_at, retention_json, sources_json FROM post_detail WHERE post_id = ? ORDER BY captured_at DESC LIMIT 1",
  ) : null;
  const comments = childTables.has("post_comment") ? conn.prepare(
    "SELECT captured_at, comments_json FROM post_comment WHERE post_id = ? AND captured_at >= ? ORDER BY captured_at DESC LIMIT 1",
  ) : null;
  const baselines = new Map(withBaselines(rows.filter((row) => row.publish_id)
    .map((row) => ({ publishId: row.publish_id, accountId: row.account_id, publishedAt: row.sent_at })))
    .map((row) => [row.publishId, row.baseline]));
  for (const row of rows) {
    row.detail = detail?.get(row.id);
    row.comments = comments?.get(row.id, now - 90 * DAILY_MS);
    row.checkpoints = {};
    if (!row.publish_id || row.sent_at == null) continue;
    for (const [key, day] of [["h24", 1], ["d3", 3], ["d7", 7], ["d30", 30]]) {
      const { from, to } = play24hWindow(row.sent_at + (day - 1) * DAILY_MS);
      const sample = firstSnapshot.get(row.id, from, to);
      if (key === "h24" && row.checkpoint_24h_at >= from && row.checkpoint_24h_at <= to &&
          row.checkpoint_24h_play != null && (!sample || row.checkpoint_24h_at < sample.captured_at)) {
        row.checkpoints[key] = { play: row.checkpoint_24h_play };
      } else if (sample) {
        row.checkpoints[key] = JSON.parse(sample.metrics_json);
      }
    }
    row.multiple = baselines.get(row.publish_id)?.multiple;
  }
  return rows;
}

/** 一条作品的 play（没有就用 views），没有数返回 null。 */
const snapshotPlay = (m) => (Number.isFinite(m?.play) ? m.play : Number.isFinite(m?.views) ? m.views : null);
const parseJson = (text, fallback = null) => {
  try { return text == null ? fallback : JSON.parse(text); } catch { return fallback; }
};

/**
 * 单条作品详情（ACC-bi-02 `stats.post`）。找不到返回 null。
 * 留存、来源、评论、同一期、平时的范围：没有数据的键整个不出现，不补 0、不给空数组。
 */
export function postDetailView(id, now) {
  const conn = open();
  const row = conn.prepare(
    `SELECT p.id, p.account_id AS accountId, a.platform, p.external_id AS externalId, p.url, p.title,
            p.published_at AS publishedAt, p.duration_s AS durationS, p.cover_url AS coverUrl, p.publish_id AS publishId,
            pub.work_id AS workId, pub.cut_id AS cutId, pub.published_at AS sentAt
       FROM post p JOIN account a ON a.id = p.account_id LEFT JOIN publish pub ON pub.id = p.publish_id
      WHERE p.id = ?`,
  ).get(id);
  if (!row) return null;
  const snapshots = conn.prepare(
    "SELECT captured_at AS capturedAt, metrics_json FROM post_snapshot WHERE post_id = ? ORDER BY captured_at",
  );
  const own = snapshots.all(id).map((s) => ({ capturedAt: s.capturedAt, metrics: parseJson(s.metrics_json, {}) }));
  const latest = own.at(-1)?.metrics ?? null;
  const out = {
    id: row.id, accountId: row.accountId, platform: row.platform, externalId: row.externalId, url: row.url,
    title: row.title, publishedAt: row.publishedAt, durationS: row.durationS, coverUrl: row.coverUrl,
    publishId: row.publishId, fromHifabu: row.publishId != null,
  };
  if (latest) {
    out.metrics = latest;
    out.ratios = postRatios(latest);
    const from = now - RANK_WINDOW_DAYS * DAILY_MS;
    const pool = conn.prepare(
      `SELECT p.id, p.account_id AS accountId,
              (SELECT metrics_json FROM post_snapshot s WHERE s.post_id = p.id ORDER BY s.captured_at DESC LIMIT 1) AS metrics_json
         FROM post p WHERE p.account_id = ? AND p.published_at >= ?`,
    ).all(row.accountId, from).filter((r) => r.metrics_json)
      .map((r) => ({ id: r.id, accountId: r.accountId, values: postValues(parseJson(r.metrics_json, {})) }));
    out.ranks = rankPosts(pool).get(id) ?? {};
  }
  if (row.publishedAt != null) {
    out.series = dailyCumulative(row.publishedAt, own.map((s) => ({ capturedAt: s.capturedAt, play: snapshotPlay(s.metrics) })));
    // 平时的范围：同账号、发布满 7 天的其他作品。
    const peers = conn.prepare(
      "SELECT id, published_at FROM post WHERE account_id = ? AND id != ? AND published_at IS NOT NULL AND published_at <= ?",
    ).all(row.accountId, id, now - RANGE_MATURE_DAYS * DAILY_MS);
    const series = peers.map((peer) => dailyCumulative(peer.published_at, snapshots.all(peer.id)
      .map((s) => ({ capturedAt: s.capturedAt, play: snapshotPlay(parseJson(s.metrics_json, {})) })), RANGE_DAYS))
      .filter((s) => s.length);
    const usual = usualRange(series);
    if (usual) out.usualRange = usual;
  }
  const tables = new Set(conn.prepare(
    "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('post_detail', 'post_comment')",
  ).all().map(({ name }) => name));
  if (tables.has("post_detail")) {
    const d = conn.prepare(
      "SELECT captured_at, retention_json, sources_json FROM post_detail WHERE post_id = ? ORDER BY captured_at DESC LIMIT 1",
    ).get(id);
    const retention = parseJson(d?.retention_json);
    if (retention && Object.keys(retention).length) out.retention = retention;
    const sources = parseJson(d?.sources_json);
    if (Array.isArray(sources) && sources.length) out.sources = sources;
  }
  if (tables.has("post_comment")) {
    const c = conn.prepare(
      "SELECT comments_json FROM post_comment WHERE post_id = ? ORDER BY captured_at DESC LIMIT 1",
    ).get(id);
    const comments = parseJson(c?.comments_json);
    if (Array.isArray(comments) && comments.length) {
      out.comments = comments.map(({ text, likes, at }) => ({ text, likes, at }));
    }
  }
  if (row.workId) {
    const siblings = conn.prepare(
      `SELECT p.id, a.platform, p.title, p.url, p.publish_id AS publishId, pub.published_at AS sentAt, a.id AS accountId,
              (SELECT metrics_json FROM post_snapshot s WHERE s.post_id = p.id ORDER BY s.captured_at DESC LIMIT 1) AS metrics_json
         FROM post p JOIN publish pub ON pub.id = p.publish_id JOIN account a ON a.id = p.account_id
        WHERE pub.work_id = ? AND COALESCE(pub.cut_id, '') = COALESCE(?, '') AND p.id != ? AND a.id != ?`,
    ).all(row.workId, row.cutId, id, row.accountId);
    if (siblings.length) {
      const baselines = new Map(withBaselines(siblings.map((r) => ({ publishId: r.publishId, accountId: r.accountId, publishedAt: r.sentAt })))
        .map((r) => [r.publishId, r.baseline]));
      out.samePeriod = siblings.map((r) => {
        const metrics = parseJson(r.metrics_json);
        const multiple = baselines.get(r.publishId)?.multiple;
        return {
          id: r.id, platform: r.platform, title: r.title, url: r.url,
          ...(metrics && { ratios: postRatios(metrics) }),
          ...(multiple != null && { multiple }),
        };
      });
    }
  }
  if (row.publishId && row.sentAt != null) {
    const base = withBaselines([{ publishId: row.publishId, accountId: row.accountId, publishedAt: row.sentAt }])[0].baseline;
    if (base.multiple != null) out.multiple = base.multiple;
  }
  return out;
}

// ------------------------------------------------------------------ 列表（Web / CLI 共用）

const boundedLimit = (limit, fallback = 100) => {
  const n = Number(limit ?? fallback);
  if (!Number.isInteger(n) || n < 1) return fallback;
  return Math.min(n, 500);
};

/** 日历上的状态只有四种（ACC-v3-cal-05）：wait 等你确认 / sched 已确认 / pub 已发布 / bad 出了问题。 */
const CAL_STATE = {
  pending_confirm: "wait", notify_pending: "wait", draft_pending: "wait",
  queued: "sched", auto_running: "sched", draft_running: "sched",
  published: "pub", published_limited: "pub",
  failed: "bad", blocked: "bad", expired: "bad",
};
const CAL_LABEL = { wait: "等你确认", sched: "已确认", pub: "已发布", bad: "出了问题" };
const CAL_LIMIT = 2000;

/**
 * 日历用的平台稿（ACC-v3-cal-02、08）：只取 [from, to] 里的，一次只取可见范围。
 * 时间 = 已发布的用实际发布时间，没发的用计划时间。现在发的、我自己发的、先不发的、已取消的不上日历。
 * `groupId` 把范围限在一个账号组里（日历是当前组的）。
 */
export function listCalendarPublishes({ from = null, to = null, groupId = null } = {}) {
  const lo = from == null ? -8.64e15 : Number(from);
  const hi = to == null ? 8.64e15 : Number(to);
  if (Number.isNaN(lo) || Number.isNaN(hi)) fail("from / to 必须是毫秒时间戳");
  if (lo > hi) fail("from 不能晚于 to");
  const states = Object.keys(CAL_STATE);
  // Drive the calendar from the visible time range even when SQLite prefers the state index.
  const rows = open()
    .prepare(
      `SELECT p.id, p.state, p.error_code, ${PUBLISH_EFFECTIVE_AT} AS at,
              p.work_id, p.cut_id, a.platform, a.handle, a.is_manual, w.title,
              c.title AS cut_title,
              (SELECT COUNT(*) FROM cut c2 WHERE c2.work_id = p.work_id) AS cut_count
         FROM publish p INDEXED BY idx_publish_effective_at
         JOIN account a ON a.id = p.account_id
         JOIN work w ON w.id = p.work_id
         LEFT JOIN cut c ON c.id = p.cut_id
        WHERE ${PUBLISH_EFFECTIVE_AT} BETWEEN ? AND ?
          AND (? IS NULL OR a.group_id = ?)
          AND p.state IN (${states.map(() => "?").join(",")})
          AND COALESCE(p.fallback_reason, '') != 'self_publish'
          AND p.approved_now = 0
        ORDER BY at, p.id
        LIMIT ?`,
    )
    .all(lo, hi, groupId, groupId, ...states, CAL_LIMIT);
  return rows.map((r) => {
    const cal = CAL_STATE[r.state];
    const paused = Boolean(r.is_manual) && (cal === "wait" || cal === "sched");
    return {
      id: r.id,
      state: r.state,
      at: r.at,
      platform: r.platform,
      handle: r.handle,
      workId: r.work_id,
      title: r.title,
      cutId: r.cut_id,
      cutTitle: r.cut_title,
      cutCount: r.cut_count,
      cal,
      calLabel: paused ? "暂停中" : CAL_LABEL[cal],
      paused,
      errorCode: r.error_code ?? null,
    };
  });
}

export function listPublishes({ state = null, platform = null, limit = 100 } = {}) {
  return open()
    .prepare(
      `SELECT p.id, p.state, p.mode, p.visibility, p.external_id, p.external_url,
              p.error_code, p.error_message, p.fallback_reason, p.scheduled_at,
              p.created_at, p.updated_at, a.platform, a.handle, w.title, w.asset_path
         FROM publish p
         JOIN account a ON a.id = p.account_id
         JOIN work w ON w.id = p.work_id
        WHERE (? IS NULL OR p.state = ?)
          AND (? IS NULL OR a.platform = ?)
        ORDER BY p.created_at DESC LIMIT ?`,
    )
    .all(state, state, platform, platform, boundedLimit(limit));
}

/**
 * Queue rows with an optional account-group filter.
 *
 * A run's group is not a column: publish runs point at a publish → account, check runs point at
 * an account directly. Resolving both here keeps `--group` one implementation for CLI, HTTP and
 * any future page instead of three slightly different joins.
 */
export function listRuns({ state = null, limit = 100, groupId = null } = {}) {
  return open()
    .prepare(
      `SELECT r.id, r.kind, r.target_type, r.target_id, r.lane, r.state, r.priority, r.attempts,
              r.run_after, r.lease_until, r.last_error, r.created_at
         FROM run r
         LEFT JOIN publish p ON r.target_type = 'publish' AND p.id = r.target_id
         LEFT JOIN account a ON a.id = COALESCE(p.account_id, CASE WHEN r.target_type = 'account' THEN r.target_id END)
        WHERE (? IS NULL OR r.state = ?)
          AND (? IS NULL OR a.group_id = ?)
        ORDER BY r.created_at DESC LIMIT ?`,
    )
    .all(state, state, groupId, groupId, boundedLimit(limit));
}

export function listEvents({ since = 0, limit = 100 } = {}) {
  const from = Number(since ?? 0);
  if (!Number.isFinite(from) || from < 0) fail("since 必须是毫秒时间戳");
  return open()
    .prepare(
      `SELECT id, type, severity, publish_id, payload_json, created_at
         FROM event WHERE created_at >= ?
        ORDER BY created_at DESC LIMIT ?`,
    )
    .all(from, boundedLimit(limit))
    .map((r) => ({ ...r, payload: r.payload_json ? JSON.parse(r.payload_json) : null }));
}

/** Every capture for one publish, oldest first: the shape a trend line needs. */
export function seriesFor({ publishId }) {
  const conn = open();
  const row = conn.prepare("SELECT id FROM publish WHERE id = ?").get(publishId);
  if (!row) fail(`没有这条发布：${publishId}`);
  return conn
    .prepare(postStorageReady(conn)
      ? `SELECT s.captured_at, s.source, s.status, COALESCE(s.legacy_metrics_json, s.metrics_json) AS metrics_json
           FROM post p JOIN post_snapshot s ON s.post_id = p.id WHERE p.publish_id = ? ORDER BY s.captured_at`
      : "SELECT captured_at, source, status, metrics_json FROM snapshot WHERE publish_id = ? AND json_valid(metrics_json) ORDER BY captured_at")
    .all(publishId)
    .map((s) => ({ at: s.captured_at, source: s.source, status: s.status, metrics: JSON.parse(s.metrics_json) }));
}

// ------------------------------------------------------------------ 通道配对

/** One binding per (channel, user); re-binding the same person just refreshes the timestamp. */
export function bindChannel(channel, externalUserId) {
  const c = requireString(channel, "channel", { max: 32 });
  const uid = requireString(externalUserId, "externalUserId", { max: 200 });
  const existing = open().prepare("SELECT id FROM channel_binding WHERE channel=? AND external_user_id=?").get(c, uid);
  if (existing) {
    open().prepare("UPDATE channel_binding SET paired_at=? WHERE id=?").run(Date.now(), existing.id);
    return { id: existing.id, existed: true, channel: c, externalUserId: uid };
  }
  const id = newId("bind");
  open()
    .prepare("INSERT INTO channel_binding (id, channel, external_user_id, paired_at) VALUES (?,?,?,?)")
    .run(id, c, uid, Date.now());
  return { id, existed: false, channel: c, externalUserId: uid };
}

/** Latest binding for a channel, or null. */
export function getBinding(channel) {
  return open().prepare("SELECT * FROM channel_binding WHERE channel=? ORDER BY paired_at DESC LIMIT 1").get(channel) ?? null;
}

/** 断开通道：只删配对（卡片不再发给这个人）；飞书里的机器人不动。 */
export function unbindChannel(channel) {
  const res = open().prepare("DELETE FROM channel_binding WHERE channel=?").run(channel);
  return { channel, removed: Number(res.changes) };
}

// ------------------------------------------------------------------ 飞书通知设置与发送状态（#311）
//
// 放 meta 表（不改 schema）。settings：往飞书发哪几类、是不是「不用飞书」；delivery：最近一张卡片送没送到。
// 凭证不在这里：app secret 只在 lark-cli 的钥匙串里，这里只有布尔和时间。

export const FEISHU_KINDS = ["confirm", "issue", "daily"];
const FEISHU_DEFAULTS = { kinds: { confirm: true, issue: true, daily: true }, off: false, testSentAt: null };

export function getFeishuSettings() {
  const saved = readMeta("feishu.settings") ?? {};
  return { ...FEISHU_DEFAULTS, ...saved, kinds: { ...FEISHU_DEFAULTS.kinds, ...(saved.kinds ?? {}) } };
}
export function patchFeishuSettings(patch = {}) {
  const cur = getFeishuSettings();
  const next = { ...cur, ...patch, kinds: { ...cur.kinds, ...(patch.kinds ?? {}) } };
  putMeta("feishu.settings", next);
  return next;
}

/** { lastOkAt, failure: { at, reason, eventType } | null }：failure 只在「最近一张没送到」时存在，送到一张就清掉。 */
export const getFeishuDelivery = () => ({ lastOkAt: null, failure: null, ...(readMeta("feishu.delivery") ?? {}) });
export const patchFeishuDelivery = (patch) => {
  const next = { ...getFeishuDelivery(), ...patch };
  putMeta("feishu.delivery", next);
  return next;
};

// ------------------------------------------------------------------ 发布前人确认（#146）
//
// 平台稿生成后停在 pending_confirm。下面这几个函数是**唯一**能把它推进队列的地方，而且都只由
// 人发起的命令调用（publish.approve / now / manual / skip / edit，见 commands.mjs）。
// 调度、队列、重试路径都不会碰 pending_confirm / skipped。
//
// 与 approval.mjs 的区别：那是「签名审批链接」，处理的是已经失败 / 阻塞的平台稿要不要重试；
// 这里是「还没发过的平台稿要不要发」。两者不共用状态集合，命令名也不重叠。

/** 等人拍板的状态：待确认，以及「这支先不发」之后还能再确认的。 */
export const CONFIRMABLE_STATES = ["pending_confirm", "skipped"];

/**
 * 逐条决定的平台：按成片确认时**不会**被带上（ACC-v2-confirm-02），每条由人单独选
 * 按建议时间发 / 现在发 / 我自己发（ACC-v2-confirm-03）。
 */
export const PER_ITEM_PLATFORMS = [TIKTOK_API];

export const isCutConfirmable = (row) => CONFIRMABLE_STATES.includes(row.state) && !(row.state === "skipped" && row.skipped_individually);

/** 「今天 20:00」「明天 09:30」「11-20 20:00」：对人说的时间。 */
export function whenLabel(t, now = Date.now()) {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, "0");
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(d) - day(new Date(now))) / 86400e3);
  const head = diff === 0 ? "今天" : diff === 1 ? "明天" : `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return `${head} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const platformName = (platform) => COPY_LIMITS[copyPlatformOf(platform)]?.label ?? (platform === "shipinhao" ? "视频号" : platform);

const PUBLISH_STATE_COPY = {
  pending_confirm: "还在等确认",
  skipped: "已经先不发了",
  queued: "已经确认过了",
  auto_running: "已经开始发了",
  draft_running: "已经开始发了",
  draft_pending: "已经送到平台草稿箱了",
  notify_pending: "需要在平台上处理",
  published: "已经发出去了",
  published_limited: "已经发出去了",
  failed: "没发出去",
  blocked: "暂时发不了",
  expired: "已超过原定的发布时间",
  canceled: "已经取消了",
};

export function publishStateMessage(row) {
  return `${platformName(row.platform)}这条${PUBLISH_STATE_COPY[row.state] ?? "现在不能继续操作"}`;
}

/**
 * 等确认的平台稿「读出来」的建议时间（ACC-v3-time-03）：已经过去的，按平台规则（每日上限、最小间隔）
 * 顺延到最近的可用时间，并带上原定时间；没过期的原样。不写库——确认时（admit）才把顺延后的时间存下来，
 * 所以确认按钮不会因为时间过期而失败。row 要有 id、state、scheduled_at、account_id、platform。
 */
export function effectiveSchedule(row, now = Date.now(), { confirmedOnly = false } = {}) {
  const at = row.scheduled_at ?? null;
  if (at == null || at > now || !CONFIRMABLE_STATES.includes(row.state)) return { at, originalAt: null, shifted: false };
  const next = nearestAvailable(now + 60e3, takenTimes(row.account_id, row.id, { confirmedOnly }), planRules(row.platform), now);
  return next == null ? { at, originalAt: null, shifted: false } : { at: next, originalAt: at, shifted: true };
}

/**
 * 待确认稿显示发布机实际建议的时间，并优先说明制作机原定时间。
 * 系统排的时间没有「原定」可说：只给顺延后的建议（ACC-user-time-01）。row 还要有 requested_at、time_source。
 */
export function suggestedSchedule(row, now = Date.now()) {
  const requested = row.requested_at;
  const schedule = effectiveSchedule(row, now, { confirmedOnly: requested != null });
  if (timeUnset(row)) return { at: schedule.at, originalAt: null, shifted: false };
  return requested != null && schedule.at !== requested && CONFIRMABLE_STATES.includes(row.state)
    ? { ...schedule, originalAt: requested, shifted: true }
    : schedule;
}

/** 人定了发布时间：来源记成人选的，制作机给的时间不再有效。在改时间的同一事务内调用。 */
export function markPublishTimeChosen(conn, publishId) {
  conn.prepare("UPDATE publish SET requested_at = NULL, time_source = 'user' WHERE id = ?").run(publishId);
}

/** 没人定过时间的稿现在建议排在哪；本来就没有时间的，给最近能用的。 */
const suggestedAtOf = (row, now) => suggestedSchedule(row, now).at ??
  nearestAvailable(now + 60e3, takenTimes(row.account_id, row.id), planRules(row.platform), now);

/** 给人看的发布时间，过期的是顺延后的；还没人定过的不给，页面不显示它，确认时由 at 核对。 */
const shownAtOf = (row, now) => (timeUnset(row) ? null : suggestedSchedule(row, now).at);

/**
 * 「看过的是哪一版」：版本、状态、来源、时间任何一项变了，标记就对不上（ACC-user-time-02）。
 * 格式是 编号:摘要[:当时显示的发布时间]。确认时原样带回来，由命令在事务里核对。
 * 没人定过时间的稿不带显示时间：建议会随当前时刻滚动，带上就永远对不上。row 还要有所属成片的 rev。
 * held：看的时候它自己的时间就已经排不进去。它不拦着别的稿确认；看的时候能排、后来排不进去的才算变了。
 *
 * seen 只用来发现确认前读数变了没有，没有签名，不能当作授权或时间来源的证明：调用方仍要通过原有的命令权限检查；
 * 客户端带回的时间必须在写事务内重新检查是否有效、合不合平台规则、时段有没有被占；
 * 不得凭 seen 放宽发布权限，也不得凭它修改已确认的稿。
 */
const seenMark = (row, shownAt, held) => {
  const facts = [row.rev ?? 0, row.state, timeSourceOf(row), row.scheduled_at ?? null, row.requested_at ?? null, shownAt, ...(held ? ["held"] : [])];
  return `${row.id}:${createHash("sha256").update(JSON.stringify(facts)).digest("hex").slice(0, 12)}${shownAt == null ? "" : `:${shownAt}`}`;
};
/** 有人定过、还没到的时间，现在被已确认的稿占着或撞平台规则。过期的会顺延，不算。 */
const heldNow = (row, now) => CONFIRMABLE_STATES.includes(row.state) && !timeUnset(row) && row.scheduled_at > now
  && Boolean(violationAt(row.scheduled_at, takenTimes(row.account_id, row.id, { confirmedOnly: true }), planRules(row.platform)));
/** 这一行现在的标记。 */
const currentMark = (row, now) => seenMark(row, shownAtOf(row, now), heldNow(row, now));
const SEEN_MARK_RE = /^[^:]+:[0-9a-f]{12}(:\d+)?$/;
const markedId = (mark) => mark.split(":")[0];

/**
 * 标记和现在是不是还一致。过期的稿每次读都从当前时刻重新顺延，逐毫秒比永远不同；
 * 所以看「当时显示的那个时间」现在还能不能用：能用就按它发，已经过去或被占了才算变了。
 * whole：整批确认，看的时候能排、现在排不进去的也算变了；单条的由时段校验直接说明原因。
 */
function matchesSeen(row, mark, now, whole = false) {
  const shown = mark.split(":")[2];
  const shownAt = shown == null ? null : Number(shown);
  if (mark !== seenMark(row, shownAt, true) && (mark !== seenMark(row, shownAt, false) || (whole && heldNow(row, now)))) return false;
  if (timeUnset(row) || row.scheduled_at == null) return shownAt == null;
  if (row.scheduled_at > now) return shownAt === row.scheduled_at;
  return shownAt > now && !violationAt(shownAt, takenTimes(row.account_id, row.id, { confirmedOnly: true }), planRules(row.platform));
}

/**
 * 读数里关于时间来源的部分：作品页、今天页、成片面板用同一份。等确认的稿才带核对标记。
 * now 要和同一行显示的时间用同一个，标记里的时间才是人看到的那个。
 */
export function timeView(row, now = Date.now()) {
  return {
    timeSource: timeSourceOf(row),
    ...(timeUnset(row) ? { suggestedAt: suggestedAtOf(row, now) } : {}),
    ...(CONFIRMABLE_STATES.includes(row.state) ? { seen: currentMark(row, now) } : {}),
  };
}

const coded = (code, message, extra = {}) => Object.assign(new Error(message), { code }, extra);

/** groupViolations() 的一条说成人话，改期和确认共用。 */
export const violationText = (v, { at, rules }, now) => v.code === "E_TIME_PAST" ? `${whenLabel(at, now)} 已经过去了`
  : v.code === "plan_daily_cap" ? `那天已经排了 ${v.count} 条，每日上限 ${rules.dailyCap} 条`
  : `和${whenLabel(v.conflictAt, now)}那条隔得太近，最小间隔 ${rules.minGapMinutes} 分钟`;

/** 确认时只检查已占用的时段；建议时间已过时仍按 ACC-v3-time-03 顺延。 */
function approvalSlot(row, now, immediate, { nextAvailable = false } = {}) {
  if (immediate && row.account_state === "banned") {
    return { block: { code: "account_unusable", reason: accountUnusableReason({ platform: row.platform, display_name: row.display_name, handle: row.handle, state: row.account_state }), nextAt: null } };
  }
  if (nextAvailable) {
    const taken = takenTimes(row.account_id, row.id, { confirmedOnly: true });
    const at = nearestAvailable(now + 60e3, taken, planRules(row.platform), now);
    if (at == null) return { block: { code: "plan_slot_unavailable", reason: `这个${platformName(row.platform)}账号近期没有可用时间`, nextAt: null } };
    return { schedule: { at, shifted: at !== row.scheduled_at, originalAt: row.scheduled_at ?? null } };
  }
  const schedule = immediate ? { at: now } : effectiveSchedule(row, now, { confirmedOnly: true });
  if (schedule.at == null || schedule.shifted) return { schedule };

  const at = Math.max(schedule.at, now);
  const rules = planRules(row.platform);
  const slots = takenSlots(row.account_id, row.id, { confirmedOnly: true });
  const taken = slots.map((s) => s.t);
  const v = violationAt(at, taken, rules);
  if (!v) return { schedule };
  const nextAt = nearestAvailable(at, taken, rules, now);
  const by = blockingSlot(v, at, slots);
  const byInfo = by && { publishId: by.publishId, workId: by.workId, workTitle: by.workTitle, cutId: by.cutId, cutTitle: by.cutTitle, state: by.state, at: by.t, label: `《${clip(by.workTitle)}》的${by.cutTitle ?? "成片"}` };
  const name = platformName(row.platform);
  const tail = nextAt != null ? `最早${whenLabel(nextAt, now)}` : "近期没有可用时间";
  const reason =
    v.reason === "daily_cap"
      ? `这个${name}账号${immediate ? "今天" : "那天"}已经排了 ${v.count} 条，每日上限 ${rules.dailyCap} 条${byInfo ? `，最近的是${slotText(byInfo, now)}` : ""}。${tail}`
      : `这个${name}账号${byInfo ? slotText(byInfo, now) : `${whenLabel(v.conflictAt, now)}有一条`}，要隔 ${rules.minGapMinutes} 分钟。${tail}`;
  return { block: { code: v.reason === "daily_cap" ? "plan_daily_cap" : "plan_min_gap", reason, nextAt, ...(byInfo ? { by: byInfo } : {}) } };
}

const clip = (t, n = 20) => { const a = [...String(t ?? "")]; return a.length > n ? `${a.slice(0, n).join("")}…` : a.join(""); };

/** 「今天 03:46 刚发了《作品名》的中文横屏」：把挡住的那条写成人话，作品名超过 20 个字截断。 */
function slotText(by, now) {
  const when = whenLabel(by.at, now);
  const what = by.label;
  if (by.state === "published" || by.state === "published_limited") return `${when} ${now - by.at < 2 * 3600e3 ? "刚发了" : "发了"}${what}`;
  if (by.at <= now) return `${when} 正在发${what}`;
  return `已确认 ${when} 发${what}`;
}

/**
 * 点了现在发 / 按时间发却被挡住：记一笔（状态不变），让原因留在行上。
 * 读的时候按当时的规则重算，所以挡住它的那条变了、时段空出来了，这一行就恢复。
 */
function recordSlotBlock(row, err) {
  try {
    emit({
      type: "publish.slot_blocked",
      publishId: row.id,
      payload: { immediate: err.immediate !== false, scheduledAt: row.scheduled_at ?? null, reason: err.reason, nextAt: err.suggestedAt ?? err.nextAt ?? null },
    });
  } catch (error) {
    process.emitWarning(`没有记录发布时段冲突 ${row.id}：${error.message}`);
  }
}

/**
 * 这些等确认的平台稿里，用户点过「现在发 / 按时间发」、至今仍被挡住的：{ [id]: { reason, nextAt, immediate, code, by } }。
 * 改了时间（scheduled_at 变了）、已确认、或规则现在放行了，就不再出现。
 */
const nowBlockField = (id, state) => {
  const b = CONFIRMABLE_STATES.includes(state) ? slotBlocks([id])[id] : null;
  return b ? { nowBlock: b } : {};
};

export function slotBlocks(ids, now = Date.now()) {
  const out = {};
  if (!ids.length) return out;
  const conn = open();
  for (const id of ids) {
    const ev = conn.prepare("SELECT payload_json FROM event WHERE publish_id = ? AND type = 'publish.slot_blocked' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(id);
    if (!ev) continue;
    const row = confirmRows("p.id = ?", id)[0];
    if (!row || !CONFIRMABLE_STATES.includes(row.state)) continue;
    const marker = asObj(ev.payload_json);
    if ((marker.scheduledAt ?? null) !== (row.scheduled_at ?? null)) continue;
    const immediate = marker.immediate !== false;
    const { block } = approvalSlot(row, now, immediate);
    if (block) out[id] = { ...block, immediate };
  }
  return out;
}

const confirmRows = (where, ...params) =>
  open()
    .prepare(
      `SELECT p.id, p.state, p.mode, p.visibility, p.scheduled_at, p.requested_at, p.time_source, p.account_id, p.work_id, p.cut_id, p.overrides_json, p.error_code, p.skipped_individually,
              COALESCE(c.rev, 0) AS rev, c.title AS cut_title, a.platform, a.handle, a.display_name, a.removed_at, a.credential_ref, a.state AS account_state,
              CASE WHEN a.removed_at IS NOT NULL AND p.state = 'canceled' THEN (
                SELECT CASE WHEN json_extract(e.payload_json, '$.reason') = '${ACCOUNT_REMOVED_REASON}'
                            THEN json_extract(e.payload_json, '$.from') END
                FROM event e WHERE e.publish_id = p.id AND e.type = 'publish.state_changed'
                  AND json_extract(e.payload_json, '$.to') = 'canceled'
                ORDER BY e.rowid DESC LIMIT 1
              ) END AS removed_from
         FROM publish p JOIN account a ON a.id = p.account_id LEFT JOIN cut c ON c.id = p.cut_id
        WHERE ${where}
        ORDER BY p.created_at, p.id`,
    )
    .all(...params);

function requireCut(cutId) {
  const cut = open().prepare("SELECT id, work_id, title FROM cut WHERE id = ?").get(cutId);
  if (!cut) fail(`没有这支成片：${cutId}（到作品页看有哪些成片）`, "vk work show <作品 id>");
  return cut;
}

function requireConfirmRow(publishId) {
  const row = confirmRows("p.id = ?", publishId)[0];
  if (!row) fail(`没有这条平台稿：${publishId}`);
  return row;
}

function requireConfirmable(publishId, { acceptQueued = false } = {}) {
  const row = requireConfirmRow(publishId);
  if (row.removed_at != null) fail(`${label(row)} 已从账号组移除，这条平台稿不能再确认（${row.id}）`);
  if (!CONFIRMABLE_STATES.includes(row.state) && !(acceptQueued && row.state === "queued")) {
    fail(`${publishStateMessage(row)}，不在等确认`);
  }
  return row;
}

const label = (r) => `${r.platform} ${r.display_name || handleLabel(r.handle)}`;

const asObj = (json) => {
  try {
    const v = json ? JSON.parse(json) : {};
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
};

export function tiktokDisclosureProblem(settings, privacyLevel = settings.privacy_level) {
  if (settings.commercial_content !== true) return null;
  if (settings.brand_organic_toggle !== true && settings.brand_content_toggle !== true) {
    return "开启商业内容后，请至少选择自有品牌或付费合作。";
  }
  if (settings.brand_content_toggle === true && privacyLevel === "SELF_ONLY") {
    return "付费合作不能设为仅自己可见。";
  }
  return null;
}

/** 直发前必须选隐私级别并完成商业内容披露，选项是否可用由适配器对照 creator_info。 */
export function missingPlatformSettings(row) {
  if (row.platform !== TIKTOK_API) return null;
  const o = asObj(row.overrides_json);
  if (o.draft === true || row.mode === "draft") return null;
  const problem = tiktokDisclosureProblem(o.tiktok ?? {});
  if (problem) return problem;
  if (typeof o.tiktok?.privacy_level === "string" && o.tiktok.privacy_level) return null;
  return `TikTok 发布前要先选隐私级别，没选不会发：在这条的详情里选一个隐私级别（可选项以 TikTok 返回为准），想送草稿箱就选草稿箱`;
}

/**
 * 一条待确认平台稿的阻断或提醒：每次读取时现算，不存库。
 * blocksConfirm 为 false 的项目只提示，文案问题另带 field。
 */
export function blockersFor({ id, platform, accountId = null, accountState, lastOkAt = null, copy }, preflightDraft) {
  const name = platformName(platform);
  const out = copyBlockers(platform, copy);
  const preflight = preflightDraft?.({ id, platform });
  if (preflight) out.push(preflight);
  if (accountState === "banned") out.push({ code: "account_banned", blocksConfirm: true, message: `${name}账号被平台封禁`, nextStep: "换号或申诉解封", accountId });
  else if (accountState === "expired") {
    // 退出登录和从没登录过都会清掉 last_ok_at：这种叫「还没登录」，登录过又掉线的叫「登录过期」。
    const code = lastOkAt == null ? "account_logged_out" : "account_expired";
    const message = lastOkAt == null ? `${name}账号还没登录` : `${name}登录过期了`;
    out.push({ code, blocksConfirm: false, message, nextStep: "重新登录", accountId });
  }
  return out;
}

/** 按平台稿 id 现算 blockers：{ [id]: blockers[] }。今天页、飞书卡片和确认命令共用这一份。 */
export function publishBlockers(ids, preflightDraft) {
  const out = {};
  if (!ids.length) return out;
  const rows = open()
    .prepare(
      `SELECT p.id, p.state, p.overrides_json, p.account_id, a.platform, a.state AS account_state, a.last_ok_at, v.meta_json AS version_meta, c.title AS cut_title, w.title AS work_title, w.meta_json AS work_meta
         FROM publish p JOIN account a ON a.id = p.account_id JOIN work w ON w.id = p.work_id
         LEFT JOIN cut c ON c.id = p.cut_id LEFT JOIN cut_version v ON v.id = p.version_id
        WHERE p.id IN (${ids.map(() => "?").join(",")})`,
    )
    .all(...ids);
  for (const r of rows) {
    const copy = effectiveCopyOfRow(r);
    out[r.id] = CONFIRMABLE_STATES.includes(r.state) ? blockersFor({ id: r.id, platform: r.platform, accountId: r.account_id, accountState: r.account_state, lastOkAt: r.last_ok_at, copy }, preflightDraft) : [];
  }
  return out;
}

/**
 * 把一批带问题的平台稿合并成「谁要先处理什么，共几条」的短句（投递回报、发布机通知、飞书卡片共用）。
 * rows: [{ platform, blockers: [{ code }] }]。同一个原因下平台只列一次，条数是带这个原因的平台稿数。
 */
const PLATFORM_ORDER = ["xiaohongshu", "douyin", "shipinhao", "bilibili", "tiktok", "tiktok-api", "youtube"];
export function blockedSentences(rows) {
  const kinds = [
    [(b) => b.code === "copy_too_long", "的文案要先改短"],
    [(b) => b.code === "preflight_failed", "的文案要先改"],
    [(b) => b.code === "account_banned", "的账号被封禁，要先换号或申诉"],
  ];
  const out = [];
  for (const [pick, tail] of kinds) {
    const hit = rows.filter((r) => (r.blockers ?? []).some(pick));
    // 平台按面板上的固定顺序列，不随入库顺序变。
    const rank = (platform) => { const i = PLATFORM_ORDER.indexOf(platform); return i === -1 ? PLATFORM_ORDER.length : i; };
    const names = [...new Set([...hit].sort((a, b) => rank(a.platform) - rank(b.platform)).map((r) => platformName(r.platform)))];
    if (hit.length) out.push(`${names.join("、")}${tail}，共 ${hit.length} 条`);
  }
  return out;
}

export const confirmationBlockers = (items = []) => items.filter((b) => b.blocksConfirm !== false);

const blockedText = (blockers) => `${blockers.map((b) => b.message).join("；")}（${blockers.map((b) => b.nextStep).join("；")}）`;
const blockedItem = (r, blockers) => ({
  publishId: r.id, platform: r.platform, handle: r.handle, blockers,
  reason: blockers.map((b) => b.message).join("；"), nextStep: blockers.map((b) => b.nextStep).join("；"),
});
const blockedReason = ({ platform, reason }) => {
  const name = platformName(platform);
  const detail = reason.startsWith(name) ? reason.slice(name.length).replace(/^[:：\s]+/u, "") : reason;
  return `${name}：${detail}`;
};

/** 人确认了：进队列，按建议时间（或现在）发。mode=manual 的只记跟踪，不排 run。 */
function admit(row, { now, immediate, schedule }) {
  const missing = missingPlatformSettings(row);
  if (missing) fail(missing);
  const { at, shifted, originalAt, chosen = false } = schedule;
  const reason = immediate ? "approved_now_by_operator" : "approved_by_operator";
  const patch = immediate || shifted || chosen ? { scheduled_at: at } : {};
  if (chosen) Object.assign(patch, { time_source: "user", requested_at: null });
  const overridesJson = overridesForState(row.overrides_json, row.state);
  if (overridesJson !== row.overrides_json) patch.overrides_json = overridesJson;
  if (row.skipped_individually) patch.skipped_individually = 0;
  if ([MISSED_WHILE_LOGGED_OUT, SHIPINHAO_PUBLIC_RECONFIRM, TIKTOK_APP_RECONFIRM].includes(row.error_code)) {
    Object.assign(patch, { error_code: null, error_message: null });
  }
  if (INTERNATIONAL_SUBMISSION_PLATFORMS.includes(row.platform) &&
      (publishSubmissionLedger(row.platform).hasPublishClick(row.id) || row.error_code === "result_unconfirmed")) {
    const message = intlReviewMessage(row.platform);
    transitionPublish(row.id, "notify_pending", {
      reason: "result_unconfirmed",
      patch: { approved_now: 0, error_code: "result_unconfirmed", error_message: message },
    });
    return { publishId: row.id, platform: row.platform, handle: row.handle, state: "notify_pending",
      scheduledAt: row.scheduled_at, runAfter: null, runId: null };
  }
  if (row.platform === "shipinhao" && row.mode === "draft") patch.mode = "auto";
  transitionPublish(row.id, "queued", { reason, patch });
  const runAfter = at > now ? at : null;
  const runId = row.mode === "manual" ? null : queuePublish({ id: row.id, account_id: row.account_id }, { runAfter });
  return {
    publishId: row.id,
    platform: row.platform,
    handle: row.handle,
    state: "queued",
    scheduledAt: at,
    ...(row.account_state === "expired" ? { waitingForLogin: true } : {}),
    ...(shifted ? { originalAt, shifted: true } : {}),
    runAfter,
    runId,
  };
}

const activeTransactions = new WeakSet();

export function inTransaction(fn, { immediate = false } = {}) {
  const conn = open();
  conn.exec(immediate ? "BEGIN IMMEDIATE" : "BEGIN");
  activeTransactions.add(conn);
  try {
    const out = fn();
    conn.exec("COMMIT");
    return out;
  } catch (err) {
    conn.exec("ROLLBACK");
    throw err;
  } finally {
    activeTransactions.delete(conn);
  }
}

const CONFIRM_WAIT_MS = 500;
const sqliteBusy = (err) => err?.code === "ERR_SQLITE_ERROR" && (err.errcode & 0xff) === 5;
const busyPublish = (cause) => coded("publish_busy", "发布机正忙，这次什么都没排，请再点一次", { cause });

/** 只在 BEGIN IMMEDIATE 时等锁。嵌套操作由外层事务提交或回滚。 */
export function withPublishWriteLock(fn, waitMs) {
  if (types.isAsyncFunction(fn) || types.isGeneratorFunction(fn)) throw new TypeError("发布写事务只接受同步操作");
  if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 5000) throw new RangeError("无效的发布写锁等待时间");
  const conn = open();
  const run = () => {
    const result = fn();
    if (typeof result?.then === "function") throw new TypeError("发布写事务只接受同步操作");
    return result;
  };
  if (activeTransactions.has(conn) || conn.isTransaction) return run();

  const { timeout } = conn.prepare("PRAGMA busy_timeout").get();
  conn.exec(`PRAGMA busy_timeout = ${waitMs}`);
  let begun = false;
  try {
    try {
      conn.exec("BEGIN IMMEDIATE");
      begun = true;
      activeTransactions.add(conn);
    } finally {
      conn.exec(`PRAGMA busy_timeout = ${timeout}`);
    }
    const result = run();
    conn.exec("COMMIT");
    return result;
  } catch (err) {
    if (begun) {
      try {
        conn.exec("ROLLBACK");
      } catch (rollbackError) {
        throw coded("publish_outcome_unknown", "发布结果暂时无法确认，请先刷新核对后再操作", {
          cause: new AggregateError([err, rollbackError]),
        });
      }
    }
    throw sqliteBusy(err) ? busyPublish(err) : err;
  } finally {
    activeTransactions.delete(conn);
  }
}

function cancelQueuedPublishRuns(conn, publishId) {
  conn.prepare("UPDATE run SET state = 'canceled' WHERE kind = 'publish' AND target_type = 'publish' AND target_id = ? AND state = 'queued'").run(publishId);
}

const TIKTOK_APP_REVISION = "tiktok.app_credentials_revision";
export const tiktokAppRevision = () => readMeta(TIKTOK_APP_REVISION);
const tiktokSubmissionKey = (publishId) => `tiktok.submission.${publishId}`;
export const hasTikTokSubmission = (publishId) => readMeta(tiktokSubmissionKey(publishId)) === true;

export function recordTikTokSubmission(publishId, submitted) {
  if (submitted) putMeta(tiktokSubmissionKey(publishId), true);
  else open().prepare("DELETE FROM meta WHERE key = ?").run(tiktokSubmissionKey(publishId));
}

const intlReviewMessage = (platform) =>
  `${platformName(platform)} 可能已收到这条稿。请先到平台核对发布结果，系统不会自动重发。`;
const intlExecutionKey = (id) => `publish.execution.${id}`;
const latestRunningEvent = (id) => open().prepare(
  `SELECT rowid FROM event WHERE publish_id=? AND type='publish.state_changed'
    AND json_extract(payload_json, '$.to') IN ('auto_running', 'draft_running') ORDER BY rowid DESC LIMIT 1`,
).get(id)?.rowid ?? null;

export function recordInternationalExecution(run, { claim = false, running = false } = {}) {
  const key = intlExecutionKey(run.target_id);
  const previous = claim ? null : readMeta(key);
  if (!claim && previous?.runId !== run.id) return;
  putMeta(key, {
    runId: run.id,
    claimedAt: claim ? run.heartbeat_at : previous.claimedAt,
    attempts: run.attempts,
    heartbeat: run.heartbeat_at,
    runningEvent: claim || running ? latestRunningEvent(run.target_id) : previous.runningEvent,
  });
}

export function matchesInternationalExecution(run, event = latestRunningEvent(run.target_id)) {
  const mark = readMeta(intlExecutionKey(run.target_id));
  return mark?.runId === run.id && mark.attempts === run.attempts &&
    mark.heartbeat === run.heartbeat_at && mark.runningEvent === event;
}

/** Recheck each eligible row on every startup, including after a downgrade and re-upgrade. */
export function migrateInternationalSubmissions() {
  const conn = open();
  return inTransaction(() => {
    const rows = conn.prepare(
      `SELECT p.id, p.state, p.error_code, a.platform,
              (SELECT MAX(e.rowid) FROM event e WHERE e.publish_id=p.id AND e.type='publish.state_changed'
                AND json_extract(e.payload_json, '$.to') IN ('auto_running','draft_running')) AS started,
              (SELECT MAX(e.rowid) FROM event e WHERE e.publish_id=p.id AND e.type='publish.state_changed'
                AND json_extract(e.payload_json, '$.reason')='manual_retry') AS manual_retry
         FROM publish p JOIN account a ON a.id=p.account_id
        WHERE a.platform IN (SELECT value FROM json_each(?))
          AND p.state IN ('queued','auto_running','draft_running','failed')`,
    ).all(JSON.stringify(INTERNATIONAL_SUBMISSION_PLATFORMS));
    const latestRun = conn.prepare(
      `SELECT * FROM run WHERE kind='publish' AND target_type='publish' AND target_id=?
        ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    );
    const stopRuns = conn.prepare(
      `UPDATE run SET state='canceled', lease_until=NULL, last_error=?
        WHERE kind='publish' AND target_type='publish' AND target_id=? AND state IN ('queued','running')`,
    );
    for (const row of rows) {
      const ledger = publishSubmissionLedger(row.platform);
      const submission = ledger.read(row.id);
      if (row.state === "failed" && (row.error_code === "result_unconfirmed" ||
          ![null, "timeout", "unknown", "network_unreachable", "flaky_ui"].includes(row.error_code))) continue;
      const running = ["auto_running", "draft_running"].includes(row.state);
      if (!submission && !running && (!row.started || row.started < row.manual_retry || row.error_code === "quota")) continue;

      const run = latestRun.get(row.id);
      if (submission && row.state !== "failed") {
        // A restarted daemon can recover an interrupted submission before the old lease's deadline.
        if (run?.state === "running") conn.prepare("UPDATE run SET lease_until=0 WHERE id=?").run(run.id);
        continue;
      }
      if (!submission && run && matchesInternationalExecution(run, row.started)) continue;
      const message = intlReviewMessage(row.platform);
      if (row.state === "failed") {
        conn.prepare("UPDATE publish SET error_code='result_unconfirmed', error_message=?, updated_at=? WHERE id=?")
          .run(message, Date.now(), row.id);
        emit({ type: "publish.attempt_failed", severity: "warn", publishId: row.id,
          payload: { error_code: "result_unconfirmed", message } });
      } else {
        transitionPublish(row.id, "notify_pending", {
          reason: "result_unconfirmed",
          patch: { error_code: "result_unconfirmed", error_message: message },
        });
      }
      stopRuns.run(message, row.id);
    }
  }, { immediate: true });
}

function tiktokRotationRows(conn) {
  return conn.prepare(
    `SELECT p.id, p.state, p.external_id, p.error_code, p.overrides_json, m.value = 'true' AS submitted,
            EXISTS (SELECT 1 FROM run r WHERE r.target_type = 'publish' AND r.target_id = p.id
                    AND r.kind = 'publish' AND (r.attempts > 0 OR r.last_error IS NOT NULL)) AS attempted,
            EXISTS (SELECT 1 FROM event e WHERE e.publish_id = p.id AND e.type = 'publish.state_changed'
                    AND json_extract(e.payload_json, '$.to') IN ('auto_running', 'draft_running')) AS started
       FROM publish p JOIN account a ON a.id = p.account_id
       LEFT JOIN meta m ON m.key = 'tiktok.submission.' || p.id
      WHERE a.platform = 'tiktok-api' AND (p.state IN ('queued', 'auto_running', 'draft_running')
        OR (p.state = 'failed' AND p.error_code IN ('timeout', 'unknown', 'network_unreachable')))`,
  ).all().filter((row) => row.state !== "failed" || row.started);
}

function tiktokRotationImpact(conn, rows) {
  return {
    accounts: conn.prepare("SELECT count(*) AS n FROM account WHERE platform = 'tiktok-api' AND removed_at IS NULL AND credential_ref IS NOT NULL").get().n,
    publishes: rows.length,
    uncertain: rows.filter(tiktokUncertain).length,
  };
}

function tiktokUncertain(row) {
  return row.state !== "queued" || row.external_id != null || row.submitted ||
    row.error_code === "result_unconfirmed" || (row.attempted && row.started);
}

export function tiktokCredentialImpact() {
  const conn = open();
  return tiktokRotationImpact(conn, tiktokRotationRows(conn));
}

/** The revision activates the staged file only when the queue and accounts have committed. */
export function rotateTikTokCredentials({ stage, isBusy, expectedImpact }) {
  const conn = open();
  return inTransaction(() => {
    const busy = conn.prepare(
      `SELECT 1 FROM run r
       LEFT JOIN publish p ON r.target_type = 'publish' AND p.id = r.target_id
       JOIN account a ON a.id = COALESCE(p.account_id, CASE WHEN r.target_type = 'account' THEN r.target_id END, r.lane)
       WHERE r.state = 'running' AND a.platform = 'tiktok-api' AND r.kind IN ('publish', 'check')
       LIMIT 1`,
    ).get();
    const rows = tiktokRotationRows(conn);
    if (busy || isBusy() || rows.some((row) => ["auto_running", "draft_running"].includes(row.state) && !row.attempted)) {
      throw coded("tiktok_credentials_busy", "TikTok 有正在运行的发布、授权或续期。请等它完成后再更换应用凭证。");
    }
    const impact = tiktokRotationImpact(conn, rows);
    if (expectedImpact != null && expectedImpact !== JSON.stringify(impact)) {
      throw coded("tiktok_credentials_impact_changed", "受影响的账号或稿件数量变了。请核对新数量后再保存。");
    }
    const revision = newId("app");
    stage(revision);
    for (const row of rows) {
      cancelQueuedPublishRuns(conn, row.id);
      if (tiktokUncertain(row)) {
        transitionPublish(row.id, "notify_pending", {
          reason: "result_unconfirmed",
          patch: { approved_now: 0, error_code: "result_unconfirmed", error_message: "TikTok 可能已收到这条稿。请先到 TikTok 核对作品和草稿箱；系统不会自动重发。" },
        });
        continue;
      }
      const overrides = asObj(overridesForState(row.overrides_json, "pending_confirm"));
      if (overrides.tiktok) delete overrides.tiktok.privacy_level;
      transitionPublish(row.id, "pending_confirm", {
        reason: TIKTOK_APP_RECONFIRM,
        patch: {
          approved_now: 0,
          error_code: TIKTOK_APP_RECONFIRM,
          error_message: "TikTok 应用凭证已更换。请先重新授权，再检查发布设置并确认。",
          overrides_json: JSON.stringify(overrides),
        },
      });
    }
    conn.prepare(
      `UPDATE account SET credential_ref = NULL, expires_at = NULL,
          state = CASE WHEN state = 'banned' OR removed_at IS NOT NULL THEN state ELSE 'expired' END
        WHERE platform = 'tiktok-api' AND credential_ref IS NOT NULL`,
    ).run();
    putMeta(TIKTOK_APP_REVISION, revision);
    return { revision, impact };
  }, { immediate: true });
}

/** 旧视频号稿的授权只覆盖草稿，不能用作公开发布授权。 */
export function migrateShipinhaoDrafts(publishId = null) {
  const conn = open();
  return inTransaction(() => {
    const rows = conn.prepare(
      `SELECT p.id, p.state, p.overrides_json FROM publish p JOIN account a ON a.id = p.account_id
        WHERE a.platform = 'shipinhao' AND p.mode = 'draft' AND p.state IN ('queued', 'draft_running')
          AND (? IS NULL OR p.id = ?)`,
    ).all(publishId, publishId);
    for (const row of rows) {
      if (row.state === "queued") {
        transitionPublish(row.id, "pending_confirm", {
          reason: SHIPINHAO_PUBLIC_RECONFIRM,
          patch: {
            approved_now: 0,
            error_code: SHIPINHAO_PUBLIC_RECONFIRM,
            error_message: "以前只存草稿，现在会公开发布，请重新确认",
            overrides_json: overridesForState(row.overrides_json, "pending_confirm"),
          },
        });
      } else {
        transitionPublish(row.id, "notify_pending", {
          reason: "result_unconfirmed",
          patch: {
            error_code: "result_unconfirmed",
            error_message: "旧版可能已把这条送到视频号草稿箱。请到视频号助手核对视频和草稿箱，再决定怎么处理。",
          },
        });
      }
      cancelQueuedPublishRuns(conn, row.id);
    }
  }, { immediate: true });
}

/** The account and its overdue jobs become runnable in the same transaction. */
function rescheduleAfterRelogin(account, now) {
  const conn = open();
  const overdue = conn.prepare(
    `SELECT p.id, p.overrides_json, r.id AS run_id, r.run_after, COALESCE(p.scheduled_at, r.run_after, r.created_at) AS at
       FROM publish p JOIN run r ON r.target_id = p.id
      WHERE p.account_id = ? AND p.state = 'queued'
        AND r.kind = 'publish' AND r.target_type = 'publish' AND r.state = 'queued'
        AND COALESCE(p.scheduled_at, r.run_after, r.created_at) <= ?
      ORDER BY at, p.created_at, p.id`,
  ).all(account.id, now);
  if (!overdue.length) return;

  const rules = planRules(account.platform);
  const moving = new Set(overdue.map((row) => row.id));
  const taken = takenSlots(account.id, "", { confirmedOnly: true }).filter((slot) => !moving.has(slot.publishId)).map((slot) => slot.t);
  const movePublish = conn.prepare("UPDATE publish SET scheduled_at = ?, updated_at = ? WHERE id = ?");
  const moveRun = conn.prepare("UPDATE run SET run_after = ? WHERE id = ?");
  let earliest = now;
  for (const row of overdue) {
    if (now - row.at > 24 * 3600e3) {
      const message = `原定 ${whenLabel(row.at, now)} 发，因为没登录错过了。还要发的话再确认一次`;
      transitionPublish(row.id, "pending_confirm", {
        reason: MISSED_WHILE_LOGGED_OUT,
        patch: {
          scheduled_at: row.at,
          approved_now: 0,
          error_code: MISSED_WHILE_LOGGED_OUT,
          error_message: message,
          overrides_json: overridesForState(row.overrides_json, "pending_confirm"),
        },
      });
      cancelQueuedPublishRuns(conn, row.id);
      continue;
    }
    const from = Math.max(earliest, row.run_after ?? 0);
    // nearestAvailable is strictly later than its lower bound. Use that to search only forward.
    const at = nearestAvailable(from, taken, rules, from - 1);
    if (at == null) throw new Error("找不到重新登录后的可用发布时间，请检查发布方案");
    movePublish.run(at, now, row.id);
    moveRun.run(at, row.run_id);
    taken.push(at);
    earliest = at + rules.minGapMs;
  }
}

export function recordConfirmedPublish(row, { reason, patch, collectAt }) {
  return inTransaction(() => {
    transitionPublish(row.id, "published", { reason, patch });
    if (collectAt) queueCollect(row.id, row.account_id, { runAfter: collectAt });
  });
}

export function requeuePublish(row, patch, clearSubmission) {
  return inTransaction(() => {
    const current = getPublish(row.id);
    if (current?.state === "queued") return false;
    if (current?.state !== row.state || current.updated_at !== row.updated_at ||
        current.error_code !== row.error_code) {
      throw coded("publish_changed", "这条稿的状态已经变了，请刷新后查看");
    }
    transitionPublish(row.id, "queued", { reason: "manual_retry", patch });
    clearSubmission?.();
    queuePublish(row);
    return true;
  }, { immediate: true });
}

export function dropPublish({ publishId }) {
  return inTransaction(() => {
    const row = getPublish(publishId);
    if (!row) fail(`没有这条发布：${publishId}`);
    if (["auto_running", "draft_running"].includes(row.state)) throw coded("not_droppable", "正在发，停不下来了");
    if (!legacyDirectPublishDraft(row) && row.state !== "queued" && !resultUnconfirmed(row) && !DROPPABLE_PUBLISH_STATES.has(row.state)) {
      throw coded("not_droppable", `${publishStateMessage(row)}，不能选「不发了」`);
    }
    transitionPublish(publishId, "canceled", { reason: "你选了不发了" });
    cancelQueuedPublishRuns(open(), publishId);
    return { publishId, state: "canceled" };
  });
}

export function settleWork({ workId }) {
  const conn = open();
  return inTransaction(() => {
    if (!getWork(workId)) throw coded("work_not_found", `没有这个作品：${workId}`);
    const canceled = [];
    const editsCleared = [];
    const running = [];
    const published = [];
    for (const row of workPublishRows(workId)) {
      if (row.state === "auto_running" || row.state === "draft_running") {
        running.push({ publishId: row.id, platform: row.platform, message: `${platformName(row.platform)}正在发，没收` });
      } else if (PUBLISHED_STATES.has(row.state)) {
        published.push(row.id);
        if (!discardPendingEdit(row).already) editsCleared.push(row.id);
      } else if (PUBLISH_TRANSITIONS[row.state]?.includes("canceled")) {
        transitionPublish(row.id, "canceled", { reason: "你标了这个作品都处理完了" });
        if (row.state === "queued") cancelQueuedPublishRuns(conn, row.id);
        canceled.push(row.id);
      }
    }
    emit({
      type: "work.settled",
      payload: { workId, canceled, editsCleared, running: running.map((row) => row.publishId), published },
    });
    return { canceled, editsCleared, running };
  }, { immediate: true });
}

export function restorePublish({ publishId }, preflightDraft) {
  const conn = open();
  return inTransaction(() => {
    const row = getPublish(publishId);
    if (!row) throw coded("publish_not_found", `没有这条平台稿：${publishId}`);
    if (!getAccount(row.account_id)) throw coded("account_removed", "这个账号已经移除，重新接入后再发");
    if (row.state !== "canceled") throw coded("not_restorable", `${publishStateMessage(row)}，现在不能恢复为待确认`);
    if (hasPublishedRecord(conn, row)) {
      throw coded("publish_already_sent", `${platformName(row.platform)}这条稿有已发出的记录，不能恢复为待确认`);
    }
    transitionPublish(publishId, "pending_confirm", {
      reason: RESTORED_BY_OPERATOR,
      patch: {
        error_code: INTERNATIONAL_SUBMISSION_PLATFORMS.includes(row.platform) && row.error_code === "result_unconfirmed"
          ? row.error_code : null,
        error_message: INTERNATIONAL_SUBMISSION_PLATFORMS.includes(row.platform) && row.error_code === "result_unconfirmed"
          ? row.error_message : null,
        approved_now: 0, fallback_reason: null, skipped_individually: 0,
      },
    });
    const reconfirmReason = row.error_code === "result_unconfirmed" ? restoredReviewMessage(row.platform) : null;
    return {
      publishId, state: "pending_confirm",
      blockers: publishBlockers([publishId], preflightDraft)[publishId],
      ...(reconfirmReason ? { reconfirmReason } : {}),
    };
  }, { immediate: true });
}

/** 今天只展示人点过「不发了」的稿，账号换版等自动取消仍从作品查。 */
export function listDroppedPublishes(groupId) {
  const conn = open();
  return conn.prepare(
    `SELECT p.id, p.work_id AS workId, p.cut_id AS cutId, p.external_id, p.external_url, p.published_at,
            a.platform, w.title AS workTitle, (${droppedAtSql}) AS droppedAt
       FROM publish p JOIN account a ON a.id = p.account_id JOIN work w ON w.id = p.work_id
      WHERE p.state = 'canceled' AND a.removed_at IS NULL AND (? IS NULL OR a.group_id = ?)
     ORDER BY droppedAt DESC, p.id`,
  ).all(groupId, groupId).filter((row) => row.droppedAt != null).map((row) => ({
    publishId: row.id, state: "canceled", platform: row.platform,
    workId: row.workId, workTitle: row.workTitle, cutId: row.cutId,
    restorable: !hasPublishedRecord(conn, row),
  }));
}

function ackBilibiliFollowup(row, followupKind) {
  if (row.platform !== "bilibili" || !PUBLISHED_STATES.has(row.state) || !BILIBILI_MANUAL_FOLLOWUP_KINDS.includes(followupKind)) {
    throw coded("not_acknowledgeable", "这里可以关闭 B 站已发稿的 AI 声明或合集提醒");
  }
  const conn = open();
  const now = Date.now();
  const { changes } = conn.prepare(
    "UPDATE followup SET state = 'done', done_at = ? WHERE publish_id = ? AND kind = ? AND state = 'open'",
  ).run(now, row.id, followupKind);
  const ackedAt = changes ? now : conn.prepare(
    "SELECT MIN(done_at) AS done_at FROM followup WHERE publish_id = ? AND kind = ? AND state = 'done'",
  ).get(row.id, followupKind).done_at;
  if (ackedAt == null) throw coded("followup_not_found", "这条稿没有这个提醒");
  const message = followupKind === "declare_ai_generated" ? "已记下：这条稿已勾选 AI 生成声明。" : "已记下：这条稿已加入合集。";
  if (changes) {
    emit({
      type: "publish.acked",
      publishId: row.id,
      payload: { followupKind, ackedAt, message },
      dedupeKey: `publish:${row.id}:followup:${followupKind}:acked`,
    });
  }
  return { publishId: row.id, state: row.state, ackedAt, followupKind, message };
}

export function ackPublish({ publishId, followupKind }) {
  return inTransaction(() => {
    const row = getPublish(publishId);
    if (!row) fail(`没有这条发布：${publishId}`);
    if (followupKind !== undefined) return ackBilibiliFollowup(row, followupKind);
    if (!isForcedPrivate(row)) throw coded("not_acknowledgeable", "只有已发出但被平台锁成私享的稿可以标为「知道了」");
    const ackedAt = row.acked_at ?? Date.now();
    if (row.acked_at == null) {
      open().prepare("UPDATE publish SET acked_at = ? WHERE id = ?").run(ackedAt, publishId);
      emit({ type: "publish.acked", publishId, payload: { ackedAt, message: "你已知道这条发布被锁成私享" } });
    }
    return { publishId, state: row.state, ackedAt };
  });
}

function requirePublishedForEdit(publishId) {
  const row = getPublish(publishId);
  if (!row) throw coded("publish_not_found", `没有这条发布：${publishId}`);
  if (!PUBLISHED_STATES.has(row.state)) throw coded("publish_not_edited", "只有已经发出的稿可以处理平台修改");
  return row;
}

const newerDeliveryMessage = "制作机又交了新内容，请看过后再确认";
const refreshEditMessage = "无法确认你看到的是哪次交片，请刷新页面或升级后再处理。";

export function markPublishEdited({ publishId, deliveryId }) {
  return inTransaction(() => {
    const row = requirePublishedForEdit(publishId);
    const overrides = asObject(row.overrides_json);
    const currentEdit = overrides.pendingEdit;
    const result = { publishId, state: row.state };
    const latest = readMeta(latestRelayEditKey(publishId));
    if (deliveryId == null && currentEdit && (!currentEdit.deliveryId || latest?.stableDeliveryId !== currentEdit.deliveryId)) {
      return { ...result, message: refreshEditMessage };
    }
    const stale = deliveryId != null && currentEdit?.deliveryId !== deliveryId;
    const pendingEdit = stale ? readMeta(relayPendingEditKey(publishId, deliveryId)) : currentEdit;
    if (!pendingEdit) {
      if (currentEdit) return { ...result, message: newerDeliveryMessage };
      return { ...result, already: true, message: "这条稿没有待确认的平台修改" };
    }

    const conn = open();
    const fields = pendingEditFields(pendingEdit);
    const before = overrides.relayPublishedV1 ?? publishedSnapshot(conn, row);
    const confirmed = Object.fromEntries(fields.map((field) => [field, pendingEdit[field]]));
    overrides.relayPublishedV1 = { ...before, ...confirmed };
    overrides.relayEditBaseV1 = { ...overrides.relayEditBaseV1, ...confirmed };
    if (fields.includes("cover") && Object.hasOwn(pendingEdit, "covers")) overrides.relayPublishedV1.covers = pendingEdit.covers;
    clearUnverifiedEditFields(overrides, fields);
    if (stale) {
      if (latest) compareDeliveryEdit(overrides, row.platform, latest.latest, latest.deliveryId, latest.at);
    } else {
      delete overrides.pendingEdit;
    }
    if (overrides.pendingEdit) conn.prepare("DELETE FROM meta WHERE key = ?").run(relayPendingEditKey(publishId, pendingEdit.deliveryId));
    else clearRelayEditHistory(conn, publishId);
    const message = `你在平台上改好了：${fields.map(copyFieldLabel).join("、")}`;
    conn.prepare("UPDATE publish SET overrides_json = ? WHERE id = ?").run(JSON.stringify(overrides), publishId);
    const payload = { fields, deliveryId: pendingEdit.deliveryId };
    emit({ type: "publish.edited", publishId, payload: { via: "publish.markEdited", ...payload, message } });
    return { ...result, ...payload, message: stale && overrides.pendingEdit ? `${message}。${newerDeliveryMessage}` : message };
  }, { immediate: true });
}

function clearUnverifiedEditFields(overrides, fields) {
  if (!overrides.relayUnverifiedEditV1) return;
  const remaining = overrides.relayUnverifiedEditV1.filter((field) => !fields.includes(field));
  if (remaining.length) overrides.relayUnverifiedEditV1 = remaining;
  else delete overrides.relayUnverifiedEditV1;
}

export function discardPublishEdit({ publishId, deliveryId }) {
  return inTransaction(() => discardPendingEdit(requirePublishedForEdit(publishId), { deliveryId }), { immediate: true });
}

function discardPendingEdit(row, request) {
  const publishId = row.id;
  const overrides = asObject(row.overrides_json);
  const { pendingEdit } = overrides;
  const result = { publishId, state: row.state };
  if (!pendingEdit) return { ...result, already: true, message: "这条稿没有待放弃的平台修改" };
  const deliveryId = request?.deliveryId;
  if (request && deliveryId == null && (!pendingEdit.deliveryId || readMeta(latestRelayEditKey(publishId))?.stableDeliveryId !== pendingEdit.deliveryId)) {
    return { ...result, message: refreshEditMessage };
  }
  const stale = deliveryId != null && pendingEdit.deliveryId !== deliveryId;
  const previous = stale ? readMeta(relayPendingEditKey(publishId, deliveryId)) : pendingEdit;
  const fields = pendingEditFields(previous).filter((field) => !stale || samePendingField(field, previous, pendingEdit));
  if (!fields.length) return { ...result, message: newerDeliveryMessage };
  for (const field of fields) delete pendingEdit[field];
  if (fields.includes("cover")) delete pendingEdit.covers;
  if (!pendingEditFields(pendingEdit).length) {
    delete overrides.pendingEdit;
  }
  clearUnverifiedEditFields(overrides, fields);
  const conn = open();
  if (overrides.pendingEdit) conn.prepare("DELETE FROM meta WHERE key = ?").run(relayPendingEditKey(publishId, previous.deliveryId));
  else clearRelayEditHistory(conn, publishId);
  conn.prepare("UPDATE publish SET overrides_json = ? WHERE id = ?").run(JSON.stringify(overrides), publishId);
  const message = "你选了不改了";
  emit({ type: "publish.edit_discarded", publishId, payload: { deliveryId: previous.deliveryId, ...(stale && { fields }), message } });
  return { ...result, message: stale && overrides.pendingEdit ? `${message}。${newerDeliveryMessage}` : message };
}

function admitOne(publishId, now, when, preflightDraft, { acceptQueued = false, seen = null, at = null, missingClock = false } = {}) {
  const immediate = when === "now";
  try {
    return admitOneIn(publishId, now, { immediate, nextAvailable: when === "next_available", acceptQueued, seen, at, missingClock }, preflightDraft);
  } catch (err) {
    // 被时段挡住：事务已回滚，另记一笔让原因留在行上（ACC-confirm-fb-08）。
    if (err.slotBlock) recordSlotBlock(err.slotBlock, { reason: err.reason, suggestedAt: err.suggestedAt, immediate });
    throw err;
  }
}

/** 单独确认一条之前：TikTok 换过应用凭证的要重新授权并选好设置，有阻断的不能确认。 */
function assertConfirmReady(row, preflightDraft) {
  if (row.error_code === TIKTOK_APP_RECONFIRM) {
    if (!row.credential_ref || !["ok", "expiring"].includes(row.account_state)) {
      throw coded("tiktok_reauthorization_required", "TikTok 应用凭证已更换，请先到系统页重新授权，再确认这条稿。");
    }
    const missing = missingPlatformSettings(row);
    if (missing) throw coded("tiktok_settings_required", missing);
  }
  const blockers = confirmationBlockers(publishBlockers([row.id], preflightDraft)[row.id]);
  if (blockers.length) {
    throw coded("publish_blocked", `${label(row)} 还不能确认：${blockedText(blockers)}`, { ...blockedItem(row, blockers) });
  }
}

/** givenNow 只给测试固定时间用；平时等拿到写锁后再取，等锁时看过的时间可能已经过去。 */
function admitOneIn(publishId, givenNow, { immediate, nextAvailable, acceptQueued, seen, at, missingClock }, preflightDraft) {
  return withPublishWriteLock(() => {
    const now = givenNow ?? Date.now();
    const row = requireConfirmable(publishId, { acceptQueued });
    if (row.state === "queued") {
      if (seen && !alreadyDone([row], seen, at)) assertSeen([], seen, now, { all: [row] }); // 在别处按另一个时间确认过
      return {
        publishId, platform: row.platform, handle: row.handle, state: row.state,
        scheduledAt: row.scheduled_at, runAfter: null, runId: null, already: true,
        ...(row.account_state === "expired" ? { waitingForLogin: true } : {}),
      };
    }
    assertConfirmReady(row, preflightDraft);
    let shown = new Map();
    if (!immediate) {
      if (!nextAvailable) shown = assertSeen([row], seen, now);
      const missing = missingPlatformSettings(row);
      if (missing) fail(missing); // 先把必填设置补上，再谈时间
      // 没人定过时间的，「按这个时间发」也先给出具体时间，由人看着再确认；定过的照旧重算后直接排上（ACC-flowfix-03）。
      if (timeUnset(row)) return admitAtChosenTime([row], { seen, at, missingClock, now, shown, from: nextAvailable ? now + 60e3 : null })[0];
    }
    const { schedule, block } = immediate || nextAvailable ? approvalSlot(row, now, immediate, { nextAvailable }) : seenSlot(row, shown, now);
    if (block) {
      const action = immediate ? "这条现在发不了" : "这条不能按时间发";
      throw coded(block.code, `${label(row)} ${action}：${block.reason}`, {
        suggestedAt: block.nextAt, reason: block.reason, publishId: row.id, platform: row.platform, ...(block.by ? { by: block.by } : {}),
        slotBlock: { id: row.id, scheduled_at: row.scheduled_at },
      });
    }
    return admit(row, { now, immediate, schedule });
  }, CONFIRM_WAIT_MS);
}

// ---- 没人定过时间的稿：先选时间再确认（ACC-user-time-02）。网页小窗、飞书按钮、命令行都走这里。

const namesOf = (rows) => [...new Set(rows.map((r) => platformName(r.platform)))].join("、");

/** 没人定过时间的几条共用一个时间 at 时的排期材料：先排除它们自己原来占的时段，再看其他稿和本批内部。
 * fixed 是同一批里已经定过时间的，按这次要排的时间 at 算，它们还没写库。 */
function sharedEntries(unset, at, fixed) {
  const moving = new Set([...unset, ...fixed].map((r) => r.id));
  return unset.map((row) => ({
    accountId: row.account_id, rules: planRules(row.platform), at, moved: true,
    taken: [
      ...takenSlots(row.account_id, "").filter((slot) => !moving.has(slot.publishId)).map((slot) => slot.t),
      ...fixed.filter((f) => f.account_id === row.account_id && f.at != null).map((f) => f.at),
    ],
  }));
}

/**
 * 给人看着确认的那份：共用的时间、每条稿的核对标记、哪几条用这个时间、哪几条保持各自的时间。
 * at 不给就从建议时间找起，整组都能用的才给；没有（或这批都定过时间）就是 null。split：同一账号有两支，排不进同一个时间。
 */
function timeChoice(rows, now, from = null, planned = null) {
  if (!rows.length) return null;
  const unset = rows.filter(timeUnset);
  const target = !unset.length ? null : Math.max(from ?? Math.max(...unset.map((r) => suggestedAtOf(r, now) ?? 0)), now + 60e3);
  const entries = target == null ? [] : sharedEntries(unset, target, planned ?? rows.filter((r) => !timeUnset(r)).map((r) => ({ ...r, at: shownAtOf(r, now) })));
  const clashes = groupViolations(entries.map((e) => ({ ...e, taken: [] })), now);
  const split = clashes.map((v) => unset[v.index]);
  const at = split.length || target == null ? null : groupViolations(entries, now).length ? suggestGroup(entries, now + 60e3)?.[0] ?? null : target;
  const item = (r) => ({ publishId: r.id, platform: r.platform, cutId: r.cut_id });
  return {
    at,
    seen: rows.map((r) => currentMark(r, now)),
    unset: unset.map(item),
    fixed: rows.filter((r) => !timeUnset(r)).map((r) => ({ ...item(r), at: shownAtOf(r, now) })),
    ...(split.length ? { split: split.map(item) } : {}),
  };
}

const splitText = (rows) => `${namesOf(rows)}有几支成片用同一个账号，排不进同一个时间，请分开选时间。这次一条都没确认`;

/** 飞书卡片画按钮时用：这支成片（或这一条）现在能确认的稿和给人看的时间。blocked 是读数里已经被挡住的，不算看过能确认的。 */
export function confirmChoice({ cutId = null, publishId = null, now = Date.now(), blocked = new Set() }) {
  // 点名一条时，要单独确认的平台（TikTok 官方接口）也给。
  const batch = publishId ? confirmRows("p.id = ?", publishId).filter((r) => r.removed_at == null && isCutConfirmable(r))
    : confirmBatch(confirmRows("p.cut_id = ?", cutId)).batch.filter((r) => !blocked.has(r.id));
  const choice = timeChoice(batch, now);
  return { seen: choice?.seen ?? [], choice };
}

/** 带着建议时间拒绝：一条都不确认，把现在能用的时间给人再看一次。 */
function choiceError(code, message, choice, extra = {}) {
  const command = choice && (choice.at != null || !choice.unset.length) && {
    hint: `按这个时间确认：hifabu publish approve ${[extra.target, choice.at != null && `--at ${choice.at}`, `--seen ${choice.seen.join(",")}`].filter(Boolean).join(" ")}`,
  };
  const { target: _, ...rest } = extra;
  return coded(code, message, { ...(choice ? { choice } : {}), ...(choice?.at != null ? { suggestedAt: choice.at } : {}), ...command, ...rest });
}

const targetOf = (rows) => {
  const cuts = new Set(rows.map((r) => r.cut_id));
  return rows.length === 1 ? `--publish ${rows[0].id}` : cuts.size === 1 ? `--cut ${rows[0].cut_id}` : "";
};

/** 同一份确认重复提交：看过的每一条都已经排上，而且就在看到（或那次选）的时间。 */
const alreadyDone = (all, seen, at) => seen.every((mark) => {
  const [id, , shownAt] = mark.split(":");
  const row = all.find((r) => r.id === id);
  return row?.state === "queued" && row.removed_at == null && row.scheduled_at === (shownAt == null ? at : Number(shownAt));
});

/**
 * 按原始标记逐条核对：每一条都还在这批里、和看到的一致，这批里也没有多出没看过的；否则整批不确认，带上最新读数。
 * 不存在、已确认、先不发、取消、后来被挡住或账号移除的，都不在 rows 里。没带标记的旧入口不核对。
 * 返回 平台稿编号 → 当时显示的发布时间。
 */
function assertSeen(rows, seen, now, { all = rows, reasons = [], whole = false } = {}) {
  if (!seen) return new Map();
  const byId = new Map(rows.map((r) => [r.id, r]));
  const named = new Set(seen.map(markedId));
  const bad = new Set([
    ...seen.filter((mark) => !byId.has(markedId(mark)) || !matchesSeen(byId.get(markedId(mark)), mark, now, whole)).map(markedId),
    ...rows.filter((r) => !named.has(r.id)).map((r) => r.id),
  ]);
  if (!bad.size) return new Map(seen.map((mark) => mark.split(":")).filter(([, , at]) => at != null).map(([id, , at]) => [id, Number(at)]));
  const known = new Map(all.map((r) => [r.id, r]));
  const why = new Map(reasons);
  const current = [...new Set([...named, ...byId.keys()])].map((id) => {
    const r = known.get(id);
    return r ? { publishId: id, platform: r.platform, state: r.state, scheduledAt: shownAtOf(r, now), ...(why.has(id) ? { reason: why.get(id) } : {}) } : { publishId: id, state: null };
  });
  const changed = [...bad].map((id) => known.get(id)).filter(Boolean);
  const lost = bad.size - changed.length;
  const choice = timeChoice(rows, now);
  const times = [
    choice?.at != null && `按建议时间发 · ${whenLabel(choice.at, now)}`,
    ...(choice?.fixed ?? []).filter((f) => bad.has(f.publishId) && !why.has(f.publishId) && f.at > now).map((f) => `${platformName(f.platform)} · ${whenLabel(f.at, now)}`),
  ].filter(Boolean);
  const what = [changed.length && `${namesOf(changed)}在你看过之后变了`, lost && `有 ${lost} 条稿已经不在了`].filter(Boolean).join("，");
  const detail = [...bad].map((id) => why.get(id)).filter(Boolean).join("；");
  throw choiceError("confirm_stale",
    `${what}，这次一条都没确认${detail ? `（${detail}）` : ""}。${times.length ? `现在是：${times.join("；")}，请再确认一次` : "请看过现在的样子再确认"}`,
    choice, { target: targetOf(rows), current });
}

/** 定过时间的稿这次按哪个时间发。带了标记的过期稿按人看到的那个顺延时间发（能不能用已经核对过），不再重算；没带的照旧现算。 */
function seenSlot(row, shown, now) {
  const at = shown.get(row.id);
  if (at == null || row.scheduled_at > now) return approvalSlot(row, now, false);
  return { schedule: { at, shifted: true, originalAt: row.scheduled_at } };
}

/**
 * 整批里定过时间的稿各自排在哪，只算不写。单独看都能用、放在一起才撞的（几支成片用同一个账号），只能分开选。
 */
function planFixed(rows, shown, now) {
  const planned = rows.map((row) => ({ row, ...seenSlot(row, shown, now) }));
  const placed = planned.filter((p) => !p.block && p.schedule.at != null);
  const clash = placed.filter(({ row, schedule }, i) => {
    const beside = placed.slice(0, i).filter((p) => p.row.account_id === row.account_id).map((p) => p.schedule.at);
    return beside.length && violationAt(schedule.at, [...takenTimes(row.account_id, row.id, { confirmedOnly: true }), ...beside], planRules(row.platform));
  });
  if (clash.length) throw choiceError("confirm_split", splitText(clash.map((p) => p.row)), null);
  return planned;
}

/** 这批里没人定过时间的用同一个时间 at，定过的保持各自的时间；任何一条排不进就整批不确认。要在写事务里调用。 */
function admitAtChosenTime(rows, { seen, at, missingClock = false, now, shown, from = null }) {
  const unset = rows.filter(timeUnset);
  const target = targetOf(rows);
  if (at == null || !seen) {
    const choice = timeChoice(rows, now, at ?? from);
    if (choice.split) throw choiceError("confirm_split", splitText(unset.filter((r) => choice.split.some((x) => x.publishId === r.id))), choice, { target });
    if (choice.at == null) throw choiceError("time_not_chosen", `${namesOf(unset)}还没定时间，近期也没有能一起用的时间，请先给它们分别选时间。这次一条都没确认`, choice, { target });
    const kept = choice.fixed.map((f) => `${platformName(f.platform)}保持 ${whenLabel(f.at, now)}`).join("、");
    throw choiceError("time_not_chosen",
      `${namesOf(unset)}还没定时间，这次一条都没确认。${at == null ? "按建议时间发" : "按这个时间发"} · ${whenLabel(choice.at, now)}${kept ? `；${kept}` : ""}`, choice, { target });
  }
  // 先全部核对完再写：定过时间的按各自的时间算好，选的时间和它们一起核对。
  const planned = planFixed(rows.filter((r) => !timeUnset(r)), shown, now);
  for (const { row, block } of planned) {
    if (block) {
      throw coded(block.code, `${label(row)} 不能按原来的时间发：${block.reason}。这次一条都没确认`, {
        conflicts: [{ publishId: row.id, platform: row.platform, code: block.code, reason: block.reason }],
      });
    }
  }
  const fixed = planned.map(({ row, schedule }) => ({ ...row, at: schedule.at }));
  const entries = sharedEntries(unset, at, fixed);
  const violations = missingClock ? unset.map((_, index) => ({ index, code: "E_TIME_NONEXISTENT" })) : groupViolations(entries, now);
  if (violations.length) {
    const inside = groupViolations(entries.map((e) => ({ ...e, taken: [] })), Math.min(now, at - 1));
    if (inside.length) throw choiceError("confirm_split", splitText(inside.map((v) => unset[v.index])), timeChoice(rows, now, at, fixed), { target });
    const conflicts = violations.map((v) => ({
      publishId: unset[v.index].id, platform: unset[v.index].platform, code: v.code, at,
      reason: v.code === "E_TIME_NONEXISTENT" ? "那个钟点因夏令时不存在" : violationText(v, entries[v.index], now),
    }));
    const choice = timeChoice(rows, now, at, fixed);
    const next = choice.at;
    throw choiceError((conflicts.find((c) => c.code === "plan_daily_cap") ?? conflicts[0]).code,
      `${conflicts.map((c) => `${platformName(c.platform)}：${c.reason}`).join("；")}。这次一条都没确认${next == null ? "。前后 14 天没有整组都能用的时间" : `。建议改到：${whenLabel(next, now)}，请再确认一次`}`,
      choice, { target, conflicts, ...(next == null ? {} : { suggestion: unset.map((r) => ({ publishId: r.id, to: next })) }) });
  }
  const conn = open();
  const admitted = new Map(planned.map(({ row, schedule }) => [row.id, admit(row, { now, immediate: false, schedule })]));
  for (const row of unset) {
    admitted.set(row.id, admit(row, { now, immediate: false, schedule: { at, shifted: false, chosen: true } }));
    emit({
      type: "publish.edited", severity: "info", publishId: row.id,
      payload: { state: row.state, via: "publish.approve", changes: { at: { from: row.scheduled_at ?? null, to: at } }, timeSource: { from: "system", to: "user" } },
    });
  }
  for (const cutId of new Set(unset.map((r) => r.cut_id).filter(Boolean))) conn.prepare("UPDATE cut SET rev = rev + 1 WHERE id = ?").run(cutId);
  return rows.map((r) => admitted.get(r.id));
}

/** 一批稿里哪些能一起确认，哪些带不上、为什么。 */
function confirmBatch(all, preflightDraft) {
  const rows = all.filter((r) => r.removed_at == null && isCutConfirmable(r));
  // 账号已移除的不带上，回执里单独列出（不静默跳过）。
  const removed = all
    .filter((r) => r.removed_at != null && isCutConfirmable({ ...r, state: r.removed_from ?? r.state }))
    .map((r) => ({ publishId: r.id, platform: r.platform, handle: r.handle, reason: `${label(r)} 已从账号组移除` }));
  // 缺必填设置的（TikTok 没选隐私级别）不带上，也不静默：回执里写明原因，其余平台照常确认。
  const incomplete = rows
    .filter(missingPlatformSettings)
    .map((r) => ({ publishId: r.id, platform: r.platform, handle: r.handle, reason: missingPlatformSettings(r) }));
  // 确认仍受文案、封禁等阻断；等待登录的稿与其他可确认的稿一起排期。
  const found = publishBlockers(rows.map((r) => r.id), preflightDraft);
  for (const id of Object.keys(found)) found[id] = confirmationBlockers(found[id]);
  const blocked = rows.filter((r) => found[r.id]?.length).map((r) => blockedItem(r, found[r.id]));
  const isBlocked = (r) => Boolean(found[r.id]?.length);
  const batch = rows.filter((r) => !isBlocked(r) && !PER_ITEM_PLATFORMS.includes(r.platform) && !missingPlatformSettings(r));
  const perItem = rows
    .filter((r) => !isBlocked(r) && PER_ITEM_PLATFORMS.includes(r.platform))
    .map((r) => ({ publishId: r.id, platform: r.platform, handle: r.handle, state: r.state, scheduledAt: r.scheduled_at }));
  return { rows, removed, incomplete, blocked, batch, perItem };
}

/**
 * publish.approve。
 *  · 给 cutId：确认这支成片下的待确认平台稿（含整支先不发的稿）。TikTok 官方接口由人单独决定。
 *  · 给 publishId：只确认这一条。next_available 在确认事务里从当前时间重算时段。
 *  · 只给 seen：确认看过的这几条，可以跨同一作品的几支成片，要么全确认，要么一条都不确认。
 * seen 是读数里每条稿的核对标记；at 是人看着确认的时间，给还没人定过时间的稿共用（ACC-user-time-02）。
 */
export function approvePublishes({ cutId = null, publishId = null, when = "scheduled", seen = null, at = null, missingClock = false, now = null } = {}, preflightDraft) {
  if (!(seen && !cutId && !publishId) && Boolean(cutId) === Boolean(publishId)) fail("确认要指定一支成片或一条平台稿，二选一");
  if (!["scheduled", "now", "next_available"].includes(when)) {
    fail(`发布方式只能是 scheduled（预约发）或 now（现在发），单条也可以选 next_available（按最近时间发），收到：${when}`);
  }
  if (when === "next_available" && !publishId) fail("按最近时间发要指定一条平台稿");
  if (when !== "scheduled" && (at != null || seen)) fail("只有按时间发才能带发布时间和核对标记");
  if (at != null && !Number.isSafeInteger(at)) fail("发布时间必须是毫秒时间戳");
  if (seen && (!seen.length || seen.some((mark) => typeof mark !== "string" || !SEEN_MARK_RE.test(mark)))) fail("核对标记要用读数里给的原样");
  const immediate = when === "now";
  if (publishId) {
    const approved = admitOne(publishId, now, when, preflightDraft, { acceptQueued: true, seen, at, missingClock });
    return {
      approved: [approved], perItem: [], ...(immediate ? { when } : {}),
      ...(approved.already ? { already: true, message: "这条已经确认过了" } : {}),
    };
  }
  // 过不了时段的先记在这里，等事务结束后再留痕：整批没确认的，原因也要留在那一行上。
  const pendingMarks = [];
  try {
    // 拿到写锁后再取当前时间：等锁时看过的时间可能已经过去。显式传 now 的只有测试。
    return withPublishWriteLock(() => approveBatchIn({ cutId, when, seen, at, missingClock, now: now ?? Date.now(), pendingMarks }, preflightDraft), CONFIRM_WAIT_MS);
  } catch (err) {
    if (err.code === "publish_busy" || err.code === "publish_outcome_unknown") pendingMarks.length = 0;
    throw err;
  } finally {
    for (const [row, block] of pendingMarks) recordSlotBlock(row, { ...block, immediate });
  }
}

function approveBatchIn({ cutId, when, seen, at, missingClock, now, pendingMarks }, preflightDraft) {
  const immediate = when === "now";
  const cut = cutId ? requireCut(cutId) : null;
  const all = cut ? confirmRows("p.cut_id = ?", cutId)
    : confirmRows("p.id IN (SELECT value FROM json_each(?))", JSON.stringify(seen.map(markedId)));
  if (new Set(all.map((r) => r.work_id)).size > 1) fail("一次只能确认同一个作品的平台稿");
  const what = cut ? `成片「${cut.title}」` : "这几条";
  const { removed, incomplete, blocked, batch: ready, perItem } = confirmBatch(all, preflightDraft);
  const named = new Set((seen ?? []).map(markedId));
  // 带了标记就只确认看过的；整支先不发的稿没在看的那份里，不顺带确认。
  const batch = seen ? ready.filter((r) => named.has(r.id) || r.state === "pending_confirm") : ready;
  let shown = new Map();
  if (seen) {
    if (perItem.some((p) => named.has(p.publishId))) fail("TikTok 官方接口的平台稿要在该条填写设置并单独确认");
    // 看的时候能排、现在被占的，整批都不确认（ACC-user-time-02）。
    const taken = batch.filter((r) => heldNow(r, now)).map((row) => [row, approvalSlot(row, now, false).block]);
    pendingMarks.push(...taken);
    if (batch.length || !alreadyDone(all, seen, at)) shown = assertSeen(batch, seen, now, { all, whole: true, reasons: [...taken.map(([row, block]) => [row.id, block.reason]), ...blocked.map((b) => [b.publishId, blockedReason(b)]), ...[...removed, ...incomplete].map((x) => [x.publishId, x.reason])] });
  }
  if (!batch.length) {
    if (blocked.length) {
      throw coded("publish_blocked", `${what}还不能确认：${blocked.map((b) => `${blockedReason(b)}（${b.nextStep}）`).join("；")}。这次没有确认任何一条`, { blocked, ...(cut ? { cutId } : {}) });
    }
    if (incomplete.length) fail(`${what}还不能确认：${incomplete.map((x) => x.reason).join("；")}`);
    if (perItem.length) fail(`${what}只剩 TikTok 官方接口平台稿，请在该条填写设置并确认`, `vk publish approve --publish ${perItem[0].publishId}`);
    if (all.some((r) => r.state === "queued" && r.removed_at == null && !PER_ITEM_PLATFORMS.includes(r.platform))) {
      return { ...(cut ? { cutId, title: cut.title } : {}), when, approved: [], perItem, already: true, message: cut ? "这支已经确认过了" : "这几条已经确认过了" };
    }
    fail(`${what}没有等确认的平台稿`);
  }
  const held = [];
  const approved = [];
  if (!immediate && batch.some(timeUnset)) {
    approved.push(...admitAtChosenTime(batch, { seen, at, missingClock, now, shown }));
  } else {
    // 每一条都先校验时段，全部算完再写；过不了的留在待确认，回执里写原因和最近能发的时间。
    const planned = immediate ? batch.map((row) => ({ row, ...approvalSlot(row, now, true) })) : planFixed(batch, shown, now);
    for (const { row, block } of planned.filter((p) => p.block)) {
      held.push({ publishId: row.id, platform: row.platform, handle: row.handle, ...block });
      if (!seen) pendingMarks.push([row, block]);
    }
    for (const { row, schedule } of planned.filter((p) => !p.block)) approved.push(admit(row, { now, immediate, schedule }));
  }
  // 只交了标记的，同几支成片里没放进去的稿（看的时候就被挡住）也在回执里说明。
  if (!cut) {
    const beside = confirmBatch(confirmRows("p.cut_id IN (SELECT value FROM json_each(?))", JSON.stringify([...new Set(all.map((r) => r.cut_id).filter(Boolean))])).filter((r) => !named.has(r.id)), preflightDraft);
    blocked.push(...beside.blocked);
    removed.push(...beside.removed);
    incomplete.push(...beside.incomplete);
  }
  return {
    ...(cut ? { cutId, title: cut.title } : {}),
    when,
    approved,
    perItem,
    ...(held.length ? { held } : {}),
    ...(blocked.length ? { blocked, message: [`已确认 ${approved.length} 条`, ...blocked.map((b) => `${blockedReason(b)}，没带上`)].join("；") } : {}),
    ...(removed.length ? { removed } : {}),
    ...(incomplete.length ? { incomplete } : {}),
  };
}

/** publish.now：这一条现在就发（建议时间改成现在）。 */
export function publishNow({ publishId, now = null }, preflightDraft) {
  return admitOne(publishId, now, "now", preflightDraft);
}

/**
 * publish.manual：「我自己发」。不进队列、不碰平台；转成 notify_pending 等人在 App 里发完，
 * 发完用现有的 publish.confirm（含义不变）记成已发布。
 */
export function publishManual({ publishId }) {
  const row = requireConfirmable(publishId);
  transitionPublish(row.id, "notify_pending", {
    reason: "self_publish_by_operator",
    patch: { fallback_reason: "self_publish", skipped_individually: 0, overrides_json: overridesForState(row.overrides_json, row.state) },
  });
  return { publishId: row.id, platform: row.platform, handle: row.handle, state: "notify_pending", next: `在 App 里发完后：vk publish confirm ${row.id}` };
}

/** publish.skip：「这支先不发」——整支成片的待确认平台稿都跳过，**包括小红书**。以后还能再确认。 */
export function skipCut({ cutId }) {
  const cut = requireCut(cutId);
  const all = confirmRows("p.cut_id = ?", cutId);
  const rows = all.filter((r) => r.state === "pending_confirm");
  if (!rows.length) {
    if (all.some((r) => r.state === "skipped")) {
      return { cutId, title: cut.title, skipped: [], already: true, message: "这支已经先不发了" };
    }
    fail(`成片「${cut.title}」没有等确认的平台稿可以跳过`);
  }
  const skipped = inTransaction(() =>
    rows.map((r) => {
      transitionPublish(r.id, "skipped", { reason: "skipped_by_operator" });
      return { publishId: r.id, platform: r.platform, handle: r.handle, state: "skipped" };
    }),
  );
  return { cutId, title: cut.title, skipped, next: `以后想发：vk publish approve --cut ${cutId}` };
}

export function skipPublish({ cutId = null, publishId = null }) {
  if (Boolean(cutId) === Boolean(publishId)) throw coded("invalid_skip_target", "先不发要指定一支成片或一条平台稿，二选一");
  if (cutId) return skipCut({ cutId });
  return inTransaction(() => {
    const row = requireConfirmRow(publishId);
    if (row.state === "skipped") return { publishId, state: row.state, already: true, message: "这条已经先不发了" };
    if (row.state !== "pending_confirm") throw coded("not_skippable", `${publishStateMessage(row)}，改不了`);
    transitionPublish(publishId, "skipped", { reason: "skipped_by_operator", patch: { skipped_individually: 1 } });
    return { publishId, state: "skipped" };
  });
}

export function unskipPublish({ publishId }) {
  return inTransaction(() => {
    const row = requireConfirmRow(publishId);
    if (row.state === "pending_confirm") return { publishId, state: row.state, already: true, message: "这条已经恢复为待确认了" };
    if (row.state !== "skipped") throw coded("not_unskippable", `${publishStateMessage(row)}，不能恢复为待确认`);
    transitionPublish(publishId, "pending_confirm", { reason: "unskipped_by_operator", patch: { skipped_individually: 0 } });
    return { publishId, state: "pending_confirm" };
  });
}

function editYoutubeVisibility(row, overrides, visibility, from) {
  if (row.platform !== "youtube" || !YOUTUBE_VISIBILITIES.includes(visibility)) {
    throw coded("invalid_visibility", "YouTube 平台稿的可见范围只能是公开（public）、不公开（friends）或私享（private）");
  }
  // 逐条选择优先于旧稿与素材里的 privacy，也保留原有的平台专属参数。
  overrides.youtube = { ...asObject(overrides.youtube), privacy: visibility === "friends" ? "unlisted" : visibility };
  return { from, to: visibility };
}

const publishClaimed = (conn, id) =>
  Boolean(conn.prepare("SELECT 1 FROM run WHERE kind = 'publish' AND target_type = 'publish' AND target_id = ? AND state = 'running'").get(id));

/**
 * 内容或时间会变的稿，只要有一条的发布任务已被领取，就整次拒绝（ACC-edit-race-01）。
 * 领取只改 run，稿件要等处理函数开始才离开 queued，所以不能只看稿件状态。
 * 要在写入用的同一个 BEGIN IMMEDIATE 事务里调用。rows 要有 id、platform。
 */
export function assertNotClaimed(conn, rows, { code = "publish_started" } = {}) {
  const started = rows.filter((row) => publishClaimed(conn, row.id));
  if (!started.length) return;
  const names = [...new Set(started.map((row) => platformName(row.platform)))].join("、");
  throw coded(code, `${names} 已经开始发布，这次修改没有保存`);
}

function assertYoutubeUploadNotStarted(conn, row) {
  if (row.state === "queued" && publishClaimed(conn, row.id)) throw coded("publish_started", "这条 YouTube 稿已经开始发布，不能再改可见范围");
}

function holdYoutubeUpload(conn, id, at, visibility) {
  if (visibility === "public" || at == null) return;
  // 公开预约可能已经排成立即上传；改成不公开或私享后，恢复到点执行，保留更晚的重试时间。
  conn.prepare(`UPDATE run SET run_after = ? WHERE kind = 'publish' AND target_type = 'publish' AND target_id = ? AND state = 'queued'
                  AND (run_after IS NULL OR run_after < ?)`).run(at, id, at);
}

/**
 * publish.edit：确认前改这一条的标题和建议时间（ACC-v2-confirm-04 前半）。
 * 标题写进这条平台稿的 overrides_json.title（适配器优先读它），不改作品标题——
 * 改一个平台的标题不该波及同一支成片的其他平台。时间只拦过去；平台的每日上限、
 * 最小间隔不在这里判（#151）。状态不变，所以不走 transitionPublish，但留 publish.edited 事件。
 */
export function editPublish(args) {
  let rejected = null;
  try {
    return inTransaction(() => editPublishIn(args, (event) => { rejected = event; }), { immediate: true });
  } catch (err) {
    // 被平台规则拒绝的现场要留下，所以在回滚之后写。
    if (rejected) emit(rejected);
    throw err;
  }
}

function editPublishIn({
  publishId,
  title = null,
  at = null,
  privacy = null,
  comment = null,
  duet = null,
  stitch = null,
  caption = null,
  draft = null,
  commercial = null,
  brandOrganic = null,
  brandContent = null,
  body = null,
  tags = null,
  visibility = null,
  now = Date.now(),
}, onRejected) {
  const row = requireConfirmable(publishId, { acceptQueued: visibility != null });
  const tiktokFields = { privacy, comment, duet, stitch, caption, draft, commercial, brandOrganic, brandContent };
  const touchesTiktok = Object.values(tiktokFields).some((v) => v != null);
  if (title == null && at == null && body == null && tags == null && visibility == null && !touchesTiktok) {
    fail("要改什么？给 title、body、tags 或 at（至少一个）；TikTok 平台稿还可以改隐私级别、评论、合拍、拼接、说明、草稿或商业内容");
  }
  if (touchesTiktok && row.platform !== TIKTOK_API) {
    fail(`隐私级别、评论/合拍/拼接开关、文案、草稿箱和商业内容只适用于 TikTok 官方接口的平台稿；这条是 ${row.platform}，只能改标题和时间`);
  }
  const changes = {};
  const overrides = effectiveOverrides(row.overrides_json ? JSON.parse(row.overrides_json) : {}, row.state);
  if (title != null) {
    changes.title = { from: overrides.title ?? null, to: requireString(title, "标题", { max: 200 }) };
    overrides.title = changes.title.to;
  }
  // 正文、话题（ACC-v2-copy-04）：存在 overrides 顶层，effectiveCopy 取值链里排第一。
  // 正文可以清空（给空字符串）；话题可以清空（给 []）。改完按这个平台的限制整体校验，超限拒绝、不截断。
  if (body != null) {
    if (typeof body !== "string") fail("正文必须是字符串");
    if (body.length > 20000) fail("正文太长（最多 20000 字）");
    const to = body.trim();
    changes.body = { from: overrides.body ?? null, to };
    overrides.body = to;
  }
  if (tags != null) {
    if (!Array.isArray(tags) || tags.some((t) => typeof t !== "string")) fail("话题必须是字符串数组（不带 #）");
    const to = tags.map((t) => t.trim().replace(/^#+/, "")).filter(Boolean);
    changes.tags = { from: overrides.tags ?? null, to };
    overrides.tags = to;
  }
  const now0 = resolvePublishCopy(row.id);
  if (visibility != null) {
    const previous = youtubeVisibilityOf({ ...row, work_meta_json: now0.metaJson });
    changes.visibility = editYoutubeVisibility(row, overrides, visibility, previous);
  }
  if (body != null || tags != null || (title != null && title.trim() !== now0.title)) {
    const next = {
      title: overrides.title ?? now0.title,
      body: overrides.body ?? now0.body,
      tags: Array.isArray(overrides.tags) ? overrides.tags : now0.tags,
    };
    const bad = copyViolations(row.platform, next);
    if (bad.length) fail(`${bad.join("；")}（超限不会自动截断，请改短后再保存）`);
  }
  if (touchesTiktok) {
    const t = { ...(overrides.tiktok ?? {}) };
    if (privacy != null) {
      // 不在这里枚举合法级别：可选项只来自 TikTok 的 creator_info，发布时由适配器对照。
      const level = requireString(privacy, "隐私级别", { max: 64 });
      if (!/^[A-Z_]+$/.test(level)) fail(`隐私级别要写 TikTok 返回的原样名字（如 SELF_ONLY），收到「${level}」；可选项以 TikTok 返回为准`);
      changes.privacy = { from: t.privacy_level ?? null, to: level };
      t.privacy_level = level;
    }
    for (const [key, name, value] of [["allow_comment", "comment", comment], ["allow_duet", "duet", duet], ["allow_stitch", "stitch", stitch]]) {
      if (value == null) continue;
      if (typeof value !== "boolean") fail(`${name} 只能是 true 或 false`);
      changes[name] = { from: t[key] === true, to: value };
      t[key] = value;
    }
    const disclosure = [
      ["commercial_content", "commercial", commercial],
      ["brand_organic_toggle", "brandOrganic", brandOrganic],
      ["brand_content_toggle", "brandContent", brandContent],
    ];
    for (const [key, name, value] of disclosure) {
      if (value == null) continue;
      if (typeof value !== "boolean") fail(`${name} 只能是 true 或 false`);
      t[key] = value;
    }
    if (disclosure.some(([, , value]) => value != null)) {
      if (t.commercial_content !== true) {
        t.commercial_content = false;
        t.brand_organic_toggle = false;
        t.brand_content_toggle = false;
      }
      for (const [key, name] of disclosure) {
        const from = overrides.tiktok?.[key] === true;
        const to = t[key] === true;
        if (from !== to) changes[name] = { from, to };
      }
    }
    overrides.tiktok = t;
    if (caption != null) {
      changes.caption = { from: overrides.caption ?? null, to: requireString(caption, "文案", { max: 2200 }) };
      overrides.caption = changes.caption.to;
    }
    if (draft != null) {
      if (typeof draft !== "boolean") fail("draft 只能是 true 或 false");
      changes.draft = { from: overrides.draft === true, to: draft };
      overrides.draft = draft;
    }
  }
  const disclosureProblem = row.platform === TIKTOK_API && tiktokDisclosureProblem(overrides.tiktok ?? {});
  if (disclosureProblem) {
    const code = "platform_reject";
    onRejected({ type: "publish.not_runnable", severity: "warn", publishId: row.id,
      payload: { via: "publish.edit", error_code: code, message: disclosureProblem } });
    throw coded(code, disclosureProblem, { publishId: row.id });
  }
  if (at != null) {
    if (!Number.isInteger(at) || at < 0) fail("时间必须是毫秒时间戳");
    if (at <= now) fail(`不能改到过去的时间：${whenLabel(at, now)}`);
    changes.at = { from: row.scheduled_at ?? null, to: at };
  }
  // 填的正好是系统排的那个时间，也算人选过。
  const timeChosen = Boolean(changes.at) && (at !== row.scheduled_at || timeUnset(row));
  const conn = open();
  if (changes.visibility) assertYoutubeUploadNotStarted(conn, row);
  // 和现在实际生效的值比：填了同样的内容不算改。
  const current = { title: now0.title, body: now0.body, tags: now0.tags };
  const affected = Object.entries(changes).some(([key, { from, to }]) => JSON.stringify(current[key] ?? from) !== JSON.stringify(to));
  if (affected) assertNotClaimed(conn, [row]);
  // 「送到草稿箱」走现有的 draft 模式（draft_running → draft_pending），不新增状态。
  const mode = changes.draft ? (changes.draft.to ? "draft" : row.mode === "draft" ? "auto" : row.mode) : row.mode;
  const scheduledAt = changes.at ? at : row.scheduled_at;
  conn.prepare("UPDATE publish SET overrides_json = ?, scheduled_at = ?, visibility = COALESCE(?, visibility), mode = ?, updated_at = ? WHERE id = ?")
    .run(Object.keys(overrides).length ? JSON.stringify(overrides) : null, scheduledAt, visibility, mode, Date.now(), row.id);
  if (timeChosen) markPublishTimeChosen(conn, row.id);
  if (row.state === "queued") {
    if (changes.at) rescheduleQueuedPublish(conn, row.id, scheduledAt);
    if (changes.visibility) holdYoutubeUpload(conn, row.id, scheduledAt, visibility);
  }
  if (row.cut_id) conn.prepare("UPDATE cut SET rev = rev + 1 WHERE id = ?").run(row.cut_id);
  emit({ type: "publish.edited", severity: "info", publishId: row.id, payload: { state: row.state, changes, ...(timeChosen ? { timeSource: { from: timeSourceOf(row), to: "user" } } : {}) } });
  return {
    publishId: row.id,
    platform: row.platform,
    handle: row.handle,
    state: row.state,
    title: overrides.title ?? null,
    body: overrides.body ?? null,
    tags: overrides.tags ?? null,
    scheduledAt,
    ...(changes.visibility ? { visibility } : {}),
    ...(touchesTiktok ? { tiktok: { ...(overrides.tiktok ?? {}), caption: overrides.caption ?? null, draft: overrides.draft === true } } : {}),
    changes,
  };
}

// ------------------------------------------------------------------ 改内容：cut.edit（ACC-v3-edit-*）

/**
 * 等确认、已确认还没到点的稿可以改（ACC-v3-edit-06）。YouTube 稿在队列里等候时也可以改可见范围。
 */
const isEditable = (row, now) =>
  CONFIRMABLE_STATES.includes(row.state) || (row.state === "queued" && (row.platform === "youtube" || row.scheduled_at > now));

function rescheduleQueuedPublish(conn, id, at) {
  conn.prepare("UPDATE run SET run_after = ? WHERE kind = 'publish' AND target_type = 'publish' AND target_id = ? AND state = 'queued'").run(at, id);
}

const COPY_FIELDS = ["title", "body", "tags"];

function copyField(field, value, where) {
  if (field === "tags") {
    if (!Array.isArray(value) || value.some((t) => typeof t !== "string")) fail(`${where}：话题必须是字符串数组（不带 #）`);
    return value.map((t) => t.trim().replace(/^#+/, "")).filter(Boolean);
  }
  if (typeof value !== "string") fail(`${where}：${field === "title" ? "标题" : "正文"}必须是字符串`);
  if (field === "title") return requireString(value, `${where}的标题`, { max: 200 });
  if (value.length > 20000) fail(`${where}：正文太长（最多 20000 字）`);
  return value.trim();
}

/** 预约的时间选到过去、或碰到平台规则：说原因和最近能排的时间（ACC-v3-time-04）。 */
function assertEditTime(row, at, now) {
  if (!Number.isInteger(at) || at < 0) fail("时间必须是毫秒时间戳");
  const rules = planRules(row.platform);
  const taken = takenTimes(row.account_id, row.id);
  const past = at <= now;
  const v = past ? null : violationAt(at, taken, rules);
  if (!past && !v) return;
  const nextAt = nearestAvailable(Math.max(at, now + 60e3), taken, rules, now);
  const why = past
    ? `${whenLabel(at, now)} 已经过去了`
    : v.reason === "daily_cap"
      ? `${platformName(row.platform)} 那天已经排了 ${v.count} 条，每日上限 ${rules.dailyCap} 条`
      : `和${whenLabel(v.conflictAt, now)}那条隔得太近，最小间隔 ${rules.minGapMinutes} 分钟`;
  throw coded(past ? "E_TIME_PAST" : v.reason === "daily_cap" ? "plan_daily_cap" : "plan_min_gap", `${why}${nextAt != null ? `；最近能排：${whenLabel(nextAt, now)}` : ""}`, { suggestedAt: nextAt, publishId: row.id });
}

/**
 * cut.edit：改一支成片的内容，一次提交、一个事务（ACC-v3-edit-02）。
 *  · rev：打开编辑时读到的成片版本号；别处先改过（rev 变了）就拒绝，不覆盖；
 *  · generic：{ title?, body?, tags? } 改通用文案，存在 language 指定的语言版本上（只有一个版本时可省略）；
 *  · platforms：{ <平台稿 id>: { title?, body?, tags?, at? } }，字段给值 = 单独写，给 null = 改回跟通用；
 *    at 是按时间发的时间，只有给了才提交（只改文案不碰时间，ACC-v3-time-02）。
 * 只校验这次动过的字段：超出某个平台限制的新问题拒绝、不截断；入库时就有的问题不拦无关的保存（ACC-v3-edit-08）。
 * 现在发 / 预约发不在这里选（ACC-v3-time-08）。
 */
export function editCut(args) {
  return inTransaction(() => editCutIn(args), { immediate: true });
}

function editCutIn({ cutId, rev, language = null, generic = null, platforms = null, now = Date.now() }) {
  const conn = open();
  const cut = conn.prepare("SELECT id, work_id, title, rev FROM cut WHERE id = ?").get(cutId);
  if (!cut) fail(`没有这支成片：${cutId}`);
  if (!Number.isInteger(rev) || rev < 0) fail("rev 必须是整数：用打开编辑时读到的成片版本号");
  if (cut.rev !== rev) throw coded("E_REV_CONFLICT", "这支成片刚在别处改过，重新打开再改", { rev: cut.rev });
  const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
  if (generic != null && !isObj(generic)) fail("generic 必须是 { title, body, tags } 对象");
  if (platforms != null && !isObj(platforms)) fail("platforms 必须是 { <平台稿 id>: { title, body, tags, at } } 对象");
  if (!Object.keys(generic ?? {}).length && !Object.keys(platforms ?? {}).length) fail("要改什么？给 generic（通用文案）或 platforms（平台稿）");

  const work = conn.prepare("SELECT title, meta_json FROM work WHERE id = ?").get(cut.work_id);
  const versions = conn.prepare("SELECT * FROM cut_version WHERE cut_id = ? ORDER BY rowid").all(cut.id);
  const rows = conn
    .prepare(
      `SELECT p.id, p.state, p.mode, p.visibility, p.scheduled_at, p.requested_at, p.time_source, p.account_id, p.version_id, p.overrides_json, a.platform, a.handle, a.display_name, v.meta_json AS version_meta
         FROM publish p JOIN account a ON a.id = p.account_id LEFT JOIN cut_version v ON v.id = p.version_id
        WHERE p.cut_id = ? ORDER BY p.created_at, p.id`,
    )
    .all(cut.id);

  // 通用文案：写到语言版本的 meta.copy.default，并记下人改过哪些字段。
  let version = null;
  let nextMeta = null;
  let nextEdited = null;
  const genericChanges = {};
  if (generic && Object.keys(generic).length) {
    for (const k of Object.keys(generic)) if (!COPY_FIELDS.includes(k)) fail(`通用文案里没有「${k}」这个字段（只有 title / body / tags）`);
    if (language != null) version = versions.find((v) => v.language === language) ?? fail(`成片「${cut.title}」没有「${language}」这个语言版本`);
    else if (versions.length === 1) version = versions[0];
    else fail(`成片「${cut.title}」有 ${versions.length} 个语言版本（${versions.map((v) => v.language).join("、")}），改通用文案要指定语言`);
    const meta = asObject(version.meta_json);
    const copy = { ...(meta.copy && typeof meta.copy === "object" ? meta.copy : {}) };
    const def = { ...(copy.default ?? {}) };
    for (const [k, v] of Object.entries(generic)) {
      const to = copyField(k, v, "通用文案");
      genericChanges[k] = { from: def[k] ?? null, to };
      if ((k === "tags" && !to.length) || (k === "body" && !to)) delete def[k];
      else def[k] = to;
    }
    copy.default = def;
    nextMeta = { ...meta, copy };
    nextEdited = [...new Set([...editedList(version.edited_fields), ...Object.keys(generic)])];
  }

  // 平台稿：逐条改字段 / 改回跟通用 / 改时间。
  const targets = new Map();
  for (const [publishId, spec] of Object.entries(platforms ?? {})) {
    const row = rows.find((r) => r.id === publishId) ?? fail(`成片「${cut.title}」下没有这条平台稿：${publishId}`);
    if (!isObj(spec) || !Object.keys(spec).length) fail(`平台稿 ${publishId}：要改什么？给 title / body / tags / at`);
    for (const k of Object.keys(spec)) if (![...COPY_FIELDS, "at", "visibility"].includes(k)) fail(`平台稿 ${publishId}：不认识「${k}」（只有 title / body / tags / at，YouTube 还有 visibility；现在发还是按时间发在确认时选）`);
    if (!isEditable(row, now)) {
      fail(`${publishStateMessage(row)}，不能改`);
    }
    targets.set(publishId, { row, spec });
  }

  const after = new Map(); // publishId → { overrides, scheduledAt, changes }
  const touched = new Set([...targets.keys()]);
  if (version) for (const r of rows) if (r.version_id === version.id && isEditable(r, now)) touched.add(r.id);
  for (const id of touched) {
    const { row, spec = {} } = targets.get(id) ?? { row: rows.find((r) => r.id === id) };
    const overrides = effectiveOverrides(row.overrides_json, row.state);
    const changes = {};
    for (const [k, v] of Object.entries(spec)) {
      if (k === "at" || k === "visibility") continue;
      const own = ownCopyFields(row.overrides_json).includes(k);
      if (v === null) {
        // 改回跟通用：顶层和入库时写的都去掉。
        delete overrides[k];
        if (overrides.copy) {
          delete overrides.copy[k];
          if (!Object.keys(overrides.copy).length) delete overrides.copy;
        }
        changes[k] = { from: own ? "own" : "generic", to: "generic" };
      } else {
        const to = copyField(k, v, `${platformName(row.platform)} 的文案`);
        overrides[k] = to;
        changes[k] = { from: own ? "own" : "generic", to };
      }
    }
    if (Object.hasOwn(spec, "visibility")) {
      const previous = youtubeVisibilityOf({ ...row, work_meta_json: work.meta_json });
      changes.visibility = editYoutubeVisibility(row, overrides, spec.visibility, previous);
    }
    let scheduledAt = row.scheduled_at;
    if ("at" in spec && spec.at !== null && (spec.at !== row.scheduled_at || timeUnset(row))) {
      assertEditTime(row, spec.at, now);
      changes.at = { from: row.scheduled_at ?? null, to: spec.at };
      scheduledAt = spec.at;
    }
    after.set(id, { row, overrides, scheduledAt, changes });
  }

  const ctx = { workMeta: work.meta_json, cutTitle: cut.title, workTitle: work.title };
  const copiesOf = (row) => {
    const live = effectiveOverrides(row.overrides_json, row.state);
    return {
      was: effectiveCopy({ overrides: live, versionMeta: row.version_meta, ...ctx }),
      next: effectiveCopy({
        overrides: after.get(row.id)?.overrides ?? live,
        versionMeta: version && version.id === row.version_id ? nextMeta : row.version_meta,
        ...ctx,
      }),
    };
  };

  // 从全部平台稿里找，不只看 after：到点被领走的稿已经不能单独编辑，但仍会继承通用文案。
  for (const { row, changes } of after.values()) if (changes.visibility) assertYoutubeUploadNotStarted(conn, row);
  assertNotClaimed(conn, rows.filter((row) => {
    const { was, next } = copiesOf(row);
    return after.get(row.id)?.changes.at || JSON.stringify(was) !== JSON.stringify(next);
  }));

  // 只拦这次新出现的超限（入库时就超的不拦无关的保存）。
  const problems = [];
  for (const [id, { row }] of after) {
    const { was, next } = copiesOf(row);
    const had = copyViolations(row.platform, was);
    for (const message of copyViolations(row.platform, next)) if (!had.includes(message)) problems.push({ publishId: id, platform: row.platform, message });
  }
  if (problems.length) {
    throw coded("E_COPY_LIMIT", `${problems.map((p) => p.message).join("；")}（超限不会自动截断，请改短，或给该平台单独写一份）`, { problems });
  }

  const bumped = conn.prepare("UPDATE cut SET rev = rev + 1 WHERE id = ? AND rev = ?").run(cut.id, rev);
  if (!bumped.changes) throw coded("E_REV_CONFLICT", "这支成片刚在别处改过，重新打开再改");
  if (version) {
    conn.prepare("UPDATE cut_version SET meta_json = ?, edited_fields = ? WHERE id = ?").run(JSON.stringify(nextMeta), JSON.stringify(nextEdited), version.id);
  }
  const out = [];
  for (const [id, { row, overrides, scheduledAt, changes }] of after) {
    const visibility = changes.visibility?.to ?? row.visibility;
    if (Object.keys(changes).length) {
      conn
        .prepare("UPDATE publish SET overrides_json = ?, scheduled_at = ?, visibility = COALESCE(?, visibility), updated_at = ? WHERE id = ?")
        .run(Object.keys(overrides).length ? JSON.stringify(overrides) : null, scheduledAt, changes.visibility?.to ?? null, Date.now(), id);
      if (changes.at) markPublishTimeChosen(conn, id);
      // 改时间时，队列里的开始时间跟着变。
      if (changes.at && row.state === "queued") {
        rescheduleQueuedPublish(conn, id, scheduledAt);
      }
      if (changes.visibility && row.state === "queued") holdYoutubeUpload(conn, id, scheduledAt, visibility);
      emit({ type: "publish.edited", severity: "info", publishId: id, payload: { state: row.state, via: "cut.edit", changes, ...(changes.at ? { timeSource: { from: timeSourceOf(row), to: "user" } } : {}) } });
    }
    const shown = effectiveCopy({
      overrides: JSON.stringify(overrides),
      versionMeta: version && row.version_id === version.id ? JSON.stringify(nextMeta) : row.version_meta,
      workMeta: work.meta_json,
      cutTitle: cut.title,
      workTitle: work.title,
    });
    out.push({
      publishId: id,
      platform: row.platform,
      handle: row.handle,
      state: row.state,
      title: shown.title,
      body: shown.body,
      tags: shown.tags,
      ownFields: ownCopyFields(JSON.stringify(overrides)),
      scheduledAt,
      timeSource: changes.at ? "user" : timeSourceOf(row),
      ...(row.platform === "youtube" ? { visibility: youtubeVisibilityOf({ ...row, visibility, overrides_json: overrides, work_meta_json: work.meta_json }) } : {}),
      changes,
    });
  }
  const confirmed = out.filter((p) => p.state === "queued");
  const moved = confirmed.filter((p) => p.changes.at);
  const note = moved.length
    ? moved.map((p) => `${platformName(p.platform)}改到${whenLabel(p.scheduledAt, now)}，不用再确认`).join("；")
    : confirmed.length ? "已确认的仍按原来的时间发" : null;
  return {
    cutId: cut.id,
    title: cut.title,
    rev: rev + 1,
    ...(version ? { language: version.language, generic: nextMeta.copy.default, editedFields: nextEdited, genericChanges } : {}),
    publishes: out,
    ...(note ? { note } : {}),
  };
}

// ------------------------------------------------------------------ 发布方案 / 发布机心跳（#209）
// 都存在 meta 表（key/value），不改 schema。方案按账号组各一份：meta['plan:<groupId>']。

const planKey = (groupId) => `plan:${groupId}`;
const upsertMeta = (key, value) =>
  open().prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, String(value));

/** 某个账号组存下来的发布方案行；没存过返回 null（调用方按「默认方案」处理）。 */
export function getGroupPlan(groupId) {
  const row = open().prepare("SELECT value FROM meta WHERE key = ?").get(planKey(groupId));
  if (!row) return null;
  try {
    const rows = JSON.parse(row.value)?.rows;
    return Array.isArray(rows) ? rows : null;
  } catch {
    return null;
  }
}

export function setGroupPlan(groupId, rows) {
  if (rows == null) open().prepare("DELETE FROM meta WHERE key = ?").run(planKey(groupId));
  else upsertMeta(planKey(groupId), JSON.stringify({ rows }));
}

export const DAEMON_HEARTBEAT_KEY = "daemon_heartbeat";
export const recordHeartbeat = (now = Date.now()) => upsertMeta(DAEMON_HEARTBEAT_KEY, now);
export function lastHeartbeat() {
  const v = Number(open().prepare("SELECT value FROM meta WHERE key = ?").get(DAEMON_HEARTBEAT_KEY)?.value);
  return Number.isFinite(v) && v > 0 ? v : null;
}

// ------------------------------------------------------------------ 云端中转（ACC-relay-03）
//
// 发布机拉取投递后「这个投递 id 入库过没有」记在 meta 表（不改 schema）：重复拉取、服务重启都不重复入库。
// 连接状态（上次拉取时间、上次出错、最近失败）也放这里，系统页与 hifabu relay status 读同一份。

const relayKey = (id) => `relay.delivery.${id}`;
const RELAY_STATE_KEY = "relay.state";
const RELAY_DEVICE_ID_KEY = "relay.device_id";

const putMeta = (key, value) => open().prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, JSON.stringify(value));
const readMeta = (key) => {
  try {
    const row = open().prepare("SELECT value FROM meta WHERE key = ?").get(key);
    return row ? JSON.parse(row.value) : null;
  } catch {
    return null;
  }
};

const STATS_PUSH_STATE = "stats.push.state";
const STATS_PUSH_RECORDS = "stats.push.record.";

export const statsPushState = () => readMeta(STATS_PUSH_STATE);

export function resetStatsPush(identity) {
  if ((statsPushState()?.identity ?? null) === identity) return;
  inTransaction(() => {
    const conn = open();
    conn.prepare("DELETE FROM meta WHERE key GLOB ? OR key = ?").run(`${STATS_PUSH_RECORDS}*`, STATS_PUSH_STATE);
    if (identity !== null) putMeta(STATS_PUSH_STATE, { identity });
  }, { immediate: true });
}

export function saveStatsPushState(identity, patch) {
  const state = statsPushState();
  if (state?.identity === identity) putMeta(STATS_PUSH_STATE, { ...state, ...patch });
}

export function statsPushHashes(kind = "") {
  const scope = kind ? `${kind}.` : "";
  const rows = open().prepare("SELECT key, value FROM meta WHERE key GLOB ?").all(`${STATS_PUSH_RECORDS}${scope}*`);
  return new Map(rows.map(({ key, value }) => [key.slice(STATS_PUSH_RECORDS.length), JSON.parse(value)]));
}

export function saveStatsPushHashes(identity, updates) {
  if (statsPushState()?.identity !== identity || !updates.length) return;
  inTransaction(() => {
    for (const { key, hash, rejected } of updates) {
      const metaKey = `${STATS_PUSH_RECORDS}${key}`;
      putMeta(metaKey, rejected ? { ...readMeta(metaKey), rejected_hash: hash } : { pushed_hash: hash });
    }
  }, { immediate: true });
}

export const getRelayDelivery = (id) => readMeta(relayKey(id));
export const setRelayDelivery = (id, record) => putMeta(relayKey(id), record);
export const latestWorkDelivery = (workId) => readMeta(`work.delivery.${workId}`);
export const setLatestWorkDelivery = (workId, value) => putMeta(`work.delivery.${workId}`, value);
export function relayDeviceId() {
  const existing = readMeta(RELAY_DEVICE_ID_KEY);
  if (existing) return existing;
  open().prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)").run(RELAY_DEVICE_ID_KEY, JSON.stringify(newId("device")));
  return readMeta(RELAY_DEVICE_ID_KEY);
}
export const getRelayState = () => readMeta(RELAY_STATE_KEY) ?? {};
export const patchRelayState = (patch) => {
  const next = { ...getRelayState(), ...patch };
  putMeta(RELAY_STATE_KEY, next);
  return next;
};
export const uploadState = {
  jobs: () => getRelayState().push_jobs ?? [],
  failures: () => getRelayState().push_failures ?? [],
  putJob(job) {
    const pending = this.jobs();
    patchRelayState({
      push_jobs: pending.some(({ id }) => id === job.id)
        ? pending.map((row) => row.id === job.id ? job : row)
        : [...pending, job],
    });
  },
  finishJob(id, failure, since) {
    const patch = { push_jobs: this.jobs().filter((row) => row.id !== id) };
    if (failure) {
      const history = this.failures().filter((row) => row.id !== id && row.updatedAt >= since);
      patch.push_failures = [failure, ...history].slice(0, 20);
    }
    patchRelayState(patch);
  },
};

// ------------------------------------------------------------------ 发布机出口位置（#310）
//
// 全放 meta 表：最近一次探测、每个账号「平时的国家」、暂停、等复查和 IP 库下载记录。
// 判断逻辑在 egress.mjs；这里只管读写。

export const getEgress = () => readMeta("egress.state");
export const setEgress = (state) => putMeta("egress.state", state);
export const getEgressBaselines = () => readMeta("egress.baselines") ?? {};
export const setEgressBaselines = (map) => putMeta("egress.baselines", map);
export const getEgressWaits = () => readMeta("egress.waits") ?? {};
export const setEgressWaits = (map) => putMeta("egress.waits", map);
const EGRESS_HOLDS = "egress.holds";
const EGRESS_MEMBERSHIP = "egress.membership";
export const getEgressHolds = () => readMeta(EGRESS_HOLDS);
export function setEgressHolds(map) {
  const previous = getEgressHolds() ?? {};
  const changed = [...new Set([...Object.keys(previous), ...Object.keys(map)])]
    .filter((id) => Object.hasOwn(previous, id) !== Object.hasOwn(map, id));
  if (changed.length) {
    // Remember changes even if the same set returns before the user confirms.
    const membership = readMeta(EGRESS_MEMBERSHIP) ?? {};
    for (const id of changed) {
      const account = getAccount(id, { includeRemoved: true });
      if (!account) continue;
      for (const groupId of new Set([null, account.group_id])) {
        const key = JSON.stringify([groupId, account.platform]);
        membership[key] = (membership[key] ?? 0) + 1;
      }
    }
    putMeta(EGRESS_MEMBERSHIP, membership);
  }
  putMeta(EGRESS_HOLDS, map);
}
export const withEgressWrite = (fn) => inTransaction(fn, { immediate: true });

export function egressRevision() {
  const state = getEgress();
  const membership = Object.values(readMeta(EGRESS_MEMBERSHIP) ?? {}).reduce((sum, n) => sum + n, 0);
  return `${state?.sequence ?? ""}:${state?.at ?? ""}:${membership}`;
}

export function getEgressSnapshot() {
  const rows = open().prepare("SELECT key, value FROM meta WHERE key IN (?, ?, 'egress.state', 'egress.baselines', 'egress.waits')").all(EGRESS_HOLDS, EGRESS_MEMBERSHIP);
  const values = Object.fromEntries(rows.map(({ key, value }) => [key, JSON.parse(value)]));
  return {
    state: values["egress.state"],
    baselines: values["egress.baselines"] ?? {},
    waits: values["egress.waits"] ?? {},
    membership: values[EGRESS_MEMBERSHIP] ?? {},
    holds: values[EGRESS_HOLDS],
  };
}

/** 暂停记录本身也是接续完成标记。队列可能已在领取事务内，用 savepoint 兼容两种入口。 */
export function initializeEgressHolds(seed) {
  const existing = getEgressHolds();
  if (existing !== null) return existing;
  const conn = open();
  conn.exec("SAVEPOINT egress_holds");
  try {
    // 先取得写锁，再读旧数据，避免与另一个进程的探测或账号移除交错。
    const inserted = conn.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, '{}')").run(EGRESS_HOLDS);
    const holds = inserted.changes ? seed() : getEgressHolds();
    if (inserted.changes) setEgressHolds(holds);
    conn.exec("RELEASE egress_holds");
    return holds;
  } catch (err) {
    conn.exec("ROLLBACK TO egress_holds; RELEASE egress_holds");
    throw err;
  }
}

/** 登录和后台探测可能跨进程并发，以开始探测时的顺序为准。 */
export function nextEgressProbeSequence() {
  return open().prepare(`
    INSERT INTO meta (key, value) VALUES ('egress.probe_sequence', '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1
    RETURNING CAST(value AS INTEGER) AS sequence
  `).get().sequence;
}
export const getEgressGeoDb = () => readMeta("egress.geodb");
export const setEgressGeoDb = (record) => putMeta("egress.geodb", record);
