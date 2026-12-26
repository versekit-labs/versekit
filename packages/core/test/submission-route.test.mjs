import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as core from "../src/index.mjs";
import { buildHandlers } from "../src/adapters.mjs";
import { resolveRoute } from "../src/network-route.mjs";
import { readSystemProxy } from "../src/system-proxy.mjs";
import { getPublishRow, publishSubmissionLedger, sweepStuckPublishesWithBrowser } from "../src/publish-flow.mjs";
import { createRunner, MAX_ATTEMPTS } from "../src/runner.mjs";
import { attachVersion } from "./fixtures/attach-version.mjs";

const posixOnly = process.platform === "win32" && "requires POSIX file ownership and permissions";
const noSystemProxy = await readSystemProxy({
  platform: "darwin", env: {}, run: async () => "<dictionary> {\nHTTPSEnable : 0\n}\n",
});
const selectRoute = ({ salt }, httpsProxy) => resolveRoute({
  env: httpsProxy ? { HTTPS_PROXY: httpsProxy } : {}, system: noSystemProxy, hosts: ["platform.test"], salt,
});
const result = { state: "published", id: "remote-id", url: "https://platform.test/video", visibility: "public" };

function setup(t, platform = "youtube") {
  const home = mkdtempSync(join(tmpdir(), "vk-submission-route-"));
  const previous = process.env.HIFABU_HOME;
  process.env.HIFABU_HOME = home;
  t.after(() => {
    core.close();
    if (previous === undefined) delete process.env.HIFABU_HOME;
    else process.env.HIFABU_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  core.migrate();
  const db = core.open();
  db.prepare("INSERT INTO account (id, platform, handle, created_at) VALUES ('account', ?, '@local', 1)").run(platform);
  db.exec(`
    INSERT INTO work (id, title, asset_path, created_at) VALUES ('work', 'Title', '/tmp/test.mp4', 1);
    INSERT INTO publish (id, work_id, account_id, state, mode, created_at, updated_at)
    VALUES ('publish', 'work', 'account', 'queued', 'auto', 1, 1);
  `);
  attachVersion(db, "publish");
  const runId = core.enqueue({ kind: "publish", targetType: "publish", targetId: "publish", lane: "account" });
  return { db, runId, ledger: publishSubmissionLedger(platform), file: join(core.paths().state, "route-salt") };
}

test("ACC-net-route-11 模拟海外适配器在不可逆操作前原子存线路与编号", { skip: posixOnly }, async (t) => {
  const { ledger } = setup(t);
  let submitted = 0;
  const handlers = buildHandlers([{ platform: "youtube", publish: "api", collect: "none", adapter: {
    publish({ publishId, beforeSubmit, route }) {
      assert.equal(ledger.read(publishId), null);
      const reservation = ledger.reserve(publishId, beforeSubmit, route);
      assert.equal(ledger.read(publishId).routeFingerprint, route.fingerprint);
      assert.ok(ledger.read(publishId).at > 0);
      submitted++;
      assert.ok(ledger.setPlatformId(publishId, reservation, result.id));
      return result;
    },
  } }], { resolveSubmissionRoute: (ctx) => selectRoute(ctx) });
  await createRunner({ handlers }).tick();
  assert.equal(submitted, 1);
  assert.equal(ledger.read("publish").platformId, result.id);
  assert.match(ledger.read("publish").routeFingerprint, /^[0-9a-f]{64}$/);
  assert.equal(getPublishRow("publish").state, "published");
});

for (const [name, opts] of [
  ["同指纹且有编号", { query: true, attempts: 0 }],
  ["不同指纹", { different: true, attempts: 1 }],
  ["旧记录缺指纹", { old: true, attempts: MAX_ATTEMPTS - 1 }],
  ["无编号", { noId: true, attempts: MAX_ATTEMPTS }],
  ["无查询接口", { noQuery: true, attempts: 1 }],
  ["盐丢失", { missingSalt: true, attempts: 0 }],
  ["B 站有编号仍不查", { platform: "bilibili", attempts: 1 }],
  ["legacy 无盐旧记录", { old: true, legacy: true, query: true, attempts: MAX_ATTEMPTS - 1 }],
]) {
  test(`ACC-net-route-11 重领已有记录：${name}`, { skip: !opts.legacy && posixOnly }, async (t) => {
    const platform = opts.platform ?? "youtube";
    const { db, file, ledger, runId } = setup(t, platform);
    const original = opts.old ? undefined : selectRoute({ salt: core.loadRouteSalt() }, "http://private-proxy.test:3333");
    const reservation = ledger.reserve("publish", undefined, original);
    if (!opts.noId) assert.ok(ledger.setPlatformId("publish", reservation, result.id));
    if (opts.missingSalt) unlinkSync(file);
    db.prepare("UPDATE run SET attempts=? WHERE id=?").run(opts.attempts, runId);
    let submitted = 0;
    let reads = 0;
    const handlers = buildHandlers([{ platform, publish: "api", collect: "none", adapter: {
      publish() { submitted++; return result; },
      ...(!opts.noQuery && { recoverSubmission({ route }) {
        reads++;
        assert.equal(route?.fingerprint, original?.fingerprint);
        return { status: "success", result };
      } }),
    } }], opts.legacy ? {} : {
      resolveSubmissionRoute: (ctx) => selectRoute(ctx, opts.different ? undefined : "http://private-proxy.test:3333"),
    });
    await createRunner({ handlers }).tick();
    assert.equal(submitted, 0);
    assert.equal(reads, opts.query ? 1 : 0);
    assert.equal(getPublishRow("publish").state, opts.query ? "published" : "notify_pending");
    assert.equal(getPublishRow("publish").error_code, opts.query ? null : "result_unconfirmed");
    const run = db.prepare("SELECT state, attempts FROM run WHERE id=?").get(runId);
    assert.equal(run.state, "done");
    assert.equal(run.attempts, opts.attempts);
    assert.equal(ledger.read("publish").routeFingerprint, original?.fingerprint);
    if (opts.query) assert.equal(ledger.read("publish").recoveryUntil, 0);
    if (opts.missingSalt || opts.legacy) assert.equal(existsSync(file), false);
  });
}

test("ACC-net-route-11 无活跃任务的清扫，从已提交记录只读核对", { skip: posixOnly }, async (t) => {
  const { db, ledger } = setup(t);
  db.exec("DELETE FROM run; UPDATE publish SET state='auto_running', updated_at=1 WHERE id='publish'");
  const route = selectRoute({ salt: core.loadRouteSalt() });
  const reservation = ledger.reserve("publish", undefined, route);
  ledger.setPlatformId("publish", reservation, result.id);
  let reads = 0;
  const handlers = buildHandlers([{ platform: "youtube", publish: "api", collect: "none", adapter: {
    publish() { assert.fail("unexpected submission"); },
    recoverSubmission() { reads++; return { status: "success", result }; },
  } }], { resolveSubmissionRoute: (ctx) => selectRoute(ctx) });
  await sweepStuckPublishesWithBrowser({ ...handlers, now: 2000, timeoutMs: 1000 });
  assert.equal(reads, 1);
  assert.equal(getPublishRow("publish").state, "published");
});

for (const kind of ["盐缺失", "代理含凭证", "系统 PAC", "解析器异常"]) {
  test(`ACC-net-route-13 新提交${kind}时先停止，错误和账本不泄露线路信息`, { skip: posixOnly }, async (t) => {
    const { db, file, ledger } = setup(t);
    core.loadRouteSalt();
    if (kind === "盐缺失") unlinkSync(file);
    const sensitive = ["fake-password", "fake-pac-token", "private-proxy.test", "27773"];
    const system = await readSystemProxy({
      platform: "darwin", env: {},
      run: async () => "<dictionary> {\nProxyAutoConfigEnable : 1\nProxyAutoConfigURLString : http://private-proxy.test:27773/fake-pac-token\n}\n",
    });
    const lines = [];
    let routeReads = 0;
    let publishes = 0;
    const handlers = buildHandlers([{ platform: "youtube", publish: "api", collect: "none", adapter: {
      publish() { publishes++; return result; },
    } }], {
      log: (line) => lines.push(line),
      resolveSubmissionRoute(ctx) {
        routeReads++;
        if (kind === "代理含凭证") return selectRoute(ctx, "http://user:fake-password@private-proxy.test:27773");
        if (kind === "系统 PAC") return resolveRoute({ env: {}, system, hosts: ["platform.test"], salt: ctx.salt });
        throw new Error(sensitive.join(" "), { cause: { sensitive } });
      },
    });
    const outcome = await handlers.publish({ target_id: "publish" });
    assert.equal(outcome.error, "route_unknown");
    assert.equal(publishes, 0);
    assert.equal(routeReads, kind === "盐缺失" ? 0 : 1);
    assert.equal(ledger.read("publish"), null);
    assert.equal(getPublishRow("publish").state, "failed");
    assert.ok(db.prepare("SELECT 1 FROM event WHERE publish_id='publish' AND payload_json LIKE '%route_unknown%'").get());
    assert.ok(lines.some((line) => line.includes("route_unknown")));
    const stored = JSON.stringify([outcome, lines, getPublishRow("publish"), db.prepare("SELECT * FROM event").all(), db.prepare("SELECT * FROM meta").all()]);
    for (const secret of sensitive) assert.ok(!stored.includes(secret));
  });
}

test("ACC-net-route-13 海外提交占位写入失败时，错误字段、账本、事件和日志均脱敏", { skip: posixOnly }, async (t) => {
  const { db, ledger, runId } = setup(t);
  const sensitive = ["fake-user", "fake-password", "fake-pac-token", "private-proxy.test", "27773"];
  db.exec(`CREATE TEMP TRIGGER fail_ledger BEFORE INSERT ON meta
    WHEN NEW.key = 'publish.submission.youtube.publish'
    BEGIN SELECT RAISE(ABORT, 'http://fake-user:fake-password@private-proxy.test:27773/fake-pac-token'); END`);

  let submits = 0;
  const lines = [];
  const log = (line) => lines.push(line);
  const handlers = buildHandlers([{ platform: "youtube", publish: "api", collect: "none", adapter: {
    publish({ publishId, beforeSubmit, route }) {
      ledger.reserve(publishId, beforeSubmit, route);
      submits++;
      return result;
    },
  } }], { resolveSubmissionRoute: (ctx) => selectRoute(ctx), log });

  await assert.rejects(handlers.publish({ target_id: "publish" }), (err) => {
    assert.equal(err.code, "unknown");
    assert.match(err.detail, /投稿记录无法写入/);
    assert.equal(err.cause, undefined);
    const own = JSON.stringify(Object.getOwnPropertyDescriptors(err));
    for (const secret of sensitive) assert.ok(!own.includes(secret));
    return true;
  });

  await createRunner({ handlers, log }).tick();
  assert.equal(submits, 0);
  assert.equal(ledger.read("publish"), null);
  assert.match(getPublishRow("publish").error_message, /投稿记录无法写入/);
  const run = db.prepare("SELECT * FROM run WHERE id=?").get(runId);
  assert.equal(run.attempts, 1);
  assert.equal(run.state, "queued");
  assert.ok(lines.some((line) => line.includes("投稿记录无法写入")));
  const events = db.prepare("SELECT * FROM event").all();
  assert.ok(events.some(({ type, payload_json }) => type === "publish.attempt_failed" && payload_json.includes("投稿记录无法写入")));
  const stored = JSON.stringify([getPublishRow("publish"), run, events, db.prepare("SELECT * FROM meta").all(), lines]);
  for (const secret of sensitive) assert.ok(!stored.includes(secret));
});

test("海外 legacy 保留占位写入失败时的适配器接口", (t) => {
  const { db, ledger } = setup(t);
  db.exec(`CREATE TEMP TRIGGER fail_legacy_ledger BEFORE INSERT ON meta
    WHEN NEW.key = 'publish.submission.youtube.publish'
    BEGIN SELECT RAISE(ABORT, 'ledger unavailable'); END`);
  assert.throws(() => ledger.reserve("publish"), /ledger unavailable/);
  assert.equal(ledger.read("publish"), null);
});
