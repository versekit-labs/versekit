import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import vm from "node:vm";

const web = new URL("../../web/public/", import.meta.url);
const source = (file) => readFileSync(new URL(file, web), "utf8");

async function renderWork(work, commands = {}, page = "work") {
  const listeners = {};
  const documentListeners = {};
  const toasts = [];
  const main = { innerHTML: "", addEventListener: (type, listener) => { listeners[type] = listener; }, querySelectorAll: () => [], querySelector: () => null };
  const window = {
    VK: { work: async () => ({ work }), ready: async () => {}, request: async () => ({}), current: () => null, ...commands },
    addEventListener() {},
  };
  const document = { readyState: "loading", getElementById: () => main, querySelector: () => null, documentElement: {},
    addEventListener(type, listener) { (documentListeners[type] ??= []).push(listener); } };
  const location = { search: `?id=${work.id}` };
  const sandbox = vm.createContext({ window, document, location, URL, URLSearchParams, CSS: { escape: (x) => x }, MutationObserver: class { observe() {} } });
  for (const file of ["shell.js", "panel.js"]) vm.runInContext(source(file), sandbox);
  window.VKShell.toast = (msg) => toasts.push(msg);
  await vm.runInContext(source(`${page}.html`).match(/<script>\s*([\s\S]+?)<\/script>/)[1], sandbox);
  const click = (dataset) => listeners.click({ target: { closest: () => ({ dataset }) } });
  const reviewClick = async (publishId, reviewAction) => {
    const button = { dataset: { reviewAction }, closest: () => ({ dataset: { reviewId: publishId } }) };
    const event = { target: { closest: (selector) => selector.includes("[data-review-action]") ? button : null } };
    for (const listener of documentListeners.click) await listener(event);
  };
  const submit = async (publishId, url) => {
    const form = { elements: url == null ? {} : { url: { value: url } }, closest: () => ({ dataset: { reviewId: publishId } }) };
    for (const listener of documentListeners.submit) await listener({ target: { closest: () => form }, preventDefault() {} });
  };
  const withdraw = async (publishId) => {
    const event = { target: { closest: (selector) => selector.includes("[data-withdraw]") ? { dataset: { withdraw: publishId } } : null } };
    for (const listener of documentListeners.click) await listener(event);
  };
  const restore = async (publishId) => {
    const event = { target: { closest: (selector) => selector.includes("[data-restore-pub]") ? { dataset: { restorePub: publishId } } : null } };
    for (const listener of documentListeners.click) await listener(event);
  };
  return { main, click, reviewClick, submit, withdraw, restore, toasts, window };
}

test("作品页保留其他待人工处理稿的重试入口", async () => {
  const publishes = [undefined, { code: "platform_reject", message: "平台拒稿" }].map((error, index) => ({
    id: `p${index}`, platform: "youtube", state: "notify_pending", title: "平台稿", error,
  }));
  const { main } = await renderWork({ id: "w", title: "作品", cuts: [{ id: "c", title: "成片", publishes }] });
  for (const { id } of publishes) assert.match(main.innerHTML, new RegExp(`data-retry="${id}">再试一次`));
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
  const { main } = await renderWork(work);
  assert.match(main.innerHTML, /都发完了/);
  assert.doesNotMatch(main.innerHTML, /class="st pub"/);
  assert.match(main.innerHTML, /<summary>看经过<\/summary>[\s\S]*B站 已发布[\s\S]*<span class="">B站 封面没设上：封面文件不存在<\/span>/);
  assert.doesNotMatch(main.innerHTML, /class="note bad"|没发出去|再试一次/);
});

test("ACC-aigc-04 作品页只收起点过的 B 站提醒", async () => {
  const publish = {
    id: "bili", platform: "bilibili", state: "published", title: "B 站稿",
    followups: [{ kind: "declare_ai_generated" }, { kind: "add_to_collection", hint: "创作中心：加入合集「出海」" }],
  };
  const work = { id: "w", title: "作品", cuts: [{ id: "c", title: "成片", publishes: [publish] }] };
  const { main, click, toasts } = await renderWork(work, {
    async ackPublish(id, { followupKind }) {
      assert.equal(id, publish.id);
      publish.followups = publish.followups.filter(({ kind }) => kind !== followupKind);
      return { message: "已确认" };
    },
  });
  assert.match(main.innerHTML, /给这条勾上 AI 生成声明[\s\S]+已经勾好了/);
  assert.match(main.innerHTML, /加入合集「出海」[\s\S]+已经加好了/);
  click({ ack: publish.id, followupKind: "declare_ai_generated" });
  await new Promise(setImmediate);
  assert.doesNotMatch(main.innerHTML, /已经勾好了/);
  assert.match(main.innerHTML, /已经加好了/);
  assert.equal(toasts.at(-1), "已确认");
  click({ ack: publish.id, followupKind: "add_to_collection" });
  await new Promise(setImmediate);
  assert.doesNotMatch(main.innerHTML, /已经加好了/);
  assert.match(main.innerHTML, /已发布/);
});

const reviewDraft = (platform) => ({ id: `p_${platform}`, platform, state: "notify_pending", title: `${platform} 测试稿`,
  error: { code: "result_unconfirmed", message: "未读到发布回执" } });

test("ACC-unconfirmed-01/02/03/04 作品页和确认面板跨平台显示三个出口并逐步核对", async () => {
  const publishes = ["xiaohongshu", "youtube", "douyin"].map(reviewDraft);
  const [matched, manual, retry] = publishes;
  const calls = [];
  const { main, reviewClick, submit, toasts } = await renderWork({
    id: "w", title: "测试作品", createdAt: Date.now(), status: { key: "awaiting_confirm" },
    cuts: [{ id: "c", title: "成片", versions: [], publishes }],
  }, {
    async request(path, options) {
      if (!path.endsWith("/confirm")) return {};
      calls.push([path, options.body.url]);
      manual.state = "published";
      return { state: "published" };
    },
    async retryPublish(id, { again }) {
      calls.push([id, again]);
      if (id === matched.id) {
        matched.state = "published";
        return { message: "核对到了，已经发出去，没有重发" };
      }
      if (!again) return { requiresConfirmation: true, message: "在抖音上没找到这一条。确定没发出去的话，点重发" };
      retry.state = "queued";
      return {};
    },
  });
  assert.match(main.innerHTML, /3 条要你核对/);
  for (const { id } of publishes) {
    assert.match(main.innerHTML, new RegExp(`data-publish-id="${id}"[^]*?可能已经发出去了，结果没确认到[^]*?<div class="acts"><div data-review-id="${id}"[^>]*>[^]*?已经发出去了[^]*?没发出去，重发[^]*?不发了`));
  }
  assert.doesNotMatch(main.innerHTML, /没有发出去|再试一次|0 条等你确认/);
  await reviewClick(matched.id, "retry");
  assert.deepEqual(calls, [[matched.id, false]]);
  assert.equal(toasts.at(-1), "核对到了，已经发出去，没有重发");
  assert.match(main.innerHTML, /2 条要你核对/);
  await reviewClick(retry.id, "retry");
  assert.match(main.innerHTML, /在抖音上没找到这一条。确定没发出去的话，点重发/);
  assert.deepEqual(calls.at(-1), [retry.id, false]);
  await reviewClick(retry.id, "resend");
  assert.deepEqual(calls.at(-1), [retry.id, true]);
  await reviewClick(manual.id, "confirm");
  assert.match(main.innerHTML, /作品链接（选填）/);
  await submit(manual.id, "https://example.test/work");
  assert.deepEqual(calls.at(-1), [`/api/publishes/${manual.id}/confirm`, "https://example.test/work"]);
  assert.doesNotMatch(main.innerHTML, /条要你核对/);
});

test("ACC-shipinhao-pub-01/02 作品页核对视频号结果，管理页链接标明去视频号助手", async () => {
  const publish = reviewDraft("shipinhao");
  const list = "https://channels.weixin.qq.com/platform/post/list";
  const requests = [];
  const { main, reviewClick, submit } = await renderWork({
    id: "w", title: "测试作品", cuts: [{ id: "c", title: "成片", publishes: [publish] }],
  }, {
    async request(path, options) {
      if (!path.endsWith("/confirm")) return {};
      requests.push([path, Object.keys(options.body)]);
      Object.assign(publish, { state: "published", url: list, error: null });
      return { state: "published" };
    },
  });
  assert.match(main.innerHTML, /结果待确认[\s\S]*请到视频号助手「内容管理 → 视频」核对/);
  await reviewClick(publish.id, "confirm");
  assert.doesNotMatch(main.innerHTML, /作品链接（选填）/);
  await submit(publish.id);
  assert.deepEqual(requests, [[`/api/publishes/${publish.id}/confirm`, []]]);
  assert.ok(main.innerHTML.includes(`href="${list}" target="_blank" rel="noopener noreferrer">到视频号助手查看`));
});

test("ACC-unconfirmed-01/04 今天页要核对的作品各占一块，写要你核对几条，带三个出口", async () => {
  const work = { id: "w", title: "焦点作品", createdAt: Date.now(), cuts: [
    { id: "c", title: "成片", publishes: ["xiaohongshu", "youtube", "douyin"].map(reviewDraft) },
  ] };
  const others = { ...reviewDraft("youtube"), publishId: "p_other", workId: "w_other", cutId: "c_other", workTitle: "其他作品" };
  const problems = work.cuts[0].publishes.map((p) => ({ ...p, publishId: p.id, workId: work.id, workTitle: work.title, cutId: "c" }));
  const { main } = await renderWork(work, {
    works: async () => ({ works: [] }), today: async () => ({ awaiting: [], problems: [...problems, others] }),
  }, "today");
  assert.match(main.innerHTML, /焦点作品<\/a><div class="chips sub"><span>3 条要你核对/);
  assert.match(main.innerHTML, /其他作品<\/a><div class="chips sub"><span>1 条要你核对/);
  assert.match(main.innerHTML, /href="\/work\?id=w_other&amp;cut=c_other">看内容、改标题或时间/);
  assert.equal((main.innerHTML.match(/data-review-action="confirm"/g) ?? []).length, 4);
  assert.equal((main.innerHTML.match(/可能已经发出去了，结果没确认到/g) ?? []).length, 4);
  assert.match(main.innerHTML, /data-settle-work="w">都处理完了/);
  assert.match(main.innerHTML, /data-settle-work="w_other">都处理完了/);
  assert.doesNotMatch(main.innerHTML, /0 条等你确认|去确认|没有发出去|再试一次/);
  for (const file of readdirSync(web).filter((name) => /\.(js|html)$/.test(name))) {
    assert.doesNotMatch(source(file), /window\.confirm/);
  }
});

test("ACC-unconfirmed-05 只给排队中的稿撤回按钮，正在发的稿保留原状", async () => {
  const queued = { id: "queued", platform: "youtube", title: "待发稿", state: "queued", scheduledAt: Date.now() + 3600e3 };
  const running = ["auto_running", "draft_running"].map((state) => ({ id: state, platform: "douyin", title: state, state }));
  const { main, withdraw, toasts } = await renderWork({ id: "w", title: "作品", cuts: [{ id: "c", title: "成片", publishes: [queued, ...running] }] }, {
    async dropPublish(id) { assert.equal(id, queued.id); queued.state = "canceled"; },
  });
  assert.match(main.innerHTML, /改<\/button><details class="more-menu">[^]*?data-withdraw="queued">不发了/);
  assert.equal((main.innerHTML.match(/正在发，停不下来了/g) ?? []).length, 2);
  assert.equal((main.innerHTML.match(/data-withdraw=/g) ?? []).length, 1);
  await withdraw(queued.id);
  assert.equal(toasts.at(-1), "已撤回，不会发出");
  assert.doesNotMatch(main.innerHTML, /data-withdraw=/);
});

test("ACC-problems-03/08 与 ACC-flowfix-01：已补上的稿重发前要确认，私享稿可打开 Studio 并标为改好", async () => {
  const now = Date.now();
  const failed = { id: "failed", platform: "xiaohongshu", state: "failed", title: "测试标题", coveredBy: { cutTitle: "竖屏", state: "published" } };
  const locked = { id: "locked", platform: "youtube", state: "published_limited", title: "测试标题", error: { code: "visibility_forced_private" },
    publishedAt: now, url: "https://www.youtube.com/shorts/AbCdEf123_-" };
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
  assert.match(main.innerHTML, /href="https:\/\/studio\.youtube\.com\/video\/AbCdEf123_-\/edit"[^>]*>去 YouTube Studio 改成公开<\/a><button[^>]*data-ack="locked">我已改成公开/);
  assert.match(main.innerHTML, /href="#history">看经过/);
  assert.doesNotMatch(main.innerHTML, />知道了<\/button>/);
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
  assert.match(main.innerHTML, /YouTube：已标为改好/);
  assert.doesNotMatch(main.innerHTML, /data-ack="locked"/);
});

test("ACC-flowfix-01：今天页点击时读取正确的视频链接，标为改好后当前页就地显示", async () => {
  const locked = { id: "locked", platform: "youtube", state: "published_limited", url: "https://youtu.be/AbCdEf123_-",
    error: { code: "visibility_forced_private", message: "需要在 YouTube Studio 手动改成公开" } };
  const work = { id: "w_studio", title: "私享稿", cuts: [
    { id: "other", publishes: [{ ...locked, id: "different", url: "https://youtu.be/unrelated1" }] },
    { id: "c_studio", publishes: [locked] },
  ] };
  const problem = { publishId: locked.id, workId: work.id, cutId: "c_studio", workTitle: work.title,
    platform: locked.platform, state: locked.state, error: locked.error };
  const calls = [];
  const { main, click, window } = await renderWork(work, {
    works: async () => ({ works: [] }),
    today: async () => ({ awaiting: [], problems: locked.ackedAt ? [] : [problem] }),
    work: async (id) => { calls.push(["work", id]); return { work }; },
    ackPublish: async (id) => { calls.push(["ack", id]); locked.ackedAt = Date.now(); },
  }, "today");
  const tab = { opener: {}, location: { replace: (url) => calls.push(["replace", url]) } };
  window.open = (url, target) => { calls.push(["open", url, target]); return tab; };

  assert.match(main.innerHTML, /data-open-studio="locked">去 YouTube Studio 改成公开<\/button><button[^>]*data-ack="locked">我已改成公开/);
  assert.doesNotMatch(main.innerHTML, />知道了<\/button>/);
  click({ openStudio: locked.id });
  await new Promise(setImmediate);
  assert.deepEqual(calls, [["open", "about:blank", "_blank"], ["work", work.id], ["replace", "https://studio.youtube.com/video/AbCdEf123_-/edit"]]);
  assert.equal(tab.opener, null);

  click({ ack: locked.id });
  await new Promise(setImmediate);
  assert.deepEqual(calls.at(-1), ["ack", locked.id]);
  assert.match(main.innerHTML, /YouTube：已标为改好/);
  assert.doesNotMatch(main.innerHTML, /data-ack="locked"|>要处理<\/h2>/);
});

test("ACC-problems-12/15 和 ACC-xhs-confirm-03 小红书在普通行中计数，两支成片分别提醒重复", async () => {
  const xhs = { id: "xhs", platform: "xiaohongshu", state: "pending_confirm", title: "第一条", notes: [{ code: "duplicate_pending", message: "这个作品的小红书在「短片」里也有一条" }] };
  const other = { id: "bili", platform: "bilibili", state: "pending_confirm", title: "第二条" };
  const sibling = { ...xhs, id: "short-xhs", notes: [{ code: "duplicate_pending", message: "这个作品的小红书在「长片」里也有一条" }] };
  const tiktok = { id: "tt", platform: "tiktok-api", state: "pending_confirm", title: "官方接口" };
  const { main } = await renderWork({
    id: "w", title: "测试作品", createdAt: Date.now(), status: { key: "awaiting_confirm" },
    cuts: [
      { id: "long", title: "长片", versions: [], publishes: [xhs, other, tiktok] },
      { id: "short", title: "短片", versions: [], publishes: [sibling] },
    ],
  });
  assert.match(main.innerHTML, /class="plat-row"[^>]*data-publish-id="xhs"[^]*改小红书的内容或时间">改<\/button><details class="more-menu">[^]*?data-skip-pub="xhs">不发/);
  assert.match(main.innerHTML, /短片」里也有一条 <button[^>]*>这条不发/);
  assert.match(main.innerHTML, /长片」里也有一条 <button[^>]*>这条不发/);
  assert.match(main.innerHTML, /小红书会发两条同一个作品/);
  assert.match(main.innerHTML, /data-arg="now">现在发这 3 条/);
  assert.match(main.innerHTML, /class="solo tkset"/);
});

test("ACC-restore-01 作品平台行恢复抖音稿，已发出过的取消稿不显示恢复", async () => {
  const publish = { id: "dropped", title: "抖音稿", platform: "douyin", state: "canceled", restorable: true };
  const sent = { ...publish, id: "sent", restorable: false };
  const note = "上次可能已经发出去了，先到抖音里看一眼再确认";
  const calls = [];
  const { main, restore } = await renderWork({
    id: "w", title: "作品", cuts: [{ id: "c", title: "成片", versions: [], publishes: [publish, sent] }],
  }, {
    async restorePublish(id) {
      calls.push(id);
      Object.assign(publish, { state: "pending_confirm", reconfirmReason: note });
    },
  });
  assert.match(main.innerHTML, /不发了 · <button[^>]*data-restore-pub="dropped">恢复/);
  assert.doesNotMatch(main.innerHTML, /data-restore-pub="sent"/);
  await restore(publish.id);
  await new Promise(setImmediate);
  assert.deepEqual(calls, [publish.id]);
  assert.match(main.innerHTML, new RegExp(note));
  assert.doesNotMatch(main.innerHTML, /data-restore-pub/);
});
