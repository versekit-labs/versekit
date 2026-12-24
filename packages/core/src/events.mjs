// The event catalog (docs/BLUEPRINT.md §2.9, docs/ARCHITECTURE.md §6).
//
// Every state change leaves an event. The catalog exists so a channel can answer "is this worth
// waking someone up for?" without knowing what the publisher did, and so `required: true` events
// can never be silently muted by a notification preference.
//
// Two kinds of entry:
//   · business facts  — publish.failed, account.expired … these are what cards are made of
//   · state_changed   — the generic trace of a transition that has no business event of its own
//
// The second kind is deliberately internal: it feeds the log and the audit trail, not the phone.

import { existsSync } from "node:fs";
import { emit, paths } from "./index.mjs";

export const EVENTS = {
  "operation.failed": { severity: "warn", required: false, internal: true },
  "account.expiring": { severity: "warn", required: true, card: "account" },
  "account.expired": { severity: "critical", required: true, card: "account" },
  "account.banned": { severity: "critical", required: true, card: "account" },

  // 登录要撑多久的原始记录（视频号，#275）：每次登录成功、每次检查的结果都记一条，页面和 `vk account show`
  // 从这些记录算「这次登录已多久、平均撑多久」。内部事件，不推手机；过期那一下由 account.expired 负责提醒。
  "account.login_ok": { severity: "info", required: false, internal: true },
  "account.login_failed": { severity: "warn", required: false, internal: true },
  "account.check_result": { severity: "info", required: false, internal: true },

  "publish.published": { severity: "info", required: false, card: null },
  "publish.failed": { severity: "warn", required: true, card: "publish" },
  "publish.attempt_failed": { severity: "warn", required: false, internal: true },
  "publish.degraded": { severity: "warn", required: false, card: "publish" },
  "publish.needs_human": { severity: "warn", required: true, card: "publish" },
  "publish.verification_waiting": { severity: "warn", required: true, card: "publish" },
  "publish.verification_ended": { severity: "info", internal: true },
  "publish.needs_followup": { severity: "warn", required: true, card: "publish" },
  "publish.cover_not_set": { severity: "warn", required: false, internal: true },
  "publish.cover_set": { severity: "info", required: false, internal: true },
  "publish.acked": { severity: "info", required: false, internal: true },
  "publish.state_changed": { severity: "info", required: false, internal: true },

  // 点了「现在发 / 按时间发」却被平台规则挡住（最小间隔、每日上限、账号状态）：状态不变，只记一笔，
  // 好让原因留在这一行上、刷新后还在，直到这一条被确认或改了时间（ACC-confirm-fb-08）。
  "publish.slot_blocked": { severity: "info", required: false, internal: true },

  // 改期不是状态迁移（状态不变，只动时间），但必须留痕：谁把哪个作品从几点挪到了几点。
  "schedule.moved": { severity: "info", required: false, internal: true },

  // 确认前编辑或发出后确认手动修改：平台稿状态不变，操作留痕。
  "publish.edited": { severity: "info", required: false, internal: true },
  "publish.edit_discarded": { severity: "info", required: false, internal: true },
  // 红线第二道防线（#146）：队列领到一条不在可发状态的平台稿（例如待确认），没有调用适配器。
  "publish.not_runnable": { severity: "warn", required: false, internal: true },

  // 改组名只影响显示名，不影响任何发布；留痕是为了以后能解释「这组以前叫什么」。
  "group.renamed": { severity: "info", required: false, internal: true },
  // 改账号名只改 VerseKit 里的显示名（#374），不动登录、凭据、平台稿。
  "account.renamed": { severity: "info", required: false, internal: true },

  // 保存平台应用凭证（#208）：只记平台与来源，绝不进 key / secret。
  "account.credentials_saved": { severity: "info", required: false, internal: true },

  // 一个作品出现第一条待确认平台稿时发一次（#150，dedupe_key=work:<id>:awaiting_confirm）。
  // 卡片里的成片数、平台稿数在投递那一刻按当前状态算，不读 payload：为了等一批平台稿建完，通道会晚一点再发。
  "work.awaiting_confirm": { severity: "info", required: false, card: "work" },
  "work.settled": { severity: "info", required: false, internal: true },
  "delivery.failed": { severity: "warn", required: false, internal: true },
  "inbox.failed": { severity: "warn", required: false, internal: true },
  "relay.publisher_update_required": { severity: "warn", required: false, card: "system" },
  "relay.group_snapshot_failed": { severity: "warn", required: false, internal: true },

  "approval.requested": { severity: "warn", required: true, card: "approval" },

  "collect.degraded": { severity: "warn", required: true, card: "collect" },
  "collect.recovered": { severity: "info", required: false, card: null },
  "collect.post_migration_failed": { severity: "warn", required: false, internal: true },
  "collect.post_link_conflict": { severity: "warn", required: false, internal: true },
  "collect.detail_fields": { severity: "info", required: false, internal: true },
  "collect.detail_entry_missing": { severity: "warn", required: false, internal: true },

  "digest.daily": { severity: "info", required: false, card: "digest" },
  "metric.milestone": { severity: "info", required: false, card: null },

  // 后台自动更新没成功、已经退回旧版本（#217）：留在系统页「最近出的问题」，不发手机通知（更新是后台的事）。
  "update.failed": { severity: "warn", required: false, internal: true },

  "component.failed": { severity: "warn", required: false, internal: true },
  component_missing: { severity: "warn", required: false, internal: true },

  // 发布机出口位置（#310）：探测、位置变了暂停、恢复、接受新位置、IP 库下载失败。都是内部留痕，页面和 `vk egress` 读它们。
  "egress.moved": { severity: "warn", required: false, internal: true },
  "egress.restored": { severity: "info", required: false, internal: true },
  "egress.accepted": { severity: "info", required: false, internal: true },
  "egress.login_baseline": { severity: "info", required: false, internal: true },
  "egress.probe_failed": { severity: "warn", required: false, internal: true },
  "egress.geodb_failed": { severity: "warn", required: false, internal: true },

  // 飞书通知（#311）：卡片发不出去、接上、断开、改了发哪几类。内部留痕：系统页「通知」读它们，不再为它们发一张卡片。
  "channel.card_failed": { severity: "warn", required: false, internal: true },
  "channel.connected": { severity: "info", required: false, internal: true },
  "channel.disconnected": { severity: "info", required: false, internal: true },
  "channel.settings_changed": { severity: "info", required: false, internal: true },

  "system.alive": { severity: "info", required: false, internal: true },
  "system.dead": { severity: "critical", required: true, card: "system" },

  // Queue-level facts. Internal: they explain a publish that stopped moving, but the person gets
  // the publish-level card instead of a second notification about the same thing.
  "run.failed": { severity: "critical", required: false, internal: true },
  "run.interrupted": { severity: "warn", required: false, internal: true },
};

export const XHS_VERIFICATION_MESSAGE = "小红书要你扫码验证：在发布机打开的窗口里扫一下，扫完会自动接着发";
export const XHS_VERIFICATION_TIMEOUT = "小红书要扫码验证，等了 10 分钟没有完成";

export const EVENT_TYPES = Object.keys(EVENTS);
export const relayArrivalMessage = (title, count) => `新到 1 期：${title}，${count} 条等你确认`;

export const isKnownEvent = (type) => type in EVENTS;

const pendingFailures = [];
const MAX_PENDING_FAILURES = 100;

/** Record only a safe reason and opaque IDs. Keep retrying readers from flooding the event table. */
export function recordOperationFailure({ operation, error_code, message, refs = {}, repeated = false, log = () => {} }) {
  const createdAt = Date.now();
  const ids = Object.fromEntries(Object.entries(refs).filter(([, id]) => typeof id === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(id)));
  const payload = { operation, error_code, message, ...ids };
  const dedupeKey = repeated ? JSON.stringify([operation, error_code, message, ids, Math.floor(createdAt / 60_000)]) : null;
  const event = { type: "operation.failed", severity: "warn", payload, dedupeKey };
  const db = paths().db;
  if (dedupeKey && pendingFailures.some((entry) => entry.db === db && entry.event.dedupeKey === dedupeKey)) return;
  try {
    // An unavailable database may have been moved aside for recovery.
    if (!existsSync(db)) throw new Error("作品库文件暂时不可用");
    emit(event);
  } catch (err) {
    if (pendingFailures.length === MAX_PENDING_FAILURES) {
      const { event: dropped } = pendingFailures.shift();
      log(`[event] 失败事件待补列表已满（${MAX_PENDING_FAILURES} 条），移除最早一条（${dropped.payload.operation}，${dropped.payload.error_code}）`);
    }
    pendingFailures.push({ db, event, createdAt });
    log(`[event] 无法保存失败事件（${operation}，${error_code}，${err.code ?? err.name}）：${message}`);
  }
}

/** Retry the original events for this database. If it is still unavailable, keep the entries. */
export function flushOperationFailures() {
  if (!pendingFailures.length) return;
  const db = paths().db;
  if (!existsSync(db)) return;
  for (let i = 0; i < pendingFailures.length;) {
    const entry = pendingFailures[i];
    if (entry.db !== db) {
      i++;
      continue;
    }
    try {
      // A null result means the dedupe key was already stored.
      emit({ ...entry.event, createdAt: entry.createdAt });
      pendingFailures.splice(i, 1);
    } catch {
      return;
    }
  }
}

/** The six (plus system.dead) that can never be turned off. */
export const requiredEvents = () =>
  Object.entries(EVENTS)
    .filter(([, spec]) => spec.required)
    .map(([type]) => type);

/**
 * A publish transition has at most one business meaning. `queued`, `canceled` and the running
 * states are bookkeeping, so they fall through to the generic trace.
 */
const TRANSITION_EVENT = {
  published: "publish.published",
  notify_pending: "publish.needs_human",
  draft_pending: "publish.degraded",
  failed: "publish.failed",
};

const TRANSITION_SEVERITY = {
  failed: "warn",
  blocked: "critical",
};

export function eventForTransition(to) {
  return {
    type: TRANSITION_EVENT[to] ?? "publish.state_changed",
    severity: TRANSITION_SEVERITY[to] ?? "info",
  };
}

/** Events that should reach a human; everything else is for the log or the dashboard. */
export const isCardEvent = (type) => Boolean(EVENTS[type]?.card);
