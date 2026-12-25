// 发布机会话结束后向账号服务同步作品数据（ACCOUNT-DATA §2.3、§5.3）。
import { gzipSync } from "node:zlib";
import { DEFAULT_LANGUAGE, sha256, emit } from "./index.mjs";
import {
  resetStatsPush, saveStatsPushHashes, saveStatsPushState, statsPushAccounts, statsPushCollectionDue,
  statsPushHashes, statsPushPosts, statsPushState,
} from "./store.mjs";

const maxCompressed = 512 * 1024;
const maxExpanded = 8 * 1024 * 1024;
const hour = 3600e3;
const backoff = [30e3, 60e3, 120e3, 300e3, 900e3, 1800e3, hour];
const metricKeys = ["play", "like", "comment", "fav", "share", "fans_delta", "impressions", "ctr",
  "avg_view_seconds", "finish_rate", "exit_2s_rate", "finish_5s_rate"];
const retentionKeys = ["s1", "s2", "s3", "s5", "s10", "s30", "s60"];

export class SampleUploadError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Uses the same publisher credential as stats, on the explicit sample-send path only. */
export async function uploadSample(access, sample) {
  let receipt;
  try {
    const publisher = access?.();
    if (!publisher?.pushSample) {
      throw new SampleUploadError("samples_hifabu_login_required", "请先在这台发布机登录 Hifabu，再发送样本。");
    }
    receipt = await publisher.pushSample(sample);
  } catch (err) {
    if (err instanceof SampleUploadError) throw err;
    if (["samples_daily_quota", "samples_account_quota", "samples_total_quota"].includes(err?.code) &&
        typeof err.message === "string" && err.message) {
      throw new SampleUploadError(err.code, err.message);
    }
    if (err?.code === "samples_destination_invalid") {
      throw new SampleUploadError("samples_destination_invalid", "数据样本只能发送到 Hifabu 账号后台。");
    }
    if (err?.code === "device_inactive" || err?.code === "cloud_connection_changed") {
      throw new SampleUploadError("samples_hifabu_login_required", "请重新登录 Hifabu，再发送样本。");
    }
    throw new SampleUploadError("samples_upload_failed", "没能发送到 Hifabu，样本仍在发布机上，可以再试。");
  }
  if (receipt?.id !== sample.id || !Number.isSafeInteger(receipt.expiresAt) || receipt.expiresAt <= sample.capturedAt) {
    throw new SampleUploadError("samples_receipt_invalid", "Hifabu 没有返回有效的发送回执，请再试一次。");
  }
  return receipt;
}

export function platformAccountKey(platform, platformUid, handle) {
  const identity = platformUid || (handle?.startsWith("internal:") ? null : handle?.replace(/^@/, ""));
  return identity ? sha256(`hifabu-account\n${platform}\n${identity}`) : null;
}

const finiteFields = (value, keys) => Object.fromEntries(keys.filter((key) => Number.isFinite(value?.[key]))
  .map((key) => [key, value[key]]));
const clip = (value, max) => value == null ? value : [...value].slice(0, max).join("");

function accountsForPush(now) {
  const accounts = new Map();
  for (const row of statsPushAccounts(now)) {
    const accountKey = platformAccountKey(row.platform, row.platform_uid, row.handle);
    if (!accountKey) continue;
    const state = row.state === "expired" ? "auth_expired" : row.paused_until > now ? "paused" : "ok";
    const record = {
      platform: row.platform, accountKey, groupName: clip(row.group_name, 200),
      lastCollectedAt: row.last_collected_at, state, pausedUntil: state === "paused" ? row.paused_until : null,
    };
    accounts.set(row.id, record);
  }
  return accounts;
}

function contentOf(key, value) {
  if (key === "at" || key === "lastCollectedAt") return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
}

function candidate(kind, id, record, accountKey = record.accountKey) {
  return { kind, record, accountKey, key: `${kind}.${id}`, hash: sha256(JSON.stringify(record, contentOf)) };
}

function postCandidate(row, account) {
  const checkpoints = Object.fromEntries(Object.entries(row.checkpoints)
    .map(([key, value]) => [key, finiteFields(value, metricKeys)]));
  return candidate("posts", row.id, {
    platform: account.platform, accountKey: account.accountKey, externalId: row.external_id,
    url: row.url, title: clip(row.title, 200), publishedAt: row.published_at ?? row.sent_at, durationS: row.duration_s,
    metrics: finiteFields(JSON.parse(row.metrics_json ?? "null"), metricKeys), checkpoints, multiple: row.multiple,
    delivery: row.work_key ? {
      scope: row.scope, workKey: row.work_key, cut: row.cut_title, language: row.language === DEFAULT_LANGUAGE ? null : row.language,
    } : null,
    gone: row.gone_at != null, at: Math.max(row.last_checked_at, row.gone_at ?? 0),
  });
}

function candidatesForPost(row, account) {
  const entries = [postCandidate(row, account)];
  const { platform, externalId } = entries[0].record;
  if (row.detail) {
    const sources = JSON.parse(row.detail.sources_json ?? "null");
    entries.push(candidate("details", row.id, {
      platform, externalId, at: row.detail.captured_at,
      retention: finiteFields(JSON.parse(row.detail.retention_json ?? "null"), retentionKeys),
      sources: sources?.map(({ source, ...fields }) => ({ source, ...finiteFields(fields, ["impressions", "ctr", "avg_view_seconds"]) })),
    }, account.accountKey));
  }
  if (row.comments) {
    const comments = JSON.parse(row.comments.comments_json).slice(0, 20)
      .map(({ text, likes, at }) => ({ text: clip(text, 500), likes, at }));
    entries.push(candidate("comments", row.id, { platform, externalId, at: row.comments.captured_at, comments }, account.accountKey));
  }
  return entries;
}

function bodyOf(entries) {
  const body = {};
  for (const { kind, record } of entries) (body[kind] ??= []).push(record);
  return body;
}

function fits(body) {
  const json = JSON.stringify(body);
  return Buffer.byteLength(json) <= maxExpanded && gzipSync(json).length <= maxCompressed;
}

function changed(entry, hashes) {
  const previous = hashes.get(entry.key);
  return previous?.pushed_hash !== entry.hash && previous?.rejected_hash !== entry.hash;
}

const responseError = () => Object.assign(new Error("Hifabu 返回的上传回执不完整"), { code: "stats_push_response_invalid" });
const sizeError = () => Object.assign(new Error("上传批次超出大小限制"), { status: 413 });
const statusMessages = {
  401: "Hifabu 登录已失效，请重新登录后再上传作品数据。",
  403: "Hifabu 拒绝了作品上传，请确认本机以发布机身份登录。",
  409: "Hifabu 账号正在删除，已停止上传作品数据。",
  429: "作品上传已达到 Hifabu 限额，将按服务端给出的时间重试。",
};

export function createStatsPusher({ access, now = Date.now, random = Math.random, canReadPosts = () => true, log = () => {} }) {
  let active;
  let stopped = false;
  let scanNeeded = true;
  let accounts = new Map();
  let collectFor;
  let registering = false;

  function failure(errorCode, message, entry, field) {
    log(`[stats.push] ${errorCode} ${message}`);
    emit({
      type: "component.failed", severity: "warn",
      payload: { component: "stats.push", error_code: errorCode, message,
        ...(entry && { kind: entry.kind, platform: entry.record.platform, externalId: entry.record.externalId,
          accountKey: entry.accountKey, field }) },
      ...(entry && { dedupeKey: `stats.push:${entry.key}:${entry.hash}:${errorCode}` }),
    });
  }

  async function synchronize(connection, state, at) {
    const { identity } = connection;
    let refreshed = false;
    let refreshFailure;
    const current = () => !stopped && connection.current();
    const accountHashes = statsPushHashes("accounts");
    const roster = [...new Map([...accounts.values()].map((record) => [record.accountKey, record])).values()]
      .map((record) => candidate("accounts", record.accountKey, record))
      .filter((entry) => accountHashes.get(entry.key)?.rejected_hash !== entry.hash);
    let refreshAccountTimes = false;

    const save = (entries) => saveStatsPushHashes(identity, entries);
    function reject(entry, cause) {
      const tooLarge = cause.status === 413;
      failure(tooLarge ? "stats_too_large" : "stats_record_invalid",
        tooLarge ? "单条作品数据超出上传大小限制，已跳过。" : "Hifabu 拒收一条作品数据，已跳过。", entry, cause.field);
      save([{ ...entry, rejected: true }]);
    }

    async function send(body, entries) {
      if (!fits(body)) throw sizeError();
      let reply;
      try {
        reply = await connection.push(body);
      } catch (err) {
        if (!current() || err.status !== 401 || refreshed) throw err;
        refreshed = true;
        const renewed = await Promise.resolve().then(connection.refresh).catch(() => false);
        if (!renewed) {
          // A rejected refresh can clear the credential before the original 401 is recorded.
          refreshFailure = err;
          throw err;
        }
        if (!current()) return;
        reply = await connection.push(body);
      }
      if (!current()) return;
      if (!Array.isArray(reply?.collectFor) || !reply.collectFor.every((key) => typeof key === "string")) throw responseError();
      const assigned = new Set(reply.collectFor);
      if ([...assigned].some((key) => !collectFor?.has(key))) scanNeeded = true;
      collectFor = assigned;
      const seen = {};
      const acknowledged = entries.filter(({ kind }) => {
        const index = seen[kind] ?? 0;
        seen[kind] = index + 1;
        const results = reply.results?.[kind];
        return Array.isArray(results) && ["accepted", "stale"].includes(results[index]);
      });
      save(acknowledged);
      saveStatsPushState(identity, { collectFor: reply.collectFor, checkedAt: now(),
        ...(body.accounts && { roster: body.accounts.map(({ accountKey }) => accountKey).sort() }) });
      if (acknowledged.length !== entries.length) throw responseError();
    }

    async function sendRoster(entries) {
      // #857 treats accounts as the complete sign-in set. Never split that set into separate requests.
      while (current()) {
        try {
          await send({ accounts: entries.map(({ record }) => record) }, entries);
          return;
        } catch (err) {
          if (!current() && err !== refreshFailure) return;
          const index = err.status === 413 && entries.length === 1 ? 0
            : err.status === 400 && err.record?.kind === "accounts" ? err.record.index : null;
          if (!Number.isSafeInteger(index) || !entries[index]) throw err;
          reject(entries[index], err);
          entries.splice(index, 1);
        }
      }
    }

    async function sendPosts(entries) {
      let remaining = entries;
      while (current() && remaining.length) {
        remaining = remaining.filter(({ accountKey }) => collectFor?.has(accountKey));
        if (!remaining.length) return;
        const body = bodyOf(remaining);
        const combined = refreshAccountTimes && roster.length ? { accounts: roster.map(({ record }) => record), ...body } : null;
        const includeRoster = combined && fits(combined);
        try {
          await send(includeRoster ? combined : body, includeRoster ? [...roster, ...remaining] : remaining);
          if (includeRoster) refreshAccountTimes = false;
          return;
        } catch (err) {
          if (!current() && err !== refreshFailure) return;
          if (includeRoster && err.status === 400 && err.record?.kind === "accounts") {
            await sendRoster(roster);
            refreshAccountTimes = false;
          } else if (includeRoster && err.status === 413) {
            refreshAccountTimes = false;
          } else if (err.status === 400 && err.record) {
            const bad = remaining.filter(({ kind }) => kind === err.record.kind)[err.record.index];
            if (!bad) throw err;
            reject(bad, err);
            remaining = remaining.filter((entry) => entry !== bad);
          } else if (err.status === 413 && remaining.length > 1) {
            const middle = Math.ceil(remaining.length / 2);
            await sendPosts(remaining.slice(0, middle));
            remaining = remaining.slice(middle);
          } else if (err.status === 413) {
            reject(remaining[0], err);
            return;
          } else {
            throw err;
          }
        }
      }
    }

    // Account state and sign-in changes need a full roster. Acknowledged work can use the last assignment.
    const rosterKeys = roster.map(({ accountKey }) => accountKey).sort();
    const rosterChanged = JSON.stringify(rosterKeys) !== JSON.stringify(state.roster ?? []);
    const needsRoster = rosterChanged || roster.some((entry) => changed(entry, accountHashes));
    if (needsRoster) {
      registering = !collectFor;
      await sendRoster(roster);
    } else if (roster.length && at - Math.max(state.checkedAt ?? 0, state.lastEmptyAt ?? 0) >= hour &&
        statsPushCollectionDue([...accounts.keys()], at)) {
      saveStatsPushState(identity, { lastEmptyAt: at });
      await send({}, []);
    }
    if (!current() || !collectFor || !canReadPosts()) return;
    if (!scanNeeded && !needsRoster) return;
    const assigned = [...accounts.keys()].filter((id) => collectFor.has(accounts.get(id).accountKey));
    scanNeeded = false;
    if (!assigned.length) return;
    const hashes = statsPushHashes();
    const entries = statsPushPosts(assigned, at)
      .flatMap((row) => candidatesForPost(row, accounts.get(row.account_id)))
      .filter((entry) => changed(entry, hashes));
    refreshAccountTimes = !needsRoster;
    await sendPosts(entries);
  }

  async function run() {
    let connection;
    let state;
    try {
      connection = access();
      const identity = connection?.identity ?? null;
      state = statsPushState();
      if ((state?.identity ?? null) !== identity) {
        resetStatsPush(identity);
        state = statsPushState();
        scanNeeded = true;
      }
      collectFor = state?.collectFor ? new Set(state.collectFor) : undefined;
      if (!connection) return;
      const at = now();
      accounts = accountsForPush(at);
      if (state.blocked || state.retryAt > at) return;
      await synchronize(connection, state, at);
      if (!stopped && connection.current() && state.retryAt) saveStatsPushState(identity, { retryAt: null, failures: 0 });
    } catch (err) {
      if (stopped) return;
      const { status, code = "stats_push_failed" } = err;
      failure(code, statusMessages[status] ?? "作品数据暂时未能上传，将保留数据并重试。");
      if (!connection?.current()) return;
      scanNeeded = true;
      if ([401, 403, 409].includes(status)) {
        saveStatsPushState(connection.identity, { blocked: true });
      } else {
        const failures = state?.failures ?? 0;
        const delay = status === 429 && Number.isFinite(err.retryAfter) && err.retryAfter > 0 ? err.retryAfter * 1000
          : Math.min(hour, backoff[Math.min(failures, backoff.length - 1)] * (0.8 + 0.4 * random()));
        saveStatsPushState(connection.identity, { retryAt: now() + delay, failures: failures + Number(status !== 429) });
      }
    } finally {
      registering = false;
    }
  }

  return {
    pulse({ collected = false } = {}) {
      if (stopped) return;
      scanNeeded ||= collected;
      active ??= run().catch((err) => log(`[stats.push] stats_push_event_failed 无法保存上传状态：${err.message}`))
        .finally(() => { active = null; });
      return active;
    },
    heldLanes() {
      if (!registering && !collectFor) return [];
      return [...accounts].filter(([, { accountKey }]) => !collectFor?.has(accountKey)).map(([id]) => id);
    },
    stop() { stopped = true; },
  };
}
