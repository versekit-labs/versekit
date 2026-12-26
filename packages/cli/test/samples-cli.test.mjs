import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const home = mkdtempSync(join(tmpdir(), "vk-samples-cli-"));
process.env.HIFABU_HOME = home;
const core = await import("../../core/src/index.mjs");
const { createCoreHandlers } = await import("../../core/src/handlers.mjs");
const { startDaemon } = await import("../../core/src/daemon.mjs");

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../src/hifabu.mjs", import.meta.url));
const platforms = ["bilibili", "douyin", "shipinhao"];
let daemon;

before(async () => {
  core.migrate();
  for (const platform of platforms) {
    core.open().prepare("INSERT INTO account (id, platform, handle, created_at, last_ok_at) VALUES (?, ?, ?, ?, ?)")
      .run(`fixture-${platform}`, platform, platform, Date.now(), Date.now());
  }
  const sample = () => assert.fail("样本够了的平台不能打开浏览器");
  const handlers = createCoreHandlers({ adapters: platforms.map((platform) => ({ platform, adapter: { sample } })) });
  daemon = await startDaemon({ handlers, runQueue: false, port: 0 });
});
after(async () => {
  await daemon?.close();
  core.close();
  rmSync(home, { recursive: true, force: true });
});

test("ACC-sample-done-01: the command line asks only for video channel samples", async () => {
  const { stdout } = await exec(process.execPath, [cli, "samples", "list"]);
  assert.deepEqual(JSON.parse(stdout).platforms.map(({ platform }) => platform), ["shipinhao"]);
  for (const platform of ["bilibili", "douyin"]) {
    await assert.rejects(exec(process.execPath, [cli, "samples", "capture", `fixture-${platform}`]), (err) => {
      assert.match(err.stdout + err.stderr, /这个平台的样本已经够了，不用再取/);
      return true;
    });
  }
  assert.equal(core.open().prepare("SELECT COUNT(*) AS n FROM collect_budget").get().n, 0);
});
