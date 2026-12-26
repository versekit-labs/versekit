import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import tls from "node:tls";

const maxReplyBytes = 16 * 1024;
const addressPattern = /^(?=.{3,254}$)[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

// 只有固定错误码、阶段和三位回应码。服务器原文可能带邮箱或凭据，底层错误可能带主机名，都不往外传。
// 阶段是 message 的超时和断线表示正文已经发出，对方可能收下了，也可能没有。
export class MailError extends Error {
  constructor(code, stage, reply = null) {
    super(`${code}:${stage}${reply ? `:${reply}` : ""}`);
    this.code = code;
    this.stage = stage;
    this.reply = reply;
  }
}

function checkAddress(value) {
  if (typeof value !== "string" || !addressPattern.test(value)) throw new MailError("mail_message_invalid", "address");
  return value;
}

function checkHeader(value) {
  if (typeof value !== "string" || /[\p{Cc}\u2028\u2029]/u.test(value)) {
    throw new MailError("mail_message_invalid", "header");
  }
  return value;
}

// RFC 2047：一段里只放完整的字，含编码段的每一行不超过 76 字符。每段 39 字节，给「Subject: 」留出位置。
function encodeWords(value) {
  const words = [""];
  for (const character of value) {
    if (Buffer.byteLength(words.at(-1) + character) > 39) words.push("");
    words[words.length - 1] += character;
  }
  return words.map((word) => `=?UTF-8?B?${Buffer.from(word).toString("base64")}?=`).join("\r\n ");
}

function subjectHeader(subject) {
  checkHeader(subject);
  return /^[\x20-\x7e]{0,60}$/.test(subject) && !subject.includes("=?") ? subject : encodeWords(subject);
}

// 名字里的逗号、尖括号会被当成地址语法，所以只有字母、数字、空格和连字符原样写。
function senderHeader(name, from) {
  checkHeader(name);
  if (/^[A-Za-z0-9 -]{0,60}$/.test(name)) return `${name} <${from}>`;
  return `${encodeWords(name)}\r\n <${from}>`;
}

function buildMessage({ from, fromName = "Hifabu", to, subject, text }) {
  if (typeof text !== "string") throw new MailError("mail_message_invalid", "text");
  // 正文整个用 base64，线上不会出现行首的点，不需要再按 RFC 5321 §4.5.2 给点加倍。
  const body = Buffer.from(text.replace(/\r\n|\r|\n/g, "\r\n")).toString("base64").replace(/.{76}(?=.)/g, "$&\r\n");
  return [
    `From: ${senderHeader(fromName, checkAddress(from))}`,
    `To: <${checkAddress(to)}>`,
    `Subject: ${subjectHeader(subject)}`,
    `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${randomUUID()}@${from.split("@")[1]}>`,
    "Auto-Submitted: auto-generated",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    body,
  ].join("\r\n");
}

function replyReader(socket) {
  let buffer = "";
  let lines = [];
  let waiting = null;
  let failure = null;
  const replies = [];
  const settle = () => {
    if (!waiting || (!replies.length && !failure)) return;
    const { resolve, reject } = waiting;
    waiting = null;
    if (replies.length) resolve(replies.shift());
    else reject(failure);
  };
  const fail = (code, stage) => {
    failure ??= new MailError(code, stage);
    settle();
  };
  const read = (chunk, stage) => {
    if (failure) return;
    buffer += chunk;
    if (buffer.length + lines.reduce((sum, line) => sum + line.length, 0) > maxReplyBytes) {
      return fail("mail_protocol_error", stage);
    }
    for (let end; (end = buffer.indexOf("\n")) >= 0;) {
      const line = buffer.slice(0, end).replace(/\r$/, "");
      buffer = buffer.slice(end + 1);
      const match = /^([2-5]\d\d)(?:([ -])(.*))?$/.exec(line);
      if (!match || (lines.length && !lines[0].startsWith(match[1]))) return fail("mail_protocol_error", stage);
      lines.push(line);
      if (match[2] === "-") continue;
      replies.push({ code: Number(match[1]), lines: lines.map((value) => value.slice(4)) });
      lines = [];
    }
    settle();
  };
  socket.setEncoding("latin1");
  return {
    read,
    fail,
    next: () => new Promise((resolve, reject) => {
      waiting = { resolve, reject };
      settle();
    }),
  };
}

// 只有 465 隐式 TLS，没有明文和 STARTTLS。config 来自 readMailConfig()；port 和 ca 单独放在第三个参数里，
// 只供测试连本机假服务，部署配置改不到它们。
export async function sendMail(config, mail, { port = 465, ca, timeoutMs = 15_000 } = {}) {
  const { host, user, password, from } = config;
  if (![host, user, password].every((value) => typeof value === "string" && value)) {
    throw new MailError("mail_config_invalid", "config");
  }
  const message = buildMessage({ ...mail, from });
  let stage = "connect";
  let socket;
  try {
    // 显式写 rejectUnauthorized，否则 NODE_TLS_REJECT_UNAUTHORIZED=0 会关掉校验。
    socket = tls.connect({
      host, port, ca, servername: isIP(host) ? "" : host, minVersion: "TLSv1.2", rejectUnauthorized: true,
    });
  } catch {
    throw new MailError("mail_unavailable", stage);
  }
  const reader = replyReader(socket);
  // 整个会话共用一个截止时间。socket.setTimeout 挡不住每隔几秒吐一个字节的服务器。
  const timer = setTimeout(() => reader.fail("mail_timeout", stage), timeoutMs);
  socket.on("data", (chunk) => reader.read(chunk, stage));
  socket.on("error", (error) => {
    const untrusted = stage === "connect" && (socket.authorizationError ||
      /^(?:ERR_TLS_|ERR_SSL_|CERT_|DEPTH_|SELF_SIGNED|UNABLE_TO_)/.test(error.code ?? ""));
    reader.fail(untrusted ? "mail_tls_failed" : "mail_unavailable", stage);
  });
  socket.on("close", () => reader.fail("mail_unavailable", stage));

  async function exchange(name, expected, line) {
    stage = name;
    if (line !== undefined) socket.write(`${line}\r\n`);
    const reply = await reader.next();
    if (!expected.includes(reply.code)) {
      throw new MailError(name === "auth" ? "mail_auth_failed" : "mail_rejected", name, reply.code);
    }
    return reply;
  }

  const base64 = (value) => Buffer.from(value).toString("base64");
  try {
    await exchange("connect", [220]);
    const { lines } = await exchange("ehlo", [250], `EHLO ${from.split("@")[1]}`);
    const mechanisms = lines.find((line) => /^AUTH[ =]/i.test(line))?.toUpperCase().split(/[ =]+/) ?? [];
    if (mechanisms.includes("PLAIN")) {
      await exchange("auth", [235], `AUTH PLAIN ${base64(`\0${user}\0${password}`)}`);
    } else if (mechanisms.includes("LOGIN")) {
      await exchange("auth", [334], "AUTH LOGIN");
      await exchange("auth", [334], base64(user));
      await exchange("auth", [235], base64(password));
    } else {
      throw new MailError("mail_auth_failed", "auth");
    }
    await exchange("mail_from", [250], `MAIL FROM:<${from}>`);
    await exchange("rcpt_to", [250, 251], `RCPT TO:<${mail.to}>`); // 251 是对方代为转发，也算收下
    await exchange("data", [354], "DATA");
    await exchange("message", [250], `${message}\r\n.`);
    socket.end("QUIT\r\n"); // 250 之后邮件已被接收，QUIT 的结果不影响成败
    setTimeout(() => socket.destroy(), 1000).unref();
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
