import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "vk-review-"));
process.env.HIFABU_HOME = home;
const { close, migrate, open, transitionPublish } = await import("../src/index.mjs");
const { addAccount, addGroup, createWork, createPublish, getPublish } = await import("../src/store.mjs");
const { buildHandlers } = await import("../src/adapters.mjs");
const { validateAdapter } = await import("../src/contract.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { createRunner, queuePublish } = await import("../src/runner.mjs");

const assetPath = join(home, "clip.mp4");
before(() => {
  migrate();
  writeFileSync(assetPath, "fixture");
});
after(() => {
  close();
  rmSync(home, { recursive: true, force: true });
});

let sequence = 0;
function fixture({ platform = "xiaohongshu", verify, offline = false } = {}) {
  const groupId = addGroup({ name: `测试组 ${++sequence}` }).id;
  const accountId = addAccount({ groupId, platform, handle: `test${sequence}` }).id;
  const title = `测试作品 ${sequence}`;
  const work = createWork({ title, assetPath });
  const publishId = createPublish({ workId: work.id, accountId, scheduledAt: Date.now() + 3600e3 }).id;
  const calls = { verify: [], publish: [] };
  const url = `https://example.test/work/${publishId}`;
  const adapter = validateAdapter({
    platform,
    capabilities: { publish: "web", collect: "none", ...(verify ? { verifyPublish: true } : {}) },
    ready: () => null,
    async verifyPublish(input) {
      calls.verify.push(input);
      return verify?.(input);
    },
    async publish({ publishId }) {
      calls.publish.push(publishId);
      return { id: "published-52", url, state: "published", visibility: "public" };
    },
  });
  const handlers = createCoreHandlers({ adapters: [adapter], offline });
  const runner = createRunner({ handlers: buildHandlers([adapter]) });
  transitionPublish(publishId, "queued");
  return { publishId, accountId, title, calls, url, handlers, runner,
    retry: (args) => handlers["publish.retry"]({ publishId, ...args }),
    row: () => getPublish(publishId),
    runs: () => open().prepare("SELECT state FROM run WHERE kind = 'publish' AND target_id = ?").all(publishId).map((row) => row.state),
    unclear() {
      transitionPublish(publishId, "auto_running");
      transitionPublish(publishId, "notify_pending", { patch: { error_code: "result_unconfirmed", error_message: "原始核对错误" } });
    },
  };
}

test("ACC-unconfirmed-03 核对命中时直接记已发布，多次请求只核对一次，队列没有重发", async () => {
  const f = fixture({ verify: () => ({ id: "existing-52", url: f.url }) });
  f.unclear();
  const results = await Promise.all([f.retry(), f.retry({ again: true })]);
  assert.deepEqual(results[0], results[1]);
  assert.equal(results[0].message, "核对到了，已经发出去，没有重发");
  assert.equal(f.calls.verify.length, 1);
  const [seen] = f.calls.verify;
  assert.equal(seen.accountId, f.accountId);
  assert.equal(seen.copy.title, f.title);
  assert.ok(Number.isInteger(seen.sinceMs));
  assert.equal(f.row().state, "published");
  assert.equal(f.row().external_id, "existing-52");
  assert.equal(f.row().external_url, f.url);
  assert.equal(f.row().error_code, null);
  await f.runner.tick();
  assert.deepEqual(f.runs(), []);
  assert.deepEqual(f.calls.publish, []);
});

for (const [platform, verify, expected] of [
  ["douyin", () => null, "not_found"],
  ["youtube", null, "unsupported"],
]) {
  test(`ACC-unconfirmed-03 ${platform} 先核对或提示人工核对，确认后才重发`, async () => {
    const f = fixture({ platform, verify });
    f.unclear();
    const first = await f.retry({ again: true });
    assert.equal(first.check, expected);
    assert.equal(first.requiresConfirmation, true);
    assert.match(first.next, /--again$/);
    await f.runner.tick();
    assert.equal(f.row().state, "notify_pending");
    assert.deepEqual(f.runs(), []);
    assert.deepEqual(f.calls.publish, []);
    assert.equal(f.calls.verify.length, Number(Boolean(verify)));
    assert.equal(f.retry({ again: true }).state, "queued");
    await f.runner.tick();
    assert.equal(f.row().state, "published");
    assert.deepEqual(f.calls.publish, [f.publishId]);
    assert.equal(f.calls.verify.length, Number(Boolean(verify)));
  });
}

test("ACC-unconfirmed-02/05 不发了可取消结果待确认或排队的稿，正在发不能撤回", async () => {
  const queued = fixture();
  const { publishId, accountId } = queued;
  const runId = queuePublish({ id: publishId, account_id: accountId }, { runAfter: Date.now() + 3600e3 });
  assert.equal(queued.handlers["publish.drop"]({ publishId }).state, "canceled");
  open().prepare("UPDATE run SET run_after = ? WHERE id = ?").run(Date.now() - 1, runId);
  await queued.runner.tick();
  assert.deepEqual(queued.runs(), ["canceled"]);
  assert.deepEqual(queued.calls.publish, []);
  const uncertain = fixture();
  uncertain.unclear();
  assert.equal(uncertain.handlers["publish.drop"]({ publishId: uncertain.publishId }).state, "canceled");
  for (const running of ["auto_running", "draft_running"]) {
    const f = fixture();
    transitionPublish(f.publishId, running);
    assert.throws(() => f.handlers["publish.drop"]({ publishId: f.publishId }), { code: "not_droppable", message: "正在发，停不下来了" });
  }
});

test("ACC-unconfirmed-03 离线模式不碰适配器，核对失败留原因和事件", async () => {
  const offline = fixture({ offline: true, verify: () => assert.fail("offline 不应调用核对") });
  offline.unclear();
  assert.equal((await offline.retry()).check, "offline");
  assert.deepEqual(offline.calls.verify, []);

  const f = fixture({ verify: () => { throw Object.assign(new Error("账号需要重新登录"), { code: "auth" }); } });
  f.unclear();
  const result = await f.retry();
  assert.equal(result.check, "failed");
  assert.equal(result.requiresConfirmation, true);
  assert.match(result.message, /请先到小红书核对/);
  const event = open().prepare("SELECT payload_json FROM event WHERE dedupe_key LIKE ?").get(`publish:${f.publishId}:verify:%`);
  assert.deepEqual(JSON.parse(event.payload_json), { error_code: "auth", message: "没能核对小红书上的发布结果：账号需要重新登录" });
  assert.deepEqual(f.runs(), []);
});
