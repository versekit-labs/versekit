// 读系统代理（ACC-net-route-05）。命令结果全部注入，不读本机真实设置。
import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import { readSystemProxy, runCommand, systemProxyConfig } from "../src/system-proxy.mjs";

const mac = (body) => `<dictionary> {\n${body}\n}\n`;
const readMac = (stdout) => readSystemProxy({ platform: "darwin", env: {}, run: async () => stdout });

const HEAD = "\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
const regLine = (name, type, value) => `    ${name}    ${type}    ${value}`;
const mainKey = (enable, extra = []) => [HEAD, regLine("ProxyEnable", "REG_DWORD", enable), ...extra, ""].join("\r\n");
const connections = (flags) =>
  [`${HEAD}\\Connections`, regLine("DefaultConnectionSettings", "REG_BINARY", `4600000002000000${flags}000000000000`), ""].join("\r\n");
const readWin = (main, extra = connections("01")) =>
  readSystemProxy({ platform: "win32", env: { SystemRoot: "C:\\Windows" }, run: async (_file, args) => (args[1].endsWith("\\Connections") ? extra : main) });

const outcome = ({ status, reason }) => (reason ? `${status}:${reason}` : status);

test("macOS：明确没有代理、结果为空、损坏分别返回", async () => {
  for (const [label, stdout, want] of [
    ["全部写明关闭", mac("  HTTPEnable : 0\n  HTTPSEnable : 0\n  ProxyAutoConfigEnable : 0\n  SOCKSEnable : 0"), "none"],
    ["从没配过，只有默认例外", mac("  ExceptionsList : <array> {\n    0 : *.local\n    1 : 169.254/16\n  }\n  FTPPassive : 1"), "none"],
    ["没有输出", "", "empty:empty"],
    ["只有空白", " \n", "empty:empty"],
    ["空字典（断网时）", "<dictionary> {\n}\n", "empty:empty"],
    ["括号没闭合", "<dictionary> {\n  HTTPSEnable : 0\n", "failed:malformed"],
    ["不是字典", "hello", "failed:malformed"],
    ["认不出的行", mac("  ???"), "failed:malformed"],
    ["结尾多出内容", `${mac("  HTTPSEnable : 0")}tail`, "failed:malformed"],
    ["开关不是 0 或 1", mac("  HTTPSEnable : maybe"), "failed:malformed"],
    ["例外名单不是数组", mac("  HTTPSEnable : 0\n  ExceptionsList : x"), "failed:malformed"],
  ]) assert.equal(outcome(await readMac(stdout)), want, label);
});

test("macOS：静态代理、PAC、SOCKS、自动检测和例外名单都读得到", async () => {
  const r = await readMac(mac([
    "  ExceptionsList : <array> {", "    0 : *.local", "    1 : 169.254/16", "  }",
    "  ExcludeSimpleHostnames : 1",
    "  HTTPEnable : 1", "  HTTPPort : 8080", "  HTTPProxy : proxy.test",
    "  HTTPSEnable : 1", "  HTTPSPort : 8443", "  HTTPSProxy : 2001:db8::1",
    "  SOCKSEnable : 1", "  SOCKSPort : 1080", "  SOCKSProxy : proxy.test",
    "  ProxyAutoConfigEnable : 1", "  ProxyAutoConfigURLString : https://pac.test/a?token=x",
    "  ProxyAutoDiscoveryEnable : 1",
    "  __SCOPED__ : <dictionary> {", "    en0 : <dictionary> {", "      HTTPSEnable : 0", "    }", "  }",
  ].join("\n")));
  assert.equal(outcome(r), "configured");
  assert.deepEqual(systemProxyConfig(r), {
    https: "[2001:db8::1]:8443", other: true, socks: "proxy.test:1080", pac: true, autoDetect: true,
    bypass: ["*.local", "169.254/16", "<local>"],
  });
});

test("Windows：明确没有代理、结果为空、损坏、两处记录不一致分别返回", async () => {
  for (const [label, main, extra, want] of [
    ["关闭", mainKey("0x0"), connections("01"), "none"],
    ["关闭但留着旧地址", mainKey("0x0", [regLine("ProxyServer", "REG_SZ", "proxy.test:8080")]), connections("01"), "none"],
    ["第一段为空", "", connections("01"), "empty:empty"],
    ["第二段为空", mainKey("0x0"), "\r\n", "empty:empty"],
    ["没有键名", "garbage", connections("01"), "failed:malformed"],
    ["缺 ProxyEnable", `${HEAD}\r\n`, connections("01"), "failed:malformed"],
    ["ProxyEnable 不是 0 或 1", mainKey("0x7"), connections("01"), "failed:malformed"],
    ["二进制太短", mainKey("0x0"), `${HEAD}\r\n${regLine("DefaultConnectionSettings", "REG_BINARY", "4600")}`, "failed:malformed"],
    ["两处说法不一", mainKey("0x1", [regLine("ProxyServer", "REG_SZ", "proxy.test:8080")]), connections("01"), "failed:inconsistent"],
  ]) assert.equal(outcome(await readWin(main, extra)), want, label);
});

test("Windows：各种 ProxyServer 写法、PAC、自动检测和例外名单", async () => {
  const config = async (server, { flags = "03", extra = [] } = {}) =>
    systemProxyConfig(await readWin(mainKey("0x1", [regLine("ProxyServer", "REG_SZ", server), ...extra]), connections(flags)));
  assert.equal((await config("proxy.test:8080")).https, "proxy.test:8080");

  const split = await config("http=a.test:1;https=b.test:2;socks=c.test:3");
  assert.deepEqual([split.https, split.socks, split.other], ["b.test:2", "c.test:3", true]);
  assert.equal((await config("http=a.test:1")).https, undefined);
  for (const bad of ["", "https=a.test:1;https=b.test:2", "a.test:1;b.test:2"]) assert.equal((await config(bad)).https, "", bad);

  const both = await config("proxy.test:8080", { flags: "0F", extra: [regLine("ProxyOverride", "REG_SZ", "*.corp.test;<local>")] });
  assert.deepEqual([both.pac, both.autoDetect, both.bypass], [true, true, ["*.corp.test", "<local>"]]);

  const pac = await readWin(mainKey("0x0", [regLine("AutoConfigURL", "REG_SZ", "https://pac.test/a")]));
  assert.equal(systemProxyConfig(pac).pac, true);
  const auto = await readWin(mainKey("0x0"), connections("09"));
  assert.equal(outcome(auto), "configured");
  assert.equal(systemProxyConfig(auto).autoDetect, true);
});

test("只跑约定的只读命令；别的系统一条命令都不跑", async () => {
  const calls = [];
  const run = async (file, args) => {
    calls.push([file, ...args]);
    return args[1]?.endsWith("Connections") ? connections("01") : args[0] === "query" ? mainKey("0x0") : mac("  HTTPSEnable : 0");
  };
  await readSystemProxy({ platform: "darwin", env: {}, run });
  await readSystemProxy({ platform: "win32", env: { SystemRoot: "D:\\Win" }, run });
  const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
  assert.deepEqual(calls, [
    ["/usr/sbin/scutil", "--proxy"],
    ["D:\\Win\\System32\\reg.exe", "query", key],
    ["D:\\Win\\System32\\reg.exe", "query", `${key}\\Connections`, "/v", "DefaultConnectionSettings"],
  ]);
  calls.length = 0;
  assert.equal(outcome(await readSystemProxy({ platform: "linux", env: {}, run })), "failed:unsupported_platform");
  assert.deepEqual(calls, []);
});

test("无权限和其他读取失败分开返回", async () => {
  for (const [err, want] of [
    [{ code: "EACCES" }, "permission_denied"],
    [{ code: "EPERM" }, "permission_denied"],
    [{ code: 1, stderr: "ERROR: Access is denied." }, "permission_denied"],
    [{ code: 1, stderr: "错误: 拒绝访问。" }, "permission_denied"],
    [{ code: 1, stderr: "ERROR: The system was unable to find the specified registry key or value." }, "command_failed"],
    [{ code: "ENOENT" }, "command_failed"],
  ]) {
    for (const platform of ["darwin", "win32"]) {
      const run = async () => { throw Object.assign(new Error("x"), err); };
      assert.equal(outcome(await readSystemProxy({ platform, env: {}, run })), `failed:${want}`);
    }
  }
});

test("命令超时：用假时钟，到点就返回并中止命令", async () => {
  const clock = { clearTimeout() {}, setTimeout(fn, ms) { this.fn = fn; this.ms = ms; return 1; } };
  let signal;
  const pending = readSystemProxy({ platform: "darwin", env: {}, clock, timeoutMs: 1234, run: (_f, _a, o) => { signal = o.signal; return new Promise(() => {}); } });
  assert.equal(clock.ms, 1234);
  assert.equal(signal.aborted, false);
  clock.fn();
  assert.equal(outcome(await pending), "failed:timeout");
  assert.equal(signal.aborted, true);
});

test("读完就清掉计时器", async () => {
  const cleared = [];
  const clock = { setTimeout: () => 7, clearTimeout: (id) => cleared.push(id) };
  await readSystemProxy({ platform: "darwin", env: {}, clock, run: async () => "" });
  assert.deepEqual(cleared, [7]);
});

test("默认的执行方式：拿到输出、失败带退出码、能被中止", async () => {
  assert.equal(await runCommand(process.execPath, ["-e", "process.stdout.write('ok')"]), "ok");
  await assert.rejects(runCommand(process.execPath, ["-e", "process.exit(3)"]), { code: 3 });
  const ctl = new AbortController();
  const hung = runCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { signal: ctl.signal });
  ctl.abort();
  await assert.rejects(hung, { name: "AbortError" });
});

test("返回值里看不到代理地址、账号密码和 PAC 地址", async () => {
  const secret = /secret|8443|pac\.test/;
  const results = [
    await readMac(mac("  HTTPSEnable : 1\n  HTTPSPort : 8443\n  HTTPSProxy : secret.test\n  HTTPSUser : secret\n  ProxyAutoConfigEnable : 1\n  ProxyAutoConfigURLString : https://pac.test/secret")),
    await readMac(mac("  secret.test")),
    await readWin(mainKey("0x1", [regLine("ProxyServer", "REG_SZ", "secret:secret@secret.test:8443")]), connections("03")),
    await readSystemProxy({ platform: "darwin", env: {}, run: async () => { throw new Error("secret.test:8443"); } }),
  ];
  for (const r of results) {
    assert.doesNotMatch(JSON.stringify(r), secret);
    assert.doesNotMatch(inspect(r, { showHidden: true, depth: null }), secret);
  }
  assert.equal(systemProxyConfig({ status: "configured", reason: null }), null, "手工拼的对象取不到设置");
});
