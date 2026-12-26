// The runner: one loop that takes queued work off the `run` table and drives it to a terminal
// state. Everything that talks to a platform goes through an adapter handler, so the loop stays
// testable without a browser.
//
// Two invariants decide whether this is safe in production:
//   · a run holds a lease; if the process dies, the lease expires and the work is requeued
//     instead of being lost or done twice
//   · a lane (usually account_id) runs only one job at a time — two publishes on one account is
//     the fastest way to get rate-limited or flagged

import { enqueue, emit, open, newId, transitionPublish, WAITING_FOR_QUOTA_RESET } from "./index.mjs";
import { AdapterError, ERROR_CODES } from "./errors.mjs";
import { pausedAccountIds } from "./egress.mjs";
import { collectBudgetDay, collectUsage, getCollectBudget, matchesInternationalExecution, recordInternationalExecution, nextCollectBudgetWindow, pauseForPlatformError, postStorageReady, recordAccountHealth, recordCollectSession, reserveCollectDetail, reserveCollectPage, reserveListSession, refundCollectSession, releaseListPage } from "./store.mjs";
import { collectQuotaBlock, collectWindow, dailyCollectDetails, dailyCollectPages, dailyListSessions, isListKind, isListRejection, isScheduledList, LIST_HEAD_INTERVAL_MS, LIST_MANUAL } from "./collect-plan.mjs";
import { listCheckedToday } from "./scheduler.mjs";
import { applyPublishError, bilibiliLoginEvidence, getPublishRow, INTERNATIONAL_SUBMISSION_PLATFORMS, publishSubmissionLedger, submissionTransaction, usesSubmissionLedger } from "./publish-flow.mjs";

export const BACKOFF_MS = [60_000, 5 * 60_000, 30 * 60_000];
export const MAX_ATTEMPTS = 3;

const BUDGETED_KINDS = new Set(["list", "list_head", "check", "collect"]);
const isCollection = (kind) => isListKind(kind) || kind === "collect";
const managedList = (run) => isScheduledList(run.target_type) || run.target_type === LIST_MANUAL;
/** 限一次的平台，今天的列表会话已经用掉。 */
const listSpent = (platform, accountId, at) => dailyListSessions(platform) != null &&
  collectUsage(accountId, collectBudgetDay(platform, at)).listSessions >= dailyListSessions(platform);

export function createRunner({
  handlers = {},
  concurrency = 2,
  leaseMs = 5 * 60_000,
  uploadLeaseMs = 30 * 60_000,
  heartbeatMs = 30_000,
  maxAttempts = MAX_ATTEMPTS,
  now = Date.now,
  // 出口位置变了的账号（#310）：它们的任务留在队列里，不烧重试次数。
  heldLanes = pausedAccountIds,
  heldCollectionLanes = () => [],
  // 正在登录的账号：不领它的采集任务，领到后访问列表前还要再问一次。发布不受影响。
  loginBusyLanes = () => [],
  canClaimPublish = () => true,
  canClaimInternationalPublish = () => true,
  onRunFailed = null,
  onCollectionFinished = null,
  log = () => {},
} = {}) {
  const db = () => open();
  const active = new Map(); // runId -> {beat}
  let stopping = false;

  const leaseFor = (kind) => (kind === "publish" ? uploadLeaseMs : leaseMs);

  /** Requeue or fail runs whose owner stopped answering. */
  async function sweep() {
    const at = now();
    const stale = db().prepare("SELECT * FROM run WHERE state='running' AND lease_until < ?").all(at);
    for (const r of stale) {
      if (active.has(r.id)) continue;
      const publish = r.kind === "publish" ? getPublishRow(r.target_id) : null;
      const runnable = publish && ["queued", "auto_running", "draft_running"].includes(publish.state);
      const stillCurrent = () => Boolean(db().prepare(
        "SELECT 1 FROM run WHERE id=? AND state='running' AND attempts=? AND heartbeat_at IS ? AND lease_until=?",
      ).get(r.id, r.attempts, r.heartbeat_at, r.lease_until));
      const recoverRun = (state, attemptCount, errorMessage = null) => {
        const next = db().prepare(
          `UPDATE run SET state=?, attempts=?, lease_until=NULL, last_error=?, run_after=NULL
            WHERE id=? AND state='running' AND attempts=? AND heartbeat_at IS ? AND lease_until=? RETURNING *`,
        ).get(state, attemptCount, errorMessage, r.id, r.attempts, r.heartbeat_at, r.lease_until);
        if (!next) return false;
        if (runnable && matchesInternationalExecution(r)) recordInternationalExecution(next);
        emit({
          type: "run.interrupted", severity: "warn",
          payload: { runId: r.id, kind: r.kind, target: r.target_id, attempts: attemptCount, error_code: "interrupted", message: "租约过期（进程中断）" },
          dedupeKey: `run:${r.id}:interrupted:${attemptCount}`,
        });
        log(`[runner] 租约过期 ${r.kind} ${r.target_id} → ${state}`);
        return true;
      };
      if (runnable) {
        const recovered = await handlers.recoverRecordedPublish?.(publish, stillCurrent, () => recoverRun("done", r.attempts));
        if (recovered) continue;
      }
      submissionTransaction(() => {
        if (!stillCurrent()) return;
        const alreadyUnconfirmed = !runnable && publish?.error_code === "result_unconfirmed";
        const checkSubmission = runnable || alreadyUnconfirmed;
        const current = checkSubmission ? getPublishRow(r.target_id) : null;
        if (checkSubmission && (current?.state !== publish.state || current.updated_at !== publish.updated_at ||
            current.error_code !== publish.error_code)) return;
        const submission = current && usesSubmissionLedger(current.platform) && publishSubmissionLedger(current.platform).read(current.id);
        if (submission && alreadyUnconfirmed) {
          recoverRun("done", r.attempts);
          return;
        }
        if (submission?.recoveryUntil > Date.now()) return;
        const attemptCount = submission ? r.attempts : r.attempts + 1;
        const terminal = managedList(r) || attemptCount >= maxAttempts;
        const recorded = runnable && (submission || terminal) ? handlers.recordedPublishError?.(current) : null;
        const unconfirmed = submission || recorded?.code === "result_unconfirmed";
        const state = unconfirmed ? "done" : terminal ? "failed" : "queued";
        if (recoverRun(state, attemptCount, unconfirmed ? null : "租约过期（进程中断）") && unconfirmed) {
          applyPublishError(r.target_id, recorded?.code === "result_unconfirmed" ? recorded
            : new AdapterError("result_unconfirmed", "平台可能已收到发布请求，请核对发布结果。"));
        }
      });
    }
  }

  /**
   * 领取和会话扣账一起提交。关机后即使要收回租约，已使用的预算仍然留在账本里。
   */
  function claim() {
    const conn = db();
    const at = now();
    conn.exec("BEGIN IMMEDIATE");
    try {
      conn.prepare("UPDATE account SET paused_until=NULL, pause_reason=NULL WHERE paused_until <= ?").run(at);
      const next = conn.prepare(
        `SELECT r.id, r.kind, r.target_type, r.run_after, a.id AS account_id, a.platform,
                a.last_checked_at, a.last_collected_at, a.removed_at, a.is_manual
         FROM run r
         LEFT JOIN publish p ON p.id=r.target_id AND r.target_type='publish'
         LEFT JOIN account a ON a.id=COALESCE(r.lane, p.account_id, CASE WHEN r.target_type='account' THEN r.target_id END)
         WHERE r.state='queued'
           AND (r.run_after IS NULL OR r.run_after <= ?)
           AND (r.kind <> 'publish' OR ?)
           AND (r.kind <> 'publish' OR ? OR NOT EXISTS (SELECT 1 FROM json_each(?) WHERE value=a.platform))
           AND NOT EXISTS (SELECT 1 FROM run busy WHERE busy.state='running' AND busy.lane=COALESCE(r.lane, a.id))
           AND (r.kind NOT IN ('list','list_head') OR NOT EXISTS (
             SELECT 1 FROM run busy WHERE busy.state='running' AND busy.kind IN ('list','list_head')
           ))
           AND NOT EXISTS (SELECT 1 FROM json_each(?) WHERE value=COALESCE(r.lane, a.id))
           AND (r.kind NOT IN ('list','list_head','collect') OR NOT EXISTS (
             SELECT 1 FROM json_each(?) WHERE value=COALESCE(r.lane, a.id)
           ))
           AND a.paused_until IS NULL
           AND NOT (r.kind='publish' AND p.state IS 'queued' AND a.state IS 'expired')
           AND NOT (r.kind IN ('list','list_head','collect') AND a.state IS 'expired')
           AND NOT (r.kind IN ('list','list_head') AND a.state IS 'banned')
         ORDER BY r.priority ASC, r.created_at ASC
         LIMIT 1`,
      );
      const args = [at, Number(canClaimPublish()), Number(canClaimInternationalPublish()),
        JSON.stringify(INTERNATIONAL_SUBMISSION_PLATFORMS), JSON.stringify([...heldLanes()]), JSON.stringify([...heldCollectionLanes(), ...loginBusyLanes()])];
      let run;
      for (let candidate = next.get(...args); candidate; candidate = next.get(...args)) {
        const { id, kind, account_id: accountId, platform, target_type: targetType, run_after: runAfter } = candidate;
        let skip;
        if (managedList(candidate) && (!accountId || candidate.removed_at != null || candidate.is_manual)) skip = "账号已移除或停止自动操作";
        else if (isListKind(kind) && accountId && listSpent(platform, accountId, at)) {
          skip = collectQuotaBlock(platform, kind, collectUsage(accountId, collectBudgetDay(platform, at)));
        } else if (isScheduledList(targetType)) {
          const { start, end } = collectWindow(platform, at);
          if (runAfter < start || at >= end) skip = "已过本次采集时段";
        } else if (kind === "collect" && Object.hasOwn(handlers.listPlatforms ?? {}, platform) && postStorageReady(conn)) skip = "账号已改用作品列表采集";
        else if (kind === "check" && Object.hasOwn(handlers.listPlatforms ?? {}, platform) && listCheckedToday(candidate, at)) skip = "今天已通过采集检查登录";
        if (skip) {
          conn.prepare("UPDATE run SET state='canceled', last_error=? WHERE id=?").run(skip, id);
          continue;
        }
        if (accountId && BUDGETED_KINDS.has(kind)) {
          const day = collectBudgetDay(platform, at);
          const blocked = collectQuotaBlock(platform, kind, collectUsage(accountId, day));
          if (blocked) {
            conn.prepare("UPDATE run SET run_after=?, last_error=? WHERE id=?")
              .run(nextCollectBudgetWindow(platform, at), blocked, id);
            continue;
          }
          recordCollectSession(accountId, day);
        }
        run = conn.prepare(
          "UPDATE run SET state='running', lane=COALESCE(lane, ?), lease_until=?, heartbeat_at=? WHERE id=? RETURNING *",
        ).get(accountId, at + leaseMs, at, id);
        if (kind === "publish" && INTERNATIONAL_SUBMISSION_PLATFORMS.includes(platform)) {
          recordInternationalExecution(run, { claim: true });
        }
        break;
      }
      conn.exec("COMMIT");
      return run;
    } catch (err) {
      conn.exec("ROLLBACK");
      throw err;
    }
  }

  function collectionBudget(run) {
    if (!run.lane || !BUDGETED_KINDS.has(run.kind)) return undefined;
    const account = db().prepare("SELECT platform FROM account WHERE id=?").get(run.lane);
    if (!account) return undefined;
    const { platform } = account;
    const limit = dailyCollectPages(platform);
    const detailLimit = isListKind(run.kind) ? dailyCollectDetails(platform) : 0;
    const lists = isListKind(run.kind) ? dailyListSessions(platform) : null;
    let listOpened = false;
    let lastPage = null;
    return {
      pagesLeft: () => limit - getCollectBudget(run.lane, collectBudgetDay(platform, now())).pages,
      beforePage: () => {
        const day = collectBudgetDay(platform, now());
        const first = lists != null && !listOpened;
        const reserved = first ? reserveListSession(run.lane, day, limit, lists) : reserveCollectPage(run.lane, day, limit);
        if (reserved) lastPage = { day, first };
        if (reserved && first) listOpened = true;
        return reserved;
      },
      cancelPage: () => {
        if (!lastPage) return;
        releaseListPage(run.lane, lastPage.day, lastPage.first);
        if (lastPage.first) listOpened = false;
        lastPage = null;
      },
      loginBusy: () => loginBusyLanes().includes(run.lane),
      ...(detailLimit && {
        beforeDetail: () => reserveCollectDetail(run.lane, collectBudgetDay(platform, now()), limit, detailLimit),
      }),
      holdPages: (count) => {
        const day = collectBudgetDay(platform, now());
        const update = db().prepare("UPDATE collect_budget SET pages=pages+? WHERE account_id=? AND day=? AND pages+?<=?");
        if (!update.run(count, run.lane, day, count, limit).changes) throw new AdapterError("quota", "账号今天的采集翻页额度已用完");
        return (unused) => update.run(-unused, run.lane, day, -unused, limit);
      },
      publishDue: () => Boolean(db().prepare(
        `SELECT 1 FROM run r JOIN publish p ON p.id=r.target_id
           WHERE r.kind='publish' AND r.state='queued' AND p.state='queued' AND p.account_id=?
             AND (r.run_after IS NULL OR r.run_after<=?) LIMIT 1`,
      ).get(run.lane, now())),
      deferredError: () => Object.assign(new AdapterError("quota", "账号今天的采集翻页额度已用完，明天再运行"), {
        retryAt: nextCollectBudgetWindow(platform, now()),
      }),
    };
  }

  function beat(run, tracked, lease) {
    const beatTimer = setInterval(() => {
      try {
        const renew = () => {
          const at = now();
          const refreshed = lease
            ? db().prepare(`UPDATE run SET heartbeat_at=?, lease_until=? WHERE id=? AND state='running'
                AND attempts=? AND heartbeat_at IS ? AND lease_until IS ? RETURNING *`)
              .get(at, at + leaseFor(run.kind), run.id, run.attempts, lease.heartbeat_at, lease.lease_until)
            : db().prepare("UPDATE run SET heartbeat_at=?, lease_until=? WHERE id=? AND state='running' AND attempts=? RETURNING *")
              .get(at, at + leaseFor(run.kind), run.id, run.attempts);
          if (tracked && refreshed) recordInternationalExecution(refreshed);
          return refreshed;
        };
        const refreshed = tracked ? submissionTransaction(renew) : renew();
        if (lease && refreshed) Object.assign(lease, refreshed);
      } catch (err) {
        log(`[runner] 心跳失败 ${run.id}: ${err.message}`);
      }
    }, heartbeatMs);
    beatTimer.unref?.();
    return beatTimer;
  }

  function giveUp(run, error, message, attempts, paused = null) {
    db().prepare("UPDATE run SET state='failed', attempts=?, lease_until=NULL, last_error=? WHERE id=?").run(attempts, message.slice(0, 500), run.id);
    emit({
      type: "run.failed",
      severity: "critical",
      payload: {
        runId: run.id, kind: run.kind, target: run.target_id, attempts, error: message,
        error_code: error?.code ?? "unknown", message,
        ...(paused ? { accountId: paused.accountId, pausedUntil: paused.until, platform_error: paused.code } : {}),
        ...(error?.evidence ? { evidence: error.evidence } : {}),
      },
      dedupeKey: `run:${run.id}:failed`,
    });
    log(`[runner] ✗ ${run.kind} ${run.target_id}: ${message}`);
    // The queue is transport; the publish row still has to end somewhere a person can see.
    try {
      onRunFailed?.(run, error);
    } catch (hookError) {
      log(`[runner] onRunFailed 出错 ${run.id}: ${hookError.message}`);
    }
  }

  function finish(run, error) {
    if (!error) {
      db().prepare("UPDATE run SET state='done', lease_until=NULL, last_error=NULL WHERE id=?").run(run.id);
      log(`[runner] ✓ ${run.kind} ${run.target_id}`);
      return;
    }
    const policy = ERROR_CODES[error?.code] ?? null;
    const message = error instanceof Error ? error.message : String(error);
    if (error?.loginDeferred) {
      // 什么都还没访问：退回总会话，不计重试次数，过一会儿再领。
      const account = db().prepare("SELECT platform FROM account WHERE id=?").get(run.lane);
      if (account) refundCollectSession(run.lane, collectBudgetDay(account.platform, run.heartbeat_at));
      db().prepare("UPDATE run SET state='queued', lease_until=NULL, last_error=?, run_after=? WHERE id=?")
        .run(message.slice(0, 500), now() + BACKOFF_MS[0], run.id);
      log(`[runner] ⏸ ${run.kind} ${run.target_id} ${message}`);
      return;
    }
    const platform = managedList(run) && db().prepare("SELECT platform FROM account WHERE id=?").get(run.lane)?.platform;
    if (isListRejection(platform, error)) {
      // 平台的普通业务错误：只留错误码和事件，不重试，也不进失败队列。
      db().prepare("UPDATE run SET state='done', lease_until=NULL, last_error=? WHERE id=?").run(message.slice(0, 500), run.id);
      emit({
        type: "collect.list_rejected", severity: "warn",
        payload: { runId: run.id, accountId: run.lane, error_code: error.code, platform_error: error.platformCode, message },
        dedupeKey: `run:${run.id}:list_rejected`,
      });
      log(`[runner] ✗ ${run.kind} ${run.target_id}: ${message}`);
      return;
    }
    if (managedList(run)) {
      const attempts = run.attempts + 1;
      const retryAt = error?.retryAt ?? now() + BACKOFF_MS[0];
      const account = db().prepare("SELECT platform FROM account WHERE id=?").get(run.lane);
      const spent = account && listSpent(account.platform, run.lane, now());
      const end = account ? collectWindow(account.platform, run.run_after).end : 0;
      if (!spent && !error?.pagesCollected && (policy?.retryable !== false || error.code === "timeout")
          && attempts < 2 && (run.target_type === LIST_MANUAL || retryAt < end)) {
        db().prepare("UPDATE run SET state='queued', attempts=?, lease_until=NULL, last_error=?, run_after=? WHERE id=?")
          .run(attempts, message.slice(0, 500), retryAt, run.id);
        log(`[runner] ↻ ${run.kind} ${run.target_id} 未取到列表页，稍后再试：${message}`);
      } else {
        giveUp(run, error, message, attempts);
      }
      return;
    }

    // Quota is not the publish's fault: wait it out without spending the retry budget, otherwise
    // three rate limits in one evening would silently turn a publish into a failure.
    if (policy && policy.countsAttempt === false) {
      // A quota reset has a known deadline. Return the publish and its existing run to the queue
      // together so a restart can pick it up without an account check or a new publish request.
      if (run.kind === "publish" && Number.isSafeInteger(error.retryAt)) {
        const conn = db();
        conn.exec("BEGIN IMMEDIATE");
        try {
          transitionPublish(run.target_id, "queued", { reason: WAITING_FOR_QUOTA_RESET });
          conn.prepare("UPDATE run SET state='queued', lease_until=NULL, last_error=?, run_after=? WHERE id=?")
            .run(message.slice(0, 500), error.retryAt, run.id);
          conn.exec("COMMIT");
        } catch (err) {
          conn.exec("ROLLBACK");
          throw err;
        }
        log(`[runner] ⏸ ${run.kind} ${run.target_id} 等配额重置：${message}`);
        return;
      }
      const at = now();
      const retryAt = Number.isSafeInteger(error.retryAt) ? error.retryAt : at + (policy.delayMs ?? BACKOFF_MS[0]);
      db()
        .prepare("UPDATE run SET state='queued', lease_until=NULL, last_error=?, run_after=? WHERE id=?")
        .run(message.slice(0, 500), retryAt, run.id);
      log(`[runner] ⏸ ${run.kind} ${run.target_id} 配额限制，${Math.round((retryAt - at) / 1000)}s 后再试（不计次数）`);
      return;
    }

    const attempts = run.attempts + 1;
    // A coded non-retryable failure (auth, asset_invalid …) is terminal on the first try. Retrying
    // it would just make the person wait three backoff rounds for the same answer.
    if ((policy && !policy.retryable) || attempts >= maxAttempts) {
      giveUp(run, error, message, attempts);
      return;
    }
    const delay = BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)];
    db()
      .prepare("UPDATE run SET state='queued', attempts=?, lease_until=NULL, last_error=?, run_after=? WHERE id=?")
      .run(attempts, message.slice(0, 500), now() + delay, run.id);
    log(`[runner] ↻ ${run.kind} ${run.target_id} 第 ${attempts} 次失败，${Math.round(delay / 1000)}s 后重试`);
  }

  async function execute(run) {
    const handler = handlers[run.kind];
    if (!handler) {
      // 缺处理器是配置错误，不是瞬时故障：重试三次也一样，直接失败并告警。
      const message = `没有注册 ${run.kind} 处理器`;
      db().prepare("UPDATE run SET state='failed', attempts=?, lease_until=NULL, last_error=? WHERE id=?").run(MAX_ATTEMPTS, message, run.id);
      emit({ type: "run.failed", severity: "critical", payload: { runId: run.id, kind: run.kind, target: run.target_id, error: message }, dedupeKey: `run:${run.id}:failed` });
      log(`[runner] ✗ ${run.kind}: ${message}`);
      return;
    }
    const platform = run.kind === "publish" ? getPublishRow(run.target_id)?.platform : null;
    const tracked = INTERNATIONAL_SUBMISSION_PLATFORMS.includes(platform);
    const lease = usesSubmissionLedger(platform) ? { ...run } : null;
    const owned = () => Boolean(db().prepare(`SELECT 1 FROM run WHERE id=? AND state='running'
      AND attempts=? AND heartbeat_at IS ? AND lease_until IS ?`).get(run.id, run.attempts, lease.heartbeat_at, lease.lease_until));
    const finishRecorded = () => {
      if (!owned()) return;
      finish(run, null);
      if (tracked) recordInternationalExecution(db().prepare("SELECT * FROM run WHERE id=?").get(run.id));
    };
    const finishOwned = (error) => {
      if (!lease) return finish(run, error);
      // Quota deferral already owns a transaction and does not change the execution's attempt count.
      if (ERROR_CODES[error?.code]?.countsAttempt === false && Number.isSafeInteger(error.retryAt) &&
          !publishSubmissionLedger(platform).hasPublishClick(run.target_id)) {
        if (owned()) finish(run, error);
        return;
      }
      submissionTransaction(() => {
        if (!owned()) return;
        const publish = error && getPublishRow(run.target_id);
        if (publish && publishSubmissionLedger(platform).hasPublishClick(publish.id)) {
          if (publish.error_code === "result_unconfirmed") return finishRecorded();
          if (["queued", "auto_running", "draft_running"].includes(publish.state)) {
            // The submit may already have succeeded. Give the sweeper the run
            // even when there are no publish attempts left.
            const message = "发布结果尚未确认，等待核对平台记录";
            db().prepare("UPDATE run SET lease_until=0, last_error=? WHERE id=?").run(message, run.id);
            emit({
              type: "publish.attempt_failed", severity: "warn", publishId: publish.id,
              payload: { runId: run.id, error_code: "result_unconfirmed", message },
              dedupeKey: `run:${run.id}:recovery_pending`,
            });
            return;
          }
        }
        finish(run, error);
        if (tracked) recordInternationalExecution(db().prepare("SELECT * FROM run WHERE id=?").get(run.id));
      });
    };
    active.set(run.id, { beat: beat(run, tracked, lease), collecting: isCollection(run.kind) });
    try {
      await handler(run, collectionBudget(run), lease ? { stillCurrent: owned, finishRecorded } : undefined);
      finishOwned(null);
    } catch (err) {
      if (run.lane && isListKind(run.kind)) {
        const account = db().prepare("SELECT platform, handle FROM account WHERE id=?").get(run.lane);
        const paused = account && pauseForPlatformError(run.lane, account.platform, err, run.kind, now());
        if (paused) {
          giveUp(run, new AdapterError("platform_reject", paused.reason, { cause: err, evidence: err.evidence }), paused.reason, run.attempts + 1, paused);
          return;
        }
        if (account && err?.code === "auth") {
          recordAccountHealth(run.lane, { state: "expired", last_checked_at: now() });
          emit({
            type: "account.expired", severity: "critical",
            payload: {
              accountId: run.lane, ...account, error_code: "auth", message: err.message,
              ...bilibiliLoginEvidence(account.platform, "collect", err),
            },
            dedupeKey: `account:${run.lane}:expired`,
          });
        }
      }
      finishOwned(err);
    } finally {
      clearInterval(active.get(run.id)?.beat);
      active.delete(run.id);
      if (isCollection(run.kind)) onCollectionFinished?.();
    }
  }

  /** One pass: recover interrupted work, then fill free slots. Returns how many started. */
  async function tick() {
    if (stopping) return 0;
    await sweep();
    const started = [];
    while (active.size < concurrency) {
      const run = claim();
      if (!run) break;
      started.push(execute(run));
      if (!handlers[run.kind]) break; // unknown kind: fail fast instead of spinning
    }
    await Promise.all(started);
    return started.length;
  }

  async function loop({ every = 1000 } = {}) {
    for (;;) {
      if (stopping) break;
      try {
        await tick();
      } catch (err) {
        log(`[runner] tick 出错：${err.message}`);
      }
      await new Promise((r) => setTimeout(r, every));
    }
  }

  return {
    tick,
    loop,
    sweep,
    claim,
    get activeCount() {
      return active.size;
    },
    get collecting() {
      return [...active.values()].some(({ collecting }) => collecting);
    },
    stop() {
      stopping = true;
    },
    state() {
      const d = db();
      return {
        queued: d.prepare("SELECT COUNT(*) n FROM run WHERE state='queued'").get().n,
        running: d.prepare("SELECT COUNT(*) n FROM run WHERE state='running'").get().n,
        failed: d.prepare("SELECT COUNT(*) n FROM run WHERE state='failed'").get().n,
        active: active.size,
      };
    },
  };
}

/** Convenience: queue a publish for one row, with the account as its lane. */
export function queuePublish(publish, { priority = 100, runAfter = null } = {}) {
  return enqueue({
    kind: "publish",
    targetType: "publish",
    targetId: publish.id ?? publish,
    lane: publish.account_id ?? publish.accountId ?? null,
    priority,
    runAfter,
  });
}

export function queueCollect(publishId, accountId, { priority = 200, runAfter = null } = {}) {
  return enqueue({ kind: "collect", targetType: "publish", targetId: publishId, lane: accountId, priority, runAfter });
}

/** Reuse a pending head job, but keep future checkpoints eligible at their original hour. */
export function queueListNow(account, at = Date.now()) {
  const conn = open();
  conn.exec("BEGIN IMMEDIATE");
  try {
    const head = conn.prepare(
      `SELECT id FROM run WHERE lane=? AND kind='list_head' AND state='running'`,
    ).get(account.id);
    const latest = conn.prepare(
      `SELECT MAX(heartbeat_at) AS at FROM run WHERE lane=? AND kind='list_head' AND target_type=?`,
    ).get(account.id, LIST_MANUAL).at;
    const collectedAt = Math.max(account.last_collected_at ?? 0, latest ?? 0);
    const limited = dailyListSessions(account.platform) != null;
    const running = limited && conn.prepare("SELECT id FROM run WHERE lane=? AND kind='list' AND state='running'").get(account.id);
    const blocked = limited && collectQuotaBlock(account.platform, "list_head",
      collectUsage(account.id, collectBudgetDay(account.platform, at)));
    let result;
    if (running) result = { runId: running.id };
    else if (blocked && !head) result = { message: blocked };
    else if (head) result = { runId: head.id };
    else if (collectedAt && at - collectedAt < LIST_HEAD_INTERVAL_MS) {
      result = account.last_collected_at == null
        ? { message: "30 分钟内已尝试采集，暂时没有新数据" }
        : { collectedAt: account.last_collected_at, message: `30 分钟内刚取过，${new Date(account.last_collected_at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}的数据` };
    } else {
      const pending = conn.prepare(
        `SELECT id, target_type, run_after FROM run WHERE lane=? AND kind='list_head' AND state='queued'
           ORDER BY target_type=? DESC, run_after LIMIT 1`,
      ).get(account.id, LIST_MANUAL);
      const targetId = `list_manual:${account.id}:${at}`;
      const { start, end } = collectWindow(account.platform, at);
      if (pending && (pending.target_type === LIST_MANUAL || pending.run_after > at || pending.run_after < start || at >= end)) {
        conn.prepare("UPDATE run SET target_id=?, target_type=?, run_after=?, priority=180 WHERE id=?")
          .run(targetId, LIST_MANUAL, at, pending.id);
      }
      result = { runId: pending?.id ?? enqueue({ kind: "list_head", targetType: LIST_MANUAL, targetId, lane: account.id, priority: 180, runAfter: at }) };
    }
    conn.exec("COMMIT");
    return result;
  } catch (err) {
    conn.exec("ROLLBACK");
    throw err;
  }
}

export { newId };
