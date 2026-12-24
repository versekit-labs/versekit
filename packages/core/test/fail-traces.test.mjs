import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const home = mkdtempSync(join(tmpdir(), "vk-fail-traces-"));
process.env.HIFABU_HOME = home;
const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const { createDispatcher, offlineHandlers, startDaemon } = await import("../src/daemon.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { handleCardEvent } = await import("../src/notify.mjs");
const { buildEditCard, callbackValues } = await import("../src/cards.mjs");
const { createRelayServer, hashFile, pushDelivery } = await import("../../relay/src/index.mjs");
const { updateConfig } = await import("../src/config.mjs");
const cli = fileURLToPath(new URL("../../cli/src/vk.mjs", import.meta.url));
const runCli = promisify(execFile);

const log = [];
const handlers = offlineHandlers(createCoreHandlers({ offline: true }));
const dispatch = createDispatcher({ handlers, offline: true, log: (line) => log.push(line) });
const server = createServer((req, res) => void dispatch(req, res));
const asset = join(home, "clip.mp4");
let base, workId, cutId, versionId, accountId;

before(async () => {
  core.migrate();
  writeFileSync(asset, "offline fixture");
  workId = store.upsertWork({ title: "演示作品", cuts: [{ title: "短片", versions: [{ language: "zh", asset }] }] }).id;
  ({ cutId, versionId } = core.open().prepare(
    "SELECT c.id AS cutId, v.id AS versionId FROM cut c JOIN cut_version v ON v.cut_id = c.id WHERE c.work_id = ?",
  ).get(workId));
  const groupId = store.addGroup({ name: "演示组" }).id;
  accountId = store.addAccount({ groupId, platform: "bilibili", handle: "@demo" }).id;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  core.close();
  rmSync(home, { recursive: true, force: true });
});

async function request(path, body, origin = "web") {
  const options = { headers: { "x-vk-origin": origin, "content-type": "application/json" } };
  if (body !== undefined) Object.assign(options, { method: "POST", body: JSON.stringify(body) });
  const response = await fetch(base + path, options);
  return { status: response.status, body: await response.json() };
}

function traces(operation, error_code) {
  return core.open().prepare("SELECT payload_json FROM event WHERE type = 'operation.failed'").all()
    .map(({ payload_json }) => JSON.parse(payload_json))
    .filter((event) => event.operation === operation && event.error_code === error_code);
}

async function expectFailure(path, body, operation, code, reason, status = 400) {
  const response = await request(path, body);
  assert.equal(response.status, status);
  assert.equal(response.body.error.error_code, code);
  assert.match(response.body.error.message, reason);
  const events = traces(operation, code);
  assert.ok(events.length, `${operation} did not leave an event`);
  assert.match(events.at(-1).message, reason);
  return response.body.error;
}

test("网页拒绝过期的编辑，保留专用码和原因，事件不含提交的文案", async () => {
  const title = "未保存的私密文字";
  const error = await expectFailure(`/api/cuts/${cutId}/edit`, { rev: 999, generic: { title } },
    "cut.edit", "E_REV_CONFLICT", /刚在别处改过/);
  assert.equal(error.code, "E_REV_CONFLICT");
  const cliError = (await request(`/api/cuts/${cutId}/edit`, { rev: 999, generic: { title } }, "cli")).body.error;
  assert.equal(cliError.message, error.message);
  assert.equal(cliError.code, error.code);
  assert.equal(cliError.error_code, error.error_code);
  assert.equal(traces("cut.edit", "E_REV_CONFLICT")[0].cutId, cutId);
  assert.doesNotMatch(JSON.stringify(traces("cut.edit", "E_REV_CONFLICT")), new RegExp(title));
});

test("飞书改单格式被拒，原表单说明原因，事件不含表单输入", async () => {
  const publishId = store.createPublish({ workId, cutId, accountId, scheduledAt: Date.now() + 3_600_000 }).id;
  const rows = [{ publishId, platform: "bilibili", title: "原来的标题" }];
  const card = buildEditCard({ cut: { id: cutId, title: "短片" }, rows });
  const action = callbackValues(card).find((value) => value.cmd === "publish.edit");
  let updated;
  const form = { title_bilibili: "", at_bilibili: "不应进入事件的时间输入" };
  const result = await handleCardEvent({
    evt: { action_value: action, operator_id: "demo", message_id: "demo-card", form_value: form },
    binding: { external_user_id: "demo" }, handlers,
    channel: { channel: "feishu", async updateCard({ card }) { updated = card; } },
  });
  assert.equal(result.error_code, "edit_form_invalid");
  assert.match(result.message, /标题不能为空/);
  assert.match(JSON.stringify(updated), /时间.*格式不对/);
  const [event] = traces("publish.edit.form", "edit_form_invalid");
  assert.equal(event.cutId, cutId);
  assert.equal(event.workId, workId);
  assert.match(event.message, /标题或时间格式有误/);
  assert.doesNotMatch(JSON.stringify(event), /不应进入事件的时间输入/);
});

test("日历参数和查询失败都有原因，重复读取只记一条事件", async () => {
  await expectFailure("/api/publishes?from=坏&to=100", undefined, "publish.list", "calendar_invalid_range", /有效的开始和结束日期/);
  await expectFailure("/api/publishes?from=100&to=99", undefined, "publish.list", "calendar_invalid_range", /晚于/);
  const rejected = await request("/api/publishes?from=50", undefined, "cli");
  assert.match(rejected.body.error.message, /要同时给开始和结束日期/);
  assert.equal(rejected.body.error.error_code, "calendar_invalid_range");
  assert.match(rejected.body.error.hint, /publish list/);
  const conn = core.open();
  const daemon = await startDaemon({ offline: true, port: 0, handlers, log: (line) => log.push(line) });
  const before = Math.floor(Date.now() / 60_000);
  try {
    conn.exec("DROP INDEX idx_publish_effective_at");
    await assert.rejects(
      runCli(process.execPath, [cli, "publish", "list", "--from", "2026-11-16", "--to", "2026-11-22", "--json"], { timeout: 10_000 }),
      (err) => {
        assert.equal(err.code, 1);
        const result = JSON.parse(err.stdout);
        assert.equal(result.ok, false);
        assert.equal(result.error.code, "ERR_SQLITE_ERROR");
        assert.equal(result.error.error_code, "calendar_read_failed");
        assert.match(result.error.message, /暂时读不到日历里的发布记录/);
        assert.deepEqual(traces("publish.list", "calendar_read_failed"), [{
          operation: "publish.list", error_code: "calendar_read_failed", message: result.error.message,
        }]);
        return true;
      },
    );
    for (let i = 0; i < 4; i++) {
      await expectFailure("/api/publishes?from=50&to=100", undefined, "publish.list", "calendar_read_failed", /读不到日历里的发布记录/);
    }
    assert.ok(traces("publish.list", "calendar_read_failed").length <= Math.floor(Date.now() / 60_000) - before + 1);
  } finally {
    await daemon.close();
    core.migrate();
  }
});

test("其他有失败留痕的命令遇到系统错误时，CLI 也拿到专用错误码和人话", async () => {
  const conn = core.open();
  conn.exec("ALTER TABLE publish RENAME COLUMN external_url TO unavailable");
  try {
    const { status, body } = await request("/api/stats/works", undefined, "cli");
    assert.equal(status, 400);
    assert.equal(body.error.code, "ERR_SQLITE_ERROR");
    assert.equal(body.error.error_code, "stats_works_failed");
    assert.match(body.error.message, /读不到作品的统计数据/);
    assert.equal(traces("stats.works", "stats_works_failed").at(-1).message, body.error.message);
    assert.ok(log.some((line) => line.includes("stats.works") && line.includes("external_url")));
  } finally {
    conn.exec("ALTER TABLE publish RENAME COLUMN unavailable TO external_url");
  }
});

test("断开传片服务和取消登录被拒都留下原因", async () => {
  await expectFailure("/api/relay/disconnect", {}, "relay.disconnect", "relay_not_connected", /没有连接传片服务/);
  await expectFailure(`/api/accounts/${accountId}/login/cancel`, {}, "account.login.cancel", "login_cancel_failed", /处于离线模式/);
});

test("数据页各主请求和封面列表返回错误原因，重复读取限频", async () => {
  const cases = [
    ["/api/stats/works?range=invalid", "stats.works", "stats_works_failed", /作品的统计数据/],
    ["/api/stats/posts?days=0", "stats.posts", "stats_posts_failed", /各平台的作品数据/],
    ["/api/stats/daily?group=missing", "stats.daily", "stats_daily_failed", /按天的统计数据/],
    ["/api/collect/status?group=missing", "collect.status", "collect_status_failed", /账号的采集状态/],
    ["/api/works?group=missing", "work.list", "work_list_failed", /作品列表和封面/],
  ];
  for (const [url, operation, code, reason] of cases) {
    const before = Math.floor(Date.now() / 60_000);
    await expectFailure(url, undefined, operation, code, reason);
    await expectFailure(url, undefined, operation, code, reason);
    assert.ok(traces(operation, code).length <= Math.floor(Date.now() / 60_000) - before + 1);
  }
});

test("封面文件不存在或格式不对时拒绝入库，事件不含路径", async () => {
  for (const file of ["missing.png", "clip.mp4"]) {
    const cover = join(home, file);
    const body = { title: "封面有问题", cuts: [{ title: "短片", cover, versions: [{ language: "zh", asset }] }] };
    await expectFailure("/api/works", body, "work.add", "cover_ingest_failed", /封面.*(不对|还在)/);
  }
  assert.equal(traces("work.add", "cover_ingest_failed").length, 2);
  assert.ok(traces("work.add", "cover_ingest_failed").every(({ message }) => !message.includes(home)));
  assert.equal(core.open().prepare("SELECT COUNT(*) AS n FROM work WHERE title = '封面有问题'").get().n, 0);
});

test("投递清单引用的封面没有收到时拒绝入库，并把原因记入投递事件", async () => {
  const relay = createRelayServer({ dataDir: join(home, "relay"), pushToken: "local-push", pullToken: "local-pull" });
  const url = `http://127.0.0.1:${await relay.listen({ port: 0 })}`;
  try {
    updateConfig({ relay: { url, pull_token: "local-pull" } });
    const file = { path: asset, name: "clip.mp4", sha256: await hashFile(asset), size: statSync(asset).size };
    const manifest = {
      title: "缺封面的投递",
      cuts: [{ title: "短片", cover: `blob:${"0".repeat(64)}`, versions: [{ language: "zh", asset: `blob:${file.sha256}` }] }],
    };
    const { id } = await pushDelivery({ url, token: "local-push", group: "演示组", manifest, files: [file] });
    const result = await handlers["relay.pull"]();
    assert.match(result.failed.find((entry) => entry.id === id).reason, /封面图片没有收到/);
    const failed = store.getRelayDelivery(id);
    assert.equal(failed.errorCode, "cover_ingest_failed");
    assert.match(failed.reason, /封面图片没有收到/);
    const event = store.listEvents().find((e) => e.type === "delivery.failed" && e.payload.id === id);
    assert.equal(event.payload.error_code, failed.errorCode);
    assert.equal(event.payload.message, failed.reason);
  } finally {
    updateConfig({ relay: { url: null, pull_token: null } });
    await relay.close();
  }
});

test("/media 无封面是 404，查询故障是 500 且限频，库打不开时保留原错误并写日志", async () => {
  const url = `/media/${versionId}?cover=1`;
  const missing = await request(url);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, "not_found");
  assert.equal(traces("media.cover", "media_lookup_failed").length, 0);
  const db = core.open();
  const before = Math.floor(Date.now() / 60_000);
  db.exec("ALTER TABLE cut_version RENAME COLUMN asset_path TO unavailable");
  try {
    for (let i = 0; i < 3; i++) {
      await expectFailure(url, undefined, "media.cover", "media_lookup_failed", /读不到作品库/, 500);
    }
    assert.ok(traces("media.cover", "media_lookup_failed").length <= Math.floor(Date.now() / 60_000) - before + 1);
  } finally {
    db.exec("ALTER TABLE cut_version RENAME COLUMN unavailable TO asset_path");
  }

  core.close();
  const broken = join(home, "broken");
  writeFileSync(broken, "not a directory");
  process.env.HIFABU_HOME = broken;
  try {
    const response = await request(url);
    assert.equal(response.status, 500);
    assert.equal(response.body.error.error_code, "media_lookup_failed");
    assert.match(response.body.error.message, /读不到作品库/);
    assert.ok(log.some((line) => line.includes("无法保存失败事件") && line.includes("media_lookup_failed")));
  } finally {
    process.env.HIFABU_HOME = home;
  }
});
