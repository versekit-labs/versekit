// 待确认平台稿的文案问题（结构化）：判的规则和 plan-rules.copyViolations 同一份限制表。
import { COPY_LIMITS, copyLinkBlockers, copyPlatformOf } from "./plan-rules.mjs";

const chars = (text) => [...String(text ?? "")].length;
const tagText = (tags) => (tags ?? []).map((t) => `#${t}`).join(" ");

/** TikTok 官方接口还允许人在确认时单独填写发布文案，这个字段也会提交给平台。 */
export function publishCopyLinkBlockers(platform, copy, overridesJson) {
  if (platform !== "tiktok-api") return copyLinkBlockers(platform, copy);
  let caption;
  try { caption = JSON.parse(overridesJson)?.caption; } catch { /* 旧稿的无效 JSON 不算发布文案 */ }
  return copyLinkBlockers(platform, { ...copy, caption });
}

/** 文案问题（结构化，给「问题写在行上」用）。超限与 copyViolations 读同一份限制表。 */
export function copyBlockers(platform, copy, overrides) {
  const out = publishCopyLinkBlockers(platform, copy, overrides);
  const limit = COPY_LIMITS[copyPlatformOf(platform)];
  if (!limit || limit.verified === false) return out;
  const { title = "", body = "", tags = [] } = copy ?? {};
  const add = (field, message) => out.push({ code: "copy_too_long", field, blocksConfirm: true, message, nextStep: "改短" });
  if (limit.title != null && chars(title) > limit.title) add("title", `标题 ${chars(title)} 字，${limit.label}最多 ${limit.title} 字`);
  if (limit.body != null && chars(body) > limit.body) add("body", `正文 ${chars(body)} 字，${limit.label}最多 ${limit.body} 字`);
  if (limit.tags?.max != null && tags.length > limit.tags.max) add("tags", `话题 ${tags.length} 个，${limit.label}最多 ${limit.tags.max} 个`);
  if (limit.tags?.each != null) {
    const long = tags.filter((t) => chars(t) > limit.tags.each);
    if (long.length) add("tags", `话题「${long.join("、")}」超过 ${limit.tags.each} 字，${limit.label}每个话题最多 ${limit.tags.each} 字`);
  }
  if (limit.combined != null) {
    const total = chars([title, body, tagText(tags)].filter(Boolean).join("\n"));
    if (total > limit.combined) {
      const field = chars(title) > limit.combined ? "title"
        : chars(tagText(tags)) > limit.combined ? "tags"
          : body ? "body" : "title";
      add(field, `标题、正文、话题合计 ${total} 字，${limit.label}最多 ${limit.combined} 字`);
    }
  }
  return out;
}

