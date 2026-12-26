import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { renderWindowsInstaller } from "../../deploy/hifabu/publish-release.mjs";
import { legacyWindowsTemplate, useLegacyEntry } from "../../packages/core/test/install-fixtures.mjs";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const json = (value) => JSON.stringify(value, null, 2) + "\n";
const listen = (server) => new Promise((done) => server.listen(0, "127.0.0.1", done));
const close = (server) => new Promise((done) => server.close(done));
const powershell = (command, options = {}) => {
  // PowerShell serializes progress to stderr when launched with -EncodedCommand.
  const script = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; $ProgressPreference = 'SilentlyContinue'; " + command;
  return exec("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
  ], { windowsHide: true, timeout: 120_000, ...options });
};

test("ACC-win-04 / ACC-win-09 Windows PowerShell 5.1 installs, upgrades and rolls back using a local release", {
  skip: process.platform !== "win32" && "requires Windows Task Scheduler",
  timeout: 400_000,
}, async (t) => {
  const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "Hifabu 安装测试 ")));
  const files = new Map();
  const requested = [];
  const source = createServer((req, res) => {
    requested.push(req.url);
    const bytes = files.get(req.url);
    if (!bytes) return res.writeHead(404).end();
    // Match the download server that served .ps1 without a charset.
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": Buffer.byteLength(bytes) }).end(bytes);
  });
  const busyPort = createServer((req, res) => res.writeHead(503).end());
  const oldPath = (await powershell("[Environment]::GetEnvironmentVariable('Path', 'User')")).stdout.trim();
  const prefix = join(scratch, "program files");
  const home = join(scratch, "user data");
  const failedPrefix = join(scratch, "failed program files");
  const failedHome = join(scratch, "failed user data");
  const label = "Hifabu-install-" + randomUUID();
  const failedLabel = label + "-failed";
  const node = join(prefix, "node", "node.exe");
  const app = join(prefix, "app");
  const cliDir = join(app, "packages", "cli", "src");
  const installedCli = () => join(cliDir, existsSync(join(cliDir, "hifabu.mjs")) ? "hifabu.mjs" : "vk.mjs");
  const launcher = join(prefix, "bin", "hifabu.cmd");
  const db = join(home, ".local", "state", "versekit", "vk.db");
  const queryTask = async (name) => {
    try {
      await exec("schtasks.exe", ["/Query", "/TN", name], { windowsHide: true });
      return true;
    } catch (error) {
      if (error.code !== 1) throw error;
      return false;
    }
  };
  let service;
  let primaryError;
  try {
    await listen(source);
    await listen(busyPort);
    const url = `http://127.0.0.1:${source.address().port}`;
    const occupied = busyPort.address().port;
    const env = {
      ...process.env,
      HIFABU_PREFIX: prefix,
      HIFABU_HOME: home,
      HIFABU_INSTALL_TEST: "1",
      HIFABU_DOWNLOAD_URL: url,
      HIFABU_SERVICE_LABEL: label,
      HIFABU_SERVICE_MANAGER: "schtasks",
      HIFABU_PORT: String(occupied),
      HIFABU_NO_OPEN: "1",
      HIFABU_OFFLINE: "1",
      HIFABU_UPDATE_API: url,
      HIFABU_UPDATE_HEALTH_TIMEOUT_MS: "4000",
      HIFABU_UPDATE_START_DELAY_MS: "600000",
    };
    // 真的经 bin/hifabu.cmd 运行，更新过程中这份脚本会被替换。
    const viaLauncher = (args) => exec("cmd.exe", ["/d", "/s", "/c", `""${launcher}" ${args}"`], {
      env, windowsHide: true, windowsVerbatimArguments: true, timeout: 120_000,
    });
    const command = async (...args) => JSON.parse((await exec(node, [installedCli(), ...args], {
      env, windowsHide: true, timeout: 70_000,
    })).stdout);
    service = (...args) => command("service", ...args);
    assert.equal((await powershell("$PSVersionTable.PSVersion.ToString(2)")).stdout.trim(), "5.1");
    const oneLine = (path) => `irm ($env:HIFABU_DOWNLOAD_URL + '${path}') | iex`;
    const entry = oneLine("/install.ps1");
    const assertChineseOutput = (result, { floating, port }) => {
      assert.equal(result.stderr, "");
      const lines = result.stdout.split(/\r?\n/);
      if (floating) assert.equal(lines[0], "› 正在下载 latest.json");
      for (const line of [
        "› lark-cli 在 Windows 上暂不可用，已跳过",
        "› 正在初始化数据库（hifabu init）",
        "› 正在等待控制台（最多 30 秒）",
      ]) assert.ok(lines.includes(line), result.stdout);
      assert.ok(lines.includes(`装好了，控制台地址 http://127.0.0.1:${port}，终端可以关了`), result.stdout);
    };
    const tar = (...args) => execFileSync(join(process.env.SystemRoot, "System32", "tar.exe"), args, {
      cwd: scratch, windowsHide: true,
    });
    const setAsset = (path, data, tamper = false) => {
      files.set(path, tamper ? Buffer.from("wrong download") : data);
      return { url: url + path, sha256: sha(data), size: data.length };
    };

    const nodeArchiveDir = `node-${process.version}-win-x64`;
    const nodeAssetPath = `/deps/${nodeArchiveDir}.zip`;
    const nodeDir = join(scratch, nodeArchiveDir);
    mkdirSync(nodeDir);
    copyFileSync(process.execPath, join(nodeDir, "node.exe"));
    const nodeZip = join(scratch, `${nodeArchiveDir}.zip`);
    tar("-a", "-cf", basename(nodeZip), basename(nodeDir));
    const nodeBytes = readFileSync(nodeZip);
    const componentDir = join(scratch, "component-fixture");
    mkdirSync(componentDir);
    copyFileSync(process.execPath, join(componentDir, "biliup.exe"));
    const componentZip = join(scratch, "biliup.zip");
    tar("-a", "-cf", basename(componentZip), "-C", basename(componentDir), "biliup.exe");
    const componentBytes = readFileSync(componentZip);
    const appDir = join(scratch, "app-fixture");
    mkdirSync(appDir);
    cpSync(join(root, "packages"), join(appDir, "packages"), {
      recursive: true,
      filter: (path) => !["test", "node_modules"].includes(basename(path)),
    });
    const appCli = join(appDir, "packages", "cli", "src", "hifabu.mjs");
    const cliSource = readFileSync(appCli, "utf8");
    const template = readFileSync(join(root, "deploy", "hifabu", "install-template.ps1"));
    const notes = "发版说明：中文与全角标点。";
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const handlers = join(appDir, "packages", "core", "src", "handlers.mjs");
    const handlersSource = readFileSync(handlers, "utf8");
    const sourceDir = dirname(appCli);
    const legacyFiles = ["hifabu.mjs", "vk.mjs", "vk-alias.mjs", "entry.mjs"].map((name) => [join(sourceDir, name), readFileSync(join(sourceDir, name))]);
    const publish = (version, { badDigest = false, badStart = false, badHealth = false, missingBiliup = false, legacy = false } = {}) => {
      for (const [file, contents] of legacyFiles) writeFileSync(file, contents);
      const nowHandler = "now: () => ({ ...store.statusSnapshot() }),";
      assert.ok(handlersSource.includes(nowHandler));
      writeFileSync(handlers, badHealth ? handlersSource.replace(nowHandler, 'now: () => { throw new Error("broken health"); },') : handlersSource);
      writeFileSync(join(appDir, "package.json"), json({ ...pkg, version }));
      const anchor = "if (!data.up) process.exitCode = 1;";
      assert.ok(cliSource.includes(anchor));
      writeFileSync(appCli, badStart ? cliSource.replace(anchor, 'throw new Error("fixture: failure after registration");') : cliSource);
      if (legacy) useLegacyEntry(appDir);
      const archive = join(scratch, "app.tar.gz");
      tar("-czf", basename(archive), basename(appDir));
      const manifest = {
        schema: "hifabu.release/1",
        version,
        commit: sha(version).slice(0, 40),
        notes,
        app: setAsset(`/${version}/app.tar.gz`, readFileSync(archive), badDigest),
        node: { version: process.version, files: { "win32-x64": setAsset(nodeAssetPath, nodeBytes) } },
        components: {
          biliup: missingBiliup
            ? { missing: { "win32-x64": "upstream-unavailable" }, files: {} }
            : { files: { "win32-x64": setAsset("/biliup.zip", componentBytes) } },
          "lark-cli": { missing: { "win32-x64": "upstream-unavailable" }, files: {} },
        },
      };
      const manifestText = json(manifest);
      const installer = renderWindowsInstaller(legacy ? Buffer.from(legacyWindowsTemplate(template.toString("utf8"))) : template, manifest);
      files.set("/install.ps1", readFileSync(join(root, "install.ps1")));
      files.set(`/${version}/manifest.json`, manifestText);
      files.set(`/${version}/install.ps1`, installer);
      files.set(`/${version}/SHA256SUMS`, `${sha(manifestText)}  manifest.json\n${sha(installer)}  install.ps1\n`);
      files.set("/latest.json", json({ version, manifest: `${version}/manifest.json`, sha256: sha(manifestText) }));
    };

    publish("97.0.0", { badDigest: true, missingBiliup: true });
    await assert.rejects(powershell(entry, { env: {
      ...env, HIFABU_PREFIX: failedPrefix, HIFABU_HOME: failedHome, HIFABU_SERVICE_LABEL: failedLabel,
    } }), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /SHA-256 校验不通过/);
      assert.match(error.stdout, /biliup 在 Windows 上暂不可用/);
      return true;
    });
    assert.ok(!requested.includes("/biliup.zip"));
    assert.ok(!await queryTask(failedLabel));
    assert.ok(!existsSync(failedPrefix));
    assert.ok(!existsSync(failedPrefix + ".install.lock"));

    publish("97.0.1", { legacy: true });
    const installRequestStart = requested.length;
    const installed = await powershell(entry, { env });
    assert.ok(requested.slice(installRequestStart).includes(nodeAssetPath));
    t.diagnostic("首次安装输出\n" + installed.stdout.trim());
    const status = await service("status");
    assertChineseOutput(installed, { floating: true, port: status.port });
    assert.ok(status.running && status.reachable);
    assert.notEqual(status.port, occupied);
    assert.match(installed.stdout, /端口 .* 被占用，改用/);
    assert.match(installed.stdout.trim().split(/\r?\n/).at(-1), new RegExp(`127\\.0\\.0\\.1:${status.port}.*终端可以关了`));
    assert.equal((await fetch(status.url + "/today")).status, 200);
    assert.ok(await queryTask(label));
    for (const path of [node, installedCli(), db, join(prefix, "bin", "biliup.exe"), join(prefix, "bin", "hifabu.cmd")]) {
      assert.ok(existsSync(path), path);
    }
    const entries = async () => (await powershell("[Environment]::GetEnvironmentVariable('Path', 'User')"))
      .stdout.trim().split(";").filter((entry) => entry.toLowerCase() === join(prefix, "bin").toLowerCase());
    assert.equal((await entries()).length, 1);
    const group = await command("group", "add", "Windows 升级验证");
    assert.ok(group.id);
    const build = () => JSON.parse(readFileSync(join(prefix, "app", ".versekit-build.json"), "utf8"));
    for (const directory of [dirname(db), join(home, ".config", "versekit"), join(home, ".config", "versekit", "credentials"),
      join(dirname(db), "browser")]) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "keep.txt"), directory);
    }

    // 旧版程序包只有 vk.mjs。安装阶段失败和安装后自检失败，都要回到能用的旧版。
    const assertLegacy = async () => {
      assert.equal(build().version, "97.0.1");
      assert.ok(existsSync(join(cliDir, "vk.mjs")) && !existsSync(join(cliDir, "hifabu.mjs")));
      const current = JSON.parse((await viaLauncher("service restart")).stdout);
      assert.ok(current.running && current.reachable);
      assert.equal((await fetch(current.url + "/api/now")).status, 200);
      await assert.rejects(viaLauncher("unknown-command"), { code: 2 });
    };
    await assertLegacy();
    const legacyLauncher = readFileSync(launcher, "utf8");
    publish("97.0.11", { badStart: true });
    await assert.rejects(powershell(entry, { env }), (error) => {
      assert.match(error.stderr, /fixture: failure after registration/);
      assert.match(error.stdout, /已恢复升级前的后台服务/);
      return true;
    });
    assert.equal(readFileSync(launcher, "utf8"), legacyLauncher);
    await assertLegacy();
    publish("97.0.12", { badHealth: true });
    await assert.rejects(viaLauncher("update --now"), (error) => {
      assert.equal(error.code, 1, error.stdout + error.stderr);
      const result = JSON.parse(error.stdout);
      assert.equal(result.rolledBack, true, error.stdout);
      assert.match(result.reason, /\/api\/now/);
      return true;
    });
    assert.notEqual(readFileSync(launcher, "utf8"), legacyLauncher);
    await assertLegacy();

    publish("97.0.2", { missingBiliup: true });
    const marker = requested.length;
    const upgraded = await powershell(oneLine("/97.0.2/install.ps1"), { env });
    assertChineseOutput(upgraded, { floating: false, port: (await service("status")).port });
    t.diagnostic("升级输出\n" + upgraded.stdout.trim());
    assert.match(upgraded.stdout, /已升级 97\.0\.1 → 97\.0\.2/);
    assert.ok(!requested.slice(marker).includes("/biliup.zip"));
    assert.equal(build().version, "97.0.2");
    assert.ok(existsSync(join(cliDir, "hifabu.mjs")) && existsSync(join(cliDir, "vk.mjs")));
    assert.equal((await viaLauncher("--help")).stderr, "");
    assert.ok((await command("group", "list")).groups.some(({ id }) => id === group.id));
    const { checks } = await command("doctor");
    const expectUnavailable = (id, name) => assert.deepEqual(checks.find((check) => check.id === id), {
      id, ok: false, detail: `${name} 在 Windows 上暂不可用`,
    });
    expectUnavailable("biliup", "biliup");
    expectUnavailable("channel_feishu", "lark-cli");
    const featureChecks = await exec(node, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import bili from "./packages/adapter-bilibili/src/index.mjs";
      import feishu from "./packages/channel-feishu/src/index.mjs";
      const biliup = "biliup 在 Windows 上暂不可用";
      const lark = "lark-cli 在 Windows 上暂不可用";
      assert.equal(bili.ready(), biliup);
      await assert.rejects(bili.publish({}), { code: "component_missing", message: biliup });
      await assert.rejects(bili.check({}), { code: "component_missing", message: biliup });
      assert.equal(feishu.installed(), false);
      assert.equal(feishu.ready(), lark);
      await assert.rejects(feishu.createAppStart(), { code: "component_unsupported", message: lark });
      await assert.rejects(feishu.status(), { code: "component_unsupported", message: lark });
      assert.deepEqual(await feishu.probeEvents(), { ok: false, detail: lark, url: null });
    `], { cwd: app, env, windowsHide: true, timeout: 10_000 });
    assert.equal(featureChecks.stdout, "");
    assert.equal((await entries()).length, 1);
    assert.ok(existsSync(db));
    for (const directory of [dirname(db), join(home, ".config", "versekit"), join(home, ".config", "versekit", "credentials"),
      join(dirname(db), "browser")]) {
      assert.equal(readFileSync(join(directory, "keep.txt"), "utf8"), directory);
    }

    for (const path of ["/install.ps1", "/97.0.2/install.ps1"]) {
      const response = await fetch(url + path);
      assert.equal(response.status, 200);
      const savedInstaller = join(scratch, "saved-install.ps1");
      writeFileSync(savedInstaller, Buffer.from(await response.arrayBuffer()));
      const reinstalled = await exec("powershell.exe", [
        "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", savedInstaller,
      ], { env, windowsHide: true, timeout: 120_000 });
      assertChineseOutput(reinstalled, { floating: path === "/install.ps1", port: (await service("status")).port });
      assert.ok(reinstalled.stdout.split(/\r?\n/).includes("› 已重新安装 97.0.2（数据、配置、凭证和登录保留）"));
      const manifest = JSON.parse(readFileSync(join(app, "release-manifest.json"), "utf8"));
      assert.equal(manifest.notes, notes);
    }

    publish("97.0.3", { badStart: true });
    await assert.rejects(powershell(entry, { env }), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /fixture: failure after registration/);
      assert.match(error.stdout, /已恢复升级前的后台服务/);
      return true;
    });
    assert.equal(build().version, "97.0.2");
    assert.ok((await service("status")).reachable);
    assert.equal((await entries()).length, 1);
    await service("uninstall", "--service-only");
    assert.ok(!await queryTask(label));
    assert.equal((await entries()).length, 0);
  } catch (error) {
    primaryError = error;
    if (error.stdout) t.diagnostic(error.stdout.trim());
    if (error.stderr) t.diagnostic(error.stderr.trim());
    throw error;
  } finally {
    if (service && await queryTask(label)) {
      await service("uninstall", "--service-only").catch((error) => t.diagnostic(error.message));
    }
    for (const name of [label, failedLabel]) {
      if (await queryTask(name)) {
        await exec("schtasks.exe", ["/End", "/TN", name], { windowsHide: true }).catch(() => {});
        await exec("schtasks.exe", ["/Delete", "/TN", name, "/F"], { windowsHide: true });
      }
    }
    await powershell("[Environment]::SetEnvironmentVariable('Path', $env:HIFABU_TEST_OLD_PATH, 'User')", {
      env: { ...process.env, HIFABU_TEST_OLD_PATH: oldPath },
    });
    await close(source);
    await close(busyPort);
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
    } catch (error) {
      if (!primaryError) throw error;
      t.diagnostic(`Fixture cleanup: ${error.message}`);
    }
  }
});
