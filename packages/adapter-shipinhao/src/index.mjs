// 视频号适配器：视频号没有发布接口，所以在账号自己的 Chrome 里驱动视频号助手（channels.weixin.qq.com），
// 人确认后填表、回读并发表。视频列表里核对到这一条才记成功。
//
// ported from trustbridge@1f9c92f videos/factory/publishers/channels.mjs（发布器）
// ported from trustbridge@1f9c92f videos/factory/keepalive.mjs（登录探测；保活本身不搬——所有者说不管用）
// 按 ADR-0001 只搬流程与踩坑知识，契约与数据来源重写：文案、短标题、位置、标注来自平台稿，
// 通知不直接推飞书（失败抛 AdapterError，由 core 发事件），截图走驱动的证据目录。
// 登录要撑多久、什么时候查，都由 core 记录和调度（适配器不碰库）。
//
// 这个平台最脆的三处：
//   1. 表单在 wujie 微前端的 shadow root 里，选择器全部从 shadowRoot 起查；
//   2. 上传后要等封面卡片出现「编辑」且页面没有进度字样（最多 20 分钟）；
//   3. 登录只能撑一阵，掉到二维码页就是「请重新扫码」，不能报成找不到元素。

import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { BUILTIN_COVER_SLOTS } from "../../core/src/plan-rules.mjs";
import { AdapterError } from "../../core/src/errors.mjs";
import { getPublishRow, publishClickLedger, resolvePublishAsset, resolvePublishCopy } from "../../core/src/publish-flow.mjs";
import { openAccount, closeAccount, closeLoginWindow, hasLiveBrowser, browserReady, evidencePath } from "../../driver-browser/src/index.mjs";
import { createBrowserSample } from "../../driver-browser/src/web-sample.mjs";
import { planDraft } from "./copy.mjs";
import { fillDraft, publishFilledForm, CREATE, VIDEO_LIST } from "./form.mjs";
import { cancelQrLogin, probeLogin, startQrLogin, qrLoginStatus, takeQrVerification, QR_LOGIN, EXPIRED_DETAIL } from "./login.mjs";

export { planDraft, checkShortTitle, checkDescription, shipinhaoParams } from "./copy.mjs";

const ledger = publishClickLedger("shipinhao", "视频号");
const unconfirmed = (reason, cause) => new AdapterError("result_unconfirmed",
  `已点击发表，结果待确认。请到视频号助手「内容管理 → 视频」核对。\n${reason}`, { cause });
const publishClickError = (publishId) => ledger.hasPublishClick(publishId)
  ? unconfirmed("这条之前已经点过发表，结果没确认到")
  : null;

const text = (v) => (v == null ? "" : String(v).trim());
const openCreatorTab = (options) => openAccount({ ...options, network: "direct", platformLabel: "视频号" });

/** 每张封面卡片优先用对应比例的图，否则用通用封面。 */
function coversOf(plan) {
  const profile = plan.cover34 ?? plan.cover;
  const share = plan.cover43 ?? plan.cover;
  return profile || share ? { profile: profile ? resolve(profile) : null, share: share ? resolve(share) : null } : null;
}

/** 在人确认之前就能判定的事：短标题、描述、封面文件。不开浏览器，不碰平台。 */
export function preflight({ publishId, copy = null } = {}) {
  if (!publishId) throw new AdapterError("unknown", "preflight 需要 publishId");
  return planDraft(copy ?? resolvePublishCopy(publishId));
}

async function capture(tab, accountId, tag) {
  if (!tab) return null;
  try {
    const file = evidencePath(accountId, `shipinhao-${tag}`);
    writeFileSync(file, await tab.screenshot({ timeout: 3000 }));
    return file;
  } catch {
    return null;
  }
}

async function withEvidence(tab, accountId, tag, err) {
  const shot = await capture(tab, accountId, tag);
  const e = err instanceof AdapterError ? err : new AdapterError("flaky_ui", err.message);
  if (shot && !e.evidence) e.evidence = shot;
  if (shot) e.message += `\n页面截图：${shot}`;
  return e;
}

async function publish({ publishId, asset: given = null, copy: givenCopy = null, covers: selectedCovers, dryRun = false, signal, onStep, onUploadProgress, onNote, tab: injectedTab = null, fillOptions = {} } = {}) {
  if (typeof publishId !== "string" || !publishId.trim()) throw new AdapterError("unknown", "publishId 必须是非空字符串");
  if (!dryRun) {
    const recorded = publishClickError(publishId);
    if (recorded) throw recorded;
  }
  const step = (label) => {
    try {
      onStep?.(label);
    } catch {
      // 进度回调坏了不能影响发布本身。
    }
  };
  // 先算计划：短标题 / 描述不合规在打开浏览器之前就抛 asset_invalid。
  const copy = givenCopy ?? resolvePublishCopy(publishId);
  const plan = planDraft(copy);
  const file = text(given ?? resolvePublishAsset(publishId).asset);
  if (!file || !existsSync(file)) throw new AdapterError("asset_invalid", `找不到成片：${file || "（路径为空）"}`);

  // dryRun: true = 契约里的「发布前彩排」：只做本地校验，不开浏览器、不联网（check:contract 钉着这条）。
  // dryRun: "form" = 真的打开视频号助手把表单填完、读回、截图，停在「发表」前一步。
  const covers = selectedCovers === undefined ? coversOf(plan) : { profile: selectedCovers["3:4"] ?? null, share: selectedCovers["4:3"] ?? null };
  const target = { shortTitle: plan.shortTitle, description: plan.description, location: plan.location, aiMark: plan.aiMark, file, ...(covers?.profile || covers?.share ? { cover: selectedCovers === undefined ? plan.cover : covers.profile, covers } : {}) };
  if (dryRun === true) return { dryRun: true, target };

  const accountId = fillOptions.accountId ?? accountOf(publishId);
  let tab = injectedTab;
  let aborted = false;
  let clicked = false;
  const onAbort = () => {
    aborted = true;
    if (!clicked && accountId && !injectedTab) closeAccount(accountId).catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (!tab) {
      tab = await openCreatorTab({ accountId, onNote });
      if (await probeLogin(tab) === "expired") throw new AdapterError("auth", EXPIRED_DETAIL);
      await tab.goto(CREATE);
    }
    const result = await fillDraft(tab, { ...plan, file, covers: covers?.profile || covers?.share ? covers : null }, { ...fillOptions, step, signal, onUploadProgress });
    if (dryRun === "form") {
      const screenshot = await capture(tab, accountId, "dry-run");
      return { dryRun: true, target, form: result.form, screenshot, ...(result.notes.length ? { notes: result.notes } : {}) };
    }
    const outcome = await publishFilledForm(tab, plan, {
      listTimeoutMs: fillOptions.listTimeoutMs, step, signal,
      recordClick() {
        const clickedAt = Date.now();
        if (!ledger.recordPublishClick(publishId, clickedAt)) throw publishClickError(publishId);
        clicked = true;
        return clickedAt;
      },
    });
    if (outcome.login) throw new AdapterError("auth", EXPIRED_DETAIL);
    if (Object.hasOwn(outcome, "dialog")) throw new Error(`发表后弹出未知对话框：${outcome.dialog || "（无可读文字）"}`);
    const shot = await capture(tab, accountId, "published");
    signal?.throwIfAborted();
    return {
      id: outcome.match.id,
      url: VIDEO_LIST,
      visibility: "public",
      state: "published",
      followups: [],
      ...(result.notes.length ? { notes: result.notes } : {}),
      ...(shot ? { evidence: { screenshot: shot } } : {}),
    };
  } catch (err) {
    if (clicked) {
      // 点击后的掉登录同时保留账号过期信号，发布结果本身仍待核对。
      const expired = err.code === "auth";
      const error = unconfirmed(err.message, err);
      if (expired) error.loginExpired = true;
      throw await withEvidence(tab, accountId, "publish", error);
    }
    if (aborted) throw err;
    throw await withEvidence(tab, accountId, "publish", err);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (aborted) await closeAccount(accountId).catch(() => {});
    else if (!injectedTab) await tab?.close().catch(() => {});
  }
}

function accountOf(publishId) {
  const row = getPublishRow(publishId);
  if (!row) throw new AdapterError("unknown", `找不到发布：${publishId}`);
  return row.account_id;
}

/** 登录检查：打开一个只读页面看会不会被送去二维码页。过期人话固定为「视频号登录过期了，请重新扫码」。 */
async function check(ctx = {}) {
  const accountId = ctx?.accountId;
  if (typeof accountId !== "string" || !accountId.trim()) throw new AdapterError("unknown", "check 需要 accountId");
  let tab = ctx.tab ?? null;
  // 人正开着登录窗口时，既不能关它，也不能把它的页面跳走。
  const reusedVisible = !tab && hasLiveBrowser(accountId);
  try {
    tab ??= await openCreatorTab({ accountId, headless: true });
    const state = await probeLogin(tab);
    if (state === "ok") {
      if (reusedVisible) closeLoginWindow(accountId, { cookieUrl: "https://channels.weixin.qq.com" }).catch(() => {});
      return { state: "ok" };
    }
    return { state: "expired", detail: EXPIRED_DETAIL };
  } catch (err) {
    throw await withEvidence(tab, accountId, "check", err);
  } finally {
    if (!ctx.tab) {
      if (!reusedVisible) await closeAccount(accountId).catch(() => {});
      else await tab?.close().catch(() => {});
    }
  }
}

const WECHAT_LOGIN_HOST = "open.weixin.qq.com";
const isWorkListEndpoint = ({ pathname }) => pathname.endsWith("/mmfinderassistant-bin/post/post_list");

export function createShipinhaoSample({ open = openCreatorTab, ...options } = {}) {
  return createBrowserSample({
    platform: "shipinhao",
    label: "视频号",
    loginDetail: EXPIRED_DETAIL,
    inlineLoginNotice: "扫码登录|扫描二维码登录|使用微信扫码",
    loginHosts: [WECHAT_LOGIN_HOST],
    loginRoutes: [{
      host: WECHAT_LOGIN_HOST,
      path: /^\/connect\/(?:qrconnect|qrcode\/[^/]+)\/?$/.source,
    }],
    isDataEndpoint: isWorkListEndpoint,
    isDataResponse: (url, json) => isWorkListEndpoint(url) && json?.errCode === 0 && Array.isArray(json.data?.list),
  }, { ...options, open });
}

export default {
  platform: "shipinhao",
  capabilities: {
    qrLogin: QR_LOGIN,
    cover: { slots: BUILTIN_COVER_SLOTS.shipinhao },
    publish: "web",
    collect: "none",
    draft: false,
    visibility: [],
    requiresQualification: false,
    assetTypes: ["video"],
  },
  publishClickError,
  clearPublishClick: ledger.clearPublishClick,
  /** 登录只能撑一阵：core 为它记登录时长，并且不挂 6 小时一次的通用体检（所有者：保活不管用）。 */
  loginTracked: true,
  ready() {
    const reason = browserReady();
    return reason ? `视频号未配置：${reason}` : null;
  },
  check,
  preflight,
  publish,
  sample: createShipinhaoSample(),
  /** 网页扫码和可见登录窗口共用平台首页判定。 */
  loginQr: startQrLogin,
  cancelQrLogin,
  takeQrVerification,
  qrLoginStatus,
  loginStatus: qrLoginStatus,
};
