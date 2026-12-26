import { atomicWriteSync, readStateFileSync } from "./atomic-file.mjs";
// Turning an adapter's answer into the database's truth.
//
// The single rule this file exists to enforce: adapters do not write publish state, snapshots or
// followups. They return a result or throw a coded error, and this module decides what that means
// for the state machine. Without it, five adapters each invent their own transition order and the
// "never silently fail" guarantee becomes five different guarantees.

import { open, transitionPublish, emit, enqueue, newId, paths } from "./index.mjs";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AdapterError, ERROR_CODES, toAdapterError } from "./errors.mjs";
import { assertPublishResult, assertPublishInput } from "./contract.mjs";
import { nextCollectAt } from "./collect-plan.mjs";
import { DEFAULT_PUBLISH_TIMEOUT_MS } from "./config.mjs";
import { inTransaction, hasTikTokSubmission, recordTikTokSubmission, postStorageReady, publishCoverSelection, recordCollectedSnapshot, recordPublishedPost, resolvePublishCopy, copyRowFields } from "./store.mjs";
import { platformLabel } from "./cards.mjs";
import { isRoute } from "./network-route.mjs";
import { currentPageNetworkError } from "../../driver-browser/src/index.mjs";

// 适配器取文案的入口：标题、正文、话题由 core 按平台稿解析（ACC-v2-copy-03），适配器不 JOIN work 表。
export { resolvePublishCopy, copyRowFields };

/** 本机发布机账本。原子替换文件，并保留旧版写入的账号数据。 */
export function publishClickLedger(platform, label) {
  const file = () => join(paths().credentials, platform, "_state.json");

  function readAll() {
    try {
      const data = JSON.parse(readStateFileSync(file()));
      if (!data?.accounts || (data.publishClicks !== undefined && (!data.publishClicks || typeof data.publishClicks !== "object" || Array.isArray(data.publishClicks)))) {
        throw new Error("记账格式无效");
      }
      return { ...data, publishClicks: data.publishClicks ?? {} };
    } catch (cause) {
      if (cause.code === "ENOENT") return { version: 1, accounts: {}, publishClicks: {} };
      throw new AdapterError("asset_invalid", `${label}本机发布记账无法读取，请检查发布机上的记账文件`, { cause });
    }
  }

  function writeAll(data) {
    const path = file();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    atomicWriteSync(path, JSON.stringify(data, null, 2) + "\n", { flush: true, chmodMode: 0o600 });
  }

  function hasPublishClick(publishId) {
    return Object.hasOwn(readAll().publishClicks, publishId);
  }

  /** 在发出鼠标点击前占位。进程在点击前后任意时刻中断，都不会再次点击。 */
  function recordPublishClick(publishId, at) {
    const data = readAll();
    if (Object.hasOwn(data.publishClicks, publishId)) return false;
    Object.defineProperty(data.publishClicks, publishId, { value: at, enumerable: true });
    writeAll(data);
    return true;
  }

  function clearPublishClick(publishId) {
    const data = readAll();
    if (!Object.hasOwn(data.publishClicks, publishId)) return;
    delete data.publishClicks[publishId];
    writeAll(data);
  }

  return { hasPublishClick, recordPublishClick, clearPublishClick };
}

export const INTERNATIONAL_SUBMISSION_PLATFORMS = ["youtube", "tiktok", "tiktok-api"];

export const usesSubmissionLedger = (platform) =>
  platform === "bilibili" || INTERNATIONAL_SUBMISSION_PLATFORMS.includes(platform);

export function submissionRouteFingerprint(route) {
  if (!isRoute(route) || !["direct", "proxy"].includes(route.kind) || !/^[0-9a-f]{64}$/.test(route.fingerprint ?? "")) {
    throw new AdapterError("route_unknown", "无法确认投稿线路的指纹");
  }
  return route.fingerprint;
}

export function submissionTransaction(fn) {
  const db = open();
  const { timeout } = db.prepare("PRAGMA busy_timeout").get();
  if (timeout >= 5000) return inTransaction(fn, { immediate: true });
  db.exec("PRAGMA busy_timeout=5000");
  try {
    return inTransaction(fn, { immediate: true });
  } finally {
    db.exec(`PRAGMA busy_timeout=${timeout}`);
  }
}

export class SubmissionReservationError extends AdapterError {
  constructor(platform) {
    super(platform === "bilibili" ? "flaky_ui" : "unknown", "投稿记录无法写入，本次未提交，请检查发布机存储");
  }
}

/** Local submission reservations with an atomic claim across workers sharing this database. */
export function publishSubmissionLedger(platform) {
  const key = (id) => `publish.submission.${platform}.${id}`;
  const legacy = platform === "tiktok-api";
  const raw = (id) => open().prepare("SELECT value FROM meta WHERE key=?").get(key(id))?.value
    ?? (legacy && hasTikTokSubmission(id) ? "true" : null);
  const insert = (id, value) => Boolean(open()
    .prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING")
    .run(key(id), value).changes);
  const replace = (id, revision, value) => Boolean(open().prepare("UPDATE meta SET value=? WHERE key=? AND value=?")
    .run(JSON.stringify(value), key(id), revision).changes);
  const remove = (id) => {
    open().prepare("DELETE FROM meta WHERE key=?").run(key(id));
    if (legacy) recordTikTokSubmission(id, false);
  };
  const read = (id) => {
    const value = raw(id);
    if (value == null) return null;
    try {
      const data = value.startsWith("{") ? JSON.parse(value) : { at: Number(value) || null };
      return { ...data, revision: value };
    } catch {
      // An unreadable record still blocks resubmission.
      return { revision: value };
    }
  };
  return {
    read,
    hasPublishClick: (id) => raw(id) !== null,
    recordPublishClick: (id, at) => insert(id, String(at)),
    reserve(id, beforeSubmit, route) {
      let guardError = Symbol("no submission guard error");
      try {
        return submissionTransaction(() => {
          try {
            beforeSubmit?.();
          } catch (error) {
            guardError = error;
            throw error;
          }
          if (raw(id) !== null) return null;
          const reservation = {
            at: Date.now(),
            token: newId("submission"),
            ...(route !== undefined && { routeFingerprint: submissionRouteFingerprint(route) }),
          };
          if (!insert(id, JSON.stringify(reservation))) return null;
          if (legacy) recordTikTokSubmission(id, true);
          return reservation;
        });
      } catch (error) {
        if (error === guardError || error instanceof AdapterError) throw error;
        if (route === undefined && platform !== "bilibili") throw error;
        // SQLite can include arbitrary record contents in its error text.
        throw new SubmissionReservationError(platform);
      }
    },
    setPlatformId(id, reservation, platformId) {
      return replace(id, JSON.stringify(reservation), { ...reservation, platformId: String(platformId) });
    },
    startRecovery(id, submission, until) {
      const { revision, ...data } = submission;
      if (!replace(id, revision, { ...data, recoveryUntil: until })) return null;
      return read(id);
    },
    endRecovery(id, submission) {
      const { revision, ...data } = submission;
      replace(id, revision, { ...data, recoveryUntil: 0 });
    },
    clearPublishClick: remove,
    reject(id, reservation) {
      submissionTransaction(() => {
        if (read(id)?.token === reservation.token) remove(id);
      });
    },
  };
}

const SNAPSHOT_SOURCES = ["api", "intercept", "csv"];
const SNAPSHOT_STATUSES = ["ok", "partial", "failed"];

export function getPublishRow(publishId) {
  return open()
    .prepare(
      `SELECT p.*, a.platform, a.handle, COALESCE(NULLIF(a.display_name, ''), a.handle) AS account_name, a.state AS account_state, a.id AS account_id, w.title AS work_title
         FROM publish p
         JOIN account a ON a.id = p.account_id
         JOIN work w ON w.id = p.work_id
        WHERE p.id = ?`,
    )
    .get(publishId);
}

/**
 * 这条平台稿该发哪个文件（ACC-v2-confirm-07）。
 *
 * 平台稿挂在某支成片的某个语言版本下，素材以 `version_id` 指向的 cut_version 为准。
 * `work.asset_path` 只跟着第一支成片的第一个版本走——适配器要是读它，确认一支短片，
 * 发出去的会是长片。所以素材路径由 core 解析好再交给适配器，适配器不自己读 work 表。
 *
 * 不兜底：旧库迁移后每条平台稿都有 version_id，解析不到就是真正的数据错误，退回
 * work.asset_path 只会把「发错片」变成静默的。抛 asset_invalid，带人话。
 */
export function resolvePublishAsset(publishId) {
  const row = open()
    .prepare(
      `SELECT p.id, p.cut_id, p.version_id, p.overrides_json, v.asset_path AS asset, v.language, v.cut_id AS version_cut
         FROM publish p
         LEFT JOIN cut_version v ON v.id = p.version_id
        WHERE p.id = ?`,
    )
    .get(publishId);
  if (!row) throw new AdapterError("unknown", `没有这条发布：${publishId}`);
  if (!row.version_id) {
    throw new AdapterError("asset_invalid", `平台稿 ${publishId} 没有挂语言版本（version_id 为空），不知道该发哪个文件；没有调用平台，请在作品里重新生成这条平台稿`);
  }
  if (!row.version_cut) {
    throw new AdapterError("asset_invalid", `平台稿 ${publishId} 指向的语言版本 ${row.version_id} 不存在，不知道该发哪个文件；没有调用平台`);
  }
  if (row.cut_id && row.version_cut !== row.cut_id) {
    throw new AdapterError("asset_invalid", `平台稿 ${publishId} 的语言版本 ${row.version_id} 不属于它的成片 ${row.cut_id}，没有调用平台`);
  }
  let published;
  try { published = JSON.parse(row.overrides_json)?.relayPublishedV1; } catch { /* old overrides may not be JSON */ }
  const asset = published?.asset ?? row.asset;
  if (typeof asset !== "string" || !asset.trim()) {
    throw new AdapterError("asset_invalid", `平台稿 ${publishId} 的语言版本 ${row.version_id}（${row.language}）没有素材路径；没有调用平台`);
  }
  return { asset, versionId: row.version_id, language: published?.language ?? row.language, cutId: row.version_cut };
}

/**
 * 交给适配器 publish() 的入参。只有这里组装，handler 与任何直接调适配器的地方都走它，
 * 入参形状才不会在几处各写一份。
 */
export function publishInputFor(publishId, extra = {}, copy, coverCapability) {
  const { asset } = resolvePublishAsset(publishId);
  const { choices, problems, hasRatioCovers } = publishCoverSelection(publishId, coverCapability);
  const input = { ...extra, publishId, asset, copy: copy ?? resolvePublishCopy(publishId) };
  if (hasRatioCovers || problems.some(({ code }) => code === "cover_too_large" || code === "cover_too_small")) {
    input.covers = Object.fromEntries(choices.filter(({ path }) => path).map(({ slot, path }) => [slot, path]));
    input.coverNotes = choices.map(({ reason }) => reason).filter((reason) => reason?.startsWith("封面没设上："));
  }
  return assertPublishInput(input, `publish ${publishId}`);
}

/** 上传进度的可见数字，支持整数、小数和全角百分号。 */
export function uploadPercent(text) {
  const match = String(text ?? "").match(/(?:^|[^\d.])(\d+(?:\.\d+)?)\s*[%％]/);
  const value = Number(match?.[1]);
  return value >= 0 && value <= 100 ? value : null;
}

/** undefined 表示无法确认正在上传，null 表示正在上传但没有百分比。 */
export function uploadProgressReporter(onUploadProgress, now = Date.now) {
  let lastPercent;
  let withoutPercentSince;
  return (percent) => {
    if (!onUploadProgress) return;
    if (percent !== null) {
      withoutPercentSince = undefined;
      if (percent === undefined || percent === lastPercent) return;
      lastPercent = percent;
      onUploadProgress(percent);
      return;
    }
    const at = now();
    withoutPercentSince ??= at;
    if (at - withoutPercentSince >= 60e3) {
      withoutPercentSince = at;
      onUploadProgress(null);
    }
  };
}

/** 小红书、视频号共用的轮询。队列内由 core 控制实际时限，独立调用沿用适配器的时限。 */
export async function waitForVideoUpload(tab, expression, { timeoutMs, signal, onUploadProgress, pause = sleep }) {
  const end = signal && onUploadProgress ? Infinity : Date.now() + timeoutMs;
  const report = uploadProgressReporter(onUploadProgress);
  for (;;) {
    signal?.throwIfAborted();
    let status;
    let lastError;
    try {
      status = await tab.eval(expression);
    } catch (err) {
      lastError = err;
    }
    signal?.throwIfAborted();
    if (status?.login) return "login";
    const percent = uploadPercent(status?.text);
    const uploading = percent !== null || /上传中|正在上传|处理中|正在处理|生成中/.test(status?.text ?? "");
    if (status?.ready && !uploading) return "done";
    report(uploading ? percent : undefined);
    if (Date.now() > end) throw new Error(`等不到视频上传完成${lastError ? `（最后一次错误：${lastError.message}）` : ""}`);
    await pause(2000, undefined, { signal });
  }
}

/** One row per capture; the caller supplies what it knows and `status` says how complete it is. */
export function recordSnapshot({ publishId, source, status, metrics, capturedAt = Date.now() }) {
  if (!SNAPSHOT_SOURCES.includes(source)) throw new Error(`未知的采集来源：${source}（只能是 ${SNAPSHOT_SOURCES.join(" / ")}）`);
  if (!SNAPSHOT_STATUSES.includes(status)) throw new Error(`未知的快照状态：${status}（只能是 ${SNAPSHOT_STATUSES.join(" / ")}）`);
  if (!metrics || typeof metrics !== "object") throw new Error("快照缺少 metrics");
  if (postStorageReady()) return recordCollectedSnapshot({ publishId, source, status, metrics, capturedAt });
  const id = newId("snap");
  try {
    open()
      .prepare("INSERT INTO snapshot (id, publish_id, captured_at, source, status, metrics_json) VALUES (?,?,?,?,?,?)")
      .run(id, publishId, capturedAt, source, status, JSON.stringify(metrics));
  } catch (err) {
    if (String(err.message).includes("UNIQUE")) return { id: null, capturedAt, duplicate: true };
    throw err;
  }
  return { id, capturedAt, duplicate: false };
}

/**
 * Applies a successful adapter answer: state, external id, followups, and the first collection.
 * Called at the adapter boundary so a malformed result fails before any row is touched.
 */
export function applyPublishResult(publishId, result, input, { collect = true } = {}) {
  assertPublishResult(result, `publish ${publishId}`);
  const row = getPublishRow(publishId);
  if (!row) throw new Error(`没有这条发布：${publishId}`);

  const patch = { external_id: result.id, external_url: result.url };
  // 采集节奏从「第一次真的发出去」起算，不能从建行（可能提前几天定时）起算。
  if (!row.published_at && ["published", "published_limited"].includes(result.state)) patch.published_at = Date.now();
  if (row.state === result.state) {
    // Adapter filled in the row itself (legacy) — patch the ids, do not transition twice.
    open()
      .prepare("UPDATE publish SET external_id=?, external_url=?, updated_at=? WHERE id=?")
      .run(patch.external_id, patch.external_url, Date.now(), publishId);
    if (result.state === "published" || result.state === "published_limited") recordPublishedPost(open(), publishId);
  } else {
    transitionPublish(publishId, result.state, { patch, input });
  }

  const followups = [];
  for (const f of result.followups ?? []) {
    const exists = open().prepare("SELECT id FROM followup WHERE publish_id=? AND kind=?").get(publishId, f.kind);
    if (exists) continue;
    const id = newId("fu");
    open().prepare("INSERT INTO followup (id, publish_id, kind, state, verify_hint) VALUES (?,?,?,'open',?)").run(id, publishId, f.kind, f.hint ?? null);
    emit({
      type: "publish.needs_followup",
      severity: "warn",
      publishId,
      payload: { kind: f.kind, hint: f.hint ?? null, verify: f.verify ?? null },
      dedupeKey: `publish:${publishId}:followup:${f.kind}`,
    });
    followups.push(f.kind);
  }

  // First collection is part of publishing, not a separate decision someone can forget.
  if (collect && ["published", "published_limited"].includes(result.state)) {
    const publishedAt = getPublishRow(publishId)?.published_at ?? Date.now();
    const next = nextCollectAt(publishedAt);
    if (next) {
      enqueue({
        kind: "collect",
        targetType: "publish",
        targetId: publishId,
        lane: row.account_id,
        priority: 200,
        runAfter: next,
      });
    }
  }

  return { state: result.state, id: result.id, url: result.url, followups };
}

/** Only copy explicitly classified B 站 login evidence into event payloads. */
export function bilibiliLoginEvidence(platform, source, error) {
  if (platform !== "bilibili") return {};
  return {
    source,
    ...([-101, -400].includes(error?.platformCode) && { platform_error: error.platformCode }),
    ...(error?.httpStatus === 401 && { http_status: error.httpStatus }),
    ...(["missing_file", "missing_fields"].includes(error?.credentialIssue) && { credential_issue: error.credentialIssue }),
  };
}

const ACCOUNT_EVENT = { auth: "account.expired" };

/**
 * Applies a coded failure. Returns `{ terminal, retryable }` so the caller knows whether the queue
 * should keep trying — the adapter describes the failure, the core decides the disposition.
 */
export function applyPublishError(publishId, err) {
  const error = toAdapterError(err);
  const spec = ERROR_CODES[error.code];
  const row = getPublishRow(publishId);
  if (!row) return { terminal: true, retryable: false, code: error.code };

  if (error.code === "route_unknown" || error.code === "route_conflict") {
    if (!["queued", "auto_running", "draft_running"].includes(row.state)) {
      return { terminal: true, retryable: false, code: error.code };
    }
    // A submission reservation survives a worker crash. A late route error must not make it retryable.
    if (err?.requestSent === true || publishSubmissionLedger(row.platform).hasPublishClick(publishId)) {
      return applyPublishError(publishId, new AdapterError("result_unconfirmed", "投稿结果待确认，请到平台核对稿件"));
    }
    transitionPublish(publishId, spec.publishState, {
      reason: error.code,
      patch: { error_code: error.code, error_message: error.message.slice(0, 500) },
    });
    return { terminal: true, retryable: false, code: error.code };
  }

  open()
    .prepare("UPDATE publish SET error_code=?, error_message=?, updated_at=? WHERE id=?")
    .run(error.code, String(error.message).slice(0, 500), Date.now(), publishId);

  if (error.code === "auth" || (row.platform === "shipinhao" && error.loginExpired === true)) {
    open().prepare("UPDATE account SET state='expired' WHERE id=?").run(row.account_id);
    if (error.code === "auth" && ["queued", "auto_running", "draft_running", "draft_pending"].includes(row.state)) {
      transitionPublish(publishId, "blocked", { reason: "auth", patch: { error_code: "auth" } });
    }
    emit({
      type: ACCOUNT_EVENT.auth,
      severity: "critical",
      publishId,
      payload: {
        accountId: row.account_id, platform: row.platform, handle: row.handle,
        ...bilibiliLoginEvidence(row.platform, "publish", error),
      },
      dedupeKey: `account:${row.account_id}:expired`,
    });
    if (error.code === "auth") return { terminal: true, retryable: false, code: "auth" };
  }

  if (error.code === "platform_reject") {
    if (["queued", "auto_running", "draft_running", "draft_pending"].includes(row.state)) {
      transitionPublish(publishId, "notify_pending", { reason: "platform_reject" });
    }
    return { terminal: false, retryable: false, code: error.code };
  }

  if (error.code === "asset_invalid" || error.code === "component_missing") {
    if (["queued", "auto_running", "draft_running"].includes(row.state)) {
      transitionPublish(publishId, "failed", { reason: error.code });
      if (error.code === "component_missing") emit({
        type: "component_missing", severity: "warn", publishId,
        payload: { component: "biliup", error_code: error.code, message: error.message },
      });
    }
    return { terminal: true, retryable: false, code: error.code };
  }

  // 点了「发布」却判不出结果（ACC-publish-09）：帖子可能已发出，重试 / 转草稿都会重复发帖。
  // 落「结果待确认」终态，保留 error_code + 人话，由人去平台核对。
  if (error.code === "result_unconfirmed") {
    if (["queued", "auto_running", "draft_running", "draft_pending"].includes(row.state)) {
      transitionPublish(publishId, spec.publishState ?? "notify_pending", {
        reason: "result_unconfirmed",
        patch: { error_code: error.code, error_message: String(error.message) },
        screenshot: typeof error.evidence === "string" ? error.evidence : error.evidence?.screenshot,
      });
    }
    return { terminal: false, retryable: false, code: error.code };
  }

  // 超时必须有终点（ACC-publish-05）：停在 auto_running 的发布既不是成功也不是失败，
  // 人看不到原因，也没法重试。转 failed 并保留 error_code=timeout + 人话（停在哪一步）。
  if (error.code === "timeout") {
    if (["queued", "auto_running", "draft_running", "draft_pending"].includes(row.state)) {
      transitionPublish(publishId, "failed", { reason: "timeout" });
    }
    return { terminal: true, retryable: false, code: error.code };
  }

  return { terminal: false, retryable: spec.retryable, code: error.code };
}

/** What the fallback reason should read like when automation gave up. */
const FALLBACK_OF = {
  auth: "no_upload_path",
  quota: "risk_control",
  flaky_ui: "flaky_automation",
  unknown: "flaky_automation",
  asset_invalid: "asset_invalid",
  platform_reject: "app_only_feature",
  timeout: "flaky_automation",
  result_unconfirmed: "flaky_automation",
};

/**
 * Called when the queue gives up (MAX_ATTEMPTS). This is the guard against a publish sitting in
 * `auto_running` forever: the person is told, with the reason, and the row lands in notify_pending.
 */
export function applyTerminalFailure(publishId, err) {
  const error = toAdapterError(err);
  const row = getPublishRow(publishId);
  if (!row) return null;
  if (!["queued", "auto_running", "draft_running", "draft_pending", "failed"].includes(row.state)) return null;
  // 已经 failed 的行已经有原因和重试入口了；队列放弃只是把 run 标成失败，别再把它翻成
  // notify_pending——那会把 error_code=timeout / asset_invalid 的口径冲掉（ACC-publish-05）。
  if (row.state === "failed") return null;

  const fallback = FALLBACK_OF[error.code] ?? "flaky_automation";
  transitionPublish(publishId, "notify_pending", {
    reason: fallback,
    patch: { fallback_reason: fallback, error_code: error.code, error_message: String(error.message).slice(0, 500) },
  });
  return { state: "notify_pending", fallback };
}

/**
 * 超时的第二道保险（ACC-publish-05）：handler 里的定时器只管「适配器还在手上」的那一次；
 * 进程崩过、run 丢了、租约卡住的行没人管，就会永久停在 auto_running。
 *
 * 只处理**没有活 run** 的行：有活 run 时超时由 handler 的定时器负责，fallback 扫到同一行
 * 会跟正在返回的适配器抢状态（一个转 failed、一个转 published，白挨一次非法迁移）。
 */
function stuckPublishRows(ms, now) {
  if (!Number.isFinite(ms) || ms <= 0) return [];
  return open()
    .prepare(
      `SELECT p.id, p.state, p.updated_at, p.account_id, a.platform FROM publish p JOIN account a ON a.id = p.account_id
        WHERE p.state IN ('auto_running', 'draft_running')
          AND p.updated_at <= ?
          AND NOT EXISTS (
            SELECT 1 FROM run r
             WHERE r.kind = 'publish' AND r.target_type = 'publish' AND r.target_id = p.id
               AND r.state = 'running' AND (r.lease_until IS NULL OR r.lease_until > ?))`,
    )
    .all(now - ms, now);
}

function failStuckPublishes(rows, ms, networkErrors = new Map(), recordedPublishError) {
  const minutes = Math.max(1, Math.round(ms / 60e3));
  const failed = [];
  for (const row of rows) {
    const submission = usesSubmissionLedger(row.platform) && publishSubmissionLedger(row.platform).read(row.id);
    if (submission?.recoveryUntil > Date.now()) continue;
    const recorded = recordedPublishError?.(row);
    if (submission || recorded?.code === "result_unconfirmed") {
      applyPublishError(row.id, recorded?.code === "result_unconfirmed" ? recorded
        : new AdapterError("result_unconfirmed", "平台可能已收到发布请求，请核对发布结果。"));
      continue;
    }
    const stage = row.state === "draft_running" ? "草稿" : "自动发布";
    const networkError = networkErrors.get(row.account_id);
    const code = networkError ? "network_unreachable" : "timeout";
    const message = networkError
      ? `发布机连不上${platformLabel(row.platform)}：网络或代理断了（${networkError}）。网络恢复后再试一次`
      : `${stage}超过 ${minutes} 分钟没有推进：适配器没有返回结果，已判超时；重试前先确认账号浏览器状态`;
    transitionPublish(row.id, "failed", {
      reason: code,
      patch: { error_code: code, error_message: message },
    });
    failed.push(row.id);
  }
  return { failed };
}

export function sweepStuckPublishes({ timeoutMs = DEFAULT_PUBLISH_TIMEOUT_MS, now = Date.now() } = {}) {
  return submissionTransaction(() => failStuckPublishes(stuckPublishRows(Number(timeoutMs), now), Number(timeoutMs)));
}

/** 守护进程判超时前先查一次每个账号已打开的 Chrome。 */
export async function sweepStuckPublishesWithBrowser({ timeoutMs = DEFAULT_PUBLISH_TIMEOUT_MS, now = Date.now(), recordedPublishError, recoverRecordedPublish } = {}) {
  const ms = Number(timeoutMs);
  const queueOwns = (id) => Boolean(open().prepare(
    "SELECT 1 FROM run WHERE kind='publish' AND target_type='publish' AND target_id=? AND state IN ('queued','running')",
  ).get(id));
  const eligible = (row) => !usesSubmissionLedger(row.platform) || !queueOwns(row.id);
  const pending = [];
  for (const row of stuckPublishRows(ms, now).filter(eligible)) {
    const recovered = await recoverRecordedPublish?.(row, () => eligible(row));
    if (!recovered) pending.push(row);
  }
  if (!pending.length) return { failed: [] };
  const accounts = [...new Set(pending.filter((row) => !recordedPublishError?.(row)).map((row) => row.account_id))];
  const errors = new Map(await Promise.all(accounts.map(async (id) => [id, await currentPageNetworkError(id)])));
  // 等 CDP 的时候 run 可能恢复或发布已推进，只处理读到的同一批残留稿。
  return submissionTransaction(() => {
    const current = new Map(stuckPublishRows(ms, now).filter(eligible).map((row) => [row.id, row]));
    return failStuckPublishes(pending.filter((row) => {
      const latest = current.get(row.id);
      return latest?.state === row.state && latest.updated_at === row.updated_at;
    }), ms, errors, recordedPublishError);
  });
}
