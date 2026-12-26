// 抖音适配器：用发布机上用户自己已登录的 Chrome 驱动创作者中心发布页，直接发布并回读作品。
//
// ported from dreammis/social-auto-upload@3847fff uploader/douyin_uploader/main.py
// （MIT，全文与移植范围见仓库根的 THIRD_PARTY_NOTICES.md；按 ADR-0002 §4.1 方式 B 带声明移植）。
// 只搬上传、填表、封面、话题这部分页面流程，用现有 driver-browser 重写；不走 Python sidecar。
// 不搬扫码、验证码输入、cookie 持久化：登录由用户在发布机的 Chrome 里登录一次解决，
// 账号 id 来自 account 行，登录态在该账号自己的 Chrome profile 里，适配器不写死任何账号。
//
// 预约发由 core 到点执行，发布后须在内容管理的作品列表回读。
//
// 这个平台最脆的三处（也是保留超时与逐步回读的原因）：
//   1. 发布页的表单要等视频开始上传才渲染，标题 input 与正文编辑器出现得晚；
//   2. 封面弹窗里有两个上传控件，传错那个封面就不会生效，「完成」还会一直灰着；
//   3. 风控页面（验证码 / 滑块 / 操作太频繁）一旦出现必须立即停手，不能重试。

import { cancelQrLogin, loginQr, qrLoginStatus, takeQrVerification, QR_LOGIN } from "./login.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { emit, newId } from "../../core/src/index.mjs";
import { dailyCollectPages } from "../../core/src/collect-plan.mjs";
import { BUILTIN_COVER_SLOTS } from "../../core/src/plan-rules.mjs";
import { AdapterError, toAdapterError } from "../../core/src/errors.mjs";
import { getAccount, getPublish } from "../../core/src/store.mjs";
import { uploadPercent, uploadProgressReporter } from "../../core/src/publish-flow.mjs";
import * as realDriver from "../../driver-browser/src/index.mjs";
import { createWebList, listTimestamp, RISK_TEXT } from "../../driver-browser/src/web-list.mjs";
import { createBrowserSample } from "../../driver-browser/src/web-sample.mjs";
import * as page from "./page.mjs";
import { COVER_EXTENSIONS, MAX_TOPICS, VIDEO_EXTENSIONS, compact, planDraft, requireMedia, squash } from "./plan.mjs";
import * as ledger from "./state.mjs";

export { planDraft, MAX_TITLE_CHARS, MAX_TOPICS, normaliseTopics } from "./plan.mjs";

const PLATFORM = "douyin";
/** 登录窗口的地址要含这个站点的主机名（默认 creator.douyin.com；HIFABU_DOUYIN_BASE 指向模拟页时跟着变）。 */
const hostMatcher = (base) => {
  try {
    return new RegExp(new URL(base).hostname.replace(/\./g, "\\."));
  } catch {
    return null;
  }
};
const LOGIN_DETAIL = "抖音登录过期：到系统页点「在发布机上打开登录窗口」，在窗口里登录一次后重试";

const CHECK_WORKS = "请到抖音「内容管理 → 作品」核对这条是否已发出";

/** 独立调用的视频上传上限 20 分钟，进发布页和发布判定各 3 分钟。 */
export const TIMEOUTS = Object.freeze({ upload: 20 * 60e3, publishPage: 3 * 60e3, publish: 3 * 60e3, element: 30e3, coverModal: 5e3, coverDone: 15e3, coverClose: 10e3, coverPreview: 10e3 });
/** 话题输入后等建议列表稳定再打空格（规则 8）；动画级过渡等待（driver-api §4 允许）。 */
export const SETTLE = Object.freeze({ topicMs: 700, afterTopicMs: 300, afterClickMs: 900, pollMs: 2000, coverPollMs: 500 });

/** 内容管理页拉作品列表的接口（2026-12 改版后列表行里没有作品链接，只能从接口认作品）。 */
const WORK_LIST_PATH = "/janus/douyin/creator/pc/work_list";
export const WORK_LIST_API = new RegExp(WORK_LIST_PATH);
const CREATOR_HOST = "creator.douyin.com";
const isWorkListEndpoint = ({ pathname }) => pathname === WORK_LIST_PATH || pathname === WORK_LIST_PATH + "/";

/**
 * 在 work_list 接口的返回里找刚发的那条：标题对得上（item_title 等于标题，或 desc 以标题开头），
 * 发布时间（create_time，秒）不早于点击时刻减 60 秒（两边时钟差）。只认唯一一条，多条或没有都返回 null。
 * 这是 Node 侧的纯函数，不进页面。
 */
export function workFromList(bodies, title, clickedAt) {
  const compact = (text) => String(text ?? "").replace(/\s+/g, " ").trim();
  const want = compact(title);
  if (!want) return null;
  const since = Math.floor(clickedAt / 1000) - 60;
  const hits = new Map();
  for (const body of bodies ?? []) {
    for (const item of body?.aweme_list ?? []) {
      const id = String(item?.aweme_id ?? item?.status?.aweme_id ?? "");
      if (!/^[0-9]+$/.test(id)) continue;
      const named = compact(item.item_title) === want || compact(item.desc).startsWith(want);
      if (!named || !(Number(item.create_time) >= since)) continue;
      hits.set(id, { id, url: `https://www.douyin.com/video/${id}` });
    }
  }
  return hits.size === 1 ? hits.values().next().value : null;
}

/** 接口文字明确说没登录时才算登录失效，单凭业务码不算。 */
const SIGNED_OUT_TEXT = /未登录|请先登录|登录(?:已)?(?:过期|失效)/;
const LIST_METRICS = { play: "play_count", like: "digg_count", comment: "comment_count", share: "share_count", fav: "collect_count", forward: "forward_count" };

/** 作品管理页自己请求回来的一页。响应里没有的字段不写。 */
export function parseWorkPage(body) {
  const code = body?.status_code;
  if (code !== 0 && SIGNED_OUT_TEXT.test(String(body?.status_msg ?? ""))) {
    return { posts: [], error: new AdapterError("auth", LOGIN_DETAIL) };
  }
  if (Number.isFinite(Number(code)) && Number(code) !== 0) {
    const error = new AdapterError("platform_reject", `抖音作品列表返回错误码 ${Number(code)}，本次采集已停止`);
    error.platformCode = `douyin_work_list_${Number(code)}`;
    error.quiet = true;
    return { posts: [], error };
  }
  if (code !== 0 || !Array.isArray(body.aweme_list)) return null;
  const posts = [];
  for (const item of body.aweme_list) {
    const id = String(item?.aweme_id ?? item?.status?.aweme_id ?? "");
    if (!/^[0-9]+$/.test(id)) continue;
    const metrics = {};
    for (const [key, field] of Object.entries(LIST_METRICS)) {
      const value = item.statistics?.[field];
      if (value != null && value !== "" && Number.isFinite(Number(value))) metrics[key] = Number(value);
    }
    const title = item.item_title || item.desc;
    posts.push({
      externalId: id,
      url: `https://www.douyin.com/video/${id}`,
      ...(title && { title }),
      ...(item.desc && { description: item.desc }),
      publishedAt: listTimestamp(item.create_time),
      pinned: item.is_top === 1 || item.is_top === true,
      source: "intercept",
      metrics,
    });
  }
  return { posts, hasMore: !(body.has_more === false || body.has_more === 0) };
}

function unconfirmed(detail, cause) {
  const err = new AdapterError("result_unconfirmed", `${detail}。${CHECK_WORKS}，核对前别重发。`, { cause });
  if (cause?.pause) {
    err.pause = cause.pause;
    err.platformCode = cause.platformCode;
  }
  return err;
}

const clickRecorded = () => unconfirmed("这条之前已经点过发布，结果没确认到");

function sameCover(actual, expected) {
  if (!actual || Math.abs(actual.ratio / expected.ratio - 1) > 0.02) return false;
  const differences = actual.pixels.map((pixel, index) => Math.abs(pixel - expected.pixels[index]));
  return differences.every((value) => value <= 32) &&
    differences.reduce((sum, value) => sum + value, 0) <= 4 * differences.length;
}

function recordCoverOutcome(publishId, outcome, payload) {
  const type = `publish.${outcome}`;
  const event = { type, publishId, payload, severity: outcome === "cover_not_set" ? "warn" : "info" };
  // core 会从 notes 再记一条摘要。首条复用同一个键，后续重试保留各自的现场。
  const dedupeKey = `publish:${publishId}:${outcome}`;
  if (!emit({ ...event, dedupeKey })) emit({ ...event, dedupeKey: `${dedupeKey}:${newId("attempt")}` });
}

/**
 * 工厂函数：driver、sleep / now 和取样等待时间可注入，离线测试用 stub driver 替换真实 Chrome，
 * 默认导出的适配器用真实 driver-browser。流程只有这一份，测试跑的就是生产代码。
 */
export function createAdapter({
  driver = realDriver, sleep = driver.sleep, now = Date.now, env = process.env,
  sampleTiming: { pollMs, settleMs } = {},
} = {}) {
  const open = (options) => driver.openAccount({ ...options, network: "direct", platformLabel: "抖音" });
  // ---------------------------------------------------------------- 取证与错误

  async function capture(tab, accountId, tag) {
    if (!tab || !accountId) return null;
    try {
      const path = driver.evidencePath(accountId, tag);
      writeFileSync(path, await tab.screenshot());
      return { screenshot: path };
    } catch {
      // 截图尽力而为：连页面都没了，也必须把原始错误抛出去，不能用截图失败盖掉它。
      return null;
    }
  }

  async function withEvidence(tab, accountId, tag, err) {
    const wrapped = toAdapterError(err);
    if (wrapped.evidence?.screenshot) return wrapped;
    const shot = await capture(tab, accountId, tag);
    if (shot) wrapped.evidence = { ...(wrapped.evidence ?? {}), ...shot };
    return wrapped;
  }

  async function withDescriptionEvidence({ tab, accountId }, err) {
    const wrapped = toAdapterError(err);
    wrapped.evidence = { ...wrapped.evidence, kind: "douyin_description" };
    try {
      const snapshot = await tab.eval(page.descriptionEditor, "evidence");
      const path = driver.evidencePath(accountId, "douyin-description").replace(/\.png$/, ".json");
      writeFileSync(path, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
      wrapped.evidence.description = path;
    } catch {
      // 保留原始错误；发布的外层仍会尝试截图。
    }
    return wrapped;
  }

  async function captureCoverFailure({ tab, accountId }, previousDom) {
    const evidence = await capture(tab, accountId, "douyin-cover-failed") ?? {};
    const snapshot = await tab.eval(page.coverEditorState).catch(() => null);
    const dom = snapshot?.dom || previousDom;
    if (dom) {
      try {
        const path = driver.evidencePath(accountId, "douyin-cover-dialog").replace(/\.png$/, ".txt");
        writeFileSync(path, dom, { mode: 0o600 });
        evidence.dialog = path;
      } catch {
        // 截图或 DOM 取证失败时，事件仍保留原始封面错误。
      }
    }
    return evidence;
  }

  /** 驱动抛的普通 Error 翻成 flaky_ui：「页面没按预期走」不能被记成未知错误。 */
  async function uiStep(what, fn) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof AdapterError) throw err;
      throw new AdapterError("flaky_ui", `${what}失败：${err?.message ?? err}`, { cause: err });
    }
  }

  function riskError(hit, where) {
    const until = ledger.nextLocalMidnight(now());
    const err = new AdapterError(
      "platform_reject",
      `抖音要你在发布机的窗口里手动过一下验证（${where}，页面提示：「${String(hit).slice(0, 40)}」）：已立即停下、没有重试，这个账号暂停到明天零点`,
    );
    err.platformCode = "douyin_risk_control";
    err.pause = { code: "douyin_risk_control", until };
    return err;
  }

  const ctxOf = (tab, accountId) => ({ tab, accountId });

  /** 作品列表采集：开作品管理页，只读页面自己的请求，靠滚动翻页。 */
  function workList() {
    const base = page.baseUrl(env);
    const origin = new URL(base).origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return createWebList({
      platform: PLATFORM,
      label: "抖音",
      url: page.urls(base).manage,
      responsePattern: new RegExp(`^${origin}${WORK_LIST_PATH}/?(?:\\?|$)`),
      parsePage: parseWorkPage,
      nextPage: (tab) => () => tab.eval(page.scrollWorks),
      loginDetail: LOGIN_DETAIL,
      maxPages: dailyCollectPages(PLATFORM),
      riskPattern: new RegExp(`${RISK_TEXT.source}|身份验证`, "i"),
      riskError: () => riskError("需要验证", "作品管理页"),
      signedOut: (tab) => tab.eval(page.loginShown, page.T.login, { dialogOnly: true }),
      captureError: (tab, accountId) => capture(tab, accountId, "douyin-list"),
    }, { open });
  }

  /** 每次页面发生变化之后都要问一句：被踢回登录页了吗、撞上风控了吗。先判登录（登录页自己也有「验证码」字样）。 */
  async function guard({ tab }, where) {
    if (await tab.eval(page.loginShown, page.T.login).catch(() => false)) throw new AdapterError("auth", LOGIN_DETAIL);
    const hit = await tab.eval(page.riskText, page.RISK_PATTERNS).catch(() => "");
    if (hit) throw riskError(hit, where);
  }

  const pointOrNull = async (tab, find, ...args) => {
    try {
      return await tab.point(find, ...args);
    } catch {
      return null;
    }
  };

  async function clickOn(tab, find, arg, what) {
    const point = await pointOrNull(tab, find, arg);
    if (!point) throw new AdapterError("flaky_ui", `抖音创作者中心上找不到「${what}」，页面可能改版了`);
    await tab.click(point);
    await sleep(SETTLE.afterClickMs);
  }

  function checkAbort(signal) {
    if (signal?.aborted) throw new AdapterError("timeout", "发布被总时限中止：已关闭浏览器，可以重试");
  }

  // ---------------------------------------------------------------- 账号查询

  function accountOf(publishId, previewAccountId) {
    if (publishId) {
      const row = getPublish(publishId);
      if (!row) throw new AdapterError("unknown", `找不到发布：${publishId}`);
      if (row.platform !== PLATFORM) throw new AdapterError("unknown", `账号 ${row.account_id} 不是抖音`);
      return row;
    }
    if (!previewAccountId) return null;
    const row = getAccount(previewAccountId);
    if (row && row.platform !== PLATFORM) throw new AdapterError("unknown", `账号 ${row.id} 不是抖音`);
    return row ? { account_id: row.id } : null;
  }

  // ---------------------------------------------------------------- 页面步骤

  async function uploadVideo(ctx, asset, signal) {
    const { tab } = ctx;
    const links = page.urls(page.baseUrl(env));
    await uiStep("打开抖音上传页", () => tab.goto(links.upload, { waitUntil: "domcontentloaded" }));
    await guard(ctx, "上传页");
    try {
      await tab.waitFor(page.uploadInputReady, [], { timeout: 60e3, what: "抖音上传页的文件控件" });
    } catch (err) {
      // 等不到上传控件：多半是被踢回登录页或撞上风控，先问一遍，问不出来才算页面改版。
      await guard(ctx, "上传页");
      throw new AdapterError("flaky_ui", "抖音上传页没有出现文件控件，页面可能改版了", { cause: err });
    }
    await uiStep("上传视频", () => tab.upload(page.UPLOAD_INPUT_EXPR, [asset]));

    // 上传后进发布页：地址变化 + 风控 / 登录守卫，一起轮询。
    const end = now() + TIMEOUTS.publishPage;
    for (;;) {
      checkAbort(signal);
      if (await tab.eval(page.onPublishPage).catch(() => false)) break;
      await guard(ctx, "上传后");
      if (now() > end) throw new AdapterError("flaky_ui", "视频选好了，三分钟内没有进到抖音发布页");
      await sleep(SETTLE.afterClickMs);
    }
  }

  async function fillTitle(ctx, title) {
    const { tab } = ctx;
    const hints = page.T.titleHint;
    await uiStep("等标题输入框", () => tab.waitFor(page.titleInputReady, [hints], { timeout: TIMEOUTS.upload, every: 1000, what: "标题输入框（视频开始上传后才出现）" }));
    await clickOn(tab, page.findTitleInput, hints, "作品标题");
    await uiStep("清空标题", async () => {
      await tab.selectAll();
      await tab.key("Backspace", "Backspace", 8);
      await tab.waitFor(page.titleEmpty, [hints], { timeout: 2000, every: 100, what: "标题清空" });
    });
    await tab.type(title);
    const shown = await tab.eval(page.titleValue, hints);
    if (compact(shown) !== compact(title)) throw new AdapterError("flaky_ui", `作品标题没有填对，现在是：${String(shown ?? "").slice(0, 80)}`);
  }

  async function fillDescription(ctx, { body, topics }) {
    const { tab } = ctx;
    const missingEditor = (cause) => new AdapterError("flaky_ui", "找不到作品描述框", { cause });
    const readDescription = async () => {
      const text = await tab.eval(page.descriptionEditor, "text");
      if (text == null) throw missingEditor();
      return text;
    };
    try {
      await tab.waitFor(page.descriptionEditor, ["ready"], { timeout: TIMEOUTS.element, what: "作品描述框" });
    } catch (err) {
      throw missingEditor(err);
    }
    const point = await pointOrNull(tab, page.descriptionEditor);
    if (!point) throw missingEditor();
    await tab.click(point);
    await sleep(SETTLE.afterClickMs);
    await uiStep("清空作品描述", () => tab.clear(page.descriptionEditor, { args: ["remaining"], what: "作品描述框" }));

    const lines = body ? body.split("\n") : [];
    for (const [i, line] of lines.entries()) {
      if (i) await tab.key("Enter", "Enter", 13);
      if (line) await tab.type(line);
    }
    if (body && topics.length) await tab.key("Enter", "Enter", 13);

    // 话题逐个输入并回读：建议列表会吃掉紧跟着的空格，等它稳定再补空格（规则 8）。
    for (const topic of topics) {
      await tab.type(`#${topic}`);
      await sleep(SETTLE.topicMs);
      await tab.type(" ");
      await sleep(SETTLE.afterTopicMs);
      const typed = await readDescription();
      if (!squash(typed).includes(`#${topic}`)) {
        throw new AdapterError("flaky_ui", `话题「#${topic}」没有填进作品描述，现在是：${String(typed).slice(0, 200)}`);
      }
    }
    await tab.key("Escape", "Escape", 27); // 收起话题下拉，避免浮层挡住后面的点击
    await tab.eval(page.removeOverlays).catch(() => 0);

    const typed = squash(await readDescription());
    const head = [...squash(body)].slice(0, 40).join("");
    if ((head && !typed.includes(head)) || topics.some((t) => !typed.includes(`#${t}`))) {
      throw new AdapterError("flaky_ui", `作品描述没有填对，现在是：${typed.slice(0, 300)}`);
    }
  }

  async function waitUploadDone(ctx, signal, onUploadProgress) {
    const { tab } = ctx;
    const end = signal && onUploadProgress ? Infinity : now() + TIMEOUTS.upload;
    const report = uploadProgressReporter(onUploadProgress, now);
    for (;;) {
      checkAbort(signal);
      const state = await tab.eval(page.uploadState, page.T.reupload, page.T.uploadFailed).catch(() => "");
      if (state === "done") return;
      if (state === "failed") {
        const body = await tab.eval(page.pageText).catch(() => "");
        if (/不支持|格式|时长|大小|unsupported/i.test(body)) throw new AdapterError("asset_invalid", "抖音拒收这个视频（格式、时长或大小不符）");
        throw new AdapterError("flaky_ui", "抖音页面提示视频上传失败");
      }
      await guard(ctx, "视频上传中");
      if (onUploadProgress) {
        const text = await tab.eval(page.uploadProgressText).catch(() => "");
        checkAbort(signal);
        report(text ? uploadPercent(text) : undefined);
      }
      if (now() > end) throw new AdapterError("flaky_ui", "20 分钟内没有等到抖音视频上传完成");
      await sleep(SETTLE.pollMs); // 轮询间隔，不是同步手段：同步靠上面的 uploadState
    }
  }

  async function waitForCoverDone({ tab }, previousSources, signal, readySources = []) {
    const end = now() + TIMEOUTS.coverDone;
    for (;;) {
      checkAbort(signal);
      const state = await tab.eval(page.coverEditorState, { doneTexts: page.T.coverDone, previousSources });
      if (state?.closed || state?.sources.some((source) => readySources.includes(source))) return state;
      if (now() >= end) throw new AdapterError("flaky_ui", "抖音封面预览和「完成」按钮没有就绪");
      readySources = state?.sources ?? [];
      await sleep(SETTLE.coverPollMs); // 预览换上且按钮可用后，留 500 ms 给页面处理，再复查。
    }
  }

  async function waitForCoverClose(ctx, signal) {
    const { tab } = ctx;
    const end = now() + TIMEOUTS.coverClose;
    let confirmed = false;
    for (;;) {
      checkAbort(signal);
      if (await tab.eval(page.coverModalGone)) return true;
      if (now() >= end) return false;
      // 有些页面在「完成」后还会要求二次确认，仍在封面弹窗的范围内找。
      if (!confirmed) {
        const point = await pointOrNull(tab, page.findCoverControl, { texts: page.T.confirm });
        if (point) {
          await tab.click(point);
          confirmed = true;
        }
      }
      await sleep(SETTLE.coverPollMs);
    }
  }

  async function setCover(ctx, cover, signal, rememberDialog) {
    const { tab } = ctx;
    const before = await tab.eval(page.coverImageSrc);
    const expected = await tab.eval(page.coverImageSample, { encoded: readFileSync(cover).toString("base64") });
    if (!expected) throw new AdapterError("asset_invalid", "无法读取要上传的抖音封面图片");
    await tab.eval(page.removeOverlays).catch(() => 0); // 新手引导浮层会拦截封面点击
    let opened = false;
    for (let attempt = 0; attempt < 5 && !opened; attempt++) {
      checkAbort(signal);
      const point = (await pointOrNull(tab, page.findLeaf, page.T.coverEdit)) ?? (await pointOrNull(tab, page.findCoverArea));
      if (!point) {
        await sleep(SETTLE.afterClickMs);
        continue;
      }
      await tab.click(point);
      opened = await tab.waitFor(page.coverModalOpen, [], { timeout: TIMEOUTS.coverModal, what: "封面弹窗" }).then(() => true, () => false);
    }
    if (!opened) throw new AdapterError("flaky_ui", "抖音封面弹窗打不开：入库封面没有设上，页面可能改版了");

    const portrait = await pointOrNull(tab, page.findLeaf, page.T.coverPortrait);
    if (portrait) {
      await tab.click(portrait);
      await sleep(SETTLE.afterClickMs);
    }
    const snapshot = await tab.eval(page.coverEditorState);
    if (!snapshot) throw new AdapterError("flaky_ui", "上传封面前抖音封面弹窗已关闭");
    rememberDialog(snapshot.dom);
    await uiStep("上传封面", () => tab.upload(page.COVER_INPUT_EXPR, [cover]));
    const verifiedSources = new Set();
    let closed = false;
    for (let attempt = 0; attempt < 3 && !closed; attempt++) {
      const ready = await waitForCoverDone(ctx, snapshot.sources, signal);
      if (ready.closed) {
        closed = true;
        break;
      }
      rememberDialog((await tab.eval(page.coverEditorState))?.dom);
      for (const source of ready.sources) {
        if (!verifiedSources.has(source) && sameCover(await tab.eval(page.coverImageSample, { source }), expected)) {
          verifiedSources.add(source);
        }
      }
      checkAbort(signal);
      await guard(ctx, "设置封面");
      const current = await waitForCoverDone(ctx, snapshot.sources, signal, ready.sources);
      if (current.closed) {
        closed = true;
        break;
      }
      const point = await pointOrNull(tab, page.findCoverControl, { texts: page.T.coverDone });
      if (point) await tab.click(point);
      else if (!(await tab.eval(page.coverModalGone))) {
        throw new AdapterError("flaky_ui", "抖音封面弹窗的「完成」按钮已不可用");
      }
      closed = await waitForCoverClose(ctx, signal);
    }
    if (!closed) throw new AdapterError("flaky_ui", "抖音封面弹窗点了「完成」仍没有关闭：封面可能没设上");

    const end = now() + TIMEOUTS.coverPreview;
    for (;;) {
      checkAbort(signal);
      const source = await tab.eval(page.coverImageSrc);
      if (source && source !== before) {
        const verified = verifiedSources.has(source) || sameCover(await tab.eval(page.coverImageSample, { source }), expected);
        if (verified && source === await tab.eval(page.coverImageSrc) && now() <= end) return;
      }
      const remaining = end - now();
      if (remaining <= 0) throw new AdapterError("flaky_ui", "封面弹窗关了，但页面上的封面没有换成上传的图");
      await sleep(Math.min(SETTLE.coverPollMs, remaining));
    }
  }

  async function dismissCover(ctx, signal) {
    const { tab } = ctx;
    const controls = [{ texts: page.T.coverCancel }, { texts: page.T.coverClose }, { texts: page.T.coverClose, icon: true }];
    for (const control of [...controls, null]) {
      checkAbort(signal);
      if (await tab.eval(page.coverModalGone)) return true;
      if (control) {
        const point = await pointOrNull(tab, page.findCoverControl, control);
        if (!point) continue;
        await tab.click(point).catch(() => {}); // 元素重绘时接着试下一个关闭方式。
      } else {
        await tab.key("Escape", "Escape", 27).catch(() => {});
      }
      const closed = await tab.waitFor(page.coverModalGone, [], { timeout: TIMEOUTS.coverModal, what: "取消封面编辑" }).catch(() => false);
      if (closed) return true;
      await guard(ctx, "取消封面编辑");
    }
    return false;
  }

  /** 没有选定的封面时，使用平台已有的默认封面或推荐封面。 */
  async function applyDefaultCover(ctx) {
    const { tab } = ctx;
    if (await tab.eval(page.coverImageSrc)) return;
    const point = await pointOrNull(tab, page.findRecommendCover);
    if (!point) return;
    await tab.click(point);
    await sleep(SETTLE.afterClickMs);
    if (await tab.eval(page.textVisible, page.T.coverConfirm)) {
      await clickOn(tab, page.findModalButton, page.T.confirm, "确认应用封面");
    }
    if (!(await tab.eval(page.coverImageSrc))) throw new AdapterError("flaky_ui", "抖音推荐封面没有设上");
  }

  async function waitAfterClick(ctx, signal, where, timeout, read, missing) {
    const end = now() + timeout;
    for (;;) {
      checkAbort(signal);
      await guard(ctx, where);
      const result = await read(ctx.tab).catch(() => null); // SPA 导航时页面上下文可能暂时消失。
      if (result) {
        await guard(ctx, where);
        return result;
      }
      if (now() >= end) {
        if (missing) throw new Error(missing);
        return null;
      }
      await sleep(SETTLE.afterClickMs);
    }
  }

  async function readPublishedWork(ctx, title, sinceMs, signal, missing) {
    const { tab } = ctx;
    const manage = page.urls(page.baseUrl(env)).manage;
    // 先读作品列表接口：2026-12 改版后列表行里没有作品链接，只有接口里有作品 id。
    // 刚发的作品可能要过一会儿才进列表，所以最多重开三次内容管理页。
    if (typeof tab.collectJson === "function") {
      for (let attempt = 0; attempt < 3; attempt++) {
        checkAbort(signal);
        let frames = [];
        try {
          frames = await tab.collectJson(WORK_LIST_API, () => tab.goto(manage, { waitUntil: "domcontentloaded" }), {
            timeout: 10e3,
            signal,
            until: (found) => Boolean(workFromList(found.map(({ body }) => body), title, sinceMs)),
          });
        } catch (err) {
          if (signal?.aborted) throw err;
        }
        await guard(ctx, "内容管理");
        const hit = workFromList(frames.map(({ body }) => body), title, sinceMs);
        if (hit) return hit;
        if (!frames.length) break; // 页面没调这个接口（旧版或模拟页），改用页面上的作品链接
        await sleep(SETTLE.pollMs);
      }
    }
    await tab.goto(manage, { waitUntil: "domcontentloaded" });
    await guard(ctx, "内容管理");
    const works = await pointOrNull(tab, page.findWorksTab, page.T);
    if (works) await tab.click(works);
    return waitAfterClick(ctx, signal, "内容管理 → 作品", TIMEOUTS.element,
      (tab) => tab.eval(page.publishedWork, title, sinceMs), missing);
  }

  async function verifyPublish({ accountId, copy, sinceMs }) {
    const tab = await open({ accountId });
    try {
      return await readPublishedWork(ctxOf(tab, accountId), planDraft(copy).title, sinceMs ?? Number.MAX_SAFE_INTEGER);
    } catch (error) {
      throw await withEvidence(tab, accountId, "douyin-verify-publish", error);
    } finally {
      await tab.close().catch(() => {});
    }
  }

  async function publishAndVerify(ctx, { publishId, title, signal, step }) {
    const { tab } = ctx;
    await tab.eval(page.removeOverlays).catch(() => 0);
    const point = await pointOrNull(tab, page.findButton, page.T.publish);
    await guard(ctx, "点发布前");
    if (!point) throw new AdapterError("flaky_ui", "抖音创作者中心上找不到可用的「发布」按钮，页面可能改版了");
    step("点「发布」");
    checkAbort(signal);
    const clickedAt = now();
    if (!ledger.recordPublishClick(publishId, clickedAt)) throw clickRecorded();
    try {
      await tab.click(point);
      await waitAfterClick(ctx, signal, "点发布之后", TIMEOUTS.publish,
        (tab) => tab.eval(page.publishOutcome, page.T.publishSuccess), "没有等到抖音跳转或显示发布成功");

      step("到「内容管理 → 作品」核对");
      return await readPublishedWork(ctx, title, clickedAt, signal, "抖音那边没核对到这一条");
    } catch (err) {
      throw unconfirmed(`已点发布，${err?.code === "timeout" ? "回读已经超时" : err?.message ?? "回读失败"}`, err);
    }
  }

  // 彩排和真发共用发布前的填表及回读步骤，彩排在实际点击发布前返回截图。
  async function run({ tab, accountId, plan, asset, cover, notes, signal, onStep, onUploadProgress, publishId, dryRun }) {
    const ctx = ctxOf(tab, accountId);
    const steps = [];
    const step = (name) => {
      steps.push(name);
      onStep?.(name);
    };
    checkAbort(signal);
    await uiStep("设置视口", () => tab.send("Emulation.setDeviceMetricsOverride", page.VIEWPORT));

    step("打开上传页并选择视频");
    await uploadVideo(ctx, asset, signal);
    step("填写标题");
    await fillTitle(ctx, plan.title);
    step("填写正文与话题");
    try {
      await fillDescription(ctx, plan);
    } catch (err) {
      throw await withDescriptionEvidence(ctx, err);
    }
    step("等视频上传完成");
    await waitUploadDone(ctx, signal, onUploadProgress);
    if (cover) {
      step("设置封面");
      let dialogDom = "";
      let coverSet = false;
      try {
        await setCover(ctx, cover, signal, (dom) => { if (dom) dialogDom = dom; });
        coverSet = true;
      } catch (err) {
        checkAbort(signal);
        await guard(ctx, "设置封面");
        const evidence = await captureCoverFailure(ctx, dialogDom);
        const message = `封面没设上：${err.message}`;
        if (!dryRun) recordCoverOutcome(publishId, "cover_not_set", { code: "cover_not_set", platform: PLATFORM, message, evidence });
        notes.push(message);
        if (!(await dismissCover(ctx, signal))) {
          checkAbort(signal);
          const blocked = new AdapterError("flaky_ui", "抖音封面弹窗关不掉，没有发布", { cause: err, evidence });
          if (!dryRun) emit({
            type: "publish.attempt_failed", severity: "warn", publishId,
            payload: { error_code: blocked.code, message: blocked.message, evidence },
          });
          throw blocked;
        }
      }
      if (coverSet && !dryRun) {
        recordCoverOutcome(publishId, "cover_set", { filename: basename(cover) });
      }
    }
    await applyDefaultCover(ctx);
    await guard(ctx, "发布前");

    if (dryRun) {
      const shot = await capture(tab, accountId, "douyin-dry-run");
      return { steps, evidence: shot ?? undefined };
    }

    return publishAndVerify(ctx, { publishId, title: plan.title, signal, step });
  }

  // ---------------------------------------------------------------- 发布

  async function publish({ publishId = null, asset: given = null, copy = null, covers: selectedCovers, dryRun = false, preview = null, signal = null, onStep = null, onUploadProgress, onNote } = {}) {
    let tab = null;
    let accountId = null;
    const closeOnAbort = () => void tab?.close().catch(() => {});
    try {
      const row = accountOf(publishId, preview?.accountId);
      accountId = row?.account_id ?? null;
      if (!dryRun && publishId && ledger.hasPublishClick(publishId)) throw clickRecorded();
      const plan = planDraft(copy ?? {});
      const media = requireMedia(given, "成片", VIDEO_EXTENSIONS);
      const notes = [];
      let cover = null;
      const requestedCover = selectedCovers === undefined ? plan.cover : selectedCovers["9:16"];
      if (requestedCover) {
        try {
          cover = requireMedia(requestedCover, "封面", COVER_EXTENSIONS);
        } catch (err) {
          const reason = err instanceof AdapterError ? err.message.split("：")[0] : "封面文件无法读取";
          notes.push(`封面没设上：${reason}`);
        }
      }
      const base = page.baseUrl(env);

      const request = {
        mode: "auto",
        title: plan.title,
        body: plan.body,
        topics: plan.topics,
        cover: cover ?? "平台默认封面",
        asset: media,
        steps: ["打开抖音上传页并选择视频", "填写标题", "填写正文与话题", "等视频上传完成", ...(cover ? ["设置封面"] : []), "点「发布」", "到「内容管理 → 作品」核对"],
        ...(plan.droppedTopics.length ? { droppedTopics: plan.droppedTopics } : {}),
      };

      if (dryRun) {
        const plain = { dryRun: true, request, target: { title: plan.title, topics: plan.topics }, asset: media, cover, steps: request.steps, ...(notes.length ? { notes } : {}) };
        // 真实站点上 dry-run 只出计划：打开发布页上传视频就已经是对平台的动作了。
        // 本机模拟页（回环地址 / file://）上才真的走一遍，停在「发布」前并截图。
        if (!page.isLocalBase(base) || !accountId) return plain;
        tab = await open({ accountId, onNote });
        signal?.addEventListener("abort", closeOnAbort, { once: true });
        const out = await run({ tab, accountId, plan, asset: media, cover, notes, signal, onStep, onUploadProgress, dryRun });
        return { ...plain, rehearsed: true, steps: out.steps, ...(notes.length ? { notes } : {}), ...(out.evidence ? { evidence: out.evidence } : {}) };
      }

      if (!publishId || !accountId) throw new AdapterError("unknown", "publish 需要 publishId");

      tab = await open({ accountId, onNote });
      signal?.addEventListener("abort", closeOnAbort, { once: true });
      const out = await run({ tab, accountId, plan, asset: media, cover, notes, signal, onStep, onUploadProgress, publishId, dryRun });
      if (plan.droppedTopics.length) notes.push(`话题超过 ${MAX_TOPICS} 个或过长，没有填：${plan.droppedTopics.map((t) => `#${t}`).join(" ")}`);

      return {
        ...out,
        visibility: "public",
        state: "published",
        ...(notes.length ? { notes } : {}),
      };
    } catch (err) {
      throw await withEvidence(tab, accountId, "douyin-publish", err);
    } finally {
      signal?.removeEventListener("abort", closeOnAbort);
      await tab?.close().catch(() => {});
    }
  }

  // ---------------------------------------------------------------- 登录态探测

  /** 打开创作者中心首页（只读）判断：正常 / 登录过期 / 被限制 / 需要人工验证。 */
  async function check(ctx = {}) {
    const accountId = ctx?.accountId;
    if (typeof accountId !== "string" || !accountId.trim()) throw new AdapterError("unknown", "check 需要 accountId");
    let tab = null;
    try {
      tab = await open({ accountId });
      await uiStep("打开抖音创作者中心", () => tab.goto(page.urls(page.baseUrl(env)).home, { waitUntil: "domcontentloaded" }));
      let state = "";
      try {
        state = await tab.waitFor(page.homeState, [page.T.login, page.LIMITED_PATTERNS, page.RISK_PATTERNS], { timeout: 20e3, every: 500, what: "创作者中心首页" });
      } catch (err) {
        throw new AdapterError("flaky_ui", "抖音创作者中心首页 20 秒内没有渲染出来，页面可能改版了", { cause: err });
      }
      if (state === "login") return { state: "expired", detail: LOGIN_DETAIL };
      if (state === "limited") {
        return { state: "banned", detail: "抖音提示这个账号被限制了：到手机抖音里看一下限制原因，处理好之前别用这个账号发布" };
      }
      if (state === "risk") {
        const error = riskError("需要验证", "创作者中心首页");
        return { state: "manual", detail: error.message, pause: error.pause };
      }
      return { state: "ok" };
    } catch (err) {
      throw await withEvidence(tab, accountId, "douyin-check", err);
    } finally {
      await tab?.close().catch(() => {});
    }
  }

  /**
   * 登录态轮询（ACC-acct-iso-08）：只读这个账号已经打开的登录窗口的当前页面，
   * 不新开标签页、不导航、不关。窗口不在 → idle；创作者中心首页渲染出来才算登录成功。
   */
  async function loginStatus(ctx = {}) {
    const accountId = ctx?.accountId;
    if (typeof accountId !== "string" || !accountId.trim()) throw new AdapterError("unknown", "loginStatus 需要 accountId");
    const tab = ctx.windowTab ?? await driver.findOpenTab?.(accountId, { match: hostMatcher(page.baseUrl(env)) });
    if (!tab || tab.closed) return { state: "idle", mode: "manual", note: "点「打开登录窗口」，在窗口里登录" };
    const state = await tab.eval(page.homeState, page.T.login, page.LIMITED_PATTERNS, page.RISK_PATTERNS).catch(() => "");
    if (state === "ready") return { state: "ok", mode: "manual", finish: "window" };
    if (state === "risk") return { state: "pending", mode: "manual", note: "抖音要你在窗口里手动过一下验证，过完会自动识别" };
    return { state: "pending", mode: "manual", note: "等你在浏览器里登录…" };
  }

  return {
    platform: PLATFORM,
    capabilities: {
      qrLogin: QR_LOGIN,
      cover: { slots: BUILTIN_COVER_SLOTS.douyin },
      publish: "web",
      collect: "none",
      list: "web",
      verifyPublish: true,
      draft: false,
      visibility: [], // 按发布页默认的公开可见范围发布。
      requiresQualification: false,
      assetTypes: ["video"],
    },
    publishClickError: (publishId) => ledger.hasPublishClick(publishId) ? clickRecorded() : null,
    clearPublishClick: ledger.clearPublishClick,
    /** 保留手动模式的发布保护。风控暂停时间由 core 管。 */
    respectsPause: true,
    pausedWhy: "抖音要你在发布机的窗口里手动过一下验证",
    /** 声明：hifabu publish --dry-run 真的调这里的彩排（本机模拟页上走一遍并截图，真实站点只出计划）。 */
    dryRunPreview: true,
    ready() {
      const reason = driver.browserReady();
      return reason ? `抖音未配置：${reason}` : null;
    },
    check,
    loginStatus,
    loginQr,
    qrLoginStatus,
    cancelQrLogin,
    takeQrVerification,
    publish,
    verifyPublish,
    list: (options) => workList()(options),
    sample: createBrowserSample({
      platform: PLATFORM,
      label: "抖音",
      loginDetail: LOGIN_DETAIL,
      loginNotice: "手机号登录|扫码登录|scan to log in",
      inlineLoginNotice: "扫码登录|扫描二维码登录|使用抖音(?:APP|App)?扫码|scan (?:the QR code )?to log in",
      loginRoutes: [{
        host: CREATOR_HOST,
        path: /^\/passport\/web\/(?:get_qrcode|check_qrconnect)\/?$/.source,
      }],
      isDataEndpoint: isWorkListEndpoint,
      isDataResponse: (url, json) => isWorkListEndpoint(url) && json?.status_code === 0 && Array.isArray(json.aweme_list),
      riskError: () => riskError("需要验证", "作品管理页"),
    }, { open, pollMs, settleMs }),
  };
}

export default createAdapter();
