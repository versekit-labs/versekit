// B站页面扫码登录的纯函数部分：cookie 选择、biliup 文件形状、0600 权限。
// 真开 Chrome / 真扫码在验收里做，这里不碰网络也不碰浏览器。
import { test, before } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromeUserAgent } from "../../driver-browser/src/index.mjs";
import { mockChromeVersion } from "./fixtures/chrome-version.mjs";

mockChromeVersion();

process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-bili-login-"));

const { createBilibiliQrLogin, credentialPathFor, cookiesFrom, cookieFilePayload, writeCookieFile, login, loginStatus, LOGIN_URL } = await import("../src/login.mjs");
const { resolveDomesticRoute } = await import("../../core/src/index.mjs");

const cdpCookies = [
  { name: "SESSDATA", value: "sess-token", expires: 1802268997, secure: false },
  { name: "bili_jct", value: "csrf-token", expires: 1802268997, secure: false },
  { name: "DedeUserID", value: "1519210378", expires: 1802268997, secure: false },
  { name: "DedeUserID__ckMd5", value: "ckmd5", expires: 1802268997, secure: false },
  { name: "sid", value: "sid-value", expires: 1802268997, secure: false },
  { name: "sec_ck", value: "sec", expires: 1802268997, secure: true },
  { name: "buvid3", value: "random", expires: -1, secure: false },
];

before(() => {
  // HIFABU_HOME 必须在 import core 之前设置（login.mjs 用了 paths()），所以放在文件顶部。
  assert.ok(process.env.HIFABU_HOME);
});

test("只挑凭证 cookie：没有 SESSDATA / bili_jct 就不算登录", () => {
  assert.equal(cookiesFrom([{ name: "SESSDATA", value: "x" }]), null);
  assert.equal(cookiesFrom([]), null);
  assert.equal(cookiesFrom(null), null);
});

test("CDP cookie → biliup cookie：丢掉 -1 会话 cookie，保留续期时间", () => {
  const cookies = cookiesFrom(cdpCookies);
  assert.deepEqual(cookies.map((c) => c.name), ["SESSDATA", "bili_jct", "DedeUserID", "DedeUserID__ckMd5", "sid", "sec_ck"]);
  assert.equal(cookies.find((c) => c.name === "SESSDATA").http_only, 1);
  assert.equal(cookies.find((c) => c.name === "bili_jct").http_only, 0);
  assert.equal(cookies.find((c) => c.name === "sec_ck").secure, 1);
  assert.equal(cookies.every((c) => c.expires > 0), true);
});

test("文件形状是 biliup-rs 的 LoginInfo：cookie_info + token_info + platform", () => {
  const payload = cookieFilePayload(cookiesFrom(cdpCookies));
  assert.equal(payload.platform, "BiliTV");
  assert.deepEqual(payload.cookie_info.domains, [".bilibili.com", ".biligame.com", ".bilibili.cn", ".huasheng.cn"]);
  assert.equal(payload.cookie_info.cookies.length, 6);
  assert.equal(payload.token_info.mid, 1519210378);
});

test("写凭证：落在 credentials/，文件 0600，内容可被适配器读回", () => {
  const file = credentialPathFor("acc_test");
  assert.equal(file, join(process.env.HIFABU_HOME, ".config", "versekit", "credentials", "bili-acc_test.json"));
  writeCookieFile(file, cookiesFrom(cdpCookies));
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(parsed.cookie_info.cookies.find((c) => c.name === "SESSDATA").value, "sess-token");
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(credentialPathFor("acc_test", "/tmp/existing.json"), "/tmp/existing.json");
});

test("TV 交换回来的完整 LoginInfo 原样落盘（token_info 不能丢，否则 biliup renew 会 -400）", () => {
  const file = `${process.env.HIFABU_HOME}/tv-login.json`;
  writeCookieFile(file, {
    cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }], domains: [".bilibili.com"] },
    sso: [],
    token_info: { access_token: "at", expires_in: 15552000, mid: 42, refresh_token: "rt" },
    platform: "BiliTV",
  });
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(parsed.token_info.access_token, "at");
  assert.equal(parsed.token_info.refresh_token, "rt");
  assert.equal(parsed.platform, "BiliTV");
});

test("没有登录窗口时 status 返回 idle，不伪造成功", async () => {
  const result = await loginStatus({ accountId: "acc_test" });
  assert.equal(result.state, "idle");
  assert.ok(result.note);
});

test("ACC-account-12：B站重新登录先清本站旧 cookie，再等扫码", async () => {
  const accountId = "acc_bili_reauth";
  let cookies = cdpCookies;
  const order = [];
  const tab = {
    url: async () => LOGIN_URL,
    waitFor: async () => order.push("二维码已渲染"),
    cookies: async () => cookies,
  };
  await login({ accountId, openTab: async ({ clearCookiesFor, url }) => {
    if (clearCookiesFor === "bilibili.com") {
      cookies = [];
      order.push("清理旧登录");
    }
    assert.equal(url, LOGIN_URL);
    assert.deepEqual(cookies, [], "第一次访问登录页时旧 cookie 已删除");
    return tab;
  } });
  assert.deepEqual(order, ["清理旧登录", "二维码已渲染"]);
  assert.equal((await loginStatus({ accountId })).state, "pending");
});

test("ACC-login-uni-02：B 站继续验证沿用同一账号和验证地址，不清 cookie", async () => {
  const accountId = "acc_bili_resume_verify";
  const verificationUrl = "https://passport.bilibili.com/verify?ticket=offline-fixture";
  const result = await login({ accountId, verificationUrl, openTab: async (options) => {
    assert.equal(options.accountId, accountId);
    assert.equal(options.url, verificationUrl);
    assert.equal(options.headless, false);
    assert.equal(options.loginWindow, true);
    assert.equal(Object.hasOwn(options, "clearCookiesFor"), false);
    return { url: async () => verificationUrl, waitFor: async () => {}, cookies: async () => [] };
  } });
  assert.equal(result.url, LOGIN_URL);
  assert.equal((await loginStatus({ accountId })).state, "pending");
});

test("ACC-account-12：旧 cookie 即使齐全，换令牌失败也报失败并保留已有凭证", async (t) => {
  const accountId = "acc_bili_rejected";
  const file = credentialPathFor(accountId);
  writeCookieFile(file, { token_info: { access_token: "old-access", refresh_token: "old-refresh" } });
  const original = readFileSync(file, "utf8");
  const fetchTv = t.mock.method(globalThis, "fetch", async (url) => {
    if (url.endsWith("/auth_code")) return Response.json({ code: 0, data: { auth_code: "tv-auth" } });
    assert.ok(url.endsWith("/confirm"));
    return Response.json({ code: -400, message: "登录已失效" });
  });
  const tab = { url: async () => LOGIN_URL, waitFor: async () => {}, cookies: async () => cdpCookies };
  await login({ accountId, openTab: async () => tab });

  const onFailure = t.mock.fn();
  const status = () => loginStatus({ accountId, credentialRef: file, onFailure });
  const [result, concurrent] = await Promise.all([status(), status()]);
  assert.deepEqual(result, {
    state: "failed", mode: "browser-qrcode", error_code: "bilibili_token_exchange_failed", note: "B 站没给续期凭据，请在登录窗口里重新扫码",
  });
  assert.deepEqual(concurrent, result);
  assert.deepEqual(await status(), result);
  assert.equal(onFailure.mock.callCount(), 1, "同一轮登录只报一次失败事件");
  assert.deepEqual(onFailure.mock.calls[0].arguments, [result]);
  assert.equal(fetchTv.mock.callCount(), 2, "同一轮登录只换一次令牌");
  assert.equal(readFileSync(file, "utf8"), original);
});

test("ACC-account-12：换回的响应没有续期令牌时不生成新的凭证文件", async (t) => {
  const accountId = "acc_bili_missing_refresh";
  const userAgent = chromeUserAgent();
  assert.match(userAgent, /Chrome\/149\.0\.0\.0/);
  const fetchTv = t.mock.method(globalThis, "fetch", async (url) => {
    if (url.endsWith("/auth_code")) return Response.json({ code: 0, data: { auth_code: "tv-auth" } });
    if (url.endsWith("/confirm")) return Response.json({ code: 0 });
    assert.ok(url.endsWith("/poll"));
    return Response.json({ code: 0, data: { cookie_info: { cookies: [] }, token_info: { access_token: "access-only" } } });
  });
  await login({ accountId, openTab: async () => ({ url: async () => LOGIN_URL, waitFor: async () => {}, cookies: async () => cdpCookies }) });
  assert.equal((await loginStatus({ accountId })).state, "failed");
  assert.deepEqual(fetchTv.mock.calls.map(({ arguments: [, options] }) => options.headers["User-Agent"]),
    [userAgent, userAgent, userAgent]);
  for (const { arguments: [, options] } of fetchTv.mock.calls) {
    assert.deepEqual(Object.keys(options), ["method", "headers", "body", "signal"]);
    assert.equal(options.method, "POST");
    assert.equal(options.headers["content-type"], "application/x-www-form-urlencoded");
    assert.equal(options.headers.Referer, "https://www.bilibili.com/");
    assert.ok(options.signal instanceof AbortSignal);
  }
  const [, { arguments: [, confirm] }] = fetchTv.mock.calls;
  assert.equal(confirm.body, "auth_code=tv-auth&csrf=csrf-token&scanning_type=3");
  assert.equal(confirm.headers.Cookie, "SESSDATA=sess-token; bili_jct=csrf-token");
  assert.equal(existsSync(credentialPathFor(accountId)), false);
});

test("ACC-net-route-02 TV 换令牌保留线路错误和旧凭证", async (t) => {
  const accountId = "acc_bili_route_unknown";
  const file = credentialPathFor(accountId);
  writeCookieFile(file, { token_info: { access_token: "old-access", refresh_token: "old-refresh" } });
  const original = readFileSync(file, "utf8");
  const route = resolveDomesticRoute({
    env: { HIFABU_DOMESTIC_PROXY: "system", HTTPS_PROXY: "http://private-proxy.test:8080" },
    salt: "0123456789abcdef",
  });
  const onFailure = t.mock.fn();
  const noFetch = t.mock.method(globalThis, "fetch", () => assert.fail("线路不可用时不应请求"));
  const noConnect = t.mock.method(net, "connect", () => assert.fail("线路不可用时不应连接"));
  const tab = { url: async () => LOGIN_URL, waitFor: async () => {}, cookies: async () => cdpCookies };
  await login({ accountId, openTab: async () => tab });
  const result = await loginStatus({ accountId, route, credentialRef: file, onFailure });
  assert.equal(result.state, "failed");
  assert.equal(result.error_code, "route_unknown");
  assert.match(result.note, /HIFABU_DOMESTIC_PROXY=system/);
  assert.doesNotMatch(JSON.stringify(result), /private-proxy/);
  assert.deepEqual(onFailure.mock.calls[0].arguments, [result]);
  assert.equal(readFileSync(file, "utf8"), original);
  assert.equal(noFetch.mock.callCount(), 0);
  assert.equal(noConnect.mock.callCount(), 0);
});

test("ACC-net-route-02 内嵌扫码换令牌保留线路错误", async (t) => {
  const accountId = "acc_bili_qr_route_unknown";
  const { loginQr, qrLoginStatus, cancelQrLogin } = createBilibiliQrLogin();
  t.after(() => cancelQrLogin({ accountId }));
  const onFailure = t.mock.fn();
  const route = resolveDomesticRoute({ env: { HIFABU_DOMESTIC_PROXY: "system" }, salt: "0123456789abcdef" });
  let scanned = false;
  const tab = {
    clearSiteCookies: async () => {},
    goto: async () => {},
    close: async () => {},
    cookies: async () => scanned ? cdpCookies : [],
    eval: async () => ({ state: "waiting", qr: "data:image/png;base64,AAAA" }),
  };
  const noFetch = t.mock.method(globalThis, "fetch", () => assert.fail("线路不可用时不应请求"));
  const noConnect = t.mock.method(net, "connect", () => assert.fail("线路不可用时不应连接"));
  assert.equal((await loginQr({ accountId, tabFor: async () => ({ tab }), onFailure })).state, "waiting");
  scanned = true;
  assert.equal((await qrLoginStatus({ accountId, route })).state, "pending");
  const result = await qrLoginStatus({ accountId, route });
  assert.equal(result.state, "failed");
  assert.equal(result.reason, "route_unknown");
  assert.equal(result.error_code, "route_unknown");
  assert.match(result.note, /HIFABU_DOMESTIC_PROXY=system/);
  assert.deepEqual(onFailure.mock.calls[0].arguments, [{ error_code: "route_unknown", note: result.note }]);
  assert.equal(existsSync(credentialPathFor(accountId)), false);
  assert.equal(noFetch.mock.callCount(), 0);
  assert.equal(noConnect.mock.callCount(), 0);
});

test("ACC-win-11：Chrome 版本读取失败时不请求 B 站，保留已有凭证并报告原因", async (t) => {
  const accountId = "acc_bili_chrome_version_missing";
  const file = credentialPathFor(accountId);
  writeCookieFile(file, { token_info: { access_token: "keep", refresh_token: "keep" } });
  const original = readFileSync(file, "utf8");
  const chrome = process.env.HIFABU_CHROME_BIN;
  process.env.HIFABU_CHROME_BIN = join(process.env.HIFABU_HOME, "missing-chrome");
  t.after(() => { process.env.HIFABU_CHROME_BIN = chrome; });
  const log = t.mock.method(console, "error", () => {});
  const fetchTv = t.mock.method(globalThis, "fetch", async () => assert.fail("不应发送 TV 登录请求"));
  await login({ accountId, openTab: async () => ({ url: async () => LOGIN_URL, waitFor: async () => {}, cookies: async () => cdpCookies }) });
  const result = await loginStatus({ accountId, credentialRef: file });
  assert.equal(result.state, "failed");
  assert.match(result.note, /无法读取 Chrome 版本.*missing-chrome/);
  assert.match(log.mock.calls[0].arguments[0], /chrome_version_unavailable/);
  assert.equal(fetchTv.mock.callCount(), 0);
  assert.equal(readFileSync(file, "utf8"), original);
});

test("ACC-acct-iso-06：B站退出登录删掉这个账号自己的凭据文件，别的账号的还在；重复退出不报错", async () => {
  const { clearCredentials } = await import("../src/login.mjs");
  const { default: bilibili } = await import("../src/index.mjs");
  const { migrate, open } = await import("../../core/src/index.mjs");
  const store = await import("../../core/src/store.mjs");
  migrate();
  const mk = (name) => store.addAccount({ platform: "bilibili", handle: name, displayName: name, groupId: store.addGroup({ name: `B站换号组${name}` }).id });
  const a = mk("甲");
  const b = mk("乙");
  const fileA = credentialPathFor(a.id);
  const fileB = credentialPathFor(b.id);
  writeCookieFile(fileA, cookieFilePayload(cookiesFrom(cdpCookies)));
  writeCookieFile(fileB, cookieFilePayload(cookiesFrom(cdpCookies)));
  open().prepare("UPDATE account SET credential_ref=? WHERE id=?").run(fileA, a.id);
  open().prepare("UPDATE account SET credential_ref=? WHERE id=?").run(fileB, b.id);
  assert.equal(existsSync(fileA) && existsSync(fileB), true);

  const out = bilibili.logout({ accountId: a.id, credentialRef: fileA });
  assert.deepEqual(out.removed, [fileA]);
  assert.equal(existsSync(fileA), false, "甲的凭据文件已删");
  assert.equal(existsSync(fileB), true, "乙的凭据文件还在");
  assert.deepEqual(clearCredentials(a.id, fileA), [], "重复退出不报错");

  // hifabu 的退出同步清账号行的 credential_ref：之后 check 判「没连上」（auth → expired），不会再拿旧号去发
  open().prepare("UPDATE account SET credential_ref=NULL WHERE id=?").run(a.id);
  await assert.rejects(bilibili.check({ accountId: a.id }), (err) => err.code === "auth" && /还没有凭证/.test(err.message));
});

test("ACC-acct-iso-06：账号行指着凭证目录外的文件时不替用户删，只由调用方清掉引用", async () => {
  const { clearCredentials } = await import("../src/login.mjs");
  const outside = join(mkdtempSync(join(tmpdir(), "vk-bili-ext-")), "mine.json");
  writeCookieFile(outside, cookieFilePayload(cookiesFrom(cdpCookies)));
  assert.deepEqual(clearCredentials("acc_none", outside), []);
  assert.equal(existsSync(outside), true);
});
