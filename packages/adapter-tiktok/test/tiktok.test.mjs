// TikTok 适配器测试：只测不依赖浏览器的部分 —— 发布计划、指标归一化、契约形状、参数校验。
// 不启动 Chrome、不联网；真的页面行为由人工环境里的契约测试兜底（docs/BLUEPRINT §5.2）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { capturePublishOpen } from "../../core/test/fixtures/capture-publish-open.mjs";

// 必须在 import 之前指好状态目录：适配器会 import core，但测试不碰库。
process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-tiktok-"));

const {
  default: adapter,
  planPost,
  normaliseMetrics,
  findMetricsItem,
  newestVideoId,
  MAX_CAPTION_CHARS,
  MAX_TAGS,
  MAX_TAG_CHARS,
} = await import("../src/index.mjs");
const { validateAdapter } = await import("../../core/src/contract.mjs");
const { AdapterError, ERROR_CODES } = await import("../../core/src/errors.mjs");
const { buildHandlers } = await import("../../core/src/adapters.mjs");
const core = await import("../../core/src/index.mjs");
const { attachVersion } = await import("../../core/test/fixtures/attach-version.mjs");

const HERE = fileURLToPath(new URL("../src/index.mjs", import.meta.url));

const json = (value) => JSON.stringify(value);

test("ACC-nav-dialog-02 TikTok 把 onNote 原样传给 openAccount", async () => {
  core.migrate();
  const db = core.open();
  const asset = join(process.env.HIFABU_HOME, "publish-on-note.mp4");
  writeFileSync(asset, "video");
  db.prepare("INSERT INTO account (id, platform, handle, created_at) VALUES ('a_on_note', 'tiktok', '@notes', 1)").run();
  db.prepare("INSERT INTO work (id, title, asset_path, created_at) VALUES ('w_on_note', '提示测试', ?, 1)").run(asset);
  db.prepare("INSERT INTO publish (id, work_id, account_id, created_at, updated_at) VALUES ('p_on_note', 'w_on_note', 'a_on_note', 1, 1)").run();
  attachVersion(db, "p_on_note");
  const onNote = () => {};
  const options = await capturePublishOpen(new URL("../src/index.mjs", import.meta.url), { publishId: "p_on_note", onNote });
  assert.equal(options.onNote, onNote);
});

// ------------------------------------------------------------------ 契约

test("default 通过 validateAdapter：platform / capabilities / 四个方法都在", () => {
  const view = validateAdapter(adapter, "adapter-tiktok");
  assert.equal(view.platform, "tiktok");
  assert.equal(view.publish, "web");
  assert.equal(view.collect, "web");
  assert.equal(view.draft, false);
  assert.equal(view.requiresQualification, false);
  assert.deepEqual(view.visibility, ["public", "private", "friends"]);
  for (const method of ["ready", "check", "publish", "collect"]) {
    assert.equal(typeof adapter[method], "function", `${method} 必须是函数`);
  }
});

test("ready() 只返回 null 或一句人话", () => {
  const reason = adapter.ready();
  assert.ok(reason === null || typeof reason === "string", `ready() 返回了 ${typeof reason}`);
  if (typeof reason === "string") assert.match(reason, /^TikTok /);
});

// ------------------------------------------------------------------ planPost

test("planPost 从 work/meta 取默认值，标题在前、正文在后", () => {
  const plan = planPost({
    work_title: "默认标题",
    visibility: "public",
    meta_json: json({
      description: "默认正文",
      tags: ["#出海", "效率"],
      tiktok: { cover: "/tmp/tiktok-cover.png" },
    }),
  });
  assert.deepEqual(plan, {
    caption: "默认标题\n\n默认正文",
    tags: ["出海", "效率"],
    visibility: "public",
    cover: "/tmp/tiktok-cover.png",
  });
});

test("ACC-cover-01 / ACC-acctname-06 / ACC-intl-submit-01/03/05/07 TikTok 网页版用版本封面和已登录的用户名核实作品", async () => {
  core.migrate();
  const db = core.open();
  const now = Date.now();
  const asset = join(process.env.HIFABU_HOME, "clip.mp4");
  const cover = join(process.env.HIFABU_HOME, "cover.jpg");
  writeFileSync(asset, "video");
  writeFileSync(cover, "cover");
  db.prepare("INSERT INTO account (id,platform,handle,display_name,created_at) VALUES ('a_cover','tiktok','internal:acc_cover','主号',?)").run(now);
  db.prepare("INSERT INTO work (id,title,asset_path,created_at) VALUES ('w_cover','封面测试',?,?)").run(asset, now);
  db.prepare("INSERT INTO publish (id,work_id,account_id,state,created_at,updated_at) VALUES ('p_cover','w_cover','a_cover','queued',?,?)").run(now, now);
  attachVersion(db, "p_cover");
  const setCover = (file) => db.prepare("UPDATE cut_version SET meta_json = ? WHERE id = (SELECT version_id FROM publish WHERE id = 'p_cover')").run(json({ cover: file }));
  setCover(cover);
  const publishId = "p_cover";
  assert.equal((await adapter.publish({ publishId, dryRun: true })).cover, cover);
  for (const scenario of ["ok", "missing", "rejected", "unknown-owner", "disconnected", "ledger-failure", "abort", "continue"]) {
    adapter.clearPublishClick?.(publishId);
    const submitTest = ["disconnected", "ledger-failure", "abort", "continue"].includes(scenario);
    const aborter = new AbortController();
    setCover(scenario === "missing" || submitTest ? `${cover}.missing` : cover);
    const aiGenerated = scenario !== "missing" && scenario !== "rejected";
    core.open().prepare("UPDATE work SET meta_json = ? WHERE id = (SELECT work_id FROM publish WHERE id = ?)")
      .run(JSON.stringify({ ai_generated: aiGenerated }), publishId);
    const uploads = [];
    const clicks = [];
    const destinations = [];
    let modalOpen = false;
    let caption = "";
    let aiChecked = scenario === "rejected" || scenario === "unknown-owner" || submitTest;
    let contentChecks = 0;
    const tab = {
      async goto(url) { destinations.push(url); },
      async send() {},
      async waitFor(fn, args, { what }) {
        if (what === "TikTok Studio 上传页") return "form";
        if (what === "TikTok 登录账号的用户名") {
          const document = {
            querySelector: () => scenario === "ok" ? { href: "https://www.tiktok.com/@cover" } : null,
            querySelectorAll: () => scenario === "unknown-owner"
              ? [{ href: "https://www.tiktok.com/@cover/video/123456789" }, { href: "https://www.tiktok.com/@other/video/123456780" }]
              : [{ href: "https://www.tiktok.com/@cover/video/123456789" }],
          };
          return runInNewContext(`(${fn})()`, { document, URL, location: new URL("https://www.tiktok.com/tiktokstudio/content") });
        }
        if (what === "主页上的新视频") {
          assert.deepEqual(args, ["cover"]);
          return ["https://www.tiktok.com/@cover/video/123456789"];
        }
        if (what.includes("编辑框")) assert.equal(modalOpen, false);
        return true;
      },
      async upload(expr, files) {
        uploads.push(...files);
        if (scenario === "rejected" && expr.includes("image")) throw new Error("图片上传被拒");
      },
      async point(fn, labels) {
        if (labels?.[0] === "显示更多") return null;
        return labels?.[0] ?? "描述";
      },
      async click(label, { beforePress } = {}) {
        if (scenario === "abort" && label === "发布") aborter.abort();
        await beforePress?.();
        if (label === "发布") assert.equal(adapter.publishClickError(publishId)?.code, "result_unconfirmed");
        clicks.push(label);
        if (label === "编辑封面") modalOpen = true;
        if (label === "保存" || label === "取消") modalOpen = false;
        if (label === "AI 生成的内容") aiChecked = !aiChecked;
        if (label === "发布") {
          assert.equal(modalOpen, false);
          assert.equal(aiChecked, aiGenerated);
          if (scenario === "disconnected") throw new Error("发布回执断线");
        }
      },
      async clear() { caption = ""; },
      async type(value) { caption += value; },
      async key() {},
      async eval(fn) {
        if (scenario === "continue" && fn.name === "onContentPage") return ++contentChecks > 2;
        if (scenario === "continue" && fn.name === "pageText") return "正在进行内容检查";
        if (fn.name === "editorText") return caption;
        if (fn.name === "currentVisibility") return "Everyone";
        if (fn.name === "coverPreview") return "default.jpg";
        if (fn.name === "coverSaveGone") return !modalOpen;
        if (fn.name === "uploadFormState") return "form";
        if (fn.name === "findAiChecked") return aiChecked;
        return true;
      },
    };
    if (scenario === "ledger-failure") {
      db.exec(`CREATE TEMP TRIGGER fail_tiktok_web_ledger BEFORE INSERT ON meta
        WHEN NEW.key='publish.submission.tiktok.${publishId}'
        BEGIN SELECT RAISE(ABORT,'ledger unavailable'); END`);
      try {
        await assert.rejects(adapter.publish({ publishId, tab }), /ledger unavailable/);
      } finally {
        db.exec("DROP TRIGGER fail_tiktok_web_ledger");
      }
      assert.equal(clicks.includes("发布"), false);
      assert.equal(adapter.publishClickError(publishId), null);
      continue;
    }
    if (scenario === "abort") {
      await assert.rejects(adapter.publish({ publishId, tab, signal: aborter.signal }));
      assert.equal(clicks.includes("发布"), false);
      assert.equal(adapter.publishClickError(publishId), null);
      continue;
    }
    if (scenario === "continue") {
      assert.equal((await adapter.publish({ publishId, tab })).state, "published");
      assert.deepEqual(clicks.filter((label) => ["发布", "立即发布"].includes(label)), ["发布", "立即发布"]);
      continue;
    }
    if (scenario === "disconnected") {
      await assert.rejects(adapter.publish({ publishId, tab }), { code: "result_unconfirmed" });
      await assert.rejects(adapter.publish({ publishId, tab }), { code: "result_unconfirmed" });
      assert.equal(clicks.filter((label) => label === "发布").length, 1);
      continue;
    }
    if (scenario === "unknown-owner") {
      const stubAdapter = validateAdapter({ ...adapter, publish: (input) => adapter.publish({ ...input, tab }) }, "adapter-tiktok");
      const handlers = buildHandlers([stubAdapter]);
      assert.deepEqual(await handlers.publish({ target_id: publishId }), { state: "notify_pending", error: "result_unconfirmed" });
      const row = db.prepare("SELECT error_code, error_message FROM publish WHERE id = ?").get(publishId);
      assert.equal(row.error_code, "result_unconfirmed");
      assert.match(row.error_message, /未读到登录账号的用户名.*核对/);
      const events = db.prepare("SELECT payload_json FROM event WHERE type = 'publish.needs_human' AND publish_id = ?").all(publishId);
      assert.equal(events.length, 1);
      assert.equal(JSON.parse(events[0].payload_json).reason, "result_unconfirmed");
      assert.equal(clicks.filter((label) => label === "发布").length, 1);
      assert.deepEqual(destinations, ["https://www.tiktok.com/tiktokstudio/upload?lang=en"]);
      continue;
    }
    const result = await adapter.publish({ publishId, tab });
    assert.equal(result.state, "published");
    assert.equal(result.url, "https://www.tiktok.com/@cover/video/123456789");
    assert.equal(destinations.at(-1), "https://www.tiktok.com/@cover");
    assert.deepEqual(uploads, scenario === "missing" ? [asset] : [asset, cover]);
    assert.equal(clicks.filter((label) => label === "发布").length, 1);
    assert.equal(clicks.includes("AI 生成的内容"), scenario === "ok" || scenario === "rejected");
    if (scenario === "ok") assert.equal(result.notes, undefined);
    else assert.match(result.notes[0], scenario === "missing" ? /封面没设上.*文件不存在/ : /封面没设上.*图片上传被拒/);
    if (scenario === "rejected") assert.ok(clicks.includes("取消"));
  }
});

test("overrides 压过 work/meta：标题、正文、话题、可见性、封面都按本条发布走", () => {
  const plan = planPost({
    work_title: "基础标题",
    visibility: "public",
    meta_json: json({ description: "基础正文", tags: ["旧"] }),
    overrides_json: json({
      title: "覆盖标题",
      description: "覆盖正文",
      tags: ["#新话题", "新话题"],
      visibility: "friends",
      cover: "/tmp/override.png",
    }),
  });
  assert.equal(plan.caption, "覆盖标题\n\n覆盖正文");
  assert.deepEqual(plan.tags, ["新话题"]);
  assert.equal(plan.visibility, "friends");
  assert.equal(plan.cover, "/tmp/override.png");
});

test("private_then_public 先按 private 发（followup 由 publish 负责）", () => {
  const plan = planPost({ work_title: "标题", visibility: "private_then_public" });
  assert.equal(plan.visibility, "private");
});

test("话题去重、去 #、去空白，并卡上限", () => {
  const many = Array.from({ length: MAX_TAGS + 5 }, (_, i) => `#话题 ${i}`);
  const plan = planPost({ work_title: "标题", tags: many, visibility: "public" });
  assert.equal(plan.tags.length, MAX_TAGS);
  assert.ok(plan.tags.every((tag) => !tag.includes("#") && !tag.includes(" ")));
  assert.equal(planPost({ work_title: "T", tags: ["#同款", "同款"], visibility: "public" }).tags.length, 1);
});

test("单个话题和整条文案都有长度上限", () => {
  const longTag = "长".repeat(80);
  const plan = planPost({
    work_title: "标".repeat(3000),
    tags: [longTag],
    visibility: "public",
  });
  assert.equal([...plan.tags[0]].length, MAX_TAG_CHARS);
  assert.ok([...plan.caption].length <= MAX_CAPTION_CHARS);
  assert.ok(plan.caption.startsWith("标标标"), "截断不能把标题开头吃掉");
});

test("可见性不认识就抛 AdapterError，而不是悄悄发错范围", () => {
  assert.throws(
    () => planPost({ work_title: "标题", visibility: "unlisted" }),
    (err) => err instanceof AdapterError && err.code === "unknown" && /不支持的可见性/.test(err.detail),
  );
});

test("meta_json 坏了也是 AdapterError，不是裸 SyntaxError", () => {
  assert.throws(
    () => planPost({ work_title: "标题", meta_json: "{" }),
    (err) => err instanceof AdapterError && Object.hasOwn(ERROR_CODES, err.code),
  );
});

// ------------------------------------------------------------------ normaliseMetrics

test("normaliseMetrics 只输出白名单键，字段名归一", () => {
  const metrics = normaliseMetrics({
    playCount: "1,234",
    diggCount: 5,
    commentCount: "6",
    shareCount: 0,
    collectCount: "7",
    mystery: 999,
  });
  assert.deepEqual(metrics, { play: 1234, like: 5, comment: 6, share: 0, fav: 7 });
});

test("收藏不存在就不写 fav，也不补 0", () => {
  const metrics = normaliseMetrics({ playCount: 10, diggCount: 2 });
  assert.deepEqual(metrics, { play: 10, like: 2 });
  assert.equal("fav" in metrics, false);
});

test("显式 0 保留，缺失 / 非法值省略", () => {
  assert.deepEqual(normaliseMetrics({ playCount: 0 }), { play: 0 });
  assert.deepEqual(normaliseMetrics({ playCount: "?" }), {});
  assert.deepEqual(normaliseMetrics(null), {});
});

test("能读嵌套 stats，也能处理 1.2K 这类缩写", () => {
  assert.deepEqual(normaliseMetrics({ item: { stats: { playCount: "1.2K", diggCount: "12" } } }), {
    play: 1200,
    like: 12,
  });
});

// ------------------------------------------------------------------ 采集响应解析

test("findMetricsItem 递归按 external_id 找，不拿同响应里的别的作品", () => {
  const body = {
    data: {
      item_list: [
        { id: "111", stats: { playCount: 1 } },
        { id: "222", stats: { playCount: 2, diggCount: 3 } },
      ],
    },
  };
  const item = findMetricsItem(body, "222");
  assert.equal(item.id, "222");
  assert.deepEqual(normaliseMetrics(item), { play: 2, like: 3 });
  assert.equal(findMetricsItem(body, "333"), null);
});

test("只有 id 没有 stats 也先认领，采集记 partial 而不是误报找不到", () => {
  const body = { item_list: [{ id: "222", video: { id: "222" } }] };
  assert.equal(findMetricsItem(body, "222").id, "222");
});

test("newestVideoId 按雪花 id 取最新，不依赖 DOM 里置顶的顺序", () => {
  const hrefs = [
    "https://www.tiktok.com/@me/video/7000000000000000001",
    "https://www.tiktok.com/@me/video/7000000000000000009",
    "https://www.tiktok.com/@me/video/7000000000000000005",
  ];
  assert.equal(newestVideoId(hrefs), "7000000000000000009");
  assert.equal(newestVideoId([]), null);
  assert.equal(newestVideoId(["https://www.tiktok.com/@me"]), null);
});

// ------------------------------------------------------------------ 参数校验 / 零后门

test("publish / collect / check 缺参数都抛登记过的 AdapterError", async () => {
  const calls = [
    ["publish", () => adapter.publish({})],
    ["collect", () => adapter.collect({})],
    ["check", () => adapter.check({})],
  ];
  for (const [name, call] of calls) {
    await assert.rejects(call, (err) => {
      assert.ok(err instanceof AdapterError, `${name} 抛的不是 AdapterError：${err?.name}`);
      assert.ok(Object.hasOwn(ERROR_CODES, err.code), `${name} 的 code 未登记：${err.code}`);
      return true;
    });
  }
});

test("适配器源码不写库：没有状态迁移 / 事件 / 入队 / INSERT", () => {
  const source = readFileSync(HERE, "utf8");
  assert.equal(/\btransitionPublish\s*\(/.test(source), false);
  assert.equal(/\bemit\s*\(/.test(source), false);
  assert.equal(/\benqueue\s*\(/.test(source), false);
  assert.equal(/\bINSERT\s+INTO\b/i.test(source), false);
  assert.equal(/\.prepare\(\s*["'`]INSERT/i.test(source), false);
});

// ------------------------------------------------------------------ ACC-acct-iso-08 登录态轮询不开新标签页

test("ACC-acct-iso-08：TikTok 登录态轮询 30 次不新开标签页；窗口不在 idle；登录后 ok", async () => {
  const { createLoginStatus } = await import("../src/index.mjs");
  const win = { href: "https://www.tiktok.com/login", cookies: [], opened: 0 };
  const tab = { url: async () => win.href, cookies: async () => win.cookies };
  let present = true;
  const find = async () => (present ? tab : null);
  const loginStatus = createLoginStatus({ find });
  for (let i = 0; i < 30; i++) assert.equal((await loginStatus({ accountId: "acc_tt" })).state, "pending");
  assert.equal(win.opened, 0);
  present = false;
  assert.equal((await loginStatus({ accountId: "acc_tt" })).state, "idle");
  present = true;
  win.href = "https://www.tiktok.com/foryou";
  win.cookies = [{ name: "sessionid", value: "x" }];
  const r = await loginStatus({ accountId: "acc_tt" });
  assert.equal(r.state, "ok");
  assert.equal(r.finish, "window");
});
