// B站登录：页面扫码，不再让人开终端跑 `biliup login`。
//
// 为什么不驱动 `biliup login`（实测 2026-11-12，biliup-cli 0.2.4）：
//   在无 TTY 的进程里执行 `biliup -u x.json login` 直接报 `Error: IO error: not a terminal`，
//   它的二维码是画在终端里的，守护进程既没有 TTY，也没法把二维码送进网页。所以这里走第二条路：
//   在账号自己的 Chrome profile 里打开 B站登录页，让人用 B站 App 扫码；页面把登录后的 cookie
//   读出来，写成 biliup 能直接使用的 cookies 文件。发布/探测仍然只用 `biliup -u <cookies> …`。
//
// 凭证只落本机：文件写到 ~/.config/versekit/credentials/，目录 0700、文件 0600，不上传。

import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve, sep } from "node:path";
import { createTransport, isRoute, NetworkTransportError, paths } from "../../core/src/index.mjs";
import { AdapterError } from "../../core/src/errors.mjs";
import { chromeUserAgent, closeLoginWindow, hasLiveBrowser, openAccount } from "../../driver-browser/src/index.mjs";
import { createQrLogin } from "../../driver-browser/src/qr-login.mjs";

export const LOGIN_URL = "https://passport.bilibili.com/login";

// B站 TV 端登录（biliup 自己用的也是这条）：网页 cookie 可以替它确认一次 TV 二维码，
// 换来带 access_token / refresh_token 的完整 LoginInfo。没有 token_info 时 `biliup renew`
// 会返回 -400，登录态就被误判成失效；这一步是让发布/探测链路原样可用的关键。
const APP_KEY = "4409e2ce8ffd12b8";
const APP_SEC = "59b43e04ad6965f34319062b478f83dd";
const AUTH_CODE_URL = "https://passport.bilibili.com/x/passport-tv-login/qrcode/auth_code";
const CONFIRM_URL = "https://passport.bilibili.com/x/passport-tv-login/h5/qrcode/confirm";
const POLL_URL = "https://passport.bilibili.com/x/passport-tv-login/qrcode/poll";

/**
 * biliup 登录文件里真正会被用到的 cookie。SESSDATA 是身份、bili_jct 是 CSRF，
 * 缺任何一个都无法换取 biliup 令牌；其余有就带上。
 */
const CREDENTIAL_COOKIES = ["SESSDATA", "bili_jct", "DedeUserID", "DedeUserID__ckMd5", "sid", "default_sites", "sec_ck"];
const REQUIRED_COOKIES = ["SESSDATA", "bili_jct"];

/** 每个账号一个文件：同一台机器可以挂多个 B站账号，固定 bili-cookies.json 会互相覆盖。 */
export function credentialPathFor(accountId, existing = null) {
  if (existing) return existing;
  return join(paths().credentials, `bili-${accountId}.json`);
}

/**
 * 退出登录 / 换号：删掉这个账号自己的 biliup 登录文件。
 * 只删凭证目录里的文件（账号行可能指着用户自己放的外部路径，那份不替用户删，
 * 由调用方清掉账号行的 credential_ref，发布就不会再用它）。返回已删除的文件列表。
 */
export function clearCredentials(accountId, credentialRef = null) {
  const root = resolve(paths().credentials);
  const removed = [];
  for (const file of new Set([credentialPathFor(accountId, credentialRef), credentialPathFor(accountId)])) {
    if (!resolve(file).startsWith(root + sep) || !existsSync(file)) continue;
    rmSync(file, { force: true });
    removed.push(file);
  }
  return removed;
}

/**
 * Chrome 的 cookie → biliup 登录文件里的 cookie。
 * 只留凭证相关的名字：buvid3/b_nut 这类随机会话 cookie 带进去没有意义，
 * 而且 `expires=-1` 的会话 cookie 会让 biliup 的 u64 反序列化失败。
 */
export function cookiesFrom(list) {
  const byName = new Map((list ?? []).map((c) => [c?.name, c]));
  for (const name of REQUIRED_COOKIES) {
    if (!String(byName.get(name)?.value ?? "").trim()) return null;
  }
  return CREDENTIAL_COOKIES.filter((name) => String(byName.get(name)?.value ?? "").trim()).map((name) => {
    const cookie = byName.get(name);
    const expires = Number(cookie.expires);
    return {
      name,
      value: String(cookie.value),
      expires: Number.isFinite(expires) && expires > 0 ? Math.floor(expires) : 0,
      http_only: name === "SESSDATA" || name === "sec_ck" ? 1 : 0,
      secure: cookie.secure ? 1 : 0,
      same_site: 0,
    };
  });
}

/** 将旧版 cookie 数组转换成 biliup-rs 的 LoginInfo 文件形状。 */
export function cookieFilePayload(cookies) {
  const mid = Number(cookies.find((c) => c.name === "DedeUserID")?.value);
  return {
    cookie_info: {
      cookies,
      domains: [".bilibili.com", ".biligame.com", ".bilibili.cn", ".huasheng.cn"],
    },
    sso: [],
    token_info: {
      access_token: "",
      expires_in: 0,
      mid: Number.isInteger(mid) ? mid : 0,
      refresh_token: "",
    },
    platform: "BiliTV",
  };
}

/** 0600 / 0700：与 core 对凭证目录的约定一致。 */
export function writeCookieFile(file, cookiesOrPayload) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try {
    chmodSync(dirname(file), 0o700);
  } catch {
    /* 非 POSIX 文件系统尽力而为 */
  }
  const payload = Array.isArray(cookiesOrPayload) ? cookieFilePayload(cookiesOrPayload) : cookiesOrPayload;
  writeFileSync(file, JSON.stringify(payload), { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    /* 同上 */
  }
  return file;
}

// ---------------------------------------------------------------- TV token 交换

function signed(params) {
  const query = Object.keys(params)
    .sort()
    .map((k) => `${k}=${encodeURIComponent(params[k])}`)
    .join("&");
  const sign = createHash("md5").update(query + APP_SEC).digest("hex");
  return { query, sign };
}

function requestError(err) {
  if (err instanceof NetworkTransportError) {
    return Object.assign(new AdapterError(err.code, err.message), { requestSent: err.requestSent });
  }
  if (["AbortError", "TimeoutError"].includes(err?.name)) return new AdapterError("network_unreachable", "B 站请求已中止或超时");
  return err;
}

export function bilibiliTransport(route) {
  if (route === undefined) return null;
  if (!isRoute(route)) throw new AdapterError("route_unknown");
  if (route.kind === "proxy") throw new AdapterError("route_conflict", "B 站请求需要固定直连线路");
  let transport;
  try {
    transport = createTransport({ route });
  } catch (err) {
    throw requestError(err);
  }
  return {
    async fetch(url, options) {
      try {
        return await transport.fetch(url, options);
      } catch (err) {
        throw requestError(err);
      }
    },
  };
}

function exchangeSignal(signal) {
  const timeout = AbortSignal.timeout(15e3);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function postForm(url, fields, { request, userAgent, cookie = null, signal }) {
  const res = await request(url, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "User-Agent": userAgent,
      Referer: "https://www.bilibili.com/",
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: fields,
    signal: exchangeSignal(signal),
  });
  const json = await res.json().catch(() => ({}));
  if (json.code !== 0) throw new Error(`B站接口返回 ${json.code}：${json.message ?? "未知错误"}`);
  return json.data;
}

/**
 * 用网页登录拿到的 SESSDATA / bili_jct 确认一次 TV 二维码，换回 biliup 需要的
 * access_token / refresh_token。biliup-rs 的 login_by_web_cookies 也是这两步。
 */
async function exchangeForBiliup(cookies, route, signal) {
  signal?.throwIfAborted();
  const request = bilibiliTransport(route)?.fetch ?? ((url, options) => fetch(url, options));
  const userAgent = chromeUserAgent();
  const byName = new Map(cookies.map((c) => [c.name, c.value]));
  const sessdata = byName.get("SESSDATA");
  const csrf = byName.get("bili_jct");

  const ts = String(Math.floor(Date.now() / 1000));
  const authForm = signed({ appkey: APP_KEY, local_id: "0", ts });
  const auth = await postForm(AUTH_CODE_URL, `${authForm.query}&sign=${authForm.sign}`, { request, userAgent, signal });
  const authCode = auth?.auth_code;
  if (!authCode) throw new Error("B站没有返回 TV 登录 auth_code");

  signal?.throwIfAborted();
  await postForm(
    CONFIRM_URL,
    new URLSearchParams({ auth_code: authCode, csrf, scanning_type: "3" }).toString(),
    { request, userAgent, cookie: `SESSDATA=${sessdata}; bili_jct=${csrf}`, signal },
  );

  // confirm 之后通常 1–2 秒就能拿到 token；最多等 10 秒，超时给出可读原因。
  for (let i = 0; i < 10; i++) {
    if (i) await new Promise((r) => setTimeout(r, 1000));
    signal?.throwIfAborted();
    const pollTs = String(Math.floor(Date.now() / 1000));
    const pollForm = signed({ appkey: APP_KEY, local_id: "0", auth_code: authCode, ts: pollTs });
    const res = await request(POLL_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "User-Agent": userAgent, Referer: "https://www.bilibili.com/" },
      body: `${pollForm.query}&sign=${pollForm.sign}`,
      signal: exchangeSignal(signal),
    });
    const json = await res.json().catch(() => ({}));
    // 86039 = 二维码尚未确认，继续等；86038 = 已失效。
    if (json.code === 86039) continue;
    if (json.code !== 0) throw new Error(`B站 TV 登录轮询失败：${json.code} ${json.message ?? ""}`.trim());
    const data = json.data ?? {};
    const token = data.token_info ?? data;
    if (!data.cookie_info || typeof token.access_token !== "string" || !token.access_token.trim() ||
        typeof token.refresh_token !== "string" || !token.refresh_token.trim()) {
      throw new Error("B站返回的 TV 登录信息不完整");
    }
    return {
      cookie_info: data.cookie_info,
      sso: data.sso ?? [],
      token_info: {
        access_token: token.access_token,
        expires_in: token.expires_in ?? 0,
        mid: token.mid ?? 0,
        refresh_token: token.refresh_token,
      },
      platform: "BiliTV",
    };
  }
  throw new Error("B站还没确认这次登录（TV 二维码等待超时）");
}

export const QR_LOGIN = { scanWith: "用B 站 App 扫" };

async function inspectQr(tab) {
  const cookies = cookiesFrom(await tab.cookies("https://www.bilibili.com").catch(() => []));
  if (cookies) return { state: "ok" };
  return tab.eval(() => {
    const text = document.body?.innerText ?? "";
    if (/安全验证|身份验证|短信验证|拖动.{0,8}(滑块|验证)/.test(text)) return { state: "verification" };
    if (/二维码.{0,8}(过期|失效)|点击刷新二维码/.test(text)) return { state: "expired" };
    if (/已扫码|扫码成功|扫描成功|在手机上.{0,5}确认/.test(text)) return { state: "scanned" };
    const image = [...document.querySelectorAll('img[alt="Scan me!"]')].find((el) =>
      el.complete && el.naturalWidth >= 100 && el.naturalWidth === el.naturalHeight &&
      el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
      !el.closest('[aria-busy="true"]') && el.currentSrc.startsWith("data:image/png;base64,"));
    return image ? { state: "waiting", qr: image.currentSrc } : { state: "unknown" };
  });
}

export function createBilibiliQrLogin({ exchange = exchangeForBiliup, write = writeCookieFile } = {}) {
  return createQrLogin({
    label: "B 站", ...QR_LOGIN, url: LOGIN_URL, site: "bilibili.com", inspect: inspectQr,
    async save(tab, { accountId, credentialRef, active, route }) {
      const cookies = cookiesFrom(await tab.cookies("https://www.bilibili.com"));
      let payload;
      try {
        if (!cookies) throw new Error("B 站的登录状态已丢失");
        payload = route === undefined ? await exchange(cookies) : await exchange(cookies, route);
      } catch (err) {
        if (route !== undefined && err instanceof AdapterError) {
          return { state: "failed", reason: err.code, note: err.message, details: { error_code: err.code } };
        }
        return {
          state: "failed", reason: "bilibili_token_exchange_failed",
          note: err?.code === "chrome_version_unavailable" ? err.message : "B 站没给续期凭据，请重新扫码",
          details: { error_code: "bilibili_token_exchange_failed" },
        };
      }
      if (!active()) return;
      const file = credentialPathFor(accountId, credentialRef);
      write(file, payload);
      return { credentialRef: file };
    },
  });
}

/** 登录窗口留在内存里；daemon 重启后靠账号 profile 的 marker 重新认领。 */
const sessions = new Map();
const activeWindow = (accountId, session) => sessions.get(accountId) === session && !session.signal?.aborted;

async function liveLoginTab(accountId, session) {
  if (session?.tab) {
    try {
      await session.tab.url();
      return session.tab;
    } catch {
      return null;
    }
  }
  if (!hasLiveBrowser(accountId)) return null;
  try {
    // 复用已有窗口里的登录页；找不到就只在这个实例里新开一个标签，不另起浏览器。
    return await openAccount({ accountId, headless: true, reuse: "passport.bilibili.com", network: "direct", platformLabel: "B 站" });
  } catch {
    return null;
  }
}

/**
 * 打开登录窗口。返回后页面每 2 秒问一次 loginStatus；二维码由 B站自己的页面渲染，
 * 不依赖终端，也不依赖我们把二维码画出来。
 */
export async function login({ accountId, headless = false, openTab = openAccount, verificationUrl, route, signal } = {}) {
  if (!accountId) throw new Error("login 需要 accountId");
  signal?.throwIfAborted();
  const previous = sessions.get(accountId);
  if (previous?.opening && previous.signal === signal && !signal?.aborted) return previous.opening;
  const session = { route, signal };
  sessions.set(accountId, session);
  session.opening = openLoginTab({ accountId, headless, openTab, session, previous, verificationUrl });
  try {
    return await session.opening;
  } catch (err) {
    session.completed = idleLogin();
    throw err;
  } finally {
    delete session.opening;
  }
}

async function openLoginTab({ accountId, headless, openTab, session, previous, verificationUrl }) {
  await previous?.tab?.close().catch(() => {});
  session.signal?.throwIfAborted();
  const tab = await openTab({
    accountId, headless, url: verificationUrl ?? LOGIN_URL, loginWindow: true,
    ...(!verificationUrl ? { clearCookiesFor: "bilibili.com" } : {}),
    network: "direct", platformLabel: "B 站",
  });
  session.tab = tab;
  if (!activeWindow(accountId, session)) {
    await tab.close().catch(() => {});
    session.signal?.throwIfAborted();
    return idleLogin();
  }
  // 页面加载失败也把窗口留着：人可以在窗口里刷新，登录结果仍然能读到。
  await tab.waitFor("document.readyState === 'complete'", [], { timeout: 20e3, every: 250, what: "B站登录页" }).catch(() => {});
  session.signal?.throwIfAborted();
  return {
    opened: true,
    url: LOGIN_URL,
    mode: "browser-qrcode",
    next: "登录窗口已打开：用 B站 App 扫码并确认，页面会自动识别，不用回终端",
  };
}

/**
 * 只读登录窗口的 cookie，不动页面。拿到 SESSDATA + bili_jct 后换一份完整的 biliup
 * LoginInfo（含 token_info）写进本机凭证文件。
 * 真正的「能不能用」仍由 check()（`biliup renew`）确认——这里不冒充登录成功。
 */
export async function loginStatus({ accountId, credentialRef = null, onFailure, route } = {}) {
  if (!accountId) throw new Error("loginStatus 需要 accountId");
  let session = sessions.get(accountId);
  if (!session) {
    session = {};
    sessions.set(accountId, session);
  }
  if (!activeWindow(accountId, session)) return idleLogin();
  if (session.opening) return pendingScan();
  if (session.completed) return session.completed;
  // 页面每 2 秒轮询一次，交换 token 要几秒；并发的第二次请求直接等第一次的结果。
  session.inflight ??= readAndExchange({
    accountId, credentialRef, session, onFailure, route: session.route === undefined ? route : session.route,
  }).finally(() => delete session.inflight);
  return session.inflight;
}

function idleLogin() {
  return { state: "idle", mode: "browser-qrcode", note: "登录窗口没有打开：点「重新打开登录窗口」再扫一次" };
}

function pendingScan() {
  return { state: "pending", mode: "browser-qrcode", note: "等待扫码：在登录窗口里用 B站 App 扫码并确认" };
}

async function readAndExchange({ accountId, credentialRef, session, onFailure, route }) {
  const tab = await liveLoginTab(accountId, session);
  if (!activeWindow(accountId, session)) return pendingScan();
  if (!tab) return idleLogin();
  session.tab = tab;

  const raw = await tab.cookies("https://www.bilibili.com").catch(() => []);
  const cookies = cookiesFrom(raw);
  if (!cookies || !activeWindow(accountId, session)) return pendingScan();

  const file = credentialPathFor(accountId, credentialRef);
  let payload;
  try {
    payload = await exchangeForBiliup(cookies, route, session.signal);
  } catch (err) {
    if (!activeWindow(accountId, session)) return pendingScan();
    const failure = {
      state: "failed",
      mode: "browser-qrcode",
      error_code: err instanceof AdapterError ? err.code : "bilibili_token_exchange_failed",
      note: err instanceof AdapterError || err?.code === "chrome_version_unavailable"
        ? err.message
        : "B 站没给续期凭据，请在登录窗口里重新扫码",
    };
    onFailure?.(failure);
    session.completed = failure;
    return failure;
  }
  if (!activeWindow(accountId, session)) return pendingScan();

  writeCookieFile(file, payload);
  const note = "已拿到完整 B站登录信息（含续期 token），写入本机凭证文件；正在用 biliup 确认";
  session.completed = { state: "ok", mode: "browser-qrcode", credentialRef: file, note };
  // cookie 已换成凭证文件，登录窗口没用了：几秒后收掉，别一直占屏幕和内存（#91）。
  closeLoginWindow(accountId, { expectedTab: tab }).catch(() => {});
  return session.completed;
}
