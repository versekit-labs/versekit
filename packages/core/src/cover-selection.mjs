import { statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { COVER_RATIOS } from "../../relay/src/delivery-v1.mjs";
import { readCoverDimensions } from "./cover-dimensions.mjs";
import { asObject, BUILTIN_COVER_SLOTS, COVER_SPECS, copyLabel } from "./plan-rules.mjs";

function ratioMatches({ width, height }, slot) {
  const [w, h] = slot.split(":").map(Number);
  return Math.abs(width * h - height * w) * 100 <= 2 * height * w;
}

export function checkCoverRatios(cuts) {
  for (const { title, covers } of cuts) {
    for (const [slot, path] of Object.entries(covers ?? {})) {
      const size = readCoverDimensions(path);
      if (size && ratioMatches(size, slot)) continue;
      const actual = size ? `实际是 ${size.width}×${size.height}` : "无法读取图片宽高（请使用 PNG、JPEG 或 WebP）";
      throw Object.assign(new Error(`成片「${title}」的 ${slot} 封面${actual}。`), { code: "cover_ratio_mismatch" });
    }
  }
}

export const coverPlatformLabel = (platform) => platform === "tiktok-api" ? "TikTok 官方接口" : copyLabel(platform);

export function coverSlots(platform, capability) {
  if (capability === true) return BUILTIN_COVER_SLOTS[platform] ?? [];
  return capability?.slots ?? [];
}

function fileInfo(path) {
  try {
    const info = statSync(path, { throwIfNoEntry: false });
    return info?.isFile() ? info : null;
  } catch {
    return null;
  }
}

/** Resolve the cards, the adapter's file paths, and delivery notices from the same choices. */
export function selectCovers({ platform, capability = { slots: BUILTIN_COVER_SLOTS[platform] ?? [] }, meta: rawMeta, overrides: rawOverrides }) {
  const meta = asObject(rawMeta);
  const overrides = asObject(rawOverrides);
  const platformFields = { ...meta[platform], ...overrides[platform] };
  const slots = coverSlots(platform, capability);
  const spec = Object.hasOwn(COVER_SPECS, platform) ? COVER_SPECS[platform] : null;
  const expected = [...new Set([...(spec?.slots ?? []), ...slots])];
  const provided = Object.keys(asObject(meta.covers));
  const label = coverPlatformLabel(platform);
  const choices = [];
  const problems = [];
  const add = (slot, code, message) => problems.push({ slot, code, message, blocksConfirm: false });
  const defaultReason = platform === "tiktok-api" ? "平台会从视频里选一帧" : `会用${label}默认封面`;
  const unsupported = (slot, reason) => {
    choices.push({ slot, source: "platform_default", reason });
    if (provided.length) add(slot, "cover_unsupported", reason);
  };

  if (!expected.length) {
    const reason = `${label}不能传封面`;
    for (const slot of provided) unsupported(slot, `${reason}，交的 ${slot} 封面用不上，${defaultReason}`);
  }

  function choose(slot) {
    const direct = slot === slots[0] ? overrides.cover ?? platformFields.cover : null;
    const channelCover = platform === "shipinhao" ? platformFields[slot === "3:4" ? "cover34" : "cover43"] : null;
    const specific = channelCover ?? direct;
    const ratio = meta.covers?.[slot];
    const candidates = [
      { source: "platform", value: specific, description: "平台稿单独指定的封面" },
      { source: "version", value: ratio, description: `${slot} 封面` },
      { source: "version", value: meta.cover, description: "通用封面", generic: true },
    ];
    const rejected = [];
    let choice;
    let useReason;
    const checked = new Set();
    for (const { source, value, description, generic } of candidates) {
      if (typeof value !== "string" || !value.trim()) continue;
      const path = resolve(value.trim());
      if (checked.has(path)) continue;
      checked.add(path);
      const info = fileInfo(path);
      if (!info) {
        rejected.push({ message: `${description}文件不在这台电脑上` });
        continue;
      }
      const size = readCoverDimensions(path);
      const { maxBytes, minWidth } = spec?.details[slot] ?? {};
      if (maxBytes && info.size > maxBytes) {
        rejected.push({ code: "cover_too_large", message: `${label}的 ${slot} 封面「${basename(path)}」实际 ${info.size} 字节，最多 ${maxBytes} 字节` });
      } else if (minWidth && size && size.width < minWidth) {
        rejected.push({ code: "cover_too_small", message: `${label}的 ${slot} 封面「${basename(path)}」实际宽 ${size.width}px，至少 ${minWidth}px` });
      } else {
        const actualRatio = size && COVER_RATIOS.find((ratio) => ratioMatches(size, ratio));
        const actual = size ? `（${actualRatio ? actualRatio + "，" : ""}${size.width}×${size.height}）` : "";
        const crop = generic && size && !ratioMatches(size, slot) ? "，比例不一致，平台可能会裁切" : "";
        useReason = `会用${description}${actual}${crop}`;
        choice = { slot, source, path, ...(crop ? { reason: useReason } : {}) };
        break;
      }
    }
    return { choice, rejected, useReason, missingRatio: provided.length > 0 && !specific && !ratio };
  }

  const selections = new Map(expected.filter((slot) => slots.includes(slot)).map((slot) => [slot, choose(slot)]));
  const primary = [...selections.values()].find(({ choice }) => choice)?.choice;
  for (const slot of expected) {
    const otherCover = primary && `${label}用 ${primary.slot} 那张，${slot} 那张暂时用不上`;
    const selection = selections.get(slot);
    if (!selection) {
      unsupported(slot, otherCover ?? `${label}的 ${slot} 封面暂时传不上去，${defaultReason}`);
      continue;
    }

    const { choice, rejected, useReason, missingRatio } = selection;
    const fallback = useReason ?? otherCover ?? defaultReason;
    for (const { code, message } of rejected) {
      if (code) add(slot, code, `${message}，${fallback}`);
    }
    if (missingRatio) {
      add(slot, "cover_missing_ratio", `${label}要 ${slot} 封面，这支没给，${fallback}`);
    }
    const reason = rejected.length ? `封面没设上：${rejected.map(({ message }) => message).join("；")}，${fallback}` : null;
    choices.push({ ...(choice ?? { slot, source: "platform_default", reason: provided.length || primary ? fallback : "没有交封面" }), ...(reason ? { reason } : {}) });
  }
  return { choices, problems, hasRatioCovers: provided.length > 0 };
}
