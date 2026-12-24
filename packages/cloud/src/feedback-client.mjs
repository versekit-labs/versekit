import { parseArgs } from "../../core/src/commands.mjs";
import { cloudCommands, cloudRoute } from "./transport.mjs";

export async function callFeedback(origin, name, args = {}, headers = {}) {
  const { path, method, fields } = cloudRoute(name, parseArgs(cloudCommands.get(name), args));
  const url = new URL(path, origin);
  const body = method === "POST" ? JSON.stringify(fields) : undefined;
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
