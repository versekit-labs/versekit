// 待确认平台稿的文案问题（结构化）：判的规则和 plan-rules.copyViolations 同一份限制表。
import { copyLengthViolations, copyLinkBlockers } from "./plan-rules.mjs";

/** TikTok 官方接口还允许人在确认时单独填写发布文案，这个字段也会提交给平台。 */
export function publishCopyLinkBlockers(platform, copy, overridesJson) {
  if (platform !== "tiktok-api") return copyLinkBlockers(platform, copy);
  let caption;
  try { caption = JSON.parse(overridesJson)?.caption; } catch { /* 旧稿的无效 JSON 不算发布文案 */ }
  return copyLinkBlockers(platform, { ...copy, caption });
}

/** 文案问题（结构化，给「问题写在行上」用）。超限与 copyViolations 读同一份限制表。 */
export function copyBlockers(platform, copy, overrides) {
  return [
    ...publishCopyLinkBlockers(platform, copy, overrides),
    ...copyLengthViolations(platform, copy).map(({ field, message, overage }) => ({
      code: "copy_too_long", field, blocksConfirm: true, message, nextStep: "改短", overage,
    })),
  ];
}

