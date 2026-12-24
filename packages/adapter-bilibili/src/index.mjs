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
import { open } from "../../core/src/index.mjs";
import { getAccount } from "../../core/src/store.mjs";
import { BUILTIN_COVER_SLOTS } from "../../core/src/plan-rules.mjs";
import { listSinceReached } from "../../core/src/contract.mjs";
import { AdapterError } from "../../core/src/errors.mjs";
import { componentBinary, componentUnavailable } from "../../core/src/components.mjs";
import { resolvePublishAsset, resolvePublishCopy, uploadPercent, uploadProgressReporter } from "../../core/src/publish-flow.mjs";
import { createBrowserSample } from "../../driver-browser/src/web-sample.mjs";
import { openAccount } from "../../driver-browser/src/index.mjs";
import { createBilibiliQrLogin, login, loginStatus, clearCredentials, QR_LOGIN } from "./login.mjs";

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36";
const ARCHIVES = "https://member.bilibili.com/x/web/archives";
const RELATION_STATS = "https://api.bilibili.com/x/relation/stat";

/** 平台怪癖写在这里，不进业务逻辑：延时发布必须 ≥4 小时，否则立即发。 */
const MIN_SCHEDULE_MS = 4.2 * 3600e3;

function biliup(args, { signal, onUploadProgress, onUploaded } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const binary = componentBinary("biliup");
    if (!binary) return reject(new AdapterError("component_missing"));
    const timeout = signal && onUploadProgress ? 0 : 3600e3;
    let heartbeat;
    const child = execFile(binary, args, { signal, timeout, maxBuffer: 64 << 20, encoding: "utf8", windowsHide: true }, (err, stdout, stderr) => {
      clearInterval(heartbeat);
      if (err?.code === "ENOENT") return reject(new AdapterError("component_missing", null, { cause: err }));
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        err.message = `${err.message}\n${String(stdout ?? "").slice(-800)}${String(stderr ?? "").slice(-800)}`;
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

const isAuthError = (err) =>
  /登录|login|cookie|未授权|-101|401|csrf/i.test(err?.message ?? "") || /-101/.test(String(err?.stdout ?? ""));

// ------------------------------------------------------------------ 数据

// 标题、正文、话题、元数据由 core 按平台稿解析后传入（ACC-v2-copy-03），这里不再 JOIN work 表。
function load(publishId, copy = resolvePublishCopy(publishId)) {
  const db = open();
  const row = db
    .prepare(
      `SELECT p.*, a.platform, a.handle, a.credential_ref, a.id AS account_id
         FROM publish p
         JOIN account a ON a.id = p.account_id
        WHERE p.id = ?`,
    )
    .get(publishId);
  if (!row) throw new Error(`找不到发布：${publishId}`);
  return { db, row, meta: JSON.parse(copy.metaJson), overrides: copy.overridesJson ? JSON.parse(copy.overridesJson) : {} };
}

function cookiesOf(credentialRef) {
  if (!credentialRef) throw new Error("这个 B站账号还没有凭证：在账号页点「重新登录」，用页面扫码完成登录（会自动写入凭证路径）");
  if (!existsSync(credentialRef)) throw new Error(`B站登录文件不存在：${credentialRef}（在账号页点「重新登录」重新扫码，登录完成后会写回这个路径）`);
  const parsed = JSON.parse(readFileSync(credentialRef, "utf8"));
  const list = parsed?.cookie_info?.cookies ?? parsed?.cookies ?? [];
  const pair = (name) => list.find((c) => c.name === name)?.value;
  if (!pair("SESSDATA")) throw new Error(`${credentialRef} 里没有 SESSDATA，登录态无效`);
  return {
    header: list.map((c) => `${c.name}=${c.value}`).join("; "),
    sessdata: pair("SESSDATA"),
    biliJct: pair("bili_jct"),
    mid: pair("DedeUserID"),
  };
}

// ------------------------------------------------------------------ 发布

async function publish({ publishId, asset: given = null, copy: givenCopy = null, covers: selectedCovers, dryRun = false, signal, onStep, onUploadProgress }) {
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

  if (!asset || !existsSync(asset)) throw new AdapterError("asset_invalid", `找不到成片：${asset}`);

  const at = row.scheduled_at ? Number(row.scheduled_at) : null;
  const dtime = at && at > Date.now() + MIN_SCHEDULE_MS ? ["--dtime", String(Math.floor(at / 1000))] : [];
  const args = ["upload", asset, "--title", title, "--desc", desc, "--tag", tags.join(","), "--tid", String(tid), "--copyright", "1", ...dtime];
  const coverArgs = cover ? ["--cover", cover] : [];

  if (dryRun) return { dryRun: true, args: [...args, ...coverArgs], title, tags, tid, ...(notes.length ? { notes } : {}) };

  try {
    cookiesOf(row.credential_ref); // 先判登录态，避免传给 biliup 一个坏文件
    onStep?.("续期 B 站登录");
    await biliup(["-u", row.credential_ref, "renew"], { signal }).catch(() => {});
    const upload = (options) => {
      signal?.throwIfAborted();
      onStep?.("等待视频上传完成");
      return biliup(["-u", row.credential_ref, ...args, ...options], {
        signal, onUploadProgress, onUploaded: () => onStep?.("向 B 站提交稿件"),
      });
    };
    let out;
    try {
      out = await upload(coverArgs);
    } catch (err) {
      // biliup 在上传视频前先上传封面。只在错误可确定出自该步骤时再用默认封面投稿。
      if (!cover || !/\bcover_up error\b|\/x\/vu\/web\/cover\/up\b|^\s*(?:Error:\s*)?cover: |^Error:.*(?:封面上传失败|上传封面失败|failed to upload cover)/im.test(err.stderr ?? "")) throw err;
      signal?.throwIfAborted();
      notes.push("封面没设上：B 站投稿组件上传封面失败");
      out = await upload([]);
    }
    let bvid = out.match(/BV[0-9A-Za-z]{10}/)?.[0];
    if (!bvid) {
      // 投稿成功但输出里没 BV 号：去稿件列表按标题找一次（工厂同款兜底）
      signal?.throwIfAborted();
      onStep?.("到 B 站稿件列表核对");
      const list = await biliup(["-u", row.credential_ref, "list"], { signal }).catch(() => "");
      bvid = list.split("\n").find((l) => l.includes(title))?.match(/BV[0-9A-Za-z]{10}/)?.[0];
    }
    if (!bvid) throw new AdapterError("unknown", `biliup 投稿完成但没有拿到 BV 号，请在创作中心核对：\n${out.slice(-800)}`);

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
  } catch (err) {
    if (err instanceof AdapterError) throw err;
    const message = String(err?.message ?? err);
    const detail = err.stderr === undefined ? err : { message: `${err.stderr}\n${err.stdout}` };
    throw new AdapterError(isAuthError(detail) ? "auth" : "unknown", message);
  }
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

async function fetchCollectJson(url, cookies, signal) {
  const timeout = AbortSignal.timeout(30_000);
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Referer: "https://member.bilibili.com/", Cookie: cookies.header },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if ([412, 429].includes(res.status)) {
    const error = archivesRiskError(res.status);
    error.httpStatus = res.status;
    throw error;
  }
  const json = await res.json();
  if ([-412, -352].includes(Number(json.code))) throw archivesRiskError(json.code);
  if (json.code !== 0) throw new Error(`bilibili ${new URL(url).pathname}: ${json.code} ${json.message}`);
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
    isLoginRequest: ({ hostname, pathname }) => hostname === "passport.bilibili.com" &&
      /^\/x\/passport-login\/web\/qrcode\/(?:generate|poll)\/?$/.test(pathname),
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
      if (code === -101) throw new AdapterError("auth", "B 站登录过期，请重新扫码");
    },
  }, { ...options, open: (opts) => open({ ...opts, network: "direct", platformLabel: "B 站" }) });
}

async function fetchArchivePage(cookies, pn, { status, signal } = {}) {
  const data = await fetchCollectJson(`${ARCHIVES}?status=${status}&pn=${pn}&ps=50`, cookies, signal);
  return data?.arc_audits ?? [];
}

async function fetchFollowers(cookies, signal) {
  const data = await fetchCollectJson(`${RELATION_STATS}?vmid=${cookies.mid}`, cookies, signal);
  if (data?.mid != null && String(data.mid) !== String(cookies.mid)) {
    throw new AdapterError("flaky_ui", "B 站返回的粉丝数与当前账号不匹配");
  }
  const count = data?.follower;
  return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

async function fetchArchives(cookies, { pages = 20, budget, externalId } = {}) {
  const all = new Map();
  for (let pn = 1; pn <= pages; pn++) {
    if (budget && !budget.beforePage()) throw budget.deferredError();
    const page = await fetchArchivePage(cookies, pn, { status: "is_pubing,pubed,not_pubed" });
    for (const a of page) all.set(a.Archive.bvid, a.stat);
    if (all.has(externalId) || page.length < 50) break;
  }
  return all;
}

function archivesFailure(err) {
  if (err instanceof AdapterError) return err;
  // 页面改版 / 风控 / 登录过期 三者要分开，否则排障只能靠猜
  const auth = isAuthError(err);
  return new AdapterError(auth ? "auth" : "flaky_ui", String(err.message).slice(0, 300), { cause: err });
}

function cookiesForCollect(credentialRef) {
  try {
    return cookiesOf(credentialRef);
  } catch (err) {
    throw new AdapterError("auth", String(err.message), { cause: err });
  }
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
async function list({ accountId, since, pageBudget = 20, deadline, shouldYield, beforePage, beforeFollowers, onPage, signal } = {}) {
  const row = getAccount(accountId);
  if (!row) throw new AdapterError("unknown", `没有这个账号：${accountId}`);
  const cookies = cookiesForCollect(row.credential_ref);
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
      if (failure.platformCode) failure.platformCode = "bilibili_risk_control";
      throw failure;
    }
  };

  while (pages < pageBudget) {
    if (signal?.aborted || Date.now() >= deadline) {
      stopReason = "deadline";
      break;
    }
    if (beforePage && !(await beforePage())) break;
    const page = await request(() => fetchArchivePage(cookies, pages + 1, { status: "pubed", signal }));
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
    followersTotal = await request(() => fetchFollowers(cookies, signal));
  }
  const times = posts.map((p) => p.publishedAt).filter(Number.isFinite);
  return {
    posts, pages, complete, oldestSeenAt: times.length ? Math.min(...times) : null, stopReason,
    ...(followersTotal !== undefined && { followersTotal }),
  };
}

// ------------------------------------------------------------------ 单条指标

async function collect({ publishId }, budget) {
  const { row } = load(publishId);
  if (!row.external_id) throw new AdapterError("unknown", "这条发布还没有 B站 BV 号，无法采集");

  const cookies = cookiesForCollect(row.credential_ref);
  let archives;
  try {
    archives = await fetchArchives(cookies, { budget, externalId: row.external_id });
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
async function check({ accountId }) {
  const unavailable = componentUnavailable("biliup");
  if (unavailable) throw new AdapterError("component_missing", unavailable);
  if (!accountId) throw new AdapterError("unknown", "check 需要 accountId");
  const row = open().prepare("SELECT credential_ref FROM account WHERE id = ?").get(accountId);
  if (!row) throw new AdapterError("unknown", `没有这个账号：${accountId}`);
  try {
    cookiesOf(row.credential_ref);
  } catch (err) {
    throw new AdapterError("auth", String(err.message), { cause: err });
  }
  try {
    await biliup(["-u", row.credential_ref, "renew"], { timeout: 60e3 });
  } catch (err) {
    if (isAuthError(err)) throw new AdapterError("auth", `biliup 续期失败：${err.message}`.slice(0, 300), { cause: err });
    throw new AdapterError("flaky_ui", `biliup 调不动：${err.message}`.slice(0, 300), { cause: err });
  }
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
  metersCollectPages: true,
  collect,
  list,
  sample: createBilibiliSample(),
};
