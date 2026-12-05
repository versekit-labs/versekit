#!/usr/bin/env node
// 演示数据（#180）：在指定的 HIFABU_HOME 里造出今天页、作品页的典型数据，供验收与演示用。
//
//   HIFABU_HOME=$(mktemp -d) node scripts/demo-seed.mjs        # 或：HIFABU_HOME=... vk demo seed
//
// 造出来的东西：
//   · 待确认：一个长片作品（含一支长片 + 一支短片，各发两个平台）
//   · 已发布：三条，24 小时播放分别是平时的 4 倍（好）、1 倍（正常）、0.3 倍（差）
//   · 出问题：一条 failed，带 error_code 与人话
//   · 账号历史作品：几条不是从 Hifabu 发的；抖音暂停中，YouTube 登录过期
// 账号全是假的，且 last_checked_at 都写成「刚刚」——哪怕有人误起了不带 --offline 的服务，
// 调度器也不会马上给它们排体检。
//
// 安全：必须显式给 HIFABU_HOME。不给就会写进真实的家目录，那正是这个脚本要避免的事。

import { readEnv } from "../packages/core/src/env.mjs";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HOUR = 3600e3;
const DAY = 24 * HOUR;

async function load() {
  const core = await import("../packages/core/src/index.mjs");
  const { createCoreHandlers } = await import("../packages/core/src/handlers.mjs");
  const { createPublish } = await import("../packages/core/src/store.mjs");
  const { recordSnapshot } = await import("../packages/core/src/publish-flow.mjs");
  const { recordListPage, pauseAccount } = await import("../packages/core/src/store.mjs");
  return { core, createCoreHandlers, createPublish, recordSnapshot, recordListPage, pauseAccount };
}

export async function seedDemoAsync(options = {}) {
  if (!readEnv("HIFABU_HOME")) {
    throw new Error("没有设置 HIFABU_HOME：演示数据只能写进临时目录，例如 HIFABU_HOME=$(mktemp -d) vk demo seed");
  }
  return run(await load(), options.now ?? Date.now());
}

function run({ core, createCoreHandlers, createPublish, recordSnapshot, recordListPage, pauseAccount }, now) {
  core.ensureDirs();
  core.migrate();
  const db = core.open();
  const handlers = createCoreHandlers({
    adapters: ["tiktok", "bilibili", "xiaohongshu", "douyin", "youtube"].map((platform) => ({ platform })),
    log: () => {},
  });

  const dir = join(core.paths().state, "demo-assets");
  mkdirSync(dir, { recursive: true });
  const asset = (name) => {
    const p = join(dir, name);
    writeFileSync(p, "demo video placeholder");
    return p;
  };

  const group = handlers["group.add"]({ name: "演示组" });
  const accounts = {};
  for (const [platform, name] of [["tiktok", "@demo_tt"], ["bilibili", "@demo_bili"], ["xiaohongshu", "@demo_xhs"]]) {
    accounts[platform] = handlers["account.add"]({ platform, name, group: group.name }).id;
  }
  // 假账号不需要被体检：写成刚检查过，且登录态正常。
  db.prepare("UPDATE account SET last_checked_at = ?, last_ok_at = ?, state = 'ok' WHERE group_id IS NOT NULL").run(now, now);

  const addWork = (title, cuts) =>
    handlers["work.add"]({
      title,
      source: join(dir, `${title}.json`),
      cuts: cuts.map(([cutTitle, file]) => ({ title: cutTitle, versions: [{ language: "zh", asset: asset(file) }] })),
    });

  // 1. 待确认：长片 + 短片，各发两个平台。
  const pending = addWork("演示·一期访谈", [["访谈长片", "long.mp4"], ["访谈短片", "short.mp4"]]);
  const created = [];
  for (const cut of pending.work.cuts) {
    for (const platform of ["tiktok", "bilibili"]) {
      created.push(createPublish({ workId: pending.id, cutId: cut.id, accountId: accounts[platform], scheduledAt: now + 2 * HOUR }));
    }
  }

  // 2. 已发布：先给每个账号铺 6 条平时的历史（24 小时播放 100），倍数才算得出来。
  let n = 0;
  const insertPublish = ({ workId, cut, accountId, state, publishedAt, play, error }) => {
    const id = `demo_pub_${++n}`;
    const externalId = play == null ? null : accountId === accounts.tiktok ? `72000000000000000${String(n).padStart(2, "0")}`
      : accountId === accounts.bilibili ? `BV${String(n).padStart(10, "0")}` : n.toString(16).padStart(24, "0");
    db.prepare(
      `INSERT INTO publish (id, work_id, cut_id, version_id, account_id, state, published_at, external_id, error_code, error_message, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(id, workId, cut.id, cut.versions[0].id, accountId, state, publishedAt ?? null, externalId, error?.code ?? null, error?.message ?? null, now - DAY, now - DAY);
    if (play != null) {
      recordSnapshot({ publishId: id, capturedAt: publishedAt + DAY, source: "api", status: "ok", metrics: { play } });
    }
    return id;
  };
  // 每个账号的六条历史各用一支成片，满足 (cut_id, account_id) 唯一约束。
  const history = addWork("演示·历史作品", Array.from({ length: 6 }, (_, i) => [`历史 ${i + 1}`, `history-${i + 1}.mp4`]));
  for (const accountId of [accounts.tiktok, accounts.bilibili, accounts.xiaohongshu]) {
    for (const [i, cut] of history.work.cuts.entries()) {
      insertPublish({ workId: history.id, cut, accountId, state: "published", publishedAt: now - (30 - i) * DAY, play: 100 });
    }
  }
  const good = addWork("演示·爆款", [["爆款", "good.mp4"]]);
  const normal = addWork("演示·平稳", [["平稳", "normal.mp4"]]);
  const poor = addWork("演示·冷清", [["冷清", "poor.mp4"]]);
  insertPublish({ workId: good.id, cut: good.work.cuts[0], accountId: accounts.tiktok, state: "published", publishedAt: now - 3 * DAY, play: 400 });
  insertPublish({ workId: normal.id, cut: normal.work.cuts[0], accountId: accounts.bilibili, state: "published", publishedAt: now - 3 * DAY, play: 100 });
  insertPublish({ workId: poor.id, cut: poor.work.cuts[0], accountId: accounts.xiaohongshu, state: "published", publishedAt: now - 3 * DAY, play: 30 });

  // 3. 出问题。
  const broken = addWork("演示·发布失败", [["失败稿", "broken.mp4"]]);
  insertPublish({
    workId: broken.id,
    cut: broken.work.cuts[0],
    accountId: accounts.tiktok,
    state: "failed",
    error: { code: "demo_failed", message: "演示用的失败：素材转码超时，可以重试" },
  });

  // 4. 账号历史作品（#860）：不是从 Hifabu 发的几条，外加暂停、登录过期两种账号状况。
  for (const [platform, name] of [["douyin", "@demo_dy"], ["youtube", "@demo_yt"]]) {
    accounts[platform] = handlers["account.add"]({ platform, name, group: group.name }).id;
    db.prepare("UPDATE account SET last_checked_at = ?, last_ok_at = ?, state = 'ok' WHERE id = ?").run(now, now, accounts[platform]);
  }
  const listed = (platform, capturedAt, posts) =>
    recordListPage(accounts[platform], posts.map(([externalId, title, daysAgo, play]) => ({
      externalId, title, url: `https://example.com/demo/${externalId}`, publishedAt: now - daysAgo * DAY,
      source: "api", status: "ok", metrics: { play },
    })), { capturedAt });
  listed("bilibili", now - HOUR, [["demo_post_b1", "演示·直接在 B 站发的开箱", 2, 1830], ["demo_post_b2", "演示·两个月前的问答", 58, 6420]]);
  listed("tiktok", now - HOUR, [["demo_post_t1", "演示·手机上随手发的花絮", 12, 912]]);
  listed("douyin", now - DAY, [["demo_post_d1", "演示·抖音上的旧作品", 20, 2745]]);
  listed("youtube", now - 3 * DAY, [["demo_post_y1", "演示·YouTube 上的旧作品", 35, 388]]);
  pauseAccount(accounts.douyin, { until: now + 2 * DAY, reason: "平台要求验证，先停下自动操作", source: "demo" });
  db.prepare("UPDATE account SET state = 'expired' WHERE id = ?").run(accounts.youtube);

  const works = db.prepare("SELECT COUNT(*) n FROM work").get().n;
  const publishes = db.prepare("SELECT COUNT(*) n FROM publish").get().n;
  return { ok: true, home: core.paths().root, group: group.name, works, publishes, pending_confirm: created.length };
}

// 直接运行：node scripts/demo-seed.mjs
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  seedDemoAsync()
    .then((d) => console.log(JSON.stringify(d)))
    .catch((err) => {
      console.error(`出错：${err.message}`);
      process.exit(1);
    });
}
