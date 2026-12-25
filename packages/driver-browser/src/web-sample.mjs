import { setTimeout as delay } from "node:timers/promises";
import { AdapterError } from "../../core/src/errors.mjs";
import { openAccount } from "./index.mjs";
import { CODE_PROMPT, RISK_TEXT } from "./web-list.mjs";

const JSON_MIME = /^(?:application|text)\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i;
const HTTP_METHOD = /^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/;
const LOGIN_PATH = /\/(?:login|signin)(?:[./?#]|$)/i;
const RISK_PATH = /\/(?:captcha|challenge|security[-_]verification|verify[-_]center)(?:[./?#]|$)/i;

function samplePageState({ hosts, riskText, codePrompt, riskPath, loginPath, loginHosts, loginRoutes, loginNotice, inlineLoginNotice }, scroll) {
  const result = (state) => ({ state, url: location.href });
  if (location.href === "about:blank") return result(null);
  const knownPage = (url) => url?.protocol === "https:" && !url.port &&
    (hosts.includes(url.hostname) || loginHosts.includes(url.hostname));
  if (!knownPage(location)) return result("unexpected");
  const route = location.pathname + location.hash;
  if (new RegExp(riskPath, "i").test(route)) return result("risk");
  if (loginHosts.includes(location.hostname) || new RegExp(loginPath, "i").test(route)) return result("auth");
  const roots = [document, document.querySelector("wujie-app")?.shadowRoot].filter(Boolean);
  const frames = roots.flatMap((root) => [...root.querySelectorAll("iframe[src]")]);
  if (frames.some((frame) => /captcha|verifycenter/i.test(frame.src) &&
      knownPage(URL.parse(frame.src)) && frame.getClientRects().length)) return result("risk");
  const notices = [document.title];
  let inlineLogin = false;
  for (const root of roots) {
    const challenge = root.querySelector("#captcha-verify-container, #captcha_container");
    if (challenge?.getClientRects().length) return result("risk");
    const body = root.querySelector("body")?.innerText?.trim();
    if (body && body.length < 500) notices.push(body);
    for (const node of root.querySelectorAll("[role=alert], [role=dialog], h1")) {
      if (node.getClientRects().length) notices.push(node.innerText ?? "");
    }
    if (inlineLoginNotice) {
      const pattern = new RegExp(inlineLoginNotice, "i");
      inlineLogin ||= [...root.querySelectorAll("p, span, label, h2, h3, div")].some((node) => {
        if (node.childElementCount > 2) return false;
        const text = node.textContent?.trim();
        return text?.length <= 80 && pattern.test(text) && node.getClientRects().length &&
          getComputedStyle(node).visibility === "visible";
      });
    }
  }
  const matches = (pattern) => notices.some((notice) => new RegExp(pattern, "i").test(notice.trim()));
  if (matches(riskText)) return result("risk");
  const hasLoginFrame = () => loginRoutes.length > 0 && frames.some((frame) => {
    const url = URL.parse(frame.src);
    if (!knownPage(url) || url.username || url.password ||
        !loginRoutes.some(({ host, path }) => url.hostname === host && new RegExp(path).test(url.pathname))) return false;
    const { width, height } = frame.getBoundingClientRect();
    return width > 0 && height > 0 && frame.checkVisibility({
      opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true,
    });
  });
  if (inlineLogin || (loginNotice && matches(loginNotice)) || hasLoginFrame()) return result("login_hint");
  if (matches(codePrompt)) return result("risk");
  if (document.readyState === "loading" || !document.body) return result(null);
  if (scroll) {
    let target = document.scrollingElement;
    if (!target) return result(null);
    // Some creator centers scroll a content panel while the document stays fixed.
    if (target.scrollHeight <= target.clientHeight) {
      const panels = roots.flatMap((doc) => [...doc.querySelectorAll("main, section, div, ul")]);
      target = panels.filter((panel) => panel.clientHeight >= innerHeight / 3 &&
        panel.scrollHeight > panel.clientHeight && /^(?:auto|scroll)$/.test(getComputedStyle(panel).overflowY))
        .sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0] ?? target;
    }
    target.scrollBy({ top: target.clientHeight, behavior: "instant" });
  }
  return result("ready");
}

const allowed = (url, hosts) => url?.protocol === "https:" && !url.port && !url.username && !url.password && hosts.includes(url.hostname);

/** Listen on the sample tab only. Keep request method and URL, never headers or request body. */
function observeJson(tab, hosts, { onRisk, noteLogin, isLoginRequest, isDataEndpoint, diagnostic }) {
  const requests = new Map();
  const ready = [];
  let lastActivity = Date.now();
  const tally = new Map();
  const count = (response, type) => {
    const url = URL.parse(response.url);
    const { status } = response;
    if (!url || !["http:", "https:"].includes(url.protocol)) return;
    const domain = url.hostname;
    const key = JSON.stringify([domain, type, status]);
    const row = tally.get(key);
    if (row) row.count++;
    else if (tally.size < 64) {
      const entry = { domain, type, status, count: 1 };
      tally.set(key, entry);
      diagnostic.responses.push(entry);
    }
  };
  const unlisten = tab.onEvent(({ method, params }) => {
    const { requestId } = params ?? {};
    switch (method) {
      case "Page.frameNavigated":
        if (!params.frame.parentId) diagnostic.url = params.frame.url;
        break;
      case "Network.requestWillBeSent": {
        requests.delete(requestId); // redirects reuse requestId
        const { url, method: verb } = params.request;
        if (params.redirectResponse) count(params.redirectResponse, params.type);
        const target = URL.parse(url);
        if (isLoginRequest(target)) {
          noteLogin("login_request");
          break;
        }
        if (allowed(target, hosts) && HTTP_METHOD.test(verb) && isDataEndpoint(target)) {
          requests.set(requestId, { url, method: verb });
        }
        break;
      }
      case "Network.responseReceived": {
        const { response, type } = params;
        count(response, type);
        const url = URL.parse(response.url);
        if (!allowed(url, hosts)) break;
        if ([412, 429].includes(response.status)) return onRisk(response.status);
        if (response.status === 401 && (type === "Document" || JSON_MIME.test(response.mimeType))) return noteLogin("login_http");
        const json = response.status >= 200 && response.status < 300 && JSON_MIME.test(response.mimeType);
        if (json) lastActivity = Date.now();
        const entry = requests.get(requestId);
        if (!json || !entry || !isDataEndpoint(url)) {
          requests.delete(requestId);
          break;
        }
        entry.url = response.url;
        entry.bytes = 0;
        break;
      }
      case "Network.dataReceived": {
        const entry = requests.get(requestId);
        if (entry?.bytes !== undefined) entry.bytes += params.dataLength;
        break;
      }
      case "Network.loadingFinished": {
        const entry = requests.get(requestId);
        if (entry?.bytes !== undefined) ready.push({ requestId, ...entry, finishedAt: Date.now() });
        requests.delete(requestId);
        break;
      }
      case "Network.loadingFailed":
        requests.delete(requestId);
        break;
    }
  });
  return {
    unlisten,
    ready,
    get lastActivity() { return lastActivity; },
    get pending() { return requests.size > 0; },
  };
}

/** Run the page's own requests in a disposable background tab. The core owns accounting and redaction. */
export function createBrowserSample({
  platform, label, loginDetail, loginHosts = [], loginNotice, inlineLoginNotice,
  loginRoutes = [], isLoginRequest, isDataEndpoint = () => true, isDataResponse = () => true, checkJson, riskError, findDetail,
}, {
  open = openAccount, pollMs = 200, settleMs = 2500,
} = {}) {
  return async function sample({ accountId, page, latestPost, hosts, limits, signal, onResponse, onDiagnostic } = {}) {
    const startPage = URL.parse(page);
    if (!hosts || !allowed(startPage, hosts)) throw new AdapterError("flaky_ui", `${label}取样页面地址不在白名单中`);
    const timeout = AbortSignal.timeout(limits.timeoutMs);
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
    if (stop.aborted) return;

    const diagnostic = { stage: "open_browser", responses: [] };
    onDiagnostic?.(diagnostic);
    let bodyFailure;
    let tab;
    let observer;
    let closing;
    let pageError;
    let loginHint;
    let bytes = 0;
    let responses = 0;
    const close = () => {
      if (tab) closing ??= tab.close();
    };
    const onRisk = (httpStatus) => {
      const error = riskError?.() ?? new AdapterError("platform_reject", `${label}要求安全验证或限制了访问，已停止取样`);
      error.platformCode = `${platform}_risk_control`;
      error.httpStatus = httpStatus;
      if (!pageError) diagnostic.reason = "risk_control";
      pageError ??= error;
      close();
    };
    const onAuth = (reason) => {
      if (!pageError) diagnostic.reason = reason;
      pageError ??= new AdapterError("auth", loginDetail);
      close();
    };
    // QR widgets can preload on a signed-in page. Give data responses one grace period.
    const noteLogin = (reason) => {
      if (loginHint || pageError) return;
      diagnostic.reason = reason;
      loginHint = { reason, until: Date.now() + settleMs };
    };
    const knownHosts = [...hosts, ...loginHosts];
    const matchesLoginRequest = (url) => allowed(url, knownHosts) &&
      (isLoginRequest?.(url) || loginRoutes.some(({ host, path }) =>
        url.hostname === host && new RegExp(path).test(url.pathname)));
    const pageStateOptions = {
      hosts, riskText: RISK_TEXT.source, codePrompt: CODE_PROMPT.source, riskPath: RISK_PATH.source,
      loginHosts, loginRoutes, loginPath: LOGIN_PATH.source, loginNotice, inlineLoginNotice,
    };
    const navigate = async (url) => {
      diagnostic.stage = "open_page";
      diagnostic.url = url;
      const result = await tab.send("Page.navigate", { url });
      if (pageError) throw pageError;
      if (result?.errorText) {
        diagnostic.reason = "navigation_failed";
        throw new AdapterError("flaky_ui", `${label}取样页面无法打开`);
      }
      diagnostic.stage = "wait_for_api";
    };
    const checkPage = async (scroll = false) => {
      let result;
      try {
        result = await tab.eval(samplePageState, pageStateOptions, scroll);
      } catch (error) {
        // A login or challenge redirect can replace the document during evaluation.
        if (/context was destroyed|Cannot find (?:default )?(?:execution )?context/i.test(error.message)) return null;
        throw error;
      }
      const { state, url } = result;
      if (url !== "about:blank") diagnostic.url = url;
      if (state === "risk") onRisk();
      if (state === "auth") noteLogin("login_page");
      if (state === "login_hint") {
        noteLogin("login_page");
        return "ready";
      }
      if (state === "unexpected") {
        diagnostic.reason = "unexpected_site";
        throw new AdapterError("flaky_ui", `${label}取样页面跳到了其他站点`);
      }
      return state;
    };

    try {
      tab = await open({ accountId, background: true, preserveWindow: true });
      if (stop.aborted) return;
      stop.addEventListener("abort", close, { once: true });
      observer = observeJson(tab, hosts, { onRisk, noteLogin, isLoginRequest: matchesLoginRequest, isDataEndpoint, diagnostic });
      await tab.send("Network.enable", { maxResourceBufferSize: limits.bytes, maxTotalBufferSize: limits.bytes * 2 });
      if (stop.aborted) return;
      await navigate(page);

      let scrolls = 0;
      let nextScroll = Date.now() + settleMs;
      let findingDetail = Boolean(latestPost && findDetail);
      while (!stop.aborted && !pageError) {
        const state = await checkPage();

        while ((state === "ready" || state === "auth") && observer.ready.length && !stop.aborted && !pageError) {
          const entry = observer.ready.shift();
          if (!responses && loginHint && entry.finishedAt > loginHint.until) continue;
          diagnostic.stage = "read_response";
          if (entry.bytes > limits.bytes - bytes) {
            bodyFailure ??= "response_too_large";
            continue;
          }
          let response;
          try {
            response = await tab.send("Network.getResponseBody", { requestId: entry.requestId });
          } catch (error) {
            if (pageError || stop.aborted) break;
            // Chrome can evict a buffered body while other resources are still loading.
            if (/No (?:resource|data) found|evicted/i.test(error.message)) {
              bodyFailure ??= "body_unavailable";
              continue;
            }
            throw error;
          }
          if (pageError || stop.aborted) break;
          const body = response.base64Encoded ? Buffer.from(response.body, "base64").toString("utf8") : response.body;
          const size = Buffer.byteLength(body);
          if (size > limits.bytes - bytes) {
            bodyFailure ??= "response_too_large";
            continue;
          }
          let json;
          try { json = JSON.parse(body); } catch {
            bodyFailure ??= "invalid_json";
            continue;
          }
          const messages = [json?.message, json?.msg, json?.status_msg];
          if (messages.some((value) => typeof value === "string" && (RISK_TEXT.test(value.trim()) || CODE_PROMPT.test(value.trim())))) {
            onRisk();
            break;
          }
          checkJson?.(json);
          if (!isDataResponse(URL.parse(entry.url), json)) continue;
          responses++;
          bytes += size;
          if (onResponse({ method: entry.method, url: entry.url, body }) === false ||
              responses >= limits.responses || bytes >= limits.bytes) return;
        }
        if (pageError || stop.aborted) break;
        diagnostic.stage = "wait_for_api";
        const now = Date.now();
        if (loginHint && !responses) {
          if (now >= loginHint.until) {
            onAuth(loginHint.reason);
            break;
          }
          await delay(Math.min(pollMs, loginHint.until - now), undefined, { signal: stop });
          continue;
        }
        if (state === "auth") return;
        if (findingDetail && state === "ready" && now >= nextScroll) {
          const detail = URL.parse(await tab.eval(findDetail));
          if (pageError || stop.aborted) break;
          if (allowed(detail, hosts) && detail.origin === startPage.origin && detail.href !== startPage.href) {
            await navigate(detail.href);
            findingDetail = false;
            scrolls = 0;
            nextScroll = Date.now() + settleMs;
            continue;
          }
        }
        if (scrolls < 2 && now >= nextScroll && await checkPage(true) === "ready") {
          scrolls++;
          nextScroll = now + settleMs;
        }
        if (pageError) break;
        if ((responses || !loginHint) && state === "ready" && scrolls === 2 && !observer.pending && now >= Math.max(nextScroll, observer.lastActivity + settleMs)) {
          if (!responses && bodyFailure) {
            diagnostic.stage = "read_response";
            diagnostic.reason = bodyFailure;
          }
          return;
        }
        await delay(pollMs, undefined, { signal: stop });
      }
      if (pageError) throw pageError;
    } catch (error) {
      if (pageError || !stop.aborted) {
        const failure = pageError ?? error;
        if (failure instanceof Error) failure.sampleDiagnostic = diagnostic;
        throw failure;
      }
    } finally {
      stop.removeEventListener("abort", close);
      observer?.unlisten();
      close();
      await closing;
    }
    if (stop.aborted && loginHint && !responses) {
      const failure = new AdapterError("auth", loginDetail);
      failure.sampleDiagnostic = diagnostic;
      throw failure;
    }
  };
}
