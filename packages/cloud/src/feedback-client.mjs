import { cloudCommands, cloudRoute } from "./transport.mjs";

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
    const { id } = fields;
    // An invalid ID must never select a different resource through coercion or URL normalization.
    if (typeof id !== "string" || !id) return { ...cloudRoute(name, { id: "!" }), fields };
    if (id === "." || id === "..") return cloudRoute(name, { ...fields, id: "!" });
  }
  return cloudRoute(name, fields);
}

export async function callFeedback(origin, name, input = {}, headers = {}) {
  const { path, method, fields, body: raw } = feedbackRoute(name, input);
  const url = new URL(path, origin);
  const body = method === "POST" ? raw ?? JSON.stringify(fields) : undefined;
  if (method === "GET") {
    for (const [key, value] of Object.entries(fields)) url.searchParams.set(key, value);
  }
  let response;
  let data;
  try {
    response = await fetch(url, {
      method, redirect: "error", signal: AbortSignal.timeout(10_000), body,
      headers: { Origin: origin, ...headers, ...(body && { "Content-Type": "application/json" }) },
    });
    data = await response.json();
  } catch {
    throw Object.assign(new Error("暂未确认 Hifabu 收到反馈请求，请检查网络，并用原请求号查询或重试。"), {
      code: "feedback_unreachable",
    });
  }
  if (!response.ok) {
    throw Object.assign(new Error(data.message), { code: data.error_code, status: response.status,
      ...(data.field && { field: data.field }),
      ...(Object.hasOwn(data, "retryAt") && { retryAt: data.retryAt }),
    });
  }
  return data;
}
