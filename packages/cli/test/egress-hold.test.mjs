import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createDispatcher, daemonSocketAddress, offlineHandlers } from "../../core/src/daemon.mjs";
import { recordProbe } from "../../core/src/egress.mjs";
import { createCoreHandlers } from "../../core/src/handlers.mjs";
import { close, migrate, open } from "../../core/src/index.mjs";
import { getEgressBaselines } from "../../core/src/store.mjs";

const cli = fileURLToPath(new URL("../src/hifabu.mjs", import.meta.url));
const exec = promisify(execFile);

test("ACC-egress-hold-02/03 CLI 报告未知位置，ACC-egress-auto-03 确认码预览和提交", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "vk-egress-cli-"));
  const originalHome = process.env.HIFABU_HOME;
  process.env.HIFABU_HOME = home;
  const daemon = createServer(createDispatcher({ handlers: offlineHandlers(createCoreHandlers({ adapters: [] })), offline: true }));
  t.after(async () => {
    await new Promise((resolve) => daemon.close(resolve));
    close();
    if (originalHome === undefined) delete process.env.HIFABU_HOME;
    else process.env.HIFABU_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  const { socket, state } = migrate();
  const db = open();
  db.prepare("INSERT INTO account_group (id, name, created_at) VALUES ('g1','演示组',1)").run();
  const add = db.prepare("INSERT INTO account (id, platform, handle, group_id, created_at) VALUES (?, ?, ?, 'g1', 1)");
  add.run("cn-account", "douyin", "cn");
  add.run("intl-account", "tiktok", "intl");
  const cn = { key: "cn", label: "国内平台看到", countryCode: "CN", country: "中国" };
  const intl = { key: "intl", label: "海外平台看到", countryCode: "US", country: "美国" };
  recordProbe({ at: 1, lines: [cn, intl] });
  const changed = { countryCode: "JP", country: "日本" };
  recordProbe({ at: 2, lines: [{ ...cn, ...changed }, { ...intl, ...changed }] });
  recordProbe({ at: 3, lines: [{ key: "cn", label: cn.label, error: "探测超时", code: "probe_timeout" }, { ...intl, ...changed }] });

  daemon.listen(daemonSocketAddress(socket));
  await once(daemon, "listening");
  writeFileSync(join(state, "daemon.json"), JSON.stringify({ socket, pid: process.pid, offline: true }));
  const run = (...args) => exec(process.execPath, [cli, "egress", ...args, "--group", "g1"], { timeout: 10_000 });
  const human = await run("status", "--human");
  assert.match(human.stdout, /暂停发布：.*平时 中国，现在查不到，上次测到 日本/);
  assert.match(human.stdout, /这次没查到位置，先继续暂停/);
  assert.doesNotMatch(human.stdout, /不会因为位置暂停发布|已恢复/);
  const data = JSON.parse((await run("status")).stdout);
  assert.equal(data.pausedCount, 2);
  const held = data.paused.find((row) => row.accountId === "cn-account");
  assert.equal(held.now, null);
  assert.equal(held.lastKnown.country, "JP");
  assert.equal(held.baseline.country, "CN");
  const preview = JSON.parse((await run("accept", "--yes")).stdout);
  assert.equal(preview.confirmation.code, null);
  assert.equal(preview.confirmation.accounts.length, 2);
  const selected = ["--account", "intl-account"];
  const result = JSON.parse((await run("accept", ...selected)).stdout);
  assert.deepEqual(Object.keys(result), ["confirmation"]);
  const { confirmation } = result;
  assert.match(confirmation.code, /^eg1_[A-Za-z0-9_-]+$/);
  assert.deepEqual(confirmation.accounts.map((a) => a.accountId), ["intl-account"]);
  const selectedHuman = (await run("accept", ...selected, "--yes", "--human")).stdout;
  assert.match(selectedHuman, /确认码：/);
  assert.doesNotMatch(selectedHuman, /抖音|douyin|国内平台看到|位置库/);
  assert.equal(getEgressBaselines()["intl-account"].country, "US");

  const confirm = () => run("accept", ...selected, "--yes", "--code", confirmation.code);
  assert.deepEqual(JSON.parse((await confirm()).stdout).accepted, ["intl-account"]);
  assert.equal(getEgressBaselines()["intl-account"].country, "JP");
  await assert.rejects(confirm(), (error) => {
    assert.equal(JSON.parse(error.stdout).error.code, "egress_accept_stale");
    return true;
  });
});
