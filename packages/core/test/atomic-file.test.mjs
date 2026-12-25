import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { atomicWrite, atomicWriteSync, retryFile, retryFileSync } from "../src/atomic-file.mjs";

function target(t) {
  const dir = mkdtempSync(join(tmpdir(), "atomic-file-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const file = join(dir, "state.json");
  writeFileSync(file, "old");
  return { dir, file };
}

const busy = (code) => Object.assign(new Error(code), { code });

test("ACC-win-10 ①⑥: Windows retries an atomic replacement with each sharing error", async (t) => {
  const { dir, file } = target(t);
  const failures = ["EPERM", "EACCES", "EBUSY"];
  await atomicWrite(file, "new", { platform: "win32", async replace(from, to) {
    assert.equal(readFileSync(file, "utf8"), "old");
    if (failures.length) throw busy(failures.shift());
    await rename(from, to);
  } });
  assert.deepEqual(failures, []);
  assert.equal(readFileSync(file, "utf8"), "new");
  assert.deepEqual(readdirSync(dir), ["state.json"]);

  let attempts = 0;
  atomicWriteSync(file, "updated", { platform: "win32", replace(from, to) {
    if (++attempts < 3) throw busy("EPERM");
    renameSync(from, to);
  } });
  assert.equal(attempts, 3);
  assert.equal(readFileSync(file, "utf8"), "updated");
});

test("ACC-win-10 ②⑥: exhausted replacement preserves the original and removes staging", async (t) => {
  const { dir, file } = target(t);
  const failure = busy("EPERM");
  let start;
  let attempts = 0;
  await assert.rejects(atomicWrite(file, "new", { platform: "win32", replace() {
    start ??= performance.now();
    assert.ok(performance.now() - start < 2000);
    attempts++;
    throw failure;
  } }), (err) => err === failure);
  assert.ok(attempts > 1);
  assert.equal(readFileSync(file, "utf8"), "old");
  assert.deepEqual(readdirSync(dir), ["state.json"]);
  for (const platform of ["darwin", "linux"]) {
    let calls = 0;
    assert.throws(() => atomicWriteSync(file, "new", { platform, replace() {
      calls++;
      throw failure;
    } }), (err) => err === failure);
    assert.equal(calls, 1);
  }
});

test("ACC-win-10 ④⑥: retried reads surface a permanent sharing error and keep ENOENT", async (t) => {
  const { file } = target(t);
  let attempts = 0;
  assert.equal(retryFileSync(() => {
    if (++attempts < 3) throw busy("EACCES");
    return readFileSync(file, "utf8");
  }, { platform: "win32" }), "old");
  const failure = busy("EBUSY");
  let independentRequest = false;
  setImmediate(() => { independentRequest = true; });
  await assert.rejects(retryFile(() => { throw failure; }, { platform: "win32" }), (err) => err === failure);
  assert.equal(independentRequest, true, "other work proceeds during async retry delay");
  let missing = 0;
  assert.throws(() => retryFileSync(() => {
    missing++;
    return readFileSync(file + ".missing");
  }, { platform: "win32" }), { code: "ENOENT" });
  assert.equal(missing, 1);
});

test("ACC-win-10 ⑥: Windows retries until another process releases its real file handle", {
  skip: process.platform !== "win32",
}, async (t) => {
  const { file } = target(t);
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    $handle = [IO.File]::Open($env:ATOMIC_TEST_FILE, 'Open', 'Read', 'Read')
    try {
      [Console]::WriteLine('locked')
      [Console]::ReadLine() | Out-Null
    } finally { $handle.Dispose() }
  `], { env: { ...process.env, ATOMIC_TEST_FILE: file }, stdio: ["pipe", "pipe", "inherit"] });
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  t.after(() => { child.stdin.end(); child.kill(); });
  const [line] = await Promise.race([once(lines, "line"), exited]);
  assert.equal(line, "locked");
  let sharingErrors = 0;
  await atomicWrite(file, "Windows", { async replace(from, to) {
    try {
      await rename(from, to);
    } catch (error) {
      sharingErrors++;
      child.stdin.end("\n");
      throw error;
    }
  } });
  assert.ok(sharingErrors > 0);
  assert.deepEqual(await exited, [0, null]);
  assert.equal(readFileSync(file, "utf8"), "Windows");
});
