// ACC-v3-fid-12 · 同一件事各处说法一致：
//   ① 作品列表「最好的一条」和数据页同一作品的倍数一致（同一个「平时」口径）
//   ② 成片还没有平台稿时，成片列表不写「已发布」，和页头「还没有平台稿」是同一句
//   ③ 系统页页头只合计四个分段，今天页单独处理平台稿
// 数据用 hifabu demo seed 的演示数据（发布没挂成片，正是之前对不上的那种）。
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";

process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-consistency-"));
const { seedDemoAsync } = await import("../../../scripts/demo-seed.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const store = await import("../src/store.mjs");
const core = await import("../src/index.mjs");

const handlers = createCoreHandlers({ adapters: [], log: () => {} });
const PUB = (f) => readFileSync(new URL(`../../web/public/${f}`, import.meta.url), "utf8");
const PROBLEM = ["failed", "blocked", "expired"];

before(async () => {
  await seedDemoAsync();
});

test("① 作品列表「最好的一条」的倍数 = 数据页同一作品里最大的倍数", () => {
  const works = handlers["work.list"]({}).works ?? handlers["work.list"]({});
  const rows = handlers["stats.works"]({}).rows;
  const byWork = new Map();
  for (const r of rows) {
    const m = r.baseline?.multiple;
    if (m == null) continue;
    byWork.set(r.workId, Math.max(byWork.get(r.workId) ?? -Infinity, m));
  }
  assert.ok(byWork.size >= 3, "演示数据里至少三个作品有倍数");
  for (const [workId, top] of byWork) {
    const w = works.find((x) => x.id === workId);
    assert.ok(w, `作品列表里有 ${workId}`);
    const best = Math.max(...(w.compared ?? []).map((c) => c.multiple));
    assert.equal(best, top, `${w.title}：列表 ${best} 倍，数据页 ${top} 倍`);
  }
});

test("② 没有平台稿的成片：状态是「还没有平台稿」，成片列表不写「已发布」", () => {
  const work = store.createWork({ title: "还没拆平台稿的作品", assetPath: "/tmp/none.mp4" });
  const view = store.showWork(work.id);
  assert.ok(view.cuts.length >= 1);
  for (const c of view.cuts) {
    assert.equal(c.publishes.length, 0);
    assert.equal(c.status.key, "none");
    assert.equal(c.status.label, "还没有平台稿");
  }
  assert.equal(view.status.label, "还没有平台稿", "页头用的就是这一句");
  // 页面：没有平台稿的成片先判这一条，才轮到「已发布」。
  const src = PUB("panel.js");
  const at = src.indexOf("!c.publishes.length");
  assert.ok(at > 0 && at < src.indexOf('["pub", "已发布"]', at), "成片步骤条先判没有平台稿");
});

test("③ ACC-problems-01/07 系统页计数只合计分段，平台稿不发后今天待办少一件", () => {
  const group = store.currentGroup();
  const today = () => handlers.today({ group: group.id });
  const before = today();
  const failed = before.problems.find((p) => PROBLEM.includes(p.state));
  assert.ok(failed, "演示数据包含可选择不发的平台稿");
  const sys = PUB("system.html");
  const draw = sys.match(/  function draw\(\) \{[\s\S]*?\n  \}/)[0];
  const render = (today) => {
    const main = { innerHTML: "" };
    vm.runInNewContext(`${draw}; draw();`, {
      main, document: {}, VK: { current: () => group, loginState: () => ({ key: "bad" }) },
      ui: { tab: "devices", accounts: [{}], today }, TABS: [["accounts", "账号"], ["plan", "发布方案"], ["devices", "设备"], ["notify", "通知"]],
      publisherOffline: () => false, neverLoggedIn: () => false, deviceTodo: () => 2, fsTodo: () => 1,
      tabDevices: () => "", tabNotify: () => "", syncGeoPoll() {}, syncFsPoll() {},
    });
    return main.innerHTML;
  };
  const initial = render(before);
  assert.match(initial, /有 4 件事要处理/);
  assert.match(initial, />账号 1<.*>设备 2<.*>通知 1</s);
  assert.doesNotMatch(sys, /最近出的问题|data-retry|\/api\/runs/);
  handlers["publish.drop"]({ publishId: failed.publishId });
  const after = today();
  assert.equal(after.problems.length, before.problems.length - 1);
  assert.equal(after.awaiting.length, before.awaiting.length);
  assert.ok(!after.problems.some((p) => p.publishId === failed.publishId));
  assert.equal(render(after), initial);
});

test("ACC-problems-01 浏览器把系统页旧片段转到今天并保留查询参数", () => {
  const script = PUB("system.html").match(/<script>\s*([\s\S]+?)<\/script>/)[1];
  let destination;
  vm.runInNewContext(script, { location: { hash: "#problems", search: "?group=ai", replace: (url) => { destination = url; } } });
  assert.equal(destination, "/today?group=ai");
});

test("fid-11/13/14 页面里的文案与细节", () => {
  const sys = PUB("system.html");
  const cloudCopy = sys.match(/function cloudContent\(\) \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(cloudCopy, /在这台电脑上做片、发布都不需要登录/, "Hifabu 未登录状态沿用定稿文案");
  // ACC-layout-08：位置变了的提示按设计原句写「这台电脑的网络位置变了」。
  assert.doesNotMatch(sys.replace(cloudCopy, "").replace("这台电脑的网络位置变了", ""), /这台电脑/, "发布机文案写设备名");
  assert.doesNotMatch(sys, /这台发布机现在/);
  assert.doesNotMatch(PUB("today.html"), /小红书每条单独确认。<\/div>/);
  assert.doesNotMatch(PUB("works.html"), /日历只看不改/);
  // ACC-confirm-fb-07 取代了底栏开关：没有开关，也就没有「选了现在发 → 时间列整列写现在发」。
  assert.doesNotMatch(PUB("panel.js"), /mode === "now" && batch\.includes\(p\)/, "底栏没有预约发 | 现在发开关");
  assert.equal(handlers["machine.status"]({}).name, "发布机", "没起名叫「发布机」，不是主机名");
  const panel = PUB("panel.js");
  assert.match(panel, /noCover/, "封面为空不请求 ?cover=1");
  assert.match(panel, /data-sep/, "没时长时不出现孤立的「·」");
});

test("④ ACC-v3-fid-14 数据页每一条都有成片名（平台稿没记 cut_id 时用作品唯一那支成片）", () => {
  for (const range of ["all", "30d"]) {
    const rows = handlers["stats.works"]({ range }).rows;
    const missing = rows.filter((r) => !r.cutTitle && (r.cutCount ?? 0) === 1);
    assert.deepEqual(missing.map((r) => r.title), [], `${range}：只有一支成片的作品行都该带成片名`);
  }
});

test("⑤ ACC-v3-fid-11 系统页没有写在普通引号里的 ${} 模板（会原样显示）", () => {
  const src = PUB("system.html");
  const bad = src.split("\n").filter((l) => /(?<![`])'[^'`\n]*\$\{[^'`\n]*'/.test(l) && !/`/.test(l));
  assert.deepEqual(bad, []);
  assert.ok(!src.includes(`'<div class="sub">\${`) && !src.includes(`' disabled title="\${`), "离线提示的模板要用反引号");
});
