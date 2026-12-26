import assert from "node:assert/strict";
import { createServer } from "node:net";
import test from "node:test";
import tls from "node:tls";
import { inspect } from "node:util";
import { readMailConfig } from "../src/mail-config.mjs";
import { MailError, sendMail } from "../src/smtp.mjs";
import { decodeHeader, fakeSmtp, issueCertificate, listen, parseMessage } from "./fake-smtp.mjs";

const identity = issueCertificate("DNS:localhost,IP:127.0.0.1");
const ca = identity.cert;
const config = { host: "localhost", user: "mailer@example.com", password: "p@ss#字 word", from: "noreply@example.com" };
const mail = { to: "reader@example.com", subject: "登录 Hifabu", text: "你好，\n这是一封测试邮件。\n" };
const base64 = (value) => Buffer.from(value).toString("base64");

// 每个错误都查一遍：只有三个字段，展开后也没有服务器原文、主机名、邮箱和密码。
async function rejection(promise, code, stage, reply = null) {
  const error = await promise.then(() => assert.fail("应当失败"), (error) => error);
  assert.ok(error instanceof MailError, inspect(error));
  assert.deepEqual({ ...error }, { code, stage, reply });
  assert.equal(error.message, [code, stage, reply].filter(Boolean).join(":"));
  assert.equal(error.cause, undefined);
  const shown = inspect(error, { depth: null, showHidden: true });
  for (const secret of ["example.com", "SERVER-TEXT", config.password, base64(config.password),
    base64(`\0${config.user}\0${config.password}`)]) assert.ok(!shown.includes(secret), secret);
}

for (const auth of ["PLAIN", "LOGIN"]) {
  test(`ACC-cloud-23 正常发送，回应多行且逐字节拆包（AUTH ${auth}）`, async (t) => {
    const server = await fakeSmtp(t, identity, { auth, split: true });
    await sendMail(config, mail, { port: server.port, ca });
    const credentials = auth === "PLAIN"
      ? [`AUTH PLAIN ${base64(`\0${config.user}\0${config.password}`)}`]
      : ["AUTH LOGIN", base64(config.user), base64(config.password)];
    assert.deepEqual(server.commands.filter((line) => line !== "QUIT"), [
      "EHLO example.com", ...credentials, "MAIL FROM:<noreply@example.com>", "RCPT TO:<reader@example.com>", "DATA",
    ]);
    assert.equal(server.messages.length, 1);
    const { headers, text } = parseMessage(server.messages[0]);
    assert.equal(headers.from, "Hifabu <noreply@example.com>");
    assert.equal(headers.to, "<reader@example.com>");
    assert.equal(decodeHeader(headers.subject), mail.subject);
    assert.match(headers["message-id"], /^<[\w-]+@example\.com>$/);
    assert.ok(Math.abs(Date.parse(headers.date) - Date.now()) < 60_000);
    assert.equal(headers["content-type"], "text/plain; charset=utf-8");
    assert.equal(text, "你好，\r\n这是一封测试邮件。\r\n");
  });
}

test("ACC-cloud-23 不传端口时只连 465，校验证书，且只用系统信任的证书", async (t) => {
  const server = await fakeSmtp(t, identity);
  const connect = tls.connect;
  const mock = t.mock.method(tls, "connect", (options) => connect({ ...options, port: server.port, ca }));
  await sendMail(config, mail);
  assert.equal(mock.mock.callCount(), 1);
  const [options] = mock.mock.calls[0].arguments;
  assert.equal(options.port, 465);
  assert.equal(options.host, "localhost");
  assert.equal(options.servername, "localhost");
  assert.equal(options.rejectUnauthorized, true);
  assert.equal(options.ca, undefined);
});

test("ACC-cloud-23 证书不受信任或域名不符时拒绝，环境变量关校验也一样，凭据没有发出", async (t) => {
  const saved = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  t.after(() => {
    if (saved === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = saved;
  });
  const other = issueCertificate("DNS:smtp.example.com");
  const untrusted = await fakeSmtp(t, identity);
  const mismatched = await fakeSmtp(t, other);
  for (const value of [undefined, "0"]) {
    if (value === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = value;
    await rejection(sendMail(config, mail, { port: untrusted.port }), "mail_tls_failed", "connect");
    for (const host of ["localhost", "127.0.0.1"]) {
      await rejection(sendMail({ ...config, host }, mail, { port: mismatched.port, ca: other.cert }), "mail_tls_failed", "connect");
    }
  }
  assert.equal(untrusted.connections, 2);
  assert.equal(mismatched.connections, 4);
  assert.deepEqual([...untrusted.commands, ...mismatched.commands], []);
});

test("ACC-cloud-23 主机填 IP 时按证书里的 IP 校验", async (t) => {
  const server = await fakeSmtp(t, identity);
  await sendMail({ ...config, host: "127.0.0.1" }, mail, { port: server.port, ca });
  assert.equal(server.messages.length, 1);
});

test("ACC-cloud-23 对方是明文服务时拒绝，不降级", async (t) => {
  let received = "";
  const port = await listen(t, createServer((socket) => {
    socket.on("data", (chunk) => { received += chunk.toString("latin1"); });
    socket.write("220 SERVER-TEXT\r\n");
  }));
  await rejection(sendMail(config, mail, { port, ca }), "mail_tls_failed", "connect");
  assert.doesNotMatch(received, /EHLO|AUTH/);
});

test("ACC-cloud-23 不回应、慢慢回应都在总时限内结束", async (t) => {
  const silent = () => {};
  const drip = (socket) => {
    socket.write("250-");
    const timer = setInterval(() => socket.write("x"), 50);
    socket.on("close", () => clearInterval(timer));
  };
  const deaf = await listen(t, createServer(() => {}));
  const cases = [["connect", deaf]];
  for (const [step, stage] of [["greeting", "connect"], ["ehlo", "ehlo"], ["auth", "auth"], ["mail", "mail_from"],
    ["rcpt", "rcpt_to"], ["data", "data"], ["message", "message"]]) {
    for (const answer of [silent, drip]) {
      cases.push([stage, (await fakeSmtp(t, identity, { replies: { [step]: answer } })).port]);
    }
  }
  const timeoutMs = 1500;
  await Promise.all(cases.map(async ([stage, port]) => {
    const start = performance.now();
    await rejection(sendMail(config, mail, { port, ca, timeoutMs }), "mail_timeout", stage);
    const elapsed = performance.now() - start;
    assert.ok(elapsed >= timeoutMs - 50 && elapsed < timeoutMs + 3000, `${stage} ${elapsed}`);
  }));
});

test("ACC-cloud-23 每一步都不慢、加起来超过总时限时也结束", async (t) => {
  const late = (text) => (socket) => setTimeout(() => socket.write(text), 600);
  const server = await fakeSmtp(t, identity, { replies: {
    greeting: late("220 ok\r\n"), ehlo: late("250 AUTH PLAIN\r\n"), auth: late("235 ok\r\n"),
    mail: late("250 ok\r\n"), rcpt: late("250 ok\r\n"), data: late("354 ok\r\n"),
  } });
  const error = await sendMail(config, mail, { port: server.port, ca, timeoutMs: 1500 }).catch((error) => error);
  assert.equal(error.code, "mail_timeout");
  assert.deepEqual(server.messages, []);
});

test("ACC-cloud-23 中途断开立刻结束", async (t) => {
  const cut = (socket) => socket.destroy();
  const dropped = await listen(t, createServer((socket) => socket.destroy()));
  const cases = [["connect", dropped]];
  for (const [step, stage] of [["greeting", "connect"], ["auth", "auth"], ["data", "data"], ["message", "message"]]) {
    cases.push([stage, (await fakeSmtp(t, identity, { replies: { [step]: cut } })).port]);
  }
  for (const [stage, port] of cases) {
    const start = performance.now();
    await rejection(sendMail(config, mail, { port, ca, timeoutMs: 20_000 }), "mail_unavailable", stage);
    assert.ok(performance.now() - start < 10_000);
  }
});

test("ACC-cloud-23 各种拒绝只带错误码、阶段和回应码，不带服务器原文、邮箱和密码", async (t) => {
  const text = `SERVER-TEXT ${config.user} ${config.password}`;
  const cases = [
    [{ greeting: `554 ${text}\r\n` }, "mail_rejected", "connect", 554],
    [{ ehlo: `502 ${text}\r\n` }, "mail_rejected", "ehlo", 502],
    [{ ehlo: "250 AUTH XOAUTH2\r\n" }, "mail_auth_failed", "auth", null],
    [{ auth: `535-${text}\r\n535 ${text}\r\n` }, "mail_auth_failed", "auth", 535],
    [{ ehlo: "250 AUTH LOGIN\r\n", password: `535 ${text}\r\n` }, "mail_auth_failed", "auth", 535],
    [{ mail: `553 ${text}\r\n` }, "mail_rejected", "mail_from", 553],
    [{ rcpt: `550 ${text}\r\n` }, "mail_rejected", "rcpt_to", 550],
    [{ data: `451 ${text}\r\n` }, "mail_rejected", "data", 451],
    [{ message: `554 ${text}\r\n` }, "mail_rejected", "message", 554],
    [{ greeting: `HTTP/1.1 400 ${text}\r\n` }, "mail_protocol_error", "connect", null],
    [{ rcpt: `250-${text}\r\n550 ${text}\r\n` }, "mail_protocol_error", "rcpt_to", null],
    [{ ehlo: `250-${"x".repeat(20_000)}` }, "mail_protocol_error", "ehlo", null],
  ];
  for (const [replies, code, stage, reply] of cases) {
    const server = await fakeSmtp(t, identity, { replies });
    await rejection(sendMail(config, mail, { port: server.port, ca }), code, stage, reply);
    if (stage !== "message") assert.deepEqual(server.messages, []);
  }
});

test("ACC-cloud-23 收件人由对方转发（251）也算收下", async (t) => {
  const server = await fakeSmtp(t, identity, { replies: { rcpt: "251 forward\r\n" } });
  await sendMail(config, mail, { port: server.port, ca });
  assert.equal(server.messages.length, 1);
});

test("ACC-cloud-23 地址、主题、发件人名字里有换行或控制字符时，连接之前就拒绝", async (t) => {
  const connect = t.mock.method(tls, "connect", () => assert.fail("不该连接"));
  for (const bad of ["\r\nBcc: other@example.com", "\n", "\r", "\0", "\t", "\x1b", "\x7f", "\x85", "\u2028"]) {
    for (const value of [`a${bad}b`, `ab${bad}`, `${bad}ab`]) {
      await rejection(sendMail(config, { ...mail, subject: value }), "mail_message_invalid", "header");
      await rejection(sendMail(config, { ...mail, fromName: value }), "mail_message_invalid", "header");
      await rejection(sendMail(config, { ...mail, to: `${value}@example.com` }), "mail_message_invalid", "address");
      await rejection(sendMail({ ...config, from: `noreply@example.com${value}` }, mail), "mail_message_invalid", "address");
    }
    await rejection(sendMail(config, { ...mail, to: `reader@example.com${bad}` }), "mail_message_invalid", "address");
  }
  for (const to of [undefined, "", "reader", "a@example.com,b@example.com", "<a@example.com>"]) {
    await rejection(sendMail(config, { ...mail, to }), "mail_message_invalid", "address");
  }
  await rejection(sendMail(config, { ...mail, subject: undefined }), "mail_message_invalid", "header");
  await rejection(sendMail(config, { ...mail, text: undefined }), "mail_message_invalid", "text");
  for (const key of ["host", "user", "password"]) {
    await rejection(sendMail({ ...config, [key]: "" }, mail), "mail_config_invalid", "config");
  }
  assert.equal(connect.mock.callCount(), 0);
});

test("ACC-cloud-23 正文行首的点原样送达，不会让邮件提前结束", async (t) => {
  const server = await fakeSmtp(t, identity);
  const text = ".\r\n.开头\r\n..两个点\r\n中间\r\n.\r\nRCPT TO:<other@example.com>\r\n.\r\n" + "长行。".repeat(500) + "\r\n.";
  await sendMail(config, { ...mail, text }, { port: server.port, ca });
  assert.equal(server.messages.length, 1);
  assert.equal(parseMessage(server.messages[0]).text, text);
  assert.equal(server.commands.filter((line) => line.startsWith("RCPT TO:")).length, 1);
  assert.ok(server.messages[0].split("\r\n").every((line) => line.length <= 78));
});

test("ACC-cloud-23 长中文主题和发件人名字编码正确，不拆开汉字，行长合规", async (t) => {
  const server = await fakeSmtp(t, identity);
  const subjects = ["验证你的邮箱地址，".repeat(20), "🎬𠮷".repeat(20), "a".repeat(300), "=?UTF-8?B?eA==?=", "Plain subject", ""];
  for (const subject of subjects) {
    await sendMail(config, { ...mail, subject, fromName: "嗨发布团队".repeat(8) }, { port: server.port, ca });
    const { head, headers } = parseMessage(server.messages.at(-1));
    assert.equal(decodeHeader(headers.subject), subject);
    assert.equal(decodeHeader(headers.from), `${"嗨发布团队".repeat(8)} <noreply@example.com>`);
    assert.match(head, /^[\x20-\x7e\r\n]*$/);
    for (const line of head.split("\r\n")) assert.ok(line.length <= 76, line);
  }
  // 名字里的地址语法不能变成第二个发件人。
  await sendMail(config, { ...mail, fromName: "A <a@example.com>, B" }, { port: server.port, ca });
  const { headers } = parseMessage(server.messages.at(-1));
  assert.equal(headers.from.match(/[<,@]/g).join(""), "<@");
  assert.equal(decodeHeader(headers.from), "A <a@example.com>, B <noreply@example.com>");
});

test("ACC-cloud-23 模块不会把正文里的验证码带进主题或其他邮件头", async (t) => {
  const server = await fakeSmtp(t, identity);
  await sendMail(config, { ...mail, text: "验证码 739154" }, { port: server.port, ca });
  const { headers, text } = parseMessage(server.messages[0]);
  assert.equal(text, "验证码 739154");
  assert.equal(decodeHeader(headers.subject), mail.subject);
  for (const [name, value] of Object.entries(headers)) {
    if (name !== "message-id") assert.ok(!decodeHeader(value).includes("739154"), name);
  }
});

test("ACC-cloud-23 发信配置只有关闭、可用、缺哪几项三种结果，缺项时不输出值", () => {
  const env = {
    HIFABU_SMTP_HOST: "smtp.example.com",
    HIFABU_SMTP_USER: "mailer@example.com",
    HIFABU_SMTP_PASSWORD: " ab#cd ",
    HIFABU_MAIL_FROM: "noreply@example.com",
  };
  const names = Object.keys(env);
  for (let mask = 0; mask < 16; mask++) {
    const missing = names.filter((_, index) => !(mask & (1 << index)));
    for (const blank of [undefined, "", "  "]) {
      const result = readMailConfig({ ...env, ...Object.fromEntries(missing.map((name) => [name, blank])), OTHER: "x" });
      if (missing.length === 4) assert.deepEqual(result, { status: "off" });
      else if (missing.length) assert.deepEqual(result, { status: "invalid", missing });
      else assert.deepEqual(result, { status: "ready", config: {
        host: "smtp.example.com", user: "mailer@example.com", password: " ab#cd ", from: "noreply@example.com",
      } });
    }
  }
});
