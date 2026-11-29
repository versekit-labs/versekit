// 现在发被挡住：原因留在行上、说清是哪一条（ACC-confirm-fb-08/12）。只用临时库和假数据。
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-slot-block-"));

const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");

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
    const p = store.createPublish({ workId: w.id, accountId, scheduledAt: at });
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
