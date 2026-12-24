// 小红书适配器：没有面向创作者的发布 API，所以在账号自己的 Chrome 里驱动
// creator.xiaohongshu.com：上传视频 → 填标题/正文 → 话题 → 发布；采集走数据看板接口。
//
// ported from trustbridge/videos/factory/publishers/xiaohongshu.mjs（生产验证过的 254 行）。
// 按 ADR-0001 只搬流程与踩坑知识，契约与数据来源重写：账号、封面、文案、期号全部剥掉，
// 标题/正文/话题来自 work.meta；适配器不写库。
//
// 这个平台最脆的三处（保留原因）：
//   1. 正文编辑器是 tiptap，必须确认焦点在 .tiptap 上，否则标题会填进正文；
//   2. 话题必须从编辑器的「话题面板」选，纯文本 #tag 不会变成可点话题；
//   3. 发布按钮是 <xhs-publish-btn> 的 closed shadow root，页面 JS 看不见，要走 CDP 穿透点击。

import { cancelQrLogin, loginQr, qrLoginStatus, takeQrVerification, QR_LOGIN } from "./login.mjs";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { emit, newId, open } from "../../core/src/index.mjs";
import { BUILTIN_COVER_SLOTS } from "../../core/src/plan-rules.mjs";
import { AdapterError } from "../../core/src/errors.mjs";
import { resolvePublishAsset, resolvePublishCopy, copyRowFields, waitForVideoUpload } from "../../core/src/publish-flow.mjs";
import { assetSetOf } from "../../core/src/asset-kind.mjs";
import { planImageNote, publishImageNote, noteIdFromPublishResponse } from "./image-note.mjs";

export { noteIdFromPublishResponse };
import { openAccount, closeAccount, closeLoginWindow, hasLiveBrowser, browserReady, evidencePath, sleep } from "../../driver-browser/src/index.mjs";
import { createWebList, listTimestamp, listPageState, RISK_TEXT, CODE_PROMPT } from "../../driver-browser/src/web-list.mjs";
import { XHS_VERIFICATION_TIMEOUT } from "../../core/src/events.mjs";
import { setTimeout as pause } from "node:timers/promises";

const CREATE = "https://creator.xiaohongshu.com/publish/publish?source=official";
const LOGIN = "https://creator.xiaohongshu.com/login";
const DATA = "https://creator.xiaohongshu.com/statistics/data-analysis";
const API = "/api/galaxy/creator/datacenter/note";
const CHECK_URL = "https://creator.xiaohongshu.com/publish/publish";
const LOGIN_DETAIL = "小红书未登录：在账号自己的 Chrome 里打开创作服务平台，用手机号收验证码登录一次，然后重试";
const MAX_TITLE = 20;
const MAX_BODY = 1000;
const MAX_TAGS = 10;
const openCreatorTab = (options, open = openAccount) => open({ ...options, network: "direct", platformLabel: "小红书" });

// 标题、正文、话题由 core 按平台稿解析后传入（ACC-v2-copy-03），这里不再 JOIN work 表。
function load(publishId, copy = resolvePublishCopy(publishId)) {
  const base = open()
    .prepare(
      `SELECT p.*, a.platform, a.handle, a.id AS account_id
         FROM publish p
         JOIN account a ON a.id = p.account_id
        WHERE p.id = ?`,
    )
    .get(publishId);
  const row = base ? { ...base, ...copyRowFields(copy) } : base;
  if (!row) throw new AdapterError("unknown", `找不到发布：${publishId}`);
  if (row.platform !== "xiaohongshu") throw new AdapterError("unknown", `账号 ${row.account_id} 不是小红书`);
  return row;
}

const requireId = (publishId) => {
  if (typeof publishId !== "string" || !publishId.trim()) throw new AdapterError("unknown", "publishId 必须是非空字符串");
  return publishId;
};

// 发布接口（笔记提交）与笔记管理列表接口。平台改版时只需要改这两个正则。
const PUBLISH_API = /\/web_api\/sns\/v\d+\/note(\?|$)|\/api\/galaxy\/[^?]*note\/(post|publish)/;
const NOTE_LIST_API = /\/api\/galaxy\/[^?]*note\/user\/posted/;
const NOTE_MANAGER = "https://creator.xiaohongshu.com/new/note-manager";
const CREATOR_ORIGIN = new URL(CREATE).origin;
const VERIFY_BUDGET = 10 * 60e3;
const RESPONSE_BUDGET = 120e3;
const VERIFY_RESPONSE_GRACE = 30e3;

function publishButtonReady(requireForm = false) {
  if (requireForm && location.pathname !== "/publish/publish") return false;
  const button = document.querySelector("xhs-publish-btn");
  if (requireForm && (!button?.getClientRects().length || button.getAttribute("aria-disabled") === "true")) return false;
  return button?.getAttribute("submit-loading") === "false" && button.getAttribute("submit-disabled") === "false";
}

function publishSuccessPage() {
  if (location.pathname.includes("/publish/success")) return true;
  if (!document.querySelector('input[placeholder*="标题"], [contenteditable="true"], textarea')) {
    return /发布成功/.test(document.body?.innerText ?? "");
  }
  return [...document.querySelectorAll("h1, [role=alert], [role=dialog]")]
    .some((node) => node.getClientRects().length && !node.closest("[contenteditable], .tiptap") && /发布成功/.test(node.innerText));
}

/** 笔记管理列表里按标题 + 时间找刚发的那条（早于点击时间的同名旧笔记不算）。 */
const postedNotes = (body) => body?.data?.notes ?? body?.data?.note_infos;

export function findPostedNote(bodies, title, sinceMs, { strict = false } = {}) {
  const matches = new Set();
  for (const body of bodies) {
    const notes = postedNotes(body) ?? [];
    for (const n of notes) {
      if (text(n.display_title ?? n.title) !== title) continue;
      const raw = n.post_time ?? n.time ?? n.create_time ?? n.publish_time;
      if (strict && (raw == null || !Number.isFinite(Number(raw)) || !Number.isFinite(sinceMs))) continue;
      if (raw != null) {
        const t = Number(raw);
        const ms = t < 1e12 ? t * 1000 : t;
        if (Number.isFinite(ms) && ms < sinceMs - (strict ? 0 : 5 * 60e3)) continue;
      }
      const id = n.id ?? n.note_id;
      if (!id) continue;
      if (!strict) return String(id);
      matches.add(String(id));
    }
  }
  return matches.size === 1 ? matches.values().next().value : null;
}

const text = (v) => (v == null ? "" : String(v).trim());

function metaOf(row) {
  if (!row.meta_json) return {};
  try {
    const parsed = JSON.parse(row.meta_json);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function overridesOf(row) {
  if (!row.overrides_json) return {};
  try {
    const parsed = JSON.parse(row.overrides_json);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** 标题/正文/话题的纯逻辑：超限就明确失败，不做静默截断。 */
export function planNote(row) {
  const meta = metaOf(row);
  // 确认前改过的标题（publish.edit，ACC-v2-confirm-04）存在这条平台稿的 overrides 里，优先于作品标题。
  const overrides = overridesOf(row);
  const title = text(overrides.title ?? meta.title ?? row.work_title);
  const body = text(meta.body) || title;
  const tags = Array.isArray(meta.tags) ? meta.tags.map(text).filter(Boolean) : [];

  if (!title) throw new AdapterError("asset_invalid", "小红书标题为空");
  if ([...title].length > MAX_TITLE) {
    throw new AdapterError("asset_invalid", `小红书标题超过 ${MAX_TITLE} 字（现在是 ${[...title].length} 字）：换一个更短的标题`);
  }
  if (body.length > MAX_BODY) throw new AdapterError("asset_invalid", `小红书正文超过 ${MAX_BODY} 字（现在是 ${body.length} 字）`);
  if (tags.length > MAX_TAGS) throw new AdapterError("asset_invalid", `小红书话题最多 ${MAX_TAGS} 个`);
  const cover = text(overrides.cover ?? overrides.xiaohongshu?.cover ?? meta.xiaohongshu?.cover ?? meta.cover) || null;
  return { title, body, tags, ...(cover ? { cover } : {}) };
}

const at = (tab, find) =>
  tab.eval(`(() => {
    const e = (${find})(document);
    if (!e) return null;
    e.scrollIntoView({ block: 'center', behavior: 'instant' });
    const r = e.getBoundingClientRect();
    return [r.x + r.width / 2, r.y + r.height / 2];
  })()`);

async function clickOn(tab, find, what) {
  const p = await at(tab, find);
  if (!p) throw new AdapterError("flaky_ui", `小红书发表页上找不到「${what}」，页面可能改版了`);
  await tab.click(p);
  await sleep(600);
}

const COVER_EDIT = ["编辑封面", "Edit cover"];
const COVER_SAVE = ["完成", "Done"];
const COVER_CANCEL = ["取消", "关闭", "Cancel", "Close"];
const coverArea = "(R) => R.querySelector('.cover-plugin-preview')";
const coverThumbnail = "(R) => R.querySelector('.cover-plugin-preview .default')";
const coverDialog = `(R) => {
  const isDialog = (e) => e.getClientRects().length &&
    !(e.getAttribute('aria-label') ?? '').includes('引导') && !/guide|popover/i.test(e.getAttribute('class') ?? '');
  const main = [...R.querySelectorAll('.main-cover-editor-modal')].find(isDialog);
  if (main) return main;
  const isEditor = (e) => isDialog(e) && /封面|cover/i.test(e.innerText ?? '') && e.querySelector('button, input[type=file]');
  return [...R.querySelectorAll('[role=dialog]')].find(isEditor) ?? [...R.querySelectorAll('[class*=modal], [class*=dialog]')].find(isEditor);
}`;
const coverControl = (labels, root = "(R) => R", selector = "button, label, [role=button], div, span") => `(R) => [...((${root})(R)?.querySelectorAll(${JSON.stringify(selector)}) ?? [])].reverse()
  .find((e) => {
    if (!e.getClientRects().length || e.disabled || e.getAttribute('aria-disabled') === 'true' ||
      !${JSON.stringify(labels)}.includes((e.innerText || e.getAttribute('aria-label') || e.value || '').trim())) return false;
    const { visibility, opacity } = getComputedStyle(e);
    return visibility === 'visible' && opacity !== '0';
  })`;
const COVER_INPUT = `(${coverDialog})(document)?.querySelector('input[type=file][accept*=image]')`;
const COVER_PREVIEW = `(${coverPreviewSource})((${coverThumbnail})(document))`;
const COVER_CLOSED = `!(${coverDialog})(document)`;
const COVER_DOM_LIMIT = 8192;
const COVER_DOM = `(${coverDialog})(document)?.outerHTML.slice(0, ${COVER_DOM_LIMIT}) ?? ''`;
const coverDialogDom = (tab) => tab.eval(COVER_DOM).catch(() => "");
const COVER_VIDEO_SIZE = `(() => {
  const dialog = (${coverDialog})(document);
  const video = [...document.querySelectorAll('video')].find((e) => e.videoWidth && e.videoHeight);
  if (video) return [video.videoWidth, video.videoHeight];
  // Before upload, the largest loaded image in the editor is a video frame.
  const frame = [...(dialog?.querySelectorAll('img:not(.uploaded-thumbnail)') ?? [])]
    .filter((img) => img.naturalWidth && img.naturalHeight && img.getClientRects().length)
    .sort((a, b) => b.naturalWidth * b.naturalHeight - a.naturalWidth * a.naturalHeight)[0];
  return frame ? [frame.naturalWidth, frame.naturalHeight] : null;
})()`;

// Compare decoded pixels so a resized or re-encoded upload can still match. The
// aspect ratio alone can't distinguish the upload from a portrait video frame.
function coverSample(image) {
  const width = image?.naturalWidth ?? image?.width;
  const height = image?.naturalHeight ?? image?.height;
  if (!width || !height) return null;
  // Average each region so its color stays stable when the platform scales the image.
  const blockSize = 8;
  const size = 16 * blockSize;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const context = canvas.getContext("2d");
  try {
    context.imageSmoothingQuality = "high";
    context.drawImage(image, 0, 0, size, size);
    const { data } = context.getImageData(0, 0, size, size);
    const pixels = [];
    for (let y = 0; y < size; y += blockSize) {
      for (let x = 0; x < size; x += blockSize) {
        const sums = [0, 0, 0, 0];
        for (let row = y; row < y + blockSize; row++) {
          for (let col = x; col < x + blockSize; col++) {
            const offset = (row * size + col) * 4;
            for (let channel = 0; channel < 4; channel++) sums[channel] += data[offset + channel];
          }
        }
        pixels.push(...sums.map((sum) => Math.round(sum / blockSize ** 2)));
      }
    }
    return { ratio: width / height, pixels };
  } catch {
    return null; // An unfinished or cross-origin preview may not expose its pixels.
  }
}

function sameCover(actual, expected) {
  if (!actual || Math.abs(actual.ratio / expected.ratio - 1) > 0.02) return false;
  let total = 0;
  for (const [index, pixel] of actual.pixels.entries()) {
    const difference = Math.abs(pixel - expected.pixels[index]);
    if (difference > 32) return false;
    total += difference;
  }
  return total <= 4 * actual.pixels.length;
}

function coverPreviewSource(thumbnail) {
  return thumbnail ? getComputedStyle(thumbnail).backgroundImage.match(/^url\("(.+)"\)$/)?.[1] ?? "" : "";
}

async function loadCoverImage(source) {
  const image = new Image();
  image.crossOrigin = "anonymous";
  image.src = source;
  // Bound each decode so a slow image request cannot stall the polling deadline.
  let timer;
  try {
    return await Promise.race([
      image.decode().then(() => image, () => null),
      new Promise((resolve) => { timer = setTimeout(resolve, 1500, null); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function confirmVideoCover(tab, sampleMatch, rememberDialog, now) {
  const save = coverControl(COVER_SAVE, "(R) => R", "button, [role=button], input[type=button], input[type=submit]");
  const ready = `(() => {
    const dialog = (${coverDialog})(document);
    if (!dialog) return { closed: true };
    const button = (${save})(dialog);
    if (!button || getComputedStyle(button).pointerEvents === 'none') return null;
    button.scrollIntoView({ block: 'center', behavior: 'instant' });
    const { x, y, width, height } = button.getBoundingClientRect();
    const point = [x + width / 2, y + height / 2];
    if (!width || !height || !button.contains(document.elementFromPoint(...point))) return null;
    const image = [...dialog.querySelectorAll('img')].find(${sampleMatch});
    return { point, uploadedSource: image?.currentSrc || image?.src || '', dom: dialog.outerHTML.slice(0, ${COVER_DOM_LIMIT}) };
  })()`;
  const end = now() + 15e3;
  const message = "封面编辑框里的「完成」一直点不了";
  let uploadedSource = "";
  while (now() < end) {
    const state = await tab.waitFor(ready, [], { timeout: Math.max(0, end - now()), every: 250, what: "封面确认按钮可用" })
      .catch((cause) => { throw new AdapterError("flaky_ui", message, { cause }); });
    if (state.closed) return uploadedSource;
    if (now() >= end) break;
    rememberDialog(state.dom);
    // A verified dialog image may share its URL with a preview that cannot expose its pixels.
    if (state.uploadedSource) uploadedSource = state.uploadedSource;
    await tab.click(state.point);
    // The editor can rerender between locating the button and dispatching the mouse click.
    const closed = await tab.waitFor(COVER_CLOSED, [], {
      timeout: Math.min(600, Math.max(0, end - now())), every: 200, what: "封面编辑框关闭",
    }).catch(() => false);
    if (closed) return uploadedSource;
  }
  throw new AdapterError("flaky_ui", message);
}

async function setVideoCover(tab, cover, notes, rememberDialog, now) {
  const before = await tab.eval(COVER_PREVIEW);
  const thumbnail = await at(tab, coverThumbnail);
  if (!thumbnail) throw new AdapterError("flaky_ui", "小红书发表页上找不到封面缩略图");
  const [x, y] = thumbnail;
  await tab.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  const edit = coverControl(COVER_EDIT, coverArea);
  await tab.waitFor(`!!(${edit})(document)`, [], { timeout: 1500, every: 100, what: "编辑封面按钮" }).catch(() => null);
  await tab.click((await at(tab, edit)) ?? thumbnail);
  await tab.waitFor(`!!(${COVER_INPUT})`, [], { timeout: 15e3, what: "封面上传入口" });
  rememberDialog(await coverDialogDom(tab));
  const [videoWidth, videoHeight] = await tab.waitFor(COVER_VIDEO_SIZE, [], {
    timeout: 3e3, every: 250, what: "封面编辑框的视频帧尺寸",
  }).catch(() => []);
  const { expected, jpeg } = await tab.eval(`async (encoded, landscapeVideo) => {
    const decode = (base64) => createImageBitmap(new Blob([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))]));
    const bitmap = await decode(encoded);
    const sample = ${coverSample};
    try {
      if (!landscapeVideo || bitmap.width >= bitmap.height) return { expected: sample(bitmap) };

      const cropHeight = bitmap.width * 3 / 4;
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = Math.round(cropHeight);
      canvas.getContext('2d').drawImage(bitmap, 0, (bitmap.height - cropHeight) / 2,
        bitmap.width, cropHeight, 0, 0, canvas.width, canvas.height);
      const jpeg = canvas.toDataURL('image/jpeg', 0.95).split(',')[1];
      const cropped = await decode(jpeg);
      try { return { expected: sample(cropped), jpeg }; }
      finally { cropped.close(); }
    } finally {
      bitmap.close();
    }
  }`, readFileSync(cover).toString("base64"), videoWidth > videoHeight);
  if (!expected) throw new AdapterError("asset_invalid", "无法读取要上传的封面图片");

  let tempDir;
  try {
    if (jpeg) {
      tempDir = mkdtempSync(join(tmpdir(), "vk-xhs-cover-"));
      cover = join(tempDir, "cover.jpg");
      writeFileSync(cover, Buffer.from(jpeg, "base64"), { mode: 0o600 });
      notes.push("小红书横屏视频只能用横版封面，已把封面居中裁成 4:3");
    }
    await tab.upload(COVER_INPUT, [cover]);
    const sampleMatch = `(image) => (${sameCover})((${coverSample})(image), ${JSON.stringify(expected)})`;
    const uploadedSource = await confirmVideoCover(tab, sampleMatch, rememberDialog, now);
    await tab.waitFor(`(async () => {
      const source = ${COVER_PREVIEW};
      if (!source || source === ${JSON.stringify(before)}) return false;
      if (source === ${JSON.stringify(uploadedSource)}) return true;
      const image = await (${loadCoverImage})(source);
      return source === ${COVER_PREVIEW} && (${sampleMatch})(image);
    })()`, [], { timeout: 10e3, what: "发布页预览与上传的封面一致" });
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
}

async function captureCoverFailure(tab, accountId, previousDom) {
  const screenshot = await capture(tab, accountId, "cover-failed");
  const dom = await coverDialogDom(tab) || previousDom;
  let dialog = null;
  if (dom) {
    try {
      const path = evidencePath(accountId, "xiaohongshu-cover-dialog").replace(/\.png$/, ".txt");
      writeFileSync(path, dom, { mode: 0o600 });
      dialog = path;
    } catch {
      // The event still records the cover failure if the evidence directory is unavailable.
    }
  }
  return { screenshot, dialog };
}

function recordCoverOutcome(publishId, outcome, payload) {
  const event = {
    type: `publish.${outcome}`,
    severity: outcome === "cover_not_set" ? "warn" : "info",
    publishId,
    payload,
  };
  // Use the existing key for the first outcome of each kind. For a warning,
  // this also deduplicates the summary core emits from the adapter's notes.
  // A later attempt is its own event and can have different evidence.
  const key = `publish:${publishId}:${outcome}`;
  if (!emit({ ...event, dedupeKey: key })) {
    emit({ ...event, dedupeKey: `${key}:${newId("attempt")}` });
  }
}

/** 通过编辑器的话题面板加一个真话题；面板里没有就跳过并记录。 */
async function addTag(tab, tag, missed) {
  const chips = `(() => {
    const ed = [...document.querySelectorAll('div.tiptap')].find((e) => e.offsetParent);
    return ed ? [...ed.querySelectorAll('a.tiptap-topic')].filter((a) => a.innerText.includes(${JSON.stringify(tag)})).length : 0;
  })()`;
  const before = await tab.eval(chips);
  await tab.eval(`(() => { const ed = [...document.querySelectorAll('div.tiptap')].find((e) => e.offsetParent); if (ed && document.activeElement !== ed) ed.focus(); })()`);
  await tab.type("#");
  const opened = await tab.waitFor(`!!document.querySelector('#creator-editor-topic-container')`, [], { timeout: 5e3, every: 200, what: "话题面板" }).catch(() => null);
  const erase = async (n) => {
    for (let i = 0; i < n; i++) await tab.key("Backspace", "Backspace", 8);
  };
  if (!opened) {
    await erase(1);
    missed.push(tag);
    return;
  }
  await tab.type(tag);
  const row = await tab
    .waitFor(
      `(() => {
        const hit = [...document.querySelectorAll('#creator-editor-topic-container .item')]
          .find((r) => r.querySelector('.name')?.innerText.trim() === ${JSON.stringify(`#${tag}`)});
        if (!hit) return '';
        hit.scrollIntoView({ block: 'nearest', behavior: 'instant' });
        const r = hit.getBoundingClientRect();
        return JSON.stringify([r.x + r.width / 2, r.y + r.height / 2]);
      })()`,
      [],
      { timeout: 5e3, every: 200, what: "话题结果" },
    )
    .catch(() => null);
  if (!row) {
    await erase([...tag].length + 1);
    missed.push(tag);
    return;
  }
  await tab.click(JSON.parse(row));
  await sleep(500);
  if ((await tab.eval(chips)) <= before) missed.push(tag);
}

async function capture(tab, accountId, tag) {
  if (!tab) return null;
  try {
    const file = evidencePath(accountId, `xiaohongshu-${tag}`);
    writeFileSync(file, await tab.screenshot());
    return file;
  } catch {
    return null;
  }
}

function wrap(tab, accountId, tag) {
  return async (err) => {
    const shot = await capture(tab, accountId, tag);
    const e = err instanceof AdapterError ? err : new AdapterError("flaky_ui", err.message);
    if (shot && !e.evidence) e.evidence = shot;
    if (shot) e.message += `\n页面截图：${shot}`;
    return e;
  };
}

/** 按标题和时间核对。重发前只采用带时间的唯一匹配。 */
async function verifyInNoteManager(tab, title, sinceMs, { strict = false, requireAbsenceProof = false, signal } = {}) {
  const match = (frames) => findPostedNote(frames.map(({ body }) => body), title, sinceMs, { strict });
  try {
    const found = await tab.collectJson(NOTE_LIST_API, () => tab.goto(NOTE_MANAGER, { waitUntil: "domcontentloaded" }), {
      timeout: 20e3,
      signal,
      until: (frames) => strict ? frames.some(({ body }) => Array.isArray(postedNotes(body))) : Boolean(match(frames)),
    });
    if (strict && !found.some(({ body }) => Array.isArray(postedNotes(body)))) {
      throw new AdapterError("flaky_ui", "小红书笔记管理没有返回作品列表");
    }
    const id = match(found);
    if (requireAbsenceProof && !id) {
      const lists = found.map(({ body }) => body).filter((body) => Array.isArray(postedNotes(body)));
      const ambiguous = !title || lists.some((body) => {
        const notes = postedNotes(body);
        if (body.success === false || (body.code != null && body.code !== 0)) return true;
        if (body.data.has_more || body.data.hasMore) return true;
        return notes.some((n) => {
          if (text(n.display_title ?? n.title) !== title) return false;
          const at = listTimestamp(n.post_time ?? n.time ?? n.create_time ?? n.publish_time);
          // A second-resolution timestamp can be rounded down from the current submit.
          return at == null || at >= Math.floor(sinceMs / 1000) * 1000;
        });
      });
      if (ambiguous) throw new Error("小红书笔记管理无法确认这条笔记还没发");
    }
    return id;
  } catch (error) {
    if (strict) throw error;
    return null;
  }
}

async function verifyPublish({ accountId, copy, sinceMs }) {
  const tab = await openCreatorTab({ accountId });
  try {
    const id = await verifyInNoteManager(tab, text(copy.title), sinceMs, { strict: true });
    return id ? { id, url: `https://www.xiaohongshu.com/explore/${id}` } : null;
  } catch (error) {
    throw await wrap(tab, accountId, "verify-publish")(error);
  } finally {
    await tab.close().catch(() => {});
  }
}

class PublishObserved extends Error {
  constructor(noteId) {
    super("小红书发布接口已返回笔记 id");
    this.noteId = noteId;
  }
}

const unconfirmed = (reason) => new AdapterError(
  "result_unconfirmed",
  `已点击发布、未确认结果，请到笔记管理核对（${NOTE_MANAGER}）：${reason}`,
);

/** Guard the editor and listen on the same tab throughout the human handoff. */
async function watchPublish(tab, { signal, onVerificationWait, step, verify, onClicked, note }) {
  const responses = await tab.observeJson(PUBLISH_API, { includeStatus: true });
  let waitedMs = 0;
  let verified = 0;
  let firstClickAt = null;
  let manualSubmission = false;
  let uncertainReceipt = false;
  let graceUntil;
  let responseUntil;
  let terminal;
  const now = () => Date.now() - waitedMs;
  const readOutcome = async () => {
    const found = await responses.read();
    const successful = found.filter(({ status }) => status == null || (status >= 200 && status < 300));
    const id = successful.map(({ body }) => noteIdFromPublishResponse(body)).find(Boolean);
    uncertainReceipt ||= successful.some(({ body }) => {
      if (body?.success === false || [body?.code, body?.result].some((code) => typeof code === "number" && code !== 0)) return false;
      return ![body?.message, body?.msg, body?.status_msg].some((message) =>
        typeof message === "string" && (RISK_TEXT.test(message.trim()) || CODE_PROMPT.test(message.trim())));
    });
    if (id) throw (terminal = new PublishObserved(id));
  };
  const pageState = () => tab.eval(listPageState, RISK_TEXT.source, CODE_PROMPT.source, { publishing: true }).catch(() => undefined);

  const check = async () => {
    signal?.throwIfAborted();
    if (terminal) throw terminal;
    await readOutcome();
    if (await pageState() !== "risk") return 0;
    const started = Date.now();
    const remaining = Math.max(0, VERIFY_BUDGET - waitedMs);
    onVerificationWait?.(remaining);
    try {
      await tab.bringToFront().catch((err) => note(`未能把小红书扫码窗口带到前面：${err.message}`));
      for (;;) {
        signal?.throwIfAborted();
        await readOutcome();
        if (Date.now() - started >= remaining) {
          throw (terminal = new AdapterError(firstClickAt == null ? "timeout" : "result_unconfirmed", XHS_VERIFICATION_TIMEOUT));
        }
        const state = await pageState();
        if (state === null || state === "auth") {
          verified++;
          if (firstClickAt != null) graceUntil = started - waitedMs + VERIFY_RESPONSE_GRACE;
          return Date.now() - started;
        }
        await pause(250, undefined, { signal });
      }
    } finally {
      waitedMs += Date.now() - started;
      onVerificationWait?.(null);
    }
  };

  const click = async ({ retry = false } = {}) => {
    for (;;) {
      const before = verified;
      await check();
      // After a challenge, all repeat clicks must pass the separate strict check.
      if (firstClickAt != null && (verified !== before || (!retry && graceUntil != null))) return false;
      const readyAt = verified;
      const clicked = await tab.clickInShadow("xhs-publish-btn", "发布", {
        beforePress: async () => {
          await check();
          if (verified !== readyAt) return false;
          if (retry && (await pageState() !== null || await tab.eval(publishButtonReady, true).catch(() => false) !== true)) {
            throw unconfirmed("发表页已变化或还有发布请求正在处理");
          }
          await readOutcome();
          if (responses.pending || uncertainReceipt) {
            if (retry) throw unconfirmed("已有发布请求或平台回执正在核对");
            manualSubmission = true;
            firstClickAt ??= Date.now() - waitedMs;
            responseUntil ??= now() + RESPONSE_BUDGET;
            onClicked();
            return false;
          }
          firstClickAt ??= Date.now();
          responseUntil ??= now() + RESPONSE_BUDGET;
          onClicked();
          return true;
        },
      });
      if (clicked !== false) return true;
      if (firstClickAt != null) return false;
    }
  };

  const verifyNote = async (strict = false) => {
    step("核对笔记管理");
    const id = await verify(firstClickAt, strict);
    await check();
    return id;
  };

  const resume = async () => {
    do {
      await check();
      if (now() >= graceUntil) break;
      await pause(250, undefined, { signal });
    } while (true);

    const before = verified;
    const canPublish = await tab.eval(publishButtonReady, true).catch(() => false);
    let id;
    try {
      id = await verifyNote(true);
    } catch (err) {
      if (terminal || signal?.aborted) throw err;
      throw unconfirmed(err.message);
    }
    if (id) return id;
    // Recheck after the list request: the user may have clicked or the editor may have moved.
    if (!canPublish || verified !== before || await tab.eval(publishButtonReady, true).catch(() => false) !== true) {
      throw unconfirmed("扫码后无法确认发表页和发布按钮仍然可用");
    }
    await readOutcome();
    if (responses.pending || uncertainReceipt) throw unconfirmed("已有发布请求或平台回执正在核对");
    if (!(await click({ retry: true }))) throw unconfirmed("再次出现扫码验证");
    return waitForResult({ retried: true });
  };

  const waitForResult = async ({ retried = false } = {}) => {
    for (;;) {
      await check();
      if (graceUntil != null && !retried && !manualSubmission) return resume();
      if (await tab.eval(publishSuccessPage).catch(() => false) || now() >= responseUntil) break;
      await pause(250, undefined, { signal });
    }
    const id = await verifyNote();
    if (graceUntil != null && !retried && !id && !manualSubmission) return resume();
    if (id) return id;
    throw unconfirmed("发布接口无成功响应、笔记管理里也没查到");
  };

  const guarded = Object.create(tab);
  for (const method of ["goto", "eval", "type", "key", "click", "send"]) {
    guarded[method] = async (...args) => {
      await check();
      return tab[method](...args);
    };
  }
  guarded.upload = async (selector, files) => {
    await check();
    return tab.upload(selector, files, { beforePoll: check });
  };
  guarded.waitFor = async (fn, args, options) => {
    await check();
    return tab.waitFor(fn, args, { ...options, beforePoll: check });
  };
  const resumeVerified = async () => {
    await check();
    if (manualSubmission) return { noteId: await waitForResult(), state: "published" };
    return graceUntil == null ? null : { noteId: await resume(), state: "published" };
  };
  return { guarded, check, click, waitForResult, resumeVerified, now, close: () => responses.close() };
}

/** 标题/正文的编辑器动作由视频与图文两条路径共用，避免「话题面板」「tiptap 焦点」两套实现。 */
async function fillTitle(tab, title) {
  await clickOn(tab, `(R) => R.querySelector('input[placeholder*="标题"]')`, "标题");
  if (!(await tab.eval(`document.activeElement === document.querySelector('input[placeholder*="标题"]')`))) {
    await tab.eval(`document.querySelector('input[placeholder*="标题"]').focus()`);
  }
  await tab.type(title);
  if ((await tab.eval(`document.querySelector('input[placeholder*="标题"]')?.value`)) !== title) {
    throw new AdapterError("flaky_ui", "小红书标题没有填进输入框");
  }
}

async function fillBody(tab, body) {
  await clickOn(tab, `(R) => R.querySelector('div[contenteditable="true"]') || R.querySelector('textarea[placeholder*="正文"]')`, "正文");
  if (!(await tab.eval(`document.activeElement?.classList?.contains('tiptap')`))) {
    await tab.eval(`document.querySelector('div.tiptap')?.focus()`);
  }
  const lines = body.split("\n");
  for (const [i, line] of lines.entries()) {
    await tab.type(line);
    if (i < lines.length - 1) await tab.key("Enter", "Enter", 13);
  }
}

async function openPublishForm(tab) {
  await tab.goto(CREATE, { waitUntil: "commit" });
  const where = await tab.waitFor(
    `location.pathname.includes('/login') ? 'login' : (document.querySelector('input.upload-input, input[type=file][accept*=mp4], input[type=file]') ? 'form' : '')`,
    [],
    { timeout: 90e3, every: 1000, what: "小红书创作服务平台发表页" },
  );
  if (where === "login") throw new AdapterError("auth", LOGIN_DETAIL);
}

async function uploadVideo(tab, file, step, { signal, onUploadProgress, checkVerification }) {
  signal?.throwIfAborted();
  // 页面可能停在「上传图文」；这条是视频，必须先点回「上传视频」再传文件。
  step("切换到上传视频");
  if (!(await tab.eval(`!!document.querySelector('input.upload-input[accept*=mp4], input[type=file][accept*=mp4]')`))) {
    await clickOn(tab, `(R) => [...R.querySelectorAll('*')].filter((e) => e.offsetParent && e.children.length === 0 && e.innerText?.trim() === '上传视频').pop()`, "上传视频");
    await tab.waitFor(`!!document.querySelector('input.upload-input, input[type=file][accept*=mp4]')`, [], { timeout: 30e3, what: "视频上传控件" });
  }

  signal?.throwIfAborted();
  step("上传视频文件");
  await tab.upload(`document.querySelector('input.upload-input, input[type=file][accept*=mp4]')`, [file]);
  step("等待视频上传完成");
  const uploaded = await waitForVideoUpload(tab,
    `(() => ({
      login: location.pathname.includes('/login'),
      ready: !!document.querySelector('input[placeholder*="标题"]'),
      text: document.body?.innerText,
    }))()`,
    { timeoutMs: 20 * 60e3, signal, onUploadProgress, pause: async (ms) => {
      await checkVerification();
      await pause(ms, undefined, { signal });
    } },
  );
  if (uploaded === "login") throw new AdapterError("auth", LOGIN_DETAIL);
  await sleep(1000);
  signal?.throwIfAborted();
}

async function publish({ publishId, asset: given = null, copy: givenCopy = null, covers: selectedCovers, dryRun = false, signal, onStep, onUploadProgress, onNote, onVerificationWait, onPublishSubmitted, tab: injectedTab = null, openTab = openCreatorTab } = {}) {
  requireId(publishId);
  let tab = null;
  let accountId = null;
  let aborted = false;
  let clicked = false;
  let watch;
  let imagePlan;
  let missed = [];
  const notes = [];
  const reportNote = (message) => {
    notes.push(message);
    onNote?.(message);
  };
  const published = (noteId) => {
    if (missed.length) notes.push(`没有话题结果、已跳过：${missed.map((t) => `#${t}`).join(" ")}`);
    return {
      id: noteId,
      url: `https://www.xiaohongshu.com/explore/${noteId}`,
      visibility: imagePlan?.visibility ?? "public",
      state: "published",
      followups: imagePlan?.wantsPublicFollowup
        ? [{ kind: "set_visibility_public", hint: "确认图文无误后改成公开（现在仅自己可见）", verify: "visibility" }]
        : [],
      notes: notes.length ? (imagePlan ? notes.join("；") : notes) : null,
    };
  };
  // 内核到总时限会 abort（ACC-publish-05）。适配器这边只做一件事：把为这个账号打开的
  // 浏览器关掉——否则「超时」只是数据库里的一行，Chrome 还停在半截的上传页。
  const onAbort = () => {
    aborted = true;
    if (accountId && !injectedTab) closeAccount(accountId).catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const step = (label) => {
    try {
      onStep?.(label);
    } catch {
      // 进度回调坏了不能影响发布本身；超时文案退化成「还没进入具体步骤」。
    }
  };
  try {
    const row = load(publishId, givenCopy ?? undefined);
    accountId = row.account_id;
    const note = planNote(row);
    // 素材路径由 core 按平台稿的语言版本解析后传入（ACC-v2-confirm-07）；直接调用（dry-run、测试）时
    // 也问 core，不自己读作品表的素材列——那一列只是第一支成片的第一个版本。
    const asset = text(given ?? resolvePublishAsset(publishId).asset);
    if (!existsSync(asset)) throw new AdapterError("asset_invalid", `找不到素材：${asset}`);

    // 能力声明的本地兜底：内核已在创建前拦过（ACC-publish-04 / ACC-publish-06），但库里可能
    // 还有旧行，或者有人直接调适配器。视频是「一个文件」，图文是「一个目录里的 1–18 张图片」；
    // 混装目录绝不能被当成视频硬传——那正是「发布无声卡死」的起点。
    const set = assetSetOf(asset);
    if (!set.files.length) throw new AdapterError("asset_invalid", `找不到素材文件：${asset}`);
    if (set.mixed) {
      throw new AdapterError(
        "asset_invalid",
        `同一个作品不能把图片和视频混在一起：${basename(asset)} 里两种都有。拆成两个作品再发，或只留其中一种`,
      );
    }
    const kind = set.kind;
    if (!kind) {
      throw new AdapterError(
        "asset_invalid",
        `认不出小红书素材类型：${basename(asset)}。发视频给一个视频文件，发图文给一个 1–18 张图片的目录`,
      );
    }
    if (kind === "video" && set.files.length > 1) {
      throw new AdapterError("asset_invalid", `视频作品只能放一个视频文件：${asset} 里有 ${set.files.length} 个文件`);
    }
    // 图文的平台口径（1–18 张、jpg/png/webp、可见性）在打开浏览器之前就判定。
    imagePlan = kind === "image" ? planImageNote({ asset, files: set.files, visibility: row.visibility ?? "public" }) : null;
    const requestedCover = selectedCovers === undefined ? note.cover : selectedCovers["3:4"];
    let cover = kind === "video" && requestedCover ? resolve(requestedCover) : null;
    if (cover && !statSync(cover, { throwIfNoEntry: false })?.isFile()) {
      notes.push("封面没设上：封面文件不存在或不是文件");
      cover = null;
    }

    if (dryRun) {
      return {
        dryRun: true,
        target: {
          title: note.title,
          bodyPreview: [...note.body].slice(0, 80).join(""),
          tags: note.tags,
          asset,
          kind,
          ...(cover ? { cover } : {}),
          ...(imagePlan ? { images: imagePlan.files, imageCount: imagePlan.count, visibility: imagePlan.visibility } : {}),
        },
        ...(notes.length ? { notes } : {}),
      };
    }

    step("打开创作服务平台");
    tab = injectedTab ?? await openTab({ accountId, onNote });
    try {
      await tab.setPermission(CREATOR_ORIGIN, "geolocation", "denied");
    } catch (err) {
      reportNote(`未能关闭小红书位置权限：${err.message}`);
    }

    const verify = async (sinceMs, strict = false) => {
      const manager = await openTab({ accountId, background: true });
      try {
        return await verifyInNoteManager(manager, note.title, sinceMs, { strict, requireAbsenceProof: strict, signal });
      } finally {
        await manager.close().catch(() => {});
      }
    };
    watch = await watchPublish(tab, {
      signal, onVerificationWait, step, verify, note: reportNote,
      onClicked: () => {
        clicked = true;
        onPublishSubmitted?.();
      },
    });
    const editor = watch.guarded;
    await openPublishForm(editor);

    if (imagePlan) {
      const result = await publishImageNote(editor, {
        note, plan: imagePlan, step, clickOn, addTag, fillTitle, fillBody,
        verify: async (sinceMs) => {
          await watch.check();
          const id = await verify(sinceMs);
          await watch.check();
          return id;
        },
        submission: watch,
      });
      missed = result.missed;
      return published(result.noteId);
    }

    await uploadVideo(editor, set.files[0], step, { signal, onUploadProgress, checkVerification: watch.check });

    if (cover) {
      step("设置封面");
      let dialogDom = "";
      let coverSet = false;
      try {
        await setVideoCover(editor, cover, notes, (dom) => {
          if (dom) dialogDom = dom;
        }, watch.now);
        coverSet = true;
      } catch (err) {
        await watch.check();
        signal?.throwIfAborted();
        if (await editor.eval("location.pathname.includes('/login')")) throw new AdapterError("auth", LOGIN_DETAIL, { cause: err });
        const message = `封面没设上：${err.message}`.slice(0, 500);
        const evidence = await captureCoverFailure(editor, accountId, dialogDom);
        // Keep the warning and evidence even if a later publish step fails.
        recordCoverOutcome(publishId, "cover_not_set", { code: "cover_not_set", platform: "xiaohongshu", message, evidence });
        notes.push(message);
        if (!(await editor.eval(COVER_CLOSED))) {
          const cancel = await at(editor, coverControl(COVER_CANCEL, coverDialog));
          const escape = () => editor.key("Escape", "Escape", 27);
          const dismiss = async (action) => {
            await action();
            return editor.waitFor(COVER_CLOSED, [], { timeout: 10e3, what: "取消封面编辑" });
          };
          if (!(await dismiss(cancel ? () => editor.click(cancel) : escape).catch(() => false))) {
            signal?.throwIfAborted();
            if (!(await dismiss(escape).catch(() => false))) {
              signal?.throwIfAborted();
              throw new AdapterError("flaky_ui", `${message}；封面编辑框关不掉，已停止发布`, { cause: err, evidence: evidence.screenshot });
            }
          }
        }
      }
      // 预览核对通过即记下，之后发布结果待确认时也要保留这次成功经过。
      if (coverSet) recordCoverOutcome(publishId, "cover_set", { filename: basename(cover) });
    }

    step("填写标题");
    await fillTitle(editor, note.title);

    step("填写正文");
    await fillBody(editor, note.body);

    if (note.tags.length) {
      step("添加话题");
      await editor.key("Enter", "Enter", 13);
      for (const tag of note.tags) await addTag(editor, tag, missed);
    }

    step("等待发布按钮可用");
    await editor.waitFor(publishButtonReady, [], { timeout: 20e3, what: "发布按钮可用" });
    step("等待发布成功");
    await watch.click();
    return published(await watch.waitForResult());
  } catch (err) {
    if (err instanceof PublishObserved) return published(err.noteId);
    const out = clicked && !(err instanceof AdapterError) && !aborted ? unconfirmed(err.message) : err;
    throw await wrap(tab, accountId, "publish")(out);
  } finally {
    watch?.close();
    signal?.removeEventListener("abort", onAbort);
    // 超时中止时关掉整个浏览器（不只是 tab）：发布页不会有后台任务在跑；
    // 正常结束时只关自己开的 tab，账号的浏览器留给下一次复用。
    if (!injectedTab && aborted) await closeAccount(accountId).catch(() => {});
    else if (!injectedTab) await tab?.close().catch(() => {});
  }
}

const NOTES_PER_PAGE = 10;
const NOTE_LIST_METRICS = {
  play: "read_count",
  like: "like_count",
  comment: "comment_count",
  share: "share_count",
  fav: "fav_count",
  fans_delta: "increase_fans_count",
  impressions: "imp_count",
  ctr: "coverClickRate",
  avg_view_seconds: "view_time_avg",
};

function listMetric(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !/^-?\d+(?:\.\d+)?%?$/.test(value.trim())) return null;
  const number = value.trim();
  return number.endsWith("%") ? Number(number.slice(0, -1)) / 100 : Number(number);
}

export function parseNoteDetail(body) {
  const data = body?.data;
  if (body?.success !== true || !data || typeof data !== "object" || Array.isArray(data)) return null;
  const fields = Object.keys(data).sort();
  const metrics = {};
  const exit3sFields = fields.filter((field) => /exit/i.test(field) && /3s/i.test(field));
  for (const [key, candidates] of [
    ["exit_2s_rate", ["exit_view2s_rate"]],
    ["exit_3s_rate", exit3sFields],
    ["finish_5s_rate", ["finish5s_rate"]],
    ["finish_rate", ["full_view_rate"]],
  ]) {
    for (const field of candidates) {
      const value = listMetric(data[field]);
      if (value == null) continue;
      // The base API reports percentage points, including values below one percent.
      const rate = typeof data[field] === "string" && data[field].trim().endsWith("%") ? value : value / 100;
      if (rate < 0 || rate > 1) continue;
      metrics[key] = rate;
      break;
    }
  }
  const fans = listMetric(data.increase_fans_count);
  if (Number.isSafeInteger(fans)) metrics.fans_delta = fans;
  return { fields, metrics };
}

function parseNotePage(body, url, page) {
  const { searchParams } = new URL(url);
  if (searchParams.has("page_num") && Number(searchParams.get("page_num")) !== page) return null;
  if (searchParams.has("type") && searchParams.get("type") !== "0") return null;
  const data = body?.data;
  if (body?.success !== true || !Array.isArray(data?.note_infos)) return null;
  const posts = data.note_infos.map((note) => {
    const externalId = text(note.noteId ?? note.note_id ?? note.id);
    if (!/^[\w-]+$/.test(externalId)) throw new AdapterError("flaky_ui", "小红书数据看板里有无法识别的笔记 id");
    const metrics = {};
    for (const [key, field] of Object.entries(NOTE_LIST_METRICS)) {
      const value = listMetric(note[field]);
      if (value != null) metrics[key] = value;
    }
    return {
      externalId,
      url: `https://www.xiaohongshu.com/explore/${externalId}`,
      title: text(note.title ?? note.display_title),
      publishedAt: listTimestamp(note.publish_time ?? note.post_time ?? note.create_time ?? note.time),
      durationS: listMetric(note.duration),
      coverUrl: text(note.cover_url ?? note.cover?.url ?? (typeof note.cover === "string" ? note.cover : null)),
      metrics,
      source: "intercept",
      pinned: [true, 1, "1"].includes(note.is_top ?? note.is_pinned ?? note.pinned),
    };
  });
  const more = data.has_more ?? data.hasMore;
  const total = listMetric(data.total ?? data.total_count);
  const hasMore = more == null
    ? total == null ? posts.length >= NOTES_PER_PAGE : page * NOTES_PER_PAGE < total
    : [true, 1, "1"].includes(more);
  return { posts, hasMore };
}

function nextNoteButton() {
  const controls = document.querySelectorAll('button, a, [role="button"], .ant-pagination-next, .arco-pagination-item-next');
  const button = Array.from(controls).find((node) => node.getClientRects().length && (
    node.matches(".ant-pagination-next, .arco-pagination-item-next, .el-pagination .btn-next")
    || /^(?:下一页|next(?: page)?)$/i.test((node.getAttribute("aria-label") ?? node.title ?? "").trim() || node.textContent.trim())
  ));
  if (!button) return null;
  if (button.matches(":disabled, [aria-disabled=true], .ant-pagination-disabled, .arco-pagination-item-disabled")) return { disabled: true };
  button.scrollIntoView({ block: "center", behavior: "instant" });
  const { x, y, width, height } = button.getBoundingClientRect();
  return { point: [x + width / 2, y + height / 2] };
}

async function nextNotePage(tab) {
  const button = await tab.eval(nextNoteButton);
  if (!button) throw new AdapterError("flaky_ui", "小红书数据看板找不到下一页按钮");
  return button.disabled ? null : () => tab.click(button.point);
}

// This runs in the dashboard. Link targets must already be present in the page.
function noteDetailEntries(ids, linksOnly) {
  const entries = [];
  for (const control of document.querySelectorAll("a[href], button, [role=button]")) {
    if (!control.getClientRects().length || control.matches(":disabled, [aria-disabled=true]")) continue;
    const label = (control.getAttribute("aria-label") || control.title || control.textContent).trim();
    if (!/^(?:数据详情|查看数据|数据分析)$/.test(label)) continue;
    if (control.matches("a[href]")) {
      const url = new URL(control.href);
      const externalId = url.searchParams.get("note_id");
      if (url.origin === location.origin && /^\/(?!\/|api\/)/.test(url.pathname) && ids.includes(externalId)) {
        entries.push({ externalId, path: url.pathname + url.search + url.hash });
      }
    } else if (!linksOnly) {
      const row = control.closest("[data-note-id]");
      const externalId = row?.getAttribute("data-note-id");
      if (!ids.includes(externalId)) continue;
      control.scrollIntoView({ block: "center", behavior: "instant" });
      const { x, y, width, height } = control.getBoundingClientRect();
      return [{ externalId, point: [x + width / 2, y + height / 2] }];
    }
  }
  return entries;
}

async function collectNoteDetails(tab, { checkPage, checkResponse, timeout }, links, detail, signal) {
  for (const externalId of detail.candidates()) {
    signal?.throwIfAborted();
    await checkPage();
    const path = links.get(externalId);
    const entry = path ? { path } : (await tab.eval(noteDetailEntries, [externalId], false))[0];
    if (!entry) {
      await detail.onMissingEntry?.(externalId);
      continue;
    }
    if (!(await detail.beforeRequest())) return;
    await checkPage();
    const detailUrl = entry.path && new URL(entry.path, DATA);
    const match = {
      test(value) {
        const url = new URL(value);
        return url.origin === new URL(DATA).origin && (
          url.pathname === `${API}/base` || (detailUrl && url.pathname === detailUrl.pathname && url.search === detailUrl.search)
        );
      },
    };
    let data;
    let checked = 0;
    await tab.collectJson(match, async () => {
      if (detailUrl) {
        await tab.goto(detailUrl.href, { waitUntil: "domcontentloaded", timeout: timeout(), tolerateTimeout: true });
      } else {
        const [current] = await tab.eval(noteDetailEntries, [externalId], false);
        if (!current?.point) throw new AdapterError("flaky_ui", "小红书作品的数据详情按钮已不可用");
        await tab.click(current.point);
      }
    }, {
      includeStatus: true, signal, timeout: timeout(),
      until: async (responses) => {
        for (const response of responses.slice(checked)) {
          checkResponse(response);
          const url = new URL(response.url);
          if (url.pathname !== `${API}/base` || url.searchParams.get("note_id") !== externalId) continue;
          data ??= parseNoteDetail(response.body);
          if (!data) throw new AdapterError("flaky_ui", "小红书作品详情响应缺少可读的数据");
        }
        checked = responses.length;
        await checkPage();
        return Boolean(data);
      },
    });
    if (!data) throw new AdapterError("flaky_ui", "小红书页面没有返回对应作品的数据详情");
    await detail.onResult(externalId, data);
  }
}

export function createXiaohongshuList(driver) {
  const list = createWebList({
    platform: "xiaohongshu",
    label: "小红书",
    url: DATA,
    responsePattern: /^https:\/\/creator\.xiaohongshu\.com\/(?:api\/galaxy\/creator\/datacenter\/note\/analyze\/list|statistics\/data-analysis)(?:[/?#]|$)/,
    parsePage: parseNotePage,
    nextPage: nextNotePage,
    loginDetail: LOGIN_DETAIL,
    maxPages: 10,
    riskStatuses: [412, 429, 461, 471],
  }, { ...driver, open: (options) => openCreatorTab(options, driver?.open) });
  return (options = {}) => {
    if (!options.detail) return list(options);
    const links = new Map();
    return list({
      ...options,
      onTabPage: async (tab, posts) => {
        if (!posts.length) return;
        for (const { externalId, path } of await tab.eval(noteDetailEntries, posts.map((post) => post.externalId), true)) {
          links.set(externalId, path);
        }
      },
      onTabEnd: (tab, checks) => collectNoteDetails(tab, checks, links, options.detail, options.signal),
    });
  };
}

async function collect({ publishId } = {}) {
  requireId(publishId);
  let tab = null;
  let accountId = null;
  try {
    const row = load(publishId);
    accountId = row.account_id;
    const title = text(row.work_title);
    tab = await openCreatorTab({ accountId });
    await tab.goto(DATA);
    await tab.waitFor(`typeof window._webmsxyw === "function"`, [], { timeout: 60e3, every: 500, what: "小红书数据看板（是否已登录？）" });

    const get = async (path) => {
      const body = await tab.eval(async (u) => {
        const s = window._webmsxyw(u, undefined);
        const r = await fetch(u, { headers: { "X-s": s["X-s"], "X-t": String(s["X-t"]) } });
        return `${r.status} ${await r.text()}`;
      }, path);
      const [status, ...rest] = body.split(" ");
      if (status !== "200") throw new AdapterError("flaky_ui", `小红书 ${path.split("?")[0]}：HTTP ${status}`);
      const json = JSON.parse(rest.join(" "));
      if (!json?.success) throw new AdapterError("flaky_ui", `小红书 ${path.split("?")[0]}：${String(rest.join(" ")).slice(0, 160)}`);
      return json.data;
    };

    const notes = new Map();
    for (let page = 1; page <= 20; page++) {
      const list = (await get(`${API}/analyze/list?type=0&page_size=10&page_num=${page}`)).note_infos ?? [];
      for (const n of list) notes.set(n.title.trim(), n);
      if (list.length < 10) break;
    }
    const n = notes.get(title);
    if (!n) throw new AdapterError("unknown", `小红书数据看板里没有标题为「${title}」的笔记（刚发布可能还没出数据）`);
    const d = await get(`${API}/base?note_id=${n.id}`);
    const pct = (v) => Math.round(v * 10) / 1000;
    return {
      播放: n.read_count,
      点赞: n.like_count,
      评论: n.comment_count,
      分享: n.share_count,
      收藏: n.fav_count,
      涨粉: n.increase_fans_count,
      曝光: n.imp_count,
      封面点击率: n.coverClickRate,
      人均观看秒: n.view_time_avg,
      "2秒退出率": pct(d.exit_view2s_rate),
      "5秒完播率": pct(d.finish5s_rate),
      完播率: pct(d.full_view_rate),
    };
  } catch (err) {
    throw await wrap(tab, accountId, "collect")(err);
  } finally {
    await tab?.close().catch(() => {});
  }
}

/**
 * 登录态判定：**看站点把不把你踢回登录页**，不看某个具体 DOM。
 *
 * 上一版要求页面上存在 input/textarea/.tiptap 才算登录；实测登录成功后落在
 * `/new/home`，这一页是懒加载的 SPA，无头浏览器里 DOM 可能一直不出现，于是
 * 「明明登录了」被判定成过期。
 *
 * 现在两个证据，任一成立即为已登录：
 *   1. 访问需要登录的发布页后，URL 仍是 creator 域且不在 /login；
 *   2. cookie 里存在会话类 cookie（web_session / access-token / customer-session）。
 * 只有「被重定向到 /login 且没有会话 cookie」才判定过期——这是站点自己的说法。
 */
async function check(ctx = {}) {
  const accountId = ctx?.accountId;
  if (typeof accountId !== "string" || !accountId.trim()) throw new AdapterError("unknown", "check 需要 accountId");
  let tab = null;
  // 用户可能正开着登录窗口：这时候既不能关它，也不能把它的页面跳走。
  const reusedVisible = hasLiveBrowser(accountId);
  try {
    tab = await openCreatorTab({ accountId, headless: true });
    // 有活窗口时会新开一个空白标签，不碰用户正在登录的那一页，
    // 所以这里导航的是我们自己这个标签；cookie 跟着 profile 走，结论同样有效。
    await tab.goto(CHECK_URL, { waitUntil: "domcontentloaded" });

    // 给 SPA 一次客户端跳转的机会：未登录时它会把自己送到 /login。
    await tab
      .waitFor(`location.pathname.includes('/login') || /\/publish|\/new\//.test(location.pathname)`, [], {
        timeout: 20e3,
        every: 300,
        what: "小红书发布页落点",
      })
      .catch(() => {});

    const here = (await tab.url().catch(() => "")) || "";
    const onLogin = /\/login/.test(here);

    const cookies = await tab.cookies("https://creator.xiaohongshu.com").catch(() => []);
    const sessionCookie = cookies.some((c) =>
      ["web_session", "access-token", "customer-session", "customerClientId"].includes(c.name) && c.value,
    );

    if ((!onLogin && /creator\.xiaohongshu\.com/.test(here)) || (onLogin && sessionCookie)) {
      // 用户的登录窗口还开着、而登录已确认：收窗口（会话 cookie 已持久化才收，见 closeLoginWindow）。
      if (reusedVisible) closeLoginWindow(accountId, { cookieUrl: "https://creator.xiaohongshu.com" }).catch(() => {});
      return { state: "ok" }; // onLogin 且有会话 cookie：登录页只是引导
    }
    if (onLogin) return { state: "expired", detail: LOGIN_DETAIL };

    // 落在别处（网络错误 / 风控页）：不冒充成功，也不误判过期。
    throw new AdapterError("flaky_ui", `小红书登录态无法确认：当前在 ${here || "空白页"}`);
  } catch (err) {
    throw await wrap(tab, accountId, "check")(err);
  } finally {
    // 只清理「自己起的无头实例」：用户正开着登录窗口时，closeAccount 会把人家窗口关掉，
    // 登录直接被打断（这就是之前「登录了仍显示未登录」的真正原因之一）。
    if (!reusedVisible) await closeAccount(accountId).catch(() => {});
  }
}

export default {
  platform: "xiaohongshu",
  loginQr,
  qrLoginStatus,
  cancelQrLogin,
  takeQrVerification,
  capabilities: {
    qrLogin: QR_LOGIN,
    cover: { slots: BUILTIN_COVER_SLOTS.xiaohongshu },
    publish: "web",
    collect: "none",
    list: "web", // 按账号翻创作中心作品列表（ACCOUNT-DATA §8）；所有者 12-05 定提前打开
    verifyPublish: true,
    draft: false,
    visibility: [],
    requiresQualification: false,
    // 视频 + 图文（ACC-publish-06）：图文用「一个目录」当图集（1–18 张，jpg/png/webp），
    // 目录内按文件名自然排序上传。声明出来，发布台才能在创建前拦住发不了的素材（ACC-publish-04）。
    assetTypes: ["video", "image"],
  },
  ready() {
    const reason = browserReady();
    return reason ? `小红书未配置：${reason}` : null;
  },
  check,
  publish,
  verifyPublish,
  collect,
  list: createXiaohongshuList(),
};
