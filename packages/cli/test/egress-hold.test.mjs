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

test("ACC-egress-hold-02/03 CLI 报告未知位置但继续暂停，整组 --yes 也不接受", async (t) => {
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
  await assert.rejects(run("accept", "--yes"), (error) => {
    const detail = JSON.parse(error.stdout).error;
    assert.equal(detail.code, "egress_accept_location_unknown");
    assert.match(detail.message, /查到当前位置后才能确认用新位置/);
    return true;
  });
  assert.equal(getEgressBaselines()["intl-account"].country, "US");
});
