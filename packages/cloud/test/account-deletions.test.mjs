import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { openControlStore } from "../src/control-store.mjs";
import { openFeedbackStore } from "../src/feedback-store.mjs";
import { tokenHash } from "../src/google.mjs";
import { createMachineTokenVerifier, loadMachineSigner } from "../src/machine-token.mjs";
import { createCloudServer, sessionCookieName } from "../src/server.mjs";
import { callCloud, cloudRoute } from "../src/transport.mjs";
import { close, fakeGoogle, listen } from "./fake-google.mjs";

const day = 86_400_000;
const cookie = (token) => ({ Cookie: `${sessionCookieName}=${token}` });
const bearer = (token) => ({ Authorization: `Bearer ${token}` });
const exec = promisify(execFile);
const cliPath = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const skip = process.platform === "win32" && "requires the cloud signing-key loader with POSIX 0600 permissions";

for (const mode of ["absent", "connection refused", "timeout", "5xx", "409", "confirmed"]) {
  test(`ACC-cloud-11 账号删除与旧中转清理：${mode}`, { skip }, async (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), "hifabu-delete-"));
    const controlPath = join(dataDir, "control.db");
    const feedbackPath = join(dataDir, "feedback.db");
    const ledger = join(dataDir, "account-deletions.json");
    if (mode === "absent") mkdirSync(feedbackPath);
    const signingKeyFile = join(dataDir, "signing.pem");
    const { privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(signingKeyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    let now = Date.UTC(2026, 11, 1, 9);
    const clock = () => now;
    const signer = loadMachineSigner(signingKeyFile, { clock });
    const verify = createMachineTokenVerifier(signer.publicPem, { clock });
    const listener = createServer();
    let relay;
    let google;
    let cloud;
    t.after(async () => {
      const closing = [listener, google?.server, relay].filter((server) => server?.listening).map(close);
      relay?.closeAllConnections();
      await Promise.all(closing);
      rmSync(dataDir, { recursive: true, force: true });
    });
    const origin = await listen(listener);
    const calls = [];
    let relayUrl;
    if (mode !== "absent") {
      relay = createServer((req, res) => {
        calls.push({ method: req.method, path: req.url });
        if (mode === "timeout") return;
        if (mode === "5xx") res.writeHead(503).end();
        else if (mode === "409") res.writeHead(409).end('{"error":"account_busy"}');
        else res.end('{"deleted":true}');
      });
      relayUrl = await listen(relay);
      if (mode === "connection refused") await close(relay);
    }
    if (mode === "absent") google = await fakeGoogle(clock);
    const options = {
      origin, dataDir, clock, signingKeyFile, relayUrl, ownerEmail: "owner@example.test",
      google: google?.config ?? { clientId: "unused", clientSecret: "unused" },
    };
    const start = () => {
      cloud = createCloudServer(options);
      listener.on("request", cloud.listeners("request")[0]);
    };
    listener.once("close", () => cloud.emit("close"));
    start();

    const store = openControlStore(controlPath, { clock });
    const owner = store.signIn({ provider: "google", subject: "owner", email: options.ownerEmail });
    const creator = store.signIn({ provider: "email", subject: "creator", email: "creator@example.test" });
    const accountId = creator.user.id;
    const refreshToken = randomBytes(32).toString("base64url");
    store.addMachine(accountId, { name: "发布机", role: "executor", refreshTokenHash: tokenHash(refreshToken) });
    store.setRelayGrant(accountId, { enabled: true });
    const deviceId = store.listMachines(accountId)[0].id;
    store.registerInbox(deviceId, "test-hash", { test: true });
    store.close();

    const feedbackFolder = join(dataDir, "feedback-files", accountId);
    if (mode !== "absent") {
      const feedback = openFeedbackStore(dataDir, { clock });
      try {
        const { id } = feedback.submit(accountId, { clientId: "demo-feedback", body: "演示反馈", policyVersion: "demo-v1" });
        feedback.saveImage(accountId, id, { clientId: "demo-image", bytes: Buffer.from("demo image"), mediaType: "image/png" });
      } finally {
        feedback.close();
      }
    }
    const cmd = (name, args, headers = cookie(owner.token)) => callCloud(origin, name, args, headers);
    const req = (path, options) => fetch(origin + path, { redirect: "manual", ...options });
    const cli = async (...args) => {
      const { stdout } = await exec(process.execPath, [cliPath, ...args], {
        env: { ...process.env, HIFABU_ORIGIN: origin, HIFABU_SESSION_TOKEN: owner.token },
      });
      return JSON.parse(stdout);
    };
    const publisher = bearer(refreshToken);
    const refreshed = await cmd("device.refresh", {}, publisher);
    assert.equal(refreshed.relayEnabled, mode !== "absent");
    assert.equal(refreshed.relayUrl, relayUrl ?? null);
    assert.equal(verify(refreshed.machineToken).relayEnabled, mode !== "absent");
    const accountKey = createHash("sha256").update("hifabu-account\nbilibili\nmain").digest("hex");
    const record = { platform: "bilibili", externalId: "BV111", at: now };
    await cmd("stats.push", {
      accounts: [{ platform: "bilibili", accountKey, state: "ok" }],
      posts: [{ ...record, accountKey, title: "示例作品", publishedAt: now }],
      details: [{ ...record, retention: { s1: 1 } }],
      comments: [{ ...record, comments: [{ text: "示例评论" }] }],
    }, publisher);
    await cmd("samples.push", {
      id: "sample-1", platform: "bilibili", capturedAt: now,
      responses: [{ request: { method: "GET", host: "api.bilibili.com", path: "/fixture" }, response: { data: { views: 12 } } }],
    }, publisher);
    function counts() {
      const control = new DatabaseSync(controlPath, { readOnly: true });
      const stats = new DatabaseSync(join(dataDir, "stats.db"), { readOnly: true });
      const samples = new DatabaseSync(join(dataDir, "samples.db"), { readOnly: true });
      try {
        const count = (db, table, column, id) => db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${column} = ?`).get(id).n;
        const info = {
          user: count(control, "user", "id", accountId),
          device_inbox: count(control, "device_inbox", "device_id", deviceId),
          sample: count(samples, "sample", "user_id", accountId),
        };
        for (const table of ["identity", "session", "device", "relay_grant"]) {
          info[table] = count(control, table, "user_id", accountId);
        }
        for (const { name } of stats.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'stat_%'").all()) {
          info[name] = count(stats, name, "user_id", accountId);
        }
        return info;
      } finally {
        control.close();
        stats.close();
        samples.close();
      }
    }
    if (mode === "absent") {
      const start = await req("/login/google", { method: "POST", headers: { Origin: origin }, body: new URLSearchParams({ code: "" }) });
      const authorize = await fetch(start.headers.get("Location"), { redirect: "manual" });
      const callback = new URL(authorize.headers.get("Location"));
      const login = await req(callback.pathname + callback.search, { headers: { Cookie: start.headers.get("Set-Cookie").split(";")[0] } });
      assert.equal(login.status, 303);
      assert.equal(login.headers.get("Location"), "/account");
      const session = login.headers.getSetCookie().find((value) => value.startsWith(sessionCookieName)).split(";")[0];
      assert.equal((await cmd("session.get", {}, { Cookie: session })).user.email, creator.user.email);
      const account = await req("/account", { headers: { Cookie: session } });
      assert.equal(account.status, 200);
      const accountPage = await account.text();
      assert.match(accountPage, /就能直接传/);
      assert.doesNotMatch(accountPage, /暂时查不到传片用量|已开通|传片容量/);
      const refreshedGrant = await cmd("relay.grant.status", {}, cookie(creator.token));
      assert.equal(refreshedGrant.enabled, false);
      assert.equal(refreshedGrant.usedBytes, null);
      assert.equal((await req("/admin", { headers: cookie(creator.token) })).status, 403);
      await assert.rejects(cmd("relay.cleanup.list", {}, cookie(creator.token)), { status: 403 });
      await assert.rejects(cmd("relay.cleanup.mark", { accountId }, publisher), { status: 403 });
    }
    const before = counts();
    for (const table of ["user", "identity", "session", "device", "relay_grant", "device_inbox", "sample",
      "stat_account", "stat_post", "stat_detail", "stat_comment", "stat_version", "stat_usage"]) {
      assert.ok(before[table] > 0, table);
    }
    const args = { accountId, confirmEmail: creator.user.email };
    if (mode === "409") {
      await assert.rejects(cmd("user.delete", args), { status: 409, code: "account_relay_busy" });
      assert.deepEqual(counts(), before);
      assert.deepEqual(await cmd("relay.cleanup.list", {}), { pending: [] });
      assert.equal(existsSync(feedbackFolder), true);
      assert.equal(existsSync(ledger), false);
      return;
    }
    if (mode === "absent") {
      await assert.rejects(cmd("user.delete", args), { status: 503, code: "account_feedback_cleanup_failed" });
      assert.deepEqual(counts(), before);
      const log = readFileSync(join(dataDir, "logs", "activity-2026-12-01.ndjson"), "utf8");
      assert.match(log, /"error_code":"feedback_unavailable"/);
      assert.match(log, /"error_code":"account_feedback_cleanup_failed"/);
      assert.equal(JSON.parse(readFileSync(ledger, "utf8")).deletions[0].localCleanupPending, true);
      rmdirSync(feedbackPath);
      const response = await req(cloudRoute("user.delete", args).path, {
        method: "POST", headers: { ...cookie(owner.token), Origin: origin, Accept: "text/html" },
        body: new URLSearchParams({ confirmEmail: args.confirmEmail }),
      });
      assert.equal(response.status, 303);
      assert.equal(response.headers.get("Location"), "/admin");
    } else {
      assert.deepEqual(await cmd("user.delete", args), { deleted: true });
    }
    for (const [table, n] of Object.entries(counts())) assert.equal(n, 0, table);
    assert.equal(existsSync(feedbackFolder), false);
    assert.deepEqual(await cmd("session.get", {}, cookie(creator.token)), { user: null });
    await assert.rejects(cmd("device.refresh", {}, publisher), { status: 401 });
    const entry = { accountId, deletedAt: now, relayCleaned: mode === "confirmed" };
    const pending = mode === "confirmed" ? [] : [entry];
    assert.deepEqual(JSON.parse(readFileSync(ledger, "utf8")), { version: 1, deletions: [entry] });
    assert.equal(statSync(ledger).mode & 0o777, 0o600);
    assert.deepEqual(await cmd("user.delete", args), { deleted: true });
    assert.deepEqual(await cmd("relay.cleanup.list", {}), { pending });
    if (relay?.listening) assert.deepEqual(calls, [{ method: "DELETE", path: `/v1/control/accounts/${accountId}` }]);
    if (mode === "absent") {
      listener.removeAllListeners("request");
      cloud.emit("close");
      now += 21 * day;
      start();
      const admin = await req("/admin", { headers: cookie(owner.token) });
      assert.equal(admin.status, 200);
      const page = await admin.text();
      assert.match(page, /class="pill warn">1 条待清理/);
      assert.match(page, /datetime="2026-12-01"/);
      assert.doesNotMatch(page, /暂不可用|暂时查不到传片用量|已开通|传片容量|relay-grant/);
      assert.deepEqual(await cli("relay", "cleanup", "list"), { pending: [entry] });
      assert.deepEqual(await cli("user", "delete", accountId, args.confirmEmail), { deleted: true });
      assert.deepEqual(await cli("relay", "cleanup", "mark", accountId), { cleaned: true });
      assert.deepEqual(await cmd("relay.cleanup.mark", { accountId }), { cleaned: true });
      assert.deepEqual(await cli("relay", "cleanup", "list"), { pending: [] });
      assert.deepEqual(JSON.parse(readFileSync(ledger, "utf8")).deletions, [{ ...entry, relayCleaned: true }]);
    }
  });
}
