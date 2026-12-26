// 选线路（ACC-net-route-04、05、06）。系统设置用注入的命令结果得出；假代理和假目标只数连接数。
import assert from "node:assert/strict";
import net from "node:net";
import { after, before, test } from "node:test";
import { inspect } from "node:util";
import { ROUTE_REASONS, isRoute, resolveDomesticRoute, resolveRoute, routeAllows, routeProxy } from "../src/network-route.mjs";
import { createTransport } from "../src/network-transport.mjs";
import { readSystemProxy } from "../src/system-proxy.mjs";

const SALT = "0123456789abcdef";
const HOSTS = ["api.video.test", "upload.video.test"];

const fakes = {};
const countingServer = async () => {
  const server = net.createServer((s) => { server.hits++; s.on("error", () => {}); s.destroy(); });
  server.hits = 0;
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return server;
};
before(async () => {
  fakes.proxy = await countingServer();
  fakes.target = await countingServer();
});
after(() => { for (const s of Object.values(fakes)) s.close(); });
const P = () => `127.0.0.1:${fakes.proxy.address().port}`;

// ---- 系统设置的样本（macOS 的写法；Windows 特有的单列）
const mac = (lines) => readSystemProxy({ platform: "darwin", env: {}, run: async () => `<dictionary> {\n${lines.join("\n")}\n}\n` });
const NONE = () => mac(["HTTPSEnable : 0"]);
const staticLines = (hostport = P(), kind = "HTTPS") => {
  const i = hostport.lastIndexOf(":");
  return [`${kind}Enable : 1`, `${kind}Proxy : ${hostport.slice(0, i)}`, `${kind}Port : ${hostport.slice(i + 1)}`];
};
const STATIC = (hostport, bypass = []) =>
  mac([...staticLines(hostport), ...(bypass.length ? ["ExceptionsList : <array> {", ...bypass.map((b, i) => `${i} : ${b}`), "}"] : [])]);
const failing = (props) => readSystemProxy({ platform: "darwin", env: {}, run: async () => { throw Object.assign(new Error("x"), props); } });
const win = (enable, flags, extra = "") => readSystemProxy({
  platform: "win32",
  env: {},
  run: async (_f, args) => args[1].endsWith("Connections")
    ? `HKEY_CURRENT_USER\\x\r\n    DefaultConnectionSettings    REG_BINARY    4600000002000000${flags}000000`
    : `HKEY_CURRENT_USER\\x\r\n    ProxyEnable    REG_DWORD    ${enable}\r\n${extra}`,
});

const route = (env, system, over = {}) => resolveRoute({ env, system, hosts: HOSTS, salt: SALT, ...over });
const brief = (r) => [r.kind, r.source, r.reason];

/** 不可用的线路：code 是 route_unknown，传输层拒绝，假代理和假目标都是 0 次。 */
function assertUnknown(r, source, reason, label) {
  assert.deepEqual([...brief(r), r.code, r.protocol, r.fingerprint], ["unavailable", source, reason, "route_unknown", null, null], label);
  assert.throws(() => createTransport({ route: r }), { code: "route_unknown", reason, requestSent: false }, label);
  assert.equal(routeAllows(r, `https://127.0.0.1:${fakes.target.address().port}/`), false, label);
  assert.deepEqual([fakes.proxy.hits, fakes.target.hits], [0, 0], label);
}

test("ACC-net-route-02 国内线路忽略代理设置，只有国内 system 开关使线路不可用", () => {
  const env = { HTTPS_PROXY: P(), https_proxy: "other.test:80", NO_PROXY: "api.video.test" };
  const direct = resolveDomesticRoute({ env, salt: SALT });
  assert.deepEqual(brief(direct), ["direct", null, "domestic_direct"]);
  assert.equal(isRoute(direct), true);
  assert.equal(Object.isFrozen(direct), true);
  assert.equal(routeProxy(direct), null);
  assert.equal(routeAllows(direct, "https://cdn.other.test/"), true);
  env.HIFABU_DOMESTIC_PROXY = "system";
  assertUnknown(resolveDomesticRoute({ env, salt: SALT }), "env", "domestic_proxy_system");
  assert.equal(routeAllows(direct, "https://cdn.other.test/"), true);
});

test("选路表：能确定的几种", async () => {
  const p = P();
  for (const [label, env, system, want] of [
    ["仅环境", { HTTPS_PROXY: `http://${p}` }, await NONE(), ["proxy", "env", "static_proxy"]],
    ["仅环境（小写）", { https_proxy: `http://${p}` }, await NONE(), ["proxy", "env", "static_proxy"]],
    ["仅环境（ALL_PROXY）", { ALL_PROXY: p }, await NONE(), ["proxy", "env", "static_proxy"]],
    ["仅系统", {}, await STATIC(), ["proxy", "system", "static_proxy"]],
    ["两处相同", { HTTPS_PROXY: `http://${p}` }, await STATIC(), ["proxy", "both", "static_proxy"]],
    ["大小写变量等价", { HTTPS_PROXY: `http://${p}/`, https_proxy: p }, await NONE(), ["proxy", "env", "static_proxy"]],
    ["两处都明确没有代理", {}, await NONE(), ["direct", null, "no_proxy"]],
    ["空变量等于没设", { HTTPS_PROXY: "" }, await NONE(), ["direct", null, "no_proxy"]],
    ["HTTPS 用 http 代理时，别的协议是 SOCKS 不影响", { HTTPS_PROXY: p, ALL_PROXY: "socks5://127.0.0.1:1" }, await mac([...staticLines(), ...staticLines("127.0.0.1:1", "SOCKS")]), ["proxy", "both", "static_proxy"]],
  ]) {
    const r = route(env, system);
    assert.deepEqual(brief(r), want, label);
    assert.equal(r.code, null);
    assert.match(r.fingerprint, /^[0-9a-f]{64}$/);
  }
});

test("写法不同但等价的地址算相同", async () => {
  for (const [a, b] of [
    ["http://proxy.test:80", "proxy.test:80"],
    ["http://proxy.test", "proxy.test:80"],
    ["HTTP://PROXY.TEST:8080/", "proxy.test:8080"],
    ["http://proxy.test.:8080", "proxy.test:8080"],
    ["http://[2001:DB8:0::1]:8080", "2001:db8::1:8080"],
  ]) assert.deepEqual(brief(route({ HTTPS_PROXY: a }, await STATIC(b))), ["proxy", "both", "static_proxy"], a);
});

test("两处不同、大小写变量冲突：route_unknown，0 次请求", async () => {
  const p = P();
  assertUnknown(route({ HTTPS_PROXY: p }, await STATIC("127.0.0.1:1")), "both", "proxy_conflict", "端口不同");
  assertUnknown(route({ HTTPS_PROXY: `https://${p}` }, await STATIC()), "both", "proxy_conflict", "协议不同");
  for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"]) {
    assertUnknown(route({ [name]: p, [name.toLowerCase()]: "127.0.0.1:1" }, await NONE()), "env", "case_conflict", name);
  }
  assertUnknown(route({ HTTPS_PROXY: p, NO_PROXY: "a.test", no_proxy: "b.test" }, await NONE()), "env", "case_conflict", "NO_PROXY");
  assert.equal(route({ HTTPS_PROXY: p, NO_PROXY: "a.test, b.test", no_proxy: "B.test,a.test" }, await NONE()).kind, "proxy");
});

test("读不到或不支持：都是 route_unknown，0 次请求，原因各不相同", async () => {
  const p = P();
  const clock = { setTimeout: (fn) => { queueMicrotask(fn); }, clearTimeout() {} };
  const cases = [
    ["timeout", await readSystemProxy({ platform: "darwin", env: {}, clock, run: () => new Promise(() => {}) })],
    ["permission_denied", await failing({ code: "EACCES" })],
    ["command_failed", await failing({ code: 1 })],
    ["malformed", await mac(["???"])],
    ["empty", await mac([])],
    ["unsupported_platform", await readSystemProxy({ platform: "linux", env: {} })],
    ["inconsistent", await win("0x0", "03")],
    ["pac", await mac(["ProxyAutoConfigEnable : 1", "ProxyAutoConfigURLString : https://pac.test/"])],
    ["static_and_pac", await mac([...staticLines(), "ProxyAutoConfigEnable : 1"])],
    ["socks", await mac(staticLines(p, "SOCKS"))],
    ["credentials", await mac([...staticLines(), "HTTPSUser : someone"])],
    ["invalid_address", await mac(["HTTPSEnable : 1"])],
    ["https_not_covered", await mac(staticLines(p, "HTTP"))],
    ["bypass_unsupported", await STATIC(p, ["a?b"])],
    ["system_not_read", undefined],
  ];
  for (const [reason, system] of cases) {
    assertUnknown(route({}, system), "system", reason, reason);
    // 环境里有可用的代理，也不能盖过「系统设置没弄清楚」。
    assertUnknown(route({ HTTPS_PROXY: p }, system), "system", reason, `${reason}（环境有代理）`);
  }
  assert.equal(new Set(cases.map(([reason]) => reason)).size, cases.length);
  for (const [reason] of cases) assert.ok(ROUTE_REASONS[reason], `${reason} 有人话`);
  assert.equal(new Set(Object.values(ROUTE_REASONS)).size, Object.keys(ROUTE_REASONS).length);
  // 手工拼的「没有代理」不算读过。
  assertUnknown(route({}, { status: "none", reason: null }), "system", "system_not_read", "伪造的结果");
});

test("代理变量不支持的写法：route_unknown，0 次请求", async () => {
  const none = await NONE();
  for (const [env, reason] of [
    [{ HTTPS_PROXY: `socks5://${P()}` }, "socks"],
    [{ ALL_PROXY: `socks5h://${P()}` }, "socks"],
    [{ HTTPS_PROXY: `http://user:pass@${P()}` }, "credentials"],
    [{ HTTPS_PROXY: `user@${P()}` }, "credentials"],
    [{ HTTPS_PROXY: "http://" }, "invalid_address"],
    [{ HTTPS_PROXY: "127.0.0.1:99999" }, "invalid_address"],
    [{ HTTPS_PROXY: "127.0.0.1:0" }, "invalid_address"],
    [{ HTTPS_PROXY: `http://${P()}/path` }, "invalid_address"],
    [{ HTTPS_PROXY: `ftp://${P()}` }, "invalid_address"],
    [{ HTTP_PROXY: P() }, "https_not_covered"],
    [{ HTTPS_PROXY: P(), NO_PROXY: "a*b.test" }, "bypass_unsupported"],
    [{ HTTPS_PROXY: P(), NO_PROXY: "10.0.0.0/99" }, "bypass_unsupported"],
  ]) assertUnknown(route(env, none), "env", reason, JSON.stringify(Object.keys(env)) + reason);
});

test("Windows 只开自动检测：不能确定没用到就是 route_unknown；查明没用到才按没有代理", async () => {
  const auto = await win("0x0", "09");
  assertUnknown(route({}, auto), "system", "auto_detect");
  assert.deepEqual(brief(route({}, auto, { autoDetectUnused: true })), ["direct", null, "no_proxy"]);

  const both = await win("0x1", "0B", `    ProxyServer    REG_SZ    ${P()}`);
  assertUnknown(route({}, both), "system", "static_and_auto_detect");
  assert.deepEqual(brief(route({}, both, { autoDetectUnused: true })), ["proxy", "system", "static_proxy"]);
});

test("例外名单：精确主机、子域、端口、* 和 IPv6", async () => {
  const p = P();
  const none = await NONE();
  // [例外, 主机, 代理变量的写法命中吗, 系统设置的写法命中吗]
  for (const [item, host, inEnv, inSystem] of [
    ["api.video.test", "api.video.test", true, true],
    ["API.Video.Test", "api.video.test", true, true],
    ["api.video.test", "xapi.video.test", false, false],
    ["video.test", "api.video.test", true, false],
    ["video.test", "myvideo.test", false, false],
    [".video.test", "api.video.test", true, true],
    ["*.video.test", "a.api.video.test", true, true],
    ["*.video.test", "video.test", true, false],
    ["*.video.test", "myvideo.test", false, false],
    ["api.video.test:443", "api.video.test", true, true],
    ["api.video.test:8443", "api.video.test", false, false],
    ["api.video.test:8443", "api.video.test:8443", true, true],
    ["*", "api.video.test", true, true],
    ["2001:db8::1", "[2001:DB8:0:0::1]", true, true],
    ["[2001:db8::1]", "[2001:db8::1]:8443", true, true],
    ["[2001:db8::1]:8443", "[2001:db8::1]:8443", true, true],
    ["[2001:db8::1]:8443", "[2001:db8::1]", false, false],
    ["2001:db8::1", "[2001:db8::2]", false, false],
    ["2001:db8::/32", "[2001:db8::2]", true, true],
    ["169.254/16", "169.254.3.4", true, true],
    ["169.254/16", "169.253.3.4", false, false],
    ["10.0.0.0/8", "api.video.test", false, false],
  ]) {
    const label = `${item} ← ${host}`;
    assert.equal(route({ HTTPS_PROXY: p, NO_PROXY: item }, none, { hosts: [host] }).kind, inEnv ? "direct" : "proxy", `env ${label}`);
    assert.equal(route({}, await STATIC(p, [item]), { hosts: [host] }).kind, inSystem ? "direct" : "proxy", `system ${label}`);
  }
  // 系统名单特有的写法
  for (const [item, host, hit] of [["<local>", "intranet", true], ["<local>", "api.video.test", false], ["https://api.video.test", "api.video.test", true], ["http://api.video.test", "api.video.test", false], ["api.*.test", "api.video.test", true]]) {
    const r = route({}, await win("0x1", "03", `    ProxyServer    REG_SZ    ${p}\r\n    ProxyOverride    REG_SZ    ${item}`), { hosts: [host] });
    assert.equal(r.kind, hit ? "direct" : "proxy", `${item} ← ${host}`);
  }
});

test("已知主机只命中一部分、两份名单结论不同：不发；全部命中：直连", async () => {
  const p = P();
  const none = await NONE();
  assertUnknown(route({ HTTPS_PROXY: p, NO_PROXY: "upload.video.test" }, none), "env", "bypass_partial");
  assertUnknown(route({}, await STATIC(p, ["api.video.test"])), "system", "bypass_partial");
  assertUnknown(route({ HTTPS_PROXY: p, NO_PROXY: "video.test" }, await STATIC()), "both", "bypass_conflict");
  assert.deepEqual(brief(route({ HTTPS_PROXY: p, NO_PROXY: "video.test" }, none)), ["direct", "env", "all_hosts_bypassed"]);
  // 文字不同但对平台主机的结论相同，不算冲突。
  assert.deepEqual(brief(route({ HTTPS_PROXY: p, NO_PROXY: "localhost" }, await STATIC(p, ["*.local"]))), ["proxy", "both", "static_proxy"]);
});

test("新主机要和固定的线路一致，两个方向都查", async () => {
  const p = P();
  const none = await NONE();
  const bypassed = route({ HTTPS_PROXY: p, NO_PROXY: "video.test" }, none);
  assert.equal(routeAllows(bypassed, "https://up2.video.test/x"), true);
  assert.equal(routeAllows(bypassed, "https://cdn.other.test/x"), false);
  const proxied = route({ HTTPS_PROXY: p, NO_PROXY: "other.test" }, none);
  assert.equal(routeAllows(proxied, "https://up2.video.test/x"), true);
  assert.equal(routeAllows(proxied, "https://cdn.other.test/x"), false);
  assert.equal(routeAllows(route({}, none), "https://anything.test/"), true);
  assert.equal(routeAllows({ kind: "direct" }, "https://anything.test/"), false);
});

test("指纹：同一代理不论来源和写法都相同；换代理、换走法、换盐就不同；猜不出地址", async () => {
  const none = await NONE();
  const a = route({ HTTPS_PROXY: "http://proxy.test:8080" }, none).fingerprint;
  assert.equal(route({}, await STATIC("PROXY.test:8080")).fingerprint, a);
  const others = [
    route({ HTTPS_PROXY: "http://proxy.test:8081" }, none),
    route({ HTTPS_PROXY: "https://proxy.test:8080" }, none),
    route({}, none),
    route({ HTTPS_PROXY: "http://proxy.test:8080" }, none, { salt: "fedcba9876543210" }),
  ].map((r) => r.fingerprint);
  assert.equal(new Set([a, ...others]).size, 5);
  for (const salt of [undefined, "", "short"]) assert.throws(() => route({}, none, { salt }), TypeError);
});

test("线路固定后不受设置变化影响，也改不动", async () => {
  const env = { HTTPS_PROXY: "http://a.test:1" };
  const r = route(env, await NONE());
  env.HTTPS_PROXY = "http://b.test:2";
  env.NO_PROXY = "*";
  assert.deepEqual(routeProxy(r), { protocol: "http", host: "a.test", port: 1 });
  assert.equal(routeAllows(r, "https://api.video.test/"), true);
  assert.throws(() => { r.kind = "direct"; }, TypeError);
  assert.equal(isRoute({ ...r }), false);
});

test("线路对象和参数错误里看不到代理地址、账号密码", async () => {
  const none = await NONE();
  const secret = /secret|4321/;
  for (const env of [
    { HTTPS_PROXY: "http://secret.test:4321", NO_PROXY: "secret.other.test" },
    { HTTPS_PROXY: "http://secret:secret@secret.test:4321" },
    { HTTPS_PROXY: "http://secret test:4321" },
  ]) {
    const r = route(env, none);
    assert.doesNotMatch(JSON.stringify(r) + inspect(r, { showHidden: true, depth: null }), secret);
    assert.deepEqual(Object.keys(r).sort(), ["code", "fingerprint", "kind", "protocol", "reason", "source"]);
  }
  for (const hosts of [[], ["secret.test/path"], ["secret@x.test"], ["secret test"]]) {
    assert.throws(() => route({}, none, { hosts }), (err) => err instanceof TypeError && !secret.test(inspect(err).split("\n")[0]) && !err.cause);
  }
});
