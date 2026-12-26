import { atomicWrite, atomicWriteSync, readStateFileSync } from "./atomic-file.mjs";
// The daemon: one process owns the database and the queue, and every other face is a client.
//
// Why a daemon at all (BLUEPRINT §3.1): writing from the CLI, the web page and a card handler at
// the same time is how three clients grow three subtly different notions of "published". So the
// CLI talks to this process over local IPC, the browser will talk to the same dispatch over
// 127.0.0.1, and the socket never listens on a public interface.
//
// The HTTP layer is deliberately thin: route → validate args → call a handler → audit. Anything
// that looks like business logic belongs in handlers.mjs, not here.

import { readEnv } from "./env.mjs";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { paths, newId, open } from "./index.mjs";
import { matchRoute, ROUTES } from "./routes.mjs";
import { findCommand, parseArgs } from "./commands.mjs";
import { createRunner } from "./runner.mjs";
import { createStatsPusher } from "./stats-push.mjs";
import { applyTerminalFailure, getPublishRow, sweepStuckPublishesWithBrowser } from "./publish-flow.mjs";
import { publishTimeoutMs, readConfig } from "./config.mjs";
import { startCheckSweeper, startLoginChecker } from "./scheduler.mjs";
import { startEgressWatcher } from "./egress.mjs";
import { setLoginRecording } from "./adapters.mjs";
import { deliverPending, handleCardEvent } from "./notify.mjs";
import { getAccount, getBinding, migrateInternationalSubmissions, statusSnapshot, listPublishes, listRuns, listAccounts, countPublished, recordHeartbeat, publishCoverFile, publishAttemptEvidenceFile, egressRevision } from "./store.mjs";
import { setupStatus } from "./setup.mjs";
import { platformLabel } from "./cards.mjs";
import { startAutoUpdate, buildInfo, displayVersion, hasLocalUpdateSource } from "./update.mjs";
import { verifyApproval, applyApproval } from "./approval.mjs";
import { adoptOrphanAccounts } from "../../driver-browser/src/index.mjs";

const MAX_BODY = 1 << 20;
const MAX_ASSET = 4 * 1024 * 1024 * 1024; // 4GB：单条视频的上限，超了直接拒绝而不是写满磁盘
export const DAEMON_START_TIMEOUT_MS = 6000;
export const DOCTOR_NETWORK_IPC = "/internal/doctor/network";
export const DOCTOR_ADDRESSES_IPC = "/internal/doctor/addresses";

const WEB_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "web", "public");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

/**
 * 干净 URL 的显式别名：页面文件用设计稿的文件名，导航路径是 `/today` 这类干净地址。
 * 只映射静态页，不碰 `/api/*`——命令路由仍由 `routes.mjs` 从命令表派生，这里不写第二套。
 *
 * v2 外壳（#148）：四个页面——今天、作品（含详情）、数据、系统。旧的账号墙、总览、矩阵、
 * 日历不再有页面；账号管理并入系统页，发布计划按 PRD 不再单独成页（在「今天」里看接下来要发的）。
 * 登录 / 添加账号 / 账号组 / 任务日志的旧页面已删除（#209），地址见下面的跳转表。
 */
const PAGE_ALIASES = new Map([
  ["/", "today.html"],
  ["/today", "today.html"],
  ["/works", "works.html"],
  ["/work", "work.html"],
  ["/data", "data.html"],
  ["/system", "system.html"],
  ["/accounts", "system.html"],
  ["/plan", "today.html"],
]);

/**
 * 旧地址跳到系统页对应位置（ACC-v2-sys-07）：接入账号和账号组都并进了 /system，
 * 书签、旧页面里的链接、飞书卡片里的老链接都不该 404。302 而不是 301：目标是页面内锚点，别被浏览器永久缓存。
 */
const LEGACY_REDIRECTS = new Map([
  ["/accounts/add", "/system#add"],
  ["/add", "/system#add"],
  ["/add.html", "/system#add"],
  ["/groups", "/system#groups"],
  ["/groups.html", "/system#groups"],
  // 旧发布台和任务页统一回到今天（ACC-problems-01）。
  ["/publish", "/today"],
  ["/publish.html", "/today"],
  ["/runs", "/today"],
  ["/runs.html", "/today"],
  ["/tasks", "/today"],
]);

/** 静态页只服务 web/public 里的文件；任何越界路径都当 404，不做「聪明」的路径修正。 */
function staticFile(webRoot, pathname) {
  const clean = pathname.replace(/\/+$/, "") || "/";
  let rel = clean === "/" ? (PAGE_ALIASES.get("/") ?? "index.html") : clean.replace(/^\/+/, "");
  if (!rel || rel.includes("\0")) return null;
  // 干净 URL：/works → works.html（文件存在才映射），账号页用上面的显式别名。
  if (!extname(rel)) {
    const alias = PAGE_ALIASES.get(clean);
    if (alias) rel = alias;
    else if (existsSync(resolve(webRoot, rel + ".html"))) rel += ".html";
  }
  const root = resolve(webRoot);
  const file = resolve(join(root, rel));
  if (file !== root && !file.startsWith(root + sep)) return null;
  if (!existsSync(file) || !statSync(file).isFile()) return null;
  return file;
}

function serveStatic(res, file) {
  res.writeHead(200, {
    "content-type": MIME[extname(file)] ?? "application/octet-stream",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  createReadStream(file).pipe(res);
}

/* ---------------------------------------------------------------- 素材文件（/media）
 *
 * 今天页要看片：浏览器没法读本机绝对路径，所以 core 把它交出来。安全边界与 /api 完全一样——
 * 先过 dispatcher 顶部的「只允许本机」判断，非本机请求拿不到任何字节。
 *
 * URL 只收一个 id，路径由 core 按 version_id 查库得到，不接受任何来自 URL 的路径片段，
 * 所以既没有 `..` 穿越，也不会把 state/assets 以外的随手文件发出去。
 */
const MEDIA_TYPES = new Map([
  [".mp4", "video/mp4"],
  [".m4v", "video/x-m4v"],
  [".mov", "video/quicktime"],
  [".webm", "video/webm"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
]);

/** 图文素材是一个图片目录：取文件名排序后的第一张图（ACC-v3-fid-03「图文用第一张图」）。不是目录就原样返回。 */
function firstImageOf(p) {
  try {
    if (!statSync(p).isDirectory()) return p;
    const name = readdirSync(p).filter((n) => !n.startsWith(".") && /^image\//.test(MEDIA_TYPES.get(extname(n).toLowerCase()) ?? "")).sort()[0];
    return name ? join(p, name) : p;
  } catch {
    return p;
  }
}

/** Resolve a saved version or platform draft to its local media file. */
function resolveMediaPath(versionId, { cover = false, publishId = null, slot = null } = {}) {
  try {
    if (publishId) return publishCoverFile(publishId, slot);
    if (typeof versionId !== "string" || !versionId.trim()) return null;
    const row = open().prepare("SELECT asset_path, meta_json FROM cut_version WHERE id = ?").get(versionId);
    // 入库封面（ACC-v3-fid-10 / ACC-layout-03）：只认库里这个版本 meta.cover / meta.covers 指向的文件，URL 不带任何路径。
    let c = null;
    if (cover) {
      let meta = null;
      try { meta = JSON.parse(row?.meta_json ?? "null"); } catch { meta = null; }
      if (slot) {
        const bySlot = meta?.covers && typeof meta.covers === "object" && Object.hasOwn(meta.covers, slot) ? meta.covers[slot] : null;
        return typeof bySlot === "string" && bySlot ? bySlot : null;
      }
      c = meta?.cover;
      if (typeof c === "string" && c) return c;
    }
    const asset = row?.asset_path ?? null;
    if (!asset) return null;
    // 图片目录：不管要封面还是要素材，都给第一张图；视频与单图没有入库封面时 cover=1 保持 404（页面退首帧）。
    const img = firstImageOf(asset);
    if (cover && img === asset) return null;
    return img;
  } catch {
    return null;
  }
}

/** `bytes=0-1023` → { start, end }；不合法返回 null（调用方回 416）。 */
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header ?? "").trim());
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (rawStart === "" && rawEnd === "") return null;
  let start;
  let end;
  if (rawStart === "") {
    // 尾巴：bytes=-500 = 最后 500 字节
    const tail = Number(rawEnd);
    if (!Number.isFinite(tail) || tail <= 0) return null;
    start = Math.max(0, size - tail);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === "" ? size - 1 : Number(rawEnd);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return null;
  return { start, end: Math.min(end, size - 1) };
}

function serveMedia(req, res, { versionId, cover = false, publishId = null, slot = null }) {
  const asset = resolveMediaPath(versionId, { cover, publishId, slot });
  if (!asset) {
    return send(res, 404, {
      ok: false,
      error: { code: "not_found", message: publishId ? "找不到这条平台稿的封面" : `没有这个版本：${versionId}（到作品页看有哪些作品）` },
    });
  }
  let stat = null;
  try {
    stat = statSync(asset);
  } catch {
    stat = null;
  }
  // 文件被移走 / 删掉了：说人话，别让页面卡在转圈上。
  if (!stat || !stat.isFile()) {
    return send(res, 404, {
      ok: false,
      error: { code: "media_missing", message: "这个版本的素材文件不在这台电脑上了（可能被移动或删除）" },
    });
  }
  const type = MEDIA_TYPES.get(extname(asset).toLowerCase());
  if (!type || (publishId && !type.startsWith("image/"))) {
    return send(res, 415, {
      ok: false,
      error: { code: "media_unsupported", message: `这个文件不能在这里播放：${basename(asset)}` },
    });
  }

  const size = stat.size;
  const base = {
    "content-type": type,
    "accept-ranges": "bytes",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  };
  const rangeHeader = req.headers?.range;
  if (rangeHeader) {
    const range = parseRange(rangeHeader, size);
    if (!range) {
      res.writeHead(416, { ...base, "content-range": `bytes */${size}` });
      return res.end();
    }
    res.writeHead(206, { ...base, "content-range": `bytes ${range.start}-${range.end}/${size}`, "content-length": range.end - range.start + 1 });
    if (req.method === "HEAD") return res.end();
    return createReadStream(asset, { start: range.start, end: range.end }).pipe(res);
  }
  res.writeHead(200, { ...base, "content-length": size });
  if (req.method === "HEAD") return res.end();
  return createReadStream(asset).pipe(res);
}

function servePublishEvidence(req, res, eventId, kind) {
  const file = publishAttemptEvidenceFile(eventId, kind);
  let bytes;
  try {
    if (file) bytes = readFileSync(file);
  } catch {
    // 文件可能在事件产生后被移走。
  }
  if (!bytes) return send(res, 404, { ok: false, error: { code: "not_found", message: "发布现场不在这台电脑上" } });
  res.writeHead(200, {
    "content-type": kind === "screenshot" ? "image/png" : "text/plain; charset=utf-8",
    "content-length": bytes.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  return res.end(req.method === "HEAD" ? undefined : bytes);
}

/**
 * 资产上传：浏览器没法给守护进程一个本机路径，所以文件先落到 state/assets/ 再当素材路径用。
 * 这是 publish.create 的传输层，不是新能力——CLI 直接用文件路径就等价，所以不进命令表。
 */
function receiveAsset(req, res, { assetsDir, log }) {
  let name = "asset.bin";
  try {
    name = decodeURIComponent(String(req.headers["x-vk-filename"] ?? "asset.bin"));
  } catch {
    /* 头部坏了就用默认名，下面的清洗会兜住 */
  }
  const safe = basename(name).replace(/[^\p{L}\p{N}._-]+/gu, "-").slice(-120) || "asset.bin";
  // 目录语义（ACC-publish-06）：带 x-vk-batch 的上传属于同一个「图集目录」，文件按 x-vk-index 前缀
  // 落进 assets/<batch>/，返回的 path 是目录而不是文件（字段与返回结构不变）。不带就是老的单文件。
  const batch = String(req.headers["x-vk-batch"] ?? "").replace(/[^A-Za-z0-9_-]+/g, "").slice(0, 64);
  const index = Math.max(0, Math.min(9999, Number.parseInt(String(req.headers["x-vk-index"] ?? "0"), 10) || 0));
  let target;
  let reportPath;
  if (batch) {
    const dir = join(assetsDir, `album-${batch}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    target = join(dir, `${String(index).padStart(4, "0")}-${safe}`);
    reportPath = dir;
  } else {
    mkdirSync(assetsDir, { recursive: true, mode: 0o700 });
    target = join(assetsDir, `${Date.now()}-${safe}`);
    reportPath = target;
  }

  let bytes = 0;
  let failed = null;
  const out = createWriteStream(target, { mode: 0o600 });
  req.on("data", (chunk) => {
    bytes += chunk.length;
    if (bytes > MAX_ASSET && !failed) {
      failed = "too_large";
      req.destroy();
      out.destroy();
      try {
        unlinkSync(target);
      } catch {
        /* 已经没了 */
      }
    }
  });
  req.on("error", () => out.destroy());
  out.on("error", (err) => {
    log(`[daemon] 资产写入失败：${err.message}`);
    if (!res.headersSent) send(res, 500, { ok: false, error: { code: "asset_write_failed", message: err.message } });
  });
  out.on("finish", () => {
    if (failed) return send(res, 413, { ok: false, error: { code: "too_large", message: "素材超过 4GB" } });
    if (bytes === 0) {
      try {
        unlinkSync(target);
      } catch {
        /* 忽略 */
      }
      return send(res, 400, { ok: false, error: { code: "empty_asset", message: "上传的是空文件" } });
    }
    log(`[daemon] 收到素材 ${safe}（${bytes} 字节）`);
    send(res, 200, { ok: true, path: reportPath, bytes });
  });
  req.pipe(out);
}

const readBody = (req) =>
  new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("请求体超过 1MB"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) return resolve({});
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("请求体必须是 JSON 对象");
        resolve(parsed);
      } catch (err) {
        reject(Object.assign(new Error(`请求体不是合法 JSON：${err.message}`), { status: 400 }));
      }
    });
    req.on("error", reject);
  });

/** /a/:token 的页面只收表单，不走 JSON。 */
function readForm(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
      if (body.length > 64 * 1024) reject(new Error("表单太大了"));
    });
    req.on("end", () => resolve(Object.fromEntries(new URLSearchParams(body))));
    req.on("error", reject);
  });
}

const page = (title, body) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${title}</title>
<style>
body{margin:0;background:#0b1117;color:#e6edf3;font:16px/1.6 -apple-system,system-ui,sans-serif;padding:24px}
.card{max-width:560px;margin:0 auto;background:#111a23;border:1px solid #24303c;border-radius:14px;padding:20px}
h1{font-size:20px;margin:0 0 4px}.muted{color:#8b9bab;font-size:13px}
.row{display:flex;gap:10px;margin-top:16px}
button{flex:1;padding:12px;border-radius:10px;border:1px solid #2b3947;background:#16222e;color:#e6edf3;font-size:15px}
button.primary{background:#2f6fed;border-color:#2f6fed}
button.danger{color:#ff9b9b;border-color:#5a2a2a}
.note{margin-top:14px;color:#8b9bab;font-size:12px}
</style></head><body><div class="card">${body}</div></body></html>`;

const escapeHtmlText = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * 手机审批页：GET 展示，POST 执行。链接自带签名与有效期，页面不暴露任何其他能力。
 */
async function approvalPage(req, res, { token }) {
  const sendHtml = (status, html) => {
    res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(html);
  };

  let data;
  try {
    data = verifyApproval(token);
  } catch (err) {
    return sendHtml(400, page("链接不可用", `<h1>链接不可用</h1><p class="muted">${err.message}</p>`));
  }

  const row = getPublishRow(data.p);
  if (!row) return sendHtml(404, page("找不到发布", `<h1>找不到这条发布</h1>`));
  const account = getAccount(row.account_id, { includeRemoved: true });
  const target = escapeHtmlText([platformLabel(row.platform), account?.display_name].filter(Boolean).join(" "));

  if (req.method === "POST") {
    let form;
    try {
      form = await readForm(req);
    } catch (err) {
      return sendHtml(400, page("提交失败", `<h1>提交失败</h1><p class="muted">${err.message}</p>`));
    }
    const decision = form.decision === "cancel" ? "cancel" : "retry";
    try {
      const result = applyApproval(token, decision, { actor: `link:${req.socket.remoteAddress ?? "phone"}` });
      return sendHtml(
        200,
        page("已处理", `<h1>${result.duplicate ? "已经处理过" : "已处理"}</h1>
          <p>${result.message}</p>
          <p class="muted">${target} · ${row.title ?? ""}</p>
          <div class="note">可以关掉这个页面了。</div>`),
      );
    } catch (err) {
      return sendHtml(400, page("没处理成", `<h1>没处理成</h1><p>${err.message}</p>`));
    }
  }

  const reason = row.fallback_reason ?? row.error_message ?? "";
  return sendHtml(
    200,
    page("需要你拍板", `<h1>需要你拍板</h1>
      <p class="muted">${target} · ${row.state}</p>
      <p>${row.title ?? "（无标题）"}</p>
      ${reason ? `<p class="muted">原因：${reason}</p>` : ""}
      <form method="post" action="">
        <div class="row">
          <button class="primary" name="decision" value="retry">重试发布</button>
          <button class="danger" name="decision" value="cancel">取消这条</button>
        </div>
      </form>
      <div class="note">链接 24 小时内有效 · 重复点击只执行一次 · 电脑上也能看到结果</div>`),
  );
}

/**
 * Query strings and JSON bodies arrive as strings. Coerce only where the command's declared arg
 * types say so — guessing types is how `"false"` becomes a truthy retry flag.
 */
export function coerceArgs(command, raw) {
  const out = { ...raw };
  for (const [key, spec] of Object.entries(command.args ?? {})) {
    const type = spec.replace(/\?$/, "");
    const value = out[key];
    if (typeof value !== "string") continue;
    if (type === "number" && /^-?\d+$/.test(value)) out[key] = Number(value);
    else if (type === "boolean" && (value === "true" || value === "false")) out[key] = value === "true";
    else if (type === "string[]") out[key] = value.split(",").map((v) => v.trim()).filter(Boolean);
  }
  return out;
}

function audit({ command, args, origin, actor, result, reason }) {
  if (command.audit !== "always") return;
  if (command.name === "egress.accept" && args?.confirmationCode) args = { ...args, confirmationCode: "[redacted]" };
  try {
    open()
      .prepare("INSERT INTO command_audit (id, name, actor, origin, args_json, result, reason, created_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(newId("cmd"), command.name, actor, origin, JSON.stringify(args ?? {}), result, reason ? String(reason).slice(0, 500) : null, Date.now());
  } catch {
    // An audit write must never turn a successful action into a failed one; the event log still has it.
  }
}

/** 页面不出现命令（ACC-v3-nocli-02）：成功结果里写给命令行看的 next / checkHint 提示，给页面时去掉。 */
const COMMAND_RE = /\bvk [a-z]|\bnpm (?:run|install|test)\b|\bcurl \S|config\.json/;
export function withoutCommandHints(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const out = { ...result };
  for (const key of ["next", "checkHint"]) {
    if (typeof out[key] === "string" && COMMAND_RE.test(out[key])) delete out[key];
  }
  return out;
}

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(body);
}

/**
 * 实时状态流（SSE）。控制台靠它把「刚发出去 / 刚失败」立刻显示出来，
 * 而不是每 20 秒才发现。只发变化摘要，不发整页数据——渲染仍在客户端。
 */
function streamState(req, res, { log, doctor = null }) {
  let doctorCache = null;
  let doctorAt = 0;
  const getDoctor = async () => {
    if (!doctor) return null;
    if (Date.now() - doctorAt < 5 * 60e3) return doctorCache;
    try {
      doctorCache = await doctor();
    } catch {
      doctorCache = null;
    }
    doctorAt = Date.now();
    return doctorCache;
  };
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.write("retry: 3000\n\n");

  let closed = false;
  const frame = async () => {
    const status = statusSnapshot();
    const { list, ...accounts } = status.accounts;
    const binding = getBinding("feishu");
    const setup = setupStatus({
      doctor: await getDoctor(),
      accounts: listAccounts(),
      channel: { bound: Boolean(binding), who: binding?.external_user_id ?? null },
      publishedCount: countPublished(),
    });
    // 每帧都重读 buildInfo()：发布机自动更新换了程序目录后，已打开的页面靠这个知道自己过期了（ACC-update-07）。
    const build = buildInfo();
    return {
      at: Date.now(),
      build: { commit: build.commit, version: displayVersion(build) },
      status: { ...status, accounts },
      egressRevision: egressRevision(),
      setup: { nextStep: setup.nextStep, done: setup.done, total: setup.total, steps: setup.steps.map((s) => ({ id: s.id, status: s.status })) },
      publishes: listPublishes({ limit: 20 }).map((p) => ({ id: p.id, state: p.state, updated_at: p.updated_at, platform: p.platform })),
      runs: listRuns({ limit: 20 }).map((r) => ({ id: r.id, kind: r.kind, state: r.state, target_id: r.target_id, attempts: r.attempts })),
    };
  };

  let pushing = false;
  const push = async () => {
    if (closed || pushing) return;
    pushing = true;
    try {
      const data = await frame();
      if (!closed) res.write(`data: ${JSON.stringify(data)}\n\n`);
    } catch (err) {
      closed = true;
      log(`[daemon] 实时流写入失败：${err.message}`);
    } finally {
      pushing = false;
    }
  };

  push();
  const timer = setInterval(push, 2000);
  timer.unref?.();
  req.on("close", () => {
    closed = true;
    clearInterval(timer);
  });
}

/** Path exists but with a different verb → 405, which is a different bug from 404. */
function pathExists(pathname) {
  return ROUTES.some((route) => route.regex.test(pathname));
}

export function createDispatcher({ handlers, log = () => {}, doctor = null, webRoot = WEB_ROOT, assetsDir = join(paths().state, "assets"), offline = false }) {
  return async function dispatch(req, res) {
    const started = Date.now();
    const url = new URL(req.url, "http://127.0.0.1");
    const pathname = url.pathname;

    const remote = req.socket.remoteAddress ?? "";
    const loopback = remote === "" || remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
    if (!loopback && !pathname.startsWith("/a/")) {
      return send(res, 403, { ok: false, error: { code: "forbidden", message: "这个接口只允许本机访问" } });
    }

    // 手机审批页：唯一允许从局域网访问的页面（安全边界见 serve 的 host 设置）。
    if (pathname.startsWith("/a/") && (req.method === "GET" || req.method === "POST")) {
      return approvalPage(req, res, { token: pathname.slice(3) });
    }

    // 素材文件（今天页看片）。只在这里按 id 查库，URL 里的任何路径片段都不会被当成路径用。
    if ((req.method === "GET" || req.method === "HEAD") && pathname.startsWith("/media/")) {
      const publishEvidence = /^\/media\/publish-attempt\/([a-zA-Z0-9_-]+)\/(screenshot|description)$/.exec(pathname);
      if (publishEvidence) return servePublishEvidence(req, res, publishEvidence[1], publishEvidence[2]);
      const publishCover = /^\/media\/publish\/([a-zA-Z0-9_-]+)\/cover$/.exec(pathname);
      if (publishCover) return serveMedia(req, res, { publishId: publishCover[1], slot: url.searchParams.get("slot") });
      let versionId = "";
      try {
        versionId = decodeURIComponent(pathname.slice("/media/".length)).replace(/\/+$/, "");
      } catch {
        versionId = "";
      }
      return serveMedia(req, res, { versionId, cover: url.searchParams.get("cover") === "1", slot: url.searchParams.get("slot") });
    }

    // 浏览器打开的是本地控制台；/api/* 之外只有静态页。
    if ((req.method === "GET" || req.method === "HEAD") && !pathname.startsWith("/api/")) {
      const moved = LEGACY_REDIRECTS.get(pathname.replace(/\/+$/, "") || "/");
      if (moved) {
        const search = url.search && !moved.includes("?") ? url.search : "";
        const [path, hash = ""] = moved.split("#");
        res.writeHead(302, { location: `${path}${search}${hash ? `#${hash}` : ""}` });
        return res.end();
      }
      const file = staticFile(webRoot, pathname);
      if (file) {
        // 已保存的账号头像可能指向平台域名，离线页面也不能加载它们。
        if (offline) res.setHeader("Content-Security-Policy", "img-src 'self' data: blob:");
        return serveStatic(res, file);
      }
      return send(res, 404, { ok: false, error: { code: "not_found", message: `没有这个文件：${pathname}` } });
    }
    if (req.method === "POST" && pathname === "/api/assets") {
      return receiveAsset(req, res, { assetsDir, log });
    }
    if (req.method === "GET" && pathname === "/api/stream") {
      return streamState(req, res, { log, doctor });
    }

    const hit = matchRoute(req.method, pathname);

    if (!hit) {
      return send(res, pathExists(pathname) ? 405 : 404, {
        ok: false,
        error: { code: pathExists(pathname) ? "method_not_allowed" : "not_found", message: `没有这个接口：${req.method} ${pathname}` },
      });
    }

    const command = findCommand(hit.command);
    const handler = handlers[hit.command];
    const origin = String(req.headers["x-vk-origin"] ?? "cli");
    const actor = String(req.headers["x-vk-actor"] ?? "local");

    if (!handler) {
      audit({ command, origin, actor, result: "error", reason: "not_implemented" });
      return send(res, 501, { ok: false, error: { code: "not_implemented", message: `命令 ${hit.command} 还没有实现` } });
    }

    let args;
    try {
      const body = req.method === "GET" || req.method === "DELETE" ? {} : await readBody(req);
      const query = Object.fromEntries(url.searchParams.entries());
      args = parseArgs(command, coerceArgs(command, { ...query, ...body, ...hit.params }));
    } catch (err) {
      audit({ command, origin, actor, result: "rejected", reason: err.message });
      return send(res, err.status ?? 400, { ok: false, error: { code: err.status === 413 ? "too_large" : "bad_request", message: err.message } });
    }

    try {
      // 改发布时间按来源区分要求（网页必须带时区），只有它需要知道是谁调的。
      const result = (await (command.name === "publish.reschedule" ? handler(args, { origin }) : handler(args))) ?? {};
      audit({ command, args, origin, actor, result: "ok" });
      log(`[daemon] ${command.name} ok ${Date.now() - started}ms`);
      return send(res, 200, { ...(origin === "web" ? withoutCommandHints(result) : result), ok: result.ok ?? true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      audit({ command, args, origin, actor, result: "error", reason: message });
      log(`[daemon] ${command.name} 失败：${message}`);
      // 带上页面要用的结构化细节（只在有值时）：最近能排的时间、哪条平台稿、超限清单。code / message 不变。
      const detail = {};
      if (Number.isFinite(err.suggestedAt)) detail.suggestedAt = err.suggestedAt;
      if (typeof err.publishId === "string") detail.publishId = err.publishId;
      if (Array.isArray(err.problems)) detail.problems = err.problems;
      // 一起改时间被拒绝：每条为什么不行、整组建议改到什么时候（ACC-reschedule-05）。
      if (Array.isArray(err.conflicts)) detail.conflicts = err.conflicts;
      if (Array.isArray(err.suggestion)) detail.suggestion = err.suggestion;
      // 没人定过时间的稿要看着具体时间确认：现在能用的时间、核对标记、哪几条保持各自的时间（ACC-user-time-02）。
      if (err.choice) detail.choice = err.choice;
      if (err.current) detail.current = err.current;
      // 被最小间隔或每日上限挡住：挡住它的那条（id、作品名、成片名、状态、时间），接口和命令行都能拿到（ACC-confirm-fb-12）。
      if (err.by && typeof err.by === "object") detail.by = err.by;
      // 带问题的平台稿不能确认：哪个平台、什么原因、下一步（ACC-confirm-fb-03）。
      if (Array.isArray(err.blocked)) detail.blocked = err.blocked;
      if (Array.isArray(err.blockers)) {
        detail.blockers = err.blockers;
        for (const key of ["platform", "reason", "nextStep"]) if (typeof err[key] === "string") detail[key] = err[key];
      }
      return send(res, 400, { ok: false, error: { code: err.code ?? "command_failed", message, ...detail, ...(err.hint && origin !== "web" ? { hint: String(err.hint) } : {}) } });
    }
  };
}

function listen(server, options) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

/** Keep ready/lock files next to the configured state directory on every platform. */
export function daemonSocketAddress(socketPath = paths().socket) {
  if (process.platform !== "win32") return socketPath;
  let directory;
  try {
    directory = realpathSync.native(dirname(socketPath));
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    directory = resolve(dirname(socketPath));
  }
  const identity = join(directory, basename(socketPath)).toLowerCase();
  const suffix = createHash("sha256").update(identity).digest("hex");
  return `\\\\.\\pipe\\hifabu-${suffix}`;
}

function readyFile(socketPath) {
  return basename(socketPath) === "vk.sock" ? join(dirname(socketPath), "daemon.json") : `${socketPath}.json`;
}

function readDaemonFile(file) {
  try {
    return JSON.parse(readStateFileSync(file));
  } catch (err) {
    if (err.code === "ENOENT" || err instanceof SyntaxError) return null;
    throw err;
  }
}

function removeDaemonFile(file) {
  try {
    unlinkSync(file);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
}

function hasPid(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err.code === "ESRCH") return false;
    if (err.code === "EPERM") return true;
    throw err;
  }
}

export function readDaemonReady(socketPath = paths().socket) {
  const info = readDaemonFile(readyFile(socketPath));
  return info?.socket === socketPath && hasPid(info.pid) ? info : null;
}

export function daemonStartingPid(socketPath) {
  const { pid } = readDaemonFile(`${socketPath}.pid`) ?? {};
  return hasPid(pid) ? pid : null;
}

export function reserveDaemonStart(socketPath, pid) {
  atomicWriteSync(`${socketPath}.pid`, JSON.stringify({ pid }));
}

// The launcher reserves a PID under this lock, then the daemon holds it for its
// lifetime. The OS releases it on process exit. This file has no tables or app data.
export function tryDaemonLock(socketPath) {
  const lock = new DatabaseSync(`${socketPath}.lock`);
  try {
    lock.exec("BEGIN IMMEDIATE");
    return () => lock.close();
  } catch (err) {
    lock.close();
    if (err.errcode === 5) return null; // SQLITE_BUSY
    throw err;
  }
}

// Connecting to the socket is independent of how quickly the daemon can handle
// an HTTP request. A connection timeout is inconclusive.
export function probeDaemonSocket(socketPath, timeout = 400) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(daemonSocketAddress(socketPath));
    const finish = (result) => { socket.destroy(); resolve(result); };
    socket.once("connect", () => finish("listening"));
    socket.setTimeout(timeout, () => finish("unknown"));
    socket.once("error", (err) => {
      if (err.code === "ENOENT" || err.code === "ECONNREFUSED") finish("absent");
      else reject(err);
    });
  });
}

async function claimDaemon(socketPath) {
  // A CLI may still be writing the reservation for the child it just spawned.
  const deadline = Date.now() + DAEMON_START_TIMEOUT_MS;
  let unlock;
  while (!(unlock = tryDaemonLock(socketPath))) {
    if (readDaemonReady(socketPath) || Date.now() >= deadline) throw new Error("守护进程已经在启动或运行");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  try {
    const starter = daemonStartingPid(socketPath);
    if ((starter && starter !== process.pid) || await probeDaemonSocket(socketPath) !== "absent") {
      throw new Error("守护进程已经在启动或运行");
    }
    removeDaemonFile(readyFile(socketPath));
    if (existsSync(socketPath)) {
      if (!lstatSync(socketPath).isSocket()) throw new Error(`守护进程的 socket 路径被其他文件占用：${socketPath}`);
      removeDaemonFile(socketPath);
    }
    removeDaemonFile(`${socketPath}.pid`);
    return unlock;
  } catch (err) {
    unlock();
    throw err;
  }
}

/**
 * 离线模式（#180）：验收与演示不得访问真实平台。
 *
 * 会走平台适配器 / 浏览器的 handler 一律换成「拒绝」，只改库的动作原样保留。
 * 队列 kind（publish / check / collect）也一并拒绝，这样即使有人手动把 run 塞进队列也不会触网。
 */
export const OFFLINE_BLOCKED = new Set([
  "publish", "check", "collect", // runner 的 kind
  "account.check", "account.connect", "account.youtube.use-builtin", "account.reauth", "account.creator", "account.logout", "account.switch", "collect.now",
  "egress.recheck", "egress.geodb",
]);
const OFFLINE_BLOCKED_PREFIXES = ["account.login."];

export function isOfflineBlocked(name) {
  return OFFLINE_BLOCKED.has(name) || OFFLINE_BLOCKED_PREFIXES.some((p) => name.startsWith(p));
}

export function offlineError(name) {
  const err = new Error(`离线模式：不会访问任何平台，「${name}」已拒绝（要真实操作，请用正常模式启动）`);
  err.code = "offline_mode";
  return err;
}

export function offlineHandlers(handlers) {
  const out = {};
  for (const [name, fn] of Object.entries(handlers)) {
    out[name] = isOfflineBlocked(name)
      ? () => {
          throw offlineError(name);
        }
      : fn;
  }
  // 命令层可能没有注册这些 handler（没装适配器）；仍要给出 offline_mode 而不是 not_implemented。
  for (const name of ["account.check", "account.connect", "account.youtube.use-builtin", "account.creator", "account.logout", "account.switch", "collect.now", "account.login.open", "account.login.start", "account.login.qr", "account.login.resend", "account.login.status", "account.login.verify", "account.login.cancel"]) {
    out[name] ??= () => {
      throw offlineError(name);
    };
  }
  return out;
}

/**
 * 发布机后台拉取（ACC-relay-03）：每 relay.interval_minutes（默认 5）分钟向中转拉一轮待投递，
 * 下载可续传、在后台跑，不占住守护进程的请求；每一轮都重读配置，`hifabu relay connect` 之后不用重启。
 * 没配中转就什么都不做；拉取失败只记日志（状态记在 meta 里，系统页看得见），下一轮再来。
 */
export function startRelayPuller({ pull, configured = (r) => r.url && r.pull_token, log = () => {}, startDelayMs = 5e3 } = {}) {
  let timer = null;
  let stopped = false;
  const schedule = (ms) => {
    if (stopped) return;
    timer = setTimeout(tick, ms);
    timer.unref?.();
  };
  async function tick() {
    const r = readConfig().relay ?? {};
    const mins = Number(r.interval_minutes);
    const next = () => schedule((Number.isFinite(mins) && mins > 0 ? mins : 5) * 60e3);
    try {
      if (configured(r)) await pull();
    } catch (err) {
      log(`[relay] 这一轮拉取没成功：${err.message}`);
    }
    next();
  }
  schedule(startDelayMs);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

/**
 * Starts the daemon. Both listeners share one dispatcher, so the unix socket and 127.0.0.1 cannot
 * drift apart. `port: 0` is for tests; the real port comes from config.
 */
export async function startDaemon({ socketPath = paths().socket, ...options } = {}) {
  const release = await claimDaemon(socketPath);
  try {
    const daemon = await runDaemon({ ...options, socketPath });
    const close = daemon.close;
    let closing;
    daemon.close = () => closing ??= close().finally(release);
    return daemon;
  } catch (err) {
    release();
    throw err;
  }
}

const ROLLBACK_GRACE_MS = 10 * 60_000;

export function canClaimInternationalPublish({ state = paths().state, prefix, startedAt, now = Date.now(), processAlive = pidIsAlive }) {
  const update = join(state, "update.lock");
  const install = join(state, "install.in-progress");
  const active = (file) => {
    try {
      const pid = Number(readFileSync(file, "utf8").trim());
      return Number.isSafeInteger(pid) && pid > 0 && processAlive(pid);
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  };
  if (active(update) || active(install)) return false;
  return now - startedAt >= ROLLBACK_GRACE_MS ||
    !(existsSync(update) || existsSync(install) || (prefix && existsSync(join(prefix, "app.prev"))));
}

function pidIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    throw error;
  }
}

async function privateSocketDirectory(socketPath) {
  // Node does not let us set or verify a service-user-only DACL on its Windows pipe.
  if (process.platform === "win32" || !process.geteuid) return false;
  try {
    const directory = dirname(socketPath);
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.uid !== process.geteuid() || (info.mode & 0o077) !== 0) return false;
    // macOS ACLs can grant directory search even when the mode bits deny it.
    if (process.platform === "darwin") {
      const { stdout } = await promisify(execFile)("/bin/ls", ["-lde", resolve(directory)], { timeout: 1000 });
      // Extended attributes can occupy the permission marker even when an ACL is present.
      return /^d[rwx-]{9}@? +[^\n]+\n$/.test(stdout);
    }
    return true;
  } catch {
    return false;
  }
}

function privateSocketFile(socketPath) {
  try {
    const socket = lstatSync(socketPath);
    return socket.isSocket() && socket.uid === process.geteuid() && (socket.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

function listenLocal(server, address) {
  if (process.platform === "win32") return listen(server, { path: address });
  // Bind synchronously with private permissions, so the socket is never briefly public.
  const previous = process.umask(0o177);
  try {
    return listen(server, { path: address });
  } finally {
    process.umask(previous);
  }
}

async function runDaemon({ handlers = {}, log = () => {}, port = 8787, host = "127.0.0.1", socketPath, runQueue = true, webRoot, channels = [], doctor = null, networkDoctor = null, offline = false, autoUpdate = null, inbox = null, statsAccess = null }) {
  // 离线服务不访问任何外部：登录成功也不探测出口位置（#325）。
  setLoginRecording(!offline);
  if (offline) {
    // 离线：不跑队列、不排体检/采集、不接飞书；handler 全部过一遍拦截。
    runQueue = false;
    channels = [];
    handlers = offlineHandlers(handlers);
  }
  const startedAt = Date.now();
  const app = fileURLToPath(new URL("../../../", import.meta.url));
  const prefix = readEnv("HIFABU_PREFIX") || (basename(app) === "app" ? dirname(app.replace(/[\\/]$/, "")) : null);
  if (runQueue) migrateInternationalSubmissions();
  const stats = runQueue && statsAccess ? createStatsPusher({ access: statsAccess, log, canReadPosts: () => !runner.collecting }) : null;
  const runner = createRunner({
    handlers,
    log,
    heldCollectionLanes: stats?.heldLanes,
    loginBusyLanes: () => handlers.loginBusyAccounts?.() ?? [],
    onCollectionFinished: () => { void stats?.pulse({ collected: true }); },
    canClaimPublish: handlers.canClaimPublish,
    canClaimInternationalPublish: () => canClaimInternationalPublish({ prefix, startedAt }),
    // When the queue gives up on a publish, the row has to end somewhere a person can see.
    onRunFailed: (run, err) => {
      if (run.kind === "publish") applyTerminalFailure(run.target_id, err);
    },
  });

  const dispatch = createDispatcher({ handlers, log, doctor, offline, ...(webRoot ? { webRoot } : {}) });
  const socketAddress = daemonSocketAddress(socketPath);
  const privateAtBind = networkDoctor && await privateSocketDirectory(socketPath);
  const listener = (ipc) => async (req, res) => {
    const pathname = new URL(req.url, "http://127.0.0.1").pathname;
    const includeAddresses = pathname === DOCTOR_ADDRESSES_IPC;
    if (pathname !== DOCTOR_NETWORK_IPC && !includeAddresses) return dispatch(req, res);
    const notFound = () => send(res, 404, { ok: false, error: { code: "not_found", message: "没有这个接口" } });
    if (!ipc || !networkDoctor || req.method !== "GET") return notFound();
    if (includeAddresses && (!privateAtBind || !privateSocketFile(socketPath) || !await privateSocketDirectory(socketPath))) return notFound();
    try {
      const { network, addresses } = await networkDoctor({ includeAddresses });
      return send(res, 200, includeAddresses ? { network, addresses } : { network });
    } catch {
      return send(res, 503, { ok: false, error: { code: "route_unknown", message: "无法取得后台线路判定" } });
    }
  };
  const httpServer = createServer(listener(false));
  const socketServer = createServer(listener(true));

  const closeListeners = () => Promise.all([httpServer, socketServer].map((server) => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(() => resolve()));
  }));
  const infoFile = readyFile(socketPath);
  let boundPort;
  try {
    await listen(httpServer, { host, port });
    await listenLocal(socketServer, socketAddress);
    boundPort = httpServer.address().port;
  } catch (err) {
    await closeListeners();
    throw err;
  }

  let stopSweeper = () => {};
  let stuckTimer = null;
  let stuckSweep = null;
  let heartbeatTimer = null;
  await inbox?.start();
  if (runQueue) {
    void stats?.pulse();
    runner.loop();
    const stopGeneric = startCheckSweeper({ log, offline, listPlatforms: handlers.listPlatforms });
    // 视频号：启动时查一次，之后只在每天的钟点和某条发布前 2 小时醒来，不做保活。
    const stopLogin = startLoginChecker({ log, offline });
    // 有位置暂停时每分钟复查，全部解除后回到每十分钟。
    const stopEgress = startEgressWatcher({ log, offline });
    stopSweeper = () => {
      stopGeneric();
      stopLogin();
      stopEgress();
    };

    // auto_running 的第二道保险（ACC-publish-05）：handler 的定时器只管进程还活着、run 还在
    // 手上的那一次。每 30 秒扫一遍没有活 run 的发布，先查点击记录，再按同一个总时限判定。
    const browsers = adoptOrphanAccounts()
      .then((ids) => { if (ids.length) log(`接管了 ${ids.length} 个遗留的账号浏览器：${ids.join(", ")}（空闲后自动回收）`); })
      .catch((err) => log(`接管遗留账号浏览器失败：${err.message}`));
    const sweep = () => stuckSweep ??= browsers
      .then(() => sweepStuckPublishesWithBrowser({ timeoutMs: publishTimeoutMs(), recordedPublishError: handlers.recordedPublishError, recoverRecordedPublish: handlers.recoverRecordedPublish }))
      .then(({ failed }) => {
        for (const publishId of failed) log(`[publish] 总时限到：${publishId} 已标为失败（${getPublishRow(publishId)?.error_code}）`);
      })
      .catch((err) => log(`[publish] 超时扫描失败：${err.message}`))
      .finally(() => { stuckSweep = null; });
    sweep();
    stuckTimer = setInterval(sweep, 30e3);
    stuckTimer.unref?.();

    // 发布机心跳：系统页「发布机」块靠它判断在线（meta.daemon_heartbeat，30 秒一次）。
    const beat = () => {
      try {
        recordHeartbeat();
      } catch (err) {
        log(`[daemon] 写心跳失败：${err.message}`);
      }
    };
    beat();
    heartbeatTimer = setInterval(() => {
      beat();
      void inbox?.beat();
      void stats?.pulse();
    }, 30e3);
    heartbeatTimer.unref?.();
  }

  // 后台自动更新（#217）：启动后不久查一次，之后每 update.interval_hours 小时一次，只在空闲时更新。
  // 离线模式不联网，除非明确指了 HIFABU_UPDATE_API（开发机上对着本地假服务器验证）。
  let stopAutoUpdate = () => {};
  if (autoUpdate && (!offline || hasLocalUpdateSource())) {
    stopAutoUpdate = startAutoUpdate({
      log,
      apply: autoUpdate.apply,
      busy: autoUpdate.busy,
      startDelayMs: Number(readEnv("HIFABU_UPDATE_START_DELAY_MS")) || 30e3,
    });
  }

  // 离线时只有本机测试中转可以拉取。
  let stopRelayPull = () => {};
  if (typeof handlers["relay.pull"] === "function") {
    stopRelayPull = startRelayPuller({
      log, pull: () => handlers["relay.pull"](),
      configured: handlers["relay.status"] && (() => {
        const status = handlers["relay.status"]();
        return status.configured && !status.offline;
      }),
      startDelayMs: Number(readEnv("HIFABU_RELAY_START_DELAY_MS")) || 5e3,
    });
  }

  // 通道：投递待发事件 + 订阅按钮回执。任何一步失败都只记日志，不拖垮内核。
  //
  // 授权可能在守护进程启动之后才完成（用户在网页里扫码），所以这里必须是「监督式」的：
  // 每 30 秒重试一次，条件满足就拉起监听，而不是启动时判断一次就放弃。
  const startedChannels = new Map();
  const channelState = new Map();
  let deliveryTimer = null;
  let channelTimer = null;

  const deliverAll = async () => {
    for (const channel of channels) {
      const binding = getBinding(channel.channel);
      if (!binding) continue;
      try {
        const res = await deliverPending({ channel, binding, handlers, log });
        if (res.sent) log(`[channel] ${channel.channel} 发出 ${res.sent} 张卡片`);
      } catch (err) {
        log(`[channel] ${channel.channel} 投递失败：${err.message}`);
      }
    }
  };

  const ensureChannels = () => {
    for (const channel of channels) {
      if (startedChannels.has(channel.channel)) continue;
      const missing = channel.ready?.();
      if (missing) {
        if (channelState.get(channel.channel) !== missing) log(`[channel] ${channel.channel} 不可用：${missing}`);
        channelState.set(channel.channel, missing);
        continue;
      }
      const binding = getBinding(channel.channel);
      if (!binding) {
        if (channelState.get(channel.channel) !== "unbound") log(`[channel] ${channel.channel} 还没有配对：vk channel bind ${channel.channel}`);
        channelState.set(channel.channel, "unbound");
        continue;
      }
      channelState.set(channel.channel, "ready");
      try {
        const stop = channel.start({
          log,
          // 新作品确认流程与旧按钮的分流都在 notify.mjs 的 handleCardEvent 里。
          onAction: (evt) => handleCardEvent({ evt, channel, binding: getBinding(channel.channel), handlers, log }),
        });
        startedChannels.set(channel.channel, stop);
        log(`[channel] ${channel.channel} 事件监听已启动`);
      } catch (err) {
        log(`[channel] ${channel.channel} 启动失败：${err.message}`);
      }
    }
  };

  if (runQueue && channels.length) {
    ensureChannels();
    channelTimer = setInterval(ensureChannels, 30e3);
    channelTimer.unref?.();
    deliveryTimer = setInterval(deliverAll, 5000);
    deliveryTimer.unref?.();
    deliverAll();
  }

  const daemon = {
    runner,
    port: boundPort,
    socketPath: socketAddress,
    async close() {
      const inboxClosed = inbox?.close();
      stopSweeper();
      stopAutoUpdate();
      stopRelayPull();
      stats?.stop();
      if (stuckTimer) clearInterval(stuckTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (deliveryTimer) clearInterval(deliveryTimer);
      if (channelTimer) clearInterval(channelTimer);
      if (deliveryTimer) clearInterval(deliveryTimer);
      for (const stop of startedChannels.values()) {
        try {
          stop();
        } catch {
          /* 已经停了 */
        }
      }
      runner.stop();
      await stuckSweep;
      try {
        removeDaemonFile(infoFile);
      } finally {
        await Promise.all([closeListeners(), inboxClosed]);
      }
    },
  };
  try {
    // Publish one marker only after both listeners and background setup are ready.
    await atomicWrite(infoFile, JSON.stringify({ pid: process.pid, port: boundPort, socket: socketPath, started_at: Date.now(), ...(offline ? { offline: true } : {}) }));
  } catch (err) {
    await daemon.close();
    throw err;
  }
  return daemon;
}
