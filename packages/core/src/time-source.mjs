// 平台稿的时间是谁定的（ACC-user-time-01）。页面、飞书卡片、命令行和交付进度都读这一份判断。
//   system   系统排的建议时间，没有人定过
//   delivery 交片时指定的
//   user     人在 Hifabu 里选的

export const TIME_SOURCES = ["system", "delivery", "user"];

/** 旧版程序写进来的行没有来源：还带着交片指定时间就是交片时指定的，否则没有证据，算系统排的。 */
export const timeSourceOf = (row) => row.time_source ?? (row.requested_at != null ? "delivery" : "system");

/** 还等着人确认、又没有人定过时间：不对外写「几点发」，确认前要先选时间。已确认的稿不受来源影响。 */
export const timeUnset = (row) => ["pending_confirm", "skipped"].includes(row.state) && timeSourceOf(row) === "system";

const parse = (json) => {
  try {
    return JSON.parse(json) ?? {};
  } catch {
    return {};
  }
};

/**
 * 这次改期撤销的是哪一次：每条稿各自的上一次改期都是同一次，整组从那次改到的时间回到那次之前的时间，
 * 版本紧接着，中间没有别的修改。撤销总是整组的，只改回其中一条不算。对不上返回 null。
 * 边界：旧版事件没写是不是撤销。人在日历上主动改回一模一样的原时刻，记录和撤销相同，也按撤销算、
 * 回到原来的来源——没有证据就不说是人选的，最多请人再选一次。在改内容里（publish.edited）改回原时间的算人选的。
 */
function undoneMove(moved, latest) {
  const last = latest.get(moved[0]?.publishId);
  return last && moved.length === last.moved.length && moved.every((m) => {
    const before = last.moved.find((x) => x.publishId === m.publishId);
    return latest.get(m.publishId) === last && before && before.to === m.from && before.from === m.to && m.rev === before.rev + 1;
  }) ? last : null;
}

/**
 * 旧稿补来源：按发生顺序看每条稿的有效操作，以最后一次为准。只认实际改动了时间的人工操作；
 * 改文案、系统顺延、时间恰好相等都不算；记录里没写是哪条稿的，没有证据，也不算。只填空着的行，所以重复执行不会覆盖已有来源；
 * 除了来源这一列什么都不改。
 */
export function backfillTimeSource(conn) {
  if (!conn.prepare("SELECT 1 FROM publish WHERE time_source IS NULL LIMIT 1").get()) return;
  conn.exec("BEGIN IMMEDIATE");
  try {
    const chosen = new Set();
    const latest = new Map(); // 平台稿 → 它自己上一次 publish.reschedule：那次移动的稿，和其中当时已经由人选过的
    for (const event of conn.prepare(
      "SELECT type, publish_id, payload_json FROM event WHERE type IN ('publish.edited', 'schedule.moved') ORDER BY rowid",
    ).iterate()) {
      const payload = parse(event.payload_json);
      if (event.type === "publish.edited") {
        const at = payload.changes?.at;
        if (event.publish_id && at && at.to != null && at.from !== at.to) chosen.add(event.publish_id);
      } else if (Array.isArray(payload.result?.moved)) {
        const moved = payload.result.moved.filter((m) => m.publishId && m.from !== m.to);
        const undone = undoneMove(moved, latest);
        const move = { moved, before: new Set(moved.map((m) => m.publishId).filter((id) => chosen.has(id))) };
        for (const { publishId } of moved) {
          if (undone && !undone.before.has(publishId)) chosen.delete(publishId);
          else chosen.add(publishId);
          if (undone) latest.delete(publishId);
          else latest.set(publishId, move);
        }
      } else if (Array.isArray(payload.publishIds) && payload.to != null && payload.from !== payload.to) {
        for (const id of payload.publishIds) chosen.add(id);
      }
    }
    const save = conn.prepare("UPDATE publish SET time_source = ? WHERE id = ? AND time_source IS NULL");
    for (const row of conn.prepare("SELECT id, requested_at FROM publish WHERE time_source IS NULL").all()) {
      save.run(chosen.has(row.id) ? "user" : timeSourceOf(row), row.id);
    }
    conn.exec("COMMIT");
  } catch (err) {
    conn.exec("ROLLBACK");
    throw err;
  }
}
