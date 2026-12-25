import { createQrLogin } from "../../driver-browser/src/qr-login.mjs";

/**
 * 「现在这个页面是登录成功后的样子吗」。
 *
 * 不看 cookie：小红书的创作平台会话可能只存在页面态里，而且我们读 cookie 时
 * 若拿到的是 about:blank 就会误判。直接看页面本身最可靠：
 *   · 已经离开 /login
 *   · 能看到控制台的标志性入口（发布笔记 / 笔记管理 / 数据看板）
 */
export async function pageLoggedIn(tab) {
  const here = await tab.url().catch(() => "");
  if (!here || /\/login/.test(here)) return false;
  if (!/creator\.xiaohongshu\.com/.test(here)) return false;

  // 1) 有会话 cookie 就是登录了：SPA 首页懒加载，DOM 文案可能一直不出现。
  const cookies = await tab.cookies("https://creator.xiaohongshu.com").catch(() => []);
  if (cookies.some((c) => ["web_session", "access-token", "customer-session"].includes(c.name) && c.value)) return true;

  // 2) 没有 cookie 时再看页面入口文案；两者都不成立才算没登录。
  return tab
    .eval(`/发布笔记|笔记管理|数据看板|发布图文|发布视频|创作服务/.test(document.body.innerText || '')`)
    .catch(() => false);
}

// ---------------------------------------------------------------- 扫码登录（#101）
//
// 2026-11-14 真机验证：创作服务平台登录卡片右上角有个小图标（64px 的 data:image 图片），
// 点它切到「APP扫一扫登录」；二维码本身也是 data:image/png 的 <img>（约 160px）。
// 类名是哈希（css-xxxx），改版就变，所以这里只认「文案 + 图片尺寸 + data: 源」三样东西。
// 页面状态文案：
//   · 已扫未确认：「请在手机上确认登录」
//   · 过期：「二维码已失效，请刷新」+「刷新」按钮（约 1–2 分钟）
//   · 成功：离开 /login，跳到 /new/home

/** 页面里一次性读出扫码相关的全部信号；字符串形式便于在假页面上测。 */
const QR_PROBE = `(() => {
  const text = (document.body && document.body.innerText) || '';
  const imgs = [...document.querySelectorAll('img')].filter((i) => (i.getAttribute('src') || '').startsWith('data:image'))
    .map((i) => ({ i, r: i.getBoundingClientRect() })).filter((x) => x.r.width > 0 && x.r.height > 0);
  const big = imgs.filter((x) => x.r.width >= 100).sort((a, b) => b.r.width - a.r.width)[0];
  return JSON.stringify({
    path: location.pathname,
    qrMode: /扫一扫登录|扫码登录|扫码即同意/.test(text),
    smsMode: /短信登录|发送验证码/.test(text),
    qr: big ? big.i.src : null,
    expired: /二维码已失效|二维码已过期|已失效|已过期/.test(text),
    scanned: /请在手机上确认|手机上确认登录|扫码成功/.test(text),
    risk: (text.match(/[^\\n]*(安全验证|滑块|拖动|风险|异常|频繁|稍后再试)[^\\n]*/) || [null])[0],
  });
})()`;

export async function qrProbe(tab) {
  return JSON.parse(await tab.eval(QR_PROBE));
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 切到扫码登录。已经是扫码模式就什么都不做；否则点卡片右上角那个小 data:image 图标
 * （尺寸 40–100px 里最靠右上的一个），再回读确认真的切过去了——只点不回读就会把
 * 「页面改版、点了没反应」报成成功。
 */
export async function switchToQr(tab, { timeout = 8000 } = {}) {
  let probe = await qrProbe(tab);
  if (probe.qrMode) return probe;
  const clicked = await tab.eval(`(() => {
    const icons = [...document.querySelectorAll('img')].filter((i) => (i.getAttribute('src') || '').startsWith('data:image'))
      .map((i) => ({ i, r: i.getBoundingClientRect() })).filter((x) => x.r.width >= 24 && x.r.width < 100 && x.r.height > 0);
    if (!icons.length) return false;
    icons.sort((a, b) => (b.r.right - b.r.top) - (a.r.right - a.r.top));
    icons[0].i.click();
    return true;
  })()`);
  if (!clicked) throw new Error("找不到切换到扫码登录的图标，页面可能改版了");
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    await pause(250);
    probe = await qrProbe(tab);
    if (probe.qrMode) return probe;
  }
  throw new Error("点了扫码图标但没切到「APP扫一扫登录」，页面可能改版了");
}

/** 等二维码图片出现（切换后是异步渲染的）。返回 data:image/png 源。 */
export async function readQr(tab, { timeout = 10000 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const probe = await qrProbe(tab);
    if (probe.qr && !probe.expired) return probe.qr;
    await pause(250);
  }
  throw new Error("扫码登录页没有出现二维码，页面可能改版了");
}

/**
 * 过期后点「刷新」换新码，并回读：新码必须和旧码不同且不再显示「已失效」，
 * 否则就是没换成功，不能把旧码当新码给人扫。
 */
export async function refreshQr(tab, previous = null, { timeout = 10000 } = {}) {
  const clicked = await tab.eval(`(() => {
    const leaves = [...document.querySelectorAll('*')].filter((e) => e.children.length === 0 && /^(刷新|点击刷新|刷新二维码)$/.test((e.innerText || '').trim()));
    const el = leaves.find((e) => e.getBoundingClientRect().width > 0) || leaves[0];
    if (!el) return false;
    (el.closest('button,[role=button]') || el).click();
    return true;
  })()`);
  if (!clicked) throw new Error("二维码已失效，但找不到「刷新」按钮，页面可能改版了");
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    await pause(300);
    const probe = await qrProbe(tab);
    if (probe.qr && !probe.expired && probe.qr !== previous) return probe.qr;
  }
  throw new Error("点了「刷新」但二维码没有换新");
}

/**
 * 一次轮询：把页面状态归成五种之一。成功只看「离开了 /login」这一条页面信号，
 * 真正的「已登录」由调用方再用 pageLoggedIn + 持久 cookie 确认。
 *   ok · waiting · scanned · expired · failed
 */
export function qrStateOf(probe) {
  if (probe.path && !/\/login/.test(probe.path)) return "ok";
  if (probe.risk) return "failed";
  if (probe.expired) return "expired";
  if (probe.scanned) return "scanned";
  if (probe.qrMode && probe.qr) return "waiting";
  return "failed";
}

/** 扫码提示（ACC-acct-iso-04）：扫码登录的是手机 App 当前的号，不是「这个账号」。 */
export const QR_ACCOUNT_HINT = "扫码会登录手机 App 当前的号；要接另一个号，先在 App 里切换账号，或改用短信登录";

/**
 * 读出创作者账号 id（登录后调用）。优先读创作平台自己写的 cookie `x-user-id-creator.xiaohongshu.com`，
 * 读不到再问个人信息接口；都没有返回 null（调用方当「没法核对」，不阻断登录）。
 * 只读 id，不碰任何会话 cookie 的值。
 */
export async function readCreatorId(tab) {
  try {
    const cookies = await tab.cookies("https://creator.xiaohongshu.com");
    const hit = cookies.find((c) => c.name === "x-user-id-creator.xiaohongshu.com" && c.value);
    if (hit) return String(hit.value);
  } catch {
    /* 读不到 cookie 就试接口 */
  }
  try {
    const raw = await tab.eval(`(async () => {
      const r = await fetch('/api/galaxy/creator/home/personal_info', { credentials: 'include' });
      const j = await r.json();
      const d = (j && j.data) || {};
      return JSON.stringify(d.user_id || d.userId || d.red_num || d.redNum || null);
    })()`);
    const id = JSON.parse(raw);
    return id ? String(id) : null;
  } catch {
    return null;
  }
}

const CREATOR = "https://creator.xiaohongshu.com";
const LOGIN = CREATOR + "/login";
const SESSION_COOKIES = ["web_session", "access-token", "customer-session"];
const PERSIST_MS = 60e3;
export const QR_LOGIN = { scanWith: "用小红书 App 扫", sms: true };

async function inspect(tab) {
  const probe = await qrProbe(tab);
  const state = qrStateOf(probe);
  if (state === "failed") return { state: probe.risk ? "verification" : "missing" };
  return { state, qr: probe.qr };
}

async function setup(tab) {
  await tab.waitFor(`!location.pathname.includes('/login') || /短信登录|扫一扫登录|发送验证码/.test(document.body.innerText || '')`, [], {
    timeout: 30e3, every: 200, what: "小红书创作平台登录页",
  });
  if (!(await pageLoggedIn(tab))) await switchToQr(tab);
}

async function replaceQr(tab, previous) {
  try {
    return await refreshQr(tab, previous);
  } catch {
    await tab.goto(LOGIN, { waitUntil: "domcontentloaded" });
    await tab.waitFor(`/短信登录|扫一扫登录|发送验证码/.test(document.body.innerText || '')`, [], {
      timeout: 20e3, every: 200, what: "小红书登录页",
    });
    await switchToQr(tab);
    return readQr(tab);
  }
}

async function save(tab, { bindIdentity, savingAt, active }) {
  if (await pageLoggedIn(tab)) {
    const cookies = await tab.cookies(CREATOR).catch(() => []);
    if (cookies.some((c) => SESSION_COOKIES.includes(c.name) && Boolean(c.value) && c.expires > 0)) {
      if (!active()) return;
      const identity = await bindIdentity?.(tab);
      if (identity && !identity.ok) {
        return { state: "failed", reason: "identity_conflict", note: identity.message, details: { conflict: true } };
      }
      return;
    }
  }
  return Date.now() - savingAt < PERSIST_MS ? { state: "pending" } : {
    state: "failed", reason: "not_persisted",
    note: "登录成功了，但小红书只给了临时会话（关掉浏览器就会丢）。请在发布机上打开登录窗口登录一次。",
  };
}

export const { loginQr, qrLoginStatus, cancelQrLogin, takeQrVerification } = createQrLogin({
  label: "小红书", ...QR_LOGIN, url: LOGIN, site: "xiaohongshu.com", setup, inspect,
  refresh: replaceQr, staleMs: 150e3, save, hint: QR_ACCOUNT_HINT,
  fallback: (id) => [
    { mode: "sms", label: "短信验证码登录", cli: `hifabu account login ${id} --phone <11 位手机号>` },
    { mode: "window", label: "打开登录窗口", cli: `hifabu account login ${id} --open` },
  ],
});
