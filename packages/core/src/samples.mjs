// Release configuration for opt-in diagnostics. Adapters resolve a latest-post target
// by navigating directly to its detail page, without clicking in the creator center.
import { emit, newId, open } from "./index.mjs";
import { getAccount, collectBudgetDay, reserveCollectPage, pauseForPlatformError, recordAccountHealth } from "./store.mjs";
import { dailyCollectPages, DAILY_MS } from "./collect-plan.mjs";
import { bilibiliLoginEvidence } from "./publish-flow.mjs";
import { pausedAccountIds } from "./egress.mjs";
import { SampleUploadError, uploadSample } from "./stats-push.mjs";

export const SAMPLE_REQUESTS = Object.freeze({
  shipinhao: Object.freeze({
    page: "https://channels.weixin.qq.com/platform/post/list",
    hosts: Object.freeze(["channels.weixin.qq.com"]),
    purpose: "要补视频号作品的播放和互动数据，需要一份数据样本。",
  }),
});

// Enough samples have arrived from these platforms. Their adapters can still sample,
// and samples already on the publisher can still be reviewed, sent and deleted.
export const SAMPLE_DONE = Object.freeze(["bilibili", "douyin"]);

export const SAMPLE_LIMITS = Object.freeze({ responses: 30, bytes: 2 * 1024 * 1024, timeoutMs: 90_000 });

const sensitiveWords = new Set([
  "id", "ids", "uid", "uids", "mid", "mids", "openid", "unionid", "token", "nickname",
  "avatar", "phone", "mobile", "email", "cookie", "authorization", "password", "secret",
]);
const sensitiveKeys = /^(?:(?:account|author|user|owner|member|creator|session|client|device|post|video|work|item|aweme|access|refresh|sec)(?:id|ids|uid|token|name)|bvid|avid|face|uname|realname|displayname|avatarurl|phonenumber|mobilenumber|emailaddress|birthday)$/i;
const proseKeys = new Set(["title", "comment", "description", "caption", "text", "content", "message", "body"]);
const wordsOf = (key) => key.replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z\d]+/);
const isDate = (value) => /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value.slice(0, 10)).toISOString().slice(0, 10) === value.slice(0, 10);

function redact(value, fields, maskText = false) {
  if (typeof value === "string") {
    if (!maskText && (/^(?:\d+|[a-z][a-z_-]{0,15})$/i.test(value) || isDate(value))) return value;
    return `<str:${Array.from(value).length}>`;
  }
  if (Array.isArray(value)) return value.map((item) => redact(item, fields, maskText));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    fields.count++;
    const words = wordsOf(key);
    const personal = words.some((word) => sensitiveWords.has(word)) || sensitiveKeys.test(words.join(""));
    return [key, personal ? "<x>" : redact(item, fields, words.some((word) => proseKeys.has(word)))];
  }));
}

const httpMethods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
function sampleRequest(entry, hosts) {
  const url = typeof entry?.url === "string" && URL.parse(entry.url);
  const method = typeof entry?.method === "string" && entry.method.toUpperCase();
  if (!url || url.protocol !== "https:" || url.port || !hosts.includes(url.hostname) || !httpMethods.has(method)) return null;
  const query = Array.from(url.searchParams.keys(), (name) => [name, "<x>"]);
  return { method, domain: url.hostname, path: url.pathname, query };
}

class SampleError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const error = (code, message) => new SampleError(code, message);
const noAction = "这次没取到，不用处理，我们会查。不影响发布。";
const deadline = () => error("samples_timeout", noAction);
const needsLogin = () => error("samples_login_required", "先去登录，再取样本。不影响发布。");

const sampleStages = new Set(["open_browser", "open_page", "wait_for_api", "read_response"]);
const sampleLoginReasons = new Set(["login_page", "login_request", "login_http"]);
const sampleReasons = new Set([
  "navigation_failed", "unexpected_site", ...sampleLoginReasons,
  "risk_control", "body_unavailable", "invalid_json", "response_too_large",
]);
const responseTypes = new Set([
  "Document", "Stylesheet", "Image", "Media", "Font", "Script", "TextTrack", "XHR",
  "Fetch", "Prefetch", "EventSource", "WebSocket", "Manifest", "SignedExchange", "Ping",
  "CSPViolationReport", "Preflight", "FedCM", "Other",
]);
const diagnosticDomain = (value) => typeof value === "string" && value.length <= 253 &&
  /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)*[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(value);

function diagnosticPath(pathname) {
  let afterIdentifier = false;
  return pathname.split("/").slice(0, 20).map((part) => {
    const hide = afterIdentifier || (part && (!/^[a-z][a-z\d_.-]{0,23}$/i.test(part) ||
      /^(?:bv[a-z\d]{10}|av\d+|[a-f\d]{12,})$/i.test(part) || /\d{4}/.test(part) ||
      /^(?=.*[a-z])(?=.*\d)[a-z\d]{8,}$/i.test(part)));
    afterIdentifier = /^(?:id|uid|mid|bvid|openid|user|profile|token|session|auth)$/i.test(part);
    return hide ? "<x>" : part;
  }).join("/");
}

function withDiagnostic(err, raw, fallbackReason) {
  const url = typeof raw?.url === "string" && raw.url.length <= 8192 && URL.parse(raw.url);
  const location = url && ["https:", "http:"].includes(url.protocol) && diagnosticDomain(url.hostname)
    ? { domain: url.hostname, path: diagnosticPath(url.pathname) } : null;
  const responses = Array.isArray(raw?.responses) ? raw.responses.slice(0, 64).flatMap((row) => {
    if (!diagnosticDomain(row?.domain) || !responseTypes.has(row.type) ||
        !Number.isInteger(row.status) || row.status < 100 || row.status > 599 ||
        !Number.isSafeInteger(row.count) || row.count < 1) return [];
    return [{ domain: row.domain, type: row.type, status: row.status, count: row.count }];
  }) : [];
  err.diagnostic = {
    stage: sampleStages.has(raw?.stage) ? raw.stage : "wait_for_api",
    reason: sampleReasons.has(raw?.reason) ? raw.reason : fallbackReason,
    ...(location && { location }),
    responses,
  };
  return err;
}

function sampleLoginRequired(account, now, cause) {
  if (account.platform === "bilibili") {
    const failure = error("samples_login_required", "请重新登录 B 站网页后再取样本。不影响发布和采集。");
    failure.loginEvidence = bilibiliLoginEvidence(account.platform, "sample", cause);
    return failure;
  }
  recordAccountHealth(account.id, { state: "expired", last_checked_at: now() });
  return needsLogin();
}

function captureError(err, account, now) {
  // Adapter error descriptions may quote the platform page. Persist only a fixed explanation
  // and pass the existing risk policy its classification and timing fields.
  const code = err?.pause?.code ?? err?.platformCode;
  const platformCode = typeof code === "string" && /^(?:[a-z_]+_risk_control|spam_risk_[a-z0-9_]+|-412|-352)$/.test(code) ? code : undefined;
  const message = "平台要求停止操作，已停下取样并暂停这个账号。";
  const paused = pauseForPlatformError(account.id, account.platform, {
    message, platformCode, httpStatus: err?.httpStatus, status: err?.status,
    pause: err?.pause && { code: platformCode, until: err.pause.until, banned: err.pause.banned },
  }, "samples.capture", now());
  if (paused) return error("samples_risk_control", message);
  if (err?.code === "auth") return sampleLoginRequired(account, now, err);
  if (err?.code === "browser_window_open" || err?.code === "login_window_open") {
    return error("samples_browser_busy", "先关掉那个窗口，再取样本。不影响发布。");
  }
  return error("samples_capture_failed", noAction);
}

/**
 * sample({ accountId, page, latestPost, hosts, limits, signal, onResponse, onDiagnostic })
 * streams only JSON responses to read-only navigation/scrolling via
 * onResponse({ method, url, body }) where body is the original JSON text.
 * Adapters must stop on false or abort, respect the same limits before reading bodies,
 * and close only their own background tab. Throw the existing auth/risk errors on those pages.
 */
async function captureResponses(adapter, account, request, payload, now, timeoutMs) {
  const { hosts, page, latestPost = false } = request;
  const controller = new AbortController();
  const { signal } = controller;
  const stopAt = now() + timeoutMs;
  const limitReached = Symbol("sample limit");
  let rawBytes = 0;
  let uploadBytes = Buffer.byteLength(JSON.stringify(payload));
  let fieldCount = 0;
  let diagnostic;

  function onResponse(entry) {
    if (signal.aborted) return false;
    if (now() >= stopAt) {
      controller.abort(deadline());
      return false;
    }
    const safeRequest = sampleRequest(entry, hosts);
    if (!safeRequest || typeof entry.body !== "string") return true;
    const size = Buffer.byteLength(entry.body);
    if (rawBytes + size > SAMPLE_LIMITS.bytes) {
      controller.abort(limitReached);
      return false;
    }

    let json;
    try { json = JSON.parse(entry.body); }
    catch { return true; }
    const fields = { count: 0 };
    const response = { request: safeRequest, response: redact(json, fields) };
    const added = Buffer.byteLength(JSON.stringify(response)) + (payload.responses.length ? 1 : 0);
    if (uploadBytes + added > SAMPLE_LIMITS.bytes) {
      controller.abort(limitReached);
      return false;
    }
    payload.responses.push(response);
    fieldCount += fields.count;
    rawBytes += size;
    uploadBytes += added;
    if (payload.responses.length === SAMPLE_LIMITS.responses || rawBytes === SAMPLE_LIMITS.bytes || uploadBytes === SAMPLE_LIMITS.bytes) {
      controller.abort(limitReached);
    }
    return !signal.aborted;
  }

  let timer;
  const deadlineReached = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = deadline();
      controller.abort(err);
      reject(err);
    }, timeoutMs);
  });
  try {
    await Promise.race([
      Promise.resolve().then(() => adapter.sample({
        accountId: account.id, page, latestPost, hosts, limits: SAMPLE_LIMITS, signal, onResponse,
        onDiagnostic: (state) => { diagnostic = state; },
      })),
      deadlineReached,
    ]);
  } catch (err) {
    if (err !== limitReached && !(err instanceof SampleError && err.code === "samples_timeout")) {
      const failure = captureError(err, account, now);
      const reason = {
        samples_browser_busy: "browser_in_use",
        samples_login_required: "login_required",
        samples_risk_control: "risk_control",
      }[failure.code] ?? "adapter_failed";
      throw withDiagnostic(failure, err?.sampleDiagnostic ?? diagnostic, reason);
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
  }

  if (!payload.responses.length) {
    if (signal.reason?.code === "samples_timeout") {
      // The deadline can win the race before the adapter finishes closing its tab.
      if (sampleLoginReasons.has(diagnostic?.reason)) {
        throw withDiagnostic(sampleLoginRequired(account, now), diagnostic, "login_required");
      }
      throw withDiagnostic(signal.reason, diagnostic, "timeout");
    }
    if (signal.reason === limitReached || diagnostic?.reason === "response_too_large") {
      throw withDiagnostic(error("samples_too_large", noAction), diagnostic, "response_too_large");
    }
    const reason = diagnostic?.responses?.length ? "no_data_responses" : "no_responses";
    throw withDiagnostic(error("samples_empty", noAction), diagnostic, reason);
  }
  return fieldCount;
}

const keyPrefix = "samples.local.";
const loadSample = (id) => {
  const row = open().prepare("SELECT value FROM meta WHERE key = ?").get(keyPrefix + id);
  if (!row) throw error("samples_not_found", "这份样本已经不在发布机上。");
  return JSON.parse(row.value);
};
const saveSample = (sample) => open().prepare(
  "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
).run(keyPrefix + sample.id, JSON.stringify(sample));

export function createSampleHandlers({
  byPlatform, offline, access, now = Date.now, timeoutMs = SAMPLE_LIMITS.timeoutMs, log = () => {},
  requests = SAMPLE_REQUESTS, done = SAMPLE_DONE,
}) {
  const capturing = new Set();
  const sending = new Set();
  const source = (platform) => Object.hasOwn(requests, platform) &&
    typeof byPlatform.get(platform)?.adapter?.sample === "function" ? requests[platform] : null;

  function report(operation, err, context = {}) {
    const safe = err instanceof SampleError || err instanceof SampleUploadError
      ? err : error("samples_local_failed", "发布机读写样本失败，请检查本机存储后再试。");
    try {
      emit({ type: "component.failed", severity: "warn", payload: {
        component: `samples.${operation}`, ...context, error_code: safe.code, message: safe.message,
        ...(safe instanceof SampleError && safe.diagnostic && { diagnostic: safe.diagnostic }),
        ...safe.loginEvidence,
      } });
    } catch {
      log(`[samples.${operation}] ${safe.code} ${safe.message}（无法保存事件）`);
    }
    throw safe;
  }

  return {
    async "samples.capture"({ account: accountId }) {
      try {
        const account = getAccount(accountId);
        // Answered before any other check: no browser, budget or login state is involved.
        if (done.includes(account?.platform)) throw error("samples_enough", "这个平台的样本已经够了，不用再取。");
        if (offline) throw error("offline_mode", "发布机在离线模式，无法取样本。");
        if (!account) throw error("samples_account_missing", "找不到这个平台账号。");
        const request = source(account.platform);
        if (!request) throw error("samples_unsupported", "这个平台目前无法取样本。");
        if (capturing.has(accountId)) throw error("samples_capture_busy", "这个账号正在取样本，请稍等。");
        if (account.paused_until > now() || account.state === "banned") {
          throw error("samples_account_paused", "这个账号已暂停，恢复后才能取样本。");
        }
        if (pausedAccountIds().includes(accountId)) throw error("samples_egress_changed", "发布机出口位置变了，请先处理位置变化。");
        if (account.state === "expired" || (!account.credential_ref && !account.last_ok_at)) throw needsLogin();

        const capturedAt = now();
        if (!reserveCollectPage(accountId, collectBudgetDay(account.platform, capturedAt), dailyCollectPages(account.platform))) {
          throw error("samples_daily_limit", "这个账号今天的采集额度已用完，明天再取。");
        }
        const payload = { id: newId("sample"), platform: account.platform, capturedAt, responses: [] };
        capturing.add(accountId);
        try {
          const fieldCount = await captureResponses(byPlatform.get(account.platform).adapter, account, request, payload, now, timeoutMs);
          const sample = { ...payload, accountId, fieldCount, responseCount: payload.responses.length };
          saveSample(sample);
          return { sample };
        } finally {
          capturing.delete(accountId);
        }
      } catch (err) {
        return report("capture", err, { accountId });
      }
    },

    "samples.list"() {
      try {
        const platforms = offline ? [] : Object.entries(requests).flatMap(([platform, { purpose }]) =>
          source(platform) ? [{ platform, purpose }] : []);
        const samples = open().prepare("SELECT value FROM meta WHERE key GLOB 'samples.local.*'").all()
          .map(({ value }) => JSON.parse(value))
          .filter((sample) => !sample.sentAt || sample.sentAt + DAILY_MS > now())
          .sort((a, b) => b.capturedAt - a.capturedAt);
        return { platforms, done, samples };
      } catch (err) {
        return report("list", err);
      }
    },

    async "samples.send"({ id }) {
      try {
        if (offline) throw error("offline_mode", "发布机在离线模式，无法发送样本。");
        if (sending.has(id)) throw error("samples_send_busy", "这份样本正在发送，请稍等。");
        const { accountId, fieldCount, responseCount, sentAt, expiresAt, ...payload } = loadSample(id);
        if (sentAt) return { id, sentAt, expiresAt };
        sending.add(id);
        try {
          const receipt = await uploadSample(access, payload);
          const sentAt = now();
          const { platform, capturedAt } = payload;
          saveSample({ id, platform, capturedAt, accountId, sentAt, expiresAt: receipt.expiresAt });
          return { id, sentAt, expiresAt: receipt.expiresAt };
        } finally {
          sending.delete(id);
        }
      } catch (err) {
        return report("send", err, { id });
      }
    },

    "samples.delete"({ id }) {
      try {
        if (sending.has(id)) throw error("samples_send_busy", "这份样本正在发送，请等发送结果。");
        if (loadSample(id).sentAt) throw error("samples_already_sent", "这份样本已经发送。");
        open().prepare("DELETE FROM meta WHERE key = ?").run(keyPrefix + id);
        return { id, deleted: true };
      } catch (err) {
        return report("delete", err, { id });
      }
    },
  };
}
