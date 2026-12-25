import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { reservePrivateFile, transaction } from "./control-store.mjs";
import { SamplesError } from "./samples-api.mjs";

const schema = readFileSync(new URL("./samples.sql", import.meta.url), "utf8");
const dayMs = 86_400_000;
const retentionMs = 30 * dayMs;
export const sampleQuotas = Object.freeze({
  dailyCount: 20,
  accountBytes: 40 * 1024 ** 2,
  totalBytes: 1024 ** 3,
});
const columns = "user_id, id, platform, captured_at, uploaded_at, expires_at, responses_json";
const insertSql = `INSERT INTO sample (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?)`;

function migrateLegacySamples(db, legacyPath) {
  const legacy = new DatabaseSync(legacyPath);
  try {
    const oldTable = legacy.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sample'");
    if (!oldTable.get()) return;
    legacy.exec("PRAGMA secure_delete = ON;");
    transaction(legacy, () => {
      if (!oldTable.get()) return;
      // Commit and sync the destination first. If the source commit fails or the
      // process stops here, the next run verifies the already-copied rows again.
      transaction(db, () => {
        const copy = db.prepare(`${insertSql} ON CONFLICT(user_id, id) DO NOTHING`);
        const find = db.prepare(`SELECT ${columns} FROM sample WHERE user_id = ? AND id = ?`);
        const { count } = legacy.prepare("SELECT count(*) AS count FROM sample").get();
        let verified = 0;
        for (const row of legacy.prepare(`SELECT ${columns} FROM sample`).iterate()) {
          copy.run(...Object.values(row));
          const dest = find.get(row.user_id, row.id);
          if (!dest || Object.keys(row).some((key) => row[key] !== dest[key])) {
            throw new Error("迁移后的样本内容与旧库不一致。");
          }
          verified++;
        }
        if (verified !== count) throw new Error("迁移后的样本行数与旧库不一致。");
      });
      legacy.exec("DROP TABLE sample;");
    });
  } finally {
    legacy.close();
  }
}

export function openSamplesStore(filename, { legacyPath, clock, onCleanupError, quotas = sampleQuotas }) {
  reservePrivateFile(filename, "样本库");
  const db = new DatabaseSync(filename);
  try {
    db.exec("PRAGMA secure_delete = ON; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 1000;");
    transaction(db, () => db.exec(schema));
    if (legacyPath) migrateLegacySamples(db, legacyPath);

    const metadata = "id, platform, captured_at AS capturedAt, uploaded_at AS uploadedAt, expires_at AS expiresAt";
    const find = db.prepare(`SELECT ${metadata}, responses_json AS responsesJson FROM sample WHERE user_id = ? AND id = ?`);
    const list = db.prepare(`SELECT ${metadata} FROM sample WHERE user_id = ? AND expires_at > ? ORDER BY uploaded_at DESC, id`);
    const insert = db.prepare(insertSql);
    const daily = db.prepare("SELECT count(*) AS count FROM sample WHERE user_id = ? AND uploaded_at >= ? AND uploaded_at < ?");
    const accountUsage = db.prepare("SELECT coalesce(sum(payload_bytes), 0) AS bytes FROM sample WHERE user_id = ?");
    const totalUsage = db.prepare("SELECT coalesce(sum(payload_bytes), 0) AS bytes FROM sample");
    const deleteUser = db.prepare("DELETE FROM sample WHERE user_id = ?");
    const expire = db.prepare("DELETE FROM sample WHERE expires_at <= ?");
    const nextExpiry = db.prepare("SELECT min(expires_at) AS at FROM sample");
    let timer;

    function cleanup() {
      let delay = dayMs;
      try {
        const now = clock();
        expire.run(now);
        const { at } = nextExpiry.get();
        // Wake at least daily to discover new uploads, then at the next expiration.
        if (at !== null) delay = Math.min(delay, Math.max(1, at - clock()));
      } catch {
        onCleanupError();
      }
      timer = setTimeout(cleanup, delay).unref();
    }
    cleanup();

    return {
      save(userId, { id, platform, capturedAt, responsesJson }) {
        return transaction(db, () => {
          const previous = find.get(userId, id);
          if (previous) {
            if (previous.platform !== platform || previous.capturedAt !== capturedAt || previous.responsesJson !== responsesJson) return null;
            return { id, expiresAt: previous.expiresAt };
          }
          const now = clock();
          const dayStart = Math.floor(now / dayMs) * dayMs;
          if (daily.get(userId, dayStart, dayStart + dayMs).count >= quotas.dailyCount) {
            throw new SamplesError("samples_daily_quota");
          }
          const bytes = Buffer.byteLength(responsesJson);
          if (accountUsage.get(userId).bytes + bytes > quotas.accountBytes) throw new SamplesError("samples_account_quota");
          if (totalUsage.get().bytes + bytes > quotas.totalBytes) throw new SamplesError("samples_total_quota");
          const expiresAt = now + retentionMs;
          insert.run(userId, id, platform, capturedAt, now, expiresAt, responsesJson);
          return { id, expiresAt };
        });
      },
      list(userId) {
        return list.all(userId, clock());
      },
      get(userId, id) {
        const row = find.get(userId, id);
        if (!row || row.expiresAt <= clock()) return null;
        const { responsesJson, ...sample } = row;
        return { ...sample, responses: JSON.parse(responsesJson) };
      },
      deleteUser(userId) {
        deleteUser.run(userId);
      },
      close() {
        clearTimeout(timer);
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
