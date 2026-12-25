#!/usr/bin/env node
// 假 Chrome：只实现驱动用到的 CDP HTTP 端点 + 最小 WebSocket 握手；收到 Browser.close 就退出。
// FAKE_CHROME_PAGES（JSON 数组，URL 列表）决定 /json/list 里有哪些页面。
// FAKE_CHROME_PAGE_ERROR 指定当前这页的 Chromium 网络错误码。
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";

const arg = (n) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split("=")[1];
const port = Number(arg("remote-debugging-port"));
// Chrome's second launch exits successfully when it hands off to the profile's live process.
const existingPid = Number(process.env.FAKE_CHROME_EXISTING_PID);
if (existingPid) {
  let active = true;
  try { process.kill(existingPid, 0); }
  catch (err) { if (err.code === "ESRCH") active = false; else throw err; }
  if (active) process.exit(0);
}
const pages = JSON.parse(process.env.FAKE_CHROME_PAGES ?? '["about:blank"]');
const tabs = new Map(pages.map((url, i) => [String(i), url]));
const exitOnLastTab = process.env.FAKE_CHROME_EXIT_ON_LAST_TAB === "1";
let failNewTab = process.env.FAKE_CHROME_FAIL_FIRST_NEW_TAB === "1";
let nextTab = 1;
let exiting = false;
const target = (id, url) => ({ id, type: "page", url, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${id}` });
const pageError = process.env.FAKE_CHROME_PAGE_ERROR;
const cdpLog = process.env.FAKE_CHROME_CDP_LOG;
const argsLog = process.env.FAKE_CHROME_ARGS_LOG;
if (argsLog) appendFileSync(argsLog, `${JSON.stringify(process.argv.slice(2))}\n`);
const server = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url.startsWith("/json/version")) return res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/x` }));
  if (req.url.startsWith("/json/new")) {
    if (exiting || failNewTab) {
      failNewTab = false;
      res.statusCode = 500;
      return res.end("{}");
    }
    const id = `t${nextTab++}`;
    tabs.set(id, "about:blank");
    return res.end(JSON.stringify(target(id, tabs.get(id))));
  }
  if (req.url.startsWith("/json/list")) return res.end(JSON.stringify([...tabs].map(([id, url]) => target(id, url))));
  if (req.url.startsWith("/json/close/")) {
    if (cdpLog) appendFileSync(cdpLog, `${JSON.stringify({ target: req.url })}\n`);
    const removed = tabs.delete(decodeURIComponent(req.url.slice("/json/close/".length)));
    if (removed && exitOnLastTab && !tabs.size) {
      exiting = true;
      return res.end("{}", () => process.exit(0));
    }
  }
  res.end("{}");
});
server.on("upgrade", (req, socket) => {
  const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const browser = req.url.includes("/browser/");
  const writeMessage = (message) => {
    const out = Buffer.from(JSON.stringify(message));
    const header = out.length < 126 ? Buffer.from([0x81, out.length]) : Buffer.from([0x81, 126, out.length >> 8, out.length & 0xff]);
    socket.write(Buffer.concat([header, out]));
  };
  socket.on("data", (buf) => {
    // 客户端帧一律带掩码。假 Chrome 的 CDP 消息都是单帧文本。
    if ((buf[0] & 0x0f) !== 1) return; // 关闭帧等非文本帧忽略
    const extended = (buf[1] & 0x7f) === 126;
    const len = extended ? buf.readUInt16BE(2) : buf[1] & 0x7f;
    const start = extended ? 4 : 2;
    const mask = buf.subarray(start, start + 4);
    const text = Buffer.from(buf.subarray(start + 4, start + 4 + len).map((b, i) => b ^ mask[i % 4])).toString();
    const msg = JSON.parse(text);
    if (cdpLog) appendFileSync(cdpLog, `${JSON.stringify({ target: req.url, method: msg.method, params: msg.params })}\n`);
    if (browser && msg.method === "Browser.close") process.exit(0);
    // .invalid 像断网/DNS 失败；domReady 模拟 DOM 就绪、资源还在加载。
    const failNav = msg.method === "Page.navigate" && String(msg.params?.url).includes(".invalid");
    let result = {};
    if (browser && msg.method === "Target.createTarget") {
      tabs.set("background-tab", msg.params.url);
      result = { targetId: "background-tab" };
    }
    if (msg.method === "Page.navigate") {
      const query = new URL(msg.params.url).searchParams;
      const errorText = process.env.FAKE_CHROME_NAV_ERROR
        ?? query.get("navError")
        ?? (failNav ? "net::ERR_NAME_NOT_RESOLVED" : undefined);
      if (errorText) result = { errorText };
      else if (query.has("domReady")) writeMessage({ method: "Page.domContentEventFired", params: {} });
    }
    if (msg.method === "Storage.getCookies") result = { cookies: [] };
    if (msg.method === "Page.getFrameTree") {
      result = { frameTree: { frame: pageError ? { url: "chrome-error://chromewebdata/", unreachableUrl: pages[0] } : { url: pages[0] } } };
    }
    if (msg.method === "Runtime.evaluate") result = { result: { value: pageError ?? "loading" } };
    writeMessage({ id: msg.id, result });
  });
  socket.on("error", () => {});
});
if (Number.isNaN(port) || process.argv.includes("--fake-no-listener")) {
  // A visible browser window can be running with debugging disabled.
  process.send?.("ready");
  setInterval(() => {}, 60_000);
} else {
  server.listen(port, "127.0.0.1", () => process.send?.(server.address().port));
}
process.on("SIGTERM", () => process.exit(0));
