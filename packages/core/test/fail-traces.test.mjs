import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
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
const { recordOperationFailure } = await import("../src/events.mjs");
const { createRelayServer, hashFile, pushDelivery } = await import("../../relay/src/index.mjs");
const { readConfig, updateConfig } = await import("../src/config.mjs");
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

function failureRows(operation, error_code) {
  return core.open().prepare("SELECT payload_json, created_at FROM event WHERE type = 'operation.failed' ORDER BY rowid").all()
    .map(({ payload_json, created_at }) => ({ payload: JSON.parse(payload_json), created_at }))
    .filter(({ payload }) => payload.operation === operation && (error_code == null || payload.error_code === error_code));
}

function traces(operation, error_code) {
  return failureRows(operation, error_code).map(({ payload }) => payload);
}

function obstructDatabase() {
  const { db } = core.paths();
  const backup = `${db}.good`;
  core.close();
  renameSync(db, backup);
  mkdirSync(db);
  return () => {
    core.close();
    rmdirSync(db);
    renameSync(backup, db);
  };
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

test("/media 无封面是 404，查询故障是 500 且限频", async () => {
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

});

test("/media 开库失败返回 500，恢复后一次 404 补写一条原时刻的事件", async (t) => {
  const started = Date.UTC(2026, 10, 22, 12, 0, 1);
  t.mock.timers.enable({ apis: ["Date"], now: started });
  const url = "/media/acceptance?cover=1";
  const restore = obstructDatabase();
  let reason;
  try {
    for (let i = 0; i < 3; i++) {
      t.mock.timers.setTime(started + i * 1000);
      const response = await request(url);
      assert.equal(response.status, 500);
      assert.equal(response.body.error.error_code, "media_lookup_failed");
      reason = response.body.error.message;
      assert.match(reason, /读不到作品库/);
    }
    assert.ok(log.some((line) => line.includes("无法保存失败事件") && line.includes("media_lookup_failed")));
  } finally {
    restore();
  }
  assert.equal(failureRows("media.cover", "media_lookup_failed").filter((row) => row.created_at === started).length, 0);
  t.mock.timers.setTime(started + 120_000);
  assert.equal((await request(url)).status, 404);
  assert.equal((await request(url)).status, 404);
  const recovered = failureRows("media.cover", "media_lookup_failed").filter((row) => row.created_at >= started && row.created_at <= started + 120_000);
  assert.deepEqual(recovered, [{
    payload: { operation: "media.cover", error_code: "media_lookup_failed", message: reason },
    created_at: started,
  }]);
});

test("守护进程心跳在没有后续请求时补写，成功的普通 emit 仍用当前时间", async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now });
  const daemon = await startDaemon({ offline: true, port: 0, handlers, log: (line) => log.push(line) });
  try {
    const restore = obstructDatabase();
    try {
      const response = await fetch(`http://127.0.0.1:${daemon.port}/media/timer`);
      assert.equal(response.status, 500);
      await response.json();
      t.mock.timers.tick(30_000);
    } finally {
      restore();
    }
    assert.equal(failureRows("media.asset", "media_lookup_failed").length, 0);
    t.mock.timers.tick(30_000);
    assert.equal(failureRows("media.asset", "media_lookup_failed").at(-1).created_at, now);
    const id = core.emit({ type: "operation.failed", payload: { operation: "test.current_time" } });
    assert.equal(core.open().prepare("SELECT created_at FROM event WHERE id = ?").get(id).created_at, now + 60_000);
  } finally {
    await daemon.close();
  }
});

test("恢复时已有去重键视为补写成功", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 10, 22, 12, 0, 1) });
  const data = { operation: "test.already_recorded", error_code: "sample", message: "同一个失败", repeated: true };
  recordOperationFailure(data);
  const restore = obstructDatabase();
  try {
    recordOperationFailure(data);
  } finally {
    restore();
  }
  assert.equal((await request("/api/works")).status, 200);
  assert.equal(failureRows(data.operation).length, 1);
  core.open().prepare("DELETE FROM event WHERE json_extract(payload_json, '$.operation') = ?").run(data.operation);
  assert.equal((await request("/api/works")).status, 200);
  assert.equal(failureRows(data.operation).length, 0, "重复键已从待补列表移除");
});

test("内存待补列表最多保留 100 条并记录丢弃最早一条", async () => {
  const restore = obstructDatabase();
  const overflowLog = [];
  try {
    for (let i = 0; i <= 100; i++) {
      recordOperationFailure({
        operation: "test.capacity", error_code: "sample", message: "测试失败",
        refs: { cutId: `cut_${i}` }, repeated: true, log: (line) => overflowLog.push(line),
      });
    }
  } finally {
    restore();
  }
  assert.equal(overflowLog.filter((line) => line.includes("待补列表已满") && line.includes("移除最早一条")).length, 1);
  assert.equal((await request("/api/works")).status, 200);
  const rows = traces("test.capacity");
  assert.equal(rows.length, 100);
  assert.equal(rows[0].cutId, "cut_1");
  assert.equal(rows.at(-1).cutId, "cut_100");
});

test("库打不开时，各命令和飞书改单入口的失败事件在库恢复后补写", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 120_000 });
  const publishId = core.open().prepare("SELECT id FROM publish WHERE cut_id = ?").get(cutId).id;
  const cut = { id: cutId, title: "短片" };
  const action = callbackValues(buildEditCard({ cut, rows: [{ publishId, platform: "bilibili", title: "原来的标题" }] }))
    .find((value) => value.cmd === "publish.edit");
  const cover = join(home, "cover.png");
  writeFileSync(cover, "offline cover fixture");
  const relay = { url: "http://127.0.0.1:9", pull_token: "local-pull" };
  updateConfig({ relay });
  const cases = [
    [`/api/cuts/${cutId}/edit`, { rev: 999, generic: { title: "新标题" } }, "cut.edit", "cut_edit_failed"],
    [`/api/publishes/${publishId}/edit`, { title: "新标题" }, "publish.edit", "publish_edit_failed"],
    ["/api/publishes/approve", { cutId, when: "now" }, "publish.approve", "publish_approve_failed"],
    ["/api/publishes?from=50&to=100", undefined, "publish.list", "calendar_read_failed"],
    ["/api/relay/pull", {}, "relay.pull", "relay_pull_failed"],
    ["/api/relay/disconnect", {}, "relay.disconnect", "relay_disconnect_failed"],
    ["/api/stats/works", undefined, "stats.works", "stats_works_failed"],
    ["/api/stats/posts", undefined, "stats.posts", "stats_posts_failed"],
    ["/api/stats/daily", undefined, "stats.daily", "stats_daily_failed"],
    ["/api/collect/status", undefined, "collect.status", "collect_status_failed"],
    ["/api/works", undefined, "work.list", "work_list_failed"],
    ["/api/works", { title: "短片", cuts: [{ title: "短片", cover, versions: [{ language: "zh", asset }] }] }, "work.add", "work_ingest_failed"],
    [`/api/accounts/${accountId}/login/cancel`, {}, "account.login.cancel", "login_cancel_failed"],
  ];
  const previous = cases.map(([, , operation, code]) => failureRows(operation, code).length);
  const messages = [];
  const restore = obstructDatabase();
  try {
    for (const [path, body, , code] of cases) {
      const failed = await request(path, body);
      assert.equal(failed.status, 400, path);
      assert.equal(failed.body.error.error_code, code, path);
      assert.match(failed.body.error.message, /[\u4e00-\u9fff]/);
      messages.push(failed.body.error.message);
    }
    assert.equal(readConfig().relay.url, relay.url, "库不可用时仍可在恢复后重新断开");
    const failCard = (auth) => handleCardEvent({
      evt: { action_value: action, operator_id: "demo", message_id: "demo-card", form_value: { title_bilibili: "新标题" } },
      handlers, ...auth, log: (line) => log.push(line),
      channel: { channel: "feishu", async updateCard() { assert.fail("不可用时卡片应保留"); } },
    });
    for (const auth of [{ readBinding: () => store.getBinding("feishu") }, { binding: { external_user_id: "demo" } }]) {
      const result = await failCard(auth);
      assert.equal(result.error_code, "edit_form_storage_unavailable");
      assert.match(result.message, /暂时读不到作品资料/);
    }
  } finally {
    restore();
    updateConfig({ relay: { url: null, pull_token: null } });
  }
  assert.equal((await request("/api/works")).status, 200);
  for (const [i, [, , operation, code]] of cases.entries()) {
    const rows = failureRows(operation, code);
    assert.equal(rows.length, previous[i] + 1, operation);
    assert.equal(rows.at(-1).payload.message, messages[i], operation);
  }
  const edits = traces("publish.edit.form", "edit_form_storage_unavailable");
  assert.equal(edits.length, 2);
  assert.equal(edits[0].cutId, undefined, "配对未验证时不能信任卡片里的引用");
  assert.equal(edits[1].cutId, cutId);
});
