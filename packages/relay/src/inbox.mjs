import { spawn } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const INBOX_RETENTION_MS = 24 * 3600e3;
const SIGNATURE_WINDOW_MS = 120_000;
const identifier = "[A-Za-z0-9_-]{1,128}";
const validId = new RegExp(`^${identifier}$`);
// The wire key is unpadded base64url for exactly 32 bytes. Signatures and proofs use lowercase hex.
const authorization = new RegExp(`^Hifabu-Inbox v=1, *device=(${identifier}), *kid=(${identifier}), *ts=(\\d{1,16}), *sig=([0-9a-f]{64})$`);
const mac = (key, message) => createHmac("sha256", key).update(message).digest();

function decodeKey(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const key = Buffer.from(value, "base64url");
  return key.length === 32 && key.toString("base64url") === value ? key : null;
}

function preventIdleSleep(log) {
  const macOS = process.platform === "darwin";
  if (!macOS && process.platform !== "linux") return () => {};
  const child = macOS
    ? spawn("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" })
    : spawn("systemd-inhibit", ["--what=idle", "--who=Hifabu", "--why=Receiving a delivery", "cat"], { stdio: ["pipe", "ignore", "ignore"] });
  child.on("error", (err) => log(`[relay] inbox_sleep_inhibitor 无法阻止发布机空闲睡眠（${err.code}）`));
  child.on("exit", (code) => {
    if (code) log(`[relay] inbox_sleep_inhibitor 无法保持发布机唤醒（退出码 ${code}）`);
  });
  child.unref();
  child.stdin?.unref();
  return () => {
    // EOF releases the Linux inhibitor, including when the daemon exits unexpectedly.
    if (macOS) child.kill();
    else child.stdin.end();
  };
}

/** The publisher owns key storage and rotation. Read its current keyset on every request. */
export function createInbox({ deviceId, getKeys, preventSleep = preventIdleSleep, onDelivery = () => {} }, { now, log }) {
  if (typeof deviceId !== "string" || !validId.test(deviceId) || typeof getKeys !== "function") {
    throw new Error("relay：收件模式需要发布机设备编号与钥匙读取函数");
  }
  const pullToken = randomBytes(32).toString("base64url");
  let rejectedAt = -Infinity;
  let lastRejected = null;
  const noteRejection = ({ error, message }) => {
    if (!message) return;
    const at = now();
    lastRejected = { at, error_code: error, message };
    if (at < rejectedAt || at - rejectedAt >= 60_000) {
      rejectedAt = at;
      log(`[relay] ${error} ${message}`);
    }
  };
  const reject = (error, message, extra) => {
    return { status: 401, reply: { error, message, ...extra } };
  };
  const unauthorized = () => reject("unauthorized", "发布机无法验证收件请求");
  const keyChanged = () => reject("key_changed", "发布机已换收件钥匙，请刷新后再试");

  function findKey(requested, at) {
    const current = getKeys();
    if (!current) return null;
    const { previous } = current;
    let selected = current;
    if (requested != null && requested !== current.kid) {
      if (requested !== previous?.kid || !Number.isSafeInteger(previous.until) || at >= previous.until) return null;
      selected = previous;
    }
    if (typeof selected?.kid !== "string" || !validId.test(selected.kid)) return null;
    const key = decodeKey(selected.inboxKey);
    return key ? { kid: selected.kid, key } : null;
  }

  function authenticate(req, url) {
    const target = req.url;
    if (!target.startsWith("/") || target.startsWith("//") || target.includes("#")) return unauthorized();
    const at = now();
    if (req.method === "GET" && url.pathname === "/v1/ping" && url.searchParams.has("nonce")) {
      const nonce = url.searchParams.get("nonce");
      if (!nonce || Buffer.byteLength(nonce) > 256) return { status: 400, reply: { error: "bad_request", message: "收件探测随机数格式不正确" } };
      const signing = findKey(url.searchParams.get("kid"), at);
      if (!signing) return keyChanged();
      return { status: 200, reply: { deviceId, kid: signing.kid, proof: mac(signing.key, `hifabu-inbox-proof\n${nonce}`).toString("hex"), now: at } };
    }

    const header = req.headers.authorization ?? "";
    if (req.socket.remoteAddress === "127.0.0.1" && header.startsWith("Bearer ")) {
      const given = Buffer.from(header.slice(7));
      const expected = Buffer.from(pullToken);
      if (given.length === expected.length && timingSafeEqual(given, expected)) return { role: "pull" };
    }
    const match = authorization.exec(header);
    if (!match || match[1] !== deviceId) return unauthorized();
    const [, , kid, timestamp, signature] = match;
    const signing = findKey(kid, at);
    if (!signing) return keyChanged();
    if (!timingSafeEqual(Buffer.from(signature, "hex"), mac(signing.key, `${req.method}\n${target}\n${timestamp}`))) return unauthorized();
    const ts = Number(timestamp);
    if (!Number.isSafeInteger(ts) || Math.abs(at - ts) > SIGNATURE_WINDOW_MS) {
      return reject("clock_skew", "制作机和发布机的时间差超过两分钟，请校正后再试", { now: at });
    }
    return { role: "push" };
  }

  let active = 0;
  let release;
  function holdAwake() {
    if (active === 0) release = preventSleep(log);
    active += 1;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      active -= 1;
      if (active === 0) release();
    };
  }

  return {
    authenticate, deny: () => unauthorized().reply, deviceId, pullToken, holdAwake, noteRejection,
    lastRejected: () => lastRejected, onDelivery,
  };
}
