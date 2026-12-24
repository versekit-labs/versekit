// 视频号助手的登录：只读探测、网页扫码、可见窗口状态。
//
// ported from trustbridge@1f9c92f videos/factory/keepalive.mjs（落到登录页 = 过期）。
// 只在被问到的时候查一次，体检时间与登录记录由 core 管理。

import { AdapterError } from "../../core/src/errors.mjs";
import { createQrLogin } from "../../driver-browser/src/qr-login.mjs";
export { QR_SESSION_MS } from "../../driver-browser/src/qr-login.mjs";

export const HOME = "https://channels.weixin.qq.com/platform";
export const LOGIN_PAGE = "https://channels.weixin.qq.com/login.html";
export const EXPIRED_DETAIL = "视频号登录过期了，请重新扫码";

const QR_FRAME = 'iframe[src*="/connect/qrconnect"]';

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
  if (/安全验证|拖动滑块|短信验证|身份验证/.test(text)) return 'verification';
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
  if (frame?.state === "verification" || parentState === "verification") return { state: "verification" };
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

export const QR_LOGIN = { scanWith: "用微信扫" };
const qr = createQrLogin({
  label: "视频号", ...QR_LOGIN, url: LOGIN_PAGE, site: "weixin.qq.com", inspect: inspectQrPage,
});
export const startQrLogin = qr.loginQr;
export const cancelQrLogin = qr.cancelQrLogin;
export const takeQrVerification = qr.takeQrVerification;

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
  return qr.qrLoginStatus({ accountId });
}
