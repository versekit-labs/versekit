// 按固定线路发请求（ACC-net-route-05、06、07）。只连本机的假代理和假目标。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { afterEach, test } from "node:test";
import { inspect, promisify } from "node:util";
import { resolveRoute } from "../src/network-route.mjs";
import { NetworkTransportError, createTransport } from "../src/network-transport.mjs";
import { readSystemProxy } from "../src/system-proxy.mjs";

// ---------------------------------------------------------------- 现做一张自签证书，仓库里不放私钥

const der = (tag, ...parts) => {
  const body = Buffer.concat(parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p))));
  const n = body.length;
  return Buffer.concat([Buffer.from(n < 128 ? [tag, n] : n < 256 ? [tag, 0x81, n] : [tag, 0x82, n >> 8, n & 255]), body]);
};
function makeCert(names, ips) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const ecdsaSha256 = der(0x30, der(0x06, [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
  const name = der(0x30, der(0x31, der(0x30, der(0x06, [0x55, 0x04, 0x03]), der(0x0c, "fake"))));
  const san = der(0x30, ...names.map((n) => der(0x82, n)), ...ips.map((ip) => der(0x87, ip)));
  const tbs = der(0x30,
    der(0xa0, der(0x02, [2])), der(0x02, [1]), ecdsaSha256, name,
    der(0x30, der(0x17, "200101000000Z"), der(0x17, "491231235959Z")), name,
    publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, der(0x30, der(0x30, der(0x06, [0x55, 0x1d, 0x11]), der(0x04, san)))));
  const cert = der(0x30, tbs, ecdsaSha256, der(0x03, [0], sign("sha256", tbs, privateKey)));
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }),
    cert: `-----BEGIN CERTIFICATE-----\n${cert.toString("base64").match(/.{1,64}/g).join("\n")}\n-----END CERTIFICATE-----\n`,
  };
}
const good = makeCert(["api.video.test", "upload.video.test", "cdn.other.test"], [[127, 0, 0, 1], [...Buffer.alloc(15), 1]]);
const wrong = makeCert(["someone-else.test"], []);

// ---------------------------------------------------------------- 假目标和假代理

const cleanups = [];
afterEach(async () => { for (const fn of cleanups.splice(0)) await fn(); });
async function listen(server) {
  const open = new Set();
  server.on("connection", (s) => { open.add(s); s.on("error", () => {}); s.on("close", () => open.delete(s)); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  cleanups.push(() => new Promise((r) => { server.close(r); for (const s of open) s.destroy(); }));
  return server.address().port;
}

/** 记下每个请求，以及每条连接的来源端口（用来分辨是代理转来的还是直连）。 */
async function fakeTarget({ pair = good, reply } = {}) {
  const t = { requests: [], peers: [], sni: [] };
  const server = https.createServer(pair, (req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      t.requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
      if (reply) reply(req, res, t);
      else res.end("ok");
    });
  });
  server.on("connection", (s) => t.peers.push(s.remotePort));
  server.on("secureConnection", (s) => t.sni.push(s.servername || null));
  server.on("tlsClientError", () => {});
  t.port = await listen(server);
  return t;
}

/** mode：tunnel / silent / drop / garbage / plain，或者一个状态码。所有域名都转到同一个假目标。 */
async function fakeProxy({ target, mode = "tunnel", secure = false } = {}) {
  const p = { connects: [], headers: [], hits: 0, upstreamPorts: [], tunnels: [] };
  const server = secure ? https.createServer(good) : http.createServer();
  server.on("request", (_req, res) => res.end());
  server.on("connection", () => p.hits++);
  server.on("tlsClientError", () => {});
  server.on("connect", (req, socket) => {
    socket.on("error", () => {});
    p.connects.push(req.url);
    p.headers.push(req.headers);
    p.onConnect?.();
    if (mode === "silent") return;
    if (mode === "garbage") return socket.end("not http at all\r\n\r\n");
    if (typeof mode === "number") return socket.end(`HTTP/1.1 ${mode} Nope\r\nContent-Length: 0\r\n\r\n`);
    if (mode === "drop") return socket.end("HTTP/1.1 200 OK\r\n\r\n");
    const up = net.connect(target.port, "127.0.0.1", () => {
      p.upstreamPorts.push(up.localPort);
      socket.write("HTTP/1.1 200 OK\r\n\r\n");
      up.pipe(socket).pipe(up);
    });
    up.on("error", () => socket.destroy());
    socket.on("close", () => up.destroy());
    p.tunnels.push(socket);
  });
  p.port = await listen(server);
  return p;
}
const direct = (target, proxy) => target.peers.filter((port) => !proxy.upstreamPorts.includes(port)).length;

const NONE = await readSystemProxy({ platform: "darwin", env: {}, run: async () => "<dictionary> {\nHTTPSEnable : 0\n}\n" });
const makeRoute = (env, hosts = ["api.video.test"]) => resolveRoute({ env, system: NONE, hosts, salt: "0123456789abcdef" });
const via = (port, { scheme = "http", noProxy = "", hosts } = {}) => makeRoute({ HTTPS_PROXY: `${scheme}://127.0.0.1:${port}`, NO_PROXY: noProxy }, hosts);
const transport = (route, over = {}) => createTransport({ route, ca: good.cert, ...over });
const caught = (promise) => promise.then(() => assert.fail("应当抛错"), (err) => err);

// ---------------------------------------------------------------- 能走通的

for (const secure of [false, true]) {
  test(`${secure ? "HTTPS CONNECT（用 TLS 连代理）" : "HTTP CONNECT"}：请求经代理到达，直连 0 次`, async () => {
    const target = await fakeTarget({ reply: (_req, res) => res.writeHead(201, { "X-A": "1", "Set-Cookie": ["a=1", "b=2"] }).end("done") });
    const proxy = await fakeProxy({ target, secure });
    const res = await transport(via(proxy.port, { scheme: secure ? "https" : "http" })).fetch("https://api.video.test/v1/x?y=1", {
      method: "POST", body: "正文", headers: { Authorization: "Bearer t", "Proxy-Authorization": "Basic x" },
    });
    assert.equal(res.status, 201);
    assert.equal(await res.text(), "done");
    assert.equal(res.headers.get("x-a"), "1");
    assert.deepEqual(res.headers.getSetCookie(), ["a=1", "b=2"]);
    assert.deepEqual(proxy.connects, ["api.video.test:443"]);
    assert.equal(proxy.headers[0].authorization, undefined, "平台的凭证不给代理看");
    const [req] = target.requests;
    assert.deepEqual([req.method, req.url, req.body, req.headers.host, req.headers.authorization], ["POST", "/v1/x?y=1", "正文", "api.video.test", "Bearer t"]);
    assert.equal(req.headers["proxy-authorization"], undefined);
    assert.equal(req.headers["content-length"], "6");
    assert.deepEqual(target.sni, ["api.video.test"]);
    assert.equal(direct(target, proxy), 0);
  });
}

test("直连：不经过代理，也不受 NODE_USE_ENV_PROXY 影响", async () => {
  const target = await fakeTarget();
  const proxy = await fakeProxy({ target });
  const src = (name) => JSON.stringify(new URL(`../src/${name}`, import.meta.url).href);
  const script = `
    import { resolveRoute } from ${src("network-route.mjs")};
    import { createTransport } from ${src("network-transport.mjs")};
    import { readSystemProxy } from ${src("system-proxy.mjs")};
    const system = await readSystemProxy({ platform: "darwin", env: {}, run: async () => "<dictionary> {\\nHTTPSEnable : 0\\n}\\n" });
    const route = resolveRoute({ env: {}, system, hosts: ["127.0.0.1"], salt: "0123456789abcdef" });
    const res = await createTransport({ route, ca: process.env.FAKE_CA }).fetch("https://127.0.0.1:${target.port}/");
    process.stdout.write(route.kind + " " + await res.text());`;
  const proxyUrl = `http://127.0.0.1:${proxy.port}`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
    windowsHide: true,
    env: { ...process.env, NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, NO_PROXY: "", no_proxy: "", FAKE_CA: good.cert },
  });
  assert.equal(stdout, "direct ok");
  assert.equal(target.requests.length, 1);
  assert.equal(proxy.hits, 0);
});

test("目标是 IP 时不设 servername，证书仍按这个 IP 核对", async () => {
  const target = await fakeTarget();
  const proxy = await fakeProxy({ target });
  for (const host of ["127.0.0.1", "[::1]"]) {
    const res = await transport(via(proxy.port, { hosts: [host] })).fetch(`https://${host}/`);
    assert.equal(res.status, 200);
  }
  assert.deepEqual(proxy.connects, ["127.0.0.1:443", "[::1]:443"]);
  assert.deepEqual(target.sni, [null, null]);
  // 证书里没有的 IP 要被拒绝。
  const err = await caught(transport(via(proxy.port, { hosts: ["10.0.0.9"] })).fetch("https://10.0.0.9/"));
  assert.equal(err.reason, "target_tls_failed");
  assert.equal(target.requests.length, 2);
});

test("204 没有响应体；空的 PUT 写明长度 0；Uint8Array 原样发出", async () => {
  const target = await fakeTarget({ reply: (_req, res) => res.writeHead(204).end() });
  const proxy = await fakeProxy({ target });
  const t = transport(via(proxy.port));
  const res = await t.fetch("https://api.video.test/", { method: "PUT", headers: { "Content-Length": "99" } });
  assert.equal(res.status, 204);
  assert.equal(target.requests[0].headers["content-length"], "0");
  await t.fetch("https://api.video.test/", { method: "PUT", body: Buffer.from("xabcx").subarray(1, 4) });
  assert.equal(target.requests[1].body, "abc");
});

// ---------------------------------------------------------------- 代理失败不直连

test("macOS 静态 HTTPS 代理端口为空：线路不可用，假代理和假目标都未连接", async () => {
  const target = await fakeTarget();
  const proxy = await fakeProxy({ target });
  const stdout = "<dictionary> {\nHTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort :\n}";
  const system = await readSystemProxy({ platform: "darwin", env: {}, run: async () => stdout });

  for (const env of [{}, { HTTPS_PROXY: `http://127.0.0.1:${proxy.port}` }]) {
    const route = resolveRoute({ env, system, hosts: [`127.0.0.1:${target.port}`], salt: "0123456789abcdef" });
    assert.deepEqual([route.kind, route.code, route.reason], ["unavailable", "route_unknown", "invalid_address"]);
    assert.throws(() => transport(route), { code: "route_unknown", reason: "invalid_address", requestSent: false });
  }

  assert.equal(proxy.hits, 0);
  assert.equal(target.peers.length, 0);
});

test("代理失败：各有原因，不重试，假目标收到的直连都是 0", async () => {
  for (const [mode, reason, proxyStatus] of [
    [407, "proxy_auth_required", 407],
    [502, "proxy_rejected", 502],
    ["drop", "tunnel_closed", null],
    ["garbage", "proxy_bad_response", null],
  ]) {
    const target = await fakeTarget();
    const proxy = await fakeProxy({ target, mode });
    // 主机写成假目标的真实地址：万一回退直连，就一定会打到它。
    const host = `127.0.0.1:${target.port}`;
    const err = await caught(transport(via(proxy.port, { hosts: [host] })).fetch(`https://${host}/`, { method: "POST", body: "x" }));
    assert.ok(err instanceof NetworkTransportError, String(mode));
    assert.deepEqual([err.code, err.reason, err.proxyStatus, err.requestSent], ["network_unreachable", reason, proxyStatus, false], String(mode));
    assert.deepEqual([proxy.hits, proxy.connects.length], [1, 1], `${mode}：只试一次`);
    assert.equal(target.peers.length, 0, String(mode));
  }
});

test("代理拒绝连接：不直连", async () => {
  const target = await fakeTarget();
  const closed = net.createServer();
  await new Promise((r) => closed.listen(0, "127.0.0.1", r));
  const { port } = closed.address();
  await new Promise((r) => closed.close(r));
  const host = `127.0.0.1:${target.port}`;
  const err = await caught(transport(via(port, { hosts: [host] })).fetch(`https://${host}/`));
  assert.deepEqual([err.code, err.reason, err.networkCode, err.requestSent], ["network_unreachable", "proxy_unreachable", "ECONNREFUSED", false]);
  assert.equal(target.peers.length, 0);
});

test("用 TLS 连代理但证书不可信：不直连，也不降级成明文", async () => {
  const target = await fakeTarget();
  const proxy = await fakeProxy({ target, secure: true });
  const host = `127.0.0.1:${target.port}`;
  const err = await caught(createTransport({ route: via(proxy.port, { scheme: "https", hosts: [host] }) }).fetch(`https://${host}/`));
  assert.equal(err.reason, "proxy_tls_failed");
  assert.deepEqual([proxy.hits, proxy.connects.length, target.peers.length], [1, 0, 0]);
});

test("平台证书不对：停止，请求没发出", async () => {
  const target = await fakeTarget({ pair: wrong });
  const proxy = await fakeProxy({ target });
  const err = await caught(createTransport({ route: via(proxy.port), ca: [good.cert, wrong.cert] }).fetch("https://api.video.test/"));
  assert.deepEqual([err.reason, err.requestSent], ["target_tls_failed", false]);
  assert.equal(target.requests.length, 0);
});

test("请求发出后隧道断开：不重发、不直连，并标明平台可能已经收到", async () => {
  let proxy;
  const target = await fakeTarget({ reply: () => { for (const s of proxy.tunnels) s.destroy(); } });
  proxy = await fakeProxy({ target });
  const err = await caught(transport(via(proxy.port)).fetch("https://api.video.test/submit", { method: "POST", body: "x" }));
  assert.deepEqual([err.code, err.reason, err.requestSent], ["network_unreachable", "connection_lost", true]);
  assert.deepEqual([proxy.connects.length, target.requests.length, direct(target, proxy)], [1, 1, 0]);
});

test("响应收到一半断开：报错，不把半截内容当成功", async () => {
  let proxy;
  const target = await fakeTarget({ reply: (_req, res) => {
    res.writeHead(200, { "Content-Length": "100" });
    res.write("half", () => setImmediate(() => { for (const s of proxy.tunnels) s.end(); }));
  } });
  proxy = await fakeProxy({ target });
  const err = await caught(transport(via(proxy.port)).fetch("https://api.video.test/"));
  assert.deepEqual([err.reason, err.requestSent], ["connection_lost", true]);
});

// ---------------------------------------------------------------- 超时和中止

const fakeClock = () => ({
  timers: new Map(),
  setTimeout(fn, ms) { const id = this.timers.size + 1; this.timers.set(id, { fn, ms }); return id; },
  clearTimeout(id) { this.timers.delete(id); },
});

test("收下 CONNECT 后不回应：假时钟到点就结束，不直连", async () => {
  const target = await fakeTarget();
  const proxy = await fakeProxy({ target, mode: "silent" });
  const clock = fakeClock();
  const connected = new Promise((r) => { proxy.onConnect = r; });
  const host = `127.0.0.1:${target.port}`;
  const pending = caught(transport(via(proxy.port, { hosts: [host] }), { clock, connectTimeoutMs: 4000 }).fetch(`https://${host}/`));
  await connected;
  assert.deepEqual([...clock.timers.values()].map((t) => t.ms), [4000]);
  [...clock.timers.values()][0].fn();
  const err = await pending;
  assert.deepEqual([err.code, err.reason, err.requestSent], ["network_unreachable", "connect_timeout", false]);
  assert.equal(clock.timers.size, 0);
  assert.deepEqual([proxy.connects.length, target.peers.length], [1, 0]);
});

test("连接超时只管建连接：平台处理得慢不算超时，由调用方的 signal 决定", async () => {
  const clock = fakeClock();
  let timersWhileWaiting;
  const ctl = new AbortController();
  const target = await fakeTarget({ reply: () => { timersWhileWaiting = clock.timers.size; ctl.abort(new Error("caller")); } });
  const proxy = await fakeProxy({ target });
  const err = await caught(transport(via(proxy.port), { clock }).fetch("https://api.video.test/", { signal: ctl.signal }));
  assert.equal(err.message, "caller");
  assert.equal(timersWhileWaiting, 0);
  const again = await caught(transport(via(proxy.port)).fetch("https://api.video.test/", { signal: ctl.signal }));
  assert.equal(again.message, "caller");
  assert.equal(proxy.connects.length, 1, "已经中止的不再发");
});

// ---------------------------------------------------------------- 重定向和新主机

test("不跟随重定向：3xx 原样返回，只发一次", async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const target = await fakeTarget({ reply: (_req, res) => res.writeHead(status, { Location: "https://upload.video.test/next" }).end() });
    const proxy = await fakeProxy({ target });
    const res = await transport(via(proxy.port)).fetch("https://api.video.test/", { method: "POST", body: "x" });
    assert.equal(res.status, status);
    assert.equal(res.headers.get("location"), "https://upload.video.test/next");
    assert.deepEqual([target.requests.length, proxy.connects.length], [1, 1]);
  }
});

test("全部命中例外后直连；平台返回没命中的上传主机就停止，直连和代理都是 0 次", async () => {
  const target = await fakeTarget({ reply: (_req, res, t) => res.end(JSON.stringify({ upload: `https://localhost:${t.port}/put` })) });
  const proxy = await fakeProxy({ target });
  const host = `127.0.0.1:${target.port}`;
  const route = via(proxy.port, { noProxy: "127.0.0.1", hosts: [host] });
  assert.deepEqual([route.kind, route.reason], ["direct", "all_hosts_bypassed"]);
  const t = transport(route);
  const { upload } = await (await t.fetch(`https://${host}/init`)).json();
  assert.equal(target.peers.length, 1);

  const err = await caught(t.fetch(upload, { method: "PUT", body: "video" }));
  assert.deepEqual([err.code, err.reason, err.requestSent], ["route_conflict", "host_conflict", false]);
  assert.match(err.message, /冲突，已停止/);
  assert.deepEqual([target.peers.length, target.requests.length, proxy.hits], [1, 1, 0]);
});

test("走代理时，平台返回命中例外的主机也停止", async () => {
  const target = await fakeTarget();
  const proxy = await fakeProxy({ target });
  const t = transport(via(proxy.port, { noProxy: "127.0.0.1" }));
  const err = await caught(t.fetch(`https://127.0.0.1:${target.port}/put`));
  assert.equal(err.code, "route_conflict");
  assert.deepEqual([target.peers.length, proxy.hits], [0, 0]);
});

// ---------------------------------------------------------------- 输入和泄密

test("只收 resolveRoute() 的线路、https 地址和字节类的请求体", async () => {
  assert.throws(() => createTransport({ route: { kind: "direct" } }), TypeError);
  assert.throws(() => createTransport(), TypeError);
  const proxy = await fakeProxy();
  const t = transport(via(proxy.port));
  for (const url of ["http://api.video.test/", "https://u:secret@api.video.test/", "secret"]) {
    const err = await caught(t.fetch(url));
    assert.ok(err instanceof TypeError);
    assert.doesNotMatch(inspect(err).split("\n")[0], /secret/);
  }
  await assert.rejects(t.fetch("https://api.video.test/", { method: "POST", body: { a: 1 } }), TypeError);
  assert.equal(proxy.hits, 0);
});

test("错误和传输对象里没有代理的主机、端口，也没有 cause", async () => {
  const errors = [];
  for (const mode of [407, 502, "drop", "garbage"]) {
    const proxy = await fakeProxy({ mode });
    const t = transport(via(proxy.port));
    errors.push([await caught(t.fetch("https://api.video.test/?token=secret")), proxy.port, t]);
  }
  const gone = net.createServer();
  await new Promise((r) => gone.listen(0, "127.0.0.1", r));
  const { port } = gone.address();
  await new Promise((r) => gone.close(r));
  const refused = transport(via(port));
  errors.push([await caught(refused.fetch("https://api.video.test/")), port, refused]);
  for (const [err, proxyPort, t] of errors) {
    assert.equal("cause" in err, false);
    const { stack, ...own } = Object.fromEntries(Object.getOwnPropertyNames(err).map((k) => [k, err[k]]));
    const text = [JSON.stringify(own), stack.split("\n")[0], inspect(t, { showHidden: true, depth: null })].join("\n");
    assert.doesNotMatch(text, new RegExp(`127\\.0\\.0\\.1|\\b${proxyPort}\\b|secret`), err.reason);
  }
});
