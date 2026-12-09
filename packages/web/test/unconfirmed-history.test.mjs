import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import vm from "node:vm";
import { close, emit, migrate, paths, transitionPublish } from "../../core/src/index.mjs";
import { AdapterError } from "../../core/src/errors.mjs";
import { createCoreHandlers } from "../../core/src/handlers.mjs";
import { applyPublishError } from "../../core/src/publish-flow.mjs";
import { addAccount, addGroup, createPublish, createWork, publishAttemptEvidenceFile, showWork } from "../../core/src/store.mjs";

const source = (file) => readFileSync(new URL(`../public/${file}`, import.meta.url), "utf8");
const home = mkdtempSync(join(tmpdir(), "vk-unconfirmed-history-"));
process.env.HIFABU_HOME = home;
const assetPath = join(home, "clip.mp4");
before(() => {
  migrate();
  writeFileSync(assetPath, "fixture");
});
after(() => {
  close();
  rmSync(home, { recursive: true, force: true });
});

function fixture(handle) {
  const group = addGroup({ name: handle });
  const accountId = addAccount({ groupId: group.id, platform: "xiaohongshu", handle }).id;
  const workId = createWork({ title: handle, assetPath }).id;
  const publishId = createPublish({ workId, accountId, scheduledAt: Date.now() + 3600e3 }).id;
  transitionPublish(publishId, "queued");
  transitionPublish(publishId, "auto_running");
  const dir = join(paths().state, "evidence", accountId);
  mkdirSync(dir, { recursive: true });
  const view = () => showWork(workId);
  const history = () => view().cuts[0].publishes[0].unconfirmedHistory;
  return { publishId, dir, view, history, group };
}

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
  const rest = `第二行：${"未读到".repeat(200)} <发布回执>`;
  const f = fixture("待核对的作品");
  const png = join(f.dir, "xiaohongshu-publish-123.png");
  writeFileSync(png, "截图");
  const message = `已点击发布、未确认结果，请到笔记管理核对（https://example.test/notes）：${first}\n${rest}\n页面截图：${png}`;
  applyPublishError(f.publishId, new AdapterError("result_unconfirmed", message, { evidence: png }));
  const work = f.view();
  const today = createCoreHandlers({ offline: true }).today({ group: f.group.name });
  const { screenshot } = f.history();
  const eventId = screenshot.split("/")[3];
  assert.equal(publishAttemptEvidenceFile(eventId, "screenshot"), realpathSync(png));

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

test("ACC-unconf-01 旧事件可按行上的截图路径取证，拦截越过账号目录或非 PNG 文件", () => {
  const owner = fixture("取证账号");
  const other = fixture("另一个账号");
  const badType = fixture("非 PNG 文件");
  const png = join(owner.dir, "xiaohongshu-publish-1.png");
  const alias = join(other.dir, "xiaohongshu-publish-2.png");
  const nonPng = join(badType.dir, "screenshot.txt");
  writeFileSync(png, "截图");
  symlinkSync(png, alias);
  writeFileSync(nonPng, "非截图");

  function legacy(f, file) {
    transitionPublish(f.publishId, "notify_pending", {
      patch: { error_code: "result_unconfirmed", error_message: `未读到回执\n页面截图：${file}` },
    });
    // 旧事件只记迁移原因，没有自己的 message / evidence。
    return emit({ type: "publish.needs_human", publishId: f.publishId,
      payload: { from: "auto_running", to: "notify_pending", reason: "result_unconfirmed" } });
  }
  const eventId = legacy(owner, png);
  assert.equal(owner.history().screenshot, `/media/publish-attempt/${eventId}/screenshot`);
  assert.equal(publishAttemptEvidenceFile(eventId, "screenshot"), realpathSync(png));
  assert.equal(publishAttemptEvidenceFile(eventId, "description"), null);
  for (const [f, file] of [[fixture("其他账号的截图"), png], [other, alias], [badType, nonPng]]) {
    const invalid = legacy(f, file);
    assert.equal(f.history().screenshot, undefined);
    assert.equal(publishAttemptEvidenceFile(invalid, "screenshot"), null);
  }
});
