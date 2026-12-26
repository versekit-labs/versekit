// 事件 → 手机，按钮 → 命令。这两段是「手机拍板」的全部逻辑，放在 core 里，
// 通道只负责把 JSON 发出去、把点击收回来。
//
// 两条不可妥协的规则：
//   · 投递幂等：同一个事件不会发两次卡片（delivery 行 + event_id 唯一）
//   · 动作幂等：同一张卡点两次只会执行一次（command_audit.idempotency_key 唯一）

import { open, newId, emit, MISSED_WHILE_LOGGED_OUT } from "./index.mjs";
import { EVENTS, relayArrivalMessage } from "./events.mjs";
import { findCommand, findCardView, parseArgs } from "./commands.mjs";
import {
  accountReauthGuide,
  reloginCardLine,
  cardGuidance,
  buildEventCard,
  buildConfirmCard,
  buildEditCard,
  buildXhsCard,
  buildCardResult,
  buildCollectionResult,
  editFieldNames,
  parsePickerTime,
  formatWhen,
  formatPickerTime,
  platformLabel,
  resultCard,
  CARD_TTL_MS,
  TIKTOK_PRIVACY_GUIDE,
  TIKTOK_REVIEW_GUIDE,
  WORK_PAGE_GUIDE,
  cardKindOf,
  cardActions,
} from "./cards.mjs";
import { getPublishRow, resolvePublishCopy } from "./publish-flow.mjs";
import { approvalPath, baseUrl } from "./approval.mjs";
import { readConfig } from "./config.mjs";
import { readEnv } from "./env.mjs";
import { BILIBILI_MANUAL_FOLLOWUP_KINDS, getAccount, getFeishuSettings, getFeishuDelivery, patchFeishuDelivery, postStorageReady } from "./store.mjs";
import { confirmChoice, isCutConfirmable, PER_ITEM_PLATFORMS, listGroups, effectiveCopyOfRow, publishBlockers, confirmationBlockers, blockedSentences, missingPlatformSettings, suggestedSchedule, youtubeVisibilityOf } from "./store.mjs";
import { activePublishVerification } from "./overview.mjs";
import { aiGeneratedOfWork } from "./plan-rules.mjs";
import { timeUnset } from "./time-source.mjs";

const RETRY_AFTER_MS = 60e3;
const MAX_ATTEMPTS = 3;
const CARD_EVENT_TYPES = Object.keys(EVENTS).filter((type) => EVENTS[type].card);
/** 新作品卡片晚发这么久，等同一批平台稿建完（#150；ACC-v2-card-01 要求 1 分钟内）。 */
export const NEW_WORK_DELAY_MS = 30e3;

function parsePayload(row) {
  try {
    return { ...row, payload: row.payload_json ? JSON.parse(row.payload_json) : null };
  } catch {
    return { ...row, payload: null };
  }
}

function eventCardContext(event, { includeRemoved = false } = {}) {
  const publish = event.publish_id ? getPublishRow(event.publish_id) : null;
  const accountId = publish?.account_id ?? event.payload?.accountId;
  const account = accountId ? getAccount(accountId, { includeRemoved }) : null;
  return { publish, account };
}

const isLoopbackHost = (host) => /^(?:localhost\.?|127(?:\.\d+){3}|\[?::1\]?|\[::ffff:7f[\da-f]{2}:[\da-f]+\])$/i.test(host);

function mobileApprovalUrl(publishId) {
  const { server } = readConfig();
  const publicUrl = readEnv("HIFABU_PUBLIC_URL") ?? server?.public_url;
  if (publicUrl == null && (!server?.host || isLoopbackHost(server.host))) return null;

  const url = URL.parse(publicUrl ?? baseUrl());
  if (!url || !["http:", "https:"].includes(url.protocol) || isLoopbackHost(url.hostname) || url.hostname === "0.0.0.0" || url.hostname === "[::]") return null;

  url.pathname = url.pathname.replace(/\/+$/, "") + approvalPath(publishId);
  return url.href;
}

function renderEventCard(event, context, options) {
  const { publish } = context;
  if (event.type === "publish.needs_followup" && publish) {
    const { kind } = event.payload ?? {};
    if (publish.platform === "bilibili" && BILIBILI_MANUAL_FOLLOWUP_KINDS.includes(kind) && !open().prepare(
      "SELECT 1 FROM followup WHERE publish_id = ? AND kind = ? AND state = 'open' LIMIT 1",
    ).get(publish.id, kind)) return null;
    context = { ...context, publish: { ...publish, title: resolvePublishCopy(publish.id).title } };
  }
  const approvalUrl = publish && ["publish.failed", "publish.needs_human"].includes(event.type) ? mobileApprovalUrl(publish.id) : null;
  return buildEventCard(event, { ...context, ...options, approvalUrl });
}

/**
 * Sends cards for events that have no successful delivery yet. Returns what happened so the
 * daemon can log it; failures are retried (with a cap) instead of being dropped.
 */
export async function deliverPending({ channel, binding, handlers = {}, log = () => {}, now = Date.now(), limit = 20 } = {}) {
  if (!binding?.external_user_id) return { sent: 0, skipped: "unbound" };
  // 「不用飞书」：一张都不发。要你确认的只在网页的「今天」里，没有人确认，一条都不会发（ACC-v3-feishu-04）。
  const settings = getFeishuSettings();
  if (settings.off) return { sent: 0, skipped: "off" };
  const conn = open();
  await refreshCollectedCards({ conn, channel, binding, log, now });
  const rows = conn
    .prepare(
      `SELECT e.* FROM event e
         LEFT JOIN delivery d ON d.event_id = e.id AND d.channel = ?
        WHERE e.created_at >= ?
          AND e.type IN (${CARD_EVENT_TYPES.map(() => "?").join(",")})
          AND (d.id IS NULL OR (d.state = 'failed' AND d.attempted < ? AND (d.sent_at IS NULL OR d.sent_at < ?)))
        ORDER BY e.created_at ASC LIMIT ?`,
    )
    .all(channel.channel, now - 7 * 24 * 3600e3, ...CARD_EVENT_TYPES, MAX_ATTEMPTS, now - RETRY_AFTER_MS, limit);

  let sent = 0;
  for (const raw of rows) {
    const event = parsePayload(raw);
    let card;
    if (event.type === "work.awaiting_confirm") {
      // 为了等一批平台稿建完，晚一点再发（仍在 ACC-v2-card-01 的 1 分钟内）。
      if (now - event.created_at < NEW_WORK_DELAY_MS) continue;
      card = renderArrival(event.payload?.workId, { handlers, now, fromRelay: event.payload?.fromRelay });
      if (!card) {
        // 投递时已经没有等确认的了（在别处确认或取消）：不打扰，也别每 5 秒重判一次。
        markDelivery(conn, event.id, channel.channel, "skipped", null, now);
        continue;
      }
    } else {
      if (event.type === "publish.verification_waiting" && activePublishVerification(event.publish_id, now)?.id !== event.id) {
        markDelivery(conn, event.id, channel.channel, "skipped", null, now);
        continue;
      }
      const context = eventCardContext(event, { includeRemoved: true });
      card = renderEventCard(event, context, { now });
      if (!card && event.type === "publish.needs_followup") {
        markDelivery(conn, event.id, channel.channel, "skipped", null, now);
      }
    }
    if (!card) continue; // 内部 trace，不该打扰人
    // 这一类在系统页「通知」里关了：记成已跳过（重新打开后不会把旧的一股脑补发），不发卡片。
    if (!settings.kinds[cardKindOf(event.type)]) {
      markDelivery(conn, event.id, channel.channel, "skipped", null, now);
      continue;
    }

    try {
      const { messageId } = await channel.send({
        openId: binding.external_user_id,
        card,
        idempotencyKey: `event:${event.id}`.slice(0, 50),
      });
      markDelivery(conn, event.id, channel.channel, "sent", messageId ?? null, now);
      reportCardSent(now);
      sent += 1;
    } catch (err) {
      const existing = conn.prepare("SELECT id, attempted FROM delivery WHERE event_id=? AND channel=?").get(event.id, channel.channel);
      if (existing) {
        conn.prepare("UPDATE delivery SET state='failed', attempted=attempted+1, sent_at=? WHERE id=?").run(now, existing.id);
      } else {
        conn
          .prepare("INSERT INTO delivery (id, event_id, channel, state, attempted, sent_at) VALUES (?,?,?,'failed',1,?)")
          .run(newId("del"), event.id, channel.channel, now);
      }
      reportCardFailed(err, { eventType: event.type, now });
      log(`[notify] 投递失败 ${event.type}: ${err.message}`);
    }
  }
  return { sent, considered: rows.length };
}

/** 发送失败的原因翻成人话；原文可能带长串标识，截短并去掉像密钥的长串。 */
export function humanizeCardError(message = "") {
  const text = String(message);
  // 请求地址里的 /token 等路径只说明调用了哪个接口，分类只看错误说明和错误码。
  const detail = text.replace(/https?:\/\/[^\s"'<>]+/gi, " ");
  if (/ENOENT|没有找到 lark-cli|spawn .*lark/i.test(detail)) return "发布机上的飞书组件找不到了";
  if (/timeout|超时|ETIMEDOUT|ECONN|ENOTFOUND|network|fetch failed|网络|no such host|dial tcp|\blookup\s|connection refused|connection reset|EAI_AGAIN|proxyconnect/i.test(detail)) {
    return "发布机连不上飞书，可能是网络断了";
  }
  if (/disabled|deactivat|inactive|removed|not (?:exist|found)|已停用|被停用|已删除|99991400|230001|230002/i.test(detail)) return "飞书里的机器人被停用或删除了";
  if (/token|unauthori[sz]ed|授权|expired|99991663|99991668|99991661/i.test(detail)) return "飞书授权失效了";
  if (/permission|scope|权限|99991672|99991679/i.test(detail)) return "飞书没有给机器人发消息的权限";
  const brief = text.replace(/[A-Za-z0-9_-]{32,}/g, "…").replace(/\s+/g, " ").trim().slice(0, 80);
  return brief ? `飞书拒收了这张卡片：${brief}` : "飞书没有收下这张卡片";
}

/**
 * 卡片没送到：记下原因，系统页「通知」据此变红、分段计数加一；留一条事件，不静默（ACC-v3-feishu-05）。
 * 事件只在「刚开始失败」那一下发一次，连着失败不刷屏。
 */
export function reportCardFailed(err, { eventType = null, now = Date.now() } = {}) {
  const prev = getFeishuDelivery();
  const reason = humanizeCardError(err?.message ?? err);
  patchFeishuDelivery({ failure: { at: now, reason, eventType } });
  if (!prev.failure) {
    emit({ type: "channel.card_failed", severity: "warn", payload: { code: "card_send_failed", message: reason, eventType }, dedupeKey: `channel.card_failed:${now}` });
  }
  return reason;
}

/** 送到一张就算好了：清掉「发不出去」。 */
export function reportCardSent(now = Date.now()) {
  const prev = getFeishuDelivery();
  patchFeishuDelivery({ lastOkAt: now, failure: null });
  return Boolean(prev.failure);
}

/**
 * 「通知」分段现在是哪个状态（和设计稿 fs= 对齐，外加 missing）：
 *   missing 发布机上没有飞书组件 / off 不用飞书 / none 没接 / qr 等你扫码（建应用或授权）/
 *   sub 差一步：让卡片上的按钮能点 / ok 接好了 / bad 卡片发不出去
 * 纯函数：输入全是事实，页面、命令行、测试读同一份结论。
 */
export function feishuState({ installed = true, skipped = false, creating = false, authorizing = false, configured = false, authorized = false, bound = false, subscribed = null, failure = null } = {}) {
  if (skipped && !bound) return "off";
  if (!installed) return "missing";
  // 重新接的时候（卡片发不出去后点「重新接」）：正在扫码就是扫码，不能还停在红色上。
  if (creating || authorizing) return "qr";
  if (bound && failure) return "bad";
  // 应用建好了、还没配对：授权这一步接着走（页面自己发起），所以仍算「等你扫码」。
  if (!bound) return configured ? "qr" : "none";
  if (subscribed === true) return "ok";
  return "sub";
}

function markDelivery(conn, eventId, channelName, state, messageId, now) {
  const existing = conn.prepare("SELECT id FROM delivery WHERE event_id=? AND channel=?").get(eventId, channelName);
  if (existing) {
    conn
      .prepare("UPDATE delivery SET state=?, external_msg_id=?, attempted=attempted+1, sent_at=? WHERE id=?")
      .run(state, messageId, now, existing.id);
  } else {
    conn
      .prepare("INSERT INTO delivery (id, event_id, channel, state, external_msg_id, attempted, sent_at) VALUES (?,?,?,?,?,1,?)")
      .run(newId("del"), eventId, channelName, state, messageId, now);
  }
}

/** 只给测试与卡片文案用：一个动作值能存活多久。 */
export const actionExpiry = (now = Date.now()) => now + CARD_TTL_MS;

const OLD_CARD_GUIDE = "这张卡片太旧了，到发布机的「今天」页处理";
const REFRESHED_CARD_GUIDE = "卡片已刷新，再点一次";

function describePlanApply({ created = [], rejected = [], skipped = [] } = {}) {
  const reasons = [...rejected, ...skipped].map(({ platform, reason }) =>
    `${platformLabel(platform)}：${cardGuidance(reason, "生成条件已变化")}`);
  const summary = created.length ? `已补上 ${created.length} 条，等你确认。` : "这次没有补上平台稿。";
  return [summary, ...reasons].join("\n");
}

const RESULT_TEXT = {
  "plan.apply": describePlanApply,
  "publish.retry": () => "已重新排队，马上会再试一次。",
  "publish.drop": () => "你选了不发了。记录留在作品页。",
  "publish.ack": (r) => r?.message ?? "已记下：你知道这条发布被锁成了私享。",
  "publish.unskip": () => "已恢复为待确认。",
  "publish.confirm": () => "已记下：这条由你确认发布。",
  "publish.release": () => "已放行公开。",
  "account.reauth": (r, { accountId }) => r?.started ? "已发起重新授权。" : accountReauthGuide(getAccount(accountId)?.platform),
  "account.mode": (r) => `已切换为${r?.mode === "manual" ? "手动" : "自动"}。`,
  "collect.now": (r) => r?.message ?? "已排队重抓，完成后这张卡会自动更新。",
};

const describe = (command, result, args) => (RESULT_TEXT[command]?.(result, args) ?? "已完成。");

/**
 * 前三道闸里「是谁点的、按钮坏没坏、过没过期」：executeAction 与卡片翻页（card.*）共用同一份，
 * 不会出现两处判断不一致。失败时带 code，通道据此决定要不要动那张卡片（别人点的不该把卡片弄没）。
 */
function preflight({ action, operator, binding, now }) {
  if (!binding?.external_user_id) return { ok: false, code: "unbound", message: "还没有配对飞书账号。" };
  if (!operator || operator !== binding.external_user_id) {
    return { ok: false, code: "operator", message: "这个按钮不属于当前配对的飞书账号。" };
  }
  let parsed;
  try {
    parsed = typeof action === "string" ? JSON.parse(action) : action;
  } catch {
    return { ok: false, code: "broken", message: "按钮数据坏了，没法执行。" };
  }
  if (!parsed?.cmd) return { ok: false, code: "broken", message: "按钮数据坏了，没法执行。" };
  if (!Number.isFinite(parsed.exp) || parsed.exp < now) {
    return { ok: false, code: "expired", message: OLD_CARD_GUIDE, parsed };
  }
  return { ok: true, parsed };
}

/**
 * Validates and executes one card button press.
 *
 * `operator` is the Feishu open_id that pressed it; anything other than the paired account is
 * refused. All four gates (operator / expiry / remote-allowlist / idempotency) are checked before
 * a handler runs — a card is a remote control, so it needs the same care as any remote command.
 */
export async function executeAction({ action, operator, binding, handlers = {}, now = Date.now(), log = console.warn } = {}) {
  const gate = preflight({ action, operator, binding, now });
  if (!gate.ok) return { ok: false, code: gate.code, message: gate.message };
  const parsed = gate.parsed;

  const command = findCommand(parsed.cmd);
  if (!command) return { ok: false, message: "这个按钮已经不可用。" };
  if (!command.remote) return { ok: false, message: "这个操作只能在电脑上执行。" };

  const conn = open();
  if (parsed.key) {
    const done = conn.prepare("SELECT result, reason FROM command_audit WHERE idempotency_key=?").get(parsed.key);
    if (done) return { ok: done.result === "ok", duplicate: true, message: `已经处理过。${cardGuidance(done.reason)}` };
  }

  let args;
  try {
    args = parseArgs(command, parsed.args ?? {});
  } catch {
    return { ok: false, message: "按钮里的信息不完整，请到发布机的「今天」页处理。" };
  }
  if (command.name === "plan.apply" && (!parsed.key || !args.group?.trim() || !args.accounts?.length ||
      args.accounts.some((id) => typeof id !== "string" || !id.trim()))) {
    return { ok: false, message: "补稿按钮没有指定账号组和账号，请重新打开确认卡。" };
  }

  const handler = handlers[command.name];
  if (!handler) return { ok: false, message: "发布机暂时无法处理这个操作。" };

  const id = newId("cmd");
  const confirming = CONFIRM_COMMANDS.has(command.name);
  const audit = (result, reason) => {
    try {
      conn
        .prepare("INSERT OR IGNORE INTO command_audit (id, name, actor, origin, args_json, result, reason, idempotency_key, created_at) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(id, command.name, `feishu:${operator}`, "feishu", JSON.stringify(args), result, reason.slice(0, 500), parsed.key ?? null, now);
    } catch (err) {
      if (!confirming) throw err;
      log(`[channel] ${command.name} 审计写入失败：${err.message}`);
    }
  };
  let result;
  try {
    result = handler(args);
    // 同步命令在让出事件循环前记完审计，连着收到两个确认按钮时只执行第一次。
    if (typeof result?.then === "function") result = await result;
  } catch (err) {
    if (confirming && err.code === "publish_busy") return { ok: false, code: err.code, message: err.message };
    audit("error", String(err.message));
    return { ok: false, message: err.message, ...(confirming && err.code === "publish_outcome_unknown" ? { code: err.code } : {}) };
  }

  const text = describe(command.name, result, args);
  audit("ok", text);
  return { ok: true, message: text, result };
}

// ---------------------------------------------------------------------------------------------
// 新作品确认流程（#150，ACC-v2-card-*）。
//
//   新作品直接发第 1 支成片确认卡片 ──确认 / 先不发──▶ 第 2 支 …
//
// 没有会话状态：「下一张发什么」每次都从数据库当前状态推出（作品里按成片顺序第一支还有待确认
// 平台稿的成片），所以守护进程重启、在电脑上改过、两处同时点，都不会发错或发重。
// 真正改数据的命令走 executeAction（四道闸）；这里只管翻页、拼卡片、原地更新。
// ---------------------------------------------------------------------------------------------

// 翻页按钮来自 commands.mjs 的 CARD_VIEWS（单一来源）。表单提交是 publish.edit 命令本身（带 cutId、没有
// publishId）；card.save_edit 是改造前发出去的旧卡片上的提交按钮，24 小时内仍要能点。
const LEGACY_SAVE = "card.save_edit";
const isFormSubmit = (cmd, args) => cmd === LEGACY_SAVE || (cmd === "publish.edit" && args?.cutId != null && args?.publishId == null);
const isStripLinks = (cmd, args) => cmd === "publish.edit" && args?.stripLinks === true && typeof args.publishId === "string";
const isNav = (cmd) => Boolean(findCardView(cmd));
const STATE_COMMANDS = new Set(["publish.approve", "publish.skip", "publish.now", "publish.manual"]);
const CONFIRM_COMMANDS = new Set(["publish.approve", "publish.now"]);

const peekCmd = (action) => {
  try {
    return (typeof action === "string" ? JSON.parse(action) : action)?.cmd;
  } catch {
    return undefined;
  }
};

const jsonOr = (text, fallback = {}) => {
  try {
    return text ? JSON.parse(text) : fallback;
  } catch {
    return fallback;
  }
};

/** 账号组多于一个时标题带组名；只有一个时不带（ACC-v2-card-03）。 */
function groupNameOf(groupId) {
  if (!groupId || listGroups().length <= 1) return null;
  return open().prepare("SELECT name FROM account_group WHERE id = ?").get(groupId)?.name ?? null;
}

function loadCut(cutId) {
  const rows = open()
    .prepare(
      `SELECT p.id AS publish_id, p.state, p.mode, p.visibility, p.skipped_individually, p.scheduled_at, p.requested_at, p.time_source, p.overrides_json, p.account_id, p.version_id, p.work_id, p.error_code, p.error_message,
              a.platform, a.display_name, a.removed_at, a.group_id, a.state AS account_state,
              c.id AS cut_id, c.title AS cut_title, w.title AS work_title, w.meta_json AS work_meta_json, v.meta_json AS version_meta
         FROM publish p
         JOIN account a ON a.id = p.account_id
         JOIN cut c ON c.id = p.cut_id
         JOIN work w ON w.id = p.work_id
         LEFT JOIN cut_version v ON v.id = p.version_id
        WHERE p.cut_id = ?
        ORDER BY p.rowid`, // 按建稿顺序：同一毫秒建的不能靠随机 id 排，卡片上的行序会飘
    )
    .all(cutId);
  const confirmable = rows.filter((r) => isCutConfirmable(r) && !r.removed_at);
  return {
    rows,
    batch: confirmable.filter((r) => !PER_ITEM_PLATFORMS.includes(r.platform)),
    perItem: confirmable.filter((r) => PER_ITEM_PLATFORMS.includes(r.platform)),
    first: rows[0] ?? null,
  };
}

const toRow = (r, found = {}) => ({
  ...effectiveCopyOfRow(r), publishId: r.publish_id, platform: r.platform, at: timeUnset(r) ? null : r.scheduled_at, blockers: found[r.publish_id] ?? [],
  ...(r.platform === "youtube" ? { visibility: youtubeVisibilityOf(r) } : {}),
  ...(r.error_code === MISSED_WHILE_LOGGED_OUT ? { reconfirmReason: r.error_message } : {}),
});

function confirmCardRow(r, found, now) {
  const row = toRow(r, found);
  if (timeUnset(r)) return row;
  const { at, originalAt } = suggestedSchedule({ ...r, id: r.publish_id }, now);
  return { ...row, at, originalAt };
}

/** 缺稿和被挡住的稿用作品页同一份数据。被挡住的不带核对标记，确认时照旧在回执里说明。 */
const readingOf = (handlers, cutId, { work_id: workId, group_id: group }) => {
  try {
    const cut = handlers["work.show"]?.({ workId, group }).work.cuts.find((c) => c.id === cutId);
    return {
      missing: cut?.missing ?? [],
      blocked: new Set((cut?.publishes ?? []).filter((p) => confirmationBlockers(p.blockers ?? []).length).map((p) => p.id)),
    };
  } catch {
    return { missing: [], blocked: new Set() };
  }
};

/** 这支成片在作品里排第几、一共几支（不算整支已取消的）。 */
function cutPosition(workId, cutId) {
  const ids = open()
    .prepare(
      `SELECT c.id FROM cut c WHERE c.work_id = ?
          AND EXISTS (SELECT 1 FROM publish p WHERE p.cut_id = c.id AND p.state != 'canceled')
        ORDER BY c.position, c.created_at`,
    )
    .all(workId)
    .map((r) => r.id);
  return { index: Math.max(ids.indexOf(cutId), 0) + 1, total: Math.max(ids.length, 1) };
}

const whenOf = (args) => (args?.when === "now" ? "now" : "scheduled");

function renderConfirm(cutId, { handlers, now, note = null, when = "scheduled", arrival = null, groupId = null, retry = null }) {
  const { batch, perItem, first } = loadCut(cutId);
  const target = groupId ? [...batch, ...perItem].find((row) => row.group_id === groupId) : batch[0] ?? perItem[0];
  if (!target) return null;
  const { index, total } = cutPosition(first.work_id, cutId);
  const found = publishBlockers([...batch, ...perItem].map((r) => r.publish_id));
  const { missing, blocked } = readingOf(handlers, cutId, target);
  const choice = confirmChoice({ cutId, now, blocked });
  if (retry && when === "scheduled") {
    choice.seen = retry.args.seen ?? null;
    choice.choice = retry.args.at == null ? null : { ...choice.choice, at: retry.args.at, fixed: choice.choice?.fixed ?? [] };
  }
  const card = buildConfirmCard({
    ...choice,
    cut: { id: cutId, title: first.cut_title },
    index,
    total,
    workTitle: first.work_title,
    aiGenerated: aiGeneratedOfWork(first.work_meta_json),
    rows: batch.map((r) => confirmCardRow(r, found, now)),
    missing,
    groupId: target.group_id,
    groupName: groupNameOf(target.group_id),
    perItem: perItem.map((r) => ({ ...confirmCardRow(r, found, now), needsPrivacy: Boolean(missingPlatformSettings(r)) })),
    arrival,
    now,
    note,
    when,
  });
  if (retry) {
    const actions = cardActions(card);
    const button = actions.find((value) => value.cmd === retry.cmd && whenOf(value.args) === when);
    if (!button) return null;
    for (const value of actions) {
      value.exp = Math.min(value.exp, retry.exp);
      if (retry.key && value.cmd === retry.cmd) value.key = retry.key;
    }
    Object.assign(button, retry);
  }
  return card;
}

function busyConfirmCard(parsed, message, { handlers, now, log }) {
  const when = whenOf(parsed.args);
  if (parsed.args?.cutId) {
    try {
      const card = renderConfirm(parsed.args.cutId, {
        handlers, now, when, retry: parsed, note: { error: true, text: message },
      });
      if (card) return card;
    } catch (err) {
      log(`[channel] 重画确认卡失败：${err.message}`);
    }
  }
  const fallback = resultCard("发布机正忙", message, { ok: false });
  fallback.elements.push({ tag: "action", actions: [{
    tag: "button", type: "primary", text: { tag: "plain_text", content: parsed.cmd === "publish.now" || when === "now" ? "现在发" : "按时间发" },
    value: parsed,
  }] });
  return fallback;
}

function renderEdit(cutId, { now, note = null, when = "scheduled" } = {}) {
  const { batch, first } = loadCut(cutId);
  if (!batch.length) return null;
  return buildEditCard({
    cut: { id: cutId, title: first.cut_title },
    rows: batch.map((r) => toRow(r)),
    groupName: groupNameOf(batch[0].group_id),
    now,
    note,
    when,
  });
}

/** 下一张是按成片顺序第一支还有待确认平台稿的成片。 */
function nextCut(workId, excludeCutId = null) {
  return open()
    .prepare(
      `SELECT p.cut_id FROM publish p
         JOIN account a ON a.id = p.account_id
         JOIN cut c ON c.id = p.cut_id
        WHERE p.work_id = ? AND p.state = 'pending_confirm' AND a.removed_at IS NULL
          AND (? IS NULL OR p.cut_id != ?)
        ORDER BY c.position, c.created_at, p.rowid LIMIT 1`,
    )
    .get(workId, excludeCutId, excludeCutId)?.cut_id;
}

function renderArrival(workId, { handlers, now, note = null, fromRelay = false }) {
  const cutId = workId && nextCut(workId);
  if (!cutId) return null;
  const rows = open().prepare(
    `SELECT p.id, p.cut_id, a.platform, w.title FROM publish p JOIN account a ON a.id = p.account_id JOIN work w ON w.id = p.work_id
      WHERE p.work_id = ? AND p.state = 'pending_confirm' AND a.removed_at IS NULL`,
  ).all(workId);
  const found = publishBlockers(rows.map((r) => r.id));
  const readyCount = rows.filter((r) => !confirmationBlockers(found[r.id]).length).length;
  const relaySummary = fromRelay ? relayArrivalMessage(rows[0].title, readyCount) : null;
  const blockedLines = blockedSentences(rows.filter((r) => r.cut_id !== cutId).map((r) => ({ platform: r.platform, blockers: found[r.id] })));
  return renderConfirm(cutId, { handlers, now, note, arrival: { readyCount, relaySummary, blockedLines } });
}

async function sendNext({ workId, channel, binding, handlers, now, log, excludeCutId = null }) {
  const cutId = nextCut(workId, excludeCutId);
  if (!cutId) return false;
  const card = renderConfirm(cutId, { handlers, now });
  if (!card) return false;
  await channel.send({
    openId: binding.external_user_id,
    card,
    idempotencyKey: `card:cut:${cutId}`,
  });
  log(`[card] 发出下一张：成片 ${cutId}`);
  return true;
}

const cutOfPublish = (publishId) => open().prepare("SELECT cut_id, work_id FROM publish WHERE id = ?").get(publishId) ?? null;

function deliveredEvent(channel, messageId) {
  if (!messageId) return null;
  const row = open().prepare(
    `SELECT e.* FROM event e JOIN delivery d ON d.event_id = e.id
      WHERE d.channel = ? AND d.external_msg_id = ? AND d.state = 'sent'`,
  ).get(channel, messageId);
  return row ? parsePayload(row) : null;
}

function refreshEventCard(event, now) {
  const context = eventCardContext(event);
  const { publish, account } = context;
  if (event.type.startsWith("account.")) {
    if (!account || !["expiring", "expired", "banned"].includes(account.state)) return null;
    const type = `account.${account.state}`;
    if (type !== event.type) event = { ...event, type, payload: { accountId: account.id } };
  } else {
    if (!publish || !account) return null;
    if (event.type === "publish.failed" && publish.state !== "failed") return null;
    if (event.type === "publish.needs_human" && !["notify_pending", "draft_pending"].includes(publish.state)) return null;
    if (event.type === "collect.degraded" && !["published", "published_limited"].includes(publish.state)) return null;
    if (event.type === "publish.failed" && publish.error_code) {
      event = { ...event, payload: { ...event.payload, code: publish.error_code, message: publish.error_message } };
    }
  }
  return renderEventCard(event, context, { now, note: REFRESHED_CARD_GUIDE, actionKey: `${event.id}:${now}` });
}

// 过期点击只读现状。按钮上的操作和表单字段都要等人对刷新后的卡片再点一次。
function refreshExpiredCard({ parsed: { cmd, args = {} }, channel, evt, handlers, now }) {
  if (!findCommand(cmd)?.remote && !isNav(cmd) && cmd !== LEGACY_SAVE) return null;
  const note = { text: REFRESHED_CARD_GUIDE };
  if (cmd === "card.review" && typeof args?.workId === "string") {
    const event = deliveredEvent(channel.channel, evt.message_id);
    return renderArrival(args.workId, { handlers, now, note, fromRelay: event?.payload?.fromRelay });
  }
  if (cmd === "publish.unskip" && Array.isArray(args.publishIds)) {
    const { first, rows } = undoRows(args);
    if (!rows.length) return null;
    return buildCardResult({
      title: `${first.cut_title} · 先不发`, lines: [REFRESHED_CARD_GUIDE], groupName: groupNameOf(first.group_id),
      undo: undoAction(rows.map((r) => r.publish_id), `${args.publishId}:${now}`), now,
    });
  }
  if (isStripLinks(cmd, args)) {
    const cut = cutOfPublish(args.publishId);
    return cut?.cut_id ? renderConfirm(cut.cut_id, { handlers, now, note }) : null;
  }
  if (cmd === "plan.apply" && typeof args?.cutId === "string") {
    return renderConfirm(args.cutId, { handlers, now, note, groupId: args.group });
  }
  const inFlow = isNav(cmd) || isFormSubmit(cmd, args) || STATE_COMMANDS.has(cmd);
  if (inFlow && typeof args?.cutId === "string") {
    // 旧 card.edit 也用于切换发布方式，不能把这次已过期的选择带进确认卡。
    const when = cmd === "card.edit" ? "scheduled" : whenOf(args);
    return renderConfirm(args.cutId, { handlers, now, note, when });
  }
  if (inFlow && typeof args?.publishId === "string") {
    const cut = cutOfPublish(args.publishId);
    if (!cut?.cut_id) return null;
    const publish = loadCut(cut.cut_id).rows.find((row) => row.publish_id === args.publishId);
    if (!publish || publish.removed_at || !isCutConfirmable(publish)) return null;
    // 旧版单条小红书卡仍能重画，保持原先只对这条稿操作的范围。
    if (publish.platform === "xiaohongshu") {
      const row = confirmCardRow(publish, publishBlockers([publish.publish_id]), now);
      return buildXhsCard({ ...row, ...confirmChoice({ publishId: publish.publish_id, now }), workTitle: publish.work_title, cutTitle: publish.cut_title, groupName: groupNameOf(publish.group_id), now, note });
    }
    return null;
  }
  const event = deliveredEvent(channel.channel, evt.message_id);
  return event ? refreshEventCard(event, now) : null;
}

function resultFor(cmd, res, args, cutTitle, now, cutRows, key) {
  const r = res.result ?? {};
  if (cmd === "publish.skip") {
    const publishIds = r.skipped?.map((item) => item.publishId) ?? (args.publishId ? [args.publishId] : []);
    return { title: `${cutTitle} · 先不发`, lines: [args.publishId ? "这条先不发。" : "这支先不发。"], undo: undoAction(publishIds, key), now };
  }
  if (cmd === "publish.approve" && args.cutId) {
    const immediate = args.when === "now";
    const approved = r.approved ?? [];
    const heldForLogin = approved.some((a) => a.waitingForLogin);
    const lines = [`已确认 ${approved.length} 条${heldForLogin ? "。" : immediate ? "，现在发：" : "，按时间发："}`];
    for (const a of approved) lines.push(`${platformLabel(a.platform)}　${a.waitingForLogin ? reloginCardLine(a.platform, true) : immediate ? "现在发" : formatWhen(a.scheduledAt, now)}`);
    for (const x of r.removed ?? []) {
      const name = cutRows.find((row) => row.publish_id === x.publishId)?.display_name?.trim() || "账号";
      lines.push(`没带上：${platformLabel(x.platform)} ${name} 已从账号组移除`);
    }
    for (const x of r.blocked ?? []) lines.push(`没带上：${platformLabel(x.platform)} ${cardGuidance(x.reason, "这条稿还需要处理")}。${WORK_PAGE_GUIDE}`);
    for (const x of r.held ?? []) lines.push(`等确认：${cardGuidance(x.reason, WORK_PAGE_GUIDE)}`);
    if (r.incomplete?.length) lines.push(TIKTOK_PRIVACY_GUIDE);
    else if (r.perItem?.length) lines.push(TIKTOK_REVIEW_GUIDE);
    return { title: `${cutTitle} · 已确认`, lines };
  }
  const item = r.approved?.[0] ?? r;
  const who = platformLabel(item.platform ?? "xiaohongshu");
  if (item.waitingForLogin) return { title: `${who} · 已确认`, lines: [reloginCardLine(item.platform, true)] };
  if (cmd === "publish.approve") return { title: `${who} · 已确认`, lines: [`${who}　${formatWhen(item.scheduledAt, now)} 发。`] };
  if (cmd === "publish.now") return { title: `${who} · 现在发`, lines: [`${who}　已排到现在发。`] };
  return { title: `${who} · 你自己发`, lines: [`${who}　不自动发了：在 App 里发完后点「我已发布」。`] };
}

/**
 * 飞书按钮事件的入口（daemon 的 onAction 只调这一个）。
 * `evt` 是通道交回来的：{ action_value, operator_id, message_id, form_value? }。
 * 新作品确认流程里的按钮在这里处理；其余按钮（重试、重新授权…）照旧走 executeAction 再原地更新成一句结论。
 */
export async function handleCardEvent({ evt, channel, binding, handlers = {}, log = () => {}, now = Date.now() } = {}) {
  const gate = preflight({ action: evt.action_value, operator: evt.operator_id, binding, now });
  const cmd = gate.parsed?.cmd ?? peekCmd(evt.action_value);
  const inFlow = isNav(cmd) || isFormSubmit(cmd, gate.parsed?.args) || STATE_COMMANDS.has(cmd);

  // 别人点的（或没配对）：照旧拒绝，但不动这张卡片——不该因为别人乱点，把你的确认卡弄没了。
  if (!gate.ok && ["operator", "unbound"].includes(gate.code)) {
    log(`[channel] ✗ ${gate.message}`);
    return gate;
  }

  // 旧卡上的已移除操作只刷新卡片，避免修改用户文案。
  const removedAction = gate.ok && isStripLinks(cmd, gate.parsed.args);
  if (removedAction || (gate.code === "expired" && Number.isFinite(gate.parsed.exp))) {
    const card = refreshExpiredCard({ parsed: gate.parsed, channel, evt, handlers, now });
    const updated = await updateCard(channel, evt, card ?? buildCardResult({ title: "卡片已过期", lines: [OLD_CARD_GUIDE] }), log);
    const message = card && updated ? REFRESHED_CARD_GUIDE : OLD_CARD_GUIDE;
    log(`[channel] ${message}`);
    return { ok: Boolean(removedAction && card && updated), ...(gate.code ? { code: gate.code } : {}), message };
  }

  if (gate.ok) {
    const parsed = gate.parsed;
    const context = { parsed, evt, channel, binding, handlers, log, now };
    if (cmd === "plan.apply") return fillMissingDrafts(context);
    if (cmd === "publish.unskip" && Array.isArray(parsed.args?.publishIds)) return undoSkip(context);
    if (cmd === "collect.now" && typeof parsed.args?.publishId === "string" && evt.message_id) return collectForCard(context);
  }

  if (!gate.ok || !inFlow) {
    // 旧按钮：行为不变。
    const res = await executeAction({ action: evt.action_value, operator: evt.operator_id, binding, handlers, now });
    log(`[channel] ${res.ok ? "✓" : "✗"} ${res.message}`);
    await updateCard(channel, evt, resultCard(res.ok ? "已处理" : "没有执行", cardGuidance(res.message, "请到发布机的「今天」页查看。"), { ok: res.ok }), log);
    return res;
  }

  const parsed = gate.parsed;
  const args = parsed.args ?? {};
  const op = evt.operator_id;

  if (isNav(cmd) || isFormSubmit(cmd, args)) {
    if (parsed.key && open().prepare("SELECT 1 FROM command_audit WHERE idempotency_key=?").get(parsed.key)) {
      log(`[channel] 重复点击已忽略：${cmd}`);
      return { ok: true, duplicate: true, message: "已经处理过。" };
    }
    return handleNav({ cmd, parsed, args, evt, channel, binding, log, now, handlers });
  }

  // publish.* 真命令：四道闸、审计、幂等都在 executeAction 里。
  const res = await executeAction({ action: parsed, operator: op, binding, handlers, now, log });
  log(`[channel] ${res.ok ? "✓" : "✗"} ${res.message}`);
  if (res.duplicate) return res; // 原卡片已经是结果了，别拿「已经执行过」盖掉它
  if (res.code === "publish_busy") {
    await updateCard(channel, evt, busyConfirmCard(parsed, res.message, { handlers, now, log }), log);
    return res;
  }
  if (res.code === "publish_outcome_unknown") {
    await updateCard(channel, evt, resultCard("请核对发布结果", res.message, { ok: false }), log);
    return res;
  }

  const cutId = args.cutId ?? cutOfPublish(args.publishId)?.cut_id ?? null;
  const { first, rows } = cutId ? loadCut(cutId) : { first: null, rows: [] };
  const workId = first?.work_id;
  const cutTitle = first?.cut_title ?? "";
  const groupName = groupNameOf(first?.group_id);

  if (!res.ok) {
    // 没执行成功（比如账号已移除、状态变了）：能留着按钮就留着并说明原因，否则换成红色结果。
    const cutLevel = Boolean(args.cutId);
    const detail = cardGuidance(res.message, "请到发布机的「今天」页查看原因。");
    const again = cutLevel && cutId ? renderConfirm(cutId, { handlers, now, note: { error: true, text: `没有执行：${detail}` } }) : null;
    await updateCard(channel, evt, again ?? buildCardResult({ title: "没有执行", lines: [detail], ok: false, groupName }), log);
    return res;
  }

  const shown = resultFor(cmd, res, args, cutTitle, now, rows, parsed.key);
  await updateCard(channel, evt, buildCardResult({ ...shown, groupName }), log);
  if (workId) {
    try {
      await sendNext({ workId, channel, binding, handlers, now, log, excludeCutId: args.cutId ?? null });
    } catch (err) {
      log(`[card] 下一张没发出去：${err.message}`);
      await updateCard(channel, evt, buildCardResult({ ...shown, lines: [...shown.lines, "下一张没发出来，到作品页继续确认。"], groupName }), log);
    }
  }
  return res;
}

async function updateCard(channel, evt, card, log) {
  if (!evt.message_id || !card) return false;
  try {
    await channel.updateCard({ messageId: evt.message_id, card });
    return true;
  } catch (err) {
    log(`[channel] 更新卡片失败：${err.message}`);
    return false;
  }
}

const collectCardPrefix = (channel) => `collect.card:${channel}:`;
const pendingCollectClicks = new Set();
const refreshingCollectCards = new Set();

async function collectForCard({ parsed, evt, channel, binding, handlers, log, now }) {
  const conn = open();
  const publishId = parsed.args.publishId;
  const key = `${collectCardPrefix(channel.channel)}${evt.message_id}`;
  if (pendingCollectClicks.has(key) || conn.prepare("SELECT 1 FROM meta WHERE key = ?").get(key)) {
    return { ok: true, duplicate: true, message: "这张卡正在重抓数据。" };
  }
  pendingCollectClicks.add(key);
  try {
    const previous = postStorageReady(conn)
      ? { lastCheckedAt: conn.prepare("SELECT last_checked_at FROM post WHERE publish_id = ?").get(publishId)?.last_checked_at ?? 0 }
      : { lastSnapshot: conn.prepare("SELECT COALESCE(MAX(rowid), 0) AS seq FROM snapshot WHERE publish_id = ?").get(publishId).seq };
    const res = await executeAction({ action: parsed, operator: evt.operator_id, binding, handlers, now });
    if (res.duplicate) return res;
    const runId = res.result?.targets?.find((target) => target.publishId === publishId)?.runId;
    if (res.ok && runId) {
      // 与这一次采集任务绑定，进程重启后也会更新点按钮的那张卡。
      const record = { publishId, runId, ...previous, messageId: evt.message_id, operator: evt.operator_id, requestedAt: now };
      conn.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run(key, JSON.stringify(record));
      return res;
    }
    const message = res.ok ? res.result?.message ?? "没有排到重抓任务。" : cardGuidance(res.message, "发布机没能安排重抓。");
    await updateCard(channel, evt, buildCollectionResult({ error: message, retry: { publishId, key: `${parsed.key}:${now}` }, now }), log);
    log(`[card] 重抓没有排队：${message}`);
    return { ok: Boolean(res.ok && res.result?.message), message };
  } finally {
    pendingCollectClicks.delete(key);
  }
}

async function refreshCollectedCards({ conn, channel, binding, log, now }) {
  const prefix = collectCardPrefix(channel.channel);
  const rows = conn.prepare("SELECT key, value FROM meta WHERE key GLOB ?").all(`${prefix}*`);
  for (const { key, value } of rows) {
    const record = JSON.parse(value);
    const { publishId, runId, lastSnapshot, lastCheckedAt, messageId, operator, requestedAt, retryAt = 0 } = record;
    if (operator !== binding.external_user_id || now - requestedAt > 7 * CARD_TTL_MS) {
      conn.prepare("DELETE FROM meta WHERE key = ? AND value = ?").run(key, value);
      continue;
    }
    if (now < retryAt || refreshingCollectCards.has(key)) continue;
    const run = conn.prepare(
      `SELECT r.state FROM run r JOIN publish p ON p.id=? WHERE r.id=?
        AND ((r.kind='collect' AND r.target_id=p.id) OR (r.kind='list_head' AND r.lane=p.account_id))`,
    ).get(publishId, runId);
    if (run && ["queued", "running"].includes(run.state)) continue;
    const publish = getPublishRow(publishId);
    const snapshot = run?.state === "done" && (postStorageReady(conn)
      ? conn.prepare(
        `SELECT s.status, s.metrics_json FROM post p JOIN post_snapshot s ON s.post_id = p.id
          WHERE p.publish_id = ? AND p.last_checked_at > ? ORDER BY s.captured_at DESC LIMIT 1`,
      ).get(publishId, lastCheckedAt ?? requestedAt)
      : conn.prepare(
        "SELECT status, metrics_json FROM snapshot WHERE publish_id = ? AND rowid > ? ORDER BY captured_at DESC, rowid DESC LIMIT 1",
      ).get(publishId, lastSnapshot ?? 0));
    const error = run?.state === "failed" ? "这次重抓失败了，可以再试一次。" : null;
    const card = buildCollectionResult({
      platform: publish?.platform, snapshot: snapshot && { status: snapshot.status, metrics: jsonOr(snapshot.metrics_json) },
      error, retry: publish && { publishId, key: `collect:${runId}:retry` }, now,
    });
    refreshingCollectCards.add(key);
    try {
      await channel.updateCard({ messageId, card });
      conn.prepare("DELETE FROM meta WHERE key = ? AND value = ?").run(key, value);
      reportCardSent(now);
    } catch (err) {
      reportCardFailed(err, { eventType: "collect.degraded", now });
      conn.prepare("UPDATE meta SET value = ? WHERE key = ? AND value = ?").run(JSON.stringify({ ...record, retryAt: now + RETRY_AFTER_MS }), key, value);
      log(`[channel] 更新采集结果失败：${err.message}`);
    } finally {
      refreshingCollectCards.delete(key);
    }
  }
}

function undoAction(publishIds, key) {
  if (!publishIds.length) return null;
  return { args: { publishId: publishIds[0], publishIds }, key: `${key}:undo:${publishIds[0]}` };
}

function undoRows({ publishId, publishIds }) {
  const cutId = typeof publishId === "string" ? cutOfPublish(publishId)?.cut_id : null;
  if (!cutId || !publishIds.includes(publishId)) return { rows: [], first: null, cutId };
  const { rows, first } = loadCut(cutId);
  return { rows: rows.filter((r) => r.state === "skipped" && publishIds.includes(r.publish_id)), first, cutId };
}

async function undoSkip({ parsed, evt, channel, binding, handlers, log, now }) {
  const { cutId, rows, first } = undoRows(parsed.args);
  const failures = [];
  for (const row of rows) {
    const publishId = row.publish_id;
    const res = await executeAction({ action: { ...parsed, args: { publishId }, key: `${parsed.key}:${publishId}` },
      operator: evt.operator_id, binding, handlers, now });
    if (!res.ok) failures.push(`${platformLabel(row.platform)}：${cardGuidance(res.message, WORK_PAGE_GUIDE)}`);
  }
  if (failures.length) {
    const remaining = undoRows(parsed.args).rows;
    await updateCard(channel, evt, buildCardResult({ title: "有平台稿没能撤销", lines: failures, ok: false,
      groupName: groupNameOf(first?.group_id), undo: undoAction(remaining.map((r) => r.publish_id), `${parsed.key}:${now}`), now }), log);
    return { ok: false, message: failures.join("；") };
  }
  const message = rows.length ? "已撤销，回到待确认。" : "已经处理过。";
  const card = cutId && renderConfirm(cutId, { handlers, now, note: { text: message } });
  await updateCard(channel, evt, card || buildCardResult({ title: "没有等确认的平台稿", lines: [message] }), log);
  return { ok: true, message, ...(rows.length ? {} : { duplicate: true }) };
}

async function fillMissingDrafts({ parsed, evt, channel, binding, handlers, log, now }) {
  const res = await executeAction({ action: parsed, operator: evt.operator_id, binding, handlers, now });
  if (res.duplicate) return res;
  const { cutId, group } = parsed.args ?? {};
  const created = Boolean(res.result?.created?.length);
  const message = cardGuidance(res.message, "没有补上平台稿，请重新打开确认卡。");
  const note = { error: !created, text: message };
  const card = typeof cutId === "string" && renderConfirm(cutId, { handlers, now, note, groupId: group });
  await updateCard(channel, evt, card || buildCardResult({
    title: created ? "已补稿，等你确认" : "没有补上平台稿", lines: [message], ok: created,
  }), log);
  log(`[card] 补稿：${message}`);
  return res;
}

function recordNav({ cmd, parsed, args, operator, now, text }) {
  if (!parsed.key) return;
  open()
    .prepare("INSERT OR IGNORE INTO command_audit (id, name, actor, origin, args_json, result, reason, idempotency_key, created_at) VALUES (?,?,?,?,?,'ok',?,?,?)")
    .run(newId("cmd"), cmd, `feishu:${operator}`, "feishu", JSON.stringify(args), text, parsed.key, now);
}

async function handleNav({ cmd, parsed, args, evt, channel, binding, log, now, handlers }) {
  const done = { ok: true, message: "已处理。" };
  const gone = async (cutId) => {
    const first = loadCut(cutId).first;
    await updateCard(channel, evt, buildCardResult({ title: first?.cut_title ?? "这支成片", lines: ["这支成片已经处理过了，没有等确认的平台稿。"], groupName: groupNameOf(first?.group_id) }), log);
    return done;
  };

  // 翻页的处理函数按 CARD_VIEWS 的名字登记；表里多一项、这里没登记，下面会直接抛错而不是静默没反应。
  const views = { "card.review": reviewView, "card.show": showView, "card.edit": editView };
  if (findCardView(cmd)) {
    if (!views[cmd]) throw new Error(`CARD_VIEWS 里的 ${cmd} 没有对应的处理函数`);
    return views[cmd]();
  }
  return submitForm();

  async function reviewView() {
    const event = deliveredEvent(channel.channel, evt.message_id);
    const card = renderArrival(args.workId, { handlers, now, fromRelay: event?.payload?.fromRelay });
    const updated = await updateCard(channel, evt, card ?? buildCardResult({ title: "新作品", lines: ["没有等确认的平台稿了。"] }), log);
    if (updated) recordNav({ cmd, parsed, args, operator: evt.operator_id, now, text: "started" });
    return done;
  }

  async function showView() {
    const card = renderConfirm(args.cutId, { handlers, now, when: whenOf(args) });
    return card ? (await updateCard(channel, evt, card, log), done) : gone(args.cutId);
  }
  async function editView() {
    const card = renderEdit(args.cutId, { now, when: whenOf(args) });
    return card ? (await updateCard(channel, evt, card, log), done) : gone(args.cutId);
  }

  async function submitForm() {
    const cutId = args.cutId;
    // 表单提交（publish.edit 带 cutId）：每条改动交给 publish.edit（平台规则、留痕都在命令里）。这里只校验格式。
    const { rows, batch } = loadCut(cutId);
    if (!batch.length) return gone(cutId);
    const form = evt.form_value ?? {};
    const when = whenOf(args);
    const rendered = Array.isArray(args.publishIds)
      ? args.publishIds.map((id) => rows.find((r) => r.publish_id === id)).filter(Boolean)
      : batch;
    if (Array.isArray(args.publishIds) && rendered.length !== args.publishIds.length) {
      const message = "平台稿已经变了，请在刷新后的表单里重新修改。";
      await updateCard(channel, evt, renderEdit(cutId, { now, when, note: { error: true, text: message } }), log);
      return { ok: false, message };
    }
    const names = new Map(editFieldNames(rendered.map((r) => ({ publishId: r.publish_id, platform: r.platform }))).map((field) => [field.publishId, field]));
    const edits = [];
    const problems = [];
    for (const r of batch) {
      const fields = names.get(r.publish_id);
      if (!fields) continue;
      const label = platformLabel(r.platform);
      const rawTitle = form[fields.title];
      const rawBody = form[fields.body];
      const rawAt = form[fields.at];
      const copy = effectiveCopyOfRow(r);
      const change = { publishId: r.publish_id, label };
      if (typeof rawTitle === "string" && rawTitle.trim() !== copy.title) {
        if (!rawTitle.trim()) problems.push(`${label}：标题不能为空`);
        else change.title = rawTitle.trim();
      }
      if (typeof rawBody === "string" && rawBody.trim() !== copy.body) change.body = rawBody.trim();
      if (fields.visibility) {
        const visibility = form[fields.visibility];
        if (typeof visibility === "string" && visibility && visibility !== youtubeVisibilityOf(r)) change.visibility = visibility;
      }
      // 现在发：卡片上没有时间输入，也就不处理时间（ACC-v3-time-06）。
      if (when !== "now" && typeof rawAt === "string" && rawAt.trim()) {
        const at = parsePickerTime(rawAt);
        if (at == null) problems.push(`${label}：时间「${rawAt}」格式不对，应是 2026-11-15 20:00`);
        // 没人定过时间的那一行，选择器是空着给的，填了就是人选的，和建议一样也算。
        else if (args.unsetIds?.includes?.(r.publish_id)) change.at = at;
        // 选择器只到分钟：没动它回来的值和库里（带秒）的时间差不到一分钟，不算改动，别凭空触发一次 publish.edit。
        else if (!Number.isFinite(r.scheduled_at) || formatPickerTime(at) !== formatPickerTime(r.scheduled_at)) change.at = at;
      }
      if (Object.keys(change).length > 2) edits.push(change);
    }
    if (problems.length) {
      await updateCard(channel, evt, renderEdit(cutId, { now, when, note: { error: true, text: problems.join("\n") } }), log);
      return { ok: false, message: problems.join("；") };
    }
    const failures = [];
    for (const { label, ...value } of edits) {
      const res = await executeAction({
        action: { cmd: "publish.edit", args: value, exp: parsed.exp, key: `${parsed.key}:${value.publishId}` },
        operator: evt.operator_id,
        binding,
        handlers,
        now,
      });
      if (!res.ok) failures.push(`${label}：${cardGuidance(res.message, WORK_PAGE_GUIDE)}`);
    }
    if (failures.length) {
      await updateCard(channel, evt, renderEdit(cutId, { now, when, note: { error: true, text: failures.join("\n") } }), log);
      return { ok: false, message: failures.join("；") };
    }
    recordNav({ cmd: "publish.edit", parsed, args, operator: evt.operator_id, now, text: `edited ${edits.length}` });
    const card = renderConfirm(cutId, { handlers, now, when, note: { text: edits.length ? `已改好 ${edits.length} 处，下面是现在的样子。` : "没有改动。" } });
    if (!card) return gone(cutId);
    await updateCard(channel, evt, card, log);
    return done;
  }
}
