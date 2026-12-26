import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { installTestScope } from "../../../packages/core/test/install-fixtures.mjs";

// Start a detached grandchild, as the installer does. The fake CLI only
// keeps the process alive so the test runner can check its command and HOME.
const launcher = `
  const { spawn } = require("node:child_process");
  const { existsSync } = require("node:fs");
  const child = spawn(process.execPath, [process.argv[1], "serve", "--offline"], {
    detached: true, stdio: "ignore",
  });
  const wait = setInterval(() => {
    if (child.exitCode !== null) process.exit(1);
    if (existsSync(process.env.HIFABU_FIXTURE_PIDFILE) && process.argv[2] !== "timeout") clearInterval(wait);
  }, 10);
  child.unref();
`;

function command(home, mode) {
  const entry = join(home, process.env.HIFABU_FIXTURE_ENTRY);
  writeFileSync(entry, `
    import { writeFileSync } from "node:fs";
    writeFileSync(process.env.HIFABU_FIXTURE_PIDFILE, JSON.stringify({ pid: process.pid, home: process.env.HOME }));
    setInterval(() => {}, 1000);
  `);
  return ["-e", launcher, entry, mode];
}

if (process.env.HIFABU_LEAVE_DIR) {
  test("leave service after deleting its HOME", () => {
    const home = process.env.HIFABU_LEAVE_DIR;
    mkdirSync(home);
    const r = spawnSync(process.execPath, command(home, "leave"), {
      env: { ...process.env, HOME: home }, encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    rmSync(home, { recursive: true });
  });
} else {
  test("installer times out with a detached service", { timeout: 2000 }, async (t) => {
    const home = mkdtempSync(join(tmpdir(), "vk-timeout-"));
    const scope = installTestScope(home);
    t.after(scope.close);
    await scope.run(process.execPath, command(home, "timeout"), { env: { ...process.env, HOME: home } });
  });
}
