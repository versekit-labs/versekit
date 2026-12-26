// 现在发被挡住：原因留在行上、说清是哪一条（ACC-confirm-fb-08/12）。只用临时库和假数据。
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-slot-block-"));

const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { startDaemon } = await import("../src/daemon.mjs");

const h = createCoreHandlers({ adapters: [{ platform: "bilibili" }], log: () => {} });
const MIN = 60e3;
let seq = 0;
before(() => core.migrate());

function setup() {
  const k = ++seq;
  const groupId = store.addGroup({ name: `挡住组 ${k}` }).id;
  const accountId = store.addAccount({ platform: "bilibili", handle: `@b${k}`, groupId }).id;
  const mk = (title, cutTitle, at) => {
    const w = store.createWork({ title, assetPath: "/tmp/a.mp4" });
    const p = store.createPublish({ timeSource: "user", workId: w.id, accountId, scheduledAt: at });
    return { w, id: p.id };
  };
  return { accountId, mk, groupId };
}
const pubOf = (workId, id) => store.showWork(workId).cuts.flatMap((c) => c.publishes).find((p) => p.id === id);

test("ACC-confirm-fb-12 被最小间隔挡住：原因写出挡住它的那条的作品名、成片名、状态和时间，返回带那条的 id", (t) => {
  const now = new Date(2026, 10, 29, 12).getTime();
  t.mock.timers.enable({ apis: ["Date"], now });
  const { mk } = setup();
  const first = mk("点了不感兴趣还在推？这个标题特别特别特别长超过二十个字", "中文横屏", now + MIN);
  const second = mk("第二期", "长片", now + 2 * MIN);
  h["publish.approve"]({ publishId: first.id, when: "now" });
  let err;
  try { h["publish.approve"]({ publishId: second.id, when: "now" }); } catch (e) { err = e; }
  assert.equal(err.code, "plan_min_gap");
  assert.match(err.message, /这个B站账号今天 12:00 正在发《点了不感兴趣还在推？这个标题特别特别特别…》的/);
  assert.match(err.message, /要隔 10 分钟。最早今天 12:10/);
  assert.doesNotMatch(err.message, /那条/);
  assert.equal(err.by.publishId, first.id);
  assert.equal(err.by.state, "queued");
});

test("ACC-confirm-fb-08 现在发不了：原因和最近能发的时间留在行上，刷新（重读）后还在；改了时间或确认后消失", (t) => {
  const now = new Date(2026, 10, 29, 12).getTime();
  t.mock.timers.enable({ apis: ["Date"], now });
  const { mk } = setup();
  const first = mk("甲", "横屏", now + MIN);
  const second = mk("乙", "竖屏", now + 2 * MIN);
  h["publish.approve"]({ publishId: first.id, when: "now" });
  assert.equal(pubOf(second.w.id, second.id).nowBlock, undefined, "没点过就没有");

  assert.throws(() => h["publish.approve"]({ publishId: second.id, when: "now" }), { code: "plan_min_gap" });
  const row = pubOf(second.w.id, second.id);
  assert.equal(row.state, "pending_confirm");
  assert.equal(row.nowBlock.immediate, true);
  assert.match(row.nowBlock.reason, /要隔 10 分钟。最早今天 12:10/);
  assert.equal(row.nowBlock.nextAt, now + 10 * MIN);
  assert.equal(row.nowBlock.by.publishId, first.id);

  // 「按这个时间发」：改成最近能发的时间，再确认成功，提示随之消失。
  h["publish.edit"]({ publishId: second.id, at: row.nowBlock.nextAt });
  assert.equal(pubOf(second.w.id, second.id).nowBlock, undefined, "改了时间就不再显示");
  const done = h["publish.approve"]({ publishId: second.id, when: "scheduled" });
  assert.equal(done.approved[0].scheduledAt, now + 10 * MIN);
  assert.equal(pubOf(second.w.id, second.id).nowBlock, undefined);
});

test("ACC-confirm-fb-08 整批现在发被挡住的那条，也把原因留在行上", (t) => {
  const now = new Date(2026, 10, 29, 12).getTime();
  t.mock.timers.enable({ apis: ["Date"], now });
  const { mk } = setup();
  const first = mk("甲", "横屏", now + MIN);
  const second = mk("乙", "竖屏", now + 2 * MIN);
  h["publish.approve"]({ publishId: first.id, when: "now" });
  const cutId = store.getPublish(second.id).cut_id;
  const res = h["publish.approve"]({ cutId, when: "now" });
  assert.equal(res.held[0].publishId, second.id);
  assert.equal(res.held[0].by.publishId, first.id);
  assert.match(pubOf(second.w.id, second.id).nowBlock.reason, /最早今天 12:10/);
});

test("ACC-flowfix-03 建议时间过期后按这个时间发，用点击时的占用情况重算并排队", (t) => {
  const now = new Date(2026, 11, 2, 12).getTime();
  t.mock.timers.enable({ apis: ["Date"], now });
  const { mk } = setup();
  const first = mk("第一条", "横屏", now);
  const second = mk("要确认", "竖屏", now + 2 * MIN);
  h["publish.approve"]({ publishId: first.id, when: "now" });
  assert.throws(() => h["publish.approve"]({ publishId: second.id, when: "now" }), { code: "plan_min_gap" });
  const stale = pubOf(second.w.id, second.id).nowBlock.nextAt;
  assert.equal(stale, now + 10 * MIN);

  t.mock.timers.setTime(now + 12 * MIN);
  const other = mk("后来确认的", "横屏", Date.now());
  h["publish.approve"]({ publishId: other.id, when: "now" });
  assert.throws(() => h["publish.edit"]({ publishId: second.id, at: stale }), { message: "不能改到过去的时间：今天 12:10" });
  assert.throws(() => h["publish.approve"]({ cutId: store.getPublish(second.id).cut_id, when: "next_available" }), /要指定一条平台稿/);
  assert.equal(store.getPublish(second.id).state, "pending_confirm");

  const { approved: [placed] } = h["publish.approve"]({ publishId: second.id, when: "next_available" });
  assert.equal(placed.scheduledAt, now + 22 * MIN);
  assert.equal(store.getPublish(second.id).state, "queued");
  assert.equal(store.getPublish(second.id).scheduled_at, placed.scheduledAt);
  assert.equal(core.open().prepare("SELECT run_after FROM run WHERE id = ?").get(placed.runId).run_after, placed.scheduledAt);
  assert.equal(pubOf(second.w.id, second.id).nowBlock, undefined);
});

test("ACC-flowfix-03 CLI 解析 --when next_available，并走确认命令排上单条稿", async () => {
  const { mk } = setup();
  const scheduled = Date.now() + 3600e3;
  const { id } = mk("CLI 预约", "横屏", scheduled);
  const daemon = await startDaemon({ offline: true, port: 0, handlers: h });
  const cli = fileURLToPath(new URL("../../cli/src/hifabu.mjs", import.meta.url));
  const run = (...args) => promisify(execFile)(process.execPath, [cli, "publish", "approve", ...args]);
  try {
    await assert.rejects(run("--publish", id, "--when"), (err) => JSON.parse(err.stdout).error.message.includes("--when 要给发布方式"));
    assert.equal(store.getPublish(id).state, "pending_confirm");

    const { stdout } = await run("--when", "next_available", "--publish", id);
    const { approved: [placed] } = JSON.parse(stdout);
    assert.equal(placed.publishId, id);
    assert.equal(placed.state, "queued");
    assert.ok(placed.scheduledAt < scheduled);
    assert.equal(store.getPublish(id).scheduled_at, placed.scheduledAt);
  } finally {
    await daemon.close();
  }
});
