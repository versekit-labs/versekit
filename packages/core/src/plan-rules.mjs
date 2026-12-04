import { extname, resolve } from "node:path";
import { COVER_RATIOS } from "../../relay/src/delivery-v1.mjs";

// 作品清单和文案规则。完整版和制作机都在读取素材或写入之前运行这些校验。
const invalidPlan = (message) => { throw new Error(message); };

export const requireString = (value, field, { max = 500 } = {}) => {
  if (typeof value !== "string" || !value.trim()) invalidPlan(`${field} 不能为空`);
  if (value.length > max) invalidPlan(`${field} 太长（最多 ${max} 字）`);
  return value.trim();
};

/**
 * 清单的校验与规整：只看清单本身，不碰库、不看文件在不在。work.add 入库前用它，
 * 制作机 `vk work push` 上传前也用它。支持接收超限文案的发布机会保留原文，在确认时处理。
 */
export function checkWorkPlan({ title, source = null, cuts }, { onCopyViolation, deliveryV1 = false, allowCopyOverlimit = false } = {}) {
  const t = requireString(title, "作品标题", { max: 200 });
  if (!Array.isArray(cuts) || !cuts.length) invalidPlan("至少要有一支成片");
  const seenCuts = new Set();
  const copyOptions = { deliveryV1, allowCopyOverlimit };
  const plan = cuts.map((c, i) => {
    const cutTitle = requireString(c?.title ?? (cuts.length === 1 ? t : ""), `第 ${i + 1} 支成片的标题`, { max: 200 });
    if (seenCuts.has(cutTitle)) invalidPlan(`成片标题重复：${cutTitle}（同一个作品里成片标题不能重名）`);
    seenCuts.add(cutTitle);
    const versions = Array.isArray(c?.versions) ? c.versions : [];
    if (!versions.length) invalidPlan(`成片「${cutTitle}」至少要有一个语言版本`);
    const seenLang = new Set();
    const cutCopy = normaliseCopy(c?.copy, "成片「" + cutTitle + "」的文案", onCopyViolation && ((violation) => onCopyViolation({ ...violation, cut: cutTitle })), copyOptions);
    return {
      title: cutTitle,
      versions: versions.map((v) => {
        const language = requireString(v?.language ?? "", `成片「${cutTitle}」的语言`, { max: 32 });
        if (seenLang.has(language)) invalidPlan(`成片「${cutTitle}」的语言重复：${language}`);
        seenLang.add(language);
        const where = `成片「${cutTitle}」${language} 版本`;
        const copy = mergeCopy(cutCopy, normaliseCopy(v?.copy, `${where}的文案`, onCopyViolation && ((violation) => onCopyViolation({ ...violation, cut: cutTitle, language })), copyOptions));
        const cover = normaliseCover(v, c, where);
        const covers = deliveryV1 ? normaliseCutCovers(c?.covers, where) : null;
        const meta0 = copy ? { ...(v?.meta ?? {}), copy } : v?.meta ?? null;
        const meta = cover || covers ? { ...(meta0 ?? {}), ...(cover ? { cover } : {}), ...(covers ? { covers } : {}) } : meta0;
        return { language, asset: requireString(v?.asset ?? "", `${where}的素材路径`, { max: 4096 }), meta };
      }),
    };
  });
  const src = source == null ? plan[0].versions[0].asset : requireString(source, "来源", { max: 4096 });
  const sourceKey = resolve(src);
  return { t, plan, sourceKey };
}

const COVER_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif"]);

function normaliseCutCovers(raw, where) {
  if (raw === undefined) return null;
  const entries = raw && typeof raw === "object" && !Array.isArray(raw) ? Object.entries(raw) : [];
  if (!entries.length) invalidPlan(`${where}的 covers 至少要有一张封面`);
  return Object.fromEntries(entries.map(([slot, value]) => {
    if (!COVER_RATIOS.includes(slot)) invalidPlan(`${where}的封面比例 ${slot} 不支持`);
    const path = normaliseCover({ cover: value }, null, where);
    if (!path) invalidPlan(`${where}的 ${slot} 封面缺少图片路径`);
    return [slot, path];
  }));
}

/** 清单里的 cover：图片路径（成片级打底、版本级覆盖）。没写是 null，写了就必须是图片。 */
function normaliseCover(v, c, where) {
  const raw = v?.cover ?? c?.cover;
  if (raw == null || raw === "") return null;
  const path = requireString(raw, `${where}的封面路径`, { max: 4096 });
  if (!COVER_EXTS.has(extname(path).toLowerCase())) invalidPlan(`${where}的封面要是图片（jpg / png / webp / gif）：${path}`);
  return path;
}

const coverSize = (width, height, limits = {}) => ({ width, height, ...limits });
const coverSpec = (ratios, details = {}) => ({ slots: ratios, details, verified: false });

export const COVER_SPECS = Object.freeze({
  bilibili: coverSpec(["4:3", "16:9"], { "4:3": coverSize(1200, 900), "16:9": coverSize(1280, 720) }),
  douyin: coverSpec(["9:16", "3:4"], { "9:16": coverSize(1080, 1920) }),
  xiaohongshu: coverSpec(["3:4"], { "3:4": coverSize(1080, 1440) }),
  shipinhao: coverSpec(["3:4"]),
  youtube: coverSpec(["16:9"], { "16:9": coverSize(1280, 720, {
    maxBytes: 2 * 1024 ** 2, minWidth: 640, formats: ["jpeg", "png", "gif"],
  }) }),
  tiktok: coverSpec(["9:16"], { "9:16": coverSize(1080, 1920) }),
  "tiktok-api": coverSpec([]),
});

// The maker does not load adapters. Built-in adapters and the maker share these declarations.
export const BUILTIN_COVER_SLOTS = Object.freeze({
  bilibili: ["4:3"],
  douyin: ["9:16"],
  xiaohongshu: ["3:4"],
  shipinhao: ["3:4", "4:3"],
  youtube: ["16:9"],
  tiktok: ["9:16"],
  "tiktok-api": [],
});

// ------------------------------------------------------------------ 平台文案（ACC-v2-copy-01）
//
// 各平台的标题、正文、话题在入库时由 Claude 写好、随清单交来；versekit 不接 LLM。
// 限制只在这张表里写一次：入库、生成平台稿、`vk doctor` 都读它。超限一律拒绝并指出平台与字段，
// 不悄悄截断。长度按字符（码点）算。
//   title / body / tags:{max,each}  分开计
//   combined                        标题 + 正文 + 话题（带 #）合计
//   verified:false                  查不到官方数字：不校验，只在 `vk doctor` 里列出
export const COPY_LIMITS = Object.freeze({
  bilibili: { label: "B站", title: 80, body: 2000, tags: { max: 10, each: 20 } },
  xiaohongshu: { label: "小红书", title: 20, body: 1000, tags: { max: 10 } },
  douyin: { label: "抖音", combined: 1000 },
  tiktok: { label: "TikTok", combined: 2200 },
  youtube: { label: "YouTube", title: 100, body: 5000 },
});

const COPY_ALIASES = { "tiktok-api": "tiktok", xhs: "xiaohongshu", bili: "bilibili" };
export const copyPlatformOf = (platform) => Object.hasOwn(COPY_ALIASES, platform) ? COPY_ALIASES[platform] : String(platform);

export const COPY_LINK_POLICY = Object.freeze({
  bilibili: false,
  xiaohongshu: false,
  douyin: false,
  shipinhao: false,
  tiktok: false,
  "tiktok-api": false,
  gongzhonghao: false,
  youtube: true,
  web: true,
});

const COPY_FIELDS = { title: "标题", body: "正文", tags: "话题" };
const LINK_FIELDS = { ...COPY_FIELDS, caption: "发布文案" };
export const PUBLISHED_EDIT_FIELDS = { ...COPY_FIELDS, cover: "封面" };
export const copyFieldLabel = (field) => PUBLISHED_EDIT_FIELDS[field] ?? LINK_FIELDS[field] ?? field;
const COPY_LABELS = { shipinhao: "视频号", gongzhonghao: "公众号", web: "官网" };
export const copyLabel = (platform) => {
  const key = copyPlatformOf(platform);
  return COPY_LIMITS[key]?.label ?? (Object.hasOwn(COPY_LABELS, key) ? COPY_LABELS[key] : key);
};

const LINK_PREFIX = /^(?:https?:\/\/|www\.)/i;
const LINK_TEXT = /(?:https?:\/\/|www\.)[^\s<>"'`()[\]{}，。！？；：、（）【】《》“”‘’]*|(?<![a-z\d-])(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+(?:com|net|org|ai|io|cn|co|app|dev|me|tv|ly|gg|xyz|info)(?![a-z\d-]|\.[a-z\d-])/gi;

const trimLink = (link) => {
  const prefix = LINK_PREFIX.exec(link)?.[0] ?? "";
  return prefix + link.slice(prefix.length).replace(/[.?!;:,]+$/, "");
};

/** 文案里命中的链接，按字段汇报。发布机和制作机使用同一规则。 */
export function copyLinkBlockers(platform, copy) {
  if (COPY_LINK_POLICY[copyPlatformOf(platform)] === true) return [];
  const { title, body, tags, caption } = copy ?? {};
  const label = copyLabel(platform);
  const out = [];
  for (const [field, values] of Object.entries({ title: [title], body: [body], tags: tags ?? [], caption: [caption] })) {
    const matches = [...new Set(values.flatMap((value) => String(value ?? "").match(LINK_TEXT) ?? []).map(trimLink))];
    if (!matches.length) continue;
    out.push({
      code: "copy_has_link", field, matches, blocksConfirm: true,
      message: `${label}不能放链接，只有 YouTube 可以（${LINK_FIELDS[field]}：${matches.join("、")}）`,
      nextStep: "删掉链接",
    });
  }
  return out;
}

/** 只有写了平台专属文案、且有字段确实取了通用文案时才提示。 */
export function copyFallbackWarning(copy, platform) {
  const own = copy?.[copyPlatformOf(platform)];
  if (!own) return null;
  const fallback = copy.default ?? {};
  const hasText = (entry, field) => field === "tags" ? Array.isArray(entry.tags) && entry.tags.length : typeof entry[field] === "string" && entry[field].trim();
  const fields = Object.keys(COPY_FIELDS).filter((field) => !hasText(own, field) && hasText(fallback, field));
  if (!fields.length) return null;
  const bodyPreview = fields.includes("body") ? [...fallback.body].slice(0, 30).join("") : null;
  const preview = bodyPreview ? `（通用正文前 30 字：${bodyPreview}）` : "";
  return {
    code: "copy_fallback", platform, fields, blocksConfirm: false, ...(bodyPreview ? { bodyPreview } : {}),
    message: `${copyLabel(platform)}的${fields.map((field) => COPY_FIELDS[field]).join("、")}用了通用文案${preview}`,
  };
}

/** 表里标了「未核实」的平台（不校验）。 */
export const unverifiedCopyPlatforms = () => Object.entries(COPY_LIMITS).filter(([, l]) => l.verified === false).map(([k]) => k);

const chars = (text) => [...String(text ?? "")].length;
const tagText = (tags) => (tags ?? []).map((t) => `#${t}`).join(" ");

/** 一份文案的结构校验与整理：{ title?, body?, tags? }。空的字段不保留。 */
function normaliseEntry(raw, where) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalidPlan(`${where}：文案必须是 { title, body, tags } 对象`);
  const out = {};
  for (const key of Object.keys(raw)) {
    if (!["title", "body", "tags"].includes(key)) invalidPlan(`${where}：文案里没有「${key}」这个字段（只有 title / body / tags）`);
  }
  for (const key of ["title", "body"]) {
    if (raw[key] == null) continue;
    if (typeof raw[key] !== "string") invalidPlan(`${where}：${key} 必须是字符串`);
    if (raw[key].trim()) out[key] = raw[key].trim();
  }
  if (raw.tags != null) {
    if (!Array.isArray(raw.tags) || raw.tags.some((t) => typeof t !== "string")) invalidPlan(`${where}：tags 必须是字符串数组（不带 #）`);
    const tags = raw.tags.map((t) => t.trim().replace(/^#+/, "")).filter(Boolean);
    if (tags.length) out.tags = tags;
  }
  return out;
}

/** 文案超限的字数、平台稿提示及清单校验提示。未核实的平台不校验。 */
export function copyLengthViolations(platform, copy) {
  const limit = COPY_LIMITS[copyPlatformOf(platform)];
  if (!limit || limit.verified === false) return [];
  const bad = [];
  const { title = "", body = "", tags = [] } = copy ?? {};
  const add = (field, label, actual, max, unit, message, reason) => {
    bad.push({ field, message, reason, overage: { platform, label, actual, limit: max, unit } });
  };
  for (const [field, actual, max, unit] of [["title", chars(title), limit.title, "字"], ["body", chars(body), limit.body, "字"], ["tags", tags.length, limit.tags?.max, "个"]]) {
    if (max == null || actual <= max) continue;
    const label = COPY_FIELDS[field];
    add(field, label, actual, max, unit, `${label} ${actual} ${unit}，${limit.label}最多 ${max} ${unit}`,
      `${limit.label} ${label}最多 ${max} ${unit}，现在是 ${actual} ${unit}`);
  }
  if (limit.tags?.each != null) {
    const long = tags.filter((t) => chars(t) > limit.tags.each);
    if (long.length) {
      const longest = long.reduce((max, tag) => Math.max(max, chars(tag)), 0);
      add("tags", "最长话题", longest, limit.tags.each, "字",
        `话题「${long.join("、")}」超过 ${limit.tags.each} 字，${limit.label}每个话题最多 ${limit.tags.each} 字，最长 ${longest} 字`,
        `${limit.label} 每个话题最多 ${limit.tags.each} 字，超限的有：${long.join("、")}`);
    }
  }
  if (limit.combined != null) {
    const topics = tagText(tags);
    const total = chars([title, body, topics].filter(Boolean).join("\n"));
    if (total > limit.combined) {
      const field = chars(title) > limit.combined ? "title" : chars(topics) > limit.combined ? "tags" : body ? "body" : "title";
      add(field, "文案", total, limit.combined, "字", `标题、正文、话题合计 ${total} 字，${limit.label}最多 ${limit.combined} 字`,
        `${limit.label} 文案（标题、正文、话题合计）最多 ${limit.combined} 字，现在是 ${total} 字`);
    }
  }
  return bad;
}

/** 这份文案放进某平台超限吗？返回人话数组（空 = 合规）。 */
export const copyViolations = (platform, copy) => copyLengthViolations(platform, copy).map(({ reason }) => reason);

/**
 * 清单里的 `copy` → { default?: {...}, <platform>: {...} }。
 * 写法二选一或并用：`{ title, body, tags }` 是不分平台的默认文案；`{ bilibili: {...}, xiaohongshu: {...} }`
 * 是按平台写；也可以显式写 `default`。平台名写错（表里没有）直接拒绝，免得文案悄悄落空。
 * 平台文案在这里就按平台限制校验；默认文案要到生成平台稿、知道发哪个平台时才能判（plan.apply）。
 */
export function normaliseCopy(raw, where, onViolation, { deliveryV1 = false, allowCopyOverlimit = false } = {}) {
  if (raw == null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) invalidPlan(`${where}：copy 必须是对象`);
  const out = {};
  const direct = {};
  for (const [key, value] of Object.entries(raw)) {
    if (["title", "body", "tags"].includes(key)) direct[key] = value;
    else if (key === "default") out.default = normaliseEntry(value, `${where} 的默认文案`);
    else {
      const platform = copyPlatformOf(key);
      if (deliveryV1 && platform === "shipinhao") {
        out[platform] = normaliseEntry(value, where + " 的视频号文案");
        continue;
      }
      if (!COPY_LIMITS[platform]) invalidPlan(`${where}：不认识的平台「${key}」（可选：${Object.keys(COPY_LIMITS).join(" / ")}；不分平台的默认文案直接写 title / body / tags）`);
      const entry = normaliseEntry(value, `${where} 的 ${COPY_LIMITS[platform].label} 文案`);
      const bad = allowCopyOverlimit ? [] : copyLengthViolations(platform, entry);
      if (bad.length) {
        const reason = bad.map((b) => b.reason).join("；");
        if (!onViolation) invalidPlan(`${where}：${reason}（超限不会自动截断，请改短后重新入库）`);
        onViolation({ platform, reason, overages: bad.map((b) => b.overage) });
      }
      out[platform] = entry;
    }
  }
  if (Object.keys(direct).length) out.default = { ...normaliseEntry(direct, `${where} 的默认文案`), ...(out.default ?? {}) };
  return Object.keys(out).length ? out : null;
}

/** 成片级文案打底、语言版本级文案按平台覆盖。 */
const mergeCopy = (base, over) => {
  if (!base) return over ?? null;
  if (!over) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = { ...(base[k] ?? {}), ...v };
  return out;
};

/** 这个平台、这份文案表里该用哪一条：逐字段，平台专属盖住默认。 */
export const copyFor = (copy, platform) => ({ ...(copy?.default ?? {}), ...(copy?.[copyPlatformOf(platform)] ?? {}) });

export const asObject = (json) => {
  if (!json) return {};
  if (typeof json === "object") return json;
  try {
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
};

export const nonEmpty = (value) => (typeof value === "string" && value.trim() ? value : null);

export const textList = (v) => (Array.isArray(v) ? v.filter((t) => typeof t === "string" && t.trim()).map((t) => t.trim()) : null);

/** 等人拍板的状态，包括「这支先不发」之后还能再确认的。 */
export const CONFIRMABLE_STATES = ["pending_confirm", "skipped"];

/** 兼容旧版退回待确认时仍留着发布快照的平台稿。 */
export function effectiveOverrides(overrides, state) {
  const ov = asObject(overrides);
  if (!CONFIRMABLE_STATES.includes(state) || !Object.hasOwn(ov, "relayPublishedV1")) return ov;
  const { relayPublishedV1: _snapshot, ...live } = ov;
  return live;
}

/**
 * 一条平台稿「现在点确认，实际会发出去」的标题、正文、话题（ACC-v2-plan-03 / ACC-v2-copy-03）。
 *
 * 通用文案存在语言版本上（meta.copy.default），平台稿只存「单独写的」字段，逐字段覆盖（ACC-v3-edit-01）。
 * 取值链：人改过的（overrides 顶层的 title/body/tags）> 入库时给这个平台单独写的（overrides.copy）>
 * 语言版本的通用文案（meta.copy.default）> 语言版本 meta > 作品 meta（旧的 publish.create 把正文/话题放在这里）>
 * 成片标题 > 作品标题。正文、话题没有就是空，不编造。生效文案只在这一处算，发布、卡片、页面都读它。
 * 平台自己的限制仍在适配器里判；这里给的是页面、卡片、适配器共用的那一个值。
 */
export function effectiveCopy({ overrides, state, versionMeta, workMeta, cutTitle = null, workTitle = null }) {
  const ov = effectiveOverrides(overrides, state);
  if (ov.relayPublishedV1) {
    const { title, body, tags } = ov.relayPublishedV1;
    return { title, body, tags };
  }
  const oc = ov.copy && typeof ov.copy === "object" ? ov.copy : {};
  const vm = asObject(versionMeta);
  const vd = vm.copy && typeof vm.copy.default === "object" && vm.copy.default ? vm.copy.default : {};
  const wm = asObject(workMeta);
  const pick = (...vals) => vals.find((v) => nonEmpty(v)) ?? null;
  return {
    title: pick(ov.title, oc.title, vd.title, vm.title, wm.title, cutTitle, workTitle) ?? "",
    // 人亲手清空的正文（空字符串）也算数：不回退到入库时写的正文。
    body: typeof ov.body === "string" ? ov.body : pick(ov.body, ov.desc, oc.body, vd.body, vm.body, vm.description, wm.body, wm.description) ?? "",
    tags: textList(ov.tags) ?? textList(oc.tags) ?? textList(vd.tags) ?? textList(vm.tags) ?? textList(wm.tags) ?? [],
  };
}

/** 文案逐字段比较，封面由调用方解析为文件身份。 */
export function changedPublishedFields(before, after, coverIdentity) {
  return Object.keys(PUBLISHED_EDIT_FIELDS).filter((field) => field === "cover"
    ? coverIdentity(before.cover) !== coverIdentity(after.cover)
    : JSON.stringify(before[field]) !== JSON.stringify(after[field]));
}

export const confirmBlockMessage = (count) => count > 0
  ? `能交，但有 ${count} 条到了发布机也确认不了，先改再交更省事。` : "";
