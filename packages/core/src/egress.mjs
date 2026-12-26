import { readStateFile, retryFile } from "./atomic-file.mjs";
// 发布机的出口位置（#310，ACC-v3-egress-01…06）。
//
// 为什么要有它：2026-11-16 小红书封号的根因是账号平时在一个国家、发布时 IP 在另一个国家。
// 所以发布机要知道「平台看到我在哪」，和账号平时的位置不在同一个国家时，这个账号的自动发布先停下。
//
// 三件事分开，才能各自测：
//   · 探测：用账号的浏览器（不是 Node 的 fetch）打开回显地址读出口 IP。用户的代理多半是系统代理，
//     Chrome 走它、Node 不走；用 Node 探测会报「没有代理」，闸门形同虚设。
//   · 查位置：离线库，只在本机读（DB-IP City Lite → 国家城市；IPinfo Lite → 线路是不是机房）。
//     IP 不发给任何第三方；库文件不进仓库，放在状态目录，每月下载一次新的。
//   · 判断：账号基线（平时的国家）和当前出口比，不同国家 → 暂停；查不到 → 保留原有暂停并说明原因。
//
// 最近一次探测和未解除的暂停分别记在 meta 表。

import { closeSync, createReadStream, createWriteStream, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { emit, open, paths } from "./index.mjs";
import * as store from "./store.mjs";
import { readConfig } from "./config.mjs";

// ---------------------------------------------------------------- 线路

/** 国内平台走国内线路看到的位置，海外平台走海外线路。 */
export const LINES = [
  {
    key: "cn",
    label: "国内平台看到",
    // 请求里不带任何账号或个人信息：只是一个 GET，返回自己的出口 IP。
    echo: "https://myip.ipip.net/json",
  },
  {
    key: "intl",
    label: "海外平台看到",
    echo: "https://api.ipify.org?format=json",
  },
];

export const CN_PLATFORMS = new Set(["bilibili", "douyin", "shipinhao", "xiaohongshu"]);
export const lineOf = (platform) => (CN_PLATFORMS.has(platform) ? "cn" : "intl");

export const PROBE_EVERY_MS = 10 * 60e3;
export const WAIT_PROBE_EVERY_MS = 60e3;
export const GEO_DB_MAX_AGE_MS = 30 * 864e5;

// ---------------------------------------------------------------- MMDB 读取（无依赖）
//
// 格式见 https://maxmind.github.io/MaxMind-DB/ ：二叉搜索树 + 数据区。DB-IP 与 IPinfo 的库都是这个格式。

const MARKER = Buffer.from([0xab, 0xcd, 0xef, ...Buffer.from("MaxMind.com")]);

function decoderOf(buf, base, pointerBase) {
  const read = (offset) => {
    let ctrl = buf[base + offset++];
    let type = ctrl >> 5;
    if (type === 1) {
      const ss = (ctrl >> 3) & 3;
      const vvv = ctrl & 7;
      let ptr;
      if (ss === 0) ptr = (vvv << 8) | buf[base + offset];
      else if (ss === 1) ptr = ((vvv << 16) | (buf[base + offset] << 8) | buf[base + offset + 1]) + 2048;
      else if (ss === 2) ptr = ((vvv << 24) | (buf[base + offset] << 16) | (buf[base + offset + 1] << 8) | buf[base + offset + 2]) + 526336;
      else ptr = buf.readUInt32BE(base + offset);
      offset += ss + 1;
      return [read(pointerBase + ptr)[0], offset];
    }
    if (type === 0) type = 7 + buf[base + offset++];
    let size = ctrl & 31;
    if (size === 29) size = 29 + buf[base + offset++];
    else if (size === 30) {
      size = 285 + buf.readUInt16BE(base + offset);
      offset += 2;
    } else if (size === 31) {
      size = 65821 + ((buf[base + offset] << 16) | (buf[base + offset + 1] << 8) | buf[base + offset + 2]);
      offset += 3;
    }
    const start = base + offset;
    switch (type) {
      case 2:
        return [buf.toString("utf8", start, start + size), offset + size];
      case 3:
        return [buf.readDoubleBE(start), offset + size];
      case 15:
        return [buf.readFloatBE(start), offset + size];
      case 5:
      case 6:
      case 8:
      case 9:
      case 10: {
        let v = 0n;
        for (let i = 0; i < size; i++) v = (v << 8n) | BigInt(buf[start + i]);
        if (type === 8 && size === 4) v = BigInt(buf.readInt32BE(start));
        return [v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v, offset + size];
      }
      case 4:
        return [buf.subarray(start, start + size), offset + size];
      case 14:
        return [size !== 0, offset];
      case 7: {
        const map = {};
        for (let i = 0; i < size; i++) {
          const [k, o1] = read(offset);
          const [v, o2] = read(o1);
          map[k] = v;
          offset = o2;
        }
        return [map, offset];
      }
      case 11: {
        const arr = [];
        for (let i = 0; i < size; i++) {
          const [v, o] = read(offset);
          arr.push(v);
          offset = o;
        }
        return [arr, offset];
      }
      default:
        throw new Error(`MMDB 里有不认识的数据类型 ${type}`);
    }
  };
  return read;
}

/** 打开一个 mmdb（Buffer）。返回 { metadata, lookup(ip) }；lookup 查不到返回 null。 */
export function openMmdb(buf) {
  const at = buf.lastIndexOf(MARKER);
  if (at < 0) throw new Error("不是 MMDB 文件（找不到元数据标记）");
  const metaStart = at + MARKER.length;
  const metadata = decoderOf(buf, metaStart, 0)(0)[0];
  const { node_count: nodeCount, record_size: recordSize, ip_version: ipVersion } = metadata;
  if (![24, 28, 32].includes(recordSize)) throw new Error(`不支持的 MMDB record_size：${recordSize}`);
  const nodeBytes = (recordSize * 2) / 8;
  const treeSize = nodeCount * nodeBytes;
  const dataBase = treeSize + 16;
  const decodeAt = decoderOf(buf, dataBase, 0);

  const record = (node, bit) => {
    const o = node * nodeBytes;
    if (recordSize === 24) return bit ? buf.readUIntBE(o + 3, 3) : buf.readUIntBE(o, 3);
    if (recordSize === 32) return buf.readUInt32BE(o + (bit ? 4 : 0));
    return bit
      ? ((buf[o + 3] & 0x0f) << 24) | (buf[o + 4] << 16) | (buf[o + 5] << 8) | buf[o + 6]
      : ((buf[o + 3] & 0xf0) << 20) | (buf[o] << 16) | (buf[o + 1] << 8) | buf[o + 2];
  };

  let v4Start = 0;
  if (ipVersion === 6) for (let i = 0; i < 96 && v4Start < nodeCount; i++) v4Start = record(v4Start, 0);

  return {
    metadata,
    lookup(ip) {
      const bytes = ipBytes(ip);
      if (!bytes) return null;
      if (bytes.length === 16 && ipVersion === 4) return null;
      let node = bytes.length === 4 && ipVersion === 6 ? v4Start : 0;
      const bits = bytes.length * 8;
      for (let i = 0; i < bits && node < nodeCount; i++) node = record(node, (bytes[i >> 3] >> (7 - (i & 7))) & 1);
      if (node <= nodeCount) return null;
      return decodeAt(node - nodeCount - 16)[0];
    },
  };
}

/** "1.2.3.4" / "2001:db8::1" → 字节；不合法返回 null。 */
export function ipBytes(ip) {
  const text = String(ip ?? "").trim();
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (v4) {
    const parts = v4.slice(1).map(Number);
    return parts.every((n) => n <= 255) ? Uint8Array.from(parts) : null;
  }
  if (!/^[0-9a-fA-F:.]+$/.test(text) || !text.includes(":")) return null;
  const [head, tail = null] = text.split("::");
  if (text.split("::").length > 2) return null;
  const groups = (s) => (s ? s.split(":") : []);
  const h = groups(head);
  const t = tail == null ? [] : groups(tail);
  if (tail == null && h.length !== 8) return null;
  const fill = 8 - h.length - t.length;
  if (fill < 0 || (tail != null && fill < 1)) return null;
  const all = [...h, ...Array(tail == null ? 0 : fill).fill("0"), ...t];
  if (all.length !== 8 || !all.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g))) return null;
  const out = new Uint8Array(16);
  all.forEach((g, i) => {
    out[i * 2] = parseInt(g, 16) >> 8;
    out[i * 2 + 1] = parseInt(g, 16) & 255;
  });
  return out;
}

// ---------------------------------------------------------------- 离线库

export const geoDir = () => join(paths().state, "geo");
export const GEO_FILES = { city: "dbip-city-lite.mmdb", asn: "ipinfo-lite.mmdb" };

const opened = new Map(); // 路径 → { mtimeMs, db }

function openFile(path) {
  if (!existsSync(path)) return null;
  const mtimeMs = statSync(path).mtimeMs;
  const hit = opened.get(path);
  if (hit && hit.mtimeMs === mtimeMs) return hit.db;
  const db = openMmdb(readFileSync(path));
  opened.set(path, { mtimeMs, db });
  return db;
}

/** 本机的两个库。读不开（坏文件）也当作没有，并把原因带出去，不抛。 */
export function loadGeoDb(dir = geoDir()) {
  const out = { city: null, asn: null, errors: [] };
  for (const [kind, name] of Object.entries(GEO_FILES)) {
    try {
      out[kind] = openFile(join(dir, name));
    } catch (err) {
      out.errors.push(`${name} 读不开：${err.message}`);
    }
  }
  return out;
}

const COUNTRY_ZH = {
  CN: "中国", HK: "中国香港", MO: "中国澳门", TW: "中国台湾", US: "美国", JP: "日本", KR: "韩国", SG: "新加坡", GB: "英国",
  DE: "德国", FR: "法国", CA: "加拿大", AU: "澳大利亚", NL: "荷兰", RU: "俄罗斯", IN: "印度", BR: "巴西", TH: "泰国", MY: "马来西亚",
  VN: "越南", ID: "印度尼西亚", PH: "菲律宾", AE: "阿联酋", IT: "意大利", ES: "西班牙", SE: "瑞典", CH: "瑞士", IE: "爱尔兰",
};
const pickName = (names) => names?.["zh-CN"] ?? names?.en ?? null;

// IPinfo Lite 记的是 AS 名而不是「机房」标记，所以按 AS 名 / 域名里的云厂商字样判断；只提醒、不暂停。
const HOSTING_WORDS = [
  "amazon", "aws", "google", "microsoft", "azure", "digitalocean", "linode", "akamai", "vultr", "ovh", "hetzner", "choopa", "leaseweb",
  "alibaba", "aliyun", "tencent", "huawei", "cloudflare", "oracle", "contabo", "m247", "datacamp", "colocrossing", "psychz", "quadranet",
  "hosting", "datacenter", "data center", "cloud", "server", "vps",
];
export const looksLikeDatacenter = (asnRecord) => {
  if (!asnRecord) return null;
  if (typeof asnRecord.is_hosting === "boolean") return asnRecord.is_hosting;
  const text = `${asnRecord.as_name ?? ""} ${asnRecord.as_domain ?? ""}`.toLowerCase();
  if (!text.trim()) return null;
  return HOSTING_WORDS.some((w) => text.includes(w));
};

/** IP → 国家城市与线路类型。库缺失的那一半是 null，调用方据此写「查不到」。 */
export function locate(ip, geo = loadGeoDb()) {
  const c = geo.city?.lookup(ip) ?? null;
  const a = geo.asn?.lookup(ip) ?? null;
  const countryCode = (c?.country?.iso_code ?? a?.country_code ?? null)?.toUpperCase() ?? null;
  return {
    ip,
    countryCode,
    country: countryCode ? (pickName(c?.country?.names) ?? COUNTRY_ZH[countryCode] ?? a?.country ?? countryCode) : null,
    city: pickName(c?.city?.names) ?? null,
    network: a?.as_name ?? null,
    datacenter: looksLikeDatacenter(a),
  };
}

/** 「美国 洛杉矶」；查不到城市只写国家；国家也查不到写「查不到」。 */
export const placeText = (line) => (line?.country ? (line.city ? `${line.country} ${line.city}` : line.country) : "查不到");

// ---------------------------------------------------------------- 探测

/** 从回显页的文字里取出第一个 IP（JSON 或纯文本都行）。 */
export function ipFromEcho(text) {
  const s = String(text ?? "");
  const v4 = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/.exec(s)?.[0];
  if (v4) return v4;
  return (s.match(/[0-9a-fA-F:]{3,45}/g) ?? []).find((t) => t.includes(":") && ipBytes(t)) ?? null;
}

/** 默认的取页面文字：用探测专用的 Chrome 打开回显地址（和账号浏览器同一个系统代理设置）。 */
export async function browserPageText(url) {
  const driver = await import("../../driver-browser/src/index.mjs");
  const tab = await driver.openAccount({ accountId: "egress-probe", headless: true });
  try {
    await tab.goto(url, { waitUntil: "domcontentloaded", timeout: 10e3 });
    const { result } = await tab.send("Runtime.evaluate", { expression: "document.body?.innerText", returnByValue: true }, 5e3);
    return result?.value;
  } finally {
    await tab.close();
  }
}

let pageText = browserPageText;
/** 测试用：换掉取页面文字的实现。传 null 恢复默认。 */
export const setPageText = (fn) => {
  pageText = fn ?? browserPageText;
};

/**
 * 两条线路各探测一次。一条失败不拖垮另一条：失败的那条带 error（人话）和 code。
 * 绝不用 Node 的 fetch 访问回显地址——Node 不走用户的代理，报出来的会是真实出口。
 */
export async function probeEgress({ geo = loadGeoDb(), lines = LINES, getText = (url) => pageText(url), now = Date.now() } = {}) {
  const out = [];
  for (const line of lines) {
    try {
      const text = await getText(line.echo, line);
      const ip = ipFromEcho(text);
      if (!ip) throw Object.assign(new Error(`回显地址没有返回 IP：${String(text ?? "").slice(0, 80)}`), { code: "egress_echo_bad" });
      out.push({ key: line.key, label: line.label, echo: line.echo, ...locate(ip, geo) });
    } catch (err) {
      out.push({
        key: line.key,
        label: line.label,
        echo: line.echo,
        ip: null,
        error: `探测不到出口位置：${err.message}`,
        code: err.code ?? "egress_probe_failed",
      });
    }
  }
  return { at: now, lines: out };
}

// ---------------------------------------------------------------- 判断

export const geoDbStatus = (dir = geoDir()) => {
  const meta = store.getEgressGeoDb() ?? {};
  const cityFile = join(dir, GEO_FILES.city);
  const asnFile = join(dir, GEO_FILES.asn);
  return {
    hasCity: existsSync(cityFile),
    hasAsn: existsSync(asnFile),
    cityDate: existsSync(cityFile) ? Math.round(statSync(cityFile).mtimeMs) : null,
    asnDate: existsSync(asnFile) ? Math.round(statSync(asnFile).mtimeMs) : null,
    checkedAt: meta.checkedAt ?? null,
    error: meta.error ?? null,
    reason: meta.reason ?? null,
    attempts: meta.attempts ?? 0,
    nextAt: meta.nextAt ?? null,
    // 进度每秒写一次；超过 1 分钟没更新说明下载的进程没了，不再显示「下载中」。
    downloading: meta.downloading && Date.now() - meta.downloading.at < 60e3 ? meta.downloading : null,
  };
};

export const fmtAt = (t) => new Date(t).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
export const fmtMB = (n) => (n / 1048576).toFixed(1);

/** 系统页「出口位置」一格里写的 IP 库说法。两种不能混：从来没成功过 / 有旧库。 */
export function geoDbNote(geo, { paused = false } = {}) {
  if (geo.downloading) {
    const d = geo.downloading;
    return `正在下载位置库（${d.name}）：${fmtMB(d.received)}${d.total ? ` / ${fmtMB(d.total)}` : ""} MB${d.total ? `（${Math.floor((d.received / d.total) * 100)}%）` : ""}`;
  }
  const next = geo.nextAt ? `，下次 ${fmtAt(geo.nextAt)}` : "";
  if (!geo.hasCity) {
    const effect = paused ? "" : "出口位置先写「查不到」，不会因为位置暂停发布。";
    if (!geo.error) return `位置库还没下载下来，发布机联网后会自动下载。${effect}`;
    return `位置库还没下载下来：${geo.reason ?? geo.error}，已试 ${geo.attempts} 次${next}。${effect}`;
  }
  if (geo.error) return `这次更新位置库没成功：${geo.reason ?? geo.error}，已试 ${geo.attempts} 次${next}；继续用 ${fmtAt(geo.cityDate).split(" ")[0]} 的库。`;
  return null;
}

const activeAccounts = (groupId = null) => store.listAccounts({ groupId }).filter((a) => !a.removed_at);
const HOLD_UNKNOWN_NOTE = "这次没查到位置，先继续暂停。查到当前位置后才能确认用新位置。";
const knownCountry = (line) => Boolean(line?.countryCode && !line.error);

/**
 * 纯判断：每个账号现在的状态。
 *   · 没有基线 → adopt（第一次见到就把当时的国家当平时的位置）
 *   · 线路国家查不到（没库 / 探测失败）→ 沿用暂停记录，写原因
 *   · 国家不同 → 暂停
 */
export function judge({ accounts, state, baselines, waits = {}, holds = {} }) {
  const byKey = new Map((state?.lines ?? []).map((l) => [l.key, l]));
  return accounts.map((a) => {
    const key = lineOf(a.platform);
    const line = byKey.get(key) ?? null;
    const base = baselines[a.id] ?? null;
    const now = line?.countryCode ?? null;
    let status = "ok";
    let note = null;
    if (!state) {
      status = "unknown";
      note = "还没有探测过出口位置";
    } else if (!line || line.error) {
      status = "unknown";
      note = line?.error ?? "这条线路还没探测过";
    } else if (!now) {
      status = "unknown";
      note = "查不到出口国家";
    } else if (!base) {
      status = "adopt";
    } else if (base.country !== now) {
      status = "paused";
    }
    const locationUnknown = status === "unknown";
    const hold = holds[a.id];
    if (locationUnknown && hold) {
      status = "paused";
      note = HOLD_UNKNOWN_NOTE;
    }
    const current = line && !line.error ? { country: now, countryName: line.country, city: line.city, ip: line.ip } : null;
    const lastKnown = knownCountry(line) ? { country: now, countryName: line.country, city: line.city } : hold?.lastKnown ?? null;
    return {
      accountId: a.id,
      platform: a.platform,
      handle: a.handle,
      line: key,
      status,
      paused: status === "paused",
      waiting: status === "paused" && waits[a.id] != null,
      baseline: base ? { country: base.country, countryName: base.countryName ?? base.country, city: base.city ?? null, at: base.at } : null,
      baselineSource: base?.source ?? null,
      now: current,
      locationUnknown,
      lastKnown,
      note,
    };
  });
}

function egressHolds() {
  return store.initializeEgressHolds(() => {
    const rows = judge({ accounts: activeAccounts(), state: store.getEgress(), baselines: store.getEgressBaselines() });
    return Object.fromEntries(rows.filter((r) => r.paused).map((r) => [r.accountId, probeHold(r)]));
  });
}

function probeHold(row, previous) {
  const current = row.now?.country ?? null;
  const baseline = row.baseline?.country ?? null;
  const unchanged = previous && current !== null &&
    current === (previous.current === undefined ? previous.lastKnown?.country : previous.current) &&
    (previous.baseline === undefined || baseline === previous.baseline);
  return {
    lastKnown: row.lastKnown, current, baseline,
    revision: unchanged ? (previous.revision ?? "legacy") : randomUUID(),
  };
}

/** 队列和取样只看尚未解除的暂停。 */
export const pausedAccountIds = () => Object.keys(egressHolds());

/** 在同一个写事务中记探测、基线、暂停和事件。 */
function applyProbe(result, { holds, sequence, logins = new Map() }) {
  const previous = store.getEgress();
  const stale = sequence != null && previous?.sequence != null
    ? sequence <= previous.sequence
    : result.at < previous?.at;
  const before = new Set(Object.keys(holds));
  if (stale) {
    return { paused: [...before], resumed: [], adopted: [], loginBaselines: new Map(), stale: true };
  }
  const accounts = activeAccounts();
  const baselines = store.getEgressBaselines();
  const waits = store.getEgressWaits();
  const loginBaselines = new Map();
  for (const account of accounts) {
    if (!logins.has(account.id)) continue;
    const baseline = recordLoginBaseline(account, result, logins.get(account.id), holds, baselines, waits);
    if (baseline) loginBaselines.set(account.id, baseline);
  }
  const adopted = [];
  for (const row of judge({ accounts, state: result, baselines, holds })) {
    if (row.status !== "adopt") continue;
    // 兜底：这个账号没有登录时记下的位置（功能上线前登录的、或登录那一刻探测失败），先用这次探测的国家，标明来源。
    baselines[row.accountId] = { country: row.now.country, countryName: row.now.countryName, city: row.now.city, at: result.at, source: "first_probe" };
    adopted.push(row.accountId);
  }
  if (loginBaselines.size || adopted.length) store.setEgressBaselines(baselines);
  store.setEgress(sequence == null ? result : { ...result, sequence });
  const rows = judge({ accounts, state: result, baselines, waits, holds });
  const paused = rows.filter((r) => r.paused);
  const restored = rows.filter((r) => before.has(r.accountId) && !r.locationUnknown && r.now.country === r.baseline?.country);
  for (const r of restored) delete waits[r.accountId];
  if (loginBaselines.size || restored.length) store.setEgressWaits(waits);
  store.setEgressHolds(Object.fromEntries(paused.map((r) => [r.accountId, probeHold(r, holds[r.accountId])])));

  const probeKey = sequence ?? result.at;
  for (const r of paused.filter((p) => !before.has(p.accountId))) {
    emit({
      type: "egress.moved",
      severity: "warn",
      payload: { accountId: r.accountId, platform: r.platform, from: r.baseline, to: r.now, message: `出口位置变了：${r.baseline.countryName} → ${r.now.countryName}，这个账号先暂停自动发布` },
      dedupeKey: `egress.moved:${r.accountId}:${r.baseline.country}->${r.now.country}:${result.at}:${probeKey}`,
    });
  }
  for (const r of restored) {
    emit({
      type: "egress.restored",
      severity: "info",
      payload: { accountId: r.accountId, platform: r.platform, message: "出口位置回到平时的国家，已恢复自动发布" },
      dedupeKey: `egress.restored:${r.accountId}:${result.at}:${probeKey}`,
    });
  }
  for (const line of result.lines.filter((l) => l.error)) {
    emit({
      type: "egress.probe_failed",
      severity: "warn",
      payload: { line: line.key, code: line.code, message: line.error },
      dedupeKey: `egress.probe_failed:${line.key}:${line.code}:${Math.floor(result.at / 36e5)}`,
    });
  }
  return { paused: paused.map((r) => r.accountId), resumed: restored.map((r) => r.accountId), adopted, loginBaselines };
}

const probeListeners = new Set();

function commitProbe(result, { sequence, logins } = {}) {
  const outcome = store.withEgressWrite(() => applyProbe(result, { holds: egressHolds(), sequence, logins }));
  if (!outcome.stale) for (const listener of probeListeners) listener(result.at);
  return outcome;
}

export function recordProbe(result, { sequence } = {}) {
  const { paused, resumed, adopted } = commitProbe(result, { sequence });
  return { paused, resumed, adopted };
}

function recordLoginBaseline(account, result, at, holds, baselines, waits) {
  const accountId = account.id;
  const line = result.lines.find((l) => l.key === lineOf(account.platform));
  if (knownCountry(line)) {
    if (holds[accountId]) return null;
    const baseline = { country: line.countryCode, countryName: line.country, city: line.city, at, source: "login" };
    baselines[accountId] = baseline;
    delete waits[accountId];
    emit({
      type: "egress.login_baseline",
      severity: "info",
      payload: { accountId, platform: account.platform, country: baseline.country, message: `登录成功：以 ${baseline.countryName} 作为这个账号平时的位置` },
      dedupeKey: `egress.login_baseline:${accountId}:${at}`,
    });
    return baseline;
  }
  emit({
    type: "egress.probe_failed",
    severity: "warn",
    payload: { line: "login", accountId, platform: account.platform, code: line?.code ?? "egress_no_geo", message: line?.error ?? "登录成功但查不到出口国家，没有更新这个账号平时的位置" },
    dedupeKey: `egress.login_baseline_skipped:${accountId}:${at}`,
  });
  return null;
}

/** 暂停状态以探测写库时为准。已暂停账号的登录探测按普通探测判断。 */
export async function recordLogin(accountId, { at = Date.now(), ...options } = {}) {
  const account = store.getAccount(accountId);
  if (!account || account.removed_at) return { baseline: null };
  const { loginBaselines } = await runProbe(options, [accountId, at]);
  return { baseline: loginBaselines.get(accountId) ?? null };
}

let deviceProbe = null;

// Timer, login and manual commands share an in-progress device probe.
function runProbe(options, login = null) {
  const shared = Object.keys(options).length === 0;
  if (shared && deviceProbe) {
    if (login) deviceProbe.logins.set(...login);
    return deviceProbe.promise;
  }
  egressHolds();
  const sequence = store.nextEgressProbeSequence();
  const logins = new Map(login ? [login] : []);
  const startedAt = Date.now();
  const promise = probeEgress({ now: startedAt, ...options })
    .then((result) => ({ result, ...commitProbe(result, { sequence, logins }) }))
    .finally(() => { if (shared) deviceProbe = null; });
  if (shared) deviceProbe = { logins, promise, startedAt };
  return promise;
}

/** 探测一次并记下来。 */
export async function probeNow(options = {}) {
  const { result, paused, resumed, adopted } = await runProbe(options);
  return { result, paused, resumed, adopted };
}

function confirmationFor(snapshot, rows, { groupId, accountId = null, line = null }) {
  if (!rows.length || rows.some((r) => r.locationUnknown)) return null;
  const targets = rows.map((r) => [
    r.accountId, r.baseline.country, r.now.country, snapshot.holds[r.accountId]?.revision ?? "legacy",
  ]).sort(([a], [b]) => a.localeCompare(b));
  const membership = accountId ? [] : Object.entries(snapshot.membership).filter(([key]) => {
    const [group, platform] = JSON.parse(key);
    return group === groupId && (!line || lineOf(platform) === line);
  }).sort(([a], [b]) => a.localeCompare(b));
  const digest = createHash("sha256").update(JSON.stringify([groupId, accountId, line, targets, membership])).digest("base64url");
  return `eg1_${digest}`;
}

function pausedRows(rows, { accountId = null, line = null }) {
  return rows.filter((r) => (!accountId || r.accountId === accountId) && (!line || r.line === line));
}

function locationNotices(snapshot, paused, groupId) {
  const place = (side) => placeText(side && { ...side, country: side.countryName || side.country });
  return LINES.flatMap(({ key: line }) => {
    const rows = pausedRows(paused, { line });
    if (!rows.length) return [];
    const domestic = line === "cn";
    const unknown = rows.some((r) => r.locationUnknown);
    const last = rows.find((r) => r.lastKnown)?.lastKnown;
    const current = unknown
      ? `现在查不到${last ? `，上次在${place(last)}` : ""}`
      : `${domestic ? "这台电脑现在的" : "现在的"}网络位置在${place(rows[0].now)}`;
    const usual = new Set(rows.map((r) => place(r.baseline)));
    const accountPlaces = usual.size > 1 ? rows.map((r) => ({
      platform: r.platform, handle: r.handle, place: place(r.baseline),
    })) : [];
    return [{
      line,
      title: `${domestic ? "国内" : "海外"}平台先停发：${current}${usual.size === 1 ? `，平时在${[...usual][0]}` : ""}`,
      detail: (domestic ? "如果开着 VPN 或代理，关掉就行。" : "如果换了代理线路，切回原来的线路就行。") +
        "发布机会每分钟检查一次，确认位置恢复后自动接着发，已确认的稿不会丢。",
      reason: unknown ? HOLD_UNKNOWN_NOTE : null,
      accountPlaces,
      confirmationCode: confirmationFor(snapshot, rows, { groupId, line }),
      consequence: unknown ? null : `以后把${place(rows[0].now)}当作这 ${rows.length} 个账号平时的位置，并恢复发布。如果其实开着代理，平台会看到账号突然换了国家，有被处罚的风险。`,
    }];
  });
}

/** 页面和 CLI 读的一份：线路、IP 库状态、每个账号的判断、暂停数。 */
export function view({ groupId = null, accountId = null, line = null } = {}) {
  egressHolds();
  const snapshot = store.getEgressSnapshot();
  const { state } = snapshot;
  const geo = geoDbStatus();
  const accounts = judge({ accounts: activeAccounts(groupId), ...snapshot });
  const paused = accounts.filter((a) => a.paused);
  const confirmationTargets = pausedRows(paused, { accountId, line });
  const lines = (state?.lines ?? []).map((l) => ({ ...l, place: placeText(l) }));
  const notes = paused.some((a) => a.locationUnknown) ? [HOLD_UNKNOWN_NOTE] : [];
  const geoNote = geoDbNote(geo, { paused: paused.length > 0 });
  if (geoNote) notes.push(geoNote);
  for (const l of lines) if (l.error) notes.push(`${l.label}：${l.error}`);
  const approx = accounts.filter((a) => a.baselineSource === "first_probe").length;
  if (approx) notes.push(`${approx} 个账号平时的位置是按第一次探测定的（没有登录时的记录）。未暂停的账号重新登录时，可以记录登录时的位置。`);
  return {
    probedAt: state?.at ?? null,
    lines,
    // 两条线路的出口国家不一样：系统页两条都写；一样就只写一条。
    split: lines.length === 2 && !lines.some((l) => l.error) && lines[0].ip !== lines[1].ip,
    geoDb: geo,
    source: "国家城市：DB-IP City Lite；线路类型：IPinfo Lite。都在本机离线查，IP 不会发给任何第三方。",
    accounts,
    paused,
    pausedCount: paused.length,
    waitingCount: paused.filter((a) => a.waiting).length,
    notes,
    notices: locationNotices(snapshot, paused, groupId),
    confirmation: { code: confirmationFor(snapshot, confirmationTargets, { groupId, accountId, line }), accounts: confirmationTargets },
  };
}

// ---------------------------------------------------------------- 处理：继续用新位置 / 我去关掉代理

const targets = ({ groupId = null, accountId = null }) => {
  const rows = view({ groupId }).paused;
  return accountId ? rows.filter((r) => r.accountId === accountId) : rows;
};

/** 「继续用新位置」：把现在的国家定为这些账号平时的位置，并恢复发布。 */
export function acceptNewPlace({ groupId = null, accountId = null, line = null, confirm = false, confirmationCode = null, now = Date.now() } = {}) {
  const result = store.withEgressWrite(() => {
    const holds = egressHolds();
    const snapshot = store.getEgressSnapshot();
    const rows = pausedRows(judge({ accounts: activeAccounts(groupId), ...snapshot }).filter((r) => r.paused), { accountId, line });
    const expected = confirmationFor(snapshot, rows, { groupId, accountId, line });
    const failure = !confirmationCode
      ? ["egress_accept_confirmation_required", "继续用新位置要再确认一次。请刷新页面或重新查看待确认的位置。"]
      : confirm !== true
        ? ["egress_accept_confirmation_required", "继续用新位置要再确认一次。"]
        : rows.some((r) => r.locationUnknown)
          ? ["egress_accept_location_unknown", HOLD_UNKNOWN_NOTE]
          : expected !== confirmationCode
            ? ["egress_accept_stale", "待确认的位置或账号已变化，请重新确认。"]
            : null;
    if (failure) {
      const [code, message] = failure;
      emit({
        type: "egress.probe_failed",
        severity: "warn",
        payload: { action: "accept", code, message, accountIds: rows.map((r) => r.accountId) },
      });
      return { code, message };
    }
    const { baselines, waits } = snapshot;
    for (const r of rows) {
      baselines[r.accountId] = { country: r.now.country, countryName: r.now.countryName, city: r.now.city, at: now };
      delete waits[r.accountId];
      delete holds[r.accountId];
      emit({
        type: "egress.accepted",
        severity: "info",
        payload: { accountId: r.accountId, platform: r.platform, from: r.baseline, to: r.now, message: `接受新位置：${r.baseline?.countryName} → ${r.now.countryName}，已恢复发布` },
        dedupeKey: `egress.accepted:${r.accountId}:${now}`,
      });
    }
    store.setEgressBaselines(baselines);
    store.setEgressWaits(waits);
    store.setEgressHolds(holds);
    return { accepted: rows.map((r) => r.accountId) };
  });
  if (result.code) throw Object.assign(new Error(result.message), { code: result.code });
  for (const listener of probeListeners) listener();
  return result;
}

/** 「我去关掉代理」：不改基线，只记「等发布机复查」；探测到位置回到基线才自动恢复。 */
export function waitForRecheck({ groupId = null, accountId = null, now = Date.now() } = {}) {
  return store.withEgressWrite(() => {
    const rows = targets({ groupId, accountId });
    const waits = store.getEgressWaits();
    for (const r of rows) waits[r.accountId] = now;
    store.setEgressWaits(waits);
    return { waiting: rows.map((r) => r.accountId) };
  });
}

// ---------------------------------------------------------------- IP 库下载（每月一次）

const monthStamp = (t) => new Date(t).toISOString().slice(0, 7);

/** 官方下载地址；IPinfo 要免费令牌（config.json 的 egress.ipinfo_token），没有就只用 DB-IP。 */
export function geoSources({ now = Date.now(), config = readConfig() } = {}) {
  const token = config.egress?.ipinfo_token;
  return [
    { kind: "city", name: "DB-IP City Lite", url: `https://download.db-ip.com/free/dbip-city-lite-${monthStamp(now)}.mmdb.gz`, gz: true },
    ...(token ? [{ kind: "asn", name: "IPinfo Lite", url: `https://ipinfo.io/data/ipinfo_lite.mmdb?token=${encodeURIComponent(token)}`, gz: false }] : []),
  ];
}

/** 失败后的重试间隔：第 1 次失败等 10 分钟，第 2 次 1 小时，第 3 次起每 6 小时。 */
export const GEO_RETRY_MS = [10 * 60e3, 3600e3, 6 * 3600e3];
export const geoRetryDelay = (attempts) => GEO_RETRY_MS[Math.min(Math.max(attempts, 1), GEO_RETRY_MS.length) - 1];
/** 连续这么久一个字节都没收到才算超时（不按总时长，慢网络也能下完）。 */
export const GEO_IDLE_TIMEOUT_MS = 30e3;

/** 库该不该下载了：还在退避等待中就不下；没有库，或最近一次成功下载超过 30 天才下。 */
export function geoDbDue({ now = Date.now(), dir = geoDir() } = {}) {
  const s = geoDbStatus(dir);
  if (s.nextAt && now < s.nextAt) return false;
  if (!s.hasCity) return true;
  return now - s.cityDate >= GEO_DB_MAX_AGE_MS;
}

const patchGeoMeta = (fields) => store.setEgressGeoDb({ ...(store.getEgressGeoDb() ?? {}), ...fields });

const humanError = (err) => {
  const cause = err?.cause?.code ?? err?.cause?.message;
  return err?.message === "fetch failed" && cause ? `网络不通（${cause}）` : err.message;
};

/**
 * 边收边写临时文件（.part），不整份读进内存。已有 .part 就用 Range 接着下；服务器不认 Range（回 200）就从头下并说明。
 * 超时是「连续 idleMs 没收到数据」。返回 .part 路径；不完整就抛错，.part 留着下次续传。
 */
async function downloadPart(src, dest, { fetchImpl, idleMs, onProgress, log, retryFresh = true, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const part = `${dest}.${createHash("sha1").update(src.url).digest("hex").slice(0, 8)}.part`;
  const have = existsSync(part) ? statSync(part).size : 0;
  const ctrl = new AbortController();
  let idle = null;
  const arm = () => {
    clearTimer(idle);
    idle = setTimer(() => ctrl.abort(new Error(`连续 ${Math.round(idleMs / 1000)} 秒没有收到数据`)), idleMs);
  };
  let fd = null;
  let got = have;
  try {
    arm();
    const res = await fetchImpl(src.url, { signal: ctrl.signal, headers: have ? { Range: `bytes=${have}-` } : {} });
    if (res.status === 416 && have && retryFresh) {
      rmSync(part, { force: true });
      return await downloadPart(src, dest, { fetchImpl, idleMs, onProgress, log, retryFresh: false, setTimer, clearTimer });
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    let resumed = res.status === 206 && have > 0;
    if (have && !resumed) log(`[egress] ${src.name} 的服务器不支持断点续传，从头下载`);
    const range = /\/(\d+)\s*$/.exec(res.headers.get("content-range") ?? "");
    const len = Number(res.headers.get("content-length")) || 0;
    const total = resumed ? (range ? Number(range[1]) : len ? have + len : 0) : len;
    fd = openSync(part, resumed ? "a" : "w");
    got = resumed ? have : 0;
    onProgress(got, total);
    for await (const chunk of res.body) {
      arm();
      writeSync(fd, chunk);
      got += chunk.length;
      onProgress(got, total);
    }
    if (total && got !== total) throw new Error(`只收到 ${fmtMB(got)} / ${fmtMB(total)} MB`);
    return part;
  } catch (err) {
    if (ctrl.signal.aborted) {
      throw new Error(`${ctrl.signal.reason?.message ?? "超时"}（已收到 ${fmtMB(got)} MB，下次接着下）`);
    }
    throw err;
  } finally {
    clearTimer(idle);
    if (fd !== null) closeSync(fd);
  }
}

let inflight = null;
let geoFetch = null;
/** 测试用：把下载换成本地假下载源（不访问真实网络）。传 null 还原。 */
export const setGeoFetch = (fn) => { geoFetch = fn; };

/**
 * 下载新库。成功才替换（.part 收完 → 解压到临时文件 → 校验能打开 → 改名）；失败沿用旧库、.part 留着续传，
 * 把原因、次数、下次时间记下来。同一时刻只下载一次：已经在下载就返回正在进行的那一次。
 */
export function refreshGeoDb(opts = {}) {
  if (inflight) return inflight;
  inflight = doRefreshGeoDb(opts).finally(() => { inflight = null; });
  return inflight;
}

/** 「现在重新下载」：后台开始下载并立刻返回；已经在下载就不重复开始。 */
export function startGeoDbDownload(opts = {}) {
  const started = !inflight;
  refreshGeoDb(opts).catch((err) => (opts.log ?? (() => {}))(`[egress] IP 库更新出错：${err.message}`));
  return started;
}

export const geoDbDownloading = () => inflight !== null;

async function doRefreshGeoDb({ now = Date.now(), dir = geoDir(), fetchImpl = (...a) => (geoFetch ?? fetch)(...a), sources = geoSources({ now }), log = () => {}, idleMs = GEO_IDLE_TIMEOUT_MS, progressMs = 1000, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  mkdirSync(dir, { recursive: true });
  const errors = [];
  const reasons = [];
  const got = [];
  for (const src of sources) {
    let lastWrite = 0;
    const onProgress = (received, total) => {
      const t = Date.now();
      if (t - lastWrite < progressMs && !(total && received === total)) return;
      lastWrite = t;
      patchGeoMeta({ downloading: { name: src.name, received, total, at: t } });
    };
    const target = join(dir, GEO_FILES[src.kind]);
    let part = null;
    try {
      patchGeoMeta({ downloading: { name: src.name, received: 0, total: 0, at: Date.now() } });
      part = await downloadPart(src, target, { fetchImpl, idleMs, onProgress, log, setTimer, clearTimer });
      const tmp = `${target}.tmp`;
      if (src.gz) {
        await pipeline(createReadStream(part), createGunzip(), createWriteStream(tmp));
      } else {
        await retryFile(() => renameSync(part, tmp));
      }
      try {
        openMmdb(await readStateFile(tmp, null)); // 打不开的库不替换旧库
      } catch (err) {
        rmSync(tmp, { force: true });
        throw err;
      }
      await retryFile(() => renameSync(tmp, target));
      rmSync(part, { force: true });
      got.push(src.name);
    } catch (err) {
      // 解压或校验失败说明 .part 本身是坏的，续传没用，删掉；其余（断网、超时）留着续传。
      if (part && (err.code === "Z_DATA_ERROR" || err.code === "Z_BUF_ERROR" || /MMDB/.test(err.message) || /incorrect header|unexpected end/.test(err.message))) rmSync(part, { force: true });
      rmSync(`${target}.tmp`, { force: true });
      const reason = humanError(err);
      reasons.push(reason);
      errors.push(`${src.name} 没下载成功：${reason}`);
    }
  }
  const error = errors.length ? errors.join("；") : null;
  const prev = store.getEgressGeoDb() ?? {};
  const attempts = error ? (prev.attempts ?? 0) + 1 : 0;
  store.setEgressGeoDb({
    checkedAt: now,
    error,
    reason: reasons.length ? reasons.join("；") : null,
    attempts,
    nextAt: error ? now + geoRetryDelay(attempts) : null,
    downloading: null,
  });
  if (error) {
    emit({ type: "egress.geodb_failed", severity: "warn", payload: { code: "egress_geodb_download", message: error, attempts, nextAt: now + geoRetryDelay(attempts) }, dedupeKey: `egress.geodb_failed:${now}:${attempts}`});
    log(`[egress] ${error}`);
  }
  return { updated: got, error };
}

// ---------------------------------------------------------------- 守护进程里的时钟

/**
 * 按探测开始时间排下一次。位置库更新在独立的后台任务中进行。
 */
export function startEgressWatcher({ log = () => {}, offline = false, probe = probeNow, refresh = refreshGeoDb, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  if (offline) return () => {};
  let timer = null;
  let stopped = false;
  let probing = false;
  let refreshing = false;
  let startedAt = null;
  const schedule = (delay) => {
    if (timer !== null) clearTimer(timer);
    timer = setTimer(tick, delay);
    timer?.unref?.();
  };
  const interval = () => pausedAccountIds().length ? WAIT_PROBE_EVERY_MS : PROBE_EVERY_MS;
  const reschedule = (probeAt) => {
    if (probeAt != null && probeAt <= now()) startedAt = Math.max(startedAt ?? probeAt, probeAt);
    if (stopped || probing || startedAt === null) return;
    schedule(Math.max(0, startedAt + interval() - now()));
  };
  const tick = async () => {
    timer = null;
    if (stopped) return;
    const dueAt = startedAt === null ? now() : startedAt + interval();
    if (dueAt > now()) return schedule(dueAt - now());
    probing = true;
    startedAt = probe === probeNow && deviceProbe ? deviceProbe.startedAt : now();
    try {
      const r = await probe();
      if (r.paused?.length) log(`[egress] ${r.paused.length} 个账号暂停发布`);
      if (r.resumed?.length) log(`[egress] ${r.resumed.length} 个账号恢复发布`);
    } catch (err) {
      log(`[egress] 探测出错：${err.message}`);
    } finally {
      probing = false;
    }
    if (stopped) return;
    reschedule();
    if (!refreshing && geoDbDue({ now: now() })) {
      refreshing = true;
      Promise.resolve().then(() => refresh({ log }))
        .catch((err) => log(`[egress] IP 库更新出错：${err.message}`))
        .finally(() => { refreshing = false; });
    }
  };
  probeListeners.add(reschedule);
  schedule(2000);
  return () => {
    stopped = true;
    probeListeners.delete(reschedule);
    if (timer !== null) clearTimer(timer);
  };
}
