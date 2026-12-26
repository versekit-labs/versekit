// Adapter and channel discovery, plus the boundary where an adapter's answer becomes database truth.
//
// Adapters are separate packages (`packages/adapter-<platform>`) so they can be versioned and
// tested on their own. The core never imports one directly — it reads the registry — which is
// what keeps "core cannot depend on an adapter" true instead of aspirational.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { open, transitionPublish, emit, enqueue } from "./index.mjs";
import { validateAdapter } from "./contract.mjs";
import { AdapterError, toAdapterError } from "./errors.mjs";
import { recordSnapshot, applyPublishResult, applyPublishError, getPublishRow, publishInputFor, bilibiliLoginEvidence, publishSubmissionLedger, submissionTransaction, submissionRouteFingerprint, SubmissionReservationError, usesSubmissionLedger, INTERNATIONAL_SUBMISSION_PLATFORMS } from "./publish-flow.mjs";
import { nextCollectAt } from "./collect-plan.mjs";
import { publishTimeoutMs as configuredPublishTimeoutMs, publishMaxMs as configuredPublishMaxMs } from "./config.mjs";
import { LOGIN_TRACKED, takeCheckTrigger } from "./scheduler.mjs";
import { recordLogin } from "./egress.mjs";
import { computeLoginClock, loginRecords } from "./overview.mjs";
import { componentBinary } from "./components.mjs";
import { getAccount, migrateShipinhaoDrafts, recordInternationalExecution, pauseAccount, pauseForPlatformError, postStorageReady, recordAccountHealth } from "./store.mjs";
import { XHS_VERIFICATION_MESSAGE, XHS_VERIFICATION_TIMEOUT } from "./events.mjs";
import { platformLabel } from "./cards.mjs";
import { loadRouteSalt } from "./route-salt.mjs";

const PACKAGES = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * Loads every installed adapter. `only` restricts to some platforms (useful in tests and in
 * `hifabu doctor`). A broken adapter is reported, not fatal — one bad package must not stop the rest.
 */
export async function loadAdapters({ only = null, root = PACKAGES } = {}) {
  const dirs = existsSync(root)
    ? readdirSync(root).filter((d) => d.startsWith("adapter-") && existsSync(join(root, d, "package.json")))
    : [];
  const loaded = [];
  const errors = [];
  for (const dir of dirs) {
    const dirPath = join(root, dir);
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(join(dirPath, "package.json"), "utf8"));
    } catch (err) {
      errors.push({ dir, message: `读不到 package.json: ${err.message}` });
      continue;
    }
    const entry = pkg.exports?.["."]?.import ?? pkg.module ?? pkg.main ?? "src/index.mjs";
    try {
      const mod = await import(pathToFileURL(join(dirPath, entry)).href);
      const adapter = mod.default ?? mod.adapter;
      const info = validateAdapter(adapter, dir);
      if (only && !only.includes(info.platform)) continue;
      loaded.push(info);
    } catch (err) {
      errors.push({ dir, message: err.message });
    }
  }
  return { adapters: loaded, errors };
}

/**
 * Turns loaded adapters into runner handlers. Missing capabilities are simply not registered.
 *
 * The handlers own the state machine: an adapter never writes `publish.state`. If it did, two
 * adapters would eventually disagree about the order of "外部 id 落库" and "转 published", and the
 * difference would only show up as a publish stuck mid-flight for one platform.
 */
/**
 * 登录时长的原始记录（视频号，#275）：每次检查的结果记一条 account.check_result；登录成功（上次不是正常、
 * 或者还没有一次开着的登录）再记一条 account.login_ok。由 core 记，适配器不碰库。时间用传入的时钟，能用假时钟测。
 */
export function recordLoginCheck(account, result, { at = Date.now(), trigger = "manual", publishId = null, wasOk = true } = {}) {
  if (!account || !LOGIN_TRACKED.has(account.platform)) return;
  const base = { accountId: account.id, platform: account.platform, handle: account.handle, at };
  if (result === "ok") {
    const open_ = computeLoginClock(loginRecords(account.id), at).since != null;
    if (!wasOk || !open_) emit({ type: "account.login_ok", severity: "info", payload: { ...base, source: wasOk ? "observed" : "relogin" } });
  }
  emit({ type: "account.check_result", severity: "info", payload: { ...base, result, trigger, ...(publishId ? { publishId } : {}) } });
}

/**
 * 「账号登录成功」：出口位置要在这一刻记基线（#310、#325）。直接调 egress.recordLogin，不依赖 `hifabu serve`
 * 有没有在跑——命令行单独登录、网页登录、体检恢复为正常，三条路径走的都是这一处。
 * 探测失败 / 没有 IP 库时 recordLogin 不记基线（原基线保留）并留 egress.probe_failed 事件；出错也不让登录/检查失败。
 * 离线服务（hifabu serve --offline）不访问任何外部，调 setLoginRecording(false) 关掉；测试可用 setLoginHook 换实现。
 */
let loginHook = null;
let loginRecording = true;
export const setLoginHook = (fn) => {
  loginHook = fn ?? null;
};
export const setLoginRecording = (on) => {
  loginRecording = on !== false;
};
export async function notifyLogin(accountId, at = Date.now()) {
  if (!loginHook && !loginRecording) return;
  try {
    await (loginHook ?? recordLogin)(accountId, { at });
  } catch (err) {
    emit({ type: "egress.probe_failed", severity: "warn", payload: { code: "egress_login_probe_failed", message: `登录时记录出口位置失败：${err.message}` }, dedupeKey: `egress.login_hook:${accountId}:${Math.floor(at / 36e5)}` });
  }
}

export async function checkAccount(adapters, accountId, { now = Date.now, queued = false } = {}) {
  {
    const byPlatform = new Map(adapters.map((a) => [a.platform, a]));
    let account = open().prepare("SELECT * FROM account WHERE id=?").get(accountId);
    if (!account) throw new Error(`没有这个账号：${accountId}`);
    const adapter = byPlatform.get(account.platform);
    // 定时暂停（YouTube 配额）到点了：先放开，检查结果才是账号现在真实的状态。
    if (adapter && resumeLapsedPauses(adapter).includes(accountId)) account = open().prepare("SELECT * FROM account WHERE id=?").get(accountId);
    const at = now();
    const tracked = LOGIN_TRACKED.has(account.platform);
    const why = tracked ? takeCheckTrigger(accountId) : null;
    const wasOk = account.state === "ok";
    const mark = (patch) => recordAccountHealth(accountId, patch);

    if (!adapter?.adapter?.check) {
      mark({ last_checked_at: at });
      return { skipped: true, reason: `${account.platform} 适配器没有 check()`, passive_only: true };
    }

    try {
      const health = await adapter.adapter.check({ accountId, ...(account.platform === "bilibili" && { queued }) });
      const states = ["ok", "expiring", "expired", "banned", "manual"];
      if (!states.includes(health?.state)) {
        throw new Error(`${account.platform} 的 check() 返回了未知状态：${JSON.stringify(health?.state)}`);
      }
      if (health.pause) {
        recordCheckPause(account, { pause: health.pause, message: health.detail }, at);
      }
      const patch = { state: health.state, last_checked_at: at };
      if (health.state === "ok") patch.last_ok_at = at;
      if (Number.isInteger(health.expiresAt)) patch.expires_at = health.expiresAt;
      recordAccountHealth(accountId, patch, now());
      // 从「没登录过 / 掉线」变成正常 = 一次新的登录成功；平时每次检查正常不算。
      if (health.state === "ok" && (!wasOk || account.last_ok_at == null)) await notifyLogin(accountId, at);
      if (tracked && ["ok", "expired"].includes(health.state)) recordLoginCheck(account, health.state, { at, trigger: why.trigger, publishId: why.publishId, wasOk });

      if (health.state !== account.state && ["expiring", "expired", "banned"].includes(health.state)) {
        emit({
          type: `account.${health.state}`,
          severity: health.state === "expiring" ? "warn" : "critical",
          payload: { accountId, platform: account.platform, handle: account.handle, detail: health.detail ?? null },
          // One card per account per state per day; a probe every six hours must not become spam.
          dedupeKey: `account:${accountId}:${health.state}:${new Date(at).toISOString().slice(0, 10)}`,
        });
      }
      return { accountId, state: health.state, detail: health.detail ?? null };
    } catch (err) {
      const paused = recordCheckPause(account, err, at);
      const error = paused ? new AdapterError("platform_reject", err.message, { cause: err }) : toAdapterError(err);
      if (error.code === "auth") {
        mark({ state: "expired", last_checked_at: at });
        if (tracked) recordLoginCheck(account, "expired", { at, trigger: why.trigger, publishId: why.publishId, wasOk });
        emit({
          type: "account.expired",
          severity: "critical",
          payload: {
            accountId, platform: account.platform, handle: account.handle, detail: String(error.message).slice(0, 300),
            ...bilibiliLoginEvidence(account.platform, "check", error),
          },
          dedupeKey: `account:${accountId}:expired:${new Date(at).toISOString().slice(0, 10)}`,
        });
      } else {
        mark({ last_checked_at: at });
        if (!paused && account.platform === "bilibili") {
          emit({
            type: "account.check_result", severity: "warn",
            payload: { accountId, platform: account.platform, source: "check", result: "failed", error_code: error.code, message: error.message },
          });
        }
      }
      throw error;
    }
  }
}

function recordCheckPause(account, err, at) {
  const paused = pauseForPlatformError(account.id, account.platform, err, "check", at);
  if (!paused) return null;
  emit({
    type: "account.check_result",
    severity: "warn",
    payload: {
      accountId: account.id, platform: account.platform, handle: account.handle, result: "paused", at,
      error_code: "platform_reject", platform_error: paused.code, message: paused.reason, pausedUntil: paused.until,
    },
    dedupeKey: `account:${account.id}:check_paused:${paused.until}`,
  });
  return paused;
}

function recordPublishPause(publishId, row, err) {
  // 自有 YouTube 项目的配额记账仍由该适配器管理。
  const legacyQuota = row.platform === "youtube" && err?.pause?.code === "quotaExceeded";
  if (legacyQuota) pauseAccount(row.account_id);
  const paused = legacyQuota
    ? { code: err.pause.code, until: err.pause.until, reason: String(err.message) }
    : pauseForPlatformError(row.account_id, row.platform, err, "publish");
  if (!paused) return null;
  const { code, until, reason } = paused;
  const banned = err.pause?.banned;
  const payload = {
    error_code: err.code === "result_unconfirmed" ? err.code : "platform_reject",
    platform_error: code,
    accountId: row.account_id,
    platform: row.platform,
    handle: row.handle,
    accountPaused: true,
    pausedUntil: until,
    message: reason.slice(0, 300),
  };
  const severity = until === Number.MAX_SAFE_INTEGER ? "critical" : "warn";
  emit({ type: "publish.needs_human", severity, publishId, payload, dedupeKey: `publish:${publishId}:${code}` });
  if (banned) {
    emit({
      type: "account.banned",
      severity: "critical",
      publishId,
      payload: { accountId: row.account_id, platform: row.platform, handle: row.handle, detail: payload.message },
      dedupeKey: `account:${row.account_id}:banned:${new Date().toISOString().slice(0, 10)}`,
    });
  }
  return paused;
}

/** 兼容自有 YouTube 项目的旧配额记账。 */
function resumeLapsedPauses(adapter) {
  if (adapter.platform !== "youtube" || typeof adapter.adapter.lapsedPauses !== "function") return [];
  let ids = [];
  try {
    ids = adapter.adapter.lapsedPauses() ?? [];
  } catch {
    return []; // 记账文件读不了不该挡住发布；暂停没放开只是多等一次检查
  }
  for (const id of ids) open().prepare("UPDATE account SET is_manual = 0 WHERE id = ?").run(id);
  return ids;
}

/** 适配器说「这次发出去了，但有一件事要人知道」（YouTube 把视频锁成私享）：写进平台稿，页面和卡片都读得到。 */
function recordNotice(publishId, notice) {
  open()
    .prepare("UPDATE publish SET fallback_reason = ?, error_code = ?, error_message = ?, updated_at = ? WHERE id = ?")
    .run(notice.code, notice.code, String(notice.message).slice(0, 500), Date.now(), publishId);
}

/** 发布中的提示单独留痕，重试时也能记录新的提示。 */
function recordNotes(publishId, platform, notes, run) {
  const isCoverNote = (note) => typeof note === "string" && note.startsWith("封面没设上：");
  const coverNotes = notes.filter(isCoverNote);
  const otherNotes = notes.filter((note) => !isCoverNote(note));
  if (coverNotes.length) {
    emit({
      type: "publish.cover_not_set",
      severity: "warn",
      publishId,
      payload: { code: "cover_not_set", platform, message: coverNotes.join("；").slice(0, 500) },
      dedupeKey: `publish:${publishId}:cover_not_set`,
    });
  }
  if (!otherNotes.length) return;
  emit({
    type: "publish.needs_followup",
    severity: "warn",
    publishId,
    payload: { kind: "notes", platform, hint: otherNotes.join("；").slice(0, 500) },
    dedupeKey: run.id ? `publish:${publishId}:notes:${run.id}:${run.attempts ?? 0}` : null,
  });
}

/** 队列可以拿去调适配器的平台稿状态（白名单）。running 是租约过期后重领的情形。 */
export const RUNNABLE_PUBLISH_STATES = ["queued", "auto_running", "draft_running"];

export function buildHandlers(adapters, {
  resolveSubmissionRoute,
  log = () => {}, publishTimeoutMs = configuredPublishTimeoutMs(), publishMaxMs = configuredPublishMaxMs(),
} = {}) {
  const byPlatform = new Map(adapters.map((a) => [a.platform, a]));
  const handlers = {};
  const timeoutMs = Number.isFinite(Number(publishTimeoutMs)) && Number(publishTimeoutMs) > 0 ? Number(publishTimeoutMs) : configuredPublishTimeoutMs();
  const maxMs = Number.isFinite(Number(publishMaxMs)) && Number(publishMaxMs) > 0 ? Number(publishMaxMs) : configuredPublishMaxMs();
  const recordedPublishError = (adapter, publishId) => {
    try {
      return adapter.adapter.publishClickError?.(publishId);
    } catch (err) {
      return toAdapterError(err);
    }
  };

  // The daemon leaves this unset until auto routing is wired. Legacy never reads the salt.
  const autoRoute = resolveSubmissionRoute && (async (row) => {
    const salt = loadRouteSalt();
    try {
      const route = await resolveSubmissionRoute({ platform: row.platform, accountId: row.account_id, salt });
      submissionRouteFingerprint(route);
      return route;
    } catch (error) {
      if (error?.code === "route_conflict") throw new AdapterError("route_conflict");
      throw new AdapterError("route_unknown", "无法确认投稿线路及其指纹");
    }
  });

  // The platform lives on the publish row, not on the run: the runner stays platform-agnostic.
  const platformOf = (publishId) =>
    open()
      .prepare("SELECT a.platform FROM publish p JOIN account a ON a.id = p.account_id WHERE p.id = ?")
      .get(publishId)?.platform ?? null;

  const adapterFor = (publishId) => {
    const platform = platformOf(publishId);
    if (!platform) throw new Error(`找不到发布 ${publishId}，或它的账号没有平台`);
    const adapter = byPlatform.get(platform);
    if (!adapter) throw Object.assign(
      new Error(`没有 ${platform} 适配器：这个平台的组件没装好`),
      { hint: `packages/adapter-${platform}` }, // 给命令行看的提示，页面收不到
    );
    return adapter;
  };

  async function recoverRecordedPublish(row, stillCurrent = () => true, finishRecovery = () => {}) {
    const adapter = byPlatform.get(row.platform);
    const recover = adapter?.adapter.recoverSubmission;
    if (!usesSubmissionLedger(row.platform) && !recover) return null;
    const ledger = publishSubmissionLedger(row.platform);
    const samePublish = () => {
      const current = getPublishRow(row.id);
      return stillCurrent() && current?.state === row.state && current.updated_at === row.updated_at ? current : null;
    };
    let original = ledger.read(row.id);
    if (!original) return null;
    let ownsRead = false;
    let recovered;
    let route;
    let routeError;
    if (original.recoveryUntil > Date.now()) return { skipped: true };
    const canQuery = row.platform !== "bilibili" && recover && original.platformId && original.recoveryUntil === undefined;
    if (autoRoute && original.routeFingerprint) {
      try {
        route = await autoRoute(row);
      } catch (error) {
        routeError = error;
        log(`[publish] ${row.platform} ${row.id} 无法核对已记录的投稿线路（${error.code}）：${error.message}`);
      }
    }
    if (canQuery && (!autoRoute || (route && route.fingerprint === original.routeFingerprint))) {
      // Spend the one read before talking to the platform. An interrupted read
      // leaves a deadline, after which another worker can record an unknown result.
      original = submissionTransaction(() => samePublish()
        ? ledger.startRecovery(row.id, original, Date.now() + timeoutMs)
        : null);
      if (!original) return { skipped: true };
      ownsRead = true;
      const controller = new AbortController();
      const deadline = Promise.withResolvers();
      const timer = setTimeout(() => {
        deadline.resolve(null);
        controller.abort();
      }, timeoutMs);
      try {
        recovered = await Promise.race([
          recover({ publishId: row.id, accountId: row.account_id, signal: controller.signal, ...(route && { route }) }),
          deadline.promise,
        ]);
      } catch (err) {
        log(`[publish] ${row.platform} ${row.id} 没能回读提交结果（${toAdapterError(err).code}）`);
      } finally {
        clearTimeout(timer);
      }
    }
    const saveRecovery = () => submissionTransaction(() => {
      const current = samePublish();
      if (!current || ledger.read(row.id)?.revision !== original.revision) return { skipped: true };
      const status = recovered?.status;
      if (status === "success" || status === "draft") {
        if (current.state === "queued") {
          transitionPublish(row.id, status === "draft" ? "draft_running" : "auto_running");
        } else if (current.state === "draft_running" && status === "success") {
          transitionPublish(row.id, "draft_pending");
        } else if (current.state === "auto_running" && status === "draft") {
          transitionPublish(row.id, "draft_running");
        }
        applyPublishResult(row.id, recovered.result, undefined, {
          collect: adapter.collect !== "none" && !(["api", "web"].includes(adapter.list) && postStorageReady()),
        });
        if (recovered.result.notice?.code) recordNotice(row.id, recovered.result.notice);
        if (status === "draft" && recovered.result.note) emit({
          type: "publish.needs_human", publishId: row.id,
          payload: { kind: "draft_sent", platform: row.platform, message: recovered.result.note },
          dedupeKey: `publish:${row.id}:draft_sent`,
        });
      } else if (status === "failed") {
        const error = toAdapterError(recovered.error);
        ledger.clearPublishClick(row.id);
        recordPublishPause(row.id, row, error);
        transitionPublish(row.id, "failed", {
          reason: error.code, patch: { error_code: error.code, error_message: error.message },
        });
      } else {
        const recorded = adapter && recordedPublishError(adapter, row.id);
        applyPublishError(row.id, routeError
          ? new AdapterError("result_unconfirmed", `${routeError.message}。平台可能已收到发布请求，请核对发布结果。`)
          : recorded?.code === "result_unconfirmed" ? recorded
          : new AdapterError("result_unconfirmed", "平台可能已收到发布请求，请核对发布结果。"));
      }
      if (ownsRead && status !== "failed") ledger.endRecovery(row.id, original);
      finishRecovery();
      const updated = getPublishRow(row.id);
      return { state: updated.state, ...(updated.error_code ? { error: updated.error_code } : {}) };
    });
    try {
      return saveRecovery();
    } catch (err) {
      if (!ownsRead) throw err;
      // A failed writeback must not open a second read. Keep the spent marker
      // and let the next sweep record the unconfirmed outcome.
      submissionTransaction(() => {
        if (samePublish()) ledger.endRecovery(row.id, original);
      });
      throw err;
    }
  }

  if (adapters.some((a) => a.publish !== "none")) {
    handlers.recoverRecordedPublish = recoverRecordedPublish;
    handlers.recordedPublishError = ({ id, platform }) => {
      const adapter = byPlatform.get(platform);
      return (adapter && recordedPublishError(adapter, id)) ??
        (usesSubmissionLedger(platform) && publishSubmissionLedger(platform).hasPublishClick(id)
          ? new AdapterError("result_unconfirmed", "平台可能已收到发布请求，请核对发布结果。") : null);
    };
    handlers.publish = async (run, _budget, execution) => {
      const publishId = run.target_id;
      const row = getPublishRow(publishId);
      if (!row) throw new Error(`找不到发布：${publishId}`);

      // 红线第二道防线（#146）：白名单，不是黑名单。只有已经被人确认、在队列里（或租约过期重领时
      // 还停在 running）的平台稿才往下走；待确认、先不发、已取消以及以后新增的任何状态都不调适配器。
      // 第一道防线是「待确认的平台稿根本不排 run」；这里兜住遗留的或误排的 run。不静默：留事件。
      if (!RUNNABLE_PUBLISH_STATES.includes(row.state)) {
        const message = `平台稿 ${publishId} 现在是 ${row.state}，不在可发状态（${RUNNABLE_PUBLISH_STATES.join(" / ")}）：没有调用适配器${row.state === "pending_confirm" ? "，等人确认后才会发" : ""}`;
        emit({
          type: "publish.not_runnable",
          severity: "warn",
          publishId,
          payload: { error_code: "not_runnable", state: row.state, runId: run.id, message },
          dedupeKey: `run:${run.id}:not_runnable`,
        });
        log(`[publish] ${message}`);
        return { skipped: true, state: row.state, error_code: "not_runnable" };
      }

      // 升级时清理既有旧稿，执行边界也挡住后来由旧版本写入的草稿任务。
      if (row.platform === "shipinhao" && row.mode === "draft" && ["queued", "draft_running"].includes(row.state)) {
        migrateShipinhaoDrafts(publishId);
        const current = getPublishRow(publishId);
        return { state: current.state, error: current.error_code };
      }

      // 租约重领时，先保留上次提交的未确认结果，无论账号或文案后来发生了什么变化。
      const tracked = INTERNATIONAL_SUBMISSION_PLATFORMS.includes(row.platform);
      const usesLedger = usesSubmissionLedger(row.platform);
      const stillCurrent = () => !usesLedger || !run.id || (
        execution ? execution.stillCurrent() : (!tracked && run.lease_until == null) || Boolean(open().prepare(
          "SELECT 1 FROM run WHERE id=? AND state='running' AND attempts=? AND heartbeat_at IS ? AND lease_until IS ?",
        ).get(run.id, run.attempts ?? 0, run.heartbeat_at ?? null, run.lease_until ?? null))
      );
      const registered = byPlatform.get(row.platform);
      if (usesLedger || registered?.adapter.recoverSubmission) {
        const recovered = await recoverRecordedPublish(row, stillCurrent, execution?.finishRecorded);
        if (recovered?.skipped && stillCurrent()) throw new AdapterError("result_unconfirmed", "发布结果尚未确认，等待核对平台记录");
        if (recovered) return recovered;
      }
      const adapter = adapterFor(publishId);
      const recorded = recordedPublishError(adapter, publishId);
      if (recorded) {
        const saveRecorded = () => {
          if (!stillCurrent()) return { skipped: true };
          applyPublishError(publishId, recorded);
          return { state: getPublishRow(publishId)?.state, error: recorded.code };
        };
        return usesLedger ? submissionTransaction(saveRecorded) : saveRecorded();
      }

      // 暂停中的账号不再发（#143）：TikTok 判了 spam_risk_* / 活跃用户上限后，账号已被暂停；
      // 队列里同账号的其他平台稿不能绕过暂停继续往外发。不静默：转「待人处理」并留事件。
      if (adapter.adapter.respectsPause) resumeLapsedPauses(adapter);
      const acc = getAccount(row.account_id, { includeRemoved: true });
      const timedPause = acc?.paused_until > Date.now();
      if (timedPause || (adapter.adapter.respectsPause && acc?.is_manual)) {
        const name = acc.display_name?.trim() || platformLabel(row.platform);
        const why = timedPause ? acc.pause_reason : adapter.adapter.pausedWhy ?? "TikTok 风控或用户上限";
        const recovery = timedPause ? "" : "；确认没问题后到系统页恢复自动发布，再重新确认";
        const message = `账号 ${name} 已被暂停自动发布（${why}）：这条没有发${recovery}`;
        transitionPublish(publishId, "notify_pending", { reason: "account_paused", patch: { fallback_reason: "risk_control", error_message: message.slice(0, 500) } });
        emit({
          type: "publish.needs_human",
          severity: "warn",
          publishId,
          payload: { error_code: "account_paused", accountId: row.account_id, message },
          dedupeKey: `publish:${publishId}:account_paused`,
        });
        return { state: "notify_pending", error: "account_paused" };
      }

      // notify / manual are choices, not failures: the person asked to be told, so tell them.
      if (row.mode === "notify") {
        if (row.state === "queued") transitionPublish(publishId, "notify_pending", { reason: "notify_mode" });
        return { state: "notify_pending" };
      }

      // 只能存草稿的平台：auto 模式的平台稿也按草稿跑——到草稿箱为止，发表由人在手机上点。
      // 把 mode 写回库（而不是只改局部变量）：重试、界面和事件看到的都是 draft，不会出现库里 auto、实际按草稿跑的两种说法。
      // auto_running 之后拿到 draft_pending 会撞非法迁移，所以必须在迁移前改。
      if (adapter.adapter.draftOnly && row.mode === "auto") {
        open().prepare("UPDATE publish SET mode = 'draft' WHERE id = ?").run(publishId);
        row.mode = "draft";
      }

      // Draft requested but the platform has no draft box: say so, do not pretend to try.
      if (row.mode === "draft" && adapter.draft !== true) {
        if (row.state === "queued") transitionPublish(publishId, "draft_running");
        transitionPublish(publishId, "notify_pending", {
          reason: "no_upload_path",
          patch: { fallback_reason: "no_upload_path" },
        });
        return { state: "notify_pending", fallback: "no_upload_path" };
      }

      if (adapter.platform === "bilibili" && adapter.publish === "cli" && !componentBinary("biliup")) {
        const error = new AdapterError("component_missing");
        applyPublishError(publishId, error);
        throw error;
      }

      const running = row.mode === "draft" ? "draft_running" : "auto_running";
      if (!stillCurrent()) return { skipped: true };
      if (row.state === "queued") {
        if (usesLedger && run.id) {
          const started = submissionTransaction(() => {
            if (!stillCurrent()) return false;
            transitionPublish(publishId, running);
            if (tracked) recordInternationalExecution(open().prepare("SELECT * FROM run WHERE id=?").get(run.id), { running: true });
            return true;
          });
          if (!started) return { skipped: true };
        } else transitionPublish(publishId, running);
      }

      // ACC-pubtimeout-01：进展只续空闲时限。绝对上限仍约束整次发布。
      const controller = new AbortController();
      let step;
      let idleTimer;
      let maxTimer;
      let maxRemaining = maxMs;
      let maxStartedAt = Date.now();
      let verificationEvent;
      let publishSubmitted = false;
      const endVerification = () => {
        if (!verificationEvent) return;
        emit({ type: "publish.verification_ended", publishId, payload: { waitingEventId: verificationEvent } });
        verificationEvent = null;
      };
      let finished = false;
      const notes = new Set();
      const deadline = Promise.withResolvers();
      let evidenceTimer;
      const expire = (absolute) => {
        if (finished) return;
        finished = true;
        const seconds = Math.max(1, Math.round((absolute ? maxMs : timeoutMs) / 1000));
        const span = seconds >= 90 ? `${Math.round(seconds / 60)} 分钟` : `${seconds} 秒`;
        const where = step ? `停在「${step}」` : "还没进入具体步骤";
        const recorded = recordedPublishError(adapter, publishId);
        const reason = absolute ? `发布达到 ${span}的绝对上限` : `发布超过 ${span}没有结果`;
        const error = publishSubmitted
          ? new AdapterError("result_unconfirmed", `已点击发布、未确认结果，请到笔记管理核对：${reason}（${where}）`)
          : new AdapterError("timeout", `${reason}（${where}）：已中止并关闭浏览器，可以重试`);
        const timeout = recorded ?? error;
        // 点击后的超时先让视频号保留截图，再用持久账本兜住浏览器无响应的情况。
        if (row.platform === "shipinhao" && recorded?.code === "result_unconfirmed") {
          evidenceTimer = setTimeout(() => deadline.reject(timeout), 4000);
          controller.abort(new Error(`${reason}（${where}）`));
        } else {
          deadline.reject(timeout);
          controller.abort();
        }
      };
      const reportProgress = () => {
        if (finished || verificationEvent) return;
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => expire(false), timeoutMs);
      };
      // 保持定时器引用，确保适配器无响应时仍能把发布落到终态。
      const startMaxTimer = () => {
        maxStartedAt = Date.now();
        maxTimer = setTimeout(() => expire(true), maxRemaining);
      };
      startMaxTimer();
      reportProgress();
      let input;
      const runAdapter = Promise.resolve().then(async () => {
        const route = usesLedger && autoRoute ? await autoRoute(row) : undefined;
        controller.signal.throwIfAborted();
        if (!stillCurrent()) throw new AdapterError("timeout", "发布任务已被收回");
        // 素材路径由 core 按平台稿的语言版本解析后传入（ACC-v2-confirm-07）。
        input = publishInputFor(publishId, {
          signal: controller.signal,
          ...(route && { route }),
          ...(usesLedger ? { beforeSubmit: () => {
            if (!stillCurrent()) throw new AdapterError("timeout", "发布任务已被收回");
          } } : {}),
          ...(row.platform === "bilibili" && { queued: true }),
          onStep: (label) => {
            if (!label || finished) return;
            step = String(label).slice(0, 80);
            reportProgress();
          },
          ...(row.platform === "xiaohongshu" ? {
            onPublishSubmitted: () => { publishSubmitted = true; },
            onVerificationWait: (remainingMs) => {
              if (finished) return;
              if (remainingMs == null) {
                if (!verificationEvent) return;
                endVerification();
                startMaxTimer();
                reportProgress();
              } else if (!verificationEvent) {
                verificationEvent = emit({
                  type: "publish.verification_waiting", severity: "warn", publishId,
                  payload: { message: XHS_VERIFICATION_MESSAGE, expiresAt: Date.now() + remainingMs },
                });
                maxRemaining -= Date.now() - maxStartedAt;
                clearTimeout(maxTimer);
                clearTimeout(idleTimer);
              }
            },
          } : {}),
          onUploadProgress: reportProgress,
          onNote: (note) => {
            if (!finished && typeof note === "string" && note) notes.add(note);
          },
        }, undefined, adapter.cover ?? null);
        return adapter.adapter.publish(input);
      });
      let savingResult = false;
      try {
        const result = await Promise.race([runAdapter, deadline.promise]);
        if (!stillCurrent()) return { skipped: true };
        if (result?.dryRun) return result;
        const usesList = ["api", "web"].includes(adapter.list) && postStorageReady();
        const saveResult = () => stillCurrent()
          ? applyPublishResult(publishId, result, input, { collect: !usesList && adapter.collect !== "none" })
          : null;
        savingResult = true;
        const applied = usesLedger ? submissionTransaction(saveResult) : saveResult();
        savingResult = false;
        if (!applied) return { skipped: true };
        if (result?.notice?.code) recordNotice(publishId, result.notice);
        for (const note of input?.coverNotes ?? []) notes.add(note);
        if (Array.isArray(result?.notes)) for (const note of result.notes) notes.add(note);
        // 选了「送草稿箱」不是失败也不是降级：说清楚下一步在 TikTok 收件箱里发。
        if (result?.state === "draft_pending" && result.note) {
          emit({
            type: "publish.needs_human",
            severity: "info",
            publishId,
            payload: { kind: "draft_sent", platform: adapter.platform, message: String(result.note).slice(0, 300) },
            dedupeKey: `publish:${publishId}:draft_sent`,
          });
        }
        if (notes.size) recordNotes(publishId, adapter.platform, [...notes], run);
        return applied;
      } catch (err) {
        if (!stillCurrent()) return { skipped: true };
        const paused = recordPublishPause(publishId, row, err);
        if (paused && !["platform_reject", "result_unconfirmed"].includes(err.code)) {
          err = new AdapterError("platform_reject", err.message, { cause: err, evidence: err.evidence });
        }
        if (tracked) {
          const submission = publishSubmissionLedger(row.platform).read(publishId);
          // 已保存的编号可以交给清扫流程只读核对一次，底层查询错误不决定是否核对。
          if (submission && (savingResult || ((autoRoute || err?.code === "result_unconfirmed") &&
              submission.platformId && submission.recoveryUntil === undefined && adapter.adapter.recoverSubmission))) {
            if (err.cause?.code === "auth") {
              recordAccountHealth(row.account_id, { state: "expired" });
              emit({
                type: "account.expired", severity: "critical", publishId,
                payload: { accountId: row.account_id, platform: row.platform, handle: row.handle },
                dedupeKey: `account:${row.account_id}:expired`,
              });
            }
            throw err;
          }
        }
        // 视频号发布途中落到二维码页（auth）：同样记一次「过期」，登录时长才算得准。
        if (LOGIN_TRACKED.has(row.platform) && (toAdapterError(err).code === "auth" ||
          (row.platform === "shipinhao" && err?.loginExpired === true))) {
          const acct = open().prepare("SELECT * FROM account WHERE id = ?").get(row.account_id);
          recordLoginCheck(acct, "expired", { trigger: "publish", publishId, wasOk: acct?.state === "ok" });
        }
        const saveError = () => {
          if (!stillCurrent()) return null;
          const recordedSubmission = usesLedger && publishSubmissionLedger(row.platform).hasPublishClick(publishId);
          if (recordedSubmission && err?.code !== "result_unconfirmed" && (autoRoute || row.platform === "bilibili")) {
            err = new AdapterError("result_unconfirmed", "平台可能已收到发布请求，请核对发布结果。");
          }
          const disposition = applyPublishError(publishId, err);
          if (recordedSubmission && disposition.code === "result_unconfirmed") execution?.finishRecorded();
          return disposition;
        };
        const disposition = usesLedger ? submissionTransaction(saveError) : saveError();
        if (!disposition) return { skipped: true };
        const evidence = err?.evidence?.kind === "douyin_description"
          ? { screenshot: err.evidence.screenshot, description: err.evidence.description }
          : row.platform === "xiaohongshu" && err?.message?.startsWith(XHS_VERIFICATION_TIMEOUT) && err.evidence
            ? { screenshot: err.evidence }
            : row.platform === "shipinhao" && typeof err?.evidence === "string" ? { screenshot: err.evidence } : null;
        const reservationFailed = err instanceof SubmissionReservationError;
        if (reservationFailed) log(`[publish] ${adapter.platform} ${publishId} ${err.message}（${err.code}）`);
        if (reservationFailed || evidence || notes.size || (row.platform === "bilibili" && disposition.retryable)) {
          emit({
            type: "publish.attempt_failed",
            severity: "warn",
            publishId,
            payload: {
              error_code: disposition.code,
              message: String(err.message).slice(0, 500),
              ...(evidence ? { evidence } : {}),
              // 内部失败事件保留提示，避免发出「稿件已经发出」的提醒卡。
              ...(notes.size ? { kind: "notes", hint: [...notes].join("；").slice(0, 500) } : {}),
            },
          });
        }
        // 适配器给了平台自己的错误码（uploadLimitExceeded、视频被拒、预估配额不够……）：留一条带原码的事件，
        // 光有 error_code=platform_reject 分不清是哪一种。暂停类已在上面单独发过事件。
        if (err?.platformCode && !paused && ["platform_reject", "result_unconfirmed"].includes(err.code)) {
          emit({
            type: "publish.needs_human",
            severity: "warn",
            publishId,
            payload: { error_code: err.code, platform_error: err.platformCode, platform: row.platform, handle: row.handle, message: String(err.message).slice(0, 300) },
            dedupeKey: `publish:${publishId}:${err.platformCode}`,
          });
        }
        if (disposition.retryable) throw toAdapterError(err);
        // 超时还要把 run 标成失败：任务页靠 run.state=failed 显示这条错误并给出「重试」入口。
        // 其他终态失败（auth / asset_invalid …）已有对应状态与人话，run 正常结束即可。
        if (["timeout", "component_missing"].includes(disposition.code)) throw toAdapterError(err);
        // Terminal or already handed to a human: the run is done, the row carries the reason.
        log(`[publish] ${adapter.platform} ${publishId} 失败（${disposition.code}），不再重试`);
        return { state: getPublishRow(publishId)?.state, error: disposition.code };
      } finally {
        finished = true;
        clearTimeout(idleTimer);
        clearTimeout(maxTimer);
        clearTimeout(evidenceTimer);
        endVerification();
        // 超时后适配器可能还在收尾；它的 rejection 不能在别处冒成 unhandled。
        runAdapter.catch(() => {});
      }
    };
  }

  if (adapters.some((a) => a.collect !== "none")) {
    handlers.collect = async (run, budget) => {
      const publishId = run.target_id;
      const adapter = adapterFor(publishId);
      if (["api", "web"].includes(adapter.list) && postStorageReady()) return;
      if (adapter.collect === "none") throw new Error(`${adapter.platform} 还没有指标采集`);
      try {
        // 旧单条采集只读首屏或一次指标接口。会主动翻页的适配器在每次发请求前自行扣账。
        if (budget && !adapter.adapter.metersCollectPages && !budget.beforePage()) throw budget.deferredError();
        const result = await adapter.adapter.collect({ publishId }, budget);
        const snap = recordSnapshot({
          publishId,
          source: result.source,
          status: result.status,
          metrics: result.metrics,
          capturedAt: result.capturedAt ?? Date.now(),
        });

        // 排下一个采集点：前密后疏，30 天封顶。失败不排——这一次的 run 会先重试。
        const row = getPublishRow(publishId);
        const next = row?.published_at ? nextCollectAt(row.published_at) : null;
        if (next && next > Date.now()) {
          enqueue({ kind: "collect", targetType: "publish", targetId: publishId, lane: row.account_id, priority: 200, runAfter: next });
        }
        return snap;
      } catch (err) {
        if (err?.code === "quota" && Number.isSafeInteger(err.retryAt)) throw err;
        const row = getPublishRow(publishId);
        const paused = row && pauseForPlatformError(row.account_id, adapter.platform, err, "collect");
        const error = paused ? new AdapterError("platform_reject", err.message, { cause: err }) : toAdapterError(err);
        if (error.code === "auth" && row) {
          recordAccountHealth(row.account_id, { state: "expired" });
          emit({
            type: "account.expired", severity: "critical", publishId,
            payload: {
              accountId: row.account_id, platform: row.platform, handle: row.handle, error_code: "auth", message: error.message,
              ...bilibiliLoginEvidence(row.platform, "collect", error),
            },
            dedupeKey: `account:${row.account_id}:expired`,
          });
          throw error;
        }
        emit({
          type: "collect.degraded",
          severity: error.code === "auth" ? "critical" : "warn",
          publishId,
          payload: {
            platform: adapter.platform, code: error.code, message: String(error.message).slice(0, 300),
            ...(paused ? { error_code: error.code, platform_error: paused.code, pausedUntil: paused.until, accountId: row.account_id } : {}),
          },
          // One card per publish per hour per reason — a flaky selector must not become a stream.
          dedupeKey: `collect:${publishId}:${error.code}:${new Date().toISOString().slice(0, 13)}`,
        });
        throw error;
      }
    };
  }
  // Health checks target an account, not a publish, so this handler exists even when no adapter
  // implements check(): the run then records "probed, but this platform cannot be probed".
  handlers.check = (run) => checkAccount(adapters, run.target_id, { queued: true });

  return handlers;
}
