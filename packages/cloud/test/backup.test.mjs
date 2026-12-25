import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { openAccountDeletions } from "../src/account-deletions.mjs";
import { adminPage } from "../src/account-page.mjs";
import { backupWarningMs, createBackup, lastBackupAt, restoreBackup } from "../src/backup.mjs";
import { lockCloudData } from "../src/backup-lock.mjs";
import { openControlStore } from "../src/control-store.mjs";
import { openFeedbackStore } from "../src/feedback-store.mjs";
import { openSamplesStore } from "../src/samples-store.mjs";
import { openStatsStore } from "../src/stats-store.mjs";

const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const require = createRequire(import.meta.url);
const start = Date.UTC(2026, 0, 1);
const day = 86_400_000;
const minute = 60_000;
const scheduled = (3 * 60 + 15) * minute;
const deleted = "01HF7YAT00A000000000000001";
const keep = "01HF7YAT00A000000000000002";
const sample = "private sample value";

function withDb(filename, run) {
  const db = new DatabaseSync(filename);
  try {
    return run(db);
  } finally {
    db.close();
  }
}

function insertAccount(control, stats, id) {
  control.prepare("INSERT INTO user VALUES (?, ?, ?)").run(id, id + "@test.invalid", start);
  stats.prepare(`INSERT INTO stat_post (user_id, platform, external_id, account_key, gone, at, device_id)
    VALUES (?, 'test', 'post', 'account', 0, ?, 'device')`).run(id, start);
}

function seed(dataDir) {
  const control = join(dataDir, "control.db");
  const stats = join(dataDir, "stats.db");
  openControlStore(control).close();
  openStatsStore(stats, { maintenance: true }).close();
  withDb(control, (controlDb) => withDb(stats, (statsDb) => {
    insertAccount(controlDb, statsDb, deleted);
    insertAccount(controlDb, statsDb, keep);
    controlDb.exec("CREATE TABLE sample (user_id TEXT REFERENCES user(id) ON DELETE CASCADE, responses_json TEXT);");
    controlDb.prepare("INSERT INTO sample VALUES (?, ?)").run(deleted, JSON.stringify([{ sample }]));
  }));
}

function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hifabu-backup-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const backupDir = join(root, "backup");
  mkdirSync(dataDir);
  seed(dataDir);
  let now = start;
  return {
    dataDir, backupDir, clock: () => now, at: (days, offsetMs = 0) => { now = start + days * day + offsetMs; },
  };
}

function rows(directory, dbName, table, column) {
  return withDb(join(directory, dbName), (db) =>
    db.prepare(`SELECT ${column} AS id FROM ${table} ORDER BY ${column}`).all().map(({ id }) => id));
}

function dropAccount(dataDir, deletedAt = start + day) {
  openAccountDeletions(dataDir).record(deleted, deletedAt, true);
  const stats = openStatsStore(join(dataDir, "stats.db"), { maintenance: true });
  const control = openControlStore(join(dataDir, "control.db"));
  try {
    stats.deleteUser(deleted);
    control.deleteUser(deleted, []);
  } finally {
    stats.close();
    control.close();
  }
}

test("ACC-cloud-12 在线备份读取提交到 WAL 的数据，隔离未提交写入、样本和其他文件", (t) => {
  const options = setup(t);
  const { dataDir, backupDir } = options;
  writeFileSync(join(dataDir, "machine-signing-key.pem"), "private key marker");
  const feedback = openFeedbackStore(dataDir, { clock: () => start });
  try {
    const { id } = feedback.submit(keep, { clientId: "demo-feedback", body: "演示原文", policyVersion: "demo-v1" });
    feedback.saveImage(keep, id, { clientId: "demo-image", bytes: Buffer.from("demo screenshot"), mediaType: "image/png" });
  } finally {
    feedback.close();
  }
  const samples = openSamplesStore(join(dataDir, "samples.db"), { clock: () => start, onCleanupError: assert.fail });
  try {
    samples.save(keep, { id: "separate-sample", platform: "test", capturedAt: start, responsesJson: JSON.stringify([{ sample }]) });
  } finally {
    samples.close();
  }
  const control = new DatabaseSync(join(dataDir, "control.db"));
  const stats = new DatabaseSync(join(dataDir, "stats.db"));
  try {
    control.exec("PRAGMA wal_autocheckpoint = 0;");
    stats.exec("PRAGMA wal_autocheckpoint = 0;");
    insertAccount(control, stats, "new-in-wal");
    assert.ok(statSync(join(dataDir, "control.db-wal")).size > 0);
    assert.ok(statSync(join(dataDir, "stats.db-wal")).size > 0);
    control.exec("BEGIN IMMEDIATE;");
    stats.exec("BEGIN IMMEDIATE;");
    insertAccount(control, stats, "incomplete");
    const backup = createBackup(options);
    const snapshot = join(backupDir, backup.id);
    assert.deepEqual({ accounts: backup.accounts, posts: backup.posts }, { accounts: 3, posts: 3 });
    assert.deepEqual(readdirSync(snapshot).sort(), ["control.db", "stats.db"]);
    assert.deepEqual(rows(snapshot, "control.db", "user", "id"), [deleted, keep, "new-in-wal"]);
    assert.deepEqual(rows(snapshot, "stats.db", "stat_post", "user_id"), [deleted, keep, "new-in-wal"]);
    assert.equal(readFileSync(join(snapshot, "control.db")).includes(Buffer.from(sample)), false);
    assert.equal(control.prepare("SELECT count(*) AS count FROM sample").get().count, 1);
    if (process.platform !== "win32") {
      for (const folder of [backupDir, snapshot]) assert.equal(statSync(folder).mode & 0o777, 0o700);
      for (const file of ["control.db", "stats.db"]) assert.equal(statSync(join(snapshot, file)).mode & 0o777, 0o600);
    }
  } finally {
    stats.close();
    control.close();
  }
});

function assertDeletedDataWithinDeadline(backupDir, time, deletedAt) {
  if (time <= deletedAt + 14 * day + 5 * minute) return;
  for (const id of readdirSync(backupDir).filter((id) => /^(daily|before-restore)-/.test(id))) {
    const backup = join(backupDir, id);
    assert.ok(!rows(backup, "control.db", "user", "id").includes(deleted), `${id} 仍含账号`);
    assert.ok(!rows(backup, "stats.db", "stat_post", "user_id").includes(deleted), `${id} 仍含作品`);
  }
}

test("ACC-cloud-12 逐日检查备份中的已删除账号不会超过保留上限", async (t) => {
  const cases = [
    { label: "首日准点", times: [scheduled], keepOnDay14: true },
    { label: "首日提前 35 秒", times: [scheduled - 35_000], keepOnDay14: true },
    { label: "首日延后 35 秒", times: [scheduled + 35_000], keepOnDay14: true },
    { label: "首日 05:00 补跑", times: [300 * minute] },
    { label: "首日 01:00 手动", times: [60 * minute], expireOnDay14: true },
    { label: "中途第 6 天补跑", times: [300 * minute], captureDay: 5 },
    { label: "同日准点和手动备份", times: [scheduled, 14 * 60 * minute] },
    { label: "替换前另存的库", times: [scheduled, 300 * minute], saveBeforeRestore: true },
    { label: "连续备份失败", times: [300 * minute], failRuns: true },
  ];
  for (const scenario of cases) {
    await t.test(scenario.label, (t) => {
      const options = setup(t);
      const { dataDir, backupDir, at, clock } = options;
      const captureDay = scenario.captureDay ?? 0;
      for (let days = 0; days < captureDay; days++) {
        at(days, scheduled);
        createBackup(options);
      }
      const captured = [];
      for (const time of scenario.times) {
        at(captureDay, time);
        if (scenario.saveBeforeRestore && captured.length) {
          const restored = restoreBackup({ ...options, backupId: captured[0], confirm: true });
          assert.match(restored.previousId, /^before-restore-/);
          captured.push(restored.previousId);
        } else {
          captured.push(createBackup(options).id);
        }
      }
      const deletedAt = clock() + 5_000;
      dropAccount(dataDir, deletedAt);
      for (const id of captured) {
        const backup = join(backupDir, id);
        assert.deepEqual(rows(backup, "control.db", "user", "id"), [deleted, keep]);
        assert.deepEqual(rows(backup, "stats.db", "stat_post", "user_id"), [deleted, keep]);
      }
      if (scenario.failRuns) writeFileSync(join(dataDir, "stats.db"), "bad SQLite file");

      for (let elapsed = 1; elapsed <= 15; elapsed++) {
        at(captureDay + elapsed, scheduled + 10_000);
        // Contents are unchanged between jobs. Check the end of that interval
        // before the next job gets a chance to remove any overdue data.
        assertDeletedDataWithinDeadline(backupDir, clock() - 1, deletedAt);
        if (scenario.failRuns) {
          assert.throws(() => createBackup(options), /database|SQLite/i);
        } else {
          const newest = createBackup(options);
          assert.deepEqual([newest.accounts, newest.posts], [1, 1]);
        }
        assertDeletedDataWithinDeadline(backupDir, clock(), deletedAt);
        if (elapsed === 13 && scenario.keepOnDay14) assert.ok(existsSync(join(backupDir, captured[0])));
        if (elapsed === 13 && scenario.expireOnDay14) assert.ok(!existsSync(join(backupDir, captured[0])));
        if (elapsed === 14) {
          for (const id of captured) {
            const backup = join(backupDir, id);
            if (scenario.failRuns) {
              assert.deepEqual(rows(backup, "control.db", "user", "id"), [keep]);
              assert.deepEqual(rows(backup, "stats.db", "stat_post", "user_id"), [keep]);
            } else {
              assert.ok(!existsSync(backup), id);
            }
          }
        }
      }
    });
  }
});

test("ACC-cloud-12 两个库都通过检查才发布，删除旧快照并在连续失败期间每日清理超期的最后一份", (t) => {
  const options = setup(t);
  const { dataDir, backupDir, at } = options;
  const first = createBackup(options);
  at(1, 45_000);
  const last = createBackup(options);
  dropAccount(dataDir);
  const statsPath = join(dataDir, "stats.db");
  writeFileSync(statsPath, "bad SQLite file");
  const fallback = join(backupDir, last.id);
  for (let days = 2; days <= 15; days++) {
    at(days, 10_000);
    assert.throws(() => createBackup(options), /database|SQLite/i);
    assert.equal(lastBackupAt(backupDir), last.at);
    assert.ok(!readdirSync(backupDir).some((name) => name.startsWith(".staging-")));
    if (days === 14) assert.deepEqual(rows(fallback, "control.db", "user", "id"), [deleted, keep]);
  }
  assert.ok(!existsSync(join(backupDir, first.id)));
  assert.deepEqual(rows(fallback, "control.db", "user", "id"), [keep]);
  assert.deepEqual(rows(fallback, "stats.db", "stat_post", "user_id"), [keep]);

  at(16, 10_000);
  assert.throws(() => createBackup(options), /database|SQLite/i);
  assert.equal(lastBackupAt(backupDir), last.at);

  writeFileSync(join(dataDir, "account-deletions.json"), "{}");
  at(17);
  assert.throws(() => createBackup(options), /已丢弃无法安全清理/);
  assert.ok(!existsSync(fallback));
  assert.equal(lastBackupAt(backupDir), null);
});

test("ACC-cloud-12 CLI 预演、停服确认、恢复前另存，并从两个库重放已完成中转清理的删除记录", (t) => {
  const options = setup(t);
  const { dataDir, backupDir, at } = options;
  const run = (...args) => spawnSync(process.execPath, [cli, "backup", ...args], {
    encoding: "utf8", env: { ...process.env, HIFABU_DATA_DIR: dataDir, HIFABU_BACKUP_DIR: backupDir },
  });
  const created = run("create");
  assert.equal(created.status, 0, created.stderr);
  const daily = JSON.parse(created.stdout);
  dropAccount(dataDir);
  withDb(join(dataDir, "control.db"), (control) => withDb(join(dataDir, "stats.db"), (stats) =>
    insertAccount(control, stats, "new-since-backup")));
  const lock = lockCloudData(dataDir);
  try {
    const preview = run("restore", daily.id);
    assert.equal(preview.status, 0, preview.stderr);
    assert.deepEqual(JSON.parse(preview.stdout), {
      event: "backup.restore.succeeded", backupId: daily.id, restored: false, accounts: 1, posts: 1,
    });
    assert.deepEqual(rows(dataDir, "control.db", "user", "id"), [keep, "new-since-backup"]);
    const refused = run("restore", daily.id, "--confirm");
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /"error_code":"restore_failed".*先停止/);
  } finally {
    lock();
  }
  const restore = run("restore", daily.id, "--confirm");
  assert.equal(restore.status, 0, restore.stderr);
  const { previousId } = JSON.parse(restore.stdout);
  assert.match(previousId, /^before-restore-/);
  assert.deepEqual(rows(join(backupDir, previousId), "control.db", "user", "id"), [keep, "new-since-backup"]);
  assert.deepEqual(rows(dataDir, "control.db", "user", "id"), [keep]);
  assert.deepEqual(rows(dataDir, "stats.db", "stat_post", "user_id"), [keep]);
  assert.ok(openAccountDeletions(dataDir).has(deleted));
  at(Math.ceil((Date.now() - start) / day) + 14);
  createBackup(options);
  assert.ok(!existsSync(join(backupDir, previousId)));
});

test("ACC-cloud-12 显式确认故障隔离，跨卷核对原件，替换失败还原，隔离件到期清理", (t) => {
  const options = setup(t);
  const { dataDir, backupDir, at } = options;
  const daily = createBackup(options);
  const settings = { ...options, backupId: daily.id, confirm: true };
  const damagedFiles = new Map([
    ["stats.db", "bad database".repeat(10_000)], ["stats.db-wal", "bad WAL"], ["stats.db-shm", "bad SHM"],
  ]);
  for (const [name, bytes] of damagedFiles) writeFileSync(join(dataDir, name), bytes);
  const verifyOriginals = (directory) => {
    for (const [name, bytes] of damagedFiles) assert.ok(readFileSync(join(directory, name), "utf8") === bytes, name);
  };
  assert.throws(() => restoreBackup(settings), /--quarantine-damaged/);
  verifyOriginals(dataDir);
  assert.equal(lastBackupAt(backupDir), daily.at);

  const fs = require("node:fs");
  const rename = fs.renameSync;
  let fail = true;
  fs.renameSync = (from, to) => {
    if (fail && from === join(dataDir, ".restore-pending", "next", "stats.db")) {
      throw new Error("injected second database replacement failure");
    }
    const fromBackup = from.startsWith(backupDir);
    const toBackup = to.startsWith(backupDir);
    if (fromBackup !== toBackup) throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
    return rename(from, to);
  };
  syncBuiltinESMExports();
  let restored;
  try {
    assert.throws(() => restoreBackup({ ...settings, quarantineDamaged: true }), /replacement failure/);
    verifyOriginals(dataDir);
    assert.ok(!existsSync(join(dataDir, ".restore-pending")));
    assert.ok(!readdirSync(backupDir).some((name) => name.startsWith("damaged-")));
    fail = false;
    restored = restoreBackup({ ...settings, quarantineDamaged: true });
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }
  const quarantine = join(backupDir, restored.quarantineId);
  verifyOriginals(quarantine);
  assert.match(restored.quarantineId, /^damaged-/);
  if (process.platform !== "win32") {
    assert.equal(statSync(quarantine).mode & 0o777, 0o700);
    for (const filename of damagedFiles.keys()) assert.equal(statSync(join(quarantine, filename)).mode & 0o777, 0o600);
  }
  assert.deepEqual(rows(dataDir, "stats.db", "stat_post", "user_id"), [deleted, keep]);
  assert.throws(() => restoreBackup({ ...settings, backupId: restored.quarantineId }), /备份编号无效/);
  assert.equal(lastBackupAt(backupDir), daily.at);
  at(13, 5 * minute - 1);
  createBackup(options);
  assert.ok(existsSync(quarantine));
  at(13, 5 * minute);
  createBackup(options);
  assert.ok(!existsSync(quarantine));
});

test("ACC-cloud-12 管理页显示上次成功时间和 36 小时警告", () => {
  const page = (backupAt, now) => adminPage({ session: { email: "owner@test.invalid" }, users: [], pending: [], backupAt, now });
  assert.match(page(null, start), /class="pill warn">上次备份\s+暂无成功备份/);
  assert.match(page(start, start + backupWarningMs), /class="pill">上次备份\s+<time datetime="2026-01-01T00:00:00.000Z"/);
  assert.match(page(start, start + backupWarningMs + 1), /class="pill warn">上次备份[\s\S]+已超过 36 小时/);
});
