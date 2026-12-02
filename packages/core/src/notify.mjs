// 事件 → 手机，按钮 → 命令。这两段是「手机拍板」的全部逻辑，放在 core 里，
// 通道只负责把 JSON 发出去、把点击收回来。
//
// 两条不可妥协的规则：
//   · 投递幂等：同一个事件不会发两次卡片（delivery 行 + event_id 唯一）
//   · 动作幂等：同一张卡点两次只会执行一次（command_audit.idempotency_key 唯一）

import { open, newId, emit } from "./index.mjs";
import { EVENTS } from "./events.mjs";
import { findCommand, findCardView, parseArgs } from "./commands.mjs";
import {
  accountReauthGuide,
  cardGuidance,
  buildEventCard,
  buildNewWorkCard,
  buildConfirmCard,
  buildEditCard,
  buildXhsCard,
  buildCardResult,
  editFieldNames,
  parsePickerTime,
  formatWhen,
  formatPickerTime,
  platformLabel,
  resultCard,
  CARD_TTL_MS,
  cardKindOf,
} from "./cards.mjs";
import { getPublishRow } from "./publish-flow.mjs";
import { approvalLink } from "./approval.mjs";
import { getAccount, getFeishuSettings, getFeishuDelivery, patchFeishuDelivery } from "./store.mjs";
import { isCutConfirmable, PER_ITEM_PLATFORMS, listGroups, effectiveCopy, effectiveTitle, publishBlockers, blockedSentences } from "./store.mjs";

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

function renderEventCard(event, context, options) {
  const { publish } = context;
  const approvalUrl = publish && ["publish.failed", "publish.needs_human"].includes(event.type) ? approvalLink(publish.id) : null;
  return buildEventCard(event, { ...context, ...options, approvalUrl });
}

/**
 * Sends cards for events that have no successful delivery yet. Returns what happened so the
 * daemon can log it; failures are retried (with a cap) instead of being dropped.
 */
export async function deliverPending({ channel, binding, log = () => {}, now = Date.now(), limit = 20 } = {}) {
  if (!binding?.external_user_id) return { sent: 0, skipped: "unbound" };
  // 「不用飞书」：一张都不发。要你确认的只在网页的「今天」里，没有人确认，一条都不会发（ACC-v3-feishu-04）。
  const settings = getFeishuSettings();
  if (settings.off) return { sent: 0, skipped: "off" };
  const conn = open();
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
      const summary = newWorkSummary(event.payload?.workId);
      if (!summary.publishCount) {
        // 投递时已经没有等确认的了（在别处确认或取消）：不打扰，也别每 5 秒重判一次。
        markDelivery(conn, event.id, channel.channel, "skipped", null, now);
        continue;
      }
      card = buildNewWorkCard({ ...summary, eventId: event.id, now, fromRelay: event.payload?.fromRelay });
    } else {
      card = renderEventCard(event, eventCardContext(event, { includeRemoved: true }), { now });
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

const RESULT_TEXT = {
  "publish.retry": () => "已重新排队，马上会再试一次。",
  "publish.drop": () => "你选了不发了。记录留在作品页。",
  "publish.ack": () => "已记下：你知道这条发布被锁成了私享。",
  "publish.unskip": () => "已恢复为待确认。",
  "publish.confirm": () => "已记下：这条由你确认发布。",
  "publish.release": () => "已放行公开。",
  "account.reauth": (r, { accountId }) => r?.started ? "已发起重新授权。" : accountReauthGuide(getAccount(accountId)?.platform),
  "account.mode": (r) => `已切换为${r?.mode === "manual" ? "手动" : "自动"}。`,
  "collect.now": (r) => `已排 ${r?.queued ?? 1} 个采集任务，稍后刷新看数据。`,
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
export async function executeAction({ action, operator, binding, handlers = {}, now = Date.now() } = {}) {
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

  const handler = handlers[command.name];
  if (!handler) return { ok: false, message: "发布机暂时无法处理这个操作。" };

  const id = newId("cmd");
  let result;
  try {
    result = await handler(args);
  } catch (err) {
    conn
      .prepare("INSERT OR IGNORE INTO command_audit (id, name, actor, origin, args_json, result, reason, idempotency_key, created_at) VALUES (?,?,?,?,?,'error',?,?,?)")
      .run(id, command.name, `feishu:${operator}`, "feishu", JSON.stringify(args), String(err.message).slice(0, 500), parsed.key ?? null, now);
    return { ok: false, message: err.message };
  }

  const text = describe(command.name, result, args);
  conn
    .prepare("INSERT OR IGNORE INTO command_audit (id, name, actor, origin, args_json, result, reason, idempotency_key, created_at) VALUES (?,?,?,?,?,'ok',?,?,?)")
    .run(id, command.name, `feishu:${operator}`, "feishu", JSON.stringify(args), text.slice(0, 500), parsed.key ?? null, now);
  return { ok: true, message: text, result };
}

// ---------------------------------------------------------------------------------------------
// 新作品确认流程（#150，ACC-v2-card-*）。
//
//   新作品卡片 ──「开始确认」──▶ 第 1 支成片确认卡片 ──确认 / 先不发──▶ （小红书单独卡片）──▶ 第 2 支 …
//
// 没有会话状态：「下一张发什么」每次都从数据库当前状态推出（作品里按成片顺序第一支还有待确认
// 平台稿的成片），所以守护进程重启、在电脑上改过、两处同时点，都不会发错或发重。
// 真正改数据的只有 publish.* 命令，走 executeAction（四道闸）；这里只管翻页、拼卡片、原地更新。
// ---------------------------------------------------------------------------------------------

// 翻页按钮来自 commands.mjs 的 CARD_VIEWS（单一来源）。表单提交是 publish.edit 命令本身（带 cutId、没有
// publishId）；card.save_edit 是改造前发出去的旧卡片上的提交按钮，24 小时内仍要能点。
const LEGACY_SAVE = "card.save_edit";
const isFormSubmit = (cmd, args) => cmd === LEGACY_SAVE || (cmd === "publish.edit" && args?.cutId != null && args?.publishId == null);
const isNav = (cmd) => Boolean(findCardView(cmd));
const STATE_COMMANDS = new Set(["publish.approve", "publish.skip", "publish.now", "publish.manual"]);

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

/** 「几支成片、几条平台稿」按投递那一刻的真实状态算。 */
function newWorkSummary(workId) {
  const conn = open();
  const work = workId ? conn.prepare("SELECT id, title FROM work WHERE id = ?").get(workId) : null;
  if (!work) return { workId, workTitle: "", cutCount: 0, publishCount: 0, groupName: null };
  const rows = conn
    .prepare(
      `SELECT p.id, p.cut_id, a.group_id, a.platform FROM publish p JOIN account a ON a.id = p.account_id
        WHERE p.work_id = ? AND p.state = 'pending_confirm' AND a.removed_at IS NULL`,
    )
    .all(workId);
  // 带问题的稿不算「等你确认」，问题按平台合并成一两句（和投递回报同一份句子，ACC-confirm-fb-13）。
  const found = publishBlockers(rows.map((r) => r.id));
  const blocked = rows.filter((r) => found[r.id]?.length).map((r) => ({ platform: r.platform, blockers: found[r.id] }));
  return {
    workId,
    workTitle: work.title,
    cutCount: new Set(rows.map((r) => r.cut_id)).size,
    publishCount: rows.length,
    readyCount: rows.length - blocked.length,
    blockedLines: blockedSentences(blocked),
    groupName: groupNameOf(rows[0]?.group_id),
  };
}

/** 账号组多于一个时标题带组名；只有一个时不带（ACC-v2-card-03）。 */
function groupNameOf(groupId) {
  if (!groupId || listGroups().length <= 1) return null;
  return open().prepare("SELECT name FROM account_group WHERE id = ?").get(groupId)?.name ?? null;
}

/** 卡片上这条平台稿的标题 = 适配器真正会发的标题，只读 store.effectiveTitle，不在这里另写回退链。 */
const rowCopy = (r) => effectiveCopy({ overrides: r.overrides_json, versionMeta: r.version_meta, workMeta: r.work_meta_json, cutTitle: r.cut_title, workTitle: r.work_title });

function loadCut(cutId) {
  const rows = open()
    .prepare(
      `SELECT p.id AS publish_id, p.state, p.skipped_individually, p.scheduled_at, p.overrides_json, p.account_id, p.version_id, p.work_id,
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
  return {
    rows,
    batch: rows.filter((r) => isCutConfirmable(r) && !r.removed_at && !PER_ITEM_PLATFORMS.includes(r.platform)),
    first: rows[0] ?? null,
  };
}

const toRow = (r, found = {}) => ({ publishId: r.publish_id, platform: r.platform, title: effectiveTitle(r), body: rowCopy(r).body, tags: rowCopy(r).tags, at: r.scheduled_at, blockers: found[r.publish_id] ?? [] });

/** 缺稿（面板上「补上」的那几行）：core 现算，卡片只展示；handlers 由 handleCardEvent 登记。 */
let cardHandlers = {};
const missingOf = (cutId, workId) => {
  try {
    return cardHandlers["work.show"]?.({ workId }).work.cuts.find((c) => c.id === cutId)?.missing ?? [];
  } catch {
    return [];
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

function renderConfirm(cutId, { now, note = null, when = "scheduled" } = {}) {
  const { batch, first } = loadCut(cutId);
  if (!batch.length) return null;
  const { index, total } = cutPosition(first.work_id, cutId);
  const found = publishBlockers(batch.map((r) => r.publish_id));
  return buildConfirmCard({
    cut: { id: cutId, title: first.cut_title },
    index,
    total,
    workTitle: first.work_title,
    rows: batch.map((r) => toRow(r, found)),
    missing: missingOf(cutId, first.work_id),
    groupName: groupNameOf(batch[0].group_id),
    now,
    note,
    when,
  });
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
function nextCut(workId, excludeCutId) {
  return open()
    .prepare(
      `SELECT p.cut_id FROM publish p
         JOIN account a ON a.id = p.account_id
         JOIN cut c ON c.id = p.cut_id
        WHERE p.work_id = ? AND p.state = 'pending_confirm' AND a.removed_at IS NULL
          AND (? IS NULL OR p.cut_id != ?)
          AND a.platform NOT IN (${PER_ITEM_PLATFORMS.map(() => "?").join(",")})
        ORDER BY c.position, c.created_at, p.rowid LIMIT 1`,
    )
    .get(workId, excludeCutId, excludeCutId, ...PER_ITEM_PLATFORMS)?.cut_id;
}

async function sendNext({ workId, channel, binding, now, log, excludeCutId = null }) {
  const cutId = nextCut(workId, excludeCutId);
  if (!cutId) return false;
  const card = renderConfirm(cutId, { now });
  if (!card) return false;
  await channel.send({
    openId: binding.external_user_id,
    card,
    idempotencyKey: `card:cut:${cutId}:${now}`.slice(0, 50),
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
function refreshExpiredCard({ parsed: { cmd, args = {} }, channel, evt, now }) {
  if (!findCommand(cmd)?.remote && !isNav(cmd) && cmd !== LEGACY_SAVE) return null;
  const note = { text: REFRESHED_CARD_GUIDE };
  if (cmd === "card.review" && typeof args?.workId === "string") {
    const summary = newWorkSummary(args.workId);
    if (!summary.publishCount) return null;
    const event = deliveredEvent(channel.channel, evt.message_id);
    return buildNewWorkCard({ ...summary, eventId: `${event?.id ?? args.workId}:${now}`, fromRelay: event?.payload?.fromRelay, now, note });
  }
  const inFlow = isNav(cmd) || isFormSubmit(cmd, args) || STATE_COMMANDS.has(cmd);
  if (inFlow && typeof args?.cutId === "string") {
    // 旧 card.edit 也用于切换发布方式，不能把这次已过期的选择带进确认卡。
    const when = cmd === "card.edit" ? "scheduled" : whenOf(args);
    return renderConfirm(args.cutId, { now, note, when });
  }
  if (inFlow && typeof args?.publishId === "string") {
    const cut = cutOfPublish(args.publishId);
    if (!cut?.cut_id) return null;
    const publish = loadCut(cut.cut_id).rows.find((row) => row.publish_id === args.publishId);
    if (!publish || publish.removed_at || !isCutConfirmable(publish)) return null;
    // 旧版单条小红书卡仍能重画，保持原先只对这条稿操作的范围。
    if (publish.platform === "xiaohongshu") {
      const row = toRow(publish, publishBlockers([publish.publish_id]));
      return buildXhsCard({ ...row, workTitle: publish.work_title, cutTitle: publish.cut_title, groupName: groupNameOf(publish.group_id), now, note });
    }
    return null;
  }
  const event = deliveredEvent(channel.channel, evt.message_id);
  return event ? refreshEventCard(event, now) : null;
}

function resultFor(cmd, res, args, cutTitle, now, cutRows) {
  const r = res.result ?? {};
  if (cmd === "publish.skip") {
    return { title: `${cutTitle} · 先不发`, lines: [args.publishId ? "这条先不发。" : "这支先不发。", "以后想发，到作品页再确认。"] };
  }
  if (cmd === "publish.approve" && args.cutId) {
    const immediate = args.when === "now";
    const lines = [`已确认 ${r.approved?.length ?? 0} 条，${immediate ? "现在发：" : "按时间发："}`];
    for (const a of r.approved ?? []) lines.push(`${platformLabel(a.platform)}　${immediate ? "现在发" : formatWhen(a.scheduledAt, now)}`);
    for (const x of r.removed ?? []) {
      const name = cutRows.find((row) => row.publish_id === x.publishId)?.display_name?.trim() || "账号";
      lines.push(`没带上：${platformLabel(x.platform)} ${name} 已从账号组移除`);
    }
    for (const x of r.blocked ?? []) lines.push(`没带上：${platformLabel(x.platform)} ${cardGuidance(x.reason, "这条稿还需要处理")}（${cardGuidance(x.nextStep, "到作品页查看")}）`);
    for (const x of r.held ?? []) lines.push(`等确认：${cardGuidance(x.reason, "到作品页查看原因")}`);
    if (r.perItem?.length) lines.push("TikTok 官方接口请到作品页填写设置并确认。");
    return { title: `${cutTitle} · 已确认`, lines };
  }
  const who = platformLabel(r.platform ?? "xiaohongshu");
  if (cmd === "publish.approve") return { title: `${who} · 已确认`, lines: [`${who}　${formatWhen(r.scheduledAt, now)} 发。`] };
  if (cmd === "publish.now") return { title: `${who} · 现在发`, lines: [`${who}　已排到现在发。`] };
  return { title: `${who} · 你自己发`, lines: [`${who}　不自动发了：在 App 里发完后点「我已发布」。`] };
}

/**
 * 飞书按钮事件的入口（daemon 的 onAction 只调这一个）。
 * `evt` 是通道交回来的：{ action_value, operator_id, message_id, form_value? }。
 * 新作品确认流程里的按钮在这里处理；其余按钮（重试、重新授权…）照旧走 executeAction 再原地更新成一句结论。
 */
export async function handleCardEvent({ evt, channel, binding, handlers = {}, log = () => {}, now = Date.now() } = {}) {
  cardHandlers = handlers;
  const gate = preflight({ action: evt.action_value, operator: evt.operator_id, binding, now });
  const cmd = gate.parsed?.cmd ?? peekCmd(evt.action_value);
  const inFlow = isNav(cmd) || isFormSubmit(cmd, gate.parsed?.args) || STATE_COMMANDS.has(cmd);

  // 别人点的（或没配对）：照旧拒绝，但不动这张卡片——不该因为别人乱点，把你的确认卡弄没了。
  if (!gate.ok && ["operator", "unbound"].includes(gate.code)) {
    log(`[channel] ✗ ${gate.message}`);
    return gate;
  }

  if (gate.code === "expired" && Number.isFinite(gate.parsed.exp)) {
    const card = refreshExpiredCard({ parsed: gate.parsed, channel, evt, now });
    const updated = await updateCard(channel, evt, card ?? buildCardResult({ title: "卡片已过期", lines: [OLD_CARD_GUIDE] }), log);
    const message = card && updated ? REFRESHED_CARD_GUIDE : OLD_CARD_GUIDE;
    log(`[channel] ${message}`);
    return { ok: false, code: gate.code, message };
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
  const res = await executeAction({ action: parsed, operator: op, binding, handlers, now });
  log(`[channel] ${res.ok ? "✓" : "✗"} ${res.message}`);
  if (res.duplicate) return res; // 原卡片已经是结果了，别拿「已经执行过」盖掉它

  const cutId = args.cutId ?? cutOfPublish(args.publishId)?.cut_id ?? null;
  const { first, rows } = cutId ? loadCut(cutId) : { first: null, rows: [] };
  const workId = first?.work_id;
  const cutTitle = first?.cut_title ?? "";
  const groupName = groupNameOf(first?.group_id);

  if (!res.ok) {
    // 没执行成功（比如账号已移除、状态变了）：能留着按钮就留着并说明原因，否则换成红色结果。
    const cutLevel = Boolean(args.cutId);
    const detail = cardGuidance(res.message, "请到发布机的「今天」页查看原因。");
    const again = cutLevel && cutId ? renderConfirm(cutId, { now, note: { error: true, text: `没有执行：${detail}` } }) : null;
    await updateCard(channel, evt, again ?? buildCardResult({ title: "没有执行", lines: [detail], ok: false, groupName }), log);
    return res;
  }

  const shown = resultFor(cmd, res, args, cutTitle, now, rows);
  await updateCard(channel, evt, buildCardResult({ ...shown, groupName }), log);
  if (workId) {
    try {
      await sendNext({ workId, channel, binding, now, log, excludeCutId: args.cutId ?? null });
    } catch (err) {
      log(`[card] 下一张没发出去：${err.message}`);
      await updateCard(channel, evt, buildCardResult({ ...shown, lines: [...shown.lines, "下一张没发出来，到作品页继续确认。"], groupName }), log);
    }
  }
  return res;
}

async function updateCard(channel, evt, card, log) {
  if (!evt.message_id) return false;
  try {
    await channel.updateCard({ messageId: evt.message_id, card });
    return true;
  } catch (err) {
    log(`[channel] 更新卡片失败：${err.message}`);
    return false;
  }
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
    const eventId = String(parsed.key ?? "").replace(/:card\.review$/, "");
    const summary = newWorkSummary(args.workId);
    try {
      const sent = await sendNext({ workId: args.workId, channel, binding, now, log });
      if (!sent) {
        await updateCard(channel, evt, buildCardResult({ title: "新作品", lines: ["没有等确认的平台稿了。"], groupName: summary.groupName }), log);
      } else {
        await updateCard(
          channel,
          evt,
          buildCardResult({ title: "开始确认", lines: [`「${summary.workTitle}」一支一支发给你，上一支处理完才发下一支。`], groupName: summary.groupName }),
          log,
        );
      }
      recordNav({ cmd, parsed, args, operator: evt.operator_id, now, text: "started" });
    } catch (err) {
      log(`[card] 开始确认失败：${err.message}`);
      await updateCard(channel, evt, buildNewWorkCard({ ...summary, eventId, now, note: { error: true, text: "没发出来，再点一次。" } }), log);
      return { ok: false, message: err.message };
    }
    return done;
  }

  async function showView() {
    const card = renderConfirm(args.cutId, { now, when: whenOf(args) });
    return card ? (await updateCard(channel, evt, card, log), done) : gone(args.cutId);
  }
  async function editView() {
    const card = renderEdit(args.cutId, { now, when: whenOf(args) });
    return card ? (await updateCard(channel, evt, card, log), done) : gone(args.cutId);
  }

  async function submitForm() {
  const cutId = args.cutId;
  // 表单提交（publish.edit 带 cutId）：每条改动交给 publish.edit（平台规则、留痕都在命令里）。这里只校验格式。
  const { batch } = loadCut(cutId);
  if (!batch.length) return gone(cutId);
  const form = evt.form_value ?? {};
  const when = whenOf(args);
  const names = editFieldNames(batch.map((r) => toRow(r)));
  const edits = [];
  const problems = [];
  batch.forEach((r, i) => {
    const label = platformLabel(r.platform);
    const rawTitle = form[names[i].title];
    const rawAt = form[names[i].at];
    const change = { publishId: r.publish_id, label };
    if (typeof rawTitle === "string" && rawTitle.trim() !== effectiveTitle(r)) {
      if (!rawTitle.trim()) problems.push(`${label}：标题不能为空`);
      else change.title = rawTitle.trim();
    }
    // 现在发：卡片上没有时间输入，也就不处理时间（ACC-v3-time-06）。
    if (when !== "now" && typeof rawAt === "string" && rawAt.trim()) {
      const at = parsePickerTime(rawAt);
      if (at == null) problems.push(`${label}：时间「${rawAt}」格式不对，应是 2026-11-15 20:00`);
      // 选择器只到分钟：没动它回来的值和库里（带秒）的时间差不到一分钟，不算改动，别凭空触发一次 publish.edit。
      else if (!Number.isFinite(r.scheduled_at) || formatPickerTime(at) !== formatPickerTime(r.scheduled_at)) change.at = at;
    }
    if (change.title !== undefined || change.at !== undefined) edits.push(change);
  });
  if (problems.length) {
    await updateCard(channel, evt, renderEdit(cutId, { now, when, note: { error: true, text: problems.join("\n") } }), log);
    return { ok: false, message: problems.join("；") };
  }
  const failures = [];
  for (const e of edits) {
    const value = { publishId: e.publishId, ...(e.title !== undefined ? { title: e.title } : {}), ...(e.at !== undefined ? { at: e.at } : {}) };
    const res = await executeAction({
      action: { cmd: "publish.edit", args: value, exp: parsed.exp, key: `${parsed.key}:${e.publishId}` },
      operator: evt.operator_id,
      binding,
      handlers,
      now,
    });
    if (!res.ok && !res.duplicate) failures.push(`${e.label}：${cardGuidance(res.message, "没能改好，到作品页查看原因。")}`);
  }
  if (failures.length) {
    await updateCard(channel, evt, renderEdit(cutId, { now, when, note: { error: true, text: failures.join("\n") } }), log);
    return { ok: false, message: failures.join("；") };
  }
  recordNav({ cmd: "publish.edit", parsed, args, operator: evt.operator_id, now, text: `edited ${edits.length}` });
  const card = renderConfirm(cutId, { now, when, note: { text: edits.length ? `已改好 ${edits.length} 处，下面是现在的样子。` : "没有改动。" } });
  if (!card) return gone(cutId);
  await updateCard(channel, evt, card, log);
  return done;
  }
}
