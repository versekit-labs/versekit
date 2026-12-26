import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, resolve as resolvePath } from "node:path";
import { hashFile, uniqueBlobs, newDeliveryId, ping, pushDelivery, listDeliveryStatus, getDeliveryStatus, relayConnectionKey, assertPublisherAccepts, getBlobStatus, getGroupSnapshot, deliveryTargetGroup, checkCutTargets, checkDeliveryFeatures } from "../../relay/src/client.mjs";
import { BASELINE_TRANSFER, deliveryProgress, deliveryStatusView, formatBytes, formatDuration, transferSeconds, MIN_FREE_BYTES, RETENTION_MS } from "../../relay/src/status.mjs";
import { COPY_OVERLIMIT, COVER_RATIOS, DELIVERY_V1, PUBLISH_TIMES, assertCutPlatforms, deliveryCopy, deliveryFiles, deliverySchema, isVersionedDelivery, usesCutCovers, usesCutTargets, usesPublishTimes, validateDeliveryV1 } from "../../relay/src/delivery-v1.mjs";
import { BUILTIN_COVER_SLOTS, COVER_SPECS, changedPublishedFields, checkWorkPlan, confirmBlockMessage, COPY_LIMITS, copyFallbackWarning, copyFieldLabel, copyFor, copyLabel, copyPlatformOf, copyViolations, effectiveCopy } from "./plan-rules.mjs";
import { copyBlockers } from "./blockers.mjs";
import { selectCovers } from "./cover-selection.mjs";
import { readCoverDimensions } from "./cover-dimensions.mjs";

/** 报错的文字是给页面看的人话；命令提示放 hint，只给命令行（页面收到的错误体不带 hint）。 */
const fail = (message, hint) => {
  throw Object.assign(new Error(message), hint ? { hint } : {});
};

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function validateManifestForPush(manifest, clientName) {
  if (manifest.schema === DELIVERY_V1) {
    if (!Object.hasOwn(manifest, "from")) manifest.from = {};
    if (isObject(manifest.from) && !Object.hasOwn(manifest.from, "client")) manifest.from.client = clientName();

    const unknown = [];
    function checkFields(value, rule, path) {
      if (rule.$ref) rule = deliverySchema.$defs[rule.$ref.slice("#/$defs/".length)];
      if (rule.items && Array.isArray(value)) {
        value.forEach((entry, i) => checkFields(entry, rule.items, `${path}[${i}]`));
      }
      if (rule.properties && isObject(value)) {
        for (const [key, entry] of Object.entries(value)) {
          const field = /^[A-Za-z_$][\w$]*$/.test(key)
            ? (path ? `${path}.${key}` : key)
            : path + "[" + JSON.stringify(key) + "]";
          if (Object.hasOwn(rule.properties, key)) checkFields(entry, rule.properties[key], field);
          else if (rule.additionalProperties !== false) unknown.push(field);
        }
      }
    }
    checkFields(manifest, deliverySchema, "");
    if (unknown.length) {
      throw Object.assign(new Error("这个版本的 Hifabu 不认识这些清单字段：" + unknown.map((field) => `「${field}」`).join("、") + "。"),
        { code: "unknown_field", hint: "删去这些字段，或更新插件后重新预览。" });
    }
  }
  validateDeliveryV1(manifest);
}

/** v1 uses file identities on the wire. The work pipeline still takes cuts with local asset paths. */
export function deliveryWorkPlan(manifest, pathOf, defaultLanguage = "default") {
  const { title, language = defaultLanguage, ai_generated } = manifest.work;
  const cuts = manifest.cuts.map(({ title: cutTitle, language: cutLanguage, platforms, video, cover, covers, copy }, i) => ({
    title: cutTitle ?? (manifest.cuts.length === 1 ? title : "成片 " + (i + 1)),
    ...(cover ? { cover: pathOf(cover) } : {}),
    ...(covers ? { covers: Object.fromEntries(Object.entries(covers).map(([slot, file]) => [slot, pathOf(file)])) } : {}),
    copy: deliveryCopy(copy, platforms),
    versions: [{ language: cutLanguage ?? language, asset: pathOf(video),
      ...(platforms ? { meta: { deliveryPlatforms: platforms } } : {}) }],
  }));
  return { title, cuts, ai_generated };
}

export async function getDeliveryTargetGroup(cfg, group) {
  const snapshot = await getGroupSnapshot(cfg).catch((err) => { if (!err.retryable) throw err; return null; });
  return deliveryTargetGroup(snapshot, group);
}

async function previewDeliveryTarget(snapshot, groupName, manifest, explicit) {
  const group = deliveryTargetGroup(snapshot, groupName);
  if (explicit && group) {
    const available = [...new Set(group.accounts.map(({ platform }) => platform))];
    for (const cut of manifest.cuts) assertCutPlatforms(cut.title?.trim() ?? manifest.work.title, cut.platforms, group.name, available);
  }
  return group;
}

const noPublishedPreview = {
  publishedChangedPreview: null,
  publishedChangedPreviewNote: null,
};

const publishedState = (state) => state === "published" || state === "published_limited";
const hasPublished = (summary) => summary?.kept?.some(({ state }) => publishedState(state)) ||
  summary?.cuts?.some((cut) => cut.kept?.some(({ state }) => publishedState(state)));

async function previewPublishedChanges(cfg, workKey, manifest, checked, previewCuts) {
  let missing = noPublishedPreview;
  try {
    const { deliveries } = await listDeliveryStatus(cfg);
    // The maker list is newest first by delivery time, including pending deliveries.
    const history = deliveries.filter((row) => row.state === "ingested" && row.manifest?.work?.key === workKey);
    if (history.some(({ summary }) => hasPublished(summary))) {
      missing = { ...noPublishedPreview, publishedChangedPreviewNote: "找不到上次交付记录，以正式回报为准。" };
    }
    const [previous] = history;
    if (!previous) return noPublishedPreview;
    const { manifest: prior, summary, state } = await getDeliveryStatus({ ...cfg, id: previous.id });
    if (state !== "ingested" || prior?.work?.key !== workKey ||
        !(Array.isArray(summary?.kept) || summary?.cuts?.some((cut) => Array.isArray(cut.kept)))) {
      return missing;
    }
    const oldPlan = checkWorkPlan(deliveryWorkPlan(prior, (file) => file.name), { deliveryV1: true, onCopyViolation() {} });
    const oldCuts = new Map(oldPlan.plan.map((cut, i) => [cut.title, { ...cut, files: prior.cuts[i] }]));
    const published = new Map();
    const add = (cut, { platform, state }) => {
      if (!publishedState(state)) return;
      if (!published.has(cut)) published.set(cut, new Set());
      published.get(cut).add(platform);
    };
    for (const draft of summary.kept ?? []) add(draft.cut, draft);
    for (const cut of summary.cuts ?? []) {
      for (const draft of cut.kept ?? []) {
        if (![...(published.get(cut.title) ?? [])].some((platform) => copyPlatformOf(platform) === draft.platform)) add(cut.title, draft);
      }
    }

    const copyOf = (cut, platform) => {
      const versionMeta = cut.versions[0].meta;
      return effectiveCopy({ overrides: { copy: versionMeta?.copy?.[copyPlatformOf(platform)] }, versionMeta, cutTitle: cut.title });
    };
    const coverIdentity = (files, platform) => {
      const hash = (file) => file?.sha256.toLowerCase() ?? null;
      const slots = BUILTIN_COVER_SLOTS[platform];
      if (!slots) return [hash(files.cover)];
      return slots.map((slot) => {
        const maxBytes = COVER_SPECS[platform]?.details[slot]?.maxBytes ?? Infinity;
        return hash([files.covers?.[slot], files.cover].find((file) => file && file.size <= maxBytes));
      });
    };
    const changes = [];
    for (const [i, cut] of checked.plan.entries()) {
      const oldCut = oldCuts.get(cut.title);
      if (!oldCut) continue;
      for (const platform of published.get(cut.title) ?? []) {
        if (previewCuts[i].platforms && !previewCuts[i].platforms.includes(copyPlatformOf(platform))) continue;
        const before = { ...copyOf(oldCut, platform), cover: coverIdentity(oldCut.files, platform) };
        const after = { ...copyOf(cut, platform), cover: coverIdentity(manifest.cuts[i], platform) };
        const fields = changedPublishedFields(before, after, JSON.stringify);
        if (fields.length) changes.push({ cut: cut.title, platform, fields, how: "manual", basis: `按上次交付 ${previous.id} 的回报` });
      }
    }
    return {
      publishedChangedPreview: changes,
      publishedChangedPreviewNote: changes.length ? "以正式回报为准。" : null,
    };
  } catch {
    return missing;
  }
}

function alignDeliveryCovers(cuts, pathOf) {
  const warnings = [];
  for (const cut of cuts) {
    if (!cut.covers) continue;
    const assigned = {};
    const mismatched = [];
    for (const [slot, file] of Object.entries(cut.covers)) {
      const size = readCoverDimensions(pathOf(file.name));
      const matches = (ratio) => {
        if (!size) return false;
        const [w, h] = ratio.split(":").map(Number);
        return Math.abs(size.width * h - size.height * w) * 100 <= 2 * size.height * w;
      };
      if (matches(slot)) assigned[slot] = file;
      else mismatched.push({ file, ratio: COVER_RATIOS.find(matches), size });
    }
    for (const { file, ratio, size } of mismatched) {
      const actual = ratio ?? (size && `${size.width}×${size.height}`);
      let used;
      if (ratio && !assigned[ratio]) {
        assigned[ratio] = file;
        used = `按 ${ratio} 用了`;
      } else if (!cut.cover) {
        cut.cover = file;
        used = "按通用封面用了";
      } else {
        used = "已有对应比例或通用封面，保留原来的封面";
      }
      warnings.push({ code: "cover_ratio_adjusted", message: `${file.name}${actual ? ` 实际是 ${actual}` : " 读不到宽高"}，${used}。` });
    }
    if (Object.keys(assigned).length) cut.covers = assigned;
    else delete cut.covers;
  }
  return warnings;
}

export const OFFLINE_QUEUE_MESSAGE = "已经排队。这台电脑开着就会接着传；重启后，下次用 Hifabu 时接着传。";
const SPACE_QUEUE_MESSAGE = "Hifabu 传片空间暂时满了，已排队，空出来会自动接着传。";
export const DIRECT_TRANSFER_SETUP = "两台电脑都装上 Tailscale、登录同一个 Hifabu 账号，就能直接传。";
export const DIRECT_QUEUE_MESSAGE = "暂时连不上发布机，这一期先在这台电脑上排着。两台电脑都装上 Tailscale、登录同一个 Hifabu 账号，连上后会自动送过去，不用再说。";
const PUBLISHER_UPDATE_MESSAGE = "发布机上的 Hifabu 版本旧，暂时收不了这一期：在那台电脑的「系统」页点「现在更新」，更新后会自动收下，不用重新交。";
export function relayQueueBlockMessage(code) {
  if (code === "relay_disabled") return DIRECT_QUEUE_MESSAGE;
  if (code === "disk_low" || code === "quota_exceeded") return SPACE_QUEUE_MESSAGE;
}
export const relayInterrupted = (code) => code === "unreachable" || code === "interrupted";

const describeOverage = ({ platform, label, actual, limit, unit }) => `${copyLabel(platform)}${label}超了 ${actual - limit} ${unit}`;
const describeWarning = (warning) => warning.code === "copy_fallback" && warning.fields?.includes("body")
  ? `${copyLabel(warning.platform)}沿用了通用正文。` : warning.message;

export const reloginDeliveryNote = (platform) => `${copyLabel(platform)}要在发布机重新登录；可以先确认，登录后再发`;

export function formatWorkPush(data) {
  // A full CLI can still be talking to an older running daemon.
  const count = Array.isArray(data.files) ? data.files.filter(({ upload }) => upload !== false).length : data.files;
  const eta = data.dryRun && count ? `，传输约 ${formatDuration(data.etaSeconds)}` : "";
  const lines = data.dryRun ? [`预览「${data.title}」→ 账号组「${data.group}」${eta}`] : [data.message];
  if (data.dryRun && (data.message || data.confirmBlocked > 0)) lines.unshift(data.message ?? confirmBlockMessage(data.confirmBlocked));
  if (!count) lines.push("这次只更新文案，不用重传视频");
  else if (!data.dryRun) lines.push(`${count} 个文件需上传，${formatBytes(data.bytes)} → 账号组「${data.group}」`);
  if (data.dryRun) {
    for (const cut of data.cuts ?? []) {
      if (cut.platforms) lines.push(`  ${cut.title}（${cut.language}） → ${cut.platforms.join("、") || "无平台"}`);
      for (const [platform, at] of Object.entries(cut.publish_at ?? {})) {
        lines.push(`  ${cut.title} · ${copyLabel(platform)} · 指定 ${at}`);
      }
    }
    for (const file of data.files) {
      const present = data.route === "direct" ? "已在发布机" : "已在 Hifabu";
      lines.push(`  ${file.name} · ${formatBytes(file.size)} · ${file.upload === false ? present : "需上传"}`);
    }
    for (const row of data.rejected) lines.push(`  ${row.cut}：${row.reason}`);
  } else if (data.warning && !data.message.includes(data.warning.message)) lines.push(data.warning.message);
  for (const { cut, account, code, reason, nextStep, blocksConfirm } of data.problems ?? []) {
    const subject = cut ?? (code === "account_needs_login" ? account : null);
    lines.push(`  ${subject ? subject + "：" : ""}${reason}。${blocksConfirm === false ? "" : `${nextStep}后才能确认。`}`);
  }
  for (const warning of data.warnings ?? []) {
    if (warning.blocksConfirm) continue; // Older daemons duplicate login notices in problems.
    lines.push(warning.cut ? `  ${warning.cut}：${describeWarning(warning)}` : describeWarning(warning));
  }
  for (const { cut, platform, fields, basis } of data.publishedChangedPreview ?? []) {
    lines.push(`  ${cut} · ${copyLabel(platform)} · ${fields.map(copyFieldLabel).join("、")} · 手动编辑（${basis}）`);
  }
  if (data.publishedChangedPreviewNote) lines.push(data.publishedChangedPreviewNote);
  return lines;
}

const zonedTime = (at) => new Date(at).toLocaleString(undefined, { timeZoneName: "shortOffset" });

export function formatDelivery({ id, title, label, message, summary, publishTimesUnapplied }, { showCuts = false } = {}) {
  // Older publishers used platforms for pending drafts and did not send pending.
  const cuts = showCuts ? (summary?.cuts ?? []).filter(({ pending }) => Array.isArray(pending)) : [];
  const advisory = confirmBlockMessage(summary?.confirmBlocked);
  const statusMessage = advisory && message.startsWith(advisory) ? message.slice(advisory.length) : message;
  const hasOverage = summary?.problems?.some(({ overage }) => overage);
  const statusLabel = hasOverage ? "已交到发布机" : cuts.length ? "已送到" : label;
  const lines = [`${id}${title ? ` · ${title}` : ""} · ${statusLabel}：${statusMessage}`];
  if (advisory) lines.unshift(advisory);
  const labels = (platforms) => platforms.map((platform) => COPY_LIMITS[platform]?.label ?? platform).join("、");
  for (const cut of cuts) {
    const { platforms, pending } = cut;
    if (!platforms?.length) continue;
    lines.push(`  ${cut.title} · 去向：${labels(platforms)}`);
    if (pending.length) {
      lines.push(`    等你确认：${labels(pending)}`);
    } else if (platforms.every((platform) => summary.kept?.some((draft) =>
      draft.cut === cut.title && copyPlatformOf(draft.platform) === platform &&
      !["pending_confirm", "skipped", "canceled"].includes(draft.state)))) {
      lines.push("    这支要发的平台都已经确认或发出了");
    }
  }
  for (const warning of summary?.warnings ?? []) lines.push(`  ${warning.cut}：${describeWarning(warning)}`);
  for (const { account, code, reason, overage, blocksConfirm } of summary?.problems ?? []) {
    if (overage) lines.push(`  ${describeOverage(overage)}，已经交过去，确认前在发布机上改短`);
    else if (showCuts || (blocksConfirm === false && ["account_expired", "account_logged_out", "account_needs_login"].includes(code))) {
      lines.push(`  ${account ? account + " · " : ""}${reason}`);
    }
  }
  if (showCuts) {
    for (const { cut, platform, account, url, fields, how } of summary?.publishedChanged ?? []) {
      lines.push(`  ${cut} · ${copyLabel(platform)} ${account} · ${fields.map(copyFieldLabel).join("、")} · ${how === "manual" ? "手动编辑" : how}${url ? ` · ${url}` : ""}`);
    }
  }
  const destination = ({ platform, account }) => [copyLabel(platform), account].filter(Boolean).join(" ");
  const scheduled = showCuts ? summary?.schedule ?? [] : [];
  if (showCuts && publishTimesUnapplied) lines.push("发布机已收到，但没有采用这次指定的时间。");
  if (scheduled.length) {
    lines.push("以下为发布机收到投递时的安排，之后在发布机上改过的时间这里不会更新。");
    for (const item of scheduled) {
      const time = item.suggestedAt == null ? "没定时间" : zonedTime(item.suggestedAt);
      const result = {
        on_time: `收到时按指定时间排在 ${time}`,
        shifted: `收到时排在 ${time}，原定 ${item.requestedAt}，已顺延`,
        kept: `收到时保留原时间（${time}），本次指定 ${item.requestedAt}`,
        not_created: `没生成平台稿，指定 ${item.requestedAt}`,
      };
      lines.push(`  ${item.cut} · ${destination(item)} · ${result[item.result]}（${item.reason}）`);
    }
  }
  for (const draft of summary?.drafts ?? []) {
    if (scheduled.some((item) => item.cutId === draft.cutId && item.accountId === draft.accountId)) continue;
    const time = draft.suggestedAt == null ? "没定时间" : zonedTime(draft.suggestedAt);
    lines.push(`  ${destination(draft)} · ${time}`);
  }
  for (const rejection of summary?.rejected ?? []) lines.push(`  ${destination(rejection)}：${rejection.reason}`);
  return lines;
}

function remoteDeliveryStatus(row, activity) {
  const view = deliveryStatusView(row, activity);
  return {
    ...view,
    ...(row.state === "ingested" && usesPublishTimes(row.manifest) && !Array.isArray(row.summary?.schedule)
      && { publishTimesUnapplied: true }),
    ...(row.waitingForPublisherUpdate && view.state === "waiting" ? {
      state: "waiting_for_publisher_update", label: "等发布机更新", message: "还在 Hifabu 上，等发布机更新后收下。",
    } : {}),
    ...(row.summary?.confirmBlocked == null ? {} : { confirmBlocked: row.summary.confirmBlocked }),
  };
}

export const directDelivered = (name) => `已经直接交到${name || "发布机"}。`;

export function directDeliveryStatus(row, name) {
  const view = remoteDeliveryStatus(row, row);
  const advisory = confirmBlockMessage(view.summary?.confirmBlocked);
  const summary = view.message.startsWith(advisory) ? view.message.slice(advisory.length) : view.message;
  return {
    ...view, route: "direct", publisherName: name,
    ...(view.state === "waiting" && { label: "已交到发布机", message: directDelivered(name), offline: false }),
    ...(view.state === "downloading" && { label: "发布机在处理", message: directDelivered(name) + "正在处理作品。" }),
    ...(view.state === "awaiting_confirmation" && { message: advisory + directDelivered(name) + summary }),
  };
}

// A new inbox can accept v1 before its first pull has recorded an accepts array.
export function directPublisherInfo(info) {
  return info?.features?.includes("direct-inbox") && !info.accepts ? { ...info, accepts: [DELIVERY_V1] } : info;
}

async function estimateTransfer(cfg, files, details) {
  const estimates = await Promise.all(files.map(async ({ name, size, sha256 }) => {
    const status = details ? await getBlobStatus({ ...cfg, sha256 }).catch((error) => ({ error })) : null;
    const { complete, received = 0, error } = status ?? {};
    const upload = complete !== true;
    const partial = Number.isSafeInteger(received) && received >= 0 && received <= size ? received : 0;
    return { file: { name, size, upload }, bytes: upload ? size - partial : 0, error };
  }));
  const error = estimates.find((estimate) => estimate.error)?.error;
  const warning = error && {
    code: error.code,
    message: cfg.direct ? "暂时查不到发布机上已有的文件，未确认的文件按需要上传估算。"
      : error.code === "relay_disabled" ? DIRECT_QUEUE_MESSAGE : "未能核对 Hifabu 上的已有文件，未确认的文件按需要上传估算。",
  };
  const totalBytes = files.reduce((n, { size }) => n + size, 0);
  const bytes = estimates.reduce((n, estimate) => n + estimate.bytes, 0);
  const speeds = { ...BASELINE_TRANSFER };
  for (const key of Object.keys(speeds)) {
    if (Number.isFinite(details?.[key]) && details[key] > 0) speeds[key] = details[key];
  }
  const uploadSeconds = transferSeconds(bytes, speeds.uploadBytesPerSecond);
  const downloadSeconds = transferSeconds(bytes, speeds.downloadBytesPerSecond);
  const result = {
    files: estimates.map(({ file }) => file),
    bytes, totalBytes, etaSeconds: uploadSeconds + downloadSeconds,
  };
  return { result, transfer: { ...speeds, uploadSeconds, downloadSeconds }, warning };
}

/** Shared delivery commands. The caller supplies its connection and upload state backend. */
export function createDeliveryHandlers({ makerConnection, state, uploadQueue, directDelivery, copyAdvisories, defaultGroupOf = () => null, clientName = () => "hifabu-cli", onFailure = () => {}, onRelayDeliveryRead = () => {}, log = () => {} }) {
  const uploading = new Map();
  const relayDeliveryRead = async (request) => {
    const data = await request;
    try { await onRelayDeliveryRead(); }
    catch { /* An optional observer must not change the delivery result. */ }
    return data;
  };
  const sameMaker = (row, cfg) => directDelivery ? directDelivery.owns(row, cfg)
    : row.url === cfg.url && (row.connectionKey ? row.connectionKey === relayConnectionKey(cfg) : !cfg.accountId);
  const makerFailures = (cfg) => state.failures().filter((row) => sameMaker(row, cfg) && Date.now() - row.updatedAt < RETENTION_MS);
  const withNotice = (view, notices) => {
    const notice = notices.get(view.id);
    return { ...view, ...(notice ? { notice } : {}) };
  };
  const makerNotices = (cfg) => new Map((state.notices?.() ?? []).filter((row) => sameMaker(row, cfg)).map(({ id, notice }) => [id, notice]));
  const localStatus = (row, lastPullAt = null) => {
    const elapsed = (Date.now() - row.createdAt) / 1000;
    const speed = !row.uploaderPid && elapsed >= 1 && row.sent ? row.sent / elapsed : row.uploadBytesPerSecond;
    const progress = deliveryProgress(row.sent, row.totalBytes, speed);
    const state = row.queued ? "queued" : row.errorCode ? "failed" : "uploading";
    const { id, title, group, totalBytes, createdAt, updatedAt } = row;
    const view = { id, title, group, totalBytes, createdAt, updatedAt, lastPullAt, state, progress,
      ...(row.deliveryRoute === "direct" && { route: "direct" }), ...(row.publisherName && { publisherName: row.publisherName }) };
    if (state === "queued") {
      const { errorCode, retryAt } = row;
      const reason = errorCode === "relay_disabled" || (row.directQueue && errorCode === "publisher_unavailable")
        ? DIRECT_QUEUE_MESSAGE : row.reason;
      let message = "已登记，等后台上传。";
      if (row.directQueue || errorCode === "relay_disabled") message = reason;
      else if (uploadQueue?.background && (row.hold || relayQueueBlockMessage(errorCode) || relayInterrupted(errorCode) ||
          ["group_not_found", "publisher_unavailable"].includes(errorCode))) {
        message = reason ?? message;
      } else if (uploadQueue?.flush) message = "已排队，下次交付时会接着传。";
      else if (errorCode === "unreachable") message = "Hifabu 连不上，已经排队。网通后会自动接着传。";
      else if (errorCode) message = "上传中断，已经排队。后台会自动接着传。";
      return { ...view, label: "排队中", message, ...(errorCode ? { errorCode, reason, retryAt } : {}),
        ...(row.groupOptions ? { groupOptions: row.groupOptions } : {}), ...(row.notice ? { notice: row.notice } : {}) };
    }
    if (state === "failed") {
      const { errorCode, reason, nextStep } = row;
      return { ...view, label: "没交成", errorCode, reason, nextStep, message: `没交成：${reason}` };
    }
    return { ...view, label: "正在传", ...(row.notice ? { notice: row.notice } : {}),
      message: `正在传 ${title}：${formatBytes(progress.bytes)} / ${formatBytes(totalBytes)}，还要约 ${formatDuration(progress.etaSeconds)}。` };
  };

  return {
    "work.push": async ({ manifest, group, dryRun = false }) => {
      const cfg = makerConnection();
      if (!manifest || !existsSync(manifest)) fail(`找不到清单：${manifest ?? "（没给）"}`);
      let raw;
      try {
        raw = JSON.parse(readFileSync(manifest, "utf8"));
      } catch (err) {
        fail(`清单不是合法的 JSON：${manifest}（${err.message}）`);
      }
      const deliveryV1 = isVersionedDelivery(raw);
      if (deliveryV1) validateManifestForPush(raw, clientName);
      const groupName = String(deliveryV1 ? raw.target.group : group ?? cfg.defaultGroup ?? defaultGroupOf(manifest) ?? "").trim();
      if (!groupName) fail("要先选账号组：投递到发布机上的哪个账号组", "--group <组名>，或用 vk relay connect 记住默认组");
      if (deliveryV1 && group != null && group.trim() !== groupName) fail("指定的账号组和清单里的目标组不一致。", "让 --group 和清单的 target.group 一致。");
      const baseDir = dirname(resolvePath(manifest));
      const rel = (p) => (typeof p === "string" && p ? resolvePath(baseDir, p) : p);
      const declaredFiles = deliveryV1 ? deliveryFiles(raw) : [];
      const coverWarnings = deliveryV1 ? alignDeliveryCovers(raw.cuts, rel) : [];
      const legacyCuts = () => (Array.isArray(raw?.cuts) ? raw.cuts : []).map((c) => ({
        ...c,
        ...(c?.cover ? { cover: rel(c.cover) } : {}),
        versions: (Array.isArray(c?.versions) ? c.versions : []).map((v) => ({ ...v, ...(v?.cover ? { cover: rel(v.cover) } : {}), asset: rel(v?.asset) })),
      }));
      const plan = deliveryV1 ? deliveryWorkPlan(raw, (file) => rel(file.name))
        : { title: raw?.title, source: raw?.source, cuts: legacyCuts(), ai_generated: raw?.work?.ai_generated };
      const { cuts } = plan;
      // 结构仍按 work.add 校验。专属文案的超限由发布机能力决定是否允许交付。
      const rejected = [];
      const explicitOverages = [];
      const addRejection = (violation) => {
        if (!rejected.some((r) => r.platform === violation.platform && r.cut === violation.cut && r.reason === violation.reason)) rejected.push(violation);
      };
      const checked = checkWorkPlan(plan, { onCopyViolation: (violation) => explicitOverages.push(violation), deliveryV1 });
      const covers = [...new Set(cuts.flatMap((c) => [c.cover, ...(deliveryV1 ? Object.values(c.covers ?? {}) : []), ...c.versions.map((v) => v.cover)]).filter(Boolean))];
      const missingCovers = covers.filter((a) => !existsSync(a) || !statSync(a).isFile());
      if (missingCovers.length) fail(`找不到封面图片：${missingCovers.join("、")}（路径相对清单所在目录）`);
      const assets = [...new Set(cuts.flatMap((c) => c.versions.map((v) => v.asset)))];
      const missing = assets.filter((a) => !existsSync(a));
      if (missing.length) fail(`找不到成片：${missing.join("、")}（路径相对清单所在目录）`);
      const nonFiles = assets.filter((a) => !statSync(a).isFile());
      if (nonFiles.length) fail(`Hifabu 目前只支持视频文件，不支持图片目录：${nonFiles.join("、")}`);

      const files = [];
      const bySha = new Map();
      const usedPaths = new Set([...assets, ...covers]);
      for (const path of new Set([...usedPaths, ...declaredFiles.map(({ name }) => rel(name))])) {
        const size = statSync(path, { throwIfNoEntry: false })?.size;
        if (!size) fail(`文件是空的：${path}，补好后再交付`);
        const sha256 = await hashFile(path);
        if (usedPaths.has(path)) files.push({ path, sha256, size, name: basename(path) });
        bySha.set(path, { sha256, size });
      }
      if (deliveryV1) {
        for (const file of declaredFiles) {
          const actual = bySha.get(rel(file.name));
          if (actual.sha256 !== file.sha256.toLowerCase() || actual.size !== file.size) {
            throw Object.assign(new Error("素材「" + file.name + "」和清单里的 SHA-256 或大小不一致，请重新生成清单。"), { code: "hash_mismatch" });
          }
        }
      }
      const unique = uniqueBlobs(files);
      const warnings = [];
      const explicit = usesCutTargets(raw);
      const multiCover = usesCutCovers(raw);
      const canDefer = (err) => !!uploadQueue && (err.code === "relay_disabled" ||
        (uploadQueue.background && (err.retryable || relayQueueBlockMessage(err.code) ||
          err.code === "group_not_found" || err.code === "unauthorized")));
      const routing = directDelivery ? await directDelivery.choose(cfg, groupName) : { connection: cfg };
      const { direct, connection, publisherName, pendingMessage, directSnapshot } = routing;
      const probe = { ...connection, direct, signal: !direct && !dryRun && uploadQueue?.background ? AbortSignal.timeout(700) : undefined };
      const defer = (err) => {
        if (!canDefer(err)) throw err;
        const groups = err.data?.groups ?? [];
        const message = direct || routing.hasPublisherDirectory && relayInterrupted(err.code) ? pendingMessage : relayQueueBlockMessage(err.code) ??
          (err.code === "group_not_found" && groups.length === 1 ? `发布机上只有「${groups[0]}」，Hifabu 会改交到这个组。`
            : err.code === "group_not_found" ? "Hifabu 会核对账号组并接着传。" : "发布机连上后会自动收下。");
        warnings.push({ code: err.code, message });
        return null;
      };
      const details = connection && await ping({ ...probe, details: true }).then((info) => direct ? directPublisherInfo(info) : info).catch((err) => {
        if (canDefer(err)) return defer(err);
        if (explicit || multiCover || (dryRun && !err.retryable)) throw err;
        warnings.push({ code: err.code, message: "暂时连不上 Hifabu，按所有文件都需要上传估算。" });
        return null;
      });
      if (!connection && pendingMessage) warnings.push({ code: "publisher_unavailable", message: pendingMessage });
      const waitingForPublisher = uploadQueue?.background && deliveryV1 && details &&
        !Array.isArray(details.accepts) && details.lastPullAt == null && details.relay?.features?.includes("group-snapshot");
      if (waitingForPublisher) warnings.push({ code: "group_snapshot_unavailable", message: "发布机连上后会自动收下。" });
      let target;
      let publisherOutdated = false;
      if (deliveryV1 && details && !waitingForPublisher) {
        publisherOutdated = checkDeliveryFeatures(raw, details);
        target = await (directSnapshot ? previewDeliveryTarget(directSnapshot, groupName, raw, explicit)
          : explicit ? checkCutTargets(probe, raw)
          : uploadQueue?.background ? getGroupSnapshot(probe).then((snapshot) => deliveryTargetGroup(snapshot, groupName))
          : getDeliveryTargetGroup(probe, groupName)).catch((err) => {
            if (err.code === "group_not_found" && !uploadQueue?.background) fail(err.message);
            return defer(err);
          });
        if (!target && uploadQueue?.background && !publisherOutdated && !warnings.length) {
          warnings.push({ code: "group_snapshot_unavailable", message: "发布机连上后会自动收下。" });
        }
      }
      if (dryRun && usesPublishTimes(raw)) {
        const supported = details?.features?.includes(PUBLISH_TIMES);
        const known = direct && details || Array.isArray(details?.accepts) || details?.lastPullAt != null;
        if (!supported) {
          warnings.push(known
            ? { code: "publish_times_unsupported", message: "发布机版本旧，不会按你定的时间排" }
            : { code: "publish_times_unknown", message: "暂时无法确认发布机是否支持指定时间" });
        }
        if (target) {
          const available = new Set(target.accounts.map(({ platform }) => platform));
          for (const cut of raw.cuts) {
            if (cut.platforms) continue;
            for (const platform of Object.keys(cut.publish_at ?? {})) {
              if (!available.has(platform)) warnings.push({ code: "publish_times_no_account",
                cut: cut.title ?? raw.work.title, message: `${copyLabel(platform)}没有账号，指定时间用不上` });
            }
          }
        }
      }
      const acceptsOverlimit = Array.isArray(details?.features) && details.features.includes(COPY_OVERLIMIT);
      const deferredCopyCheck = (!details && (uploadQueue?.background || warnings.some(({ code }) => code === "relay_disabled"))) || waitingForPublisher;
      let copyRefusal;
      if (!acceptsOverlimit && !deferredCopyCheck && explicitOverages.length) {
        const notes = explicitOverages.map(({ cut, overages }) => `「${cut}」${overages.map(describeOverage).join("、")}`);
        copyRefusal = `不能交：${notes.join("；")}。请在制作机上改短后再交。`;
        if (!dryRun) throw Object.assign(new Error(copyRefusal), { code: "copy_too_long" });
        for (const { overages, ...violation } of explicitOverages) addRejection(violation);
      }
      if (deliveryV1 && details && !waitingForPublisher && !explicit && !multiCover && (dryRun || (uploadQueue && !uploadQueue.background))) {
        assertPublisherAccepts(details, raw.schema);
      }
      // 旧清单和后台交付也尽量用快照判去向，预检本身不阻断已有的交付路径。
      const copyTarget = target ?? (details && !deliveryV1
        ? await (directSnapshot ? previewDeliveryTarget(directSnapshot, groupName, raw, false)
          : getDeliveryTargetGroup(probe, groupName)).catch(() => null)
        : null);
      const targetPlatforms = target ? [...new Set(target.accounts.map(({ platform }) => platform))] : undefined;
      const copyPlatforms = copyTarget ? [...new Set(copyTarget.accounts.map(({ platform }) => platform))] : undefined;
      const problems = [];
      const copyWarnings = [];
      const previewCuts = checked.plan.map((cut, i) => {
        const version = cut.versions.find((v) => v.language === "zh") ?? cut.versions[0];
        const { copy: entries, deliveryPlatforms } = version.meta ?? {};
        const context = { cut: cut.title, language: version.language };
        for (const platform of deliveryPlatforms ?? copyPlatforms ?? Object.keys(entries ?? {}).filter((key) => key !== "default")) {
          const copy = effectiveCopy({ overrides: { copy: entries?.[copyPlatformOf(platform)] }, versionMeta: version.meta, cutTitle: cut.title });
          for (const { message, ...issue } of [...(copyAdvisories?.(platform, copy) ?? []), ...copyBlockers(platform, copy)]) {
            problems.push({ ...context, platform, ...issue, reason: message });
          }
          const warning = copyFallbackWarning(entries, platform);
          if (warning) copyWarnings.push({ ...context, ...warning });
        }
        const coverPlatforms = new Set((copyTarget?.accounts ?? [])
          .filter(({ platform }) => !deliveryPlatforms || deliveryPlatforms.includes(copyPlatformOf(platform)))
          .map(({ platform, backend }) => backend ?? platform));
        for (const platform of coverPlatforms) {
          for (const { message, ...issue } of selectCovers({ platform, meta: version.meta }).problems) {
            problems.push({ ...context, platform, ...issue, reason: message });
          }
        }
        const platforms = deliveryPlatforms ?? targetPlatforms;
        if (dryRun && !acceptsOverlimit && !deferredCopyCheck) {
          for (const platform of platforms ?? Object.keys(COPY_LIMITS)) {
            const copy = copyFor(entries, platform);
            const bad = copyViolations(platform, { ...copy, title: copy.title ?? cut.title });
            if (bad.length) addRejection({ ...context, platform, reason: bad.join("；") });
          }
        }
        const publishAt = deliveryV1 ? raw.cuts[i].publish_at : undefined;
        return { title: cut.title, language: version.language, platforms: platforms ?? null,
          ...(publishAt && { publish_at: publishAt }) };
      });
      for (const { platform, name, state } of copyTarget?.accounts ?? []) {
        const targets = previewCuts.some((cut) => (cut.platforms ?? copyPlatforms)?.includes(platform));
        if (state !== "needs_login" || !targets) continue;
        problems.push({ code: "account_needs_login", platform, account: name, blocksConfirm: false, reason: reloginDeliveryNote(platform), nextStep: "在发布机重新登录" });
      }
      const confirmBlocked = problems.filter(({ blocksConfirm }) => blocksConfirm).length;
      const advisory = confirmBlockMessage(confirmBlocked);
      const copyNotes = { confirmBlocked, ...(problems.length ? { problems } : {}) };
      const notices = [...coverWarnings, ...copyWarnings];
      const reportWarnings = (registered = false) => publisherOutdated ? [{
        code: "publisher_outdated", message: (registered ? "已经交到 Hifabu。" : "") + PUBLISHER_UPDATE_MESSAGE,
      }, ...notices] : notices;
      const deliveryNotes = (registered = false) => {
        const report = reportWarnings(registered);
        return { ...copyNotes, ...(report.length ? { warnings: report } : {}) };
      };
      const [{ result, transfer, warning: transferWarning }, historyPreview] = await Promise.all([
        estimateTransfer(probe, unique, details),
        dryRun && deliveryV1 && connection ? previewPublishedChanges(connection, raw.work.key, raw, checked, previewCuts) : noPublishedPreview,
      ]);
      if (transferWarning) warnings.push(transferWarning);
      if (dryRun) {
        const { freeBytes = null, minFreeBytes = MIN_FREE_BYTES } = details ?? {};
        if (freeBytes == null && details) warnings.push({ code: "disk_unknown", message: direct ? "暂时查不到发布机的剩余空间。" : "暂时查不到 Hifabu 的剩余传片空间。" });
        if (freeBytes != null && freeBytes - result.bytes < minFreeBytes) {
          const gb = (n) => `${(n / 1024 ** 3).toFixed(1)}GB`;
          const message = direct ? "发布机磁盘快满了，交付会先排队。"
            : uploadQueue?.background ? "Hifabu 传片空间暂时满了，交付会先排队。"
            : `Hifabu 传片空间不足，剩余 ${gb(freeBytes)}，交付后需保留 ${gb(minFreeBytes)}。已送到发布机的旧投递满 7 天会自动清理。`;
          warnings.push({ code: "disk_low", message });
        }
        return {
          dryRun: true, group: groupName, title: checked.t, ...result, transfer,
          ...(direct && { route: "direct", publisherName }),
          freeBytes, minFreeBytes, rejected: targetPlatforms ? rejected.filter(({ platform }) => targetPlatforms.includes(platform)) : rejected,
          ...copyNotes, warnings: [...warnings, ...reportWarnings()], ...historyPreview, ...((copyRefusal || advisory) ? { message: copyRefusal ?? advisory } : {}),
          ...(deliveryV1 ? { cuts: previewCuts } : {}),
        };
      }
      const blobOf = (o) => (o?.cover ? { cover: "blob:" + bySha.get(o.cover).sha256 } : {});
      const wire = deliveryV1 ? raw : {
        title: raw.title,
        ...(raw.source == null ? {} : { source: rel(raw.source.trim()) }),
        ...(plan.ai_generated !== undefined ? { work: { ai_generated: plan.ai_generated } } : {}),
        cuts: cuts.map((c) => ({ ...c, ...blobOf(c), versions: c.versions.map((v) => ({ ...v, ...blobOf(v), asset: "blob:" + bySha.get(v.asset).sha256 })) })),
      };
      const id = newDeliveryId();
      const createdAt = Date.now();
      const upload = { id, url: cfg.url, connectionKey: relayConnectionKey(cfg), title: checked.t, group: groupName, totalBytes: result.totalBytes, createdAt, updatedAt: createdAt, sent: 0,
        uploadBytesPerSecond: BASELINE_TRANSFER.uploadBytesPerSecond };
      const needsUpload = result.files.some(({ upload }) => upload);
      const submitted = (delivery) => ({
        id: delivery.id, state: delivery.state, group: groupName, ...result, ...deliveryNotes(true),
        message: `${advisory}${publisherOutdated ? "已交到 Hifabu，等发布机更新。" : "已交到 Hifabu，等发布机来取。"}投递 ${delivery.id}。发布机收下后会等你确认。`,
        ...(warnings.length ? { warning: warnings[0] } : {}),
      });
      if (uploadQueue) {
        const job = uploadQueue.register({ ...upload, manifest: wire, files: unique, ...(publisherName && { publisherName }),
          ...(directDelivery && { origin: cfg.origin }),
          ...(deferredCopyCheck && explicitOverages.length ? { copyOverlimit: true } : {}) });
        const sent = await uploadQueue.flush?.(cfg, job.id);
        if (sent?.delivery) return submitted(sent.delivery);
        if (sent?.failure && !sent.failure.retryable && sent.failure.code !== "relay_disabled") {
          throw Object.assign(sent.failure, { hint: `${sent.nextStep} 投递号 ${job.id}` });
        }
        const relayDisabled = sent?.failure?.code === "relay_disabled" || warnings.some(({ code }) => code === "relay_disabled");
        const noReachableRoute = !connection || routing.hasPublisherDirectory && warnings.some(({ code }) => relayInterrupted(code));
        const message = noReachableRoute && pendingMessage ? `${pendingMessage}投递 ${job.id}。`
          : direct ? `已登记，后台会交给${publisherName || "发布机"}。投递 ${job.id}。`
          : relayDisabled
          ? `${DIRECT_QUEUE_MESSAGE}投递 ${job.id}。`
          : warnings.some(({ code }) => relayInterrupted(code)) && uploadQueue.background
          ? `${OFFLINE_QUEUE_MESSAGE}发布机连上后会自动收下。投递 ${job.id}。`
          : warnings.some(({ code }) => relayQueueBlockMessage(code)) && uploadQueue.background
          ? `${SPACE_QUEUE_MESSAGE}投递 ${job.id}。`
          : uploadQueue.flush
          ? `已排队，投递 ${job.id}。下次交付会继续${needsUpload ? "上传" : "提交清单"}。`
          : `已登记，投递 ${job.id}，后台会${needsUpload ? "上传" : "提交清单"}。` +
            (warnings.some(({ code }) => code === "group_snapshot_unavailable") ? "发布机连上后会自动收下。" : "");
        const warning = relayDisabled ? { code: "relay_disabled", message: DIRECT_QUEUE_MESSAGE }
          : warnings[0] ?? (sent?.failure && { code: sent.failure.code, message: sent.failure.message });
        return { id: job.id, state: "pending", group: groupName, ...result, ...deliveryNotes(), message: advisory + message,
          ...(direct && { route: "direct" }), ...(publisherName && { publisherName }), ...(warning ? { warning } : {}) };
      }
      log(needsUpload ? `[relay] 上传文件并提交清单到中转…` : `[relay] 提交清单到中转…`);
      uploading.set(id, upload);
      try {
        const delivery = await pushDelivery({
          ...cfg, id, group: groupName, manifest: wire, files: unique,
          onProgress: ({ deliverySent }) => { upload.sent = deliverySent; upload.updatedAt = Date.now(); },
        });
        return submitted(delivery);
      } catch (err) {
        const errorCode = err.code ?? "upload_failed";
        const nextStep = errorCode === "relay_disabled" ? DIRECT_TRANSFER_SETUP : err.hint ?? (errorCode === "disk_low" || errorCode === "quota_exceeded" ? "等 Hifabu 有足够的传片空间后再试。"
          : "请在 Hifabu 查看这条投递的失败原因。");
        const reason = errorCode === "relay_disabled" ? DIRECT_TRANSFER_SETUP : err.message;
        const failed = { ...upload, updatedAt: Date.now(), errorCode, reason, nextStep };
        state.finishJob(id, failed, Date.now() - RETENTION_MS);
        onFailure(id, failed);
        throw Object.assign(err, { message: reason, hint: `${nextStep} 投递号 ${id}` });
      } finally {
        uploading.delete(id);
      }
    },

    "delivery.list": async () => {
      const cfg = makerConnection();
      const active = uploadQueue ? uploadQueue.list(cfg) : [...uploading.values()].filter((row) => sameMaker(row, cfg));
      const local = active.concat(makerFailures(cfg));
      const direct = await directDelivery?.list(cfg) ?? [];
      const result = directDelivery && !directDelivery.relayAvailable(cfg) ? { deliveries: [] } : await relayDeliveryRead(listDeliveryStatus(cfg)).catch((err) => {
        if (!(local.length || direct.length) || (!err.retryable && !relayQueueBlockMessage(err.code) && err.code !== "unauthorized")) throw err;
        return { deliveries: [], warning: local.some((row) => row.hold === "login") ? undefined : "暂时无法查询 Hifabu 上的其他投递。" };
      });
      const { lastPullAt = null, downloadBytesPerSecond, warning } = result;
      const notices = makerNotices(cfg);
      const directIds = new Set(direct.map(({ id }) => id));
      const deliveries = direct.concat(result.deliveries.filter(({ id }) => !directIds.has(id))
        .map((row) => withNotice(remoteDeliveryStatus(row, { lastPullAt, downloadBytesPerSecond }), notices)));
      const remoteIds = new Set(deliveries.map((row) => row.id));
      for (const row of local) if (!remoteIds.has(row.id)) deliveries.push(localStatus(row, lastPullAt));
      deliveries.sort((a, b) => b.createdAt - a.createdAt);
      return { deliveries, lastPullAt, ...(warning ? { warning } : {}) };
    },

    "delivery.show": async ({ id }) => {
      if (!/^dl_[0-9a-f]{12,32}$/.test(id)) fail("投递号不合法：请核对投递列表里的编号", "vk delivery list");
      const cfg = makerConnection();
      const active = uploadQueue ? uploadQueue.list(cfg).find((row) => row.id === id) : uploading.get(id);
      const direct = await directDelivery?.show(cfg, id);
      if (direct) return withNotice(direct, makerNotices(cfg));
      if (active && sameMaker(active, cfg)) return localStatus(active);
      const failed = makerFailures(cfg).find((row) => row.id === id);
      if (directDelivery && !directDelivery.relayAvailable(cfg)) {
        if (failed) return localStatus(failed);
        fail("找不到这条投递。请核对投递号，或查看最近的投递。");
      }
      try {
        const cloud = await relayDeliveryRead(getDeliveryStatus({ ...cfg, id }));
        return withNotice(remoteDeliveryStatus(cloud, cloud), makerNotices(cfg));
      } catch (err) {
        if (failed && (err.status === 404 || err.retryable || err.code === "relay_disabled")) return localStatus(failed);
        throw err;
      }
    },
  };
}
