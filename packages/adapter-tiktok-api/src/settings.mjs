import { atomicWrite, atomicWriteSync, isWindowsFileBusy, readStateFile, readStateFileSync } from "../../core/src/atomic-file.mjs";
// 配置与本地凭证。client_key / client_secret 只从环境变量或本地配置读，**不进仓库**；
// token 只落发布机本地凭证目录，账号表只存 credential_ref（BLUEPRINT D6）。
//
// 配置来源（环境变量优先）：
//   TIKTOK_CLIENT_KEY / TIKTOK_CLIENT_SECRET   或  config.json 的 tiktok.client_key / tiktok.client_secret
//   TIKTOK_API_BASE（默认 https://open.tiktokapis.com）、TIKTOK_AUTH_BASE（默认 https://www.tiktok.com）
//     —— 开发机测试时指向本地 mock，不连真实服务。

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import { paths } from "../../core/src/index.mjs";
import { clearRefreshState, markLogout, withCredentialSave } from "../../core/src/credential-lock.mjs";
import { tiktokAppRevision } from "../../core/src/store.mjs";
import { readConfig, updateConfig } from "../../core/src/config.mjs";

export const SCOPES = ["user.info.basic", "video.publish", "video.upload"];
export const PLATFORM = "tiktok-api";

const trimSlash = (s) => String(s).replace(/\/+$/, "");

export const apiBase = () => trimSlash(process.env.TIKTOK_API_BASE || readConfig().tiktok?.api_base || "https://open.tiktokapis.com");
export const authBase = () => trimSlash(process.env.TIKTOK_AUTH_BASE || readConfig().tiktok?.auth_base || "https://www.tiktok.com");

function activeConfig(cfg = readConfig().tiktok ?? {}) {
  return cfg.pending_credentials && cfg.pending_credentials.revision === tiktokAppRevision()
    ? cfg.pending_credentials : cfg;
}

export function clientCredentials() {
  const cfg = activeConfig();
  return {
    clientKey: process.env.TIKTOK_CLIENT_KEY || cfg.client_key || null,
    clientSecret: process.env.TIKTOK_CLIENT_SECRET || cfg.client_secret || null,
  };
}

/**
 * 应用凭证的来源与是否齐全。只返回「有没有、从哪来、client key 是什么」，**永远不返回 secret**：
 * 这个结果会原样进 HTTP 响应，页面据此决定显示「填凭证」还是「Connect」。
 */
export function credentialStatus() {
  const cfg = activeConfig();
  const pick = (envName, field) => (process.env[envName] ? "env" : cfg[field] ? "config" : null);
  const keySource = pick("TIKTOK_CLIENT_KEY", "client_key");
  const secretSource = pick("TIKTOK_CLIENT_SECRET", "client_secret");
  const { clientKey } = clientCredentials();
  return { configured: Boolean(keySource && secretSource), clientKey: clientKey ?? null, hasSecret: Boolean(secretSource),
    source: keySource === "env" || secretSource === "env" ? "env" : secretSource ?? keySource };
}

/** Prepare the config write. Only the core may commit an application change. */
export function planClientCredentials({ clientKey, clientSecret }) {
  if (credentialStatus().source === "env") {
    throw Object.assign(new Error("TikTok 应用凭证由环境变量提供，请在发布机上更改环境变量。"), { code: "tiktok_credentials_from_env" });
  }
  const key = String(clientKey ?? "").trim();
  const secret = String(clientSecret ?? "").trim();
  if (!key || !secret) throw new Error("client key 和 client secret 都要填");
  if (/\s/.test(key) || /\s/.test(secret)) throw new Error("client key / client secret 里不能有空格或换行：检查是不是复制多了");
  const current = clientCredentials();
  const fields = { client_key: key, client_secret: secret };
  return {
    changed: key !== current.clientKey || secret !== current.clientSecret,
    stage(revision) {
      // Carry forward the current pair, including after a committed rotation interrupted before cleanup.
      updateConfig({ tiktok: {
        client_key: current.clientKey,
        client_secret: current.clientSecret,
        pending_credentials: { revision, ...fields },
      } });
    },
    finish() {
      updateConfig({ tiktok: { ...fields, pending_credentials: null } });
    },
  };
}

let activeOperations = 0;
export const credentialsBusy = () => activeOperations > 0;
export async function withClientCredentials(operation) {
  activeOperations++;
  try {
    return await operation();
  } finally {
    activeOperations--;
  }
}

export const MISSING_CLIENT_HINT =
  "没有 TikTok 应用凭证：到系统页的账号里填 TikTok 应用凭证";

export function requireClientCredentials() {
  const creds = clientCredentials();
  if (!creds.clientKey || !creds.clientSecret) throw new Error(MISSING_CLIENT_HINT);
  return creds;
}

// ------------------------------------------------------------------ 凭证文件

/** credential_ref 是相对凭证目录的路径；拒绝绝对路径与 `..`，不让账号行指到目录外。 */
export function credentialPath(ref) {
  if (typeof ref !== "string" || !ref.trim()) throw new Error("账号没有凭证：先到系统页授权这个账号");
  const clean = normalize(ref);
  if (isAbsolute(clean) || clean.split(sep).includes("..")) throw new Error(`凭证引用不合法：${ref}`);
  return join(paths().credentials, clean);
}

export const credentialRefFor = (accountId, revision = null) =>
  `tiktok-api/${String(accountId).replace(/[^A-Za-z0-9_-]/g, "_")}${revision ? `-${revision}` : ""}.json`;

function tokenReadError(err) {
  if (isWindowsFileBusy(err)) throw err;
  return null;
}

export function readTokens(ref) {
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

export function writeTokens(ref, data) {
  const file = credentialPath(ref);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  atomicWriteSync(file, JSON.stringify(data, null, 2) + "\n", { chmodMode: 0o600 });
}

export async function writeTokensAsync(ref, data) {
  const file = credentialPath(ref);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  await atomicWrite(file, JSON.stringify(data, null, 2) + "\n", { chmodMode: 0o600 });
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
