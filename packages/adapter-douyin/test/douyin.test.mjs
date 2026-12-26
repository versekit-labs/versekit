// 抖音适配器测试：流程用 stub driver，页面选择器用 Chrome + 回环地址的模拟站。
//
// 跑的是生产代码：createAdapter({ driver: stub }) 与默认导出的适配器是同一份流程。
// 真实页面上选择器对不对是 ACC-douyin-pub-06（所有者真机），不在这里测；这里钉的是流程、回读、错误码、上限和暂停。
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..");
const HOME = mkdtempSync(join(tmpdir(), "vk-douyin-"));
process.env.HIFABU_HOME = HOME;
delete process.env.HIFABU_DOUYIN_BASE;

const core = await import("../../core/src/index.mjs");
const { createAdapter, planDraft, MAX_TITLE_CHARS, MAX_TOPICS, workFromList } = await import("../src/index.mjs");
const { default: realAdapter } = await import("../src/index.mjs");
const page = await import("../src/page.mjs");
const state = await import("../src/state.mjs");
const { validateAdapter } = await import("../../core/src/contract.mjs");
const { AdapterError } = await import("../../core/src/errors.mjs");
const { publishInputFor, sweepStuckPublishesWithBrowser } = await import("../../core/src/publish-flow.mjs");
const { buildHandlers, checkAccount } = await import("../../core/src/adapters.mjs");
const { createCoreHandlers } = await import("../../core/src/handlers.mjs");
const { createDispatcher } = await import("../../core/src/daemon.mjs");
const { showWork } = await import("../../core/src/store.mjs");
const { createRunner } = await import("../../core/src/runner.mjs");
const { applyApproval, signApproval } = await import("../../core/src/approval.mjs");
const { planRules, describeRules } = await import("../../core/src/schedule-rules.mjs");
const { createSim } = await import("./sim-page.mjs");
const { startFixtureServer } = await import("../fixtures/serve.mjs");
const { createTikTokList } = await import("../../adapter-tiktok/src/index.mjs");
const browser = await import("../../driver-browser/src/index.mjs");
const skipNoChrome = browser.browserReady() ?? (process.env.CI === "true" ? "CI 不跑真浏览器用例（实例竞态）" : false);

core.migrate();
const db = core.open();
const EVIDENCE = join(core.paths().state, "evidence");
const ASSET = join(HOME, "成片.mp4");
const COVER = join(HOME, "封面.png");
writeFileSync(ASSET, "stub video");
writeFileSync(COVER, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAEElEQVR4nGP4UKsBRAwoFABocAl/U0/8fAAAAABJRU5ErkJggg==", "base64"));

let seq = 0;

/** 造一条抖音平台稿（队列里等着发），返回各种 id 和一个接了模拟站的适配器。 */
function setup({ faults = {}, mode = "auto", title = "离线模拟页：AI 剪辑工作流", body = "第一行正文\n第二行正文", tags = ["AI工具", "效率"], cover = null, accountId = null, clockStart } = {}) {
  const n = ++seq;
  const acc = accountId ?? `acc_dy_${n}`;
  const t = Date.now();
  const sim = createSim({ evidenceDir: EVIDENCE, faults, clockStart: clockStart ?? t });
  const adapter = createAdapter({ driver: sim.driver, sleep: sim.sleep, now: sim.now });
  if (!db.prepare("SELECT 1 FROM account WHERE id = ?").get(acc)) {
    db.prepare("INSERT INTO account (id, platform, handle, state, created_at) VALUES (?, 'douyin', ?, 'ok', ?)").run(acc, `@我的抖音号${n}`, t);
  }
  const work = `work_dy_${n}`;
  const cut = `cut_dy_${n}`;
  const ver = `ver_dy_${n}`;
  const pub = `pub_dy_${n}`;
  const meta = { title, description: body, tags };
  db.prepare("INSERT INTO work (id, title, asset_path, meta_json, created_at) VALUES (?,?,?,?,?)").run(work, title, ASSET, JSON.stringify(meta), t);
  db.prepare("INSERT INTO cut (id, work_id, title, position, created_at) VALUES (?,?,?,0,?)").run(cut, work, title, t);
  db.prepare("INSERT INTO cut_version (id, cut_id, language, asset_path, created_at, meta_json) VALUES (?,?, 'default', ?, ?, ?)").run(ver, cut, ASSET, t, cover ? JSON.stringify({ cover }) : null);
  db.prepare(
    "INSERT INTO publish (id, work_id, cut_id, version_id, account_id, mode, visibility, state, created_at, updated_at) VALUES (?,?,?,?,?,?, 'private', 'queued', ?, ?)",
  ).run(pub, work, cut, ver, acc, mode, t, t);
  return { n, acc, pub, sim, adapter, input: (extra = {}) => publishInputFor(pub, extra) };
}

const rowOf = (pub) => db.prepare("SELECT * FROM publish WHERE id = ?").get(pub);
const pauseOf = (accountId) => db.prepare("SELECT paused_until, pause_reason, is_manual FROM account WHERE id=?").get(accountId);
const events = (pub) => db.prepare("SELECT * FROM event WHERE publish_id = ? ORDER BY created_at").all(pub).map((e) => ({ ...e, payload: e.payload_json ? JSON.parse(e.payload_json) : null }));

async function rejects(promise, code) {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof AdapterError, `应该抛 AdapterError，实际 ${err?.constructor?.name}: ${err?.message}`);
    assert.equal(err.code, code, `错误码应为 ${code}，实际 ${err.code}：${err.message}`);
    return err;
  }
  assert.fail(`应该抛 ${code}，但没有抛`);
}

const hasShot = (err) => Boolean(err.evidence?.screenshot) && existsSync(err.evidence.screenshot);

test("ACC-nav-dialog-02 抖音把 onNote 原样传给 openAccount", async () => {
  const { acc, input, sim } = setup();
  const onNote = () => {};
  const calls = [];
  const adapter = createAdapter({
    sleep: sim.sleep,
    now: sim.now,
    driver: {
      ...sim.driver,
      openAccount(options) {
        calls.push(options);
        return sim.driver.openAccount(options);
      },
    },
  });
  await adapter.publish(input({ onNote }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].accountId, acc);
  assert.equal(calls[0].onNote, onNote);
});

// ------------------------------------------------------------------ ACC-douyin-01 许可与移植

test("[01] THIRD_PARTY_NOTICES.md 收录 MIT 全文、版本 3847fff 和移植的文件", () => {
  const text = readFileSync(join(ROOT, "THIRD_PARTY_NOTICES.md"), "utf8");
  assert.match(text, /dreammis\/social-auto-upload/);
  assert.match(text, /3847fff/);
  assert.match(text, /uploader\/douyin_uploader\/main\.py/);
  assert.match(text, /MIT License/);
  assert.match(text, /Copyright \(c\) 2023 dreammis/);
  assert.match(text, /Permission is hereby granted, free of charge/);
  assert.match(text, /THE SOFTWARE IS PROVIDED "AS IS"/);
});

test("[01] 适配器源文件头带移植声明", () => {
  const header = "// ported from dreammis/social-auto-upload@3847fff uploader/douyin_uploader/main.py";
  for (const file of ["index.mjs", "page.mjs"]) {
    assert.ok(readFileSync(join(HERE, "..", "src", file), "utf8").split("\n").slice(0, 5).join("\n").includes(header), `${file} 文件头缺移植声明`);
  }
});

test("[01] 硬编码全部剥离：源码里 grep 不到账号名 / cookie 目录 / 固定话题 / 写死的等待秒数 / Python 与 patchright", () => {
  const files = readdirSync(join(HERE, "..", "src")).map((f) => join(HERE, "..", "src", f));
  const forbidden = [
    [/assurelane/i, "账号名"],
    [/storage_state|account_file|cookies?\.json|cookies\//i, "SAU 的登录态文件 / cookie 目录"],
    [/playwright|patchright/i, "patchright / playwright"],
    [/\bpython\b|\.py\b|sidecar/i, "Python / sidecar"],
    [/sleep\(\s*\d+\s*\)/, "写死的等待秒数（等待要走具名常量）"],
    [/#(AI|ai)\b|"#\w+"/, "固定话题"],
  ];
  for (const file of files) {
    const text = readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => !line.trim().startsWith("//")) // 注释里讲「没搬什么」不算
      .join("\n");
    for (const [re, what] of forbidden) assert.doesNotMatch(text, re, `${file} 里出现了${what}`);
  }
});

test("[01] 不引入运行时依赖", () => {
  const pkg = JSON.parse(readFileSync(join(HERE, "..", "package.json"), "utf8"));
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
  assert.equal(pkg.peerDependencies, undefined);
  assert.equal(existsSync(join(HERE, "..", "requirements.txt")), false);
});

// ------------------------------------------------------------------ ACC-douyin-02 契约

test("[02] 默认导出通过 validateAdapter：capabilities.draft 为 false，素材只收视频，没有 collect", () => {
  const view = validateAdapter(realAdapter, "adapter-douyin");
  assert.equal(view.platform, "douyin");
  assert.equal(view.publish, "web");
  assert.equal(view.collect, "none");
  assert.equal(view.draft, false);
  assert.equal(view.requiresQualification, false);
  assert.deepEqual(view.assetTypes, ["video"]);
  assert.equal(Object.hasOwn(realAdapter, "draftOnly"), false);
  assert.equal(realAdapter.respectsPause, true);
  assert.equal(realAdapter.dryRunPreview, true);
  for (const m of ["ready", "check", "publish"]) assert.equal(typeof realAdapter[m], "function");
  const reason = realAdapter.ready();
  assert.ok(reason === null || /^抖音未配置：/.test(reason));
});

test("[02] 真实站点上的 dry-run 只出计划：不开浏览器、不联网、不写任何东西", async () => {
  const { adapter, sim, input, pub } = setup();
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => assert.fail("dry-run 不该联网");
  try {
    const out = await adapter.publish(input({ dryRun: true }));
    assert.equal(out.dryRun, true);
    assert.equal(out.rehearsed, undefined);
    assert.equal(out.request.mode, "auto");
    assert.deepEqual(out.request.steps.slice(-2), ["点「发布」", "到「内容管理 → 作品」核对"]);
    assert.equal(out.request.title, "离线模拟页：AI 剪辑工作流");
    assert.deepEqual(out.request.topics, ["AI工具", "效率"]);
    assert.equal(out.request.cover, "平台默认封面");
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(sim.site.opened, 0, "真实站点上 dry-run 不许开浏览器");
  assert.equal(rowOf(pub).state, "queued");
});

test("[02] 本机模拟页上的 dry-run 真走一遍，停在「发布」前一步并截图，没有任何副作用", async () => {
  const { adapter, sim, acc } = setup({ cover: COVER });
  const env = { HIFABU_DOUYIN_BASE: "http://127.0.0.1:8099" };
  const rehearsal = createAdapter({ driver: sim.driver, sleep: sim.sleep, now: sim.now, env });
  const out = await rehearsal.publish({
    publishId: null,
    asset: ASSET,
    dryRun: true,
    preview: { accountId: acc },
    copy: { title: "彩排标题", body: "彩排正文", tags: ["彩排"], metaJson: JSON.stringify({ cover: COVER }) },
  });
  assert.equal(out.dryRun, true);
  assert.equal(out.rehearsed, true);
  assert.ok(out.evidence?.screenshot && existsSync(out.evidence.screenshot), "要有截图");
  assert.ok(!sim.site.log.includes("click PUBLISH"), "dry-run 不许点发布");
  assert.equal(sim.site.published, false);
  assert.equal(sim.site.works.length, 0, "没有新作品");
  assert.equal(sim.site.form.title, "彩排标题");
  assert.match(sim.site.form.coverSrc, /封面\.png/, "封面已经设上了，才算彩排到「发布」前一步");
  assert.equal(sim.site.closed, sim.site.opened, "tab 要关");
  void adapter;
});

// ------------------------------------------------------------------ ACC-douyin-pub-01 直接发布

test("ACC-douyin-pub-01 上传、填文案及封面、点击发布、回读作品", async () => {
  const { adapter, sim, input, pub } = setup({ cover: COVER, faults: { toastOnly: true } });
  const steps = [];
  const result = await adapter.publish(input({ onStep: (step) => steps.push(step) }));
  const { site } = sim;
  assert.equal(result.state, "published");
  assert.equal(result.visibility, "public");
  assert.equal(result.id, site.works[0].id);
  assert.equal(result.url, `https://sim.local/video/${result.id}`);
  assert.equal(site.form.title, "离线模拟页：AI 剪辑工作流");
  assert.equal(site.form.desc, "第一行正文\n第二行正文\n#AI工具 #效率 ");
  assert.match(site.form.coverSrc, /封面\.png/);
  assert.equal(site.uploadedFile, ASSET);
  assert.equal(site.closed, site.opened);
  assert.deepEqual(site.log.filter((line) => line.startsWith("goto")), [
    "goto /creator-micro/content/upload",
    "goto /creator-micro/content/post/video",
    "goto /creator-micro/content/manage",
  ]);
  const order = ["upload video", "type title", "type desc", "upload cover", "cover done", "click PUBLISH", "open works"]
    .map((name) => site.log.indexOf(name));
  assert.ok(order.every((index, i) => index >= 0 && (i === 0 || index > order[i - 1])));
  assert.deepEqual(steps.slice(-2), ["点「发布」", "到「内容管理 → 作品」核对"]);
  assert.ok(state.hasPublishClick(pub));
});

test("[03] 标题刚好 55 字可以，56 字在开浏览器之前就报错（asset_invalid，没有截图因为没开页面）", async () => {
  assert.equal(MAX_TITLE_CHARS, 55);
  const ok = setup({ title: "字".repeat(55) });
  assert.equal((await ok.adapter.publish(ok.input())).state, "published");

  const bad = setup({ title: "字".repeat(56) });
  const err = await rejects(bad.adapter.publish(bad.input()), "asset_invalid");
  assert.match(err.message, /标题最多 55 字，现在是 56 字/);
  assert.equal(bad.sim.site.opened, 0, "超长标题不许开浏览器");
});

test("[03] 标题 + 正文 + 话题合计超 1000 字、没有标题、文件不对，都在发布前报错", async () => {
  const long = setup({ body: "字".repeat(1000) });
  assert.match((await rejects(long.adapter.publish(long.input()), "asset_invalid")).message, /合计.*1000/);
  assert.equal(long.sim.site.opened, 0);

  assert.throws(() => planDraft({ title: "  ", body: "x" }), (e) => e.code === "asset_invalid" && /标题/.test(e.message));

  const s = setup();
  await rejects(s.adapter.publish({ ...s.input(), asset: join(HOME, "不存在.mp4") }), "asset_invalid");
  writeFileSync(join(HOME, "a.txt"), "x");
  await rejects(s.adapter.publish({ ...s.input(), asset: join(HOME, "a.txt") }), "asset_invalid");
  assert.equal(s.sim.site.opened, 0);
});

test("[03] 话题来自平台稿、逐个输入并回读；超过 5 个的不填，写进 notes 而不是悄悄丢", async () => {
  assert.equal(MAX_TOPICS, 5);
  const { adapter, sim, input } = setup({ tags: ["一", "二", "三", "四", "五", "六", "七"] });
  const result = await adapter.publish(input());
  assert.match(sim.site.form.desc, /#一 #二 #三 #四 #五 $/);
  assert.doesNotMatch(sim.site.form.desc, /#六/);
  assert.equal(result.notes.length, 1);
  assert.match(result.notes[0], /#六 #七/);
});

test("[03] 话题没输进去 → flaky_ui + 截图，不点击发布", async () => {
  const { adapter, sim, input } = setup({ faults: { dropTopics: true } });
  const err = await rejects(adapter.publish(input()), "flaky_ui");
  assert.match(err.message, /话题「#AI工具」没有填进作品描述/);
  assert.ok(hasShot(err));
  assert.equal(sim.site.works.length, 0);
  assert.ok(!sim.site.log.includes("click PUBLISH"));
});

test("[03] 标题回读对不上（页面截断了）→ flaky_ui + 截图", async () => {
  const { adapter, input } = setup({ faults: { titleMax: 8 } });
  const err = await rejects(adapter.publish(input()), "flaky_ui");
  assert.match(err.message, /作品标题没有填对/);
  assert.ok(hasShot(err));
});

test("ACC-douyin-pub-02 点完没出现在作品列表，或未收到成功结果，都停在结果待确认", async () => {
  for (const [faults, missing] of [
    [{ dropWork: true, noWorksTab: true }, /没核对到这一条/],
    [{ publishTimeout: true }, /没有等到抖音跳转或显示发布成功/],
  ]) {
    const { adapter, input, pub, sim } = setup({ faults });
    const run = buildHandlers([validateAdapter(adapter)]);
    const id = core.enqueue({ kind: "publish", targetType: "publish", targetId: pub });
    assert.equal(await createRunner({ handlers: run, heldLanes: () => [] }).tick(), 1);
    const row = rowOf(pub);
    assert.equal(row.state, "notify_pending");
    assert.equal(row.error_code, "result_unconfirmed");
    assert.match(row.error_message, missing);
    assert.match(row.error_message, /内容管理 → 作品/);
    assert.equal(row.external_url, null);
    assert.equal(row.published_at, null);
    assert.deepEqual({ ...db.prepare("SELECT state, attempts FROM run WHERE id = ?").get(id) }, { state: "done", attempts: 0 });
    assert.ok(events(pub).some((event) => event.type === "publish.needs_human" && event.payload.reason === "result_unconfirmed"));
    assert.equal(sim.site.log.filter((line) => line === "click PUBLISH").length, 1);
    assert.equal(sim.site.shots.length, 1);
    await rejects(adapter.publish(input()), "result_unconfirmed");
    assert.equal(sim.site.log.filter((line) => line === "upload video").length, 1);
  }
});

test("ACC-net-02：抖音发布前断网会重试，体检失败不改账号状态，已点发布则等待核对", async () => {
  const { acc, pub, sim, input } = setup();
  let failAt = "before";
  const offline = (url) => new AdapterError("network_unreachable", `抖音：打不开 ${url}：net::ERR_TIMED_OUT`);
  const adapter = createAdapter({
    now: sim.now,
    driver: {
      ...sim.driver,
      async openAccount(options) {
        const tab = await sim.driver.openAccount(options);
        return {
          ...tab,
          async goto(url, opts) {
            if ((failAt === "before" && /\/(?:upload|home)$/.test(url)) || (failAt === "after" && url.includes("/manage"))) {
              throw offline(url);
            }
            return tab.goto(url, opts);
          },
        };
      },
    },
  });
  const adapters = [validateAdapter(adapter)];
  await rejects(checkAccount(adapters, acc), "network_unreachable");
  assert.equal(db.prepare("SELECT state FROM account WHERE id = ?").get(acc).state, "ok");

  const id = core.enqueue({ kind: "publish", targetType: "publish", targetId: pub });
  const runner = createRunner({ handlers: buildHandlers(adapters), heldLanes: () => [] });
  assert.equal(await runner.tick(), 1);
  const retry = db.prepare("SELECT state, attempts, run_after FROM run WHERE id = ?").get(id);
  assert.equal(retry.state, "queued");
  assert.equal(retry.attempts, 1);
  assert.ok(retry.run_after > Date.now());
  assert.equal(rowOf(pub).error_code, "network_unreachable");
  assert.equal(state.hasPublishClick(pub), false);

  failAt = "after";
  db.prepare("UPDATE run SET run_after = ? WHERE id = ?").run(Date.now() - 1, id);
  assert.equal(await runner.tick(), 1);
  assert.equal(rowOf(pub).state, "notify_pending");
  assert.equal(rowOf(pub).error_code, "result_unconfirmed");
  assert.match(rowOf(pub).error_message, /net::ERR_TIMED_OUT/);
  assert.equal(db.prepare("SELECT state FROM run WHERE id = ?").get(id).state, "done");
  await rejects(adapter.publish(input()), "result_unconfirmed");
  assert.equal(sim.site.log.filter((line) => line === "click PUBLISH").length, 1);
});

test("ACC-douyin-pub-01 无作品标签时仍读取列表，拒绝旧同名作品", async () => {
  for (const dropWork of [false, true]) {
    const { adapter, sim, input } = setup({ faults: { dropWork, noWorksTab: true } });
    sim.site.works.push({ title: input().copy.title, at: sim.now(), id: "1" });
    if (dropWork) {
      await rejects(adapter.publish(input()), "result_unconfirmed");
    } else {
      const { id, state: result } = await adapter.publish(input());
      assert.equal(result, "published");
      assert.notEqual(id, "1");
    }
    assert.ok(!sim.site.log.includes("open works"));
  }
});

test("[03] 封面：已有平台默认封面时不打开封面弹窗，也能在发布前应用推荐封面", async () => {
  const none = setup({});
  await none.adapter.publish(none.input());
  assert.ok(!none.sim.site.log.includes("open cover modal"));

  const need = setup({ faults: { coverRequired: true } });
  assert.equal((await need.adapter.publish(need.input())).state, "published");
  assert.ok(need.sim.site.log.indexOf("recommend cover") < need.sim.site.log.indexOf("click PUBLISH"));
  assert.equal(need.sim.site.log.filter((line) => line === "click PUBLISH").length, 1);
});

test("ACC-cover-01 封面文件丢失或抖音没应用封面，照常发布并留原因", async () => {
  for (const [cover, faults, reason] of [
    [join(HOME, "missing.png"), {}, /不存在/],
    [COVER, { noCoverEntry: true, coverRequired: true }, /封面弹窗打不开/],
    [COVER, { coverNeverCloses: true, coverDismissWith: "escape" }, /点了「完成」仍没有关闭/],
  ]) {
    const s = setup({ cover, faults });
    const out = await s.adapter.publish(s.input());
    assert.equal(out.state, "published");
    assert.match(out.notes[0], /^封面没设上/);
    assert.match(out.notes[0], reason);
    assert.equal(s.sim.site.works.length, 1);
  }
  const copy = { title: "封面优先级", metaJson: { cover: COVER, douyin: { cover: "platform.png" } }, overridesJson: { cover: "override.png" } };
  assert.equal(planDraft(copy).cover, "override.png");
  assert.equal(planDraft({ ...copy, overridesJson: null }).cover, "platform.png");
});

test("ACC-dy-cover-01 等弹窗预览就绪、重试完成、轮询发布页封面", async (t) => {
  const scenarios = [
    { name: "完成按钮立即可点，预览 1 秒后才变", faults: {}, clicks: 1, minimumDelay: 1500 },
    { name: "预览先变，仍要等上传中字样消失", faults: { coverProcessingDelay: 2000 }, clicks: 1, minimumDelay: 2500 },
    { name: "第一次点击被忽略", faults: { ignoredCoverClicks: 1 }, clicks: 2, minimumDelay: 1500 },
    { name: "二次确认留在封面弹窗内", faults: { coverNeedsConfirm: true }, clicks: 1, minimumDelay: 1500 },
    { name: "弹窗关闭 2 秒后发布页才显示重新编码的封面", faults: { formCoverDelay: 2000, reencodedCover: true }, clicks: 1, minimumDelay: 1500 },
  ];
  for (const { name, faults, clicks, minimumDelay } of scenarios) {
    await t.test(name, async () => {
      const { adapter, sim, input, pub } = setup({ cover: COVER, faults });
      const out = await adapter.publish(input());
      assert.equal(out.state, "published");
      assert.equal(out.notes, undefined);
      const { site } = sim;
      assert.equal(site.coverDoneClicks.length, clicks);
      assert.ok(site.coverDoneClicks[0] - site.coverUploadedAt >= minimumDelay);
      if (clicks > 1) assert.ok(site.coverDoneClicks[1] - site.coverDoneClicks[0] >= 10_000);
      if (faults.coverNeedsConfirm) assert.ok(site.log.includes("confirm"));
      assert.ok(site.works[0].at - site.coverClosedAt >= (faults.formCoverDelay ?? 0));
      assert.equal(site.form.coverSrc, faults.reencodedCover ? "data:reencoded-cover" : `file:${COVER}`);
      const outcomes = events(pub).filter((event) => ["publish.cover_set", "publish.cover_not_set"].includes(event.type));
      assert.deepEqual(outcomes.map((event) => [event.type, event.payload.filename]), [["publish.cover_set", "封面.png"]]);
    });
  }
});

test("ACC-dy-cover-02 依次取消、关闭、点图标和 Esc 仍关不掉，留现场并停止发布", async () => {
  const { adapter, sim, pub } = setup({ cover: COVER, faults: { coverNeverCloses: true } });
  const err = await rejects(buildHandlers([validateAdapter(adapter)]).publish({ id: `run_${pub}`, target_id: pub }), "flaky_ui");
  assert.equal(err.message, "抖音封面弹窗关不掉，没有发布");
  assert.ok(hasShot(err));
  const { log, coverDoneClicks } = sim.site;
  assert.equal(coverDoneClicks.length, 3);
  assert.deepEqual(log.filter((line) => line.startsWith("dismiss cover:")), [
    "dismiss cover: cancel", "dismiss cover: close", "dismiss cover: icon", "dismiss cover: escape",
  ]);
  assert.equal(log.filter((line) => line.endsWith("/content/upload")).length, 1);
  assert.equal(log.filter((line) => line === "upload video").length, 1);
  assert.ok(!log.includes("click PUBLISH"));
  assert.equal(state.hasPublishClick(pub), false);
  const failure = events(pub).find((event) => event.type === "publish.attempt_failed");
  assert.equal(failure.payload.message, err.message);
});

test("ACC-dy-cover-02 没有文字按钮时用关闭图标，继续使用同一张发布表单", async () => {
  const { adapter, sim, input } = setup({ cover: COVER, faults: {
    coverNeverCloses: true, coverIconOnly: true, coverDismissWith: "icon",
  } });
  const out = await adapter.publish(input());
  assert.equal(out.state, "published");
  assert.match(out.notes[0], /^封面没设上/);
  assert.deepEqual(sim.site.log.filter((line) => line.startsWith("dismiss cover:")), ["dismiss cover: icon"]);
  assert.equal(sim.site.log.filter((line) => line.endsWith("/content/upload")).length, 1);
  assert.equal(sim.site.log.filter((line) => line === "upload video").length, 1);
});

test("ACC-cover-08 发布页换成同一比例的首帧时，作品保留封面没设上的原因和现场", async () => {
  const { adapter, sim, pub } = setup({ cover: COVER, faults: { coverFirstFrame: true } });
  await buildHandlers([validateAdapter(adapter)]).publish({ id: `run_${pub}`, target_id: pub });
  assert.equal(rowOf(pub).state, "published");
  assert.equal(sim.site.form.coverSrc, "data:first-frame");
  const outcomes = events(pub).filter((event) => ["publish.cover_set", "publish.cover_not_set"].includes(event.type));
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].type, "publish.cover_not_set");
  const { message, evidence } = outcomes[0].payload;
  assert.match(message, /^封面没设上：.*没有换成上传的图/);
  assert.ok(existsSync(evidence.screenshot));
  assert.match(readFileSync(evidence.dialog, "utf8"), /dy-creator-content-modal/);
  const work = showWork(rowOf(pub).work_id);
  const [publish] = work.cuts[0].publishes;
  assert.equal(publish.coverWarning.message, message);
  assert.equal(publish.coverSet, undefined);
});

test("[03] 找不到「发布」按钮 / 上传页没有文件控件 / 标题框一直不出现 → flaky_ui + 截图", async () => {
  for (const [fault, re] of [
    [{ noPublishButton: true }, /找不到可用的「发布」按钮/],
    [{ noTitleInput: true }, /标题输入框/],
    [{ noUploadInput: true }, /没有出现文件控件/],
  ]) {
    const s = setup({ faults: fault });
    const err = await rejects(s.adapter.publish(s.input()), "flaky_ui");
    assert.match(err.message, re);
    assert.ok(hasShot(err), JSON.stringify(fault));
    assert.equal(state.hasPublishClick(s.pub), false);
    assert.equal(s.sim.closed ?? s.sim.site.closed, s.sim.site.opened, "出错也要关 tab");
  }
});

test("[03] 视频上传失败 → flaky_ui + 截图", async () => {
  const s = setup({ faults: { uploadFail: true } });
  const err = await rejects(s.adapter.publish(s.input()), "flaky_ui");
  assert.match(err.message, /上传失败/);
  assert.ok(hasShot(err));
});

test("ACC-pubtimeout-01 抖音只在百分比变化时上报，只有上传中提示时每分钟报一次", async () => {
  const s = setup({ faults: {
    uploadMs: 150e3,
    uploadProgressText: (elapsed) => elapsed < 10e3 ? "上传中 0%" : elapsed < 20e3 ? "上传中 25%" : "上传中",
  } });
  const progress = [];
  const result = await s.adapter.publish(s.input({ onUploadProgress: (value) => progress.push(value) }));
  assert.equal(result.state, "published");
  assert.deepEqual(progress, [0, 25, null, null]);
});

test("ACC-pubtimeout-01 队列管理的抖音上传可等超过原来的 20 分钟", async () => {
  const s = setup({ faults: { uploadMs: 21 * 60e3 } });
  const controller = new AbortController();
  const progress = [];
  const result = await s.adapter.publish(s.input({ signal: controller.signal, onUploadProgress: (value) => progress.push(value) }));
  assert.equal(result.state, "published");
  assert.equal(progress.length, 20);
});

test("[03] 驱动抛的普通 Error（Chrome 起不来）不丢：归 unknown 并保留原文", async () => {
  const s = setup({ faults: { openFails: true } });
  const err = await rejects(s.adapter.publish(s.input()), "unknown");
  assert.match(err.message, /Chrome 起不来/);
});

test("[03] 总时限 abort：中止、报 timeout、关 tab，不继续点", async () => {
  const s = setup({ faults: { uploadMs: 60 * 60e3 } });
  const controller = new AbortController();
  const p = s.adapter.publish(s.input({ signal: controller.signal, onStep: (step) => step === "等视频上传完成" && controller.abort() }));
  const err = await rejects(p, "timeout");
  assert.match(err.message, /总时限/);
  assert.ok(!s.sim.site.log.includes("click PUBLISH"));
  assert.equal(s.sim.site.closed >= 1, true);
});

test("ACC-douyin-pub-03 发布点击后的进程中断与重领，只有显式 publish.retry 清掉这条记录", async () => {
  const { adapter, sim, input, pub } = setup();
  core.transitionPublish(pub, "auto_running");
  const source = `
    import { createAdapter } from "./packages/adapter-douyin/src/index.mjs";
    import { createSim } from "./packages/adapter-douyin/test/sim-page.mjs";
    const sim = createSim({ faults: { afterPublishClick: () => {
      process.stdout.write("clicked\\n", () => process.exit(71));
    } } });
    await createAdapter({ driver: sim.driver, sleep: sim.sleep, now: sim.now }).publish(JSON.parse(process.argv[1]));
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", source, JSON.stringify(input())], {
    cwd: ROOT, encoding: "utf8", timeout: 5000,
  });
  assert.equal(child.status, 71, child.stderr);
  assert.match(child.stdout, /^clicked$/m);
  assert.ok(state.hasPublishClick(pub));
  await rejects(adapter.publish(input()), "result_unconfirmed");
  const info = validateAdapter(adapter);
  const run = buildHandlers([info]);
  const runner = createRunner({ handlers: run, heldLanes: () => [] });
  const runId = core.enqueue({ kind: "publish", targetType: "publish", targetId: pub });
  db.prepare("UPDATE run SET state='running', lease_until=? WHERE id = ?").run(Date.now() - 1, runId);
  assert.equal(await runner.tick(), 1);
  assert.equal(rowOf(pub).error_code, "result_unconfirmed");
  assert.equal(rowOf(pub).state, "notify_pending");
  assert.equal(sim.site.opened, 0, "重领不应打开浏览器、上传或点击");
  assert.throws(() => applyApproval(signApproval({ publishId: pub }), "retry"), /核对/);
  assert.ok(state.hasPublishClick(pub));

  const other = setup();
  state.recordPublishClick(other.pub, sim.now());
  const retry = createCoreHandlers({ adapters: [info] })["publish.retry"];
  const checked = await retry({ publishId: pub });
  assert.equal(checked.check, "not_found");
  assert.equal(checked.requiresConfirmation, true);
  assert.ok(state.hasPublishClick(pub));
  assert.ok(sim.site.log.includes(`goto ${new URL(page.urls(page.baseUrl()).manage).pathname}`));
  assert.ok(!sim.site.log.includes("click PUBLISH"));
  assert.deepEqual(retry({ publishId: pub, again: true }), { publishId: pub, state: "queued" });
  assert.equal(state.hasPublishClick(pub), false);
  assert.equal(state.hasPublishClick(other.pub), true);
  assert.equal(await runner.tick(), 1);
  assert.equal(rowOf(pub).state, "published");
  assert.equal(sim.site.log.filter((line) => line === "click PUBLISH").length, 1);
});

test("ACC-unconfirmed-03 抖音重发前在作品列表认出原作品，避开上传页和发布按钮", async () => {
  const { adapter, sim, input, pub } = setup();
  core.transitionPublish(pub, "auto_running");
  core.transitionPublish(pub, "notify_pending", { patch: { error_code: "result_unconfirmed" } });
  sim.site.works.push({ id: "52", title: input().copy.title, at: Date.now() });
  const retry = createCoreHandlers({ adapters: [validateAdapter(adapter)] })["publish.retry"];
  assert.equal((await retry({ publishId: pub })).state, "published");
  assert.equal(rowOf(pub).external_id, "52");
  assert.equal(sim.site.opened, sim.site.closed);
  assert.ok(!sim.site.log.some((line) => line.endsWith("/upload") || line === "click PUBLISH"));
});

test("ACC-douyin-pub-02 core 总时限在鼠标点击后触发时也不会允许自动重试", async () => {
  const { adapter, sim, pub } = setup({ faults: { afterPublishClick: () => new Promise(() => {}) } });
  const run = buildHandlers([validateAdapter(adapter)], { publishTimeoutMs: 100 });
  const out = await run.publish({ id: `run_${pub}`, target_id: pub });
  assert.deepEqual(out, { state: "notify_pending", error: "result_unconfirmed" });
  assert.ok(state.hasPublishClick(pub));
  assert.equal(sim.site.log.filter((line) => line === "click PUBLISH").length, 1);
});

test("ACC-douyin-pub-02 无活 run 的总时限扫描使用已有的点击记录", async () => {
  const { adapter, pub } = setup();
  core.transitionPublish(pub, "auto_running");
  db.prepare("UPDATE publish SET updated_at = ? WHERE id = ?").run(Date.now() - 120e3, pub);
  state.recordPublishClick(pub, Date.now() - 120e3);
  const { recordedPublishError } = buildHandlers([validateAdapter(adapter)]);
  const result = await sweepStuckPublishesWithBrowser({ timeoutMs: 60e3, recordedPublishError });
  assert.ok(!result.failed.includes(pub));
  assert.equal(rowOf(pub).state, "notify_pending");
  assert.equal(rowOf(pub).error_code, "result_unconfirmed");
});

test("ACC-douyin-pub-04 失败的抖音和视频号旧稿人工重试时转为直接发布", async () => {
  const douyin = setup({ mode: "draft" });
  const shipinhao = setup({ mode: "draft" });
  db.prepare("UPDATE account SET platform = 'shipinhao' WHERE id = ?").run(shipinhao.acc);
  for (const { pub } of [douyin, shipinhao]) core.transitionPublish(pub, "failed");
  const info = validateAdapter(douyin.adapter);
  const commands = createCoreHandlers({ adapters: [info] });
  for (const { pub } of [douyin, shipinhao]) commands["publish.retry"]({ publishId: pub });
  assert.equal(rowOf(douyin.pub).mode, "auto");
  assert.equal(rowOf(shipinhao.pub).mode, "auto");
  const result = await buildHandlers([info]).publish({ id: `run_${douyin.pub}`, target_id: douyin.pub });
  assert.equal(result.state, "published");
  db.prepare("UPDATE run SET state = 'done' WHERE target_id IN (?, ?)").run(douyin.pub, shipinhao.pub);
});

test("ACC-douyin-pub-03/04 自动稿现在发立即执行，预约发等 Hifabu 的队列到点，均不进 draft_pending", async () => {
  for (const scheduled of [false, true]) {
    const { pub, adapter, sim } = setup({ mode: "auto" });
    const at = Date.now() + 60e3;
    db.prepare("UPDATE publish SET state = 'pending_confirm', scheduled_at = ?, time_source = 'user' WHERE id = ?").run(at, pub);
    const info = validateAdapter(adapter);
    const commands = createCoreHandlers({ adapters: [info] });
    commands["publish.approve"]({ publishId: pub, when: scheduled ? "scheduled" : "now" });
    const runner = createRunner({ handlers: buildHandlers([info]), heldLanes: () => [] });
    if (scheduled) {
      assert.equal(await runner.tick(), 0);
      assert.equal(sim.site.opened, 0);
      assert.equal(db.prepare("SELECT run_after FROM run WHERE target_id = ? AND kind = 'publish'").get(pub).run_after, at);
      db.prepare("UPDATE run SET run_after = ? WHERE target_id = ?").run(Date.now() - 1, pub);
    }
    assert.equal(await runner.tick(), 1);
    const row = rowOf(pub);
    assert.equal(row.mode, "auto");
    assert.equal(row.state, "published");
    assert.ok(row.published_at);
    assert.match(row.external_url, /\/video\/\d+$/);
    const trail = events(pub);
    assert.ok(trail.some((event) => event.payload?.to === "auto_running"));
    assert.ok(trail.some((event) => event.type === "publish.published"));
    assert.ok(!trail.some((event) => ["draft_running", "draft_pending"].includes(event.payload?.to) || event.payload?.kind === "draft_sent"));
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM run WHERE target_id = ? AND kind = 'collect'").get(pub).n, 0);
  }
});

test("[04] 选了「通知我」的仍然是通知，不会打开浏览器", async () => {
  const s = setup({ mode: "notify" });
  const handlers = buildHandlers([validateAdapter(s.adapter, "adapter-douyin")]);
  const out = await handlers.publish({ id: `run_${s.pub}`, target_id: s.pub });
  assert.equal(out.state, "notify_pending");
  assert.equal(s.sim.site.opened, 0);
});

// ------------------------------------------------------------------ ACC-douyin-05 登录与体检

test("[05] check：正常 / 登录过期 / 被限制 / 需要人工验证，给人话；页面没渲染出来报 flaky_ui + 截图", async () => {
  const ok = setup({});
  assert.deepEqual(await ok.adapter.check({ accountId: ok.acc }), { state: "ok" });
  assert.equal(ok.sim.site.closed, ok.sim.site.opened);
  assert.ok(ok.sim.site.log.includes("goto /creator-micro/home"), "体检只读首页");
  assert.ok(!ok.sim.site.log.includes("click PUBLISH"));

  const expired = setup({ faults: { mode: "login" } });
  const e = await expired.adapter.check({ accountId: expired.acc });
  assert.equal(e.state, "expired");
  assert.match(e.detail, /在发布机上打开登录窗口/);

  const limited = setup({ faults: { mode: "limited" } });
  const l = await limited.adapter.check({ accountId: limited.acc });
  assert.equal(l.state, "banned");
  assert.match(l.detail, /限制/);

  const risk = setup({ faults: { mode: "risk" } });
  const r = await risk.adapter.check({ accountId: risk.acc });
  assert.equal(r.state, "manual");
  assert.match(r.detail, /手动过一下验证/);
  const checked = await checkAccount([validateAdapter(risk.adapter)], risk.acc);
  assert.equal(checked.state, "manual");
  assert.equal(pauseOf(risk.acc).paused_until, r.pause.until);
  assert.equal(pauseOf(risk.acc).is_manual, 0);

  const blank = setup({ faults: { homeBlank: true } });
  const err = await rejects(blank.adapter.check({ accountId: blank.acc }), "flaky_ui");
  assert.ok(hasShot(err));

  await assert.rejects(() => ok.adapter.check({}), (x) => x.code === "unknown");
});

test("[05] 登录过期时账号变「需要重新登录」并发事件（走 core 的 checkAccount）", async () => {
  const s = setup({ faults: { mode: "login" } });
  const info = validateAdapter(s.adapter, "adapter-douyin");
  const out = await checkAccount([info], s.acc);
  assert.equal(out.state, "expired");
  assert.equal(db.prepare("SELECT state FROM account WHERE id = ?").get(s.acc).state, "expired");
  const ev = db.prepare("SELECT * FROM event WHERE type = 'account.expired' AND payload_json LIKE ?").get(`%${s.acc}%`);
  assert.ok(ev, "要发 account.expired 事件");
});

test("[05] 发布时被踢回登录页 → auth + 截图；core 把账号转需要重新登录并把这条转 blocked", async () => {
  const s = setup({ faults: { mode: "login" } });
  const err = await rejects(s.adapter.publish(s.input()), "auth");
  assert.match(err.message, /登录窗口/);
  assert.ok(hasShot(err));

  const t = setup({ faults: { mode: "login" } });
  const handlers = buildHandlers([validateAdapter(t.adapter, "adapter-douyin")]);
  const out = await handlers.publish({ id: `run_${t.pub}`, target_id: t.pub });
  assert.equal(out.error, "auth");
  assert.equal(rowOf(t.pub).state, "blocked");
  assert.equal(db.prepare("SELECT state FROM account WHERE id = ?").get(t.acc).state, "expired");
});

// ------------------------------------------------------------------ ACC-douyin-06 安全预算与错误

test("[06] 适配器不另设每日条数上限：同一账号当天第 4、5 条照样发布，抖音沿用全局默认额度", async () => {
  assert.equal(planRules("douyin").dailyCap, planRules("xiaohongshu").dailyCap, "抖音没有比别的平台更小的内置上限");
  assert.equal(describeRules("douyin").isDefault, true);
  const acc = `acc_dy_cap_${++seq}`;
  const start = new Date(2026, 10, 21, 9, 0, 0).getTime();
  for (let i = 0; i < 5; i++) {
    const s = setup({ accountId: acc, clockStart: start + i * 60e3 });
    const out = await s.adapter.publish(s.input());
    assert.equal(out.state, "published", `第 ${i + 1} 条照发`);
    assert.equal(s.sim.site.works.length, 1);
  }
  // 预约到点的发布同样照发（core 走的是同一个 publish）
  const sched = setup({ accountId: acc, clockStart: start + 600e3 });
  const handlers = buildHandlers([validateAdapter(sched.adapter, "adapter-douyin")]);
  await handlers.publish({ id: `run_${sched.pub}`, target_id: sched.pub });
  assert.notEqual(rowOf(sched.pub).state, "notify_pending");
  assert.equal(sched.sim.site.works.length, 1, "第 6 条也发布");
});

test("[06] 风控页面（验证码 / 滑块 / 操作太频繁）：立即停下、不重试、账号暂停到次日零点、有截图和人话", async () => {
  const start = new Date(2026, 10, 21, 22, 30, 0).getTime();
  for (const riskOn of ["upload", "publish-page"]) {
    const s = setup({ faults: { riskOn }, clockStart: start });
    const err = await rejects(s.adapter.publish(s.input()), "platform_reject");
    assert.match(err.message, /抖音要你在发布机的窗口里手动过一下验证/, riskOn);
    assert.match(err.message, /没有重试/);
    assert.equal(err.platformCode, "douyin_risk_control");
    assert.equal(err.pause.until, new Date(2026, 10, 22, 0, 0, 0).getTime(), "暂停到次日本机零点");
    assert.ok(hasShot(err), riskOn);
    assert.equal(s.sim.site.opened, 1, "不重试：只开过一次浏览器");
    assert.equal(s.sim.site.closed, 1);
    assert.equal(s.sim.site.published, false);
    assert.equal(pauseOf(s.acc).paused_until, null, "适配器上报信号，由 core 入账");
  }
});

test("[06] 风控走 core：账号暂停 + 事件（publish.needs_human）；暂停中的账号其余稿子不发，不开浏览器", async () => {
  const s = setup({ faults: { riskOn: "upload" } });
  const handlers = buildHandlers([validateAdapter(s.adapter, "adapter-douyin")]);
  const out = await handlers.publish({ id: `run_${s.pub}`, target_id: s.pub });
  assert.equal(out.state, "notify_pending");
  assert.equal(pauseOf(s.acc).is_manual, 0);
  const paused = events(s.pub).find((e) => e.payload?.accountPaused);
  assert.ok(paused, "要发账号暂停事件");
  assert.equal(paused.payload.platform_error, "douyin_risk_control");
  assert.ok(paused.payload.pausedUntil > Date.now());
  assert.equal(pauseOf(s.acc).paused_until, paused.payload.pausedUntil);
  assert.match(paused.payload.message, /手动过一下验证/);

  // 同账号的另一条即使直接调用执行器也不打开浏览器。
  const other = setup({ accountId: s.acc });
  const info = validateAdapter(other.adapter, "adapter-douyin");
  const out2 = await buildHandlers([info]).publish({ id: `run_${other.pub}`, target_id: other.pub });
  assert.equal(out2.error, "account_paused");
  assert.equal(other.sim.site.opened, 0);
});

test("ACC-douyin-pub-05 点发布后遇到风控仍暂停账号，作品结果保持待确认", async () => {
  for (const riskOn of ["publish", "manage"]) {
    const { adapter, acc, pub, sim } = setup({ faults: { riskOn } });
    const runner = buildHandlers([validateAdapter(adapter)]);
    const out = await runner.publish({ id: `run_${pub}`, target_id: pub });
    assert.deepEqual(out, { state: "notify_pending", error: "result_unconfirmed" });
    assert.equal(pauseOf(acc).is_manual, 0);
    assert.match(rowOf(pub).error_message, /手动过一下验证.*内容管理 → 作品/);
    assert.equal(sim.site.log.filter((line) => line === "click PUBLISH").length, 1);
    assert.ok(pauseOf(acc).paused_until > sim.now());
    const paused = events(pub).find((event) => event.payload?.accountPaused);
    assert.equal(paused.payload.platform_error, "douyin_risk_control");
    assert.equal(paused.payload.error_code, "result_unconfirmed");
  }
});

test("ACC-data-00 旧抖音暂停迁入账本，清掉有据可查的系统标志，保留用户或来源不明的手动模式", () => {
  const system = setup();
  const unknown = setup();
  const user = setup();
  const file = join(core.paths().credentials, "douyin", "_state.json");
  mkdirSync(dirname(file), { recursive: true });
  const legacy = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : { version: 1, accounts: {}, publishClicks: {} };
  const until = Date.now() + 20 * 60_000;
  for (const s of [system, unknown, user]) {
    db.prepare("UPDATE account SET is_manual=1 WHERE id=?").run(s.acc);
    legacy.accounts[s.acc] = { paused_until: until };
  }
  for (const s of [system, user]) {
    core.emit({
      type: "publish.needs_human", publishId: s.pub,
      payload: {
        accountId: s.acc, platform: "douyin", platform_error: "douyin_risk_control",
        accountPaused: true, pausedUntil: until, message: "抖音需要验证",
      },
    });
  }
  db.prepare(
    "INSERT INTO command_audit (id,name,actor,origin,args_json,result,created_at) VALUES (?,'account.mode','user','http',?,'ok',?)",
  ).run("legacy-manual-douyin", JSON.stringify({ accountId: user.acc, mode: "manual" }), Date.now());
  const contents = JSON.stringify(legacy);
  writeFileSync(file, contents);
  core.migrate();
  assert.deepEqual({ ...pauseOf(system.acc) }, { paused_until: until, pause_reason: "抖音需要验证", is_manual: 0 });
  assert.equal(pauseOf(unknown.acc).paused_until, until);
  assert.equal(pauseOf(unknown.acc).is_manual, 1);
  assert.equal(pauseOf(user.acc).paused_until, until);
  assert.equal(pauseOf(user.acc).is_manual, 1);
  assert.equal(readFileSync(file, "utf8"), contents, "保留原文件及旧发布点击记录");

  const runner = createRunner({ now: () => until, heldLanes: () => [system.acc, unknown.acc, user.acc], canClaimPublish: () => false });
  runner.claim();
  core.migrate();
  assert.equal(pauseOf(system.acc).paused_until, null, "迁移幂等，已到期的暂停不会重新迁入");
  assert.equal(pauseOf(unknown.acc).is_manual, 1);
});

test("[06] 每种失败都有 AdapterError code：asset_invalid / auth / flaky_ui / platform_reject（上面逐条钉过），错误码都是 core 登记过的", async () => {
  const { ERROR_CODE_LIST } = await import("../../core/src/errors.mjs");
  const seen = new Set();
  const cases = [
    [setup({ title: "字".repeat(56) }), "asset_invalid"],
    [setup({ faults: { mode: "login" } }), "auth"],
    [setup({ faults: { noPublishButton: true } }), "flaky_ui"],
    [setup({ faults: { riskOn: "upload" } }), "platform_reject"],
  ];
  for (const [s, code] of cases) {
    const err = await rejects(s.adapter.publish(s.input()), code);
    seen.add(err.code);
    assert.ok(ERROR_CODE_LIST.includes(err.code));
    assert.ok(err.message.length > 5, "要有人话");
  }
  assert.equal(seen.size, 4);
});

// ------------------------------------------------------------------ 页面函数与模拟页 / 离线页面的一致性

test("页面函数自包含：互相不引用（序列化进页面后只剩函数自己）", () => {
  // baseUrl / isLocalBase / urls 是适配器自己用的纯函数，不进页面；其余都会被序列化送进 Chrome
  const fns = Object.entries(page).filter(([k, v]) => typeof v === "function" && !["baseUrl", "isLocalBase", "urls"].includes(k));
  assert.ok(fns.length > 20);
  for (const [name, fn] of fns) {
    for (const [other] of fns) {
      if (other === name) continue;
      assert.doesNotMatch(String(fn), new RegExp(`\\b${other}\\s*\\(`), `${name} 里调用了 ${other}：序列化进页面后会 ReferenceError`);
    }
  }
});

test("适配器用到的每个页面函数，模拟页都有对应实现（否则测试在骗人）", () => {
  const src = readFileSync(join(HERE, "..", "src", "index.mjs"), "utf8");
  const used = new Set([...src.matchAll(/page\.([A-Za-z]+)/g)].map((m) => m[1]));
  const sim = readFileSync(join(HERE, "sim-page.mjs"), "utf8");
  for (const name of used) {
    if (typeof page[name] !== "function" || ["baseUrl", "isLocalBase", "urls"].includes(name)) continue; // 常量与不进页面的纯函数
    assert.match(sim, new RegExp(`\\b${name}\\b`), `模拟页没有实现 ${name}`);
  }
});

test("离线模拟页（fixtures/）复现了适配器依赖的结构和文案", () => {
  const html = readdirSync(join(HERE, "..", "fixtures"))
    .filter((f) => f.endsWith(".html"))
    .map((f) => readFileSync(join(HERE, "..", "fixtures", f), "utf8"))
    .join("\n");
  for (const needle of [
    "upload-btn-input",
    "填写作品标题",
    'class="zone-container"',
    'contenteditable="true"',
    "long-card",
    ...page.T.reupload.slice(0, 1),
    "dy-creator-content-modal",
    "semi-upload-drag-area-main-text",
    "semi-upload-hidden-input",
    "semi-button-disabled",
    "recommendCover-",
    ...page.T.publish.slice(0, 1),
    ...page.T.publishSuccess.slice(0, 1),
    ...page.T.manage.slice(0, 2),
    ...page.T.worksTab.slice(0, 1),
    ...page.T.coverEdit.slice(0, 1),
    ...page.T.coverPortrait.slice(0, 1),
    ...page.T.coverDone.slice(0, 1),
    ...page.T.login.slice(0, 2),
  ]) {
    assert.ok(html.includes(needle), `fixtures 里没有「${needle}」：适配器依赖它，模拟页必须复现`);
  }
  assert.doesNotMatch(html, /草稿箱|暂存离开/);
});

test("ACC-douyin-pub-07 找不到作品描述框时留截图和现场并停在发布前", async () => {
  const { adapter, input, sim } = setup({ faults: { noDescriptionEditor: true } });
  const error = await rejects(adapter.publish(input()), "flaky_ui");
  assert.equal(error.message, "找不到作品描述框");
  assert.ok(hasShot(error));
  assert.deepEqual(JSON.parse(readFileSync(error.evidence.description, "utf8")), {
    editorCount: 0, editors: [], outerHTML: null, truncated: false,
  });
  assert.equal(sim.site.published, false);
});

test("ACC-douyin-pub-07 失败事件的现场由作品页打开，拒绝读取目录外文件", async (t) => {
  const { adapter, pub, acc } = setup({ faults: { noDescriptionEditor: true } });
  await rejects(buildHandlers([validateAdapter(adapter)]).publish({ id: `run_${pub}`, target_id: pub }), "flaky_ui");
  const failure = events(pub).find((event) => event.type === "publish.attempt_failed");
  assert.equal(failure.payload.error_code, "flaky_ui");
  assert.equal(failure.payload.message, "找不到作品描述框");
  const { screenshot, description } = failure.payload.evidence;
  assert.ok(existsSync(screenshot));
  assert.ok(existsSync(description));

  const handlers = createCoreHandlers({ offline: true });
  const server = createServer(createDispatcher({ handlers, offline: true }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const { work_id: workId } = rowOf(pub);
  const api = await fetch(`${base}/api/works/${workId}`);
  assert.equal(api.status, 200);
  const { work } = await api.json();
  const [evidence] = work.cuts[0].publishes[0].failureEvidence;
  assert.equal(evidence.message, failure.payload.message);

  const image = await fetch(`${base}${evidence.screenshot}`);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.equal(await image.text(), "simulated-screenshot");
  const report = await fetch(`${base}${evidence.description}`);
  assert.equal(report.status, 200);
  assert.equal(report.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.deepEqual(JSON.parse(await report.text()), JSON.parse(readFileSync(description, "utf8")));

  const outside = join(HOME, "douyin-description-100.json");
  writeFileSync(outside, "outside evidence");
  const symlink = join(EVIDENCE, acc, "douyin-description-101.json");
  symlinkSync(outside, symlink);
  for (const file of [outside, symlink]) {
    const id = core.emit({ type: "publish.attempt_failed", publishId: pub, payload: { message: "现场文件不可用", evidence: { description: file } } });
    const blocked = await fetch(`${base}/media/publish-attempt/${id}/description`);
    assert.equal(blocked.status, 404);
  }
  const traversal = await fetch(`${base}/media/publish-attempt/${failure.id}%2f..%2f..%2fcredentials/description`);
  assert.equal(traversal.status, 404);

  await t.test("作品页「看经过」渲染两份现场的链接", { skip: skipNoChrome }, async () => {
    const tab = await browser.openAccount({ accountId: acc, headless: true, url: `${base}/work?id=${workId}#history` });
    try {
      const links = await tab.waitFor(() => {
        const section = document.querySelector("#history[open]");
        if (!section?.innerText.includes("找不到作品描述框")) return null;
        return [...section.querySelectorAll(".evidence-links a")].slice(0, 2).map((a) => ({ href: a.getAttribute("href"), label: a.innerText }));
      }, { timeout: 5000 });
      assert.deepEqual(links, [
        { href: evidence.screenshot, label: "查看截图" },
        { href: evidence.description, label: "查看编辑器现场" },
      ]);
    } finally {
      await tab.close();
      await browser.closeAccount(acc);
    }
  });
});

test("ACC-douyin-pub-07 Chrome 离线页清空描述框并回读正文和话题", {
  skip: skipNoChrome,
  timeout: 30_000,
}, async () => {
  const accountId = "acc_desc_fixture";
  const tab = await browser.openAccount({ accountId, headless: true });
  const editor = page.descriptionEditor;
  const clear = () => tab.clear(editor, { args: ["remaining"], what: "作品描述框", timeout: 50, every: 10 });
  try {
    for (const scenario of ["hidden", "zero-width", "placeholder", "remaining"]) {
      await tab.goto("about:blank");
      await tab.eval((mode) => {
        document.body.innerHTML = `<section id="description"><div id="desc" class="zone-container" contenteditable="true" style="min-height:3em">旧作品描述</div></section>`;
        const desc = document.querySelector("#desc");
        if (mode === "hidden") {
          desc.insertAdjacentHTML("beforebegin", '<div class="zone-container" contenteditable="true" style="visibility:hidden">隐藏编辑器仍有字</div>');
          return;
        }
        desc.addEventListener("keydown", (event) => {
          if (event.key !== "Backspace") return;
          event.preventDefault();
          if (mode === "placeholder") {
            desc.innerHTML = '<span contenteditable="false" class="editor-placeholder">填写作品描述</span>';
          } else {
            desc.textContent = mode === "remaining" ? "残\u200b留文字" : "\u200b\u200c\u2060\ufeff";
          }
          getSelection().collapse(desc, desc.childNodes.length);
        });
      }, scenario);

      assert.equal(await tab.eval(editor, "ready"), true, scenario);
      await tab.click(await tab.point(editor));
      if (scenario === "remaining") {
        await assert.rejects(clear, /作品描述框里还有内容「残\\u200b留文字」/);
        continue;
      }
      await clear();
      assert.equal(await tab.eval(editor, "remaining"), "", scenario);
      await tab.type("新作品描述 #话题");
      assert.equal((await tab.eval(editor, "text")).replace(/\p{Cf}/gu, ""), "新作品描述 #话题", scenario);
      const evidence = await tab.eval(editor, "evidence");
      assert.equal(evidence.editorCount, scenario === "hidden" ? 2 : 1);
      assert.deepEqual(evidence.editors.map(({ visible }) => visible), scenario === "hidden" ? [false, true] : [true]);
      assert.match(evidence.outerHTML, /<section id="description">/);
    }
    await tab.eval(() => document.querySelector("#desc").remove());
    await assert.rejects(clear, /找不到作品描述框/);
    await assert.rejects(() => tab.clear(() => false, { timeout: 50, every: 10 }), /编辑器未清空/);
  } finally {
    await tab.close();
    await browser.closeAccount(accountId);
  }
});

test("ACC-dy-cover-01/02 Chrome 回环封面弹窗识别上传格、画布与无标签的关闭图标", {
  skip: skipNoChrome,
  timeout: 20_000,
}, async () => {
  const accountId = "acc_cover_fixture";
  const fixture = await startFixtureServer();
  let tab;
  try {
    tab = await browser.openAccount({ accountId, headless: true, url: `${fixture.url}/creator-micro/content/post/video` });
    await tab.waitFor(page.uploadState, [page.T.reupload, page.T.uploadFailed], { timeout: 5000 });
    await tab.click(await tab.point(page.findLeaf, page.T.coverEdit));
    assert.equal(await tab.eval(() => document.querySelectorAll("#modal img").length), 0);
    const initial = await tab.eval(page.coverEditorState);
    assert.deepEqual(initial.sources, [], "空画布没有预览");
    const ready = (previousSources = initial.sources) => tab.eval(page.coverEditorState, { doneTexts: page.T.coverDone, previousSources });
    await tab.eval(() => {
      const image = document.createElement("canvas").toDataURL("image/jpeg");
      for (const id of ["sliderFrame", "aiPreview"]) document.getElementById(id).style.backgroundImage = `url("${image}")`;
      document.getElementById("coverDone").classList.remove("semi-button-disabled");
    });
    assert.equal(await ready(), null, "抽帧和 AI 推荐都不能让完成提前可点");
    await tab.eval(() => {
      const tile = document.getElementById("coverTile");
      tile.style.backgroundImage = document.getElementById("sliderFrame").style.backgroundImage;
      document.getElementById("coverProcessing").hidden = false;
    });
    assert.equal(await ready(), null, "上传格正在处理");
    await tab.eval(() => {
      document.getElementById("coverProcessing").hidden = true;
      document.getElementById("coverDone").disabled = true;
    });
    assert.equal(await ready(), null, "完成按钮被禁用");
    await tab.eval(() => { document.getElementById("coverDone").disabled = false; });
    const uploaded = await ready();
    assert.match(uploaded.sources[0], /^data:image\/jpeg;base64,/);
    assert.equal(await ready(uploaded.sources), null, "上传格的源和上传前相同");

    await tab.eval(() => {
      document.getElementById("coverTile").style.backgroundImage = "none";
      const context = document.querySelector("canvas.lower-canvas").getContext("2d");
      context.fillRect(0, 0, 10, 10);
    });
    const drawn = await ready();
    assert.match(drawn.sources[0], /^data:image\/png;base64,/);
    assert.equal(await ready(drawn.sources), null, "编辑画布和上传前相同");

    assert.equal(await tab.point(page.findCoverControl, { texts: page.T.coverCancel }), null);
    assert.equal(await tab.point(page.findCoverControl, { texts: page.T.coverClose }), null);
    const point = await tab.point(page.findCoverControl, { texts: page.T.coverClose, icon: true });
    assert.ok(point, "标题栏右上角没有标签的 SVG 可定位");
    await tab.click(point);
    assert.equal(await tab.eval(page.coverModalGone), true);
  } finally {
    await tab?.close();
    await browser.closeAccount(accountId);
    await fixture.close();
  }
});

test("ACC-douyin-pub-01/02 Chrome 跑回环模拟页，回读新作品并拒绝旧同名和更新的异名作品", {
  skip: skipNoChrome,
  timeout: 60_000,
}, async () => {
  const first = setup({ cover: COVER });
  const second = setup({ accountId: first.acc, title: "模拟页未出现的标题" });
  const fixture = await startFixtureServer();
  const driver = { ...browser, openAccount: (options) => browser.openAccount({ ...options, headless: true }) };
  let verifyMissing = false;
  let elapsed = 0;
  const adapter = createAdapter({
    driver,
    env: { HIFABU_DOUYIN_BASE: fixture.url },
    now: () => Date.now() + elapsed,
    sleep: (ms) => {
      if (verifyMissing) elapsed += ms * 12;
      return browser.sleep(verifyMissing ? 50 : ms);
    },
  });
  try {
    const out = await adapter.publish(first.input());
    assert.equal(out.state, "published");
    assert.equal(out.notes, undefined);
    assert.equal(out.url, `${fixture.url}/video/${out.id}`);

    const tab = await driver.openAccount({ accountId: first.acc, network: "direct", url: page.urls(fixture.url).manage });
    try {
      const [stored] = await tab.eval(() => JSON.parse(localStorage.getItem("sim.works")));
      assert.match(stored.body, /第一行正文\s*第二行正文\s*#AI工具\s+#效率/);
      assert.match(stored.cover, /^data:image\/png;base64,/);
      await tab.eval((title, now) => {
        localStorage.setItem("sim.works", JSON.stringify([
          { title, at: now - 60_000 },
          { title: "另一条作品", at: now + 60_000 },
        ]));
      }, second.input().copy.title, Date.now());
    } finally {
      await tab.close();
    }
    fixture.setMode("publish-lost");
    const err = await rejects(adapter.publish(second.input({
      onStep: (step) => { if (step.includes("核对")) verifyMissing = true; },
    })), "result_unconfirmed");
    assert.match(err.message, /没核对到这一条/);
    assert.ok(hasShot(err));
  } finally {
    await browser.closeAccount(first.acc);
    await fixture.close();
  }
});

test("ACC-net-03：Chrome 遇到坏代理，抖音直连发布并回读，TikTok 报网络错误", {
  skip: skipNoChrome,
  timeout: 60_000,
}, async (t) => {
  const reserved = createServer();
  await new Promise((resolve, reject) => reserved.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = reserved.address();
  await new Promise((resolve) => reserved.close(resolve));
  const proxy = `http://127.0.0.1:${port}`;
  const restoreArgs = process.env.HIFABU_TEST_CHROME_ARGS;
  const restoreNetwork = process.env.HIFABU_DOMESTIC_PROXY;
  process.env.HIFABU_TEST_CHROME_ARGS = JSON.stringify([
    `--proxy-server=${proxy}`,
    "--proxy-bypass-list=<-loopback>",
    "--disable-background-networking",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  ]);
  delete process.env.HIFABU_DOMESTIC_PROXY;
  t.after(() => {
    if (restoreArgs === undefined) delete process.env.HIFABU_TEST_CHROME_ARGS;
    else process.env.HIFABU_TEST_CHROME_ARGS = restoreArgs;
    if (restoreNetwork === undefined) delete process.env.HIFABU_DOMESTIC_PROXY;
    else process.env.HIFABU_DOMESTIC_PROXY = restoreNetwork;
  });

  const douyin = setup({ cover: COVER });
  const tiktokAccount = "acc_tiktok_bad_proxy";
  const fixture = await startFixtureServer();
  t.after(async () => {
    try {
      await Promise.all([douyin.acc, tiktokAccount].map((id) => browser.closeAccount(id)));
    } finally {
      await fixture.close();
    }
  });
  const adapter = createAdapter({
    driver: { ...browser, openAccount: (options) => browser.openAccount({ ...options, headless: true }) },
    env: { HIFABU_DOUYIN_BASE: fixture.url },
  });
  const result = await adapter.publish(douyin.input());
  assert.equal(result.state, "published");
  assert.ok(result.id);
  assert.equal(result.url, `${fixture.url}/video/${result.id}`);
  t.diagnostic(`Chrome 坏代理 ${proxy}：抖音 ${result.state}，回读作品 ${result.url}`);

  const tiktokList = createTikTokList({
    async open(options) {
      const tab = await browser.openAccount({ ...options, platformLabel: "TikTok" });
      return { ...tab, goto: (_url, opts) => tab.goto(page.urls(fixture.url).manage, opts) };
    },
  });
  const error = await rejects(tiktokList({ accountId: tiktokAccount }), "network_unreachable");
  assert.match(error.message, /net::ERR_PROXY_CONNECTION_FAILED.*请确认代理软件开着/);
  t.diagnostic(`同一代理：${error.code}，${error.message}`);
});

test("ACC-net-04：2026-12 改版页面上（标题和描述包在 mention-wrapper 里、列表没有作品链接）照样发完并认出作品", {
  skip: skipNoChrome,
  timeout: 60_000,
}, async (t) => {
  const dy = setup({ title: "改版页面：卡片列表", body: "正文一行", tags: ["测试"] });
  const fixture = await startFixtureServer({ mode: "card-manage" });
  t.after(async () => {
    try { await browser.closeAccount(dy.acc); } finally { await fixture.close(); }
  });
  const adapter = createAdapter({
    driver: { ...browser, openAccount: (options) => browser.openAccount({ ...options, headless: true }) },
    env: { HIFABU_DOUYIN_BASE: fixture.url },
  });
  const result = await adapter.publish(dy.input());
  assert.equal(result.state, "published");
  assert.match(result.id, /^[0-9]+$/);
  assert.equal(result.url, `https://www.douyin.com/video/${result.id}`);
  t.diagnostic(`改版页面：抖音 ${result.state}，作品 ${result.id}`);
});

test("ACC-net-05：Chrome 上传页有挂起的图片，抖音照样发布并回读作品", {
  skip: skipNoChrome,
  timeout: 60_000,
}, async (t) => {
  const dy = setup();
  const fixture = await startFixtureServer({ mode: "hanging-upload-resource" });
  t.after(async () => {
    try { await browser.closeAccount(dy.acc); } finally { await fixture.close(); }
  });
  const adapter = createAdapter({
    driver: {
      ...browser,
      async openAccount(options) {
        const tab = await browser.openAccount({ ...options, headless: true });
        return {
          ...tab,
          async upload(...args) {
            assert.equal(await tab.eval("document.readyState"), "interactive", "选文件时上传页的 load 仍未触发");
            return tab.upload(...args);
          },
        };
      },
    },
    env: { HIFABU_DOUYIN_BASE: fixture.url },
  });
  const result = await adapter.publish(dy.input());
  assert.equal(result.state, "published");
  assert.match(result.id, /^[0-9]+$/);
  assert.equal(result.url, `${fixture.url}/video/${result.id}`);
  t.diagnostic(`上传页的 load 尚未触发，发布结果 ${result.state}，回读作品 ${result.url}`);
});

test("ACC-net-04：workFromList 只认标题对得上、点击后发出的唯一一条", () => {
  const at = Date.UTC(2026, 11, 8, 0, 0, 0);
  const item = (id, title, sec, extra = {}) => ({ aweme_id: id, item_title: title, desc: `${title} 正文`, create_time: sec, ...extra });
  const body = { aweme_list: [item("1", "新作品", at / 1000 + 5), item("2", "旧作品", at / 1000 - 3600)] };
  assert.deepEqual(workFromList([body], "新作品", at), { id: "1", url: "https://www.douyin.com/video/1" });
  assert.equal(workFromList([body], "旧作品", at), null, "点击之前就有的同名作品不算");
  assert.equal(workFromList([{ aweme_list: [item("3", "重名", at / 1000 + 1), item("4", "重名", at / 1000 + 2)] }], "重名", at), null, "两条都像就留给人核对");
  assert.deepEqual(workFromList([{ aweme_list: [{ aweme_id: "5", desc: "只在描述里 #话题", create_time: at / 1000 }] }], "只在描述里", at)?.id, "5");
  assert.equal(workFromList([{ status_code: 0 }], "新作品", at), null);
});

test("isLocalBase / baseUrl：只有回环地址和 file:// 算本机模拟页", () => {
  assert.equal(page.baseUrl({}), "https://creator.douyin.com");
  assert.equal(page.baseUrl({ HIFABU_DOUYIN_BASE: "http://127.0.0.1:8099/" }), "http://127.0.0.1:8099");
  assert.equal(page.isLocalBase("http://127.0.0.1:8099"), true);
  assert.equal(page.isLocalBase("http://localhost:1"), true);
  assert.equal(page.isLocalBase("https://creator.douyin.com"), false);
  assert.equal(page.isLocalBase("https://127.0.0.1.evil.example"), false);
  assert.equal(page.isLocalBase("not a url"), false);
});

// ------------------------------------------------------------------ ACC-acct-iso-08 登录态轮询不开新标签页

test("ACC-acct-iso-08：抖音登录态轮询 30 次，标签页不增加、不导航；窗口不在返回 idle", async () => {
  const { sim, adapter } = setup();
  assert.equal(typeof adapter.loginStatus, "function");
  sim.goto("https://sim.local/login");
  const before = sim.site.log.length;
  for (let i = 0; i < 30; i++) {
    const r = await adapter.loginStatus({ accountId: "acc_poll" });
    assert.equal(r.state, "pending");
  }
  assert.equal(sim.site.opened, 0, "轮询不得新开标签页");
  assert.equal(sim.site.closed, 0, "不得关用户的窗口");
  assert.deepEqual(sim.site.log.slice(before).filter((l) => l.startsWith("goto")), [], "不得导航");

  sim.site.windowOpen = false;
  assert.equal((await adapter.loginStatus({ accountId: "acc_poll" })).state, "idle");
  assert.equal(sim.site.opened, 0);
});

test("ACC-acct-iso-08：抖音页面切到创作者中心首页后 loginStatus 返回 ok，经 finishWindowLogin 账号变「正常」", async () => {
  const { acc, sim, adapter } = setup();
  db.prepare("UPDATE account SET state='expired' WHERE id=?").run(acc);
  sim.goto("https://sim.local/login");
  assert.equal((await adapter.loginStatus({ accountId: acc })).state, "pending");
  sim.goto("https://sim.local/creator-micro/home");
  const r = await adapter.loginStatus({ accountId: acc });
  assert.equal(r.state, "ok");

  const { finishWindowLogin } = await import("../../cli/src/login-web.mjs");
  let closed = 0;
  const out = await finishWindowLogin({
    accountId: acc,
    account: { state: "expired" },
    result: r,
    deps: {
      clearSession: () => {},
      setAccountState: (id, st) => core.setAccountState?.(id, st) ?? db.prepare("UPDATE account SET state=? WHERE id=?").run(st, id),
      notifyLogin: async () => {},
      closeWindow: async () => { closed += 1; },
    },
  });
  assert.equal(out.state, "ok");
  assert.equal(out.finish, undefined);
  assert.equal(db.prepare("SELECT state FROM account WHERE id=?").get(acc).state, "ok");
  assert.equal(closed, 1);
  assert.equal(sim.site.opened, 0);
});
