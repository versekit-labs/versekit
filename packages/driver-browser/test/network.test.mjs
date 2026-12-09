import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import browserBilibili from "../../adapter-bilibili/src/index.mjs";
import douyin from "../../adapter-douyin/src/index.mjs";
import shipinhao from "../../adapter-shipinhao/src/index.mjs";
import tiktok from "../../adapter-tiktok/src/index.mjs";
import xiaohongshu from "../../adapter-xiaohongshu/src/index.mjs";
import * as browser from "../src/index.mjs";

const home = mkdtempSync(join(tmpdir(), "vk-browser-network-"));
const argsLog = join(home, "chrome-args.jsonl");
process.env.HIFABU_HOME = home;
process.env.HIFABU_CHROME_BIN = fileURLToPath(new URL("./fixtures/fake-chrome.mjs", import.meta.url));
process.env.FAKE_CHROME_ARGS_LOG = argsLog;
delete process.env.HIFABU_DOMESTIC_PROXY;
delete process.env.HIFABU_TEST_CHROME_ARGS;
after(async () => {
  await browser.closeAllAccounts();
  rmSync(home, { recursive: true, force: true });
});

const directFlag = "--no-proxy-server";
const proxyFailure = "net::ERR_PROXY_CONNECTION_FAILED";
const local = "http://127.0.0.1:12345/";
const markerPath = (id) => join(browser.accountProfile(id), ".vk-driver.json");
const marker = (id) => JSON.parse(readFileSync(markerPath(id), "utf8"));
const lastArgs = () => JSON.parse(readFileSync(argsLog, "utf8").trimEnd().split("\n").at(-1));

test("ACC-net-01: chromeArgs 只为直连加 --no-proxy-server，正式运行忽略测试参数", () => {
  const opts = { port: 9333, profile: "/tmp/fixture" };
  assert.ok(browser.chromeArgs({ ...opts, network: "direct" }).includes(directFlag));
  assert.ok(!browser.chromeArgs({ ...opts, network: "system" }).includes(directFlag));
  assert.ok(!browser.chromeArgs(opts).includes(directFlag));

  const script = `import { chromeArgs } from ${JSON.stringify(new URL("../src/index.mjs", import.meta.url).href)};
    console.log(JSON.stringify(chromeArgs(${JSON.stringify(opts)})));`;
  const args = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, HIFABU_TEST_CHROME_ARGS: '["--proxy-server=http://127.0.0.1:1"]' },
    encoding: "utf8",
  }));
  assert.ok(!args.some((arg) => arg.startsWith("--proxy-server")));
});

test("ACC-net-01/02: 四个国内平台直连，TikTok 与出口探测沿用系统代理", async (t) => {
  process.env.FAKE_CHROME_NAV_ERROR = proxyFailure;
  t.after(() => { delete process.env.FAKE_CHROME_NAV_ERROR; });
  for (const [adapter, label, open, direct] of [
    [douyin, "抖音", douyin.check, true],
    [xiaohongshu, "小红书", xiaohongshu.check, true],
    [browserBilibili, "B 站", browserBilibili.login, true],
    [shipinhao, "视频号", shipinhao.check, true],
    [tiktok, "tiktok.com", tiktok.check, false],
  ]) {
    await t.test(adapter.platform, async (t) => {
      const accountId = `acc_net_${adapter.platform}`;
      t.after(() => browser.closeAccount(accountId));
      await assert.rejects(open({ accountId }), (err) => {
        assert.equal(err.code, "network_unreachable");
        assert.ok(err.message.includes(label));
        assert.ok(err.message.includes(proxyFailure));
        assert.match(err.message, direct ? /Hifabu 已让它直连，仍出现请更新到最新版/ : /请确认代理软件开着/);
        return true;
      });
      assert.equal(lastArgs().includes(directFlag), direct);
    });
  }
  // YouTube 使用官方 API。浏览器的缺省模式与 YouTube 和出口探测原先采用的系统配置一致。
  await assert.rejects(browser.openAccount({ accountId: "acc_net_youtube", url: local }), { code: "network_unreachable" });
  assert.ok(!lastArgs().includes(directFlag));
  await browser.closeAccount("acc_net_youtube");
  await assert.rejects(browser.fetchPageText(local), { code: "network_unreachable" });
  assert.ok(!lastArgs().includes(directFlag));
  assert.equal(marker("egress-probe").network, "system");
  await browser.closeAccount("egress-probe");
});

test("ACC-net-01: 旧标记和正在运行的实例换模式时重启，排障恢复系统代理", async (t) => {
  const accountId = "acc_net_legacy";
  const opts = { accountId, headless: true };
  const freshDriver = await import("../src/index.mjs?network-restart");
  t.after(() => freshDriver.closeAllAccounts());
  await browser.openAccount(opts);
  const old = marker(accountId);
  delete old.network;
  writeFileSync(markerPath(accountId), JSON.stringify(old));

  const direct = await freshDriver.openAccount({ ...opts, network: "direct" });
  const current = marker(accountId);
  assert.equal(current.network, "direct");
  assert.notEqual(current.pid, old.pid);
  assert.throws(() => process.kill(old.pid, 0), { code: "ESRCH" });
  assert.ok(lastArgs().includes(directFlag));
  const sameMode = await freshDriver.openAccount({ ...opts, network: "direct" });
  assert.equal(marker(accountId).pid, current.pid);
  await direct.close();
  await sameMode.close();

  process.env.HIFABU_DOMESTIC_PROXY = "system";
  t.after(() => { delete process.env.HIFABU_DOMESTIC_PROXY; });
  const system = await freshDriver.openAccount({ ...opts, network: "direct" });
  assert.equal(marker(accountId).network, "system");
  assert.notEqual(marker(accountId).pid, current.pid);
  assert.throws(() => process.kill(current.pid, 0), { code: "ESRCH" });
  assert.ok(!lastArgs().includes(directFlag));
  await system.close();
});

test("ACC-net-02/05: Chrome 导航错误和加载超时归为 network_unreachable", async (t) => {
  const accountId = "acc_net_failures";
  t.after(() => browser.closeAccount(accountId));
  const tab = await browser.openAccount({ accountId, network: "direct", platformLabel: "抖音", headless: true });
  for (const code of [
    "ERR_PROXY_CONNECTION_FAILED", "ERR_PROXY_CERTIFICATE_INVALID", "ERR_TUNNEL_CONNECTION_FAILED",
    "ERR_TIMED_OUT", "ERR_CONNECTION_REFUSED", "ERR_CONNECTION_RESET", "ERR_NAME_NOT_RESOLVED",
    "ERR_INTERNET_DISCONNECTED", "ERR_ADDRESS_UNREACHABLE",
  ]) {
    const url = `${local}?navError=net::${code}`;
    await assert.rejects(tab.goto(url), (err) => {
      assert.equal(err.code, "network_unreachable");
      assert.ok(err.message.includes(`抖音：打不开 ${url}：net::${code}`));
      assert.equal(err.message.includes("Hifabu 已让它直连"), /PROXY_|TUNNEL_/.test(code));
      return true;
    });
  }
  await assert.rejects(tab.goto(local, { timeout: 50 }), {
    code: "network_unreachable", message: `抖音：打不开 ${local}，网络不通或很慢`,
  });
  await assert.rejects(tab.goto(local, { timeout: 50, waitUntil: "domcontentloaded" }), {
    code: "network_unreachable", message: `抖音：打不开 ${local}，网络不通或很慢`,
  });
  const domReady = `${local}?domReady`;
  await assert.rejects(tab.goto(domReady, { timeout: 150 }), {
    code: "network_unreachable", message: `抖音：等不到页面加载（${domReady}）`,
  });
  await tab.goto(domReady, { timeout: 150, waitUntil: "domcontentloaded" });
  await assert.rejects(tab.goto(`${local}?navError=net::ERR_ABORTED`), { name: "Error" });
});
