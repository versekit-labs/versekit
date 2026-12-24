import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { reservePrivateFile } from "./control-store.mjs";

export class BackupLockError extends Error {}

export function databaseLock(directory, name, exclusive, busyMessage) {
  const filename = join(directory, name);
  reservePrivateFile(filename, "备份操作锁");
  const db = new DatabaseSync(filename);
  try {
    db.exec(exclusive ? "BEGIN EXCLUSIVE;" : "BEGIN; SELECT count(*) FROM sqlite_schema;");
    return () => db.close();
  } catch (error) {
    db.close();
    if (error.errcode !== 5) throw error;
    throw new BackupLockError(busyMessage, { cause: error });
  }
}

export const restorePendingPath = (dataDir) => join(dataDir, ".restore-pending");

export function assertNoPendingRestore(dataDir) {
  if (existsSync(restorePendingPath(dataDir))) {
    throw new BackupLockError("上次恢复未完成，请按部署文档检查 .restore-pending 后再试。");
  }
}

export function lockCloudData(dataDir, exclusive = false) {
  const unlock = databaseLock(dataDir, ".restore-lock", exclusive, exclusive
    ? "账号服务仍在运行或正在恢复，请先停止 hifabu-cloud.service。"
    : "正在恢复数据库，请等恢复结束后启动账号服务。");
  try {
    assertNoPendingRestore(dataDir);
    return unlock;
  } catch (error) {
    unlock();
    throw error;
  }
}
