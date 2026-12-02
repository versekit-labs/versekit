import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, resolve as resolvePath } from "node:path";
import { hashFile, uniqueBlobs, newDeliveryId, ping, pushDelivery, listDeliveryStatus, getDeliveryStatus, relayConnectionKey, assertPublisherAccepts, getBlobStatus, getGroupSnapshot, deliveryTargetGroup, checkCutTargets, checkDeliveryFeatures } from "../../relay/src/client.mjs";
import { BASELINE_TRANSFER, deliveryProgress, deliveryStatusView, formatBytes, formatDuration, transferSeconds, MIN_FREE_BYTES, RETENTION_MS } from "../../relay/src/status.mjs";
import { COPY_OVERLIMIT, DELIVERY_V1, deliveryCopy, deliveryFiles, deliverySchema, isVersionedDelivery, usesCutCovers, usesCutTargets, validateDeliveryV1 } from "../../relay/src/delivery-v1.mjs";
import { BUILTIN_COVER_SLOTS, COVER_SPECS, changedPublishedFields, checkWorkPlan, confirmBlockMessage, COPY_LIMITS, copyFallbackWarning, copyFieldLabel, copyFor, copyLabel, copyPlatformOf, copyViolations, effectiveCopy } from "./plan-rules.mjs";
import { copyBlockers } from "./blockers.mjs";
import { checkCoverRatios, selectCovers } from "./cover-selection.mjs";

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
  const { title, language = defaultLanguage } = manifest.work;
  const cuts = manifest.cuts.map(({ title: cutTitle, language: cutLanguage, platforms, video, cover, covers, copy }, i) => ({
    title: cutTitle ?? (manifest.cuts.length === 1 ? title : "成片 " + (i + 1)),
    ...(cover ? { cover: pathOf(cover) } : {}),
    ...(covers ? { covers: Object.fromEntries(Object.entries(covers).map(([slot, file]) => [slot, pathOf(file)])) } : {}),
    copy: deliveryCopy(copy, platforms),
    versions: [{ language: cutLanguage ?? language, asset: pathOf(video),
      ...(platforms ? { meta: { deliveryPlatforms: platforms } } : {}) }],
  }));
  return { title, cuts };
}

export async function getDeliveryTargetGroup(cfg, group) {
  const snapshot = await getGroupSnapshot(cfg).catch((err) => { if (!err.retryable) throw err; return null; });
  return deliveryTargetGroup(snapshot, group);
}

const noPublishedPreview = {
  publishedChangedPreview: null,
  publishedChangedPreviewNote: "找不到上次交付记录，没法预告已发出的改动，以正式回报为准。",
};

async function previewPublishedChanges(cfg, workKey, manifest, checked, previewCuts) {
  try {
    const { deliveries } = await listDeliveryStatus(cfg);
    // The maker list is newest first by delivery time, including pending deliveries.
    const previous = deliveries.find((row) => row.state === "ingested" && row.manifest?.work?.key === workKey);
    if (!previous) return noPublishedPreview;
    const { manifest: prior, summary, state } = await getDeliveryStatus({ ...cfg, id: previous.id });
    if (state !== "ingested" || prior?.work?.key !== workKey ||
        !(Array.isArray(summary?.kept) || summary?.cuts?.some((cut) => Array.isArray(cut.kept)))) {
      return noPublishedPreview;
    }
    const oldPlan = checkWorkPlan(deliveryWorkPlan(prior, (file) => file.name), { deliveryV1: true, onCopyViolation() {} });
    const oldCuts = new Map(oldPlan.plan.map((cut, i) => [cut.title, { ...cut, files: prior.cuts[i] }]));
    const published = new Map();
    const add = (cut, { platform, state }) => {
      if (!["published", "published_limited"].includes(state)) return;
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
      publishedChangedPreviewNote: "发布机上手动标记过「我已在平台上改好」，或从别的制作机交过，都可能影响预告。以正式回报的已发稿改动为准。",
    };
  } catch {
    return noPublishedPreview;
  }
}

const describeOverage = ({ platform, label, actual, limit, unit }) => `${copyLabel(platform)}${label}超了 ${actual - limit} ${unit}`;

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
    }
    for (const file of data.files) lines.push(`  ${file.name} · ${formatBytes(file.size)} · ${file.upload === false ? "已在中转" : "需上传"}`);
    for (const row of data.rejected) lines.push(`  ${row.cut}：${row.reason}`);
  } else if (data.warning) lines.push(data.warning.message);
  for (const { cut, reason, nextStep, blocksConfirm } of data.problems ?? []) {
    lines.push(`  ${cut ? cut + "：" : ""}${reason}。${blocksConfirm === false ? "" : `${nextStep}后才能确认。`}`);
  }
  for (const warning of data.warnings ?? []) {
    if (warning.blocksConfirm) continue; // Older daemons duplicate login notices in problems.
    lines.push(warning.cut ? `  ${warning.cut}：${warning.message}` : warning.message);
  }
  for (const { cut, platform, fields, basis } of data.publishedChangedPreview ?? []) {
    lines.push(`  ${cut} · ${copyLabel(platform)} · ${fields.map(copyFieldLabel).join("、")} · 手动编辑（${basis}）`);
  }
  if (data.publishedChangedPreviewNote) lines.push(data.publishedChangedPreviewNote);
  return lines;
}

export function formatDelivery({ id, title, label, message, summary }, { showCuts = false } = {}) {
  // Older publishers used platforms for pending drafts and did not send pending.
  const cuts = showCuts ? (summary?.cuts ?? []).filter(({ pending }) => Array.isArray(pending)) : [];
  const advisory = confirmBlockMessage(summary?.confirmBlocked);
  const statusMessage = advisory && message.startsWith(advisory) ? message.slice(advisory.length) : message;
  const hasOverage = summary?.problems?.some(({ overage }) => overage);
  const statusLabel = hasOverage ? "已交到发布机" : cuts.length ? "已入库" : label;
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
  for (const warning of summary?.warnings ?? []) lines.push(`  ${warning.cut}：${warning.message}`);
  for (const { account, reason, overage } of summary?.problems ?? []) {
    if (overage) lines.push(`  ${describeOverage(overage)}，已经交过去，确认前在发布机上改短`);
    else if (showCuts) lines.push(`  ${account ? account + " · " : ""}${reason}`);
  }
  if (showCuts) {
    for (const { cut, platform, account, url, fields, how } of summary?.publishedChanged ?? []) {
      lines.push(`  ${cut} · ${copyLabel(platform)} ${account} · ${fields.map(copyFieldLabel).join("、")} · ${how === "manual" ? "手动编辑" : how}${url ? ` · ${url}` : ""}`);
    }
  }
  const destination = ({ platform, account }) => [copyLabel(platform), account].filter(Boolean).join(" ");
  for (const draft of summary?.drafts ?? []) {
    const time = draft.suggestedAt == null ? "没定时间" : new Date(draft.suggestedAt).toLocaleString();
    lines.push(`  ${destination(draft)} · ${time}`);
  }
  for (const rejection of summary?.rejected ?? []) lines.push(`  ${destination(rejection)}：${rejection.reason}`);
  return lines;
}

function remoteDeliveryStatus(row, activity) {
  return {
    ...deliveryStatusView(row, activity),
    ...(row.summary?.confirmBlocked == null ? {} : { confirmBlocked: row.summary.confirmBlocked }),
  };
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
  const warning = error && { code: error.code, message: `未能核对中转已有文件，未确认的文件按需要上传估算：${error.message}` };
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
export function createDeliveryHandlers({ makerConnection, state, uploadQueue, defaultGroupOf = () => null, clientName = () => "hifabu-cli", onFailure = () => {}, log = () => {} }) {
  const uploading = new Map();
  const sameMaker = (row, cfg) => row.url === cfg.url && (row.connectionKey ? row.connectionKey === relayConnectionKey(cfg) : !cfg.accountId);
  const makerFailures = (cfg) => state.failures().filter((row) => sameMaker(row, cfg) && Date.now() - row.updatedAt < RETENTION_MS);
  const localStatus = (row, lastPullAt = null) => {
    const elapsed = (Date.now() - row.createdAt) / 1000;
    const speed = !row.uploaderPid && elapsed >= 1 && row.sent ? row.sent / elapsed : row.uploadBytesPerSecond;
    const progress = deliveryProgress(row.sent, row.totalBytes, speed);
    const state = row.queued ? "queued" : row.errorCode ? "failed" : "uploading";
    const { id, title, group, totalBytes, createdAt, updatedAt } = row;
    const view = { id, title, group, totalBytes, createdAt, updatedAt, lastPullAt, state, progress };
    if (state === "queued") {
      const { errorCode, reason, retryAt } = row;
      let message = "已登记，等后台上传。";
      if (uploadQueue?.flush) message = "已排队，下次交付时会接着传。";
      else if (errorCode === "unreachable") message = "中转连不上，已经排队。网通了会自动接着传，不用再说一遍。";
      else if (errorCode) message = "上传中断，已经排队。后台会自动接着传。";
      return { ...view, label: "排队中", message, ...(errorCode ? { errorCode, reason, retryAt } : {}) };
    }
    if (state === "failed") {
      const { errorCode, reason, nextStep } = row;
      return { ...view, label: "没交成", errorCode, reason, nextStep, message: `没交成：${reason}` };
    }
    return { ...view, label: "正在传",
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
      const legacyCuts = () => (Array.isArray(raw?.cuts) ? raw.cuts : []).map((c) => ({
        ...c,
        ...(c?.cover ? { cover: rel(c.cover) } : {}),
        versions: (Array.isArray(c?.versions) ? c.versions : []).map((v) => ({ ...v, ...(v?.cover ? { cover: rel(v.cover) } : {}), asset: rel(v?.asset) })),
      }));
      const plan = deliveryV1 ? deliveryWorkPlan(raw, (file) => rel(file.name)) : { title: raw?.title, source: raw?.source, cuts: legacyCuts() };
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
      if (deliveryV1) checkCoverRatios(cuts);
      const assets = [...new Set(cuts.flatMap((c) => c.versions.map((v) => v.asset)))];
      const missing = assets.filter((a) => !existsSync(a));
      if (missing.length) fail(`找不到成片：${missing.join("、")}（路径相对清单所在目录）`);
      const nonFiles = assets.filter((a) => !statSync(a).isFile());
      if (nonFiles.length) fail(`中转目前只支持视频文件，不支持图片目录：${nonFiles.join("、")}`);

      const files = [];
      const bySha = new Map();
      for (const path of new Set([...assets, ...covers])) {
        const size = statSync(path).size;
        if (!size) fail(`文件是空的：${path}，补好后再交付`);
        const sha256 = await hashFile(path);
        files.push({ path, sha256, size, name: basename(path) });
        bySha.set(path, { sha256, size });
      }
      if (deliveryV1) {
        for (const file of deliveryFiles(raw)) {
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
      // Preserve the old snapshot lookup for ordinary v1 deliveries.
      let target = deliveryV1 && !explicit && !multiCover && (dryRun || !uploadQueue?.background)
        ? await getDeliveryTargetGroup(cfg, groupName).catch((err) => {
          if (err.code === "group_not_found" && !uploadQueue?.background) fail(err.message);
          throw err;
        }) : undefined;
      // Background registration should stay responsive when the relay is slow.
      const probe = { ...cfg, signal: !explicit && !dryRun && uploadQueue?.background ? AbortSignal.timeout(700) : undefined };
      const details = await ping({ ...probe, details: true }).catch((err) => {
        if (explicit || multiCover || (dryRun && !err.retryable)) throw err;
        warnings.push({ code: err.code, message: `${err.message}。按所有文件都需要上传估算。` });
        return null;
      });
      const acceptsOverlimit = Array.isArray(details?.features) && details.features.includes(COPY_OVERLIMIT);
      let copyRefusal;
      if (!acceptsOverlimit && explicitOverages.length) {
        const notes = explicitOverages.map(({ cut, overages }) => `「${cut}」${overages.map(describeOverage).join("、")}`);
        copyRefusal = `不能交：${notes.join("；")}。请在制作机上改短后再交。`;
        if (!dryRun) throw Object.assign(new Error(copyRefusal), { code: "copy_too_long" });
        for (const { overages, ...violation } of explicitOverages) addRejection(violation);
      }
      if (explicit) target = await checkCutTargets(cfg, raw, details);
      else if (multiCover) {
        checkDeliveryFeatures(raw, details);
        target = await getDeliveryTargetGroup(cfg, groupName);
      }
      if (deliveryV1 && details && (explicit || multiCover || dryRun || (uploadQueue && !uploadQueue.background))) assertPublisherAccepts(details, raw.schema);
      // 旧清单和后台交付也尽量用快照判去向，预检本身不阻断已有的交付路径。
      const copyTarget = target ?? (details && (!deliveryV1 || (!explicit && !dryRun && uploadQueue?.background))
        ? await getDeliveryTargetGroup(probe, groupName).catch(() => null)
        : null);
      const targetPlatforms = target ? [...new Set(target.accounts.map(({ platform }) => platform))] : undefined;
      const copyPlatforms = copyTarget ? [...new Set(copyTarget.accounts.map(({ platform }) => platform))] : undefined;
      const problems = [];
      const copyWarnings = [];
      const previewCuts = checked.plan.map((cut) => {
        const version = cut.versions.find((v) => v.language === "zh") ?? cut.versions[0];
        const { copy: entries, deliveryPlatforms } = version.meta ?? {};
        const context = { cut: cut.title, language: version.language };
        for (const platform of deliveryPlatforms ?? copyPlatforms ?? Object.keys(entries ?? {}).filter((key) => key !== "default")) {
          const copy = effectiveCopy({ overrides: { copy: entries?.[copyPlatformOf(platform)] }, versionMeta: version.meta, cutTitle: cut.title });
          for (const { message, ...issue } of copyBlockers(platform, copy)) {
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
        if (dryRun && !acceptsOverlimit) {
          for (const platform of platforms ?? Object.keys(COPY_LIMITS)) {
            const copy = copyFor(entries, platform);
            const bad = copyViolations(platform, { ...copy, title: copy.title ?? cut.title });
            if (bad.length) addRejection({ ...context, platform, reason: bad.join("；") });
          }
        }
        return { title: cut.title, language: version.language, platforms: platforms ?? null };
      });
      for (const { platform, name, state } of copyTarget?.accounts ?? []) {
        const targets = previewCuts.some((cut) => (cut.platforms ?? copyPlatforms)?.includes(platform));
        if (state !== "needs_login" || !targets) continue;
        const reason = `${copyLabel(platform)}「${name}」需要重新登录。稿子会照常生成，发布前请先在发布机重新登录`;
        problems.push({ code: "account_needs_login", platform, account: name, blocksConfirm: true, reason, nextStep: "在发布机重新登录" });
      }
      const confirmBlocked = problems.filter(({ blocksConfirm }) => blocksConfirm).length;
      const advisory = confirmBlockMessage(confirmBlocked);
      const copyNotes = { confirmBlocked, ...(problems.length ? { problems } : {}) };
      const deliveryNotes = { ...copyNotes, ...(copyWarnings.length ? { warnings: copyWarnings } : {}) };
      const [{ result, transfer, warning: transferWarning }, historyPreview] = await Promise.all([
        estimateTransfer(probe, unique, details),
        dryRun && deliveryV1 ? previewPublishedChanges(cfg, raw.work.key, raw, checked, previewCuts) : noPublishedPreview,
      ]);
      if (transferWarning) warnings.push(transferWarning);
      if (dryRun) {
        const { freeBytes = null, minFreeBytes = MIN_FREE_BYTES } = details ?? {};
        if (freeBytes == null && details) warnings.push({ code: "disk_unknown", message: "中转未回报剩余空间，请更新中转后再检查。" });
        if (freeBytes != null && freeBytes - result.bytes < minFreeBytes) {
          const gb = (n) => `${(n / 1024 ** 3).toFixed(1)}GB`;
          warnings.push({ code: "disk_low", message: `中转空间不够：剩余 ${gb(freeBytes)}，交付后需保留 ${gb(minFreeBytes)}。先清理中转，或等已交到发布机的旧投递满 7 天自动清理。` });
        }
        return {
          dryRun: true, group: groupName, title: checked.t, ...result, transfer,
          freeBytes, minFreeBytes, rejected: targetPlatforms ? rejected.filter(({ platform }) => targetPlatforms.includes(platform)) : rejected,
          ...copyNotes, warnings: [...warnings, ...copyWarnings], ...historyPreview, ...((copyRefusal || advisory) ? { message: copyRefusal ?? advisory } : {}),
          ...(deliveryV1 ? { cuts: previewCuts } : {}),
        };
      }
      const blobOf = (o) => (o?.cover ? { cover: "blob:" + bySha.get(o.cover).sha256 } : {});
      const wire = deliveryV1 ? raw : {
        title: raw.title,
        ...(raw.source == null ? {} : { source: rel(raw.source.trim()) }),
        cuts: cuts.map((c) => ({ ...c, ...blobOf(c), versions: c.versions.map((v) => ({ ...v, ...blobOf(v), asset: "blob:" + bySha.get(v.asset).sha256 })) })),
      };
      const id = newDeliveryId();
      const createdAt = Date.now();
      const upload = { id, url: cfg.url, connectionKey: relayConnectionKey(cfg), title: checked.t, group: groupName, totalBytes: result.totalBytes, createdAt, updatedAt: createdAt, sent: 0,
        uploadBytesPerSecond: BASELINE_TRANSFER.uploadBytesPerSecond };
      const needsUpload = result.files.some(({ upload }) => upload);
      const submitted = (delivery) => ({
        id: delivery.id, state: delivery.state, group: groupName, ...result, ...deliveryNotes,
        message: `${advisory}${needsUpload ? "已上传到中转" : "已提交清单到中转"}，投递 ${delivery.id}，等发布机拉取（发布机上之后一律待确认，不会自动发）`,
        ...(warnings.length ? { warning: warnings[0] } : {}),
      });
      if (uploadQueue) {
        const job = uploadQueue.register({ ...upload, manifest: wire, files: unique });
        const sent = await uploadQueue.flush?.(cfg, job.id);
        if (sent?.delivery) return submitted(sent.delivery);
        if (sent?.failure && !sent.failure.retryable) throw Object.assign(sent.failure, { hint: `${sent.nextStep} 投递号 ${job.id}` });
        const message = uploadQueue.flush
          ? `已排队，投递 ${job.id}。下次交付会继续${needsUpload ? "上传" : "提交清单"}。`
          : `已登记，投递 ${job.id}，后台会${needsUpload ? "上传" : "提交清单"}。`;
        const warning = warnings[0] ?? (sent?.failure && { code: sent.failure.code, message: sent.failure.message });
        return { id: job.id, state: "pending", group: groupName, ...result, ...deliveryNotes, message: advisory + message, ...(warning ? { warning } : {}) };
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
        const nextStep = err.hint ?? (errorCode === "disk_low" || errorCode === "quota_exceeded" ? "清出中转空间后，再从制作机重新交付。"
          : errorCode === "relay_disabled" ? "到我的 Hifabu 申请开通传片，再从制作机重新交付。"
          : "检查中转连接后，从制作机重新交付。");
        const failed = { ...upload, updatedAt: Date.now(), errorCode, reason: err.message, nextStep };
        state.finishJob(id, failed, Date.now() - RETENTION_MS);
        onFailure(id, failed);
        throw Object.assign(err, { hint: `${nextStep} 投递号 ${id}` });
      } finally {
        uploading.delete(id);
      }
    },

    "delivery.list": async () => {
      const cfg = makerConnection();
      const active = uploadQueue ? uploadQueue.list(cfg) : [...uploading.values()].filter((row) => sameMaker(row, cfg));
      const local = active.concat(makerFailures(cfg));
      const result = await listDeliveryStatus(cfg).catch((err) => {
        if (!local.length || (!err.retryable && err.code !== "relay_disabled")) throw err;
        return { deliveries: [], warning: err.message };
      });
      const { lastPullAt = null, downloadBytesPerSecond, warning } = result;
      const deliveries = result.deliveries.map((row) => remoteDeliveryStatus(row, { lastPullAt, downloadBytesPerSecond }));
      const remoteIds = new Set(deliveries.map((row) => row.id));
      for (const row of local) if (!remoteIds.has(row.id)) deliveries.push(localStatus(row, lastPullAt));
      deliveries.sort((a, b) => b.createdAt - a.createdAt);
      return { deliveries, lastPullAt, ...(warning ? { warning } : {}) };
    },

    "delivery.show": async ({ id }) => {
      if (!/^dl_[0-9a-f]{12,32}$/.test(id)) fail("投递号不合法：请核对投递列表里的编号", "vk delivery list");
      const cfg = makerConnection();
      const active = uploadQueue ? uploadQueue.list(cfg).find((row) => row.id === id) : uploading.get(id);
      if (active && sameMaker(active, cfg)) return localStatus(active);
      try {
        const cloud = await getDeliveryStatus({ ...cfg, id });
        return remoteDeliveryStatus(cloud, cloud);
      } catch (err) {
        const failed = makerFailures(cfg).find((row) => row.id === id);
        if (failed && (err.status === 404 || err.retryable || err.code === "relay_disabled")) return localStatus(failed);
        throw err;
      }
    },
  };
}
