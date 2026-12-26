// 读当前用户的系统静态代理（ADR-0008 第 3 条，ACC-net-route-05）。只读，不判断该走哪条线路。
//
// 四种结果分开返回，因为只有最后一种允许用系统网络：
//   failed（没读成，reason 说明为什么）/ empty（命令成功但什么都没给）/ configured（配了东西）/ none（明确没有代理）
//
// 返回对象里没有代理地址、账号密码和 PAC 地址，打印和序列化都看不到。选路要用的原始值放在 WeakMap 里，
// 只有 systemProxyConfig() 取得到，不要把它的返回写进日志、事件或响应。

import { execFile } from "node:child_process";
import { win32 } from "node:path";

export const SYSTEM_READ_TIMEOUT_MS = 5000;

const INTERNET_SETTINGS = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";

const configs = new WeakMap();

/** 只给 network-route.mjs 用：取出 configured 结果里的原始设置；不是本模块给出的对象返回 null。 */
export const systemProxyConfig = (result) => configs.get(result) ?? null;

function result(status, reason = null, config = {}) {
  const out = Object.freeze({ status, reason });
  configs.set(out, config);
  return out;
}

/** 内部用：带着 reason 中断解析。不带原文，免得把地址带出去。 */
class ReadProblem extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}
const malformed = () => new ReadProblem("malformed");

/** 默认的命令执行方式。signal 中止时强制结束子进程。 */
export function runCommand(file, args, { signal } = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { signal, killSignal: "SIGKILL", windowsHide: true, encoding: "utf8" }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stderr }));
      else resolve(stdout);
    });
  });
}

/**
 * 读系统代理。从不抛错：读不成也是一种结果。
 * run(file, args, { signal }) 返回 stdout；clock 要有 setTimeout / clearTimeout。
 */
export async function readSystemProxy({
  platform = process.platform,
  env = process.env,
  run = runCommand,
  clock = globalThis,
  timeoutMs = SYSTEM_READ_TIMEOUT_MS,
} = {}) {
  const read = { darwin: readMac, win32: readWindows }[platform];
  if (!read) return result("failed", "unsupported_platform");

  const ctl = new AbortController();
  let timer;
  const expired = new Promise((_, reject) => {
    timer = clock.setTimeout(() => {
      reject(new ReadProblem("timeout"));
      ctl.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([read((file, args) => run(file, args, { signal: ctl.signal }), env), expired]);
  } catch (err) {
    return result("failed", failureReason(err));
  } finally {
    clock.clearTimeout(timer);
  }
}

function failureReason(err) {
  if (err instanceof ReadProblem) return err.reason;
  if (err?.code === "EACCES" || err?.code === "EPERM") return "permission_denied";
  // reg.exe 没有权限和键不存在都是退出码 1，只能看文字；认不出来就是 command_failed，同样不可用。
  if (/access is denied|permission denied|not permitted|拒绝访问/i.test(String(err?.stderr ?? ""))) return "permission_denied";
  return "command_failed";
}

function finish(config) {
  const { https, other, socks, pac, autoDetect } = config;
  const any = https != null || other || socks != null || pac || autoDetect;
  return any ? result("configured", null, config) : result("none");
}

// ---------------------------------------------------------------- macOS：scutil --proxy

async function readMac(run) {
  const text = await run("/usr/sbin/scutil", ["--proxy"]);
  if (!String(text ?? "").trim()) return result("empty", "empty");
  const dict = parseScutil(String(text));
  // 断网时 scutil 给一个空字典：没有任何设置可看，不等于用户没配代理。
  if (Object.keys(dict).length === 0) return result("empty", "empty");

  // 从没配过代理的机器没有 *Enable 键，只有例外名单之类；按系统约定，没有这个键就是没启用。
  const enabled = (key) => {
    const v = dict[key] ?? "0";
    if (v !== "0" && v !== "1") throw malformed();
    return v === "1";
  };
  const endpoint = (kind) => {
    if (!enabled(`${kind}Enable`)) return null;
    const host = dict[`${kind}Proxy`];
    const port = dict[`${kind}Port`];
    // scutil 单独报告端口。缺失或损坏时按地址无效处理，避免 URL 解析补上默认端口。
    if (typeof host !== "string" || !host || typeof port !== "string" || !/^\d+$/.test(port)) return "";
    const user = dict[`${kind}User`] ? "user@" : ""; // 只标记「有账号」，不带原值
    return `${user}${host.includes(":") && !/[[/@]/.test(host) ? `[${host}]` : host}:${port}`;
  };
  const list = dict.ExceptionsList ?? [];
  if (!Array.isArray(list) || list.some((x) => typeof x !== "string")) throw malformed();
  return finish({
    https: endpoint("HTTPS"),
    other: enabled("HTTPEnable") || enabled("FTPEnable"), // 配了代理，但管不到 HTTPS
    socks: endpoint("SOCKS"),
    pac: enabled("ProxyAutoConfigEnable"),
    autoDetect: enabled("ProxyAutoDiscoveryEnable"),
    bypass: [...list, ...(enabled("ExcludeSimpleHostnames") ? ["<local>"] : [])],
  });
}

/** scutil 的字典文本 → 对象。括号不配对、有认不出的行，都算损坏。 */
function parseScutil(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let i = 0;
  if (lines[i++] !== "<dictionary> {") throw malformed();
  const block = (isArray) => {
    const out = isArray ? [] : Object.create(null);
    for (;;) {
      if (i >= lines.length) throw malformed();
      const line = lines[i++];
      if (line === "}") return out;
      const m = /^(\S+) :(?: (.*))?$/.exec(line);
      if (!m) throw malformed();
      const raw = m[2] ?? "";
      const value = raw === "<dictionary> {" ? block(false) : raw === "<array> {" ? block(true) : raw;
      if (isArray) out.push(value);
      else out[m[1]] = value;
    }
  };
  const dict = block(false);
  if (i !== lines.length) throw malformed();
  return dict;
}

// ---------------------------------------------------------------- Windows：注册表

async function readWindows(run, env) {
  const reg = win32.join(env.SystemRoot || env.SYSTEMROOT || "C:\\Windows", "System32", "reg.exe");
  const main = await run(reg, ["query", INTERNET_SETTINGS]);
  if (!String(main ?? "").trim()) return result("empty", "empty");
  const values = parseReg(String(main));

  // 「自动检测」只记在这段二进制里：第 8 字节是标志位，2 = 静态代理，4 = PAC，8 = 自动检测。
  const extra = await run(reg, ["query", `${INTERNET_SETTINGS}\\Connections`, "/v", "DefaultConnectionSettings"]);
  if (!String(extra ?? "").trim()) return result("empty", "empty");
  const blob = parseReg(String(extra)).get("defaultconnectionsettings");
  if (!/^(?:[0-9a-f]{2}){12,}$/i.test(blob ?? "")) throw malformed();
  const flags = parseInt(blob.slice(16, 18), 16);

  const enable = /^0x([01])$/.exec(values.get("proxyenable") ?? "");
  if (!enable) throw malformed();
  const isStatic = enable[1] === "1";
  // 两处记录说法不一，不知道系统实际按哪个走。
  if (isStatic !== Boolean(flags & 2)) throw new ReadProblem("inconsistent");

  return finish({
    ...(isStatic ? parseProxyServer(values.get("proxyserver") ?? "") : {}),
    pac: Boolean(flags & 4) || Boolean(values.get("autoconfigurl")),
    autoDetect: Boolean(flags & 8),
    bypass: (values.get("proxyoverride") ?? "").split(/[;\s]+/).filter(Boolean),
  });
}

/** reg query 的输出 → Map（名字转小写）。没有键名那一行就算损坏。 */
function parseReg(text) {
  const lines = text.split(/\r?\n/);
  if (!lines.some((l) => /^HKEY_CURRENT_USER\\/i.test(l))) throw malformed();
  const out = new Map();
  for (const line of lines) {
    const m = /^ {4}(.+?) {4}(REG_[A-Z_]+)(?: {4}(.*))?$/.exec(line);
    if (m) out.set(m[1].toLowerCase(), (m[3] ?? "").trim());
  }
  return out;
}

/** `host:port` 对所有协议生效；`http=…;https=…;socks=…` 分协议。 */
function parseProxyServer(raw) {
  const items = raw.split(/[;\s]+/).filter(Boolean);
  if (items.length === 1 && !items[0].includes("=")) return { https: items[0] };
  const seen = {};
  for (const item of items) {
    const m = /^(https?|socks|ftp)=(.*)$/i.exec(item);
    const key = m?.[1].toLowerCase();
    if (!m || key in seen) return { https: "" }; // 写法认不出或重复：选路时按地址无效处理
    seen[key] = m[2];
  }
  if (!items.length) return { https: "" };
  return { https: seen.https, socks: seen.socks, other: "http" in seen || "ftp" in seen };
}
