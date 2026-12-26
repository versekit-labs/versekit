// Shared fault cases for the offline YouTube and TikTok API submission tests.
import { setTimeout as delay } from "node:timers/promises";

export const statusFaults = [
  ["响应头超时", async (res) => {
    await new Promise((resolve) => res.once("close", resolve));
  }],
  ["响应体中断", async (res) => {
    res.writeHead(200, { "Content-Type": "application/json", "Content-Length": 128 });
    res.write('{"data":');
    await delay(50);
    res.destroy();
  }],
  ["响应不是 JSON", (res) => res.writeHead(200, { "Content-Type": "text/plain" }).end("bad gateway")],
  ["HTTP 5xx", (res) => res.writeHead(503).end()],
  ["连接重置", (res) => res.socket.resetAndDestroy()],
  ["未知异常", null],
];

export function injectStatusFault(t, statusPath, fault, setResponseHook) {
  if (fault) {
    setResponseHook(fault);
    t.after(() => setResponseHook(null));
    return;
  }
  const fetch = globalThis.fetch;
  return t.mock.method(globalThis, "fetch", async (url, options) => {
    const response = await fetch(url, options);
    if (new URL(url).pathname === statusPath) {
      const read = response.text.bind(response);
      response.text = async () => {
        await read();
        throw new Error("模拟未知的响应读取异常");
      };
    }
    return response;
  });
}
