// 令牌续期的跨进程锁和续期记录。跨进程的用例都起真实进程。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import {
  clearRefreshState, fingerprint, readRefreshState, withCredentialLock, withCredentialSave, writeRefreshState,
} from "../src/credential-lock.mjs";

const MODULE = new URL("../src/credential-lock.mjs", import.meta.url).href;
const target = () => join(mkdtempSync(join(tmpdir(), "vk-lock-")), "nested", "cred.json");

// 子进程：拿锁 → 报 held → 按模式做事。BLOCKED 表示确实撞上了别人持有的锁。
const CHILD = `
import { DatabaseSync } from "node:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
const exec = DatabaseSync.prototype.exec;
let told = false;
DatabaseSync.prototype.exec = function (sql) {
  try { return exec.call(this, sql); } catch (err) {
    if (!told && sql === "BEGIN IMMEDIATE") { told = true; console.log("blocked"); }
    throw err;
  }
};
const { withCredentialLock } = await import(process.env.T_MODULE);
await withCredentialLock(process.env.T_FILE, async () => {
  console.log("held");
  if (process.env.T_MODE === "hold") await new Promise((r) => setInterval(r, 1000));
  const n = Number(readFileSync(process.env.T_COUNTER, "utf8"));
  await wait(50);
  writeFileSync(process.env.T_COUNTER, String(n + 1));
});
console.log("done");
`;

function child(t, env) {
  const proc = spawn(process.execPath, ["--input-type=module", "-e", CHILD], {
    env: { ...process.env, T_MODULE: MODULE, ...env },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => proc.kill("SIGKILL"));
  const seen = new Map();
  const slot = (line) => seen.get(line) ?? seen.set(line, Promise.withResolvers()).get(line);
  createInterface({ input: proc.stdout }).on("line", (line) => slot(line).resolve());
  const exited = new Promise((resolve) => proc.once("close", resolve));
  return { proc, exited, saw: (line) => slot(line).promise };
}

test("多个进程抢同一个凭证：一次只有一个在里面", async (t) => {
  const file = target();
  const counter = join(mkdtempSync(join(tmpdir(), "vk-lock-n-")), "n");
  writeFileSync(counter, "0");
  const all = Array.from({ length: 4 }, () => child(t, { T_FILE: file, T_COUNTER: counter }));
  assert.deepEqual(await Promise.all(all.map((c) => c.exited)), [0, 0, 0, 0]);
  assert.equal(readFileSync(counter, "utf8"), "4", "没有互斥的话，读改写会互相盖掉");
});

test("持有者还活着：等的一方超时也好、取消也好都不能抢；进程退出后立即释放", async (t) => {
  const file = target();
  const holder = child(t, { T_FILE: file, T_MODE: "hold" });
  await holder.saw("held");

  let ran = 0;
  await assert.rejects(withCredentialLock(file, () => ran++, { timeoutMs: 150 }), { code: "timeout", message: /超时/ });
  // 上一次超时不会让下一次更容易抢到。
  await assert.rejects(withCredentialLock(file, () => ran++, { timeoutMs: 400 }), { code: "timeout" });

  const controller = new AbortController();
  const waiting = withCredentialLock(file, () => ran++, { signal: controller.signal });
  setTimeout(() => controller.abort(), 80);
  await assert.rejects(waiting, { code: "timeout", message: /中止/ });
  await assert.rejects(withCredentialLock(file, () => ran++, { signal: AbortSignal.abort() }), { message: /中止/ });
  assert.equal(ran, 0);
  assert.equal(holder.proc.exitCode, null);

  holder.proc.kill("SIGKILL");
  await holder.exited;
  assert.equal(await withCredentialLock(file, () => "ok", { timeoutMs: 5000 }), "ok");
});

test("同一进程里也互斥；不同凭证、续期锁和保存锁互不影响；出错也会放锁", async () => {
  const file = target();
  const order = [];
  const gate = Promise.withResolvers();
  const first = withCredentialLock(file, async () => { order.push("a"); await gate.promise; order.push("a-end"); });
  const second = withCredentialLock(file, () => order.push("b"));
  assert.equal(await withCredentialLock(target(), () => "other"), "other");
  assert.equal(await withCredentialSave(file, () => "save", { timeoutMs: 100 }), "save");
  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["a", "a-end", "b"]);
  await assert.rejects(withCredentialLock(file, () => { throw new Error("boom"); }), /boom/);
  assert.equal(await withCredentialLock(file, () => 1, { timeoutMs: 100 }), 1);
});

test("续期记录：绑定凭证版本，不含令牌明文；记录损坏按结果不明处理", async () => {
  const file = target();
  await withCredentialLock(file, () => {});
  const version = fingerprint("secret-refresh-token");
  assert.equal(await readRefreshState(file, version), null);
  await writeRefreshState(file, { version, status: "pending", recoveries: 0 });
  assert.deepEqual(await readRefreshState(file, version), { version, status: "pending", recoveries: 0 });
  assert.equal(await readRefreshState(file, fingerprint("another")), null);
  assert.doesNotMatch(readFileSync(`${file}.refresh.json`, "utf8"), /secret-refresh-token/);
  writeFileSync(`${file}.refresh.json`, "{");
  assert.deepEqual(await readRefreshState(file, version), { version, status: "pending", recoveries: 1 });
  clearRefreshState(file);
  assert.equal(existsSync(`${file}.refresh.json`), false);
  clearRefreshState(file);
});
