// The end-to-end loop of v0.1, without a platform: a real daemon, the real runner, the real B站
// adapter, and a fake biliup that prints a BV id. This is the smallest proof that "one asset goes
// out on one platform and the database ends up telling the truth" actually holds as wired.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const posixOnly = process.platform === "win32" && "requires a POSIX shebang biliup fixture";

const HOME = mkdtempSync(join(tmpdir(), "vk-e2e-"));
process.env.HIFABU_HOME = HOME;

const core = await import("../../core/src/index.mjs");
const { loadAdapters, buildHandlers } = await import("../../core/src/adapters.mjs");
const { createCoreHandlers } = await import("../../core/src/handlers.mjs");
const { startDaemon } = await import("../../core/src/daemon.mjs");
const store = await import("../../core/src/store.mjs");
const { nextCollectBudgetWindow } = store;
const { sweepAccountLists } = await import("../../core/src/scheduler.mjs");

const db = () => core.open();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let groupSeq = 0;
const newGroup = () => store.addGroup({ name: `E2E 组 ${++groupSeq}` }).id;

function fakeBiliup({ style = "ok" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "vk-fake-biliup-"));
  const bin = join(dir, "biliup");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(process.env.FAKE_BILIUP_LOG, process.argv.slice(2).join(" ") + "\\n");
if (process.argv[4] === "renew" && process.env.FAKE_BILIUP_STYLE === "auth") {
  console.log("更新cookie");
  console.error('Error: {"code":-400,"message":"invalid token"}');
  process.exit(1);
}
if (process.argv[4] === "upload") {
  console.log('2026-12-25 12:34:56  INFO biliup::uploader::bilibili: ResponseData { code: 0, data: Some(Object {"bvid": String("BV1yy411c7mF")}), message: "0", ttl: Some(1) }');
  console.log("APP接口投稿成功");
}
`,
  );
  chmodSync(bin, 0o755);
  const log = join(dir, "calls.log");
  process.env.HIFABU_BILIUP_BIN = bin;
  process.env.FAKE_BILIUP_LOG = log;
  process.env.FAKE_BILIUP_STYLE = style;
  return { bin, log };
}

async function boot() {
  const adapters = (await loadAdapters()).adapters;
  const handlers = { ...buildHandlers(adapters, { log: () => {} }), ...createCoreHandlers({ adapters, log: () => {} }) };
  const daemon = await startDaemon({ handlers, runQueue: false, port: 0, socketPath: join(HOME, `vk-${Date.now()}.sock`) });
  return { daemon, handlers };
}

async function drain(runner, until, tries = 40) {
  for (let i = 0; i < tries; i++) {
    await runner.tick();
    if (until()) return true;
    await sleep(50);
  }
  return false;
}

function writeFakeBiliupCredential(file, cookies) {
  writeFileSync(file, JSON.stringify({
    cookie_info: { cookies },
    sso: [],
    token_info: { access_token: "fake-access", refresh_token: "fake-refresh", expires_in: 0, mid: 0 },
  }));
}

test("一条素材从 CLI 到 B站适配器：published + BV 号 + followup + 采集任务", { skip: posixOnly }, async () => {
  core.migrate();
  const { log } = fakeBiliup();

  const cred = join(HOME, "cookies.json");
  writeFakeBiliupCredential(cred, [{ name: "SESSDATA", value: "s" }, { name: "bili_jct", value: "j" }]);
  const asset = join(HOME, "ep1.mp4");
  writeFileSync(asset, "fake video");

  const { id: accountId } = store.addAccount({ platform: "bilibili", handle: "@e2e", credentialRef: cred, groupId: newGroup() });
  const work = store.createWork({ title: "端到端第一条", assetPath: asset, meta: { description: "描述", tags: ["AI"] } });
  const { id: publishId } = store.createPublish({ timeSource: "user", workId: work.id, accountId });
  store.approvePublishes({ publishId }); // 人确认后才进队列（#146）

  const { daemon, handlers } = await boot();
  try {
    const ok = await drain(daemon.runner, () => store.getPublish(publishId).state === "published");
    assert.ok(ok, `发布没有到 published，当前 ${store.getPublish(publishId).state}`);

    const row = store.getPublish(publishId);
    assert.equal(row.external_id, "BV1yy411c7mF");
    assert.match(row.external_url, /bilibili\.com\/video\/BV1yy411c7mF/);

    const followups = db().prepare("SELECT kind FROM followup WHERE publish_id=? ORDER BY kind").all(publishId).map((r) => r.kind);
    assert.deepEqual(followups, ["declare_ai_generated"]);

    // B站声明了 list：不再给单条发布排 collect，改由账号列表排程翻页。
    assert.equal(db().prepare("SELECT COUNT(*) n FROM run WHERE kind='collect'").get().n, 0);
    // 用明天白天的时刻扫一次：排出来的任务还没到点，这个测试里的 runner 不会去执行它。
    const tomorrow = nextCollectBudgetWindow("bilibili", Date.now()) + 3600e3;
    sweepAccountLists({ now: tomorrow, listPlatforms: handlers.listPlatforms });
    const next = db().prepare("SELECT run_after FROM run WHERE lane=? AND kind='list'").get(accountId);
    assert.ok(next?.run_after >= tomorrow, "这个账号要有下一次翻列表的计划");

    const calls = readFileSync(log, "utf8");
    assert.match(calls, /upload/);
    assert.match(calls, /--title 端到端第一条/);
  } finally {
    await daemon.close();
  }
});

test("登录失效时：publish 进 blocked，账号置 expired，事件只发一次", { skip: posixOnly }, async () => {
  const { daemon } = await boot();
  fakeBiliup({ style: "auth" });

  const cred = join(HOME, "bad-cookies.json");
  writeFakeBiliupCredential(cred, [{ name: "SESSDATA", value: "s" }]);
  const asset = join(HOME, "ep2.mp4");
  writeFileSync(asset, "fake video");

  const { id: accountId } = store.addAccount({ platform: "bilibili", handle: "@dead", credentialRef: cred, groupId: newGroup() });
  const work = store.createWork({ title: "会失效的一条", assetPath: asset });
  const { id: publishId } = store.createPublish({ timeSource: "user", workId: work.id, accountId });
  store.approvePublishes({ publishId }); // 人确认后才进队列（#146）

  try {
    await drain(daemon.runner, () => store.getPublish(publishId).state === "blocked");
    assert.equal(store.getPublish(publishId).state, "blocked");
    assert.equal(db().prepare("SELECT state FROM account WHERE id=?").get(accountId).state, "expired");
    assert.equal(db().prepare("SELECT COUNT(*) n FROM event WHERE type='account.expired' AND publish_id=?").get(publishId).n, 1);
    assert.equal(store.getPublish(publishId).error_code, "auth");
  } finally {
    await daemon.close();
  }
});

test("没有适配器的平台会在第一条发布时明确报错，而不是卡在队列里", async () => {
  core.migrate();
  const { daemon } = await boot();
  const asset = join(HOME, "ep3.mp4");
  writeFileSync(asset, "x");
  const { id: accountId } = store.addAccount({ platform: "weibo", handle: "@wb", groupId: newGroup() }); // 永远不会有适配器的平台：抖音、视频号都有适配器了，拿它们当例子会真的去开 Chrome 访问平台
  const work = store.createWork({ title: "没有适配器", assetPath: asset });
  const { id: publishId } = store.createPublish({ timeSource: "user", workId: work.id, accountId });
  store.approvePublishes({ publishId }); // 人确认后才进队列（#146）
  try {
    await drain(daemon.runner, () => db().prepare("SELECT state FROM run WHERE target_id=?").get(publishId)?.state === "queued");
    const run = db().prepare("SELECT state, last_error, attempts FROM run WHERE target_id=?").get(publishId);
    assert.match(run.last_error, /没有 weibo 适配器/);
    assert.ok(run.attempts >= 1);
    assert.ok(existsSync(join(HOME, ".local", "state", "versekit", "vk.db")));
  } finally {
    await daemon.close();
  }
});
