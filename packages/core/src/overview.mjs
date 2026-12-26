// 总览聚合与 bootstrap 快照（issue #23；验收 ACC-overview-01 / 02、ACC-matrix-01）。
//
// 原型 docs/design/store.js 里的 aggregate() / conflicts() / counts() 已经在 schedule.mjs 落地；
// 这里补上剩下的那一半：当前组、组列表、账号、数据新鲜度、口径化计数，以及跨组只读矩阵。
// Web 和 CLI 都只读这一份结果，页面数字、`hifabu --json` 与 `/api` 才不会各算一遍。
//
// 计数口径（ACC-overview-01 的「数字带口径」）：
//   works     = 在用账号的 publish 关联到的 work 去重计数
//   publishes = 在用账号的 publish 行数；同一作品每上一个平台账号算 1 条
// 一个作品发三端 = 1 个作品 + 3 条平台发布，这两个数不能互相替代。

import { open, MISSED_WHILE_LOGGED_OUT } from "./index.mjs";
import { getBinding, getFeishuSettings, getFeishuDelivery, currentGroup, listAccounts, listGroups, deriveStatus, statusState, showWork, publishCoverage, duplicatePublishNotes, postStorageReady, publishedEditStatus, resultUnconfirmed, DROPPABLE_PUBLISH_STATES, suggestedSchedule, timeView } from "./store.mjs";
import { copyLabel, copyPlatformOf } from "./plan-rules.mjs";
import { withBaselines } from "./baseline.mjs";
import { LOGIN_TRACKED } from "./scheduler.mjs";
import { pausedAccountIds, view as egressView } from "./egress.mjs";
import { relayArrivalMessage } from "./events.mjs";

/** 1 小时内采集算「新鲜」；超过 24 小时仍未采集算「坏掉」。与总览页的 5/8 口径一致。 */
export const FRESH_AFTER_MS = 3600e3;
export const STALE_AFTER_MS = 24 * 3600e3;

export const COUNT_DEFINITIONS = {
  works: "作品数：在用账号至少有一条平台发布的作品数（一个作品发三端仍然只算 1 个作品）",
  publishes: "平台发布数：在用账号的 publish 行数；同一作品每上一个平台账号算 1 条",
  publishedPublishes: "已发布成功的平台发布数：在用账号状态为 published / published_limited 的平台稿数",
};

// ------------------------------------------------------------------ 登录要撑多久（视频号，#275）
//
// 视频号的登录撑不了多久，所有者要的第一件事是「量清楚到底能撑多久」。原始数据是账号事件：
// account.login_ok（每次登录成功）和 account.check_result（每次检查，正常 / 过期）。
// 一次「登录」= 从 login_ok 到之后第一次查到过期；中间再扫一次码就重新计时，被打断的那次不算数。
// 全部用事件里的时间算（payload.at），传入 now，所以能用假时钟测。

export const RECENT_LOGINS = 5;
const LOGIN_PLATFORM_LABEL = { shipinhao: "视频号" };
export const loginPlatformLabel = (platform) => LOGIN_PLATFORM_LABEL[platform] ?? platform;

export const hoursText = (ms) => (ms < 3600e3 ? "不到 1 小时" : `${Math.round(ms / 3600e3)} 小时`);

/** records：[{ kind: "login" | "expired", at }]，按时间从早到晚。 */
export function computeLoginClock(records, now = Date.now()) {
  let start = null;
  const done = [];
  for (const r of records) {
    if (r.kind === "login") start = r.at;
    else if (r.kind === "expired" && start != null) {
      done.push(Math.max(0, r.at - start));
      start = null;
    }
  }
  const recent = done.slice(-RECENT_LOGINS);
  const avgMs = recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : null;
  const currentMs = start != null ? Math.max(0, now - start) : null;
  const parts = [];
  if (currentMs != null) parts.push(`这次登录已 ${hoursText(currentMs)}`);
  parts.push(avgMs != null ? `平均撑 ${hoursText(avgMs)}` : "还在记录");
  return {
    since: start,
    currentMs,
    currentHours: currentMs == null ? null : Math.round((currentMs / 3600e3) * 10) / 10,
    completed: done.length,
    averageMs: avgMs,
    averageHours: avgMs == null ? null : Math.round((avgMs / 3600e3) * 10) / 10,
    label: parts.join(" · "),
  };
}

export function loginRecords(accountId) {
  return open()
    .prepare(
      `SELECT type, payload_json, created_at FROM event
        WHERE type IN ('account.login_ok', 'account.check_result') AND payload_json LIKE ?
        ORDER BY created_at, rowid`,
    )
    .all(`%"accountId":${JSON.stringify(accountId)}%`)
    .map((r) => {
      let p = {};
      try {
        p = JSON.parse(r.payload_json) ?? {};
      } catch {
        /* 坏记录当作没有 */
      }
      return { type: r.type, p, at: Number.isFinite(p.at) ? p.at : r.created_at };
    })
    .filter((r) => r.p.accountId === accountId)
    .map((r) => (r.type === "account.login_ok" ? { kind: "login", at: r.at } : r.p.result === "expired" ? { kind: "expired", at: r.at } : null))
    .filter(Boolean);
}

/** 这个账号的登录时长；不是「只在需要时查登录」的平台返回 null。 */
export function loginClockOf(account, now = Date.now()) {
  if (!account || !LOGIN_TRACKED.has(account.platform)) return null;
  return computeLoginClock(loginRecords(account.id), now);
}

/** 矩阵固定五列。设计稿用 xhs / bili 简称，真实账号用 xiaohongshu / bilibili，别名在这里收口。 */
export const MATRIX_COLUMNS = [
  { platform: "xiaohongshu", label: "小红书", aliases: ["xhs"] },
  { platform: "douyin", label: "抖音", aliases: [] },
  { platform: "bilibili", label: "B站", aliases: ["bili"] },
  { platform: "youtube", label: "YouTube", aliases: [] },
  // tiktok-api = 官方接口后端（#143）：对人展示仍是 TikTok，同一列。
  { platform: "tiktok", label: "TikTok", aliases: ["tiktok-api"] },
];

const PLATFORM_ALIASES = new Map(
  MATRIX_COLUMNS.flatMap((c) => [[c.platform, c.platform], ...c.aliases.map((a) => [a, c.platform])]),
);

const asPlatform = (platform) => PLATFORM_ALIASES.get(String(platform)) ?? String(platform);

const zeroCounts = () => ({ works: 0, publishes: 0, publishedPublishes: 0 });

function latestCollection(conn, accountId, posts) {
  return (
    conn
      .prepare(
        posts
          ? `SELECT p.last_checked_at AS captured_at, s.source, s.status
               FROM post p JOIN post_snapshot s ON s.post_id = p.id
              WHERE p.account_id = ? ORDER BY p.last_checked_at DESC, s.captured_at DESC LIMIT 1`
          : `SELECT s.captured_at, s.source, s.status
           FROM snapshot s JOIN publish p ON p.id = s.publish_id
          WHERE p.account_id = ?
          ORDER BY s.captured_at DESC LIMIT 1`,
      )
      .get(accountId) ?? null
  );
}

function latestPublish(accountId) {
  const row =
    open()
      .prepare(
        `SELECT p.id, p.state, p.published_at, p.updated_at, w.title
           FROM publish p JOIN work w ON w.id = p.work_id
          WHERE p.account_id = ?
          ORDER BY COALESCE(p.published_at, p.updated_at) DESC LIMIT 1`,
      )
      .get(accountId) ?? null;
  if (!row) return null;
  return {
    publishId: row.id,
    state: row.state,
    at: row.published_at ?? row.updated_at,
    title: row.title,
  };
}

/**
 * 一个账号的数据新鲜度。只看「最近一次采集」与账号是否还能采：
 *  · expired / banned → bad（采集已经停了，有旧数据也不可信）
 *  · 还没采过         → unknown（新账号，不假装新鲜）
 *  · ≤ 1h / ≤ 24h / 更久 → ok / warn / bad
 * 返回结构是页面与 CLI 共用的同一份，不在前端再判一次。
 */
export function freshnessOf({ state, lastCollectedAt }, now = Date.now()) {
  if (state === "expired" || state === "banned") {
    return {
      level: "bad",
      reason: "账号已失效，发布与采集暂停",
      lastCollectedAt: lastCollectedAt ?? null,
      freshAfterMs: FRESH_AFTER_MS,
      staleAfterMs: STALE_AFTER_MS,
    };
  }
  if (lastCollectedAt == null) {
    return {
      level: "unknown",
      reason: "还没有采集数据",
      lastCollectedAt: null,
      freshAfterMs: FRESH_AFTER_MS,
      staleAfterMs: STALE_AFTER_MS,
    };
  }
  const age = now - Number(lastCollectedAt);
  if (age <= FRESH_AFTER_MS) {
    return {
      level: "ok",
      reason: "1 小时内采集",
      lastCollectedAt: Number(lastCollectedAt),
      freshAfterMs: FRESH_AFTER_MS,
      staleAfterMs: STALE_AFTER_MS,
    };
  }
  if (age <= STALE_AFTER_MS) {
    return {
      level: "warn",
      reason: "超过 1 小时未采集",
      lastCollectedAt: Number(lastCollectedAt),
      freshAfterMs: FRESH_AFTER_MS,
      staleAfterMs: STALE_AFTER_MS,
    };
  }
  return {
    level: "bad",
    reason: "超过 24 小时未采集",
    lastCollectedAt: Number(lastCollectedAt),
    freshAfterMs: FRESH_AFTER_MS,
    staleAfterMs: STALE_AFTER_MS,
  };
}

/**
 * 账号读模型：原始账号字段 + 组名 + 最近采集 / 最近发布 + 新鲜度。
 * account.list 与 bootstrap.accounts 都走这里，所以「新鲜度面板与账号页一致」（ACC-overview-02）
 * 不是靠两张页面各自算，而是同一份对象。
 */
export function listAccountViews({ groupId = null, now = Date.now() } = {}) {
  const conn = open();
  const posts = postStorageReady(conn);
  const groups = new Map(listGroups().map((g) => [g.id, g]));
  return listAccounts({ groupId }).map((row) => {
    const collection = latestCollection(conn, row.id, posts);
    const publish = latestPublish(row.id);
    const lastCollectedAt = posts ? row.last_collected_at : collection?.captured_at ?? null;
    const freshness = freshnessOf({ state: row.state, lastCollectedAt }, now);
    return {
      ...row,
      groupId: row.group_id ?? null,
      groupName: row.group_id ? (groups.get(row.group_id)?.name ?? null) : null,
      lastCollectedAt,
      collection: collection ? { at: collection.captured_at, source: collection.source, status: collection.status } : null,
      lastPublishAt: publish?.at ?? null,
      lastPublish: publish,
      freshness,
    };
  });
}

/** 新鲜度摘要。fresh 只数「1 小时内采集」的账号，unknown 不算新鲜。 */
export function freshnessSummary(accounts) {
  const levels = { ok: 0, warn: 0, bad: 0, unknown: 0 };
  for (const account of accounts) levels[account.freshness?.level ?? "unknown"] += 1;
  return {
    total: accounts.length,
    fresh: levels.ok,
    stale: levels.warn,
    failing: levels.bad,
    unknown: levels.unknown,
    ratio: `${levels.ok}/${accounts.length}`,
    freshRatio: accounts.length ? levels.ok / accounts.length : 0,
    freshAfterMs: FRESH_AFTER_MS,
    staleAfterMs: STALE_AFTER_MS,
  };
}

// ------------------------------------------------------------------ 计数：作品 vs 平台发布

function totalCounts(conn) {
  const row = conn
    .prepare(
      `SELECT COUNT(DISTINCT p.work_id) AS works,
              COUNT(*) AS publishes,
              SUM(CASE WHEN p.state IN ('published','published_limited') THEN 1 ELSE 0 END) AS publishedPublishes
         FROM publish p JOIN account a ON a.id = p.account_id
        WHERE a.removed_at IS NULL`,
    )
    .get();
  return {
    works: row.works ?? 0,
    publishes: row.publishes ?? 0,
    publishedPublishes: row.publishedPublishes ?? 0,
  };
}

function groupCountsMap(conn) {
  const map = new Map();
  const rows = conn
    .prepare(
      `SELECT a.group_id AS groupId,
              COUNT(DISTINCT p.work_id) AS works,
              COUNT(*) AS publishes,
              SUM(CASE WHEN p.state IN ('published','published_limited') THEN 1 ELSE 0 END) AS publishedPublishes
         FROM publish p JOIN account a ON a.id = p.account_id
        WHERE a.removed_at IS NULL AND a.group_id IS NOT NULL
        GROUP BY a.group_id`,
    )
    .all();
  for (const row of rows) {
    map.set(row.groupId, {
      works: row.works ?? 0,
      publishes: row.publishes ?? 0,
      publishedPublishes: row.publishedPublishes ?? 0,
    });
  }
  return map;
}

function stateCounts(conn, groupId = null) {
  const rows = conn.prepare(
    `SELECT p.state, COUNT(*) AS n
       FROM publish p JOIN account a ON a.id = p.account_id
      WHERE a.removed_at IS NULL AND (? IS NULL OR a.group_id = ?)
      GROUP BY p.state`,
  ).all(groupId, groupId);
  return Object.fromEntries(rows.sort((a, b) => a.state.localeCompare(b.state)).map((r) => [r.state, r.n]));
}

function countsFor(conn, groupId, groupMap, { all = false } = {}) {
  // 没有当前组时 counts 是 0，而不是偷偷回落到「全部组」——那会让首屏把别的组数字当成自己的。
  const base = all ? totalCounts(conn) : groupId ? (groupMap.get(groupId) ?? zeroCounts()) : zeroCounts();
  return {
    ...base,
    scope: all ? "all" : (groupId ?? null),
    byState: all ? stateCounts(conn, null) : groupId ? stateCounts(conn, groupId) : {},
    definitions: COUNT_DEFINITIONS,
  };
}

// ------------------------------------------------------------------ 跨组矩阵

/**
 * 跨组只读矩阵：每组 × 五平台的账号格。数据在 core 算好，Web 只渲染；
 * readOnly 是响应的一部分，页面不用再记「这里不能改」。
 */
export function buildMatrix(groups, accounts) {
  const byGroup = new Map();
  for (const account of accounts) {
    if (!account.group_id) continue;
    if (!byGroup.has(account.group_id)) byGroup.set(account.group_id, []);
    byGroup.get(account.group_id).push(account);
  }

  return {
    readOnly: true,
    note: "跨组矩阵只读：要改账号请进入对应账号组",
    columns: MATRIX_COLUMNS.map(({ platform, label, aliases }) => ({ platform, label, aliases })),
    groups: groups.map((group) => {
      const list = byGroup.get(group.id) ?? [];
      const cells = MATRIX_COLUMNS.map((column) => {
        const account = list.find((a) => asPlatform(a.platform) === column.platform) ?? null;
        return {
          platform: column.platform,
          label: column.label,
          filled: Boolean(account),
          account: account
            ? {
                id: account.id,
                accountId: account.id,
                platform: account.platform,
                handle: account.handle,
                state: account.state,
                lastCollectedAt: account.lastCollectedAt,
                freshness: account.freshness,
              }
            : null,
        };
      });
      return {
        id: group.id,
        groupId: group.id,
        name: group.name,
        accountCount: list.length,
        filled: cells.filter((c) => c.filled).length,
        slots: MATRIX_COLUMNS.length,
        cells,
      };
    }),
    totals: {
      groups: groups.length,
      accounts: accounts.filter((a) => a.group_id).length,
    },
  };
}

/**
 * bootstrap：一次拉齐外壳需要的快照。
 *
 * `accounts` 是全部账号（含未分组），每个带 groupId / groupName；页面按 `current` 过滤即可，
 * 跨组矩阵与汇总也复用同一份账号对象。`counts` / `freshness` 是当前组口径；
 * `rollup` 是跨组汇总且显式只读（ACC-overview-01）。
 */
export function buildBootstrap({ now = Date.now() } = {}) {
  const conn = open();
  const groups = listGroups();
  const current = currentGroup();
  const accounts = listAccountViews({ now });
  const groupMap = groupCountsMap(conn);
  const currentAccounts = current ? accounts.filter((a) => a.group_id === current.id) : [];

  return {
    current: current ? { id: current.id, name: current.name } : null,
    groups: groups.map((group) => ({
      ...group,
      counts: groupMap.get(group.id) ?? zeroCounts(),
      freshness: freshnessSummary(accounts.filter((a) => a.group_id === group.id)),
    })),
    accounts,
    freshness: freshnessSummary(currentAccounts),
    counts: countsFor(conn, current?.id ?? null, groupMap),
    rollup: {
      readOnly: true,
      note: "跨组汇总只读：这里只汇总数字，不改任何组的数据",
      counts: countsFor(conn, null, groupMap, { all: true }),
      freshness: freshnessSummary(accounts),
    },
    matrix: buildMatrix(groups, accounts),
  };
}

// ------------------------------------------------------------------ 账号组作用域（ACC-v2-group-01）

/**
 * work / today / stats 类命令的默认作用域：显式 --group 优先，否则是 group.use 记录的当前组；
 * 一个组都没选（首次使用、旧库）才是 null = 全部，与引入账号组之前一致。
 * 所有这些命令走这一个函数，「默认只看当前组」就不会各写各的。
 */
export function resolveScope(groupRef = null) {
  const group = groupRef ? (listGroups().find((g) => g.id === groupRef || g.name === groupRef) ?? null) : currentGroup();
  if (groupRef && !group) throw new Error(`没有这个账号组：${groupRef}（在系统页的账号组里看有哪些）`);
  return group ? { id: group.id, name: group.name } : null;
}

/** 作品列表，限定在一个账号组：状态只由这个组的平台稿推出；还没有任何平台稿的新作品不属于任何组，各组都看得到。 */
export function listWorksInScope(works, groupId) {
  if (!groupId) return works;
  const rows = open()
    .prepare(
      `SELECT p.id, p.work_id AS workId, p.account_id AS accountId, p.state, p.error_code, p.error_message, p.acked_at, p.cut_id AS cutId,
              c.title AS cutTitle, a.platform, a.group_id AS groupId
         FROM publish p JOIN account a ON a.id = p.account_id LEFT JOIN cut c ON c.id = p.cut_id`,
    )
    .all();
  const mine = new Map();
  const mineRows = new Map();
  const everWithPublishes = new Set();
  const covered = publishCoverage(rows);
  for (const r of rows) {
    everWithPublishes.add(r.workId);
    if (r.groupId !== groupId) continue;
    if (!mine.has(r.workId)) mine.set(r.workId, []);
    mine.get(r.workId).push(statusState({ ...r, coveredBy: covered.get(r.id) }));
    if (!mineRows.has(r.workId)) mineRows.set(r.workId, []);
    mineRows.get(r.workId).push({
      publishId: r.id,
      platform: r.platform,
      state: r.state,
      cutId: r.cutId,
      ...(r.error_code ? { error: { code: r.error_code, message: r.error_message ?? null } } : {}),
      ...(covered.has(r.id) ? { coveredBy: covered.get(r.id) } : {}),
      ...(r.acked_at != null ? { ackedAt: r.acked_at } : {}),
    });
  }
  return works
    .filter((w) => mine.has(w.id) || !everWithPublishes.has(w.id))
    .map((w) => {
      if (!mine.has(w.id)) return w;
      // 平台列表和有倍数的平台稿都只留这个组的（别的组账号的倍数不该出现在这里）。
      const keep = new Set(mineRows.get(w.id).map((r) => r.publishId));
      return {
        ...w,
        publishes: mine.get(w.id).length,
        status: deriveStatus(mine.get(w.id)),
        platformList: mineRows.get(w.id),
        compared: (w.compared ?? []).filter((c) => keep.has(c.publishId)),
      };
    });
}

/** The latest verification event applies only while the publish is still running. */
export function activePublishVerification(publishId, now = Date.now()) {
  const event = open().prepare(
    `SELECT e.id, e.type, json_extract(e.payload_json, '$.message') AS message,
            json_extract(e.payload_json, '$.expiresAt') AS expiresAt
       FROM event e JOIN publish p ON p.id = e.publish_id
      WHERE e.publish_id = ? AND p.state IN ('auto_running', 'draft_running')
        AND e.type IN ('publish.verification_waiting', 'publish.verification_ended')
      ORDER BY e.rowid DESC LIMIT 1`,
  ).get(publishId);
  return event?.type === "publish.verification_waiting" && event.expiresAt > now ? event : null;
}

function verificationFields(publishId, state, now) {
  if (state !== "auto_running" && state !== "draft_running") return {};
  const event = activePublishVerification(publishId, now);
  return event ? { verificationMessage: event.message } : {};
}

/** 单个作品只留这个组账号的平台稿；成片与版本照旧（它们不属于账号），状态按留下的重算。 */
export function showWorkInScope(workId, groupId, options) {
  const work = showWork(workId, options);
  const ids = groupId ? new Set(
    open()
      .prepare("SELECT p.id FROM publish p JOIN account a ON a.id = p.account_id WHERE p.work_id = ? AND a.group_id = ?")
      .all(workId, groupId)
      .map((r) => r.id),
  ) : null;
  const cuts = work.cuts.map((c) => {
    const publishes = c.publishes.filter((p) => !ids || ids.has(p.id))
      .map((p) => ({ ...p, ...verificationFields(p.id, p.state) }));
    return { ...c, publishes, status: ids ? deriveStatus(publishes.map(statusState)) : c.status };
  });
  return { ...work, cuts, status: ids ? deriveStatus(cuts.flatMap((c) => c.publishes.map(statusState))) : work.status };
}

/**
 * stats 行补上 24 小时播放与倍数，以及数据页要的「是哪个作品的哪支成片」（ACC-v3-fid-02）。
 * 行里没有 accountId / publishedAt，这里按 publishId 查回来；只往行上加字段，不改已有字段的含义。
 */
export function statsWithBaseline(rows) {
  if (!rows.length) return rows;
  const conn = open();
  const get = conn.prepare(
    `SELECT p.account_id AS accountId, p.published_at AS publishedAt, p.work_id AS workId, p.cut_id AS cutId,
            c.title AS cutTitle,
            (SELECT COUNT(*) FROM cut WHERE work_id = p.work_id) AS cutCount
       FROM publish p LEFT JOIN cut c ON c.id = p.cut_id WHERE p.id = ?`,
  );
  const enriched = withBaselines(
    rows.map((r) => ({ ...r, publishId: r.publishId, ...(get.get(r.publishId) ?? { accountId: null, publishedAt: null }) })),
  );
  return enriched.map(({ accountId, ...row }) => row); // accountId 是内部键，不外泄
}

// ------------------------------------------------------------------ hifabu today（ACC-v2-today-01）

export const TODAY_DEFINITIONS = {
  awaiting: "等确认的作品：有平台稿待确认、待手动处理或留在平台草稿中的作品，按成片分；「这支先不发」的不催",
  problems: "出了问题且尚未补上的平台稿、结果待核对的稿、还未标为知道了的锁成私享的稿，以及已发出待手动修改的稿",
  scheduled: "已确认等时间的队列：按计划时间从早到晚，没有时间的排最后",
  results: "最近发布满 24 小时的结果：发布已满 24 小时，最近的在前；倍数见 baseline",
  relogin: "要重新扫码的账号：只在需要时查登录的平台（视频号）登录过期了，扫完码自己消失",
  others: "其他每个账号组各有几件事等处理：待确认的成片数 + 出了问题的平台稿数",
};
const RESULTS_LIMIT = 20;
const AWAITING = new Set(["pending_confirm", "notify_pending", "draft_pending"]);
const TODAY_STALE_AFTER_MS = 72 * 3600e3;
const RUNNING = new Set(["auto_running", "draft_running"]);
const SCHEDULED = new Set(["queued", ...RUNNING]);
const isAwaiting = (row) => AWAITING.has(row.state) && !resultUnconfirmed(row);

function problemRows(rows, settledPublished) {
  const covered = publishCoverage(rows);
  return rows.flatMap((row) => {
    if (covered.has(row.id)) return [];
    const edits = publishedEditStatus(row);
    const forcedPrivate = statusState(row) === "forced_private" && !settledPublished.has(row.id);
    const existing = DROPPABLE_PUBLISH_STATES.has(row.state) || forcedPrivate || resultUnconfirmed(row);
    return existing || edits.pendingEdit ? [{ row, ...edits }] : [];
  });
}

function todayRows(conn, groupId) {
  return conn
    .prepare(
      `SELECT p.id, p.state, p.mode, p.scheduled_at AS scheduledAt, p.published_at AS publishedAt, p.updated_at AS updatedAt,
              p.requested_at, p.time_source, COALESCE(c.rev, 0) AS rev,
              p.error_code, p.error_message, p.acked_at, p.external_url AS url, p.work_id AS workId, p.cut_id AS cutId, p.overrides_json,
              p.account_id AS accountId, a.platform, a.handle, a.state AS accountState, COALESCE(NULLIF(a.display_name, ''), a.handle) AS account_name, a.group_id AS groupId,
              w.title AS workTitle, c.title AS cutTitle, v.language
         FROM publish p
         JOIN account a ON a.id = p.account_id
         JOIN work w ON w.id = p.work_id
         LEFT JOIN cut c ON c.id = p.cut_id
         LEFT JOIN cut_version v ON v.id = p.version_id
        WHERE a.removed_at IS NULL AND (? IS NULL OR a.group_id = ?)
        ORDER BY p.created_at, p.id`,
    )
    .all(groupId, groupId);
}

const baseItem = (r) => ({
  publishId: r.id,
  workId: r.workId,
  workTitle: r.workTitle,
  cutId: r.cutId,
  cutTitle: r.cutTitle,
  accountId: r.accountId,
  platform: r.platform,
  handle: r.handle,
  accountName: r.account_name,
  language: r.language ?? null,
  state: r.state,
  scheduledAt: r.scheduledAt,
});

/** 等确认、有人定过时间的稿，过期了显示顺延后的时间，和作品页、和确认时核对的是同一个。 */
function shownTime(row, now) {
  const view = timeView(row, now);
  if (!view.seen || view.timeSource === "system") return view;
  const { at, originalAt, shifted } = suggestedSchedule(row, now);
  return { ...view, scheduledAt: at, ...(shifted ? { originalAt, shifted } : {}) };
}

/**
 * 「现在要我做什么」：四块 + 其他组的待办数。只读，不改任何状态；数字在这里算好，Web 和卡片只渲染。
 * 平台数字不跨平台相加：results 每行是一条平台稿自己的 24 小时播放，倍数只和同一账号比。
 */
/**
 * 要你确认的现在能不能到飞书（#311）：到不了时「今天」照常列出，只是在上面写一句为什么只在网页上。
 * via=feishu 才会发卡片；why：off 不用飞书 / failed 卡片发不出去 / confirm_off 关了「要你确认的」。
 * 没接过飞书（none）不写：那本来就是网页上做。
 */
export function notifyRoute() {
  const settings = getFeishuSettings();
  const delivery = getFeishuDelivery();
  const bound = Boolean(getBinding("feishu"));
  if (settings.off) return { via: "web", why: "off", reason: null };
  if (!bound) return { via: "web", why: "none", reason: null };
  if (delivery.failure) return { via: "web", why: "failed", reason: delivery.failure.reason };
  if (!settings.kinds.confirm) return { via: "web", why: "confirm_off", reason: null };
  return { via: "feishu", why: null, reason: null };
}

export function buildToday({ groupId = null, now = Date.now() } = {}) {
  const conn = open();
  const scope = groupId ? listGroups().find((g) => g.id === groupId) : null;
  const rows = todayRows(conn, groupId);
  // 只收起操作时已发出的稿。后来发出的稿和后来到的待改文案照常显示。
  const settledPublished = new Set(conn.prepare(
    `SELECT DISTINCT p.value AS id FROM event e, json_each(e.payload_json, '$.published') p
      WHERE e.publish_id IS NULL AND e.type = 'work.settled'`,
  ).all().map((row) => row.id));
  // 出口位置变了的账号（#310）：它们的平台稿照常保留，只是不会被领取；页面据 paused 写「暂停中」。
  const pausedSet = new Set(pausedAccountIds());
  const item = (r) => ({
    ...baseItem(r),
    ...shownTime({ ...r, scheduled_at: r.scheduledAt, account_id: r.accountId }, now),
    ...verificationFields(r.id, r.state, now),
    paused: pausedSet.has(r.accountId),
    ...(r.state === "queued" && r.accountState === "expired" ? { waitingForLogin: true } : {}),
    ...(r.state === "pending_confirm" && r.error_code === MISSED_WHILE_LOGGED_OUT ? { reconfirmReason: r.error_message } : {}),
  });

  const awaitingRows = rows.filter(isAwaiting);
  const problemEntries = problemRows(rows, settledPublished);
  const scheduledRows = rows.filter((r) => SCHEDULED.has(r.state));
  // 只有存在待办才有作品卡片。队列里的新计划或正在发送的稿可以阻止整张卡片被收起。
  const todoRows = [...awaitingRows, ...problemEntries.map(({ row }) => row)];
  const staleWorks = new Set(todoRows.map((r) => r.workId));
  const cutoff = now - TODAY_STALE_AFTER_MS;
  for (const r of [...todoRows, ...scheduledRows]) {
    const at = r.scheduledAt ?? r.updatedAt;
    if (RUNNING.has(r.state) || !Number.isFinite(at) || at > cutoff) staleWorks.delete(r.workId);
  }

  // 等确认：作品 → 成片 → 平台稿。
  const notes = duplicatePublishNotes(rows);
  const works = new Map();
  for (const r of awaitingRows) {
    if (!works.has(r.workId)) works.set(r.workId, { workId: r.workId, title: r.workTitle, cuts: new Map() });
    const w = works.get(r.workId);
    const key = r.cutId ?? `none:${r.id}`;
    if (!w.cuts.has(key)) w.cuts.set(key, { cutId: r.cutId, title: r.cutTitle ?? r.workTitle, publishes: [] });
    w.cuts.get(key).publishes.push({ ...item(r), ...(notes.has(r.id) ? { notes: notes.get(r.id) } : {}) });
  }
  const awaiting = [...works.values()].map((w) => ({ ...w, cuts: [...w.cuts.values()] }));
  const arrivalEvent = conn.prepare("SELECT json_extract(payload_json, '$.fromRelay') AS arrived FROM event WHERE dedupe_key = ?");
  const arrivals = [];
  for (const work of awaiting) {
    if (!arrivalEvent.get(`work:${work.workId}:awaiting_confirm`)?.arrived) continue;
    const count = work.cuts.flatMap((c) => c.publishes).filter((p) => p.state === "pending_confirm").length;
    if (count) arrivals.push({ workId: work.workId, count, message: relayArrivalMessage(work.title, count) });
  }

  const problems = problemEntries.map(({ row, pendingEdit, publishedEditBefore }) => {
    const error = row.error_code ? { code: row.error_code, message: row.error_message } : null;
    if (!pendingEdit) return { ...item(row), error };

    const platform = copyLabel(row.platform);
    const editError = { code: "published_copy_changed", message: `已发出的和最新文案不一样，请在${platform}里编辑。` };
    const args = { publishId: row.id, ...(pendingEdit.deliveryId && { deliveryId: pendingEdit.deliveryId }) };
    return {
      ...item(row), error: error ?? editError, url: row.url,
      pendingEdit, publishedEditBefore,
      actions: [
        ...(row.url ? [{ label: "打开这条", url: row.url }] : []),
        { label: "我已在平台上改好", command: "publish.markEdited", args },
        { label: "不改了", command: "publish.discardEdit", args },
      ],
    };
  });

  const byTime = (a, b) => (a.scheduledAt ?? Infinity) - (b.scheduledAt ?? Infinity) || a.publishId.localeCompare(b.publishId);
  const scheduled = scheduledRows.map(item).sort(byTime);
  const byPlatform = new Map();
  for (const publish of scheduled.filter((p) => p.waitingForLogin)) {
    const platform = copyPlatformOf(publish.platform);
    if (!byPlatform.has(platform)) byPlatform.set(platform, []);
    byPlatform.get(platform).push(publish);
  }
  const waitingForLogin = [...byPlatform].map(([platform, publishes]) => ({ platform, count: publishes.length, publishes }));

  const matured = rows
    .filter((r) => !settledPublished.has(r.id) && ["published", "published_limited"].includes(r.state) && r.publishedAt != null && now - r.publishedAt >= 24 * 3600e3)
    .sort((a, b) => b.publishedAt - a.publishedAt || a.id.localeCompare(b.id))
    .slice(0, RESULTS_LIMIT);
  const results = withBaselines(matured.map((r) => ({ ...r, publishId: r.id }))).map((r) => ({
    publishId: r.id,
    workId: r.workId,
    workTitle: r.workTitle,
    cutTitle: r.cutTitle,
    platform: r.platform,
    handle: r.handle,
    accountName: r.account_name,
    state: r.state,
    publishedAt: r.publishedAt,
    url: r.url,
    ...r.baseline,
  }));

  // 其他组：只在「看某一个组」时有意义；看全部时没有「其他」。
  const others = groupId
    ? listGroups()
        .filter((g) => g.id !== groupId)
        .map((g) => {
          const theirs = todayRows(conn, g.id);
          const cuts = new Set(theirs.filter(isAwaiting).map((r) => r.cutId ?? `none:${r.id}`));
          const problemCount = problemRows(theirs, settledPublished).length;
          return { group: { id: g.id, name: g.name }, awaiting: cuts.size, problems: problemCount, total: cuts.size + problemCount };
        })
    : [];

  // 要重新扫码的账号（视频号）：和出问题的平台稿一样进「要处理」，不用等到发布失败才知道。
  const relogin = listAccounts({ groupId })
    .filter((a) => LOGIN_TRACKED.has(a.platform) && a.state === "expired")
    .map((a) => ({
      accountId: a.id,
      platform: a.platform,
      handle: a.handle,
      state: a.state,
      text: `${loginPlatformLabel(a.platform)}要重新扫码`,
    }));

  const where = egressView({ groupId });
  return {
    group: scope ? { id: scope.id, name: scope.name } : null,
    awaiting,
    staleWorkIds: [...staleWorks],
    arrivals,
    problems,
    relogin,
    notify: notifyRoute(),
    // 出口位置变了：「今天」最上面（确认面板之上）的待办。paused = 暂停发布的账号；没变时 paused 为空。
    egress: {
      paused: where.paused,
      pausedCount: where.pausedCount,
      waitingCount: where.waitingCount,
      place: where.lines.find((l) => l.countryCode && !l.error)?.place ?? null,
      note: where.paused.find((a) => a.locationUnknown)?.note ?? null,
    },
    scheduled,
    waitingForLogin,
    results,
    others,
    definitions: TODAY_DEFINITIONS,
  };
}
