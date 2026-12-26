import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "vk-relogin-"));
process.env.HIFABU_HOME = home;
const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const { buildHandlers, checkAccount, setLoginRecording } = await import("../src/adapters.mjs");
const { updateConfig } = await import("../src/config.mjs");
const { createRunner } = await import("../src/runner.mjs");
const assetPath = join(home, "fixture.mp4");
writeFileSync(assetPath, "offline");

const MINUTE = 60e3;
const DAY = 24 * 60 * MINUTE;
const RELOGIN_AT = Date.UTC(2026, 11, 2, 12);
const db = () => core.open();
const runOf = (id) => db().prepare("SELECT * FROM run WHERE id = ?").get(id);
let accountNumber = 0;

before(() => {
  core.migrate();
  setLoginRecording(false);
  updateConfig({ plan: { rules: { default: { daily_cap: 20, min_gap_minutes: 15 } } } });
});
after(() => {
  core.close();
  rmSync(home, { recursive: true, force: true });
});

const addAccount = () => {
  const handle = `relogin-${++accountNumber}`;
  const groupId = store.addGroup({ name: `离线组 ${accountNumber}` }).id;
  return store.addAccount({ platform: "bilibili", handle, groupId }).id;
};
const approve = (accountId, scheduledAt) => {
  const work = store.createWork({ title: "测试平台稿", assetPath });
  const { id: publishId } = store.createPublish({ timeSource: "user", workId: work.id, accountId, scheduledAt });
  return store.approvePublishes({ publishId }).approved[0];
};

function fakeAdapter(calls) {
  return {
    platform: "bilibili", publish: "web", collect: "none",
    adapter: {
      check: async () => ({ state: "ok" }),
      publish: async ({ publishId }) => {
        calls.push(publishId);
        return { state: "published", id: publishId, url: "https://example.invalid/p", visibility: "public" };
      },
    },
  };
}

test("ACC-relogin-02 过期的账号在两轮队列里都不会领取发布任务", async () => {
  const accountId = addAccount();
  const { publishId, runId } = approve(accountId, null);
  store.markAccountLoggedOut(accountId);
  const calls = [];
  const runner = createRunner({ handlers: buildHandlers([fakeAdapter(calls)]) });
  const before = runOf(runId);
  assert.equal(before.state, "queued");

  assert.equal(await runner.tick(), 0);
  assert.equal(await runner.tick(), 0);
  assert.deepEqual(calls, []);
  assert.deepEqual(runOf(runId), before);
  assert.equal(store.getPublish(publishId).state, "queued");
  assert.equal(db().prepare("SELECT count(*) AS n FROM event WHERE type IN ('publish.failed', 'publish.needs_human', 'run.failed')").get().n, 0);

  // 恢复后释放这条无预约时间的稿；随后运行同一个 runner。
  store.setAccountState(accountId, "ok");
  assert.equal(await runner.tick(), 1);
  assert.deepEqual(calls, [publishId]);
});

test("ACC-relogin-03 重登保留未来排期，24 小时内依序补发，超过 24 小时要再确认", async (t) => {
  let clock = RELOGIN_AT - 2 * DAY;
  t.mock.method(Date, "now", () => clock);
  const accountId = addAccount();
  const ancientAt = RELOGIN_AT - DAY - 30 * MINUTE;
  const ancient = approve(accountId, ancientAt);
  const first = approve(accountId, RELOGIN_AT - DAY);
  const second = approve(accountId, RELOGIN_AT - 60 * MINUTE);
  const futureAt = RELOGIN_AT + 10 * MINUTE;
  const future = approve(accountId, futureAt);
  store.setAccountState(accountId, "expired");

  const calls = [];
  const adapter = fakeAdapter(calls);
  const runner = createRunner({ handlers: buildHandlers([adapter]) });
  clock = RELOGIN_AT;
  assert.equal(await runner.tick(), 0);
  await checkAccount([adapter], accountId);
  const recheck = store.getPublish(ancient.publishId);
  assert.equal(recheck.state, "pending_confirm");
  assert.equal(recheck.scheduled_at, ancientAt);
  assert.equal(recheck.error_code, "missed_while_logged_out");
  assert.match(recheck.error_message, /原定 .+ 发，因为没登录错过了。还要发的话再确认一次/);
  assert.equal(runOf(ancient.runId).state, "canceled");
  const event = db().prepare("SELECT payload_json FROM event WHERE publish_id = ? AND json_extract(payload_json, '$.to') = 'pending_confirm'").get(ancient.publishId);
  assert.deepEqual(JSON.parse(event.payload_json), { from: "queued", to: "pending_confirm", reason: "missed_while_logged_out" });

  for (const [item, time] of [[future, futureAt], [first, RELOGIN_AT + 25 * MINUTE], [second, RELOGIN_AT + 40 * MINUTE]]) {
    assert.equal(store.getPublish(item.publishId).scheduled_at, time);
    assert.equal(runOf(item.runId).run_after, time);
    clock = time - 1;
    assert.equal(await runner.tick(), 0);
    clock = time;
    assert.equal(await runner.tick(), 1);
  }
  assert.deepEqual(calls, [future.publishId, first.publishId, second.publishId]);
  assert.equal(store.getPublish(ancient.publishId).state, "pending_confirm");
  const again = store.approvePublishes({ publishId: ancient.publishId }).approved[0];
  assert.notEqual(again.runId, ancient.runId);
  assert.equal(store.getPublish(ancient.publishId).error_message, null);
});

test("ACC-relogin-03 OAuth 授权完成也会重新排期，重复保存登录保持同一排期", async (t) => {
  let clock = RELOGIN_AT - DAY;
  t.mock.method(Date, "now", () => clock);
  const accountId = addAccount();
  const item = approve(accountId, RELOGIN_AT - 60 * MINUTE);
  store.setAccountState(accountId, "expired");
  clock = RELOGIN_AT;
  const connect = () => store.applyAccountConnection({ accountId, credentialRef: "offline/credential.json" });
  assert.equal(connect().state, "ok");
  assert.equal(runOf(item.runId).run_after, RELOGIN_AT);
  clock += 60 * MINUTE;
  assert.equal(connect().state, "ok");
  assert.equal(runOf(item.runId).run_after, RELOGIN_AT);
});
