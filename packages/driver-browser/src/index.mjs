// Chrome CDP 驱动：共享基础设施，不是某个适配器的内部实现。
//
// ported from trustbridge/videos/factory/publishers/browser.mjs（生产验证过的版本）。
// 它固化的规则不是风格问题，见 docs/adapter-contract.md §3：
//   · 复用持久化 profile（登录态、扩展、语言都在里面）
//   · 后台窗口的定时器不许被节流，否则上传/发布会卡死
//   · 点击必须用真实鼠标事件（有些站点忽略 element.click()）
//   · 量坐标之前先 scrollIntoView({behavior:'instant'})（平滑滚动会让坐标错位）
//
// 与最初单例版本的区别（D3/D8）：矩阵运营不能串号，所以一个账号 = 一个 Chrome 实例 =
// 一个 profile = 一个端口；池上限默认 4，超出的排队。同账号的串行由 core 的 lane 负责，
// 驱动只保证「绝不为同一账号开第二个实例」，不做业务加锁。
// 兼容壳 PROFILE / PORT / openTab() 固定走 default 账号，旧调用方一行都不用改。

import { readEnv } from "../../core/src/env.mjs";
import { AdapterError } from "../../core/src/errors.mjs";
import { spawn, execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";

export const DEFAULT_ACCOUNT = "default";
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DEFAULT_CDP_PORT = 9333;
const PORT_TOP = 65000;
const PORT_PROBE_LIMIT = 64;
const PORT_PROBE_BLOCK = 16;
const PORT_PROBE_STRIDE = 512;
// Fetch rejects these ports even when Chrome can bind them.
// https://fetch.spec.whatwg.org/#port-blocking (only ports above 1023)
const FETCH_BLOCKED_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

/** 旧的固定端口仍是默认账号的端口；其余账号从它后面按摘要分配。 */
function resolveBasePort() {
  const raw = Number(readEnv("HIFABU_CDP_PORT") ?? DEFAULT_CDP_PORT);
  return Number.isInteger(raw) && raw >= 1024 && raw <= 64000 ? raw : DEFAULT_CDP_PORT;
}

const BASE_PORT = resolveBasePort();

/** 同时最多几个 Chrome 实例。产品上限 4（BLUEPRINT §2.10），环境变量只能调小。 */
export const MAX_POOL = 4;

/**
 * 池上限解析成纯函数，方便单测；非法值（0、负数、小数、非数字）回落到 4 而不是抛错——
 * 配置坏了也不该让守护进程起不来。超过产品上限时按上限截断。
 */
export function poolLimit(raw = readEnv("HIFABU_BROWSER_POOL")) {
  if (raw === undefined || raw === null || raw === "") return MAX_POOL;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return MAX_POOL;
  return Math.min(n, MAX_POOL);
}

export const POOL_LIMIT = poolLimit();

// ------------------------------------------------------------------ 路径与端口

function stateRoot() {
  // 与 core.paths() 的 state 目录保持一致；驱动不 import core，避免基础包反向依赖。
  return join(readEnv("HIFABU_HOME") ?? homedir(), ".local", "state", "versekit");
}

function browserRoot() {
  return join(stateRoot(), "browser");
}

function evidenceRoot() {
  return join(stateRoot(), "evidence");
}

/**
 * accountId 会变成目录名，所以必须是「单个路径片段」：路径分隔符、穿越、NUL 一律拒绝。
 * 不做 trim：'acc' 与 ' acc' 是两个账号，静默改名会把两个账号的登录态混在一起。
 */
function requireAccountId(accountId) {
  if (typeof accountId !== "string") throw new TypeError("accountId 必须是字符串（账号 id）");
  if (!accountId.trim()) throw new TypeError("accountId 不能为空");
  if (accountId.length > 128) throw new TypeError("accountId 太长（最多 128 字符）");
  if (accountId === "." || accountId === ".." || /[/\\\0]/.test(accountId)) {
    throw new TypeError(`accountId 里不能有路径分隔符或 ..：${accountId}`);
  }
  return accountId;
}

/** state/browser/<accountId>/：每个账号一份 profile，绝不复用别的账号。 */
export function accountProfile(accountId) {
  const id = requireAccountId(accountId);
  // 兼容旧配置：单例时代指向哪，default 账号就继续用哪。
  const configured = id === DEFAULT_ACCOUNT ? readEnv("HIFABU_CHROME_PROFILE") : undefined;
  if (configured) return resolve(configured);
  const root = browserRoot();
  const profile = resolve(join(root, id));
  if (!profile.startsWith(resolve(root) + sep)) throw new TypeError(`accountId 越出了 profile 目录：${accountId}`);
  return profile;
}

/**
 * 端口由 accountId 的 SHA-256 摘要决定：同账号每次相同，不依赖启动顺序或进程内状态。
 * 哈希理论上可能撞车，所以真正启动时还会用 profile 里的标记文件核对归属；被别的账号占了
 * 就顺延探测，宁可用另一个端口，也绝不连到别人的实例上（串号比端口漂移严重得多）。
 */
export function accountPort(accountId) {
  const id = requireAccountId(accountId);
  if (id === DEFAULT_ACCOUNT) return BASE_PORT;
  const digest = createHash("sha256").update(id).digest();
  const offset = digest.readUInt32BE(0) % (PORT_TOP - BASE_PORT);
  return BASE_PORT + 1 + offset;
}

/** 兼容单例时代的导出：现在指向 default 账号。 */
export const PROFILE = accountProfile(DEFAULT_ACCOUNT);
export const PORT = accountPort(DEFAULT_ACCOUNT);

// ------------------------------------------------------------------ Chrome 进程

const CHROME_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

const isWindows = process.platform === "win32";
function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function findChrome() {
  const candidates = isWindows
    ? [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA]
      .filter(Boolean).map((dir) => join(dir, "Google", "Chrome", "Application", "chrome.exe"))
    : CHROME_CANDIDATES;
  return candidates.find(isFile) ?? null;
}

function configuredChrome() {
  const configured = readEnv("HIFABU_CHROME_BIN");
  return configured ? (isFile(configured) ? configured : null) : findChrome();
}

/** null = 可用；否则一句人能照着做的话（这句会直接出现在 UI 上）。 */
export function browserReady() {
  if (configuredChrome()) return null;
  const configured = readEnv("HIFABU_CHROME_BIN");
  if (configured) return `HIFABU_CHROME_BIN 不是可用文件：${configured}`;
  return "没有找到 Chrome/Chromium：装一个，或设置 HIFABU_CHROME_BIN 指向它";
}

// Chrome's reduced desktop UA uses a fixed token for each OS, even on ARM.
const reducedPlatform = new Map([
  ["win32", "Windows NT 10.0; Win64; x64"],
  ["darwin", "Macintosh; Intel Mac OS X 10_15_7"],
  ["linux", "X11; Linux x86_64"],
]);

const chromeVersions = new Map();
const execFileAsync = promisify(execFile);
const linuxVersionOptions = { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" };

function installationVersion(chrome, platform) {
  if (!chrome) throw new Error(browserReady() ?? "没有可用的 Chrome");
  const os = reducedPlatform.get(platform);
  if (!os) throw new Error(`不支持的系统 ${platform}`);
  const path = resolve(chrome);
  const target = realpathSync(path);
  const info = platform === "darwin" ? join(dirname(target), "..", "Info.plist") : null;
  const key = JSON.stringify([platform, path]);
  const files = info ? [target, info] : [target];
  const signature = JSON.stringify(files.map((file) => {
    const { size, mtimeMs } = statSync(file);
    return [file, size, mtimeMs];
  }));
  const cached = chromeVersions.get(key);
  if (cached?.signature === signature) return cached;
  const entry = { signature, os, info };
  chromeVersions.set(key, entry);
  return entry;
}

function cacheUserAgent(entry, version) {
  const major = /^(?:(?:Google Chrome(?: for Testing)?|Chromium) )?([1-9]\d*)\.\d+\.\d+\.\d+(?=\s|$)/.exec(version.trim())?.[1];
  if (!major) throw new Error("安装文件没有返回有效的 Chrome 版本号");
  entry.userAgent = `Mozilla/5.0 (${entry.os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  return entry.userAgent;
}

function versionUnavailable(cause) {
  const error = new Error(`无法读取 Chrome 版本：${cause.message}`, { cause });
  error.code = "chrome_version_unavailable";
  console.error(`[${error.code}] ${error.message}`);
  return error;
}

/** Check installation metadata on each use so cached versions expire after an upgrade. */
export function chromeUserAgent({ chrome = configuredChrome(), platform = process.platform } = {}) {
  try {
    const entry = installationVersion(chrome, platform);
    if (entry.userAgent) return entry.userAgent;
    let version;
    if (platform === "win32") {
      // chrome.exe --version can open a window. Read the PE version resource instead.
      version = runPowerShell("[Diagnostics.FileVersionInfo]::GetVersionInfo($env:VK_CHROME_VERSION_PATH).ProductVersion", {
        ...process.env, VK_CHROME_VERSION_PATH: resolve(chrome),
      });
    } else if (platform === "darwin") {
      version = execFileSync("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", entry.info], processQueryOptions);
    } else {
      const read = () => execFileSync(chrome, ["--version"], { ...processQueryOptions, ...linuxVersionOptions });
      try {
        version = read();
      } catch (cause) {
        if (cause.code !== "ETIMEDOUT") throw cause;
        version = read();
      }
    }
    return cacheUserAgent(entry, version);
  } catch (cause) {
    throw versionUnavailable(cause);
  }
}

async function readLinuxLaunchVersion(chrome, entry) {
  const read = () => execFileAsync(chrome, ["--version"], linuxVersionOptions);
  let result;
  try {
    result = await read();
  } catch (cause) {
    if (!cause.killed || cause.signal !== linuxVersionOptions.killSignal) throw cause;
    try {
      result = await read();
    } catch (retryCause) {
      if (!retryCause.killed || retryCause.signal !== linuxVersionOptions.killSignal) throw retryCause;
      throw new Error(`执行 ${chrome} --version 超时（${linuxVersionOptions.timeout / 1000} 秒，已重试一次）`, { cause: retryCause });
    }
  }
  return cacheUserAgent(entry, result.stdout);
}

async function linuxLaunchUserAgent(chrome) {
  try {
    const entry = installationVersion(chrome, "linux");
    if (entry.userAgent) return entry.userAgent;
    // Concurrent account launches share one probe for the same installation.
    entry.pending ??= readLinuxLaunchVersion(chrome, entry).finally(() => { delete entry.pending; });
    return await entry.pending;
  } catch (cause) {
    throw versionUnavailable(cause);
  }
}

/**
 * 账号 Chrome 的启动参数。
 *
 * --use-mock-keychain：daemon 从后台会话（launchctl managername = Background）起来时，Chrome 读不到
 * 钥匙串里的 "Chrome Safe Storage"，cookie 无法加密就完全不写盘——一重启就掉线（#100）。
 * 用 mock keychain 让登录态不依赖钥匙串。HIFABU_CHROME_MOCK_KEYCHAIN=0 可关掉（只用于验证自检）。
 */
export function mockKeychainEnabled(env = process.env) {
  return readEnv("HIFABU_CHROME_MOCK_KEYCHAIN", env) !== "0";
}

function browserNetwork(requested) {
  return requested === "direct" && process.env.HIFABU_DOMESTIC_PROXY !== "system" ? "direct" : "system";
}

export function chromeArgs({ port, profile, headless = false, network, userAgent }, env = process.env) {
  // 只给 node --test 的测试入口注入坏代理等启动参数。
  const testRunner = process.env.NODE_TEST_CONTEXT === "child-v8" && process.argv[1]?.endsWith(".test.mjs");
  const testArgs = testRunner && env.HIFABU_TEST_CHROME_ARGS
    ? JSON.parse(env.HIFABU_TEST_CHROME_ARGS)
    : [];
  return [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    ...(network === "direct" ? ["--no-proxy-server"] : []),
    ...(mockKeychainEnabled(env) ? ["--use-mock-keychain"] : []),
    ...(headless
      ? [
          "--headless=new",
          "--disable-gpu",
          "--window-size=1600,1000",
          // 小红书会拦 HeadlessChrome。保留 Chrome 自己的低熵 Client Hints。
          ...(userAgent ? [`--user-agent=${userAgent}`, "--disable-features=UACHOverrideBlank"] : []),
          "--disable-blink-features=AutomationControlled",
        ]
      : []),
    // 后台窗口会被节流；不关掉这三个开关，上传到一半会停在原地。
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    ...testArgs,
  ];
}

/**
 * 自检：这台机器上、按当前配置起的账号 Chrome，登录 cookie 存得下来吗？
 * 返回 { ok, detail, next? }，detail 是人话。不起 Chrome，只看会不会踩 #100 的坑。
 */
export function cookiePersistenceCheck({ env = process.env, managername } = {}) {
  let session = managername;
  if (session === undefined) {
    if (process.platform !== "darwin") session = null;
    else {
      try {
        session = execFileSync("launchctl", ["managername"], { encoding: "utf8", timeout: 3000 }).trim();
      } catch {
        session = null;
      }
    }
  }
  if (mockKeychainEnabled(env)) {
    return { ok: true, detail: "登录会被保存（账号浏览器不依赖钥匙串）" };
  }
  if (session === "Background") {
    return {
      ok: false,
      detail: "登录不会被保存：当前是后台会话，Chrome 读不到钥匙串里的 Chrome Safe Storage，cookie 无法加密就不写盘，Chrome 一重启就掉线",
      next: "关掉 HIFABU_CHROME_MOCK_KEYCHAIN=0 的设置后重启服务",
    };
  }
  return { ok: true, detail: "登录会被保存（依赖系统钥匙串；已关闭 mock keychain）" };
}

const base = (port) => `http://127.0.0.1:${port}`;

async function probeVersion(port, expectedSocket = null) {
  try {
    const r = await fetch(`${base(port)}/json/version`, { signal: AbortSignal.timeout(1500) });
    if (r.ok && expectedSocket) {
      const { webSocketDebuggerUrl } = await r.json();
      return webSocketDebuggerUrl === expectedSocket ? "ok" : "occupied";
    }
    void r.body?.cancel().catch(() => {});
    return r.ok ? "ok" : "occupied";
  } catch {
    return "unreachable";
  }
}

const up = async (port) => (await probeVersion(port)) === "ok";

async function localBrowserDebuggerUrl(port) {
  const response = await fetch(`${base(port)}/json/version`, { signal: AbortSignal.timeout(1500), redirect: "error" });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Chrome 调试端口没有响应 CDP");
  }
  const { webSocketDebuggerUrl } = await response.json();
  if (typeof webSocketDebuggerUrl !== "string" ||
      !webSocketDebuggerUrl.startsWith(`ws://127.0.0.1:${port}/devtools/browser/`)) {
    throw new Error("Chrome 没有返回本机浏览器调试地址");
  }
  return webSocketDebuggerUrl;
}

const MARKER = ".vk-driver.json";

/** profile 里的归属标记：重启后靠它确认「这个端口上的 Chrome 是这个账号的」。 */
function readMarker(profile) {
  try {
    return JSON.parse(readFileSync(join(profile, MARKER), "utf8"));
  } catch {
    return null;
  }
}

function writeMarker(profile, data) {
  try {
    mkdirSync(profile, { recursive: true, mode: 0o700 });
    writeFileSync(join(profile, MARKER), JSON.stringify(data), { mode: 0o600 });
  } catch {
    /* 标记写不进去不影响启动；只是下次重启不会自动接管，宁可不接管也不能串号 */
  }
}

function removeMarker(profile) {
  try {
    rmSync(join(profile, MARKER), { force: true });
  } catch {
    /* best effort */
  }
}

const processQueryOptions = { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true };
const windowsTool = (...parts) => join(process.env.SystemRoot || "C:\\Windows", "System32", ...parts);

function runPowerShell(command, env = process.env) {
  return execFileSync(windowsTool("WindowsPowerShell", "v1.0", "powershell.exe"), [
    "-NoProfile", "-NonInteractive", "-Command",
    `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; ${command}`,
  ], { ...processQueryOptions, env }).trim();
}

function windowsProcesses() {
  const output = runPowerShell("Get-CimInstance Win32_Process | ForEach-Object { @($_.ProcessId, $_.ParentProcessId, $_.CreationDate.Ticks) -join ' ' }");
  return output.split(/\r?\n/).filter(Boolean).map((line) => {
    const [pid, parent, created] = line.trim().split(/\s+/);
    return { pid: Number(pid), parent: Number(parent), created };
  });
}

function windowsDescendants(pid) {
  const processes = windowsProcesses().filter((proc) => proc.created);
  const root = processes.find((proc) => proc.pid === Number(pid));
  if (!root) return [];
  const tree = new Map([[root.pid, root.created]]);
  for (const [parent, created] of tree) {
    for (const proc of processes) {
      // A process older than its reported parent predates reuse of that parent's PID.
      if (proc.parent === parent && !tree.has(proc.pid) && BigInt(proc.created) >= BigInt(created)) {
        tree.set(proc.pid, proc.created);
      }
    }
  }
  tree.delete(root.pid);
  return [...tree];
}

async function reapWindowsDescendants(descendants) {
  // Chrome normally closes its own children. Give them time to finish after the browser exits.
  const exited = await Promise.all(descendants.map(([pid]) => waitPidGone(pid, 2000)));
  if (exited.every(Boolean)) return;
  const current = new Map(windowsProcesses().map(({ pid, created }) => [pid, created]));
  const remaining = descendants.filter(([pid, created]) => current.get(pid) === created);
  for (const [pid] of remaining) killByPid(pid);
  const gone = await Promise.all(remaining.map(([pid]) => waitPidGone(pid, 2000)));
  if (gone.some((exited) => !exited)) throw new Error("Chrome 子进程未能关闭");
}

function chromeUserDataDirForPid(pid) {
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 1) return null;
  try {
    if (isWindows) {
      const cmd = runPowerShell(`(Get-CimInstance Win32_Process -Filter 'ProcessId = ${Number(pid)}').CommandLine`);
      return chromeSwitches(windowsCommandArgs(cmd)).get("user-data-dir") ?? null;
    }
    const cmd = execFileSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], processQueryOptions);
    return cmd.match(/--user-data-dir=(.*?)(?=\s--[a-z]|\s*$)/)?.[1].trim() ?? null;
  } catch {
    return null;
  }
}

// Win32_Process returns a raw command line. Backslashes only escape a following quote.
function windowsCommandArgs(command) {
  const args = [];
  let token = "";
  let started = false;
  let quoted = false;
  for (const match of command.matchAll(/(\\*)"|[ \t]+|[^" \t\\]+|\\+/g)) {
    const [part, slashes] = match;
    if (slashes !== undefined) {
      token += "\\".repeat(Math.floor(slashes.length / 2));
      if (slashes.length % 2) token += '"';
      else quoted = !quoted;
    } else if (!quoted && /^[ \t]/.test(part)) {
      if (started) args.push(token);
      token = "";
      started = false;
      continue;
    } else token += part;
    started = true;
  }
  if (quoted) throw new Error("无法读取 Chrome 启动参数");
  if (started) args.push(token);
  return args;
}

function chromeSwitches(args) {
  const switches = new Map();
  for (const arg of args.slice(1)) {
    if (arg === "--") break;
    const match = arg.match(/^(?:--?|\/)([\w-]+)(?:=(.*))?$/);
    if (match) switches.set(match[1].toLowerCase(), match[2] ?? "");
  }
  return switches;
}

function windowsLoopbackListeners() {
  const output = execFileSync(windowsTool("netstat.exe"), ["-ano", "-p", "TCP"], processQueryOptions);
  return output.split(/\r?\n/).flatMap((line) => {
    const [proto, local, peer, , pid] = line.trim().split(/\s+/);
    const port = local?.match(/^(?:127\.0\.0\.1|0\.0\.0\.0):(\d+)$/)?.[1];
    return proto === "TCP" && port && peer === "0.0.0.0:0" && /^\d+$/.test(pid ?? "") && Number(pid) > 1
      ? [{ port: Number(port), pid }] : [];
  });
}

function portListenerPids(port, family = "") {
  try {
    if (isWindows) {
      return [...new Set(windowsLoopbackListeners().filter((listener) => listener.port === Number(port)).map(({ pid }) => pid))];
    }
    return execFileSync("lsof", ["-nP", `-i${family}TCP:${Number(port)}`, "-sTCP:LISTEN", "-t"], processQueryOptions)
      .trim().split(/\s+/).filter(Boolean);
  } catch {
    return null;
  }
}

function chromeListenerOnPort(port) {
  const pids = portListenerPids(port, "4");
  if (pids?.length !== 1) return null;
  const [pid] = pids;
  const profile = chromeUserDataDirForPid(pid);
  return profile ? { pid: Number(pid), profile } : null;
}

/** 这个端口上监听的进程实际用的 `--user-data-dir`。查不出来按归属不明处理。 */
export function chromeUserDataDirOnPort(port) {
  return chromeListenerOnPort(port)?.profile ?? null;
}

function samePath(a, b) {
  if (!a || !b) return false;
  const norm = (x) => {
    try {
      return realpathSync(x);
    } catch {
      return resolve(x);
    }
  };
  const left = norm(a), right = norm(b);
  return isWindows ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/** 端口上的 Chrome 确实在用这个账号自己的 profile。 */
function portBelongsToProfile(port, profile) {
  return samePath(chromeUserDataDirOnPort(port), profile);
}

function browserWindowOpen() {
  const error = new Error("这个账号的浏览器窗口还开着，请关掉它再试");
  error.code = "browser_window_open";
  return error;
}

function profileHasBrowser(profile) {
  try {
    const pid = readlinkSync(join(profile, "SingletonLock")).match(/-(\d+)$/)?.[1];
    return pid && samePath(chromeUserDataDirForPid(pid), profile);
  } catch {
    return false;
  }
}

function browserNetworkFromSwitches(switches) {
  if ([...switches.keys()].some((name) => name.startsWith("proxy-"))) return null;
  if (!switches.has("no-proxy-server")) return "system";
  return switches.get("no-proxy-server") === "" ? "direct" : null;
}

async function recoverWindowsChrome(accountId, profile, chrome) {
  const fixture = process.env.NODE_TEST_CONTEXT && chrome.endsWith(".mjs");
  const names = new Set(["chrome.exe", "chromium.exe", basename(fixture ? process.execPath : chrome).toLowerCase()]);
  const filter = [...names].map((name) => `Name = '${name.replaceAll("'", "\\'")}'`).join(" OR ");
  let candidates;
  try {
    const output = runPowerShell(`Get-CimInstance Win32_Process -Filter '${filter.replaceAll("'", "''")}' | Select-Object ProcessId, Name, CommandLine | ConvertTo-Json -Compress`);
    candidates = (output ? [JSON.parse(output)].flat() : []).flatMap(({ ProcessId: pid, Name: name, CommandLine: cmd }) => {
      if (!cmd || !names.has(name.toLowerCase())) return [];
      const args = windowsCommandArgs(cmd);
      if (fixture && name.toLowerCase() === basename(process.execPath).toLowerCase() && !samePath(args[1], chrome)) return [];
      const switches = chromeSwitches(args);
      const dir = switches.get("user-data-dir");
      return dir && isAbsolute(dir) && resolve(dir).toLowerCase() === profile.toLowerCase() && !switches.has("type")
        ? [{ pid, switches }] : [];
    });
  } catch (cause) {
    throw new Error("无法核对这个账号的 Chrome 窗口，请关掉它再试", { cause });
  }
  if (!candidates.length) return null;
  if (candidates.length !== 1) throw browserWindowOpen();
  const [{ pid, switches }] = candidates;
  const requestedPort = switches.get("remote-debugging-port");
  try {
    // Chrome writes the chosen port here when launched with --remote-debugging-port=0.
    const port = Number(requestedPort === "0"
      ? readFileSync(join(profile, "DevToolsActivePort"), "utf8").split(/\r?\n/, 1)[0]
      : requestedPort);
    if (Number.isInteger(port) && port > 0 && port <= 65535 &&
        (!claimedPorts.has(port) || claimedPorts.get(port) === accountId)) {
      await localBrowserDebuggerUrl(port);
      const listener = chromeListenerOnPort(port);
      if (listener?.pid === pid && samePath(listener.profile, profile)) {
        return { port, pid, headless: switches.has("headless"), network: browserNetworkFromSwitches(switches) };
      }
    }
  } catch {
    // A missing or unresponsive CDP endpoint leaves the existing window in the user's hands.
  }
  throw browserWindowOpen();
}

// 账号 → 实例；端口 → 账号；正在启动的账号 → 启动任务（同账号并发只起一次）。
const instances = new Map();
const claimedPorts = new Map();
const starting = new Map();
const closing = new Map();

let activeInstances = 0;
const slotWaiters = [];
let shuttingDown = false;

function checkNotShuttingDown() {
  if (shuttingDown) throw new Error("服务正在关闭，不能启动 Chrome");
}

/** 池满时在这里排号；接到下一个空位才继续，不抛「池满」错误。 */
function acquireSlot(signal, onOpenStage) {
  signal?.throwIfAborted();
  if (activeInstances < POOL_LIMIT) {
    activeInstances += 1;
    return Promise.resolve();
  }
  onOpenStage?.("queue");
  return new Promise((resolve, reject) => {
    const detach = () => signal?.removeEventListener("abort", cancel);
    const waiter = {
      resolve() { detach(); resolve(); },
      reject(error) { detach(); reject(error); },
    };
    function cancel() {
      const index = slotWaiters.indexOf(waiter);
      if (index !== -1) slotWaiters.splice(index, 1);
      waiter.reject(signal.reason);
    }
    slotWaiters.push(waiter);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}

function releaseSlot() {
  const next = slotWaiters.shift();
  if (next) {
    // 空位直接交给排队者，activeInstances 保持不变（名额已转移）。
    next.resolve();
    return;
  }
  activeInstances = Math.max(0, activeInstances - 1);
}

function forget(accountId) {
  const instance = instances.get(accountId);
  if (!instance) return null;
  instances.delete(accountId);
  if (instance.port && claimedPorts.get(instance.port) === accountId) claimedPorts.delete(instance.port);
  for (const tab of [...instance.tabs]) {
    try {
      tab.__dispose();
    } catch {
      /* 已经断开的 socket 不用再管 */
    }
  }
  clearTimeout(instance.idleTimer);
  instance.tabs.clear();
  if (instance.slotHeld) {
    instance.slotHeld = false;
    releaseSlot();
  }
  return instance;
}

function canBindPort(port) {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", (err) => {
      if (err.code === "EADDRINUSE" || err.code === "EACCES") resolve(false);
      else reject(err);
    });
    probe.listen({ port, host: "127.0.0.1", exclusive: true }, () => {
      probe.close((err) => (err ? reject(err) : resolve(true)));
    });
  });
}

function* candidatePorts(accountId) {
  const preferred = accountPort(accountId);
  const span = PORT_TOP - BASE_PORT + 1;
  for (let i = 0; i < PORT_PROBE_LIMIT; i++) {
    const offset = Math.floor(i / PORT_PROBE_BLOCK) * PORT_PROBE_STRIDE + i % PORT_PROBE_BLOCK;
    yield BASE_PORT + ((preferred - BASE_PORT + offset) % span);
  }
}

async function pickPort(accountId, candidates, deadline) {
  for (let next = candidates.next(); !next.done; next = candidates.next()) {
    if (Date.now() >= deadline) break;
    const port = next.value;
    if (FETCH_BLOCKED_PORTS.has(port) || claimedPorts.has(port)) continue;
    // 先用内核判定能否绑定，避免在每个被保留或被其他服务占用的端口上等待 HTTP 超时。
    if ((await canBindPort(port)) && !claimedPorts.has(port)) {
      claimedPorts.set(port, accountId);
      return port;
    }
  }
  throw new Error(`账号 ${accountId} 没有可用端口（首选 ${accountPort(accountId)}，最多探测 ${PORT_PROBE_LIMIT} 个）`);
}

async function markedChrome(accountId, profile) {
  const marker = readMarker(profile);
  const port = Number(marker?.port);
  if (marker?.accountId !== accountId || !Number.isInteger(port) || port < 1 || port > 65535 || claimedPorts.has(port)) return null;
  if (!(await up(port))) return null;
  const listener = chromeListenerOnPort(port);
  if (!listener || !samePath(listener.profile, profile)) return null;
  return { port, pid: listener.pid, headless: marker.headless === true, network: marker.network ?? "system" };
}

async function startChrome({ accountId, chrome, port, profile, headless, network, deadline, userAgent, signal }) {
  checkNotShuttingDown();
  signal?.throwIfAborted();
  const fixture = process.env.NODE_TEST_CONTEXT && chrome?.endsWith(".mjs");
  const args = chromeArgs({ port, profile, headless, network, userAgent });
  // Windows cannot execute the test fixture's Node shebang directly.
  const nodeFixture = isWindows && fixture;
  const child = spawn(nodeFixture ? process.execPath : chrome, nodeFixture ? [chrome, ...args] : args, {
    // Chrome's GUI executable already has no console. Keep sign-in windows visible.
    detached: true, windowsHide: headless || Boolean(nodeFixture), stdio: ["ignore", "ignore", "pipe"],
  });
  child.unref();
  child.stderr.unref();
  child.stderr.setEncoding("utf8");
  let startupLog = "";
  let listeningSocket = null;
  let bindFailed = false;
  child.stderr.on("data", (chunk) => {
    if (listeningSocket || bindFailed) return;
    startupLog = (startupLog + chunk).slice(-4096);
    listeningSocket = startupLog.match(/DevTools listening on (ws:\/\/\S+)\s/)?.[1] ?? null;
    // IPv4 绑定失败时，Chrome 也可能只监听 ::1，而驱动只走 127.0.0.1。
    bindFailed = listeningSocket
      ? !listeningSocket.startsWith(`ws://127.0.0.1:${port}/`)
      : startupLog.includes("Cannot start http server for devtools");
  });
  let spawnError;
  child.once("error", (err) => { spawnError = err; });
  child.once("exit", () => {
    if (instances.get(accountId)?.child === child) forget(accountId);
  });

  let ready = false;
  try {
    do {
      checkNotShuttingDown();
      signal?.throwIfAborted();
      if (spawnError) throw new Error(`Chrome 启动失败：${spawnError.message}`);
      const expectedSocket = listeningSocket;
      const status = await probeVersion(port, expectedSocket);
      signal?.throwIfAborted();
      if (isWindows && child.exitCode === 0) {
        const recovered = await recoverWindowsChrome(accountId, profile, chrome);
        if (recovered) return { recovered };
      }
      if (bindFailed || status === "occupied") return null;
      if (status === "ok") {
        // canBindPort 放掉探测 socket 后，其他进程可能先绑定。确认回答 CDP 的是刚启动的进程。
        // Chrome 自报的浏览器目标已由 probeVersion 核对；无日志的可执行文件则查监听 PID。
        const pids = expectedSocket ? [] : portListenerPids(port, "4") ?? [];
        if (pids.some((pid) => pid !== String(child.pid))) return null;
        if (expectedSocket || pids.includes(String(child.pid))) {
          ready = true;
          return child;
        }
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        if (!(await canBindPort(port))) return null;
        if (child.exitCode === 21) throw browserWindowOpen();
        throw new Error(`Chrome 启动即退出（${child.exitCode ?? child.signalCode}），profile: ${profile}`);
      }
      if (Date.now() >= deadline) break;
      await sleep(500);
    } while (Date.now() < deadline);
    throw new Error(`Chrome 没有在端口 ${port} 上启动并通过归属检查（profile: ${profile}）`);
  } finally {
    if (!ready && child.pid && child.exitCode === null && child.signalCode === null) {
      // 端口可能属于另一个 profile。仅回收这次启动的进程。
      if (isWindows) killByPid(child.pid);
      else child.kill("SIGTERM");
      if (!(await waitPidGone(child.pid, 2e3))) {
        throw new Error(`Chrome 启动失败后未能退出（profile: ${profile}，PID ${child.pid}）`);
      }
      clearStaleSingleton(profile, child.pid);
    }
  }
}

function requireHeadlessLogin(instance, qrLogin) {
  if (!qrLogin || instance.headless) return;
  const error = new Error("登录窗口还开着，在窗口里扫，或关掉它再试");
  error.code = "login_window_open";
  throw error;
}

const blankPageUrl = /^(about:blank|chrome:\/\/newtab\/?)?$/;

async function closeStartupTabs(port, targets) {
  for (const { id } of targets) {
    await fetch(`${base(port)}/json/close/${id}`, { signal: AbortSignal.timeout(3000) }).catch(() => {});
  }
}

async function startInstance(accountId, { headless = false, background = false, network, qrLogin, preserveWindow, signal, onOpenStage } = {}) {
  const profile = accountProfile(accountId);
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  try {
    chmodSync(profile, 0o700);
  } catch {
    /* 非 POSIX 文件系统上尽力而为 */
  }

  await acquireSlot(signal, onOpenStage);
  const instance = { accountId, profile, port: null, pid: null, tabs: new Set(), slotHeld: true, headless, network };

  try {
    checkNotShuttingDown();
    signal?.throwIfAborted();
    onOpenStage?.("launch");
    let deadline = Date.now() + 30e3;
    const candidates = candidatePorts(accountId);
    let existing = await markedChrome(accountId, profile);
    let chrome;
    let userAgent;
    let adopted;
    for (;;) {
      signal?.throwIfAborted();
      if (existing && !claimedPorts.has(existing.port)) {
        requireHeadlessLogin(existing, qrLogin);
        if (existing.network !== network || (!headless && existing.headless)) {
          if (preserveWindow || signal) throw browserWindowOpen();
          await closeVerifiedBrowser(existing, profile);
          clearStaleSingleton(profile, existing.pid);
        } else {
          claimedPorts.set(existing.port, accountId);
          Object.assign(instance, existing);
          adopted = true;
          break;
        }
      }
      existing = null;
      if (preserveWindow && !isWindows && profileHasBrowser(profile)) throw browserWindowOpen();
      if (!chrome) {
        chrome = configuredChrome();
        const fixture = process.env.NODE_TEST_CONTEXT && chrome?.endsWith(".mjs");
        if (headless && !fixture) {
          const startedAt = Date.now();
          userAgent = process.platform === "linux" ? await linuxLaunchUserAgent(chrome) : chromeUserAgent({ chrome });
          deadline += Date.now() - startedAt;
        }
        if (!chrome) throw new Error(browserReady() ?? "没有可用的 Chrome");
      }
      const port = await pickPort(accountId, candidates, deadline);
      instance.port = port;
      const started = await startChrome({ accountId, chrome, port, profile, headless, network, deadline, userAgent, signal });
      if (!started || started.recovered) {
        claimedPorts.delete(port);
        instance.port = null;
        existing = started?.recovered;
        if (Date.now() >= deadline) throw new Error(`Chrome 启动期间调试端口持续被占用（profile: ${profile}）`);
        continue;
      }
      instance.child = started;
      instance.pid = started.pid;
      instance.openingSignal = signal;
      if (background) instance.idleLimit = 2 * 60e3;
      break;
    }
    writeMarker(profile, {
      accountId, port: instance.port, pid: instance.pid, startedAt: Date.now(),
      headless: instance.headless, network: instance.network,
    });

    if (!adopted && !signal?.aborted) {
      const { port } = instance;
      // Chrome 启动时会自带一个 about:blank 标签页；不清掉的话，每次自动化都会
      // 在用户屏幕上留一个空白窗口。
      try {
        const targets = await (await fetch(`${base(port)}/json/list`, { signal: AbortSignal.timeout(5000) })).json();
        if (isWindows && !headless) {
          // Windows 关掉最后一个可见标签会退出。只记录启动时的空白页；同账号并发开页共用一次清理。
          const blanks = targets.filter((t) => t.type === "page" && blankPageUrl.test(t.url ?? ""));
          let cleanup;
          if (blanks.length) instance.closeStartupTabs = () => cleanup ??= closeStartupTabs(port, blanks);
        } else {
          const blanks = targets.filter((t) => t.type === "page" && /about:blank|^$|chrome:\/\/newtab/.test(t.url));
          await closeStartupTabs(port, blanks);
        }
      } catch {
        /* 清不掉也不影响后续开 tab */
      }
    }

    instances.set(accountId, instance);
    if (adopted) scheduleIdleClose(instance);
    else if (signal?.aborted) scheduleIdleClose(instance, 0);
    return instance;
  } catch (err) {
    if (instance.slotHeld) {
      instance.slotHeld = false;
      releaseSlot();
    }
    if (instance.port && claimedPorts.get(instance.port) === accountId) claimedPorts.delete(instance.port);
    throw err;
  }
}

async function ensureInstance(accountId, opts = {}) {
  const { signal, onOpenStage } = opts;
  signal?.throwIfAborted();
  checkNotShuttingDown();
  const shutdown = closing.get(accountId);
  if (shutdown) await shutdown;
  signal?.throwIfAborted();
  const pending = starting.get(accountId);
  if (pending) {
    onOpenStage?.(pending.stage);
    if (onOpenStage) pending.listeners.add(onOpenStage);
    const detach = () => pending.listeners.delete(onOpenStage);
    signal?.addEventListener("abort", detach, { once: true });
    let instance;
    try {
      instance = await pending.task;
    } catch (error) {
      if (pending.signal?.aborted && !signal?.aborted) return ensureInstance(accountId, opts);
      throw error;
    } finally {
      detach();
      signal?.removeEventListener("abort", detach);
    }
    signal?.throwIfAborted();
    requireHeadlessLogin(instance, opts.qrLogin);
    if (instance.network !== opts.network || (opts.headless === false && instance.headless)) return ensureInstance(accountId, opts);
    return instance;
  }
  const live = instances.get(accountId);
  if (live) {
    // 想看得见（headless:false）却只有一个无头实例时，必须换：否则用户点了
    // 「打开登录窗口」，屏幕上什么都不会出现。
    const wantsVisible = opts.headless === false;
    if (opts.qrLogin && !live.headless) {
      const ready = await up(live.port);
      if (closing.has(accountId) || instances.get(accountId) !== live) return ensureInstance(accountId, opts);
      if (ready || portBelongsToProfile(live.port, live.profile)) requireHeadlessLogin(live, opts.qrLogin);
      forget(accountId);
      return ensureInstance(accountId, opts);
    }
    if ((wantsVisible && live.headless) || live.network !== opts.network) {
      const inUse = live.tabs.size || live.openingTabs;
      if (opts.preserveWindow || (signal && (inUse || !live.headless || !live.child))) {
        if (inUse) throw browserWindowOpen();
        const ready = await up(live.port);
        if (closing.has(accountId) || instances.get(accountId) !== live) return ensureInstance(accountId, opts);
        if (ready || portBelongsToProfile(live.port, live.profile)) throw browserWindowOpen();
        forget(accountId);
      } else {
        await closeAccount(accountId);
      }
      return ensureInstance(accountId, opts);
    } else {
      const ready = await up(live.port);
      checkNotShuttingDown();
      if (closing.has(accountId) || instances.get(accountId) !== live) return ensureInstance(accountId, opts);
      // 短暂探测超时不能当作退出，否则会主动断开这个 profile 仍在用的 tab。
      if (ready || (live.child ? live.child.exitCode === null && live.child.signalCode === null : portBelongsToProfile(live.port, live.profile))) {
        return live;
      }
      forget(accountId);
    }
  }
  checkNotShuttingDown();
  signal?.throwIfAborted();
  const startup = { signal, stage: "launch", listeners: new Set() };
  startup.task = startInstance(accountId, {
    ...opts,
    onOpenStage(stage) {
      startup.stage = stage;
      onOpenStage?.(stage);
      for (const listener of startup.listeners) listener(stage);
    },
  }).finally(() => starting.delete(accountId));
  starting.set(accountId, startup);
  return startup.task;
}

async function browserSocket(port) {
  const webSocketDebuggerUrl = await localBrowserDebuggerUrl(port);
  const ws = new WebSocket(webSocketDebuggerUrl);
  try {
    await new Promise((resolveOpen, rejectOpen) => {
      const failed = () => rejectOpen(new Error("连不上 Chrome 浏览器目标"));
      const timer = setTimeout(failed, 5000);
      timer.unref?.();
      ws.onopen = () => {
        clearTimeout(timer);
        resolveOpen();
      };
      ws.onerror = ws.onclose = () => {
        clearTimeout(timer);
        failed();
      };
    });
    return ws;
  } catch (err) {
    ws.close();
    throw err;
  }
}

async function closeVerifiedBrowser({ port, pid }, profile) {
  await closeBrowser(port, pid, () => {
    const listener = chromeListenerOnPort(port);
    return listener?.pid === pid && samePath(listener.profile, profile);
  });
}

async function closeBrowser(port, pid, verify, child) {
  const hasPid = Number.isInteger(Number(pid)) && Number(pid) > 1;
  const waitForExit = (timeout) => hasPid ? waitPidGone(pid, timeout) : waitDown(port, timeout);
  const descendants = isWindows && hasPid ? windowsDescendants(pid) : [];
  let ws;
  try {
    try {
      ws = await browserSocket(port);
      if (verify && !verify()) throw browserWindowOpen();
      if (child && (child.exitCode !== null || child.signalCode !== null ||
          portListenerPids(port, "4")?.join() !== String(pid))) throw browserWindowOpen();
      ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
    } catch (err) {
      if (verify) throw err;
      // Chrome 可能已在退出，仍等进程结束再决定要不要兜底。
    }

    // CDP 监听先关闭，Chrome 还可能在刷 cookie。以进程退出为准，再允许读盘或重开 profile。
    if (!(await waitForExit(15e3))) {
      if (verify) throw browserWindowOpen();
      if (!child || (child.exitCode === null && child.signalCode === null)) killByPid(pid);
      if (!(await waitForExit(2e3))) throw new Error(`Chrome 关闭超时（端口 ${port}，PID ${pid ?? "未知"}）`);
    }
    if (descendants.length) await reapWindowsDescendants(descendants);
  } finally {
    ws?.close();
  }
}

async function waitDown(port, timeout) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (!(await up(port))) return true;
    await sleep(200);
  }
  return !(await up(port));
}

function killByPid(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 1) return;
  try {
    if (isWindows) execFileSync(windowsTool("taskkill.exe"), ["/PID", String(n), "/T", "/F"], processQueryOptions);
    else process.kill(n, "SIGTERM");
  } catch {
    /* 已经退了 */
  }
}

async function waitPidGone(pid, timeout) {
  const end = Date.now() + timeout;
  for (;;) {
    try {
      process.kill(Number(pid), 0);
    } catch (err) {
      if (err.code === "ESRCH") return true;
      throw err;
    }
    if (Date.now() >= end) return false;
    await sleep(100);
  }
}

/**
 * Chrome 通过 Browser.close 退出后，SingletonLock 偶尔会留在 profile 里（Chrome 157 实测）。
 * 下一次用同一个 profile 启动会直接以退出码 21（PROFILE_IN_USE）死掉。只在进程退出后清理。
 */
function clearStaleSingleton(profile, pid) {
  if (!(Number.isInteger(Number(pid)) && Number(pid) > 1)) return;
  try {
    process.kill(Number(pid), 0);
    return; // 进程还在，锁不能动
  } catch (err) {
    if (err.code !== "ESRCH") return;
  }
  for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    rmSync(join(profile, name), { force: true });
  }
}

// ------------------------------------------------------------------ tab

/**
 * 没有标签页时不要立刻关浏览器：登录态要复用，适配器也可能马上再开一个 tab。
 * 空闲 10 分钟后再收，避免用户屏幕上堆一排空窗口。
 */
const DEFAULT_IDLE_CLOSE_MS = 10 * 60e3;

/** 空闲时限；HIFABU_BROWSER_IDLE_MS 可缩短（测试用），非法值回落默认。每次现读，方便测试改环境变量。 */
export function idleCloseMs(raw = readEnv("HIFABU_BROWSER_IDLE_MS")) {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_IDLE_CLOSE_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 10 ? n : DEFAULT_IDLE_CLOSE_MS;
}

/** 浏览器里有没有「用户在用」的页面：非空白的 page 标签。读不到按「有」处理——宁可不关。 */
async function hasUserPages(port) {
  try {
    const res = await fetch(`${base(port)}/json/list`, { signal: AbortSignal.timeout(3000) });
    const targets = await res.json();
    return targets.some((t) => t.type === "page" && !blankPageUrl.test(t.url ?? ""));
  } catch {
    return true;
  }
}

function scheduleIdleClose(instance, delay = Math.min(idleCloseMs(), instance.idleLimit ?? Infinity)) {
  if (instance.tabs.size || instance.openingTabs) return;
  clearTimeout(instance.idleTimer);
  const timer = setTimeout(async () => {
    const idle = () => instance.idleTimer === timer && !instance.tabs.size && !instance.openingTabs && instances.get(instance.accountId) === instance;
    if (!idle()) return;
    // 有头窗口里若还开着用户的页面（比如正在扫码的登录窗口），不强关，下个周期再看。
    if (!instance.headless && (await hasUserPages(instance.port))) {
      if (idle()) scheduleIdleClose(instance);
      return;
    }
    if (idle()) closeAccount(instance.accountId).catch(() => {});
  }, delay);
  instance.idleTimer = timer;
  instance.idleTimer.unref?.();
}

async function createBackgroundTarget(port) {
  const ws = await browserSocket(port);
  try {
    const { targetId } = await new Promise((resolveTarget, rejectTarget) => {
      const disconnect = () => rejectTarget(new Error("创建后台 tab 时 Chrome 连接已断开"));
      const timer = setTimeout(() => rejectTarget(new Error("创建后台 tab 超时")), 10e3);
      ws.onclose = ws.onerror = () => {
        clearTimeout(timer);
        disconnect();
      };
      ws.onmessage = ({ data }) => {
        const response = JSON.parse(data);
        if (response.id !== 1) return;
        clearTimeout(timer);
        if (response.error) rejectTarget(new Error(`创建后台 tab 失败：${response.error.message}`));
        else resolveTarget(response.result);
      };
      ws.send(JSON.stringify({ id: 1, method: "Target.createTarget", params: { url: "about:blank", background: true } }));
    });
    return { id: targetId, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${targetId}` };
  } finally {
    ws.close();
  }
}

async function createForegroundTarget(port) {
  let res;
  try {
    res = await fetch(`${base(port)}/json/new?${encodeURIComponent("about:blank")}`, {
      method: "PUT",
      signal: AbortSignal.timeout(10e3),
    });
  } catch (err) {
    throw new Error(`连不上端口 ${port} 的 Chrome：${err.message}`);
  }
  if (!res.ok) throw new Error(`开新 tab 失败：HTTP ${res.status}（端口 ${port}）`);
  return res.json();
}

const NETWORK_ERROR = /^net::ERR_(?:PROXY_\w+|TUNNEL_CONNECTION_FAILED|TIMED_OUT|CONNECTION_\w+|NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|ADDRESS_UNREACHABLE)$/;
const PROXY_ERROR = /^net::ERR_(?:PROXY_|TUNNEL_CONNECTION_FAILED$)/;

class NavigationDialogError extends AdapterError {
  constructor(message) {
    super("flaky_ui", `页面弹出了对话框：${message}`);
  }
}

async function newTab(instance, { background, platformLabel, onNote, signal }) {
  clearTimeout(instance.idleTimer);
  instance.idleTimer = null;
  const target = await (background ? createBackgroundTarget(instance.port) : createForegroundTarget(instance.port));
  const closeTarget = async () => {
    if (instances.get(instance.accountId) !== instance) return;
    await fetch(`${base(instance.port)}/json/close/${encodeURIComponent(target.id)}`, { signal: AbortSignal.timeout(5000) }).catch(() => {});
  };
  let ws;
  try {
    signal?.throwIfAborted();
    if (!target.webSocketDebuggerUrl) throw new Error(`Chrome 没有返回 tab 调试地址（端口 ${instance.port}）`);
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolveOpen, rejectOpen) => {
      const failed = () => finish(new Error("连不上 Chrome 调试端口"));
      const abort = () => finish(signal.reason);
      const timer = setTimeout(failed, 10e3);
      timer.unref?.();
      function finish(error) {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (error) rejectOpen(error);
        else resolveOpen();
      }
      ws.onopen = () => finish();
      ws.onerror = ws.onclose = failed;
      signal?.addEventListener("abort", abort, { once: true });
    });
  } catch (err) {
    ws?.close();
    await closeTarget();
    throw err;
  }

  let n = 0;
  let closed = false;
  let closingTarget;
  let openDialog = null;
  let dialogAcceptance;
  const pending = new Map();
  const listeners = new Set();

  const rejectPending = (reason) => {
    for (const [id, p] of pending) {
      pending.delete(id);
      p.reject(reason);
    }
  };

  ws.onmessage = (m) => {
    let d;
    try {
      d = JSON.parse(m.data);
    } catch {
      return;
    }
    if (d.id) {
      const p = pending.get(d.id);
      if (!p) return;
      pending.delete(d.id);
      d.error ? p.reject(new Error(`${p.method}: ${d.error.message}`)) : p.resolve(d.result);
      return;
    }
    if (d.method === "Page.javascriptDialogOpening") {
      openDialog = d.params;
      dialogAcceptance = undefined;
    }
    if (d.method === "Page.javascriptDialogClosed") openDialog = null;
    for (const fn of listeners) fn(d);
  };

  ws.onclose = () => {
    closed = true;
    rejectPending(new Error("tab 连接已断开"));
  };
  ws.onerror = () => {
    /* 具体错误由 onclose / 各次 send 的超时体现 */
  };

  const send = (method, params = {}, timeout = 60e3, sessionId) =>
    new Promise((resolveSend, rejectSend) => {
      if (closed) return rejectSend(new Error("tab 已关闭"));
      const id = ++n;
      const timer = setTimeout(() => {
        if (pending.delete(id)) rejectSend(new Error(`${method} 超时`));
      }, timeout);
      timer.unref?.();
      pending.set(id, {
        method,
        resolve: (value) => {
          clearTimeout(timer);
          resolveSend(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectSend(err);
        },
      });
      try {
        ws.send(JSON.stringify({ id, method, params, sessionId }));
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        rejectSend(err);
      }
    });

  function checkOpenDialog() {
    if (openDialog) throw new NavigationDialogError(openDialog.message);
  }

  async function navigateAndWait(method, params, url, { timeout = 30e3, waitUntil = "load", tolerateTimeout = false } = {}) {
    await send("Page.enable");
    checkOpenDialog();
    const loadedEvent = waitUntil === "domcontentloaded" ? "Page.domContentEventFired" : "Page.loadEventFired";
    const prefix = platformLabel ? `${platformLabel}：` : "";
    let domReady = false;
    const timeoutError = () => new AdapterError("network_unreachable", prefix + (domReady
      ? `等不到页面加载（${url}）`
      : `打不开 ${url}，网络不通或很慢`));
    const loaded = Promise.withResolvers();
    const interrupted = Promise.withResolvers();
    let accepted;
    const onNavigationEvent = ({ method, params }) => {
      if (method === "Page.domContentEventFired") domReady = true;
      if (method === loadedEvent) loaded.resolve();
      if (method !== "Page.javascriptDialogOpening") return;
      if (params.type !== "beforeunload") {
        interrupted.reject(new NavigationDialogError(params.message));
        return;
      }
      // Chrome 可能先等对话框处理完才回复导航命令。
      dialogAcceptance ??= send("Page.handleJavaScriptDialog", { accept: true }, timeout).catch((cause) => {
        throw new AdapterError("flaky_ui", "页面问是否离开，未能离开", { cause });
      }).then(() => {
        const note = "页面问是否离开，已离开";
        tab.notes.push(note);
        return tab.onNote?.(note);
      });
      accepted = dialogAcceptance;
      accepted.catch(interrupted.reject);
    };
    const timer = setTimeout(() => {
      if (waitUntil === "commit" || tolerateTimeout) loaded.resolve();
      else loaded.reject(timeoutError());
    }, timeout);
    timer.unref?.();
    listeners.add(onNavigationEvent);
    const command = send(method, params, tolerateTimeout ? undefined : timeout).then((res) => {
      const errorText = res?.errorText;
      if (!errorText) return;
      const detail = `${prefix}打不开 ${url}：${errorText}`;
      if (!NETWORK_ERROR.test(errorText)) throw new Error(detail);
      let hint = "";
      if (PROXY_ERROR.test(errorText)) {
        hint = instance.network === "direct"
          ? "。Hifabu 已让它直连，仍出现请更新到最新版"
          : "。请确认代理软件开着";
      }
      throw new AdapterError("network_unreachable", detail + hint);
    });
    try {
      await Promise.race([
        Promise.all([command, waitUntil === "commit" ? undefined : loaded.promise]).then(() => accepted),
        interrupted.promise,
      ]);
    } catch (err) {
      if (err.message === `${method} 超时`) throw timeoutError();
      throw err;
    } finally {
      clearTimeout(timer);
      listeners.delete(onNavigationEvent);
    }
  }

  async function evaluate(command, expression, contextId) {
    const r = await command("Runtime.evaluate", { expression, contextId, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }

  const tab = {
    accountId: instance.accountId,
    get closed() { return closed; },
    port: instance.port,
    notes: [],
    onNote,
    send,
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /**
     * 页面内求值。函数会被序列化后调用；字符串在没有参数时按表达式求值，
     * 这样 `tab.eval("location.href")` 与 `tab.eval(() => location.href)` 都成立。
     */
    async eval(fn, ...args) {
      const call = `(${fn})(...${JSON.stringify(args)})`;
      const expression = typeof fn === "string" && args.length === 0 ? fn : call;
      return evaluate(send, expression);
    },

    /** 在指定的顶层 iframe 内求值，包括 Chrome 放进独立进程的跨站 iframe。 */
    async evalFrame(selector, expression, { timeout = 5e3 } = {}) {
      const until = Date.now() + timeout;
      const command = (method, params, sessionId) => {
        const remaining = until - Date.now();
        if (remaining <= 0) throw new Error("读取 iframe 超时");
        return send(method, params, remaining, sessionId);
      };
      const { root } = await command("DOM.getDocument", { depth: 0 });
      const { nodeId } = await command("DOM.querySelector", { nodeId: root.nodeId, selector });
      if (!nodeId) return null;
      const { node } = await command("DOM.describeNode", { nodeId });
      if (node.nodeName !== "IFRAME" || !node.frameId) return null;
      if (node.contentDocument) {
        const { executionContextId } = await command("Page.createIsolatedWorld", { frameId: node.frameId, worldName: "hifabu-frame" });
        return evaluate(command, expression, executionContextId);
      }

      const { targetInfos } = await command("Target.getTargets", { filter: [{ type: "iframe" }] });
      if (!targetInfos.some(({ targetId }) => targetId === node.frameId)) return null;
      const { sessionId } = await command("Target.attachToTarget", { targetId: node.frameId, flatten: true });
      try {
        return await evaluate((method, params) => command(method, params, sessionId), expression);
      } finally {
        // Frame 可能刚好导航或被替换，Chrome 会自动清理旧目标。
        void send("Target.detachFromTarget", { sessionId }, 1e3).catch(() => {});
      }
    },

    /**
     * 轮询到真值为止。导航途中执行上下文会被销毁，单次求值报错不能当作「条件不成立又没
     * 有解释」，所以保留最后一次错误，超时时一起抛出来（规则 12：失败要能排障）。
     */
    async waitFor(fn, args = [], options = {}) {
      if (!Array.isArray(args)) {
        options = args ?? {};
        args = [];
      }
      const { timeout = 30e3, every = 500, what = "页面元素", beforePoll } = options;
      let end = Date.now() + timeout;
      let lastError = null;
      for (;;) {
        if (beforePoll) end += await beforePoll();
        try {
          const v = await tab.eval(fn, ...args);
          if (v) return v;
          lastError = null;
        } catch (err) {
          lastError = err;
        }
        if (Date.now() > end) {
          throw new Error(`等不到${what}${lastError ? `（最后一次错误：${lastError.message}）` : ""}`);
        }
        await sleep(every);
      }
    },

    /** 元素中心点（页面坐标 → 视口坐标），滚动必须是 instant，平滑滚动会让坐标错位。 */
    point(find, arg) {
      if (typeof find !== "function") throw new TypeError("point 需要查找函数");
      return tab.eval(
        `(() => { const e = (${String(find)})(${JSON.stringify(arg)}); if (!e) return null;
           e.scrollIntoView({ block: 'center', behavior: 'instant' });
           const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`,
      );
    },

    /** 真实鼠标：moved → pressed → released。element.click() 会被部分站点忽略。 */
    async click([x, y], { beforePress } = {}) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new TypeError("click 需要 [x, y] 两个数字坐标");
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await sleep(120);
      if (beforePress && await beforePress() === false) return false;
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
    },

    /**
     * 按文案点按钮。同一账号可能被平台切成中文或英文（规则 5），所以传数组、任一命中即可。
     * 找不到时把当前页面的候选文案一起抛出来——适配器挂了，人得知道当时按钮叫什么。
     *
     * opts: { selector?, timeout?, every?, contains?, what? }
     */
    async clickText(texts, options = {}) {
      const wanted = (Array.isArray(texts) ? texts : [texts]).filter((t) => typeof t === "string" && t.trim()).map((t) => t.trim());
      if (!wanted.length) throw new TypeError("clickText 需要至少一个非空文案（字符串或字符串数组）");
      const {
        selector = 'button, a, [role="button"], [role="tab"], [role="menuitem"], [role="option"], label, summary',
        timeout = 30e3,
        every = 500,
        contains = false,
        what = "按钮",
      } = options;

      const end = Date.now() + timeout;
      let candidates = [];
      let lastError = null;
      for (;;) {
        try {
          const found = await tab.eval(
            (sel, targets, useContains) => {
              const norm = (s) => (s || "").replace(/\s+/g, " ").trim().toLowerCase();
              const wanted = targets.map(norm);
              const seen = [];
              for (const el of document.querySelectorAll(sel)) {
                const text = norm(el.innerText || el.textContent);
                if (!text) continue;
                if (seen.length < 12 && !seen.includes(text)) seen.push(text.slice(0, 40));
                const hit = wanted.some((w) => (useContains ? text.includes(w) : text === w));
                if (!hit) continue;
                el.scrollIntoView({ block: "center", behavior: "instant" });
                const r = el.getBoundingClientRect();
                if (r.width < 1 || r.height < 1) continue;
                return { point: [r.x + r.width / 2, r.y + r.height / 2], text };
              }
              return { point: null, candidates: seen };
            },
            selector,
            wanted,
            contains,
          );
          if (found?.point) {
            await tab.click(found.point);
            return found.text;
          }
          candidates = found?.candidates ?? [];
          lastError = null;
        } catch (err) {
          lastError = err;
        }
        if (Date.now() > end) {
          const pageUrl = await tab.url().catch(() => "");
          const list = candidates.length ? candidates.join(" / ") : "（页面上没有可点的候选项）";
          throw new Error(
            `等不到${what}「${wanted.join(" / ")}」；候选：${list}${pageUrl ? `；当前页面：${pageUrl}` : ""}` +
              (lastError ? `（最后一次错误：${lastError.message}）` : ""),
          );
        }
        await sleep(every);
      }
    },

    type: (text) => send("Input.insertText", { text: String(text) }),

    /** 回车、Tab、Escape 都走这里；键码缺省时按常见键补齐，避免适配器各自记数字。 */
    async key(key, code = key, keyCode) {
      const codes = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39 };
      const vk = keyCode ?? codes[key] ?? 0;
      await send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: vk });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk });
    },

    /** Draft.js 在 macOS 上对合成 Cmd+A 不认，必须用 commands:['selectAll']。 */
    async selectAll() {
      await send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 4, commands: ["selectAll"] });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 4 });
    },

    /**
     * 清空富文本编辑器并断言（规则 7）。assertEmptyFn 返回 true 或空字符串表示已清空，
     * 非空字符串是残留文案，null / undefined 表示找不到编辑器，false 表示未清空但没有文案。
     * 断言在短轮询里重试，给 React 一点提交时间。
     */
    async clear(assertEmptyFn, { timeout = 2000, every = 100, args = [], what = "编辑器" } = {}) {
      if (assertEmptyFn !== undefined && typeof assertEmptyFn !== "function") throw new TypeError("clear 的断言必须是一个返回布尔值或文本的函数");
      await tab.selectAll();
      await tab.key("Backspace", "Backspace", 8);
      await sleep(120);
      if (!assertEmptyFn) return;
      const end = Date.now() + timeout;
      for (;;) {
        const last = await tab.eval(assertEmptyFn, ...args);
        if (last === true || last === "") return;
        if (Date.now() > end) {
          if (last == null) throw new Error(`找不到${what}`);
          if (typeof last !== "string") throw new Error(`清空失败：${what}未清空`);
          const shown = last.slice(0, 120).replace(/\p{Cf}/gu, (char) => {
            const hex = char.codePointAt(0).toString(16);
            return hex.length > 4 ? `\\u{${hex}}` : `\\u${hex.padStart(4, "0")}`;
          });
          throw new Error(`清空失败：${what}里还有内容「${shown}」`);
        }
        await sleep(every);
      }
    },

    /** 等文件控件出现再 setFileInputFiles；先校验文件存在，错误信息里带路径。 */
    async upload(selectorExpr, files, { beforePoll } = {}) {
      if (typeof selectorExpr !== "string" || !selectorExpr.trim()) throw new TypeError("upload 需要一个求值到文件控件的表达式");
      if (!Array.isArray(files) || !files.length) throw new TypeError("upload 需要至少一个文件路径");
      for (const file of files) {
        if (typeof file !== "string" || !isAbsolute(file)) throw new TypeError(`上传路径必须是绝对路径：${file}`);
        if (!existsSync(file)) throw new Error(`上传文件不存在：${file}`);
      }
      let end = Date.now() + 30e3;
      let objectId = null;
      await send("DOM.enable");
      while (!objectId && Date.now() < end) {
        if (beforePoll) end += await beforePoll();
        const r = await send("Runtime.evaluate", { expression: selectorExpr });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
        objectId = r.result.objectId ?? null;
        if (objectId && beforePoll) {
          const waited = await beforePoll();
          end += waited;
          if (waited) objectId = null; // resolve the file input again after the document may have changed
        }
        if (!objectId) await sleep(300);
      }
      if (!objectId) throw new Error("找不到上传控件（30 秒内没有出现）");
      await send("DOM.setFileInputFiles", { objectId, files });
    },

    /**
     * 点封闭 shadow root 里的按钮（小红书 xhs-publish-btn）：页面 JS 看不见，CDP pierce 能看见。
     * 文案同样接受数组（中英双匹配）；仍用真实鼠标点击。
     */
    async clickInShadow(host, text, { beforePress } = {}) {
      if (typeof host !== "string" || !host.trim()) throw new TypeError("clickInShadow 需要 host 标签名");
      const texts = (Array.isArray(text) ? text : [text]).filter((t) => typeof t === "string" && t.trim()).map((t) => t.trim());
      if (!texts.length) throw new TypeError("clickInShadow 需要按钮文案");
      await send("DOM.enable");
      const { root } = await send("DOM.getDocument", { depth: -1, pierce: true });
      const find = (node, pred) => {
        if (!node) return null;
        if (pred(node)) return node;
        for (const c of node.children ?? []) {
          const hit = find(c, pred);
          if (hit) return hit;
        }
        for (const s of node.shadowRoots ?? []) {
          const hit = find(s, pred);
          if (hit) return hit;
        }
        return null;
      };
      const textOf = (node) => {
        if (!node) return "";
        if (node.nodeType === 3) return node.nodeValue ?? "";
        return (node.children ?? []).map(textOf).join(" ");
      };
      const el = find(root, (n) => (n.nodeName || "").toUpperCase() === host.toUpperCase());
      if (!el) throw new Error(`找不到 <${host}>`);

      const wanted = new Set(texts.map((t) => t.toLowerCase()));
      const seen = [];
      const btn = find(el, (n) => {
        if ((n.nodeName || "").toUpperCase() !== "BUTTON") return false;
        const label = textOf(n).replace(/\s+/g, " ").trim();
        if (label && seen.length < 12) seen.push(label);
        return wanted.has(label.toLowerCase());
      });
      if (!btn) throw new Error(`<${host}> 里找不到「${texts.join(" / ")}」按钮；候选：${seen.join(" / ") || "（没有按钮）"}`);

      // 先把按钮滚进视口再量 quad；shadow 里没有页面级 API，只能对节点调用。
      try {
        const { object } = await send("DOM.resolveNode", { nodeId: btn.nodeId });
        if (object?.objectId) {
          await send("Runtime.callFunctionOn", {
            objectId: object.objectId,
            functionDeclaration: "function(){ this.scrollIntoView({ block: 'center', behavior: 'instant' }); }",
          });
          await sleep(100);
        }
      } catch {
        /* 节点不可解析时仍然尝试量 quad，失败会给出更具体的错误 */
      }
      const { quads } = await send("DOM.getContentQuads", { nodeId: btn.nodeId });
      if (!quads?.length) throw new Error(`<${host}> 的「${texts.join(" / ")}」按钮不可见`);
      const xs = [0, 2, 4, 6].map((i) => quads[0][i]);
      const ys = [1, 3, 5, 7].map((i) => quads[0][i]);
      return tab.click([(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2], { beforePress });
    },

    bringToFront: () => send("Page.bringToFront"),

    setPermission(origin, name, setting) {
      return send("Browser.setPermission", { origin, permission: { name }, setting });
    },

    // The observer can outlive a UI action and keep listening while the user acts in the tab.
    async observeJson(match, { includeStatus = false } = {}) {
      await send("Network.enable");
      const found = [];
      const requests = new Map();
      const inFlight = new Set();
      const ready = [];
      const matches = (url) => {
        match.lastIndex = 0; // 带 /g 的正则 test 有状态，先归零再匹配
        return match.test(url);
      };
      const onEvent = (d) => {
        if (d.method === "Network.requestWillBeSent") {
          const { requestId, request } = d.params;
          if (request.method === "POST" && matches(request.url)) inFlight.add(requestId);
        } else if (d.method === "Network.responseReceived") {
          const { requestId, response: { url, status } } = d.params;
          if (!matches(url)) return;
          const entry = includeStatus ? { url, status } : { url };
          if (includeStatus && status >= 400) found.push(entry);
          else requests.set(requestId, entry);
        } else if (d.method === "Network.loadingFinished" || d.method === "Network.loadingFailed") {
          const { requestId } = d.params;
          if (d.method === "Network.loadingFinished" && requests.has(requestId)) ready.push([requestId, requests.get(requestId)]);
          requests.delete(requestId);
          inFlight.delete(requestId);
        }
      };
      listeners.add(onEvent);
      return {
        get pending() { return inFlight.size > 0 || requests.size > 0 || ready.length > 0; },
        async read() {
          for (const [requestId, entry] of ready.splice(0)) {
            try {
              const r = await send("Network.getResponseBody", { requestId });
              const body = JSON.parse(r.base64Encoded ? Buffer.from(r.body, "base64").toString() : r.body);
              found.push({ ...entry, body });
            } catch {
              /* body 已被回收 / 不是 JSON；采集继续等待下一次响应或页面状态。 */
            }
          }
          return found;
        },
        close() { listeners.delete(onEvent); },
      };
    },

    /**
     * 读页面自己发出的 JSON 响应。match 对 URL 生效，includeStatus 也保留非 JSON 的 HTTP 失败。
     */
    async collectJson(match, run, { timeout = 45e3, until = null, includeStatus = false, signal } = {}) {
      signal?.throwIfAborted();
      const observer = await tab.observeJson(match, { includeStatus });
      try {
        await run();
        const end = Date.now() + timeout;
        for (;;) {
          signal?.throwIfAborted();
          const found = await observer.read();
          if (await until?.(found) || Date.now() >= end) return found;
          await sleep(Math.min(250, Math.max(0, end - Date.now())));
        }
      } finally {
        observer.close();
      }
    },

    /** 读某个域名下的 cookie。登录态判定不能只看页面文案：页面会重载、文案会变。 */
    async cookies(domain = null) {
      // 不 enable 的话 getCookies 会静默返回空数组——之前就是这样误判过登录态。
      await send("Network.enable");
      const res = await send("Network.getCookies", domain ? { urls: [domain] } : {});
      return (res?.cookies ?? []).map((c) => ({ name: c.name, domain: c.domain, value: c.value, expires: c.expires }));
    },

    /** 在当前账号的 profile 里清除本站及其子域的 cookie，包括登录接口专用路径。 */
    async clearSiteCookies(site) {
      const { cookies } = await send("Storage.getCookies");
      for (const { name, domain, path, partitionKey } of cookies) {
        const host = domain.replace(/^\./, "");
        if (host !== site && !host.endsWith(`.${site}`)) continue;
        await send("Network.deleteCookies", { name, domain, path, ...(partitionKey ? { partitionKey } : {}) });
      }
    },

    async screenshot({ clip, timeout } = {}) {
      const params = clip ? { clip: { ...clip, scale: 1 } } : {};
      return Buffer.from((await send("Page.captureScreenshot", params, timeout)).data, "base64");
    },

    /** 导航并等待 load 或 DOMContentLoaded。 */
    async goto(url, options = {}) {
      if (typeof url !== "string" || !url.trim()) throw new TypeError("goto 需要 URL 字符串");
      checkOpenDialog();

      // 只改 hash 的「导航」不会触发 load，等 load 会白等到超时。SPA 里这是常态。
      const [base, hash] = url.split("#");
      if (hash != null) {
        const current = await tab.eval("location.href").catch(() => "");
        if (current.split("#")[0] === base) {
          await tab.eval(`location.hash = ${JSON.stringify(`#${hash}`)}`);
          return;
        }
      }

      await navigateAndWait("Page.navigate", { url }, url, options);
    },

    /** 刷新也会离开当前文档，等候规则与 goto 相同。 */
    async reload(options) {
      checkOpenDialog();
      const { frameTree } = await send("Page.getFrameTree");
      await navigateAndWait("Page.reload", {}, frameTree.frame.url, options);
    },

    /** 当前地址；适配器用它判断是否被踢到 /login。 */
    async url() {
      return tab.eval("location.href");
    },

    /** 只关这个 tab，Chrome 实例和别的 tab 都不动。 */
    async close() {
      if (closingTarget) return closingTarget;
      closed = true;
      instance.tabs.delete(tab);
      scheduleIdleClose(instance);
      rejectPending(new Error("tab 已关闭"));
      try {
        ws.close();
      } catch {
        /* 已经断了 */
      }
      closingTarget = closeTarget();
      return closingTarget;
    },
  };

  // closeAccount 关实例时用：只断 socket，不再向可能已经退出的浏览器发 HTTP。
  Object.defineProperty(tab, "__dispose", {
    enumerable: false,
    value: () => {
      closed = true;
      closingTarget ??= Promise.resolve();
      instance.tabs.delete(tab);
      rejectPending(new Error("tab 已关闭"));
      try {
        ws.close();
      } catch {
        /* 已经断了 */
      }
    },
  });

  if (!background) {
    const abort = () => void tab.close();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      signal?.throwIfAborted();
      await tab.bringToFront();
      await send("Emulation.setFocusEmulationEnabled", { enabled: true });
      signal?.throwIfAborted();
    } catch (err) {
      await tab.close();
      throw err;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  clearTimeout(instance.idleTimer);
  instance.tabs.add(tab);
  return tab;
}

// ------------------------------------------------------------------ 对外入口

/**
 * 用该账号的 profile 打开（或复用）一个 tab。
 * 复用粒度是 Chrome 实例：同账号已有实例就只开新 tab，绝不另起一个实例（那会串登录态）。
 * 导航记录保存在 tab.notes，打开时可传 onNote 接收新记录。
 */
export async function openAccount(options = {}) {
  if (!options || typeof options !== "object") throw new TypeError("openAccount 需要 { accountId, url?, headless? }");
  const { accountId, url, background = false, headless = background, reuse = false, loginWindow = false, gotoTimeout, clearCookiesFor, network, platformLabel, onNote, qrLogin = false, preserveWindow = false, signal, onOpenStage } = options;
  // 登录窗口给人用：只等 DOM 就绪，重页面一直不 load 也不算失败（#375）。其余场景仍等 load。
  const gotoOpts = loginWindow ? { waitUntil: "domcontentloaded", tolerateTimeout: !signal, ...(gotoTimeout ? { timeout: gotoTimeout } : {}) } : {};
  const id = requireAccountId(accountId);
  if (url !== undefined && url !== null) {
    if (typeof url !== "string" || !url.trim()) throw new TypeError("url 必须是非空字符串（或省略）");
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new TypeError(`url 不是合法地址：${url}`);
    }
    if (!["http:", "https:", "about:"].includes(parsed.protocol)) throw new TypeError(`url 只支持 http/https：${url}`);
  }

  const instance = await ensureInstance(id, { headless: qrLogin || headless, background, network: browserNetwork(network), qrLogin, preserveWindow, signal, onOpenStage });
  onOpenStage?.("page");
  // reuse：复用已有标签页。传字符串时按 URL 匹配，避免拿到 about:blank
  // 这种空页（会把「已登录」误判成未登录）。
  let existing = null;
  if (!clearCookiesFor && typeof reuse === "string") {
    for (const t of instance.tabs) {
      const here = await t.url().catch(() => "");
      if (here.includes(reuse)) {
        existing = t;
        break;
      }
    }
  } else if (!clearCookiesFor && reuse) {
    existing = [...instance.tabs][0] ?? null;
  }
  if (existing) {
    if (onNote !== undefined) existing.onNote = onNote;
    try {
      if (url) await existing.goto(url, gotoOpts);
      return existing;
    } catch (err) {
      if (err?.code === "network_unreachable" || err instanceof NavigationDialogError) throw err;
      /* 旧的废了就开新的 */
    }
  }
  let tab;
  let failed = false;
  let cleanup;
  const abort = () => {
    if (tab) cleanup ??= tab.close();
  };
  signal?.addEventListener("abort", abort, { once: true });
  instance.openingTabs = (instance.openingTabs ?? 0) + 1;
  try {
    signal?.throwIfAborted();
    tab = await newTab(instance, { background, platformLabel, onNote, signal });
    signal?.throwIfAborted();
    if (instance.closeStartupTabs) await instance.closeStartupTabs();
    signal?.throwIfAborted();
    if (clearCookiesFor) await tab.clearSiteCookies(clearCookiesFor);
    signal?.throwIfAborted();
    if (url) await tab.goto(url, gotoOpts);
    signal?.throwIfAborted();
  } catch (err) {
    failed = true;
    abort();
    await cleanup;
    throw err;
  } finally {
    signal?.removeEventListener("abort", abort);
    instance.openingTabs -= 1;
    if (signal && instance.openingSignal === signal && (failed || signal.aborted)) scheduleIdleClose(instance, 0);
    else scheduleIdleClose(instance);
  }
  return tab;
}

/**
 * 用浏览器（不是 Node 的 fetch）打开一个页面，读出正文文字。出口位置探测靠它：
 * 用户的代理一般是系统代理，Chrome 走、Node 不走，只有浏览器看到的才是平台看到的出口（#310）。
 * 用专用的 accountId 起 Chrome 实例，不碰任何真实账号的登录资料；请求里不带账号信息。
 */
export async function fetchPageText(url, { accountId = "egress-probe", timeout = 20e3 } = {}) {
  const tab = await openAccount({ accountId, url, headless: true });
  try {
    await tab.waitFor("document.readyState !== 'loading' && document.body && document.body.innerText.trim().length > 0", [], { timeout, what: "回显页内容" });
    return String(await tab.eval("document.body.innerText"));
  } finally {
    await tab.close().catch(() => {});
  }
}

/** 兼容壳：旧代码没有账号概念，统一落到 default 账号。 */
export async function openTab(url) {
  return openAccount({ accountId: DEFAULT_ACCOUNT, url });
}

/**
 * 关掉该账号的 Chrome 实例（daemon 退出时用）。tab.close() 只关 tab，这里才关浏览器。
 * 进程重启后实例表是空的，所以还会读 profile 里的标记做一次「认领后关闭」。
 */
export async function closeAccount(accountId) {
  const id = requireAccountId(accountId);
  const pending = closing.get(id);
  if (pending) return pending;
  const task = finishCloseAccount(id).finally(() => closing.delete(id));
  closing.set(id, task);
  return task;
}

async function finishCloseAccount(id) {
  const instance = instances.get(id);
  const profile = instance?.profile ?? accountProfile(id);
  const marker = readMarker(profile);
  const port = instance?.port ?? Number(marker?.port);
  if (!instance && (marker?.accountId !== id || !Number.isInteger(port))) return false;
  const pid = instance?.pid ?? marker?.pid;
  if (instance?.child) {
    await closeBrowser(port, pid, undefined, instance.child);
  } else {
    const listener = chromeListenerOnPort(port);
    if (!samePath(listener?.profile, profile)) {
      // 查询失败也会返回空。只有明确知道是其他 profile 才清标记。
      if (listener && !instance) removeMarker(profile);
      return false;
    }
    if (instance && instance.pid !== listener.pid) return false;
    await closeVerifiedBrowser({ port, pid: listener.pid }, profile);
  }
  clearStaleSingleton(profile, pid);
  forget(id);
  removeMarker(profile);
  return true;
}

/**
 * 退出登录（#220）：关掉这个账号的 Chrome，再删掉它自己的 profile 目录（cookie、登录态都在里面）。
 * 只动 state/browser/<accountId>/ 这一个目录；default 账号走自定义 HIFABU_CHROME_PROFILE 时不删
 * （那是用户自己指定的目录，不是我们建的）。返回 { closed, removed }。
 */
export async function logoutAccount(accountId) {
  const id = requireAccountId(accountId);
  const profile = accountProfile(id);
  const closed = await closeAccount(id);
  const root = resolve(browserRoot());
  if (!resolve(profile).startsWith(root + sep)) return { closed, removed: false };
  const existed = existsSync(profile);
  rmSync(profile, { recursive: true, force: true });
  return { closed, removed: existed };
}

/**
 * 守护进程退出时调用：关掉本进程管着的所有账号 Chrome（含接管来的）。
 * Chrome 是 detached 起的，守护进程一退它们就成孤儿，空闲定时器也随进程消失。
 * shutdown 为 true 时永久停止该进程的驱动，默认只关闭当前实例以便之后复用。
 */
export async function closeAllAccounts({ shutdown = false } = {}) {
  if (shutdown) {
    // 关完当前实例后，正在进行的出口探测还可能开始探测下一条线路。先停止接受新请求。
    shuttingDown = true;
    // 等空位的启动任务要先退出，否则下面会一直等它们，而它们又在等实例关闭。
    for (const { reject } of slotWaiters.splice(0)) reject(new Error("服务正在关闭，不能启动 Chrome"));
  }
  await Promise.allSettled([...starting.values()].map(({ task }) => task));
  const ids = [...instances.keys()];
  const results = await Promise.allSettled(ids.map((id) => closeAccount(id)));
  return ids.filter((_, i) => results[i].status === "fulfilled").length;
}

/**
 * 守护进程启动时接管上一任留下的账号 Chrome（kill -9 / 重启后的孤儿）：
 * 扫 state/browser/acc_*，标记对得上且端口还活着的纳入实例表，并启动空闲回收；
 * 有用户页面的有头窗口由 scheduleIdleClose 保护，不会被强关。
 * 标记存在但进程已死的只清掉过期的锁与标记。返回接管的账号 id。
 */
export async function adoptOrphanAccounts() {
  const root = browserRoot();
  let names = [];
  try {
    names = readdirSync(root).filter((n) => n.startsWith("acc_"));
  } catch {
    return [];
  }
  const adopted = [];
  for (const name of names) {
    if (instances.has(name) || starting.has(name)) continue;
    let profile;
    try {
      profile = accountProfile(name);
    } catch {
      continue;
    }
    const marker = readMarker(profile);
    const port = Number(marker?.port);
    if (!marker || marker.accountId !== name || !Number.isInteger(port)) continue;
    if (claimedPorts.has(port)) continue;
    if (!(await up(port))) {
      if (await canBindPort(port) && await waitPidGone(marker.pid, 0).catch(() => false) &&
          !instances.has(name) && !starting.has(name) && !closing.has(name)) {
        clearStaleSingleton(profile, marker.pid);
        removeMarker(profile);
      }
      continue;
    }
    const listener = chromeListenerOnPort(port);
    if (instances.has(name) || starting.has(name) || closing.has(name) || claimedPorts.has(port)) continue;
    if (!samePath(listener?.profile, profile)) {
      if (listener) removeMarker(profile); // 明确是其他 profile；查询失败保留标记
      continue;
    }
    const instance = { accountId: name, profile, port, pid: listener.pid, tabs: new Set(), slotHeld: false, headless: marker.headless === true, network: marker.network ?? "system" };
    if (activeInstances < POOL_LIMIT) {
      activeInstances += 1;
      instance.slotHeld = true;
    }
    claimedPorts.set(port, name);
    instances.set(name, instance);
    scheduleIdleClose(instance);
    adopted.push(name);
  }
  return adopted;
}

/**
 * 重新登录确认成功后收掉可见登录窗口（在 delayMs 后；默认 3 秒，给 cookie 落盘留时间，
 * 关闭走 Browser.close 会刷盘，见 closeAccount）。只动有头实例；无头实例不管。
 * cookieUrl：给了就要求该站点至少有一个持久 cookie（expires>0）才关——纯内存会话关掉就丢，
 * 这种情况保持窗口并返回 false。
 */
export async function closeLoginWindow(accountId, { delayMs = 3000, cookieUrl = null, expectedTab } = {}) {
  const id = requireAccountId(accountId);
  const instance = instances.get(id);
  if (!instance || instance.headless) return false;
  if (expectedTab && !instance.tabs.has(expectedTab)) return false;
  if (cookieUrl) {
    const tab = expectedTab ?? [...instance.tabs][0];
    const cookies = tab ? await tab.cookies(cookieUrl).catch(() => []) : [];
    if (!cookies.some((c) => c.value && c.expires > 0)) return false;
  }
  const timer = setTimeout(() => {
    if (instances.get(id) !== instance) return;
    if (expectedTab) {
      if (!instance.tabs.has(expectedTab)) return;
      if (instance.tabs.size > 1 || instance.openingTabs) {
        void expectedTab.close().catch(() => {});
        return;
      }
    }
    closeAccount(id).catch(() => {});
  }, delayMs);
  timer.unref?.();
  return true;
}

// ------------------------------------------------------------------ 取证

let lastStamp = 0;

/** 同一毫秒内连续取两张现场也要拿到不同文件名。 */
function nextStamp() {
  const now = Date.now();
  lastStamp = now > lastStamp ? now : lastStamp + 1;
  return lastStamp;
}

/**
 * 失败留现场（规则 12）：state/evidence/<accountId>/<tag>-<ts>.png。
 * 只建目录不建文件——截图由适配器写进来；目录 0700，截图里可能有登录态。
 * tag 会被清洗成安全文件名，适配器可以传平台/步骤名，不用关心文件系统。
 */
/**
 * 只查找、不新建：在这个账号**已经打开**的浏览器里，找一个地址匹配 match 的标签页（#386）。
 * 没有活着的实例、或没有匹配的标签页就返回 null——绝不起实例、不开标签页、不导航、不关。
 * 登录态轮询每 2 秒来一次，靠它读用户正在操作的登录窗口，而不是每次都另开一个空白页。
 */
export async function findOpenTab(accountId, { match } = {}) {
  const id = requireAccountId(accountId);
  const live = instances.get(id);
  if (!live?.tabs?.size) return null;
  const re = match instanceof RegExp ? match : null;
  for (const t of live.tabs) {
    const here = await t.url().catch(() => "");
    if (!here || /^(about:|chrome:|devtools:)/.test(here)) continue;
    if (!re || re.test(here)) return t;
  }
  return null;
}

/** 只读已有 Chrome 的当前页面。Chrome 的错误文档可能保留原始目标 URL。 */
export async function currentPageNetworkError(accountId) {
  const codeOf = (text) => /^(?:net::)?(ERR_[A-Z0-9_]+)$/.exec(text?.trim())?.[1] ?? null;
  try {
    const live = instances.get(requireAccountId(accountId));
    if (!live || closing.has(accountId)) return null;
    const response = await fetch(`${base(live.port)}/json/list`, { signal: AbortSignal.timeout(1000) });
    if (!response.ok) return null;
    const targets = await response.json();
    const current = targets.find((t) => t.type === "page");
    if (!current || /^(about:|chrome:|devtools:)/.test(current.url ?? "") || instances.get(accountId) !== live) return null;
    const netError = codeOf(current.url);
    if (netError) return netError;
    const url = new URL(current.webSocketDebuggerUrl);
    if (url.origin !== `ws://127.0.0.1:${live.port}`) return null;
    const ws = new WebSocket(url);
    try {
      return await new Promise((resolve) => {
        const done = (result) => { clearTimeout(timer); resolve(result); };
        const timer = setTimeout(() => done(null), 1000);
        ws.onclose = ws.onerror = () => done(null);
        ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Page.getFrameTree" }));
        ws.onmessage = ({ data }) => {
          try {
            const message = JSON.parse(data);
            if (message.id === 1) {
              const frame = message.result?.frameTree?.frame;
              if (!frame?.unreachableUrl && !/^chrome-error:\/\//.test(frame?.url ?? "")) return done(null);
              ws.send(JSON.stringify({ id: 2, method: "Runtime.evaluate", params: { expression: "document.querySelector('.error-code')?.textContent", returnByValue: true } }));
            } else if (message.id === 2) {
              done(codeOf(message.result?.result?.value));
            }
          } catch {
            done(null);
          }
        };
      });
    } finally {
      ws.close();
    }
  } catch {
    return null;
  }
}

/**
 * 这个账号是不是已经有一个活着的浏览器（通常是用户正开着的登录窗口）。
 *
 * 适配器的 check() 以前一律 closeAccount()，遇到「用户正在登录」就会把人家的窗口关掉；
 * 有了这个探针，check 只在「自己新建的无头实例」上做清理。
 */
export function hasLiveBrowser(accountId) {
  const id = requireAccountId(accountId);
  const live = instances.get(id);
  return Boolean(live && live.tabs?.size);
}

export function evidencePath(accountId, tag = "evidence") {
  const id = requireAccountId(accountId);
  const dir = join(evidenceRoot(), id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* 非 POSIX 文件系统上尽力而为 */
  }
  const cleaned = String(tag ?? "")
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 60);
  const safe = cleaned || "evidence";
  return join(dir, `${safe}-${nextStamp()}.png`);
}
