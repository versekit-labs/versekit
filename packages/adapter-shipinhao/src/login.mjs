// 视频号助手的登录：只读探测、网页扫码、可见窗口状态。
//
// ported from trustbridge@1f9c92f videos/factory/keepalive.mjs（落到登录页 = 过期）。
// 只在被问到的时候查一次，体检时间与登录记录由 core 管理。

import { AdapterError } from "../../core/src/errors.mjs";
import { openAccount, closeAccount, hasLiveBrowser } from "../../driver-browser/src/index.mjs";

export const HOME = "https://channels.weixin.qq.com/platform";
export const LOGIN_PAGE = "https://channels.weixin.qq.com/login.html";
export const EXPIRED_DETAIL = "视频号登录过期了，请重新扫码";
export const QR_SESSION_MS = 10 * 60e3;

const QR_FRAME = 'iframe[src*="/connect/qrconnect"]';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const VISIBLE = `(element) => element?.checkVisibility({
  opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true,
})`;
const VISIBLE_TEXT = `(root) => {
  if (!root) return '';
  const visible = ${VISIBLE};
  return [root, ...root.querySelectorAll('*')]
    .filter(element => !element.matches('script, style, noscript, template') && visible(element))
    .flatMap(element => [...element.childNodes].filter(node => node.nodeType === 3).map(node => node.textContent))
    .join(' ');
}`;

/** 页面在哪：login（二维码页）/ home（已登录首页）/ ''（还没渲染）。 */
export const LOGIN_PROBE = `(() => {
  if (location.pathname.includes('login')) return 'login';
  const text = ${VISIBLE_TEXT};
  const body = document.querySelector('wujie-app')?.shadowRoot?.querySelector('body');
  return /视频号\\s*ID/.test(text(document.body) + ' ' + text(body)) ? 'home' : '';
})()`;

/** 打开只读页面判断登录态。导航失败保留网络错误，无法识别页面时抛 flaky_ui。 */
export async function probeLogin(tab) {
  await tab.goto(HOME, { waitUntil: "domcontentloaded" });
  let where;
  try {
    where = await tab.waitFor(LOGIN_PROBE, [], { timeout: 60e3, every: 500, what: "视频号助手首页" });
  } catch (err) {
    throw new AdapterError("flaky_ui", `视频号登录态无法确认：${err.message}`);
  }
  return where === "home" ? "ok" : "expired";
}

const VISIBLE_QR_STATE = `() => {
  const text = (${VISIBLE_TEXT})(document.body);
  if (/二维码.{0,8}(失效|过期)|已过期|点击刷新|刷新二维码/.test(text)) return 'expired';
  if (/已扫码|扫码成功|请在手机上确认|在手机上点击确认/.test(text)) return 'scanned';
  return 'waiting';
}`;

const FRAME_QR = String.raw`(() => {
  const state = (${VISIBLE_QR_STATE})();
  if (state !== 'waiting') return { state };
  const visible = ${VISIBLE};
  const image = [...document.querySelectorAll('img')].find(img => {
    if (!img.complete || !img.naturalWidth || img.naturalWidth !== img.naturalHeight || !visible(img)) return false;
    const url = URL.parse(img.currentSrc);
    // 加载占位图也会用 web_qrcode_img 类名，只有正式出码的 URL 才能取图。
    return url && (url.protocol === 'https:' || url.protocol === 'http:') &&
      /^\/connect\/qrcode\/[^/]+$/.test(url.pathname);
  });
  if (!image) return { state };
  const src = image.currentSrc;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    canvas.getContext('2d').drawImage(image, 0, 0);
    return { state, src, qr: canvas.toDataURL('image/png') };
  } catch {
    // 图源跨域时画布不可读，从页面只截这张图片的范围。
    const { x, y, width, height } = image.getBoundingClientRect();
    return { state, src, rect: { x, y, width, height } };
  }
})()`;

const FRAME_POSITION = `(() => {
  const frame = document.querySelector(${JSON.stringify(QR_FRAME)});
  if (!(${VISIBLE})(frame)) return null;
  const { x, y } = frame.getBoundingClientRect();
  return {
    x: x + scrollX + frame.clientLeft, y: y + scrollY + frame.clientTop,
    width: frame.clientWidth, height: frame.clientHeight,
  };
})()`;

async function inspectQrPage(tab, deadline) {
  const page = await tab.eval(LOGIN_PROBE);
  if (page === "home") return { state: "ok" };
  if (page !== "login") return { state: "unknown" };
  const parentState = await tab.eval(`(${VISIBLE_QR_STATE})()`);
  const bounds = await tab.eval(FRAME_POSITION);
  const frame = bounds && await tab.evalFrame(QR_FRAME, FRAME_QR, { timeout: Math.max(1, deadline - Date.now()) });
  if (frame?.state === "expired" || frame?.state === "scanned") return frame;
  if (parentState !== "waiting") return { state: parentState };
  if (frame?.qr) return frame;
  if (frame?.rect && Date.now() < deadline) {
    const { x, y, width, height } = frame.rect;
    if (x >= 0 && y >= 0 && width > 0 && height > 0 &&
        x + width <= bounds.width && y + height <= bounds.height && Date.now() < deadline) {
      const clip = { x: bounds.x + x, y: bounds.y + y, width, height };
      const png = await tab.screenshot({ clip, timeout: Math.max(1, deadline - Date.now()) });
      const after = await tab.evalFrame(QR_FRAME, FRAME_QR, { timeout: Math.max(1, deadline - Date.now()) });
      if (after?.src === frame.src && JSON.stringify(after.rect) === JSON.stringify(frame.rect)) {
        return { state: "waiting", qr: `data:image/png;base64,${png.toString("base64")}` };
      }
    }
  }
  return { state: "waiting" };
}

async function readQrPage(tab, deadline) {
  let timer;
  try {
    return await Promise.race([
      inspectQrPage(tab, deadline),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("读取二维码超时")), Math.max(0, deadline - Date.now()));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// accountId → 本次二维码登录拥有的标签页；切换登录方式前先收掉它。
const sessions = new Map();

function endSession(accountId, session) {
  session.closing ??= session.opening.then(async ({ tab, ownsBrowser }) => {
    // 自己起的无头实例整个关掉，Browser.close 才会把 cookie 刷到磁盘。
    if (ownsBrowser) await closeAccount(accountId);
    else await tab.close();
  }).catch(() => {}).finally(() => {
    if (sessions.get(accountId) === session) sessions.delete(accountId);
  });
  return session.closing;
}

export async function cancelQrLogin({ accountId }) {
  const session = sessions.get(accountId);
  if (session) await endSession(accountId, session);
}

const defaultTabFor = async (accountId) => ({
  ownsBrowser: !hasLiveBrowser(accountId),
  tab: await openAccount({ accountId, headless: true, network: "direct", platformLabel: "视频号" }),
});

export async function startQrLogin({ accountId, tabFor = defaultTabFor, qrTimeoutMs = 30e3, onFailure }) {
  if (typeof accountId !== "string" || !accountId.trim()) throw new AdapterError("unknown", "取二维码需要 accountId");
  const previous = sessions.get(accountId);
  const opening = (async () => {
    if (previous) await endSession(accountId, previous);
    return tabFor(accountId);
  })();
  const session = { opening, startedAt: Date.now(), qr: null };
  sessions.set(accountId, session);
  const active = () => sessions.get(accountId) === session && !session.closing;
  const failure = async (reason, note) => {
    await endSession(accountId, session);
    onFailure?.({ error_code: reason, note });
    return { mode: "qr", state: "failed", reason, note };
  };
  try {
    ({ tab: session.tab } = await opening);
    if (active()) await session.tab.clearSiteCookies("weixin.qq.com");
    if (active()) await session.tab.goto(LOGIN_PAGE, { waitUntil: "domcontentloaded" });
  } catch (err) {
    await endSession(accountId, session);
    if (err instanceof AdapterError) throw err;
    throw new AdapterError("flaky_ui", `打不开视频号助手登录页：${err.message}`);
  }
  const deadline = Date.now() + qrTimeoutMs;
  let lastError;
  while (active() && Date.now() < deadline) {
    const result = await readQrPage(session.tab, deadline).catch((err) => { lastError = err; });
    if (!active()) break;
    if (result?.state === "ok") {
      return failure("session_not_cleared", "登录页仍在使用上次的登录状态，没有给出新二维码。请重新打开登录窗口扫码。");
    }
    if (result?.qr && Date.now() < deadline) {
      session.qr = result.qr;
      session.startedAt = Date.now();
      return { mode: "qr", state: "waiting", qr: session.qr, startedAt: session.startedAt, next: "用开通视频号的微信扫一扫这张图，并在手机上确认登录" };
    }
    await sleep(Math.min(300, Math.max(0, deadline - Date.now())));
  }
  if (!active()) return { mode: "qr", state: "idle", note: "这次扫码会话已结束。" };
  return failure("qr_timeout", `二维码没加载出来。请重试，或在发布机上打开登录窗口。${lastError ? `（${lastError.message}）` : ""}`);
}

/** 二维码和可见窗口共用首页探测。窗口只读用户正在操作的标签页。 */
export async function qrLoginStatus({ accountId, windowTab, onFailure }) {
  if (windowTab) {
    if (windowTab.closed) {
      const note = "登录窗口已关闭，请在发布机上重新打开登录窗口。";
      onFailure?.({ error_code: "window_closed", note });
      return { mode: "window", state: "failed", reason: "window_closed", note };
    }
    const where = await windowTab.eval(LOGIN_PROBE);
    return where === "home"
      ? { mode: "window", state: "ok", finish: "window", next: "视频号登录成功" }
      : { mode: "window", state: "pending", note: "用微信扫描登录窗口中的二维码" };
  }
  const session = sessions.get(accountId);
  const idle = { mode: "qr", state: "idle", note: "这次扫码会话已结束。点「重新登录」重新开始。" };
  const expired = { mode: "qr", state: "expired", qr: null, note: "二维码过期了，换一个" };
  if (!session || session.closing) return idle;
  if (!session.qr) return { mode: "qr", state: "pending", note: "正在取二维码…" };
  if (Date.now() - session.startedAt > QR_SESSION_MS) {
    await endSession(accountId, session);
    return { mode: "qr", state: "expired", qr: null, note: "10 分钟内没有完成扫码，二维码已作废。" };
  }
  let result;
  try {
    result = await readQrPage(session.tab, Date.now() + 5e3);
  } catch (err) {
    if (sessions.get(accountId) !== session) return idle;
    // Frame 换码或主页面跳转时，执行上下文会暂时消失；交给下一次轮询重读。
    if (!session.tab.closed) return session.expired ? expired : { mode: "qr", state: "waiting", qr: session.qr, note: "正在确认二维码状态…" };
    await endSession(accountId, session);
    const note = `扫码页面已断开（${err.message}）。点「重新登录」重新开始。`;
    onFailure?.({ error_code: "session_lost", note });
    return { mode: "qr", state: "failed", reason: "session_lost", note };
  }
  if (sessions.get(accountId) !== session) return idle;
  if (result.state === "ok") {
    await endSession(accountId, session);
    return { mode: "qr", state: "ok", persisted: true, next: `登录成功，登录态已保存；运行 vk account check ${accountId} 确认并记下这次登录（系统页会自己做）` };
  }
  if (result.state === "expired") {
    // 留住页面，平台自行加载新码时，下一轮状态能读到。
    session.expired = true;
    return expired;
  }
  if (result.state === "scanned") return { mode: "qr", state: "scanned", note: "已扫码，请在手机上确认登录" };
  const refreshed = result.qr && result.qr !== session.qr;
  if (refreshed) {
    session.qr = result.qr;
    session.expired = false;
  }
  if (session.expired) return expired;
  return { mode: "qr", state: "waiting", qr: session.qr, ...(refreshed ? { refreshed: true } : {}), note: "等待用微信扫码…" };
}
