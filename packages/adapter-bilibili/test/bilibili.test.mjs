// B站适配器测试：不碰真网络、不碰真 biliup —— 用一个假的 biliup 脚本 + 一个假的 archives 接口。
//
// 这里验的是**契约**，不是平台：适配器只返回结果或抛 AdapterError，绝不自己写 publish 状态、
// 快照、事件。落库是 core 的事（packages/core/src/publish-flow.mjs），所以断言的是「什么都没写」。
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mockChromeVersion } from "./fixtures/chrome-version.mjs";

mockChromeVersion();
import { attachVersion } from "../../core/test/fixtures/attach-version.mjs";

const posixOnly = process.platform === "win32" && "requires the POSIX shebang biliup fixture";

process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-bili-"));

const core = await import("../../core/src/index.mjs");
const { AdapterError } = await import("../../core/src/errors.mjs");
const { buildHandlers } = await import("../../core/src/adapters.mjs");
const { validateAdapter } = await import("../../core/src/contract.mjs");
const { collectBudgetDay, showWork } = await import("../../core/src/store.mjs");
const { createRunner, queueCollect } = await import("../../core/src/runner.mjs");
const adapter = (await import("../src/index.mjs")).default;

const db = () => core.open();
// 声明了 list 的平台 core 不再调单条 collect；它仍是账号作品表没就绪时的退路，这些用例按那条路测。
const singleCollect = { ...adapter, capabilities: { ...adapter.capabilities, list: "none" } };
let seq = 0;

/** 一个只会照剧本说话的 biliup：STYLE 决定是成功、登录失效还是拿不到 BV 号。 */
function fakeBiliup() {
  const dir = mkdtempSync(join(tmpdir(), "vk-biliup-"));
  const bin = join(dir, "biliup");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
const mode = process.env.STYLE || "ok";
if (mode === "auth") { console.error("请先登录：cookie 已失效"); process.exit(1); }
if (mode === "stalled" && args.includes("upload")) {
  setInterval(() => {}, 1000);
} else {
  if (mode === "progress" && args.includes("upload")) console.error("上传中 12%\\r上传中 12%\\r上传中 40%\\nUpload completed: clip.mp4");
  if (mode === "cover" && args.includes("--cover")) { console.error("Error: cover_up error"); process.exit(1); }
  if (mode === "submit" && args.includes("upload")) { console.error("Error: 投稿结果未知"); process.exit(1); }
  if (mode === "nobv" && args.includes("list")) { console.log("BV1xx411c7mD  固定标题"); process.exit(0); }
  if (mode === "nobv") { console.log("上传完成"); process.exit(0); }
  if (args.includes("list")) { console.log("BV1zz411c7mE  标题"); process.exit(0); }
  console.log(JSON.stringify({ argv: args, id: "BV1yy411c7mF" }));
}
`,
  );
  chmodSync(bin, 0o755);
  process.env.HIFABU_BILIUP_BIN = bin;
  return bin;
}

function seed({ state = "queued", credential = true, scheduledAt = null, title = null, aiGenerated } = {}) {
  const n = ++seq;
  const credPath = `${process.env.HIFABU_HOME}/cookies-${n}.json`;
  if (credential) {
    writeFileSync(credPath, JSON.stringify({ cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "y" }] } }));
  }
  const asset = `${process.env.HIFABU_HOME}/cut-${n}.mp4`;
  writeFileSync(asset, "fake video");
  db().prepare("INSERT INTO work (id, title, asset_path, meta_json, created_at) VALUES (?,?,?,?,?)").run(
    `w${n}`,
    `第 ${n} 期`,
    asset,
    JSON.stringify({ title: title ?? `测试标题 ${n}`, description: "描述", tags: ["AI", "效率"], ai_generated: aiGenerated }),
    Date.now(),
  );
  db().prepare("INSERT INTO account (id, platform, handle, credential_ref, created_at) VALUES (?,?,?,?,?)").run(`a${n}`, "bilibili", `@bili${n}`, credential ? credPath : null, Date.now());
  db()
    .prepare("INSERT INTO publish (id, work_id, account_id, state, scheduled_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
    .run(`p${n}`, `w${n}`, `a${n}`, state, scheduledAt, Date.now(), Date.now());
  attachVersion(db(), `p${n}`);
  return { publishId: `p${n}`, accountId: `a${n}`, credPath };
}

before(() => {
  core.migrate();
  fakeBiliup();
});

beforeEach(() => {
  db().exec("DELETE FROM collect_budget; DELETE FROM post_snapshot; DELETE FROM post; DELETE FROM snapshot; DELETE FROM followup; DELETE FROM publish; DELETE FROM work; DELETE FROM account; DELETE FROM run; DELETE FROM event;");
  process.env.STYLE = "ok";
});

test("publish 返回 BV 号与 published，但自己不落库", { skip: posixOnly }, async () => {
  const { publishId } = seed();
  const res = await adapter.publish({ publishId });

  assert.match(res.id, /^BV[0-9A-Za-z]{10}$/);
  assert.equal(res.state, "published");
  assert.match(res.url, /bilibili\.com\/video\//);
  assert.equal(res.visibility, "public");

  const row = db().prepare("SELECT state, external_id FROM publish WHERE id=?").get(publishId);
  assert.equal(row.state, "queued", "状态迁移必须由 core 做");
  assert.equal(row.external_id, null);
  assert.equal(db().prepare("SELECT COUNT(*) n FROM run WHERE target_id=?").get(publishId).n, 0, "排采集也是 core 的事");
});

test("ACC-aigc-03 AI 作品和旧作品提醒勾声明，非 AI 作品无提醒", { skip: posixOnly }, async () => {
  for (const [aiGenerated, expected] of [[true, ["declare_ai_generated"]], [undefined, ["declare_ai_generated"]], [false, []]]) {
    const { publishId } = seed({ aiGenerated });
    const res = await adapter.publish({ publishId });
    assert.equal(res.state, "published");
    assert.deepEqual(res.followups.map((f) => f.kind), expected);
  }
  assert.equal(db().prepare("SELECT COUNT(*) n FROM followup").get().n, 0);
  assert.equal(db().prepare("SELECT COUNT(*) n FROM event").get().n, 0);
});

test("合集是可选 followup：配置了才返回，并带核实方式", { skip: posixOnly }, async () => {
  const { publishId } = seed();
  db().prepare("UPDATE publish SET overrides_json=? WHERE id=?").run(JSON.stringify({ collection: "出海合规" }), publishId);
  const res = await adapter.publish({ publishId });
  const collection = res.followups.find((f) => f.kind === "add_to_collection");
  assert.ok(collection);
  assert.equal(collection.verify, "collection");
});

test("延时发布不足 4 小时就不传 --dtime（平台怪癖归适配器）", async () => {
  const soon = seed({ scheduledAt: Date.now() + 30 * 60e3 });
  const later = seed({ scheduledAt: Date.now() + 6 * 3600e3 });
  const a = await adapter.publish({ publishId: soon.publishId, dryRun: true });
  const b = await adapter.publish({ publishId: later.publishId, dryRun: true });
  assert.ok(!a.args.includes("--dtime"));
  assert.ok(b.args.includes("--dtime"));
});

test("dry-run 不触碰平台状态，也不调用 biliup", async () => {
  const { publishId } = seed();
  const res = await adapter.publish({ publishId, dryRun: true });
  assert.equal(res.dryRun, true);
  assert.equal(db().prepare("SELECT state FROM publish WHERE id=?").get(publishId).state, "queued");
});

test("ACC-cover-01 带版本封面的投稿传绝对路径，平台专属值优先", async () => {
  const { publishId } = seed();
  const cover = join(process.env.HIFABU_HOME, "version.png");
  const platformCover = join(process.env.HIFABU_HOME, "bilibili.png");
  const overrideCover = join(process.env.HIFABU_HOME, "override.png");
  for (const file of [cover, platformCover, overrideCover]) writeFileSync(file, "cover");
  const setMeta = (meta) => db().prepare("UPDATE cut_version SET meta_json = ? WHERE id = (SELECT version_id FROM publish WHERE id = ?)").run(JSON.stringify(meta), publishId);
  const planned = async () => {
    const { args } = await adapter.publish({ publishId, dryRun: true });
    assert.ok(args.includes("--cover"));
    return args[args.indexOf("--cover") + 1];
  };
  setMeta({ cover });
  assert.equal(await planned(), cover);
  setMeta({ cover, bilibili: { cover: platformCover } });
  assert.equal(await planned(), platformCover);
  db().prepare("UPDATE publish SET overrides_json = ? WHERE id = ?").run(JSON.stringify({ cover: overrideCover }), publishId);
  assert.equal(await planned(), overrideCover);
});

test("ACC-cover-01 封面文件缺失仍发布成功，发布记录关联封面警告且无发布错误", { skip: posixOnly }, async () => {
  const { publishId } = seed();
  db().prepare("UPDATE cut_version SET meta_json = ? WHERE id = (SELECT version_id FROM publish WHERE id = ?)")
    .run(JSON.stringify({ cover: join(process.env.HIFABU_HOME, "missing.png") }), publishId);
  const preview = await adapter.publish({ publishId, dryRun: true });
  assert.ok(!preview.args.includes("--cover"));
  assert.match(preview.notes[0], /封面没设上.*文件不存在/);

  await buildHandlers([validateAdapter(adapter, "adapter-bilibili")]).publish({ id: "run_cover", target_id: publishId });
  const stored = db().prepare("SELECT work_id, state, error_code, error_message FROM publish WHERE id = ?").get(publishId);
  assert.equal(stored.state, "published");
  assert.equal(stored.error_code, null);
  assert.equal(stored.error_message, null);
  const { payload_json } = db().prepare("SELECT payload_json FROM event WHERE publish_id = ? AND type = 'publish.cover_not_set'").get(publishId);
  const { message } = JSON.parse(payload_json);
  assert.match(message, /封面没设上.*文件不存在/);
  const work = showWork(stored.work_id);
  assert.equal(work.status.key, "done");
  const [view] = work.cuts[0].publishes;
  assert.equal(view.error, null);
  assert.equal(view.coverWarning.message, message);
  assert.ok(view.coverWarning.at > 0);
});

test("ACC-cover-01 投稿组件只有确认卡在传封面时才改用平台默认封面", { skip: posixOnly }, async () => {
  const { publishId } = seed();
  const cover = join(process.env.HIFABU_HOME, "rejected-cover.png");
  writeFileSync(cover, "cover");
  db().prepare("UPDATE publish SET overrides_json = ? WHERE id = ?").run(JSON.stringify({ cover }), publishId);
  process.env.STYLE = "cover";
  const result = await adapter.publish({ publishId });
  assert.equal(result.state, "published");
  assert.match(result.notes[0], /封面没设上.*上传封面失败/);

  process.env.STYLE = "submit";
  await assert.rejects(adapter.publish({ publishId }), /投稿结果未知/);
});

test("ACC-v2-confirm-07：上传的是平台稿自己那个语言版本的文件，不是作品表里的第一支成片", { skip: posixOnly }, async () => {
  const { publishId } = seed();
  // 平台稿改挂到另一支成片（短片）上：作品表素材列仍是长片。
  const short = `${process.env.HIFABU_HOME}/short-${publishId}.mp4`;
  writeFileSync(short, "fake short");
  const workId = db().prepare("SELECT work_id FROM publish WHERE id=?").get(publishId).work_id;
  db().prepare("INSERT INTO cut (id, work_id, title, position, created_at) VALUES (?,?,?,1,?)").run(`cut_short_${publishId}`, workId, "短片", Date.now());
  db().prepare("INSERT INTO cut_version (id, cut_id, language, asset_path, created_at) VALUES (?,?, 'default', ?, ?)").run(`ver_short_${publishId}`, `cut_short_${publishId}`, short, Date.now());
  db().prepare("UPDATE publish SET cut_id=?, version_id=? WHERE id=?").run(`cut_short_${publishId}`, `ver_short_${publishId}`, publishId);

  // 直接调用：适配器问 core 解析素材。
  const direct = await adapter.publish({ publishId, dryRun: true });
  assert.equal(direct.args[1], short);
  // 经 core 组装入参：用传进来的 asset。
  const viaCore = await adapter.publish({ publishId, asset: short, dryRun: true });
  assert.equal(viaCore.args[1], short);
  assert.notEqual(db().prepare("SELECT asset_path FROM work WHERE id=?").get(workId).asset_path, short);
});

test("输出里没有 BV 号时回退到 biliup list 找", { skip: posixOnly }, async () => {
  process.env.STYLE = "nobv";
  const { publishId } = seed({ title: "固定标题" });
  const res = await adapter.publish({ publishId });
  assert.equal(res.id, "BV1xx411c7mD");
});

test("ACC-pubtimeout-01 B 站只在上传子进程的百分比变化时上报", { skip: posixOnly }, async () => {
  process.env.STYLE = "progress";
  const { publishId } = seed();
  const progress = [];
  const steps = [];
  const result = await adapter.publish({ publishId, onStep: (step) => steps.push(step), onUploadProgress: (value) => progress.push(value) });
  assert.equal(result.state, "published");
  assert.deepEqual(progress, [12, 40]);
  assert.equal(steps.at(-1), "向 B 站提交稿件");
});

test("ACC-pubtimeout-01 B 站上传子进程无百分比时每分钟上报，中止后停止上报", { skip: posixOnly, timeout: 5000 }, async (t) => {
  process.env.STYLE = "stalled";
  const { publishId } = seed();
  const controller = new AbortController();
  t.after(() => controller.abort());
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  const started = Promise.withResolvers();
  const progress = [];
  const result = adapter.publish({
    publishId, signal: controller.signal,
    onStep: (step) => { if (step === "等待视频上传完成") started.resolve(); },
    onUploadProgress: (value) => progress.push(value),
  });
  const stopped = assert.rejects(result, /aborted/i);
  await started.promise;
  t.mock.timers.tick(59e3);
  assert.deepEqual(progress, []);
  t.mock.timers.tick(1e3);
  t.mock.timers.tick(60e3);
  assert.deepEqual(progress, [null, null]);
  controller.abort();
  await stopped;
  t.mock.timers.tick(60e3);
  assert.deepEqual(progress, [null, null]);
});

test("登录失效抛 auth，交给 core 去 block 和过期账号", { skip: posixOnly }, async () => {
  process.env.STYLE = "auth";
  const { publishId } = seed();
  await assert.rejects(
    () => adapter.publish({ publishId }),
    (err) => err instanceof AdapterError && err.code === "auth",
  );
  assert.equal(db().prepare("SELECT state FROM publish WHERE id=?").get(publishId).state, "queued");
});

test("没有凭证时立刻报人话，不去调 biliup", async () => {
  const { publishId } = seed({ credential: false });
  await assert.rejects(
    () => adapter.publish({ publishId }),
    (err) => err instanceof AdapterError && err.code === "auth",
  );
});

test("collect 返回指标与来源，不写快照", async () => {
  const { publishId } = seed();
  db().prepare("UPDATE publish SET state='published', external_id='BV1yy411c7mF' WHERE id=?").run(publishId);

  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    json: async () => ({
      code: 0,
      data: { arc_audits: [{ Archive: { bvid: "BV1yy411c7mF" }, stat: { view: 1234, like: 56, favorite: 7, coin: 8, share: 9, reply: 10 } }] },
    }),
  });
  let res;
  try {
    res = await adapter.collect({ publishId });
  } finally {
    globalThis.fetch = realFetch;
  }

  assert.deepEqual(res.metrics, { play: 1234, like: 56, fav: 7, coin: 8, share: 9, comment: 10 });
  assert.equal(res.source, "intercept");
  assert.equal(res.status, "ok");
  assert.equal(db().prepare("SELECT COUNT(*) n FROM post_snapshot").get().n, 0, "快照由 core 落库");
});

test("collect 遇到登录失效抛 auth，不自己发事件", { skip: posixOnly }, async () => {
  const { publishId } = seed();
  db().prepare("UPDATE publish SET state='published', external_id='BV1yy411c7mF' WHERE id=?").run(publishId);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => ({ code: -101, message: "账号未登录" }) });
  try {
    await assert.rejects(
      () => adapter.collect({ publishId }),
      (err) => err instanceof AdapterError && err.code === "auth",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(db().prepare("SELECT COUNT(*) n FROM event").get().n, 0);
});

test("ACC-data-00 B 站每次翻页先扣账，耗尽不再发请求，任务顺延", async (t) => {
  const { accountId, publishId } = seed({ state: "published" });
  db().prepare("UPDATE publish SET external_id='BV_missing' WHERE id=?").run(publishId);
  const at = Date.UTC(2026, 11, 5, 8);
  db().prepare("INSERT INTO collect_budget VALUES (?, ?, 0, 28)").run(accountId, collectBudgetDay("bilibili", at));
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    calls.push(new URL(url).searchParams.get("pn"));
    const page = db().prepare("SELECT pages FROM collect_budget WHERE account_id=?").get(accountId).pages;
    assert.equal(page, 28 + calls.length, "请求前已经扣页");
    const archives = Array.from({ length: 50 }, (_, i) => ({ Archive: { bvid: `BV${i}` }, stat: {} }));
    return Response.json({ code: 0, data: { arc_audits: archives } });
  });
  const id = queueCollect(publishId, accountId);
  const runner = createRunner({ now: () => at, handlers: buildHandlers([validateAdapter(singleCollect)]) });
  assert.equal(await runner.tick(), 1);
  assert.deepEqual(calls, ["1", "2"]);
  const run = db().prepare("SELECT state, attempts, run_after, last_error FROM run WHERE id=?").get(id);
  assert.equal(run.state, "queued");
  assert.equal(run.attempts, 0);
  assert.equal(run.run_after, Date.UTC(2026, 11, 6, 1));
  assert.match(run.last_error, /翻页额度已用完/);
});

for (const [status, code] of [[200, -412], [200, -352], [412, 412], [429, 429]]) {
  test(`ACC-data-00 B 站风控 ${status}/${code} 暂停三天，不翻下一页也不重试`, async (t) => {
    const { accountId, publishId } = seed({ state: "published" });
    db().prepare("UPDATE publish SET external_id='BV_missing' WHERE id=?").run(publishId);
    const fetchMock = t.mock.method(globalThis, "fetch", async () =>
      status === 200 ? Response.json({ code }) : new Response("风控", { status }));
    const id = queueCollect(publishId, accountId);
    const runner = createRunner({ handlers: buildHandlers([validateAdapter(singleCollect)]) });
    const startedAt = Date.now();
    assert.equal(await runner.tick(), 1);
    assert.equal(await runner.tick(), 0);
    assert.equal(fetchMock.mock.callCount(), 1);
    const run = db().prepare("SELECT state, attempts FROM run WHERE id=?").get(id);
    assert.deepEqual({ ...run }, { state: "failed", attempts: 1 });
    const account = db().prepare("SELECT paused_until, pause_reason, is_manual FROM account WHERE id=?").get(accountId);
    assert.ok(account.paused_until >= startedAt + 3 * 864e5 && account.paused_until <= Date.now() + 3 * 864e5);
    assert.equal(account.is_manual, 0);
    assert.match(account.pause_reason, /风控/);
    const event = db().prepare("SELECT payload_json FROM event WHERE type='collect.degraded' AND publish_id=?").get(publishId);
    const payload = JSON.parse(event.payload_json);
    assert.equal(payload.platform_error, String(code));
    assert.equal(payload.error_code, "platform_reject");
  });
}

test("同一账号里找不到稿件时，错误里带 external_id 便于排障", async () => {
  const { publishId } = seed();
  db().prepare("UPDATE publish SET state='published', external_id='BV_not_there' WHERE id=?").run(publishId);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => ({ code: 0, data: { arc_audits: [] } }) });
  try {
    await assert.rejects(() => adapter.collect({ publishId }), /BV_not_there/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("ready() 按 PATH 找 biliup，而不是只看 cwd 的相对路径", () => {
  const saved = { bin: process.env.HIFABU_BILIUP_BIN, path: process.env.PATH };
  try {
    delete process.env.HIFABU_BILIUP_BIN;
    process.env.PATH = mkdtempSync(join(tmpdir(), "vk-emptypath-"));
    assert.match(adapter.ready(), /未配置/);

    const dir = mkdtempSync(join(tmpdir(), "vk-path-"));
    const bin = join(dir, process.platform === "win32" ? "biliup.exe" : "biliup");
    writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    process.env.PATH = dir;
    assert.equal(adapter.ready(), null);
  } finally {
    if (saved.bin === undefined) delete process.env.HIFABU_BILIUP_BIN;
    else process.env.HIFABU_BILIUP_BIN = saved.bin;
    process.env.PATH = saved.path;
  }
});
