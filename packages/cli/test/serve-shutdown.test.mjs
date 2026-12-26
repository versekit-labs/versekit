// ACC-test-cleanup-01 (b)：`hifabu serve` 收到 SIGTERM / SIGINT 时，先把自己管着的账号 Chrome 关掉再退出。
// Chrome 是 detached 起的，守护进程一退就成孤儿——这条测试用假 Chrome 钉住「退出即关」。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const VK = fileURLToPath(new URL("../src/hifabu.mjs", import.meta.url));
const FAKE_CHROME = fileURLToPath(new URL("../../driver-browser/test/fixtures/fake-chrome.mjs", import.meta.url));
const START_FAKE_BROWSER = "data:text/javascript," + encodeURIComponent(`
  import { openAccount } from ${JSON.stringify(new URL("../../driver-browser/src/index.mjs", import.meta.url).href)};
  await openAccount({ accountId: "acct_shutdown" });
`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(pred, what, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await pred();
    if (v) return v;
    await sleep(100);
  }
  assert.fail(`等不到：${what}`);
}

async function scenario(signal) {
  const home = mkdtempSync(join(tmpdir(), "vk-shut-"));
  const port = await freePort();
  const env = {
    ...process.env,
    HIFABU_HOME: home,
    HIFABU_CHROME_BIN: FAKE_CHROME,
    HIFABU_CDP_PORT: String(40000 + Math.floor(Math.random() * 15000)),
    HIFABU_NO_BROWSER: "",
  };
  delete env.HIFABU_CHROME_PROFILE;
  const init = spawn(process.execPath, [VK, "init"], { env, stdio: "ignore" });
  await new Promise((r) => init.on("close", r));
  const serve = spawn(process.execPath, ["--import", START_FAKE_BROWSER, VK, "serve", "--offline", "--port", String(port)], { env, stdio: "ignore" });
  const exited = new Promise((r) => serve.on("exit", (code, sig) => r({ code, sig })));
  const base = `http://127.0.0.1:${port}`;
  try {
    await until(async () => (await fetch(`${base}/api/bootstrap`).catch(() => null))?.ok, "守护进程起来");
    const chromePid = await until(() => {
      const ps = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
      const line = ps.split("\n").find((l) => l.includes("fake-chrome.mjs") && l.includes(`--user-data-dir=${home}`));
      return line ? Number(line.trim().split(/\s+/)[0]) : 0;
    }, "账号 Chrome 起来");
    assert.ok(alive(chromePid));
    serve.kill(signal);
    const r = await Promise.race([exited, sleep(20000).then(() => assert.fail("守护进程没有在 20 秒内退出"))]);
    assert.equal(r.code, 0, `收到 ${signal} 应当正常退出：${JSON.stringify(r)}`);
    await until(() => !alive(chromePid), `账号 Chrome(${chromePid}) 随守护进程关掉`, 5000);
  } finally {
    serve.kill("SIGKILL");
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const posixSignals = process.platform === "win32" && "requires POSIX SIGTERM/SIGINT delivery to a child process";
test("vk serve 收到 SIGTERM：先关账号 Chrome 再退出", { skip: posixSignals }, () => scenario("SIGTERM"));
test("vk serve 收到 SIGINT：先关账号 Chrome 再退出", { skip: posixSignals }, () => scenario("SIGINT"));

test("ACC-xhscol-01 vk serve --offline 启动时取消旧的小红书采集", async () => {
  const home = mkdtempSync(join(tmpdir(), "vk-xhs-upgrade-"));
  const env = { ...process.env, HIFABU_HOME: home, VK_HOME: home };
  let db;
  let serve;
  let exited;
  try {
    execFileSync(process.execPath, [VK, "init"], { env, stdio: "ignore" });
    db = new DatabaseSync(join(home, ".local", "state", "versekit", "vk.db"));
    db.exec(`INSERT INTO work (id, title, asset_path, created_at)
               VALUES ('w1', '旧作品', '/tmp/a.mp4', 1);
             INSERT INTO account (id, platform, handle, created_at)
               VALUES ('a1', 'xiaohongshu', '@xhs', 1), ('a2', 'tiktok', '@tiktok', 1);
             INSERT INTO publish (id, work_id, account_id, state, created_at, updated_at)
               VALUES ('p1', 'w1', 'a1', 'published', 1, 1), ('p2', 'w1', 'a2', 'published', 1, 1);
             INSERT INTO run (id, kind, target_type, target_id, created_at)
               VALUES ('r1', 'collect', 'publish', 'p1', 1), ('r2', 'collect', 'publish', 'p2', 1);`);

    const port = await freePort();
    serve = spawn(process.execPath, [VK, "serve", "--offline", "--port", String(port)], { env, stdio: "ignore" });
    exited = new Promise((r) => serve.once("close", r));
    const url = `http://127.0.0.1:${port}/api/bootstrap`;
    await until(async () => (await fetch(url).catch(() => null))?.ok, "离线守护进程起来");

    const states = db.prepare("SELECT state FROM run ORDER BY id").all().map(({ state }) => state);
    assert.deepEqual(states, ["canceled", "queued"]);
  } finally {
    serve?.kill("SIGTERM");
    await exited;
    db?.close();
    rmSync(home, { recursive: true, force: true });
  }
});
