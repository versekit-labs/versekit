import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { openControlStore } from "../src/control-store.mjs";
import { inboxRegistrationHash } from "../src/device-inbox.mjs";
import { tokenHash } from "../src/google.mjs";
import { openSamplesStore, sampleQuotas } from "../src/samples-store.mjs";
import { createCloudServer, sessionCookieName } from "../src/server.mjs";
import { callCloud, cloudRoute } from "../src/transport.mjs";
import { close, fakeGoogle, listen } from "./fake-google.mjs";

const posixKeyFile = process.platform === "win32" && "requires the cloud signing-key loader with POSIX 0600 permissions";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const origin = "https://cloud.example.test";
const day = 86_400_000;
const start = 1_790_000_000_000;
const maxBytes = 2 * 1024 * 1024;
const cookie = ({ token }) => ({ Cookie: `${sessionCookieName}=${token}` });
const fixture = {
  id: "sample-1", platform: "bilibili", capturedAt: start - day,
  responses: [{ request: { method: "GET", host: "api.bilibili.com", path: "/fixture" }, response: { data: { uid: "<x>", views: 12 } } }],
};

async function service(t, { quotas, damaged = false, google } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "hifabu-samples-"));
  let now = start;
  const clock = () => now;
  const filename = join(dataDir, "control.db");
  const control = openControlStore(filename, { clock });
  const samplesPath = join(dataDir, "samples.db");
  if (damaged) writeFileSync(samplesPath, "not a database");
  const signIn = (subject) => control.signIn({ provider: "google", subject, email: `${subject}@example.test` });
  const alice = signIn("alice");
  const bob = signIn("bob");
  const owner = signIn("owner");
  const createMachine = (account, role) => {
    const token = randomBytes(32).toString("base64url");
    control.addMachine(account.user.id, { name: "fixture", role, refreshTokenHash: tokenHash(token) });
    return { token, headers: { Authorization: `Bearer ${token}` } };
  };
  const publisher = createMachine(alice, "executor");
  const relay = createServer((_req, res) => res.end('{"deleted":true}'));
  const relayUrl = await listen(relay);
  const signingKeyFile = posixKeyFile ? undefined : join(dataDir, "fixture.pem");
  if (signingKeyFile) writeFileSync(signingKeyFile, generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const cloud = createCloudServer({ origin, dataDir, clock, ownerEmail: owner.user.email, signingKeyFile, relayUrl,
    google: google ?? { clientId: "fixture", clientSecret: "fixture" }, sampleQuotas: quotas });
  const observer = damaged ? null : new DatabaseSync(samplesPath, { readOnly: true });
  const local = await listen(cloud);
  t.after(async () => {
    observer?.close();
    control.close();
    await Promise.all([close(cloud), close(relay)]);
    rmSync(dataDir, { recursive: true, force: true });
  });
  const args = { accountId: alice.user.id, id: fixture.id };
  const list = (account = alice, auth = owner) => callCloud(local, "admin.samples.list", { accountId: account.user.id }, cookie(auth));
  const get = (params = args, auth = owner) => callCloud(local, "admin.samples.get", params, cookie(auth));
  const uploadPath = cloudRoute("samples.push").path;
  const uploadHeaders = { Origin: origin, "Content-Type": "application/json", ...publisher.headers };
  const send = (body, headers = {}, options = {}) => fetch(local + uploadPath, {
    method: "POST", body, headers: { ...uploadHeaders, ...headers }, ...options,
  });
  const upload = (sample = fixture, device = publisher) => send(JSON.stringify(sample), device.headers);
  return { alice, args, bob, cloud, control, get, list, local, observer, owner, publisher, samplesPath, upload, send, uploadPath, uploadHeaders,
    signIn, createMachine, advance: (ms) => { now += ms; } };
}

test("ACC-bi-12: samples belong to the uploader's account and only loopback owner operations can read them", { skip: posixKeyFile }, async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const s = await service(t);
  const maker = s.createMachine(s.alice, "maker");
  const otherPublisher = s.createMachine(s.bob, "executor");
  assert.equal((await s.send(JSON.stringify(fixture), { Origin: "https://wrong.example.test" })).status, 403);
  assert.equal((await s.send(JSON.stringify(fixture), { Authorization: "", ...cookie(s.alice) })).status, 401);
  assert.equal((await s.upload(fixture, maker)).status, 403);
  assert.equal((await s.upload({ ...fixture, userId: s.bob.user.id })).status, 400);

  const receipt = await (await s.upload()).json();
  assert.deepEqual(receipt, { id: fixture.id, expiresAt: start + 30 * day });
  s.advance(day);
  assert.deepEqual(await (await s.upload()).json(), receipt, "retry does not extend the retention period");
  assert.equal((await s.upload({ ...fixture, platform: "douyin" })).status, 409);
  await assert.rejects(s.get({ ...s.args, accountId: s.bob.user.id }), { status: 404, code: "samples_not_found" });
  assert.equal((await s.upload({ ...fixture, platform: "douyin" }, otherPublisher)).status, 200);
  const other = await s.get({ ...s.args, accountId: s.bob.user.id });
  assert.equal(other.platform, "douyin", "the same sample id is independent across accounts");

  const expected = { id: fixture.id, platform: fixture.platform, capturedAt: fixture.capturedAt,
    uploadedAt: start, expiresAt: receipt.expiresAt };
  assert.deepEqual(await s.list(), { samples: [expected] });
  assert.deepEqual(await s.get(), { ...expected, responses: fixture.responses });
  await assert.rejects(s.list(s.bob, s.alice), { status: 403, code: "owner_required" });
  await assert.rejects(s.get(s.args, s.alice), { status: 403, code: "owner_required" });
  await assert.rejects(callCloud(s.local, "admin.samples.get", s.args, s.publisher.headers), { status: 403, code: "owner_required" });
  const getPath = cloudRoute("admin.samples.get", s.args).path;
  const proxyRequest = request(s.local + getPath, { headers: { Host: new URL(origin).host, ...cookie(s.owner) } });
  proxyRequest.end();
  const [viaProxy] = await once(proxyRequest, "response");
  assert.equal(viaProxy.statusCode, 404);
  assert.equal(JSON.parse(await text(viaProxy)).error_code, "samples_not_found");

  const env = { ...process.env, HIFABU_ORIGIN: origin, HIFABU_PORT: new URL(s.local).port, HIFABU_SESSION_TOKEN: s.owner.token };
  assert.deepEqual(JSON.parse((await exec(process.execPath, [cli, "samples", "list", s.args.accountId], { env })).stdout), { samples: [expected] });
  assert.deepEqual(JSON.parse((await exec(process.execPath, [cli, "samples", "get", s.args.accountId, s.args.id], { env })).stdout),
    { ...expected, responses: fixture.responses });

  s.advance(29 * day);
  const renewed = s.signIn("owner");
  assert.deepEqual(await s.list(s.alice, renewed), { samples: [] }, "expired rows are hidden before the sweep");
  await assert.rejects(s.get(s.args, renewed), { status: 404, code: "samples_not_found" });
  assert.deepEqual(await callCloud(s.local, "user.delete", { accountId: s.bob.user.id, confirmEmail: s.bob.user.email },
    { ...cookie(renewed), Origin: origin }), { deleted: true });
  assert.equal(s.observer.prepare("SELECT count(*) AS n FROM sample WHERE user_id = ?").get(s.bob.user.id).n, 0);
  const failure = log.mock.calls.find(({ arguments: [line] }) => typeof line === "string" && line.includes('"error_code":"samples_id_conflict"'));
  assert.ok(failure, "the conflict is recorded in the service journal");
  const entry = JSON.parse(failure.arguments[0]);
  assert.equal(entry.event, "samples.request.failed");
  assert.ok(entry.message);
});

test("ACC-bi-12: the 2 MiB boundary is measured over the whole UTF-8 upload, including chunked bodies", { skip: posixKeyFile }, async (t) => {
  t.mock.method(console, "error", () => {});
  const s = await service(t);
  const empty = JSON.stringify({ ...fixture, responses: [{ field: "" }] });
  const available = maxBytes - Buffer.byteLength(empty);
  const field = "字".repeat(Math.floor(available / 3)) + "x".repeat(available % 3);
  const boundary = JSON.stringify({ ...fixture, responses: [{ field }] });
  assert.equal(Buffer.byteLength(boundary), maxBytes);
  assert.equal((await s.send(boundary)).status, 200);
  const chunks = new ReadableStream({ start(controller) {
    controller.enqueue(Buffer.from(boundary));
    controller.enqueue(Buffer.from(" "));
    controller.close();
  } });
  const overflow = await s.send(chunks, {}, { duplex: "half" });
  assert.equal(overflow.status, 413);
  assert.equal((await overflow.json()).error_code, "samples_too_large");
  for (const body of ["{", JSON.stringify({ ...fixture, responses: [] }),
    JSON.stringify({ ...fixture, responses: Array.from({ length: 31 }, () => ({})) })]) {
    assert.equal((await s.send(body)).status, 400);
  }
  assert.equal((await s.send(boundary, { "Content-Encoding": "gzip" })).status, 400);
  assert.equal((await s.list()).samples.length, 1);
});

test("ACC-bi-12: revoking a device during upload prevents the write", { skip: posixKeyFile }, async (t) => {
  const s = await service(t);
  const received = once(s.cloud, "request");
  const req = request(s.local + s.uploadPath, { method: "POST", headers: s.uploadHeaders });
  req.flushHeaders();
  await received;
  assert.equal(s.control.revokeOwnMachine(s.publisher.token), true);
  req.end(JSON.stringify(fixture));
  const [res] = await once(req, "response");
  assert.equal(res.statusCode, 401);
  assert.equal(JSON.parse(await text(res)).error_code, "device_inactive");
  assert.deepEqual(await s.list(), { samples: [] });
});

test("ACC-cloud-13: samples purge on timer and startup", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dir = mkdtempSync(join(tmpdir(), "hifabu-samples-cleanup-"));
  const filename = join(dir, "samples.db");
  let now = start;
  const clock = () => now;
  const options = { clock, onCleanupError: () => assert.fail("cleanup failed") };
  let samples = openSamplesStore(filename, options);
  const observer = new DatabaseSync(filename, { readOnly: true });
  t.after(() => {
    samples.close();
    observer.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const data = { ...fixture, responsesJson: JSON.stringify(fixture.responses) };
  const idsOnDisk = () => observer.prepare("SELECT id FROM sample ORDER BY id").all().map(({ id }) => id);
  samples.save("account", data);
  now += 1;
  samples.save("account", { ...data, id: "sample-2" });
  now = start + 30 * day - 1;
  t.mock.timers.tick(day);
  assert.deepEqual(idsOnDisk(), [fixture.id, "sample-2"]);
  now += 1;
  t.mock.timers.tick(1);
  assert.deepEqual(idsOnDisk(), ["sample-2"]);
  samples.close();
  now += 1;
  samples = openSamplesStore(filename, options);
  assert.deepEqual(idsOnDisk(), []);
});

test("ACC-cloud-13: concurrent uploads stop at 20 per account and reset at UTC midnight", async (t) => {
  t.mock.method(console, "error", () => {});
  const s = await service(t);
  s.advance(day - start % day - 1);
  const sample = (n) => ({ ...fixture, id: `quota-${n}` });
  const responses = await Promise.all(Array.from({ length: 25 }, (_, n) => s.upload(sample(n))));
  const accepted = responses.flatMap((res, n) => res.ok ? [n] : []);
  assert.equal(accepted.length, 20);
  for (const res of responses.filter((res) => !res.ok)) {
    assert.equal(res.status, 429);
    assert.deepEqual(await res.json(), { error_code: "samples_daily_quota", message: "今天的样本已经够了，明天再发" });
  }
  assert.equal((await s.upload(sample(accepted[0]))).status, 200, "a retry is accepted while the quota is full");
  assert.equal((await s.list()).samples.length, 20);
  const bobPublisher = s.createMachine(s.bob, "executor");
  assert.equal((await s.upload(sample(0), bobPublisher)).status, 200);
  s.advance(1);
  assert.equal((await s.upload(sample(25))).status, 200);
  assert.equal((await s.list()).samples.length, 21);
});

test("ACC-cloud-13: account and global storage limits include UTF-8 bytes and never evict existing samples", async (t) => {
  assert.deepEqual(sampleQuotas, { dailyCount: 20, accountBytes: 40 * 1024 ** 2, totalBytes: 1024 ** 3 });
  const payload = [{ field: "字" }];
  const bytes = Buffer.byteLength(JSON.stringify(payload));
  const log = t.mock.method(console, "error", () => {});
  const s = await service(t, { quotas: { ...sampleQuotas, accountBytes: 2 * bytes, totalBytes: 3 * bytes } });
  const sample = (id) => ({ ...fixture, id, responses: payload });
  assert.equal((await s.upload(sample("one"))).status, 200);
  const two = await (await s.upload(sample("two"))).json();
  const accountFull = await s.upload(sample("three"));
  assert.equal(accountFull.status, 507);
  assert.deepEqual(await accountFull.json(), {
    error_code: "samples_account_quota", message: "样本存满了，旧的满 30 天会自动清掉，到时再发",
  });
  const bobPublisher = s.createMachine(s.bob, "executor");
  assert.equal((await s.upload(sample("one"), bobPublisher)).status, 200);
  const totalFull = await s.upload(sample("two"), bobPublisher);
  assert.equal(totalFull.status, 503);
  assert.deepEqual(await totalFull.json(), { error_code: "samples_total_quota", message: "服务器暂时收不了样本，过几天再试" });
  assert.deepEqual(await (await s.upload(sample("two"))).json(), two);
  assert.equal((await s.list()).samples.length, 2);
  assert.equal((await s.list(s.bob)).samples.length, 1);
  assert.equal(log.mock.calls.filter(({ arguments: [line] }) => JSON.parse(line).error_code === "samples_total_quota").length, 1);
  const admin = await fetch(s.local + "/admin", { headers: cookie(s.owner) });
  assert.equal(admin.status, 200);
  assert.match(await admin.text(), /样本服务最近一次因总量达到上限拒收/);
});

test("ACC-cloud-13: a failed source commit leaves the old table and the copy can safely resume", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hifabu-sample-migration-"));
  const legacyPath = join(dir, "control.db");
  const filename = join(dir, "samples.db");
  const clock = () => start;
  const control = openControlStore(legacyPath, { clock });
  const legacy = new DatabaseSync(legacyPath);
  const readCopy = () => {
    const db = new DatabaseSync(filename, { readOnly: true });
    try {
      return db.prepare("SELECT user_id, id, platform, captured_at, uploaded_at, expires_at, responses_json FROM sample ORDER BY user_id, id").all();
    } finally {
      db.close();
    }
  };
  t.after(() => {
    legacy.close();
    control.close();
    rmSync(dir, { recursive: true, force: true });
  });
  legacy.exec(`
    CREATE TABLE sample (
      user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
      id TEXT NOT NULL, platform TEXT NOT NULL, captured_at INTEGER NOT NULL, uploaded_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, responses_json TEXT NOT NULL, PRIMARY KEY (user_id, id)
    ) STRICT;
    CREATE INDEX sample_user_uploaded ON sample(user_id, uploaded_at DESC, id);
    CREATE INDEX sample_expiry ON sample(expires_at);
    CREATE TABLE block_drop (
      user_id TEXT, id TEXT, FOREIGN KEY (user_id, id) REFERENCES sample(user_id, id) DEFERRABLE INITIALLY DEFERRED
    );
  `);
  const alice = control.signIn({ provider: "google", subject: "alice", email: "alice@example.test" });
  const bob = control.signIn({ provider: "google", subject: "bob", email: "bob@example.test" });
  const insert = legacy.prepare("INSERT INTO sample VALUES (?, ?, ?, ?, ?, ?, ?)");
  for (const { user } of [alice, bob]) {
    insert.run(user.id, fixture.id, fixture.platform, fixture.capturedAt, start, start + 30 * day,
      JSON.stringify([{ owner: user.email, responses: fixture.responses }]));
  }
  legacy.prepare("INSERT INTO block_drop VALUES (?, ?)").run(alice.user.id, fixture.id);
  const oldRows = () => legacy.prepare("SELECT * FROM sample ORDER BY user_id, id").all();
  const expected = oldRows();
  const version = legacy.prepare("PRAGMA user_version").get();
  const options = { legacyPath, clock, onCleanupError: () => assert.fail("cleanup failed") };
  assert.throws(() => openSamplesStore(filename, options), /FOREIGN KEY constraint failed/);
  assert.deepEqual(oldRows(), expected, "the source transaction was rolled back");
  assert.deepEqual(readCopy(), expected, "the destination was already committed");

  legacy.exec("DROP TABLE block_drop;");
  const dest = new DatabaseSync(filename);
  try {
    const update = dest.prepare("UPDATE sample SET responses_json = ? WHERE user_id = ?");
    update.run("[]", expected[0].user_id);
    assert.throws(() => openSamplesStore(filename, options), /样本内容与旧库不一致/);
    assert.deepEqual(oldRows(), expected, "a conflicting destination cannot retire the source");
    update.run(expected[0].responses_json, expected[0].user_id);
  } finally {
    dest.close();
  }
  openSamplesStore(filename, options).close();
  assert.equal(legacy.prepare("SELECT name FROM sqlite_schema WHERE name = 'sample'").get(), undefined);
  assert.deepEqual(legacy.prepare("PRAGMA user_version").get(), version);
  assert.equal(control.session(alice.token).id, alice.user.id);
  openSamplesStore(filename, options).close();
  assert.deepEqual(readCopy(), expected);
});

test("ACC-cloud-13: a damaged sample database does not prevent login or supported device operations", async (t) => {
  t.mock.method(console, "error", () => {});
  const google = await fakeGoogle(() => start);
  t.after(() => close(google.server));
  const s = await service(t, { damaged: true, google: google.config });
  const begin = await fetch(s.local + "/login/google", {
    method: "POST", redirect: "manual", headers: { Origin: origin }, body: new URLSearchParams(),
  });
  assert.equal(begin.status, 303);
  const provider = await fetch(begin.headers.get("Location"), { redirect: "manual" });
  const callback = new URL(provider.headers.get("Location"));
  const login = await fetch(s.local + callback.pathname + callback.search, {
    redirect: "manual", headers: { Cookie: begin.headers.getSetCookie()[0].split(";")[0] },
  });
  assert.equal(login.status, 303);
  const session = login.headers.getSetCookie().find((entry) => entry.startsWith(sessionCookieName + "="));
  assert.ok(session);
  const account = await fetch(s.local + "/account", { headers: { Cookie: session.split(";")[0] } });
  assert.equal(account.status, 200);
  assert.match(await account.text(), /creator@example\.test/);

  await assert.rejects(s.list(), { status: 503, code: "samples_unavailable" });
  assert.equal((await s.upload()).status, 503);
  if (!posixKeyFile) {
    const publisherHeaders = { Origin: origin, ...s.publisher.headers };
    const refresh = await callCloud(s.local, "device.refresh", {}, publisherHeaders);
    assert.ok(refresh.machineToken);
    const inbox = { v: 1, port: 55123, addresses: ["100.64.0.1"], kid: "fixture", inboxKey: randomBytes(32).toString("base64url") };
    const groupSnapshot = { reportedAt: start, groups: [], features: ["direct-inbox"] };
    const registration = { inbox, groupSnapshot, inboxHash: inboxRegistrationHash(inbox, groupSnapshot) };
    assert.deepEqual(await callCloud(s.local, "device.inbox.register", registration, publisherHeaders), { registered: true });
    const maker = s.createMachine(s.alice, "maker");
    const { publishers } = await callCloud(s.local, "device.inbox.list", {}, maker.headers);
    assert.deepEqual(publishers.map((entry) => entry.inbox), [inbox]);
  }
  rmSync(s.samplesPath);
  assert.equal((await s.upload()).status, 200, "the repaired sample store can be opened without restarting login");
});
