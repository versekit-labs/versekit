import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { openControlStore } from "../src/control-store.mjs";
import { tokenHash } from "../src/google.mjs";
import { createCloudServer, sessionCookieName } from "../src/server.mjs";
import { openStatsStore } from "../src/stats-store.mjs";
import { callCloud, cloudRoute } from "../src/transport.mjs";
import { close, fakeGoogle, listen } from "./fake-google.mjs";

const posixKeyFile = process.platform === "win32" && "requires the cloud signing-key loader with POSIX 0600 permissions";

const hour = 3_600_000;
const day = 24 * hour;
const bearer = (token) => ({ Authorization: `Bearer ${token}` });
const keyOf = (name) => createHash("sha256").update(`hifabu-account\nbilibili\n${name}`).digest("hex");
const main = keyOf("main");
const side = keyOf("side");

async function service(t) {
  const directory = mkdtempSync(join(tmpdir(), "hifabu-stats-"));
  const dbFile = join(directory, "control.db");
  let now = 1_790_000_000_000;
  const clock = () => now;
  const google = await fakeGoogle(clock);
  const signingKeyFile = join(directory, "key.pem");
  writeFileSync(signingKeyFile, generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const relayServer = createServer((req, res) => res.end(JSON.stringify({ deleted: true, usedBytes: 0, freeBytes: 0 })));
  const relay = await listen(relayServer);
  // The CLI sends the address it talks to as Origin, so the service is configured with the real port.
  const listener = createServer();
  const origin = await listen(listener);
  const options = { origin, dataDir: directory, google: google.config, signingKeyFile, relayUrl: relay, ownerEmail: "owner@example.test", clock };
  let cloud = createCloudServer(options);
  listener.on("request", (req, res) => cloud.emit("request", req, res));
  const store = openControlStore(dbFile, { clock });
  const stats = new DatabaseSync(join(directory, "stats.db"));
  t.after(async () => {
    stats.close();
    store.close();
    await close(listener);
    cloud.emit("close");
    await close(google.server);
    await close(relayServer);
    rmSync(directory, { recursive: true, force: true });
  });
  const signIn = (subject) => store.signIn({ provider: "google", subject, email: `${subject}@example.test` });
  const add = (account, name, role) => {
    now += 1;
    const token = randomBytes(32).toString("base64url");
    const id = store.addMachine(account.user.id, { name, role, refreshTokenHash: tokenHash(token) });
    return { id, token, headers: bearer(token) };
  };
  const command = (name, args, headers) => callCloud(origin, name, args, { Origin: origin, ...headers });
  const send = (name, body, headers) => fetch(new URL(cloudRoute(name).path, origin), {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json", ...headers }, body,
  });
  const count = (table, userId) => stats.prepare(`SELECT count(*) AS n FROM ${table} WHERE user_id = ?`).get(userId).n;
  return {
    directory, origin, store, stats, signIn, add, command, send, count, relay,
    async cli(args, device, input) {
      const child = spawn(process.execPath, [fileURLToPath(new URL("../src/cli.mjs", import.meta.url)), ...args], {
        env: { ...process.env, HIFABU_ORIGIN: origin, HIFABU_DEVICE_CREDENTIAL: device.token },
      });
      child.stdin.end(JSON.stringify(input));
      return JSON.parse(await text(child.stdout));
    },
    push: (device, args) => command("stats.push", args, device.headers),
    query: (device, args = {}) => command("stats.query", args, device.headers),
    now: () => now,
    advance: (ms) => { now += ms; },
    async restart() {
      cloud.emit("close");
      cloud = createCloudServer(options);
    },
  };
}

const post = (at, extra = {}) => ({ platform: "bilibili", accountKey: main, externalId: "BV1", at, ...extra });
const account = (accountKey, extra = {}) => ({ platform: "bilibili", accountKey, state: "ok", ...extra });

test("ACC-data-06: machine credential decides user, device and role", { skip: posixKeyFile }, async (t) => {
  const s = await service(t);
  const alice = s.signIn("alice");
  const bob = s.signIn("bob");
  const publisher = s.add(alice, "剪辑室", "executor");
  const maker = s.add(alice, "工作台", "maker");
  const otherPublisher = s.add(bob, "隔壁", "executor");
  const otherMaker = s.add(bob, "书房", "maker");
  const at = s.now();
  const batch = { posts: [post(at, { title: "第一期", publishedAt: at, delivery: { scope: "project", workKey: "p1/ep1" } })] };

  assert.deepEqual((await s.cli(["stats", "push"], publisher, batch)).results, { posts: ["accepted"] });
  assert.equal((await s.cli(["stats", "query"], maker, {})).posts[0].title, "第一期");
  for (const args of [{}, { workKeys: ["p1/ep1"] }]) assert.deepEqual((await s.query(otherMaker, args)).posts, []);
  await s.push(otherPublisher, { posts: [post(at + 1, { title: "别人的", publishedAt: at })] });
  assert.equal((await s.query(maker)).posts[0].title, "第一期", "the same external id stays in its own user");

  await assert.rejects(s.push(maker, batch), { status: 403, code: "device_role_required" });
  await assert.rejects(s.query(publisher), { status: 403, code: "device_role_required" });
  await assert.rejects(s.command("stats.query", {}, { Cookie: `${sessionCookieName}=${alice.token}` }), { status: 401 });
  const refreshed = await s.command("device.refresh", {}, publisher.headers);
  await assert.rejects(s.command("stats.push", batch, bearer(refreshed.machineToken)), { status: 401, code: "device_inactive" });

  for (const forged of [{ user_id: bob.user.id }, { userId: bob.user.id }, { deviceId: otherPublisher.id }]) {
    const response = await s.send("stats.push", JSON.stringify({ ...batch, ...forged }), publisher.headers);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).field, Object.keys(forged)[0]);
    const nested = await s.send("stats.push", JSON.stringify({ posts: [{ ...batch.posts[0], ...forged }] }), publisher.headers);
    assert.equal(nested.status, 400);
  }

  await s.command("device.revoke.self", {}, publisher.headers);
  await assert.rejects(s.push(publisher, batch), { status: 401, code: "device_inactive" });
  assert.equal((await s.query(maker)).posts.length, 1, "data belongs to the user and outlives the device");
  await s.command("device.revoke.self", {}, maker.headers);
  await assert.rejects(s.query(maker), { status: 401, code: "device_inactive" });
});

test("ACC-data-06: bounded gzip body and field whitelist", { skip: posixKeyFile }, async (t) => {
  const s = await service(t);
  const alice = s.signIn("alice");
  const publisher = s.add(alice, "剪辑室", "executor");
  const maker = s.add(alice, "工作台", "maker");
  const at = s.now();
  const gzip = { ...publisher.headers, "Content-Encoding": "gzip" };

  const big = JSON.stringify({ posts: Array.from({ length: 40 }, (_, i) => post(at, { externalId: `BV${i}`, title: "题".repeat(200) })) });
  assert.ok(Buffer.byteLength(big) > 2048, "the ordinary 2048 byte limit does not apply");
  assert.equal((await s.send("stats.push", gzipSync(big), gzip)).status, 200);
  const answer = await s.send("stats.query", "{}", maker.headers);
  assert.equal(answer.headers.get("content-encoding"), "gzip");
  assert.equal((await answer.json()).posts.length, 40);

  for (const [body, headers] of [
    [randomBytes(1024 * 1024 + 1), gzip],
    [gzipSync(Buffer.alloc(8 * 1024 * 1024 + 1, 0x20)), gzip],
    [Buffer.alloc(1024 * 1024 + 1, 0x20), publisher.headers],
  ]) {
    const response = await s.send("stats.push", body, headers);
    assert.equal(response.status, 413);
    assert.equal((await response.json()).error_code, "stats_too_large");
  }
  assert.equal((await s.send("stats.push", "not gzip", gzip)).status, 400);
  assert.equal((await s.send("stats.push", "{}", { ...publisher.headers, "Content-Encoding": "br" })).status, 400);

  const before = (await s.query(maker)).version;
  const comment = { platform: "bilibili", externalId: "BV1", at, comments: [{ text: "好看", likes: 2, at }] };
  const detail = { platform: "bilibili", externalId: "BV1", at };
  for (const [kind, record, field] of [
    ["posts", post(at, { metrics: { play: 1, coin: 2 } }), "metrics.coin"],
    ["posts", post(at, { metrics: { play: "1" } }), "metrics.play"],
    ["posts", post(at, { metrics: { play: null } }), "metrics.play"],
    ["posts", post(at, { checkpoints: { h1: {} } }), "checkpoints.h1"],
    ["posts", post(at, { title: "题".repeat(201) }), "title"],
    ["posts", post(at, { handle: "name" }), "handle"],
    ["posts", { platform: "bilibili", accountKey: main, at }, "externalId"],
    ["accounts", account(main, { name: "name" }), "name"],
    ["details", { ...detail, retention: { s4: 0.5 } }, "retention.s4"],
    ["details", { ...detail, sources: [{ source: "首页", play: 1 }] }, "sources[0].play"],
    ["comments", { ...comment, comments: Array(21).fill({ text: "好" }) }, "comments"],
    ["comments", { ...comment, comments: [{ text: "长".repeat(501) }] }, "comments[0].text"],
    ["comments", { ...comment, comments: [{ text: "好", author: "someone" }] }, "comments[0].author"],
  ]) {
    const valid = kind === "posts" ? post(at, { externalId: "BV-new" }) : null;
    const response = await s.send("stats.push", JSON.stringify({ [kind]: valid ? [valid, record] : [record] }), publisher.headers);
    assert.equal(response.status, 400, field);
    const data = await response.json();
    assert.deepEqual([data.error_code, data.record, data.field], ["stats_record_invalid", { kind, index: valid ? 1 : 0 }, field]);
  }
  assert.equal((await s.query(maker)).version, before, "a rejected request writes nothing");
  await s.push(publisher, { comments: [{ ...comment, comments: Array(20).fill({ text: "长".repeat(500) }) }] });
  for (const args of [{ days: 401 }, { days: 0 }, { include: ["all"] }, { cursor: "???" }, { workKeys: [1] }]) {
    await assert.rejects(s.query(maker, args), { status: 400, code: "stats_request_invalid" });
  }
});

test("ACC-data-06: sub-records merge by at, null keeps values, version and paging", { skip: posixKeyFile }, async (t) => {
  const s = await service(t);
  const alice = s.signIn("alice");
  const publisher = s.add(alice, "剪辑室", "executor");
  const maker = s.add(alice, "工作台", "maker");
  const at = s.now();
  const first = {
    accounts: [account(main, { groupName: "示例", lastCollectedAt: at })],
    posts: [post(at, {
      title: "原题", url: "https://example.test/v/1", publishedAt: at - day, metrics: { play: 10, like: 2 },
      checkpoints: { h24: { play: 8 } }, multiple: 1.5, delivery: { scope: "project", workKey: "p1/ep1", cut: "9x16", language: "zh" },
    })],
    details: [{ platform: "bilibili", externalId: "BV1", at, retention: { s1: 0.9 }, sources: [{ source: "首页推荐", ctr: 0.1 }] }],
    comments: [{ platform: "bilibili", externalId: "BV1", at, comments: [{ text: "问一下", likes: 1, at }] }],
  };
  const reply = await s.push(publisher, first);
  assert.deepEqual(reply.results, { accounts: ["accepted"], posts: ["accepted"], details: ["accepted"], comments: ["accepted"] });
  assert.equal(reply.version, 1);
  assert.equal((await s.push(publisher, first)).version, 1, "an identical replay writes nothing");

  const next = await s.push(publisher, {
    posts: [post(at + 2, { title: null, multiple: null, delivery: null, metrics: { play: 20 }, checkpoints: { h24: null, d3: { play: 15 } } })],
    details: [{ platform: "bilibili", externalId: "BV1", at: at - 1, retention: { s1: 0.1 } }],
  });
  assert.deepEqual(next.results, { posts: ["accepted"], details: ["stale"] });
  assert.equal(next.version, 2);

  const full = await s.query(maker, { include: ["detail", "comments"], group: "示例", workKeys: ["p1/ep1"] });
  const [saved] = full.posts;
  assert.deepEqual(
    [saved.title, saved.multiple, saved.metrics, saved.checkpoints, saved.delivery.cut, saved.at],
    ["原题", 1.5, { play: 20, like: 2 }, { h24: { play: 8 }, d3: { play: 15 } }, "9x16", at + 2],
  );
  assert.deepEqual(saved.detail.retention, { s1: 0.9 });
  assert.equal(saved.comments.comments[0].text, "问一下");
  assert.deepEqual(full.accounts, [{
    platform: "bilibili", accountKey: main, groupName: "示例", lastCollectedAt: at, state: "ok", pausedUntil: null,
  }]);
  assert.equal(Object.hasOwn((await s.query(maker)).posts[0], "detail"), false);
  assert.deepEqual((await s.query(maker, { group: "别的组" })).posts, []);
  assert.deepEqual(await s.query(maker, { ifVersion: 2 }), { notModified: true });
  assert.equal((await s.query(maker, { ifVersion: 1 })).posts.length, 1);

  await s.push(publisher, { posts: Array.from({ length: 1000 }, (_, i) => post(at, { externalId: `P${String(i).padStart(4, "0")}`, publishedAt: at })) });
  const page = await s.query(maker);
  assert.equal(page.posts.length, 1000);
  const rest = await s.query(maker, { cursor: page.cursor, ifVersion: page.version });
  assert.equal(rest.posts.length, 1);
  assert.equal(rest.cursor, null);
});

test("ACC-data-06: collectFor picks the earliest online publisher and reassigns after sign-out", { skip: posixKeyFile }, async (t) => {
  const s = await service(t);
  const alice = s.signIn("alice");
  const first = s.add(alice, "一号", "executor");
  const second = s.add(alice, "二号", "executor");
  const maker = s.add(alice, "工作台", "maker");
  const bobPublisher = s.add(s.signIn("bob"), "隔壁", "executor");
  const accounts = (...keys) => ({ accounts: keys.map((key) => account(key)) });
  const collectFor = async (device, args) => (await s.push(device, args)).collectFor.sort();

  assert.deepEqual(await collectFor(bobPublisher, accounts(main)), [main]);
  assert.deepEqual(await collectFor(second, accounts(main, side)), [main, side].sort(), "alone so far");
  assert.deepEqual(await collectFor(first, accounts(main)), [main]);
  assert.deepEqual(await collectFor(second, {}), [side], "the earliest registered publisher takes over");

  const paused = await s.push(second, { accounts: [account(main, { state: "paused", pausedUntil: s.now() }), account(side)] });
  assert.deepEqual(paused.results.accounts, ["stale", "accepted"]);
  assert.equal((await s.query(maker)).accounts.find((entry) => entry.accountKey === main).state, "ok");

  await s.push(first, { accounts: [account(main, { state: "auth_expired" })] });
  assert.deepEqual(await collectFor(second, accounts(main, side)), [main, side].sort(), "an expired sign-in yields");
  await s.push(first, accounts(main));

  s.advance(8 * day);
  assert.deepEqual(await collectFor(second, {}), [main, side].sort(), "offline for more than 7 days");
  await s.command("device.refresh", {}, first.headers);
  assert.deepEqual(await collectFor(second, {}), [side]);
  await s.command("device.revoke.self", {}, first.headers);
  assert.deepEqual(await collectFor(second, {}), [main, side].sort(), "a signed-out publisher is removed at once");
});

test("ACC-data-06: per-device rate limits", { skip: posixKeyFile }, async (t) => {
  const s = await service(t);
  const alice = s.signIn("alice");
  const publisher = s.add(alice, "一号", "executor");
  const other = s.add(alice, "二号", "executor");
  const maker = s.add(alice, "工作台", "maker");
  for (let i = 0; i < 60; i += 1) await s.push(publisher, {});
  const over = await s.send("stats.push", "{}", publisher.headers);
  assert.equal(over.status, 429);
  assert.equal((await over.json()).retryAfter, 3600);
  assert.equal(over.headers.get("retry-after"), "3600");
  await s.push(other, {});
  await s.restart();
  await assert.rejects(s.push(publisher, {}), { status: 429, code: "stats_rate_limited" });
  s.advance(hour);
  await s.push(publisher, {});

  for (let i = 0; i < 30; i += 1) await s.query(maker);
  await assert.rejects(s.query(maker), { status: 429 });

  const posts = (n) => ({ posts: Array.from({ length: n }, (_, i) => post(s.now(), { externalId: `v${i}` })) });
  const gzip = { ...other.headers, "Content-Encoding": "gzip" };
  const bulk = (n) => s.send("stats.push", gzipSync(JSON.stringify(posts(n))), gzip);
  assert.equal((await bulk(20_001)).status, 413);
  assert.equal((await bulk(12_000)).status, 200);
  const limited = await bulk(8_001);
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).retryAfter, 86_400);
  assert.equal((await bulk(8_000)).status, 200);
  s.advance(day);
  assert.equal((await bulk(1)).status, 200);
});

test("ACC-data-06: daily cleanup, private stats.db and account deletion", { skip: posixKeyFile }, async (t) => {
  const s = await service(t);
  const { origin } = s;
  const owner = s.signIn("owner");
  const alice = s.signIn("alice");
  const bob = s.signIn("bob");
  const publisher = s.add(alice, "剪辑室", "executor");
  const maker = s.add(alice, "工作台", "maker");
  const bobPublisher = s.add(bob, "隔壁", "executor");
  const now = s.now();
  const comment = (externalId, at) => ({ platform: "bilibili", externalId, at, comments: [{ text: "好" }] });
  const detail = (externalId, at) => ({ platform: "bilibili", externalId, at, retention: { s1: 1 } });
  const batch = {
    accounts: [account(main)],
    posts: [post(now, { externalId: "old", publishedAt: now - 401 * day }), post(now, { externalId: "new", publishedAt: now - 399 * day })],
    details: [detail("old", now), detail("new", now)],
    comments: [comment("old", now), comment("new", now - 91 * day), comment("fresh", now - 89 * day)],
  };
  await s.push(publisher, batch);
  await s.push(bobPublisher, batch);
  assert.equal(statSync(join(s.directory, "stats.db")).mode & 0o777, 0o600);
  const tables = s.stats.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(({ name }) => name);
  const control = new DatabaseSync(join(s.directory, "control.db"));
  assert.equal(control.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name LIKE 'stat%'").get().n, 0);
  control.close();

  const version = (await s.query(maker, { days: 400 })).version;
  await s.restart();
  const ids = (table) => s.stats.prepare(`SELECT external_id AS id FROM ${table} WHERE user_id = ? ORDER BY id`).all(alice.user.id).map(({ id }) => id);
  assert.deepEqual(ids("stat_post"), ["new"]);
  assert.deepEqual(ids("stat_detail"), ["new"]);
  assert.deepEqual(ids("stat_comment"), ["fresh"]);
  assert.ok((await s.query(maker, { days: 400 })).version > version);

  const remove = () => s.command("user.delete", { accountId: alice.user.id, confirmEmail: alice.user.email },
    { Origin: origin, Cookie: `${sessionCookieName}=${owner.token}` });
  // A failure between the two stores keeps the account, and running the deletion again finishes it.
  const control2 = new DatabaseSync(join(s.directory, "control.db"));
  control2.exec("CREATE TRIGGER keep_user BEFORE DELETE ON user BEGIN SELECT RAISE(ABORT, 'blocked'); END");
  await assert.rejects(remove(), { status: 500 });
  for (const table of tables) assert.equal(s.count(table, alice.user.id), 0, table);
  control2.exec("DROP TRIGGER keep_user");
  control2.close();
  await s.push(publisher, { posts: batch.posts });
  await remove();
  for (const table of tables) assert.equal(s.count(table, alice.user.id), 0, table);
  assert.ok(s.count("stat_post", bob.user.id) > 0);
  await assert.rejects(s.query(maker), { status: 401 });
  await assert.rejects(s.push(publisher, batch), { status: 401 });
});

test("ACC-data-06: stats requests during account deletion get 409", { skip: posixKeyFile }, async (t) => {
  const s = await service(t);
  const { origin } = s;
  const owner = s.signIn("owner");
  const alice = s.signIn("alice");
  const publisher = s.add(alice, "剪辑室", "executor");
  const maker = s.add(alice, "工作台", "maker");
  // The relay holds its delete confirmation open so the account stays in the deleting state.
  const original = globalThis.fetch;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let started;
  const entered = new Promise((resolve) => { started = resolve; });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (String(url).startsWith(s.relay)) {
      started();
      await held;
      return Response.json({ deleted: true });
    }
    return original(url, options);
  });
  const deletion = s.command("user.delete", { accountId: alice.user.id, confirmEmail: alice.user.email },
    { Origin: origin, Cookie: `${sessionCookieName}=${owner.token}` });
  await entered;
  await assert.rejects(s.push(publisher, {}), { status: 409, code: "account_delete_in_progress" });
  await assert.rejects(s.query(maker), { status: 409, code: "account_delete_in_progress" });
  release();
  assert.deepEqual(await deletion, { deleted: true });
});

test("ACC-data-06: cleanup runs once a day", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const directory = mkdtempSync(join(tmpdir(), "hifabu-stats-timer-"));
  let now = 1_790_000_000_000;
  const store = openStatsStore(join(directory, "stats.db"), { clock: () => now });
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const machine = { userId: "u", deviceId: "d" };
  store.push(machine, { comments: [{ platform: "bilibili", externalId: "1", at: now - 89 * day, comments: [] }] }, []);
  const version = () => store.query("u", { days: 90, include: [] }).version;
  now += 2 * day;
  t.mock.timers.tick(day - 1);
  assert.equal(version(), 1);
  t.mock.timers.tick(1);
  assert.equal(version(), 2);
  t.mock.timers.tick(day);
  assert.equal(version(), 2);
});
