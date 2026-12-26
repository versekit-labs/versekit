import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const home = mkdtempSync(join(tmpdir(), "vk-prob-"));
process.env.VK_HOME = home;
process.env.HIFABU_CHROME_BIN = fileURLToPath(new URL("../../driver-browser/test/fixtures/fake-chrome.mjs", import.meta.url));
const cli = fileURLToPath(new URL("../../cli/src/hifabu.mjs", import.meta.url));
const runCli = (...args) => promisify(execFile)(process.execPath, [cli, ...args]);

const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { startDaemon } = await import("../src/daemon.mjs");
const { buildHandlers } = await import("../src/adapters.mjs");
const { validateAdapter } = await import("../src/contract.mjs");
const { deliveryWorkPlan } = await import("../src/maker-handlers.mjs");
const { sweepStuckPublishesWithBrowser } = await import("../src/publish-flow.mjs");
const { openAccount, closeAccount } = await import("../../driver-browser/src/index.mjs");

const platforms = ["xiaohongshu", "douyin", "bilibili", "youtube", "tiktok", "tiktok-api"];
const handlers = createCoreHandlers({ adapters: platforms.map((platform) => ({ platform })) });
const db = () => core.open();
let sequence = 0;

before(() => core.migrate());
after(() => {
  core.close();
  rmSync(home, { recursive: true, force: true });
});

function fixture(cuts = [{ title: "中文横屏" }, { title: "中文竖屏" }]) {
  const title = `作品 ${++sequence}`;
  const groupId = store.addGroup({ name: `组 ${sequence}` }).id;
  const work = store.upsertWork({ title, source: `/tmp/issue-586-${sequence}`, cuts: cuts.map((cut) => ({ ...cut,
    versions: (cut.versions ?? [{ language: "zh", asset: "video.mp4" }]).map((version) => {
      const asset = join(home, basename(version.asset));
      writeFileSync(asset, "fixture");
      return { ...version, asset };
    }),
  })) });
  const cutIds = store.showWork(work.id).cuts.map((cut) => cut.id);
  const account = (platform, group = groupId) => store.addAccount({ platform, groupId: group, handle: `测试账号 ${++sequence}` }).id;
  const otherAccount = (platform) => account(platform, store.addGroup({ name: `另一个组 ${sequence}` }).id);
  const publish = (accountId, index = 0, mode = "auto") => store.createPublish({
    timeSource: "user",
    workId: work.id, cutId: cutIds[index], accountId, mode, scheduledAt: Date.now() + 3600e3,
  }).id;
  const show = () => handlers["work.show"]({ workId: work.id, group: groupId }).work;
  const today = (group = groupId) => handlers.today({ group });
  return { groupId, workId: work.id, cutIds, account, otherAccount, publish, show, today };
}

function setState(publishId, state, error = null) {
  db().prepare("UPDATE publish SET state = ?, error_code = ?, error_message = ? WHERE id = ?").run(state, error, error, publishId);
}

test("ACC-problems-02 已补上的小红书不进今天的计数，同一平台的另一个账号仍报问题", () => {
  const f = fixture();
  const account = f.account("xiaohongshu");
  const failed = f.publish(account);
  const covering = f.publish(account, 1);
  const peer = f.otherAccount("xiaohongshu");
  const differentAccount = f.publish(peer);
  const otherGroup = store.getAccount(peer).group_id;
  setState(failed, "failed");
  setState(differentAccount, "blocked");

  for (const state of ["published", "published_limited", "queued", "auto_running", "draft_running", "draft_pending", "notify_pending"]) {
    setState(covering, state);
    const cut = store.showWork(f.workId).cuts[0];
    assert.deepEqual(cut.publishes.find(({ id }) => id === failed).coveredBy, { publishId: covering, cutTitle: "中文竖屏", state });
    assert.equal(cut.publishes.find(({ id }) => id === differentAccount).coveredBy, undefined);
    assert.deepEqual(f.today().problems, []);
    assert.deepEqual(f.today(otherGroup).problems.map(({ publishId }) => publishId), [differentAccount]);
    assert.equal(f.today(otherGroup).others.find(({ group }) => group.id === f.groupId).problems, 0);
  }

  setState(covering, "pending_confirm");
  assert.equal(f.show().cuts[0].publishes.find(({ id }) => id === failed).coveredBy, undefined);
  assert.ok(f.today().problems.some(({ publishId }) => publishId === failed));
  assert.equal(store.getPublish(failed).state, "failed", "覆盖关系只在读时计算");
});

test("ACC-problems-05/10 不发了保留所有稿、运行记录、事件和原始失败", () => {
  const f = fixture();
  const states = ["failed", "blocked", "expired", "published", "published_limited", "queued", "pending_confirm", "skipped", "canceled"];
  const drafts = states.map((state) => {
    const accountId = f.otherAccount("douyin");
    const publishId = f.publish(accountId);
    setState(publishId, state, "prior_reason");
    const runId = core.enqueue({ kind: "publish", targetType: "publish", targetId: publishId, lane: accountId });
    return { state, publishId, runId };
  });
  const count = (table) => db().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  const before = Object.fromEntries(["publish", "run", "event"].map((table) => [table, count(table)]));

  for (const { state, publishId, runId } of drafts) {
    if (!["failed", "blocked", "expired", "queued"].includes(state)) {
      assert.throws(() => handlers["publish.drop"]({ publishId }), (err) => err.code === "not_droppable"
        && err.message.startsWith("抖音这条") && !err.message.includes(state));
      assert.equal(store.getPublish(publishId).state, state);
      continue;
    }
    assert.deepEqual(handlers["publish.drop"]({ publishId }), { publishId, state: "canceled" });
    assert.equal(store.getPublish(publishId).error_code, "prior_reason");
    assert.equal(db().prepare("SELECT state FROM run WHERE id = ?").get(runId).state, "canceled");
    const event = db().prepare("SELECT payload_json FROM event WHERE publish_id = ? AND type = 'publish.state_changed'").get(publishId);
    assert.deepEqual(JSON.parse(event.payload_json), { from: state, to: "canceled", reason: "你选了不发了" });
    assert.throws(() => handlers["publish.retry"]({ publishId, again: true }), /已经取消了，不能重试/);
  }
  assert.equal(count("publish"), before.publish);
  assert.equal(count("run"), before.run);
  assert.equal(count("event"), before.event + 4);
});

test("ACC-problems-08 作品详情只给主动选不发了的稿返回取消事件时间", () => {
  const f = fixture();
  const dropped = f.publish(f.account("douyin"));
  const other = f.publish(f.account("bilibili"));
  setState(dropped, "failed");
  handlers["publish.drop"]({ publishId: dropped });
  core.transitionPublish(other, "canceled", { reason: "delivery_targets_changed" });
  const at = db().prepare("SELECT created_at FROM event WHERE publish_id = ? AND type = 'publish.state_changed'").get(dropped).created_at;
  const rows = f.show().cuts[0].publishes;
  assert.equal(rows.find((p) => p.id === dropped).droppedAt, at);
  assert.ok(!Object.hasOwn(rows.find((p) => p.id === other), "droppedAt"));
});

test("ACC-problems-06 知道了只作用于被锁成私享的稿，记时间、留事件，状态保持已发出", () => {
  const f = fixture();
  const account = f.account("youtube");
  const limited = f.publish(account);
  const ordinary = f.publish(account, 1);
  setState(limited, "published_limited", "visibility_forced_private");
  setState(ordinary, "published_limited", "other_reason");
  assert.deepEqual(f.today().problems.map(({ publishId }) => publishId), [limited]);
  assert.throws(() => handlers["publish.ack"]({ publishId: ordinary }), { code: "not_acknowledgeable" });
  const ack = handlers["publish.ack"]({ publishId: limited });
  assert.ok(Number.isInteger(ack.ackedAt));
  assert.deepEqual(handlers["publish.ack"]({ publishId: limited }), ack);
  assert.equal(store.getPublish(limited).acked_at, ack.ackedAt);
  assert.equal(store.getPublish(limited).state, "published_limited");
  assert.equal(f.show().cuts[0].publishes.find(({ id }) => id === limited).ackedAt, ack.ackedAt);
  assert.equal(f.show().status.key, "done");
  assert.deepEqual(f.today().problems, []);
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM event WHERE publish_id = ? AND type = 'publish.acked'").get(limited).n, 1);
});

test("ACC-problems-04/05/06/11 CLI 和 HTTP 派生同样的重试、取消、知道了、不发和恢复", async () => {
  const f = fixture();
  const account = f.account("xiaohongshu");
  const replaced = f.publish(account);
  setState(replaced, "failed");
  setState(f.publish(account, 1), "published");
  const biliAccount = f.account("bilibili");
  const drop = f.publish(biliAccount);
  setState(drop, "expired");
  const bili = f.publish(biliAccount, 1);
  setState(bili, "published");
  const addFollowup = db().prepare("INSERT INTO followup (id, publish_id, kind) VALUES (?, ?, ?)");
  addFollowup.run(`${bili}:ai`, bili, "declare_ai_generated");
  addFollowup.run(`${bili}:collection`, bili, "add_to_collection");
  const limited = f.publish(f.account("youtube"));
  setState(limited, "published_limited", "visibility_forced_private");
  const skip = f.publish(f.account("douyin"));
  const queued = f.publish(f.account("tiktok"));
  setState(queued, "queued");
  const running = f.publish(f.otherAccount("douyin"));
  setState(running, "auto_running");
  const uncertain = f.publish(f.otherAccount("youtube"));
  const manual = f.publish(f.otherAccount("youtube"));
  setState(uncertain, "notify_pending", "result_unconfirmed");
  setState(manual, "notify_pending", "result_unconfirmed");
  const daemon = await startDaemon({ offline: true, port: 0, handlers });
  const post = async (path, body = {}) => {
    const response = await fetch(`http://127.0.0.1:${daemon.port}/api/${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  const command = async (...args) => JSON.parse((await runCli("publish", ...args)).stdout);
  const cliError = async (expected, ...args) => {
    await assert.rejects(() => runCli("publish", ...args), (err) => JSON.parse(err.stdout).error.code === expected);
  };

  try {
    const refused = await post(`publishes/${replaced}/retry`);
    assert.equal(refused.status, 400);
    assert.deepEqual(refused.data.error, { code: "already_covered", message: "这个作品在小红书已经用「中文竖屏」发了；真要再发一条，加 --again" });
    await cliError("already_covered", "retry", replaced);
    assert.equal((await command("retry", replaced, "--again")).state, "queued");
    setState(replaced, "failed");
    assert.equal((await post(`publishes/${replaced}/retry`, { again: true })).data.state, "queued");
    assert.equal((await command("drop", drop)).state, "canceled");
    assert.equal((await post(`publishes/${queued}/drop`)).data.state, "canceled");
    assert.equal((await post(`publishes/${manual}/confirm`, { url: "javascript:alert(1)" })).data.error.code, "invalid_publish_url");
    assert.equal((await post(`publishes/${manual}/confirm`)).data.state, "published");
    const url = "https://example.test/video/52?w=1&v=2";
    await assert.rejects(() => runCli("publish", "confirm", uncertain, "--url", "--human"), /publish confirm.*--url/);
    assert.equal((await command("confirm", "--url", url, uncertain)).state, "published");
    assert.equal(store.getPublish(uncertain).external_url, url);
    assert.equal((await command("ack", limited)).state, "published_limited");
    assert.equal((await post(`publishes/${limited}/ack`)).data.ackedAt, store.getPublish(limited).acked_at);
    const reminders = () => f.show().cuts[1].publishes.find(({ id }) => id === bili).followups;
    assert.deepEqual(reminders().map(({ kind }) => kind), ["declare_ai_generated", "add_to_collection"]);
    await assert.rejects(() => runCli("publish", "ack", bili, "--followup-kind"), /publish ack.*--followup-kind/);
    const ai = await command("ack", bili, "--followup-kind", "declare_ai_generated");
    assert.equal(ai.followupKind, "declare_ai_generated");
    assert.deepEqual(reminders().map(({ kind }) => kind), ["add_to_collection"]);
    assert.deepEqual((await post(`publishes/${bili}/ack`, { followupKind: ai.followupKind })).data, ai);
    const collection = await post(`publishes/${bili}/ack`, { followupKind: "add_to_collection" });
    assert.equal(collection.status, 200);
    assert.equal(collection.data.followupKind, "add_to_collection");
    assert.equal(reminders(), undefined);
    assert.equal(store.getPublish(bili).state, "published");
    assert.equal(store.getPublish(bili).acked_at, null);
    await cliError("not_skippable", "skip", "--publish", queued);
    const refusedSkip = await post(`publishes/${running}/skip`);
    assert.equal(refusedSkip.status, 400);
    assert.deepEqual(refusedSkip.data.error, { code: "not_skippable", message: "抖音这条已经开始发了，改不了" });
    assert.equal(store.getPublish(running).state, "auto_running");
    assert.equal((await post(`publishes/${running}/unskip`)).data.error.code, "not_unskippable");
    assert.equal((await post(`publishes/${running}/release`)).data.error.message, "抖音这条已经开始发了，只有待放行的私享稿可以放行公开");
    assert.throws(() => handlers["collect.now"]({ publishId: running }), { message: "抖音这条已经开始发了，没有指标可采" });
    assert.equal((await command("skip", "--publish", skip)).state, "skipped");
    const repeatedSkip = await post(`publishes/${skip}/skip`);
    assert.equal(repeatedSkip.status, 200);
    assert.equal(repeatedSkip.data.message, "这条已经先不发了");
    assert.equal((await post(`publishes/${skip}/unskip`)).data.state, "pending_confirm");
    assert.equal((await post(`publishes/${skip}/skip`)).data.state, "skipped");
    assert.equal((await command("unskip", skip)).state, "pending_confirm");
    const repeatedUnskip = await post(`publishes/${skip}/unskip`);
    assert.equal(repeatedUnskip.status, 200);
    assert.equal(repeatedUnskip.data.message, "这条已经恢复为待确认了");
    assert.equal((await post(`cuts/${f.cutIds[0]}/skip`, { publishId: skip })).data.error.code, "invalid_skip_target");
    await cliError("invalid_skip_target", "skip", "--cut", f.cutIds[0], "--publish", skip);
    await assert.rejects(() => runCli("publish", "skip"), /Command failed/);
    assert.throws(() => handlers["publish.skip"]({}), { code: "invalid_skip_target" });
    assert.equal((await post(`cuts/${f.cutIds[0]}/skip`)).data.skipped[0].publishId, skip);
  } finally {
    await daemon.close();
  }
});

test("ACC-problems-11 单条不发保留到显式恢复，整支先不发仍可批量确认", () => {
  const f = fixture();
  const single = f.publish(f.account("xiaohongshu"));
  const batch = f.publish(f.account("douyin"));
  handlers["publish.skip"]({ publishId: single });
  assert.equal(store.getPublish(batch).state, "pending_confirm");
  handlers["publish.skip"]({ cutId: f.cutIds[0] });
  assert.equal(store.getPublish(batch).state, "skipped");
  const result = handlers["publish.approve"]({ cutId: f.cutIds[0] });
  assert.deepEqual(result.approved.map(({ publishId }) => publishId), [batch]);
  assert.equal(store.getPublish(single).state, "skipped");
  handlers["publish.unskip"]({ publishId: single });
  assert.equal(store.getPublish(single).state, "pending_confirm");
  assert.equal(store.getPublish(single).skipped_individually, 0);
  assert.equal(handlers["publish.approve"]({ cutId: f.cutIds[0] }).approved[0].publishId, single);
});

test("ACC-problems-13/14 缺稿按作品内已有稿、成片语言和清单明确平台过滤", () => {
  const fromManifest = deliveryWorkPlan({ work: { title: "素材", language: "zh" }, cuts: [
    { title: "英文横屏", language: "en", video: "/tmp/en.mp4" },
    { title: "清单指定英文", language: "en", platforms: ["bilibili"], video: "/tmp/target.mp4" },
  ] }, (path) => path);
  const f = fixture([
    { title: "中文横屏" }, { title: "英文竖屏", versions: [{ language: "en", asset: "/tmp/portrait.mp4" }] }, ...fromManifest.cuts,
    { title: "英文版本优先", versions: [{ language: "en", asset: "/tmp/en.mp4" }, { language: "zh", asset: "/tmp/zh.mp4" }] },
    { title: "未知语言", versions: [{ language: "default", asset: "/tmp/default.mp4" }] },
  ]);
  const account = Object.fromEntries(platforms.filter((p) => p !== "tiktok-api").map((p) => [p, f.account(p)]));
  const first = f.publish(account.douyin);
  f.publish(account.tiktok, 1);
  const canceled = f.publish(account.youtube, 1);
  setState(canceled, "canceled");
  // TikTok 和 YouTube 在默认组原本都可能列到中文横屏，已有任意状态的稿就去掉。
  assert.deepEqual(f.show().cuts[0].missing.map(({ platform }) => platform).sort(), ["bilibili", "xiaohongshu"]);
  assert.ok(f.show().cuts[1].publishes.some(({ state }) => state === "canceled"));

  store.setGroupPlan(f.groupId, [
    { kind: "video", language: "zh", platforms: ["douyin", "bilibili"] },
    { kind: "video", language: "en", platforms: ["xiaohongshu", "tiktok", "youtube"] },
  ]);
  const [zh, , en, explicit, fromVersion, unknown] = f.show().cuts;
  assert.deepEqual(zh.missing.map(({ platform }) => platform), ["bilibili"]);
  assert.deepEqual(en.missing.map(({ platform }) => platform), ["xiaohongshu"]);
  assert.deepEqual(explicit.missing.map(({ platform }) => platform), ["bilibili"]);
  assert.deepEqual(fromVersion.missing.map(({ platform }) => platform), ["xiaohongshu"]);
  assert.deepEqual(unknown.missing, []);
  const todayCut = f.today().awaiting[0].cuts.find(({ publishes }) => publishes.some(({ publishId }) => publishId === first));
  assert.deepEqual(todayCut.missing, zh.missing);
});

test("ACC-problems-15 同账号两支待确认稿各带对方的 notes，不挡确认", () => {
  const f = fixture();
  const account = f.account("douyin");
  const first = f.publish(account);
  const second = f.publish(account, 1);
  const differentAccount = f.publish(f.otherAccount("douyin"));
  const detail = store.showWork(f.workId).cuts.flatMap(({ publishes }) => publishes);
  const today = f.today().awaiting[0].cuts.flatMap(({ publishes }) => publishes);
  for (const [id, other, otherCutIndex, otherTitle] of [[first, second, 1, "中文竖屏"], [second, first, 0, "中文横屏"]]) {
    const note = { code: "duplicate_pending", publishId: other, cutId: f.cutIds[otherCutIndex], cutTitle: otherTitle, message: `这个作品的抖音在「${otherTitle}」里也有一条` };
    assert.deepEqual(detail.find((p) => p.id === id).notes, [note]);
    assert.deepEqual(today.find((p) => p.publishId === id).notes, [note]);
    assert.equal(store.getPublish(id).state, "pending_confirm");
  }
  assert.equal(detail.find((p) => p.id === differentAccount).notes, undefined);
  const result = handlers["publish.approve"]({ cutId: f.cutIds[0], when: "now" });
  assert.ok(result.approved.some(({ publishId }) => publishId === first));
  assert.equal(f.show().cuts[1].publishes[0].notes, undefined);
});

test("ACC-xhs-confirm-01/02/05 成片带上抖音、B站、小红书，TikTok 官方接口有隐私设置也单独确认", () => {
  const f = fixture();
  const regular = ["douyin", "bilibili", "xiaohongshu"].map((platform) => f.publish(f.account(platform)));
  const tiktok = f.publish(f.account("tiktok-api"));
  db().prepare("UPDATE publish SET overrides_json = ? WHERE id = ?").run(JSON.stringify({ tiktok: { privacy_level: "SELF_ONLY" } }), tiktok);
  assert.ok(f.today().awaiting[0].cuts[0].publishes.every((p) => !Object.hasOwn(p, "perItem")));
  const result = handlers["publish.approve"]({ cutId: f.cutIds[0], when: "now" });
  assert.deepEqual(result.approved.map(({ publishId }) => publishId).sort(), regular.sort());
  assert.equal(store.getPublish(tiktok).state, "pending_confirm");
  assert.equal(handlers["publish.approve"]({ publishId: tiktok, when: "now" }).approved[0].state, "queued");
});

test("ACC-xhs-confirm-06 小红书 notify 模式按成片确认后等人工发布，未请求平台", async (t) => {
  const f = fixture();
  const publishId = f.publish(f.account("xiaohongshu"), 0, "notify");
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("测试禁止请求网络"); });
  const publish = t.mock.fn(() => { throw new Error("notify 稿不调用适配器"); });
  const adapter = validateAdapter({
    platform: "xiaohongshu", capabilities: { publish: "web", collect: "none" }, ready: () => null, publish,
  }, "adapter-xiaohongshu");
  const result = handlers["publish.approve"]({ cutId: f.cutIds[0], when: "now" });
  assert.equal(result.approved[0].publishId, publishId);
  const run = db().prepare("SELECT * FROM run WHERE target_id = ?").get(publishId);
  assert.deepEqual(await buildHandlers([adapter]).publish(run), { state: "notify_pending" });
  assert.equal(store.getPublish(publishId).state, "notify_pending");
  assert.equal(publish.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("ACC-problems-09 看门狗从 fake-chrome 读代理错误页，正常页照旧写超时", async () => {
  const f = fixture();
  const proxyAccount = f.account("douyin");
  const healthyAccount = f.otherAccount("douyin");
  const proxy = f.publish(proxyAccount);
  const healthy = f.publish(healthyAccount);
  const absent = f.publish(f.otherAccount("douyin"));
  const now = Date.now();
  for (const id of [proxy, healthy, absent]) {
    db().prepare("UPDATE publish SET state = 'draft_running', updated_at = ? WHERE id = ?").run(now - 6 * 60e3, id);
  }
  process.env.FAKE_CHROME_PAGES = '["http://127.0.0.1/placeholder"]';
  try {
    process.env.FAKE_CHROME_PAGE_ERROR = "ERR_PROXY_CONNECTION_FAILED";
    await openAccount({ accountId: proxyAccount, headless: true });
    delete process.env.FAKE_CHROME_PAGE_ERROR;
    await openAccount({ accountId: healthyAccount, headless: true });

    const { failed } = await sweepStuckPublishesWithBrowser({ now, timeoutMs: 5 * 60e3 });
    assert.deepEqual(failed.sort(), [proxy, healthy, absent].sort());
    const proxyRow = store.getPublish(proxy);
    assert.equal(proxyRow.error_code, "network_unreachable");
    assert.equal(proxyRow.error_message, "发布机连不上抖音：网络或代理断了（ERR_PROXY_CONNECTION_FAILED）。网络恢复后再试一次");
    for (const id of [healthy, absent]) {
      const row = store.getPublish(id);
      assert.equal(row.error_code, "timeout");
      assert.match(row.error_message, /草稿超过 5 分钟没有推进/);
    }
    for (const id of failed) {
      assert.equal(store.getPublish(id).state, "failed");
      const event = db().prepare("SELECT payload_json FROM event WHERE publish_id = ? AND type = 'publish.failed'").get(id);
      assert.equal(JSON.parse(event.payload_json).reason, store.getPublish(id).error_code);
    }
  } finally {
    delete process.env.FAKE_CHROME_PAGE_ERROR;
    delete process.env.FAKE_CHROME_PAGES;
    await Promise.all([closeAccount(proxyAccount), closeAccount(healthyAccount)]);
  }
});
