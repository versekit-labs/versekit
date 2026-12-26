// 测试夹具：像人一样看着给出的时间确认（ACC-user-time-02）。系统排的稿带上建议时间和核对标记，其余照旧。
import { confirmChoice } from "../src/store.mjs";

export function shownArgs({ cutId, publishId, blocked }) {
  const { seen, choice } = confirmChoice({ cutId, publishId, blocked });
  return { ...(cutId ? { cutId } : { publishId }), ...(choice?.at != null ? { at: choice.at, seen } : {}) };
}
