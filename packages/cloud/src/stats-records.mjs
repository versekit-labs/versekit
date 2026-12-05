// Server-side field whitelist for stats.push (docs/design/ACCOUNT-DATA-2026-12-05.md §5.2, §5.3).
// An unknown field rejects the request and names the record, so the publisher can set that one aside.

export const metricKeys = Object.freeze([
  "play", "like", "comment", "fav", "share", "fans_delta", "impressions", "ctr", "avg_view_seconds",
  "finish_rate", "exit_2s_rate", "finish_5s_rate",
]);
export const checkpointKeys = Object.freeze(["h24", "d3", "d7", "d30"]);
export const retentionKeys = Object.freeze(["s1", "s2", "s3", "s5", "s10", "s30", "s60"]);

const maxAccounts = 500;
const maxSources = 50;
const maxComments = 20;

class FieldError extends Error {
  constructor(field) {
    super(field);
    this.field = field;
  }
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const length = (value) => [...value].length;

const text = (max, min = 0) => (value, field) => {
  if (typeof value !== "string" || value.length > max * 2 || length(value) > max || length(value) < min) throw new FieldError(field);
  return value;
};
const matching = (pattern) => (value, field) => {
  if (typeof value !== "string" || !pattern.test(value)) throw new FieldError(field);
  return value;
};
const number = (value, field) => {
  if (!Number.isFinite(value)) throw new FieldError(field);
  return value;
};
const count = (value, field) => {
  if (!Number.isFinite(value) || value < 0) throw new FieldError(field);
  return value;
};
const time = (value, field) => {
  if (!Number.isSafeInteger(value) || value < 0) throw new FieldError(field);
  return value;
};
const flag = (value, field) => {
  if (typeof value !== "boolean") throw new FieldError(field);
  return value;
};
const oneOf = (...allowed) => (value, field) => {
  if (!allowed.includes(value)) throw new FieldError(field);
  return value;
};
const webUrl = (value, field) => matching(/^https?:\/\/\S+$/)(text(2048)(value, field), field);

// `null` and an omitted field both mean "no new value"; neither survives validation.
function shape(fields, required = []) {
  return (value, field) => {
    if (!isObject(value)) throw new FieldError(field);
    const path = (key) => field ? `${field}.${key}` : key;
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (!Object.hasOwn(fields, key)) throw new FieldError(path(key));
      if (entry !== null) out[key] = fields[key](entry, path(key));
    }
    const missing = required.find((key) => !Object.hasOwn(out, key));
    if (missing) throw new FieldError(path(missing));
    return out;
  };
}

const list = (item, max) => (value, field) => {
  if (!Array.isArray(value) || value.length > max) throw new FieldError(field);
  return value.map((entry, index) => item(entry, `${field}[${index}]`));
};
const only = (keys, check) => shape(Object.fromEntries(keys.map((key) => [key, check])));
// A metric that the platform did not report is omitted, so null is not a metric value.
const metrics = (value, field) => {
  if (!isObject(value)) throw new FieldError(field);
  for (const [key, entry] of Object.entries(value)) {
    if (!metricKeys.includes(key) || !Number.isFinite(entry)) throw new FieldError(`${field}.${key}`);
  }
  return value;
};

const platform = matching(/^[a-z][a-z0-9-]{0,31}$/);
const accountKey = matching(/^[0-9a-f]{64}$/);
const externalId = text(200, 1);
const label = text(200);

const records = {
  accounts: shape({
    platform, accountKey, groupName: label, lastCollectedAt: time,
    state: oneOf("ok", "auth_expired", "paused"), pausedUntil: time,
  }, ["platform", "accountKey", "state"]),
  posts: shape({
    platform, accountKey, externalId, url: webUrl, title: label, publishedAt: time, durationS: count,
    metrics, checkpoints: only(checkpointKeys, metrics), multiple: number,
    delivery: shape({ scope: label, workKey: text(300), cut: label, language: label }),
    gone: flag, at: time,
  }, ["platform", "accountKey", "externalId", "at"]),
  details: shape({
    platform, externalId, at: time, retention: only(retentionKeys, number),
    sources: list(shape({ source: text(100, 1), impressions: number, ctr: number, avg_view_seconds: number }, ["source"]), maxSources),
  }, ["platform", "externalId", "at"]),
  comments: shape({
    platform, externalId, at: time,
    comments: list(shape({ text: text(500), likes: count, at: time }, ["text"]), maxComments),
  }, ["platform", "externalId", "at", "comments"]),
};

export const recordKinds = Object.freeze(Object.keys(records));

/** Returns the cleaned batch, or calls `reject({ record?, field })`, which must throw. */
export function checkBatch(input, reject) {
  const batch = {};
  for (const kind of recordKinds) {
    const entries = input[kind];
    if (entries === undefined) continue;
    if (!Array.isArray(entries) || (kind === "accounts" && entries.length > maxAccounts)) reject({ field: kind });
    batch[kind] = entries.map((entry, index) => {
      try {
        return records[kind](entry, "");
      } catch (error) {
        if (!(error instanceof FieldError)) throw error;
        return reject({ record: { kind, index }, field: error.field || kind });
      }
    });
  }
  return batch;
}
