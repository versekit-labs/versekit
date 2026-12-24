// ACC-test-cleanup-01 (a)(c)：收尾工具只关「--user-data-dir 在登记的临时目录下」的进程，不碰别的；并会删目录。
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile, spawn } from "node:child_process";
import { cleanupNow, chromeUnder, stopFixtureUploader, trackDir } from "../../../scripts/ci/test-cleanup.mjs";

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(probe, message) {
  const deadline = Date.now() + 5000;
  do {
    if (probe()) return;
    await sleep(50);
  } while (Date.now() < deadline);
  assert.fail(message);
}

// Bypass the spawn registry so cleanup has to recognize the browser's profile.
const fakeChrome = (dir) => execFile(process.execPath, [
  "-e", "setInterval(()=>{},1000)", "--", `--user-data-dir=${dir}`,
], () => {});

test("mkdtemp 建的目录被自动登记；收尾时只关它下面的 Chrome、删目录", async () => {
  const mine = mkdtempSync(join(tmpdir(), "vk-cleanup-mine-"));
  const other = mkdtempSync(join(tmpdir(), "vk-cleanup-other-"));
  writeFileSync(join(mine, "x"), "1");
  // other 下的进程用来对照：chromeUnder([mine]) 不该看到它。
  const childMine = fakeChrome(join(mine, "state", "browser", "acc_1"));
  const childOther = fakeChrome(join(other, "profile"));
  try {
    await until(() => chromeUnder([mine, other]).length === 2, "等待两个 Chrome 进程可见");
    const found = chromeUnder([mine]).map((p) => p.pid);
    assert.deepEqual(found, [childMine.pid], "只认落在登记目录下的进程");
    assert.equal(chromeUnder([mine + "-x"]).length, 0, "前缀相同的兄弟目录不算");
    cleanupNow();
    assert.equal(existsSync(mine), false, "目录被删");
    await until(() => !alive(childMine.pid), "登记目录下的 Chrome 被关掉");
  } finally {
    childMine.kill("SIGKILL");
    childOther.kill("SIGKILL");
  }
});

test("trackDir 登记手工建的目录；未登记目录下的进程不会被 chromeUnder 看到", async () => {
  const stranger = mkdtempSync(join(tmpdir(), "vk-cleanup-stranger-"));
  const child = fakeChrome(join(stranger, "p"));
  try {
    await until(() => chromeUnder([stranger]).some(({ pid }) => pid === child.pid), "等待 Chrome 进程可见");
    const tracked = join(tmpdir(), "vk-cleanup-tracked");
    trackDir(tracked);
    assert.equal(chromeUnder([tracked]).length, 0);
    assert.deepEqual(chromeUnder([stranger]).map((p) => p.pid), [child.pid]);
  } finally {
    child.kill("SIGKILL");
  }
});

test("已退出子进程的 PID 被复用时，收尾不会结束新进程", async (t) => {
  const exited = spawn(process.execPath, ["-e", "process.exit(0)"]);
  await once(exited, "exit");
  // execFile is deliberately outside the spawn/fork registry.
  const replacement = execFile(process.execPath, ["-e", "setInterval(() => {}, 1000)"], () => {});
  t.after(() => replacement.kill());
  const previousPid = exited.pid;
  exited.pid = replacement.pid;
  try {
    cleanupNow();
    assert.equal(alive(replacement.pid), true);
  } finally {
    exited.pid = previousPid;
  }
});

test("uploader 收尾忽略其他夹具的 PID，仍能结束本夹具的进程", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "vk-uploader ownership-"));
  const lock = join(data, "uploader.lock");
  const start = (dir) => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", "_uploader", "--data", dir, "--offline"]);
  const other = start(data + "-other");
  const owned = start(data);
  t.after(() => other.kill());
  t.after(() => owned.kill());
  writeFileSync(lock, String(other.pid));
  assert.equal(stopFixtureUploader(lock, "SIGKILL"), false);
  assert.equal(alive(other.pid), true);

  const ownedExit = once(owned, "exit");
  writeFileSync(lock, String(owned.pid));
  assert.equal(stopFixtureUploader(lock, "SIGKILL"), true);
  await ownedExit;
});
