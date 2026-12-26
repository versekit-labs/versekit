import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { planDraft, requireMedia } from "../../adapter-douyin/src/plan.mjs";

const source = (file) => readFileSync(new URL(`../../web/public/${file}`, import.meta.url), "utf8");
const settle = () => new Promise(setImmediate);
const platformUrl = "https://example.invalid/post";

async function openPage(page, routes) {
  const requests = [];
  const clipboard = [];
  const toasts = [];
  const listeners = {};
  const main = {
    innerHTML: "",
    addEventListener(type, listener) { listeners[type] = listener; },
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  const window = { addEventListener() {} };
  const document = { readyState: "loading", getElementById: () => main, addEventListener() {}, querySelector: () => null, documentElement: {} };
  const sandbox = vm.createContext({
    window, document, URLSearchParams, location: { search: "?id=w1" },
    navigator: { clipboard: { writeText: (text) => clipboard.push(text) } },
    MutationObserver: class { observe() {} },
    async fetch(path, { method, body }) {
      const args = body ? JSON.parse(body) : undefined;
      requests.push({ method, path, args });
      const route = routes[path];
      if (route) return { ok: true, json: async () => route(args) };
      if (path === "/api/bootstrap") return { ok: true, json: async () => ({ current: { id: "g1", name: "演示组" } }) };
      return { ok: false, status: 404, json: async () => ({ error: { message: "找不到请求" } }) };
    },
  });
  for (const file of ["api.js", "shell.js", "panel.js"]) vm.runInContext(source(file), sandbox);
  window.VKShell.toast = (message) => toasts.push(message);
  await vm.runInContext(source(`${page}.html`).match(/<script>\s*([\s\S]+?)<\/script>/)[1], sandbox);
  const click = (dataset) => listeners.click({ target: { closest: () => ({ dataset }) } });
  return { main, click, requests, clipboard, toasts };
}

test("ACC-edit-08 今天显示已发稿的待改动作，确认与放弃后按服务端刷新", async () => {
  const row = (publishId, fields) => ({
    publishId, workId: "w1", cutId: "c1", workTitle: "线下测试作品", cutTitle: "横屏", platform: "xiaohongshu",
    accountName: "@test", state: "published", ...fields,
  });
  const action = (label, command, publishId) => ({ label, command: `publish.${command}`, args: { publishId } });
  const pending = (publishId) => row(publishId, {
    pendingEdit: { body: "新正文" },
    error: { code: "published_copy_changed", message: "已发出的和最新文案不一样，请在小红书里编辑。" },
    actions: [
      { label: "打开这条", url: platformUrl },
      action("我已在平台上改好", "markEdited", publishId),
      action("不改了", "discardEdit", publishId),
    ],
  });
  const problems = [pending("mark"), pending("discard")];
  const remove = ({ publishId }) => {
    problems.splice(problems.findIndex((p) => p.publishId === publishId), 1);
    return { message: "已记下" };
  };
  const { main, click, requests } = await openPage("today", {
    "/api/today": () => ({ problems }),
    "/api/works": () => ({ works: [] }),
    "/api/publishes/mark/mark-edited": remove,
    "/api/publishes/discard/discard-edit": remove,
  });

  assert.match(main.innerHTML, /data-task="w1"/);
  assert.doesNotMatch(main.innerHTML, /今天没有要你处理的/);
  assert.match(main.innerHTML, /href="https:\/\/example\.invalid\/post" target="_blank" rel="noopener noreferrer">打开这条/);
  assert.match(main.innerHTML, /已发出的和最新文案不一样，请在小红书里编辑。/);
  assert.match(main.innerHTML, /data-publish-id="mark">我已在平台上改好/);
  assert.match(main.innerHTML, /data-publish-id="discard">不改了/);
  assert.deepEqual([...main.innerHTML.matchAll(/data-published-todo="([^"]+)"/g)].map((m) => m[1]), ["mark", "discard"]);

  for (const [publishId, editCommand] of [["mark", "publish.markEdited"], ["discard", "publish.discardEdit"]]) {
    click({ publishId, editCommand });
    await settle();
    assert.ok(!main.innerHTML.includes(`data-published-todo="${publishId}"`));
  }
  assert.match(main.innerHTML, /今天没有要你处理的/);
  assert.deepEqual(requests.filter(({ method }) => method === "POST"), [
    { method: "POST", path: "/api/publishes/mark/mark-edited", args: { publishId: "mark" } },
    { method: "POST", path: "/api/publishes/discard/discard-edit", args: { publishId: "discard" } },
  ]);
});

test("ACC-edit-07 作品页按成片展示字段差异，复制完整新文案，确认走已有命令", async () => {
  const publish = {
    id: "p1", platform: "bilibili", accountName: "@test", state: "published",
    title: "标题未变", body: "旧开头。保留原句。旧结尾。", tags: ["旧话题"],
    publishedCover: "/demo/old.png", url: platformUrl, publishedAt: Date.now(),
    pendingEdit: { body: "新开头。保留原句。新结尾。<补充>", tags: [], cover: null, at: 1, deliveryId: "d1" },
  };
  const work = {
    id: "w1", title: "线下测试作品", createdAt: Date.now(), status: { key: "done" },
    cuts: [
      { id: "c0", title: "竖屏", versions: [], publishes: [] },
      { id: "c1", title: "横屏", versions: [], publishes: [publish] },
    ],
  };
  const { main, click, requests, clipboard, toasts } = await openPage("work", {
    "/api/works/w1": () => ({ work }),
    "/api/publishes/p1/mark-edited": () => {
      const { body, tags } = publish.pendingEdit;
      Object.assign(publish, { body, tags });
      delete publish.pendingEdit;
      return { message: "你在平台上改好了：正文、话题、封面" };
    },
  });

  assert.match(main.innerHTML, /<summary>看经过<\/summary>/);
  const note = main.innerHTML.match(/<section class="note" data-published-edit="p1">([\s\S]+?)<\/section>/)?.[1] ?? "";
  assert.match(note, /已发出的和最新文案不一样/);
  assert.doesNotMatch(note, /<dt>标题|\/demo\/|<补充>/);
  assert.match(note, /<dt>正文<\/dt><dd><del>旧<\/del><ins>新<\/ins>开头。保留原句。<del>旧<\/del><ins>新<\/ins>结尾。<ins>&lt;补充&gt;<\/ins>/);
  assert.match(note, /<dt>话题<\/dt><dd><del>#旧话题<\/del>/);
  assert.match(note, /<dt>封面<\/dt><dd><del>已发出：old\.png<\/del><br><ins>最新：没有封面文件<\/ins>/);
  assert.match(note, /data-copy-published-edit="p1">复制新文案/);
  assert.match(note, /href="https:\/\/example\.invalid\/post"[^>]*>打开这条/);
  assert.match(note, /data-mark-published-edit="p1">我已在平台上改好/);

  click({ copyPublishedEdit: "p1" });
  await settle();
  assert.deepEqual(clipboard, ["标题未变\n\n新开头。保留原句。新结尾。<补充>"]);
  assert.equal(toasts.at(-1), "已复制新文案");
  assert.ok(requests.every(({ method }) => method === "GET"));
  click({ markPublishedEdit: "p1" });
  await settle();
  assert.doesNotMatch(main.innerHTML, /data-published-edit=/);
  assert.match(main.innerHTML, /B站 已发布/);
  assert.deepEqual(requests.filter(({ method }) => method === "POST"), [
    { method: "POST", path: "/api/publishes/p1/mark-edited", args: { publishId: "p1" } },
  ]);
});

function failedWork(publishes) {
  const work = {
    id: "w1", title: "线下测试作品", createdAt: Date.now(), status: { key: "problem" },
    cuts: [{ id: "c1", title: "横屏", versions: [], publishes }],
  };
  return () => ({ work });
}

function platformRow(html, id) {
  const rows = html.split('<div class="below">')[0].split(/<div class="plat-row[^"]*" data-platform-row=/);
  const row = rows.slice(1).find((row) => row.includes(`data-publish-id="${id}"`));
  assert.ok(row, `缺少平台行 ${id}`);
  return row;
}

function recordedAssetError(run) {
  let error;
  assert.throws(run, (err) => {
    error = { code: err.code, message: err.message };
    return err.code === "asset_invalid";
  });
  return error;
}

test("ACC-fail-row-01 行上展示两行以内的失败原因，经过保留全文", async (t) => {
  const long = "平台上传后一直没有返回结果。".repeat(12) + "末尾原因。";
  const spacedPath = "/Users/demo/My Folder/Raw Clips/Final Video.mp4";
  const dir = mkdtempSync(join(tmpdir(), "vk-fail-row-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const unsupportedPath = join(dir, "Folder With Spaces.txt");
  writeFileSync(unsupportedPath, "");
  const formatError = recordedAssetError(() => requireMedia(unsupportedPath, "成片", [".mp4", ".mov"]));
  const publishes = [
    { id: "invalid", platform: "bilibili", state: "failed", error: {
      code: "asset_invalid",
      message: "[asset_invalid] 素材读不到 ENOENT：'/Users/demo/my clip.mp4'、C:\\素材\\视频.mp4、exports/cut.mp4。请检查 https://example.invalid/help/index.html?token=local#debug <提示>",
    } },
    { id: "path", platform: "tiktok-api", state: "failed", error: { code: "asset_invalid",
      message: `找不到视频文件：${spacedPath}` } },
    { id: "windows-path", platform: "youtube", state: "failed", error: { code: "asset_invalid",
      message: "视频文件是空的：C:\\My Folder\\Raw Clips\\Final Video.mp4" } },
    { id: "format", platform: "douyin", state: "failed", error: formatError },
    { id: "multiple-files", platform: "xiaohongshu", state: "failed", error: { code: "asset_invalid",
      message: "视频作品只能放一个视频文件：/Users/demo/My Folder 里有 2 个文件" } },
    { id: "missing-images", platform: "xiaohongshu", state: "failed", error: { code: "asset_invalid",
      message: "图文笔记至少要 1 张图片：/Users/demo/My Folder 里没有可上传的图片" } },
    { id: "missing", platform: "xiaohongshu", state: "blocked", error: { code: "auth", message: "  " } },
    { id: "long", platform: "tiktok-api", state: "expired", error: { code: "timeout", message: long } },
    { id: "covered", platform: "douyin", state: "failed", coveredBy: { cutTitle: "竖屏", state: "published" },
      error: { code: "timeout", message: "这支成片的失败原因" } },
  ];
  const { main, click } = await openPage("work", { "/api/works/w1": failedWork(publishes) });
  const invalid = platformRow(main.innerHTML, "invalid");
  assert.match(invalid, /素材读不到.*https:\/\/example\.invalid\/help\/index\.html &lt;提示&gt;/);
  assert.doesNotMatch(invalid, /asset_invalid|ENOENT|\/Users|视频\.mp4|exports\/|token=local|#debug|出了问题/);
  assert.match(platformRow(main.innerHTML, "path"), /failure-reason">找不到视频文件：文件<\/p>/);
  assert.match(platformRow(main.innerHTML, "windows-path"), /failure-reason">视频文件是空的：文件<\/p>/);
  const format = platformRow(main.innerHTML, "format");
  assert.match(format, /failure-reason">成片格式不对（\.txt），抖音收 \.mp4 \/ \.mov：文件<\/p>/);
  assert.match(format, /平台上没有这条，可以再试/);
  assert.match(format, /data-retry="format">再试一次/);
  assert.match(platformRow(main.innerHTML, "multiple-files"), /failure-reason">视频作品只能放一个视频文件：文件 里有 2 个文件<\/p>/);
  assert.match(platformRow(main.innerHTML, "missing-images"), /failure-reason">图文笔记至少要 1 张图片：素材 里没有可上传的图片<\/p>/);
  assert.match(platformRow(main.innerHTML, "missing"), /没发出去，原因没记下来/);
  assert.match(platformRow(main.innerHTML, "long"), /class="say bad failure-reason"/);
  assert.match(source("work.html"), /\.plat-row \.failure-reason\{[^}]*-webkit-line-clamp:2;[^}]*overflow:hidden/);
  click({ openHistory: "1" });
  const history = main.innerHTML.split('<details class="panel hist" id="history" open>')[1];
  assert.ok(history?.includes(long));
  assert.ok(history?.includes(spacedPath));
  assert.ok(history?.includes(unsupportedPath));
  assert.match(platformRow(main.innerHTML, "covered"), /已用另一支发/);
  assert.doesNotMatch(platformRow(main.innerHTML, "covered"), /这支成片的失败原因|平台上可能已经有了/);
});

test("ACC-fail-row-02 确认未提交才直接重试，其余先核对", async () => {
  const publishes = [
    { id: "safe", platform: "bilibili", state: "failed", error: { code: "component_missing", message: "B 站组件没装" } },
    { id: "early", platform: "bilibili", state: "failed", error: { code: "asset_invalid",
      message: "平台稿 early 没有挂语言版本（version_id 为空），不知道该发哪个文件；没有调用平台，请在作品里重新生成这条平台稿" } },
    { id: "douyin-title", platform: "douyin", state: "failed",
      error: recordedAssetError(() => planDraft({ title: "", body: "" })) },
    { id: "douyin-cover", platform: "douyin", state: "failed", error: { code: "flaky_ui", message: "抖音封面弹窗关不掉，没有发布" } },
    { id: "youtube-title", platform: "youtube", state: "failed", error: { code: "asset_invalid",
      message: "这条平台稿没有标题：YouTube 必须有标题，先补上再发（没有上传）" } },
    { id: "tiktok-duration", platform: "tiktok-api", state: "failed", error: { code: "asset_invalid",
      message: "视频 90 秒，超过这个账号在 TikTok 允许的最长 60 秒：剪短后再发（没有上传）" } },
    { id: "asset-error", platform: "youtube", state: "failed", error: { code: "asset_invalid",
      message: "YouTube 处理不了这个视频文件" } },
    { id: "unknown", platform: "youtube", state: "failed", error: { code: "timeout", message: "超时" } },
    { id: "clicked", platform: "tiktok", state: "failed", error: { code: "result_unconfirmed", message: "没读到发布回执" } },
    { id: "review", platform: "shipinhao", state: "notify_pending", error: { code: "result_unconfirmed", message: "没读到发布回执" } },
  ];
  const { main, click, requests } = await openPage("work", {
    "/api/works/w1": failedWork(publishes),
    "/api/publishes/safe/retry": () => ({ state: "queued" }),
    "/api/publishes/early/retry": () => ({ state: "queued" }),
    "/api/publishes/douyin-title/retry": () => ({ state: "queued" }),
  });

  const safe = platformRow(main.innerHTML, "safe");
  assert.match(safe, /平台上没有这条，可以再试/);
  assert.match(safe, /data-retry="safe">再试一次/);
  assert.match(safe, /看经过.*data-drop="safe">不发了/);
  const early = platformRow(main.innerHTML, "early");
  assert.match(early, /平台上没有这条，可以再试/);
  assert.match(early, /data-retry="early">再试一次/);
  assert.doesNotMatch(early, /去平台核对/);
  const title = platformRow(main.innerHTML, "douyin-title");
  assert.match(title, /没有开浏览器/);
  for (const id of ["douyin-title", "douyin-cover", "youtube-title", "tiktok-duration"]) {
    const row = platformRow(main.innerHTML, id);
    assert.match(row, /平台上没有这条，可以再试/);
    assert.ok(row.includes(`data-retry="${id}">再试一次`));
    assert.doesNotMatch(row, /去平台核对/);
  }
  for (const id of ["asset-error", "unknown", "clicked", "review"]) {
    const row = platformRow(main.innerHTML, id);
    assert.match(row, /平台上可能已经有了，先去看一眼/);
    assert.match(row, /href="https:\/\/[^"]+" target="_blank" rel="noopener noreferrer">去平台核对/);
    assert.doesNotMatch(row, /data-retry=|再试一次/);
  }
  const review = platformRow(main.innerHTML, "review");
  assert.match(review, /data-review-id="review".*data-review-action="confirm".*data-review-action="retry".*data-review-action="drop"/);
  assert.equal(publishes.at(-1).state, "notify_pending");
  assert.ok(requests.every(({ method }) => method === "GET"));
  const retryIds = ["safe", "early", "douyin-title"];
  for (const id of retryIds) {
    click({ retry: id });
    await settle();
  }
  assert.deepEqual(requests.filter(({ method }) => method === "POST"), retryIds.map((id) => ({
    method: "POST", path: `/api/publishes/${id}/retry`, args: { publishId: id },
  })));
});

const assetInvalidRules = JSON.parse(source("work.html").match(/const assetInvalidRules = (\[[\s\S]*?\n  \]);/)[1]);

test("ACC-fail-row-02 每个 asset_invalid 来源都必须有分类", () => {
  const packages = fileURLToPath(new URL("../../", import.meta.url));
  const files = readdirSync(packages).filter((name) => name.startsWith("adapter-")).flatMap((name) => {
    const dir = join(packages, name, "src");
    return readdirSync(dir, { recursive: true }).filter((entry) => /\.[cm]?[jt]s$/.test(entry))
      .map((entry) => [name.slice("adapter-".length), join(dir, entry)]);
  });
  files.push([null, join(packages, "core", "src", "publish-flow.mjs")]);

  const expected = files.flatMap(([platform, path]) => {
    const code = readFileSync(path, "utf8");
    const calls = [...code.matchAll(/new\s+AdapterError\(\s*["']asset_invalid["']\s*,/g)];
    const literals = [...code.matchAll(/new\s+AdapterError\(\s*["']asset_invalid["']\s*,\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/g)];
    assert.equal(literals.length, calls.length, `${path} 的 asset_invalid 文案需要可核对的模板`);
    return literals.map(([, , template]) => JSON.stringify([platform, template]));
  }).sort();
  const actual = assetInvalidRules.map(([platform, , template]) => JSON.stringify([platform, template])).sort();
  assert.deepEqual(actual, expected);
});

test("ACC-fail-row-01/02 所有素材错误按投稿阶段展示下一步，已知路径字段完整隐藏", async () => {
  const paths = [
    "/tmp/私人素材/Folder With Spaces.txt",
    "/tmp/私人素材/原片（第二版）(改版).mp4",
    "/tmp/私人素材/版本：复核.mp4",
    String.raw`C:\私人素材\带 空格（成片）：复核.mp4`,
  ];
  const fileFields = new Set(["path", "asset", 'asset ?? "素材"', 'file || "（路径为空）"']);
  const filenameFields = new Set(["basename(asset)", "basename(String(bad))"]);
  // 这些来源发生在上传中、平台拒收后，或无法读到账本。
  const requiresCheck = new Set([
    "抖音拒收这个视频（格式、时长或大小不符）",
    "无法读取要上传的抖音封面图片",
    "TikTok 拒收这个视频：${asset}",
    "TikTok 不收这个视频（${text}）：换文件再发",
    "无法读取要上传的封面图片",
    "YouTube 处理不了这个视频文件（${reason}）：换一个文件再发（视频 ${id} 在 YouTube 上是失败状态）",
    "上传时视频文件不完整",
    "${label}本机发布记账无法读取，请检查发布机上的记账文件",
  ]);
  const values = {
    what: "成片",
    'ext || "没有扩展名"': ".txt",
    'extensions.join(" / ")': ".mp4 / .mov / .webm / .m4v",
    'extname(asset) || "没有扩展名"': ".txt",
    label: "抖音",
    "row.version_id": "version1",
    "row.cut_id": "cut1",
    "row.language": "zh",
    title: "标题",
    t: "短标题",
    'bad.join(" ")': "#",
    '[...ALLOWED_PUNCT].join(" ")': "， 。",
    visibility: "invalid_visibility",
    text: "file_format_check_failed",
    reason: "invalidFile",
    id: "video1",
  };
  const cases = assetInvalidRules.flatMap(([platform, disposition, template], ruleIndex) => {
    const retry = !requiresCheck.has(template);
    assert.equal(disposition, retry ? "before-submission" : "check-platform", template);
    return paths.map((path, pathIndex) => {
      const id = `asset-${ruleIndex}-${pathIndex}`;
      const filename = path.split(/[\\/]/).at(-1);
      const message = template.replace(/\$\{([^{}]+)\}/g, (_, field) => {
        if (field === "publishId") return id;
        if (fileFields.has(field)) return path;
        if (filenameFields.has(field)) return filename;
        return values[field] ?? "12";
      });
      return { id, platform: platform ?? "douyin", state: "failed",
        error: { code: "asset_invalid", message }, retry, filename };
    }).filter(({ error }, index) => index === 0 || error.message.includes(paths[index].split(/[\\/]/).at(-1)));
  });
  const truncated = {
    id: "truncated", platform: "xiaohongshu", state: "failed",
    error: { code: "asset_invalid", message: ("图文笔记至少要 1 张图片：/tmp/私人素材/" + "Folder With Spaces".repeat(50)).slice(0, 500) },
    retry: false, filename: "Folder With Spaces",
  };
  cases.push(truncated,
    { id: "unknown-asset", platform: "douyin", state: "failed",
      error: { code: "asset_invalid", message: "新的错误记录；没有开浏览器" }, retry: false },
    { id: "has-link", platform: "bilibili", state: "failed", url: platformUrl,
      error: { code: "asset_invalid", message: "找不到 B 站投稿成片" }, retry: false });

  const { main, requests } = await openPage("work", { "/api/works/w1": failedWork(cases) });
  for (const { id, error, retry, filename } of cases) {
    const row = platformRow(main.innerHTML, id);
    assert.ok(row.includes(retry ? "平台上没有这条，可以再试" : "平台上可能已经有了，先去看一眼"), error.message);
    assert.equal(row.includes(`data-retry="${id}">再试一次`), retry, error.message);
    assert.equal(row.includes("去平台核对"), !retry, error.message);
    assert.doesNotMatch(row, /asset_invalid|私人素材|\/tmp\/|file_format_check_failed|invalidFile/, error.message);
    if (filename) assert.ok(!row.includes(filename), error.message);
  }
  assert.ok(requests.every(({ method }) => method === "GET"));
});
