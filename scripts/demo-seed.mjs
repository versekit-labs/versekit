#!/usr/bin/env node
// 演示数据（#180）：在指定的 HIFABU_HOME 里造出今天页、作品页的典型数据，供验收与演示用。
//
//   HIFABU_HOME=$(mktemp -d) node scripts/demo-seed.mjs        # 或：HIFABU_HOME=... hifabu demo seed
//
// 造出来的东西：
//   · 待确认：一个长片作品（含一支长片 + 一支短片，各发两个平台）
//   · 已发布：三条，24 小时播放分别是平时的 4 倍（好）、1 倍（正常）、0.3 倍（差）
//   · 出问题：一条 failed，带 error_code 与人话
//   · 账号历史作品：几条不是从 Hifabu 发的；抖音暂停中，YouTube 登录过期
//   · 近 70 天按天的快照和各账号粉丝总数（数据页的合计、大图、作品表）：12 天前整天缺采，几个账号停在几天前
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

  // 图表按本机日期列出横轴，采集分桶则用平台的日历。先确定日期，再把采集时刻限制在对应的桶里。
  const today = new Date(now);
  const year = today.getFullYear();
  const month = today.getMonth();
  const day = today.getDate();
  const captureOnDay = (platform, daysAgo, hoursAgo) => {
    const local = platform === "tiktok" || platform === "youtube";
    const midnight = (date) => local
      ? new Date(year, month, date).getTime()
      : Date.UTC(year, month, date) - 8 * HOUR;
    const start = midnight(day - daysAgo);
    if (start > now) return null;
    const end = midnight(day - daysAgo + 1);
    return Math.min(Math.max(start, now - daysAgo * DAY - hoursAgo * HOUR), end - 1, now);
  };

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
  // 小红书的 24 小时快照也落在停更日内。
  insertPublish({ workId: poor.id, cut: poor.work.cuts[0], accountId: accounts.xiaohongshu, state: "published", publishedAt: captureOnDay("xiaohongshu", 2, 0) - DAY, play: 30 });

  // 一期带多个成片、发到不同平台（#918 数据页「按期」合成一行）：竖屏发抖音系的 TikTok 和小红书，横屏发 B 站和 TikTok。
  const multi = addWork("演示·一期多成片", [["中文竖屏", "multi-v.mp4"], ["中文横屏", "multi-h.mp4"]]);
  const [vertical, horizontal] = multi.work.cuts;
  insertPublish({ workId: multi.id, cut: vertical, accountId: accounts.tiktok, state: "published", publishedAt: now - 4 * DAY, play: 250 });
  insertPublish({ workId: multi.id, cut: vertical, accountId: accounts.xiaohongshu, state: "published", publishedAt: now - 4 * DAY, play: 60 });
  insertPublish({ workId: multi.id, cut: horizontal, accountId: accounts.bilibili, state: "published", publishedAt: now - 4 * DAY, play: 180 });
  insertPublish({ workId: multi.id, cut: horizontal, accountId: accounts.tiktok, state: "published", publishedAt: now - 4 * DAY, play: 120 });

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
  listed("douyin", captureOnDay("douyin", 1, 0), [["demo_post_d1", "演示·抖音上的旧作品", 20, 2745]]);
  listed("youtube", captureOnDay("youtube", 3, 0), [["demo_post_y1", "演示·YouTube 上的旧作品", 35, 388]]);
  pauseAccount(accounts.douyin, { until: now + 2 * DAY, reason: "平台要求验证，先停下自动操作", source: "demo" });
  db.prepare("UPDATE account SET state = 'expired' WHERE id = ?").run(accounts.youtube);

  // 5. 按天的快照和账号粉丝总数（#906）：数据页的合计、按天大图和作品表要「随时间多次采」的数据。
  //    走 recordListPage（和真实采集同一条写入路径），不直接写表。只补比发布晚 31 小时以上的快照，
  //    避开发布后 24 小时（含前后 6 小时）那一刻，所以上面的倍数（4 倍 / 1 倍 / 0.3 倍）不变。
  //    再补一批更早的作品（35–75 天前），让「前 28 天」那一段也有数。
  //    故意留缺口：12 天前整天没采；小红书停在 2 天前；抖音停在 1 天前；YouTube 登录过期，停在 3 天前。
  const SERIES_DAYS = 70;
  const GAP_DAY = 12;
  const stoppedAfter = { tiktok: 0, bilibili: 0, xiaohongshu: 2, douyin: 1, youtube: 3 };
  const followers0 = { tiktok: 640, bilibili: 3110, xiaohongshu: 8420, douyin: 12350, youtube: 412 };
  const growth = { tiktok: 3, bilibili: 9, xiaohongshu: 26, douyin: 31, youtube: 1 };
  // 各平台给哪些指标（演示假设）：YouTube 只有播放、赞、评；B 站没有退出率和完播率。
  const shape = {
    xiaohongshu: ["like", "comment", "fav", "share", "fans_delta", "impressions", "ctr", "exit_2s_rate", "finish_5s_rate", "finish_rate", "avg_view_seconds"],
    douyin: ["like", "comment", "fav", "share", "fans_delta", "finish_rate", "avg_view_seconds"],
    tiktok: ["like", "comment", "fav", "share", "fans_delta", "finish_rate", "avg_view_seconds"],
    bilibili: ["like", "comment", "fav", "share", "fans_delta", "avg_view_seconds"],
    youtube: ["like", "comment"],
  };
  for (const platform of Object.keys(accounts)) {
    const capturedAt = captureOnDay(platform, stoppedAfter[platform], 2) ?? now - 2 * HOUR;
    listed(platform, capturedAt, [[36, 620], [44, 410], [53, 880], [61, 350], [74, 540]].map(([daysAgo, play], i) =>
      [`demo_old_${platform}_${i}`, `演示·更早的作品 ${platform} ${i + 1}`, daysAgo, play]));
  }
  const hash = (text) => [...text].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
  const grown = (age) => 1 - Math.exp(-age / 4) + 0.02 * age;
  const platformOf = new Map(Object.entries(accounts).map(([platform, id]) => [id, platform]));
  const stored = db.prepare(
    `SELECT p.id, p.account_id AS accountId, p.external_id AS externalId, p.url, p.title, p.published_at AS publishedAt,
            (SELECT s.captured_at FROM post_snapshot s WHERE s.post_id = p.id ORDER BY s.captured_at DESC LIMIT 1) AS lastAt,
            (SELECT json_extract(s.metrics_json, '$.play') FROM post_snapshot s WHERE s.post_id = p.id ORDER BY s.captured_at DESC LIMIT 1) AS lastPlay
       FROM post p WHERE p.published_at IS NOT NULL`,
  ).all().filter((r) => r.lastPlay != null);
  const metricsAt = (post, platform, capturedAt) => {
    const age = (capturedAt - post.publishedAt) / DAY;
    const play = Math.round(post.lastPlay * grown(age) / grown((post.lastAt - post.publishedAt) / DAY));
    const h = hash(post.externalId);
    const unit = (n) => ((h >>> n) % 100) / 100; // 这条作品自己的个性：0–0.99
    const all = {
      like: Math.round(play * (0.03 + 0.03 * unit(1))), comment: Math.round(play * (0.003 + 0.006 * unit(2))),
      fav: Math.round(play * (0.008 + 0.03 * unit(3))), share: Math.round(play * (0.003 + 0.012 * unit(4))),
      fans_delta: Math.round(play * (0.0008 + 0.005 * unit(5))),
      impressions: Math.round(play * (4 + 4 * unit(6))), ctr: Math.round((0.045 + 0.07 * unit(7)) * 1000) / 1000,
      exit_2s_rate: Math.round((0.24 + 0.3 * unit(8)) * 1000) / 1000, finish_5s_rate: Math.round((0.36 + 0.3 * unit(9)) * 1000) / 1000,
      finish_rate: Math.round((0.08 + 0.25 * unit(10)) * 1000) / 1000, avg_view_seconds: Math.round(14 + 40 * unit(11)),
    };
    return { play, ...Object.fromEntries(shape[platform].map((key) => [key, all[key]])) };
  };
  for (let k = SERIES_DAYS; k >= 0; k--) {
    if (k === GAP_DAY) continue;
    for (const [platform, accountId] of Object.entries(accounts)) {
      if (k < stoppedAfter[platform]) continue;
      const capturedAt = captureOnDay(platform, k, 5);
      if (capturedAt == null) continue;
      const posts = stored.filter((r) => r.accountId === accountId && capturedAt >= r.publishedAt + 31 * HOUR).map((r) => ({
        externalId: r.externalId, title: r.title, url: r.url ?? `https://example.com/demo/${r.externalId}`, publishedAt: r.publishedAt, source: "api", status: "ok",
        metrics: metricsAt(r, platform, capturedAt),
      }));
      const followersTotal = followers0[platform] + (SERIES_DAYS - k) * growth[platform] + (growth[platform] >= 9 ? hash(`${platform}${k}`) % 3 : 0);
      recordListPage(accountId, posts, { capturedAt, followersTotal });
    }
  }

  // 6. 头部作品的留存、流量来源和评论（#916）：抽屉里这三块只在有数据时才出现。
  //    表结构与 docs/BLUEPRINT.md 一致；采集器还没落表时由这里按同样的形状补上，已有就不动。
  db.exec(`CREATE TABLE IF NOT EXISTS post_detail (post_id TEXT, captured_at INTEGER, retention_json TEXT, sources_json TEXT, PRIMARY KEY(post_id, captured_at));
           CREATE TABLE IF NOT EXISTS post_comment (post_id TEXT, captured_at INTEGER, comments_json TEXT, PRIMARY KEY(post_id, captured_at));`);
  const star = db.prepare(
    `SELECT post.id FROM post JOIN publish p ON p.id = post.publish_id
      WHERE p.work_id = ? ORDER BY post.first_seen_at LIMIT 1`,
  ).get(good.id);
  if (star) {
    const at = now - 2 * HOUR;
    db.prepare("INSERT OR REPLACE INTO post_detail VALUES (?,?,?,?)").run(
      star.id, at,
      JSON.stringify({ s1: 0.92, s2: 0.78, s3: 0.66, s5: 0.51, s10: 0.37, s15: 0.28, s30: 0.15 }),
      JSON.stringify([
        { source: "推荐", impressions: 5200 },
        { source: "关注页", impressions: 2100 },
        { source: "搜索", impressions: 900 },
        { source: "主页", impressions: 400 },
      ]),
    );
    db.prepare("INSERT OR REPLACE INTO post_comment VALUES (?,?,?)").run(
      star.id, at,
      JSON.stringify([
        { text: "这期讲得太清楚了，已经转给同事", likes: 48, at: now - 2 * DAY },
        { text: "想看下一期怎么发布到多个平台", likes: 31, at: now - 2 * DAY },
        { text: "结尾那个对比图是用什么做的？", likes: 12, at: now - DAY },
        { text: "字幕有一处错字，第 2 分钟左右", likes: 5, at: now - DAY },
      ]),
    );
  }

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
