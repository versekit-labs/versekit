import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { chromeArgs, chromeUserAgent, closeAccount, findChrome, openAccount } from "../src/index.mjs";

test("ACC-win-11：按 Windows 文件版本和 macOS 应用包生成 Chrome UA，重启时重新读取", (t) => {
  let installedVersion = "149.0.7600.12";
  const probe = t.mock.method(childProcess, "execFileSync", () => installedVersion);
  syncBuiltinESMExports();
  t.after(() => {
    probe.mock.restore();
    syncBuiltinESMExports();
  });
  const chrome = process.execPath;
  const windows = () => chromeUserAgent({ chrome, platform: "win32" });
  const launchUA = () => chromeArgs({ port: 9400, profile: "fixture", headless: true, userAgent: windows() })
    .find((arg) => arg.startsWith("--user-agent="));

  assert.match(launchUA(), /Windows NT 10\.0; Win64; x64.*Chrome\/149\.0\.0\.0/);
  const [program, args, options] = probe.mock.calls[0].arguments;
  assert.match(program, /[\\/]powershell\.exe$/i);
  assert.match(args.at(-1), /FileVersionInfo.*ProductVersion/);
  assert.equal(options.env.VK_CHROME_VERSION_PATH, chrome);
  assert.equal(options.windowsHide, true);

  installedVersion = "150.0.7612.8";
  assert.match(launchUA(), /Windows NT 10\.0; Win64; x64.*Chrome\/150\.0\.0\.0/);
  assert.match(chromeUserAgent({ chrome, platform: "darwin" }), /Macintosh; Intel Mac OS X.*Chrome\/150\.0\.0\.0/);
  const [plutil, plistArgs] = probe.mock.calls[2].arguments;
  assert.equal(plutil, "/usr/bin/plutil");
  assert.deepEqual(plistArgs.slice(0, 3), ["-extract", "CFBundleShortVersionString", "raw"]);
  assert.equal(basename(plistArgs[3]), "Info.plist");

  const log = t.mock.method(console, "error", () => {});
  installedVersion = "unknown";
  assert.throws(() => windows(), { code: "chrome_version_unavailable", message: /有效的 Chrome 版本号/ });
  assert.match(log.mock.calls[0].arguments[0], /chrome_version_unavailable.*有效的 Chrome 版本号/);
});

const chrome = process.env.HIFABU_TEST_CHROME_BIN ?? findChrome();
test("ACC-win-11：真 Chrome 的后台和可见窗口向本地页面报告相同的 UA 和 Client Hints", {
  skip: !chrome ? "需要 Chrome/Chromium" : process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
    ? "可见窗口需要图形会话"
    : false,
  timeout: 120_000,
}, async () => {
  const home = mkdtempSync(join(tmpdir(), "vk-chrome-ua-"));
  process.env.HIFABU_HOME = home;
  process.env.HIFABU_CHROME_BIN = chrome;
  process.env.HIFABU_TEST_CHROME_ARGS = JSON.stringify([
    "--disable-background-networking",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    "--no-proxy-server",
  ]);

  const requests = new Map();
  const server = createServer((req, res) => {
    if (req.url !== "/favicon.ico") requests.set(req.url, req.headers);
    res.setHeader("content-type", "text/html");
    res.end("<!doctype html><title>Browser identity</title>");
  });
  const accountId = "acc_ua_comparison";
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = `http://127.0.0.1:${server.address().port}`;
    const readIdentity = async (headless, path) => {
      const tab = await openAccount({ accountId, headless, network: "direct", url: origin + path });
      const identity = await tab.eval("({ ua: navigator.userAgent, hints: navigator.userAgentData.toJSON() })");
      const headers = requests.get(path);
      assert.equal(headers["user-agent"], identity.ua);
      assert.equal(headers["sec-ch-ua-platform"], JSON.stringify(identity.hints.platform));
      const chromium = identity.hints.brands.find(({ brand }) => brand === "Chromium");
      assert.equal(chromium?.version, /Chrome\/(\d+)/.exec(identity.ua)?.[1]);
      return identity;
    };

    const visible = await readIdentity(false, "/visible");
    assert.equal(await closeAccount(accountId), true);
    const background = await readIdentity(true, "/background");
    assert.deepEqual(background, visible);
    assert.equal(background.ua, chromeUserAgent());
    assert.match(background.ua, / Chrome\/\d+\.0\.0\.0 /);
  } finally {
    try {
      await closeAccount(accountId);
    } finally {
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
});
