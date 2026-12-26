#!/usr/bin/env node
// 离线模拟页的静态服务：只监听 127.0.0.1，把 /creator-micro/... 映射到本目录的手搭页面。
// 它不是抖音：没有任何抖音资源，也不连任何外网。用法：
//   node packages/adapter-douyin/fixtures/serve.mjs [--port=8099] [--mode=ok]
//   HIFABU_DOUYIN_BASE=http://127.0.0.1:8099 hifabu publish --platform douyin --dry-run ...
// 模式（页面启动时读 /__config）：ok | login | risk | limited | risk-on-publish | risk-on-manage | cover-required | publish-lost | publish-timeout | toast-only | no-works-tab | old-manage | card-manage | hanging-upload-resource

import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PAGES = {
  "/creator-micro/content/upload": "upload.html",
  "/creator-micro/content/publish": "publish.html",
  "/creator-micro/content/post/video": "publish.html",
  "/creator-micro/content/manage": "manage.html",
  "/creator-micro/home": "home.html",
  "/login": "login.html",
};

export function startFixtureServer({ port = 0, mode = "ok", uploadMs = 900 } = {}) {
  const state = { mode, uploadMs };
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/__config") {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify(state));
    }
    if (url.pathname === "/__mode") {
      state.mode = url.searchParams.get("set") ?? "ok";
      return res.end("ok");
    }
    if (url.pathname === "/__hanging-upload-image.png") {
      res.writeHead(200, { "content-type": "image/png" }).flushHeaders();
      return; // 请求保持挂起，上传页可触发 DOMContentLoaded，但不会触发 load。
    }
    if (url.pathname === "/janus/douyin/creator/pc/work_list") {
      // 把页面带来的模拟作品原样转成抖音接口的形状：aweme_id、desc、item_title、create_time（秒）。
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        const works = JSON.parse(raw || "[]");
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({
          status_code: 0,
          aweme_list: works.map((w) => ({
            aweme_id: String(w.at),
            item_title: w.title,
            desc: [w.title, w.body].filter(Boolean).join(" "),
            create_time: Math.floor(w.at / 1000),
          })),
        }));
      });
      return;
    }
    const file = PAGES[url.pathname];
    if (!file) {
      res.statusCode = 404;
      return res.end("not found");
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    const html = readFileSync(join(HERE, file), "utf8");
    if (file === "upload.html" && state.mode === "hanging-upload-resource") {
      return res.end(html.replace("</body>", '<img src="/__hanging-upload-image.png" alt="" hidden>\n</body>'));
    }
    res.end(html);
  });
  return new Promise((resolve) =>
    server.listen(port, "127.0.0.1", () =>
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        setMode: (m) => (state.mode = m),
        close: () => new Promise((resolve) => {
          server.close(resolve);
          server.closeAllConnections();
        }),
      }),
    ),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (n, d) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split("=")[1] ?? d;
  const s = await startFixtureServer({ port: Number(arg("port", 8099)), mode: arg("mode", "ok") });
  console.log(`模拟页 ${s.url}（模式 ${arg("mode", "ok")}，Ctrl+C 退出）`);
}
