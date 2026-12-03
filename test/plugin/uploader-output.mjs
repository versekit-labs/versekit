// Injected only in offline plugin tests. The real uploader still detaches, but
// its ignored pipes become fixture-local files so timeout diagnostics can show them.
import childProcess from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const directory = process.env.HIFABU_TEST_UPLOADER_OUTPUT;
if (directory) {
  const spawn = childProcess.spawn;
  childProcess.spawn = function (command, args, options) {
    if (args?.[1] !== "_uploader" || options?.stdio !== "ignore" || !options.detached) {
      return spawn.call(this, command, args, options);
    }
    const stdout = openSync(join(directory, "uploader.stdout"), "a");
    try {
      const stderr = openSync(join(directory, "uploader.stderr"), "a");
      try {
        return spawn.call(this, command, args, { ...options, stdio: ["ignore", stdout, stderr] });
      } finally {
        closeSync(stderr);
      }
    } finally {
      closeSync(stdout);
    }
  };
  syncBuiltinESMExports();
}
