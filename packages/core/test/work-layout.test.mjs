// 作品页按平台排与成片封面区（#685，ACC-layout-03）：
// 标题只出现一次、一行一个平台、顺序（要核对 → 等确认 → 已发布）、单/双条横竖屏规则、
// 4 支成片 + 多张封面（含未生成平台稿的成片）逐一播放与封面展示、平台行封面小图展开、
// 确认条跨成片确认与部分失败留现场、以及版本多比例封面只读接口与静态路由。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";

const WEB = new URL("../../web/public/", import.meta.url);
const source = (file) => readFileSync(new URL(file, WEB), "utf8");
const settle = () => new Promise(setImmediate);

async function openWorkPage(work, commands = {}) {
  const pageEvents = {};
  const docEvents = {};
  const toasts = [];
  const main = {
    innerHTML: "",
    addEventListener(type, fn) { pageEvents[type] = fn; },
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  const window = {
    VK: {
      ready: async () => {},
      work: async () => ({ work }),
      request: async () => ({}),
      current: () => ({ id: "g1", name: "AssureLane" }),
      media: (vid) => `/media/${encodeURIComponent(vid)}`,
      parseTags: (t) => String(t ?? "").split(/\s+/).filter(Boolean),
      snapshot: () => ({ accounts: [] }),
      toLocalStamp: () => "2026-12-03T20:00",
      fromLocalStamp: () => Date.now() + 3600e3,
      ...commands,
    },
    addEventListener() {},
  };
  const document = {
    readyState: "loading",
    title: "",
    getElementById: (id) => (id === "main" ? main : null),
    querySelector: () => null,
    querySelectorAll: () => [],
    documentElement: {},
    addEventListener(type, fn) { (docEvents[type] ??= []).push(fn); },
  };
  const location = { search: `?id=${work.id}`, hash: "" };
  const sandbox = vm.createContext({
    window, document, location, URL, URLSearchParams, Intl,
    CSS: { escape: (x) => x },
    MutationObserver: class { observe() {} },
  });
  for (const file of ["shell.js", "panel.js"]) vm.runInContext(source(file), sandbox);
  window.VKShell.toast = (msg) => toasts.push(msg);
  await vm.runInContext(source("work.html").match(/<script>\s*([\s\S]+?)<\/script>/)[1], sandbox);

  const click = (dataset) => pageEvents.click({ target: { closest: () => ({ dataset }) } });
  const edClick = (dataset) => {
    for (const fn of docEvents.click ?? []) fn({ target: { closest: (sel) => (sel === "[data-ed]" ? { dataset } : null) } });
  };
  const edInput = (dataset, value) => {
    for (const fn of docEvents.input ?? []) fn({ target: { dataset, value } });
  };
  return { main, click, edClick, edInput, toasts };
}

test("ACC-ytvis-01 作品页 YouTube 改稿预选公开，保存为不公开或私享后显示在行上", async () => {
  const youtube = { id: "p_yt", platform: "youtube", state: "pending_confirm", title: "作品", versionId: "v1" };
  const other = { ...youtube, id: "p_dy", platform: "douyin" };
  const cut = {
    id: "c1", title: "作品", rev: 0, versions: [{ id: "v1", language: "zh" }], publishes: [youtube, other],
  };
  const work = { id: "w_yt", title: "作品", cuts: [cut] };
  const saves = [];
  const { main, edClick, edInput } = await openWorkPage(work, {
    editCut: async (id, { rev, platforms }) => {
      assert.equal(id, cut.id);
      assert.equal(rev, cut.rev++);
      const spec = JSON.parse(JSON.stringify(platforms));
      saves.push(spec);
      youtube.visibility = spec.p_yt.visibility;
      return { rev: cut.rev, publishes: [{ ...youtube, publishId: youtube.id }] };
    },
  });
  const row = () => main.innerHTML.match(/data-publish-id="p_yt"[\s\S]*?(?=<div class="plat-row|<div class="below")/)?.[0];
  assert.doesNotMatch(row(), /公开|私享/);
  edClick({ ed: "start", arg: other.id });
  assert.doesNotMatch(main.innerHTML, /谁能看到/);
  edClick({ ed: "cancel" });
  edClick({ ed: "start", arg: youtube.id });
  assert.match(main.innerHTML, /谁能看到/);
  assert.match(main.innerHTML, /<option value="public" selected>公开<\/option>/);
  assert.match(main.innerHTML, /<option value="friends">不公开（有链接的人能看）<\/option>/);
  assert.match(main.innerHTML, /<option value="private">私享（只有你）<\/option>/);
  edInput({ edf: "visibility", id: youtube.id }, "friends");
  edClick({ ed: "save" });
  await settle();
  assert.match(row(), />不公开<\/span>/);

  youtube.state = "queued";
  youtube.scheduledAt = Date.now() + 3600e3;
  edClick({ ed: "start", arg: youtube.id });
  assert.match(main.innerHTML, /<option value="friends" selected>/);
  edInput({ edf: "visibility", id: youtube.id }, "private");
  edClick({ ed: "save" });
  await settle();
  assert.match(row(), />私享<\/span>/);
  assert.deepEqual(saves, [{ p_yt: { visibility: "friends" } }, { p_yt: { visibility: "private" } }]);
});

test("ACC-aigc-01/02 在作品页改标记，确认面板同步显示或移除 AI 标注提示", async () => {
  const work = {
    id: "w_ai", title: "作品", status: { key: "awaiting_confirm" }, ai_generated: true,
    cuts: [{ id: "c_ai", title: "成片", versions: [], publishes: [
      { id: "p_ai", platform: "youtube", title: "平台稿", state: "pending_confirm", scheduledAt: Date.now() + 3600e3 },
    ] }],
  };
  const { main, click } = await openWorkPage(work, {
    request: async (path, options) => {
      assert.equal(path, "/api/works/w_ai/ai-generated");
      assert.equal(options.method, "POST");
      work.ai_generated = options.body.ai_generated;
    },
  });
  const note = /AI 生成的内容，每个平台都会按要求标注/;
  assert.match(main.innerHTML, /AI 生成，发布时各平台会标注/);
  assert.match(main.innerHTML, note);
  await click({ aiGenerated: "false" });
  assert.equal(work.ai_generated, false);
  assert.match(main.innerHTML, /不是 AI 生成/);
  assert.doesNotMatch(main.innerHTML, note);
  await click({ aiGenerated: "true" });
  assert.equal(work.ai_generated, true);
  assert.match(main.innerHTML, note);
});

test("ACC-layout-03 标题只出现一次，一行一个平台并按要核对→等确认→已发布排序，单条平台不出现横屏/竖屏、双条时注明", async () => {
  const now = Date.now();
  const TITLE = "点了不感兴趣还在推？TikTok 可能面临巨额罚款";
  const work = {
    id: "w_layout",
    title: TITLE,
    createdAt: now - 3600e3,
    status: { key: "awaiting_confirm" },
    cuts: [
      {
        id: "c_zh_v",
        title: "中文竖屏",
        versions: [{ id: "v_zh_v", language: "zh", cover: "/media/v_zh_v?cover=1", generic: { title: TITLE, body: "正文第一段", tags: ["合规", "隐私"] } }],
        publishes: [
          {
            id: "p_xhs", platform: "xiaohongshu", accountName: "AssureLane", state: "published",
            title: "点了不感兴趣还推？TikTok恐遭巨罚", publishedAt: now - 7200e3, url: "https://example.invalid/xhs",
            covers: [{ slot: "3:4", source: "version", url: "/media/publish/p_xhs/cover?slot=3%3A4" }],
          },
          {
            id: "p_bili_v", platform: "bilibili", accountName: "AssureLane", state: "published",
            title: TITLE, publishedAt: now - 7100e3, url: "https://example.invalid/bili1",
            covers: [{ slot: "4:3", source: "version", url: "/media/publish/p_bili_v/cover?slot=4%3A3" }],
          },
          {
            id: "p_dy", platform: "douyin", accountName: "AssureLane", state: "notify_pending",
            title: TITLE, error: { code: "result_unconfirmed", message: "未核对到" },
            covers: [{ slot: "9:16", source: "version", url: "/media/publish/p_dy/cover?slot=9%3A16" }],
          },
        ],
      },
      {
        id: "c_zh_h",
        title: "中文横屏",
        versions: [{ id: "v_zh_h", language: "zh", cover: "/media/v_zh_h?cover=1" }],
        publishes: [
          {
            id: "p_bili_h", platform: "bilibili", accountName: "AssureLane", state: "pending_confirm",
            title: TITLE, scheduledAt: now + 3600e3,
            covers: [{ slot: "4:3", source: "version", url: "/media/publish/p_bili_h/cover?slot=4%3A3" }],
          },
        ],
      },
      {
        id: "c_en_v",
        title: "英文竖屏",
        versions: [{ id: "v_en_v", language: "en", cover: "/media/v_en_v?cover=1" }],
        publishes: [
          {
            id: "p_tk", platform: "tiktok", accountName: "AssureLane", state: "pending_confirm",
            title: "Clicked Not interested and still got served?", scheduledAt: now + 7200e3,
            covers: [{ slot: "9:16", source: "version", url: "/media/publish/p_tk/cover?slot=9%3A16" }],
          },
        ],
      },
      {
        id: "c_en_h",
        title: "英文横屏",
        versions: [{ id: "v_en_h", language: "en", cover: "/media/v_en_h?cover=1" }],
        publishes: [
          {
            id: "p_yt", platform: "youtube", accountName: "AssureLane", state: "pending_confirm",
            title: "Clicked Not interested and still got served?", scheduledAt: now + 9000e3,
            covers: [{ slot: "16:9", source: "version", url: "/media/publish/p_yt/cover?slot=16%3A9" }],
          },
        ],
      },
    ],
  };

  const { main, click } = await openWorkPage(work);
  const html = main.innerHTML;

  // 1. 标题在整页中只出现一次（不重复出现在各平台行）
  assert.equal(html.split(TITLE).length - 1, 1, "主标题在整页只应出现一次");
  // 不同标题的平台在行上注明差别；英文标题在页头写一次，不重复出现在 TikTok / YouTube 行
  assert.match(html, /英文平台的标题：Clicked Not interested/);
  assert.match(html, /标题：点了不感兴趣还推？TikTok恐遭巨罚/);

  // 2. 确认条在标题下面、平台列表上面，不在底部
  const idxH1 = html.indexOf("<h1>");
  const idxCuts = html.indexOf("data-cuts-section");
  const idxBar = html.indexOf("data-confirm-bar");
  const idxList = html.indexOf("data-platform-list");
  assert.ok(idxH1 < idxCuts && idxCuts < idxBar && idxBar < idxList, "顺序应为：标题 → 成片和封面 → 确认条 → 平台列表");
  assert.match(html, /data-ed="confirm" data-arg="now"[^>]*>现在发这 3 条/);
  assert.match(html, /data-ed="confirm" data-arg="scheduled"[^>]*>按时间发/);

  // 3. 平台行顺序：要核对（抖音） → 等确认（B站、TikTok、YouTube） → 已发布（小红书、B站）
  const rowIds = [...html.matchAll(/data-publish-id="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(rowIds, ["p_dy", "p_bili_h", "p_tk", "p_yt", "p_xhs", "p_bili_v"]);

  // 4. 平台行横竖屏规则：抖音/TikTok/YouTube/小红书各只有 1 条，行上绝不出现「横屏」「竖屏」；B站有 2 条，才注明
  const listHtml = html.slice(idxList, html.indexOf('class="below"'));
  const rows = [...listHtml.matchAll(/<div class="plat-row[^"]*" data-platform-row="([^"]+)" data-publish-id="([^"]+)"[\s\S]*?(?=<div class="plat-row|$)/g)];
  assert.equal(rows.length, 6);
  for (const [rowHtml, platform, pubId] of rows) {
    // 每一行都有它用的封面小图按钮
    assert.match(rowHtml, /class="covb"[^>]*data-see-open="/, `${pubId} 应有封面小图按钮`);
    if (platform === "bilibili") {
      assert.match(rowHtml, /data-dup-cut>中文[横竖]屏<\/span>/, "同一平台有两条时应注明是哪一版");
    } else {
      assert.doesNotMatch(rowHtml, /横屏|竖屏|data-dup-cut/, `${platform} 只有一条时行上不应出现横屏或竖屏`);
    }
  }

  // 5. 已发布行不带状态标签，带「打开」按钮；「看经过」收在页面底部折叠区
  assert.doesNotMatch(listHtml, /class="st pub"/);
  assert.match(listHtml, /href="https:\/\/example\.invalid\/xhs"[^>]*>打开<\/a>/);
  assert.match(html, /<details class="panel hist" id="history"><summary>看经过<\/summary>/);

  // 6. 正文和话题可展开/收起
  assert.match(html, /看全文和话题/);
  click({ copyToggle: "" });
  assert.match(main.innerHTML, /#合规/);
  assert.match(main.innerHTML, /收起全文和话题/);
});

test("ACC-layout-03 成片和封面区：4 支成片（含还没生成平台稿的成片）都能点开播放，且每张封面都看得到", async () => {
  const work = {
    id: "w_4cuts",
    title: "四支成片多封面测试",
    createdAt: Date.now(),
    cuts: [
      {
        id: "c1", title: "中文竖屏",
        versions: [{ id: "v1", language: "zh", cover: "/media/v1?cover=1" }],
        publishes: [
          {
            id: "p1", platform: "xiaohongshu", state: "pending_confirm", title: "四支成片多封面测试",
            covers: [{ slot: "3:4", source: "version", url: "/media/publish/p1/cover?slot=3%3A4" }],
          },
          {
            id: "p2", platform: "douyin", state: "pending_confirm", title: "四支成片多封面测试",
            covers: [{ slot: "9:16", source: "version", url: "/media/publish/p2/cover?slot=9%3A16" }],
          },
        ],
      },
      {
        id: "c2", title: "中文横屏",
        versions: [{ id: "v2", language: "zh", cover: "/media/v2?cover=1" }],
        publishes: [
          {
            id: "p3", platform: "bilibili", state: "pending_confirm", title: "四支成片多封面测试",
            covers: [
              { slot: "4:3", source: "version", url: "/media/publish/p3/cover?slot=4%3A3" },
              { slot: "16:9", source: "platform", url: "/media/publish/p3/cover?slot=16%3A9" },
            ],
          },
        ],
      },
      {
        id: "c3", title: "英文竖屏",
        versions: [{ id: "v3", language: "en", cover: "/media/v3?cover=1" }],
        publishes: [
          {
            id: "p4", platform: "tiktok", state: "pending_confirm", title: "English vertical",
            cover: { source: "version", url: "/media/v3?cover=1" },
          },
        ],
      },
      {
        // 第 4 支成片：还没生成任何平台稿，但带多张比例封面
        id: "c4", title: "英文横屏（待配平台）",
        versions: [{
          id: "v4", language: "en",
          covers: [
            { slot: "16:9", url: "/media/v4?cover=1&slot=16%3A9" },
            { slot: "4:3", url: "/media/v4?cover=1&slot=4%3A3" },
          ],
        }],
        publishes: [],
      },
    ],
  };

  const { main, click } = await openWorkPage(work);
  assert.match(main.innerHTML, /成片和封面 · 4 支/);
  for (const cut of work.cuts) {
    assert.match(main.innerHTML, new RegExp(`data-see="${cut.id}"`), `成片区应列出 ${cut.id}`);
  }
  assert.match(main.innerHTML, /还没生成平台稿/);

  // 逐一点开 4 支成片，验证都能播放且每张封面都渲染出来
  const expectations = [
    ["c1", "/media/v1#t=0.1", ["/media/publish/p1/cover?slot=3%3A4", "/media/publish/p2/cover?slot=9%3A16"]],
    ["c2", "/media/v2#t=0.1", ["/media/publish/p3/cover?slot=4%3A3", "/media/publish/p3/cover?slot=16%3A9"]],
    ["c3", "/media/v3#t=0.1", ["/media/v3?cover=1"]],
    ["c4", "/media/v4#t=0.1", ["/media/v4?cover=1&amp;slot=16%3A9", "/media/v4?cover=1&amp;slot=4%3A3"]],
  ];
  for (const [cutId, videoSrc, coverUrls] of expectations) {
    click({ see: cutId });
    const viewer = main.innerHTML.match(/data-cut-viewer="([^"]+)"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.ok(viewer.includes(`data-cut-viewer="${cutId}"`), `应展开 ${cutId}`);
    assert.ok(viewer.includes(`src="${videoSrc}"`), `${cutId} 应有可播放视频 ${videoSrc}`);
    for (const url of coverUrls) {
      assert.ok(viewer.includes(url), `${cutId} 展开区应看到封面 ${url}`);
    }
  }
  // 收起
  click({ seeClose: "" });
  assert.doesNotMatch(main.innerHTML, /data-cut-viewer=/);

  // 点平台行上的封面小图按钮也能直接展开对应成片
  click({ seeOpen: "c2" });
  assert.match(main.innerHTML, /data-cut-viewer="c2"/);
});

test("ACC-layout-03 跨成片确认按成片依次调用 approveCut，部分失败时原地写出哪支没确认上，不静默", async () => {
  const calls = [];
  const work = {
    id: "w_multi",
    title: "多成片确认测试",
    createdAt: Date.now(),
    cuts: [
      { id: "c1", title: "中文版", versions: [{ id: "v1", language: "zh" }], publishes: [{ id: "p1", platform: "bilibili", state: "pending_confirm", title: "多成片确认测试" }] },
      { id: "c2", title: "英文版", versions: [{ id: "v2", language: "en" }], publishes: [{ id: "p2", platform: "youtube", state: "pending_confirm", title: "English title" }] },
    ],
  };
  const { main, edClick, toasts } = await openWorkPage(work, {
    async approveCut(cutId, mode) {
      calls.push([cutId, mode]);
      if (cutId === "c1") {
        work.cuts[0].publishes[0].state = "queued";
        work.cuts[0].publishes[0].scheduledAt = Date.now() + 3600e3;
        return { approved: [{ publishId: "p1", platform: "bilibili" }] };
      }
      throw new Error("YouTube 账号额度已满");
    },
  });

  edClick({ ed: "confirm", arg: "scheduled" });
  await settle();
  await settle();
  assert.deepEqual(calls, [["c1", "scheduled"], ["c2", "scheduled"]]);
  assert.match(main.innerHTML, /role="alert">以下成片没确认上：英文版：YouTube 账号额度已满/);
  assert.match(toasts.at(-1), /已确认 1 条；以下成片没确认上：英文版：YouTube 账号额度已满/);
});

test("ACC-layout-03 store.workView 与 daemon /media 路由为尚未生成平台稿的成片提供多比例封面", async () => {
  const home = mkdtempSync(join(tmpdir(), "vk-work-layout-covers-"));
  const prevHome = process.env.HIFABU_HOME;
  process.env.HIFABU_HOME = home;
  let daemon;
  const core = await import("../src/index.mjs");
  try {
    const store = await import("../src/store.mjs");
    const { createCoreHandlers } = await import("../src/handlers.mjs");
    const { startDaemon } = await import("../src/daemon.mjs");
    core.migrate();
    const assetsDir = join(home, "assets");
    mkdirSync(assetsDir, { recursive: true });
    const video = join(assetsDir, "clip.mp4");
    const cover34 = join(assetsDir, "c34.png");
    const cover169 = join(assetsDir, "c169.png");
    const bytes34 = Buffer.from("89504e47-cover-3-4");
    const bytes169 = Buffer.from("89504e47-cover-16-9");
    writeFileSync(video, Buffer.from("fake-mp4"));
    writeFileSync(cover34, bytes34);
    writeFileSync(cover169, bytes169);

    const handlers = createCoreHandlers({ adapters: [], offline: true, log: () => {} });
    const added = await handlers["work.add"]({
      title: "无平台稿多封面作品",
      cuts: [{
        title: "英文横屏",
        versions: [{
          language: "en",
          asset: video,
          meta: { covers: { "3:4": cover34, "16:9": cover169 } },
        }],
      }],
    });
    const view = store.showWork(added.id);
    const v = view.cuts[0].versions[0];
    assert.equal(view.cuts[0].publishes.length, 0);
    assert.deepEqual(v.covers, [
      { slot: "3:4", url: `/media/${v.id}?cover=1&slot=3%3A4` },
      { slot: "16:9", url: `/media/${v.id}?cover=1&slot=16%3A9` },
    ]);

    daemon = await startDaemon({ handlers, port: 0, offline: true, log: () => {} });
    const base = `http://127.0.0.1:${daemon.port}`;
    const r1 = await fetch(`${base}${v.covers[0].url}`);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await r1.arrayBuffer()), bytes34);

    const r2 = await fetch(`${base}${v.covers[1].url}`);
    assert.equal(r2.status, 200);
    assert.deepEqual(Buffer.from(await r2.arrayBuffer()), bytes169);

    // 不存在的 slot 必须 404，不回退到视频或其他文件
    const rBad = await fetch(`${base}/media/${v.id}?cover=1&slot=9%3A16`);
    assert.equal(rBad.status, 404);
  } finally {
    await daemon?.close?.();
    core.close();
    if (prevHome === undefined) delete process.env.HIFABU_HOME;
    else process.env.HIFABU_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test("ACC-layout-03 单成片交付省略成片标题（cut.title === work.title）时，展开前后标题均只出现一次", async () => {
  const home = mkdtempSync(join(tmpdir(), "vk-work-layout-single-cut-"));
  const prevHome = process.env.HIFABU_HOME;
  process.env.HIFABU_HOME = home;
  const core = await import("../src/index.mjs");
  try {
    const store = await import("../src/store.mjs");
    const { createCoreHandlers } = await import("../src/handlers.mjs");
    const { deliveryWorkPlan } = await import("../src/maker-handlers.mjs");
    core.migrate();

    const assetsDir = join(home, "assets");
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(join(assetsDir, "zv.mp4"), Buffer.from("fake-mp4"));
    writeFileSync(join(assetsDir, "zv_gen.png"), Buffer.from("fake-png"));

    const TITLE = "单支成片交付的作品标题";
    const plan = deliveryWorkPlan(
      { work: { title: TITLE }, cuts: [{ video: "zv.mp4", cover: "zv_gen.png" }] },
      (name) => join(assetsDir, name),
    );
    assert.equal(plan.cuts[0].title, plan.title, "deliveryWorkPlan 单成片省略成片名时应回退到作品标题");

    const handlers = createCoreHandlers({
      adapters: ["bilibili", "xiaohongshu"].map((platform) => ({ platform })),
      offline: true,
      log: () => {},
    });
    const group = handlers["group.add"]({ name: "单成片测试组" });
    const bili = handlers["account.add"]({ platform: "bilibili", name: "B站号", group: group.name });
    const xhs = handlers["account.add"]({ platform: "xiaohongshu", name: "小红书号", group: group.name });

    const added = await handlers["work.add"]({
      title: plan.title,
      cuts: [{
        title: plan.cuts[0].title,
        versions: [{
          language: "zh",
          asset: plan.cuts[0].versions[0].asset,
          meta: { cover: plan.cuts[0].cover },
        }],
      }],
    });
    const cutId = added.work.cuts[0].id;
    store.createPublish({ workId: added.id, cutId, accountId: bili.id, scheduledAt: Date.now() + 3600e3 });
    store.createPublish({ workId: added.id, cutId, accountId: xhs.id, scheduledAt: Date.now() + 7200e3 });

    const work = store.showWork(added.id);
    const { main, click } = await openWorkPage(work);

    // 展开前：标题只在 H1 出现一次，成片卡片不重复写作品标题
    assert.equal(main.innerHTML.split(TITLE).length - 1, 1, "展开前 #main 中主标题只应出现 1 次");
    assert.match(main.innerHTML, /<span class="cn"><b>成片<\/b>/);

    // 点成片卡片展开后：展开区标题和 video data-label 也不重复写作品标题
    click({ see: cutId });
    assert.match(main.innerHTML, new RegExp(`data-cut-viewer="${cutId}"`));
    assert.equal(main.innerHTML.split(TITLE).length - 1, 1, "展开成片后 #main 中主标题仍只应出现 1 次");
    assert.match(main.innerHTML, /<div class="vi-hd"><b>成片<\/b>/);
    assert.match(main.innerHTML, /data-label="成片"/);
  } finally {
    core.close();
    if (prevHome === undefined) delete process.env.HIFABU_HOME;
    else process.env.HIFABU_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test("ACC-layout-03 多成片中某支成片名等于作品标题时，卡片、展开区与双条平台行均不重复写主标题", async () => {
  const TITLE = "多成片同名回退测试";
  const work = {
    id: "w_dup_title",
    title: TITLE,
    createdAt: Date.now(),
    cuts: [
      {
        id: "c1",
        title: TITLE,
        versions: [{ id: "v1", language: "zh", cover: "/media/v1?cover=1" }],
        publishes: [{ id: "p1", platform: "bilibili", state: "pending_confirm", title: TITLE }],
      },
      {
        id: "c2",
        title: "竖屏版",
        versions: [{ id: "v2", language: "zh", cover: "/media/v2?cover=1" }],
        publishes: [{ id: "p2", platform: "bilibili", state: "pending_confirm", title: TITLE }],
      },
    ],
  };

  const { main, click } = await openWorkPage(work);
  assert.equal(main.innerHTML.split(TITLE).length - 1, 1, "展开前主标题只应出现 1 次");
  assert.match(main.innerHTML, /<span class="cn"><b>成片 1<\/b>/);
  assert.match(main.innerHTML, /data-dup-cut>成片 1<\/span>/);
  assert.match(main.innerHTML, /data-dup-cut>竖屏版<\/span>/);

  click({ see: "c1" });
  assert.equal(main.innerHTML.split(TITLE).length - 1, 1, "展开同名成片后主标题仍只应出现 1 次");
  assert.match(main.innerHTML, /<div class="vi-hd"><b>成片 1<\/b>/);

  // 另一支被同名成片覆盖时，说明里也不重复写主标题
  const covered = structuredClone(work);
  covered.cuts[1].publishes[0] = {
    id: "p2", platform: "bilibili", state: "failed", title: TITLE,
    coveredBy: { cutTitle: TITLE, state: "published" },
  };
  covered.cuts[0].publishes[0].state = "published";
  const second = await openWorkPage(covered);
  assert.match(second.main.innerHTML, /已经用另一支成片发了/);
  assert.equal(second.main.innerHTML.split(TITLE).length - 1, 1, "覆盖说明不应再写一遍主标题");
});
