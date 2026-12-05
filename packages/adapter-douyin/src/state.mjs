// 抖音适配器的本机记账：每条平台稿的发布点击时间。
//
// 记账文件放在本机凭证目录（douyin/_state.json，权限 600），经 core 的 paths() 拼路径，
// 适配器不碰数据库（和 YouTube 的配额记账同一套做法）。「一天」按本机时区的自然日，
// 和 core 的 plan-rules 口径一致。账号 id 只是文件里的键，不进文件名。

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AdapterError } from "../../core/src/errors.mjs";
import { paths } from "../../core/src/index.mjs";

const FILE = ["douyin", "_state.json"];

const file = () => join(paths().credentials, ...FILE);

function readAll() {
  try {
    const data = JSON.parse(readFileSync(file(), "utf8"));
    if (!data?.accounts || (data.publishClicks !== undefined && (!data.publishClicks || typeof data.publishClicks !== "object" || Array.isArray(data.publishClicks)))) {
      throw new Error("记账格式无效");
    }
    return { ...data, publishClicks: data.publishClicks ?? {} };
  } catch (cause) {
    if (cause.code === "ENOENT") return { version: 1, accounts: {}, publishClicks: {} };
    throw new AdapterError("asset_invalid", "抖音本机发布记账无法读取，请检查发布机上的记账文件", { cause });
  }
}

function writeAll(data) {
  const path = file();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flush: true });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export function hasPublishClick(publishId) {
  return Object.hasOwn(readAll().publishClicks, publishId);
}

/** 在发出鼠标点击前占位。进程在点击前后任意时刻中断，都不会再次点击。 */
export function recordPublishClick(publishId, at) {
  const data = readAll();
  if (Object.hasOwn(data.publishClicks, publishId)) return false;
  Object.defineProperty(data.publishClicks, publishId, { value: at, enumerable: true });
  writeAll(data);
  return true;
}

export function clearPublishClick(publishId) {
  const data = readAll();
  if (!Object.hasOwn(data.publishClicks, publishId)) return;
  delete data.publishClicks[publishId];
  writeAll(data);
}

export const dayKey = (t = Date.now()) => {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

/** 下一个本机零点（暂停到次日用它）。 */
export const nextLocalMidnight = (t = Date.now()) => {
  const d = new Date(t);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
};
