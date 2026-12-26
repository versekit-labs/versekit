// The daemon is the only writer, so its contract is worth pinning: wrong verb ≠ missing route,
// bad args are 400 not 500, and the unix socket behaves exactly like the loopback port.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { request } from "node:http";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { doctorReport, readNetworkDoctor } from "../src/doctor.mjs";
import { createCoreHandlers } from "../src/handlers.mjs";
import { readSystemProxy } from "../src/system-proxy.mjs";
import { proxyFor } from "../../adapter-youtube/src/proxy.mjs";
import { Writable } from "node:stream";

const HOME = mkdtempSync(join(tmpdir(), "vk-daemon-"));
process.env.HIFABU_HOME = HOME;

const core = await import("../src/index.mjs");
const { startDaemon, coerceArgs, createDispatcher, canClaimInternationalPublish, DOCTOR_NETWORK_IPC, DOCTOR_ADDRESSES_IPC } = await import("../src/daemon.mjs");
const { findCommand } = await import("../src/commands.mjs");

let daemon;
let base;

const unix = (method, path, body, socketPath = daemon.socketPath) =>
  new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = request(
      {
        socketPath,
        path,
        method,
        headers: payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {},
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });

before(async () => {
  core.migrate();
  const db = core.open();
  db.prepare("INSERT INTO account (id, platform, handle, created_at) VALUES ('a1','tiktok','@x',1)").run();
  db.prepare("INSERT INTO work (id, title, asset_path, created_at) VALUES ('w1','t','/tmp/a.mp4',1)").run();
  db.prepare("INSERT INTO publish (id, work_id, account_id, state, created_at, updated_at) VALUES ('p1','w1','a1','failed',1,1)").run();

  daemon = await startDaemon({
    runQueue: false,
    port: 0,
    socketPath: join(HOME, "vk.sock"),
    handlers: {
      now: () => ({ accounts: { total: 1 }, queue: { queued: 0, running: 0, failed: 0 } }),
      "publish.retry": ({ publishId }) => ({ publishId, state: "queued" }),
      "stats.works": ({ range }) => ({ range, rows: [] }),
    },
  });
  base = `http://127.0.0.1:${daemon.port}`;
});

after(async () => {
  await daemon?.close();
});

test("GET /api/now returns the handler's shape", async () => {
  const res = await fetch(`${base}/api/now`);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.accounts.total, 1);
});

test("an unknown path is 404, a known path with the wrong verb is 405", async () => {
  assert.equal((await fetch(`${base}/api/nope`)).status, 404);
  assert.equal((await fetch(`${base}/api/now`, { method: "POST" })).status, 405);
});

test("bad args are a 400 with a readable reason, not a 500", async () => {
  const res = await fetch(`${base}/api/publishes/p1/retry`, { method: "POST", body: JSON.stringify({ publishId: "x" }) });
  // parseArgs merges path params, so this one succeeds; use an unknown field to provoke a rejection
  assert.equal(res.status, 200);
  const bad = await fetch(`${base}/api/stats/works?range=7d&nope=1`);
  assert.equal(bad.status, 400);
  const body = await bad.json();
  assert.match(body.error.message, /nope/);
});

test("query strings reach the handler as declared types", async () => {
  const res = await fetch(`${base}/api/stats/works?range=7d`);
  const body = await res.json();
  assert.equal(body.range, "7d");
});

test("a command with no handler is 501, not a silent 200", async () => {
  const res = await fetch(`${base}/api/doctor`);
  assert.equal(res.status, 501);
  assert.equal((await res.json()).error.code, "not_implemented");
});

test("the unix socket serves the same dispatcher as loopback", async () => {
  const viaSocket = await unix("GET", "/api/now");
  assert.equal(viaSocket.status, 200);
  assert.equal(viaSocket.body.accounts.total, 1);
});

test("a mutating command over the socket is audited", async () => {
  const before = core.open().prepare("SELECT COUNT(*) n FROM command_audit WHERE name='publish.retry'").get().n;
  const res = await unix("POST", "/api/publishes/p1/retry", {});
  assert.equal(res.status, 200);
  assert.equal(res.body.state, "queued");
  const rows = core.open().prepare("SELECT * FROM command_audit WHERE name='publish.retry' ORDER BY created_at").all();
  assert.equal(rows.length, before + 1);
  assert.equal(rows[0].result, "ok");
  assert.equal(rows[0].origin, "cli");
});

test("coerceArgs only converts types the command declares", () => {
  const collect = findCommand("collect.now");
  assert.deepEqual(coerceArgs(collect, { publishId: "p1" }), { publishId: "p1" });
  const create = findCommand("publish.create");
  const out = coerceArgs(create, { to: "tiktok,bilibili", dryRun: "false", schedule: "1700000000000" });
  assert.deepEqual(out.to, ["tiktok", "bilibili"]);
  assert.equal(out.dryRun, false);
  assert.equal(out.schedule, 1700000000000);
});

// ---------------------------------------------------------------- 静态页与资产上传

test("本地控制台首页就是今天的待办，静态资源带了正确类型", async () => {
  // v2 外壳（#148）：`/` 进今天页。旧的九页在 #148 之后不再有页面，首页也不能再指向它们，
  // 否则导航一定会漂回旧 UI。
  const index = await fetch(`${base}/`);
  assert.equal(index.status, 200);
  assert.match(index.headers.get("content-type"), /text\/html/);
  const html = await index.text();
  assert.match(html, /<title>今天 · Hifabu<\/title>/);
  assert.match(html, /class="brand"><i><\/i>Hifabu<\/div>/);
  assert.match(html, /data-page="today"/, "首页必须是今天页");

  const css = await fetch(`${base}/app.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get("content-type"), /text\/css/);

  const js = await fetch(`${base}/shell.js`);
  assert.equal(js.status, 200);
  assert.match(js.headers.get("content-type"), /javascript/);
  const shell = await (await fetch(`${base}/shell.js`)).text();
  for (const href of ["/today", "/works", "/data", "/system"]) {
    assert.match(shell, new RegExp(`href: "${href}"`), `共享导航必须指向 ${href}`);
  }
});

test("ACC-v3-fid-01 app.css 里没有 v1 旧样式，实测值与设计稿一致", async () => {
  const css = await (await fetch(`${base}/app.css`)).text();
  const rule = (sel) => {
    const at = css.indexOf(`\n${sel}{`);
    return at < 0 ? "" : css.slice(at + sel.length + 2, css.indexOf("}", at));
  };
  // 旧外壳的类名一个都不能剩
  for (const old of [".shell{", ".sidebar{", ".nav a{", ".local{", ".pagehead{", "--ground:", "--amber:", "--navy:", "aside :focus-visible"]) {
    assert.ok(!css.includes(old), `v1 的 ${old} 还在 app.css 里`);
  }
  assert.match(rule("body"), /background:var\(--bg\)/);
  assert.match(css, /--bg:#fafaf8/, "页面底色 #fafaf8");
  assert.match(rule("body"), /-webkit-font-smoothing:antialiased/);
  assert.match(rule("body"), /font-variant-numeric:tabular-nums/);
  assert.match(rule("button,input,select,textarea"), /font:inherit/, "按钮、输入框、下拉框继承正文字体");
  assert.match(rule(":focus-visible"), /outline:2px solid var\(--ink\);outline-offset:2px/, "焦点环 2px 墨色、偏移 2px");
  assert.match(rule("::selection"), /background:var\(--mark\)/);
  assert.match(css, /--mark:#ffd84a/, "选中色 #ffd84a");
  assert.match(css, /\.app \.nv\{[^}]*height:34px/, "导航项高 34px");
  assert.ok(!/\.nav a\{[^}]*min-height/.test(css), "没有别的规则把导航项撑高");
});

test("ACC-v3-fid-03/04/05/06 封面、侧栏按平台、墨色主按钮、发布时间：页面脚本里的口径", async () => {
  const get = async (p) => (await fetch(`${base}${p}`)).text();
  const [panel, today, works, work, system, shell, css] = await Promise.all(["/panel.js", "/today", "/works", "/work", "/system", "/shell.js", "/app.css"].map(get));
  // 封面：作品、今天、成片步骤走 cover()，页面里不再直接写占位图。
  for (const [name, src] of [["today", today], ["works", works]]) {
    assert.match(src, /cover\(/, `${name} 要用真实封面`);
    assert.doesNotMatch(src, /<img class="cv" src="\$\{BLANK\}"/, `${name} 不能再直接写占位图`);
  }
  assert.match(works, /cover\(w\.coverVersionId/);
  assert.match(panel, /data-cover=/);
  assert.match(panel, /cover\(\(c\.versions\?\.find\(\(v\) => v\.cover\) \?\? c\.versions\?\.\[0\]\)\?\.id, 44, 44\)/, "成片列表优先用有入库封面的那个语言版本");
  // 一屏至多一个墨色主按钮：今天和作品详情里只有「现在发这 N 条」是 pri
  const inkOn = (src) => [...src.matchAll(/class="btn pri[^"]*"[^>]*>([^<]*)/g)].map((m) => m[1]);
  assert.deepEqual(inkOn(today), [], "今天页自己不画墨色按钮");
  assert.deepEqual(inkOn(work), [], "作品详情页自己不画墨色按钮");
  // 面板有两个状态、各一个墨色：看的时候是「现在发这 N 条」，改内容的时候是「保存改动」（两者不同屏出现）。
  // 第三个是选时间小窗自己的确认键（日历和确认共用，ACC-user-time-02）。
  assert.equal(inkOn(panel).filter((t) => t !== "${save}").length, 2, "成片面板每个状态只有一个墨色");
  assert.equal(inkOn(panel).length, 3);
  assert.ok(inkOn(panel).some((t) => /nowText|^现在发/.test(t)));
  assert.doesNotMatch(panel, /预约发<\/button>|data-ed="mode"/, "底栏不再有预约发 | 现在发开关（ACC-confirm-fb-07）");
  assert.match(panel, /按时间发<\/button>/);
  assert.match(panel, /data-ed="save"/);
  // 系统页：墨色出现在「这一步要你做的事」上（要重新登录的主按钮、展开的接入账号、短信的发验证码和登录、窗口登录的我登录好了、官方授权、填凭证、接中转）。
  const sysInk = [...system.matchAll(/"([^"]{1,12})", "btn pri"/g)].map((m) => m[1]).sort();
  // 通知分段的每个步骤和「登录 Hifabu」各有自己的主按钮。平台登录需要操作时，Hifabu 登录按钮改用描边。
  // 「这台发布机」每条提示一个主按钮（ACC-layout-08）。
  const publisherInk = ["现在更新", "现在再收一次", "重新登录 Hifabu", "再试一次", "再试一次", "安装", "重新下载"];
  // 样本审核的主按钮是「发送」，「不发」保持为次操作。
  assert.deepEqual(sysInk, ["保存", "发验证码", "登录", "接入", "接入账号", "接飞书", "接飞书", "恢复飞书", "扫码接上", "去飞书里开通", "再发一张试试", "登录 Hifabu", "发送", ...publisherInk].sort());
  assert.match(system, /B\(`data-done="\$\{id\}"`, WINDOW_DONE, "btn pri"/);
  assert.deepEqual(inkOn(system).sort(), ["去飞书里开通", "打开 ${esc(platform)} 授权页"].sort());
  assert.match(system, /B\(`data-login="\$\{esc\(a\.id\)\}"`, label, "btn pri"/, "ACC-layout-07：要重新登录的主按钮用墨色");
  assert.doesNotMatch(system, /data-retry=/, "平台稿重试在今天和作品详情");
  // 已发布的行，时间列是发布时间；竖版成片视频框 360px
  assert.match(panel, /isPub && p\.publishedAt != null \? p\.publishedAt : planAt\(p\)/);
  assert.match(panel, /videoHeight > v\.videoWidth/);
  assert.match(css, /\.cp\.vert video[^{]*\{[^}]*height:360px/);
  // 侧栏（ACC-layout-09）：不跨平台相加限额、正常不标状态、三种情况可点直达系统页；摘要不折行
  assert.doesNotMatch(shell, /reduce\(\(n, a\) => n \+ \(a\.quota/);
  assert.doesNotMatch(shell, /今天还能发|个账号登录正常|发布机在线/);
  assert.match(shell, /个账号要重新登录/);
  assert.match(shell, /位置变了，暂停发布/);
  assert.match(shell, /有新版本/);
  assert.match(css, /\.health \.nw\{white-space:nowrap/);
});

test("旧单页已下线：index.html / app.js / style.css 不再提供", async () => {
  for (const path of ["/index.html", "/app.js", "/style.css"]) {
    assert.equal((await fetch(`${base}${path}`)).status, 404, `${path} 应该已删除`);
  }
});

test("v2 四个页面都能打开，侧栏四项顺序与设计稿一致，没做的页面说「还没做」", async () => {
  const PAGES = [
    ["/today", "today"],
    ["/works", "works"],
    ["/work", "works"],
    ["/data", "data"],
    ["/system", "system"],
  ];
  for (const [path, page] of PAGES) {
    const res = await fetch(`${base}${path}`);
    assert.equal(res.status, 200, `${path} 必须返回页面，不能 404（ACC-v2-web-01）`);
    const html = await res.text();
    assert.match(html, /src="\/api\.js"/, `${path} 必须由 api.js 拉真实数据`);
    assert.match(html, /src="\/shell\.js"/, `${path} 必须用同一个外壳`);
    assert.doesNotMatch(html, /src=["'][^"']*store\.js/, `${path} 不能引用原型 store.js 的假数据`);
    assert.match(html, new RegExp(`data-page="${page}"`), `${path} 的 data-page 应该是 ${page}`);
    assert.doesNotMatch(html, /演示数据|露营小记/, `${path} 不能带原型的演示数据`);

    // 导航：正好四项，顺序 today → works → data → system，且只有一个当前页。
    const nav = html.match(/<nav class="nav"[\s\S]*?<\/nav>/)?.[0] ?? "";
    const items = [...nav.matchAll(/href="([a-z0-9-]+\.html)"/g)].map((m) => m[1]);
    assert.deepEqual(items, ["today.html", "works.html", "data.html", "system.html"], `${path} 的侧栏顺序不对`);
    assert.equal((nav.match(/aria-current="page"/g) ?? []).length, 1, `${path} 的当前页标记必须正好一处`);
  }

  // 数据页（ACC-v3-fid-02、ACC-bi-03/04）已做完：不再是占位，读真实的 stats.works 和 stats.daily，合计行 / 按天大图 / 作品表都在页面里。
  const dataPage = await (await fetch(`${base}/data`)).text();
  assert.doesNotMatch(dataPage, /这一页还没做|vk stats --since/, "/data 不能再是写给开发者的占位面板");
  assert.match(dataPage, /VK\.stats\(\)/, "/data 要读 stats.works");
  assert.match(dataPage, /VK\.statsDaily\(/, "/data 要读 stats.daily");
  assert.match(dataPage, /各平台合计/);
  assert.match(dataPage, /发布后 14 天/);
  assert.doesNotMatch(dataPage, /最好的一条|这段时间值得说的/, "旧的最好最差卡和「值得说的」已去掉");
  // 系统页（#208）已经做成真的：不再有「还没做」，也不带原型演示数据与旧流程入口卡片。
  const system = await (await fetch(`${base}/system`)).text();
  assert.doesNotMatch(system, /这一页还没做|现在还能用的旧流程|演示数据/, "/system 不能再说「还没做」");

  // 设计闸门按设计稿文件名取页面：两个名字都要能打开。
  for (const path of ["/today.html", "/works.html", "/work.html", "/data.html", "/system.html"]) {
    assert.equal((await fetch(`${base}${path}`)).status, 200, `${path} 应该能打开`);
  }
});

test("所有导航目标都存在，页面之间没有死链", async () => {
  const shell = await (await fetch(`${base}/shell.js`)).text();
  const hrefs = [...shell.matchAll(/href:\s*"([^"]+)"/g)].map((m) => m[1]).filter((h) => h.startsWith("/"));
  assert.equal(hrefs.length, 4, "v2 外壳只有四个页面");
  for (const href of new Set(hrefs)) {
    const res = await fetch(`${base}${href}`);
    assert.equal(res.status, 200, `导航 ${href} 必须是可打开的页面`);
    assert.doesNotMatch(await res.text(), /404/, `${href} 不能是 404 页`);
  }
});

test("静态目录之外的文件一律 404（不许用 .. 读仓库）", async () => {
  assert.equal((await fetch(`${base}/../package.json`)).status, 404);
  assert.equal((await fetch(`${base}/%2e%2e/package.json`)).status, 404);
  assert.equal((await fetch(`${base}/nope.html`)).status, 404);
});

test("应用外壳：系统页与 api.js 由守护进程托管，数据只从 /api 来", async () => {
  const page = await fetch(`${base}/system`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /text\/html/);
  const html = await page.text();
  assert.match(html, /src="\/api\.js"/, "系统页必须由 api.js 拉真实快照");
  assert.doesNotMatch(html, /src=["'][^"']*store\.js/, "不能引用原型 store.js 的假数据");

  const api = await fetch(`${base}/api.js`);
  assert.equal(api.status, 200);
  assert.match(api.headers.get("content-type"), /javascript/);
  assert.match(await api.text(), /\/api\/bootstrap/, "api.js 必须真的拉 /api/bootstrap");

  // 日常页面也要接同一个外壳：今天页加载 api.js 与 shell.js，导航只有一份来源。
  const index = await fetch(`${base}/today`);
  const indexHtml = await index.text();
  assert.match(indexHtml, /src="\/api\.js"/);
  assert.match(indexHtml, /src="\/shell\.js"/);
  assert.match(indexHtml, /data-page="today"/);
  assert.match(indexHtml, /\/api\/today|VK\.today/, "今天页必须读 /api/today");
});

test("旧地址不 404：/accounts/add、/groups 跳到系统页对应位置（ACC-v2-sys-07）", async () => {
  const MOVED = { "/accounts/add": "/system#add", "/add.html": "/system#add", "/groups": "/system#groups", "/groups.html": "/system#groups" };
  for (const [path, to] of Object.entries(MOVED)) {
    const res = await fetch(`${base}${path}`, { redirect: "manual" });
    assert.equal(res.status, 302, `${path} 应该跳转而不是 404`);
    assert.equal(res.headers.get("location"), to);
  }
  // 查询串带过去：/accounts/add?platform=bilibili 还能预选平台。
  const q = await fetch(`${base}/accounts/add?platform=bilibili`, { redirect: "manual" });
  assert.equal(q.headers.get("location"), "/system?platform=bilibili#add");
  // 跟着跳转落在系统页，由 api.js 拉真实数据；接入账号、账号组都在这一页里。
  const system = await fetch(`${base}/accounts/add`);
  assert.equal(system.status, 200);
  const html = await system.text();
  assert.match(html, /data-page="system"/);
  assert.match(html, /id="addrow"|addrow/, "系统页要有「接入账号」");
  assert.doesNotMatch(html, /data-ngsave/, "ACC-layout-07：账号组表格已移除，新建账号组在侧栏切换菜单里");
  const shellJs = await (await fetch(`${base}/shell.js`)).text();
  assert.match(shellJs, /data-group-add/, "侧栏切换菜单支持新建账号组");
  assert.match(html, /\/api\/accounts/, "账号从 /api 来");
  assert.doesNotMatch(html, /src=["'][^"']*store\.js/, "不能引用原型 store.js 的假数据");

  // ACC-problems-01：旧发布台和任务页统一跳到今天。
  const GONE = { "/publish": "/today", "/publish.html": "/today", "/runs": "/today", "/runs.html": "/today", "/tasks": "/today" };
  for (const [path, to] of Object.entries(GONE)) {
    const res = await fetch(`${base}${path}`, { redirect: "manual" });
    assert.equal(res.status, 302, `${path} 应该跳转而不是 404`);
    assert.equal(res.headers.get("location"), to);
  }

  // /accounts 不再返回旧账号墙：它落到系统页（账号管理并入系统）。旧页面文件本身已经删除。
  const accounts = await fetch(`${base}/accounts`);
  assert.equal(accounts.status, 200);
  const accountsHtml = await accounts.text();
  assert.match(accountsHtml, /data-page="system"/, "/accounts 应该落到系统页");
  assert.doesNotMatch(accountsHtml, /id="slots"|id="detail"/, "旧的账号墙已经不存在了");

  // 删掉的四个页面：旧 URL 与旧文件名都不再提供（不是 200 的旧页面）。
  for (const path of ["/account-wall.html", "/overview", "/overview.html", "/matrix", "/matrix.html", "/calendar", "/calendar.html"]) {
    const res = await fetch(`${base}${path}`);
    assert.equal(res.status, 404, `${path} 应该已经删除`);
  }

  // 发布计划按 PRD 不再单独成页：/plan 进今天页看「接下来要发」。
  const plan = await fetch(`${base}/plan`);
  assert.equal(plan.status, 200);
  assert.match(await plan.text(), /data-page="today"/, "/plan 应该落到今天页");
});

test("资产上传落到 state/assets，文件名被清洗，内容是原样", async () => {
  const res = await fetch(`${base}/api/assets`, {
    method: "POST",
    headers: { "x-vk-filename": encodeURIComponent("../我的 视频.mp4"), "content-type": "application/octet-stream" },
    body: Buffer.from("video-bytes"),
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(dirname(body.path), join(core.paths().state, "assets"));
  assert.ok(!body.path.includes(".."), "文件名里的 .. 必须被清掉");
  assert.ok(existsSync(body.path));
  assert.equal(readFileSync(body.path, "utf8"), "video-bytes");
});

test("空文件上传会被拒绝，而不是留下一个 0 字节素材", async () => {
  const res = await fetch(`${base}/api/assets`, { method: "POST", headers: { "x-vk-filename": "empty.mp4" }, body: Buffer.alloc(0) });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, "empty_asset");
});

// ---------------------------------------------------------------- /media（今天页看片）

function addVersion(id, assetPath, language = id) {
  const db = core.open();
  if (!db.prepare("SELECT 1 FROM cut WHERE id = 'cut_media'").get()) {
    db.prepare("INSERT INTO cut (id, work_id, title, position, created_at) VALUES ('cut_media','w1','长片',0,1)").run();
  }
  db.prepare(
    "INSERT INTO cut_version (id, cut_id, language, asset_path, created_at) VALUES (?, 'cut_media', ?, ?, 1)",
  ).run(id, language, assetPath);
}

/** 走 dispatcher 本身：访问控制与路由都在它里面，不需要真占一个端口。 */
function fakeDispatch() {
  const out = { status: 0, headers: {}, body: "" };
  const res = new Writable({
    write(chunk, _enc, cb) {
      out.body += chunk.toString("utf8");
      cb();
    },
  });
  res.writeHead = (status, headers) => {
    out.status = status;
    out.headers = headers ?? {};
  };
  return { res, out };
}

const dispatchOnce = async (req) => {
  const { res, out } = fakeDispatch();
  const finished = new Promise((resolve) => res.on("finish", resolve));
  await createDispatcher({ handlers: {} })(req, res);
  await finished;
  return out;
};

test("ACC-v2-web-02 /media 按 versionId 交素材：正常、Range、HEAD", async () => {
  const file = join(HOME, "clip.mp4");
  const bytes = Buffer.from("0123456789abcdef");
  writeFileSync(file, bytes);
  addVersion("ver_media_ok", file);

  const full = await fetch(`${base}/media/ver_media_ok`);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("content-type"), "video/mp4");
  assert.equal(full.headers.get("accept-ranges"), "bytes");
  assert.equal(full.headers.get("cache-control"), "no-store");
  assert.equal(await full.text(), bytes.toString("utf8"));

  const ranged = await fetch(`${base}/media/ver_media_ok`, { headers: { range: "bytes=0-3" } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get("content-range"), `bytes 0-3/${bytes.length}`);
  assert.equal(await ranged.text(), "0123");

  const tail = await fetch(`${base}/media/ver_media_ok`, { headers: { range: "bytes=-4" } });
  assert.equal(tail.status, 206);
  assert.equal(await tail.text(), "cdef");

  const unsatisfiable = await fetch(`${base}/media/ver_media_ok`, { headers: { range: "bytes=999-1000" } });
  assert.equal(unsatisfiable.status, 416);
  assert.equal(unsatisfiable.headers.get("content-range"), `bytes */${bytes.length}`);

  const head = await fetch(`${base}/media/ver_media_ok`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});

test("/media 只认库里的版本：未知 id、穿越、文件不在、类型不支持都不给文件", async () => {
  const file = join(HOME, "clip.mp4");
  if (!existsSync(file)) writeFileSync(file, "0123456789abcdef");

  // 未知版本
  const unknown = await fetch(`${base}/media/ver_nope`);
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).error.code, "not_found");

  // 穿越：URL 里的路径片段只会被当成一个 id 去查库，不会被当路径用。
  for (const path of ["/media/..%2F..%2Fpackage.json", "/media/%2e%2e%2f%2e%2e%2fetc%2fpasswd"]) {
    const res = await fetch(`${base}${path}`);
    assert.equal(res.status, 404, `${path} 不能拿到文件`);
    const text = await res.text();
    assert.doesNotMatch(text, /root:/, "不能把系统文件发出去");
    assert.doesNotMatch(text, /"name":\s*"hifabu"/, "不能把仓库文件发出去");
  }

  // 库里有这一行，但文件已经不在：说人话，不静默。
  addVersion("ver_media_gone", join(HOME, "moved-away.mp4"));
  const gone = await fetch(`${base}/media/ver_media_gone`);
  assert.equal(gone.status, 404);
  assert.equal((await gone.json()).error.code, "media_missing");

  // 类型不在白名单（不是视频也不是图片）：不给下载。
  const txt = join(HOME, "notes.txt");
  writeFileSync(txt, "secret");
  addVersion("ver_media_txt", txt);
  const unsupported = await fetch(`${base}/media/ver_media_txt`);
  assert.equal(unsupported.status, 415);
  assert.equal((await unsupported.json()).error.code, "media_unsupported");
});

test("/media 的访问控制和 /api 一样：非本机请求拿不到任何字节", async () => {
  const file = join(HOME, "clip.mp4");
  if (!existsSync(file)) writeFileSync(file, "0123456789abcdef");
  if (!core.open().prepare("SELECT 1 FROM cut_version WHERE id = 'ver_media_ok'").get()) addVersion("ver_media_ok", file);

  const remote = await dispatchOnce({ method: "GET", url: "/media/ver_media_ok", headers: {}, socket: { remoteAddress: "192.168.1.7" } });
  assert.equal(remote.status, 403, "局域网里的设备不能直接读素材文件");
  assert.equal(remote.body.includes("0123"), false);

  // 同一个 dispatcher 只放行 loopback：本机能拿到字节。
  const local = await dispatchOnce({ method: "GET", url: "/media/ver_media_ok", headers: {}, socket: { remoteAddress: "127.0.0.1" } });
  assert.equal(local.status, 200);
  assert.equal(local.body, "0123456789abcdef");
});

async function firstStateFrame(port) {
  const res = await new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/api/stream", headers: { accept: "text/event-stream" } }, resolve);
    req.on("error", reject);
    req.end();
  });
  assert.match(res.headers["content-type"], /text\/event-stream/);

  const dataLine = await new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`6 秒内没有收到 data 帧：${buf.slice(0, 120)}`)), 6000);
    res.on("data", (chunk) => {
      buf += chunk.toString();
      const line = buf.split("\n").find((l) => l.startsWith("data: "));
      if (!line) return;
      clearTimeout(timer);
      resolve(line.slice(6));
    });
  });

  res.destroy();
  return JSON.parse(dataLine);
}

test("GET /api/stream 推实时状态，第一帧就带队列与通道", async () => {
  const frame = await firstStateFrame(daemon.port);
  assert.ok(frame.status.queue && typeof frame.status.queue.queued === "number");
  assert.ok(Array.isArray(frame.publishes));
  assert.ok(Array.isArray(frame.runs));
});

test("#245：HTTP 错误体有结构化细节才带（suggestedAt / publishId / problems），code 和 message 不变", async () => {
  const boom = (extra) => Object.assign(new Error("说人话的原因"), { code: "E_X" }, extra);
  const d = await startDaemon({
    runQueue: false,
    port: 0,
    socketPath: join(HOME, "vk-detail.sock"),
    handlers: {
      "cut.edit": ({ rev }) => {
        throw rev === 1 ? boom({ suggestedAt: 1234567, publishId: "pub_1" }) : rev === 2 ? boom({ problems: [{ publishId: "pub_1", message: "太长" }] }) : boom({});
      },
    },
  });
  try {
    const post = async (rev) => (await fetch(`http://127.0.0.1:${d.port}/api/cuts/c1/edit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rev, generic: { title: "x" } }) })).json();
    const a = await post(1);
    assert.deepEqual(a.error, { code: "E_X", message: "说人话的原因", suggestedAt: 1234567, publishId: "pub_1" });
    const b = await post(2);
    assert.deepEqual(b.error.problems, [{ publishId: "pub_1", message: "太长" }]);
    const c = await post(3);
    assert.deepEqual(c.error, { code: "E_X", message: "说人话的原因" });
  } finally {
    await d.close();
  }
});

test("ACC-intl-submit-09 回滚窗口覆盖 shell 与 Windows 暂存顺序、成功和中断", () => {
  const prefix = mkdtempSync(join(tmpdir(), "vk-rollback-"));
  const state = join(prefix, "state");
  mkdirSync(state);
  const install = join(state, "install.in-progress");
  const lock = join(state, "update.lock");
  const previous = join(prefix, "app.prev");
  const live = new Set([42, 43]);
  let now = 1000;
  const canClaim = () => canClaimInternationalPublish({
    prefix, state, startedAt: 1000, now, processAlive: (pid) => live.has(pid),
  });

  assert.equal(canClaim(), true);
  // Windows: service startup precedes app.prev. Installer PID alone holds the queue.
  writeFileSync(install, "42");
  assert.equal(canClaim(), false);
  writeFileSync(lock, "43");
  mkdirSync(previous);
  rmSync(install);
  // Shell: app.prev is already present when the service starts.
  assert.equal(canClaim(), false);
  rmSync(previous, { recursive: true });
  assert.equal(canClaim(), false, "自检回滚时移动 app.prev 也继续暂停");
  rmSync(lock);
  assert.equal(canClaim(), true, "成功后自动恢复");

  writeFileSync(lock, "43");
  live.delete(43);
  assert.equal(canClaim(), false, "只有退出的更新进程留下锁时仍须等待");
  now += 10 * 60_000 - 1;
  assert.equal(canClaim(), false);
  now++;
  assert.equal(canClaim(), true);
  rmSync(lock);
  now = 1000;

  writeFileSync(install, "42");
  mkdirSync(previous);
  live.clear();
  now += 10 * 60_000 - 1;
  assert.equal(canClaim(), false);
  now++;
  assert.equal(canClaim(), true);
  live.add(42);
  assert.equal(canClaim(), false, "安装器活着时持续暂停");
});

test("doctor 用发布机后台判定，只有私有 Unix socket 返回代理地址", async () => {
  const exec = promisify(execFile);
  const cli = fileURLToPath(new URL("../../cli/src/hifabu.mjs", import.meta.url));
  const cliEnv = { ...process.env, HTTPS_PROXY: "http://terminal-only.test:9331", NO_PROXY: "*" };
  const runDoctor = (...args) => exec(process.execPath, [cli, "doctor", ...args], { env: cliEnv, timeout: 15_000 });
  const secrets = /private-doctor\.test|not-for-output|7349|pac-secret|terminal-only\.test|9331/;
  const privateSocket = process.platform !== "win32";
  const logs = [];
  let privateReads = 0;
  let fail = false;
  const options = { proxyFor, targets: () => ["https://video.test"] };
  const networkDoctor = ({ includeAddresses }) => {
    if (includeAddresses) privateReads += 1;
    if (fail) throw Object.assign(new Error("not-for-output"), { cause: "private-doctor.test:7349" });
    return readNetworkDoctor({
      official: { youtube: options, tiktokApi: options },
      env: { HTTPS_PROXY: "https://service:not-for-output@private-doctor.test:7349" },
      nodeEnvProxy: false,
      readSystem: () => readSystemProxy({
        platform: "darwin",
        run: async () => "<dictionary> {\nProxyAutoConfigEnable : 1\nProxyAutoConfigURLString : https://pac.test/pac-secret\n}",
      }),
      includeAddresses,
    });
  };
  const doctor = async () => doctorReport(await networkDoctor({ includeAddresses: false }));
  const socketFetch = (path) => unix("GET", path, null, d.socketPath);
  const d = await startDaemon({
    offline: true,
    port: 0,
    log: (message) => logs.push(message),
    handlers: { ...createCoreHandlers({ doctor }), doctor },
    doctor,
    networkDoctor,
  });
  try {
    const http = `http://127.0.0.1:${d.port}`;
    for (const method of ["GET", "POST"]) {
      const res = await fetch(`${http}${DOCTOR_ADDRESSES_IPC}?local=true`, {
        method, headers: { host: "localhost", "x-vk-origin": "cli", "x-local": "true" },
      });
      assert.equal(res.status, 404);
      assert.doesNotMatch(await res.text(), secrets);
    }
    assert.equal((await fetch(`${http}${DOCTOR_NETWORK_IPC}`)).status, 404);

    const httpDoctor = await (await fetch(`${http}/api/doctor`)).json();
    const ipcDoctor = (await socketFetch(DOCTOR_NETWORK_IPC)).body;
    assert.deepEqual(ipcDoctor.network, httpDoctor.network);
    assert.deepEqual(Object.keys(ipcDoctor), ["network"]);
    assert.equal(httpDoctor.network.youtube.protocol, "HTTPS CONNECT");
    assert.match(httpDoctor.checks.find(({ id }) => id === "proxy").detail, /未验证出口/);
    const { stdout, stderr } = await runDoctor();
    assert.deepEqual(JSON.parse(stdout).network, httpDoctor.network);

    const setup = await (await fetch(`${http}/api/setup`)).json();
    const stream = await firstStateFrame(d.port);
    assert.ok(setup.steps.length);
    assert.ok(stream.setup.steps.length);
    assert.doesNotMatch(JSON.stringify({ httpDoctor, ipcDoctor, stdout, stderr, setup, stream }), secrets);
    assert.equal(privateReads, 0);

    const human = await runDoctor("--human");
    assert.doesNotMatch(human.stdout + human.stderr, /not-for-output|pac-secret|terminal-only\.test/);
    if (privateSocket) {
      assert.equal(statSync(d.socketPath).mode & 0o777, 0o600);
      assert.equal(statSync(dirname(d.socketPath)).mode & 0o077, 0);
      assert.match(human.stdout, /private-doctor\.test:7349/);
      assert.equal(privateReads, 1);

      const folder = dirname(d.socketPath);
      chmodSync(folder, 0o755);
      try {
        assert.equal((await socketFetch(DOCTOR_ADDRESSES_IPC)).status, 404);
        assert.equal((await socketFetch(DOCTOR_NETWORK_IPC)).status, 200);
        assert.equal(privateReads, 1);
      } finally {
        chmodSync(folder, 0o700);
      }

      if (process.platform === "darwin") {
        await exec("/usr/bin/xattr", ["-w", "hifabu.test", "fixture", folder]);
        await exec("/bin/chmod", ["+a", "everyone allow search", folder]);
        try {
          assert.equal((await socketFetch(DOCTOR_ADDRESSES_IPC)).status, 404);
          assert.equal((await socketFetch(DOCTOR_NETWORK_IPC)).status, 200);
          assert.equal(privateReads, 1);
        } finally {
          await exec("/bin/chmod", ["-a", "everyone allow search", folder]);
          await exec("/usr/bin/xattr", ["-d", "hifabu.test", folder]);
        }
      }

      if (process.platform === "linux" && process.env.GITHUB_ACTIONS === "true") {
        const probe = `
          const http = require("node:http");
          http.get({ socketPath: process.argv[1], path: process.argv[2] })
            .on("response", () => process.exitCode = 1)
            .on("error", (error) => { if (error.code !== "EACCES") process.exitCode = 2; });`;
        await exec("sudo", ["-n", "-u", "nobody", "--", process.execPath, "-e", probe, d.socketPath, DOCTOR_ADDRESSES_IPC], {
          cwd: tmpdir(), timeout: 5000,
        });
      }
    } else {
      // Even the service user gets 404 on a pipe whose DACL Node cannot verify.
      assert.doesNotMatch(human.stdout + human.stderr, secrets);
      assert.equal((await socketFetch(DOCTOR_ADDRESSES_IPC)).status, 404);
      assert.equal(privateReads, 0);
    }

    fail = true;
    const error = await socketFetch(DOCTOR_NETWORK_IPC);
    assert.equal(error.status, 503);
    assert.deepEqual(error.body.error, { code: "route_unknown", message: "无法取得后台线路判定" });
    const db = core.open({ readonly: true });
    assert.doesNotMatch(JSON.stringify({
      error,
      logs,
      events: db.prepare("SELECT * FROM event").all(),
      audit: db.prepare("SELECT * FROM command_audit").all(),
    }), secrets);
  } finally {
    await d.close();
  }

  const old = await startDaemon({
    offline: true,
    port: 0,
    handlers: { doctor: () => ({ ok: true, checks: [{ id: "proxy", detail: "private-doctor.test:7349" }] }) },
  });
  try {
    const fallback = await runDoctor();
    assert.equal(JSON.parse(fallback.stdout).network.youtube.available, null);
    assert.doesNotMatch(fallback.stdout + fallback.stderr, secrets);
  } finally {
    await old.close();
  }

  const stopped = await runDoctor();
  assert.equal(JSON.parse(stopped.stdout).network.youtube.available, null);
  assert.match(stopped.stdout, /无法从发布机后台获取线路判定/);
  assert.doesNotMatch(stopped.stdout + stopped.stderr, secrets);
});
