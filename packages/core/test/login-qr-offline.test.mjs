import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as driver from "../../driver-browser/src/index.mjs";
import { createQrLogin, QR_SESSION_MS } from "../../driver-browser/src/qr-login.mjs";
import { createBilibiliQrLogin } from "../../adapter-bilibili/src/login.mjs";
import bilibili from "../../adapter-bilibili/src/index.mjs";
import douyin from "../../adapter-douyin/src/index.mjs";
import shipinhao from "../../adapter-shipinhao/src/index.mjs";
import xiaohongshu from "../../adapter-xiaohongshu/src/index.mjs";
import { createCoreHandlers } from "../src/handlers.mjs";

const adapters = [xiaohongshu, douyin, bilibili, shipinhao];
const images = ["offline-qr", "offline-qr-new"].map((name) =>
  readFileSync(new URL(`../../adapter-shipinhao/fixtures/${name}.png`, import.meta.url)));
const data = images.map((image) => "data:image/png;base64," + image.toString("base64"));

test("ACC-login-uni-04 platform.list 按适配器声明返回扫码能力", () => {
  const list = createCoreHandlers({ adapters: [...adapters.map((adapter) => ({ platform: adapter.platform, adapter })),
    { platform: "tiktok", adapter: { ready: () => null } },
  ] })["platform.list"]().platforms;
  assert.deepEqual(list.map((item) => [item.platform, item.qrLogin?.scanWith ?? null]), [
    ["xiaohongshu", "用小红书 App 扫"], ["douyin", "用抖音 App 扫"], ["bilibili", "用B 站 App 扫"],
    ["shipinhao", "用微信扫"], ["tiktok", null],
  ]);
});

test("ACC-login-uni-02 换码关闭旧验证会话，超时无需轮询也关闭浏览器", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "vk-verify-timer-"));
  const previousHome = process.env.HIFABU_HOME;
  process.env.HIFABU_HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HIFABU_HOME;
    else process.env.HIFABU_HOME = previousHome;
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const accountId = "acc_verify_timer";
  const tabs = [];
  let probe = { state: "waiting", qr: data[0] };
  const qr = createQrLogin({
    label: "离线平台", scanWith: "用手机扫", url: "https://creator.example.test/login",
    site: "example.test", inspect: async () => probe,
  });
  const tabFor = async () => {
    const tab = { closed: false, goto: async () => {}, clearSiteCookies: async () => {},
      close: async () => { tab.closed = true; } };
    tabs.push(tab);
    return { tab, ownsBrowser: false };
  };
  await qr.loginQr({ accountId, tabFor });
  probe = { state: "verification" };
  assert.equal((await qr.qrLoginStatus({ accountId })).reason, "verification_required");
  probe = { state: "waiting", qr: data[1] };
  assert.equal((await qr.loginQr({ accountId, tabFor })).qr, data[1]);
  assert.equal(tabs[0].closed, true);
  probe = { state: "verification" };
  assert.equal((await qr.qrLoginStatus({ accountId })).reason, "verification_required");
  t.mock.timers.tick(QR_SESSION_MS);
  await new Promise(setImmediate);
  assert.equal(tabs[1].closed, true);
  assert.equal((await qr.qrLoginStatus({ accountId })).state, "expired");
});

function page(url) {
  const p = url.searchParams.get("platform");
  const mode = url.searchParams.get("mode");
  const fresh = mode === "new" ? 1 : 0;
  const noCode = mode === "missing";
  const status = '<p id="status"></p>';
  const show = (content) => '<!doctype html><meta charset="utf-8">' + content;
  const placeholder = "/placeholder.svg";
  if (url.pathname.startsWith("/creator-micro/")) {
    return show("<main>创作者中心首页：发布视频、作品管理、创作数据、创作者服务中心</main>");
  }
  if (url.pathname === "/new/home") return show("<main>小红书创作中心，发布笔记</main>");
  if (url.pathname === "/platform") return show("<main>视频号 ID：离线演示</main>");
  if (p === "shipinhao") {
    if (url.pathname === "/connect/qrconnect") {
      const src = noCode ? placeholder : "/connect/qrcode/" + fresh;
      return show(status + `<img width="156" height="156" src="${src}">`);
    }
    return show(`<iframe src="/connect/qrconnect${url.search}"></iframe>`);
  }
  if (p === "douyin") {
    return show(`<main>抖音创作者中心</main><div id="intro"></div>${status}<div id="qr"></div>
      <script>
        setTimeout(() => {
          intro.innerHTML = '<div class="rAnd0m">登录</div>';
          intro.firstChild.onclick = () => {
            intro.remove();
            qr.innerHTML = '<p>扫码登录　验证码登录</p><img aria-label="二维码" width="178" height="178" src="${placeholder}">';
            if (!${noCode}) setTimeout(() => { qr.querySelector("img").src = ${JSON.stringify(data[fresh])}; }, 300);
          };
        }, 300);
      </script>`);
  }
  if (p === "bilibili") {
    return show(status + `<img alt="Scan me!" width="140" height="140" src="${placeholder}">
      <script>if (!${noCode}) setTimeout(() => { document.images[0].src = ${JSON.stringify(data[fresh])}; }, 300);</script>`);
  }
  return show(`<p>APP扫一扫登录</p>${status}${noCode ? "" : `<img width="140" height="140" src="${data[fresh]}">`}`);
}

test("ACC-login-uni-01～04 四个平台的离线页取码、轮询、换码、收会话", {
  skip: driver.browserReady() ?? false, timeout: 105e3,
}, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "vk-qr-offline-"));
  process.env.HIFABU_HOME = home;
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname.startsWith("/connect/qrcode/")) {
      res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" }).end(images[Number(url.pathname.at(-1))]);
    } else if (url.pathname === "/placeholder.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml" }).end('<svg xmlns="http://www.w3.org/2000/svg" width="140" height="140"><text x="20" y="20">Loading</text></svg>');
    } else {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page(url));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await driver.closeAllAccounts();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  for (const adapter of adapters) await t.test(adapter.platform, async () => {
    const platform = adapter.platform;
    const accountId = `acc_fixture_${platform}`;
    const context = { accountId };
    let tab;
    let mode = "initial";
    let failure;
    let exchangeFails = false;
    let exchanges = 0;
    const qr = platform === "bilibili" ? createBilibiliQrLogin({
      exchange: async (cookies) => {
        exchanges++;
        assert.ok(cookies.find(({ name }) => name === "SESSDATA"));
        if (exchangeFails) throw new Error("fixture exchange failure");
        return { token_info: { access_token: "offline-access", refresh_token: "offline-refresh" } };
      },
    }) : adapter;
    const tabFor = async () => {
      tab = await driver.openAccount({ accountId, qrLogin: true, network: "direct" });
      const goto = tab.goto.bind(tab);
      const cookies = tab.cookies.bind(tab);
      const clear = tab.clearSiteCookies.bind(tab);
      tab.goto = (url, options) => {
        const local = new URL(new URL(url).pathname, origin);
        local.search = new URLSearchParams({ platform, mode, fixture: "creator.xiaohongshu.com" });
        return goto(local.href, options);
      };
      tab.cookies = () => cookies(origin);
      tab.clearSiteCookies = async () => {
        await clear("127.0.0.1");
        assert.deepEqual(await tab.cookies(), []);
      };
      return { tab, ownsBrowser: true };
    };
    const start = (qrTimeoutMs) => qr.loginQr({ accountId, tabFor, qrTimeoutMs, onFailure: (value) => { failure = value; } });
    const poll = () => qr.qrLoginStatus(context);
    const setStatus = async (value) => {
      const expr = `document.querySelector('#status').textContent = ${JSON.stringify(value)}`;
      if (platform === "shipinhao") await tab.evalFrame("iframe", expr);
      else await tab.eval(expr);
    };

    // 先种一个旧登录 cookie，让扫码入口自行清理。
    const old = await driver.openAccount({ accountId, qrLogin: true, network: "direct" });
    await old.goto(origin + "/platform");
    await old.eval(`document.cookie = "old_login=fixture;max-age=3600;path=/"`);

    const first = await start(6000);
    assert.equal(first.state, "waiting", first.note);
    if (platform === "douyin") assert.equal(await tab.eval("!document.getElementById('intro')"), true);
    if (platform !== "shipinhao") assert.ok(first.qr === data[0], "只把完成加载的正式二维码交给客户端");
    await setStatus("已扫码，请在手机上确认");
    assert.equal((await poll()).state, "scanned");

    const cookie = { xiaohongshu: "web_session", douyin: "sessionid", bilibili: "SESSDATA", shipinhao: "wx_login" }[platform];
    await tab.eval(`document.cookie = "${cookie}=fixture;max-age=3600;path=/"; document.cookie = "bili_jct=fixture;max-age=3600;path=/"`);
    if (platform !== "bilibili") {
      const homePath = { xiaohongshu: "/new/home", douyin: "/creator-micro/home", shipinhao: "/platform" }[platform];
      await tab.goto(origin + homePath);
    }
    let saved = await poll();
    if (saved.state === "pending") saved = await poll();
    assert.equal(saved.state, "ok", saved.note);
    assert.equal(saved.persisted, true);
    assert.equal(driver.hasLiveBrowser(accountId), false);
    const persisted = await driver.openAccount({ accountId, qrLogin: true, network: "direct" });
    assert.ok((await persisted.cookies(origin)).some(({ name }) => name === cookie), "浏览器重开仍保留登录");
    await driver.closeAccount(accountId);
    if (platform === "bilibili") {
      assert.equal(exchanges, 1);
      assert.equal(JSON.parse(readFileSync(saved.credentialRef, "utf8")).token_info.refresh_token, "offline-refresh");
    }

    assert.equal((await start(6000)).state, "waiting");
    await setStatus("二维码已过期");
    // XHS 的自动刷新会先找「刷新」按钮，再走重新加载。
    mode = "new";
    let newCode = await poll();
    if (newCode.state === "expired") newCode = await start(6000);
    assert.equal(newCode.state, "waiting", newCode.note);
    assert.notEqual(newCode.qr, first.qr);

    mode = "missing";
    const missing = await start(1200);
    assert.equal(missing.reason, "qr_timeout");
    assert.match(missing.note, /二维码没加载出来.*重试/);
    assert.deepEqual(failure, { error_code: "qr_timeout", note: missing.note });

    mode = "initial";
    if (platform === "douyin") {
      assert.equal((await start(6000)).state, "waiting");
      await setStatus("扫码成功");
      assert.equal((await poll()).state, "scanned");
      // 只替换地址的主机名，验证页和登录 cookie 都在环回 Chrome 中。
      const challengePath = "/verify?ticket=offline-challenge";
      await tab.eval(`history.replaceState(null, "", ${JSON.stringify(challengePath)})`);
      await setStatus("请输入短信验证码，完成身份验证");
      await tab.eval('document.cookie = "verification_session=fixture;max-age=3600;path=/"');
      const qrTab = tab;
      const localAddress = await qrTab.url();
      const challenge = "https://passport.douyin.com" + challengePath;
      qrTab.url = async () => localAddress.replace(origin, "https://passport.douyin.com");
      const result = await poll();
      assert.equal(result.reason, "verification_required");
      assert.match(result.note, /抖音要再验证一次/);
      assert.deepEqual(await poll(), result);
      assert.deepEqual(await poll(), result);
      assert.equal(JSON.stringify([result, failure]).includes("offline-challenge"), false);
      assert.equal(qrTab.closed, false);
      assert.equal(driver.hasLiveBrowser(accountId), true);

      const windowOptions = await qr.takeQrVerification(context);
      assert.deepEqual(windowOptions, { accountId, url: challenge, loginWindow: true });
      assert.equal(qrTab.closed, true, "可见窗口打开前无头浏览器已关闭");
      assert.equal(driver.hasLiveBrowser(accountId), false);
      // CI 没有桌面，通过相同的账号 ID 重开 profile，读取真实落盘的离线 cookie。
      const windowTab = await driver.openAccount({ ...windowOptions, url: localAddress, headless: true, network: "direct" });
      assert.equal(await windowTab.url(), localAddress);
      assert.ok((await windowTab.cookies(origin)).some(({ name }) => name === "verification_session"));
      await driver.closeAccount(accountId);

      const enterVerification = async () => {
        assert.equal((await start(6000)).state, "waiting");
        await setStatus("请输入短信验证码，完成身份验证");
        assert.equal((await poll()).reason, "verification_required");
      };
      await enterVerification();
      tab.url = async () => "https://creator.douyin.com.example.test/verify?ticket=discard";
      assert.deepEqual(await qr.takeQrVerification(context), { accountId, url: "https://creator.douyin.com/", loginWindow: true });
      assert.equal(tab.closed, true);

      await enterVerification();
      await qr.cancelQrLogin(context);
      assert.equal(tab.closed, true);
      assert.equal((await poll()).state, "idle");

      await enterVerification();
      const now = Date.now;
      t.mock.method(Date, "now", () => now() + QR_SESSION_MS);
      try {
        assert.equal((await poll()).state, "expired");
        assert.equal(tab.closed, true);
        assert.equal((await poll()).state, "expired");
        assert.equal(await qr.takeQrVerification(context), null);
      } finally {
        t.mock.restoreAll();
      }
    }
    if (platform === "bilibili") {
      exchangeFails = true;
      assert.equal((await start(6000)).state, "waiting");
      await tab.eval(`document.cookie = "SESSDATA=other;max-age=3600;path=/"; document.cookie = "bili_jct=other;max-age=3600;path=/"`);
      assert.equal((await poll()).state, "pending");
      const result = await poll();
      assert.equal(result.error_code, "bilibili_token_exchange_failed");
      assert.match(result.note, /B 站没给续期凭据/);
      assert.equal(JSON.parse(readFileSync(saved.credentialRef, "utf8")).token_info.refresh_token, "offline-refresh");
    }
    assert.equal(driver.hasLiveBrowser(accountId), false);
  });
});
