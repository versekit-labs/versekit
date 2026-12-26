import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { openAccountDeletions } from "../src/account-deletions.mjs";
import { feedbackDisplayId, feedbackQuotas, openFeedbackStore } from "../src/feedback-store.mjs";

const exec = promisify(execFile);
const storeModule = new URL("../src/feedback-store.mjs", import.meta.url).href;
const day = 86_400_000;
const burst = 600_000;
const start = Date.UTC(2027, 11, 31, 23, 59);
const user = "01HF7YAT00A000000000000001";
const other = "demo-other";
const text = (clientId, body = "演示反馈") => ({ clientId, body, policyVersion: "demo-v1" });
const image = (clientId, bytes = Buffer.from("demo screenshot")) => ({ clientId, mediaType: "image/png", bytes });

test("ACC-userfb-name-01/03: missing email or empty cleaned name falls back to the stored ID", () => {
  assert.equal(feedbackDisplayId("F-3"), "F-3");
  assert.equal(feedbackDisplayId("F-3", "\u0001\u202E\u2066@example.test"), "F-3");
  assert.equal(feedbackDisplayId("F-3", "<b>\u0001中文\u202E</b>@example.test"), "<b>中文</b>-F-3");
});

function setup(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "hifabu-feedback-"));
  const ledger = openAccountDeletions(dir);
  let now = start;
  const clock = () => now;
  const recordCodes = [];
  const settings = { clock, isDeleting: (id) => ledger.has(id), onError: (code) => recordCodes.push(code), ...options };
  let store = openFeedbackStore(dir, settings);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir, ledger, recordCodes,
    get store() { return store; },
    set now(value) { now = value; },
    restart() {
      store.close();
      store = openFeedbackStore(dir, settings);
    },
    db(run) {
      const db = new DatabaseSync(join(dir, "feedback.db"));
      try {
        return run(db);
      } finally {
        db.close();
      }
    },
    imagePath(userId) {
      const directory = join(dir, "feedback-files", userId);
      const [filename] = readdirSync(directory);
      return join(directory, filename);
    },
  };
}

test("ACC-userfb-store-01 分库、私有截图、幂等、保留旧数据", (t) => {
  const fixture = setup(t);
  const { store, dir, recordCodes } = fixture;
  const request = { ...text("request"), environment: { system: "demo", plugin: "1" }, expectedImages: 1 };
  const { id } = store.submit(user, request);
  assert.deepEqual(store.submit(user, { ...request, environment: { plugin: "1", system: "demo" } }),
    { id, images: [{ position: 1, clientId: "slot-0-1", status: "missing" }] });
  assert.throws(() => store.submit(user, { ...request, body: "变更文字" }), { code: "feedback_conflict" });
  assert.notEqual(store.submit(other, request).id, id);
  assert.equal(store.get(other, id), null);
  store.saveImage(user, id, image("upload"));
  assert.deepEqual(store.saveImage(user, id, image("upload")), { clientId: "upload" });
  assert.throws(() => store.saveImage(user, id, image("upload", Buffer.from("changed"))), { code: "feedback_conflict" });
  assert.equal(store.readImage(other, id, "upload"), null);
  assert.throws(() => store.saveImage(other, id, image("other")), { code: "feedback_gone" });
  assert.deepEqual(recordCodes, ["feedback_conflict", "feedback_conflict", "feedback_gone"]);
  const path = fixture.imagePath(user);
  if (process.platform !== "win32") {
    for (const file of [join(dir, "feedback.db"), path]) assert.equal(statSync(file).mode & 0o777, 0o600);
    for (const folder of [join(dir, "feedback-files"), join(dir, "feedback-files", user)]) {
      assert.equal(statSync(folder).mode & 0o777, 0o700);
    }
  }
  fixture.restart();
  assert.equal(fixture.store.get(user, id).body, request.body);
  assert.deepEqual(fixture.store.readImage(user, id, "upload").bytes, image("upload").bytes);
  fixture.db((db) => {
    assert.equal(db.prepare("SELECT count(*) AS n FROM feedback_usage WHERE user_id = ?").get(user).n, 1);
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all().map((r) => r.name),
      ["feedback", "feedback_cleanup", "feedback_daily_usage", "feedback_event", "feedback_image", "feedback_image_reservation", "feedback_image_slot",
      "feedback_message", "feedback_number", "feedback_reply_images", "feedback_usage"]);
  });
});

test("ACC-userfb-store-01 默认提交限额的精确边界及 UTC 日界线", (t) => {
  const fixture = setup(t);
  const { store } = fixture;
  const dayStart = Date.UTC(2027, 11, 30);
  fixture.now = dayStart;
  store.submit(user, text("long", "例".repeat(4000)));
  assert.throws(() => store.submit(user, text("too-long", "例".repeat(4001))), { code: "feedback_invalid" });
  store.submit(user, text("two"));
  store.submit(user, text("three"));
  fixture.now = dayStart + burst - 1;
  assert.throws(() => store.submit(user, text("four")), { code: "feedback_rate_limited", details: { retryAt: dayStart + burst } });
  for (let index = 4; index <= 10; index++) {
    fixture.now = dayStart + Math.floor((index - 1) / 3) * burst;
    store.submit(user, text(String(index)));
  }
  fixture.now = dayStart + day - 1;
  assert.throws(() => store.submit(user, text("eleven")), { code: "feedback_rate_limited", details: { retryAt: dayStart + day } });
  fixture.now = dayStart + day;
  for (let index = 0; index < 10; index++) {
    fixture.now = dayStart + day + Math.floor(index / 3) * burst;
    store.submit(user, text(`second-${index}`));
  }
  fixture.now = dayStart + 2 * day;
  assert.throws(() => store.submit(user, text("twenty-one")), { code: "feedback_full" });

  for (let index = 0; index < 200; index++) store.submit(`demo-${index}`, text("daily"));
  assert.throws(() => store.submit(other, text("daily")), { code: "feedback_rate_limited" });
  fixture.now = dayStart + 3 * day;
  assert.ok(store.submit(other, text("daily")).id);
});

test("ACC-userfb-store-01 第 201 条提交在同日删号和重启后仍拒绝，UTC 零点恢复额度", (t) => {
  const fixture = setup(t);
  const noon = Date.UTC(2026, 11, 24, 12);
  fixture.now = noon;
  const submit = (n) => fixture.store.submit("user-" + n, { clientId: "first", body: "test", policyVersion: "v1" });
  for (let n = 0; n < 200; n++) submit(n);
  assert.throws(() => submit(200), { code: "feedback_rate_limited" });
  fixture.store.deleteUser("user-0");
  assert.throws(() => submit(200), { code: "feedback_rate_limited" });
  fixture.restart();
  assert.throws(() => submit(200), { code: "feedback_rate_limited" });
  fixture.db((db) => {
    for (const table of ["feedback", "feedback_usage"]) {
      assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE user_id = ?`).get("user-0").n, 0);
    }
    assert.equal(db.prepare("SELECT submissions FROM feedback_daily_usage").get().submissions, 200);
  });
  fixture.now = noon + day / 2;
  assert.ok(submit(200).id);
  fixture.store.cleanup();
  fixture.db((db) => {
    const daily = db.prepare("SELECT utc_day_start, submissions FROM feedback_daily_usage").all();
    assert.deepEqual(daily.map((row) => ({ ...row })), [{ utc_day_start: noon + day / 2, submissions: 1 }]);
  });
});

test("ACC-userfb-store-01 撤回、删除材料和到期不退次数，撤回或结案释放未处理额度", (t) => {
  const fixture = setup(t, { quotas: { accountDailyCount: 3, openCount: 1 } });
  const { store } = fixture;
  const today = Date.UTC(2027, 11, 31);
  const noon = today + day / 2;
  fixture.now = Date.UTC(2026, 11, 31, 12);
  const expired = store.submit(other, text("past")).id;
  fixture.now = noon;
  const first = store.submit(user, text("first")).id;
  assert.throws(() => store.submit(user, text("second")), { code: "feedback_full" });
  store.erase(user, first, { withdraw: true });
  const second = store.submit(user, text("second")).id;
  store.erase(user, second);
  assert.throws(() => store.submit(user, text("third")), { code: "feedback_full" });
  store.updateProgress(user, second, { status: "declined", revision: store.get(user, second).revision });
  const third = store.submit(user, text("third"));
  assert.deepEqual(store.submit(user, text("third")), third);
  assert.throws(() => store.submit(user, text("fourth")), { code: "feedback_rate_limited", details: { retryAt: noon + burst } });
  fixture.now = noon + burst;
  assert.throws(() => store.submit(user, text("fourth")), { code: "feedback_rate_limited", details: { retryAt: today + day } });
  store.cleanup();
  assert.equal(store.get(other, expired).body, null);
  fixture.db((db) => {
    assert.equal(db.prepare("SELECT count(*) AS n FROM feedback_usage WHERE user_id = ?").get(user).n, 3);
    assert.equal(db.prepare("SELECT submissions FROM feedback_daily_usage").get().submissions, 3);
  });
});

test("ACC-userfb-store-01 旧库只补当天全站次数，重复打开不会再加", (t) => {
  const fixture = setup(t, { quotas: { totalDailyCount: 2 } });
  fixture.now = start - day;
  fixture.store.submit(user, text("previous-day"));
  fixture.now = start;
  const { id } = fixture.store.submit(user, text("existing"));
  fixture.db((db) => db.exec("DROP TABLE feedback_daily_usage; DROP TABLE feedback_number; PRAGMA user_version = 1;"));
  fixture.restart();
  fixture.restart();
  assert.deepEqual(fixture.store.submit(user, text("existing")), { id });
  assert.ok(fixture.store.submit(other, text("second")).id);
  assert.throws(() => fixture.store.submit(other, text("third")), { code: "feedback_rate_limited" });
  fixture.db((db) => {
    const daily = db.prepare("SELECT utc_day_start, submissions FROM feedback_daily_usage").all();
    assert.deepEqual(daily.map((row) => ({ ...row })), [{ utc_day_start: Date.UTC(2027, 11, 31), submissions: 2 }]);
  });
});

test("ACC-userfb-submit-03 旧反馈迁移短号，保留请求、补充、截图、事件及清理任务", (t) => {
  const fixture = setup(t);
  const { store } = fixture;
  const request = { ...text("legacy-request"), expectedImages: 1 };
  const { id } = store.submit(user, request);
  const question = store.ask(id, { revision: 1, body: "演示问题" }, "owner");
  store.reply(user, id, {
    revision: question.revision, round: question.round, clientId: "legacy-reply", body: "演示补充",
    policyVersion: request.policyVersion, expectedImages: 1,
  });
  const upload = { requestId: request.clientId, policyVersion: request.policyVersion, position: 1 };
  const bytes = image("legacy-image").bytes;
  const lease = store.reserveImage(user, id, upload, bytes.length, burst);
  store.finishImage(user, id, upload, lease.ticket, "image/png", bytes, bytes);
  const oldDetail = store.show(null, id);
  fixture.now = start + 1;
  const erased = store.submit(user, text("awaiting-cleanup")).id;
  const uuid = "00000000-1111-4222-8333-444444444444";
  const erasedUuid = "00000000-1111-4222-8333-555555555555";
  fixture.db((db) => {
    db.prepare("UPDATE feedback SET erased_at = ?, body = NULL WHERE id = ?").run(start, erased);
    db.prepare("INSERT INTO feedback_cleanup VALUES (?, ?)").run(erased, start);
    db.exec("BEGIN; PRAGMA defer_foreign_keys = ON;");
    for (const [shortId, oldId] of [[id, uuid], [erased, erasedUuid]]) {
      db.prepare("UPDATE feedback SET id = ? WHERE id = ?").run(oldId, shortId);
      for (const table of ["feedback_message", "feedback_image", "feedback_event", "feedback_usage", "feedback_cleanup",
        "feedback_reply_images", "feedback_image_slot", "feedback_image_reservation"]) {
        db.prepare(`UPDATE ${table} SET feedback_id = ? WHERE feedback_id = ?`).run(oldId, shortId);
      }
    }
    db.exec("DROP TABLE feedback_number; PRAGMA user_version = 2; COMMIT;");
  });
  fixture.restart();
  assert.equal(id, "F-1");
  assert.deepEqual(fixture.store.show(null, id), oldDetail);
  assert.deepEqual(fixture.store.readImage(user, id, "slot-0-1").bytes, bytes);
  assert.equal(fixture.store.submit(user, request).id, id);
  assert.equal(fixture.store.show(user, uuid), null);
  assert.equal(fixture.store.show(other, id), null);
  fixture.db((db) => {
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(db.prepare("SELECT feedback_id FROM feedback_cleanup").get().feedback_id, "F-2");
  });

  fixture.store.deleteUser(user);
  fixture.restart();
  fixture.db((db) => db.exec(`CREATE TRIGGER demo_failed_submission BEFORE INSERT ON feedback_event
    BEGIN SELECT RAISE(ABORT, 'demo rollback'); END;`));
  assert.throws(() => fixture.store.submit(other, text("new")), /demo rollback/);
  fixture.db((db) => db.exec("DROP TRIGGER demo_failed_submission;"));
  assert.deepEqual(fixture.store.submit(other, text("new")), { id: "F-3" });
});

test("ACC-userfb-store-01 截图累计张数、单张字节和两级容量各自限额", (t) => {
  const fixture = setup(t, { quotas: { accountImageBytes: 5 * 1024 ** 2, totalImageBytes: 6 * 1024 ** 2 } });
  const { store } = fixture;
  const { id } = store.submit(user, text("first"));
  const second = store.submit(user, text("second")).id;
  const third = store.submit(other, text("third")).id;
  const fourth = store.submit("demo-third", text("fourth")).id;
  const miB = 1024 ** 2;
  assert.equal(feedbackQuotas.accountImageBytes, 100 * miB);
  assert.equal(feedbackQuotas.totalImageBytes, 2048 * miB);
  assert.throws(() => store.saveImage(user, id, image("over", Buffer.alloc(4 * miB + 1))), { code: "feedback_image_rejected" });
  store.saveImage(user, id, image("original", Buffer.alloc(4 * miB)));
  store.saveImage(user, id, image("reply-1", Buffer.alloc(miB - 1)));
  store.saveImage(user, id, image("reply-2", Buffer.alloc(1)));
  assert.throws(() => store.saveImage(user, id, image("reply-3")), { code: "feedback_full" });
  assert.throws(() => store.saveImage(user, second, image("new-feedback")), { code: "feedback_full" });
  store.saveImage(other, third, image("exact", Buffer.alloc(miB)));
  assert.throws(() => store.saveImage("demo-third", fourth, image("total")), { code: "feedback_full" });
  store.erase(user, id);
  store.saveImage("demo-third", fourth, image("released-space"));
});

test("ACC-userfb-store-01 独立连接并发提交，账号和全站额度不会超扣", async (t) => {
  const fixture = setup(t);
  const script = `
    import { openFeedbackStore } from ${JSON.stringify(storeModule)};
    const [dir, userId, prefix] = process.argv.slice(1);
    const store = openFeedbackStore(dir, { clock: () => ${start}, quotas: { totalDailyCount: 5 } });
    const results = [];
    try {
      for (let index = 0; index < 8; index++) {
        const clientId = index === 0 ? "shared" : prefix + index;
        try {
          results.push(store.submit(userId, { clientId, body: "演示", policyVersion: "demo-v1" }).id);
        } catch (error) {
          if (error.code !== "feedback_rate_limited") throw error;
        }
      }
    } finally {
      store.close();
    }
    console.log(JSON.stringify(results));`;
  async function send(account, prefix) {
    const { stdout } = await exec(process.execPath, ["--input-type=module", "-e", script, fixture.dir, account, prefix]);
    return JSON.parse(stdout);
  }
  // Hit the per-account boundary before racing for the remaining global capacity.
  const same = await Promise.all([send(user, "a"), send(user, "b")]);
  assert.equal(same[0][0], same[1][0]);
  assert.equal(new Set(same.flat()).size, 3);
  const site = await Promise.all([send(other, "a"), send("demo-third", "b")]);
  assert.equal(new Set(site.flat()).size, 2);
  assert.deepEqual([...new Set([...same.flat(), ...site.flat()])].sort(), ["F-1", "F-2", "F-3", "F-4", "F-5"]);
  fixture.db((db) => {
    assert.equal(db.prepare("SELECT count(*) AS n FROM feedback_usage").get().n, 5);
    assert.equal(db.prepare("SELECT submissions FROM feedback_daily_usage").get().submissions, 5);
  });
});

test("ACC-userfb-store-02 / ACC-userfb-mine-06 假时钟验证跨年到期、重开与撤回", (t) => {
  const fixture = setup(t);
  const { store } = fixture;
  const closed = store.submit(user, text("closed")).id;
  const open = store.submit(other, text("open")).id;
  const withdrawn = store.submit(other, text("withdrawn")).id;
  store.saveImage(user, closed, image("original"));
  const path = fixture.imagePath(user);
  store.saveImage(other, withdrawn, image("withdrawn"));
  store.erase(other, withdrawn, { withdraw: true });
  assert.equal(store.get(other, withdrawn), null);
  assert.equal(store.readImage(other, withdrawn, "withdrawn"), null);
  assert.throws(() => store.submit(other, text("withdrawn")), { code: "feedback_gone" });
  const annual = Date.UTC(2028, 11, 31, 23, 59);
  assert.equal(store.get(other, open).expiresAt, annual);
  fixture.db((db) => db.prepare(`
    INSERT INTO feedback_message (feedback_id, round, sender, client_id, body, created_at)
    VALUES (?, 1, 'submitter', 'demo-reply', '演示补充原文', ?)
  `).run(closed, start));

  fixture.now = start + 2 * day;
  store.updateProgress(user, closed, { revision: 1, status: "declined", evidence: { reason: "演示原因" } });
  const expiresAt = start + 92 * day;
  assert.equal(store.get(user, closed).expiresAt, expiresAt);
  fixture.now = start + 12 * day;
  store.updateProgress(user, closed, { revision: 2, status: "received", undo: true });
  store.updateProgress(user, closed, { revision: 3, status: "declined", evidence: { reason: "演示修订" } });
  assert.equal(store.get(user, closed).expiresAt, expiresAt);
  fixture.now = expiresAt - 1;
  store.cleanup();
  assert.ok(store.get(user, closed).body);
  assert.ok(store.readImage(user, closed, "original"));
  fixture.now = expiresAt;
  assert.equal(store.get(user, closed).body, null);
  assert.equal(store.readImage(user, closed, "original"), null);
  assert.equal(existsSync(path), true, "在清理落盘前也不可读");
  store.cleanup();
  assert.equal(existsSync(path), false);
  assert.equal(store.get(user, closed).status, "declined");
  assert.throws(() => store.submit(user, text("closed")), { code: "feedback_gone" });
  assert.throws(() => store.saveImage(user, closed, image("late")), { code: "feedback_gone" });
  fixture.db((db) => assert.equal(db.prepare("SELECT count(*) AS n FROM feedback_message").get().n, 0));
  assert.equal(readFileSync(join(fixture.dir, "feedback.db")).includes(Buffer.from("演示补充原文")), false);

  fixture.now = annual - 1;
  assert.ok(store.get(other, open).body);
  store.updateProgress(other, open, { revision: 1, status: "declined" });
  assert.equal(store.get(other, open).expiresAt, annual);
  fixture.now = annual;
  store.cleanup();
  assert.equal(store.get(other, open).body, null);
  fixture.now = Date.UTC(2032, 1, 29, 12);
  const leap = store.submit(other, text("leap")).id;
  assert.equal(store.get(other, leap).expiresAt, Date.UTC(2033, 1, 28, 12));
});

test("ACC-userfb-store-02 删号挡住在途截图，文件删除失败后重启继续，另一个账号保持可读", async (t) => {
  const fixture = setup(t, { quotas: { totalImageBytes: 2 * image("original").bytes.length } });
  const { store, ledger, dir } = fixture;
  const { id } = store.submit(user, text("delete"));
  const kept = store.submit(other, text("keep")).id;
  store.saveImage(user, id, image("original"));
  store.saveImage(other, kept, image("keep"));
  const path = fixture.imagePath(user);
  const original = path + ".saved";
  renameSync(path, original);
  mkdirSync(path);
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const ledgerModule = new URL("../src/account-deletions.mjs", import.meta.url).href;
  const source = `
    import { parentPort, workerData } from "node:worker_threads";
    import { openFeedbackStore } from ${JSON.stringify(storeModule)};
    import { openAccountDeletions } from ${JSON.stringify(ledgerModule)};
    const { dir, id, user, gate, start } = workerData;
    const ledger = openAccountDeletions(dir);
    const store = openFeedbackStore(dir, {
      clock: () => start,
      isDeleting(accountId) {
        parentPort.postMessage("in-flight");
        if (Atomics.wait(gate, 0, 0, 5000) === "timed-out") throw new Error("missing deletion signal");
        return ledger.has(accountId);
      },
    });
    try {
      store.saveImage(user, id, { clientId: "late", mediaType: "image/png", bytes: Buffer.from("demo") });
      parentPort.postMessage("unexpected write");
    } catch (error) {
      parentPort.postMessage(error.code ?? error.message);
    } finally {
      store.close();
    }
  `;
  const uploader = new Worker(new URL(`data:text/javascript,${encodeURIComponent(source)}`),
    { workerData: { dir, id, user, gate, start } });
  t.after(() => uploader.terminate());
  assert.deepEqual(await once(uploader, "message"), ["in-flight"]);
  const uploaded = once(uploader, "message");
  ledger.record(user, start, false, { localCleanupPending: true });
  Atomics.store(gate, 0, 1);
  Atomics.notify(gate, 0);
  assert.throws(() => store.deleteUser(user), /EPERM|EISDIR|EACCES/);
  assert.deepEqual(await uploaded, ["account_delete_in_progress"]);
  assert.equal(store.readImage(user, id, "original"), null);
  fixture.db((db) => {
    assert.equal(db.prepare("SELECT body FROM feedback WHERE id = ?").get(id).body, null);
    assert.equal(db.prepare("SELECT count(*) AS n FROM feedback_cleanup").get().n, 1);
  });
  assert.ok(store.readImage(other, kept, "keep"));
  assert.throws(() => store.saveImage(other, kept, image("additional")), { code: "feedback_full" });
  fixture.restart();
  assert.equal(fixture.store.get(user, id), null);
  rmdirSync(path);
  renameSync(original, path);
  writeFileSync(join(dir, "feedback-files", user, "12345678-1234-1234-1234-123456789012.img"), "interrupted write");
  fixture.store.deleteUser(user);
  assert.equal(existsSync(join(dir, "feedback-files", user)), false);
  fixture.db((db) => {
    for (const table of ["feedback_message", "feedback_image", "feedback_event", "feedback_usage", "feedback_cleanup"]) {
      assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE feedback_id = ?`).get(id).n, 0);
    }
  });
  assert.deepEqual(fixture.store.readImage(other, kept, "keep").bytes, image("keep").bytes);
  assert.deepEqual(fixture.store.saveImage(other, kept, image("additional")), { clientId: "additional" });
  assert.throws(() => fixture.store.submit(user, text("delete")), { code: "account_delete_in_progress" });
});
