import { AdapterError } from "../../core/src/errors.mjs";
import { listSinceReached } from "../../core/src/contract.mjs";
import { openAccount } from "./index.mjs";

const RESPONSE_TIMEOUT = 45e3;
export const RISK_TEXT = new RegExp([
  "安全验证|当前访问存在风险|请完成验证",
  "(?:访问|操作|请求)(?:太|过于)?频繁",
  "^滑块$|(?:拖动|滑动).{0,8}滑块|滑块(?:验证|校验)",
  "security verification|verify (?:that )?you are human|verify to continue|too many requests|\\bcaptcha\\b",
].join("|"), "i");
export const CODE_PROMPT = /^验证码$|(?:输入|填写|图形|人机)验证码|验证码(?:验证|校验)/;

export function listPageState(riskText, codePrompt, { publishing = false } = {}) {
  if (/\/(?:captcha|challenge|security[-_]verification|verify[-_]center)(?:\/|$)/i.test(location.pathname)) return "risk";
  const challenge = document.querySelector("#captcha-verify-container, #captcha_container, iframe[src*='captcha'], iframe[src*='verifycenter']");
  if (challenge?.getClientRects().length) return "risk";
  const editor = publishing && document.querySelector('input[placeholder*="标题"], [contenteditable="true"], textarea');
  const text = editor ? "" : document.body?.innerText?.trim() ?? "";
  const notices = [document.title, ...Array.from(document.querySelectorAll("[role=alert], [role=dialog], h1"))
    .filter((node) => node.getClientRects().length && (!publishing || !node.closest('[contenteditable], .tiptap')))
    .map((node) => node.innerText ?? "")];
  if (text.length < 500) notices.push(text);
  const matches = (source) => {
    const pattern = new RegExp(source, "i");
    return notices.some((notice) => pattern.test(notice.trim()));
  };
  if (matches(riskText)) return "risk";
  // An ordinary SMS code prompt on a login page indicates expired auth.
  if (/\/login(?:\/|$)/i.test(location.pathname)) return "auth";
  return matches(codePrompt) ? "risk" : null;
}

export function listTimestamp(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const numeric = Number(value);
  const time = Number.isFinite(numeric) ? numeric * (numeric < 1e12 ? 1000 : 1) : Date.parse(value);
  return Number.isSafeInteger(time) && time > 0 ? time : null;
}

/** Drive pagination through a platform's own page and report each captured page to core. */
export function createWebList({
  platform, label, url, responsePattern, parsePage, nextPage, loginDetail, maxPages = Infinity, riskStatuses = [412, 429],
  // 按平台补充：额外风控字样、带暂停时间的风控错误、登录页判断、失败现场。
  riskPattern = RISK_TEXT, riskError, signedOut, captureError,
}, { open = openAccount } = {}) {
  return async function list({ accountId, since, pageBudget = 1, deadline = Infinity, shouldYield, beforePage, beforeNavigate, onPage, signal, onTabPage, onTabEnd } = {}) {
    if (typeof accountId !== "string" || !accountId.trim()) throw new AdapterError("unknown", "list 需要 accountId");
    const budget = Math.min(pageBudget, maxPages);
    if (!Number.isSafeInteger(budget) || budget < 0) throw new AdapterError("unknown", "list 需要有效的 pageBudget");
    let tab;
    let closing;
    let pages = 0;
    let oldestSeenAt = null;
    const posts = new Map();
    const result = (stopReason, complete = false) => ({ posts: [...posts.values()], pages, complete, oldestSeenAt, stopReason });
    const expired = () => signal?.aborted || Date.now() >= deadline;
    const close = () => (closing ??= tab?.close().catch(() => {}));
    const timeout = () => Math.max(1, Math.min(RESPONSE_TIMEOUT, deadline - Date.now()));
    const risk = () => riskError?.() ??
      Object.assign(new AdapterError("platform_reject", `${label}要求安全验证或限制了访问，已停止采集`), { platformCode: `${platform}_risk_control` });
    const checkResponse = ({ body, status }) => {
      if (riskStatuses.includes(status)) throw risk();
      if (status === 401) throw new AdapterError("auth", loginDetail);
      const messages = [body?.message, body?.msg, body?.status_msg];
      if (messages.some((message) => typeof message === "string" && (riskPattern.test(message.trim()) || CODE_PROMPT.test(message.trim())))) throw risk();
    };
    const checkPage = async () => {
      // Navigation can destroy the previous document's execution context.
      // 登录页自己带「验证码」字样，先判登录。
      if (await signedOut?.(tab).catch(() => false)) throw new AdapterError("auth", loginDetail);
      const state = await tab.eval(listPageState, riskPattern.source, CODE_PROMPT.source).catch(() => null);
      if (state === "risk") throw risk();
      if (state === "auth") throw new AdapterError("auth", loginDetail);
    };
    const stop = async () => expired() ? "deadline" : await shouldYield?.() ? "yield" : null;
    const finish = async (reason, complete) => {
      if (pages && !expired()) {
        await onTabEnd?.(tab, { checkPage, checkResponse, timeout });
      }
      return result(reason, complete);
    };

    try {
      let reason = await stop();
      if (reason || budget === 0) return result(reason ?? "budget");
      tab = await open({ accountId, background: true });
      signal?.addEventListener("abort", close, { once: true });
      let advance = () => tab.goto(url, { waitUntil: "domcontentloaded", timeout: timeout(), tolerateTimeout: true });

      while (pages < budget) {
        if (expired()) return result("deadline");
        if (await beforePage?.() === false) return await finish(await stop() ?? "budget");
        if (expired()) return result("deadline");
        let page;
        let checked = 0;
        let held = false;
        // 观察响应要先接好，之后、发出请求之前让调用方最后确认一次。
        const request = async () => {
          if (beforeNavigate?.() === false) held = true;
          else await advance();
        };
        await tab.collectJson(responsePattern, request, {
          includeStatus: true,
          signal,
          timeout: timeout(),
          until: async (found) => {
            if (held) return true;
            for (const response of found.slice(checked)) {
              checkResponse(response);
              page ??= parsePage(response.body, response.url, pages + 1);
            }
            checked = found.length;
            if (!expired()) await checkPage();
            // 解析出的平台拒绝，等页面确认不是登录页或验证页后再抛。
            if (page?.error) throw page.error;
            return Boolean(page) || expired();
          },
        });
        if (held) return await finish("yield");
        if (expired()) return result("deadline");
        if (!page) throw new AdapterError("flaky_ui", `${label}第 ${pages + 1} 页没有等到作品列表响应`);

        const fresh = [];
        for (const post of page.posts) {
          if (posts.has(post.externalId)) continue;
          posts.set(post.externalId, post);
          fresh.push(post);
          if (!post.pinned && Number.isFinite(post.publishedAt)) oldestSeenAt = Math.min(oldestSeenAt ?? Infinity, post.publishedAt);
        }
        pages++;
        await onPage?.(fresh);
        await onTabPage?.(tab, fresh);
        if (listSinceReached(posts.values(), since)) return await finish("since", true);
        if (page.hasMore === false) return await finish(null, true);
        if (pages === budget) return await finish("budget");
        reason = await stop();
        if (reason) return result(reason);
        await checkPage();
        advance = await nextPage(tab);
        if (!advance) return await finish(null, true);
      }
    } catch (cause) {
      if (expired()) return result("deadline");
      const error = cause instanceof AdapterError ? cause
        : new AdapterError("flaky_ui", `${label}作品列表采集失败：${cause?.message ?? String(cause)}`, { cause });
      if (tab && !error.quiet) {
        // 取证失败不能盖掉原始错误。
        const evidence = await Promise.resolve(captureError?.(tab, accountId)).catch(() => null);
        if (evidence) error.evidence = { ...error.evidence, ...evidence };
      }
      throw error;
    } finally {
      signal?.removeEventListener("abort", close);
      await close();
    }
  };
}
