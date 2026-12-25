// 中转的客户端一侧：制作机上传（可断点续传）、发布机下载（Range 续传 + sha256 核对）。
// 不碰数据库、不碰平台；token 只放在 Authorization 头里，不进日志、不进错误信息。

import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { CUT_COVERS, CUT_TARGETS, assertCutPlatforms, isVersionedDelivery, validateDeliveryEnvelope, unsupportedDelivery, usesCutCovers, usesCutTargets } from "./delivery-v1.mjs";

export class RelayError extends Error {
  constructor(message, { status = null, code = "relay_error", retryable = false, data = null } = {}) {
    super(message);
    this.name = "RelayError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.data = data;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const base = (url) => String(url).replace(/\/+$/, "");
export const relayConnectionKey = ({ accountId, token }) => accountId ?? createHash("sha256").update(token).digest("hex");

export async function hashFile(path) {
  const h = createHash("sha256");
  await pipeline(createReadStream(path), h);
  return h.digest("hex");
}

/** 同内容的文件共用中转里的同一份 blob。 */
export const uniqueBlobs = (files) => [...new Map(files.map((file) => [file.sha256, file])).values()];

/** 网络错误和 5xx/408/429 值得重试；401/409/422/507 这类重试也没用。 */
export async function withRetry(fn, { retries = 5, backoffMs = 1000, sleepImpl = sleep, onRetry = () => {} } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      const retryable = err instanceof RelayError ? err.retryable : true;
      if (!retryable || attempt >= retries) throw err;
      onRetry(err, attempt + 1);
      await sleepImpl(backoffMs * 2 ** Math.min(attempt, 5));
    }
  }
}

async function request({ url, token, method = "GET", path, body, headers = {}, duplex, signal }) {
  const rotating = typeof token === "function";
  const credential = rotating ? await token({ method, path }) : token;
  const authorization = rotating && typeof credential?.authorization === "string"
    ? credential.authorization : `Bearer ${credential}`;
  let res;
  try {
    res = await fetch(`${base(url)}${path}`, {
      method,
      // Avoid stale connections for pull reports, which are unsafe to replay.
      // Streamed uploads keep their transport so early 401/507 replies can arrive before the body ends.
      headers: {
        authorization,
        ...(!duplex && { connection: "close" }),
        ...(body && typeof body === "string" ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      ...(rotating && { redirect: "error" }),
      body,
      duplex,
      signal,
    });
  } catch (err) {
    throw new RelayError(`连不上 Hifabu（${err.cause?.code ?? err.message}）`, { code: "unreachable", retryable: true });
  }
  return res;
}

async function failOf(res, fallback) {
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* 没有 JSON 正文 */
  }
  if (res.status === 401) return new RelayError(data?.message ?? "Hifabu 无法验证这台电脑的登录，请检查 Hifabu 登录。", { status: 401, code: "unauthorized", data });
  return new RelayError(data?.message ?? `${fallback}（Hifabu 返回 ${res.status}）`, {
    status: res.status,
    code: data?.error ?? "relay_error",
    retryable: (res.status >= 500 && res.status !== 507) || res.status === 408 || res.status === 429,
    data,
  });
}

const pushSignal = (signal) => {
  const timeout = AbortSignal.timeout(10_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
};

async function pushReply(res) {
  try {
    return await res.json();
  } catch {
    throw new RelayError("读取 Hifabu 回报时连接中断，稍后重试。", { code: "interrupted", retryable: true });
  }
}

export async function getBlobStatus({ url, token, sha256, signal }) {
  const res = await request({ url, token, path: `/v1/blobs/${sha256}/status`, signal: pushSignal(signal) });
  if (!res.ok) throw await failOf(res, "查询上传进度失败");
  return pushReply(res);
}

function checkUploadSource(file, size) {
  let stat;
  try {
    stat = statSync(file);
  } catch (err) {
    throw new RelayError(`读不到制作机上的素材「${file}」（${err.code}）`, { code: "source_unavailable" });
  }
  if (!stat.isFile() || stat.size !== size) {
    throw new RelayError(`制作机上的素材「${file}」在登记后发生了变化`, { code: "source_unavailable" });
  }
}

export async function ping({ url, token, details = false, signal }) {
  const res = await request({ url, token, path: details ? "/v1/ping?details=1" : "/v1/ping", signal: pushSignal(signal) });
  if (!res.ok) throw await failOf(res, "连接 Hifabu 失败");
  return pushReply(res);
}

export function assertPublisherAccepts(info, schema) {
  if (!Array.isArray(info.accepts) || !info.accepts.includes(schema)) throw unsupportedDelivery();
}

export async function getGroupSnapshot({ url, token, signal }, { requireRoute = false } = {}) {
  const res = await request({ url, token, path: "/v1/group-snapshot", signal: pushSignal(signal) });
  if (res.status === 404 && !requireRoute) {
    await res.body?.cancel();
    return null; // Older relays are still allowed on the delivery path.
  }
  if (!res.ok) throw await failOf(res, "读取账号组快照失败");
  return (await pushReply(res)).snapshot;
}

export function deliveryTargetGroup(snapshot, group) {
  if (!snapshot) return;
  const target = snapshot.groups.find(({ name }) => name === group);
  if (!target) {
    const groups = snapshot.groups.map(({ name }) => name);
    throw new RelayError("发布机上没有「" + group + "」组，现在有：" + (groups.join("、") || "没有账号组") + "。", {
      code: "group_not_found", data: { groups },
    });
  }
  return target;
}

const outdatedService = () => new RelayError("Hifabu 服务端还没更新完，过一会儿再试。", { code: "service_outdated" });
const supports = (features, feature) => Array.isArray(features) && features.includes(feature);

/** 服务端不支持仍须重试。发布机不支持时返回 true，文件可先交给 Hifabu。 */
export function checkDeliveryFeatures(manifest, info) {
  const required = [...(usesCutTargets(manifest) ? [CUT_TARGETS] : []), ...(usesCutCovers(manifest) ? [CUT_COVERS] : [])];
  if (required.some((feature) => !supports(info?.relay?.features, feature))) throw outdatedService();
  return required.length > 0 && (!supports(info?.accepts, manifest.schema) ||
    required.some((feature) => !supports(info?.features, feature)));
}

export async function checkCutTargets(cfg, manifest) {
  const snapshot = await getGroupSnapshot(cfg, { requireRoute: true }).catch((err) => {
    if (err.status === 404) throw outdatedService();
    throw err;
  });
  const group = deliveryTargetGroup(snapshot, manifest.target.group.trim());
  if (!group) return;
  const available = [...new Set(group.accounts.map(({ platform }) => platform))];
  for (const cut of manifest.cuts) assertCutPlatforms(cut.title?.trim() ?? manifest.work.title, cut.platforms, group.name, available);
  return group;
}

/** 读流时盯着进度：停住太久就掐断让重试接上，不然一条死连接会把后台拉取永远挂住。 */
function watch(onBytes, controller, stallMs, { waitForReply = false } = {}) {
  let timer = null;
  const arm = () => {
    clearTimeout(timer);
    if (stallMs > 0) timer = setTimeout(() => controller.abort(), stallMs);
  };
  arm();
  const t = new Transform({
    transform(chunk, _enc, cb) {
      arm();
      onBytes(chunk.length);
      cb(null, chunk);
    },
    flush(cb) {
      if (!waitForReply) clearTimeout(timer);
      cb();
    },
  });
  t.on("error", () => clearTimeout(timer));
  return { stream: t, stop: () => clearTimeout(timer) };
}

/**
 * 上传一个文件。先问云端收到多少，从那里续传；整个文件传满后云端核对 sha256。
 * `retries` 内的网络失败自动续传，调用方不用管。
 */
export async function pushBlob({ url, token, file, sha256, size, onProgress = () => {}, retries = 5, backoffMs = 1000, stallMs = 60e3, signal }) {
  return withRetry(
    async () => {
      signal?.throwIfAborted();
      const { complete, received } = await getBlobStatus({ url, token, sha256, signal });
      if (complete) {
        onProgress(size, size);
        return { skipped: true };
      }
      if (received < size) checkUploadSource(file, size);
      const controller = new AbortController();
      const uploadSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      const w = watch((n) => onProgress(Math.min(size, (w.sent += n)), size), controller, stallMs, { waitForReply: true });
      w.sent = received;
      onProgress(received, size);
      // 上次连接可能在最后一字节写入后断了；用空 PUT 让中转校验半截文件并转正。
      const source = received < size ? createReadStream(file, { start: received, end: size - 1 }) : null;
      let readError;
      source?.on("error", (err) => { if (err.syscall === "open" || err.syscall === "read") readError = err; });
      const feeding = source && pipeline(source, w.stream).catch(() => {});
      try {
        const body = source ? Readable.toWeb(w.stream) : null;
        const res = await request({ url, token, method: "PUT", path: `/v1/blobs/${sha256}?offset=${received}&total=${size}`, body, duplex: "half", signal: uploadSignal });
        if (res.status === 409) {
          const data = await pushReply(res);
          throw new RelayError(data.message ?? "云端收到的位置和本地对不上，从云端的位置重新续传", {
            status: 409, code: data.error ?? "offset_mismatch", retryable: true, data,
          });
        }
        if (!res.ok) throw await failOf(res, "上传失败");
        const out = await pushReply(res);
        if (!out.complete) throw new RelayError("上传中断，续传", { code: "incomplete", retryable: true });
        return out;
      } catch (err) {
        if (readError) throw new RelayError(`读不到制作机上的素材「${file}」（${readError.code}）`, { code: "source_unavailable" });
        throw err;
      } finally {
        w.stop();
        w.stream.destroy();
        await feeding;
      }
    },
    { retries, backoffMs },
  );
}

export const newDeliveryId = () => `dl_${randomBytes(8).toString("hex")}`;

/** 上传一次投递：所有文件（同 sha 只传一次）+ 清单。返回投递 id。 */
export async function pushDelivery({ url, token, group, manifest, files, onProgress = () => {}, retries = 5, backoffMs = 1000, id = newDeliveryId(), signal, publisherInfo }) {
  // files: [{ sha256, size, name, path }]
  const unique = uniqueBlobs(files);
  const blobs = unique.map(({ sha256, size, name }) => ({ sha256, size, name }));
  if (isVersionedDelivery(manifest)) {
    validateDeliveryEnvelope({ manifest, group, blobs });
    const cfg = { url, token, signal };
    const details = publisherInfo ?? await withRetry(() => ping(cfg), { retries, backoffMs });
    const targeted = usesCutTargets(manifest);
    checkDeliveryFeatures(manifest, details);
    if (targeted) await checkCutTargets(cfg, manifest);
    else if (!usesCutCovers(manifest)) assertPublisherAccepts(details, manifest.schema);
  }
  const deliveryTotal = unique.reduce((sum, file) => sum + file.size, 0);
  let completedBytes = 0;
  for (const f of unique) {
    await pushBlob({
      url, token, file: f.path, sha256: f.sha256, size: f.size, retries, backoffMs, signal,
      onProgress: (sent, total) => onProgress({ name: f.name, sent, total, deliverySent: completedBytes + sent, deliveryTotal }),
    });
    completedBytes += f.size;
  }
  const body = JSON.stringify({ id, group, manifest, blobs });
  const delivery = await withRetry(
    async () => {
      signal?.throwIfAborted();
      const res = await request({ url, token, method: "POST", path: "/v1/deliveries", body, signal: pushSignal(signal) });
      if (!res.ok) throw await failOf(res, "建投递失败");
      const reply = await pushReply(res);
      if (reply?.id !== id) throw new RelayError("Hifabu 回报缺少投递号，稍后重试。", { code: "interrupted", retryable: true });
      return reply;
    },
    { retries, backoffMs },
  );
  return delivery;
}

export async function listDeliveries({ url, token, states = null, accepts, features, groupSnapshot }, { includeMetadata = false } = {}) {
  const read = async (res) => {
    const reply = await res.json();
    return includeMetadata ? reply : reply.deliveries;
  };
  const query = states ? "?state=" + states.join(",") : "";
  if (accepts != null) {
    const reported = await request({ url, token, path: "/v1/deliveries/pull" + query, method: "POST",
      body: JSON.stringify({ accepts, features, groupSnapshot }), signal: AbortSignal.timeout(10_000) });
    if (reported.ok) return read(reported);
    if (![404, 405].includes(reported.status)) throw await failOf(reported, "报告发布机能力或读取待拉取的投递失败");
    await reported.body?.cancel();
  }
  const res = await request({ url, token, path: "/v1/deliveries" + query, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw await failOf(res, "读取待拉取的投递失败");
  return read(res);
}

export async function listDeliveryStatus({ url, token }) {
  const res = await request({ url, token, path: "/v1/deliveries?view=maker", signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw await failOf(res, "查看投递列表失败");
  return res.json();
}

export async function getDeliveryStatus({ url, token, id }) {
  const res = await request({ url, token, path: `/v1/deliveries/${encodeURIComponent(id)}`, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw await failOf(res, "查看投递失败");
  return res.json();
}

export async function reportState({ url, token, id, state, reason, summary, progress, errorCode, nextStep, downloadBytesPerSecond }) {
  const body = JSON.stringify({ state, reason, summary, progress, errorCode, nextStep, downloadBytesPerSecond });
  const res = await request({ url, token, method: "POST", path: `/v1/deliveries/${id}/state`, body, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw await failOf(res, "回报状态失败");
  return res.json();
}

/**
 * 下载一个文件到 dest：半截放 dest.part，用 Range 续传，下完核对 sha256 再改名。
 * 哈希对不上就丢掉半截并抛 `hash_mismatch`（不重试：重下一遍多半还是错，交给人看）。
 */
export async function downloadBlob({ url, token, sha256, size, dest, onProgress = () => {}, retries = 5, backoffMs = 1000, stallMs = 60e3 }) {
  mkdirSync(dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  if (existsSync(dest)) {
    if (statSync(dest).size === size && (await hashFile(dest)) === sha256) return { cached: true };
    rmSync(dest, { force: true });
  }
  await withRetry(
    async () => {
      let have = existsSync(part) ? statSync(part).size : 0;
      if (have > size) {
        rmSync(part, { force: true });
        have = 0;
      }
      if (have < size) {
        const controller = new AbortController();
        const res = await request({ url, token, path: `/v1/blobs/${sha256}`, headers: have ? { range: `bytes=${have}-` } : {}, signal: controller.signal });
        if (!res.ok) throw await failOf(res, "下载失败");
        if (res.status === 200 && have) have = 0; // 对方没按 Range 回：从头来
        const w = watch((n) => onProgress(Math.min(size, (w.got += n)), size), controller, stallMs);
        w.got = have;
        onProgress(have, size);
        try {
          await pipeline(Readable.fromWeb(res.body), w.stream, createWriteStream(part, { flags: have ? "a" : "w" }));
        } catch (err) {
          throw new RelayError(`下载中断（${err.message}），稍后续传`, { code: "interrupted", retryable: true });
        } finally {
          w.stop();
        }
      }
      if (statSync(part).size !== size) throw new RelayError("下载没下完，续传", { code: "incomplete", retryable: true });
    },
    { retries, backoffMs },
  );
  if ((await hashFile(part)) !== sha256) {
    rmSync(part, { force: true });
    throw new RelayError("下载下来的文件和清单里的 sha256 对不上", { code: "hash_mismatch" });
  }
  renameSync(part, dest);
  return { cached: false };
}
