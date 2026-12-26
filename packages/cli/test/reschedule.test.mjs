// publish.reschedule 走真实的命令行和本机 HTTP（ACC-reschedule-01、05）：冲突明细和建议时间两边都看得到。
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

process.env.TZ = "Asia/Shanghai";
process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-reschedule-cli-"));

const core = await import("../../core/src/index.mjs");
const store = await import("../../core/src/store.mjs");
const { createCoreHandlers } = await import("../../core/src/handlers.mjs");
const { daemonSocketAddress, startDaemon } = await import("../../core/src/daemon.mjs");

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../src/hifabu.mjs", import.meta.url));
const DAY = 24 * 3600e3;
let daemon;
let socket;
let publishId;
let base;

before(async () => {
  socket = core.migrate().socket;
  const asset = join(process.env.HIFABU_HOME, "v.mp4");
  writeFileSync(asset, "fixture");
  const group = store.addGroup({ name: "改期组" });
  const { id: accountId } = store.addAccount({ platform: "bilibili", handle: "fixture", groupId: group.id });
  const handlers = createCoreHandlers({ adapters: [{ platform: "bilibili" }], log: () => {} });
  const work = store.createWork({ title: "作品", assetPath: asset });
  base = Math.floor(Date.now() / 60e3) * 60e3 + 30 * DAY;
  publishId = store.createPublish({ workId: work.id, accountId, scheduledAt: base }).id;
  // 目标那天同一时刻已经有一条，用来看冲突。
  const other = store.createWork({ title: "占位", assetPath: asset });
  store.createPublish({ workId: other.id, accountId, scheduledAt: base + DAY });
  daemon = await startDaemon({ handlers, runQueue: false, port: 0 });
});
after(() => daemon?.close());

const item = () => {
  const row = core.open().prepare("SELECT p.scheduled_at, p.state, c.rev FROM publish p LEFT JOIN cut c ON c.id = p.cut_id WHERE p.id = ?").get(publishId);
  return { publishId, at: row.scheduled_at, state: row.state, rev: row.rev ?? 0 };
};
const hifabu = (...args) => exec(process.execPath, [cli, "publish", "reschedule", ...args], { timeout: 30_000 });
const failed = async (...args) => {
  let out;
  await assert.rejects(hifabu(...args), (err) => {
    out = err;
    return err.code === 1;
  });
  return out;
};

const post = (body, origin) => new Promise((resolve, reject) => {
  const payload = JSON.stringify(body);
  const req = request({
    socketPath: daemonSocketAddress(socket),
    path: "/api/publishes/reschedule",
    method: "POST",
    headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload), ...(origin ? { "x-vk-origin": origin } : {}) },
  }, (res) => {
    let data = "";
    res.setEncoding("utf8");
    res.on("data", (chunk) => { data += chunk; });
    res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
  });
  req.on("error", reject);
  req.end(payload);
});

test("ACC-reschedule-05：HTTP 冲突带明细和建议时间", async () => {
  const { status, body } = await post({ requestId: "http-1", timeZone: "Asia/Shanghai", days: 1, items: [item()] }, "web");
  assert.equal(status, 400);
  assert.equal(body.error.code, "plan_min_gap");
  assert.deepEqual(body.error.conflicts.map((c) => [c.publishId, c.platform, c.code]), [[publishId, "bilibili", "plan_min_gap"]]);
  assert.deepEqual(body.error.suggestion, [{ publishId, to: base + DAY + 10 * 60e3 }]);
  assert.equal(body.error.suggestedAt, base + DAY + 10 * 60e3);
});

test("ACC-reschedule-01：HTTP 网页来源没带时区被拒绝", async () => {
  const { status, body } = await post({ requestId: "http-2", days: 2, items: [item()] }, "web");
  assert.equal(status, 400);
  assert.match(body.error.message, /时区/);
});

test("ACC-reschedule-05：命令行冲突明细和建议时间，JSON 和人读输出都有", async () => {
  const args = ["--items", JSON.stringify([item()]), "--days", "1", "--request-id", "cli-1"];
  const json = JSON.parse((await failed(...args)).stdout).error;
  assert.equal(json.code, "plan_min_gap");
  assert.equal(json.requestId, "cli-1");
  assert.equal(json.conflicts[0].publishId, publishId);
  assert.equal(json.suggestion[0].to, base + DAY + 10 * 60e3);
  const { stderr } = await failed(...args, "--human");
  assert.match(stderr, new RegExp(`B站 +${publishId}：和.*间隔 10 分钟`));
  assert.match(stderr, new RegExp(`建议 ${publishId} →`));
  assert.match(stderr, /请求编号：cli-1/);
});

test("ACC-reschedule-05：命令行改期、同编号重试、用返回的数据从文件撤销；每次都有审计", async () => {
  const args = ["--items", JSON.stringify([item()]), "--hours", "-2", "--request-id", "cli-2"];
  const moved = JSON.parse((await hifabu(...args)).stdout);
  assert.equal(moved.saved, true);
  assert.equal(item().at, base - 2 * 3600e3);
  assert.deepEqual(JSON.parse((await hifabu(...args)).stdout), moved);

  const file = join(process.env.HIFABU_HOME, "undo.json");
  writeFileSync(file, JSON.stringify(moved.undo));
  const undone = JSON.parse((await hifabu("--items", file)).stdout);
  assert.equal(undone.saved, true);
  assert.equal(item().at, base);

  // 没有移动：不记请求、不产生事件，审计照留。
  const count = (sql) => core.open().prepare(sql).get().n;
  const audits = () => count("SELECT COUNT(*) AS n FROM command_audit WHERE name = 'publish.reschedule' AND result = 'ok'");
  const events = () => count("SELECT COUNT(*) AS n FROM event");
  const [a, e] = [audits(), events()];
  assert.equal(JSON.parse((await hifabu("--items", JSON.stringify([item()]), "--days", "0")).stdout).saved, false);
  assert.deepEqual([audits() - a, events() - e], [1, 0]);
});
