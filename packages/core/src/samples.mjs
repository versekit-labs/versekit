// Release configuration for opt-in diagnostics. Adapters resolve a latest-post target
// by navigating directly to its detail page, without clicking in the creator center.
import { emit, newId, open } from "./index.mjs";
import { getAccount, collectBudgetDay, reserveCollectPage, pauseForPlatformError, recordAccountHealth } from "./store.mjs";
import { dailyCollectPages, DAILY_MS } from "./collect-plan.mjs";
import { pausedAccountIds } from "./egress.mjs";
import { SampleUploadError, uploadSample } from "./stats-push.mjs";

export const SAMPLE_REQUESTS = Object.freeze({
  bilibili: Object.freeze({
    page: "https://member.bilibili.com/platform/data-up/video",
    latestPost: true,
    hosts: Object.freeze(["member.bilibili.com", "api.bilibili.com"]),
    purpose: "要补 B 站的完播率和涨粉，需要最近一条作品的数据样本。",
  }),
  douyin: Object.freeze({
    page: "https://creator.douyin.com/creator-micro/content/manage",
    hosts: Object.freeze(["creator.douyin.com"]),
    purpose: "要补抖音作品的播放和互动数据，需要一份数据样本。",
  }),
  shipinhao: Object.freeze({
    page: "https://channels.weixin.qq.com/platform/post/list",
    hosts: Object.freeze(["channels.weixin.qq.com"]),
    purpose: "要补视频号作品的播放和互动数据，需要一份数据样本。",
  }),
});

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
const empty = () => error("samples_empty", "没取到，可能页面改版了。");
const deadline = () => error("samples_timeout", "取样时间到了，请再试一次。");
const needsLogin = () => error("samples_login_required", "先去登录，再取样本。");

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
  if (err?.code === "auth") {
    recordAccountHealth(account.id, { state: "expired", last_checked_at: now() });
    return needsLogin();
  }
  return error("samples_capture_failed", "没能取样本，请检查平台页面后再试。");
}

/**
 * sample({ accountId, page, latestPost, hosts, limits, signal, onResponse })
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
      Promise.resolve().then(() => adapter.sample({ accountId: account.id, page, latestPost, hosts, limits: SAMPLE_LIMITS, signal, onResponse })),
      deadlineReached,
    ]);
  } catch (err) {
    if (err !== limitReached) {
      if (!(err instanceof SampleError && err.code === "samples_timeout")) throw captureError(err, account, now);
      if (!payload.responses.length) throw err;
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
  }

  if (!payload.responses.length) {
    if (signal.reason === limitReached) throw error("samples_too_large", "接口响应超过样本大小上限。");
    if (signal.reason?.code === "samples_timeout") throw signal.reason;
    throw empty();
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

export function createSampleHandlers({ byPlatform, offline, access, now = Date.now, timeoutMs = SAMPLE_LIMITS.timeoutMs, log = () => {} }) {
  const capturing = new Set();
  const sending = new Set();
  const source = (platform) => Object.hasOwn(SAMPLE_REQUESTS, platform) &&
    typeof byPlatform.get(platform)?.adapter?.sample === "function" ? SAMPLE_REQUESTS[platform] : null;

  function report(operation, err, context = {}) {
    const safe = err instanceof SampleError || err instanceof SampleUploadError
      ? err : error("samples_local_failed", "发布机读写样本失败，请检查本机存储后再试。");
    try {
      emit({ type: "component.failed", severity: "warn", payload: {
        component: `samples.${operation}`, ...context, error_code: safe.code, message: safe.message,
      } });
    } catch {
      log(`[samples.${operation}] ${safe.code} ${safe.message}（无法保存事件）`);
    }
    throw safe;
  }

  return {
    async "samples.capture"({ account: accountId }) {
      try {
        if (offline) throw error("offline_mode", "发布机在离线模式，无法取样本。");
        const account = getAccount(accountId);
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
        const platforms = offline ? [] : Object.entries(SAMPLE_REQUESTS).flatMap(([platform, { purpose }]) =>
          source(platform) ? [{ platform, purpose }] : []);
        const samples = open().prepare("SELECT value FROM meta WHERE key GLOB 'samples.local.*'").all()
          .map(({ value }) => JSON.parse(value))
          .filter((sample) => !sample.sentAt || sample.sentAt + DAILY_MS > now())
          .sort((a, b) => b.capturedAt - a.capturedAt);
        return { platforms, samples };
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
