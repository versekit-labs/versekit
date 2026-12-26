// #180 · hifabu demo seed：只写临时 HIFABU_HOME，造出今天页的几种典型状态。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const { seedDemoAsync } = await import("../../../scripts/demo-seed.mjs");
const cli = fileURLToPath(new URL("../../cli/src/hifabu.mjs", import.meta.url));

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

test("#906：演示数据在不同钟点和时区都留出同一个日历日的缺口", async (t) => {
  const core = await import("../src/index.mjs");
  const { dailyStats } = await import("../src/store.mjs");
  for (const tz of ["UTC", "Asia/Shanghai", "America/Los_Angeles"]) {
    for (const time of ["00:30", "03:00", "11:00", "19:00", "23:30"]) {
      await t.test(`${tz} / ${time} UTC`, async (t) => {
        const home = mkdtempSync(join(tmpdir(), "vk-demo-daily-"));
        const { TZ, HIFABU_HOME } = process.env;
        process.env.TZ = tz;
        process.env.HIFABU_HOME = home;
        t.after(() => {
          core.close();
          if (TZ === undefined) delete process.env.TZ;
          else process.env.TZ = TZ;
          if (HIFABU_HOME === undefined) delete process.env.HIFABU_HOME;
          else process.env.HIFABU_HOME = HIFABU_HOME;
          rmSync(home, { recursive: true, force: true });
        });

        const now = Date.parse(`2026-12-20T${time}:00Z`);
        const dayAgo = (days) => {
          const date = new Date(now);
          return new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate() - days)).toISOString().slice(0, 10);
        };
        const db = core.open();
        // 临时库只验证分桶结果，避免 15 次播种在 Windows CI 上逐笔同步写盘。
        db.exec("PRAGMA synchronous = OFF");
        await seedDemoAsync({ now });
        assert.equal(db.prepare("SELECT COUNT(DISTINCT account_id) n FROM account_follower_snapshot").get().n, 5);

        const plays = dailyStats({ days: 28, metric: "play", now });
        const fans = dailyStats({ days: 28, metric: "fans_delta", now });
        for (const { current, previous } of [plays, fans]) {
          assert.ok(current.total > 0 && previous.total > 0, "这一段和上一段都有数");
          assert.deepEqual(current.points.filter(({ value }) => value === null).map(({ day }) => day), [dayAgo(12)]);
        }
        const youtube = plays.accounts.find(({ platform }) => platform === "youtube");
        assert.equal(youtube.state, "expired");
        for (const [platform, daysAgo] of [["douyin", 1], ["xiaohongshu", 2], ["youtube", 3]]) {
          assert.equal(plays.accounts.find((account) => account.platform === platform).lastDay, dayAgo(daysAgo), `${platform} 停在 ${daysAgo} 天前`);
        }
        const stopped = dailyStats({ accountId: youtube.accountId, days: 28, metric: "play", now });
        assert.ok(stopped.current.points.slice(-3).every(({ value }) => value === null), "停更后没有数据点");
        const stats = db.prepare(`
          SELECT COUNT(*) n FROM post_snapshot
           WHERE post_id IN (SELECT id FROM post WHERE publish_id IN ('demo_pub_19','demo_pub_20','demo_pub_21'))
        `).get().n;
        assert.ok(stats > 3, "好、平、差三条也有后续快照");
      });
    }
  }
});
