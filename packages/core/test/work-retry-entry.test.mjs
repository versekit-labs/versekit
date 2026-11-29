import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const html = readFileSync(new URL("../../web/public/work.html", import.meta.url), "utf8");

test("作品页：notify_pending（无论有没有 error）都有「再试一次」入口，和发布页 / CLI 一致", () => {
  assert.match(html, /PROBLEM\.has\(p\.state\) \|\| p\.state === "notify_pending"/);
  assert.doesNotMatch(html, /notify_pending" && p\.error/);
  assert.match(html, /data-retry="\$\{esc\(p\.id\)\}">再试一次/);
});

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
  const main = { innerHTML: "", addEventListener() {}, querySelectorAll: () => [] };
  const window = {
    VK: { work: async () => ({ work }), ready: async () => {}, request: async () => ({}), current: () => null },
    addEventListener() {},
  };
  const document = { getElementById: () => main, addEventListener() {}, documentElement: {} };
  const sandbox = vm.createContext({ window, document, location: { search: "?id=w_cover" }, URLSearchParams, MutationObserver: class { observe() {} } });
  const panel = readFileSync(new URL("../../web/public/panel.js", import.meta.url), "utf8");
  vm.runInContext(panel, sandbox);
  await vm.runInContext(html.match(/<script>\s*([\s\S]+?)<\/script>/)[1], sandbox);
  assert.match(main.innerHTML, /class="st pub">都发完了/);
  assert.match(main.innerHTML, /<h2>经过<\/h2>[\s\S]*B站 已发布[\s\S]*<span class="">B站 封面没设上：封面文件不存在<\/span>/);
  assert.doesNotMatch(main.innerHTML, /class="note bad"|没发出去|再试一次/);
});
