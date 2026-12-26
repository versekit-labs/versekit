// 系统页在真浏览器里走一遍：网页上扫码、短信、窗口三种登录，发布机不在线，现在更新。
//
// 全部用测试替身：登录和更新的 handler 是脚本化的假数据，不打开任何真实平台、不登录任何真实账号
// （开发机红线）。真机上扫码和短信是否真的通，列在 PR 的「待人工」里。
// 没有 Chrome 时自动跳过；CI 不跑真浏览器用例（实例竞态），由设计闸门和下面的静态用例兜底。
//
// 设置 HIFABU_SHOT_DIR 会顺带把每个状态截图（视口高度等于页面高度）放到那个目录，作为实现证据。
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromeUnder } from "../../../scripts/ci/test-cleanup.mjs";

const HOME = mkdtempSync(join(tmpdir(), "vk-sys-login-"));
process.env.HIFABU_HOME = HOME;

const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const { startDaemon } = await import("../src/daemon.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { browserPageText, setPageText } = await import("../src/egress.mjs");
const driver = await import("../../driver-browser/src/index.mjs");

const missing = driver.browserReady();
const skipBrowser = missing ?? (process.env.CI === "true" ? "CI 不跑真浏览器用例（实例竞态）" : false);
const SHOTS = process.env.HIFABU_SHOT_DIR || null;

const PHONE = "13812345678";
const CODE = "246810";
const BILI_RETRY = "B 站没给续期凭据，请在登录窗口里重新扫码";
const QR = "data:image/svg+xml;utf8," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"><rect width="120" height="120" fill="#fff"/><path d="M10 10h30v30H10zM80 10h30v30H80zM10 80h30v30H10zM50 50h20v20H50zM80 80h10v30H80z" fill="#111"/></svg>');

async function checkTestChrome(home) {
  const end = Date.now() + 2000;
  let leftover = chromeUnder([home]);
  while (leftover.length && Date.now() < end) {
    await delay(100);
    leftover = chromeUnder([home]);
  }
  try {
    for (const { pid } of leftover) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (err) {
        if (err.code !== "ESRCH") throw err;
      }
    }
    assert.deepEqual(leftover, [], `测试退出后仍有 Chrome 使用 ${home} 下的 profile`);
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

after(() => checkTestChrome(HOME));

const cli = fileURLToPath(new URL("../../cli/src/hifabu.mjs", import.meta.url));
const fakeChrome = fileURLToPath(new URL("../../driver-browser/test/fixtures/fake-chrome.mjs", import.meta.url));
const startProbe = "data:text/javascript," + encodeURIComponent(`
  import { migrate } from ${JSON.stringify(new URL("../src/index.mjs", import.meta.url).href)};
  import { fetchPageText } from ${JSON.stringify(new URL("../../driver-browser/src/index.mjs", import.meta.url).href)};
  migrate();
  const probe = () => fetchPageText("http://echo.invalid/"); // 假 Chrome 直接返回 DNS 错误，不发请求。
  await probe().catch((err) => {
    if (!err.message.includes("ERR_NAME_NOT_RESOLVED")) throw err;
  });
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => {
    // 模拟第一条线路结束，服务收到信号后又轮到下一条线路。
    setImmediate(() => probe().catch((err) => console.error("收尾期间的探测：" + err.message)));
  });
`);

for (const signal of ["SIGTERM", "SIGINT"]) {
  test(`ACC-testenv-06：${signal} 关闭探测 Chrome，阻止后续探测重启`, {
    skip: process.platform === "win32" && "requires POSIX signal delivery to a child process",
    timeout: 30e3,
  }, async (t) => {
    const home = mkdtempSync(join(tmpdir(), "vk-sys-login-"));
    const service = spawn(process.execPath, ["--import", startProbe, cli, "serve", "--offline", "--port", "0"], {
      env: { ...process.env, VK_HOME: home, HIFABU_HOME: home, HIFABU_CHROME_BIN: fakeChrome, HIFABU_NO_BROWSER: "", HIFABU_BROWSER_IDLE_MS: "60000" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    const exited = once(service, "close");
    t.after(async () => {
      try {
        if (service.exitCode === null && service.signalCode === null) service.kill("SIGKILL");
        await exited;
      } finally {
        await checkTestChrome(home);
      }
    });
    let log = "";
    service.stderr.setEncoding("utf8").on("data", (s) => { log += s; });
    const deadline = Date.now() + 15e3;
    while (!log.includes("守护进程已启动") && service.exitCode === null && Date.now() < deadline) {
      await delay(50, undefined, { signal: t.signal });
    }
    assert.match(log, /守护进程已启动/, log);
    assert.equal(chromeUnder([home]).length, 1, "探测 Chrome 在服务退出前还活着");

    service.kill(signal);
    assert.deepEqual(await once(service, "close", { signal: t.signal }), [0, null], log);
    assert.match(log, /收尾期间的探测：服务正在关闭/, log);
  });
}

test("系统页：扫码自己走到正常、短信转给发布机且不落痕迹、窗口登录才有「我登录好了」、发布机不在线时登录按钮不可用、现在更新", { skip: skipBrowser, timeout: 120e3 }, async (t) => {
  core.migrate();
  const group = store.addGroup({ name: "出海合规" });
  store.useGroup(group.id);
  const db = core.open();
  const add = (id, platform, handle, state) => db.prepare("INSERT INTO account (id, platform, handle, state, created_at, group_id, last_checked_at, last_ok_at) VALUES (?,?,?,?,?,?,?,?)").run(id, platform, handle, state, 1, group.id, Date.now() - 3600e3, Date.now() - 3600e3);
  add("a_xhs", "xiaohongshu", "@出海合规", "expired");
  add("a_dy", "douyin", "@出海合规", "expired");
  add("a_bili", "bilibili", "@出海合规", "ok");
  const oldBiliFile = join(HOME, "bili-existing.json");
  const oldBiliContent = JSON.stringify({ token_info: { access_token: "old-access", refresh_token: "old-refresh" } });
  writeFileSync(oldBiliFile, oldBiliContent, { mode: 0o600 });
  db.prepare("UPDATE account SET credential_ref=? WHERE id='a_bili'").run(oldBiliFile);
  store.recordHeartbeat();

  // ── 脚本化的假发布机 ──────────────────────────────────────────────────
  const script = { qr: "waiting", polls: 0, qrCalls: 0, seen: [], opened: 0, updating: 0, updated: false };
  // YouTube 官方接口的假适配器：应用凭证齐全与否由测试拨，connect 一被调用就记下来（缺凭证时不该调用）。
  const youtube = { configured: false, connectCalls: 0, platformsFail: false, source: null };
  const ytAdapter = {
    platform: "youtube",
    adapter: {
      ready: () => (youtube.configured ? null : "YouTube 未配置：没有 YouTube 应用凭证"),
      credentials: {
        status: () => ({ configured: youtube.configured, clientKey: null, hasSecret: false, source: youtube.source }),
        builtinOptions: () => ({ builtinAvailable: youtube.source != null, canUseBuiltin: youtube.source === "config" }),
        useBuiltin: () => { youtube.source = "builtin"; return true; },
        usesBuiltinToken: () => false,
      },
      connect: async ({ onUrl }) => {
        youtube.connectCalls++;
        if (youtube.authorize) {
          onUrl(`${base}/mock-youtube-consent`, { builtinUnverified: youtube.unverified });
          await new Promise((resolve) => { youtube.authorize = resolve; });
          return { credentialRef: "youtube/mock-channel.json", displayName: "演示频道" };
        }
        throw new Error("没有 YouTube 应用凭证：到系统页的账号里点「填应用凭证」，填 Google OAuth 客户端的 client id 和 client secret");
      },
    },
  };
  const logs = [];
  const releaseNotes = "## 更新内容\n- 通用文案按字段覆盖\n- 现在发和预约发\n<em>保留原文</em>";
  const markOk = (id) => db.prepare("UPDATE account SET state='ok', last_checked_at=? WHERE id=?").run(Date.now(), id);
  const qrAdapter = (scanWith, sms) => ({
    capabilities: { qrLogin: { scanWith, sms } },
    loginQr() {},
    qrLoginStatus() {},
  });
  const adapters = ["xiaohongshu", "douyin", "bilibili"].map((platform) => ({ platform, adapter: { ready: () => null } }));
  Object.assign(adapters[0].adapter, qrAdapter("用小红书 App 扫", true));
  adapters.push(ytAdapter);
  const core_ = createCoreHandlers({ adapters, log: (l) => logs.push(String(l)) });
  const handlers = {
    ...core_,
    // /api/platforms 读失败：用来复现「读不到平台信息」不能显示成「Connect YouTube」。
    "platform.list": () => {
      if (youtube.platformsFail) throw new Error("读平台清单时后台出错了（测试注入）");
      return core_["platform.list"]();
    },
    "component.list": () => ({ components: [{ name: "biliup", installed: true }] }),
    "machine.status": (args) => ({ echo: "203.0.113.42", ...core_["machine.status"](args), name: "书房的 Mac" }), // 本地 IP 回显，截图里不放真实主机名
    "account.login.qr": async ({ accountId }) => {
      script.qrCalls++;
      script.qr = "waiting";
      script.polls = 0;
      script.seen.push({ cmd: "qr", accountId });
      if (script.noCode === accountId) return { mode: "qr", state: "failed", reason: "qr_timeout", note: "二维码没加载出来。请重试。" };
      return { mode: "qr", state: "waiting", qr: QR };
    },
    "account.login.status": async ({ accountId, background }) => {
      if (background) return { startIdSupported: true };
      script.polls++;
      if (script.unified) {
        if (script.verify === accountId) return { mode: "qr", state: "failed", reason: "verification_required" };
        return { mode: "qr", state: "waiting", qr: QR };
      }
      if (accountId === "a_dy") return script.manualOk ? (markOk(accountId), { state: "ok", mode: "manual" }) : { state: "pending", mode: "manual" };
      if (accountId === "a_bili") return { state: "failed", mode: "browser-qrcode", error_code: "bilibili_token_exchange_failed", note: BILI_RETRY };
      if (script.qr === "ok") { markOk(accountId); return { mode: "qr", state: "ok", persisted: true }; }
      if (script.qr === "scanned") return { mode: "qr", state: "scanned", note: "已扫码，请在手机上确认登录" };
      if (script.qr === "pending") return { mode: "qr", state: "pending", note: "登录成功，正在确认登录态已保存…" };
      if (script.qr === "expired") return { mode: "qr", state: "expired", qr: null };
      return { mode: "qr", state: "waiting", qr: QR };
    },
    "account.login.start": async ({ accountId, phone }) => { script.seen.push({ cmd: "start", accountId, phone }); return { mode: "sms", phone: `${phone.slice(0, 3)}****${phone.slice(-4)}`, sent: true }; },
    "account.login.resend": async ({ accountId }) => { script.seen.push({ cmd: "resend", accountId }); return { sent: true }; },
    "account.login.verify": async ({ accountId, code }) => { script.seen.push({ cmd: "verify", accountId, code }); if (code !== CODE) throw new Error("登录失败：验证码不正确"); markOk(accountId); return { ok: true, state: "ok" }; },
    "account.login.open": async ({ accountId }) => {
      script.opened++;
      script.seen.push({ cmd: "open", accountId });
      return accountId === "a_bili" ? { opened: true, mode: "browser-qrcode" } : { opened: true };
    },
    "account.login.cancel": async () => ({ canceled: true }),
    "account.check": async ({ accountId }) => {
      script.seen.push({ cmd: "check", accountId });
      return { accountId, state: "ok" };
    },
    "account.switch": async ({ accountId }) => { script.seen.push({ cmd: "switch", accountId }); db.prepare("UPDATE account SET state='expired' WHERE id=?").run(accountId); return { accountId, state: "expired", switched: true }; },
    "account.logout": async ({ accountId }) => { db.prepare("UPDATE account SET state='expired' WHERE id=?").run(accountId); return { accountId, state: "expired" }; },
    "update.status": () => script.updated
      ? { version: "0.9.2", display: "0.9.2+bbbbbbb", commit: "b".repeat(40), short: "bbbbbbb", auto: true, intervalHours: 6, lastCheckAt: Date.now(), lastCheck: { latestVersion: "0.9.2", up_to_date: true, message: "已是最新" }, notes: releaseNotes, lastFailure: null, lastUpdate: script.lastUpdate, inProgress: false }
      : { version: "0.9.1", display: "0.9.1+aaaaaaa", commit: "a".repeat(40), short: "aaaaaaa", auto: true, intervalHours: 6, lastCheckAt: Date.now() - 600e3, lastCheck: { latestVersion: "0.9.2", up_to_date: false, message: "有新版本：0.9.2", notes: releaseNotes }, lastUpdate: null, lastFailure: null, waiting: script.updateWaiting, inProgress: script.updating > 0 },
    update: async (args) => {
      if (args?.auto) return { auto: args.auto === "on" };
      script.seen.push({ cmd: "update" });
      script.updateWaiting = { started: false, queued: true, waitUntil: Date.now() + 30 * 60e3, message: "等抖音「出海合规」这条发完就更新" };
      return script.updateWaiting;
    },
  };

  const daemon = await startDaemon({ handlers, runQueue: false, port: 0, socketPath: join(HOME, "sys.sock"), log: (l) => logs.push(String(l)) });
  const base = `http://127.0.0.1:${daemon.port}`;
  setPageText(() => browserPageText(`${base}/api/machine`));
  t.after(async () => {
    try {
      await Promise.all([driver.closeAllAccounts({ shutdown: true }), daemon.close()]);
    } finally {
      setPageText(null);
    }
  });
  let tab = null;
  const text = () => tab.eval(`document.querySelector("main").innerText`);
  const click = (sel) => tab.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) throw new Error("找不到 ${sel.replace(/"/g, "'")}"); e.click(); return true; })()`);
  const waitText = (re, what, timeout = 15e3) => tab.waitFor(`new RegExp(${JSON.stringify(re.source)}).test(document.querySelector("main").innerText)`, [], { timeout, every: 150, what });
  const shot = async (name) => {
    if (!SHOTS) return;
    mkdirSync(SHOTS, { recursive: true });
    const h = await tab.eval(`Math.ceil(document.documentElement.scrollHeight)`);
    await tab.send("Emulation.setDeviceMetricsOverride", { width: 1360, height: h, deviceScaleFactor: 1, mobile: false });
    await new Promise((r) => setTimeout(r, 250));
    writeFileSync(join(SHOTS, name), await tab.screenshot());
  };
  // 每次整页导航都会换 document，错误收集器要在新页面上重新装；之前页面收到的错误并进 errors。
  const errors = [];
  const watch = async () => {
    errors.push(...((await tab.eval(`window.__errors || []`).catch(() => [])) ?? []));
    await tab.eval(`window.__errors = []; window.addEventListener("error", (e) => window.__errors.push(String(e.message))); window.addEventListener("unhandledrejection", (e) => window.__errors.push("rejection:" + String((e.reason && e.reason.message) || e.reason)))`);
  };
  const row = (id) => `[data-acc="${id}"]`;
  const rowText = (id) => tab.eval(`document.querySelector(${JSON.stringify(row(id))})?.innerText || ""`);
  const addYouTube = async (name) => {
    await click("[data-addopen]");
    await tab.waitFor(`document.getElementById("add-platform")`, [], { timeout: 15e3, what: "接入账号表单" });
    assert.match(await text(), /接入后当场登录/);
    await tab.eval(`(() => {
      const s = document.getElementById("add-platform");
      s.value = "youtube";
      s.dispatchEvent(new Event("change", { bubbles: true }));
      const i = document.getElementById("add-name");
      i.value = ${JSON.stringify(name)};
      i.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector("[data-add]").click();
    })()`);
  };
  const waitNormal = (id, what) => tab.waitFor(`(() => {
    const r = document.querySelector(${JSON.stringify(row(id))});
    return !!r && !r.querySelector("[data-login], .st, .say.bad, .acc-sub") && !/要重新登录|等你扫码|没连上|正常/.test(r.innerText);
  })()`, [], { timeout: 15e3, every: 150, what });

  const waitQr = (id, what) => tab.waitFor(`(() => {
    const account = document.querySelector(${JSON.stringify(row(id))});
    return account?.innerText.includes("等你扫码") && !!account.querySelector(".qr img");
  })()`, [], { timeout: 15e3, every: 150, what });

  try {
    tab = await driver.openAccount({ accountId: `sys-login-ui-${process.pid}`, url: `${base}/system#pollms=200`, headless: true });
    await tab.waitFor(`document.querySelector("main [data-acc]")`, [], { timeout: 25e3, what: "系统页" });
    await watch();

    // 界面上没有命令（ACC-v3-nocli-01 的运行时版），也没有账号组表格（ACC-layout-07）
    assert.doesNotMatch(await text(), /\bvk [a-z]|npm |curl |config\.json/);
    assert.equal(await tab.eval(`document.querySelectorAll("main code").length`), 0, "不用 <code> 包命令");
    assert.equal(await tab.eval(`document.querySelectorAll("main table").length`), 0, "账号分段没有账号组表格");
    // 正常的 B 站账号行不带状态标签和颜色；要重新登录的有红字和「重新登录」
    assert.equal(await tab.eval(`!document.querySelector('${row("a_bili")} .st, ${row("a_bili")} .say.bad, ${row("a_bili")} [data-login]')`), true, "正常账号不标状态和颜色");
    assert.match(await rowText("a_xhs"), /要重新登录/);
    await shot("system-accounts.png");

    // ── 扫码：二维码在账号那一行下面，状态自己往前走，不需要人点「我登录好了」 ──
    await click(`${row("a_xhs")} [data-login]`);
    await waitQr("a_xhs", "等你扫码并显示二维码");
    assert.equal(await tab.eval(`!!document.querySelector(${JSON.stringify(`${row("a_xhs")} .qr img`)})`), true, "二维码显示在这一行下面");
    assert.match(await rowText("a_xhs"), /用小红书 App 扫这个码/);
    assert.doesNotMatch(await rowText("a_xhs"), /改用短信验证码/, "四个平台的扫码卡用同一组按钮");
    assert.match(await rowText("a_xhs"), /在发布机上打开登录窗口/);
    assert.doesNotMatch(await rowText("a_xhs"), /我登录好了|我扫好了/, "扫码没有「我登录好了」");
    await shot("system-qr-waiting.png");
    script.qr = "scanned";
    await waitText(/已扫码，在手机上点确认/, "已扫码");
    await shot("system-qr-scanned.png");
    script.qr = "expired";
    await waitText(/二维码过期了/, "二维码过期了");
    assert.match(await rowText("a_xhs"), /换一个/);
    await shot("system-qr-expired.png");
    await click(`${row("a_xhs")} [data-loginmode="qr"]`); // 换一个
    await waitQr("a_xhs", "换了新码");
    assert.equal(script.qrCalls, 2, "换一个 = 再取一次码");
    script.qr = "pending";
    await waitText(/已确认，正在保存登录…/, "手机确认后保存登录");
    assert.doesNotMatch(await rowText("a_xhs"), /用小红书 App 扫这个码/);
    assert.equal(await tab.eval(`!!document.querySelector(${JSON.stringify(`${row("a_xhs")} .qr img`)})`), false);
    script.qr = "ok";
    await waitNormal("a_xhs", "扫完自己变成正常（不标状态）");
    assert.equal(db.prepare("SELECT state FROM account WHERE id='a_xhs'").get().state, "ok");

    // ── 短信：网页上填手机号、填验证码，转给发布机；痕迹里没有 ──
    db.prepare("UPDATE account SET state='expired' WHERE id='a_xhs'").run();
    await tab.goto(`${base}/system?r=1#pollms=200`);
    await tab.waitFor(`document.querySelector(${JSON.stringify(row("a_xhs"))})`, [], { timeout: 15e3, what: "刷新后的系统页" });
    await watch();
    await t.test("延迟的扫码响应不覆盖已切换的短信步骤", async () => {
      await tab.eval(`(() => {
        const request = VK.request;
        const gate = Promise.withResolvers();
        let qrResponse;
        VK.request = (path, options) => {
          const response = request(path, options);
          if (path !== "/api/accounts/a_xhs/login/qr") return response;
          return qrResponse = Promise.all([response, gate.promise]).then(([result]) => result);
        };
        window.__deliverQr = async () => {
          VK.request = request;
          gate.resolve();
          await qrResponse;
        };
      })()`);
      await click(`${row("a_xhs")} [data-login]`);
      await waitText(/正在取二维码/, "正在取码");
      await click(`${row("a_xhs")} [data-loginmode="win"]`);
      await waitText(/在打开的窗口里登录小红书/, "扫码备用窗口");
      await click(`${row("a_xhs")} [data-loginmode="sms"]`);
      await tab.eval("window.__deliverQr()");
      await waitText(/用短信验证码登录小红书/, "短信第一步");
    });
    assert.match(await rowText("a_xhs"), /手机号只用来登录这一次，不会存下来/);
    await shot("system-sms-phone.png");
    await tab.eval(`(() => { const i = document.getElementById("sms-phone"); i.value = "123"; document.querySelector("[data-smssend]").click(); })()`);
    await waitText(/手机号要填 11 位数字/, "手机号校验");
    await tab.eval(`(() => { const i = document.getElementById("sms-phone"); i.value = ${JSON.stringify(PHONE)}; document.querySelector("[data-smssend]").click(); })()`);
    await waitText(/填收到的验证码/, "短信第二步");
    assert.match(await rowText("a_xhs"), /已发到 138\*\*\*\*5678/, "页面上只显示打了码的手机号");
    assert.doesNotMatch(await tab.eval(`document.documentElement.outerHTML`), new RegExp(PHONE), "完整手机号不留在页面里");
    await shot("system-sms-code.png");
    await tab.eval(`(() => { document.getElementById("sms-code").value = "000000"; document.querySelector("[data-smsgo]").click(); })()`);
    await waitText(/验证码不正确/, "验证码错了有话说");
    await tab.eval(`(() => { document.getElementById("sms-code").value = ${JSON.stringify(CODE)}; document.querySelector("[data-smsgo]").click(); })()`);
    await waitNormal("a_xhs", "短信登录后变成正常（不标状态）");
    assert.equal(db.prepare("SELECT state FROM account WHERE id='a_xhs'").get().state, "ok");
    assert.ok(script.seen.some((s) => s.cmd === "start" && s.phone === PHONE), "手机号转给了发布机");
    assert.ok(script.seen.some((s) => s.cmd === "verify" && s.code === CODE), "验证码转给了发布机");
    // 不落库、不进日志、不进审计
    const everything = JSON.stringify([
      logs,
      db.prepare("SELECT * FROM command_audit").all(),
      db.prepare("SELECT * FROM event").all(),
      db.prepare("SELECT * FROM meta").all(),
    ]);
    assert.ok(!everything.includes(PHONE) && !everything.includes(CODE), "手机号和验证码不在日志、审计、事件、库里");
    assert.equal(await tab.eval(`JSON.stringify([localStorage, sessionStorage, location.href])`).then((s) => s.includes(PHONE) || s.includes(CODE)), false, "也不在浏览器存储和地址里");

    // ── 窗口：第三种方式，只有这种有「我登录好了」；没有无头登录的平台只有这一种 ──
    await click(`${row("a_dy")} [data-login]`);
    await waitText(/在打开的窗口里登录抖音/, "窗口登录");
    const dyRow = await rowText("a_dy");
    assert.match(dyRow, /登好后这里会自己变；没变再点「我登录好了」/);
    assert.doesNotMatch(dyRow, /改用短信验证码|改用扫码/, "抖音发布机取不了二维码，只给窗口");
    assert.equal(script.opened, 2);
    await shot("system-window.png");
    script.manualOk = true;
    await waitNormal("a_dy", "窗口里登录好了自己认出来");
    assert.equal(db.prepare("SELECT state FROM account WHERE id='a_dy'").get().state, "ok");

    // B站的旧文件还有效时，手动确认也要先问这次登录的交换结果。
    // 拉长轮询间隔，确保这里是按钮发起检查，而不是等定时轮询出结果。
    db.prepare("UPDATE account SET state='expired' WHERE id='a_bili'").run();
    await tab.goto(`${base}/system?r=bili#pollms=60000`);
    await tab.waitFor(`document.querySelector(${JSON.stringify(row("a_bili"))})`, [], { timeout: 15e3, what: "B 站账号行" });
    await watch();
    await click(`${row("a_bili")} [data-login]`);
    await waitText(/用 B 站 App 扫码并确认/, "B 站登录窗口已打开");
    await click(`${row("a_bili")} [data-done]`);
    await waitText(new RegExp(BILI_RETRY), "B 站令牌交换失败");
    assert.match(await rowText("a_bili"), /没登上/);
    assert.doesNotMatch(await rowText("a_bili"), /正常/);
    assert.equal(script.seen.some((s) => s.cmd === "check" && s.accountId === "a_bili"), false);
    assert.equal(readFileSync(oldBiliFile, "utf8"), oldBiliContent);
    db.prepare("UPDATE account SET state='ok' WHERE id='a_bili'").run();
    await tab.goto(`${base}/system?r=after-bili#pollms=200`);
    await tab.waitFor(`document.querySelector(${JSON.stringify(row("a_xhs"))})`, [], { timeout: 15e3, what: "恢复轮询的账号页" });
    await watch();

    // ── ACC-layout-07 + ACC-acct-iso-05：「⋯」里有改名、换号、移除（退出登录已合并进换号）；确认换号后清旧号并登录，成功后显示「已换成」──
    for (const id of ["a_xhs", "a_dy"]) {
      await click(`${row(id)} [data-accmenu]`);
      const items = await tab.eval(`[...document.querySelectorAll(${JSON.stringify(`${row(id)} .more-menu [role=menuitem]`)})].map((b) => b.innerText.trim())`);
      assert.deepEqual(items, ["改名", "换号", "移除"], `${id} 行尾「⋯」菜单应只有改名、换号、移除`);
      await click(`${row(id)} [data-accmenu]`);
    }
    await click(`${row("a_xhs")} [data-accmenu]`);
    await click(`${row("a_xhs")} [data-switch]`);
    await waitText(/排着的内容留在这个账号位置上，换好后按新号发/, "换号行内确认");
    assert.equal(await tab.eval(`!!document.querySelector("[role=dialog]")`), false, "不弹窗");
    await shot("system-switch-confirm.png");
    await click("[data-switchno]");
    assert.equal(script.seen.some((x) => x.cmd === "switch"), false, "取消不换号");
    await click(`${row("a_xhs")} [data-accmenu]`);
    await click(`${row("a_xhs")} [data-switch]`);
    await click("[data-switchyes]");
    await tab.waitFor(`/先在 App 里切到要接的号再扫/.test(document.querySelector(${JSON.stringify(row("a_xhs"))})?.innerText || "")`, [], { timeout: 15e3, every: 150, what: "换号后直接出二维码与切号提示" });
    assert.deepEqual(script.seen.filter((x) => x.cmd === "switch"), [{ cmd: "switch", accountId: "a_xhs" }]);
    script.qr = "ok";
    await tab.waitFor(`/已换成/.test(document.querySelector(${JSON.stringify(row("a_xhs"))})?.innerText || "")`, [], { timeout: 15e3, every: 150, what: "换号登录成功后行内显示已换成" });
    script.qr = "waiting";

    // ── ACC-youtube-02：缺应用凭证时给「填应用凭证」，不给点了必然失败的 Connect ──
    // 所有者真机（2026-11-21）就是这样断的：新接一个 YouTube 账号→页面直接发起授权→后端说没有应用凭证→
    // 只剩红框和「取消」。这里从「接入账号」走一遍，钉住新行为：直接摆出填写表单，一次授权都不发起。
    youtube.configured = false;
    await tab.goto(`${base}/system?r=yt1#pollms=200`);
    await tab.waitFor(`document.querySelector("[data-addopen]")`, [], { timeout: 15e3, what: "接入账号按钮" });
    await watch();
    await addYouTube("AssureLane");
    await tab.waitFor(`[...document.querySelectorAll("[data-acc]")].some((r) => /YouTube/.test(r.innerText))`, [], { timeout: 15e3, every: 150, what: "YouTube 账号行" });
    const ytId = db.prepare("SELECT id FROM account WHERE platform = 'youtube'").get().id;
    await waitText(/填你自己在 Google Cloud 控制台里建的 OAuth 客户端的凭证/, "缺凭证时直接给表单");
    assert.equal(youtube.connectCalls, 0, "缺凭证时不该发起授权（发起了必然失败）");
    assert.match(await rowText(ytId), /缺应用凭证/);
    assert.match(await rowText(ytId), /填应用凭证/);
    assert.doesNotMatch(await rowText(ytId), /Connect YouTube|没登上/, "不能显示成可 Connect 或显示上次的失败");
    assert.equal(await tab.eval(`document.getElementById("cred-key")?.getAttribute("placeholder")`), "client id");
    assert.equal(await tab.eval(`!!document.getElementById("cred-secret")`), true);
    await shot("system-youtube-needs-credentials.png");

    // 「账号曾失败」：平台清单晚一拍还说已配置（真实机上 /api/platforms 出错被吞成空列表就是这一类），
    // 点了 Connect 后端才说缺凭证。页面要当场转成填写表单，不能退回「没登上 + 取消」的死路。
    db.prepare("UPDATE account SET state='failed' WHERE id=?").run(ytId);
    youtube.configured = true; // 清单说已配置，掩盖了真实情况
    await tab.goto(`${base}/system?r=yt2#pollms=200`);
    await tab.waitFor(`document.querySelector(${JSON.stringify(row(ytId))})`, [], { timeout: 15e3, what: "账号曾在 failed 状态" });
    await watch();
    assert.match(await rowText(ytId), /Connect YouTube/, "清单说已配置时先给 Connect（复现旧入口）");
    await click(`${row(ytId)} [data-login]`);
    await waitText(/填你自己在 Google Cloud 控制台里建的 OAuth 客户端的凭证/, "Connect 撞上缺凭证后转成填表");
    assert.equal(youtube.connectCalls, 1);
    const afterFail = await rowText(ytId);
    assert.match(afterFail, /缺应用凭证/, "不再显示「没登上」");
    assert.match(afterFail, /填应用凭证/);
    assert.doesNotMatch(afterFail, /重新连接|没登上/, "不出现页面上没有的按钮，也不留失败死路");
    assert.equal(await tab.eval(`!!document.getElementById("cred-key")`), true);
    await shot("system-youtube-credentials-after-fail.png");

    // ── /api/platforms 读失败：说「读不到平台信息」，不能静默当空列表再显示 Connect ──
    youtube.platformsFail = true;
    youtube.configured = false;
    await tab.goto(`${base}/system?r=yt3#pollms=200`);
    await tab.waitFor(`!!document.querySelector("[data-acc]")`, [], { timeout: 15e3, what: "平台清单读失败时的账号列表" });
    await watch();
    await waitText(/读不到平台信息/, "平台清单读失败要说出来");
    assert.match(await text(), /读不到平台信息：读平台清单失败/);
    assert.doesNotMatch(await text(), /Connect YouTube/, "读不到凭证状态时不给 Connect");
    assert.match(await rowText(ytId), /读不到平台信息/);
    await shot("system-platforms-unreadable.png");
    youtube.platformsFail = false;
    youtube.configured = false;
    await tab.goto(`${base}/system?r=yt4#pollms=200`);
    await tab.waitFor(`document.querySelector(${JSON.stringify(row(ytId))})`, [], { timeout: 15e3, what: "恢复后的系统页" });
    await watch();

    // ── ACC-ytapp-02 / 04：内置凭证走授权入口，自己的项目从账号菜单展开 ──
    youtube.configured = true;
    youtube.source = "builtin";
    youtube.authorize = true;
    youtube.unverified = true;
    db.prepare("UPDATE account SET state='expired', last_ok_at=NULL, last_checked_at=NULL WHERE id=?").run(ytId);
    await tab.goto(`${base}/system?r=ytbuiltin#pollms=200`);
    await watch();
    await waitText(/授权 YouTube/, "接入行展示授权 YouTube");
    assert.doesNotMatch(await rowText(ytId), /填应用凭证|client id|secret|Google Cloud/);
    await shot("system-youtube-builtin.png");
    await click(`${row(ytId)} [data-accmenu]`);
    assert.match(await rowText(ytId), /用我自己的 Google 项目/);
    await click(`${row(ytId)} [data-credopen]`);
    assert.equal(await tab.eval(`document.getElementById("cred-key")?.getAttribute("placeholder")`), "client id");
    assert.equal(await tab.eval(`!!document.getElementById("cred-secret")`), true);
    await click("[data-credcancel]");
    await click(`${row(ytId)} [data-login]`);
    await waitText(/点「高级」再点「继续前往 Hifabu」/, "打开授权页前说明未验证提示");
    youtube.authorize();
    await waitNormal(ytId, "授权后账号行自动变正常");

    youtube.source = "config";
    youtube.authorize = true;
    youtube.unverified = false;
    await tab.goto(`${base}/system?r=ytcustom#pollms=200`);
    await watch();
    await waitNormal(ytId, "自填项目已授权的账号行");
    await click(`${row(ytId)} [data-accmenu]`);
    await click(`${row(ytId)} [data-builtinask]`);
    await waitText(/每个账号都要重新授权一次/, "确认时告知整台发布机上的影响");
    await click("[data-builtinno]");
    assert.equal(youtube.source, "config", "取消保留自填项目");
    await click(`${row(ytId)} [data-accmenu]`);
    await click(`${row(ytId)} [data-builtinask]`);
    await click(`${row(ytId)} [data-builtinyes]`);
    await waitText(/打开 YouTube 授权页/, "确认后直接开始使用内置应用授权");
    assert.equal(youtube.source, "builtin");
    assert.doesNotMatch(await rowText(ytId), /Google 还在审核/);
    youtube.authorize();
    await waitNormal(ytId, "改用内置应用授权完成");
    assert.ok(chromeUnder([driver.accountProfile("egress-probe")]).length, "授权成功时启动了探测 Chrome");
    assert.deepEqual(store.getEgress()?.lines.map(({ ip }) => ip), ["203.0.113.42", "203.0.113.42"], "两条线路都通过 Chrome 读取本地回显");

    // ── ACC-layout-07（走查 A2）：网页上移除账号，行内确认一次后移除 ──
    await click(`${row(ytId)} [data-accmenu]`);
    await click(`${row(ytId)} [data-remove]`);
    await waitText(/之前发过的记录会保留/, "移除行内确认");
    assert.equal(await tab.eval(`!!document.querySelector("[role=dialog]")`), false, "不弹窗");
    await click("[data-removeno]");
    assert.equal(db.prepare("SELECT removed_at FROM account WHERE id=?").get(ytId).removed_at, null, "取消不移除");
    await click(`${row(ytId)} [data-accmenu]`);
    await click(`${row(ytId)} [data-remove]`);
    await click("[data-removeyes]");
    await tab.waitFor(`!document.querySelector(${JSON.stringify(row(ytId))})`, [], { timeout: 15e3, every: 150, what: "移除后从列表消失" });
    assert.ok(db.prepare("SELECT removed_at FROM account WHERE id=?").get(ytId).removed_at > 0, "数据库已标记移除");

    // ACC-ytapp-07：接入后直接展开带未验证提示的授权框，授权完成后账号行自动收起。
    youtube.authorize = true;
    youtube.unverified = true;
    const pageTargets = async () => (await tab.send("Target.getTargets")).targetInfos.filter((target) => target.type === "page").map((target) => target.targetId).sort();
    const beforeAdd = await pageTargets();
    await addYouTube("BuiltinChannel");
    await waitText(/打开 YouTube 授权页/, "新接入 YouTube 后直接展开授权框");
    const builtinId = db.prepare("SELECT id FROM account WHERE platform='youtube' AND removed_at IS NULL").get().id;
    const link = await tab.eval(`(() => {
      const a = document.querySelector(${JSON.stringify(`${row(builtinId)} .acc-sub a.btn.pri`)});
      return a && { text: a.innerText, href: a.href, target: a.target };
    })()`);
    assert.deepEqual(link, { text: "打开 YouTube 授权页", href: `${base}/mock-youtube-consent`, target: "_blank" });
    assert.match(await rowText(builtinId), /点「高级」再点「继续前往 Hifabu」/);
    assert.deepEqual(await pageTargets(), beforeAdd, "接入后等用户点授权链接，不自行打开窗口");
    youtube.authorize();
    await waitNormal(builtinId, "新接入的 YouTube 授权后账号行自动变正常");
    assert.ok(db.prepare("SELECT last_ok_at FROM account WHERE id=?").get(builtinId).last_ok_at > 0);

    // ── 发布机不在线：登录按钮不可用并说明原因 ──
    db.prepare("UPDATE account SET state='expired' WHERE id='a_dy'").run();
    store.recordHeartbeat(Date.now() - 3600e3);
    await tab.goto(`${base}/system?r=2#pollms=200`);
    await tab.waitFor(`document.querySelector(${JSON.stringify(row("a_dy"))})`, [], { timeout: 15e3, what: "不在线时的系统页" });
    await watch();
    await waitText(/发布机不在线，登录要它在线/, "不在线的说明");
    assert.equal(await tab.eval(`[...document.querySelectorAll("[data-login]")].every((b) => b.disabled)`), true, "每个登录按钮都不可用");
    assert.equal(await tab.eval(`document.querySelectorAll("[data-login]").length > 0`), true);
    await shot("system-offline.png");
    store.recordHeartbeat();

    // ── 这台发布机：现在更新 ──
    await tab.goto(`${base}/system?r=3#tab=devices&pollms=200`);
    await tab.waitFor(`document.querySelector(".pub")`, [], { timeout: 15e3, what: "这台发布机" });
    await watch();
    await waitText(/有新版本 0\.9\.2/, "有新版本");
    assert.equal(await tab.eval(`document.querySelector("[role=switch]").getAttribute("aria-checked")`), "true");
    assert.equal(await tab.eval(`document.querySelector(".pub-more").open`), false, "详情默认收起");
    assert.doesNotMatch(await text(), /通用文案按字段覆盖/, "更新内容默认收起");
    await click("[data-notes]");
    await waitText(/0\.9\.2 · 更新内容/, "升级前可查看本版 CHANGELOG");
    await click("[data-notes]");
    await shot("system-devices.png");
    await click("[data-updnow]");
    await waitText(/等抖音「出海合规」这条发完就更新/, "ACC-update-09 等发布完成");
    await waitText(/更新已排上/, "版本行显示排队");
    assert.equal(await tab.eval(`document.querySelector("[data-updnow]")`), null);
    await tab.goto(`${base}/system?r=4#tab=devices&pollms=200`);
    await waitText(/更新已排上/, "ACC-update-09 刷新后仍在排队");
    await watch();
    script.updateWaiting = null;
    script.updating = 1;
    await waitText(/正在更新…/, "正在更新…");
    await waitText(/还在更新，好了这里会自己变/, "ACC-sysfix-02 持续等待");
    await shot("system-updating.png");
    script.lastUpdate = { at: Date.now(), version: "0.9.2", display: "0.9.2+bbbbbbb", to: "b".repeat(40) };
    script.updated = true;
    await waitText(/已更新到 0\.9\.2/, "ACC-sysfix-02 显示更新结果", 20e3);
    assert.doesNotMatch(await text(), /bbbbbbb|aaaaaaa/, "ACC-layout-08 不写提交号");
    assert.match(await text(), /已是最新/);
    assert.ok(script.seen.some((s) => s.cmd === "update"));
    // 更新内容默认收起，点了才展开
    assert.doesNotMatch(await text(), /通用文案按字段覆盖/);
    await click("[data-notes]");
    await waitText(/通用文案按字段覆盖/, "展开更新内容");
    assert.equal(await tab.eval(`document.querySelector(".release-notes").textContent`), releaseNotes);
    assert.equal(await tab.eval(`document.querySelector(".release-notes em")`), null);
    await shot("system-devices-notes.png");

    await t.test("ACC-login-uni-01/02/04 四个平台共用扫码卡、备用窗口和失败按钮", async () => {
      script.unified = true;
      const previousOpens = script.opened;
      Object.assign(adapters[1].adapter, qrAdapter("用抖音 App 扫"));
      Object.assign(adapters[2].adapter, qrAdapter("用B 站 App 扫"));
      adapters.push({ platform: "shipinhao", adapter: { ready: () => null, ...qrAdapter("用微信扫") } });
      add("a_sph", "shipinhao", "@出海合规", "expired");
      db.prepare("UPDATE account SET state='expired' WHERE id IN ('a_xhs', 'a_dy', 'a_bili')").run();
      await tab.goto(`${base}/system?r=unified#pollms=200`);
      await watch();
      const ids = ["a_xhs", "a_dy", "a_bili", "a_sph"];
      const shapes = [];
      for (const id of ids) {
        await tab.waitFor(`document.querySelector(${JSON.stringify(`${row(id)} [data-login]`)})`);
        await click(`${row(id)} [data-login]`);
        await waitQr(id, "显示这行的二维码");
        shapes.push(await tab.eval(`(() => {
          const card = document.querySelector(${JSON.stringify(row(id))}).querySelector(".subin");
          const size = card.querySelector(".qr").getBoundingClientRect();
          return { tags: [...card.querySelectorAll("*")].map((element) => element.tagName),
            buttons: [...card.querySelectorAll("button")].map((element) => element.textContent.trim()),
            size: [size.width, size.height] };
        })()`));
      }
      assert.equal(script.opened, previousOpens);
      assert.ok(shapes.every((shape) => JSON.stringify(shape) === JSON.stringify(shapes[0])));
      assert.deepEqual(shapes[0].buttons, ["在发布机上打开登录窗口", "取消"]);
      script.verify = "a_dy";
      await waitText(/抖音要再验证一次/, "显示额外验证");
      assert.match(await rowText("a_dy"), /在发布机上打开登录窗口/);
      await click(`${row("a_xhs")} [data-cancel]`);
      script.noCode = "a_xhs";
      await click(`${row("a_xhs")} [data-login]`);
      await waitText(/二维码没加载出来/, "取码失败");
      assert.match(await rowText("a_xhs"), /重试/);
      assert.doesNotMatch(await rowText("a_xhs"), /我登录好了/);
    });

    await watch();
    assert.deepEqual(errors, [], "不应有未捕获的 JS 错误");
  } finally {
    if (tab) await tab.close().catch(() => {});
  }
});

// ── 静态用例：不需要 Chrome，CI 也跑 ─────────────────────────────────────────

const page = readFileSync(new URL("../../web/public/system.html", import.meta.url), "utf8");

test("ACC-v3-login-01/03/05：页面里三种登录方式、「我登录好了」只在窗口方式、发布机不在线的话术", () => {
  assert.match(page, /login\/qr/);
  assert.match(page, /login\/start/);
  assert.match(page, /login\/verify/);
  assert.match(page, /login\/open/);
  assert.match(page, /发布机不在线，登录要它在线/);
  // 「我登录好了」只出现在 win 这一种方式的分支里
  const hits = [...page.matchAll(/我登录好了/g)].length;
  assert.equal(hits, 1, "「我登录好了」只在窗口登录一处出现");
  assert.match(page, /case "win":[\s\S]*?data-done[\s\S]*?WINDOW_DONE/);
});

test("ACC-sysfix-02/04/05 字面检查：等待和重读留在页面，窗口登录给出实际按钮名", () => {
  const cli = readFileSync(new URL("../../cli/src/hifabu.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(page, /过一会儿回来看|过一会儿在这一行查看|刷新页面|登录完回到这里点一下/);
  assert.match(page, /登好后这里会自己变；没变再点「\$\{WINDOW_DONE\}」/);
  assert.match(cli, /登好后这里会自己变；没变再点「我登录好了」/);
  assert.match(cli, /"account\.login\.open":[\s\S]*?next: windowLoginNext/);
});

test("ACC-v3-login-06：写「这台电脑」的地方换成发布机的名字，扫码或短信的提示保留", () => {
  assert.match(page, /发布机「\$\{machineName\(\)\}」/);
  assert.match(page, /换号前，先在 App 里切到要接的号再扫/);
  assert.doesNotMatch(page, /保存在这台电脑|登录在这台电脑/);
});

test("ACC-v3-login-02：手机号和验证码不写进页面状态、不进浏览器存储", () => {
  // 后台检查只存账号编号和检查时间，登录流程仍不碰浏览器存储。
  assert.match(page, /const key = `vk:account-check:\$\{a\.id\}`/);
  const withoutCheckCooldown = page.replace("localStorage.getItem(key)", "").replace("localStorage.setItem(key, String(now))", "");
  assert.doesNotMatch(withoutCheckCooldown, /localStorage|sessionStorage/);
  // 手机号只在发送那一刻从输入框读出，页面状态里只留打了码的号
  assert.match(page, /masked: `\$\{phone\.slice\(0, 3\)\}\*\*\*\*\$\{phone\.slice\(-4\)\}`/);
});

test("ACC-youtube-02（静态）：缺应用凭证优先于登录失败态；平台清单读失败不静默；文案里没有不存在的按钮", () => {
  const statusCell = page.match(/function statusCell\(a, st, lg\) \{[\s\S]*?\n  \}/);
  assert.ok(statusCell, "找得到 statusCell");
  assert.ok(statusCell[0].indexOf("credsMissing(a)") > -1, "状态词要看应用凭证");
  assert.ok(statusCell[0].indexOf("credsMissing(a)") < statusCell[0].indexOf("if (lg)"), "缺凭证要排在「上次没登上」之前");

  const accountActions = page.match(/function accountActions\(a, st, lg\) \{[\s\S]*?\n  \}/);
  assert.ok(accountActions, "找得到 accountActions");
  assert.ok(accountActions[0].indexOf("credsMissing(a)") < accountActions[0].indexOf("if (lg)"), "缺凭证的「填应用凭证」要优先于登录进行态/失败态");

  // 表单在「账号曾失败」时也出现，而不是只给红框和取消。
  assert.match(page, /credsMissing\(a\) \|\| ui\.credOpen === a\.id\) && \(ui\.credOpen === a\.id \|\| lg\?\.step === "fail"\)/);
  // 新接入账号先填凭证，不跳过检查去发起授权。
  assert.match(page, /if \(credsMissing\(a\)\) \{\s*ui\.credOpen = id;/);
  // 后端说缺凭证时当场转成填表（平台清单可能晚一拍）。
  assert.match(page, /if \(\/应用凭证\/\.test\(String\(err\.message\)\) && !useBuiltin\)/);

  // 读失败不能 catch 成空列表。
  assert.doesNotMatch(page, /\/api\/platforms"\)\.then\(\(d\) => d\.platforms \?\? \[\]\)\.catch\(\(\) => \[\]\)/);
  assert.match(page, /platformsErr/);
  assert.match(page, /读不到平台信息/);
  assert.match(page, /读平台清单失败/);
  // 页面上没有「重新连接」这个按钮，文案里也不要教人点它。
  assert.doesNotMatch(page, /重新连接/);
});

test("ACC-youtube-02（静态）：hifabu account credentials 的用法写清 YouTube", () => {
  const cli = readFileSync(new URL("../../cli/src/hifabu.mjs", import.meta.url), "utf8");
  assert.match(cli, /hifabu account credentials tiktok\|youtube/);
  assert.match(cli, /YOUTUBE_CLIENT_SECRET/);
  assert.match(cli, /YOUTUBE_CLIENT_ID/);
});

test("login 命令不进审计：手机号、验证码经过命令层时不写 command_audit", async () => {
  const { findCommand } = await import("../src/commands.mjs");
  for (const name of ["account.login.start", "account.login.verify", "account.login.resend", "account.login.qr", "account.login.status", "account.login.open", "account.login.cancel"]) {
    assert.equal(findCommand(name).audit, "never", `${name} 的参数里可能有手机号或验证码，不能进审计`);
  }
});
