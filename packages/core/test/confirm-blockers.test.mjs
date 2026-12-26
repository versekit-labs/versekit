// 确认成片：问题现算写在行上、缺稿看得见、带问题的不能确认（ACC-confirm-fb-02/03/04/06/09）。
// 只用临时库和假适配器，不碰任何真实账号或平台。
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-confirm-blockers-"));

const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const { shownArgs } = await import("./approve-shown.mjs");
const cards = await import("../src/cards.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { startDaemon } = await import("../src/daemon.mjs");
const { handleCardEvent } = await import("../src/notify.mjs");
const { preflight: shipinhaoPreflight } = await import("../../adapter-shipinhao/src/index.mjs");

const PLATFORMS = ["bilibili", "xiaohongshu", "tiktok"];
const h = createCoreHandlers({ adapters: PLATFORMS.map((platform) => ({ platform })), log: () => {} });
const db = () => core.open();
const stateOf = (id) => store.getPublish(id).state;
const dir = mkdtempSync(join(tmpdir(), "vk-confirm-assets-"));
let seq = 0;
before(() => core.migrate());

const file = (name) => {
  const p = join(dir, name);
  writeFileSync(p, `fixture ${name}`);
  return p;
};

/** 一个组（B站、小红书、TikTok 各一个号）+ 一支成片；accounts 控制哪几个号建出平台稿。 */
function fixture({ apply = true, copy = undefined } = {}) {
  const k = ++seq;
  const group = store.addGroup({ name: `问题组 ${k}` });
  store.useGroup(group.id);
  const acc = Object.fromEntries(PLATFORMS.map((p) => [p, store.addAccount({ platform: p, handle: `@${p}${k}`, groupId: group.id }).id]));
  const w = store.upsertWork({ title: `问题作品 ${k}`, cuts: [{ title: "长片", ...(copy ? { copy } : {}), versions: [{ language: "zh", asset: file(`c-${k}.mp4`) }] }] });
  const work = store.showWork(w.id);
  const cutId = work.cuts[0].id;
  const applied = apply ? h["plan.apply"]({ cutId }) : null;
  const pub = applied ? Object.fromEntries(applied.created.map((c) => [c.platform, c.publishId])) : {};
  return { group, acc, workId: w.id, cutId, pub };
}
const loggedIn = (id) => db().prepare("UPDATE account SET last_ok_at = ? WHERE id = ?").run(Date.now() - 864e5, id);
const expire = (id) => { loggedIn(id); store.setAccountState(id, "expired"); };
const view = (f) => h["work.show"]({ workId: f.workId }).work.cuts[0];

test("ACC-partial-01 视频号预检失败写在行上，三条里确认两条，改完可单独确认", async () => {
  const f = fixture({ apply: false });
  const shipinhao = store.addAccount({ platform: "shipinhao", handle: "视频号", groupId: f.group.id });
  const handlers = createCoreHandlers({ adapters: [
    ...PLATFORMS.map((platform) => ({ platform })), { platform: "shipinhao", adapter: { preflight: shipinhaoPreflight } },
  ], offline: true });
  const { created } = handlers["plan.apply"]({ cutId: f.cutId, accounts: [shipinhao.id, f.acc.bilibili, f.acc.xiaohongshu] });
  const bad = created.find((p) => p.platform === "shipinhao").publishId;
  handlers["publish.edit"]({ publishId: bad, title: "长".repeat(17) });
  const cut = () => handlers["work.show"]({ workId: f.workId }).work.cuts[0];
  const [blocker] = cut().publishes.find((p) => p.id === bad).blockers;
  assert.equal(blocker.code, "preflight_failed");
  assert.equal(blocker.field, "title");
  assert.equal(blocker.blocksConfirm, true);
  assert.match(blocker.message, /短标题.*超过 16 字.*17 字/);
  const awaiting = handlers.today({}).awaiting.flatMap((w) => w.cuts).find((c) => c.cutId === f.cutId);
  assert.deepEqual(awaiting.publishes.find((p) => p.publishId === bad).blockers, [blocker]);
  assert.throws(() => handlers["publish.now"]({ publishId: bad }), (e) => e.code === "publish_blocked" && e.blockers[0].code === "preflight_failed");

  const daemon = await startDaemon({ handlers, port: 0, runQueue: false, offline: true });
  try {
    const vk = fileURLToPath(new URL("../../cli/src/hifabu.mjs", import.meta.url));
    const shown = shownArgs({ cutId: f.cutId, blocked: new Set([bad]) });
    const { stdout } = await promisify(execFile)(process.execPath, [vk, "publish", "approve", "--cut", f.cutId, "--at", String(shown.at), "--seen", shown.seen.join(","), "--human"]);
    assert.match(stdout, /已确认 2 条；视频号：短标题.*没带上/);
    assert.doesNotMatch(stdout, /这次没有确认任何一条/);
  } finally {
    await daemon.close();
  }
  assert.deepEqual(created.map((p) => [p.platform, stateOf(p.publishId)]).sort(), [
    ["bilibili", "queued"], ["shipinhao", "pending_confirm"], ["xiaohongshu", "queued"],
  ]);
  assert.throws(() => handlers["publish.approve"]({ cutId: f.cutId }), (e) =>
    e.code === "publish_blocked" && e.blocked.length === 1 && /视频号：短标题.*这次没有确认任何一条/.test(e.message));
  handlers["publish.edit"]({ publishId: bad, title: "短题", body: "长".repeat(951) });
  assert.deepEqual(cut().publishes.find((p) => p.id === bad).blockers.map((b) => b.field), ["body"]);
  handlers["publish.edit"]({ publishId: bad, body: "短正文" });
  assert.deepEqual(cut().publishes.find((p) => p.id === bad).blockers, []);
  assert.equal(handlers["publish.approve"](shownArgs({ publishId: bad })).approved[0].state, "queued");
});

test("ACC-relogin-01 按成片确认：过期的和正常的一起排队，被封禁的照旧留在待确认", () => {
  const f = fixture();
  expire(f.acc.bilibili);
  store.setAccountState(f.acc.xiaohongshu, "banned");
  const res = h["publish.approve"]({ cutId: f.cutId, when: "now" });
  assert.deepEqual(res.approved.map((a) => a.platform).sort(), ["bilibili", "tiktok"]);
  assert.equal(res.approved.find((a) => a.platform === "bilibili").waitingForLogin, true);
  assert.equal(res.blocked.length, 1);
  assert.equal(res.blocked[0].platform, "xiaohongshu");
  assert.match(res.blocked[0].reason, /账号被平台封禁/);
  assert.equal(stateOf(f.pub.xiaohongshu), "pending_confirm");
  assert.equal(stateOf(f.pub.bilibili), "queued");
  assert.equal(db().prepare("SELECT COUNT(*) n FROM run WHERE target_id = ? AND state = 'queued'").get(f.pub.bilibili).n, 1);
});

test("ACC-confirm-fb-03 按单条确认（带不带 now 都算）：带问题的拒绝并留在待确认，错误里有原因", () => {
  const f = fixture({ copy: { title: "字".repeat(25) } });
  for (const call of [
    () => h["publish.approve"]({ publishId: f.pub.xiaohongshu }),
    () => h["publish.approve"]({ publishId: f.pub.xiaohongshu, when: "now" }),
    () => h["publish.now"]({ publishId: f.pub.xiaohongshu }),
  ]) {
    assert.throws(call, (e) => e.code === "publish_blocked" && e.platform === "xiaohongshu" && /标题 25 字，小红书最多 20 字/.test(e.reason) && e.nextStep === "改短");
  }
  assert.equal(stateOf(f.pub.xiaohongshu), "pending_confirm");
});

test("ACC-confirm-fb-03 整支都有问题：报错而不是静默，全部留在待确认", () => {
  const f = fixture();
  for (const p of PLATFORMS) store.setAccountState(f.acc[p], "banned");
  assert.throws(() => h["publish.approve"]({ cutId: f.cutId }), (e) => e.code === "publish_blocked" && e.blocked.length === 3);
  for (const p of PLATFORMS) assert.equal(stateOf(f.pub[p]), "pending_confirm");
});

test("ACC-relogin-01 HTTP：从未登录的账号可以单条确认，封禁的 400 仍带原因和下一步", async () => {
  const f = fixture();
  store.setAccountState(f.acc.bilibili, "banned");
  store.setAccountState(f.acc.xiaohongshu, "expired");
  const { join: j } = await import("node:path");
  const daemon = await startDaemon({ runQueue: false, port: 0, socketPath: j(process.env.HIFABU_HOME, "vk.sock"), handlers: h, offline: true });
  const post = (path, body) => fetch(`http://127.0.0.1:${daemon.port}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    const one = await post("/api/publishes/approve", { publishId: f.pub.bilibili });
    assert.equal(one.status, 400);
    assert.equal(one.body.error.code, "publish_blocked");
    assert.equal(one.body.error.platform, "bilibili");
    assert.equal(one.body.error.nextStep, "换号或申诉解封");
    assert.ok(one.body.error.blockers.length);
    const loggedOut = await post("/api/publishes/approve", shownArgs({ publishId: f.pub.xiaohongshu }));
    assert.equal(loggedOut.status, 200);
    assert.equal(loggedOut.body.approved[0].waitingForLogin, true);
    const cut = await post("/api/publishes/approve", shownArgs({ cutId: f.cutId }));
    assert.equal(cut.status, 200);
    assert.equal(cut.body.blocked[0].platform, "bilibili");
    assert.equal(stateOf(f.pub.bilibili), "pending_confirm");
  } finally {
    await daemon.close();
  }
});

test("ACC-relogin-01 飞书卡片：过期账号算进可确认条数，回执说明等待重新登录", async () => {
  const f = fixture();
  expire(f.acc.bilibili);
  db().prepare("DELETE FROM command_audit").run();
  const rows = ["bilibili", "tiktok"].map((p) => ({ publishId: f.pub[p], platform: p, title: "标题", body: "", tags: [], at: Date.now() + 36e5, blockers: store.publishBlockers([f.pub[p]])[f.pub[p]] }));
  const card = cards.buildConfirmCard({ cut: { id: f.cutId, title: "长片" }, index: 1, total: 1, workTitle: "作品", rows, ...store.confirmChoice({ cutId: f.cutId }) });
  const t = JSON.stringify(card);
  assert.match(t, /确认后，等你重新登录B站后发。回到发布机那台电脑上，在 Hifabu 的「系统」页重新登录B站。/);
  assert.match(t, /这支有 2 条可以确认/);
  const blocked = { ...rows[0], blockers: [{ code: "account_banned", message: "封禁", blocksConfirm: true }] };
  const allBad = cards.buildConfirmCard({ cut: { id: f.cutId, title: "长片" }, index: 1, total: 1, workTitle: "作品", rows: [blocked] });
  assert.equal(cards.callbackValues(allBad).filter((v) => v.cmd === "publish.approve").length, 0, "全部有问题时没有确认按钮");
  const withMissing = cards.buildConfirmCard({ cut: { id: f.cutId, title: "长片" }, index: 1, total: 1, workTitle: "作品", rows, groupId: f.group.id,
    missing: [{ accountId: "acc_unavailable", reason: "小红书 · 近期排不进去", canApply: false }] });
  assert.match(JSON.stringify(withMissing), /小红书 · 近期排不进去/);
  assert.doesNotMatch(JSON.stringify(withMissing), /这一项要在发布机的作品页处理|补上缺的|到电脑上点|手机打开/);

  // 飞书点击与其他端走同一条人工确认命令。
  const updates = [];
  const channel = { channel: "feishu", send: async () => ({ messageId: "m" }), updateCard: async (u) => updates.push(u) };
  const binding = { external_user_id: "ou_owner" };
  const value = cards.callbackValues(card).find((v) => v.cmd === "publish.approve");
  const handlers = { ...h };
  const res = await handleCardEvent({ evt: { action_value: value, operator_id: "ou_owner", message_id: "om1" }, channel, binding, handlers });
  assert.equal(res.ok, true);
  assert.match(JSON.stringify(updates[0].card), /已确认，等你重新登录B站后发。.*系统.*重新登录B站/);
  assert.equal(stateOf(f.pub.bilibili), "queued");
});

test("ACC-confirm-fb-04 缺稿看得见：旧规则造的缺小红书稿的成片，missing 里有「送到时没生成」和 canApply，补上后变成平台稿", () => {
  const f = fixture({ apply: false });
  // 旧规则下小红书没建出来：只给 B站、TikTok 建稿。
  h["plan.apply"]({ cutId: f.cutId, accounts: [f.acc.bilibili, f.acc.tiktok] });
  const cut = view(f);
  assert.deepEqual(cut.missing, [{
    accountId: f.acc.xiaohongshu, platform: "xiaohongshu", handle: `@xiaohongshu${seq}`, accountName: `@xiaohongshu${seq}`,
    reason: "小红书 · 送到时没生成", code: "not_generated", canApply: true,
  }]);
  const today = h.today({});
  const awaiting = today.awaiting.flatMap((w) => w.cuts).find((c) => c.cutId === f.cutId);
  assert.equal(awaiting.missing.length, 1, "今天页用的概览同样带 missing");
  assert.ok(awaiting.publishes.every((p) => Array.isArray(p.blockers)));

  h["plan.apply"]({ cutId: f.cutId, accounts: [f.acc.xiaohongshu] });
  const after = view(f);
  assert.deepEqual(after.missing, []);
  assert.ok(after.publishes.some((p) => p.platform === "xiaohongshu" && p.state === "pending_confirm"));
});

test("ACC-confirm-fb-04 没适配器的平台写原因、不能补；没有缺稿时 missing 是空数组", () => {
  const f = fixture();
  assert.deepEqual(view(f).missing, []);
  store.addAccount({ platform: "douyin", handle: `@d${seq}`, groupId: f.group.id });
  const [m] = view(f).missing;
  assert.equal(m.platform, "douyin");
  assert.equal(m.canApply, false);
  assert.match(m.reason, /没有 douyin 适配器/);
});

test("ACC-confirm-fb-02/06 blockers 只出现在待确认的稿上；全部处理后现算为空", () => {
  const f = fixture();
  expire(f.acc.tiktok);
  assert.deepEqual(view(f).publishes.find((p) => p.platform === "tiktok").blockers.map((b) => b.code), ["account_expired"]);
  assert.deepEqual(view(f).publishes.find((p) => p.platform === "bilibili").blockers, []);
  store.setAccountState(f.acc.tiktok, "ok");
  h["publish.approve"](shownArgs({ cutId: f.cutId }));
  assert.ok(view(f).publishes.every((p) => p.blockers.length === 0));
});
