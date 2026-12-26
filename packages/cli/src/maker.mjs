import { atomicWrite, atomicWriteSync, isWindowsFileBusy, readStateFile, readStateFileSync, retryFileSync } from "../../core/src/atomic-file.mjs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, constants, copyFileSync, fstatSync, futimesSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { MAKER_COMMANDS, parseArgs } from "../../core/src/commands.mjs";
import { readEnv } from "../../core/src/env.mjs";
import { cloudCommands, cloudRoute, isLoopback } from "../../cloud/src/transport.mjs";
import { createDeliveryHandlers, directDelivered, directDeliveryStatus, directPublisherInfo, getDeliveryTargetGroup, formatDelivery, formatWorkPush, DIRECT_QUEUE_MESSAGE, DIRECT_TRANSFER_SETUP, OFFLINE_QUEUE_MESSAGE, relayQueueBlockMessage, relayInterrupted } from "../../core/src/maker-handlers.mjs";
import { getDeliveryStatus, getGroupSnapshot, hashFile, listDeliveryStatus, ping, pushDelivery, relayConnectionKey, RelayError } from "../../relay/src/client.mjs";
import { COPY_OVERLIMIT, COVER_RATIOS, DELIVERY_V1, isVersionedDelivery, looksLikeLocalPath, usesCutTargets, validateDeliveryV1 } from "../../relay/src/delivery-v1.mjs";
import { projectGroupSnapshot } from "../../relay/src/group-snapshot.mjs";
import { RETENTION_MS } from "../../relay/src/status.mjs";
import { parseArgv } from "./argv.mjs";
import { confirmBlockMessage, copyFieldLabel, copyLabel, copyPlatformOf } from "../../core/src/plan-rules.mjs";
import { createCloudHandlers } from "./cloud.mjs";
import { createMakerInbox, directRetryDelay, publisherUnreachable } from "./maker-inbox.mjs";
import { scanProject } from "./maker-scan.mjs";

const options = new Map([["--name", "name"], ["--role", "role"], ["--group", "group"], ["--dry-run", "dryRun"], ["--details", "details"],
  ...["by", "sort", "top", "bottom", "days", "platform", "detail", "comments", "limit", "offset"].map((name) => [`--${name}`, name])]);
const globalOptions = new Set(["--data", "--json", "--human", "--offline", "--help"]);

const receiptSaveMessage = "已交到发布机，但本机记录没保存上。";
const queuedProgressMessage = "已排进队列，暂时读不到进度，后台会接着交。";
const queueFilename = /^dl_[0-9a-f]{12,32}\.json$/;
const projectIdPattern = /^[A-Za-z0-9_-]{1,100}$/;
const isRecord = (value) => value != null && typeof value === "object" && !Array.isArray(value);
const heartbeatMs = 2000;
const leaseMs = 60_000;

const LINK_PREFIX = /^(?:https?:\/\/|www\.)/i;
const LINK_TEXT = /(?:https?:\/\/|www\.)[^\s<>"'`()[\]{}，。！？；：、（）【】《》“”‘’]*|(?<![a-z\d-])(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+(?:com|net|org|ai|io|cn|co|app|dev|me|tv|ly|gg|xyz|info)(?![a-z\d-]|\.[a-z\d-])/gi;

function trimLink(link) {
  const prefix = LINK_PREFIX.exec(link)?.[0] ?? "";
  return prefix + link.slice(prefix.length).replace(/[.?!;:,]+$/, "");
}

// 制作机的交付预检按字段报告链接，供用户决定是否在交付前改文案。
function copyLinkAdvisories(platform, { title, body, tags }) {
  if (["youtube", "web"].includes(copyPlatformOf(platform))) return [];
  const label = copyLabel(platform);
  const advisories = [];
  for (const [field, values] of Object.entries({ title: [title], body: [body], tags })) {
    const matches = [...new Set(values.flatMap((value) => String(value ?? "").match(LINK_TEXT) ?? []).map(trimLink))];
    if (!matches.length) continue;
    advisories.push({
      code: "copy_has_link", field, matches, blocksConfirm: false,
      message: `${label}不能放链接，只有 YouTube 可以（${copyFieldLabel(field)}：${matches.join("、")}）`,
      nextStep: "删掉链接",
    });
  }
  return advisories;
}

function statIfPresent(path) {
  return statSync(path, { throwIfNoEntry: false });
}

function sameFile(a, b) {
  return !!a && !!b && a.dev === b.dev && a.ino === b.ino;
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err.code === "ESRCH") return false;
    if (err.code === "EPERM") return true;
    throw err;
  }
}

function readLock(path) {
  return retryFileSync(() => readLockOnce(path));
}

function readLockOnce(path) {
  let fd;
  try {
    fd = openSync(path, "r");
    const stat = fstatSync(fd);
    const pid = Number(readFileSync(fd, "utf8").trim());
    return { stat, pid, live: Date.now() - stat.mtimeMs < (pid ? leaseMs : 500) && (!pid || pidAlive(pid)) };
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    return {};
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function removeLock(path, expected, { stale = false } = {}) {
  // Serialize removals so a second reaper cannot unlink a replacement lock.
  // Publish a nonempty guard directory atomically. Only its unique marker can
  // be removed on recovery, and rmdir cannot remove a replacement guard.
  const guard = path + ".remove";
  const marker = process.pid + "-" + randomUUID();
  const candidate = guard + "." + marker;
  mkdirSync(candidate, { mode: 0o700 });
  function clearGuard(owner) {
    rmSync(join(guard, owner), { force: true });
    try {
      rmdirSync(guard);
    } catch (err) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(err.code)) throw err;
    }
  }
  try {
    writeFileSync(join(candidate, marker), "", { mode: 0o600, flag: "wx" });
    try {
      renameSync(candidate, guard);
    } catch (err) {
      if (!["ENOTEMPTY", "EEXIST"].includes(err.code) &&
          !(isWindowsFileBusy(err) && statIfPresent(guard)?.isDirectory())) throw err;
      try {
        for (const owner of readdirSync(guard)) {
          if (!pidAlive(Number(owner.split("-")[0]))) clearGuard(owner);
        }
      } catch (scanError) {
        if (scanError.code !== "ENOENT") throw scanError;
      }
      return false;
    }
    try {
      const current = readLock(path);
      if (sameFile(expected, current.stat) && (!stale || !current.live)) rmSync(path);
      return true;
    } finally {
      clearGuard(marker);
    }
  } finally {
    rmSync(candidate, { recursive: true, force: true });
  }
}

async function acquireLock(path) {
  for (;;) {
    try {
      const fd = openSync(path, "wx", 0o600);
      try {
        writeFileSync(fd, String(process.pid) + "\n");
        const identity = fstatSync(fd);
        const owns = () => sameFile(identity, statIfPresent(path));
        return {
          owns,
          beat() {
            const now = new Date();
            futimesSync(fd, now, now);
          },
          async release() {
            try {
              while (owns() && !removeLock(path, identity)) await wait(25);
            } finally {
              closeSync(fd);
            }
          },
        };
      } catch (err) {
        closeSync(fd);
        throw err;
      }
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      const observed = readLock(path);
      if (observed.live && observed.pid) return null;
      if (observed.live || (observed.stat && !removeLock(path, observed.stat, { stale: true }))) await wait(25);
    }
  }
}

function readJson(filename) {
  try {
    return JSON.parse(readStateFileSync(filename));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function saveJson(target, value, options) {
  atomicWriteSync(target, JSON.stringify(value, null, 2) + "\n", options);
}

const projectPreference = (dataDir, id) => join(dataDir, "projects", `${id}.json`);

function inside(root, path) {
  const subpath = relative(root, path);
  return subpath !== ".." && !subpath.startsWith(`..${sep}`) && !isAbsolute(subpath);
}

async function prepareProject(dataDir, { recipe }) {
  const invalid = (message) => Object.assign(new Error(message), { code: "invalid_recipe" });
  let input;
  try {
    input = JSON.parse(recipe);
  } catch {
    throw invalid("项目素材说明需要是 JSON。");
  }
  if (!isRecord(input) || typeof input.root !== "string" || !isRecord(input.work) || !Array.isArray(input.cuts) ||
      !input.cuts.every(isRecord) || (input.project != null && !isRecord(input.project))) {
    throw invalid("请提供项目根目录、作品和成片。");
  }
  const root = realpathSync(input.root);
  const projectDir = join(root, ".hifabu");
  const projectFile = join(projectDir, "project.json");
  const dirInfo = statIfPresent(projectDir);
  if (dirInfo && (!dirInfo.isDirectory() || !inside(root, realpathSync(projectDir)))) throw invalid("项目约定目录必须在项目内。");
  if (statIfPresent(projectFile) && !inside(root, realpathSync(projectFile))) throw invalid("项目约定必须在项目内。");
  if (input.project == null && input.rememberGroup !== true) return stageProject(dataDir, input, root, projectFile, invalid);
  mkdirSync(projectDir, { recursive: true, mode: 0o700 });
  const lock = await acquireLock(join(projectDir, ".prepare.lock"));
  if (!lock) throw Object.assign(new Error("这个项目正在准备另一份投递，请等当前准备完成。"), { code: "project_busy" });
  try {
    return await stageProject(dataDir, input, root, projectFile, invalid);
  } finally {
    await lock.release();
  }
}

async function stageProject(dataDir, input, root, projectFile, invalid) {
  const saved = readJson(projectFile);
  const project = input.project;
  const id = saved?.id ?? project?.id ?? (project && "p_" + randomUUID());
  if (typeof id !== "string" || !projectIdPattern.test(id) || (project?.id != null && project.id !== id)) {
    throw invalid("请核对项目约定中的项目标识。");
  }
  const preferenceFile = projectPreference(dataDir, id);
  const preference = readJson(preferenceFile);
  const group = input.group ?? preference?.group;
  const aiGenerated = Object.hasOwn(project ?? {}, "ai_generated") ? project.ai_generated : saved?.ai_generated;
  if (aiGenerated !== undefined && typeof aiGenerated !== "boolean") throw invalid("项目约定的 ai_generated 必须是 true 或 false。");
  const work = { key: `${id}/${input.work.episode}`, title: input.work.title,
    ...(input.work.language != null ? { language: input.work.language } : {}),
    ...(aiGenerated !== undefined ? { ai_generated: aiGenerated } : {}) };
  if (typeof input.work.episode !== "string" || !input.work.episode.trim()) throw invalid("请给出稳定的期标识。");

  const staging = join(dataDir, "staging");
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  const directory = mkdtempSync(join(staging, "handoff-"));
  const files = new Map();
  const names = new Set(["manifest.json"]);
  const stage = async (path) => {
    if (typeof path !== "string" || !path || isAbsolute(path)) throw invalid("素材路径必须相对于项目根目录。");
    const selected = resolve(root, path);
    const source = realpathSync(selected);
    if (!inside(root, selected) || !inside(root, source) || !statSync(source).isFile()) throw invalid("所选素材必须是项目内的文件。");
    if (files.has(source)) return files.get(source);
    const original = basename(path);
    let name = original;
    for (let i = 1; looksLikeLocalPath(name) || name.includes("\\") || names.has(name); i++) {
      const safe = original.replaceAll("\\", "_").replace(/\.{2,}/g, "_");
      name = `素材-${i}-${safe}`;
    }
    names.add(name);
    const target = join(directory, name);
    copyFileSync(source, target, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
    const file = { name, sha256: await hashFile(target), size: statSync(target).size };
    files.set(source, file);
    return file;
  };
  try {
    const cuts = [];
    for (const [i, entry] of input.cuts.entries()) {
      if (!isRecord(entry)) throw invalid(`cuts[${i}] 必须是对象。`);
      const { video, cover, covers, title, language, platforms, copy, publish_at, ...unknown } = entry;
      const fields = Object.keys(unknown).map((key) => `cuts[${i}].${key}`);
      if (fields.length) throw Object.assign(new Error(`不认识这些成片字段：${fields.join("、")}。`), { code: "unknown_field" });
      const cut = { video: await stage(video) };
      for (const [key, value] of Object.entries({ title, language, platforms, copy })) {
        if (value != null) cut[key] = value;
      }
      if (Object.hasOwn(entry, "publish_at")) cut.publish_at = publish_at;
      if (cover != null) cut.cover = await stage(cover);
      if (covers != null) {
        if (!isRecord(covers)) throw invalid("多张封面需按比例列出。");
        cut.covers = {};
        for (const [ratio, path] of Object.entries(covers)) {
          if (!COVER_RATIOS.includes(ratio)) throw invalid("封面比例格式不正确。");
          cut.covers[ratio] = await stage(path);
        }
      }
      cuts.push(cut);
    }
    const manifest = { schema: DELIVERY_V1, work, target: { group }, cuts, from: { client: pluginClientName() } };
    validateDeliveryV1(manifest);
    const path = join(directory, "manifest.json");
    saveJson(path, manifest);
    if (project) {
      saveJson(projectFile, { ...project, id, ...(aiGenerated !== undefined ? { ai_generated: aiGenerated } : {}) });
    }
    if (input.rememberGroup === true) {
      mkdirSync(dirname(preferenceFile), { recursive: true, mode: 0o700 });
      saveJson(preferenceFile, { ...preference, group });
    }
    return { manifest: path, group, projectId: id };
  } catch (err) {
    rmSync(directory, { recursive: true, force: true });
    throw err;
  }
}

function pluginClientName() {
  const plugin = readJson(new URL("../.claude-plugin/plugin.json", import.meta.url)) ??
    readJson(new URL("../../../plugins/hifabu/.claude-plugin/plugin.json", import.meta.url));
  if (typeof plugin?.version !== "string" || !plugin.version) {
    throw Object.assign(new Error("读不到当前 Hifabu 插件版本，请重新安装插件。"), { code: "plugin_version_unavailable" });
  }
  return "hifabu-plugin/" + plugin.version;
}

const groupNextSteps = {
  no_publisher: "还没有发布机登录这个 Hifabu 账号。到发布机那台电脑上打开 Hifabu，在系统页登录同一个账号。",
  publisher_outdated: "发布机上的 Hifabu 版本太旧，先在那台电脑上更新。",
  no_groups: "发布机上还没有账号组，到发布机的系统页建一个并接入账号。",
  service_outdated: "Hifabu 服务端还没更新完，这不是你这边的问题，过一会儿再试。",
};

async function makerGroupList(inbox, cfg, connection) {
  const { route, registeredSnapshot, cachedSnapshot, cachedRelaySnapshot } = await inbox.select(cfg, { freshGroups: true });
  const empty = (reason) => ({ groups: [], reportedAt: null, reason, nextStep: groupNextSteps[reason] });
  const groupListView = (view) => view.groups.length ? view : { ...view, reason: "no_groups", nextStep: groupNextSteps.no_groups };
  const snapshot = route?.snapshot ?? registeredSnapshot;
  if (snapshot) return groupListView(snapshot);
  const cachedView = (saved) => {
    const view = projectGroupSnapshot(saved);
    const time = new Date(view.reportedAt).toISOString();
    return { ...view, nextStep: `暂时读不到发布机的当前账号组。以下是 ${time} 保存的列表，可能不是最新。` };
  };
  if (cachedSnapshot) return cachedView(cachedSnapshot);
  const unavailable = (view) => cachedRelaySnapshot ? cachedView(cachedRelaySnapshot) : view;
  if (!connection) return unavailable({ ...empty("publisher_unavailable"), nextStep: publisherUnreachable + "。" });
  try {
    // Older publishers that have no inbox snapshot may still report through the relay.
    const info = await ping({ ...connection, details: true });
    if (!info.relay?.features?.includes("group-snapshot")) return unavailable(empty("service_outdated"));
    const relaySnapshot = await getGroupSnapshot(connection, { requireRoute: true });
    if (relaySnapshot) {
      const view = projectGroupSnapshot(relaySnapshot);
      const saved = inbox.rememberGroupSnapshot(cfg, view, "relay");
      return saved.reportedAt > view.reportedAt ? cachedView(saved) : groupListView(saved);
    }
    return unavailable(empty(info.lastPullAt != null || Array.isArray(info.accepts) ? "publisher_outdated" : "no_publisher"));
  } catch (err) {
    if (err.status === 404) return unavailable(empty("service_outdated"));
    if (err.retryable || relayQueueBlockMessage(err.code) || err.code === "unauthorized") {
      return unavailable({ ...empty(err.code), nextStep: "暂时读不到发布机的账号组。" });
    }
    throw err;
  }
}

function fileUploadState(directory) {
  const filePath = (id) => join(directory, id + ".json");
  function records({ skip, onReadBusy } = {}) {
    if (skip?.(null)) return [];
    let files;
    try {
      files = retryFileSync(() => readdirSync(directory));
    } catch (error) {
      if (error.code === "ENOENT") return [];
      if (!onReadBusy || !isWindowsFileBusy(error)) throw error;
      onReadBusy(null, error);
      return [];
    }
    const rows = [];
    for (const name of files) {
      if (!queueFilename.test(name)) continue;
      const id = name.slice(0, -5);
      if (skip?.(id)) continue;
      try {
        const row = readJson(join(directory, name));
        if (row) rows.push(row);
      } catch (error) {
        if (!onReadBusy || !isWindowsFileBusy(error)) throw error;
        onReadBusy(id, error);
      }
    }
    return rows;
  }

  function save(id, record, options) {
    const name = `${id}.json`;
    if (!queueFilename.test(name)) throw new Error("投递号不合法。");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    saveJson(join(directory, name), record, options);
  }

  return {
    jobs: (scan) => records(scan).flatMap(({ job }) => job ? [job] : []).sort((a, b) => a.createdAt - b.createdAt),
    failures: () => records().flatMap(({ failure }) => failure ? [failure] : []),
    notices: () => records().flatMap(({ receipt }) => receipt && Date.now() - receipt.updatedAt < RETENTION_MS ? [receipt] : []),
    receipt: (id) => readJson(filePath(id))?.receipt,
    job: (id) => readJson(filePath(id))?.job,
    putReceipt: (receipt) => save(receipt.id, { receipt }),
    putJob(job, options) {
      const event = job.errorCode && { type: "delivery.upload_queued", at: job.updatedAt, error_code: job.errorCode };
      save(job.id, { job, ...(event ? { event } : {}) }, options);
    },
    finishJob(id, failure, since, receipt) {
      if (failure) save(id, { failure, event: { type: "delivery.upload_failed", at: failure.updatedAt, error_code: failure.errorCode } });
      else if (receipt) save(id, { receipt });
      else rmSync(join(directory, id + ".json"), { force: true });
    },
    prune(since, scan) {
      const history = records(scan).flatMap((row) => [row.failure ?? row.receipt].filter(Boolean)).sort((a, b) => b.updatedAt - a.updatedAt);
      let recent = 0;
      for (const row of history) {
        const name = row.id + ".json";
        if (queueFilename.test(name) && (row.updatedAt < since || (!row.publisherId && recent++ >= 20))) {
          try {
            rmSync(join(directory, name), { force: true });
          } catch (error) {
            if (!scan?.onCleanupBusy || !isWindowsFileBusy(error)) throw error;
            scan.onCleanupBusy(row.id, error);
          }
        }
      }
    },
  };
}

function makerOwnsDelivery(row, cfg) {
  const sameSource = row.origin && row.deliveryRoute !== "relay" ? row.origin === cfg.origin : row.url === cfg.url;
  return sameSource && row.connectionKey === relayConnectionKey(cfg);
}

function makerDirectDelivery({ inbox, state, offline, onDeliveryRead }) {
  const relayAvailable = (cfg) => deliveryRouteAvailable(cfg, offline);
  let usingRelay = false;
  let submissionConnection;
  const receipts = (cfg) => state.notices().filter((row) => row.publisherId && makerOwnsDelivery(row, cfg));
  const unreachable = ({ view }) => ({ ...view, offline: true, message: view.message + " " + publisherUnreachable + "。" });
  const unrecordedView = (job, row) => {
    const view = directDeliveryStatus(row, job.publisherName);
    return { ...view, message: view.message + " " + receiptSaveMessage };
  };
  const updateReceipt = (receipt, row, activity) => {
    if (!row) return unreachable(receipt);
    const view = directDeliveryStatus({ ...activity, ...row }, receipt.publisherName);
    if (JSON.stringify(view) !== JSON.stringify(receipt.view)) {
      try {
        state.putReceipt({ ...receipt, view });
      } catch (err) {
        if (!err.code) throw err;
        return { ...view, message: view.message + " " + receiptSaveMessage };
      }
    }
    return view;
  };
  const queryPublisher = async (cfg, deviceId, query) => {
    const selected = await inbox.select(cfg, { deviceId });
    if (!selected.route) return null;
    const read = async (connection) => {
      const result = await query(connection);
      if (result) onDeliveryRead();
      return result;
    };
    try {
      return await read(selected.route.connection);
    } catch (err) {
      if (err.status !== 401) return null;
      const again = await inbox.select(cfg, { deviceId, refresh: !selected.refreshed && err.data?.error !== "clock_skew" });
      return again.route ? read(again.route.connection).catch(() => null) : null;
    }
  };
  return {
    relayAvailable,
    hasSubmissionRoute: () => Boolean(submissionConnection || usingRelay),
    owns: makerOwnsDelivery,
    async choose(cfg, group) {
      const { route, name: publisherName, hasPublisherDirectory, directSnapshot } = await inbox.select(cfg, { group });
      submissionConnection = route?.connection;
      usingRelay = !route && relayAvailable(cfg);
      return {
        direct: Boolean(route), publisherName, hasPublisherDirectory, directSnapshot,
        connection: route?.connection ?? (usingRelay ? cfg : null),
        pendingMessage: DIRECT_QUEUE_MESSAGE,
      };
    },
    formatSubmission(data) {
      if (!usingRelay || data.state !== "pending") return data;
      const code = data.warning?.code;
      if (relayInterrupted(code) || relayQueueBlockMessage(code) || code === "unauthorized" || code === "group_not_found") return data;
      const fallback = `${data.publisherName || "发布机"}现在直接连不上，这一期改走 Hifabu 传片，正在后台上传。`;
      return { ...data, message: confirmBlockMessage(data.confirmBlocked) + fallback + `投递 ${data.id}。` };
    },
    async confirmSubmission(id) {
      if (!submissionConnection) return false;
      // Use the already authenticated route. Status lookup needs neither queue
      // files nor a fresh discovery pass that would write route caches.
      const row = await getDeliveryStatus({ ...submissionConnection, id }).catch(() => null);
      return row?.id === id;
    },
    async show(cfg, id) {
      const receipt = state.receipt(id);
      if (receipt?.publisherId && makerOwnsDelivery(receipt, cfg) && Date.now() - receipt.updatedAt < RETENTION_MS) {
        const row = await queryPublisher(cfg, receipt.publisherId, (connection) => getDeliveryStatus({ ...connection, id }));
        return updateReceipt(receipt, row);
      }
      const job = state.job(id);
      if (!job?.publisherId || job.deliveryRoute !== "direct" || !makerOwnsDelivery(job, cfg)) return null;
      const row = await queryPublisher(cfg, job.publisherId, (connection) => getDeliveryStatus({ ...connection, id }));
      if (!row) return null;
      const saved = state.receipt(id);
      return saved ? updateReceipt(saved, row) : unrecordedView(job, row);
    },
    async list(cfg) {
      const saved = receipts(cfg);
      const pinned = state.jobs().filter((job) => job.deliveryRoute === "direct" && job.publisherId && makerOwnsDelivery(job, cfg));
      const byPublisher = Map.groupBy([...saved, ...pinned], ({ publisherId }) => publisherId);
      const views = [];
      // Query each original publisher once, independent of the number of receipts.
      for (const [deviceId, rows] of byPublisher) {
        const result = await queryPublisher(cfg, deviceId, listDeliveryStatus);
        const byId = new Map((result?.deliveries ?? []).map((row) => [row.id, row]));
        for (const record of rows) {
          const row = byId.get(record.id);
          if (record.view) views.push(updateReceipt(record, row, result));
          else if (row) views.push(unrecordedView(record, { ...result, ...row }));
        }
      }
      return views;
    },
  };
}

function makerUploadQueue(state, lockPath) {
  const matching = (cfg, scan) => state.jobs(scan).filter((row) => makerOwnsDelivery(row, cfg));
  return {
    background: true,
    matching,
    register(job) {
      const existing = matching({ url: job.url, accountId: job.connectionKey, origin: job.origin }).find((row) =>
        row.group === job.group && JSON.stringify(row.manifest) === JSON.stringify(job.manifest) &&
        JSON.stringify(row.files) === JSON.stringify(job.files));
      if (existing) return existing;
      const stored = { ...job, routingVersion: 1, attempts: 0, retryAt: 0 };
      state.putJob(stored);
      return stored;
    },
    list(cfg) {
      const { live, pid } = readLock(lockPath);
      return matching(cfg).map((row) => ({ ...row, queued: !live || row.uploaderPid !== pid || !!row.errorCode }));
    },
  };
}

function changeJobGroup(job, group) {
  const manifest = isVersionedDelivery(job.manifest)
    ? { ...job.manifest, target: { ...job.manifest.target, group } } : job.manifest;
  const notice = `发布机上没有「${job.group}」，这次交到「${group}」。`;
  return { ...job, group, manifest, notice, retryAt: 0, hold: null, errorCode: null, reason: null, groupOptions: null };
}

function rememberReplacement(dataDir, job, group) {
  const id = job.manifest?.work?.key?.split("/")[0];
  if (!projectIdPattern.test(id ?? "")) return;
  const path = projectPreference(dataDir, id);
  const preference = readJson(path);
  if (preference?.group === job.group) saveJson(path, { ...preference, group });
}

async function retargetDelivery(dataDir, state, queue, cfg, { id, group }) {
  const missing = () => Object.assign(new Error("找不到正在等选择账号组的投递。"), { code: "delivery_not_waiting" });
  if (!queueFilename.test(id + ".json")) throw missing();
  if (!queue.matching(cfg).some((row) => row.id === id && row.hold === "group")) throw missing();
  const lock = await acquireLock(join(dataDir, "queue", id + ".retarget"));
  if (!lock) throw missing();
  try {
    const job = queue.matching(cfg).find((row) => row.id === id && row.hold === "group");
    if (!job) throw missing();
    if (!job.groupOptions.includes(group)) {
      throw Object.assign(new Error(`请选择发布机上的账号组：${job.groupOptions.join("、")}。`), { code: "group_not_found" });
    }
    const changed = changeJobGroup(job, group);
    rememberReplacement(dataDir, job, group);
    state.putJob(changed);
    return { id, group, state: "pending", message: `${changed.notice}原投递会接着传。` };
  } finally {
    await lock.release();
  }
}

function deliveryRouteAvailable(cfg, offline) {
  return Boolean(cfg.url && cfg.relayEnabled !== false && (!offline || isLoopback(new URL(cfg.url))));
}

async function uploadJob(job, cfg, { state, persist, signal, checkOwnership, progress, refresh, dataDir, inbox, offline }) {
  let deliveryRoute = job.deliveryRoute;
  let publisherId = job.publisherId;
  let publisherName = job.publisherName;
  let selection;
  let pinned = Boolean(job.deliveryRoute);
  const pin = () => {
    checkOwnership();
    const route = { deliveryRoute, publisherId, publisherName, ...(deliveryRoute === "relay" && { url: cfg.url }) };
    if (!persist(job.id, () => state.putJob({ ...progress, ...route, updatedAt: Date.now() }),
      null)) return false;
    Object.assign(job, route);
    Object.assign(progress, route);
    pinned = true;
    return true;
  };
  const send = async (connection, direct = false) => {
    if (pinned) {
      // A pinned route may already have accepted this delivery before the receipt was saved.
      try {
        return await getDeliveryStatus({ ...connection, id: job.id });
      } catch (err) {
        if (err.status !== 404) throw err;
      }
    }
    let publisherInfo;
    const versioned = isVersionedDelivery(job.manifest);
    if (versioned || job.routingVersion && !direct && job.deliveryRoute == null) {
      publisherInfo = await ping({ ...connection, signal, details: true });
      if (direct) publisherInfo = directPublisherInfo(publisherInfo);
      if (versioned && !Array.isArray(publisherInfo.accepts) && publisherInfo.lastPullAt == null && publisherInfo.relay?.features?.includes("group-snapshot")) {
        throw new RelayError("发布机连上后会自动收下。", { code: "publisher_unavailable", retryable: true });
      }
      // pushDelivery 校验成片去向，即使发布机尚不支持成片级交付。
      if (versioned && !usesCutTargets(job.manifest)) await getDeliveryTargetGroup({ ...connection, signal }, job.group);
    }
    if (job.copyOverlimit) {
      const info = publisherInfo ?? await ping({ ...connection, signal });
      if (!info.features?.includes(COPY_OVERLIMIT)) {
        throw new RelayError("发布机上的 Hifabu 还无法接收超长文案，请在制作机改短后再交。", { code: "copy_too_long" });
      }
    }
    if (!pinned && !pin()) return null;
    return pushDelivery({
      ...connection, id: job.id, group: job.group, manifest: job.manifest, files: job.files, retries: 0, signal, publisherInfo,
      onProgress: ({ deliverySent }) => { progress.sent = deliverySent; },
    });
  };
  const isUnauthorized = (err) => err.code === "unauthorized" || err.status === 401;
  const unavailable = () => new RelayError(DIRECT_QUEUE_MESSAGE, { code: "publisher_unavailable", retryable: true });
  const directConnection = (route) => ({
    ...route.connection,
    token(context) {
      checkOwnership();
      return route.connection.token(context);
    },
  });
  let delivery;
  try {
    selection = job.routingVersion && deliveryRoute !== "relay"
      ? await inbox.select(cfg, { group: job.group, deviceId: publisherId, signal }) : null;
    if (selection?.name) publisherName = selection.name;
    if (selection?.route) {
      const { route, refreshed } = selection;
      deliveryRoute = "direct";
      publisherId = route.deviceId;
      try {
        delivery = await send(directConnection(route), true);
      } catch (err) {
        if (!isUnauthorized(err)) throw err;
        const again = await inbox.select(cfg, { group: job.group, deviceId: publisherId, signal,
          refresh: !refreshed && err.data?.error !== "clock_skew" });
        if (!again.route) throw unavailable();
        delivery = await send(directConnection(again.route), true);
      }
    } else {
      if (deliveryRoute === "direct") throw unavailable();
      const grantMayHaveChanged = cfg.url && (cfg.relayEnabled === false || job.errorCode === "relay_disabled" || job.errorCode === "quota_exceeded");
      const connection = grantMayHaveChanged ? (await refresh() ?? cfg) : cfg;
      if (!deliveryRouteAvailable(connection, offline)) throw unavailable();
      deliveryRoute = "relay";
      inbox.recordRelay(cfg);
      try {
        delivery = await send(connection);
      } catch (err) {
        if (!isUnauthorized(err)) throw err;
        const updated = await refresh();
        if (!updated) throw err;
        delivery = await send(updated);
      }
    }
  } catch (err) {
    checkOwnership();
    if (isWindowsFileBusy(err)) throw err;
    const updatedAt = Date.now();
    const errorCode = err.code ?? "upload_failed";
    const row = { ...job, updatedAt, sent: progress.sent, errorCode, publisherName };
    const noReachableRoute = !job.deliveryRoute && selection?.hasPublisherDirectory && err.retryable;
    if (deliveryRoute === "direct" || deliveryRoute == null || noReachableRoute) {
      if (err.retryable || isUnauthorized(err) || [507, 409].includes(err.status) || err.code === "group_not_found") {
        const attempts = job.attempts + 1;
        const reason = err.status === 507 ? "发布机磁盘快满了，空出空间后会自动接着交。"
          : err.code === "inbox_busy" ? "发布机正在收其他文件，这一期会自动接着交。" : DIRECT_QUEUE_MESSAGE;
        return () => state.putJob({ ...row, directQueue: true, attempts, retryAt: updatedAt + directRetryDelay(attempts), reason });
      }
    }
    if (err.code === "group_not_found") {
      const groupOptions = err.data?.groups ?? [];
      if (groupOptions.length === 1) {
        const changed = changeJobGroup(row, groupOptions[0]);
        if (job.notice) changed.retryAt = updatedAt + 1000;
        return () => {
          rememberReplacement(dataDir, job, changed.group);
          state.putJob(changed);
        };
      } else {
        const reason = groupOptions.length ? `发布机上没有「${job.group}」。请选择账号组，原投递会接着传。`
          : `发布机上还没有账号组。建好账号组后，原投递会接着传。`;
        return () => state.putJob({ ...row, groupOptions, reason, ...(groupOptions.length ? { hold: "group" } : { retryAt: updatedAt + 30_000 }) });
      }
    }
    if (isUnauthorized(err)) {
      return () => state.putJob({ ...row, hold: "login", reason: "请重新登录 Hifabu，已排队的投递会接着传。" });
    }
    const blockedMessage = relayQueueBlockMessage(errorCode);
    if (err.retryable || blockedMessage) {
      const attempts = job.attempts + 1;
      const retryAt = updatedAt + (blockedMessage ? 30_000 * 2 ** Math.min(attempts - 1, 5) : Math.min(30_000, 1000 * 2 ** Math.min(attempts - 1, 5)));
      const reason = blockedMessage ?? (relayInterrupted(errorCode) ? OFFLINE_QUEUE_MESSAGE
        : errorCode === "publisher_unavailable" ? err.message : "暂时连不上 Hifabu，已排队，会自动接着传。");
      return () => state.putJob({ ...row, attempts, retryAt, reason });
    }
    const { id, url, origin, connectionKey, title, group, totalBytes, createdAt, uploadBytesPerSecond } = job;
    const nextStep = errorCode === "source_unavailable" || errorCode === "hash_mismatch" ? "检查制作机上的素材，选好文件后重新交付。"
      : errorCode === "copy_too_long" ? "请在制作机改短后再交。"
      : errorCode === "publisher_outdated" || errorCode === "schema_unsupported" ? "先在发布机更新 Hifabu。"
      : "在 Hifabu 查看这个投递的详情。";
    const reason = deliveryRoute === "direct" && err.status ? "发布机这次没能收下，请查看投递详情。": err.message;
    return () => state.finishJob(id, { id, url, origin, connectionKey, title, group, totalBytes, createdAt, updatedAt, uploadBytesPerSecond,
      sent: progress.sent, errorCode, reason, nextStep, publisherName, deliveryRoute }, updatedAt - RETENTION_MS);
  }
  if (!delivery) return;
  checkOwnership();
  const updatedAt = Date.now();
  const { id, url, origin, connectionKey, notice } = job;
  const receipt = deliveryRoute === "direct" ? { id, url, origin, connectionKey, notice, updatedAt, publisherId, publisherName,
    view: directDeliveryStatus(delivery, publisherName) } : notice && { id, url, connectionKey, notice, updatedAt };
  return () => state.finishJob(id, null, updatedAt - RETENTION_MS, receipt);
}

async function runUploader({ state, queue, lockPath, connection, refresh, dataDir, inbox, offline, log }) {
  const cfg = connection();
  if (!cfg) return;
  const pending = new Map();
  const reported = new Set();
  const reportLocalFailure = (type, message, id, err) => {
    const key = `${type}:${id}`;
    if (reported.has(key)) return;
    reported.add(key);
    const event = { type, id, at: Date.now(), error_code: err.code, message };
    try {
      appendFileSync(join(dataDir, "uploader-errors.jsonl"), JSON.stringify(event) + "\n", { mode: 0o600 });
    } catch (logError) {
      log(`[upload] ${logError.code} 无法记录本机队列故障。`);
    }
    log(`[upload] ${err.code} ${message}${id ? ` 投递 ${id}。` : ""}`);
  };
  const reportSaveFailure = (id, err) =>
    reportLocalFailure("delivery.local_save_failed", "制作机暂时无法保存投递记录，将自动重试。", id, err);
  const scan = {
    // Exclude deferred jobs before opening files. Their disk state may still be
    // locked, and a confirmed receipt must be retried from memory, not re-uploaded.
    skip: (id) => pending.has(id),
    onReadBusy(id, err) {
      reportLocalFailure("delivery.local_read_failed", "制作机暂时无法读取投递队列，将自动重试。", id, err);
      pending.set(id, { retryAt: Date.now() + 1000 });
    },
    onCleanupBusy(id, err) {
      reportLocalFailure("delivery.local_cleanup_failed", "制作机暂时无法清理旧投递记录。", id, err);
    },
  };
  const readJobs = () => queue.matching(cfg, scan);
  if (!readJobs().some((row) => !row.hold) && !pending.size) return;
  const lock = await acquireLock(lockPath);
  if (!lock) return;
  const controller = new AbortController();
  const checkOwnership = () => {
    const current = connection();
    if (!lock.owns() || !current || current.url !== cfg.url || current.accountId !== cfg.accountId) controller.abort();
    controller.signal.throwIfAborted();
  };
  const secure = (source) => ({ ...source, async token(context) {
    checkOwnership();
    const token = await source.token(context);
    checkOwnership();
    return token;
  } });
  let secured = secure(cfg);
  const renew = async () => {
    const updated = await refresh();
    checkOwnership();
    if (updated?.url === cfg.url && updated.accountId === cfg.accountId) return secured = secure(updated);
  };
  const persist = (id, operation, retry = operation) => {
    try {
      operation();
      return true;
    } catch (err) {
      if (!err.code) throw err;
      reportSaveFailure(id, err);
      pending.set(id, { operation: retry, retryAt: Date.now() + 1000 });
      return false;
    }
  };
  let progress;
  let sample;
  const timer = setInterval(() => {
    try {
      checkOwnership();
      lock.beat();
      if (progress) {
        const now = Date.now();
        const bytes = progress.sent - sample.sent;
        if (bytes > 0) progress.uploadBytesPerSecond = bytes * 1000 / (now - sample.at);
        try {
          // The next heartbeat can save fresh progress without stalling the upload.
          state.putJob({ ...progress, updatedAt: now }, { retry: false });
        } catch (err) {
          if (!err.code) throw err;
          reportSaveFailure(progress.id, err);
        }
        sample = { sent: progress.sent, at: now };
      }
    } catch (err) {
      controller.abort(err);
    }
  }, heartbeatMs).unref();
  try {
    for (const job of readJobs()) {
      if (job.directQueue && !job.hold && job.uploaderPid !== process.pid && job.retryAt > Date.now()) {
        checkOwnership();
        persist(job.id, () => state.putJob({ ...job, retryAt: 0 }));
      }
    }
    for (;;) {
      checkOwnership();
      const nextSave = [...pending].find(([, record]) => record.retryAt <= Date.now());
      if (nextSave) {
        const [id, { operation }] = nextSave;
        if (!operation || persist(id, operation)) pending.delete(id);
      }
      const jobs = readJobs().filter((row) => !row.hold);
      if (!jobs.length && !pending.size) return true;
      const now = Date.now();
      const job = jobs.find((row) => row.retryAt <= now);
      if (!job) {
        const due = [...jobs, ...pending.values()].map((row) => Math.max(0, row.retryAt - now));
        await wait(Math.min(heartbeatMs, ...due), undefined, { signal: controller.signal });
        continue;
      }
      progress = { ...job, uploaderPid: process.pid, directQueue: false, errorCode: null, updatedAt: now };
      sample = { sent: job.sent, at: now };
      const initialProgress = progress;
      // If the first write fails, keep the old route and worker identity on disk.
      // The next turn re-reads that record before attempting any remote upload.
      if (!persist(job.id, () => state.putJob(initialProgress), null)) {
        progress = null;
        continue;
      }
      const awake = process.platform === "darwin"
        ? spawn("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" }).on("error", () => {}).unref()
        : null;
      try {
        const finish = await uploadJob(job, secured, { state, persist, signal: controller.signal, checkOwnership,
          progress: initialProgress, refresh: renew, dataDir, inbox, offline });
        if (finish && persist(job.id, finish)) {
          try {
            state.prune(Date.now() - RETENTION_MS, scan);
          } catch (err) {
            if (!err.code) throw err;
            reportSaveFailure(job.id, err);
          }
        }
      } catch (err) {
        if (!isWindowsFileBusy(err)) throw err;
        reportSaveFailure(job.id, err);
        pending.set(job.id, { retryAt: Date.now() + 1000 });
      } finally {
        awake?.kill();
        progress = null;
      }
    }
  } catch (err) {
    if (err.name !== "AbortError") throw err;
    return true;
  } finally {
    clearInterval(timer);
    await lock.release();
  }
}

function findProjectId(start) {
  let directory = start;
  for (;;) {
    const project = readJson(join(directory, ".hifabu", "project.json"));
    if (project) return typeof project.id === "string" && projectIdPattern.test(project.id) ? project.id : null;
    const parent = dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

// The skill owns preference changes. An explicit group can be a one-off override.
function projectGroup(dataDir, manifest) {
  const id = findProjectId(dirname(manifest));
  const group = id && readJson(join(dataDir, "projects", `${id}.json`))?.group;
  return typeof group === "string" ? group : null;
}

const deliveryLog = (dataDir) => join(dataDir, "deliveries.json");

// 交过哪些期要长期记着，不随投递队列清掉：查数据时靠它给期起名、按标题对回历史作品。
async function rememberDelivery(dataDir, { work, cuts = [] }) {
  const [projectId, ...episode] = String(work?.key ?? "").split("/");
  if (!projectIdPattern.test(projectId) || !episode.length) return;
  const path = deliveryLog(dataDir);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  let lock;
  while (!(lock = await acquireLock(path + ".lock"))) await wait(25);
  try {
    const all = readJson(path) ?? {};
    const titles = cuts.flatMap(({ title, copy }) => [title, ...Object.values(copy ?? {}).map((entry) => entry?.title)]);
    all[work.key] = {
      projectId, episode: episode.join("/"), deliveredAt: Date.now(), title: work.title,
      titles: [...new Set([...(all[work.key]?.titles ?? []), ...titles].filter((title) => typeof title === "string" && title))],
    };
    saveJson(path, all);
  } finally {
    await lock.release();
  }
}

function openBrowser(url) {
  const platform = process.platform;
  const command = platform === "darwin" ? "open" : platform === "win32" ? "explorer.exe" : "xdg-open";
  spawn(command, [url], { detached: true, stdio: "ignore" }).on("error", () => {}).unref();
}

function usage() {
  console.log([
    "Hifabu 制作机",
    "全局选项  --data <目录>  --json  --human  --offline  --help",
    ...MAKER_COMMANDS.map(({ cli }) => cli.usage),
  ].join("\n"));
}

function commandArgs(command, target, flags) {
  const args = {};
  if (command.name === "work.push" && target) args.manifest = resolve(target);
  if (target && Object.hasOwn(command.args, "id")) args.id = target;
  if (command.name === "project.prepare" && target) args.recipe = target;
  if (command.name === "scan" && target) args.root = resolve(target);
  if (target && !Object.keys(args).length) throw new Error(command.cli.usage);
  for (const [flag, value] of Object.entries(flags)) {
    if (globalOptions.has(flag)) continue;
    const field = options.get(flag);
    if (!field || !Object.hasOwn(command.args, field) || value === undefined) throw new Error(command.cli.usage);
    args[field] = command.args[field] === "number?" ? Number(value) : value;
  }
  return parseArgs(command, args);
}

function printHuman(name, data) {
  if (name.startsWith("user-feedback.")) {
    out(data);
  } else if (name.startsWith("cloud.")) {
    if (data.loggedIn) {
      console.log(`${data.email} · ${data.role === "maker" ? "制作机" : "发布机"} · ${data.relayEnabled ? "传片可用" : DIRECT_TRANSFER_SETUP}`);
      const storage = { keychain: "macOS 钥匙串", "secret-service": "Secret Service" };
      if (data.message) console.log(data.message);
      else if (storage[data.credentialStorage]) console.log(`刷新凭据存于${storage[data.credentialStorage]}。`);
    } else console.log(data.message ?? "这台机器未登录 Hifabu。");
  } else if (name === "scan") {
    for (const { path } of data.files) console.log(path);
    if (data.truncated) console.log("仅列出各类最近修改的 100 个文件。");
  } else if (name === "group.list") {
    if (data.nextStep) console.log(data.nextStep);
    for (const group of data.groups) {
      console.log(`${group.default ? "* " : ""}${group.name} · ${group.accounts.map(({ platform, name }) => `${platform} ${name}`).join("、")}`);
    }
  } else if (name === "work.push") {
    console.log(formatWorkPush(data).join("\n"));
  } else if (name === "project.prepare") {
    console.log(data.manifest);
  } else if (name === "delivery.retarget") {
    console.log(data.message);
  } else if (name === "status") {
    console.log(data.message);
    if (data.details?.selected) {
      const paths = { local: "这台电脑的发布机", remote: "另一台电脑的发布机", relay: "Hifabu 传片" };
      console.log(`交付路径 · ${paths[data.details.selected.kind]}`);
    }
    for (const { kind, result, elapsedMs } of data.details?.attempts ?? []) {
      const target = kind === "local" ? "这台电脑的发布机" : "另一台电脑的发布机";
      console.log(`${target} · ${result} · ${elapsedMs}ms`);
    }
  } else {
    if (data.warning) console.log(data.warning);
    const rows = data.deliveries ?? [data];
    if (!rows.length) console.log("还没有投递");
    for (const row of rows) {
      for (const line of formatDelivery(row, { showCuts: name === "delivery.show" })) console.log(line);
      if (row.notice) console.log(row.notice);
      if (row.groupOptions?.length) console.log(row.groupOptions.join("、"));
      if (row.nextStep) console.log(`下一步：${row.nextStep}`);
    }
  }
}

async function loadMakerStats(options) {
  const file = new URL("./maker-stats.mjs", import.meta.url);
  try {
    const { createMakerStats } = await import(file.href);
    return createMakerStats(options, { atomicWrite, isWindowsFileBusy, readStateFile });
  } catch (error) {
    if (error.code !== "ERR_MODULE_NOT_FOUND" || error.url !== file.href) throw error;
    const code = "stats_module_missing";
    console.error(`[stats] ${code}`);
    throw Object.assign(new Error("缺少作品数据文件 maker-stats.mjs，请重新安装 Hifabu 插件。"), { code });
  }
}

const { flags, pos } = parseArgv(process.argv.slice(2));
const human = !flags["--json"] && (flags["--human"] || pos[0] === "group" || pos[0] === "stats");
const out = (data) => console.log(JSON.stringify(data, null, 2));

async function main() {
  if (Object.hasOwn(flags, "--data") && !flags["--data"]) throw new Error("--data 需要目录路径。");
  const dataDir = resolve(flags["--data"] ?? join(homedir(), ".local", "state", "hifabu", "maker"));
  const offline = Boolean(flags["--offline"]);
  const log = (message) => console.error(message);
  const loadUpdate = async () => (await import("./maker-update.mjs")).createPluginUpdate(
    { dataDir, offline, acquireLock, saveJson, log }, { atomicWriteSync, isLoopback });
  if (pos[0] === "_plugin-update" && !flags["--help"]) {
    const [, action, value] = pos;
    if (pos.length > 3 || !["enable", "install"].includes(action)) throw new Error("未知的 Hifabu 插件更新操作。");
    const plugin = await loadUpdate().catch(() => {
      throw Object.assign(new Error("Hifabu 插件的更新文件不可用。"), { code: "plugin_update_module_missing" });
    });
    const data = action === "enable" ? plugin.enable(value) : await plugin.upgrade(value);
    if (human) console.log(data.message);
    else out({ ...data, ok: true });
    return;
  }
  const statsCacheDir = join(dataDir, "stats");
  const lockPath = join(dataDir, "uploader.lock");
  const makeCloud = () => createCloudHandlers({
    offline, openBrowser, log, credentialsDir: dataDir,
    credentialName: "device.json", persistMachineToken: false, defaultRole: "maker",
    onSignOut: () => rmSync(statsCacheDir, { recursive: true, force: true }),
  });
  const cloud = makeCloud();
  const connection = (api = cloud) => {
    const cfg = api.relayConnection();
    if (cfg?.role === "maker") return cfg;
  };
  const makerConnection = () => {
    const cfg = connection();
    if (!cfg) throw Object.assign(new Error("这台电脑还没登录 Hifabu。"), { code: "cloud_login_required", hint: "hifabu cloud login" });
    return cfg;
  };
  const inbox = createMakerInbox({
    dataDir, pointerPath: join(readEnv("HIFABU_HOME") ?? homedir(), ".local", "state", "versekit", "inbox.json"), offline, pidAlive,
    saveJson(path, data) {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      saveJson(path, data);
    },
  });
  const state = fileUploadState(join(dataDir, "queue"));
  const uploadQueue = makerUploadQueue(state, lockPath);
  let networkDeliveryRead = false;
  const onDeliveryRead = () => { networkDeliveryRead = true; };
  const directDelivery = makerDirectDelivery({ inbox, state, offline, onDeliveryRead });
  async function kickUploader({ registered = false } = {}) {
    if (!registered && !state.jobs().some((row) => !row.hold)) return;
    try {
      const { live, pid } = readLock(lockPath);
      if (live && pid) return;
    } catch (err) {
      if (!registered || !isWindowsFileBusy(err)) throw err;
      log(`[upload] ${err.code} 暂时无法读取上传进程的锁，将由后台进程核对锁。`);
    }
    if (!registered) {
      await cloud.prepareEnvironmentCredential();
      const cfg = connection();
      if (!cfg || !uploadQueue.matching(cfg).some((row) => !row.hold)) return;
    }
    const child = spawn(process.execPath, [process.argv[1], "_uploader", "--data", dataDir, ...(offline ? ["--offline"] : [])],
      { detached: true, stdio: "ignore" });
    await once(child, "spawn");
    child.unref();
  }

  async function finishQueuedPush(data) {
    let progressUnavailable = false;
    try {
      // Registration already established that this job should be processed.
      await kickUploader({ registered: true });
    } catch (err) {
      progressUnavailable = true;
      log(`[upload] ${err.code ?? "uploader_start_failed"} 投递 ${data.id} 已登记，暂时无法启动后台上传。`);
    }
    const withMessage = (message) => ({ ...data,
      message: confirmBlockMessage(data.confirmBlocked) + message + `投递 ${data.id}。` });

    if (data.route === "direct") {
      const readReceipt = () => {
        try {
          return state.receipt(data.id);
        } catch (err) {
          progressUnavailable = true;
          log(`[upload] ${err.code ?? "delivery_read_failed"} 暂时无法读取投递 ${data.id} 的本机记录。`);
        }
      };
      const deadline = Date.now() + 500;
      let receipt = readReceipt();
      while (!receipt && !progressUnavailable && Date.now() < deadline) {
        await wait(25);
        receipt = readReceipt();
      }
      if (!receipt?.publisherId && await directDelivery.confirmSubmission(data.id)) {
        // A receipt may have been saved while the GET was in flight.
        if (!progressUnavailable) receipt = readReceipt();
        if (!receipt?.publisherId) return withMessage(receiptSaveMessage);
      }
      if (receipt?.publisherId) {
        return { ...withMessage(directDelivered(receipt.publisherName)), publisherName: receipt.publisherName };
      }
    }
    return progressUnavailable ? withMessage(queuedProgressMessage) : data;
  }

  if (pos.length === 1 && pos[0] === "_uploader") {
    const usesEnvironment = await cloud.prepareEnvironmentCredential();
    const refresh = async () => {
      const fresh = makeCloud();
      try {
        const status = await fresh["cloud.status"]();
        if (status.loggedIn && status.reachable !== false) return connection(fresh);
      } catch (err) {
        log(`[upload] ${err.code ?? "cloud_refresh_failed"} 暂时无法更新 Hifabu 登录。`);
      }
    };
    const options = { state, queue: uploadQueue, lockPath, dataDir, refresh, inbox, offline, log, connection: () => connection(usesEnvironment ? cloud : makeCloud()) };
    // Recheck after releasing the lock in case a foreground command saw the
    // live worker while it was finishing and queued another job.
    while (await runUploader(options)) {}
  } else {
    if (!pos.length || flags["--help"]) {
      await kickUploader();
      usage();
    }
    else {
      const [area, action = (area === "group" || area === "delivery") ? "list" : "", target] = pos;
      const command = MAKER_COMMANDS.find(({ name }) => name === area || name === area + "." + action);
      const singleWord = command?.name === area;
      if (!command || pos.length > (singleWord ? 2 : 3)) throw new Error("未知制作机命令，运行 hifabu --help 查看。");
      const args = commandArgs(command, singleWord ? action : target, flags);
      const userFeedback = command.name.startsWith("user-feedback.");
      if (command.name !== "scan" && !userFeedback && !(command.name === "cloud.logout" && process.env.HIFABU_DEVICE_TOKEN !== undefined)) {
        await kickUploader();
      }
      if (["work.push", "delivery.list", "delivery.show", "delivery.retarget", "group.list", "status"].includes(command.name)) {
        await cloud.prepareEnvironmentCredential();
      }
      const stats = command.name === "stats.feedback" ? await loadMakerStats({
        directory: statsCacheDir, access: () => cloud.statsAccess(),
        projectId: () => findProjectId(process.cwd()), deliveries: () => readJson(deliveryLog(dataDir)) ?? {},
      }) : null;
      let feedbackNetwork = false;
      const feedbackCloud = { feedbackAccess() {
        const access = cloud.feedbackAccess();
        return access && { ...access, authorize() {
          const headers = access.authorize();
          feedbackNetwork = true;
          return headers;
        } };
      } };
      const handlers = {
        ...cloud,
        ...(userFeedback && (await import("./maker-feedback.mjs")).createUserFeedback(
          { dataDir, cloud: feedbackCloud, readJson, saveJson, acquireLock, pluginClientName, log }, { cloudCommands, cloudRoute })),
        ...createDeliveryHandlers({
          makerConnection, state, uploadQueue, directDelivery, copyAdvisories: copyLinkAdvisories,
          defaultGroupOf: (manifest) => projectGroup(dataDir, manifest), clientName: pluginClientName, log,
          ...(!offline && { onRelayDeliveryRead: onDeliveryRead }),
        }),
        scan: scanProject,
        async "group.list"() {
          const cfg = makerConnection();
          return makerGroupList(inbox, cfg, directDelivery.relayAvailable(cfg) ? cfg : null);
        },
        status({ details }) {
          const cfg = connection();
          const deliveries = cfg ? uploadQueue.list(cfg) : [];
          const queued = deliveries.filter((row) => row.queued).length;
          const uploading = deliveries.length - queued;
          const message = cfg ? `交付排队 ${queued} 期，正在交付 ${uploading} 期。` : "这台电脑还没登录 Hifabu。";
          return { loggedIn: Boolean(cfg), queued, uploading, message, ...(details && { details: cfg ? inbox.details(cfg) : null }) };
        },
        "project.prepare": (args) => prepareProject(dataDir, args),
        "delivery.retarget": (args) => retargetDelivery(dataDir, state, uploadQueue, makerConnection(), args),
        "stats.feedback": stats?.run,
      };
      // 先读清单：交付成功后记下这一期。
      let pushed;
      if (command.name === "work.push" && !args.dryRun) {
        try {
          pushed = readJson(args.manifest);
        } catch {
          // 清单读不动时，下面的交付自己报错。
        }
      }
      const logoutConnection = command.name === "cloud.logout" ? connection() : null;
      let data = await handlers[command.name](args);
      if (command.name === "work.push") data = directDelivery.formatSubmission(data);
      if (logoutConnection && !data.loggedIn) inbox.clear(logoutConnection, (path) => rmSync(path, { force: true }));
      if (pushed) {
        try {
          await rememberDelivery(dataDir, pushed);
        } catch (err) {
          log(`[stats] ${err.code ?? "delivery_log_failed"} 交付已登记，但没能记下这一期，查数据时可能对不上标题。`);
        }
      }
      if (command.name === "cloud.login" && data.state === "waiting") {
        console.error(`请在浏览器核对 ${data.code} 后点「允许」。接入地址：${data.url}`);
        const deadline = data.expiresAt + 2000;
        do {
          await wait(700);
          data = await handlers["cloud.status"]();
        } while (data.state === "waiting" && Date.now() < deadline);
        if (data.state !== "linked") {
          const code = data.error_code ?? (data.state === "waiting" ? "device_link_expired" : "device_link_cancelled");
          throw Object.assign(new Error(data.message ?? "这次接入没有完成，请重新登录 Hifabu。"), { code });
        }
      }
      if (command.name === "cloud.login" && data.loggedIn) {
        const cfg = connection();
        if (cfg) for (const row of uploadQueue.matching(cfg).filter(({ hold }) => hold === "login")) {
          state.putJob({ ...row, hold: null, errorCode: null, reason: null, retryAt: 0 });
        }
      }
      if (command.name === "work.push" && !data.dryRun) data = await finishQueuedPush(data);
      if (["cloud.login", "delivery.retarget"].includes(command.name)) await kickUploader();
      const deliverySubmitted = command.name === "work.push" && directDelivery.hasSubmissionRoute() &&
        !data.dryRun && !data.offline && !data.warning && !["queued", "failed", "uploading"].includes(data.state);
      const businessSucceeded = networkDeliveryRead || deliverySubmitted || feedbackNetwork || (stats && data.source === "service");
      const statusChecked = command.name === "cloud.status" && data.loggedIn && data.reachable !== false;
      const plugin = !offline && (businessSucceeded || statusChecked) ? await loadUpdate().catch(() => undefined) : undefined;
      const autoUpdate = businessSucceeded ? plugin?.offer() : undefined;
      const update = await plugin?.check();
      if (human) {
        if (stats) console.log(stats.format(data).join("\n"));
        else printHuman(command.name, data);
        if (update) console.log(update.message);
        if (autoUpdate) console.log(autoUpdate.message);
      } else out({ ...data, ok: true, ...(update && { update }), ...(autoUpdate && { autoUpdate }) });
    }
  }
}

try {
  await main();
} catch (error) {
  const { code = "error", hint } = error;
  if (pos[0] === "user-feedback") console.error(`[user-feedback] ${code}`);
  if (pos[0] === "_plugin-update") console.error(`[plugin.update_operation_failed] ${code}`);
  const message = code === "unauthorized" ? "请重新登录 Hifabu，已排队的投递会接着传。"
    : relayInterrupted(code) || code === "cloud_token_expired" ? "暂时连不上 Hifabu。" : error.message;
  if (human) console.error(`出错：${message}${hint ? "\n下一步：" + hint : ""}`);
  else out({ ok: false, error: { code, message, ...(hint ? { hint } : {}) } });
  process.exitCode = 1;
}
