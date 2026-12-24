import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { getGroupSnapshot } from "../../relay/src/client.mjs";
import { projectGroupSnapshot } from "../../relay/src/group-snapshot.mjs";

const hour = 3600_000;
const identifier = /^[A-Za-z0-9_-]{1,128}$/;
const keyEncoding = /^[A-Za-z0-9_-]{43}$/;
const delays = [30_000, 60_000, 120_000, 300_000, 900_000];
const mac = (key, message) => createHmac("sha256", key).update(message).digest();

export function directRetryDelay(attempts, random = Math.random) {
  return Math.round(delays[Math.min(attempts - 1, delays.length - 1)] * (0.8 + 0.4 * random()));
}

export const publisherQueued = (name) =>
  `${name || "发布机"}现在连不上，这一期先在这台电脑上排着。两台都开着、连得上时会自动交过去。`;
export const publisherUnreachable = "发布机现在连不上，连上后再看";

function validInbox(inbox) {
  return inbox?.v === 1 && Number.isInteger(inbox.port) && inbox.port >= 1 && inbox.port <= 65535 &&
    typeof inbox.kid === "string" && identifier.test(inbox.kid) &&
    typeof inbox.inboxKey === "string" && keyEncoding.test(inbox.inboxKey) &&
    Buffer.from(inbox.inboxKey, "base64url").toString("base64url") === inbox.inboxKey;
}

function privateJson(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || (process.platform !== "win32" && (stat.mode & 0o777) !== 0o600) || stat.size > 4 * 1024 ** 2) return null;
    return JSON.parse(readFileSync(fd, "utf8"));
  } catch (error) {
    if (["ENOENT", "ELOOP", "EACCES", "EPERM"].includes(error.code) || error instanceof SyntaxError) return null;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function allowedRemoteAddress(address) {
  if (typeof address !== "string") return false;
  if (isIP(address) === 4) {
    const [first, second] = address.split(".").map(Number);
    return first === 100 && second >= 64 && second <= 127;
  }
  return isIP(address) === 6 && /^fd7a:115c:a1e0:/i.test(address) && !address.includes("%");
}

const addressKey = (address) => isIP(address) === 6 ? new URL(`http://[${address}]`).hostname : address;

function registeredPublishers(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.filter((row) => identifier.test(row?.deviceId ?? "") && validInbox(row.inbox) &&
    Array.isArray(row.inbox.addresses) && Array.isArray(row.groupSnapshot?.groups))
    .sort((a, b) => b.lastSeenAt - a.lastSeenAt || a.deviceId.localeCompare(b.deviceId));
}

function mergePublisherSnapshots(cache, publishers, snapshot, source) {
  const snapshots = new Map();
  const keep = (deviceId, candidate, authoritative = false) => {
    if (!candidate) return;
    const previous = snapshots.get(deviceId);
    if (authoritative || !Number.isSafeInteger(previous?.reportedAt) || candidate.reportedAt > previous.reportedAt) {
      snapshots.set(deviceId, candidate);
    }
  };
  const previous = cache.groupSnapshot;
  keep(previous?.device?.id, previous);
  for (const publisher of registeredPublishers(cache.publishers)) keep(publisher.deviceId, publisher.groupSnapshot);
  for (const publisher of publishers) keep(publisher.deviceId, publisher.groupSnapshot);
  keep(snapshot?.device?.id, snapshot, source === "direct");
  const selectedDevice = snapshot?.device?.id ?? previous?.device?.id;
  const groupSnapshot = snapshots.get(selectedDevice);
  const groupSnapshotSource = groupSnapshot === snapshot ? source
    : groupSnapshot === previous ? cache.groupSnapshotSource : undefined;
  return {
    ...cache,
    publishers: publishers.map((publisher) => ({ ...publisher, groupSnapshot: snapshots.get(publisher.deviceId) })),
    groupSnapshot,
    groupSnapshotSource,
  };
}

function connectedName(snapshot) {
  return typeof snapshot?.device?.name === "string" ? snapshot.device.name : null;
}

export function createMakerInbox({ dataDir, pointerPath, offline, saveJson, pidAlive, fetchImpl = fetch, interfaces = networkInterfaces, now = Date.now }) {
  const cachePath = (cfg, kind) => join(dataDir, `inbox-${cfg.accountId}-${kind}.json`);
  const onlinePublishers = (cache) => registeredPublishers(cache?.publishers);
  const matchesGroup = (snapshot, group) => !group || snapshot?.groups?.some((entry) => entry?.name === group);
  const readLocal = (cfg) => {
    const local = privateJson(pointerPath);
    return validInbox(local) && identifier.test(local.deviceId ?? "") && local.accountId === cfg.accountId &&
      Number.isSafeInteger(local.pid) && local.pid > 0 && pidAlive(local.pid) ? local : null;
  };
  const diagnose = (cfg, selected, attempts) => {
    saveJson(cachePath(cfg, "details"), { at: now(), selected, attempts });
  };
  const publisherCache = (cfg) => {
    const saved = privateJson(cachePath(cfg, "publishers"));
    return saved && mergePublisherSnapshots(saved, onlinePublishers(saved));
  };
  const writePublisherCache = (cfg, cache, publishers, snapshot, source) => {
    const merged = mergePublisherSnapshots(cache, publishers, snapshot, source);
    saveJson(cachePath(cfg, "publishers"), merged);
    return merged;
  };

  async function probe(candidate, signal, attempts, group, freshGroups) {
    const { deviceId, inbox, address, snapshot, kind } = candidate;
    const url = `http://${isIP(address) === 6 ? `[${address}]` : address}:${inbox.port}`;
    const start = performance.now();
    let result = "unreachable";
    let verifyAgain = false;
    try {
      const timeout = AbortSignal.timeout(kind === "local" ? 500 : 5000);
      const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const nonce = randomBytes(24).toString("base64url");
      const path = `/v1/ping?nonce=${nonce}&kid=${inbox.kid}`;
      const res = await fetchImpl(url + path, { signal: deadline, redirect: "error" });
      if (!res.ok) {
        await res.body?.cancel();
        verifyAgain = res.status === 401;
        result = verifyAgain ? "inbox_unauthorized" : "inbox_unavailable";
        return { verifyAgain };
      }
      const proof = await res.json().catch(() => null);
      const key = Buffer.from(inbox.inboxKey, "base64url");
      const expected = mac(key, `hifabu-inbox-proof\n${nonce}`);
      if (proof?.deviceId !== deviceId || proof.kid !== inbox.kid || !Number.isSafeInteger(proof.now) ||
          !/^[0-9a-f]{64}$/.test(proof.proof ?? "") || !timingSafeEqual(Buffer.from(proof.proof, "hex"), expected)) {
        result = "inbox_identity_mismatch";
        return { verifyAgain: true };
      }
      const verifiedAt = performance.now();
      const token = ({ method, path }) => {
        const ts = proof.now + Math.round(performance.now() - verifiedAt);
        const sig = mac(key, `${method}\n${path}\n${ts}`).toString("hex");
        return { authorization: `Hifabu-Inbox v=1, device=${deviceId}, kid=${inbox.kid}, ts=${ts}, sig=${sig}` };
      };
      const connection = { url, token };
      let groups = !group && snapshot && !freshGroups ? snapshot : await getGroupSnapshot({ ...connection, signal: deadline }).catch((err) => {
        if (group || err.status === 401) throw err;
        return null;
      });
      if (freshGroups) {
        if (groups?.device?.id !== deviceId) {
          result = "group_snapshot_unavailable";
          return {};
        }
        groups = projectGroupSnapshot(groups);
      }
      if (!matchesGroup(groups, group)) {
        result = "group_not_found";
        return {};
      }
      result = "connected";
      return { connection, snapshot: groups, deviceId, name: candidate.name || connectedName(groups), kind, address, kid: inbox.kid };
    } catch (err) {
      verifyAgain = err.status === 401;
      result = signal?.aborted ? "cancelled" : err.name === "TimeoutError" ? "timeout" : verifyAgain ? "inbox_unauthorized" : "unreachable";
      return { verifyAgain };
    } finally {
      attempts.push({ kind, deviceId, result, elapsedMs: Math.round(performance.now() - start) });
    }
  }

  async function select(cfg, { group, deviceId, signal, refresh = false, freshGroups = false } = {}) {
    const attempts = [];
    const local = readLocal(cfg);
    const cache = publisherCache(cfg);
    let publishers = onlinePublishers(cache);
    let hasPublisherDirectory = cache?.available === true;
    const routes = privateJson(cachePath(cfg, "routes")) ?? {};
    const cachedRelaySnapshot = freshGroups && cache?.groupSnapshotSource === "relay" ? cache.groupSnapshot : undefined;
    let cachedSnapshot = freshGroups ? (cachedRelaySnapshot ? undefined : cache?.groupSnapshot) ?? publishers[0]?.groupSnapshot : undefined;
    let registeredSnapshot;
    const tried = new Set();
    let verifyAgain = refresh;
    let refreshed = false;
    const eligible = () => offline ? [] : publishers.filter((row) =>
      (!deviceId || deviceId === row.deviceId) && matchesGroup(row.groupSnapshot, group));
    const cachedEligible = eligible();
    let localAddresses;
    const remoteAddresses = (publisher) => {
      localAddresses ??= new Set(Object.values(interfaces()).flatMap((entries) => entries ?? []).map(({ address }) => address)
        .filter(allowedRemoteAddress).map(addressKey));
      const addresses = [...new Set(publisher.inbox.addresses.filter(allowedRemoteAddress))];
      if (addresses.some((address) => localAddresses.has(addressKey(address)))) addresses.unshift("127.0.0.1");
      return addresses;
    };
    const tryOne = async (candidate, combined = signal) => {
      const { address, deviceId, inbox } = candidate;
      const identity = `${deviceId}/${address}/${inbox.port}/${inbox.kid}/${inbox.inboxKey}`;
      if (tried.has(identity)) return;
      tried.add(identity);
      const reply = await probe(candidate, combined, attempts, group, freshGroups);
      verifyAgain ||= reply.verifyAgain;
      return reply.connection && reply;
    };
    const tryLocal = () => local && (!deviceId || deviceId === local.deviceId)
      ? tryOne({ deviceId: local.deviceId, inbox: local, address: "127.0.0.1", kind: "local" })
      : null;
    const tryRemote = async (publisher) => {
      const addresses = remoteAddresses(publisher);
      const candidate = { ...publisher, kind: "remote", snapshot: publisher.groupSnapshot };
      const winner = new AbortController();
      const combined = signal ? AbortSignal.any([signal, winner.signal]) : winner.signal;
      const probes = addresses.map(async (address, index) => {
        if (index) await wait(index * 250, undefined, { signal: combined });
        const reply = await tryOne({ ...candidate, address }, combined);
        if (!reply) throw new Error("inbox_unavailable");
        return reply;
      });
      try {
        return await Promise.any(probes);
      } catch {
        return null;
      } finally {
        winner.abort();
        await Promise.allSettled(probes);
      }
    };
    const update = async () => {
      verifyAgain = false;
      refreshed = true;
      try {
        const registered = registeredPublishers(await cfg.listInboxes());
        const current = publisherCache(cfg) ?? {};
        hasPublisherDirectory = true;
        // Refresh directory membership and connection details independently from snapshot age.
        const merged = writePublisherCache(cfg, { ...current, at: now(), available: true }, registered);
        publishers = merged.publishers;
        if (freshGroups) {
          for (const [index, { deviceId, groupSnapshot }] of publishers.entries()) {
            try {
              const view = projectGroupSnapshot(groupSnapshot, deviceId);
              if (groupSnapshot.reportedAt === registered[index].groupSnapshot.reportedAt) registeredSnapshot = view;
              else cachedSnapshot = view;
              break;
            } catch (err) {
              if (err.code !== "invalid_group_snapshot") throw err;
            }
          }
        }
      } catch (err) {
        if (err.status === 401 || err.status === 404) {
          publishers = [];
          hasPublisherDirectory ||= err.status === 401;
          const current = publisherCache(cfg) ?? {};
          writePublisherCache(cfg, { ...current, at: now(), available: hasPublisherDirectory }, [], cachedSnapshot);
        }
      }
    };
    const finish = (route) => {
      signal?.throwIfAborted();
      const snapshots = freshGroups ? { registeredSnapshot, cachedSnapshot, cachedRelaySnapshot } : {};
      if (route) {
        const { address, kid, kind, deviceId, name } = route;
        const remembered = { address, kid, kind, port: Number(new URL(route.connection.url).port) || 80, name, at: now() };
        const current = privateJson(cachePath(cfg, "routes")) ?? {};
        saveJson(cachePath(cfg, "routes"), { ...current, [deviceId]: remembered });
        diagnose(cfg, { kind, deviceId, name }, attempts);
        return { route, name, refreshed, hasPublisherDirectory, ...snapshots };
      }
      diagnose(cfg, null, attempts);
      const publisher = eligible()[0] ?? cachedEligible[0];
      return { name: routes[deviceId ?? local?.deviceId]?.name ?? publisher?.name, refreshed, hasPublisherDirectory, ...snapshots };
    };

    let route;
    const lastRemote = cachedEligible.filter(({ deviceId }) => routes[deviceId]?.kind === "remote")
      .sort((a, b) => routes[b.deviceId].at - routes[a.deviceId].at)[0];
    const lastLocal = routes[local?.deviceId];
    if (local && lastLocal?.kind === "local" && lastLocal.kid === local.kid && lastLocal.port === local.port &&
        (!lastRemote || lastLocal.at >= routes[lastRemote.deviceId].at)) route = await tryLocal();
    if (!route && lastRemote && !refresh) {
      const { deviceId, inbox } = lastRemote;
      const last = routes[deviceId];
      const addresses = remoteAddresses(lastRemote);
      if (last.kid === inbox.kid && last.port === inbox.port && addresses.includes(last.address)) {
        const candidate = { ...lastRemote, kind: "remote", snapshot: lastRemote.groupSnapshot };
        if (addresses[0] === "127.0.0.1") route = await tryOne({ ...candidate, address: addresses[0] });
        route ??= await tryOne({ ...candidate, address: last.address });
      }
    }
    route ??= await tryLocal();
    if (route || offline) return finish(route);
    if (freshGroups) {
      for (const publisher of cachedEligible) {
        route = await tryRemote(publisher);
        if (route) return finish(route);
      }
      await update();
    } else if (verifyAgain || !cache || now() - cache.at >= hour || !cachedEligible.length) await update();
    for (;;) {
      for (const publisher of eligible()) {
        route = await tryRemote(publisher);
        if (route) return finish(route);
        if (verifyAgain && !refreshed) break;
      }
      if (!verifyAgain || refreshed) return finish(null);
      await update();
    }
  }

  return {
    select,
    rememberGroupSnapshot(cfg, groupSnapshot, source = "direct") {
      const current = publisherCache(cfg) ?? { at: 0, publishers: [] };
      return writePublisherCache(cfg, current, current.publishers, groupSnapshot, source).groupSnapshot;
    },
    details: (cfg) => privateJson(cachePath(cfg, "details")),
    recordRelay(cfg) {
      const { attempts = [] } = privateJson(cachePath(cfg, "details")) ?? {};
      diagnose(cfg, { kind: "relay" }, attempts);
    },
    clear(cfg, remove) {
      for (const kind of ["publishers", "routes", "details"]) remove(cachePath(cfg, kind));
    },
  };
}
