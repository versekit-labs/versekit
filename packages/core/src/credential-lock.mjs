// 令牌续期的跨进程互斥和续期记录（ADR-0008 第 7 条）。
//
// 互斥和守护进程的锁（daemon.mjs 的 tryDaemonLock）是同一个办法：独立的 SQLite 文件上开写事务。
// 进程退出时操作系统释放它；持有者还活着就一直算它的，等多久都不抢。锁文件里没有表和数据，
// 也不占业务数据库的写事务。
//
// 两把锁，都跟着凭证文件走：
//   <凭证>.lock       续期锁，从发起续期一直持有到新凭证原子保存完
//   <凭证>.save.lock  保存锁，只在「比对后写入」和删除的一瞬间持有。重新授权、退出登录只拿它，不用等卡住的续期
//
// 续期记录 <凭证>.refresh.json 只存凭证版本（refresh token 的哈希）和状态，不存令牌。

import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { atomicWrite, readStateFile } from "./atomic-file.mjs";
import { AdapterError } from "./errors.mjs";

export const LOCK_TIMEOUT_MS = 60_000;
const POLL_MS = 25;

function tryLock(file) {
  const lock = new DatabaseSync(file);
  try {
    lock.exec("BEGIN IMMEDIATE");
    return () => lock.close();
  } catch (err) {
    lock.close();
    if ((err.errcode & 0xff) === 5) return null; // SQLITE_BUSY
    throw err;
  }
}

/** 拿着 `<file>.lock` 跑 operation。等待可取消（signal）、有时限（timeoutMs）。 */
export async function withCredentialLock(file, operation, { signal, timeoutMs = LOCK_TIMEOUT_MS } = {}) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const deadline = performance.now() + timeoutMs;
  const canceled = () => new AdapterError("timeout", "发布已被中止");
  let release;
  for (;;) {
    if (signal?.aborted) throw canceled();
    release = tryLock(`${file}.lock`);
    if (release) break;
    if (performance.now() >= deadline) throw new AdapterError("timeout", "等另一个进程续期授权超时：稍后再试");
    await wait(POLL_MS, undefined, { signal }).catch(() => { throw canceled(); });
  }
  try {
    return await operation();
  } finally {
    release();
  }
}

/** 比对后写入凭证时用，和续期锁分开。 */
export const withCredentialSave = (file, operation, options) => withCredentialLock(`${file}.save`, operation, options);

export const fingerprint = (secret) => createHash("sha256").update(String(secret)).digest("hex");

const logoutFile = (file) => `${file}.logout`;

/** 退出登录在等保存锁之前先记一笔；正在写回的续期方写完后发现它变了，就知道这次授权已经作废。 */
export async function markLogout(file) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  await atomicWrite(logoutFile(file), randomUUID(), { chmodMode: 0o600 });
}

export async function readLogoutMark(file) {
  try {
    return await readStateFile(logoutFile(file));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

const stateFile = (file) => `${file}.refresh.json`;

/**
 * 读这个凭证版本的续期记录，没有返回 null。记录认不出来时按「结果不明、恢复机会已用完」处理；
 * 重新授权会删掉它。
 */
export async function readRefreshState(file, version) {
  let text;
  try {
    text = await readStateFile(stateFile(file));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  try {
    const state = JSON.parse(text);
    return state.version === version ? state : null;
  } catch {
    return { version, status: "pending", recoveries: 1 };
  }
}

export const writeRefreshState = (file, state) => atomicWrite(stateFile(file), JSON.stringify(state) + "\n", { flush: true, chmodMode: 0o600 });

export const clearRefreshState = (file) => rmSync(stateFile(file), { force: true });
