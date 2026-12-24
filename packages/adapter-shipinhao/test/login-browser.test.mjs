// ACC-shipinhao-07 用两个环回域名触发 Chrome 的跨站 iframe，全程离线。
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as browser from "../../driver-browser/src/index.mjs";
import { cancelQrLogin, probeLogin, qrLoginStatus, startQrLogin } from "../src/login.mjs";

const fixture = (name) => readFileSync(new URL(`../fixtures/${name}.png`, import.meta.url));

test("ACC-shipinhao-07 跨站 iframe 延迟 5 秒出码、裁剪、换码、状态和超时", {
  skip: browser.browserReady() ?? false, timeout: 45e3,
}, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "vk-sph-browser-"));
  process.env.HIFABU_HOME = home;
  const accountId = "acc_offline_wechat";
  let firstImageRequestedAt;
  let framePath = "/connect/qrconnect";
  let mainSite;
  let frameSite;
  const qr = fixture("offline-qr");
  const nextQr = fixture("offline-qr-new");
  const serveFixture = async (req, res) => {
    const url = new URL(req.url, mainSite);
    if (url.pathname === "/qrcode.png") {
      if (url.searchParams.has("slow")) {
        firstImageRequestedAt = Date.now();
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
      res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
      res.end(url.searchParams.has("new") ? nextQr : qr);
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (url.pathname === "/login.html") {
      res.end(`<img class="logo" width="192" height="192" src="/qrcode.png">
        <p style="opacity:0">加载失败，点击重试，点击刷新</p>
        <iframe src="${frameSite}${framePath}" style="width:340px;height:320px"></iframe>`);
      return;
    }
    if (url.pathname === "/connect/qrconnect") {
      res.end(`<p style="visibility:hidden">二维码已过期</p>
        <div id="status"></div>
        ${url.searchParams.has("empty") ? "" :
          `<img class="web_qrcode_img" width="192" height="192" src="${mainSite}/qrcode.png?slow">`}`);
      return;
    }
    res.end(`<wujie-app></wujie-app><script>
      const root = document.querySelector('wujie-app').attachShadow({ mode: 'open' });
      const body = document.createElement('body');
      body.textContent = ${JSON.stringify(url.searchParams.has("shadow") ? "视频号ID：离线演示" : "")};
      root.append(body);
    </script><p ${url.searchParams.has("hidden") ? 'style="opacity:0"' : ""}>${url.searchParams.has("shadow") ? "" : "视频号ID：离线演示"}</p>`);
  };
  const server = createServer(serveFixture);
  const sameSiteFrame = createServer(serveFixture);
  t.after(async () => {
    await cancelQrLogin({ accountId });
    await browser.closeAccount(accountId);
    for (const fixtureServer of [server, sameSiteFrame]) {
      fixtureServer.closeAllConnections();
      await new Promise((resolve) => fixtureServer.close(resolve));
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  mainSite = `http://127.0.0.1:${server.address().port}`;
  frameSite = `http://localhost:${server.address().port}`;
  let tab;
  const tabFor = async () => {
    tab = await browser.openAccount({ accountId, headless: true, network: "direct" });
    const goto = tab.goto.bind(tab);
    tab.goto = (url, options) => goto(new URL(new URL(url).pathname + new URL(url).search, mainSite).href, options);
    // 本地页的 URL 不会访问平台；只记录清理视频号站点 cookie 的原请求。
    return { tab, ownsBrowser: false };
  };
  const start = await startQrLogin({ accountId, tabFor });
  assert.equal(start.state, "waiting", start.note);
  assert.ok(Date.now() - firstImageRequestedAt >= 5000, "必须等图片本身收到响应");
  const png = Buffer.from(start.qr.split(",")[1], "base64");
  assert.equal(png.readUInt32BE(16), 192);
  assert.equal(png.readUInt32BE(20), 192);
  assert.ok(await tab.eval("document.querySelector('iframe').contentDocument === null"));
  const { targetInfos } = await tab.send("Target.getTargets", { filter: [{ type: "iframe" }] });
  assert.ok(targetInfos.some((target) => target.type === "iframe" && target.url.startsWith(frameSite)), "Chrome 将跨站 iframe 放在自己的进程");
  const frame = (expression) => tab.evalFrame("iframe", expression);
  assert.equal((await qrLoginStatus({ accountId })).qr, start.qr);

  await frame("document.querySelector('#status').textContent = '二维码已过期'");
  assert.equal((await qrLoginStatus({ accountId })).state, "expired");
  await frame("document.querySelector('#status').textContent = ''; document.querySelector('img').src = '/qrcode.png?new'");
  await frame("document.querySelector('img').decode()");
  const refreshed = await qrLoginStatus({ accountId });
  assert.equal(refreshed.state, "waiting");
  assert.equal(refreshed.refreshed, true);
  assert.notEqual(refreshed.qr, start.qr);
  await frame("document.querySelector('#status').textContent = '已扫码，请在手机上确认'");
  assert.equal((await qrLoginStatus({ accountId })).state, "scanned");
  await tab.goto(mainSite + "/platform?shadow");
  assert.equal((await qrLoginStatus({ accountId })).state, "ok");

  framePath += "?empty";
  const timeout = await startQrLogin({ accountId, tabFor, qrTimeoutMs: 1500 });
  assert.equal(timeout.state, "failed");
  assert.equal(timeout.reason, "qr_timeout");
  assert.match(timeout.note, /二维码没加载出来/);
  assert.equal(timeout.qr, undefined);

  const windowTab = (await tabFor()).tab;
  assert.equal(await probeLogin(windowTab), "ok");
  assert.equal((await qrLoginStatus({ accountId, windowTab })).state, "ok");
  await windowTab.goto(mainSite + "/platform?hidden");
  assert.equal((await qrLoginStatus({ accountId, windowTab })).state, "pending");

  // 微信的两个子域也可能共用一个进程。不同端口保持跨源，同时覆盖驱动的进程内分支。
  sameSiteFrame.listen(0, "127.0.0.1");
  await once(sameSiteFrame, "listening");
  frameSite = `http://127.0.0.1:${sameSiteFrame.address().port}`;
  await windowTab.goto(mainSite + "/login.html");
  assert.ok(await windowTab.eval("document.querySelector('iframe').contentDocument === null"));
  assert.equal(await windowTab.evalFrame("iframe", "document.querySelector('#status').id"), "status");
});
