// 小红书「图文笔记」路径：在同一个发布页切到「上传图文」后完成一次图文发布。
//
// 与视频路径（index.mjs 里的 publish()）共享同一套编辑器动作（标题、正文、话题面板），
// 由 index.mjs 以 ctx 注入——这样「话题必须从面板选」「tiptap 焦点」这些踩坑知识只有一份，
// 视频与图文不会各演化出一套。
//
// 这个文件里的 platform 事实（来自 2026-11 实测创作服务平台）：
//   · 页签是 .creator-tab，「上传图文」切过去后 URL 会多一个 &from=tab_switch；
//   · 图文上传控件 input.upload-input 的 accept 是 .jpg,.jpeg,.png,.webp，且 multiple；
//   · 图片按「选择顺序」进编辑器（实测 img-idx 1..N 与 setFileInputFiles 的数组顺序一致），
//     所以排序与数量在 core 的 asset-kind.mjs 里已经统一算好，这里不再自作主张重排；
//   · 上传后编辑器里会出现「N/18」，正文限制 1000 字（页面上直接标着）；
//   · 「谁可以看」是 .d-select，选项为 .name：公开可见 / 仅自己可见 / 仅互关好友可见；
//   · 发布按钮仍是 <xhs-publish-btn> 的 closed shadow root，走 CDP 穿透点击（同视频路径）；
//   · 图片编辑引导（.feature-guide__btn「我知道了」）会盖住底部按钮，发布前要关掉。

import { extname, basename, resolve } from "node:path";
import { AdapterError } from "../../core/src/errors.mjs";
import { sleep } from "../../driver-browser/src/index.mjs";

export const MAX_IMAGE_NOTE_IMAGES = 18;

/** 发布接口响应 → 笔记 id；响应不是成功或没有 id 返回 null。视频与图文共用这一份。 */
export function noteIdFromPublishResponse(body) {
  if (!body || typeof body !== "object") return null;
  if (!(body.success === true || body.code === 0)) return null;
  const d = body.data ?? {};
  const id = d.id ?? d.note_id ?? d.noteId ?? (Array.isArray(d.note_ids) ? d.note_ids[0] : null) ?? d.note?.id;
  return id ? String(id) : null;
}

/** 钩子记下的一条提交回执 → 笔记 id（回执不是 JSON / 没有 id 时为 null）。 */
function noteIdOfRecord(rec) {
  try {
    return noteIdFromPublishResponse(JSON.parse(rec?.body || "null"));
  } catch {
    return null;
  }
}

// 小红书图文只收这四种；gif/heic 等在 core 里算「图片」，但平台不收，所以在适配器里再挡一次。
export const IMAGE_NOTE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp"]);

// 发布页「谁可以看」的界面文案。值域只认核心的 publish.visibility；private_then_public 先发
// 「仅自己可见」，再由 followup 提醒人改公开——不假装已经公开。
export const IMAGE_NOTE_VISIBILITY_TEXT = {
  public: "公开可见",
  private: "仅自己可见",
  friends: "仅互关好友可见",
};

/**
 * 图文素材的纯逻辑校验：在打开浏览器之前就失败（ACC-publish-04 的同一原则）。
 *
 * `files` 来自 core 的 assetFilesOf（已按文件名自然排序），所以这里只做平台口径：
 * 1–18 张、格式 jpg/png/webp、可见性可表达。
 */
export function planImageNote({ asset = null, files = [], visibility = "public" } = {}) {
  if (!Array.isArray(files) || !files.length) {
    throw new AdapterError("asset_invalid", `图文笔记至少要 1 张图片：${asset ?? "素材"} 里没有可上传的图片`);
  }
  if (files.length > MAX_IMAGE_NOTE_IMAGES) {
    throw new AdapterError(
      "asset_invalid",
      `小红书图文最多 ${MAX_IMAGE_NOTE_IMAGES} 张图片（现在是 ${files.length} 张）：删掉多余的图片再发`,
    );
  }
  const bad = files.find((file) => !IMAGE_NOTE_EXTENSIONS.has(extname(String(file)).toLowerCase()));
  if (bad) {
    throw new AdapterError(
      "asset_invalid",
      `小红书图文只收 jpg / png / webp：${basename(String(bad))} 不是支持的图片格式，换一张图或用视频路径发`,
    );
  }

  const wantsPublicFollowup = visibility === "private_then_public";
  const uiVisibility = wantsPublicFollowup ? "private" : visibility;
  const visibilityText = IMAGE_NOTE_VISIBILITY_TEXT[uiVisibility];
  if (!visibilityText) {
    throw new AdapterError(
      "asset_invalid",
      `小红书不认识的可见性「${visibility}」：用 public / private / friends / private_then_public`,
    );
  }

  return {
    // 上传控件只收绝对路径；排序与格式校验都在原始列表上做过，这里只补全路径。
    files: files.map((file) => resolve(String(file))),
    count: files.length,
    visibility: uiVisibility,
    visibilityText,
    wantsPublicFollowup,
  };
}

const IMAGE_INPUT = `document.querySelector('input.upload-input[accept*=".png"], input[type=file][accept*=".png"]')`;
const IMAGE_INPUT_READY = `!!(${IMAGE_INPUT})`;
const VISIBILITY_SELECT = `(R) => [...R.querySelectorAll('.d-select')].find((e) => e.offsetParent && /^(公开可见|仅自己可见|仅互关好友可见)$/.test(e.innerText.trim()))`;
const GUIDE_CLOSE = `(R) => R.querySelector('.feature-guide__btn') || R.querySelector('.feature-guide__close')`;

// 点击「发布」后的三种结局，必须在同一次轮询里区分：成功 / 平台拒绝 / 什么都没发生。
// 平台拒绝的文案（2026-11 实测）是「因违反社区规范禁止发笔记」——不识别它就只能等超时，
// 人看到的是「卡住了」，而不是平台自己给的原因（ACC-publish-06 的失败留现场）。
const PUBLISH_REJECT = /因违反社区规范|禁止发笔记|内容违规|违反社区规范|审核不通过|发布失败/;
const PUBLISH_SUCCESS = /发布成功|提交成功|已提交审核|笔记已提交|审核中/;
const REJECT_SENTENCE = /[^\n]{0,40}(?:因违反社区规范|禁止发笔记|内容违规|违反社区规范|审核不通过|发布失败)[^\n]{0,60}/;

/** 从页面文本里摘出平台自己的那句话；摘不到也不编。 */
export function rejectionSentenceOf(text) {
  const m = String(text ?? "").match(REJECT_SENTENCE);
  return m ? m[0].trim() : "";
}

/** 页面文本 + 地址 → 结局；成功返回 "published"，平台拒绝直接抛，没结局返回 null。 */
export function outcomeOf({ url = "", text = "" } = {}) {
  if (PUBLISH_REJECT.test(text)) {
    const said = rejectionSentenceOf(text);
    throw new AdapterError("platform_reject", `小红书拒绝了这条图文：${said || "平台没有给出具体原因（页面显示禁止发笔记）"}`);
  }
  if (/\/publish\/success/.test(url) || PUBLISH_SUCCESS.test(text)) return "published";
  return null;
}

/**
 * 等发布结局。成功不只看「/publish/success」：图文常常停在当页弹一句「已提交审核」。
 * 拒绝优先判断——它可能是一个几秒就消失的 toast，等超时再报就把原因弄丢了。
 */
export async function waitPublishOutcome(tab, { timeout = 120e3, every = 500 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const url = await tab.url().catch(() => "");
    const text = await tab.eval("document.body.innerText").catch(() => "");
    if (outcomeOf({ url, text })) return { state: "published" };
    if (Date.now() > end) {
      throw new AdapterError("flaky_ui", "等不到发布结果：页面既没有成功提示，也没有显示平台拒绝的原因");
    }
    await sleep(every);
  }
}

// ── 提交观察 ────────────────────────────────────────────────────────────────
// 2026-11-14 验收实测：发布按钮 enabled、2/18 已显示、鼠标事件也确实落到了按钮上，平台却
// 没有发出提交请求；约 10 分钟后对同一页面再点一次就成功。也就是说「按钮可点」不等于
// 「平台可提交」，而「点了」也不等于「提交了」。所以点发布这一步必须看自己的效果：
//   · 在页面里给 XHR / fetch 包一层只读的记录（不改请求、不读签名），只记两类请求：
//     图片上传（ros-upload / spectrum 的非 GET）在途数，和笔记提交（POST …/web_api/sns/vN/note）；
//   · 点之前等图片上传请求清零（服务端处理完才算图片就绪）；
//   · 点之后看「有没有发出提交请求」：发出了就只等结局、绝不再点（避免重复发帖）；
//     没发出且按钮仍可点，才按退避间隔再点，直到提交阶段的时间预算用完。
// 提交接口的响应体是平台自己的话：失败时把它原样带给人，而不是「等不到结果」。
const SUBMIT_URL = String.raw`/\/web_api\/sns\/v\d+\/note(?:[?#]|$)/`;
const NOTE_MANAGER = "https://creator.xiaohongshu.com/new/note-manager";
const UPLOAD_URL = String.raw`/ros-upload|\/spectrum\//`;

export const NET_HOOK = `(() => {
  if (window.__vkNet) return true;
  const net = (window.__vkNet = { seen: 0, uploads: 0, submits: [] });
  const SUBMIT = ${SUBMIT_URL};
  const UPLOAD = ${UPLOAD_URL};
  const begin = (url, method) => {
    net.seen++;
    const m = String(method || 'GET').toUpperCase();
    const u = String(url || '');
    if (m === 'POST' && SUBMIT.test(u)) {
      const rec = { at: Date.now(), status: 0, body: '', done: 0 };
      net.submits.push(rec);
      return (status, body) => { rec.status = status; rec.body = String(body == null ? '' : body).slice(0, 2000); rec.done = Date.now(); };
    }
    if (m !== 'GET' && m !== 'OPTIONS' && m !== 'HEAD' && UPLOAD.test(u)) {
      net.uploads++;
      return () => { net.uploads = Math.max(0, net.uploads - 1); };
    }
    return null;
  };
  const P = XMLHttpRequest.prototype, open = P.open, send = P.send;
  P.open = function (method, url) { this.__vk = [method, url]; return open.apply(this, arguments); };
  P.send = function () {
    const end = this.__vk ? begin(this.__vk[1], this.__vk[0]) : null;
    if (end) this.addEventListener('loadend', () => {
      let b = '';
      try { b = !this.responseType || this.responseType === 'text' ? this.responseText : JSON.stringify(this.response); } catch {}
      end(this.status, b);
    }, { once: true });
    return send.apply(this, arguments);
  };
  const f = window.fetch;
  if (typeof f === 'function') window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : input && input.url;
    const end = begin(url, (init && init.method) || (input && input.method) || 'GET');
    const p = f.apply(this, arguments);
    if (end) p.then((r) => r.clone().text().then((t) => end(r.status, t), () => end(r.status, '')), () => end(0, ''));
    return p;
  };
  return true;
})()`;

const SNAPSHOT = `(() => {
  const b = document.querySelector('xhs-publish-btn');
  const n = window.__vkNet;
  return JSON.stringify({
    url: location.href,
    text: document.body ? document.body.innerText : '',
    btn: b ? b.getAttribute('submit-loading') + '|' + b.getAttribute('submit-disabled') : 'gone',
    hooked: !!n,
    seen: n ? n.seen : 0,
    uploads: n ? n.uploads : 0,
    submits: n ? n.submits : [],
  });
})()`;

async function snapshot(tab) {
  try {
    const raw = await tab.eval(SNAPSHOT);
    const s = JSON.parse(raw || "{}");
    return { url: "", text: "", btn: "gone", hooked: false, seen: 0, uploads: 0, submits: [], ...s };
  } catch {
    // 页面在跳转（成功页）时执行上下文会销毁：当作「这一拍没看到」，不当作失败。
    return null;
  }
}

/** 提交接口的回执 → ok / rejected / pending；读不懂的 2xx 回执按 ok 处理，等页面结局兜底。 */
export function submitVerdict(rec) {
  if (!rec || !rec.done) return { state: "pending" };
  let body = null;
  try {
    body = JSON.parse(rec.body || "null");
  } catch {
    body = null;
  }
  const said = String(body?.msg ?? body?.message ?? body?.data?.msg ?? "").trim();
  const failed =
    !(rec.status >= 200 && rec.status < 300) ||
    body?.success === false ||
    (typeof body?.code === "number" && body.code !== 0) ||
    (typeof body?.result === "number" && body.result !== 0);
  if (failed) return { state: "rejected", message: said || `提交接口返回 ${rec.status || "网络错误"}` };
  return { state: "ok", message: said };
}

export const SUBMIT_BUDGET_MS = 200e3; // 总时限 5 分钟（ACC-publish-05）里留给「点发布 → 结局」的部分
export const UPLOAD_SETTLE_MS = 60e3; // 点之前最多等图片上传请求清零多久
export const RETRY_GAPS_MS = [8e3, 15e3, 25e3, 40e3, 60e3]; // 没发出提交时，再点之前分别等多久

/**
 * 点「发布」并确认它真的提交了。返回 { state: "published", noteId, clicks, submitted }；
 * 平台拒绝抛 platform_reject（带平台原话）。
 *
 * 点击之后判不出结果一律抛 result_unconfirmed（ACC-publish-09）：帖子可能已发出，可重试的
 * flaky_ui 会让队列重试 / 转草稿而重复发帖。抛之前先调一次 `verify(sinceMs)` 去笔记管理
 * 按标题 + 时间核对，核对到就改判成功（ACC-publish-08）。点击之前的失败（第一下点击本身
 * 就抛错）原样上抛，仍按原重试规则。
 *
 * `onClicked` 在第一下点击成功送出后调用，让调用方知道「已经点过了」。
 */
export async function submitAndWait(
  tab,
  step = () => {},
  { budgetMs = SUBMIT_BUDGET_MS, settleMs = UPLOAD_SETTLE_MS, gaps = RETRY_GAPS_MS, every = 500, verify = async () => null, onClicked = () => {}, submission } = {},
) {
  await tab.eval(NET_HOOK).catch(() => {});
  const now = submission?.now ?? Date.now;
  const start = now();
  const deadline = start + budgetMs;

  // 1) 图片在服务端处理完才算就绪：等上传请求清零（等不到也不卡死，照样去点，再看效果）。
  step("等待图片上传请求完成");
  for (const end = Math.min(deadline, start + settleMs); now() < end; ) {
    const s = await snapshot(tab);
    await submission?.check();
    if (s && s.uploads === 0) break;
    await sleep(every);
  }

  let clicks = 0;
  let firstClickAt = 0;
  let observable = false; // 钩子确实看到过页面请求，才能把「没看到提交」当作「没提交」
  let last = null;

  // 判不出结果：先去笔记管理核对一次，核对到就是成功；否则「结果待确认」。
  const settle = async (reason) => {
    step("核对笔记管理");
    const recovered = await submission?.resumeVerified();
    if (recovered) return recovered;
    const found = await Promise.resolve(verify(firstClickAt)).catch(() => null);
    const recoveredAfterCheck = await submission?.resumeVerified();
    if (recoveredAfterCheck) return recoveredAfterCheck;
    if (found) return { state: "published", noteId: String(found), clicks, submitted: true };
    throw new AdapterError("result_unconfirmed", `已点击发布、未确认结果，请到笔记管理核对（${NOTE_MANAGER}）：${reason}`);
  };

  for (;;) {
    const before = (await snapshot(tab))?.submits?.length ?? 0;
    clicks += 1;
    step(clicks === 1 ? "点击发布" : `第 ${clicks} 次点击发布（上一次平台没有发出提交）`);
    if (submission) {
      firstClickAt ||= Date.now();
      if (!(await submission.click())) return submission.resumeVerified();
    } else if (clicks === 1) {
      firstClickAt = Date.now();
      await tab.clickInShadow("xhs-publish-btn", "发布"); // 第一下就失败 = 点击之前的失败，原样上抛
      onClicked();
    } else {
      try {
        await tab.clickInShadow("xhs-publish-btn", "发布");
      } catch (err) {
        return await settle(`再次点击发布时出错：${err.message}`);
      }
    }

    const gap = gaps[Math.min(clicks - 1, gaps.length - 1)];
    const windowEnd = Math.min(deadline, now() + gap);
    let submitted = false;
    while (now() < (submitted ? deadline : windowEnd)) {
      await sleep(every);
      const s = await snapshot(tab);
      const recovered = await submission?.resumeVerified();
      if (recovered) return recovered;
      if (!s) continue;
      last = s;
      if (s.seen > 0) observable = true;
      if (outcomeOf(s)) {
        // 页面说成功了，但笔记 id 只认接口回执；回执里没有就去笔记管理核对，不拿标题冒充。
        const id = s.submits.map(noteIdOfRecord).find(Boolean);
        if (id) return { state: "published", noteId: id, clicks, submitted: submitted || s.submits.length > before };
        return await settle("页面出现成功提示，但发布接口回执里没有笔记 id");
      }
      const mine = s.submits.slice(before);
      if (mine.length) {
        if (!submitted) step("平台已收到提交，等待结果");
        submitted = true;
        const rec = mine[mine.length - 1];
        const verdict = submitVerdict(rec);
        if (verdict.state === "rejected") {
          throw new AdapterError("platform_reject", `小红书拒绝了这条图文：${verdict.message}`);
        }
        if (verdict.state === "ok") {
          const id = noteIdOfRecord(rec);
          if (id) return { state: "published", noteId: id, clicks, submitted: true };
          // 接口收下了但回执里没有 id：给页面几秒跳成功页，仍无 id 就去笔记管理找。
          if (Date.now() - rec.done > 15e3) return await settle("发布接口已确认收下，但回执里没有笔记 id");
        }
      } else if (s.btn.startsWith("true|")) {
        // 按钮进入「提交中」：同样不能再点，延长等待到预算结束。
        submitted = true;
      }
    }

    if (submitted) {
      return await settle(`平台已开始处理，但 ${Math.round((now() - start) / 1000)} 秒内没有等到结果`);
    }
    const remaining = deadline - now();
    const clickable = last?.btn === "false|false";
    if (remaining < Math.min(3e3, gaps[0]) || !clickable || (!observable && clicks >= 2)) {
      const why = !clickable
        ? `发布按钮现在是「${last?.btn ?? "看不到"}」`
        : !observable
          ? "页面请求观察不到，为避免重复发帖不再连点"
          : "按钮一直可点、图片上传已结束";
      return await settle(`点了 ${clicks} 次「发布」，平台一直没有发出提交请求（${why}）`);
    }
  }
}

const currentVisibility = `(() => {
  const e = (${VISIBILITY_SELECT})(document);
  return e ? e.innerText.trim() : '';
})()`;

/** 等图片真正进编辑器：数量到了、没有上传中的字样、标题框已出现。 */
const imagesLoaded = (count) => `(() => {
  const t = document.body.innerText;
  if (!t.includes(${JSON.stringify(`${count}/18`)})) return false;
  if (/上传中|处理中|正在上传|\\d+%/.test(t)) return false;
  return !!document.querySelector('input[placeholder*="标题"]');
})()`;

/** 图片编辑引导是一次性的「我知道了」浮层；它挡住底部按钮时点发布会点空。 */
async function dismissGuide(tab, clickOn) {
  const present = await tab.eval(`document.querySelector('.feature-guide__btn, .feature-guide__close') ? true : false`);
  if (!present) return;
  try {
    await clickOn(tab, GUIDE_CLOSE, "图片编辑引导");
    await tab.waitFor(`!document.querySelector('.feature-guide__btn') && !document.querySelector('.feature-guide__close')`, [], {
      timeout: 5e3,
      every: 200,
      what: "图片编辑引导关闭",
    });
  } catch {
    // 引导关不掉不是失败：发布按钮的可用性会在下一步再校验一次。
  }
}

/** 点开「谁可以看」并选中目标项；已经选好时不动它。 */
async function setVisibility(tab, text, clickOn) {
  const current = await tab.eval(currentVisibility);
  if (!current) throw new AdapterError("flaky_ui", "小红书发表页上找不到「谁可以看」选项，页面可能改版了");
  if (current === text) return;
  await clickOn(tab, VISIBILITY_SELECT, "谁可以看");
  const option = await tab.waitFor(
    `(() => {
      const e = [...document.querySelectorAll('.name')].find((x) => x.offsetParent && x.innerText.trim() === ${JSON.stringify(text)});
      if (!e) return '';
      e.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      const r = e.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return '';
      return JSON.stringify([r.x + r.width / 2, r.y + r.height / 2]);
    })()`,
    [],
    { timeout: 5e3, every: 200, what: `可见性「${text}」` },
  );
  await tab.click(JSON.parse(option));
  await tab.waitFor(`(() => (${VISIBILITY_SELECT})(document)?.innerText.trim() === ${JSON.stringify(text)})()`, [], {
    timeout: 3e3,
    every: 200,
    what: `可见性已切到「${text}」`,
  });
}

/**
 * 图文发布主流程。调用方已保证 tab 停在发表页且本地校验通过；这里只做页面动作。
 *
 * 返回 `{ state, noteId, visibility, missed }`（noteId 来自发布接口回执或笔记管理核对），由 index.mjs 补 id / url / followups——
 * 适配器不认识数据库，也不迁移状态。
 */
export async function publishImageNote(tab, { note, plan, step = () => {}, clickOn, addTag, fillTitle, fillBody, verify, onClicked, submission }) {
  step("切换到上传图文");
  if (!(await tab.eval(IMAGE_INPUT_READY))) {
    // 页面默认停在「上传视频」；点页签切过去。找不到页签时给出候选文案便于排障。
    await clickOn(tab, `(R) => [...R.querySelectorAll('.creator-tab')].filter((e) => e.offsetParent && e.innerText.trim() === '上传图文').pop()`, "上传图文");
    await tab.waitFor(IMAGE_INPUT_READY, [], { timeout: 30e3, every: 500, what: "图文上传控件" });
  }

  // 上传前就装好请求观察：图片上传请求的在途数要从第一张开始算。
  await tab.eval(NET_HOOK).catch(() => {});
  step(`上传 ${plan.count} 张图片`);
  // 一次 setFileInputFiles 传完，顺序即数组顺序（core 已按文件名自然排序）。
  await tab.upload(IMAGE_INPUT, plan.files);
  step("等待图片上传完成");
  await tab.waitFor(imagesLoaded(plan.count), [], { timeout: 10 * 60e3, every: 2000, what: "图片上传完成" });

  // 上传后编辑器里「N/18」出现才算真的进队列；再看一次缩略图序号，避免「数量对了但顺序错了」。
  const order = await tab.eval(`JSON.stringify([...document.querySelectorAll('.img-idx')].map((e) => e.innerText.trim()))`);
  try {
    const shown = JSON.parse(order || "[]");
    if (shown.length !== plan.count) {
      throw new AdapterError("flaky_ui", `小红书只认了 ${shown.length} 张图（要发 ${plan.count} 张）：图片可能有一张没上传成功`);
    }
  } catch (err) {
    if (err instanceof AdapterError) throw err;
    throw new AdapterError("flaky_ui", `读不到图片顺序：${order}`);
  }
  await dismissGuide(tab, clickOn);

  step("填写标题");
  await fillTitle(tab, note.title);

  step("填写正文");
  await fillBody(tab, note.body);

  const missed = [];
  if (note.tags.length) {
    step("添加话题");
    await tab.key("Enter", "Enter", 13);
    for (const tag of note.tags) await addTag(tab, tag, missed);
  }

  step("设置谁可以看");
  await setVisibility(tab, plan.visibilityText, clickOn);
  // 有些账号会在填完正文后才弹引导；发布前再关一次，避免点到浮层。
  await dismissGuide(tab, clickOn);

  step("等待发布按钮可用");
  await tab.waitFor(
    `(() => { const b = document.querySelector('xhs-publish-btn'); return b && b.getAttribute('submit-loading') === 'false' && b.getAttribute('submit-disabled') === 'false' ? 'ready' : ''; })()`,
    [],
    { timeout: 20e3, what: "发布按钮可用" },
  );
  const outcome = await submitAndWait(tab, step, { verify, onClicked, submission });

  return { state: outcome.state, noteId: outcome.noteId, visibility: plan.visibility, missed };
}
