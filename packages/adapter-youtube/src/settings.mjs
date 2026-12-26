import { atomicWrite, atomicWriteSync, isWindowsFileBusy, readStateFile, readStateFileSync } from "../../core/src/atomic-file.mjs";
// 应用凭证可来自环境变量、本机配置或发版时生成的安装包文件。
// token 只落发布机本地凭证目录（经 core 的 paths()），
// 账号表只存 credential_ref（BLUEPRINT D6）。哪个 Google 号授权由用户在网页上点，适配器不写死。
//
// 配置来源（环境变量优先）：
//   YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET → config.json 的 youtube.client_id / youtube.client_secret → builtin-app.json
//   YOUTUBE_API_BASE（默认 https://www.googleapis.com）、GOOGLE_AUTH_BASE（默认 https://accounts.google.com）、
//   GOOGLE_TOKEN_BASE（默认 https://oauth2.googleapis.com）、YOUTUBE_ANALYTICS_BASE
//     —— 开发机测试时指向本地 mock，不连真实服务。

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import { paths } from "../../core/src/index.mjs";
import { clearRefreshState, markLogout, withCredentialSave } from "../../core/src/credential-lock.mjs";
import { readConfig, updateConfig, writeConfig } from "../../core/src/config.mjs";

export const PLATFORM = "youtube";
export const SCOPE_UPLOAD = "https://www.googleapis.com/auth/youtube.upload"; // 上传视频、设置缩略图
export const SCOPE_MANAGE = "https://www.googleapis.com/auth/youtube.force-ssl"; // 兼容旧授权的读取权限，另可设置字幕和播放列表
export const SCOPE_ANALYTICS = "https://www.googleapis.com/auth/yt-analytics.readonly"; // 观看时长；可选
// 自备凭证请求以下三项；内置凭证在 auth.mjs 请求上传与 youtube.readonly。
export const SCOPES = [SCOPE_UPLOAD, SCOPE_MANAGE, SCOPE_ANALYTICS];

const trimSlash = (s) => String(s).replace(/\/+$/, "");
const cfg = () => readConfig().youtube ?? {};

export const builtinUnverified = () => cfg().builtin_unverified !== false;

export const apiBase = () => trimSlash(process.env.YOUTUBE_API_BASE || cfg().api_base || "https://www.googleapis.com");
export const authBase = () => trimSlash(process.env.GOOGLE_AUTH_BASE || cfg().auth_base || "https://accounts.google.com");
export const tokenBase = () => trimSlash(process.env.GOOGLE_TOKEN_BASE || cfg().token_base || "https://oauth2.googleapis.com");
export const analyticsBase = () => trimSlash(process.env.YOUTUBE_ANALYTICS_BASE || cfg().analytics_base || "https://youtubeanalytics.googleapis.com");

/** 平台稿没指定类目时用的默认值（YouTube Studio 上传默认的 People & Blogs）；要改写进 config.json 的 youtube.default_category_id。 */
export const defaultCategoryId = () => String(cfg().default_category_id || "22");

const BUILTIN_APP = new URL("./builtin-app.json", import.meta.url);

function builtinClientCredentials() {
  let contents;
  try {
    contents = readStateFileSync(BUILTIN_APP);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error("无法读取 YouTube 内置应用凭证");
  }
  let credentials;
  try {
    credentials = JSON.parse(contents);
  } catch {
    // JSON.parse 的错误可能包含原文片段，其中可能有 secret。
    throw new Error("YouTube 内置应用凭证格式不正确");
  }
  const { clientId, clientSecret } = credentials ?? {};
  if ([clientId, clientSecret].some((value) => typeof value !== "string" || !value || /\s/.test(value))) {
    throw new Error("YouTube 内置应用凭证格式不正确");
  }
  return { clientId, clientSecret, source: "builtin" };
}

function resolveClientCredentials() {
  const c = cfg();
  const { YOUTUBE_CLIENT_ID: envId, YOUTUBE_CLIENT_SECRET: envSecret } = process.env;
  const clientId = envId || c.client_id || null;
  const clientSecret = envSecret || c.client_secret || null;
  const idSource = envId ? "env" : c.client_id ? "config" : null;
  const secretSource = envSecret ? "env" : c.client_secret ? "config" : null;
  const user = { clientId, clientSecret, source: secretSource ?? idSource };
  if (clientId && clientSecret) return user;
  // 内置 OAuth 客户端的 id 和 secret 必须成对使用。
  return builtinClientCredentials() ?? user;
}

export function clientCredentials() {
  const { clientId, clientSecret } = resolveClientCredentials();
  return { clientId, clientSecret };
}

/**
 * 应用凭证的来源与是否齐全。只返回「有没有、从哪来、client id 是什么」，**永远不返回 secret**：
 * 这个结果会原样进 HTTP 响应，页面据此决定显示「填应用凭证」还是「Connect」。
 * 字段名沿用 clientKey（系统页与 TikTok 共用同一套展示）。
 */
export function credentialStatus() {
  const { clientId, clientSecret, source } = resolveClientCredentials();
  return { configured: Boolean(clientId && clientSecret), clientKey: clientId, hasSecret: Boolean(clientSecret), source };
}

const hasEnvironmentCredentials = () => Boolean(process.env.YOUTUBE_CLIENT_ID && process.env.YOUTUBE_CLIENT_SECRET);

/** 供平台清单展示安装包内的选项，即使当前使用的是自己的项目。 */
export function builtinOptions() {
  const config = cfg();
  const builtinAvailable = existsSync(BUILTIN_APP);
  return { builtinAvailable, canUseBuiltin: builtinAvailable && Boolean(config.client_id || config.client_secret) && !hasEnvironmentCredentials() };
}

/** 只清这台发布机上自填的两项应用凭证。先确认安装包凭证可用、且不会被环境变量覆盖。 */
export function useBuiltinClientCredentials() {
  if (hasEnvironmentCredentials()) throw new Error("环境变量里的 YouTube 应用凭证优先。移除这两个环境变量并重启发布机服务后再改用 Hifabu 的授权。");
  if (!builtinClientCredentials()) throw new Error("当前安装包没有 Hifabu 的 YouTube 授权。更新到包含内置授权的版本后再试。");
  const config = readConfig();
  const { client_id, client_secret, ...youtube } = config.youtube ?? {};
  if (!client_id && !client_secret) return false;
  writeConfig({ ...config, youtube });
  return true;
}

/** 写进本机 config.json（文件 0600，writeConfig 保证）。环境变量仍然优先。返回 credentialStatus()，不含 secret。 */
export function saveClientCredentials({ clientKey, clientSecret } = {}) {
  const id = String(clientKey ?? "").trim();
  const secret = String(clientSecret ?? "").trim();
  if (!id || !secret) throw new Error("client id 和 client secret 都要填");
  if (/\s/.test(id) || /\s/.test(secret)) throw new Error("client id / client secret 里不能有空格或换行：检查是不是复制多了");
  updateConfig({ youtube: { client_id: id, client_secret: secret } });
  return credentialStatus();
}

export const MISSING_CLIENT_HINT = "没有 YouTube 应用凭证：到系统页的账号里点「填应用凭证」，填 Google OAuth 客户端的 client id 和 client secret";

export function requireClientCredentials({ includeSource = false } = {}) {
  const { clientId, clientSecret, source } = resolveClientCredentials();
  if (!clientId || !clientSecret) throw new Error(MISSING_CLIENT_HINT);
  return includeSource ? { clientId, clientSecret, source } : { clientId, clientSecret };
}

// ------------------------------------------------------------------ 凭证文件

/** credential_ref 是相对凭证目录的路径；拒绝绝对路径与 `..`，不让账号行指到目录外。 */
export function credentialPath(ref) {
  if (typeof ref !== "string" || !ref.trim()) throw new Error("账号没有凭证：先到系统页授权这个账号");
  const clean = normalize(ref);
  if (isAbsolute(clean) || clean.split(sep).includes("..")) throw new Error(`凭证引用不合法：${ref}`);
  return join(paths().credentials, clean);
}

export const credentialRefFor = (accountId) => `youtube/${String(accountId).replace(/[^A-Za-z0-9_-]/g, "_")}.json`;

function tokenReadError(err) {
  if (isWindowsFileBusy(err)) throw err;
  return null;
}

export function readJsonFile(ref) {
  const file = credentialPath(ref);
  try {
    return JSON.parse(readStateFileSync(file));
  } catch (err) {
    return tokenReadError(err);
  }
}

export async function readTokensAsync(ref) {
  const file = credentialPath(ref);
  try {
    return JSON.parse(await readStateFile(file));
  } catch (err) {
    return tokenReadError(err);
  }
}

export function writeJsonFile(ref, data) {
  const file = credentialPath(ref);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  atomicWriteSync(file, JSON.stringify(data, null, 2) + "\n", { chmodMode: 0o600 });
}

export async function writeTokensAsync(ref, data) {
  const file = credentialPath(ref);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  await atomicWrite(file, JSON.stringify(data, null, 2) + "\n", { chmodMode: 0o600 });
}

export const readTokens = readJsonFile;
export const writeTokens = writeJsonFile;

export function usesBuiltinToken(ref) {
  try {
    return readTokens(ref)?.client_source === "builtin";
  } catch (err) {
    if (isWindowsFileBusy(err)) throw err;
    // 旧记录可能引用了不合法的凭证路径，这个账号也要重新授权。
    return false;
  }
}

/** 退出登录 / 换号：删掉这个账号的授权令牌文件；引用不合法或文件本来就没有都算清干净。返回是否真删了文件。 */
export async function clearTokens(ref, { timeoutMs } = {}) {
  let file;
  try {
    file = credentialPath(ref);
  } catch {
    return false;
  }
  await markLogout(file);
  // 和续期写回用同一把保存锁；等不到就抛错，不绕过锁删。
  return withCredentialSave(file, () => {
    clearRefreshState(file);
    if (!existsSync(file)) return false;
    rmSync(file, { force: true });
    return true;
  }, { timeoutMs });
}
