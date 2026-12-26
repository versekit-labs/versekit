// TikTok 官方接口适配器：对本地 mock 服务端跑通授权、Direct Post、草稿箱，并逐个钉住错误处理。
// 全程只连 127.0.0.1 的 mock，不连 open.tiktokapis.com，不用真实 client_key。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { createInterface } from "node:readline";

const HOME = mkdtempSync(join(tmpdir(), "vk-tta-"));
process.env.HIFABU_HOME = HOME;
process.env.HIFABU_NO_BROWSER = "1";
process.env.HIFABU_TIKTOK_BACKOFF_MS = "1";
process.env.HIFABU_TIKTOK_POLL_MS = "1";

const core = await import("../../core/src/index.mjs");
const store = await import("../../core/src/store.mjs");
const { loadAdapters, buildHandlers, checkAccount, setLoginRecording } = await import("../../core/src/adapters.mjs");
const { createCoreHandlers } = await import("../../core/src/handlers.mjs");
const { createRunner, MAX_ATTEMPTS } = await import("../../core/src/runner.mjs");
const { publishInputFor, publishSubmissionLedger } = await import("../../core/src/publish-flow.mjs");
const { validateAdapter } = await import("../../core/src/contract.mjs");
const { codeChallenge, newCodeVerifier, newState } = await import("../src/pkce.mjs");
const { mp4DurationSeconds } = await import("../src/mp4.mjs");
const { startMock } = await import("./mock-tiktok.mjs");
const { injectStatusFault, statusFaults } = await import("../../core/test/submission-status-faults.mjs");
const adapterModule = await import("../src/index.mjs");
const { credentialPath, writeTokens, clearTokens } = await import("../src/settings.mjs");
const { updateConfig } = await import("../../core/src/config.mjs");

core.migrate();
const db = () => core.open();

let mock;
let adapters;
let coreHandlers;
let n = 0;

before(async () => {
  setLoginRecording(false);
  mock = await startMock();
  process.env.TIKTOK_API_BASE = mock.base;
  process.env.TIKTOK_AUTH_BASE = mock.base;
  process.env.TIKTOK_CLIENT_KEY = mock.state.clientKey;
  process.env.TIKTOK_CLIENT_SECRET = mock.state.clientSecret;
  adapters = (await loadAdapters({ only: ["tiktok-api"] })).adapters;
  coreHandlers = createCoreHandlers({ adapters, log: () => {} });
});
after(() => mock.close());

const reset = (patch = {}) => {
  mock.state.requests.length = 0;
  mock.state.uploads.length = 0;
  mock.state.pollCount = 0;
  Object.assign(mock.state, {
    initError: null,
    creatorError: null,
    tooManyRequests: 0,
    statusSequence: ["PROCESSING_UPLOAD", "PUBLISH_COMPLETE"],
    failReason: null,
    privacyOptions: ["SELF_ONLY"],
    commentDisabled: false,
    duetDisabled: true,
    stitchDisabled: false,
    maxDuration: 600,
    accessTokenInvalid: false,
    tokenRefreshFails: false,
    ...patch,
  });
};
const calls = (path) => mock.state.requests.filter((r) => r.path === path);

/** 做一个最小 mp4：ftyp + moov{mvhd}，时长可指定；尾部补零到 size 字节。 */
function fakeMp4(seconds, size = 3000) {
  const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32BE(v); return b; };
  const box = (type, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([u32(8 + body.length), Buffer.from(type), body]); };
  const mvhd = box("mvhd", Buffer.concat([u32(0), u32(0), u32(0), u32(1000), u32(Math.round(seconds * 1000)), Buffer.alloc(80)]));
  const head = Buffer.concat([box("ftyp", Buffer.from("isom"), u32(0)), box("moov", mvhd)]);
  const pad = Math.max(0, size - head.length);
  const file = join(mkdtempSync(join(tmpdir(), "vk-tta-vid-")), `v${++n}.mp4`);
  writeFileSync(file, Buffer.concat([head, Buffer.alloc(pad, 7)]));
  return file;
}

/** 授权一个新账号：走真实的 account.connect 两段式流程。 */
async function connectedAccount() {
  const group = store.addGroup({ name: `组 ${++n}` });
  const { id } = store.addAccount({ platform: "tiktok-api", handle: `@mock${n}`, displayName: `号${n}`, groupId: group.id });
  const first = await coreHandlers["account.connect"]({ accountId: id });
  assert.equal(first.state, "waiting");
  await mock.approve(first.url, { code: `code_${n}` });
  const done = await coreHandlers["account.connect"]({ accountId: id, timeoutMs: 5000 });
  assert.equal(done.state, "connected");
  return { accountId: id, groupId: group.id };
}

/** 建作品 + 平台稿，按需填发布设置，确认后返回平台稿 id。 */
function plan({ accountId }, { video = fakeMp4(5), meta = null, edit = null, approve = true } = {}) {
  const work = store.upsertWork({ title: `作品 ${++n}`, cuts: [{ title: `作品 ${n}`, versions: [{ language: "default", asset: video }] }], meta });
  const pub = store.createPublish({ timeSource: "user", workId: work.id, accountId });
  if (edit) store.editPublish({ publishId: pub.id, ...edit });
  if (approve) store.approvePublishes({ publishId: pub.id });
  return pub.id;
}

async function drain() {
  const runner = createRunner({ handlers: buildHandlers(adapters, { log: () => {} }), log: () => {} });
  for (let i = 0; i < 5; i++) await runner.tick();
}
const row = (id) => db().prepare("SELECT * FROM publish WHERE id = ?").get(id);
const events = (publishId, type) => db().prepare("SELECT * FROM event WHERE publish_id = ? AND type = ?").all(publishId, type).map((e) => ({ ...e, payload: JSON.parse(e.payload_json) }));

function holdResponse(path) {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  mock.state.beforeResponse = async (incoming) => {
    if (!incoming.startsWith(path)) return;
    entered.resolve();
    await resume.promise;
  };
  return { entered: entered.promise, release() {
    delete mock.state.beforeResponse;
    resume.resolve();
  } };
}

// ------------------------------------------------------------------ ACC-tiktok-api-01：PKCE / 回调 / state

test("PKCE：code_challenge 是 verifier 的 SHA256 hex，不是 base64url", () => {
  // SHA256("abc") 的标准向量
  assert.equal(codeChallenge("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  const v = newCodeVerifier();
  assert.equal(codeChallenge(v), createHash("sha256").update(v).digest("hex"));
  assert.match(codeChallenge(v), /^[0-9a-f]{64}$/);
  assert.notEqual(codeChallenge(v), createHash("sha256").update(v).digest("base64url"));
});

test("PKCE：每次授权新生成 verifier 与 state，长度合规", () => {
  const vs = new Set(Array.from({ length: 20 }, newCodeVerifier));
  assert.equal(vs.size, 20);
  for (const v of vs) assert.match(v, /^[A-Za-z0-9\-._~]{43,128}$/);
  assert.notEqual(newState(), newState());
});

test("授权：回调在 127.0.0.1 临时端口的 /callback/tiktok/，拿到 code 后立刻关端口，授权链接带 hex challenge", async () => {
  reset();
  const group = store.addGroup({ name: `组 ${++n}` });
  const { id } = store.addAccount({ platform: "tiktok-api", handle: "@portcheck", groupId: group.id });
  const first = await coreHandlers["account.connect"]({ accountId: id });
  const url = new URL(first.url);
  assert.equal(url.searchParams.get("client_key"), "mock_key");
  assert.equal(url.searchParams.get("scope"), "user.info.basic,video.publish,video.upload");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.match(url.searchParams.get("code_challenge"), /^[0-9a-f]{64}$/);
  const redirect = new URL(url.searchParams.get("redirect_uri"));
  assert.equal(redirect.hostname, "127.0.0.1");
  assert.equal(redirect.pathname, "/callback/tiktok/");
  // 别的路径不接
  assert.equal((await fetch(`${redirect.origin}/other`)).status, 404);
  const response = await mock.approve(first.url, { code: "code_port" });
  const html = await response.text();
  assert.match(html, /<h1>授权完成<\/h1><p>可以关掉这个页面，回到 Hifabu。<\/p>/);
  assert.doesNotMatch(html, /versekit/i);
  const done = await coreHandlers["account.connect"]({ accountId: id, timeoutMs: 5000 });
  assert.equal(done.state, "connected");
  // 端口已关：再连会被拒
  await assert.rejects(fetch(redirect.origin + redirect.pathname), /fetch failed/);
});

test("授权：state 不符时拒绝并给人话，不用其中的 code，端口也关掉", async () => {
  reset();
  const group = store.addGroup({ name: `组 ${++n}` });
  const { id } = store.addAccount({ platform: "tiktok-api", handle: "@csrf", groupId: group.id });
  const first = await coreHandlers["account.connect"]({ accountId: id });
  const redirect = new URL(new URL(first.url).searchParams.get("redirect_uri"));
  const res = await mock.approve(first.url, { state: "forged", code: "code_csrf" });
  assert.equal(res.status, 400);
  await assert.rejects(coreHandlers["account.connect"]({ accountId: id, timeoutMs: 5000 }), /state 对不上/);
  assert.equal(calls("/v2/oauth/token/").length, 0, "state 不符时不能拿 code 去换 token");
  await assert.rejects(fetch(redirect.origin + redirect.pathname), /fetch failed/);
  assert.equal(db().prepare("SELECT credential_ref FROM account WHERE id=?").get(id).credential_ref, null);
});

test("授权：用户在 TikTok 页面上取消，给人话", async () => {
  reset();
  const group = store.addGroup({ name: `组 ${++n}` });
  const { id } = store.addAccount({ platform: "tiktok-api", handle: "@deny", groupId: group.id });
  const first = await coreHandlers["account.connect"]({ accountId: id });
  await mock.approve(first.url, { error: "access_denied" });
  await assert.rejects(coreHandlers["account.connect"]({ accountId: id, timeoutMs: 5000 }), /取消了授权/);
});

// ------------------------------------------------------------------ ACC-tiktok-api-02：user.info / 凭证 / 续期

test("授权成功：账号名保留、平台昵称单独保存，token 只在本机凭证目录（0600）", async () => {
  reset();
  const { accountId } = await connectedAccount();
  const acc = db().prepare("SELECT * FROM account WHERE id = ?").get(accountId);
  assert.equal(acc.display_name, `号${n}`);
  assert.equal(acc.platform_name, "Mock Creator");
  assert.match(acc.credential_ref, /^tiktok-api\/.+\.json$/);
  const file = credentialPath(acc.credential_ref);
  assert.ok(existsSync(file));
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  const rec = JSON.parse(readFileSync(file, "utf8"));
  assert.match(rec.access_token, /^at_/);
  assert.equal(rec.profile.avatar_url, "https://mock.test/a.jpg");
  // 账号表任何一列都不含 token
  assert.ok(!JSON.stringify(acc).includes(rec.access_token));
  assert.ok(!JSON.stringify(acc).includes(rec.refresh_token));
  // 界面：account.list 带头像
  const list = coreHandlers["account.list"]({});
  const view = list.accounts.find((a) => a.id === accountId);
  assert.equal(view.avatar_url, "https://mock.test/a.jpg");
  assert.equal(view.platform_name, "Mock Creator");
  assert.ok(!JSON.stringify(list).includes(rec.access_token), "account.list 不能带出 token");
  // 授权时调了 user.info.basic，换 token 时带了 verifier 和 redirect_uri
  assert.ok(calls("/v2/user/info/").length >= 1);
});

test("续期：access_token 过期前用 refresh_token 换新并写回；公开接口用的是新 token", async () => {
  reset();
  const acct = await connectedAccount();
  const ref = db().prepare("SELECT credential_ref FROM account WHERE id=?").get(acct.accountId).credential_ref;
  const file = credentialPath(ref);
  const rec = JSON.parse(readFileSync(file, "utf8"));
  const old = rec.access_token;
  writeFileSync(file, JSON.stringify({ ...rec, expires_at: Date.now() + 60_000 }), { mode: 0o600 }); // 一分钟后过期 < 5 分钟边界
  const info = await adapterModule.default.creatorInfo({ accountId: acct.accountId });
  assert.deepEqual(info.privacyLevelOptions, ["SELF_ONLY"]);
  const next = JSON.parse(readFileSync(file, "utf8"));
  assert.notEqual(next.access_token, old);
  assert.ok(next.expires_at > Date.now() + 3600_000);
  assert.equal(calls("/v2/post/publish/creator_info/query/").at(-1).headers.authorization, `Bearer ${next.access_token}`);
});

test("续期失败：账号变「需要重新登录」并发事件", async () => {
  reset({ tokenRefreshFails: true });
  const acct = await connectedAccount();
  const ref = db().prepare("SELECT credential_ref FROM account WHERE id=?").get(acct.accountId).credential_ref;
  const file = credentialPath(ref);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), expires_at: Date.now() - 1000 }), { mode: 0o600 });
  await assert.rejects(checkAccount(adapters, acct.accountId), (err) => err.code === "auth");
  assert.equal(db().prepare("SELECT state FROM account WHERE id=?").get(acct.accountId).state, "expired");
  const ev = db().prepare("SELECT * FROM event WHERE type='account.expired' AND payload_json LIKE ?").all(`%${acct.accountId}%`);
  assert.equal(ev.length, 1);
});

test("没授权过的账号：check 报需要重新登录，不联网", async () => {
  reset();
  const group = store.addGroup({ name: `组 ${++n}` });
  const { id } = store.addAccount({ platform: "tiktok-api", handle: "@fresh", groupId: group.id });
  await assert.rejects(checkAccount(adapters, id), (err) => err.code === "auth" && /还没有授权/.test(err.message));
  assert.equal(mock.state.requests.length, 0);
});

test("client_key / client_secret 只从环境变量或本地配置读：都没有时 ready() 说清楚", () => {
  const saved = { k: process.env.TIKTOK_CLIENT_KEY, s: process.env.TIKTOK_CLIENT_SECRET };
  delete process.env.TIKTOK_CLIENT_KEY;
  delete process.env.TIKTOK_CLIENT_SECRET;
  try {
    assert.match(adapterModule.default.ready(), /应用凭证/);
    core.ensureDirs();
    writeFileSync(core.paths().configFile, JSON.stringify({ tiktok: { client_key: "k", client_secret: "s" } }));
    assert.equal(adapterModule.default.ready(), null, "本地配置也算");
    writeFileSync(core.paths().configFile, "{}");
  } finally {
    process.env.TIKTOK_CLIENT_KEY = saved.k;
    process.env.TIKTOK_CLIENT_SECRET = saved.s;
  }
});

// ------------------------------------------------------------------ ACC-tiktok-api-03：Direct Post / 草稿箱

test("契约：能力声明合法，dry-run 不联网", async () => {
  const info = validateAdapter(adapterModule.default, "adapter-tiktok-api");
  assert.equal(info.platform, "tiktok-api");
  assert.equal(info.publish, "api");
  assert.equal(info.draft, true);
  assert.deepEqual(info.visibility, [], "隐私级别不在适配器里硬编码");
  reset();
  assert.deepEqual(await adapterModule.default.publish({ publishId: "x", asset: "/nonexistent", dryRun: true }), { dryRun: true });
  assert.equal(mock.state.requests.length, 0);
});

test("Direct Post：creator_info → init(FILE_UPLOAD 分片) → 上传 → 轮询 → 已发布", async () => {
  reset();
  process.env.HIFABU_TIKTOK_CHUNK_BYTES = "1024";
  try {
    const acct = await connectedAccount();
    const video = fakeMp4(5, 3000);
    const id = plan(acct, { video, edit: { privacy: "SELF_ONLY", caption: "我的第一条" } });
    await drain();

    const p = row(id);
    assert.equal(p.state, "published");
    assert.equal(p.external_id, mock.state.postId);
    assert.ok(p.published_at);
    assert.equal(p.visibility, "public", "平台稿原本的可见性字段不被适配器改写");

    // 调用顺序：creator_info 在 init 之前
    const order = mock.state.requests.map((r) => r.path).filter((x) => x.startsWith("/v2/post/") || x.startsWith("/upload/"));
    assert.equal(order[0], "/v2/post/publish/creator_info/query/");
    assert.equal(order[1], "/v2/post/publish/video/init/");
    assert.ok(order.indexOf("/upload/v_pub_1") > 1);
    assert.equal(order.at(-1), "/v2/post/publish/status/fetch/");

    const init = mock.state.lastInit.body;
    assert.equal(init.source_info.source, "FILE_UPLOAD");
    assert.equal(init.source_info.video_size, 3000);
    assert.equal(init.source_info.chunk_size, 1024);
    assert.equal(init.source_info.total_chunk_count, 2);
    assert.equal(init.post_info.title, "我的第一条");
    assert.equal(init.post_info.privacy_level, "SELF_ONLY");
    // 评论、合拍、拼接默认全关（disable_* = true）；作品缺省按 AI 生成，没有水印相关字段。
    assert.equal(init.post_info.disable_comment, true);
    assert.equal(init.post_info.disable_duet, true);
    assert.equal(init.post_info.disable_stitch, true);
    assert.equal(init.post_info.brand_organic_toggle, false);
    assert.equal(init.post_info.brand_content_toggle, false);
    assert.equal(init.post_info.is_aigc, true);
    assert.ok(!JSON.stringify(init).toLowerCase().includes("watermark"));

    // 分片：0-1023 与 1024-2999，合起来就是整个文件
    assert.deepEqual(mock.state.uploads.map((u) => u.range), ["bytes 0-1023/3000", "bytes 1024-2999/3000"]);
    assert.equal(mock.state.uploads.reduce((s, u) => s + u.length, 0), 3000);
    assert.equal(mock.state.uploads[0].type, "video/mp4");
  } finally {
    delete process.env.HIFABU_TIKTOK_CHUNK_BYTES;
  }
});

test("ACC-intl-submit-07 人确认后清除旧版提交记录，重发只 init 一次", async () => {
  reset();
  const account = await connectedAccount();
  const id = plan(account, { edit: { draft: true } });
  mock.state.statusSequence = ["SEND_TO_USER_INBOX"];
  store.recordTikTokSubmission(id, true);
  await drain();
  assert.equal(row(id).error_code, "result_unconfirmed");
  assert.equal((await coreHandlers["publish.retry"]({ publishId: id })).requiresConfirmation, true);
  await coreHandlers["publish.retry"]({ publishId: id, again: true });
  await drain();
  assert.equal(row(id).state, "draft_pending");
  assert.equal(calls("/v2/post/publish/inbox/video/init/").length, 1);
});

test("ACC-intl-submit-01/03 init 原子占位，同时调用仅允许一次；缺账本时不 init", async () => {
  reset({ statusSequence: ["SEND_TO_USER_INBOX"] });
  const account = await connectedAccount();
  const id = plan(account, { edit: { draft: true } });
  const path = "/v2/post/publish/inbox/video/init/";
  const ledger = publishSubmissionLedger("tiktok-api");
  db().exec(`CREATE TEMP TRIGGER fail_tiktok_ledger BEFORE INSERT ON meta
    WHEN NEW.key='publish.submission.tiktok-api.${id}'
    BEGIN SELECT RAISE(ABORT,'ledger unavailable'); END`);
  const input = publishInputFor(id);
  try {
    await assert.rejects(adapterModule.default.publish(input), /ledger unavailable/);
    assert.equal(calls(path).length, 0);
    assert.equal(store.hasTikTokSubmission(id), false);
  } finally {
    db().exec("DROP TRIGGER fail_tiktok_ledger");
  }
  const hold = holdResponse(path);
  const submitted = adapterModule.default.publish(input);
  await hold.entered;
  try {
    assert.ok(ledger.read(id));
    assert.equal(store.hasTikTokSubmission(id), true);
    await assert.rejects(adapterModule.default.publish(input), { code: "result_unconfirmed" });
    assert.equal(calls(path).length, 1);
  } finally {
    hold.release();
    await submitted;
  }
  await drain();
});

test("ACC-intl-submit-02/06 租约用完后按 publish_id 只读恢复四种结果", async () => {
  const ledger = publishSubmissionLedger("tiktok-api");
  for (const [platformState, expected] of [
    ["PUBLISH_COMPLETE", "published"], ["SEND_TO_USER_INBOX", "draft_pending"],
    ["FAILED", "failed"], ["PROCESSING_UPLOAD", "notify_pending"],
  ]) {
    const draft = platformState === "SEND_TO_USER_INBOX";
    reset({ statusSequence: [draft ? "SEND_TO_USER_INBOX" : "PUBLISH_COMPLETE"] });
    const account = await connectedAccount();
    const id = plan(account, { edit: draft
      ? { draft: true } : { privacy: "SELF_ONLY", commercial: false } });
    await adapterModule.default.publish(publishInputFor(id));
    assert.ok(ledger.read(id).platformId, "回执的 publish_id 已落账");
    core.transitionPublish(id, draft ? "draft_running" : "auto_running");
    db().prepare("UPDATE run SET state='running', lease_until=0, attempts=2 WHERE target_id=?").run(id);
    reset({ statusSequence: [platformState], failReason: "file_format_check_failed" });

    await drain();
    assert.equal(row(id).state, expected);
    assert.equal(calls("/v2/post/publish/status/fetch/").length, 1);
    assert.equal(mock.state.requests.filter(({ path }) => path.endsWith("/init/")).length, 0);
    assert.equal(Boolean(ledger.read(id)), platformState !== "FAILED");
    assert.equal(store.hasTikTokSubmission(id), platformState !== "FAILED");
  }
});

for (const [status, expected, error] of [
  ["PUBLISH_COMPLETE", "published", null],
  ["SEND_TO_USER_INBOX", "draft_pending", null],
  ["FAILED", "failed", "asset_invalid"],
  ["PROCESSING_UPLOAD", "notify_pending", "result_unconfirmed"],
]) {
  test(`ACC-intl-submit-02 最后一次发布的状态请求超时，重启后只读核对 ${status}`, async () => {
    const draft = status === "SEND_TO_USER_INBOX";
    reset({ statusSequence: [status], failReason: "file_format_check_failed" });
    const id = plan(await connectedAccount(), { edit: draft ? { draft: true } : { privacy: "SELF_ONLY" } });
    const statusPath = "/v2/post/publish/status/fetch/";
    const hold = holdResponse(statusPath);
    const runRow = () => db().prepare("SELECT state, attempts FROM run WHERE kind='publish' AND target_id=?").get(id);
    db().prepare("UPDATE run SET attempts=? WHERE kind='publish' AND target_id=?").run(MAX_ATTEMPTS - 1, id);
    const run = createRunner({ handlers: buildHandlers(adapters, { publishTimeoutMs: 2000 }) }).tick();
    try {
      await hold.entered;
      assert.equal(publishSubmissionLedger("tiktok-api").read(id)?.platformId, "v_pub_1");
      await run;
      assert.deepEqual({ ...runRow() }, { state: "running", attempts: MAX_ATTEMPTS - 1 });
      assert.equal(calls(statusPath).length, 1);
    } finally {
      hold.release();
    }

    store.migrateInternationalSubmissions();
    await drain();
    assert.equal(row(id).state, expected);
    assert.equal(row(id).error_code, error);
    assert.deepEqual({ ...runRow() }, { state: "done", attempts: MAX_ATTEMPTS - 1 });
    assert.equal(mock.state.requests.filter(({ path }) => path.endsWith("/init/")).length, 1);
    assert.deepEqual(calls(statusPath).map(({ body }) => JSON.parse(body).publish_id), ["v_pub_1", "v_pub_1"]);
    assert.equal(publishSubmissionLedger("tiktok-api").hasPublishClick(id), status !== "FAILED");
    assert.equal(store.hasTikTokSubmission(id), status !== "FAILED");
  });
}

for (const [label, fault] of statusFaults) {
  for (const recoverySucceeds of [true, false]) {
    test(`ACC-intl-submit-02 TikTok API ${label}，只读核对${recoverySucceeds ? "成功" : "失败"}`, async (t) => {
      reset({ statusSequence: ["PUBLISH_COMPLETE"] });
      const id = plan(await connectedAccount(), { edit: { privacy: "SELF_ONLY" } });
      const statusPath = "/v2/post/publish/status/fetch/";
      const statusCalls = () => calls(statusPath);
      const setResponseHook = (hook) => { mock.state.statusResponseFault = hook; };
      const fetchMock = injectStatusFault(t, statusPath, fault, setResponseHook);
      const ledger = publishSubmissionLedger("tiktok-api");
      const runRow = () => db().prepare("SELECT state, attempts FROM run WHERE kind='publish' AND target_id=?").get(id);
      db().prepare("UPDATE run SET attempts=? WHERE kind='publish' AND target_id=?").run(MAX_ATTEMPTS - 1, id);
      const runner = () => createRunner({ handlers: buildHandlers(adapters, { publishTimeoutMs: 2000 }) });
      await runner().tick();
      const platformId = ledger.read(id)?.platformId;
      const initialReads = statusCalls().length;
      assert.ok(platformId);
      assert.ok(initialReads >= 1);
      assert.deepEqual({ ...runRow() }, { state: "running", attempts: MAX_ATTEMPTS - 1 });
      if (recoverySucceeds) {
        setResponseHook(null);
        fetchMock?.mock.restore();
      }

      store.migrateInternationalSubmissions();
      const restarted = runner();
      for (let i = 0; i < 3; i++) await restarted.tick();
      assert.equal(row(id).state, recoverySucceeds ? "published" : "notify_pending");
      assert.equal(row(id).error_code, recoverySucceeds ? null : "result_unconfirmed");
      assert.deepEqual({ ...runRow() }, { state: "done", attempts: MAX_ATTEMPTS - 1 });
      assert.deepEqual(statusCalls().slice(initialReads).map(({ body }) => JSON.parse(body).publish_id), [platformId]);
      assert.equal(calls("/v2/post/publish/video/init/").length, 1);
      assert.equal(mock.state.uploads.length, 1);
    });
  }
}

for (const platformCode of ["access_token_invalid", "spam_risk_too_many_posts"]) {
  test(`ACC-intl-submit-02 TikTok API 核对前先记录账号限制：${platformCode}`, async (t) => {
    reset({ statusSequence: ["PUBLISH_COMPLETE"] });
    const account = await connectedAccount();
    const id = plan(account, { edit: { privacy: "SELF_ONLY" } });
    const statusPath = "/v2/post/publish/status/fetch/";
    mock.state.statusResponseFault = (res) => res.writeHead(403, { "Content-Type": "application/json" })
      .end(JSON.stringify({ error: { code: platformCode } }));
    t.after(() => { mock.state.statusResponseFault = null; });

    await createRunner({ handlers: buildHandlers(adapters) }).tick();
    const restricted = store.getAccount(account.accountId);
    if (platformCode === "access_token_invalid") {
      assert.equal(restricted.state, "expired");
      assert.equal(events(id, "account.expired").length, 1);
    } else {
      assert.equal(restricted.is_manual, 1);
      assert.ok(restricted.paused_until > Date.now());
      assert.equal(events(id, "publish.needs_human")[0]?.payload.platform_error, platformCode);
    }
    assert.equal(calls(statusPath).length, 1);

    mock.state.statusResponseFault = null;
    await drain();
    assert.equal(row(id).state, "published");
    assert.equal(calls(statusPath).length, 2);
    assert.equal(calls("/v2/post/publish/video/init/").length, 1);
    assert.equal(mock.state.uploads.length, 1);
  });
}

test("Direct Post：人打开的开关、AI 生成标记都进请求", async () => {
  reset({ duetDisabled: false });
  const acct = await connectedAccount();
  const id = plan(acct, { meta: { ai_generated: true }, edit: { privacy: "SELF_ONLY", comment: true, duet: true } });
  await drain();
  assert.equal(row(id).state, "published");
  const post = mock.state.lastInit.body.post_info;
  assert.equal(post.is_aigc, true, "AI 生成的作品要带 is_aigc");
  assert.equal(post.disable_comment, false);
  assert.equal(post.disable_duet, false);
  assert.equal(post.disable_stitch, true);

  const workId = row(id).work_id;
  store.setWorkAiGenerated(workId, false);
  const anotherAccount = await connectedAccount();
  const another = store.createPublish({ timeSource: "user", workId, accountId: anotherAccount.accountId });
  store.editPublish({ publishId: another.id, privacy: "SELF_ONLY" });
  const draft = row(another.id);
  db().prepare("UPDATE publish SET overrides_json = ? WHERE id = ?")
    .run(JSON.stringify({ ...JSON.parse(draft.overrides_json), ai_generated: true }), another.id);
  db().prepare("UPDATE cut_version SET meta_json = ? WHERE id = ?").run('{"ai_generated":true}', draft.version_id);
  store.approvePublishes({ publishId: another.id });
  await drain();
  assert.equal(row(another.id).state, "published");
  assert.ok(!("is_aigc" in mock.state.lastInit.body.post_info), "成片版本和平台稿都不能覆盖作品");
  assert.equal(post.is_aigc, true);
});

test("Direct Post：商业披露按选项映射到两项 API 开关", async () => {
  const privacy = "PUBLIC_TO_EVERYONE";
  reset({ privacyOptions: [privacy] });
  const acct = await connectedAccount();
  for (const [brandOrganic, brandContent] of [[true, false], [false, true], [true, true]]) {
    const video = fakeMp4(5);
    const id = plan(acct, { video, edit: { privacy, commercial: true, brandOrganic, brandContent }, approve: false });
    mock.state.pollCount = 0;
    await adapterModule.default.publish({ publishId: id, asset: video });
    const { post_info } = mock.state.lastInit.body;
    assert.equal(post_info.brand_organic_toggle, brandOrganic);
    assert.equal(post_info.brand_content_toggle, brandContent);
    assert.equal(Object.hasOwn(post_info, "commercial_content"), false);
  }
});

test("Direct Post：即使读到绕过编辑入口的非法设置，适配器也会拒绝且不上载", async () => {
  reset();
  const acct = await connectedAccount();
  const video = fakeMp4(5);
  const id = plan(acct, { video, approve: false });
  for (const [paid, message] of [[false, "开启商业内容后，请至少选择自有品牌或付费合作。"], [true, "付费合作不能设为仅自己可见。"]]) {
    const tiktok = { privacy_level: "SELF_ONLY", commercial_content: true, brand_content_toggle: paid };
    db().prepare("UPDATE publish SET overrides_json = ? WHERE id = ?").run(JSON.stringify({ tiktok }), id);
    await assert.rejects(adapterModule.default.publish({ publishId: id, asset: video }), { code: "platform_reject", message });
  }
  assert.equal(calls("/v2/post/publish/video/init/").length, 0);
  assert.equal(mock.state.uploads.length, 0);
});

test("草稿箱：inbox/video/init，状态是「已送到草稿箱」(draft_pending)，不算已发布，且说清是你的选择", async () => {
  reset({ statusSequence: ["PROCESSING_UPLOAD", "SEND_TO_USER_INBOX"] });
  const acct = await connectedAccount();
  const id = plan(acct, { edit: { draft: true, commercial: true, brandOrganic: true, brandContent: true } });
  await drain();
  const p = row(id);
  assert.equal(p.state, "draft_pending");
  assert.equal(p.published_at, null);
  assert.equal(mock.state.lastInit.path, "/v2/post/publish/inbox/video/init/");
  assert.equal(calls("/v2/post/publish/video/init/").length, 0);
  assert.equal(calls("/v2/post/publish/creator_info/query/").length, 0, "草稿箱不需要隐私级别，也不查 creator_info");
  assert.ok(!("post_info" in mock.state.lastInit.body));
  const [ev] = events(id, "publish.needs_human");
  assert.equal(ev.payload.kind, "draft_sent");
  assert.match(ev.payload.message, /草稿箱.*TikTok App.*不是发布失败/);
  assert.equal(p.error_code, null);
});

test("隐私级别没选：适配器拒绝，没有任何上传；核心在确认时就拦下并给人话", async () => {
  reset();
  const acct = await connectedAccount();
  const work = store.upsertWork({ title: `作品 ${++n}`, cuts: [{ title: "c", versions: [{ language: "default", asset: fakeMp4(5) }] }] });
  const pub = store.createPublish({ timeSource: "user", workId: work.id, accountId: acct.accountId });
  assert.throws(() => store.approvePublishes({ publishId: pub.id }), /没选不会发/);
  assert.throws(() => store.publishNow({ publishId: pub.id }), /没选不会发/);
  assert.equal(row(pub.id).state, "pending_confirm");
  // 绕过确认直接进队列（不该发生，但防线要在）：适配器也不发
  db().prepare("UPDATE publish SET state='queued' WHERE id=?").run(pub.id);
  core.enqueue({ kind: "publish", targetType: "publish", targetId: pub.id, lane: acct.accountId });
  await drain();
  assert.equal(calls("/v2/post/publish/video/init/").length, 0);
  assert.match(row(pub.id).error_message, /还没选 TikTok 隐私级别/);
});

test("隐私选项只来自 creator_info：未审核阶段只给 SELF_ONLY，选 PUBLIC 被拒", async () => {
  reset({ privacyOptions: ["SELF_ONLY"] });
  const acct = await connectedAccount();
  const id = plan(acct, { edit: { privacy: "PUBLIC_TO_EVERYONE" } });
  await drain();
  assert.notEqual(row(id).state, "published");
  assert.match(row(id).error_message, /PUBLIC_TO_EVERYONE 现在不可选.*SELF_ONLY/);
  assert.equal(calls("/v2/post/publish/video/init/").length, 0);

  // creator_info 放开后同样的代码就能发公开：选项不是硬编码的
  reset({ privacyOptions: ["PUBLIC_TO_EVERYONE", "SELF_ONLY"] });
  const id2 = plan(acct, { edit: { privacy: "PUBLIC_TO_EVERYONE" } });
  await drain();
  assert.equal(row(id2).state, "published");
  assert.equal(row(id2).visibility, "public");
  assert.equal(mock.state.lastInit.body.post_info.privacy_level, "PUBLIC_TO_EVERYONE");
});

test("creator_info 不允许的开关被打开：发布前就报错", async () => {
  reset({ duetDisabled: true });
  const acct = await connectedAccount();
  const id = plan(acct, { edit: { privacy: "SELF_ONLY", duet: true } });
  await drain();
  assert.match(row(id).error_message, /合拍/);
  assert.equal(calls("/v2/post/publish/video/init/").length, 0);
});

test("时长超过 creator_info 上限：在上传前就报错（asset_invalid）", async () => {
  reset({ maxDuration: 60 });
  const acct = await connectedAccount();
  const video = fakeMp4(125, 2000);
  assert.equal(Math.round(mp4DurationSeconds(video)), 125);
  const id = plan(acct, { video, edit: { privacy: "SELF_ONLY" } });
  await drain();
  const p = row(id);
  assert.equal(p.state, "failed");
  assert.equal(p.error_code, "asset_invalid");
  assert.match(p.error_message, /125 秒.*最长 60 秒/);
  assert.equal(calls("/v2/post/publish/video/init/").length, 0);
  assert.equal(mock.state.uploads.length, 0);
});

test("TikTok 处理失败（fail_reason）：留现场，error_code + 人话", async () => {
  reset({ statusSequence: ["PROCESSING_UPLOAD", "FAILED"], failReason: "duration_check_failed" });
  const acct = await connectedAccount();
  const id = plan(acct, { edit: { privacy: "SELF_ONLY" } });
  await drain();
  assert.equal(row(id).state, "failed");
  assert.equal(row(id).error_code, "asset_invalid");
  assert.match(row(id).error_message, /duration_check_failed/);
});

// ------------------------------------------------------------------ ACC-tiktok-api-04：错误处理

test("429：指数退避后重试，最终成功", async () => {
  reset({ tooManyRequests: 2 });
  const acct = await connectedAccount();
  const id = plan(acct, { edit: { privacy: "SELF_ONLY" } });
  await drain();
  assert.equal(row(id).state, "published");
  assert.equal(calls("/v2/post/publish/video/init/").length, 3, "两次 429 + 一次成功");
});

test("429 一直不停：退避用尽后是 quota（可由队列稍后重试），不是静默失败", async () => {
  reset({ tooManyRequests: 99 });
  const acct = await connectedAccount();
  const id = plan(acct, { edit: { privacy: "SELF_ONLY" } });
  await drain();
  assert.equal(calls("/v2/post/publish/video/init/").length, 5, "1 次 + 4 次退避重试");
  assert.equal(row(id).error_code, "quota");
  assert.match(row(id).error_message, /持续限流/);
  assert.notEqual(row(id).state, "published");
});

for (const code of ["spam_risk_too_many_posts", "spam_risk_user_banned_from_posting", "reached_active_user_cap"]) {
  test(`${code}：立即暂停账号、推事件、不重试`, async () => {
    reset({ initError: { status: 403, code } });
    const acct = await connectedAccount();
    const id = plan(acct, { edit: { privacy: "SELF_ONLY" } });
    // 同一账号还有一条排着的：暂停后它不能绕过去
    const id2 = plan(acct, { edit: { privacy: "SELF_ONLY" } });
    await drain();

    assert.equal(calls("/v2/post/publish/video/init/").length, 1, "不重试：init 只被调了一次");
    const p = row(id);
    assert.equal(p.state, "notify_pending");
    assert.equal(p.error_code, "platform_reject");
    assert.ok(p.error_message.includes(code), "人话里带着 TikTok 的原始码");
    assert.equal(db().prepare("SELECT state FROM run WHERE target_id=?").get(id).state, "done", "run 正常结束，不再排重试");

    const acc = db().prepare("SELECT is_manual, state, paused_until FROM account WHERE id=?").get(acct.accountId);
    assert.equal(acc.is_manual, 1, "账号已暂停");
    assert.equal(acc.paused_until, Number.MAX_SAFE_INTEGER, "只由人恢复");
    assert.equal(acc.state, code === "spam_risk_user_banned_from_posting" ? "banned" : "ok");

    const [ev] = events(id, "publish.needs_human");
    assert.equal(ev.severity, "critical");
    assert.equal(ev.payload.platform_error, code);
    assert.equal(ev.payload.accountPaused, true);
    assert.equal(events(id, "account.banned").length, code === "spam_risk_user_banned_from_posting" ? 1 : 0);

    // 另一条没有被发出去：暂停是真的
    const q = row(id2);
    assert.equal(q.state, "queued");
    assert.equal(calls("/v2/post/publish/video/init/").length, 1);
    const waiting = db().prepare("SELECT state, attempts FROM run WHERE target_id=?").get(id2);
    assert.deepEqual({ ...waiting }, { state: "queued", attempts: 0 });
    assert.equal(mock.state.uploads.length, 0);
    if (code === "spam_risk_too_many_posts") {
      coreHandlers["account.mode"]({ accountId: acct.accountId, mode: "auto" });
      assert.equal(store.getAccount(acct.accountId).paused_until, null);
      assert.equal(store.getAccount(acct.accountId).is_manual, 0);
      mock.state.initError = null;
      await drain();
      assert.equal(row(id2).state, "published");
    }
  });
}

test("token 失效（access_token_invalid）：转「需要重新登录」，不重试", async () => {
  reset();
  const acct = await connectedAccount();
  mock.state.accessTokenInvalid = true; // 授权之后 token 被用户在 TikTok 里撤销
  const id = plan(acct, { edit: { privacy: "SELF_ONLY" } });
  await drain();
  const p = row(id);
  assert.equal(p.state, "blocked");
  assert.equal(p.error_code, "auth");
  assert.equal(db().prepare("SELECT state FROM account WHERE id=?").get(acct.accountId).state, "expired");
  assert.equal(events(id, "account.expired").length, 1);
  assert.equal(calls("/v2/post/publish/creator_info/query/").length, 1);
});

test("account.creator：展示 creator_info（隐私选项、开关、最长时长）", async () => {
  reset({ privacyOptions: ["SELF_ONLY", "MUTUAL_FOLLOW_FRIENDS"], maxDuration: 180 });
  const acct = await connectedAccount();
  const info = await coreHandlers["account.creator"]({ accountId: acct.accountId });
  assert.deepEqual(info.privacyLevelOptions, ["SELF_ONLY", "MUTUAL_FOLLOW_FRIENDS"]);
  assert.equal(info.duetDisabled, true);
  assert.equal(info.maxVideoPostDurationSec, 180);
});

test("未审核应用被拒：提示要求账号设为私密，不再说只能发仅自己可见", async () => {
  const { classifyError } = await import("../src/api.mjs");
  const err = classifyError("unaudited_client_can_only_post_to_private_accounts", "x");
  assert.equal(err.code, "platform_reject");
  assert.match(err.message, /设置和隐私 → 隐私 → 私密账号/);
  assert.match(err.message, /再重试/);
  assert.match(err.message, /通过审核后就没有这个限制/);
  assert.doesNotMatch(err.message, /只能发「仅自己可见」/);
});

// ---- ACC-tiktok-api-07：代理 ----
const { proxiedFetch, proxyFor } = await import("../src/proxy.mjs");
const { callApi } = await import("../src/api.mjs");
const { createServer: createHttpServer } = await import("node:http");
const { connect: netConnect } = await import("node:net");

const startFakeProxy = async () => {
  const seen = [];
  const server = createHttpServer((req, res) => {
    // 明文 http 请求：路径是完整 URL，转发给真正的目标。
    seen.push({ method: req.method, url: req.url });
    const u = new URL(req.url);
    const up = createHttpServer;
    void up;
    import("node:http").then(({ request }) => {
      const r = request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method, headers: req.headers }, (ur) => {
        res.writeHead(ur.statusCode, ur.headers);
        ur.pipe(res);
      });
      req.pipe(r);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { seen, url: `http://user:secret@127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
};

test("代理：设了 ALL_PROXY，请求确实经过代理；不用设 NODE_USE_ENV_PROXY", async () => {
  const px = await startFakeProxy();
  try {
    const res = await proxiedFetch(`${mock.base}/v2/post/publish/status/fetch/`, { method: "POST" }, { ALL_PROXY: px.url });
    assert.ok(res.status > 0);
    assert.equal(px.seen.length, 1);
    assert.match(px.seen[0].url, /\/v2\/post\/publish\/status\/fetch\//);
  } finally {
    await px.close();
  }
});

test("代理：HTTPS 目标经 CONNECT 隧道发出，不直连目标 443", async () => {
  const { execFileSync } = await import("node:child_process");
  const { createServer: createTlsServer } = await import("node:https");
  const dir = mkdtempSync(join(tmpdir(), "vk-tls-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  const targetSeen = [];
  const target = createTlsServer({ key: readFileSync(join(dir, "k.pem")), cert: readFileSync(join(dir, "c.pem")) }, (req, res) => {
    targetSeen.push(req.url);
    res.end("ok");
  });
  await new Promise((r) => target.listen(0, "127.0.0.1", r));
  const connects = [];
  const proxy = createHttpServer();
  proxy.on("connect", (req, client, head) => {
    connects.push(req.url);
    const [host, port] = req.url.split(":");
    const up = netConnect(Number(port), host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) up.write(head);
      up.pipe(client);
      client.pipe(up);
    });
    up.on("error", () => client.destroy());
    client.on("error", () => up.destroy());
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const savedTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"; // 目标是自签证书
  try {
    const tport = target.address().port;
    const res = await proxiedFetch(`https://127.0.0.1:${tport}/raw?x=1`, { method: "GET" }, { HTTPS_PROXY: `http://127.0.0.1:${proxy.address().port}`, NO_PROXY: "" });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "ok");
    assert.deepEqual(connects, [`127.0.0.1:${tport}`]);
    assert.deepEqual(targetSeen, ["/raw?x=1"]);
  } finally {
    if (savedTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = savedTls;
    proxy.close();
    target.close();
  }
});

test("代理：NO_PROXY 命中的主机直连，不经过代理", async () => {
  const px = await startFakeProxy();
  try {
    const env = { HTTP_PROXY: px.url, NO_PROXY: "localhost,127.0.0.1" };
    assert.equal(proxyFor(`${mock.base}/x`, env), null);
    await proxiedFetch(`${mock.base}/v2/post/publish/status/fetch/`, { method: "POST" }, env);
    assert.equal(px.seen.length, 0);
  } finally {
    await px.close();
  }
});

test("代理：小写变量也认", () => {
  assert.equal(proxyFor("https://open.tiktokapis.com/", { https_proxy: "127.0.0.1:7890" }), "http://127.0.0.1:7890");
});

test("代理不通：error_code 是 network_unreachable，人话点名要检查的代理变量，不是 fetch failed", async () => {
  const saved = process.env.HTTPS_PROXY;
  const savedHttp = process.env.HTTP_PROXY;
  const savedNo = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
  delete process.env.NO_PROXY; // 开发机的 NO_PROXY 可能含 127.0.0.1，会让请求绕开假代理
  delete process.env.no_proxy;
  process.env.HTTP_PROXY = "http://127.0.0.1:1"; // 没人监听
  try {
    await assert.rejects(
      () => callApi("/v2/x/", { token: "t" }),
      (err) => {
        assert.equal(err.code, "network_unreachable");
        assert.match(err.message, /网络或代理/);
        assert.match(err.message, /HTTPS_PROXY/);
        assert.match(err.message, /ALL_PROXY/);
        assert.doesNotMatch(err.message, /^连不上 TikTok（fetch failed/);
        return true;
      },
    );
  } finally {
    if (savedHttp === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = savedHttp;
    if (saved !== undefined) process.env.HTTPS_PROXY = saved;
    for (const [k, v] of Object.entries(savedNo)) if (v !== undefined) process.env[k] = v;
  }
});

test("ACC-acct-iso-05/06：官方接口换号清授权令牌：这个账号的令牌文件没了、check 判没连上，别的账号的令牌还在", async () => {
  const a = await connectedAccount();
  const b = await connectedAccount();
  const refOf = (id) => db().prepare("SELECT credential_ref FROM account WHERE id=?").get(id).credential_ref;
  const refA = refOf(a.accountId);
  const refB = refOf(b.accountId);
  assert.ok(existsSync(credentialPath(refA)) && existsSync(credentialPath(refB)));
  const out = await adapterModule.default.logout({ accountId: a.accountId, credentialRef: refA });
  assert.equal(out.removed, true);
  assert.equal(existsSync(credentialPath(refA)), false, "这个账号的令牌文件已删");
  assert.equal(existsSync(credentialPath(refB)), true, "别的账号的令牌不动");
  assert.equal((await adapterModule.default.logout({ accountId: a.accountId, credentialRef: refA })).removed, false, "重复清不报错");
  db().prepare("UPDATE account SET credential_ref = NULL WHERE id=?").run(a.accountId); // hifabu 的 logout 同步清账号行
  await assert.rejects(checkAccount(adapters, a.accountId), (err) => err.code === "auth", "清掉令牌后 check 判需要重新登录");
  assert.equal(db().prepare("SELECT state FROM account WHERE id=?").get(a.accountId).state, "expired", "状态变没连上");
  assert.equal((await checkAccount(adapters, b.accountId)).state, "ok", "别的账号照常");
});

test("ACC-tiktok-api-11：拒绝忙中更换，断开旧授权并撤销旧确认，重启后用新授权只发一次", { timeout: 20_000 }, async () => {
  const oldHome = process.env.HIFABU_HOME;
  const rotationHome = mkdtempSync(join(tmpdir(), "vk-tta-rotate-"));
  const oldPair = { clientKey: mock.state.clientKey, clientSecret: mock.state.clientSecret };
  const nextPair = { clientKey: "mock_replacement_key", clientSecret: "mock_replacement_secret" };
  const save = (pair = nextPair, extra = {}) => coreHandlers["account.credentials"]({ platform: "tiktok-api", ...pair, ...extra });
  const currentApp = () => coreHandlers["platform.list"]().platforms.find(({ platform }) => platform === "tiktok-api");
  const runsFor = (id) => db().prepare("SELECT * FROM run WHERE target_id = ? ORDER BY created_at, rowid").all(id);
  const configFile = () => readFileSync(core.paths().configFile, "utf8");
  core.close();
  process.env.HIFABU_HOME = rotationHome;
  try {
    core.migrate();
    updateConfig({ tiktok: { client_key: oldPair.clientKey, client_secret: oldPair.clientSecret } });
    delete process.env.TIKTOK_CLIENT_SECRET;
    assert.equal(currentApp().credentials.source, "env", "只覆盖一个字段也算环境变量供给");
    assert.throws(save, { code: "tiktok_credentials_from_env" });
    delete process.env.TIKTOK_CLIENT_KEY;
    reset();
    const main = await connectedAccount();
    const limited = await connectedAccount();
    db().prepare("UPDATE account SET state = 'banned', is_manual = 1, paused_until = ?, pause_reason = 'mock ban' WHERE id = ?")
      .run(Number.MAX_SAFE_INTEGER, limited.accountId);
    const otherGroup = store.addGroup({ name: "其他平台" });
    const browser = store.addAccount({ platform: "tiktok", handle: "@web_rotation", groupId: otherGroup.id, credentialRef: "old-web.json" });
    const youtube = store.addAccount({ platform: "youtube", handle: "@youtube_rotation", groupId: main.groupId, credentialRef: "old-youtube.json" });
    const isolated = [browser.id, youtube.id].map((id) => store.getAccount(id));
    const oldRef = store.getAccount(main.accountId).credential_ref;

    const assertBusy = (id) => {
      const config = configFile();
      const account = store.getAccount(main.accountId);
      const publish = id ? row(id) : null;
      const runs = id ? runsFor(id) : null;
      const same = save(oldPair);
      assert.equal(same.changed, false);
      assert.throws(save, { code: "tiktok_credentials_busy" });
      assert.equal(configFile(), config);
      assert.deepEqual(store.getAccount(main.accountId), account);
      if (id) {
        assert.deepEqual(row(id), publish);
        assert.deepEqual(runsFor(id), runs);
      }
    };

    const queued = plan(main, { edit: { privacy: "SELF_ONLY" }, approve: false });
    store.publishNow({ publishId: queued });
    {
      const claimed = Promise.withResolvers();
      const resume = Promise.withResolvers();
      const publishHandlers = buildHandlers(adapters, { log: () => {} });
      const runner = createRunner({ handlers: { ...publishHandlers, async publish(run) {
        claimed.resolve();
        await resume.promise;
        return publishHandlers.publish(run);
      } } });
      const tick = runner.tick();
      await claimed.promise;
      try {
        assert.equal(row(queued).state, "queued");
        assert.equal(runsFor(queued)[0].state, "running");
        assertBusy(queued);
      } finally {
        resume.resolve();
        await tick;
      }
      assert.equal(row(queued).state, "published");
    }

    const draftSent = plan(main, { edit: { draft: true, at: Date.now() + 3600e3 }, approve: false });
    reset({ statusSequence: ["SEND_TO_USER_INBOX"] });
    await adapterModule.default.publish({ publishId: draftSent, asset: store.getPublish(draftSent).asset_path }).then((result) => {
      // The normal runner assertions below exercise draft state transitions; keep this fixture terminal.
      assert.equal(result.state, "draft_pending");
      db().prepare("UPDATE publish SET state='draft_pending', external_id=? WHERE id=?").run(result.id, draftSent);
    });

    for (const path of ["/upload/", "/v2/post/publish/status/fetch/"]) {
      reset();
      const id = plan(main, { edit: { privacy: "SELF_ONLY" }, approve: false });
      // Use the isolated mock clock slots so earlier sandbox posts do not hold these runs.
      db().prepare("UPDATE publish SET scheduled_at = ? WHERE id = ?").run(Date.now() - 60_000, id);
      core.transitionPublish(id, "queued", { reason: "approved_now_by_operator" });
      core.enqueue({ kind: "publish", targetType: "publish", targetId: id, lane: main.accountId });
      const hold = holdResponse(path);
      const tick = drain();
      await hold.entered;
      try {
        assertBusy(id);
      } finally {
        hold.release();
        await tick;
      }
      assert.equal(row(id).state, "published");
    }

    reset();
    const file = credentialPath(oldRef);
    const token = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...token, expires_at: Date.now() - 1 }));
    // The mock exposes its most recently issued refresh token. Point it at the main account.
    mock.state.refreshToken = token.refresh_token;
    const hold = holdResponse("/v2/oauth/token/");
    const check = checkAccount(adapters, main.accountId);
    await hold.entered;
    try {
      assertBusy();
    } finally {
      hold.release();
      await check;
    }
    const authGroup = store.addGroup({ name: "回调测试" });
    const authAccount = store.addAccount({ platform: "tiktok-api", handle: "@late_callback", groupId: authGroup.id });
    const oauth = await coreHandlers["account.connect"]({ accountId: authAccount.id });
    assertBusy();
    await mock.approve(oauth.url, { error: "access_denied" });
    await assert.rejects(coreHandlers["account.connect"]({ accountId: authAccount.id, timeoutMs: 1000 }), /取消了授权/);

    const future = Date.now() + 24 * 3600e3;
    const draft = plan(main, { edit: { draft: true, at: future }, approve: true });
    const direct = plan(main, { edit: { privacy: "SELF_ONLY", at: future + 3600e3 }, approve: true });
    const unknown = plan(main, { edit: { privacy: "SELF_ONLY" }, approve: false });
    core.transitionPublish(unknown, "queued", { reason: "approved_now_by_operator" });
    store.recordTikTokSubmission(unknown, true);
    core.enqueue({ kind: "publish", targetType: "publish", targetId: unknown, lane: main.accountId });
    const impact = currentApp().credentialImpact;
    assert.deepEqual(impact, { accounts: 2, publishes: 3, uncertain: 1 });
    assert.throws(() => save(nextPair, { expectedImpact: "{}" }), { code: "tiktok_credentials_impact_changed" });

    const { clientCredentials, planClientCredentials } = await import("../src/settings.mjs");
    planClientCredentials(nextPair).stage("uncommitted");
    core.close();
    assert.deepEqual(clientCredentials(), oldPair, "写了待生效文件、事务没提交，重启还读旧应用");
    assert.equal(store.getAccount(main.accountId).credential_ref, oldRef);

    // Let the SQLite transaction commit, then reopen before config cleanup/handoff.
    const adapter = adapters[0].adapter;
    const stoppedBeforeCleanup = createCoreHandlers({ adapters: [{ ...adapters[0], adapter: {
      ...adapter,
      credentials: {
        ...adapter.credentials,
        plan: (pair) => ({ ...planClientCredentials(pair), finish() { throw new Error("mock interruption"); } }),
      },
    } }], log: () => {} });
    const committed = stoppedBeforeCleanup["account.credentials"]({
      platform: "tiktok-api", ...nextPair, expectedImpact: JSON.stringify(impact),
    });
    assert.deepEqual(committed.impact, impact);
    core.close();
    assert.deepEqual(clientCredentials(), nextPair, "事务已提交、配置还在过渡态，重启读取新应用");
    assert.equal(store.getAccount(main.accountId).credential_ref, null);
    assert.equal(store.getAccount(main.accountId).state, "expired");
    assert.equal(store.getAccount(limited.accountId).state, "banned");
    assert.equal(store.getAccount(limited.accountId).paused_until, Number.MAX_SAFE_INTEGER);
    assert.deepEqual([browser.id, youtube.id].map((id) => store.getAccount(id)), isolated);
    assert.equal(row(queued).state, "published");
    assert.equal(row(draftSent).state, "draft_pending");
    assert.equal(row(unknown).state, "notify_pending");
    assert.equal(row(unknown).error_code, "result_unconfirmed");
    assert.match(row(unknown).error_message, /核对/);
    for (const [id, at] of [[draft, future], [direct, future + 3600e3]]) {
      assert.equal(row(id).state, "pending_confirm");
      assert.equal(row(id).scheduled_at, at);
      assert.equal(row(id).approved_now, 0);
      assert.equal(runsFor(id)[0].state, "canceled");
      assert.throws(() => coreHandlers["publish.now"]({ publishId: id }), { code: "tiktok_reauthorization_required" });
    }
    const stale = await mock.approve(oauth.url, { code: "old-auth" }).catch((err) => err);
    assert.ok(stale instanceof Error, "旧回调端口已关闭");
    assert.equal(store.getAccount(authAccount.id).credential_ref, null);
    assert.equal(JSON.parse(row(direct).overrides_json).tiktok.privacy_level, undefined);
    reset();
    const { ensureAccessToken } = await import("../src/auth.mjs");
    await assert.rejects(ensureAccessToken(oldRef), { code: "auth" });
    await drain();
    assert.equal(mock.state.requests.length, 0, "旧令牌和旧待跑任务零调用");

    Object.assign(mock.state, nextPair);
    const login = await coreHandlers["account.connect"]({ accountId: main.accountId });
    await mock.approve(login.url, { code: "rotated-auth" });
    await coreHandlers["account.connect"]({ accountId: main.accountId, timeoutMs: 1000 });
    reset();
    await drain();
    assert.equal(mock.state.requests.length, 0, "重连后还没有确认，不自动发");
    assert.throws(() => coreHandlers["publish.now"]({ publishId: direct }), /先选隐私级别/);
    store.editPublish({ publishId: direct, privacy: "SELF_ONLY" });
    // Scheduled confirmation preserves the re-confirmed schedule. Advance only the runner clock.
    await coreHandlers["publish.approve"]({ publishId: direct, when: "scheduled" });
    const runner = createRunner({ handlers: buildHandlers(adapters, { log: () => {} }), now: () => future + 7200e3 });
    await runner.tick();
    await runner.tick();
    assert.equal(row(direct).state, "published");
    assert.equal(row(draft).state, "pending_confirm");
    assert.equal(calls("/v2/post/publish/inbox/video/init/").length, 0);
    assert.equal(calls("/v2/post/publish/video/init/").length, 1);
    assert.equal(calls("/v2/post/publish/video/init/")[0].headers.authorization, `Bearer ${mock.state.accessToken}`);
    assert.ok(calls("/v2/post/publish/creator_info/query/").length >= 2, "重新确认和发布均核对 creator_info");
    const eventPayloads = db().prepare("SELECT payload_json FROM event WHERE type='account.credentials_saved'").all();
    assert.ok(eventPayloads.some(({ payload_json }) => JSON.parse(payload_json).error_code === "tiktok_credentials_busy"));
    assert.ok(!JSON.stringify(eventPayloads).includes(nextPair.clientSecret));
  } finally {
    Object.assign(mock.state, oldPair);
    core.close();
    process.env.HIFABU_HOME = oldHome;
    process.env.TIKTOK_CLIENT_KEY = oldPair.clientKey;
    process.env.TIKTOK_CLIENT_SECRET = oldPair.clientSecret;
  }
});

// ------------------------------------------------------------------ ACC-net-route-10：续期跨进程一次只跑一个
// 每个「进程」都是真实子进程；两条线路是两个本机假代理，可以暂扣、丢弃、改写请求。

const AUTH_URL = new URL("../src/auth.mjs", import.meta.url).href;
const LOCK_URL = new URL("../../core/src/credential-lock.mjs", import.meta.url).href;
const REV_KEY = "tiktok.app_credentials_revision";

async function fakeRoute(t, name) {
  const route = { name, seen: [], before: null, after: null, reply: null };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    route.seen.push(body.toString());
    if (route.reply) return res.writeHead(route.reply[0], { "Content-Type": "application/json" }).end(JSON.stringify(route.reply[1]));
    if (await route.before?.() === false) return res.destroy(); // 丢弃：平台没收到
    const upstream = httpRequest(req.url, { method: req.method, headers: { ...req.headers, "x-fake-route": name } }, async (r) => {
      const parts = [];
      for await (const c of r) parts.push(c);
      await route.after?.();
      res.writeHead(r.statusCode, r.headers).end(Buffer.concat(parts));
    });
    upstream.end(body);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => { server.close(r); server.closeAllConnections(); }));
  route.url = `http://127.0.0.1:${server.address().port}`;
  return route;
}

/** 让线路停在某一步（"before"：还没交给平台；"after"：平台处理完、回应还没给客户端）。 */
function hold(route, step) {
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  route[step] = () => { entered.resolve(); return gate.promise; };
  const settle = (forward) => { route[step] = null; gate.resolve(forward); };
  return { entered: entered.promise, release: () => settle(true), drop: () => settle(false) };
}

const REFRESHER = `
import { DatabaseSync } from "node:sqlite";
const exec = DatabaseSync.prototype.exec;
let told = false;
DatabaseSync.prototype.exec = function (sql) {
  try { return exec.call(this, sql); } catch (err) {
    if (!told && sql === "BEGIN IMMEDIATE") { told = true; console.log(JSON.stringify({ blocked: true })); }
    throw err;
  }
};
const { ensureAccessToken } = await import(process.env.T_AUTH);
const options = JSON.parse(process.env.T_OPTIONS);
const controller = new AbortController();
process.stdin.once("data", () => { controller.abort(); process.stdin.pause(); });
process.stdin.unref();
try {
  const { token, record } = await ensureAccessToken(process.env.T_REF, { ...options, signal: controller.signal });
  console.log(JSON.stringify({ token, refresh: record.refresh_token }));
} catch (err) {
  console.log(JSON.stringify({ code: err.code, message: err.message }));
}
`;

/** 存好新凭证后不放锁、挂着不动。 */
const SAVED_NOT_RELEASED = `
import { writeFileSync } from "node:fs";
const { withCredentialLock } = await import(process.env.T_LOCK);
await withCredentialLock(process.env.T_FILE, async () => {
  writeFileSync(process.env.T_FILE, process.env.T_RECORD);
  console.log(JSON.stringify({ blocked: true }));
  await new Promise((r) => setInterval(r, 1000));
});
`;

function spawnScript(t, script, env) {
  const proc = spawn(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => proc.kill("SIGKILL"));
  const blocked = Promise.withResolvers();
  const result = Promise.withResolvers();
  createInterface({ input: proc.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    if (message.blocked) blocked.resolve();
    else result.resolve(message);
  });
  const exited = new Promise((r) => proc.once("close", r));
  exited.then((code) => result.resolve({ exited: code }));
  return { proc, blocked: blocked.promise, done: result.promise, exited };
}

const refresher = (t, ref, route, options = {}) => spawnScript(t, REFRESHER, {
  T_AUTH: AUTH_URL, T_REF: ref, T_OPTIONS: JSON.stringify(options),
  HTTP_PROXY: route.url, http_proxy: route.url, NO_PROXY: "", no_proxy: "",
});

const kill = async (p) => { p.proc.kill("SIGKILL"); await p.exited; };
const readRecord = (ref) => JSON.parse(readFileSync(credentialPath(ref), "utf8"));
const stateOf = (ref) => `${credentialPath(ref)}.refresh.json`;
const refreshCalls = () => calls("/v2/oauth/token/").map((r) => ({ ...Object.fromEntries(new URLSearchParams(r.body)), route: r.headers["x-fake-route"] }))
  .filter((r) => r.grant_type === "refresh_token");

/** 一份快过期的凭证，假平台认它的 refresh token。 */
function expiring(extra = {}) {
  reset();
  const k = ++n;
  const ref = `tiktok-api/lock${k}.json`;
  const record = { access_token: `old_at_${k}`, refresh_token: `old_rt_${k}`, expires_at: Date.now() - 1, refresh_expires_at: Date.now() + 1e9, ...extra };
  writeTokens(ref, record);
  mock.state.refreshToken = record.refresh_token;
  return { ref, record };
}
const uses = (token) => refreshCalls().filter((r) => r.refresh_token === token).length;
const routes = async (t) => [await fakeRoute(t, "a"), await fakeRoute(t, "b")];
/** 一个刚关掉的端口：连它会被立即拒绝。 */
async function deadRoute() {
  const server = createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  await new Promise((r) => server.close(r));
  return { url };
}

test("续期跨进程：两个进程走不同线路同时续期，旧令牌只用一次，等的一方用换好的新令牌", async (t) => {
  const [a, b] = await routes(t);
  const { ref, record } = expiring();
  const held = hold(a, "after");
  const first = refresher(t, ref, a);
  await held.entered;
  const second = refresher(t, ref, b);
  await second.blocked;
  store.addGroup({ name: `续期期间业务库照常可写 ${++n}` });
  held.release();
  const [x, y] = await Promise.all([first.done, second.done]);
  assert.equal(x.token, y.token);
  assert.equal(x.token, mock.state.accessToken);
  assert.notEqual(x.refresh, record.refresh_token);
  assert.equal(uses(record.refresh_token), 1);
  assert.deepEqual(refreshCalls().map((r) => r.route), ["a"]);
  assert.equal(b.seen.length, 0, "另一条线路一次请求都没发");
  assert.deepEqual(Object.keys(refreshCalls()[0]).filter((key) => key !== "route").sort(), ["client_key", "client_secret", "grant_type", "refresh_token"], "legacy 的请求参数不变");
  assert.equal(existsSync(stateOf(ref)), false, "保存成功后记录已完成");
});

test("续期跨进程：等待期间用户重新授权，不被卡住的续期挡住，迟到的响应也不覆盖新授权", async (t) => {
  const [a, b] = await routes(t);
  reset();
  const { accountId } = await connectedAccount();
  const ref = store.getAccount(accountId).credential_ref;
  const old = readRecord(ref);
  writeTokens(ref, { ...old, expires_at: Date.now() - 1 });
  mock.state.refreshToken = old.refresh_token;
  mock.state.requests.length = 0;
  const held = hold(a, "after");
  const first = refresher(t, ref, a);
  await held.entered;
  const second = refresher(t, ref, b);
  await second.blocked;
  const { connect } = await import("../src/auth.mjs");
  await connect({ accountId, onUrl: (url) => mock.approve(url, { code: `re_${++n}` }) });
  const fresh = readRecord(ref);
  held.release();
  const [x, y] = await Promise.all([first.done, second.done]);
  assert.equal(x.token, fresh.access_token);
  assert.equal(y.token, fresh.access_token);
  assert.deepEqual(readRecord(ref), fresh);
  assert.equal(uses(old.refresh_token), 1);
});

test("续期跨进程：等待期间更换应用凭证，迟到的响应不写入，等的一方不再用旧令牌", async (t) => {
  const [a, b] = await routes(t);
  const { ref, record } = expiring();
  t.after(() => db().prepare("DELETE FROM meta WHERE key = ?").run(REV_KEY));
  const held = hold(a, "after");
  const first = refresher(t, ref, a);
  await held.entered;
  const second = refresher(t, ref, b);
  await second.blocked;
  db().prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run(REV_KEY, JSON.stringify("rev_new"));
  held.release();
  for (const result of await Promise.all([first.done, second.done])) {
    assert.equal(result.code, "auth");
    assert.match(result.message, /应用凭证已更换/);
  }
  assert.deepEqual(readRecord(ref), record);
  assert.equal(uses(record.refresh_token), 1);
});

test("续期请求没发出去（连不上代理）：auto 下也可以继续续期", async (t) => {
  const [a] = await routes(t);
  const { ref, record } = expiring();
  assert.equal((await refresher(t, ref, await deadRoute(), { mode: "auto" }).done).code, "network_unreachable");
  assert.equal(existsSync(stateOf(ref)), false);
  assert.equal((await refresher(t, ref, a, { mode: "auto" }).done).token, mock.state.accessToken);
  assert.equal(uses(record.refresh_token), 1);
});

/** 持有者在指定步骤被杀掉。 */
async function interrupted(t, ref, route, step, options) {
  const held = hold(route, step);
  const holder = refresher(t, ref, route, options);
  await held.entered;
  await kill(holder);
  if (step === "before") held.drop();
  else held.release();
}

test("平台已轮换、本机没保存就中断：auto 停止自动续期；legacy 只恢复一次，被拒后要求重新授权", async (t) => {
  const [a, b] = await routes(t);
  const { ref, record } = expiring();
  await interrupted(t, ref, a, "after");
  assert.notEqual(mock.state.refreshToken, record.refresh_token, "平台那边已经换了");
  assert.deepEqual(readRecord(ref), record);
  const state = readFileSync(stateOf(ref), "utf8");
  for (const secret of [record.refresh_token, record.access_token, mock.state.clientSecret]) assert.ok(!state.includes(secret));

  const auto = await refresher(t, ref, b, { mode: "auto" }).done;
  assert.equal(auto.code, "auth");
  assert.match(auto.message, /结果不明.*重新连接/);
  assert.equal(uses(record.refresh_token), 1);

  assert.match((await refresher(t, ref, b).done).message, /续期失败/);
  assert.equal(uses(record.refresh_token), 2, "legacy 恢复尝试一次");
  assert.equal((await refresher(t, ref, b).done).code, "auth");
  assert.equal(uses(record.refresh_token), 2);
});

test("legacy 唯一一次恢复遇到 429 或应用凭证错误，换线路和进程也不再发请求", async (t) => {
  const [a, b] = await routes(t);
  for (const [status, error, code] of [[429, "rate_limit_exceeded", "quota"], [401, "invalid_client", "platform_reject"]]) {
    const { ref, record } = expiring();
    await interrupted(t, ref, a, "after");
    assert.notEqual(mock.state.refreshToken, record.refresh_token);
    assert.equal(uses(record.refresh_token), 1);

    b.reply = [status, { error }];
    b.seen.length = 0;
    const recovery = await refresher(t, ref, b).done;
    const next = await refresher(t, ref, a).done;
    assert.deepEqual({
      recoveryCode: recovery.code,
      recoveryRequests: b.seen.filter((body) => new URLSearchParams(body).get("refresh_token") === record.refresh_token).length,
      extraRequests: uses(record.refresh_token) - 1,
    }, { recoveryCode: code, recoveryRequests: 1, extraRequests: 0 }, error);
    assert.match(next.message, /结果不明.*重新连接/);
    assert.deepEqual(readRecord(ref), record);
  }
});

test("平台还没收到请求就中断：legacy 恢复一次成功并保存新令牌；auto 分不清，要求重新授权", async (t) => {
  const [a, b] = await routes(t);
  const { ref, record } = expiring();
  await interrupted(t, ref, a, "before");
  assert.equal(uses(record.refresh_token), 0);
  assert.equal((await refresher(t, ref, b, { mode: "auto" }).done).code, "auth");
  const recovered = await refresher(t, ref, b).done;
  assert.equal(recovered.token, mock.state.accessToken);
  assert.equal(readRecord(ref).refresh_token, mock.state.refreshToken);
  assert.equal(uses(record.refresh_token), 1);
  assert.equal(existsSync(stateOf(ref)), false);
});

test("恢复尝试再次中断：之后几个进程同时来也不再试", async (t) => {
  const [a, b] = await routes(t);
  const { ref } = expiring();
  await interrupted(t, ref, a, "before");
  await interrupted(t, ref, b, "before");
  const before = a.seen.length + b.seen.length;
  const results = await Promise.all([a, b, a].map((route) => refresher(t, ref, route).done));
  assert.deepEqual(results.map((r) => r.code), ["auth", "auth", "auth"]);
  assert.equal(a.seen.length + b.seen.length, before);
});

test("凭证已保存但没放锁：持有者活着时只能等，退出后读到保存的凭证，不再续期", async (t) => {
  const [a] = await routes(t);
  const { ref, record } = expiring();
  const saved = { ...record, access_token: "saved_at", refresh_token: "saved_rt", expires_at: Date.now() + 3600e3 };
  // 上一版本的「进行中」记录还在也不影响新版本。
  writeFileSync(stateOf(ref), JSON.stringify({ version: "previous", status: "pending", recoveries: 1 }));
  const holder = spawnScript(t, SAVED_NOT_RELEASED, { T_LOCK: LOCK_URL, T_FILE: credentialPath(ref), T_RECORD: JSON.stringify(saved) });
  await holder.blocked;
  // 这时直接读已经是新的；用一个按旧时间看仍要续期的等待者，逼它去拿锁。
  const waiter = refresher(t, ref, a, { now: saved.expires_at });
  await waiter.blocked;
  writeTokens(ref, { ...saved, expires_at: saved.expires_at + 3600e3 });
  await kill(holder);
  assert.equal((await waiter.done).token, "saved_at");
  assert.equal(a.seen.length, 0);
});

test("等待锁：取消、超时都不发请求，也不抢活着的持有者", async (t) => {
  const [a, b] = await routes(t);
  const { ref, record } = expiring();
  const held = hold(a, "before");
  const holder = refresher(t, ref, a);
  await held.entered;
  const slow = await refresher(t, ref, b, { lockTimeoutMs: 200 }).done;
  assert.equal(slow.code, "timeout");
  assert.match(slow.message, /超时/);
  const canceled = refresher(t, ref, b);
  await canceled.blocked;
  canceled.proc.stdin.write("abort\n");
  assert.match((await canceled.done).message, /中止/);
  assert.equal(holder.proc.exitCode, null);
  assert.equal(b.seen.length, 0);
  held.release();
  assert.equal((await holder.done).token, mock.state.accessToken);
  assert.equal(uses(record.refresh_token), 1);
});

test("限流、应用凭证错误不算掉线，也不占恢复机会", async (t) => {
  const [a, b] = await routes(t);
  for (const [status, error, code] of [[401, "invalid_client", "platform_reject"], [400, "invalid_request", "platform_reject"], [429, "rate_limit_exceeded", "quota"]]) {
    const { ref, record } = expiring();
    a.reply = [status, { error }];
    assert.equal((await refresher(t, ref, a, { mode: "auto" }).done).code, code, error);
    assert.equal(existsSync(stateOf(ref)), false, error);
    assert.equal((await refresher(t, ref, b, { mode: "auto" }).done).token, mock.state.accessToken, error);
    assert.equal(uses(record.refresh_token), 1);
  }
});

test("5xx、其他拒绝、回应丢失不直接判成掉线，但记为结果不明", async (t) => {
  const [a, b] = await routes(t);
  for (const [status, error, code] of [[503, "internal_error", "unknown"], [403, "something_else", "platform_reject"]]) {
    const { ref } = expiring();
    a.reply = [status, { error }];
    assert.equal((await refresher(t, ref, a).done).code, code);
    assert.equal(JSON.parse(readFileSync(stateOf(ref), "utf8")).status, "pending");
    assert.equal((await refresher(t, ref, b, { mode: "auto" }).done).code, "auth");
  }
  a.reply = null;
  const { ref, record } = expiring();
  const held = hold(a, "after");
  const lost = refresher(t, ref, a);
  await held.entered;
  lost.proc.stdin.write("abort\n"); // 请求已到平台，客户端放弃等回应
  assert.equal((await lost.done).code, "timeout");
  held.release();
  assert.equal(JSON.parse(readFileSync(stateOf(ref), "utf8")).status, "pending");
  assert.equal(uses(record.refresh_token), 1);
});

test("平台明确拒绝旧令牌：要求重新授权，后来者不再拿它去试", async (t) => {
  const [a, b] = await routes(t);
  const { ref, record } = expiring();
  mock.state.tokenRefreshFails = true;
  assert.equal((await refresher(t, ref, a).done).code, "auth");
  assert.equal((await refresher(t, ref, b).done).code, "auth");
  assert.equal(uses(record.refresh_token), 1);
});

test("续期成功但没给新的 refresh token：旧值不再当长期凭证", async (t) => {
  const [a] = await routes(t);
  const { ref } = expiring();
  a.reply = [200, { access_token: "only_access", expires_in: 86400 }];
  assert.equal((await refresher(t, ref, a).done).token, "only_access");
  assert.equal(readRecord(ref).refresh_token, null);
  writeTokens(ref, { ...readRecord(ref), expires_at: Date.now() - 1 });
  assert.equal((await refresher(t, ref, a).done).code, "auth");
  assert.equal(a.seen.length, 1, "只有第一次用过旧值");
});

test("连接阶段超时算没发出去；连上之后超时仍按结果不明", async (t) => {
  const { ensureAccessToken } = await import("../src/auth.mjs");
  const noProxy = process.env.NO_PROXY;
  process.env.NO_PROXY = "*";
  t.after(() => {
    if (noProxy === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = noProxy;
  });
  let syscall;
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("timed out"), { code: "ETIMEDOUT", syscall }) });
  });
  for (const [at, kept] of [["connect", false], ["read", true]]) {
    const { ref } = expiring();
    syscall = at;
    await assert.rejects(ensureAccessToken(ref), { code: "network_unreachable" });
    assert.equal(existsSync(stateOf(ref)), kept, at);
  }
});

// 续期子进程停在「已经比对过、还没写入」：写凭证临时文件时卡住，等父进程放行。
const PAUSED_BEFORE_WRITE = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const write = fs.promises.writeFile;
fs.promises.writeFile = async (path, ...rest) => {
  const p = String(path);
  if (p.startsWith(process.env.T_FILE + ".") && p.endsWith(".tmp") && !p.includes(".refresh.json")) {
    console.log(JSON.stringify({ blocked: true }));
    await new Promise((r) => process.stdin.once("data", r));
    process.stdin.pause();
  }
  return write(path, ...rest);
};
syncBuiltinESMExports();
const { ensureAccessToken } = await import(process.env.T_AUTH);
try {
  const { token } = await ensureAccessToken(process.env.T_REF);
  console.log(JSON.stringify({ token }));
} catch (err) {
  console.log(JSON.stringify({ code: err.code, message: err.message }));
}
`;

test("续期响应迟到、正卡在比对和写入之间时退出登录：等锁再删，续期方要求重新登录", async (t) => {
  const a = await fakeRoute(t, "a");
  const { ref, record } = expiring();
  const file = credentialPath(ref);
  const holder = spawnScript(t, PAUSED_BEFORE_WRITE, {
    T_AUTH: AUTH_URL, T_REF: ref, T_FILE: file, HTTP_PROXY: a.url, http_proxy: a.url, NO_PROXY: "", no_proxy: "",
  });
  await holder.blocked;
  await assert.rejects(clearTokens(ref, { timeoutMs: 150 }), { code: "timeout" });
  assert.deepEqual(readRecord(ref), record, "等不到锁就报错，不删");

  const mark = () => readFileSync(`${file}.logout`, "utf8");
  const before = mark();
  let done = false;
  const logout = adapterModule.default.logout({ credentialRef: ref }).finally(() => { done = true; });
  while (mark() === before) await new Promise((r) => setTimeout(r, 10));
  assert.equal(done, false, "续期方还拿着保存锁");
  holder.proc.stdin.write("go\n");

  const result = await holder.done;
  assert.equal(result.code, "auth");
  assert.match(result.message, /需要重新登录（已退出登录）/);
  assert.deepEqual(await logout, { removed: true });
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(stateOf(ref)), false);
});
