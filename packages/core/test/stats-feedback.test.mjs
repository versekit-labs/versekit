import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";

const home = mkdtempSync(join(tmpdir(), "hf-feedback-"));
process.env.HIFABU_HOME = home;
process.env.VK_HOME = home;
const { close, migrate, open } = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { formatFeedback } = await import("../src/stats-feedback.mjs");
const { readDaemonReady } = await import("../src/daemon.mjs");

const exec = promisify(execFile);
const vk = fileURLToPath(new URL("../../cli/src/hifabu.mjs", import.meta.url));
const day = 86_400_000;

test.after(() => {
  close();
  rmSync(home, { recursive: true, force: true });
});

test("ACC-data-06b: the full version answers stats.feedback from the local library", () => {
  migrate();
  const group = store.addGroup({ name: "示例" });
  const accountId = "acc_demo";
  const now = Date.now();
  open().prepare("INSERT INTO account (id, platform, handle, state, created_at, group_id) VALUES (?,?,?,?,?,?)")
    .run(accountId, "bilibili", "demo", "expired", now, group.id);
  store.recordListPage(accountId, [
    { externalId: "BV1111111111", title: "历史作品", publishedAt: now - 5 * day, source: "api", metrics: { play: 200, fav: 8, fans_delta: 3 } },
    { externalId: "BV2222222222", title: "太早的", publishedAt: now - 200 * day, source: "api", metrics: { play: 9 } },
  ], { capturedAt: now });
  const handlers = createCoreHandlers();

  const own = handlers["stats.feedback"]({});
  assert.deepEqual(own.episodes, [], "without a group only works sent through Hifabu are listed");

  const all = handlers["stats.feedback"]({ group: "示例", detail: true });
  assert.deepEqual(all.episodes.map(({ title, play, fav_rate }) => [title, play, fav_rate]), [["历史作品", 200, 0.04]]);
  assert.deepEqual(all.accounts.map(({ state, lastCollectedAt }) => [state, lastCollectedAt]), [["auth_expired", now]]);
  const lines = formatFeedback(all).join("\n");
  assert.match(lines, /本机还没有采集逐秒留存/);
  assert.match(lines, /B 站数据停在 .*（登录过期）/);
  assert.throws(() => handlers["stats.feedback"]({ sort: "like" }), { code: "invalid_args" });
});

test("ACC-data-06b: hifabu stats feedback prints the table and --json returns full records", async (t) => {
  const env = { ...process.env };
  const run = async (...args) => (await exec(process.execPath, [vk, ...args], { env })).stdout;
  // 命令行会自己拉起守护进程；这里先起离线的那个，免得它连外网。
  const daemon = spawn(process.execPath, [vk, "serve", "--offline", "--port", "0"], { env, stdio: "ignore" });
  const exited = once(daemon, "exit");
  t.after(async () => {
    daemon.kill("SIGTERM");
    await exited;
  });
  for (let i = 0; !readDaemonReady(); i++) {
    assert.ok(i < 300, "offline daemon did not start");
    await wait(50);
  }
  const table = await run("stats", "feedback", "--group", "示例", "--sort", "play", "--top", "1");
  assert.match(table, /按 play 排的前 1[\s\S]*\| 历史作品 \|/);
  const data = JSON.parse(await run("stats", "feedback", "--group", "示例", "--json"));
  assert.equal(data.episodes[0].posts[0].externalId, "BV1111111111");
});
