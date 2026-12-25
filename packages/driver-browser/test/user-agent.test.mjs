import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { chromeArgs, chromeUserAgent, closeAccount, findChrome, openAccount } from "../src/index.mjs";

test("ACC-win-11：按 Windows 文件版本和 macOS 应用包生成 Chrome UA，重启时重新读取", (t) => {
  const home = mkdtempSync(join(tmpdir(), "vk-chrome-metadata-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const contents = join(home, "Google Chrome.app", "Contents");
  mkdirSync(join(contents, "MacOS"), { recursive: true });
  const chrome = join(contents, "MacOS", "Chrome");
  const plist = join(contents, "Info.plist");
  writeFileSync(chrome, "stub");
  writeFileSync(plist, "stub");
  let installedVersion = "149.0.7600.12";
  const probe = t.mock.method(childProcess, "execFileSync", () => installedVersion);
  syncBuiltinESMExports();
  t.after(() => {
    probe.mock.restore();
    syncBuiltinESMExports();
  });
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
  assert.match(launchUA(), /Chrome\/149\.0\.0\.0/);
  assert.equal(probe.mock.callCount(), 1);
  utimesSync(chrome, 1, 1);
  assert.match(launchUA(), /Windows NT 10\.0; Win64; x64.*Chrome\/150\.0\.0\.0/);
  assert.match(chromeUserAgent({ chrome, platform: "darwin" }), /Macintosh; Intel Mac OS X.*Chrome\/150\.0\.0\.0/);
  const [plutil, plistArgs] = probe.mock.calls[2].arguments;
  assert.equal(plutil, "/usr/bin/plutil");
  assert.deepEqual(plistArgs.slice(0, 3), ["-extract", "CFBundleShortVersionString", "raw"]);
  assert.equal(basename(plistArgs[3]), "Info.plist");
  installedVersion = "151.0.7612.8";
  writeFileSync(plist, "updated bundle");
  assert.match(chromeUserAgent({ chrome, platform: "darwin" }), /Chrome\/151\.0\.0\.0/);

  const log = t.mock.method(console, "error", () => {});
  writeFileSync(chrome, "upgraded");
  installedVersion = "unknown";
  assert.throws(() => windows(), { code: "chrome_version_unavailable", message: /有效的 Chrome 版本号/ });
  assert.match(log.mock.calls[0].arguments[0], /chrome_version_unavailable.*有效的 Chrome 版本号/);
});

test("ACC-win-11：Linux Chrome 冷启动、版本缓存、升级与超时重试", {
  skip: process.platform === "win32" ? "假 Chrome 需要 POSIX 可执行文件" : false,
  timeout: 90_000,
}, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "vk-linux-chrome-version-"));
  const chrome = join(home, "chrome");
  const probes = join(home, "probes");
  const versionReady = join(home, "version-ready");
  const launch = join(home, "launch");
  const accountId = "acc_ua_cold_start";
  const previous = { HIFABU_HOME: process.env.HIFABU_HOME, HIFABU_CHROME_BIN: process.env.HIFABU_CHROME_BIN };
  process.env.HIFABU_HOME = home;
  process.env.HIFABU_CHROME_BIN = chrome;
  t.after(async () => {
    try {
      await closeAccount(accountId);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(home, { recursive: true, force: true });
    }
  });

  const cdpFixture = new URL("./fixtures/fake-chrome.mjs", import.meta.url).href;
  const writeChrome = (probe) => {
    writeFileSync(probes, "");
    writeFileSync(chrome, `#!/usr/bin/env node
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
if (process.argv[2] === "--version") {
  const attempt = readFileSync(${JSON.stringify(probes)}, "utf8").length + 1;
  appendFileSync(${JSON.stringify(probes)}, "1");
  const report = (version) => {
    writeFileSync(${JSON.stringify(versionReady)}, "");
    console.log(version);
  };
  ${probe}
} else {
  writeFileSync(${JSON.stringify(launch)}, JSON.stringify(process.argv.slice(2)));
  const port = process.argv.find((arg) => arg.startsWith("--remote-debugging-port=")).split("=")[1];
  console.error("DevTools listening on ws://127.0.0.1:" + port + "/devtools/browser/x");
  import(${JSON.stringify(cdpFixture)});
}
`, { mode: 0o700 });
  };
  const linux = process.platform === "linux";
  const syncUA = () => chromeUserAgent({ chrome, platform: "linux" });
  const startupUA = async () => {
    if (!linux) return syncUA();
    await openAccount({ accountId, headless: true });
    const args = JSON.parse(readFileSync(launch, "utf8"));
    assert.equal(await closeAccount(accountId), true);
    return args.find((arg) => arg.startsWith("--user-agent=")).split("=")[1];
  };

  writeChrome('setTimeout(() => report("Google Chrome 149.0.7600.12"), 5200);');
  if (linux) {
    const responsive = new Promise((resolve) => setTimeout(() => resolve(!existsSync(versionReady)), 200));
    const [userAgent, eventLoopRan] = await Promise.all([startupUA(), responsive]);
    assert.match(userAgent, /X11; Linux x86_64.*Chrome\/149\.0\.0\.0/);
    assert.equal(eventLoopRan, true);
  }
  assert.match(syncUA(), /X11; Linux x86_64.*Chrome\/149\.0\.0\.0/);
  assert.match(await startupUA(), /Chrome\/149\.0\.0\.0/);
  assert.equal(readFileSync(probes, "utf8"), "1");

  writeChrome('if (attempt === 1) setInterval(() => {}, 60_000); else console.log("Chromium 150.0.7612.8");');
  assert.match(await startupUA(), /Chrome\/150\.0\.0\.0/);
  assert.equal(readFileSync(probes, "utf8"), "11");

  writeChrome('setInterval(() => {}, 60_000);');
  const log = t.mock.method(console, "error", () => {});
  await assert.rejects(startupUA, { code: "chrome_version_unavailable", message: /无法读取 Chrome 版本.*(?:超时|ETIMEDOUT)/ });
  assert.equal(readFileSync(probes, "utf8"), "11");
  assert.match(log.mock.calls[0].arguments[0], /chrome_version_unavailable.*(?:超时|ETIMEDOUT)/);

  writeChrome('console.log("unknown");');
  await assert.rejects(startupUA, { code: "chrome_version_unavailable", message: /有效的 Chrome 版本号/ });
  assert.equal(readFileSync(probes, "utf8"), "1");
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
      if (process.platform === "win32" && !headless) {
        const res = await fetch(`http://127.0.0.1:${tab.port}/json/list`);
        assert.equal(res.status, 200);
        const targets = await res.json();
        assert.ok(targets.every(({ type, url }) => type !== "page" || !/^(about:blank|chrome:\/\/newtab\/?)?$/.test(url)),
          "可见窗口打开后不应留有启动空白页");
      }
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
