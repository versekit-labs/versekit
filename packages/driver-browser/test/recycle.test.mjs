// #91 账号 Chrome 回收：用假 Chrome 验证「退出即关」「接管孤儿」「用户页面不强关」「池上限」。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";

const HOME = mkdtempSync(join(tmpdir(), "vk-recycle-"));
process.env.HIFABU_HOME = HOME;
process.env.HIFABU_CHROME_BIN = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-chrome.mjs");
// accountPort() 在 [基准, 65000) 里按账号哈希取端口；基准随机落在 40000–55000，与 isolation（20000–40000）错开，减少并行文件撞端口。
process.env.HIFABU_CDP_PORT = String(40000 + Math.floor(Math.random() * 15000));
process.env.HIFABU_BROWSER_POOL = "2";
process.env.HIFABU_BROWSER_IDLE_MS = "400";
delete process.env.HIFABU_CHROME_PROFILE;

const d = await import("../src/index.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** 向内核要一个此刻空闲的端口。 */
const freePort = () =>
  new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
/** 等假 Chrome 真的在监听（取代固定 sleep：全量并行时 node 冷启动可能很慢）。 */
async function waitUp(port, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(Math.max(1, end - Date.now())) });
      await r.body?.cancel();
      if (r.ok) return;
    } catch {}
    await sleep(50);
  }
  throw new Error(`端口 ${port} 上的假 Chrome 在 ${timeoutMs}ms 内没起来`);
}
/** 轮询直到 cond() 为真，超时则返回最后一次结果。 */
async function until(cond, timeoutMs = 10000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await cond()) return true;
    await sleep(50);
  }
  return cond();
}
const pidOf = async (id) => {
  const t = await d.openAccount({ accountId: id });
  await t.close();
  return t;
};

test("idleCloseMs 读环境变量，非法值回落 10 分钟", () => {
  assert.equal(d.idleCloseMs("250"), 250);
  assert.equal(d.idleCloseMs("abc"), 600000);
  assert.equal(d.idleCloseMs(null), 600000);
});

test("ACC-browser-mem-01：closeAllAccounts 关掉所有账号 Chrome", async () => {
  const { readFileSync } = await import("node:fs");
  process.env.HIFABU_BROWSER_IDLE_MS = "60000";
  await pidOf("acc_a");
  await pidOf("acc_b");
  const pids = ["acc_a", "acc_b"].map((id) => JSON.parse(readFileSync(join(d.accountProfile(id), ".vk-driver.json"), "utf8")).pid);
  assert.ok(pids.every(alive));
  assert.equal(await d.closeAllAccounts(), 2);
  await until(() => pids.every((p) => !alive(p)));
  assert.ok(pids.every((p) => !alive(p)), "进程应已退出");
  process.env.HIFABU_BROWSER_IDLE_MS = "400";
});

test("ACC-browser-mem-04：池上限 2，第 3 个排队不报错", async () => {
  process.env.HIFABU_BROWSER_IDLE_MS = "60000";
  const tabs = [];
  for (const id of ["acc_p1", "acc_p2"]) tabs.push(await d.openAccount({ accountId: id }));
  let third = null;
  const p = d.openAccount({ accountId: "acc_p3" }).then((t) => (third = t));
  assert.equal(await until(() => third !== null, 1500), false, "池满时应排队");
  await d.closeAccount("acc_p1"); // 释放槽位
  await p;
  assert.ok(third, "槽位释放后第 3 个应拿到实例");
  await d.closeAllAccounts();
  process.env.HIFABU_BROWSER_IDLE_MS = "400";
});

test("ACC-browser-mem-02：接管孤儿，空白的空闲后被关；有用户页面的不强关", async () => {
  const { spawn } = await import("node:child_process");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const start = (id, port, pages) => {
    const profile = d.accountProfile(id);
    mkdirSync(profile, { recursive: true });
    const child = spawn(process.execPath, [process.env.HIFABU_CHROME_BIN, `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, FAKE_CHROME_PAGES: JSON.stringify(pages) },
    });
    child.unref();
    writeFileSync(join(profile, ".vk-driver.json"), JSON.stringify({ accountId: id, port, pid: child.pid, headless: false }));
    return child.pid;
  };
  const [portBlank, portBusy] = [await freePort(), await freePort()];
  const blank = start("acc_orphan_blank", portBlank, ["about:blank"]);
  const busy = start("acc_orphan_busy", portBusy, ["https://passport.bilibili.com/login"]);
  await Promise.all([waitUp(portBlank), waitUp(portBusy)]);

  const adopted = await d.adoptOrphanAccounts();
  assert.deepEqual(adopted.sort(), ["acc_orphan_blank", "acc_orphan_busy"]);

  assert.ok(await until(() => !alive(blank), 15000), "空白孤儿空闲后应被关");
  assert.equal(await until(() => !alive(busy), 1000), false, "有用户页面的窗口不能被强关");

  await d.closeAllAccounts(); // 退出时一并收掉
  await until(() => !alive(busy));
  assert.ok(!alive(busy));
});

test("closeLoginWindow：无头/未知账号不动，有头账号延时后关闭", async (t) => {
  const accountId = "acc_login";
  const log = join(HOME, "close-login-cdp.jsonl");
  const previousIdle = process.env.HIFABU_BROWSER_IDLE_MS;
  process.env.HIFABU_BROWSER_IDLE_MS = "60000";
  process.env.FAKE_CHROME_CDP_LOG = log;
  t.after(async () => {
    delete process.env.FAKE_CHROME_CDP_LOG;
    process.env.HIFABU_BROWSER_IDLE_MS = previousIdle;
    await d.closeAllAccounts();
  });
  assert.equal(await d.closeLoginWindow("acc_nobody"), false);
  await d.openAccount({ accountId, headless: false });
  const { pid, port } = JSON.parse(readFileSync(join(d.accountProfile(accountId), ".vk-driver.json"), "utf8"));
  assert.equal(await d.closeLoginWindow(accountId, { delayMs: 50 }), true);
  const closed = await until(() => !d.hasLiveBrowser(accountId) && !alive(pid), 30_000);
  if (!closed) {
    assert.fail(`假 Chrome 未退出（PID ${pid}，端口 ${port}，alive=${alive(pid)}）；CDP: ${readFileSync(log, "utf8")}`);
  }
});

test("#1203：Windows 可见 Chrome 先开新页，再关启动空白页", {
  skip: process.platform !== "win32" ? "只修复 Windows 可见窗口" : false,
}, async (t) => {
  const previousIdle = process.env.HIFABU_BROWSER_IDLE_MS;
  process.env.HIFABU_BROWSER_IDLE_MS = "60000";
  process.env.FAKE_CHROME_EXIT_ON_LAST_TAB = "1";
  t.after(async () => {
    process.env.HIFABU_BROWSER_IDLE_MS = previousIdle;
    delete process.env.FAKE_CHROME_EXIT_ON_LAST_TAB;
    delete process.env.FAKE_CHROME_FAIL_FIRST_NEW_TAB;
    await d.closeAllAccounts();
  });
  const pageIds = async (port) => {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`);
    assert.equal(response.status, 200);
    const targets = await response.json();
    return targets.filter(({ type }) => type === "page").map(({ id }) => id).sort();
  };

  const single = await d.openAccount({ accountId: "acc_win_single" });
  assert.deepEqual(await pageIds(single.port), ["t1"]);
  await single.close();

  const accountId = "acc_win_concurrent";
  const [first, second] = await Promise.all([
    d.openAccount({ accountId }),
    d.openAccount({ accountId }),
  ]);
  assert.equal(first.port, second.port);
  assert.deepEqual(await pageIds(first.port), ["t1", "t2"]);
  await first.close();
  assert.equal((await pageIds(second.port)).length, 1);
  assert.equal(await second.url(), "loading");
  await second.close();

  const failingId = "acc_win_new_tab_failure";
  process.env.FAKE_CHROME_FAIL_FIRST_NEW_TAB = "1";
  await assert.rejects(d.openAccount({ accountId: failingId }), /开新 tab 失败：HTTP 500/);
  const { port } = JSON.parse(readFileSync(join(d.accountProfile(failingId), ".vk-driver.json"), "utf8"));
  assert.deepEqual(await pageIds(port), ["0"]);
  const later = await d.openAccount({ accountId: failingId });
  assert.equal(later.port, port);
  assert.deepEqual(await pageIds(port), ["t1"]);
});

test("ACC-data-04：采集复用有头实例，后台建标签，且只关自己的标签", async (t) => {
  const log = join(HOME, "background-cdp.jsonl");
  process.env.FAKE_CHROME_CDP_LOG = log;
  t.after(async () => {
    delete process.env.FAKE_CHROME_CDP_LOG;
    await d.closeAllAccounts();
  });

  const accountId = "acc_background";
  const login = await d.openAccount({ accountId });
  const list = await d.openAccount({ accountId, background: true });
  assert.equal(list.port, login.port);
  await list.close();
  assert.equal(await login.url(), "loading");

  const commands = readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(commands.filter(({ method }) => method === "Target.createTarget"), [
    { target: "/devtools/browser/x", method: "Target.createTarget", params: { url: "about:blank", background: true } },
  ]);
  assert.deepEqual(commands.filter(({ method }) => method?.includes("Focus") || method === "Page.bringToFront").map(({ target }) => target), ["/devtools/page/t1", "/devtools/page/t1"]);
  assert.ok(commands.some(({ target }) => target === "/json/close/background-tab"));
  assert.ok(commands.every(({ target, method }) => target !== "/json/close/t1" && method !== "Browser.close"));
});

test("ACC-data-04：采集拉起的新实例两分钟空闲回收", async (t) => {
  const previous = process.env.HIFABU_BROWSER_IDLE_MS;
  delete process.env.HIFABU_BROWSER_IDLE_MS;
  t.after(async () => {
    if (previous !== undefined) process.env.HIFABU_BROWSER_IDLE_MS = previous;
    await d.closeAllAccounts();
  });
  const collected = await d.openAccount({ accountId: "acc_collect_idle", background: true });
  const normal = await d.openAccount({ accountId: "acc_normal_idle", headless: true });
  const timers = t.mock.method(globalThis, "setTimeout");
  await collected.close();
  await normal.close();
  const idleTimers = timers.mock.calls.map(({ arguments: [, ms] }) => ms).filter((ms) => ms >= 120e3);
  assert.deepEqual(idleTimers, [120e3, 600e3]);
});

test("ACC-xhs-geo-01 假 CDP 只拒绝创作平台的地理位置权限，然后导航", async (t) => {
  const log = join(HOME, "permission-cdp.jsonl");
  process.env.FAKE_CHROME_CDP_LOG = log;
  t.after(async () => {
    delete process.env.FAKE_CHROME_CDP_LOG;
    await d.closeAllAccounts();
  });
  const tab = await d.openAccount({ accountId: "acc_geo" });
  const origin = "https://creator.xiaohongshu.com";
  await tab.setPermission(origin, "geolocation", "denied");
  await tab.goto("about:blank", { waitUntil: "commit" });
  const commands = readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(commands.filter(({ method }) => method?.startsWith("Browser.") || method === "Page.navigate").map(({ method, params }) => [method, params]), [
    ["Browser.setPermission", { origin, permission: { name: "geolocation" }, setting: "denied" }],
    ["Page.navigate", { url: "about:blank" }],
  ]);
});
