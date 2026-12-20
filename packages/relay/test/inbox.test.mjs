import assert from "node:assert/strict";
import { createHash, createHmac, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { createMachineSigner } from "../../cloud/src/machine-token.mjs";
import { createRelayServer, getGroupSnapshot, listDeliveries, MIN_FREE_BYTES, pullOnce, reportState } from "../src/index.mjs";

const DEVICE = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
const ACCOUNT = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const CURRENT = { kid: "new", inboxKey: Buffer.alloc(32, 13).toString("base64url") };
const OLD = { kid: "old", inboxKey: Buffer.alloc(32, 17).toString("base64url") };
const DAY = 86_400_000;
const REAL_TIMEOUTS = process.env.HIFABU_INBOX_REAL_TIMEOUTS === "1";
const hmac = (key, message) => createHmac("sha256", Buffer.from(key, "base64url")).update(message).digest("hex");
const sha = (data) => createHash("sha256").update(data).digest("hex");
const blobRequest = (data, offset = 0) => `/v1/blobs/${sha(data)}?offset=${offset}&total=${Buffer.byteLength(data)}`;
const blobStatus = (data) => `/v1/blobs/${sha(data)}/status`;

async function fixture(t, { host = "127.0.0.1", ...options } = {}) {
  const home = mkdtempSync(join(tmpdir(), "vk-inbox-relay-"));
  const dataDir = join(home, "inbox-relay");
  const { privateKey } = generateKeyPairSync("ed25519");
  let clock = Date.now();
  let keys = { ...CURRENT, previous: { ...OLD, until: clock + DAY } };
  let free = 5 * 1024 ** 3;
  let holds = 0;
  let releases = 0;
  const logs = [];
  const signer = createMachineSigner(privateKey.export({ format: "pem", type: "pkcs8" }), { clock: () => clock });
  const relay = createRelayServer({
    dataDir, machinePublicKey: signer.publicPem, pushToken: "legacy-push", pullToken: "legacy-pull",
    now: () => clock, freeBytes: () => free, log: (line) => logs.push(line),
    inbox: { deviceId: DEVICE, getKeys: () => keys, preventSleep: () => {
      holds += 1;
      return () => { releases += 1; };
    } },
    ...options,
  });
  t.after(async () => {
    relay.server.closeAllConnections();
    await relay.close();
    rmSync(home, { recursive: true, force: true });
  });
  if (host === "127.0.0.1") await relay.listen();
  else {
    relay.server.listen(0, host);
    await once(relay.server, "listening");
  }
  const { port } = relay.server.address();
  const url = `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
  const connection = { url, token: relay.inboxPullToken };
  function sign(method, path, { device = DEVICE, kid = CURRENT.kid, inboxKey = CURRENT.inboxKey, ts = clock } = {}) {
    return `Hifabu-Inbox v=1, device=${device}, kid=${kid}, ts=${ts}, sig=${hmac(inboxKey, `${method}\n${path}\n${ts}`)}`;
  }
  const send = (method, path, { authorization = sign(method, path), headers, body } = {}) => fetch(url + path, {
    method, headers: { ...(authorization ? { authorization } : {}), ...headers }, body,
  });
  const status = async (data) => {
    const response = await send("GET", blobStatus(data));
    assert.equal(response.status, 200);
    return response.json();
  };
  function upload(data, offset = 0, { expectContinue = false } = {}) {
    const path = blobRequest(data, offset);
    const req = request(url + path, { method: "PUT", agent: false, headers: {
      authorization: sign("PUT", path), "content-length": Buffer.byteLength(data) - offset, ...(expectContinue ? { expect: "100-continue" } : {}),
    } });
    const result = new Promise((resolve) => {
      req.once("error", (error) => resolve({ error }));
      req.once("response", (res) => {
        res.resume();
        res.once("end", () => resolve({ status: res.statusCode, headers: res.headers }));
      });
    });
    return { req, result };
  }
  const submit = (delivery) => send("POST", "/v1/deliveries", { body: JSON.stringify(delivery) });
  return { relay, home, url, port, connection, clock: () => clock, advance: (ms) => { clock += ms; }, setKeys: (value) => { keys = value; },
    free: (bytes) => { free = bytes; }, wake: () => ({ holds, releases }), logs, signer, send, sign, status, submit, upload };
}

function delivery(data, id = "dl_123456789abc") {
  return { id, group: "直连测试", manifest: { title: "收件测试" }, blobs: [{ sha256: sha(data), size: Buffer.byteLength(data), name: "test.mp4" }] };
}

async function waitForBytes(f, data, expected) {
  const until = performance.now() + 5000;
  while (performance.now() < until) {
    if ((await f.status(data)).received === expected) return;
    await wait(10);
  }
  assert.fail(`upload never reached ${expected} bytes`);
}

test("ACC-direct-01 HMAC binds method, request target, device and time, with a nonce proof and separate loopback pull", async (t) => {
  const f = await fixture(t);
  const path = blobStatus("secret");
  const proof = await f.send("GET", "/v1/ping?nonce=a%2Bb", { authorization: null });
  assert.equal(proof.status, 200);
  assert.deepEqual(await proof.json(), { deviceId: DEVICE, kid: CURRENT.kid, now: f.clock(), proof: hmac(CURRENT.inboxKey, "hifabu-inbox-proof\na+b") });

  const machine = (role, relayEnabled) => f.signer.issue({ userId: ACCOUNT, deviceId: DEVICE, role, relayEnabled, capacityBytes: 0 }).machineToken;
  for (const authorization of [null, "Bearer legacy-push", "Bearer legacy-pull", `Bearer ${machine("maker", false)}`,
    `Bearer ${machine("executor", true)}`, f.sign("GET", path, { inboxKey: OLD.inboxKey }),
    f.sign("GET", path, { device: "other" }), f.sign("PUT", path), f.sign("GET", `${path}?x=1`)]) {
    assert.equal((await f.send("GET", path, { authorization })).status, 401);
  }
  for (const ts of [f.clock() - 120_001, f.clock() + 120_001]) {
    const res = await f.send("GET", path, { authorization: f.sign("GET", path, { ts }) });
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: "clock_skew", message: "制作机和发布机的时间差超过两分钟，请校正后再试", now: f.clock() });
  }
  assert.equal((await f.send("GET", path, { authorization: f.sign("GET", path, { ts: f.clock() - 120_000 }) })).status, 200);
  assert.equal((await f.send("GET", "/v1/ping", { authorization: null })).status, 401);
  const control = `Bearer ${f.signer.relayControl("DELETE", ACCOUNT)}`;
  assert.equal((await f.send("DELETE", `/v1/control/accounts/${ACCOUNT}`, { authorization: control })).status, 404);
  assert.equal((await f.send("GET", "/v1/deliveries")).status, 401);
  assert.equal((await f.send("PUT", blobRequest("video"), { authorization: `Bearer ${f.relay.inboxPullToken}`, body: "video" })).status, 401);
  await listDeliveries({ ...f.connection, accepts: [], groupSnapshot: { device: { id: "ignored", name: "发布机" }, reportedAt: f.clock(), groups: [] } });
  const snapshot = await f.send("GET", "/v1/group-snapshot");
  assert.equal((await snapshot.json()).snapshot.device.id, DEVICE);
  await assert.rejects(getGroupSnapshot(f.connection), { status: 401 });
});

test("ACC-direct-01 previous key proofs and uploads end at the 24-hour deadline", async (t) => {
  const f = await fixture(t);
  const ping = `/v1/ping?nonce=nonce&kid=${OLD.kid}`;
  const data = "old key upload";
  const path = blobRequest(data);
  f.advance(DAY - 1);
  const proof = await f.send("GET", ping, { authorization: null });
  assert.deepEqual(await proof.json(), { deviceId: DEVICE, kid: OLD.kid, now: f.clock(), proof: hmac(OLD.inboxKey, "hifabu-inbox-proof\nnonce") });
  assert.equal((await f.send("PUT", path, { body: data, authorization: f.sign("PUT", path, OLD) })).status, 201);
  f.advance(1);
  for (const res of [await f.send("GET", ping, { authorization: null }), await f.send("PUT", path, { body: data, authorization: f.sign("PUT", path, OLD) }),
    await f.send("GET", "/v1/ping?nonce=n&kid=unknown", { authorization: null })]) {
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error, "key_changed");
  }
  f.setKeys({ ...CURRENT, inboxKey: `${CURRENT.inboxKey}=` });
  assert.equal((await f.send("GET", "/v1/ping?nonce=nonce", { authorization: null })).status, 401);
});

test("ACC-direct-01 pull token only works from IPv4 loopback, even with forwarded headers", async (t) => {
  const f = await fixture(t, { host: "::1" });
  const res = await f.send("GET", "/v1/deliveries", { authorization: `Bearer ${f.relay.inboxPullToken}`, headers: { "x-forwarded-for": "127.0.0.1" } });
  assert.equal(res.status, 401);
  assert.equal((await f.send("GET", "/v1/ping")).status, 200);
});

test("ACC-direct-03 additional listeners share upload limits and graceful shutdown", async (t) => {
  const f = await fixture(t);
  await f.relay.listenAddress("::1", f.port);
  const other = `http://[::1]:${f.port}`;
  const data = "finish on the second listener";
  const path = blobRequest(data);
  const req = request(other + path, { method: "PUT", agent: false, headers: {
    authorization: f.sign("PUT", path), "content-length": data.length,
  } });
  const response = once(req, "response");
  req.write(data.slice(0, 8));
  await waitForBytes(f, data, 8);
  const second = f.upload("a concurrent upload");
  second.req.write("a ");
  await waitForBytes(f, "a concurrent upload", 2);
  assert.equal(f.relay.inboxStats().activeUploads, 2);
  const busy = await f.send("PUT", blobRequest("third"), { body: "third" });
  assert.equal(busy.status, 503);
  const privatePath = "/v1/deliveries";
  assert.equal((await fetch(other + privatePath, { headers: { authorization: `Bearer ${f.connection.token}` } })).status, 401);
  const closed = f.relay.close();
  req.end(data.slice(8));
  second.req.end("concurrent upload");
  const [res] = await response;
  res.resume();
  assert.equal(res.statusCode, 201);
  assert.equal((await second.result).status, 201);
  await closed;
});

test("ACC-direct-01 replays stay idempotent and ingested blobs expire after 24 hours", async (t) => {
  const f = await fixture(t, { machinePublicKey: undefined, pushToken: undefined, pullToken: undefined });
  const data = "one delivery";
  const d = delivery(data);
  const path = blobRequest(data);
  assert.equal((await f.send("PUT", path, { body: data })).status, 201);
  assert.equal((await f.send("PUT", path, { body: data })).status, 200);
  const submitted = await f.submit(d);
  const again = await f.submit(d);
  assert.equal(submitted.status, 201);
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), await submitted.json());
  assert.deepEqual((await listDeliveries(f.connection)).map(({ id }) => id), [d.id]);
  await reportState({ ...f.connection, state: "ingested", id: d.id });
  f.advance(DAY - 1);
  assert.equal(f.relay.sweep().removed, 0);
  f.advance(1);
  assert.equal(f.relay.sweep().removed, 1);
  assert.equal(existsSync(f.relay.inboxBlobPath(sha(data))), false);
  const res = await f.send("GET", `/v1/deliveries/${d.id}`);
  assert.equal((await res.json()).files_purged, true);
});

test("ACC-direct-01 directory sync failure keeps the blob resumable", {
  skip: process.platform === "win32" && "requires POSIX directory fsync",
}, async (t) => {
  const f = await fixture(t);
  const data = "sync before acknowledging";
  const destination = f.relay.inboxBlobPath(sha(data));
  const fsync = fs.fsyncSync;
  let directorySyncs = 0;
  const sync = t.mock.method(fs, "fsyncSync", (fd) => {
    assert.equal(readFileSync(destination, "utf8"), data, "the completed file has been renamed before syncing the directory");
    if (++directorySyncs === 1) throw Object.assign(new Error("test directory sync failure"), { code: "EIO" });
    return fsync(fd);
  });
  syncBuiltinESMExports();
  try {
    assert.equal((await f.send("PUT", blobRequest(data), { body: data })).status, 500);
    assert.deepEqual(await f.status(data), { complete: false, received: data.length });
    assert.equal((await f.send("PUT", blobRequest(data, data.length))).status, 201);
    assert.equal(directorySyncs, 3);
  } finally {
    sync.mock.restore();
    syncBuiltinESMExports();
  }
});

test("ACC-direct-01 caps connections and uploads, authenticates before 100 Continue, and returns 507", { timeout: 8000 }, async (t) => {
  const f = await fixture(t);
  assert.equal(f.relay.server.maxConnections, 32);
  assert.equal(f.relay.server.headersTimeout, 10_000);
  const rejected = request(`${f.url}${blobRequest("invalid")}`, { method: "PUT", headers: { expect: "100-continue", "content-length": 7 } });
  rejected.once("continue", () => assert.fail("unauthenticated upload was invited to send data"));
  rejected.end();
  const [res] = await once(rejected, "response");
  res.resume();
  assert.equal(res.statusCode, 401);

  const a = f.upload("abcd", 0, { expectContinue: true });
  const b = f.upload("wxyz");
  a.req.flushHeaders();
  await once(a.req, "continue");
  a.req.write("ab");
  b.req.write("wx");
  await waitForBytes(f, "abcd", 2);
  await waitForBytes(f, "wxyz", 2);
  assert.deepEqual(f.wake(), { holds: 1, releases: 0 });
  const busy = await f.send("PUT", blobRequest("third"), { body: "third" });
  assert.equal(busy.status, 503);
  assert.ok(Number(busy.headers.get("retry-after")) > 0);
  a.req.end("cd");
  b.req.end("yz");
  assert.deepEqual((await Promise.all([a.result, b.result])).map(({ status }) => status), [201, 201]);
  assert.deepEqual(f.wake(), { holds: 1, releases: 1 });

  f.free(MIN_FREE_BYTES - 1);
  for (const low of [await f.send("PUT", blobRequest("third"), { body: "third" }), await f.submit(delivery("abcd"))]) {
    assert.equal(low.status, 507);
    assert.deepEqual(await low.json(), { error: "disk_low", message: "发布机磁盘快满了" });
  }
});

test("ACC-direct-01 caps live connections at 32", { timeout: 8000 }, async (t) => {
  const f = await fixture(t);
  const sockets = Array.from({ length: 32 }, () => connect(f.port, "127.0.0.1"));
  t.after(() => sockets.forEach((socket) => socket.destroy()));
  await Promise.all(sockets.map((socket) => once(socket, "connect")));
  const excess = connect(f.port, "127.0.0.1");
  t.after(() => excess.destroy());
  await once(excess, "close");
  assert.ok(sockets.every((socket) => !socket.destroyed));
});

test("ACC-direct-01 uploading has no whole request deadline; stalled uploads resume", { timeout: REAL_TIMEOUTS ? 390_000 : 10_000 }, async (t) => {
  const slow = await fixture(t);
  const idle = await fixture(t);
  assert.equal(slow.relay.server.requestTimeout, 0);
  assert.equal(idle.relay.server.timeout, 60_000);
  if (!REAL_TIMEOUTS) idle.relay.server.setTimeout(1000);
  await Promise.all([
    (async () => {
      const data = "abcdefg";
      const { req, result } = slow.upload(data);
      const start = performance.now();
      req.write(data[0]);
      for (const byte of data.slice(1, -1)) {
        await wait(REAL_TIMEOUTS ? 51_000 : 20);
        req.write(byte);
      }
      await wait(REAL_TIMEOUTS ? 51_000 : 20);
      if (REAL_TIMEOUTS) assert.ok(performance.now() - start > 300_000);
      req.end(data.at(-1));
      assert.equal((await result).status, 201);
    })(),
    (async () => {
      const data = "some partial upload";
      const { req, result } = idle.upload(data);
      req.write(data.slice(0, 5));
      await waitForBytes(idle, data, 5);
      assert.equal((await result).error?.code, "ECONNRESET");
      assert.deepEqual(await idle.status(data), { complete: false, received: 5 });
      assert.equal((await idle.send("PUT", blobRequest(data, 5), { body: data.slice(5) })).status, 201);
    })(),
  ]);
});

test("ACC-direct-01 corrupted completed blobs are removed during pull and the same delivery can recover", async (t) => {
  const f = await fixture(t);
  const data = "proper video";
  const path = f.relay.inboxBlobPath(sha(data));
  const d = delivery(data);
  assert.equal((await f.send("PUT", blobRequest(data), { body: data })).status, 201);
  assert.equal((await f.submit(d)).status, 201);
  writeFileSync(path, "broken video");
  assert.equal((await f.status(data)).complete, true, "simulate an existing file with corrupted contents, same size");
  const changes = new Map();
  const opts = { ...f.connection, inboxDir: join(f.home, "received"), retries: 0,
    getRecord: (id) => changes.get(id), record: (id, row) => changes.set(id, row),
    ingest: (_delivery, files) => assert.equal(readFileSync(files[sha(data)], "utf8"), data),
  };
  assert.deepEqual((await pullOnce(opts)).pending.map(({ id }) => id), [d.id]);
  assert.equal(existsSync(path), false);
  assert.ok(f.logs.some((line) => /hash_mismatch.*已删除损坏/.test(line)));
  assert.equal((await f.send("PUT", blobRequest(data), { body: data })).status, 201);
  assert.equal((await f.submit(d)).status, 200);
  const range = await f.send("GET", `/v1/blobs/${sha(data)}`, { authorization: `Bearer ${f.relay.inboxPullToken}`, headers: { range: "bytes=2-" } });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), data.slice(2));
  assert.deepEqual((await pullOnce({ ...opts, localFiles: () => [path] })).ingested, [d.id]);
});

test("ACC-direct-01 shutdown drains an in-progress request", async (t) => {
  const f = await fixture(t);
  const data = "drain";
  const { req, result } = f.upload(data);
  req.write(data[0]);
  await waitForBytes(f, data, 1);
  const closing = f.relay.close();
  assert.equal(f.relay.server.listening, false);
  req.end(data.slice(1));
  assert.equal((await result).status, 201);
  await closing;
  assert.equal(readFileSync(f.relay.inboxBlobPath(sha(data)), "utf8"), data);
});

test("ACC-direct-01 shutdown cuts off a stalled request and keeps its partial", { timeout: 15_000, skip: !REAL_TIMEOUTS && "requires HIFABU_INBOX_REAL_TIMEOUTS=1 for real-time waits" }, async (t) => {
  const f = await fixture(t);
  const data = "stalled at shutdown";
  const { req, result } = f.upload(data);
  req.write(data.slice(0, 4));
  await waitForBytes(f, data, 4);
  const start = performance.now();
  await f.relay.close();
  assert.ok(performance.now() - start >= 9900);
  assert.equal((await result).error?.code, "ECONNRESET");
  await f.relay.listen({ port: f.port });
  // Reading from disk proves that closing did not discard the bytes or commit an incomplete file.
  assert.equal(readFileSync(join(f.home, "inbox-relay", "partial", `${sha(data)}.part`), "utf8"), data.slice(0, 4));
  assert.deepEqual(await f.status(data), { complete: false, received: 4 });
  assert.equal((await f.send("PUT", blobRequest(data, 4), { body: data.slice(4) })).status, 201);
});

test("ACC-direct-01 fragmented headers are subject to a whole-header deadline", { timeout: 15_000, skip: !REAL_TIMEOUTS && "requires HIFABU_INBOX_REAL_TIMEOUTS=1 for real-time waits" }, async (t) => {
  const f = await fixture(t);
  const socket = connect(f.port, "127.0.0.1");
  t.after(() => socket.destroy());
  await once(socket, "connect");
  socket.write("GET /v1/ping HTTP/1.1\r\nHost: localhost\r\nX-Feed: ");
  const trickle = setInterval(() => socket.write("x"), 500).unref();
  t.after(() => clearInterval(trickle));
  const [reply] = await once(socket, "data");
  assert.match(reply.toString(), /^HTTP\/1\.1 408 /);
});
