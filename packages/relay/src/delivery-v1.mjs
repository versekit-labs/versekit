// Relay deployments ship packages/ only. The schema test keeps this definition in
// sync with the public schemas/delivery-v1.json contract.
const object = (required, properties) => ({
  type: "object", ...(required.length ? { required } : {}), properties,
});
const label = (maxLength) => ({ type: "string", pattern: "\\S", maxLength });
const file = { $ref: "#/$defs/file" };
const copy = { $ref: "#/$defs/copy" };

export const DELIVERY_V1 = "hifabu.delivery/1";
export const CUT_TARGETS = "cut-targets";
export const CUT_COVERS = "cut-covers";
export const COPY_OVERLIMIT = "copy-overlimit";
export const PUBLISH_TIMES = "publish-times";
export const DELIVERY_FEATURES = Object.freeze([CUT_TARGETS, CUT_COVERS, COPY_OVERLIMIT, PUBLISH_TIMES]);
export const supportedDeliveryFeatures = (features) => DELIVERY_FEATURES.filter((key) => Array.isArray(features) && features.includes(key));
export const COVER_RATIOS = Object.freeze(["3:4", "4:3", "9:16", "16:9", "1:1"]);
const platformKeys = ["bilibili", "douyin", "shipinhao", "tiktok", "xiaohongshu", "youtube"];
const publishAtPattern = "^(\\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])T(?:[01]\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d(?:\\.\\d+)?)?(?:Z|[+-](?:[01]\\d|2[0-3]):[0-5]\\d)$";
export const deliverySchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://hifabu.com/schema/delivery-v1.json",
  title: "Hifabu delivery v1",
  ...object(["schema", "work", "cuts", "target", "from"], {
    schema: { const: DELIVERY_V1 },
    work: object(["key", "title"], {
      key: { type: "string", pattern: "^[^/\\\\]+/[^/\\\\]+$", maxLength: 512 },
      title: label(200),
      language: label(32),
      ai_generated: { type: "boolean" },
    }),
    cuts: {
      type: "array", minItems: 1,
      if: { minItems: 2 },
      then: { items: { required: ["title"] } },
      $comment: "Cut titles must be unique after trimming. The delivery validator checks this across items.",
      items: object(["video"], {
        title: label(200), language: label(32),
        platforms: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string", enum: platformKeys } },
        publish_at: {
          ...object([], Object.fromEntries(platformKeys.map((platform) => [platform, { type: "string", pattern: publishAtPattern }]))),
          additionalProperties: false,
        },
        video: file, cover: file,
        covers: {
          ...object([], Object.fromEntries(COVER_RATIOS.map((ratio) => [ratio, file]))),
          minProperties: 1, additionalProperties: false,
        },
        copy: object([], { default: copy, bilibili: copy, douyin: copy, shipinhao: copy, tiktok: copy, xiaohongshu: copy, youtube: copy }),
      }),
    },
    target: object(["group"], { group: label(64) }),
    from: object(["client"], { client: label(128), device: label(128) }),
  }),
  $defs: {
    file: object(["name", "sha256", "size"], {
      name: { type: "string", pattern: "^(?!\\.$)[^/\\\\\\u0000]+$", maxLength: 255 },
      sha256: { type: "string", pattern: "^[0-9a-fA-F]{64}$" },
      size: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    }),
    copy: object([], {
      title: { type: "string" }, body: { type: "string" }, tags: { type: "array", items: { type: "string" } },
    }),
  },
};
export const ACCEPTED_DELIVERY_SCHEMAS = Object.freeze([DELIVERY_V1]);
export const DELIVERY_UPGRADE = "请先更新发布机上的 Hifabu，再从制作机重新交付。";

export const isVersionedDelivery = (manifest) => manifest != null && Object.hasOwn(manifest, "schema");
export const usesCutTargets = (manifest) => manifest?.schema === DELIVERY_V1 && Array.isArray(manifest.cuts) &&
  manifest.cuts.some((cut) => cut && (Object.hasOwn(cut, "platforms") || Object.hasOwn(cut, "language")));
export const usesCutCovers = (manifest) => manifest?.schema === DELIVERY_V1 && Array.isArray(manifest.cuts) &&
  manifest.cuts.some((cut) => cut && Object.hasOwn(cut, "covers"));
export const usesPublishTimes = (manifest) => manifest?.schema === DELIVERY_V1 && Array.isArray(manifest.cuts) &&
  manifest.cuts.some((cut) => Object.keys(cut?.publish_at ?? {}).length > 0);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const problem = (code, message, hint) => Object.assign(new Error(message), { code, hint });

export function unsupportedDelivery() {
  return problem("schema_unsupported", "发布机上的 Hifabu 不支持这个交付清单版本。", DELIVERY_UPGRADE);
}

export function looksLikeLocalPath(value) {
  const text = value.trimStart();
  return /^(?:[/\\~]|[A-Za-z]:)/.test(text) || text.includes("..") || text.includes("\0");
}

// Check extension fields too. The relay stores v1 verbatim, even when an older reader ignores them.
export function assertNoLocalPaths(...values) {
  while (values.length) {
    const value = values.pop();
    if (typeof value === "string" && looksLikeLocalPath(value)) {
      throw problem("local_path_in_manifest", "交付清单含本机路径或上级目录写法，请改成期标识或文件名后重新交付。");
    }
    if (Array.isArray(value)) {
      for (const entry of value) values.push(entry);
    } else if (isObject(value)) {
      for (const [key, entry] of Object.entries(value)) values.push(key, entry);
    }
  }
}

// Unknown object properties are allowed unless the schema explicitly closes an object.
function validate(value, rule, field) {
  if (rule.$ref) rule = deliverySchema.$defs[rule.$ref.slice("#/$defs/".length)];
  const invalid = () => { throw problem("invalid_manifest", "交付清单的 " + field + " 字段格式不正确。"); };
  switch (rule.type) {
    case "object":
      if (!isObject(value)) invalid();
      if (rule.minProperties && Object.keys(value).length < rule.minProperties) invalid();
      if (rule.additionalProperties === false && Object.keys(value).some((key) => !Object.hasOwn(rule.properties, key))) invalid();
      for (const key of rule.required ?? []) {
        if (!Object.hasOwn(value, key)) throw problem("invalid_manifest", "交付清单缺少 " + field + "." + key + "。");
      }
      for (const [key, property] of Object.entries(rule.properties ?? {})) {
        if (Object.hasOwn(value, key)) validate(value[key], property, field + "." + key);
      }
      break;
    case "array":
      if (!Array.isArray(value) || value.length < (rule.minItems ?? 0)) invalid();
      value.forEach((item, i) => validate(item, rule.items, field + "[" + i + "]"));
      if (rule.uniqueItems && new Set(value).size !== value.length) invalid();
      break;
    case "string":
      if (typeof value !== "string" || (rule.maxLength != null && [...value].length > rule.maxLength) ||
          (rule.pattern && !new RegExp(rule.pattern, "u").test(value))) invalid();
      break;
    case "integer":
      if (!Number.isInteger(value) || value < rule.minimum || value > rule.maximum) invalid();
      break;
    case "boolean":
      if (typeof value !== "boolean") invalid();
      break;
  }
  if (Object.hasOwn(rule, "const") && value !== rule.const) invalid();
  if (rule.enum && !rule.enum.includes(value)) invalid();
}

function validatePublishTimes(manifest) {
  if (!Array.isArray(manifest.cuts)) return;
  for (const [index, cut] of manifest.cuts.entries()) {
    if (!isObject(cut) || !Object.hasOwn(cut, "publish_at")) continue;
    const title = cut.title ?? (manifest.cuts.length === 1 ? manifest.work?.title : null) ?? `cuts[${index}]`;
    const invalid = (platform) => problem("invalid_publish_at",
      `成片「${title}」的 ${platform} 发布时间不正确。请核对平台，并用带时区的有效 ISO 8601 日期和时间。`);
    if (!isObject(cut.publish_at)) throw invalid("publish_at");
    for (const [platform, at] of Object.entries(cut.publish_at)) {
      if (!platformKeys.includes(platform) || (Array.isArray(cut.platforms) && !cut.platforms.includes(platform))) throw invalid(platform);
      const date = typeof at === "string" && new RegExp(publishAtPattern, "u").exec(at);
      if (!date || !Number.isFinite(Date.parse(at))) throw invalid(platform);
      const [, year, month, day] = date;
      const calendar = new Date(0);
      calendar.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
      if (calendar.getUTCDate() !== Number(day)) throw invalid(platform);
    }
  }
}

export function validateDeliveryV1(manifest, { legacyTitles = false } = {}) {
  if (manifest?.schema !== DELIVERY_V1) throw unsupportedDelivery();
  validatePublishTimes(manifest);
  assertNoLocalPaths(manifest);
  validate(manifest, deliverySchema, "manifest");
  if (manifest.cuts.length < deliverySchema.properties.cuts.if.minItems ||
      (legacyTitles && !usesCutTargets(manifest))) return;
  const titles = new Set();
  for (const [i, cut] of manifest.cuts.entries()) {
    const title = cut.title?.trim();
    if (!title) throw problem("invalid_manifest", `交付清单缺少 manifest.cuts[${i}].title。多支成片各自需要标题。`);
    if (titles.has(title)) throw problem("invalid_manifest", `交付清单的 manifest.cuts[${i}].title 重复：「${title}」。`);
    titles.add(title);
  }
}

export function assertCutPlatforms(title, platforms, group, available) {
  const missing = platforms?.filter((platform) => !available.includes(platform));
  if (missing?.length) {
    throw problem("platform_not_in_group",
      `成片「${title}」指定的 ${missing.join("、")} 在「${group}」组里没有账号。组里现在有：${available.join("、") || "无平台"}。`,
      "核对去向，或在发布机补齐账号后重新交付。");
  }
}

export const deliveryFiles = (manifest) => manifest.cuts.flatMap(({ video, cover, covers }) =>
  [video, ...(cover ? [cover] : []), ...Object.values(covers ?? {})]);
export const deliveryFileKey = ({ sha256, name }) => sha256.toLowerCase() + ":" + name;
export const deliveryTitle = (manifest) => (isVersionedDelivery(manifest) ? manifest.work?.title : manifest?.title) ?? null;

/** Match the declarations to the existing transport envelope by content, independent of filenames. */
export function validateDeliveryEnvelope({ manifest, group, blobs }) {
  validateDeliveryV1(manifest, { legacyTitles: true });
  assertNoLocalPaths(group, blobs);
  const sizes = new Map(blobs.map(({ sha256, size }) => [sha256, size]));
  const files = deliveryFiles(manifest);
  if (typeof group !== "string" || manifest.target.group.trim() !== group.trim() || sizes.size !== blobs.length ||
      new Set(files.map((file) => file.sha256.toLowerCase())).size !== sizes.size ||
      files.some((file) => sizes.get(file.sha256.toLowerCase()) !== file.size)) {
    throw problem("invalid_manifest", "交付清单的目标组或文件哈希、大小与投递登记不一致。");
  }
}

/** Return only v1 copy fields understood by this reader, including at each platform level. */
export function deliveryCopy(copy, targets) {
  if (!copy) return undefined;
  const platforms = Object.keys(deliverySchema.properties.cuts.items.properties.copy.properties);
  const fields = Object.keys(deliverySchema.$defs.copy.properties);
  return Object.fromEntries(platforms.filter((platform) => Object.hasOwn(copy, platform) &&
    (!targets || platform === "default" || targets.includes(platform)))
    .map((platform) => [platform, Object.fromEntries(fields.filter((key) => Object.hasOwn(copy[platform], key))
      .map((key) => [key, copy[platform][key]]))]));
}
