// B站适配器。
//
// 发布走 biliup（社区 CLI，模拟官方投稿客户端接口 + 用户自己的 cookie），所以不需要任何开发者资质；
// 指标走创作中心的稿件列表接口（公开接口对本机海外 IP 返回 412，这是视频工厂踩过的坑）。
//
// 移植自 trustbridge/videos/factory/publishers/bilibili.mjs，但改了两件事：
//   · 账号、分区、素材都从内存数据来，不再写死在代码里
//   · 待手动勾选的 AI 声明和指定的合集用 followup 追踪

import { execFile } from "node:child_process";
import { readFileSync, existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { getAccount } from "../../core/src/store.mjs";
import { BUILTIN_COVER_SLOTS } from "../../core/src/plan-rules.mjs";
import { listSinceReached } from "../../core/src/contract.mjs";
import { AdapterError } from "../../core/src/errors.mjs";
import { componentBinary, componentUnavailable } from "../../core/src/components.mjs";
import { getPublishRow, publishSubmissionLedger, resolvePublishAsset, resolvePublishCopy, uploadPercent, uploadProgressReporter } from "../../core/src/publish-flow.mjs";
import { createBrowserSample } from "../../driver-browser/src/web-sample.mjs";
import { chromeUserAgent, openAccount } from "../../driver-browser/src/index.mjs";
import { bilibiliTransport, createBilibiliQrLogin, login, loginStatus, clearCredentials, QR_LOGIN } from "./login.mjs";

const ARCHIVES = "https://member.bilibili.com/x/web/archives";
const RELATION_STATS = "https://api.bilibili.com/x/relation/stat";

/** 平台怪癖写在这里，不进业务逻辑：延时发布必须 ≥4 小时，否则立即发。 */
const MIN_SCHEDULE_MS = 4.2 * 3600e3;

const RENEW_TIMEOUT_MS = 60_000;
const RENEW_ATTEMPTS = 2;
const ledger = publishSubmissionLedger("bilibili");

const unconfirmed = () => new AdapterError("result_unconfirmed", "B 站投稿结果待确认，请到 B 站创作中心核对稿件");
const publishClickError = (publishId) => ledger.hasPublishClick(publishId) ? unconfirmed() : null;

function biliupEnv(route) {
  if (!bilibiliTransport(route)) return undefined;
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/(?:^|_)proxy$/i.test(key)) delete env[key];
  }
  // A missing proxy variable can make biliup fall back to the system proxy.
  return { ...env, NO_PROXY: "*", no_proxy: "*" };
}

function biliup(args, { env, signal, onUploadProgress, onUploaded, timeout = signal && onUploadProgress ? 0 : 3600e3 } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const binary = componentBinary("biliup");
    if (!binary) return reject(new AdapterError("component_missing"));
    let heartbeat;
    const child = execFile(binary, args, { ...(env && { env }), signal, timeout, maxBuffer: 64 << 20, encoding: "utf8", windowsHide: true }, (err, stdout, stderr) => {
      clearInterval(heartbeat);
      if (err?.code === "ENOENT") return reject(new AdapterError("component_missing"));
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve(stdout);
    });
    if (!onUploadProgress) return;

    const report = uploadProgressReporter(onUploadProgress);
    // biliup-rs 的进度条在非终端输出时通常不可见。只在 upload 子进程运行时按分钟报告。
    report(null);
    heartbeat = setInterval(() => {
      if (!signal?.aborted) report(null);
    }, 60e3);
    let uploaded = false;
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on("line", (line) => {
        if (signal?.aborted || uploaded) return;
        if (line.includes("Upload completed:")) {
          uploaded = true;
          clearInterval(heartbeat);
          onUploaded?.();
          return;
        }
        const percent = uploadPercent(line);
        if (percent !== null) {
          clearInterval(heartbeat);
          report(percent);
        }
      });
    }
  });
}

function loginError({ platformCode, httpStatus, credentialIssue } = {}, message = "B 站登录失效，请重新扫码") {
  return Object.assign(new AdapterError("auth", message), { platformCode, httpStatus, credentialIssue });
}

// Only inspect the component's terminal error record. A log line, command or URL is not a response.
function cliFailure(err) {
  const terminal = String(err.stderr ?? "").split(/\r?\n/).findLast((line) => line.startsWith("Error: ")) ?? "";
  const detail = terminal.slice(7);
  const httpStatus = Number(detail.match(/^HTTP(?: status(?: client error| server error)?)? [ (]*(\d{3})\b/)?.[1]);
  const network = err.killed || err.code === "ABORT_ERR" || /^error sending request for url \(/.test(detail);
  if (httpStatus) return { httpStatus, network: httpStatus >= 500 };
  const debugCode = detail.match(/^ResponseData \{ code: (-?\d+),/);
  if (debugCode) return { platformCode: Number(debugCode[1]) };
  try {
    const json = JSON.parse(detail);
    if (Number.isInteger(json?.code)) return { platformCode: json.code };
  } catch {}
  return { network };
}

function isLoginFailure({ platformCode, httpStatus }, renew = false) {
  return httpStatus === 401 || platformCode === -101 || (renew && platformCode === -400);
}

function riskFailure({ platformCode, httpStatus }) {
  if ([412, 429].includes(httpStatus)) {
    return Object.assign(archivesRiskError(httpStatus), { httpStatus });
  }
  if ([-412, -352].includes(platformCode)) return archivesRiskError(platformCode);
  return null;
}

function load(publishId, copy = resolvePublishCopy(publishId)) {
  const publish = getPublishRow(publishId);
  if (!publish) throw new AdapterError("unknown", "找不到这条 B 站发布");
  return { row: { ...publish, credential_ref: getAccount(publish.account_id)?.credential_ref },
    meta: JSON.parse(copy.metaJson), overrides: copy.overridesJson ? JSON.parse(copy.overridesJson) : {} };
}

const hasCredentialValue = (value) => typeof value === "string" && value.trim() !== "";

function hasRenewFields({ sso, token_info: token }) {
  // biliup 0.2.4 deserializes LoginInfo and TokenInfo before making a renewal request.
  return Array.isArray(sso) && sso.every((entry) => typeof entry === "string") &&
    hasCredentialValue(token?.access_token) && hasCredentialValue(token?.refresh_token) &&
    Number.isInteger(token.expires_in) && token.expires_in >= 0 && token.expires_in <= 0xffff_ffff &&
    Number.isInteger(token.mid) && token.mid >= 0;
}

function cookiesOf(credentialRef, { renew = false } = {}) {
  let contents;
  try {
    if (credentialRef) contents = readFileSync(credentialRef, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw new AdapterError("flaky_ui", "无法读取 B 站凭证文件，请检查发布机存储");
  }
  if (contents === undefined) {
    const message = credentialRef ? "B 站凭证文件缺失，请重新扫码" : "B 站账号还没有凭证，请重新扫码";
    throw loginError({ credentialIssue: "missing_file" }, message);
  }
  let parsed;
  try {
    parsed = JSON.parse(contents);
  } catch {
    throw new AdapterError("flaky_ui", "无法解析 B 站凭证文件，请检查发布机存储");
  }
  const list = parsed?.cookie_info?.cookies ?? (renew ? undefined : parsed?.cookies);
  const cookies = Array.isArray(list) ? list.filter((c) => typeof c?.name === "string" && typeof c.value === "string") : [];
  const pair = (name) => cookies.find((c) => c.name === name)?.value;
  if (!hasCredentialValue(pair("SESSDATA")) || (renew && !hasRenewFields(parsed))) {
    throw loginError({ credentialIssue: "missing_fields" }, "B 站凭证缺少必要字段，请重新扫码");
  }
  return { header: cookies.map((c) => `${c.name}=${c.value}`).join("; "), mid: pair("DedeUserID") };
}

async function renewLogin(credentialRef, { env, signal, queued = false } = {}) {
  cookiesOf(credentialRef, { renew: true });
  // A queued operation already has the runner's retry budget and backoff.
  const attempts = queued ? 1 : RENEW_ATTEMPTS;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await biliup(["-u", credentialRef, "renew"], { env, signal, timeout: RENEW_TIMEOUT_MS });
      return;
    } catch (err) {
      if (err instanceof AdapterError) throw err;
      const failure = cliFailure(err);
      if (isLoginFailure(failure, true)) throw loginError(failure);
      const risk = riskFailure(failure);
      if (risk) throw risk;
      if (!failure.network) throw new AdapterError("flaky_ui", "B 站续期失败，无法确认登录状态");
      if (signal?.aborted || attempt === attempts) {
        throw new AdapterError("network_unreachable", "B 站续期遇到网络故障或超时，请检查网络");
      }
    }
  }
}

function receiptBvid(output) {
  // biliup 0.2.4 logs the submission response as a Rust ResponseData debug record.
  const clean = output.replace(/\x1b\[[0-9;]*m/g, "");
  const ids = new Set();
  for (const line of clean.split(/\r?\n/)) {
    const data = line.match(/^.* INFO +biliup::uploader::bilibili: ResponseData \{ code: 0, data: Some\(Object \{(.*)\}\)/)?.[1];
    for (const match of data?.matchAll(/(?:^|, )"bvid": String\("(BV[0-9A-Za-z]{10})"\)/g) ?? []) ids.add(match[1]);
  }
  return ids.size === 1 ? ids.values().next().value : null;
}

function coverFailedBeforeSubmit(err) {
  const detail = String(err.stderr ?? "").split(/\r?\n/).findLast((line) => line.startsWith("Error: "));
  if (String(err.stdout ?? "").includes("Upload completed:") || String(err.stderr ?? "").includes("Upload completed:")) return false;
  return /^Error: (?:cover_up error$|cover: |error sending request for url \(https:\/\/member\.bilibili\.com\/x\/vu\/web\/cover\/up\)$)/.test(detail ?? "");
}

// ------------------------------------------------------------------ 发布

async function publish({ publishId, asset: given = null, copy: givenCopy = null, covers: selectedCovers, dryRun = false, signal, onStep, onUploadProgress, queued = false, route, beforeSubmit }) {
  const recorded = !dryRun && publishClickError(publishId);
  if (recorded) throw recorded;
  const unavailable = !dryRun && componentUnavailable("biliup");
  if (unavailable) throw new AdapterError("component_missing", unavailable);
  const copy = givenCopy ?? resolvePublishCopy(publishId);
  const { row, meta, overrides } = load(publishId, copy);
  const title = String(copy.title).slice(0, 80);
  const desc = String(overrides.desc ?? copy.body ?? "").slice(0, 2000);
  const tags = (copy.tags ?? []).map((t) => String(t).replace(/[,，]/g, " ").trim().slice(0, 20)).filter(Boolean).slice(0, 10);
  const tid = overrides.tid ?? meta.bilibili?.tid ?? 208; // 知识 · 职业职场
  const requestedCover = selectedCovers === undefined
    ? overrides.cover ?? overrides.bilibili?.cover ?? meta.bilibili?.cover ?? meta.cover
    : selectedCovers["4:3"];
  let cover = typeof requestedCover === "string" && requestedCover.trim() ? resolve(requestedCover.trim()) : null;
  const notes = [];
  if (cover && !statSync(cover, { throwIfNoEntry: false })?.isFile()) {
    notes.push("封面没设上：封面文件不存在或不是文件");
    cover = null;
  }
  // 素材路径由 core 按平台稿的语言版本解析后传入（ACC-v2-confirm-07）；直接调用（dry-run、测试）时
  // 也问 core，不自己读作品表的素材列——那一列只是第一支成片的第一个版本。
  const asset = given ?? resolvePublishAsset(publishId).asset;

  if (!asset || !existsSync(asset)) throw new AdapterError("asset_invalid", "找不到 B 站投稿成片");

  const at = row.scheduled_at ? Number(row.scheduled_at) : null;
  const dtime = at && at > Date.now() + MIN_SCHEDULE_MS ? ["--dtime", String(Math.floor(at / 1000))] : [];
  const args = ["upload", asset, "--title", title, "--desc", desc, "--tag", tags.join(","), "--tid", String(tid), "--copyright", "1", ...dtime];
  const coverArgs = cover ? ["--cover", cover] : [];

  if (dryRun) return { dryRun: true, args: [...args, ...coverArgs], title, tags, tid, ...(notes.length ? { notes } : {}) };

  const env = biliupEnv(route);
  onStep?.("续期 B 站登录");
  await renewLogin(row.credential_ref, { env, signal, queued });

  const upload = (options) => {
    onStep?.("等待视频上传完成");
    beforeSubmit?.();
    return biliup(["-u", row.credential_ref, ...args, ...options], {
      env, signal, onUploadProgress, onUploaded: () => onStep?.("向 B 站提交稿件"),
    });
  };
  if (signal?.aborted) throw new AdapterError("timeout", "B 站续期后已中止，尚未上传");
  // Write before spawning: a killed worker can leave the CLI running or lose its receipt.
  let reservation;
  try {
    reservation = ledger.reserve(publishId, beforeSubmit, route);
  } catch (err) {
    if (err instanceof AdapterError) throw err;
    throw new AdapterError("flaky_ui", "B 站投稿记录无法写入，本次未启动投稿");
  }
  if (!reservation) throw unconfirmed();
  let out;
  try {
    try {
      out = await upload(coverArgs);
    } catch (err) {
      if (!cover || signal?.aborted || !coverFailedBeforeSubmit(err)) throw err;
      notes.push("封面没设上：B 站投稿组件上传封面失败");
      out = await upload([]);
    }
  } catch (err) {
    const failure = cliFailure(err);
    if (!signal?.aborted && (err?.code === "component_missing" || isLoginFailure(failure))) {
      ledger.reject(publishId, reservation);
      throw err?.code === "component_missing" ? err : loginError(failure);
    }
    const risk = riskFailure(failure);
    throw Object.assign(unconfirmed(), risk && { platformCode: risk.platformCode, httpStatus: risk.httpStatus });
  }
  const bvid = receiptBvid(out);
  // A list lookup has no correlation ID when the receipt is lost. Even a unique title can belong to an older submission.
  if (!bvid) throw unconfirmed();

  const url = `https://www.bilibili.com/video/${bvid}/`;
  const followups = [];
  // biliup 没有可核实的 AI 声明参数。旧作品未提供字段时按 AI 生成处理。
  if ((meta.ai_generated ?? true) === true) {
    followups.push({ kind: "declare_ai_generated", hint: "创作中心：勾选「AI 生成内容」声明" });
  }
  if (overrides.collection) {
    followups.push({ kind: "add_to_collection", hint: `创作中心：加入合集「${overrides.collection}」`, verify: "collection" });
  }

  return { id: bvid, url, visibility: "public", state: "published", followups, ...(notes.length ? { notes } : {}) };
}

// ------------------------------------------------------------------ 指标

function metricsFrom(stat) {
  const m = {};
  if (stat.view != null) m.play = stat.view;
  if (stat.like != null) m.like = stat.like;
  if (stat.favorite != null) m.fav = stat.favorite;
  if (stat.coin != null) m.coin = stat.coin;
  if (stat.share != null) m.share = stat.share;
  if (stat.reply != null) m.comment = stat.reply;
  return m;
}

function archivesRiskError(code) {
  const error = new AdapterError("platform_reject", `B 站创作中心提示风控（${code}）：已停止采集，账号暂停三天`);
  error.platformCode = String(code);
  return error;
}

async function fetchCollectJson(url, cookies, signal, transport) {
  const userAgent = cookies.userAgent ??= chromeUserAgent();
  const timeout = AbortSignal.timeout(30_000);
  const request = transport?.fetch ?? fetch;
  const res = await request(url, {
    headers: { "User-Agent": userAgent, Referer: "https://member.bilibili.com/", Cookie: cookies.header },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const status = { httpStatus: res.status };
  if (isLoginFailure(status)) throw loginError(status);
  const httpRisk = riskFailure(status);
  if (httpRisk) throw httpRisk;
  if (res.status >= 500) throw new AdapterError("network_unreachable", "B 站采集接口暂时不可用");
  const json = await res.json();
  const business = { platformCode: Number(json?.code) };
  if (isLoginFailure(business)) throw loginError(business);
  const risk = riskFailure(business);
  if (risk) throw risk;
  if (res.ok === false || json?.code !== 0) throw new AdapterError("flaky_ui", "B 站采集接口返回异常");
  return json.data;
}

/** The creator center controls the detail URL. Use the first data link in page order. */
function latestArchiveDataLink() {
  const bv = /(?:^|[^\w])BV[0-9A-Za-z]{10}(?=$|[^\w])/i;
  for (const link of document.querySelectorAll("a[href]")) {
    const url = URL.parse(link.href);
    if (!url || url.origin !== location.origin || url.href === location.href ||
        !url.pathname.startsWith("/platform/data-up/")) continue;
    const query = [url.searchParams, new URLSearchParams(url.hash.split("?")[1])];
    if (query.some((params) => [...params].some(([key, value]) => /^bvid$/i.test(key) && bv.test(value))) ||
        bv.test(url.pathname) || bv.test(url.hash.split("?")[0])) return url.href;
  }
  return null;
}

export function createBilibiliSample({ open = openAccount, ...options } = {}) {
  return createBrowserSample({
    platform: "bilibili",
    label: "B 站",
    loginDetail: "B 站登录过期，请重新扫码",
    loginHosts: ["passport.bilibili.com"],
    inlineLoginNotice: "扫码登录|扫描二维码登录",
    loginRoutes: [{
      host: "passport.bilibili.com",
      path: /^\/x\/passport-login\/web\/qrcode\/(?:generate|poll)\/?$/.source,
    }],
    isDataEndpoint: ({ origin, pathname }) => [ARCHIVES, RELATION_STATS].includes(origin + pathname),
    isDataResponse({ origin, pathname }, json) {
      if (json?.code !== 0) return false;
      const endpoint = origin + pathname;
      if (endpoint === ARCHIVES) return Array.isArray(json.data?.arc_audits);
      if (endpoint === RELATION_STATS) {
        const followers = json.data?.follower;
        return Number.isSafeInteger(followers) && followers >= 0;
      }
      return false;
    },
    findDetail: latestArchiveDataLink,
    checkJson(json) {
      const code = Number(json?.code);
      if ([-412, -352].includes(code)) throw archivesRiskError(code);
      if (code === -101) throw loginError({ platformCode: code });
    },
  }, { ...options, open: (opts) => open({ ...opts, network: "direct", platformLabel: "B 站" }) });
}

async function fetchArchivePage(cookies, pn, { status, signal, transport } = {}) {
  const data = await fetchCollectJson(`${ARCHIVES}?status=${status}&pn=${pn}&ps=50`, cookies, signal, transport);
  return data?.arc_audits ?? [];
}

async function fetchFollowers(cookies, signal, transport) {
  const data = await fetchCollectJson(`${RELATION_STATS}?vmid=${cookies.mid}`, cookies, signal, transport);
  if (data?.mid != null && String(data.mid) !== String(cookies.mid)) {
    throw new AdapterError("flaky_ui", "B 站返回的粉丝数与当前账号不匹配");
  }
  const count = data?.follower;
  return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

async function fetchArchives(cookies, { pages = 20, budget, externalId, transport } = {}) {
  const all = new Map();
  for (let pn = 1; pn <= pages; pn++) {
    if (budget && !budget.beforePage()) throw budget.deferredError();
    const page = await fetchArchivePage(cookies, pn, { status: "is_pubing,pubed,not_pubed", transport });
    for (const a of page) all.set(a.Archive.bvid, a.stat);
    if (all.has(externalId) || page.length < 50) break;
  }
  return all;
}

function archivesFailure(err) {
  if (err instanceof AdapterError) return err;
  if (err instanceof TypeError || ["TimeoutError", "AbortError"].includes(err?.name)) {
    return new AdapterError("network_unreachable", "B 站采集请求遇到网络故障或超时");
  }
  return new AdapterError("flaky_ui", "无法读取 B 站采集结果");
}

// ------------------------------------------------------------------ 作品列表

function postFrom({ Archive: archive, stat }) {
  const cover = String(archive.cover ?? "");
  return {
    externalId: archive.bvid,
    url: `https://www.bilibili.com/video/${archive.bvid}/`,
    title: archive.title ?? null,
    publishedAt: archive.ptime > 0 ? archive.ptime * 1000 : null,
    durationS: archive.duration > 0 ? archive.duration : null,
    coverUrl: cover ? cover.replace(/^(http:)?\/\//, "https://") : null,
    metrics: metricsFrom(stat ?? {}),
    source: "intercept",
    pinned: false, // 稿件列表没有置顶这回事
  };
}

/**
 * 账号的已发布稿件，从第 1 页翻起。`beforePage` 在每次请求前扣账（返回 false 就不请求），
 * `onPage` 让 core 当场保存收到的页；间隔与总账本由 core 管。
 */
async function list({ accountId, since, pageBudget = 20, deadline, shouldYield, beforePage, beforeFollowers, onPage, signal, route } = {}) {
  const row = getAccount(accountId);
  if (!row) throw new AdapterError("unknown", `没有这个账号：${accountId}`);
  const transport = bilibiliTransport(route);
  const cookies = cookiesOf(row.credential_ref);
  const posts = [];
  let pages = 0;
  let complete = false;
  let stopReason = "budget";
  const request = async (fn) => {
    try {
      return await fn();
    } catch (err) {
      if (signal?.aborted) throw new AdapterError("timeout", "B 站作品列表采集已到时限", { cause: err });
      const failure = archivesFailure(err);
      if (failure.code === "platform_reject" && failure.platformCode) failure.platformCode = "bilibili_risk_control";
      throw failure;
    }
  };

  while (pages < pageBudget) {
    if (signal?.aborted || Date.now() >= deadline) {
      stopReason = "deadline";
      break;
    }
    if (beforePage && !(await beforePage())) break;
    const page = await request(() => fetchArchivePage(cookies, pages + 1, { status: "pubed", signal, transport }));
    pages++;
    const found = page.map(postFrom);
    posts.push(...found);
    onPage?.(found);
    if (page.length < 50 || listSinceReached(posts, since)) {
      complete = true;
      stopReason = "since";
      break;
    }
    if (shouldYield?.()) {
      stopReason = "yield";
      break;
    }
  }

  let followersTotal;
  if (complete && pages < pageBudget && /^[1-9]\d*$/.test(String(cookies.mid)) && await beforeFollowers?.()) {
    followersTotal = await request(() => fetchFollowers(cookies, signal, transport));
  }
  const times = posts.map((p) => p.publishedAt).filter(Number.isFinite);
  return {
    posts, pages, complete, oldestSeenAt: times.length ? Math.min(...times) : null, stopReason,
    ...(followersTotal !== undefined && { followersTotal }),
  };
}

// ------------------------------------------------------------------ 单条指标

async function collect({ publishId, route }, budget) {
  const { row } = load(publishId);
  if (!row.external_id) throw new AdapterError("unknown", "这条发布还没有 B站 BV 号，无法采集");

  const transport = bilibiliTransport(route);
  const cookies = cookiesOf(row.credential_ref);
  let archives;
  try {
    archives = await fetchArchives(cookies, { budget, externalId: row.external_id, transport });
  } catch (err) {
    throw archivesFailure(err);
  }

  const stat = archives.get(row.external_id);
  if (!stat) throw new AdapterError("unknown", `创作中心稿件列表里找不到 ${row.external_id}`);

  const metrics = metricsFrom(stat);
  return {
    source: "intercept",
    status: metrics.play == null ? "partial" : "ok",
    metrics,
    capturedAt: Date.now(),
  };
}

// ------------------------------------------------------------------ 登录态

/**
 * 主动探测登录态：能读 cookie 文件，且 biliup 愿意用它 refresh。
 * `renew` 会顺带续期，这是我们想要的副作用——每 6 小时一次，登录态不容易放到过期。
 */
async function check({ accountId, queued = false, route }) {
  const unavailable = componentUnavailable("biliup");
  if (unavailable) throw new AdapterError("component_missing", unavailable);
  const account = getAccount(accountId);
  if (!account) throw new AdapterError("unknown", "找不到这个 B 站账号");
  await renewLogin(account.credential_ref, { env: biliupEnv(route), queued });
  return { state: "ok" };
}

// ------------------------------------------------------------------ 契约

export default {
  platform: "bilibili",
  capabilities: {
    qrLogin: QR_LOGIN,
    cover: { slots: BUILTIN_COVER_SLOTS.bilibili },
    publish: "cli", // biliup 是模拟官方客户端的 CLI，按契约归 cli 路线
    collect: "web", // 指标读创作中心接口，不是 biliup
    list: "api", // 同一个接口，带 cookie 直接请求，不开浏览器
    draft: false, // biliup 没有草稿箱：要么发，要么不发
    requiresQualification: false,
    visibility: [], // 稿件先过审再公开，发布时不能选可见性
    minScheduleLeadMs: MIN_SCHEDULE_MS,
  },
  ready() {
    const unavailable = componentUnavailable("biliup");
    if (unavailable) return unavailable;
    if (!componentBinary("biliup")) return "B站 未配置：这台电脑上没有装 B站 的投稿组件";
    return null;
  },
  // 页面扫码：开有头窗口 → 人扫码 → 适配器把 cookie 写成 biliup 的 cookies 文件。
  // `biliup login` 本身必须有 TTY（实测 0.2.4 报 not a terminal），所以不再要求人开终端。
  login,
  loginStatus,
  ...createBilibiliQrLogin(),
  /** 退出登录 / 换号：删掉这个账号的 biliup 登录文件。 */
  logout: ({ accountId, credentialRef = null }) => ({ removed: clearCredentials(accountId, credentialRef) }),
  check,
  publish,
  publishClickError,
  clearPublishClick: ledger.clearPublishClick,
  metersCollectPages: true,
  collect,
  list,
  sample: createBilibiliSample(),
};
