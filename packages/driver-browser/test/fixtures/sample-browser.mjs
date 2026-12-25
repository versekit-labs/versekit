import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";

export const accountId = "fixture-account";
export const json = (url, body = '{"count":1}', options = {}) => ({ url, body, ...options });

export function mockBrowser(pages, { openError } = {}) {
  const actions = [];
  const listeners = new Set();
  const bodies = new Map();
  let current;
  let location;
  let requestNumber = 0;

  function emit(method, params) {
    for (const listener of listeners) listener({ method, params });
  }

  function sendFixture({ url, body, method = "GET", mimeType = "application/json", status = 200, type = "XHR", bytes, base64Encoded, from }) {
    const requestId = String(++requestNumber);
    if (from) emit("Network.requestWillBeSent", { requestId, request: { url: from, method: "POST" } });
    emit("Network.requestWillBeSent", { requestId, request: { url, method, headers: { Cookie: "secret" }, postData: "private" } });
    emit("Network.responseReceived", { requestId, type, response: { url, status, mimeType } });
    emit("Network.dataReceived", { requestId, dataLength: bytes ?? Buffer.byteLength(body) });
    bodies.set(requestId, { url, body: base64Encoded ? Buffer.from(body).toString("base64") : body, base64Encoded });
    emit("Network.loadingFinished", { requestId });
  }

  const root = {
    clientHeight: 900,
    scrollHeight: 1800,
    scrollBy({ top }) {
      actions.push(["scroll", top]);
      current.onScroll?.forEach(sendFixture);
    },
  };
  const tab = {
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send(method, params) {
      switch (method) {
        case "Network.enable":
          actions.push(["listen"]);
          return {};
        case "Page.navigate":
          actions.push(["navigate", params.url]);
          assert.ok(listeners.size, "listen before starting initial page requests");
          current = pages[params.url];
          assert.ok(current, "only offline fixture pages can be opened");
          location = new URL(current.redirect ?? params.url);
          current.responses?.forEach(sendFixture);
          return {};
        case "Network.getResponseBody": {
          const { url, body, base64Encoded } = bodies.get(params.requestId);
          actions.push(["read", url]);
          return { body, base64Encoded };
        }
        default:
          assert.fail(`Unexpected browser command ${method}`);
      }
    },
    async eval(fn, ...args) {
      const body = { innerText: current.text ?? "Works" };
      const document = {
        body, readyState: "complete", title: current.title ?? "Creator center", scrollingElement: root,
        querySelector: (selector) => selector === "body" ? body : null,
        querySelectorAll: (selector) => {
          if (selector === "a[href]") return (current.links ?? []).map((href) => ({ href }));
          if (selector === "iframe[src]") return (current.frames ?? []).map(({ src, visible = true }) => ({
            src, checkVisibility: () => visible, getClientRects: () => visible ? [{}] : [], getBoundingClientRect: () => ({ width: 340, height: 320 }),
          }));
          if (selector.startsWith("p, span")) return (current.inline ?? []).map((textContent) => ({
            textContent, childElementCount: 0, getClientRects: () => [{}],
          }));
          return [];
        },
      };
      return runInNewContext(`(${fn})(...args)`, { args, URL, URLSearchParams, location, document, getComputedStyle: () => ({ visibility: "visible" }) });
    },
    async close() { actions.push(["close", "sample-tab"]); },
  };
  return {
    actions, listeners,
    async open(opts) {
      if (openError) throw openError;
      assert.equal(opts.accountId, accountId);
      assert.equal(opts.background, true);
      if (opts.platformLabel) assert.equal(opts.network, "direct");
      actions.push(["open", "sample-tab"]);
      return tab;
    },
  };
}
