import { randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, constants, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync,
  readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openAccountDeletions } from "./account-deletions.mjs";
import { assertNoPendingRestore, databaseLock, lockCloudData, restorePendingPath } from "./backup-lock.mjs";
import { controlApplicationId, openControlStore, reservePrivateFile } from "./control-store.mjs";
import { openStatsStore, statsApplicationId } from "./stats-store.mjs";

// Expire backups before another daily run would take them past 14 days,
// with five minutes of leeway for scheduling drift.
const retentionMs = 13 * 86_400_000 + 5 * 60_000;
export const backupWarningMs = 36 * 3_600_000;
export const defaultBackupDir = "/var/lib/hifabu-cloud-backups";
const databases = [
  { name: "control.db", applicationId: controlApplicationId, counter: "user", result: "accounts" },
  { name: "stats.db", applicationId: statsApplicationId, counter: "stat_post", result: "posts" },
];
const snapshotId = /^(daily|before-restore|damaged)-(\d{13})-[0-9a-f-]{36}$/;

function inside(parent, child) {
  const rel = relative(parent, child);
  return !rel || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
}

function privateDirectory(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory()) throw new Error("备份目录必须是普通目录。");
  chmodSync(directory, 0o700);
}

function withBackupDirectory({ dataDir, backupDir }, run) {
  if (!dataDir?.trim() || !backupDir?.trim()) throw new Error("请配置账号数据目录和备份目录。");
  const data = realpathSync(dataDir);
  const backup = resolve(backupDir);
  if (inside(data, backup) || inside(backup, data)) throw new Error("备份目录须与账号数据目录独立。");
  mkdirSync(backup, { recursive: true, mode: 0o700 });
  const actual = realpathSync(backup);
  if (inside(data, actual) || inside(actual, data)) throw new Error("备份目录须与账号数据目录独立。");
  privateDirectory(backup);
  const unlock = databaseLock(backup, ".backup-lock", true, "另一项备份或恢复正在运行，请稍后重试。");
  const work = join(data, ".backup-work");
  try {
    privateDirectory(work);
    for (const entry of readdirSync(work)) {
      if (entry.startsWith("job-")) removePair(join(work, entry));
    }
    const scratch = mkdtempSync(join(work, "job-"));
    try {
      return run(data, backup, scratch);
    } finally {
      removePair(scratch);
    }
  } finally {
    unlock();
  }
}

function snapshots(directory) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return entries.flatMap((entry) => {
    const match = snapshotId.exec(entry.name);
    return entry.isDirectory() && match ? [{ id: entry.name, kind: match[1], at: Number(match[2]) }] : [];
  }).sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
}

export function lastBackupAt(directory) {
  return snapshots(directory).find(({ kind }) => kind === "daily")?.at ?? null;
}

function database(filename, fn, readOnly = true) {
  if (!lstatSync(filename).isFile()) throw new Error("备份源必须是普通数据库文件。");
  const db = new DatabaseSync(filename, { readOnly });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    return fn(db);
  } finally {
    db.close();
  }
}

function checkFile(filename, definition) {
  return database(filename, (db) => {
    const { application_id: appId } = db.prepare("PRAGMA application_id").get();
    if (appId !== definition.applicationId) throw new Error(`${definition.name} 不是预期的 Hifabu 数据库。`);
    const rows = db.prepare("PRAGMA integrity_check").all();
    if (rows.length !== 1 || rows[0].integrity_check !== "ok") {
      throw new Error(`${definition.name} 未通过 SQLite integrity_check。`);
    }
    return db.prepare(`SELECT count(*) AS count FROM ${definition.counter}`).get().count;
  });
}

function checkPair(directory) {
  return Object.fromEntries(databases.map((definition) => [
    definition.result, checkFile(join(directory, definition.name), definition),
  ]));
}

function vacuumInto(source, target) {
  reservePrivateFile(target, "备份文件");
  database(source, (db) => db.prepare("VACUUM INTO ?").run(target));
  chmodSync(target, 0o600);
}

function eraseSamples(filename) {
  database(filename, (db) => db.exec("PRAGMA secure_delete = ON; DROP TABLE IF EXISTS sample;"), false);
}

// The service stops using these databases before restore; both retention and restore
// replay the complete ledger, including accounts whose old relay has been cleaned.
function replayDeletions(directory, dataDir) {
  const records = openAccountDeletions(dataDir).all();
  if (!records.length) return;
  const control = openControlStore(join(directory, "control.db"), { secureDelete: true });
  try {
    const stats = openStatsStore(join(directory, "stats.db"), { maintenance: true });
    try {
      for (const { accountId } of records) {
        stats.deleteUser(accountId);
        control.deleteUser(accountId, []);
      }
    } finally {
      stats.close();
    }
  } finally {
    control.close();
  }
}

function syncPath(path) {
  const directory = lstatSync(path).isDirectory();
  if (process.platform === "win32" && directory) return;
  const fd = openSync(path, directory ? "r" : "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function sealPair(directory) {
  for (const { name } of databases) syncPath(join(directory, name));
  syncPath(directory);
}

function removePair(directory) {
  rmSync(directory, { recursive: true, force: true });
}

function isExpired(at, now) {
  return now - at >= retentionMs;
}

function pruneBackups(backupDir, dataDir, now, { scrub = true } = {}) {
  const entries = snapshots(backupDir);
  const latest = entries.find(({ kind }) => kind === "daily");
  for (const entry of entries) {
    if (entry === latest || !isExpired(entry.at, now)) continue;
    removePair(join(backupDir, entry.id));
  }
  if (!scrub || !latest || !isExpired(latest.at, now)) return;
  const directory = join(backupDir, latest.id);
  try {
    checkPair(directory);
    replayDeletions(directory, dataDir);
    checkPair(directory);
    sealPair(directory);
  } catch (error) {
    removePair(directory);
    throw new Error(`已丢弃无法安全清理的超期备份 ${latest.id}：${error.message}`, { cause: error });
  }
}

const newId = (kind, at) => `${kind}-${String(at).padStart(13, "0")}-${randomUUID()}`;

function publishPair(stage, backupDir, kind, at) {
  const id = newId(kind, at);
  const counts = checkPair(stage);
  sealPair(stage);
  renameSync(stage, join(backupDir, id));
  syncPath(backupDir);
  return { id, at, ...counts };
}

function copyPair(dataDir, stage, rawDir) {
  for (const definition of databases) {
    const { name } = definition;
    const source = join(dataDir, name);
    const target = join(stage, name);
    if (name === "control.db" && rawDir) {
      // A control database from before the migration can still contain samples. Keep the raw intermediate within
      // the primary data directory, and compact only the sample-free result to backup.
      const raw = join(rawDir, "raw-control.db");
      try {
        vacuumInto(source, raw);
        eraseSamples(raw);
        vacuumInto(raw, target);
      } finally {
        rmSync(raw, { force: true });
      }
    } else {
      vacuumInto(source, target);
    }
    checkFile(target, definition);
  }
}

function discardUnpublished(backupDir) {
  for (const entry of readdirSync(backupDir)) {
    if (entry.startsWith(".staging-")) removePair(join(backupDir, entry));
  }
}

export function createBackup({ dataDir, backupDir = defaultBackupDir, clock = Date.now }) {
  return withBackupDirectory({ dataDir, backupDir }, (data, backup, scratch) => {
    discardUnpublished(backup);
    // Enforce retention even if opening or copying the live databases fails today.
    pruneBackups(backup, data, clock());
    assertNoPendingRestore(data);
    const at = clock();
    const stage = mkdtempSync(join(backup, ".staging-"));
    try {
      copyPair(data, stage, scratch);
      const result = publishPair(stage, backup, "daily", at);
      pruneBackups(backup, data, clock(), { scrub: false });
      return result;
    } finally {
      removePair(stage);
    }
  });
}

function sameBytes(leftPath, rightPath) {
  const left = openSync(leftPath, "r");
  try {
    const right = openSync(rightPath, "r");
    try {
      const a = Buffer.alloc(64 * 1024);
      const b = Buffer.alloc(a.length);
      for (let offset = 0; ;) {
        const count = readSync(left, a, 0, a.length, offset);
        if (count !== readSync(right, b, 0, b.length, offset) ||
            !a.subarray(0, count).equals(b.subarray(0, count))) return false;
        if (!count) return true;
        offset += count;
      }
    } finally {
      closeSync(right);
    }
  } finally {
    closeSync(left);
  }
}

function moveOriginal(source, target) {
  try {
    renameSync(source, target);
  } catch (error) {
    if (error.code !== "EXDEV") throw error;
    copyFileSync(source, target, constants.COPYFILE_EXCL);
    try {
      chmodSync(target, 0o600);
      if (!sameBytes(source, target)) throw new Error("隔离原件与源文件的字节不一致。");
      syncPath(target);
      syncPath(dirname(target));
      rmSync(source);
    } catch (copyError) {
      rmSync(target, { force: true });
      throw copyError;
    }
  }
}

function liveFiles(dataDir) {
  return databases.flatMap(({ name }) => [name, name + "-wal", name + "-shm"]).filter((name) => {
    try {
      if (!lstatSync(join(dataDir, name)).isFile()) throw new Error(`${name} 必须是普通文件。`);
      return true;
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  });
}

function replacePair(preview, dataDir, backupDir, quarantineId) {
  const files = liveFiles(dataDir);
  const pending = restorePendingPath(dataDir);
  const originals = quarantineId ? join(backupDir, quarantineId) : join(pending, "originals");
  const next = join(pending, "next");
  mkdirSync(pending, { mode: 0o700 });
  const displaced = [];
  const installed = [];
  let committed = false;
  let keepPending = false;
  try {
    privateDirectory(originals);
    privateDirectory(next);
    writeFileSync(join(pending, "restore.json"), JSON.stringify({ files, quarantineId }) + "\n",
      { mode: 0o600, flush: true });
    copyPair(preview, next);
    sealPair(next);
    syncPath(pending);
    syncPath(dataDir);
    for (const name of files) {
      moveOriginal(join(dataDir, name), join(originals, name));
      displaced.push(name);
      if (quarantineId) chmodSync(join(originals, name), 0o600);
    }
    syncPath(originals);
    if (quarantineId) syncPath(backupDir);
    for (const { name } of databases) {
      renameSync(join(next, name), join(dataDir, name));
      installed.push(name);
    }
    syncPath(dataDir);
    committed = true;
  } catch (error) {
    try {
      for (const name of installed) rmSync(join(dataDir, name));
      for (const name of displaced) moveOriginal(join(originals, name), join(dataDir, name));
      syncPath(dataDir);
    } catch (rollbackError) {
      keepPending = true;
      throw new Error(`替换失败且未能复原原件，请保留 .restore-pending：${error.message}；${rollbackError.message}`,
        { cause: error });
    }
    throw error;
  } finally {
    if (!keepPending) {
      if (quarantineId && !committed) removePair(originals);
      removePair(pending);
      syncPath(dataDir);
    }
  }
}

function saveCurrentPair(data, backup, scratch, clock, quarantineDamaged) {
  const files = liveFiles(data);
  if (!files.length) return { previousId: null, quarantineId: null };
  const stage = mkdtempSync(join(backup, ".staging-"));
  try {
    try {
      // SQLite can rebuild -shm even on a read-only connection. Inspect an offline
      // working copy so that a failed preflight leaves every original byte intact.
      const inspection = mkdtempSync(join(scratch, "inspection-"));
      try {
        for (const name of files.filter((name) => !name.endsWith("-shm"))) {
          const target = join(inspection, name);
          reservePrivateFile(target);
          copyFileSync(join(data, name), target);
        }
        copyPair(inspection, stage, scratch);
      } finally {
        removePair(inspection);
      }
      replayDeletions(stage, data);
      checkPair(stage);
    } catch (error) {
      // A broken deletion ledger must also block restore. Preview already replayed it,
      // and the exclusive restore lock prevents live deletion during confirmation.
      if (quarantineDamaged) return { previousId: null, quarantineId: newId("damaged", clock()) };
      throw new Error(`当前库无法另存：${error.message}。确认要隔离故障原件时，请追加 --quarantine-damaged。`,
        { cause: error });
    }
    const { id } = publishPair(stage, backup, "before-restore", clock());
    return { previousId: id, quarantineId: null };
  } finally {
    removePair(stage);
  }
}

export function restoreBackup({
  dataDir, backupDir = defaultBackupDir, backupId, confirm = false, quarantineDamaged = false, clock = Date.now,
}) {
  if (!["daily", "before-restore"].includes(snapshotId.exec(backupId)?.[1])) throw new Error("备份编号无效。");
  return withBackupDirectory({ dataDir, backupDir }, (data, backup, scratch) => {
    const source = join(backup, backupId);
    if (!lstatSync(source).isDirectory()) throw new Error("找不到可恢复的备份目录。");
    const unlock = confirm ? lockCloudData(data, true) : () => {};
    try {
      checkPair(source);
      const preview = mkdtempSync(join(scratch, "preview-"));
      try {
        copyPair(source, preview);
        replayDeletions(preview, data);
        const counts = checkPair(preview);
        if (!confirm) return { backupId, restored: false, ...counts };
        const { previousId, quarantineId } = saveCurrentPair(data, backup, scratch, clock, quarantineDamaged);
        replacePair(preview, data, backup, quarantineId);
        return { backupId, restored: true, previousId, quarantineId, ...counts };
      } finally {
        removePair(preview);
      }
    } finally {
      unlock();
    }
  });
}
