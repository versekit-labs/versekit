import { parseArgs } from "../../core/src/commands.mjs";
import { activityMessage } from "./activity-log.mjs";
import { FeedbackError } from "./feedback-store.mjs";
import { cloudTextArgs } from "./transport.mjs";

// Must match the feedback-policy-version marker in site/privacy/index.html.
// The operator sets the configured version only after verifying the deployed page.
export const feedbackPolicyVersion = "2026-12-24.1";
const maxBodyBytes = 64 * 1024;
const identifier = /^[A-Za-z0-9_-]{1,128}$/;
const statuses = {
  feedback_invalid: 400,
  feedback_evidence_required: 400,
  feedback_login_required: 401,
  forbidden: 403,
  feedback_not_found: 404,
  feedback_state_conflict: 409,
  feedback_conflict: 409,
  feedback_gone: 409,
  account_delete_in_progress: 409,
  feedback_too_large: 413,
  feedback_rate_limited: 429,
  feedback_closed: 503,
  feedback_full: 503,
  feedback_unavailable: 503,
};

const invalid = () => new FeedbackError("feedback_invalid");
const absent = () => new FeedbackError("feedback_not_found");
const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
const shortText = (value) => typeof value === "string" && value.trim() && [...value].length <= 1000;
const linkOnly = (value) => /^(?:https?:\/\/\S+|\[[^\]]*\]\(https?:\/\/\S+\))$/i.test(value.trim());

function evidenceText(value, field, label, { rejectLink = false } = {}) {
  if (!shortText(value) || (rejectLink && linkOnly(value))) {
    throw new FeedbackError("feedback_evidence_required", { field, hint: label });
  }
  return value;
}

function moveEvidence(status, evidence = {}) {
  switch (status) {
    case "scheduled":
      return { basis: evidenceText(evidence.basis, "basis", "请填写工单号或排期依据。") };
    case "in_progress":
      return null;
    case "declined":
      return { reason: evidenceText(evidence.reason, "reason", "请填写对方可见的暂不做原因。") };
    case "released": {
      const { components, confirmation } = evidence;
      const labels = { plugin: "插件", executor: "发布机", website: "网站" };
      if (!components || typeof components !== "object" || Array.isArray(components) ||
          !Object.keys(components).length || Object.keys(components).some((key) => !Object.hasOwn(labels, key))) {
        throw new FeedbackError("feedback_evidence_required", { field: "components", hint: "请选择已可用的部件。" });
      }
      const releases = Object.fromEntries(Object.entries(components).map(([key, value]) => [
        key, evidenceText(value, `components.${key}`, `请填写${labels[key]}版本或上线时间。`, { rejectLink: true }),
      ]));
      return {
        components: releases,
        confirmation: evidenceText(confirmation, "confirmation", "请填写如何确认所有所选部件已可用。", { rejectLink: true }),
      };
    }
    default:
      throw new FeedbackError("feedback_state_conflict");
  }
}

function checkedArgs(command, params, fields) {
  if (!fields || typeof fields !== "object" || Array.isArray(fields) ||
      Object.keys(fields).some((key) => !Object.hasOwn(command.args, key) || Object.hasOwn(params, key))) throw invalid();
  let args;
  try {
    args = parseArgs(command, { ...fields, ...params });
  } catch {
    throw invalid();
  }
  if (args.id !== undefined && !identifier.test(args.id)) throw absent();
  if (command.args.revision && !positiveInteger(args.revision)) throw invalid();
  if (command.args.round && !positiveInteger(args.round)) throw invalid();
  return args;
}

async function readFields(req, url, command, readSmallBody) {
  const query = [...url.searchParams];
  if (req.method === "GET") {
    const fields = Object.fromEntries(query);
    if (query.length !== Object.keys(fields).length) throw invalid();
    return cloudTextArgs(command, fields);
  }
  if (query.length || (req.headers["content-encoding"] ?? "identity").toLowerCase() !== "identity") throw invalid();
  const raw = await readSmallBody(req, () => new FeedbackError("feedback_too_large"), maxBodyBytes);
  if (!raw) return {};
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") throw invalid();
  try {
    return JSON.parse(raw);
  } catch {
    throw invalid();
  }
}

function list(feedback, userId, { limit = 50, offset = 0 }) {
  if (!positiveInteger(limit) || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) throw invalid();
  return feedback.list(userId, { limit, offset });
}

function show(feedback, userId, { id }) {
  const detail = feedback.show(userId, id);
  if (!detail) throw absent();
  return detail;
}

function erase(feedback, userId, { id, revision }, withdraw) {
  if (!feedback.erase(userId, id, { revision, withdraw })) throw absent();
  return { id, ...(withdraw ? { withdrawn: true } : { erased: true }) };
}

const handlers = {
  "feedback.submit"(feedback, userId, args) {
    const { environment } = args;
    if (environment && Object.entries(environment).some(([key, value]) =>
      !["pluginVersion", "os"].includes(key) || !shortText(value))) throw invalid();
    return feedback.submit(userId, args);
  },
  "feedback.list": list,
  "feedback.show": show,
  "feedback.reply": (feedback, userId, args) => feedback.reply(userId, args.id, args),
  "feedback.withdraw": (feedback, userId, args) => erase(feedback, userId, args, true),
  "feedback.erase": (feedback, userId, args) => erase(feedback, userId, args, false),
  "feedback.admin.list": (feedback, actor, args) => list(feedback, null, args),
  "feedback.admin.show": (feedback, actor, args) => show(feedback, null, args),
  "feedback.admin.ask": (feedback, actor, args) => feedback.ask(args.id, args, actor),
  "feedback.admin.move": (feedback, actor, { id, revision, status, evidence }) =>
    feedback.changeProgress(id, { revision, status, evidence: moveEvidence(status, evidence) }, actor),
  "feedback.admin.undo": (feedback, actor, { id, revision, reason }) =>
    feedback.changeProgress(id, { revision, undo: true, evidence: { reason: evidenceText(reason, "reason", "请填写改回原因。") } }, actor),
};

export function createFeedbackApi({ store, withFeedback, sessionFor, isOwner, isDeleting, configuredVersion, readSmallBody, json, log }) {
  function authorize(req, command) {
    if (req.headers.authorization !== undefined) {
      if (command.permission !== "feedback") throw new FeedbackError("forbidden");
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization)?.[1];
      const machine = token && store.activeMachine(token);
      if (!machine) throw new FeedbackError("feedback_login_required");
      if (!command.roles.includes(machine.role)) throw new FeedbackError("forbidden");
      if (isDeleting(machine.userId)) throw new FeedbackError("account_delete_in_progress");
      return machine.userId;
    }
    const session = sessionFor(req);
    if (command.permission === "owner") {
      if (!isOwner(session)) throw new FeedbackError("forbidden");
    } else if (!session) {
      throw new FeedbackError("feedback_login_required");
    }
    if (isDeleting(session.id)) throw new FeedbackError("account_delete_in_progress");
    return session.id;
  }

  return async function feedbackRequest(req, res, url, route, command) {
    try {
      authorize(req, command);
      const needsPolicy = Object.hasOwn(command.args, "policyVersion");
      if (needsPolicy && configuredVersion !== feedbackPolicyVersion) throw new FeedbackError("feedback_closed");
      const fields = await readFields(req, url, command, readSmallBody);
      const actor = authorize(req, command);
      const args = checkedArgs(command, route.params, fields);
      if (needsPolicy && args.policyVersion !== configuredVersion) throw new FeedbackError("feedback_closed");
      json(res, 200, withFeedback((feedback) => handlers[command.name](feedback, actor, args)));
    } catch (error) {
      req.resume();
      const code = error.code === "feedback_progress_conflict" ? "feedback_state_conflict" :
        Object.hasOwn(statuses, error.code) ? error.code : "feedback_unavailable";
      const { hint, ...details } = error instanceof FeedbackError ? error.details : {};
      log.record(code);
      json(res, statuses[code], { error_code: code, message: activityMessage(code) + (hint ?? ""), ...details });
    }
  };
}
