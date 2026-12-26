import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { detectManager, probe, renderWindowsTask } from "../src/service.mjs";
import { inspectRelease } from "../../core/src/update.mjs";

const exec = promisify(execFile);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const version = "98.0.0";
const commit = "a".repeat(40);

function release(script, advertised = script) {
  const manifest = JSON.stringify({ schema: "hifabu.release/1", version, commit, notes: "" });
  return {
    "/latest.json": JSON.stringify({ version, manifest: `${version}/manifest.json`, sha256: sha(manifest) }),
    [`/${version}/manifest.json`]: manifest,
    [`/${version}/SHA256SUMS`]: `${sha(manifest)}  manifest.json\n${sha(advertised)}  install.ps1\n`,
    [`/${version}/install.ps1`]: script,
  };
}

test("ACC-win-02 Windows task uses the current interactive account and restarts on failure", () => {
  assert.equal(detectManager({ HIFABU_SERVICE_MANAGER: "schtasks" }), "schtasks");
  if (process.platform === "win32") assert.equal(detectManager({}), "schtasks");
  const xml = renderWindowsTask({ user: "DOMAIN\\A&B", host: "C:\\Windows\\System32\\wscript.exe", launcher: "C:\\A & B\\启动.js" });
  assert.match(xml, /<LogonTrigger><UserId>DOMAIN\\A&amp;B<\/UserId><\/LogonTrigger>/);
  assert.match(xml, /<UserId>DOMAIN\\A&amp;B<\/UserId>\s*<LogonType>InteractiveToken<\/LogonType>\s*<RunLevel>LeastPrivilege<\/RunLevel>/);
  assert.match(xml, /<RestartOnFailure><Interval>PT1M<\/Interval><Count>255<\/Count><\/RestartOnFailure>/);
  for (const [tag, value] of Object.entries({
    ExecutionTimeLimit: "PT0S", DisallowStartIfOnBatteries: "false", StopIfGoingOnBatteries: "false", MultipleInstancesPolicy: "IgnoreNew",
  })) assert.ok(xml.includes(`<${tag}>${value}</${tag}>`));
  assert.ok(xml.includes("<Arguments>//B //NoLogo //E:JScript \"C:\\A &amp; B\\启动.js\"</Arguments>"));
});

test("ACC-win-02 update downloads and verifies install.ps1 for Windows", async () => {
  const script = "exit 0\r\n";
  const seen = [];
  let files = release(script);
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    seen.push(path);
    assert.ok(Object.hasOwn(files, path), path);
    return new Response(files[path]);
  };
  const options = { current: { version: "1.0.0" }, fetchImpl, env: { HIFABU_UPDATE_API: "http://127.0.0.1" } };
  assert.deepEqual(await (await inspectRelease(options)).downloadInstaller("win32"), Buffer.from(script));
  assert.deepEqual(seen, ["/latest.json", `/${version}/SHA256SUMS`, `/${version}/manifest.json`, `/${version}/install.ps1`]);
  files = release("exit 1\r\n", script);
  const tampered = await inspectRelease(options);
  await assert.rejects(tampered.downloadInstaller("win32"), /install\.ps1 的 SHA-256 校验不通过/);
});

const windowsCI = process.platform === "win32" && process.env.HIFABU_TEST_WINDOWS_SERVICE === "1";
const root = fileURLToPath(new URL("../../../", import.meta.url));
const alive = (pid) => {
  try { process.kill(pid, 0); return true; }
  catch (err) { if (err.code === "ESRCH") return false; throw err; }
};

async function until(check, message, timeout = 12000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(150);
  }
  assert.fail(message);
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return server.address().port;
}

function close(server) {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(resolve));
}

function copyTree(source, dest) {
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(dest, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else copyFileSync(from, to);
  }
}

test("ACC-win-02 real Windows task lifecycle, Chrome shutdown and verified PowerShell update", {
  skip: windowsCI ? false : "requires an interactive Windows CI runner", timeout: 180000,
}, async (t) => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "hifabu service 测试-")));
  const prefix = join(home, "安装 Hifabu");
  const app = join(prefix, "app");
  const privateNode = join(prefix, "node", "node.exe");
  const cli = join(app, "packages", "cli", "src", "hifabu.mjs");
  const state = join(home, ".local", "state", "versekit");
  const marker = join(home, "installer-ran.txt");
  const cdpLog = join(home, "chrome-cdp.log");
  const browserPidFile = join(home, "chrome-pid.txt");
  const browser = join(home, "fake-chrome.mjs");
  const label = `com.hifabu.test.${randomUUID()}`;
  const portReservation = createServer();
  const port = await listen(portReservation);
  await close(portReservation);
  assert.notEqual(port, 8787);
  const browserReservation = createServer();
  const cdpPort = await listen(browserReservation);
  await close(browserReservation);

  let files;
  const requests = [];
  const downloads = createServer((req, res) => {
    requests.push(req.url);
    if (files?.[req.url] === undefined) { res.writeHead(404).end(); return; }
    res.end(files[req.url]);
  });
  const downloadsPort = await listen(downloads);
  const env = {
    ...process.env, VK_HOME: home, HIFABU_HOME: home, HIFABU_PREFIX: prefix, HIFABU_SERVICE_LABEL: label,
    HIFABU_SERVICE_MANAGER: "schtasks", HIFABU_UPDATE_API: `http://127.0.0.1:${downloadsPort}`,
    HIFABU_UPDATE_HEALTH_TIMEOUT_MS: "1800", HIFABU_OFFLINE: "1",
  };
  const service = async (...args) => {
    const { stdout } = await exec(privateNode, [cli, ...args], { env, windowsHide: true, cwd: home, timeout: 85000 });
    return JSON.parse(stdout);
  };
  const scheduler = (...args) => spawnSync("schtasks.exe", [...args, "/TN", label], { windowsHide: true, encoding: "utf8", timeout: 5000 });
  const userPath = async () => (await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Environment]::GetEnvironmentVariable('Path', 'User')"], { windowsHide: true })).stdout.trim();
  const entries = async () => (await userPath()).split(";").filter((entry) => entry.toLowerCase() === join(prefix, "bin").toLowerCase());
  let oldUserPath;
  try {
    oldUserPath = await userPath();
    mkdirSync(app, { recursive: true });
    mkdirSync(join(prefix, "node"));
    mkdirSync(join(prefix, "bin"));
    copyFileSync(process.execPath, privateNode);
    copyTree(join(root, "packages"), join(app, "packages"));
    copyFileSync(join(root, "package.json"), join(app, "package.json"));
    const browserSource = readFileSync(join(root, "packages", "driver-browser", "test", "fixtures", "fake-chrome.mjs"), "utf8");
    writeFileSync(browser, browserSource.replace(/^#![^\n]*\n/, () =>
      `(await import("node:fs")).writeFileSync(${JSON.stringify(browserPidFile)}, String(process.pid));\n`));
    writeFileSync(cli, readFileSync(cli, "utf8").replace('  const offline = has("--offline");', `
  const offline = has("--offline");
  process.env.NODE_TEST_CONTEXT = "child-v8";
  process.env.HIFABU_CHROME_BIN = ${JSON.stringify(browser)};
  process.env.HIFABU_CDP_PORT = "${cdpPort}";
  process.env.HIFABU_NO_BROWSER = "";
  process.env.FAKE_CHROME_CDP_LOG = ${JSON.stringify(cdpLog)};
  await (await import("../../driver-browser/src/index.mjs")).openAccount({ accountId: "acct_shutdown" });
`));
    await service("init");
    // Avoid racing the manually triggered update below.
    await exec(privateNode, [cli, "update", "--auto", "off"], { env, windowsHide: true });

    const started = await service("service", "install", "--port", String(port), "--offline");
    assert.ok(started.up && started.running && alive(started.pid));
    assert.equal(started.manager, "schtasks");
    assert.equal(scheduler("/Query").status, 0);
    assert.equal(await probe(port), 200);
    assert.equal((await service("service", "status")).pid, started.pid);
    assert.equal((await entries()).length, 1);
    const browserPid = Number(readFileSync(browserPidFile, "utf8"));
    assert.ok(browserPid > 0 && alive(browserPid));

    const stopped = await service("service", "stop");
    assert.equal(stopped.running, false);
    assert.equal(alive(started.pid), false);
    assert.equal(await probe(port), null);
    assert.equal(alive(browserPid), false);
    assert.match(readFileSync(cdpLog, "utf8"), /"method":"Browser.close"/);
    const resumed = await service("service", "start");
    assert.ok(resumed.running && resumed.reachable);
    const restarted = await service("service", "restart");
    assert.ok(restarted.running && restarted.reachable);
    assert.notEqual(restarted.pid, resumed.pid);

    const installed = await service("service", "install", "--port", String(port), "--offline");
    assert.ok(installed.up);
    assert.equal((await entries()).length, 1);
    const installer = `
$ErrorActionPreference = 'Stop'
if ($env:HIFABU_UPDATE -ne '1' -or $env:HIFABU_NO_OPEN -ne '1') { exit 12 }
$app = Join-Path $env:HIFABU_PREFIX 'app'
$prev = Join-Path $env:HIFABU_PREFIX 'app.prev'
$node = Join-Path $env:HIFABU_PREFIX 'node/node.exe'
$cli = Join-Path $app 'packages/cli/src/hifabu.mjs'
& $node $cli service stop
if ($LASTEXITCODE) { exit $LASTEXITCODE }
Move-Item -LiteralPath $app -Destination $prev
Copy-Item -LiteralPath $prev -Destination $app -Recurse
$pkgFile = Join-Path $app 'package.json'
$pkg = Get-Content -LiteralPath $pkgFile -Raw | ConvertFrom-Json
$pkg.version = '${version}'
$pkg | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $pkgFile -Encoding Ascii
Set-Content -LiteralPath (Join-Path $env:HIFABU_HOME 'installer-ran.txt') -Value 'PowerShell installer ran'
& $node $cli service install --offline --port $env:HIFABU_PORT
exit $LASTEXITCODE
`;
    const badInstaller = installer.replace("& $node $cli service install", `
$handlers = Join-Path $app 'packages/core/src/handlers.mjs'
$source = [IO.File]::ReadAllText($handlers)
$broken = $source.Replace('now: () => ({ ...store.statusSnapshot() }),', 'now: () => { throw new Error("broken health"); },')
if ($broken -eq $source) { exit 13 }
[IO.File]::WriteAllText($handlers, $broken)
& $node $cli service install`);
    files = release(badInstaller);
    const before = JSON.parse(readFileSync(join(app, "package.json"), "utf8")).version;
    await assert.rejects(service("update"), (err) => {
      const result = JSON.parse(err.stdout);
      assert.equal(result.rolledBack, true, JSON.stringify(result));
      assert.match(result.reason, /\/api\/now/);
      return err.code === 1;
    });
    assert.equal(JSON.parse(readFileSync(join(app, "package.json"), "utf8")).version, before);
    assert.equal(await probe(port, "/api/now"), 200);
    rmSync(marker);

    files = release(installer);
    // The daemon launches the updater, which must survive stopping that task.
    const upgraded = await service("update");
    assert.ok(upgraded.updated, JSON.stringify(upgraded));
    assert.equal(upgraded.version, version);
    assert.ok(requests.includes(`/${version}/install.ps1`));
    assert.ok(existsSync(marker));
    assert.ok(!existsSync(join(prefix, "app.prev")));
    assert.equal(await probe(port), 200);

    const removed = await service("service", "uninstall");
    assert.ok(removed.ok);
    assert.notEqual(scheduler("/Query").status, 0);
    assert.equal(await probe(port), null);
    assert.equal((await entries()).length, 0);
    assert.equal(await userPath(), oldUserPath);
    await until(() => !existsSync(prefix), "private Windows Node and program files were not deleted", 20000);
    assert.ok(existsSync(join(state, "vk.db")));
    t.diagnostic(`/today returned 200 on port ${port}; stop closed Chrome and daemon PID ${started.pid}; update rolled back and then installed ${version}; uninstall removed the task, PATH entry and program files and kept vk.db`);
  } catch (err) {
    if (err.stdout) t.diagnostic(err.stdout);
    if (err.stderr) t.diagnostic(err.stderr);
    const task = scheduler("/Query", "/V", "/FO", "LIST");
    if (task.status === 0) t.diagnostic(task.stdout);
    if (existsSync(prefix)) t.diagnostic(`Installation files: ${readdirSync(prefix).join(", ")}`);
    const log = join(state, "vk.log");
    if (existsSync(log)) t.diagnostic(readFileSync(log, "utf8").slice(-8000));
    throw err;
  } finally {
    if (existsSync(cli) && existsSync(privateNode) && scheduler("/Query").status === 0) {
      try { await service("service", "uninstall", "--service-only"); }
      catch { scheduler("/End"); scheduler("/Delete", "/F"); }
    }
    if (oldUserPath !== undefined && await userPath() !== oldUserPath) {
      await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "[Environment]::SetEnvironmentVariable('Path', $env:HIFABU_TEST_PREV_PATH, 'User')"], {
        windowsHide: true, env: { ...process.env, HIFABU_TEST_PREV_PATH: oldUserPath },
      });
    }
    await close(downloads);
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
