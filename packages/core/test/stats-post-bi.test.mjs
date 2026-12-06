// ACC-bi-02 作品的全部指标、名次和单条详情；ACC-arch-09 命令只在 commands.mjs 定义一次。
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as core from "../src/index.mjs";
import * as store from "../src/store.mjs";
import { createCoreHandlers } from "../src/handlers.mjs";
import { findCommand } from "../src/commands.mjs";
import { matchRoute } from "../src/routes.mjs";

const DAY = 86_400_000;
const NOW = 1_795_000_000_000;
const conn = () => core.open();
let home;
let seq = 0;

beforeEach(() => {
  home = process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-bi-"));
  seq = 0;
  core.migrate();
});
afterEach(() => {
  core.close();
  rmSync(home, { recursive: true, force: true });
});

const handlers = () => createCoreHandlers({ adapters: [], collectClock: { now: () => NOW } });

function account(platform, handle) {
  const groupId = store.addGroup({ name: `g-${handle}` }).id;
  return store.addAccount({ platform, handle, groupId }).id;
}

function addPost(accountId, { publishedAt = NOW - 10 * DAY, metrics = {}, snaps = null, publishId = null, title = "t" } = {}) {
  const id = `post-${++seq}`;
  conn().prepare(
    `INSERT INTO post (id, account_id, external_id, title, published_at, publish_id, first_seen_at, last_seen_at, last_checked_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  ).run(id, accountId, `ext-${seq}`, title, publishedAt, publishId, NOW, NOW, NOW);
  for (const [at, m] of snaps ?? [[NOW - 1000, metrics]]) {
    conn().prepare("INSERT INTO post_snapshot VALUES (?,?,?,?,?,?,NULL)")
      .run(`s-${id}-${at}`, id, at, "api", "ok", JSON.stringify(m));
  }
  return id;
}

test("ACC-bi-02 stats.posts 带比率和账号内名次；平台不给的指标没有这个键", () => {
  const a = account("bilibili", "a");
  const p1 = addPost(a, { metrics: { play: 1000, fav: 100, share: 10, fans_delta: 5, exit_2s_rate: 0.5 } });
  const p2 = addPost(a, { metrics: { play: 500, fav: 100, share: 5, fans_delta: 10, exit_2s_rate: 0.2 } });
  const p3 = addPost(a, { metrics: { play: 200, fav: 10 } });
  const rows = Object.fromEntries(handlers()["stats.posts"]({}).rows.map((r) => [r.id, r]));
  assert.deepEqual(rows[p1].ratios, { fav_rate: 0.1, share_rate: 0.01, fans_per_kplay: 5 });
  assert.deepEqual(rows[p3].ratios, { fav_rate: 0.05 });
  assert.equal("share_rate" in rows[p3].ratios, false);
  assert.deepEqual(rows[p1].ranks.play, { rank: 1, of: 3 });
  assert.deepEqual(rows[p3].ranks.play, { rank: 3, of: 3 });
  // 越高越好：收藏率 p2(0.2) > p1(0.1) > p3(0.05)
  assert.deepEqual(rows[p2].ranks.fav_rate, { rank: 1, of: 3 });
  // 不足 3 条有数的指标不给名次，也没有键
  assert.equal("fans_delta" in rows[p3].ranks, false);
  assert.equal("exit_2s_rate" in rows[p3].ranks, false);
});

test("ACC-bi-02 2 秒退出率越低名次越靠前；同账号不足 3 条不给名次", () => {
  const a = account("douyin", "a");
  const b = account("douyin", "b");
  const hi = addPost(a, { metrics: { play: 10, exit_2s_rate: 0.6 } });
  const lo = addPost(a, { metrics: { play: 10, exit_2s_rate: 0.1 } });
  const mid = addPost(a, { metrics: { play: 10, exit_2s_rate: 0.3 } });
  const lone = addPost(b, { metrics: { play: 99, exit_2s_rate: 0.01 } });
  const rows = Object.fromEntries(handlers()["stats.posts"]({}).rows.map((r) => [r.id, r]));
  assert.equal(rows[lo].ranks.exit_2s_rate.rank, 1);
  assert.equal(rows[mid].ranks.exit_2s_rate.rank, 2);
  assert.equal(rows[hi].ranks.exit_2s_rate.rank, 3);
  assert.deepEqual(rows[lone].ranks, {});
});

test("ACC-bi-02 名次只看最近 90 天，不受 days 参数影响", () => {
  const a = account("bilibili", "a");
  addPost(a, { publishedAt: NOW - 100 * DAY, metrics: { play: 9999 } });
  const ids = [3, 2, 1].map((n) => addPost(a, { publishedAt: NOW - n * DAY, metrics: { play: n * 10 } }));
  const rows = handlers()["stats.posts"]({ days: 1 }).rows;
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].ranks.play, { rank: 3, of: 3 });
  assert.ok(ids.includes(rows[0].id));
});

test("ACC-bi-02 stats.post：按天序列、平时的范围（不足 5 条不出现）、留存来源评论按需出现", () => {
  const a = account("bilibili", "a");
  const target = addPost(a, {
    publishedAt: NOW - 10 * DAY,
    snaps: [[NOW - 10 * DAY + 1000, { play: 10 }], [NOW - 9 * DAY + 1000, { play: 100 }], [NOW - 8 * DAY, { views: 150 }]],
  });
  let out = handlers()["stats.post"]({ id: target });
  assert.deepEqual(out.series, [{ day: 0, play: 10 }, { day: 1, play: 100 }, { day: 2, play: 150 }]);
  assert.equal("usualRange" in out, false);
  for (const key of ["retention", "sources", "comments", "samePeriod"]) assert.equal(key in out, false, key);

  for (const n of [1, 2, 3, 4, 5]) {
    addPost(a, { publishedAt: NOW - 20 * DAY, snaps: [[NOW - 20 * DAY + 5, { play: n * 10 }]], title: `peer${n}` });
  }
  out = handlers()["stats.post"]({ id: target });
  assert.deepEqual(out.usualRange, [{ day: 0, p25: 20, p75: 40, n: 5 }]);
});

test("ACC-bi-02 stats.post：同一期在其他平台；找不到的 id 报错", () => {
  const a = account("bilibili", "a");
  const b = account("douyin", "b");
  const work = store.createWork({ title: "w", assetPath: "/tmp/x.mp4" });
  const mk = (accountId) => {
    const { id } = store.createPublish({ workId: work.id, accountId });
    conn().prepare("UPDATE publish SET state='published', published_at=? WHERE id=?").run(NOW - 3 * DAY, id);
    return id;
  };
  const mine = addPost(a, { publishedAt: NOW - 3 * DAY, publishId: mk(a), metrics: { play: 100 } });
  const other = addPost(b, { publishedAt: NOW - 3 * DAY, publishId: mk(b), metrics: { play: 100, fav: 20 } });
  const out = handlers()["stats.post"]({ id: mine });
  assert.equal(out.fromHifabu, true);
  assert.deepEqual(out.samePeriod.map((s) => [s.id, s.platform, s.ratios]), [[other, "douyin", { fav_rate: 0.2 }]]);
  assert.throws(() => handlers()["stats.post"]({ id: "nope" }), /没有这条作品/);
});

test("ACC-arch-09 stats.post 只在 commands.mjs 定义一次，三端由它派生", () => {
  assert.equal(findCommand("stats.post").http.path, "/api/stats/post");
  assert.equal(matchRoute("GET", "/api/stats/post?id=x").command, "stats.post");
  assert.equal(matchRoute("GET", "/api/stats/posts").command, "stats.posts");
});
