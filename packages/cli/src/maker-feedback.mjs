import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { callFeedback, canonicalFeedbackId } from "../../cloud/src/feedback-client.mjs";
import { imageMaxBytes } from "../../cloud/src/feedback-image.mjs";

// Keep in sync with the feedback-policy-version marker on the Hifabu privacy page.
const policyVersion = "2026-12-24.1";
const privacy = "会发给 Hifabu，由 Hifabu 的人查看。Hifabu 本批不会把这些反馈材料交给 AI 模型处理。";
const accountPage = "https://hifabu.com/account/feedback";
const draftId = /^[a-f0-9-]{36}$/;
const revisionNumber = (value) => Number.isSafeInteger(value) && value > 0;
const problem = (code, message, hint) => Object.assign(new Error(message), { code, hint });
const invalid = () => problem("feedback_invalid", "请检查反馈文字、反馈号或截图参数。");
const record = (value) => value && typeof value === "object" && !Array.isArray(value);

async function readInput() {
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 64 * 1024) throw problem("feedback_too_large", "反馈太长，请保留原文并缩短后再预览。");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw invalid(); }
}

function readImage(path) {
  const windows = process.platform === "win32";
  if (typeof path !== "string" || !isAbsolute(path) || path.length > 4096 ||
      (windows && (!/^[a-z]:[\\/]/i.test(path) || path.slice(2).includes(":") || path.split(/[\\/]/).includes("..")))) throw invalid();
  const selected = path;
  path = resolve(selected);
  const name = basename(path);
  const denied = () => problem("feedback_image_rejected", `无法使用截图「${name}」。请选择可读取的本地普通图片文件。`);
  const sourceStat = () => {
    if (windows) {
      // Native realpath expands legitimate 8.3 short names. Reject links
      // and junctions component by component instead of comparing spellings.
      for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent)) {
        if (!lstatSync(parent).isDirectory()) throw denied();
      }
    } else if (realpathSync.native(selected) !== path) throw denied();
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isFile()) throw denied();
    return stat;
  };
  let fd;
  try {
    const before = sourceStat();
    if (before.size > imageMaxBytes) {
      throw problem("feedback_image_rejected", `截图「${name}」超过 4 MiB，请缩小后重新选择，也可以先提交文字。`);
    }
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const identity = (stat) => `${stat.dev}/${stat.ino}/${stat.size}/${stat.mtimeNs}/${stat.ctimeNs}`;
    const original = identity(before);
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || identity(opened) !== original || identity(sourceStat()) !== original) throw denied();
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw denied();
      offset += count;
    }
    if (identity(fstatSync(fd, { bigint: true })) !== original || identity(sourceStat()) !== original) throw denied();
    const mediaType = bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" ? "image/png" :
      bytes.subarray(0, 3).toString("hex") === "ffd8ff" ? "image/jpeg" :
      bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP" ? "image/webp" : null;
    if (!mediaType) throw problem("feedback_image_rejected", `截图「${name}」必须是 PNG、JPEG 或 WebP。`);
    const fingerprint = original + "/" + createHash("sha256").update(bytes).digest("hex");
    return { path, name, mediaType, fingerprint, bytes };
  } catch (error) {
    if (error.code === "feedback_image_rejected") throw error;
    throw denied();
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function previewOf({ draftId: id, operation, args, images, email, origin }) {
  const removal = operation === "withdraw" || operation === "erase";
  return {
    draftId: id, operation, payload: args, account: email ?? "发送时登录的 Hifabu 账号",
    destination: origin ?? "https://hifabu.com",
    images: images.map(({ path, name, mediaType }, index) => ({ position: index + 1, path, name, mediaType })),
    notice: removal
      ? operation === "withdraw" ? "撤回会删除原文和截图，不能恢复。" : "删除原文和截图后不能恢复，处理进度仍会保留。"
      : privacy,
    ...(images.length > 0 && { imageNotice: "请检查每张截图里有没有不想给人看的内容。" }),
    nextStep: "请确认这份预览后再发送。",
  };
}

export function createUserFeedback({ dataDir, cloud, readJson, saveJson, acquireLock, pluginClientName, log }) {
  const directory = join(dataDir, "user-feedback");
  const login = () => problem("feedback_login_required", "请登录 Hifabu 后再操作反馈。", "hifabu cloud login");
  const getAccess = () => {
    const access = cloud.feedbackAccess();
    if (!access) throw login();
    return access;
  };
  const draftPath = (id) => {
    if (!draftId.test(id)) throw invalid();
    return join(directory, id + ".json");
  };
  const load = (path) => {
    const draft = readJson(path);
    if (!draft) throw problem("feedback_draft_not_found", "找不到这份本机草稿，请重新预览。");
    return draft;
  };
  function savedResult({ result, identity }) {
    if (!result.displayId) return result;
    try {
      if (identity && cloud.feedbackAccess()?.identity === identity) return result;
    } catch { /* A saved receipt is still available after logout. */ }
    const { displayId, ...receipt } = result;
    return receipt;
  }
  async function locked(id, action) {
    const path = draftPath(id);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const lock = await acquireLock(path + ".lock");
    if (!lock) throw problem("feedback_busy", "这份草稿正在发送，请稍后再查看。");
    try { return await action(path, lock.beat); } finally { await lock.release(); }
  }

  async function request(access, operation, args, bytes) {
    try {
      return await callFeedback(access.origin, "feedback." + operation, args, access.authorize(), bytes);
    } catch (error) {
      if (error.code === "feedback_login_required" || error.status === 401) {
        throw problem("feedback_login_required", "Hifabu 登录已失效，请退出后重新登录再操作反馈。");
      }
      if (error.code === "offline_mode") throw problem("feedback_unreachable", error.message);
      if (error.code === "feedback_closed" || (error.status === 404 &&
          ["feedback_unreachable", "feedback_image_failed"].includes(error.code))) {
        throw problem("feedback_closed", "提问题的功能还没开放。");
      }
      if (error.status === 404 && error.code !== "feedback_not_found") {
        throw problem("feedback_service_outdated", "Hifabu 服务还未支持反馈，请稍后再试。");
      }
      throw error;
    }
  }

  return {
    async "user-feedback.preview"({ id }) {
      if (id) {
        const draft = load(draftPath(id));
        return draft.result ? savedResult(draft) : previewOf(draft);
      }
      const input = await readInput();
      if (!record(input)) throw invalid();
      const { operation = "submit", body = "", title, files = [], id: inputId, revision, round } = input;
      const replyTo = canonicalFeedbackId(inputId);
      const removal = operation === "withdraw" || operation === "erase";
      if (!["submit", "reply", "withdraw", "erase"].includes(operation) ||
          (operation !== "submit" && !replyTo) ||
          (["reply", "withdraw"].includes(operation) && !revisionNumber(revision)) ||
          (operation === "reply" && !revisionNumber(round)) || !Array.isArray(files) ||
          typeof body !== "string" || (title !== undefined && typeof title !== "string")) throw invalid();
      if (files.length > 3) throw problem("feedback_image_rejected", "每条反馈最多 3 张截图，请减少截图后再预览。");
      const text = title?.trim() ? `${title.trim()}\n\n${body}` : body;
      if ([...text].length > 4000) throw problem("feedback_too_large", "反馈最多 4000 字，请保留原文并缩短后再预览。");
      if (!removal && !text.trim() && (operation === "submit" || !files.length)) throw invalid();
      if (removal && (text || files.length)) throw invalid();
      const images = files.map((path) => {
        const { bytes, ...image } = readImage(path);
        return image;
      });
      const idForDraft = randomUUID();
      const args = removal
        ? { id: replyTo, ...(operation === "withdraw" && { revision }) }
        : {
          clientId: idForDraft, body: text, policyVersion, expectedImages: images.length,
          ...(operation === "reply" ? { id: replyTo, revision, round } :
            { environment: { pluginVersion: pluginClientName().split("/")[1], os: process.platform } }),
        };
      let access;
      try { access = cloud.feedbackAccess(); } catch { /* Allow saving a draft before repairing login. */ }
      const draft = { draftId: idForDraft, operation, args, images,
        identity: access?.identity, email: access?.email, origin: access?.origin };
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      saveJson(draftPath(idForDraft), draft);
      return previewOf(draft);
    },
    "user-feedback.cancel": ({ id }) => locked(id, (path) => {
      rmSync(path, { force: true });
      return { cancelled: true };
    }),
    "user-feedback.list": (args) => request(getAccess(), "list", args),
    "user-feedback.show": ({ id }) => {
      const canonicalId = canonicalFeedbackId(id);
      if (!canonicalId) throw invalid();
      return request(getAccess(), "show", { id: canonicalId });
    },
    "user-feedback.send": ({ id }) => locked(id, async (path, beat) => {
      const draft = load(path);
      if (draft.result) return savedResult(draft);
      const { operation, args, images } = draft;
      const received = new Set(draft.received ?? []);
      const remaining = images.flatMap((image, index) => {
        const position = index + 1;
        if (received.has(position)) return [];
        const current = (() => { try { return readImage(image.path); } catch { return null; } })();
        if (current?.fingerprint !== image.fingerprint) {
          throw problem("feedback_image_changed", `截图「${image.name}」已变化或读不到，须重新确认。`,
            draft.feedbackId ? `反馈号 ${draft.feedbackId}。可到 ${accountPage} 补传。` : "重新选择截图并预览。");
        }
        return [{ ...current, position }];
      });
      try {
        const access = getAccess();
        if (draft.identity && draft.identity !== access.identity) {
          throw problem("feedback_account_changed", "Hifabu 登录已变更，请恢复原账号或重新预览。");
        }
        draft.identity = access.identity;
        saveJson(path, draft);
        const reply = await request(access, operation, args);
        if (!reply?.id || canonicalFeedbackId(reply.id) !== reply.id) {
          throw problem("feedback_unreachable", "未能核对反馈回执，请用原草稿号重试。");
        }
        if (operation === "withdraw" || operation === "erase") {
          saveJson(path, { result: reply, identity: access.identity });
          return reply;
        }
        draft.feedbackId = reply.id;
        saveJson(path, draft);
        const missingImages = [];
        let status = reply.status ?? "received";
        for (const { name, bytes, mediaType, position } of remaining) {
          beat();
          const slot = reply.images?.find((entry) => entry.position === position);
          try {
            if (slot?.status !== "received") {
              const uploaded = await request(access, "image.upload", { id: reply.id, requestId: args.clientId,
                position, policyVersion: args.policyVersion, mediaType, ...(args.round && { round: args.round }) }, bytes);
              if (uploaded?.id !== reply.id || uploaded.position !== position || uploaded.status !== "received") {
                throw problem("feedback_image_failed", "未能核对截图回执。");
              }
              status = uploaded.status;
            }
            received.add(position);
          } catch (error) {
            const code = error.code ?? "feedback_image_failed";
            log(`[user-feedback] ${code}`);
            missingImages.push({ name, position, code, message: error.message });
          }
        }
        const nextStep = `运行 hifabu user-feedback show ${reply.id}，或到 ${accountPage} 查看进度。`;
        const result = { id: reply.id, ...(reply.displayId && { displayId: reply.displayId }), status, nextStep, missingImages,
          ...(missingImages.length && { draftId: id, retry: `用原草稿号 ${id} 重试缺失截图，或到「我的反馈」补传。` }) };
        saveJson(path, missingImages.length ? { ...draft, received: [...received] } : { result, identity: access.identity });
        return result;
      } catch (error) {
        const next = error.code === "feedback_closed" ? "开放后可以使用原草稿号。" : "内容不变时用原草稿号重试。";
        const hint = [error.hint, Number.isFinite(error.retryAt) ? `${new Date(error.retryAt).toISOString()} 后可重试。` : "",
          `本机草稿仍在（${id}）。${next}`].filter(Boolean).join(" ");
        throw problem(error.code ?? "feedback_unreachable", error.message, hint);
      }
    }),
  };
}
