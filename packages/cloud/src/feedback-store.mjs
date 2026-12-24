import { createHash, randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { activityMessage } from "./activity-log.mjs";
import { reservePrivateFile, transaction } from "./control-store.mjs";

const schema = readFileSync(new URL("./feedback.sql", import.meta.url), "utf8");
const applicationId = 0x48494642;
const schemaVersion = 2;
const dayMs = 86_400_000;
const burstWindowMs = 10 * 60_000;
const afterCompletionMs = 90 * dayMs;
const identifier = /^[A-Za-z0-9_-]{1,128}$/;
const policyIdentifier = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;
const imageFilename = /^[0-9a-f-]{36}\.img$/;
const mediaTypes = new Set(["image/png", "image/jpeg", "image/webp"]);
const nextStatuses = {
  received: ["needs_info", "scheduled", "declined"],
  needs_info: ["received", "scheduled", "declined"],
  scheduled: ["in_progress", "declined"],
  in_progress: ["released", "declined"],
  released: [],
  declined: [],
};

export const feedbackQuotas = Object.freeze({
  burstCount: 3,
  accountDailyCount: 10,
  openCount: 20,
  totalDailyCount: 200,
  textChars: 4000,
  imageCount: 3,
  imageBytes: 4 * 1024 ** 2,
  accountImageBytes: 100 * 1024 ** 2,
  totalImageBytes: 2 * 1024 ** 3,
});

export class FeedbackError extends Error {
  constructor(code, details = {}) {
    super(activityMessage(code));
    this.code = code;
    this.details = details;
  }
}

function privateDirectory(path, create) {
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return false;
  if (!info.isDirectory()) throw new Error("反馈截图目录必须是普通目录。");
  if (create && process.platform !== "win32") chmodSync(path, 0o700);
  return true;
}

function unlinkIfPresent(path) {
  try {
    unlinkSync(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function oneYearAfter(now) {
  const date = new Date(now);
  const month = date.getUTCMonth();
  date.setUTCFullYear(date.getUTCFullYear() + 1);
  // February 29 reaches its anniversary on the last day of February.
  if (date.getUTCMonth() !== month) date.setUTCDate(0);
  return date.getTime();
}

const checksum = (bytes) => createHash("sha256").update(bytes).digest("hex");
const utcDayStart = (now) => Math.floor(now / dayMs) * dayMs;
const stableJson = (value) => JSON.stringify(value, (key, item) =>
  item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map((name) => [name, item[name]]))
    : item);

export function openFeedbackStore(dataDir, {
  clock = Date.now,
  quotas,
  isDeleting = () => false,
  onError = () => {},
} = {}) {
  const limits = { ...feedbackQuotas, ...quotas };
  for (const value of Object.values(limits)) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error("反馈限额必须为非负整数。");
  }
  const filename = join(dataDir, "feedback.db");
  const files = join(dataDir, "feedback-files");
  reservePrivateFile(filename, "反馈库");
  if (process.platform !== "win32") chmodSync(filename, 0o600);
  privateDirectory(files, true);

  const db = new DatabaseSync(filename);
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON; PRAGMA synchronous = FULL;");
    transaction(db, () => {
      const { application_id: id } = db.prepare("PRAGMA application_id").get();
      const { user_version: version } = db.prepare("PRAGMA user_version").get();
      const hasObjects = db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get();
      const supported = id === applicationId && (version === 1 || version === schemaVersion);
      if (!supported && (id !== 0 || version !== 0 || hasObjects)) {
        throw new Error("文件不是受支持的 Hifabu 反馈库。");
      }
      db.exec(schema);
      if (version === 1) {
        const day = utcDayStart(clock());
        db.prepare(`
          INSERT INTO feedback_daily_usage (utc_day_start, submissions)
          SELECT ?, count(*) FROM feedback_usage
          WHERE submitted_at >= ? AND submitted_at < ?
          HAVING count(*) > 0
        `).run(day, day, day + dayMs);
      }
      db.exec(`PRAGMA application_id = ${applicationId}; PRAGMA user_version = ${schemaVersion};`);
    });

    const find = db.prepare("SELECT * FROM feedback WHERE user_id = ? AND id = ?");
    const findAny = db.prepare("SELECT * FROM feedback WHERE id = ?");
    const listOrder = "ORDER BY (status = 'needs_info') DESC, submitted_at DESC, id DESC LIMIT ? OFFSET ?";
    const listOwn = db.prepare(`SELECT * FROM feedback WHERE user_id = ? AND withdrawn_at IS NULL ${listOrder}`);
    const listAll = db.prepare(`SELECT * FROM feedback WHERE withdrawn_at IS NULL ${listOrder}`);
    const byRequest = db.prepare("SELECT * FROM feedback WHERE user_id = ? AND client_id = ?");
    const accountRecent = db.prepare("SELECT count(*) AS n, min(submitted_at) AS first FROM feedback_usage WHERE user_id = ? AND submitted_at > ?");
    const accountDaily = db.prepare("SELECT count(*) AS n FROM feedback_usage WHERE user_id = ? AND submitted_at >= ? AND submitted_at < ?");
    const totalDaily = db.prepare("SELECT submissions FROM feedback_daily_usage WHERE utc_day_start = ?");
    const countSubmission = db.prepare(`
      INSERT INTO feedback_daily_usage (utc_day_start, submissions) VALUES (?, 1)
      ON CONFLICT (utc_day_start) DO UPDATE SET submissions = submissions + 1
    `);
    const accountOpen = db.prepare(`
      SELECT count(*) AS n FROM feedback WHERE user_id = ? AND withdrawn_at IS NULL
        AND status NOT IN ('released', 'declined') AND expires_at > ?
    `);
    const insert = db.prepare(`
      INSERT INTO feedback (id, user_id, client_id, request_hash, body, environment_json, policy_version, expected_images, submitted_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const usage = db.prepare("INSERT INTO feedback_usage (feedback_id, user_id, submitted_at) VALUES (?, ?, ?)");
    const event = db.prepare(`
      INSERT INTO feedback_event (feedback_id, at, kind, actor, from_status, to_status, revision, evidence_json, undoes_event_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const progress = db.prepare(`
      UPDATE feedback SET status = ?, revision = ?, evidence_json = ?, expires_at = ?
      WHERE id = ? AND status = ? AND revision = ?
    `);
    const previousProgress = db.prepare(`
      SELECT e.id, e.from_status, e.to_status FROM feedback_event e
      WHERE e.feedback_id = ? AND e.kind = 'progress'
        AND NOT EXISTS (SELECT 1 FROM feedback_event undo WHERE undo.undoes_event_id = e.id)
      ORDER BY e.id DESC LIMIT 1
    `);
    const history = db.prepare(`
      SELECT id, at, kind, actor, from_status AS fromStatus, to_status AS toStatus, revision,
        evidence_json, undoes_event_id AS undoesEventId
      FROM feedback_event WHERE feedback_id = ? ORDER BY id
    `);
    const messages = db.prepare(`
      SELECT round, sender, body, created_at AS createdAt
      FROM feedback_message WHERE feedback_id = ? ORDER BY round, created_at, sender
    `);
    const hasReply = db.prepare("SELECT 1 FROM feedback_message WHERE feedback_id = ? AND sender = 'submitter' LIMIT 1");
    const latestQuestion = db.prepare(`
      SELECT round FROM feedback_message WHERE feedback_id = ? AND sender = 'owner' ORDER BY round DESC LIMIT 1
    `);
    const addMessage = db.prepare(`
      INSERT INTO feedback_message (feedback_id, round, sender, client_id, body, policy_version, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const priorReply = db.prepare(`
      SELECT round, body, policy_version FROM feedback_message
      WHERE feedback_id = ? AND sender = 'submitter' AND client_id = ?
    `);
    const replyRevision = db.prepare(`
      SELECT revision FROM feedback_event
      WHERE feedback_id = ? AND kind = 'replied' AND json_extract(evidence_json, '$.round') = ?
    `);
    const image = db.prepare("SELECT * FROM feedback_image WHERE feedback_id = ? AND client_id = ?");
    const accountBytes = db.prepare(`
      SELECT coalesce(sum(i.bytes), 0) AS n FROM feedback_image i
        JOIN feedback f ON f.id = i.feedback_id WHERE f.user_id = ?
    `);
    const totalBytes = db.prepare("SELECT coalesce(sum(bytes), 0) AS n FROM feedback_image");
    const images = db.prepare("SELECT filename FROM feedback_image WHERE feedback_id = ?");
    const ownerOfFile = db.prepare(`
      SELECT 1 FROM feedback_image i JOIN feedback f ON f.id = i.feedback_id WHERE i.filename = ? AND f.user_id = ?
    `);
    const insertImage = db.prepare(`
      INSERT INTO feedback_image (feedback_id, client_id, filename, media_type, hash, bytes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const expired = db.prepare("SELECT * FROM feedback WHERE erased_at IS NULL AND expires_at <= ?");
    const userFeedback = db.prepare("SELECT * FROM feedback WHERE user_id = ?");
    const scrub = db.prepare(`
      UPDATE feedback SET body = NULL, environment_json = NULL, request_hash = NULL, policy_version = NULL, expected_images = NULL,
        erased_at = coalesce(erased_at, ?), withdrawn_at = coalesce(withdrawn_at, ?), revision = revision + 1 WHERE id = ?
    `);
    const scrubMessages = db.prepare("DELETE FROM feedback_message WHERE feedback_id = ?");
    const enqueue = db.prepare("INSERT OR IGNORE INTO feedback_cleanup (feedback_id, queued_at) VALUES (?, ?)");
    const pending = db.prepare("SELECT feedback_id FROM feedback_cleanup ORDER BY queued_at");
    const pendingUser = db.prepare(`
      SELECT f.user_id FROM feedback_cleanup c JOIN feedback f ON f.id = c.feedback_id WHERE c.feedback_id = ?
    `);
    const removeImages = db.prepare("DELETE FROM feedback_image WHERE feedback_id = ?");
    const dequeue = db.prepare("DELETE FROM feedback_cleanup WHERE feedback_id = ?");
    const eraseAccount = db.prepare("DELETE FROM feedback WHERE user_id = ?");
    const pruneUsage = db.prepare("DELETE FROM feedback_usage WHERE submitted_at < ?");
    const pruneDaily = db.prepare("DELETE FROM feedback_daily_usage WHERE utc_day_start < ?");

    function reject(code, details) {
      onError(code);
      throw new FeedbackError(code, details);
    }

    function directoryFor(userId, create = false) {
      if (!identifier.test(userId)) reject("feedback_invalid");
      const path = join(files, userId);
      if (!privateDirectory(files, false)) return null;
      return privateDirectory(path, create) ? path : null;
    }

    function visible(row, now) {
      return row && row.erased_at === null && row.expires_at > now;
    }

    function hide(row, now, kind) {
      if (row.erased_at !== null && (kind !== "withdrawn" || row.withdrawn_at !== null)) return;
      scrub.run(now, kind === "withdrawn" ? now : null, row.id);
      scrubMessages.run(row.id);
      enqueue.run(row.id, now);
      event.run(row.id, now, kind, kind === "erased" || kind === "withdrawn" ? "submitter" : "system",
        row.status, row.status, row.revision + 1, null, null);
    }

    function removeFiles(userId, id) {
      const directory = directoryFor(userId);
      if (directory) {
        for (const { filename } of images.all(id)) {
          if (!imageFilename.test(filename)) throw new Error("反馈截图文件名无效。");
          unlinkIfPresent(join(directory, filename));
        }
      }
      removeImages.run(id);
      dequeue.run(id);
    }

    function purge(id) {
      transaction(db, () => {
        const row = pendingUser.get(id);
        if (row) removeFiles(row.user_id, id);
      });
    }

    // Image writes hold the SQLite writer lock until metadata commits, so an
    // untracked file can only be a remnant of an interrupted or failed write.
    function sweepOrphans(userId) {
      const directory = directoryFor(userId);
      if (!directory) return;
      for (const name of readdirSync(directory)) {
        if (imageFilename.test(name) && !ownerOfFile.get(name, userId)) unlinkIfPresent(join(directory, name));
      }
    }

    function checkWritable(userId) {
      if (isDeleting(userId)) reject("account_delete_in_progress");
    }

    function liveRow(userId, id) {
      const row = userId === null ? findAny.get(id) : find.get(userId, id);
      return row && row.withdrawn_at === null && !isDeleting(row.user_id) ? row : null;
    }

    function summary(row) {
      return { id: row.id, status: row.status, revision: row.revision, submittedAt: row.submitted_at, expiresAt: row.expires_at };
    }

    function details(row, admin) {
      const showMaterials = visible(row, clock());
      const thread = showMaterials ? messages.all(row.id) : [];
      const activeRound = row.status === "needs_info" ? latestQuestion.get(row.id)?.round ?? null : null;
      const evidence = JSON.parse(row.evidence_json);
      return {
        ...summary(row),
        body: showMaterials ? row.body : null,
        environment: showMaterials ? JSON.parse(row.environment_json) : null,
        policyVersion: showMaterials ? row.policy_version : null,
        expectedImages: showMaterials ? row.expected_images : null,
        messages: thread,
        activeRound: showMaterials ? activeRound : null,
        ...(admin ? {
          userId: row.user_id,
          evidence,
          supplemented: row.status === "received" && thread.some(({ sender }) => sender === "submitter"),
          events: history.all(row.id).map(({ evidence_json, ...entry }) => ({ ...entry, evidence: JSON.parse(evidence_json) })),
        } : {
          declineReason: row.status === "declined" ? evidence?.reason ?? null : null,
          releasedComponents: row.status === "released" ? evidence?.components ?? null : null,
        }),
      };
    }

    function transition(row, { revision, status, evidence = null, undo = false, actor = "owner", kind = "progress" }, now) {
      const previous = undo ? previousProgress.get(row.id) : null;
      const target = status ?? previous?.from_status;
      const allowed = undo
        ? previous?.from_status === target && previous?.to_status === row.status
        : nextStatuses[row.status].includes(target);
      if (row.revision !== revision || !allowed) reject("feedback_progress_conflict");

      const done = target === "released" || target === "declined";
      const expiresAt = done ? Math.min(row.expires_at, now + afterCompletionMs) : row.expires_at;
      const nextRevision = revision + 1;
      const evidenceJson = stableJson(evidence);
      const { changes } = progress.run(target, nextRevision, undo ? null : evidenceJson, expiresAt, row.id, row.status, revision);
      if (!changes) reject("feedback_progress_conflict");
      event.run(row.id, now, undo ? "progress_undone" : kind, actor, row.status, target, nextRevision, evidenceJson, previous?.id ?? null);
      return { id: row.id, status: target, revision: nextRevision, expiresAt };
    }

    function requireRow(userId, id) {
      const row = liveRow(userId, id);
      if (!row) reject("feedback_not_found");
      return row;
    }

    return {
      submit(userId, { clientId, body, environment = null, policyVersion, expectedImages = 0 }) {
        if (typeof userId !== "string" || !identifier.test(userId) || typeof clientId !== "string" || !identifier.test(clientId) ||
            typeof body !== "string" || [...body].length > limits.textChars ||
            typeof policyVersion !== "string" || !policyIdentifier.test(policyVersion) ||
            !Number.isInteger(expectedImages) || expectedImages < 0 || expectedImages > limits.imageCount ||
            (!body.trim() && !expectedImages)) reject("feedback_invalid");
        const environmentJson = stableJson(environment);
        const requestHash = checksum(stableJson([body, environment, policyVersion, expectedImages]));
        return transaction(db, () => {
          checkWritable(userId);
          const now = clock();
          const old = byRequest.get(userId, clientId);
          if (old) {
            if (!visible(old, now)) reject("feedback_gone");
            if (old.request_hash !== requestHash) reject("feedback_conflict");
            return { id: old.id };
          }
          const dayStart = utcDayStart(now);
          const dayEnd = dayStart + dayMs;
          const recent = accountRecent.get(userId, now - burstWindowMs);
          if (recent.n >= limits.burstCount) {
            reject("feedback_rate_limited", { retryAt: recent.first === null ? null : recent.first + burstWindowMs });
          }
          if (accountDaily.get(userId, dayStart, dayEnd).n >= limits.accountDailyCount ||
              (totalDaily.get(dayStart)?.submissions ?? 0) >= limits.totalDailyCount) {
            reject("feedback_rate_limited", { retryAt: dayEnd });
          }
          if (accountOpen.get(userId, now).n >= limits.openCount) reject("feedback_full");
          const id = randomUUID();
          insert.run(id, userId, clientId, requestHash, body, environmentJson, policyVersion, expectedImages, now, oneYearAfter(now));
          usage.run(id, userId, now);
          countSubmission.run(dayStart);
          event.run(id, now, "submitted", "submitter", null, "received", 1, null, null);
          return { id };
        });
      },

      get(userId, id) {
        if (isDeleting(userId)) return null;
        const row = find.get(userId, id);
        if (!row || row.withdrawn_at !== null) return null;
        const showMaterials = visible(row, clock());
        return {
          id, status: row.status, revision: row.revision, submittedAt: row.submitted_at, expiresAt: row.expires_at,
          evidence: JSON.parse(row.evidence_json),
          body: showMaterials ? row.body : null,
          environment: showMaterials ? JSON.parse(row.environment_json) : null,
          policyVersion: showMaterials ? row.policy_version : null,
          expectedImages: showMaterials ? row.expected_images : null,
        };
      },

      list(userId, { limit, offset }) {
        if (userId !== null && isDeleting(userId)) return { feedback: [], nextOffset: null };
        const candidates = userId === null ? listAll.all(limit + 1, offset) : listOwn.all(userId, limit + 1, offset);
        const feedback = candidates.slice(0, limit).filter((row) => !isDeleting(row.user_id)).map((row) => ({
          ...summary(row),
          ...(userId === null && {
            supplemented: row.status === "received" && visible(row, clock()) &&
              Boolean(hasReply.get(row.id)),
          }),
        }));
        return { feedback, nextOffset: candidates.length > limit ? offset + limit : null };
      },

      show(userId, id) {
        const row = liveRow(userId, id);
        return row ? details(row, userId === null) : null;
      },

      ask(id, { revision, body }, actor) {
        if (!body.trim() || [...body].length > limits.textChars) reject("feedback_invalid");
        return transaction(db, () => {
          const row = requireRow(null, id);
          const now = clock();
          if (!visible(row, now) || row.status !== "received") reject("feedback_progress_conflict");
          const result = transition(row, { revision, status: "needs_info", actor }, now);
          const round = result.revision;
          addMessage.run(id, round, "owner", String(round), body, null, now);
          return { ...result, round };
        });
      },

      reply(userId, id, { revision, round, clientId, body, policyVersion }) {
        if (!identifier.test(clientId) || !policyIdentifier.test(policyVersion) ||
            !body.trim() || [...body].length > limits.textChars) reject("feedback_invalid");
        return transaction(db, () => {
          checkWritable(userId);
          const row = requireRow(userId, id);
          const now = clock();
          if (!visible(row, now)) reject("feedback_progress_conflict");
          const prior = priorReply.get(id, clientId);
          if (prior) {
            if (prior.round !== round || prior.body !== body || prior.policy_version !== policyVersion) reject("feedback_conflict");
            return { id, status: "received", revision: replyRevision.get(id, round).revision };
          }
          if (row.status !== "needs_info" || latestQuestion.get(id)?.round !== round) reject("feedback_progress_conflict");
          const result = transition(row, { revision, status: "received", evidence: { round }, actor: "submitter", kind: "replied" }, now);
          addMessage.run(id, round, "submitter", clientId, body, policyVersion, now);
          return { id, status: result.status, revision: result.revision };
        });
      },

      changeProgress(id, args, actor) {
        return transaction(db, () => {
          const row = requireRow(null, id);
          return transition(row, { ...args, actor }, clock());
        });
      },

      updateProgress(userId, id, args) {
        return transaction(db, () => {
          checkWritable(userId);
          const row = find.get(userId, id);
          if (!row || row.withdrawn_at !== null) reject("feedback_gone");
          return transition(row, args, clock());
        });
      },
      // The caller supplies a bounded, validated and sanitized image buffer.
      saveImage(userId, id, { clientId, mediaType, bytes }) {
        if (typeof clientId !== "string" || !identifier.test(clientId) || !mediaTypes.has(mediaType) ||
            !Buffer.isBuffer(bytes) || !bytes.length || bytes.length > limits.imageBytes) reject("feedback_image_rejected");
        const hash = checksum(bytes);
        try {
          return transaction(db, () => {
            checkWritable(userId);
            const now = clock();
            if (!visible(find.get(userId, id), now)) reject("feedback_gone");
            const old = image.get(id, clientId);
            if (old) {
              if (old.hash !== hash || old.media_type !== mediaType) reject("feedback_conflict");
              return { clientId };
            }
            sweepOrphans(userId);
            if (images.all(id).length >= limits.imageCount ||
                accountBytes.get(userId).n + bytes.length > limits.accountImageBytes ||
                totalBytes.get().n + bytes.length > limits.totalImageBytes) reject("feedback_full");
            const filename = randomUUID() + ".img";
            const directory = directoryFor(userId, true);
            insertImage.run(id, clientId, filename, mediaType, hash, bytes.length, now);
            writeFileSync(join(directory, filename), bytes, { flag: "wx", mode: 0o600, flush: true });
            return { clientId };
          });
        } catch (error) {
          if (error instanceof FeedbackError) throw error;
          reject("feedback_image_failed");
        }
      },

      readImage(userId, id, clientId) {
        // Serialize with writes and cleanup so the visibility check and read
        // share a single point in time, including across SQLite connections.
        return transaction(db, () => {
          if (isDeleting(userId) || !visible(find.get(userId, id), clock())) return null;
          const row = image.get(id, clientId);
          if (!row) return null;
          const directory = directoryFor(userId);
          if (!directory || !imageFilename.test(row.filename)) reject("feedback_unavailable");
          const path = join(directory, row.filename);
          if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) reject("feedback_unavailable");
          return { mediaType: row.media_type, bytes: readFileSync(path) };
        });
      },

      erase(userId, id, { withdraw = false, revision } = {}) {
        const found = transaction(db, () => {
          checkWritable(userId);
          const row = find.get(userId, id);
          if (!row) return false;
          if (withdraw && ((row.status !== "received" && row.status !== "needs_info") ||
              (revision !== undefined && row.revision !== revision))) reject("feedback_progress_conflict");
          hide(row, clock(), withdraw ? "withdrawn" : "erased");
          return true;
        });
        if (found) purge(id);
        return found;
      },

      deleteUser(userId) {
        transaction(db, () => {
          const now = clock();
          for (const row of userFeedback.all(userId)) hide(row, now, "account_deleted");
        });
        transaction(db, () => {
          for (const { id } of userFeedback.all(userId)) removeFiles(userId, id);
          sweepOrphans(userId);
          const directory = directoryFor(userId);
          if (directory) rmdirSync(directory);
          eraseAccount.run(userId);
        });
      },

      cleanup() {
        transaction(db, () => {
          const now = clock();
          for (const row of expired.all(now)) hide(row, now, "expired");
          const dayStart = utcDayStart(now);
          pruneUsage.run(Math.min(now - burstWindowMs, dayStart));
          pruneDaily.run(dayStart);
        });
        const failures = [];
        for (const { feedback_id } of pending.all()) {
          try {
            purge(feedback_id);
          } catch (error) {
            failures.push(error);
          }
        }
        for (const userId of readdirSync(files)) {
          if (!identifier.test(userId)) continue;
          try {
            transaction(db, () => sweepOrphans(userId));
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length) throw new AggregateError(failures, "反馈材料清理失败。");
      },

      close() {
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
