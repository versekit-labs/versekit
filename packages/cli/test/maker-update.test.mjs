import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPluginUpdate } from "../src/maker-update.mjs";
import { atomicWriteSync } from "../../core/src/atomic-file.mjs";
import { offlineCase } from "../../../test/plugin/offline-case.mjs";

const official = "https://hifabu.com/plugin/marketplace.json";
const source = (url = official) => ({ source: "url", url });
const makeSettings = (entry = { source: source() }) => ({
  extraKnownMarketplaces: { hifabu: entry, another: { source: { source: "github", repo: "test/market" } } },
  enabledPlugins: { "hifabu@hifabu": true }, model: "sonnet", env: { EXAMPLE: "untouched" },
});
const manifest = (version) => ({ name: "hifabu", plugins: [{ name: "hifabu", version }] });
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const write = (path, data) => writeFileSync(path, JSON.stringify(data));

function fixture(t, settings = makeSettings()) {
  const root = mkdtempSync(join(tmpdir(), "hifabu-update-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, "claude");
  const settingsPath = join(config, "settings.json");
  const dataDir = join(root, "data");
  const system = join(root, "system");
  const history = join(dataDir, "plugin-updates");
  const configPlugins = join(config, "plugins");
  const known = join(configPlugins, "known_marketplaces.json");
  mkdirSync(configPlugins, { recursive: true });
  mkdirSync(system);
  write(settingsPath, settings);
  let checking = false;
  const acquireLock = async () => {
    if (checking) return null;
    checking = true;
    return { release: () => { checking = false; } };
  };
  const env = { CLAUDE_CONFIG_DIR: config };
  const logs = [];
  const plugin = (options) => createPluginUpdate({ dataDir, env, cwd: root, system, currentVersion: () => "0.3.25",
    acquireLock, saveJson: (path, value) => atomicWriteSync(path, JSON.stringify(value)), log: (message) => logs.push(message),
    request: () => assert.fail("unexpected network request"), ...options });
  return { config, settingsPath, history, known, env, plugin, logs, root, system };
}

test("ACC-plugin-update-01/02: shared offer, explicit enable, declined consent and later opt-out", async (t) => {
  for (const decision of ["accept", "decline"]) {
    await t.test(decision, (t) => {
      const { plugin, settingsPath, history, known } = fixture(t);
      const raw = readFileSync(settingsPath, "utf8");
      write(known, { hifabu: { source: source(), installLocation: "cache", lastUpdated: "untouched" } });
      const cache = readFileSync(known, "utf8");
      const [delivery, stats, feedback] = [plugin(), plugin(), plugin()];
      assert.throws(() => delivery.enable("unused"), { code: "auto_update_consent_missing" });
      const offer = delivery.offer();
      assert.match(offer.message, /持续授权.*\/plugin/);
      assert.match(offer.fingerprint, /^[0-9a-f]{64}$/);
      assert.equal(read(join(history, "auto-update-asked.json")).fingerprint, offer.fingerprint);
      assert.equal(stats.offer(), undefined);
      assert.equal(feedback.offer(), undefined);
      if (decision === "accept") {
        const mode = statSync(settingsPath).mode;
        assert.equal(stats.enable(offer.fingerprint).enabled, true);
        assert.equal(statSync(settingsPath).mode, mode);
        assert.equal(readFileSync(settingsPath, "utf8").replace(', "autoUpdate": true', ""), raw);
        assert.deepEqual(read(settingsPath), makeSettings({ source: source(), autoUpdate: true }));
        assert.equal(readFileSync(known, "utf8"), cache);
        write(settingsPath, makeSettings({ source: source(), autoUpdate: false }));
      } else {
        assert.equal(readFileSync(settingsPath, "utf8"), raw);
      }
      assert.equal(plugin().offer(), undefined);
    });
  }
  for (const autoUpdate of [true, false]) {
    const { plugin } = fixture(t, makeSettings({ source: source(), autoUpdate }));
    assert.equal(plugin().offer(), undefined);
  }
});

test("ACC-plugin-update-01: a concurrent offer owns the marker before its write completes", (t) => {
  const { plugin, history } = fixture(t);
  mkdirSync(history, { recursive: true });
  writeFileSync(join(history, "auto-update-asked.json"), "");
  assert.equal(plugin().offer(), undefined);
});

test("ACC-plugin-update-02: user and concurrent edits win over a pending offer", async (t) => {
  for (const change of ["source", "autoUpdate", "other setting"]) {
    await t.test(change, (t) => {
      const { plugin, settingsPath } = fixture(t);
      const { fingerprint } = plugin().offer();
      const edited = makeSettings();
      if (change === "source") edited.extraKnownMarketplaces.hifabu.source = source("https://other.test/marketplace.json");
      if (change === "autoUpdate") edited.extraKnownMarketplaces.hifabu.autoUpdate = false;
      if (change === "other setting") edited.model = "opus";
      write(settingsPath, edited);
      assert.throws(() => plugin().enable(fingerprint), { code: change === "source" ? "marketplace_source" : "settings_changed" });
      assert.deepEqual(read(settingsPath), edited);
    });
  }
});

test("ACC-plugin-update-03: report unmodifiable settings and keep checking when effectiveness is uncertain", async (t) => {
  const cases = [
    ["missing", "settings_missing", ({ settingsPath }) => rmSync(settingsPath)],
    ["invalid JSON", "settings_invalid", ({ settingsPath }) => writeFileSync(settingsPath, "{")],
    ["missing source", "marketplace_source", ({ settingsPath }) => write(settingsPath, makeSettings({ autoUpdate: true }))],
    ["wrong source", "marketplace_source", ({ settingsPath }) => write(settingsPath, makeSettings({ source: source("https://else.test"), autoUpdate: true }))],
    ["organization", "update_policy", ({ system }) => write(join(system, "managed-settings.json"), makeSettings({ source: source(), autoUpdate: false }))],
    ["environment", "updates_disabled", ({ env, settingsPath, known }) => {
      env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
      write(settingsPath, makeSettings({ source: source(), autoUpdate: true }));
      write(known, { hifabu: { source: source(), autoUpdate: true } });
    }],
    ["unknown cache state", undefined, ({ settingsPath }) => write(settingsPath, makeSettings({ source: source(), autoUpdate: true }))],
  ];
  if (process.platform !== "win32") cases.push(
    ["read-only file", "settings_read_only", ({ settingsPath }) => chmodSync(settingsPath, 0o444)],
    ["read-only directory", "settings_read_only", ({ config }) => chmodSync(config, 0o555)],
  );
  for (const [label, code, prepare] of cases) {
    await t.test(label, async (t) => {
      const f = fixture(t);
      t.after(() => { if (label === "read-only directory" && existsSync(f.config)) chmodSync(f.config, 0o755); });
      prepare(f);
      const before = existsSync(f.settingsPath) ? readFileSync(f.settingsPath, "utf8") : undefined;
      const plugin = f.plugin({ request: async () => Response.json(manifest("0.3.37")) });
      const offer = plugin.offer();
      assert.equal(offer?.error_code, code);
      assert.equal(offer?.fingerprint, undefined);
      if (code) {
        assert.match(offer.message, /[。]$/);
        assert.equal(offer.event, "plugin.auto_update_unavailable");
      }
      assert.equal((await plugin.check()).latest, "0.3.37");
      assert.equal(existsSync(f.settingsPath) ? readFileSync(f.settingsPath, "utf8") : undefined, before);
      if (label === "read-only directory") chmodSync(f.config, 0o755);
    });
  }
  const f = fixture(t, makeSettings({ source: source(), autoUpdate: true }));
  write(f.known, { hifabu: { source: source(), autoUpdate: true } });
  assert.equal(await f.plugin().check(), undefined, "settings and the official market cache agree");
});

test("ACC-plugin-update-04: verify trusted target, refreshed marketplace and actual installation", async (t) => {
  for (const label of ["upgrade", "current session", "stale cache", "silent refresh failure", "silent install failure", "stale release", "running a newer version", "wrong disk version"]) {
    await t.test(label, async (t) => {
      const f = fixture(t);
      const market = join(f.root, "market-cache");
      const installed = join(f.root, "installed");
      const onDisk = join(installed, ".claude-plugin/plugin.json");
      mkdirSync(join(installed, ".claude-plugin"), { recursive: true });
      write(market, manifest("0.3.25"));
      write(onDisk, { version: "0.3.25" });
      const calls = [];
      let installedVersion = "0.3.25";
      const run = async (args) => {
        const command = args.join(" ");
        calls.push(command);
        switch (command) {
        case "plugin marketplace list --json":
          return JSON.stringify([{ name: "hifabu", ...source(), installLocation: market }]);
        case "plugin marketplace update hifabu":
          if (label === "silent refresh failure") return "Could not reach marketplace";
          if (label !== "stale cache") write(market, manifest("0.3.37"));
          return "✔ Successfully updated marketplace: hifabu";
        case "plugin update hifabu@hifabu":
          if (label === "silent install failure") return "stays at 0.3.25: couldn't refresh";
          installedVersion = "0.3.37";
          if (label !== "wrong disk version") write(onDisk, { version: installedVersion });
          return "Already at the latest version";
        case "plugin list --json":
          return JSON.stringify([{ id: "hifabu@hifabu", version: installedVersion, installPath: installed }]);
        default:
          assert.fail(command);
        }
      };
      const plugin = f.plugin({ run, currentVersion: () => ({ "current session": "0.3.37", "running a newer version": "0.3.38" })[label] ?? "0.3.25",
        request: async (url) => {
          assert.equal(url, official);
          return Response.json(manifest(label === "stale release" ? "0.3.25" : "0.3.37"));
        } });
      const errors = { "stale cache": "plugin_marketplace_stale", "silent refresh failure": "plugin_marketplace_refresh_failed",
        "silent install failure": "plugin_install_failed", "stale release": "plugin_marketplace_stale", "running a newer version": "plugin_marketplace_stale", "wrong disk version": "plugin_version_mismatch" };
      if (errors[label]) {
        await assert.rejects(plugin.upgrade("0.3.37"), { code: errors[label] });
        if (["stale release", "running a newer version"].includes(label)) assert.deepEqual(calls, []);
        if (label === "stale cache") assert.ok(!calls.includes("plugin update hifabu@hifabu"));
        return;
      }
      const result = await plugin.upgrade("0.3.37");
      assert.equal(result.version, "0.3.37");
      assert.equal(result.loaded, label === "current session");
      if (!result.loaded) assert.match(result.message, /\/reload-plugins/);
      assert.deepEqual(calls, ["plugin marketplace list --json", "plugin marketplace update hifabu", "plugin marketplace list --json",
        "plugin update hifabu@hifabu", "plugin list --json"]);
    });
  }
});

test("ACC-plugin-update-05: 3-second timeout, hourly recovery, daily success and concurrent checks", { timeout: 15_000 }, async (t) => {
  const f = fixture(t);
  const local = offlineCase(t);
  let hits = 0;
  let mode = "timeout";
  const market = createServer((_req, res) => {
    hits++;
    if (mode === "timeout") return;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(manifest("0.3.37")));
  });
  await local.listen(market, "marketplace");
  f.env.HIFABU_PLUGIN_MARKETPLACE_URL = `http://127.0.0.1:${market.address().port}/marketplace.json`;
  let clock = Date.UTC(2026, 11, 26);
  const plugin = f.plugin({ now: () => clock, request: fetch });
  assert.equal(await f.plugin({ offline: true }).check(), undefined);
  assert.equal(hits, 0);
  const started = performance.now();
  const pending = plugin.check();
  assert.equal(await plugin.check(), undefined);
  assert.equal(await pending, undefined);
  assert.ok(performance.now() - started >= 2900);
  assert.equal(hits, 1);
  assert.equal(read(join(f.history, "check.json")).error_code, "plugin_update_check_failed");
  mode = "pass";
  clock += 3_600_000 - 1;
  assert.equal(await plugin.check(), undefined);
  assert.equal(hits, 1);
  clock++;
  assert.equal((await plugin.check()).latest, "0.3.37");
  clock += 86_400_000 - 1;
  assert.equal(await plugin.check(), undefined);
  assert.equal(hits, 2);
  clock++;
  assert.equal((await plugin.check()).latest, "0.3.37");
  assert.equal(hits, 3);
});
