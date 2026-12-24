import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createPublisherInbox } from "../../core/src/publisher-inbox.mjs";
import { createRelayServer } from "../../relay/src/server.mjs";
import { createMakerInbox, directRetryDelay } from "../src/maker-inbox.mjs";
import { localFixture } from "../../../test/plugin/transport-fixture.mjs";

const exec = promisify(execFile);
const source = fileURLToPath(new URL("../src/maker.mjs", import.meta.url));
const bundle = fileURLToPath(new URL("../../../plugins/hifabu/lib/hifabu.mjs", import.meta.url));
const accountId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const deviceId = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
const group = "作品组";
const name = "剪辑室发布机";
const secret = () => randomBytes(32).toString("base64url");
const humanDiagnostics = /Tailscale|地址|端口|HTTP|钥匙|Hifabu-Inbox/i;
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const save = (path, value) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });

const directories = [];
after(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
});

function temp() {
  const directory = mkdtempSync(join(tmpdir(), "maker-inbox-"));
  directories.push(directory);
  return directory;
}

async function eventually(probe) {
  const deadline = performance.now() + 8000;
  while (performance.now() < deadline) {
    const result = await probe();
    if (result) return result;
    await wait(30);
  }
  assert.fail("制作机交付状态未按时更新");
}

function makeManifest(directory, number) {
  const video = `video-${number}`;
  const name = `video-${number}.mp4`;
  const manifest = join(directory, `manifest-${number}.json`);
  writeFileSync(join(directory, name), video);
  save(manifest, { schema: "hifabu.delivery/1", work: { key: `inbox/${number}`, title: `第 ${number} 期` },
    target: { group },
    cuts: [{ title: "成片", video: { name, size: Buffer.byteLength(video), sha256: createHash("sha256").update(video).digest("hex") } }],
  });
  return manifest;
}

const snapshot = (id = deviceId, machine = name, target = group) =>
  ({ device: { id, name: machine }, groups: [{ name: target, accounts: [] }], reportedAt: Date.now(), features: ["direct-inbox"] });
const publisherCache = (dataDir) => join(dataDir, `inbox-${accountId}-publishers.json`);

function makerCommand(dataDir, home, { offline = false, preload } = {}) {
  return async (entry, ...args) => {
    const env = { ...process.env, HIFABU_HOME: home,
      ...(preload && { NODE_OPTIONS: [process.env.NODE_OPTIONS, "--import=" + pathToFileURL(preload)].filter(Boolean).join(" ") }) };
    delete env.HIFABU_DEVICE_TOKEN;
    const words = [entry, "--data", dataDir, ...(offline ? ["--offline"] : []), ...args];
    try {
      return JSON.parse((await exec(process.execPath, words, { env, timeout: 15_000 })).stdout);
    } catch (err) {
      assert.fail(err.stdout || err.stderr || err.message);
    }
  };
}

function observeWorker(dataDir, t) {
  const lock = join(dataDir, "uploader.lock");
  t.after(() => {
    if (!existsSync(lock)) return;
    const pid = Number(readFileSync(lock, "utf8"));
    try { if (pid > 0) process.kill(pid, "SIGTERM"); } catch (err) { if (err.code !== "ESRCH") throw err; }
  });
  return (id) => {
    const file = join(dataDir, "queue", `${id}.json`);
    return existsSync(file) ? read(file) : null;
  };
}

test("ACC-direct-04: same computer, disconnected account service, five minute clock skew and cached receipt", async (t) => {
  const directory = temp();
  const dataDir = join(directory, "maker");
  const stateDir = join(directory, ".local", "state", "versekit");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const record = observeWorker(dataDir, t);
  save(join(dataDir, "device.json"), { origin: "http://127.0.0.1:1", refreshToken: secret(), email: "maker@example.test",
    role: "maker", accountId, relayEnabled: false, relayUrl: null });
  const oldHome = process.env.HIFABU_HOME;
  process.env.HIFABU_HOME = directory;
  t.after(() => { if (oldHome === undefined) delete process.env.HIFABU_HOME; else process.env.HIFABU_HOME = oldHome; });
  const { close, migrate } = await import("../../core/src/index.mjs");
  const store = await import("../../core/src/store.mjs");
  const { createCoreHandlers } = await import("../../core/src/handlers.mjs");
  migrate();
  const accountGroup = store.addGroup({ name: group });
  store.addAccount({ platform: "bilibili", handle: "@b", groupId: accountGroup.id });
  let inbox;
  const handlers = createCoreHandlers({ offline: true, inbox: () => inbox, adapters: [{ platform: "bilibili", adapter: { ready: () => null } }] });
  inbox = createPublisherInbox({
    stateDir, identity: () => ({ accountId, deviceId, refreshAt: Infinity }), interfaces: () => ({}),
    now: () => Date.now() + 300_000, refresh: async () => true,
    snapshot: (id) => ({ ...handlers.inboxGroupSnapshot(id), device: { id, name } }),
    pull: handlers.pullInbox, createRelay: (options) => createRelayServer({ ...options, freeBytes: () => 5 * 1024 ** 3 }),
    preventSleep: () => () => {},
  });
  t.after(async () => {
    try { await inbox.close(); }
    finally { close(); }
  });
  await inbox.start();

  const run = makerCommand(dataDir, directory, { offline: true });
  for (const [index, entry] of [bundle, source].entries()) {
    const manifest = makeManifest(directory, index + 1);
    const preview = await run(entry, "work", "push", manifest, "--dry-run");
    assert.equal(preview.route, "direct");
    assert.equal(preview.publisherName, name);
    const submitted = await run(entry, "work", "push", manifest);
    const receipt = await eventually(() => {
      const current = record(submitted.id);
      assert.equal(current?.failure, undefined, JSON.stringify(current?.failure));
      assert.ok(!current?.job?.errorCode, JSON.stringify({ code: current?.job?.errorCode, reason: current?.job?.reason }));
      return current?.receipt;
    });
    assert.equal(receipt.publisherId, deviceId);
    const delivered = await eventually(async () => {
      const view = await run(entry, "delivery", "show", submitted.id);
      return view.state === "awaiting_confirmation" && view;
    });
    assert.match(delivered.message, new RegExp(`已经直接交到${name}`));
    assert.doesNotMatch(delivered.message, humanDiagnostics);
  }
  assert.deepEqual(store.listPublishes().map(({ state }) => state), ["pending_confirm", "pending_confirm"]);
  const list = await run(bundle, "delivery", "list");
  assert.equal(list.deliveries.length, 2);
  const details = await run(bundle, "status", "--details");
  assert.equal(details.details.selected.kind, "local");
  assert.equal(details.details.attempts.length, 1);
  assert.doesNotMatch(JSON.stringify(details), /127\.0\.0\.1|inboxKey|"port"|"address"/);
  await inbox.close();
  const remembered = await run(bundle, "delivery", "show", list.deliveries[0].id);
  assert.equal(remembered.state, "awaiting_confirmation");
  assert.match(remembered.message, /发布机现在连不上，连上后再看/);
});

test("ACC-direct-04: staggered probes, group and recency priority, cached route, proof failure and renewed registration", async (t) => {
  const dataDir = temp();
  const first = { v: 1, port: 9982, kid: "initial", inboxKey: secret(), addresses: ["100.64.0.2", "fd7a:115c:a1e0::2", "100.64.0.3"] };
  const second = { ...first, kid: "renewed", inboxKey: secret() };
  let active = first;
  let registered = first;
  let reads = 0;
  let wrongProof = false;
  let time = Date.now();
  const probes = [];
  let signed = 0;
  const cfg = { accountId, async listInboxes() {
    reads++;
    return [
      { deviceId: "other-group", name: "别组", lastSeenAt: 500, inbox: first, groupSnapshot: snapshot("other-group", "别组", "其他组") },
      { deviceId: "older", name: "旧电脑", lastSeenAt: 100, inbox: first, groupSnapshot: snapshot("older", "旧电脑") },
      { deviceId, name, lastSeenAt: 200, inbox: registered, groupSnapshot: snapshot() },
    ];
  } };
  t.mock.method(globalThis, "fetch", async (input, { signal, headers } = {}) => {
    const url = new URL(input);
    if (url.pathname === "/v1/group-snapshot") {
      signed++;
      assert.match(headers.authorization, new RegExp(`device=${deviceId}, kid=${active.kid},`));
      return Response.json({ snapshot: snapshot() });
    }
    probes.push({ host: url.hostname, at: performance.now(), kid: url.searchParams.get("kid") });
    assert.equal(url.pathname, "/v1/ping");
    if (url.searchParams.get("kid") !== active.kid) return Response.json({ error: "key_changed" }, { status: 401 });
    if (url.hostname === "100.64.0.2") await wait(15_000, undefined, { signal });
    const proof = createHmac("sha256", Buffer.from(active.inboxKey, "base64url"))
      .update("hifabu-inbox-proof\n" + url.searchParams.get("nonce")).digest("hex");
    return Response.json({ deviceId, kid: active.kid, proof: wrongProof ? "0".repeat(64) : proof, now: Date.now() });
  });
  const inbox = createMakerInbox({ dataDir, pointerPath: join(dataDir, "missing"), saveJson: save, interfaces: () => ({}), now: () => time });

  assert.equal((await inbox.select(cfg, { group })).route.deviceId, deviceId);
  assert.deepEqual(probes.map(({ host }) => host), ["100.64.0.2", "[fd7a:115c:a1e0::2]"]);
  assert.ok(probes[1].at - probes[0].at >= 225);
  assert.equal(reads, 1);
  probes.length = 0;
  assert.equal((await inbox.select(cfg, { group })).route.address, "fd7a:115c:a1e0::2");
  assert.equal(probes.length, 1);
  assert.equal(reads, 1);

  active = second;
  registered = second;
  assert.equal((await inbox.select(cfg, { group })).route.kid, second.kid);
  assert.equal(reads, 2);
  assert.equal(probes.some(({ kid }) => kid === first.kid), true);
  const before = signed;
  wrongProof = true;
  assert.equal((await inbox.select(cfg, { group, deviceId })).route, undefined);
  assert.equal(reads, 3);
  assert.equal(signed, before, "proof failure never sends an authenticated request");
  time += 3600_001;
  wrongProof = false;
  await inbox.select(cfg, { group: "缺失的组" });
  assert.equal(reads, 4);
});

test("ACC-direct-08: a fresh roster miss refreshes once, even for a pinned publisher, and offline never lists", async () => {
  const dataDir = temp();
  const registration = { v: 1, port: 9982, kid: "initial", inboxKey: secret(), addresses: ["100.64.0.2"] };
  const other = { deviceId: "other", name: "另一台", inbox: registration, groupSnapshot: snapshot("other", "另一台", "其他组") };
  const at = Date.now();
  let reads = 0;
  let roster = [other];
  const cfg = { accountId, async listInboxes() { reads++; return roster; } };
  const options = { dataDir, pointerPath: join(dataDir, "missing"), saveJson: save, now: () => at, interfaces: () => ({}),
    fetchImpl: async () => new Response(null, { status: 401 }) };
  const inbox = createMakerInbox(options);
  save(publisherCache(dataDir), { at, available: true, publishers: [other] });
  assert.deepEqual(await inbox.select(cfg, { group }), { name: undefined, refreshed: true, hasPublisherDirectory: true });
  assert.equal(reads, 1);
  assert.deepEqual(inbox.details(cfg).attempts, []);

  roster = [other, { deviceId, name, inbox: registration, groupSnapshot: snapshot() }];
  assert.equal((await inbox.select(cfg, { deviceId })).route, undefined);
  assert.equal(reads, 2, "a 401 after refreshing for a pinned device miss must not refresh again");
  assert.deepEqual(inbox.details(cfg).attempts.map(({ deviceId, result }) => [deviceId, result]), [[deviceId, "inbox_unauthorized"]]);

  const offline = createMakerInbox({ ...options, offline: true });
  assert.equal((await offline.select(cfg, { group: "缺失的组", refresh: true })).route, undefined);
  assert.equal(reads, 2);
  assert.deepEqual(offline.details(cfg).attempts, []);
});

test("ACC-direct-08: only a registered local interface enables loopback, and loopback must prove its identity", async () => {
  const dataDir = temp();
  const address = "fd7a:115c:a1e0::2";
  const registration = { v: 1, port: 9982, kid: "initial", inboxKey: secret(), addresses: [address] };
  const publisher = { deviceId, name, inbox: registration, groupSnapshot: snapshot() };
  const cfg = { accountId, listInboxes: async () => [publisher] };
  const pings = [];
  let answeringDevice = deviceId;
  let localInterface = "fd7a:115c:a1e0::3";
  let remoteReachable = true;
  const inbox = createMakerInbox({ dataDir, pointerPath: join(dataDir, "missing"), saveJson: save,
    interfaces: () => ({ fixture: [{ address: localInterface }] }),
    async fetchImpl(input) {
      const url = new URL(input);
      assert.equal(url.port, String(registration.port));
      pings.push(url.hostname);
      if (url.hostname !== "127.0.0.1" && !remoteReachable) throw new Error("unreachable");
      const proof = createHmac("sha256", Buffer.from(registration.inboxKey, "base64url"))
        .update("hifabu-inbox-proof\n" + url.searchParams.get("nonce")).digest("hex");
      return Response.json({ deviceId: answeringDevice, kid: registration.kid, proof, now: Date.now() });
    },
  });
  assert.equal((await inbox.select(cfg)).route.address, address);
  assert.deepEqual(pings.splice(0), [`[${address}]`]);
  localInterface = "fd7a:115c:a1e0:0:0:0:0:2";
  remoteReachable = false;
  const selection = await inbox.select(cfg);
  assert.equal(selection.route.address, "127.0.0.1");
  assert.equal(selection.route.connection.url, "http://127.0.0.1:9982");
  assert.deepEqual(pings.splice(0), ["127.0.0.1"]);

  answeringDevice = "other";
  assert.equal((await inbox.select(cfg)).route, undefined, "a different publisher must never receive a delivery connection");
  assert.deepEqual(pings.splice(0), ["127.0.0.1", `[${address}]`]);
  assert.equal(inbox.details(cfg).attempts[0].result, "inbox_identity_mismatch");

  localInterface = "fd7a:115c:a1e0::3";
  assert.equal((await inbox.select(cfg)).route, undefined);
  assert.deepEqual(pings, [`[${address}]`]);
});

test("ACC-direct-04: the local probe times out after 500 ms before trying the publisher list", async () => {
  const dataDir = temp();
  const pointerPath = join(dataDir, "inbox.json");
  save(pointerPath, { v: 1, port: 9981, kid: "local", inboxKey: secret(), deviceId, accountId, pid: process.pid });
  const inbox = createMakerInbox({
    dataDir, pointerPath, saveJson: save, pidAlive: () => true,
    fetchImpl: async (_url, { signal }) => wait(15_000, undefined, { signal }),
  });
  let listed = false;
  const cfg = { accountId, listInboxes() { listed = true; return []; } };
  assert.equal((await inbox.select(cfg, { group })).route, undefined);
  assert.equal(listed, true);
  const [attempt] = inbox.details(cfg).attempts;
  assert.equal(attempt.kind, "local");
  assert.ok(attempt.elapsedMs >= 450 && attempt.elapsedMs < 2000, attempt.elapsedMs);
});

test("ACC-direct-04: an interrupted remote path stays pinned, and the living worker retries and delivers", async (t) => {
  const directory = temp();
  const stateDir = join(directory, "publisher");
  mkdirSync(stateDir);
  const relay = await localFixture(directory, { maker: bundle });
  t.after(() => relay.close());
  const record = observeWorker(relay.dataDir, t);
  const online = join(directory, "online");
  const failUpload = join(directory, "fail-upload");
  const clock = join(directory, "clock");
  const preload = join(directory, "network.mjs");
  const remoteHost = "100.64.7.22";
  writeFileSync(online, "true");
  writeFileSync(failUpload, "true");
  const inbox = createPublisherInbox({
    stateDir, identity: () => ({ accountId, deviceId, refreshAt: Infinity }), interfaces: () => ({}),
    snapshot: () => snapshot(), refresh: async () => true, pull: async () => {},
    createRelay: (options) => createRelayServer({ ...options, freeBytes: () => 5 * 1024 ** 3 }),
    preventSleep: () => () => {},
  });
  t.after(() => inbox.close());
  await inbox.start();
  const { port, kid, inboxKey } = read(join(stateDir, "inbox.json"));
  save(publisherCache(relay.dataDir), { at: Date.now(), available: true, publishers: [{ deviceId: "other", name: "另一台",
    inbox: { v: 1, port, kid, inboxKey, addresses: [remoteHost] }, groupSnapshot: snapshot("other", "另一台", "其他组") }] });
  let rosterRequests = 0;
  relay.response = (url, req) => {
    if (url.pathname !== "/api/devices/inbox") return;
    assert.match(req.headers.authorization, /^Bearer r{43}$/);
    rosterRequests++;
    return { status: 200, body: { publishers: [{ deviceId, name, lastSeenAt: Date.now(),
      inbox: { v: 1, port, kid, inboxKey, addresses: [remoteHost] }, groupSnapshot: snapshot() }] } };
  };
  writeFileSync(preload, `
    import { existsSync, readFileSync } from "node:fs";
    const { fetch: realFetch } = globalThis;
    globalThis.fetch = async (input, options) => {
      const url = new URL(input);
      if (url.hostname === ${JSON.stringify(remoteHost)}) {
        if (!existsSync(${JSON.stringify(online)})) throw new Error("disconnected");
        if (options?.method === "PUT" && existsSync(${JSON.stringify(failUpload)})) {
          return Response.json({ error: "inbox_busy" }, { status: 503 });
        }
        url.hostname = "127.0.0.1";
      }
      if (url.hostname !== "127.0.0.1") throw new Error("offline fixture");
      return realFetch(url, options);
    };
    const now = Date.now;
    Date.now = () => now() + (existsSync(${JSON.stringify(clock)}) ? Number(readFileSync(${JSON.stringify(clock)}, "utf8")) : 0);
  `);
  const run = makerCommand(relay.dataDir, directory, { preload });
  const submitted = await run(bundle, "work", "push", makeManifest(directory, 1));
  assert.equal(submitted.route, "direct");
  assert.equal(rosterRequests, 1, "the first delivery refreshes a fresh roster that lacks its group");
  const first = await eventually(() => record(submitted.id)?.job?.errorCode === "inbox_busy" && record(submitted.id).job);
  const pid = first.uploaderPid;
  assert.equal(first.publisherId, deviceId);
  assert.equal(first.deliveryRoute, "direct");
  assert.ok(first.retryAt - first.updatedAt >= 24_000 && first.retryAt - first.updatedAt <= 36_000);
  rmSync(online);
  writeFileSync(clock, "40000");
  const disconnected = await eventually(() => record(submitted.id)?.job?.errorCode === "publisher_unavailable" && record(submitted.id).job);
  assert.equal(disconnected.uploaderPid, pid);
  assert.match(disconnected.reason, new RegExp(name + "现在连不上"));
  assert.ok(disconnected.retryAt - disconnected.updatedAt >= 48_000 && disconnected.retryAt - disconnected.updatedAt <= 72_000);
  assert.equal(relay.blobs.size, 0);
  assert.equal(relay.deliveries.size, 0);
  rmSync(failUpload);
  writeFileSync(online, "true");
  writeFileSync(clock, "130000");
  const receipt = await eventually(() => record(submitted.id)?.receipt);
  assert.match(receipt.view.message, new RegExp(`已经直接交到${name}`));
  assert.equal(rosterRequests, 1, "the cached publisher list survives retried delivery");
  assert.equal(relay.deliveries.size, 0);

  await eventually(() => !existsSync(relay.lock));
  rmSync(online);
  const accountResponse = relay.response;
  relay.response = (url, req) => url.pathname.startsWith("/v1/") ? "disconnect" : accountResponse(url, req);
  const queued = await run(bundle, "work", "push", makeManifest(directory, 2));
  assert.match(queued.message, new RegExp(name + "现在连不上，这一期先在这台电脑上排着"));
  assert.doesNotMatch(queued.message, humanDiagnostics);
  const noRoute = await eventually(() => record(queued.id)?.job?.directQueue && record(queued.id).job);
  assert.ok(noRoute.retryAt - noRoute.updatedAt >= 24_000 && noRoute.retryAt - noRoute.updatedAt <= 36_000);
  writeFileSync(online, "true");
  writeFileSync(clock, "180000");
  assert.equal((await eventually(() => record(queued.id)?.receipt)).publisherId, deviceId);
  assert.equal(relay.deliveries.size, 0);

  assert.deepEqual([1, 2, 3, 4, 5, 6].map((n) => directRetryDelay(n, () => 0.5)),
    [30_000, 60_000, 120_000, 300_000, 900_000, 900_000]);
});
