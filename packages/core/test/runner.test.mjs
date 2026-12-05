// The runner loop is the part that can silently lose work, so the tests here are about failure:
// a crashed process, a handler that throws, one account that must not run two jobs at once.
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-runner-"));

const core = await import("../src/index.mjs");
const { createRunner, MAX_ATTEMPTS, BACKOFF_MS } = await import("../src/runner.mjs");
const { collectBudgetDay, getCollectBudget, nextCollectBudgetWindow, pauseAccount } = await import("../src/store.mjs");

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
