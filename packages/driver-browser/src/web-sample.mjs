import { setTimeout as delay } from "node:timers/promises";
import { AdapterError } from "../../core/src/errors.mjs";
import { openAccount } from "./index.mjs";
import { CODE_PROMPT, RISK_TEXT } from "./web-list.mjs";

const JSON_MIME = /^(?:application|text)\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i;
const HTTP_METHOD = /^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/;
const LOGIN_PATH = /\/(?:login|signin)(?:[./?#]|$)/i;
const RISK_PATH = /\/(?:captcha|challenge|security[-_]verification|verify[-_]center)(?:[./?#]|$)/i;

function samplePageState({ hosts, riskText, codePrompt, riskPath, loginPath, loginHosts, loginNotice }, scroll) {
  if (location.href === "about:blank") return null;
  const route = location.pathname + location.hash;
  if (new RegExp(riskPath, "i").test(route)) return "risk";
  if (loginHosts.includes(location.hostname) || new RegExp(loginPath, "i").test(route)) return "auth";
  const roots = [document, document.querySelector("wujie-app")?.shadowRoot].filter(Boolean);
  const notices = [document.title];
  for (const root of roots) {
    const challenge = root.querySelector("#captcha-verify-container, #captcha_container, iframe[src*='captcha'], iframe[src*='verifycenter']");
    if (challenge?.getClientRects().length) return "risk";
    const body = root.querySelector("body")?.innerText?.trim();
    if (body && body.length < 500) notices.push(body);
    for (const node of root.querySelectorAll("[role=alert], [role=dialog], h1")) {
      if (node.getClientRects().length) notices.push(node.innerText ?? "");
    }
  }
  const matches = (pattern) => notices.some((notice) => new RegExp(pattern, "i").test(notice.trim()));
  if (matches(riskText)) return "risk";
  if (loginNotice && matches(loginNotice)) return "auth";
  if (matches(codePrompt)) return "risk";
  if (location.protocol !== "https:" || location.port || !hosts.includes(location.hostname)) return "unexpected";
  if (document.readyState === "loading" || !document.body) return null;
  if (scroll) {
    let target = document.scrollingElement;
    if (!target) return null;
    // Some creator centers scroll a content panel while the document stays fixed.
    if (target.scrollHeight <= target.clientHeight) {
      const panels = roots.flatMap((doc) => [...doc.querySelectorAll("main, section, div, ul")]);
      target = panels.filter((panel) => panel.clientHeight >= innerHeight / 3 &&
        panel.scrollHeight > panel.clientHeight && /^(?:auto|scroll)$/.test(getComputedStyle(panel).overflowY))
        .sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0] ?? target;
    }
    target.scrollBy({ top: target.clientHeight, behavior: "instant" });
  }
  return "ready";
}

const allowed = (url, hosts) => url?.protocol === "https:" && !url.port && !url.username && !url.password && hosts.includes(url.hostname);

/** Listen on the sample tab only. Keep request method and URL, never headers or request body. */
function observeJson(tab, hosts, { onRisk, onAuth }) {
  const requests = new Map();
  const ready = [];
  let lastActivity = Date.now();
  const unlisten = tab.onEvent(({ method, params }) => {
    const { requestId } = params ?? {};
    switch (method) {
      case "Network.requestWillBeSent": {
        requests.delete(requestId); // redirects reuse requestId
        const { url, method: verb } = params.request;
        if (allowed(URL.parse(url), hosts) && HTTP_METHOD.test(verb)) requests.set(requestId, { url, method: verb });
        break;
      }
      case "Network.responseReceived": {
        const { response, type } = params;
        const url = URL.parse(response.url);
        if (!allowed(url, hosts)) break;
        if ([412, 429].includes(response.status)) return onRisk(response.status);
        if (response.status === 401 && (type === "Document" || JSON_MIME.test(response.mimeType))) return onAuth();
        const entry = requests.get(requestId);
        if (!entry || !JSON_MIME.test(response.mimeType)) {
          requests.delete(requestId);
          break;
        }
        entry.url = response.url;
        entry.bytes = 0;
        lastActivity = Date.now();
        break;
      }
      case "Network.dataReceived": {
        const entry = requests.get(requestId);
        if (entry?.bytes !== undefined) entry.bytes += params.dataLength;
        break;
      }
      case "Network.loadingFinished": {
        const entry = requests.get(requestId);
        if (entry?.bytes !== undefined) ready.push({ requestId, ...entry });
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
    get pending() { return [...requests.values()].some((entry) => entry.bytes !== undefined); },
  };
}

/** Run the page's own requests in a disposable background tab. The core owns accounting and redaction. */
export function createBrowserSample({ platform, label, loginDetail, loginHosts = [], loginNotice, checkJson, riskError, findDetail }, {
  open = openAccount, pollMs = 200, settleMs = 2500,
} = {}) {
  return async function sample({ accountId, page, latestPost, hosts, limits, signal, onResponse } = {}) {
    const startPage = URL.parse(page);
    if (!hosts || !allowed(startPage, hosts)) throw new AdapterError("flaky_ui", `${label}取样页面地址不在白名单中`);
    const timeout = AbortSignal.timeout(limits.timeoutMs);
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
    if (stop.aborted) return;

    let tab;
    let observer;
    let closing;
    let pageError;
    let bytes = 0;
    let responses = 0;
    const close = () => {
      if (tab) closing ??= tab.close();
    };
    const fail = (error) => {
      pageError ??= error;
      close();
    };
    const onRisk = (httpStatus) => {
      const error = riskError?.() ?? new AdapterError("platform_reject", `${label}要求安全验证或限制了访问，已停止取样`);
      error.platformCode = `${platform}_risk_control`;
      error.httpStatus = httpStatus;
      fail(error);
    };
    const onAuth = () => fail(new AdapterError("auth", loginDetail));
    const pageStateOptions = {
      hosts, riskText: RISK_TEXT.source, codePrompt: CODE_PROMPT.source, riskPath: RISK_PATH.source,
      loginHosts, loginPath: LOGIN_PATH.source, loginNotice,
    };
    const navigate = async (url) => {
      const result = await tab.send("Page.navigate", { url });
      if (result?.errorText) throw new AdapterError("flaky_ui", `${label}取样页面无法打开`);
    };
    const checkPage = async (scroll = false) => {
      let state;
      try {
        state = await tab.eval(samplePageState, pageStateOptions, scroll);
      } catch (error) {
        // A login or challenge redirect can replace the document during evaluation.
        if (/context was destroyed|Cannot find (?:default )?(?:execution )?context/i.test(error.message)) return null;
        throw error;
      }
      if (state === "risk") onRisk();
      if (state === "auth") onAuth();
      if (state === "unexpected") throw new AdapterError("flaky_ui", `${label}取样页面跳到了其他站点`);
      return state;
    };

    try {
      tab = await open({ accountId, background: true });
      if (stop.aborted) return;
      stop.addEventListener("abort", close, { once: true });
      observer = observeJson(tab, hosts, { onRisk, onAuth });
      await tab.send("Network.enable", { maxResourceBufferSize: limits.bytes, maxTotalBufferSize: limits.bytes * 2 });
      if (stop.aborted) return;
      await navigate(page);

      let scrolls = 0;
      let nextScroll = Date.now() + settleMs;
      let findingDetail = Boolean(latestPost && findDetail);
      while (!stop.aborted && !pageError) {
        const state = await checkPage();

        while (observer.ready.length && !stop.aborted && !pageError) {
          const entry = observer.ready.shift();
          if (entry.bytes > limits.bytes - bytes) return;
          let response;
          try {
            response = await tab.send("Network.getResponseBody", { requestId: entry.requestId });
          } catch (error) {
            if (pageError || stop.aborted) break;
            // Chrome can evict a buffered body while other resources are still loading.
            if (/No (?:resource|data) found|evicted/i.test(error.message)) continue;
            throw error;
          }
          if (pageError || stop.aborted) break;
          const body = response.base64Encoded ? Buffer.from(response.body, "base64").toString("utf8") : response.body;
          const size = Buffer.byteLength(body);
          if (size > limits.bytes - bytes) return;
          let json;
          try { json = JSON.parse(body); } catch { continue; }
          const messages = [json?.message, json?.msg, json?.status_msg];
          if (messages.some((value) => typeof value === "string" && (RISK_TEXT.test(value.trim()) || CODE_PROMPT.test(value.trim())))) {
            onRisk();
            break;
          }
          checkJson?.(json);
          responses++;
          bytes += size;
          if (onResponse({ method: entry.method, url: entry.url, body }) === false ||
              responses >= limits.responses || bytes >= limits.bytes) return;
        }
        if (pageError || stop.aborted) break;
        const now = Date.now();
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
        if (scrolls === 2 && !observer.pending && now >= Math.max(nextScroll, observer.lastActivity + settleMs)) return;
        await delay(pollMs, undefined, { signal: stop });
      }
      if (pageError) throw pageError;
    } catch (error) {
      if (pageError) throw pageError;
      if (!stop.aborted) throw error;
    } finally {
      stop.removeEventListener("abort", close);
      observer?.unlisten();
      close();
      await closing;
    }
  };
}
