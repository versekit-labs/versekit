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
import { tokenHash } from "../src/google.mjs";
import { openSamplesStore } from "../src/samples-store.mjs";
import { createCloudServer, sessionCookieName } from "../src/server.mjs";
import { callCloud, cloudRoute } from "../src/transport.mjs";
import { close, listen } from "./fake-google.mjs";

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

async function service(t) {
  const dataDir = mkdtempSync(join(tmpdir(), "hifabu-samples-"));
  let now = start;
  const clock = () => now;
  const filename = join(dataDir, "control.db");
  const control = openControlStore(filename, { clock });
  const observer = new DatabaseSync(filename, { readOnly: true });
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
  const signingKeyFile = join(dataDir, "fixture.pem");
  writeFileSync(signingKeyFile, generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const cloud = createCloudServer({ origin, dataDir, clock, ownerEmail: owner.user.email, signingKeyFile, relayUrl,
    google: { clientId: "fixture", clientSecret: "fixture" } });
  const local = await listen(cloud);
  t.after(async () => {
    observer.close();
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
  return { alice, args, bob, cloud, control, get, list, local, observer, owner, publisher, upload, send, uploadPath, uploadHeaders,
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

test("ACC-bi-12: an existing control database upgrades additively and samples purge on timer and startup", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dir = mkdtempSync(join(tmpdir(), "hifabu-samples-cleanup-"));
  const filename = join(dir, "control.db");
  let now = start;
  const clock = () => now;
  const control = openControlStore(filename, { clock });
  const user = control.signIn({ provider: "google", subject: "fixture", email: "fixture@example.test" });
  const observer = new DatabaseSync(filename, { readOnly: true });
  const schemaVersion = () => observer.prepare("PRAGMA user_version").get().user_version;
  const before = schemaVersion();
  assert.equal(observer.prepare("SELECT name FROM sqlite_schema WHERE name = 'sample'").get(), undefined);
  const options = { clock, onCleanupError: () => assert.fail("cleanup failed") };
  let samples = openSamplesStore(filename, options);
  t.after(() => {
    samples.close();
    observer.close();
    control.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(schemaVersion(), before);
  assert.equal(control.session(user.token).id, user.user.id);
  const data = { ...fixture, responsesJson: JSON.stringify(fixture.responses) };
  const idsOnDisk = () => observer.prepare("SELECT id FROM sample ORDER BY id").all().map(({ id }) => id);
  samples.save(user.user.id, data);
  now += 1;
  samples.save(user.user.id, { ...data, id: "sample-2" });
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
