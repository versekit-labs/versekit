// 待确认平台稿的文案问题（结构化）：判的规则和 plan-rules.copyViolations 同一份限制表。
import { COPY_LIMITS, copyPlatformOf } from "./plan-rules.mjs";

const chars = (text) => [...String(text ?? "")].length;
const tagText = (tags) => (tags ?? []).map((t) => `#${t}`).join(" ");

/**
 * 超限问题（结构化，给「问题写在行上」用）：每项 { code: "copy_too_long", field, message, nextStep }。
 * message 带具体数字，如「标题 25 字，小红书最多 20 字」。判的规则和 copyViolations 同一份限制表。
 */
export function copyBlockers(platform, copy) {
  const limit = COPY_LIMITS[copyPlatformOf(platform)];
  if (!limit || limit.verified === false) return [];
  const { title = "", body = "", tags = [] } = copy ?? {};
  const out = [];
  const add = (field, message) => out.push({ code: "copy_too_long", field, message, nextStep: "改短" });
  if (limit.title != null && chars(title) > limit.title) add("title", `标题 ${chars(title)} 字，${limit.label}最多 ${limit.title} 字`);
  if (limit.body != null && chars(body) > limit.body) add("body", `正文 ${chars(body)} 字，${limit.label}最多 ${limit.body} 字`);
  if (limit.tags?.max != null && tags.length > limit.tags.max) add("tags", `话题 ${tags.length} 个，${limit.label}最多 ${limit.tags.max} 个`);
  if (limit.tags?.each != null) {
    const long = tags.filter((t) => chars(t) > limit.tags.each);
    if (long.length) add("tags", `话题「${long.join("、")}」超过 ${limit.tags.each} 字，${limit.label}每个话题最多 ${limit.tags.each} 字`);
  }
  if (limit.combined != null) {
    const total = chars([title, body, tagText(tags)].filter(Boolean).join("\n"));
    if (total > limit.combined) add(body ? "body" : "title", `标题、正文、话题合计 ${total} 字，${limit.label}最多 ${limit.combined} 字`);
  }
  return out;
}

