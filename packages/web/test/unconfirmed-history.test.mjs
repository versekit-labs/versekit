import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const source = (file) => readFileSync(new URL(`../public/${file}`, import.meta.url), "utf8");

async function render(page, { today, work }, hash = "") {
  const main = { addEventListener() {}, querySelectorAll: () => [] };
  const document = {
    readyState: "loading", getElementById: () => main, addEventListener() {},
    querySelector: () => null, querySelectorAll: () => [], documentElement: {},
  };
  const window = {
    VK: {
      ready: async () => {}, current: () => ({ name: "演示组" }),
      works: async () => ({ works: [] }), today: async () => today,
      work: async () => ({ work }), request: async () => ({}), media: () => "/media",
    },
    addEventListener() {},
  };
  const context = vm.createContext({ window, document, location: { search: `?id=${work.id}`, hash },
    URLSearchParams, MutationObserver: class { observe() {} } });
  for (const file of ["shell.js", "panel.js"]) vm.runInContext(source(file), context);
  await vm.runInContext(source(`${page}.html`).match(/<script>([\s\S]*?)<\/script>/)[1], context);
  return main.innerHTML;
}

test("ACC-unconf-01 今天与作品的待核对行显示简短原因，完整原因和截图可从经过查看", async () => {
  const first = "笔记管理里没查到".repeat(8);
  const rest = "第二行：未读到 <发布回执>";
  const at = Date.now();
  const screenshot = "/media/publish-attempt/evt_unconfirmed/screenshot";
  const message = `已点击发布、未确认结果，请到笔记管理核对（https://example.test/notes）：${first}\n${rest}\n页面截图：/example/evidence/xiaohongshu-publish-123.png`;
  const publish = { id: "uncertain", platform: "xiaohongshu", state: "notify_pending", title: "待核对的平台稿",
    error: { code: "result_unconfirmed", message } };
  const work = { id: "w", title: "演示作品", createdAt: at, cuts: [{ id: "c", title: "成片",
    publishes: [{ ...publish, unconfirmedHistory: { at, message, screenshot } }] }] };
  const today = { awaiting: [], problems: [{ ...publish, publishId: publish.id, workId: work.id, workTitle: work.title, cutId: "c" }] };

  const todayHtml = await render("today", { today, work });
  const workHtml = await render("work", { today, work }, "#history");
  const [workRows, history] = workHtml.split('<details class="panel hist" id="history" open>');
  for (const rows of [todayHtml, workRows]) {
    assert.match(rows, /可能已经发出去了，结果没确认到/);
    assert.ok(rows.includes(first.slice(0, 60)));
    assert.ok(!rows.includes(first.slice(0, 61)));
    assert.doesNotMatch(rows, /请到笔记管理核对|第二行：未读到/);
    assert.match(rows, /<div class="more-pop"><a [^>]+href="[^"\n]*#history"[^>]*>看经过<\/a><button [^>]+data-review-action="drop">不发了/);
  }
  assert.ok(history.includes(first));
  assert.ok(history.includes(rest.replace("<发布回执>", "&lt;发布回执&gt;")));
  assert.ok(history.includes(`href="${screenshot}"`));
  assert.match(history, />看截图<\/a>/);
});

test("ACC-nav-dialog-02 发布提示按时间显示为普通经过，没有提示时不多一行", async () => {
  const at = Date.now();
  const publish = { id: "p", platform: "xiaohongshu", state: "published", title: "测试稿", publishedAt: at + 2 };
  const work = { id: "w", title: "演示作品", createdAt: at, cuts: [{ id: "c", title: "成片", publishes: [publish] }] };
  const history = async () => {
    const html = await render("work", { work }, "#history");
    return html.match(/<div class="tl">([\s\S]*?)<\/div>/)[1];
  };
  const baseline = await history();
  assert.equal([...baseline.matchAll(/<b>/g)].length, 2);
  publish.notes = [
    { code: "duplicate_pending", message: "另一支成片里也有一条" },
    { at: at + 3, hint: "已把封面居中裁成 4:3" },
    { at: at + 1, hint: "页面问是否离开，已离开" },
  ];
  const html = await history();
  assert.equal([...html.matchAll(/<b>/g)].length, 4);
  assert.match(html, /<span class="">小红书 页面问是否离开，已离开<\/span>.*小红书 已发布.*<span class="">小红书 已把封面居中裁成 4:3<\/span>/);
});

test("ACC-xhs-verify-02 今天与作品随等待状态显示和收起扫码提示", async () => {
  const verificationMessage = "小红书要你扫码验证：在发布机打开的窗口里扫一下，扫完会自动接着发";
  const publish = { id: "p", platform: "xiaohongshu", state: "auto_running", title: "测试稿", verificationMessage };
  const work = { id: "w", title: "演示作品", createdAt: Date.now(), cuts: [{ id: "c", title: "成片", publishes: [publish] }] };
  const today = { awaiting: [], scheduled: [{ ...publish, publishId: "p", workId: "w", workTitle: work.title, cutId: "c" }] };
  for (const page of ["today", "work"]) {
    assert.ok((await render(page, { today, work })).includes(verificationMessage));
  }
  delete publish.verificationMessage;
  delete today.scheduled[0].verificationMessage;
  for (const page of ["today", "work"]) {
    assert.ok(!(await render(page, { today, work })).includes(verificationMessage));
  }
});
