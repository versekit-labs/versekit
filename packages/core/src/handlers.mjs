// Command handlers: what each entry in `commands.mjs` actually does.
//
// These are pure functions of (args, state) on purpose — the daemon, the card channel and any
// future MCP bridge all call the same function, so "works in the CLI" and "works from a card"
// cannot diverge. Adapter work is queued, never awaited here: an HTTP request that waits 20
// minutes for an upload is a timeout, not a feature.

import { INTERNATIONAL_SUBMISSION_PLATFORMS, publishSubmissionLedger } from "./publish-flow.mjs";
import { buildFeedback, feedbackOptions } from "./stats-feedback.mjs";
import { createSampleHandlers } from "./samples.mjs";
import { chmodSync, existsSync, statSync } from "node:fs";
import { resolve as resolvePath, join as joinPath } from "node:path";
import { basename, extname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { open, transitionPublish, enqueue, emit, paths, DEFAULT_LANGUAGE, PUBLISH_TRANSITIONS, TIKTOK_APP_RECONFIRM } from "./index.mjs";
import { isLoopback } from "../../cloud/src/transport.mjs";
import { offlineError } from "./daemon.mjs";
import { inactiveInboxStatus } from "./publisher-inbox.mjs";
import { ping, pullOnce } from "../../relay/src/index.mjs";
import { listDeliveries, relayConnectionKey } from "../../relay/src/client.mjs";
import { publisherDeclined } from "../../relay/src/status.mjs";
import { ACCEPTED_DELIVERY_SCHEMAS, DELIVERY_FEATURES, assertCutPlatforms, deliveryFileKey, isVersionedDelivery, looksLikeLocalPath, usesCutCovers, usesCutTargets, usesPublishTimes } from "../../relay/src/delivery-v1.mjs";
import { queueCollect, queueListNow, MAX_ATTEMPTS } from "./runner.mjs";
import { assetSetOf, ASSET_KIND_LABEL, MAX_IMAGE_NOTE } from "./asset-kind.mjs";
import * as store from "./store.mjs";
import { assertPlanSlot, planRules, takenTimes, nearestAvailable, placeRequestedTime, describeRules, dayUsage } from "./schedule-rules.mjs";
import { createDeliveryHandlers, deliveryWorkPlan, reloginDeliveryNote } from "./maker-handlers.mjs";
import { checkCoverRatios, selectCovers } from "./cover-selection.mjs";
import { asObject, checkWorkPlan, confirmBlockMessage, copyFallbackWarning, copyFieldLabel, copyFor, copyLabel, copyViolations } from "./plan-rules.mjs";
import * as planModel from "./plan.mjs";
import { collectWindow, collectQuotaBlock, dailyCollectPages, dailyListSessions, DAILY_COLLECT_SESSIONS, DAILY_MS, isListRejection, isScheduledList, LIST_DAILY, LIST_DEEP, LIST_WINDOW_MS, nextCollectAt } from "./collect-plan.mjs";
import { AdapterError } from "./errors.mjs";
import { timeSourceOf, timeUnset } from "./time-source.mjs";
import { setupStatus } from "./setup.mjs";
import { readConfig, updateConfig } from "./config.mjs";
import { listSchedule, moveSchedule, cancelSchedule } from "./schedule.mjs";
import { describeReschedule, reschedulePublishes, resolveChosenTime } from "./reschedule.mjs";
import * as overview from "./overview.mjs";
import { RANK_WINDOW_DAYS, postRatios, postValues, rankPosts } from "./baseline.mjs";
import { checkAccount, loadAdapters, notifyLogin } from "./adapters.mjs";
import * as updates from "./update.mjs";
import * as egress from "./egress.mjs";
import { installComponent, listComponents, removeComponent } from "./components.mjs";
import { LOGIN_TRACKED, loginCheckTime, normaliseClock, queueLoginChecks, rearmLoginChecker, DEFAULT_LOGIN_CHECK_TIME } from "./scheduler.mjs";

/** 设备名：config.json 的 device.name；没起名叫「发布机」。主机名（xxx.local）不是给人看的。 */
const deviceName = () => {
  const n = readConfig().device?.name;
  return typeof n === "string" && n.trim() ? n.trim() : "发布机";
};

/** 报错的文字是给页面看的人话；命令提示放 hint，只给命令行（页面收到的错误体不带 hint）。 */
const fail = (message, hint) => {
  throw Object.assign(new Error(message), hint ? { hint } : {});
};

export function isLocalRelay(url) {
  const parsed = URL.parse(url ?? "");
  return Boolean(parsed && (parsed.protocol === "http:" || parsed.protocol === "https:") && isLoopback(parsed));
}

const requireGroup = (ref) => store.findGroup(ref) ?? fail(`没有这个账号组：${ref}（在系统页的账号组里看有哪些）`, "vk group list");

const titleOf = (asset) => basename(asset, extname(asset)) || "未命名";

/** `--to tiktok,bilibili` arrives as an array; tolerate a comma string from a card button. */
const platformList = (to) => {
  const list = Array.isArray(to) ? to : String(to ?? "").split(",");
  const clean = [...new Set(list.map((p) => String(p).trim()).filter(Boolean))];
  if (!clean.length) fail("至少要选一个要发到的平台，如 tiktok、bilibili", "--to tiktok,bilibili");
  return clean;
};

/** 侧栏要的出口位置一行：位置用哪条线路写哪条（两条一样只写一条），暂停几个账号。 */
const egressSummary = (groupId) => {
  const v = egress.view({ groupId });
  const shown = v.lines.filter((l) => !l.error);
  const first = shown[0] ?? null;
  return {
    probedAt: v.probedAt,
    place: first ? first.place : null,
    ip: first?.ip ?? null,
    lines: v.lines.map((l) => ({ key: l.key, label: l.label, place: l.place, ip: l.ip, datacenter: l.datacenter ?? null, error: l.error ?? null })),
    split: v.split,
    pausedCount: v.pausedCount,
    waitingCount: v.waitingCount,
    note: v.notes[0] ?? null,
  };
};

/** 守护进程每 30 秒写一次心跳；超过这个时间没动静就当发布机不在线。 */
const HEARTBEAT_STALE_MS = 90e3;

const RETRYABLE_STATES = new Set(["failed", "blocked", "expired", "notify_pending", "draft_pending"]);

function publishLink(url) {
  if (url == null || !url.trim()) return null;
  const value = url.trim();
  const parsed = URL.parse(value);
  if (!/^https?:\/\//i.test(value) || !parsed || parsed.username || parsed.password) {
    throw Object.assign(new Error("请填写以 https:// 或 http:// 开头的作品链接"), { code: "invalid_publish_url" });
  }
  return parsed.href;
}

const platformLabel = (platform) =>
  overview.MATRIX_COLUMNS.find((column) => column.platform === platform || column.aliases.includes(platform))?.label ?? overview.loginPlatformLabel(platform);

/**
 * 素材类型 × 平台能力的创建前校验（ACC-publish-04、ACC-publish-06）。
 *
 * 放在写 work / publish 之前：图片素材发小红书时，用户拿到的是一句能照做的话，而不是一条
 * 8 分钟后仍然 auto_running 的发布。只拦适配器**明确声明过**的能力（capabilities.assetTypes）；
 * 没声明的旧适配器照旧交给它自己判断，不在这里猜。
 *
 * 多图的模型口径：一个作品只有一个 asset 字段，**目录就是图集**（目录里按文件名自然排序的
 * 1–18 张图片）。所以「同一个作品里图片与视频混选」在数据层面就是目录里混装了两种文件——
 * 在创建 publish 之前拦下，不把混装目录交给适配器去发现。
 */
function assertAssetSupported(asset, platforms, byPlatform) {
  const set = assetSetOf(asset);
  if (!set.files.length) {
    fail(`素材目录是空的：${asset}（图集是一个目录里放 1–${MAX_IMAGE_NOTE} 张图片，按文件名顺序上传）`);
  }
  if (set.mixed) {
    fail(
      `同一个作品不能把图片和视频混在一起：「${basename(asset)}」里同时有图片和视频（共 ${set.files.length} 个文件）。` +
        `图文发一组图片，视频发一个文件——请拆成两个作品再发（这条没有创建）`,
    );
  }
  if (set.kind === "video" && set.files.length > 1) {
    fail(`视频作品只能放一个视频文件：「${basename(asset)}」里有 ${set.files.length} 个文件（这条没有创建）`);
  }
  if (set.kind === "image" && set.files.length > MAX_IMAGE_NOTE) {
    fail(`图集最多 ${MAX_IMAGE_NOTE} 张图片，现在是 ${set.files.length} 张：删掉多余的再发（这条没有创建）`);
  }
  const kind = set.kind;
  if (!kind) return; // 判不出来（未知扩展名）：交给适配器在 dry-run / 上传时给判断
  const refused = platforms
    .map((platform) => ({ platform, types: byPlatform.get(platform)?.assetTypes }))
    .filter(({ types }) => Array.isArray(types) && !types.includes(kind));
  if (!refused.length) return;

  const label = ASSET_KIND_LABEL[kind];
  const alternative = ASSET_KIND_LABEL[kind === "image" ? "video" : "image"];
  const detail = refused
    .map(({ platform, types }) => `${platformLabel(platform)}目前只能发${types.map((t) => ASSET_KIND_LABEL[t]).join("、")}`)
    .join("；");
  const excluded = refused.map(({ platform }) => platform).join("、");
  fail(`${detail}，选的是${label}素材「${basename(asset)}」：换成${alternative}，或把 ${excluded} 从要发的平台里去掉（这条没有创建）`);
}

/**
 * 「今天还能发几条」：生效的 daily_cap（plan-rules，平台覆盖 > 默认）减去这个账号今天已发和已排的条数。
 * 口径与确认时的规则检查是同一份（takenTimes + 本机时区的自然日），不是写死的数字。
 */
export function quotaToday(account, now = Date.now()) {
  const { dailyCap } = planRules(account.platform);
  const d = new Date(now);
  const from = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const to = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
  const used = takenTimes(account.id, "").filter((t) => t >= from && t < to).length;
  return { cap: dailyCap, used, left: Math.max(0, dailyCap - used) };
}

/**
 * 日历读数补齐（ACC-cal-edit-01、02，ACC-v3-cal-08）：范围内出现的作品，它在范围外（或被条数上限截掉）的
 * 可改期稿也一并返回，页面才能把整张卡一次改完。splitByCut：同一账号上有两支以上没发的成片，这个作品按成片分卡；
 * 按全部没发的稿判断，和当前看哪一周无关。
 */
function calendarRows(rows, groupId, keep) {
  if (!rows.length) return [];
  const unsent = open().prepare(
    `SELECT p.id, p.work_id, p.cut_id, p.account_id, COALESCE(p.published_at, p.scheduled_at) AS at
       FROM publish p JOIN account a ON a.id = p.account_id
      WHERE p.work_id IN (SELECT value FROM json_each(?))
        AND p.state IN ('pending_confirm', 'queued')
        AND COALESCE(p.published_at, p.scheduled_at) IS NOT NULL
        AND COALESCE(p.fallback_reason, '') != 'self_publish' AND p.approved_now = 0
        AND (? IS NULL OR a.group_id = ?)`,
  ).all(JSON.stringify([...new Set(rows.map((r) => r.workId))]), groupId, groupId);

  const cutOfAccount = new Map();
  const split = new Set();
  for (const u of unsent) {
    const key = `${u.work_id}|${u.account_id}`;
    if (cutOfAccount.has(key) && cutOfAccount.get(key) !== u.cut_id) split.add(u.work_id);
    cutOfAccount.set(key, u.cut_id);
  }

  const have = new Set(rows.map((r) => r.id));
  const missing = unsent.filter((u) => !have.has(u.id));
  const wanted = new Set(missing.map((u) => u.id));
  // 按时刻逐个取，行的样子和范围内的一条完全一致，也不受整段读取的条数上限影响。
  const extra = [...new Set(missing.map((u) => u.at))]
    .flatMap((at) => store.listCalendarPublishes({ from: at, to: at, groupId }))
    .filter((r) => wanted.has(r.id) && keep(r));
  const all = [...rows, ...extra];
  // 页面按账号判断要不要分卡（ACC-cal-edit-01、02），平台名和昵称都不算数。
  const accountOf = new Map(open().prepare("SELECT id, account_id FROM publish WHERE id IN (SELECT value FROM json_each(?))")
    .all(JSON.stringify(all.map((r) => r.id))).map((r) => [r.id, r.account_id]));
  return describeReschedule(all)
    .filter((r) => have.has(r.id) || r.reschedulable)
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))
    .map((r) => ({ ...r, accountId: accountOf.get(r.id), splitByCut: split.has(r.workId) }));
}

/** 「正常」只在最近 24 小时内真实检查过才成立；更久没查就是「待确认」（ACC-account-09）。 */
export const CHECK_STALE_AFTER_MS = 24 * 3600e3;

/**
 * 给账号视图补「上次检查时间」和对人展示的状态。
 * 只改 ok：expired/banned/expiring 本来就是明确的坏消息，不能被「待确认」盖住。
 */
export function withCheckStatus(account, now = Date.now()) {
  const lastCheckedAt = account.last_checked_at ?? null;
  const stale = account.state === "ok" && (lastCheckedAt == null || now - lastCheckedAt > CHECK_STALE_AFTER_MS);
  return {
    ...account,
    lastCheckedAt,
    checkStaleAfterMs: CHECK_STALE_AFTER_MS,
    displayState: stale ? "unconfirmed" : account.state,
    displayStateLabel: stale ? "待确认" : null,
    ...(stale ? { checkHint: "超过 24 小时没有检查登录" } : {}),
  };
}

/** Web 平台列表和 CLI 入口都用适配器声明。 */
export function qrLoginCapability(adapter) {
  return typeof adapter?.loginQr === "function" && typeof adapter.qrLoginStatus === "function"
    ? adapter.capabilities?.qrLogin ?? null : null;
}

export function loginHint(platform, accountId, qrLogin) {
  if (qrLogin) {
    const sms = qrLogin.sms ? "，也可用 --phone <手机号> 短信登录" : "";
    return `下一步：vk account login ${accountId} --qr（${qrLogin.scanWith}，也可在系统页账号那一行扫；需要在发布机上登录时用 --open${sms}）`;
  }
  if (platform === "tiktok-api") {
    return `下一步：vk account connect ${accountId}（在电脑前点开授权链接，用 TikTok 登录并同意）`;
  }
  if (platform === "youtube") {
    return `下一步：vk account connect ${accountId}（在电脑前点开授权链接，用你的 Google 账号登录并同意）`;
  }
  return `下一步：vk account reauth ${accountId}（在电脑前完成扫码）`;
}

async function collectAccountList(run, budget, adapters, { now = Date.now, random = Math.random, wait = sleep, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const account = store.getAccount(run.lane);
  const adapter = account && adapters.get(account.platform);
  if (!adapter?.adapter?.list || !budget) throw new AdapterError("component_missing", "这个账号没有作品列表采集能力");
  const loginDeferred = () => Object.assign(new AdapterError("quota", "账号正在登录，采集让出，稍后再试"), { loginDeferred: true });
  if (budget.loginBusy?.()) throw loginDeferred();
  if (budget.publishDue()) return { stopReason: "yield" };

  const capturedAt = now();
  const windowEnd = isScheduledList(run.target_type) ? collectWindow(account.platform, capturedAt).end : Infinity;
  const deadline = Math.min(capturedAt + LIST_WINDOW_MS, windowEnd);
  // 限一次的平台不分轻重：手动进来的这一次也按完整列表翻，免得一页就用掉当天的机会。
  const head = run.kind === "list_head" && dailyListSessions(account.platform) == null;
  const web = adapter.list === "web";
  const since = capturedAt - (run.target_type === LIST_DAILY ? 7 : 90) * DAILY_MS;
  const pageBudget = Math.min(budget.pagesLeft(), head ? 1 : web && run.target_type === LIST_DAILY ? 3 : Infinity);
  const maxPosts = account.platform === "xiaohongshu" ? 100 : 300;
  const controller = new AbortController();
  const { signal } = controller;
  const saved = new Set();
  let stopReason = null;
  let pagesCollected = 0;
  let pageAttempts = 0;
  let metered = false;
  let loginYield = false;
  // 限一次的平台整轮结束才记采集时间：后面的页被平台拒绝时，这一轮不算成功。
  const markAtEnd = dailyListSessions(account.platform) != null;
  const markCollected = () => { if (markAtEnd && pagesCollected > 0) store.markListCollected(account.id, capturedAt); };

  // Older list adapters return one aggregate. Hold their maximum before the first request;
  // a callback-aware adapter replaces that hold with actual per-request charges.
  const release = budget.holdPages(pageBudget);
  const shouldYield = () => {
    if (signal.aborted || now() >= deadline) stopReason = "deadline";
    else if (budget.publishDue()) stopReason = "yield";
    else if (budget.loginBusy?.()) {
      loginYield = true;
      stopReason = "yield";
    } else if (saved.size >= maxPosts) stopReason = "budget";
    return stopReason != null;
  };
  const beforePage = async () => {
    if (!metered) {
      release(pageBudget);
      metered = true;
    }
    if (shouldYield()) return false;
    if (pageAttempts >= pageBudget) {
      stopReason = "budget";
      return false;
    }
    if (pageAttempts) {
      const delay = web ? 4000 + Math.floor(random() * 5001) : 1000 + Math.floor(random() * 1001);
      await wait(delay, undefined, { signal });
    }
    if (shouldYield()) return false;
    if (!budget.beforePage()) {
      stopReason = "budget";
      return false;
    }
    pageAttempts++;
    return true;
  };
  // 记账之后、请求发出之前的最后一次核对；没发出的这一页退账。
  const beforeNavigate = () => {
    if (!budget.loginBusy?.()) return true;
    loginYield = true;
    stopReason = "yield";
    budget.cancelPage();
    pageAttempts--;
    return false;
  };
  const beforeFollowers = async () => {
    const day = store.collectBudgetDay(account.platform, capturedAt);
    if (pageAttempts >= pageBudget || store.followerRequestDay(account.id) === day || !(await beforePage())) return false;
    store.recordFollowerRequest(account.id, day);
    return true;
  };
  function save(posts, meta) {
    const fresh = [];
    for (const post of posts) {
      if (saved.has(post.externalId)) continue;
      if (saved.size >= maxPosts) {
        stopReason ??= "budget";
        break;
      }
      fresh.push(post);
      saved.add(post.externalId);
    }
    return store.recordListPage(account.id, fresh, { capturedAt, ...meta, stopReason: stopReason ?? meta?.stopReason, markCollected: !markAtEnd });
  }
  const onPage = (posts, meta) => {
    if (signal.aborted) return;
    pagesCollected++;
    save(posts, { followersTotal: meta?.followersTotal });
  };
  const detail = budget.beforeDetail && {
    candidates: () => store.collectDetailCandidates(account.id, now()).filter((id) => saved.has(id)),
    beforeRequest: async () => {
      if (signal.aborted || now() >= deadline || budget.publishDue() || budget.loginBusy?.()) return false;
      await wait(4000 + Math.floor(random() * 5001), undefined, { signal });
      if (signal.aborted || now() >= deadline || budget.publishDue() || budget.loginBusy?.()) return false;
      return budget.beforeDetail();
    },
    onResult: (externalId, data) => {
      if (!signal.aborted) store.recordListPostDetail(account.id, externalId, { ...data, capturedAt: now() });
    },
    onMissingEntry: (externalId) => {
      emit({
        type: "collect.detail_entry_missing", severity: "warn",
        payload: {
          accountId: account.id, externalId, error_code: "detail_entry_missing",
          message: "小红书作品列表未找到可识别的数据详情入口，本次已跳过",
        },
        dedupeKey: `collect.detail_entry_missing:${account.id}:${externalId}`,
      });
    },
  };

  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimer(() => {
        stopReason = "deadline";
        controller.abort();
        reject(new AdapterError("timeout", "本次作品列表采集已到时限"));
      }, Math.max(0, deadline - now()));
    });
    const result = await Promise.race([
      Promise.resolve().then(() => adapter.adapter.list({
        accountId: account.id, since, pageBudget, deadline, shouldYield, beforePage, beforeNavigate, beforeFollowers, onPage, signal,
        ...(detail && { detail }),
      })),
      timeout,
    ]);
    if (!Array.isArray(result?.posts) || !Number.isSafeInteger(result.pages) || result.pages < 0 || result.pages > pageBudget) {
      throw new AdapterError("unknown", "适配器返回了无效的作品列表页数或内容");
    }
    if (pagesCollected > pageBudget || (metered && Math.max(pagesCollected, result.pages) > pageAttempts)) {
      throw new AdapterError("unknown", "适配器返回的作品列表页数多于已扣账页数");
    }
    pagesCollected = Math.max(pagesCollected, result.pages);
    if (loginYield && pagesCollected === 0 && pageAttempts === 0) throw loginDeferred();
    if (!metered) release(pageBudget - pagesCollected);
    stopReason ??= result.stopReason ?? null;
    if (pagesCollected > 0) {
      save(result.posts, { complete: !head && result.complete === true, oldestSeenAt: result.oldestSeenAt, followersTotal: result.followersTotal });
    } else if (!stopReason) {
      throw new AdapterError("unknown", "这次没有取到作品列表");
    }
    markCollected();
    return { pages: pagesCollected, stopReason };
  } catch (err) {
    // 只有主动让出才退账；授权、风控、网络这些错误即使撞上登录也按原样处理。
    if (err?.loginDeferred) {
      if (!metered) release(pageBudget);
      throw err;
    }
    if (!isListRejection(account.platform, err)) markCollected();
    if (stopReason === "deadline" && signal.aborted && pagesCollected > 0) return { pages: pagesCollected, stopReason };
    const error = signal.aborted ? new AdapterError("timeout", "本次作品列表采集已到时限") : err;
    throw Object.assign(error instanceof Error ? error : new AdapterError("unknown", String(error)), { pagesCollected });
  } finally {
    clearTimer(timer);
    controller.abort();
  }
}

/**
 * `updater.apply({ now })` 由 CLI 那一层给（更新要动服务和程序目录）。
 */
export function createCoreHandlers({ adapters = [], log = () => {}, doctor = null, updater = null, uploadQueue = null, machineRelay = () => null, inbox = () => null, offline = false, collectClock = {}, samples = {} } = {}) {
  const byPlatform = new Map(adapters.map((a) => [a.platform, a]));
  const listPlatforms = Object.fromEntries(adapters.filter((a) => ["api", "web"].includes(a.list)).map((a) => [a.platform, a.list]));
  const collectNow = collectClock.now ?? Date.now;
  const list = (run, budget) => collectAccountList(run, budget, byPlatform, collectClock);
  const manualUpdate = updater && updates.createManualUpdate({ ...updater, platformLabel, log });
  const checking = new Map();
  const retryReady = new Map();

  function recordConfirmed(row, { url, externalId, reason = "confirmed_by_operator" } = {}) {
    const publishedAt = row.published_at ?? Date.now();
    const patch = {
      published_at: publishedAt,
      ...(url ? { external_url: url } : {}),
      ...(externalId ? { external_id: externalId } : {}),
      ...(store.resultUnconfirmed(row) ? { error_code: null, error_message: null } : {}),
    };
    const next = nextCollectAt(publishedAt);
    const usesList = Object.hasOwn(listPlatforms, row.platform) && store.postStorageReady();
    const legacyCollect = !usesList && byPlatform.get(row.platform)?.collect !== "none";
    store.recordConfirmedPublish(row, { reason, patch, collectAt: legacyCollect ? next : null });
    retryReady.delete(row.id);
    return { publishId: row.id, state: "published" };
  }

  async function checkBeforeRetry(row) {
    const publishId = row.id;
    const adapter = byPlatform.get(row.platform)?.adapter;
    let check = offline ? "offline" : "unsupported";
    if (!offline && adapter?.capabilities?.verifyPublish === true) {
      let match;
      try {
        match = await adapter.verifyPublish({
          publishId,
          accountId: row.account_id,
          copy: store.resolvePublishCopy(publishId),
          sinceMs: store.publishAttemptStartedAt(publishId),
        });
        if (match && (!match.id || !publishLink(match.url))) throw new Error("适配器未返回有效的作品 ID 和链接");
        check = "not_found";
      } catch (error) {
        check = "failed";
        match = null;
        const message = `没能核对${platformLabel(row.platform)}上的发布结果：${error.message}`;
        emit({ type: "publish.needs_human", severity: "warn", publishId, dedupeKey: `publish:${publishId}:verify:${row.updated_at}`,
          payload: { error_code: error.code ?? "publish_verify_failed", message, evidence: error.evidence } });
      }
      // 核对时仍能手动确认或撤回。只处理刚才核对的这一轮发布。
      const current = store.getPublish(publishId);
      if (!current || !store.resultUnconfirmed(current) || current.updated_at !== row.updated_at) {
        throw Object.assign(new Error("这条稿的状态已经变了，请刷新后查看"), { code: "publish_changed" });
      }
      if (match) {
        return { ...recordConfirmed(current, { url: publishLink(match.url), externalId: match.id, reason: "verified_before_retry" }),
          message: "核对到了，已经发出去，没有重发" };
      }
    }
    retryReady.set(publishId, row.updated_at);
    const platform = platformLabel(row.platform);
    const destination = row.platform === "shipinhao" ? store.publishReviewDestination(row.platform, platform) : platform;
    const prompt = check === "not_found" ? `在${platform}上没找到这一条` : `请先到${destination}核对`;
    const message = `${check === "failed" ? "没能自动核对。" : ""}${prompt}。确定没发出去的话，点重发`;
    return { publishId, state: row.state, requiresConfirmation: true, check, message,
      next: `确认没发出去后：vk publish retry ${publishId} --again` };
  }

  function retryPublish({ publishId, again = false }, adapters = byPlatform) {
    let row = store.getPublish(publishId);
    if (!row) fail(`没有这条发布：${publishId}`);
    if (row.state === "published" || row.state === "published_limited") fail("这条已经发布成功，不需要重试");
    if (row.state === "queued") return { publishId, already: true, state: "queued" };
    if (!RETRYABLE_STATES.has(row.state)) fail(`${store.publishStateMessage(row)}，不能重试`);
    if (!store.resultUnconfirmed(row) && row.platform === "bilibili" && publishSubmissionLedger(row.platform).hasPublishClick(publishId)) {
      const message = "B 站有提交记录，请到创作中心核对稿件";
      if (!PUBLISH_TRANSITIONS[row.state].includes("notify_pending")) {
        throw new AdapterError("result_unconfirmed", message);
      }
      retryReady.delete(publishId);
      transitionPublish(publishId, "notify_pending", {
        reason: "result_unconfirmed",
        patch: { error_code: "result_unconfirmed", error_message: message },
      });
      row = store.getPublish(publishId);
    }
    const guarded = INTERNATIONAL_SUBMISSION_PLATFORMS.includes(row.platform);
    const ledger = guarded ? publishSubmissionLedger(row.platform) : null;
    const unconfirmed = store.resultUnconfirmed(row) || Boolean(ledger &&
      (row.error_code === "result_unconfirmed" || ledger.hasPublishClick(publishId)));
    if (unconfirmed && (!again || retryReady.get(publishId) !== row.updated_at)) {
      if (!checking.has(publishId)) {
        retryReady.delete(publishId);
        const result = checkBeforeRetry(row).finally(() => checking.delete(publishId));
        checking.set(publishId, result);
      }
      return checking.get(publishId);
    }
    const coveredBy = again === true ? null : store.coveredByFor(row);
    if (coveredBy) {
      const timing = ["published", "published_limited"].includes(coveredBy.state) ? "发了" : "安排发布了";
      const message = `这个作品在${platformLabel(row.platform)}已经用「${coveredBy.cutTitle}」${timing}；真要再发一条，加 --again`;
      throw Object.assign(new Error(message), { code: "already_covered" });
    }
    if (!guarded && adapters === byPlatform && offline && !adapters.has(row.platform) && row.error_code === "result_unconfirmed") {
      return loadAdapters({ only: [row.platform] }).then(({ adapters: installed }) =>
        retryPublish({ publishId, again }, new Map(installed.map((adapter) => [adapter.platform, adapter]))));
    }
    // 旧稿曾把 auto 写成 draft。只有人工重试仍可发布的直发平台旧稿才恢复 auto。
    const patch = {
      ...(store.isDirectPublishPlatform(row.platform) && row.mode === "draft" && row.state !== "draft_pending" ? { mode: "auto" } : {}),
      ...(unconfirmed ? { error_code: null, error_message: null } : {}),
    };
    // 旧草稿的状态迁移仍由 transitionPublish 拦截，不能清理本机点击记录。
    if (!guarded && row.state !== "draft_pending") adapters.get(row.platform)?.adapter?.clearPublishClick?.(publishId);
    const changed = store.requeuePublish(row, patch, guarded && unconfirmed ? () => ledger.clearPublishClick(publishId) : undefined);
    if (!changed) return { publishId, already: true, state: "queued" };
    retryReady.delete(publishId);
    return { publishId, state: "queued" };
  }

  let offlineCoverAdapters;
  function readWorkWithCovers(read) {
    if (!offline || byPlatform.size) return read({ coverAdapters: byPlatform, preflightDraft });
    // The offline service leaves operational adapters disabled. Use their declarations for this read only.
    offlineCoverAdapters ??= loadAdapters().then(({ adapters: installed, errors }) => {
      for (const err of errors) log(`适配器加载失败 ${err.dir}: ${err.message}`);
      return new Map(installed.map(({ platform, cover }) => [platform, { cover }]));
    });
    return offlineCoverAdapters.then((coverAdapters) => read({ coverAdapters }));
  }

  async function changeComponent(name, action) {
    try {
      return action === "install" ? await installComponent(name, { offline }) : await removeComponent(name);
    } catch (err) {
      emit({
        type: "component.failed", severity: "warn",
        payload: { component: name, action, error_code: err.code, message: err.message },
      });
      throw err;
    }
  }
  /** 方案里能选的平台：已安装的适配器；离线模式不装适配器，退回矩阵里的平台名，方案照样能看能改。 */
  const knownPlatforms = () => (byPlatform.size ? [...byPlatform.keys()] : overview.MATRIX_COLUMNS.map((c) => c.platform));

  /** 发布方案的读模型：存过的行，或默认行；平台名展开成「组里已接入的平台」。 */
  function planView(scope) {
    const saved = scope ? store.getGroupPlan(scope.id) : null;
    const rows = planModel.normalizeRows(saved ?? [planModel.DEFAULT_ROW]);
    const accounts = scope ? store.listAccounts({ groupId: scope.id }) : [];
    const connected = [...new Set(accounts.map((a) => a.platform))];
    const platformsOfRow = (r) => (r.platforms == null ? connected : r.platforms);
    const config = readConfig();
    return {
      group: scope ? { id: scope.id, name: scope.name } : null,
      isDefault: !saved,
      rows: rows.map((r) => ({
        kind: r.kind,
        language: r.language,
        label: planModel.rowLabel(r),
        platformList: r.platforms,
        platforms: platformsOfRow(r).map((p) => ({ platform: p, name: platformLabel(p), connected: connected.includes(p) })),
        delayDays: r.delayDays,
        rhythm: saved ? planModel.rhythmLabel(r.delayDays) : "每支成片发到所有接入的平台（默认方案）",
      })),
      groupPlatforms: connected.map((p) => ({ platform: p, name: platformLabel(p) })),
      installedPlatforms: knownPlatforms().map((p) => ({ platform: p, name: platformLabel(p) })),
      rules: [...new Set([...(connected.length ? connected : knownPlatforms())])].map((p) => ({ ...describeRules(p, config), name: platformLabel(p) })),
    };
  }
  /**
   * 平台自己能按时公开的（YouTube：上传时带 publishAt，到点由平台公开）：确认后立刻开始上传，而不是等到
   * 预约时间才开始传。store 按预约时间排的 run 在这里改成马上跑；适配器看到平稿的预约时间在未来，
   * 就私享上传并带 publishAt。不公开和私享仍由队列等到时间再发。
   */
  function releaseNativeSchedule(result) {
    for (const item of result?.approved ?? []) {
      if (!item?.runId || !item.runAfter || item.state !== "queued") continue;
      if (byPlatform.get(item.platform)?.adapter?.nativeSchedule !== true) continue;
      if (item.platform === "youtube") {
        const row = store.getPublish(item.publishId);
        const { metaJson } = store.resolvePublishCopy(item.publishId);
        if (store.youtubeVisibilityOf({ ...row, work_meta_json: metaJson }) !== "public") continue;
      }
      open().prepare("UPDATE run SET run_after = NULL WHERE id = ? AND state = 'queued'").run(item.runId);
    }
    return result;
  }

  /** 入库时平台稿上只存「这个平台单独写的」字段（ACC-v3-edit-01）。 */
  function ownCopyOf(versionCopy, platform) {
    const own = versionCopy?.[store.copyPlatformOf(platform)] ?? {};
    return { ...(own.title ? { title: own.title } : {}), ...(own.body ? { body: own.body } : {}), ...(own.tags?.length ? { tags: own.tags } : {}) };
  }

  /**
   * 这个账号现在能不能给这支成片生成平台稿。只剩三种不生成：没有适配器、平台发不了这种成片、账号近期排满；
   * 返回 { reject } 或 { suggestedAt }。文案超限和账号没登录不在这里挡（ACC-confirm-fb-01）。
   */
  function placement(account, { kind, now, wanted, requestedAt }) {
    const adapter = byPlatform.get(account.platform);
    if (!adapter) return { reject: `没有 ${account.platform} 适配器，发不出去`, code: "no_adapter" };
    if (kind && Array.isArray(adapter.assetTypes) && !adapter.assetTypes.includes(kind)) {
      return { reject: `${platformLabel(account.platform)}目前只能发${adapter.assetTypes.map((t) => ASSET_KIND_LABEL[t]).join("、")}，这支成片是${ASSET_KIND_LABEL[kind]}`, code: "unsupported_kind" };
    }
    const rules = planRules(account.platform);
    const taken = takenTimes(account.id, "");
    const placed = requestedAt == null
      ? { suggestedAt: nearestAvailable(wanted, taken, rules, now) }
      : placeRequestedTime(requestedAt, taken, rules, now);
    const { suggestedAt } = placed;
    if (suggestedAt == null) {
      return { reject: `近期排不进去：${account.platform} 这个账号已排满（每日上限 ${rules.dailyCap} 条，最小间隔 ${rules.minGapMinutes} 分钟）`, code: "full" };
    }
    return placed;
  }

  /**
   * 成片的缺稿（ACC-confirm-fb-04）：按发布方案这个组该发、但没有平台稿的账号。
   * 每项 { accountId, platform, handle, accountName, reason, canApply }：能生成的（入库时没生成的旧成片）canApply 为真，
   * 没适配器、平台发不了这种成片、账号排满的写原因、不能补。没有缺稿时是空数组。
   * 只看还有等确认稿、或一条稿都没有的成片：已经处理完的成片不翻旧账。
   */
  function missingFor(cutId, scopeGroupId = null) {
    const conn = open();
    const cut = conn.prepare("SELECT id, work_id FROM cut WHERE id = ?").get(cutId);
    if (!cut) return [];
    const workPublishes = conn.prepare("SELECT p.account_id, p.cut_id, p.state, a.group_id FROM publish p JOIN account a ON a.id = p.account_id WHERE p.work_id = ?").all(cut.work_id);
    const have = workPublishes.filter((r) => r.cut_id === cutId);
    if (have.length && !have.some((r) => store.CONFIRMABLE_STATES.includes(r.state))) return [];
    const haveAccounts = new Set(workPublishes.map((r) => r.account_id));
    // v1 投递入库时已把清单 cuts[].language 写成版本语言，并把 cuts[].platforms 写进版本元数据。
    const v = conn.prepare(
      `SELECT asset_path, language,
              CASE WHEN json_valid(meta_json) THEN CASE WHEN json_type(meta_json, '$.deliveryPlatforms') = 'array'
                THEN json_extract(meta_json, '$.deliveryPlatforms') END END AS targets
         FROM cut_version WHERE cut_id = ? ORDER BY rowid LIMIT 1`,
    ).get(cutId);
    if (!v) return [];
    const targetPlatforms = v.targets == null ? null : JSON.parse(v.targets);
    const language = v.language === DEFAULT_LANGUAGE ? null : v.language;
    const groupIds = scopeGroupId ? [scopeGroupId] : [...new Set(have.map((r) => r.group_id).filter(Boolean))];
    const kind = assetSetOf(v.asset_path).kind;
    const now = Date.now();
    const out = [];
    for (const groupId of groupIds) {
      const saved = targetPlatforms ? null : store.getGroupPlan(groupId);
      let planRow = null;
      if (saved) {
        planRow = planModel.matchRow(planModel.normalizeRows(saved), { kind, language });
        if (!planRow) continue;
      }
      if (!targetPlatforms && !saved && !language) continue;
      const wanted = now + 60e3 + (planRow ? planRow.delayDays * 86400e3 : 0);
      for (const account of store.listAccounts({ groupId })) {
        if (targetPlatforms && !targetPlatforms.includes(store.copyPlatformOf(account.platform))) continue;
        if (planRow && !planModel.rowCovers(planRow, account)) continue;
        if (haveAccounts.has(account.id)) continue;
        const placed = placement(account, { kind, now, wanted });
        const name = platformLabel(account.platform);
        out.push({
          accountId: account.id,
          platform: account.platform,
          handle: account.handle,
          accountName: account.display_name || account.handle,
          reason: placed.reject ? `${name} · ${placed.reject}` : `${name} · 送到时没生成`,
          code: placed.code ?? "not_generated",
          canApply: !placed.reject,
        });
      }
    }
    return out;
  }

  /** 给「今天」的等确认成片和单个作品的成片补上 missing、给平台稿补上 blockers。 */
  function decorateWork(work, scopeGroupId) {
    return { ...work, cuts: work.cuts.map((c) => ({ ...c, missing: missingFor(c.id, scopeGroupId) })) };
  }

  /** 适配器的本地发前检查与文案检查一起现算，供读取和确认共用。 */
  function preflightDraft({ id, platform }) {
    const adapter = byPlatform.get(platform)?.adapter;
    if (typeof adapter?.preflight !== "function") return null;
    try {
      adapter.preflight({ publishId: id });
      return null;
    } catch (err) {
      const message = String(err?.message ?? err).split("\n")[0];
      // 视频号的预检错误没有单独的字段属性，描述问题打开正文编辑。
      const field = err?.field ?? (platform === "shipinhao" && message.startsWith("视频号描述") ? "body" : "title");
      return { code: "preflight_failed", field, message, nextStep: "改", blocksConfirm: true };
    }
  }

  /** 人确认了视频号平台稿：这一刻查一次登录（过期了马上提醒，不等发布那天）；并让时钟重新对准「发布前 2 小时」。 */
  function checkLoginOnConfirm(result) {
    const ids = (result?.approved ?? []).map((a) => a?.publishId).filter(Boolean);
    if (!ids.length) return;
    const accounts = open()
      .prepare(`SELECT DISTINCT p.account_id AS id FROM publish p JOIN account a ON a.id = p.account_id WHERE p.id IN (${ids.map(() => "?").join(",")}) AND a.platform IN (${[...LOGIN_TRACKED].map(() => "?").join(",")})`)
      .all(...ids, ...LOGIN_TRACKED)
      .map((r) => r.id);
    if (accounts.length) {
      queueLoginChecks({ trigger: "confirm", accountIds: accounts });
      rearmLoginChecker();
    }
  }

  function afterPublishWrite(action, fn) {
    try {
      fn();
    } catch (err) {
      log(`[publish] ${action}失败：${err.message}`);
    }
  }

  /** 进行中的授权会话（TikTok 官方接口、YouTube），按账号。 */
  const connectSessions = new Map();

  function withTikTokReconfirmation(publishId, confirm) {
    const row = publishId && store.getPublish(publishId);
    if (row?.error_code !== TIKTOK_APP_RECONFIRM || !["pending_confirm", "skipped"].includes(row.state)) return confirm();
    const account = store.getAccount(row.account_id);
    const missing = store.missingPlatformSettings(row);
    // The store reports the missing authorization/settings and guards direct callers too.
    if (!account?.credential_ref || !["ok", "expiring"].includes(account.state) || missing) return confirm();
    const adapter = byPlatform.get(store.TIKTOK_API)?.adapter;
    if (!adapter?.creatorInfo) fail("发布机没有加载 TikTok 官方接口，无法核对授权账号");
    return adapter.creatorInfo({ accountId: row.account_id }).then((creator) => {
      const current = store.getPublish(publishId);
      if (current?.updated_at !== row.updated_at || current?.overrides_json !== row.overrides_json ||
          store.getAccount(row.account_id)?.credential_ref !== account.credential_ref) {
        fail("账号或稿件设置已改变，请重新打开稿件核对后确认");
      }
      const overrides = asObject(row.overrides_json);
      if (row.mode !== "draft" && overrides.draft !== true &&
          !creator.privacyLevelOptions.includes(overrides.tiktok?.privacy_level)) {
        fail("此 TikTok 账号现在无法使用已选的隐私级别，请重新选择");
      }
      return confirm();
    });
  }

  /** 创建发布的本地校验：不写任何行、不碰网络。 */
  function planPublish({ asset, to, schedule, visibility = "public", dryRun = false, title, body, tags, group }) {
    const platforms = platformList(to);
      if (!existsSync(asset)) fail(`找不到素材：${asset}（路径要在本机，可以是视频文件或图片目录）`);

      // 默认作用域是 group.use 记录的当前组：发布台打开时看到的是哪一组，就只发哪一组。
      // 没选组（首次使用、旧数据）才退回「全部账号」，与引入账号组之前一致。
      const selectedGroup = group ? requireGroup(group) : store.currentGroup();
      const groupId = selectedGroup?.id ?? null;
      const scope = selectedGroup ? `账号组「${selectedGroup.name}」里` : "";

      // account.add 在 #21 起要求必填 --group，所以缺号提示也带上组名；没有当前组时退回通用提示。
      const { accounts, missing, unusable, blocked } = store.accountsForPlatforms(platforms, { groupId });
      if (missing.length) {
        fail(`${scope}没有 ${missing.join("、")} 账号：先到系统页接入这个平台的账号`, `vk account add ${missing[0]} --name 主号 --group ${selectedGroup ? selectedGroup.name : "<组>"}`);
      }
      // 已失效的账号不可选，而且必须说清为什么：静默跳过等于「以为发了，其实没发」。
      // 只有「这个平台一个可用号都没有」才拦下整单；同平台还有可用号时，失效号只是不选它。
      if (blocked.length) {
        const reasons = unusable.filter((u) => blocked.includes(u.platform)).map((u) => u.reason);
        fail(`这些账号已失效，不能选：${reasons.join("；")}。换可用账号，或把这些平台去掉`, `vk account reauth ${unusable.find((u) => blocked.includes(u.platform))?.accountId ?? "<账号 id>"}`);
      }
      const noAdapter = platforms.filter((p) => !byPlatform.has(p));
      if (noAdapter.length) fail(`没有 ${noAdapter.join("、")} 适配器：这个平台的组件没装好`, `packages/adapter-${noAdapter[0]}`);

      // 素材类型 × 平台能力在写任何行之前就拦下（ACC-publish-04）；dry-run 同样适用——
      // 预演的意义就是提前看到「这条真发会怎样」。
      assertAssetSupported(asset, platforms, byPlatform);

      // 快失效的仍然可选，但提前告诉人：不是阻塞，不应该等到发布当天才在任务页发现。
      const warnings = accounts
        .filter((a) => a.state === "expiring")
        .map((a) => ({ platform: a.platform, accountId: a.id, handle: a.handle, state: a.state, reason: `${a.platform} ${a.display_name || store.handleLabel(a.handle)} 登录即将失效：发布前确认或重登` }));

      const planned = accounts.map((a) => ({ platform: a.platform, accountId: a.id, handle: a.handle, visibility }));
      const workTitle = title ?? titleOf(asset);
      const base = { group: selectedGroup ? { id: selectedGroup.id, name: selectedGroup.name } : null, ...(warnings.length ? { warnings } : {}) };

      // Dry-run answers "what would happen" without writing rows or touching a network.
      if (dryRun) {
        const result = { ...base, dryRun: true, work: { title: workTitle, asset }, publishes: planned, queued: false };
        // 适配器声明了 dryRunPreview 的，真的调它的彩排：输出这条真发会提交的元数据。彩排不联网、不写库。
        const previewers = accounts.filter((a) => byPlatform.get(a.platform)?.adapter?.dryRunPreview === true);
        if (!previewers.length) return { accounts, result };
        return {
          accounts,
          result: Promise.all(
            previewers.map(async (a) => {
              const entry = planned.find((p) => p.accountId === a.id);
              try {
                const out = await byPlatform.get(a.platform).adapter.publish({
                  publishId: null,
                  asset,
                  dryRun: true,
                  preview: { accountId: a.id, visibility, scheduledAt: schedule ?? null },
                  copy: { title: workTitle, body: body ?? "", tags: tags ?? [], language: null, metaJson: null },
                });
                entry.preview = out?.request ?? out ?? null;
              } catch (err) {
                // 彩排里就发现发不出去（标题超长、文件不对……）：照实写进这条的预览，不吞掉。
                entry.preview = { error: { code: err?.code ?? "unknown", message: String(err?.message ?? err) } };
              }
            }),
          ).then(() => result),
        };
      }

    const commit = (extra) => {
      // 正文/话题是平台相关的素材（小红书用），放进 work.meta，不塞进 publish 的通用列。
      const meta = body || tags?.length ? { ...(body ? { body } : {}), ...(tags?.length ? { tags } : {}) } : null;
      const work = store.createWork({ title: workTitle, assetPath: asset, meta });
      const created = [];
      for (const account of accounts) {
        const { id, cutId, state } = store.createPublish({
          workId: work.id,
          accountId: account.id,
          visibility,
          scheduledAt: schedule ?? null,
          ...(schedule != null ? { timeSource: "user" } : {}),
        });
        created.push({ publishId: id, cutId, platform: account.platform, handle: account.handle, state });
      }
      log(`[handlers] 创建 ${created.length} 条发布（待确认）：${created.map((c) => c.platform).join(", ")}`);
      // 平台稿先停在待确认（#146）：不经人确认不会发。回执里直接给出确认的下一步。
      const cutId = created[0]?.cutId ?? null;
      return { ...base, ...(extra ?? {}), workId: work.id, cutId, publishes: created, queued: false, next: cutId ? `确认后才会发：vk publish approve --cut ${cutId}（小红书逐条：vk publish approve --publish <id>）` : null };
    };
    return { accounts, commit };
  }

  /**
   * 发布前对目标账号做一次真实检查（ACC-account-09）：掉线就在创建阶段拦下，
   * 不要等到执行时才失败。check() 自己出错（网络、浏览器没起）不等于掉线，放行但说明没确认。
   */
  async function verifyLogins(accounts) {
    const unconfirmed = [];
    for (const account of accounts) {
      try {
        await checkAccount(adapters, account.id);
      } catch (err) {
        if (err?.code !== "auth") {
          unconfirmed.push({ platform: account.platform, accountId: account.id, handle: account.handle, reason: `${account.platform} ${account.display_name || store.handleLabel(account.handle)} 发布前检查没能完成（${String(err?.message ?? err).slice(0, 120)}），登录状态未确认` });
        }
      }
    }
    const dead = accounts
      .map((a) => store.getAccount(a.id))
      .filter((a) => a && store.UNUSABLE_ACCOUNT_STATES.includes(a.state));
    if (dead.length) {
      const reasons = dead.map((a) => store.accountUnusableReason(a));
      fail(`发布前检查发现账号已掉线，不能发布：${reasons.join("；")}。请先到系统页重新登录，这条没有创建`, "vk account reauth <账号 id>");
    }
    return unconfirmed.length ? { unconfirmed } : {};
  }


  // ---------------------------------------------------------------- 云端中转（ACC-relay-02/03/04）
  //
  // 制作机 work.push 只管上传；发布机后台拉取入库。云端只是文件和投递清单，这里不连任何平台。
  const RELAY_WEEK_MS = 7 * 864e5;
  const SNAPSHOT_ERROR_CODES = new Set([
    "unreachable", "unauthorized", "relay_disabled", "invalid_group_snapshot",
    "cloud_credential_unreadable", "cloud_connection_changed", "cloud_token_expired",
  ]);
  const relayConfig = () => {
    const r = readConfig().relay ?? {};
    const mins = Number(r.interval_minutes);
    const machine = machineRelay();
    return {
      url: machine ? machine.url : typeof r.url === "string" && r.url ? r.url.replace(/\/+$/, "") : null,
      pushToken: machine ? (machine.role === "maker" ? machine.token : null) : r.push_token || null,
      pullToken: machine ? (machine.role === "executor" ? machine.token : null) : r.pull_token || null,
      accountId: machine?.accountId,
      defaultGroup: r.default_group || null,
      intervalMinutes: Number.isFinite(mins) && mins > 0 ? mins : 5,
    };
  };
  let relayDownloading = null;
  let relayPulling = null;
  // 这一轮（或刚结束的一轮）的逐个投递进展，给 hifabu relay pull 和 relay.status 看（ACC-relay-06）
  let relayRound = null;
  let relayRoundAccount;
  const inboxStatus = () => inbox()?.status() ?? inactiveInboxStatus(offline
    ? { error_code: "offline_mode", message: "发布机处于离线模式" } : undefined);
  const makerConnection = () => {
    const cfg = relayConfig();
    if (offline && !isLocalRelay(cfg.url)) throw offlineError("relay");
    if (!cfg.url || !cfg.pushToken) {
      if (cfg.accountId) fail("这台电脑还不能传片。请在制作机的 Hifabu 插件里登录。");
      fail("这台电脑还没接入 Hifabu。请在系统页的「设备」里接入，或在 Hifabu 插件里登录。", "vk relay connect <地址> --token <推送 token> --push");
    }
    return { ...cfg, token: cfg.pushToken };
  };

  const waitForDeliverySetup = (code, reason, action) => {
    throw Object.assign(new Error(reason), { code, action });
  };

  function groupPlanRow(group, kind, language, forDelivery = false) {
    const saved = group ? store.getGroupPlan(group.id) : null;
    if (!saved) return null;
    const row = planModel.matchRow(planModel.normalizeRows(saved), { kind, language });
    if (row) return row;
    const reason = `发布方案里没有「${planModel.KIND_LABEL[kind] ?? "成片"} · ${planModel.languageLabel(language)}」这一行`;
    if (forDelivery) waitForDeliverySetup("delivery_plan_row_missing", reason, { groupId: group.id, kind, language });
    fail(`${reason}，不知道发到哪些平台：到系统页的发布方案里加上这一行，或恢复默认方案`);
  }

  function legacyDeliveryPlan(delivery, m, filePaths, inboxDir) {
    const blobPath = (ref) => {
      const sha = /^blob:([0-9a-f]{64})$/.exec(String(ref ?? ""))?.[1];
      const local = sha ? filePaths[sha] : null;
      if (!local) fail("清单引用了没有上传的文件：" + (ref ?? "（空）"));
      return resolvePath(local);
    };
    const coverOf = (o) => o?.cover ? { cover: blobPath(o.cover) } : {};
    const cuts = (Array.isArray(m.cuts) ? m.cuts : []).map((c) => ({
      ...c,
      ...coverOf(c),
      versions: (Array.isArray(c?.versions) ? c.versions : []).map((v) => ({ ...v, ...coverOf(v), asset: blobPath(v?.asset) })),
    }));
    return { title: m.title, source: m.source ?? joinPath(inboxDir, delivery.id), cuts, ai_generated: m.work?.ai_generated };
  }

  function planVersion(cutId) {
    return open().prepare("SELECT * FROM cut_version WHERE cut_id = ? ORDER BY language = 'zh' DESC, rowid LIMIT 1").get(cutId);
  }

  /** 已下载的投递先校验；本机可修的设置问题留下这期，平台稿一律待确认。 */
  function ingestDelivery(delivery, filePaths, inboxDir, accountId) {
    const m = delivery.manifest ?? {};
    const deliveryV1 = isVersionedDelivery(m);
    const plan = deliveryV1 ? deliveryWorkPlan(m, (file) => filePaths[deliveryFileKey(file)], DEFAULT_LANGUAGE)
      : legacyDeliveryPlan(delivery, m, filePaths, inboxDir);
    if (usesCutCovers(m)) checkCoverRatios(plan.cuts);
    const group = deliveryV1 ? store.listGroups().find(({ name }) => name === delivery.group) : store.findGroup(delivery.group);
    const accounts = group ? store.listAccounts({ groupId: group.id }) : [];
    if (!accounts.length) {
      // The store also validates before writing. Validate here because settings can block that call.
      checkWorkPlan(plan, { deliveryV1, allowCopyOverlimit: true });
      if (!group) waitForDeliverySetup("delivery_group_missing", `这台发布机上没有账号组「${delivery.group}」`, { group: delivery.group });
      waitForDeliverySetup("delivery_group_empty", `账号组「${group.name}」里还没有账号`, { groupId: group.id });
    }
    if (deliveryV1) {
      const available = [...new Set(accounts.map(({ platform }) => store.copyPlatformOf(platform)))];
      for (const cut of plan.cuts) assertCutPlatforms(cut.title, cut.versions[0].meta?.deliveryPlatforms, group.name, available);
    }
    const relayTargetIds = (version, platforms) => {
      const row = platforms ? null : groupPlanRow(group, assetSetOf(version.asset).kind, version.language, true);
      return new Set(accounts.filter((account) => platforms
        ? platforms.includes(store.copyPlatformOf(account.platform))
        : !row || planModel.rowCovers(row, account)).map(({ id }) => id));
    };
    let result;
    let submitted;
    const up = store.upsertWork(plan, {
      // 0.1.0 按制作机路径匹配；更早没有来源的清单沿用投递号。
      relay: true, deliveryKey: deliveryV1 ? m.work.key : undefined, relayScope: accountId, relayDelivery: { id: delivery.id }, relayTargetIds,
      applyRelayDrafts: (workId, routes, changes) => {
        for (const { id, platforms } of routes) {
          if (deliveryV1 && platforms) continue;
          const version = planVersion(id);
          groupPlanRow(group, assetSetOf(version.asset_path).kind, version.language, true);
        }
        if (!deliveryV1) return;
        // Routes retain the input cut order, including when an existing cut changes title.
        submitted = routes.map((route, i) => ({ ...route, publishTimes: m.cuts[i].publish_at }));
        if (usesPublishTimes(m) || usesCutTargets(m) || routes.some(({ targeted }) => targeted)) {
          result = applyDeliveryDrafts(delivery.id, store.showWork(workId), group, changes, submitted);
        }
      },
    });
    return result ?? applyDeliveryDrafts(delivery.id, store.showWork(up.id), group, up, submitted);
  }

  function applyDeliveryDrafts(id, work, group, changes, submitted) {
    // 只处理这次清单里的成片：作品里别的成片的平台稿不生成、不更新、也不进回报（ACC-plugin-fb-17）。
    const delivered = new Set(changes?.cutIds ?? work.cuts.map((c) => c.id));
    const cutTitle = new Map(work.cuts.map((c) => [c.id, c.title]));
    const refreshed = new Set(changes?.refreshed);
    const created = [];
    const updated = [];
    const kept = [];
    const pendingIds = [];
    const rejected = [];
    const cutReports = [];
    const schedule = [];
    const warnings = [];
    const coverProblems = [];
    const accountNames = new Map(store.listAccounts({ groupId: group.id, includeRemoved: true }).map((a) => [a.id, a.display_name || a.handle]));
    const routes = new Map(submitted?.map((route) => [route.id, route]));
    const cuts = work.cuts.filter((cut) => delivered.has(cut.id));
    const published = [];
    const confirmed = [];
    for (const cut of cuts) {
      const route = routes.get(cut.id);
      const r = handlers["plan.apply"]({
        cutId: cut.id, group: group.id, fromRelay: true, targetPlatforms: route?.platforms, publishTimes: route?.publishTimes,
      });
      for (const item of r.schedule ?? []) {
        schedule.push({ ...item, cutId: cut.id, cut: cut.title, account: accountNames.get(item.accountId) ?? null });
      }
      const platforms = route?.platforms ?? [...new Set([...r.created, ...r.skipped, ...r.rejected]
        .map((p) => p.platform).sort().map(store.copyPlatformOf))];
      const version = open().prepare("SELECT meta_json FROM cut_version WHERE cut_id = ? AND language = ?").get(cut.id, r.language);
      const meta = JSON.parse(version?.meta_json ?? "null");
      const copy = meta?.copy;
      for (const platform of platforms) {
        const warning = copyFallbackWarning(copy, platform);
        if (warning) warnings.push({ ...warning, cut: cut.title, language: r.language });
      }
      const coverWarningsForCut = new Map();
      for (const { platform, publishId, accountId, handle } of [...r.created, ...r.skipped, ...r.rejected]) {
        const capability = byPlatform.get(platform)?.cover;
        const overrides = publishId ? store.getPublish(publishId).overrides_json : null;
        for (const { message, ...issue } of selectCovers({ platform, capability, meta, overrides }).problems) {
          const key = JSON.stringify([accountId, issue.slot, issue.code, message]);
          coverWarningsForCut.set(key, { cut: cut.title, language: r.language, platform, accountId, account: accountNames.get(accountId) || handle, handle, ...issue, reason: message });
        }
      }
      coverProblems.push(...coverWarningsForCut.values());
      const pending = [...r.created, ...r.skipped].filter((p) => p.state === "pending_confirm");
      pendingIds.push(...pending.map((p) => p.publishId));
      for (const x of r.created) created.push({ cutId: cut.id, publishId: x.publishId });
      for (const x of r.skipped) (refreshed.has(x.publishId) ? updated : kept).push({ cutId: cut.id, publishId: x.publishId });
      for (const x of r.rejected) rejected.push({ ...x, account: accountNames.get(x.accountId) || x.handle, cutId: cut.id });
      const keptForCut = [];
      const skippedIds = new Set(r.skipped.map(({ publishId }) => publishId));
      for (const p of cut.publishes) {
        const label = `${platformLabel(p.platform)} ${p.accountName}「${cut.title}」`;
        if (["published", "published_limited"].includes(p.state)) published.push(label);
        else if (route?.targeted && p.state !== "canceled" && !store.CONFIRMABLE_STATES.includes(p.state)) confirmed.push(label);
        else continue;
        keptForCut.push({ platform: store.copyPlatformOf(p.platform), account: p.accountName, state: p.state });
        if (route?.targeted && !skippedIds.has(p.id)) kept.push({ cutId: cut.id, publishId: p.id });
      }
      if (route) {
        // The three outcomes cover every account selected by the plan, including rejected drafts.
        cutReports.push({ title: cut.title, language: r.language,
          ...(platforms.length ? { platforms } : {}),
          pending: [...new Set(pending.map((p) => store.copyPlatformOf(p.platform)))],
          ...(route.targeted ? { kept: keptForCut, removed: route.removed } : {}) });
      }
    }
    const noDrafts = !created.length && !cuts.some((c) => c.publishes?.length);
    if (noDrafts && !schedule.length) {
      const notes = [...new Set(rejected.map((x) => `${x.platform}：${x.reason}`))];
      fail(`作品「${work.title}」已送到，但一条平台稿都没生成：${notes.join("；") || "账号组里没有能发的账号"}`);
    }
    const blockerMap = store.publishBlockers([...new Set([...created, ...updated, ...kept].map((x) => x.publishId))], preflightDraft);
    // 系统排的建议时间不回报给制作机，旧版制作机照样会写「没定时间」（ACC-user-time-01）。
    const suggested = (row) => ({ suggestedAt: timeUnset(row) ? null : row.scheduled_at, timeSource: timeSourceOf(row) });
    const entry = ({ cutId, publishId }) => {
      const row = store.getPublish(publishId);
      return {
        publishId, cutId, cut: cutTitle.get(cutId) ?? null, platform: row.platform, accountId: row.account_id, account: row.account_name, handle: row.handle,
        state: row.state, ...suggested(row), blockers: blockerMap[publishId] ?? [],
      };
    };
    const drafts = pendingIds.map((id) => {
      const row = store.getPublish(id);
      const cutId = [...created, ...updated, ...kept].find((x) => x.publishId === id)?.cutId;
      return { publishId: id, cutId, cut: cutTitle.get(cutId) ?? null, platform: row.platform, accountId: row.account_id, account: row.account_name, handle: row.handle, ...suggested(row), blockers: blockerMap[id] ?? [] };
    });
    const reason = [
      ...(published.length ? [`以下平台稿已发布，保留原发布：${published.join("、")}`] : []),
      ...(confirmed.length ? [`以下平台稿已确认，保留原内容和状态：${confirmed.join("、")}`] : []),
    ].join("；");
    const summary = deliverySummary({ workId: work.id, drafts, created: created.map(entry), updated: updated.map(entry), kept: kept.map(entry), rejected });
    summary.problems.push(...coverProblems);
    if (schedule.length) summary.schedule = schedule;
    if (noDrafts) summary.message = "已收到成片，这次没有生成平台稿。请查看排期回报。";
    if (submitted) summary.cuts = cutReports;
    if (warnings.length) summary.warnings = warnings;
    if (changes?.publishedChanged?.length) {
      summary.publishedChanged = changes.publishedChanged.map(({ cutId, publishId, fields }) => {
        const row = store.getPublish(publishId);
        return { cutId, publishId, cut: cutTitle.get(cutId), platform: row.platform, account: row.account_name, url: row.external_url, fields, how: "manual" };
      });
      for (const { cut, platform, fields } of summary.publishedChanged) {
        const label = copyLabel(platform);
        summary.message += `\n${label}「${cut}」已经发出，这次改的${fields.map(copyFieldLabel).join("、")}不会自动改到平台上，请在${label}里编辑。`;
      }
    }
    log(`[relay] 投递 ${id} 已入库为作品 ${work.id}，新增 ${created.length}、更新 ${updated.length}、保留 ${kept.length} 条平台稿`);
    return { workId: work.id, drafts: created.length, summary, ...(reason ? { reason } : {}) };
  }

  /**
   * 投递回报（ACC-plugin-fb-18、ACC-confirm-fb-13）：只含这次清单里的成片。
   * created / updated / kept 三组；drafts 是这次等确认的稿（带 blockers）；problems 和 rejected 按「账号 + 原因」合并，带涉及的成片数。
   */
  function deliverySummary({ workId, drafts, created, updated, kept, rejected }) {
    const merge = (items, keyOf, make) => {
      const map = new Map();
      for (const item of items) {
        const key = keyOf(item);
        if (!map.has(key)) map.set(key, { ...make(item), cutIds: new Set() });
        map.get(key).cutIds.add(item.cutId);
      }
      return [...map.values()].map(({ cutIds, ...rest }) => ({ ...rest, cuts: cutIds.size }));
    };
    const withBlockers = drafts.flatMap((d) => d.blockers.map((b) => ({ ...b, cutId: d.cutId, platform: d.platform, accountId: d.accountId, account: d.account, handle: d.handle })));
    const problems = merge(withBlockers, (b) => JSON.stringify([b.accountId, b.code, b.field, b.matches, b.overage, b.code === "preflight_failed" ? b.message : null]), (b) => ({
      accountId: b.accountId, platform: b.platform, account: b.account, handle: b.handle, code: b.code, blocksConfirm: b.blocksConfirm,
      ...(b.field ? { field: b.field } : {}), reason: b.blocksConfirm === false ? reloginDeliveryNote(b.platform) : b.message, nextStep: b.nextStep,
      ...(b.matches ? { matches: b.matches } : {}),
      ...(b.overage ? { overage: b.overage } : {}),
    }));
    const confirmBlocked = problems.filter(({ blocksConfirm }) => blocksConfirm).length;
    const rejectedMerged = merge(rejected, (r) => `${r.accountId}|${r.reason}`, (r) => ({ accountId: r.accountId, platform: r.platform, account: r.account, handle: r.handle, reason: r.reason }));
    const okCount = drafts.filter((d) => !store.confirmationBlockers(d.blockers).length).length;
    const parts = store.blockedSentences(drafts);
    const delta = created.length || updated.length ? `新增 ${created.length} 条、更新 ${updated.length} 条，` : "";
    const message = `${confirmBlockMessage(confirmBlocked)}到了。${delta}${okCount} 条等你确认${parts.length ? `；${parts.join("；")}` : ""}。`;
    return { workId, drafts, created, updated, kept, problems, confirmBlocked, rejected: rejectedMerged, message };
  }

  function emitDeliveryFailure(id, { errorCode, reason, nextStep }, key = id) {
    emit({ type: "delivery.failed", severity: "warn", payload: { id, errorCode, message: reason, nextStep }, dedupeKey: `delivery:${key}:failed` });
  }

  const deliveryKey = (accountId, id) => accountId ? `${accountId}.${id}` : id;
  const safeLabel = (value) => typeof value === "string" && value.trim() && value.length <= 255 && !looksLikeLocalPath(value);
  const groupAccounts = (groupId, withState = false) => store.listAccounts({ groupId }).filter((account) => safeLabel(account.platform)).map((account) => ({
    platform: store.copyPlatformOf(account.platform),
    name: safeLabel(account.display_name) ? account.display_name : platformLabel(account.platform),
    ...(withState && account.platform === "tiktok-api" ? { backend: account.platform } : {}),
    ...(withState ? { state: account.state === "expired" ? "needs_login" : "ok" } : {}),
  }));
  const defaultGroupId = (ref) => ref ? store.findGroup(ref)?.id : null;

  let lastGroupSnapshotAt = 0;
  function publisherGroupSnapshot(defaultGroup, directDeviceId) {
    const name = deviceName();
    const defaultId = defaultGroupId(defaultGroup);
    lastGroupSnapshotAt = Math.max(Date.now(), lastGroupSnapshotAt + 1);
    return {
      device: { id: directDeviceId ?? store.relayDeviceId(), name: safeLabel(name) ? name : "发布机" },
      ...(directDeviceId && { features: [...DELIVERY_FEATURES, "direct-inbox"] }),
      reportedAt: lastGroupSnapshotAt,
      groups: store.listGroups().filter((group) => safeLabel(group.name)).map((group) => ({
        name: group.name,
        ...(group.id === defaultId ? { default: true } : {}),
        accounts: groupAccounts(group.id, true),
      })),
    };
  }

  async function reportPublisherGroups() {
    try {
      const { url, pullToken: token, defaultGroup } = relayConfig();
      if (!url || !token || (offline && !isLocalRelay(url))) return;
      // Reuse the snapshot report from a pull, with no deliveries requested.
      await listDeliveries({
        url, token, states: [], accepts: ACCEPTED_DELIVERY_SCHEMAS, features: DELIVERY_FEATURES,
        groupSnapshot: publisherGroupSnapshot(defaultGroup),
      });
    } catch (err) {
      const error_code = SNAPSHOT_ERROR_CODES.has(err.code) ? err.code : "group_snapshot_report_failed";
      const message = "账号组同步失败，发布机会在下一轮拉取时重试。";
      log(`[relay] ${message}（${error_code}）`);
      try {
        emit({ type: "relay.group_snapshot_failed", severity: "warn", payload: { error_code, message } });
      } catch {
        log("[relay] 无法保存账号组同步失败事件。");
      }
    }
  }

  const pullState = (accountId) => {
    const st = store.getRelayState();
    return accountId ? st.pull_accounts?.[accountId] ?? {} : st;
  };
  const patchPullState = (accountId, patch) => {
    if (!accountId) return store.patchRelayState(patch);
    const accounts = store.getRelayState().pull_accounts ?? {};
    return store.patchRelayState({ pull_accounts: { ...accounts, [accountId]: { ...accounts[accountId], ...patch } } });
  };

  function recordPublisherUpdate(accountId, url, count, batch) {
    const previous = pullState(accountId).waiting_for_update;
    if ((previous?.count ?? 0) === count && (previous?.batch ?? null) === batch && (!count || previous.url === url)) return;
    const revision = (previous?.revision ?? 0) + 1;
    if (batch) {
      // Write the event first. A retry before the state is saved uses the same dedupe key.
      emit({
        type: "relay.publisher_update_required", severity: "warn",
        payload: { count, error_code: "publisher_outdated", message: `有 ${count} 期新内容要更新后才能收` },
        dedupeKey: `relay:publisher-update:${accountId ?? "local"}:${revision}:${batch}`,
      });
    }
    patchPullState(accountId, { waiting_for_update: { count, batch, revision, url } });
  }

  const sourceScope = ({ accountId, sourceKey }) => sourceKey ?? accountId;
  const sourceDeliveryKey = (cfg, id) => deliveryKey(sourceScope(cfg), id);
  function relaySourceIdentity(cfg) {
    if (cfg.sourceKey) return cfg.sourceKey;
    if (!cfg.url || !cfg.pullToken || (!cfg.accountId && typeof cfg.pullToken !== "string")) return null;
    return JSON.stringify([cfg.url, relayConnectionKey({ accountId: cfg.accountId, token: cfg.pullToken })]);
  }
  const relayDecline = (cfg, id) => {
    const declined = pullState(cfg.accountId).declined ?? {};
    return Object.hasOwn(declined, id) ? declined[id] : undefined;
  };

  function localRelayDeclines(cfg, id) {
    const source = relaySourceIdentity(cfg);
    return Object.entries(pullState(cfg.accountId).declined ?? {}).filter(([key, decline]) =>
      (id == null || id === key) && decline.pending.includes(source)).map(([key]) => key);
  }

  function markDeclineReported(cfg, id) {
    const decline = relayDecline(cfg, id);
    const source = relaySourceIdentity(cfg);
    if (!decline?.pending.includes(source)) return;
    const declined = pullState(cfg.accountId).declined;
    patchPullState(cfg.accountId, { declined: {
      ...declined, [id]: { ...decline, pending: decline.pending.filter((entry) => entry !== source) },
    } });
  }

  function getDeliveryRecord(cfg, id) {
    const shared = store.getRelayDelivery(deliveryKey(cfg.accountId, id));
    return !cfg.sourceKey || shared?.state === "ingested" ? shared : store.getRelayDelivery(sourceDeliveryKey(cfg, id));
  }

  function recordRelay(id, rec, cfg, delivery) {
    const scope = sourceScope(cfg);
    const key = rec.state === "ingested" ? deliveryKey(cfg.accountId, id) : sourceDeliveryKey(cfg, id);
    if (rec.state === "failed") emitDeliveryFailure(id, rec, key);
    if (rec.state === "waiting") emitDeliveryFailure(id, rec, `${key}:${rec.errorCode}:${rec.reason}`);
    store.setRelayDelivery(key, rec);
    if (rec.state === "ingested" && rec.workId && (rec.fromMaker || store.latestWorkDelivery(rec.workId)?.fromMaker)) {
      store.setLatestWorkDelivery(rec.workId, { at: rec.at, ...(rec.fromMaker && { fromMaker: rec.fromMaker }) });
    }
    const st = pullState(scope);
    const recent = [{ id, state: rec.state, title: rec.title ?? null, at: rec.at }, ...(st.recent ?? []).filter((r) => r.id !== id)].slice(0, 5);
    const others = (st.failures ?? []).filter((f) => f.id !== id);
    const failures = rec.state === "failed" ? [{ id, at: rec.at, title: rec.title ?? null, message: rec.reason, ...(rec.nextStep ? { nextStep: rec.nextStep } : {}) }, ...others].slice(0, 20) : others;
    const retries = delivery ? { ...st.retries, [id]: {
      url: cfg.sourceKey ?? cfg.url, source: relaySourceIdentity(cfg), delivery, reported: false,
    } } : st.retries;
    patchPullState(scope, { recent, failures, retries });
  }

  function markRetryReported(id, state, cfg) {
    const scope = sourceScope(cfg);
    const retries = { ...pullState(scope).retries };
    if (!retries[id]) return;
    if (state === "waiting") retries[id] = { ...retries[id], reported: true };
    else delete retries[id];
    patchPullState(scope, { retries });
  }

  function localRelayRetries(cfg, retryId) {
    const source = relaySourceIdentity(cfg);
    return Object.values(pullState(sourceScope(cfg)).retries ?? {}).filter((entry) =>
      source && entry.url === (cfg.sourceKey ?? cfg.url) && (entry.source == null || entry.source === source)
      && (retryId == null || entry.delivery.id === retryId) && !relayDecline(cfg, entry.delivery.id));
  }

  function clearWaitingRetry(cfg, id) {
    const scope = sourceScope(cfg);
    const { retries: previous, recent = [] } = pullState(scope);
    if (!previous?.[id]) return;
    const retries = { ...previous };
    delete retries[id];
    patchPullState(scope, { retries, recent: recent.filter((row) => row.id !== id || row.state !== "waiting") });
  }

  function resolveRelayWaiting(cfg, id, state) {
    if (relayDecline(cfg, id) || getDeliveryRecord(cfg, id)?.state !== "waiting") return;
    store.inTransaction(() => {
      clearWaitingRetry(cfg, id);
      emit({
        type: "relay.waiting_resolved",
        payload: { id, state, message: state === "ingested" ? "这期已被收下。" : "上游已没有这期投递。" },
        dedupeKey: `relay:${sourceDeliveryKey(cfg, id)}:${relaySourceIdentity(cfg)}:resolved:${state}`,
      });
    }, { immediate: true });
  }

  async function pullRound(retryId) {
    const cfg = relayConfig();
    if (offline && !isLocalRelay(cfg.url)) throw offlineError("relay.pull");
    const { accountId } = cfg;
    if (!cfg.url || !cfg.pullToken) {
      if (accountId) fail("这台机器没有发布机的传片连接。请核对 Hifabu 机器角色和中转地址。");
      fail("还没有连中转：先到系统页的设备里接入", "vk relay connect <地址> --token <拉取 token>");
    }
    if (relayPulling) {
      if (relayRoundAccount !== accountId) fail("上一轮拉取正在结束，请稍后重试。");
      if (retryId == null) return relayPulling;
      await relayPulling.catch(() => {}); // 这一轮的错误已记录；指定投递仍可以用本机文件处理。
      if (relayConfig().url !== cfg.url || relayConfig().accountId !== accountId) fail("传片连接已切换，请再试一次。");
      if (!localRelayRetries(cfg, retryId).length && !localRelayDeclines(cfg, retryId).length) return;
      return pullRound(retryId);
    }
    relayRoundAccount = accountId;
    relayRound = { startedAt: Date.now(), finishedAt: null, total: 0, items: [] };
    relayPulling = (async () => {
      try {
        await inbox()?.pendingPull();
        const { declinePending: _declinePending, ...r } = await pullSource(cfg, retryId);
        const at = Date.now();
        if (retryId == null) patchPullState(accountId, { last_ok_at: at, last_error: null, pending: r.pending.length });
        if (r.ingested.length || r.failed.length) log(`[relay] 本轮：入库 ${r.ingested.length}，失败 ${r.failed.length}，没下完 ${r.pending.length}`);
        return { ...r, at };
      } catch (err) {
        const errorCode = err.code ?? "pull_failed";
        patchPullState(accountId, { last_error: { at: Date.now(), message: err.message, errorCode } });
        log(`[relay] 拉取没成功（${errorCode}）：${err.message}`);
        throw err;
      } finally {
        relayDownloading = null;
        relayPulling = null;
        if (relayRound) relayRound.finishedAt = Date.now();
      }
    })();
    return relayPulling;
  }

  function pullSource(cfg, retryId) {
    const { accountId, sourceKey } = cfg;
    const inboxDir = cfg.inboxDir ?? joinPath(paths().state, "relay-inbox", accountId ?? "");
    return pullOnce({
      url: cfg.url,
      token: cfg.pullToken,
      inboxDir,
      groupSnapshot: sourceKey ? undefined : publisherGroupSnapshot(cfg.defaultGroup),
      log,
      getRecord: (id) => getDeliveryRecord(cfg, id),
      record: (id, rec, delivery) => recordRelay(id, rec, cfg, delivery),
      localRetries: localRelayRetries(cfg, retryId),
      localDeclines: localRelayDeclines(cfg, retryId),
      isDeclined: (id) => Boolean(relayDecline(cfg, id)),
      retryOnly: retryId != null,
      onReported: (id, state) => markRetryReported(id, state, cfg),
      onResolved: (id, state) => resolveRelayWaiting(cfg, id, state),
      onDeclineReported: (id) => markDeclineReported(cfg, id),
      sourceBlobPath: cfg.blobPath,
      isCurrent: cfg.isCurrent ?? (() => relaySourceIdentity(relayConfig()) === relaySourceIdentity(cfg)),
      ingest(d, filePaths) {
        const result = ingestDelivery(d, filePaths, inboxDir, accountId);
        const name = d.manifest?.from?.device;
        return sourceKey ? { ...result, fromMaker: safeLabel(name) ? name : "制作机" } : result;
      },
      localFiles: ({ manifest }) => {
        if (sourceKey) return [];
        if (!isVersionedDelivery(manifest)) return [];
        const versions = open({ readonly: true }).prepare(`
          SELECT v.asset_path, v.meta_json
          FROM relay_work_key k
          JOIN cut c ON c.work_id = k.work_id
          JOIN cut_version v ON v.cut_id = c.id
          WHERE k.scope = ? AND k.work_key = ?
        `).all(accountId ?? "", manifest.work.key);
        return versions.flatMap(({ asset_path, meta_json }) => {
          const meta = asObject(meta_json);
          return [asset_path, meta.cover, ...Object.values(asObject(meta.covers))];
        })
          .filter((path) => typeof path === "string" && path);
      },
      onEvent: (e) => {
        const rd = relayRound;
        if (sourceKey || !rd) return;
        if (e.type === "round") {
          rd.total = e.total;
          if (!e.localOnly) recordPublisherUpdate(accountId, cfg.url, e.waitingForPublisherUpdateCount ?? 0, e.waitingForPublisherUpdateBatch ?? null);
        } else {
          const prev = rd.items.find((i) => i.id === e.id);
          const item = prev ?? { id: e.id, index: e.index, title: e.title ?? null, size: e.size ?? null };
          if (!prev) rd.items.push(item);
          item.state = { begin: "downloading", ingested: "ingested", failed: "failed", pending: "pending", waiting: "waiting" }[e.type];
          if (e.type === "ingested") item.drafts = e.drafts;
          if (e.reason) item.reason = e.reason;
        }
      },
      onProgress: (p) => {
        if (!sourceKey) relayDownloading = p ? { ...p, title: p.title ?? null } : null;
      },
    });
  }

  async function retryRelayDelivery({ id }) {
    const direct = inbox()?.connection();
    const cfg = direct && localRelayRetries(direct, id).length ? direct : relayConfig();
    if (!localRelayRetries(cfg, id).length) fail("这台发布机没有这期待处理的成片。");
    if (cfg.sourceKey) await inbox().retry(id);
    else await pullRound(id);
    if (relayDecline(cfg, id)) return { id, state: "failed", ...publisherDeclined };
    const { state, reason, errorCode } = getDeliveryRecord(cfg, id);
    return { id, state, ...(reason ? { reason } : {}), ...(errorCode ? { errorCode } : {}) };
  }

  function dismissRelayDelivery({ id }) {
    const relay = relayConfig();
    const direct = inbox()?.connection();
    const sources = [direct, relay].filter(Boolean);
    const result = { id, state: "failed", ...publisherDeclined };
    const candidates = sources.filter((source) => localRelayRetries(source, id).length
      && getDeliveryRecord(source, id)?.state === "waiting");
    const [cfg] = candidates;
    if (!cfg) {
      if (sources.some((source) => relayDecline(source, id))) return result;
      const message = "这台发布机没有这期待处理的成片。";
      const code = "delivery_not_waiting";
      emitDeliveryFailure(id, { errorCode: code, reason: message }, `${deliveryKey(relay.accountId, id)}:dismiss_failed`);
      throw Object.assign(new Error(message), { code });
    }
    const waiting = candidates.filter((source) => source.accountId === cfg.accountId);
    store.inTransaction(() => {
      for (const source of waiting) clearWaitingRetry(source, id);
      const { declined } = pullState(cfg.accountId);
      patchPullState(cfg.accountId, { declined: {
        ...declined, [id]: { at: Date.now(), pending: waiting.map(relaySourceIdentity) },
      } });
      emitDeliveryFailure(id, result, `${deliveryKey(cfg.accountId, id)}:declined`);
    }, { immediate: true });
    if (relayRoundAccount === cfg.accountId) {
      if (relayDownloading?.id === id) relayDownloading = null;
      if (relayRound) relayRound.items = relayRound.items.filter((item) => item.id !== id);
    }
    for (const source of waiting) {
      if (offline && !isLocalRelay(source.url)) continue;
      const report = source.sourceKey ? inbox().retry(id) : pullRound(id);
      void report.catch((err) => log(`[relay] 下轮补报 ${id} 拒收（${err.code ?? "relay_error"}）：${err.message}`));
    }
    return result;
  }

  function relayStatusView({ now = Date.now() } = {}) {
    const cfg = relayConfig();
    const st = pullState(cfg.accountId);
    const configured = Boolean(cfg.url && cfg.pullToken);
    const skipped = offline && !isLocalRelay(cfg.url);
    const errAt = st.last_error?.at ?? 0;
    const connection = skipped ? "offline" : !configured ? "not_configured" : st.last_error && errAt >= (st.last_ok_at ?? 0) ? "error" : st.last_ok_at ? "ok" : "never";
    const ownRound = cfg.accountId === relayRoundAccount;
    const d = ownRound ? relayDownloading : null;
    const direct = inbox()?.connection();
    const waiting = new Map();
    for (const source of [cfg, direct].filter(Boolean)) {
      for (const { delivery: { id } } of localRelayRetries(source)) {
        const rec = getDeliveryRecord(source, id);
        if (rec?.state !== "waiting") continue;
        const { at, title, reason, errorCode, action } = rec;
        waiting.set(id, { id, at, title, reason, errorCode, action, ...(source.sourceKey && { route: "direct" }) });
      }
    }
    return {
      ...(skipped ? { offline: true } : {}),
      configured,
      pushConfigured: Boolean(cfg.url && cfg.pushToken),
      url: cfg.url,
      intervalMinutes: cfg.intervalMinutes,
      connection,
      lastPullAt: st.last_ok_at ?? null,
      lastPullAgeMs: st.last_ok_at ? Math.max(0, now - st.last_ok_at) : null,
      lastError: st.last_error ?? null,
      pulling: ownRound && Boolean(relayPulling),
      round: ownRound ? relayRound : null,
      downloading: d ? [{ id: d.id, name: d.name, title: d.title ?? null, received: d.received, total: d.total, percent: d.total ? Math.floor((d.received / d.total) * 100) : 0 }] : [],
      pending: st.pending ?? 0,
      waitingForPublisherUpdateCount: configured && st.waiting_for_update?.url === cfg.url ? st.waiting_for_update.count : 0,
      recent: st.recent ?? [],
      failures: (st.failures ?? []).filter((f) => now - f.at < RELAY_WEEK_MS),
      waiting: [...waiting.values()],
    };
  }

  const handlers = {
    listPlatforms,
    list,
    list_head: list,
    now: () => ({ ...store.statusSnapshot() }),

    "bootstrap": () => overview.buildBootstrap(),

    // 程序版本与后台自动更新（#217）。
    ...createDeliveryHandlers({ makerConnection, state: store.uploadState, uploadQueue, onFailure: emitDeliveryFailure, log }),

    reportPublisherGroups,
    inboxGroupSnapshot: (deviceId) => publisherGroupSnapshot(readConfig().relay?.default_group, deviceId),
    pullInbox: pullSource,
    "inbox.status": inboxStatus,
    "relay.status": () => relayStatusView(),

    "relay.connect": async ({ url, token, push = false, group }) => {
      const clean = String(url ?? "").trim().replace(/\/+$/, "");
      if (offline && !isLocalRelay(clean)) throw offlineError("relay.connect");
      if (!/^https?:\/\/[^\s/]+/.test(clean)) fail("中转地址要以 https:// 开头（本机测试可以用 http://127.0.0.1:端口）");
      const t = String(token ?? "").trim();
      if (!t) fail("缺令牌：把中转给你的令牌填上", "--token <token>");
      const defaultGroup = group?.trim();
      if (group != null && !defaultGroup) fail("默认账号组名不能为空");
      const want = push ? "push" : "pull";
      let warning = null;
      try {
        const r = await ping({ url: clean, token: t });
        if (r.role !== want) fail(`这是${r.role === "push" ? "推送" : "拉取"}令牌，${push ? "制作机要用推送令牌" : "发布机要用拉取令牌"}`);
      } catch (err) {
        if (err.code === "unauthorized" || err.message.startsWith("这是")) fail(err.message);
        warning = `暂时没连上中转（${err.message}），配置已写入，网络通了会自动连`;
      }
      updateConfig({ relay: { url: clean, [push ? "push_token" : "pull_token"]: t, ...(defaultGroup ? { default_group: defaultGroup } : {}) } });
      try {
        chmodSync(paths().configFile, 0o600); // 里面有 token
      } catch {
        /* 非 POSIX */
      }
      log(`[relay] 已连接 ${clean}（${push ? "推送" : "拉取"}）`);
      if (!push) void reportPublisherGroups();
      return { url: clean, role: want, connected: !warning, ...(defaultGroup ? { defaultGroup } : {}), ...(warning ? { warning } : {}), message: warning ?? (push ? "已连接中转，可以送作品了" : "已连接中转，后台会自动拉取（也可以在系统页立刻拉一轮）；成片大的话下载要几分钟，进度在系统页能看到") };
    },

    "relay.disconnect": () => {
      const cfg = readConfig().relay ?? {};
      if (!cfg.url) fail("本来就没有连中转");
      // 只清「怎么连」：地址和两个令牌；拉取间隔等偏好留着，下次接入不用重填。
      updateConfig({ relay: { url: null, pull_token: null, push_token: null } });
      store.patchRelayState({ pending: 0 });
      log(`[relay] 已断开 ${cfg.url}`);
      return { disconnected: true, message: "已断开中转，已经送到的作品不受影响" };
    },

    "relay.pull": () => pullRound(),
    "relay.retry": retryRelayDelivery,
    "relay.dismiss": dismissRelayDelivery,

    "update.status": () => {
      const status = updates.statusView();
      if (offline && !updates.hasLocalUpdateSource()) return { ...status, offline: true };
      const waiting = manualUpdate?.waiting();
      if (waiting) return { ...status, waiting };
      return manualUpdate?.inProgress() ? { ...status, inProgress: true } : status;
    },
    canClaimPublish: () => manualUpdate?.canClaimPublish() ?? true,

    "component.list": () => listComponents(),
    "component.install": ({ name }) => changeComponent(name, "install"),
    "component.remove": ({ name }) => changeComponent(name, "remove"),

    update: async ({ check = false, auto = null, now = false } = {}) => {
      if (auto != null && auto !== "") {
        if (!["on", "off"].includes(String(auto))) fail("自动更新只能是开或关");
        const cfg = updates.setAuto(auto === "on");
        log(`[update] 后台自动更新已${cfg.auto ? "打开" : "关闭"}`);
        return { auto: cfg.auto, intervalHours: cfg.intervalHours, message: cfg.auto ? "后台自动更新：开（空闲时更新，失败自动退回）" : "后台自动更新：关（想更新时在系统页点「现在更新」）" };
      }
      if (offline && !updates.hasLocalUpdateSource()) throw offlineError("update");
      if (check) {
        try {
          return await updates.recordCheck();
        } catch (err) {
          fail(`没能查到最新版本：${err.message}（网络问题，稍后再试）`);
        }
      }
      if (!manualUpdate) fail("这份程序不能自己更新：它不是用安装包装出来的");
      return manualUpdate.request(now);
    },

    "account.list": ({ group } = {}) => {
      // 账号页与总览新鲜度面板共用 overview.listAccountViews 的同一份对象（ACC-overview-02）。
      // TikTok 官方接口的账号带上头像（授权时从 user.info.basic 取得，界面要显示）。
      const stamp = (list) =>
        list.map((a) => {
          const conflict = store.getIdentityConflict(a.id);
          const clock = overview.loginClockOf(a);
          const view = { ...withCheckStatus(a), quota: quotaToday(a), ...(clock ? { loginClock: clock } : {}), ...(conflict ? { identityConflict: conflict.message } : {}) };
          const profile = store.accountProfile(a);
          return profile ? { ...view, avatar_url: profile.avatarUrl } : view;
        });
      if (!group) return { accounts: stamp(overview.listAccountViews()) };
      const g = requireGroup(group);
      const accounts = stamp(overview.listAccountViews({ groupId: g.id }));
      // 添加账号页据此灰掉已接入平台并写出「被谁占用」；同组同平台唯一，所以一个平台最多一人。
      const occupants = Object.fromEntries(
        accounts.map((a) => [a.platform, { accountId: a.id, handle: a.handle, name: a.display_name ?? a.handle }]),
      );
      return { group: { id: g.id, name: g.name }, accounts, occupants };
    },

    /** 一个账号的详情；视频号带登录时长（这次登录已多久、最近几次平均撑多久），数字和系统页同一份。 */
    "account.show": ({ accountId }) => {
      const account = store.getAccount(accountId);
      if (!account) fail(`没有这个账号：${accountId}`, "vk account list");
      const view = { ...withCheckStatus(account), ...(overview.loginClockOf(account) ? { loginClock: overview.loginClockOf(account) } : {}) };
      return { account: view, ...(view.loginClock ? { loginClock: view.loginClock } : {}) };
    },

    /** 视频号每天检查登录的钟点（系统页设置）。 */
    "login.checktime.show": () => ({ time: loginCheckTime(), default: DEFAULT_LOGIN_CHECK_TIME, platforms: [...LOGIN_TRACKED] }),

    "login.checktime.set": ({ time }) => {
      const clock = normaliseClock(time);
      if (!clock) fail(`检查时间要写成 时:分，比如 08:00（收到：${time}）`);
      updateConfig({ login_check: { time: clock } });
      rearmLoginChecker(); // 新的钟点马上生效，不等下一次醒来
      return { time: clock, note: `视频号每天 ${clock} 查一次登录` };
    },

    "work.add": ({ asset, title, source, cuts }) => {
      // 两种形式：<一个文件> = 1 作品 1 成片 1 版本；cuts 数组 = 多支成片、多语言。
      let plan;
      if (cuts) {
        if (asset) fail("work.add：给了 cuts 就不要再给单个素材路径");
        if (!title) fail("多支成片的作品必须有标题");
        plan = { title, source, cuts };
      } else {
        if (!asset) fail("work.add 要么给一个素材路径，要么给 cuts 清单");
        plan = { title: title ?? titleOf(asset), source, cuts: [{ title: title ?? titleOf(asset), versions: [{ language: DEFAULT_LANGUAGE, asset }] }] };
      }
      // 素材必须真在本机：入库一个不存在的路径，到发布那天才报错就晚了。
      const assets = plan.cuts.flatMap((c) => (c?.versions ?? []).map((v) => v?.asset).filter(Boolean));
      const missing = assets.filter((a) => !existsSync(a));
      if (missing.length) fail(`找不到素材：${missing.join("、")}（路径要在本机，可以是视频文件或图片目录）`);
      // 封面（ACC-v3-fid-10）：路径要在本机且是文件；先过清单规则（必须是图片）再查文件在不在。
      const absCover = (o) => (typeof o?.cover === "string" && o.cover ? { cover: resolvePath(o.cover) } : {});
      plan.cuts = plan.cuts.map((c) => ({ ...c, ...absCover(c), versions: (c?.versions ?? []).map((v) => ({ ...v, ...absCover(v), asset: resolvePath(v.asset) })) }));
      checkWorkPlan({ title: plan.title, source: plan.source, cuts: plan.cuts });
      const noCover = [...new Set(plan.cuts.flatMap((c) => [c.cover, ...c.versions.map((v) => v.cover)]).filter(Boolean))].filter((a) => !existsSync(a) || !statSync(a).isFile());
      if (noCover.length) fail(`找不到封面图片：${noCover.join("、")}（路径要在本机）`);
      const { cutIds, refreshed, ...result } = store.upsertWork(plan);
      return readWorkWithCovers((options) => ({ ...result, work: store.showWork(result.id, options) }));
    },

    // work / today / stats 默认只看当前账号组，--group 指定别的组（ACC-v2-group-01）。
    "work.list": ({ group = null } = {}) => {
      const scope = overview.resolveScope(group);
      return { group: scope, works: overview.listWorksInScope(store.listWorks(), scope?.id ?? null) };
    },

    "work.show": ({ workId, group = null }) => {
      const scope = overview.resolveScope(group);
      return readWorkWithCovers((options) => {
        const work = decorateWork(overview.showWorkInScope(workId, scope?.id ?? null, options), scope?.id ?? null);
        const latest = store.latestWorkDelivery(work.id);
        return { group: scope, work: latest?.fromMaker ? { ...work, latestDirectDelivery: latest } : work };
      });
    },

    "work.settle": store.settleWork,
    "work.aiGenerated": ({ workId, ai_generated }) => store.setWorkAiGenerated(workId, ai_generated),

    "today": ({ group = null } = {}) => {
      const groupId = overview.resolveScope(group)?.id ?? null;
      const today = overview.buildToday({ groupId });
      // 等确认的平台稿带 blockers、成片带 missing（ACC-confirm-fb-02/04）：现算，页面只展示。
      const found = store.publishBlockers(today.awaiting.flatMap((w) => w.cuts.flatMap((c) => c.publishes.map((p) => p.publishId))), preflightDraft);
      const slotHeld = store.slotBlocks(Object.keys(found));
      const conn = open();
      return {
        ...today,
        egress: { ...today.egress, notices: egress.view({ groupId }).notices },
        canceled: store.listDroppedPublishes(groupId),
        awaiting: today.awaiting.map((w) => ({
          ...w,
          cuts: w.cuts.map((c) => ({
            ...c,
            publishes: c.publishes.map((p) => {
              const reason = p.state === "pending_confirm" && !p.reconfirmReason ? store.restoredReviewReason(conn, p.publishId, p.platform) : null;
              return {
                ...p,
                blockers: found[p.publishId] ?? [],
                ...(slotHeld[p.publishId] ? { nowBlock: slotHeld[p.publishId] } : {}),
                ...(reason ? { reconfirmReason: reason } : {}),
              };
            }),
            missing: c.cutId ? missingFor(c.cutId, groupId) : [],
          })),
        })),
      };
    },

    "group.list": () => {
      const current = store.currentGroup();
      const defaultId = defaultGroupId(readConfig().relay?.default_group);
      const groups = store.listGroups().map((group) => ({
        ...group,
        ...(group.id === defaultId ? { default: true } : {}),
        accounts: groupAccounts(group.id),
      }));
      return { groups, current: current ? { id: current.id, name: current.name } : null, reportedAt: Date.now() };
    },

    "group.add": ({ name }) => {
      const result = store.addGroup({ name });
      // 「创建并进入」（ACC-groups-02）：新建组必须同时成为当前组，否则页面建完仍停留在
      // “无当前组”，还得再发一次 group.use 才能看到空组——那正是验收要排除的多余一步。
      store.useGroup(result.id);
      const current = { id: result.id, name: result.name };
      if (!result.existed) void reportPublisherGroups();
      return { ...result, current, next: `下一步：vk account add <platform> --name <名字> --group ${result.name}` };
    },

    "group.rename": ({ group, name }) => {
      const target = requireGroup(group);
      const result = store.renameGroup({ id: target.id, name });
      emit({ type: "group.renamed", payload: { groupId: target.id, from: result.previous ?? target.name, to: result.name } });
      if (result.changed) void reportPublisherGroups();
      return result;
    },
    "group.use": ({ group }) => {
      const g = store.useGroup(group);
      return { current: { id: g.id, name: g.name } };
    },

    "channel.bind": ({ openId }) => store.bindChannel("feishu", openId),

    // 往飞书发哪几类。不带参数只返回现在的设置；关掉一类后那一类不再发卡片，确认只能在网页上做。
    "channel.settings": ({ confirm, issue, daily } = {}) => {
      const patch = {};
      for (const [k, v] of Object.entries({ confirm, issue, daily })) if (v !== undefined && v !== null) patch[k] = Boolean(v);
      if (!Object.keys(patch).length) return { kinds: store.getFeishuSettings().kinds };
      const before = store.getFeishuSettings().kinds;
      const next = store.patchFeishuSettings({ kinds: patch });
      emit({ type: "channel.settings_changed", payload: { channel: "feishu", from: before, to: next.kinds }, dedupeKey: `channel.settings_changed:${Date.now()}` });
      return {
        kinds: next.kinds,
        next: next.kinds.confirm ? null : "「要你确认的」不再发飞书：确认只能在网页的「今天」里做，没有人确认，一条都不会发",
      };
    },

    // 断开：删配对，并记成「不用飞书」。飞书里的机器人不动，用户自己决定删不删。
    "channel.unbind": () => {
      const removed = store.unbindChannel("feishu");
      store.patchFeishuSettings({ off: true, testSentAt: null });
      store.patchFeishuDelivery({ failure: null });
      emit({ type: "channel.disconnected", payload: { channel: "feishu", removed: removed.removed }, dedupeKey: `channel.disconnected:${Date.now()}` });
      return { ...removed, next: "已断开；要你确认的只出现在网页的「今天」里" };
    },

    "setup.status": async () => {
      const binding = store.getBinding("feishu");
      // 接入进度是「当前账号组」的进度：账号步骤只数本组账号，否则空组会借用别组的账号显示完成。
      const current = store.currentGroup();
      return setupStatus({
        doctor: doctor ? await doctor() : null,
        accounts: store.listAccounts({ groupId: current?.id ?? null }),
        channel: { bound: Boolean(binding), who: binding?.external_user_id ?? null },
        publishedCount: store.countPublished(),
      });
    },

    "platform.list": () => ({
      platforms: adapters.map((a) => ({
        platform: a.platform,
        publish: a.publish,
        collect: a.collect,
        draft: a.draft,
        visibility: a.visibility,
        requiresQualification: a.requiresQualification,
        // 发布台据此在选素材时提前提示；null = 适配器没声明，页面不猜。
        assetTypes: a.assetTypes ?? null,
        qrLogin: qrLoginCapability(a.adapter),
        ready: a.adapter.ready(),
        // 需要应用凭证的平台（TikTok 官方接口、YouTube）：页面据此决定先填凭证还是直接授权。不含 secret。
        credentials: a.adapter.credentials?.status?.() ?? null,
        ...(a.platform === store.TIKTOK_API && a.adapter.credentials?.plan
          ? { credentialImpact: store.tiktokCredentialImpact() } : {}),
        ...a.adapter.credentials?.builtinOptions?.(),
      })),
    }),

    "account.credentials": ({ platform, clientKey, clientSecret, expectedImpact }) => {
      const adapter = byPlatform.get(platform)?.adapter;
      const credentials = adapter?.credentials;
      if (platform === store.TIKTOK_API && credentials?.plan) {
        const report = (error_code, message) => emit({
          type: "account.credentials_saved", severity: "warn",
          payload: { platform, error_code, message },
        });
        let rotation;
        let plan;
        try {
          plan = credentials.plan({ clientKey, clientSecret });
          if (!plan.changed) return { platform, ...credentials.status(), changed: false };
          const sessions = [...connectSessions].filter(([, session]) => session.platform === platform);
          rotation = store.rotateTikTokCredentials({
            stage: plan.stage,
            isBusy: () => credentials.busy() || sessions.some(([, session]) => !session.error && !session.result),
            expectedImpact,
          });
          for (const [id, session] of sessions) {
            session.superseded = true;
            connectSessions.delete(id);
          }
        } catch (err) {
          const known = typeof err.code === "string" && err.code.startsWith("tiktok_");
          const code = known ? err.code : plan ? "tiktok_credentials_write_failed" : "tiktok_credentials_invalid";
          const message = known || !plan ? err.message : "没能保存 TikTok 应用凭证。请检查发布机的存储后重试。";
          report(code, message);
          throw Object.assign(new Error(message), { code });
        }
        try {
          plan.finish();
        } catch {
          // The staged pair is already active. A later save can carry it forward.
          report("tiktok_credentials_cleanup_failed", "新凭证已启用。发布机暂时无法清理过渡配置。");
        }
        const status = credentials.status();
        emit({ type: "account.credentials_saved", payload: { platform, source: status.source, ...rotation.impact } });
        void reportPublisherGroups();
        return { platform, ...status, changed: true, impact: rotation.impact };
      }
      if (typeof adapter?.credentials?.save !== "function") fail(`${store.platformLabelOf(platform)} 不需要应用凭证：账号直接登录即可`);
      let status;
      try {
        status = adapter.credentials.save({ clientKey, clientSecret });
      } catch (err) {
        // 错误信息里不带凭证本身。
        fail(err.message);
      }
      // 事件与日志只记「谁的凭证被保存了、从哪来」，不记 key / secret。
      emit({ type: "account.credentials_saved", payload: { platform, source: status.source } });
      log(`[credentials] ${platform} 应用凭证已保存`);
      return { platform, ...status };
    },

    "account.add": ({ platform, name, handle, credentialRef, group }) => {
      // 命令层 args 已把 group 标成必填；这里再挡一次，直接调 handler 的调用方也不能绕过。
      if (!group) fail("接入账号要先选账号组：先建一个账号组，或在已有的组里接入", "vk group add <名字>");
      const g = requireGroup(group);
      const shown = store.accountName(name);
      const result = store.addAccount({
        platform,
        handle,
        displayName: shown,
        credentialRef: credentialRef ?? null,
        groupId: g.id,
      });
      if (!result.existed) void reportPublisherGroups();
      return {
        ...result,
        group: { id: g.id, name: g.name },
        next: result.existed ? null : loginHint(platform, result.id, qrLoginCapability(byPlatform.get(platform)?.adapter)),
      };
    },

    "account.remove": ({ accountId }) => {
      const result = store.removeAccount(accountId);
      void reportPublisherGroups();
      return result;
    },

    "account.rename": ({ accountId, name }) => {
      const result = store.renameAccount(accountId, name);
      if (result.changed) {
        emit({ type: "account.renamed", payload: { accountId, from: result.previous, to: result.name } });
        void reportPublisherGroups();
      }
      return result;
    },

    "account.mode": ({ accountId, mode }) => store.setAccountMode(accountId, mode),

    /**
     * TikTok 官方接口授权（Login Kit for Desktop）。授权要在本机起临时端口、等人在浏览器里点同意，
     * 一次 HTTP 请求等不了那么久，所以分两段：
     *   · 第一次调用：起授权会话，立刻返回 { state: "waiting", url }，由 CLI 打开/打印链接；
     *   · 之后再调（同一账号）：最多等 timeoutMs，等到完成返回 { state: "connected", 昵称, 头像 }。
     * 会话、PKCE、state、端口都在适配器里；这里只负责把结果落到账号行（credential_ref + 昵称）。
     */
    "account.connect": async ({ accountId, timeoutMs = null }) => {
      const account = store.getAccount(accountId);
      if (!account) fail(`没有这个账号：${accountId}`);
      const adapter = byPlatform.get(account.platform)?.adapter;
      if (typeof adapter?.connect !== "function") {
        fail(`${store.platformLabelOf(account.platform)} 账号不需要这种授权，在系统页点「重新登录」`, `vk account reauth ${accountId}`);
      }
      let session = connectSessions.get(accountId);
      const fresh = !session;
      if (fresh) {
        session = { platform: account.platform, startedAt: Date.now(), url: null, result: null, error: null };
        const urlReady = new Promise((resolve) => (session.resolveUrl = resolve));
        session.done = Promise.resolve()
          .then(() => adapter.connect({ accountId, onUrl: (url, details) => {
            session.url = url;
            if (account.platform === "youtube" && details?.builtinUnverified) {
              session.authorizationHint = "Google 还在审核 Hifabu，授权页会先提示未验证，点「高级」再点「继续前往 Hifabu」就行。";
            }
            session.resolveUrl();
          } }))
          .then(
            (result) => { session.result = result; },
            (error) => { session.error = error; },
          )
          .finally(() => session.resolveUrl());
        connectSessions.set(accountId, session);
        await urlReady; // 拿到链接（或这次授权在起步就失败）再返回
      } else if (timeoutMs !== 0) {
        await Promise.race([session.done, new Promise((r) => setTimeout(r, Math.min(Math.max(timeoutMs ?? 20000, 0), 60000)))]);
      }
      if (session.superseded) fail(account.platform === store.TIKTOK_API
        ? "TikTok 应用凭证已更换，请重新授权。"
        : "这次 YouTube 授权已被 Hifabu 的授权替换。请重新授权。");
      if (session.error) {
        connectSessions.delete(accountId);
        throw session.error;
      }
      if (session.result) {
        connectSessions.delete(accountId);
        const r = session.result;
        const saved = store.applyAccountConnection({ accountId, credentialRef: r.credentialRef, displayName: r.displayName, expiresAt: r.expiresAt });
        await notifyLogin(accountId);
        if (saved.displayName !== account.display_name || account.state === "expired") void reportPublisherGroups();
        log(`[connect] ${account.platform} ${accountId} 授权完成`);
        return { accountId, state: "connected", displayName: r.displayName, avatarUrl: r.avatarUrl, ...(account.platform === "youtube" ? { platform: "youtube" } : {}) };
      }
      return {
        accountId,
        state: "waiting",
        url: session.url,
        ...(account.platform === "youtube" ? { platform: "youtube" } : {}),
        ...(session.authorizationHint ? { authorizationHint: session.authorizationHint } : {}),
        next: account.platform === "youtube"
          ? "在浏览器里打开这个链接，用你的 Google 账号登录并同意；完成后这条命令会显示频道名"
          : "在浏览器里打开这个链接，用 TikTok 登录并同意；完成后这条命令会显示头像和昵称",
      };
    },

    "account.youtube.use-builtin": ({ accountId, confirmed }) => {
      if (offline) throw offlineError("account.youtube.use-builtin");
      if (confirmed !== true) fail("请先确认：这台发布机上用自己的 Google 项目接入的 YouTube 账号都需要重新授权。");
      const account = store.getAccount(accountId);
      if (account?.platform !== "youtube") fail("请选择一个 YouTube 账号");
      const credentials = byPlatform.get("youtube")?.adapter.credentials;
      if (!credentials?.useBuiltin) fail("这台发布机没有装好 YouTube 授权组件");
      const accounts = store.listAccounts().filter((row) => row.platform === "youtube");
      const sessions = accounts.map(({ id }) => [id, connectSessions.get(id)]).filter(([, session]) => session);
      const changingSource = credentials.status().source !== "builtin";
      if (changingSource && sessions.some(([, session]) => !session.error && !session.result)) {
        fail("还有 YouTube 授权在进行。完成授权或等它超时后再切换。");
      }
      const affected = accounts.filter((row) => row.credential_ref && !credentials.usesBuiltinToken(row.credential_ref));
      if (credentials.useBuiltin()) {
        if (changingSource) {
          for (const [id, session] of sessions) {
            session.superseded = true;
            connectSessions.delete(id);
          }
        }
        for (const row of affected) {
          // 旧令牌由原来的应用签发。先断开引用，避免账号检查继续使用它。
          store.recordAccountHealth(row.id, { state: "expired", credential_ref: null });
        }
        void reportPublisherGroups();
      }
      return handlers["account.connect"]({ accountId });
    },

    /** creator_info：账号现在能选的隐私级别、三个开关是否允许、最长时长。选项只来自 TikTok，不在代码里写死。 */
    "account.creator": async ({ accountId }) => {
      const account = store.getAccount(accountId);
      if (!account) fail(`没有这个账号：${accountId}`);
      const adapter = byPlatform.get(account.platform)?.adapter;
      if (typeof adapter?.creatorInfo !== "function") fail("这个账号不是 TikTok 官方接口账号，没有创作者设置可查");
      return { accountId, ...(await adapter.creatorInfo({ accountId })) };
    },

    /**
     * Reauth cannot be completed from a phone — a scan needs a screen. So this command starts the
     * flow where it can start, and otherwise says plainly where the person has to go.
     */
    "account.reauth": ({ accountId }) => {
      const account = store.getAccount(accountId);
      if (!account) fail(`没有这个账号：${accountId}`);
      const adapter = byPlatform.get(account.platform);
      if (!adapter) fail(`没有 ${account.platform} 适配器：这个平台的组件没装好`, `packages/adapter-${account.platform}`);
      const qrLogin = qrLoginCapability(adapter.adapter);
      if (qrLogin) return { accountId, started: false, next: loginHint(account.platform, accountId, qrLogin) };
      if (account.platform === "bilibili") {
        return { accountId, started: false, next: `在电脑上运行：biliup -u ${account.credential_ref ?? "<cookies.json>"} login，选「浏览器登录」` };
      }
      if (account.platform === "tiktok-api" || account.platform === "youtube") {
        return { accountId, started: false, next: loginHint(account.platform, accountId) };
      }
      return { accountId, started: false, next: `打开本机浏览器登录 ${account.platform} ${account.display_name || store.handleLabel(account.handle)}，完成后运行 vk account mode ${accountId} auto` };
    },

    /**
     * 创建发布：先做全部本地校验，再（有 check() 的账号）真实检查一次登录，最后才写行。
     * 没有任何适配器带 check() 时保持同步返回；否则返回 Promise（daemon / CLI 都会 await）。
     */
    "publish.create": (args) => {
      const plan = planPublish(args);
      if (plan.result) return plan.result;
      const checkable = plan.accounts.filter((a) => typeof byPlatform.get(a.platform)?.adapter?.check === "function");
      if (!checkable.length) return plan.commit();
      return verifyLogins(checkable).then((extra) => plan.commit(extra));
    },

    /**
     * 按成片生成平台稿（发布方案的最小形式，ACC-v2-plan-01/02/03、ACC-v2-copy-02）。
     * 不给 --accounts：当前账号组（或 --group）里所有已接入平台的账号各一条，状态一律待确认。
     * 每条要么建出来，要么跳过（已有）、要么拒绝（说明原因）——没有静默丢掉的账号。
     */
    "plan.apply": ({ cutId, accounts = null, group = null, fromRelay = false, targetPlatforms = null, publishTimes }) => {
      const conn = open();
      const cut = conn.prepare("SELECT * FROM cut WHERE id = ?").get(cutId);
      if (!cut) fail(`没有这支成片：${cutId}（到作品页看有哪些成片）`);
      const version = planVersion(cut.id);
      if (!version) fail(`成片「${cut.title}」没有语言版本，没有素材可发：先把素材补进作品`);
      const scope = group ? requireGroup(group) : store.currentGroup();
      const planKind = assetSetOf(version.asset_path).kind;
      const planRow = targetPlatforms ? null : groupPlanRow(scope, planKind, version.language);

      const requestedTimes = Object.entries(publishTimes ?? {});
      const groupAccounts = store.listAccounts({ groupId: scope?.id ?? null, includeRemoved: requestedTimes.length > 0 });
      const pool = groupAccounts.filter((account) => account.removed_at == null);
      let targets;
      if (accounts != null) {
        const refs = [...new Set((Array.isArray(accounts) ? accounts : String(accounts).split(",")).map((x) => String(x).trim()).filter(Boolean))];
        if (!refs.length) fail("没有选账号：写账号 id，或这个组里的平台名（如 bilibili）");
        targets = refs.map(
          (ref) =>
            pool.find((a) => a.id === ref) ??
            pool.find((a) => store.copyPlatformOf(a.platform) === store.copyPlatformOf(ref)) ??
            fail(`${scope ? `账号组「${scope.name}」里` : ""}没有账号「${ref}」（写账号 id，或这个组里的平台名；账号列表在系统页）`),
        );
        targets = [...new Map(targets.map((a) => [a.id, a])).values()];
      } else {
        targets = pool;
        if (!targets.length) fail(`${scope ? `账号组「${scope.name}」里` : ""}还没有账号：先到系统页接入账号`);
        // 发布方案（ACC-v2-sys-08）：存过方案的组按方案挑平台；没存过就是默认方案（所有账号）。
        if (targetPlatforms) {
          targets = targets.filter((account) => targetPlatforms.includes(store.copyPlatformOf(account.platform)));
        } else if (planRow) {
          targets = targets.filter((a) => planModel.rowCovers(planRow, a));
          if (!targets.length && !requestedTimes.length) fail(`发布方案「${planModel.rowLabel(planRow)}」发到 ${planRow.platforms.join("、")}，但${scope ? `账号组「${scope.name}」里` : "这里"}还没有这些平台的账号：到系统页改发布方案，或先接入账号`);
        }
      }

      const versionCopy = (() => {
        try {
          return JSON.parse(version.meta_json ?? "null")?.copy ?? null;
        } catch {
          return null;
        }
      })();
      const kind = assetSetOf(version.asset_path).kind;
      const now = Date.now();
      const language = version.language;
      const view = { cutId: cut.id, cutTitle: cut.title, workId: cut.work_id, language, group: scope ? { id: scope.id, name: scope.name } : null };
      const created = [];
      const skipped = [];
      const rejected = [];
      const who = (a) => ({ accountId: a.id, platform: a.platform, handle: a.handle });
      // 建议时间：从现在起离「一分钟后」最近、守平台规则（每日上限、最小间隔）的时间。
      const wanted = now + 60e3 + (accounts == null && planRow ? planRow.delayDays * 86400e3 : 0);

      // 对去向变更已处理完的成片取一次快照，之后只把本次生成的稿记为新稿。
      const existingByAccount = new Map(conn.prepare(
        "SELECT id, state, scheduled_at, requested_at, time_source, account_id FROM publish WHERE cut_id = ?",
      ).all(cut.id).map((row) => [row.account_id, row]));
      const outcomes = new Map();
      for (const account of targets) {
        const requestedAt = publishTimes?.[store.copyPlatformOf(account.platform)];
        const existing = existingByAccount.get(account.id);
        if (existing) {
          skipped.push({ ...who(account), publishId: existing.id, state: existing.state, reason: "已经有这支成片的平台稿" });
          continue;
        }
        // 文案超限、账号没登录或登录过期不再挡住生成：平台稿照常建成待确认，问题在读取时现算（ACC-confirm-fb-01/02）。
        // 仍不生成的只有三种：没有适配器、平台发不了这种成片、账号近期排满。
        const ownCopy = ownCopyOf(versionCopy, account.platform);
        const requestedMs = requestedAt == null ? null : Date.parse(requestedAt);
        const placed = placement(account, { kind, now, wanted, requestedAt: requestedMs });
        if (placed.reject) {
          rejected.push({ ...who(account), reason: placed.reject });
          if (requestedAt != null) outcomes.set(account.id, { result: "not_created", suggestedAt: null, reason: placed.reject });
          continue;
        }
        const suggestedAt = placed.suggestedAt;
        const overrides = Object.keys(ownCopy).length ? { copy: ownCopy } : null;
        const made = store.createPublish({ workId: cut.work_id, accountId: account.id, cutId: cut.id, versionId: version.id, scheduledAt: suggestedAt, requestedAt: requestedMs, overrides, fromRelay });
        const scheduleReason = {
          too_soon: "离收到投递不足一分钟，或时间已过",
          daily_cap: "达到账号每日上限",
          min_gap: "和其他平台稿的间隔不足",
        };
        if (requestedAt != null) outcomes.set(account.id, {
          suggestedAt, result: suggestedAt === requestedMs ? "on_time" : "shifted", reason: scheduleReason[placed.scheduleReason] ?? "按指定时间排",
        });
        const shown = store.effectiveCopy({ overrides: overrides ? JSON.stringify(overrides) : null, versionMeta: version.meta_json, cutTitle: cut.title });
        created.push({
          ...who(account),
          publishId: made.id,
          state: made.state,
          suggestedAt,
          title: shown.title,
          body: shown.body,
          tags: shown.tags,
          empty: [...(shown.body ? [] : ["body"]), ...(shown.tags.length ? [] : ["tags"])],
          blockers: store.publishBlockers([made.id], preflightDraft)[made.id] ?? [],
        });
      }
      const schedule = requestedTimes.flatMap(([platform, requestedAt]) => {
        const relevant = groupAccounts.filter((account) =>
          store.copyPlatformOf(account.platform) === platform && (account.removed_at == null || existingByAccount.has(account.id)));
        const notCreated = { suggestedAt: null, result: "not_created" };
        if (!relevant.length) {
          return [{ platform, accountId: null, requestedAt, ...notCreated, reason: "账号组里没有这个平台的账号" }];
        }
        return relevant.map((account) => {
          const entry = { ...who(account), requestedAt };
          const existing = existingByAccount.get(account.id);
          if (existing) {
            const suggestedAt = timeUnset(existing) ? null : store.suggestedSchedule({ ...existing, platform: account.platform }, now).at;
            const reason = "已经有平台稿，这次指定的时间未采用" + (suggestedAt != null ? "" : existing.scheduled_at == null ? "；原稿没有排期时间" : "；原稿还没定时间");
            return { ...entry, suggestedAt, timeSource: timeSourceOf(existing), result: "kept", reason };
          }
          return { ...entry, ...(outcomes.get(account.id) ?? { ...notCreated, reason: "发布方案没有选中这个平台的账号" }) };
        });
      });
      log(`[handlers] plan.apply ${cut.id}：建 ${created.length}、跳过 ${skipped.length}、拒绝 ${rejected.length}`);
      return {
        ...view,
        created,
        skipped,
        rejected,
        ...(schedule.length ? { schedule } : {}),
        next: created.length ? `确认后才会发：vk publish approve --cut ${cut.id}（TikTok 官方接口用 vk publish approve --publish <id>）` : null,
      };
    },

    /** 发布方案（ACC-v2-sys-08）：当前账号组的方案行 + 组里已接入的平台 + 生效的平台规则。 */
    "plan.show": ({ group = null } = {}) => planView(group ? requireGroup(group) : store.currentGroup()),

    "plan.set": ({ kind = "*", language = "*", platforms = null, delayDays = 0, remove = false, group = null }) => {
      const scope = group ? requireGroup(group) : (store.currentGroup() ?? fail("还没有账号组：先到系统页建一个", "vk group add <名字>"));
      if (!planModel.PLAN_KINDS.includes(kind)) fail(`成片类型只能是 video、image 或 *，收到：${kind}`);
      const lang = String(language).trim() || "*";
      const current = planModel.normalizeRows(store.getGroupPlan(scope.id) ?? [planModel.DEFAULT_ROW]);
      const same = (r) => r.kind === kind && r.language === lang;
      if (remove) {
        if (!current.some(same)) fail(`发布方案里没有「${planModel.rowLabel({ kind, language: lang })}」这一行`);
        const next = current.filter((r) => !same(r));
        if (!next.length) fail("方案至少要留一行：不想要自定义方案就恢复默认方案", "vk plan reset");
        store.setGroupPlan(scope.id, next);
        return planView(scope);
      }
      const list = [...new Set((Array.isArray(platforms) ? platforms : String(platforms ?? "").split(",")).map((x) => String(x).trim()).filter(Boolean))];
      if (!list.length) fail("要发到哪些平台？写平台名，如 bilibili、xiaohongshu（系统页能看到已安装的）");
      for (const p of list) if (!knownPlatforms().includes(p)) fail(`没有 ${p} 适配器（已安装：${knownPlatforms().join("、")}）`);
      if (!Number.isInteger(delayDays) || delayDays < 0 || delayDays > planModel.MAX_DELAY_DAYS) fail(`节奏的天数要是 0 到 ${planModel.MAX_DELAY_DAYS} 的整数`);
      const row = { kind, language: lang, platforms: list, delayDays };
      const at = current.findIndex(same);
      store.setGroupPlan(scope.id, at < 0 ? [...current, row] : current.map((r, i) => (i === at ? row : r)));
      log(`[handlers] plan.set ${scope.name}：${planModel.rowLabel(row)} → ${list.join(",")}`);
      return planView(scope);
    },

    "plan.reset": ({ group = null } = {}) => {
      const scope = group ? requireGroup(group) : (store.currentGroup() ?? fail("还没有账号组：先到系统页建一个"));
      store.setGroupPlan(scope.id, null);
      return planView(scope);
    },

    /** 发布机：心跳 + 排着要发 / 正在发 / 等你确认，数字与「今天」同源（buildToday）。 */
    "machine.status": ({ group = null } = {}) => {
      const g = group ? requireGroup(group) : store.currentGroup();
      const today = overview.buildToday({ groupId: g?.id ?? null });
      const running = today.scheduled.filter((r) => r.state !== "queued");
      const queued = today.scheduled.filter((r) => r.state === "queued");
      const heartbeatAt = store.lastHeartbeat();
      const now = Date.now();
      const direct = inboxStatus();
      return {
        group: g ? { id: g.id, name: g.name } : null,
        // 设备名：用户起的名字（config.json 的 device.name）；没起名就叫「发布机」，不把主机名 xxx.local 露给人看（ACC-v3-fid-11）。
        name: deviceName(),
        heartbeatAt,
        heartbeatAgeMs: heartbeatAt ? Math.max(0, now - heartbeatAt) : null,
        online: heartbeatAt != null && now - heartbeatAt < HEARTBEAT_STALE_MS,
        inbox: { receiving: direct.receiving, otherComputers: direct.addresses.length > 1, error: direct.error },
        queued: { count: queued.length, nextAt: queued.find((r) => r.scheduledAt != null)?.scheduledAt ?? null },
        running: { count: running.length },
        awaiting: { count: today.awaiting.reduce((n, w) => n + w.cuts.reduce((m, c) => m + c.publishes.length, 0), 0) },
        // 出口位置（侧栏底部一行读它）：国家城市 + IP；暂停的账号数。
        egress: egressSummary(g?.id ?? null),
      };
    },

    /** 出口位置：线路、IP 库状态、每个账号的判断（系统页「设备」和 hifabu egress 读同一份）。 */
    "egress.status": ({ group = null, accountId = null } = {}) => egress.view({ groupId: (group ? requireGroup(group) : store.currentGroup())?.id ?? null, accountId }),

    "egress.recheck": async ({ group = null } = {}) => {
      try {
        await egress.probeNow();
      } catch (err) {
        emit({ type: "egress.probe_failed", severity: "warn", payload: { code: "egress_probe_failed", message: err.message }, dedupeKey: `egress.probe_failed:manual:${Date.now()}` });
        fail(`没能探测出口位置：${err.message}`);
      }
      return egress.view({ groupId: (group ? requireGroup(group) : store.currentGroup())?.id ?? null });
    },

    "egress.geodb": ({ group = null } = {}) => {
      const started = egress.startGeoDbDownload({ log: (m) => console.error(m) });
      return { started, alreadyRunning: !started, ...egress.view({ groupId: (group ? requireGroup(group) : store.currentGroup())?.id ?? null }) };
    },

    "egress.accept": ({ group = null, accountId = null, line = null, confirm = false, confirmationCode = null } = {}) => {
      const g = group ? requireGroup(group) : store.currentGroup();
      const done = egress.acceptNewPlace({ groupId: g?.id ?? null, accountId, line, confirm, confirmationCode });
      return { ...done, ...egress.view({ groupId: g?.id ?? null }) };
    },

    "egress.wait": ({ group = null, accountId = null } = {}) => {
      const g = group ? requireGroup(group) : store.currentGroup();
      const done = egress.waitForRecheck({ groupId: g?.id ?? null, accountId });
      return { ...done, ...egress.view({ groupId: g?.id ?? null }) };
    },

    "approval.link": ({ publishId }) => {
      const row = store.getPublish(publishId);
      if (!row) fail(`没有这条发布：${publishId}`);
      return { publishId, url: approvalLink(publishId), path: approvalPath(publishId), state: row.state };
    },

    "approval.apply": ({ token, decision }) => applyApproval(token, decision, { actor: "cli" }),

    "publish.retry": (args) => retryPublish(args),

    "publish.drop": (args) => {
      const result = store.dropPublish(args);
      retryReady.delete(args.publishId);
      return result;
    },

    "publish.restore": (args) => store.restorePublish(args, preflightDraft),

    "publish.ack": store.ackPublish,

    "publish.markEdited": store.markPublishEdited,

    "publish.discardEdit": store.discardPublishEdit,

    /**
     * private_then_public 的放行动作。v0.1 只改本地状态并留痕；适配器侧改可见性在
     * followup 核实器落地后接上（ARCHITECTURE §4.2），这里不假装已经改到平台。
     */
    "publish.release": ({ publishId }) => {
      const row = store.getPublish(publishId);
      if (!row) fail(`没有这条发布：${publishId}`);
      if (row.state !== "published_limited") fail(`${store.publishStateMessage(row)}，只有待放行的私享稿可以放行公开`);
      transitionPublish(publishId, "published", { reason: "released_by_operator", patch: { visibility: "public" } });
      open().prepare("UPDATE followup SET state='waived', done_at=? WHERE publish_id=? AND kind='set_visibility_public' AND state='open'").run(Date.now(), publishId);
      return { publishId, state: "published", note: "本地状态已放行；平台侧可见性核实待 followup 核实器" };
    },

    "publish.confirm": ({ publishId, url }) => {
      const row = store.getPublish(publishId);
      if (!row) fail(`没有这条发布：${publishId}`);
      if (["published", "published_limited"].includes(row.state)) {
        publishLink(url);
        return { publishId, state: row.state, already: true, message: "这条已经确认发出过了" };
      }
      if (!["notify_pending", "draft_pending"].includes(row.state)) fail(`${store.publishStateMessage(row)}，不需要确认发出`);
      return recordConfirmed(row, { url: publishLink(url) });
    },

    // 发布前人确认（#146）：写库都在 store.mjs，这里只是把命令接上。
    "publish.approve": ({ cutId = null, publishId = null, when = "scheduled", seen = null, at = null, time = null, timeZone = null }) => withTikTokReconfirmation(publishId, () => {
      const chosen = resolveChosenTime({ at, time, timeZone });
      const result = store.approvePublishes({ cutId, publishId, when, seen, ...chosen }, preflightDraft);
      afterPublishWrite("提前上传排队", () => releaseNativeSchedule(result));
      if (!result.already) afterPublishWrite("确认后的登录检查", () => checkLoginOnConfirm(result));
      return result;
    }),

    // 改内容（ACC-v3-edit-*）：通用文案、各平台单独写的字段、按时间发的时间，一次提交、带 rev。
    "cut.edit": ({ cutId, rev, language = null, generic = null, platforms = null }) => store.editCut({ cutId, rev, language, generic, platforms }),

    "publish.now": ({ publishId }) => withTikTokReconfirmation(publishId, () => {
      const result = store.publishNow({ publishId }, preflightDraft);
      afterPublishWrite("确认后的登录检查", () => checkLoginOnConfirm({ approved: [result] }));
      return result;
    }),

    "publish.manual": ({ publishId }) => store.publishManual({ publishId }),

    "publish.skip": store.skipPublish,

    "publish.unskip": store.unskipPublish,

    "publish.edit": (args) => {
      const { publishId, at, visibility } = args;
      // 时间要先过平台规则（每日上限、最小间隔）。状态不对、过去的时间等错误仍由 store 报，保持原来的措辞。
      if (at != null && Number.isInteger(at) && at > Date.now()) {
        const row = store.getPublish(publishId);
        if (row && (store.CONFIRMABLE_STATES.includes(row.state) || (visibility != null && row.platform === "youtube" && row.state === "queued"))) assertPlanSlot(row, at);
      }
      return store.editPublish(args);
    },

    "collect.now": ({ publishId = null, platform = null }) => {
      const conn = open();
      const publish = publishId && store.getPublish(publishId);
      if (publishId && !publish) fail(`没有这条发布：${publishId}`);
      const accounts = publish ? [store.getAccount(publish.account_id)].filter(Boolean)
        : store.listAccounts().filter((account) => !platform || account.platform === platform);
      const canList = store.postStorageReady(conn);
      const latestPublished = conn.prepare(
        `SELECT id FROM publish WHERE account_id=? AND state IN ('published','published_limited') ORDER BY updated_at DESC LIMIT 1`,
      );
      const targets = [];
      const skipped = [];
      let hasPublished = false;
      for (const account of accounts) {
        const supportsList = canList && Object.hasOwn(listPlatforms, account.platform);
        const latest = publish ?? latestPublished.get(account.id);
        hasPublished ||= Boolean(latest);
        if (!supportsList && byPlatform.get(account.platform)?.collect === "none") continue;
        if (publish && !["published", "published_limited"].includes(publish.state)) fail(`${store.publishStateMessage(publish)}，没有指标可采`);
        if (supportsList) {
          const result = ["ok", "expiring"].includes(account.state) && !account.is_manual
            ? queueListNow(account, collectNow())
            : { message: account.state === "expired" ? "登录过期了，重新登录后再取数据" : "这个账号已暂停自动采集" };
          if (result.runId) targets.push({ accountId: account.id, publishId: latest?.id ?? null, runId: result.runId });
          else skipped.push({ accountId: account.id, ...result });
        } else if (latest) {
          const runId = queueCollect(latest.id, account.id);
          conn.prepare("UPDATE run SET run_after=NULL WHERE id=? AND state='queued'").run(runId);
          targets.push({ publishId: latest.id, runId });
        }
      }
      if (!targets.length && !skipped.length && !hasPublished && byPlatform.get(platform)?.collect !== "none") fail("没有已发布的作品可以采集");
      const message = skipped.map((account) => account.message).join("；");
      return { queued: targets.length, targets, ...(skipped.length ? { skipped, message } : {}) };
    },

    ...createSampleHandlers({ ...samples, byPlatform, offline, now: collectNow, log }),

    "collect.status": ({ group = null } = {}) => {
      const scope = overview.resolveScope(group);
      const conn = open();
      const havePosts = store.postStorageReady(conn);
      const now = collectNow();
      const latestBackfill = conn.prepare(
        `SELECT state, run_after AS runAfter, last_error AS message FROM run WHERE lane=? AND kind='list' AND target_type=?
          ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      );
      const countRecent = havePosts && conn.prepare("SELECT COUNT(*) AS posts FROM post WHERE account_id=? AND published_at>=? AND gone_at IS NULL");
      const accounts = store.listAccounts({ groupId: scope?.id }).map((account) => {
        const { id, platform, state, last_collected_at: lastCollectedAt, paused_until, pause_reason } = account;
        const day = store.collectBudgetDay(platform, now);
        const { listSessions, ...budget } = store.collectUsage(id, day);
        const listSessionLimit = dailyListSessions(platform);
        const run = latestBackfill.get(id, LIST_DEEP);
        const backfill = Object.hasOwn(listPlatforms, platform)
          ? { state: run?.state ?? "pending", posts: countRecent ? countRecent.get(id, now - 90 * DAILY_MS).posts : 0,
            runAfter: run?.state === "queued" ? run.runAfter : null, message: run?.message ?? null }
          : null;
        return {
          accountId: id, platform, state, lastCollectedAt, backfill,
          pausedUntil: paused_until > now ? paused_until : null, pauseReason: paused_until > now ? pause_reason : null,
          budget: { day, ...budget, sessionLimit: DAILY_COLLECT_SESSIONS, pageLimit: dailyCollectPages(platform),
            ...(listSessionLimit != null && { listSessions, listSessionLimit,
              blocked: collectQuotaBlock(platform, "list", { ...budget, listSessions }) }),
          },
        };
      });
      return { group: scope, accounts };
    },

    "stats.daily": ({ group = null, account = null, days = 28, metric = "fans_delta" } = {}) => {
      const scope = overview.resolveScope(group);
      return { group: scope, ...store.dailyStats({ groupId: scope?.id, accountId: account, days, metric, now: collectNow() }) };
    },

    "stats.posts": ({ group = null, account = null, days = 90 } = {}) => {
      if (!Number.isSafeInteger(days) || days <= 0) fail("天数必须是大于零的整数");
      const scope = overview.resolveScope(group);
      const conn = open();
      if (!store.postStorageReady(conn)) return { group: scope, rows: [], migrationWarning: store.postMigrationWarning(conn) };
      const rows = conn.prepare(
        `SELECT p.id, p.account_id AS accountId, a.platform, p.external_id AS externalId, p.url, p.title,
                p.published_at AS publishedAt, p.duration_s AS durationS, p.cover_url AS coverUrl, p.publish_id AS publishId,
                p.last_checked_at AS lastCheckedAt, p.gone_at AS goneAt, a.state AS accountState, a.last_collected_at AS lastCollectedAt,
                s.captured_at AS capturedAt, s.source, s.status, s.metrics_json
           FROM post p JOIN account a ON a.id=p.account_id
           LEFT JOIN post_snapshot s ON s.id=(SELECT ps.id FROM post_snapshot ps WHERE ps.post_id=p.id ORDER BY ps.captured_at DESC LIMIT 1)
          WHERE p.published_at>=? AND (? IS NULL OR a.group_id=?) AND (? IS NULL OR p.account_id=?)
          ORDER BY p.published_at DESC, p.id`,
      ).all(collectNow() - Math.max(days, RANK_WINDOW_DAYS) * DAILY_MS, scope?.id ?? null, scope?.id ?? null, account, account);
      const parsed = rows.map(({ capturedAt, source, status, metrics_json, ...row }) => ({
        ...row, latest: capturedAt == null ? null : { capturedAt, source, status, metrics: JSON.parse(metrics_json) },
      }));
      // 名次在同账号最近 90 天里排，和查询的天数无关（ACC-bi-02）。
      const rankFrom = collectNow() - RANK_WINDOW_DAYS * DAILY_MS;
      const ranks = rankPosts(parsed.filter((r) => r.latest && r.publishedAt >= rankFrom)
        .map((r) => ({ id: r.id, accountId: r.accountId, values: postValues(r.latest.metrics) })));
      const from = collectNow() - days * DAILY_MS;
      return { group: scope, rows: parsed.filter((r) => r.publishedAt >= from).map((row) => {
        if (!row.latest) return row;
        return { ...row, ratios: postRatios(row.latest.metrics), ranks: ranks.get(row.id) ?? {} };
      }) };
    },

    "stats.post": ({ id } = {}) => {
      if (!id) fail("要给作品 id", "hifabu stats post <作品 id>");
      const conn = open();
      if (!store.postStorageReady(conn)) fail(store.postMigrationWarning(conn) ?? "账号作品表还没有初始化");
      const found = store.postDetailView(id, collectNow());
      if (!found) fail(`没有这条作品：${id}`, "hifabu stats posts");
      return found;
    },

    "stats.works": ({ range = "all", publishId = null, group = null }) => {
      const g = overview.resolveScope(group);
      const rows = overview.statsWithBaseline(store.listStats({ range, publishId, groupId: g?.id ?? null }));
      const sole = store.soleCutTitles(rows.filter((r) => !r.cutTitle).map((r) => r.workId));
      const warning = store.postMigrationWarning();
      return {
        group: g,
        rows: rows.map((r) => (r.cutTitle || !sole.has(r.workId) ? r : { ...r, cutTitle: sole.get(r.workId) })),
        ...(warning ? { migrationWarning: warning } : {}),
      };
    },

    "stats.feedback": (args) => {
      const options = feedbackOptions(args);
      const scope = overview.resolveScope(options.group ?? null);
      // 不指定账号组时看当前组里从 Hifabu 发的期；指定了就连历史作品一起看。
      const { posts, accounts, works } = store.feedbackRecords({ groupId: scope?.id ?? null, publishedOnly: !options.group, days: options.days });
      return {
        asOf: Date.now(), source: "local",
        ...((options.detail || options.comments) && { notice: "本机还没有采集逐秒留存、流量来源和评论。" }),
        ...buildFeedback({ posts, accounts, deliveries: works, options }),
      };
    },

    "stats.series": ({ publishId }) => ({ publishId, points: store.seriesFor({ publishId }) }),

    // 给了 from / to 就是日历的取数（ACC-v3-cal-08）：只取可见范围、只限当前组，
    // 连同「天 × 平台」额度一起返回，额度的上限与排期用同一条 planRules。
    "publish.list": ({ state = null, platform = null, limit = 100, from = null, to = null, group = null }) => {
      if (from == null && to == null) return { rows: store.listPublishes({ state, platform, limit }) };
      if (from == null || to == null) fail("看日历要同时给开始和结束日期", "vk publish list --from <日期> --to <日期>");
      const g = group ? requireGroup(group) : store.currentGroup();
      const groupId = g?.id ?? null;
      const rows = store.listCalendarPublishes({ from, to, groupId }).filter((r) => (!state || r.state === state) && (!platform || r.platform === platform));
      const keep = (r) => (!state || r.state === state) && (!platform || r.platform === platform);
      return { group: g ? { id: g.id, name: g.name } : null, from, to, rows: calendarRows(rows, groupId, keep), quota: dayUsage({ from, to, groupId }) };
    },

    // 排期投影与撞车都在 core 里算（schedule.mjs），Web 与 CLI 只读结果。
    "schedule.list": ({ group = null, from = null, to = null }) => listSchedule({ group, from, to }),

    "schedule.move": ({ workId, at, force = false }) => moveSchedule({ workId, at, force }),

    "schedule.cancel": ({ workId }) => cancelSchedule({ workId }),

    "publish.reschedule": (args, { origin } = {}) => {
      const result = reschedulePublishes(args, { origin });
      if (result.saved) afterPublishWrite("改期后的登录检查", rearmLoginChecker);
      return result;
    },

    "run.list": ({ state = null, limit = 100, group = null }) => {
      const g = group ? requireGroup(group) : null;
      const rows = store.listRuns({ state, limit, groupId: g?.id ?? null }).map((r) => ({
        ...r,
        // 重试上限是队列策略，不是每行另存一份；放在响应里，页面才能显示「2 / 3」而不是猜。
        max_attempts: MAX_ATTEMPTS,
        attempts_left: Math.max(0, MAX_ATTEMPTS - r.attempts),
      }));
      return { group: g ? { id: g.id, name: g.name } : null, retry_limit: MAX_ATTEMPTS, rows };
    },

    "event.list": ({ since = 0, limit = 100 }) => ({ rows: store.listEvents({ since, limit }) }),
  };
  return handlers;
}
