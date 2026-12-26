// 自检报告（ARCHITECTURE §11）：回答「为什么发不出去」，每个红灯都带下一步。
//
// 逻辑放在 core、依赖从外面注入（浏览器探测、适配器列表），这样 CLI、控制台和测试
// 拿到的是同一份判断：不会出现「网页说没问题、命令行说有问题」。

import { existsSync } from "node:fs";
import { paths, getMeta, isInitialised, open } from "./index.mjs";
import { COPY_LIMITS, unverifiedCopyPlatforms } from "./store.mjs";
import { COVER_SPECS } from "./plan-rules.mjs";
import { coverPlatformLabel } from "./cover-selection.mjs";
import { componentBinary, componentUnavailable } from "./components.mjs";
import { readSystemProxy, systemProxyConfig } from "./system-proxy.mjs";
import { ROUTE_REASONS } from "./network-route.mjs";

/** 这些红灯不阻塞使用（还没配账号、还没配对通道），所以不算整体失败。 */
export const OPTIONAL_CHECKS = ["copy_limits", "cover_specs", "adapters", "channel_feishu", "browser_profile", "accounts", "daemon", "account_probe", "proxy", "biliup"];

export const NETWORK_LABELS = Object.freeze({
  youtube: "YouTube 官方接口",
  tiktokApi: "TikTok 官方接口",
  overseasBrowser: "海外浏览器",
  domesticBrowser: "国内浏览器",
  domesticNode: "B 站 Node 请求",
  biliup: "biliup",
});

const line = (source, protocol, available, reason) => ({ source, protocol, available, reason });
const unknown = (source, reason, protocol = null) => line(source, protocol, null, reason);

function proxyEndpoint(raw, defaultPort = 80) {
  const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
  const port = Number(url.port || (url.protocol === "https:" ? 443 : defaultPort));
  if (!url.hostname || port === 0) throw new Error("代理地址无效");
  // Legacy CONNECT decodes these fields before dialing. Never return either one.
  decodeURIComponent(url.username);
  decodeURIComponent(url.password);
  return { scheme: url.protocol.slice(0, -1), host: url.hostname, port };
}

const direct = (source, reason) => line(source, "直连", true, reason);

function officialRoute({ proxyFor, targets }, { env, nodeEnvProxy, includeAddresses }) {
  try {
    const destinations = targets().map((target) => new URL(target));
    if (destinations.some(({ protocol }) => protocol !== "https:")) {
      return { route: unknown("后台环境", "官方接口设有非 HTTPS 目标，线路未知") };
    }
    const selected = destinations.map((target) => proxyFor(target, env));
    if (selected.every((proxy) => !proxy)) {
      if (nodeEnvProxy) return { route: unknown("Node fetch", "启用了 Node 环境代理，fetch 的线路未知") };
      const bypassed = destinations.some((target) => proxyFor(target, { ...env, NO_PROXY: "", no_proxy: "" }));
      return { route: direct("后台环境", bypassed ? "已知接口目标均被 NO_PROXY 绕过" : "没有对已知 HTTPS 接口生效的代理变量") };
    }
    if (selected.some((proxy) => !proxy)) {
      return { route: unknown("后台环境", "NO_PROXY 只绕过部分已知接口目标，线路按目标变化") };
    }
    const { scheme, host, port } = proxyEndpoint(selected[0]);
    if (scheme !== "http" && scheme !== "https") {
      return { route: line("后台环境", scheme.startsWith("socks") ? "SOCKS" : null, false, "官方接口只支持 HTTP / HTTPS CONNECT 代理") };
    }
    const variable = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"].find((key) => env[key]);
    return {
      route: line("后台环境", `${scheme.toUpperCase()} CONNECT`, true, `已知接口目标使用 ${variable}，上传服务返回的新目标会重新选路`),
      ...(includeAddresses ? { address: { host, port } } : {}),
    };
  } catch {
    return { route: line("后台环境", null, false, "官方接口目标或代理地址无法解析") };
  }
}

function browserRoute(system, includeAddresses) {
  if (system?.status === "none") return { route: direct("系统设置", "系统未启用代理") };
  const config = systemProxyConfig(system);
  if (!config || system.status !== "configured") {
    return { route: unknown("系统设置", ROUTE_REASONS[system?.reason] ?? "读不到系统代理设置") };
  }
  if (config.pac) return { route: unknown("系统设置", "浏览器跟随 PAC，实际线路未知", "PAC") };
  if (config.autoDetect) return { route: unknown("系统设置", "系统启用了自动检测代理，浏览器实际线路未知") };
  const socks = config.https == null && config.socks != null;
  const raw = config.https ?? config.socks;
  if (raw == null) return { route: unknown("系统设置", "只读到其他协议的静态代理，浏览器 HTTPS 线路未知") };
  try {
    const { scheme, host, port } = proxyEndpoint(raw, socks ? 1080 : 80);
    if (!["http", "https", "socks", "socks4", "socks5"].includes(scheme)) {
      return { route: unknown("系统设置", "浏览器静态代理的协议未知") };
    }
    const protocol = socks || scheme.startsWith("socks") ? "SOCKS" : `${scheme.toUpperCase()} CONNECT`;
    const reason = config.bypass.length ? "浏览器跟随系统静态代理和例外名单，按目标选路" : "浏览器跟随系统静态代理";
    return {
      route: line("系统设置", protocol, true, reason),
      ...(includeAddresses ? { address: { host, port } } : {}),
    };
  } catch {
    return { route: line("系统设置", null, false, "系统静态代理地址无法解析") };
  }
}

/** 在发布机后台执行。只在已授权的本机请求中构造 addresses，不放入公开报告。 */
export async function readNetworkDoctor({
  official,
  env = process.env,
  nodeEnvProxy = env.NODE_USE_ENV_PROXY === "1" || /(?:^|\s)--use-env-proxy(?:\s|$)/.test(env.NODE_OPTIONS ?? "") || process.execArgv.includes("--use-env-proxy"),
  readSystem = readSystemProxy,
  includeAddresses = false,
} = {}) {
  const system = await readSystem({ env });
  const browser = browserRoute(system, includeAddresses);
  const useSystem = env.HIFABU_DOMESTIC_PROXY === "system";
  const routes = {
    overseasBrowser: browser,
    domesticBrowser: useSystem
      ? { ...browser, route: { ...browser.route, reason: `HIFABU_DOMESTIC_PROXY=system 排障例外：${browser.route.reason}` } }
      : { route: direct("浏览器启动参数", "国内浏览器固定直连") },
    domesticNode: { route: nodeEnvProxy
      ? unknown("Node fetch", "启用了 Node 环境代理，B 站 Node 请求的线路未知")
      : direct("Node fetch", "B 站 Node 请求使用默认 fetch") },
    biliup: { route: unknown("biliup 进程", "继承后台环境，实际选路由 biliup 决定") },
  };
  for (const key of ["youtube", "tiktokApi"]) {
    const info = routes[key] = officialRoute(official[key], { env, nodeEnvProxy, includeAddresses });
    if (system?.status === "configured" && info.route.protocol === "直连") {
      info.route.reason += "。提醒：系统启用了代理，官方接口仍预计直连";
    }
  }
  const network = Object.fromEntries(Object.keys(NETWORK_LABELS).map((key) => [key, routes[key].route]));
  if (!includeAddresses) return { network };
  const addresses = Object.fromEntries(Object.keys(NETWORK_LABELS).filter((key) => routes[key].address).map((key) => [key, routes[key].address]));
  return { network, addresses };
}

export function doctorReport({
  browserReady = () => "未接入浏览器驱动",
  browser = {},
  daemonAddress,
  adapters = [],
  adapterErrors = [],
  now = Date.now(),
  network = null,
} = {}) {
  const checks = [];
  const add = (id, ok, detail, next) => checks.push({ id, ok, detail, ...(next ? { next } : {}) });

  const [major, minor] = process.versions.node.split(".").map(Number);
  const nodeOk = major > 22 || (major === 22 && minor >= 13);
  add("node", nodeOk, `v${process.versions.node}${nodeOk ? "" : "（需要 ≥22.13，node:sqlite 的 .get() 修复）"}`, nodeOk ? null : "升级 Node 到 22.13 以上");

  const p = paths();
  const initialised = isInitialised();
  add("config_dir", existsSync(p.config), p.config, existsSync(p.config) ? null : "运行 vk init");
  add("database", initialised, initialised ? p.db : "还没有初始化", initialised ? null : "运行 vk init");
  add("schema_version", getMeta("schema_version") === "1", getMeta("schema_version") ?? "（无）", initialised ? null : "运行 vk init");

  network ??= Object.fromEntries(Object.keys(NETWORK_LABELS).map((key) => [
    key, unknown(null, "无法从发布机后台获取线路判定"),
  ]));
  const networkDetail = Object.entries(NETWORK_LABELS).map(([key, label]) => {
    const { source, protocol, available, reason } = network[key];
    return `${label}：${source ?? "来源未知"}，${protocol ?? "协议未知"}，${available == null ? "未知" : available ? "配置可用" : "配置不可用"}（${reason}）`;
  });
  const routes = Object.values(network);
  add("proxy", routes.some((route) => route.available === true) && routes.every((route) => route.available !== false),
    `配置与预期走法（未验证出口）。${networkDetail.join("；")}`);

  const chrome = browserReady();
  add("chrome", chrome === null, chrome ?? "已找到 Chrome", chrome);
  const biliupUnavailable = componentUnavailable("biliup");
  const biliup = biliupUnavailable ? null : componentBinary("biliup");
  add("biliup", Boolean(biliup), biliupUnavailable ?? biliup ?? "未找到 B 站投稿组件 biliup",
    biliup || biliupUnavailable ? null : "将 biliup 加入 PATH，或设置 HIFABU_BILIUP_BIN 指向它");
  const profile = browser.profile ?? null;
  const port = browser.port ?? null;
  add(
    "browser_profile",
    Boolean(profile) && existsSync(profile),
    profile ? `${profile}${port ? `（CDP :${port}）` : ""}` : "没有浏览器 profile 路径",
    profile && existsSync(profile) ? null : "首次扫码登录时会自动创建",
  );
  const address = daemonAddress === undefined && existsSync(p.socket) ? p.socket : daemonAddress;
  const ipcKind = process.platform === "win32" ? "Windows 命名管道" : "unix socket";
  add("daemon", Boolean(address), address ? `${ipcKind} ${address}` : "守护进程没在跑",
    address ? null : "vk serve --detach（写命令会自动拉起）");

  let counts = { accounts: 0, expiring: 0, stuck: 0 };
  if (initialised) {
    const conn = open({ readonly: true });
    counts.accounts = conn.prepare("SELECT COUNT(*) n FROM account WHERE removed_at IS NULL").get().n;
    counts.expiring = conn
      .prepare("SELECT COUNT(*) n FROM account WHERE state IN ('expiring','expired') AND removed_at IS NULL")
      .get().n;
    counts.stuck = conn.prepare("SELECT COUNT(*) n FROM run WHERE state='running' AND lease_until < ?").get(now).n;
  }
  add("accounts", counts.accounts > 0, `${counts.accounts} 个账号`, counts.accounts ? null : "vk account add <platform> --name 主号");
  add("account_health", counts.expiring === 0, counts.expiring ? `${counts.expiring} 个账号需要重新登录` : "全部正常", counts.expiring ? "vk account reauth <id>" : null);
  add("queue", counts.stuck === 0, counts.stuck ? `${counts.stuck} 个任务租约过期` : "没有卡住的任务", counts.stuck ? "重启守护进程（任务会自动重排）" : null);

  const platforms = adapters.map((a) => a.platform);
  add(
    "adapters",
    platforms.length > 0 && adapterErrors.length === 0,
    platforms.length ? `${platforms.join(", ")}${adapterErrors.length ? `（${adapterErrors.length} 个加载失败）` : ""}` : "尚未接入任何平台适配器",
    platforms.length ? null : "按 docs/adapter-contract.md 实现第一个适配器",
  );

  // 没有 check() 的适配器只能靠发布/采集失败发现失效——产品承诺的一部分，要显式说出来。
  const passiveOnly = adapters.filter((a) => typeof a.adapter?.check !== "function").map((a) => a.platform);
  if (platforms.length) {
    add(
      "account_probe",
      passiveOnly.length === 0,
      passiveOnly.length ? `${passiveOnly.join("、")} 只能被动发现失效` : "所有适配器都能主动探测登录态",
      passiveOnly.length ? "给这些适配器补 check()；在此之前账号失效只会在发布/采集时暴露" : null,
    );
  }

  // 平台文案限制表里标了「未核实」的平台不校验（ACC-v2-copy-01）：列出来，别让人以为它们被校验过。
  const unverified = unverifiedCopyPlatforms();
  add(
    "copy_limits",
    unverified.length === 0,
    unverified.length ? `${unverified.map((p) => COPY_LIMITS[p].label).join("、")} 的文案限制未核实，入库时不校验长度` : `${Object.keys(COPY_LIMITS).length} 个平台的文案限制都已核实`,
    unverified.length ? "查到官方数字后补进 packages/core/src/store.mjs 的 COPY_LIMITS" : null,
  );
  const uncheckedCovers = Object.keys(COVER_SPECS).filter((platform) => !COVER_SPECS[platform].verified);
  add("cover_specs", uncheckedCovers.length === 0,
    uncheckedCovers.length ? `${uncheckedCovers.map(coverPlatformLabel).join("、")}的封面规格未核实` : "平台封面规格均已核实");

  const larkUnavailable = componentUnavailable("lark-cli");
  const feishu = !larkUnavailable && initialised && open({ readonly: true }).prepare("SELECT COUNT(*) n FROM channel_binding WHERE channel='feishu'").get().n > 0;
  add("channel_feishu", feishu, larkUnavailable ?? (feishu ? "已配对" : "未配对"),
    feishu || larkUnavailable ? null : "vk channel bind feishu");

  const passed = checks.filter((c) => c.ok).length;
  return {
    ok: checks.every((c) => c.ok || OPTIONAL_CHECKS.includes(c.id)),
    passed,
    total: checks.length,
    checks,
    network,
  };
}
