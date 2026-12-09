import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as browser from "../src/index.mjs";

test("ACC-nav-dialog-01: Chrome 只接受 goto 和 reload 遇到的离开确认", {
  skip: browser.browserReady() ?? false,
  timeout: 45e3,
}, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "vk-navigation-dialog-"));
  process.env.HIFABU_HOME = home;
  const accountId = "acc_navigation_dialog";
  const server = createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    const pages = {
      "/edit": `<button>编辑</button><script>
        addEventListener('beforeunload', (event) => { event.preventDefault(); event.returnValue = true; });
      </script>`,
      "/alert": "<script>alert('x')</script>",
      "/confirm": "<script>confirm('确认发布？')</script>",
      "/prompt": "<script>prompt('请输入标题')</script>",
    };
    res.end(pages[req.url] ?? "<p>已打开</p>");
  });
  t.after(async () => {
    try {
      await browser.closeAccount(accountId);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      rmSync(home, { recursive: true, force: true });
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const account = { accountId, headless: true, network: "direct" };
  const notes = [];
  const leaveNote = "页面问是否离开，已离开";
  const tab = await browser.openAccount({ ...account, onNote: (note) => notes.push(note) });
  const opened = [];
  const closed = [];
  tab.onEvent(({ method, params }) => {
    if (method === "Page.javascriptDialogOpening") opened.push(params.type);
    if (method === "Page.javascriptDialogClosed") closed.push(params.result);
  });
  const activate = async () => {
    await tab.click(await tab.point(() => document.querySelector("button")));
    assert.ok(await tab.eval("navigator.userActivation.hasBeenActive"));
  };

  await t.test("编辑页重载，再导航到另一页", async () => {
    await tab.goto(`${base}/edit`);
    await activate();
    await tab.reload({ timeout: 5e3 });
    assert.deepEqual(opened, ["beforeunload"]);
    assert.deepEqual(closed, [true]);
    assert.deepEqual(notes, [leaveNote]);
    assert.deepEqual(tab.notes, notes);
    await activate();
    await tab.goto(`${base}/next`, { timeout: 5e3, waitUntil: "domcontentloaded" });
    assert.equal(await tab.url(), `${base}/next`);
    assert.deepEqual(opened, ["beforeunload", "beforeunload"]);
    assert.deepEqual(closed, [true, true]);
    assert.deepEqual(notes, [leaveNote, leaveNote]);
    assert.deepEqual(tab.notes, notes);
  });

  for (const [type, message, options] of [
    ["alert", "x", {}],
    ["confirm", "确认发布？", { waitUntil: "domcontentloaded" }],
    ["prompt", "请输入标题", { waitUntil: "domcontentloaded", tolerateTimeout: true }],
  ]) {
    await t.test(`${type} 原文被报告，对话框留到明确关闭`, async () => {
      const expected = { code: "flaky_ui", message: `页面弹出了对话框：${message}` };
      const closesBefore = closed.length;
      await assert.rejects(tab.goto(`${base}/${type}`, { timeout: 5e3, ...options }), expected);
      assert.equal(opened.at(-1), type);
      await assert.rejects(browser.openAccount({ ...account, url: `${base}/next`, reuse: true }), expected);
      assert.equal(closed.length, closesBefore);
      assert.deepEqual(tab.notes, [leaveNote, leaveNote]);
      await tab.send("Page.handleJavaScriptDialog", { accept: false });
      assert.equal(closed.length, closesBefore + 1);
      assert.equal(closed.at(-1), false);
      await tab.waitFor(() => document.readyState === "complete", [], { timeout: 5e3 });
    });
  }
});
