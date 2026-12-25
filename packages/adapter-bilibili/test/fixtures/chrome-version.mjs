import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, mock } from "node:test";

// Keep the offline API tests independent of a locally installed browser.
export function mockChromeVersion() {
  let probe;
  let previous;
  let root;
  before(() => {
    previous = process.env.HIFABU_CHROME_BIN;
    let chrome = process.execPath;
    if (process.platform === "darwin") {
      root = mkdtempSync(join(tmpdir(), "vk-chrome-version-"));
      const binDir = join(root, "Contents", "MacOS");
      mkdirSync(binDir, { recursive: true });
      chrome = join(binDir, "Chrome");
      writeFileSync(chrome, "");
      writeFileSync(join(root, "Contents", "Info.plist"), "");
    }
    process.env.HIFABU_CHROME_BIN = chrome;
    const execute = childProcess.execFileSync;
    probe = mock.method(childProcess, "execFileSync", (program, args, options) => {
      if (options?.env?.VK_CHROME_VERSION_PATH === chrome ||
          program === "/usr/bin/plutil" && args?.[1] === "CFBundleShortVersionString" ||
          program === chrome && args?.[0] === "--version") {
        return "149.0.7600.12";
      }
      return execute(program, args, options);
    });
    syncBuiltinESMExports();
  });
  after(() => {
    probe?.mock.restore();
    if (root) rmSync(root, { recursive: true, force: true });
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.HIFABU_CHROME_BIN;
    else process.env.HIFABU_CHROME_BIN = previous;
  });
}
