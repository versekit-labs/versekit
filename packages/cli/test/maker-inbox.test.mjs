import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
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
import { stopFixtureUploader } from "../../../scripts/ci/test-cleanup.mjs";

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

async function eventually(t, state, probe) {
  const started = performance.now();
  const deadline = started + 8000;
  let attempts = 0;
  let lastProbe = started;
  let maxProbeGap = 0;
  try {
    while (performance.now() < deadline) {
      const now = performance.now();
      maxProbeGap = Math.max(maxProbeGap, now - lastProbe);
      lastProbe = now;
      attempts++;
      const result = await probe();
      if (result) return result;
      await wait(30);
    }
    assert.fail(`制作机交付状态未按时更新：${state}`);
  } finally {
    t.diagnostic(`poll ${state}: started at ${Math.round(performance.timeOrigin + started)}, ${Math.round(performance.now() - started)}ms, ${attempts} probes, longest gap ${Math.round(maxProbeGap)}ms`);
  }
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

function makerCommand(dataDir, home, { offline = false, preloads = [] } = {}) {
  return async (entry, ...args) => {
    const env = { ...process.env, HIFABU_HOME: home,
      ...(preloads.length && { NODE_OPTIONS: [process.env.NODE_OPTIONS, ...preloads.map((file) => "--import=" + pathToFileURL(file))].filter(Boolean).join(" ") }) };
    delete env.HIFABU_DEVICE_TOKEN;
    const words = [entry, "--data", dataDir, ...(offline ? ["--offline"] : []), ...args];
    try {
      return JSON.parse((await exec(process.execPath, words, { env, timeout: 15_000 })).stdout);
    } catch (err) {
      throw new Error(`maker ${args.join(" ")} failed (code=${err.code}, signal=${err.signal})\nstdout: ${err.stdout ?? ""}\nstderr: ${err.stderr ?? ""}`, { cause: err });
    }
  };
}

function observeWorker(dataDir, t) {
  const lock = join(dataDir, "uploader.lock");
  const trace = join(dataDir, "uploader-timing.jsonl");
  const preload = join(dataDir, "uploader-timing.mjs");
  writeFileSync(preload, `
    import fs from "node:fs";
    import childProcess from "node:child_process";
    import { subscribe } from "node:diagnostics_channel";
    import { syncBuiltinESMExports } from "node:module";
    import { dirname } from "node:path";

    const clock = () => performance.timeOrigin + performance.now();
    const note = (phase, detail = {}) => {
      try {
        fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ at: clock(), pid: process.pid, phase, ...detail }) + "\\n");
      } catch (error) {
        process.stderr.write("uploader timing: " + error.message + "\\n");
      }
    };
    const uploader = process.argv[2] === "_uploader";
    const measure = (phase, run) => {
      const start = clock();
      try {
        const result = run();
        note(phase, { ms: Math.round(clock() - start) });
        return result;
      } catch (error) {
        note(phase, { ms: Math.round(clock() - start), code: error.code });
        throw error;
      }
    };
    if (uploader) {
      note("uploader preload", { sinceProcessStartMs: Math.round(performance.now()) });
      process.on("exit", (code) => note("uploader exit", { code }));
      const open = fs.openSync;
      fs.openSync = (path, flags, ...args) => path === ${JSON.stringify(lock)} && flags === "wx"
        ? measure("uploader lock", () => open(path, flags, ...args))
        : open(path, flags, ...args);
      const pendingRequests = new WeakMap();
      subscribe("undici:request:create", ({ request }) => {
        pendingRequests.set(request, clock());
      });
      subscribe("undici:request:headers", ({ request, response }) => {
        note("uploader HTTP", { method: request.method, status: response.statusCode, ms: Math.round(clock() - pendingRequests.get(request)) });
      });
      subscribe("undici:request:error", ({ request, error }) => {
        note("uploader HTTP error", { method: request.method, code: error.code, ms: Math.round(clock() - pendingRequests.get(request)) });
      });
    } else {
      const spawn = childProcess.spawn;
      childProcess.spawn = (file, args, options) => {
        if (args?.[1] !== "_uploader") return spawn(file, args, options);
        note("uploader spawn requested");
        const child = spawn(file, args, options);
        child.once("spawn", () => note("uploader spawned", { childPid: child.pid }));
        return child;
      };
    }
    const queue = ${JSON.stringify(join(dataDir, "queue"))};
    const write = fs.writeFileSync;
    fs.writeFileSync = (file, ...args) => typeof file === "string" && dirname(file) === queue
      ? measure("queue write", () => write(file, ...args))
      : write(file, ...args);
    const rename = fs.renameSync;
    fs.renameSync = (source, target) => typeof target === "string" && dirname(target) === queue
      ? measure("queue rename", () => rename(source, target))
      : rename(source, target);
    syncBuiltinESMExports();
  `);
  t.after(() => {
    if (existsSync(trace)) {
      const events = readFileSync(trace, "utf8").trim().split("\n").map(JSON.parse);
      events.sort((a, b) => a.at - b.at);
      t.diagnostic(`uploader timings from ${Math.round(events[0].at)}: ${JSON.stringify(events.map(({ at, ...event }) => ({ msFromFirst: Math.round(at - events[0].at), ...event })))}`);
    }
    stopFixtureUploader(lock);
  });
  const record = (id) => {
    const file = join(dataDir, "queue", `${id}.json`);
    return existsSync(file) ? read(file) : null;
  };
  return { preload, record };
}

// These queue tests use a real loopback inbox. Only the uploader's local
// discovery deadline is disabled so runner scheduling cannot switch it to relay.
const keepLocalProbe = `
  const timeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => ms === 500 ? new AbortController().signal : timeout(ms);
`;

test("ACC-direct-04: same computer, disconnected account service, five minute clock skew and cached receipt", async (t) => {
  const directory = temp();
  const dataDir = join(directory, "maker");
  const stateDir = join(directory, ".local", "state", "versekit");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const { preload, record } = observeWorker(dataDir, t);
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

  const run = makerCommand(dataDir, directory, { offline: true, preloads: [preload] });
  for (const [index, entry] of [bundle, source].entries()) {
    const manifest = makeManifest(directory, index + 1);
    const preview = await run(entry, "work", "push", manifest, "--dry-run");
    assert.equal(preview.route, "direct");
    assert.equal(preview.publisherName, name);
    const submitted = await run(entry, "work", "push", manifest);
    const receipt = await eventually(t, "local receipt", () => {
      const current = record(submitted.id);
      assert.equal(current?.failure, undefined, JSON.stringify(current?.failure));
      assert.ok(!current?.job?.errorCode, JSON.stringify({ code: current?.job?.errorCode, reason: current?.job?.reason }));
      return current?.receipt;
    });
    assert.equal(receipt.publisherId, deviceId);
    const delivered = await eventually(t, "local confirmation", async () => {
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
  let stall = true;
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
    if (stall && url.hostname === "100.64.0.2") await wait(15_000, undefined, { signal });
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
  stall = false;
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
  assert.deepEqual(inbox.details(cfg).attempts.map(({ deviceId, result }) => [deviceId, result]), [["other", "inbox_unauthorized"]]);

  roster = [other, { deviceId, name, inbox: registration, groupSnapshot: snapshot() }];
  assert.equal((await inbox.select(cfg, { deviceId })).route, undefined);
  assert.equal(reads, 2, "a 401 after refreshing for a pinned device miss must not refresh again");
  assert.deepEqual(inbox.details(cfg).attempts.map(({ deviceId, result }) => [deviceId, result]), [[deviceId, "inbox_unauthorized"]]);

  const offline = createMakerInbox({ ...options, offline: true });
  assert.equal((await offline.select(cfg, { group: "缺失的组", refresh: true })).route, undefined);
  assert.equal(reads, 2);
  assert.deepEqual(offline.details(cfg).attempts, []);
});

test("a directory 401 still clears cached publisher registrations", async () => {
  const dataDir = temp();
  const cachePath = publisherCache(dataDir);
  const at = Date.now();
  const publisher = { deviceId, name, lastSeenAt: at - 1000, groupSnapshot: snapshot(),
    inbox: { v: 1, port: 9982, kid: "initial", inboxKey: secret(), addresses: [] } };
  save(cachePath, { at: at - 1000, available: false, publishers: [publisher] });
  const inbox = createMakerInbox({ dataDir, pointerPath: join(dataDir, "missing"), saveJson: save, now: () => at });
  const cfg = { accountId, async listInboxes() { throw Object.assign(new Error("unauthorized"), { status: 401 }); } };

  const result = await inbox.select(cfg, { freshGroups: true });
  assert.equal(result.hasPublisherDirectory, true);
  assert.equal(result.cachedSnapshot, undefined);
  assert.deepEqual(read(cachePath), { at, available: true, publishers: [] });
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

test("ACC-direct-10: both makers read group edits live and merge snapshots when delivery refreshes the directory", async (t) => {
  const directory = temp();
  const stateDir = join(directory, "publisher");
  mkdirSync(stateDir);
  const fixture = await localFixture(directory, { maker: bundle });
  t.after(() => fixture.close());
  const remoteHost = "100.64.7.22";
  const old = { ...snapshot(), features: [], reportedAt: Date.now() - 7_200_000 };
  const second = { name: "新组", accounts: [] };
  let current = old;
  const publisher = createPublisherInbox({
    stateDir, identity: () => ({ accountId, deviceId, refreshAt: Infinity }), interfaces: () => ({}),
    snapshot: () => current, refresh: async () => true, pull: async () => {},
    createRelay: createRelayServer, preventSleep: () => () => {},
  });
  t.after(() => publisher.close());
  await publisher.start();
  const { port, kid, inboxKey } = read(join(stateDir, "inbox.json"));
  const registration = { v: 1, port, kid, inboxKey, addresses: [remoteHost] };
  const disconnected = join(directory, "disconnect");
  const cachePath = publisherCache(fixture.dataDir);
  const routesPath = join(fixture.dataDir, `inbox-${accountId}-routes.json`);
  const registered = { deviceId, name, lastSeenAt: old.reportedAt, inbox: registration, groupSnapshot: old };
  let roster = registered;
  fixture.response = (url) => url.pathname === "/api/devices/inbox"
    ? { status: 200, body: { publishers: [roster] } } : undefined;
  const requests = join(directory, "requests.log");
  const preload = join(directory, "network.mjs");
  writeFileSync(preload, `
    import { appendFileSync, existsSync } from "node:fs";
    const realFetch = globalThis.fetch;
    globalThis.fetch = (input, options) => {
      const url = new URL(input);
      appendFileSync(${JSON.stringify(requests)}, url.pathname + "\\n");
      if (url.hostname === ${JSON.stringify(remoteHost)}) {
        if (existsSync(${JSON.stringify(disconnected)})) throw new Error("fixture publisher disconnected");
        url.hostname = "127.0.0.1";
      }
      if (url.hostname !== "127.0.0.1") throw new Error("unexpected network request");
      return realFetch(url, options);
    };
  `);
  const run = makerCommand(fixture.dataDir, directory, { preloads: [preload] });
  const manifest = makeManifest(directory, 1);
  save(manifest, { ...read(manifest), target: { group: second.name } });
  for (const entry of [source, bundle]) {
    // A direct snapshot remains authoritative even when the saved timestamp is ahead.
    const ahead = { ...old, reportedAt: Date.now() + 300_000 };
    save(cachePath, { at: old.reportedAt, available: true, publishers: [{ ...registered, groupSnapshot: ahead }], groupSnapshot: ahead });
    save(routesPath, { [deviceId]: { kind: "remote", address: remoteHost, port, kid, at: Date.now(), name } });
    const renamed = { ...second, name: "改名组" };
    const account = { platform: "bilibili", name: "测试号" };
    for (const groups of [
      [...old.groups, second],
      [...old.groups, renamed],
      [renamed],
      [{ ...renamed, accounts: [account] }],
      [renamed],
      [],
    ]) {
      current = { ...old, groups, reportedAt: Date.now() };
      await publisher.identityChanged();
      writeFileSync(requests, "");
      const result = await run(entry, "group", "list", "--json");
      assert.deepEqual(result.groups, groups);
      assert.equal(result.reportedAt, current.reportedAt);
      assert.equal(result.reason, groups.length ? undefined : "no_groups");
      assert.deepEqual(read(cachePath).publishers[0].groupSnapshot, current);
      assert.equal(read(cachePath).at, old.reportedAt, "direct snapshots do not renew the publisher directory");
      assert.equal(readFileSync(requests, "utf8"), "/v1/ping\n/v1/group-snapshot\n");
    }
    current = { ...old, groups: [second], reportedAt: Date.now() };
    await publisher.identityChanged();
    await run(entry, "group", "list", "--json");
    const listed = read(cachePath);
    assert.equal(listed.groupSnapshotSource, "direct");
    assert.equal(listed.publishers[0].groupSnapshotSource, "direct");

    for (const ahead of [false, true]) {
      const stale = { ...old, reportedAt: current.reportedAt + (ahead ? 300_000 : -300_000) };
      roster = { ...registered, groupSnapshot: stale };
      for (const expired of [true, false]) {
        const inbox = expired ? registration : { ...registration, kid: "expired-key" };
        save(cachePath, { ...listed, at: expired ? old.reportedAt : Date.now(),
          publishers: [{ ...listed.publishers[0], inbox }] });
        if (expired) rmSync(routesPath, { force: true });
        else save(routesPath, { [deviceId]: { kind: "remote", address: remoteHost, port, kid: inbox.kid, at: Date.now(), name } });
        writeFileSync(requests, "");
        const preview = await run(entry, "work", "push", manifest, "--dry-run");
        assert.equal(preview.route, "direct");
        const after = read(cachePath);
        assert.deepEqual(after.groupSnapshot, current);
        assert.deepEqual(after.publishers[0].groupSnapshot, current);
        assert.deepEqual(after.publishers[0].inbox, registration);
        assert.equal(after.publishers[0].groupSnapshotSource, "direct");
        const log = readFileSync(requests, "utf8");
        assert.match(log, /\/api\/devices\/inbox\n.*\/v1\/ping\n\/v1\/group-snapshot\n/s);
        assert.equal(log.match(/\/v1\/group-snapshot/g)?.length, 1, "delivery preview uses the snapshot read during routing");
      }

      writeFileSync(disconnected, "");
      writeFileSync(requests, "");
      const fallback = await run(entry, "group", "list", "--json");
      assert.deepEqual(fallback.groups, stale.groups);
      assert.equal(fallback.reportedAt, stale.reportedAt);
      assert.equal(readFileSync(requests, "utf8").match(/\/api\/devices\/inbox/g)?.length, 1);
      const after = read(cachePath);
      assert.equal(after.groupSnapshotSource, "registered");
      assert.equal(after.publishers[0].groupSnapshotSource, "registered");
      assert.deepEqual(after.groupSnapshot, stale);
      assert.deepEqual(after.publishers[0].groupSnapshot, stale);
      rmSync(disconnected);

      writeFileSync(requests, "");
      const preview = await run(entry, "work", "push", manifest, "--dry-run");
      assert.equal(preview.route, "direct", "try a publisher whose registered snapshot lacks the target");
      assert.equal(read(cachePath).groupSnapshotSource, "direct");
      assert.deepEqual(read(cachePath).groupSnapshot, current);
      assert.deepEqual(read(cachePath).publishers[0].groupSnapshot, current);
      const log = readFileSync(requests, "utf8");
      assert.match(log, /\/v1\/ping\n\/v1\/group-snapshot\n/);
      assert.equal(log.match(/\/v1\/group-snapshot/g)?.length, 1);
    }

    current = { ...old, groups: [{ ...second, accounts: [{ platform: "bilibili", name: "测试号" }] }],
      features: ["cut-targets"], reportedAt: Date.now() };
    await publisher.identityChanged();
    const delivery = read(manifest);
    save(manifest, { ...delivery, cuts: [{ ...delivery.cuts[0], platforms: ["bilibili"] }] });
    writeFileSync(requests, "");
    const targeted = await run(entry, "work", "push", manifest, "--dry-run");
    assert.equal(targeted.route, "direct");
    assert.equal(readFileSync(requests, "utf8").match(/\/v1\/group-snapshot/g)?.length, 1);
    save(manifest, delivery);
  }
});

test("ACC-direct-10 round 4: both makers replace direct cache with this request's registration", async (t) => {
  const remoteHost = "100.64.7.22";
  const cases = [
    { label: "no address, older registration", delta: -300_000 },
    { label: "no address, newer registration", delta: 300_000 },
    { label: "unreachable address, older registration", address: true, delta: -300_000 },
    { label: "unreachable address, newer registration", address: true, delta: 300_000 },
    { label: "no address, directory 404", directoryStatus: 404, delta: 300_000 },
    { label: "no address, directory 503", directoryStatus: 503, delta: 300_000 },
  ];
  for (const [label, entry] of [["CLI", source], ["packaged plugin", bundle]]) {
    for (const { label: scenario, address, directoryStatus, delta } of cases) {
      await t.test(`${label}: ${scenario}`, async (t) => {
        const home = temp();
        const stateDir = join(home, ".local", "state", "versekit");
        mkdirSync(stateDir, { recursive: true });
        const pointer = join(stateDir, "inbox.json");
        const fixture = await localFixture(home, { maker: entry });
        t.after(() => fixture.close());
        const old = { ...snapshot(deviceId, name, "旧组"), features: [] };
        const updated = { ...old, reportedAt: old.reportedAt + delta,
          groups: [...old.groups, { name: "新增组", accounts: [] }] };
        let current = old;
        let registration;
        const publisher = createPublisherInbox({
          stateDir, identity: () => ({ accountId, deviceId, refreshAt: Infinity }),
          interfaces: () => ({}),
          snapshot: () => current,
          refresh: async ({ inbox, groupSnapshot }) => {
            // Simulate a directory with a remote address that this maker cannot reach.
            registration = { deviceId, name, lastSeenAt: Date.now(), groupSnapshot,
              inbox: address ? { ...inbox, addresses: [remoteHost] } : inbox };
            return true;
          },
          pull: async () => {}, createRelay: createRelayServer, preventSleep: () => () => {},
        });
        t.after(() => publisher.close());
        let directoryReads = 0;
        fixture.response = (url) => {
          if (url.pathname !== "/api/devices/inbox") return;
          directoryReads++;
          return directoryStatus ? { status: directoryStatus, body: { error: directoryStatus === 404 ? "not_found" : "unavailable" } }
            : { status: 200, body: { publishers: [registration] } };
        };
        const preload = join(home, "network.mjs");
        const probes = join(home, "probes");
        writeFileSync(preload, `
          import { appendFileSync } from "node:fs";
          const realFetch = globalThis.fetch;
          globalThis.fetch = (input, options) => {
            const url = new URL(input);
            if (url.hostname === "127.0.0.1") return realFetch(input, options);
            appendFileSync(${JSON.stringify(probes)}, url.hostname + "\\n");
            throw new Error("fixture publisher is unreachable");
          };
        `);
        const run = makerCommand(fixture.dataDir, home, { preloads: [preload] });
        const cachePath = publisherCache(fixture.dataDir);
        await publisher.start();
        assert.ok(existsSync(pointer));
        if (address || directoryStatus) save(cachePath, { at: Date.now(), available: true, publishers: [registration] });
        const first = await run(entry, "group", "list", "--json");
        assert.deepEqual(first.groups, old.groups);
        assert.equal(directoryReads, 0);
        const cachedDirect = read(cachePath);
        assert.equal(cachedDirect.groupSnapshotSource, "direct");
        assert.deepEqual(cachedDirect.groupSnapshot, old);

        current = updated;
        await publisher.identityChanged();
        assert.deepEqual(registration.groupSnapshot, updated);
        assert.deepEqual(registration.inbox.addresses, address ? [remoteHost] : []);
        await publisher.close();
        assert.equal(existsSync(pointer), false);

        const result = await run(entry, "group", "list", "--json");
        const expected = directoryStatus ? old : updated;
        const saved = read(cachePath);
        assert.equal(directoryReads, 1);
        assert.equal(existsSync(probes), Boolean(address));
        if (address) assert.equal(readFileSync(probes, "utf8"), remoteHost + "\n");
        assert.deepEqual(result.groups, expected.groups);
        assert.equal(result.reportedAt, expected.reportedAt);
        assert.deepEqual(saved.groupSnapshot, expected);
        if (directoryStatus) {
          assert.equal(cachedDirect.publishers[0].deviceId, deviceId);
          assert.match(result.nextStep, /可能不是最新/);
          assert.ok(result.nextStep.includes(new Date(old.reportedAt).toISOString()));
          assert.deepEqual(saved, cachedDirect);
        } else {
          assert.equal(result.nextStep, undefined);
          assert.equal(saved.groupSnapshotSource, "registered");
          assert.equal(saved.publishers[0].groupSnapshotSource, "registered");
          assert.deepEqual(saved.publishers[0].groupSnapshot, expected);
        }
        t.diagnostic(JSON.stringify({ directoryReads, groups: result.groups.map(({ name }) => name),
          cacheSource: saved.groupSnapshotSource, reportedAt: result.reportedAt, nextStep: result.nextStep }));
      });
    }
  }
});

test("ACC-direct-10: forced refresh retains unprobed direct snapshots and a multi-address publisher is read once", async (t) => {
  const dataDir = temp();
  const cachePath = publisherCache(dataDir);
  const registration = { v: 1, port: 9982, kid: "fixture", inboxKey: secret(), addresses: ["100.64.0.2", "100.64.0.3"] };
  const current = { ...snapshot(), features: [] };
  const backup = { ...snapshot("backup", "另一台发布机"), features: [] };
  const row = { deviceId, name, lastSeenAt: current.reportedAt, inbox: registration, groupSnapshot: current };
  const backupRow = { ...row, deviceId: backup.device.id, name: backup.device.name, groupSnapshot: backup };
  const outdated = (view, ahead) => ({ ...view, reportedAt: view.reportedAt + (ahead ? 300_000 : -300_000),
    groups: [{ name: "旧组", accounts: [] }] });
  let addresses = [];
  let reads = 0;
  const fetchImpl = t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    if (url.pathname === "/v1/group-snapshot") {
      reads++;
      return Response.json({ snapshot: current });
    }
    addresses.push(url.hostname);
    const proof = createHmac("sha256", Buffer.from(registration.inboxKey, "base64url"))
      .update("hifabu-inbox-proof\n" + url.searchParams.get("nonce")).digest("hex");
    return Response.json({ deviceId, kid: registration.kid, proof, now: Date.now() });
  });
  const options = { dataDir, pointerPath: join(dataDir, "missing"), saveJson: save, interfaces: () => ({}), fetchImpl };
  const inbox = createMakerInbox(options);
  for (const ahead of [false, true]) {
    const roster = [{ ...row, groupSnapshot: outdated(current, ahead) },
      { ...backupRow, lastSeenAt: backup.reportedAt + 1, groupSnapshot: outdated(backup, ahead) }];
    const cfg = { accountId, listInboxes: async () => roster };
    save(cachePath, { at: Date.now(), available: true, groupSnapshot: current, groupSnapshotSource: "direct",
      publishers: [{ ...row, groupSnapshotSource: "direct" }, { ...backupRow, groupSnapshotSource: "direct" }] });
    const normal = await inbox.select(cfg, { group, deviceId });
    assert.deepEqual(normal.route.snapshot, current);
    assert.equal(normal.refreshed, false);
    const forced = await inbox.select(cfg, { group, deviceId, refresh: true });
    assert.deepEqual(forced.route.snapshot, current);
    assert.equal(forced.refreshed, true);
    const unprobed = read(cachePath).publishers.find((publisher) => publisher.deviceId === backup.device.id);
    assert.deepEqual(unprobed.groupSnapshot, backup);
    assert.equal(unprobed.groupSnapshotSource, "direct");
    assert.equal(unprobed.lastSeenAt, roster[1].lastSeenAt);

    addresses = [];
    reads = 0;
    const missing = { group: "缺失的组", deviceId, refresh: true };
    assert.equal((await inbox.select(cfg, missing)).route, undefined);
    assert.deepEqual(addresses, registration.addresses);
    assert.equal(reads, 1);
    assert.deepEqual(read(cachePath).groupSnapshot, current);
    const offline = createMakerInbox({ ...options, offline: true });
    assert.equal((await offline.select(cfg, missing)).route, undefined);
    assert.equal(reads, 1);
    assert.deepEqual(addresses, registration.addresses);
  }
});

test("ACC-direct-04/09: an interrupted remote path stays pinned, and the living worker retries and delivers", async (t) => {
  const directory = temp();
  const stateDir = join(directory, "publisher");
  mkdirSync(stateDir);
  const relay = await localFixture(directory, { maker: bundle });
  t.after(() => relay.close());
  const { preload: timingPreload, record } = observeWorker(relay.dataDir, t);
  const online = join(directory, "online");
  const failUpload = join(directory, "fail-upload");
  const deliveredIds = join(directory, "delivered-ids");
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
    import { appendFileSync, existsSync, readFileSync } from "node:fs";
    const { fetch: realFetch } = globalThis;
    globalThis.fetch = async (input, options) => {
      const url = new URL(input);
      if (url.hostname === ${JSON.stringify(remoteHost)}) {
        if (!existsSync(${JSON.stringify(online)})) throw new Error("disconnected");
        if (options?.method === "PUT" && existsSync(${JSON.stringify(failUpload)})) {
          return Response.json({ error: "inbox_busy" }, { status: 503 });
        }
        if (options?.method === "POST" && url.pathname === "/v1/deliveries") {
          appendFileSync(${JSON.stringify(deliveredIds)}, JSON.parse(options.body).id + "\\n");
        }
        url.hostname = "127.0.0.1";
      }
      if (url.hostname !== "127.0.0.1") throw new Error("offline fixture");
      return realFetch(url, options);
    };
    const now = Date.now;
    Date.now = () => now() + (existsSync(${JSON.stringify(clock)}) ? Number(readFileSync(${JSON.stringify(clock)}, "utf8")) : 0);
  `);
  const run = makerCommand(relay.dataDir, directory, { preloads: [preload, timingPreload] });
  const submitted = await run(bundle, "work", "push", makeManifest(directory, 1));
  assert.equal(submitted.route, "direct");
  assert.equal(rosterRequests, 1, "the first delivery refreshes a fresh roster that lacks its group");
  const first = await eventually(t, "remote busy", () => record(submitted.id)?.job?.errorCode === "inbox_busy" && record(submitted.id).job);
  const pid = first.uploaderPid;
  assert.equal(first.publisherId, deviceId);
  assert.equal(first.deliveryRoute, "direct");
  assert.ok(first.retryAt - first.updatedAt >= 24_000 && first.retryAt - first.updatedAt <= 36_000);
  rmSync(online);
  writeFileSync(clock, "40000");
  const disconnected = await eventually(t, "remote disconnected", () => record(submitted.id)?.job?.errorCode === "publisher_unavailable" && record(submitted.id).job);
  assert.equal(disconnected.uploaderPid, pid);
  assert.match(disconnected.reason, /^暂时连不上发布机，.*连上后会自动送过去/);
  assert.ok(disconnected.retryAt - disconnected.updatedAt >= 48_000 && disconnected.retryAt - disconnected.updatedAt <= 72_000);
  assert.equal(relay.blobs.size, 0);
  assert.equal(relay.deliveries.size, 0);
  rmSync(failUpload);
  writeFileSync(online, "true");
  writeFileSync(clock, "130000");
  const receipt = await eventually(t, "remote receipt", () => record(submitted.id)?.receipt);
  assert.match(receipt.view.message, new RegExp(`已经直接交到${name}`));
  assert.equal(rosterRequests, 1, "the cached publisher list survives retried delivery");
  assert.equal(relay.deliveries.size, 0);

  await eventually(t, "remote lock released", () => !existsSync(relay.lock));
  rmSync(online);
  const accountResponse = relay.response;
  relay.response = (url, req) => url.pathname.startsWith("/v1/") ? "disconnect" : accountResponse(url, req);
  const queued = await run(bundle, "work", "push", makeManifest(directory, 2));
  const queueMessage = "暂时连不上发布机，这一期先在这台电脑上排着。两台电脑都装上 Tailscale、登录同一个 Hifabu 账号，连上后会自动送过去，不用再说。";
  assert.equal(queued.message, `${queueMessage}投递 ${queued.id}。`);
  assert.doesNotMatch(queued.message, /申请开通|还没开通|人工开通|通常一个工作日/);
  const noRoute = await eventually(t, "remote queued", () => record(queued.id)?.job?.directQueue && record(queued.id).job);
  assert.equal(noRoute.reason, queueMessage);
  assert.ok(noRoute.retryAt - noRoute.updatedAt >= 24_000 && noRoute.retryAt - noRoute.updatedAt <= 36_000);
  writeFileSync(online, "true");
  writeFileSync(clock, "180000");
  const recovered = await eventually(t, "queued remote receipt", () => record(queued.id)?.receipt);
  assert.equal(recovered.publisherId, deviceId);
  assert.match(recovered.view.message, new RegExp(`已经直接交到${name}`));
  await eventually(t, "queued remote lock released", () => !existsSync(relay.lock));
  assert.equal(record(queued.id).job ?? null, null);
  assert.deepEqual(readFileSync(deliveredIds, "utf8").trim().split("\n"), [submitted.id, queued.id]);
  assert.equal(relay.deliveries.size, 0);

  assert.deepEqual([1, 2, 3, 4, 5, 6].map((n) => directRetryDelay(n, () => 0.5)),
    [30_000, 60_000, 120_000, 300_000, 900_000, 900_000]);
});

test("ACC-win-10 ③⑦: a failed progress and receipt save leaves the direct upload running", async (t) => {
  const directory = temp();
  const stateDir = join(directory, ".local", "state", "versekit");
  mkdirSync(stateDir, { recursive: true });
  const relay = await localFixture(directory, { maker: bundle });
  t.after(() => relay.close());
  const { preload: timing, record } = observeWorker(relay.dataDir, t);
  const inbox = createPublisherInbox({
    stateDir, identity: () => ({ accountId, deviceId, refreshAt: Infinity }), interfaces: () => ({}),
    snapshot: () => snapshot(), refresh: async () => true, pull: async () => {},
    createRelay: (options) => createRelayServer({ ...options, freeBytes: () => 5 * 1024 ** 3 }),
    preventSleep: () => () => {},
  });
  t.after(() => inbox.close());
  await inbox.start();

  const faults = join(directory, "sharing-violation");
  const resumeUpload = join(directory, "resume-upload");
  const progressWait = join(directory, "progress-wait");
  const accepted = join(directory, "publisher-accepted");
  const blockedJob = join(directory, "blocked-job");
  const submissions = join(directory, "submissions");
  const preload = join(directory, "save-failure.mjs");
  const failures = join(relay.dataDir, "uploader-errors.jsonl");
  writeFileSync(preload, `
    import fs from "node:fs";
    import childProcess from "node:child_process";
    import { basename } from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    if (process.argv[2] === "_uploader") {
      ${keepLocalProbe}
      const originalRename = fs.renameSync;
      const originalRead = fs.readFileSync;
      const wait = Atomics.wait;
      let firstJob;
      let started = false;
      let savingProgress = false;
      Atomics.wait = (...args) => {
        if (savingProgress) fs.writeFileSync(${JSON.stringify(progressWait)}, String(args[3]));
        return wait(...args);
      };
      fs.renameSync = (from, to) => {
        if (firstJob && basename(to) === firstJob + ".json" && fs.existsSync(${JSON.stringify(faults)})) {
          throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
        }
        return originalRename(from, to);
      };
      fs.readFileSync = (file, ...args) => {
        if (typeof file === "string" && /^dl_.*\\.json$/.test(basename(file)) &&
            fs.existsSync(${JSON.stringify(accepted)}) && fs.existsSync(${JSON.stringify(faults)})) {
          const unreadable = originalRead(${JSON.stringify(blockedJob)}, "utf8");
          if ([firstJob, unreadable].some((id) => basename(file) === id + ".json")) {
            throw Object.assign(new Error("exclusive queue file"), { code: "EPERM" });
          }
        }
        return originalRead(file, ...args);
      };
      const originalFetch = fetch;
      globalThis.fetch = async (input, options) => {
        const url = new URL(input);
        if (options?.method === "POST" && url.pathname === "/v1/deliveries") {
          const { id } = JSON.parse(options.body);
          fs.appendFileSync(${JSON.stringify(submissions)}, id + "\\n");
          const response = await originalFetch(input, options);
          if (id === firstJob && response.status === 201) {
            fs.writeFileSync(${JSON.stringify(accepted)}, String(process.pid));
          }
          return response;
        }
        if (options?.method === "PUT" && !started) {
          started = true;
          firstJob = fs.readdirSync(${JSON.stringify(join(relay.dataDir, "queue"))})
            .find((name) => /^dl_.*\\.json$/.test(name)).slice(0, -5);
          Object.defineProperty(process, "platform", { value: "win32" });
          fs.writeFileSync(${JSON.stringify(faults)}, "");
          savingProgress = true;
          while (!fs.existsSync(${JSON.stringify(resumeUpload)})) {
            await new Promise((resolve) => setTimeout(resolve, 30));
          }
          const response = await originalFetch(input, options);
          savingProgress = false;
          return response;
        }
        return originalFetch(input, options);
      };
    } else {
      const spawn = childProcess.spawn;
      childProcess.spawn = (command, args, ...options) => {
        if (args?.[1] === "_uploader" && fs.existsSync(${JSON.stringify(accepted)})) {
          throw new Error("regression test must not restart the uploader after publisher confirmation");
        }
        return spawn(command, args, ...options);
      };
    }
    syncBuiltinESMExports();
  `);
  const run = makerCommand(relay.dataDir, directory, { offline: true, preloads: [timing, preload] });
  const first = await run(bundle, "work", "push", makeManifest(directory, 1));
  const failure = await eventually(t, "progress write failure", () => existsSync(failures) && readFileSync(failures, "utf8").trim());
  assert.equal(JSON.parse(failure).error_code, "EPERM");
  assert.equal(existsSync(progressWait), false, "a busy progress write must never synchronously wait while an upload is in flight");
  const pid = record(first.id).job.uploaderPid;
  const second = await run(bundle, "work", "push", makeManifest(directory, 2));
  const third = await run(bundle, "work", "push", makeManifest(directory, 3));
  writeFileSync(blockedJob, second.id);
  writeFileSync(resumeUpload, "");
  await eventually(t, "publisher returned HTTP 201", () => existsSync(accepted));
  assert.equal(existsSync(progressWait), false, "PUT must finish without waiting on the busy progress file");
  assert.equal(readFileSync(accepted, "utf8"), String(pid));
  await eventually(t, "unlocked delivery saved while other files are locked", () => record(third.id)?.receipt);
  assert.ok(record(second.id).job);
  const events = readFileSync(failures, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(events.filter(({ type, id }) => type === "delivery.local_save_failed" && id === first.id).length, 1);
  assert.ok(events.some(({ type, id, error_code }) =>
    type === "delivery.local_read_failed" && id === second.id && error_code === "EPERM"));

  const view = await eventually(t, "confirmed without a local receipt", async () => {
    const result = await run(bundle, "delivery", "show", first.id);
    return /已交到发布机，但本机记录没保存上/.test(result.message) && result;
  });
  assert.ok(view.ok);
  assert.equal(record(first.id).failure, undefined);
  assert.equal(record(first.id).receipt, undefined);
  assert.equal(record(first.id).job.uploaderPid, pid);
  rmSync(faults);
  await eventually(t, "first receipt saved after unlock", () => record(first.id)?.receipt);
  await eventually(t, "unreadable queued job delivered after unlock", () => record(second.id)?.receipt);
  assert.deepEqual(readFileSync(submissions, "utf8").trim().split("\n"), [first.id, third.id, second.id]);
});

for (const publisherReachable of [true, false]) {
  test(`ACC-win-10 ③: work push survives an unreadable queue record with publisher ${publisherReachable ? "reachable" : "unreachable"}`, async (t) => {
    const directory = temp();
    const stateDir = join(directory, ".local", "state", "versekit");
    mkdirSync(stateDir, { recursive: true });
    const relay = await localFixture(directory, { maker: bundle });
    t.after(() => relay.close());
    const { preload: timing, record } = observeWorker(relay.dataDir, t);
    const inbox = createPublisherInbox({
      stateDir, identity: () => ({ accountId, deviceId, refreshAt: Infinity }), interfaces: () => ({}),
      snapshot: () => snapshot(), refresh: async () => true, pull: async () => {},
      createRelay: (options) => createRelayServer({ ...options, freeBytes: () => 5 * 1024 ** 3 }),
      preventSleep: () => () => {},
    });
    t.after(() => inbox.close());
    await inbox.start();

    const fault = join(directory, "queue-locked");
    const accepted = join(directory, "publisher-accepted");
    const posts = join(directory, "delivery-posts");
    const queries = join(directory, "foreground-queries");
    const updateCheck = join(directory, "update-check");
    const queue = join(relay.dataDir, "queue");
    const preload = join(directory, "foreground-read-failure.mjs");
    writeFileSync(fault, "");
    writeFileSync(preload, `
      import fs from "node:fs";
      import childProcess from "node:child_process";
      import { basename, dirname } from "node:path";
      import { syncBuiltinESMExports } from "node:module";

      const busy = () => Object.assign(new Error("exclusive queue file"), { code: "EPERM" });
      const useWindows = () => Object.defineProperty(process, "platform", { value: "win32" });
      const originalFetch = fetch;
      if (process.argv[2] === "_uploader") {
        ${keepLocalProbe}
        let confirmed;
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
          if (basename(to) === confirmed + ".json" && fs.existsSync(${JSON.stringify(fault)})) throw busy();
          return rename(from, to);
        };
        globalThis.fetch = async (input, options) => {
          if (options?.method !== "POST" || new URL(input).pathname !== "/v1/deliveries") return originalFetch(input, options);
          const { id } = JSON.parse(options.body);
          const response = await originalFetch(input, options);
          fs.appendFileSync(${JSON.stringify(posts)}, JSON.stringify({ id, status: response.status }) + "\\n");
          if (response.status === 201) {
            useWindows();
            confirmed = id;
            fs.writeFileSync(${JSON.stringify(accepted)}, JSON.stringify({ id, pid: process.pid }));
          }
          return response;
        };
      } else {
        const spawn = childProcess.spawn;
        const read = fs.readFileSync;
        const list = fs.readdirSync;
        const rename = fs.renameSync;
        const write = fs.writeFileSync;
        let registered = false;
        let kicked = false;
        process.env.CLAUDE_CONFIG_DIR = ${JSON.stringify(directory)};
        process.env.HIFABU_PLUGIN_MARKETPLACE_URL = "http://127.0.0.1:1/marketplace.json";
        fs.writeFileSync = (file, ...options) => {
          if (typeof file === "string" && dirname(file) === ${JSON.stringify(join(relay.dataDir, "plugin-updates"))}) {
            write(${JSON.stringify(updateCheck)}, "");
            throw busy();
          }
          return write(file, ...options);
        };
        fs.renameSync = (from, to) => {
          rename(from, to);
          if (dirname(to) === ${JSON.stringify(queue)}) registered = true;
        };
        fs.readdirSync = (path, ...options) => {
          if (registered && !${publisherReachable} && path === ${JSON.stringify(queue)}) throw busy();
          return list(path, ...options);
        };
        childProcess.spawn = (file, args, ...options) => {
          const child = spawn(file, args, ...options);
          if (args?.[1] === "_uploader") {
            kicked = true;
            useWindows();
          }
          return child;
        };
        const sleep = new Int32Array(new SharedArrayBuffer(4));
        fs.readFileSync = (path, ...options) => {
          if (kicked && typeof path === "string" && /^dl_.*\\.json$/.test(basename(path))) {
            const deadline = performance.now() + 5000;
            while (!fs.existsSync(${JSON.stringify(accepted)})) {
              if (performance.now() >= deadline) throw new Error("fixture did not observe HTTP 201");
              Atomics.wait(sleep, 0, 0, 20);
            }
            throw busy();
          }
          return read(path, ...options);
        };
        globalThis.fetch = (input, options) => {
          if (kicked) {
            fs.appendFileSync(${JSON.stringify(queries)}, JSON.stringify({ method: options?.method, path: new URL(input).pathname }) + "\\n");
            if (!${publisherReachable}) throw new TypeError("publisher unavailable after local read failure");
          }
          return originalFetch(input, options);
        };
      }
      syncBuiltinESMExports();
    `);
    const run = makerCommand(relay.dataDir, directory, { offline: true, preloads: [timing, preload] });
    const result = await run(bundle, "work", "push", makeManifest(directory, 1));
    assert.equal(result.ok, true);
    assert.equal(existsSync(updateCheck), false, "offline delivery must not attempt a marketplace check");
    if (publisherReachable) assert.match(result.message, /已交到发布机，但本机记录没保存上/);
    else {
      assert.match(result.message, /已排进队列，暂时读不到进度，后台会接着交/);
      assert.doesNotMatch(result.message, /已交到发布机/);
    }
    const { id, pid } = read(accepted);
    assert.equal(result.id, id);
    assert.equal(record(id).job.deliveryRoute, "direct");
    assert.equal(relay.deliveries.size, 0);
    assert.equal(record(id).job.uploaderPid, pid);
    assert.equal(record(id).receipt, undefined);
    assert.deepEqual(readFileSync(queries, "utf8").trim().split("\n").map(JSON.parse), [{ method: "GET", path: `/v1/deliveries/${id}` }]);
    rmSync(fault);
    await eventually(t, "original uploader saved the receipt after unlock", () => record(id)?.receipt);
    assert.deepEqual(readFileSync(posts, "utf8").trim().split("\n").map(JSON.parse), [{ id, status: 201 }]);
  });
}

test("ACC-win-10 ⑤: Windows directory replacement errors mean an existing reaper owns the guard", async () => {
  const directory = temp();
  const projectDir = join(directory, ".hifabu");
  const lock = join(projectDir, ".prepare.lock");
  const guard = lock + ".remove";
  mkdirSync(guard, { recursive: true });
  // Stale lock and guard from a process that cannot exist.
  const stalePid = 2147483647;
  writeFileSync(lock, String(stalePid), { mode: 0o600 });
  utimesSync(lock, 0, 0);
  writeFileSync(join(guard, stalePid + "-old"), "", { mode: 0o600 });
  writeFileSync(join(directory, "video.mp4"), "video");
  const preload = join(directory, "directory-contention.mjs");
  writeFileSync(preload, `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    Object.defineProperty(process, "platform", { value: "win32" });
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === ${JSON.stringify(guard)} && fs.existsSync(to)) {
        throw Object.assign(new Error("guard exists"), { code: "EACCES" });
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
  `);
  const run = makerCommand(join(directory, "maker"), directory, { offline: true, preloads: [preload] });
  const result = await run(source, "project", "prepare", JSON.stringify({
    root: directory, project: { id: "project" }, work: { episode: "1", title: "第一期" },
    group, cuts: [{ video: "video.mp4" }],
  }));
  assert.equal(result.projectId, "project");
  assert.equal(existsSync(guard), false);
});
