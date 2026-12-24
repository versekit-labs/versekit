import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const dayMs = 86_400_000;
const entries = Object.freeze({
  login_started: ["login.started", "已开始 Google 登录。"],
  login_succeeded: ["login.succeeded", "Google 登录成功。"],
  logout_succeeded: ["logout.succeeded", "已退出 Hifabu 账号。"],
  origin_forbidden: ["request.rejected", "请求来源与 Hifabu 账号服务不符。"],
  request_invalid: ["request.rejected", "登录请求格式有误，请重新登录。"],
  session_required: ["request.rejected", "请先登录 Hifabu 账号。"],
  google_cancelled: ["login.cancelled", "你取消了 Google 登录，可以再试一次。"],
  google_state_invalid: ["login.failed", "这次 Google 登录已失效，请重新登录。"],
  google_identity_invalid: ["login.failed", "无法确认 Google 登录身份，请重新登录。"],
  google_email_unverified: ["login.failed", "这个 Google 邮箱还没有验证。请验证邮箱后再登录。"],
  google_unavailable: ["login.failed", "暂时无法完成 Google 登录，请重试。"],
  device_link_started: ["device.link.started", "机器正在等待允许接入。"],
  device_linked: ["device.link.allowed", "机器已接入。"],
  device_link_denied: ["device.link.denied", "这次机器接入已被拒绝。"],
  device_link_expired: ["device.link.expired", "这次接入过期了。请在那台电脑上重新登录 Hifabu。"],
  device_link_invalid: ["device.link.failed", "机器接入请求格式有误，请重试。"],
  device_link_busy: ["device.link.failed", "当前接入请求过多，请稍后重试。"],
  device_inactive: ["device.refresh.failed", "这台机器已经退出或接入已失效，请重新登录 Hifabu。"],
  device_inbox_invalid: ["device.inbox.failed", "收件登记格式有误，请在发布机检查收件状态。"],
  device_inbox_role_required: ["device.inbox.failed", "这台机器的接入角色无法执行该收件操作。"],
  device_inbox_registered: ["device.inbox.registered", "已更新发布机收件信息。"],
  device_not_found: ["device.revoke.failed", "找不到这台机器。"],
  device_revoke_credential_invalid: ["device.revoke.failed", "无法核对这台机器的刷新凭据。"],
  device_revoked: ["device.revoked", "机器已退出。"],
  device_signing_unavailable: ["device.request.failed", "Hifabu 暂时无法接入机器，请稍后重试。"],
  owner_required: ["account.admin.denied", "只有 Hifabu 所有者可以访问管理页。"],
  account_request_invalid: ["account.request.failed", "请求格式有误，请检查传片状态、容量或确认邮箱。"],
  account_not_found: ["account.request.failed", "找不到这个 Hifabu 账号。"],
  relay_grant_updated: ["relay.grant.updated", "已更新传片设置。"],
  relay_usage_unavailable: ["relay.usage.failed", "暂时查不到传片用量，请稍后刷新。"],
  delete_confirmation_invalid: ["account.delete.failed", "请输入此账号的完整邮箱以确认删除。"],
  account_delete_in_progress: ["account.delete.busy", "这个账号正在删除，请稍后重试。"],
  account_relay_busy: ["account.delete.failed", "这个账号正在传片，请稍后重试删除。"],
  account_relay_unavailable: ["account.relay_cleanup.pending", "传片服务未确认删除，已列入旧传片服务器待清理名单。"],
  account_sample_cleanup_failed: ["account.delete.failed", "暂时无法清理这个账号的样本，请在样本库恢复后重试删除。"],
  account_feedback_cleanup_failed: ["account.delete.failed", "暂时无法清理这个账号的反馈，账号删除尚未完成。服务会继续重试。"],
  feedback_unavailable: ["feedback.store.failed", "暂时无法访问反馈库，请检查反馈数据库和截图目录。"],
  feedback_cleanup_failed: ["feedback.cleanup.failed", "反馈材料清理失败，将继续重试，请检查反馈数据库和截图目录。"],
  feedback_closed: ["feedback.request.rejected", "反馈功能还没开放。"],
  feedback_login_required: ["feedback.request.rejected", "请重新登录 Hifabu 后再操作反馈。"],
  forbidden: ["feedback.request.rejected", "当前身份无权执行此反馈操作。"],
  feedback_not_found: ["feedback.request.rejected", "找不到这条反馈。"],
  feedback_state_conflict: ["feedback.write.failed", "此操作与当前反馈进度不符，请刷新后重试。"],
  feedback_evidence_required: ["feedback.write.failed", "请补齐反馈进度所需的信息。"],
  feedback_too_large: ["feedback.write.failed", "反馈请求太大，请缩短文字后重试。"],
  feedback_invalid: ["feedback.write.failed", "反馈材料格式有误或文字太长。"],
  feedback_conflict: ["feedback.write.failed", "此请求号已用于其他材料，请换一个请求号。"],
  feedback_gone: ["feedback.write.failed", "反馈材料已清除，请用新请求号提交新的反馈。"],
  feedback_rate_limited: ["feedback.write.limited", "反馈发送太频繁，请稍后再试。"],
  feedback_full: ["feedback.write.limited", "反馈已达容量上限，请稍后再试。"],
  feedback_image_rejected: ["feedback.write.failed", "截图格式或大小超出限制。请修正后补传这一张。"],
  feedback_image_failed: ["feedback.write.failed", "暂时无法保存截图，请稍后补传。"],
  feedback_progress_conflict: ["feedback.write.failed", "反馈进度已变化，请刷新后重试。"],
  account_deletions_unavailable: ["account.deletions.failed", "无法读取或保存账号删除记录，请检查账号服务数据目录后重试。"],
  relay_cleanup_not_found: ["account.relay_cleanup.failed", "找不到这个账号的删除记录。"],
  relay_cleanup_marked: ["account.relay_cleanup.marked", "已标记旧传片服务器上的账号清理完成。"],
  account_deleted: ["account.deleted", "已删除 Hifabu 账号数据。"],
  device_role_required: ["stats.request.failed", "这台机器的接入角色无法执行该数据操作。"],
  stats_request_invalid: ["stats.request.failed", "作品数据请求格式有误。"],
  stats_record_invalid: ["stats.request.failed", "有一条作品数据包含不支持的字段或值。"],
  stats_too_large: ["stats.request.failed", "作品数据请求过大，请分批上传。"],
  stats_rate_limited: ["stats.request.limited", "作品数据请求过于频繁，请稍后再试。"],
  stats_cleanup_failed: ["stats.cleanup.failed", "过期作品数据清理失败，请检查数据目录。"],
  backup_status_unavailable: ["backup.status.failed", "无法读取上次备份时间，请检查备份目录权限。"],
  internal_error: ["request.failed", "Hifabu 账号服务暂时无法处理请求，请重试。"],
});
const successfulEvents = new Set([
  "login.started", "login.succeeded", "logout.succeeded", "device.link.started", "device.link.allowed", "device.revoked",
  "device.inbox.registered", "relay.grant.updated", "account.deleted", "account.relay_cleanup.marked",
]);

const dateStamp = (timestamp) => new Date(timestamp).toISOString().slice(0, 10);

export const activityMessage = (code) =>
  (Object.hasOwn(entries, code) ? entries[code] : entries.internal_error)[1];

export function createActivityLog({ directory, retentionDays = 30, clock = Date.now }) {
  if (!Number.isInteger(retentionDays) || retentionDays < 0 || retentionDays > 30) {
    throw new Error("Hifabu 日志保留期必须在 0 到 30 天之间。");
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  let timer;

  function prune(now) {
    const cutoff = dateStamp(now - (retentionDays - 1) * dayMs);
    for (const name of readdirSync(directory)) {
      if (/^activity-\d{4}-\d{2}-\d{2}\.ndjson$/.test(name) && (!retentionDays || name.slice(9, 19) < cutoff)) {
        unlinkSync(join(directory, name));
      }
    }
  }

  let prunedOn;
  function pruneToday(now) {
    prune(now);
    prunedOn = dateStamp(now);
  }

  function schedulePrune() {
    const now = clock();
    timer = setTimeout(() => {
      try {
        pruneToday(clock());
      } catch {
        console.error("Hifabu 日志清理失败，请检查日志目录。");
      }
      schedulePrune();
    }, dayMs - now % dayMs).unref();
  }

  pruneToday(clock());
  schedulePrune();

  return {
    record(code) {
      if (!retentionDays) return;
      const key = Object.hasOwn(entries, code) ? code : "internal_error";
      const [event, message] = entries[key];
      const now = clock();
      const date = dateStamp(now);
      try {
        if (date !== prunedOn) pruneToday(now);
        const entry = { at: new Date(now).toISOString(), event, message };
        if (!successfulEvents.has(event)) entry.error_code = key;
        appendFileSync(join(directory, `activity-${date}.ndjson`), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      } catch {
        console.error("Hifabu 日志写入失败，请检查日志目录。");
      }
    },
    close() {
      clearTimeout(timer);
    },
  };
}
