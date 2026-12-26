import { readEnv } from "../../core/src/env.mjs";
// 抖音创作者中心的页面知识：地址、文案、选择器，以及在页面里执行的小函数。
//
// ported from dreammis/social-auto-upload@3847fff uploader/douyin_uploader/main.py
// （MIT，全文见仓库根的 THIRD_PARTY_NOTICES.md）。只搬上传、填表、封面和话题的页面知识：
//   · 上传页 / 发布页地址、上传控件、「重新上传」判上传完成、「上传失败」判失败
//   · 标题 input[placeholder*=填写作品标题]、正文 div.zone-container[contenteditable]
//   · 封面弹窗 div.dy-creator-content-modal、「完成」按钮禁用态、「请设置封面后再发布」兜底
//   · 清掉 shepherd 新手引导浮层、话题下拉浮层
// 不搬：扫码登录、验证码输入、登录态文件持久化、账号名、固定话题、固定等待秒数、
//   自主声明 / 合集 / 商品链接 / 平台定时发布。
//
// 这个文件是整个适配器里「唯一知道抖音页面长什么样」的地方：页面改版只改这里，流程在 index.mjs。
// 所有在页面里执行的函数都必须是顶层具名函数、自包含（会被序列化后送进页面，不能引用外面的变量）：
// 离线测试里的模拟页按函数名接管它们（test/sim-page.mjs），所以名字就是接口。

/** 创作者中心根地址。开发机测试时用 HIFABU_DOUYIN_BASE 指向本地模拟页，永远不要在开发机上指向真实站点。 */
export const DEFAULT_BASE = "https://creator.douyin.com";

export function baseUrl(env = process.env) {
  return String(readEnv("HIFABU_DOUYIN_BASE", env) || DEFAULT_BASE).replace(/\/+$/, "");
}

/** 地址是不是本机的模拟页（回环地址或 file://）。只有这种地址上才会真的走一遍彩排，真实站点上 dry-run 只出计划。 */
export function isLocalBase(base) {
  try {
    const u = new URL(base);
    return u.protocol === "file:" || ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}

export const urls = (base = baseUrl()) => ({
  upload: `${base}/creator-micro/content/upload`,
  manage: `${base}/creator-micro/content/manage`,
  home: `${base}/creator-micro/home`,
});

/**
 * 平台文案中英双匹配（adapter-contract 规则 5）。同一个账号可能被平台切语言；
 * 每一项都是「任一命中即可」。
 */
export const T = {
  reupload: ["重新上传", "Re-upload", "Reupload"],
  uploadFailed: ["上传失败", "Upload failed"],
  titleHint: ["填写作品标题", "作品标题", "Add a title", "Title"],
  coverEdit: ["编辑封面", "选择封面", "设置封面", "Edit cover", "Select cover", "Set cover"],
  coverPortrait: ["设置竖封面", "Portrait cover"],
  coverDone: ["完成", "Done"],
  coverCancel: ["取消", "Cancel"],
  coverClose: ["关闭", "Close"],
  coverConfirm: ["是否确认应用此封面？", "Apply this cover?"],
  confirm: ["确定", "确认", "OK", "Confirm"],
  publish: ["发布", "Publish", "Post"],
  publishSuccess: ["发布成功", "投稿成功", "Published successfully", "Successfully published", "Post published"],
  manage: ["内容管理", "作品管理", "Content management", "Works management"],
  worksTab: ["作品", "全部作品", "Works", "All works", "Posts", "All posts"],
  login: ["手机号登录", "扫码登录", "Log in", "Scan to log in"],
};

/**
 * 风控页面：验证码 / 滑块 / 操作太频繁。命中就立即停下、不重试（ACC-douyin-06）。
 * 登录页自己也有「验证码」字样，所以调用方必须先判登录页再判风控。
 */
export const RISK_PATTERNS = [
  "验证码",
  "滑块",
  "拖动.{0,6}验证",
  "安全验证",
  "请完成验证",
  "身份验证",
  "操作(太|过于)频繁",
  "请求(太|过于)频繁",
  "稍后再试",
  "captcha",
  "verify you are human",
  "too many (requests|attempts)",
];

/** 账号被限制（只读页面上出现的提示）。命中给「被限」，不当成登录过期。 */
export const LIMITED_PATTERNS = ["账号(已被|被)?(封禁|限制|冻结)", "账号存在(违规|异常)", "your account (has been|is) (restricted|suspended)"];

/** 浏览器视口：和 TikTok 一样固定尺寸，窄窗口会让封面弹窗的「完成」掉出视口。 */
export const VIEWPORT = Object.freeze({ width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });

// ------------------------------------------------------------------ 页面里执行的函数（自包含、具名）
// 约定：参数里的文案数组由外面传进来；返回值必须可 JSON 序列化；
// 函数之间不许互相调用（序列化后只有函数自己进页面，调用别的函数会 ReferenceError 被 waitFor 吞掉，
// 表现成「一直等不到」）——test/page-contract.test.mjs 用静态检查钉住这一条。

/** 上传页的文件控件表达式（给 tab.upload 用，必须求值成元素）。 */
export const UPLOAD_INPUT_EXPR = `document.querySelector("input.upload-btn-input, div[class^='container'] input[accept]") || document.querySelector("div[class^='container'] input[type='file']")`;

/** 封面弹窗里「上传封面」的文件控件：要取帧选择区那个，不是左边「AI 参考图」那个（SAU 踩过的坑）。 */
export const COVER_INPUT_EXPR = `(() => {
  const modal = document.querySelector("div.dy-creator-content-modal");
  if (!modal) return null;
  const hit = [...modal.querySelectorAll(".semi-upload")].find((u) => u.querySelector(".semi-upload-drag-area-main-text"));
  return (hit && hit.querySelector("input.semi-upload-hidden-input")) || [...modal.querySelectorAll("input.semi-upload-hidden-input")].pop() || null;
})()`;

/** 当前是登录页 / 登录弹层吗。 */
export function loginShown(texts, { dialogOnly = false } = {}) {
  if (/\/login/.test(location.pathname)) return true;
  return [...document.querySelectorAll("*")].some((e) => {
    if (!e.offsetParent || e.children.length !== 0 || !texts.includes((e.innerText || "").trim())) return false;
    // 作品标题也可能是登录文案。采集时只认登录弹层里的可见提示。
    return !dialogOnly || (e.closest('dialog[open], [role="dialog"], [aria-modal="true"], .semi-modal-content')
      && e.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
  });
}

/** 页面上有没有风控字样；有就返回命中的那段原文（给人话和截图旁证），没有返回空串。 */
export function riskText(patterns) {
  const text = document.body ? document.body.innerText : "";
  for (const p of patterns) {
    const m = text.match(new RegExp(p, "i"));
    if (m) return m[0];
  }
  return "";
}

/** 作品管理页翻页：把能滚的列表容器和整页滚到底，由页面自己请求下一页。不点任何东西。 */
export function scrollWorks() {
  const boxes = [...document.querySelectorAll("div, main, section, ul")].filter(
    (node) => node.scrollHeight > node.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(node).overflowY));
  for (const node of [...boxes, document.scrollingElement]) {
    if (!node) continue;
    node.scrollTo({ top: node.scrollHeight, behavior: "instant" });
    // 后台标签页要到下一次绘制才发滚动事件，这里直接补一个。
    if (document.hidden) (node === document.scrollingElement ? document : node).dispatchEvent(new Event("scroll", { bubbles: true }));
  }
}

export function pageText() {
  return document.body ? document.body.innerText : "";
}

export function uploadInputReady() {
  return Boolean(document.querySelector("input.upload-btn-input, div[class^='container'] input[accept], div[class^='container'] input[type='file']"));
}

export function onPublishPage() {
  return /\/content\/(publish|post\/video)/.test(location.pathname);
}

/** 上传进度：done = 出现「重新上传」；failed = 进度区出现「上传失败」。 */
export function uploadState(doneTexts, failTexts) {
  const card = [...document.querySelectorAll('[class^="long-card"] div')].some((e) => doneTexts.some((t) => (e.innerText || "").includes(t)));
  if (card) return "done";
  const fail = [...document.querySelectorAll("div.progress-div > div")].some((e) => failTexts.some((t) => (e.innerText || "").includes(t)));
  return fail ? "failed" : "";
}

export function uploadProgressText() {
  const progress = [...document.querySelectorAll('.progress-div, [class^="long-card"]')]
    .find((e) => e.offsetParent && /上传中|正在上传|处理中|正在处理|\buploading\b|\d\s*[%％]/i.test(e.innerText || ""));
  return progress?.innerText ?? "";
}

export function findTitleInput(hints) {
  return [...document.querySelectorAll("input")].find((e) => e.offsetParent && hints.some((h) => (e.placeholder || "").includes(h)));
}

export function titleInputReady(hints) {
  return [...document.querySelectorAll("input")].some((e) => e.offsetParent && hints.some((h) => (e.placeholder || "").includes(h)));
}

export function titleValue(hints) {
  const input = [...document.querySelectorAll("input")].find((e) => e.offsetParent && hints.some((h) => (e.placeholder || "").includes(h)));
  return input ? input.value : null;
}

/** 定位、清空断言和回读必须使用同一个可见的作品描述框。 */
export function descriptionEditor(action = "element") {
  const visible = (el) => el.getClientRects().length > 0 &&
    el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const selector = "div.zone-container[contenteditable]";
  const candidates = [...document.querySelectorAll(selector)].filter((el) => el.isContentEditable);
  const editor = candidates.find(visible);

  if (action === "evidence") {
    const editors = [...document.querySelectorAll("[contenteditable]")]
      .filter((el) => el.isContentEditable)
      .map((el) => ({ visible: visible(el), description: el.matches(selector) }));
    const candidate = editor ?? candidates[0];
    const html = (candidate?.parentElement ?? candidate)?.outerHTML;
    const limit = 12_000;
    return { editorCount: editors.length, editors, outerHTML: html?.slice(0, limit) ?? null, truncated: (html?.length ?? 0) > limit };
  }

  if (!editor) return null;
  if (action === "element") return editor;
  if (action === "ready") return true;

  let text = editor.innerText;
  // CSS 占位符不会出现在 innerText。页面用子元素渲染时，只去掉带占位标记的文案。
  for (const el of editor.querySelectorAll('[data-placeholder], [class*="placeholder" i]')) {
    if (!visible(el)) continue;
    const hint = el.innerText;
    if (hint && (el.matches('[class*="placeholder" i]') || (!el.isContentEditable && el.getAttribute("data-placeholder") === hint.trim()))) {
      text = text.replace(hint, "");
    }
  }
  if (action === "remaining" && text.replace(/\p{Cf}/gu, "").trim() === "") return "";
  return text;
}

/** 清掉会拦截点击的新手引导和话题下拉浮层（SAU 的做法）。 */
export function removeOverlays() {
  // 只删浮在页面上的层：抖音 2026-12 改版后，包着标题和作品描述的正常区块也叫 publish-mention-wrapper-*，
  // 按 class 一删就把表单删没了。所以带输入框 / 编辑器的元素一律不删，非浮层（static / relative）也不删。
  const sel = '.shepherd-element, .shepherd-modal-overlay-container, [class*="mention-wrapper"]';
  const list = [...document.querySelectorAll(sel)].filter((e) =>
    !e.querySelector('input, textarea, [contenteditable="true"], [contenteditable=""]') &&
    (e.className.toString().includes("shepherd") || ["fixed", "absolute"].includes(getComputedStyle(e).position)));
  list.forEach((e) => e.remove());
  return list.length;
}

/** 文案精确匹配的可点元素（按钮 / role=button），取最后一个可见的。 */
export function findButton(texts) {
  return [...document.querySelectorAll('button, [role="button"], div[class*="button"], span[class*="button"]')]
    .filter((e) => e.offsetParent && !e.matches(':disabled, [aria-disabled="true"], .semi-button-disabled') && texts.includes((e.innerText || "").trim()))
    .pop();
}

export function findLeaf(texts) {
  return [...document.querySelectorAll("*")].filter((e) => e.offsetParent && e.children.length === 0 && texts.includes((e.innerText || "").trim())).pop();
}

/** 封面区域：带 img 的 cover- 容器，没有就退到任意 cover 容器。 */
export function findCoverArea() {
  const withImg = [...document.querySelectorAll('[class*="cover-"]')].find((e) => e.querySelector("img") && e.offsetParent);
  return withImg || [...document.querySelectorAll('[class*="cover"]')].find((e) => e.offsetParent);
}

export function coverImageSrc() {
  const image = [...document.querySelectorAll('[class*="cover-"] img')]
    .find((e) => e.getClientRects().length && !e.closest(".dy-creator-content-modal"));
  return image?.currentSrc || image?.getAttribute("src") || "";
}

export function coverModalOpen() {
  return Boolean(document.querySelector("div.dy-creator-content-modal")?.getClientRects().length);
}

export function coverModalGone() {
  return !document.querySelector("div.dy-creator-content-modal")?.getClientRects().length;
}

/** 读取上传格或编辑画布。AI 推荐与胶片条使用各自的预览。 */
export function coverEditorState({ doneTexts, previousSources = [] } = {}) {
  const modal = document.querySelector("div.dy-creator-content-modal");
  if (!modal?.getClientRects().length) return doneTexts ? { closed: true } : null;
  const visible = (element) => element.getClientRects().length && getComputedStyle(element).visibility === "visible";
  const upload = [...modal.querySelectorAll(".semi-upload")].find((element) =>
    element.querySelector(".semi-upload-drag-area-main-text"));
  const tiles = [...modal.querySelectorAll('[class^="bg-"], [class*=" bg-"]')].filter((element) =>
    visible(element) && !element.closest('[class*="slider-preview-"]'));
  const namedTiles = tiles.filter((element) => upload?.contains(element) || /上传封面|upload cover/i.test(element.innerText));
  const uploadTiles = namedTiles.length ? namedTiles : tiles;
  if (doneTexts) {
    const done = [...modal.querySelectorAll('button, [role="button"]')].find((element) =>
      doneTexts.includes(element.innerText?.trim()) && visible(element) &&
      !element.matches(':disabled, [aria-disabled="true"], .semi-button-disabled') && getComputedStyle(element).pointerEvents !== "none");
    const busy = [upload, ...uploadTiles].some((element) => element && visible(element) && (
      /处理中|上传中|正在(?:上传|处理)|\b(?:processing|uploading)\b/i.test(element.innerText) ||
      element.matches('[aria-busy="true"]') || [...element.querySelectorAll('[aria-busy="true"]')].some(visible)
    ));
    if (!done || busy) return null;
  }

  const sources = uploadTiles.map((element) => getComputedStyle(element).backgroundImage.match(/^url\(["']?((?:data:image\/|blob:).+?)["']?\)$/)?.[1]).filter(Boolean);
  if (!doneTexts || !sources.some((source) => !previousSources.includes(source))) {
    const canvas = modal.querySelector("canvas.lower-canvas");
    if (canvas && visible(canvas) && canvas.width && canvas.height) {
      try {
        const image = canvas.toDataURL();
        const blank = document.createElement("canvas");
        blank.width = canvas.width;
        blank.height = canvas.height;
        if (image !== blank.toDataURL()) sources.push(image);
      } catch {
        // 跨域底图可能使画布不可读，仍可根据上传格回读。
      }
    }
    if (upload) {
      sources.push(...[...upload.querySelectorAll("img")]
        .filter((image) => visible(image) && image.complete && image.naturalWidth)
        .map((image) => image.currentSrc || image.src).filter(Boolean));
    }
  }
  if (!doneTexts) return { sources, dom: modal.outerHTML.slice(0, 8192) };
  const changed = sources.filter((source) => !previousSources.includes(source));
  return changed.length ? { sources: changed } : null;
}

export function findCoverControl({ texts, icon = false }) {
  const modal = document.querySelector("div.dy-creator-content-modal");
  if (!modal?.getClientRects().length) return null;
  const dialog = modal.closest('.semi-modal-content, [role="dialog"]') ?? modal;
  const selector = icon ? '.semi-modal-close, [aria-label], [title]' : 'button, [role="button"]';
  const control = [...dialog.querySelectorAll(selector)].find((element) => {
    if (!element.getClientRects().length || element.matches(':disabled, [aria-disabled="true"], .semi-button-disabled')) return false;
    const style = getComputedStyle(element);
    if (style.visibility !== "visible" || style.pointerEvents === "none") return false;
    if (icon) {
      return element.matches('.semi-modal-close') || [element.getAttribute("aria-label"), element.title]
        .some((label) => texts.some((text) => text.toLowerCase() === label?.trim().toLowerCase()));
    }
    return texts.includes(element.innerText?.trim());
  });
  if (control || !icon) return control;

  // 改版后标题栏的关闭图标可能没有文字、title 或无障碍名称。
  const bounds = modal.getBoundingClientRect();
  const upperRight = [...modal.querySelectorAll("svg")].map((element) => ({ element, bounds: element.getBoundingClientRect() }))
    .filter(({ element, bounds: rect }) => rect.width > 0 && rect.height > 0 && rect.width <= 48 && rect.height <= 48 &&
      rect.top >= bounds.top && rect.bottom <= bounds.top + Math.min(80, bounds.height / 4) &&
      rect.left >= bounds.left + bounds.width * 0.75 && rect.right <= bounds.right && getComputedStyle(element).visibility === "visible")
    .sort((a, b) => b.bounds.right - a.bounds.right || a.bounds.top - b.bounds.top)[0]?.element;
  const button = upperRight?.closest('button, [role="button"]');
  return button && modal.contains(button) ? button : upperRight;
}

export function findModalButton(texts) {
  return [...document.querySelectorAll('.semi-modal-content button, [role="dialog"] button')].filter((b) => b.offsetParent && texts.includes((b.innerText || "").trim())).pop();
}

export function textVisible(texts) {
  return [...document.querySelectorAll("*")].some((e) => e.offsetParent && e.children.length === 0 && texts.some((t) => (e.innerText || "").includes(t)));
}

export function findRecommendCover() {
  return [...document.querySelectorAll('[class^="recommendCover-"]')].find((e) => e.getClientRects().length);
}

export function titleEmpty(hints) {
  const input = [...document.querySelectorAll("input")].find((e) => e.offsetParent && hints.some((h) => (e.placeholder || "").includes(h)));
  return Boolean(input) && input.value === "";
}

/** 统一缩略图尺寸后比对颜色与比例，允许重新编码带来的小幅色差。 */
export async function coverImageSample({ encoded, source }) {
  let bitmap;
  const sample = (image) => {
    const width = image.naturalWidth ?? image.width;
    const height = image.naturalHeight ?? image.height;
    if (!width || !height) return null;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 16;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.imageSmoothingQuality = "high";
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return { ratio: width / height, pixels: [...context.getImageData(0, 0, canvas.width, canvas.height).data] };
  };
  try {
    if (encoded) {
      bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))]));
      return sample(bitmap);
    }
    const rendered = [...document.images].find((image) => image.currentSrc === source && image.complete && image.naturalWidth);
    if (rendered) {
      try { return sample(rendered); } catch { /* CDN 图片可尝试匿名加载以读取像素。 */ }
    }
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.src = source;
    let timer;
    try {
      return await Promise.race([
        image.decode().then(() => sample(image)),
        new Promise((resolve) => { timer = setTimeout(resolve, 750, null); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  } finally {
    bitmap?.close();
  }
}

/** 发布页跳走或出现成功提示后，仍须从作品列表回读。 */
export function publishOutcome(successTexts) {
  if (!/\/content\/(publish|post\/video)/.test(location.pathname)) return true;
  return [...document.querySelectorAll('[role="status"], [role="alert"], [class*="toast"], [class*="Toast"]')]
    .some((e) => e.getClientRects().length && successTexts.some((text) => (e.innerText || "").toLowerCase().includes(text.toLowerCase())));
}

export function findWorksTab({ manage: manageTexts, worksTab: worksTexts }) {
  const tabs = [...document.querySelectorAll('[role="tab"], [class*="tabs-tab"], nav button, nav span, nav a')];
  const onManage = /\/content\/manage/.test(location.pathname) ||
    [...document.querySelectorAll("h1,h2,nav a")].some((e) => manageTexts.includes(e.innerText.trim()));
  if (!onManage) return null;
  return tabs.find((e) => e.getClientRects().length && worksTexts.includes(e.innerText.trim()) &&
    e.getAttribute("aria-selected") !== "true" && e.getAttribute("aria-current") !== "page") ?? null;
}

/** 标题、时间和作品链接必须来自同一行。时间读不准时留给人核对。 */
export function publishedWork(title, clickedAt) {
  const compact = (text) => String(text ?? "").replace(/\s+/g, " ").trim();
  const want = compact(title);
  if (!want) return null;
  const matches = new Map();
  for (const link of document.querySelectorAll('a[href*="/video/"]')) {
    if (!link.getClientRects().length || !/^https?:$/.test(link.protocol)) continue;
    if (link.origin !== location.origin && !/(^|\.)douyin\.com$/i.test(link.hostname)) continue;
    const id = link.pathname.match(/^\/video\/([0-9]+)\/?$/)?.[1];
    if (!id) continue;
    const row = link.closest('li, tr, article, [role="row"], [class*="video-card"], [class*="videoCard"], [class*="video-item"], [class*="videoItem"]');
    if (!row) continue;
    const heading = row.querySelector('[data-title], [class*="title"], h2, h3') ?? link;
    if (!compact(heading.getAttribute("title") || heading.innerText).startsWith(want)) continue;

    const time = row.matches("[data-publish-time]") ? row : row.querySelector("[data-publish-time], time, [class*='publish-time'], [class*='publishTime']");
    let value = time?.getAttribute("data-publish-time") || time?.getAttribute("datetime") || compact(time?.innerText);
    if (!value) value = compact(row.innerText).match(/(?:发布于|发布时间|Published(?: at| on)?)[:：]?\s*(\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{2}:\d{2}(?::\d{2})?)/i)?.[1] ?? "";
    let at;
    if (/^\d{10}$/.test(value)) at = Number(value) * 1000;
    else if (/^\d{13}$/.test(value)) at = Number(value);
    else if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) at = Date.parse(value);
    else {
      const date = value.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{2}:\d{2}(?::\d{2})?)$/);
      if (date) at = Date.parse(date[1] + "-" + date[2].padStart(2, "0") + "-" + date[3].padStart(2, "0") + "T" + date[4] + "+08:00");
    }
    if (Number.isFinite(at) && at >= clickedAt) matches.set(id, { id, url: link.href });
  }
  return matches.size === 1 ? matches.values().next().value : null;
}

/** 体检页的状态：login / limited / risk / ready；页面还没渲染出来返回空串（继续等）。 */
export function homeState(loginTexts, limitedPatterns, riskPatterns) {
  const text = document.body ? document.body.innerText : "";
  const loginVisible =
    /\/login/.test(location.pathname) ||
    [...document.querySelectorAll("*")].some((e) => e.offsetParent && e.children.length === 0 && loginTexts.includes((e.innerText || "").trim()));
  if (loginVisible) return "login";
  for (const p of limitedPatterns) if (new RegExp(p, "i").test(text)) return "limited";
  for (const p of riskPatterns) if (new RegExp(p, "i").test(text)) return "risk";
  return /\/creator-micro\//.test(location.pathname) && text.trim().length > 20 ? "ready" : "";
}
