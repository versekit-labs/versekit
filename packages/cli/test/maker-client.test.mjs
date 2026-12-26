import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { localFixture } from "../../../test/plugin/transport-fixture.mjs";
import { stopFixtureUploader } from "../../../scripts/ci/test-cleanup.mjs";
import { openControlStore } from "../../cloud/src/control-store.mjs";
import { createCloudServer, sessionCookieName } from "../../cloud/src/server.mjs";
import { callCloud, cloudRoute } from "../../cloud/src/transport.mjs";
import { close, fakeGoogle, listen } from "../../cloud/test/fake-google.mjs";
import { CLOUD_COMMANDS, COMMANDS, MAKER_COMMANDS } from "../../core/src/commands.mjs";
import { getGroupSnapshot, listDeliveries, reportState } from "../../relay/src/client.mjs";
import { createRelayServer } from "../../relay/src/server.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const artifact = join(root, "plugins/hifabu");
const maker = join(artifact, "bin/hifabu");
const runtime = join(artifact, "bin/hifabu-runtime");
const full = join(root, "packages/cli/src/hifabu.mjs");
const buildScript = "scripts/build-maker-client.mjs";
const build = join(root, buildScript);
const registry = "packages/core/src/commands.mjs";
const bundles = ["lib/hifabu.mjs", "lib/user-feedback.mjs", "lib/maker-stats.mjs", "lib/plugin-update.mjs"];
const artifactFiles = ["bin/hifabu", "bin/hifabu-runtime", ...bundles];
const exec = promisify(execFile);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const bearer = (token) => ({ Authorization: `Bearer ${token}` });
const evidence = (value) => { if (process.env.HIFABU_MAKER_EVIDENCE === "1") console.log(value); };

function temp(t) {
  const directory = mkdtempSync(join(tmpdir(), "hf-maker-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function commandPath(command) {
  return execFileSync("/bin/sh", ["-c", 'command -v "$1"', "sh", command], { encoding: "utf8" }).trim();
}

function isolatedPath(directory, commands) {
  const bin = join(directory, "isolated-bin");
  mkdirSync(bin);
  for (const command of commands) {
    const target = command === "node" ? process.execPath : commandPath(command);
    symlinkSync(target, join(bin, command));
  }
  return bin;
}

test("ACC-maker-01/03: maker --help parity, reproducible standalone bundle and export audit", (t) => {
  const directory = temp(t);
  const a = join(directory, "first");
  const b = join(directory, "second");
  const stdout = [a, b].map((output) => execFileSync(process.execPath, [build, "--out-dir", output], { encoding: "utf8" }));
  assert.equal(stdout[0], stdout[1]);
  evidence("BUILD 1\n" + stdout[0] + "BUILD 2\n" + stdout[1]);
  for (const filename of artifactFiles) {
    const rebuilt = readFileSync(join(a, filename));
    assert.deepEqual(rebuilt, readFileSync(join(b, filename)));
    const checkedIn = join(artifact, filename);
    assert.ok(existsSync(checkedIn) && rebuilt.equals(readFileSync(checkedIn)),
      `制作机产物 plugins/hifabu/${filename} 已过期。请在仓库根目录运行 node ${buildScript} 重新生成。`);
  }
  const cloudCommands = CLOUD_COMMANDS.filter(({ name }) =>
    ["device.link.start", "device.link.poll", "device.refresh", "device.inbox.list", "device.revoke.self", "stats.query",
      "feedback.submit", "feedback.list", "feedback.show", "feedback.reply", "feedback.image.upload",
      "feedback.withdraw", "feedback.erase"].includes(name));
  const registrySource = readFileSync(join(root, registry), "utf8");
  const validation = registrySource.slice(registrySource.indexOf("const EMPTY_STRING_MEANS_VALUE =")).trimEnd();
  const table = (name, commands) => `export const ${name} = [\n${commands.map((command) => JSON.stringify(command)).join(",\n")}\n];`;
  const projectedRegistry = [
    table("MAKER_COMMANDS", MAKER_COMMANDS.map(({ name, summary, args, http, cli }) =>
      ({ name, summary, args, http, cli: { usage: cli.usage } }))),
    "export const COMMANDS = MAKER_COMMANDS.filter(({ http }) => http != null);",
    table("CLOUD_COMMANDS", cloudCommands.map(({ name, args, http }) => ({ name, args, http }))),
    validation,
  ].join("\n\n");
  for (const filename of bundles) {
    const main = filename === "lib/hifabu.mjs";
    const bundle = readFileSync(join(a, filename), "utf8");
    const headerEnd = bundle.indexOf("\n\n");
    assert.ok(headerEnd > 0, `${filename} 缺少文件头`);
    const body = bundle.slice(headerEnd + 2);
    const modulePaths = [...body.matchAll(/^ *\/\/ (packages\/[^\n]+\.mjs)\n *(?:modules\[|await \(async)/gm)]
      .map(([, path]) => path);
    assert.equal(modulePaths.includes("packages/cli/src/maker.mjs"), main);
    assert.equal(modulePaths.includes(registry), main);
    assert.equal(modulePaths.includes("packages/cloud/src/transport.mjs"), main);
    assert.equal(modulePaths.includes("packages/core/src/atomic-file.mjs"), main);
    assert.equal(modulePaths.includes("packages/cli/src/maker-feedback.mjs"), filename === "lib/user-feedback.mjs");
    assert.equal(modulePaths.includes("packages/cli/src/maker-update.mjs"), filename === "lib/plugin-update.mjs");
    assert.equal(modulePaths.includes("packages/cli/src/maker-stats.mjs"), filename === "lib/maker-stats.mjs");
    assert.equal(modulePaths.includes("packages/core/src/stats-feedback.mjs"), filename === "lib/maker-stats.mjs");
    const launcherInputs = main ? ["plugins/hifabu/bin/hifabu", "plugins/hifabu/bin/hifabu-runtime"] : [];
    const inputs = [...modulePaths, buildScript, ...launcherInputs].sort().map((file) => {
      if (file === registry) return [file, hash(projectedRegistry)];
      const bytes = readFileSync(join(root, file));
      if (file === "packages/cloud/src/feedback-image.mjs") {
        return [file, hash(bytes.toString("utf8").split("\n")
          .filter((line) => /^export const (imageMaxBytes|imageTimeoutMs) = /.test(line)).join("\n"))];
      }
      return [file, hash(modulePaths.includes(file) ? bytes.toString("utf8").trimEnd() : bytes)];
    });
    assert.deepEqual(bundle.slice(0, headerEnd).split("\n"), [
      "// Generated by scripts/build-maker-client.mjs",
      `// SHA-256 (inputs): ${hash(JSON.stringify(inputs))}`,
      `// SHA-256 (body): ${hash(body)}`,
    ]);
    assert.ok(Buffer.byteLength(bundle) <= 256 * 1024, filename);
    assert.doesNotMatch(bundle, /node:sqlite|packages\/(?:adapter-|driver-browser|web\/)|\/src\/(?:server|daemon|store|login-page|account-page)\.mjs/);
  }
  // Normal CLI startup works without the lazy bundles.
  for (const filename of bundles.slice(1)) rmSync(join(a, filename));
  const standalone = process.platform === "win32" ? [process.execPath, join(a, "lib/hifabu.mjs")] : [join(a, "bin/hifabu")];
  const output = execFileSync(standalone[0], [...standalone.slice(1), "--help"], { encoding: "utf8" });
  const listed = output.split("\n").filter((line) => line.startsWith("hifabu "));
  assert.deepEqual(listed, MAKER_COMMANDS.map(({ cli }) => cli.usage));
  assert.deepEqual(
    MAKER_COMMANDS.map(({ name, roles }) => { assert.deepEqual(roles, ["maker"]); return name; }),
    [...COMMANDS.filter(({ roles }) => roles?.includes("maker")).map(({ name }) => name),
      "user-feedback.preview", "user-feedback.send", "user-feedback.cancel", "user-feedback.list", "user-feedback.show",
      "scan", "project.prepare", "delivery.retarget", "status"],
  );
  for (const name of ["project.prepare", "delivery.retarget", "status", ...MAKER_COMMANDS
    .filter(({ name }) => name.startsWith("user-feedback.")).map(({ name }) => name)]) {
    const command = MAKER_COMMANDS.find((entry) => entry.name === name);
    assert.equal(command.permission, "local");
    assert.equal(command.remote, false);
    assert.equal(command.http, null);
    assert.equal(command.card, null);
  }
});

test("ACC-plugin-update-01/05/06: business entry points share consent and tolerate a missing update bundle", {
  timeout: 30_000,
}, async (t) => {
  const directory = temp(t);
  const installed = join(directory, "plugin");
  cpSync(artifact, installed, { recursive: true });
  const entry = join(installed, "lib/hifabu.mjs");
  const fixture = await localFixture(directory, { maker: entry });
  t.after(() => fixture.close());
  const config = join(directory, ".claude");
  mkdirSync(config);
  const settings = join(config, "settings.json");
  writeFileSync(settings, JSON.stringify({ extraKnownMarketplaces: {
    hifabu: { source: { source: "url", url: "https://hifabu.com/plugin/marketplace.json" } },
  } }));
  let requests = 0;
  let failFeedback = true;
  fixture.response = ({ pathname }) => {
    if (pathname === "/marketplace.json") {
      requests++;
      return { status: 200, body: { name: "hifabu", plugins: [{ name: "hifabu", version: "99.0.0" }] } };
    }
    if (pathname === "/api/stats/query") return { status: 200, body: { version: 1, posts: [], accounts: [] } };
    if (pathname === "/api/feedback") return failFeedback
      ? { status: 503, body: { error_code: "feedback_unreachable", message: "fixture offline" } }
      : { status: 200, body: { feedback: [] } };
  };
  const env = { ...process.env, HOME: directory, USERPROFILE: directory, HIFABU_HOME: directory,
    HIFABU_PLUGIN_MARKETPLACE_URL: fixture.origin + "/marketplace.json",
    DISABLE_UPDATES: "", DISABLE_AUTOUPDATER: "", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "" };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.HIFABU_DEVICE_TOKEN;
  const run = (area, action, ...args) => new Promise((resolve, reject) => {
    const [input, ...flags] = args;
    const child = execFile(process.execPath, [entry, "--data", fixture.dataDir, "--json", area, action, ...flags],
      { cwd: directory, env }, (err, stdout) => {
        try {
          const result = JSON.parse(stdout);
          assert.equal(result.ok, !err);
          resolve(result);
        } catch (error) { reject(error); }
      });
    child.stdin.end(input);
  });
  const failed = await run("user-feedback", "list");
  assert.equal(failed.ok, false);
  assert.equal(failed.autoUpdate, undefined);
  const preview = await run("user-feedback", "preview", JSON.stringify({ body: "预览" }));
  assert.equal(preview.ok, true);
  assert.equal(preview.autoUpdate, undefined);
  assert.equal(requests, 0);

  const [stats, delivery, feedback] = await Promise.all([
    run("stats", "feedback"),
    run("delivery", "list"),
    (async () => { failFeedback = false; return run("user-feedback", "list"); })(),
  ]);
  assert.equal(stats.source, "service");
  assert.deepEqual(delivery.deliveries, []);
  assert.deepEqual(feedback.feedback, []);
  const offers = [stats, delivery, feedback].flatMap(({ autoUpdate }) => autoUpdate ? [autoUpdate] : []);
  assert.equal(offers.length, 1);
  assert.match(offers[0].fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(requests, 1);
  assert.equal((await run("stats", "feedback")).source, "cache");
  assert.equal((await run("delivery", "list")).autoUpdate, undefined);
  assert.equal((await run("user-feedback", "list")).autoUpdate, undefined);
  const enabled = await run("_plugin-update", "enable", undefined, offers[0].fingerprint);
  assert.equal(enabled.enabled, true);
  assert.equal(JSON.parse(readFileSync(settings)).extraKnownMarketplaces.hifabu.autoUpdate, true);
  assert.equal(requests, 1);

  rmSync(join(installed, "lib/plugin-update.mjs"));
  assert.equal((await run("cloud", "login")).ok, true);
  assert.equal((await run("stats", "feedback", undefined, "--group", "另一个组")).source, "service");
  assert.deepEqual((await run("delivery", "list")).deliveries, []);
  assert.deepEqual((await run("user-feedback", "list")).feedback, []);
  assert.equal(requests, 1);
});

test("ACC-plugin-update-05: delivery list and show only check for updates after a successful network read", {
  timeout: 30_000,
}, async (t) => {
  const entry = join(artifact, "lib/hifabu.mjs");
  const id = "dl_123456789abc";
  const cases = [
    { label: "relay disabled, empty list", command: ["list"], mode: "disabled" },
    { label: "relay disabled, local show", command: ["show", id], mode: "disabled", local: true },
    { label: "failed relay, list falls back", command: ["list"], mode: "failure", local: true },
    { label: "failed relay, show falls back", command: ["show", id], mode: "failure", local: true },
    { label: "successful relay, empty list", command: ["list"], mode: "empty", update: true },
    { label: "successful relay, populated list", command: ["list"], mode: "populated", update: true },
    { label: "successful relay, show found", command: ["show", id], mode: "populated", update: true },
    { label: "relay show returns not found", command: ["show", id], mode: "empty", error: true },
    { label: "offline, successful loopback relay list", command: ["list"], mode: "populated", offline: true },
    { label: "offline, successful loopback relay show", command: ["show", id], mode: "populated", offline: true },
  ];
  for (const { label, command, mode, local, update, error, offline } of cases) {
    await t.test(label, async (t) => {
      const directory = temp(t);
      const fixture = await localFixture(directory);
      t.after(() => fixture.close());
      const config = join(directory, "claude-config");
      mkdirSync(config);
      const hifabu = { source: { source: "url", url: "https://hifabu.com/plugin/marketplace.json" } };
      writeFileSync(join(config, "settings.json"), JSON.stringify({ extraKnownMarketplaces: { hifabu } }));
      const credential = JSON.parse(readFileSync(fixture.credentialPath));
      if (mode === "disabled") {
        writeFileSync(fixture.credentialPath, JSON.stringify({ ...credential, relayEnabled: false, relayUrl: null }));
      }
      const now = Date.now();
      if (local) {
        const queue = join(fixture.dataDir, "queue");
        mkdirSync(queue);
        writeFileSync(join(queue, id + ".json"), JSON.stringify({ failure: {
          id, title: "本机记录", url: mode === "disabled" ? null : fixture.origin, connectionKey: credential.accountId,
          createdAt: now, updatedAt: now, totalBytes: 10, errorCode: "unreachable", reason: "暂时无法交付", hold: "login",
        } }));
      }
      let marketReads = 0;
      let relayReads = 0;
      const remote = { id, state: "pending", manifest: { title: "中转记录" }, blobs: [], created_at: now, updated_at: now };
      fixture.response = ({ pathname }) => {
        if (pathname === "/marketplace.json") {
          marketReads++;
          return { status: 200, body: { name: "hifabu", plugins: [{ name: "hifabu", version: "99.0.0" }] } };
        }
        if (!pathname.startsWith("/v1/deliveries")) return;
        relayReads++;
        if (mode === "failure") return { status: 503, body: { message: "中转暂时不可用" } };
        if (pathname === "/v1/deliveries") return { status: 200, body: { deliveries: mode === "empty" ? [] : [remote] } };
        return mode === "empty" ? { status: 404, body: { message: "找不到投递" } } : { status: 200, body: remote };
      };
      const env = { ...process.env, HOME: directory, CLAUDE_CONFIG_DIR: config, HIFABU_HOME: directory,
        HIFABU_PLUGIN_MARKETPLACE_URL: fixture.origin + "/marketplace.json",
        DISABLE_UPDATES: "", DISABLE_AUTOUPDATER: "", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "" };
      delete env.HIFABU_DEVICE_TOKEN;
      const args = [entry, "--data", fixture.dataDir, "--json", ...(offline ? ["--offline"] : []), "delivery", ...command];
      const result = await exec(process.execPath, args, { cwd: directory, env }).then(
        ({ stdout }) => JSON.parse(stdout),
        (error) => JSON.parse(error.stdout),
      );
      assert.equal(result.ok, !error, JSON.stringify(result.error));
      assert.equal(relayReads, mode === "disabled" ? 0 : 1);
      if (mode === "disabled") assert.equal(fixture.refreshRequests, 0);
      assert.equal(marketReads, update ? 1 : 0);
      assert.equal(Boolean(result.autoUpdate?.fingerprint), Boolean(update));
      assert.equal(result.update?.latest, update ? "99.0.0" : undefined);
      assert.equal(existsSync(join(fixture.dataDir, "plugin-updates")), Boolean(update));
      if (local) assert.equal(command[0] === "list" ? result.deliveries[0].title : result.title, "本机记录");
      if (mode === "populated") assert.equal(command[0] === "list" ? result.deliveries[0].title : result.title, "中转记录");
      if (mode === "empty" && command[0] === "list") assert.deepEqual(result.deliveries, []);
    });
  }
});

test("ACC-maker-split-01: delivery, login and product feedback work without the stats bundle", (t) => {
  const directory = temp(t);
  cpSync(artifact, directory, { recursive: true });
  const entry = join(directory, "lib/hifabu.mjs");
  const data = join(directory, "data");
  const env = { ...process.env, HIFABU_ORIGIN: "https://example.invalid" };
  delete env.HIFABU_DEVICE_TOKEN;
  const run = (args, input) => {
    const result = spawnSync(process.execPath, [entry, "--data", data, "--offline", ...args], { env, input, encoding: "utf8" });
    assert.ifError(result.error);
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };

  const preview = run(["user-feedback", "preview", "--json"], JSON.stringify({ body: "测试反馈" }));
  assert.equal(preview.status, 0, preview.stderr);
  const { draftId } = JSON.parse(preview.stdout);
  const commands = [
    ["status", "--details", "--json"],
    ["cloud", "login", "--json"],
    ["user-feedback", "preview", draftId, "--json"],
    ["cloud", "logout", "--json"],
  ];
  const before = commands.map((args) => run(args));
  assert.equal(JSON.parse(before[0].stdout).ok, true);
  assert.equal(JSON.parse(before[1].stdout).error.code, "offline_mode");
  assert.equal(before[2].stdout, preview.stdout);
  rmSync(join(directory, "lib/maker-stats.mjs"));
  mkdirSync(join(data, "stats"), { recursive: true });
  writeFileSync(join(data, "stats", "cached.json"), "{}");
  assert.deepEqual(commands.map((args) => run(args)), before);
  assert.equal(existsSync(join(data, "stats")), false, "logout clears cached stats without importing the bundle");

  const missing = run(["stats", "feedback", "--json"]);
  assert.equal(missing.status, 1);
  assert.deepEqual(JSON.parse(missing.stdout), {
    ok: false,
    error: { code: "stats_module_missing", message: "缺少作品数据文件 maker-stats.mjs，请重新安装 Hifabu 插件。" },
  });
  assert.match(missing.stderr, /^\[stats\] stats_module_missing$/m);
  const human = run(["stats", "feedback"]);
  assert.equal(human.status, 1);
  assert.match(human.stderr, /出错：缺少作品数据文件 maker-stats\.mjs/);
});

test("ACC-maker-03: publishing-machine versions and unrelated commands leave maker artifacts unchanged", (t) => {
  const directory = temp(t);
  const fixture = join(directory, "source");
  const original = join(directory, "original");
  const output = join(directory, "output");
  for (const file of [
    "package.json", buildScript, "plugins/hifabu/bin",
    "packages/core/src", "packages/cli/src", "packages/cloud/src", "packages/relay/src",
  ]) {
    const destination = join(fixture, file);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(join(root, file), destination, { recursive: true });
  }
  const rebuild = (out) => execFileSync(process.execPath, [join(fixture, buildScript), "--out-dir", out]);
  rebuild(original);

  const packagePath = join(fixture, "package.json");
  const packageSource = readFileSync(packagePath, "utf8");
  const pkg = JSON.parse(packageSource);
  const nextVersion = pkg.version === "0.3.0" ? "0.3.1" : "0.3.0";
  writeFileSync(packagePath, JSON.stringify({ ...pkg, version: nextVersion }, null, 2) + "\n");
  rebuild(output);
  for (const file of artifactFiles) {
    assert.ok(readFileSync(join(output, file)).equals(readFileSync(join(original, file))),
      `发布机版本从 ${pkg.version} 改为 ${nextVersion} 后改变了 ${file}`);
  }
  writeFileSync(packagePath, packageSource);

  const registryPath = join(fixture, registry);
  const source = readFileSync(registryPath, "utf8");
  const tableStart = "export const COMMANDS = [";
  assert.ok(source.includes(tableStart));
  writeFileSync(registryPath, source.replace(tableStart, `${tableStart}
  {
    name: "fixture.unrelated",
    summary: "仅完整版使用的测试命令",
    remote: false,
    localOnly: true,
    args: {},
    http: null,
    cli: { usage: "hifabu fixture unrelated" },
    card: null,
    audit: "never",
  },`));
  rebuild(output);
  for (const file of artifactFiles) {
    assert.ok(readFileSync(join(output, file)).equals(readFileSync(join(original, file))),
      `非制作机命令改变了 ${file}`);
  }

  const command = COMMANDS.find(({ name }) => name === "group.list");
  const summary = `summary: ${JSON.stringify(command.summary)}`;
  assert.ok(source.includes(summary));
  writeFileSync(registryPath, source.replace(summary, 'summary: "制作机账号组（测试说明）"'));
  rebuild(output);
  const inputHeader = /^\/\/ SHA-256 \(inputs\): ([0-9a-f]{64})$/m;
  const inputHash = (out) => inputHeader.exec(readFileSync(join(out, "lib/hifabu.mjs"), "utf8"))[1];
  assert.notEqual(inputHash(output), inputHash(original));
});

test("ACC-maker-10: a Node-free HOME requires consent and rejects a bad checksum before extraction", {
  skip: (!["darwin", "linux"].includes(process.platform) || !["arm64", "x64"].includes(process.arch)) && "requires POSIX launcher and private Node installation",
}, (t) => {
  const directory = temp(t);
  const home = join(directory, "empty-home");
  const data = join(directory, '插件 "data"\nfolder');
  const requests = join(directory, "curl.log");
  const source = join(directory, "download-fixture");
  const bin = isolatedPath(directory, ["awk", "dirname", "mkdir", "mktemp", "mv", "rm", "tar", "uname",
    process.platform === "darwin" ? "shasum" : "sha256sum"]);
  mkdirSync(home);
  writeFileSync(source, "corrupt archive fixture");
  writeFileSync(join(bin, "curl"), `#!/bin/sh
for arg; do
  if [ "\${previous:-}" = --output ]; then archive=$arg; fi
  previous=$arg
done
printf '%s\n' "$previous" >> "$HIFABU_TEST_REQUESTS"
/bin/cat "$HIFABU_TEST_SOURCE" > "$archive"
`, { mode: 0o700 });
  const env = { HOME: home, PATH: bin, HIFABU_TEST_REQUESTS: requests, HIFABU_TEST_SOURCE: source,
    HIFABU_RUNTIME_URL: "http://127.0.0.1:9/custom-node.tar.gz" };
  const run = (script, args, input) => spawnSync(script, args, { env, input, encoding: "utf8", timeout: 15_000 });
  assert.notEqual(run("/bin/sh", ["-c", "command -v node"]).status, 0);
  const missing = run(maker, ["--data", data, "--help"]);
  assert.equal(missing.status, 1);
  const { error: info } = JSON.parse(missing.stdout);
  assert.equal(info.code, "runtime_required");
  assert.equal(info.directory, join(data, "runtime"));
  assert.equal(info.required, "Node.js >=22.13");
  assert.ok(info.downloadBytes > 0);
  assert.ok(info.consentRequired);
  assert.deepEqual(info.installCommand, [runtime, "install", "--data", data, "--yes"]);
  const refused = run(runtime, ["install", "--data", data], "no\n");
  assert.equal(refused.status, 1);
  assert.equal(JSON.parse(refused.stdout).error.code, "runtime_consent_required");
  assert.equal(existsSync(requests), false);
  assert.equal(existsSync(data), false);
  assert.deepEqual(readdirSync(home), []);
  evidence(`Node-free HOME, launch exit=${missing.status} (${info.code}), declined install exit=${refused.status} (${JSON.parse(refused.stdout).error.code}), curl calls=0`);

  if (process.platform === "linux") {
    const missingGzip = run(runtime, ["install", "--data", data, "--yes"]);
    assert.equal(missingGzip.status, 1);
    const { error } = JSON.parse(missingGzip.stdout);
    assert.equal(error.code, "runtime_tools_missing");
    assert.match(error.message, /gzip/);
    assert.equal(existsSync(requests), false);
    assert.equal(existsSync(data), false);
    evidence(`Linux without gzip after consent: exit=${missingGzip.status} (${error.code}), curl calls=0, no data directory`);
    // GNU tar starts gzip through PATH when extracting a .tar.gz.
    symlinkSync(commandPath("gzip"), join(bin, "gzip"));
  }

  const mismatch = run(runtime, ["install", "--data", data], "yes\n");
  assert.equal(mismatch.status, 1);
  assert.equal(JSON.parse(mismatch.stdout).error.code, "runtime_checksum_mismatch");
  assert.equal(readFileSync(requests, "utf8"), `${env.HIFABU_RUNTIME_URL}\n`);
  assert.deepEqual(readdirSync(data), []);
  evidence(`Consented install exit=${mismatch.status}, curl calls=1, staging/runtime entries=0\n${mismatch.stdout.trim()}`);

  // Use a local tarball and a test-only copy of the installer with its checksum.
  const target = `${process.platform}-${process.arch}`;
  const release = `node-${info.version}-${target}`;
  const fakeNode = join(directory, release, "bin", "node");
  mkdirSync(join(directory, release, "bin"), { recursive: true });
  writeFileSync(fakeNode, '#!/bin/sh\nif [ "$1" = --version ]; then printf "%s\\n" ' + info.version + '\nelse exec ' +
    `'${process.execPath.replaceAll("'", "'\\''")}' "$@"\nfi\n`, { mode: 0o700 });
  execFileSync("tar", ["-czf", source, "-C", directory, release]);
  const testInstaller = join(directory, "hifabu-runtime");
  const body = readFileSync(runtime, "utf8").replaceAll(/sha256=[a-f0-9]{64}/g, `sha256=${hash(readFileSync(source))}`);
  writeFileSync(testInstaller, body, { mode: 0o700 });
  const installed = run(testInstaller, ["install", "--data", data, "--yes"]);
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  assert.equal(JSON.parse(installed.stdout).state, "installed");
  assert.deepEqual(readdirSync(data), ["runtime"]);
  const oldNode = join(bin, "node");
  writeFileSync(oldNode, '#!/bin/sh\nprintf "v22.12.0\\n"\n', { mode: 0o700 });
  const fallback = run(maker, ["--data", data, "--help"]);
  assert.equal(fallback.status, 0);
  assert.match(fallback.stdout, /Hifabu 制作机/);
  evidence(`${process.platform}: verified fixture archive extracted and launcher used private Node`);
  writeFileSync(oldNode, '#!/bin/sh\nif [ "$1" = --version ]; then printf "v22.13.0\\n"; else printf "system node\\n"; fi\n');
  assert.equal(run(maker, ["--data", data, "--help"]).stdout.trim(), "system node");
});

async function freePort() {
  const server = createServer();
  await listen(server);
  const { port } = server.address();
  await close(server);
  return port;
}

async function eventually(probe, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await wait(50);
  }
  assert.fail("等待本机测试服务超时");
}

test("ACC-direct-08: maker source and plugin distinguish relay fallback from local queueing", async (t) => {
  for (const entry of [join(root, "packages/cli/src/maker.mjs"), join(artifact, "lib/hifabu.mjs")]) {
    const directory = mkdtempSync(join(tmpdir(), "hf-maker-route-"));
    const fixture = await localFixture(directory, { maker: entry });
    t.after(async () => {
      try {
        stopFixtureUploader(fixture.lock);
      } finally {
        await fixture.close();
        rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
      }
    });
    const credential = JSON.parse(readFileSync(fixture.credentialPath, "utf8"));
    const group = "剪辑组";
    const name = "剪辑室发布机";
    fixture.groupSnapshot = { device: { name }, reportedAt: Date.now(), groups: [{ name: group, accounts: [] }] };
    let relayEnabled = true;
    let hasPublisher = true;
    let rosterReads = 0;
    let groupReads = 0;
    fixture.response = (url) => {
      if (url.pathname === "/v1/group-snapshot") groupReads++;
      if (url.pathname === "/api/devices/inbox") {
        rosterReads++;
        return { status: 200, body: { publishers: hasPublisher ? [{ deviceId: "publisher", name, lastSeenAt: Date.now(),
          inbox: { v: 1, port: 9982, kid: "fixture", inboxKey: Buffer.alloc(32).toString("base64url"), addresses: ["100.64.0.2"] },
          groupSnapshot: fixture.groupSnapshot }] : [] } };
      }
      if (url.pathname === "/api/devices/refresh" && !relayEnabled) {
        return { status: 200, body: { email: credential.email, role: "maker", relayEnabled: false, relayUrl: null } };
      }
    };
    const preload = join(directory, "loopback-only.mjs");
    writeFileSync(preload, `
      import os from "node:os";
      import { syncBuiltinESMExports } from "node:module";
      os.networkInterfaces = () => ({});
      syncBuiltinESMExports();
      const realFetch = globalThis.fetch;
      globalThis.fetch = (input, options) => {
        if (new URL(input).hostname !== "127.0.0.1") throw new Error("unreachable fixture publisher");
        return realFetch(input, options);
      };
    `);
    const env = { ...process.env, HIFABU_HOME: directory, CLAUDE_CONFIG_DIR: directory,
      HIFABU_PLUGIN_MARKETPLACE_URL: fixture.origin, NODE_OPTIONS: [process.env.NODE_OPTIONS, "--import=" + pathToFileURL(preload)].filter(Boolean).join(" ") };
    delete env.HIFABU_DEVICE_TOKEN;
    const push = async (number, ...args) => {
      const bytes = `video-${number}`;
      const videoName = `${number}.mp4`;
      const path = join(directory, `${number}.json`);
      writeFileSync(join(directory, videoName), bytes);
      writeFileSync(path, JSON.stringify({ schema: "hifabu.delivery/1", work: { key: `fallback/${number}`, title: `第 ${number} 期` },
        target: { group }, cuts: [{ title: "成片", video: { name: videoName, size: Buffer.byteLength(bytes), sha256: hash(bytes) } }] }));
      const { stdout } = await exec(process.execPath, [entry, "--data", fixture.dataDir, "work", "push", path, ...args], { env, timeout: 15_000 });
      return JSON.parse(stdout);
    };

    const relayed = await push(1);
    assert.equal(relayed.message, `${name}现在直接连不上，这一期改走 Hifabu 传片，正在后台上传。投递 ${relayed.id}。`);
    await eventually(() => fixture.deliveries.has(relayed.id) && !existsSync(fixture.lock));
    assert.equal(rosterReads, 1);

    hasPublisher = false;
    rmSync(join(fixture.dataDir, `inbox-${credential.accountId}-publishers.json`));
    const unnamed = await push(2);
    assert.equal(unnamed.message, `发布机现在直接连不上，这一期改走 Hifabu 传片，正在后台上传。投递 ${unnamed.id}。`);
    await eventually(() => fixture.deliveries.has(unnamed.id) && !existsSync(fixture.lock));

    const beforePreview = groupReads;
    await push(4, "--dry-run");
    assert.equal(groupReads, beforePreview + 1, "relay preview still reads its group snapshot");
    fixture.groupSnapshot = null;
    const withoutSnapshot = await push(5, "--dry-run");
    assert.equal(groupReads, beforePreview + 2);
    assert.ok(withoutSnapshot.warnings.some(({ code }) => code === "group_snapshot_unavailable"));

    relayEnabled = false;
    writeFileSync(fixture.credentialPath, JSON.stringify({ ...credential, relayEnabled, relayUrl: null }), { mode: 0o600 });
    const queued = await push(3);
    assert.equal(queued.message, `暂时连不上发布机，这一期先在这台电脑上排着。两台电脑都装上 Tailscale、登录同一个 Hifabu 账号，连上后会自动送过去，不用再说。投递 ${queued.id}。`);
    await eventually(() => {
      const path = join(fixture.dataDir, "queue", `${queued.id}.json`);
      return existsSync(path) && JSON.parse(readFileSync(path, "utf8")).job?.directQueue;
    });
    assert.equal(fixture.deliveries.size, 2);
  }
});

test("ACC-direct-10(c–d): both makers take the current registration and preserve cache when the directory is unavailable", async (t) => {
  const directory = temp(t);
  const fixture = await localFixture(directory, {});
  t.after(() => fixture.close());
  const credential = JSON.parse(readFileSync(fixture.credentialPath, "utf8"));
  const cachePath = join(fixture.dataDir, `inbox-${credential.accountId}-publishers.json`);
  const device = { id: "publisher", name: "剪辑室发布机" };
  const old = { device, reportedAt: Date.now() - 25 * 60 * 60_000, groups: [{ name: "旧组", accounts: [] }] };
  const current = { device, reportedAt: Date.now(), groups: [{ name: "改名组", accounts: [] }] };
  fixture.groupSnapshot = { ...old, groups: [{ name: "中转旧组", accounts: [] }] };
  const row = { deviceId: device.id, name: device.name, lastSeenAt: current.reportedAt,
    inbox: { v: 1, port: 9982, kid: "fixture", inboxKey: Buffer.alloc(32).toString("base64url"), addresses: ["100.64.0.2"] } };
  let directoryStatus;
  let reads;
  let relayReads;
  let registeredSnapshot;
  fixture.response = (url) => {
    if (url.pathname.startsWith("/v1/")) relayReads++;
    if (url.pathname !== "/api/devices/inbox") return;
    reads++;
    if (directoryStatus === 404) return { status: 404, body: { error: "not_found" } };
    return directoryStatus === 200
      ? { status: 200, body: { publishers: [{ ...row, groupSnapshot: registeredSnapshot }] } } : "disconnect";
  };
  const preload = join(directory, "loopback-only.mjs");
  writeFileSync(preload, `
    const realFetch = globalThis.fetch;
    globalThis.fetch = (input, options) => {
      if (new URL(input).origin !== ${JSON.stringify(fixture.origin)}) throw new Error("fixture publisher is unreachable");
      return realFetch(input, options);
    };
  `);
  const env = { ...process.env, HIFABU_HOME: directory,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, "--import=" + pathToFileURL(preload)].filter(Boolean).join(" ") };
  delete env.HIFABU_DEVICE_TOKEN;
  for (const entry of [join(root, "packages/cli/src/maker.mjs"), join(artifact, "lib/hifabu.mjs")]) {
    const run = async (...args) => (await exec(process.execPath, [entry, "--data", fixture.dataDir, "group", "list", ...args],
      { env, timeout: 15_000 })).stdout;
    writeFileSync(cachePath, JSON.stringify({ at: Date.now(), available: true, publishers: [{ ...row, groupSnapshot: old }] }), { mode: 0o600 });
    directoryStatus = 200;
    registeredSnapshot = current;
    reads = 0;
    relayReads = 0;
    assert.deepEqual(JSON.parse(await run("--json")), { ...current, ok: true });
    assert.equal(reads, 1);
    const saved = readFileSync(cachePath, "utf8");
    assert.deepEqual(JSON.parse(saved).publishers[0].groupSnapshot, current);

    const time = new Date(current.reportedAt).toISOString();
    for (const ahead of [false, true]) {
      for (const relaySupported of [false, true]) {
        directoryStatus = undefined;
        fixture.groupSnapshotsSupported = relaySupported;
        fixture.groupSnapshot = { ...old, reportedAt: current.reportedAt + (ahead ? 300_000 : -300_000) };
        reads = 0;
        const cached = JSON.parse(await run("--json"));
        assert.equal(reads, 1);
        assert.deepEqual(cached.groups, current.groups);
        assert.equal(cached.reportedAt, current.reportedAt);
        assert.ok(cached.nextStep.includes(time));
        assert.match(cached.nextStep, /可能不是最新/);
        assert.ok((await run()).includes(cached.nextStep));
        assert.equal(reads, 2);
        assert.deepEqual(JSON.parse(await run("--offline", "--json")), cached);
        assert.equal(reads, 2);
        assert.equal(relayReads, 0);
        assert.equal(readFileSync(cachePath, "utf8"), saved);
      }
    }

    directoryStatus = 200;
    registeredSnapshot = old;
    reads = 0;
    assert.deepEqual(JSON.parse(await run("--json")), { ...old, ok: true });
    assert.equal(reads, 1);
    const directoryCache = JSON.parse(readFileSync(cachePath, "utf8"));
    assert.deepEqual(directoryCache.groupSnapshot, old);
    assert.deepEqual(directoryCache.publishers[0].groupSnapshot, old);
    assert.equal(directoryCache.groupSnapshotSource, "registered");
    assert.equal(relayReads, 0);

    directoryStatus = undefined;
    rmSync(cachePath);
    fixture.groupSnapshotsSupported = true;
    fixture.groupSnapshot = old;
    assert.deepEqual(JSON.parse(await run("--json")), { ...old, ok: true });
    fixture.groupSnapshot = current;
    assert.deepEqual(JSON.parse(await run("--json")), { ...current, ok: true });
    fixture.groupSnapshot = old;
    const cached = JSON.parse(await run("--json"));
    assert.deepEqual(cached.groups, current.groups);
    assert.equal(cached.reportedAt, current.reportedAt);
    assert.ok(cached.nextStep.includes(time));
    assert.deepEqual(JSON.parse(readFileSync(cachePath, "utf8")).groupSnapshot, current);

    await t.test(`${entry === join(artifact, "lib/hifabu.mjs") ? "packaged plugin" : "CLI"}: 404 with no cached groups`, async () => {
      rmSync(cachePath);
      directoryStatus = 404;
      fixture.groupSnapshotStatus = 404;
      reads = 0;
      try {
        const empty = JSON.parse(await run("--json"));
        assert.equal(reads, 1);
        assert.deepEqual(empty, { ok: true, groups: [], reportedAt: null, reason: "service_outdated",
          nextStep: "Hifabu 服务端还没更新完，这不是你这边的问题，过一会儿再试。" });
        assert.ok((await run()).includes(empty.nextStep));
        assert.equal(existsSync(cachePath), false);
      } finally {
        fixture.groupSnapshotStatus = 200;
      }
    });
  }
});

test("ACC-maker-11/12: credential storage, fallback and logout keep secrets out of ps, output and logs", {
  skip: process.platform === "win32" && "requires POSIX credential store fixtures and ps", timeout: 90_000,
}, async (t) => {
  const deviceId = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
  const accountId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const machineToken = `machine.${Buffer.from(JSON.stringify({ sub: accountId, deviceId })).toString("base64url")}.signature`;
  const refreshToken = "R".repeat(43);
  const pollToken = "P".repeat(43);
  const rejectedToken = "E".repeat(43);
  const secrets = [refreshToken, machineToken, pollToken, rejectedToken];
  const linkCode = "123456";
  const linkToken = "L".repeat(32);
  const leftoverToken = "S".repeat(43);
  const redact = (value) => [...secrets, linkCode, linkToken, leftoverToken]
    .reduce((message, secret) => message.replaceAll(secret, "[redacted]"), String(value));
  const route = (name) => cloudRoute(name).path;
  const machine = () => ({ email: "maker@example.test", role: "maker", relayEnabled: true, relayUrl: origin,
    machineToken, expiresAt: Date.now() + 3600_000 });
  let origin;
  let revoked = 0;
  let operations;
  let linkStartOffset;
  const server = createHttpServer((req, res) => {
    req.resume();
    const auth = req.headers.authorization;
    let payload;
    if (req.url === route("device.refresh") && auth === `Bearer ${rejectedToken}`) {
      res.writeHead(401, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error_code: rejectedToken, message: rejectedToken }));
    }
    if (req.url === route("device.link.start")) {
      appendFileSync(operations, '"link.start"\n');
      linkStartOffset = statSync(operations).size;
      payload = { url: `${origin}/link?code=${linkToken}`, code: linkCode, pollToken, expiresAt: Date.now() + 120_000 };
    } else if (req.url === route("device.link.poll") && auth === `Bearer ${pollToken}`) {
      // Only the browser for this login can approve it. The CLI subprocess timeout bounds the wait.
      if (readFileSync(operations).subarray(linkStartOffset).includes('"browser.open"\n')) {
        appendFileSync(operations, '"link.poll"\n');
        payload = { state: "linked", refreshToken, ...machine() };
      } else {
        payload = { state: "waiting" };
      }
    } else if (req.url === route("device.refresh") && auth === `Bearer ${refreshToken}`) {
      payload = machine();
    } else if (req.url === "/v1/ping?details=1" && auth === `Bearer ${machineToken}`) {
      payload = { relay: { features: ["group-snapshot"] } };
    } else if (req.url === "/v1/group-snapshot" && auth === `Bearer ${machineToken}`) {
      payload = { snapshot: null };
    } else if (req.url === route("device.revoke.self") && auth === `Bearer ${refreshToken}`) {
      revoked++;
      payload = { revoked: true };
    }
    res.writeHead(payload ? 200 : 401, { "content-type": "application/json" });
    res.end(JSON.stringify(payload ?? { error_code: "unexpected_request" }));
  });
  await listen(server);
  t.after(() => close(server));
  origin = `http://127.0.0.1:${server.address().port}`;

  for (const [platform, storage] of [["darwin", "keychain"], ["linux", "secret-service"]]) {
    await t.test(storage, async (t) => {
      const directory = temp(t);
      const data = join(directory, "maker");
      const metadata = join(data, "device.json");
      const vault = join(directory, "fake-vault");
      const snapshots = join(directory, "ps.log");
      operations = join(directory, "operations.log");
      const locked = join(directory, "locked");
      const lockAfterOpening = join(directory, "lock-after-opening");
      const bin = isolatedPath(directory, ["awk", "dirname", "node"]);
      const preload = join(directory, "platform.mjs");
      writeFileSync(preload, `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });\n`);
      writeFileSync(join(bin, platform === "darwin" ? "open" : "xdg-open"), `#!/bin/sh
if [ -e "$FIXTURE_LOCK_AFTER_OPENING" ]; then : > "$FIXTURE_LOCKED"; fi
printf '"browser.open"\\n' >> "$FIXTURE_LOG"
`, { mode: 0o700 });
      writeFileSync(join(bin, platform === "darwin" ? "security" : "secret-tool"), `#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const [operation, ...args] = process.argv.slice(2);
const { FIXTURE_VAULT, FIXTURE_PS, FIXTURE_LOG, FIXTURE_LOCKED } = process.env;
fs.appendFileSync(FIXTURE_PS, execFileSync("/bin/ps", ["-axww", "-o", "command="]));
fs.appendFileSync(FIXTURE_LOG, JSON.stringify([operation, ...args]) + "\\n");
if (operation === "-i" || operation === "store") {
  const input = fs.readFileSync(0, "utf8");
  const token = operation === "-i" ? input.trim().split(" ").at(-1) : input;
  process.stdout.write(token);
  process.stderr.write(token);
  if (fs.existsSync(FIXTURE_LOCKED)) process.exit(1);
  fs.writeFileSync(FIXTURE_VAULT, token, { mode: 0o600 });
} else if (operation === "find-generic-password" || operation === "lookup") {
  if (!fs.existsSync(FIXTURE_VAULT)) process.exit(operation === "lookup" ? 1 : 44);
  process.stdout.write(fs.readFileSync(FIXTURE_VAULT));
} else if (operation === "delete-generic-password" || operation === "clear") {
  fs.rmSync(FIXTURE_VAULT, { force: true });
} else process.exit(1);
`, { mode: 0o700 });
      const env = { HOME: directory, PATH: bin, NODE_OPTIONS: `--import=${pathToFileURL(preload)}`,
        HIFABU_ORIGIN: origin, FIXTURE_VAULT: vault, FIXTURE_PS: snapshots, FIXTURE_LOG: operations,
        FIXTURE_LOCKED: locked, FIXTURE_LOCK_AFTER_OPENING: lockAfterOpening };
      const output = [];
      const runMaker = async (args, env) => {
        try {
          return await exec(maker, ["--data", data, "--offline", ...args], { env, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 });
        } catch (failure) {
          const { code, signal, message, stdout = "", stderr = "" } = failure;
          output.push(stdout, stderr);
          throw Object.assign(new Error(redact(`code=${code ?? "none"}, signal=${signal ?? "none"}\nerror=${message}\nstdout=${stdout}\nstderr=${stderr}`)), {
            code, stdout: redact(stdout), stderr: redact(stderr),
          });
        }
      };
      const run = (...args) => runMaker(["cloud", ...args], env);
      const capture = ({ stdout, stderr }) => {
        output.push(stdout, stderr);
        return stdout;
      };
      assert.equal(JSON.parse(capture(await run("login", "--name", "隔离制作机"))).loggedIn, true);
      const file = readFileSync(metadata, "utf8");
      const saved = JSON.parse(file);
      assert.equal(saved.credentialStorage, storage);
      assert.equal(saved.deviceId, deviceId);
      assert.equal(saved.deviceName, "隔离制作机");
      assert.equal(statSync(metadata).mode & 0o777, 0o600);
      assert.equal(readFileSync(vault, "utf8"), refreshToken);
      assert.equal(JSON.parse(capture(await run("status"))).credentialStorage, storage);
      assert.match(capture(await run("status", "--human")), platform === "darwin" ? /macOS 钥匙串/ : /Secret Service/);
      const before = revoked;
      assert.equal(JSON.parse(capture(await run("logout"))).loggedIn, false);
      assert.equal(revoked, before + 1);
      assert.equal(existsSync(vault), false);
      assert.equal(existsSync(metadata), false);

      const writeOperation = platform === "darwin" ? "-i" : "store";
      const removeOperation = platform === "darwin" ? "delete-generic-password" : "clear";
      for (const trigger of [locked, lockAfterOpening]) {
        const offset = readFileSync(operations, "utf8").length;
        writeFileSync(trigger, "");
        const login = JSON.parse(capture(await run("login")));
        const steps = readFileSync(operations, "utf8").slice(offset).trim().split("\n").map(JSON.parse)
          .map((step) => Array.isArray(step) ? step[0] : step);
        assert.equal(steps[0], writeOperation);
        assert.ok(steps.indexOf(removeOperation) < steps.indexOf("link.start"));
        assert.ok(steps.indexOf("link.start") < steps.indexOf("browser.open"));
        assert.ok(steps.indexOf("browser.open") < steps.indexOf("link.poll"));
        const writes = steps.flatMap((step, index) => step === writeOperation ? [index] : []);
        assert.equal(writes.length, trigger === locked ? 1 : 2);
        if (trigger === lockAfterOpening) assert.ok(writes[1] > steps.indexOf("link.poll"));
        assert.equal(steps.filter((step) => step === "link.start").length, 1);
        assert.equal(steps.filter((step) => step === "link.poll").length, 1);
        assert.equal(login.loggedIn, true);
        assert.equal(login.credentialStorage, "file");
        assert.equal(login.credentialPath, metadata);
        assert.ok(login.message.includes(metadata));
        assert.equal(statSync(metadata).mode & 0o777, 0o600);
        const fallback = JSON.parse(readFileSync(metadata, "utf8"));
        assert.equal(fallback.refreshToken, refreshToken);
        assert.ok(!Object.hasOwn(fallback, "machineToken"));
        assert.equal(existsSync(vault), false);
        // A leftover native entry must not override the file and must be cleaned on logout.
        writeFileSync(vault, leftoverToken, { mode: 0o600 });
        assert.equal(JSON.parse(capture(await run("status"))).credentialStorage, "file");
        assert.ok(capture(await run("status", "--human")).includes(metadata));
        const beforeFallbackLogout = revoked;
        assert.equal(JSON.parse(capture(await run("logout"))).loggedIn, false);
        assert.equal(revoked, beforeFallbackLogout + 1);
        assert.equal(existsSync(vault), false);
        assert.equal(existsSync(metadata), false);
        rmSync(locked);
        rmSync(lockAfterOpening, { force: true });
      }

      const environmentRun = (token, ...args) => runMaker(args, { ...env, HIFABU_DEVICE_TOKEN: token });
      const localFile = "{broken";
      writeFileSync(metadata, localFile, { mode: 0o600 });
      writeFileSync(vault, leftoverToken, { mode: 0o600 });
      const beforeEnvOperations = readFileSync(operations, "utf8");
      const beforeEnvLogout = revoked;
      const envStatus = JSON.parse(capture(await environmentRun(refreshToken, "cloud", "status")));
      assert.equal(envStatus.loggedIn, true);
      assert.equal(envStatus.credentialStorage, "env");
      assert.match(envStatus.message, /来自环境变量 HIFABU_DEVICE_TOKEN/);
      assert.match(capture(await environmentRun(refreshToken, "cloud", "status", "--human")), /来自环境变量 HIFABU_DEVICE_TOKEN/);
      assert.equal(JSON.parse(capture(await environmentRun(refreshToken, "cloud", "login"))).loggedIn, true);
      const groups = JSON.parse(capture(await environmentRun(refreshToken, "group", "list", "--json")));
      assert.equal(groups.reason, "no_publisher");
      assert.equal(groups.reportedAt, null);
      assert.deepEqual(groups.groups, []);
      assert.match(groups.nextStep, /登录同一个账号/);
      await assert.rejects(environmentRun(refreshToken, "cloud", "logout"), (failure) => {
        assert.equal(failure.code, 1, failure.message);
        const { error } = JSON.parse(capture(failure));
        assert.equal(error.code, "cloud_logout_env_token");
        assert.match(error.message, /从环境里移除它.*我的 Hifabu/);
        return true;
      });
      for (const [token, code] of [["", "cloud_environment_credential_invalid"], [rejectedToken, "cloud_environment_credential_failed"]]) {
        await assert.rejects(environmentRun(token, "cloud", "status"), (failure) => {
          if (failure.code !== 1) throw failure;
          assert.equal(JSON.parse(capture(failure)).error.code, code);
          return true;
        });
      }
      assert.equal(readFileSync(metadata, "utf8"), localFile);
      assert.equal(readFileSync(vault, "utf8"), leftoverToken);
      assert.equal(revoked, beforeEnvLogout);
      assert.equal(readFileSync(operations, "utf8"), beforeEnvOperations);

      const ps = readFileSync(snapshots, "utf8");
      const log = readFileSync(operations, "utf8");
      assert.ok(ps.includes(platform === "darwin" ? "security -i" : "secret-tool store"), "ps captured the live credential tool");
      assert.match(log, new RegExp(`"hifabu","${platform === "darwin" ? "-a" : "device"}","${deviceId}"`));
      if (platform === "darwin") assert.match(log, /^\["-i"\]$/m);
      for (const stream of [...output, ps, log, file]) {
        assert.ok(secrets.every((secret) => !stream.includes(secret)), `${storage}: no fixture secret in captured stream`);
      }
      assert.doesNotMatch(output.join("\n"), /请解锁钥匙串|cloud_credential_store_failed/);
      evidence(`${storage}: preflight before authorization, locked-at-start and locked-mid-login scenarios completed with one authorization each; logout removed both stores; ps, argv, stdout, stderr and logs contained 0 credential values`);
    });
  }
});

test("ACC-maker-01/02/04/05: offline CLI parity, queued retry and credential revocation", {
  skip: process.platform === "win32" && "uses the POSIX maker shell launcher", timeout: 60_000,
}, async (t) => {
  const directory = temp(t);
  const dataDir = join(directory, "maker");
  const home = join(directory, "full");
  const key = join(directory, "key.pem");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(key, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const cloudPort = await freePort();
  const relayPort = await freePort();
  const origin = `http://127.0.0.1:${cloudPort}`;
  const url = `http://127.0.0.1:${relayPort}`;
  const google = await fakeGoogle();
  const cloud = createCloudServer({ origin, relayUrl: url, signingKeyFile: key, dataDir: directory, google: google.config });
  let relay;
  let daemon;
  let daemonExit;
  t.after(async () => {
    if (daemon) {
      daemon.kill("SIGTERM");
      await daemonExit;
    }
    if (relay?.server.listening) await relay.close();
    for (const server of [cloud, google.server]) if (server.listening) await close(server);
  });
  await listen(cloud, cloudPort);
  async function startRelay() {
    relay = createRelayServer({
      dataDir: join(directory, "relay"), freeBytes: () => 6 * 1024 ** 3,
      machinePublicKey: publicKey.export({ type: "spki", format: "pem" }),
    });
    await relay.listen({ port: relayPort });
  }
  await startRelay();
  const control = openControlStore(join(directory, "control.db"));
  const { token, user } = control.signIn({ provider: "google", subject: "maker-fixture", email: "maker@example.test" });
  control.setRelayGrant(user.id, { enabled: true });
  control.close();
  const session = { Cookie: `${sessionCookieName}=${token}` };
  const decide = (link) => callCloud(origin, "device.link.decide", {
    code: new URL(link).searchParams.get("code"), decision: "allow",
  }, session);

  const browserLog = join(directory, "opened");
  const opener = join(directory, process.platform === "darwin" ? "open" : "xdg-open");
  writeFileSync(opener, '#!/bin/sh\nprintf "%s" "$1" > "$HIFABU_TEST_BROWSER"\n', { mode: 0o700 });
  const env = { ...process.env, HIFABU_HOME: home, HIFABU_ORIGIN: origin, HIFABU_TEST_BROWSER: browserLog, PATH: `${directory}:${process.env.PATH}` };
  const bin = isolatedPath(directory, ["awk", "dirname", "node"]);
  const makerEnv = { ...env, PATH: `${directory}:${bin}` }; // Deliberately exclude real credential tools.
  const runMaker = (...args) => exec(maker, ["--data", dataDir, "--offline", ...args], { env: makerEnv, timeout: 20_000 });
  const runFull = (...args) => exec(process.execPath, [full, ...args], { env, timeout: 20_000 });

  async function loginMaker() {
    rmSync(browserLog, { force: true });
    const completion = runMaker("cloud", "login", "--name", "离线制作机").then((result) => ({ result }), (error) => ({ error }));
    const link = await eventually(() => {
      try { return readFileSync(browserLog, "utf8"); } catch (error) { if (error.code !== "ENOENT") throw error; }
    });
    await decide(link);
    const { result, error } = await completion;
    if (error) throw error;
    const status = JSON.parse(result.stdout);
    assert.equal(status.role, "maker");
    assert.equal(status.loggedIn, true);
    assert.doesNotMatch(result.stdout + result.stderr, /refreshToken|machineToken/);
  }

  await loginMaker();
  const credential = join(dataDir, "device.json");
  const saved = JSON.parse(readFileSync(credential, "utf8"));
  assert.equal(statSync(credential).mode & 0o777, 0o600);
  assert.ok(saved.refreshToken);
  assert.ok(!Object.hasOwn(saved, "machineToken"));
  const cached = JSON.parse((await runMaker("cloud", "status")).stdout);
  assert.equal(cached.loggedIn, true);
  assert.equal(cached.credentialStorage, "file");
  assert.match((await runMaker("cloud", "status", "--human")).stdout, /device\.json.*600/);
  const listGroups = async () => JSON.parse((await runMaker("group", "list", "--json")).stdout);
  const noPublisher = await listGroups();
  assert.equal(noPublisher.reason, "no_publisher");
  assert.equal(noPublisher.reportedAt, null);
  assert.deepEqual(noPublisher.groups, []);
  assert.equal((await runMaker("group", "list")).stdout.trim(), noPublisher.nextStep);

  const execLink = await callCloud(origin, "device.link.start", { name: "离线发布机", role: "executor" });
  await decide(execLink.url);
  const executor = await callCloud(origin, "device.link.poll", {}, bearer(execLink.pollToken));
  await listDeliveries({ url, token: executor.machineToken });
  const outdated = await listGroups();
  assert.equal(outdated.reason, "publisher_outdated");
  assert.equal(outdated.reportedAt, null);
  assert.match(outdated.nextStep, /版本太旧.*更新/);

  await t.test("ACC-plugin-fb-02: startup, login, and group or account changes report before the next pull", async () => {
    const executorHome = join(directory, "exec");
    const publisherEnv = { ...env, HIFABU_HOME: executorHome, HIFABU_RELAY_START_DELAY_MS: "300000" };
    const runPublisher = (...args) => exec(process.execPath, [full, ...args], { env: publisherEnv, timeout: 20_000 });
    await runPublisher("init");
    const credentials = join(executorHome, ".config", "versekit", "credentials");
    mkdirSync(credentials, { recursive: true, mode: 0o700 });
    writeFileSync(join(credentials, "hifabu-machine.json"), JSON.stringify({ ...executor, checkedAt: Date.now(), origin }), { mode: 0o600 });
    const makerMachine = await callCloud(origin, "device.refresh", {}, bearer(saved.refreshToken));
    const publisherPort = await freePort();
    const publisherDaemon = spawn(process.execPath, [full, "serve", "--offline", "--port", String(publisherPort)],
      { env: publisherEnv, stdio: "ignore" });
    const exit = once(publisherDaemon, "exit");
    const snapshot = () => getGroupSnapshot({ url, token: makerMachine.machineToken });
    const checkSnapshot = (matches) => eventually(async () => {
      const current = await snapshot();
      return current && matches(current) ? current : null;
    }, 10_000);
    try {
      await checkSnapshot(({ groups }) => groups.length === 0);
      const noGroups = await listGroups();
      assert.equal(noGroups.reason, "no_groups");
      assert.match(noGroups.nextStep, /建一个并接入账号/);
      assert.ok(noGroups.reportedAt > 0);
      await runPublisher("group", "add", "新组");
      await checkSnapshot(({ groups }) => groups[0]?.name === "新组");
      await runPublisher("group", "rename", "新组", "改名组");
      await checkSnapshot(({ groups }) => groups[0]?.name === "改名组");
      const { id } = JSON.parse((await runPublisher("account", "add", "bilibili", "--group", "改名组", "--name", "测试号")).stdout);
      await checkSnapshot(({ groups }) => groups[0]?.accounts[0]?.name === "测试号");
      await runPublisher("account", "rename", id, "--name", "改名号");
      const renamed = await checkSnapshot(({ groups }) => groups[0]?.accounts[0]?.name === "改名号");
      assert.deepEqual(renamed.groups, [{ name: "改名组", accounts: [{ platform: "bilibili", name: "改名号", state: "ok" }] }]);
      assert.deepEqual((await listGroups()).groups, renamed.groups, "ACC-acctname-05：插件下次读取就拿到新名字");
      await runPublisher("account", "remove", id);
      const removed = await checkSnapshot(({ groups }) => groups[0]?.accounts.length === 0);
      await runPublisher("cloud", "logout");
      rmSync(browserLog, { force: true });
      const login = runPublisher("cloud", "login", "--name", "重新接入的离线发布机");
      // Attach the rejection handler before waiting for the stub browser.
      const result = login.then(({ stdout }) => JSON.parse(stdout), (error) => ({ error }));
      const link = await eventually(() => {
        if (existsSync(browserLog)) return readFileSync(browserLog, "utf8");
      });
      await decide(link);
      const linked = await result;
      if (linked.error) throw linked.error;
      assert.equal(linked.state, "linked");
      const afterLogin = await checkSnapshot(({ device, reportedAt }) => device.id !== removed.device.id && reportedAt > removed.reportedAt);
      assert.deepEqual(afterLogin.groups, removed.groups);
    } finally {
      publisherDaemon.kill("SIGTERM");
      await exit;
    }
  });

  const fullLink = await callCloud(origin, "device.link.start", { name: "离线完整版", role: "maker" });
  await decide(fullLink.url);
  const fullDevice = await callCloud(origin, "device.link.poll", {}, bearer(fullLink.pollToken));
  await runFull("init");
  const configDir = join(home, ".config", "versekit");
  const configFile = join(configDir, "config.json");
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  const group = "离线测试组";
  config.relay = { default_group: group };
  writeFileSync(configFile, JSON.stringify(config));
  const fullCredentialDir = join(configDir, "credentials");
  mkdirSync(fullCredentialDir, { recursive: true, mode: 0o700 });
  const checkedAt = Date.now();
  writeFileSync(join(fullCredentialDir, "hifabu-machine.json"), JSON.stringify({ ...fullDevice, checkedAt, origin }), { mode: 0o600 });
  const daemonPort = await freePort();
  daemon = spawn(process.execPath, [full, "serve", "--offline", "--port", String(daemonPort)], { env, stdio: "ignore" });
  daemonExit = once(daemon, "exit");
  await eventually(() => fetch(`http://127.0.0.1:${daemonPort}/api/groups`).then((response) => response.ok, () => false));
  await runFull("group", "add", group);
  await runFull("account", "add", "xiaohongshu", "--group", group, "--name", "离线账号");

  const snapshot = {
    device: { name: "离线发布机" }, reportedAt: Date.now() - 1000,
    groups: [{ name: group, default: true, accounts: [{ platform: "xiaohongshu", name: "离线账号" }] }],
  };
  const pull = (groupSnapshot = snapshot) => listDeliveries({
    url, token: executor.machineToken, accepts: ["hifabu.delivery/1"], groupSnapshot,
  });
  await pull();
  const miniGroups = JSON.parse((await runMaker("group", "list", "--json")).stdout);
  const fullGroups = JSON.parse((await runFull("group", "list", "--json")).stdout);
  assert.deepEqual(miniGroups.groups, snapshot.groups);
  assert.deepEqual(fullGroups.groups.map(({ name, default: selected, accounts }) => ({ name, default: selected, accounts })), miniGroups.groups);
  assert.equal(miniGroups.reportedAt, snapshot.reportedAt);
  assert.equal(typeof fullGroups.reportedAt, typeof miniGroups.reportedAt);
  assert.ok(fullGroups.reportedAt > miniGroups.reportedAt);
  assert.equal(miniGroups.device.name, snapshot.device.name);
  assert.ok(!Object.hasOwn(miniGroups, "current"));
  assert.equal(fullGroups.current.name, group);

  const clip = Buffer.from("offline maker fixture");
  writeFileSync(join(directory, "preview.mp4"), clip);
  const manifest = join(directory, "manifest.json");
  writeFileSync(manifest, JSON.stringify({
    schema: "hifabu.delivery/1",
    work: { key: "offline/17", title: "离线预览" },
    cuts: [{ video: { name: "preview.mp4", size: clip.length, sha256: hash(clip) }, copy: { default: { title: "长".repeat(21) } } }],
    target: { group }, from: { client: "maker-test" },
  }));
  const dryRun = ["work", "push", manifest, "--dry-run", "--json"];
  const [previewFull, previewMaker] = await Promise.all([runFull(...dryRun), runMaker(...dryRun)]);
  // No volatile fields in this test. Use both stdout byte sequences unchanged.
  assert.equal(previewMaker.stdout, previewFull.stdout);
  const preview = JSON.parse(previewMaker.stdout);
  assert.equal(preview.dryRun, true);
  assert.deepEqual(preview.rejected.map(({ platform }) => platform), ["xiaohongshu"]);
  assert.equal(preview.publishedChangedPreview, null);
  assert.equal(preview.publishedChangedPreviewNote, null);
  assert.equal(preview.ok, true);
  assert.equal(preview.confirmBlocked, 1);
  assert.deepEqual(preview.problems.map(({ code, field, blocksConfirm }) => ({ code, field, blocksConfirm })),
    [{ code: "copy_too_long", field: "title", blocksConfirm: true }]);
  assert.deepEqual(await pull(), []);
  assert.throws(() => statSync(join(dataDir, "queue")), { code: "ENOENT" }, "预览没有登记上传");
  evidence("FULL DRY RUN\n" + previewFull.stdout + "MAKER DRY RUN\n" + previewMaker.stdout + "MATCH: byte-for-byte (no fields excluded)");

  const invalidPath = join(directory, "unknown-fields.json");
  const invalid = JSON.parse(readFileSync(manifest, "utf8"));
  invalid.extra = true;
  invalid.work.topic = "未知字段";
  invalid.cuts.push({ ...invalid.cuts[0], platform: "bilibili" });
  invalid.cuts[0].copy.default.subtitle = "未知字段";
  invalid.cuts[0].video.duration = 1;
  invalid.target.account = "unknown";
  invalid.from.tool = "unknown";
  writeFileSync(invalidPath, JSON.stringify(invalid));
  for (const mode of [[], ["--dry-run"]]) {
    const args = ["work", "push", invalidPath, "--json", ...mode];
    const reject = (run) => run(...args).then(() => assert.fail("未知字段必须拒绝"), ({ code, stdout }) => {
      assert.equal(code, 1);
      return JSON.parse(stdout);
    });
    const [fromFull, fromMaker] = await Promise.all([reject(runFull), reject(runMaker)]);
    assert.deepEqual(fromMaker, fromFull);
    assert.equal(fromMaker.error.code, "unknown_field");
    for (const field of ["extra", "work.topic", "cuts[1].platform", "cuts[0].copy.default.subtitle", "cuts[0].video.duration", "target.account", "from.tool"]) {
      assert.ok(fromMaker.error.message.includes("「" + field + "」"), field);
    }
  }
  assert.deepEqual(await pull(), []);
  assert.throws(() => statSync(join(dataDir, "queue")), { code: "ENOENT" }, "未知字段没有登记上传");
  const makerMachine = await callCloud(origin, "device.refresh", {}, bearer(saved.refreshToken));
  const blob = await fetch(url + "/v1/blobs/" + hash(clip) + "/status", { headers: bearer(makerMachine.machineToken) });
  assert.deepEqual(await blob.json(), { complete: false, received: 0 });

  const coverFile = (name, width, height) => {
    const bytes = Buffer.alloc(33);
    Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(bytes);
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    writeFileSync(join(directory, name), bytes);
    return { name, size: bytes.length, sha256: hash(bytes) };
  };

  await t.test("ACC-plugin-flow-05: both CLI previews realign a mislabeled cover", async () => {
    await listDeliveries({ url, token: executor.machineToken, accepts: ["hifabu.delivery/1"],
      features: ["cut-covers"], groupSnapshot: snapshot });
    const doc = JSON.parse(readFileSync(manifest, "utf8"));
    Object.assign(doc.cuts[0], { title: "中文竖屏", covers: {
      "16:9": coverFile("mislabeled.png", 1080, 1440),
    } });
    const path = join(directory, "cover-ratio-check.json");
    writeFileSync(path, JSON.stringify(doc));
    const preview = (run) => run("work", "push", path, "--dry-run", "--json").then(({ stdout }) => JSON.parse(stdout));
    const [fullPreview, makerPreview] = await Promise.all([preview(runFull), preview(runMaker)]);
    assert.deepEqual(makerPreview, fullPreview);
    assert.ok(makerPreview.warnings.some(({ code, message }) =>
      code === "cover_ratio_adjusted" && message === "mislabeled.png 实际是 3:4，按 3:4 用了。"));
  });

  await t.test("ACC-covers-09: both CLIs report which cover each platform will use", async () => {
    await listDeliveries({
      url, token: executor.machineToken, accepts: ["hifabu.delivery/1"], features: ["cut-targets", "cut-covers"],
      groupSnapshot: {
        ...snapshot, reportedAt: Date.now(), groups: [{ name: group, accounts: [
          { platform: "douyin", name: "抖音号", state: "ok" },
          { platform: "bilibili", name: "B站号", state: "ok" },
        ] }],
      },
    });
    const vertical = coverFile("vertical.png", 1080, 1920);
    const portrait = coverFile("portrait.png", 1080, 1440);
    const standard = coverFile("standard.png", 1200, 900);
    const landscape = coverFile("landscape.png", 1280, 720);
    const doc = JSON.parse(readFileSync(manifest, "utf8"));
    const [cut] = doc.cuts;
    doc.cuts = [
      { ...cut, title: "抖音两张", platforms: ["douyin"], covers: { "9:16": vertical, "3:4": portrait } },
      { ...cut, title: "B站两张", platforms: ["bilibili"], covers: { "4:3": standard, "16:9": landscape } },
      { ...cut, title: "抖音只有 3:4", platforms: ["douyin"], covers: { "3:4": portrait } },
    ];
    const path = join(directory, "cover-preview.json");
    writeFileSync(path, JSON.stringify(doc));
    const args = ["work", "push", path, "--dry-run", "--json"];
    const [fromFull, fromMaker] = await Promise.all([runFull(...args), runMaker(...args)]);
    assert.equal(fromMaker.stdout, fromFull.stdout);
    const { problems } = JSON.parse(fromMaker.stdout);
    assert.deepEqual(problems.map(({ cut, platform, slot, code, reason, blocksConfirm }) =>
      [cut, platform, slot, code, reason, blocksConfirm]), [
      ["抖音两张", "douyin", "3:4", "cover_unsupported", "抖音用 9:16 那张，3:4 那张暂时用不上", false],
      ["B站两张", "bilibili", "16:9", "cover_unsupported", "B站用 4:3 那张，16:9 那张暂时用不上", false],
      ["抖音只有 3:4", "douyin", "9:16", "cover_missing_ratio", "抖音要 9:16 封面，这支没给，会用抖音默认封面", false],
      ["抖音只有 3:4", "douyin", "3:4", "cover_unsupported", "抖音的 3:4 封面暂时传不上去，会用抖音默认封面", false],
    ]);
  });

  await t.test("ACC-outdated-01/03: both CLIs check targets and show the wait for an older publisher", async () => {
    const report = (features, accounts) => listDeliveries({
      url, token: executor.machineToken, accepts: ["hifabu.delivery/1"], features,
      groupSnapshot: {
        ...snapshot, reportedAt: Date.now(),
        groups: [{ name: group, accounts }],
      },
    });
    const accounts = [
      { platform: "xiaohongshu", name: "短片账号", state: "needs_login" },
      { platform: "youtube", name: "英文账号", state: "ok" },
    ];
    const path = join(directory, "cut-targets.json");
    const doc = JSON.parse(readFileSync(manifest, "utf8"));
    Object.assign(doc.cuts[0], {
      title: "英文横屏", language: "en", platforms: ["youtube"],
      copy: { default: { title: "A".repeat(72) }, xiaohongshu: { title: "长".repeat(30) } },
    });
    const write = () => writeFileSync(path, JSON.stringify(doc));
    const args = ["work", "push", path, "--json"];
    const previews = async () => {
      const [full, plugin] = await Promise.all([runFull(...args, "--dry-run"), runMaker(...args, "--dry-run")]);
      assert.equal(plugin.stdout, full.stdout);
      return JSON.parse(plugin.stdout);
    };
    const rejects = async (code, message) => {
      for (const mode of [[], ["--dry-run"]]) {
        const reject = (run) => run(...args, ...mode).then(() => assert.fail("预检必须失败"), (err) => JSON.parse(err.stdout).error);
        const [full, plugin] = await Promise.all([reject(runFull), reject(runMaker)]);
        assert.deepEqual(plugin, full);
        assert.equal(plugin.code, code);
        assert.match(plugin.message, message);
      }
    };
    write();
    await report(undefined, accounts);
    const outdated = await previews();
    assert.deepEqual(outdated.cuts, [{ title: "英文横屏", language: "en", platforms: ["youtube"] }]);
    assert.deepEqual(outdated.warnings.map(({ code }) => code), ["publisher_outdated"]);
    await report(["cut-targets"], accounts);
    const targeted = await previews();
    assert.deepEqual(targeted.cuts, [{ title: "英文横屏", language: "en", platforms: ["youtube"] }]);
    assert.deepEqual(targeted.rejected, []);
    assert.deepEqual(targeted.warnings, []);
    assert.equal(targeted.confirmBlocked, 0);
    delete doc.cuts[0].platforms;
    write();
    const groupWide = await previews();
    assert.equal(groupWide.rejected[0].platform, "xiaohongshu");
    assert.deepEqual(groupWide.warnings, []);
    assert.deepEqual(groupWide.problems.filter(({ code }) => code === "account_needs_login"), [{
      code: "account_needs_login", platform: "xiaohongshu", account: "短片账号", blocksConfirm: false,
      reason: "小红书要在发布机重新登录；可以先确认，登录后再发",
      nextStep: "在发布机重新登录",
    }]);
    assert.equal(groupWide.confirmBlocked, 1);
    assert.deepEqual(groupWide.problems.map(({ code, blocksConfirm }) => [code, blocksConfirm]),
      [["copy_too_long", true], ["account_needs_login", false]]);
    const humanArgs = ["work", "push", path, "--dry-run", "--human"];
    const [humanFull, humanMaker] = await Promise.all([runFull(...humanArgs), runMaker(...humanArgs)]);
    assert.equal(humanFull.stdout, humanMaker.stdout);
    assert.equal((humanMaker.stdout.match(/短片账号：小红书要在发布机重新登录；可以先确认，登录后再发。/g) ?? []).length, 1);
    doc.cuts[0].platforms = ["bilibili"];
    write();
    await report(undefined, accounts);
    await rejects("platform_not_in_group", /英文横屏.*bilibili.*xiaohongshu.*youtube/);
    assert.throws(() => statSync(join(dataDir, "queue")), { code: "ENOENT" });
    const untouched = await fetch(url + "/v1/blobs/" + hash(clip) + "/status", { headers: bearer(makerMachine.machineToken) });
    assert.deepEqual(await untouched.json(), { complete: false, received: 0 });

    const bytes = Buffer.from("video held for publisher update");
    const video = { name: "waiting-for-update.mp4", size: bytes.length, sha256: hash(bytes) };
    writeFileSync(join(directory, video.name), bytes);
    doc.work.key = "offline/publisher-update";
    Object.assign(doc.cuts[0], { platforms: ["youtube"], video });
    write();
    const submitted = JSON.parse((await runMaker(...args)).stdout);
    assert.deepEqual(submitted.warnings.map(({ code }) => code), ["publisher_outdated"]);
    const command = ["delivery", "show", submitted.id, "--json"];
    const waiting = await eventually(async () => {
      const view = JSON.parse((await runMaker(...command)).stdout);
      return view.state === "waiting_for_publisher_update" && view;
    });
    assert.equal(waiting.message, "还在 Hifabu 上，等发布机更新后收下。");
    assert.deepEqual(JSON.parse((await runFull(...command)).stdout), waiting);
    const pull = await report(["cut-targets"], accounts);
    assert.deepEqual(pull.find(({ id }) => id === submitted.id).manifest.cuts, doc.cuts);
    await reportState({ url, token: executor.machineToken, id: submitted.id, state: "ingested" });
    for (const run of [runFull, runMaker]) {
      assert.equal(JSON.parse((await run(...command)).stdout).state, "awaiting_confirmation");
    }
  });

  mkdirSync(join(directory, ".hifabu"));
  writeFileSync(join(directory, ".hifabu", "project.json"), '{"id":"offline_project"}');
  mkdirSync(join(dataDir, "projects"));
  const preference = join(dataDir, "projects", "offline_project.json");
  writeFileSync(preference, JSON.stringify({ group }));
  const legacy = join(directory, "legacy.json");
  writeFileSync(legacy, JSON.stringify({ title: "旧格式", cuts: [{ versions: [{ asset: "preview.mp4", language: "zh" }] }] }));
  const previewLegacy = await runMaker("work", "push", legacy, "--dry-run");
  assert.equal(JSON.parse(previewLegacy.stdout).group, group);
  const singleOverride = await runMaker("work", "push", legacy, "--group", "临时组", "--dry-run");
  assert.equal(JSON.parse(singleOverride.stdout).group, "临时组");
  assert.deepEqual(JSON.parse(readFileSync(preference, "utf8")), { group });

  await relay.close();
  const queued = JSON.parse((await runMaker("work", "push", manifest)).stdout);
  assert.equal(queued.state, "pending");
  const { work } = JSON.parse(readFileSync(manifest, "utf8"));
  const remembered = JSON.parse(readFileSync(join(dataDir, "deliveries.json"), "utf8"))[work.key];
  assert.deepEqual([remembered.projectId, remembered.episode, remembered.title],
    [work.key.split("/")[0], work.key.slice(work.key.indexOf("/") + 1), work.title], "ACC-data-06b: delivered episodes stay recorded");
  const jobFile = join(dataDir, "queue", queued.id + ".json");
  assert.equal(statSync(jobFile).mode & 0o777, 0o600);
  await eventually(() => JSON.parse(readFileSync(jobFile, "utf8")).job.errorCode === "unreachable");
  const queuedView = JSON.parse((await runMaker("delivery", "show", queued.id)).stdout);
  assert.equal(queuedView.state, "queued");
  assert.match(queuedView.message, /重启后，下次用 Hifabu 时接着传/);
  await startRelay();
  assert.deepEqual(await eventually(async () => {
    const rows = await pull();
    if (rows.length) assert.equal(rows[0].manifest.from.client, "maker-test");
    return rows.length ? rows.map(({ id }) => id) : null;
  }), [queued.id]);
  assert.equal(JSON.parse((await runMaker("delivery", "list")).stdout).deliveries[0].id, queued.id);
  assert.throws(() => statSync(jobFile), { code: "ENOENT" });

  await t.test("ACC-plugin-fb-15/16: both CLIs report reused files and remaining upload bytes", async () => {
    const repeat = JSON.parse(readFileSync(manifest, "utf8"));
    repeat.cuts[0].copy.default.title = "只改标题";
    const repeatPath = join(directory, "repeat.json");
    writeFileSync(repeatPath, JSON.stringify(repeat));
    const command = ["work", "push", repeatPath];
    const json = async (run, ...args) => JSON.parse((await run(...command, ...args, "--json")).stdout);
    const expected = {
      files: [{ name: "preview.mp4", size: clip.length, upload: false }], bytes: 0, totalBytes: clip.length, etaSeconds: 0,
    };
    const transfer = ({ files, bytes, totalBytes, etaSeconds }) => ({ files, bytes, totalBytes, etaSeconds });
    const uploads = [];
    const capture = (req) => {
      if (req.method === "PUT" && req.url.startsWith("/v1/blobs/")) uploads.push(req.url);
    };
    relay.server.prependListener("request", capture);
    try {
      for (const run of [runFull, runMaker]) {
        assert.deepEqual(transfer(await json(run, "--dry-run")), expected);
        const submitted = await json(run);
        assert.deepEqual(transfer(submitted), expected);
        await eventually(async () => (await pull()).some(({ id }) => id === submitted.id));
      }
      const human = async (run, ...args) => (await run(...command, ...args, "--human")).stdout;
      const humanPreview = await human(runFull, "--dry-run");
      assert.equal(await human(runMaker, "--dry-run"), humanPreview);
      assert.match(humanPreview, /^这次只更新文案，不用重传视频$/m);
      for (const run of [runFull, runMaker]) {
        const submitted = await human(run);
        assert.match(submitted, /^这次只更新文案，不用重传视频$/m);
        const id = submitted.match(/dl_[0-9a-f]+/)[0];
        await eventually(async () => (await pull()).some((row) => row.id === id));
      }
      assert.deepEqual(uploads, []);

      const cover = Buffer.from("partial cover fixture");
      const coverSha = hash(cover);
      repeat.cuts[0].cover = { name: "partial.png", sha256: coverSha, size: cover.length };
      writeFileSync(join(directory, "partial.png"), cover);
      writeFileSync(repeatPath, JSON.stringify(repeat));
      const partial = await fetch(`${url}/v1/blobs/${coverSha}?offset=0&total=${cover.length}`, {
        method: "PUT", headers: bearer(makerMachine.machineToken), body: cover.subarray(0, 7),
      });
      assert.equal(partial.status, 202);
      assert.deepEqual(await partial.json(), { complete: false, received: 7 });
      uploads.length = 0;
      const mixed = await json(runFull, "--dry-run");
      assert.deepEqual(transfer(await json(runMaker, "--dry-run")), transfer(mixed));
      assert.deepEqual(mixed.files, [...expected.files, { name: "partial.png", size: cover.length, upload: true }]);
      assert.equal(mixed.bytes, cover.length - 7);
      assert.equal(mixed.totalBytes, clip.length + cover.length);
      assert.equal(mixed.etaSeconds, mixed.transfer.uploadSeconds + mixed.transfer.downloadSeconds);
      const submitted = await json(runMaker);
      assert.deepEqual(transfer(submitted), transfer(mixed));
      await eventually(async () => (await pull()).some(({ id }) => id === submitted.id));
      assert.deepEqual(uploads, [`/v1/blobs/${coverSha}?offset=7&total=${cover.length}`]);
    } finally {
      relay.server.off("request", capture);
    }
  });

  await t.test("ACC-nolink-03: maker plugin reports Bilibili links in preview and delivery without blocking", async (t) => {
    t.after(() => pull({ ...snapshot, reportedAt: Date.now() }));
    const pullTargeted = () => listDeliveries({
      url, token: executor.machineToken, accepts: ["hifabu.delivery/1"], features: ["cut-targets"],
      groupSnapshot: { ...snapshot, reportedAt: Date.now(), groups: [{ name: group, accounts: [
        { platform: "bilibili", name: "B站账号" }, { platform: "youtube", name: "英文账号" },
      ] }] },
    });
    await pullTargeted();
    const doc = JSON.parse(readFileSync(manifest, "utf8"));
    const link = "https://ec.europa.eu/example";
    const body = `消息来源 ${link}。` + "这是用于测试文案回退预览长度的正文。".repeat(3);
    const copy = { default: { body, tags: ["中转"] }, bilibili: { title: "B站标题" } };
    const { video } = doc.cuts[0];
    doc.cuts = [
      { title: "英文版", language: "en", platforms: ["youtube"], video, copy },
      { title: "B站版", language: "zh", platforms: ["bilibili"], video, copy },
      { title: "B站独立版", language: "zh", platforms: ["bilibili"], video, copy: {
        ...copy, bilibili: { title: "完整文案", body: "独立正文", tags: ["独立话题"] },
      } },
    ];
    const path = join(directory, "copy-checks.json");
    writeFileSync(path, JSON.stringify(doc));
    const args = ["work", "push", path];
    const preview = JSON.parse((await runMaker(...args, "--dry-run", "--json")).stdout);
    const { problems, warnings } = preview;
    assert.deepEqual(preview.rejected, []);
    assert.deepEqual(problems.map(({ code, cut, platform, field, matches, blocksConfirm }) =>
      ({ code, cut, platform, field, matches, blocksConfirm })), [{
      code: "copy_has_link", cut: "B站版", platform: "bilibili", field: "body", matches: [link], blocksConfirm: false,
    }]);
    assert.equal(problems[0].reason, `B站不能放链接，只有 YouTube 可以（正文：${link}）`);
    assert.equal(preview.confirmBlocked, 0);
    assert.deepEqual(warnings.map(({ code, cut, platform, fields, bodyPreview }) => ({ code, cut, platform, fields, bodyPreview })), [{
      code: "copy_fallback", cut: "B站版", platform: "bilibili", fields: ["body", "tags"], bodyPreview: [...body].slice(0, 30).join(""),
    }]);
    assert.equal(warnings[0].blocksConfirm, false);
    const human = (await runMaker(...args, "--dry-run", "--human")).stdout;
    assert.ok(human.includes(problems[0].reason));
    assert.doesNotMatch(human, /确认不了|删掉链接后才能确认|官网|通用正文前 30 字/);
    assert.match(human, /B站沿用了通用正文/);

    const fullPreview = JSON.parse((await runFull(...args, "--dry-run", "--json")).stdout);
    assert.deepEqual(fullPreview.problems ?? [], []);
    assert.deepEqual(fullPreview.warnings, warnings);
    assert.equal(fullPreview.confirmBlocked, 0);

    const submitted = JSON.parse((await runMaker(...args, "--json")).stdout);
    assert.equal(submitted.ok, true);
    assert.equal(submitted.confirmBlocked, 0);
    assert.doesNotMatch(submitted.message, /确认不了/);
    assert.deepEqual(submitted.problems, problems);
    assert.deepEqual(submitted.warnings, warnings);
    const queued = await eventually(async () => (await pullTargeted()).find(({ id }) => id === submitted.id));
    assert.equal(queued.manifest.cuts[1].copy.default.body, body, "检测只报告原文");
  });

  await t.test("ACC-edit-11: both CLIs preview published changes from the latest ingested delivery of the same work", async () => {
    const doc = JSON.parse(readFileSync(manifest, "utf8"));
    doc.work.key = "offline/preview-history";
    const { video } = doc.cuts[0];
    const cover = Buffer.from("published preview cover");
    writeFileSync(join(directory, "published.png"), cover);
    writeFileSync(join(directory, "renamed.png"), cover);
    doc.cuts = [
      { title: "中文竖屏", video, copy: { default: { body: "通用旧正文" }, xiaohongshu: { title: "专属标题" } } },
      { title: "英文横屏", video, cover: { name: "published.png", sha256: hash(cover), size: cover.length } },
      { title: "没发的草稿", video, copy: { default: { body: "原文" } } },
    ];
    const path = join(directory, "published-preview.json");
    const args = ["work", "push", path];
    const write = () => writeFileSync(path, JSON.stringify(doc));
    const submit = async (summary) => {
      write();
      const { id } = JSON.parse((await runMaker(...args, "--json")).stdout);
      await eventually(async () => (await pull()).find((row) => row.id === id));
      if (summary) await reportState({ url, token: executor.machineToken, id, state: "ingested", summary });
      return id;
    };
    const preview = async () => {
      write();
      const command = [...args, "--dry-run", "--json"];
      const [full, plugin] = await Promise.all([runFull(...command), runMaker(...command)]);
      assert.equal(plugin.stdout, full.stdout);
      return JSON.parse(plugin.stdout);
    };
    const kept = [
      { cut: "中文竖屏", platform: "xiaohongshu", state: "published" },
      { cut: "没发的草稿", platform: "xiaohongshu", state: "queued" },
    ];
    await submit({ kept: [] });
    const id = await submit({
      kept,
      cuts: [{ title: "英文横屏", kept: [{ platform: "xiaohongshu", state: "published_limited" }] }],
    });
    await submit();
    doc.work.key = "offline/unrelated";
    await submit({ kept: [] });
    doc.work.key = "offline/preview-history";

    assert.deepEqual((await preview()).publishedChangedPreview, []);
    doc.cuts[0].copy.xiaohongshu.body = "小红书新正文";
    doc.cuts[1].cover.name = "renamed.png";
    doc.cuts[2].copy.default.body = "草稿正文改了";
    const basis = `按上次交付 ${id} 的回报`;
    const bodyChange = { cut: "中文竖屏", platform: "xiaohongshu", fields: ["body"], how: "manual", basis };
    const changed = await preview();
    assert.deepEqual(changed.publishedChangedPreview, [bodyChange]);
    assert.equal(changed.publishedChangedPreviewNote, "以正式回报为准。");
    delete doc.cuts[1].cover;
    assert.deepEqual((await preview()).publishedChangedPreview,
      [bodyChange, { ...bodyChange, cut: "英文横屏", fields: ["cover"] }]);
  });

  const envData = join(directory, "env-maker");
  const envManifest = join(directory, "env-manifest.json");
  const envDelivery = JSON.parse(readFileSync(manifest, "utf8"));
  envDelivery.work.key = "offline/18";
  delete envDelivery.from;
  writeFileSync(envManifest, JSON.stringify(envDelivery));
  const envPush = await exec(maker, ["--data", envData, "--offline", "work", "push", envManifest], {
    env: { ...makerEnv, HIFABU_DEVICE_TOKEN: saved.refreshToken }, timeout: 20_000,
  });
  const envJob = JSON.parse(envPush.stdout);
  assert.equal(envJob.state, "pending");
  assert.equal((envPush.stdout + envPush.stderr).includes(saved.refreshToken), false);
  const envRow = await eventually(async () => (await pull()).find(({ id }) => id === envJob.id));
  assert.equal(envRow.manifest.from.client, "hifabu-plugin/" + JSON.parse(readFileSync(join(artifact, ".claude-plugin/plugin.json"), "utf8")).version);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(envManifest, "utf8")), "from"), false);
  await eventually(() => !existsSync(join(envData, "uploader.lock")));
  assert.equal(existsSync(join(envData, "device.json")), false);

  await t.test("ACC-words-02: both CLIs report that Hifabu is waiting for the publisher", async () => {
    const args = ["delivery", "show", envRow.id, "--human"];
    const [full, plugin] = await Promise.all([runFull(...args), runMaker(...args)]);
    assert.equal(plugin.stdout, full.stdout);
    assert.match(full.stdout, /已交到 Hifabu，等发布机来取。/);
    assert.doesNotMatch(full.stdout, /中转/);
  });

  await t.test("ACC-plugin-fb-19 / ACC-acctname-02: both CLIs display account names and confirmed destinations", async () => {
    const account = { account: "AssureLane", accountId: "acc_test", handle: "AI", platform: "xiaohongshu" };
    const summary = {
      message: "到了。0 条等你确认。",
      cuts: [{ title: "离线预览", platforms: ["xiaohongshu"], pending: [] }],
      kept: [{ cut: "离线预览", platform: "xiaohongshu", state: "queued" }],
      drafts: [{ ...account, suggestedAt: null }],
      problems: [{ ...account, reason: "请重新登录" }],
      rejected: [{ ...account, reason: "这支没有生成稿" }],
    };
    await reportState({ url, token: executor.machineToken, id: envRow.id, state: "ingested", summary });
    const receipt = JSON.parse((await runMaker("delivery", "show", envRow.id, "--json")).stdout);
    assert.deepEqual(receipt.summary, summary);
    const { stdout } = await runMaker("delivery", "show", envRow.id, "--human");
    assert.match(stdout, /离线预览 · 去向：小红书/);
    assert.match(stdout, /这支要发的平台都已经确认或发出了/);
    assert.match(stdout, /AssureLane · 没定时间/);
    assert.match(stdout, /AssureLane · 请重新登录/);
    assert.match(stdout, /AssureLane：这支没有生成稿/);
    assert.doesNotMatch(stdout, /\bAI\b|acc_test/);
    assert.equal((await runFull("delivery", "show", envRow.id, "--human")).stdout, stdout);
  });

  await t.test("ACC-partial-03: both CLIs require the publisher's copy-overlimit declaration before upload", async () => {
    const report = (features) => listDeliveries({
      url, token: executor.machineToken, accepts: ["hifabu.delivery/1"], features,
      groupSnapshot: { ...snapshot, reportedAt: Date.now() },
    });
    const path = join(directory, "copy-overlimit.json");
    const doc = JSON.parse(readFileSync(manifest, "utf8"));
    const title = "长".repeat(25);
    doc.work.key = "offline/copy-overlimit";
    const bytes = Buffer.from("new video for overlimit test");
    const video = { name: "copy-overlimit.mp4", size: bytes.length, sha256: hash(bytes) };
    doc.cuts[0] = { video, copy: { xiaohongshu: { title } } };
    writeFileSync(join(directory, video.name), bytes);
    writeFileSync(path, JSON.stringify(doc));
    const args = ["work", "push", path, "--json"];
    await report(undefined);
    const writes = [];
    const capture = (req) => {
      if (req.method === "PUT" || (req.method === "POST" && req.url === "/v1/deliveries")) writes.push(req.url);
    };
    relay.server.prependListener("request", capture);
    try {
      for (const run of [runFull, runMaker]) {
        await assert.rejects(run(...args), ({ code, stdout }) => {
          assert.equal(code, 1);
          const { error } = JSON.parse(stdout);
          assert.equal(error.code, "copy_too_long");
          assert.match(error.message, /小红书标题超了 5 字.*制作机上改短/);
          return true;
        });
        const preview = JSON.parse((await run(...args, "--dry-run")).stdout);
        assert.match(preview.message, /^不能交：.*小红书标题超了 5 字/);
      }
      assert.deepEqual(writes, [], "旧发布机在上传或交清单前拒绝");
    } finally {
      relay.server.off("request", capture);
    }

    const features = ["copy-overlimit"];
    await report(features);
    const overage = { platform: "xiaohongshu", label: "标题", actual: 25, limit: 20, unit: "字" };
    for (const run of [runFull, runMaker]) {
      const preview = JSON.parse((await run(...args, "--dry-run")).stdout);
      assert.deepEqual(preview.rejected, []);
      assert.equal(preview.problems[0].blocksConfirm, true);
      assert.deepEqual(preview.problems[0].overage, overage);
      const submitted = JSON.parse((await run(...args)).stdout);
      const row = await eventually(async () => (await report(features)).find(({ id }) => id === submitted.id));
      assert.equal(row.manifest.cuts[0].copy.xiaohongshu.title, title);
      await reportState({ url, token: executor.machineToken, id: row.id, state: "ingested", summary: {
        message: "到了。0 条等你确认。", problems: [{ code: "copy_too_long", blocksConfirm: true, overage }],
      } });
      const { stdout } = await run("delivery", "show", row.id, "--human");
      assert.match(stdout, /小红书标题超了 5 字，已经交过去，确认前在发布机上改短/);
      assert.doesNotMatch(stdout, /入库/);
    }
  });

  const loggedOut = JSON.parse((await runMaker("cloud", "logout")).stdout);
  assert.equal(loggedOut.loggedIn, false);
  assert.throws(() => statSync(credential), { code: "ENOENT" });
  await assert.rejects(callCloud(origin, "device.refresh", {}, bearer(saved.refreshToken)), { status: 401, code: "device_inactive" });
  evidence("file: device.json mode=0600, refresh token present, machine token absent, logout removed the file and revoked the device");
  const refreshed = await callCloud(origin, "device.refresh", {}, bearer(fullDevice.refreshToken));
  assert.equal(refreshed.role, "maker", "仍可刷新同一账号的其他设备");
  await loginMaker();
  await close(cloud);
  const offlineLogout = JSON.parse((await runMaker("cloud", "logout", "--json")).stdout);
  assert.equal(offlineLogout.loggedIn, false);
  assert.match(offlineLogout.message, /服务端没能注销这台设备.*我的 Hifabu.*手动移除/);
  assert.throws(() => statSync(credential), { code: "ENOENT" });
});
