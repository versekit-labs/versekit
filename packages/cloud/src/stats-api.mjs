// HTTP side of stats.push / stats.query: machine credential, role, rate limit, bounded gzip body.

import { gunzipSync, gzipSync } from "node:zlib";
import { parseArgs } from "../../core/src/commands.mjs";
import { checkBatch } from "./stats-records.mjs";
import { limits } from "./stats-store.mjs";
import { cloudCommands } from "./transport.mjs";

export const maxCompressedBytes = 1024 * 1024;
export const maxBodyBytes = 8 * 1024 * 1024;
const defaultDays = 90;
const maxDays = 400;

export class StatsError extends Error {
  constructor(code, status, details = {}) {
    super(code);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

const invalid = (field) => new StatsError("stats_request_invalid", 400, field ? { field } : {});
const tooLarge = () => new StatsError("stats_too_large", 413);
const limited = (retryAfter) => new StatsError("stats_rate_limited", 429, { retryAfter });

async function readBytes(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxCompressedBytes) {
      req.resume();
      throw tooLarge();
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readStatsBody(req) {
  let bytes = await readBytes(req);
  const encoding = req.headers["content-encoding"]?.trim().toLowerCase() ?? "identity";
  if (encoding === "gzip") {
    try {
      bytes = gunzipSync(bytes, { maxOutputLength: maxBodyBytes });
    } catch (error) {
      throw error.code === "ERR_BUFFER_TOO_LARGE" ? tooLarge() : invalid();
    }
  } else if (encoding !== "identity") {
    throw invalid();
  }
  if (!bytes.length) return {};
  if (req.headers["content-type"]?.split(";")[0].trim() !== "application/json") throw invalid();
  let fields;
  try {
    fields = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw invalid();
  }
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw invalid();
  return fields;
}

function commandArgs(command, fields) {
  const unknown = Object.keys(fields).find((key) => !Object.hasOwn(command.args, key));
  if (unknown !== undefined) throw invalid(unknown.slice(0, 64));
  try {
    return parseArgs(command, fields);
  } catch {
    throw invalid();
  }
}

const encodeCursor = (value) => value && Buffer.from(JSON.stringify(value)).toString("base64url");

function decodeCursor(value) {
  if (value === undefined) return null;
  try {
    const key = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (Array.isArray(key) && key.length === 2 && key.every((part) => typeof part === "string")) return key;
  } catch {
    // reported below
  }
  throw invalid("cursor");
}

function queryArgs({ workKeys, group, days = defaultDays, include = [], cursor, ifVersion }) {
  if (workKeys && !workKeys.every((key) => typeof key === "string")) throw invalid("workKeys");
  if (!Number.isInteger(days) || days < 1 || days > maxDays) throw invalid("days");
  if (!include.every((name) => name === "detail" || name === "comments")) throw invalid("include");
  if (ifVersion !== undefined && !Number.isSafeInteger(ifVersion)) throw invalid("ifVersion");
  return { workKeys, group, days, include, after: decodeCursor(cursor), ifVersion };
}

function reply(req, res, data) {
  let body = Buffer.from(JSON.stringify(data));
  const headers = { "Content-Type": "application/json; charset=utf-8", Vary: "Accept-Encoding" };
  if (body.length > 1024 && /\bgzip\b/.test(req.headers["accept-encoding"] ?? "")) {
    body = gzipSync(body);
    headers["Content-Encoding"] = "gzip";
  }
  res.writeHead(200, headers);
  res.end(body);
}

export function createStatsApi({ store, stats, isDeleting }) {
  // Identity comes only from the refresh credential, looked up on every request.
  function authorize(req, command) {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? "")?.[1];
    const machine = token && store.activeMachine(token);
    if (!machine) throw new StatsError("device_inactive", 401);
    if (isDeleting(machine.userId)) throw new StatsError("account_delete_in_progress", 409);
    if (!command.roles.includes(machine.role)) throw new StatsError("device_role_required", 403);
    return machine;
  }

  const handlers = {
    "stats.push"(machine, args) {
      const batch = checkBatch(args, (details) => { throw new StatsError("stats_record_invalid", 400, details); });
      // A batch that can never fit in a day is a size error, so the publisher splits it.
      const size = Object.values(batch).reduce((sum, entries) => sum + entries.length, 0);
      if (size > limits.push.recordsPerDay) throw tooLarge();
      const executors = store.listMachines(machine.userId).filter(({ role }) => role === "executor");
      const result = stats.push(machine, batch, executors);
      if (result.retryAfter) throw limited(result.retryAfter);
      return result;
    },
    "stats.query"(machine, args) {
      const result = stats.query(machine.userId, queryArgs(args));
      return result.notModified ? result : { ...result, cursor: encodeCursor(result.cursor) };
    },
  };

  return async function statsRequest(req, res, name) {
    const command = cloudCommands.get(name);
    const kind = name.slice("stats.".length);
    const retryAfter = stats.admit(authorize(req, command), kind);
    if (retryAfter) {
      req.resume();
      throw limited(retryAfter);
    }
    const fields = await readStatsBody(req);
    // The device may have been revoked, or deletion started, while the body was arriving.
    const machine = authorize(req, command);
    reply(req, res, handlers[name](machine, commandArgs(command, fields)));
  };
}
