// 手机拍板的两段逻辑：卡片长什么样、按钮点了会发生什么。
// 这些测试不碰飞书、不碰网络——通道是注入的假对象，所以能断言得很细。
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-notify-"));

const core = await import("../src/index.mjs");
const { buildHandlers, checkAccount } = await import("../src/adapters.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { applyPublishResult, recordSnapshot } = await import("../src/publish-flow.mjs");
const { createRunner } = await import("../src/runner.mjs");
const { buildEventCard, resultCard, cardActions, cardButtonCount } = await import("../src/cards.mjs");
const { deliverPending, executeAction, handleCardEvent } = await import("../src/notify.mjs");
const { addAccount, addGroup, getAccount, renameAccount } = await import("../src/store.mjs");
const { verifyApproval } = await import("../src/approval.mjs");
const { readConfig, writeConfig } = await import("../src/config.mjs");

const db = () => core.open();
let n = 0;

function seed(platform = "tiktok") {
  const k = ++n;
  db().prepare("INSERT INTO account (id, platform, handle, created_at) VALUES (?,?,?,?)").run(`a${k}`, platform, `@h${k}`, Date.now());
  db().prepare("INSERT INTO work (id, title, asset_path, created_at) VALUES (?,?,?,?)").run(`w${k}`, `第 ${k} 条`, "/tmp/a.mp4", Date.now());
  db()
    .prepare("INSERT INTO publish (id, work_id, account_id, state, created_at, updated_at) VALUES (?,?,?,'failed',?,?)")
    .run(`p${k}`, `w${k}`, `a${k}`, Date.now(), Date.now());
  const eventId = core.emit({
    type: "publish.failed",
    severity: "warn",
    publishId: `p${k}`,
    payload: { code: "flaky_ui" },
    dedupeKey: `test:${k}`,
  });
  return { publishId: `p${k}`, eventId, accountId: `a${k}` };
}

const fakeChannel = (failTimes = 0) => {
  const sent = [];
  const updates = [];
  let failures = failTimes;
  return {
    channel: "feishu",
    sent,
    updates,
    async send(payload) {
      if (failures-- > 0) throw new Error("网络抖动");
      sent.push(payload);
      return { messageId: `om_${sent.length}` };
    },
    async updateCard(payload) {
      updates.push(payload);
    },
  };
};

before(() => core.migrate());

beforeEach(() => {
  db().exec("DELETE FROM delivery; DELETE FROM event; DELETE FROM command_audit; DELETE FROM run; DELETE FROM post_snapshot; DELETE FROM post; DELETE FROM snapshot; DELETE FROM followup; DELETE FROM publish; DELETE FROM work; DELETE FROM account;");
});

// ---------------------------------------------------------------- 卡片

test("发布失败卡片：一句话结论 + 最多三个按钮，按钮带 24h 过期与幂等键", () => {
  const now = 1_700_000_000_000;
  const event = { id: "evt_1", type: "publish.failed", severity: "warn", publish_id: "p1", payload: { code: "flaky_ui" } };
  const publish = { id: "p1", platform: "tiktok", handle: "@me", title: "第一条" };
  const card = buildEventCard(event, { publish, now });

  assert.ok(cardButtonCount(card) <= 3);
  assert.match(JSON.stringify(card), /发布失败/);
  const button = card.elements.find((e) => e.tag === "action").actions[0];
  assert.equal(button.value.cmd, "publish.retry");
  assert.equal(button.value.args.publishId, "p1");
  assert.equal(button.value.exp, now + 24 * 3600e3);
  assert.match(button.value.key, /evt_1/);
  // 卡片不该出现内部路径 / 凭证 / open_id
  assert.doesNotMatch(JSON.stringify(card), /ou_|\/Users\/|cookie|token/i);
});

test("ACC-aigc-04 B 站卡片写明要勾声明或加入指定合集，并打开对应创作中心", () => {
  const publish = { id: "p1", platform: "bilibili", title: "第一条", external_id: "BV1yy411c7mF" };
  const event = { id: "evt_followup", type: "publish.needs_followup", severity: "warn" };
  const actions = (card) => card.elements.find((element) => element.tag === "action").actions;
  const ai = { ...event, payload: { kind: "declare_ai_generated" } };
  const card = buildEventCard(ai, { publish });
  assert.match(card.header.title.content, /B 站：给这条勾上 AI 生成声明/);
  assert.match(card.elements[0].text.content, /「第一条」已经发出。这条是 AI 生成的内容.*勾上「AI 生成内容」/);
  assert.equal(actions(card)[0].text.content, "打开这条的编辑页");
  assert.equal(actions(card)[0].url, "https://member.bilibili.com/platform/upload/video/frame?type=edit&bvid=BV1yy411c7mF");
  assert.equal(actions(card)[1].text.content, "已经勾好了");
  assert.deepEqual(actions(card)[1].value.args, { publishId: publish.id, followupKind: "declare_ai_generated" });

  const archives = "https://member.bilibili.com/platform/upload-manager/article";
  assert.equal(actions(buildEventCard(ai, { publish: { ...publish, external_id: null } }))[0].url, archives);
  const collection = buildEventCard({ ...event, payload: { kind: "add_to_collection", hint: "创作中心：加入合集「出海」" } }, { publish });
  assert.match(collection.header.title.content, /B 站：把这条加入合集/);
  assert.match(collection.elements[0].text.content, /请到创作中心把这条加入「出海」/);
  assert.equal(actions(collection)[0].text.content, "打开创作中心");
  assert.equal(actions(collection)[0].url, archives);
  assert.equal(actions(collection)[1].text.content, "已经加好了");
  assert.deepEqual(actions(collection)[1].value.args, { publishId: publish.id, followupKind: "add_to_collection" });
  assert.equal(buildEventCard({ ...event, payload: { kind: "upload_captions" } }, { publish }), null);
});

test("ACC-aigc-03/04 历史字幕提醒无声关闭，两种手动提醒各发一次且分别确认", async () => {
  const { publishId } = seed("bilibili");
  const { publishId: youtubeId } = seed("youtube");
  db().exec("DELETE FROM event");
  db().prepare("UPDATE publish SET state = 'auto_running', overrides_json = ? WHERE id = ?")
    .run(JSON.stringify({ title: "B 站投稿标题" }), publishId);
  const result = {
    id: "BV1yy411c7mF", url: "https://www.bilibili.com/video/BV1yy411c7mF/", visibility: "public", state: "published",
    followups: [{ kind: "declare_ai_generated", hint: "勾声明" }, { kind: "add_to_collection", hint: "创作中心：加入合集「合集名」" }],
  };
  assert.equal(applyPublishResult(publishId, result, undefined, { collect: false }).followups.length, 2);
  assert.deepEqual(applyPublishResult(publishId, result, undefined, { collect: false }).followups, []);

  const addLegacy = db().prepare("INSERT INTO followup (id, publish_id, kind) VALUES (?, ?, 'upload_captions')");
  addLegacy.run("old-bili", publishId);
  addLegacy.run("old-yt", youtubeId);
  const oldEvent = core.emit({ type: "publish.needs_followup", publishId, payload: { kind: "upload_captions" } });
  const eventsBefore = db().prepare("SELECT COUNT(*) AS n FROM event").get().n;
  core.migrate();
  const readFollowup = db().prepare("SELECT state, done_at FROM followup WHERE id = ?");
  const retired = readFollowup.get("old-bili");
  assert.equal(retired.state, "waived");
  assert.ok(Number.isInteger(retired.done_at));
  assert.equal(readFollowup.get("old-yt").state, "open");
  core.migrate();
  assert.deepEqual(readFollowup.get("old-bili"), retired);
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM event").get().n, eventsBefore);

  const channel = fakeChannel();
  const binding = { external_user_id: "ou_1" };
  const handlers = createCoreHandlers();
  assert.equal((await deliverPending({ channel, binding })).sent, 2);
  assert.equal((await deliverPending({ channel, binding })).sent, 0);
  assert.equal(db().prepare("SELECT state FROM delivery WHERE event_id = ?").get(oldEvent).state, "skipped");
  const aiIndex = channel.sent.findIndex(({ card }) => card.header.title.content.includes("AI 生成声明"));
  const { card } = channel.sent[aiIndex];
  assert.match(card.elements[0].text.content, /「B 站投稿标题」已经发出/);
  const evt = { action_value: cardActions(card)[0], operator_id: binding.external_user_id, message_id: `om_${aiIndex + 1}` };
  assert.equal((await handleCardEvent({ evt, channel, binding, handlers })).ok, true);
  assert.equal(channel.updates[0].messageId, evt.message_id);
  assert.match(channel.updates[0].card.elements[0].text.content, /已勾选 AI 生成声明/);
  assert.equal(cardButtonCount(channel.updates[0].card), 0);
  const states = () => db().prepare("SELECT kind, state FROM followup WHERE publish_id = ? ORDER BY kind").all(publishId).map(({ kind, state }) => [kind, state]);
  assert.deepEqual(states(), [["add_to_collection", "open"], ["declare_ai_generated", "done"], ["upload_captions", "waived"]]);
  assert.equal((await executeAction({ action: evt.action_value, operator: evt.operator_id, binding, handlers })).duplicate, true);
  const collection = channel.sent.find(({ card }) => card.header.title.content.includes("加入合集"));
  assert.equal((await executeAction({ action: cardActions(collection.card)[0], operator: evt.operator_id, binding, handlers })).ok, true);
  assert.deepEqual(states(), [["add_to_collection", "done"], ["declare_ai_generated", "done"], ["upload_captions", "waived"]]);
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM event WHERE type = 'publish.acked' AND publish_id = ?").get(publishId).n, 2);
});

test("ACC-card-06 登录失效卡指向发布机系统页，只保留转手动", () => {
  const event = {
    id: "evt_2",
    type: "account.expired",
    severity: "critical",
    payload: { accountId: "a1", platform: "douyin", handle: "@me", detail: "登录已过期，请运行 vk account reauth a1" },
  };
  const card = buildEventCard(event, { account: { platform: "douyin", display_name: "抖音主号" } });
  assert.equal(card.header.template, "red");
  assert.deepEqual(cardActions(card).map((action) => action.cmd), ["account.mode"]);
  assert.equal(cardButtonCount(buildEventCard({ ...event, payload: { platform: "douyin" } })), 0);
  const shown = card.elements[0].text.content;
  assert.match(shown, /抖音 抖音主号 登录已失效/);
  assert.match(shown, /回到发布机那台电脑上，在 Hifabu 的「系统」页重新登录抖音/);
  assert.doesNotMatch(shown, /这台电脑|弹出|打开登录页|douyin|@me|\bvk\s/);
});

test("ACC-card-02 发布机离线和日报卡片使用界面指引", () => {
  const offline = buildEventCard({ type: "system.dead" });
  assert.equal(offline.elements[0].text.content, "发布机那台电脑可能关机或睡眠了。开机后 Hifabu 会自己恢复，排好的不会丢。");
  const digest = buildEventCard({ type: "digest.daily" });
  assert.match(digest.elements[0].text.content, /「数据」页/);
  const event = buildEventCard({ type: "publish.failed", payload: { platform: "bilibili", handle: "@internal", message: "去控制台运行 hifabu publish retry 1" } });
  for (const card of [offline, digest, event]) {
    assert.doesNotMatch(card.elements[0].text.content, /控制台|\b(?:vk|hifabu)\s+[a-z]/i);
  }
  assert.match(event.elements[0].text.content, /B站/);
  assert.doesNotMatch(event.elements[0].text.content, /bilibili|@internal/);
});

test("内部 trace 不生成卡片，避免半夜吵醒人", () => {
  for (const type of ["publish.state_changed", "run.interrupted", "system.alive"]) {
    assert.equal(buildEventCard({ id: "x", type, severity: "info", payload: {} }), null);
  }
});

test("执行结果卡片把按钮收起来", () => {
  const card = resultCard("已处理", "已重新排队。", { ok: true });
  assert.equal(cardButtonCount(card), 0);
  assert.match(JSON.stringify(card), /已重新排队/);
});

const refreshCollectCard = async (accountList) => {
  const { publishId, accountId } = seed();
  const now = Date.now();
  let at = now + 2;
  const externalId = "7200000000000000001";
  const publishedAt = now - 3600e3;
  db().prepare("DELETE FROM event").run();
  db().prepare("UPDATE publish SET state = 'published', external_id = ?, published_at = ? WHERE id = ?").run(externalId, publishedAt, publishId);
  const metrics = { play: 12_345, like: 0, comment: 12 };
  recordSnapshot({ publishId, source: "api", status: "ok", capturedAt: now - 31 * 60e3, metrics });
  core.emit({ type: "collect.degraded", severity: "warn", publishId });
  const channel = fakeChannel();
  const binding = { external_user_id: "ou_owner" };
  await deliverPending({ channel, binding, now: now + 1 });
  const action = cardActions(channel.sent[0].card).find((v) => v.cmd === "collect.now");
  const evt = { operator_id: binding.external_user_id, message_id: "om_1", action_value: action };
  const adapters = accountList ? [{ platform: "tiktok", list: "web", collect: "none", adapter: {
    async list({ pageBudget, beforePage, onPage }) {
      assert.equal(pageBudget, 1);
      assert.equal(await beforePage(), true);
      const posts = [{ externalId, publishedAt, source: "api", status: "ok", metrics }];
      onPage(posts);
      return { posts, pages: 1, complete: true };
    },
  } }] : [];
  const handlers = createCoreHandlers({ adapters, collectClock: { now: () => at } });
  const [clicked, duplicate] = await Promise.all([
    handleCardEvent({ evt, channel, binding, handlers, now: now + 2 }),
    handleCardEvent({ evt, channel, binding, handlers, now: now + 3 }),
  ]);
  assert.equal(clicked.ok, true);
  assert.equal(duplicate.duplicate, true);
  await deliverPending({ channel, binding, now: now + 4 });
  assert.equal(channel.updates.length, 0, "任务完成前不显示历史数字");

  at = now + 5;
  const runner = createRunner({ now: () => at, handlers: {
    ...handlers,
    collect: () => recordSnapshot({ publishId, source: "api", status: "ok", capturedAt: at, metrics }),
  } });
  if (accountList) {
    const run = db().prepare("SELECT kind, lane FROM run").get();
    assert.deepEqual({ ...run }, { kind: "list_head", lane: accountId });
  }
  assert.equal(await runner.tick(), 1);
  assert.equal(db().prepare("SELECT COUNT(*) AS count FROM post_snapshot").get().count, 1);
  await deliverPending({ channel, binding, now: now + 6 });
  await deliverPending({ channel, binding, now: now + 7 });
  assert.equal(channel.sent.length, 1);
  assert.equal(channel.updates.length, 1);
  assert.equal(channel.updates[0].messageId, "om_1");
  const result = JSON.stringify(channel.updates[0].card);
  assert.match(result, /播放 12,345 · 点赞 0 · 评论 12/);
  assert.doesNotMatch(result, /播放 41|稍后刷新/);
};

test("ACC-card-09 重抓指标未变、没有新快照，也在原卡更新数字", () => refreshCollectCard(false));
test("ACC-data-02 按账号翻首屏后，飞书卡片仍按作品检查时间更新", () => refreshCollectCard(true));

// ---------------------------------------------------------------- 投递

test("ACC-card-10 发布失败和需要处理卡只带手机能访问的审批链接", async (t) => {
  const config = readConfig();
  const publicUrl = process.env.HIFABU_PUBLIC_URL;
  const legacyUrl = process.env.VK_PUBLIC_URL;
  const lanIp = "192.168.1.20";
  let hasLan = true;
  t.mock.method(os, "networkInterfaces", () => hasLan ? { en0: [{ family: "IPv4", internal: false, address: lanIp }] } : {});
  syncBuiltinESMExports();
  delete process.env.VK_PUBLIC_URL;
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    writeConfig(config);
    if (publicUrl === undefined) delete process.env.HIFABU_PUBLIC_URL;
    else process.env.HIFABU_PUBLIC_URL = publicUrl;
    if (legacyUrl !== undefined) process.env.VK_PUBLIC_URL = legacyUrl;
  });

  const scenarios = [
    { name: "默认配置", server: { host: "127.0.0.1" } },
    { name: "未配置监听地址" },
    { name: "环境变量的公网地址优先", env: "https://env.example.test/", server: { host: "127.0.0.1", public_url: "https://config.example.test" }, origin: "https://env.example.test" },
    { name: "配置文件的公网地址", server: { host: "127.0.0.1", public_url: "https://config.example.test" }, origin: "https://config.example.test" },
    { name: "监听局域网", server: { host: "0.0.0.0", port: 9876 }, origin: `http://${lanIp}:9876` },
    { name: "没有可用的局域网地址", server: { host: "0.0.0.0" }, noLan: true },
    { name: "监听 localhost", server: { host: "localhost" } },
    { name: "公网地址实际指向 localhost", server: { public_url: "http://localhost:8787" } },
    { name: "公网地址实际指向 127.0.0.1", env: "http://127.0.0.1:8787" },
    { name: "公网地址不是 HTTP", env: "file:///a" },
  ];

  for (const { name, server, env, origin, noLan } of scenarios) {
    await t.test(name, async () => {
      hasLan = !noLan;
      writeConfig({ server });
      if (env === undefined) delete process.env.HIFABU_PUBLIC_URL;
      else process.env.HIFABU_PUBLIC_URL = env;

      const { publishId } = seed();
      core.emit({ type: "publish.needs_human", publishId });
      const channel = fakeChannel();
      const binding = { external_user_id: "ou_1" };
      assert.equal((await deliverPending({ channel, binding })).sent, 2);
      for (const { card } of channel.sent) {
        const actions = card.elements.find((e) => e.tag === "action").actions;
        const linkButtons = actions.filter((a) => a.url || a.text.content === "手机打开");
        assert.doesNotMatch(JSON.stringify(card), /127\.0\.0\.1|localhost/i);
        assert.equal(linkButtons.length, origin ? 1 : 0);
        assert.ok(actions.some((a) => a.value?.cmd === "publish.retry"));
        if (origin) {
          assert.equal(linkButtons[0].text.content, "手机打开");
          const url = new URL(linkButtons[0].url);
          assert.equal(url.origin, origin);
          assert.match(url.pathname, /^\/a\/[^/]+$/);
          assert.equal(verifyApproval(url.pathname.slice(3)).p, publishId);
        }
      }
      const failed = channel.sent.find(({ card }) => card.header.title.content.endsWith("发布失败"));
      assert.match(failed.card.elements[0].text.content, /可以直接点重试。/);
      assert.doesNotMatch(failed.card.elements[0].text.content, /在手机上重试|到电脑上看现场/);
    });
  }
});

test("ACC-acctname-06：登录失效事件投递时用当前账号名，旧事件载荷只有内部 handle 也能显示", async () => {
  const group = addGroup({ name: "卡片账号组" });
  const { id } = addAccount({ groupId: group.id, platform: "xiaohongshu", displayName: "旧名" });
  const { handle } = getAccount(id);
  const adapter = { platform: "xiaohongshu", adapter: { check: async () => ({ state: "expired" }) } };
  await checkAccount([adapter], id);
  const event = db().prepare("SELECT payload_json FROM event WHERE type = 'account.expired'").get();
  assert.equal(JSON.parse(event.payload_json).handle, handle);
  renameAccount(id, "主号");

  const channel = fakeChannel();
  const delivery = await deliverPending({ channel, binding: { external_user_id: "ou_1" } });
  assert.equal(delivery.sent, 1);
  const card = channel.sent[0].card;
  const rendered = JSON.stringify(card);
  assert.match(rendered, /小红书 主号 登录已失效/);
  assert.ok(!rendered.includes(handle));
  assert.ok(!rendered.includes("旧名"));
  assert.equal(card.elements.find((element) => element.tag === "action").actions[0].value.args.accountId, id);
});

test("TikTok 待核对卡的重试提示指向 TikTok，刷新后两个按钮都使用新幂等键", () => {
  const event = { id: "evt_tiktok", type: "publish.needs_human", payload: { reason: "result_unconfirmed" } };
  const publish = { id: "p_tiktok", platform: "tiktok", state: "notify_pending", error_code: "result_unconfirmed" };
  const actionKey = "evt_tiktok:refreshed";
  const card = buildEventCard(event, { publish, actionKey });
  const actions = card.elements.find((element) => element.tag === "action").actions;
  assert.deepEqual(actions.map((action) => action.value.cmd), ["publish.confirm", "publish.retry"]);
  assert.ok(actions.every((action) => action.value.key.startsWith(actionKey)));
  assert.match(actions[1].confirm.text.content, /TikTok 的作品管理/);
});

test("同一事件只投递一次；再跑一遍不会重复发", async () => {
  const { eventId } = seed();
  const channel = fakeChannel();
  const binding = { external_user_id: "ou_1" };

  const first = await deliverPending({ channel, binding });
  assert.equal(first.sent, 1);
  assert.equal(channel.sent[0].openId, "ou_1");
  assert.equal(channel.sent[0].idempotencyKey, `event:${eventId}`.slice(0, 50));

  const second = await deliverPending({ channel, binding });
  assert.equal(second.sent, 0);
  assert.equal(channel.sent.length, 1);
  assert.equal(db().prepare("SELECT COUNT(*) n FROM delivery WHERE event_id=?").get(eventId).n, 1);
});

test("ACC-card-08 发布事件和登录失效事件都读取最新账号名，官方接口使用品牌名", async () => {
  const { accountId } = seed("tiktok-api");
  db().prepare("UPDATE account SET display_name='新名字', state='expired' WHERE id=?").run(accountId);
  core.emit({ type: "account.expired", payload: {
    accountId, platform: "tiktok-api", handle: "@历史账号", detail: "@历史账号 需要重新登录。",
  } });
  const channel = fakeChannel();
  const { sent } = await deliverPending({ channel, binding: { external_user_id: "ou_1" } });
  assert.equal(sent, 2);
  for (const { card } of channel.sent) {
    assert.match(card.elements[0].text.content, /TikTok 新名字/);
    assert.doesNotMatch(card.elements[0].text.content, /tiktok-api|@历史账号|@h\d+/);
  }
});

test("ACC-card-08 暂停发布的事件在投递和过期重画时均显示当前账号名", async () => {
  const { publishId, accountId } = seed("douyin");
  db().exec("DELETE FROM event");
  db().prepare("UPDATE publish SET state='queued' WHERE id=?").run(publishId);
  db().prepare("UPDATE account SET handle='raw.handle_x9', display_name='我的抖音号', is_manual=1 WHERE id=?").run(accountId);
  const { publish } = buildHandlers([{ platform: "douyin", publish: "auto", adapter: {
    respectsPause: true,
    pausedWhy: "抖音要你在发布机的窗口里手动过一下验证",
    publish: () => assert.fail("暂停中的账号不能执行发布"),
  } }]);
  assert.deepEqual(await publish({ target_id: publishId }), { state: "notify_pending", error: "account_paused" });
  const detailEvent = db().prepare("SELECT id, payload_json FROM event WHERE json_extract(payload_json, '$.error_code') = 'account_paused'").get();
  const detailPayload = JSON.parse(detailEvent.payload_json);
  assert.match(detailPayload.message, /账号 我的抖音号 已被暂停自动发布/);
  assert.doesNotMatch(detailPayload.message, /raw\.handle_x9/);

  const channel = fakeChannel();
  const binding = { external_user_id: "ou_1" };
  assert.equal((await deliverPending({ channel, binding })).sent, 2);
  for (const { card } of channel.sent) {
    assert.match(card.elements[0].text.content, /抖音 我的抖音号/);
    assert.match(card.elements[0].text.content, /暂停自动发布/);
    assert.doesNotMatch(card.elements[0].text.content, /raw\.handle_x9|account_paused/);
  }
  const detailed = channel.sent.find(({ card }) => card.elements[0].text.content.includes("手动过一下验证"));
  assert.ok(detailed, "保留平台给出的处理指引");
  const action = cardActions(detailed.card).find((a) => a.cmd === "publish.retry");
  const messageId = `om_${channel.sent.indexOf(detailed) + 1}`;
  db().prepare("UPDATE account SET display_name='新抖音号' WHERE id=?").run(accountId);
  detailPayload.message = detailPayload.message.replace("我的抖音号", "previous.handle_x9");
  db().prepare("UPDATE event SET payload_json=? WHERE id=?").run(JSON.stringify(detailPayload), detailEvent.id);
  const eventRows = db().prepare("SELECT * FROM event ORDER BY id").all();
  const res = await handleCardEvent({
    evt: { action_value: action, operator_id: binding.external_user_id, message_id: messageId },
    channel, binding, now: action.exp + 1,
    handlers: { "publish.retry": () => assert.fail("过期点击不能执行重试") },
  });
  assert.equal(res.message, "卡片已刷新，再点一次");
  assert.equal(channel.updates.length, 1);
  assert.equal(channel.updates[0].messageId, messageId);
  const shown = channel.updates[0].card.elements[1].text.content;
  assert.match(shown, /抖音 新抖音号/);
  assert.match(shown, /手动过一下验证/);
  assert.doesNotMatch(shown, /raw\.handle_x9|previous\.handle_x9|我的抖音号|account_paused/);
  assert.deepEqual(db().prepare("SELECT * FROM event ORDER BY id").all(), eventRows);
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM command_audit").get().n, 0);
});

test("发送失败会记 failed，并在冷却后重试，不会静默丢掉", async () => {
  const { eventId } = seed();
  const channel = fakeChannel(1);
  const binding = { external_user_id: "ou_1" };

  await deliverPending({ channel, binding });
  assert.equal(db().prepare("SELECT state, attempted FROM delivery WHERE event_id=?").get(eventId).state, "failed");

  // 冷却没到：不重试
  await deliverPending({ channel, binding });
  assert.equal(channel.sent.length, 0);

  // 冷却到了：重试并成功
  await deliverPending({ channel, binding, now: Date.now() + 120e3 });
  assert.equal(channel.sent.length, 1);
  assert.equal(db().prepare("SELECT state FROM delivery WHERE event_id=?").get(eventId).state, "sent");
});

test("没配对就不投递，也不写 delivery", async () => {
  seed();
  const channel = fakeChannel();
  const res = await deliverPending({ channel, binding: null });
  assert.equal(res.skipped, "unbound");
  assert.equal(channel.sent.length, 0);
  assert.equal(db().prepare("SELECT COUNT(*) n FROM delivery").get().n, 0);
});

// ---------------------------------------------------------------- 按钮

test("点按钮执行命令，并写一条带幂等键的审计", async () => {
  const { publishId } = seed();
  let calls = 0;
  const handlers = { "publish.retry": async (args) => { calls++; return { publishId: args.publishId, state: "queued" }; } };
  const action = { cmd: "publish.retry", args: { publishId }, exp: Date.now() + 60e3, key: "card:1:retry" };

  const first = await executeAction({ action, operator: "ou_1", binding: { external_user_id: "ou_1" }, handlers });
  assert.equal(first.ok, true);
  assert.match(first.message, /重新排队/);
  assert.equal(calls, 1);

  const second = await executeAction({ action, operator: "ou_1", binding: { external_user_id: "ou_1" }, handlers });
  assert.equal(second.duplicate, true);
  assert.equal(calls, 1, "同一张卡点两次只能执行一次");

  const audit = db().prepare("SELECT * FROM command_audit WHERE idempotency_key=?").get("card:1:retry");
  assert.equal(audit.result, "ok");
  assert.equal(audit.origin, "feishu");
  assert.equal(audit.actor, "feishu:ou_1");
});

test("过期按钮、别人的按钮、非远程命令一律拒绝", async () => {
  const handlers = { "publish.retry": async () => ({}) };
  const base = { args: { publishId: "p1" }, key: "k" };

  const expired = await executeAction({
    action: { ...base, cmd: "publish.retry", exp: Date.now() - 1 },
    operator: "ou_1",
    binding: { external_user_id: "ou_1" },
    handlers,
  });
  assert.equal(expired.ok, false);
  assert.equal(expired.code, "expired");

  const wrongUser = await executeAction({
    action: { ...base, cmd: "publish.retry", exp: Date.now() + 60e3 },
    operator: "ou_2",
    binding: { external_user_id: "ou_1" },
    handlers,
  });
  assert.equal(wrongUser.ok, false);

  const local = await executeAction({
    action: { cmd: "init", args: {}, exp: Date.now() + 60e3, key: "k2" },
    operator: "ou_1",
    binding: { external_user_id: "ou_1" },
    handlers,
  });
  assert.equal(local.ok, false);
  assert.match(local.message, /只能在电脑上执行/);
});

test("ACC-card-01 过期重试按钮只更新原事件卡，已经发布的稿不给重试入口", async () => {
  const { publishId, accountId } = seed("bilibili");
  const channel = fakeChannel();
  const binding = { external_user_id: "ou_1" };
  await deliverPending({ channel, binding });
  const action = cardActions(channel.sent[0].card)[0];
  const evt = { action_value: action, operator_id: "ou_1", message_id: "om_1" };
  const handlers = { "publish.retry": () => assert.fail("过期点击不能执行重试") };
  const now = action.exp + 1;
  db().prepare("UPDATE account SET display_name='新名字' WHERE id=?").run(accountId);
  const res = await handleCardEvent({ evt, channel, binding, handlers, now });
  assert.equal(res.message, "卡片已刷新，再点一次");
  const update = channel.updates[0];
  assert.equal(update.messageId, evt.message_id);
  assert.match(JSON.stringify(update.card), /B站 新名字/);
  assert.ok(cardActions(update.card)[0].exp > now);
  assert.equal(db().prepare("SELECT COUNT(*) n FROM command_audit").get().n, 0);

  db().prepare("UPDATE publish SET state='published' WHERE id=?").run(publishId);
  await handleCardEvent({ evt, channel, binding, handlers, now });
  assert.deepEqual(cardActions(channel.updates[1].card), []);
  assert.match(JSON.stringify(channel.updates[1].card), /这张卡片太旧了，到发布机的「今天」页处理/);
  assert.equal(channel.sent.length, 1);
});

test("ACC-card-02 旧版重新授权按钮的回执显示系统页指引，隐藏原命令提示", async () => {
  const { accountId } = seed("youtube");
  const channel = fakeChannel();
  const now = Date.now();
  const action = { cmd: "account.reauth", args: { accountId }, exp: now + 1 };
  await handleCardEvent({
    evt: { action_value: action, operator_id: "ou_1", message_id: "om_login" },
    channel, binding: { external_user_id: "ou_1" }, now,
    handlers: { "account.reauth": () => ({ started: false, next: `vk account reauth ${accountId}` }) },
  });
  const shown = channel.updates[0].card.elements[0].text.content;
  assert.match(shown, /回到发布机那台电脑上，在 Hifabu 的「系统」页重新登录YouTube/);
  assert.doesNotMatch(shown, /\bvk\s/);
});

test("命令报错时返回原因，并留一条 error 审计", async () => {
  const handlers = { "publish.retry": async () => { throw new Error("这条已经发布成功，不需要重试"); } };
  const action = { cmd: "publish.retry", args: { publishId: "p1" }, exp: Date.now() + 60e3, key: "k3" };
  const res = await executeAction({ action, operator: "ou_1", binding: { external_user_id: "ou_1" }, handlers });
  assert.equal(res.ok, false);
  assert.match(res.message, /已经发布成功/);
  assert.equal(db().prepare("SELECT result FROM command_audit WHERE idempotency_key='k3'").get().result, "error");
});

test("ACC-confirm-busy-03 整批和单条确认遇到真实写锁，原按钮与有效期保留，放锁后点一次只排一个任务", async () => {
  const { createWork, createPublish } = await import("../src/store.mjs");
  const now = Date.now();
  const groupId = addGroup({ name: "等锁重试" }).id;
  const account = addAccount({ groupId, platform: "bilibili", handle: "@busy-card" });
  const handlers = createCoreHandlers({ adapters: [{ platform: "bilibili" }], offline: true });
  const channel = fakeChannel();
  const binding = { external_user_id: "ou_busy" };
  const click = (value, at = now) => handleCardEvent({
    evt: { action_value: value, operator_id: "ou_busy", message_id: "om_busy" },
    channel, binding, handlers, now: at,
  });
  const message = "发布机正忙，这次什么都没排，请再点一次";
  for (const cmd of ["publish.approve", "publish.now"]) {
    const work = createWork({ title: cmd, assetPath: `/tmp/${cmd}.mp4` });
    const { id: publishId, cutId } = createPublish({ workId: work.id, accountId: account.id, scheduledAt: now + 3 * 3600e3, timeSource: "system" });
    await click({ cmd: "card.show", args: { cutId }, exp: now + 60e3 });
    const action = cmd === "publish.approve"
      ? cardActions(channel.updates.at(-1).card).find((a) => a.cmd === cmd && !a.args.when)
      : { cmd, args: { publishId }, key: "retry-now", exp: now + 60e3 };
    const audit = () => db().prepare("SELECT result FROM command_audit WHERE idempotency_key = ?").get(action.key)?.result;
    const taskCount = () => db().prepare("SELECT COUNT(*) AS n FROM run WHERE kind = 'publish' AND target_id = ?").get(publishId).n;
    const lock = new DatabaseSync(core.paths().db);
    try {
      lock.exec("BEGIN IMMEDIATE");
      const busy = await click(action, now + 1000);
      assert.deepEqual(busy, { ok: false, code: "publish_busy", message });
      assert.ok(JSON.stringify(channel.updates.at(-1).card).includes(message));
      const retry = cardActions(channel.updates.at(-1).card).find((a) => a.cmd === cmd && a.args.when === action.args.when);
      assert.deepEqual(retry, action);
      assert.equal(audit(), undefined, "写锁还在时既不会吃掉幂等键，也不会让审计错误盖掉忙碌提示");
      assert.equal(taskCount(), 0);
    } finally {
      lock.close();
    }
    assert.equal((await click(action, now + 2000)).ok, true);
    assert.equal(audit(), "ok");
    assert.equal((await click(action, now + 3000)).duplicate, true);
    assert.equal(taskCount(), 1);
  }
});

test("ACC-confirm-busy-02 确认后飞书审计写入失败仍显示成功，重投不新增任务", async (t) => {
  const { createWork, createPublish } = await import("../src/store.mjs");
  const now = Date.now();
  const groupId = addGroup({ name: "确认后审计失败" }).id;
  const { id: accountId } = addAccount({ groupId, platform: "bilibili", handle: "@audit-card" });
  const work = createWork({ title: "排期已提交", assetPath: "/tmp/audit-card.mp4" });
  const { cutId, id: publishId } = createPublish({ workId: work.id, accountId, scheduledAt: now + 3600e3, timeSource: "user" });
  const handlers = createCoreHandlers({ adapters: [{ platform: "bilibili" }], offline: true });
  const conn = db();
  const prepare = conn.prepare.bind(conn);
  t.mock.method(conn, "prepare", (sql) => {
    if (sql.startsWith("INSERT OR IGNORE INTO command_audit")) throw new Error("审计写不进去");
    return prepare(sql);
  });
  const channel = fakeChannel(), logs = [];
  const evt = {
    action_value: { cmd: "publish.approve", args: { cutId }, key: "audit-failed", exp: now + 60000 },
    operator_id: "ou_1", message_id: "om_audit",
  };
  const click = () => handleCardEvent({ evt, channel, binding: { external_user_id: "ou_1" }, handlers, now, log: (line) => logs.push(line) });
  assert.equal((await click()).ok, true);
  assert.match(JSON.stringify(channel.updates.at(-1).card), /已确认 1 条/);
  assert.match(logs.join("\n"), /审计写入失败/);
  assert.equal((await click()).result.already, true);
  assert.equal(prepare("SELECT COUNT(*) AS n FROM run WHERE kind = 'publish' AND target_id = ?").get(publishId).n, 1);
});

test("ACC-publish-at-06 确认卡显示顺延的原定时间，人工改期后移除", async () => {
  const { createWork, createPublish } = await import("../src/store.mjs");
  const { formatWhen } = await import("../src/cards.mjs");
  const now = Date.now();
  const groupId = addGroup({ name: "指定时间的卡片" }).id;
  const account = addAccount({ groupId, platform: "bilibili", handle: "@schedule-card" });
  const work = createWork({ title: "已经顺延的成片", assetPath: "/tmp/card.mp4" });
  const requestedAt = now + 3600e3;
  const scheduledAt = requestedAt + 20 * 60e3;
  const { id: publishId, cutId } = createPublish({ workId: work.id, accountId: account.id, requestedAt, scheduledAt });
  const channel = fakeChannel();
  const binding = { external_user_id: "ou_times" };
  const evt = { action_value: { cmd: "card.show", args: { cutId }, exp: now + 60e3 }, operator_id: "ou_times", message_id: "om_times" };
  const handlers = createCoreHandlers({ adapters: [{ platform: "bilibili", adapter: { ready: () => null } }] });
  const show = async (at = now) => {
    await handleCardEvent({ evt: { ...evt, action_value: { ...evt.action_value, exp: at + 60e3 } }, channel, binding, handlers, now: at });
    return JSON.stringify(channel.updates.at(-1).card);
  };
  const card = await show();
  assert.ok(card.includes(formatWhen(scheduledAt, now)));
  assert.ok(card.includes(`原定${formatWhen(requestedAt, now)}，已顺延`));
  const after = scheduledAt + 60e3;
  const expired = await show(after);
  assert.ok(expired.includes(formatWhen(after + 60e3, after)));
  assert.ok(expired.includes(`原定${formatWhen(requestedAt, after)}，已顺延`));
  const shown = handlers["work.show"]({ workId: work.id, group: groupId }).work.cuts[0];
  const manual = scheduledAt + 3600e3;
  handlers["cut.edit"]({ cutId, rev: shown.rev, platforms: { [publishId]: { at: manual } } });
  assert.doesNotMatch(await show(), /原定/);
});
