// 卡片是产品承诺「手机拍板」的全部界面：一句话结论 + 最多三个按钮。
//
// 这里只做纯函数：事件 + 上下文 → 卡片 JSON。发不发得出去、点了之后怎么执行，都不在这个文件里，
// 这样卡片文案可以在没有飞书、没有网络的情况下被测试。

import { ERROR_CODES } from "./errors.mjs";
import { CARD_VIEWS, cardCallbackValue, findCommand } from "./commands.mjs";
import { relayArrivalMessage } from "./events.mjs";
import { BILIBILI_MANUAL_FOLLOWUP_KINDS, confirmationBlockers, isDirectPublishPlatform, legacyDirectPublishDraft, publishReviewDestination } from "./store.mjs";

export const CARD_TTL_MS = 24 * 3600e3;

const TEMPLATE = { critical: "red", warn: "orange", info: "blue" };

function button(label, cmd, args, eventId, now, style = "default") {
  return {
    tag: "button",
    text: { tag: "plain_text", content: label },
    type: style,
    value: cardCallbackValue(cmd, args, { now, ttlMs: CARD_TTL_MS, key: `${eventId}:${cmd}` }),
  };
}

const line = (...parts) => parts.filter(Boolean).join("\n");

const BILIBILI_ARCHIVES = "https://member.bilibili.com/platform/upload-manager/article";

function bilibiliFollowupLink(kind, externalId) {
  const url = kind === "declare_ai_generated" && /^BV[0-9A-Za-z]{10}$/.test(externalId ?? "")
    ? `https://member.bilibili.com/platform/upload/video/frame?type=edit&bvid=${externalId}`
    : BILIBILI_ARCHIVES;
  return { url, label: kind === "declare_ai_generated" ? "打开这条的编辑页" : "打开创作中心" };
}

export function accountReauthGuide(platform) {
  return `回到发布机那台电脑上，在 Hifabu 的「系统」页重新登录${platform ? platformLabel(platform) : "这个账号"}。`;
}

export const reloginCardLine = (platform, confirmed = false) =>
  `${confirmed ? "已确认" : "确认后"}，等你重新登录${platformLabel(platform)}后发。${accountReauthGuide(platform)}`;

// 事件和命令可能带给排障用的原话，卡片只显示可以直接照做的指引。
const CARD_COMMAND = /\b(?:vk|hifabu|biliup|lark-cli)\s+[a-z][a-z-]*\b/i;
export function cardGuidance(message, fallback = "") {
  if (typeof message !== "string" || !message || CARD_COMMAND.test(message)) return fallback;
  return message.replaceAll("控制台", "Hifabu").replace(PLATFORM_CODE, (code) => platformLabel(code));
}

function eventGuidance(handles, name) {
  const tokens = [...new Set(handles.filter((handle) => typeof handle === "string").map((handle) => handle.replace(/^@/, "")).filter(Boolean))]
    .sort((a, b) => b.length - a.length)
    .map((handle) => handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!tokens.length) return cardGuidance;
  const handle = new RegExp(`(?<!\\w)@?(?:${tokens.join("|")})(?!\\w)`, "g");
  return (message, fallback = "") => {
    if (typeof message !== "string" || CARD_COMMAND.test(message)) return fallback;
    return cardGuidance(message.replace(handle, () => name || "这个账号"), fallback);
  };
}

/** 事件 → 卡片。返回 null 表示这类事件不发卡片（内部 trace 或还没有对应动作）。 */
export function buildEventCard(event, { publish = null, account = null, now = Date.now(), approvalUrl = null, note = null, actionKey = event.id } = {}) {
  const payload = event.payload ?? {};
  const platform = account?.platform ?? publish?.platform ?? payload.platform;
  // 旧发布查询的 account_name 在空名字时会回退到 handle，卡片不能沿用这个后备值。
  const publishName = publish?.account_name === publish?.handle ? null : publish?.account_name;
  const name = (account ? account.display_name : publishName)?.trim();
  const who = [platform && platformLabel(platform), name].filter(Boolean).join(" ");
  const what = publish?.title ? `「${publish.title}」` : "";
  const guidance = eventGuidance([account?.handle, publish?.handle, payload.handle], name);
  const code = payload.code ?? payload.error_code;
  let reason;
  if (code === "account_paused" || payload.reason === "account_paused") {
    // 历史事件的正文内嵌了当时的 handle，只取平台提供的暂停原因。
    const detail = guidance(/^账号 .+? 已被暂停自动发布（(.+)）：这条没有发；/.exec(payload.message)?.[1]);
    reason = `账号已暂停自动发布${detail ? `（${detail}）` : ""}。确认没问题后到「系统」页恢复自动发布，再重新确认。`;
  } else reason = ERROR_CODES[code]?.human ?? guidance(payload.message ?? payload.reason);

  let title = null;
  let template = TEMPLATE[event.severity] ?? "blue";
  let body = "";
  const buttons = [];

  switch (event.type) {
    case "publish.verification_waiting":
      return resultCard("小红书扫码验证", guidance(payload.message), { ok: false });

    case "publish.failed":
      title = "发布失败";
      template = "red";
      body = line(`${who} ${what}没有发出去。`, reason && `原因：${reason}`, "可以直接点重试。");
      if (publish) buttons.push(button("重试", "publish.retry", { publishId: publish.id }, actionKey, now, "primary"));
      if (approvalUrl) buttons.push({ tag: "button", text: { tag: "plain_text", content: "手机打开" }, type: "default", url: approvalUrl });
      break;

    case "publish.needs_human":
      if (publish && (payload.reason === "result_unconfirmed" || payload.error_code === "result_unconfirmed")) {
        if (publish.state !== "notify_pending" || publish.error_code !== "result_unconfirmed") return null;
        title = "结果待确认";
        template = "orange";
        const where = publishReviewDestination(publish.platform, `${platformLabel(publish.platform)} 的作品管理`);
        const caution = `先到${where}核对，确认没发出去再重试，否则可能发两次。`;
        body = line(`${who} ${what}的发布结果待确认。`, guidance(payload.message ?? publish.error_message, caution));
        buttons.push(button("我已发布", "publish.confirm", { publishId: publish.id }, actionKey, now, "primary"));
        buttons.push({
          ...button("重试", "publish.retry", { publishId: publish.id }, actionKey, now),
          confirm: { title: { tag: "plain_text", content: "重试发布" }, text: { tag: "plain_text", content: caution } },
        });
        break;
      }
      if (publish && isDirectPublishPlatform(publish.platform) && payload.kind === "draft_sent") {
        if (!legacyDirectPublishDraft(publish)) return null;
        const name = platformLabel(publish.platform);
        title = `${name}旧草稿`;
        body = line(`${who} ${what}`, `这条是之前送进${name}草稿箱的，在手机上发，或者在这里取消。`);
        buttons.push(button("我已发布", "publish.confirm", { publishId: publish.id }, actionKey, now, "primary"));
        buttons.push(button("取消", "publish.drop", { publishId: publish.id }, actionKey, now));
        break;
      }
      title = "需要你处理";
      template = "orange";
      body = line(`${who} ${what}自动发布没走通。`, reason && `原因：${reason}`, "发完回来点「我已发布」，或者让系统再试一次。");
      if (publish) {
        buttons.push(button("我已发布", "publish.confirm", { publishId: publish.id }, actionKey, now, "primary"));
        buttons.push(button("重试", "publish.retry", { publishId: publish.id }, actionKey, now));
        if (approvalUrl) buttons.push({ tag: "button", text: { tag: "plain_text", content: "手机打开" }, type: "default", url: approvalUrl });
      }
      break;

    case "publish.needs_followup": {
      template = "orange";
      const published = `${what || "这条稿件"}已经发出。`;
      if (platform === "bilibili" && payload.kind === "upload_captions") return null;
      if (platform === "bilibili" && BILIBILI_MANUAL_FOLLOWUP_KINDS.includes(payload.kind)) {
        if (!publish) return null;
        let ackLabel;
        if (payload.kind === "declare_ai_generated") {
          title = "B 站：给这条勾上 AI 生成声明";
          body = `${published}这条是 AI 生成的内容，要标注出来；B 站的这个开关 Hifabu 没法替你勾，要在创作中心的稿件编辑里勾上「AI 生成内容」。`;
          ackLabel = "已经勾好了";
        } else {
          title = "B 站：把这条加入合集";
          const collection = /^创作中心：加入合集(「[^\n]+」)$/.exec(payload.hint)?.[1] ?? "你指定的合集";
          body = `${published}请到创作中心把这条加入${collection}。`;
          ackLabel = "已经加好了";
        }
        const { url, label } = bilibiliFollowupLink(payload.kind, publish.external_id);
        buttons.push({ tag: "button", text: { tag: "plain_text", content: label }, type: "default", url });
        buttons.push(button(ackLabel, "publish.ack", { publishId: publish.id, followupKind: payload.kind }, actionKey, now));
      } else if (payload.kind === "set_visibility_public") {
        title = "检查稿件的可见范围";
        body = line(`${who} ${published}`.trim(), guidance(payload.hint, "请在平台上核对可见范围。"));
      } else {
        title = payload.kind === "notes" ? "发布后的处理结果" : "发布提醒";
        body = line(`${who} ${published}`.trim(), guidance(payload.hint));
      }
      break;
    }

    case "account.expiring":
    case "account.expired":
    case "account.banned": {
      title = event.type === "account.expiring" ? "登录快过期了" : "登录失效";
      template = event.type === "account.expiring" ? "orange" : "red";
      const status = event.type === "account.expiring" ? "登录快过期了" : "登录已失效";
      body = line(`${who ? `${who} ` : ""}${status}。`, guidance(payload.detail), accountReauthGuide(platform));
      if (payload.accountId) buttons.push(button("转手动", "account.mode", { accountId: payload.accountId, mode: "manual" }, actionKey, now));
      break;
    }

    case "collect.degraded":
      title = "数据没抓到";
      template = "orange";
      body = line(`${who} 的一次采集失败了。`, reason && `原因：${reason}`, "可以现在重抓一次。");
      if (publish) buttons.push(button("立即重抓", "collect.now", { publishId: publish.id }, actionKey, now));
      break;

    case "digest.daily": {
      title = "昨日数据";
      template = "blue";
      body = cardGuidance(payload.summary, "在 Hifabu 的「数据」页看完整数据。");
      break;
    }

    case "relay.publisher_update_required":
      title = "发布机需要更新";
      body = line(guidance(payload.message), "在发布机的「系统」页点「现在更新」，更新后会自动收下。");
      break;

    case "system.dead":
      title = "发布机没响应";
      template = "red";
      body = "发布机那台电脑可能关机或睡眠了。开机后 Hifabu 会自己恢复，排好的不会丢。";
      break;

    default:
      return null;
  }

  return {
    config: { wide_screen_mode: true },
    header: { template, title: { tag: "plain_text", content: `Hifabu · ${title}` } },
    elements: [
      ...(note ? [{ tag: "div", text: { tag: "lark_md", content: note } }] : []),
      { tag: "div", text: { tag: "lark_md", content: body } },
      ...(buttons.length ? [{ tag: "action", actions: buttons }] : []),
      {
        tag: "note",
        elements: [{ tag: "plain_text", content: "按钮 24 小时内有效 · 重复点击只会执行一次" }],
      },
    ],
  };
}

/**
 * 一类事件算「发哪几类」里的哪一类（系统页「通知」的三个开关）：
 * confirm 要你确认的 / daily 每天的结果 / issue 其余（出了问题的）。
 */
export function cardKindOf(eventType) {
  if (eventType === "work.awaiting_confirm") return "confirm";
  if (eventType === "digest.daily") return "daily";
  return "issue";
}

/** 点完按钮后原地更新的卡片：结论一句，按钮收起来。 */
export function resultCard(title, message, { ok = true } = {}) {
  return {
    config: { wide_screen_mode: true },
    header: { template: ok ? "green" : "red", title: { tag: "plain_text", content: `Hifabu · ${title}` } },
    elements: [{ tag: "div", text: { tag: "lark_md", content: message } }],
  };
}

export const cardButtonCount = (card) =>
  (card?.elements ?? []).filter((e) => e.tag === "action").reduce((n, e) => n + e.actions.length, 0);

// ---------------------------------------------------------------------------------------------
// v2 确认卡片（#150，ACC-v2-card-*）。结构照 docs/design/feishu-cards/：schema 2.0、
// update_multi（原地更新）、表单里不放带回调的重置按钮（取消在表单外面）。
//
// 仍然只是纯函数：行数据由 notify.mjs 在投递/点击那一刻按当前状态查出来再传进来。
// 按钮的 value 沿用 { cmd, args, exp, key }：`publish.*` 是真命令，走 executeAction 的四道闸；
// `card.*` 只是翻页（开始确认 / 改 / 取消），在 commands.mjs 的 CARD_VIEWS 里声明；
// 表单「改好了」提交的就是 publish.edit 命令本身（带 cutId，由 notify.mjs 拆成逐条 publish.edit）。
// ---------------------------------------------------------------------------------------------

export const PLATFORM_LABEL = {
  douyin: "抖音",
  shipinhao: "视频号",
  bilibili: "B站",
  xiaohongshu: "小红书",
  youtube: "YouTube",
  tiktok: "TikTok",
  "tiktok-api": "TikTok",
};
export const platformLabel = (platform) => PLATFORM_LABEL[platform] ?? platform;
const PLATFORM_CODE = new RegExp(`\\b(?:${Object.keys(PLATFORM_LABEL).sort((a, b) => b.length - a.length).join("|")})\\b`, "g");

/** 平台标题长度上限（设计稿里只有抖音与 B 站写了）。 */
const TITLE_MAX = { douyin: 55, bilibili: 80 };

const pad2 = (n) => String(n).padStart(2, "0");
const dayKey = (t) => {
  const d = new Date(t);
  return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
};

/** 卡片上给人看的时间：今天 20:00 / 明天 20:00 / 11-16 20:00；没排时间就明说。 */
export function formatWhen(ms, now = Date.now()) {
  if (!Number.isFinite(ms)) return "还没定时间";
  const d = new Date(ms);
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (dayKey(ms) === dayKey(now)) return `今天 ${hm}`;
  if (dayKey(ms) === dayKey(now + 24 * 3600e3)) return `明天 ${hm}`;
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`;
}

/** picker_datetime 的 initial_datetime：本机时区的 YYYY-MM-DD HH:mm。 */
export function formatPickerTime(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * 表单里时间选择器回来的字符串 → 毫秒。只校验格式（平台规则在 publish.edit 里判，#151）。
 * 认 `2026-11-15 20:00`、`2026-11-15T20:00:00`，后面可以带 `+0800` / `+08:00` / `GMT+8`-式偏移或 Z；
 * 不带偏移就按本机时区。格式不对或日期不存在（13 月）返回 null。
 */
export function parsePickerTime(text) {
  if (typeof text !== "string") return null;
  const m = text
    .trim()
    .match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\s*(?:GMT|UTC)?\s*(Z|[+-]\d{2}(?::?\d{2})?))?$/i);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? "0"].map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  let ms;
  if (m[7]) {
    let offset = 0;
    if (m[7].toUpperCase() !== "Z") {
      const sign = m[7][0] === "-" ? -1 : 1;
      const digits = m[7].slice(1).replace(":", "");
      const hh = Number(digits.slice(0, 2));
      const mm = Number(digits.slice(2) || "0");
      if (hh > 14 || mm > 59) return null;
      offset = sign * (hh * 60 + mm);
    }
    ms = Date.UTC(y, mo - 1, d, h, mi, s) - offset * 60e3;
    const check = new Date(ms + offset * 60e3);
    if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  } else {
    const local = new Date(y, mo - 1, d, h, mi, s);
    if (local.getMonth() !== mo - 1 || local.getDate() !== d) return null;
    ms = local.getTime();
  }
  return ms;
}

const withGroup = (title, groupName) => (groupName ? `${groupName} · ${title}` : title);
const md = (content) => ({ tag: "markdown", content });
const grey = (text) => `<font color='grey'>${text}</font>`;

/** value 里的 key 是幂等键：同一次渲染的同一个按钮只执行一次；重新渲染（now 不同）才是新的一次。 */
function callback(cmd, args, { key = null, now, ttlMs = CARD_TTL_MS }) {
  return [{ type: "callback", value: cardCallbackValue(cmd, args, { key, now, ttlMs }) }];
}
// 两种按钮都经 commands.mjs 校验造出：命令按钮是 remote 命令本身，翻页按钮来自 CARD_VIEWS（名字取自表，不手写）。
const commandButton = (name, args, opts) => callback(findCommand(name).name, args, opts);
const viewButton = (name, args, opts) => callback(CARD_VIEWS.find((v) => v.name === name).name, args, opts);

const v2Card = ({ template = "yellow", title, subtitle = null, elements }) => ({
  schema: "2.0",
  config: { update_multi: true },
  header: {
    template,
    title: { tag: "plain_text", content: title },
    ...(subtitle ? { subtitle: { tag: "plain_text", content: subtitle } } : {}),
  },
  body: { elements },
});

const noteLine = (note) => (note ? [md(note.error ? `<font color='red'>${note.text}</font>` : grey(note.text))] : []);

/** 旧版入口留给兼容性测试，投递直接用 buildConfirmCard。 */
export function buildNewWorkCard({ workId, workTitle, cutCount, publishCount, groupName = null, eventId, now = Date.now(), note = null, fromRelay = false, blockedLines = [], readyCount = publishCount }) {
  return v2Card({
    title: withGroup(fromRelay ? relayArrivalMessage(workTitle, readyCount) : "新作品，等你确认", groupName),
    subtitle: fromRelay ? null : workTitle,
    elements: [
      md(`**${cutCount} 支成片 · ${readyCount} 条平台稿**等你确认\n${grey("确认之后才会排进发布；没确认的到时间也不会发。")}`),
      ...(blockedLines.length ? [md(`<font color='red'>${blockedLines.join("；")}</font>`)] : []),
      ...noteLine(note),
      { tag: "button", type: "primary", width: "fill", text: { tag: "plain_text", content: "开始确认" },
        behaviors: viewButton("card.review", { workId }, { key: `${eventId}:card.review`, now }) },
    ],
  });
}

/**
 * 卡片上看到的文案摘要（ACC-v2-copy-04）：正文前几行 + 话题；为空时明确写「没有正文」「没有话题」。
 * 正文只给前 3 行、每行最多 40 字，免得卡片被长文撑开；完整内容到 Web 确认面板里看、改。
 */
const BODY_LINES = 3;
const BODY_LINE_CHARS = 40;
export function copySummary({ body = "", tags = [] } = {}) {
  const clip = (t) => (t.length > BODY_LINE_CHARS ? `${[...t].slice(0, BODY_LINE_CHARS).join("")}…` : t);
  const all = String(body ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const shown = all.slice(0, BODY_LINES).map(clip);
  const more = all.length > BODY_LINES ? "…" : "";
  const bodyText = shown.length ? shown.join("\n") + more : "没有正文";
  const tagList = (tags ?? []).filter(Boolean);
  const tagText = tagList.length ? tagList.map((t) => `#${t}`).join(" ") : "没有话题";
  return { bodyText, tagText, bodyEmpty: !shown.length, tagsEmpty: !tagList.length };
}
const copyLines = (r) => {
  const c = copySummary(r);
  const dim = (empty, t) => (empty ? grey(t) : t);
  return `${dim(c.bodyEmpty, c.bodyText)}\n${dim(c.tagsEmpty, c.tagText)}`;
};

const cardButton = (label, behaviors, type = "default") => ({
  tag: "button", type, width: "fill", text: { tag: "plain_text", content: label }, behaviors,
});
const buttonRow = (...buttons) => ({
  tag: "column_set",
  columns: buttons.map((el) => ({ tag: "column", width: "weighted", weight: 1, elements: [el] })),
});

export const WORK_PAGE_GUIDE = "这一项要在发布机的作品页处理。";
export const TIKTOK_PRIVACY_GUIDE = "TikTok 要先选谁能看到，这一项在发布机的作品页上选";
export const TIKTOK_REVIEW_GUIDE = "TikTok 官方接口的平台稿要在发布机的作品页逐条确认。";

function blockerGuidance(blocker, platform) {
  if (["copy_too_long", "preflight_failed"].includes(blocker.code) && ["title", "body"].includes(blocker.field)) return "改标题、正文或时间";
  if (["account_logged_out", "account_expired"].includes(blocker.code)) return accountReauthGuide(platform);
  if (blocker.code === "account_banned") return "到平台申诉，或到发布机的系统页换号。";
  return WORK_PAGE_GUIDE;
}

const YOUTUBE_VISIBILITY = { public: "公开", friends: "不公开", private: "私享" };

/** 一支成片的确认卡。需要逐条确认的 TikTok 官方接口平台稿单独说明。 */
export function buildConfirmCard({ cut, index, total, workTitle, aiGenerated = true, rows, groupId = null, groupName = null, now = Date.now(), cardKey = `cut:${cut.id}:${now}`, note = null, when = "scheduled", missing = [], perItem = [], arrival = null, seen = null, choice = null }) {
  const immediate = when === "now";
  const lines = [];
  // 带问题的行写出原因，不算进确认按钮的条数；缺稿的平台列出原因（ACC-confirm-fb-09）。
  const originalTime = (r) => r.originalAt != null ? `（原定${formatWhen(r.originalAt, now)}，已顺延）` : "";
  const ready = rows.filter((r) => !confirmationBlockers(r.blockers).length);
  rows.forEach((r, i) => {
    if (i) lines.push({ tag: "hr" });
    const blockers = confirmationBlockers(r.blockers);
    const time = grey(formatWhen(r.at, now) + originalTime(r));
    const timeLine = blockers.length
      ? `<font color='red'>${blockers.map((b) => `${cardGuidance(b.message, "这条稿要先处理")}（${blockerGuidance(b, r.platform)}）`).join("；")}</font>`
      : time;
    const shiftedTime = blockers.length && r.originalAt != null ? `\n${time}` : "";
    const login = r.blockers?.some((b) => b.blocksConfirm === false) ? `\n${grey(reloginCardLine(r.platform))}` : "";
    const reconfirm = r.reconfirmReason ? `\n${grey(r.reconfirmReason)}` : "";
    const visibilityLabel = isDirectPublishPlatform(r.platform) ? "公开发布" : r.platform === "youtube" && r.visibility !== "public" ? YOUTUBE_VISIBILITY[r.visibility] : null;
    const visibility = visibilityLabel ? `\n${grey(visibilityLabel)}` : "";
    lines.push(md(`**${platformLabel(r.platform)}**　${r.title}\n${timeLine}${shiftedTime}${login}${reconfirm}${visibility}\n${copyLines(r)}`));
  });
  for (const r of perItem) {
    if (lines.length) lines.push({ tag: "hr" });
    const guide = r.needsPrivacy ? TIKTOK_PRIVACY_GUIDE : TIKTOK_REVIEW_GUIDE;
    const login = r.blockers?.some((b) => b.blocksConfirm === false) ? reloginCardLine(r.platform) : null;
    lines.push(md(line(`**${platformLabel(r.platform)}**　${r.title}`, r.at != null && r.originalAt != null && grey(formatWhen(r.at, now) + originalTime(r)), grey(guide), login && grey(login))));
  }
  if (missing.length) {
    lines.push({ tag: "hr" });
    lines.push(md(grey(missing.map((m) => cardGuidance(m.reason, "缺少平台稿")).join("\n"))));
    const accounts = missing.filter((m) => m.canApply).map((m) => m.accountId);
    if (accounts.length && groupId) {
      const command = findCommand("plan.apply");
      const args = { cutId: cut.id, accounts, group: groupId };
      lines.push(cardButton(`${command.card.label} ${accounts.length} 条`, commandButton(
        "plan.apply", args, { key: `${cardKey}:${command.idempotent(args)}`, now, ttlMs: command.ttlMs },
      ), command.card.style));
    }
  }
  const cutHeading = `${cut.title} · 第 ${index} 支，共 ${total} 支`;
  // 没人定过时间的稿：按钮写出具体时间，人看着它点；定过时间的照旧按各自的时间（ACC-user-time-02）。
  const suggestedAt = choice?.at ?? null;
  const scheduledLabel = suggestedAt == null ? "按时间发" : `按建议时间发 · ${formatWhen(suggestedAt, now)}`;
  const keptNote = suggestedAt != null && choice.fixed.length
    ? [md(grey(`${choice.fixed.map((f) => `${platformLabel(f.platform)}保持 ${formatWhen(f.at, now)}`).join("、")}，其余按建议时间发。`))] : [];
  const approve = (mode, label) => cardButton(label, commandButton(
    "publish.approve", { cutId: cut.id, ...(mode === "now" ? { when: "now" } : { ...(suggestedAt == null ? {} : { at: suggestedAt }), ...(seen?.length ? { seen } : {}) }) },
    { key: `${cardKey}:publish.approve`, now },
  ), mode === when ? "primary" : "default");
  const edit = cardButton("改标题、正文或时间", viewButton("card.edit", { cutId: cut.id, ...(immediate ? { when: "now" } : {}) }, { now }));
  const skip = cardButton("这支先不发", commandButton("publish.skip", { cutId: cut.id }, { key: `${cardKey}:publish.skip`, now }));
  return v2Card({
    title: withGroup(arrival ? `新到 ${workTitle}，${arrival.readyCount} 条等你确认` : cutHeading, groupName),
    subtitle: arrival ? cutHeading : workTitle,
    elements: [
      ...noteLine(note),
      ...lines,
      ...(arrival?.relaySummary ? [md(grey(arrival.relaySummary))] : []),
      ...(arrival?.blockedLines?.length ? [md(grey(`后续成片：${arrival.blockedLines.join("；")}。${WORK_PAGE_GUIDE}`))] : []),
      md(grey((aiGenerated ? "AI 生成的内容，每个平台都会按要求标注。" : "") + "确认之后才会排进发布；没确认的到时间也不会发。")),
      ...(ready.length
        ? [md(grey(`这支有 ${ready.length} 条可以确认。`)), ...keptNote, buttonRow(approve("scheduled", scheduledLabel), approve("now", "现在发"))]
        : rows.length ? [md(`<font color='red'>这支成片的平台稿都有问题，先处理再确认。</font>`)] : []),
      rows.length ? buttonRow(edit, skip) : skip,
    ],
  });
}

/** 表单控件按平台命名；平台重复时加序号避免串值。 */
export function editFieldNames(rows) {
  const seen = new Map();
  return rows.map((r) => {
    const n = (seen.get(r.platform) ?? 0) + 1;
    seen.set(r.platform, n);
    const suffix = n > 1 ? `_${n}` : "";
    return { publishId: r.publishId, platform: r.platform, title: `title_${r.platform}${suffix}`, body: `body_${r.platform}${suffix}`, at: `at_${r.platform}${suffix}`,
      ...(r.platform === "youtube" ? { visibility: `visibility_youtube${suffix}` } : {}),
    };
  });
}

/** 改标题或时间：上一张卡片原地换成表单。「取消」在表单外面——飞书不允许表单里的重置按钮带回调。 */
export function buildEditCard({ cut, rows, groupName = null, now = Date.now(), cardKey = `edit:${cut.id}:${now}`, note = null, when = "scheduled" }) {
  const immediate = when === "now";
  const names = editFieldNames(rows);
  const unsetIds = immediate ? [] : rows.filter((r) => !Number.isFinite(r.at)).map((r) => r.publishId);
  // 选现在发时不出现时间输入（ACC-v3-time-06）。
  const fields = rows.flatMap((r, i) => [
    md(`**${platformLabel(r.platform)}**`),
    {
      tag: "input",
      name: names[i].title,
      default_value: r.title,
      ...(TITLE_MAX[r.platform] ? { max_length: TITLE_MAX[r.platform] } : {}),
    },
    {
      tag: "input",
      name: names[i].body,
      input_type: "multiline_text",
      default_value: r.body ?? "",
      placeholder: { tag: "plain_text", content: "正文" },
    },
    ...(r.platform === "youtube" ? [
      md("**谁能看到**"),
      {
        tag: "select_static",
        type: "default",
        name: names[i].visibility,
        initial_option: r.visibility ?? "public",
        placeholder: { tag: "plain_text", content: "谁能看到" },
        options: Object.entries(YOUTUBE_VISIBILITY).map(([value, label]) => ({
          value,
          text: { tag: "plain_text", content: label + ({ friends: "（有链接的人能看）", private: "（只有你）" }[value] ?? "") },
        })),
      },
    ] : []),
    ...(immediate
      ? []
      : [
          {
            tag: "picker_datetime",
            name: names[i].at,
            ...(Number.isFinite(r.at) ? { initial_datetime: formatPickerTime(r.at) } : {}),
          },
        ]),
  ]);
  // 「什么时候发」在表单外面：飞书表单里的控件不能带回调。切换会重画卡片，没提交的输入不保留，所以放在最上面先选。
  const half = (label, mode) => ({
    tag: "column",
    width: "weighted",
    weight: 1,
    elements: [
      {
        tag: "button",
        width: "fill",
        type: (mode === "now") === immediate ? "primary" : "default",
        text: { tag: "plain_text", content: label },
        behaviors: viewButton("card.edit", { cutId: cut.id, ...(mode === "now" ? { when: "now" } : {}) }, { now }),
      },
    ],
  });
  return v2Card({
    title: withGroup(`${cut.title} · 改标题、正文或时间`, groupName),
    elements: [
      ...noteLine(note),
      md(`**什么时候发**\n${grey(immediate ? "现在发：不用选时间，确认后马上开始发。" : "按时间发：下面每个平台选一个时间。先选这个，再改下面的内容。")}`),
      { tag: "column_set", columns: [half("按时间发", "scheduled"), half("现在发", "now")] },
      {
        tag: "form",
        name: `edit_${cut.id}`,
        elements: [
          ...fields,
          {
            tag: "button",
            type: "primary",
            width: "fill",
            name: "save",
            text: { tag: "plain_text", content: "改好了" },
            form_action_type: "submit",
            behaviors: commandButton("publish.edit", { cutId: cut.id, publishIds: rows.map((r) => r.publishId), ...(unsetIds.length ? { unsetIds } : {}), ...(immediate ? { when: "now" } : {}) }, { key: `${cardKey}:publish.edit`, now }),
          },
        ],
      },
      {
        tag: "button",
        width: "fill",
        text: { tag: "plain_text", content: "取消" },
        behaviors: viewButton("card.show", { cutId: cut.id, ...(immediate ? { when: "now" } : {}) }, { now }),
      },
    ],
  });
}

/** 小红书单独确认：三个按钮，各对应一条真命令（按建议时间发 / 现在发 / 我自己发）。 */
export function buildXhsCard({ publishId, workTitle, cutTitle, title, body = "", tags = [], at, assetNote = null, quotaLeft = null, groupName = null, now = Date.now(), cardKey = `xhs:${publishId}:${now}`, blockers = [], note = null, seen = null, choice = null }) {
  const when = formatWhen(at, now);
  const suggestedAt = choice?.at ?? null;
  const hardBlocks = confirmationBlockers(blockers);
  const facts = [assetNote, Number.isFinite(at) ? `建议 ${when} 发` : "还没定时间", Number.isInteger(quotaLeft) ? `今天还能发 ${quotaLeft} 条` : null].filter(Boolean);
  const approveArgs = { publishId, ...(suggestedAt == null ? {} : { at: suggestedAt }), ...(seen?.length ? { seen } : {}) };
  const half = (label, cmd) => ({
    tag: "column",
    width: "weighted",
    weight: 1,
    elements: [{ tag: "button", width: "fill", text: { tag: "plain_text", content: label }, behaviors: commandButton(cmd, { publishId }, { key: `${cardKey}:${cmd}`, now }) }],
  });
  return v2Card({
    title: withGroup("小红书，要你单独确认", groupName),
    subtitle: `${workTitle} · ${cutTitle}`,
    elements: [
      ...noteLine(note),
      md(`**${title}**\n${grey(facts.join(" · "))}\n${copyLines({ body, tags })}`),
      ...(blockers.some((b) => b.blocksConfirm === false) ? [md(grey(reloginCardLine("xiaohongshu")))] : []),
      ...(hardBlocks.length
        ? [md(`<font color='red'>${hardBlocks.map((b) => `${b.message}（${b.nextStep}）`).join("；")}。处理好之前不能确认。</font>`)]
        : [
            {
              tag: "button",
              type: "primary",
              width: "fill",
              text: { tag: "plain_text", content: Number.isFinite(at) ? `${when} 发` : suggestedAt == null ? "按建议时间发" : `按建议时间发 · ${formatWhen(suggestedAt, now)}` },
              behaviors: commandButton("publish.approve", approveArgs, { key: `${cardKey}:publish.approve`, now }),
            },
            { tag: "column_set", columns: [half("现在发", "publish.now"), half("我自己发", "publish.manual")] },
          ]),
    ],
  });
}

/** 点完后原地换成的结果：标题变灰、按钮消失（出错时标红，让人看得出没执行）。 */
export function buildCardResult({ title, lines, groupName = null, ok = true, undo = null, now = Date.now() }) {
  return v2Card({
    template: ok ? "grey" : "red",
    title: withGroup(title, groupName),
    elements: [
      md((Array.isArray(lines) ? lines : [lines]).join("\n")),
      ...(undo ? [cardButton("撤销", commandButton("publish.unskip", undo.args, { key: undo.key, now }))] : []),
    ],
  });
}

export function buildCollectionResult({ platform, snapshot, error = null, retry = null, now = Date.now() }) {
  const metrics = snapshot?.metrics ?? {};
  const counts = [
    ["播放", metrics.play ?? metrics.views], ["点赞", metrics.like ?? metrics.likes],
    ["评论", metrics.comment ?? metrics.comments], ["收藏", metrics.fav ?? metrics.favorite ?? metrics.favorites],
    ["分享", metrics.share ?? metrics.shares],
  ].filter(([, value]) => Number.isFinite(value));
  const updated = Boolean(counts.length && snapshot.status !== "failed");
  const title = updated ? "数据已更新" : "没有抓到新数据";
  const body = updated
    ? line(`${platformLabel(platform)}${snapshot.status === "partial" ? " · 部分数据" : ""}`, counts.map(([label, value]) => `${label} ${value.toLocaleString("zh-CN")}`).join(" · "))
    : error || "这次没有返回新的指标，可以再试一次。";
  const card = resultCard(title, body, { ok: updated });
  if (!updated && retry) {
    card.elements.push({ tag: "action", actions: [button("立即重抓", "collect.now", { publishId: retry.publishId }, retry.key, now)] });
  }
  return card;
}

/** 卡片上还能点的回调按钮（v2 结构：递归找 behaviors）。 */
export function callbackValues(card) {
  const out = [];
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    for (const b of node.behaviors ?? []) if (b?.type === "callback") out.push(b.value);
    Object.values(node).forEach(walk);
  };
  walk(card?.body ?? card);
  return out;
}

/** 一张卡片上所有按钮的 { cmd, ... }：v1（actions[].value）与 v2（behaviors）都收。 */
export function cardActions(card) {
  const out = [...callbackValues(card)];
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    if (node.tag === "button" && node.value) out.push(node.value);
    Object.values(node).forEach(walk);
  };
  walk(card);
  return out;
}

/**
 * 每种卡片各造一张样例（纯函数、不碰库）：`check:parity` 与 card-parity 测试用它枚举「卡片上所有按钮」。
 * 新增一种卡片 builder 时必须加到这里，否则它的按钮逃过三端一致检查。
 */
export function sampleCards(now = 1_800_000_000_000) {
  const cut = { id: "cut_sample", title: "样例成片" };
  const rows = [
    { publishId: "pub_a", platform: "douyin", title: "抖音标题", at: now + 3600e3, blockers: [{ code: "copy_too_long", field: "body", message: "抖音正文太长" }] },
    { publishId: "pub_b", platform: "bilibili", title: "B站标题", at: now + 7200e3 },
  ];
  const ev = (type, payload = {}) => ({ id: `evt_${type}`, type, severity: "warn", payload });
  const publish = { id: "pub_a", platform: "douyin", handle: "sample", title: "样例" };
  const eventCard = (type, payload) => buildEventCard(ev(type, payload), { publish, now, approvalUrl: "https://example.invalid/a" });
  return {
    "event:publish.failed": eventCard("publish.failed"),
    "event:publish.needs_human": eventCard("publish.needs_human"),
    "event:account.expired": eventCard("account.expired", { platform: "douyin", handle: "sample", accountId: "acc_a" }),
    "event:collect.degraded": eventCard("collect.degraded"),
    "collect-result": buildCollectionResult({ retry: { publishId: "pub_a", key: "collect-retry" }, now }),
    "new-work": buildConfirmCard({ cut, index: 1, total: 1, workTitle: "样例作品", rows, now, arrival: { readyCount: 1 } }),
    "legacy-review": buildNewWorkCard({ workId: "work_sample", workTitle: "样例作品", cutCount: 1, publishCount: 2, eventId: "evt_new", now }),
    "confirm:scheduled": buildConfirmCard({ cut, index: 1, total: 1, workTitle: "样例作品", rows, now, groupId: "group_sample",
      missing: [{ accountId: "acc_sample", reason: "小红书 · 送到时没生成", canApply: true }] }),
    "confirm:now": buildConfirmCard({ cut, index: 1, total: 1, workTitle: "样例作品", rows, now, when: "now" }),
    "edit:scheduled": buildEditCard({ cut, rows, now }),
    "edit:now": buildEditCard({ cut, rows, now, when: "now" }),
    "skip-result": buildCardResult({ title: "样例成片 · 先不发", lines: ["这支先不发。"], undo: { args: { publishId: "pub_a" }, key: "skip:undo" }, now }),
    xhs: buildXhsCard({ publishId: "pub_x", workTitle: "样例作品", cutTitle: "样例成片", title: "标题", at: now + 3600e3, now }),
  };
}
