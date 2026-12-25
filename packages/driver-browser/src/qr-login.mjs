import { setTimeout as sleep } from "node:timers/promises";
import { closeAccount, hasLiveBrowser, openAccount } from "./index.mjs";

export const QR_SESSION_MS = 10 * 60e3;
const png = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/;
const idle = { mode: "qr", state: "idle", note: "这次扫码会话已结束。点「重新登录」重新开始。" };
const expired = { mode: "qr", state: "expired", qr: null, note: "二维码过期了，换一个" };
const saving = { mode: "qr", state: "pending", note: "正在保存登录信息…" };

/**
 * 适配器只提供页面探测、平台提示和可选的凭据保存步骤。
 * start/status/cancel 共用同一个内存会话。调用方负责账号记录和事件。
 */
export function createQrLogin({ label, scanWith, url, site, inspect, setup, prepare, refresh, staleMs, save, hint, fallback }) {
  const sessions = new Map();
  const expiredVerifications = new Set();
  const defaultTabFor = async (accountId) => ({
    ownsBrowser: !hasLiveBrowser(accountId),
    tab: await openAccount({ accountId, headless: true, qrLogin: true, network: "direct", platformLabel: label }),
  });

  function close(session) {
    clearTimeout(session.timer);
    session.closing ??= session.opening.then(async ({ tab, ownsBrowser }) => {
      if (!(ownsBrowser || session.verification) || !(await closeAccount(session.id))) await tab.close();
    }).finally(() => {
      if (sessions.get(session.id) === session) sessions.delete(session.id);
    });
    return session.closing;
  }

  const active = (session) => sessions.get(session.id) === session && !session.closing;

  async function cancelQrLogin({ accountId }) {
    expiredVerifications.delete(accountId);
    const session = sessions.get(accountId);
    if (session) await close(session).catch(() => {});
  }

  async function expire(session) {
    if (session.verification) expiredVerifications.add(session.id);
    await close(session).catch(() => {});
    return expired;
  }

  function startDeadline(session) {
    session.startedAt = Date.now();
    session.timer = setTimeout(() => expire(session), QR_SESSION_MS);
    session.timer.unref?.();
  }

  function resultFailed(session, reason, note, details = {}) {
    if (!active(session)) return idle;
    session.onFailure?.({ error_code: reason, note });
    return { mode: "qr", state: "failed", reason, note, ...(fallback ? { fallback: fallback(session.id) } : {}), ...details };
  }

  async function fail(session, reason, note, details) {
    const result = resultFailed(session, reason, note, details);
    await close(session).catch(() => {});
    return result;
  }

  function verifyAgain(session) {
    session.verification = resultFailed(session, "verification_required",
      `${label}要再验证一次。请在发布机上打开登录窗口继续。`);
    session.qr = null;
    if (!session.timer) startDeadline(session);
    return session.verification;
  }

  /** 只把经过域名校验的地址交给发布机的窗口处理器。 */
  async function takeQrVerification({ accountId }) {
    const session = sessions.get(accountId);
    if (!session?.verification || !active(session)) return null;
    const current = URL.parse(await session.tab.url().catch(() => ""));
    if (!active(session)) return null;
    if (Date.now() - session.startedAt >= QR_SESSION_MS) {
      await expire(session);
      return null;
    }
    const onPlatform = current?.protocol === "https:" && !current.username && !current.password &&
      (current.hostname === site || current.hostname.endsWith(`.${site}`));
    await close(session);
    return { accountId, url: onPlatform ? current.href : url, loginWindow: true };
  }

  const read = (tab, deadline) => {
    let timer;
    return Promise.race([
      Promise.resolve().then(() => inspect(tab, deadline)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("读取二维码超时")), Math.max(0, deadline - Date.now()));
      }),
    ]).finally(() => clearTimeout(timer));
  };

  function rememberQr(session, qr) {
    session.qr = qr;
    session.qrAt = Date.now();
    session.expired = false;
  }

  async function loginQr({ accountId, tabFor = defaultTabFor, qrTimeoutMs = setup ? 10e3 : 30e3, onFailure }) {
    if (typeof accountId !== "string" || !accountId.trim()) throw new Error("取二维码需要 accountId");
    expiredVerifications.delete(accountId);
    const previous = sessions.get(accountId);
    const session = { id: accountId, onFailure };
    session.opening = (async () => {
      if (previous) await close(previous).catch(() => {});
      return tabFor(accountId);
    })();
    sessions.set(accountId, session);
    try {
      ({ tab: session.tab } = await session.opening);
      if (active(session)) await session.tab.clearSiteCookies(site);
      if (active(session)) await session.tab.goto(url, { waitUntil: "domcontentloaded" });
    } catch (error) {
      const reason = error.code === "login_window_open" ? error.code : "login_page_unavailable";
      return fail(session, reason, reason === "login_window_open" ? error.message : `打不开${label}登录页，请重试。`);
    }
    if (setup && active(session)) {
      try {
        await setup(session.tab);
      } catch {
        return fail(session, "qr_timeout", "二维码没加载出来。请重试，或在发布机上打开登录窗口。");
      }
    }
    const deadline = Date.now() + qrTimeoutMs;
    let prepared = false;
    while (active(session) && Date.now() < deadline) {
      const probe = await read(session.tab, deadline).catch(() => null);
      if (!active(session)) return idle;
      if (probe?.state === "ok") {
        return fail(session, "session_not_cleared", "登录页仍在使用上次的登录状态，请在发布机上打开登录窗口。");
      }
      if (probe?.state === "verification") return verifyAgain(session);
      if (probe?.state === "waiting" && png.test(probe.qr) && Date.now() < deadline) {
        rememberQr(session, probe.qr);
        startDeadline(session);
        return { mode: "qr", state: "waiting", qr: session.qr, startedAt: session.startedAt,
          next: `${scanWith}，并在手机上点确认`, ...(hint ? { hint } : {}) };
      }
      if (!prepared && prepare) prepared = await prepare(session.tab, probe).catch(() => false);
      await sleep(Math.min(250, Math.max(0, deadline - Date.now())));
    }
    if (!active(session)) return idle;
    return fail(session, "qr_timeout", "二维码没加载出来。请重试，或在发布机上打开登录窗口。");
  }

  async function poll(session, context) {
    if (!active(session)) return idle;
    if (Date.now() - session.startedAt >= QR_SESSION_MS) return expire(session);
    let probe;
    try {
      probe = await read(session.tab, Date.now() + 5e3);
    } catch {
      if (session.tab.closed) return fail(session, "session_lost", "扫码页面已断开，请重试。");
      // 主页面或 iframe 导航时，执行上下文可能暂时消失。
      probe = {};
    }
    if (!active(session)) return idle;
    if (probe.state === "verification") return verifyAgain(session);
    session.misses = probe.state === "missing" ? (session.misses ?? 0) + 1 : 0;
    if (session.misses >= 3) return fail(session, "page_changed", "二维码没加载出来。请重试，或在发布机上打开登录窗口。");
    if (probe.state === "ok" || session.savingAt) {
      if (save && !session.savingAt) {
        session.savingAt = Date.now();
        return saving;
      }
      let saved;
      try {
        saved = await save?.(session.tab, { ...context, savingAt: session.savingAt, active: () => active(session) });
      } catch {
        return fail(session, "login_save_failed", `${label}登录信息保存失败，请重试。`);
      }
      if (!active(session)) return idle;
      if (saved?.state === "pending") return saving;
      if (saved?.state === "failed") return fail(session, saved.reason, saved.note, saved.details);
      try {
        await close(session);
      } catch {
        const note = `${label}登录信息保存失败，请重试。`;
        session.onFailure?.({ error_code: "login_save_failed", note });
        return { mode: "qr", state: "failed", reason: "login_save_failed", note };
      }
      return { mode: "qr", state: "ok", persisted: true, next: "登录成功，登录信息已保存", ...saved };
    }
    if (probe.state === "scanned") session.scanned = true;
    if (probe.state === "expired" || (!session.scanned && staleMs && Date.now() - session.qrAt >= staleMs)) {
      if (!session.expired) {
        session.scanned = false;
        session.expired = true;
        const updated = await refresh?.(session.tab, session.qr).catch(() => null);
        if (!active(session)) return idle;
        if (png.test(updated) && updated !== session.qr) {
          rememberQr(session, updated);
          return { mode: "qr", state: "waiting", qr: session.qr, refreshed: true };
        }
      }
      return expired;
    }
    if (png.test(probe.qr) && probe.qr !== session.qr) {
      rememberQr(session, probe.qr);
      session.scanned = false;
      return { mode: "qr", state: "waiting", qr: session.qr, refreshed: true };
    }
    if (session.expired) return expired;
    if (session.scanned) return { mode: "qr", state: "scanned", note: "已扫码，请在手机上确认登录" };
    return { mode: "qr", state: "waiting", qr: session.qr, note: "等你扫码" };
  }

  async function qrLoginStatus(context) {
    const session = sessions.get(context.accountId);
    if (expiredVerifications.has(context.accountId)) {
      await session?.closing?.catch(() => {});
      return expired;
    }
    if (!session || !active(session)) return idle;
    if (session.verification) {
      if (Date.now() - session.startedAt >= QR_SESSION_MS) return expire(session);
      return session.verification;
    }
    if (!session.qr) return { mode: "qr", state: "pending", note: "正在取二维码…" };
    session.polling ??= poll(session, context).finally(() => delete session.polling);
    return session.polling;
  }

  return { loginQr, qrLoginStatus, cancelQrLogin, takeQrVerification };
}
