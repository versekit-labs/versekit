// ACC-acct-iso-08：没有 loginStatus 的非小红书平台，登录态兜底只报状态、不开页。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fallbackLoginStatus } from "../src/login-web.mjs";

test("fallbackLoginStatus：没会话 idle，有会话 pending", () => {
  assert.equal(fallbackLoginStatus({ hasSession: false }).state, "idle");
  assert.equal(fallbackLoginStatus({ hasSession: true }).state, "pending");
});

test("hifabu.mjs：小红书专用的 creatorLoggedIn 之前有平台闸，非小红书平台走兜底", () => {
  const src = readFileSync(fileURLToPath(new URL("../src/hifabu.mjs", import.meta.url)), "utf8");
  const status = src.slice(src.indexOf('"account.login.status"'));
  const gate = status.indexOf('account.platform !== "xiaohongshu"');
  assert.ok(gate > 0 && gate < status.indexOf("creatorLoggedIn(accountId,"));
});

test("ACC-net-01：CLI 网页登录、重登和小红书无头登录使用同一平台网络设置", () => {
  const src = readFileSync(fileURLToPath(new URL("../src/hifabu.mjs", import.meta.url)), "utf8");
  for (const [platform, network] of [["douyin", "direct"], ["xiaohongshu", "direct"], ["shipinhao", "direct"], ["tiktok", "system"], ["youtube", "system"]]) {
    assert.match(src, new RegExp(`\\b${platform}: \\{ network: "${network}"`));
  }
  const directDriverCalls = src.match(/\bopenAccount\([^\n]*/g);
  assert.deepEqual(directDriverCalls, ["openAccount({ ...options, ...LOGIN_BROWSER[platform] });"]);
  for (const method of ["account.login.open", "account.reauth"]) {
    assert.match(src.slice(src.indexOf(`"${method}":`)), /openLoginBrowser\(account\.platform, \{ accountId, url/);
  }
});

test("ACC-shipinhao-07：现有登录命令打开视频号的可见窗口，轮询交给同一个标签页", () => {
  const src = readFileSync(new URL("../src/hifabu.mjs", import.meta.url), "utf8");
  assert.match(src, /shipinhao: SHIPINHAO_LOGIN/);
  assert.match(src, /shipinhao: "weixin.qq.com"/);
  const open = src.slice(src.indexOf('"account.login.open":'), src.indexOf('"account.login.start":'));
  assert.match(open, /url, loginWindow: true, clearCookiesFor: LOGIN_SITE\[account.platform\]/);
  assert.match(open, /rememberLogin\(account, account.platform === "shipinhao" \? \{ windowTab: tab \}/);
  assert.match(src, /windowTab: session\?\.windowTab/);
});
