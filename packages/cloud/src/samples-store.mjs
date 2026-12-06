import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { transaction } from "./control-store.mjs";

const schema = readFileSync(new URL("./samples.sql", import.meta.url), "utf8");
const dayMs = 86_400_000;
const retentionMs = 30 * dayMs;

// Open after openControlStore has validated the file and initialized the user table.
export function openSamplesStore(filename, { clock, onCleanupError }) {
  const db = new DatabaseSync(filename);
  try {
    db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    transaction(db, () => db.exec(schema));

    const metadata = "id, platform, captured_at AS capturedAt, uploaded_at AS uploadedAt, expires_at AS expiresAt";
    const find = db.prepare(`SELECT ${metadata}, responses_json AS responsesJson FROM sample WHERE user_id = ? AND id = ?`);
    const list = db.prepare(`SELECT ${metadata} FROM sample WHERE user_id = ? AND expires_at > ? ORDER BY uploaded_at DESC, id`);
    const insert = db.prepare(`
      INSERT INTO sample (user_id, id, platform, captured_at, uploaded_at, expires_at, responses_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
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
