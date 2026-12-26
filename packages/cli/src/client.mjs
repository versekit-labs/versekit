// CLI → daemon client.
//
// The CLI never opens the database for writing (ARCHITECTURE §1): it sends a command over the unix
// socket and prints the answer. If the daemon is not running it is started, because "remember to
// start the service first" is a step users forget and then blame the tool for.

import { request } from "node:http";
import { spawn } from "node:child_process";
import { openSync, closeSync } from "node:fs";
import { paths, isInitialised } from "../../core/src/index.mjs";
import { findCommand } from "../../core/src/commands.mjs";
import { DOCTOR_ADDRESSES_IPC, DOCTOR_NETWORK_IPC, DAEMON_START_TIMEOUT_MS, daemonSocketAddress, daemonStartingPid, probeDaemonSocket, readDaemonReady, reserveDaemonStart, tryDaemonLock } from "../../core/src/daemon.mjs";
import { SYSTEM_READ_TIMEOUT_MS } from "../../core/src/system-proxy.mjs";
import { ROUTES } from "../../core/src/routes.mjs";
import { cliEntry } from "./entry.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Fills `/api/publishes/:publishId/retry` from the args, and returns what is left for body/query. */
function buildPath(command, args) {
  const candidates = ROUTES.filter((r) => r.command === command);
  const route = candidates.find((r) => r.names.every((name) => args[name] != null)) ?? candidates[0];
  if (!route) return null;
  let path = route.path;
  const rest = { ...args };
  for (const name of route.names) {
    if (rest[name] == null) throw new Error(`缺少参数：${name}`);
    path = path.replace(`:${name}`, encodeURIComponent(String(rest[name])));
    delete rest[name];
  }
  return { route, path, rest };
}

function rawCall({ path, method, body, socketPath, timeout = 30_000, timeoutMessage, signal }) {
  return new Promise((resolve, reject) => {
    const payload = body && method !== "GET" ? JSON.stringify(body) : null;
    const req = request(
      {
        socketPath,
        path,
        method,
        timeout,
        signal,
        headers: payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {},
      },
      (res) => {
        res.setEncoding("utf8");
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          let parsed;
          try {
            parsed = JSON.parse(data);
          } catch {
            return reject(new Error(`守护进程返回了非 JSON（HTTP ${res.statusCode}）：${data.slice(0, 200)}`));
          }
          if (res.statusCode >= 400 || parsed.ok === false) {
            const details = {};
            for (const key of ["hint", "conflicts", "suggestion", "suggestedAt", "choice", "current"]) if (parsed.error?.[key] != null) details[key] = parsed.error[key];
            return reject(Object.assign(new Error(parsed.error?.message ?? `HTTP ${res.statusCode}`), { code: parsed.error?.code, status: res.statusCode, ...details }));
          }
          resolve(parsed);
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error(timeoutMessage ?? `守护进程 ${timeout}ms 没有响应`)));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** Sends one command. Throws with the daemon's message so the CLI can print it verbatim. */
export async function call(commandName, args = {}, { timeout } = {}) {
  const command = findCommand(commandName);
  if (!command) throw new Error(`未登记的命令：${commandName}`);
  const built = buildPath(commandName, args);
  if (!built) {
    throw new Error(`命令 ${commandName} 只能在本地执行（没有 HTTP 路由）：${command.cli?.usage ?? commandName}`);
  }
  const { route, path, rest } = built;
  let target = path;
  let body = null;
  if (route.method === "GET") {
    const query = new URLSearchParams();
    for (const [k, v] of Object.entries(rest)) if (v != null) query.set(k, Array.isArray(v) ? v.join(",") : String(v));
    const qs = query.toString();
    if (qs) target += `?${qs}`;
  } else {
    body = rest;
  }
  const timeoutMessage = commandName === "account.login.status" ? "登录状态还没查完，稍后再查一次" : undefined;
  return rawCall({ path: target, method: route.method, body, socketPath: daemonSocketAddress(), timeout, timeoutMessage });
}

/** Doctor works with the daemon down and must never start it as a side effect. */
export async function callNetworkDoctor({ human = false } = {}) {
  const socketPath = daemonSocketAddress();
  const signal = AbortSignal.timeout(SYSTEM_READ_TIMEOUT_MS + 2500);
  const read = (path) => rawCall({ path, method: "GET", socketPath, signal }).catch(() => null);
  if (human) {
    const details = await read(DOCTOR_ADDRESSES_IPC);
    if (details?.network) return details;
  }
  const publicReport = await read(DOCTOR_NETWORK_IPC);
  return { network: publicReport?.network ?? null };
}

/**
 * Makes sure the daemon is up. Returns `{ started }` so `hifabu serve --detach` can say what happened
 * instead of hanging; throws only when the daemon genuinely could not come up.
 */
export async function ensureDaemon({ timeoutMs = DAEMON_START_TIMEOUT_MS, port = null, lan = false, log = () => {} } = {}) {
  if (!isInitialised()) throw new Error("还没有初始化：先运行 hifabu init");
  const socketPath = paths().socket;
  const end = Date.now() + timeoutMs;
  let started = false;
  let spawnError;
  while (Date.now() < end) {
    if (spawnError) throw spawnError;
    if (readDaemonReady(socketPath) && await probeDaemonSocket(socketPath) === "listening") return { started };

    if (!started && !daemonStartingPid(socketPath)) {
      const unlock = tryDaemonLock(socketPath);
      if (unlock) {
        try {
          // Recheck under the lock: a foreground daemon or another CLI may
          // already have reserved this home without a listening socket.
          if (!daemonStartingPid(socketPath) && await probeDaemonSocket(socketPath) === "absent") {
            log("守护进程没在跑，正在拉起…");
            const args = [cliEntry(), "serve", ...(port != null ? ["--port", String(port)] : []), ...(lan ? ["--lan"] : [])];
            const fd = openSync(paths().log, "a", 0o600);
            try {
              const child = spawn(process.execPath, args, { detached: true, windowsHide: true, stdio: ["ignore", fd, fd], env: process.env });
              child.once("error", (err) => { spawnError = err; });
              if (child.pid) reserveDaemonStart(socketPath, child.pid);
              child.unref();
              started = true;
            } finally {
              closeSync(fd);
            }
          }
        } finally {
          unlock();
        }
      }
    }
    await sleep(Math.min(200, Math.max(0, end - Date.now())));
  }
  throw new Error("守护进程没有起来：直接运行 hifabu serve，看它报什么错");
}

/** One call that also guarantees the daemon exists. */
export async function send(commandName, args = {}, opts = {}) {
  await ensureDaemon({ log: opts.log });
  return call(commandName, args, opts);
}
