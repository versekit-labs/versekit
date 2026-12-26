import { imageMaxBytes, imageTimeoutMs } from "./feedback-image.mjs";
import { cloudCommands, cloudRoute } from "./transport.mjs";

export function canonicalFeedbackId(value) {
  if (typeof value !== "string" || value.length > 512) return null;
  return /(?:^|[\s\S]-)(F-[1-9][0-9]{0,18})(?![\s\S])/.exec(value)?.[1] ?? null;
}

function feedbackRoute(name, input) {
  const hasId = cloudCommands.get(name).http.path.includes("/:id");
  const fromStdin = Buffer.isBuffer(input);
  let fields = input;
  if (fromStdin) {
    if (!hasId) return { ...cloudRoute(name), body: input };
    // Read only enough JSON structure to move the ID from stdin to the path.
    // The service authenticates and validates the payload, including broken JSON.
    try {
      fields = JSON.parse(input.toString("utf8"));
    } catch {
      return { ...cloudRoute(name, { id: "!" }), body: input };
    }
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
      return { ...cloudRoute(name, { id: "!" }), body: input };
    }
  }
  if (hasId) {
    if (typeof fields.id !== "string" || !fields.id) return { ...cloudRoute(name, { id: "!" }), fields };
    fields = { ...fields, id: canonicalFeedbackId(fields.id) ?? "!" };
  }
  if (cloudCommands.get(name).http.binaryOutput && !/^[A-Za-z0-9_-]{1,128}$/.test(fields.clientId ?? "")) {
    return cloudRoute(name, { ...fields, clientId: "!" });
  }
  return cloudRoute(name, fields);
}

export async function callFeedback(origin, name, input = {}, headers = {}, binary) {
  const command = cloudCommands.get(name);
  const { binaryInput, binaryOutput } = command.http;
  const { path, method, fields, body: raw } = feedbackRoute(name, input);
  const url = new URL(path, origin);
  const body = binaryInput ? binary : method === "POST" ? raw ?? JSON.stringify(fields) : undefined;
  let contentType = body && "application/json";
  if (binaryInput) {
    contentType = fields.mediaType;
    delete fields.mediaType;
    if (!Buffer.isBuffer(body) || body.length > imageMaxBytes) {
      throw Object.assign(new Error("截图格式或大小超出限制。请修正后补传这一张。"), {
        code: "feedback_image_rejected", id: canonicalFeedbackId(input.id), position: input.position, imageStatus: "missing",
        ...(input.round !== undefined && { round: input.round }),
      });
    }
  }
  if (method === "GET" || binaryInput) {
    for (const [key, value] of Object.entries(fields)) url.searchParams.set(key, value);
  }
  let response;
  let data;
  try {
    response = await fetch(url, {
      method, redirect: "error", signal: AbortSignal.timeout(binaryInput ? imageTimeoutMs + 5000 : 10_000), body,
      headers: { Origin: origin, ...headers, ...(contentType && { "Content-Type": contentType }) },
    });
    if (binaryOutput && response.ok) {
      return { bytes: Buffer.from(await response.arrayBuffer()), mediaType: response.headers.get("content-type") };
    }
    data = await response.json();
  } catch {
    if (binaryInput) {
      throw Object.assign(new Error("暂未确认 Hifabu 收到这张截图，请检查网络后按原位置补传。"), {
        code: "feedback_image_failed", status: response?.status, id: canonicalFeedbackId(input.id), position: input.position, imageStatus: "missing",
        ...(input.round !== undefined && { round: input.round }),
      });
    }
    throw Object.assign(new Error("暂未确认 Hifabu 收到反馈请求，请检查网络，并用原请求号查询或重试。"), {
      code: "feedback_unreachable", status: response?.status,
    });
  }
  if (!response.ok) {
    throw Object.assign(new Error(data.message), { code: data.error_code, status: response.status,
      ...(data.field && { field: data.field }),
      ...(Object.hasOwn(data, "retryAt") && { retryAt: data.retryAt }),
      ...(data.id && { id: data.id, position: data.position, imageStatus: data.status }),
      ...(data.round !== undefined && { round: data.round }),
    });
  }
  return data;
}
