import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

test("ACC-win-04 Bash entries redirect Windows users to PowerShell before downloading", {
  skip: process.platform === "win32" && "runs with Bash and simulated Windows uname values on Linux",
}, (t) => {
  const bin = mkdtempSync(join(tmpdir(), "hifabu-install-shell-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, "uname"), '#!/bin/sh\nprintf "%s\\n" "$TEST_UNAME"\n', { mode: 0o755 });
  writeFileSync(join(bin, "curl"), '#!/bin/sh\necho "unexpected download" >&2\nexit 2\n', { mode: 0o755 });
  const path = bin + delimiter + process.env.PATH;
  for (const file of ["install.sh", "deploy/hifabu/install-template.sh"]) {
    const input = readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
    for (const system of ["MINGW64_NT-10.0", "MSYS_NT-10.0", "CYGWIN_NT-10.0"]) {
      const result = spawnSync("bash", [], {
        input, encoding: "utf8", env: { ...process.env, PATH: path, TEST_UNAME: system, TMPDIR: bin },
      });
      assert.equal(result.status, 1, file + " " + system);
      assert.match(result.stderr, /irm https:\/\/hifabu\.com\/download\/install\.ps1 \| iex/);
      assert.doesNotMatch(result.stderr, /unexpected download/);
    }
  }
});
