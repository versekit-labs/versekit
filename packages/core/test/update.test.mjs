// 后台自动更新（#217）的内核部分：程序知道自己是哪个提交、检查有没有新版本、只在空闲时更新、开关与状态。
// 只用临时 HIFABU_HOME 与本机假 hifabu.com；不联网、不碰真实服务。
// 真的下载 + 跑 install.sh + 自检 + 退回在 packages/cli/test/update.test.mjs。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fakeRelease } from "./install-fixtures.mjs";

const HOME = mkdtempSync(join(tmpdir(), "vk-update-"));
process.env.HIFABU_HOME = HOME;

const importsStarted = performance.now();
const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const updates = await import("../src/update.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { findCommand } = await import("../src/commands.mjs");
const { createRunner, queuePublish } = await import("../src/runner.mjs");

const importMs = performance.now() - importsStarted;

function measure(t) {
  let previous = performance.now();
  t.diagnostic(`module imports outside timeout: ${importMs.toFixed(1)} ms`);
  return (stage) => {
    const current = performance.now();
    t.diagnostic(`${stage}: ${(current - previous).toFixed(1)} ms`);
    previous = current;
  };
}

const A = "a".repeat(40);
const B = "b".repeat(40);
const CURRENT = updates.buildInfo().version;
const [major, minor, patch] = CURRENT.split(/[-+]/, 1)[0].split(".");
const RELEASE = `${major}.${minor}.${Number(patch) + 1}`;
const seen = [];
let server;
let release;
let down = false;
let serveInstaller;

function useRelease(version = RELEASE, commit = B) {
  release = fakeRelease("http://127.0.0.1", {
    version, commit, platform: "darwin-arm64", app: Buffer.alloc(0), node: Buffer.alloc(0),
  });
}

before(async () => {
  core.migrate();
  useRelease();
  server = createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    if (down) { res.statusCode = 503; return res.end("{}"); }
    if (serveInstaller && req.url === `/${RELEASE}/install.sh`) return serveInstaller(req, res);
    res.setHeader("content-type", "application/json");
    if (release[req.url] !== undefined) return res.end(release[req.url]);
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  process.env.HIFABU_UPDATE_API = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server?.close();
  server?.closeAllConnections?.();
  core.close();
  rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const cur = (commit, version = CURRENT) => ({ version, commit, short: updates.shortCommit(commit) });
const setState = (id, state) => core.open().prepare("UPDATE publish SET state=? WHERE id=?").run(state, id);
function pub(state, scheduledAt = null, account = {}) {
  const g = store.addGroup({ name: `组 ${Math.random()}` });
  const a = store.addAccount({ platform: "bilibili", handle: `@u${Math.random()}`, groupId: g.id, ...account });
  const w = store.createWork({ title: "作品", assetPath: "/tmp/a.mp4" });
  const p = store.createPublish({ workId: w.id, accountId: a.id, scheduledAt });
  setState(p.id, state);
  return p.id;
}
const clearPublishes = () => core.open().exec("DELETE FROM publish");

// ── ACC-update-01：程序知道自己是哪个提交 ──────────────────────────────────

test("ACC-update-01 装好的程序读 .versekit-build.json：版本 + 提交 + 安装时间；没有就是「提交号未知」", () => {
  const root = mkdtempSync(join(tmpdir(), "vk-build-"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ version: "1.2.3" }));
  let b = updates.buildInfo({ root: `${root}/` });
  assert.deepEqual([b.version, b.commit, b.short], ["1.2.3", null, null]);
  assert.equal(updates.displayVersion(b), "1.2.3+未知提交");
  assert.match(updates.versionLine(b), /^1\.2\.3\+未知提交/);

  writeFileSync(join(root, ".versekit-build.json"), JSON.stringify({ commit: A, installed_at: "2026-11-17T01:02:03Z" }));
  b = updates.buildInfo({ root: `${root}/` });
  assert.deepEqual([b.version, b.commit, b.short, b.installedAt, b.fromInstall], ["1.2.3", A, "aaaaaaa", "2026-11-17T01:02:03Z", true]);
  assert.equal(updates.versionLine(b), "1.2.3+aaaaaaa · 安装于 2026-11-17T01:02:03Z");

  // 不同提交 → 不同的版本号（package.json 版本不变）
  writeFileSync(join(root, ".versekit-build.json"), JSON.stringify({ commit: "b".repeat(40) }));
  assert.notEqual(updates.displayVersion(updates.buildInfo({ root: `${root}/` })), "1.2.3+aaaaaaa");
  assert.equal(updates.displayVersion(updates.buildInfo({ root: `${root}/` })), "1.2.3+bbbbbbb");

  // 没被 export-subst 替换的占位符 / 乱写的提交号不算数
  writeFileSync(join(root, ".versekit-build.json"), JSON.stringify({ commit: "$Format:%H$" }));
  assert.equal(updates.buildInfo({ root: `${root}/` }).commit, null);
  rmSync(root, { recursive: true, force: true });
});

test("ACC-update-01 .gitattributes 让 install.sh 带上提交号（export-subst）", async () => {
  const { readFileSync } = await import("node:fs");
  const root = new URL("../../../", import.meta.url);
  assert.match(readFileSync(new URL(".gitattributes", root), "utf8"), /^install\.sh export-subst$/m);
  assert.match(readFileSync(new URL("install.sh", root), "utf8"), /^APP_COMMIT_STAMP='\$Format:%H\$'$/m);
});

test("ACC-update-01/05 update.status 是命令表里的只读命令，带版本与自动更新状态", () => {
  const c = findCommand("update.status");
  assert.equal(c.http.method, "GET");
  const v = createCoreHandlers({})["update.status"]();
  for (const k of ["version", "commit", "short", "installedAt", "auto", "intervalHours", "lastCheckAt", "lastUpdate", "lastFailure"]) assert.ok(k in v, `缺 ${k}`);
  assert.equal(v.auto, true, "默认开");
  assert.equal(v.intervalHours, 6, "默认 6 小时");
});

// ── ACC-update-02：--check 说人话 ─────────────────────────────────────────

test("ACC-release-03 检查正式版版本号与 CHANGELOG，请求不带任何个人信息", async () => {
  useRelease();
  seen.length = 0;
  const r = await updates.checkLatest({ current: cur(A) });
  assert.equal(r.message, `有新版本：${RELEASE}`);
  assert.equal(r.latest, B);
  assert.equal(r.latestVersion, RELEASE);
  assert.equal(r.behind, null);
  assert.deepEqual(r.commits, []);
  assert.equal(r.notes, JSON.parse(release[`/${RELEASE}/manifest.json`]).notes);
  assert.deepEqual(seen.map((s) => s.url), ["/latest.json", `/${RELEASE}/SHA256SUMS`, `/${RELEASE}/manifest.json`]);

  for (const s of seen) {
    assert.equal(s.headers.authorization, undefined, "不带 token");
    assert.equal(s.headers.cookie, undefined);
    assert.equal(s.headers.referer, undefined);
    assert.equal(s.headers["user-agent"], "versekit-updater", "固定的通用 UA，不含主机名/用户名");
  }
  const flat = JSON.stringify(seen);
  assert.ok(!flat.includes(HOME) && !flat.includes(A));
});

test("ACC-release-07：更新器从断点续传安装脚本，校验失败后重新下载整份脚本", async (t) => {
  useRelease();
  const path = `/${RELEASE}/install.sh`;
  const script = Buffer.from(release[path]);
  const halfway = Math.floor(script.length / 2);
  const ranges = [];
  serveInstaller = (req, res) => {
    ranges.push(req.headers.range);
    if (ranges.length === 1) {
      res.setHeader("Content-Length", script.length);
      return res.write(script.subarray(0, halfway), () => setTimeout(() => res.destroy(), 25));
    }
    if (ranges.length === 2) {
      const corrupt = Buffer.from(script.subarray(halfway));
      corrupt[0] ^= 1;
      return res.writeHead(206, { "Content-Range": `bytes ${halfway}-${script.length - 1}/${script.length}` }).end(corrupt);
    }
    res.end(script);
  };
  t.after(() => { serveInstaller = undefined; });

  const releaseCheck = await updates.inspectRelease({ current: cur(A) });
  assert.deepEqual(await releaseCheck.downloadInstaller(), script);
  assert.deepEqual(ranges, [undefined, `bytes=${halfway}-`, undefined]);
});

test("ACC-release-03 按 SemVer 比较，忽略提交差异与构建元数据，撤回版本指针时不降级", async () => {
  useRelease("0.2.0-rc.10+build");
  for (const [version, upToDate] of [
    ["0.2.0-rc.9", false], ["0.2.0-rc.10+local", true], ["0.2.0", true], ["0.10.0", true],
  ]) {
    assert.equal((await updates.checkLatest({ current: cur(A, version) })).upToDate, upToDate, version);
  }
  useRelease();
  assert.equal((await updates.checkLatest({ current: cur(null) })).upToDate, false);
  assert.equal((await updates.checkLatest({ current: cur(A, RELEASE) })).upToDate, true);
});

test("ACC-release-03 handler：update --check 走同一份检查；联网失败说人话", async () => {
  const h = createCoreHandlers({});
  useRelease();
  down = false;
  const r = await h.update({ check: true });
  assert.ok(r.latest === B && r.message.startsWith("有新版本"));
  assert.ok(updates.readState().last_check_at, "记下上次检查时间");
  down = true;
  await assert.rejects(() => h.update({ check: true }), /没能查到最新版本.*网络/);
  down = false;
});

// ── ACC-update-03：空闲才更新 ─────────────────────────────────────────────

test("ACC-update-03 空闲判断：正在发布 / 登录窗口开着 / 15 分钟内有要发的 → 不空闲；一小时后才发的不挡", () => {
  clearPublishes();
  const now = Date.now();
  assert.equal(updates.idleState({ now }).idle, true);

  pub("queued", now + 60 * 60e3);
  assert.equal(updates.idleState({ now }).idle, true, "一小时后才发：空闲");

  const soon = pub("queued", now + 10 * 60e3);
  let s = updates.idleState({ now });
  assert.equal(s.idle, false);
  assert.match(s.reason, /接下来 15 分钟内有 1 条要发/);
  setState(soon, "canceled");

  const run = pub("auto_running");
  s = updates.idleState({ now });
  assert.equal(s.idle, false);
  assert.match(s.reason, /正在发布/);
  setState(run, "published");
  assert.equal(updates.idleState({ now }).idle, true);

  s = updates.idleState({ now, loginsOpen: 2 });
  assert.equal(s.idle, false);
  assert.match(s.reason, /2 个登录窗口/);

  // 待确认的不挡：没确认的到时间也不会发
  pub("pending_confirm", now);
  assert.equal(updates.idleState({ now }).idle, true);
  clearPublishes();
});

test("ACC-update-03 定时检查：不空闲就推迟不打断；空闲才更新；网络失败只记日志；关掉就不查；失败过的提交不重试", async () => {
  clearPublishes();
  const logs = [];
  const applied = [];
  const run = async ({ busy, waitForApply = false } = {}) => {
    // tick 要等本机 HTTP 和写库。等这一轮的日志或 apply 回调，再停止调度器。
    const { promise, resolve, reject } = Promise.withResolvers();
    const deadline = setTimeout(() => reject(new Error("等待自动更新检查结果超时")), 20_000);
    const stop = updates.startAutoUpdate({
      busy,
      startDelayMs: 5,
      log: (message) => {
        logs.push(message);
        if (!waitForApply) resolve();
      },
      apply: async (args) => {
        applied.push(args);
        resolve();
      },
    });
    try {
      await promise;
    } finally {
      clearTimeout(deadline);
      stop();
    }
  };
  useRelease();
  down = false;
  core.open().prepare("DELETE FROM meta WHERE key='update.state'").run();
  // buildInfo 读取仓库版本，测试发布源提供比它更新的版本。

  // 1) 不空闲：登录窗口开着
  await run({ busy: () => 1 });
  assert.equal(applied.length, 0, "不空闲不更新");
  assert.ok(logs.some((l) => /不空闲.*登录窗口.*推迟到下一次检查/.test(l)), logs.join("\n"));
  assert.ok(updates.readState().last_check_at, "照样记下检查时间");

  const soon = pub("queued", Date.now() + 10 * 60e3);
  await run();
  assert.match(logs.at(-1), /15 分钟内.*推迟/);
  setState(soon, "canceled");
  const publishing = pub("auto_running");
  await run();
  assert.match(logs.at(-1), /正在发布.*推迟/);
  assert.equal(applied.length, 0);
  setState(publishing, "published");

  // 2) 空闲：更新，目标是最新正式版本
  await run({ waitForApply: true });
  assert.deepEqual(applied, [{ latest: B }]);

  // 3) 网络失败：只记日志，不更新、不抛
  const eventCount = core.open().prepare("SELECT COUNT(*) AS n FROM event WHERE type = 'update.failed'").get().n;
  applied.length = 0; logs.length = 0; down = true;
  await run();
  assert.equal(applied.length, 0);
  assert.ok(logs.some((l) => /检查更新没成功.*下一轮再试/.test(l)));
  assert.equal(core.open().prepare("SELECT COUNT(*) AS n FROM event WHERE type = 'update.failed'").get().n, eventCount);
  assert.equal(updates.readState().last_failure, undefined);
  down = false;

  // 4) 这个版本上次自动更新失败过：不再自动重试
  updates.patchState({ last_failure: { at: Date.now(), to: B, message: "x" } });
  await run();
  assert.equal(applied.length, 0);
  assert.ok(logs.some((l) => /不再自动重试/.test(l)));
  updates.patchState({ last_failure: null });

  // 5) 自动更新关掉：连检查都不做
  seen.length = 0;
  createCoreHandlers({}).update({ auto: "off" });
  await run();
  assert.equal(applied.length, 0);
  assert.equal(seen.length, 0, "关了就不联网");
  createCoreHandlers({}).update({ auto: "on" });
});

test("ACC-update-03 interval_hours 可改，非法值退回 6", async () => {
  const { updateConfig } = await import("../src/config.mjs");
  updateConfig({ update: { interval_hours: 2 } });
  assert.equal(updates.autoConfig().intervalHours, 2);
  for (const bad of [0, -1, "abc", null]) {
    updateConfig({ update: { interval_hours: bad } });
    assert.equal(updates.autoConfig().intervalHours, 6, `interval_hours=${bad}`);
  }
});

// ── ACC-update-05：开关与手动更新的红线 ───────────────────────────────────

test("ACC-update-05 开关：update --auto off|on 落到 config.json 的 update.auto，status 立刻反映；乱写会被拒", async () => {
  const h = createCoreHandlers({});
  const off = await h.update({ auto: "off" });
  assert.equal(off.auto, false);
  assert.equal(h["update.status"]().auto, false);
  assert.equal(JSON.parse(readFileSync(core.paths().configFile, "utf8")).update.auto, false);
  assert.equal((await h.update({ auto: "on" })).auto, true);
  assert.equal(h["update.status"]().auto, true);
  await assert.rejects(async () => h.update({ auto: "maybe" }), /开或关/);
});

test("ACC-update-05 状态里有上次更新（最多 5 条标题）与上次失败，系统页读的就是这份", async () => {
  updates.patchState({
    last_update: { at: Date.now(), version: "0.1.0", commits: ["一", "二"] },
    last_failure: { at: Date.now(), message: "自动更新失败，已回到 0.1.0：x" },
  });
  const v = createCoreHandlers({})["update.status"]();
  assert.deepEqual(v.lastUpdate.commits, ["一", "二"]);
  assert.match(v.lastFailure.message, /^自动更新失败，已回到/);
  // update.failed 是登记过的事件类型（ACC-update-04 留事件用）
  core.emit({ type: "update.failed", severity: "warn", payload: { message: "x" } });
});

test("ACC-update-11 写事务保留另一进程写入的状态字段和手动结果", (t) => {
  const conn = core.open();
  t.after(() => conn.prepare("DELETE FROM meta WHERE key = ?").run("update.state"));
  const prepare = conn.prepare;
  const childScript = `
    import { open } from ${JSON.stringify(new URL("../src/index.mjs", import.meta.url).href)};
    import { patchState, recordManualResult } from ${JSON.stringify(new URL("../src/update.mjs", import.meta.url).href)};
    // Check who owns the write lock while the other process has read its snapshot.
    if (process.argv[2] === "probe") {
      const db = open();
      try {
        db.exec("BEGIN IMMEDIATE");
      } catch (error) {
        if (error.errcode !== 5) throw error;
        process.exit(42);
      }
      db.exec("ROLLBACK");
    }
    if (process.argv[1] === "fields") patchState({ child: true });
    else recordManualResult("child", { updated: true });
  `;
  for (const scenario of ["fields", "results"]) {
    const runChild = (mode) => spawnSync(process.execPath, ["--input-type=module", "-e", childScript, scenario, mode], { encoding: "utf8", timeout: 10000 });
    let blocked;
    conn.prepare = function (sql) {
      const stmt = prepare.call(this, sql);
      if (sql !== "SELECT value FROM meta WHERE key = ?") return stmt;
      return { get(key) {
        const snapshot = stmt.get(key);
        const child = runChild("probe");
        assert.ok([0, 42].includes(child.status), child.error ?? child.stderr);
        blocked = child.status === 42;
        conn.prepare = prepare;
        return snapshot;
      } };
    };
    try {
      if (scenario === "fields") updates.patchState({ parent: true });
      else updates.recordManualResult("parent", { updated: false });
    } finally {
      conn.prepare = prepare;
    }
    if (blocked) {
      const child = runChild("write");
      assert.equal(child.status, 0, child.error ?? child.stderr);
    }
  }
  assert.equal(updates.readState().parent, true);
  assert.equal(updates.readState().child, true);
  assert.deepEqual(updates.manualResult("parent")?.result, { updated: false });
  assert.deepEqual(updates.manualResult("child")?.result, { updated: true });
});

test("ACC-update-11 子进程已提交结果，随后收到退出告警时沿用原结果和事件", (t) => {
  const id = "test-manual-failure";
  const conn = core.open();
  const key = `update.failed:${id}`;
  t.after(() => {
    conn.prepare("DELETE FROM event WHERE dedupe_key = ?").run(key);
    conn.prepare("DELETE FROM meta WHERE key = ?").run("update.state");
  });
  const child = { ok: false, updated: false, reason: "安装脚本校验不通过" };
  updates.recordManualResult(id, child, {
    failure: { error_code: "update_failed", reason: child.reason, message: child.reason },
  });
  updates.recordManualResult(id, { ok: false, error: { code: "update_start_failed" } }, {
    failure: { error_code: "update_start_failed", message: "更新进程退出码 1" },
  });
  assert.deepEqual(updates.manualResult(id)?.result, child);
  const events = conn.prepare("SELECT payload_json FROM event WHERE dedupe_key = ?").all(key);
  assert.deepEqual(events.map((event) => JSON.parse(event.payload_json).error_code), ["update_failed"]);
});

test("ACC-update-08 手动更新忽略登录会话和 15 分钟内的排期，已安装才可更新", async () => {
  clearPublishes();
  const calls = [];
  const soon = pub("queued", Date.now() + 10 * 60e3);
  const { account_id: accountId } = store.getPublish(soon);
  store.setAccountState(accountId, "expired");
  const sessions = new Map([[accountId, { activityAt: Date.now() }]]);
  const loginsOpen = updates.countActiveLogins(sessions, store.getAccount);
  assert.equal(loginsOpen, 1);
  assert.deepEqual(updates.idleState({ loginsOpen }).reasons, ["有 1 个登录窗口开着", "接下来 15 分钟内有 1 条要发"]);
  const h = createCoreHandlers({ updater: { apply: async (a) => (calls.push(a), { started: true }) } });
  assert.deepEqual(await h.update({}), { started: true });
  assert.deepEqual(calls, [{ now: false }]);
  await assert.rejects(() => createCoreHandlers({}).update({}), /不能自己更新/);
  clearPublishes();
});

test("ACC-update-09 排上后保留队列，等所有在发的稿结束再更新", { timeout: 2000 }, async (t) => {
  const mark = measure(t);
  clearPublishes();
  t.after(() => core.open().exec("DELETE FROM run; DELETE FROM publish"));
  const first = pub("auto_running", null, { platform: "douyin", displayName: "演示账号" });
  const second = pub("draft_running");
  core.open().prepare("UPDATE publish SET updated_at=0 WHERE id=?").run(first);
  const queued = pub("queued");
  const job = queuePublish(store.getPublish(queued));
  mark("database fixture and queue");
  const launched = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const h = createCoreHandlers({ updater: {
    pollMs: 5,
    apply: ({ now }) => { launched.resolve(now); return { started: true, finished: finished.promise }; },
  } });
  const runner = createRunner({ canClaimPublish: h.canClaimPublish });
  const waiting = await h.update({});
  mark("handler, runner and initial update request");
  assert.equal(waiting.queued, true);
  assert.equal(waiting.message, "等抖音「演示账号」这条发完就更新");
  assert.deepEqual((await h.update({})), waiting, "重复请求沿用原来的等待截止时间");
  assert.deepEqual(h["update.status"]().waiting, waiting);
  assert.equal(runner.claim(), undefined);
  assert.equal(core.open().prepare("SELECT state FROM run WHERE target_id=?").get(queued).state, "queued");
  const collect = core.enqueue({ kind: "collect", targetType: "publish", targetId: first });
  assert.equal(runner.claim().id, collect, "排队更新只暂停新的发布");
  setState(first, "published");
  mark("queue/status/claim checks and first state write");
  await wait(15);
  mark("explicit wait and polling with one publish still active");
  assert.equal(h["update.status"]().waiting.queued, true);
  assert.equal(runner.claim(), undefined);
  setState(second, "failed");
  mark("queue checks and final state write");
  assert.equal(await launched.promise, false);
  mark("poll-to-launch after final state write");
  assert.equal(h["update.status"]().inProgress, true);
  assert.equal(runner.claim(), undefined);
  finished.resolve(); // 模拟安装器发现已经是最新版本，服务无需重启
  await wait(0);
  assert.equal(runner.claim().id, job);
  mark("finish and reclaim");
});

test("ACC-update-09 领取中的发布也要等；30 分钟到期照常更新，--now 不等", { timeout: 2000 }, async (t) => {
  const mark = measure(t);
  clearPublishes();
  t.after(() => core.open().exec("DELETE FROM run; DELETE FROM publish"));
  const publish = pub("queued");
  queuePublish(store.getPublish(publish));
  assert.equal(createRunner().claim().target_id, publish);
  mark("database fixture, queue and claim");
  let clock = Date.now();
  const launched = Promise.withResolvers();
  const h = createCoreHandlers({ updater: { now: () => clock, pollMs: 5, apply: (args) => { launched.resolve(args); return { started: true }; } } });
  const queued = await h.update({});
  mark("handler and initial update request");
  assert.equal(queued.waitUntil - clock, 30 * 60e3);
  clock = queued.waitUntil;
  assert.deepEqual(await launched.promise, { now: false });
  mark("poll-to-launch after clock advance");
  assert.equal(store.getPublish(publish).state, "queued");

  const forced = [];
  const forceHandlers = createCoreHandlers({ updater: { apply: (args) => { forced.push(args); return { started: true }; } } });
  assert.equal((await forceHandlers.update({})).queued, true);
  assert.deepEqual(await forceHandlers.update({ now: true }), { started: true });
  assert.deepEqual(forced, [{ now: true }]);
  mark("forced update and checks");
});

test("ACC-update-10 登录会话按最近打开或轮询计数，账号变正常马上移出", () => {
  const account = { state: "expired" };
  const getAccount = () => account;
  const opened = Date.now();
  const session = { activityAt: opened, wasOk: false, lastOkAt: null };
  const sessions = new Map([["account", session]]);
  const active = (now) => updates.countActiveLogins(sessions, getAccount, now);
  assert.equal(updates.LOGIN_STALE_MS, 5 * 60e3);
  assert.equal(active(opened), 1);
  account.state = "ok";
  assert.equal(active(opened + 500), 0);
  account.state = "expired";
  assert.equal(active(opened + 6 * 60e3), 0);
  for (let elapsed = 30e3; elapsed <= 20 * 60e3; elapsed += 30e3) {
    assert.equal(active(opened + elapsed), 1);
    session.activityAt = opened + elapsed;
  }
  assert.equal(active(opened + 20 * 60e3), 1);
});
