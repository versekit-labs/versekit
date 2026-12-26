import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { close, migrate } from "../../core/src/index.mjs";
import { daemonSocketAddress } from "../../core/src/daemon.mjs";

const cli = fileURLToPath(new URL("../src/hifabu.mjs", import.meta.url));
const png = ["offline-qr", "offline-qr-new"].map((name) =>
  readFileSync(new URL(`../../adapter-shipinhao/fixtures/${name}.png`, import.meta.url)).toString("base64"));

test("ACC-login-uni-02/03 --qr 在内存换码，追加验证后可以接着 --open", { timeout: 20e3 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "vk-qr-cli-"));
  process.env.HIFABU_HOME = home;
  const { socket, state } = migrate();
  let stage = 0;
  const requests = [];
  const verify = { mode: "qr", state: "failed", reason: "verification_required", note: "抖音要再验证一次。" };
  const response = () => ({ state: "waiting", mode: "qr", refreshed: stage === 1, qr: `data:image/png;base64,${png[stage === 1 ? 1 : 0]}` });
  const daemon = createServer((req, res) => {
    requests.push(req.url);
    if (req.url === "/api/accounts/acc_fixture/login/qr") res.end(JSON.stringify(response()));
    else if (req.url === "/api/accounts/acc_fixture/login/status") {
      res.end(JSON.stringify(stage < 2 ? response() : stage === 3 ? verify : { state: "ok", mode: "qr", persisted: true }));
    } else if (req.url === "/api/accounts/acc_fixture/login/open") {
      res.end(JSON.stringify({ opened: true, next: "已在发布机打开登录窗口，请继续这次验证。" }));
    } else res.writeHead(404).end();
  });
  daemon.listen(daemonSocketAddress(socket));
  await once(daemon, "listening");
  writeFileSync(join(state, "daemon.json"), JSON.stringify({ socket, pid: process.pid, offline: true }));
  const child = spawn(process.execPath, [cli, "account", "login", "acc_fixture", "--qr"], {
    env: { ...process.env, TMPDIR: home, TEMP: home, TMP: home }, stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "close");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    daemon.closeAllConnections();
    await new Promise((resolve) => daemon.close(resolve));
    close();
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const announced = Promise.withResolvers();
  const refreshed = Promise.withResolvers();
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
    const match = stderr.match(/扫码地址：(http:\/\/127\.0\.0\.1:\d+\/[\w-]+)\r?\n/);
    if (match) announced.resolve(match[1]);
    if (stderr.includes("二维码已换新")) refreshed.resolve();
  });

  const url = await Promise.race([announced.promise, exited.then(() => assert.fail(stderr + stdout))]);
  const first = await fetch(url);
  assert.equal(first.headers.get("cache-control"), "no-store");
  assert.ok((await first.text()).includes(png[0]));
  assert.equal((await fetch(new URL("/", url))).status, 404);
  stage = 1;
  await Promise.race([refreshed.promise, exited.then(() => assert.fail(stderr + stdout))]);
  assert.ok((await fetch(url).then((res) => res.text())).includes(png[1]));
  assert.equal(existsSync(join(home, "versekit-login")), false);
  stage = 2;
  assert.equal((await exited)[0], 0, stderr);
  assert.equal(JSON.parse(stdout).persisted, true);
  assert.equal(JSON.parse(stdout).qrPath, null);
  for (const image of png) assert.equal((stdout + stderr).includes(image), false);
  await assert.rejects(fetch(url));

  stage = 3;
  requests.length = 0;
  const login = (...args) => promisify(execFile)(process.execPath, [cli, "account", "login", "acc_fixture", ...args]);
  await assert.rejects(login("--qr"), ({ stdout }) => {
    assert.match(JSON.parse(stdout).error.message, /抖音要再验证一次.*\n继续验证：hifabu account login acc_fixture --open/);
    return true;
  });
  assert.equal(JSON.parse((await login("--open")).stdout).opened, true);
  assert.deepEqual(requests, ["qr", "status", "open"].map((action) => `/api/accounts/acc_fixture/login/${action}`));
});
