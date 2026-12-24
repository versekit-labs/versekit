import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { reservePrivateFile, transaction } from "./control-store.mjs";

// Stats live apart from the control database so bulk writes never hold the lock that login and
// device.refresh wait on (docs/design/ACCOUNT-DATA-2026-12-05.md §5.4).
const schema = readFileSync(new URL("./stats.sql", import.meta.url), "utf8");
export const statsApplicationId = 0x48495354; // HIST
const applicationId = statsApplicationId;
const schemaVersion = 1;
const hourMs = 3_600_000;
const dayMs = 86_400_000;
export const postRetentionMs = 400 * dayMs;
export const commentRetentionMs = 90 * dayMs;
export const onlineWindowMs = 7 * dayMs;
export const queryPageSize = 1000;
export const limits = Object.freeze({
  push: { requestsPerHour: 60, recordsPerDay: 20_000 },
  query: { requestsPerHour: 30 },
});

const parse = (value) => value == null ? null : JSON.parse(value);
const encode = (value) => value == null ? null : JSON.stringify(value);
const overlay = (before, next) => next === undefined ? before : { ...before, ...next };

const postColumns = [
  "account_key", "url", "title", "published_at", "duration_s", "metrics_json", "checkpoints_json", "multiple",
  "delivery_scope", "work_key", "cut", "language", "gone",
];

// `next` has already lost its nulls, so every missing field keeps the stored value.
function postRow(next, old) {
  const pick = (value, column) => value ?? old?.[column] ?? null;
  const merged = (value, column) => encode(overlay(parse(old?.[column]) ?? undefined, value));
  return {
    account_key: next.accountKey,
    url: pick(next.url, "url"),
    title: pick(next.title, "title"),
    published_at: pick(next.publishedAt, "published_at"),
    duration_s: pick(next.durationS, "duration_s"),
    metrics_json: merged(next.metrics, "metrics_json"),
    checkpoints_json: merged(next.checkpoints, "checkpoints_json"),
    multiple: pick(next.multiple, "multiple"),
    delivery_scope: pick(next.delivery?.scope, "delivery_scope"),
    work_key: pick(next.delivery?.workKey, "work_key"),
    cut: pick(next.delivery?.cut, "cut"),
    language: pick(next.delivery?.language, "language"),
    gone: next.gone === undefined ? old?.gone ?? 0 : Number(next.gone),
  };
}

const detailRow = (next, old) => ({
  retention_json: encode(overlay(parse(old?.retention_json) ?? undefined, next.retention)),
  sources_json: next.sources ? encode(next.sources) : old?.sources_json ?? null,
});

const commentRow = (next) => ({ comments_json: encode(next.comments) });

export function openStatsStore(filename, { clock = Date.now, onCleanupError = () => {}, maintenance = false } = {}) {
  reservePrivateFile(filename, "数据库");
  const db = new DatabaseSync(filename);
  let timer;
  try {
    if (maintenance) db.exec("PRAGMA secure_delete = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");
    transaction(db, () => {
      const { application_id: id } = db.prepare("PRAGMA application_id").get();
      const { user_version: version } = db.prepare("PRAGMA user_version").get();
      if (id === applicationId && version === schemaVersion) return;
      const hasObjects = db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get();
      if (id !== 0 || version !== 0 || hasObjects) throw new Error("文件不是受支持的 Hifabu 数据库。");
      db.exec(`${schema}\nPRAGMA application_id = ${applicationId}; PRAGMA user_version = ${schemaVersion};`);
    });
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");

    // One upsert per sub-record kind. A newer or equal `at` applies; an identical replay writes nothing.
    function subRecord(table, columns, build) {
      const find = db.prepare(`SELECT * FROM ${table} WHERE user_id = ? AND platform = ? AND external_id = ?`);
      const all = [...columns, "at", "device_id"];
      const save = db.prepare(`
        INSERT INTO ${table} (user_id, platform, external_id, ${all.join(", ")})
        VALUES (?, ?, ?, ${all.map(() => "?").join(", ")})
        ON CONFLICT (user_id, platform, external_id) DO UPDATE SET ${all.map((name) => `${name} = excluded.${name}`).join(", ")}
      `);
      return ({ userId, deviceId }, next) => {
        const key = [userId, next.platform, next.externalId];
        const old = find.get(...key);
        if (old && next.at < old.at) return { result: "stale", changed: false };
        const row = build(next, old);
        if (old && next.at === old.at && columns.every((name) => row[name] === old[name])) return { result: "accepted", changed: false };
        save.run(...key, ...columns.map((name) => row[name]), next.at, deviceId);
        return { result: "accepted", changed: true };
      };
    }
    const writers = {
      posts: subRecord("stat_post", postColumns, postRow),
      details: subRecord("stat_detail", ["retention_json", "sources_json"], detailRow),
      comments: subRecord("stat_comment", ["comments_json"], commentRow),
    };

    const dropLogins = db.prepare("DELETE FROM stat_login WHERE user_id = ? AND device_id = ?");
    const addLogin = db.prepare(`
      INSERT OR REPLACE INTO stat_login (user_id, device_id, account_key, state, seen_at) VALUES (?, ?, ?, ?, ?)
    `);
    const touchLogins = db.prepare("UPDATE stat_login SET seen_at = ? WHERE user_id = ? AND device_id = ?");
    const deviceLogins = db.prepare("SELECT account_key FROM stat_login WHERE user_id = ? AND device_id = ? ORDER BY account_key");
    const accountLogins = db.prepare("SELECT device_id, state, seen_at FROM stat_login WHERE user_id = ? AND account_key = ?");
    const findAccount = db.prepare("SELECT * FROM stat_account WHERE user_id = ? AND account_key = ?");
    const saveAccount = db.prepare(`
      INSERT OR REPLACE INTO stat_account
        (user_id, account_key, platform, group_name, last_collected_at, state, paused_until, device_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const listAccounts = db.prepare(`
      SELECT platform, account_key AS accountKey, group_name AS groupName, last_collected_at AS lastCollectedAt,
        state, paused_until AS pausedUntil
      FROM stat_account WHERE user_id = $userId AND ($group IS NULL OR group_name = $group)
      ORDER BY platform, account_key
    `);
    const bumpVersion = db.prepare(`
      INSERT INTO stat_version (user_id, version) VALUES (?, 1) ON CONFLICT (user_id) DO UPDATE SET version = version + 1
    `);
    const findVersion = db.prepare("SELECT version FROM stat_version WHERE user_id = ?");
    const versionOf = (userId) => findVersion.get(userId)?.version ?? 0;

    const usageSince = db.prepare("SELECT at, records FROM stat_usage WHERE device_id = ? AND kind = ? AND at > ? ORDER BY at");
    const addUsage = db.prepare("INSERT INTO stat_usage (user_id, device_id, kind, at, records) VALUES (?, ?, ?, ?, ?)");

    // Seconds until enough of the oldest entries leave the window to free `excess` units.
    function waitFor(rows, weight, excess, windowMs, now) {
      let freed = 0;
      const row = rows.find((entry) => (freed += weight(entry)) >= excess);
      return Math.max(1, Math.ceil(((row?.at ?? now) + windowMs - now) / 1000));
    }

    const findPosts = db.prepare(`
      SELECT * FROM stat_post p
      WHERE user_id = $userId AND coalesce(published_at, at) >= $since
        AND ($workKeys IS NULL OR work_key IN (SELECT value FROM json_each($workKeys)))
        AND ($group IS NULL OR account_key IN
          (SELECT account_key FROM stat_account WHERE user_id = $userId AND group_name = $group))
        AND (platform, external_id) > ($afterPlatform, $afterId)
      ORDER BY platform, external_id LIMIT ${queryPageSize + 1}
    `);
    const findDetail = db.prepare("SELECT * FROM stat_detail WHERE user_id = ? AND platform = ? AND external_id = ?");
    const findComment = db.prepare("SELECT * FROM stat_comment WHERE user_id = ? AND platform = ? AND external_id = ? AND at >= ?");

    const userTables = ["stat_account", "stat_post", "stat_detail", "stat_comment", "stat_version", "stat_login", "stat_usage"];

    const expiredPost = (alias) => `coalesce(${alias}.published_at, ${alias}.at) < $cutoff`;
    // Detail and comment rows follow their post; rows that never had one age by their own `at`.
    const expiredChild = (table) => `
      EXISTS (SELECT 1 FROM stat_post p WHERE p.user_id = ${table}.user_id AND p.platform = ${table}.platform
        AND p.external_id = ${table}.external_id AND ${expiredPost("p")})
      OR (at < $cutoff AND NOT EXISTS (SELECT 1 FROM stat_post p WHERE p.user_id = ${table}.user_id
        AND p.platform = ${table}.platform AND p.external_id = ${table}.external_id))
    `;
    const expirations = [
      [db.prepare("DELETE FROM stat_comment WHERE at < $cutoff RETURNING user_id"), commentRetentionMs],
      [db.prepare(`DELETE FROM stat_comment WHERE ${expiredChild("stat_comment")} RETURNING user_id`), postRetentionMs],
      [db.prepare(`DELETE FROM stat_detail WHERE ${expiredChild("stat_detail")} RETURNING user_id`), postRetentionMs],
      [db.prepare(`DELETE FROM stat_post WHERE ${expiredPost("stat_post")} RETURNING user_id`), postRetentionMs],
    ];
    const expireUsage = db.prepare("DELETE FROM stat_usage WHERE at <= ?");

    function cleanup() {
      transaction(db, () => {
        const now = clock();
        const touched = new Set();
        for (const [statement, retention] of expirations) {
          for (const row of statement.all({ $cutoff: now - retention })) touched.add(row.user_id);
        }
        for (const userId of touched) bumpVersion.run(userId);
        expireUsage.run(now - dayMs);
      });
    }

    function scheduledCleanup() {
      try {
        cleanup();
      } catch {
        console.error("Hifabu 过期作品数据清理失败，请检查数据目录。");
        onCleanupError();
      }
      timer = setTimeout(scheduledCleanup, dayMs).unref();
    }
    if (!maintenance) scheduledCleanup();

    return {
      cleanup,

      /** Counts one request. Returns the seconds to wait when this device is over its hourly limit. */
      admit({ userId, deviceId }, kind) {
        return transaction(db, () => {
          const now = clock();
          const rows = usageSince.all(deviceId, kind, now - hourMs);
          const excess = rows.length - limits[kind].requestsPerHour + 1;
          if (excess > 0) return waitFor(rows, () => 1, excess, hourMs, now);
          addUsage.run(userId, deviceId, kind, now, 0);
          return null;
        });
      },

      /**
       * Applies one checked batch atomically. `executors` are this user's active publishers, which
       * decides `collectFor` (§2.3). Returns `{ retryAfter }` and writes nothing past the daily limit.
       */
      push(machine, batch, executors) {
        const { userId, deviceId } = machine;
        return transaction(db, () => {
          const now = clock();
          const size = Object.values(batch).reduce((sum, entries) => sum + entries.length, 0);
          const rows = usageSince.all(deviceId, "records", now - dayMs);
          const excess = rows.reduce((sum, row) => sum + row.records, size) - limits.push.recordsPerDay;
          if (excess > 0) return { retryAfter: waitFor(rows, (row) => row.records, excess, dayMs, now) };
          if (size) addUsage.run(userId, deviceId, "records", now, size);

          // `accounts` is the publisher's full list of signed-in platform accounts when present.
          if (batch.accounts) {
            dropLogins.run(userId, deviceId);
            for (const account of batch.accounts) addLogin.run(userId, deviceId, account.accountKey, account.state, now);
          } else {
            touchLogins.run(now, userId, deviceId);
          }

          const registered = new Map(executors.map((device) => [device.id, device]));
          const assigned = (key) => {
            const candidates = accountLogins.all(userId, key).filter((login) => {
              const device = registered.get(login.device_id);
              return device && Math.max(device.lastSeenAt ?? 0, login.seen_at) >= now - onlineWindowMs;
            });
            // An expired sign-in yields to a working one; among equals the earliest registered publisher wins.
            const rank = (login) => [Number(login.state === "auth_expired"), registered.get(login.device_id).createdAt];
            candidates.sort((a, b) => rank(a)[0] - rank(b)[0] || rank(a)[1] - rank(b)[1] || a.device_id.localeCompare(b.device_id));
            return candidates[0]?.device_id;
          };
          const collectFor = deviceLogins.all(userId, deviceId).map((row) => row.account_key)
            .filter((key) => assigned(key) === deviceId);

          let changed = false;
          const results = {};
          if (batch.accounts) {
            results.accounts = batch.accounts.map((next) => {
              const old = findAccount.get(userId, next.accountKey);
              // Another publisher's view must not replace the status reported by the one collecting.
              if (old && !collectFor.includes(next.accountKey)) return "stale";
              const collected = Math.max(next.lastCollectedAt ?? 0, old?.last_collected_at ?? 0) || null;
              const row = [
                next.platform, next.groupName ?? old?.group_name ?? null, collected, next.state,
                next.state === "paused" ? next.pausedUntil ?? old?.paused_until ?? null : null,
              ];
              const same = old && [old.platform, old.group_name, old.last_collected_at, old.state, old.paused_until]
                .every((value, index) => value === row[index]);
              if (!same) {
                saveAccount.run(userId, next.accountKey, ...row, deviceId, now);
                changed = true;
              }
              return "accepted";
            });
          }
          for (const [kind, write] of Object.entries(writers)) {
            if (!batch[kind]) continue;
            results[kind] = batch[kind].map((record) => {
              const outcome = write(machine, record);
              changed ||= outcome.changed;
              return outcome.result;
            });
          }
          if (changed) bumpVersion.run(userId);
          return { version: versionOf(userId), results, collectFor };
        });
      },

      query(userId, { workKeys, group, days, include, after, ifVersion }) {
        const version = versionOf(userId);
        if (!after && ifVersion === version) return { notModified: true };
        const now = clock();
        const rows = findPosts.all({
          $userId: userId, $since: now - days * dayMs, $workKeys: encode(workKeys), $group: group ?? null,
          $afterPlatform: after?.[0] ?? "", $afterId: after?.[1] ?? "",
        });
        const page = rows.slice(0, queryPageSize);
        const posts = page.map((row) => {
          const key = [userId, row.platform, row.external_id];
          const post = {
            platform: row.platform, accountKey: row.account_key, externalId: row.external_id, url: row.url,
            title: row.title, publishedAt: row.published_at, durationS: row.duration_s,
            metrics: parse(row.metrics_json), checkpoints: parse(row.checkpoints_json), multiple: row.multiple,
            delivery: row.delivery_scope ?? row.work_key ?? row.cut ?? row.language
              ? { scope: row.delivery_scope, workKey: row.work_key, cut: row.cut, language: row.language } : null,
            gone: row.gone === 1, at: row.at,
          };
          if (include.includes("detail")) {
            const detail = findDetail.get(...key);
            post.detail = detail ?
              { at: detail.at, retention: parse(detail.retention_json), sources: parse(detail.sources_json) } : null;
          }
          if (include.includes("comments")) {
            const comment = findComment.get(...key, now - commentRetentionMs);
            post.comments = comment ? { at: comment.at, comments: parse(comment.comments_json) } : null;
          }
          return post;
        });
        const last = page.at(-1);
        return {
          version, posts, accounts: listAccounts.all({ $userId: userId, $group: group ?? null }),
          cursor: rows.length > queryPageSize ? [last.platform, last.external_id] : null,
        };
      },

      deleteUser(userId) {
        transaction(db, () => {
          for (const table of userTables) db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(userId);
        });
      },

      close() {
        clearTimeout(timer);
        db.close();
      },
    };
  } catch (error) {
    clearTimeout(timer);
    db.close();
    throw error;
  }
}
