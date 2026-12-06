// #180 · vk demo seed：只写临时 HIFABU_HOME，造出今天页的几种典型状态。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const { seedDemoAsync } = await import("../../../scripts/demo-seed.mjs");
const cli = fileURLToPath(new URL("../../cli/src/vk.mjs", import.meta.url));

test("没有 HIFABU_HOME 就拒绝，不写真实家目录", async () => {
  const saved = process.env.HIFABU_HOME;
  delete process.env.HIFABU_HOME;
  try {
    await assert.rejects(() => seedDemoAsync(), /HIFABU_HOME/);
  } finally {
    if (saved) process.env.HIFABU_HOME = saved;
  }
});

test("造出待确认（长片+短片）、已发布（好/平/差）、出问题", async () => {
  process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-demo-"));
  const res = await seedDemoAsync();
  assert.equal(res.pending_confirm, 4);
  const core = await import("../src/index.mjs");
  const rows = core.open().prepare("SELECT state, COUNT(*) n FROM publish GROUP BY state").all();
  const by = Object.fromEntries(rows.map((r) => [r.state, r.n]));
  assert.equal(by.pending_confirm, 4);
  assert.equal(by.failed, 1);
  assert.ok(by.published >= 3);
  const unchecked = core.open().prepare("SELECT COUNT(*) n FROM account WHERE last_checked_at IS NULL").get().n;
  assert.equal(unchecked, 0, "假账号不该被体检排单");
  core.close();
});

test("CLI：vk demo seed 退出码 0，并在 HIFABU_HOME 里造出数据", async () => {
  const home = mkdtempSync(join(tmpdir(), "vk-demo-cli-"));
  const r = spawnSync(process.execPath, [cli, "demo", "seed"], {
    env: { ...process.env, HIFABU_HOME: home },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).pending_confirm, 4);
});

test("#900：hifabu init → demo seed → init 成功，发布均有关联成片和版本", (t) => {
  const home = mkdtempSync(join(tmpdir(), "vk-demo-upgrade-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (...args) => {
    const r = spawnSync(process.execPath, [cli, ...args], {
      env: { ...process.env, HIFABU_HOME: home },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
    return JSON.parse(r.stdout);
  };

  const { db: path } = run("init");
  run("demo", "seed");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const invalid = db.prepare(`
      SELECT p.id FROM publish p
      LEFT JOIN cut c ON c.id = p.cut_id AND c.work_id = p.work_id
      LEFT JOIN cut_version v ON v.id = p.version_id AND v.cut_id = c.id
      WHERE c.id IS NULL OR v.id IS NULL
    `);
    const before = invalid.all();
    run("init");
    assert.deepEqual(before, []);
    assert.deepEqual(invalid.all(), []);
  } finally {
    db.close();
  }
});

test("#906：演示数据带近 70 天按天的快照和粉丝总数，留着缺口，倍数不变", async () => {
  process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-demo-daily-"));
  await seedDemoAsync();
  const core = await import("../src/index.mjs");
  const { dailyStats } = await import("../src/store.mjs");
  const db = core.open();
  assert.ok(db.prepare("SELECT COUNT(DISTINCT account_id) n FROM account_follower_snapshot").get().n >= 5, "每个演示账号都有粉丝总数");
  const plays = dailyStats({ days: 28, metric: "play", now: Date.now() });
  assert.ok(plays.current.total > 0 && plays.previous.total > 0, "这一段和上一段都有数");
  assert.ok(plays.current.points.some((p) => p.value == null), "有一天整天没采到，是空的不是 0");
  assert.ok(plays.current.points.filter((p) => p.value != null).length >= 20);
  const fans = dailyStats({ days: 28, metric: "fans_delta", now: Date.now() });
  assert.ok(fans.current.total > 0);
  const youtube = plays.accounts.find((a) => a.platform === "youtube");
  assert.equal(youtube.state, "expired");
  assert.ok(youtube.lastDay < plays.current.points.at(-1).day, "登录过期的账号数据停在几天前");
  const stats = core.open().prepare("SELECT COUNT(*) n FROM post_snapshot WHERE post_id IN (SELECT id FROM post WHERE publish_id IN ('demo_pub_19','demo_pub_20','demo_pub_21'))").get().n;
  assert.ok(stats > 3, "好、平、差三条也有后续快照");
  core.close();
});
