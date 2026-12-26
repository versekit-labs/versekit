import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "vk-review-"));
process.env.HIFABU_HOME = home;
const { close, emit, migrate, open, paths, transitionPublish } = await import("../src/index.mjs");
const { addAccount, addGroup, createWork, createPublish, getPublish, publishAttemptEvidenceFile, showWork } = await import("../src/store.mjs");
const { buildHandlers } = await import("../src/adapters.mjs");
const { validateAdapter } = await import("../src/contract.mjs");
const { AdapterError } = await import("../src/errors.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { applyPublishError } = await import("../src/publish-flow.mjs");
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
function fixture({ platform = "xiaohongshu", verify, preflight, offline = false } = {}) {
  const groupId = addGroup({ name: `测试组 ${++sequence}` }).id;
  const accountId = addAccount({ groupId, platform, handle: `test${sequence}` }).id;
  const title = `测试作品 ${sequence}`;
  const work = createWork({ title, assetPath });
  const publishId = createPublish({ timeSource: "user", workId: work.id, accountId, scheduledAt: Date.now() + 3600e3 }).id;
  const calls = { verify: [], publish: [] };
  const url = `https://example.test/work/${publishId}`;
  const adapter = validateAdapter({
    platform,
    capabilities: { publish: "web", collect: "none", ...(verify ? { verifyPublish: true } : {}) },
    ready: () => null,
    ...(preflight ? { preflight } : {}),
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
  return { publishId, accountId, groupId, workId: work.id, title, calls, url, handlers, runner,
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

test("ACC-restore-01 抖音结果待确认稿恢复后清掉旧错误、按当前素材现算阻断，仍要确认才排队", () => {
  const currentAsset = join(home, "replaced-clip.mp4");
  const f = fixture({ platform: "douyin", preflight: () => {
    if (!existsSync(currentAsset)) throw new Error("当前素材不存在");
  } });
  const { publishId, groupId, workId, handlers } = f;
  const today = (group = groupId) => handlers.today({ group });
  const show = () => handlers["work.show"]({ workId, group: groupId }).work.cuts[0].publishes[0];
  f.unclear();
  handlers["publish.drop"]({ publishId });
  assert.equal(f.row().error_code, "result_unconfirmed");
  assert.throws(() => transitionPublish(publishId, "pending_confirm"), /非法状态迁移/);
  assert.equal(show().restorable, true);
  assert.equal(today().canceled.find((row) => row.publishId === publishId).restorable, true);
  const otherGroup = addGroup({ name: "恢复测试的另一个账号组" }).id;
  assert.deepEqual(today(otherGroup).canceled, []);

  const restored = handlers["publish.restore"]({ publishId });
  const notice = "上次可能已经发出去了，先到抖音里看一眼再确认";
  assert.equal(restored.reconfirmReason, notice);
  assert.equal(restored.state, "pending_confirm");
  assert.deepEqual(restored.blockers.map(({ message }) => message), ["当前素材不存在"]);
  assert.equal(f.row().error_code, null);
  assert.equal(f.row().error_message, null);
  assert.deepEqual(f.runs(), []);
  assert.equal(show().reconfirmReason, notice);
  assert.deepEqual(today().canceled, []);
  const pending = () => today().awaiting.find((work) => work.workId === workId).cuts[0].publishes[0];
  assert.equal(pending().reconfirmReason, notice);
  const event = open().prepare(`SELECT payload_json FROM event WHERE publish_id = ?
    AND json_extract(payload_json, '$.from') = 'canceled'`).get(publishId);
  assert.deepEqual(JSON.parse(event.payload_json), {
    from: "canceled", to: "pending_confirm", reason: "restored_by_operator", restoredAfterUnconfirmed: true,
  });

  writeFileSync(currentAsset, "current fixture");
  assert.deepEqual(pending().blockers, []);
  assert.throws(() => handlers["publish.restore"]({ publishId }), { code: "not_restorable" });
  assert.equal(handlers["publish.approve"]({ publishId }).approved[0].state, "queued");
  assert.deepEqual(f.runs(), ["queued"]);
  assert.equal(show().reconfirmReason, undefined);
  assert.deepEqual(f.calls.publish, []);
});

test("ACC-restore-01 有外部 id、链接、发布时间或发布事件的取消稿不能恢复", () => {
  const sent = [
    ["external_id", "123456"],
    ["external_url", "https://example.test/published"],
    ["published_at", Date.now()],
  ];
  for (const [column, value] of sent) {
    const { handlers, publishId, row } = fixture({ platform: "douyin" });
    handlers["publish.drop"]({ publishId });
    open().prepare(`UPDATE publish SET ${column} = ? WHERE id = ?`).run(value, publishId);
    assert.throws(() => handlers["publish.restore"]({ publishId }), {
      code: "publish_already_sent", message: /抖音这条稿有已发出的记录/,
    });
    assert.equal(row().state, "canceled");
  }
  const { handlers, publishId } = fixture({ platform: "douyin" });
  transitionPublish(publishId, "auto_running");
  transitionPublish(publishId, "published");
  open().prepare("UPDATE publish SET state = 'canceled' WHERE id = ?").run(publishId);
  assert.throws(() => handlers["publish.restore"]({ publishId }), { code: "publish_already_sent" });
});

test("ACC-unconf-01 保留完整原因，按待核对事件读取新旧稿的账号目录 PNG", () => {
  function evidenceFixture() {
    const f = fixture();
    transitionPublish(f.publishId, "auto_running");
    const dir = join(paths().state, "evidence", f.accountId);
    mkdirSync(dir, { recursive: true });
    return { ...f, dir, history: () => showWork(f.workId).cuts[0].publishes[0].unconfirmedHistory };
  }

  const current = evidenceFixture();
  const png = join(current.dir, "xiaohongshu-publish-1.png");
  writeFileSync(png, "截图");
  const reason = "发布响应未返回笔记编号。\n" + "笔记管理未读到这条稿。".repeat(60);
  applyPublishError(current.publishId, new AdapterError("result_unconfirmed", reason, { evidence: png }));
  const history = current.history();
  assert.equal(history.message, reason);
  assert.equal(publishAttemptEvidenceFile(history.screenshot.split("/")[3], "screenshot"), realpathSync(png));

  // 模拟旧事件只记迁移原因，截图路径留在平台稿的错误文字里。
  function legacy(f, file) {
    transitionPublish(f.publishId, "notify_pending", {
      patch: { error_code: "result_unconfirmed", error_message: `未读到回执\n页面截图：${file}` },
    });
    return emit({ type: "publish.needs_human", publishId: f.publishId,
      payload: { from: "auto_running", to: "notify_pending", reason: "result_unconfirmed" } });
  }
  const owner = evidenceFixture();
  const oldPng = join(owner.dir, "xiaohongshu-publish-2.png");
  writeFileSync(oldPng, "旧截图");
  const eventId = legacy(owner, oldPng);
  assert.equal(owner.history().screenshot, `/media/publish-attempt/${eventId}/screenshot`);
  assert.equal(publishAttemptEvidenceFile(eventId, "screenshot"), realpathSync(oldPng));
  assert.equal(publishAttemptEvidenceFile(eventId, "description"), null);

  const other = evidenceFixture();
  const badType = evidenceFixture();
  const alias = join(other.dir, "xiaohongshu-publish-3.png");
  const nonPng = join(badType.dir, "screenshot.txt");
  symlinkSync(png, alias);
  writeFileSync(nonPng, "非截图");
  for (const [f, file] of [[evidenceFixture(), png], [other, alias], [badType, nonPng]]) {
    const invalid = legacy(f, file);
    assert.equal(f.history().screenshot, undefined);
    assert.equal(publishAttemptEvidenceFile(invalid, "screenshot"), null);
  }
});

test("ACC-xhs-verify-05 扫码超时只读取小红书账号目录里的原始发布截图", () => {
  const xhs = fixture();
  const douyin = fixture({ platform: "douyin" });
  const dir = (f) => join(paths().state, "evidence", f.accountId);
  const screenshot = "xiaohongshu-publish-123.png";
  const file = join(dir(xhs), screenshot);
  const otherAccount = join(dir(douyin), screenshot);
  const wrongName = join(dir(xhs), "其他截图.png");
  const symlink = join(dir(xhs), "xiaohongshu-publish-456.png");
  for (const f of [xhs, douyin]) mkdirSync(dir(f), { recursive: true });
  for (const path of [file, otherAccount, wrongName]) writeFileSync(path, "截图");
  symlinkSync(file, symlink);
  const attempt = (f, path) => emit({ type: "publish.attempt_failed", publishId: f.publishId,
    payload: { evidence: { screenshot: path } } });

  assert.equal(publishAttemptEvidenceFile(attempt(xhs, file), "screenshot"), realpathSync(file));
  for (const [f, path] of [[xhs, wrongName], [xhs, symlink], [xhs, otherAccount], [douyin, otherAccount]]) {
    assert.equal(publishAttemptEvidenceFile(attempt(f, path), "screenshot"), null);
  }
});
