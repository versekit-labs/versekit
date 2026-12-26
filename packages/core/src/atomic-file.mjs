import { randomUUID } from "node:crypto";
import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { chmod, readFile, rename, rm, writeFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";

const busyCodes = new Set(["EPERM", "EACCES", "EBUSY"]);
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (delay) => Atomics.wait(sleepBuffer, 0, 0, delay);

export const isWindowsFileBusy = (error, platform = process.platform) =>
  platform === "win32" && busyCodes.has(error?.code);

function retryDelay(error, platform, deadline, attempt) {
  const delay = Math.min(25 * 2 ** attempt, 200);
  return isWindowsFileBusy(error, platform) && performance.now() + delay < deadline ? delay : 0;
}

export function retryFileSync(operation, { platform = process.platform } = {}) {
  const deadline = performance.now() + 2000;
  for (let attempt = 0; ; attempt++) {
    try {
      return operation();
    } catch (error) {
      const delay = retryDelay(error, platform, deadline, attempt);
      if (!delay) throw error;
      sleepSync(delay);
      if (performance.now() >= deadline) throw error;
    }
  }
}

export async function retryFile(operation, { platform = process.platform } = {}) {
  const deadline = performance.now() + 2000;
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const delay = retryDelay(error, platform, deadline, attempt);
      if (!delay) throw error;
      await wait(delay);
      if (performance.now() >= deadline) throw error;
    }
  }
}

export function readStateFileSync(file, encoding = "utf8") {
  return retryFileSync(() => readFileSync(file, encoding));
}

export function readStateFile(file, encoding = "utf8") {
  return retryFile(() => readFile(file, encoding));
}

export function atomicWriteSync(file, data, { flush, chmodMode, staged = file + "." + randomUUID() + ".tmp",
  replace = renameSync, platform, retry = true } = {}) {
  try {
    writeFileSync(staged, data, { mode: 0o600, flag: "wx", flush });
    if (chmodMode) chmodSync(staged, chmodMode);
    if (retry) retryFileSync(() => replace(staged, file), { platform });
    else replace(staged, file);
  } finally {
    rmSync(staged, { force: true });
  }
}

export async function atomicWrite(file, data, { flush, chmodMode, replace = rename, platform } = {}) {
  const staged = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(staged, data, { mode: 0o600, flag: "wx", flush });
    if (chmodMode) await chmod(staged, chmodMode);
    await retryFile(() => replace(staged, file), { platform });
  } finally {
    await rm(staged, { force: true });
  }
}
