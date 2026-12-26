// The runner loop is the part that can silently lose work, so the tests here are about failure:
// a crashed process, a handler that throws, one account that must not run two jobs at once.
import { execFile } from "node:child_process";
import { test, before, beforeEach } from "node:test";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-runner-"));

const core = await import("../src/index.mjs");
const { createRunner, MAX_ATTEMPTS, BACKOFF_MS } = await import("../src/runner.mjs");
const { collectBudgetDay, getCollectBudget, nextCollectBudgetWindow, pauseAccount, migrateInternationalSubmissions, recordTikTokSubmission } = await import("../src/store.mjs");

const { applyTerminalFailure, publishSubmissionLedger, INTERNATIONAL_SUBMISSION_PLATFORMS } = await import("../src/publish-flow.mjs");
const { buildHandlers } = await import("../src/adapters.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { attachVersion } = await import("./fixtures/attach-version.mjs");
const db = () => core.open();
let n = 0;

function seedPublish(accountId = "a1") {
  const id = `p${++n}`;
  const workId = `w${n}`;
  db().prepare("INSERT INTO work (id, title, asset_path, created_at) VALUES (?,?,?,?)").run(workId, `t${n}`, "/tmp/a.mp4", Date.now());
  db()
    .prepare("INSERT INTO publish (id, work_id, account_id, created_at, updated_at) VALUES (?,?,?,?,?)")
    .run(id, workId, accountId, Date.now(), Date.now());
  return id;
}

before(() => {
  core.migrate();
  db().prepare("INSERT INTO account (id, platform, handle, created_at) VALUES ('a1','tiktok','@x',1)").run();
  db().prepare("INSERT INTO account (id, platform, handle, created_at) VALUES ('a2','bilibili','@y',1)").run();
});

beforeEach(() => {
  db().exec("DELETE FROM run; DELETE FROM collect_budget; UPDATE account SET paused_until=NULL, pause_reason=NULL, is_manual=0");
});

test("a queued job runs once and ends done", async () => {
  const p = seedPublish();
  core.enqueue({ kind: "publish", targetType: "publish", targetId: p, lane: "a1" });
  let calls = 0;
  const runner = createRunner({ handlers: { publish: async () => { calls++; } }, log: () => {} });
  const started = await runner.tick();
  assert.equal(started, 1);
  assert.equal(calls, 1);
  assert.equal(db().prepare("SELECT state FROM run").get().state, "done");
});

test("a throwing handler requeues with backoff, then fails at MAX_ATTEMPTS", async () => {
  const p = seedPublish();
  const runId = core.enqueue({ kind: "publish", targetType: "publish", targetId: p, lane: "a1" });
  const runner = createRunner({
    handlers: { publish: async () => { throw new Error("平台 500"); } },
    log: () => {},
  });
  await runner.tick();
  let row = db().prepare("SELECT * FROM run WHERE id=?").get(runId);
  assert.equal(row.state, "queued");
  assert.equal(row.attempts, 1);
  assert.ok(row.run_after > Date.now(), "应排到退避之后就绪");
  assert.match(row.last_error, /平台 500/);

  // 让退避立即到期，跑满剩余次数
  for (let i = 1; i < MAX_ATTEMPTS; i++) {
    db().prepare("UPDATE run SET run_after=? WHERE id=?").run(0, runId);
    await runner.tick();
  }
  row = db().prepare("SELECT * FROM run WHERE id=?").get(runId);
  assert.equal(row.state, "failed");
  assert.equal(row.attempts, MAX_ATTEMPTS);
  const evt = db().prepare("SELECT type FROM event WHERE type='run.failed'").get();
  assert.ok(evt, "失败要留下事件，否则没人知道");
});

test("one lane never runs two jobs at the same time", async () => {
  seedPublish("a1");
  const p2 = seedPublish("a1");
  core.enqueue({ kind: "publish", targetType: "publish", targetId: p2, lane: "a1" });
  core.enqueue({ kind: "publish", targetType: "publish", targetId: "p_" + n, lane: "a1" });

  let concurrent = 0;
  let max = 0;
  const runner = createRunner({
    concurrency: 5,
    handlers: {
      publish: async () => {
        concurrent++;
        max = Math.max(max, concurrent);
        await new Promise((r) => setTimeout(r, 30));
        concurrent--;
      },
    },
    log: () => {},
  });
  await runner.tick();
  assert.equal(max, 1, "同一账号并发跑两个发布 = 风控");
});

test("different lanes do run in parallel", async () => {
  core.enqueue({ kind: "publish", targetType: "publish", targetId: seedPublish("a1"), lane: "a1" });
  core.enqueue({ kind: "publish", targetType: "publish", targetId: seedPublish("a2"), lane: "a2" });
  let concurrent = 0;
  let max = 0;
  const runner = createRunner({
    concurrency: 5,
    handlers: {
      publish: async () => {
        concurrent++;
        max = Math.max(max, concurrent);
        await new Promise((r) => setTimeout(r, 30));
        concurrent--;
      },
    },
    log: () => {},
  });
  await runner.tick();
  assert.equal(max, 2);
});

test("an expired lease is recovered instead of the work being lost", async () => {
  const p = seedPublish();
  const runId = core.enqueue({ kind: "publish", targetType: "publish", targetId: p, lane: "a1" });
  // 模拟进程被杀：任务停在 running，租约已过期
  db().prepare("UPDATE run SET state='running', lease_until=? WHERE id=?").run(Date.now() - 1000, runId);
  const runner = createRunner({ handlers: { publish: async () => {} }, log: () => {} });
  await runner.tick();
  const row = db().prepare("SELECT state, attempts FROM run WHERE id=?").get(runId);
  assert.equal(row.state, "done");
  assert.equal(row.attempts, 1);
});

test("run_after in the future keeps the job parked", async () => {
  const p = seedPublish();
  const runId = core.enqueue({ kind: "publish", targetType: "publish", targetId: p, lane: "a1", runAfter: Date.now() + 60_000 });
  const runner = createRunner({ handlers: { publish: async () => {} }, log: () => {} });
  assert.equal(await runner.tick(), 0);
  assert.equal(db().prepare("SELECT state FROM run WHERE id=?").get(runId).state, "queued");
});

test("unknown kinds fail loudly instead of spinning", async () => {
  core.enqueue({ kind: "mystery", targetType: "x", targetId: "y" });
  const runner = createRunner({ handlers: {}, log: () => {} });
  await runner.tick();
  assert.equal(db().prepare("SELECT state FROM run").get().state, "failed");
});

test("backoff schedule is monotonic", () => {
  for (let i = 1; i < BACKOFF_MS.length; i++) assert.ok(BACKOFF_MS[i] > BACKOFF_MS[i - 1]);
});

test("ACC-data-00 风控和出口变化挡住所有任务，分别恢复，不改手动模式", async () => {
  let at = Date.UTC(2026, 11, 5, 4);
  let held = ["a2"];
  const account1 = "a1";
  const account2 = "a2";
  const kinds = ["publish", "collect", "list", "list_head", "check", "another"];
  function queue(kind, accountId) {
    const isPublish = kind === "publish" || kind === "collect";
    core.enqueue({
      kind,
      targetType: isPublish ? "publish" : "account",
      targetId: isPublish ? seedPublish(accountId) : accountId,
    });
  }
  for (const kind of kinds) {
    queue(kind, account1);
    queue(kind, account2);
  }
  db().prepare("UPDATE account SET is_manual=1 WHERE id=?").run(account1);
  const until = at + 1000;
  pauseAccount(account1, { until, reason: "平台要求验证", source: "check" });
  const calls = [];
  const handler = async (run) => calls.push([run.lane, run.kind]);
  const runner = createRunner({ now: () => at, heldLanes: () => held, handlers: Object.fromEntries(kinds.map((kind) => [kind, handler])) });
  assert.equal(await runner.tick(), 0);
  assert.deepEqual(calls, []);
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM run WHERE state='queued' AND attempts=0").get().n, kinds.length * 2);
  assert.deepEqual(getCollectBudget(account2, collectBudgetDay("bilibili", at)), { sessions: 0, pages: 0 });

  at = until;
  const state = () => db().prepare("SELECT paused_until, pause_reason, is_manual FROM account WHERE id=?").get(account1);
  assert.equal(state().paused_until, until);
  // 四种任务共享三次会话；发布和其他任务可领。
  while (await runner.tick()) {}
  assert.deepEqual(calls.map(([lane]) => lane), Array(5).fill(account1));
  assert.deepEqual({ ...state() }, { paused_until: null, pause_reason: null, is_manual: 1 });
  held = [];
  while (await runner.tick()) {}
  assert.deepEqual(calls.slice(5).map(([lane]) => lane), Array(5).fill(account2));
});

test("ACC-data-00 重试和租约过期各占一次会话，额度满后等到北京时间次日 09:00", async () => {
  let at = Date.UTC(2026, 11, 5, 15, 59);
  const id = core.enqueue({ kind: "list", targetType: "account", targetId: "a2" });
  let calls = 0;
  const options = {
    now: () => at,
    leaseMs: 100,
    handlers: { list: async () => { calls++; throw new Error("临时断线"); } },
  };
  const runner = createRunner(options);
  assert.equal(await runner.tick(), 1);
  at += BACKOFF_MS[0] - 2000;
  db().prepare("UPDATE run SET run_after=? WHERE id=?").run(at, id);
  assert.equal(runner.claim().id, id, "第二次领取，进程随即中断");
  at += 200;
  const restarted = createRunner(options);
  assert.equal(await restarted.tick(), 1);
  assert.equal(calls, 2);
  assert.deepEqual({ ...getCollectBudget("a2", "2026-12-05") }, { sessions: 3, pages: 0 });
  const pending = core.enqueue({ kind: "check", targetType: "account", targetId: "a2" });
  const getRun = db().prepare("SELECT state, attempts, run_after, last_error FROM run WHERE id=?");
  const checkRunner = createRunner({ ...options, handlers: { check: async () => { calls++; } } });
  assert.equal(await checkRunner.tick(), 0);
  const deferral = getRun.get(pending);
  const nextWindow = Date.UTC(2026, 11, 6, 1);
  assert.equal(deferral.run_after, nextWindow);
  assert.equal(deferral.attempts, 0);
  assert.match(deferral.last_error, /采集额度已用完/);
  at = nextWindow - 1;
  assert.equal(await checkRunner.tick(), 0);
  at++;
  assert.equal(await checkRunner.tick(), 1);
  assert.equal(getRun.get(pending).state, "done");
  assert.deepEqual({ ...getCollectBudget("a2", "2026-12-06") }, { sessions: 1, pages: 0 });
});

test("ACC-data-00 小红书各次会话共用 12 页额度，满额后其他账号仍能领取", async () => {
  db().prepare("INSERT INTO account (id, platform, handle, created_at) VALUES ('xhs','xiaohongshu','@z',1)").run();
  const at = Date.UTC(2026, 11, 5, 4);
  db().prepare("INSERT INTO collect_budget VALUES ('xhs','2026-12-05',1,11)").run();
  let pages = [];
  const runner = createRunner({
    now: () => at,
    handlers: {
      list: async (_run, { beforePage }) => { pages = [beforePage(), beforePage()]; },
      check: async () => {},
    },
  });
  core.enqueue({ kind: "list", targetType: "account", targetId: "xhs" });
  assert.equal(await runner.tick(), 1);
  assert.deepEqual(pages, [true, false]);
  assert.deepEqual({ ...getCollectBudget("xhs", "2026-12-05") }, { sessions: 2, pages: 12 });
  const held = core.enqueue({ kind: "check", targetType: "account", targetId: "xhs", priority: 1 });
  const free = core.enqueue({ kind: "check", targetType: "account", targetId: "a2" });
  assert.equal(await runner.tick(), 1);
  const getRun = db().prepare("SELECT state, run_after FROM run WHERE id=?");
  assert.equal(getRun.get(held).run_after, Date.UTC(2026, 11, 6, 1));
  assert.equal(getRun.get(free).state, "done");
});

test("ACC-data-00 TikTok 和 YouTube 账本换日与顺延按本机日历", () => {
  const at = new Date(2026, 11, 5, 23, 59).getTime();
  const nextWindow = new Date(2026, 11, 6, 9).getTime();
  for (const platform of ["tiktok", "tiktok-api", "youtube"]) {
    assert.equal(collectBudgetDay(platform, at), "2026-12-05");
    assert.equal(collectBudgetDay(platform, at + 60_000), "2026-12-06");
    assert.equal(nextCollectBudgetWindow(platform, at), nextWindow);
  }
});

test("ACC-data-00 列表任务上报风控后停三天并记录原始错误，不重试", async () => {
  const at = Date.UTC(2026, 11, 5, 6);
  const runId = core.enqueue({ kind: "list", targetType: "account", targetId: "a2", priority: 1 });
  core.enqueue({ kind: "check", targetType: "account", targetId: "a2" });
  const runner = createRunner({
    now: () => at,
    handlers: {
      list: async () => { throw Object.assign(new Error("平台要求验证"), { platformCode: "bilibili_risk_control" }); },
      check: async () => assert.fail("暂停中的账号不能领取登录检查"),
    },
  });
  assert.equal(await runner.tick(), 1);
  assert.equal(await runner.tick(), 0);
  const run = db().prepare("SELECT state, attempts FROM run WHERE id=?").get(runId);
  assert.deepEqual({ ...run }, { state: "failed", attempts: 1 });
  const until = at + 3 * 864e5;
  assert.equal(db().prepare("SELECT paused_until FROM account WHERE id='a2'").get().paused_until, until);
  const event = db().prepare("SELECT payload_json FROM event WHERE dedupe_key=?").get(`run:${runId}:failed`);
  const payload = JSON.parse(event.payload_json);
  assert.equal(payload.pausedUntil, until);
  assert.equal(payload.error_code, "platform_reject");
  assert.equal(payload.platform_error, "bilibili_risk_control");
  assert.equal(payload.message, "平台要求验证");
});


const publishRow = (id) => db().prepare("SELECT * FROM publish WHERE id=?").get(id);
const runRow = (id) => db().prepare("SELECT * FROM run WHERE id=?").get(id);

function queuedPublish(accountId = "a1") {
  const id = seedPublish(accountId);
  const runId = core.enqueue({ kind: "publish", targetType: "publish", targetId: id, lane: accountId });
  return { id, runId };
}

test("ACC-intl-submit-01 两个进程共用 SQLite，每条海外路径都只能有一个提交者", async () => {
  const run = promisify(execFile);
  const flow = new URL("../src/publish-flow.mjs", import.meta.url).href;
  const coreFile = new URL("../src/index.mjs", import.meta.url).href;
  const child = `
    import { open } from ${JSON.stringify(coreFile)};
    import { publishSubmissionLedger, INTERNATIONAL_SUBMISSION_PLATFORMS } from ${JSON.stringify(flow)};
    open().exec("PRAGMA busy_timeout=5000");
    for (const platform of INTERNATIONAL_SUBMISSION_PLATFORMS) {
      if (publishSubmissionLedger(platform).reserve("cross-process")) console.log(platform);
    }
  `;
  const results = await Promise.all([1, 2].map(() =>
    run(process.execPath, ["--input-type=module", "--eval", child])));
  const submissions = results.flatMap(({ stdout }) => stdout.trim().split(/\s+/).filter(Boolean)).sort();
  assert.deepEqual(submissions, [...INTERNATIONAL_SUBMISSION_PLATFORMS].sort());
});

test("ACC-intl-submit-08 启动筛查原子化，首次升级、重复启动及旧版重领分别处理", async () => {
  const old = queuedPublish();
  core.transitionPublish(old.id, "auto_running");
  db().prepare("UPDATE run SET last_error='旧版断线' WHERE id=?").run(old.runId);

  const failed = queuedPublish();
  core.transitionPublish(failed.id, "auto_running");
  core.transitionPublish(failed.id, "failed", { patch: { error_code: "network_unreachable" } });
  const waiting = queuedPublish();
  core.transitionPublish(waiting.id, "auto_running");
  core.transitionPublish(waiting.id, "failed", { patch: { error_code: "asset_invalid" } });
  const newDraft = queuedPublish();

  const modern = queuedPublish();
  core.transitionPublish(modern.id, "auto_running");
  const now = Date.now();
  const runner = createRunner({ now: () => now });
  // 只领取这条正在运行的稿，模拟在提交边界前重启。
  db().prepare("UPDATE run SET run_after=? WHERE id<>?").run(now + 60_000, modern.runId);
  assert.equal(runner.claim().id, modern.runId);

  db().exec(`CREATE TEMP TRIGGER fail_intl_upgrade BEFORE UPDATE ON publish
    WHEN NEW.id='${failed.id}' AND NEW.error_code='result_unconfirmed'
    BEGIN SELECT RAISE(ABORT,'upgrade interrupted'); END`);
  try {
    assert.throws(() => migrateInternationalSubmissions(), /upgrade interrupted/);
    assert.equal(publishRow(old.id).state, "auto_running");
    assert.equal(runRow(old.runId).state, "queued");
  } finally {
    db().exec("DROP TRIGGER fail_intl_upgrade");
  }

  migrateInternationalSubmissions();
  assert.equal(publishRow(old.id).state, "notify_pending");
  assert.equal(runRow(old.runId).state, "canceled");
  assert.equal(publishRow(failed.id).state, "failed");
  assert.equal(publishRow(failed.id).error_code, "result_unconfirmed");
  assert.equal(publishRow(waiting.id).error_code, "asset_invalid");
  assert.equal(publishRow(newDraft.id).state, "queued");
  assert.equal(publishRow(modern.id).state, "auto_running");
  const retry = createCoreHandlers({ offline: true })["publish.retry"];
  assert.equal((await retry({ publishId: failed.id, again: true })).requiresConfirmation, true);
  assert.equal((await retry({ publishId: failed.id, again: true })).state, "queued");

  // 旧版重领不再迁移 auto_running，也可以不增加尝试次数。
  db().prepare("UPDATE run SET heartbeat_at=?, lease_until=? WHERE id=?").run(now + 1, now + 2, modern.runId);
  migrateInternationalSubmissions();
  assert.equal(publishRow(modern.id).error_code, "result_unconfirmed");
  assert.equal(runRow(modern.runId).state, "canceled");
  assert.equal(publishRow(failed.id).state, "queued", "人工确认重发后的新队列不能被启动迁移撤回");
  const events = db().prepare("SELECT count(*) AS n FROM event WHERE publish_id=?").get(modern.id).n;
  migrateInternationalSubmissions();
  assert.equal(db().prepare("SELECT count(*) AS n FROM event WHERE publish_id=?").get(modern.id).n, events);
});

for (const platform of INTERNATIONAL_SUBMISSION_PLATFORMS) {
  const account = `recovery-${platform}`;
  const result = { state: "published", id: "remote-id", url: "https://example.test/video", visibility: "public" };
  const setupRecovery = () => {
    db().prepare("INSERT OR IGNORE INTO account (id,platform,handle,created_at) VALUES (?,?,?,1)").run(account, platform, account);
    const { id, runId } = queuedPublish(account);
    attachVersion(db(), id);
    const ledger = publishSubmissionLedger(platform);
    const reserve = () => {
      const token = ledger.reserve(id);
      assert.ok(token);
      if (platform !== "tiktok") assert.ok(ledger.setPlatformId(id, token, result.id));
    };
    return { id, runId, reserve };
  };

  test(`ACC-intl-submit-02 ${platform} 最后一次提交返回后写库中断，恢复时不重发`, async () => {
    const { id, runId, reserve } = setupRecovery();
    let submits = 0;
    let reads = 0;
    const handlers = buildHandlers([{ platform, publish: "api", collect: "none", adapter: {
      publish() { reserve(); submits++; return result; },
      ...(platform === "tiktok" ? {} : {
        recoverSubmission() { reads++; return { status: "success", result }; },
      }),
    } }]);
    const worker = createRunner({ handlers, onRunFailed: (run, err) => applyTerminalFailure(run.target_id, err) });
    db().prepare("UPDATE run SET attempts=? WHERE id=?").run(MAX_ATTEMPTS - 1, runId);
    db().exec("CREATE TEMP TRIGGER interrupt_result BEFORE UPDATE ON publish WHEN NEW.state='published' BEGIN SELECT RAISE(ABORT,'result write interrupted'); END");
    try {
      await worker.tick();
    } finally {
      db().exec("DROP TRIGGER interrupt_result");
    }
    await worker.tick();
    assert.equal(submits, 1);
    assert.equal(runRow(runId).state, "done");
    assert.equal(reads, platform === "tiktok" ? 0 : 1);
    assert.equal(publishRow(id).state, platform === "tiktok" ? "notify_pending" : "published");
    assert.equal(publishRow(id).error_code, platform === "tiktok" ? "result_unconfirmed" : null);
  });

  if (platform === "tiktok") continue;
  test(`ACC-intl-submit-04/06 ${platform} 两个清扫者对同一平台编号只回读一次`, async () => {
    const { id, runId, reserve } = setupRecovery();
    const pending = Promise.withResolvers();
    let reads = 0;
    const handlers = buildHandlers([{ platform, publish: "api", collect: "none", adapter: {
      publish() { assert.fail("清扫不能重新提交"); },
      recoverSubmission() { reads++; return pending.promise; },
    } }]);
    core.transitionPublish(id, "auto_running");
    reserve();
    db().prepare("UPDATE run SET state='running', lease_until=0 WHERE id=?").run(runId);
    const first = createRunner({ handlers }).sweep();
    const second = createRunner({ handlers }).sweep();
    pending.resolve({ status: "success", result });
    await Promise.all([first, second]);
    assert.equal(reads, 1);
    assert.equal(publishRow(id).state, "published");
    assert.equal(runRow(runId).state, "done");
  });

  test(`ACC-intl-submit-04/06 ${platform} 回读后的写库中断也不再次查询`, async () => {
    const { id, runId, reserve } = setupRecovery();
    let reads = 0;
    const handlers = buildHandlers([{ platform, publish: "api", collect: "none", adapter: {
      publish() { assert.fail("恢复不能重新提交"); },
      recoverSubmission() { reads++; return { status: "success", result }; },
    } }]);
    core.transitionPublish(id, "auto_running");
    reserve();
    db().prepare("UPDATE run SET state='running', lease_until=0 WHERE id=?").run(runId);
    db().exec("CREATE TEMP TRIGGER interrupt_recovery BEFORE UPDATE ON publish WHEN NEW.state='published' BEGIN SELECT RAISE(ABORT,'recovery write interrupted'); END");
    try {
      await assert.rejects(createRunner({ handlers }).sweep(), /recovery write interrupted/);
    } finally {
      db().exec("DROP TRIGGER interrupt_recovery");
    }
    await createRunner({ handlers }).sweep();
    assert.equal(reads, 1);
    assert.equal(publishRow(id).error_code, "result_unconfirmed");
    assert.equal(runRow(runId).state, "done");
  });
}

test("ACC-intl-submit-02 只读核对用自己的超时，超时后不再查询", async () => {
  const { id, runId } = queuedPublish();
  core.transitionPublish(id, "auto_running");
  const ledger = publishSubmissionLedger("tiktok");
  const reservation = ledger.reserve(id);
  ledger.setPlatformId(id, reservation, "remote-id");
  db().prepare("UPDATE run SET state='running', lease_until=0, attempts=? WHERE id=?").run(MAX_ATTEMPTS - 1, runId);
  let reads = 0;
  let signal;
  const handlers = buildHandlers([{ platform: "tiktok", publish: "web", collect: "none", adapter: {
    publish() { assert.fail("恢复不能重新提交"); },
    recoverSubmission({ signal: recoverySignal }) {
      reads++;
      signal = recoverySignal;
      return new Promise(() => {});
    },
  } }], { publishTimeoutMs: 25 });
  await createRunner({ handlers }).sweep();
  await createRunner({ handlers }).sweep();
  assert.equal(reads, 1);
  assert.equal(signal.aborted, true);
  assert.equal(publishRow(id).error_code, "result_unconfirmed");
  assert.equal(runRow(runId).state, "done");
  assert.equal(runRow(runId).attempts, MAX_ATTEMPTS - 1);
});

test("ACC-intl-submit-07 迟到的只读查询不能覆盖经确认的人工重发", async () => {
  const { id, runId } = queuedPublish();
  core.transitionPublish(id, "auto_running");
  const ledger = publishSubmissionLedger("tiktok");
  const reservation = ledger.reserve(id);
  ledger.setPlatformId(id, reservation, "old");
  const entered = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const adapter = {
    platform: "tiktok", publish: "web", collect: "none", adapter: {
      publishClickError: () => ledger.hasPublishClick(id) && Object.assign(new Error("请到 TikTok 核对"), { code: "result_unconfirmed" }),
      recoverSubmission() { entered.resolve(); return answer.promise; },
    },
  };
  const handlers = buildHandlers([adapter]);
  db().prepare("UPDATE run SET state='running', lease_until=0, attempts=? WHERE id=?").run(MAX_ATTEMPTS - 1, runId);
  const runner = createRunner({ handlers });
  const swept = runner.sweep();
  await entered.promise;

  core.transitionPublish(id, "notify_pending", { patch: { error_code: "result_unconfirmed" } });
  db().prepare("UPDATE run SET state='done' WHERE id=?").run(runId);
  const retry = createCoreHandlers({ adapters: [adapter] })["publish.retry"];
  await retry({ publishId: id });
  const results = await Promise.all([retry({ publishId: id, again: true }), retry({ publishId: id, again: true })]);
  assert.equal(results.filter(({ already }) => already).length, 1);
  assert.equal(db().prepare("SELECT count(*) AS n FROM run WHERE target_id=? AND state='queued'").get(id).n, 1);
  const next = ledger.reserve(id);
  assert.notEqual(reservation.token, next.token);

  answer.resolve({ status: "success", result: { state: "published", id: "old", url: "https://example.test/old", visibility: "public" } });
  await swept;
  assert.equal(publishRow(id).state, "queued");
  assert.equal(ledger.read(id).token, next.token);
});

test("ACC-intl-submit-07/08 旧版 TikTok 布尔记录在升级后仍阻止重发", async () => {
  db().prepare("INSERT INTO account (id,platform,handle,created_at) VALUES ('legacy-tta','tiktok-api','@legacy',1)").run();
  const { id, runId } = queuedPublish("legacy-tta");
  core.transitionPublish(id, "draft_running");
  recordTikTokSubmission(id, true);
  db().prepare("UPDATE run SET state='running', lease_until=? WHERE id=?").run(Date.now() + 60_000, runId);
  migrateInternationalSubmissions();
  assert.equal(runRow(runId).lease_until, 0);
  const { adapters } = await (await import("../src/adapters.mjs")).loadAdapters({ only: ["tiktok-api"] });
  await createRunner({ handlers: buildHandlers(adapters) }).tick();
  assert.equal(publishRow(id).error_code, "result_unconfirmed");
  assert.equal(publishSubmissionLedger("tiktok-api").hasPublishClick(id), true);
  const store = await import("../src/store.mjs");
  store.dropPublish({ publishId: id });
  store.restorePublish({ publishId: id });
  db().prepare("UPDATE publish SET mode='draft' WHERE id=?").run(id);
  const { shownArgs } = await import("./approve-shown.mjs");
  store.approvePublishes(shownArgs({ publishId: id }));
  assert.equal(publishRow(id).error_code, "result_unconfirmed");
  assert.equal(publishSubmissionLedger("tiktok-api").hasPublishClick(id), true);
});

test("ACC-intl-submit-09 回滚窗口只暂停三条海外发布路径", async () => {
  const ids = INTERNATIONAL_SUBMISSION_PLATFORMS.map((platform, i) => {
    const accountId = `rollback-${i}`;
    db().prepare("INSERT INTO account (id,platform,handle,created_at) VALUES (?,?,?,1)").run(accountId, platform, `@rollback${i}`);
    return queuedPublish(accountId).id;
  });
  const domestic = queuedPublish("a2").id;
  let rollbackPossible = true;
  const calls = [];
  const runner = createRunner({
    canClaimInternationalPublish: () => !rollbackPossible,
    handlers: { publish: async ({ target_id }) => calls.push(target_id) },
  });
  await runner.tick();
  await runner.tick();
  assert.deepEqual(calls, [domestic]);
  rollbackPossible = false;
  await runner.tick();
  await runner.tick();
  assert.deepEqual(new Set(calls), new Set([domestic, ...ids]));
});

test("ACC-net-route-11 清扫兜底发现旧 B 站提交记录时保留重试次数", async () => {
  for (const attempts of [0, 1, MAX_ATTEMPTS - 1]) {
    const { id, runId } = queuedPublish("a2");
    core.transitionPublish(id, "auto_running");
    assert.ok(publishSubmissionLedger("bilibili").recordPublishClick(id, 42));
    db().prepare("UPDATE run SET state='running', lease_until=0, attempts=? WHERE id=?").run(attempts, runId);
    const runner = createRunner({ handlers: { publish() { assert.fail("unexpected publish"); } } });
    assert.equal(await runner.tick(), 0);
    assert.equal(runRow(runId).attempts, attempts);
    assert.equal(runRow(runId).state, "done");
    assert.equal(publishRow(id).error_code, "result_unconfirmed");
  }
});

test("ACC-net-route-11 两个独立进程清扫同一个提交，只读一次且不改 attempts", async () => {
  const { id, runId } = queuedPublish();
  core.transitionPublish(id, "auto_running");
  const ledger = publishSubmissionLedger("tiktok");
  const reservation = ledger.reserve(id);
  ledger.setPlatformId(id, reservation, "remote-id");
  db().prepare("UPDATE run SET state='running', lease_until=0, attempts=? WHERE id=?").run(MAX_ATTEMPTS - 1, runId);

  const runner = new URL("../src/runner.mjs", import.meta.url).href;
  const adapters = new URL("../src/adapters.mjs", import.meta.url).href;
  const child = `
    import { setTimeout } from "node:timers/promises";
    import { createRunner } from ${JSON.stringify(runner)};
    import { buildHandlers } from ${JSON.stringify(adapters)};
    const handlers = buildHandlers([{ platform: "tiktok", publish: "api", collect: "none", adapter: {
      publish() { throw new Error("unexpected publish"); },
      async recoverSubmission() {
        console.log("query");
        await setTimeout(200);
        return { status: "unknown" };
      },
    } }]);
    await createRunner({ handlers }).sweep();
  `;
  const run = promisify(execFile);
  const children = await Promise.all([1, 2].map(() => run(process.execPath, ["--input-type=module", "--eval", child])));
  assert.deepEqual(children.flatMap(({ stdout }) => stdout.trim() ? [stdout.trim()] : []), ["query"]);
  assert.equal(runRow(runId).attempts, MAX_ATTEMPTS - 1);
  assert.equal(runRow(runId).state, "done");
  assert.equal(publishRow(id).error_code, "result_unconfirmed");
});

test("ACC-net-route-11 原次数未变但执行租约已换时不写入过期查询的结果", async () => {
  const { id, runId } = queuedPublish();
  core.transitionPublish(id, "auto_running");
  const ledger = publishSubmissionLedger("tiktok");
  const reservation = ledger.reserve(id);
  ledger.setPlatformId(id, reservation, "remote-id");
  db().prepare("UPDATE run SET state='running', lease_until=0, heartbeat_at=1 WHERE id=?").run(runId);
  const newerLease = Date.now() + 60_000;
  const handlers = buildHandlers([{ platform: "tiktok", publish: "api", collect: "none", adapter: {
    publish() { assert.fail("unexpected publish"); },
    recoverSubmission() {
      db().prepare("UPDATE run SET heartbeat_at=2, lease_until=? WHERE id=?").run(newerLease, runId);
      return { status: "unknown" };
    },
  } }]);
  await createRunner({ handlers }).sweep();
  assert.equal(publishRow(id).state, "auto_running");
  assert.equal(runRow(runId).state, "running");
  assert.equal(runRow(runId).lease_until, newerLease);
  assert.equal(runRow(runId).attempts, 0);
});

test("ACC-net-route-11 清扫已转结果待确认且仍有提交记录的过期执行", async () => {
  for (const platform of ["bilibili", "tiktok"]) {
    const { id, runId } = queuedPublish(platform === "bilibili" ? "a2" : "a1");
    const ledger = publishSubmissionLedger(platform);
    const reservation = ledger.reserve(id);
    assert.ok(ledger.setPlatformId(id, reservation, "remote-id"));
    core.transitionPublish(id, "notify_pending", {
      reason: "result_unconfirmed",
      patch: { error_code: "result_unconfirmed", error_message: "请核对原稿" },
    });
    db().prepare("UPDATE run SET state='running', lease_until=0, attempts=1 WHERE id=?").run(runId);
    const handlers = buildHandlers([{ platform, publish: "api", collect: "none", adapter: {
      publish() { assert.fail("清扫不能再次投稿"); },
      recoverSubmission() { assert.fail("已经待确认的稿无需再次查询"); },
    } }]);
    assert.equal(await createRunner({ handlers }).tick(), 0);
    assert.equal(runRow(runId).state, "done");
    assert.equal(runRow(runId).attempts, 1);
    assert.equal(publishRow(id).error_code, "result_unconfirmed");
    assert.equal(publishRow(id).error_message, "请核对原稿");
    assert.equal(ledger.read(id).platformId, "remote-id");
  }
});

test("ACC-net-route-11 没有提交记录的过期执行仍按普通中断计数", async () => {
  const { id, runId } = queuedPublish();
  core.transitionPublish(id, "notify_pending", { patch: { error_code: "result_unconfirmed" } });
  db().prepare("UPDATE run SET state='running', lease_until=0, attempts=1 WHERE id=?").run(runId);
  await createRunner().sweep();
  assert.equal(runRow(runId).state, "queued");
  assert.equal(runRow(runId).attempts, 2);
});
