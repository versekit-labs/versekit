// 沿用 douyin/_state.json，保留旧版账号记账和已记录的发布点击。
import { publishClickLedger } from "../../core/src/publish-flow.mjs";

export const { hasPublishClick, recordPublishClick, clearPublishClick } = publishClickLedger("douyin", "抖音");

export const dayKey = (t = Date.now()) => {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

/** 下一个本机零点（暂停到次日用它）。 */
export const nextLocalMidnight = (t = Date.now()) => {
  const d = new Date(t);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
};
