// 账号生命周期（issue #21）：account.add 必填组、account.remove（换号前移除）、
// 同组同平台唯一（ACC-add-01 / ACC-account-01）。
//
// 口径不是「接口能跑」，而是：
//   · 账号永远属于一个组；添加页能拿到「谁占了这个平台槽位」；
//   · account.list --group 只返回该组在用的账号；
//   · 移除不删历史行，只让槽位空出来，之后同平台可以换号；
//   · 旧库（#11 的表结构）升级后同样成立。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

let stage = "module initialization";
const onWindows = process.platform === "win32";
const trace = (message) => writeSync(2, `account.test.mjs: ${new Date().toISOString()}, PID ${process.pid}, ${message}\n`);
if (onWindows) {
  // The start line survives an external kill. Node fatal errors emit their
  // native and JavaScript stacks on stderr, even without the exit callback.
  process.report.filename = "stderr";
  process.report.excludeEnv = true;
  process.report.compact = true;
  process.report.reportOnFatalError = true;
  trace(`started, parent PID ${process.ppid}`);
}
process.prependListener("exit", (code) => {
  if (onWindows || code !== 0) trace(`exit code ${code}, stage ${stage}, resources ${process.getActiveResourcesInfo().join(", ")}`);
});

const HOME = mkdtempSync(join(tmpdir(), "vk-account-"));
process.env.HIFABU_HOME = HOME;
if (onWindows) trace(`fixture ${HOME}`);

function mark(nextStage) {
  stage = nextStage;
  if (onWindows) trace(stage);
}

const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { buildBootstrap, buildToday } = await import("../src/overview.mjs");
const { findCommand, parseArgs } = await import("../src/commands.mjs");
const { startDaemon } = await import("../src/daemon.mjs");
const { approvalPath } = await import("../src/approval.mjs");

const h = createCoreHandlers();

before(() => {
  mark("fixture migration");
  core.migrate();
  mark("running account tests");
});
after(() => {
  mark("closing fixture database");
  core.close();
  mark("fixture database closed");
});

function request(url, options = {}) {
  // Each daemon is scoped to a test. Let its last request release the socket
  // instead of keeping it in the global fetch pool during shutdown.
  return fetch(url, { ...options, headers: { ...options.headers, Connection: "close" } });
}

test("account.add 必填 group：命令表、handler、store 三层都不允许无组账号", () => {
  assert.throws(() => parseArgs(findCommand("account.add"), { platform: "tiktok", name: "无组" }), /缺少参数：group/);
  assert.throws(() => h["account.add"]({ platform: "tiktok", name: "无组" }), /要先选账号组/);
  assert.throws(() => store.addAccount({ platform: "tiktok", handle: "@无组" }), /要先选账号组/);

  const g = h["group.add"]({ name: "必填组" });
  const added = h["account.add"]({ platform: "tiktok", name: "一号", group: g.id });
  assert.equal(added.group.id, g.id);
  assert.match(added.next, /vk account reauth/);
});

test("ACC-add-01：组已锁定；已接入平台返回占用者，不能重复占槽位", () => {
  const g = h["group.add"]({ name: "添加账号组" }).id;
  const first = h["account.add"]({ platform: "bilibili", name: "一号", group: g });

  const list = h["account.list"]({ group: g });
  assert.deepEqual(list.group, { id: g, name: "添加账号组" }, "组由命令参数锁定，读回来的还是同一个组");
  assert.deepEqual(list.occupants.bilibili, { accountId: first.id, handle: list.accounts[0].handle, name: "一号" }, "核心返回占用者信息，页面据此灰掉平台");

  assert.throws(
    () => h["account.add"]({ platform: "bilibili", name: "二号", group: g }),
    (err) => /每个平台只能有一个/.test(err.message) && err.message.includes("一号") && err.message.includes(first.id) && /vk account remove/.test(err.hint),
    "冲突错误要说清被谁占用，并给出换号路径",
  );

  // 不同组各自有 bilibili 槽位，互不影响（ACC-account-01 的反向断言）。
  const other = h["group.add"]({ name: "另一组" }).id;
  h["account.add"]({ platform: "bilibili", name: "三号", group: other });
  assert.deepEqual(h["account.list"]({ group: g }).accounts.map((a) => a.display_name), ["一号"]);
  assert.deepEqual(h["account.list"]({ group: other }).accounts.map((a) => a.display_name), ["三号"]);
  assert.equal(h["account.list"]({ group: other }).occupants.bilibili.name, "三号");
});

test("ACC-account-01：account.list --group 只返回当前组在用账号；不带组时不混入其它组", () => {
  const h2 = createCoreHandlers();
  const a = h2["group.add"]({ name: "只看 A 组" }).id;
  const b = h2["group.add"]({ name: "只看 B 组" }).id;
  const inA = h2["account.add"]({ platform: "tiktok", name: "@A", group: a });
  const inB = h2["account.add"]({ platform: "tiktok", name: "@B", group: b });

  // 先切到 A 组，读 A 组；B 组的同平台账号不能出现。
  h2["group.use"]({ group: a });
  const aOnly = h2["account.list"]({ group: a });
  assert.deepEqual(aOnly.accounts.map((x) => x.id), [inA.id]);
  assert.equal(aOnly.accounts.some((x) => x.platform === "tiktok" && x.display_name === "@B"), false);
  assert.deepEqual(Object.keys(aOnly.occupants), ["tiktok"]);

  const bOnly = h2["account.list"]({ group: b });
  assert.deepEqual(bOnly.accounts.map((x) => x.id), [inB.id]);

  const all = h2["account.list"]().accounts;
  assert.ok(all.some((x) => x.id === inA.id) && all.some((x) => x.id === inB.id));
});

test("同组同平台唯一约束有数据库层兜底；移除后槽位空出可换号，历史发布仍在", () => {
  const g = h["group.add"]({ name: "换号组" }).id;
  const old = h["account.add"]({ platform: "xiaohongshu", name: "@旧号", group: g });
  const oldHandle = store.getAccount(old.id).handle;
  assert.throws(
    () =>
      core
        .open()
        .prepare("INSERT INTO account (id, platform, handle, created_at, group_id) VALUES ('raw1','xiaohongshu','@raw1',1,?)")
        .run(g),
    /UNIQUE/,
    "绕过 store 直接写也会被 (group_id, platform) 唯一索引拦下",
  );

  // 先留下一条已发布历史：移除账号不能把这条数据删掉。
  const work = store.createWork({ title: "换号前的作品", assetPath: "/tmp/a.mp4" });
  const { id: publishId } = store.createPublish({ timeSource: "user", workId: work.id, accountId: old.id });
  store.approvePublishes({ publishId });
  core.transitionPublish(publishId, "auto_running");
  core.transitionPublish(publishId, "published");

  const removed = h["account.remove"]({ accountId: old.id });
  assert.equal(removed.removed, true);
  assert.equal(removed.historyKept, 1);
  assert.deepEqual(removed.group, { id: g, name: "换号组" });

  assert.deepEqual(h["account.list"]({ group: g }).accounts, [], "移除后这个组读不到旧账号");
  assert.deepEqual(h["account.list"]({ group: g }).occupants, {});
  assert.equal(h["account.list"]().accounts.some((a) => a.id === old.id), false, "全局在用账号里也不应出现");
  assert.equal(store.getAccount(old.id), null, "getAccount 只返回在用账号");

  const row = core.open().prepare("SELECT removed_at FROM account WHERE id = ?").get(old.id);
  assert.ok(row.removed_at > 0, "行保留，removed_at 有值");
  assert.equal(store.getPublish(publishId).state, "published", "历史发布仍能通过 account_id 追到");
  assert.equal(store.getPublish(publishId).handle, oldHandle);

  // 同平台换号：唯一索引只约束在用账号，新号可以进同一个槽位。
  const next = h["account.add"]({ platform: "xiaohongshu", name: "@新号", group: g });
  assert.notEqual(next.id, old.id);
  assert.equal(next.existed, false);
  assert.deepEqual(h["account.list"]({ group: g }).accounts.map((a) => a.display_name), ["@新号"]);

  assert.throws(
    () =>
      core
        .open()
        .prepare("INSERT INTO account (id, platform, handle, created_at, group_id) VALUES ('raw2','xiaohongshu','@raw2',1,?)")
        .run(g),
    /UNIQUE/,
    "换号后同组同平台仍然是唯一",
  );

  assert.throws(() => h["account.remove"]({ accountId: old.id }), /已经移除/);
  assert.throws(() => h["account.remove"]({ accountId: "acc_nope" }), /没有这个账号/);
});

test("ACC-acctname-06：显式 handle 保留原有的幂等、跨组查重和复活行为", () => {
  const g = h["group.add"]({ name: "复活组" }).id;
  const other = h["group.add"]({ name: "另一个复活组" }).id;
  const add = (group, name) => h["account.add"]({ platform: "youtube", handle: "@revive", name, group });
  const first = add(g, "原名");
  assert.deepEqual(add(g, "另一个名字"), { id: first.id, existed: true, group: first.group, next: null });
  assert.equal(store.getAccount(first.id).display_name, "原名");
  assert.throws(() => add(other, "另一个名字"), /已经在账号组「复活组」里/);
  h["account.remove"]({ accountId: first.id });

  const again = add(g, "新名");
  assert.equal(again.id, first.id, "同一个 handle 不新造一行，旧历史不割裂");
  assert.equal(again.revived, true);
  assert.equal(store.getAccount(first.id).group_id, g);
  assert.equal(store.getAccount(first.id).handle, "@revive");
});

test("账号还有排队/在跑的发布时拒绝移除，避免移除后仍在后台发出去", () => {
  const g = h["group.add"]({ name: "排队组" }).id;
  const account = h["account.add"]({ platform: "tiktok", name: "@排队", group: g });
  const work = store.createWork({ title: "还没发的作品", assetPath: "/tmp/a.mp4" });
  const { id: publishId } = store.createPublish({ timeSource: "user", workId: work.id, accountId: account.id });
  const another = store.createWork({ title: "另一个待确认作品", assetPath: "/tmp/a.mp4" });
  const draft = store.createPublish({ timeSource: "user", workId: another.id, accountId: account.id });
  store.approvePublishes({ publishId }); // 人确认后才进队列（#146）；待确认的不会在后台发出去

  assert.throws(() => h["account.remove"]({ accountId: account.id }), /在队列里或正在跑/);
  assert.ok(store.getAccount(account.id));
  assert.equal(store.getPublish(draft.id).state, "pending_confirm");

  core.transitionPublish(publishId, "canceled", { reason: "test_cleanup" });
  const removed = h["account.remove"]({ accountId: account.id });
  assert.equal(removed.removed, true);
  assert.equal(removed.canceledCount, 1);
});

test("ACC-acctrm-01：移除取消待处理稿，保留历史，今天与概览不再显示这些稿", () => {
  const { id: groupId } = store.addGroup({ name: "移除平台稿" });
  const account = { platform: "tiktok", handle: "@remove-drafts", groupId };
  const { id: accountId } = store.addAccount(account);
  const conn = core.open();
  const create = (state) => {
    const { id: workId } = store.createWork({ title: state, assetPath: "/tmp/a.mp4" });
    const { id } = store.createPublish({ timeSource: "user", workId, accountId });
    conn.prepare("UPDATE publish SET state = ? WHERE id = ?").run(state, id);
    return id;
  };
  const pending = create("pending_confirm");
  const uncertain = create("notify_pending");
  conn.prepare("UPDATE publish SET error_code = 'result_unconfirmed' WHERE id = ?").run(uncertain);
  const draftIds = [pending, uncertain, ...["skipped", "blocked", "failed", "expired", "draft_pending"].map(create)];
  const sent = create("published");
  conn.prepare("UPDATE publish SET published_at = ? WHERE id = ?").run(Date.now() - 48 * 3600e3, sent);
  const limited = create("published_limited");
  const dropped = create("failed");
  store.dropPublish({ publishId: dropped });

  const today = () => buildToday({ groupId });
  const rollup = () => buildBootstrap().rollup.counts;
  assert.ok(today().awaiting.flatMap((w) => w.cuts.flatMap((c) => c.publishes)).some((p) => p.publishId === pending));
  assert.ok(today().problems.some((p) => p.publishId === uncertain));
  assert.ok(today().results.some((p) => p.publishId === sent));
  assert.ok(store.listDroppedPublishes(groupId).some((p) => p.publishId === dropped));
  const countBefore = rollup().publishes;

  const removed = h["account.remove"]({ accountId });
  assert.equal(removed.canceledCount, 7);
  assert.equal(removed.historyKept, 10);
  const cancellation = conn.prepare(
    `SELECT json_extract(payload_json, '$.reason') AS reason FROM event
      WHERE publish_id = ? AND type = 'publish.state_changed' AND json_extract(payload_json, '$.to') = 'canceled'`,
  );
  for (const id of draftIds) {
    assert.equal(store.getPublish(id).state, "canceled");
    assert.deepEqual(cancellation.all(id).map(({ reason }) => reason), ["账号已移除"]);
    assert.throws(
      () => h["publish.restore"]({ publishId: id }),
      { code: "account_removed", message: "这个账号已经移除，重新接入后再发" },
    );
  }
  assert.equal(store.getPublish(sent).state, "published");
  assert.equal(store.getPublish(limited).state, "published_limited");
  assert.equal(cancellation.get(dropped).reason, "你选了不发了");
  const { awaiting, problems, results, scheduled } = today();
  assert.deepEqual([awaiting, problems, results, scheduled, store.listDroppedPublishes(groupId)], [[], [], [], [], []]);
  assert.equal(buildBootstrap().groups.find((group) => group.id === groupId).counts.publishes, 0);
  assert.equal(rollup().publishes, countBefore - removed.historyKept);

  assert.equal(store.addAccount(account).id, accountId);
  assert.match(h["publish.restore"]({ publishId: uncertain }).reconfirmReason, /上次可能已经发出去了/);
});

test("ACC-acctrm-01：升级补收旧版已移除账号的稿，重复迁移不重复写事件", (t) => {
  const oldHome = mkdtempSync(join(tmpdir(), "vk-account-drafts-migrate-"));
  process.env.HIFABU_HOME = oldHome;
  core.close();
  t.after(() => {
    core.close();
    process.env.HIFABU_HOME = HOME;
  });
  core.migrate();
  const { id: groupId } = store.addGroup({ name: "旧版移除" });
  const removed = store.addAccount({ platform: "tiktok", handle: "@old", groupId });
  const active = store.addAccount({ platform: "bilibili", handle: "@live", groupId });
  const { id: workId } = store.createWork({ title: "旧版未收平台稿", assetPath: "/tmp/a.mp4" });
  const pending = store.createPublish({ timeSource: "user", workId, accountId: removed.id });
  const kept = store.createPublish({ timeSource: "user", workId, accountId: active.id });
  const conn = core.open();
  conn.prepare("DELETE FROM meta WHERE key = 'migration.removed_account_drafts'").run();
  conn.prepare("UPDATE account SET removed_at = ? WHERE id = ?").run(Date.now(), removed.id);
  core.close();

  assert.deepEqual(buildToday({ groupId }).awaiting[0].cuts[0].publishes.map((p) => p.publishId), [kept.id]);
  core.migrate();
  assert.equal(store.getPublish(pending.id).state, "canceled");
  assert.equal(store.getPublish(kept.id).state, "pending_confirm");
  core.migrate();
  const events = core.open().prepare("SELECT payload_json FROM event WHERE publish_id = ? AND type = 'publish.state_changed'").all(pending.id);
  assert.deepEqual(events.map(({ payload_json }) => JSON.parse(payload_json)), [
    { from: "pending_confirm", to: "canceled", reason: "账号已移除" },
  ]);
});

test("ACC-acctname-06：HTTP 接入的同名小红书各占自己的槽位，保留旧 handle", async (t) => {
  const daemon = await startDaemon({ offline: true, runQueue: false, port: 0, handlers: h });
  t.after(() => daemon.close());
  const base = `http://127.0.0.1:${daemon.port}`;
  const json = async (res) => ({ status: res.status, body: await res.json() });
  const post = (path, body) => request(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  const legacyGroup = store.addGroup({ name: "旧账号组" });
  const legacy = store.addAccount({ platform: "xiaohongshu", handle: "主号", displayName: "旧显示名", groupId: legacyGroup.id });
  const legacyRow = store.getAccount(legacy.id);
  const group = (await json(await post("/api/groups", { name: "A 组" }))).body;
  const other = (await json(await post("/api/groups", { name: "B 组" }))).body;
  const missingGroup = await json(await post("/api/accounts", { platform: "tiktok", name: "无组" }));
  assert.equal(missingGroup.status, 400);
  assert.match(missingGroup.body.error.message, /group/);

  const add = async (group) => json(await post("/api/accounts", { platform: "xiaohongshu", name: "主号", group: group.id }));
  const added = await add(group);
  const second = await add(other);
  assert.equal(added.status, 200);
  assert.equal(second.status, 200);
  assert.equal(added.body.existed, false);
  assert.equal(second.body.existed, false);
  assert.notEqual(added.body.id, second.body.id);

  const list = async (group) => (await request(`${base}/api/accounts?group=${encodeURIComponent(group.id)}`)).json();
  const listed = await list(group);
  const listedOther = await list(other);
  for (const [view, result] of [[listed, added], [listedOther, second]]) {
    assert.deepEqual(view.accounts.map((a) => [a.id, a.display_name]), [[result.body.id, "主号"]]);
    const [account] = view.accounts;
    assert.ok(account.handle && account.handle !== "主号");
    assert.deepEqual(view.occupants.xiaohongshu, { accountId: account.id, handle: account.handle, name: "主号" });
  }
  assert.notEqual(listed.accounts[0].handle, listedOther.accounts[0].handle);
  assert.deepEqual(store.getAccount(legacy.id), legacyRow);

  const taken = await add(group);
  assert.equal(taken.status, 400);
  assert.match(taken.body.error.message, /主号.*每个平台只能有一个/);

  const work = store.createWork({ title: "重复发布测试", assetPath: "/tmp/a.mp4" });
  const target = { workId: work.id, accountId: second.body.id };
  store.createPublish(target);
  assert.throws(() => store.createPublish(target), /已经发过 小红书 主号/);

  const removed = await json(await request(`${base}/api/accounts/${encodeURIComponent(added.body.id)}`, { method: "DELETE" }));
  assert.equal(removed.status, 200);
  assert.equal(removed.body.removed, true);

  const empty = await list(group);
  assert.deepEqual(empty.accounts, []);
  assert.deepEqual(empty.occupants, {});
});

test("ACC-acctname-06：手机确认页、GET /api/setup 和 vk setup 显示账号名", async (t) => {
  const daemon = await startDaemon({ offline: true, runQueue: false, port: 0, handlers: h });
  t.after(() => daemon.close());
  const group = h["group.add"]({ name: "确认页测试组" });
  const { id: accountId } = h["account.add"]({ platform: "xiaohongshu", name: "主号", group: group.id });
  const account = store.getAccount(accountId);
  h["group.use"]({ group: group.id });
  store.setAccountState(account.id, "expired");
  const work = store.createWork({ title: "手机确认测试", assetPath: "/tmp/a.mp4" });
  const { id } = store.createPublish({ timeSource: "user", workId: work.id, accountId: account.id, mode: "notify" });
  core.transitionPublish(id, "notify_pending", { reason: "manual" });

  const base = `http://127.0.0.1:${daemon.port}`;
  const approval = `${base}${approvalPath(id)}`;
  const page = await request(approval);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /小红书 主号 · notify_pending/);
  assert.ok(!html.includes(account.handle));

  const input = new URLSearchParams({ decision: "cancel" });
  const resultPage = await request(approval, { method: "POST", body: input });
  assert.equal(resultPage.status, 200);
  assert.match(await resultPage.text(), /小红书 主号/);

  const expected = "1 个账号登录态失效（小红书 主号）";
  const response = await request(`${base}/api/setup`);
  assert.equal(response.status, 200);
  const setup = await response.json();
  const checks = setup.steps.find((step) => step.id === "account").checks;
  assert.equal(checks.find((check) => check.id === "account.healthy").detail, expected);
  const cli = fileURLToPath(new URL("../../cli/src/hifabu.mjs", import.meta.url));
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [cli, "setup", "--human"], {
    env: { ...process.env, HIFABU_OFFLINE: "1" },
    timeout: 10_000,
  }).catch((error) => {
    t.diagnostic(`vk setup: exit code ${error.code}, signal ${error.signal}, killed ${error.killed}\nstdout: ${error.stdout}\nstderr: ${error.stderr}`);
    throw error;
  });
  assert.ok(stdout.includes(expected), `vk setup exited 0\nstdout: ${stdout}\nstderr: ${stderr}`);
  assert.ok(!stdout.includes(account.handle));
});

test("迁移 #11 旧库：补 removed_at，并把唯一索引换成只约束在用账号", () => {
  const oldHome = mkdtempSync(join(tmpdir(), "vk-account-migrate-"));
  process.env.HIFABU_HOME = oldHome;
  core.close();

  const { db } = core.ensureDirs();
  const legacy = new DatabaseSync(db);
  legacy.exec(`
    CREATE TABLE account_group (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
    CREATE TABLE account (
      id TEXT PRIMARY KEY, platform TEXT NOT NULL, handle TEXT NOT NULL, display_name TEXT,
      credential_ref TEXT, state TEXT NOT NULL DEFAULT 'ok', is_manual INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER, last_ok_at INTEGER, last_checked_at INTEGER, created_at INTEGER NOT NULL,
      group_id TEXT REFERENCES account_group(id), UNIQUE (platform, handle));
    CREATE UNIQUE INDEX idx_account_group_platform ON account(group_id, platform) WHERE group_id IS NOT NULL;
    INSERT INTO account (id, platform, handle, created_at) VALUES ('old1','tiktok','@old',1);
  `);
  legacy.close();

  core.migrate();
  core.migrate(); // 幂等

  const conn = core.open();
  const cols = conn.prepare("PRAGMA table_info(account)").all().map((c) => c.name);
  assert.ok(cols.includes("removed_at"), "旧库要补 removed_at 列");
  assert.ok(cols.includes("platform_name"), "旧库要补平台昵称列");
  assert.equal(store.getAccount("old1").platform_name, null, "旧库不能把接入名当平台昵称");
  const index = conn.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_account_group_platform'").get();
  assert.match(index.sql, /removed_at/, "旧索引谓词必须被替换，否则移除后换号会被旧索引拦下");
  assert.equal(store.listAccounts().length, 1, "旧账号一个都不能少");

  core.close();
  process.env.HIFABU_HOME = HOME;
});
