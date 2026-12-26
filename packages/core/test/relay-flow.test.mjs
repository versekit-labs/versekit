// 制作机 → 云端中转 → 发布机（#226，ACC-relay-02/03/04）。
// 制作机和发布机是两个临时 HIFABU_HOME，中转是本机 127.0.0.1 上起的真服务；
// 不碰 volc1，不碰任何平台账号，视频是几个字节的假文件。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync, statSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createHash, createHmac } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

process.env.HIFABU_OFFLINE = "1";
const ROOT = mkdtempSync(join(tmpdir(), "vk-rf-")); // macOS 的 Unix socket 路径最多 104 字节
const MAKER = join(ROOT, "maker");
const PUBLISHER = join(ROOT, "publisher");
const CLOUD = join(ROOT, "cloud");
process.env.HIFABU_HOME = MAKER;

const core = await import("../src/index.mjs");
function as(home) {
  if (process.env.HIFABU_HOME === home) return;
  core.close();
  process.env.HIFABU_HOME = home;
}
const store = await import("../src/store.mjs");
const { shownArgs } = await import("./approve-shown.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { createDeliveryHandlers, formatDelivery, formatWorkPush } = await import("../src/maker-handlers.mjs");
const { setLoginRecording } = await import("../src/adapters.mjs");
const { startDaemon } = await import("../src/daemon.mjs");
const { createPublisherInbox } = await import("../src/publisher-inbox.mjs");
const { findCommand } = await import("../src/commands.mjs");
const { updateConfig, readConfig } = await import("../src/config.mjs");
const { createRelayServer, getDeliveryStatus, getGroupSnapshot, listDeliveries, ping, pushBlob, pushDelivery, reportState } = await import("../../relay/src/index.mjs");
const { deliveryFiles } = await import("../../relay/src/delivery-v1.mjs");
const { applyPublishResult, publishInputFor, resolvePublishAsset, resolvePublishCopy } = await import("../src/publish-flow.mjs");
const { deliverPending, NEW_WORK_DELAY_MS } = await import("../src/notify.mjs");

const PUSH = "push-secret-xyz";
const PULL = "pull-secret-abc";
const logs = [];
const adapters = [
  { platform: "bilibili", adapter: { ready: () => null } },
  { platform: "xiaohongshu", adapter: { ready: () => null } },
  { platform: "tiktok", adapter: { ready: () => null } },
  { platform: "tiktok-api", adapter: { ready: () => null } },
  { platform: "youtube", adapter: { ready: () => null } },
];
const mk = () => createCoreHandlers({ adapters, log: (l) => logs.push(String(l)) });
let maker, publisher, relay, url;
let freeBytes = 50 * 1024 ** 3;
const sha = (b) => createHash("sha256").update(b).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cli = async (...args) => {
  const vk = fileURLToPath(new URL("../../cli/src/hifabu.mjs", import.meta.url));
  return (await promisify(execFile)(process.execPath, [vk, ...args], { env: process.env })).stdout;
};

function video(name, bytes) {
  const path = join(ROOT, "src", name);
  writeFileSync(path, bytes);
  return path;
}
function manifestFile(name, doc) {
  const path = join(ROOT, "src", name);
  writeFileSync(path, JSON.stringify(doc));
  return path;
}
const goodDoc = (asset = "a.mp4") => ({
  title: "中转测试作品",
  cuts: [
    {
      title: "长片",
      copy: { bilibili: { title: "B站标题", body: "B站正文", tags: ["中转"] }, xiaohongshu: { title: "小红书标题", body: "小红书正文", tags: ["中转"] } },
      versions: [{ language: "zh", asset }],
    },
  ],
});
const cloudBlobs = () => readdirSync(join(CLOUD, "blobs"));
const cloudDeliveries = () => readdirSync(join(CLOUD, "deliveries"));

before(async () => {
  setLoginRecording(false);
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(ROOT, "src"), { recursive: true });
  relay = createRelayServer({ dataDir: CLOUD, pushToken: PUSH, pullToken: PULL, freeBytes: () => freeBytes });
  url = `http://127.0.0.1:${await relay.listen({ port: 0 })}`;

  as(MAKER);
  core.migrate();
  maker = mk();
  as(PUBLISHER);
  core.migrate();
  publisher = mk();
  const g = store.addGroup({ name: "主号组" });
  store.addAccount({ platform: "bilibili", handle: "@b", groupId: g.id });
  store.addAccount({ platform: "xiaohongshu", handle: "@x", groupId: g.id });
  store.addGroup({ name: "空组" });
  as(MAKER);
});
after(async () => {
  await relay.close();
  core.close();
  rmSync(ROOT, { recursive: true, force: true });
});

const works = (home) => { as(home); return store.listWorks(); };

test("ACC-relay-02 / ACC-deliver-02 work.push / relay.* / delivery.* 都在命令表里", () => {
  for (const name of ["work.push", "relay.status", "relay.connect", "relay.pull", "relay.retry", "relay.dismiss", "delivery.list", "delivery.show"]) assert.ok(findCommand(name), name);
  assert.equal(findCommand("work.push").http.method, "POST");
});

test("ACC-relay-02 / ACC-words-02 未接入 Hifabu 时说明怎么接入；connect 校验 token 种类，写配置权限 600，token 不进日志", async () => {
  as(MAKER);
  const m = manifestFile("m0.json", goodDoc());
  video("a.mp4", Buffer.from("aaaa"));
  await assert.rejects(maker["work.push"]({ manifest: m, group: "主号组" }), /这台电脑还没接入 Hifabu。请在系统页的「设备」里接入，或在 Hifabu 插件里登录。/);

  // 拉取 token 当推送 token 用：拒绝
  await assert.rejects(maker["relay.connect"]({ url, token: PULL, push: true }), /拉取令牌/);
  await assert.rejects(maker["relay.connect"]({ url, token: "wrong", push: true }), /Hifabu 无法验证这台电脑的登录/);
  assert.equal(readConfig().relay, undefined, "没连成功就不写配置");

  const r = await maker["relay.connect"]({ url: `${url}/`, token: PUSH, push: true });
  assert.equal(r.connected, true);
  assert.ok(!JSON.stringify(r).includes(PUSH));
  assert.equal(readConfig().relay.url, url, "地址去掉结尾斜杠");
  if (process.platform !== "win32") assert.equal(statSync(core.paths().configFile).mode & 0o777, 0o600);
  assert.ok(!logs.some((l) => l.includes(PUSH) || l.includes(PULL)), "token 不进日志");
});

test("ACC-relay-02 清单不合格当场报错、不上传（云端一个字节都没有）", async () => {
  as(MAKER);
  const before = [cloudBlobs().length, cloudDeliveries().length];
  const cases = [
    [manifestFile("bad1.json", goodDoc("不存在.mp4")), /找不到成片/],
    [manifestFile("bad2.json", { ...goodDoc(), cuts: [{ title: "长片", copy: { 微博: { title: "x" } }, versions: [{ language: "zh", asset: "a.mp4" }] }] }), /不认识的平台/],
    [manifestFile("bad3.json", { ...goodDoc(), cuts: [{ title: "长片", copy: { xiaohongshu: { title: "这个标题肯定超过了小红书的二十个字的限制所以要被拒绝" } }, versions: [{ language: "zh", asset: "a.mp4" }] }] }), /小红书/],
    [manifestFile("bad4.json", { title: "没有成片", cuts: [] }), /至少要有一支成片/],
    [manifestFile("bad-source.json", { ...goodDoc(), source: " " }), /来源\s*不能为空/],
    [join(ROOT, "src", "nope.json"), /找不到清单/],
  ];
  for (const [manifest, re] of cases) await assert.rejects(maker["work.push"]({ manifest, group: "主号组" }), re);
  await assert.rejects(maker["work.push"]({ manifest: manifestFile("ok.json", goodDoc()), group: " " }), /账号组/);
  assert.deepEqual([cloudBlobs().length, cloudDeliveries().length], before);
});

let deliveryId;
test("ACC-relay-02 / ACC-words-02 交付成功：显示投递号和「等发布机来取」，制作机本地不建作品", async () => {
  as(MAKER);
  const r = await maker["work.push"]({ manifest: manifestFile("good.json", goodDoc()), group: "主号组" });
  deliveryId = r.id;
  assert.match(r.id, /^dl_[0-9a-f]+$/);
  assert.equal(r.message, `已交到 Hifabu，等发布机来取。投递 ${r.id}。发布机收下后会等你确认。`);
  assert.deepEqual(r.files, [{ name: "a.mp4", size: 4, upload: true }]);
  assert.equal(store.listWorks().length, 0, "制作机本地不建作品");
  assert.ok(cloudBlobs().includes(sha(Buffer.from("aaaa"))));
  const d = JSON.parse(readFileSync(join(CLOUD, "deliveries", `${deliveryId}.json`)));
  assert.equal(d.state, "pending");
  assert.equal(d.group, "主号组");
});

test("ACC-relay-03 发布机 connect 后 pull：下载、核对、入库，平台稿全部待确认，回报「已入库」", async () => {
  as(PUBLISHER);
  assert.equal(publisher["relay.status"]().connection, "not_configured");
  await assert.rejects(publisher["relay.pull"](), /还没有连中转/);
  await assert.rejects(publisher["relay.connect"]({ url, token: PUSH }), /推送令牌/);
  await publisher["relay.connect"]({ url, token: PULL });

  const r = await publisher["relay.pull"]();
  assert.deepEqual(r.ingested, [deliveryId]);
  const list = store.listWorks();
  assert.equal(list.length, 1);
  const w = store.showWork(list[0].id);
  assert.equal(w.title, "中转测试作品");
  assert.equal(w.source, join(core.paths().state, "relay-inbox", deliveryId), "旧清单按投递号入库");
  const pubs = w.cuts.flatMap((c) => c.publishes);
  assert.deepEqual(pubs.map((p) => p.platform).sort(), ["bilibili", "xiaohongshu"]);
  assert.ok(pubs.every((p) => p.state === "pending_confirm"), "一律待确认");
  assert.equal(pubs.find((p) => p.platform === "bilibili").title, "B站标题", "文案跟着清单走");
  // 文件落在发布机本地、哈希一致
  const asset = w.cuts[0].versions[0].asset;
  assert.ok(asset.startsWith(join(PUBLISHER, ".local", "state", "versekit", "relay-inbox")));
  assert.equal(sha(readFileSync(asset)), sha(Buffer.from("aaaa")));
  // 回报了「已入库」
  assert.equal(JSON.parse(readFileSync(join(CLOUD, "deliveries", `${deliveryId}.json`))).state, "ingested");
  // 没有任何发布任务被排进队列：没确认的到时间也不会发
  assert.equal(core.open().prepare("SELECT COUNT(*) n FROM run WHERE kind='publish'").get().n, 0);
  assert.equal(core.open().prepare("SELECT COUNT(*) n FROM publish WHERE state != 'pending_confirm'").get().n, 0);
});

test("ACC-relay-04 新作品出现在「今天」等确认；vk relay status 给出连接状态与上次拉取时间", async () => {
  as(PUBLISHER);
  const today = publisher["today"]({});
  assert.ok(JSON.stringify(today).includes("中转测试作品"));
  const s = publisher["relay.status"]();
  assert.equal(s.connection, "ok");
  assert.equal(s.configured, true);
  assert.ok(s.lastPullAt > Date.now() - 60e3);
  assert.equal(s.intervalMinutes, 5);
  assert.deepEqual(s.downloading, []);
  assert.equal(s.recent[0].state, "ingested");
  assert.ok(!JSON.stringify(s).includes(PULL), "状态里没有 token");
});

test("ACC-outdated-04 发布机显示被挡期数，同一批只通知一次，更新后清零", async () => {
  let reply = { deliveries: [], waitingForPublisherUpdateCount: 2, waitingForPublisherUpdateBatch: sha("first batch") };
  const server = createServer((req, res) => {
    req.resume();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(reply));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    as(join(ROOT, "waiting-publisher"));
    core.migrate();
    updateConfig({ relay: { url: `http://127.0.0.1:${server.address().port}`, pull_token: PULL } });
    const publisher = createCoreHandlers({ offline: true });
    const count = (machine = publisher) => machine["relay.status"]().waitingForPublisherUpdateCount;
    const cards = [];
    const notification = {
      channel: { channel: "feishu", async send({ card }) { cards.push(card); return { messageId: "om_local" }; } },
      binding: { external_user_id: "fake-owner" },
    };
    assert.equal(count(), 0);
    await publisher["relay.pull"]();
    assert.equal(count(), 2);
    assert.equal((await deliverPending(notification)).sent, 1);

    const restarted = createCoreHandlers({ offline: true });
    assert.equal(count(restarted), 2);
    await restarted["relay.pull"]();
    assert.equal((await deliverPending(notification)).sent, 0);

    reply.waitingForPublisherUpdateBatch = sha("different IDs, same count");
    await restarted["relay.pull"]();
    assert.equal(count(restarted), 2);
    assert.equal((await deliverPending(notification)).sent, 1);
    assert.deepEqual(cards.map((card) => card.elements[0].text.content), Array(2).fill(
      "有 2 期新内容要更新后才能收\n在发布机的「系统」页点「现在更新」，更新后会自动收下。",
    ));

    reply = { deliveries: [], waitingForPublisherUpdateCount: 0 };
    await restarted["relay.pull"]();
    assert.equal(count(restarted), 0);
    assert.equal((await deliverPending(notification)).sent, 0);
    reply = { deliveries: [] }; // A relay that predates the extra fields.
    await restarted["relay.pull"]();
    assert.equal(count(restarted), 0);
    assert.equal((await deliverPending(notification)).sent, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    as(PUBLISHER);
  }
});

test("ACC-deliver-04 制作机读到入库摘要与来取时间，同一待确认事件供今天和飞书复用", async () => {
  as(PUBLISHER);
  const work = store.listWorks()[0];
  const expected = `新到 1 期：${work.title}，2 条等你确认`;
  assert.deepEqual(publisher.today({}).arrivals, [{ workId: work.id, count: 2, message: expected }]);
  const cards = [];
  const channel = { channel: "feishu", async send({ card }) {
    cards.push(card);
    return { messageId: "om_local" };
  } };
  const notification = { channel, binding: { external_user_id: "fake-owner" }, now: Date.now() + NEW_WORK_DELAY_MS + 1 };
  assert.equal((await deliverPending(notification)).sent, 1);
  assert.equal((await deliverPending(notification)).sent, 0);
  assert.deepEqual(cards.map((card) => card.header.title.content), [`主号组 · 新到 ${work.title}，2 条等你确认`]);
  assert.ok(cards[0].body.elements.some((element) => element.content?.includes(expected)), "飞书仍展示中转到达摘要");

  as(MAKER);
  const row = await maker["delivery.show"]({ id: deliveryId });
  assert.equal(row.state, "awaiting_confirmation");
  assert.ok(row.lastPullAt > Date.now() - 60e3);
  assert.equal(row.summary.workId, work.id);
  assert.deepEqual(row.summary.drafts.map((d) => [d.platform, d.account]).sort(), [["bilibili", "@b"], ["xiaohongshu", "@x"]]);
  assert.ok(row.summary.drafts.every((draft) => draft.suggestedAt === null && draft.timeSource === "system"), "系统排的建议时间不回报给制作机（ACC-user-time-01）");
  assert.deepEqual(row.summary.rejected, []);
  assert.deepEqual((await maker["delivery.list"]()).deliveries.find((d) => d.id === deliveryId), row);
  assert.ok(!JSON.stringify(row).includes(ROOT), "查投递不会带上源文件路径");
});

test("ACC-relay-03 同一投递 id 只入库一次：重复拉取、中转状态丢了、服务重启都不重复", async () => {
  as(PUBLISHER);
  await publisher["relay.pull"]();
  assert.equal(store.listWorks().length, 1, "重复拉取");

  // 模拟「回报没送到」：中转还把它当待拉取
  const f = join(CLOUD, "deliveries", `${deliveryId}.json`);
  const d = JSON.parse(readFileSync(f));
  writeFileSync(f, JSON.stringify({ ...d, state: "pending", ingested_at: undefined, summary: undefined }));
  const restarted = mk(); // 服务重启 = 新的 handlers，记录在库里
  const r = await restarted["relay.pull"]();
  assert.deepEqual(r.skipped, [deliveryId]);
  assert.equal(store.listWorks().length, 1, "没有重复作品");
  assert.equal(core.open().prepare("SELECT COUNT(*) n FROM publish").get().n, 2, "没有重复平台稿");
  assert.equal(JSON.parse(readFileSync(f)).state, "ingested", "补报了「已入库」");
  assert.deepEqual(JSON.parse(readFileSync(f)).summary, d.summary, "补报也带原有摘要");
});

test("ACC-sysfix-08 缺组、缺账号时等本机修好，重启后用已下载的文件收下并补报制作机", async () => {
  as(MAKER);
  video("g.mp4", Buffer.from("gggg"));
  const group = "不存在的组";
  const { id } = await maker["work.push"]({ manifest: manifestFile("g.json", { ...goodDoc("g.mp4"), title: "没有这个组" }), group });
  const home = join(ROOT, "recover");
  as(home);
  core.migrate();
  const receiver = mk();
  await receiver["relay.connect"]({ url, token: PULL });
  assert.deepEqual((await receiver["relay.pull"]()).waiting.map((w) => w.id), [id]);
  assert.equal(store.listWorks().length, 0);
  const waiting = receiver["relay.status"]();
  assert.deepEqual(waiting.failures, []);
  assert.deepEqual(waiting.waiting[0].action, { group });
  assert.equal(waiting.waiting[0].errorCode, "delivery_group_missing");
  const receipt = () => getDeliveryStatus({ url, token: PUSH, id });
  assert.equal((await receipt()).state, "failed", "旧协议用 failed 带回原因");
  as(MAKER);
  const status = await maker["delivery.show"]({ id });
  assert.equal(status.state, "waiting_for_publisher_setup");
  assert.equal(status.message, "发布机上还差一步：这台发布机上没有账号组「不存在的组」，在发布机处理好后会自动收下");

  as(home);
  await receiver["relay.pull"]();
  assert.equal(receiver["relay.status"]().waiting[0].at, waiting.waiting[0].at);
  assert.equal(core.open().prepare("SELECT COUNT(*) n FROM event WHERE type = 'delivery.failed'").get().n, 1);
  const { id: groupId } = store.addGroup({ name: group });
  const restarted = mk();
  const fetchNormally = globalThis.fetch;
  const downloads = [];
  let loseReport = true;
  globalThis.fetch = async (input, init) => {
    const path = new URL(input).pathname;
    if (path.startsWith("/v1/blobs/")) downloads.push(path);
    if (path === `/v1/deliveries/${id}/state` && JSON.parse(init.body).state === "ingested" && loseReport) {
      loseReport = false;
      return new Response("暂时不可用", { status: 503 });
    }
    return fetchNormally(input, init);
  };
  try {
    assert.equal((await restarted["relay.pull"]()).waiting[0].errorCode, "delivery_group_empty");
    assert.deepEqual(restarted["relay.status"]().waiting[0].action, { groupId });
    assert.equal(store.listWorks().length, 0);
    store.addAccount({ platform: "bilibili", handle: "@recovery", groupId });
    assert.deepEqual((await restarted["relay.pull"]()).ingested, [id]);
    assert.equal((await receipt()).state, "failed", "回报失败只留待补报，作品已在本机收下");
    const { workId } = store.getRelayDelivery(id);
    const work = store.showWork(workId);
    assert.deepEqual(work.cuts[0].publishes.map((p) => p.state), ["pending_confirm"]);
    assert.deepEqual(restarted["relay.status"]().waiting, []);
    assert.deepEqual((await mk()["relay.pull"]()).skipped, [id]);
    assert.equal(store.showWork(workId).cuts[0].rev, work.cuts[0].rev);
    assert.deepEqual(downloads, []);
  } finally {
    globalThis.fetch = fetchNormally;
  }
  assert.equal((await receipt()).state, "ingested");
  as(MAKER);
  const arrived = await maker["delivery.show"]({ id });
  assert.equal(arrived.state, "awaiting_confirmation");
  assert.match(arrived.message, /^到了。/);
});

test("ACC-sysfix-08 清单不合法仍然失败并提示重新交付，即使本机没有同名组", async () => {
  as(MAKER);
  const blob = sha(Buffer.from("eeee"));
  await pushBlob({ url, token: PUSH, file: video("e.mp4", Buffer.from("eeee")), sha256: blob, size: 4 });
  // 绕过制作机的校验，直接往中转投一条坏清单。
  const badId = "dl_" + "b".repeat(16);
  const res = await fetch(`${url}/v1/deliveries`, {
    method: "POST",
    headers: { authorization: `Bearer ${PUSH}`, "content-type": "application/json" },
    body: JSON.stringify({ id: badId, group: "不存在的组", manifest: { title: "坏清单", cuts: [{ title: "长片", copy: { 微博: { title: "x" } }, versions: [{ language: "zh", asset: `blob:${blob}` }] }] }, blobs: [{ sha256: blob, size: 4, name: "e.mp4" }] }),
  });
  assert.equal(res.status, 201);
  as(PUBLISHER);
  const out = await publisher["relay.pull"]();
  assert.deepEqual(out.failed.map(({ id }) => id), [badId]);
  assert.ok(!store.listWorks().some(({ title }) => title === "坏清单"));
  const f = publisher["relay.status"]().failures;
  assert.ok(f.some((x) => x.id === badId && /不认识的平台/.test(x.message)));
  as(MAKER);
  const failed = await maker["delivery.show"]({ id: badId });
  assert.equal(failed.state, "failed");
  assert.match(failed.nextStep, /在制作机上重新交一次/);
});

test("ACC-sysfix-08 方案缺行，整期等在本机；CLI 和 HTTP 都能再收同一投递", async () => {
  as(MAKER);
  const group = "方案组";
  video("plan-retry.mp4", Buffer.from("plan retry"));
  const doc = { ...goodDoc("plan-retry.mp4"), title: "等补一个方案行" };
  doc.cuts.push({ title: "English", versions: [{ language: "en", asset: "plan-retry.mp4" }] });
  const { id } = await maker["work.push"]({ manifest: manifestFile("plan-retry.json", doc), group });
  as(join(ROOT, "plan-retry"));
  core.migrate();
  const receiver = mk();
  await receiver["relay.connect"]({ url, token: PULL });
  const { id: groupId } = store.addGroup({ name: group });
  store.addAccount({ platform: "bilibili", handle: "@plan-retry", groupId });
  const row = { group: groupId, kind: "video", platforms: ["bilibili"] };
  receiver["plan.set"]({ ...row, language: "zh" });
  receiver["plan.set"]({ group: groupId, remove: true });
  await receiver["relay.pull"]();
  const [waiting] = receiver["relay.status"]().waiting;
  assert.equal(waiting.errorCode, "delivery_plan_row_missing");
  assert.deepEqual(waiting.action, { groupId, kind: "video", language: "en" });
  assert.deepEqual(store.listWorks(), []);
  const daemon = await startDaemon({ handlers: receiver, port: 0, runQueue: false, offline: true });
  try {
    const cliResult = JSON.parse(await cli("relay", "retry", id, "--json"));
    assert.equal(cliResult.state, "waiting");
    assert.equal(cliResult.reason, waiting.reason);
    receiver["plan.set"]({ ...row, language: "en" });
    const request = await fetch(`http://127.0.0.1:${daemon.port}${findCommand("relay.retry").http.path.replace(":id", id)}`, { method: "POST" });
    assert.equal(request.status, 200);
    assert.deepEqual(await request.json(), { ok: true, id, state: "ingested" });
    const work = store.showWork(store.getRelayDelivery(id).workId);
    assert.deepEqual(work.cuts.map((cut) => cut.publishes.map((p) => p.state)), [["pending_confirm"], ["pending_confirm"]]);
    assert.deepEqual(receiver["relay.status"]().waiting, []);
  } finally {
    await daemon.close();
  }
});

/** 一个假中转：列表里的文件内容和声明的 sha256 对不上；或者慢速下载，给进度用。 */
function fakeRelay({ bytes, declared, slowMs = 0, id }) {
  const server = createServer((req, res) => {
    // 旧中转只认识 GET /v1/deliveries。
    if (req.url === "/v1/deliveries/pull") {
      req.resume();
      res.writeHead(404);
      return res.end();
    }
    if (req.url.startsWith("/v1/deliveries/") && req.method === "POST") {
      req.resume();
      res.setHeader("content-type", "application/json");
      return res.end("{}");
    }
    if (req.url.startsWith("/v1/deliveries")) {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ deliveries: [{ id, group: "主号组", state: "pending", manifest: { title: "假作品", cuts: [{ title: "长片", versions: [{ language: "zh", asset: `blob:${declared}` }] }] }, blobs: [{ sha256: declared, size: bytes.length, name: "x.mp4" }] }] }));
    }
    res.writeHead(200, { "content-length": bytes.length });
    let i = 0;
    const step = Math.ceil(bytes.length / 8);
    const tick = () => {
      if (i >= bytes.length) return res.end();
      res.write(bytes.subarray(i, i + step));
      i += step;
      setTimeout(tick, slowMs);
    };
    tick();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` })));
}

test("ACC-relay-03 / ACC-words-02 哈希不符：不入库，说明怎么处理", async () => {
  const bytes = Buffer.from("actual-bytes-differ");
  const fake = await fakeRelay({ bytes, declared: sha(Buffer.from("declared-bytes")), id: "dl_" + "c".repeat(16) });
  try {
    as(PUBLISHER);
    updateConfig({ relay: { url: fake.url } });
    const before = store.listWorks().length;
    const out = await publisher["relay.pull"]();
    assert.equal(out.failed.length, 1);
    assert.equal(out.failed[0].reason, "发布机收到的文件「x.mp4」不完整，请在制作机上重新交一次。");
    assert.equal(store.listWorks().length, before);
    assert.match(publisher["relay.status"]().failures[0].message, /文件「x\.mp4」不完整/);
  } finally {
    fake.server.closeAllConnections?.();
    fake.server.close();
    updateConfig({ relay: { url } });
  }
});

test("ACC-relay-04 下载中：系统页/状态里看得见正在下载的投递和进度；下载不阻塞别的请求", async () => {
  const bytes = Buffer.alloc(80_000, 3);
  const fake = await fakeRelay({ bytes, declared: sha(bytes), slowMs: 60, id: "dl_" + "d".repeat(16) });
  try {
    as(PUBLISHER);
    updateConfig({ relay: { url: fake.url } });
    const pulling = publisher["relay.pull"]();
    let seen = null;
    for (let i = 0; i < 100 && !seen; i++) {
      await sleep(20);
      const d = publisher["relay.status"]().downloading[0];
      if (d && d.percent > 0 && d.percent < 100) seen = d;
    }
    assert.ok(seen, "下载过程中能读到进度");
    assert.equal(seen.name, "x.mp4");
    assert.ok(publisher["relay.status"]().pulling);
    assert.ok(typeof publisher["today"]({}) === "object", "后台下载时别的命令照常响应");
    assert.equal(publisher["relay.status"]().round.total, 1, "状态里有这一轮的投递数");
    assert.equal(publisher["relay.status"]().round.items[0].state, "downloading");
    await pulling;
    assert.deepEqual(publisher["relay.status"]().downloading, []);
    const rd = publisher["relay.status"]().round;
    assert.ok(rd.finishedAt);
    assert.ok(["ingested", "failed"].includes(rd.items[0].state), "ACC-relay-06 结束后留着每个投递的结果");
  } finally {
    fake.server.closeAllConnections?.();
    fake.server.close();
    updateConfig({ relay: { url } });
  }
});

test("ACC-relay-03 守护进程后台自动拉取：不用手动 pull，入库自己发生", async () => {
  as(MAKER);
  video("bg.mp4", Buffer.from("background-bytes"));
  const r = await maker["work.push"]({ manifest: manifestFile("bg.json", { ...goodDoc("bg.mp4"), title: "后台拉取作品" }), group: "主号组" });
  as(PUBLISHER);
  process.env.HIFABU_RELAY_START_DELAY_MS = "30";
  const daemon = await startDaemon({ handlers: mk(), port: 0, socketPath: join(ROOT, "d.sock"), runQueue: false, offline: true });
  try {
    // 等状态落定再断言：入库和回报「已入库」不是同一刻发生，不靠固定时长
    const stateOf = () => JSON.parse(readFileSync(join(CLOUD, "deliveries", `${r.id}.json`))).state;
    for (let i = 0; i < 400 && stateOf() !== "ingested"; i++) await sleep(30);
    assert.ok(store.listWorks().some((w) => w.title === "后台拉取作品"), "后台拉取入库了");
    assert.equal(stateOf(), "ingested");
  } finally {
    delete process.env.HIFABU_RELAY_START_DELAY_MS;
    await daemon.close();
  }
});

test("ACC-relay-04 系统页「这台发布机」逐条提示没收下的投递", () => {
  const html = readFileSync(new URL("../../web/public/system.html", import.meta.url), "utf8");
  assert.match(html, /\/api\/relay/);
  assert.match(html, /relayRows\(\)/);
  assert.match(html, /上次收到/);
  assert.match(html, /正在下载/);
  assert.match(html, /没收下：/);
  assert.match(html, /ui\.relay\?\.failures/);
  assert.match(html, /\$\{relayFailureRows\(\)\}/);
  assert.match(html, /\$\{relayAction\(\)\}/);
  assert.doesNotMatch(html, /vk relay/, "界面上不写命令（ACC-v3-nocli-01）");
});

test("ACC-deliver-01 / ACC-iface-05 0.1.0 旧清单仍按 source 更新成片、封面和待确认稿，已发稿跳过", async () => {
  const source = join(ROOT, "src", "episode-395");
  const send = async (version, body) => {
    as(MAKER);
    const asset = `episode-395-v${version}.mp4`;
    const cover = `episode-395-v${version}.png`;
    video(asset, `video v${version}`);
    video(cover, `cover v${version}`);
    const doc = { ...goodDoc(asset), title: `同一期标题第${version}版`, source: "episode-395" };
    doc.cuts[0].title = `片名第${version}版`;
    doc.cuts[0].cover = cover;
    doc.cuts[0].copy.default = { body };
    doc.cuts[0].copy.bilibili = { title: `B站第${version}版` };
    if (version === 1) doc.cuts[0].copy.bilibili.body = "旧B站专用正文";
    doc.cuts[0].copy.xiaohongshu.title = `小红书第${version}版`;
    return maker["work.push"]({ manifest: manifestFile("episode-395.json", doc), group: "主号组" });
  };

  const first = await send(1, "第一版通用正文");
  as(PUBLISHER);
  assert.deepEqual((await publisher["relay.pull"]()).ingested, [first.id]);
  const total = store.listWorks().length;
  const { workId } = store.getRelayDelivery(first.id);
  const original = store.showWork(workId);
  assert.equal(original.source, source);
  const [cut] = original.cuts;
  const draft = cut.publishes.find((p) => p.platform === "bilibili");
  const sent = cut.publishes.find((p) => p.platform === "xiaohongshu");
  core.transitionPublish(sent.id, "notify_pending");
  core.transitionPublish(sent.id, "published", { patch: { external_id: "local-fake", published_at: Date.now() } });
  const publishedRow = () => core.open().prepare("SELECT * FROM publish WHERE id = ?").get(sent.id);
  const before = publishedRow();

  const second = await send(2, "第二版通用正文");
  assert.notEqual(second.id, first.id);
  as(PUBLISHER);
  assert.deepEqual((await publisher["relay.pull"]()).ingested, [second.id]);
  assert.equal(store.listWorks().length, total);
  assert.equal(store.getRelayDelivery(second.id).workId, workId);
  const updated = store.showWork(workId);
  assert.equal(updated.title, "同一期标题第2版");
  assert.equal(updated.cuts.length, 1);
  assert.equal(updated.cuts[0].id, cut.id);
  assert.equal(updated.cuts[0].title, "片名第2版");
  const [version] = updated.cuts[0].versions;
  assert.equal(readFileSync(version.asset, "utf8"), "video v2");
  assert.equal(version.generic.body, "第二版通用正文");
  const { meta_json: versionMeta } = core.open().prepare("SELECT meta_json FROM cut_version WHERE id = ?").get(version.id);
  assert.equal(readFileSync(JSON.parse(versionMeta).cover, "utf8"), "cover v2");

  assert.equal(updated.cuts[0].publishes.length, 2);
  const refreshed = updated.cuts[0].publishes.find((p) => p.id === draft.id);
  assert.equal(refreshed.state, "pending_confirm");
  assert.equal(refreshed.title, "B站第2版");
  assert.equal(refreshed.body, "第二版通用正文");
  const { overrides_json: oldOverrides, ...oldRow } = before;
  const { overrides_json: newOverrides, ...newRow } = publishedRow();
  const { pendingEdit, relayPublishedV1, ...unchangedOverrides } = JSON.parse(newOverrides);
  assert.deepEqual(newRow, oldRow);
  assert.deepEqual(unchangedOverrides, JSON.parse(oldOverrides));
  assert.equal(relayPublishedV1.title, "小红书第1版");
  assert.equal(pendingEdit.title, "小红书第2版");
  assert.equal(updated.cuts[0].publishes.find((p) => p.id === sent.id).title, "小红书第1版");
  const readReceipt = async () => {
    const response = await fetch(`${url}/v1/deliveries/${second.id}`, { headers: { authorization: `Bearer ${PUSH}` } });
    assert.equal(response.status, 200);
    return response.json();
  };
  const report = await readReceipt();
  assert.equal(report.state, "ingested");
  assert.match(report.reason, /已发布.*小红书 @x/);

  // 中转没收到回报时，重启后使用本地记录补报，并且不重新入库。
  const deliveryFile = join(CLOUD, "deliveries", `${second.id}.json`);
  const delivery = JSON.parse(readFileSync(deliveryFile, "utf8"));
  delete delivery.reason;
  writeFileSync(deliveryFile, JSON.stringify({ ...delivery, state: "downloaded" }));
  assert.deepEqual((await mk()["relay.pull"]()).skipped, [second.id]);
  assert.equal((await readReceipt()).reason, report.reason);
  assert.equal(store.showWork(workId).cuts[0].rev, updated.cuts[0].rev);
});

function deliveryV1(revision) {
  const file = (name, data) => ({ name, sha256: sha(data), size: Buffer.byteLength(data) });
  const body = "第" + revision + "版正文";
  const videoData = "video v" + revision;
  const coverData = "cover v" + revision;
  const manifest = {
    schema: "hifabu.delivery/1",
    work: { key: "p_7Q3M9X2K/459", title: "交付接口第" + revision + "版", language: revision === 1 ? "en" : "zh" },
    cuts: [{
      video: file("episode459-v" + revision + ".mp4", videoData),
      cover: file("episode459-v" + revision + ".png", coverData),
      copy: { default: { body, tags: ["第" + revision + "版"], newCopyField: "忽略" }, bilibili: { title: "B站第" + revision + "版" },
        shipinhao: { title: "视频号" }, newPlatform: { title: "忽略" } },
    }],
    target: { group: "主号组" }, from: { client: "hifabu-plugin/0.2.0" }, newField: { caption: "未知字段仍原样保存" },
  };
  video(manifest.cuts[0].video.name, videoData);
  video(manifest.cuts[0].cover.name, coverData);
  return manifest;
}

test("ACC-iface-02 / ACC-iface-04 同一个 work.key 连交两次只有一个作品，未发稿更新、已发稿原样保留", async () => {
  const send = async (manifest) => {
    // Simulate a newer writer whose extensions are unknown to this publisher.
    const files = deliveryFiles(manifest).map((file) => ({ ...file, path: join(ROOT, "src", file.name) }));
    const pushed = await pushDelivery({ url, token: PUSH, group: manifest.target.group, manifest, files });
    const stored = JSON.parse(readFileSync(join(CLOUD, "deliveries", pushed.id + ".json"), "utf8"));
    assert.deepEqual(stored.manifest, manifest, "中转原样保存未知字段");
    as(PUBLISHER);
    assert.deepEqual((await publisher["relay.pull"]()).ingested, [pushed.id]);
    return { id: pushed.id, workId: store.getRelayDelivery(pushed.id).workId };
  };

  const total = works(PUBLISHER).length;
  await publisher["relay.pull"]();
  assert.deepEqual((await ping({ url, token: PUSH })).accepts, ["hifabu.delivery/1"]);
  const first = await send(deliveryV1(1));
  const original = store.showWork(first.workId);
  assert.equal(original.ai_generated, true, "ACC-aigc-01：清单缺省时按是");
  const [cut] = original.cuts;
  const draft = cut.publishes.find((p) => p.platform === "bilibili");
  const sent = cut.publishes.find((p) => p.platform === "xiaohongshu");
  core.transitionPublish(sent.id, "notify_pending");
  core.transitionPublish(sent.id, "published", { patch: { external_id: "local-v1", published_at: Date.now() } });
  const published = () => {
    const { overrides_json, ...row } = core.open().prepare("SELECT * FROM publish WHERE id = ?").get(sent.id);
    const { overridesJson, ...copy } = resolvePublishCopy(sent.id);
    return {
      row: { ...row, overrides: originalOverrides(overrides_json) },
      media: resolvePublishAsset(sent.id),
      copy: { ...copy, overrides: originalOverrides(overridesJson) },
    };
  };
  function originalOverrides(json) {
    const { pendingEdit, ...saved } = JSON.parse(json);
    return saved;
  }
  const before = published();
  const daemon = await startDaemon({ handlers: publisher, port: 0, runQueue: false, offline: true });
  try {
    const response = await fetch(`http://127.0.0.1:${daemon.port}/api/works/${first.workId}/ai-generated`, {
      method: "POST", headers: { "content-type": "application/json", "x-vk-origin": "web" },
      body: JSON.stringify({ ai_generated: false }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ai_generated, false);
  } finally {
    await daemon.close();
  }
  assert.equal(draft.state, "pending_confirm");
  core.transitionPublish(draft.id, "queued");
  core.transitionPublish(draft.id, "auto_running");
  const originalDraft = publishInputFor(draft.id);

  const second = await send(deliveryV1(2));
  assert.notEqual(first.id, second.id);
  assert.equal(second.workId, first.workId);
  assert.equal(store.listWorks().length, total + 1);
  assert.equal(store.showWork(second.workId).title, "交付接口第2版");
  assert.equal(store.showWork(second.workId).ai_generated, false, "省略标记的重交保留作品页的选择");
  assert.deepEqual(published(), before, "已发稿的文案、文件、语言和状态都原样保留");
  const afterDraft = resolvePublishCopy(draft.id);
  assert.equal(afterDraft.body, "第2版正文");
  assert.equal(afterDraft.title, "B站第2版");
  assert.equal(afterDraft.language, "zh");
  assert.equal(JSON.parse(afterDraft.metaJson).ai_generated, false);
  assert.equal(readFileSync(resolvePublishAsset(draft.id).asset, "utf8"), "video v2");
  assert.equal(readFileSync(JSON.parse(afterDraft.metaJson).cover, "utf8"), "cover v2");
  const finalCut = store.showWork(second.workId).cuts[0];
  assert.equal(finalCut.id, cut.id);
  assert.deepEqual(finalCut.publishes.map(({ state, title, body, tags }) => ({ state, title, body, tags })),
    finalCut.publishes.map((p) => p.id === sent.id
      ? { state: "published", title: before.copy.title, body: before.copy.body, tags: before.copy.tags }
      : { state: "auto_running", title: afterDraft.title, body: afterDraft.body, tags: afterDraft.tags }));
  as(MAKER);
  assert.match((await maker["delivery.show"]({ id: second.id })).reason, /已发布.*小红书 @x/);

  // 如果平台在收新版期间才回报成功，仍以真正提交给适配器的文件和文案为准。
  as(PUBLISHER);
  applyPublishResult(draft.id, { state: "published", id: "local-deferred", url: "https://example.invalid/local", visibility: "public" }, originalDraft);
  assert.equal(resolvePublishAsset(draft.id).asset, originalDraft.asset);
  assert.equal(resolvePublishCopy(draft.id).body, originalDraft.copy.body);

  const explicit = deliveryV1(2);
  explicit.work.ai_generated = true;
  await send(explicit);
  assert.equal(store.showWork(first.workId).ai_generated, true, "明确为是的重交更新作品");
  assert.equal(JSON.parse(resolvePublishCopy(draft.id).metaJson).ai_generated, false, "已发稿保留发布时的值");
  explicit.work = { ...explicit.work, key: "p_7Q3M9X2K/459-no-ai", ai_generated: false };
  const withoutAi = await send(explicit);
  assert.equal(store.showWork(withoutAi.workId).ai_generated, false, "首次交付明确为否");
});

test("ACC-aigc-01/02 按平台重交后待发稿跟作品更新标记，已发稿保留本次请求的值", async (t) => {
  const { buildRequest } = await import("../../adapter-youtube/src/index.mjs");
  const { postSettings } = await import("../../adapter-tiktok-api/src/index.mjs");
  const priorHome = process.env.HIFABU_HOME;
  as(join(ROOT, "aigc"));
  t.after(() => {
    core.close();
    as(priorHome);
  });
  core.migrate();
  const group = store.addGroup({ name: "AI 声明回归组" });
  const { id: accountId } = store.addAccount({ platform: "youtube", handle: "@aigc", groupId: group.id });
  const oldAsset = video("aigc-first.mp4", "original video");
  const makePlan = (asset) => ({
    title: "平台稿 AI 声明",
    cuts: ["排队稿", "失败待重试稿", "已发稿"].map((title) => ({
      title, versions: [{ language: "zh", asset, meta: { deliveryPlatforms: ["youtube"] } }],
    })),
  });
  const relay = { relay: true, deliveryKey: "test/aigc-retry", relayScope: "test", relayTargetIds: () => new Set([accountId]) };
  const work = store.upsertWork({ ...makePlan(oldAsset), ai_generated: true }, relay);
  const [queued, failed, published] = work.cutIds.map((cutId) => store.createPublish({ workId: work.id, accountId, cutId }).id);
  core.transitionPublish(queued, "queued");
  core.transitionPublish(failed, "queued");
  core.transitionPublish(failed, "failed");
  core.transitionPublish(published, "notify_pending");
  core.transitionPublish(published, "published");

  store.upsertWork(makePlan(video("aigc-repeat.mp4", "replacement video")), relay);
  const queuedOverrides = JSON.parse(store.getPublish(queued).overrides_json);
  assert.equal(queuedOverrides.relayPublishedV1.asset, oldAsset, "重交仍保留已确认的素材");
  assert.ok(!Object.hasOwn(queuedOverrides.relayPublishedV1, "ai_generated"), "待发稿的快照不冻结 AI 标记");
  const stale = JSON.parse(store.getPublish(failed).overrides_json);
  stale.relayPublishedV1.ai_generated = true;
  core.open().prepare("UPDATE publish SET overrides_json = ? WHERE id = ?").run(JSON.stringify(stale), failed);

  const check = (id, state, expected) => {
    assert.equal(store.getPublish(id).state, state);
    const copy = resolvePublishCopy(id);
    const meta = JSON.parse(copy.metaJson);
    assert.equal(meta.ai_generated, expected, state);
    assert.equal(buildRequest({ copy, meta }).resource.status.containsSyntheticMedia, expected, state);
    assert.equal(postSettings({ work_meta: copy.metaJson, overrides_json: copy.overridesJson }).aigc, expected, state);
  };
  for (const aiGenerated of [false, true, false]) {
    store.setWorkAiGenerated(work.id, aiGenerated);
    check(queued, "queued", aiGenerated);
    check(failed, "failed", aiGenerated);
    check(published, "published", true);
  }
  core.transitionPublish(failed, "queued");
  core.transitionPublish(failed, "auto_running");
  const input = publishInputFor(failed);
  store.setWorkAiGenerated(work.id, true);
  applyPublishResult(failed, { id: "aigc-retry", url: "https://example.invalid/aigc-retry", state: "published", visibility: "public" }, input, { collect: false });
  check(queued, "queued", true);
  check(failed, "published", false);
});

test("ACC-edit-05/07/08 已发稿再交按字段和封面内容比较，CLI 与 HTTP 确认或放弃修改", async () => {
  const group = "主号组";
  const file = (name, data) => ({ name, path: video(name, data), sha256: sha(data), size: Buffer.byteLength(data) });
  const asset = file("edit-600.mp4", "edit-600 video");
  const originalCover = file("edit-600-original.png", "edit-600 cover");
  const renamedCover = file("edit-600-renamed.png", "edit-600 cover");
  const newCover = file("edit-600-changed.png", "edit-600 changed cover");
  const describe = ({ path, ...wire }) => wire;
  const makeCut = (title, cover, body = "原正文") => ({
    title, video: describe(asset), ...(cover ? { cover: describe(cover) } : {}),
    platforms: ["xiaohongshu"], copy: { default: { title: "原标题", body, tags: ["原话题"] } },
  });
  const submit = async (cuts, covers) => {
    const manifest = { schema: "hifabu.delivery/1", work: { key: "edit/600", title: "已发稿复交" }, cuts, target: { group }, from: { client: "offline-fixture" } };
    const { id } = await pushDelivery({ url, token: PUSH, group, manifest, files: [asset, ...covers] });
    as(PUBLISHER);
    const result = await publisher["relay.pull"]();
    assert.deepEqual(result.ingested, [id], JSON.stringify(result.failed));
    return { id, workId: store.getRelayDelivery(id).workId };
  };
  const titles = ["只改正文", "只换封面", "封面改名但内容一样"];
  const initial = await submit(titles.map((title) => makeCut(title, originalCover)), [originalCover]);
  const rows = () => store.showWork(initial.workId).cuts.map((cut) => cut.publishes[0]);
  const ids = rows().map((p) => p.id);
  const originalUrls = ids.map((id) => `https://example.invalid/${id}`);
  const publishedAt = Date.now();
  for (const [i, id] of ids.entries()) {
    core.transitionPublish(id, "queued");
    core.transitionPublish(id, "auto_running");
    core.transitionPublish(id, i === 1 ? "published_limited" : "published", { patch: { external_url: originalUrls[i], published_at: publishedAt } });
  }
  const before = rows();
  const latestCuts = [makeCut(titles[0], renamedCover, "更新后的正文"), makeCut(titles[1], newCover), makeCut(titles[2], renamedCover)];
  const second = await submit(latestCuts, [renamedCover, newCover]);
  const [body, cover, unchanged] = rows();
  assert.deepEqual(body.pendingEdit, { body: "更新后的正文", at: body.pendingEdit.at, deliveryId: second.id });
  assert.ok(body.pendingEdit.at >= publishedAt);
  assert.deepEqual(cover.pendingEdit, { cover: cover.pendingEdit.cover, at: cover.pendingEdit.at, deliveryId: second.id });
  assert.equal(readFileSync(cover.pendingEdit.cover, "utf8"), "edit-600 changed cover");
  assert.equal(readFileSync(cover.publishedCover, "utf8"), "edit-600 cover");
  assert.equal(unchanged.pendingEdit, undefined);
  const publishedFacts = (p) => [p.state, p.title, p.body, p.tags, p.url, p.publishedAt];
  assert.deepEqual(rows().map(publishedFacts), before.map(publishedFacts));

  const problems = () => publisher["today"]({ group }).problems.filter((p) => ids.includes(p.publishId));
  assert.deepEqual(problems().map(({ publishId }) => publishId).sort(), ids.slice(0, 2).sort());
  assert.deepEqual(problems().find((p) => p.publishId === body.id).actions.map(({ label }) => label), ["打开这条", "我已在平台上改好", "不改了"]);
  as(MAKER);
  const expected = [body, cover].map((p, i) => ({ publishId: p.id, cut: titles[i], platform: "xiaohongshu", account: p.accountName, url: p.url, fields: [i ? "cover" : "body"], how: "manual" }));
  const receipt = await maker["delivery.show"]({ id: second.id });
  assert.deepEqual(receipt.summary.publishedChanged.map(({ cutId, ...item }) => item), expected);
  assert.match(receipt.message, /\n小红书「只改正文」已经发出，这次改的正文不会自动改到平台上，请在小红书里编辑。/);
  const makerDaemon = await startDaemon({ handlers: maker, port: 0, runQueue: false, offline: true });
  try {
    assert.deepEqual(JSON.parse(await cli("delivery", "show", second.id)).summary.publishedChanged, receipt.summary.publishedChanged);
    assert.match(await cli("delivery", "show", second.id, "--human"), /只改正文 · 小红书 .* · 正文 · 手动编辑 · https:\/\/example\.invalid\//);
  } finally {
    await makerDaemon.close();
  }

  as(PUBLISHER);
  const daemon = await startDaemon({ handlers: publisher, port: 0, runQueue: false, offline: true });
  const post = async (id, action) => {
    const response = await fetch(`http://127.0.0.1:${daemon.port}/api/publishes/${id}/${action}`, { method: "POST" });
    assert.equal(response.status, 200);
    return response.json();
  };
  try {
    const result = JSON.parse(await cli("publish", "mark-edited", body.id));
    assert.deepEqual(result.fields, ["body"]);
    assert.deepEqual((await post(cover.id, "mark-edited")).fields, ["cover"]);
    assert.equal(resolvePublishCopy(body.id).body, "更新后的正文");
    assert.equal(JSON.parse(resolvePublishCopy(cover.id).metaJson).cover, cover.pendingEdit.cover);
    assert.deepEqual(rows().map((p) => [p.state, p.url, p.publishedAt]), before.map((p) => [p.state, p.url, p.publishedAt]));
    assert.deepEqual(problems(), []);
    assert.equal((await post(cover.id, "mark-edited")).already, true);

    await submit([makeCut(titles[0], null)], []);
    assert.deepEqual(problems().map((p) => [p.publishId, p.pendingEdit.cover]), [[body.id, null]]);
    assert.match(await cli("publish", "discard-edit", body.id, "--human"), /不改了/);
    assert.deepEqual(problems(), []);
    assert.equal(resolvePublishCopy(body.id).body, "更新后的正文");
    const events = store.listEvents().filter(({ publish_id }) => [body.id, cover.id].includes(publish_id));
    assert.equal(events.filter(({ type }) => type === "publish.edited").length, 2);
    assert.equal(events.filter(({ type }) => type === "publish.edit_discarded").length, 1);

    await submit([makeCut(titles[0], originalCover, "旧链接 assurelane.ai")], [originalCover]);
    assert.deepEqual((await post(body.id, "mark-edited")).fields, ["body"]);
    await submit([makeCut(titles[0], newCover, "旧链接 assurelane.ai")], [newCover]);
    assert.deepEqual(problems().map(({ publishId, error }) => [publishId, error.code]), [[body.id, "published_copy_changed"]]);
    assert.deepEqual((await post(body.id, "mark-edited")).fields, ["cover"]);
    assert.deepEqual(problems(), []);
    assert.equal(core.open().prepare("SELECT COUNT(*) AS n FROM run WHERE target_id IN (?, ?, ?)").get(...ids).n, 0);
  } finally {
    await daemon.close();
  }
});

test("ACC-edit-base-01 本机改过的字段以发布时制作机文案为基准", async (t) => {
  const group = "主号组";
  const submit = async (revision, tags, body = "制作机正文") => {
    const name = `edit-base-${revision}.mp4`;
    const data = `edit base video ${revision}`;
    const asset = { name, sha256: sha(data), size: Buffer.byteLength(data) };
    const manifest = {
      schema: "hifabu.delivery/1", work: { key: "edit/base-01", title: "复交基准" },
      cuts: [{ video: asset, platforms: ["xiaohongshu"], copy: { default: { tags, body } } }],
      target: { group }, from: { client: "offline-fixture" },
    };
    const { id } = await pushDelivery({ url, token: PUSH, group, manifest, files: [{ ...asset, path: video(name, data) }] });
    as(PUBLISHER);
    const result = await publisher["relay.pull"]();
    assert.deepEqual(result.ingested, [id], JSON.stringify(result.failed));
    return { id, ...store.getRelayDelivery(id) };
  };

  const original = ["制作机甲", "制作机乙"];
  const first = await submit(0, original);
  const daemon = await startDaemon({ handlers: publisher, port: 0, runQueue: false, offline: true });
  t.after(() => daemon.close());
  const cut = () => store.showWork(first.workId).cuts[0];
  const publish = () => cut().publishes[0];
  const { id: publishId } = publish();
  store.editCut({ cutId: cut().id, rev: cut().rev, generic: { tags: ["本机修改"] } });
  core.transitionPublish(publishId, "notify_pending");
  const publishedAt = Date.now();
  core.transitionPublish(publishId, "published", { patch: { published_at: publishedAt, external_url: "https://example.invalid/edit-base" } });
  const facts = () => [publish().state, publish().url, publish().publishedAt];
  const publishedFacts = facts();
  for (const [i, tags] of [original, [...original].reverse(), original].entries()) {
    const receipt = await submit(i + 1, tags);
    assert.equal(receipt.summary.publishedChanged, undefined);
    assert.equal(publish().pendingEdit, undefined);
    assert.deepEqual(publish().tags, ["本机修改"]);
  }

  const fourth = await submit(4, ["新话题"]);
  assert.deepEqual(fourth.summary.publishedChanged[0].fields, ["tags"]);
  assert.deepEqual(publish().pendingEdit.tags, ["新话题"]);
  await submit(5, original);
  assert.equal(publish().pendingEdit, undefined);

  // 人已经在平台改成旧卡片展示的话题，只是点确认前制作机交回了原话题。
  const reverted = await submit("5-repeat", original);
  assert.equal(reverted.summary.publishedChanged, undefined);
  assert.equal(publish().pendingEdit, undefined);
  assert.equal(JSON.parse(await cli("publish", "mark-edited", publishId)).already, true);
  const confirmOld = () => cli("publish", "mark-edited", publishId, "--delivery-id", fourth.id).then(JSON.parse);
  const confirmed = await confirmOld();
  assert.deepEqual(confirmed.fields, ["tags"]);
  assert.match(confirmed.message, /制作机又交了新内容/);
  assert.deepEqual(publish().tags, ["新话题"]);
  assert.deepEqual(JSON.parse(store.getPublish(publishId).overrides_json).relayEditBaseV1.tags, ["新话题"]);
  assert.deepEqual(publish().pendingEdit.tags, original);
  assert.equal(publish().pendingEdit.deliveryId, reverted.id);
  assert.deepEqual(facts(), publishedFacts);
  const actionEvents = () => store.listEvents().filter((event) => event.publish_id === publishId
    && ["publish.edited", "publish.edit_discarded"].includes(event.type));
  assert.match((await confirmOld()).message, /制作机又交了新内容/);
  assert.equal(actionEvents().length, 1);

  const shown = await submit(6, ["待确认"]);
  const latest = await submit(7, ["后来交片"], "后来改正文");
  const problem = publisher.today({ group }).problems.find((entry) => entry.publishId === publishId);
  assert.deepEqual(problem.publishedEditBefore, { body: "制作机正文", tags: ["新话题"] });
  assert.deepEqual(problem.actions[1].args, { publishId, deliveryId: latest.id });
  assert.match(await cli("publish", "mark-edited", publishId, "--human"), /请刷新页面或升级/);
  assert.match(await cli("publish", "discard-edit", publishId, "--human"), /请刷新页面或升级/);
  assert.match(store.discardPublishEdit({ publishId, deliveryId: shown.id }).message, /制作机又交了新内容/);
  const marked = JSON.parse(await cli("publish", "mark-edited", publishId, "--delivery-id", shown.id));
  assert.deepEqual(marked.fields, ["tags"]);
  assert.match(marked.message, /制作机又交了新内容/);
  assert.deepEqual(publish().tags, ["待确认"]);
  assert.equal(publish().title, "复交基准");
  assert.equal(publish().body, "制作机正文");
  assert.deepEqual(publish().pendingEdit.tags, ["后来交片"]);
  assert.equal(publish().pendingEdit.body, "后来改正文");
  assert.equal(publish().pendingEdit.deliveryId, latest.id);
  assert.deepEqual(facts(), publishedFacts);
  const repeated = await fetch(`http://127.0.0.1:${daemon.port}/api/publishes/${publishId}/mark-edited`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deliveryId: shown.id }),
  });
  assert.equal(repeated.status, 200);
  assert.match((await repeated.json()).message, /制作机又交了新内容/);
  assert.equal(actionEvents().length, 2);

  await submit(8, ["待确认"], "制作机正文");
  assert.equal(publish().pendingEdit, undefined);
  const discard = await submit(9, ["又改话题"]);
  await submit(10, ["又改话题"], "再改正文");
  const discarded = JSON.parse(await cli("publish", "discard-edit", publishId, "--delivery-id", discard.id));
  assert.match(discarded.message, /你选了不改了。制作机又交了新内容/);
  assert.equal(publish().pendingEdit.tags, undefined);
  assert.equal(publish().pendingEdit.body, "再改正文");
  assert.deepEqual(publish().tags, ["待确认"]);
  store.discardPublishEdit({ publishId, deliveryId: discard.id });
  assert.equal(actionEvents().length, 3);
  const cliCalls = core.open().prepare(`
    SELECT name, args_json FROM command_audit WHERE origin = 'cli' AND json_extract(args_json, '$.publishId') = ?
  `).all(publishId).map(({ name, args_json }) => ({ name, args: JSON.parse(args_json) }));
  for (const [name, deliveryId] of [["publish.markEdited", shown.id], ["publish.discardEdit", discard.id]]) {
    const args = cliCalls.filter((call) => call.name === name).map((call) => call.args);
    assert.ok(args.some((a) => !Object.hasOwn(a, "deliveryId")), name);
    assert.ok(args.some((a) => a.deliveryId === deliveryId), name);
  }
});

test("ACC-edit-base-02 只用能对应发布素材的历史交片记录清理旧提示", (t) => {
  const previousHome = process.env.HIFABU_HOME;
  as(join(ROOT, "edit-base-upgrade"));
  t.after(() => as(previousHome));
  core.migrate();
  const scope = "A".repeat(26);
  const group = store.addGroup({ name: "升级测试" });
  const { id: accountId } = store.addAccount({ platform: "xiaohongshu", handle: "升级测试", groupId: group.id });
  const fixture = (n, pending, keepManifest) => {
    const deliveryId = "dl_" + String(n).repeat(16);
    const name = `legacy-${n}.mp4`;
    const hash = sha(name);
    const title = `旧稿 ${n}`;
    const scopeDir = join(core.paths().state, "inbox-relay", scope, "deliveries");
    const asset = join(core.paths().state, "inbox-files", scope, deliveryId, hash, name);
    const ingest = (source, tags, id) => store.upsertWork({
      title, cuts: [{ title, copy: { tags }, versions: [{ language: "zh", asset: source }] }],
    }, { relay: true, deliveryKey: title, relayScope: scope, relayDelivery: { id }, relayTargetIds: () => new Set([accountId]) });
    const work = ingest(asset, ["制作机 A"], deliveryId);
    store.setRelayDelivery(`${scope}.${deliveryId}`, { state: "ingested", workId: work.id, at: 10 });
    if (keepManifest) {
      mkdirSync(scopeDir, { recursive: true });
      writeFileSync(join(scopeDir, `${deliveryId}.json`), JSON.stringify({ id: deliveryId, manifest: {
        schema: "hifabu.delivery/1", work: { key: title, title }, cuts: [{ title, language: "zh",
          video: { name, sha256: hash, size: name.length }, copy: { default: { tags: ["制作机 A"] } } }],
      } }));
    }
    const { id } = store.createPublish({ workId: work.id, accountId });
    store.editPublish({ publishId: id, tags: ["本机 B"] });
    core.transitionPublish(id, "notify_pending");
    core.transitionPublish(id, "published", { patch: { published_at: 20, external_url: `https://example.invalid/${n}` } });
    // Recreate what the old release wrote after a re-delivery, including an unrelated field change.
    const conn = core.open();
    const reingest = (tags) => ingest(video(name, name), tags, `replay-${n}`);
    reingest(pending.tags);
    const overrides = JSON.parse(store.getPublish(id).overrides_json);
    delete overrides.relayEditBaseV1;
    overrides.pendingEdit = { ...pending, at: 30, deliveryId: `old-replay-${n}` };
    conn.prepare("UPDATE publish SET overrides_json = ? WHERE id = ?").run(JSON.stringify(overrides), id);
    return { id, reingest, read: () => store.showWork(work.id).cuts[0].publishes[0] };
  };

  const unchanged = fixture(1, { tags: ["制作机 A"] }, true);
  const changed = fixture(2, { tags: ["制作机 C"] }, true);
  const partial = fixture(3, { tags: ["制作机 A"], body: "正文变了" }, true);
  const unknown = fixture(4, { tags: ["制作机 A"] }, false);
  const records = [unchanged, changed, partial, unknown];
  const facts = () => records.map(({ read }) => {
    const { state, tags, url, publishedAt } = read();
    return { state, tags, url, publishedAt };
  });
  const publishedFacts = facts();
  core.migrate();
  assert.equal(unchanged.read().pendingEdit, undefined);
  assert.deepEqual(changed.read().pendingEdit.tags, ["制作机 C"]);
  assert.equal(partial.read().pendingEdit.tags, undefined);
  assert.equal(partial.read().pendingEdit.body, "正文变了");
  assert.deepEqual(unknown.read().pendingEdit.tags, ["制作机 A"]);
  assert.deepEqual(facts(), publishedFacts);
  const cleared = () => store.listEvents().filter(({ type, payload_json }) =>
    type === "publish.edit_discarded" && JSON.parse(payload_json).via === "edit_base_migration");
  assert.deepEqual(new Set(cleared().map(({ publish_id }) => publish_id)), new Set([unchanged.id, partial.id]));
  const persisted = records.map(({ id }) => store.getPublish(id).overrides_json);
  core.migrate();
  assert.deepEqual(records.map(({ id }) => store.getPublish(id).overrides_json), persisted);
  assert.equal(cleared().length, 2);

  unknown.reingest(["制作机 A"]);
  unknown.reingest(["本机 B"]);
  assert.deepEqual(unknown.read().pendingEdit.tags, ["制作机 A"], "没有证据的提示必须保留到用户处理");
  assert.match(store.discardPublishEdit({ publishId: unknown.id }).message, /请刷新页面或升级/);
  assert.match(store.discardPublishEdit({ publishId: unknown.id, deliveryId: unknown.read().pendingEdit.deliveryId }).message, /不改了/);
  assert.equal(unknown.read().pendingEdit, undefined);
});

test("ACC-nolink-01 已发出的小红书稿带链接时无需在今天处理", (t) => {
  as(join(ROOT, "old-links"));
  t.after(() => { core.close(); as(PUBLISHER); });
  core.migrate();
  const group = store.addGroup({ name: "已发外链" });
  const body = "去 https://ec.europa.eu/example 看全文";
  const work = store.createWork({ title: "旧稿", assetPath: video("edit-links.mp4", "old video"), meta: { body } });
  const account = store.addAccount({ platform: "xiaohongshu", handle: "旧稿账号", groupId: group.id });
  const { id: publishId } = store.createPublish({ workId: work.id, accountId: account.id });
  core.transitionPublish(publishId, "notify_pending");
  core.transitionPublish(publishId, "published", { patch: { external_url: "https://example.invalid/old", published_at: Date.now() } });
  assert.equal(resolvePublishCopy(publishId).body, body);
  assert.deepEqual(publisher["today"]({ group: group.name }).problems, []);
  assert.equal(publisher["publish.markEdited"]({ publishId }).already, true);
});

test("ACC-plugin-fb-14/16 重交复用收件目录和当前素材，哈希不符才下载", async () => {
  as(MAKER);
  updateConfig({ relay: { url, push_token: PUSH } });
  as(PUBLISHER);
  updateConfig({ relay: { url, pull_token: PULL } });
  await publisher["relay.pull"]();

  // One playable 16×16 MPEG-4 frame. Comparing bytes also checks the ingested asset path.
  const clip = Buffer.from(`
AAAAHGZ0eXBpc29tAAACAGlzb21pc28ybXA0MQAAAAhmcmVlAAAAGm1kYXQAAAGzABAHAAABthBgUYI9t+8AAAM/bW9vdgAA
AGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAACgAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAA
AABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAmp0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAA
ACgAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAABAAAAAQAAAAAAAkZWR0cwAA
ABxlbHN0AAAAAAAAAAEAAAAoAAAAAAABAAAAAAHibWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAyAAAAAgBVxAAAAAAALWhk
bHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABjW1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRk
aW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAU1zdGJsAAAA6XN0c2QAAAAAAAAAAQAAANltcDR2AAAAAAAAAAEA
AAAAAAAAAAAAAAAAAAAAABAAEABIAAAASAAAAAAAAAABEkxhdmM2My4xLjEwMiBtcGVnNAAAAAAAAAAAAAAAAAAAGP//AAAA
X2VzZHMAAAAAA4CAgE4AAQAEgICAQCARAAAAAAMNQAAADhAFgICALgAAAbABAAABtYkTAAABAAAAASAAxI2IAM0AhAIUYwAA
AbJMYXZjNjMuMS4xMDIGgICAAQIAAAAQcGFzcAAAAAEAAAABAAAAFGJ0cnQAAAAAAAMNQAAADhAAAAAYc3R0cwAAAAAAAAAB
AAAAAQAAAgAAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAEAAAABAAAAFHN0c3oAAAAAAAAAEgAAAAEAAAAUc3RjbwAAAAAAAAAB
AAAALAAAAGF1ZHRhAAAAWW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALGlsc3QAAAAkqXRv
bwAAABxkYXRhAAAAAQAAAABMYXZmNjMuMS4xMDI=`, "base64");
  const cover = Buffer.from("重交封面");
  const file = (name, bytes) => ({ name, sha256: sha(bytes), size: bytes.length });
  const clipFile = file("reused.mp4", clip);
  const coverFile = file("reused.png", cover);
  const files = [{ ...clipFile, path: video(clipFile.name, clip) }, { ...coverFile, path: video(coverFile.name, cover) }];
  const manifest = {
    schema: "hifabu.delivery/1", work: { key: "relay/reused-media", title: "重交测试" },
    cuts: [{ video: clipFile, cover: coverFile, copy: { xiaohongshu: { title: "初次投递" } } }],
    target: { group: "主号组" }, from: { client: "relay-test" },
  };
  const send = (title) => {
    manifest.cuts[0].copy.xiaohongshu.title = title;
    return pushDelivery({ url, token: PUSH, group: manifest.target.group, manifest, files });
  };
  const ingest = async (id) => {
    as(PUBLISHER);
    assert.deepEqual((await publisher["relay.pull"]()).ingested, [id]);
    return store.showWork(store.getRelayDelivery(id).workId);
  };
  const downloads = [];
  const capture = (req) => {
    if (req.method === "GET" && /^\/v1\/blobs\/[0-9a-f]{64}$/.test(req.url)) downloads.push(req.url);
  };
  relay.server.prependListener("request", capture);
  try {
    const first = await ingest((await send("初次投递")).id);
    const firstAsset = first.cuts[0].versions[0].asset;
    assert.deepEqual(downloads, files.map(({ sha256 }) => `/v1/blobs/${sha256}`));
    downloads.length = 0;

    const repeat = await send("只改小红书标题");
    // Move the current version away from the inbox path to exercise the inbox fallback.
    const versionId = first.cuts[0].versions[0].id;
    core.open().prepare("UPDATE cut_version SET asset_path = ? WHERE id = ?").run(firstAsset + ".missing", versionId);
    const realFetch = globalThis.fetch;
    const { promise: reporting, resolve: atReport } = Promise.withResolvers();
    const { promise: unblocked, resolve: unblock } = Promise.withResolvers();
    const reports = [];
    globalThis.fetch = async (input, init) => {
      if (String(input) === `${url}/v1/deliveries/${repeat.id}/state`) {
        const { state } = JSON.parse(init.body);
        reports.push(state);
        if (state === "ingested") {
          atReport();
          await unblocked;
        }
      }
      return realFetch(input, init);
    };
    const ingesting = ingest(repeat.id);
    let second;
    try {
      await Promise.race([reporting, ingesting]);
      as(MAKER);
      const receipt = await maker["delivery.show"]({ id: repeat.id });
      assert.equal(receipt.state, "waiting");
      assert.equal(receipt.progress, undefined);
      assert.doesNotMatch(receipt.message, /还要约|下载进度/);
    } finally {
      unblock();
      globalThis.fetch = realFetch;
      as(PUBLISHER);
      second = await ingesting;
    }
    assert.deepEqual(reports, ["ingested"]);
    assert.deepEqual(downloads, []);
    assert.equal(second.id, first.id);
    assert.equal(second.cuts[0].publishes.find((p) => p.platform === "xiaohongshu").title, "只改小红书标题");
    const secondAsset = second.cuts[0].versions[0].asset;
    assert.deepEqual(readFileSync(secondAsset), clip);

    // Neither earlier copy of the video is usable, even though its size is unchanged.
    writeFileSync(firstAsset, Buffer.alloc(clip.length));
    writeFileSync(secondAsset, Buffer.alloc(clip.length));
    const repaired = await ingest((await send("修复损坏素材")).id);
    assert.deepEqual(downloads, [`/v1/blobs/${files[0].sha256}`]);
    const repairedAsset = repaired.cuts[0].versions[0].asset;
    assert.deepEqual(readFileSync(repairedAsset), clip);

    // With no valid inbox copy left, the current work version is still reusable.
    downloads.length = 0;
    const currentAsset = video("publisher-current.mp4", clip);
    core.open().prepare("UPDATE cut_version SET asset_path = ? WHERE id = ?").run(currentAsset, versionId);
    rmSync(repairedAsset);
    const fromWork = await ingest((await send("复用当前素材")).id);
    assert.deepEqual(downloads, []);
    assert.deepEqual(readFileSync(fromWork.cuts[0].versions[0].asset), clip);
  } finally {
    relay.server.off("request", capture);
  }
});

test("ACC-iface-03 / ACC-iface-04 中转和发布机拒绝本机路径，制作机 delivery.show 收到 schema_unsupported 和下一步", async () => {
  const violations = [
    { edit: (m) => { m.work.key = "/Users/maker/episode"; }, code: "local_path_in_manifest" },
    { edit: (m) => { m.cuts[0].video.name = "/home/maker/episode.mp4"; }, code: "local_path_in_manifest" },
    { edit: (m) => { m.newField.deep = [{ path: "C:\\Users\\maker\\episode.mp4" }]; }, code: "local_path_in_manifest" },
    { edit: (m) => { m.newField.deep = ["parent/../episode.mp4"]; }, code: "local_path_in_manifest" },
    { edit: (m) => { m.newField.deep = ["~/episode.mp4"]; }, code: "local_path_in_manifest" },
    { edit: (m) => { m.schema = "hifabu.delivery/2"; }, code: "schema_unsupported" },
  ];
  const manifest = deliveryV1(1);
  const blobs = [manifest.cuts[0].video, manifest.cuts[0].cover];
  const before = works(PUBLISHER).length;
  for (const [i, { edit, code }] of violations.entries()) {
    const broken = structuredClone(manifest);
    edit(broken);
    const id = "dl_4590a0b0c0d0e0f" + i;
    const posted = await fetch(url + "/v1/deliveries", {
      method: "POST", headers: { authorization: "Bearer " + PUSH, "content-type": "application/json" },
      body: JSON.stringify({ id, group: "主号组", manifest: broken, blobs }),
    });
    assert.equal(posted.status, 422);
    const rejection = await posted.json();
    assert.equal(rejection.error, code);
    assert.match(rejection.message, code === "schema_unsupported" ? /不支持.*版本/ : /本机路径/);
    const file = join(CLOUD, "deliveries", id + ".json");
    assert.ok(!existsSync(file), "拒收的清单没有落盘");
    // 模拟升级前已进入待取队列的旧中转数据。发布机必须独立检查并回报。
    const row = { id, group: "主号组", manifest: broken, blobs, state: "pending", created_at: Date.now(), updated_at: Date.now() };
    writeFileSync(file, JSON.stringify(row));
    as(PUBLISHER);
    let pulled;
    if (code === "schema_unsupported") {
      const legacyRelay = createServer(async (req, res) => {
        res.setHeader("content-type", "application/json");
        const body = Buffer.concat(await Array.fromAsync(req));
        if (req.url === "/v1/deliveries/pull") return res.end(JSON.stringify({ deliveries: [row] }));
        const reply = await fetch(url + req.url, { method: "POST", headers: req.headers, body });
        res.statusCode = reply.status;
        res.end(await reply.text());
      });
      await new Promise((resolve) => legacyRelay.listen(0, "127.0.0.1", resolve));
      const original = readConfig().relay;
      try {
        updateConfig({ relay: { ...original, url: `http://127.0.0.1:${legacyRelay.address().port}` } });
        pulled = await publisher["relay.pull"]();
      } finally {
        updateConfig({ relay: original });
        await new Promise((resolve) => legacyRelay.close(resolve));
      }
    } else {
      pulled = await publisher["relay.pull"]();
    }
    assert.deepEqual(pulled.failed.map((failure) => failure.id), [id]);
    assert.equal(store.getRelayDelivery(id).errorCode, code);
    assert.equal(store.listWorks().length, before);
    const event = core.open().prepare("SELECT payload_json FROM event WHERE dedupe_key = ?").get("delivery:" + id + ":failed");
    assert.equal(JSON.parse(event.payload_json).errorCode, code);
    as(MAKER);
    const receipt = await maker["delivery.show"]({ id });
    assert.equal(receipt.state, "failed");
    assert.equal(receipt.title, manifest.work.title);
    assert.equal(receipt.errorCode, code);
    assert.match(receipt.reason, code === "schema_unsupported" ? /不支持.*版本/ : /本机路径/);
    assert.match(receipt.nextStep, code === "schema_unsupported" ? /更新发布机.*重新交付/ : /重新交一次/);
  }
});

test("ACC-iface-06 发布机账号组快照字段白名单，账号 ID、Cookie 字段和凭据路径留在本机", async () => {
  as(PUBLISHER);
  const group = store.findGroup("主号组");
  const [account] = store.listAccounts({ groupId: group.id });
  const conn = core.open();
  conn.prepare("UPDATE account SET display_name = ?, credential_ref = ? WHERE id = ?")
    .run("测试显示名", "/Users/test/credentials.json", account.id);
  conn.exec("ALTER TABLE account ADD COLUMN cookie TEXT");
  conn.prepare("UPDATE account SET cookie = ? WHERE id = ?").run("fake_cookie_from_local_db", account.id);
  updateConfig({ device: { name: "测试发布机" }, relay: { default_group: "主号组" } });
  const clock = Date.now();
  await publisher["relay.pull"]();
  const first = await getGroupSnapshot({ url, token: PUSH });
  assert.ok(first.reportedAt >= clock);
  assert.match(first.device.id, /^device_[a-z0-9]+$/);
  assert.deepEqual(first, {
    device: { id: first.device.id, name: "测试发布机" },
    reportedAt: first.reportedAt,
    features: ["cut-targets", "cut-covers", "copy-overlimit", "publish-times"],
    groups: [
      { name: "主号组", default: true, accounts: [{ platform: "bilibili", name: "测试显示名", state: "ok" }, { platform: "xiaohongshu", name: "小红书", state: "ok" }] },
      { name: "空组", accounts: [] },
    ],
  });
  for (const secret of [account.id, "fake_cookie_from_local_db", "/Users/test/credentials.json", account.handle]) {
    assert.ok(!JSON.stringify(first).includes(secret));
  }
  conn.prepare("UPDATE account SET display_name = ?, state = 'expired' WHERE id = ?").run("新的显示名", account.id);
  await publisher["relay.pull"]();
  const latest = await getGroupSnapshot({ url, token: PUSH });
  assert.deepEqual(latest.device, first.device);
  assert.ok(latest.reportedAt >= first.reportedAt);
  assert.equal(latest.groups[0].accounts[0].name, "新的显示名");
  assert.equal(latest.groups[0].accounts[0].state, "needs_login");
  assert.ok(!Object.hasOwn(await ping({ url, token: PUSH, details: true }), "groupSnapshot"));
  conn.prepare("UPDATE account SET state = 'ok' WHERE id = ?").run(account.id);
  await publisher["relay.pull"]();
});

test("ACC-plugin-fb-09/10 四支成片按指定平台入库，复交只增删未确认稿", async () => {
  as(PUBLISHER);
  const group = store.addGroup({ name: "四版组" });
  for (const platform of ["bilibili", "xiaohongshu", "youtube", "douyin"]) {
    const { id } = store.addAccount({ platform, handle: "@fixture", groupId: group.id });
    if (platform === "xiaohongshu") core.open().prepare("UPDATE account SET state = 'expired', last_ok_at = NULL WHERE id = ?").run(id);
  }
  store.setGroupPlan(group.id, [{ kind: "*", language: "en", platforms: ["xiaohongshu"], delayDays: 2 }]);
  const receiver = createCoreHandlers({ adapters: [...adapters, ...["youtube", "douyin"].map((platform) => ({
    platform, adapter: { ready: () => null },
  }))], log: (message) => logs.push(message) });
  await receiver["relay.pull"]();
  const newCut = (title, language, platforms) => {
    const name = title + ".mp4";
    const bytes = Buffer.from(title);
    video(name, bytes);
    return { title, ...(language ? { language } : {}), platforms, video: { name, sha256: sha(bytes), size: bytes.length } };
  };
  const manifest = {
    schema: "hifabu.delivery/1", work: { key: "test/四版", title: "四版测试", language: "zh" },
    cuts: [
      newCut("中文竖屏", undefined, ["bilibili", "xiaohongshu", "youtube"]),
      newCut("英文横屏", "en", ["youtube"]),
      newCut("英文竖屏", "en", ["douyin"]),
      newCut("中文横屏", "zh", ["bilibili"]),
    ],
    target: { group: group.name }, from: { client: "offline-fixture" },
  };
  async function submit(manifest) {
    as(MAKER);
    const result = await maker["work.push"]({ manifest: manifestFile("targets.json", manifest) });
    const downgraded = await listDeliveries({ url, token: PULL, accepts: ["hifabu.delivery/1"] });
    assert.equal(downgraded.some(({ id }) => id === result.id), false);
    as(PUBLISHER);
    const pulled = await receiver["relay.pull"]();
    assert.deepEqual(pulled.ingested, [result.id], JSON.stringify(pulled.failed));
    return { id: result.id, workId: store.getRelayDelivery(result.id).workId };
  }
  const first = await submit(manifest);
  const work = store.showWork(first.workId);
  for (const [index, cut] of work.cuts.entries()) {
    const expected = manifest.cuts[index];
    assert.equal(cut.title, expected.title);
    assert.equal(cut.versions[0].language, expected.language ?? manifest.work.language);
    assert.deepEqual(cut.publishes.map(({ platform }) => platform).sort(), [...expected.platforms].sort());
    assert.ok(cut.publishes.every(({ state }) => state === "pending_confirm"));
  }
  as(MAKER);
  const report = await maker["delivery.show"]({ id: first.id });
  assert.deepEqual(report.summary.cuts.map(({ title, language, platforms }) => ({ title, language, platforms })),
    manifest.cuts.map(({ title, language, platforms }) => ({ title, language: language ?? "zh", platforms })));
  assert.deepEqual(report.summary.problems.map(({ platform, code, cuts }) => ({ platform, code, cuts })),
    [{ platform: "xiaohongshu", code: "account_logged_out", cuts: 1 }]);
  as(PUBLISHER);
  const cut = work.cuts[0];
  const [scheduled, published, skipped] = ["bilibili", "youtube", "xiaohongshu"].map((key) => cut.publishes.find(({ platform }) => platform === key));
  store.approvePublishes(shownArgs({ publishId: scheduled.id }));
  core.transitionPublish(published.id, "notify_pending");
  core.transitionPublish(published.id, "published");
  core.transitionPublish(skipped.id, "skipped");
  const capture = (id) => {
    const { title, body, tags, workTitle, cutTitle, language, metaJson } = resolvePublishCopy(id);
    const { state, scheduled_at } = store.getPublish(id);
    return { title, body, tags, workTitle, cutTitle, language, metaJson, state, scheduled_at, ...resolvePublishAsset(id) };
  };
  const kept = [capture(scheduled.id), capture(published.id)];
  const otherCuts = store.showWork(first.workId).cuts.slice(1);
  const v2 = newCut("复交素材", "en", ["douyin"]);
  const second = await submit({
    ...manifest, work: { ...manifest.work, title: "复交四版" },
    cuts: [{ ...v2, title: cut.title, copy: { default: { title: "只更新等待确认的新稿" } } }],
  });
  assert.equal(second.workId, first.workId);
  assert.deepEqual([capture(scheduled.id), capture(published.id)], kept);
  const updated = store.showWork(second.workId).cuts;
  // 其他成片保持原稿，只有读取时计算的同账号待确认提醒可以随复交变化。
  const withoutNotes = (cuts) => cuts.map((c) => ({ ...c, publishes: c.publishes.map(({ notes, ...publish }) => publish) }));
  assert.deepEqual(withoutNotes(updated.slice(1)), withoutNotes(otherCuts));
  const pending = updated[0].publishes.find(({ platform }) => platform === "douyin");
  assert.equal(pending.state, "pending_confirm");
  assert.equal(pending.title, "只更新等待确认的新稿");
  assert.equal(pending.notes[0].cutTitle, "英文竖屏");
  assert.equal(updated[0].publishes.some(({ id }) => id === skipped.id), false);
  as(MAKER);
  const changes = await maker["delivery.show"]({ id: second.id });
  assert.equal(updated[0].publishes.find(({ id }) => id === published.id).pendingEdit, undefined);
  assert.equal(changes.summary.publishedChanged, undefined, "本次去向删掉的平台不计算待改文案");
  assert.match(changes.reason, /已发布.*YouTube.*已确认.*B站/);
  assert.deepEqual(changes.summary.created.map(({ publishId }) => publishId), [pending.id]);
  assert.deepEqual(changes.summary.kept.map(({ publishId }) => publishId).sort(), [scheduled.id, published.id].sort());
  assert.deepEqual(changes.summary.cuts[0].platforms, ["douyin"]);
  assert.deepEqual(changes.summary.cuts[0].pending, ["douyin"]);
  assert.deepEqual(changes.summary.cuts[0].kept.map(({ platform }) => platform).sort(), ["bilibili", "youtube"]);
  assert.deepEqual(changes.summary.cuts[0].removed.map(({ platform }) => platform), ["xiaohongshu"]);

  // Removing explicit targets restores the group's plan and uses the cut language.
  const fallback = { ...v2, title: cut.title };
  delete fallback.platforms;
  const third = await submit({ ...manifest, cuts: [fallback] });
  assert.deepEqual(store.showWork(first.workId).cuts[0].publishes
    .filter(({ state }) => state === "pending_confirm").map(({ platform }) => platform), ["xiaohongshu"]);
  assert.deepEqual([capture(scheduled.id), capture(published.id)], kept);
  as(MAKER);
  const fallbackReport = await maker["delivery.show"]({ id: third.id });
  assert.deepEqual(fallbackReport.summary.cuts[0].platforms, ["xiaohongshu"]);
  assert.deepEqual(fallbackReport.summary.cuts[0].pending, ["xiaohongshu"]);
});

test("ACC-plugin-fb-19 已确认及已发的成片保留清单去向，CLI 说明无须再确认", async () => {
  as(PUBLISHER);
  const group = store.addGroup({ name: "回报组" });
  for (const platform of ["xiaohongshu", "douyin"]) store.addAccount({ platform, handle: "@回报", groupId: group.id });
  const receiver = createCoreHandlers({ offline: true, adapters: [...adapters, { platform: "douyin", adapter: { ready: () => null } }] });
  await receiver["relay.pull"]();

  const title = "中文竖屏";
  const bytes = Buffer.from("delivery receipt fixture");
  const name = "receipt.mp4";
  video(name, bytes);
  const manifest = manifestFile("receipt.json", {
    schema: "hifabu.delivery/1", work: { key: "test/receipt", title },
    cuts: [{ title, platforms: ["xiaohongshu", "douyin"], video: { name, sha256: sha(bytes), size: bytes.length } }],
    target: { group: group.name }, from: { client: "offline-fixture" },
  });
  const submit = async () => {
    as(MAKER);
    const { id } = await maker["work.push"]({ manifest });
    as(PUBLISHER);
    const { ingested, failed } = await receiver["relay.pull"]();
    assert.deepEqual(ingested, [id], JSON.stringify(failed));
    return id;
  };
  as(MAKER);
  const preview = await maker["work.push"]({ manifest, dryRun: true });
  const first = await submit();
  const { workId } = store.getRelayDelivery(first);
  const drafts = store.showWork(workId).cuts[0].publishes;
  const xhs = drafts.find(({ platform }) => platform === "xiaohongshu");
  const douyin = drafts.find(({ platform }) => platform === "douyin");
  store.publishManual({ publishId: xhs.id });
  core.transitionPublish(xhs.id, "published");
  store.approvePublishes(shownArgs({ publishId: douyin.id }));

  const id = await submit();
  as(MAKER);
  const receipt = await maker["delivery.show"]({ id });
  const [cut] = receipt.summary.cuts;
  assert.deepEqual(cut.platforms, ["xiaohongshu", "douyin"]);
  assert.deepEqual(cut.platforms, preview.cuts[0].platforms);
  assert.deepEqual(cut.pending, []);
  assert.deepEqual(cut.kept.map(({ platform, state }) => [platform, state]).sort(),
    [["douyin", "queued"], ["xiaohongshu", "published"]]);
  assert.deepEqual(receipt.summary.kept.map(({ publishId }) => publishId).sort(), [xhs.id, douyin.id].sort());

  const daemon = await startDaemon({ handlers: maker, port: 0, runQueue: false, offline: true });
  try {
    const waiting = await cli("delivery", "show", first, "--human");
    assert.match(waiting, /中文竖屏 · 去向：小红书、抖音/);
    assert.match(waiting, /等你确认：抖音、小红书/);
    assert.doesNotMatch(waiting, /都已经确认或发出了/);
    const output = await cli("delivery", "show", id, "--human");
    assert.match(output, /· 已送到：/);
    assert.match(output, /中文竖屏 · 去向：小红书、抖音/);
    assert.match(output, /这支要发的平台都已经确认或发出了/);
  } finally {
    await daemon.close();
  }
});

test("ACC-deliver-02 CLI 与 HTTP 走相同预览，只读校验、估到达时间、提示空间和文案超限", async () => {
  as(MAKER);
  video("preview.mp4", Buffer.alloc(1_300_000, 7));
  video("preview.png", Buffer.from("preview-cover"));
  const doc = { ...goodDoc("preview.mp4"), title: "预览作品" };
  doc.cuts[0].cover = "preview.png";
  doc.cuts[0].copy = { title: "长".repeat(24), bilibili: { title: "短标题" } };
  const manifest = manifestFile("preview.json", doc);
  const explicit = structuredClone(doc);
  explicit.cuts[0].copy.xiaohongshu = { title: "长".repeat(25) };
  const explicitManifest = manifestFile("preview-explicit.json", explicit);
  const wireCalls = [];
  const capture = (req) => wireCalls.push([req.method, req.url]);
  relay.server.prependListener("request", capture);
  const daemon = await startDaemon({ handlers: maker, port: 0, runQueue: false, offline: true });
  try {
    const connect = JSON.parse(await cli("relay", "connect", url, "--token", PUSH, "--push", "--group", "主号组"));
    assert.equal(connect.defaultGroup, "主号组");
    assert.equal(readConfig().relay.default_group, "主号组");
    if (process.platform !== "win32") assert.equal(statSync(core.paths().configFile).mode & 0o777, 0o600);
    wireCalls.length = 0;
    freeBytes = 1.5 * 1024 ** 3;
    const before = { blobs: cloudBlobs(), deliveries: cloudDeliveries(), config: readConfig() };
    const preview = JSON.parse(await cli("work", "push", manifest, "--dry-run"));
    const response = await fetch(`http://127.0.0.1:${daemon.port}/api/works/push`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ manifest, dryRun: true }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), preview);
    assert.equal(preview.group, "主号组");
    assert.deepEqual(preview.files, [{ name: "preview.mp4", size: 1_300_000, upload: true }, { name: "preview.png", size: 13, upload: true }]);
    assert.equal(preview.totalBytes, preview.bytes);
    assert.equal(preview.etaSeconds, preview.transfer.uploadSeconds + preview.transfer.downloadSeconds);
    assert.equal(preview.transfer.downloadSeconds, Math.ceil(preview.bytes / preview.transfer.downloadBytesPerSecond));
    assert.equal(preview.freeBytes, freeBytes);
    assert.equal(preview.warnings[0].message, "Hifabu 传片空间不足，剩余 1.5GB，交付后需保留 2.0GB。已送到发布机的旧投递满 7 天会自动清理。");
    assert.deepEqual(preview.rejected, []);
    const defaultOverlimit = preview.problems.find((r) => r.code === "copy_too_long" && r.platform === "xiaohongshu");
    assert.match(defaultOverlimit.reason, /标题 24 字，小红书最多 20 字/);
    const named = await maker["work.push"]({ manifest: explicitManifest, group: "临时组", dryRun: true });
    assert.equal(named.group, "临时组");
    assert.deepEqual(named.rejected, []);
    const explicitOverlimit = named.problems.find((r) => r.code === "copy_too_long" && r.platform === "xiaohongshu");
    assert.match(explicitOverlimit.reason, /标题 25 字，小红书最多 20 字/);
    assert.deepEqual({ blobs: cloudBlobs(), deliveries: cloudDeliveries(), config: readConfig() }, before);
    assert.ok(wireCalls.every(([method]) => method === "GET"));
    assert.deepEqual(wireCalls.map(([, path]) => path).sort(), [
      "/v1/ping?details=1", "/v1/group-snapshot", `/v1/blobs/${sha(Buffer.alloc(1_300_000, 7))}/status`, `/v1/blobs/${sha("preview-cover")}/status`,
    ].flatMap((path) => Array(3).fill(path)).sort());
    assert.equal(store.listWorks().length, 0);
    const listing = JSON.parse(await cli("delivery", "list"));
    const status = JSON.parse(await cli("delivery", "show", deliveryId));
    const apiStatus = await fetch(`http://127.0.0.1:${daemon.port}/api/deliveries/${deliveryId}`).then((res) => res.json());
    assert.deepEqual(status, apiStatus);
    assert.deepEqual(listing.deliveries.find((row) => row.id === deliveryId), Object.fromEntries(Object.entries(status).filter(([key]) => key !== "ok")));
  } finally {
    freeBytes = 50 * 1024 ** 3;
    relay.server.off("request", capture);
    await daemon.close();
  }
});

test("ACC-deliver-04 制作机上传中可查看进度，默认组用于正式交付，发布机回报部分拒绝", async () => {
  as(MAKER);
  const asset = "partial-drafts.mp4";
  const contents = Buffer.alloc(300_000, 8);
  video(asset, contents);
  const doc = { ...goodDoc(asset), title: "部分平台拒绝" };
  doc.cuts[0].copy = { title: "长".repeat(24), bilibili: { title: "B站短标题" } };
  const manifest = manifestFile("partial-drafts.json", doc);
  const realFetch = globalThis.fetch;
  const { promise: blocked, resolve: started } = Promise.withResolvers();
  const { promise: proceed, resolve: resume } = Promise.withResolvers();
  let statusRequests = 0;
  globalThis.fetch = async (input, init) => {
    if (String(input) === `${url}/v1/blobs/${sha(contents)}/status` && ++statusRequests === 2) {
      started();
      await proceed;
    }
    return realFetch(input, init);
  };
  const pushing = maker["work.push"]({ manifest });
  let sent;
  try {
    await Promise.race([blocked, pushing]);
    const active = (await maker["delivery.list"]()).deliveries.find((row) => row.state === "uploading");
    assert.equal(active.group, "主号组");
    assert.deepEqual(active.progress, { bytes: 0, totalBytes: contents.length, percent: 0, etaSeconds: 1, bytesPerSecond: 1.1e6 });
    assert.equal((await maker["delivery.show"]({ id: active.id })).label, "正在传");
  } finally {
    resume();
    globalThis.fetch = realFetch;
    sent = await pushing;
  }
  const waiting = await maker["delivery.show"]({ id: sent.id });
  assert.equal(waiting.state, "waiting");
  assert.match(waiting.message, /^已交到 Hifabu，等发布机来取。/);
  as(PUBLISHER);
  await publisher["relay.pull"]();
  as(MAKER);
  const received = await maker["delivery.show"]({ id: sent.id });
  assert.equal(received.state, "awaiting_confirmation");
  // ACC-confirm-fb-01/13：文案超限不再拒绝，小红书稿照常生成，带 blockers，回报里按「账号 + 原因」合并成一项。
  assert.deepEqual(received.summary.drafts.map((d) => d.platform).sort(), ["bilibili", "xiaohongshu"]);
  assert.deepEqual(received.summary.rejected, []);
  assert.equal(received.summary.problems.length, 1);
  assert.equal(received.summary.problems[0].platform, "xiaohongshu");
  assert.equal(received.summary.problems[0].reason, "标题 24 字，小红书最多 20 字");
  assert.equal(received.summary.problems[0].cuts, 1);
  assert.match(received.message, /1 条等你确认；小红书的文案要先改短，共 1 条/);
});

test("ACC-deliver-04 / ACC-words-02 上传没到 Hifabu 也有失败原因和下一步，重启后可查", async () => {
  as(MAKER);
  const asset = "upload-failure.mp4";
  video(asset, "low-disk-upload");
  const manifest = manifestFile("upload-failure.json", { ...goodDoc(asset), title: "上传失败" });
  freeBytes = 1024 ** 3;
  try {
    await assert.rejects(maker["work.push"]({ manifest }), { code: "disk_low" });
    const restarted = mk();
    const failure = (await restarted["delivery.list"]()).deliveries.find((row) => row.title === "上传失败");
    assert.equal(failure.errorCode, "disk_low");
    assert.match(failure.reason, /^Hifabu 传片空间不足.*已送到发布机的文件满 7 天会自动清理。$/);
    assert.equal(failure.nextStep, "等 Hifabu 有足够的传片空间后再试。");
    assert.equal((await restarted["delivery.show"]({ id: failure.id })).state, "failed");
  } finally {
    freeBytes = 50 * 1024 ** 3;
  }
});

/** 多支成片的 v1 投递：titles 里每个标题一支成片（文件内容互不相同）。 */
function multiCutDelivery(key, group, titles, tag = "") {
  const file = (name, data) => ({ name, sha256: sha(data), size: Buffer.byteLength(data) });
  const cuts = titles.map((title, i) => {
    const data = `video ${key} ${title} ${tag}${i}`;
    const name = `${key.replace(/\W/g, "")}-${i}${tag}.mp4`;
    video(name, data);
    return { title, video: file(name, data), copy: { default: { title: `${title}的标题`, body: "正文", tags: ["中转"] } } };
  });
  return { schema: "hifabu.delivery/1", work: { key, title: `多片 ${key}`, language: "zh" }, cuts, target: { group }, from: { client: "hifabu-plugin/0.2.0" } };
}
async function deliver(manifest) {
  const files = deliveryFiles(manifest).map((f) => ({ ...f, path: join(ROOT, "src", f.name) }));
  const pushed = await pushDelivery({ url, token: PUSH, group: manifest.target.group, manifest, files });
  as(PUBLISHER);
  assert.deepEqual((await publisher["relay.pull"]()).ingested, [pushed.id]);
  as(MAKER);
  return maker["delivery.show"]({ id: pushed.id });
}

test("ACC-covers-03/04/05/06、ACC-outdated-01/02/03: 多封面原样交，发布机更新后收下", async () => {
  as(PUBLISHER);
  updateConfig({ relay: { url, pull_token: PULL } });
  const group = store.addGroup({ name: "多比例封面组" });
  for (const platform of ["bilibili", "xiaohongshu", "youtube", "tiktok-api"]) {
    store.addAccount({ platform, handle: `@covers-${platform}`, groupId: group.id });
  }
  await publisher["relay.pull"]();
  const makerConn = { url, token: PUSH };
  const publisherConn = { url, token: PULL, accepts: ["hifabu.delivery/1"], features: ["cut-targets"] };
  const snapshot = await getGroupSnapshot(makerConn);
  assert.ok((await ping(makerConn)).features.includes("cut-covers"));
  assert.ok(snapshot.features.includes("cut-covers"));
  assert.deepEqual(snapshot.groups.find((g) => g.name === group.name).accounts.find((a) => a.platform === "tiktok").backend, "tiktok-api");

  const png = (name, width, height, bytes = 33) => {
    const data = Buffer.alloc(bytes);
    Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(data);
    data.writeUInt32BE(width, 16);
    data.writeUInt32BE(height, 20);
    video(name, data);
    return { name, size: data.length, sha256: sha(data) };
  };
  const portrait = png("portrait.png", 1080, 1440);
  const landscape = png("landscape.png", 1280, 720);
  const generic = png("generic.png", 1200, 900);
  const oversized = png("oversized.png", 1920, 1080, 3 * 1024 ** 2);
  const undersized = png("undersized.png", 320, 180);
  const vertical = png("vertical.png", 1080, 1920);
  const doc = multiCutDelivery("test/covers", group.name, ["带通用", "无通用", "封面太大", "封面太小", "官方接口"]);
  Object.assign(doc.cuts[0], { platforms: ["bilibili", "xiaohongshu", "youtube"], cover: generic, covers: { "3:4": portrait, "16:9": landscape } });
  Object.assign(doc.cuts[1], { platforms: ["bilibili"], covers: { "16:9": landscape } });
  Object.assign(doc.cuts[2], { platforms: ["youtube"], cover: landscape, covers: { "16:9": oversized } });
  Object.assign(doc.cuts[3], { platforms: ["youtube"], covers: { "16:9": undersized } });
  Object.assign(doc.cuts[4], { platforms: ["tiktok"], covers: { "9:16": vertical } });
  const manifest = manifestFile("cut-covers.json", doc);
  await listDeliveries({ ...publisherConn, groupSnapshot: { ...snapshot, reportedAt: Date.now() + 1 } });
  as(MAKER);
  updateConfig({ relay: { url, push_token: PUSH } });
  const before = cloudBlobs().sort();
  const preview = await maker["work.push"]({ manifest, dryRun: true });
  assert.deepEqual(cloudBlobs().sort(), before);
  const updateMessage = "发布机上的 Hifabu 版本旧，暂时收不了这一期：在那台电脑的「系统」页点「现在更新」，更新后会自动收下，不用重新交。";
  assert.deepEqual(preview.warnings.filter(({ code }) => code === "publisher_outdated"), [{ code: "publisher_outdated", message: updateMessage }]);
  const delivery = await maker["work.push"]({ manifest });
  assert.equal(delivery.state, "pending");
  assert.deepEqual(delivery.warnings.filter(({ code }) => code === "publisher_outdated"), [{
    code: "publisher_outdated", message: "已经交到 Hifabu。" + updateMessage,
  }]);
  assert.ok(cloudBlobs().length > before.length);
  const cloudStatus = await getDeliveryStatus({ ...makerConn, id: delivery.id });
  assert.equal(cloudStatus.state, "pending");
  assert.equal(cloudStatus.waitingForPublisherUpdate, true);
  assert.deepEqual(cloudStatus.manifest, doc);
  assert.equal(JSON.parse(readFileSync(join(CLOUD, "deliveries", delivery.id + ".json"), "utf8")).waitingForPublisherUpdate, undefined);
  const waiting = await maker["delivery.show"]({ id: delivery.id });
  assert.equal(waiting.state, "waiting_for_publisher_update");
  assert.equal(waiting.message, "还在 Hifabu 上，等发布机更新后收下。");
  assert.deepEqual((await maker["delivery.list"]()).deliveries.find(({ id }) => id === delivery.id), waiting);
  const oldRelayRequests = [];
  const oldRelay = createServer((req, res) => {
    oldRelayRequests.push(req.url);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ accepts: ["hifabu.delivery/1"], relay: { features: ["cut-targets"] }, features: ["cut-targets", "cut-covers"] }));
  });
  await new Promise((resolve) => oldRelay.listen(0, "127.0.0.1", resolve));
  try {
    updateConfig({ relay: { url: `http://127.0.0.1:${oldRelay.address().port}`, push_token: PUSH } });
    await assert.rejects(maker["work.push"]({ manifest }), { code: "service_outdated" });
    assert.deepEqual(oldRelayRequests, ["/v1/ping?details=1"]);
  } finally {
    updateConfig({ relay: { url, push_token: PUSH } });
    await new Promise((resolve) => oldRelay.close(resolve));
  }
  const legacy = multiCutDelivery("test/legacy-with-covers-feature", group.name, ["旧清单"]);
  const legacyPush = await maker["work.push"]({ manifest: manifestFile("cut-covers-legacy.json", legacy) });
  const oldPull = await listDeliveries(publisherConn);
  assert.ok(oldPull.some(({ id }) => id === legacyPush.id));
  assert.ok(!oldPull.some(({ id }) => id === delivery.id));
  const pullReply = (cfg) => listDeliveries(cfg, { includeMetadata: true });
  const oldReply = await pullReply(publisherConn);
  assert.deepEqual(oldReply.deliveries, oldPull);
  assert.equal(oldReply.waitingForPublisherUpdateCount, 1);
  assert.match(oldReply.waitingForPublisherUpdateBatch, /^[0-9a-f]{64}$/);
  assert.equal((await pullReply(publisherConn)).waitingForPublisherUpdateBatch, oldReply.waitingForPublisherUpdateBatch);
  assert.equal((await maker["delivery.show"]({ id: legacyPush.id })).state, "waiting");
  const features = ["cut-targets", "cut-covers"];
  const wrongVersion = await pullReply({ ...publisherConn, accepts: ["hifabu.delivery/2"], features });
  assert.ok(!wrongVersion.deliveries.some(({ id }) => id === delivery.id));
  assert.equal(wrongVersion.waitingForPublisherUpdateCount, 2);
  assert.equal((await maker["delivery.show"]({ id: delivery.id })).state, "waiting_for_publisher_update");
  const upgradedPull = await pullReply({ ...publisherConn, features });
  assert.equal(upgradedPull.waitingForPublisherUpdateCount, 0);
  assert.equal(upgradedPull.waitingForPublisherUpdateBatch, undefined);
  assert.deepEqual(upgradedPull.deliveries.find(({ id }) => id === delivery.id).manifest, doc);
  assert.equal((await maker["delivery.show"]({ id: delivery.id })).state, "waiting");

  const expected = [
    ["带通用", "bilibili", "4:3", "cover_missing_ratio", /通用封面/],
    ["带通用", "bilibili", "16:9", "cover_unsupported", /^B站用 4:3 那张，16:9 那张暂时用不上$/],
    ["无通用", "bilibili", "4:3", "cover_missing_ratio", /B站默认封面/],
    ["封面太大", "youtube", "16:9", "cover_too_large", /3145728.*2097152.*通用封面/],
    ["封面太小", "youtube", "16:9", "cover_too_small", /320px.*640px.*默认封面/],
    ["官方接口", "tiktok-api", "9:16", "cover_unsupported", /从视频里选一帧/],
  ];
  const checkProblems = (result) => {
    assert.equal(result.confirmBlocked, 0);
    for (const [cut, platform, slot, code, reason] of expected) {
      const problem = result.problems.find((p) => p.cut === cut && p.platform === platform && p.slot === slot && p.code === code);
      assert.ok(problem, [cut, platform, slot, code].join(" "));
      assert.equal(problem.blocksConfirm, false);
      assert.match(problem.reason, reason);
    }
  };
  checkProblems(preview);
  checkProblems(delivery);
  as(PUBLISHER);
  assert.deepEqual((await publisher["relay.pull"]()).ingested.sort(), [delivery.id, legacyPush.id].sort());
  as(MAKER);
  const receipt = await maker["delivery.show"]({ id: delivery.id });
  assert.equal(receipt.state, "awaiting_confirmation");
  checkProblems(receipt.summary);
  assert.ok(receipt.summary.problems.every((p) => p.accountId && p.account && p.handle));
  as(PUBLISHER);
  const { work } = await createCoreHandlers({ offline: true })["work.show"]({ workId: receipt.summary.workId });
  const draft = (cut, platform) => work.cuts.find(({ title }) => title === cut).publishes.find((p) => p.platform === platform);
  const selection = (cut, platform) => publishInputFor(draft(cut, platform).id, { dryRun: true });
  assert.match(selection("带通用", "xiaohongshu").covers["3:4"], /portrait\.png$/);
  assert.match(selection("带通用", "youtube").covers["16:9"], /landscape\.png$/);
  assert.match(selection("封面太大", "youtube").covers["16:9"], /landscape\.png$/);
  assert.match(draft("带通用", "youtube").covers[0].url, /\/cover\?slot=16%3A9$/);
  assert.deepEqual(readFileSync(store.publishCoverFile(draft("带通用", "youtube").id, "16:9")), readFileSync(join(ROOT, "src", landscape.name)));
  assert.deepEqual(selection("封面太小", "youtube").covers, {});
  assert.match(selection("封面太大", "youtube").coverNotes[0], /^封面没设上/);
  assert.equal(draft("官方接口", "tiktok-api").covers[0].source, "platform_default");
  const { default: bili } = await import("../../adapter-bilibili/src/index.mjs");
  const biliDryRun = () => bili.publish(selection("带通用", "bilibili"));
  const args = (await biliDryRun()).args;
  assert.match(args[args.indexOf("--cover") + 1], /generic\.png$/);
  assert.equal((await bili.publish(selection("无通用", "bilibili"))).args.includes("--cover"), false);
  core.open().prepare("UPDATE publish SET overrides_json = ? WHERE id = ?")
    .run(JSON.stringify({ cover: join(ROOT, "src", portrait.name) }), draft("带通用", "bilibili").id);
  const overridden = (await biliDryRun()).args;
  assert.match(overridden[overridden.indexOf("--cover") + 1], /portrait\.png$/);

  const youtubeId = draft("带通用", "youtube").id;
  core.transitionPublish(youtubeId, "queued");
  core.transitionPublish(youtubeId, "auto_running");
  core.transitionPublish(youtubeId, "published", { patch: { external_id: "covers-offline" } });
  as(MAKER);
  const puts = [];
  const capture = (req) => { if (req.method === "PUT") puts.push(req.url); };
  relay.server.on("request", capture);
  try {
    assert.equal((await maker["work.push"]({ manifest })).bytes, 0);
    assert.deepEqual(puts, []);
  } finally {
    relay.server.off("request", capture);
  }
  as(PUBLISHER);
  await publisher["relay.pull"]();

  doc.cuts[0].covers["16:9"] = png("updated-landscape.png", 1600, 900);
  as(MAKER);
  const revised = manifestFile("cut-covers-revised.json", doc);
  const revisedPreview = await maker["work.push"]({ manifest: revised, dryRun: true });
  assert.deepEqual(revisedPreview.publishedChangedPreview.map(({ platform, fields }) => ({ platform, fields })), [{ platform: "youtube", fields: ["cover"] }]);
  const revisedDelivery = await maker["work.push"]({ manifest: revised });
  as(PUBLISHER);
  assert.deepEqual((await publisher["relay.pull"]()).ingested, [revisedDelivery.id]);
  assert.equal(basename(publishInputFor(youtubeId).covers["16:9"]), "landscape.png");
  assert.deepEqual(store.markPublishEdited({ publishId: youtubeId }).fields, ["cover"]);
  assert.equal(basename(publishInputFor(youtubeId).covers["16:9"]), "updated-landscape.png");
});

test("ACC-covers-04: doctor reports all unverified specs and adapters expose their upload slots", async () => {
  const { COVER_SPECS } = await import("../src/plan-rules.mjs");
  const { loadAdapters } = await import("../src/adapters.mjs");
  const { doctorReport } = await import("../src/doctor.mjs");
  const { adapters: loaded } = await loadAdapters();
  assert.deepEqual(Object.fromEntries(loaded.map(({ platform, cover }) => [platform, cover.slots])), {
    bilibili: ["4:3"], douyin: ["9:16"], shipinhao: ["3:4", "4:3"], tiktok: ["9:16"],
    "tiktok-api": [], xiaohongshu: ["3:4"], youtube: ["16:9"],
  });
  assert.deepEqual(COVER_SPECS.bilibili.slots, ["4:3", "16:9"]);
  assert.deepEqual(COVER_SPECS.youtube.details["16:9"], { width: 1280, height: 720, maxBytes: 2 * 1024 ** 2, minWidth: 640, formats: ["jpeg", "png", "gif"] });
  assert.ok(Object.values(COVER_SPECS).every(({ verified }) => verified === false));
  const report = doctorReport().checks.find(({ id }) => id === "cover_specs");
  assert.equal(report.ok, false);
  for (const label of ["B站", "抖音", "小红书", "视频号", "YouTube", "TikTok", "TikTok 官方接口"]) {
    assert.ok(report.detail.includes(label));
  }
});

test("ACC-problems-16 再交只撤下清单明确排除的失败和被挡稿", async () => {
  as(MAKER);
  updateConfig({ relay: { url, push_token: PUSH } });
  as(PUBLISHER);
  updateConfig({ relay: { url, pull_token: PULL } });
  const group = store.addGroup({ name: "横屏再交组" });
  store.addAccount({ platform: "bilibili", handle: "@b-604", groupId: group.id });
  store.addAccount({ platform: "xiaohongshu", handle: "@x-604", groupId: group.id, displayName: "小红书" });
  await publisher["relay.pull"]();
  const problems = () => publisher.today({ group: group.id }).problems.map(({ publishId }) => publishId);
  const problemCount = () => publisher.today({ group: "主号组" }).others.find(({ group: other }) => other.id === group.id).problems;
  const cases = [
    { state: "failed", removed: true },
    { state: "blocked", removed: true },
    { state: "published" },
    { state: "auto_running" },
    { state: "draft_running" },
    { state: "failed", included: true },
    { state: "failed", fallback: true },
  ];
  for (const [index, { state, removed, included, fallback }] of cases.entries()) {
    const make = (tag) => multiCutDelivery(`issue-604/${index}`, group.name, ["中文横屏"], tag);
    const first = make();
    if (fallback) first.cuts[0].platforms = ["bilibili", "xiaohongshu"];
    const original = await deliver(first);
    as(PUBLISHER);
    const { workId } = store.getRelayDelivery(original.id);
    const { id } = store.showWork(workId).cuts[0].publishes.find(({ platform }) => platform === "xiaohongshu");
    const hasProblem = state === "failed" || state === "blocked";
    const priorError = hasProblem ? { error_code: state === "blocked" ? "auth" : "asset_invalid", error_message: "原始失败原因" } : {};
    store.approvePublishes(shownArgs({ publishId: id }));
    core.transitionPublish(id, "auto_running");
    if (state !== "auto_running") core.transitionPublish(id, state, { patch: priorError });
    const run = core.open().prepare("SELECT id, state FROM run WHERE kind = 'publish' AND target_id = ?").get(id);
    const asset = resolvePublishAsset(id);
    const countBefore = problemCount();
    assert.equal(problems().includes(id), hasProblem, state);

    const next = make("again");
    if (fallback) {
      // 已经明确指定过平台的成片会回退到账号组方案，方案本身不能撤掉问题稿。
      store.setGroupPlan(group.id, [{ kind: "video", language: "zh", platforms: ["bilibili"] }]);
    } else {
      next.cuts[0].platforms = included ? ["bilibili", "xiaohongshu"] : ["bilibili"];
    }
    const receipt = await deliver(next);
    as(PUBLISHER);
    assert.equal(store.getRelayDelivery(receipt.id).workId, workId);
    const [cut] = store.showWork(workId).cuts;
    assert.equal(cut.publishes.find((p) => p.id === id)?.state, removed ? "canceled" : state);
    assert.equal(resolvePublishAsset(id).asset, asset.asset);
    assert.equal(problems().includes(id), hasProblem && !removed);
    assert.equal(problemCount(), countBefore - (removed ? 1 : 0));
    assert.deepEqual(receipt.summary.cuts[0].removed, removed
      ? [{ publishId: id, platform: "xiaohongshu", account: "小红书" }]
      : []);
    assert.equal(core.open().prepare("SELECT state FROM run WHERE id = ?").get(run.id).state, removed ? "canceled" : run.state);
    if (removed) {
      const row = store.getPublish(id);
      assert.equal(row.error_code, priorError.error_code);
      assert.equal(row.error_message, priorError.error_message);
      const event = core.open().prepare(`SELECT payload_json FROM event WHERE publish_id = ? AND type = 'publish.state_changed'
        AND json_extract(payload_json, '$.to') = 'canceled'`).get(id);
      assert.deepEqual(JSON.parse(event.payload_json), { from: state, to: "canceled", reason: "delivery_targets_changed" });
    }
  }
  as(MAKER);
});

test("ACC-partial-02 发布机接收完整的超长专属标题，报告超量，改短即可确认", async () => {
  as(PUBLISHER);
  const group = store.addGroup({ name: "专属超限组" });
  store.addAccount({ platform: "xiaohongshu", handle: "离线小红书", groupId: group.id });
  await publisher["relay.pull"]();
  assert.ok((await ping({ url, token: PUSH })).features.includes("copy-overlimit"));
  const doc = multiCutDelivery("test/copy-overlimit", group.name, ["专属超限成片"]);
  const original = "长".repeat(25);
  doc.cuts[0].copy.xiaohongshu = { title: original };

  const receipt = await deliver(doc);
  assert.equal(receipt.state, "awaiting_confirmation");
  assert.deepEqual(receipt.summary.rejected, []);
  const [{ publishId }] = receipt.summary.drafts;
  const [problem] = receipt.summary.problems;
  assert.equal(problem.code, "copy_too_long");
  assert.equal(problem.blocksConfirm, true);
  assert.deepEqual(problem.overage, { platform: "xiaohongshu", label: "标题", actual: 25, limit: 20, unit: "字" });
  assert.match(problem.reason, /标题 25 字，小红书最多 20 字/);
  const output = formatDelivery(receipt, { showCuts: true }).join("\n");
  assert.match(output, /小红书标题超了 5 字，已经交过去，确认前在发布机上改短/);
  assert.doesNotMatch(output, /入库/);

  as(PUBLISHER);
  try {
    assert.equal(resolvePublishCopy(publishId).title, original);
    assert.throws(() => publisher["publish.approve"]({ publishId }), (e) => e.code === "publish_blocked");
    publisher["publish.edit"]({ publishId, title: "改短的专属标题" });
    assert.deepEqual(store.publishBlockers([publishId])[publishId], []);
    assert.equal(publisher["publish.approve"](shownArgs({ publishId })).approved[0].state, "queued");
  } finally {
    as(MAKER);
  }
});

test("ACC-edit-04/12 / ACC-nolink-01 发布机回报字数超限和文案回退，修正后清零", async () => {
  as(PUBLISHER);
  const group = store.addGroup({ name: "文案检查组" });
  for (const platform of ["xiaohongshu", "youtube"]) store.addAccount({ platform, handle: `@${platform}-copy`, groupId: group.id });
  await publisher["relay.pull"]();
  as(MAKER);
  const doc = multiCutDelivery("p_copy/1", group.name, ["小红书版", "YouTube版", "超限版"]);
  const body = "正文原文链接 assurelane.ai，接着写完这段用来测试通用正文回退的内容。";
  Object.assign(doc.cuts[0], { platforms: ["xiaohongshu"], copy: { default: { body, tags: ["中转"] }, xiaohongshu: { title: "版一" } } });
  Object.assign(doc.cuts[1], { platforms: ["youtube"], copy: { default: { body } } });
  Object.assign(doc.cuts[2], { platforms: ["xiaohongshu"], copy: { default: { title: "长".repeat(25) } } });
  const first = await deliver(doc);
  assert.equal(first.summary.created.length, 3);
  assert.deepEqual(first.summary.rejected, []);
  assert.deepEqual(first.summary.problems.map(({ code, platform, field, blocksConfirm }) => ({ code, platform, field, blocksConfirm })), [
    { code: "copy_too_long", platform: "xiaohongshu", field: "title", blocksConfirm: true },
  ]);
  assert.equal(first.confirmBlocked, 1);
  assert.equal(first.summary.confirmBlocked, 1);
  assert.match(first.message, /^能交，但有 1 条到了发布机也确认不了，先改再交更省事。/);
  const warnings = first.summary.warnings;
  assert.deepEqual(warnings.map(({ code, cut, platform, fields, bodyPreview }) => ({ code, cut, platform, fields, bodyPreview })), [{
    code: "copy_fallback", cut: "小红书版", platform: "xiaohongshu", fields: ["body", "tags"], bodyPreview: [...body].slice(0, 30).join(""),
  }]);
  assert.equal(warnings[0].blocksConfirm, false);

  Object.assign(doc.cuts[0].copy.xiaohongshu, { body: "小红书专属正文", tags: ["专属"] });
  doc.cuts[2].copy.default.title = "短标题";
  const second = await deliver(doc);
  assert.equal(second.confirmBlocked, 0);
  assert.deepEqual(second.summary.problems, []);
  assert.deepEqual(second.summary.warnings ?? [], []);
});

test("ACC-edit-15 / ACC-nolink-01 B 站排队稿错过排期后，网页改正文使用新素材", async (t) => {
  as(MAKER);
  updateConfig({ relay: { url, push_token: PUSH } });
  as(PUBLISHER);
  updateConfig({ relay: { url, pull_token: PULL } });
  const group = store.addGroup({ name: "错过排期改稿组" });
  const account = store.addAccount({ platform: "bilibili", handle: "@b-reconfirm-edit", groupId: group.id });
  await publisher["relay.pull"]();
  const manifest = (revision) => {
    const doc = multiCutDelivery("test/reconfirm-edit", group.name, ["B站成片"], revision);
    doc.cuts[0].platforms = ["bilibili"];
    return doc;
  };
  const receipt = await deliver(manifest());
  as(PUBLISHER);
  const workId = store.getRelayDelivery(receipt.id).workId;
  const [cut] = store.showWork(workId).cuts;
  const [{ id: publishId }] = cut.publishes;
  const originalAsset = resolvePublishAsset(publishId).asset;
  const { runId, scheduledAt } = publisher["publish.approve"](shownArgs({ publishId })).approved[0];
  assert.ok(scheduledAt > Date.now());
  const linked = "旧文案的链接 assurelane.ai";
  const edit = (body) => ({ platforms: { [publishId]: { body } } });
  publisher["cut.edit"]({ cutId: cut.id, rev: store.showWork(workId).cuts[0].rev, ...edit(linked) });
  assert.equal(resolvePublishCopy(publishId).body, linked);

  const redelivery = manifest("v2");
  redelivery.cuts[0].copy.default.title = "再交的标题";
  await deliver(redelivery);
  as(PUBLISHER);
  const snapshot = JSON.parse(store.getPublish(publishId).overrides_json).relayPublishedV1;
  assert.equal(snapshot.body, linked);
  assert.equal(resolvePublishCopy(publishId).title, snapshot.title);
  assert.equal(resolvePublishAsset(publishId).asset, originalAsset);
  const currentAsset = store.showWork(workId).cuts[0].versions[0].asset;
  assert.notEqual(currentAsset, originalAsset);

  store.setAccountState(account.id, "expired");
  t.mock.method(Date, "now", () => scheduledAt + 25 * 3600e3);
  store.setAccountState(account.id, "ok");
  const returned = store.getPublish(publishId);
  assert.equal(returned.state, "pending_confirm");
  assert.equal(returned.error_code, "missed_while_logged_out");
  assert.ok(!Object.hasOwn(JSON.parse(returned.overrides_json), "relayPublishedV1"));
  assert.equal(core.open().prepare("SELECT state FROM run WHERE id = ?").get(runId).state, "canceled");
  assert.equal(resolvePublishAsset(publishId).asset, currentAsset);

  const daemon = await startDaemon({ handlers: publisher, port: 0, runQueue: false, offline: true });
  try {
    const base = `http://127.0.0.1:${daemon.port}`;
    const workView = async () => (await (await fetch(`${base}/api/works/${workId}?group=${group.id}`)).json()).work.cuts[0];
    const before = await workView();
    assert.equal(before.publishes[0].title, "再交的标题");
    assert.equal(before.publishes[0].body, linked);
    assert.deepEqual(before.publishes[0].blockers, []);
    const body = "发布机改好的正文";
    const response = await fetch(`${base}/api/cuts/${cut.id}/edit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rev: before.rev, ...edit(body) }),
    });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.publishes[0].body, body);
    const [row] = (await workView()).publishes;
    assert.equal(row.body, body);
    assert.deepEqual(row.blockers, []);

    const approved = publisher["publish.approve"](shownArgs({ publishId })).approved[0];
    assert.notEqual(approved.runId, runId);
    const input = publishInputFor(publishId);
    assert.equal(input.copy.body, body);
    assert.equal(input.copy.title, "再交的标题");
    assert.equal(input.asset, currentAsset);
  } finally {
    await daemon.close();
    as(MAKER);
  }
});

test("ACC-relogin-04 投递回报：3 个登录过期账号合并成 3 个提醒，12 条平台稿都可确认", async () => {
  as(PUBLISHER);
  const g = store.addGroup({ name: "三号组" });
  const ids = ["xiaohongshu", "tiktok", "youtube"].map((platform) => store.addAccount({ platform, handle: `@${platform}-3`, groupId: g.id }).id);
  for (const id of ids) {
    core.open().prepare("UPDATE account SET last_ok_at = ? WHERE id = ?").run(Date.now() - 864e5, id);
    store.setAccountState(id, "expired");
  }
  as(MAKER);
  const row = await deliver(multiCutDelivery("p_fb13/1", "三号组", ["一", "二", "三", "四"]));
  const { summary } = row;
  assert.equal(summary.problems.length, 3, "同一个账号的同一个原因只出现一次");
  assert.equal(summary.confirmBlocked, 0);
  assert.ok(summary.problems.every(({ code, blocksConfirm }) => code === "account_expired" && blocksConfirm === false));
  assert.deepEqual(summary.problems.map((x) => x.cuts), [4, 4, 4], "带上涉及的成片数");
  assert.equal(summary.drafts.length, 12, "带问题的稿也在 drafts 里");
  assert.ok(summary.drafts.every((d) => d.blockers.length === 1));
  assert.deepEqual(summary.rejected, []);
  assert.match(row.message, /^到了。.*12 条等你确认。$/);
  assert.match(formatDelivery(row).join("\n"), /小红书要在发布机重新登录；可以先确认，登录后再发/);

  // 用户可以先在发布机确认，再登录，无需重新交付。
  as(PUBLISHER);
  const work = store.showWork(store.getRelayDelivery(row.id).workId);
  const approved = publisher["publish.approve"](shownArgs({ cutId: work.cuts[0].id }));
  assert.ok(approved.approved.length + approved.perItem.length === 3);
  assert.ok(approved.approved.every((p) => p.waitingForLogin));
  for (const id of ids) store.setAccountState(id, "ok");
  assert.ok(store.showWork(work.id).cuts.every((c) => c.publishes.every((p) => p.blockers.length === 0 && !p.waitingForLogin)));
  as(MAKER);
});

test("ACC-plugin-fb-17/18 入库只处理清单里的成片：再交其中 1 支，另外 3 支原样不动，回报只含这 1 支", async () => {
  as(PUBLISHER);
  const g = store.addGroup({ name: "四片组" });
  store.addAccount({ platform: "bilibili", handle: "@b-4", groupId: g.id });
  as(MAKER);
  const key = "p_fb17/1";
  const titles = ["甲", "乙", "丙", "丁"];
  const first = await deliver(multiCutDelivery(key, "四片组", titles));
  assert.equal(first.summary.created.length, 4);
  assert.equal(first.summary.updated.length + first.summary.kept.length, 0);

  as(PUBLISHER);
  const workId = store.getRelayDelivery(first.id).workId;
  const snapshot = () => store.showWork(workId).cuts.map((c) => ({ title: c.title, publishes: c.publishes.map((p) => ({ id: p.id, platform: p.platform, state: p.state, title: p.title, body: p.body })) }));
  const before = snapshot();
  store.addAccount({ platform: "xiaohongshu", handle: "@x-4", groupId: g.id }); // 新可用的账号
  as(MAKER);
  const again = await deliver(multiCutDelivery(key, "四片组", ["甲"], "re"));

  as(PUBLISHER);
  const after = snapshot();
  assert.deepEqual(after.filter((c) => c.title !== "甲"), before.filter((c) => c.title !== "甲"), "另外 3 支成片的平台稿数量、内容和状态都不变");
  const jia = after.find((c) => c.title === "甲");
  assert.equal(jia.publishes.filter((p) => p.platform === "bilibili").length, 1, "已有的平台稿不重复");
  assert.equal(jia.publishes.filter((p) => p.platform === "xiaohongshu").length, 1, "新可用的账号补出一条");

  const { summary } = again;
  assert.deepEqual(summary.created.map((x) => [x.cut, x.platform]), [["甲", "xiaohongshu"]], "created 正好是新补出的那一条");
  assert.deepEqual(summary.kept.map((x) => [x.cut, x.platform]), [["甲", "bilibili"]], "已有的那条保留不动");
  const touched = new Set([...summary.created, ...summary.updated, ...summary.kept].map((x) => x.cut));
  assert.deepEqual([...touched], ["甲"], "没在这次清单里的成片不出现在回报里");
  assert.ok(summary.drafts.every((d) => d.cut === "甲"));
  assert.match(again.message, /新增 1 条/);
  assert.match(again.message, /2 条等你确认/, "这次交的成片一共有几条等确认");
  as(MAKER);
});

test("ACC-acctname-01/02：授权后的账号组快照和交付回报使用人起的名字", async () => {
  as(PUBLISHER);
  updateConfig({ relay: { url, pull_token: PULL } });
  const group = store.addGroup({ name: "命名回报组" });
  const youtube = store.addAccount({ platform: "youtube", handle: "主号", displayName: "主号", groupId: group.id });
  const xhs = store.addAccount({ platform: "xiaohongshu", handle: "AI", displayName: "AI", groupId: group.id });
  const rejected = store.addAccount({ platform: "shipinhao", handle: "AI", displayName: "AI", groupId: group.id });
  const auth = createCoreHandlers({ offline: true, adapters: [{ platform: "youtube", adapter: {
    connect: async () => ({ credentialRef: "cred/youtube", displayName: "AssureLane" }),
  } }] });
  assert.equal((await auth["account.connect"]({ accountId: youtube.id })).state, "connected");
  assert.equal(store.getAccount(youtube.id).platform_name, "AssureLane");
  await publisher["relay.pull"]();
  const snapshot = await getGroupSnapshot({ url, token: PUSH });
  const accounts = snapshot.groups.find(({ name }) => name === group.name).accounts;
  assert.deepEqual(accounts.find(({ platform }) => platform === "youtube"), { platform: "youtube", name: "主号", state: "ok" });

  store.setAccountState(xhs.id, "expired");
  for (const { id } of [xhs, rejected]) publisher["account.rename"]({ accountId: id, name: "AssureLane" });
  const receipt = await deliver(multiCutDelivery("test/account-name", group.name, ["平台稿"]));
  const { summary } = receipt;
  const identity = ({ account, accountId, handle }) => ({ account, accountId, handle });
  const renamed = { account: "AssureLane", accountId: xhs.id, handle: "AI" };
  assert.deepEqual(summary.drafts.filter((d) => d.platform === "xiaohongshu").map(identity), [renamed]);
  assert.deepEqual(summary.problems.map(identity), [renamed]);
  assert.deepEqual(summary.rejected.map(identity), [{ ...renamed, accountId: rejected.id }]);
  assert.doesNotMatch(summary.message, /\bAI\b/);
});

test("ACC-acctname-06：交付回报为不同组的同名小红书账号各报「主号」", async () => {
  for (const letter of ["A", "B"]) {
    as(PUBLISHER);
    const group = store.addGroup({ name: `同名回报 ${letter} 组` });
    const { id } = publisher["account.add"]({ platform: "xiaohongshu", name: "主号", group: group.id });
    const { handle } = store.getAccount(id);

    const receipt = await deliver(multiCutDelivery(`test/shared-account-${letter}`, group.name, ["平台稿"]));
    assert.deepEqual(receipt.summary.drafts.map(({ account, accountId }) => ({ account, accountId })), [{ account: "主号", accountId: id }]);
    const output = formatDelivery(receipt).join("\n");
    assert.match(output, /小红书 主号/);
    assert.ok(!output.includes(handle));
  }
});

test("ACC-acctrm-01：制作机复交已有作品，只为在用账号处理平台稿", async () => {
  as(PUBLISHER);
  updateConfig({ relay: { url, pull_token: PULL } });
  const group = store.addGroup({ name: "移除账号后复交" });
  const removed = store.addAccount({ platform: "bilibili", handle: "@removed-990", groupId: group.id });
  const kept = store.addAccount({ platform: "xiaohongshu", handle: "@kept-990", groupId: group.id });
  const key = "test/account-removal-990";
  const first = await deliver(multiCutDelivery(key, group.name, ["首支"]));
  as(PUBLISHER);
  const { workId } = store.getRelayDelivery(first.id);
  const original = store.showWork(workId).cuts[0].publishes.find((p) => p.platform === "bilibili");
  assert.equal(original.state, "pending_confirm");
  assert.equal(store.removeAccount(removed.id).canceledCount, 1);
  const originalRow = () => core.open().prepare("SELECT * FROM publish WHERE id = ?").get(original.id);
  const canceled = originalRow();

  const second = await deliver(multiCutDelivery(key, group.name, ["首支", "新增"], "-v2"));
  as(PUBLISHER);
  assert.equal(store.getRelayDelivery(second.id).workId, workId);
  assert.deepEqual(originalRow(), canceled, "原稿仍是取消时的记录");
  const added = store.showWork(workId).cuts.find((cut) => cut.title === "新增");
  assert.deepEqual(added.publishes.map((p) => [p.platform, p.state]), [["xiaohongshu", "pending_confirm"]]);
  assert.ok(second.summary.drafts.length);
  assert.ok(second.summary.drafts.every((p) => p.accountId === kept.id));
});

test("ACC-publish-at-01/03/05/06/07/09/10 交片按账号排、过期顺延、复交保留原时间", async (t) => {
  const now = Date.parse("2027-01-04T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  as(MAKER);
  updateConfig({ relay: { url, push_token: PUSH } });
  as(PUBLISHER);
  updateConfig({ relay: { url, pull_token: PULL } });
  const group = store.addGroup({ name: "指定时间组" });
  const b1 = store.addAccount({ platform: "tiktok", handle: "@times-one", groupId: group.id });
  const secondary = store.addGroup({ name: "旧账号组" });
  const b2 = store.addAccount({ platform: "tiktok-api", handle: "@times-two", groupId: secondary.id });
  // Exercise a legacy group with both backends mapped to the same manifest platform.
  core.open().prepare("UPDATE account SET group_id = ? WHERE id = ?").run(group.id, b2.id);
  store.addAccount({ platform: "xiaohongshu", handle: "@times-x", groupId: group.id });
  store.setGroupPlan(group.id, [{ kind: "video", language: "zh", platforms: ["tiktok", "xiaohongshu"], delayDays: 2 }]);
  await publisher["relay.pull"]();
  const occupied = store.createWork({ title: "占位", assetPath: "/tmp/times.mp4" });
  const desired = "2027-01-04T21:00:00+08:00";
  const at = Date.parse(desired);
  store.createPublish({ workId: occupied.id, accountId: b1.id, scheduledAt: at + 5 * 60e3 });
  const missing = "2027-01-04T22:00:00+08:00";
  const doc = multiCutDelivery("test/publish-times", group.name, ["正常和撞车", "过去一分钟", "过去五天"]);
  doc.cuts[0].publish_at = { tiktok: desired, youtube: missing };
  doc.cuts[1].publish_at = { tiktok: new Date(now - 60e3).toISOString() };
  doc.cuts[2].publish_at = { tiktok: new Date(now - 5 * 864e5).toISOString() };
  const manifest = manifestFile("publish-times.json", doc);
  as(MAKER);
  const preview = await maker["work.push"]({ manifest, dryRun: true });
  assert.equal(preview.cuts[0].publish_at.tiktok, desired);
  assert.match(formatWorkPush(preview).join("\n"), /YouTube没有账号，指定时间用不上/);
  assert.ok(!preview.warnings.some(({ code }) => /^publish_times_(unknown|unsupported)$/.test(code)));
  const counts = [cloudBlobs().length, cloudDeliveries().length];
  const invalid = structuredClone(doc);
  invalid.cuts[0].publish_at.tiktok = "2027-02-30T21:00+08:00";
  const wrong = structuredClone(doc);
  wrong.cuts[0].platforms = ["tiktok", "youtube"];
  for (const dryRun of [true, false]) {
    await assert.rejects(maker["work.push"]({ manifest: manifestFile("times-invalid.json", invalid), dryRun }), {
      code: "invalid_publish_at", message: /正常和撞车.*tiktok/,
    });
    await assert.rejects(maker["work.push"]({ manifest: manifestFile("times-explicit.json", wrong), dryRun }), {
      code: "platform_not_in_group",
    });
  }
  assert.deepEqual([cloudBlobs().length, cloudDeliveries().length], counts);

  const sent = await maker["work.push"]({ manifest });
  as(PUBLISHER);
  assert.deepEqual((await publisher["relay.pull"]()).ingested, [sent.id]);
  as(MAKER);
  const receipt = await maker["delivery.show"]({ id: sent.id });
  const find = (cut, accountId) => receipt.summary.schedule.find((item) => item.cut === cut && item.accountId === accountId);
  assert.deepEqual([find("正常和撞车", b1.id).result, find("正常和撞车", b1.id).suggestedAt], ["shifted", at + 15 * 60e3]);
  assert.deepEqual([find("正常和撞车", b2.id).result, find("正常和撞车", b2.id).suggestedAt], ["on_time", at]);
  assert.deepEqual([find("正常和撞车", null).result, find("正常和撞车", null).platform, find("正常和撞车", null).requestedAt],
    ["not_created", "youtube", missing]);
  for (const cut of ["过去一分钟", "过去五天"]) assert.equal(find(cut, b1.id).result, "shifted");
  assert.equal(find("过去一分钟", b1.id).suggestedAt, now + 60e3);
  assert.equal(find("过去五天", b1.id).suggestedAt, now + 11 * 60e3);
  const planned = receipt.summary.drafts.find(({ platform }) => platform === "xiaohongshu");
  assert.deepEqual([planned.suggestedAt, planned.timeSource], [null, "system"]);
  const output = formatDelivery(receipt, { showCuts: true }).join("\n");
  assert.match(output, /收到时排在 .*原定 2027-01-04T21:00:00\+08:00/);
  assert.match(output, /之后在发布机上改过的时间这里不会更新/);

  as(PUBLISHER);
  assert.equal(store.getPublish(planned.publishId).scheduled_at, now + 60e3 + 2 * 864e5);
  const { workId } = receipt.summary;
  const show = () => publisher["work.show"]({ workId, group: group.id }).work.cuts.find(({ title }) => title === "正常和撞车");
  const [first, second] = [b1, b2].map(({ id }) => receipt.summary.drafts
    .find(({ cut, accountId }) => cut === "正常和撞车" && accountId === id).publishId);
  assert.equal(show().publishes.find(({ id }) => id === first).originalAt, at);
  const manual = at + 3600e3;
  publisher["publish.edit"]({ publishId: first, at: manual });
  assert.equal(show().publishes.find(({ id }) => id === first).originalAt, undefined);
  assert.equal(store.getPublish(first).requested_at, null);
  assert.equal(store.getPublish(second).requested_at, at);
  assert.deepEqual((await publisher["relay.pull"]()).ingested, []);
  assert.equal(store.getPublish(first).scheduled_at, manual);

  doc.cuts[0].publish_at.tiktok = new Date(manual + 3600e3).toISOString();
  const repeat = await deliver(doc);
  assert.equal(repeat.summary.created.length, 0);
  const sameCut = repeat.summary.schedule.filter(({ cut, platform }) => cut === "正常和撞车" && ["tiktok", "tiktok-api"].includes(platform));
  for (const [account, time] of [[b1, manual], [b2, at]]) {
    const row = sameCut.find(({ accountId }) => accountId === account.id);
    assert.deepEqual([row.result, row.suggestedAt, row.requestedAt], ["kept", time, doc.cuts[0].publish_at.tiktok]);
  }
  assert.match(formatDelivery(repeat, { showCuts: true }).join("\n"), /这次指定的时间未采用/);

  doc.cuts[0].platforms = ["xiaohongshu"];
  delete doc.cuts[0].publish_at;
  await deliver(doc);
  as(PUBLISHER);
  assert.equal(store.getPublish(first), null);
  doc.cuts[0].platforms = ["tiktok", "xiaohongshu"];
  doc.cuts[0].publish_at = { tiktok: "2027-01-05T21:00:00+08:00" };
  const added = await deliver(doc);
  assert.equal(added.summary.created.filter(({ cut }) => cut === "正常和撞车").length, 2);
  assert.equal(added.summary.schedule.find(({ cut, accountId }) => cut === "正常和撞车" && accountId === b1.id).result, "on_time");
});

test("ACC-publish-at-08 旧发布机在线或尚未登记能力时仍可收件，收到后才显示未采用", async () => {
  const old = createRelayServer({
    dataDir: join(ROOT, "old-times-relay"), pushToken: PUSH, pullToken: PULL, freeBytes: () => freeBytes,
  });
  const oldUrl = `http://127.0.0.1:${await old.listen({ port: 0 })}`;
  const oldPublisher = { url: oldUrl, token: PULL, accepts: ["hifabu.delivery/1"],
    features: ["cut-targets", "cut-covers", "copy-overlimit"] };
  const queued = new Map();
  const state = { failures: () => [], notices: () => [] };
  const background = createDeliveryHandlers({
    state, makerConnection: () => ({ url: oldUrl, token: PUSH }), uploadQueue: { background: true,
      register(job) { queued.set(job.id, job); return { ...job, queued: true }; },
      list: () => [...queued.values()],
    },
  });
  const online = createDeliveryHandlers({ state, makerConnection: () => ({ url: oldUrl, token: PUSH }) });
  try {
    for (const seen of [false, true]) {
      if (seen) await listDeliveries(oldPublisher);
      const doc = multiCutDelivery(`test/old-times-${seen}`, "主号组", ["兼容旧发布机"]);
      doc.cuts[0].publish_at = { bilibili: "2027-01-04T21:00:00+08:00" };
      const manifest = manifestFile(`old-times-${seen}.json`, doc);
      const h = seen ? online : background;
      const preview = await h["work.push"]({ manifest, dryRun: true });
      assert.ok(preview.warnings.some(({ message }) => seen
        ? message === "发布机版本旧，不会按你定的时间排"
        : message === "暂时无法确认发布机是否支持指定时间"));
      const { id } = await h["work.push"]({ manifest });
      assert.equal((await h["delivery.show"]({ id })).publishTimesUnapplied, undefined);
      if (!seen) {
        const job = queued.get(id);
        assert.deepEqual(job.manifest, doc);
        await listDeliveries(oldPublisher);
        await pushDelivery({ url: oldUrl, token: PUSH, id, group: job.group, manifest: job.manifest, files: job.files });
        queued.delete(id);
      }
      const pulled = (await listDeliveries(oldPublisher)).find((row) => row.id === id);
      assert.deepEqual(pulled.manifest, doc);
      assert.equal(pulled.blobs[0].sha256, doc.cuts[0].video.sha256);
      assert.equal((await h["delivery.show"]({ id })).publishTimesUnapplied, undefined);
      await reportState({ ...oldPublisher, id, state: "downloaded" });
      await reportState({ ...oldPublisher, id, state: "ingested", summary: { drafts: [] } });
      const receipt = await h["delivery.show"]({ id });
      assert.match(formatDelivery(receipt, { showCuts: true }).join("\n"), /已经?收到|已收到/);
      assert.match(formatDelivery(receipt, { showCuts: true }).join("\n"), /没有采用这次指定的时间/);
    }
  } finally {
    await old.close();
  }
});

test("ACC-publish-at-09 发布方案未选中的实际账号各有一条排期回报", async () => {
  as(MAKER);
  updateConfig({ relay: { url, push_token: PUSH } });
  as(PUBLISHER);
  updateConfig({ relay: { url, pull_token: PULL } });
  const group = store.addGroup({ name: "只选 B 站排期组" });
  const bili = store.addAccount({ platform: "bilibili", handle: "@time-selected", groupId: group.id });
  const tiktok = store.addAccount({ platform: "tiktok-api", handle: "@time-unselected", displayName: "未选账号", groupId: group.id });
  store.setGroupPlan(group.id, [{ kind: "video", language: "zh", platforms: ["bilibili"] }]);
  await publisher["relay.pull"]();

  const doc = multiCutDelivery("test/publish-times-unselected", group.name, ["方案筛选"]);
  const requestedAt = "2027-01-04T21:00:00+08:00";
  doc.cuts[0].publish_at = { tiktok: requestedAt, youtube: requestedAt };
  as(MAKER);
  const sent = await maker["work.push"]({ manifest: manifestFile("publish-times-unselected.json", doc) });
  as(PUBLISHER);
  assert.deepEqual((await publisher["relay.pull"]()).ingested, [sent.id]);
  as(MAKER);
  const receipt = await maker["delivery.show"]({ id: sent.id });
  assert.deepEqual(receipt.summary.drafts.map(({ accountId }) => accountId), [bili.id]);
  assert.deepEqual(receipt.summary.schedule.map(({ cutId, ...row }) => row), [
    { cut: "方案筛选", platform: "tiktok-api", accountId: tiktok.id, account: "未选账号", handle: "@time-unselected",
      requestedAt, suggestedAt: null, result: "not_created", reason: "发布方案没有选中这个平台的账号" },
    { cut: "方案筛选", platform: "youtube", accountId: null, account: null,
      requestedAt, suggestedAt: null, result: "not_created", reason: "账号组里没有这个平台的账号" },
  ]);
  assert.match(formatDelivery(receipt, { showCuts: true }).join("\n"), /TikTok 未选账号 · 没生成平台稿.*发布方案没有选中/);
});

test("ACC-publish-at-07/09 复交排期以实际平台稿为准，逐账号覆盖方案和显式去向组合", async (t) => {
  const now = Date.parse("2027-01-04T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  as(MAKER);
  updateConfig({ relay: { url, push_token: PUSH } });
  as(PUBLISHER);
  updateConfig({ relay: { url, pull_token: PULL } });
  const group = store.addGroup({ name: "复交回报组合组" });
  store.addAccount({ platform: "bilibili", handle: "@times-matrix-b", groupId: group.id });
  const account = store.addAccount({ platform: "tiktok-api", handle: "@times-matrix-tk", displayName: "组合测试账号", groupId: group.id });
  await publisher["relay.pull"]();
  const plan = (selected) => store.setGroupPlan(group.id, [{
    kind: "video", language: "zh", platforms: selected ? ["bilibili", "tiktok"] : ["bilibili"],
  }]);
  const submit = async (doc) => {
    as(MAKER);
    const { id } = await maker["work.push"]({ manifest: manifestFile("publish-times-matrix.json", doc) });
    as(PUBLISHER);
    assert.deepEqual((await publisher["relay.pull"]()).ingested, [id]);
    as(MAKER);
    return maker["delivery.show"]({ id });
  };
  const findPublish = (workId, accountId) => core.open().prepare(
    "SELECT id, state, scheduled_at FROM publish WHERE work_id = ? AND account_id = ?",
  ).get(workId, accountId);

  // 写了 platforms 时，显式去向覆盖发布方案，仍然逐账号按实际稿件回报。
  const cases = [
    { priorState: "pending_confirm", selected: false, explicit: false, result: "kept" },
    { priorState: "queued", selected: true, explicit: false, result: "kept" },
    { priorState: "published", selected: false, explicit: true, result: "kept" },
    { priorState: "canceled", selected: true, explicit: true, result: "kept" },
    { priorState: null, selected: false, explicit: false, result: "not_created" },
    { priorState: null, selected: true, explicit: false, result: "on_time" },
    { priorState: null, selected: false, explicit: true, result: "on_time" },
    { priorState: null, selected: true, explicit: true, result: "on_time" },
  ];

  for (const [i, { priorState, selected, explicit, result }] of cases.entries()) {
    await t.test(`${priorState ?? "没有稿"} / ${selected ? "方案选中" : "方案未选"} / ${explicit ? "显式去向" : "按方案"}`, async () => {
      as(PUBLISHER);
      plan(Boolean(priorState));
      const doc = multiCutDelivery(`test/publish-times-matrix-${i}`, group.name, ["复交组合"]);
      const cut = doc.cuts[0];
      const initial = now + i * 864e5 + 3600e3;
      cut.publish_at = { tiktok: new Date(initial).toISOString() };
      const first = await submit(doc);
      as(PUBLISHER);
      const workId = first.summary.workId;
      const prior = findPublish(workId, account.id);
      assert.equal(Boolean(prior), Boolean(priorState));
      if (prior) {
        publisher["publish.edit"]({ publishId: prior.id, at: initial + 3600e3 });
        if (["queued", "published"].includes(priorState)) core.transitionPublish(prior.id, "queued");
        if (priorState === "published") {
          core.transitionPublish(prior.id, "auto_running");
          core.transitionPublish(prior.id, "published", { patch: { external_id: "matrix-history" } });
        }
        if (priorState === "canceled") core.transitionPublish(prior.id, "canceled", { patch: { scheduled_at: null } });
      }
      if (i === 0) store.pauseAccount(account.id, { until: now + 864e5, reason: "测试暂停" });
      const expectedPrior = findPublish(workId, account.id);
      assert.equal(expectedPrior?.state ?? null, priorState);
      plan(selected);
      const requestedAt = new Date(initial + 2 * 3600e3).toISOString();
      cut.publish_at.tiktok = requestedAt;
      if (explicit) cut.platforms = ["bilibili", "tiktok"];
      const receipt = await submit(doc);
      as(PUBLISHER);
      assert.equal(receipt.summary.workId, workId);
      const actual = findPublish(workId, account.id);
      if (prior) assert.deepEqual(actual, expectedPrior);
      else if (result === "on_time") assert.equal(actual.state, "pending_confirm");
      else assert.equal(actual, undefined);

      const item = receipt.summary.schedule.find((row) => row.accountId === account.id);
      assert.deepEqual(
        [item.cut, item.platform, item.account, item.handle, item.requestedAt, item.suggestedAt, item.result],
        ["复交组合", "tiktok-api", "组合测试账号", "@times-matrix-tk", requestedAt, actual?.scheduled_at ?? null, result],
      );
      assert.equal(receipt.summary.schedule.length, 1);
      if (result === "kept") {
        assert.match(item.reason, /这次指定的时间未采用/);
        if (actual.scheduled_at == null) assert.match(item.reason, /没有排期时间/);
      }
      if (result === "not_created") assert.match(item.reason, /发布方案没有选中/);
      if (priorState === "queued") core.transitionPublish(prior.id, "canceled");
    });
  }

  await t.test("同平台两账号分别报告已有稿和无稿", async () => {
    as(PUBLISHER);
    plan(true);
    const doc = multiCutDelivery("test/publish-times-matrix-mixed", group.name, ["同平台两账号"]);
    const requestedAt = new Date(now + 10 * 864e5).toISOString();
    doc.cuts[0].publish_at = { tiktok: requestedAt };
    const first = await submit(doc);
    as(PUBLISHER);
    const workId = first.summary.workId;
    const kept = findPublish(workId, account.id);
    const spare = store.addGroup({ name: "同平台后端临时组" });
    const other = store.addAccount({ platform: "tiktok", handle: "@times-matrix-tk-other", groupId: spare.id });
    // 兼容旧组可同时保留两个 TikTok 后端的账号。
    core.open().prepare("UPDATE account SET group_id = ? WHERE id = ?").run(group.id, other.id);
    plan(false);
    const proposed = new Date(Date.parse(requestedAt) + 3600e3).toISOString();
    doc.cuts[0].publish_at.tiktok = proposed;
    const next = await submit(doc);
    as(PUBLISHER);
    assert.deepEqual(findPublish(workId, account.id), kept);
    assert.equal(findPublish(workId, other.id), undefined);
    const byAccount = new Map(next.summary.schedule.map((row) => [row.accountId, row]));
    assert.equal(next.summary.schedule.length, 2);
    assert.deepEqual([byAccount.get(account.id).result, byAccount.get(account.id).suggestedAt], ["kept", kept.scheduled_at]);
    assert.deepEqual([byAccount.get(other.id).result, byAccount.get(other.id).suggestedAt], ["not_created", null]);
    assert.ok(next.summary.schedule.every((row) => row.requestedAt === proposed));

    store.removeAccount(account.id);
    plan(true);
    const afterRemoval = await submit(doc);
    as(PUBLISHER);
    assert.deepEqual({ ...findPublish(workId, account.id) }, { ...kept, state: "canceled" });
    const current = findPublish(workId, other.id);
    assert.equal(current.state, "pending_confirm");
    const history = afterRemoval.summary.schedule.find((row) => row.accountId === account.id);
    const fresh = afterRemoval.summary.schedule.find((row) => row.accountId === other.id);
    assert.deepEqual([history.account, history.result, history.suggestedAt], ["组合测试账号", "kept", kept.scheduled_at]);
    assert.deepEqual([fresh.result, fresh.suggestedAt], ["on_time", current.scheduled_at]);
    assert.equal(current.scheduled_at, Date.parse(proposed));
    assert.equal(afterRemoval.summary.schedule.length, 2);
  });
});

async function dismissalFixture(t) {
  const dataDir = mkdtempSync(join(ROOT, "dismiss-relay-"));
  const transfer = createRelayServer({ dataDir, pushToken: PUSH, pullToken: PULL, freeBytes: () => freeBytes });
  const url = `http://127.0.0.1:${await transfer.listen({ port: 0 })}`;
  t.after(() => transfer.close());
  const makerHome = mkdtempSync(join(ROOT, "dm-"));
  const publisherHome = mkdtempSync(join(ROOT, "dp-"));
  const group = "待处理测试组";
  const bytes = Buffer.from("测试拒收和重交");
  const file = {
    path: video(`${basename(dataDir)}.mp4`, bytes), size: bytes.length, sha256: sha(bytes), name: "test.mp4",
  };
  const manifest = goodDoc(`blob:${file.sha256}`);

  as(makerHome);
  core.migrate();
  updateConfig({ relay: { url, push_token: PUSH } });
  as(publisherHome);
  core.migrate();
  updateConfig({ relay: { url, pull_token: PULL } });

  return {
    url, dataDir, makerHome, publisherHome, group, bytes,
    submit: () => pushDelivery({ url, token: PUSH, group, manifest, files: [file] }),
    read: (id) => getDeliveryStatus({ url, token: PULL, id }),
    ready() {
      const { id: groupId } = store.addGroup({ name: group });
      store.addAccount({ platform: "bilibili", handle: "@dismiss", groupId });
    },
  };
}

test("ACC-relay-dismiss-01 单条核对清理已收和明确缺失，其他答复保留待处理", async (t) => {
  const f = await dismissalFixture(t);
  const receiver = mk();
  const cases = ["ingested", "missing", "absent-from-list", "network", "401", "500", "generic-404", "incomplete"];
  const ids = new Map();
  for (const mode of cases) ids.set(mode, (await f.submit()).id);
  await receiver["relay.pull"]();
  const before = new Map(receiver["relay.status"]().waiting.map((row) => [row.id, row]));
  assert.equal(before.size, cases.length);
  await reportState({ url: f.url, token: PULL, id: ids.get("ingested"), state: "ingested" });
  rmSync(join(f.dataDir, "deliveries", `${ids.get("missing")}.json`));
  const fetchNormally = globalThis.fetch;
  const probes = new Set();
  const byId = new Map([...ids].map(([mode, id]) => [id, mode]));
  globalThis.fetch = (input, init) => {
    const url = new URL(input);
    const id = url.pathname.match(/^\/v1\/deliveries\/(dl_[0-9a-f]+)$/)?.[1];
    if (url.origin !== f.url || !byId.has(id)) return fetchNormally(input, init);
    assert.equal(init.headers.authorization, `Bearer ${PULL}`);
    probes.add(id);
    const mode = byId.get(id);
    if (mode === "network") throw new Error("断网");
    if (mode === "401" || mode === "500") return Response.json({ error: "not_found", message: "没有这个投递" }, { status: Number(mode) });
    if (mode === "generic-404") return Response.json({ error: "not_found" }, { status: 404 });
    if (mode === "incomplete") return Response.json({ state: "ingested" });
    return fetchNormally(input, init);
  };
  try {
    assert.deepEqual((await listDeliveries({ url: f.url, token: PULL })).map(({ id }) => id), []);
    await receiver["relay.pull"]();
    assert.deepEqual(probes, new Set(ids.values()));
    const remaining = cases.slice(2).map((mode) => ids.get(mode));
    assert.deepEqual(new Set(receiver["relay.status"]().waiting.map((row) => row.id)), new Set(remaining));
    for (const row of receiver["relay.status"]().waiting) assert.deepEqual(row, before.get(row.id));
    assert.deepEqual(new Set(Object.keys(store.getRelayState().retries)), new Set(remaining));
    const events = core.open().prepare("SELECT payload_json FROM event WHERE type = 'relay.waiting_resolved'").all()
      .map(({ payload_json }) => JSON.parse(payload_json));
    assert.deepEqual(new Set(events.map(({ id, state }) => `${id}:${state}`)),
      new Set(["ingested", "missing"].map((state) => `${ids.get(state)}:${state}`)));
    await receiver["relay.pull"]();
    assert.equal(core.open().prepare("SELECT COUNT(*) AS count FROM event WHERE type = 'relay.waiting_resolved'").get().count, 2);
  } finally {
    globalThis.fetch = fetchNormally;
  }
});

test("ACC-relay-dismiss-02/03 CLI 与 HTTP 拒收幂等，断网重启补报，制作机可重交", async (t) => {
  const f = await dismissalFixture(t);
  const receiver = mk();
  const { id } = await f.submit();
  assert.throws(() => receiver["relay.dismiss"]({ id }), { code: "delivery_not_waiting" });
  await receiver["relay.pull"]();
  const db = core.open();
  db.exec(`CREATE TEMP TRIGGER reject_dismiss BEFORE UPDATE ON meta WHEN NEW.key = 'relay.state'
    BEGIN SELECT RAISE(ABORT, '不能保存'); END;`);
  try {
    assert.throws(() => receiver["relay.dismiss"]({ id }), /不能保存/);
  } finally {
    db.exec("DROP TRIGGER reject_dismiss");
  }
  assert.deepEqual(receiver["relay.status"]().waiting.map((row) => row.id), [id]);
  assert.equal((await f.read(id)).error_code, "delivery_group_missing");

  const fetchNormally = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    if (new URL(input).origin === f.url) throw new Error("断网");
    return fetchNormally(input, init);
  };
  const daemon = await startDaemon({ handlers: receiver, port: 0, runQueue: false, offline: true });
  try {
    const declined = JSON.parse(await cli("relay", "dismiss", id, "--json"));
    assert.equal(declined.errorCode, "publisher_declined");
    const path = findCommand("relay.dismiss").http.path.replace(":id", id);
    const response = await fetch(`http://127.0.0.1:${daemon.port}${path}`, { method: "POST" });
    assert.deepEqual(await response.json(), { ok: true, ...declined });
    assert.deepEqual(receiver["relay.status"]().waiting, []);
    await receiver["relay.pull"]().catch((err) => assert.equal(err.code, "unreachable"));
    assert.deepEqual(store.listWorks(), []);
  } finally {
    globalThis.fetch = fetchNormally;
    await daemon.close();
  }

  assert.equal((await f.read(id)).error_code, "delivery_group_missing");
  assert.deepEqual(await listDeliveries({ url: f.url, token: PULL }), []);
  core.close();
  const restarted = mk();
  assert.deepEqual(restarted["relay.status"]().waiting, []);
  f.ready();
  await restarted["relay.pull"]();
  assert.deepEqual(store.listWorks(), []);
  assert.equal((await f.read(id)).error_code, "publisher_declined");

  as(f.makerHome);
  const list = (await mk()["delivery.list"]()).deliveries.find((item) => item.id === id);
  for (const view of [list, await mk()["delivery.show"]({ id })]) {
    assert.equal(view.message, "发布机选了不收这一期");
    assert.equal(view.nextStep, "需要的话重新交一次");
  }
  const next = await f.submit();
  assert.notEqual(next.id, id);
  as(f.publisherHome);
  assert.deepEqual((await restarted["relay.pull"]()).ingested, [next.id]);
  assert.equal(store.listWorks().length, 1);
});

test("ACC-relay-dismiss-02 拒收回报发出时另一台已收下，以已收下为准", async (t) => {
  const f = await dismissalFixture(t);
  const receiver = mk();
  const { id } = await f.submit();
  await receiver["relay.pull"]();
  const fetchNormally = globalThis.fetch;
  let raced = false;
  globalThis.fetch = async (input, init) => {
    if (input === `${f.url}/v1/deliveries/${id}/state` && JSON.parse(init.body).errorCode === "publisher_declined") {
      raced = true;
      await reportState({ url: f.url, token: PULL, id, state: "ingested" });
    }
    return fetchNormally(input, init);
  };
  try {
    receiver["relay.dismiss"]({ id });
    await receiver["relay.pull"]();
  } finally {
    globalThis.fetch = fetchNormally;
  }
  assert.equal(raced, true);
  assert.equal((await f.read(id)).state, "ingested");
  assert.deepEqual(store.getRelayState().declined[id].pending, []);
  assert.deepEqual(receiver["relay.status"]().waiting, []);
  assert.deepEqual(store.listWorks(), []);
});

test("ACC-relay-dismiss-02 直连已等待时拒收，阻止同时下载的中转入库且不向中转回报失败", { timeout: 10_000 }, async (t) => {
  const f = await dismissalFixture(t);
  const device = { deviceId: "01ARZ3NDEKTSV4RRFFQ69G5FAX", accountId: "01ARZ3NDEKTSV4RRFFQ69G5FAV" };
  let inbox;
  const receiver = createCoreHandlers({
    adapters, offline: true, inbox: () => inbox,
    machineRelay: () => ({ url: f.url, accountId: device.accountId, token: PULL, role: "executor" }),
  });
  const stateDir = join(f.publisherHome, "state");
  inbox = createPublisherInbox({
    stateDir, identity: () => device, interfaces: () => ({}), refresh: async () => true,
    snapshot: receiver.inboxGroupSnapshot, pull: receiver.pullInbox,
    preventSleep: () => () => {},
    createRelay: (options) => createRelayServer({ ...options, freeBytes: () => freeBytes }),
  });
  t.after(() => inbox.close());
  await inbox.start();
  await inbox.pendingPull();

  const row = await f.submit();
  const queued = Promise.withResolvers();
  const continueDownload = Promise.withResolvers();
  const cloudPosts = [];
  let missedDirectReports = 0;
  const fetchNormally = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    if (url.origin === f.url && url.pathname.startsWith("/v1/blobs/") && init.method === "GET") {
      queued.resolve();
      await continueDownload.promise;
    }
    if (url.origin === f.url && url.pathname.endsWith("/state")) cloudPosts.push(JSON.parse(init.body));
    if (url.origin !== f.url && url.pathname.endsWith("/state")
      && JSON.parse(init.body).errorCode === "publisher_declined" && missedDirectReports < 3) {
      missedDirectReports++;
      throw new Error("收件服务暂时连不上");
    }
    return fetchNormally(input, init);
  };
  const pulling = receiver["relay.pull"]();
  try {
    await queued.promise;
    const pointer = JSON.parse(readFileSync(join(stateDir, "inbox.json"), "utf8"));
    const directUrl = `http://127.0.0.1:${pointer.port}`;
    const token = async ({ method, path }) => {
      const timestamp = Date.now();
      const sig = createHmac("sha256", Buffer.from(pointer.inboxKey, "base64url"))
        .update(`${method}\n${path}\n${timestamp}`).digest("hex");
      return { authorization: `Hifabu-Inbox v=1, device=${pointer.deviceId}, kid=${pointer.kid}, ts=${timestamp}, sig=${sig}` };
    };
    const { id, group, manifest, blobs: [blob] } = row;
    const path = video("dismiss-direct-test.mp4", f.bytes);
    await pushDelivery({ url: directUrl, token, id, group, manifest, files: [{ ...blob, path }] });
    await inbox.pendingPull();
    assert.deepEqual(receiver["relay.status"]().waiting.map((entry) => [entry.id, entry.route]), [[id, "direct"]]);

    f.ready();
    receiver["relay.dismiss"]({ id });
    assert.ok(!receiver["relay.status"]().round.items.some((item) => item.id === id));
    await inbox.pendingPull();
    assert.equal((await getDeliveryStatus({ url: directUrl, token, id })).error_code, "delivery_group_missing");
    for (let i = 0; i < 3; i++) {
      await inbox.beat();
      await inbox.pendingPull();
    }
    assert.equal(missedDirectReports, 3);
    assert.equal((await getDeliveryStatus({ url: directUrl, token, id })).error_code, "publisher_declined");
    assert.deepEqual(receiver["relay.status"]().waiting, []);
  } finally {
    continueDownload.resolve();
    await pulling;
    globalThis.fetch = fetchNormally;
  }
  assert.deepEqual(store.listWorks(), []);
  assert.ok(cloudPosts.every(({ state }) => state !== "failed" && state !== "ingested"));
  assert.notEqual((await f.read(row.id)).state, "failed");
  await receiver["relay.pull"]();
  assert.deepEqual(store.listWorks(), []);
  assert.deepEqual(receiver["relay.status"]().waiting, []);
});
