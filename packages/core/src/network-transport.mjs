// 按固定好的线路发 https 请求（ADR-0008 第 4、8、9 条，ACC-net-route-05 至 07）。
//
// 一次 fetch 只建一条连接、只发一次：不重试，不跟随重定向（3xx 原样返回），代理失败不改走直连。
// 目标主机和线路冲突时，在建任何连接之前就抛错，由调用方决定怎么提示。
//
// 每一段连接都自己用 net / tls 建，不经过 Node 的全局 agent：全局 agent 会按 NODE_USE_ENV_PROXY
// 自己读代理变量，那样「直连」就不一定是直连了。
//
// 抛出的错误不带 cause，也不带底层 message（里面有地址）；只留 reason、底层错误代号和代理返回的状态码。

import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import { ROUTE_REASONS, isRoute, routeAllows, routeProxy } from "./network-route.mjs";

export const CONNECT_TIMEOUT_MS = 15_000;

const REASONS = {
  host_conflict: "平台返回的主机和这次固定的线路冲突，已停止",
  proxy_unreachable: "连不上代理",
  proxy_tls_failed: "和代理建立加密连接失败",
  proxy_auth_required: "代理要求账号密码（407），暂不支持",
  proxy_rejected: "代理拒绝了这次连接",
  proxy_bad_response: "代理的回应认不出来",
  tunnel_closed: "代理中途断开了连接",
  target_unreachable: "连不上平台",
  target_tls_failed: "和平台建立加密连接失败",
  connect_timeout: "建立连接超时",
  connection_lost: "请求发出后连接断开，没有收到完整的回应",
  bad_response: "平台的回应认不出来",
};

/**
 * code：route_unknown（线路不可用）/ route_conflict（新主机和线路冲突）/ network_unreachable（网络或代理失败）。
 * requestSent：false 表示请求肯定还没交给平台；true 表示可能已经到了，不能当成没提交。
 */
export class NetworkTransportError extends Error {
  constructor(code, reason, { requestSent = false, networkCode = null, proxyStatus = null } = {}) {
    super(REASONS[reason] ?? ROUTE_REASONS[reason] ?? "网络线路不可用");
    this.name = "NetworkTransportError";
    this.code = code;
    this.reason = reason;
    this.requestSent = requestSent;
    this.networkCode = networkCode;
    this.proxyStatus = proxyStatus;
  }
}

const failure = (reason, err, extra) =>
  new NetworkTransportError("network_unreachable", reason, {
    // 只留 ECONNREFUSED 这类代号；别的写法可能夹带地址。
    networkCode: /^[A-Z][A-Z0-9_]*$/.test(err?.code ?? "") ? err.code : null,
    ...extra,
  });

/**
 * 用一条固定的线路建传输。线路不可用时直接抛错。
 *   ca     额外信任的证书，只给测试的本机假目标用
 *   clock  要有 setTimeout / clearTimeout
 * 返回的 fetch(url, { method, headers, body, signal }) 给出标准 Response，body 收 string 或 Uint8Array。
 */
export function createTransport({ route, connectTimeoutMs = CONNECT_TIMEOUT_MS, clock = globalThis, ca } = {}) {
  if (!isRoute(route)) throw new TypeError("createTransport 要传 resolveRoute() 给出的线路");
  if (route.kind === "unavailable") throw new NetworkTransportError("route_unknown", route.reason);
  const proxy = routeProxy(route);

  return Object.freeze({
    route,
    async fetch(url, { method = "GET", headers, body, signal } = {}) {
      const target = parseUrl(url);
      const payload = toBuffer(body);
      const requestHeaders = buildHeaders(headers, target, method, payload);
      signal?.throwIfAborted();
      if (!routeAllows(route, target)) throw new NetworkTransportError("route_conflict", "host_conflict");

      const sockets = [];
      const stop = Promise.withResolvers();
      stop.promise.catch(() => {}); // 可能在没人等它的时候拒绝
      const onAbort = () => stop.reject(signal.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = clock.setTimeout(() => stop.reject(failure("connect_timeout")), connectTimeoutMs);
      try {
        // 连接超时管到隧道和两层 TLS 都建好为止；之后等多久由调用方的 signal 决定。
        const socket = await Promise.race([connect({ proxy, target, ca, sockets }), stop.promise]);
        clock.clearTimeout(timer);
        return await Promise.race([exchange(socket, target, method, requestHeaders, payload), stop.promise]);
      } finally {
        clock.clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        for (const s of sockets) s.destroy();
      }
    },
  });
}

// ---------------------------------------------------------------- 输入

function parseUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    u = null; // 原错误里有完整地址，可能带令牌
  }
  if (u?.protocol !== "https:" || u.username || u.password) throw new TypeError("只支持不带账号密码的 https 地址");
  return u;
}

function toBuffer(body) {
  if (body == null) return null;
  if (typeof body === "string") return Buffer.from(body);
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  throw new TypeError("请求体只支持 string 或 Uint8Array");
}

function buildHeaders(init, target, method, payload) {
  const headers = new Headers(init);
  // 这几个由传输层决定；代理凭证绝不能发给平台。
  for (const name of ["host", "connection", "transfer-encoding", "content-length", "proxy-authorization"]) headers.delete(name);
  const out = { Host: target.host, Connection: "close", ...Object.fromEntries(headers) };
  if (payload || !["GET", "HEAD"].includes(method.toUpperCase())) out["Content-Length"] = String(payload?.length ?? 0);
  return out;
}

// ---------------------------------------------------------------- 连接

const bareHost = (hostname) => hostname.replace(/^\[|\]$/g, "");

async function connect({ proxy, target, ca, sockets }) {
  const host = bareHost(target.hostname);
  const port = Number(target.port || 443);
  if (!proxy) {
    const raw = await opened(net.connect({ host, port }), "connect", "target_unreachable", sockets);
    return opened(startTls(raw, host, ca), "secureConnect", "target_tls_failed", sockets);
  }
  let hop = await opened(net.connect({ host: proxy.host, port: proxy.port }), "connect", "proxy_unreachable", sockets);
  if (proxy.protocol === "https") hop = await opened(startTls(hop, proxy.host, ca), "secureConnect", "proxy_tls_failed", sockets);
  await openTunnel(hop, `${target.hostname}:${port}`);
  return opened(startTls(hop, host, ca), "secureConnect", "target_tls_failed", sockets, "tunnel_closed");
}

function startTls(socket, host, ca) {
  // 目标是 IP 时不设 servername：Node 26 会抛 ERR_INVALID_ARG_VALUE。host 仍要传，证书按它核对。
  return tls.connect({ socket, host, ...(net.isIP(host) ? {} : { servername: host }), ca, ALPNProtocols: ["http/1.1"] });
}

/** 等 socket 建好。closedReason：对方直接断开（而不是证书等问题）时用的原因。 */
function opened(socket, event, reason, sockets, closedReason = reason) {
  sockets.push(socket);
  socket.on("error", () => {}); // 两段之间或收尾时才到的错误，不能让进程崩掉
  return new Promise((resolve, reject) => {
    socket.once(event, () => resolve(socket));
    socket.once("error", (err) => reject(failure(["ECONNRESET", "ECONNABORTED", "EPIPE"].includes(err.code) ? closedReason : reason, err)));
    socket.once("close", () => reject(failure(closedReason)));
  });
}

function openTunnel(socket, authority) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      createConnection: () => socket,
      method: "CONNECT",
      path: authority,
      headers: { Host: authority, Connection: "keep-alive" },
    });
    req.once("connect", (res, _socket, head) => {
      const status = res.statusCode;
      if (status === 407) return reject(failure("proxy_auth_required", null, { proxyStatus: status }));
      if (status < 200 || status > 299) return reject(failure("proxy_rejected", null, { proxyStatus: status }));
      if (head.length) socket.unshift(head);
      resolve();
    });
    // 对 CONNECT 回了普通响应的不算代理。
    req.once("response", () => reject(failure("proxy_bad_response")));
    req.on("error", (err) => reject(failure(String(err.code).startsWith("HPE_") ? "proxy_bad_response" : "tunnel_closed", err)));
    req.end();
  });
}

// ---------------------------------------------------------------- 一次请求

function exchange(socket, target, method, headers, payload) {
  return new Promise((resolve, reject) => {
    const lost = (err) => reject(failure("connection_lost", err, { requestSent: true }));
    const req = http.request({ createConnection: () => socket, method, path: target.pathname + target.search, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("error", lost);
      res.on("end", () => {
        try {
          const out = new Headers();
          for (let i = 0; i < res.rawHeaders.length; i += 2) out.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
          const noBody = [204, 205, 304].includes(res.statusCode);
          resolve(new Response(noBody ? null : Buffer.concat(chunks), { status: res.statusCode, statusText: res.statusMessage, headers: out }));
        } catch {
          reject(failure("bad_response", null, { requestSent: true })); // 状态码或响应头超出标准 Response 的范围
        }
      });
    });
    req.on("error", lost);
    req.end(payload ?? undefined);
  });
}
