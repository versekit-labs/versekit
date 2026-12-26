// ACC-brand-07：新入口 hifabu.mjs、转发文件 vk.mjs，以及两种系统的启动脚本。
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { cliEntry } from "../src/entry.mjs";
import { LEGACY_WINDOWS_LAUNCHER, shellLauncher, windowsLauncher } from "../../core/test/install-fixtures.mjs";
import { stopTestServices, testServiceProcesses } from "../../../scripts/ci/test-service-processes.mjs";

const windows = process.platform === "win32";
const root = mkdtempSync(join(tmpdir(), "vk-entry-"));
after(() => rmSync(root, { recursive: true, force: true }));
const entryOf = (name) => fileURLToPath(new URL(`../src/${name}`, import.meta.url));
const envOf = (home) => ({ ...process.env, HOME: home, HIFABU_HOME: home, HIFABU_OFFLINE: "1", HIFABU_NO_BROWSER: "1",
  HIFABU_UPDATE_API: "http://127.0.0.1:1", HIFABU_UPDATE_START_DELAY_MS: "600000" });

const freePort = () => new Promise((resolve) => {
  const server = createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

/** 程序目录里只放会报出自己名字和参数的入口。 */
function fakeApp(name, entries, body = "") {
  const prefix = join(root, name);
  const source = join(prefix, "app", "packages", "cli", "src");
  mkdirSync(source, { recursive: true });
  mkdirSync(join(prefix, "bin"));
  for (const entry of entries) {
    writeFileSync(join(source, entry), `${body}
console.log(JSON.stringify([${JSON.stringify(entry)}, ...process.argv.slice(2)]));
process.exitCode = 7;
`);
  }
  return prefix;
}

test("cliEntry 优先新入口，旧版目录用 vk.mjs，换目录后重新解析", () => {
  const prefix = fakeApp("resolve", ["vk.mjs"]);
  const app = join(prefix, "app");
  const at = (name) => join(app, "packages", "cli", "src", name);
  assert.equal(cliEntry(app), at("vk.mjs"));
  writeFileSync(at("hifabu.mjs"), "");
  assert.equal(cliEntry(app), at("hifabu.mjs"));
  rmSync(at("hifabu.mjs"));
  assert.equal(cliEntry(app), at("vk.mjs"));
  assert.equal(cliEntry(), entryOf("hifabu.mjs"));
});

test("经 vk.mjs 运行普通命令和错误命令，stdout、stderr、退出码与新入口一致", () => {
  const home = join(root, "commands");
  mkdirSync(home);
  const run = (entry, args) => {
    const { status, signal, stdout, stderr } = spawnSync(process.execPath, ["--no-warnings", entryOf(entry), ...args], { env: envOf(home), encoding: "utf8" });
    return { status, signal, stdout, stderr };
  };
  for (const [args, code] of [
    [["group", "list"], 1], // 还没有初始化
    [["init", "--human"], 0],
    [["--help"], 0],
    [["commands", "--json"], 0],
    [["version", "--json"], 0],
    [["unknown-command"], 2],
    [["work", "show"], null],
  ]) {
    if (args[0] === "init") run("hifabu.mjs", args); // 首次初始化的输出不同，比较重复运行
    const current = run("hifabu.mjs", args);
    if (code !== null) assert.equal(current.status, code, `${args.join(" ")}: ${current.stdout}${current.stderr}`);
    else assert.notEqual(current.status, 0);
    assert.deepEqual(run("vk.mjs", args), current, args.join(" "));
  }
});

test("经 vk.mjs 运行 serve：同一个进程监听，收到信号后的退出方式与新入口一致", { timeout: 60000 }, async (t) => {
  const serve = async (entry) => {
    const home = join(root, `serve-${entry}`);
    mkdirSync(home);
    assert.equal(spawnSync(process.execPath, [entryOf(entry), "init"], { env: envOf(home) }).status, 0);
    const port = await freePort();
    const child = spawn(process.execPath, ["--no-warnings", entryOf(entry), "serve", "--offline", "--port", String(port)], { env: envOf(home), windowsHide: true });
    t.after(() => child.kill("SIGKILL"));
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    let status;
    for (const end = Date.now() + 20000; status !== 200 && Date.now() < end && child.exitCode === null;) {
      status = await fetch(`http://127.0.0.1:${port}/today`).then((res) => res.status, () => null);
      if (status !== 200) await sleep(100);
    }
    assert.equal(status, 200, output);
    const ready = JSON.parse(readFileSync(join(home, ".local", "state", "versekit", "daemon.json"), "utf8"));
    assert.equal(ready.pid, child.pid, "转发文件不能另起子进程");
    assert.deepEqual(testServiceProcesses([home]).map(({ pid, entry, action }) => ({ pid, entry, action })), [{ pid: child.pid, entry, action: "serve" }]);
    child.kill("SIGTERM");
    return exited;
  };
  const [current, legacy] = await Promise.all([serve("hifabu.mjs"), serve("vk.mjs")]);
  assert.deepEqual(legacy, current);
});

test("CLI 自动拉起后台进程时用新入口", { timeout: 60000 }, async (t) => {
  const home = join(root, "detach");
  mkdirSync(home);
  const run = (...args) => spawnSync(process.execPath, ["--no-warnings", entryOf("vk.mjs"), ...args], { env: envOf(home), encoding: "utf8" });
  t.after(() => stopTestServices([home]));
  assert.equal(run("init").status, 0);
  const started = run("serve", "--detach", "--port", String(await freePort()));
  assert.equal(started.status, 0, started.stdout + started.stderr);
  assert.deepEqual(testServiceProcesses([home]).map(({ entry, action }) => [entry, action]), [["hifabu.mjs", "serve"]]);
});

test("macOS / Linux 启动脚本：优先新入口，只有 vk.mjs 时用旧入口", { skip: windows && "requires sh" }, () => {
  for (const [name, entries, expected] of [
    ["sh both", ["hifabu.mjs", "vk.mjs"], "hifabu.mjs"],
    ["sh legacy", ["vk.mjs"], "vk.mjs"],
  ]) {
    const prefix = fakeApp(name, entries);
    mkdirSync(join(prefix, "node", "bin"), { recursive: true });
    symlinkSync(process.execPath, join(prefix, "node", "bin", "node"));
    const launcher = join(prefix, "bin", "hifabu");
    writeFileSync(launcher, shellLauncher());
    chmodSync(launcher, 0o755);
    symlinkSync("hifabu", join(prefix, "bin", "vk"));
    for (const [command, stderr] of [["hifabu", ""], ["vk", "vk 已改名为 hifabu\n"]]) {
      const result = spawnSync(join(prefix, "bin", command), ["a b", "", "$HOME"], { encoding: "utf8" });
      assert.deepEqual(JSON.parse(result.stdout), [expected, "a b", "", "$HOME"]);
      assert.equal(result.stderr, stderr);
      assert.equal(result.status, 7);
    }
  }
});

const windowsTemplate = readFileSync(new URL("../../../deploy/hifabu/install-template.ps1", import.meta.url), "utf8");

test("Windows 启动脚本：旧脚本运行中被替换时，cmd 按旧偏移读到的是退出语句", () => {
  const launcher = windowsLauncher(windowsTemplate);
  assert.match(launcher, /^[\x00-\x7f]*$/);
  for (const newline of ["\n", "\r\n"]) {
    const old = LEGACY_WINDOWS_LAUNCHER.replaceAll("\n", newline);
    const resumed = launcher.slice(old.lastIndexOf("exit /b"));
    assert.match(resumed, /^ *exit \/b %ERRORLEVEL%\r\n/);
  }
});

test("Windows 启动脚本：优先新入口，只有 vk.mjs 时用旧入口，更新中被替换也保留退出码", { skip: !windows && "requires cmd.exe" }, () => {
  const run = (prefix) => {
    const result = spawnSync("cmd.exe", ["/d", "/s", "/c", `""${join(prefix, "bin", "hifabu.cmd")}" "a b" c"`], { encoding: "utf8", windowsVerbatimArguments: true });
    assert.equal(result.stderr, "");
    assert.equal(result.status, 7);
    return result.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  };
  const prepare = (name, entries, launcher, body) => {
    const prefix = fakeApp(name, entries, body);
    mkdirSync(join(prefix, "node"));
    copyFileSync(process.execPath, join(prefix, "node", "node.exe"));
    writeFileSync(join(prefix, "bin", "hifabu.cmd"), launcher);
    return prefix;
  };
  const launcher = windowsLauncher(windowsTemplate);
  assert.deepEqual(run(prepare("cmd both", ["hifabu.mjs", "vk.mjs"], launcher)), [["hifabu.mjs", "a b", "c"]]);
  assert.deepEqual(run(prepare("cmd legacy", ["vk.mjs"], launcher)), [["vk.mjs", "a b", "c"]]);
  for (const newline of ["\n", "\r\n"]) {
    const next = join(root, `next-${newline.length}.cmd`);
    writeFileSync(next, launcher);
    const prefix = prepare(`cmd replaced ${newline.length}`, ["vk.mjs"], LEGACY_WINDOWS_LAUNCHER.replaceAll("\n", newline),
      `import { copyFileSync } from "node:fs"; copyFileSync(${JSON.stringify(next)}, new URL("../../../../bin/hifabu.cmd", import.meta.url));`);
    assert.deepEqual(run(prefix), [["vk.mjs", "a b", "c"]]);
  }
});
