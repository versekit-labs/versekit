import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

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

test("ACC-edit-06/08 今天显示每条已发稿的动作，确认与放弃后按服务端刷新", async () => {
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
  const problems = [
    row("link", {
      publishedLinks: [{ field: "body", matches: ["example.invalid"] }],
      error: { code: "copy_has_link", message: "小红书已经发出，但正文里有链接（example.invalid）。去小红书里删掉。" },
      actions: [{ label: "打开这条", url: platformUrl }, action("我已改好", "markEdited", "link")],
    }),
    pending("mark"), pending("discard"),
  ];
  const remove = ({ publishId }) => {
    problems.splice(problems.findIndex((p) => p.publishId === publishId), 1);
    return { message: "已记下" };
  };
  const { main, click, requests } = await openPage("today", {
    "/api/today": () => ({ problems }),
    "/api/works": () => ({ works: [] }),
    "/api/publishes/link/mark-edited": remove,
    "/api/publishes/mark/mark-edited": remove,
    "/api/publishes/discard/discard-edit": remove,
  });

  assert.match(main.innerHTML, /<h2 class="sec">要处理<\/h2>/);
  assert.doesNotMatch(main.innerHTML, /今天没有要你处理的/);
  assert.match(main.innerHTML, /href="https:\/\/example\.invalid\/post" target="_blank" rel="noopener noreferrer">打开这条/);
  assert.match(main.innerHTML, /正文里有链接（example\.invalid）/);
  assert.match(main.innerHTML, /data-publish-id="link">我已改好/);
  assert.match(main.innerHTML, /data-publish-id="mark">我已在平台上改好/);
  assert.match(main.innerHTML, /data-publish-id="discard">不改了/);
  assert.deepEqual([...main.innerHTML.matchAll(/data-published-todo="([^"]+)"/g)].map((m) => m[1]), ["link", "mark", "discard"]);

  for (const [publishId, editCommand] of [["link", "publish.markEdited"], ["mark", "publish.markEdited"], ["discard", "publish.discardEdit"]]) {
    click({ publishId, editCommand });
    await settle();
    assert.ok(!main.innerHTML.includes(`data-published-todo="${publishId}"`));
  }
  assert.match(main.innerHTML, /今天没有要你处理的/);
  assert.deepEqual(requests.filter(({ method }) => method === "POST"), [
    { method: "POST", path: "/api/publishes/link/mark-edited", args: { publishId: "link" } },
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

  assert.match(main.innerHTML, /经过 · 横屏/);
  const note = main.innerHTML.match(/<section class="note" data-published-edit="p1">([\s\S]+?)<\/section>/)?.[1] ?? "";
  assert.match(note, /已发出的和最新文案不一样/);
  assert.doesNotMatch(note, /<dt>标题|\/demo\/|<补充>/);
  assert.match(note, /<dt>正文<\/dt><dd><del>旧<\/del><ins>新<\/ins>开头。保留原句。<del>旧<\/del><ins>新<\/ins>结尾。<ins>&lt;补充&gt;<\/ins>/);
  assert.match(note, /<dt>话题<\/dt><dd><del>#旧话题<\/del>/);
  assert.match(note, /<dt>封面<\/dt><dd><del>已发出：old\.png<\/del><br><ins>最新：没有封面文件<\/ins>/);
  assert.match(note, /data-copy-published-edit="p1">复制新文案/);
  assert.match(note, /href="https:\/\/example\.invalid\/post"[^>]*>打开这条/);
  assert.match(note, /data-mark-published-edit="p1">我已在平台上改好/);

  click({ cut: "c0" });
  assert.doesNotMatch(main.innerHTML, /data-published-edit=/);
  click({ cut: "c1" });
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
