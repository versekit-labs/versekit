// #375 登录窗口只等 DOM 就绪：永不触发 load 的页面 → 打开成功；导航失败 → 报打不开 + errorText。
// 未带 domReady 的页面永不发 load/DOM 事件；.invalid 域名返回 errorText。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-login-win-"));
process.env.HIFABU_CHROME_BIN = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-chrome.mjs");
process.env.HIFABU_CDP_PORT = String(55500 + Math.floor(Math.random() * 4000));
delete process.env.HIFABU_CHROME_PROFILE;

const d = await import("../src/index.mjs");
after(() => d.closeAllAccounts?.());

test("登录窗口：首选 CDP 端口被 Fetch 禁用时，选择可用端口", async (t) => {
  const preferred = 10080;
  const originalPort = process.env.HIFABU_CDP_PORT;
  process.env.HIFABU_CDP_PORT = String(preferred);
  const driver = await import("../src/index.mjs?blocked-port").finally(() => {
    process.env.HIFABU_CDP_PORT = originalPort;
  });
  t.after(() => driver.closeAccount(driver.DEFAULT_ACCOUNT));
  assert.equal(driver.accountPort(driver.DEFAULT_ACCOUNT), preferred);
  const tab = await driver.openAccount({
    accountId: driver.DEFAULT_ACCOUNT, url: "https://creator.example.test/", loginWindow: true, gotoTimeout: 300,
  });
  assert.ok(tab.port > preferred && tab.port < preferred + 64);
});

test("登录窗口：页面永不触发 load/DOM 事件也打开成功，不报错、不关窗口", async () => {
  const t0 = Date.now();
  const tab = await d.openAccount({ accountId: "acc_login_slow", url: "https://creator.example.test/", loginWindow: true, gotoTimeout: 300 });
  assert.ok(tab, "返回了 tab");
  assert.ok(Date.now() - t0 >= 250, "确实等过一小会儿才放行");
  assert.ok(d.hasLiveBrowser("acc_login_slow"), "窗口还开着");
});

test("非登录窗口：同样的页面仍按原样等 load 并超时报错（发布流程不变）", async () => {
  await assert.rejects(
    async () => {
      const tab = await d.openAccount({ accountId: "acc_pub_slow" });
      await tab.goto("https://creator.example.test/?domReady", { timeout: 300 });
    },
    /等不到页面加载/,
  );
});

test("登录窗口：导航本身失败 → 报打不开并写出 errorText", async () => {
  await assert.rejects(
    d.openAccount({ accountId: "acc_login_bad", url: "https://nope.invalid/", loginWindow: true, gotoTimeout: 300 }),
    /打不开 https:\/\/nope\.invalid\/：net::ERR_NAME_NOT_RESOLVED/,
  );
});

test("ACC-login-uni-03：账号已有可见窗口时，扫码原样保留窗口和标签页", async (t) => {
  const accountId = "acc_visible_qr";
  t.after(() => d.closeAccount(accountId));
  const visible = await d.openAccount({ accountId, loginWindow: true, headless: false });
  const result = await fetch(`http://127.0.0.1:${visible.port}/json/list`).then((r) => r.json());
  await assert.rejects(d.openAccount({ accountId, qrLogin: true }), {
    code: "login_window_open",
    message: "登录窗口还开着，在窗口里扫，或关掉它再试",
  });
  const after = await fetch(`http://127.0.0.1:${visible.port}/json/list`).then((r) => r.json());
  assert.deepEqual(after, result);
  assert.equal(visible.closed, false);
});

test("ACC-bi-13: sampling reports an incompatible account window without replacing it", async (t) => {
  const accountId = "acc_sample_visible";
  t.after(() => d.closeAccount(accountId));
  const visible = await d.openAccount({ accountId, loginWindow: true, network: "system" });
  await assert.rejects(d.openAccount({ accountId, background: true, network: "direct", preserveWindow: true }), {
    code: "browser_window_open",
  });
  assert.ok(d.hasLiveBrowser(accountId));
  assert.equal(visible.closed, false);
});
