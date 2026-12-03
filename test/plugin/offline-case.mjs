import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { closeSync, fstatSync, mkdtempSync, openSync, readSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const outputLimit = 16_384;
const processGroups = process.platform !== "win32";
const uploaderPreload = new URL("./uploader-output.mjs", import.meta.url).href;

export async function listenLoopback(server, signal) {
  const listening = once(server, "listening", { signal });
  server.listen({ host: "127.0.0.1", port: 0, signal });
  await listening;
}

export function closeLoopback(server) {
  return new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

function killGroup(pid) {
  try {
    process.kill(processGroups ? -pid : pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

function uploadersUnder(dir) {
  const processes = execFileSync("/bin/ps", ["-ww", "-axo", "pid=,stat=,command="], {
    encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 1_000, killSignal: "SIGKILL",
  });
  return processes.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+([^\s]+)\s+.+\/lib\/hifabu\.mjs _uploader --data (.*) --offline$/.exec(line);
    if (!match || match[2].includes("Z") || !match[3].startsWith(dir + "/")) return [];
    return [Number(match[1])];
  });
}

async function stopUploaders(dir) {
  // The uploader can start before it publishes its lock and is in its own process group.
  const deadline = Date.now() + 2_000;
  for (;;) {
    const pids = uploadersUnder(dir);
    if (!pids.length) return;
    for (const pid of pids) killGroup(pid);
    if (Date.now() >= deadline) throw new Error(`Uploaders still present in ${dir}: ${pids.join(", ")}`);
    await wait(25);
  }
}

function tail(path) {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const bytes = Buffer.alloc(Math.min(size, outputLimit));
    return bytes.toString("utf8", 0, readSync(fd, bytes, 0, bytes.length, size - bytes.length));
  } finally {
    closeSync(fd);
  }
}

export function offlineCase(t) {
  const { signal } = t;
  const children = new Set();
  const commands = [];
  const cleanup = [];
  let step = t.name;
  let dir;

  function at(label) {
    signal.throwIfAborted();
    step = label;
  }

  function start(command, args, { env = process.env, ...options } = {}, maxOutput = outputLimit) {
    const label = [basename(command), ...args].join(" ");
    at(label);
    const child = spawn(command, args, {
      ...options,
      env: dir ? { ...env, HIFABU_TEST_UPLOADER_OUTPUT: dir,
        NODE_OPTIONS: `${env.NODE_OPTIONS ?? ""} --import=${uploaderPreload}` } : env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: processGroups,
    });
    const record = { label, stdout: "", stderr: "" };
    commands.push(record);
    if (commands.length > 8) commands.shift();
    for (const stream of ["stdout", "stderr"]) {
      child[stream].setEncoding("utf8");
      child[stream].on("data", (chunk) => {
        const output = record[stream] + chunk;
        record[stream] = output.slice(-maxOutput);
        if (output.length > maxOutput) record.truncated = true;
      });
    }
    // The child can exit while a fixture is still writing to stdin.
    child.stdin.on("error", () => {});
    const stop = () => {
      if (child.pid) killGroup(child.pid);
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const done = new Promise((resolve) => {
      child.once("error", (error) => { record.error = error; });
      child.once("close", (code, exitSignal) => {
        children.delete(entry);
        if (child.pid && processGroups) killGroup(child.pid);
        record.status = code ?? exitSignal ?? record.error?.code;
        resolve({ ...record, code });
      });
    });
    const entry = { stop, done };
    children.add(entry);
    return { child, stop, done, label };
  }

  async function exec(command, args, { timeout = 10_000, ...options } = {}) {
    const { child, stop, done, label } = start(command, args, options, 1024 * 1024);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeout);
    child.stdin.end();
    try {
      const { code, stdout, stderr, error, status, truncated } = await done;
      if (timedOut || code !== 0 || truncated) {
        const message = timedOut ? `timed out after ${timeout}ms` : truncated ? "exceeded the output limit" : `failed (${status})`;
        throw Object.assign(new Error(`${label} ${message}\nstdout:\n${stdout.slice(-outputLimit)}\nstderr:\n${stderr.slice(-outputLimit)}`, { cause: error }),
          { code, stdout, stderr });
      }
      return { stdout, stderr };
    } finally {
      clearTimeout(timer);
    }
  }

  t.after(async () => {
    const failures = [];
    async function attempt(action) {
      try { await action(); } catch (error) { failures.push(error); }
    }
    const active = [...children];
    for (const { stop } of active) await attempt(stop);
    await Promise.all(active.map(({ done }) => done));
    if (dir && processGroups) await attempt(() => stopUploaders(dir));
    for (const action of cleanup.reverse()) await attempt(action);
    if (t.passed === false || signal.aborted || failures.length) {
      t.diagnostic(`Last step: ${step}`);
      for (const record of commands) {
        t.diagnostic(`${record.label} (${record.status ?? "running"})\nstdout:\n${record.stdout.slice(-outputLimit) || "(empty)"}\nstderr:\n${record.stderr.slice(-outputLimit) || "(empty)"}`);
      }
      if (dir) for (const stream of ["stdout", "stderr"]) {
        await attempt(() => {
          try {
            const output = tail(join(dir, `uploader.${stream}`));
            if (output) t.diagnostic(`Detached uploader ${stream}:\n${output}`);
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
        });
      }
    }
    if (dir) await attempt(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
    if (failures.length) throw new AggregateError(failures, "Offline plugin test cleanup failed");
  });

  return {
    at, exec,
    spawn: (...args) => start(...args).child,
    defer: (action) => cleanup.push(action),
    temp() {
      at("create fixture directory");
      dir = realpathSync(mkdtempSync(join(tmpdir(), "hf-plugin-")));
      return dir;
    },
    async listen(server, label) {
      at(`start ${label}`);
      cleanup.push(() => closeLoopback(server));
      await listenLoopback(server, signal);
    },
    async until(label, probe) {
      at(label);
      const deadline = Date.now() + 15_000;
      do {
        const result = probe();
        if (result) return result;
        await wait(50, undefined, { signal });
      } while (Date.now() < deadline);
      throw new Error(`${label}: timed out after 15000ms`);
    },
  };
}
