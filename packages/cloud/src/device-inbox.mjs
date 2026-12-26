import { createHash } from "node:crypto";
import { isIP } from "node:net";

export const isInboxHash = (hash) => typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash);

function stableJson(value, depth = 0) {
  if (depth > 12) throw new RangeError("收件登记 JSON 嵌套过深。");
  if (Array.isArray(value)) return `[${Array.from(value, (entry) => stableJson(entry, depth + 1)).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
  const entries = keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key], depth + 1)}`);
  return `{${entries.join(",")}}`;
}

// A freshly sampled timestamp must not turn an unchanged publisher into a new registration.
export function inboxRegistrationHash(inbox, { reportedAt, ...groupSnapshot }) {
  return createHash("sha256").update(stableJson({ inbox, groupSnapshot })).digest("hex");
}

function isTailscaleAddress(address) {
  if (typeof address !== "string") return false;
  if (isIP(address) === 4) {
    const [first, second] = address.split(".").map(Number);
    return first === 100 && second >= 64 && second <= 127;
  }
  return isIP(address) === 6 && /^fd7a:115c:a1e0:/i.test(address) && !address.includes("%");
}

function validKey({ kid, inboxKey } = {}) {
  if (typeof kid !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(kid) || typeof inboxKey !== "string") return false;
  if (isInboxHash(inboxKey)) return true;
  return /^[A-Za-z0-9_-]{43}$/.test(inboxKey) && Buffer.from(inboxKey, "base64url").toString("base64url") === inboxKey;
}

// Keep only the published fields even when a client submits extra metadata.
export function projectInbox({ v, port, addresses, kid, inboxKey, previous }, invalid) {
  if (v !== 1 || !Number.isInteger(port) || port < 1 || port > 65535 ||
      !Array.isArray(addresses) || !addresses.every(isTailscaleAddress) || !validKey({ kid, inboxKey })) {
    throw invalid();
  }
  if (previous != null &&
      (!validKey(previous) || previous.kid === kid || !Number.isSafeInteger(previous.until) || previous.until <= 0)) {
    throw invalid();
  }
  return {
    v, port, addresses, kid, inboxKey,
    ...(previous != null && { previous: { kid: previous.kid, inboxKey: previous.inboxKey, until: previous.until } }),
  };
}

export function projectInboxGroupSnapshot(snapshot, { deviceId, name }, invalid) {
  const label = (value) => {
    if (typeof value !== "string" || !value.trim() || value.length > 255 ||
        /^(?:[/\\~]|[A-Za-z]:)/.test(value.trimStart()) || value.includes("..") || value.includes("\0")) {
      throw invalid();
    }
    return value;
  };
  if (!Number.isSafeInteger(snapshot.reportedAt) || snapshot.reportedAt <= 0 || !Array.isArray(snapshot.groups)) {
    throw invalid();
  }
  const features = ["cut-targets", "cut-covers", "copy-overlimit", "publish-times", "direct-inbox"];
  return {
    device: { id: deviceId, name },
    reportedAt: snapshot.reportedAt,
    ...(Array.isArray(snapshot.features) && { features: features.filter((feature) => snapshot.features.includes(feature)) }),
    groups: snapshot.groups.map((group) => {
      if (!Array.isArray(group?.accounts)) throw invalid();
      return {
        name: label(group.name),
        ...(typeof group.default === "boolean" && { default: group.default }),
        accounts: group.accounts.map((account) => ({
          platform: label(account?.platform), name: label(account?.name),
          ...(account.platform === "tiktok" && account.backend === "tiktok-api" && { backend: account.backend }),
          ...(["ok", "needs_login"].includes(account.state) && { state: account.state }),
        })),
      };
    }),
  };
}
