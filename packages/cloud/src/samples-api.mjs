import { parseArgs } from "../../core/src/commands.mjs";

export const maxSampleBytes = 2 * 1024 * 1024;
const failures = {
  samples_request_invalid: [400, "样本请求格式有误。"],
  samples_too_large: [413, "样本请求超过 2 MiB。"],
  samples_id_conflict: [409, "同一账号的样本 id 已用于不同的内容。"],
  samples_not_found: [404, "找不到这份样本，可能已过期。"],
  samples_cleanup_failed: [500, "过期样本清理失败，请检查账号服务数据目录。"],
};

export class SamplesError extends Error {
  constructor(code) {
    const [status, message] = failures[code];
    super(message);
    this.code = code;
    this.status = status;
  }
}

// The service journal records sample failures without including user ids or sample content.
export function recordSampleFailure({ code, message }) {
  const event = code === "samples_cleanup_failed" ? "samples.cleanup.failed" : "samples.request.failed";
  console.error(JSON.stringify({ event, error_code: code, message }));
}

export function parseSample(command, raw) {
  try {
    const fields = JSON.parse(raw);
    if (!fields || typeof fields !== "object" || Array.isArray(fields) ||
        Object.keys(fields).some((key) => !Object.hasOwn(command.args, key))) throw new Error();
    const { id, platform, capturedAt, responses } = parseArgs(command, fields);
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || !/^[a-z0-9_-]{1,64}$/.test(platform) ||
        !Number.isSafeInteger(capturedAt) || capturedAt < 0 || responses.length < 1 || responses.length > 30) throw new Error();
    return { id, platform, capturedAt, responsesJson: JSON.stringify(responses) };
  } catch {
    throw new SamplesError("samples_request_invalid");
  }
}

export function isLoopbackSampleRequest(req) {
  return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress) &&
    /^(?:127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(req.headers.host ?? "");
}
