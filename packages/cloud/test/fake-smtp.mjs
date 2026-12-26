import { execFileSync } from "node:child_process";
import { once } from "node:events";
import tls from "node:tls";

// 证书和私钥从 openssl 的标准输出直接读进内存，不落盘。
// 和仓库里现有的 TLS 测试一样直接调用 PATH 里的 openssl，GitHub 的 Windows runner 自带。
export function issueCertificate(altName) {
  const pem = execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "-", "-out", "-",
    "-days", "1", "-subj", "/CN=fake-smtp", "-addext", `subjectAltName=${altName}`],
  { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const block = (label) => new RegExp(`-----BEGIN ${label}-----[^-]+-----END ${label}-----`).exec(pem)[0];
  return { key: block("PRIVATE KEY"), cert: block("CERTIFICATE") };
}

export async function listen(t, server) {
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return server.address().port;
}

// replies 按阶段改写回应：字符串照原样发出，函数直接拿到连接（不回应、慢回应、断线）。
// 阶段：greeting ehlo auth user password mail rcpt data message。
export async function fakeSmtp(t, identity, { auth = "PLAIN LOGIN", replies = {}, split = false } = {}) {
  const fixture = { connections: 0, commands: [], messages: [], quit: false };
  const server = tls.createServer(identity, (socket) => {
    socket.on("error", () => {});
    socket.setNoDelay(true);
    let buffer = "";
    let mode = "command";
    const reply = async (stage, text) => {
      const answer = replies[stage] ?? text;
      if (typeof answer === "function") return answer(socket);
      if (!split) return socket.write(answer);
      for (const character of answer) {
        socket.write(character);
        await new Promise(setImmediate);
      }
    };
    const command = (line) => {
      fixture.commands.push(line);
      if (mode === "user") {
        mode = "password";
        return reply("user", "334 UGFzc3dvcmQ6\r\n");
      }
      if (mode === "password") {
        mode = "command";
        return reply("password", "235 ok\r\n");
      }
      if (line.startsWith("EHLO ")) return reply("ehlo", `250-smtp.example.com\r\n250-SIZE 1000000\r\n250 AUTH ${auth}\r\n`);
      if (line.startsWith("AUTH PLAIN ")) return reply("auth", "235 ok\r\n");
      if (line === "AUTH LOGIN") {
        mode = "user";
        return reply("auth", "334 VXNlcm5hbWU6\r\n");
      }
      if (line.startsWith("MAIL FROM:")) return reply("mail", "250 ok\r\n");
      if (line.startsWith("RCPT TO:")) return reply("rcpt", "250 ok\r\n");
      if (line === "DATA") {
        mode = "data";
        return reply("data", "354 go\r\n");
      }
      if (line === "QUIT") {
        fixture.quit = true;
        return socket.end("221 bye\r\n");
      }
      return socket.write("500 unknown\r\n");
    };
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (;;) {
        // 按 RFC 5321 收正文：单独一行的点结束，行首加倍的点还原。
        const mark = mode === "data" ? "\r\n.\r\n" : "\r\n";
        const end = buffer.indexOf(mark);
        if (end < 0) return;
        const part = buffer.slice(0, end);
        buffer = buffer.slice(end + mark.length);
        if (mode === "data") {
          mode = "command";
          fixture.messages.push(part.replace(/(^|\r\n)\./g, "$1"));
          reply("message", "250 queued\r\n");
        } else {
          command(part);
        }
      }
    });
    reply("greeting", "220 smtp.example.com ready\r\n");
  });
  server.on("connection", () => fixture.connections++);
  fixture.port = await listen(t, server);
  return fixture;
}

export function parseMessage(raw) {
  const split = raw.indexOf("\r\n\r\n");
  const head = raw.slice(0, split);
  const headers = Object.fromEntries(head.replace(/\r\n[ \t]+/g, " ").split("\r\n").map((line) => {
    const colon = line.indexOf(": ");
    return [line.slice(0, colon).toLowerCase(), line.slice(colon + 2)];
  }));
  return { head, headers, text: Buffer.from(raw.slice(split + 4), "base64").toString() };
}

// 逐段解码，每段单独按严格 UTF-8 解，汉字被拆到两段里会抛错。
export function decodeHeader(value) {
  return value.replace(/\?= +=\?/g, "?==?").replace(/=\?UTF-8\?B\?([^?]*)\?=/g, (_, word) =>
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(word, "base64")));
}
