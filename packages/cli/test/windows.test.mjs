import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { findChrome } from "../../driver-browser/src/index.mjs";
import { serviceEnvVars } from "../src/service.mjs";

const cli = fileURLToPath(new URL("../src/vk.mjs", import.meta.url));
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
