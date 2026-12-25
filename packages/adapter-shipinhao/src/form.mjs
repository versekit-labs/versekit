// 视频号助手发表页的填表流程：上传成片 → 等处理完 → 封面 → 描述 → 短标题 → 位置 → 标注 → 回读 。
//
// ported from trustbridge@1f9c92f videos/factory/publishers/channels.mjs
// 表单在 wujie 微前端里，所以表单控件从它的 shadow root 内查找。
//
// 搬过来的踩坑知识（别当成多余的）：
//   · 点之前 scrollIntoView({behavior:'instant'})：页面平滑滚动，量到的坐标会指向别的元素；
//   · 上传完成 = 封面卡片出现「编辑」且页面没有 上传中/生成中/正在处理/百分比；
//   · 9:16 的成片一张封面卡片、16:9 的两张；只点看得见的「编辑」，关着的对话框里也有「编辑」，点了没反应；
//   · 封面编辑框第一次常常点不开，最多点三次；另一张卡片已有图时会先弹「直接编辑」；
//   · 封面上传中「确认」会变成转圈并吞掉点击，等它回来再点。

import { statSync } from "node:fs";
import { AdapterError } from "../../core/src/errors.mjs";
import { waitForVideoUpload } from "../../core/src/publish-flow.mjs";
import { EXPIRED_DETAIL as EXPIRED } from "./login.mjs";

export const CREATE = "https://channels.weixin.qq.com/platform/post/create";
export const VIDEO_LIST = "https://channels.weixin.qq.com/platform/post/list";
export const UPLOAD_TIMEOUT_MS = 20 * 60e3;

const R = `document.querySelector('wujie-app')?.shadowRoot`;
// 页面动画级别的短等待。测试把它压到几乎为零（setPace），真实运行就是原值。
let pace = 1;
export const setPace = (n) => { pace = n; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms * pace));
const ON_LOGIN = `location.pathname.includes('login')`;
const q = (s) => JSON.stringify(s);

/** 页面落点：登录页（二维码）/ 发表表单 / 还没渲染出来。 */
export const WHERE = `location.pathname.includes('login') ? 'login' : (${R}?.querySelector('input[type=file]') ? 'form' : '')`;

const at = (tab, find) =>
  tab.eval(`(() => { const R = ${R}; const e = (${find})(R); if (!e) return null; e.scrollIntoView({ block: 'center', behavior: 'instant' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);

const leaf = (label, nth = 0) =>
  `(R) => [...R.querySelectorAll('*')].filter((e) => e.children.length === 0 && e.innerText?.trim() === ${q(label)})[${nth}]`;
const visibleBtn = (label, last = false) =>
  `(R) => [...R.querySelectorAll('button')].filter((e) => e.offsetParent && e.innerText.trim() === ${q(label)})${last ? ".pop()" : ".shift()"}`;

async function clickOn(tab, find, what) {
  const p = await at(tab, find);
  if (!p) throw new AdapterError("flaky_ui", `视频号助手页面上找不到「${what}」，页面可能改版了`);
  await tab.click(p);
  await sleep(800);
}

/** 填完逐项读回：写进去了不等于留住了，编辑器会吞字、下拉会选错。 */
export async function readForm(tab) {
  return tab.eval(`(() => {
    const R = ${R};
    const body = R.querySelector('body').innerText;
    return {
      place: R.querySelector('.position-display-wrap')?.innerText.trim() ?? null,
      shortTitle: R.querySelector('input[placeholder*=短标题]')?.value ?? null,
      description: R.querySelector('.input-editor')?.innerText ?? null,
      body,
    };
  })()`);
}

const squash = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

const dialogInput = `[...${R}.querySelectorAll('.weui-desktop-dialog__bd')].find((d) => d.offsetParent)?.querySelector('input[type=file][accept*=image]')`;
const popover = `[...${R}.querySelectorAll('button')].find((e) => e.offsetParent && e.innerText.trim() === '直接编辑')`;
const editorClosed = `!(${dialogInput} || ${popover})`;

async function uploadCover(tab, nth, img) {
  const visibleEdit = (nth) => `(R) => [...R.querySelectorAll('*')].filter((e) => e.children.length === 0 && e.innerText?.trim() === '编辑' && e.offsetParent)[${nth}]`;
  const preview = `(() => {
    const card = [...${R}.querySelectorAll('.edit-btn')].filter((e) => e.offsetParent)[${nth}]?.parentElement;
    const img = card?.querySelector('img');
    return img?.currentSrc || img?.getAttribute('src') || card?.querySelector('[style*=background-image]')?.style.backgroundImage || '';
  })()`;
  const before = await tab.eval(preview);
  const confirmBtn = visibleBtn("确认", true);
  let opened = "";
  for (let i = 0; i < 3 && !opened; i++) {
    await clickOn(tab, visibleEdit(nth), "封面编辑");
    opened = await tab.waitFor(`${dialogInput} ? 'dialog' : ${popover} ? 'popover' : ''`, [], { timeout: 12e3, what: "封面编辑框" }).catch(() => "");
  }
  if (!opened) throw new AdapterError("flaky_ui", "点了三次「编辑」，封面编辑框都没有打开");
  if (opened === "popover") {
    await clickOn(tab, visibleBtn("直接编辑", true), "直接编辑");
    await tab.waitFor(`!!${dialogInput}`, [], { timeout: 15e3, what: "封面上传控件" });
  }
  await tab.upload(dialogInput, [img]);
  await tab.waitFor(`!!(${confirmBtn})(${R})`, [], { timeout: 30e3, what: "封面上传完成" });
  await clickOn(tab, confirmBtn, "确认");
  const closed = await tab.waitFor(editorClosed, [], { timeout: 20e3, what: "封面编辑框关闭" }).catch(() => null);
  if (!closed) {
    await clickOn(tab, confirmBtn, "确认");
    await tab.waitFor(editorClosed, [], { timeout: 20e3, what: "封面编辑框关闭" });
  }
  await tab.waitFor(`(() => { const src = ${preview}; return src && src !== ${q(before ?? "")}; })()`, [], { timeout: 10e3, what: "封面卡片显示新图片" });
}

/**
 * 填表并逐项回读。
 * plan: { file, shortTitle, description, location, aiMark, covers: { profile?, share? } | null }
 * hooks: { step, signal, onUploadProgress, uploadTimeoutMs }
 */
export async function fillDraft(tab, plan, options = {}) {
  try {
    return await fillDraftSteps(tab, plan, options);
  } catch (err) {
    // 发布途中被送到二维码页：不管当时卡在哪一步，都是「登录过期」，不能报成找不到元素。
    if (!(err instanceof AdapterError && err.code === "auth") && (await tab.eval(ON_LOGIN).catch(() => false))) throw new AdapterError("auth", EXPIRED, { cause: err });
    throw err;
  }
}

async function fillDraftSteps(tab, plan, options) {
  const { step = () => {}, signal, onUploadProgress, uploadTimeoutMs = UPLOAD_TIMEOUT_MS } = options;
  step("打开视频号助手发表页");
  const where = await tab.waitFor(WHERE, [], { timeout: 90e3, every: 1000, what: "视频号助手发表页" });
  if (where === "login") throw new AdapterError("auth", EXPIRED);

  signal?.throwIfAborted();
  step("上传成片");
  await tab.upload(`${R}.querySelector('input[type=file][accept*=video]')`, [plan.file]);
  step("等视频上传和处理完成");
  // 等待期间也检查登录状态，跳到二维码页时立即报错。
  const uploaded = await waitForVideoUpload(tab,
    `(() => {
      if (${ON_LOGIN}) return { login: true };
      const R = ${R};
      if (!R?.querySelector('body')) return null;
      return { ready: R.querySelectorAll('.edit-btn').length >= 1, text: R.querySelector('body').innerText };
    })()`,
    { timeoutMs: uploadTimeoutMs, signal, onUploadProgress, pause: sleep },
  );
  if (uploaded === "login") throw new AdapterError("auth", EXPIRED);
  await sleep(1500);
  signal?.throwIfAborted();

  const covers = plan.covers;
  const notes = [];
  if (covers) {
    step("设置封面");
    // 一张卡片传一张图：9:16 的成片一张（3:4 个人主页），16:9 的两张（再加 4:3 分享）。
    const cards = await tab.eval(`(() => { const R = ${R}; return [...R.querySelectorAll('.edit-btn')].filter((e) => e.offsetParent).length; })()`);
    const want = Math.max(1, Math.min(cards, 2));
    const shots = [covers.profile, covers.share].slice(0, want);
    for (const [nth, img] of shots.entries()) {
      if (!img) continue;
      const label = nth === 0 ? "个人主页" : "分享";
      try {
        if (!statSync(img, { throwIfNoEntry: false })?.isFile()) {
          notes.push(`封面没设上：${label}封面文件不存在或不是文件`);
          continue;
        }
        await uploadCover(tab, nth, img);
      } catch (err) {
        signal?.throwIfAborted();
        if (await tab.eval(ON_LOGIN)) throw new AdapterError("auth", EXPIRED, { cause: err });
        const reason = err.code && !(err instanceof AdapterError) ? "封面文件无法读取" : err.message;
        notes.push(`封面没设上：${label}封面，${reason}`);
        if (!(await tab.eval(editorClosed))) {
          const cancel = await at(tab, visibleBtn("取消", true));
          if (cancel) await tab.click(cancel);
          else await tab.key("Escape", "Escape", 27);
          const dismissed = await tab.waitFor(editorClosed, [], { timeout: 10e3, what: "取消封面编辑" }).catch(() => false);
          if (!dismissed) {
            signal?.throwIfAborted();
            if (await tab.eval(ON_LOGIN)) throw new AdapterError("auth", EXPIRED, { cause: err });
            // 编辑框挡住表单时重开发表页。此时还没有点过「发表」。
            await tab.goto(CREATE);
            const fallback = await fillDraftSteps(tab, { ...plan, covers: null }, options);
            return { ...fallback, notes: [...notes, "封面没设上：无法关闭编辑框，已用平台默认封面"] };
          }
        }
      }
    }
  }

  step("填描述");
  await clickOn(tab, `(R) => R.querySelector('.input-editor')`, "视频描述");
  await tab.type(`${plan.description} `);
  step("填短标题");
  await clickOn(tab, `(R) => R.querySelector('input[placeholder*=短标题]')`, "短标题");
  await tab.type(plan.shortTitle);

  step("设置位置");
  await clickOn(tab, `(R) => R.querySelector('.position-display-wrap')`, "位置");
  // 下拉里的行是 .option-item，里面的文字不是点击目标。
  await clickOn(tab, `(R) => [...R.querySelectorAll('.option-item')].find((e) => e.offsetParent && e.innerText.trim().startsWith(${q(plan.location)}))`, plan.location);
  if (plan.aiMark) {
    step("设置视频标注");
    await clickOn(tab, leaf("选择视频标注"), "视频标注");
    await clickOn(tab, `(R) => [...R.querySelectorAll('.mark-tag-option')].find((e) => e.offsetParent && e.innerText.trim() === ${q(plan.aiMark)})`, plan.aiMark);
  }

  step("回读表单");
  const form = await readForm(tab);
  const wrong = [];
  if (squash(form.description) !== squash(plan.description)) wrong.push("描述没有填成要发的内容");
  if (squash(form.shortTitle) !== squash(plan.shortTitle)) wrong.push(`短标题没有填进去（现在是「${form.shortTitle ?? ""}」）`);
  if (!String(form.place ?? "").startsWith(plan.location)) wrong.push(`位置没有设成「${plan.location}」（现在是「${form.place ?? ""}」）`);
  if (plan.aiMark && !form.body.includes(plan.aiMark)) wrong.push(`视频标注没有设成「${plan.aiMark}」`);
  const over = form.body.match(/[^\n]*超过\d+字限制[^\n]*/);
  if (over) wrong.push(`表单有超长提示：${over[0]}`);
  if (wrong.length) throw new AdapterError("flaky_ui", `视频号表单回读对不上：${wrong.join("；")}`);

  return { form, notes };
}

const POST_LIST_RESPONSE = /^https:\/\/channels\.weixin\.qq\.com\/micro\/content\/cgi-bin\/mmfinderassistant-bin\/post\/post_list(?:[?#]|$)/;

function publicationPage() {
  if (location.pathname.includes("login")) return { login: true };
  const shadow = document.querySelector("wujie-app")?.shadowRoot;
  const dialogs = [document, shadow].flatMap((root) => [...(root?.querySelectorAll(
    'dialog[open], [role=dialog], [role=alertdialog], [aria-modal=true], .weui-desktop-dialog__bd',
  ) ?? [])]).filter((node) => node.checkVisibility());
  if (dialogs.length) return { dialog: dialogs.map((node) => node.innerText.trim()).filter(Boolean).join("\n") };
  return { list: location.pathname === "/platform/post/list" };
}

function containsCopy(value, expected) {
  if (typeof value === "string") return expected.has(squash(value));
  return value != null && typeof value === "object" && Object.values(value).some((part) => containsCopy(part, expected));
}

function findPublishedVideo(response, plan, clickedAt) {
  if (response?.errCode !== 0 || !Array.isArray(response.data?.list)) return null;
  const expected = new Set([squash(plan.description), squash(plan.shortTitle)].filter(Boolean));
  const matches = response.data.list.flatMap((item) => {
    const id = typeof item?.objectId === "string" || Number.isSafeInteger(item?.objectId) ? String(item.objectId).trim() : "";
    const time = String(item?.createTime ?? "");
    const at = /^\d{10}$/.test(time) ? Number(time) * 1000 : /^\d{13}$/.test(time) ? Number(time) : NaN;
    if (!id || !(at >= clickedAt) || !item.desc || typeof item.desc !== "object") return [];
    // 真机只确认 desc 是对象。用完整文案匹配其中的字符串，不依赖尚未核实的字段名或状态值。
    return containsCopy(item.desc, expected) ? [{ id }] : [];
  });
  return matches.length === 1 ? matches[0] : null;
}

export async function publishFilledForm(tab, plan, { step, signal, recordClick, listTimeoutMs = 60e3 }) {
  const point = await at(tab, `(R) => {
    const buttons = [...(R?.querySelectorAll('button') ?? [])].filter((e) => e.offsetParent && e.innerText.trim() === '发表');
    if (buttons.length !== 1) return null;
    const [button] = buttons;
    return button.disabled || button.getAttribute('aria-disabled') === 'true' ? null : button;
  }`);
  if (await tab.eval(ON_LOGIN)) throw new AdapterError("auth", EXPIRED);
  if (!point) throw new AdapterError("flaky_ui", "视频号助手页面上找不到可用的「发表」按钮");
  // 在鼠标点击前开始监听。只看页面自己发出的列表响应，不另造平台请求。
  const observer = await tab.observeJson(POST_LIST_RESPONSE);
  const nativeDialog = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const onAbort = () => aborted.reject(signal.reason);
  let stopped = false;
  signal?.addEventListener("abort", onAbort, { once: true });
  const off = tab.onEvent?.(({ method, params }) => {
    if (method === "Page.javascriptDialogOpening") nativeDialog.resolve({ dialog: params.message });
  });
  try {
    signal?.throwIfAborted();
    step("点「发表」");
    const clickedAt = recordClick();
    const read = async () => {
      await tab.click(point, { beforePress: () => signal?.throwIfAborted() });
      signal?.throwIfAborted();
      step("到「内容管理 → 视频」核对");
      const deadline = Date.now() + listTimeoutMs;
      while (!stopped) {
        const page = await tab.eval(publicationPage).catch(() => null);
        if (stopped) return null;
        if (page?.login || (page && Object.hasOwn(page, "dialog"))) return page;
        if (page?.list) {
          const response = (await observer.read()).at(-1)?.body;
          const match = findPublishedVideo(response, plan, clickedAt);
          if (match) return { match };
        }
        if (Date.now() >= deadline) throw new Error("等不到视频列表里本次发表的作品");
        await sleep(250);
      }
      return null;
    };
    return await Promise.race([read(), nativeDialog.promise, aborted.promise]);
  } finally {
    stopped = true;
    observer.close();
    signal?.removeEventListener("abort", onAbort);
    off?.();
  }
}
