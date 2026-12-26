import { atomicWriteSync, isWindowsFileBusy, readStateFileSync, retryFile } from "../../core/src/atomic-file.mjs";
// hifabu service：后台服务的安装 / 状态 / 启停 / 卸载（ACC-install-02 / 04）。
//
// 托管方式按环境自动选（HIFABU_SERVICE_MANAGER 可强制）：
//   launchd  macOS LaunchAgent（RunAtLoad + KeepAlive）：关终端、重登、重启都还在，崩了被拉起
//   systemd  Linux `systemd --user`（Restart=always）
//   schtasks Windows 当前用户的交互式登录任务
//   detach   没有 systemd 时退回：自己 spawn 一个脱离终端的进程；重启电脑后要再运行一次安装命令
//
// 所有路径、服务名、端口都能用环境变量覆盖，开发机上用测试服务名 + 临时 HOME 就不会碰真实环境。

import { readEnv } from "../../core/src/env.mjs";
import { spawnSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, openSync, closeSync, readdirSync, rmdirSync, mkdtempSync, renameSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, sep } from "node:path";
import { request } from "node:http";
import { paths, emit } from "../../core/src/index.mjs";
import * as updates from "../../core/src/update.mjs";
import { createCloudHandlers } from "./cloud.mjs";
import { APP_ROOT, cliEntry } from "./entry.mjs";

export const DEFAULT_LABEL = "com.hifabu.daemon";
const LEGACY_LABEL = "com.versekit.daemon";
export const DEFAULT_PORT = 8787;
export const RC_BEGIN = "# >>> versekit >>>";
export const RC_END = "# <<< versekit <<<";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...opts });

export const labelOf = (env = process.env) => readEnv("HIFABU_SERVICE_LABEL", env) || DEFAULT_LABEL;

export function describeInstall() {
  return `后台服务 ${labelOf()}：运行本地控制台、处理已确认的排期并采集发布数据。日志：${paths().log}`;
}

export function recordReleaseTransition() {
  const message = "已改为从 hifabu.com 获取正式版本";
  appendFileSync(paths().log, `[${new Date().toISOString()}] [release.transition] ${message}\n`, { mode: 0o600 });
  return message;
}

/**
 * 安装前缀：`<prefix>/app` 是程序，`<prefix>/node` 私有 Node，`<prefix>/bin` 放 hifabu、vk 别名与 biliup。
 * 在源码仓库里直接跑 hifabu（目录名不是 app）时没有「安装」可言，`installed` 为 false，
 * 卸载就绝不会去删仓库。
 */
export function installLayout(env = process.env) {
  const prefix = readEnv("HIFABU_PREFIX", env);
  const fromApp = basename(APP_ROOT) === "app" ? dirname(APP_ROOT) : null;
  const root = prefix || fromApp || join(homedir(), ".versekit");
  return {
    prefix: root,
    app: join(root, "app"),
    node: join(root, "node"),
    bin: join(root, "bin"),
    installed: basename(APP_ROOT) === "app" && join(root, "app") === APP_ROOT,
  };
}

export function detectManager(env = process.env) {
  const forced = readEnv("HIFABU_SERVICE_MANAGER", env);
  if (forced) {
    if (!["launchd", "systemd", "detach", "schtasks"].includes(forced)) throw new Error(`不认识的 HIFABU_SERVICE_MANAGER=${forced}（可选 launchd / systemd / schtasks / detach）`);
    return forced;
  }
  if (process.platform === "darwin") return "launchd";
  if (process.platform === "win32") return "schtasks";
  if (process.platform === "linux") {
    const r = run("systemctl", ["--user", "show-environment"]);
    if (!r.error && r.status === 0) return "systemd";
  }
  return "detach";
}

const metaFile = () => join(paths().state, "service.json");
const pidFile = () => join(paths().state, "service.pid");

function readMeta() {
  try {
    return JSON.parse(readStateFileSync(metaFile()));
  } catch (err) {
    if (isWindowsFileBusy(err)) throw err;
    return null;
  }
}

function writeMeta(meta) {
  mkdirSync(paths().state, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(paths().state, ".service-"));
  try {
    const staged = join(dir, "service.json");
    atomicWriteSync(metaFile(), JSON.stringify(meta, null, 2) + "\n", { staged });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const plistPath = (label) => join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
const unitName = (label) => `${label}.service`;
const unitPath = (label) => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user", unitName(label));
const guiTarget = (label) => `gui/${process.getuid()}/${label}`;
const definitionPath = ({ manager, label }) => manager === "launchd" ? plistPath(label) : manager === "systemd" ? unitPath(label) : null;

function systemctl(...args) {
  const r = run("systemctl", ["--user", ...args]);
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`systemctl ${args.join(" ")} 失败：${(r.stderr || r.stdout).trim() || `退出码 ${r.status}`}`);
}

const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** 服务进程的环境：PATH 含 <prefix>/bin 与私有 Node，所以 hifabu doctor 能找到 biliup。 */
export function serviceEnvVars(env = process.env) {
  const layout = installLayout(env);
  const nodeDir = dirname(process.execPath);
  const systemPath = process.platform === "win32"
    ? (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean)
    : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  const pathParts = [layout.bin, nodeDir, ...systemPath];
  const vars = { PATH: [...new Set(pathParts)].join(delimiter), HOME: homedir() };
  for (const name of ["HIFABU_HOME", "HIFABU_PREFIX"]) {
    const value = readEnv(name, env);
    if (value) vars[name] = value;
  }
  return vars;
}

export function serveArgs({ port, offline }) {
  return [cliEntry(), "serve", "--port", String(port), ...(offline ? ["--offline"] : [])];
}

export function renderPlist({ label, port, offline, env = process.env }) {
  const vars = serviceEnvVars(env);
  const log = paths().log;
  const args = [process.execPath, ...serveArgs({ port, offline })];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(vars).map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
}

export function renderUnit({ port, offline, env = process.env }) {
  const vars = serviceEnvVars(env);
  const log = paths().log;
  const q = (s) => `"${String(s).replace(/"/g, '\\"')}"`;
  return `[Unit]
Description=Hifabu 控制台与后台守护进程

[Service]
ExecStart=${[process.execPath, ...serveArgs({ port, offline })].map(q).join(" ")}
${Object.entries(vars).map(([k, v]) => `Environment=${q(`${k}=${v}`)}`).join("\n")}
Restart=always
RestartSec=5
StandardOutput=append:${log}
StandardError=append:${log}

[Install]
WantedBy=default.target
`;
}

/** GET http://127.0.0.1:<port>/today → 状态码；连不上返回 null。 */
export function probe(port, path = "/today", timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = request({ host: "127.0.0.1", port, path, method: "GET", timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode ?? null);
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
    req.end();
  });
}

async function waitUp(port, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if ((await probe(port)) === 200) return true;
    await sleep(300);
  }
  return false;
}

async function waitDown(port, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if ((await probe(port, "/today", 500)) === null) return true;
    await sleep(200);
  }
  return false;
}

// ---------------------------------------------------------------- launchd

function launchdLoaded(label) {
  const r = run("launchctl", ["print", guiTarget(label)]);
  if (r.error) throw r.error;
  if (r.status !== 0) return { loaded: false, running: false, pid: null };
  const pid = /\bpid = (\d+)/.exec(r.stdout)?.[1];
  return { loaded: true, running: /state = running/.test(r.stdout), pid: pid ? Number(pid) : null };
}

/** bootout 是异步的：命令返回时服务可能还在卸载中，必须等到 launchctl print 查不到才算拆干净。 */
async function launchdBootout(label, timeoutMs = 15000) {
  if (!launchdLoaded(label).loaded) return;
  const r = run("launchctl", ["bootout", guiTarget(label)]);
  if (r.error) throw r.error;
  if (r.status !== 0 && launchdLoaded(label).loaded) {
    throw new Error(`launchctl bootout ${label} 失败：${(r.stderr || r.stdout).trim() || `退出码 ${r.status}`}`);
  }
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (!launchdLoaded(label).loaded) return;
    await sleep(150);
  }
  throw new Error(`launchctl bootout ${label} 超时`);
}

async function launchdBootstrap(label) {
  // 刚 bootout 完立刻 bootstrap 偶尔会 EIO（5）/ 已加载（37），短暂重试。
  let r;
  for (let i = 0; i < 20; i++) {
    r = run("launchctl", ["bootstrap", `gui/${process.getuid()}`, plistPath(label)]);
    if (r.status === 0 || launchdLoaded(label).loaded) return;
    await sleep(300);
  }
  if (r.status !== 0) {
    throw new Error(`launchctl bootstrap 失败：${(r.stderr || r.stdout).trim() || `退出码 ${r.status}`}（需要在登录后的图形会话里运行；SSH 登录请先在本机桌面登录一次）`);
  }
}

// ---------------------------------------------------------------- Windows Task Scheduler

const powershell = () => join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const wscript = () => join(process.env.SystemRoot || "C:\\Windows", "System32", "wscript.exe");
const encodedPowerShell = (script) => Buffer.from(script, "utf16le").toString("base64");
const taskDir = () => join(paths().state, "tasks");
const taskLauncher = (label) => join(taskDir(), createHash("sha256").update(label.toLowerCase()).digest("hex").slice(0, 24) + ".js");
const taskReceipt = (label) => `${taskLauncher(label)}.pid.json`;

function windowsControl(code, vars, operation) {
  const script = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
try {
${code}
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}`;
  const r = run(powershell(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodedPowerShell(script)], {
    env: { ...process.env, ...vars },
    timeout: 15000,
  });
  if (r.error || r.status !== 0) {
    throw Object.assign(new Error(`${operation}失败：${r.error?.message || r.stderr.trim() || r.stdout.trim() || `退出码 ${r.status}`}`), { code: "windows_service_failed" });
  }
  return r.stdout.trim();
}

function startWindowsLauncher(launcher, operation) {
  // WMI starts the GUI host outside the caller's job so it survives
  // Task Scheduler or the calling CLI exiting.
  return Number(windowsControl(`
$result = ([wmiclass]'Win32_Process').Create($env:HIFABU_TASK_COMMAND)
if ($result.ReturnValue -ne 0) { throw "Win32_Process.Create: $($result.ReturnValue)" }
$result.ProcessId
`, { HIFABU_TASK_COMMAND: [wscript(), "//B", "//NoLogo", "//E:JScript", launcher].map(windowsArg).join(" ") }, operation));
}

function taskControl(label, code, vars = {}) {
  if (!label || /[\\/:*?"<>|]/.test(label)) throw new Error(`Windows 计划任务名称无效：${label}`);
  return windowsControl(`
$scheduler = New-Object -ComObject Schedule.Service
$scheduler.Connect()
$folder = $scheduler.GetFolder('\\')
$task = $null
$tasks = $folder.GetTasks(1)
for ($i = 1; $i -le $tasks.Count; $i++) {
  $entry = $tasks.Item($i)
  if ($entry.Name -ieq $env:HIFABU_TASK_NAME) { $task = $entry; break }
}
if ($null -ne $task -and $task.Definition.Actions.Item(1).Arguments -cne $env:HIFABU_TASK_ARGUMENTS) {
  throw '同名任务属于另一个安装目录，请换一个 HIFABU_SERVICE_LABEL'
}
${code}`, { ...vars, HIFABU_TASK_NAME: label, HIFABU_TASK_ARGUMENTS: taskArguments(taskLauncher(label)) }, `计划任务 ${label} 操作`);
}

const taskArguments = (launcher) => `//B //NoLogo //E:JScript "${launcher}"`;

export function renderWindowsTask({ user, host, launcher }) {
  return `<?xml version="1.0"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers><LogonTrigger><UserId>${xml(user)}</UserId></LogonTrigger></Triggers>
  <Principals>
    <Principal id="CurrentUser">
      <UserId>${xml(user)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>255</Count></RestartOnFailure>
  </Settings>
  <Actions Context="CurrentUser">
    <Exec>
      <Command>${xml(host)}</Command>
      <Arguments>${xml(taskArguments(launcher))}</Arguments>
    </Exec>
  </Actions>
</Task>`;
}

// WScript is a GUI host. Run(..., 0, true) hides the console and returns the
// daemon's exit code to Task Scheduler so RestartOnFailure can take effect.
const windowsArg = (arg) => `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&")}"`;
function renderHiddenWindowsCommand(args, vars, cleanup = "") {
  const command = args.map(windowsArg).join(" ");
  const literal = (value) => JSON.stringify(value).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return `var shell = new ActiveXObject("WScript.Shell");
var env = shell.Environment("Process");
${Object.entries(vars).map(([key, value]) => `env(${literal(key)}) = ${literal(value)};`).join("\n")}
env("HIFABU_WINDOWS_COMMAND") = ${literal(command)};
var code = shell.Run("%HIFABU_WINDOWS_COMMAND%", 0, true);
${cleanup}
WScript.Quit(code);
`;
}

function renderWindowsLauncher({ args, vars, receipt = null, log = paths().log, temporary = false }) {
  const code = `import(${JSON.stringify(import.meta.url)}).then(m => m.runWindowsTask())`;
  return renderHiddenWindowsCommand([process.execPath, "--input-type=module", "--eval", code], {
    HIFABU_WINDOWS_LAUNCH: JSON.stringify({ args, vars, receipt, log }),
  }, temporary ? 'new ActiveXObject("Scripting.FileSystemObject").DeleteFile(WScript.ScriptFullName);' : "");
}

export async function runWindowsTask() {
  const { args, vars, receipt, log } = JSON.parse(process.env.HIFABU_WINDOWS_LAUNCH);
  delete process.env.HIFABU_WINDOWS_LAUNCH;
  delete process.env.HIFABU_WINDOWS_COMMAND;
  const env = { ...process.env, ...vars };
  const fd = openSync(log, "a");
  const stopFile = receipt ? `${receipt}.${randomUUID()}.stop` : null;
  if (stopFile) env.HIFABU_WINDOWS_STOP_FILE = stopFile;
  try {
    const child = spawn(process.execPath, args, { env, windowsHide: true, stdio: ["ignore", fd, fd] });
    const exited = new Promise((resolve, reject) => {
      child.once("exit", resolve);
      child.once("error", reject);
    });
    if (receipt && child.pid) {
      writeFileSync(receipt, JSON.stringify({ pid: child.pid, stopFile }), { mode: 0o600 });
    }
    process.exitCode = (await exited) ?? 1;
  } catch (err) {
    appendFileSync(fd, `[service] windows_service_failed ${err.message}\n`);
    process.exitCode = 1;
  } finally {
    closeSync(fd);
    if (stopFile) {
      rmSync(stopFile, { force: true });
      rmSync(receipt, { force: true });
    }
  }
}

/** The random stop filename is shared only through the ACL-protected task directory. */
export function watchWindowsStop(stop) {
  const file = process.env.HIFABU_WINDOWS_STOP_FILE;
  if (process.platform !== "win32" || !file) return () => {};
  const timer = setInterval(() => {
    if (!existsSync(file)) return;
    clearInterval(timer);
    void stop("Windows service stop");
  }, 200);
  timer.unref();
  return () => clearInterval(timer);
}

function ensureTaskDir() {
  mkdirSync(taskDir(), { recursive: true });
  windowsControl(`
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = New-Object Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true, $false)
$rule = [Security.AccessControl.FileSystemAccessRule]::new($user, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
$acl.AddAccessRule($rule)
[IO.Directory]::SetAccessControl($env:HIFABU_TASK_DIR, $acl)
`, { HIFABU_TASK_DIR: taskDir() }, "保护计划任务的本机文件");
}

function registerWindowsTask(label, launcher) {
  const user = windowsControl("[Security.Principal.WindowsIdentity]::GetCurrent().User.Value", {}, "读取当前 Windows 用户");
  taskControl(label, `$null = $folder.RegisterTask($env:HIFABU_TASK_NAME, $env:HIFABU_TASK_XML, 6, $env:HIFABU_TASK_USER, $null, 3, $null)`, {
    HIFABU_TASK_USER: user,
    HIFABU_TASK_XML: renderWindowsTask({ user, host: wscript(), launcher }),
  });
}

function startWindowsTask(label) {
  taskControl(label, `
if ($null -eq $task) { throw '找不到后台任务，重新运行安装命令' }
if ($task.State -ne 4) { $null = $task.Run($null) }`);
}

function readTaskReceipt(label) {
  try {
    const file = taskReceipt(label);
    const receipt = JSON.parse(readFileSync(file, "utf8"));
    const suffix = receipt.stopFile?.slice(file.length);
    if (receipt.stopFile?.startsWith(file) && /^\.[0-9a-f-]{36}\.stop$/.test(suffix) &&
        Number.isInteger(receipt.pid) && receipt.pid > 0 && pidAlive(receipt.pid)) return receipt;
  } catch (err) {
    if (err.code !== "ENOENT" && !(err instanceof SyntaxError)) throw err;
  }
  return null;
}

function windowsTaskState(label) {
  return Number(taskControl(label, "if ($null -ne $task) { [int]$task.State } else { 0 }"));
}

async function stopWindowsTask(label) {
  const active = () => [2, 4].includes(windowsTaskState(label));
  if (!active()) return;
  const startupDeadline = Date.now() + 8000;
  let receipt = readTaskReceipt(label);
  while (!receipt && Date.now() < startupDeadline && active()) {
    await sleep(250);
    receipt = readTaskReceipt(label);
  }
  if (receipt) {
    writeFileSync(receipt.stopFile, "", { mode: 0o600 });
    const shutdownDeadline = Date.now() + 35000;
    while (Date.now() < shutdownDeadline && pidAlive(receipt.pid)) await sleep(200);
  }
  const exitDeadline = Date.now() + 5000;
  while (Date.now() < exitDeadline) {
    if (!active()) return;
    await sleep(200);
  }
  throw Object.assign(new Error(`后台任务 ${label} 未能正常停止，请查看 ${paths().log}`), { code: "windows_service_stop_failed" });
}

function removeWindowsTask(label) {
  taskControl(label, "if ($null -ne $task) { $folder.DeleteTask($env:HIFABU_TASK_NAME, 0) }");
  rmSync(taskLauncher(label), { force: true });
}

function updateWindowsPath(bin, remove = false) {
  windowsControl(`
$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
$raw = $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
$parts = @()
if ($raw) { $parts = $raw.Split(';') }
function MatchesBin($part) {
  [Environment]::ExpandEnvironmentVariables($part.Trim().Trim('"')).TrimEnd('\\', '/') -ieq $env:HIFABU_TASK_BIN.TrimEnd('\\', '/')
}
$kept = @($parts | Where-Object { -not (MatchesBin $_) })
if ($env:HIFABU_TASK_REMOVE_PATH -eq '1') {
  $next = $kept -join ';'
} elseif ($kept.Count -eq @($parts).Count) {
  $next = (@($kept) + $env:HIFABU_TASK_BIN) -join ';'
} else { $next = $raw }
if ($next -cne $raw) {
  $kind = if ($null -ne $key.GetValue('Path')) { $key.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
  $key.SetValue('Path', $next, $kind)
  Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class HifabuEnvironment {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern IntPtr SendMessageTimeout(IntPtr window, uint msg, UIntPtr param, string value, uint flags, uint timeout, out UIntPtr result);
}
'@
  $result = [UIntPtr]::Zero
  $null = [HifabuEnvironment]::SendMessageTimeout([IntPtr]0xffff, 0x1a, [UIntPtr]::Zero, 'Environment', 2, 250, [ref]$result)
}
$key.Close()
`, { HIFABU_TASK_BIN: bin, HIFABU_TASK_REMOVE_PATH: remove ? "1" : "0" }, "更新当前用户 PATH");
}

function deferWindowsUninstall(layout, log) {
  // Windows locks the executable until this CLI exits. The cleanup process
  // runs from the system PowerShell and waits before deleting private Node.
  const payload = Buffer.from(JSON.stringify({ pid: process.pid, ...layout, log }), "utf8").toString("base64");
  const script = `
$ErrorActionPreference = 'Stop'
$layout = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}')) | ConvertFrom-Json
try {
  $caller = $null
  try { $caller = [Diagnostics.Process]::GetProcessById($layout.pid) }
  catch [ArgumentException] {}
  if ($null -ne $caller) {
    if (-not $caller.WaitForExit(30000)) { throw '卸载进程尚未退出' }
    $caller.Dispose()
  }
  foreach ($dir in @($layout.app, $layout.node, $layout.bin, [IO.Path]::Combine($layout.prefix, 'app.prev'))) {
    for ($attempt = 0; [IO.Directory]::Exists($dir); $attempt++) {
      try { [IO.Directory]::Delete($dir, $true) }
      catch [IO.IOException] {
        if ($attempt -ge 19) { throw }
        [Threading.Thread]::Sleep(250)
      }
    }
  }
  if ([IO.Directory]::Exists($layout.prefix) -and [IO.Directory]::GetFileSystemEntries($layout.prefix).Length -eq 0) {
    [IO.Directory]::Delete($layout.prefix)
  }
} catch {
  $log = if ($layout.log) { $layout.log } else { [IO.Path]::Combine($layout.prefix, 'uninstall.log') }
  [IO.File]::AppendAllText($log, "[service] windows_uninstall_failed $($_.Exception.Message)" + [Environment]::NewLine)
  exit 1
}`;
  // The launcher also survives --purge, which removes the application state directory.
  const dir = mkdtempSync(join(tmpdir(), "hifabu-uninstall-"));
  const launcher = join(dir, "cleanup.js");
  try {
    writeFileSync(launcher, renderHiddenWindowsCommand(
      [powershell(), "-NoProfile", "-NonInteractive", "-EncodedCommand", encodedPowerShell(script)], {},
      'var fs = new ActiveXObject("Scripting.FileSystemObject"); fs.DeleteFolder(fs.GetParentFolderName(WScript.ScriptFullName), true);',
    ));
    startWindowsLauncher(launcher, "安排程序文件清理");
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

// ---------------------------------------------------------------- detach

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readPid() {
  try {
    const n = Number(readFileSync(pidFile(), "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function detachStart({ port, offline }) {
  const existing = readPid();
  if (existing && pidAlive(existing)) return existing;
  mkdirSync(paths().state, { recursive: true, mode: 0o700 });
  const fd = openSync(paths().log, "a", 0o600);
  const child = spawn(process.execPath, serveArgs({ port, offline }), {
    detached: true,
    windowsHide: true,
    stdio: ["ignore", fd, fd],
    env: { ...process.env, ...serviceEnvVars() },
  });
  child.unref();
  closeSync(fd);
  writeFileSync(pidFile(), String(child.pid));
  return child.pid;
}

async function detachStop() {
  const pid = readPid();
  if (pid && pidAlive(pid)) {
    if (process.platform === "win32") {
      const result = run("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { timeout: 8000 });
      if (result.status !== 0 && pidAlive(pid)) throw new Error(`停止后台进程 ${pid} 失败：${result.error?.message ?? result.stderr.trim()}`);
    } else {
      process.kill(pid, "SIGTERM");
    }
    // Allow the publisher's 10-second inbox drain before forcing termination.
    const end = Date.now() + 12_000;
    while (Date.now() < end && pidAlive(pid)) await sleep(150);
    if (pidAlive(pid)) process.kill(pid, "SIGKILL");
  }
  rmSync(pidFile(), { force: true });
}

// ---------------------------------------------------------------- 对外操作

function requireInstalled() {
  const meta = readMeta();
  if (!meta) throw new Error("后台服务还没有安装：先运行安装命令，或 hifabu service install");
  return meta;
}

async function inspectService(meta) {
  const label = meta?.label ?? labelOf();
  const manager = meta?.manager ?? null;
  const data = { ok: true, installed: Boolean(meta), manager, label, port: meta?.port ?? null, offline: Boolean(meta?.offline), running: false, pid: null, reachable: false, url: null, log: paths().log };
  if (!meta) return data;
  if (manager === "launchd") Object.assign(data, launchdLoaded(label));
  else if (manager === "systemd") {
    const r = run("systemctl", ["--user", "show", unitName(label), "--property=ActiveState,MainPID"]);
    const active = /ActiveState=(\w+)/.exec(r.stdout)?.[1];
    const pid = Number(/MainPID=(\d+)/.exec(r.stdout)?.[1] ?? 0);
    data.running = active === "active";
    data.pid = pid || null;
  } else if (manager === "schtasks") {
    const state = windowsTaskState(label);
    data.installed = state !== 0;
    data.running = state === 4;
    data.pid = data.running ? readTaskReceipt(label)?.pid ?? null : null;
  } else {
    const pid = readPid();
    data.running = Boolean(pid && pidAlive(pid));
    data.pid = data.running ? pid : null;
  }
  data.url = `http://127.0.0.1:${meta.port}`;
  data.reachable = (await probe(meta.port)) === 200;
  return data;
}

export const status = () => inspectService(readMeta());

async function registerService(meta, env) {
  const { label, manager } = meta;
  const file = definitionPath(meta);
  if (file) {
    mkdirSync(dirname(file), { recursive: true });
    const opts = { ...meta, env };
    writeFileSync(file, manager === "launchd" ? renderPlist(opts) : renderUnit(opts));
  }
  if (manager === "launchd") {
    await launchdBootout(label);
    await launchdBootstrap(label);
  } else if (manager === "systemd") {
    systemctl("daemon-reload");
    systemctl("enable", "--now", unitName(label));
  } else if (manager === "schtasks") {
    ensureTaskDir();
    const launcher = taskLauncher(label);
    const vars = { ...serviceEnvVars(env), HIFABU_HOME: paths().root };
    for (const name of ["HIFABU_UPDATE_API", "HIFABU_UPDATE_HEALTH_TIMEOUT_MS", "HIFABU_UPDATE_START_DELAY_MS"]) {
      const value = readEnv(name, env);
      if (value) vars[name] = value;
    }
    writeFileSync(launcher, renderWindowsLauncher({ args: serveArgs(meta), vars, receipt: taskReceipt(label) }));
    registerWindowsTask(label, launcher);
    startWindowsTask(label);
  } else detachStart(meta);
}

/**
 * 同名服务原地重写定义。注册失败时放回原定义：service.json 此时没变，安装器回滚后
 * 会直接启动旧服务，而旧程序目录里没有新定义指向的入口。
 */
async function registerInPlace(meta, env) {
  const file = definitionPath(meta);
  const previous = file && existsSync(file) ? readFileSync(file) : null;
  try {
    await registerService(meta, env);
  } catch (err) {
    if (previous) {
      try {
        writeFileSync(file, previous);
        if (meta.manager === "systemd") systemctl("daemon-reload");
      } catch (restoreError) {
        err.message += `；恢复原服务定义时：${restoreError.message}`;
      }
    }
    throw err;
  }
}

async function removeRegistration(meta) {
  if (meta.manager === "launchd") await launchdBootout(meta.label);
  else if (meta.manager === "systemd") systemctl("disable", "--now", unitName(meta.label));
  else if (meta.manager === "schtasks") {
    await stopWindowsTask(meta.label);
    removeWindowsTask(meta.label);
  } else await detachStop();

  const file = definitionPath(meta);
  if (file) rmSync(file, { force: true });
  if (meta.manager === "systemd") systemctl("daemon-reload");
}

async function migrateLabel(prev, next, env) {
  const oldFile = definitionPath(prev);
  const newFile = definitionPath(next);
  if (newFile && existsSync(newFile)) throw new Error(`新服务定义已存在：${newFile}；请先核对该服务归属`);
  const oldDefinition = oldFile ? readFileSync(oldFile) : null;
  const oldLauncher = prev.manager === "schtasks" ? taskLauncher(prev.label) : null;
  const oldScript = oldLauncher ? readFileSync(oldLauncher) : null;
  const oldEnabled = prev.manager === "systemd" && run("systemctl", ["--user", "is-enabled", unitName(prev.label)]).status === 0;
  const wasRunning = (await inspectService(prev)).running;
  let registering = false;
  let removingOld = false;
  try {
    // 同一数据目录只有一个守护进程。保留旧定义，直到新进程过了两个自检接口。
    await stopInternal(prev);
    registering = true;
    await registerService(next, env);
    if (!(await waitHealthy(next.port, healthTimeoutMs(env)))) {
      throw new Error(`新服务 ${next.label} 没通过自检（${HEALTH_PATH} 或 /today）`);
    }
    const result = await inspectService(next);
    if (!result.running || !result.reachable) throw new Error(`新服务 ${next.label} 已停止或不可达`);
    removingOld = true;
    // detach 没有系统服务定义，PID 文件这时属于新进程。
    if (oldFile || prev.manager === "schtasks") await removeRegistration(prev);
    writeMeta(next);
    return { ...result, up: true };
  } catch (err) {
    const failures = [];
    if (registering) await removeRegistration(next).catch((e) => failures.push(e.message));
    if (removingOld && oldFile) {
      try {
        if (!existsSync(oldFile)) writeFileSync(oldFile, oldDefinition);
        if (prev.manager === "systemd") {
          systemctl("daemon-reload");
          if (oldEnabled) systemctl("enable", unitName(prev.label));
        }
      } catch (e) {
        failures.push(e.message);
      }
    }
    if (removingOld && oldLauncher) {
      try {
        writeFileSync(oldLauncher, oldScript);
        registerWindowsTask(prev.label, oldLauncher);
      } catch (e) {
        failures.push(e.message);
      }
    }
    if (wasRunning) {
      try {
        const restored = await start();
        if (!restored.running || !restored.reachable) failures.push(`旧服务 ${prev.label} 未能恢复`);
      } catch (e) {
        failures.push(e.message);
      }
    }
    const recovery = failures.length ? `；恢复服务时：${failures.join("；")}` : "";
    throw Object.assign(new Error(err.message + recovery, { cause: err }), { code: "service_migration_failed" });
  }
}

/** 注册并启动。已存在则先停再重写（升级走这里）。 */
export async function install({ port = DEFAULT_PORT, offline = false, waitMs = 30000, env = process.env } = {}) {
  const label = labelOf(env);
  const manager = detectManager(env);
  const prev = readMeta();
  const next = { manager, label, port, offline, installed_at: new Date().toISOString() };
  let result;
  if ((prev?.label === LEGACY_LABEL && label === DEFAULT_LABEL) ||
      (prev?.manager === "schtasks" && prev.label.toLowerCase() !== label.toLowerCase())) {
    result = await migrateLabel(prev, next, env);
  } else {
    if (prev) await stopInternal(prev);
    mkdirSync(paths().state, { recursive: true, mode: 0o700 });
    await registerInPlace(next, env);
    writeMeta(next);
    const up = await waitUp(port, waitMs);
    result = { ...(await status()), up };
  }
  if (manager === "detach") result.note = "没有 systemd，已退回后台进程：重启电脑后要再运行一次安装命令";
  if (manager === "schtasks" && result.up) updateWindowsPath(installLayout(env).bin);
  return result;
}

async function stopInternal(meta) {
  if (meta.manager === "launchd") await launchdBootout(meta.label);
  else if (meta.manager === "systemd") systemctl("stop", unitName(meta.label));
  else if (meta.manager === "schtasks") await stopWindowsTask(meta.label);
  else await detachStop();
  if (meta.port && !(await waitDown(meta.port))) throw new Error(`后台服务停机后端口 ${meta.port} 仍在响应`);
}

export async function stop() {
  const meta = requireInstalled();
  await stopInternal(meta);
  return status();
}

export async function start() {
  const meta = requireInstalled();
  if (meta.manager === "launchd") {
    if (!launchdLoaded(meta.label).loaded) {
      if (!existsSync(plistPath(meta.label))) throw new Error(`找不到 ${plistPath(meta.label)}：重新运行安装命令`);
      await launchdBootstrap(meta.label);
    }
  } else if (meta.manager === "systemd") {
    const r = run("systemctl", ["--user", "start", unitName(meta.label)]);
    if (r.status !== 0) throw new Error(`systemctl start 失败：${(r.stderr || r.stdout).trim()}`);
  } else if (meta.manager === "schtasks") startWindowsTask(meta.label);
  else detachStart(meta);
  await waitUp(meta.port, 30000);
  return status();
}

export async function restart() {
  const meta = requireInstalled();
  await stopInternal(meta);
  return start();
}

/** 从 rc 文件里摘掉带标记的那一段；只动我们自己写的块。 */
export function stripRcBlock(text) {
  const begin = text.indexOf(RC_BEGIN);
  const end = text.indexOf(RC_END);
  if (begin === -1 || end === -1 || end < begin) return text;
  const after = text.slice(end + RC_END.length).replace(/^\n/, "");
  return (text.slice(0, begin).replace(/\n+$/, "\n") + after).replace(/^\n+$/, "");
}

function cleanRc(home) {
  const files = [".zshrc", ".bashrc", ".bash_profile", ".profile"].map((f) => join(home, f));
  files.push(join(home, ".config", "fish", "conf.d", "versekit.fish"));
  const touched = [];
  for (const f of files) {
    if (!existsSync(f)) continue;
    const text = readFileSync(f, "utf8");
    if (basename(f) === "versekit.fish") {
      rmSync(f, { force: true });
      touched.push(f);
    } else if (text.includes(RC_BEGIN)) {
      writeFileSync(f, stripRcBlock(text));
      touched.push(f);
    }
  }
  return touched;
}

export function dataDirs() {
  const p = paths();
  return [p.config, p.state];
}

/**
 * 卸载服务和程序，并注销这台设备。库、配置和平台登录默认保留；`purge` 才删数据。
 * `serviceOnly` 给安装脚本回滚用，保留设备登录。
 */
export async function uninstall({ purge = false, serviceOnly = false, log = () => {}, env = process.env } = {}) {
  const meta = readMeta();
  const label = meta?.label ?? labelOf(env);
  const manager = meta?.manager ?? detectManager(env);
  const removed = [];

  if (meta) await stopInternal(meta);
  if (manager === "launchd") {
    await launchdBootout(label);
    if (existsSync(plistPath(label))) {
      rmSync(plistPath(label), { force: true });
      removed.push(plistPath(label));
    }
  } else if (manager === "systemd") {
    run("systemctl", ["--user", "disable", "--now", unitName(label)]);
    if (existsSync(unitPath(label))) {
      rmSync(unitPath(label), { force: true });
      removed.push(unitPath(label));
      run("systemctl", ["--user", "daemon-reload"]);
    }
  } else if (manager === "schtasks") {
    if (meta || existsSync(taskLauncher(label))) {
      if (!meta) await stopWindowsTask(label);
      removeWindowsTask(label);
      removed.push(label);
    }
  } else await detachStop();
  rmSync(metaFile(), { force: true });

  let warning;
  const layout = installLayout(env);
  if (process.platform === "win32" && manager === "schtasks") updateWindowsPath(layout.bin, true);
  if (!serviceOnly) {
    // Stop the daemon before logout so an in-flight token refresh cannot restore the login.
    const cloud = createCloudHandlers({
      offline: meta?.offline || readEnv("HIFABU_OFFLINE", env) === "1",
      credentialsDir: paths().credentials,
      log,
    });
    let logoutCode;
    try {
      logoutCode = (await cloud["cloud.logout"]()).warning?.code;
    } catch (err) {
      logoutCode = err.code ?? "cloud_revoke_failed";
    }
    if (logoutCode) {
      warning = { code: logoutCode, message: "这台电脑还留在「我的 Hifabu」里，有空去移除。" };
    }
    if (process.platform !== "win32") cleanRc(homedir());
    if (layout.installed && process.platform === "win32") {
      deferWindowsUninstall(layout, purge ? "" : paths().log);
      for (const dir of [layout.app, layout.node, layout.bin]) {
        if (existsSync(dir)) removed.push(dir);
      }
    } else if (layout.installed) {
      for (const dir of [layout.app, layout.node, layout.bin]) {
        if (existsSync(dir)) {
          rmSync(dir, { recursive: true, force: true });
          removed.push(dir);
        }
      }
      rmSync(join(layout.prefix, "app.prev"), { recursive: true, force: true });
      try {
        if (readdirSync(layout.prefix).length === 0) rmdirSync(layout.prefix);
      } catch {
        /* 前缀里还有别的东西：留着 */
      }
    }
  }

  const purged = [];
  if (purge && !serviceOnly) {
    const dirs = dataDirs();
    log(`--purge：将删除以下数据目录（库、配置、凭证、浏览器登录）：\n${dirs.map((d) => `  ${d}`).join("\n")}`);
    for (const d of dirs) {
      if (existsSync(d)) {
        rmSync(d, { recursive: true, force: true });
        purged.push(d);
      }
    }
  }
  return { ok: true, manager, label, removed, purged, kept_data: !purge && !serviceOnly ? dataDirs() : [], ...(warning && { warning }) };
}

// ---------------------------------------------------------------- 后台自动更新（#217）
//
// 流程：查最新发版 → 校验同版的安装脚本 → 非交互安装 → 60 秒内服务重新起来且 /api 通过自检 →
// 否则退回 app.prev 并留事件。程序包和依赖由正式版安装器按锁定清单处理。
// install.sh 自己在「起不来」时会回滚；这里补的是「起来了但不健康」那一类，所以 HIFABU_UPDATE=1 让它
// 把 app.prev 留给我们。

export const HEALTH_PATH = "/api/now";
export const HEALTH_TIMEOUT_MS = 60e3;
/** 开发机上验证「新包起来了但不健康」时可以缩短；默认 60 秒（ACC-update-04）。 */
const healthTimeoutMs = (env) => Number(readEnv("HIFABU_UPDATE_HEALTH_TIMEOUT_MS", env)) || HEALTH_TIMEOUT_MS;

const lockFile = () => join(paths().state, "update.lock");

function takeLock() {
  mkdirSync(paths().state, { recursive: true, mode: 0o700 });
  try {
    const pid = Number(readFileSync(lockFile(), "utf8").trim());
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && pidAlive(pid)) throw new Error("已经有一次更新在进行，等它结束");
  } catch (err) {
    if (err.message.startsWith("已经有")) throw err;
  }
  writeFileSync(lockFile(), String(process.pid), { mode: 0o600 });
}

function runInstall(script, env, log) {
  return new Promise((resolve) => {
    const windows = process.platform === "win32";
    const child = spawn(windows ? powershell() : "bash",
      windows ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script] : [script],
      { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => resolve({ code: 1, stdout, stderr: `${stderr}${err.message}` }));
    child.on("close", (code) => {
      for (const l of `${stdout}${stderr}`.split("\n").filter(Boolean)) log(`  [${basename(script)}] ${l}`);
      resolve({ code, stdout, stderr });
    });
  });
}

async function waitHealthy(port, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if ((await probe(port, HEALTH_PATH)) === 200 && (await probe(port, "/today")) === 200) return true;
    await sleep(500);
  }
  return false;
}

/** 新版本起来了却不健康：把旧程序放回去，重新注册并启动服务。 */
async function restorePrev(layout, previous, env) {
  const prev = join(layout.prefix, "app.prev");
  if (!existsSync(prev)) throw new Error("app.prev 不见了，没法自动退回（重新运行安装命令即可）");
  const meta = readMeta();
  if (meta) {
    await stopInternal(meta);
    await removeRegistration(meta);
  }
  rmSync(metaFile(), { force: true });
  rmSync(layout.app, { recursive: true, force: true });
  await retryFile(() => renameSync(prev, layout.app));
  // Let the restored version write the service template it knows how to read.
  const home = paths().root;
  const { label, port, offline, manager } = previous;
  const args = [cliEntry(layout.app), "service", "install", "--port", String(port), ...(offline ? ["--offline"] : [])];
  const result = run(process.execPath, args, {
    env: {
      ...env,
      HIFABU_HOME: home,
      HIFABU_PREFIX: layout.prefix,
      HIFABU_SERVICE_LABEL: label,
      HIFABU_SERVICE_MANAGER: manager,
      HIFABU_OFFLINE: offline ? "1" : "",
      VK_HOME: home,
      VERSEKIT_PREFIX: layout.prefix,
      VERSEKIT_SERVICE_LABEL: label,
      VERSEKIT_SERVICE_MANAGER: manager,
      VERSEKIT_OFFLINE: offline ? "1" : "",
    },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || "旧版后台服务未能恢复");
  return JSON.parse(result.stdout);
}

/**
 * 更新一次。`now` 为 true 时调用方已经决定不看空闲（CLI --now / 守护进程已判过）。
 * 返回 { updated, message, ... }；安装后自检失败时退回旧版本。
 */
export async function applyUpdate({ log = () => {}, env = process.env, requestId = null } = {}) {
  const layout = installLayout(env);
  if (!layout.installed) throw new Error("这份程序不是用安装命令装出来的（在源码目录里直接跑），没法自动更新：用 git pull");
  const meta = readMeta();
  const current = updates.buildInfo();
  const downloadFailed = (reason) => {
    const message = `[update] ${reason}，稍后再试`;
    log(message);
    updates.patchState({ last_check_error: { at: Date.now(), message } });
    return { ok: false, updated: false, rolledBack: false, message, reason };
  };
  let release;
  try {
    release = await updates.inspectRelease({ current, env });
  } catch (err) {
    if (err instanceof updates.ReleaseDownloadError) return downloadFailed(err.message);
    throw err;
  }
  const { check } = release;
  if (check.upToDate) return { ok: true, updated: false, message: "已是最新", version: current.version, display: updates.displayVersion(current), commit: current.commit };

  const previous = meta ?? { label: labelOf(env), manager: detectManager(env), port: DEFAULT_PORT, offline: false };
  const { port, offline } = previous;
  let work;
  const oldLabel = updates.displayVersion(current);
  const failed = (reason, extra = {}) => {
    const rolledBack = extra.restored !== false && !extra.untouched;
    const outcome = extra.untouched ? `继续运行 ${oldLabel}`
      : rolledBack ? `已回到 ${oldLabel}` : `未能恢复 ${oldLabel} 的后台服务`;
    const message = `自动更新失败，${outcome}：${reason}`;
    const payload = { error_code: "update_failed", from: current.commit, to: check.latest, from_version: current.version, reason, message };
    emit({ type: "update.failed", severity: "warn", payload, dedupeKey: requestId ? `update.failed:${requestId}` : null });
    updates.patchState({ last_failure: { at: Date.now(), from: current.commit, to: check.latest, from_version: current.version, reason, message } });
    log(message);
    return { ok: false, updated: false, rolledBack, message, reason, ...extra };
  };
  // 新进程用更新锁识别自动回滚窗口。保留到新版自检或回滚完成，连准备目录失败也要释放。
  takeLock();
  try {
    work = mkdtempSync(join(layout.prefix, ".update-"));
    updates.patchState({ in_progress: { since: Date.now(), to: check.latest } });
    log(`${check.message}，开始更新（${current.version} → ${check.latestVersion}）`);
    const installerName = updates.installerName(process.platform);
    const installer = join(work, installerName);
    try {
      writeFileSync(installer, await release.downloadInstaller(process.platform), { mode: 0o600 });
    } catch (err) {
      if (err instanceof updates.ReleaseDownloadError) return downloadFailed(err.message);
      return failed(err.message, { untouched: true });
    }

    const installEnv = {
      ...env,
      HIFABU_UPDATE: "1",
      HIFABU_NO_OPEN: "1",
      HIFABU_PREFIX: layout.prefix,
      HIFABU_PORT: String(port),
      HIFABU_OFFLINE: offline ? "1" : "",
      HIFABU_SERVICE_LABEL: previous.label === LEGACY_LABEL ? DEFAULT_LABEL : previous.label,
      ...(meta?.manager ? { HIFABU_SERVICE_MANAGER: meta.manager } : {}),
    };
    const r = await runInstall(installer, installEnv, log);
    if (r.code !== 0) {
      // 安装器在失败时自己回滚（旧程序放回、旧服务重新注册）。
      const why = /原因：(.*)/.exec(r.stderr)?.[1]?.trim() || r.stderr.trim().split("\n").pop() || `${installerName} 退出码 ${r.code}`;
      if (why.startsWith("下载失败：") && !r.stderr.includes("未能恢复升级前的后台服务")) return downloadFailed(why);
      return failed(why, r.stderr.includes("未能恢复升级前的后台服务") ? { restored: false } : {});
    }

    if (!(await waitHealthy(port, healthTimeoutMs(env)))) {
      const back = await restorePrev(layout, previous, env).catch((err) => ({ up: false, error: err.message }));
      return failed(`新版本起来后 ${Math.round(healthTimeoutMs(env) / 1000)} 秒内没通过自检（${HEALTH_PATH}）${back.up ? "" : `；退回时服务也没起来：${back.error ?? "请运行 hifabu service status 看看"}`}`, { restored: Boolean(back.up) });
    }

    rmSync(join(layout.prefix, "app.prev"), { recursive: true, force: true });
    const now = updates.buildInfo({ root: layout.app + sep });
    updates.patchState({
      last_update: { at: Date.now(), from: current.commit, from_version: updates.displayVersion(current), to: now.commit ?? check.latest, version: now.version, display: updates.displayVersion(now), commits: check.commits, notes: check.notes },
      last_failure: null,
      last_check_error: null,
    });
    const message = `已更新到 ${updates.displayVersion(now)}（数据、账号、登录都保留）`;
    log(message);
    return { ok: true, updated: true, message, version: now.version, display: updates.displayVersion(now), commit: now.commit, commits: check.commits, notes: check.notes };
  } finally {
    try {
      updates.patchState({ in_progress: null });
      if (work) rmSync(work, { recursive: true, force: true });
    } finally {
      rmSync(lockFile(), { force: true });
    }
  }
}

/**
 * 守护进程里要更新时用：另起一个脱离守护进程的 `hifabu update`，因为更新会停掉守护进程本身。
 * systemd 会把整个 cgroup 一起杀掉，所以那种情况用 systemd-run 让它出来单独成一个 unit。
 */
export function startDetachedUpdate({ env = process.env, requestId = null, onFailure = () => {} } = {}) {
  const layout = installLayout(env);
  if (!layout.installed) throw new Error("这份程序不是用安装命令装出来的，没法自动更新");
  mkdirSync(paths().state, { recursive: true, mode: 0o700 });
  const args = [process.execPath, cliEntry(), "update", "--now", ...(requestId ? ["--detached-update", requestId] : [])];
  const childEnv = { ...process.env, ...serviceEnvVars(env) };
  const message = "已开始更新：服务会短暂重启，几十秒后回来；结果看系统页「设备」里这台电脑的版本";
  if (process.platform === "win32" && readMeta()?.manager === "schtasks") {
    ensureTaskDir();
    const launcher = join(taskDir(), `update-${randomUUID()}.js`);
    const vars = { ...serviceEnvVars(env), HIFABU_HOME: paths().root };
    for (const name of ["HIFABU_UPDATE_API", "HIFABU_UPDATE_HEALTH_TIMEOUT_MS"]) {
      const value = readEnv(name, env);
      if (value) vars[name] = value;
    }
    writeFileSync(launcher, renderWindowsLauncher({ args: args.slice(1), vars, temporary: true }));
    try {
      const pid = startWindowsLauncher(launcher, "启动更新进程");
      return { started: true, pid, message };
    } catch (err) {
      rmSync(launcher, { force: true });
      throw err;
    }
  }
  const fd = openSync(paths().log, "a", 0o600);
  let child;
  const viaSystemd = readMeta()?.manager === "systemd" && run("systemd-run", ["--version"]).status === 0;
  try {
    const options = { detached: true, windowsHide: true, stdio: ["ignore", fd, fd], env: childEnv };
    if (viaSystemd) {
      child = spawn("systemd-run", ["--user", "--collect", ...(requestId ? ["--wait"] : []), `--unit=hifabu-update-${Date.now()}`, ...args], options);
    } else {
      child = spawn(args[0], args.slice(1), options);
    }
  } finally {
    closeSync(fd);
  }
  child.once("error", onFailure);
  if (requestId) child.once("exit", (code, signal) => {
    if (code !== 0) onFailure(new Error(signal ? `更新进程收到 ${signal}` : `更新进程退出码 ${code}`));
  });
  child.unref();
  return { started: true, pid: child.pid, message };
}
