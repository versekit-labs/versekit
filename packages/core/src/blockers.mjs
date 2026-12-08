// 待确认平台稿的文案问题（结构化）：判的规则和 plan-rules.copyViolations 同一份限制表。
import { copyLengthViolations } from "./plan-rules.mjs";

/** 文案问题（结构化，给「问题写在行上」用）。超限与 copyViolations 读同一份限制表。 */
export function copyBlockers(platform, copy) {
  return copyLengthViolations(platform, copy).map(({ field, message, overage }) => ({
    code: "copy_too_long", field, blocksConfirm: true, message, nextStep: "改短", overage,
  }));
}

