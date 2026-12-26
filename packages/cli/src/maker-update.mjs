import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { atomicWriteSync } from "../../core/src/atomic-file.mjs";
import { isLoopback } from "../../cloud/src/transport.mjs";

const pluginManifest = new URL("../.claude-plugin/plugin.json", import.meta.url);
const marketplace = "https://hifabu.com/plugin/marketplace.json";
const updateCommand = "claude plugin marketplace update hifabu && claude plugin update hifabu@hifabu";
const numeric = /^\d+$/;

function parseVersion(value) {
  if (typeof value !== "string" || value.length > 128) return;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/.exec(value);
  if (!match || match[0] !== value) return;
  const prerelease = match[4]?.split(".") ?? [];
  if (prerelease.some((part) => /^0\d+$/.test(part))) return;
  return { release: match.slice(1, 4).map(BigInt), prerelease };
}

function isNewer(latest, current) {
  for (let i = 0; i < current.release.length; i++) {
    if (latest.release[i] !== current.release[i]) return latest.release[i] > current.release[i];
  }
  const a = latest.prerelease;
  const b = current.prerelease;
  if (!a.length || !b.length) return a.length < b.length;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] === b[i]) continue;
    const aNumeric = numeric.test(a[i]);
    const bNumeric = numeric.test(b[i]);
    if (aNumeric && bNumeric) return BigInt(a[i]) > BigInt(b[i]);
    if (aNumeric !== bNumeric) return bNumeric;
    return a[i] > b[i];
  }
  return a.length > b.length;
}

const hour = 60 * 60 * 1000;
const pluginId = "hifabu@hifabu";
const question = "要打开 Hifabu 插件的自动更新吗？这是持续授权，Claude Code 会在后台检查新版，可以在 /plugin 里关闭。";
const enabledMessage = "已打开 Hifabu 插件自动更新设置。以后由 Claude Code 在后台检查更新，新版可在重开会话后生效。可以在 /plugin 里关闭。";
const updatesDisabled = ["DISABLE_UPDATES", "DISABLE_AUTOUPDATER", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"];
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const problem = (code, message) => Object.assign(new Error(message), { code });
const sourceMatches = (source, url = marketplace) => source?.source === "url" && source.url === url;
const entryOf = (settings) => settings?.extraKnownMarketplaces?.hifabu;
const set = (value) => /^(1|true|yes|on)$/i.test(String(value));

function readOptional(path, read = readJson) {
  try { return read(path); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

function marketplaceUrl(env, offline) {
  if (offline) return;
  if (!env.HIFABU_PLUGIN_MARKETPLACE_URL) return marketplace;
  const url = new URL(env.HIFABU_PLUGIN_MARKETPLACE_URL);
  if (isLoopback(url) && ["http:", "https:"].includes(url.protocol) &&
      !url.username && !url.password && !url.search && !url.hash) return url.href;
}

function systemConfig(env) {
  if (process.platform === "darwin") return "/Library/Application Support/ClaudeCode";
  if (process.platform === "win32") return join(env.ProgramFiles || "C:\\Program Files", "ClaudeCode");
  return "/etc/claude-code";
}

function managedDocuments(config, system) {
  return [config, system].flatMap((directory) => {
    const dropIns = join(directory, "managed-settings.d");
    const files = readOptional(dropIns, readdirSync) ?? [];
    return [join(directory, "managed-settings.json"),
      ...files.filter((name) => !name.startsWith(".") && name.endsWith(".json")).map((name) => join(dropIns, name))];
  }).concat(join(config, "remote-settings.json")).map((file) => readOptional(file));
}

function policyLimits(config, system, cwd, home) {
  try {
    const documents = managedDocuments(config, system);
    const userHome = readOptional(home, realpathSync) ?? home;
    const userConfig = readOptional(config, realpathSync) ?? config;
    for (let directory = cwd;; directory = dirname(directory)) {
      const projectDir = join(directory, ".claude");
      const projectConfig = readOptional(projectDir, realpathSync);
      if (projectConfig) {
        // A session started in the home directory can see the user settings here.
        if (directory !== userHome && projectConfig !== userConfig) documents.push(readOptional(join(projectConfig, "settings.json")));
        documents.push(readOptional(join(projectConfig, "settings.local.json")));
      }
      const parent = dirname(directory);
      if (parent === directory || parent === userHome || readOptional(join(directory, ".git"), lstatSync)) break;
    }
    return documents.some((doc) => entryOf(doc) || doc?.strictKnownMarketplaces != null ||
      doc?.blockedMarketplaces != null || doc?.enabledPlugins?.[pluginId] === false ||
      doc?.policyHelper != null || updatesDisabled.some((key) => set(doc?.env?.[key])));
  } catch {
    return true;
  }
}

function versionOf(manifest) {
  const plugin = manifest?.name === "hifabu" && Array.isArray(manifest.plugins) &&
    manifest.plugins.find((plugin) => plugin?.name === "hifabu");
  if (!parseVersion(plugin?.version)) throw new Error("插件市场版本无效。");
  return plugin.version;
}

async function publishedVersion(url, request) {
  const response = await request(url, {
    credentials: "omit", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error("插件市场请求失败。");
  return versionOf(await response.json());
}

// Locate the existing object in the already parsed JSON. Insert just the
// field so unrelated text, indentation and numeric literals are preserved.
function withAutoUpdate(raw) {
  const tokens = raw.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]:,]|[^\s{}\[\]:,"]+/g);
  let cursor = tokens.next().value;
  let insertion;
  const next = () => { cursor = tokens.next().value; };
  function visit(path) {
    if (cursor[0] === "{") {
      next();
      while (cursor[0] !== "}") {
        const key = JSON.parse(cursor[0]);
        next(); // colon
        next(); // value
        visit([...path, key]);
        if (cursor[0] === ",") next();
      }
      if (path.length === 2 && path[0] === "extraKnownMarketplaces" && path[1] === "hifabu") insertion = cursor.index;
    } else if (cursor[0] === "[") {
      next();
      while (cursor[0] !== "]") {
        visit([...path, null]);
        if (cursor[0] === ",") next();
      }
    }
    next();
  }
  visit([]);
  if (insertion === undefined) throw problem("marketplace_source", "找不到 Hifabu 市场设置。");
  const field = raw.slice(0, insertion).trimEnd().length;
  return raw.slice(0, field) + ', "autoUpdate": true' + raw.slice(field);
}

const claude = promisify(execFile);
async function runClaude(args) {
  const options = { timeout: 60_000, windowsHide: true };
  // npm installs a .cmd launcher on Windows. All arguments are fixed below.
  const result = process.platform === "win32"
    ? await claude("cmd.exe", ["/d", "/s", "/c", ["claude", ...args].join(" ")], options)
    : await claude("claude", args, options);
  return result.stdout;
}

export function createPluginUpdate({ dataDir, offline, acquireLock, saveJson, log, env = process.env,
  cwd = process.cwd(), system = systemConfig(env), currentVersion = () => readJson(pluginManifest).version,
  now = Date.now, request = fetch, run = runClaude }) {
  const home = homedir();
  const config = resolve(env.CLAUDE_CONFIG_DIR || join(home, ".claude"));
  const settingsPath = join(config, "settings.json");
  const directory = join(dataDir, "plugin-updates");
  const askedPath = join(directory, "auto-update-asked.json");

  function userSettings() {
    let raw;
    try { raw = readOptional(settingsPath, (path) => readFileSync(path, "utf8")); }
    catch { throw problem("settings_unavailable", "无法读取 Claude Code 的用户设置文件。"); }
    if (raw === undefined) throw problem("settings_missing", "Claude Code 的用户设置文件不存在。");
    try { return { raw, settings: JSON.parse(raw) }; }
    catch { throw problem("settings_invalid", "Claude Code 的用户设置不是有效的 JSON。"); }
  }

  function state() {
    const { raw, settings } = userSettings();
    const entry = entryOf(settings);
    if (!sourceMatches(entry?.source)) throw problem("marketplace_source", "Hifabu 市场缺少官方来源或来源不符。");
    if (policyLimits(config, system, cwd, home)) throw problem("update_policy", "无法确认当前组织或项目设置允许更改 Hifabu 自动更新。");
    if (!set(env.FORCE_AUTOUPDATE_PLUGINS) && updatesDisabled.some((key) => set(env[key]) || set(settings.env?.[key]))) {
      throw problem("updates_disabled", "Claude Code 的环境设置关闭了插件自动更新。");
    }
    if (settings.enabledPlugins?.[pluginId] === false) throw problem("plugin_disabled", "Hifabu 插件已在用户设置中停用。");
    const cached = readOptional(join(config, "plugins/known_marketplaces.json"))?.hifabu;
    if (cached && !sourceMatches(cached.source)) throw problem("marketplace_source", "Claude Code 缓存中的 Hifabu 市场来源与官方地址不符。");
    return { raw, settings, entry, cached };
  }

  function autoUpdateEnabled() {
    try {
      const { entry, cached } = state();
      return (entry.autoUpdate === true || !Object.hasOwn(entry, "autoUpdate")) && cached?.autoUpdate === true;
    } catch {
      return false;
    }
  }

  function writableSnapshot() {
    const snapshot = state();
    if (Object.hasOwn(snapshot.entry, "autoUpdate") || typeof snapshot.cached?.autoUpdate === "boolean") return;
    try {
      const file = lstatSync(settingsPath);
      if (!file.isFile() || file.nlink !== 1 || !(file.mode & 0o222) || !(lstatSync(config).mode & 0o222)) throw new Error();
      accessSync(settingsPath, constants.W_OK);
      accessSync(config, constants.W_OK | constants.X_OK);
      const fingerprint = createHash("sha256").update(JSON.stringify([
        settingsPath, file.dev, file.ino, file.mode, file.mtimeMs, snapshot.raw,
      ])).digest("hex");
      return { ...snapshot, fingerprint, mode: file.mode & 0o777 };
    } catch {
      throw problem("settings_read_only", "Claude Code 的用户设置文件或目录不可写。");
    }
  }

  function offer() {
    try {
      // A concurrent request may have claimed the file and still be writing it.
      if (readOptional(askedPath, lstatSync)) return;
      const snapshot = writableSnapshot();
      if (!snapshot) return;
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(askedPath, JSON.stringify({ fingerprint: snapshot.fingerprint }), { flag: "wx", mode: 0o600 });
      return { fingerprint: snapshot.fingerprint, message: question };
    } catch (error) {
      if (error.code === "EEXIST") return;
      const error_code = error.code ?? "settings_unavailable";
      const message = error_code === "settings_unavailable" || !/^[a-z_]+$/.test(error_code)
        ? "无法读取或记录 Claude Code 的自动更新设置。" : error.message;
      return { error_code, message, event: "plugin.auto_update_unavailable" };
    }
  }

  function enable(fingerprint) {
    if (!/^[a-f0-9]{64}$/.test(fingerprint ?? "") || readOptional(askedPath)?.fingerprint !== fingerprint) {
      throw problem("auto_update_consent_missing", "找不到本次自动更新询问。");
    }
    const snapshot = writableSnapshot();
    const changed = () => problem("settings_changed", "Claude Code 的用户设置已变化，已停止修改。");
    if (snapshot?.fingerprint !== fingerprint) throw changed();
    const candidate = withAutoUpdate(snapshot.raw);
    snapshot.entry.autoUpdate = true;
    if (!isDeepStrictEqual(JSON.parse(candidate), snapshot.settings)) {
      throw problem("settings_verify_failed", "未能确认拟写入的内容只改动自动更新字段。");
    }
    atomicWriteSync(settingsPath, candidate, {
      chmodMode: snapshot.mode,
      replace(staged, path) {
        if (writableSnapshot()?.fingerprint !== fingerprint) throw changed();
        renameSync(staged, path);
      },
    });
    if (!isDeepStrictEqual(readJson(settingsPath), snapshot.settings)) {
      throw problem("settings_verify_failed", "未能确认自动更新字段和其他设置。");
    }
    return { enabled: true, message: enabledMessage };
  }

  async function check() {
    let lock;
    try {
      const url = marketplaceUrl(env, offline);
      if (!url || autoUpdateEnabled()) return;
      const current = currentVersion();
      const installed = parseVersion(current);
      if (!installed) return;
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      lock = await acquireLock(join(directory, "check.lock"));
      if (!lock) return;

      const path = join(directory, "check.json");
      const checkedAt = now();
      const prior = readOptional(path);
      const elapsed = checkedAt - Date.parse(prior?.checked_at);
      if (elapsed >= 0 && elapsed < (prior?.success ? 24 * hour : hour)) return;
      const record = { checked_at: new Date(checkedAt) };
      saveJson(path, record);
      let latest;
      try {
        latest = await publishedVersion(url, request);
      } catch {
        saveJson(path, { ...record, error_code: "plugin_update_check_failed", event: "plugin.update_check_failed",
          message: "无法取得 Hifabu 插件的最新版本。" });
        return;
      }
      saveJson(path, { ...record, success: true });
      if (isNewer(parseVersion(latest), installed)) {
        return { current, latest, command: updateCommand, message: "Hifabu 插件有新版本，要我现在更新吗？" };
      }
    } catch (error) {
      log(`[plugin.update_check_failed] ${error.code ?? "plugin_update_check_failed"} 无法检查 Hifabu 插件的新版本。`);
    } finally {
      try { await lock?.release(); } catch { log("[plugin.update_check_failed] 无法释放 Hifabu 插件的更新检查锁。"); }
    }
  }

  async function upgrade(expected) {
    const url = marketplaceUrl(env, offline);
    if (!url) throw problem("plugin_update_offline", "当前为离线模式，无法更新 Hifabu 插件。");
    const { settings } = userSettings();
    if (!sourceMatches(entryOf(settings)?.source, url)) throw problem("marketplace_source", "Hifabu 市场的来源未经确认。");
    if (policyLimits(config, system, cwd, home)) throw problem("update_policy", "无法确认当前组织或项目设置允许更新 Hifabu 插件。");

    const latest = await publishedVersion(url, request).catch(() => {
      throw problem("plugin_release_unavailable", "无法确认 Hifabu 最新发布版本。");
    });
    const current = currentVersion();
    const running = parseVersion(current);
    const target = parseVersion(latest);
    const minimum = expected && parseVersion(expected);
    if ((running && isNewer(running, target)) || (expected && (!minimum || isNewer(minimum, target)))) {
      throw problem("plugin_marketplace_stale", "官方市场清单尚未列出先前查到的 Hifabu 新版。");
    }

    async function marketplaceLocation() {
      const markets = JSON.parse(await run(["plugin", "marketplace", "list", "--json"]));
      const matches = markets.filter((market) => market.name === "hifabu" && sourceMatches(market, url));
      if (matches.length !== 1 || typeof matches[0].installLocation !== "string" || !isAbsolute(matches[0].installLocation)) throw new Error();
      return matches[0].installLocation;
    }

    await marketplaceLocation().catch(() => { throw problem("marketplace_source", "Claude Code 未确认 Hifabu 市场的可信来源。"); });
    try {
      const refresh = await run(["plugin", "marketplace", "update", "hifabu"]);
      if (!refresh.includes("Successfully updated marketplace: hifabu")) throw new Error();
    } catch {
      throw problem("plugin_marketplace_refresh_failed", "Claude Code 未能刷新 Hifabu 市场。");
    }
    try {
      if (versionOf(readJson(await marketplaceLocation())) !== latest) throw new Error();
    } catch {
      throw problem("plugin_marketplace_stale", "刷新后的 Hifabu 市场清单还未达到最新发布版本。");
    }

    try {
      const result = await run(["plugin", "update", pluginId]);
      if (/couldn.t refresh|stays at/i.test(result)) throw new Error();
    } catch {
      throw problem("plugin_install_failed", "Claude Code 未能更新 Hifabu 插件。");
    }
    try {
      const installed = JSON.parse(await run(["plugin", "list", "--json"])).filter(({ id }) => id === pluginId);
      if (installed.length !== 1 || installed[0].version !== latest || !isAbsolute(installed[0].installPath) ||
          readJson(join(installed[0].installPath, ".claude-plugin/plugin.json")).version !== latest) throw new Error();
    } catch {
      throw problem("plugin_version_mismatch", "未能确认实际安装的 Hifabu 插件已达到最新发布版本。");
    }
    const loaded = current === latest;
    return { version: latest, loaded, message: loaded ? `当前会话已加载 Hifabu 插件 ${latest}。` :
      `已安装 Hifabu 插件 ${latest}。请在当前会话输入 /reload-plugins，或重开会话来加载新版。` };
  }

  return { offer, enable, check, upgrade };
}
