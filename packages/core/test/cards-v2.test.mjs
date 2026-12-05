// 飞书确认卡片（#150，ACC-v2-card-01…04）。
//
// 红线：只用 fixture 和假的发送函数（下面的 fakeChannel），不往任何真实飞书会话发消息，
// 也不碰任何平台的真实账号。时间用假时钟钉住，不靠真的等 30 秒。
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-cards-v2-"));

const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const cards = await import("../src/cards.mjs");
const { deliverPending, handleCardEvent, NEW_WORK_DELAY_MS } = await import("../src/notify.mjs");
const { publishInputFor } = await import("../src/publish-flow.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { normalizeFormValue } = await import("../../channel-feishu/src/index.mjs");

const db = () => core.open();
const H = 3600e3;
const OPERATOR = "ou_owner";
const PLATFORMS = ["douyin", "bilibili", "xiaohongshu"];
const adapters = [...PLATFORMS, "youtube", "tiktok", "tiktok-api"].map((platform) => ({ platform }));
const handlers = createCoreHandlers({ adapters, offline: true, log: () => {} });
const binding = { external_user_id: OPERATOR };

before(() => core.migrate());

/** 假通道：按发生顺序记下每一次 send / update，什么都不会真的发出去。 */
function fakeChannel() {
  const log = [];
  let n = 0;
  return {
    channel: "feishu",
    log,
    sent: () => log.filter((e) => e.op === "send"),
    updates: () => log.filter((e) => e.op === "update"),
    async send({ card, openId }) {
      assert.equal(openId, OPERATOR);
      const messageId = `om_${++n}`;
      log.push({ op: "send", messageId, card });
      return { messageId };
    },
    async updateCard({ messageId, card }) {
      log.push({ op: "update", messageId, card });
      return { ok: true };
    },
  };
}

let seq = 0;
/**
 * 一个账号组 + 三个平台账号 + 一个作品两支成片（长片、短片），每支成片每个平台一条平台稿。
 * 事件的 created_at 钉在 T0，deliverPending 用假时钟推进。
 */
function fixture({ groupName = null, twoGroups = false } = {}) {
  // 每个用例从空库开始：账号组数量会改变卡片标题，旧夹具留下的组与事件会互相串。
  db().exec(
    `DELETE FROM delivery; DELETE FROM event; DELETE FROM command_audit; DELETE FROM run; DELETE FROM snapshot;
     DELETE FROM publish; DELETE FROM cut_version; DELETE FROM cut; DELETE FROM work; DELETE FROM account; DELETE FROM account_group;`,
  );
  const k = ++seq;
  const groupId = store.addGroup({ name: groupName ?? `卡片组 ${k}` }).id;
  if (twoGroups) store.addGroup({ name: `另一组 ${k}` });
  const acc = Object.fromEntries(PLATFORMS.map((p) => [p, store.addAccount({ platform: p, handle: `@${p}${k}`, groupId }).id]));
  const w = store.upsertWork({
    title: `露营小记 ${k}`,
    source: `/tmp/cards-v2-${k}.mp4`,
    cuts: [
      { title: "长片", versions: [{ language: "zh", asset: `/tmp/cards-v2-${k}-long.mp4` }] },
      { title: "短片一", versions: [{ language: "zh", asset: `/tmp/cards-v2-${k}-short.mp4` }] },
    ],
  });
  const cutIds = db().prepare("SELECT id FROM cut WHERE work_id = ? ORDER BY position").all(w.id).map((r) => r.id);
  const at = Date.now() + 5 * H;
  const pubs = {};
  cutIds.forEach((cutId, ci) => {
    for (const p of PLATFORMS) {
      pubs[`${ci}:${p}`] = store.createPublish({ workId: w.id, cutId, accountId: acc[p], scheduledAt: at + ci * H + PLATFORMS.indexOf(p) * 20 * 60e3 }).id;
    }
  });
  const eventRow = db().prepare("SELECT * FROM event WHERE type='work.awaiting_confirm' AND dedupe_key=?").get(`work:${w.id}:awaiting_confirm`);
  const T0 = 1_800_000_000_000;
  db().prepare("UPDATE event SET created_at = ? WHERE id = ?").run(T0, eventRow.id);
  return { workId: w.id, cutIds, pubs, groupId, acc, T0, eventId: eventRow.id, title: `露营小记 ${k}` };
}

const cb = (card, cmd) => cards.callbackValues(card).find((v) => v.cmd === cmd);
const click = (channel, card, cmd, { messageId = "om_click", form = undefined, operator = OPERATOR, value = null, now = Date.now(), commandHandlers = handlers } = {}) => {
  const v = value ?? cb(card, cmd);
  assert.ok(v, `卡片上没有 ${cmd} 按钮`);
  return handleCardEvent({ evt: { action_value: v, operator_id: operator, message_id: messageId, form_value: form }, channel, binding, handlers: commandHandlers, now });
};
const text = (card) => JSON.stringify(card);
const stateOf = (id) => store.getPublish(id).state;

test("ACC-ytvis-01 飞书只在 YouTube 改稿表单里选择可见范围，保存走 publish.edit", async () => {
  const f = fixture();
  const cutId = f.cutIds[0];
  const { id: accountId } = store.addAccount({ platform: "youtube", handle: "@yt", groupId: f.groupId });
  const { id: publishId } = store.createPublish({ workId: f.workId, cutId, accountId, scheduledAt: Date.now() + H });
  const ch = fakeChannel();
  const first = await deliverNewWork(f, ch);
  await click(ch, first, "card.edit");
  const edit = ch.updates().at(-1).card;
  const selectors = edit.body.elements.find((e) => e.tag === "form").elements.filter((e) => e.tag === "select_static");
  assert.equal(selectors.length, 1);
  const [select] = selectors;
  assert.equal(select.name, "visibility_youtube");
  assert.equal(select.initial_option, "public");
  assert.deepEqual(select.options.map(({ value, text }) => [value, text.content]), [
    ["public", "公开"], ["friends", "不公开（有链接的人能看）"], ["private", "私享（只有你）"],
  ]);
  const submitted = await click(ch, edit, "publish.edit", { form: { [select.name]: "friends" } });
  assert.equal(submitted.ok, true);
  assert.equal(store.getPublish(publishId).visibility, "friends");
  assert.equal(store.getPublish(f.pubs["0:douyin"]).visibility, "public");
  assert.equal(db().prepare("SELECT COUNT(*) n FROM command_audit WHERE name='publish.edit' AND json_extract(args_json, '$.visibility')='friends' AND result='ok'").get().n, 1);
  const confirm = ch.updates().at(-1).card;
  assert.match(text(confirm), /不公开/);
  await click(ch, confirm, "card.edit", { now: Date.now() + 1e3 });
  const reopened = ch.updates().at(-1).card;
  assert.equal(reopened.body.elements.find((e) => e.tag === "form").elements.find((e) => e.name === select.name).initial_option, "friends");
});

/** 把新作品卡片发出来（假时钟 T0+31s），返回它。 */
async function deliverNewWork(f, channel) {
  const res = await deliverPending({ channel, binding, handlers, now: f.T0 + NEW_WORK_DELAY_MS + 1e3 });
  assert.equal(res.sent, 1);
  return channel.sent().at(-1).card;
}

// ---------------------------------------------------------------- ACC-v2-card-01

test("ACC-v2-card-01 第一条待确认平台稿发 work.awaiting_confirm，一个作品只发一次", () => {
  const f = fixture();
  const events = db().prepare("SELECT * FROM event WHERE type='work.awaiting_confirm' AND payload_json LIKE ?").all(`%${f.workId}%`);
  assert.equal(events.length, 1, "两支成片六条平台稿，也只有一个事件");
  assert.equal(events[0].dedupe_key, `work:${f.workId}:awaiting_confirm`);
});

test("ACC-card-03 新作品第一张就是确认卡，数量按投递那一刻的状态算", async () => {
  const f = fixture();
  const ch = fakeChannel();
  assert.equal((await deliverPending({ channel: ch, binding, now: f.T0 + NEW_WORK_DELAY_MS - 1 })).sent, 0, "不满 30 秒先等一批平台稿建完");
  assert.equal(ch.sent().length, 0);

  // 等待期间又有一条被别处取消：卡片上的数字是投递时的真实状态，不是事件里的旧数。
  db().prepare("UPDATE publish SET state='canceled' WHERE id = ?").run(f.pubs["1:bilibili"]);
  const sentAt = f.T0 + 45e3;
  assert.ok(sentAt - f.T0 <= 60e3, "1 分钟内");
  const res = await deliverPending({ channel: ch, binding, now: sentAt });
  assert.equal(res.sent, 1);
  const card = ch.sent()[0].card;
  assert.equal(card.header.title.content, `新到 ${f.title}，5 条等你确认`);
  assert.equal(card.header.subtitle.content, "长片 · 第 1 支，共 2 支");
  assert.equal(cb(card, "publish.approve").args.cutId, f.cutIds[0]);
  assert.doesNotMatch(text(card), /开始确认/);
  assert.match(text(card), /AI 生成的内容，每个平台都会按要求标注/);
  assert.equal(db().prepare("SELECT COUNT(*) n FROM run WHERE kind = 'publish'").get().n, 0);

  assert.equal((await deliverPending({ channel: ch, binding, now: sentAt + 5e3 })).sent, 0, "同一个事件不会发两次");
});

test("ACC-aigc-02 作品不是 AI 生成时，确认卡只保留发布提醒", async () => {
  const f = fixture();
  store.setWorkAiGenerated(f.workId, false);
  const card = await deliverNewWork(f, fakeChannel());
  assert.doesNotMatch(text(card), /AI 生成的内容/);
  assert.match(text(card), /没确认的到时间也不会发/);
});

test("ACC-v2-card-01 投递时已经没有待确认的：不发、不重试", async () => {
  const f = fixture();
  db().prepare("UPDATE publish SET state='canceled' WHERE work_id = ?").run(f.workId);
  const ch = fakeChannel();
  assert.equal((await deliverPending({ channel: ch, binding, now: f.T0 + 40e3 })).sent, 0);
  assert.equal(db().prepare("SELECT state FROM delivery WHERE event_id = ?").get(f.eventId).state, "skipped");
  assert.equal((await deliverPending({ channel: ch, binding, now: f.T0 + 90e3 })).considered, 0, "已记为 skipped，不再每 5 秒重判");
});

test("ACC-xhs-confirm-04 小红书随成片确认，处理完才发下一支", async () => {
  const f = fixture();
  const ch = fakeChannel();
  const first = await deliverNewWork(f, ch);
  assert.equal(ch.sent().length, 1);
  assert.equal(first.header.subtitle.content, "长片 · 第 1 支，共 2 支");
  await click(ch, first, "publish.approve", { messageId: "om_1" });
  const order = ch.log.map((e) => `${e.op}:${e.messageId}`);
  assert.deepEqual(order, ["send:om_1", "update:om_1", "send:om_2"]);
  assert.match(text(first), /\*\*小红书\*\*/);
  assert.equal(stateOf(f.pubs["0:douyin"]), "queued");
  assert.equal(stateOf(f.pubs["0:xiaohongshu"]), "queued");
  const second = ch.sent()[1].card;
  assert.equal(second.header.title.content, "短片一 · 第 2 支，共 2 支");
  assert.equal(ch.sent().length, 2);

  await click(ch, second, "publish.skip", { messageId: "om_second" });
  assert.ok(PLATFORMS.every((p) => stateOf(f.pubs[`1:${p}`]) === "skipped"), "先不发：整支（含小红书）都跳过");
  assert.equal(ch.sent().length, 2, "没有更多了，不再发卡片");
});

test("ACC-v2-card-01 守护进程重启后点旧卡片：下一张从数据库推，不会重发已处理的", async () => {
  const f = fixture();
  const ch = fakeChannel();
  const first = await deliverNewWork(f, ch);
  store.skipCut({ cutId: f.cutIds[0] }); // 在电脑上先处理了
  await click(ch, first, "publish.skip", { messageId: "om_stale" });
  assert.equal(ch.sent().length, 2);
  assert.equal(ch.sent()[1].card.header.title.content, "短片一 · 第 2 支，共 2 支", "这支已经处理完了：不重发它，直接是下一支");
});

test("ACC-card-03 已投递的旧入口可以在原消息打开确认卡", async () => {
  const f = fixture();
  const ch = fakeChannel();
  const legacy = cards.buildNewWorkCard({ workId: f.workId, workTitle: f.title, cutCount: 2, publishCount: 6, eventId: f.eventId });
  await click(ch, legacy, "card.review", { messageId: "om_legacy" });
  assert.equal(ch.sent().length, 0);
  assert.equal(ch.updates()[0].messageId, "om_legacy");
  assert.equal(cb(ch.updates()[0].card, "publish.approve").args.cutId, f.cutIds[0]);
});

// ---------------------------------------------------------------- ACC-v2-card-02

test("ACC-v2-card-02 确认卡片结构：schema 2.0、原地更新、每个平台稿一行、按钮带命令与幂等键", async () => {
  const f = fixture();
  const now = 1_800_000_100_000;
  store.editPublish({ publishId: f.pubs["0:douyin"], title: "抖音专属标题", now: now - 1 });
  const card = cards.buildConfirmCard({
    cut: { id: f.cutIds[0], title: "长片" },
    index: 1,
    total: 2,
    workTitle: f.title,
    rows: [
      { publishId: "p1", platform: "douyin", title: "抖音标题", at: now + H },
      { publishId: "p2", platform: "bilibili", title: "B站标题", at: now + 25 * H },
    ],
    now,
  });
  assert.equal(card.schema, "2.0");
  assert.equal(card.config.update_multi, true);
  assert.equal(card.header.template, "yellow");
  assert.equal(card.header.title.content, "长片 · 第 1 支，共 2 支");
  const rows = card.body.elements.filter((e) => e.tag === "markdown" && /^\*\*/.test(e.content));
  assert.equal(rows.length, 2, "平台行按实际平台稿生成，不是固定 6 行");
  assert.match(rows[0].content, /\*\*抖音\*\*　抖音标题\n<font color='grey'>.*\d\d:\d\d<\/font>/);
  assert.match(rows[1].content, /\*\*B站\*\*　B站标题/);
  assert.equal(card.body.elements.filter((e) => e.tag === "hr").length, 1);

  const [approvalRow, actionsRow] = card.body.elements.filter((e) => e.tag === "column_set");
  const [approve, immediate] = approvalRow.columns.map((column) => column.elements[0]);
  assert.equal(approve.type, "primary");
  assert.equal(approve.text.content, "按时间发");
  assert.equal(immediate.text.content, "现在发");
  assert.deepEqual(approve.behaviors[0].value.args, { cutId: f.cutIds[0] });
  assert.equal(approve.behaviors[0].value.cmd, "publish.approve");
  assert.equal(approve.behaviors[0].value.exp, now + cards.CARD_TTL_MS);
  assert.ok(approve.behaviors[0].value.key);
  const cols = actionsRow.columns;
  assert.deepEqual(cols.map((c) => c.elements[0].text.content), ["改标题、正文或时间", "这支先不发"]);
  assert.deepEqual(cols.map((c) => c.elements[0].behaviors[0].value.cmd), ["card.edit", "publish.skip"]);
});

test("ACC-v2-card-02 实际发出的确认卡片：每条待确认平台稿一行，标题用改过的", async () => {
  const f = fixture();
  store.editPublish({ publishId: f.pubs["0:douyin"], title: "抖音专属标题" });
  db().prepare("UPDATE publish SET state='canceled' WHERE id = ?").run(f.pubs["0:bilibili"]);
  const ch = fakeChannel();
  const card = await deliverNewWork(f, ch);
  const rows = card.body.elements.filter((e) => e.tag === "markdown" && /^\*\*/.test(e.content));
  assert.equal(rows.length, 2);
  assert.match(rows[0].content, /\*\*抖音\*\*　抖音专属标题/);
  assert.match(rows[1].content, /\*\*小红书\*\*/);
  assert.match(text(card), /这支有 2 条可以确认/);
});

test("ACC-edit-15 旧版已退回稿的确认卡与编辑表单使用当前文案", async () => {
  const f = fixture();
  const ch = fakeChannel();
  const publishId = f.pubs["0:bilibili"];
  const row = store.getPublish(publishId);
  const title = "第二版标题";
  const body = "第二版正文\nhttps://example.org/guide";
  db().prepare("UPDATE cut_version SET meta_json = ? WHERE id = ?")
    .run(JSON.stringify({ copy: { default: { title, tags: ["新话题"] } } }), row.version_id);
  // 旧库从排队退回待确认时，仍保留再交付前冻结的第一版文案。
  const overrides = JSON.stringify({ body, relayPublishedV1: { title: "第一版标题", body: "第一版正文", tags: ["旧话题"] } });
  db().prepare("UPDATE publish SET overrides_json = ?, error_code = ?, error_message = ? WHERE id = ?")
    .run(overrides, "missed_while_logged_out", "因为没登录错过了排期，还要发的话再确认一次", publishId);

  const shown = store.showWork(f.workId).cuts[0].publishes.find(({ id }) => id === publishId);
  assert.equal(shown.title, title);
  assert.equal(shown.body, body);
  const confirm = await deliverNewWork(f, ch);
  assert.match(text(confirm), /\*\*B站\*\*　第二版标题/);
  assert.doesNotMatch(text(confirm), /第一版标题/);
  await click(ch, confirm, "card.edit");
  const edit = ch.updates().at(-1).card;
  const { elements } = edit.body.elements.find(({ tag }) => tag === "form");
  const form = Object.fromEntries(elements.filter(({ name }) => name === "title_bilibili" || name === "body_bilibili")
    .map(({ name, default_value }) => [name, default_value]));
  assert.deepEqual(form, { title_bilibili: title, body_bilibili: body });
  await click(ch, edit, "publish.edit", { form });
  assert.equal(store.getPublish(publishId).overrides_json, overrides, "原样提交不能覆盖当前文案");
  const unchanged = ch.updates().at(-1).card;
  assert.match(text(unchanged), /没有改动/);

  const remove = unchanged.body.elements.find((el) => el.text?.content === "删掉链接");
  assert.ok(remove);
  await click(ch, unchanged, "publish.edit", { value: remove.behaviors[0].value });
  const ready = ch.updates().at(-1).card;
  assert.doesNotMatch(text(ready), /B站不能放链接/);
  await click(ch, ready, "publish.approve");
  assert.equal(stateOf(publishId), "queued");
  const { copy } = publishInputFor(publishId);
  assert.equal(copy.title, title);
  assert.equal(copy.body, "第二版正文");
  assert.deepEqual(copy.tags, ["新话题"]);
});

test("ACC-v2-card-02 改标题或时间：上一张卡片原地换成表单；取消在表单外面，表单里没有带回调的重置", async () => {
  const f = fixture();
  const ch = fakeChannel();
  const confirm = await deliverNewWork(f, ch);
  await click(ch, confirm, "card.edit", { messageId: "om_edit" });
  const edit = ch.updates().at(-1);
  assert.equal(edit.messageId, "om_edit", "原地更新同一条消息，不是新发");
  assert.equal(ch.sent().length, 1);

  const card = edit.card;
  assert.equal(card.schema, "2.0");
  assert.equal(card.header.title.content, "长片 · 改标题、正文或时间");
  const form = card.body.elements.find((e) => e.tag === "form");
  assert.equal(form.name, `edit_${f.cutIds[0]}`);
  assert.deepEqual(
    form.elements.filter((e) => e.tag === "input" || e.tag === "picker_datetime").map((e) => e.name),
    ["title_douyin", "body_douyin", "at_douyin", "title_bilibili", "body_bilibili", "at_bilibili", "title_xiaohongshu", "body_xiaohongshu", "at_xiaohongshu"],
    "表单包含小红书，控件名按平台派生",
  );
  const input = form.elements.find((e) => e.name === "title_douyin");
  assert.equal(input.max_length, 55);
  assert.match(form.elements.find((e) => e.name === "at_douyin").initial_datetime, /^\d{4}-\d\d-\d\d \d\d:\d\d$/);
  const submit = form.elements.find((e) => e.tag === "button");
  assert.equal(submit.form_action_type, "submit");
  assert.equal(submit.behaviors[0].value.cmd, "publish.edit");
  assert.equal(form.elements.filter((e) => e.tag === "button").length, 1, "表单里只有提交，没有重置按钮");
  const cancel = card.body.elements.at(-1);
  assert.equal(cancel.tag, "button");
  assert.equal(cancel.text.content, "取消");
  assert.equal(cancel.behaviors[0].value.cmd, "card.show");

  await click(ch, card, "card.show", { messageId: "om_edit" });
  assert.equal(ch.updates().at(-1).card.header.title.content, "长片 · 第 1 支，共 2 支", "取消回到确认卡片");
});

test("ACC-v2-card-02 提交表单：改动逐条走 publish.edit；改后回到确认卡片，显示新标题和新时间", async () => {
  const f = fixture();
  const ch = fakeChannel();
  const first = await deliverNewWork(f, ch);
  await click(ch, first, "card.edit", { messageId: "om_edit" });
  const edit = ch.updates().at(-1).card;
  const newAt = Date.now() + 30 * H;
  const d = new Date(newAt);
  const p2 = (n) => String(n).padStart(2, "0");
  const picked = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;

  await click(ch, edit, "publish.edit", { messageId: "om_edit", form: { title_douyin: "  新标题  ", at_douyin: picked, title_bilibili: store.resolvePublishCopy(f.pubs["0:bilibili"]).title, at_bilibili: cards.formatPickerTime(store.getPublish(f.pubs["0:bilibili"]).scheduled_at) } });
  const row = store.getPublish(f.pubs["0:douyin"]);
  assert.equal(JSON.parse(row.overrides_json).title, "新标题");
  assert.equal(row.scheduled_at, cards.parsePickerTime(picked));
  assert.equal(row.state, "pending_confirm", "改不等于确认");
  assert.equal(db().prepare("SELECT COUNT(*) n FROM command_audit WHERE name='publish.edit' AND result='ok'").get().n >= 1, true);
  const back = ch.updates().at(-1).card;
  assert.equal(back.header.title.content, "长片 · 第 1 支，共 2 支");
  assert.match(text(back), /新标题/);
  assert.match(text(back), /已改好 1 处/);
});

test("ACC-v2-card-02 表单只校验格式：时间格式不对 / 标题清空，什么都不改，表单留着并说明", async () => {
  const f = fixture();
  const ch = fakeChannel();
  const first = await deliverNewWork(f, ch);
  await click(ch, first, "card.edit", { messageId: "om_edit" });
  const edit = ch.updates().at(-1).card;
  const before = store.getPublish(f.pubs["0:douyin"]);
  await click(ch, edit, "publish.edit", { messageId: "om_edit", form: { title_douyin: "要改的标题", at_douyin: "明天晚上八点", title_bilibili: "", at_bilibili: "" } });
  const after = store.getPublish(f.pubs["0:douyin"]);
  assert.equal(after.overrides_json, before.overrides_json);
  assert.equal(after.scheduled_at, before.scheduled_at);
  const shown = ch.updates().at(-1).card;
  assert.ok(shown.body.elements.some((e) => e.tag === "form"), "表单还在，能接着改");
  assert.match(text(shown), /抖音：时间「明天晚上八点」格式不对/);
  assert.match(text(shown), /B站：标题不能为空/);
});

test("ACC-v2-card-02 平台规则（#151）拒绝的改动：留在表单里，把命令的原话给人看", async () => {
  const f = fixture();
  const ch = fakeChannel();
  const first = await deliverNewWork(f, ch);
  await click(ch, first, "card.edit", { messageId: "om_edit" });
  const edit = ch.updates().at(-1).card;
  const bili = store.getPublish(f.pubs["0:bilibili"]);
  // 把抖音挪到和 B 站同一分钟没问题（不同账号）；挪到过去必被拒。
  const past = new Date(Date.now() - 2 * H);
  const p2 = (n) => String(n).padStart(2, "0");
  const picked = `${past.getFullYear()}-${p2(past.getMonth() + 1)}-${p2(past.getDate())} ${p2(past.getHours())}:${p2(past.getMinutes())}`;
  await click(ch, edit, "publish.edit", { messageId: "om_edit", form: { title_douyin: store.resolvePublishCopy(f.pubs["0:douyin"]).title, at_douyin: picked } });
  assert.match(text(ch.updates().at(-1).card), /抖音：.*过去的时间/);
  assert.ok(ch.updates().at(-1).card.body.elements.some((e) => e.tag === "form"));
});

test("ACC-card-05 删除文案里的链接并原地重画，正文可以改或清空", async () => {
  const f = fixture();
  const ch = fakeChannel();
  const publishId = f.pubs["0:douyin"];
  const copy = { title: "看这里 www.example.com", body: "开头\nhttps://example.org/guide\n结尾", tags: ["露营", "example.net"] };
  db().prepare("UPDATE publish SET overrides_json = ? WHERE id = ?").run(JSON.stringify(copy), publishId);
  const first = await deliverNewWork(f, ch);
  assert.match(text(first), /抖音不能放链接/);
  const remove = first.body.elements.find((el) => el.text?.content === "删掉链接");
  assert.ok(remove);
  assert.equal(remove.behaviors[0].value.cmd, "publish.edit");
  assert.equal((await click(ch, first, "publish.edit", { messageId: "om_1" })).ok, true);
  assert.deepEqual(JSON.parse(store.getPublish(publishId).overrides_json), { title: "看这里", body: "开头\n\n结尾", tags: ["露营"] });
  const confirm = ch.updates().at(-1).card;
  assert.equal(ch.updates().at(-1).messageId, "om_1");
  assert.doesNotMatch(text(confirm), /example\./);
  assert.ok(!cb(confirm, "publish.edit"), "没有链接时不再显示删链接按钮");

  await click(ch, confirm, "card.edit", { messageId: "om_1" });
  const edit = ch.updates().at(-1).card;
  const form = edit.body.elements.find((el) => el.tag === "form");
  const body = form.elements.find((el) => el.name === "body_douyin");
  assert.equal(body.default_value, "开头\n\n结尾");
  assert.equal(body.input_type, "multiline_text");
  await click(ch, edit, "publish.edit", { messageId: "om_1", form: { body_douyin: "改过的正文\n还有第二行" } });
  assert.match(text(ch.updates().at(-1).card), /改过的正文/);
  assert.equal(store.resolvePublishCopy(publishId).body, "改过的正文\n还有第二行");
  await click(ch, ch.updates().at(-1).card, "card.edit", { messageId: "om_1" });
  await click(ch, ch.updates().at(-1).card, "publish.edit", { messageId: "om_1", now: Date.now() + 1e3, form: { body_douyin: "" } });
  assert.equal(store.resolvePublishCopy(publishId).body, "");
  assert.equal(stateOf(publishId), "pending_confirm");
});

test("ACC-xhs-confirm-04 只有小红书待确认时也用成片卡，点完原地更新且没有额外的卡片", async () => {
  const f = fixture();
  const ch = fakeChannel();
  store.skipCut({ cutId: f.cutIds[0] });
  for (const p of ["douyin", "bilibili"]) store.skipPublish({ publishId: f.pubs[`1:${p}`] });
  const second = await deliverNewWork(f, ch);
  assert.equal(second.header.subtitle.content, "短片一 · 第 2 支，共 2 支");
  assert.match(text(second), /这支有 1 条可以确认/);
  assert.match(text(second), /\*\*小红书\*\*/);
  await click(ch, second, "publish.approve", { messageId: "om_c2" });
  assert.equal(ch.sent().length, 1);
  const done = ch.updates().at(-1);
  assert.equal(done.messageId, "om_c2");
  assert.equal(done.card.header.template, "grey");
  assert.equal(cards.callbackValues(done.card).length, 0, "按钮消失");
  assert.match(text(done.card), /已确认 1 条，按时间发/);
  assert.doesNotMatch(text(done.card), /小红书要你单独确认/);
  assert.equal(stateOf(f.pubs["1:xiaohongshu"]), "queued");
});

test("ACC-v2-card-02 确认原地更新成灰色结果，内容带真实结果", async () => {
  const f = fixture();
  const ch = fakeChannel();
  const first = await deliverNewWork(f, ch);
  await click(ch, first, "publish.approve", { messageId: "om_c1" });
  const done = ch.updates().find((u) => u.messageId === "om_c1").card;
  assert.equal(done.header.template, "grey");
  assert.equal(done.header.title.content, "长片 · 已确认");
  assert.equal(cards.callbackValues(done).length, 0);
  assert.match(text(done), /已确认 3 条，按时间发/);
  assert.match(text(done), /抖音/);
  assert.match(text(done), /B站/);
  assert.match(text(done), /小红书/);
});

test("ACC-card-07 撤销整支跳过只恢复这次跳过的稿，原地回到确认卡", async () => {
  const f = fixture();
  const ch = fakeChannel();
  const prior = f.pubs["0:bilibili"];
  store.skipPublish({ publishId: prior });
  const first = await deliverNewWork(f, ch);
  await click(ch, first, "publish.skip", { messageId: "om_1" });
  const skipped = ch.updates().at(-1).card;
  assert.match(text(skipped), /撤销/);
  const undo = cb(skipped, "publish.unskip");
  const expired = await click(ch, skipped, "publish.unskip", { messageId: "om_1", now: undo.exp + 1 });
  assert.equal(expired.code, "expired");
  assert.equal(stateOf(f.pubs["0:douyin"]), "skipped");
  const refreshed = ch.updates().at(-1).card;
  await click(ch, refreshed, "publish.unskip", { messageId: "om_1", now: undo.exp + 1 });
  for (const platform of ["douyin", "xiaohongshu"]) assert.equal(stateOf(f.pubs[`0:${platform}`]), "pending_confirm");
  assert.equal(stateOf(prior), "skipped");
  assert.equal(ch.updates().at(-1).messageId, "om_1");
  assert.ok(cb(ch.updates().at(-1).card, "publish.approve"));
  assert.equal(db().prepare("SELECT COUNT(*) n FROM command_audit WHERE name = 'publish.unskip' AND result = 'ok'").get().n, 2);
  assert.equal(db().prepare("SELECT COUNT(*) n FROM run WHERE kind = 'publish'").get().n, 0);
  assert.equal(ch.sent().length, 2, "撤销只更新原消息");
});

test("ACC-card-12 TikTok 缺隐私选择、账号没登录或登录过期时，确认卡如实写在哪里处理", async () => {
  const f = fixture();
  const ch = fakeChannel();
  db().prepare("UPDATE account SET state = 'expired', last_ok_at = ? WHERE id = ?").run(Date.now() - H, f.acc.bilibili);
  db().prepare("UPDATE account SET state = 'expired', last_ok_at = NULL WHERE id = ?").run(f.acc.douyin);
  store.addAccount({ platform: "tiktok-api", handle: "@official", groupId: f.groupId });
  const first = await deliverNewWork(f, ch);
  const filled = await click(ch, first, "plan.apply", { messageId: "om_1" });
  const [{ publishId }] = filled.result.created;
  const filledCard = ch.updates()[0].card;
  const guidance = /TikTok 要先选谁能看到，这一项在发布机的作品页上选/;
  assert.ok(filledCard.body.elements.some((e) => e.tag === "markdown" && e.content.startsWith("**TikTok**") && guidance.test(e.content)));
  assert.match(text(filledCard), /回到发布机那台电脑上，在 Hifabu 的「系统」页重新登录B站/);
  assert.match(text(filledCard), /回到发布机那台电脑上，在 Hifabu 的「系统」页重新登录抖音/);
  assert.doesNotMatch(text(filledCard), /https?:|手机打开|account\.reauth/);
  await click(ch, filledCard, "publish.approve", { messageId: "om_1" });
  const result = ch.updates().at(-1).card;
  assert.match(text(result), guidance);
  assert.doesNotMatch(text(result), /手机打开|127\.0\.0\.1/);
  assert.equal(stateOf(publishId), "pending_confirm");
});

test("ACC-card-11 新进程第一次投递确认卡就带补稿按钮，无需先点击任何卡片", () => {
  const f = fixture();
  const account = store.addAccount({ platform: "youtube", handle: "@missing", groupId: f.groupId });
  const code = `
    import { createCoreHandlers } from ${JSON.stringify(import.meta.resolve("../src/handlers.mjs"))};
    import { deliverPending } from ${JSON.stringify(import.meta.resolve("../src/notify.mjs"))};
    const channel = {
      channel: "feishu",
      async send({ card }) {
        console.log(JSON.stringify(card));
        return { messageId: "om_first" };
      },
    };
    const handlers = createCoreHandlers({ adapters: ${JSON.stringify(adapters)}, offline: true });
    await deliverPending({ channel, handlers, binding: ${JSON.stringify(binding)}, now: ${f.T0 + NEW_WORK_DELAY_MS + 1e3} });
  `;
  const card = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "--eval", code], { encoding: "utf8" }));
  assert.match(text(card), /补上缺的 1 条/);
  assert.deepEqual(cb(card, "plan.apply").args, { cutId: f.cutIds[0], accounts: [account.id], group: f.groupId });
});

test("ACC-card-11 只生成按钮指定的账号稿，原消息新增待确认行", async () => {
  const f = fixture({ twoGroups: true });
  const ch = fakeChannel();
  const missing = store.addAccount({ platform: "youtube", handle: "@missing", groupId: f.groupId });
  const unsupported = store.addAccount({ platform: "shipinhao", handle: "@unsupported", groupId: f.groupId });
  const first = await deliverNewWork(f, ch);
  const value = cb(first, "plan.apply");
  assert.match(text(first), /补上缺的 1 条/);
  assert.deepEqual(value.args, { cutId: f.cutIds[0], accounts: [missing.id], group: f.groupId });
  const countRows = (card) => card.body.elements.filter((e) => e.tag === "markdown" && /^\*\*/.test(e.content)).length;
  assert.equal(countRows(first), 3);

  // 收到卡之后新接入的账号，以及本机后来切换的组，都不能改变这次补稿的范围。
  const late = store.addAccount({ platform: "tiktok", handle: "@late", groupId: f.groupId });
  store.useGroup(store.listGroups().find((group) => group.id !== f.groupId).id);
  const target = { messageId: "om_1", now: value.exp - H };
  assert.equal((await click(ch, first, "plan.apply", { ...target, operator: "ou_other" })).code, "operator");
  assert.equal(ch.updates().length, 0);
  const [res, duplicate] = await Promise.all([
    click(ch, first, "plan.apply", target),
    click(ch, first, "plan.apply", target),
  ]);
  assert.equal(res.ok, true);
  assert.equal(duplicate.duplicate, true);
  assert.deepEqual(res.result.created.map((row) => row.accountId), [missing.id]);
  assert.equal(stateOf(res.result.created[0].publishId), "pending_confirm");
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM publish WHERE account_id IN (?, ?)").get(late.id, unsupported.id).n, 0);
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM run WHERE kind = 'publish'").get().n, 0);
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM command_audit WHERE name = 'plan.apply'").get().n, 1);
  assert.deepEqual(ch.log.map((entry) => `${entry.op}:${entry.messageId}`), ["send:om_1", "update:om_1"]);
  const updated = ch.updates()[0].card;
  assert.match(text(updated), /已补上 1 条，等你确认。/);
  assert.equal(countRows(updated), 4);
  assert.ok(cb(updated, "publish.approve"));
  assert.deepEqual(cb(updated, "plan.apply").args.accounts, [late.id]);
});

test("ACC-card-11 补稿按钮过期只刷新，适配器变为不可用时补不上并写原因", async () => {
  const f = fixture();
  const ch = fakeChannel();
  const missing = store.addAccount({ platform: "youtube", handle: "@missing", groupId: f.groupId });
  const first = await deliverNewWork(f, ch);
  const expiredAt = cb(first, "plan.apply").exp + 1;
  const expired = await click(ch, first, "plan.apply", { messageId: "om_1", now: expiredAt });
  assert.equal(expired.code, "expired");
  const refreshed = ch.updates()[0].card;
  assert.match(text(refreshed), /卡片已刷新，再点一次/);
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM publish WHERE account_id = ?").get(missing.id).n, 0);

  const withoutYouTube = createCoreHandlers({ adapters: adapters.filter(({ platform }) => platform !== "youtube"), offline: true });
  await click(ch, refreshed, "plan.apply", { messageId: "om_1", now: expiredAt + 1, commandHandlers: withoutYouTube });
  const updated = ch.updates()[1].card;
  assert.match(text(updated), /这次没有补上平台稿。/);
  assert.match(text(updated), /YouTube：没有 YouTube 适配器，发不出去/);
  assert.ok(cb(updated, "publish.approve"));
  assert.equal(cb(updated, "plan.apply"), undefined);
  assert.doesNotMatch(text(updated), /到电脑上点|这一项要在发布机的作品页处理|https?:|手机打开/);
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM publish WHERE account_id = ?").get(missing.id).n, 0);
});

test("ACC-v2-card-02 重复点不会执行第二次：状态命令只审计一次，不重复更新、不重复发下一张", async () => {
  const f = fixture();
  const ch = fakeChannel();
  const first = await deliverNewWork(f, ch);
  const value = cb(first, "publish.approve");
  const immediate = cards.callbackValues(first).find((v) => v.cmd === "publish.approve" && v.args.when === "now");
  const [confirmed, concurrent] = await Promise.all([
    click(ch, first, "publish.approve", { messageId: "om_c1", value }),
    click(ch, first, "publish.approve", { messageId: "om_c1", value: immediate }),
  ]);
  assert.equal(confirmed.ok, true);
  assert.equal(concurrent.duplicate, true);
  assert.equal(ch.updates().length, 1);
  const sentAfter = ch.sent().length;
  const updatesAfter = ch.updates().length;
  const second = await click(ch, first, "publish.approve", { messageId: "om_c1", value });
  assert.equal(second.duplicate, true);
  assert.equal(db().prepare("SELECT COUNT(*) n FROM command_audit WHERE idempotency_key = ?").get(value.key).n, 1);
  assert.equal(ch.sent().length, sentAfter, "没有多发下一张");
  assert.equal(ch.updates().length, updatesAfter, "没有拿「已经执行过」盖掉结果");
  assert.equal(db().prepare("SELECT COUNT(*) n FROM run WHERE kind='publish' AND target_id = ?").get(f.pubs["0:douyin"]).n, 1, "只排了一次队");
});

test("ACC-card-01 过期确认按最新内容原地重画，只有点击新按钮才确认", async () => {
  const f = fixture();
  const ch = fakeChannel();
  await deliverNewWork(f, ch);
  const { card: first, messageId } = ch.sent()[0];
  const action = cb(first, "publish.approve");
  const now = action.exp + 1;
  store.editPublish({ publishId: f.pubs["0:douyin"], title: "发布机刚改过的标题" });
  const before = ch.log.length;
  const res = await click(ch, first, "publish.approve", { messageId, now, operator: "ou_stranger" });
  assert.equal(res.ok, false);
  assert.equal(ch.log.length, before, "别人乱点不会把你的确认卡弄没");

  const expired = await click(ch, first, "publish.approve", { messageId, now, value: JSON.stringify(action) });
  assert.deepEqual(expired, { ok: false, code: "expired", message: "卡片已刷新，再点一次" });
  assert.equal(ch.log.length, before + 1, "过期点击只更新这条消息");
  const update = ch.updates().at(-1);
  assert.equal(update.messageId, messageId);
  assert.equal(update.card.header.template, first.header.template);
  assert.match(text(update.card), /卡片已刷新，再点一次/);
  assert.match(text(update.card), /发布机刚改过的标题/);
  const refreshed = cb(update.card, "publish.approve");
  assert.ok(refreshed.exp > now);
  assert.notEqual(refreshed.key, action.key);
  for (const p of PLATFORMS) assert.equal(stateOf(f.pubs[`0:${p}`]), "pending_confirm");
  assert.equal(db().prepare("SELECT COUNT(*) n FROM command_audit WHERE name = 'publish.approve'").get().n, 0);
  assert.equal(db().prepare("SELECT COUNT(*) n FROM run WHERE kind = 'publish'").get().n, 0);

  const confirmed = await click(ch, update.card, "publish.approve", { messageId, now });
  assert.equal(confirmed.ok, true);
  assert.equal(stateOf(f.pubs["0:douyin"]), "queued");
});

test("ACC-card-01 旧翻页和改单提交先重画确认卡，过期的表单内容不会保存", async () => {
  const f = fixture();
  const ch = fakeChannel();
  await deliverNewWork(f, ch);
  const { card: first, messageId } = ch.sent()[0];
  const now = cb(first, "card.edit").exp + 1;
  await click(ch, first, "card.edit", { messageId, now });
  const refreshed = ch.updates().at(-1).card;
  assert.ok(cb(refreshed, "publish.approve"));
  assert.ok(!cb(refreshed, "publish.edit"));
  assert.match(text(refreshed), /卡片已刷新，再点一次/);

  await click(ch, refreshed, "card.edit", { messageId, now });
  const formCard = ch.updates().at(-1).card;
  const modeSwitch = cards.callbackValues(formCard).find((action) => action.cmd === "card.edit" && action.args.when === "now");
  await click(ch, formCard, "card.edit", { messageId, value: modeSwitch, now: modeSwitch.exp + 1 });
  assert.equal(cb(ch.updates().at(-1).card, "publish.approve").args.when, undefined, "过期的切换不会选中现在发");

  const form = { title_douyin: "过期卡片上的标题" };
  await click(ch, formCard, "publish.edit", { messageId, now: cb(formCard, "publish.edit").exp + 1, form });
  const update = ch.updates().at(-1);
  assert.equal(update.messageId, messageId);
  assert.ok(cb(update.card, "publish.approve"));
  assert.match(text(update.card), /卡片已刷新，再点一次/);
  assert.doesNotMatch(text(update.card), /过期卡片上的标题/);
  assert.equal(db().prepare("SELECT COUNT(*) n FROM command_audit WHERE name = 'publish.edit'").get().n, 0);
});

test("ACC-card-01 对象已不存在时原地给出今天页指引", async () => {
  fixture();
  const ch = fakeChannel();
  const value = { cmd: "card.show", args: { cutId: "cut_gone" }, exp: 1 };
  const res = await click(ch, null, "card.show", { now: 2, value });
  const { card } = ch.updates()[0];
  assert.equal(res.message, "这张卡片太旧了，到发布机的「今天」页处理");
  assert.equal(card.header.template, "grey");
  assert.match(text(card), /这张卡片太旧了，到发布机的「今天」页处理/);
  assert.deepEqual(cards.callbackValues(card), []);
  assert.equal(ch.sent().length, 0);
});

test("ACC-v2-card-02 命令执行失败（账号已移除）：确认卡片留着并带原因，不假装成功", async () => {
  const f = fixture();
  const ch = fakeChannel();
  const first = await deliverNewWork(f, ch);
  db().prepare("UPDATE publish SET state='failed' WHERE id = ?").run(f.pubs["0:douyin"]); // 在别处被改了状态
  db().prepare("UPDATE publish SET state='failed' WHERE id = ?").run(f.pubs["0:bilibili"]);
  db().prepare("UPDATE publish SET state='failed' WHERE id = ?").run(f.pubs["0:xiaohongshu"]);
  const res = await click(ch, first, "publish.approve", { messageId: "om_c1" });
  assert.equal(res.ok, false);
  const shown = ch.updates().at(-1).card;
  assert.equal(shown.header.template, "red");
  assert.match(text(shown), /没有执行/);
});

// ---------------------------------------------------------------- ACC-v2-card-03

test("ACC-v2-card-03 账号组多于一个：每种卡片标题都带组名；只有一个组不带", async () => {
  const many = fixture({ groupName: "美食号", twoGroups: true });
  const ch = fakeChannel();
  const confirm = await deliverNewWork(many, ch);
  assert.equal(confirm.header.title.content, `美食号 · 新到 ${many.title}，6 条等你确认`);
  assert.equal(confirm.header.subtitle.content, "长片 · 第 1 支，共 2 支");
  await click(ch, confirm, "card.edit", { messageId: "om_e" });
  assert.equal(ch.updates().at(-1).card.header.title.content, "美食号 · 长片 · 改标题、正文或时间");
  await click(ch, ch.updates().at(-1).card, "card.show", { messageId: "om_e" });
  await click(ch, ch.updates().at(-1).card, "publish.approve", { messageId: "om_e" });
  assert.equal(ch.sent().at(-1).card.header.title.content, "美食号 · 短片一 · 第 2 支，共 2 支");
  assert.equal(ch.updates().at(-1).card.header.title.content, "美食号 · 长片 · 已确认");
});

test("ACC-v2-card-03 纯函数：groupName 为空不带前缀，有值才带", () => {
  const base = { cut: { id: "c", title: "长片" }, index: 1, total: 1, workTitle: "w", rows: [{ publishId: "p", platform: "douyin", title: "t", at: null }] };
  assert.equal(cards.buildConfirmCard({ ...base }).header.title.content, "长片 · 第 1 支，共 1 支");
  assert.equal(cards.buildConfirmCard({ ...base, groupName: null }).header.title.content, "长片 · 第 1 支，共 1 支");
  assert.equal(cards.buildConfirmCard({ ...base, groupName: "旅行号" }).header.title.content, "旅行号 · 长片 · 第 1 支，共 1 支");
  assert.equal(cards.buildNewWorkCard({ workId: "w", workTitle: "t", cutCount: 1, publishCount: 1, eventId: "e", groupName: "旅行号" }).header.title.content, "旅行号 · 新作品，等你确认");
  assert.equal(cards.buildXhsCard({ publishId: "p", workTitle: "w", cutTitle: "c", title: "t", at: null, groupName: "旅行号" }).header.title.content, "旅行号 · 小红书，要你单独确认");
});

// ---------------------------------------------------------------- 工具函数

test("时间选择器：只校验格式，认本机时区与显式偏移，拒绝不存在的日期", () => {
  const local = new Date(2026, 10, 15, 20, 5).getTime();
  assert.equal(cards.parsePickerTime("2026-11-15 20:05"), local);
  assert.equal(cards.parsePickerTime("2026-11-15T20:05:00"), local);
  assert.equal(cards.parsePickerTime("2026-11-15 20:05 +0800"), Date.UTC(2026, 10, 15, 12, 5));
  assert.equal(cards.parsePickerTime("2026-11-15 20:05 +08:00"), Date.UTC(2026, 10, 15, 12, 5));
  assert.equal(cards.parsePickerTime("2026-11-15 20:05 GMT+08"), Date.UTC(2026, 10, 15, 12, 5));
  assert.equal(cards.parsePickerTime("2026-11-15 12:05Z"), Date.UTC(2026, 10, 15, 12, 5));
  for (const bad of ["", "明天", "2026-13-01 10:00", "2026-02-30 10:00", "2026-11-15 25:00", "2026/11/15 20:00", null, 5]) {
    assert.equal(cards.parsePickerTime(bad), null, String(bad));
  }
  assert.equal(cards.parsePickerTime(cards.formatPickerTime(local)), local, "格式化再解析回到原值");
});

test("formatWhen：今天 / 明天 / 日期，没定时间明说", () => {
  const now = new Date(2026, 10, 15, 9, 0).getTime();
  assert.equal(cards.formatWhen(new Date(2026, 10, 15, 20, 0).getTime(), now), "今天 20:00");
  assert.equal(cards.formatWhen(new Date(2026, 10, 16, 8, 30).getTime(), now), "明天 08:30");
  assert.equal(cards.formatWhen(new Date(2026, 10, 18, 8, 30).getTime(), now), "11-18 08:30");
  assert.equal(cards.formatWhen(null, now), "还没定时间");
});

test("通道：表单回传的值兼容对象与 JSON 字符串，其余当作不是表单", () => {
  assert.deepEqual(normalizeFormValue({ a: "1" }), { a: "1" });
  assert.deepEqual(normalizeFormValue('{"a":"1"}'), { a: "1" });
  assert.equal(normalizeFormValue("不是 json"), undefined);
  assert.equal(normalizeFormValue(undefined), undefined);
});

test("旧按钮（重试等）行为不变：照旧执行并原地更新成一句结论", async () => {
  const ch = fakeChannel();
  const value = { cmd: "publish.retry", args: { publishId: "nope" }, exp: Date.now() + H, key: "legacy:1" };
  const res = await handleCardEvent({
    evt: { action_value: value, operator_id: OPERATOR, message_id: "om_legacy" },
    channel: ch,
    binding,
    handlers: { "publish.retry": async () => ({}) },
  });
  assert.equal(res.ok, true);
  assert.equal(ch.updates().length, 1);
  assert.equal(ch.updates()[0].card.header.title.content, "Hifabu · 已处理");
});

test("ACC-v2-copy-04：确认卡片显示正文前几行与话题；为空时写「没有正文」「没有话题」", () => {
  const rows = [
    { publishId: "p1", platform: "bilibili", title: "标题", body: "第一行\n第二行\n\n第三行\n第四行", tags: ["露营", "新手"], at: Date.now() + H },
    { publishId: "p2", platform: "douyin", title: "标题二", body: "", tags: [], at: Date.now() + H },
  ];
  const card = cards.buildConfirmCard({ cut: { id: "c1", title: "长片" }, index: 1, total: 1, workTitle: "作品", rows });
  const t = text(card);
  assert.match(t, /第一行\\n第二行\\n第三行…/);
  assert.doesNotMatch(t, /第四行/);
  assert.match(t, /#露营 #新手/);
  assert.match(t, /没有正文/);
  assert.match(t, /没有话题/);
  const long = cards.copySummary({ body: "字".repeat(60), tags: [] });
  assert.equal([...long.bodyText].length, 41);
});

// ---------------------------------------------------------------- #245 · ACC-v3-time-06 / ACC-v3-fid-07

test("ACC-v3-time-06 飞书改单里有「什么时候发」：选现在发时没有时间输入，确认按钮是「现在发」", async () => {
  const f = fixture();
  const ch = fakeChannel();
  const confirm = await deliverNewWork(f, ch);
  await click(ch, confirm, "card.edit", { messageId: "om_edit" });
  const edit = ch.updates().at(-1).card;
  const inForm = (card) => card.body.elements.find((e) => e.tag === "form").elements;

  // 按时间发（默认）：每个平台有时间选择器；上面有两个选项。
  assert.match(text(edit), /什么时候发/);
  assert.ok(inForm(edit).some((e) => e.tag === "picker_datetime"));
  const choices = cards.callbackValues(edit).filter((v) => v.cmd === "card.edit");
  assert.equal(choices.length, 2, "按时间发 / 现在发");

  // 选现在发：重画成没有时间输入的表单，标题输入还在。
  await click(ch, edit, "card.edit", { messageId: "om_edit", value: choices.find((v) => v.args.when === "now") });
  const now = ch.updates().at(-1).card;
  assert.equal(inForm(now).some((e) => e.tag === "picker_datetime"), false, "选现在发时不出现时间输入");
  assert.ok(inForm(now).some((e) => e.tag === "input"));
  assert.equal(cb(now, "publish.edit").args.when, "now");
  assert.equal(cb(now, "card.show").args.when, "now", "取消回到确认卡片，仍是现在发");

  // 现在发下提交表单：只改标题，不碰时间；回到确认卡片，「现在发」是主按钮，仍可按排期确认。
  const before = store.getPublish(f.pubs["0:douyin"]).scheduled_at;
  await click(ch, now, "publish.edit", { messageId: "om_edit", form: { title_douyin: "现在发的新标题", title_bilibili: store.resolvePublishCopy(f.pubs["0:bilibili"]).title } });
  assert.equal(store.getPublish(f.pubs["0:douyin"]).scheduled_at, before);
  assert.equal(JSON.parse(store.getPublish(f.pubs["0:douyin"]).overrides_json).title, "现在发的新标题");
  const back = ch.updates().at(-1).card;
  const approve = back.body.elements.find((e) => e.tag === "column_set").columns.map((c) => c.elements[0]);
  assert.deepEqual(approve.map((b) => [b.text.content, b.type]), [["按时间发", "default"], ["现在发", "primary"]]);
  assert.equal(approve[1].behaviors[0].value.args.when, "now");
  assert.match(text(back), /今天 \d\d:\d\d|明天 \d\d:\d\d/);

  // 按钮仍要人点才发：这时平台稿还没确认。
  assert.equal(stateOf(f.pubs["0:douyin"]), "pending_confirm");
});

for (const mode of ["scheduled", "now"]) {
  test(`ACC-card-04 ${mode === "now" ? "现在发" : "按时间发"}经一次人点确认`, async () => {
    const f = fixture();
    const ch = fakeChannel();
    const confirm = await deliverNewWork(f, ch);
    const publishId = f.pubs["0:douyin"];
    const scheduledAt = store.getPublish(publishId).scheduled_at;
    assert.equal(stateOf(publishId), "pending_confirm");
    const action = cards.callbackValues(confirm).find((v) => v.cmd === "publish.approve" && (v.args.when ?? "scheduled") === mode);
    const started = Date.now();
    const result = await click(ch, confirm, "publish.approve", { messageId: "om_1", value: action });
    assert.equal(result.ok, true);
    const row = store.getPublish(publishId);
    assert.equal(row.state, "queued");
    if (mode === "now") assert.ok(row.scheduled_at >= started && row.scheduled_at < scheduledAt);
    else assert.equal(row.scheduled_at, scheduledAt);
    const audit = db().prepare("SELECT name, origin, actor FROM command_audit WHERE idempotency_key = ?").get(action.key);
    assert.deepEqual({ ...audit }, { name: "publish.approve", origin: "feishu", actor: `feishu:${OPERATOR}` });
    assert.equal(ch.updates()[0].messageId, "om_1");
  });
}

test("ACC-v3-fid-07 没有建议时间：写「还没定时间」", () => {
  assert.equal(cards.formatWhen(null), "还没定时间");
});
