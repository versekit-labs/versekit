// Simulate the P1 download layout with the real P2 template and local artifacts.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { signalTestProcess, stopTestServices } from "../../../scripts/ci/test-service-processes.mjs";

const template = readFileSync(new URL("../../../deploy/hifabu/install-template.sh", import.meta.url), "utf8");
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const NODE_VERSION = "v26.99.0";

export function installTestScope(home, { dir = home, launchdLabel } = {}) {
  const commands = new Map();
  let closing;
  return {
    run(command, args, options) {
      if (closing) throw new Error(`Test HOME is already closing: ${home}`);
      const child = spawn(command, args, { ...options, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("error", (error) => { stderr += error.message; });
      const finished = new Promise((resolve) => {
        child.once("close", (code) => {
          commands.delete(child.pid);
          resolve({ code, stdout, stderr });
        });
      });
      if (child.pid) commands.set(child.pid, finished);
      return finished;
    },
    close() {
      closing ??= (async () => {
        try {
          // Stop any interrupted installer before it can register or restart a daemon.
          for (const pid of commands.keys()) signalTestProcess(-pid, "SIGKILL");
          await Promise.all(commands.values());
          try {
            if (launchdLabel) await unloadTestAgent(launchdLabel);
          } finally {
            await stopTestServices([home]);
          }
        } finally {
          rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        }
      })();
      return closing;
    },
  };
}

async function unloadTestAgent(label) {
  const target = `gui/${process.getuid()}/${label}`;
  const launchctl = (action) => {
    const result = spawnSync("launchctl", [action, target], { encoding: "utf8", timeout: 5000 });
    if (result.error) throw result.error;
    return result;
  };
  if (launchctl("print").status !== 0) return;
  const bootout = launchctl("bootout");
  const deadline = Date.now() + 15000;
  while (launchctl("print").status === 0) {
    if (Date.now() >= deadline) throw new Error(`launchctl bootout ${target}: ${bootout.stderr.trim() || "timed out"}`);
    await sleep(100);
  }
}

export function fakeRelease(base, { version, commit, platform, app, node, components = {} }) {
  const payload = (name, bytes) => ({ url: `${base}/${name}`, size: bytes.length, sha256: sha(bytes) });
  const manifest = {
    schema: "hifabu.release/1",
    version,
    commit,
    releasedAt: "2026-11-26",
    app: payload(`${version}/app.tar.gz`, app),
    node: { version: NODE_VERSION, files: { [platform]: payload("deps/node.tar.gz", node) } },
    components: Object.fromEntries(Object.entries(components).map(([name, bytes]) => [
      name,
      { version: "1.0.0", files: { [platform]: payload(`deps/${name}.tar.gz`, bytes) } },
    ])),
    notes: "离线测试版本（含 '引号'）。",
  };
  const encoded = JSON.stringify(manifest, null, 2);
  const script = template.replace("@HIFABU_RELEASE_MANIFEST@", () => `'${encoded.replaceAll("'", "'\\''")}'`);
  return {
    "/latest.json": JSON.stringify({ version, manifest: `${version}/manifest.json`, sha256: sha(encoded + "\n") }),
    [`/${version}/manifest.json`]: encoded + "\n",
    [`/${version}/SHA256SUMS`]: `${sha(script)}  install.sh\n${sha(encoded + "\n")}  manifest.json\n`,
    [`/${version}/install.sh`]: script,
    [`/${version}/app.tar.gz`]: app,
    "/deps/node.tar.gz": node,
    ...Object.fromEntries(Object.entries(components).map(([name, bytes]) => [`/deps/${name}.tar.gz`, bytes])),
  };
}
