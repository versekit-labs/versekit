// ACC-add-logo-01 / 02（真浏览器）：接入账号选平台的列表——键盘、读屏可访问性树、整页重画、两种宽度。
// 只用本机临时目录和假适配器，不打开任何真实平台。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "vk-add-picker-"));
process.env.HIFABU_HOME = HOME;

const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { startDaemon } = await import("../src/daemon.mjs");
const driver = await import("../../driver-browser/src/index.mjs");

after(() => core.close());

const skip = driver.browserReady() ?? (process.env.CI === "true" ? "CI 不跑真浏览器用例（实例竞态）" : false);
const KEYS = {
  Tab: { code: "Tab", windowsVirtualKeyCode: 9 },
  Enter: { code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  " ": { code: "Space", windowsVirtualKeyCode: 32, text: " " },
  Escape: { code: "Escape", windowsVirtualKeyCode: 27 },
  ArrowUp: { code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowDown: { code: "ArrowDown", windowsVirtualKeyCode: 40 },
};

test("接入账号的平台列表（真浏览器）", { skip, timeout: 90e3 }, async () => {
  core.migrate();
  const adapters = ["bilibili", "douyin", "shipinhao", "tiktok", "tiktok-api", "xiaohongshu", "youtube"].map((platform) => ({ platform, adapter: { ready: () => null } }));
  const handlers = createCoreHandlers({ adapters, offline: true, log: () => {} });
  const group = store.addGroup({ name: "列表组" });
  store.useGroup(group.id);
  handlers["account.add"]({ platform: "bilibili", name: "主号", group: group.id });
  const daemon = await startDaemon({ handlers, offline: true, runQueue: false, port: 0, socketPath: join(HOME, "p.sock"), log: () => {} });
  let tab = null;
  try {
    tab = await driver.openAccount({ accountId: `add-picker-${process.pid}`, url: `http://127.0.0.1:${daemon.port}/system`, headless: true });
    const width = (w) => tab.send("Emulation.setDeviceMetricsOverride", { width: w, height: 900, deviceScaleFactor: 1, mobile: false });
    const press = async (key) => {
      const { text, ...rest } = KEYS[key];
      await tab.send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key, ...rest, ...(text ? { text } : {}) });
      await tab.send("Input.dispatchKeyEvent", { type: "keyUp", key, ...rest });
      await new Promise((r) => setTimeout(r, 80));
    };
    const state = () => tab.eval(`(() => {
      const b = document.getElementById("add-platform");
      return { open: b.getAttribute("aria-expanded") === "true", shown: b.innerText.trim(), active: b.getAttribute("aria-activedescendant"), focused: document.activeElement === b };
    })()`);

    await tab.waitFor(`document.querySelector("[data-addopen]")`, [], { timeout: 25e3, what: "接入账号按钮" });
    await tab.eval(`document.querySelector("[data-addopen]").click()`);
    await tab.waitFor(`document.getElementById("add-platform")`, [], { timeout: 10e3, what: "平台按钮" });

    // Tab 到达：从右上角「接入账号」按一次。
    await tab.eval(`document.querySelector("[data-addopen]").focus()`);
    await press("Tab");
    assert.equal((await state()).focused, true, "Tab 到达平台按钮");

    for (const key of ["Enter", " ", "ArrowDown", "ArrowUp"]) {
      await press(key);
      assert.deepEqual(await state(), { open: true, shown: "抖音", active: "add-pf-douyin", focused: true }, `${JSON.stringify(key)} 打开且保持打开`);
      await press("Escape");
      assert.deepEqual(await state(), { open: false, shown: "抖音", active: null, focused: true });
    }

    await press("Enter");
    await press("ArrowUp");
    assert.equal((await state()).active, "add-pf-douyin", "跳过已接入的 B 站");
    await press("ArrowDown");

    // 整页重画（从列表外壳里触发页面自己的 draw，不算点外面）。
    await tab.eval(`(() => {
      window.__old = document.getElementById("add-platform");
      const x = document.createElement("button"); x.dataset.details = "";
      document.querySelector("[data-pfsel]").appendChild(x); x.click();
    })()`);
    assert.equal(await tab.eval(`window.__old.isConnected`), false, "确实整页重画过");
    assert.deepEqual(await state(), { open: true, shown: "抖音", active: "add-pf-shipinhao", focused: true });

    // 读屏读到的：名字、当前值、每一项的名字 / 选中 / 不可选；标志不重复念。
    const { nodes } = await tab.send("Accessibility.getFullAXTree", {});
    const alive = nodes.filter((n) => !n.ignored);
    const prop = (n, name) => n.properties?.find((p) => p.name === name)?.value?.value;
    const combo = alive.find((n) => n.role?.value === "combobox");
    assert.equal(combo.name.value, "要接入的平台");
    assert.equal(combo.value?.value?.trim(), "抖音");
    const options = alive.filter((n) => n.role?.value === "option");
    assert.deepEqual(options.map((n) => n.name.value.replace(/\s+/g, " ").trim()), ["B站 已接入", "抖音", "视频号", "TikTok（网页登录）", "TikTok（官方接口）", "小红书", "YouTube"]);
    assert.deepEqual(options.map((n) => Boolean(prop(n, "disabled"))), [true, false, false, false, false, false, false]);
    assert.deepEqual(options.map((n) => Boolean(prop(n, "selected"))), [false, true, false, false, false, false, false]);
    const byId = new Map(nodes.map((n) => [n.nodeId, n]));
    const under = (n) => [n, ...(n.childIds ?? []).flatMap((id) => (byId.has(id) ? under(byId.get(id)) : []))];
    const listbox = alive.find((n) => n.role?.value === "listbox");
    const inside = [combo, listbox].flatMap(under).filter((n) => !n.ignored);
    assert.equal(inside.filter((n) => ["image", "img"].includes(n.role?.value)).length, 0, "按钮和列表里的标志不进读屏");

    await press("Enter");
    assert.deepEqual(await state(), { open: false, shown: "视频号", active: null, focused: true });

    // 点空白处：关闭、不改选择、焦点回按钮。
    await press("Enter");
    await press("ArrowDown");
    const point = await tab.eval(`(() => { const r = document.querySelector("main h1").getBoundingClientRect(); return { x: r.x + 4, y: r.y + 4 }; })()`);
    for (const type of ["mousePressed", "mouseReleased"]) await tab.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(await state(), { open: false, shown: "视频号", active: null, focused: true });

    // Tab 离开：收起并走到账号名。
    await press("Enter");
    await press("Tab");
    assert.equal((await state()).open, false);
    assert.equal(await tab.eval(`document.activeElement.id`), "add-name");

    for (const w of [1360, 390]) {
      await width(w);
      await tab.eval(`document.getElementById("add-platform").click()`);
      const box = await tab.eval(`(() => {
        const rect = (el) => el.getBoundingClientRect();
        const list = rect(document.getElementById("add-platform-list"));
        const targets = [document.getElementById("add-platform"), ...document.querySelectorAll("[data-pfopt]")].map(rect);
        return { left: list.left, right: list.right, client: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth,
          minHeight: Math.min(...targets.map((r) => r.height)), minWidth: Math.min(...targets.map((r) => r.width)),
          badges: [document.getElementById("add-platform"), ...document.querySelectorAll("[data-pfopt]")].every((el) => el.querySelector(".pf").getBoundingClientRect().width === 20) };
      })()`);
      assert.ok(box.scroll <= box.client, `${w} 宽页面不横向溢出 ${JSON.stringify(box)}`);
      assert.ok(box.left >= 0 && box.right <= box.client, `${w} 宽列表在视口内 ${JSON.stringify(box)}`);
      assert.ok(box.minHeight >= 44 && box.minWidth >= 44, `${w} 宽触控目标 ${JSON.stringify(box)}`);
      assert.ok(box.badges, "每一项和按钮上的标志都画出来了");
      if (process.env.VK_PICKER_SHOTS) (await import("node:fs")).writeFileSync(join(process.env.VK_PICKER_SHOTS, `picker-${w}.png`), await tab.screenshot());
      await tab.eval(`document.getElementById("add-platform").click()`);
    }

    // ACC-v2-sys-12「截图钉住后两种」：上面是还有可接的；这里是都接上了。
    // TikTok 两种接法算一个，所以只接 tiktok 就够。
    for (const platform of ["douyin", "shipinhao", "tiktok", "xiaohongshu", "youtube"]) handlers["account.add"]({ platform, name: "主号", group: group.id });
    await width(1360);
    await tab.goto(`http://127.0.0.1:${daemon.port}/system#tab=accounts`);
    await tab.send("Page.reload", {});
    await tab.waitFor(`document.querySelectorAll("main [data-acc]").length === 6`, [], { timeout: 25e3, what: "六个账号" });
    await tab.eval(`document.querySelector("[data-addopen]").click()`);
    assert.match(await tab.eval(`document.getElementById("addrow").innerText`), /这个组能接的平台都接上了/);
    assert.equal(await tab.eval(`document.querySelectorAll("#add-platform, [data-add]").length`), 0);
    if (process.env.VK_PICKER_SHOTS) (await import("node:fs")).writeFileSync(join(process.env.VK_PICKER_SHOTS, "picker-all-taken.png"), await tab.screenshot());
  } finally {
    await tab?.close?.().catch(() => {});
    await Promise.all([driver.closeAllAccounts({ shutdown: true }), daemon.close()]);
  }
});
