import { randomBytes } from "node:crypto";
import { constants, readFileSync, openSync, closeSync, fstatSync, rmSync } from "node:fs";
import { atomicWrite, retryFile } from "./atomic-file.mjs";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { inboxRegistrationHash } from "../../cloud/src/device-inbox.mjs";
import { INBOX_RETENTION_MS } from "../../relay/src/inbox.mjs";
import { createRelayServer } from "../../relay/src/server.mjs";

const LOOPBACK = "127.0.0.1";
const RELAY_PORT = 8790;
const KEY_AGE_MS = 30 * INBOX_RETENTION_MS;
const RETRY_MS = [30_000, 60_000, 120_000, 300_000, 900_000, 1_800_000, 3_600_000];
const idPattern = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const unavailable = (error_code, message) => ({ error_code, message });
const signedOut = unavailable("inbox_sign_in_required", "请先登录 Hifabu 账号");
const stoppedStatus = unavailable("inbox_stopped", "发布机收件服务还没启动");
const validPort = (port) => Number.isInteger(port) && port > 0 && port <= 65535 && port !== RELAY_PORT;
const sameDevice = (first, second) => first?.deviceId === second?.deviceId && first?.accountId === second?.accountId;

export function tailscaleAddresses(interfaces, platform = process.platform) {
  const namePattern = platform === "darwin" ? /^utun/
    : platform === "linux" ? /^tailscale/
    : platform === "win32" ? /^Tailscale/i
    : null;
  if (!namePattern) return [];
  const addresses = new Set();
  for (const [name, records] of Object.entries(interfaces)) {
    if (!namePattern.test(name)) continue;
    const ips = (records ?? []).map(({ address }) => address.split("%", 1)[0]);
    const v4 = ips.filter((ip) => isIP(ip) === 4 && ip.startsWith("100.") && (Number(ip.split(".")[1]) & 192) === 64);
    const v6 = ips.filter((ip) => isIP(ip) === 6 && /^fd7a:115c:a1e0:/i.test(ip));
    if (v4.length && v6.length) for (const ip of [...v4, ...v6]) addresses.add(ip);
  }
  return [...addresses].sort();
}

function readPrivate(file) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || (process.platform !== "win32" && (stat.mode & 0o777) !== 0o600)) {
      throw new Error("收件钥匙文件权限不正确");
    }
    return JSON.parse(readFileSync(fd, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function newKey(at, previous) {
  return {
    kid: randomBytes(12).toString("base64url"),
    inboxKey: randomBytes(32).toString("base64url"),
    createdAt: at,
    ...(previous && { previous: { kid: previous.kid, inboxKey: previous.inboxKey, until: at + INBOX_RETENTION_MS } }),
  };
}

function validKey(key) {
  return typeof key?.kid === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(key.kid) &&
    typeof key.inboxKey === "string" && key.inboxKey.length === 43 &&
    Buffer.from(key.inboxKey, "base64url").toString("base64url") === key.inboxKey;
}

export function inactiveInboxStatus(error = stoppedStatus) {
  return { receiving: false, port: null, addresses: [], activeUploads: 0, receivedBytes: 0,
    lastRegistration: null, lastRejected: null, error };
}

export function createPublisherInbox({
  stateDir, identity, refresh, snapshot, pull, log = () => {}, onFailure = () => {},
  now = Date.now, jitter = Math.random, interfaces = networkInterfaces, platform = process.platform,
  createRelay = createRelayServer, preventSleep,
}) {
  const pointer = join(stateDir, "inbox.json");
  const keyFile = join(stateDir, "inbox-publisher.json");
  let saved;
  let savedText;
  let pointerText;
  let current;
  let error = signedOut;
  let heartbeat = 0;
  let round;
  let recheckIdentity = false;
  let stopping = false;
  let closing;

  function reportFailure(failure) {
    log(`[inbox] ${failure.error_code} ${failure.message}`);
    onFailure(failure);
  }

  function setError(failure) {
    if (error?.error_code !== failure.error_code) reportFailure(failure);
    error = failure;
  }

  let saving = Promise.resolve();
  function saveState() {
    const next = saving.then(async () => {
      const text = JSON.stringify(saved);
      if (text === savedText) return;
      await atomicWrite(keyFile, text);
      savedText = text;
    });
    saving = next.catch(() => {});
    return next;
  }

  async function writePointer(active) {
    const { port } = active;
    const { accountId, deviceId, keys: { kid, inboxKey } } = saved;
    const text = JSON.stringify({ v: 1, port, deviceId, accountId, kid, inboxKey, pid: process.pid });
    if (text === pointerText) return;
    await atomicWrite(pointer, text);
    pointerText = text;
  }

  function removePointer() {
    rmSync(pointer, { force: true });
    pointerText = undefined;
  }

  function schedulePull(active) {
    if (stopping || active !== current) return;
    active.pullRequested = true;
    if (active.pulling) return;
    active.pulling = (async () => {
      const release = active.relay.holdAwake();
      try {
        while (active.pullRequested && active === current && !stopping) {
          active.pullRequested = false;
          const result = await pull(connection());
          active.pullFailed = Boolean(result?.pending?.length || result?.declinePending);
        }
      } catch {
        reportFailure(unavailable("inbox_pull_failed", "没能收下直接交来的成片，将自动重试"));
        active.pullFailed = true;
      } finally {
        release();
      }
    })().finally(() => {
      active.pulling = null;
      if (active.pullRequested) schedulePull(active);
    });
    return active.pulling;
  }

  function connection() {
    if (stopping || !current?.port) return null;
    const active = current;
    return {
      url: `http://${LOOPBACK}:${active.port}`, pullToken: active.relay.inboxPullToken,
      accountId: active.accountId, sourceKey: `direct:${active.accountId}`,
      inboxDir: join(stateDir, "inbox-files", active.accountId),
      blobPath: active.relay.inboxBlobPath,
      isCurrent: () => active === current && !stopping && sameDevice(active, identity()),
    };
  }

  async function start(device) {
    if (!idPattern.test(device.deviceId) || !idPattern.test(device.accountId)) throw new Error("无效的发布机身份");
    if (!sameDevice(saved, device)) {
      saved = { v: 1, deviceId: device.deviceId, accountId: device.accountId, port: saved?.port, keys: newKey(now()) };
    }
    const active = {
      accountId: device.accountId, deviceId: device.deviceId, addresses: new Set(),
      lastRegistration: saved.registeredAt ? { at: saved.registeredAt, ok: true } : null,
      nextAttempt: 0, retries: 0, hash: null,
    };
    active.relay = createRelay({
      dataDir: join(stateDir, "inbox-relay", active.accountId), log, now,
      inbox: {
        deviceId: active.deviceId,
        getKeys: () => {
          try {
            return !stopping && active === current && sameDevice(active, identity()) ? saved.keys : null;
          } catch {
            return null;
          }
        },
        onDelivery: () => { schedulePull(active); },
        ...(preventSleep && { preventSleep }),
      },
    });
    current = active;
    try {
      try {
        active.port = await active.relay.listen({ port: validPort(saved.port) ? saved.port : 0 });
      } catch (err) {
        if (err.code !== "EADDRINUSE") throw err;
        active.port = await active.relay.listen();
      }
      if (!validPort(active.port)) {
        await active.relay.close();
        active.port = await active.relay.listen();
        if (!validPort(active.port)) throw new Error("收件服务未分配到可用端口");
      }
      saved.port = active.port;
      await saveState();
    } catch (err) {
      current = undefined;
      await active.relay.close();
      throw err;
    }
  }

  async function syncAddresses(active) {
    const wanted = tailscaleAddresses(interfaces(), platform);
    for (const address of active.addresses) {
      if (wanted.includes(address)) continue;
      active.addresses.delete(address);
      active.relay.unlistenAddress(address);
    }
    for (const address of wanted) {
      if (active.addresses.has(address)) continue;
      // Interfaces may appear in the OS list before their addresses can be bound.
      try {
        await active.relay.listenAddress(address, active.port);
        active.addresses.add(address);
      } catch (err) {
        if (!["EADDRNOTAVAIL", "ENODEV", "EADDRINUSE"].includes(err.code)) throw err;
      }
    }
  }

  async function updateKeys(at) {
    const { keys } = saved;
    if (!validKey(keys) || !Number.isSafeInteger(keys.createdAt)) saved.keys = newKey(at);
    else if (at - keys.createdAt >= KEY_AGE_MS) saved.keys = newKey(at, keys);
    else if (keys.previous && (!validKey(keys.previous) || keys.previous.until <= at)) delete keys.previous;
    await saveState();
  }

  function register(active, device, groupSnapshot, at) {
    const { kid, inboxKey, previous } = saved.keys;
    const inbox = { v: 1, port: active.port, addresses: [...active.addresses].sort(), kid, inboxKey, ...(previous && { previous }) };
    const inboxHash = inboxRegistrationHash(inbox, groupSnapshot);
    if (active.hash !== inboxHash) {
      active.hash = inboxHash;
      active.nextAttempt = 0;
    }
    const alreadyRegistered = saved.hash === inboxHash && active.lastRegistration?.ok !== false;
    if (active.registering || at < active.nextAttempt || (alreadyRegistered && at < device.refreshAt)) return;
    active.registering = (async () => {
      try {
        if (!await refresh({ inboxHash, inbox, groupSnapshot }) || active !== current || !sameDevice(active, identity())) return;
        if (saved.hash !== inboxHash) {
          saved.hash = inboxHash;
          saved.registeredAt = now();
          await saveState();
        }
        active.lastRegistration = { at: saved.registeredAt, ok: true };
        active.retries = 0;
        active.nextAttempt = 0;
      } catch (err) {
        if (active !== current) return;
        const delay = RETRY_MS[Math.min(active.retries, RETRY_MS.length - 1)];
        active.retries += 1;
        active.nextAttempt = now() + Math.min(RETRY_MS.at(-1), delay * (0.8 + 0.4 * jitter()));
        const failure = unavailable(err.code === "device_inactive" ? err.code : "inbox_registration_failed",
          "暂时没能登记收件信息，将自动重试");
        if (active.lastRegistration?.error_code !== failure.error_code) reportFailure(failure);
        active.lastRegistration = { at: now(), ok: false, ...failure };
      }
    })().finally(() => { active.registering = null; });
    return active.registering;
  }

  async function reconcile({ probe, beat }) {
    const device = identity();
    if (saved === undefined) {
      saved = await retryFile(() => readPrivate(keyFile));
      if (saved) savedText = JSON.stringify(saved);
    }
    if (current && !sameDevice(current, device)) {
      const old = current;
      current = undefined;
      removePointer();
      await old.relay.close();
    }
    if (stopping) return;
    if (!device) {
      if (saved?.keys) {
        removePointer();
        saved = { v: 1, port: saved.port };
      }
      if (saved) await saveState();
      error = signedOut;
      return;
    }
    const started = !current;
    if (started) await start(device);
    const active = current;
    if (stopping || !sameDevice(active, identity())) return;
    const at = now();
    await updateKeys(at);
    if (stopping || !sameDevice(active, identity())) return;
    await writePointer(active);
    error = null;
    if (started || probe) await syncAddresses(active);
    if (stopping || !sameDevice(active, identity())) return;
    const groupSnapshot = snapshot(active.deviceId);
    const { reportedAt: _timestamp, ...stableSnapshot } = groupSnapshot;
    const snapshotText = JSON.stringify(stableSnapshot);
    const snapshotChanged = snapshotText !== active.snapshotText;
    if (snapshotChanged) {
      active.snapshotText = snapshotText;
      active.relay.setGroupSnapshot(groupSnapshot);
    }
    if (snapshotChanged || active.pullFailed) {
      active.pullFailed = false;
      schedulePull(active);
    }
    if (started || beat) {
      try {
        active.relay.sweep();
        active.sweepFailed = false;
      } catch {
        if (!active.sweepFailed) reportFailure(unavailable("inbox_cleanup_failed", "没能清理收件文件，将自动重试"));
        active.sweepFailed = true;
      }
    }
    await register(active, device, groupSnapshot, at);
  }

  function sync(options = {}) {
    if (stopping) return;
    if (round) {
      if (!options.beat) recheckIdentity = true;
      return round;
    }
    round = reconcile(options).catch(async (err) => {
      const old = current;
      current = undefined;
      try {
        removePointer();
      } catch (cleanup) {
        log(`[inbox] inbox_pointer_failed 无法删除收件指针（${cleanup.code}）`);
      } finally {
        await old?.relay.close();
      }
      const failure = err.code === "cloud_credential_unreadable" ? unavailable(err.code, err.message)
        : unavailable("inbox_start_failed", "无法开启本机收件服务，请检查发布机的数据目录和网络");
      setError(failure);
    }).finally(() => {
      round = null;
      if (recheckIdentity) {
        recheckIdentity = false;
        sync();
      }
    });
    return round;
  }

  return {
    start: () => sync({ probe: true }),
    identityChanged: () => sync(),
    beat: () => sync({ probe: ++heartbeat % 2 === 0, beat: true }),
    connection,
    pendingPull: () => current?.pulling,
    async retry(id) {
      const active = current;
      if (!active) return;
      while (active.pulling) await active.pulling;
      if (active !== current || stopping) return;
      const release = active.relay.holdAwake();
      try {
        active.pulling = pull(connection(), id);
        const result = await active.pulling;
        active.pullFailed ||= Boolean(result?.declinePending);
        return result;
      } catch (err) {
        active.pullFailed = true;
        throw err;
      } finally {
        active.pulling = null;
        release();
        if (active.pullRequested) schedulePull(active);
      }
    },
    status() {
      if (!current?.port || error) return inactiveInboxStatus(error ?? stoppedStatus);
      return {
        receiving: true, port: current.port, addresses: [LOOPBACK, ...[...current.addresses].sort()],
        lastRegistration: current.lastRegistration, error: null, ...current.relay.inboxStats(),
      };
    },
    close() {
      return closing ??= (async () => {
        stopping = true;
        const drain = !round && current?.relay.close();
        await round;
        const listenersClosed = drain || current?.relay.close();
        current = undefined;
        try {
          removePointer();
        } finally {
          await listenersClosed;
        }
      })();
    },
  };
}
