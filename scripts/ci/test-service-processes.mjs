import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const ps = (args) => execFileSync("ps", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
const windowsTool = (...parts) => join(process.env.SystemRoot || "C:\\Windows", "System32", ...parts);

export function windowsProcessCommands() {
  const args = ["-NoProfile", "-NonInteractive", "-Command", [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
    "ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine)",
  ].join("; ")];
  return JSON.parse(execFileSync(windowsTool("WindowsPowerShell", "v1.0", "powershell.exe"), args, {
    encoding: "utf8", windowsHide: true, timeout: 15_000, maxBuffer: 16 * 1024 * 1024,
  })).filter(({ CommandLine }) => CommandLine);
}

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
  if (!roots.length) return [];
  if (process.platform === "win32") {
    // CIM exposes the argv but not the environment. Verify ownership via the
    // service's ready PID or an entry point located inside a fixture home.
    const homes = new Set(roots);
    for (const root of roots) {
      try {
        for (const entry of readdirSync(root, { withFileTypes: true })) {
          if (entry.isDirectory()) homes.add(join(root, entry.name));
        }
      } catch (err) { if (err.code !== "ENOENT") throw err; }
    }
    const ready = new Map();
    for (const home of homes) {
      try {
        const { pid } = JSON.parse(readFileSync(join(home, ".local", "state", "versekit", "daemon.json"), "utf8"));
        ready.set(pid, home);
      } catch (err) { if (err.code !== "ENOENT") throw err; }
    }
    return windowsProcessCommands().flatMap(({ ProcessId: pid, CommandLine }) => {
      const match = CommandLine.match(/(?:^|\s)(?:"([^"]*[\\/](?:hifabu|vk)\.mjs)"|([^\s"]*[\\/](?:hifabu|vk)\.mjs)) (serve|update)(?:\s|$)/i);
      if (!match || !actions.includes(match[3])) return [];
      const entry = match[1] ?? match[2];
      const entryHome = dirname(entry);
      const candidate = canonicalPath(resolve(entryHome)).toLowerCase();
      const entryIsOwned = roots.some((root) => candidate === root.toLowerCase() || candidate.startsWith(root.toLowerCase() + sep));
      const home = ready.get(pid) ?? (entryIsOwned ? entryHome : null);
      return home ? [{ pid, pgid: pid, home, entry: basename(entry), action: match[3] }] : [];
    });
  }
  const found = [];
  for (const line of ps(["-ww", "-axo", "pid=,pgid=,command="]).split("\n")) {
    const row = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!row) continue;
    const [, pid, pgid, command] = row;
    const [, entry, action] = /(?:^|[ /])((?:hifabu|vk)\.mjs) (serve|update)(?: |$)/.exec(command) ?? [];
    if (!actions.includes(action)) continue;
    const home = homeOf(pid);
    if (!home || !isAbsolute(home)) continue;
    const path = canonicalPath(home);
    if (roots.some((root) => path === root || path.startsWith(root + sep))) {
      found.push({ pid: Number(pid), pgid: Number(pgid), home, entry, action });
    }
  }
  return found;
}

export function signalTestProcess(pid, signal) {
  if (process.platform === "win32" && pid < 0) {
    const result = spawnSync(windowsTool("taskkill.exe"), ["/PID", String(-pid), "/T", "/F"], { windowsHide: true, encoding: "utf8" });
    if (result.error) throw result.error;
    return;
  }
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

export async function stopTestServices(dirs) {
  const scan = () => testServiceProcesses(dirs, ["serve", "update"]);
  let remaining = scan();
  if (process.platform === "win32") {
    if (!remaining.length) return;
    for (const { pid } of remaining) signalTestProcess(-pid, "SIGKILL");
    remaining = scan();
  }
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
    throw new Error(remaining.map(({ pid, home, entry, action }) => `${entry} ${action} pid ${pid} HOME=${home}`).join("\n"));
  }
}
