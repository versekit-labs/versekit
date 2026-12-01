import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const html = readFileSync(new URL("../../web/public/work.html", import.meta.url), "utf8");

test("作品页：notify_pending（无论有没有 error）都有「再试一次」入口，和发布页 / CLI 一致", () => {
  assert.match(html, /canDrop\(p\) \|\| p\.state === "notify_pending"/);
  assert.doesNotMatch(html, /notify_pending" && p\.error/);
  assert.match(html, /data-retry="\$\{esc\(p\.id\)\}">再试一次/);
});

async function renderWork(work, commands = {}) {
  const listeners = {};
  const main = { innerHTML: "", addEventListener: (type, listener) => { listeners[type] = listener; }, querySelectorAll: () => [], querySelector: () => null };
  const window = {
    VK: { work: async () => ({ work }), ready: async () => {}, request: async () => ({}), current: () => null, ...commands },
    addEventListener() {},
  };
  const document = { getElementById: () => main, addEventListener() {}, documentElement: {} };
  const location = { search: `?id=${work.id}` };
  const sandbox = vm.createContext({ window, document, location, URLSearchParams, CSS: { escape: (x) => x }, MutationObserver: class { observe() {} } });
  const panel = readFileSync(new URL("../../web/public/panel.js", import.meta.url), "utf8");
  vm.runInContext(panel, sandbox);
  await vm.runInContext(html.match(/<script>\s*([\s\S]+?)<\/script>/)[1], sandbox);
  const click = (dataset) => listeners.click({ target: { closest: () => ({ dataset }) } });
  return { main, click };
}

test("ACC-cover-01 封面警告出现在作品经过中，发布状态与经过都不标红", async () => {
  const now = Date.now();
  const work = {
    id: "w_cover", title: "封面验收", createdAt: now - 1000, status: { key: "done" },
    cuts: [{
      id: "c_cover", title: "封面验收", versions: [],
      publishes: [{
        id: "p_cover", platform: "bilibili", state: "published", title: "封面验收", publishedAt: now,
        coverWarning: { at: now + 1, message: "封面没设上：封面文件不存在" },
      }],
    }],
  };
  const { main } = await renderWork(work);
  assert.match(main.innerHTML, /class="st pub">都发完了/);
  assert.match(main.innerHTML, /<h2>经过<\/h2>[\s\S]*B站 已发布[\s\S]*<span class="">B站 封面没设上：封面文件不存在<\/span>/);
  assert.doesNotMatch(main.innerHTML, /class="note bad"|没发出去|再试一次/);
});

test("ACC-douyin-pub-03 抖音结果待确认时先提示核对，再执行原有重试命令", async () => {
  const publish = {
    id: "p_douyin", platform: "douyin", state: "notify_pending", title: "抖音测试稿",
    error: { code: "result_unconfirmed", message: "请到抖音「内容管理 → 作品」核对。" },
  };
  const calls = [];
  const { main, click } = await renderWork({
    id: "w", title: "测试作品", createdAt: Date.now(), status: { key: "awaiting_confirm" },
    cuts: [{ id: "c", title: "成片", versions: [], publishes: [publish] }],
  }, { retryPublish: async (id, { again }) => { calls.push([id, again]); } });
  assert.match(main.innerHTML, /结果待确认/);
  click({ retry: publish.id });
  assert.deepEqual(calls, []);
  assert.match(main.innerHTML, /先到抖音「内容管理 → 作品」核对.*可能发两次/);
  click({ retryAgain: publish.id });
  assert.deepEqual(calls, [[publish.id, false]]);
});

test("ACC-problems-03/08 已补上的稿就地确认后才再次发布，取消保留结果和经过，私享可标已知", async () => {
  const now = Date.now();
  const failed = { id: "failed", platform: "xiaohongshu", state: "failed", title: "测试标题", coveredBy: { cutTitle: "竖屏", state: "published" } };
  const locked = { id: "locked", platform: "youtube", state: "published_limited", title: "测试标题", error: { code: "visibility_forced_private" }, publishedAt: now };
  const calls = [];
  const { main, click } = await renderWork({
    id: "w", title: "测试作品", createdAt: now - 3000, status: { key: "done" },
    cuts: [{ id: "c", title: "横屏", versions: [], publishes: [failed, locked] }],
  }, {
    retryPublish: async (id, options) => { calls.push([id, options.again]); },
    dropPublish: async () => { failed.state = "canceled"; failed.droppedAt = now; delete failed.coveredBy; },
    ackPublish: async () => { locked.ackedAt = now; },
  });
  assert.match(main.innerHTML, /note quiet[^]*这支没发出去。[^]*这个作品的小红书已经用「竖屏」发了。[^]*btn pri[^>]*data-drop="failed"/);
  assert.match(main.innerHTML, /href="#history">看经过<.*data-ack="locked">知道了/);
  click({ retry: "failed" });
  assert.deepEqual(calls, []);
  assert.match(main.innerHTML, /小红书上会多一条同一个作品，确定再发吗？/);
  click({ retryCancel: "failed" });
  assert.doesNotMatch(main.innerHTML, /确定再发吗/);
  click({ retry: "failed" });
  click({ retryAgain: "failed" });
  await new Promise(setImmediate);
  assert.deepEqual(calls, [["failed", true]]);
  click({ drop: "failed" });
  await new Promise(setImmediate);
  assert.match(main.innerHTML, /你选了不发了：小红书/);
  assert.match(main.innerHTML, /<td class="sub" colspan="4">不发了<\/td>/);
  click({ ack: "locked" });
  await new Promise(setImmediate);
  assert.match(main.innerHTML, /被锁成了私享（你已经知道了）/);
  assert.doesNotMatch(main.innerHTML, /data-ack="locked"/);
});

test("ACC-problems-12/15 和 ACC-xhs-confirm-03 小红书在普通行中计数，两支成片分别提醒重复", async () => {
  const xhs = { id: "xhs", platform: "xiaohongshu", state: "pending_confirm", title: "第一条", notes: [{ code: "duplicate_pending", message: "这个作品的小红书在「短片」里也有一条" }] };
  const other = { id: "bili", platform: "bilibili", state: "pending_confirm", title: "第二条" };
  const sibling = { ...xhs, id: "short-xhs", notes: [{ code: "duplicate_pending", message: "这个作品的小红书在「长片」里也有一条" }] };
  const tiktok = { id: "tt", platform: "tiktok-api", state: "pending_confirm", title: "官方接口" };
  const { main, click } = await renderWork({
    id: "w", title: "测试作品", createdAt: Date.now(), status: { key: "awaiting_confirm" },
    cuts: [
      { id: "long", title: "长片", versions: [], publishes: [xhs, other, tiktok] },
      { id: "short", title: "短片", versions: [], publishes: [sibling] },
    ],
  });
  assert.match(main.innerHTML, /class="prow [^]*改小红书的内容或时间">改<\/button> <button[^>]*data-skip-pub="xhs">不发/);
  assert.match(main.innerHTML, /短片」里也有一条 <button[^>]*>这条不发/);
  assert.match(main.innerHTML, /小红书会发两条同一个作品/);
  assert.match(main.innerHTML, /data-arg="now">现在发这 2 条/);
  assert.match(main.innerHTML, /class="solo tkset"/);
  click({ cut: "short" });
  assert.match(main.innerHTML, /长片」里也有一条 <button[^>]*>这条不发/);
  assert.match(main.innerHTML, /data-arg="now">现在发</);
});
