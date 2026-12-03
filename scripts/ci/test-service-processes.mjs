import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const ps = (args) => execFileSync("ps", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });

function homeOf(pid) {
  if (process.platform === "darwin") {
    const result = spawnSync("ps", ["eww", "-p", String(pid), "-o", "command="], { encoding: "utf8" });
    if (result.error) throw result.error;
    if (result.status === 1 && !result.stderr) return; // The process exited between the two ps calls.
    if (result.status !== 0) throw new Error(result.stderr.trim() || `ps exited with ${result.status}`);
    return /(?:^| )HOME=(.+?)(?= [^\s=]+=|$)/.exec(result.stdout.trimEnd())?.[1];
  }
  try {
    return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")
      .find((entry) => entry.startsWith("HOME="))?.slice(5);
  } catch (error) {
    if (!["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(error.code)) throw error;
  }
}

function canonicalPath(path) {
  try {
    return realpathSync(path);
  } catch (error) {
    // The directory may already be gone, but its ancestors can still contain
    // symlinks. On macOS, /tmp and /var are aliases under /private.
    if (error.code === "ENOENT") return join(canonicalPath(dirname(path)), basename(path));
    if (["EACCES", "EPERM"].includes(error.code)) return path;
    throw error;
  }
}

export function testServiceProcesses(dirs, actions = ["serve"]) {
  const roots = [...new Set(dirs.map((dir) => canonicalPath(resolve(dir))))];
  const found = [];
  for (const line of ps(["-ww", "-axo", "pid=,pgid=,command="]).split("\n")) {
    const row = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!row) continue;
    const [, pid, pgid, command] = row;
    const action = /(?:^|[ /])vk\.mjs (serve|update)(?: |$)/.exec(command)?.[1];
    if (!actions.includes(action)) continue;
    const home = homeOf(pid);
    if (!home || !isAbsolute(home)) continue;
    const path = canonicalPath(home);
    if (roots.some((root) => path === root || path.startsWith(root + sep))) {
      found.push({ pid: Number(pid), pgid: Number(pgid), home, action });
    }
  }
  return found;
}

export function signalTestProcess(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

export async function stopTestServices(dirs) {
  const scan = () => testServiceProcesses(dirs, ["serve", "update"]);
  let remaining = scan();
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    for (const { pid, pgid } of remaining.filter(({ action }) => action === "update")) {
      // Detached updaters can be running an installer in their process group.
      signalTestProcess(pid === pgid ? -pgid : pid, "SIGKILL");
    }
    for (const { pid } of remaining.filter(({ action }) => action === "serve")) {
      signalTestProcess(pid, signal);
    }
    const deadline = Date.now() + 2000;
    while (remaining.length && Date.now() < deadline) {
      await sleep(50);
      remaining = scan();
    }
  }
  if (remaining.length) {
    throw new Error(remaining.map(({ pid, home, action }) => `vk.mjs ${action} pid ${pid} HOME=${home}`).join("\n"));
  }
}
