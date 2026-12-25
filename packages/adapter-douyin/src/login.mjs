import { createQrLogin } from "../../driver-browser/src/qr-login.mjs";
import { homeState, LIMITED_PATTERNS, RISK_PATTERNS, T } from "./page.mjs";

export const QR_LOGIN = { scanWith: "用抖音 App 扫" };

function qrPage() {
  const text = document.body?.innerText ?? "";
  // 普通登录弹窗里也有「验证码登录」选项，只有实际验证页才走窗口备用入口。
  if (/安全验证|身份验证|短信验证(?!码)|拖动.{0,8}(滑块|验证)|请输入.{0,8}(短信|手机)验证码|完成验证后.{0,8}登录/.test(text)) {
    return { state: "verification" };
  }
  if (/二维码.{0,8}(过期|失效)|点击刷新二维码/.test(text)) return { state: "expired" };
  if (/已扫码|扫码成功|扫描成功|在手机上.{0,5}确认/.test(text)) return { state: "scanned" };
  const image = [...document.querySelectorAll('img[aria-label="二维码"], img[alt="二维码"]')].find((el) =>
    el.complete && el.naturalWidth >= 100 && el.naturalWidth === el.naturalHeight &&
    el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    !el.closest('[aria-busy="true"]') && el.currentSrc.startsWith("data:image/png;base64,"));
  if (image) return { state: "waiting", qr: image.currentSrc };
  return { state: "unknown", dialog: /扫码登录|验证码登录/.test(text) };
}

async function inspect(tab) {
  const probe = await tab.eval(qrPage);
  if (probe.state !== "unknown" || probe.dialog) return probe;
  const state = await tab.eval(homeState, T.login, LIMITED_PATTERNS, RISK_PATTERNS);
  if (state === "ready") return { state: "ok" };
  if (state === "risk" || state === "limited") return { state: "verification" };
  return probe;
}

async function showQr(tab, probe) {
  if (probe?.dialog) return true;
  const point = await tab.eval(() => {
    const matches = [...document.querySelectorAll("div, button, [role=button]")].filter((el) =>
      el.innerText?.trim() === "登录" && el.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
    const button = matches.find((el) => !matches.some((child) => child !== el && el.contains(child)));
    if (!button) return null;
    const { x, y, width, height } = button.getBoundingClientRect();
    return [x + width / 2, y + height / 2];
  });
  if (!point) return false;
  await tab.click(point);
  return true;
}

async function save(tab, { savingAt }) {
  const cookies = await tab.cookies("https://creator.douyin.com/");
  if (cookies.some(({ name, expires }) => /^(sessionid(_ss)?|sid_guard)$/.test(name) && expires > 0)) return;
  if (Date.now() - savingAt < 60e3) return { state: "pending" };
  return { state: "failed", reason: "not_persisted", note: "抖音登录信息未能保存，请在发布机上打开登录窗口登录一次。" };
}

export const { loginQr, qrLoginStatus, cancelQrLogin, takeQrVerification } = createQrLogin({
  label: "抖音", ...QR_LOGIN, url: "https://creator.douyin.com/", site: "douyin.com",
  inspect, prepare: showQr, save,
});
