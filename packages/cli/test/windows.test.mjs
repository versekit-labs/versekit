import assert from "node:assert/strict";
import childProcess, { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { findChrome } from "../../driver-browser/src/index.mjs";
import { serviceEnvVars } from "../src/service.mjs";

const cli = fileURLToPath(new URL("../src/hifabu.mjs", import.meta.url));
const windowsOnly = process.platform !== "win32" && "exercises Windows native IPC and executables";
const exec = promisify(execFile);

test("ACC-win-01: Windows serves /today and runs doctor with native executables", { skip: windowsOnly, timeout: 75_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "vk-win-"));
  const bin = join(home, "test bin");
  mkdirSync(bin);
  const biliup = join(bin, "biliup.exe");
  copyFileSync(process.execPath, biliup);
  const env = {
    ...process.env,
    HIFABU_HOME: home,
    HIFABU_PREFIX: join(home, "install"),
    HIFABU_CHROME_BIN: "",
    HIFABU_BILIUP_BIN: "",
    PATH: [bin, process.env.PATH].join(delimiter),
  };
  assert.deepEqual(serviceEnvVars({ HIFABU_PREFIX: env.HIFABU_PREFIX, Path: bin }).PATH.split(delimiter),
    [join(env.HIFABU_PREFIX, "bin"), dirname(process.execPath), bin]);
  const run = async (...args) => {
    const { stdout } = await exec(process.execPath, [cli, ...args], { env, windowsHide: true, timeout: 20_000 });
    return JSON.parse(stdout);
  };
  let serve;
  let closed;
  let log = "";
  try {
    await run("init");
    serve = spawn(process.execPath, [cli, "serve", "--offline", "--port", "0"], { env, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    closed = once(serve, "close");
    serve.stderr.setEncoding("utf8");
    serve.stderr.on("data", (chunk) => { log += chunk; });
    const readyPath = join(home, ".local", "state", "versekit", "daemon.json");
    let port;
    const deadline = Date.now() + 20_000;
    while (!port && Date.now() < deadline && serve.exitCode === null) {
      try { port = JSON.parse(readFileSync(readyPath, "utf8")).port; }
      catch (err) { if (err.code !== "ENOENT") throw err; }
      if (!port) await sleep(50);
    }
    assert.ok(port, log);
    const response = await fetch(`http://127.0.0.1:${port}/today`, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    await response.body.cancel();
    assert.equal((await run("bootstrap")).ok, true, "CLI reaches the dispatcher over the Windows named pipe");

    const doctor = await run("doctor");
    const checks = Object.fromEntries(doctor.checks.map((check) => [check.id, check]));
    assert.equal(checks.node.ok, true);
    assert.equal(checks.chrome.ok, Boolean(findChrome()));
    assert.equal(checks.biliup.detail, biliup);
    assert.equal(checks.biliup.ok, true);
    assert.equal(checks.daemon.ok, true);
    rmSync(biliup);
    assert.equal((await run("doctor")).checks.find(({ id }) => id === "biliup").ok, false);
  } finally {
    serve?.kill();
    await closed;
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("ACC-win-01: Windows Chrome connects to CDP and closes its process tree", {
  skip: windowsOnly || (!findChrome() && "requires an installed Chrome"),
  timeout: 60_000,
}, async () => {
  const profile = mkdtempSync(join(tmpdir(), "vk-win Chrome 测试-"));
  const { accountProfile, chromeUserDataDirOnPort, openAccount, closeAccount, DEFAULT_ACCOUNT } = await import("../../driver-browser/src/index.mjs");
  const powerShell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const chromeProcesses = () => execFileSync(powerShell, ["-NoProfile", "-NonInteractive", "-Command",
    "Get-CimInstance Win32_Process -Filter \"Name = 'chrome.exe'\" | ForEach-Object { @($_.ProcessId, $_.ParentProcessId) -join ' ' }",
  ], { encoding: "utf8", windowsHide: true, timeout: 5000 }).trim().split(/\r?\n/).filter(Boolean)
    .map((row) => row.trim().split(/\s+/).map(Number));
  const env = {
    HIFABU_CHROME_PROFILE: profile,
    HIFABU_CHROME_BIN: findChrome(),
    HIFABU_TEST_CHROME_ARGS: JSON.stringify([
      "--disable-background-networking", "--disable-component-update",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    ]),
  };
  for (const [key, value] of Object.entries(env)) process.env[key] = value;
  try {
    const tab = await openAccount({ accountId: DEFAULT_ACCOUNT, url: "about:blank", headless: true });
    assert.equal(await tab.eval("document.readyState"), "complete");
    assert.equal(chromeUserDataDirOnPort(tab.port), profile);
    const { pid } = JSON.parse(readFileSync(join(accountProfile(DEFAULT_ACCOUNT), ".vk-driver.json"), "utf8"));
    const rows = chromeProcesses();
    const tree = new Set([pid]);
    for (const parent of tree) for (const [child, ppid] of rows) if (ppid === parent) tree.add(child);
    assert.ok(tree.size > 1, "Chrome started child processes");
    assert.equal(await closeAccount(DEFAULT_ACCOUNT), true);
    assert.deepEqual(chromeProcesses().filter(([candidate]) => tree.has(candidate)), []);
  } finally {
    await closeAccount(DEFAULT_ACCOUNT);
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("ACC-win-07: Windows reconnects to the exact profile after Chrome hands off", {
  skip: windowsOnly, timeout: 100_000,
}, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "vk-win 接回 Chrome-"));
  const fixture = fileURLToPath(new URL("../../driver-browser/test/fixtures/fake-chrome.mjs", import.meta.url));
  const env = {
    VK_HOME: home, HIFABU_HOME: home, HIFABU_CHROME_BIN: fixture, HIFABU_CHROME_PROFILE: "",
    HIFABU_TEST_CHROME_ARGS: "[]", HIFABU_DOMESTIC_PROXY: "",
  };
  const previousEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const driver = await import("../../driver-browser/src/index.mjs?windows-handoff");
  t.after(async () => {
    await driver.closeAllAccounts();
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });

  const localPage = "http://127.0.0.1:12345/login?domReady";
  const markerPath = (id) => join(driver.accountProfile(id), ".vk-driver.json");
  const marker = (id) => JSON.parse(readFileSync(markerPath(id), "utf8"));
  const freePort = async () => {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address();
    await new Promise((resolve) => server.close(resolve));
    return port;
  };
  const runningChrome = async (t, id, port, ...flags) => {
    mkdirSync(driver.accountProfile(id), { recursive: true });
    const args = [fixture, `--user-data-dir=${driver.accountProfile(id)}`, ...flags];
    if (port) args.push(`--remote-debugging-port=${port}`);
    const child = spawn(process.execPath, args, { windowsHide: true, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const closed = once(child, "close");
    t.after(async () => {
      child.kill();
      await closed;
    });
    await once(child, "message", { signal: AbortSignal.timeout(10_000) });
    return child;
  };
  const handOffTo = (t, pid) => {
    process.env.FAKE_CHROME_EXISTING_PID = String(pid);
    t.after(() => { delete process.env.FAKE_CHROME_EXISTING_PID; });
  };

  await t.test("missing marker: reuses visible Chrome and writes its actual port and PID", async (t) => {
    const accountId = "acc_win_reconnect";
    const port = await freePort();
    const old = await runningChrome(t, accountId, port, "--no-proxy-server");
    handOffTo(t, old.pid);
    assert.equal(existsSync(markerPath(accountId)), false);
    const tab = await driver.openAccount({ accountId, network: "direct", url: localPage, loginWindow: true });
    assert.equal(tab.port, port);
    assert.deepEqual(
      { pid: marker(accountId).pid, headless: marker(accountId).headless, network: marker(accountId).network },
      { pid: old.pid, headless: false, network: "direct" },
    );
    await tab.close();
    assert.equal(await driver.closeAccount(accountId), true);
  });

  for (const [reason, flags] of [
    ["headless", ["--headless=new"]],
    ["different network", ["--no-proxy-server"]],
    ["unknown network", ["--proxy-server=http://127.0.0.1:1"]],
  ]) {
    await t.test(`${reason}: closes the verified window before relaunching`, async (t) => {
      const accountId = "acc_win_relaunch";
      const old = await runningChrome(t, accountId, await freePort(), ...flags);
      handOffTo(t, old.pid);
      const tab = await driver.openAccount({ accountId, url: localPage, loginWindow: true });
      assert.equal(old.exitCode, 0);
      assert.notEqual(marker(accountId).pid, old.pid);
      assert.equal(marker(accountId).network, "system");
      assert.equal(marker(accountId).headless, false);
      await tab.close();
      assert.equal(await driver.closeAccount(accountId), true);
    });
  }

  for (const foreignListener of [false, true]) {
    await t.test(foreignListener ? "another profile owns the advertised port" : "no debugging port", async (t) => {
      const accountId = "acc_win_unverified";
      const port = foreignListener ? await freePort() : null;
      const other = port ? await runningChrome(t, `${accountId}-other`, port) : null;
      const old = await runningChrome(t, accountId, port, "--fake-no-listener");
      handOffTo(t, old.pid);
      await assert.rejects(driver.openAccount({ accountId, url: localPage }), /这个账号的浏览器窗口还开着，请关掉它再试/);
      assert.equal(old.exitCode, null);
      if (other) assert.equal(other.exitCode, null);
      assert.equal(existsSync(markerPath(accountId)), false);
    });
  }

  await t.test("failed listener lookup preserves a valid marker during close, orphan scan and startup", async (t) => {
    const accountId = "acc_win_lookup";
    const port = await freePort();
    const old = await runningChrome(t, accountId, port);
    handOffTo(t, old.pid);
    const saved = JSON.stringify({ accountId, port, pid: old.pid, network: "system" });
    writeFileSync(markerPath(accountId), saved);
    const nativeExecFileSync = execFileSync;
    const mockedExec = t.mock.method(childProcess, "execFileSync", (file, ...args) => {
      if (file.toLowerCase().endsWith("\\netstat.exe")) {
        throw Object.assign(new Error("netstat 查询超时"), { code: "ETIMEDOUT" });
      }
      return nativeExecFileSync(file, ...args);
    });
    syncBuiltinESMExports();
    try {
      assert.equal(driver.chromeUserDataDirOnPort(port), null);
      assert.equal(await driver.closeAccount(accountId), false);
      assert.ok(!(await driver.adoptOrphanAccounts()).includes(accountId));
      await assert.rejects(driver.openAccount({ accountId, url: localPage }), /请关掉它再试/);
      assert.equal(readFileSync(markerPath(accountId), "utf8"), saved);
      assert.equal(old.exitCode, null);
    } finally {
      mockedExec.mock.restore();
      syncBuiltinESMExports();
    }
    assert.ok((await driver.adoptOrphanAccounts()).includes(accountId));
    assert.equal(await driver.closeAccount(accountId), true);
  });
});
