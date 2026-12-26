import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openControlStore } from "../src/control-store.mjs";
import { inboxRegistrationHash } from "../src/device-inbox.mjs";
import { tokenHash } from "../src/google.mjs";
import { createCloudServer, sessionCookieName } from "../src/server.mjs";
import { callCloud, cloudRoute } from "../src/transport.mjs";
import { close, fakeGoogle, listen } from "./fake-google.mjs";

const posixKeyFile = process.platform === "win32" && "requires the cloud signing-key loader with POSIX 0600 permissions";

const bearer = (token) => ({ Authorization: `Bearer ${token}` });
const session = (token) => ({ Cookie: `${sessionCookieName}=${token}` });

test("ACC-direct-02: inbox registration is device-bound, account-scoped and written only when changed", { skip: posixKeyFile }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "hifabu-device-inbox-"));
  const dbFile = join(directory, "control.db");
  let now = 1_790_000_000_000;
  const clock = () => now;
  const origin = "http://127.0.0.1:8791";
  const google = await fakeGoogle(clock);
  const signingKeyFile = join(directory, "key.pem");
  const { privateKey } = generateKeyPairSync("ed25519");
  writeFileSync(signingKeyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const service = createCloudServer({ origin, dataDir: directory, google: google.config, signingKeyFile, clock });
  const base = await listen(service);
  const db = new DatabaseSync(dbFile);
  t.after(async () => {
    db.close();
    await close(service);
    await close(google.server);
    rmSync(directory, { recursive: true, force: true });
  });
  const command = (name, args, headers) => callCloud(base, name, args, { Origin: origin, ...headers });
  const store = openControlStore(dbFile, { clock });
  const signIn = (subject) => store.signIn({ provider: "google", subject, email: `${subject}@example.test` });
  const add = (account, name, role) => {
    const refreshToken = randomBytes(32).toString("base64url");
    const id = store.addMachine(account.user.id, { name, role, refreshTokenHash: tokenHash(refreshToken) });
    return { id, name, headers: bearer(refreshToken) };
  };
  const alice = signIn("alice");
  const bob = signIn("bob");
  const publisher = add(alice, "剪辑室", "executor");
  const spare = add(alice, "楼上", "executor");
  const maker = add(alice, "工作台", "maker");
  const otherPublisher = add(bob, "隔壁", "executor");
  const otherMaker = add(bob, "书房", "maker");
  store.close();

  db.exec(`
    CREATE TABLE inbox_writes (operation TEXT);
    CREATE TRIGGER inbox_add AFTER INSERT ON device_inbox BEGIN INSERT INTO inbox_writes VALUES ('insert'); END;
    CREATE TRIGGER inbox_update AFTER UPDATE ON device_inbox BEGIN INSERT INTO inbox_writes VALUES ('update'); END;
  `);
  const writes = () => db.prepare("SELECT operation FROM inbox_writes ORDER BY rowid").all().map(({ operation }) => operation);
  const saved = (device) => db.prepare("SELECT registration FROM device_inbox WHERE device_id = ?").get(device.id);
  const refresh = (device, args = {}) => command("device.refresh", args, device.headers);
  const register = (device, args) => command("device.inbox.register", args, device.headers);
  const list = (device) => command("device.inbox.list", {}, device.headers);
  const inbox = {
    v: 1, port: 55123, addresses: ["100.64.0.1", "fd7a:115c:a1e0::1"],
    kid: "current", inboxKey: randomBytes(32).toString("base64url"),
    previous: { kid: "previous", inboxKey: randomBytes(32).toString("hex"), until: now + 86_400_000 },
  };
  const snapshot = {
    device: { id: otherPublisher.id, name: "Untrusted device label" }, reportedAt: now,
    features: ["direct-inbox", "publish-times", "cut-covers"],
    groups: [{ name: "示例", default: true, accounts: [
      { platform: "tiktok", name: "样例账号", backend: "tiktok-api", state: "needs_login", cookie: "private-cookie", id: "private-id" },
    ] }],
  };
  const registration = (inbox, groupSnapshot) => ({
    inbox, groupSnapshot, inboxHash: inboxRegistrationHash(inbox, groupSnapshot),
  });
  const body = registration(inbox, snapshot);
  assert.equal(inboxRegistrationHash(inbox, { ...snapshot, reportedAt: now + 1 }), body.inboxHash);
  assert.equal(inboxRegistrationHash(Object.fromEntries(Object.entries(inbox).reverse()), snapshot), body.inboxHash);
  assert.notEqual(inboxRegistrationHash({ ...inbox, previous: { ...inbox.previous, until: now } }, snapshot), body.inboxHash);

  const refreshHint = await refresh(publisher, { inboxHash: body.inboxHash });
  assert.equal(refreshHint.inboxRegistrationRequired, true);
  assert.equal(refreshHint.relayEnabled, false);
  assert.deepEqual(writes(), [], "refresh only asks for registration metadata");
  assert.deepEqual(await list(maker), { publishers: [] });
  await assert.rejects(list(publisher), { status: 403, code: "device_inbox_role_required" });
  await assert.rejects(list({ headers: session(alice.token) }), { status: 401, code: "device_inactive" });
  await assert.rejects(list({ headers: bearer(refreshHint.machineToken) }), { status: 401, code: "device_inactive" });
  await assert.rejects(register(maker, body), { status: 403, code: "device_inbox_role_required" });
  const forgedTarget = await fetch(new URL(cloudRoute("device.inbox.register").path, base), {
    method: "POST", headers: { Origin: origin, ...publisher.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, deviceId: otherPublisher.id }),
  });
  assert.equal(forgedTarget.status, 400);
  await assert.rejects(register(publisher, { ...body, inboxHash: "0".repeat(64) }), { status: 400, code: "device_inbox_invalid" });
  await assert.rejects(register(publisher, registration({ ...inbox, addresses: ["127.0.0.1"] }, snapshot)), {
    status: 400, code: "device_inbox_invalid",
  });
  assert.deepEqual(writes(), []);

  assert.deepEqual(await register(publisher, body), { registered: true });
  assert.equal(saved(otherPublisher), undefined, "the snapshot cannot choose another device");
  const [entry] = (await list(maker)).publishers;
  assert.deepEqual(entry, {
    deviceId: publisher.id, name: publisher.name, lastSeenAt: now, inbox,
    groupSnapshot: {
      device: { id: publisher.id, name: publisher.name }, reportedAt: now,
      features: ["cut-covers", "publish-times", "direct-inbox"],
      groups: [{ name: "示例", default: true, accounts: [
        { platform: "tiktok", name: "样例账号", backend: "tiktok-api", state: "needs_login" },
      ] }],
    },
  });
  assert.deepEqual(await list(otherMaker), { publishers: [] });
  await assert.rejects(command("device.list", {}, maker.headers), { status: 401, code: "session_required" });
  const listed = (await command("device.list", {}, session(alice.token))).machines;
  assert.deepEqual(listed.map(({ id }) => id).sort(), [publisher.id, maker.id, spare.id].sort());
  for (const device of listed) {
    assert.deepEqual(Object.keys(device).sort(), ["createdAt", "id", "lastSeenAt", "name", "role"]);
  }

  const before = saved(publisher).registration;
  now += 3_600_000;
  for (const args of [{ inboxHash: body.inboxHash }, { inboxHash: body.inboxHash }, {}]) {
    assert.equal(Object.hasOwn(await refresh(publisher, args), "inboxRegistrationRequired"), false);
  }
  await register(publisher, registration(inbox, { ...snapshot, reportedAt: now }));
  assert.deepEqual(writes(), ["insert"], "unchanged refreshes and registration retries do not write the inbox table");
  assert.equal(saved(publisher).registration, before);
  assert.equal((await list(maker)).publishers[0].lastSeenAt, now, "refresh still updates last_seen_at");
  assert.equal((await refresh(spare, { inboxHash: body.inboxHash })).inboxRegistrationRequired, true);

  const updated = registration(inbox, { ...snapshot, groups: [], reportedAt: now });
  assert.equal((await refresh(publisher, { inboxHash: updated.inboxHash })).inboxRegistrationRequired, true);
  assert.deepEqual(writes(), ["insert"], "a new hash alone leaves the old registration in place");
  await register(publisher, updated);
  assert.deepEqual(writes(), ["insert", "update"]);
  assert.deepEqual((await list(maker)).publishers[0].groupSnapshot.groups, []);
  await register(otherPublisher, body);
  assert.deepEqual((await list(otherMaker)).publishers.map(({ deviceId }) => deviceId), [otherPublisher.id]);
  assert.deepEqual((await list(maker)).publishers.map(({ deviceId }) => deviceId), [publisher.id]);

  await command("device.revoke.self", {}, publisher.headers);
  assert.equal(saved(publisher), undefined);
  assert.deepEqual(await list(maker), { publishers: [] });
  await assert.rejects(register(publisher, body), { status: 401, code: "device_inactive" });
  await command("device.revoke", { deviceId: otherPublisher.id }, session(bob.token));
  assert.equal(saved(otherPublisher), undefined);
  assert.deepEqual(await list(otherMaker), { publishers: [] });
  await command("device.revoke.self", {}, maker.headers);
  await assert.rejects(list(maker), { status: 401, code: "device_inactive" });
});
