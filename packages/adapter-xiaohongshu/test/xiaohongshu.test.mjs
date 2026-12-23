// 小红书适配器：能力声明、「图片不当视频硬传」的本地兜底（#74 / ACC-publish-04），
// 以及图文笔记的素材口径（#93 / ACC-publish-06）。
//
// 这里不启动浏览器：本地校验（格式 / 数量 / 混装 / 可见性）全部在 openAccount 之前完成，
// dry-run 也在对外动作之前返回。真机路径由 ACC-publish-07 的「测试探针」账号验收。
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { capturePublishOpen } from "../../core/test/fixtures/capture-publish-open.mjs";

process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-xhs-"));

const core = await import("../../core/src/index.mjs");
const { buildHandlers } = await import("../../core/src/adapters.mjs");
const { validateAdapter } = await import("../../core/src/contract.mjs");
const { AdapterError } = await import("../../core/src/errors.mjs");
const { applyPublishError, applyPublishResult } = await import("../../core/src/publish-flow.mjs");
const { publishAttemptEvidenceFile, showWork } = await import("../../core/src/store.mjs");
const { createRunner, queuePublish } = await import("../../core/src/runner.mjs");
const adapter = (await import("../src/index.mjs")).default;
const { planImageNote, rejectionSentenceOf, submitAndWait, submitVerdict, NET_HOOK } = await import("../src/image-note.mjs");

const db = () => core.open();
let seq = 0;

function fixture(asset, versionMeta = null) {
  const k = ++seq;
  const now = Date.now();
  db().prepare("INSERT INTO work (id,title,asset_path,meta_json,created_at) VALUES (?,?,?,?,?)").run(
    `w${k}`,
    "小红书测试",
    asset,
    JSON.stringify({ title: "测试标题", body: "测试正文" }),
    now,
  );
  db().prepare("INSERT INTO account (id,platform,handle,state,created_at) VALUES (?,?,?, 'ok', ?)").run(`a${k}`, "xiaohongshu", `@x${k}`, now);
  db()
    .prepare("INSERT INTO publish (id,work_id,account_id,mode,visibility,state,created_at,updated_at) VALUES (?,?,?, 'auto','public','auto_running',?,?)")
    .run(`p${k}`, `w${k}`, `a${k}`, now, now);
  attachVersion(db(), `p${k}`);
  if (versionMeta) db().prepare("UPDATE cut_version SET meta_json = ? WHERE id = (SELECT version_id FROM publish WHERE id = ?)").run(JSON.stringify(versionMeta), `p${k}`);
  return `p${k}`;
}

/** 在临时目录里造一个图集；files 的顺序就是我们要的自然排序输入（故意乱序）。 */
function imageDir(name, files) {
  const dir = join(process.env.HIFABU_HOME, name);
  mkdirSync(dir, { recursive: true });
  for (const file of files) writeFileSync(join(dir, file), "fake image");
  return dir;
}

before(() => core.migrate());
beforeEach(() => {
  db().exec("DELETE FROM publish; DELETE FROM work; DELETE FROM account;");
});

test("能力声明：小红书支持视频与图文", () => {
  assert.deepEqual(adapter.capabilities.assetTypes, ["video", "image"], "声明出来，发布台才能在创建前拦住发不了的素材");
});

test("ACC-nav-dialog-02 小红书把 onNote 原样传给 openAccount", async () => {
  const asset = join(imageDir("publish-on-note", ["clip.mp4"]), "clip.mp4");
  const publishId = fixture(asset);
  const onNote = () => {};
  const options = await capturePublishOpen(new URL("../src/index.mjs", import.meta.url), { publishId, onNote });
  assert.equal(options.onNote, onNote);
});

test("ACC-xhscol-01 小红书发布成功后不排指标采集", async () => {
  const publishId = fixture(join(imageDir("collect-paused", ["clip.mp4"]), "clip.mp4"));
  const stub = validateAdapter({
    ...adapter,
    publish: async () => ({ id: "note1", url: "https://xhs.test/note1", visibility: "public", state: "published" }),
  });
  const handlers = buildHandlers([stub]);

  assert.equal(stub.collect, "none");
  assert.equal((await handlers.publish({ target_id: publishId })).state, "published");
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM run WHERE kind = 'collect' AND target_id = ?").get(publishId).n, 0);
});

test("图片素材不再被适配器拒绝：图文目录 dry-run 返回按文件名自然排序的图片", async () => {
  const dir = imageDir("note-natural-order", ["10-green.png", "2-blue.png", "01-red.png"]);
  const publishId = fixture(dir);

  const result = await adapter.publish({ publishId, dryRun: true });
  assert.equal(result.dryRun, true);
  assert.equal(result.target.kind, "image");
  assert.equal(result.target.imageCount, 3);
  assert.deepEqual(
    result.target.images.map((f) => basename(f)),
    ["01-red.png", "2-blue.png", "10-green.png"],
    "按文件名自然排序：1 < 2 < 10，而不是字典序 10 < 2",
  );
  assert.equal(db().prepare("SELECT state FROM publish WHERE id=?").get(publishId).state, "auto_running");
});

test("单张图片文件（发布台单文件路径）也算图文，不再被当成视频硬传", async () => {
  const png = join(process.env.HIFABU_HOME, "01_pier_landing.png");
  writeFileSync(png, "fake image");
  const publishId = fixture(png);

  const result = await adapter.publish({ publishId, dryRun: true });
  assert.equal(result.target.kind, "image");
  assert.equal(result.target.imageCount, 1);
  assert.deepEqual(result.target.images, [png]);
});

test("图文格式口径：gif 等平台不收的图片在打开浏览器之前被拒绝", async () => {
  const dir = imageDir("note-gif", ["01.png", "02.gif"]);
  const publishId = fixture(dir);

  await assert.rejects(
    () => adapter.publish({ publishId, dryRun: true }),
    (err) => err instanceof AdapterError && err.code === "asset_invalid" && /只收 jpg \/ png \/ webp/.test(err.message) && /02\.gif/.test(err.message),
  );
});

test("图文数量口径：超过 18 张在打开浏览器之前被拒绝", async () => {
  const files = Array.from({ length: 19 }, (_, i) => `img-${String(i + 1).padStart(2, "0")}.png`);
  const dir = imageDir("note-too-many", files);
  const publishId = fixture(dir);

  await assert.rejects(
    () => adapter.publish({ publishId, dryRun: true }),
    (err) => err instanceof AdapterError && err.code === "asset_invalid" && /最多 18 张/.test(err.message) && /19/.test(err.message),
  );
});

test("同一作品图片与视频混装：适配器在本地拒绝并说人话（创建前还有 core 那道）", async () => {
  const dir = imageDir("note-mixed", ["01.png", "clip.mp4"]);
  const publishId = fixture(dir);

  await assert.rejects(
    () => adapter.publish({ publishId, dryRun: true }),
    (err) =>
      err instanceof AdapterError &&
      err.code === "asset_invalid" &&
      /不能把图片和视频混在一起/.test(err.message) &&
      /note-mixed/.test(err.message),
  );
});

test("视频 dry-run 照常返回，不改状态、不打开浏览器", async () => {
  const mp4 = join(process.env.HIFABU_HOME, "clip.mp4");
  writeFileSync(mp4, "fake video");
  const publishId = fixture(mp4);

  const result = await adapter.publish({ publishId, dryRun: true });
  assert.equal(result.dryRun, true);
  assert.equal(result.target.asset, mp4);
  assert.equal(result.target.kind, "video");
  assert.equal(db().prepare("SELECT state FROM publish WHERE id=?").get(publishId).state, "auto_running");
});

test("ACC-cover-01 小红书计划使用版本封面，平台专属值优先", async () => {
  const dir = imageDir("video-cover-plan", ["clip.mp4", "version.jpg", "platform.jpg"]);
  const cover = join(dir, "version.jpg");
  const platformCover = join(dir, "platform.jpg");
  const publishId = fixture(join(dir, "clip.mp4"), { cover });
  const preview = () => adapter.publish({ publishId, dryRun: true });
  assert.equal((await preview()).target.cover, cover);
  db().prepare("UPDATE publish SET overrides_json = ? WHERE id = ?").run(JSON.stringify({ xiaohongshu: { cover: platformCover } }), publishId);
  assert.equal((await preview()).target.cover, platformCover);
});

// Simulate the publishing DOM and run the adapter's actual cover expressions.
// The first frame is also 3:4, so changing URL and matching the ratio are insufficient.
const COVER_EDITOR_DOM = /^<div class="d-modal cover-modal main-cover-editor-modal">设置封面/;

function simulatedVideoPage(scenario, uploadText = "", { videoSize = [1080, 1440], coverSize = [300, 400] } = {}) {
  const uploads = [];
  const cropRects = [];
  const clicks = [];
  const keys = [];
  const navigations = [];
  let guideVisible = true;
  let hovered = false;
  let opened = false;
  let previewSrc = "blob:default";
  let uploadedCover;
  let acceptedCover;
  let uploadElapsed = 0;
  let title = "";
  const control = (innerText, x) => ({
    innerText, getAttribute: () => null, getClientRects: () => [1], scrollIntoView() {},
    getBoundingClientRect: () => ({ x: x - 0.5, y: -0.5, width: 1, height: 1 }),
    contains(element) { return element === this; },
  });
  const edit = control("编辑封面", 1);
  const save = control("完成", 2);
  Object.defineProperty(save, "disabled", {
    get: () => scenario === "auto-close" || (scenario === "delayed-save" && uploadElapsed < 3000),
  });
  const unrelatedSave = control("完成", 3);
  const decorativeLabel = control("完成", 4);
  const heading = control("设置封面", 6);
  const thumbnail = { ...control("", 7), className: "default" };
  const file = { accept: "image/*", className: "upload-input" };
  const videoFile = { accept: "video/*" };
  const image = (currentSrc, width, height, pixels) => ({
    currentSrc, pixels, naturalWidth: width, naturalHeight: height, getClientRects: () => [1],
  });
  const frame = image("blob:video-frame", ...videoSize, 80);
  const originalCover = { width: coverSize[0], height: coverSize[1], pixels: 170 };
  const isLandscape = videoSize[0] > videoSize[1];
  const guide = {
    innerText: "PK封面新功能引导",
    getAttribute: (name) => ({ "aria-label": "PK封面新功能引导", class: "pk-cover-guide-popover" }[name] ?? null),
    getClientRects: () => [1],
    outerHTML: '<div role="dialog" aria-label="PK封面新功能引导" class="pk-cover-guide-popover">',
    querySelector: () => unrelatedSave,
    querySelectorAll: (selector) => selector.startsWith("input") ? [] : [unrelatedSave],
  };
  const dialog = {
    innerText: "设置封面 上传 完成",
    getAttribute: (name) => name === "class" ? "d-modal cover-modal main-cover-editor-modal" : null,
    getClientRects: () => [1],
    outerHTML: '<div class="d-modal cover-modal main-cover-editor-modal">设置封面' + "x".repeat(9000),
    querySelector(selector) {
      if (selector === "input[type=file][accept*=image]") return file;
      return save;
    },
    querySelectorAll(selector) {
      if (selector === "input[type=file]") return [videoFile, file];
      if (selector === "img:not(.uploaded-thumbnail)") return [frame];
      if (selector === "img") {
        return acceptedCover ? [frame, image("blob:uploaded", acceptedCover.width, acceptedCover.height, acceptedCover.pixels)] : [frame];
      }
      return selector.startsWith("button") && !selector.includes("div") ? [save] : [save, decorativeLabel];
    },
  };
  const area = {
    className: "cover-plugin-preview",
    querySelector: (selector) => selector === ".default" ? thumbnail : null,
    querySelectorAll: () => [heading, ...(hovered && scenario !== "fallback" ? [edit] : [])],
  };
  heading.parentElement = edit.parentElement = area;
  const document = {
    body: { innerText: uploadText },
    elementFromPoint: () => opened ? save : null,
    querySelector(selector) {
      if (selector === ".cover-plugin-preview") return area;
      if (selector === ".cover-plugin-preview .default") return thumbnail;
      return this.querySelectorAll(selector)[0] ?? null;
    },
    querySelectorAll(selector) {
      if (selector === "video") return [];
      if (selector === ".main-cover-editor-modal") return opened ? [dialog] : [];
      if (selector === "[role=dialog]") return guideVisible ? [guide] : [];
      if (selector === "[class*=modal], [class*=dialog]") return opened ? [dialog] : [];
      return [...area.querySelectorAll(), unrelatedSave];
    },
    createElement() {
      let pixels;
      return {
        getContext: () => ({
          drawImage: (source, ...rect) => {
            if (rect.length === 8) {
              cropRects.push(rect);
              pixels = 60;
            } else {
              pixels = source.pixels;
            }
          },
          getImageData: (_x, _y, width, height) => ({ data: new Uint8Array(width * height * 4).fill(pixels) }),
        }),
        toDataURL(type) {
          assert.equal(type, "image/jpeg");
          assert.equal(pixels, 60);
          return `data:${type};base64,${btoa(JSON.stringify({ width: this.width, height: this.height, pixels: 110 }))}`;
        },
      };
    },
  };
  const context = createContext({
    document, atob, Blob, setTimeout, clearTimeout, location: { pathname: "/publish/publish" },
    getComputedStyle: (element) => ({
      backgroundImage: element === thumbnail ? `url("${previewSrc}")` : "none",
      visibility: "visible",
      opacity: "1",
      pointerEvents: element === save && ["stuck-save", "escape-recovers"].includes(scenario) ? "none" : "auto",
    }),
    Image: class {
      async decode() {
        const displayed = this.src === "blob:reencoded-cover" && acceptedCover
          ? image(this.src, acceptedCover.width, acceptedCover.height, acceptedCover.pixels + 2)
          : frame;
        Object.assign(this, displayed);
      }
    },
    createImageBitmap: async (blob) => {
      const bytes = await blob.text();
      return { ...(bytes === "fake image" ? originalCover : JSON.parse(bytes)), close() {} };
    },
  });
  const run = (expr, args = []) => runInContext(args.length ? `(${expr})(...${JSON.stringify(args)})` : expr, context);
  const tab = {
    async goto(url) { navigations.push(url); },
    async eval(expr, ...args) {
      if (typeof expr === "function") {
        if (expr.name === "listPageState") return null;
        if (expr.name === "publishSuccessPage") return true;
      }
      if (expr.includes("?.value")) return title;
      if (expr.includes("publish/success") || expr.includes("upload-input") || expr.includes("activeElement")) return true;
      if (expr.includes("scrollIntoView") && expr.includes("placeholder")) return [5, 0];
      return run(expr, args);
    },
    async waitFor(expr, args, { what, timeout = 30e3, every = 500 }) {
      if (!/封面/.test(what) && what !== "取消封面编辑") return true;
      for (let elapsed = 0; ; elapsed += every) {
        const result = await run(expr, args);
        if (result) return result;
        if (!uploadedCover || elapsed + every > timeout) throw new Error(`等不到${what}`);
        uploadElapsed += every;
        if (scenario === "auto-close" && opened && uploadElapsed >= 500) {
          opened = false;
          previewSrc = "blob:reencoded-cover";
        }
      }
    },
    async upload(expr, files) {
      uploads.push(...files);
      if (expr.includes("[accept*=mp4]")) return;
      assert.equal(run(expr), file);
      const fileBytes = readFileSync(files[0], "utf8");
      uploadedCover = fileBytes === "fake image" ? originalCover : JSON.parse(fileBytes);
      if (!isLandscape || uploadedCover.width * 3 === uploadedCover.height * 4) acceptedCover = uploadedCover;
      if (scenario === "first-frame") {
        previewSrc = "blob:refreshed-first-frame";
      }
    },
    async send(method, params) {
      assert.equal(method, "Input.dispatchMouseEvent");
      assert.deepEqual(params, { type: "mouseMoved", x: 7, y: 0 });
      hovered = true;
    },
    async click([x]) {
      clicks.push(x);
      if ((x === 1 && hovered) || (x === 7 && scenario === "fallback")) opened = true;
      if (x === 2) {
        assert.equal(save.disabled, false, "a disabled button must not be clicked");
        assert.equal(context.getComputedStyle(save).pointerEvents, "auto", "an unclickable button must not be clicked");
        if (scenario === "rerender-save" && clicks.filter((click) => click === 2).length === 1) return;
        opened = false;
        if (acceptedCover && ["ok", "delayed-save", "rerender-save"].includes(scenario)) previewSrc = "blob:reencoded-cover";
        if (scenario === "fallback") previewSrc = "blob:uploaded";
      }
    },
    async key(key) {
      keys.push(key);
      if (key === "Escape") {
        guideVisible = false;
        if (scenario === "escape-recovers" && keys.filter((key) => key === "Escape").length === 2) opened = false;
      }
    },
    async type(value) { if (clicks.at(-1) === 5) title = value; },
    async clickInShadow(host, label, { beforePress }) {
      if (await beforePress() === false) return false;
      clicks.push(label);
    },
    async setPermission() {},
    async observeJson() {
      return {
        read: async () => clicks.includes("发布") && !tab.noReceipt ? [{ body: { success: true, data: { id: "xhs_cover" } } }] : [],
        close() {},
      };
    },
    async screenshot() { return Buffer.from("offline screenshot"); },
  };
  return { tab, uploads, cropRects, clicks, keys, navigations, uploadedCover: () => uploadedCover };
}

for (const { scenario, videoSize, coverSize, cropped } of [
  { scenario: "landscape-portrait", videoSize: [1920, 1080], coverSize: [1080, 1440], cropped: true },
  { scenario: "portrait-portrait", videoSize: [1080, 1920], coverSize: [1080, 1440], cropped: false },
  { scenario: "landscape-landscape", videoSize: [1920, 1080], coverSize: [1440, 1080], cropped: false },
]) {
  test(`ACC-xhs-cover-03 ${scenario} 上传正确封面并记录裁剪经过`, async () => {
    const dir = imageDir(`cover-${scenario}`, ["clip.mp4", "version.jpg"]);
    const video = join(dir, "clip.mp4");
    const cover = join(dir, "version.jpg");
    const publishId = fixture(video, { covers: { "3:4": cover } });
    const { tab, uploads, cropRects, uploadedCover } = simulatedVideoPage("ok", "", { videoSize, coverSize });
    let result;
    const handlers = buildHandlers([{
      platform: "xiaohongshu", publish: "web", collect: "none", cover: adapter.capabilities.cover,
      adapter: { publish: async (input) => { result = await adapter.publish({ ...input, tab }); return result; } },
    }]);
    assert.equal((await handlers.publish({ target_id: publishId })).state, "published");

    const cropNote = "小红书横屏视频只能用横版封面，已把封面居中裁成 4:3";
    assert.equal(uploads.length, 2);
    assert.equal(uploads[0], video);
    assert.deepEqual(result.notes, cropped ? [cropNote] : null);
    if (cropped) {
      assert.notEqual(uploads[1], cover);
      assert.match(uploads[1], /\.jpg$/);
      assert.equal(existsSync(uploads[1]), false, "the temporary JPEG is removed after verification");
      assert.deepEqual(cropRects, [[0, 315, 1080, 810, 0, 0, 1080, 810]]);
      assert.deepEqual(uploadedCover(), { width: 1080, height: 810, pixels: 110 });
      assert.equal(readFileSync(cover, "utf8"), "fake image");
    } else {
      assert.equal(uploads[1], cover);
      assert.deepEqual(cropRects, []);
    }
    const events = db().prepare("SELECT type, payload_json FROM event WHERE publish_id = ? AND type IN ('publish.cover_set', 'publish.cover_not_set', 'publish.needs_followup') ORDER BY rowid").all(publishId);
    assert.deepEqual(events.map(({ type, payload_json }) => {
      const { filename, hint } = JSON.parse(payload_json);
      return [type, filename ?? hint];
    }), [["publish.cover_set", "version.jpg"], ...(cropped ? [["publish.needs_followup", cropNote]] : [])]);
  });
}

for (const [scenario, saveClicks] of [["delayed-save", 1], ["auto-close", 0], ["rerender-save", 2]]) {
  test(`ACC-xhs-cover-02 封面确认 ${scenario} 后核对通过`, async () => {
    const dir = imageDir(`cover-${scenario}`, ["clip.mp4", "version.jpg"]);
    const video = join(dir, "clip.mp4");
    const cover = join(dir, "version.jpg");
    const publishId = fixture(video);
    const { tab, uploads, clicks, navigations } = simulatedVideoPage(scenario);
    const result = await adapter.publish({ publishId, tab, covers: { "3:4": cover } });

    assert.equal(result.id, "xhs_cover");
    assert.equal(result.notes, null, result.notes?.join("\n"));
    assert.deepEqual(uploads, [video, cover]);
    assert.equal(navigations.length, 1);
    assert.equal(clicks.filter((click) => click === 2).length, saveClicks);
    const events = db().prepare("SELECT type, payload_json FROM event WHERE publish_id = ? AND type LIKE 'publish.cover_%'").all(publishId);
    assert.deepEqual(events.map(({ type, payload_json }) => [type, JSON.parse(payload_json).filename]), [["publish.cover_set", "version.jpg"]]);
  });
}

for (const scenario of ["stuck-save", "escape-recovers"]) {
  test(`ACC-xhs-cover-02 完成一直点不了，按两次 Escape，${scenario === "stuck-save" ? "关不掉就停止发布" : "关掉后继续发布"}`, async () => {
    const dir = imageDir(`cover-${scenario}`, ["clip.mp4", "version.jpg"]);
    const video = join(dir, "clip.mp4");
    const cover = join(dir, "version.jpg");
    const publishId = fixture(video);
    const { tab, uploads, clicks, keys, navigations } = simulatedVideoPage(scenario);
    const publish = adapter.publish({ publishId, tab, covers: { "3:4": cover } });
    const warning = "封面没设上：封面编辑框里的「完成」一直点不了";
    if (scenario === "stuck-save") {
      await assert.rejects(publish, (error) => {
        assert.equal(error.code, "flaky_ui");
        assert.ok(error.message.includes(warning), error.message);
        return true;
      });
    } else {
      const result = await publish;
      assert.equal(result.id, "xhs_cover");
      assert.deepEqual(result.notes, [warning]);
    }
    assert.deepEqual(uploads, [video, cover]);
    assert.equal(navigations.length, 1);
    assert.equal(clicks.includes(2), false);
    assert.equal(clicks.includes("发布"), scenario === "escape-recovers");
    assert.deepEqual(keys, ["Escape", "Escape"]);
    const event = db().prepare("SELECT payload_json FROM event WHERE publish_id = ? AND type = 'publish.cover_not_set'").get(publishId);
    const { message, evidence } = JSON.parse(event.payload_json);
    assert.equal(message, warning);
    assert.equal(readFileSync(evidence.screenshot, "utf8"), "offline screenshot");
    const dom = readFileSync(evidence.dialog, "utf8");
    assert.match(dom, COVER_EDITOR_DOM);
    assert.equal(dom.length, 8192);
  });
}

test("ACC-pubtimeout-01 小红书从发布页读百分比，上传等待可被中止", async () => {
  const publishId = fixture(join(imageDir("video-upload-progress", ["clip.mp4"]), "clip.mp4"));
  const { tab, clicks } = simulatedVideoPage("ok", "正在上传 12.5％");
  const controller = new AbortController();
  const progress = [];
  await assert.rejects(adapter.publish({
    publishId, tab, signal: controller.signal,
    onUploadProgress(percent) {
      progress.push(percent);
      controller.abort();
    },
  }));
  assert.deepEqual(progress, [12.5]);
  assert.ok(!clicks.includes("发布"));
});

async function renderWork(work) {
  let click;
  const main = {
    innerHTML: "",
    addEventListener(type, listener) { if (type === "click") click = listener; },
    querySelector: () => null, querySelectorAll: () => [],
  };
  const window = {
    VK: {
      work: async () => ({ work }), ready: async () => {}, request: async () => ({}),
      current: () => null, media: (id) => `/media/${id}`,
    },
    addEventListener() {},
  };
  const document = { readyState: "loading", getElementById: () => main, querySelector: () => null, documentElement: {}, addEventListener() {} };
  const context = createContext({
    window, document, location: { search: `?id=${work.id}` }, URL, URLSearchParams,
    CSS: { escape: (value) => value }, MutationObserver: class { observe() {} },
  });
  const source = (file) => readFileSync(new URL(`../../web/public/${file}`, import.meta.url), "utf8");
  for (const file of ["shell.js", "panel.js"]) runInContext(source(file), context);
  await runInContext(source("work.html").match(/<script>\s*([\s\S]+?)<\/script>/)[1], context);
  click({ target: { closest: () => ({ dataset: { see: work.cuts[0].id } }) } });
  return main.innerHTML;
}

test("ACC-xhs-cover-01 改版页面可设封面并发布，同为 3:4 的首帧刷新仍按 ACC-cover-08 判失败", async () => {
  const dir = imageDir("video-cover-form", ["clip.mp4", "version.jpg"]);
  const video = join(dir, "clip.mp4");
  const cover = join(dir, "version.jpg");
  for (const scenario of ["ok", "fallback", "missing", "first-frame"]) {
    const wanted = scenario === "missing" ? join(dir, "missing.jpg") : cover;
    const publishId = fixture(video, { cover: wanted });
    const { tab, uploads, clicks } = simulatedVideoPage(scenario);
    const covers = { "3:4": wanted };
    const result = await adapter.publish({ publishId, tab, covers });
    assert.equal(result.state, "published");
    assert.equal(result.id, "xhs_cover");
    if (scenario === "ok" || scenario === "fallback") assert.equal(result.notes, null, result.notes?.join("\n"));
    applyPublishResult(publishId, result, { covers }, { collect: false });
    const { work_id: workId } = db().prepare("SELECT work_id FROM publish WHERE id = ?").get(publishId);
    const work = showWork(workId);
    const published = work.cuts[0].publishes[0];
    assert.equal(published.coverHistory, undefined);
    assert.deepEqual(uploads, scenario === "missing" ? [video] : [video, cover]);
    assert.equal(clicks.filter((label) => label === "发布").length, 1);
    const event = db().prepare("SELECT payload_json FROM event WHERE publish_id = ? AND type = 'publish.cover_not_set'").get(publishId);
    if (scenario === "ok" || scenario === "fallback") {
      assert.deepEqual(clicks.slice(0, 2), [scenario === "fallback" ? 7 : 1, 2]);
      assert.equal(event, undefined);
      assert.equal(published.coverSet.filename, "version.jpg");
      const html = await renderWork(work);
      assert.match(html, /<summary>看经过<\/summary>[\s\S]*<span class="">小红书 封面已设为 version\.jpg<\/span>/);
      assert.doesNotMatch(html, /封面没设上/);
    } else if (scenario === "missing") {
      assert.match(result.notes[0], /封面没设上.*文件不存在/);
      assert.equal(published.coverSet, undefined);
    } else {
      assert.deepEqual(clicks.slice(0, 2), [1, 2]);
      assert.match(result.notes[0], /封面没设上.*预览与上传的封面一致/);
      const { message, evidence } = JSON.parse(event.payload_json);
      assert.equal(message, result.notes[0]);
      assert.equal(published.coverWarning.message, message);
      const html = await renderWork(work);
      assert.match(html, /class="cvbad" role="alert"[^>]*>小红书 封面没设上/);
      assert.match(html, /<summary>看经过<\/summary>[\s\S]*小红书 封面没设上/);
      assert.doesNotMatch(html, /封面已设为/);
      assert.equal(readFileSync(evidence.screenshot, "utf8"), "offline screenshot");
      const dom = readFileSync(evidence.dialog, "utf8");
      assert.match(dom, COVER_EDITOR_DOM);
      assert.equal(dom.length, 8192);
    }
  }
});

const emptyNoteManager = async () => ({
  async goto() {},
  async collectJson(_match, run) { await run(); return []; },
  async close() {},
});

test("ACC-cover-08 发布前失败或发布结果待确认时仍保留封面警告与取证", async () => {
  const dir = imageDir("video-cover-unconfirmed", ["clip.mp4", "version.jpg"]);
  const cover = join(dir, "version.jpg");
  for (const outcome of ["flaky_ui", "result_unconfirmed"]) {
    const publishId = fixture(join(dir, "clip.mp4"));
    const { tab, clicks } = simulatedVideoPage("first-frame");
    if (outcome === "flaky_ui") {
      const waitFor = tab.waitFor;
      tab.waitFor = async (expr, args, options) => {
        if (options.what === "发布按钮可用") throw new Error("等不到发布按钮");
        return waitFor(expr, args, options);
      };
    } else {
      tab.noReceipt = true;
    }
    await assert.rejects(adapter.publish({ publishId, tab, covers: { "3:4": cover }, openTab: emptyNoteManager }), (error) => {
      assert.equal(error.code, outcome);
      applyPublishError(publishId, error);
      return true;
    });
    assert.equal(clicks.filter((label) => label === "发布").length, Number(outcome === "result_unconfirmed"));
    const events = db().prepare("SELECT payload_json FROM event WHERE publish_id = ? AND type = 'publish.cover_not_set'").all(publishId);
    assert.equal(events.length, 1);
    const { message, evidence } = JSON.parse(events[0].payload_json);
    assert.match(message, /^封面没设上：/);
    assert.equal(readFileSync(evidence.screenshot, "utf8"), "offline screenshot");
    assert.match(readFileSync(evidence.dialog, "utf8"), COVER_EDITOR_DOM);
    const { work_id: workId } = db().prepare("SELECT work_id FROM publish WHERE id = ?").get(publishId);
    const work = showWork(workId);
    const [publish] = work.cuts[0].publishes;
    if (outcome === "result_unconfirmed") {
      assert.equal(publish.state, "notify_pending");
      assert.equal(publish.error.code, "result_unconfirmed");
    }
    assert.equal(publish.coverWarning.message, message);
    assert.equal(publish.coverSet, undefined);
    const html = await renderWork(work);
    assert.match(html, /class="cvbad" role="alert"[^>]*>小红书 封面没设上/);
    assert.match(html, /<summary>看经过<\/summary>[\s\S]*小红书 封面没设上/);
  }
});

for (const retry of ["ok", "first-frame"]) {
  test(`ACC-cover-08 同一平台稿重试：${retry === "ok" ? "成功后收起红字，保留失败经过" : "再次失败保留两次现场"}`, async () => {
    const dir = imageDir(`video-cover-retry-${retry}`, ["clip.mp4", "version.jpg"]);
    const cover = join(dir, "version.jpg");
    const publishId = fixture(join(dir, "clip.mp4"), { covers: { "3:4": cover } });
    const first = simulatedVideoPage("first-frame");
    const waitFor = first.tab.waitFor;
    first.tab.waitFor = async (expr, args, options) => {
      if (options.what === "发布按钮可用") throw new Error("等不到发布按钮");
      return waitFor(expr, args, options);
    };
    let tab = first.tab;
    const handlers = buildHandlers([{
      platform: "xiaohongshu", publish: "web", collect: "none", cover: adapter.capabilities.cover,
      adapter: { publish: (input) => adapter.publish({ ...input, tab }) },
    }]);
    const run = { id: `attempt_${publishId}`, target_id: publishId };
    await assert.rejects(handlers.publish(run), { code: "flaky_ui" });
    assert.ok(!first.clicks.includes("发布"));
    const events = db().prepare(`SELECT created_at, dedupe_key, payload_json FROM event
      WHERE publish_id = ? AND type = 'publish.cover_not_set' ORDER BY created_at, rowid`);
    assert.equal(events.all(publishId).length, 1);

    tab = simulatedVideoPage(retry).tab;
    assert.equal((await handlers.publish(run)).state, "published");
    const { work_id: workId } = db().prepare("SELECT work_id FROM publish WHERE id = ?").get(publishId);
    const work = showWork(workId);
    const [publish] = work.cuts[0].publishes;
    assert.equal(publish.coverHistory.length, 2);
    const html = await renderWork(work);
    const warnings = events.all(publishId);

    if (retry === "ok") {
      assert.equal(publish.coverWarning, undefined);
      assert.equal(publish.coverSet.filename, "version.jpg");
      assert.equal(warnings.length, 1);
      assert.doesNotMatch(html, /class="cvbad" role="alert"/);
      assert.match(html, /<summary>看经过<\/summary>[\s\S]*第 1 次核对，封面没设上[\s\S]*第 2 次核对，封面已设为 version\.jpg/);
    } else {
      assert.equal(warnings.length, 2);
      assert.ok(warnings.every(({ dedupe_key }) => dedupe_key));
      assert.notEqual(warnings[0].dedupe_key, warnings[1].dedupe_key);
      assert.equal(publish.coverSet, undefined);
      assert.equal(publish.coverWarning.at, warnings[1].created_at);
      assert.match(html, /class="cvbad" role="alert"[^>]*>小红书 封面没设上/);
      assert.match(html, /<summary>看经过<\/summary>[\s\S]*第 1 次核对，封面没设上[\s\S]*第 2 次核对，封面没设上/);
      const [earlier, latest] = warnings.map(({ payload_json }) => JSON.parse(payload_json).evidence);
      assert.notEqual(earlier.screenshot, latest.screenshot);
      assert.notEqual(earlier.dialog, latest.dialog);
      for (const { screenshot, dialog } of [earlier, latest]) {
        assert.equal(readFileSync(screenshot, "utf8"), "offline screenshot");
        assert.match(readFileSync(dialog, "utf8"), COVER_EDITOR_DOM);
      }
    }
  });
}

for (const retry of [false, true]) {
  test(`ACC-cover-08 ${retry ? "封面失败后重试通过" : "首次封面核对通过"}，发布结果待确认也保留成功经过`, async () => {
    const dir = imageDir(`video-cover-ok-unconfirmed-${retry}`, ["clip.mp4", "version.jpg"]);
    const cover = join(dir, "version.jpg");
    const publishId = fixture(join(dir, "clip.mp4"), { covers: { "3:4": cover } });
    const { work_id: workId } = db().prepare("SELECT work_id FROM publish WHERE id = ?").get(publishId);
    const coverEvents = db().prepare(`SELECT type, payload_json FROM event
      WHERE publish_id = ? AND type IN ('publish.cover_not_set', 'publish.cover_set') ORDER BY created_at, rowid`);
    let tab;
    let eventsBeforeTitle;
    const handlers = buildHandlers([{
      platform: "xiaohongshu", publish: "web", collect: "none", cover: adapter.capabilities.cover,
      adapter: {
        publish: (input) => adapter.publish({
          ...input,
          tab,
          openTab: emptyNoteManager,
          onStep(step) {
            input.onStep(step);
            if (step === "填写标题") eventsBeforeTitle = coverEvents.all(publishId);
          },
        }),
      },
    }]);
    const run = { id: `attempt_${publishId}`, target_id: publishId };
    if (retry) {
      tab = simulatedVideoPage("first-frame").tab;
      const waitFor = tab.waitFor;
      tab.waitFor = async (expr, args, options) => {
        if (options.what === "发布按钮可用") throw new Error("等不到发布按钮");
        return waitFor(expr, args, options);
      };
      await assert.rejects(handlers.publish(run), { code: "flaky_ui" });
      assert.match(showWork(workId).cuts[0].publishes[0].coverWarning.message, /^封面没设上：/);
    }

    const verified = simulatedVideoPage("ok");
    tab = verified.tab;
    tab.noReceipt = true;
    assert.deepEqual(await handlers.publish(run), { state: "notify_pending", error: "result_unconfirmed" });
    assert.equal(verified.clicks.filter((label) => label === "发布").length, 1);

    const work = showWork(workId);
    const [publish] = work.cuts[0].publishes;
    assert.equal(publish.state, "notify_pending");
    assert.equal(publish.error.code, "result_unconfirmed");
    assert.deepEqual(eventsBeforeTitle.map(({ type }) => type), retry
      ? ["publish.cover_not_set", "publish.cover_set"]
      : ["publish.cover_set"]);
    assert.deepEqual(JSON.parse(eventsBeforeTitle.at(-1).payload_json), { filename: "version.jpg" });
    assert.deepEqual(coverEvents.all(publishId), eventsBeforeTitle);
    assert.equal(publish.coverWarning, undefined);
    assert.equal(publish.coverSet.filename, "version.jpg");
    const html = await renderWork(work);
    assert.doesNotMatch(html, /class="cvbad" role="alert"/);
    if (retry) {
      assert.equal(publish.coverHistory.length, 2);
      assert.match(html, /<summary>看经过<\/summary>[\s\S]*第 1 次核对，封面没设上[\s\S]*第 2 次核对，封面已设为 version\.jpg/);
    } else {
      assert.equal(publish.coverHistory, undefined);
      assert.match(html, /<summary>看经过<\/summary>[\s\S]*<span class="">小红书 封面已设为 version\.jpg<\/span>/);
    }
  });
}
// ---- ACC-publish-08 / 09：以发布接口响应为准；点击后判不出不可重试
import { noteIdFromPublishResponse, findPostedNote } from "../src/index.mjs";
import { ERROR_CODES, isRetryable } from "../../core/src/errors.mjs";

test("publish API response gives the note id; failures give null", () => {
  assert.equal(noteIdFromPublishResponse({ success: true, data: { id: "n1" } }), "n1");
  assert.equal(noteIdFromPublishResponse({ code: 0, data: { note_id: 7 } }), "7");
  assert.equal(noteIdFromPublishResponse({ success: false, data: { id: "n1" } }), null);
  assert.equal(noteIdFromPublishResponse(null), null);
});

test("note manager lookup matches title and ignores older same-title notes", () => {
  const since = Date.now();
  const bodies = [{ data: { notes: [{ id: "old", title: "T", post_time: since - 3600e3 }, { id: "new", title: "T", post_time: since + 1000 }] } }];
  assert.equal(findPostedNote(bodies, "T", since), "new");
  assert.equal(findPostedNote(bodies, "other", since), null);
});

test("ACC-unconfirmed-03 重发前只把本轮开始后、带时间的唯一同名笔记认作原稿", () => {
  const since = Date.now();
  const find = (...notes) => findPostedNote([{ data: { notes } }], "T", since, { strict: true });
  const old = { id: "old", title: "T", post_time: since - 1000 };
  const undated = { id: "undated", title: "T" };
  const match = { id: "match", title: "T", post_time: since + 1000 };
  assert.equal(find(old, undated), null);
  assert.equal(find(old, undated, match), "match");
  assert.equal(find(match, { ...match, id: "ambiguous" }), null);
});

test("result_unconfirmed is not retryable and never escalates to draft", () => {
  assert.equal(isRetryable("result_unconfirmed"), false);
  assert.equal(ERROR_CODES.result_unconfirmed.escalateTo, undefined);
  assert.equal(ERROR_CODES.result_unconfirmed.publishState, "notify_pending");
});

test("图文可见性：private 映射到「仅自己可见」，private_then_public 先发私密并留 followup", () => {
  const files = ["/tmp/01.png", "/tmp/02.png"];
  const priv = planImageNote({ asset: "/tmp/imgs", files, visibility: "private" });
  assert.equal(priv.visibilityText, "仅自己可见");
  assert.equal(priv.wantsPublicFollowup, false);

  const later = planImageNote({ asset: "/tmp/imgs", files, visibility: "private_then_public" });
  assert.equal(later.visibilityText, "仅自己可见");
  assert.equal(later.wantsPublicFollowup, true, "先发私密、再由 followup 提醒改公开，不假装已经公开");

  assert.throws(() => planImageNote({ asset: "/tmp/imgs", files, visibility: "unlisted" }), /不认识的可见性/);
});

test("平台拒绝文案：摘出平台自己的那句话，摘不到不编", () => {
  assert.equal(rejectionSentenceOf("发布\n因违反社区规范禁止发笔记"), "因违反社区规范禁止发笔记");
  assert.equal(rejectionSentenceOf("发布成功"), "");
  assert.equal(rejectionSentenceOf(null), "");
});

// ── 点「发布」要看效果（ACC-publish-07 第 5 轮：按钮可点、事件也到了，平台却没发出提交）──
//
// 假页面：eval(NET_HOOK) 装钩子；eval(其他) 是快照；clickInShadow 由 onClick 决定这一下有没有效果。
function fakePage({ onClick, uploads = 0 } = {}) {
  const page = { url: "https://creator.xiaohongshu.com/publish/publish", text: "发布笔记 2/18", btn: "false|false", seen: 3, uploads, submits: [], clicks: 0, hooked: false };
  const tab = {
    async eval(expr) {
      if (expr === NET_HOOK) {
        page.hooked = true;
        return true;
      }
      const { clicks, ...shot } = page;
      return JSON.stringify(shot);
    },
    async clickInShadow(host, text) {
      assert.equal(host, "xhs-publish-btn");
      assert.equal(text, "发布");
      page.clicks += 1;
      onClick?.(page);
    },
  };
  return { page, tab };
}
const fast = { budgetMs: 2000, settleMs: 300, gaps: [80, 120, 160], every: 10 };

test("提交：点一次就发出提交且接口确认 → published，只点一次", async () => {
  const { page, tab } = fakePage({
    onClick: (p) => {
      p.submits.push({ at: Date.now(), status: 200, body: JSON.stringify({ success: true, code: 0, data: { id: "n-real-1" } }), done: Date.now() });
      p.url = "https://creator.xiaohongshu.com/publish/success";
    },
  });
  const r = await submitAndWait(tab, () => {}, fast);
  assert.equal(r.state, "published");
  assert.equal(page.clicks, 1);
  assert.equal(page.hooked, true);
});

test("提交：前几次点击没发出提交请求 → 按退避再点，直到平台真的收下", async () => {
  const steps = [];
  const { page, tab } = fakePage({
    onClick: (p) => {
      if (p.clicks < 3) return; // 前两下：事件到了按钮，但平台没有发出提交（验收现场）
      p.submits.push({ at: Date.now(), status: 200, body: JSON.stringify({ success: true, data: { note_id: "n-real-2" } }), done: Date.now() });
      p.text = "发布成功";
    },
  });
  const r = await submitAndWait(tab, (s) => steps.push(s), fast);
  assert.equal(r.state, "published");
  assert.equal(page.clicks, 3);
  assert.ok(steps.some((s) => /第 2 次点击发布/.test(s)), steps.join(" / "));
});

test("提交：已发出提交就绝不再点（避免重复发帖），回执失败把平台原话带给人", async () => {
  const { page, tab } = fakePage({
    onClick: (p) => {
      const rec = { at: Date.now(), status: 0, body: "", done: 0 };
      p.submits.push(rec);
      setTimeout(() => Object.assign(rec, { status: 200, body: JSON.stringify({ success: false, code: -9135, msg: "笔记包含敏感信息" }), done: Date.now() }), 300);
    },
  });
  await assert.rejects(
    submitAndWait(tab, () => {}, fast),
    (err) => err instanceof AdapterError && err.code === "platform_reject" && /笔记包含敏感信息/.test(err.message),
  );
  assert.equal(page.clicks, 1);
});

test("提交：一直没发出提交 → 预算内停手，核对不到就 result_unconfirmed（点击之后不再可重试）", async () => {
  const { page, tab } = fakePage({ onClick: () => {} });
  await assert.rejects(
    submitAndWait(tab, () => {}, { ...fast, budgetMs: 600 }),
    (err) => err instanceof AdapterError && err.code === "result_unconfirmed" && /点了 \d+ 次「发布」/.test(err.message) && /请到笔记管理核对/.test(err.message),
  );
  assert.ok(page.clicks >= 2, `应当重试过，实际 ${page.clicks} 次`);
});

test("提交：图片上传请求还在途时先等，不在图片没就绪时点发布", async () => {
  const { page, tab } = fakePage({
    uploads: 2,
    onClick: (p) => {
      assert.equal(p.uploads, 0, "上传请求清零前不该点发布");
      p.submits.push({ at: Date.now(), status: 200, body: JSON.stringify({ success: true, data: { id: "n3" } }), done: Date.now() });
      p.text = "发布成功";
    },
  });
  setTimeout(() => (page.uploads = 0), 100);
  const r = await submitAndWait(tab, () => {}, fast);
  assert.equal(r.state, "published");
});

test("提交：看不到页面请求（钩子失效）时最多点两次，不盲目连点", async () => {
  const { page, tab } = fakePage({ onClick: () => {} });
  page.seen = 0;
  await assert.rejects(submitAndWait(tab, () => {}, fast), (err) => err.code === "result_unconfirmed" && /观察不到/.test(err.message));
  assert.equal(page.clicks, 2);
});

test("提交回执口径：success:false / code≠0 / 非 2xx 是拒绝，空 2xx 回执算收下", () => {
  assert.equal(submitVerdict(null).state, "pending");
  assert.equal(submitVerdict({ done: 0 }).state, "pending");
  assert.equal(submitVerdict({ done: 1, status: 200, body: '{"success":true,"code":0}' }).state, "ok");
  assert.equal(submitVerdict({ done: 1, status: 200, body: "" }).state, "ok");
  assert.deepEqual(submitVerdict({ done: 1, status: 200, body: '{"success":false,"msg":"今日发布次数已达上限"}' }), { state: "rejected", message: "今日发布次数已达上限" });
  assert.equal(submitVerdict({ done: 1, status: 500, body: "oops" }).state, "rejected");
});

// ---- ACC-v2-confirm-04：确认前改过的标题（overrides_json.title）优先于作品标题
import { planNote } from "../src/index.mjs";
import { attachVersion } from "../../core/test/fixtures/attach-version.mjs";

test("planNote uses the title edited before confirmation (overrides.title)", () => {
  const base = { work_title: "原标题", meta_json: JSON.stringify({ title: "作品元标题", body: "正文" }) };
  assert.equal(planNote(base).title, "作品元标题");
  assert.equal(planNote({ ...base, overrides_json: JSON.stringify({ title: "改后的标题" }) }).title, "改后的标题");
  assert.equal(planNote({ work_title: "原标题", overrides_json: "{bad json" }).title, "原标题");
});

const { buildToday, showWorkInScope } = await import("../../core/src/overview.mjs");
const { XHS_VERIFICATION_MESSAGE, XHS_VERIFICATION_TIMEOUT } = await import("../../core/src/events.mjs");

function verificationPage({ before = false, scenario, permissionError = false } = {}) {
  const calls = [];
  const frames = [];
  let challenge = false;
  let path = "/publish/publish";
  let clicks = 0;
  let uploads = 0;
  let afterScan = 0;
  const receipt = () => frames.push({ status: 200, body: { success: true, data: { id: "verified-note" } } });
  const action = (name, ...args) => {
    assert.equal(challenge, false, `${name} must leave the verification dialog to the operator`);
    calls.push([name, ...args]);
  };
  const node = (innerText, editor = false) => ({
    innerText, getClientRects: () => [1], closest: () => editor ? {} : null,
  });
  const document = {
    title: "小红书创作服务平台",
    body: { innerText: "标题与正文都含有安全验证。" },
    querySelector(selector) { return selector.includes("input[placeholder") ? {} : null; },
    querySelectorAll() {
      return challenge ? [node("请完成安全验证")] : [node("正文里的安全验证", true)];
    },
  };
  const tab = {
    async setPermission(...args) {
      action("permission", ...args);
      if (permissionError) throw new Error("fake CDP refused");
    },
    async observeJson() {
      action("listen");
      return { read: async () => frames, close: () => calls.push(["unlisten"]) };
    },
    async goto(url) { action("goto", url); },
    async bringToFront() {
      assert.equal(challenge, true);
      calls.push(["front"]);
    },
    async waitFor(fn, args, options) { await options.beforePoll(); return true; },
    async upload() {
      action("upload");
      uploads++;
      if (before) challenge = true;
    },
    async eval(fn, ...args) {
      if (fn.name === "listPageState") {
        const context = createContext({ document, location: { pathname: path } });
        return runInContext(`(${fn})(...${JSON.stringify(args)})`, context);
      }
      if (fn.name === "publishSuccessPage") return false;
      if (fn.name === "publishButtonReady") return path === "/publish/publish" && scenario !== "disabled";
      action("eval");
      if (fn.includes("JSON.stringify({") && fn.includes("__vkNet")) {
        return JSON.stringify({ btn: "false|false", uploads: 0 });
      }
      if (fn.includes("img-idx")) return '["1"]';
      if (fn.includes("VISIBILITY") || fn.includes("e.innerText.trim() : ''")) return "公开";
      if (fn.includes("?.value")) return "测试标题";
      if (fn.includes("scrollIntoView") && fn.includes("placeholder")) return [5, 0];
      if (fn.includes("ready:")) return { ready: true, text: document.body.innerText };
      if (fn.includes("feature-guide")) return false;
      return true;
    },
    async click() { action("click"); },
    async type() { action("type"); },
    async key() { action("key"); },
    async clickInShadow(_host, _text, { beforePress }) {
      if (await beforePress() === false) return false;
      action("submit");
      clicks++;
      if ((scenario === "normal" && clicks === 1) || clicks === 2) receipt();
      else {
        challenge = true;
        if (scenario === "uncertain-receipt") frames.push({ status: 200, body: { data: {} } });
      }
    },
    async screenshot() { calls.push(["screenshot"]); return Buffer.from("verification screenshot"); },
  };
  const openTab = async ({ background }) => {
    assert.equal(background, true);
    action("open-manager");
    assert.ok(Date.now() - afterScan >= 30e3, "完整等过 30 秒接口回执");
    return {
      async goto(url) { action("manager-goto", url); },
      async close() { action("manager-close"); },
      async collectJson(_match, run) {
        await run();
        if (scenario === "unreadable") return [];
        if (scenario === "existing") return [{ body: { data: { notes: [
          { id: "already-posted", title: "测试标题", post_time: Date.now() },
        ] } } }];
        return [{ body: { data: { notes: [] } } }];
      },
    };
  };
  function scan({ manual = false, auto = false } = {}) {
    assert.equal(challenge, true);
    challenge = false;
    afterScan = Date.now();
    if (manual || auto) receipt();
    if (scenario === "left-form") path = "/publish/success";
  }
  return { tab, openTab, calls, scan, clicks: () => clicks, uploads: () => uploads };
}

test("ACC-xhs-geo-01 先拒绝创作平台定位；CDP 拒绝设置时继续发布并留经过", async () => {
  for (const permissionError of [false, true]) {
    const publishId = fixture(join(imageDir(`geo-${permissionError}`, ["clip.mp4"]), "clip.mp4"));
    const fake = verificationPage({ scenario: "normal", permissionError });
    const notes = [];
    const result = await adapter.publish({ publishId, ...fake, onNote: (note) => notes.push(note) });
    assert.equal(result.id, "verified-note");
    assert.deepEqual(fake.calls.slice(0, 3), [
      ["permission", "https://creator.xiaohongshu.com", "geolocation", "denied"],
      ["listen"],
      ["goto", "https://creator.xiaohongshu.com/publish/publish?source=official"],
    ]);
    assert.equal(notes.length, Number(permissionError));
    if (permissionError) assert.match(notes[0], /未能关闭小红书位置权限/);
    assert.ok(!fake.calls.some(([call]) => call === "front"), "正文里的安全验证不触发等待");
  }
});

for (const scenario of ["auto", "retry", "existing", "unreadable", "uncertain-receipt", "disabled", "left-form", "manual-before", "manual-after", "timeout-before", "timeout-after", "image"]) {
  test(`ACC-xhs-verify 小红书扫码恢复 ${scenario}`, async (t) => {
    const image = scenario === "image";
    const file = image ? "picture.jpg" : "clip.mp4";
    const asset = join(imageDir(`verify-${scenario}`, [file]), file);
    const publishId = fixture(asset);
    const { work_id: workId } = db().prepare("SELECT work_id FROM publish WHERE id = ?").get(publishId);
    const before = ["auto", "manual-before", "timeout-before"].includes(scenario);
    const fake = verificationPage({ scenario, before });
    const actualNow = Date.now;
    let offset = 0;
    t.mock.method(Date, "now", () => actualNow() + offset);
    let waitingCount = 0;
    let clearCount = 0;
    const messages = () => [
      buildToday().scheduled.find((p) => p.publishId === publishId)?.verificationMessage,
      showWorkInScope(workId, null).cuts[0].publishes[0].verificationMessage,
    ];
    const handlers = buildHandlers([{
      platform: "xiaohongshu", publish: "web", collect: "none",
      adapter: {
        publish: (input) => adapter.publish({
          ...input, tab: fake.tab, openTab: fake.openTab,
          onVerificationWait(remaining) {
            input.onVerificationWait(remaining);
            if (remaining == null) {
              clearCount++;
              assert.deepEqual(messages(), [undefined, undefined]);
              offset += 30e3;
              return;
            }
            waitingCount++;
            assert.deepEqual(messages(), [XHS_VERIFICATION_MESSAGE, XHS_VERIFICATION_MESSAGE]);
            assert.ok(remaining > 0 && remaining <= 600e3);
            // The browser must still be on the same page, with no additional upload or click.
            const calls = fake.calls.length;
            queueMicrotask(() => {
              assert.deepEqual(fake.calls.slice(calls), [["front"]]);
              if (scenario.startsWith("timeout")) offset += remaining;
              else fake.scan({
                manual: scenario.startsWith("manual"),
                auto: scenario === "auto" && waitingCount === 2,
              });
            });
          },
        }),
      },
    }]);
    const failure = ["unreadable", "uncertain-receipt", "disabled", "left-form", "timeout-after"].includes(scenario);
    const timedOut = scenario.startsWith("timeout");
    if (timedOut) {
      const { account_id } = db().prepare("SELECT account_id FROM publish WHERE id = ?").get(publishId);
      queuePublish({ id: publishId, account_id }, { runAfter: Date.now() - 1 });
      await createRunner({ handlers }).tick();
      const runs = db().prepare("SELECT state FROM run WHERE target_id = ?").all(publishId);
      assert.deepEqual(runs.map(({ state }) => state), [before ? "failed" : "done"]);
    } else {
      assert.equal((await handlers.publish({ target_id: publishId })).state, failure ? "notify_pending" : "published");
    }
    const row = db().prepare("SELECT state, external_id, error_code, error_message FROM publish WHERE id = ?").get(publishId);
    if (timedOut) {
      assert.equal(row.state, before ? "failed" : "notify_pending");
      assert.equal(row.error_code, before ? "timeout" : "result_unconfirmed");
      assert.match(row.error_message, new RegExp(XHS_VERIFICATION_TIMEOUT));
      const event = db().prepare("SELECT id, payload_json FROM event WHERE publish_id=? AND type='publish.attempt_failed'").get(publishId);
      const { message, evidence, error_code: errorCode } = JSON.parse(event.payload_json);
      assert.equal(errorCode, row.error_code);
      assert.equal(message.split("\n")[0], XHS_VERIFICATION_TIMEOUT);
      const screenshot = publishAttemptEvidenceFile(event.id, "screenshot");
      assert.equal(readFileSync(screenshot, "utf8"), "verification screenshot");
      assert.equal(readFileSync(evidence.screenshot, "utf8"), "verification screenshot");
      const { failureEvidence, unconfirmedHistory } = showWorkInScope(workId, null).cuts[0].publishes[0];
      if (before) {
        assert.equal(unconfirmedHistory, undefined);
        assert.deepEqual(failureEvidence.map(({ screenshot }) => screenshot), [`/media/publish-attempt/${event.id}/screenshot`]);
      } else {
        assert.equal(failureEvidence, undefined);
        assert.match(unconfirmedHistory.message, new RegExp(XHS_VERIFICATION_TIMEOUT));
        assert.equal(publishAttemptEvidenceFile(unconfirmedHistory.screenshot.split("/")[3], "screenshot"), screenshot);
      }
    } else if (!failure) {
      assert.equal(row.external_id, scenario === "existing" ? "already-posted" : "verified-note");
    }
    assert.equal(fake.uploads(), 1);
    assert.equal(fake.clicks(), ["retry", "image"].includes(scenario) ? 2 : before && scenario !== "auto" ? 0 : 1);
    assert.equal(waitingCount, scenario === "auto" ? 2 : 1);
    assert.equal(clearCount, waitingCount);
    assert.equal(fake.calls.filter(([name]) => name === "goto").length, 1);
    assert.equal(fake.calls.filter(([name]) => name === "manager-goto").length, Number(["retry", "image", "existing", "unreadable", "uncertain-receipt", "disabled", "left-form"].includes(scenario)));
  });
}

for (const submitted of [false, true]) {
  test(`ACC-xhs-verify-01 等扫码暂停发布时限并恢复计时（已提交：${submitted}）`, async () => {
    const publishId = fixture(join(imageDir(`verification-deadline-${submitted}`, ["clip.mp4"]), "clip.mp4"));
    const waiting = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const handlers = buildHandlers([{
      platform: "xiaohongshu", publish: "web", collect: "none",
      adapter: { publish: async ({ onVerificationWait, onPublishSubmitted, signal }) => {
        if (submitted) onPublishSubmitted();
        onVerificationWait(600e3);
        waiting.resolve(signal);
        await resume.promise;
        onVerificationWait(null);
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      } },
    }], { publishTimeoutMs: 60, publishMaxMs: 100 });
    const run = handlers.publish({ target_id: publishId });
    const signal = await waiting.promise;
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(signal.aborted, false);
    resume.resolve();
    if (submitted) assert.deepEqual(await run, { state: "notify_pending", error: "result_unconfirmed" });
    else await assert.rejects(run, { code: "timeout" });
    assert.equal(signal.aborted, true);
  });
}
