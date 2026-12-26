// 选线路（ADR-0008 第 2 至 5、8、9 条）。纯计算：不读设置、不碰网络。
//
// 输入代理变量、readSystemProxy() 的结果和平台的已知主机，得出三种结果之一：
//   direct（直连）/ proxy（走代理）/ unavailable（不可用，code 是 route_unknown，不许发请求）
// 平台接口都是 https，所以只看对 https 生效的设置。拿不准的一律不可用，不替用户选。
//
// 线路对象是冻结的，之后改环境变量或系统设置都不影响它。对象上只有 kind、source、protocol、reason、
// code、fingerprint；代理地址放在 WeakMap 里，只有 routeProxy() 取得到，只给传输层用。

import { createHmac } from "node:crypto";
import net from "node:net";
import { systemProxyConfig } from "./system-proxy.mjs";

/** 不可用的原因 → 给人看的话。都不含地址。 */
export const ROUTE_REASONS = {
  domestic_proxy_system: "HIFABU_DOMESTIC_PROXY=system 与国内固定直连冲突",
  system_not_read: "还没有读系统代理设置",
  timeout: "读系统代理设置超时",
  permission_denied: "没有权限读系统代理设置",
  command_failed: "读系统代理设置失败",
  malformed: "系统代理设置的内容损坏，认不出来",
  inconsistent: "系统代理设置的两处记录不一致",
  unsupported_platform: "这个系统上还不支持读代理设置",
  empty: "系统代理设置读出来是空的，不能确定有没有代理",
  pac: "系统用的是自动配置脚本（PAC），暂不支持",
  static_and_pac: "系统同时开了静态代理和自动配置脚本（PAC），不能确定用哪个",
  auto_detect: "系统开了自动检测代理，不能确定有没有用到代理",
  static_and_auto_detect: "系统同时开了静态代理和自动检测，不能确定用哪个",
  socks: "代理是 SOCKS，暂不支持",
  credentials: "代理地址带账号密码，暂不支持",
  invalid_address: "代理地址无效",
  https_not_covered: "只给 HTTP 等协议配了代理，没有给 HTTPS 配",
  bypass_unsupported: "例外名单里有认不出的写法",
  case_conflict: "同一个代理变量的大写和小写取值不同",
  proxy_conflict: "代理变量和系统设置里的代理不同",
  bypass_conflict: "代理变量和系统设置的例外名单对平台主机的结论不同",
  bypass_partial: "例外名单只命中了平台的一部分主机",
};

const secrets = new WeakMap();

/** 只给 network-transport.mjs 用：{ protocol, host, port }，直连时为 null。不要写进日志、事件或响应。 */
export const routeProxy = (route) => secrets.get(route)?.proxy ?? null;

/** 是不是 core 选出的固定线路。手工拼的对象不算，传输层不认。 */
export const isRoute = (route) => secrets.has(route);

class Unusable extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

/** 国内固定直连。系统代理和常规代理变量不参与选路。 */
export function resolveDomesticRoute({ env, salt }) {
  if (!env || typeof env !== "object") throw new TypeError("resolveDomesticRoute 要传 env");
  validateSalt(salt, "resolveDomesticRoute");
  if (env.HIFABU_DOMESTIC_PROXY === "system") return unavailable("env", "domestic_proxy_system");
  return usable({ kind: "direct", source: null, reason: "domestic_direct", proxy: null, rules: [], salt });
}

function validateSalt(salt, caller) {
  if (!(typeof salt === "string" || salt instanceof Uint8Array) || salt.length < 16) throw new TypeError(`${caller} 要传至少 16 字节的 salt`);
}

/**
 * 选一次线路。
 *   env      代理变量所在的对象（后台进程的环境）
 *   system   readSystemProxy() 的返回
 *   hosts    平台的已知主机：`host`、`host:port`、`[v6]:port`，不写端口就是 443
 *   salt     本机随机盐，由调用方保管
 *   autoDetectUnused  调用方已经查明当前执行方式没有用到自动发现的代理时才传 true
 */
export function resolveRoute({ env, system, hosts, salt, autoDetectUnused = false }) {
  if (!env || typeof env !== "object") throw new TypeError("resolveRoute 要传 env");
  validateSalt(salt, "resolveRoute");
  if (!Array.isArray(hosts) || hosts.length === 0) throw new TypeError("resolveRoute 要传平台的已知主机");
  const targets = hosts.map(parseTarget);

  const found = {};
  for (const [source, read] of [["env", () => fromEnv(env)], ["system", () => fromSystem(system, autoDetectUnused)]]) {
    try {
      found[source] = read();
    } catch (err) {
      if (!(err instanceof Unusable)) throw err;
      return unavailable(source, err.reason);
    }
  }

  const active = Object.entries(found).filter(([, setting]) => setting);
  if (active.length === 0) return usable({ kind: "direct", source: null, reason: "no_proxy", proxy: null, rules: [], salt });

  const source = active.length === 2 ? "both" : active[0][0];
  const [first, second] = active.map(([, setting]) => setting);
  if (second && proxyKey(first.proxy) !== proxyKey(second.proxy)) return unavailable(source, "proxy_conflict");

  const rules = active.map(([, setting]) => setting.bypass);
  const verdicts = targets.map((target) => verdict(rules, target));
  if (verdicts.includes(null)) return unavailable(source, "bypass_conflict");
  if (new Set(verdicts).size > 1) return unavailable(source, "bypass_partial");
  return verdicts[0]
    ? usable({ kind: "direct", source, reason: "all_hosts_bypassed", proxy: null, rules, salt })
    : usable({ kind: "proxy", source, reason: "static_proxy", proxy: first.proxy, rules, salt });
}

/** 这个地址能不能用已固定的线路。平台中途返回的新主机要先过这一关。 */
export function routeAllows(route, url) {
  const secret = secrets.get(route);
  if (!secret || route.kind === "unavailable") return false;
  if (secret.rules.length === 0) return true; // 固定线路没有例外名单可冲突
  const u = new URL(url);
  return verdict(secret.rules, { host: cleanHost(u.hostname), port: u.port || "443" }) === (route.kind === "direct");
}

function unavailable(source, reason) {
  const route = Object.freeze({ kind: "unavailable", source, protocol: null, reason, code: "route_unknown", fingerprint: null });
  secrets.set(route, { proxy: null, rules: [] });
  return route;
}

function usable({ kind, source, reason, proxy, rules, salt }) {
  // 指纹只看实际走法：同一个代理不论来自哪里、怎么写，指纹都一样。
  const fingerprint = createHmac("sha256", salt).update(proxy ? `proxy ${proxyKey(proxy)}` : "direct").digest("hex");
  const route = Object.freeze({ kind, source, protocol: proxy?.protocol ?? null, reason, code: null, fingerprint });
  secrets.set(route, { proxy, rules });
  return route;
}

// ---------------------------------------------------------------- 两处来源 → null（明确没有代理）或 { proxy, bypass }

function fromEnv(env) {
  const pick = (name, same) => {
    const upper = env[name] || "";
    const lower = env[name.toLowerCase()] || "";
    if (upper && lower && !same(upper, lower)) throw new Unusable("case_conflict");
    return upper || lower;
  };
  const https = pick("HTTPS_PROXY", sameAddress);
  const http = pick("HTTP_PROXY", sameAddress);
  const all = pick("ALL_PROXY", sameAddress);
  const noProxy = pick("NO_PROXY", (a, b) => listKey(a) === listKey(b));

  const raw = https || all;
  if (!raw) {
    if (http) throw new Unusable("https_not_covered");
    return null;
  }
  return { proxy: parseProxy(raw), bypass: splitList(noProxy).map(envRule) };
}

function fromSystem(system, autoDetectUnused) {
  if (system?.status === "failed" || system?.status === "empty") throw new Unusable(system.reason in ROUTE_REASONS ? system.reason : "command_failed");
  const config = systemProxyConfig(system);
  if (!config) throw new Unusable("system_not_read");
  if (system.status === "none") return null;

  const isStatic = config.https != null || config.socks != null || Boolean(config.other);
  if (config.pac) throw new Unusable(isStatic ? "static_and_pac" : "pac");
  if (config.autoDetect && !autoDetectUnused) throw new Unusable(isStatic ? "static_and_auto_detect" : "auto_detect");
  if (!isStatic) return null;
  if (config.https == null) throw new Unusable(config.socks != null ? "socks" : "https_not_covered");
  return { proxy: parseProxy(config.https), bypass: config.bypass.map(systemRule) };
}

// ---------------------------------------------------------------- 代理地址

function parseProxy(raw) {
  const text = raw.trim();
  let u;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
  } catch {
    throw new Unusable("invalid_address");
  }
  if (/^socks/.test(u.protocol)) throw new Unusable("socks");
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Unusable("invalid_address");
  if (u.username || u.password) throw new Unusable("credentials");
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  if (!u.hostname || port === "0" || u.pathname !== "/" || u.search || u.hash) throw new Unusable("invalid_address");
  return Object.freeze({ protocol: u.protocol.slice(0, -1), host: cleanHost(u.hostname), port: Number(port) });
}

const proxyKey = (p) => JSON.stringify([p.protocol, p.host, p.port]);

function sameAddress(a, b) {
  if (a === b) return true;
  try {
    return proxyKey(parseProxy(a)) === proxyKey(parseProxy(b));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- 主机和例外名单

/** URL 里的主机名 → 小写、不带方括号和末尾的点。 */
const cleanHost = (hostname) => hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");

function parseTarget(raw) {
  let u;
  try {
    u = new URL(`https://${raw}`);
  } catch {
    u = null;
  }
  if (!u?.hostname || u.username || u.pathname !== "/" || u.search || u.hash) throw new TypeError("平台的已知主机写法无效");
  return { host: cleanHost(u.hostname), port: u.port || "443" };
}

const splitList = (raw) => raw.split(/[,\s]+/).filter(Boolean);
const listKey = (raw) => JSON.stringify([...new Set(splitList(raw.toLowerCase()))].sort());

/** 各份名单对一个主机的结论：都命中 true，都没命中 false，说法不一 null。 */
function verdict(rules, target) {
  const hits = new Set(rules.map((list) => list.some((rule) => rule(target))));
  return hits.size === 1 ? [...hits][0] : null;
}

/**
 * NO_PROXY 的一项 → 判断函数。和现有 proxy.mjs 一致：`example.com`、`.example.com`、`*.example.com`
 * 都命中它自己和所有子域。
 */
function envRule(item) {
  return rule(item, (pattern) => {
    const base = pattern.replace(/^\*?\./, "");
    if (!base || base.includes("*")) throw new Unusable("bypass_unsupported");
    return (host) => host === base || host.endsWith(`.${base}`);
  });
}

/** 系统例外名单的一项。`example.com` 只命中自己，子域要写 `*.example.com`；`<local>` 是不带点的主机名。 */
function systemRule(item) {
  if (item.toLowerCase() === "<local>") return ({ host }) => !host.includes(".") && !net.isIP(host);
  const scheme = /^([a-z]+):\/\//i.exec(item);
  if (scheme && scheme[1].toLowerCase() !== "https") {
    if (scheme[1].toLowerCase() === "http") return () => false; // 只管 http，和这里无关
    throw new Unusable("bypass_unsupported");
  }
  return rule(item.slice(scheme?.[0].length ?? 0), (pattern) => {
    const glob = pattern.startsWith(".") ? `*${pattern}` : pattern;
    const re = new RegExp(`^${glob.split("*").map((s) => s.replaceAll(".", "\\.")).join(".*")}$`);
    return (host) => re.test(host);
  });
}

function rule(raw, byName) {
  const item = raw.toLowerCase();
  if (item === "*") return () => true;

  const cidr = /^\[?([0-9a-f:.]+)\]?\/(\d{1,3})$/.exec(item);
  if (cidr) return cidrRule(cidr[1], Number(cidr[2]));

  // 裸 IPv6 里的冒号不是端口分隔符。
  const m = net.isIPv6(item) ? [null, item, undefined] : /^(\[[^\]]+\]|[^:[\]]+)(?::(\d+))?$/.exec(item);
  if (!m) throw new Unusable("bypass_unsupported");
  const port = m[2] === undefined ? null : String(Number(m[2]));
  const name = m[1].replace(/^\[|\]$/g, "");
  let matches;
  if (net.isIPv6(name)) {
    const canonical = cleanHost(new URL(`http://[${name}]/`).hostname);
    matches = (host) => host === canonical;
  } else {
    if (!/^[a-z0-9_*.-]+$/.test(name)) throw new Unusable("bypass_unsupported");
    matches = byName(name.replace(/(?<=.)\.$/, ""));
  }
  return (target) => (port === null || port === target.port) && matches(target.host);
}

/** 网段只比对写成 IP 的主机，不去解析域名。macOS 会把 169.254.0.0/16 写成 169.254/16。 */
function cidrRule(address, bits) {
  const v6 = address.includes(":");
  const full = v6 ? address : [...address.split("."), "0", "0", "0"].slice(0, 4).join(".");
  const block = new net.BlockList();
  try {
    block.addSubnet(full, bits, v6 ? "ipv6" : "ipv4");
  } catch {
    throw new Unusable("bypass_unsupported");
  }
  return ({ host }) => net.isIP(host) === (v6 ? 6 : 4) && block.check(host, v6 ? "ipv6" : "ipv4");
}
