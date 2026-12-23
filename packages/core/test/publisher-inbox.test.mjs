import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { createRelayServer, getDeliveryStatus } from "../../relay/src/index.mjs";
import { createPublisherInbox, tailscaleAddresses } from "../src/publisher-inbox.mjs";

const DAY = 24 * 3600e3;
const DEVICE = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
const ACCOUNT = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const SECOND_DEVICE = "01ARZ3NDEKTSV4RRFFQ69G5FAZ";
const SECOND_ACCOUNT = "01ARZ3NDEKTSV4RRFFQ69G5FAY";
const TAILSCALE = [{ address: "100.71.2.3" }, { address: "fd7a:115c:a1e0::7" }];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const read = (file) => JSON.parse(readFileSync(file, "utf8"));

const directories = [];
after(() => {
  for (const directory of directories) rmSync(directory, { force: true, recursive: true });
});

function localDir() {
  const dir = mkdtempSync(join(tmpdir(), "vk-direct-"));
  directories.push(dir);
  return dir;
}

async function until(check) {
  const deadline = performance.now() + 4900;
  while (performance.now() < deadline) {
    const value = await check();
    if (value) return value;
    await wait(20);
  }
  assert.fail("收件状态没有在 5 秒内更新");
}

async function send(pointer, method, path, body, at = Date.now()) {
  const sig = createHmac("sha256", Buffer.from(pointer.inboxKey, "base64url"))
    .update(`${method}\n${path}\n${at}`).digest("hex");
  return fetch(`http://127.0.0.1:${pointer.port}${path}`, {
    method, body, headers: { authorization: `Hifabu-Inbox v=1, device=${pointer.deviceId}, kid=${pointer.kid}, ts=${at}, sig=${sig}` },
  });
}

test("ACC-direct-03 只探测成对的 Tailscale 地址，每隔一拍补开，空闲时指针和登记都不重写", async (t) => {
  const stateDir = localDir();
  let time = Date.now();
  let addresses = { utun0: [TAILSCALE[0]], en0: TAILSCALE };
  let probes = 0;
  let reject = true;
  let refreshAt = Infinity;
  const registrations = [];
  const bound = new Set();
  const inbox = createPublisherInbox({
    stateDir, platform: "darwin", now: () => time, jitter: () => 0.5,
    interfaces: () => { ++probes; return addresses; },
    identity: () => ({ deviceId: DEVICE, accountId: ACCOUNT, refreshAt }),
    snapshot: () => ({ device: { id: DEVICE, name: "发布机" }, groups: [], reportedAt: time }),
    refresh: async (registration) => {
      registrations.push(registration);
      if (refreshAt <= time) refreshAt = time + 3600e3;
      if (reject) throw Object.assign(new Error("断网"), { code: "cloud_unavailable" });
      return true;
    },
    createRelay(options) {
      const relay = createRelayServer({ ...options, freeBytes: () => 5 * 1024 ** 3 });
      return { ...relay, async listenAddress(ip) { bound.add(ip); }, unlistenAddress(ip) { bound.delete(ip); } };
    },
    preventSleep: () => () => {},
    pull: async () => {},
  });
  t.after(() => inbox.close());
  await inbox.start();
  assert.deepEqual(inbox.status().addresses, ["127.0.0.1"]);
  assert.equal(registrations.length, 1);
  assert.equal(inbox.status().lastRegistration.ok, false);
  const file = join(stateDir, "inbox.json");
  const original = statSync(file);
  if (process.platform !== "win32") {
    assert.equal(original.mode & 0o777, 0o600);
    assert.equal(statSync(join(stateDir, "inbox-publisher.json")).mode & 0o777, 0o600);
  }
  const key = read(file);
  assert.equal(probes, 1);
  time += 29_999;
  await inbox.beat();
  assert.equal(registrations.length, 1);
  const video = "断网仍能收件";
  assert.equal((await send(key, "PUT", `/v1/blobs/${sha256(video)}?total=${Buffer.byteLength(video)}`, video, time)).status, 201);
  time += 1;
  await inbox.beat();
  assert.equal(probes, 2);
  assert.equal(registrations.length, 2);
  reject = false;
  time += 59_999;
  await inbox.beat();
  assert.equal(registrations.length, 2);
  time += 1;
  await inbox.beat();
  assert.equal(registrations.length, 3);
  assert.equal(inbox.status().lastRegistration.ok, true);
  addresses = { utun0: TAILSCALE };
  time += 30_000;
  await inbox.beat();
  assert.deepEqual([...bound], []);
  time += 30_000;
  await inbox.beat();
  assert.deepEqual([...bound], TAILSCALE.map(({ address }) => address));
  assert.deepEqual(registrations.at(-1).inbox.addresses, [...bound]);
  const afterChange = registrations.length;
  const registeredState = statSync(join(stateDir, "inbox-publisher.json")).ino;
  time += 30_000;
  await inbox.beat();
  time += 30_000;
  await inbox.beat();
  assert.equal(registrations.length, afterChange);
  assert.equal(statSync(file).ino, original.ino);
  assert.equal(statSync(join(stateDir, "inbox-publisher.json")).ino, registeredState);
  assert.equal(inbox.status().receivedBytes, Buffer.byteLength(video));
  addresses = {};
  await inbox.beat();
  await inbox.beat();
  assert.deepEqual([...bound], []);
  assert.deepEqual(registrations.at(-1).inbox.addresses, []);
  const beforeRefresh = registrations.length;
  refreshAt = time;
  reject = true;
  await inbox.beat();
  assert.equal(registrations.length, beforeRefresh + 1);
  reject = false;
  time += 30_000;
  await inbox.beat();
  assert.equal(registrations.length, beforeRefresh + 2, "刷新已延长登录有效期时仍按退避重试登记");
  assert.deepEqual(tailscaleAddresses({ tailscale0: TAILSCALE }, "linux"), TAILSCALE.map(({ address }) => address));
  assert.deepEqual(tailscaleAddresses({ tun0: TAILSCALE }, "linux"), []);
});

test("ACC-direct-06 Windows 只认名字匹配且有成对地址的 Tailscale 网卡", () => {
  const expected = TAILSCALE.map(({ address }) => address);
  assert.deepEqual(tailscaleAddresses({ Tailscale: TAILSCALE }, "win32"), expected);
  assert.deepEqual(tailscaleAddresses({ "tAiLsCaLe 2": TAILSCALE }, "win32"), expected);
  assert.deepEqual(tailscaleAddresses({
    Tailscale: [TAILSCALE[0]],
    "Tailscale 2": [TAILSCALE[1]],
    "vEthernet (WSL)": TAILSCALE,
    Mihomo: TAILSCALE,
    WLAN: TAILSCALE,
  }, "win32"), []);
  assert.deepEqual(tailscaleAddresses({
    Tailscale: [{ address: "100.128.2.3" }, TAILSCALE[1]],
    "Tailscale 2": [TAILSCALE[0], { address: "fd7a:115c:a1e1::7" }],
  }, "win32"), []);
});

test("ACC-direct-06 Windows 心跳按网卡变化补开和关闭监听，并重新登记", async (t) => {
  let interfaces = { Mihomo: TAILSCALE };
  const expected = TAILSCALE.map(({ address }) => address);
  const registrations = [];
  const opened = [];
  const closed = [];
  const inbox = createPublisherInbox({
    stateDir: localDir(), platform: "win32", interfaces: () => interfaces,
    identity: () => ({ deviceId: DEVICE, accountId: ACCOUNT, refreshAt: Infinity }),
    snapshot: () => ({ device: { id: DEVICE, name: "发布机" }, groups: [], reportedAt: Date.now() }),
    refresh: async ({ inbox: registration }) => {
      registrations.push(registration);
      return true;
    },
    createRelay(options) {
      const relay = createRelayServer({ ...options, freeBytes: () => 5 * 1024 ** 3 });
      return {
        ...relay,
        async listenAddress(address, port) { opened.push({ address, port }); },
        unlistenAddress(address) { closed.push(address); },
      };
    },
    preventSleep: () => () => {},
    pull: async () => {},
  });
  t.after(() => inbox.close());

  await inbox.start();
  const { port } = inbox.status();
  assert.ok(port > 0);
  assert.deepEqual(inbox.status().addresses, ["127.0.0.1"]);
  assert.deepEqual(opened, []);
  assert.deepEqual(registrations.map(({ addresses }) => addresses), [[]]);

  interfaces = { ...interfaces, Tailscale: TAILSCALE };
  await inbox.beat();
  assert.deepEqual(opened, []);
  await inbox.beat();
  assert.deepEqual(opened, expected.map((address) => ({ address, port })));
  assert.deepEqual(inbox.status().addresses, ["127.0.0.1", ...expected]);
  assert.deepEqual(registrations.map(({ addresses }) => addresses), [[], expected]);

  interfaces = { Mihomo: TAILSCALE };
  await inbox.beat();
  assert.deepEqual(closed, []);
  await inbox.beat();
  assert.deepEqual(closed, expected);
  assert.deepEqual(inbox.status().addresses, ["127.0.0.1"]);
  assert.deepEqual(registrations.map(({ addresses }) => addresses), [[], expected, []]);
});

test("ACC-direct-03 / ACC-win-01：端口和钥匙跨重启保留，上传续传，钥匙到期才轮换，另一账号隔离", async (t) => {
  const stateDir = localDir();
  const secondDir = localDir();
  let now = Date.now();
  const fixture = (dir, accountId, deviceId) => createPublisherInbox({
    stateDir: dir, identity: () => ({ accountId, deviceId, refreshAt: Infinity }), now: () => now,
    interfaces: () => ({}), refresh: async () => true, pull: async () => {},
    snapshot: () => ({ device: { id: deviceId, name: "发布机" }, reportedAt: now, groups: [] }),
    createRelay: (options) => createRelayServer({ ...options, freeBytes: () => 5 * 1024 ** 3 }),
    preventSleep: () => () => {},
  });
  let first = fixture(stateDir, ACCOUNT, DEVICE);
  const second = fixture(secondDir, SECOND_ACCOUNT, SECOND_DEVICE);
  t.after(async () => { await first.close(); await second.close(); });
  await first.start();
  await second.start();
  const pointerFile = join(stateDir, "inbox.json");
  const keyFile = join(stateDir, "inbox-publisher.json");
  const original = read(pointerFile);
  const originalKey = read(keyFile).keys.inboxKey;
  const another = read(join(secondDir, "inbox.json"));
  assert.notEqual(original.port, another.port);
  const data = "firstsecond";
  const path = `/v1/blobs/${sha256(data)}`;
  assert.equal((await send({ ...original, port: another.port }, "GET", `${path}/status`, undefined, now)).status, 401);
  assert.equal(second.status().lastRejected.error_code, "unauthorized");
  assert.equal((await send(original, "PUT", `${path}?total=${data.length}`, data.slice(0, 5), now)).status, 202);
  await first.close();
  assert.equal(existsSync(pointerFile), false);
  first = fixture(stateDir, ACCOUNT, DEVICE);
  await first.start();
  const restarted = read(pointerFile);
  assert.deepEqual(restarted, original);
  assert.equal(read(keyFile).keys.inboxKey, originalKey);
  const partial = await send(restarted, "GET", `${path}/status`, undefined, now);
  assert.deepEqual(await partial.json(), { received: 5, complete: false });
  assert.equal((await send(restarted, "PUT", `${path}?total=${data.length}&offset=5`, data.slice(5), now)).status, 201);
  now += 30 * DAY;
  await first.beat();
  const rotated = read(pointerFile);
  assert.notEqual(rotated.kid, restarted.kid);
  assert.equal((await send(restarted, "GET", `${path}/status`, undefined, now)).status, 200);
  now += DAY;
  await first.beat();
  assert.equal((await send(restarted, "GET", `${path}/status`, undefined, now)).status, 401);
  assert.equal((await send(rotated, "GET", `${path}/status`, undefined, now)).status, 200);
});

test("ACC-direct-03 直接交来的清单立即入库，中转同一期只补回报，24 小时后清理收件来源", async (t) => {
  const state = localDir();
  const previousHome = process.env.HIFABU_HOME;
  process.env.HIFABU_HOME = state;
  let now = Date.now();
  let holds = 0;
  const core = await import("../src/index.mjs");
  const store = await import("../src/store.mjs");
  const { createCoreHandlers } = await import("../src/handlers.mjs");
  const { startDaemon } = await import("../src/daemon.mjs");
  core.migrate();
  const group = store.addGroup({ name: "主号组" });
  store.addAccount({ platform: "bilibili", handle: "@b", groupId: group.id });
  const relay = createRelayServer({ dataDir: join(state, "relay"), pushToken: "push", pullToken: "pull", freeBytes: () => 5 * 1024 ** 3 });
  const url = `http://127.0.0.1:${await relay.listen()}`;
  let inbox;
  const handlers = createCoreHandlers({ offline: true, inbox: () => inbox,
    machineRelay: () => ({ accountId: ACCOUNT, role: "executor", url, token: "pull" }),
    adapters: [{ platform: "bilibili", adapter: { ready: () => null } }],
  });
  inbox = createPublisherInbox({
    stateDir: core.paths().state, identity: () => ({ accountId: ACCOUNT, deviceId: DEVICE, refreshAt: Infinity }),
    interfaces: () => ({}), now: () => now, refresh: async () => true,
    snapshot: handlers.inboxGroupSnapshot, pull: handlers.pullInbox,
    createRelay: (options) => createRelayServer({ ...options, freeBytes: () => 5 * 1024 ** 3 }),
    preventSleep: () => { holds += 1; return () => { holds -= 1; }; },
  });
  let daemon;
  t.after(async () => {
    await daemon?.close();
    await inbox.close();
    await relay.close();
    core.close();
    if (previousHome === undefined) delete process.env.HIFABU_HOME;
    else process.env.HIFABU_HOME = previousHome;
  });
  daemon = await startDaemon({ handlers, inbox, offline: true, runQueue: false, port: 0, socketPath: join(state, "vk.sock") });
  const info = await fetch(`http://127.0.0.1:${daemon.port}/api/inbox`).then((r) => r.json());
  assert.equal(info.receiving, true);
  assert.notEqual(info.port, daemon.port);
  const pointer = read(join(core.paths().state, "inbox.json"));
  const video = "成片";
  const sha = sha256(video);
  const blob = { sha256: sha, name: "test.mp4", size: Buffer.byteLength(video) };
  const id = "dl_777777777777";
  const delivery = {
    id, group: group.name, blobs: [blob], manifest: { title: "直交测试", from: { client: "Hifabu", device: "制作电脑" },
      cuts: [{ title: "长片", copy: { bilibili: { title: "B站标题", body: "B站正文" } }, versions: [{ language: "zh", asset: `blob:${sha}` }] }] },
  };
  assert.equal((await send(pointer, "PUT", `/v1/blobs/${sha}?total=${blob.size}`, video, now)).status, 201);
  assert.equal((await send(pointer, "POST", "/v1/deliveries", JSON.stringify(delivery), now)).status, 201);
  await until(async () => {
    const res = await send(pointer, "GET", `/v1/deliveries/${id}`, undefined, now);
    return (await res.json()).state === "ingested";
  });
  const [work] = store.listWorks();
  assert.equal(handlers["work.show"]({ workId: work.id }).work.latestDirectDelivery.fromMaker, "制作电脑");
  const publishes = store.listPublishes({ workId: work.id });
  assert.deepEqual(publishes.map(({ state: publishState }) => publishState), ["pending_confirm"]);
  assert.equal(holds, 0);
  const source = join(core.paths().state, "inbox-relay", ACCOUNT, "blobs", sha);
  assert.equal(existsSync(source), true);
  const uploaded = await fetch(`${url}/v1/blobs/${sha}?total=${blob.size}`, { method: "PUT", body: video, headers: { authorization: "Bearer push" } });
  assert.equal(uploaded.status, 201);
  const mirrored = await fetch(`${url}/v1/deliveries`, {
    method: "POST", body: JSON.stringify(delivery), headers: { authorization: "Bearer push" },
  });
  assert.equal(mirrored.status, 201);
  const pulled = await handlers["relay.pull"]();
  assert.deepEqual(pulled.skipped, [id]);
  assert.equal((await getDeliveryStatus({ url, token: "push", id })).state, "ingested");
  assert.equal(store.listWorks().length, 1);
  now += DAY;
  await inbox.beat();
  assert.equal(existsSync(source), false);
  assert.equal(existsSync(store.showWork(work.id).asset), true);
});
