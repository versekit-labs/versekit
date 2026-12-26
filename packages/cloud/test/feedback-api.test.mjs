import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs, { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { syncBuiltinESMExports } from "node:module";
import { buffer, text } from "node:stream/consumers";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CLOUD_COMMANDS } from "../../core/src/commands.mjs";
import { openControlStore, sessionTtlMs } from "../src/control-store.mjs";
import { feedbackPolicyVersion } from "../src/feedback-api.mjs";
import { callFeedback } from "../src/feedback-client.mjs";
import { openFeedbackStore } from "../src/feedback-store.mjs";
import { tokenHash } from "../src/google.mjs";
import { createCloudServer, sessionCookieName } from "../src/server.mjs";
import { cloudRoute } from "../src/transport.mjs";
import { close, fakeGoogle, listen } from "./fake-google.mjs";
import { demoPng } from "./feedback-image-fixture.mjs";

const draft = (clientId) => ({ clientId, body: "演示反馈\n第二行", policyVersion: feedbackPolicyVersion });
const release = { components: { plugin: "0.4.23", executor: "0.4.23", website: "2026-12-25 12:00 UTC" }, confirmation: "在演示环境逐个核对三处可用" };
const cliPath = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

async function service(t, initialVersion = feedbackPolicyVersion, quotas = {}) {
  const directory = mkdtempSync(join(tmpdir(), "hifabu-feedback-api-"));
  let now = Date.UTC(2026, 11, 24);
  const clock = () => now;
  const google = await fakeGoogle(clock);
  const listener = createServer();
  const origin = await listen(listener);
  const options = { origin, dataDir: directory, google: google.config, ownerEmail: "owner@example.test", clock,
    feedbackQuotas: { burstCount: 200, accountDailyCount: 200, openCount: 200, ...quotas } };
  let server = createCloudServer({ ...options, feedbackPolicyVersion: initialVersion });
  listener.on("request", (req, res) => server.emit("request", req, res));
  const store = openControlStore(join(directory, "control.db"), { clock });
  t.after(async () => {
    store.close();
    await close(listener);
    server.emit("close");
    await close(google.server);
    rmSync(directory, { recursive: true, force: true });
  });

  function account(subject) {
    const { token, user } = store.signIn({ provider: "google", subject, email: `${subject}@example.test` });
    return { user, token, headers: { Cookie: `${sessionCookieName}=${token}` } };
  }
  function device(account, role = "maker") {
    const token = randomBytes(32).toString("base64url");
    const id = store.addMachine(account.user.id, { name: role, role, refreshTokenHash: tokenHash(token) });
    return { id, token, headers: { Authorization: `Bearer ${token}` } };
  }
  const alice = account("alice");
  const bob = account("bob");
  const owner = account("owner");
  const maker = device(alice);
  const executor = device(alice, "executor");
  function call(name, args = {}, identity = alice) {
    return callFeedback(origin, name, args, identity?.headers);
  }
  function raw(name, args, { identity = alice, fields, body, headers } = {}) {
    const route = cloudRoute(name, args);
    return fetch(new URL(route.path, origin), {
      method: route.method,
      body: body ?? JSON.stringify(fields),
      headers: { Origin: origin, "Content-Type": "application/json", ...identity?.headers, ...headers },
    });
  }

  async function cli(args, identity, input, binary = false) {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", cliPath, "feedback", ...args], {
      env: { ...process.env, HIFABU_ORIGIN: origin,
        HIFABU_DEVICE_CREDENTIAL: identity?.headers.Authorization ? identity.token : "",
        HIFABU_SESSION_TOKEN: identity?.headers.Cookie ? identity.token : "" },
    });
    const exited = once(child, "exit");
    child.stdin.end(Buffer.isBuffer(input) ? input : JSON.stringify(input));
    const [output, err, [code]] = await Promise.all([buffer(child.stdout), text(child.stderr), exited]);
    return { data: binary && code === 0 ? output : JSON.parse(output), err, code };
  }

  return { directory, origin, listener, store, alice, bob, owner, maker, executor, device, call, raw, cli,
    advance: (ms) => { now += ms; },
    restart(version) {
      server.emit("close");
      server = createCloudServer({ ...options, feedbackPolicyVersion: version });
    },
    submit: (suffix, identity) => call("feedback.submit", draft(suffix), identity),
    move: (id, revision, status, evidence) => call("feedback.admin.move", { id, revision, status, evidence }, owner),
    ask: (id, revision) => call("feedback.admin.ask", { id, revision, body: "请补充演示版本" }, owner),
    show: (id) => call("feedback.admin.show", { id }, owner),
  };
}

test("ACC-userfb-api-01 云端命令从注册表派生，CLI 与 HTTP 回执、错误和身份一致", async (t) => {
  const s = await service(t);
  assert.equal(CLOUD_COMMANDS.filter(({ name }) => name.startsWith("feedback.")).length, 13);
  const { data, err, code } = await s.cli(["submit"], s.maker, draft("request"));
  assert.equal(code, 0, err);
  const { id } = data;
  // Published 0.3.34 validates this exact receipt pattern before uploading images.
  // hifabu-0.3.34.zip SHA-256: 56f34c62a72720675b8b7365f3a9c22ce67adcb0e996e39b03571e8d34f4aa90
  assert.match(id, /^F-[1-9][0-9]{0,18}$/);
  assert.deepEqual(await s.submit("request", s.maker), { id, displayId: "alice-" + id });
  await assert.rejects(s.call("feedback.submit", { ...draft("request"), body: "不同演示内容" }, s.maker), { code: "feedback_conflict" });
  assert.deepEqual((await s.cli(["show", id], s.alice)).data, await s.call("feedback.show", { id }));
  const denied = await s.raw("feedback.show", { id }, { identity: s.bob });
  const missing = await s.raw("feedback.show", { id: "unknown" }, { identity: s.bob });
  assert.equal(denied.status, 404);
  const deniedBody = await denied.json();
  assert.deepEqual(deniedBody, await missing.json());
  assert.deepEqual(await s.cli(["show", id], s.bob), { data: deniedBody, err: "", code: 1 });
  for (const [name, args] of [
    ["feedback.reply", { ...draft("reply"), id, revision: 1, round: 1 }],
    ["feedback.withdraw", { id, revision: 1 }],
    ["feedback.erase", { id }],
  ]) {
    await assert.rejects(s.call(name, args, s.bob), { status: 404, code: "feedback_not_found" });
  }

  const other = await s.submit("other", s.bob);
  for (const [identity, expectedId] of [[s.maker, id], [s.bob, other.id]]) {
    const page = await s.call("feedback.list", { limit: 1, offset: 0 }, identity);
    assert.deepEqual(page.feedback.map((row) => row.id), [expectedId]);
    assert.equal(page.nextOffset, null);
    assert.deepEqual(await s.call("feedback.list", { limit: 1, offset: 1 }, identity), { feedback: [], nextOffset: null });
  }
  const all = (await s.cli(["admin", "list", "1"], s.owner)).data;
  assert.equal(all.feedback.length, 1);
  assert.equal(all.nextOffset, 1);
  assert.equal((await s.call("feedback.admin.list", { limit: 1, offset: 1 }, s.owner)).nextOffset, null);

  for (const identity of [null, s.alice, s.maker, s.executor, s.device(s.owner)]) {
    for (const [name, args] of [
      ["feedback.admin.list", {}], ["feedback.admin.show", { id }],
      ["feedback.admin.ask", { id, revision: 1, body: "演示提问" }],
      ["feedback.admin.move", { id, revision: 1, status: "in_progress" }],
      ["feedback.admin.undo", { id, revision: 1, reason: "演示纠错" }],
    ]) {
      await assert.rejects(s.call(name, args, identity), { status: 403, code: "forbidden" });
    }
  }
  await assert.rejects(s.call("feedback.list", {}, s.executor), { code: "forbidden" });
  await assert.rejects(s.call("feedback.list", {}, null), { code: "feedback_login_required" });
  const badBearer = { headers: { ...s.alice.headers, Authorization: "Bearer fake" } };
  await assert.rejects(s.call("feedback.list", {}, badBearer), { code: "feedback_login_required" });

  for (const fields of [{ ...draft("forge"), userId: s.bob.user.id }, { ...draft("forge"), body: "😀".repeat(4001) }]) {
    const response = await s.raw("feedback.submit", {}, { fields });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error_code, "feedback_invalid");
  }
  const oversized = await s.raw("feedback.submit", {}, { fields: { ...draft("large"), body: "x".repeat(65_536) } });
  assert.equal(oversized.status, 413);
  const forgedQuery = await fetch(`${s.origin}/api/feedback?userId=${s.bob.user.id}`, { headers: s.alice.headers });
  assert.equal(forgedQuery.status, 400);
  const crossSite = await s.raw("feedback.submit", {}, { fields: draft("forgery"), headers: { Origin: "https://demo.example.test" } });
  assert.equal(crossSite.status, 403);
  assert.equal((await crossSite.json()).error_code, "origin_forbidden");
  assert.equal(denied.headers.get("cache-control"), "no-store");

  s.advance(sessionTtlMs);
  await assert.rejects(s.call("feedback.show", { id }), { code: "feedback_login_required" });
  assert.equal((await s.call("feedback.show", { id }, s.maker)).id, id);
});

test("ACC-userfb-name-01—04: old feedback keeps its references and uses authorized display names", async (t) => {
  const s = await service(t);
  const prior = openFeedbackStore(s.directory, { clock: () => Date.UTC(2026, 11, 24) });
  const user = s.alice.user.id;
  const { id } = prior.submit(user, { ...draft("existing"), expectedImages: 1 });
  prior.ask(id, { revision: 1, body: "原有提问" }, s.owner.user.id);
  const before = JSON.parse(JSON.stringify(prior.show(null, id)));
  prior.close();
  assert.equal(id, "F-1");
  assert.deepEqual(await s.show(id), { ...before, displayId: "alice-F-1" });
  for (const [name, identity] of [["feedback.list", s.maker], ["feedback.admin.list", s.owner]]) {
    assert.deepEqual((await s.call(name, {}, identity)).feedback.map(({ id, displayId }) => [id, displayId]),
      [["F-1", "alice-F-1"]]);
  }
  for (const candidate of [id, "x-F-9-" + id, "a.b+c-" + id, "中文/反馈-" + id, "a".repeat(508) + "-" + id]) {
    const own = await s.raw("feedback.show", { id: candidate });
    assert.equal((await own.json()).displayId, "alice-F-1");
    const foreign = await s.raw("feedback.show", { id: candidate }, { identity: s.bob });
    const absent = await s.raw("feedback.show", { id: "F-999" }, { identity: s.bob });
    assert.equal(foreign.status, 404);
    assert.deepEqual(await foreign.json(), await absent.json());
  }
  for (const candidate of ["F-0", "F-1x", "F-1\n", "a".repeat(509) + "-" + id]) {
    const response = await s.raw("feedback.show", { id: candidate });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error_code, "feedback_not_found");
  }
  const alias = "wrong/前缀-" + id;
  const png = demoPng();
  const screenshot = await callFeedback(s.origin, "feedback.image.upload", {
    id: alias, requestId: "existing", position: 1, mediaType: "image/png", policyVersion: feedbackPolicyVersion,
  }, s.maker.headers, png);
  assert.equal(screenshot.id, id);
  assert.equal(screenshot.position, 1);
  assert.equal(screenshot.status, "received");
  assert.deepEqual((await callFeedback(s.origin, "feedback.image.get", { id: alias, clientId: screenshot.clientId }, s.owner.headers)).bytes, png);
  const reply = { ...draft("supplement"), id: alias, revision: 2, round: 2 };
  const foreignReply = await s.raw("feedback.reply", { id: alias }, {
    identity: s.bob, fields: { ...draft("supplement"), revision: 2, round: 2 },
  });
  assert.equal(foreignReply.status, 404);
  assert.equal((await s.call("feedback.reply", reply, s.maker)).id, id);
  const scheduled = await s.move(alias, 3, "scheduled", { basis: "#1217" });
  await s.call("feedback.admin.undo", { id: alias, revision: scheduled.revision, reason: "演示" }, s.owner);
  assert.equal((await s.call("feedback.erase", { id: alias }, s.maker)).id, id);
  const next = await s.submit("withdraw");
  assert.equal((await s.call("feedback.withdraw", { id: "wrong-" + next.id, revision: 1 }, s.maker)).id, next.id);
  await assert.rejects(s.call("feedback.show", { id: alias }, null), { code: "feedback_login_required" });
});

test("ACC-userfb-api-01 CLI 和 HTTP 对无效提交使用同一鉴权、错误和活动事件", async (t) => {
  const s = await service(t);
  const logDirectory = join(s.directory, "logs");
  function activity() {
    return readdirSync(logDirectory).flatMap((name) =>
      readFileSync(join(logDirectory, name), "utf8").trim().split("\n").map(JSON.parse));
  }

  const fields = { clientId: "missing-body", policyVersion: feedbackPolicyVersion };
  const malformed = Buffer.from('{"body":');
  for (const [stdin, requestBody] of [[fields, { fields }], [malformed, { body: malformed }]]) {
    for (const [identity, status, errorCode, event] of [
      [s.alice, 400, "feedback_invalid", "feedback.write.failed"],
      [null, 401, "feedback_login_required", "feedback.request.rejected"],
    ]) {
      const before = activity().length;
      const cli = await s.cli(["submit"], identity, stdin);
      const cliEvents = activity().slice(before);
      const response = await s.raw("feedback.submit", {}, { identity, ...requestBody });
      const httpEvents = activity().slice(before + cliEvents.length);

      assert.equal(response.status, status);
      assert.deepEqual(cli, { code: 1, err: "", data: await response.json() });
      assert.equal(cli.data.error_code, errorCode);
      assert.equal(cliEvents.length, 1);
      const [entry] = cliEvents;
      assert.equal(entry.event, event);
      assert.equal(entry.error_code, errorCode);
      assert.equal(entry.message, cli.data.message);
      assert.deepEqual(httpEvents, cliEvents);
    }
  }
  assert.deepEqual((await s.call("feedback.list")).feedback, []);
});

test("ACC-userfb-api-01 CLI 路径参数只定位反馈，HTTP 校验提问正文", async (t) => {
  const s = await service(t);
  const { id } = await s.submit("ask-target");
  const fields = { revision: 1 };
  for (const [identity, status, errorCode] of [
    [s.owner, 400, "feedback_invalid"],
    [s.alice, 403, "forbidden"],
  ]) {
    const cli = await s.cli(["admin", "ask"], identity, { id, ...fields });
    const response = await s.raw("feedback.admin.ask", { id }, { identity, fields });
    assert.equal(response.status, status);
    assert.deepEqual(cli, { code: 1, err: "", data: await response.json() });
    assert.equal(cli.data.error_code, errorCode);
  }

  const invalidId = await s.cli(["admin", "ask"], s.owner, { id: [id], revision: 1, body: "演示追问" });
  assert.equal(invalidId.data.error_code, "feedback_invalid");
  const feedback = await s.show(id);
  assert.equal(feedback.revision, 1);
  assert.deepEqual(feedback.messages, []);
});

test("ACC-userfb-api-01 请求体传输中失效的制作机和网页会话不能写反馈", async (t) => {
  const s = await service(t);
  for (const [identity, revoke] of [
    [s.maker, () => s.store.revokeMachine(s.alice.user.id, s.maker.id)],
    [s.alice, () => s.store.revokeSession(s.alice.token)],
  ]) {
    const ready = once(s.listener, "request");
    const req = request(new URL("/api/feedback", s.origin), { method: "POST",
      headers: { Origin: s.origin, "Content-Type": "application/json", ...identity.headers } });
    const response = once(req, "response");
    req.write('{"clientId":');
    await ready;
    revoke();
    req.end(`"delayed","body":"演示正文","policyVersion":"${feedbackPolicyVersion}"}`);
    const [res] = await response;
    assert.equal(res.statusCode, 401);
    assert.equal(JSON.parse(await text(res)).error_code, "feedback_login_required");
  }
  assert.deepEqual((await s.call("feedback.admin.list", {}, s.owner)).feedback, []);
});

test("ACC-userfb-api-01 补充按轮次和请求号去重，迁移、消息和事件原子写入", async (t) => {
  const s = await service(t);
  const { id } = await s.submit("thread");
  const { revision, round } = await s.ask(id, 1);
  const input = { ...draft("reply-1"), body: "演示补充", id, revision, round };
  assert.equal((await s.call("feedback.show", { id })).activeRound, round);
  await assert.rejects(s.call("feedback.reply", { ...input, body: " " }), { code: "feedback_invalid" });

  const db = new DatabaseSync(join(s.directory, "feedback.db"));
  try {
    db.exec(`CREATE TRIGGER fail_demo_reply BEFORE INSERT ON feedback_message WHEN NEW.sender = 'submitter'
      BEGIN SELECT RAISE(ABORT, 'demo rollback'); END;`);
    await assert.rejects(s.call("feedback.reply", input), { code: "feedback_unavailable" });
    const waiting = await s.show(id);
    assert.equal(waiting.revision, revision);
    assert.deepEqual(waiting.events.map((event) => event.kind), ["submitted", "progress"]);
    db.exec("DROP TRIGGER fail_demo_reply");
  } finally {
    db.close();
  }

  const results = await Promise.all([s.cli(["reply"], s.maker, input), s.call("feedback.reply", input, s.maker)]);
  assert.deepEqual(results[0], { data: results[1], code: 0, err: "" });
  const supplemented = await s.show(id);
  assert.equal(supplemented.status, "received");
  assert.equal(supplemented.supplemented, true);
  assert.equal(supplemented.messages.length, 2);
  assert.equal(supplemented.events.filter(({ kind }) => kind === "replied").length, 1);
  assert.equal((await s.call("feedback.admin.list", {}, s.owner)).feedback[0].supplemented, true);
  await assert.rejects(s.call("feedback.admin.undo", { id, revision: supplemented.revision, reason: "演示纠错" }, s.owner),
    { code: "feedback_state_conflict" });

  const second = await s.ask(id, supplemented.revision);
  assert.deepEqual(await s.call("feedback.reply", input), results[1]);
  await assert.rejects(s.call("feedback.reply", { ...input, clientId: "late", revision: second.revision }), { code: "feedback_state_conflict" });
  const secondReply = { ...input, revision: second.revision, round: second.round };
  await assert.rejects(s.call("feedback.reply", secondReply), { code: "feedback_conflict" });
  const races = await Promise.allSettled([
    s.call("feedback.withdraw", { id, revision: second.revision }),
    s.call("feedback.reply", { ...secondReply, clientId: "reply-2" }, s.maker),
  ]);
  assert.equal(races.filter(({ status }) => status === "fulfilled").length, 1);
  const current = await s.call("feedback.show", { id }).catch((error) => error.code);
  if (races[0].status === "fulfilled") assert.equal(current, "feedback_not_found");
  else {
    assert.equal(current.status, "received");
    assert.equal(current.messages.filter(({ sender }) => sender === "submitter").length, 2);
  }
});

test("ACC-userfb-api-01 第一批的六种状态逐一验证所有者迁移和本人撤回", async (t) => {
  const s = await service(t);
  const moves = {
    received: ["scheduled", "declined"],
    needs_info: ["scheduled", "declined"],
    scheduled: ["in_progress", "declined"],
    in_progress: ["released", "declined"],
    released: [],
    declined: [],
  };
  const evidence = { scheduled: { basis: "#1" }, released: release, declined: { reason: "演示原因" } };
  async function inState(status, suffix) {
    const { id } = await s.submit(`matrix-${status}-${suffix}`);
    if (status === "needs_info") return s.ask(id, 1);
    if (status === "declined") return s.move(id, 1, "declined", evidence.declined);
    if (status === "received") return { id, revision: 1 };
    const scheduled = await s.move(id, 1, "scheduled", evidence.scheduled);
    if (status === "scheduled") return scheduled;
    const progress = await s.move(id, 2, "in_progress");
    if (status === "in_progress") return progress;
    return s.move(id, 3, "released", release);
  }

  for (const [from, allowed] of Object.entries(moves)) {
    for (const to of ["scheduled", "in_progress", "released", "declined", "received", "needs_info", "evaluating"]) {
      const { id, revision } = await inState(from, to);
      const changing = s.move(id, revision, to, evidence[to]);
      if (allowed.includes(to)) assert.equal((await changing).status, to);
      else await assert.rejects(changing, { code: "feedback_state_conflict" });
    }
    const { id, revision } = await inState(from, "withdraw");
    if (["received", "needs_info"].includes(from)) {
      assert.equal((await s.call("feedback.withdraw", { id, revision })).withdrawn, true);
      await assert.rejects(s.call("feedback.show", { id }), { code: "feedback_not_found" });
    } else {
      await assert.rejects(s.call("feedback.withdraw", { id, revision }), { code: "feedback_state_conflict" });
    }
    const ask = await inState(from, "ask");
    if (from === "received") assert.equal((await s.ask(ask.id, ask.revision)).status, "needs_info");
    else await assert.rejects(s.ask(ask.id, ask.revision), { code: "feedback_state_conflict" });

    if (allowed.includes("declined")) {
      const decline = await inState(from, "reason");
      await assert.rejects(s.move(decline.id, decline.revision, "declined", { reason: " " }),
        { code: "feedback_evidence_required", field: "reason" });
    }
  }
});

test("ACC-userfb-api-01 并发改进度、发布证据、撤销和删除各留正确记录", async (t) => {
  const s = await service(t);
  const { id } = await s.submit("release");
  await assert.rejects(s.call("feedback.admin.ask", { id, revision: 1, body: " " }, s.owner), { code: "feedback_invalid" });
  await assert.rejects(s.move(id, 1, "scheduled"), { code: "feedback_evidence_required", field: "basis" });
  const asked = await s.ask(id, 1);
  const twoMoves = await Promise.allSettled([
    s.move(id, asked.revision, "scheduled", { basis: "演示内部依据" }),
    s.move(id, asked.revision, "scheduled", { basis: "演示内部依据" }),
  ]);
  assert.equal(twoMoves.filter(({ status }) => status === "fulfilled").length, 1);
  assert.equal(twoMoves.find(({ status }) => status === "rejected").reason.code, "feedback_state_conflict");
  await assert.rejects(s.call("feedback.reply", { ...draft("late"), id, revision: asked.revision, round: asked.round }),
    { code: "feedback_state_conflict" });

  const prior = await s.call("feedback.admin.undo", { id, revision: 3, reason: "演示改回待补充" }, s.owner);
  assert.equal(prior.status, "needs_info");
  const reply = await s.call("feedback.reply", { ...draft("answer"), id, revision: prior.revision, round: asked.round });
  const scheduled = await s.move(id, reply.revision, "scheduled", { basis: "演示内部依据" });
  const doing = await s.move(id, scheduled.revision, "in_progress");
  for (const [evidence, field] of [
    [{ confirmation: "演示" }, "components"],
    [{ ...release, components: { plugin: "" } }, "components.plugin"],
    [{ ...release, confirmation: "https://example.test/pull/1" }, "confirmation"],
  ]) await assert.rejects(s.move(id, doing.revision, "released", evidence), { code: "feedback_evidence_required", field });

  const published = await s.move(id, doing.revision, "released", release);
  const mine = await s.call("feedback.show", { id });
  assert.deepEqual(mine.releasedComponents, release.components);
  assert.doesNotMatch(JSON.stringify(mine), /演示内部依据|逐个核对|改回待补充/);
  await assert.rejects(s.call("feedback.admin.undo", { id, revision: published.revision, reason: " " }, s.owner),
    { code: "feedback_evidence_required", field: "reason" });
  const reverted = await s.call("feedback.admin.undo", { id, revision: published.revision, reason: "演示发布纠错" }, s.owner);
  assert.equal(reverted.status, "in_progress");
  const admin = await s.show(id);
  assert.equal(admin.messages.length, 2);
  assert.deepEqual(admin.events.find((item) => item.revision === published.revision).evidence, release);
  assert.equal(admin.events.at(-1).actor, s.owner.user.id);
  assert.equal(admin.events.at(-1).toStatus, "in_progress");
  assert.equal(admin.events.at(-1).fromStatus, "released");
  assert.equal(admin.events.at(-1).undoesEventId, admin.events.find((item) => item.revision === published.revision).id);

  const republished = await s.move(id, reverted.revision, "released", release);
  await assert.rejects(s.call("feedback.withdraw", { id, revision: republished.revision }), { code: "feedback_state_conflict" });
  assert.equal((await s.call("feedback.erase", { id })).erased, true);
  const erased = await s.show(id);
  assert.equal(erased.body, null);
  assert.deepEqual(erased.messages, []);
  assert.equal(erased.status, "released");
  assert.deepEqual((await s.call("feedback.show", { id })).releasedComponents, release.components);
  await assert.rejects(s.submit("release"), { code: "feedback_gone" });
  s.restart(feedbackPolicyVersion);
  assert.equal((await s.show(id)).body, null);
  const logDir = join(s.directory, "logs");
  const logs = readdirSync(logDir).map((name) => readFileSync(join(logDir, name), "utf8")).join("");
  assert.match(logs, /"event":"feedback.write.failed".*"error_code":"feedback_state_conflict"/);
  assert.doesNotMatch(logs, /演示反馈|演示内部依据|演示发布纠错|owner@example\.test/);
});

test("ACC-userfb-api-02 隐私版本默认关闭，关停后仍可查看撤回删除和到期清理", async (t) => {
  const privacy = readFileSync(new URL("../../../site/privacy/index.html", import.meta.url), "utf8");
  assert.equal(/name="feedback-policy-version" content="([^"]+)"/.exec(privacy)?.[1], feedbackPolicyVersion);

  const s = await service(t, "");
  await assert.rejects(s.submit("closed"), { code: "feedback_closed", message: "反馈功能还没开放。" });
  s.restart(feedbackPolicyVersion);
  const { id } = await s.submit("active");
  const { revision, round } = await s.ask(id, 1);
  const erasable = await s.submit("erasable");
  const expiring = await s.submit("expiring", s.bob);
  await assert.rejects(s.call("feedback.submit", { ...draft("old"), policyVersion: "old" }), { code: "feedback_closed" });
  for (const configured of [undefined, "", "2026-12-24.0", "invalid version"]) {
    s.restart(configured);
    await assert.rejects(s.submit("closed"), { code: "feedback_closed" });
    await assert.rejects(s.call("feedback.reply", { ...draft("blocked"), id, revision, round }), { code: "feedback_closed" });
    assert.equal((await s.call("feedback.show", { id })).status, "needs_info");
  }
  assert.equal((await s.call("feedback.withdraw", { id, revision })).withdrawn, true);
  assert.equal((await s.call("feedback.erase", { id: erasable.id })).erased, true);
  s.advance(366 * 86_400_000);
  s.restart(undefined);
  const freshOwner = s.store.signIn({ provider: "google", subject: "owner", email: "owner@example.test" });
  const renewed = { headers: { Cookie: `${sessionCookieName}=${freshOwner.token}` } };
  assert.equal((await s.call("feedback.admin.show", { id: expiring.id }, renewed)).body, null);
  const db = new DatabaseSync(join(s.directory, "feedback.db"));
  try {
    assert.ok(db.prepare("SELECT erased_at FROM feedback WHERE id = ?").get(expiring.id).erased_at);
  } finally {
    db.close();
  }
});

const imageUpload = "feedback.image.upload";
const imageGet = "feedback.image.get";
const pngType = "image/png";
const imageArgs = (id, requestId, position = 1, round) => ({
  id, requestId, position, policyVersion: feedbackPolicyVersion, mediaType: pngType, ...(round !== undefined && { round }),
});

function rawImage(s, args, bytes, identity = s.maker, headers = {}) {
  const url = new URL(cloudRoute(imageUpload, args).path, s.origin);
  for (const key of ["requestId", "position", "policyVersion", "round"]) {
    if (args[key] !== undefined) url.searchParams.set(key, args[key]);
  }
  return fetch(url, {
    method: "POST", body: bytes,
    headers: { Origin: s.origin, "Content-Type": args.mediaType, ...identity?.headers, ...headers },
  });
}

test("ACC-userfb-image-01 独立上传、并发补传、CLI 二进制输出及身份限制", async (t) => {
  const s = await service(t);
  const draftWithImages = { ...draft("demo-images"), expectedImages: 3 };
  for (const expectedImages of [-1, 1.5, 4, null, "1", ""]) {
    await assert.rejects(s.call("feedback.submit", { ...draftWithImages, expectedImages }), { code: "feedback_invalid" });
  }
  const { id, images } = await s.call("feedback.submit", draftWithImages, s.maker);
  assert.deepEqual(images.map(({ status }) => status), ["missing", "missing", "missing"]);
  await assert.rejects(s.call("feedback.submit", { ...draftWithImages, expectedImages: 1 }, s.maker), { code: "feedback_conflict" });
  const first = imageArgs(id, draftWithImages.clientId);
  const get = { id, clientId: images[0].clientId };
  const demo = demoPng();
  const exact = demoPng({ targetBytes: 4 * 1024 ** 2 });
  const over = demoPng({ targetBytes: exact.length + 1 });
  for (const [identity, status] of [[null, 401], [s.executor, 403], [s.bob, 404], [s.owner, 404]]) {
    assert.equal((await rawImage(s, first, demo, identity)).status, status);
  }
  assert.equal((await rawImage(s, first, demo, s.maker, { Origin: "https://demo.invalid" })).status, 403);
  assert.equal((await rawImage(s, { ...first, requestId: "../demo" }, demo)).status, 400);
  assert.equal((await rawImage(s, { ...first, requestId: "wrong" }, demo)).status, 404);
  assert.equal((await rawImage(s, { ...first, position: 4 }, demo)).status, 404);
  const tooLarge = await rawImage(s, first, over);
  assert.equal(tooLarge.status, 422);
  const failed = await tooLarge.json();
  assert.equal(failed.error_code, "feedback_image_rejected");
  const cliUpload = ["image", "upload", id, first.requestId, "1", first.policyVersion, pngType];
  assert.deepEqual((await s.cli(cliUpload, s.maker, over)).data, failed);
  assert.equal((await s.show(id)).body, draftWithImages.body);
  assert.equal((await s.show(id)).imageRequests[0].images[0].error_code, "feedback_image_rejected");

  const receipts = await Promise.all([1, 2, 3].map((position) => rawImage(s, { ...first, position }, exact).then(async (res) => {
    assert.equal(res.status, 200);
    return res.json();
  })));
  assert.deepEqual((await s.cli(cliUpload, s.maker, exact)).data, receipts[0]);
  assert.equal((await rawImage(s, first, demo)).status, 409);
  assert.equal((await rawImage(s, first, demoPng({ pixel: 7 }))).status, 409);
  const retry = await s.call("feedback.submit", draftWithImages);
  assert.deepEqual(retry.images.map(({ status }) => status), ["received", "received", "received"]);
  for (const identity of [s.alice, s.maker, s.owner]) {
    const res = await s.raw(imageGet, get, { identity });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("content-type"), pngType);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), demo);
  }
  assert.deepEqual(await s.cli(["image", "get", id, get.clientId], s.owner, undefined, true), { data: demo, err: "", code: 0 });
  for (const [identity, status] of [[null, 401], [s.bob, 404], [s.executor, 403]]) {
    assert.equal((await s.raw(imageGet, get, { identity })).status, status);
  }
  const travel = await fetch(new URL(`/api/feedback/${id}/images/%2E%2E%2Fprivate`, s.origin), { headers: s.owner.headers });
  assert.equal(travel.status, 404);
  s.store.revokeMachine(s.alice.user.id, s.maker.id);
  assert.equal((await s.raw(imageGet, get, { identity: s.maker })).status, 401);
  await s.call("feedback.withdraw", { id, revision: 1 });
  assert.equal((await s.raw(imageGet, get, { identity: s.owner })).status, 404);
  const logs = readdirSync(join(s.directory, "logs")).map((name) => readFileSync(join(s.directory, "logs", name), "utf8")).join("");
  assert.match(logs, /feedback_image_rejected/);
  assert.doesNotMatch(logs, /演示反馈|GPS=DEMO|demo-images|slot-0-1/);
});

test("ACC-userfb-image-01 纯图首次成功时才答复，文字与旧轮次截图各自补齐", async (t) => {
  const s = await service(t, feedbackPolicyVersion, { accountDailyCount: 1 });
  const { id } = await s.call("feedback.submit", { ...draft("demo-submission"), expectedImages: 1 });
  const first = await s.ask(id, 1);
  const reply = { ...draft("demo-reply"), id, round: first.round, revision: first.revision, body: "", expectedImages: 1 };
  await assert.rejects(s.call("feedback.reply", { ...reply, expectedImages: 0 }), { code: "feedback_invalid" });
  await assert.rejects(s.call("feedback.reply", { ...reply, expectedImages: 3 }), { code: "feedback_full" });
  const pending = await s.call("feedback.reply", reply);
  assert.equal(pending.status, "needs_info");
  assert.deepEqual((await s.cli(["reply"], s.maker, reply)).data, pending);
  await assert.rejects(s.call("feedback.reply", { ...reply, expectedImages: 2 }), { code: "feedback_conflict" });
  const image = imageArgs(id, reply.clientId, 1, first.round);
  assert.equal((await rawImage(s, image, Buffer.from("demo broken"))).status, 422);
  const waiting = await s.show(id);
  assert.equal(waiting.status, "needs_info");
  assert.equal(waiting.supplemented, false);
  assert.equal(waiting.messages.length, 1);
  assert.equal(waiting.imageRequests[1].images[0].error_code, "feedback_image_rejected");
  assert.equal((await rawImage(s, image, demoPng())).status, 200);
  const accepted = await s.call("feedback.reply", reply);
  assert.equal(accepted.status, "received");
  assert.equal(accepted.images[0].status, "received");
  assert.equal((await s.show(id)).supplemented, true);

  const second = await s.ask(id, accepted.revision);
  const textReply = { ...draft("demo-text-and-image"), id, round: second.round, revision: second.revision, expectedImages: 1 };
  const answered = await s.call("feedback.reply", textReply);
  assert.equal(answered.status, "received");
  assert.equal(answered.images[0].status, "missing");
  const third = await s.ask(id, answered.revision);
  await assert.rejects(s.call("feedback.reply", {
    ...textReply, clientId: "new-round", revision: third.revision, round: third.round,
  }), { code: "feedback_full" });
  for (const version of ["", "wrong-policy"]) {
    s.restart(version);
    assert.equal((await rawImage(s, imageArgs(id, textReply.clientId, 1, second.round), demoPng())).status, 503);
    assert.equal((await s.raw(imageGet, { id, clientId: accepted.images[0].clientId }, { identity: s.owner })).status, 200);
  }
  s.restart(feedbackPolicyVersion);
  const later = imageArgs(id, textReply.clientId, 1, second.round);
  assert.equal((await rawImage(s, later, demoPng())).status, 200);
  assert.equal((await rawImage(s, imageArgs(id, "demo-submission"), demoPng())).status, 200);
  const detail = await s.show(id);
  assert.equal(detail.status, "needs_info");
  assert.equal(detail.revision, third.revision);
  assert.equal(detail.events.filter(({ kind }) => kind === "replied").length, 2);
  await assert.rejects(s.submit("does-not-reset-count"), { code: "feedback_rate_limited" });
});

test("ACC-userfb-image-01 断线释放预留，磁盘满不回滚文字，补传后删号失效", async (t) => {
  const demo = demoPng();
  const s = await service(t, feedbackPolicyVersion, { accountImageBytes: demo.length, totalImageBytes: demo.length });
  const { id } = await s.call("feedback.submit", { ...draft("demo-failure"), expectedImages: 1 });
  const args = imageArgs(id, "demo-failure");
  const url = new URL(cloudRoute(imageUpload, args).path, s.origin);
  url.search = new URLSearchParams({ requestId: args.requestId, position: args.position, policyVersion: args.policyVersion });
  const incoming = once(s.listener, "request");
  const interrupted = request(url, { method: "POST",
    headers: { Origin: s.origin, "Content-Type": pngType, ...s.maker.headers } });
  interrupted.on("error", () => {});
  interrupted.write(demo.subarray(0, 8));
  const [req] = await incoming;
  const closed = new Promise((resolve) => req.once("close", resolve));
  interrupted.destroy();
  await closed;
  const missing = await s.show(id);
  assert.equal(missing.imageRequests[0].images[0].error_code, "feedback_image_failed");

  const write = fs.writeFileSync;
  const mock = t.mock.method(fs, "writeFileSync", (path, ...params) => {
    if (!String(path).endsWith(".img")) return write(path, ...params);
    write(path, demo.subarray(0, 8), params[1]);
    throw Object.assign(new Error("演示磁盘空间不足"), { code: "ENOSPC" });
  });
  syncBuiltinESMExports();
  try {
    const response = await rawImage(s, args, demo);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error_code, "feedback_image_failed");
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(readdirSync(join(s.directory, "feedback-files", s.alice.user.id)), []);
  assert.equal((await s.show(id)).body, missing.body);
  const recovered = await rawImage(s, args, demo);
  assert.equal(recovered.status, 200);
  const { clientId } = await recovered.json();
  const db = new DatabaseSync(join(s.directory, "feedback.db"));
  try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM feedback_image_reservation").get().n, 0);
  } finally {
    db.close();
  }
  const deletion = await s.raw("user.delete", { accountId: s.alice.user.id },
    { identity: s.owner, fields: { confirmEmail: s.alice.user.email } });
  assert.equal(deletion.status, 200);
  assert.equal((await s.raw(imageGet, { id, clientId }, { identity: s.owner })).status, 404);
});
