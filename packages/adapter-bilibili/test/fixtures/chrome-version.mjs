import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { after, before, mock } from "node:test";

// Keep the offline API tests independent of a locally installed browser.
export function mockChromeVersion() {
  let probe;
  let previous;
  before(() => {
    previous = process.env.HIFABU_CHROME_BIN;
    process.env.HIFABU_CHROME_BIN = process.execPath;
    const execute = childProcess.execFileSync;
    probe = mock.method(childProcess, "execFileSync", (program, args, options) => {
      if (options?.env?.VK_CHROME_VERSION_PATH === process.execPath ||
          program === "/usr/bin/plutil" && args?.[1] === "CFBundleShortVersionString" ||
          program === process.execPath && args?.[0] === "--version") {
        return "149.0.7600.12";
      }
      return execute(program, args, options);
    });
    syncBuiltinESMExports();
  });
  after(() => {
    probe?.mock.restore();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.HIFABU_CHROME_BIN;
    else process.env.HIFABU_CHROME_BIN = previous;
  });
}
