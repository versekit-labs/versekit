// 抖音作品列表接进现有账号巡检和每日账本（ACC-douyin-data-01、02、03），用真实适配器和假浏览器。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { runInNewContext } from "node:vm";

const home = mkdtempSync(join(tmpdir(), "vk-douyin-quota-"));
process.env.HIFABU_HOME = home;
process.env.TZ = "America/Los_Angeles";

const { close, migrate, open } = await import("../src/index.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { createRunner } = await import("../src/runner.mjs");
const { dueAccounts, sweepAccountChecks, sweepAccountLists } = await import("../src/scheduler.mjs");
const { collectBudgetDay, getCollectBudget, getAccount, collectUsage } = await import("../src/store.mjs");
const { activeLoginAccounts } = await import("../src/update.mjs");
const { AdapterError } = await import("../src/errors.mjs");
const { validateAdapter } = await import("../src/contract.mjs");
const { createAdapter } = await import("../../adapter-douyin/src/index.mjs");
const { fakeSite, work, workPage } = await import("../../adapter-douyin/test/fixtures/work-list.mjs");

const HOUR = 3600e3;
const DAY = 24 * HOUR;
// 北京时间 12:00。用未来日期，适配器按真实时钟看的时限不会提前到。
const START = Date.UTC(2031, 2, 5, 4);
let at;
const now = () => at;

before(() => migrate());
after(() => {
  close();
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => {
  at = START;
  open().exec(`DELETE FROM post_snapshot; DELETE FROM post; DELETE FROM collect_budget;
    DELETE FROM run; DELETE FROM event; DELETE FROM publish; DELETE FROM work; DELETE FROM account;
    DELETE FROM meta WHERE key GLOB 'collect.*';`);
  open().prepare("INSERT INTO account (id, platform, handle, created_at) VALUES ('dy', 'douyin', 'dy', ?)").run(at);
});

const onePage = (extra) => workPage([work("7000000000000000001", "2031-03-04T02:00:00Z", extra)]);

function showLoginText(site, { dialog = false, visible = true } = {}) {
  const originalOpen = site.driver.openAccount;
  site.driver.openAccount = async (options) => {
    const tab = await originalOpen(options);
    const originalEval = tab.eval;
    tab.eval = async (fn, ...args) => {
      if (fn.name !== "loginShown") return originalEval(fn, ...args);
      const label = {
        innerText: "扫码登录", offsetParent: {}, children: [],
        closest: () => dialog ? {} : null,
        checkVisibility: () => visible,
      };
      return runInNewContext(`(${fn})(...args)`, {
        args, location: { pathname: "/creator-micro/content/manage" },
        document: { querySelectorAll: () => [label] },
      });
    };
    return tab;
  };
}

function setup(siteOptions = {}, runnerOptions = {}) {
  const site = fakeSite(siteOptions);
  site.evidence = join(home, "shot.png");
  const adapter = validateAdapter(createAdapter({ driver: site.driver, env: {}, now }), "adapter-douyin");
  const handlers = createCoreHandlers({ adapters: [adapter], collectClock: { now, random: () => 0, wait: async () => {} } });
  // 每次新建就是一次「发布机重启」：账本只在库里。
  const restart = () => createRunner({ handlers, now, heldLanes: () => [], ...runnerOptions });
  const sweep = () => sweepAccountLists({ now: at, random: () => 0, listPlatforms: handlers.listPlatforms });
  return { site, handlers, runner: restart(), restart, sweep };
}

const runs = (kind) => open().prepare("SELECT * FROM run WHERE kind=? ORDER BY created_at, rowid").all(kind);
const events = (type) => open().prepare("SELECT payload_json FROM event WHERE type=?").all(type).map((e) => JSON.parse(e.payload_json));
const usage = (day = "2031-03-05") => collectUsage("dy", day);

test("ACC-douyin-data-01 每日巡检自动收，不是从 Hifabu 发的作品也存进现有作品数据", async () => {
  const { site, runner, sweep } = setup({ responses: [onePage()] });
  sweep();
  assert.equal(runs("list").length, 1);
  assert.equal(await runner.tick(), 1);
  assert.equal(site.gotos.length, 1);
  const row = open().prepare(`SELECT p.external_id, p.published_at, p.publish_id, s.metrics_json
    FROM post p JOIN post_snapshot s ON s.post_id=p.id`).get();
  assert.equal(row.external_id, "7000000000000000001");
  assert.equal(row.publish_id, null);
  assert.equal(row.published_at, Date.parse("2031-03-04T02:00:00Z"));
  assert.deepEqual(JSON.parse(row.metrics_json), { play: 120, like: 12, comment: 3, share: 2, fav: 5, forward: 1 });
});

test("ACC-douyin-data-02 手动和自动同时触发只打开一次列表，页面与后台看同一份额度", async () => {
  const { site, handlers, runner, sweep } = setup({ responses: [onePage(), onePage()] });
  sweep();
  assert.equal(handlers["collect.now"]({ platform: "douyin" }).queued, 1);
  while (await runner.tick()) at += 1000;
  at += 11 * HOUR - 60e3;
  await runner.tick();

  assert.equal(site.gotos.length, 1);
  assert.equal(site.opened.length, 1);
  assert.equal(usage().listSessions, 1);
  assert.equal(usage().pages, 1);
  assert.equal(runs("list")[0].state, "canceled");
  const again = handlers["collect.now"]({ platform: "douyin" });
  assert.equal(again.queued, 0);
  assert.match(again.message, /今天已经打开过一次作品列表/);
  const [status] = handlers["collect.status"]().accounts;
  assert.deepEqual([status.budget.listSessions, status.budget.listSessionLimit, status.budget.pageLimit], [1, 1, 12]);
  assert.equal(status.budget.blocked, runs("list")[0].last_error);
});

test("ACC-douyin-data-02 发布后不另排加密点", () => {
  const { sweep } = setup();
  open().prepare("INSERT INTO work (id, title, asset_path, created_at) VALUES ('w', 'w', '/tmp/a.mp4', ?)").run(at);
  open().prepare("INSERT INTO publish (id, work_id, account_id, state, published_at, created_at, updated_at) VALUES ('p','w','dy','published',?,?,?)")
    .run(at - 6 * HOUR, at, at);
  sweep();
  assert.equal(runs("list_head").length, 0);
});

test("ACC-douyin-data-02 登录检查不占掉列表那一次，三个总会话名额仍有效", async () => {
  const { site, handlers, runner, sweep } = setup({ responses: [onePage()] });
  let checks = 0;
  handlers.check = async () => { checks++; };
  for (let i = 0; i < 3; i++) {
    sweepAccountChecks({ now: at });
    await runner.tick();
  }
  assert.equal(checks, 2, "给列表留着一个名额");
  sweep();
  await runner.tick();
  assert.equal(site.gotos.length, 1);
  assert.equal(getCollectBudget("dy", "2031-03-05").sessions, 3);
  assert.equal(dueAccounts({ now: at + 7 * HOUR }).length, 0, "列表成功就算查过登录");
});

test("ACC-douyin-data-02 打开前已记账，中途失败、重启、换入口都拿不回来", async () => {
  const { site, handlers, runner, restart, sweep } = setup({ responses: [] });
  sweep();
  const pending = runner.tick();
  await pending;
  assert.equal(site.gotos.length, 1);
  assert.deepEqual([usage().listSessions, usage().pages], [1, 1]);
  assert.equal(runs("list")[0].state, "failed", "当天不重试");
  at += HOUR;
  assert.match(handlers["collect.now"]({ platform: "douyin" }).message, /今天已经打开过/);
  await restart().tick();
  assert.equal(site.opened.length, 1);
});

test("ACC-douyin-data-02 打开页面前进程中断，账本也不返还", async () => {
  const { handlers, runner } = setup();
  let opened = 0;
  handlers.list_head = async (_run, budget) => { if (await budget.beforePage()) opened++; };
  handlers["collect.now"]({ platform: "douyin" });
  await runner.tick();
  open().exec("DELETE FROM run");
  handlers["collect.now"]({ platform: "douyin" });
  await runner.tick();
  assert.equal(opened, 1);
});

test("ACC-douyin-data-02 手动进来也翻到第 12 页为止", async () => {
  const responses = Array.from({ length: 15 }, (_, i) =>
    workPage([work(`70000000000000001${String(i).padStart(2, "0")}`, "2031-03-04T02:00:00Z")], { hasMore: true, cursor: i + 1 }));
  const { site, handlers, runner } = setup({ responses });
  handlers["collect.now"]({ platform: "douyin" });
  await runner.tick();
  assert.equal(site.served, 12);
  assert.equal(site.scrolls, 11);
  assert.equal(usage().pages, 12);
  assert.equal(open().prepare("SELECT COUNT(*) n FROM post").get().n, 12);
});

test("ACC-douyin-data-02 按北京时间跨日才有下一次", async () => {
  at = Date.UTC(2031, 2, 5, 14); // 北京 22:00
  const { site, handlers, runner, sweep } = setup({ responses: [onePage(), onePage()] });
  handlers["collect.now"]({ platform: "douyin" });
  await runner.tick();
  at = Date.UTC(2031, 2, 5, 15, 59); // 北京仍是 5 日，本机时区怎么算都不影响
  assert.equal(handlers["collect.now"]({ platform: "douyin" }).queued, 0);
  at = Date.UTC(2031, 2, 6, 1); // 北京 6 日 09:00
  sweep();
  await runner.tick();
  assert.equal(site.gotos.length, 2);
  assert.equal(usage("2031-03-06").listSessions, 1);
});

test("ACC-douyin-data-02 账号暂停、出口检查暂停、发布或登录占着浏览器时不打开列表", async () => {
  for (const [name, options, arrange] of [
    ["账号暂停", {}, () => open().prepare("UPDATE account SET paused_until=?").run(at + DAY)],
    ["出口暂停", { heldLanes: () => ["dy"] }, () => {}],
    ["登录中", { loginBusyLanes: () => ["dy"] }, () => {}],
    ["正在发布", {}, () => open().prepare(
      "INSERT INTO run (id, kind, target_type, target_id, lane, state, lease_until, created_at) VALUES ('busy','publish','publish','x','dy','running',?,?)")
      .run(at + DAY, at)],
  ]) {
    open().exec("DELETE FROM run; UPDATE account SET paused_until=NULL");
    const { site, runner, sweep } = setup({ responses: [onePage()] }, options);
    sweep();
    if (!runs("list").length) assert.equal(name, "账号暂停");
    arrange();
    await runner.tick();
    assert.equal(site.opened.length, 0, name);
    assert.equal(usage().listSessions, 0, name);
  }
});

test("ACC-douyin-data-02 没做完的登录算占用，登录成功后放开", () => {
  const account = { state: "expired" };
  const sessions = new Map([["dy", { activityAt: at, wasOk: false }]]);
  assert.deepEqual(activeLoginAccounts(sessions, () => account, at), ["dy"]);
  account.state = "ok";
  assert.deepEqual(activeLoginAccounts(sessions, () => account, at), []);
});

test("ACC-douyin-data-02 明确风控：立即停、不重试、暂停到发布机本地次日零点并留事件", async () => {
  const { site, runner, sweep } = setup({ responses: [{ status_code: 2154, status_msg: "请完成验证" }] });
  sweep();
  await runner.tick();
  assert.equal(site.served, 1);
  assert.equal(runs("list")[0].state, "failed");
  const account = getAccount("dy");
  assert.equal(account.paused_until, new Date(2031, 2, 5).getTime(), "本机（洛杉矶）3 月 4 日 20:00 的次日零点");
  assert.equal(account.state, "ok");
  const [failed] = events("run.failed");
  assert.equal(failed.platform_error, "douyin_risk_control");
  assert.match(failed.error, /手动过一下验证/);
  assert.ok(failed.evidence.screenshot);
});

test("ACC-douyin-data-02 普通业务错误只留错误码和事件，不算登录失效，已收数据保留", async () => {
  const { site, runner, sweep } = setup({ responses: [
    workPage([work("7000000000000000001", "2031-03-04T02:00:00Z")], { hasMore: true }), { status_code: 2053, status_msg: "系统繁忙" }] });
  sweep();
  await runner.tick();
  assert.equal(site.served, 2);
  assert.equal(open().prepare("SELECT COUNT(*) n FROM post").get().n, 1);
  assert.equal(getAccount("dy").state, "ok");
  assert.equal(getAccount("dy").paused_until, null);
  assert.equal(runs("list")[0].state, "done");
  assert.equal(events("run.failed").length, 0);
  assert.equal(events("account.expired").length, 0);
  assert.equal(events("collect.list_rejected")[0].platform_error, "douyin_work_list_2053");
});

test("ACC-douyin-data-02 可见登录弹层才把作品管理页判为退出登录", async () => {
  const { site, runner, sweep } = setup();
  showLoginText(site, { dialog: true });
  sweep();
  await runner.tick();
  assert.equal(getAccount("dy").state, "expired");
  assert.equal(events("account.expired").length, 1);
});

test("ACC-douyin-data-02 作品标题「扫码登录」照常入库，账号保持正常", async () => {
  const { site, runner, sweep } = setup({ responses: [onePage({ item_title: "扫码登录" })] });
  showLoginText(site);
  sweep();
  await runner.tick();
  assert.equal(getAccount("dy").state, "ok");
  assert.equal(events("account.expired").length, 0);
  assert.equal(open().prepare("SELECT title FROM post").get()?.title, "扫码登录");
});

test("ACC-douyin-data-02 隐藏的登录弹层不会中止成功的列表", async () => {
  const { site, runner, sweep } = setup({ responses: [onePage()] });
  showLoginText(site, { dialog: true, visible: false });
  sweep();
  await runner.tick();
  assert.equal(getAccount("dy").state, "ok");
  assert.equal(events("account.expired").length, 0);
  assert.equal(open().prepare("SELECT count(*) AS count FROM post").get().count, 1);
});

test("ACC-douyin-data-02 只有业务码 8、没有文字时按普通业务错误处理，不标登录失效", async () => {
  const { runner, sweep } = setup({ responses: [{ status_code: 8 }] });
  sweep();
  await runner.tick();
  assert.equal(getAccount("dy").state, "ok");
  assert.equal(events("account.expired").length, 0);
  assert.equal(events("collect.list_rejected")[0].platform_error, "douyin_work_list_8");
});

/** 在指定时机让账号进入登录中：open = 领取后、开浏览器时；goto 前 = 记账后、请求发出前。 */
function loginStartsDuring(stage) {
  const busy = new Set();
  const when = { stage };
  // 让出时假浏览器仍会消费一条回放，所以备两条。
  const ctx = setup({ responses: [onePage(), onePage()] }, { loginBusyLanes: () => [...busy] });
  const open = ctx.site.driver.openAccount;
  ctx.site.driver.openAccount = async (options) => {
    const tab = await open(options);
    if (when.stage === "open") busy.add("dy");
    return {
      ...tab,
      async collectJson(...args) {
        if (when.stage === "observe") busy.add("dy");
        return tab.collectJson(...args);
      },
    };
  };
  return { ...ctx, busy, when };
}

test("ACC-douyin-data-02 领取之后才开始登录：让出，不发请求、不占列表机会，登录完再跑", async () => {
  for (const stage of ["claim", "open", "observe"]) {
    open().exec("DELETE FROM run; DELETE FROM collect_budget; DELETE FROM post_snapshot; DELETE FROM post; DELETE FROM meta WHERE key GLOB 'collect.*'");
    at = START;
    const { site, handlers, runner, busy, when, sweep } = loginStartsDuring(stage);
    if (stage === "claim") {
      const list = handlers.list;
      handlers.list = (run, budget) => { if (when.stage) busy.add("dy"); return list(run, budget); };
    }
    sweep();
    await runner.tick();
    assert.equal(site.gotos.length, 0, stage);
    assert.equal(site.opened.length, stage === "claim" ? 0 : 1, stage);
    assert.deepEqual(usage(), { sessions: 0, pages: 0, listSessions: 0 }, stage);
    const [run] = runs("list");
    assert.deepEqual([run.state, run.attempts, run.run_after], ["queued", 0, at + 60e3], stage);
    assert.equal(events("run.failed").length, 0, stage);

    busy.clear();
    when.stage = null;
    at += 60e3;
    await runner.tick();
    assert.equal(site.gotos.length, 1, stage);
    assert.equal(usage().listSessions, 1, stage);
  }
});

test("ACC-douyin-data-02 翻页途中开始登录：停在已收的页，不再发请求，这次机会算用掉", async () => {
  const busy = new Set();
  const { site, runner, sweep } = setup({ responses: [
    workPage([work("7000000000000000001", "2031-03-04T02:00:00Z")], { hasMore: true }), onePage()] }, { loginBusyLanes: () => [...busy] });
  const open_ = site.driver.openAccount;
  site.driver.openAccount = async (options) => {
    const tab = await open_(options);
    return { ...tab, async collectJson(...args) { const found = await tab.collectJson(...args); busy.add("dy"); return found; } };
  };
  sweep();
  await runner.tick();
  assert.equal(site.served, 1);
  assert.equal(runs("list")[0].state, "done");
  assert.deepEqual([usage().pages, usage().listSessions], [1, 1]);
});

test("ACC-douyin-data-02 登录占用不挡发布，其他账号照常采集", async () => {
  open().prepare("INSERT INTO account (id, platform, handle, created_at) VALUES ('other', 'douyin', 'other', ?)").run(at);
  const { site, handlers, runner, sweep } = setup({ responses: [onePage()] }, { loginBusyLanes: () => ["dy"] });
  let published = 0;
  handlers.publish = async () => { published++; };
  open().prepare("INSERT INTO run (id, kind, target_type, target_id, lane, priority, created_at) VALUES ('pub','publish','publish','x','dy',100,?)").run(at);
  sweep();
  while (await runner.tick()) ;
  assert.equal(published, 1);
  assert.deepEqual(site.opened.map((options) => options.accountId), ["other"]);
});

test("ACC-douyin-data-02 被平台拒绝的一轮不更新采集时间，也不算查过登录", async () => {
  for (const pages of [0, 1]) {
    open().exec("DELETE FROM run; DELETE FROM collect_budget; DELETE FROM meta WHERE key GLOB 'collect.*'");
    const first = workPage([work("7000000000000000001", "2031-03-04T02:00:00Z")], { hasMore: true });
    const { runner, sweep } = setup({ responses: [...(pages ? [first] : []), { status_code: 2053 }] });
    sweep();
    await runner.tick();
    assert.equal(runs("list")[0].state, "done");
    assert.ok(runs("list")[0].last_error);
    const account = getAccount("dy");
    assert.equal(account.last_collected_at, null);
    assert.equal(account.last_checked_at, null);
    assert.equal(dueAccounts({ now: at }).length, 1);
  }
});

test("ACC-douyin-data-02 风控、登录失效、网络、解析和存储错误不走业务拒绝", async () => {
  for (const [name, options] of [
    ["风控", { responses: [{ status_code: 2154, status_msg: "请完成验证" }] }],
    ["登录", { responses: [{ status_code: 9, status_msg: "请先登录" }] }],
    ["网络", { responses: [{ httpStatus: 500, body: null }] }],
    ["解析", { responses: [{ status_code: 0, aweme_list: "x" }] }],
    ["存储", { responses: [onePage()] }],
  ]) {
    open().exec("DELETE FROM run; DELETE FROM event; DELETE FROM collect_budget; DELETE FROM meta WHERE key GLOB 'collect.*'; UPDATE account SET state='ok', paused_until=NULL");
    if (name === "存储") open().exec("CREATE TRIGGER fail_post BEFORE INSERT ON post BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    try {
      const { runner, sweep } = setup(options);
      sweep();
      await runner.tick();
    } finally {
      open().exec("DROP TRIGGER IF EXISTS fail_post");
    }
    assert.equal(events("collect.list_rejected").length, 0, name);
    assert.equal(runs("list")[0].state, "failed", name);
  }
});

test("ACC-douyin-data-02 其他平台带同样标记的错误仍按原规则失败", async () => {
  open().prepare("INSERT INTO account (id, platform, handle, created_at) VALUES ('xhs', 'xiaohongshu', 'xhs', ?)").run(at);
  const { handlers, runner } = setup();
  handlers.list = async () => {
    throw Object.assign(new AdapterError("platform_reject", "x"), { quiet: true, platformCode: "douyin_work_list_2053" });
  };
  open().prepare("INSERT INTO run (id, kind, target_type, target_id, lane, run_after, created_at) VALUES ('x','list','collect_daily','x','xhs',?,?)").run(at, at);
  await runner.tick();
  assert.equal(runs("list")[0].state, "failed");
  assert.equal(events("run.failed").length, 1);
  assert.equal(events("collect.list_rejected").length, 0);
});

test("ACC-douyin-data-02 登录开始的同时 YouTube 授权失败：错误原样保留，不退额度", async () => {
  open().prepare("INSERT INTO account (id, platform, handle, created_at) VALUES ('yt', 'youtube', 'yt', ?)").run(at);
  const busy = new Set();
  const handlers = createCoreHandlers({
    adapters: [{ platform: "youtube", collect: "none", list: "api", adapter: { list: async () => {
      // 续期令牌发生在第一次 beforePage 之前。
      busy.add("yt");
      throw new AdapterError("auth", "YouTube 授权失效了");
    } } }],
    collectClock: { now, random: () => 0, wait: async () => {} },
  });
  const runner = createRunner({ handlers, now, heldLanes: () => [], loginBusyLanes: () => [...busy] });
  sweepAccountLists({ now: at, random: () => 0, listPlatforms: handlers.listPlatforms });
  open().prepare("UPDATE run SET run_after=?").run(at);
  await runner.tick();
  const [run] = runs("list");
  assert.deepEqual([run.state, run.last_error], ["failed", "YouTube 授权失效了"]);
  assert.equal(getAccount("yt").state, "expired");
  assert.equal(events("account.expired").length, 1);
  assert.equal(events("run.failed")[0].error_code, "auth");
  const budget = getCollectBudget("yt", collectBudgetDay("youtube", at));
  assert.equal(budget.sessions, 1);
  assert.ok(budget.pages > 0, "预占的页数不因登录而退回");
});

test("ACC-douyin-data-03 抖音进作品表和按天合计，没给的指标留空", async () => {
  const { handlers, runner, sweep } = setup({ responses: [onePage()] });
  sweep();
  await runner.tick();
  const [row] = handlers["stats.posts"]({}).rows;
  assert.equal(row.platform, "douyin");
  assert.equal(row.latest.metrics.play, 120);
  for (const key of ["fans_delta", "finish_rate", "exit_2s_rate"]) assert.equal(Object.hasOwn(row.latest.metrics, key), false);
  assert.equal(handlers["stats.daily"]({ metric: "play" }).accounts[0].platform, "douyin");
  assert.ok(handlers["collect.status"]().accounts[0].backfill, "有回填状态，数据页就不说没接上");
});
