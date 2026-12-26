#!/usr/bin/env node
// hifabu — Hifabu CLI. Default output is JSON (agents and scripts are the primary caller);
// --human switches to the layout a person reads.
//
// Reads run against the database directly (doctor must work when the daemon is dead); writes go
// through the daemon over the unix socket. That split is the whole point of the architecture:
// one writer, many faces.

import { readEnv } from "../../core/src/env.mjs";
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { basename, dirname, extname, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { paths, migrate, getMeta, isInitialised, emit, retireBilibiliCaptionFollowups, cancelQueuedXiaohongshuCollections } from "../../core/src/index.mjs";
import { COMMANDS, findCommand } from "../../core/src/commands.mjs";
import { loadAdapters, buildHandlers, checkAccount, notifyLogin } from "../../core/src/adapters.mjs";
import { createCoreHandlers, isLocalRelay, qrLoginCapability } from "../../core/src/handlers.mjs";
import { createPublisherInbox } from "../../core/src/publisher-inbox.mjs";
import { DIRECT_TRANSFER_SETUP, formatDelivery, formatWorkPush } from "../../core/src/maker-handlers.mjs";
import { formatFeedback } from "../../core/src/stats-feedback.mjs";
import { daemonSocketAddress, offlineError, probeDaemonSocket, readDaemonReady, startDaemon } from "../../core/src/daemon.mjs";
import { platformLabel as rescheduleLabel } from "../../core/src/reschedule.mjs";
import { statusSnapshot, getAccount, getPublish, getBinding, bindChannel, getFeishuSettings, patchFeishuSettings, getFeishuDelivery, patchFeishuDelivery, setAccountState, platformLabelOf, recordAccountHealth, recordAccountCredentialRef, recordPlatformUid, markAccountLoggedOut, resetStatsPush, uploadState } from "../../core/src/store.mjs";
import { feishuState, reportCardFailed, reportCardSent } from "../../core/src/notify.mjs";
import { readConfig, updateConfig, feishuProfileName, feishuAppId } from "../../core/src/config.mjs";
import { fillAndSendCode, clickLoginButton, setInputValue, pageLoggedIn, readCreatorId } from "./login-xhs.mjs";
import { NETWORK_LABELS, readNetworkDoctor, doctorReport as buildDoctorReport } from "../../core/src/doctor.mjs";
import channelFeishu from "../../channel-feishu/src/index.mjs";
import { browserReady, openAccount, closeAccount, logoutAccount, closeAllAccounts, closeLoginWindow, cookiePersistenceCheck, PROFILE, PORT } from "../../driver-browser/src/index.mjs";
import { call, callNetworkDoctor, send, ensureDaemon } from "./client.mjs";
import { createCloudHandlers } from "./cloud.mjs";
import { createRelayServer } from "../../relay/src/index.mjs";
import { formatBytes } from "../../relay/src/status.mjs";
import { parseArgv, loginCommandOf, VALUE_FLAGS } from "./argv.mjs";
import { finishWindowLogin, fallbackLoginStatus } from "./login-web.mjs";
import { proxyFor as youtubeProxyFor } from "../../adapter-youtube/src/proxy.mjs";
import { apiBase as youtubeApi, tokenBase as youtubeToken, analyticsBase as youtubeAnalytics } from "../../adapter-youtube/src/settings.mjs";
import { proxyFor as tiktokProxyFor } from "../../adapter-tiktok-api/src/proxy.mjs";
import { apiBase as tiktokApi } from "../../adapter-tiktok-api/src/settings.mjs";
import { LOGIN_PAGE as SHIPINHAO_LOGIN } from "../../adapter-shipinhao/src/login.mjs";
import { createRelayUploadQueue } from "./relay-upload.mjs";
import * as service from "./service.mjs";
import * as updates from "../../core/src/update.mjs";


// ---------------------------------------------------------------- argv

// 发布结果确认只在完整版提供，制作机继续使用共用的参数表。
VALUE_FLAGS.add("--url");
VALUE_FLAGS.add("--when");
VALUE_FLAGS.add("--followup-kind");
VALUE_FLAGS.add("--delivery-id");
VALUE_FLAGS.add("--account");
VALUE_FLAGS.add("--days");
VALUE_FLAGS.add("--metric");
// publish reschedule
VALUE_FLAGS.add("--items");
VALUE_FLAGS.add("--hours");
VALUE_FLAGS.add("--request-id");
VALUE_FLAGS.add("--time-zone");
VALUE_FLAGS.add("--seen"); // 确认发布的核对标记，只有完整版用，不进制作机插件
const { flags, pos } = parseArgv(process.argv.slice(2));
const has = (flag) => Boolean(flags[flag]);
const val = (flag) => (typeof flags[flag] === "string" ? flags[flag] : undefined);
const human = has("--human");

const out = (data) => {
  if (!human) process.stdout.write(JSON.stringify(data, null, 2) + "\n");
};
const line = (label, value) => `${label.padEnd(18)}${value}`;
const shownAccount = (row) => row.display_name || row.accountName || row.account_name || row.handle;
const shownAccountById = (row) => shownAccount(getAccount(row.accountId) ?? row);

/** "2h" / "30m" / "2026-11-01T10:00" / epoch ms → ms timestamp. */
function parseSchedule(raw) {
  if (raw == null) return null;
  const m = /^(\d+)(m|h|d)$/.exec(String(raw).trim());
  if (m) {
    const unit = { m: 60e3, h: 3600e3, d: 24 * 3600e3 }[m[2]];
    return Date.now() + Number(m[1]) * unit;
  }
  if (/^\d{10,}$/.test(String(raw))) return Number(raw);
  const at = Date.parse(raw);
  if (Number.isNaN(at)) throw new Error(`看不懂的定时时间：${raw}（用 2h / 30m / 2026-11-01T10:00）`);
  return at;
}

// ---------------------------------------------------------------- commands

function cmdInit() {
  const p = migrate();
  const config = existsSync(p.configFile) ? JSON.parse(readFileSync(p.configFile, "utf8")) : null;
  if (!config) {
    writeFileSync(
      p.configFile,
      JSON.stringify(
        {
          version: 1,
          created_at: new Date().toISOString(),
          defaults: { mode: "auto", visibility: "public", collect: { offsets: ["1h", "6h", "24h", "3d", "7d", "daily"] } },
          browser: { profile: "${state}/browser", cdp_port: 9333 },
          channel: { feishu: { enabled: false } },
        },
        null,
        2,
      ) + "\n",
      { mode: 0o600 },
    );
  }
  const result = {
    ok: true,
    root: p.root,
    db: p.db,
    config: p.configFile,
    schema_version: getMeta("schema_version"),
    next: [
      "hifabu serve --open（打开本地控制台）",
      "hifabu group add 主矩阵 && hifabu account add bilibili --group 主矩阵 --name 主号 --credential <cookies.json>",
      "hifabu doctor --human",
    ],
  };
  if (human) {
    console.log(line("已初始化", p.state));
    console.log(line("数据库", p.db));
    console.log(line("配置", p.configFile));
    console.log("\n下一步：");
    result.next.forEach((s, i) => console.log(`  ${i + 1}. ${s}`));
  } else out(result);
  return result;
}

function guard() {
  if (isInitialised()) return true;
  const msg = "还没有初始化：先运行 hifabu init";
  if (human) console.error(msg);
  else out({ ok: false, error: { code: "not_initialised", message: msg } });
  return false;
}

function cmdNow() {
  if (!guard()) return;
  const data = statusSnapshot();
  if (human) {
    console.log(`账号   ${data.accounts.total} 个（ok ${data.accounts.by_state.ok} · 需处理 ${data.accounts.by_state.expiring + data.accounts.by_state.expired}）`);
    for (const a of data.accounts.list) console.log(`       ${a.platform.padEnd(12)}${shownAccount(a).padEnd(18)}${a.state}`);
    console.log(`队列   待跑 ${data.queue.queued} · 运行中 ${data.queue.running} · 失败 ${data.queue.failed}`);
    console.log(`发布   成功 ${data.publishes.published} · 部分 ${data.publishes.published_limited} · 待确认 ${data.publishes.needs_human}`);
    console.log(`通道   飞书 ${data.channel.feishu === "bound" ? "已连接" : "未配对"}`);
    if (!data.accounts.total) console.log("\n还没有账号：hifabu group add 主矩阵，然后 hifabu account add tiktok --group 主矩阵 --name 主号");
  } else out({ ok: true, ...data });
  return data;
}

const networkDoctor = ({ includeAddresses = false } = {}) => readNetworkDoctor({
  official: {
    youtube: { proxyFor: youtubeProxyFor, targets: () => [youtubeApi(), youtubeToken(), youtubeAnalytics()] },
    tiktokApi: { proxyFor: tiktokProxyFor, targets: () => [tiktokApi()] },
  },
  includeAddresses,
});

async function daemonDoctorReport() {
  const { network } = await networkDoctor();
  return doctorReport(network, daemonSocketAddress());
}

async function doctorReport(network, daemonAddress) {
  const loaded = await loadAdapters();
  if (daemonAddress === undefined && process.platform === "win32") {
    const socketPath = paths().socket;
    daemonAddress = readDaemonReady(socketPath) && await probeDaemonSocket(socketPath) === "listening"
      ? daemonSocketAddress(socketPath)
      : null;
  }
  const report = buildDoctorReport({
    browserReady,
    browser: { profile: PROFILE, port: PORT },
    daemonAddress,
    network,
    adapters: loaded.adapters,
    adapterErrors: loaded.errors,
  });
  // #100：cookie 存不下来时不能静默——这一项红灯会让整体 ok=false。
  const cookie = cookiePersistenceCheck();
  report.checks.push({ id: "cookie_persist", ok: cookie.ok, detail: cookie.detail, ...(cookie.next ? { next: cookie.next } : {}) });
  report.total = report.checks.length;
  report.passed = report.checks.filter((c) => c.ok).length;
  report.ok = report.ok && cookie.ok;
  return report;
}

async function cmdDoctor() {
  const { network, addresses } = await callNetworkDoctor({ human });
  const data = await doctorReport(network);
  if (human) {
    for (const c of data.checks) {
      console.log(`${c.ok ? "✓" : "✗"} ${c.id.padEnd(18)}${c.detail}`);
      if (!c.ok && c.next) console.log(`  ${" ".repeat(19)}→ ${c.next}`);
    }
    for (const [key, address] of Object.entries(addresses ?? {})) {
      console.log(`  ${NETWORK_LABELS[key]}代理 ${address.host}:${address.port}`);
    }
    console.log(`\n${data.passed}/${data.total} 项通过`);
  } else out(data);
  return data;
}

/**
 * Two kinds of handlers share the daemon: the queue runner takes `run` rows (publish/collect),
 * the dispatcher takes commands (publish.retry …). Names never collide — the dot is the separator.
 */
const LOGIN_URL = {
  tiktok: "https://www.tiktok.com/login",
  xiaohongshu: "https://creator.xiaohongshu.com/login",
  douyin: "https://creator.douyin.com/",
  youtube: "https://studio.youtube.com/",
  shipinhao: SHIPINHAO_LOGIN,
};
const windowLoginNext = (platform, mode) =>
  `已在 ${platform === "shipinhao" ? "视频号" : platform} 的浏览器窗口打开登录页。${mode === "browser-qrcode" ? "用 B 站 App 扫码并确认。" : platform === "shipinhao" ? "用微信扫码并确认。" : ""}登好后这里会自己变；没变再点「我登录好了」。`;
const LOGIN_SITE = {
  tiktok: "tiktok.com",
  xiaohongshu: "xiaohongshu.com",
  douyin: "douyin.com",
  youtube: "youtube.com",
  shipinhao: "weixin.qq.com",
};
const LOGIN_BROWSER = {
  douyin: { network: "direct", platformLabel: "抖音" },
  xiaohongshu: { network: "direct", platformLabel: "小红书" },
  tiktok: { network: "system", platformLabel: "TikTok" },
  youtube: { network: "system", platformLabel: "YouTube" },
  shipinhao: { network: "direct", platformLabel: "视频号" },
};
const openLoginBrowser = (platform, options) => openAccount({ ...options, ...LOGIN_BROWSER[platform] });

let subscriptionCache = null;
let probing = false;
const FEISHU_OFFLINE = "离线模式，不连飞书";

/** 后台探一次事件订阅；探到「已订阅」且还没发过测试卡片，就自动发一张（接好后自己往下走）。 */
function refreshSubscription({ maxAge = 120e3 } = {}) {
  if (probing) return;
  if (subscriptionCache && Date.now() - subscriptionCache.at < maxAge) return;
  probing = true;
  channelFeishu
    .probeEvents()
    .then(async (probe) => {
      const now = Date.now();
      subscriptionCache = { at: now, value: { subscribed: Boolean(probe.ok), detail: probe.detail ?? null, url: probe.url ?? null, checkedAt: now } };
      const binding = getBinding("feishu");
      if (probe.ok && binding && !getFeishuSettings().testSentAt) await sendTestCard(binding).catch(() => {});
    })
    .catch(() => {})
    .finally(() => { probing = false; });
}

/** 扫码建好应用后：用注册结果里的 open_id 直接配对、记下接上了、探订阅。不再有第二次扫码。 */
async function connectAfterRegistration({ appId, openId }) {
  bindChannel("feishu", openId);
  updateConfig({ channel: { feishu: { profile: feishuProfileName(), app_id: appId, configured_at: Date.now(), authorized_at: Date.now(), skipped: false } } });
  // 重新接上：旧的「发不出去」作废，接好后重新发一张测试卡片。
  patchFeishuSettings({ off: false, testSentAt: null });
  patchFeishuDelivery({ failure: null });
  emit({ type: "channel.connected", payload: { channel: "feishu" }, dedupeKey: `channel.connected:${Date.now()}` });
  subscriptionCache = null;
  refreshSubscription({ maxAge: 0 });
}

/** 发一张测试卡片；送不到就记下原因（系统页「通知」变红），不静默。 */
async function sendTestCard(binding) {
  const now = Date.now();
  const card = {
    config: { wide_screen_mode: true },
    header: { template: "blue", title: { tag: "plain_text", content: "Hifabu · 通道已连通" } },
    elements: [
      { tag: "div", text: { tag: "lark_md", content: "以后发布失败、登录失效、需要你确认，都会发到这里的卡片上；点下面的按钮，验证「手机点一下、电脑执行」这条闭环。" } },
      {
        tag: "action",
        actions: [
          { tag: "button", text: { tag: "plain_text", content: "点我验证闭环" }, type: "primary", value: { cmd: "stats.works", args: {}, exp: now + 24 * 3600e3, key: `test:${now}` } },
        ],
      },
      { tag: "note", elements: [{ tag: "plain_text", content: "按钮 24 小时内有效 · 重复点击只会执行一次" }] },
    ],
  };
  try {
    const { messageId } = await channelFeishu.send({ openId: binding.external_user_id, card });
    reportCardSent(now);
    patchFeishuSettings({ testSentAt: now });
    return { messageId, openId: binding.external_user_id };
  } catch (err) {
    const reason = reportCardFailed(err, { eventType: "test", now });
    throw new Error(reason);
  }
}

// 网页登录会话：验证码要跨两次请求，标签页得留在内存里。
// 只放进程内存，不落库；daemon 重启就失效，这是有意的（验证码是一次性的）。
const loginSessions = new Map();
const LOGIN_OPEN_TIMEOUT_MS = 60_000;
const WINDOW_START_RETENTION_MS = 300_000;
const WINDOW_START_ACCOUNT_LIMIT = 64;
const WINDOW_START_TOTAL_LIMIT = 1024;
const WINDOW_START_ID = /^[a-zA-Z0-9_-]{16,64}$/;
const LOGIN_OPEN_STEPS = {
  queue: ["等浏览器名额", "等其他账号用完浏览器，再重试。"],
  launch: ["启动浏览器", "到发布机确认 Chrome 能打开，再重试。"],
  page: ["打开登录页", "到发布机检查网络连接，再重试。"],
};

function loginOpenError(stage, { timeout = false, browserInUse = false } = {}) {
  const [step, next] = LOGIN_OPEN_STEPS[stage];
  const code = `login_open_${timeout ? "timeout" : "failed"}_${stage}`;
  const hint = browserInUse ? "这个账号的浏览器正在使用，等它用完后再重试。" : next;
  return Object.assign(new Error(`打开登录窗口${timeout ? "超时" : "失败"}（${step}）。${hint}`), { code });
}

const loginOpenCanceled = () => Object.assign(new Error("已取消打开登录窗口。"), { code: "login_open_canceled" });
const loginOpenStale = () => Object.assign(new Error("这已不是当前登录，请重新打开登录窗口。"), { code: "login_open_stale" });

function rememberLogin(account, session = {}) {
  Object.assign(session, { activityAt: Date.now(), wasOk: account.state === "ok", lastOkAt: account.last_ok_at });
  loginSessions.set(account.id, session);
  return session;
}

const reportLoginFailure = (account) => ({ error_code, note }) => emit({
  type: "account.login_failed",
  severity: "warn",
  payload: { account_id: account.id, platform: account.platform, error_code, message: note },
});

function recordConfirmedLogin(accountId, previousState = "ok") {
  const at = Date.now();
  const health = previousState === "ok" ? { last_ok_at: at } : { state: "ok", last_ok_at: at };
  recordAccountHealth(accountId, health, at);
  return notifyLogin(accountId, at);
}

/** 还开着的登录窗口数（后台自动更新要等它们结束）；开了太久没动静的当作已被丢下。 */
function activeLogins() {
  return updates.countActiveLogins(loginSessions, getAccount);
}

/** 创作平台的登录页（所有登录动作都在这个域名下；www.xiaohongshu.com 的扫码会话进不了这里）。 */
async function creatorLoginTab(accountId, { fresh = false } = {}) {
  const tab = await openLoginBrowser("xiaohongshu", {
    accountId,
    headless: true,
    reuse: fresh ? false : "creator.xiaohongshu.com",
    ...(fresh ? { url: XHS_LOGIN, clearCookiesFor: LOGIN_SITE.xiaohongshu } : {}),
  });
  const here = await tab.url().catch(() => "");
  if (!/creator\.xiaohongshu\.com/.test(here)) {
    await tab.goto(XHS_LOGIN, { waitUntil: "domcontentloaded" });
  }
  await tab.waitFor(`!!document.querySelector('input[placeholder*="手机号"]') || !location.pathname.includes('/login')`, [], {
    timeout: 30e3,
    every: 150,
    what: "小红书创作平台登录页",
  });
  return tab;
}

/**
 * 创作平台是否真的登录了。三个证据任一成立：
 *   · cookie 里有 access-token / customer-session / web_session
 *   · 发布页能直接看到上传控件
 */
async function creatorLoggedIn(accountId, knownTab = null) {
  try {
    const tab = knownTab ?? (await openLoginBrowser("xiaohongshu", { accountId, headless: true, reuse: "creator.xiaohongshu.com" }));
    return await pageLoggedIn(tab);
  } catch {
    return false;
  }
}

const XHS_LOGIN = LOGIN_URL.xiaohongshu;

/**
 * 登录成功后核对平台身份（ACC-acct-iso-02）：读出创作者 id 存到账号上；
 * 同一个小红书号已经接在别的账号上时返回人话，调用方不得把这个账号标成正常。
 * 读不到 id 只记日志、不阻断（没法核对，不等于串号）。
 */
async function bindXhsIdentity(accountId, tab, log = () => {}, active = () => true) {
  const uid = await readCreatorId(tab).catch(() => null);
  if (!active()) return { ok: false };
  if (!uid) {
    log(`[identity] ${accountId} 没读到创作者 id，跳过串号核对`);
    return { ok: true, uid: null };
  }
  const r = recordPlatformUid(accountId, uid);
  if (!r.ok) log(`[identity] ${accountId} 与 ${r.other.accountId} 是同一个小红书号`);
  return r;
}

function daemonHandlers(adapters, log, { cloud, machineRelay, uploadQueue, inbox, offline, publisherStatsAccess }) {
  const core = createCoreHandlers({
    adapters,
    log,
    doctor: daemonDoctorReport,
    // 更新要停掉守护进程本身，所以交给脱离它的 `hifabu update --now`（#217）。
    updater: service.installLayout().installed ? { apply: () => startManualUpdate(log) } : null,
    uploadQueue,
    machineRelay,
    inbox,
    offline,
    samples: { access: publisherStatsAccess },
  });
  // 登录也按适配器分派：有 login() 的平台自己决定怎么登录（B站=页面扫码），
  // 没有的继续走下面写死的网页登录地址。命令定义不新增，复用 account.login.* / account.reauth。
  const adapterOf = (platform) => adapters.find((a) => a.platform === platform)?.adapter ?? null;
  const windowOpenings = new Map();
  const windowResults = new Map();
  const windowStarts = new Map();
  const qrWindowTransitions = new Map();
  const staleWindow = { state: "idle", mode: "manual", note: "这次登录已结束，请重新打开登录窗口。" };

  function openingStatus(opening) {
    return {
      state: "pending", mode: "manual", openingState: "opening", openingStage: opening.stage,
      attemptId: opening.id, remainingMs: Math.max(0, opening.deadline - Date.now()),
    };
  }

  function windowStatus(accountId, attempt) {
    if (!attempt) return { ...staleWindow, openingState: "stale" };
    if (attempt.state === "opening") return openingStatus(attempt);
    if (attempt.state === "opened") return {
      state: "pending", openingState: "opened", active: loginSessions.get(accountId)?.windowOpening === attempt,
      ...attempt.result,
    };
    const { code, message } = attempt.error;
    return {
      state: attempt.state === "canceled" ? "idle" : "failed", mode: "manual",
      openingState: attempt.state, openingStage: attempt.stage, attemptId: attempt.id, reason: code, note: message,
    };
  }

  function stopWindowOpening(accountId, opening, error) {
    if (windowOpenings.get(accountId) !== opening) return;
    windowOpenings.delete(accountId);
    opening.error = error;
    opening.endedAt = Date.now();
    opening.state = error.code === "login_open_canceled" ? "canceled"
      : error.code.startsWith("login_open_timeout_") ? "timeout" : "failed";
    opening.controller.abort(error);
    opening.stopped.reject(error);
  }

  function stopWindowSession(accountId, session) {
    loginSessions.delete(accountId);
    const attempt = session.windowOpening;
    attempt.state = "canceled";
    attempt.error = loginOpenCanceled();
    attempt.endedAt = Date.now();
    attempt.controller.abort(attempt.error);
  }

  function windowAttemptActive(accountId, attempt) {
    return attempt && (windowOpenings.get(accountId) === attempt ||
      (loginSessions.get(accountId)?.windowOpening === attempt && !attempt.tab?.closed));
  }

  function sweepWindowStarts() {
    const now = Date.now();
    let count = 0;
    for (const [accountId, starts] of windowStarts) {
      for (const [startId, record] of starts) {
        const attempt = record.attempt;
        if (!windowAttemptActive(accountId, attempt)) {
          record.expiresAt ??= (attempt?.endedAt ?? now) + WINDOW_START_RETENTION_MS;
          if (record.expiresAt <= now) starts.delete(startId);
        }
      }
      if (!starts.size) windowStarts.delete(accountId);
      count += starts.size;
    }
    return count;
  }

  function reserveWindowStart(accountId, startId, count, canceledId) {
    const starts = windowStarts.get(accountId) ?? new Map();
    const reserveCanceled = canceledId && !starts.has(canceledId);
    const slots = reserveCanceled ? 2 : 1;
    if (starts.size + slots > WINDOW_START_ACCOUNT_LIMIT || count + slots > WINDOW_START_TOTAL_LIMIT) {
      throw Object.assign(new Error("登录请求太多，请稍等几分钟再重试。"), { code: "login_open_start_limit" });
    }
    if (reserveCanceled) starts.set(canceledId, { expiresAt: Date.now() + WINDOW_START_RETENTION_MS });
    const record = {};
    starts.set(startId, record);
    windowStarts.set(accountId, starts);
    return record;
  }

  function rememberCanceledStart(accountId, startId, count) {
    if (!WINDOW_START_ID.test(startId) || windowStarts.get(accountId)?.has(startId)) return;
    reserveWindowStart(accountId, startId, count).expiresAt = Date.now() + WINDOW_START_RETENTION_MS;
  }

  function findWindowAttempt(accountId, id) {
    const last = windowResults.get(accountId);
    if (last?.id === id) return last;
    const starts = windowStarts.get(accountId);
    const attempt = starts?.get(id)?.attempt;
    if (attempt) return attempt;
    if (starts) {
      for (const record of starts.values()) {
        if (record.attempt?.id === id) return record.attempt;
      }
    }
  }

  function cancelCurrentWindow(accountId, attempt) {
    if (windowOpenings.get(accountId) === attempt) {
      stopWindowOpening(accountId, attempt, loginOpenCanceled());
      return true;
    }
    const session = loginSessions.get(accountId);
    if (session?.windowOpening !== attempt) return false;
    stopWindowSession(accountId, session);
    return true;
  }

  // 短信登录和重新登录要等页面开好才记会话，开的过程中也算占用。
  const loginStarting = new Map();
  async function whileStartingLogin(accountId, start) {
    loginStarting.set(accountId, (loginStarting.get(accountId) ?? 0) + 1);
    try {
      return await start();
    } finally {
      const left = loginStarting.get(accountId) - 1;
      if (left) loginStarting.set(accountId, left);
      else loginStarting.delete(accountId);
    }
  }

  async function pollQrLogin(account, session) {
    const accountId = account.id;
    const saving = { mode: "qr", state: "pending", note: "正在保存登录信息…" };
    if (session.finishResult) {
      loginSessions.delete(accountId);
      return session.finishResult;
    }
    if (session.finishing) return saving;
    const adapter = adapterOf(account.platform);
    const result = await adapter.qrLoginStatus({
      accountId, credentialRef: account.credential_ref ?? null,
      bindIdentity: (tab) => bindXhsIdentity(accountId, tab, log),
    });
    if (loginSessions.get(accountId) !== session) return { mode: "qr", state: "idle" };
    if (result.reason === "verification_required") session.verification = result;
    if (result.state === "idle" && windowOpenings.has(accountId)) return session.verification ?? saving;
    if (result.state === "ok") {
      session.finishing = finishQrLogin(account, adapter, result).then((out) => { session.finishResult = out; });
      return saving;
    }
    if ((result.state === "failed" && result.reason !== "verification_required") || result.state === "idle") loginSessions.delete(accountId);
    return result;
  }

  async function finishQrLogin(account, adapter, { credentialRef, ...result }) {
    const accountId = account.id;
    try {
      if (credentialRef && credentialRef !== account.credential_ref) {
        recordAccountCredentialRef(accountId, credentialRef);
      }
      if (credentialRef || adapter.loginTracked) {
        const check = await checkAccount(adapters, accountId);
        if (check.state !== "ok") throw new Error("登录检查未通过");
      } else {
        await recordConfirmedLogin(accountId, account.state);
      }
      return { ...result, checked: true };
    } catch {
      const reason = "login_check_failed";
      const note = `${platformLabelOf(account.platform)}登录信息已保存，但检查没通过。请重新登录。`;
      reportLoginFailure(account)({ error_code: reason, note });
      return { mode: "qr", state: "failed", reason, note };
    }
  }

  async function cancelQr(accountId, adapter) {
    const session = loginSessions.get(accountId);
    if (session?.mode !== "qr") return false;
    loginSessions.delete(accountId);
    await adapter?.cancelQrLogin?.({ accountId });
    await session.finishing;
    return true;
  }

  async function prepareWindow(accountId, adapter, signal) {
    // 已结束的打开请求可以退出，但同账号的二维码页要等上一轮收完。
    await qrWindowTransitions.get(accountId)?.catch(() => {});
    signal.throwIfAborted();
    const session = loginSessions.get(accountId);
    if (session?.mode !== "qr") return null;
    const transition = (async () => {
      try {
        const verification = await adapter?.takeQrVerification?.({ accountId });
        if (!verification) await adapter?.cancelQrLogin?.({ accountId });
        await session.finishing;
        return verification ?? null;
      } finally {
        if (loginSessions.get(accountId) === session) loginSessions.delete(accountId);
        qrWindowTransitions.delete(accountId);
      }
    })();
    qrWindowTransitions.set(accountId, transition);
    return transition;
  }

  /** 退出登录与换号共用：浏览器资料 + 平台凭据文件 + 官方接口令牌，一个都不留。 */
  async function logoutEverything(accountId, what) {
    const account = getAccount(accountId);
    if (!account) throw new Error(`没有这个账号：${accountId}`);
    const opening = windowOpenings.get(accountId);
    if (opening) stopWindowOpening(accountId, opening, loginOpenCanceled());
    const session = loginSessions.get(accountId);
    if (session?.windowOpening) stopWindowSession(accountId, session);
    windowResults.delete(accountId);
    // 平台凭据：适配器自己知道文件在哪；账号行的 credential_ref 清空，发布与检查就不会再用旧号。
    const adapter = adapterOf(account.platform);
    await cancelQr(accountId, adapter);
    loginSessions.delete(accountId);
    const r = await logoutAccount(accountId);
    let credentialsRemoved = false;
    if (typeof adapter?.logout === "function") {
      const out = await adapter.logout({ accountId, credentialRef: account.credential_ref ?? null });
      credentialsRemoved = Array.isArray(out?.removed) ? out.removed.length > 0 : Boolean(out?.removed);
      recordAccountCredentialRef(accountId, null);
    }
    markAccountLoggedOut(accountId);
    log(`[logout] ${accountId} ${what}（浏览器资料${r.removed ? "已删除" : "本来就没有"}，平台凭据${credentialsRemoved ? "已删除" : "本来就没有"}）`);
    return { accountId, state: "expired", browserClosed: r.closed, profileRemoved: r.removed, credentialsRemoved, next: "现在可以重新登录：hifabu account login " + accountId + " --qr（或 --phone / --open）" };
  }
  return {
    ...buildHandlers(adapters, { log }),
    ...core,
    ...cloud,
    ...(offline ? {
      "cloud.status": async () => ({
        ...await cloud["cloud.status"](),
        offline: true,
        message: "离线模式，跳过云端登录状态检查。",
      }),
    } : {}),
    // 只读：控制台自检页看后台服务的状态；启停卸载只在本机 CLI 做。
    service: async () => service.status(),
    "account.check": async ({ accountId }) => {
      const result = await checkAccount(adapters, accountId);
      const cookie = cookiePersistenceCheck();
      // 登录会掉线是环境问题，账号检查要把话说出来，而不是只报「已登录」。
      return cookie.ok ? result : { ...result, cookie_persist: { ok: false, warning: cookie.detail, next: cookie.next } };
    },

    /**
     * 打开登录窗口，由人自己登录。
     *
     * 为什么不再自动填手机号/验证码：那一段是小红书风控最敏感的地方（受控输入框、
     * 嵌套按钮、倒计时、滑块），自动化踩过的坑比省下的时间多得多；而人自己输一次
     * 只要 20 秒。这里的职责只有两件：把窗口打开、把结果认出来。
     */
    // 正在开窗口或登录没做完的账号：队列不打开它们的作品列表。
    loginBusyAccounts: () => [...windowOpenings.keys(), ...loginStarting.keys(), ...updates.activeLoginAccounts(loginSessions, getAccount)],

    "account.login.open": async ({ accountId, attemptId, background = false, startId, replaceAttemptId }) => {
      const account = getAccount(accountId);
      if (!account) throw new Error(`没有这个账号：${accountId}`);
      if (attemptId) {
        const existing = windowOpenings.get(accountId);
        if (existing?.id === attemptId) return background ? openingStatus(existing) : existing.promise;
        const last = windowResults.get(accountId);
        if (last?.id !== attemptId) throw loginOpenStale();
        if (background) return windowStatus(accountId, last);
        if (last.error) throw last.error;
        return last.promise;
      }
      let start;
      if (startId || replaceAttemptId) {
        if (!WINDOW_START_ID.test(startId ?? "") || (replaceAttemptId && !WINDOW_START_ID.test(replaceAttemptId))) {
          throw Object.assign(new Error("登录请求编号无效，请重新打开登录窗口。"), { code: "login_open_start_invalid" });
        }
        const count = sweepWindowStarts();
        const known = windowStarts.get(accountId)?.get(startId);
        if (known) {
          if (!known.attempt) throw loginOpenCanceled();
          if (background) return windowStatus(accountId, known.attempt);
          if (known.attempt.error) throw known.attempt.error;
          return known.attempt.promise;
        }
        const replaced = replaceAttemptId && findWindowAttempt(accountId, replaceAttemptId);
        if (replaceAttemptId === startId) throw loginOpenStale();
        if (replaceAttemptId) {
          const latest = windowResults.get(accountId);
          // 未登记的上一轮可能还在传输途中。只在没有活动窗口时预先取消它。
          if (replaced ? replaced !== latest : windowAttemptActive(accountId, latest)) throw loginOpenStale();
        }
        start = reserveWindowStart(accountId, startId, count, replaced ? undefined : replaceAttemptId);
        if (replaced) cancelCurrentWindow(accountId, replaced);
      }
      const existing = windowOpenings.get(accountId);
      if (existing) {
        if (start) start.attempt = existing;
        return background ? openingStatus(existing) : existing.promise;
      }
      const session = loginSessions.get(accountId);
      if ((background || start) && session?.windowOpening && !session.windowOpening.tab?.closed) {
        if (start) start.attempt = session.windowOpening;
        return background ? windowStatus(accountId, session.windowOpening) : session.windowOpening.promise;
      }
      if (session?.windowOpening) stopWindowSession(accountId, session);
      const opening = {
        id: randomUUID(),
        state: "opening",
        deadline: Date.now() + LOGIN_OPEN_TIMEOUT_MS,
        controller: new AbortController(),
        stage: "launch",
        stopped: Promise.withResolvers(),
      };
      if (start) start.attempt = opening;
      windowOpenings.set(accountId, opening);
      const { signal } = opening.controller;
      const timer = setTimeout(() => stopWindowOpening(accountId, opening, loginOpenError(opening.stage, { timeout: true })), LOGIN_OPEN_TIMEOUT_MS);
      const browserOptions = {
        signal,
        onOpenStage: (stage) => { if (!signal.aborted) opening.stage = stage; },
      };
      const operation = (async () => {
        const adapter = adapterOf(account.platform);
        const verification = await prepareWindow(accountId, adapter, signal);
        signal.throwIfAborted();
        let tab;
        let mode;
        let url = LOGIN_URL[account.platform];
        const ownTab = async (options) => {
          const opened = await openLoginBrowser(account.platform, { ...options, ...browserOptions });
          if (signal.aborted) {
            void opened.close().catch(() => {});
            throw signal.reason;
          }
          tab = opened;
          return tab;
        };
        signal.addEventListener("abort", () => { void tab?.close().catch(() => {}); }, { once: true });
        if (typeof adapter?.login === "function") {
          const result = await adapter.login({
            accountId, credentialRef: account.credential_ref ?? null, signal, openTab: ownTab,
            verificationUrl: verification?.url,
          });
          url = result?.url ?? null;
          mode = result?.mode ?? "browser";
        } else {
          if (!url) throw new Error(`${account.platform} 没有网页登录地址`);
          if (verification) await ownTab(verification);
          else await ownTab({ accountId, url, loginWindow: true, clearCookiesFor: LOGIN_SITE[account.platform] });
        }
        if (Date.now() >= opening.deadline) {
          stopWindowOpening(accountId, opening, loginOpenError(opening.stage, { timeout: true }));
        }
        signal.throwIfAborted();
        opening.tab = tab;
        const session = rememberLogin(account, account.platform === "shipinhao" ? { windowTab: tab } : {});
        session.windowOpening = opening;
        opening.state = "opened";
        opening.result = {
          opened: true,
          attemptId: opening.id,
          url,
          ...(mode ? { mode } : {}),
          ...(verification ? { verification: true } : {}),
          next: verification ? "已在发布机打开登录窗口，请继续这次验证。" : windowLoginNext(account.platform, mode),
        };
        return opening.result;
      })();
      opening.promise = Promise.race([operation, opening.stopped.promise]).catch((cause) => {
        const error = signal.aborted ? signal.reason : loginOpenError(opening.stage, { browserInUse: cause?.code === "browser_window_open" });
        stopWindowOpening(accountId, opening, error);
        if (error.code !== "login_open_canceled") {
          reportLoginFailure(account)({ error_code: error.code, note: error.message });
        }
        throw error;
      }).finally(() => {
        clearTimeout(timer);
        if (windowOpenings.get(accountId) === opening) windowOpenings.delete(accountId);
      });
      windowResults.set(accountId, opening);
      if (!background) return opening.promise;
      // 后台请求先交给页面本次标识，打开的结果由带标识的调用读取。
      void opening.promise.catch(() => {});
      return openingStatus(opening);
    },

    /**
     * 小红书短信验证码登录：扫码登录（account.login.qr）的备用入口，遇到风控时用。
     *
     * 11-07 的审计结论「创作平台只有短信登录」已在 2026-11-14 被推翻：登录卡片右上角
     * 可切到「APP扫一扫登录」，见 account.login.qr。
     */
    "account.login.start": ({ accountId, phone: rawPhone }) => whileStartingLogin(accountId, async () => {
      const account = getAccount(accountId);
      if (!account) throw new Error(`没有这个账号：${accountId}`);
      if (account.platform !== "xiaohongshu") {
        throw new Error(`${account.platform} 不走网页登录：在账号卡上点「登录 / 重新授权」会打开登录页`);
      }
      const phone = String(rawPhone ?? "").trim();
      if (!/^\d{11}$/.test(phone)) throw new Error("手机号要填 11 位数字");
      // 从扫码切到短信（备用入口）：先收掉二维码那一页，免得两个登录页抢同一个会话。
      await cancelQr(accountId, adapterOf(account.platform));

      const tab = await creatorLoginTab(accountId, { fresh: true });
      await fillAndSendCode(tab, phone);
      rememberLogin(account, { phone });
      // 回给页面和日志的只有打了码的手机号：完整号码只留在这台电脑的内存里（重发要用），不落库。
      return { mode: "sms", phone: `${phone.slice(0, 3)}****${phone.slice(-4)}`, sent: true, next: "验证码已发送，填进页面上的输入框" };
    }),

    "account.login.qr": async ({ accountId }) => {
      const account = getAccount(accountId);
      if (!account) throw new Error(`没有这个账号：${accountId}`);
      const adapter = adapterOf(account.platform);
      if (!qrLoginCapability(adapter)) {
        throw new Error(`${account.platform} 不走这条扫码登录：在账号卡上点「重新登录」`);
      }
      await windowOpenings.get(accountId)?.promise.catch(() => {});
      const previous = loginSessions.get(accountId);
      if (previous?.finishing) await previous.finishing;
      const session = { mode: "qr" };
      rememberLogin(account, session);
      const result = await adapter.loginQr({ accountId, onFailure: reportLoginFailure(account) });
      if (result.state !== "waiting" && result.reason !== "verification_required" && loginSessions.get(accountId) === session) {
        if (result.reason === "login_window_open" && previous?.mode !== "qr" && previous) {
          loginSessions.set(accountId, previous);
        } else loginSessions.delete(accountId);
      }
      return result;
    },

    "account.login.resend": async ({ accountId }) => {
      const session = loginSessions.get(accountId);
      if (!session) throw new Error("登录会话已过期，重新填手机号");
      const tab = await creatorLoginTab(accountId);
      await fillAndSendCode(tab, session.phone, { skipPhoneFill: true });
      session.activityAt = Date.now();
      return { sent: true, next: "新验证码已发送，用最新一条" };
    },

    "account.login.status": async ({ accountId, attemptId, background = false }) => {
      const account = getAccount(accountId);
      if (!account) throw new Error(`没有这个账号：${accountId}`);
      const latest = windowResults.get(accountId);
      if (background) {
        const status = !latest && !attemptId ? { state: "idle", openingState: "idle" }
          : windowStatus(accountId, !attemptId || latest?.id === attemptId ? latest : null);
        return { ...status, startIdSupported: true };
      }
      const opening = windowOpenings.get(accountId);
      if (opening && (!attemptId || opening.id === attemptId)) return openingStatus(opening);
      const session = loginSessions.get(accountId);
      if (attemptId && session?.windowOpening?.id !== attemptId) {
        return windowStatus(accountId, latest?.id === attemptId ? latest : null);
      }
      const sessionActive = () => loginSessions.get(accountId) === session && !windowOpenings.has(accountId);
      if (session) session.activityAt = Date.now();

      if (session?.mode === "qr") {
        session.polling ??= pollQrLogin(account, session).finally(() => delete session.polling);
        return session.polling;
      }

      // 适配器能读自己的登录窗口时以它为准（B站：cookie 写文件）。写入路径回填到账号行，
      // 之后的 check / 发布 / 采集都只用这一条 credential_ref。
      const adapter = adapterOf(account.platform);
      if (typeof adapter?.loginStatus === "function") {
        const result = await adapter.loginStatus({
          accountId,
          credentialRef: account.credential_ref ?? null,
          windowTab: session?.windowTab ?? session?.windowOpening?.tab,
          onFailure: reportLoginFailure(account),
        });
        if (!sessionActive()) return staleWindow;
        if ((result?.state === "idle" || (session?.windowTab && result?.state === "failed")) &&
            loginSessions.get(accountId) === session) loginSessions.delete(accountId);
        if (result?.state === "ok" && result.credentialRef && result.credentialRef !== account.credential_ref) {
          recordAccountCredentialRef(accountId, result.credentialRef);
        }
        return finishWindowLogin({
          accountId,
          account,
          result,
          deps: {
            clearSession: (id) => loginSessions.delete(id),
            setAccountState,
            notifyLogin: recordConfirmedLogin,
            closeWindow: (id) => closeLoginWindow(id, {
              ...(session?.windowOpening ? { expectedTab: session.windowOpening.tab } : {}),
              ...(account.platform === "shipinhao" && session?.windowTab ? { cookieUrl: SHIPINHAO_LOGIN } : {}),
            }),
          },
        });
      }

      // 下面的页面检测是小红书专用的（creator.xiaohongshu.com）。别的平台没有 loginStatus 就只报状态，
      // 不能落进来：creatorLoggedIn 会 newTab 开一个空白页，2 秒一次永远关不掉（#386）。
      if (account.platform !== "xiaohongshu") return fallbackLoginStatus({ hasSession: loginSessions.has(accountId) });

      // 只认页面：人在窗口里登录成功后，这里自然变成 ok，不依赖任何内存会话。
      const windowTab = session?.windowOpening?.tab;
      if (windowTab?.closed) {
        loginSessions.delete(accountId);
        return { state: "idle", mode: "manual", note: "登录窗口已关闭，请重新打开。" };
      }
      if (await creatorLoggedIn(accountId, windowTab)) {
        if (!sessionActive()) return staleWindow;
        const tab = windowTab ?? await openLoginBrowser("xiaohongshu", { accountId, headless: true, reuse: "creator.xiaohongshu.com" });
        const identity = await bindXhsIdentity(accountId, tab, log, sessionActive).catch(() => ({ ok: true }));
        if (!sessionActive()) return staleWindow;
        loginSessions.delete(accountId);
        if (!identity.ok) return { state: "failed", mode: "manual", reason: "identity_conflict", note: identity.message, conflict: true };
        await recordConfirmedLogin(accountId, account.state);
        if (!loginSessions.has(accountId) && !windowOpenings.has(accountId)) {
          closeLoginWindow(accountId, { cookieUrl: "https://creator.xiaohongshu.com", expectedTab: windowTab }).catch(() => {});
        }
        return { state: "ok", mode: "manual" };
      }
      if (!loginSessions.has(accountId)) {
        return { state: "idle", mode: "manual", note: "点「打开登录窗口」，在窗口里登录" };
      }
      return { state: "pending", mode: "manual", note: "等你在浏览器里登录…" };
    },

    "account.login.verify": async ({ accountId, code: rawCode }) => {
      const code = String(rawCode ?? "").trim();
      if (!/^\d{4,8}$/.test(code)) throw new Error("验证码是 4–8 位数字");

      const tab = await creatorLoginTab(accountId);
      await setInputValue(tab, "验证码", code);
      await clickLoginButton(tab);

      // 以「创作平台是否真的登录」为准，最多等 15 秒。
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        if (await creatorLoggedIn(accountId, tab)) {
          loginSessions.delete(accountId);
          const identity = await bindXhsIdentity(accountId, tab, log);
          if (!identity.ok) throw new Error(identity.message);
          await recordConfirmedLogin(accountId, getAccount(accountId)?.state);
          // 会话 cookie 已持久化才收登录窗口；小红书若只有内存态会话，closeLoginWindow 会保留窗口。
          const closing = await closeLoginWindow(accountId, { cookieUrl: "https://creator.xiaohongshu.com" }).catch(() => false);
          return { ok: true, state: "ok", next: closing ? "登录成功（登录窗口几秒后自动关闭，登录态已保存）" : "登录成功（浏览器保持登录态，不用再点验证）" };
        }
        const bad = await tab
          .eval(`(() => [...document.querySelectorAll('*')].filter((e) => e.offsetParent && e.children.length === 0 && /错误|失败|不正确|过期|频繁|无效|上限/.test(e.innerText || '')).map((e) => e.innerText.trim()).slice(0, 2).join('；'))()`)
          .catch(() => "");
        if (bad) throw new Error(`登录失败：${bad}`);
      }
      throw new Error("验证码提交了，但创作平台还没放行；可能是验证码错误或需要手机端确认");
    },

    /**
     * 退出登录（#220、#376）：关浏览器、删这个账号自己的 profile，再删它的平台凭据文件
     * （B站 cookies 文件、官方接口授权令牌）并清掉账号行的 credential_ref，状态变「没连上」。
     * 只动这一个账号；别的账号的 profile 与凭证文件不碰。
     */
    "account.logout": async ({ accountId }) => logoutEverything(accountId, "已退出登录"),

    /** 换号（#376）：清得和退出登录一样干净；调用方（系统页、CLI）随后直接进入登录流程。排期与平台稿不动。 */
    "account.switch": async ({ accountId }) => {
      const data = await logoutEverything(accountId, "换号：已清掉旧号的登录数据");
      return { ...data, switched: true, next: `现在登录要接的号：hifabu account login ${accountId}（扫码登录的是手机 App 当前的号，先在 App 里切到要接的号）` };
    },

    "account.login.cancel": async ({ accountId, attemptId }) => {
      if (attemptId) {
        const count = sweepWindowStarts();
        const attempt = findWindowAttempt(accountId, attemptId);
        if (attempt && attempt === windowResults.get(accountId)) {
          if (cancelCurrentWindow(accountId, attempt) || attempt.state === "canceled") return { canceled: true };
        } else {
          rememberCanceledStart(accountId, attemptId, count);
        }
        return { ...staleWindow, openingState: "stale", canceled: false };
      }
      const opening = windowOpenings.get(accountId);
      const session = loginSessions.get(accountId);
      const current = opening ?? session?.windowOpening;
      if (current && cancelCurrentWindow(accountId, current)) return { canceled: true };
      const account = getAccount(accountId);
      const adapter = account && adapterOf(account.platform);
      if (await cancelQr(accountId, adapter)) return { canceled: true };
      loginSessions.delete(accountId);
      await closeAccount(accountId).catch(() => {});
      return { canceled: true };
    },

    /**
     * 订阅状态探活很贵（要等事件总线就绪，约 10 秒），所以只在绑定后探一次并缓存。
     * 卡片按钮能不能点，全看这一项——它必须是可见的，不能假装通了。
     */
    "channel.subscription": async () => {
      if (offline) return { offline: true, subscribed: false, detail: FEISHU_OFFLINE, url: null, checkedAt: null };
      const now = Date.now();
      if (subscriptionCache && now - subscriptionCache.at < 120e3) return subscriptionCache.value;
      const probe = await channelFeishu.probeEvents();
      // 注意：这是「探测结果」，不是「请求失败」。用 subscribed 表达结论，
      // 顶层 ok 留给传输层，否则客户端会把正常结果当成错误抛出来。
      const value = { subscribed: Boolean(probe.ok), detail: probe.detail ?? null, url: probe.url ?? null, checkedAt: now };
      subscriptionCache = { at: now, value };
      return value;
    },

    "channel.status": () => {
      const ready = offline ? FEISHU_OFFLINE : channelFeishu.ready();
      const cfg = readConfig().channel?.feishu ?? {};
      const settings = getFeishuSettings();
      const delivery = getFeishuDelivery();
      const create = offline
        ? { running: false, url: null, qr: null, qrError: null, configured: Boolean(cfg.app_id), appId: cfg.app_id ?? null, error: null }
        : channelFeishu.createAppStatus();
      const binding = getBinding("feishu");
      const installed = !offline && channelFeishu.installed();
      const configured = Boolean(cfg.app_id) || create.configured;
      const bound = Boolean(binding);
      // 绑定后订阅状态不明或过期：后台悄悄探一次（要等约 10 秒），页面轮询时自然看到结果。
      if (bound && installed && !settings.off) refreshSubscription({ maxAge: subscriptionCache?.value?.subscribed ? 120e3 : 10e3 });
      const subscription = offline ? null : subscriptionCache?.value ?? null;
      const skipped = Boolean(cfg.skipped) || settings.off;
      // 应用建好了但还没配对（老版本留下的状态）：不算「等你扫码」，回到「还没接」，页面给「重新接」。
      const state = offline ? "offline" : feishuState({
        installed, skipped, creating: create.running, configured: false, authorized: ready === null, bound,
        subscribed: subscription ? Boolean(subscription.subscribed) : null, failure: delivery.failure,
      });
      return {
        ...(offline ? { offline: true } : {}),
        state,
        installed,
        create,
        subscription,
        ready,
        skipped,
        configured,
        authorized: ready === null,
        bound,
        profile: cfg.profile ?? feishuProfileName(),
        appId: cfg.app_id ?? create.appId ?? null,
        externalUserId: binding?.external_user_id ?? null,
        kinds: settings.kinds,
        lastOkAt: delivery.lastOkAt,
        failure: delivery.failure,
        testSentAt: settings.testSentAt,
      };
    },

    "channel.skip": () => {
      updateConfig({ channel: { feishu: { skipped: true } } });
      patchFeishuSettings({ off: true });
      if (!offline) channelFeishu.createAppCancel();
      return { skipped: true, next: "已选不用飞书；要你确认的只出现在网页的「今天」里" };
    },
    "channel.unskip": () => {
      updateConfig({ channel: { feishu: { skipped: false } } });
      patchFeishuSettings({ off: false });
      return { skipped: false };
    },

    "channel.app.create.start": () => {
      if (offline) throw offlineError("channel.app.create.start");
      return channelFeishu.createAppStart({ onDone: connectAfterRegistration });
    },
    "channel.app.create.status": () => {
      if (offline) throw offlineError("channel.app.create.status");
      return channelFeishu.createAppStatus();
    },
    "channel.app.create.cancel": () => {
      if (offline) return { running: false, offline: true };
      return channelFeishu.createAppCancel();
    },

    "channel.app.set": async ({ appId, appSecret }) => {
      if (offline) throw offlineError("channel.app.set");
      const r = await channelFeishu.configure({ appId, appSecret });
      updateConfig({ channel: { feishu: { profile: r.profile, app_id: r.appId, configured_at: Date.now() } } });
      return { ...r, next: "应用已保存。要让卡片发给你，请在「通知」里点「接飞书」扫码，或 hifabu channel bind feishu --open-id <你的 open_id>" };
    },

    "channel.diagnose": async () => {
      if (offline) return { ok: true, offline: true, healthy: false, checks: [{ id: "offline", ok: false, detail: FEISHU_OFFLINE }], subscribeUrl: null };
      const checks = [];
      const add = (id, ok, detail, extra = {}) => checks.push({ id, ok, detail, ...extra });

      const ready = channelFeishu.ready();
      add("app", ready === null, ready ?? "飞书应用已配置且已授权");

      let status = null;
      try {
        status = await channelFeishu.status();
        add("identity", status.bot?.status === "ready", status.bot?.status === "ready" ? `bot 身份可用${status.appId ? `（${status.appId}）` : ""}` : `bot 身份不可用：${status.bot?.message ?? "未知"}`);
      } catch (err) {
        add("identity", false, `读不到登录身份：${err.message}`);
      }

      const binding = getBinding("feishu");
      add("binding", Boolean(binding), binding ? `已配对（${binding.external_user_id}）` : "还没有配对");

      let probe = { ok: false, detail: "未执行探活", url: null };
      try {
        probe = await channelFeishu.probeEvents();
      } catch (err) {
        probe = { ok: false, detail: `探活失败：${err.message}`, url: null };
      }
      add("subscription", probe.ok, probe.detail, probe.url ? { url: probe.url } : {});

      const healthy = checks.every((c) => c.ok);
      return { ok: true, healthy, checks, subscribeUrl: probe.url ?? null };
    },

    "channel.bind": async ({ openId }) => {
      if (offline) throw offlineError("channel.bind");
      const who = openId ? { openId, name: null } : await channelFeishu.whoami();
      const bound = bindChannel("feishu", who.openId);
      patchFeishuSettings({ off: false });
      refreshSubscription({ maxAge: 0 });
      return { ...bound, who: who.name ?? null };
    },
    "channel.test": async () => {
      if (offline) throw offlineError("channel.test");
      const binding = getBinding("feishu");
      if (!binding) throw new Error("还没有接飞书：先在系统页「通知」里接上");
      return sendTestCard(binding);
    },
    doctor: daemonDoctorReport,

    /**
     * 「重新授权」要有实际动作：在这个账号自己的 Chrome profile 里打开登录页，
     * 让人扫码。标签页故意不关——关掉就没法扫了。B站走 biliup CLI，没有网页可开，
     * 就沿用核心那句能照做的指引。
     */
    "account.reauth": ({ accountId }) => whileStartingLogin(accountId, async () => {
      const account = getAccount(accountId);
      if (!account) throw new Error(`没有这个账号：${accountId}`);
      const adapter = adapterOf(account.platform);
      await cancelQr(accountId, adapter);
      if (typeof adapter?.login === "function") {
        const result = await adapter.login({ accountId, credentialRef: account.credential_ref ?? null });
        rememberLogin(account);
        log(`[reauth] 打开 ${account.platform} 登录窗口（账号 ${accountId}）`);
        return {
          accountId,
          started: true,
          mode: result?.mode ?? "browser",
          next: windowLoginNext(account.platform, result?.mode),
        };
      }
      const url = LOGIN_URL[account.platform];
      if (!url) return core["account.reauth"]({ accountId });
      const tab = await openLoginBrowser(account.platform, { accountId, url, loginWindow: true, clearCookiesFor: LOGIN_SITE[account.platform] });
      rememberLogin(account, account.platform === "shipinhao" ? { windowTab: tab } : {});
      log(`[reauth] 打开 ${account.platform} 登录页（账号 ${accountId}）`);
      return {
        accountId,
        started: true,
        next: windowLoginNext(account.platform),
      };
    }),
  };
}

/** 本机打开控制台；打不开也不算失败，URL 已经打印出来了。 */
function openBrowser(url) {
  try {
    const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer.exe" : "xdg-open";
    spawn(cmd, [url], { detached: true, windowsHide: true, stdio: "ignore" }).on("error", () => {}).unref();
  } catch {
    /* 没有图形界面也能用：URL 在输出里 */
  }
}

// 通道只认 Hifabu 自己的 profile（用户在接入页配置的应用），不碰机器上的其他应用。
process.env.HIFABU_FEISHU_PROFILE = readEnv("HIFABU_FEISHU_PROFILE") ?? feishuProfileName();

async function cmdServe() {
  if (!guard()) return;
  if (has("--offline") && has("--detach")) throw new Error("--offline 不支持 --detach：离线服务只在前台跑，用完直接 Ctrl-C");

  if (has("--detach")) {
    const wanted = Number(val("--port") ?? 8787);
    const result = await ensureDaemon({ port: wanted, lan: has("--lan") });
    // 端口以守护进程自己写下的为准：它可能比我们先起、跑在别的端口上。
    let running = wanted;
    try {
      running = JSON.parse(readFileSync(join(paths().state, "daemon.json"), "utf8")).port ?? wanted;
    } catch {
      /* 老版本没有这个文件 */
    }
    const url = `http://127.0.0.1:${running}`;
    if (has("--open")) openBrowser(url);
    const data = { ok: true, started: result.started, socket: daemonSocketAddress(), web: url };
    if (human) console.log(`${result.started ? "守护进程已启动" : "守护进程已经在跑"}：${url}`);
    else out(data);
    return data;
  }

  retireBilibiliCaptionFollowups();
  cancelQueuedXiaohongshuCollections();
  const offline = has("--offline");
  if (offline) {
    // 环回测试服务也不能把请求重定向到外网。
    const fetch = globalThis.fetch;
    globalThis.fetch = async (input, options) => {
      if (!isLocalRelay(input instanceof Request ? input.url : input)) throw offlineError("fetch");
      return fetch(input, { ...options, redirect: "error" });
    };
  }
  // 离线模式连适配器都不加载：不会有任何东西能走到真实平台。
  const { adapters, errors } = offline ? { adapters: [], errors: [] } : await loadAdapters();
  const log = (m) => (human ? console.log(m) : console.error(m));
  let inbox;
  const { relayConnection: machineRelay, publisherIdentity, refreshPublisherInbox, publisherStatsAccess, preparePublisherCredential, ...cloud } = createCloudHandlers({
    offline, openBrowser, log, credentialsDir: paths().credentials,
    onPublisherLinked: () => handlers.reportPublisherGroups(),
    publisherInbox: !offline,
    onPublisherIdentityChange: () => { void inbox?.identityChanged(); },
    onSignOut: () => resetStatsPush(null),
  });
  await preparePublisherCredential?.().catch((err) => log(`[cloud] ${err.code} ${err.message}`));
  const uploadQueue = createRelayUploadQueue({
    log,
    state: uploadState,
    connection() {
      const machine = machineRelay();
      if (machine) return machine.role === "maker" && machine.url && (!offline || isLocalRelay(machine.url)) ? machine : null;
      const relay = readConfig().relay;
      if (typeof relay?.url === "string" && relay.url && typeof relay.push_token === "string" && relay.push_token) {
        if (offline && !isLocalRelay(relay.url)) return null;
        return { url: relay.url.replace(/\/+$/, ""), token: relay.push_token };
      }
      return null;
    },
    onFailure({ id, errorCode, reason, nextStep }) {
      emit({ type: "delivery.failed", severity: "warn", payload: { id, errorCode, message: reason, nextStep }, dedupeKey: `delivery:${id}:failed` });
    },
  });
  const handlers = daemonHandlers(adapters, log, { cloud, machineRelay, uploadQueue, inbox: () => inbox, offline, publisherStatsAccess });
  if (!offline) {
    inbox = createPublisherInbox({
      stateDir: paths().state, identity: publisherIdentity, refresh: refreshPublisherInbox,
      snapshot: handlers.inboxGroupSnapshot, pull: handlers.pullInbox, log,
      onFailure(payload) {
        try {
          emit({ type: "inbox.failed", severity: "warn", payload });
        } catch {
          log("[inbox] inbox_event_failed 无法保存收件故障事件");
        }
      },
    });
  }
  const port = Number(val("--port") ?? 8787);
  const host = has("--lan") ? "0.0.0.0" : "127.0.0.1";
  updateConfig({ server: { port, host } });
  // 后台自动更新只在「用安装命令装出来的」程序上有意义；源码目录里（开发）不启动。
  const autoUpdate = service.installLayout().installed ? {
    apply: async () => { if (handlers.canClaimPublish()) service.startDetachedUpdate({ onFailure: (error) => log(`[update] 没能开始更新：${error.message}`) }); },
    busy: activeLogins,
  } : null;
  const daemon = await startDaemon({ handlers, log, port, host, channels: offline ? [] : [channelFeishu], doctor: daemonDoctorReport, networkDoctor, offline, autoUpdate, inbox, statsAccess: publisherStatsAccess });
  void handlers.reportPublisherGroups();
  uploadQueue.start();
  if (offline) log("离线模式：不会访问任何平台");

  const web = `http://127.0.0.1:${daemon.port}`;
  if (has("--open")) openBrowser(web);
  log(`Hifabu 守护进程已启动：${web} · socket ${daemon.socketPath}`);
  if (!offline) log(`适配器 ${adapters.length} 个${adapters.length ? "：" + adapters.map((a) => a.platform).join(", ") : "（尚未安装）"}`);
  for (const e of errors) log(`适配器加载失败 ${e.dir}: ${e.message}`);

  let stopping = false;
  const shutdown = async (reason) => {
    if (stopping) return;
    stopping = true;
    unwatchStop();
    uploadQueue.stop();
    const inboxClosed = inbox?.close().catch((err) => log(`[inbox] inbox_shutdown_failed ${err.message}`));
    log(`\n收到 ${reason}，正在停止`);
    // Chrome 是 detached 起的，不在这里关就会变成孤儿（#91）。先关浏览器：daemon.close() 可能被未断开的连接拖住，
    // 拖住时进程被强杀，Chrome 就留下了（#339）。
    const closed = await closeAllAccounts({ shutdown: true }).catch(() => 0);
    if (closed) log(`已关闭 ${closed} 个账号浏览器`);
    await Promise.all([inboxClosed, Promise.race([daemon.close().catch(() => {}), wait(3000, undefined, { ref: false })])]);
    process.exit(0);
  };
  const unwatchStop = service.watchWindowsStop(shutdown);
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => shutdown(sig));
  await new Promise(() => {});
}

async function cmdService() {
  const sub = pos[1];
  const log = (m) => console.error(m);
  const show = (d) => {
    if (!human) return out(d);
    if (!d.installed) return console.log("后台服务：未安装（运行安装命令，或 hifabu service install）");
    console.log(line("后台服务", `${d.label}（${d.manager}）`));
    console.log(line("状态", d.running ? `运行中${d.pid ? `（pid ${d.pid}）` : ""}` : "已停止"));
    console.log(line("控制台", `${d.url}${d.reachable ? "（能打开）" : "（打不开）"}`));
    console.log(line("日志", d.log));
  };
  let data;
  if (sub === "status") data = await service.status();
  else if (sub === "start") data = await service.start();
  else if (sub === "stop") data = await service.stop();
  else if (sub === "restart") data = await service.restart();
  else if (sub === "install") {
    const port = Number(val("--port") ?? readEnv("HIFABU_PORT") ?? service.DEFAULT_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`端口不对：${val("--port")}`);
    const offline = has("--offline") || readEnv("HIFABU_OFFLINE") === "1";
    data = await service.install({ port, offline });
    show(data);
    if (!data.up) process.exitCode = 1;
    if (data.note && human) console.log(data.note);
    return data;
  } else if (sub === "uninstall") {
    data = await service.uninstall({ purge: has("--purge"), serviceOnly: has("--service-only"), log: human ? console.log : log });
    if (human) {
      console.log(`后台服务已卸载（${data.label}）${data.removed.length ? "：\n  " + data.removed.join("\n  ") : ""}`);
      if (data.purged.length) console.log(`已删除数据：\n  ${data.purged.join("\n  ")}`);
      else if (data.kept_data.length) console.log(`数据已保留：\n  ${data.kept_data.join("\n  ")}\n（要连数据一起删：hifabu service uninstall --purge）`);
      if (data.warning) console.log(data.warning.message);
    } else out(data);
    return data;
  } else throw new Error("用法：hifabu service status | start | stop | restart | uninstall [--purge]");
  show(data);
  return data;
}

/** hifabu version：版本号 + 短提交号 + 安装时间（ACC-update-01）。 */
async function cmdVersion() {
  const v = updates.statusView();
  if (has("--json")) return out(v);
  console.log(updates.versionLine(updates.buildInfo()));
  console.log(line("自动更新", v.auto ? `开（每 ${v.intervalHours} 小时检查一次，空闲时更新）` : "关（hifabu update --auto on 打开）"));
  if (v.lastCheckAt) console.log(line("上次检查", `${new Date(v.lastCheckAt).toLocaleString()}：${v.lastCheck?.message ?? ""}`));
  if (v.lastFailure) console.log(line("最近失败", v.lastFailure.message));
}

/** CLI 继续等即时更新的安装结果。排上的更新由守护进程接手，CLI 立即返回。 */
async function waitForManualResult(requestId) {
  const until = Date.now() + updates.MANUAL_UPDATE_WAIT_MS;
  while (Date.now() < until) {
    const record = updates.manualResult(requestId);
    if (record?.id === requestId) return record.result;
    await wait(250);
  }
  throw new Error("还没收到更新结果，过一会儿在系统页查看版本");
}

function startManualUpdate(log) {
  const requestId = randomUUID();
  const onFailure = (error) => {
    // 安装器自己的失败已有结果和事件。这里处理连安装器都没运行起来的情况。
    const code = "update_start_failed";
    const message = `没能开始更新：${error.message}`;
    const result = { ok: false, error: { code, message } };
    const failure = { error_code: code, reason: error.message, message };
    if (updates.recordManualResult(requestId, result, { failure })) log(`[update] ${message}`);
  };
  try {
    return { ...service.startDetachedUpdate({ requestId, onFailure }), requestId };
  } catch (error) {
    onFailure(error);
    error.updateFailureRecorded = true;
    throw error;
  }
}

async function cmdUpdate() {
  const offline = readDaemonReady()?.offline;
  const core = createCoreHandlers({ offline });
  // --auto 不在 argv.mjs 的带值参数表里，on|off 就是紧跟在 update 后面的位置参数。
  const auto = has("--auto") ? pos[1] : undefined;
  if (has("--auto") && !["on", "off"].includes(auto)) throw new Error("用法：hifabu update --auto on|off");
  if (auto != null || has("--check")) {
    const r = await core.update({ check: has("--check"), auto: auto ?? null });
    if (human || auto != null) console.log(r.message);
    else out(r);
    return r;
  }
  const apply = (requestId) => service.applyUpdate({ requestId, log: (m) => console.error(m) });
  let r;
  if (has("--now")) {
    const id = has("--detached-update") ? pos[1] : null;
    try {
      if (offline && !updates.hasLocalUpdateSource()) throw offlineError("update");
      r = await apply(id);
    } catch (err) {
      if (id) {
        const result = { ok: false, error: { code: err.code ?? "error", message: err.message } };
        const failure = { error_code: "update_failed", reason: err.message, message: err.message };
        updates.recordManualResult(id, result, { failure });
      }
      throw err;
    }
    if (id) updates.recordManualResult(id, r);
  } else {
    try {
      r = await call("update");
    } catch (err) {
      if (!["ENOENT", "ECONNREFUSED"].includes(err.code)) throw err;
      r = await apply(); // 服务已停时也能升级修复，再由安装器拉起。
    }
    if (r.requestId) {
      r = await waitForManualResult(r.requestId);
      if (!r.ok && r.message) console.error(r.message);
    }
  }
  if (human) console.log(r.message ?? r.error?.message);
  else out(r);
  if (!r.ok) process.exitCode = 1;
  return r;
}

async function cmdDemo() {
  const sub = pos[1];
  if (sub !== "seed") throw new Error("用法：hifabu demo seed（在当前 HIFABU_HOME 造演示数据）");
  const { seedDemoAsync } = await import("../../../scripts/demo-seed.mjs");
  const data = await seedDemoAsync();
  if (human) console.log(`演示数据已写入 ${paths().root}：${data.works} 个作品、${data.publishes} 条平台稿`);
  else out(data);
  return data;
}

function cmdCommands() {
  const data = COMMANDS.map((c) => ({
    name: c.name,
    summary: c.summary,
    remote: c.remote,
    localOnly: c.localOnly === true,
    cli: c.cli?.usage ?? null,
    http: c.http ? `${c.http.method} ${c.http.path}` : null,
    card: c.card ? { label: c.card.label, style: c.card.style, confirm: c.card.confirm } : null,
    idempotent: typeof c.idempotent === "function",
    ttl_ms: c.ttlMs ?? null,
  }));
  if (human) for (const c of data) console.log(`${c.name.padEnd(18)}${c.remote ? "远程 ✓" : "远程 ✗"}  ${c.summary}`);
  else out(data);
  return data;
}

/** 给终端用户一个只在本机打开的地址，二维码留在进程内存。 */
async function serveQr(qr) {
  const path = `/${randomUUID()}`;
  const server = createServer((req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("referrer-policy", "no-referrer");
    if (req.method !== "GET" || req.url !== path || req.headers.host !== `127.0.0.1:${server.address().port}`) {
      res.writeHead(404).end();
      return;
    }
    const valid = /^data:image\/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(qr);
    res.setHeader("content-security-policy", "default-src 'none'; img-src data:; frame-ancestors 'none'");
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="refresh" content="3">
      <title>Hifabu 扫码登录</title><h1>Hifabu 扫码登录</h1>${valid ? `<img alt="登录二维码" src="${qr}">` : "<p>正在等待登录完成</p>"}</html>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}${path}`,
    update(nextQr) { qr = nextQr; },
    close() { qr = null; server.close(); },
  };
}

const LOGIN_STATUS_TIMEOUT_MS = 90_000;
const ACCOUNT_CHECK_TIMEOUT_MS = 90_000;

/** 扫码过程走 stderr，stdout 只留最终结果。 */
async function cmdLoginQr(accountId) {
  const say = (m) => (human ? console.log(m) : process.stderr.write(m + "\n"));
  const start = await send("account.login.qr", { accountId }, { timeout: 90e3 });
  const terminal = (status) => ["failed", "expired", "idle"].includes(status.state);
  const fail = (status) => {
    const tips = (status.fallback ?? []).map((f) => `  备用：${f.label} → ${f.cli}`).join("\n");
    if (status.reason === "verification_required") {
      throw new Error(`${status.note}\n继续验证：hifabu account login ${accountId} --open`);
    }
    throw new Error(`${status.note ?? "扫码登录没有完成"}${tips ? "\n" + tips : ""}`);
  };
  if (terminal(start)) fail(start);
  let display;
  let needsCancel = true;
  try {
    display = await serveQr(start.qr);
    say(`扫码地址：${display.url}`);
    say(start.next ?? "用手机扫一扫这张图，并在手机上确认登录");
    if (start.hint) say(start.hint);

    const deadline = Date.now() + 10 * 60e3;
    let lastNote = "";
    while (Date.now() < deadline) {
      await wait(2000);
      const status = await send("account.login.status", { accountId }, { timeout: LOGIN_STATUS_TIMEOUT_MS });
      if (status.mode !== "qr") {
        needsCancel = false;
        throw new Error("扫码已结束，请在当前打开的登录流程里继续。");
      }
      if (status.state === "ok") {
        needsCancel = false;
        const data = { accountId, state: "ok", mode: "qr", persisted: status.persisted === true, qrPath: null, next: status.next ?? "登录成功" };
        if (human) console.log(data.next);
        else out(data);
        return data;
      }
      if (terminal(status)) {
        needsCancel = status.state === "expired";
        fail(status);
      }
      display.update(status.qr ?? null);
      if (status.refreshed) say("二维码已换新，扫码地址保持不变。");
      if (status.note && status.note !== lastNote) {
        lastNote = status.note;
        say(status.note);
      }
    }
    throw new Error("10 分钟内没有完成扫码，已取消。重新运行 hifabu account login " + accountId + " --qr");
  } finally {
    display?.close();
    if (needsCancel) await send("account.login.cancel", { accountId }).catch(() => {});
  }
}

async function cmdAccount() {
  const sub = pos[1];
  const log = (m) => human && console.log(m);
  if (sub === "list") {
    const data = await send("account.list", val("--group") ? { group: val("--group") } : {}, { log });
    if (human) {
      if (data.group) console.log(`账号组：${data.group.name}`);
      if (!data.accounts.length) console.log(`还没有账号：hifabu account add tiktok --group ${data.group?.name ?? "<组>"} --name 主号`);
      for (const a of data.accounts) {
        const who = a.avatar_url ? `  （头像 ${a.avatar_url}）` : "";
        console.log(`${a.id.padEnd(16)}${platformLabelOf(a.platform).padEnd(12)}${shownAccount(a).padEnd(18)}${a.state}${who}`);
      }
    } else out(data);
    return data;
  }
  if (sub === "show") {
    const accountId = pos[2];
    if (!accountId) throw new Error("用法：hifabu account show <accountId>");
    const data = await send("account.show", { accountId }, { log });
    if (human) {
      const a = data.account;
      console.log(`${a.id}  ${platformLabelOf(a.platform)}  ${shownAccount(a)}  ${a.displayState ?? a.state}`);
      if (data.loginClock) console.log(`登录时长：${data.loginClock.label}`);
    } else out(data);
    return data;
  }
  if (sub === "checktime") {
    const time = pos[2];
    const data = time ? await send("login.checktime.set", { time }, { log }) : await send("login.checktime.show", {}, { log });
    if (human) console.log(time ? data.note : `视频号每天 ${data.time} 查一次登录`);
    else out(data);
    return data;
  }
  if (sub === "add") {
    const platform = pos[2];
    if (!platform) throw new Error("用法：hifabu account add <platform> --group <组> --name <名字>");
    const group = val("--group");
    if (!group) throw new Error("用法：hifabu account add <platform> --group <组> --name <名字>（账号必须属于一个账号组）");
    const name = val("--name") ?? platform;
    const data = await send(
      "account.add",
      {
        platform,
        name,
        group,
        ...(val("--handle") ? { handle: val("--handle") } : {}),
        ...(val("--credential") ? { credentialRef: val("--credential") } : {}),
      },
      { log },
    );
    if (human) console.log(`已添加 ${platformLabelOf(platform)} ${name}（${data.id}）到账号组「${data.group.name}」\n${data.next ?? ""}`);
    else out(data);
    return data;
  }
  if (sub === "logout") {
    const accountId = pos[2];
    if (!accountId) throw new Error("用法：hifabu account logout <accountId>");
    const data = await send("account.logout", { accountId }, { log });
    if (human) console.log(`已退出登录：${accountId} 的浏览器已关闭、浏览器资料和平台凭据已删除，状态是「没连上」\n${data.next}`);
    else out(data);
    return data;
  }
  if (sub === "switch") {
    const accountId = pos[2];
    if (!accountId) throw new Error("用法：hifabu account switch <账号 id>");
    const data = await send("account.switch", { accountId }, { log });
    if (human) console.log(`已换号：${accountId} 的浏览器资料、平台凭据文件、授权令牌都已清掉，状态是「没连上」；排期和平台稿还在这个账号位置上\n${data.next}`);
    else out(data);
    return data;
  }
  if (sub === "rename") {
    const accountId = pos[2];
    if (!accountId || val("--name") === undefined) throw new Error("用法：hifabu account rename <账号 id> --name <新名字>");
    const data = await send("account.rename", { accountId, name: val("--name") }, { log });
    if (human) console.log(data.changed ? `已改名：${data.previous} → ${data.name}（只改 Hifabu 里的名字，不影响平台）` : `名字本来就是「${data.name}」，没有改动`);
    else out(data);
    return data;
  }
  if (sub === "remove") {
    const accountId = pos[2];
    if (!accountId) throw new Error("用法：hifabu account remove <accountId>");
    const account = human && isInitialised() ? getAccount(accountId) : null;
    const data = await send("account.remove", { accountId }, { log });
    if (human) {
      console.log(`已移除 ${data.platform} ${shownAccount(account ?? data)}（${accountId}）${data.group ? `，${data.group.name} 的这个平台槽位已空出` : ""}`);
      if (data.historyKept) console.log(`历史 ${data.historyKept} 条发布仍保留（只移除账号，不删数据）`);
      console.log("现在可以重新添加这个平台的账号：hifabu account add <platform> --group <组> --name <名字>");
    } else out(data);
    return data;
  }
  // 官方接口授权：第一次调用拿到授权链接，之后轮询到完成（会话在守护进程里）。
  if (sub === "connect" || sub === "use-builtin-youtube") {
    const accountId = pos[2];
    const switching = sub === "use-builtin-youtube";
    const command = switching ? "account.youtube.use-builtin" : "account.connect";
    if (!accountId) throw new Error(`用法：${findCommand(command).cli.usage}`);
    if (switching && !has("--yes")) {
      throw new Error(`这会清掉你填的应用凭证。这台发布机上用自己的 Google 项目接入的 YouTube 账号都需要重新授权。确认请运行：${findCommand(command).cli.usage}`);
    }
    let data = await send(command, { accountId, ...(switching ? { confirmed: true } : {}) }, { log });
    if (data.state === "waiting") {
      // 链接走 stderr：stdout 留给 JSON，管道里的脚本不会被它污染。
      const identity = data.platform === "youtube" ? "你的 Google 账号" : "TikTok";
      if (data.authorizationHint) console.error(data.authorizationHint);
      console.error(`请在浏览器里打开下面的链接，用 ${identity} 登录并同意授权：\n${data.url}`);
      if (!readEnv("HIFABU_NO_BROWSER")) openBrowser(data.url);
      const deadline = Date.now() + 6 * 60e3;
      while (data.state === "waiting" && Date.now() < deadline) {
        data = await send("account.connect", { accountId, timeoutMs: 15000 }, { log });
      }
      if (data.state === "waiting") throw new Error("6 分钟内没有完成授权，已放弃：重新运行 hifabu account connect " + accountId);
    }
    if (human) console.log(`已连接 ${data.platform === "youtube" ? "YouTube" : "TikTok"}：${data.displayName ?? "（没有昵称）"}${data.avatarUrl ? `\n头像：${data.avatarUrl}` : ""}`);
    else out(data);
    return data;
  }
  // 平台应用凭证（TikTok 官方接口、YouTube）。secret 不进命令行历史：优先 stdin / 环境变量，--client-secret 只是兜底。
  if (sub === "credentials") {
    const platform = pos[2];
    const usage = "用法：hifabu account credentials tiktok|youtube --client-key <key 或 client id>（secret 从 stdin、TIKTOK_CLIENT_SECRET 或 YOUTUBE_CLIENT_SECRET 读，也可 --client-secret <secret>）";
    if (!platform) throw new Error(usage);
    const platformId = platform === "tiktok" ? "tiktok-api" : platform;
    if (platformId === "tiktok-api" && has("--preview")) {
      const data = await send("platform.list", {}, { log });
      const tiktok = data.platforms.find((item) => item.platform === platformId);
      if (!tiktok?.credentialImpact) throw new Error("发布机没有返回 TikTok 应用凭证更换信息");
      const { accounts, publishes, uncertain } = tiktok.credentialImpact;
      if (human) console.log(tiktok.credentials.source === "env"
        ? "TikTok 应用凭证由环境变量提供。"
        : `更换后 ${accounts} 个账号要重新授权，影响 ${publishes} 条稿件，其中 ${uncertain} 条请先到 TikTok 核对，其余要重新确认。`);
      else out({ ...tiktok.credentialImpact, source: tiktok.credentials.source });
      return tiktok.credentialImpact;
    }
    const clientKey = val("--client-key") ?? (platformId === "youtube" ? process.env.YOUTUBE_CLIENT_ID : process.env.TIKTOK_CLIENT_KEY);
    let clientSecret = val("--client-secret") ?? (platformId === "youtube" ? process.env.YOUTUBE_CLIENT_SECRET : process.env.TIKTOK_CLIENT_SECRET);
    if (!clientSecret && !process.stdin.isTTY) {
      const chunks = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      clientSecret = Buffer.concat(chunks).toString("utf8").trim();
    }
    if (!clientKey || !clientSecret) throw new Error(usage);
    const data = await send("account.credentials", { platform: platformId, clientKey, clientSecret }, { log });
    if (human && data.changed === false) console.log("TikTok 应用凭证没有变化。");
    else if (human && data.impact) {
      const { accounts, publishes, uncertain } = data.impact;
      console.log(`已保存 TikTok 应用凭证。${accounts} 个账号要重新授权，${publishes - uncertain} 条稿件要重新确认，${uncertain} 条结果不明的稿件要先到 TikTok 核对。`);
    }
    else if (human) console.log(`已保存 ${platformLabelOf(platformId)} 应用凭证（client key ${data.clientKey}），secret 只在本机 config.json（权限 600）。下一步：hifabu account connect <accountId>`);
    else out(data);
    return data;
  }
  if (sub === "creator") {
    const accountId = pos[2];
    if (!accountId) throw new Error("用法：hifabu account creator <accountId>");
    const data = await send("account.creator", { accountId }, { log });
    if (human) {
      console.log(`TikTok 创作者：${data.nickname ?? "?"}`);
      console.log(`可选隐私级别：${data.privacyLevelOptions.join(" / ") || "（TikTok 没有返回可选项）"}`);
      const flag = (off) => (off ? "不允许" : "允许");
      console.log(`评论：${flag(data.commentDisabled)}  合拍：${flag(data.duetDisabled)}  拼接：${flag(data.stitchDisabled)}`);
      console.log(`最长时长：${data.maxVideoPostDurationSec ?? "?"} 秒`);
    } else out(data);
    return data;
  }
  if (sub === "mode") {
    const [, , accountId, mode] = pos;
    if (!accountId || !mode) throw new Error("用法：hifabu account mode <accountId> auto|manual");
    const data = await send("account.mode", { accountId, mode }, { log });
    if (human) console.log(`${accountId} → ${mode}`);
    else out(data);
    return data;
  }
  if (sub === "check") {
    const accountId = pos[2];
    if (!accountId) throw new Error("用法：hifabu account check <accountId>");
    const data = await send("account.check", { accountId }, { log, timeout: ACCOUNT_CHECK_TIMEOUT_MS }).catch((err) => {
      if (err.message === `守护进程 ${ACCOUNT_CHECK_TIMEOUT_MS}ms 没有响应`) throw new Error("账号检查还没完成，稍后再查一次");
      throw err;
    });
    if (human) console.log(`${accountId} → ${data.state}${data.detail ? `（${data.detail}）` : ""}`);
    else out(data);
    return data;
  }
  if (sub === "login") {
    const accountId = pos[2];
    const usage = "用法：hifabu account login <accountId> --qr | --phone <11 位手机号> | --code <验证码> | --resend | --open | --status | --cancel";
    if (!accountId) throw new Error(usage);
    const cmd = loginCommandOf(accountId, flags);
    if (!cmd) throw new Error(`${usage}（--phone / --code 后面要跟值）`);
    if (cmd.name === "account.login.qr") return cmdLoginQr(accountId);
    const timeout = cmd.name === "account.login.status" ? LOGIN_STATUS_TIMEOUT_MS
      : cmd.name === "account.login.open" ? LOGIN_OPEN_TIMEOUT_MS + 2000 : undefined;
    const data = await send(cmd.name, cmd.args, { timeout });
    if (human) console.log(data.next ?? JSON.stringify(data));
    else out(data);
    return data;
  }

  if (sub === "reauth") {
    const accountId = pos[2];
    if (!accountId) throw new Error("用法：hifabu account reauth <accountId>");
    const data = await send("account.reauth", { accountId }, { log });
    if (human) console.log(data.next ?? "已开始");
    else out(data);
    return data;
  }
  throw new Error("用法：hifabu account list [--group <组>] | show <accountId> | checktime [时:分] | add <platform> --group <组> --name <名字> | rename <accountId> --name <新名字> | remove <accountId> | mode <accountId> auto|manual | reauth <accountId> | check <accountId> | login …");
}

async function cmdBootstrap() {
  const data = await send("bootstrap", {}, { log: (m) => human && console.log(m) });
  if (human) {
    console.log(`当前账号组      ${data.current?.name ?? "未选择（先 hifabu group add <名字>）"}`);
    console.log(`账号            ${data.accounts.length} 个（当前组 ${data.freshness.total} 个）`);
    console.log(
      `作品 / 发布     ${data.counts.works} 个作品 · ${data.counts.publishes} 条平台发布（${data.counts.publishedPublishes} 条已发布）`,
    );
    console.log(`数据新鲜度      ${data.freshness.ratio} 个账号 1 小时内采集`);
    for (const account of data.accounts.filter((a) => a.group_id === data.current?.id)) {
      console.log(`  ${account.platform.padEnd(12)}${shownAccount(account).padEnd(18)}${account.freshness.level.padEnd(8)}${account.freshness.reason}`);
    }
    console.log(`组 / 矩阵       ${data.groups.length} 个组 · 跨组矩阵只读`);
  } else out(data);
  return data;
}

const clock = (ms) => (ms == null ? "没定时间" : new Date(ms).toLocaleString());
const ratio = (r) => (r.multiple == null ? `不比（${r.reason}）` : `${r.multiple} 倍 · ${r.verdictLabel}`);

async function cmdToday() {
  const data = await send("today", { ...(val("--group") ? { group: val("--group") } : {}) });
  if (!human) return out(data), data;
  console.log(`账号组：${data.group?.name ?? "全部"}`);
  for (const arrival of data.arrivals ?? []) console.log(arrival.message);
  console.log(`\n等确认（${data.awaiting.length} 个作品）`);
  for (const w of data.awaiting) {
    for (const c of w.cuts) {
      console.log(`  ${w.title} / ${c.title}：${c.publishes.map((p) => p.platform).join("、")}`);
    }
  }
  console.log(`\n出了问题（${data.problems.length}）`);
  for (const p of data.problems) console.log(`  ${p.workTitle} → ${p.platform} ${shownAccount(p)}：${p.error?.message ?? p.state}`);
  console.log(`\n已确认等时间（${data.scheduled.length}）`);
  for (const p of data.scheduled) console.log(`  ${clock(p.scheduledAt)}  ${p.workTitle} → ${p.platform} ${shownAccount(p)}`);
  console.log(`\n满 24 小时的结果（${data.results.length}）`);
  for (const r of data.results) console.log(`  ${r.workTitle} → ${r.platform} ${shownAccount(r)}：${r.play24h ?? "没数据"} 播放 · ${ratio(r)}`);
  if (data.others.length) console.log(`\n其他组：${data.others.map((o) => `${o.group.name} ${o.total} 件`).join("、")}`);
  return data;
}

async function cmdWork() {
  const sub = pos[1];
  const log = (m) => human && console.log(m);
  const usage = "用法：hifabu work list [--group <组>] | show <workId> | settle <workId> | ai-generated <workId> <true|false> | add <视频文件或图片目录> [--title <标题>] | add <清单.json> | push <清单.json> [--group <组名>] [--dry-run]";
  if (sub === "push") {
    const target = pos[2];
    if (!target || (Object.hasOwn(flags, "--group") && !val("--group"))) throw new Error(usage);
    // 登记前要读本地文件算哈希，给慢磁盘留足时间。上传自己在后台跑。
    const data = await send("work.push", { manifest: resolve(target), group: val("--group"), dryRun: has("--dry-run") }, { log, timeout: 3 * 3600e3 });
    if (human) console.log(formatWorkPush(data).join("\n"));
    else out(data);
    return data;
  }
  if (sub === "list" || !sub) {
    const data = await send("work.list", { ...(val("--group") ? { group: val("--group") } : {}) }, { log });
    if (human) {
      if (data.group) console.log(`账号组：${data.group.name}`);
      if (!data.works.length) console.log("还没有作品：hifabu work add <视频文件>");
      for (const w of data.works) {
        console.log(`${w.id.padEnd(18)}${String(w.title).padEnd(24)}${w.status.label.padEnd(12)}${w.cuts} 支成片 · ${w.versions} 个版本 · ${w.publishes} 条平台稿`);
      }
    } else out(data);
    return data;
  }
  if (sub === "show") {
    const workId = pos[2];
    if (!workId) throw new Error(usage);
    const data = await send("work.show", { workId, ...(val("--group") ? { group: val("--group") } : {}) }, { log });
    if (human) {
      const w = data.work;
      console.log(`${w.title}（${w.id}）  ${w.status.label}`);
      console.log(w.ai_generated ? "AI 生成，发布时各平台会标注" : "不是 AI 生成");
      for (const c of w.cuts) {
        console.log(`  成片 ${c.title}  ${c.status.label}`);
        for (const v of c.versions) console.log(`    版本 ${v.language.padEnd(10)}${v.asset}`);
        for (const p of c.publishes) {
          console.log(`    平台稿 ${p.platform.padEnd(12)}${shownAccount(p).padEnd(16)}${p.state}${p.language ? `（${p.language}）` : ""}`);
          console.log(`      标题：${p.title || "（空）"}`);
          console.log(`      正文：${p.empty?.includes("body") ? "（没有正文）" : p.body.split("\n")[0].slice(0, 60)}`);
          console.log(`      话题：${p.empty?.includes("tags") ? "（没有话题）" : p.tags.map((t) => `#${t}`).join(" ")}`);
        }
      }
    } else out(data);
    return data;
  }
  if (sub === "settle") {
    const workId = pos[2];
    if (!workId) throw new Error(`用法：${findCommand("work.settle").cli.usage}`);
    const data = await send("work.settle", { workId }, { log });
    if (human) {
      console.log(`已收起 ${data.canceled.length + data.editsCleared.length} 条，作品页里可以逐条恢复`);
      for (const row of data.running) console.log(row.message);
    } else out(data);
    return data;
  }
  if (sub === "ai-generated") {
    const [, , workId, value] = pos;
    if (!workId || !["true", "false"].includes(value)) throw new Error(usage);
    const data = await send("work.aiGenerated", { workId, ai_generated: value === "true" }, { log });
    if (human) console.log(data.ai_generated ? "已标为 AI 生成" : "已标为不是 AI 生成");
    else out(data);
    return data;
  }
  if (sub === "add") {
    const target = pos[2];
    if (!target) throw new Error(usage);
    // 路径在这里就解析成绝对的：守护进程的工作目录不是你敲命令的目录。
    let args;
    if (extname(target).toLowerCase() === ".json") {
      if (!existsSync(target)) throw new Error(`找不到清单：${target}`);
      let manifest;
      try {
        manifest = JSON.parse(readFileSync(target, "utf8"));
      } catch (err) {
        throw new Error(`清单不是合法的 JSON：${target}（${err.message}）`);
      }
      const base = dirname(resolve(target));
      args = {
        title: val("--title") ?? manifest.title,
        ...(manifest.source ? { source: resolve(base, manifest.source) } : {}),
        cuts: (manifest.cuts ?? []).map((c) => ({
          title: c.title,
          ...(c.copy ? { copy: c.copy } : {}),
          ...(c.cover ? { cover: resolve(base, c.cover) } : {}),
          versions: (c.versions ?? []).map((v) => ({
            language: v.language,
            asset: v.asset ? resolve(base, v.asset) : v.asset,
            ...(v.cover ? { cover: resolve(base, v.cover) } : {}),
            ...(v.meta ? { meta: v.meta } : {}),
            ...(v.copy ? { copy: v.copy } : {}),
          })),
        })),
      };
    } else {
      args = { asset: resolve(target), ...(val("--title") ? { title: val("--title") } : {}) };
    }
    const data = await send("work.add", args, { log });
    if (human) {
      console.log(`${data.updated ? "已更新" : "已入库"}作品「${data.work.title}」（${data.id}）：成片 新建 ${data.cuts.created}/更新 ${data.cuts.updated}，版本 新建 ${data.versions.created}/更新 ${data.versions.updated}`);
    } else out(data);
    return data;
  }
  throw new Error(usage);
}

async function cmdComponent() {
  const command = findCommand(`component.${pos[1] ?? ""}`);
  if (!command) throw new Error(COMMANDS.filter(({ name }) => name.startsWith("component.")).map(({ cli }) => cli.usage).join("\n"));
  const takesName = Object.hasOwn(command.args, "name");
  if (pos.length !== (takesName ? 3 : 2)) throw new Error(command.cli.usage);
  const data = await send(command.name, takesName ? { name: pos[2] } : {}, { timeout: 120_000 });
  if (!human) out(data);
  else if (data.components) {
    for (const item of data.components) {
      console.log(`${item.name} · ${item.installed ? `已安装 ${item.installedVersion ?? "（版本未知）"}` : "未安装"} · 发版锁定 ${item.lockedVersion ?? "未知"}${item.size ? ` · ${formatBytes(item.size)}` : ""} · ${item.source}`);
    }
  } else if (command.name === "component.install") console.log(`${data.name} ${data.already ? "已安装，无需重复安装" : "安装完成"}`);
  else console.log(`${data.name} ${data.removed ? "已移除私有组件" : "未安装"}`);
}

async function cmdCloud() {
  const name = `cloud.${pos[1] ?? ""}`;
  const command = findCommand(name);
  const usages = COMMANDS.filter(({ name }) => name.startsWith("cloud.")).map(({ cli }) => cli.usage);
  if (!command || pos.length > 2) throw new Error(usages.join("\n"));
  const args = {};
  for (const field of ["name", "role"]) {
    const flag = `--${field}`;
    if (!Object.hasOwn(flags, flag)) continue;
    const value = val(flag);
    if (!value || !Object.hasOwn(command.args, field)) throw new Error(command.cli.usage);
    args[field] = value;
  }
  let data = await send(name, args);
  if (name === "cloud.login" && data.state === "waiting") {
    console.error(`请在浏览器核对 ${data.code} 后点「允许」。接入地址：${data.url}`);
    const deadline = data.expiresAt + 2_000;
    while (data.state === "waiting" && Date.now() < deadline) {
      await wait(700);
      data = await call("cloud.status");
    }
    if (data.state !== "linked") {
      const code = data.error_code ?? (data.state === "waiting" ? "device_link_expired" : "device_link_cancelled");
      throw Object.assign(new Error(data.message ?? "这次接入没有完成，请重新登录 Hifabu。"), { code });
    }
  }
  if (!human) out(data);
  else if (data.offline) console.log(data.message);
  else if (data.loggedIn) console.log(`${data.email} · ${data.role === "maker" ? "制作机" : "发布机"} · ${data.relayEnabled ? "传片可用" : DIRECT_TRANSFER_SETUP}`);
  else if (data.state === "waiting") console.log(`等待在浏览器里允许。核对码 ${data.code}：${data.url}`);
  else console.log(data.message ?? "这台机器未登录 Hifabu。");
}

function printDelivery(row, { showCuts = false } = {}) {
  for (const line of formatDelivery(row, { showCuts })) console.log(line);
  if (row.reason && row.state !== "failed") console.log(row.reason);
  if (row.nextStep) console.log(`下一步：${row.nextStep}`);
}

async function cmdDelivery() {
  const sub = pos[1] ?? "list";
  if (sub === "list") {
    const data = await send("delivery.list");
    if (!human) return out(data);
    if (data.warning) console.log(data.warning);
    if (!data.deliveries.length) console.log("还没有投递");
    for (const row of data.deliveries) printDelivery(row);
    return;
  }
  if (sub !== "show" || !pos[2]) throw new Error("用法：hifabu delivery list | show <投递号>");
  const data = await send("delivery.show", { id: pos[2] });
  if (human) printDelivery(data, { showCuts: true });
  else out(data);
}

async function cmdInbox() {
  const command = findCommand("inbox.status");
  if (pos[1] !== "status" || pos.length !== 2) throw new Error(command.cli.usage);
  const result = await send(command.name);
  if (!human) return out(result);
  if (!result.receiving) return console.log(`现在收不了直接交来的成片：${result.error.message}（${result.error.error_code}）`);
  console.log(`收件服务正在运行 · 端口 ${result.port} · 监听 ${result.addresses.join("、")}`);
  console.log(`正在上传 ${result.activeUploads} 个 · 已接收 ${formatBytes(result.receivedBytes)}`);
  const registration = result.lastRegistration;
  console.log(registration ? `上次登记 ${fmtTime(registration.at)} · ${registration.ok ? "成功" : `${registration.message}（${registration.error_code}）`}` : "还没有登记结果");
  const rejection = result.lastRejected;
  if (rejection) console.log(`上次拒绝 ${fmtTime(rejection.at)} · ${rejection.message}（${rejection.error_code}）`);
}

/** hifabu relay serve|status|connect|pull|token（#226）。serve 是云端（volc1）上跑的中转，不需要数据库。 */
async function cmdRelay() {
  const sub = pos[1];
  const log = (m) => human && console.log(m);
  const usage = "用法：hifabu relay serve [--port 8790] [--data <目录>] | status | connect <地址> --token <token> [--push] [--group <默认组名>] | disconnect | pull | retry <投递号> | dismiss <投递号> | token push|pull";
  if (sub === "serve") {
    const { mkdirSync, chmodSync: chmod } = await import("node:fs");
    const { randomBytes } = await import("node:crypto");
    const p = paths();
    mkdirSync(p.config, { recursive: true, mode: 0o700 });
    const cfg = readConfig().relay ?? {};
    const { machine_public_key_file: keyFile, allow_legacy_tokens: legacy = keyFile == null } = cfg;
    if (typeof legacy !== "boolean") throw new Error("relay.allow_legacy_tokens 必须为 true 或 false");
    const machinePublicKey = keyFile == null ? undefined : readFileSync(keyFile, "utf8");
    if (machinePublicKey != null && !machinePublicKey.startsWith("-----BEGIN PUBLIC KEY-----")) {
      throw new Error("relay.machine_public_key_file 必须指向 Hifabu 的 PEM 公钥文件");
    }
    const fresh = {};
    if (legacy) {
      for (const k of ["push_token", "pull_token"]) if (!cfg[k]) fresh[k] = randomBytes(24).toString("base64url");
    }
    if (Object.keys(fresh).length) {
      updateConfig({ relay: fresh });
      chmod(p.configFile, 0o600);
      console.error("[relay] 已生成缺少的 token，写入 config.json（权限 600）；用 hifabu relay token push|pull 取出");
    }
    const dataDir = val("--data") ?? cfg.data_dir ?? join(p.state, "relay");
    const port = Number(val("--port") ?? cfg.port ?? 8790);
    const relay = createRelayServer({ dataDir, pushToken: fresh.push_token ?? cfg.push_token, pullToken: fresh.pull_token ?? cfg.pull_token, machinePublicKey, allowLegacyTokens: legacy, log: (m) => console.error(m) });
    const bound = await relay.listen({ port });
    console.error(`[relay] 监听 127.0.0.1:${bound}（数据目录 ${dataDir}）；HTTPS 由反向代理提供`);
    for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => relay.close().then(() => process.exit(0)));
    await new Promise(() => {});
  }
  if (sub === "token") {
    const which = pos[2];
    if (!["push", "pull"].includes(which)) throw new Error(usage);
    const token = readConfig().relay?.[`${which}_token`];
    if (!token) throw new Error("还没有这个 token：先在云端 hifabu relay serve 一次，它会自动生成");
    console.log(token);
    return;
  }
  if (sub === "status") {
    const data = await send("relay.status", {}, { log });
    if (human) {
      const label = { offline: "离线模式，跳过拉取", not_configured: "没配置", never: "已配置，还没拉取过", ok: "正常", error: "连不上" }[data.connection];
      console.log(`中转：${label}${data.url ? `（${data.url}）` : ""}`);
      if (data.lastPullAt) console.log(`上次拉取：${new Date(data.lastPullAt).toLocaleString()}`);
      if (data.lastError) console.log(`上次出错：${data.lastError.message}`);
      for (const d of data.downloading) console.log(`正在下载：${d.id} ${d.name} ${d.percent}%`);
      console.log(`每 ${data.intervalMinutes} 分钟拉取一次；还没拉完的投递 ${data.pending} 个`);
      for (const f of data.failures) console.log(`没入库：${f.id}：${f.message}`);
    } else out(data);
    return data;
  }
  if (sub === "disconnect") {
    const data = await send("relay.disconnect", {}, { log });
    if (human) console.log(data.message);
    else out(data);
    return data;
  }
  if (sub === "connect") {
    if (!pos[2] || !val("--token") || (Object.hasOwn(flags, "--group") && !val("--group"))) throw new Error(usage);
    const data = await send("relay.connect", { url: pos[2], token: val("--token"), push: has("--push"), group: val("--group") }, { log });
    if (human) {
      console.log(data.message);
      if (data.defaultGroup) console.log(`默认交给账号组「${data.defaultGroup}」`);
    }
    else out(data);
    return data;
  }
  if (sub === "retry") {
    const command = findCommand("relay.retry");
    if (!pos[2] || pos.length !== 3) throw new Error(command.cli.usage);
    const data = await send(command.name, { id: pos[2] }, { log, timeout: 3 * 3600e3 });
    if (human) console.log(data.state === "ingested" ? "已收下，到「今天」确认平台稿" : data.reason);
    else out(data);
    return data;
  }
  if (sub === "dismiss") {
    const command = findCommand("relay.dismiss");
    if (!pos[2] || pos.length !== 3) throw new Error(command.cli.usage);
    const data = await send(command.name, { id: pos[2] }, { log });
    if (human) console.log("这台发布机不再收这一期。");
    else out(data);
    return data;
  }
  if (sub === "pull") {
    // 不沉默（ACC-relay-06）：先说有几个投递，每个开始/结束各一行，下载中每 10 秒报一次大小，最后汇总。
    // 进度行 human 时走 stdout，--json 时走 stderr，不污染 JSON。
    const say = (m) => (human ? console.log(m) : console.error(m));
    const mb = (n) => `${(n / 1048576).toFixed(n >= 10485760 ? 0 : 1)}MB`;
    const nameOf = (i) => (i.title ? `「${i.title}」` : i.id);
    const t0 = Date.now();
    const seen = new Set();
    let announced = false;
    let lastBytesAt = 0;
    const render = (st) => {
      const rd = st.round;
      if (!rd || (rd.finishedAt && rd.finishedAt < t0)) return; // 上一轮留下的，不是这次的
      if (!announced && (rd.total > 0 || rd.finishedAt)) {
        announced = true;
        say(rd.total ? `这一轮有 ${rd.total} 个投递` : "没有新投递");
      }
      for (const it of rd.items) {
        const tag = `${it.index}/${rd.total}`;
        if (!seen.has(`${it.id}:begin`)) {
          seen.add(`${it.id}:begin`);
          say(`正在下载 ${tag}：${nameOf(it)}${it.size != null ? `，${mb(it.size)}` : ""}`);
        }
        if (it.state !== "downloading" && !seen.has(`${it.id}:end`)) {
          seen.add(`${it.id}:end`);
          if (it.state === "ingested") say(`已入库 ${tag}：${nameOf(it)}，平台稿 ${it.drafts ?? 0} 条待确认`);
          else if (it.state === "failed") say(`没入库 ${tag}：${nameOf(it)}：${it.reason}`);
          else say(`没下完 ${tag}：${nameOf(it)}：${it.reason}（下一轮接着下）`);
        }
      }
      const d = st.downloading?.[0];
      if (d && Date.now() - lastBytesAt >= 10e3) {
        lastBytesAt = Date.now();
        say(`  下载中：${d.title ? `「${d.title}」` : d.name} ${mb(d.received)}/${mb(d.total)}（${d.percent}%）`);
      }
    };
    const first = await send("relay.status", {}, { log });
    const joined = first.pulling;
    if (joined) say("后台正在拉取，进度：");
    let finished = false;
    const job = joined
      ? (async () => {
          while ((await send("relay.status", {}, { log })).pulling) await new Promise((r) => setTimeout(r, 1000));
        })()
      : send("relay.pull", {}, { log, timeout: 3 * 3600e3 });
    const ticker = (async () => {
      while (!finished) {
        await send("relay.status", {}, { log }).then(render, () => {});
        await new Promise((r) => setTimeout(r, 1000));
      }
    })();
    let data;
    try {
      data = await job;
    } finally {
      finished = true;
      await ticker;
    }
    const last = await send("relay.status", {}, { log });
    render(last);
    const items = last.round?.items ?? [];
    const pick = (state) => items.filter((i) => i.state === state);
    const result = joined || !data
      ? { ingested: pick("ingested").map((i) => i.id), failed: pick("failed").map((i) => ({ id: i.id, reason: i.reason })), pending: pick("pending").map((i) => ({ id: i.id, error: i.reason })) }
      : data;
    const bad = result.failed.map((f) => `${nameOf(items.find((i) => i.id === f.id) ?? f)}：${f.reason}`);
    say(`汇总：入库 ${result.ingested.length}，失败 ${result.failed.length}${bad.length ? `（${bad.join("；")}）` : ""}，没下完 ${result.pending.length}${result.ingested.length ? "；去「今天」页确认平台稿" : ""}`);
    if (!human) out(result);
    return result;
  }
  throw new Error(usage);
}

async function cmdPlan() {
  const sub = pos[1] ?? "show";
  const log = (m) => human && console.log(m);
  const usage = "用法：hifabu plan show | hifabu plan set --to <平台,平台> [--kind video|image] [--lang zh|en] [--delay-days N] [--remove] | hifabu plan reset | hifabu plan apply <cutId> [--accounts a,b] [--group <组>]";
  const groupArg = val("--group") ? { group: val("--group") } : {};
  const printPlan = (data) => {
    console.log(`发布方案 · ${data.group?.name ?? "（没有账号组）"}${data.isDefault ? "（默认方案）" : ""}`);
    for (const r of data.rows) console.log(`  ${r.label.padEnd(14)}→ ${r.platforms.map((p) => p.name).join("、") || "（还没有接入平台）"}  ${r.rhythm}`);
    console.log("平台规则（每个账号）：");
    for (const r of data.rules) console.log(`  ${r.name.padEnd(10)}每天最多 ${r.dailyCap} 条，两条至少隔 ${r.minGapMinutes} 分钟${r.isDefault ? "（默认值）" : ""}`);
  };
  if (sub === "show" || sub === "set" || sub === "reset") {
    let data;
    if (sub === "show") data = await send("plan.show", groupArg, { log });
    else if (sub === "reset") data = await send("plan.reset", groupArg, { log });
    else {
      const to = val("--to");
      const remove = has("--remove");
      if (!to && !remove) throw new Error(usage);
      const days = val("--delay-days");
      data = await send(
        "plan.set",
        {
          ...(val("--kind") ? { kind: val("--kind") } : {}),
          ...(val("--lang") ? { language: val("--lang") } : {}),
          ...(to ? { platforms: String(to).split(",").map((x) => x.trim()).filter(Boolean) } : {}),
          ...(days != null ? { delayDays: Number(days) } : {}),
          ...(remove ? { remove: true } : {}),
          ...groupArg,
        },
        { log },
      );
    }
    if (human) printPlan(data);
    else out(data);
    return data;
  }
  if (sub !== "apply") throw new Error(usage);
  const cutId = pos[2];
  if (!cutId) throw new Error(usage);
  const accounts = val("--accounts");
  const args = {
    cutId,
    ...(accounts ? { accounts: String(accounts).split(",").map((x) => x.trim()).filter(Boolean) } : {}),
    ...groupArg,
  };
  const data = await send("plan.apply", args, { log });
  if (human) {
    console.log(`成片「${data.cutTitle}」（${data.cutId}，${data.language} 版）`);
    console.log(`建了 ${data.created.length} 条平台稿（都是待确认，不会自动发）`);
    for (const p of data.created) {
      console.log(`  ${p.platform.padEnd(12)}${shownAccountById(p).padEnd(16)}建议 ${clock(p.suggestedAt)}  ${p.publishId}`);
      console.log(`    标题：${p.title}${p.empty.includes("body") ? " · 没有正文" : ""}${p.empty.includes("tags") ? " · 没有话题" : ""}`);
    }
    for (const p of data.skipped) console.log(`跳过 ${p.platform} ${shownAccountById(p)}：${p.reason}（${p.publishId}）`);
    for (const p of data.rejected) console.log(`没建 ${p.platform} ${shownAccountById(p)}：${p.reason}`);
    if (data.next) console.log(data.next);
  } else out(data);
  return data;
}

async function cmdGroup() {
  const sub = pos[1];
  const log = (m) => human && console.log(m);
  if (sub === "list" || !sub) {
    const data = await send("group.list", {}, { log });
    if (human) {
      if (!data.groups.length) console.log("还没有账号组：hifabu group add <名字>");
      for (const g of data.groups) {
        const mark = data.current?.id === g.id ? "*" : " ";
        console.log(`${mark} ${g.id.padEnd(16)}${String(g.name).padEnd(18)}${g.account_count} 个账号`);
      }
    } else out(data);
    return data;
  }
  if (sub === "add") {
    const name = pos.slice(2).join(" ") || val("--name");
    if (!name) throw new Error("用法：hifabu group add <名字>");
    const data = await send("group.add", { name }, { log });
    if (human) console.log(`${data.existed ? "已存在并切换到" : "已新建并进入"}账号组 ${data.name}（${data.id}）\n${data.next}`);
    else out(data);
    return data;
  }
  if (sub === "rename") {
    const group = pos[2];
    const name = pos.slice(3).join(" ");
    if (!group || !name) throw new Error("用法：hifabu group rename <组 id 或名字> <新名字>");
    const data = await send("group.rename", { group, name }, { log });
    if (human) console.log(data.changed ? `账号组改名：${data.previous} → ${data.name}` : `名字没变：${data.name}`);
    else out(data);
    return data;
  }
  if (sub === "use") {
    const group = pos[2];
    if (!group) throw new Error("用法：hifabu group use <组 id 或名字>");
    const data = await send("group.use", { group }, { log });
    if (human) console.log(`当前账号组 → ${data.current.name}`);
    else out(data);
    return data;
  }
  throw new Error("用法：hifabu group list | add <名字> | use <组> | rename <组> <新名字>");
}

/** hifabu cut edit：改一支成片的内容（cut.edit）。平台稿的改动用 --platforms 给 JSON 或 JSON 文件。 */
async function cmdCut() {
  const [sub] = pos.slice(1);
  if (sub !== "edit") throw new Error("用法：hifabu cut edit <cutId> --rev <版本号> [--lang <语言>] [--title <通用标题>] [--body <通用正文>] [--tags <话题,逗号分隔>] [--platforms <JSON或文件>]");
  const cutId = pos[2];
  const rev = val("--rev") != null ? Number(val("--rev")) : NaN;
  if (!cutId || !Number.isInteger(rev)) throw new Error("用法：hifabu cut edit <cutId> --rev <版本号>（版本号在 hifabu work show 里，每支成片一个）…");
  const tags = val("--tags") != null ? val("--tags").split(/[,，]/).map((t) => t.trim().replace(/^#/, "")).filter(Boolean) : undefined;
  const generic = {
    ...(val("--title") != null ? { title: val("--title") } : {}),
    ...(val("--body") != null ? { body: val("--body") } : {}),
    ...(tags !== undefined ? { tags } : {}),
  };
  let platforms;
  if (val("--platforms") != null) {
    const raw = val("--platforms");
    platforms = JSON.parse(existsSync(raw) ? readFileSync(raw, "utf8") : raw);
  }
  const data = await send(
    "cut.edit",
    { cutId, rev, ...(val("--lang") ? { language: val("--lang") } : {}), ...(Object.keys(generic).length ? { generic } : {}), ...(platforms ? { platforms } : {}) },
    { log },
  );
  if (human) {
    console.log(`已改「${data.title}」，版本号 ${data.rev}${data.note ? `。${data.note}` : ""}`);
    for (const p of data.publishes) console.log(`  ${platformLabelOf(p.platform).padEnd(10)}${p.title}${p.ownFields.length ? `（单独写的：${p.ownFields.join("、")}）` : "（跟通用）"}`);
  } else out(data);
  return data;
}

/** 一起改发布时间。--items 是 JSON 或装着 JSON 的文件；返回里的 undo 原样传回来就是撤销。 */
async function cmdReschedule(log) {
  const usageText = `用法：${findCommand("publish.reschedule").cli.usage}`;
  const raw = val("--items");
  if (!raw) throw new Error(usageText);
  const amount = (flag) => {
    if (!Object.hasOwn(flags, flag)) return undefined;
    const n = Number(val(flag));
    if (!val(flag) || !Number.isInteger(n)) throw new Error(usageText);
    return n;
  };
  const items = JSON.parse(existsSync(raw) ? readFileSync(raw, "utf8") : raw);
  const days = amount("--days");
  const hours = amount("--hours");
  const requestId = val("--request-id") ?? randomUUID();
  let data;
  try {
    data = await send("publish.reschedule", {
      requestId,
      items,
      ...(days !== undefined ? { days } : {}),
      ...(hours !== undefined ? { hours } : {}),
      ...(val("--time-zone") ? { timeZone: val("--time-zone") } : {}),
    }, { log });
  } catch (err) {
    // 回执丢失时要用同一个编号重试，所以失败也要让人拿得到编号。
    throw Object.assign(err, { requestId });
  }
  if (human) {
    console.log(data.saved ? `已改 ${data.moved.length} 条（请求编号 ${data.requestId}）` : "时间没有变化，什么都没改");
    for (const m of data.moved) console.log(`  ${rescheduleLabel(m.platform).padEnd(10)}${m.from === m.to ? `${fmtTime(m.to)}（${m.timeSource === "user" ? "已定" : "恢复原来的来源"}）` : `${fmtTime(m.from)} → ${fmtTime(m.to)}`}  ${m.publishId}`);
    // 不拼成一行命令：各系统的引号规则不一样。
    if (data.saved) console.log(`撤销数据（存成文件后用 --items 传回）：\n${JSON.stringify(data.undo)}`);
  } else out(data);
  return data;
}

async function cmdPublish() {
  const sub = pos[1];
  const log = (m) => human && console.log(m);

  if (sub === "list") {
    const from = parseBound(val("--from"));
    const to = parseBound(val("--to"), { end: true });
    const data = await send("publish.list", {
      ...(val("--state") ? { state: val("--state") } : {}),
      ...(val("--platform") ? { platform: val("--platform") } : {}),
      ...(val("--group") ? { group: val("--group") } : {}),
      ...(from != null ? { from } : {}),
      ...(to != null ? { to } : {}),
    });
    if (human && data.quota) {
      // 日历口径（作品页的周 / 月视图同一份数据）：时间、状态、平台、作品·成片。
      for (const r of data.rows) console.log(`${fmtTime(r.at).padEnd(22)}${r.calLabel.padEnd(8)}${r.platform.padEnd(12)}${r.state === "pending_confirm" && r.timeSource === "system" ? "建议时间，还没定  " : ""}${r.title}${r.cutCount > 1 && r.cutTitle ? ` · ${r.cutTitle}` : ""}`);
      if (!data.rows.length) console.log("这段时间没有安排");
      for (const q of data.quota) console.log(`额度 ${q.day} ${q.platform} ${q.used} / ${q.cap}${q.over ? "  超了" : ""}`);
    } else if (human) {
      for (const r of data.rows) console.log(`${r.id.padEnd(16)}${r.platform.padEnd(10)}${r.state.padEnd(18)}${String(r.title).slice(0, 30)}`);
      if (!data.rows.length) console.log("还没有发布：hifabu publish <素材> --to <平台>");
    } else out(data);
    return data;
  }

  if (sub === "reschedule") return cmdReschedule(log);

  // 发布前人确认（#146）。
  if (sub === "approve") {
    const cutId = val("--cut");
    const publishId = val("--publish") ?? (!cutId ? pos[2] : undefined);
    if (!cutId && !publishId && !val("--seen")) throw new Error(`用法：${findCommand("publish.approve").cli.usage}`);
    const when = val("--when");
    if (Object.hasOwn(flags, "--when") && !when) throw new Error("--when 要给发布方式，例如 next_available");
    if (when && has("--now")) throw new Error("--now 和 --when 只能选一个");
    // 没人定过时间的稿：不带 --at 会给出具体时间和一条带核对标记的命令，看过再运行它才确认（ACC-user-time-02）。
    const at = parseSchedule(val("--at"));
    const seen = val("--seen")?.split(",").filter(Boolean);
    const data = await send("publish.approve", { cutId, publishId, when: has("--now") ? "now" : when, ...(at != null ? { at } : {}), ...(seen?.length ? { seen } : {}) }, { log });
    if (human) {
      if (data.blocked?.length) console.log(data.message ?? [`已确认 ${data.approved.length} 条`,
        ...data.blocked.map((b) => `${platformLabelOf(b.platform)}：${b.reason}，没带上`)].join("；"));
      for (const a of data.approved) console.log(`已确认 ${platformLabelOf(a.platform).padEnd(12)}${a.publishId}  ${a.scheduledAt ? fmtTime(a.scheduledAt) : "尽快"}${a.shifted ? `（原定 ${fmtTime(a.originalAt)}，已顺延）` : ""}`);
      for (const x of data.held ?? []) console.log(`没发 ${platformLabelOf(x.platform)} ${x.publishId}：${x.reason}`);
      for (const x of data.incomplete ?? []) console.log(`还不能确认 ${platformLabelOf(x.platform)} ${x.publishId}：${x.reason}`);
    } else out(data);
    return data;
  }

  if (sub === "skip") {
    const publishId = val("--publish");
    const cutId = val("--cut") ?? pos[2];
    if (!cutId && !publishId) throw new Error(`用法：${findCommand("publish.skip").cli.usage}`);
    const data = await send("publish.skip", { cutId, publishId }, { log });
    if (human) {
      if (publishId) console.log(`${publishId} 先不发`);
      else if (data.already) console.log(`「${data.title}」已经是先不发`);
      else console.log(`先不发「${data.title}」：${data.skipped.map((x) => x.platform).join("、")}。${data.next}`);
    } else out(data);
    return data;
  }

  if (sub === "edit") {
    const publishId = pos[2];
    const at = val("--at") != null ? parseSchedule(val("--at")) : null;
    const visibility = val("--visibility");
    if (Object.hasOwn(flags, "--visibility") && !visibility) throw new Error("--visibility 要给 YouTube 的可见范围：public / friends / private");
    // 开关三态：--comment 开、--no-comment 关、都不写 = 不改。
    const toggle = (name) => (has(`--${name}`) ? true : has(`--no-${name}`) ? false : undefined);
    const tiktok = {
      ...(val("--privacy") != null ? { privacy: val("--privacy") } : {}),
      ...(val("--caption") != null ? { caption: val("--caption") } : {}),
      ...Object.fromEntries(["comment", "duet", "stitch", "draft"].map((n) => [n, toggle(n)]).filter(([, v]) => v !== undefined)),
      commercial: toggle("commercial"),
      brandOrganic: toggle("brand-organic"),
      brandContent: toggle("brand-content"),
    };
    // 话题用逗号分隔（半角或全角）；--tags "" 表示清空话题。
    const tags = val("--tags") != null ? val("--tags").split(/[,，]/).map((t) => t.trim().replace(/^#/, "")).filter(Boolean) : undefined;
    const body = val("--body");
    if (!publishId || (val("--title") == null && body == null && tags === undefined && at == null && visibility == null && !Object.values(tiktok).some((v) => v !== undefined))) {
      throw new Error(`用法：${findCommand("publish.edit").cli.usage} [--visibility public|friends|private]`);
    }
    const data = await send("publish.edit", { publishId, title: val("--title"), body, tags, at: at ?? undefined, visibility, ...tiktok }, { log });
    if (human) {
      console.log(`已改 ${platformLabelOf(data.platform)} ${data.publishId}：${data.title ? `标题「${data.title}」 ` : ""}${data.scheduledAt ? fmtTime(data.scheduledAt) : ""}`);
      if (data.visibility) console.log(`  谁能看到：${{ public: "公开", friends: "不公开", private: "私享" }[data.visibility]}`);
      if (data.tiktok) {
        const on = (v) => (v ? "开" : "关");
        console.log(`  隐私级别：${data.tiktok.privacy_level ?? "（还没选，没选不能发）"}  评论 ${on(data.tiktok.allow_comment)} / 合拍 ${on(data.tiktok.allow_duet)} / 拼接 ${on(data.tiktok.allow_stitch)}`);
        console.log(`  文案：${data.tiktok.caption ?? "（沿用标题）"}  去向：${data.tiktok.draft ? "送到 TikTok 草稿箱" : "直接发布（Post）"}`);
        if (data.tiktok.commercial_content != null) {
          console.log(`  商业内容：${on(data.tiktok.commercial_content)}  自有品牌 ${on(data.tiktok.brand_organic_toggle)} / 付费合作 ${on(data.tiktok.brand_content_toggle)}`);
        }
      }
    }
    else out(data);
    return data;
  }

  if (["now", "manual"].includes(sub)) {
    const publishId = pos[2];
    if (!publishId) throw new Error(`用法：hifabu publish ${sub} <publishId>`);
    const data = await send(`publish.${sub}`, { publishId }, { log });
    if (human) console.log(`${publishId} → ${data.state}${data.next ? `。${data.next}` : ""}`);
    else out(data);
    return data;
  }

  const editResultCommand = sub === "mark-edited" ? "publish.markEdited" : sub === "discard-edit" ? "publish.discardEdit" : null;
  if (editResultCommand) {
    const publishId = pos[2];
    const deliveryId = val("--delivery-id");
    if (!publishId || (Object.hasOwn(flags, "--delivery-id") && !deliveryId)) {
      throw new Error(`用法：${findCommand(editResultCommand).cli.usage}`);
    }
    const data = await send(editResultCommand, { publishId, ...(deliveryId && { deliveryId }) }, { log });
    if (human) console.log(`${publishId}：${data.message}`);
    else out(data);
    return data;
  }

  if (["retry", "release", "confirm", "drop", "restore", "ack", "unskip"].includes(sub)) {
    const command = findCommand(`publish.${sub}`);
    const publishId = pos[2];
    const wantsUrl = sub === "confirm" && Object.hasOwn(flags, "--url");
    const url = val("--url");
    const wantsFollowup = sub === "ack" && Object.hasOwn(flags, "--followup-kind");
    const followupKind = val("--followup-kind");
    if (!publishId || (wantsUrl && !url) || (wantsFollowup && !followupKind)) throw new Error(`用法：${command.cli.usage}`);
    const data = await send(command.name, {
      publishId,
      ...(sub === "retry" && has("--again") ? { again: true } : {}),
      ...(wantsUrl ? { url } : {}),
      ...(wantsFollowup ? { followupKind } : {}),
    }, { log, ...(sub === "retry" ? { timeout: 120_000 } : {}) });
    if (human && wantsFollowup) console.log(`${publishId}：${data.message}`);
    else if (human && sub === "restore") console.log([`${publishId} 已恢复为待确认`, data.reconfirmReason].filter(Boolean).join("\n"));
    else if (human) console.log([`${publishId} → ${sub === "ack" ? "知道了" : data.state}`, data.message, data.next].filter(Boolean).join("\n"));
    else out(data);
    return data;
  }

  const asset = sub;
  if (!asset) throw new Error("用法：hifabu publish <素材> --to tiktok,bilibili [--title] [--schedule 2h] [--visibility] [--dry-run]");
  const to = (val("--to") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!to.length) throw new Error("要指定平台：--to tiktok,bilibili");
  const args = {
    asset,
    to,
    ...(val("--group") ? { group: val("--group") } : {}),
    ...(val("--title") ? { title: val("--title") } : {}),
    ...(val("--body") ? { body: val("--body") } : {}),
    ...(val("--tags") ? { tags: String(val("--tags")).split(",").map((s) => s.trim()).filter(Boolean) } : {}),
    ...(val("--visibility") ? { visibility: val("--visibility") } : {}),
    ...(parseSchedule(val("--schedule")) ? { schedule: parseSchedule(val("--schedule")) } : {}),
    ...(has("--dry-run") ? { dryRun: true } : {}),
  };
  const data = await send("publish.create", args, { log });
  if (human) {
    if (data.group) console.log(`账号组：${data.group.name}${val("--group") ? "" : "（当前组）"}`);
    for (const w of data.warnings ?? []) console.log(`注意：${w.reason}`);
    if (data.dryRun) {
      console.log(`试运行：${data.work.title} → ${data.publishes.map((p) => p.platform).join("、")}`);
      for (const p of data.publishes) {
        const v = p.preview;
        if (!v) continue;
        if (v.error) {
          console.log(`  ${p.platform}：发不出去（${v.error.code}）${v.error.message}`);
          continue;
        }
        const sn = v.resource?.snippet ?? {};
        const st = v.resource?.status ?? {};
        console.log(`  ${p.platform} 将提交：`);
        console.log(`    标题：${sn.title ?? ""}`);
        console.log(`    简介：${(sn.description ?? "").replace(/\n/g, " ⏎ ")}`);
        console.log(`    标签：${(sn.tags ?? []).join("、") || "（无）"}`);
        console.log(`    类目：${sn.categoryId ?? "（默认）"}`);
        console.log(`    可见性：${st.privacyStatus ?? ""}${st.publishAt ? `，预约 ${st.publishAt} 公开` : ""}`);
        if (v.estimatedQuota != null) console.log(`    预计配额：${typeof v.estimatedQuota === "object" ? `上传 ${v.estimatedQuota.inserts} 次 + 其余 ${v.estimatedQuota.units} 单位` : v.estimatedQuota}`);
      }
      console.log("没有写入任何行，也没有对外动作");
    } else {
      console.log(`已创建 ${data.publishes.length} 条发布，等你确认（确认前不会发）：`);
      for (const p of data.publishes) console.log(`  ${p.platform.padEnd(12)}${shownAccount(getPublish(p.publishId) ?? p).padEnd(18)}${p.publishId}`);
      if (data.next) console.log(data.next);
    }
  } else out(data);
  return data;
}

async function cmdSamples() {
  const command = findCommand(`samples.${pos[1] ?? ""}`);
  if (!command) throw new Error(COMMANDS.filter(({ name }) => name.startsWith("samples.")).map(({ cli }) => cli.usage).join("\n"));
  const [parameter] = Object.keys(command.args);
  if (pos.length !== (parameter ? 3 : 2)) throw new Error(command.cli.usage);
  const data = await send(command.name, parameter ? { [parameter]: pos[2] } : {}, { timeout: 100_000 });
  out(data);
}

async function cmdCollect() {
  if (pos[1] === "status") {
    const data = await send("collect.status", val("--group") ? { group: val("--group") } : {});
    if (human) {
      if (!data.accounts.length) console.log("这个账号组还没有账号");
      for (const account of data.accounts) {
        const { budget, backfill, pausedUntil, pauseReason, lastCollectedAt } = account;
        console.log(`${shownAccountById(account)} · ${budget.day} 会话 ${budget.sessions}/${budget.sessionLimit} · 翻页 ${budget.pages}/${budget.pageLimit}${budget.listSessionLimit ? ` · 作品列表 ${budget.listSessions}/${budget.listSessionLimit}` : ""}`);
        if (lastCollectedAt) console.log(`  最近采集 ${clock(lastCollectedAt)}`);
        if (account.state === "expired") console.log("  登录过期，重新登录后继续采集");
        if (pausedUntil) console.log(`  ${pausedUntil === Number.MAX_SAFE_INTEGER ? "等待手动恢复" : `暂停到 ${clock(pausedUntil)}`} · ${pauseReason}`);
        if (backfill && ["queued", "running"].includes(backfill.state)) console.log(`  过去 90 天已取 ${backfill.posts} 条作品`);
      }
    } else out(data);
    return data;
  }
  const data = await send("collect.now", { ...(val("--platform") ? { platform: val("--platform") } : {}), ...(val("--publish") ? { publishId: val("--publish") } : {}) }, { log: (m) => human && console.log(m) });
  if (human) {
    if (data.queued || !data.message) console.log(`已排 ${data.queued} 个采集任务`);
    if (data.message) console.log(data.message);
  }
  else out(data);
  return data;
}

async function cmdSetup() {
  const data = await send("setup.status", {});
  if (human) {
    console.log(`接入进度 ${data.done}/${data.total}${data.nextStep ? ` · 下一步：${data.steps.find((s) => s.id === data.nextStep)?.title}` : ""}`);
    for (const step of data.steps) {
      const mark = step.status === "ok" ? "✓" : step.status === "blocked" ? "✗" : "○";
      console.log(`${mark} ${step.title.padEnd(12)}${step.intent}`);
      for (const c of step.checks) {
        console.log(`    ${c.ok ? "·" : "!"} ${c.detail}`);
      }
    }
  } else out(data);
  return data;
}

async function cmdPlatforms() {
  const data = await send("platform.list", {});
  if (human) {
    for (const p of data.platforms) {
      const login = p.qrLogin ? `  扫码登录：${p.qrLogin.scanWith}` : "";
      console.log(`${p.platform.padEnd(12)}发布=${p.publish.padEnd(5)}采集=${p.collect.padEnd(5)}${p.ready ? `  不可用：${p.ready}` : "  可用"}${login}`);
    }
  } else out(data);
  return data;
}

async function cmdRuns() {
  const data = await send("run.list", {
    ...(has("--failed") ? { state: "failed" } : val("--state") ? { state: val("--state") } : {}),
    ...(val("--group") ? { group: val("--group") } : {}),
  });
  if (human) {
    if (data.group) console.log(`账号组：${data.group.name}`);
    for (const r of data.rows) console.log(`${r.kind.padEnd(9)}${String(r.state).padEnd(10)}${String(r.target_id).padEnd(18)}${r.attempts}/${data.retry_limit ?? "?"} 次  ${r.last_error ?? ""}`);
    if (!data.rows.length) console.log("队列是空的");
  } else out(data);
  return data;
}

async function cmdMachine() {
  const data = await send("machine.status", val("--group") ? { group: val("--group") } : {});
  if (human) {
    const ago = data.heartbeatAgeMs == null ? "还没有心跳" : `${Math.max(1, Math.round(data.heartbeatAgeMs / 60e3))} 分钟内有心跳`;
    console.log(`发布机：${data.online ? "在线" : "不在线"}（${ago}）`);
    console.log(`排着要发：${data.queued.count} 条${data.queued.nextAt ? `，最近一条 ${clock(data.queued.nextAt)}` : ""}`);
    console.log(`正在发：${data.running.count || "没有"}`);
    console.log(`等你确认：${data.awaiting.count} 条（没确认的到时间也不会发）`);
  } else out(data);
  return data;
}

/** 发布机出口位置（#310）：accept 先查看，带确认码和 --yes 才提交。 */
async function cmdEgress() {
  const sub = pos[1] ?? "status";
  const group = val("--group") ? { group: val("--group") } : {};
  const account = val("--account") ? { accountId: val("--account") } : {};
  const code = val("--code");
  const preview = sub === "accept" && !code;
  const showPaused = (a) => {
    const place = a.locationUnknown
      ? `现在查不到${a.lastKnown?.countryName ? `，上次测到 ${a.lastKnown.countryName}` : ""}`
      : `现在 ${a.now?.countryName}${a.now?.city ? ` ${a.now.city}` : ""}`;
    console.log(`暂停发布：${a.platform} ${shownAccountById(a)}（平时 ${a.baseline?.countryName}，${place}）`);
  };
  if (preview) {
    const { confirmation } = await send("egress.status", { ...group, ...account });
    if (human) {
      for (const a of confirmation.accounts) showPaused(a);
      if (confirmation.code) console.log(`确认码：${confirmation.code}（确认用新位置时加 --yes --code）`);
      else if (confirmation.accounts.length) console.log(confirmation.accounts.find((a) => a.locationUnknown).note);
      else console.log("没有待确认的账号");
    } else out({ confirmation });
    return { confirmation };
  }
  const before = sub === "recheck" && human ? await send("egress.status", group) : null;
  const data =
    sub === "recheck" ? await send("egress.recheck", group)
    : sub === "geodb" ? await send("egress.geodb", group)
    : sub === "accept" ? await send("egress.accept", { ...group, ...account, confirm: has("--yes"), confirmationCode: code })
    : sub === "wait" ? await send("egress.wait", { ...group, ...account })
    : sub === "status" ? await send("egress.status", group)
    : (() => { throw new Error(`没有 hifabu egress ${sub}：可用 status、recheck、geodb、accept、wait`); })();
  if (human) {
    for (const l of data.lines) console.log(`${l.label}：${l.error ? l.error : `${l.place}  ${l.ip}${l.datacenter ? "  机房线路，可能是代理" : ""}`}`);
    if (!data.lines.length) console.log("还没有探测过出口位置");
    for (const a of data.paused) showPaused(a);
    if (before?.paused.length) {
      if (data.paused.some((a) => a.locationUnknown)) console.log("这次没查到位置，先继续暂停");
      else if (data.pausedCount) console.log("还没回到平时的位置，继续暂停");
      else {
        const restored = data.accounts.filter((a) => !a.locationUnknown && before.paused.some((p) =>
          p.accountId === a.accountId && p.baseline?.country === a.now?.country));
        const places = [...new Set(restored.map((a) => [a.baseline.countryName, a.baseline.city].filter(Boolean).join(" ")))];
        if (places.length) console.log(`位置回到${places.join("、")}了，已恢复发布`);
      }
    }
    for (const n of data.notes) console.log(n);
    console.log(data.source);
  } else out(data);
  return data;
}

async function cmdEvents() {
  const data = await send("event.list", {
    ...(val("--since") ? { since: Number(val("--since")) } : {}),
    ...(val("--limit") ? { limit: Number(val("--limit")) } : {}),
  });
  if (human) {
    for (const e of data.rows) console.log(`${new Date(e.created_at).toLocaleString()}  ${e.type.padEnd(24)}${e.severity}`);
  } else out(data);
  return data;
}

async function cmdApproval() {
  const sub = pos[1] ?? "list";
  const log = (m) => human && console.log(m);

  if (sub === "list") {
    const [pending, failed] = await Promise.all([
      send("publish.list", { state: "notify_pending" }),
      send("publish.list", { state: "failed" }),
    ]);
    const rows = [...pending.rows, ...failed.rows];
    if (human) {
      for (const r of rows) console.log(`${r.id.padEnd(16)}${r.platform.padEnd(10)}${String(r.title ?? "").slice(0, 36)}`);
      if (!rows.length) console.log("没有需要拍板的发布");
    } else out(rows);
    return rows;
  }

  if (sub === "link") {
    const publishId = pos[2];
    if (!publishId) throw new Error("用法：hifabu approval link <publishId>");
    const data = await send("approval.link", { publishId });
    if (human) console.log(data.url);
    else out(data);
    return data;
  }

  if (sub === "apply" || sub === "retry" || sub === "cancel") {
    const token = sub === "apply" ? pos[2] : pos[2];
    const decision = sub === "cancel" ? "cancel" : sub === "apply" ? (pos[3] ?? "retry") : sub;
    if (!token) throw new Error("用法：hifabu approval apply <token> retry|cancel");
    const data = await send("approval.apply", { token, decision }, { log });
    if (human) console.log(data.message ?? data.state);
    else out(data);
    return data;
  }

  throw new Error("用法：hifabu approval list | link <publishId> | apply <token> retry|cancel");
}

async function cmdChannel() {
  const sub = pos[1];
  const name = pos[2] ?? "feishu";
  if (name !== "feishu") throw new Error("目前只支持飞书：hifabu channel bind feishu");

  if (sub === "status") {
    const data = await send("channel.status", {});
    if (human) {
      console.log(`应用    ${data.configured ? data.appId ?? "已配置" : "未配置"}`);
      console.log(`机器人  ${data.authorized ? "可用" : "未就绪"}`);
      console.log(`配对    ${data.bound ? `已配对（${data.externalUserId}）` : "未配对"}`);
      if (data.ready) console.log(`提示    ${data.ready}`);
    } else out(data);
    return data;
  }

  if (sub === "settings") {
    // hifabu channel settings feishu [confirm|issue|daily on|off]：不带就是只看。
    const kind = pos[3];
    if (kind && !["confirm", "issue", "daily"].includes(kind)) throw new Error("用法：hifabu channel settings feishu [confirm|issue|daily on|off]");
    if (kind && !["on", "off"].includes(pos[4])) throw new Error("后面要写 on 或 off");
    const data = await send("channel.settings", kind ? { [kind]: pos[4] === "on" } : {});
    if (human) {
      const k = data.kinds;
      console.log(`要你确认的 ${k.confirm ? "发" : "不发"} · 出了问题的 ${k.issue ? "发" : "不发"} · 每天的结果 ${k.daily ? "发" : "不发"}`);
      if (data.next) console.log(data.next);
    } else out(data);
    return data;
  }

  if (sub === "unbind" || sub === "skip" || sub === "unskip") {
    const data = await send(sub === "unbind" ? "channel.unbind" : `channel.${sub}`, {});
    if (human) console.log(data.next ?? (sub === "unskip" ? "已重新开启飞书" : "已完成"));
    else out(data);
    return data;
  }

  const offline = readDaemonReady()?.offline;
  const missing = sub === "diagnose" || offline ? null : channelFeishu.ready();
  if (missing) throw new Error(missing);

  if (sub === "bind") {
    if (offline) throw offlineError("channel.bind");
    const who = val("--open-id") ? { openId: val("--open-id"), name: null } : await channelFeishu.whoami();
    const bound = await send("channel.bind", { openId: who.openId });
    const test = await send("channel.test", {});
    const data = { ok: true, ...bound, messageId: test.messageId, who: who.name ?? who.openId };
    if (human) {
      console.log(`已配对飞书：${who.name ?? who.openId}`);
      if (bound.existed) console.log("（之前配过，已刷新配对时间）");
      console.log(`测试卡片已发送${test.messageId ? `（${test.messageId}）` : ""}，去飞书里看一眼。`);
    } else out(data);
    return data;
  }

  if (sub === "diagnose") {
    const data = await send("channel.diagnose", {});
    if (human) {
      console.log(`飞书诊断：${data.healthy ? "全部通过" : "有需要处理的地方"}`);
      for (const c of data.checks) console.log(`${c.ok ? "✓" : "✗"} ${c.id.padEnd(14)}${c.detail}`);
      if (data.subscribeUrl) console.log(`\n去订阅：${data.subscribeUrl}`);
    } else out(data);
    return data;
  }

  if (sub === "subscription") {
    const data = await send("channel.subscription", {});
    if (human) {
      console.log(data.subscribed ? "✓ 事件订阅已生效（按钮可以点）" : `✗ ${data.detail ?? "还没有订阅 card.action.trigger"}`);
      if (!data.subscribed && data.url) console.log(`去订阅：${data.url}`);
    } else out(data);
    return data;
  }

  if (sub === "test") {
    const test = await send("channel.test", {});
    if (human) console.log(`测试卡片已发送${test.messageId ? `（${test.messageId}）` : ""}`);
    else out({ ok: true, ...test });
    return test;
  }

  throw new Error("用法：hifabu channel bind | test | status | diagnose | subscription | settings | unbind | skip | unskip feishu");
}

async function cmdStats() {
  const sub = pos[1];
  if (sub === "feedback" || sub === "daily") {
    const command = findCommand(`stats.${sub}`);
    if (pos.length > 2) throw new Error(command.cli.usage);
    const args = {};
    for (const [name, type] of Object.entries(command.args)) {
      const flag = `--${name}`;
      if (!Object.hasOwn(flags, flag)) continue;
      if (type === "boolean?") args[name] = true;
      else if (val(flag) === undefined) throw new Error(command.cli.usage);
      else args[name] = type === "number?" ? Number(val(flag)) : val(flag);
    }
    const data = await send(command.name, args);
    if (sub === "feedback") {
      // 默认给短表，--json 才给完整记录。
      if (has("--json")) process.stdout.write(JSON.stringify(data, null, 2) + "\n");
      else console.log(formatFeedback(data).join("\n"));
    } else if (human) {
      console.log(`${data.group?.name ?? "全部账号"} · ${data.metric} · 最近 ${data.days} 天`);
      console.log(`合计 ${data.current.total ?? "暂无数据"} · ${data.previous.message ?? `上一段 ${data.previous.total}`}`);
      for (const { day, value } of data.current.points) console.log(`${day}  ${value ?? "—"}`);
    } else out(data);
    return data;
  }
  if (sub === "posts") {
    const days = val("--days") ? Number(val("--days")) : undefined;
    if (Object.hasOwn(flags, "--days") && (!Number.isSafeInteger(days) || days <= 0)) throw new Error("天数必须是大于零的整数");
    const data = await send("stats.posts", {
      ...(val("--group") ? { group: val("--group") } : {}),
      ...(val("--account") ? { account: val("--account") } : {}),
      ...(days === undefined ? {} : { days }),
    });
    if (human) {
      if (!data.rows.length) console.log(data.migrationWarning ?? "这段时间还没有采到作品");
      for (const row of data.rows) console.log(`${row.platform}  ${row.title ?? row.externalId}  ${row.latest ? JSON.stringify(row.latest.metrics) : "暂无指标"}`);
    } else out(data);
    return data;
  }
  if (sub === "series") {
    if (val("--group")) throw new Error("stats series 是按单条发布的，不接受 --group；按组看作品用 hifabu stats works --group");
    const publishId = pos[2] ?? val("--publish");
    if (!publishId) throw new Error("用法：hifabu stats series <publishId>");
    const data = await send("stats.series", { publishId });
    if (human) {
      if (!data.points.length) console.log("还没有快照：hifabu collect --now");
      for (const p of data.points) console.log(`${new Date(p.at).toLocaleString()}  ${p.status.padEnd(8)}${JSON.stringify(p.metrics)}`);
    } else out(data);
    return data;
  }
  if (sub !== "works") throw new Error("用法：hifabu stats works|series|posts|daily|feedback …");
  const data = await send("stats.works", {
    range: val("--range") ?? "all",
    ...(val("--publish") ? { publishId: val("--publish") } : {}),
    ...(val("--group") ? { group: val("--group") } : {}),
  });
  if (human) {
    if (data.group) console.log(`账号组：${data.group.name}`);
    const rows = data.rows.filter((r) => r.latest);
    if (!rows.length) console.log("还没有采集到数据：hifabu collect --now");
    for (const r of rows) console.log(`${r.platform.padEnd(10)}${String(r.title).slice(0, 24).padEnd(26)}${JSON.stringify(r.latest.metrics)}`);
  } else out(data);
  return data;
}

/** 日期边界：只给日期（2026-11-10）时，--from 取当天 0 点、--to 取当天最后一毫秒（本地时区）。 */
function parseBound(raw, { end = false } = {}) {
  if (raw == null) return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(raw).trim());
  if (m) {
    const day = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
    return end ? day + 24 * 3600e3 - 1 : day;
  }
  return parseSchedule(raw);
}

const fmtTime = (ms) => (ms == null ? "—" : new Date(ms).toLocaleString());

async function cmdSchedule() {
  const sub = pos[1] ?? "list";
  const log = (m) => human && console.log(m);

  if (sub === "list") {
    const from = parseBound(val("--from"));
    const to = parseBound(val("--to"), { end: true });
    const data = await send("schedule.list", {
      ...(val("--group") ? { group: val("--group") } : {}),
      ...(from != null ? { from } : {}),
      ...(to != null ? { to } : {}),
    });
    if (human) {
      if (!data.cards.length) console.log("这段时间没有排期：hifabu publish <素材> --to <平台> --schedule 2026-11-10T20:00");
      for (const c of data.cards) {
        const plats = c.platforms.map((p) => `${p.platform}:${p.state}`).join(" ");
        console.log(`${fmtTime(c.at).padEnd(22)}${c.state.padEnd(12)}${String(c.title).slice(0, 24).padEnd(26)}${plats}${c.conflict ? "  ⚠ 撞车" : ""}`);
        for (const x of c.conflicts) console.log(`${"".padEnd(34)}↳ ${x.platform} 与「${x.title}」相隔 ${x.gapMin} 分钟`);
      }
      console.log(`\n${data.counts.works} 个作品 · ${data.counts.publishes} 条发布 · ${data.counts.conflicts} 张卡撞车`);
    } else out(data);
    return data;
  }

  if (sub === "move") {
    const workId = pos[2];
    const at = parseSchedule(val("--at"));
    if (!workId || at == null) throw new Error("用法：hifabu schedule move <workId> --at <2026-11-10T20:00|2h> [--force]");
    const data = await send("schedule.move", { workId, at, ...(has("--force") ? { force: true } : {}) }, { log });
    if (human) {
      if (data.saved) console.log(`已改期：「${data.title}」${fmtTime(data.from)} → ${fmtTime(data.at)}（${data.moved.map((m) => m.platform).join("、")}）`);
      else {
        console.log(`没有保存：${data.message}`);
        for (const c of data.conflicts) console.log(`  ${c.platform} ${shownAccount(getPublish(c.a.publishId) ?? c)}：「${c.a.title}」${fmtTime(c.a.at)} ↔「${c.b.title}」${fmtTime(c.b.at)}`);
        console.log(data.next);
      }
    } else out(data);
    if (!data.saved) process.exitCode = 3; // 撞车没保存：脚本要能分辨「成功」和「被拦下」
    return data;
  }

  if (sub === "cancel") {
    const workId = pos[2];
    if (!workId) throw new Error("用法：hifabu schedule cancel <workId>");
    const data = await send("schedule.cancel", { workId }, { log });
    if (human) {
      if (data.already) console.log(`「${data.title}」已经是取消状态`);
      else console.log(`已取消「${data.title}」：${data.canceled.map((c) => c.platform).join("、")}${data.skipped.length ? `（已发出、未取消：${data.skipped.map((c) => c.platform).join("、")}）` : ""}`);
    } else out(data);
    return data;
  }

  throw new Error("用法：hifabu schedule list | move <workId> --at <时间> [--force] | cancel <workId>");
}

function usage() {
  console.log(
    [
      "hifabu — Hifabu CLI（默认 JSON，--human 给人看）",
      "",
      "用法:",
      "  hifabu init",
      "  hifabu now [--human]",
      "  hifabu doctor [--human]",
      "  hifabu serve [--open] [--detach] [--port 8787]   # --open 打开本地控制台",
      "  hifabu serve --offline [--port 8787]             # 离线模式：不访问任何平台（验收/演示用）",
      "  hifabu service status|start|stop|restart   # 后台服务（关掉终端也在跑）",
      "  hifabu service uninstall [--purge]            # 卸载服务和程序文件；默认保留数据，--purge 才删数据",
      "  hifabu demo seed                                 # 在当前 HIFABU_HOME 造演示数据",
      "  hifabu commands [--human]",
      "  hifabu bootstrap [--human]   # 当前组 / 组列表 / 账号 / 新鲜度 / 计数 / 矩阵",
      "  hifabu group list | add <名字> | use <组 id 或名字>",
      // account.add 的 --group 是 #21 起的必填项，account.remove 也在这里；publish/stats/runs 的
      // --group 是 #22 的组作用域，两者都是真实存在的参数，各留各的。
      "  hifabu account list [--group <组>] | add <platform> --group <组> --name <名字> | rename <accountId> --name <新名字> | remove <accountId> | mode <id> auto|manual | reauth <id>",
      `  ${findCommand("account.youtube.use-builtin").cli.usage}`,
      "  hifabu today [--group <组>] [--human]   # 现在要我做什么：等确认 / 出问题 / 等时间 / 满 24 小时的结果",
      "  hifabu work list [--group <组>] | show <workId> [--group <组>] | add <视频文件或图片目录> [--title <标题>] | add <清单.json>",
      `  ${findCommand("work.settle").cli.usage}`,
      "  hifabu work push <清单.json> [--group <组名>] [--dry-run]   制作机：校验预览或把成片交给发布机",
      "  hifabu delivery list | show <投递号>                       查看交付进度和发布机回报",
      "  hifabu relay serve [--port 8790] [--data <目录>]            云端中转（只存文件和投递清单；只监听 127.0.0.1，HTTPS 由反代提供）",
      "  hifabu relay connect <地址> --token <token> [--push] [--group <默认组名>]   连接中转并记住默认账号组",
      "  hifabu relay status | pull | token push|pull                中转连接状态 / 立刻拉一轮 / 在云端取 token",
      `  ${findCommand("relay.retry").cli.usage}`,
      `  ${findCommand("relay.dismiss").cli.usage}`,
      `  ${findCommand("inbox.status").cli.usage}`,
      ...COMMANDS.filter(({ name }) => name.startsWith("cloud.")).map(({ cli }) => `  ${cli.usage}`),
      ...COMMANDS.filter(({ name }) => name.startsWith("samples.")).map(({ cli }) => `  ${cli.usage}`),
      "  hifabu plan show / set / reset                              看、改、恢复默认的发布方案（哪种成片发到哪些平台）",
      "  hifabu plan apply <cutId> [--accounts a,b] [--group <组>]   按成片和发布方案生成平台稿（待确认，建议时间守平台规则）",
      "  hifabu machine [--group <组>]                               发布机：心跳、排着要发、正在发、等你确认",
      "  hifabu egress [recheck | geodb | accept [--yes --code <确认码>] | wait] [--group <组>]  发布机网络位置：查看、重新检查、下载位置库、确认新位置",
      "  hifabu publish <素材> --to tiktok,bilibili [--group <组>] [--title] [--schedule 2h] [--visibility] [--dry-run]",
      "  hifabu publish release|confirm <publishId>",
      ...["retry", "approve", "skip", "unskip", "drop", "restore", "ack", "confirm"].map((name) => `  ${findCommand(`publish.${name}`).cli.usage}`),
      "      单条确认可用 --when next_available，按当前能发的最近时间排上；没人定过时间的先给出具体时间，看过再确认",
      ...["publish.markEdited", "publish.discardEdit"].map((name) => `  ${findCommand(name).cli.usage}`),
      "  hifabu publish now|manual <publishId>                          现在发 / 我自己发",
      `  ${findCommand("publish.reschedule").cli.usage}`,
      "  hifabu publish edit <publishId> [--title <标题>] [--at <时间>] [--visibility public|friends|private]  改标题、时间或 YouTube 的可见范围",
      "  hifabu cut edit <cutId> --rev <版本号> [--title ..] [--platforms <JSON>]  改成片内容（通用文案 + 各平台），一次提交",
      "  hifabu approval list | link <publishId> | apply <token> retry|cancel",
      "  hifabu collect [--now] [--platform <p>]",
      `  ${findCommand("collect.status").cli.usage}`,
      "  hifabu stats works [--range 7d] [--group <组>] | series <publishId>",
      `  ${findCommand("stats.posts").cli.usage}`,
      `  ${findCommand("stats.daily").cli.usage}`,
      `  ${findCommand("stats.feedback").cli.usage}`,
      "  hifabu publish list [--state failed] [--platform tiktok]",
      "  hifabu schedule list [--group <g>] [--from <日期>] [--to <日期>] | move <workId> --at <时间> [--force] | cancel <workId>",
      "  hifabu platforms | runs [--state failed] [--group <组>] | events [--since <ms>]",
      "  hifabu setup [--json] | hifabu channel bind feishu | test feishu",
      "  hifabu version [--json]                                     版本号 + 提交号 + 安装时间 + 自动更新状态",
      "  hifabu update [--check] [--auto on|off] [--now]             更新程序：--check 只看有没有新版本；--auto 开关后台自动更新（空闲时更新，失败自动退回）",
      ...COMMANDS.filter(({ name }) => name.startsWith("component.")).map(({ cli }) => `  ${cli.usage}`),
      "  hifabu --version",
      "",
      "命令总表由 packages/core/src/commands.mjs 派生（与 Web、飞书卡片同源）。",
    ].join("\n"),
  );
}

// ---------------------------------------------------------------- dispatch

const cmd = pos[0];

try {
  if (!cmd || has("--help") || has("-h")) usage();
  else if (has("--version") || has("-v")) console.log(updates.displayVersion(updates.buildInfo()));
  else if (cmd === "init") cmdInit();
  else if (cmd === "now") cmdNow();
  else if (cmd === "doctor") await cmdDoctor();
  else if (cmd === "commands") cmdCommands();
  else if (cmd === "bootstrap") await cmdBootstrap();
  else if (cmd === "serve") await cmdServe();
  else if (cmd === "demo") await cmdDemo();
  else if (cmd === "service") await cmdService();
  else if (cmd === "version") await cmdVersion();
  else if (cmd === "update") await cmdUpdate();
  else if (cmd === "component") await cmdComponent();
  else if (cmd === "group") await cmdGroup();
  else if (cmd === "today") await cmdToday();
  else if (cmd === "work") await cmdWork();
  else if (cmd === "delivery") await cmdDelivery();
  else if (cmd === "plan") await cmdPlan();
  else if (cmd === "relay") await cmdRelay();
  else if (cmd === "inbox") await cmdInbox();
  else if (cmd === "cloud") await cmdCloud();
  else if (cmd === "account") await cmdAccount();
  else if (cmd === "publish") await cmdPublish();
  else if (cmd === "cut") await cmdCut();
  else if (cmd === "collect") await cmdCollect();
  else if (cmd === "samples") await cmdSamples();
  else if (cmd === "stats") await cmdStats();
  else if (cmd === "schedule") await cmdSchedule();
  else if (cmd === "platforms") await cmdPlatforms();
  else if (cmd === "setup") await cmdSetup();
  else if (cmd === "runs") await cmdRuns();
  else if (cmd === "machine") await cmdMachine();
  else if (cmd === "egress") await cmdEgress();
  else if (cmd === "events") await cmdEvents();
  else if (cmd === "channel") await cmdChannel();
  else if (cmd === "approval") await cmdApproval();
  else {
    console.error(`未知命令：${cmd}\n`);
    usage();
    process.exit(2);
  }
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  const details = {};
  for (const key of ["hint", "conflicts", "suggestion", "suggestedAt", "choice", "current", "requestId"]) if (err[key] != null) details[key] = err[key];
  if (human) {
    console.error(`出错：${message}${err.hint ? `\n下一步：${err.hint}` : ""}`);
    for (const c of err.conflicts ?? []) console.error(`  ${rescheduleLabel(c.platform)}  ${c.publishId}：${c.reason}`);
    for (const s of err.suggestion ?? []) console.error(`  建议 ${s.publishId} → ${fmtTime(s.to)}（${s.to}）`);
    if (err.requestId) console.error(`请求编号：${err.requestId}`);
  } else out({ ok: false, error: { code: err.code ?? "error", message, ...details } });
  process.exit(1);
}
