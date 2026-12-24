import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { relayAccountId } from "./relay-control.mjs";

export function openAccountDeletions(dataDir) {
  const filename = join(dataDir, "account-deletions.json");

  function read() {
    let raw;
    try {
      raw = readFileSync(filename, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return new Map();
      throw error;
    }
    const { version, deletions } = JSON.parse(raw);
    if (version !== 1 || !Array.isArray(deletions)) throw new Error("账号删除记录格式无效。");
    const records = new Map();
    for (const { accountId, deletedAt, relayCleaned } of deletions) {
      if (typeof accountId !== "string" || !relayAccountId.test(accountId) || records.has(accountId) ||
          !Number.isSafeInteger(deletedAt) || deletedAt < 0 || deletedAt > 8.64e15 || typeof relayCleaned !== "boolean") {
        throw new Error("账号删除记录格式无效。");
      }
      records.set(accountId, { accountId, deletedAt, relayCleaned });
    }
    return records;
  }

  function save(records) {
    const temporary = `${filename}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ version: 1, deletions: [...records.values()] }) + "\n",
        { flag: "wx", flush: true, mode: 0o600 });
      renameSync(temporary, filename);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  return {
    has(accountId) {
      return read().has(accountId);
    },
    record(accountId, deletedAt, relayCleaned) {
      const records = read();
      const existing = records.get(accountId);
      if (existing && (existing.relayCleaned || !relayCleaned)) return;
      records.set(accountId, { accountId, deletedAt: existing?.deletedAt ?? deletedAt, relayCleaned });
      save(records);
    },
    all() {
      return [...read().values()];
    },
    pending() {
      return [...read().values()].filter(({ relayCleaned }) => !relayCleaned)
        .sort((a, b) => a.deletedAt - b.deletedAt);
    },
    markCleaned(accountId) {
      const records = read();
      const entry = records.get(accountId);
      if (!entry) return false;
      if (!entry.relayCleaned) {
        entry.relayCleaned = true;
        save(records);
      }
      return true;
    },
  };
}
