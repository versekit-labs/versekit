// ACC-v3-feishu-10：接飞书只扫一次码。本地假的注册接口 + 假的 lark-cli，不访问真实飞书。
// 覆盖：成功（三样都拿到、secret 只走 stdin、open_id 交给配对）、用户拒绝/取消、二维码过期、品牌矛盾；
// 并盯住 secret 不出现在日志与子进程参数里。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

const posixOnly = process.platform === "win32" && "requires a POSIX shebang lark-cli fixture";

const SECRET = "s3cr3t-registration-value-XYZ";
const NEW_SECRET = "rotated-registration-secret";
const REJECTED_SECRET = "rejected-reg-secret";
const DIR = mkdtempSync(join(tmpdir(), "vk-feishu-reg-"));
const AUDIT = join(DIR, "audit.log");
const VK = fileURLToPath(new URL("../../cli/src/vk.mjs", import.meta.url));
const FAKE_LARK = fileURLToPath(new URL("../../cli/test/fixtures/fake-lark.mjs", import.meta.url));
const FIXTURE_NETWORK = new URL("../../cli/test/fixtures/feishu-test-network.mjs", import.meta.url).href;

// ── 假的注册接口：按场景回答 poll ──
let script = []; // poll 依次的响应（用完后重复最后一条）
let hits = [];
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const form = Object.fromEntries(new URLSearchParams(body));
    hits.push({ url: req.url, ...form });
    res.setHeader("content-type", "application/json");
    if (form.action === "begin") return res.end(JSON.stringify({ device_code: "dev_1", user_code: "ABCD-EFGH", expire_in: 600, interval: 5 }));
    const r = script.length > 1 ? script.shift() : script[0];
    res.statusCode = r.error && r.error !== "authorization_pending" ? 400 : 200;
    res.end(JSON.stringify(r));
  });
});

const BIN = join(DIR, "lark-cli");
before(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  process.env.HIFABU_FEISHU_ACCOUNTS_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.HIFABU_FEISHU_POLL_SCALE = "0.01"; // 5 秒的轮询间隔压成 50ms
  writeFileSync(
    BIN,
    `#!/usr/bin/env node
const fs = require("node:fs");
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(AUDIT)}, "argv " + JSON.stringify(a) + "\\n");
if (a[0] === "auth" && a[1] === "qrcode") { fs.writeFileSync(a[a.indexOf("-o") + 1], Buffer.from([137, 80, 78, 71])); process.exit(0); }
const P = ${JSON.stringify(join(DIR, "profiles.json"))};
const load = () => (fs.existsSync(P) ? JSON.parse(fs.readFileSync(P, "utf8")) : {});
const fail = (m) => { console.log(JSON.stringify({ ok: false, error: { type: "validation", message: m } }, null, 2)); process.exit(2); };
const adding = a[0] === "profile" && a[1] === "add";
const updating = a[0] === "config" && a[1] === "init";
if (adding || updating) {
  let d = "";
  process.stdin.on("data", (c) => (d += c));
  process.stdin.on("end", () => {
    const p = load(); const name = a[a.indexOf("--name") + 1];
    const appId = a[a.indexOf("--app-id") + 1];
    if (!a.includes("--app-secret-stdin")) fail("expected app secret on stdin");
    if (adding) {
      if (p[name]) fail('profile "' + name + '" already exists');
      const owner = Object.keys(p).find((n) => p[n] === appId);
      if (owner) fail('app-id "' + appId + '" is already used by profile "' + owner + '"; each profile must have a unique app-id');
    } else if (p[name] !== appId) {
      fail("expected an existing profile with the same app-id");
    }
    p[name] = appId;
    fs.writeFileSync(${JSON.stringify(join(DIR, "stdin.txt"))}, d); fs.writeFileSync(P, JSON.stringify(p));
    fs.writeFileSync(${JSON.stringify(join(DIR, "profile"))}, p.versekit ?? "");
    console.log(JSON.stringify({ ok: true }));
  });
  return;
}
if (a[0] === "profile" && a[1] === "remove") {
  const p = load(); const n = a[2];
  if (!p[n]) fail('profile "' + n + '" not found');
  if (Object.keys(p).length === 1) fail("cannot remove the only profile");
  delete p[n]; fs.writeFileSync(P, JSON.stringify(p)); process.exit(0);
}
if (a[0] === "profile" && a[1] === "rename") {
  const p = load(); const [from, to] = [a[2], a[3]];
  if (!p[from]) fail('profile "' + from + '" not found');
  if (p[to]) fail('profile "' + to + '" already exists');
  p[to] = p[from]; delete p[from]; fs.writeFileSync(P, JSON.stringify(p));
  fs.writeFileSync(${JSON.stringify(join(DIR, "profile"))}, p.versekit ?? ""); process.exit(0);
}
if (a[0] === "profile") { const p = load(); console.log(JSON.stringify(Object.entries(p).map(([name, appId]) => ({ name, appId })))); process.exit(0); }
process.exit(0);
`,
  );
  chmodSync(BIN, 0o755);
  process.env.HIFABU_LARK_BIN = BIN;
});
after(() => {
  server.close();
  rmSync(DIR, { recursive: true, force: true });
});

const { beginRegistration, pollRegistration } = await import("../src/registration.mjs");
const channel = (await import("../src/index.mjs")).default;

const pending = { error: "authorization_pending" };
const done = (extra = {}) => ({ client_id: "cli_reg1", client_secret: SECRET, user_info: { open_id: "ou_owner", tenant_brand: "feishu" }, ...extra });
const waitDone = async () => {
  for (let i = 0; i < 200 && channel.createAppStatus().running; i++) await delay(25);
  return channel.createAppStatus();
};
/** 收集 console.error：日志里不能有 secret。 */
function captureLog() {
  const saved = console.error;
  const lines = [];
  console.error = (...a) => lines.push(a.join(" "));
  return { lines, restore: () => (console.error = saved) };
}

test("begin：照 lark-cli 的参数请求（PersonalAgent + request_user_info），验证页带 user_code", { skip: posixOnly }, async () => {
  hits = [];
  const b = await beginRegistration();
  assert.deepEqual(hits[0], { url: "/oauth/v1/app/registration", action: "begin", archetype: "PersonalAgent", auth_method: "client_secret", request_user_info: "open_id tenant_brand" });
  assert.equal(b.deviceCode, "dev_1");
  assert.match(b.verificationUrl, /^https?:\/\/.+\/page\/cli\?user_code=ABCD-EFGH&from=cli$/);
});

test("成功：一次扫码拿到 client_id / client_secret / open_id；secret 只走 stdin，open_id 交给配对（ACC-v3-feishu-10）", { skip: posixOnly }, async () => {
  script = [pending, { error: "slow_down" }, pending, done()];
  const log = captureLog();
  let paired = null;
  try {
    const started = await channel.createAppStart({ onDone: (r) => (paired = r) });
    assert.equal(started.running, true);
    assert.match(started.qr, /^data:image\/png;base64,/);
    assert.match(started.url, /\/page\/cli\?user_code=/);
    const st = await waitDone();
    assert.equal(st.error, null);
    assert.equal(st.configured, true);
    assert.equal(st.appId, "cli_reg1");
    assert.deepEqual(paired, { appId: "cli_reg1", openId: "ou_owner", brand: "feishu" });
    assert.equal(st.qr, null, "接好后二维码收起");
  } finally {
    log.restore();
  }
  assert.equal(readFileSync(join(DIR, "stdin.txt"), "utf8").trim(), SECRET, "secret 经 stdin 交给 lark-cli profile add");
  const audit = readFileSync(AUDIT, "utf8");
  assert.ok(!audit.includes(SECRET), "secret 不能出现在任何子进程参数里");
  assert.ok(!log.lines.join("\n").includes(SECRET), "secret 不能出现在日志里");
  assert.ok(!JSON.stringify(channel.createAppStatus()).includes(SECRET), "也不能出现在状态里");
  assert.ok(!audit.includes("auth login"), "全程不调用 lark-cli auth login");
});

test("用户在飞书里点了拒绝：写人话、二维码收起、不配对、不存应用", { skip: posixOnly }, async () => {
  rmSync(join(DIR, "profile"), { force: true }); rmSync(join(DIR, "profiles.json"), { force: true });
  script = [pending, { error: "access_denied" }];
  const log = captureLog();
  let paired = false;
  try {
    await channel.createAppStart({ onDone: () => (paired = true) });
    const st = await waitDone();
    assert.match(st.error, /点了拒绝/);
    assert.equal(st.qr, null);
    assert.equal(st.url, null);
    assert.equal(st.configured, false);
    assert.equal(paired, false);
  } finally {
    log.restore();
  }
});

test("二维码过期：写「二维码过期了」，二维码收起", { skip: posixOnly }, async () => {
  script = [{ error: "expired_token" }];
  const log = captureLog();
  try {
    await channel.createAppStart();
    const st = await waitDone();
    assert.match(st.error, /二维码过期了/);
    assert.equal(st.qr, null);
  } finally {
    log.restore();
  }
});

test("品牌矛盾：飞书报告 lark 租户、却在 lark 域名上又说 feishu → 报错，不保存任何凭证", { skip: posixOnly }, async () => {
  rmSync(join(DIR, "profile"), { force: true }); rmSync(join(DIR, "profiles.json"), { force: true });
  // 第一次 poll 报 lark → 立即切到 lark 域名；最终凭证上的品牌却是 feishu：矛盾
  script = [{ error: "authorization_pending", user_info: { tenant_brand: "lark" } }, done({ user_info: { open_id: "ou_x", tenant_brand: "feishu" } })];
  const log = captureLog();
  let paired = false;
  try {
    await channel.createAppStart({ onDone: () => (paired = true) });
    const st = await waitDone();
    assert.match(st.error, /品牌.*对不上/);
    assert.equal(st.configured, false, "矛盾时不保存应用");
    assert.equal(paired, false);
    assert.ok(!log.lines.join("\n").includes(SECRET));
  } finally {
    log.restore();
  }
});

test("注册结果没有 open_id：报错，不静默地接一个发不出去的机器人", { skip: posixOnly }, async () => {
  rmSync(join(DIR, "profile"), { force: true }); rmSync(join(DIR, "profiles.json"), { force: true });
  script = [done({ user_info: { tenant_brand: "feishu" } })];
  const log = captureLog();
  try {
    await channel.createAppStart();
    const st = await waitDone();
    assert.match(st.error, /open_id/);
    assert.equal(st.configured, false);
  } finally {
    log.restore();
  }
});

test("用户在页面上取消：停掉轮询，不留错误、不保存", { skip: posixOnly }, async () => {
  rmSync(join(DIR, "profile"), { force: true }); rmSync(join(DIR, "profiles.json"), { force: true });
  script = [pending];
  await channel.createAppStart();
  assert.equal(channel.createAppStatus().running, true);
  channel.createAppCancel();
  const st = channel.createAppStatus();
  assert.equal(st.running, false);
  assert.equal(st.error, null);
  assert.equal(st.qr, null);
  await delay(200);
  assert.equal(channel.createAppStatus().configured, false);
});

test("扫回不同的应用：沿用临时 profile 替换流程（ACC-v3-feishu-12）", { skip: posixOnly }, async () => {
  writeFileSync(join(DIR, "profiles.json"), JSON.stringify({ versekit: "cli_old" }));
  const before = readFileSync(AUDIT, "utf8").length;
  script = [done({ client_id: "cli_new" })];
  const log = captureLog();
  let paired = null;
  try {
    await channel.createAppStart({ onDone: (r) => (paired = r) });
    const st = await waitDone();
    assert.equal(st.appId, "cli_new");
    assert.equal(paired.openId, "ou_owner");
    assert.deepEqual(JSON.parse(readFileSync(join(DIR, "profiles.json"), "utf8")), { versekit: "cli_new" });
    const verbs = [...readFileSync(AUDIT, "utf8").slice(before).matchAll(/"profile","(add|rename|remove)"/g)].map(([, verb]) => verb);
    assert.deepEqual(verbs, ["add", "rename", "rename", "remove"]);
  } finally {
    log.restore();
  }
});

test("扫回同一应用：原地更新密钥，不新增 profile（ACC-v3-feishu-12）", { skip: posixOnly }, async () => {
  writeFileSync(join(DIR, "profiles.json"), JSON.stringify({ versekit: "cli_reg1" }));
  writeFileSync(join(DIR, "stdin.txt"), SECRET);
  const before = readFileSync(AUDIT, "utf8").length;
  script = [done({ client_secret: NEW_SECRET })];
  await channel.createAppStart();
  const st = await waitDone();
  assert.equal(st.error, null);
  assert.equal(st.appId, "cli_reg1");
  assert.deepEqual(JSON.parse(readFileSync(join(DIR, "profiles.json"), "utf8")), { versekit: "cli_reg1" });
  assert.equal(readFileSync(join(DIR, "stdin.txt"), "utf8").trim(), NEW_SECRET);
  const args = readFileSync(AUDIT, "utf8").slice(before);
  assert.match(args, /"config","init","--name","versekit","--app-id","cli_reg1","--app-secret-stdin"/);
  assert.doesNotMatch(args, /"profile","(?:add|rename|remove)"/);
  assert.ok(!args.includes(NEW_SECRET));
  assert.ok(!JSON.stringify(st).includes(NEW_SECRET));
});

test("扫回同一应用：校验失败时页面显示原因，重试后重新配对并发测试卡片（ACC-v3-feishu-12）", { skip: posixOnly }, async (t) => {
  // 独占 HOME、仅监听环回地址，注册和 lark-cli 都是替身。
  const home = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "vk-fr-"));
  const env = { ...process.env, VK_HOME: home, HIFABU_HOME: home, HIFABU_LARK_BIN: FAKE_LARK, FAKE_LARK_DIR: home, HIFABU_NO_BROWSER: "1" };
  let daemon;
  let closed;
  t.after(async () => {
    daemon?.kill("SIGTERM");
    await closed;
    rmSync(home, { recursive: true, force: true });
  });
  execFileSync(process.execPath, [VK, "init"], { env });
  let log = "";
  daemon = spawn(process.execPath, ["--import", FIXTURE_NETWORK, VK, "serve", "--port", "0"], { env, stdio: ["ignore", "ignore", "pipe"] });
  closed = once(daemon, "close");
  daemon.stderr.on("data", (chunk) => (log += chunk));
  await waitFor(() => log.includes("守护进程已启动"), "守护进程启动");
  const base = log.match(/守护进程已启动：(http:\/\/127\.0\.0\.1:\d+)/)[1];
  const page = await (await fetch(`${base}/system`)).text();
  const renderNotify = page.match(/function tabNotify\(\) \{[\s\S]*?\n  \}/)[0];
  const request = async (path, method = "GET") => {
    const res = await fetch(`${base}/api/channels/feishu/${path}`, { method });
    assert.ok(res.ok, `${path} 返回 ${res.status}`);
    const json = await res.json();
    return json.data ?? json;
  };
  const connect = async (secret, openId) => {
    script = [pending];
    await request("app/create", "POST");
    const waiting = await request("status");
    assert.equal(waiting.state, "qr");
    assert.match(waiting.create.qr, /^data:image\/png;base64,/);
    script = [done({ client_secret: secret, user_info: { open_id: openId, tenant_brand: "feishu" } })];
  };
  const connected = async () => waitFor(async () => {
    const st = await request("status");
    assert.equal(st.create.error, null);
    return st.state === "ok" && !st.create.running && st.testSentAt && st;
  }, "配对并发送测试卡片");
  writeFileSync(join(home, "subscribed"), "1");
  await connect(SECRET, "ou_old");
  assert.equal((await connected()).externalUserId, "ou_old");
  const oldCards = readFileSync(join(home, "sent.log"), "utf8").trim().split("\n");

  const failure = "tenant access token denied: invalid client secret";
  const failFlag = join(home, "failinit");
  writeFileSync(failFlag, `${failure} (${REJECTED_SECRET})`);
  const reattachWithRejectedSecret = async (state, pairedUser) => {
    await connect(REJECTED_SECRET, "ou_owner");
    const failed = await waitFor(async () => {
      const st = await request("status");
      return !st.create.running && st;
    }, "校验失败后结束扫码");
    assert.equal(failed.state, state);
    assert.equal(failed.create.error, `${failure} ([redacted])。应用密钥可能已更新，请再扫一次。`);
    assert.equal(failed.create.qr, null);
    assert.equal(failed.create.url, null);
    assert.equal(failed.externalUserId, pairedUser);
    assert.equal(failed.appId, "cli_reg1");
    assert.equal(readFileSync(join(home, "profiles"), "utf8"), "versekit");
    assert.equal(readFileSync(join(home, "sent.log"), "utf8").trim().split("\n").length, oldCards.length);
    // 执行真实页面的通知渲染函数，使用同一次 HTTP 请求得到的状态。
    const html = runInNewContext(`${renderNotify}; tabNotify();`, {
      ui: { fs: failed }, esc: String, whenText: String, fsWhen: String, B: () => "",
    });
    assert.ok(html.includes(`没接成：${failed.create.error}`));
    assert.doesNotMatch(html, /正在取二维码|用飞书 App 扫这个码/);
    assert.ok(!html.includes(REJECTED_SECRET));
  };
  const sendFail = join(home, "sendfail");
  writeFileSync(sendFail, "bot has been disabled by the admin");
  assert.equal((await fetch(`${base}/api/channels/feishu/test`, { method: "POST" })).ok, false);
  await reattachWithRejectedSecret("bad", "ou_old");
  rmSync(sendFail);

  await request("unbind", "POST");
  assert.equal((await request("status")).bound, false);
  await request("unskip", "POST");
  await reattachWithRejectedSecret("none", null);
  rmSync(failFlag);

  await connect(NEW_SECRET, "ou_owner");
  const st = await connected();
  assert.equal(st.appId, "cli_reg1");
  assert.equal(st.externalUserId, "ou_owner");
  assert.equal(st.create.qr, null);
  assert.equal(readFileSync(join(home, "profiles"), "utf8"), "versekit");
  assert.equal(readFileSync(join(home, "secret.len"), "utf8"), String(NEW_SECRET.length));
  assert.equal(readFileSync(join(home, "sent.log"), "utf8").trim().split("\n").length, oldCards.length + 1);
  const calls = readFileSync(join(home, "calls.log"), "utf8");
  assert.ok(!calls.includes(NEW_SECRET) && !calls.includes(REJECTED_SECRET));
  assert.match(calls, /"im","\+messages-send","--user-id","ou_owner","--msg-type","interactive"/);
  assert.ok(!log.includes(NEW_SECRET));
  assert.ok(!log.includes(REJECTED_SECRET));
  assert.ok(log.includes(failure));
  assert.ok(!JSON.stringify(st).includes(NEW_SECRET));
});

async function waitFor(read, what) {
  for (let i = 0; i < 150; i++) {
    const value = await read();
    if (value) return value;
    await delay(50);
  }
  assert.fail(`等不到「${what}」`);
}

test("轮询超过 expire_in：报过期，不无限等", { skip: posixOnly }, async () => {
  script = [pending];
  await assert.rejects(pollRegistration({ deviceCode: "d", expiresIn: 1, interval: 1 }, { intervalScale: 0.02 }), (e) => e.code === "timeout");
});

test("vk 守护进程没有第二次授权入口：channel 不再导出 authStart/authFinish", { skip: posixOnly }, () => {
  assert.equal(channel.authStart, undefined);
  assert.equal(channel.authFinish, undefined);
  assert.equal(existsSync(join(DIR, "audit.log")), true);
});
