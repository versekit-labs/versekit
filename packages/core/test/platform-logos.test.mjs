// 平台标志图形（#683，ACC-layout-01）：logos 资源、README 规则、字面删除汉字方块、各页无障碍标志与静态服务。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";

const WEB = new URL("../../web/public/", import.meta.url);
const LOGOS = new URL("../../web/public/logos/", import.meta.url);
const readWeb = (file) => readFileSync(new URL(file, WEB), "utf8");
const REQUIRED_LOGOS = ["bilibili", "douyin", "tiktok", "xiaohongshu", "youtube", "shipinhao"];

function loadPanel() {
  const win = {
    VK: { works: async () => ({ works: [] }), media: (id) => `/media/${id}`, parseTags: () => [], snapshot: () => ({ accounts: [] }) },
    addEventListener() {},
  };
  const doc = { addEventListener() {}, querySelectorAll: () => [], querySelector: () => null, documentElement: {}, body: null };
  const sandbox = vm.createContext({ window: win, document: doc, MutationObserver: class { observe() {} }, console });
  vm.runInContext(readWeb("panel.js"), sandbox);
  return win.VKPanel({ opened: new Set(), ver: new Map(), mode: new Map() });
}

function collectBadges(html) {
  return [...html.matchAll(/<span\b([^>]*\bclass="[^"]*\bpf\b[^"]*"[^>]*)>([\s\S]*?)<\/span>/g)].map((m) => ({
    attrs: m[1],
    inner: m[2],
  }));
}

function assertAllBadgesUseLogos(html, label) {
  const badges = collectBadges(html);
  assert.ok(badges.length > 0, `${label} 应该渲染至少一个平台标志`);
  const index = new Set(JSON.parse(readFileSync(new URL("index.json", LOGOS), "utf8")));
  for (const { attrs, inner } of badges) {
    assert.equal(inner.trim(), "", `${label} 的平台标志里不能再有单个汉字或字母：${attrs}`);
    assert.match(attrs, /\brole="img"/, `${label} 的平台标志必须带 role="img"`);
    const aria = attrs.match(/\baria-label="([^"]+)"/)?.[1] ?? "";
    assert.ok(aria.length > 0, `${label} 的平台标志必须带非空 aria-label`);
    const logo = attrs.match(/\bdata-logo="([^"]+)"/)?.[1] ?? "";
    assert.ok(index.has(logo), `${label} 的 data-logo="${logo}" 必须在 logos/index.json 中`);
    assert.match(attrs, new RegExp(`--logo:url\\(/logos/${logo}\\.svg\\)`), `${label} 的标志样式应指向 /logos/${logo}.svg`);
  }
}

test("ACC-layout-01 logos 目录包含六个主要平台的 SVG 与 index.json，README 改为通用标志图形", () => {
  const index = JSON.parse(readFileSync(new URL("index.json", LOGOS), "utf8"));
  assert.ok(Array.isArray(index), "index.json 应为文件名数组");
  for (const name of REQUIRED_LOGOS) {
    assert.ok(index.includes(name), `index.json 缺少 ${name}`);
  }
  for (const name of index) {
    const url = new URL(`${name}.svg`, LOGOS);
    assert.ok(existsSync(url), `缺少标志文件 logos/${name}.svg`);
    const svg = readFileSync(url, "utf8");
    assert.match(svg, /<!--[^>]*source:[^>]*license:/, `${name}.svg 应保留来源与许可注释`);
    assert.match(svg, /<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]*viewBox="0 0 24 24"/, `${name}.svg 应是 24x24 SVG`);
    assert.match(svg, /<path\b[^>]*\bd="[^"]+"/, `${name}.svg 应含路径`);
  }
  const readme = readFileSync(new URL("README.md", LOGOS), "utf8");
  assert.match(readme, /通用的平台标志图形/);
  assert.match(readme, /Simple Icons/);
  assert.match(readme, /CC0/);
  assert.doesNotMatch(readme, /只放各平台品牌资源页的正式文件|不要用第三方图标库|冒充/);
});

test("ACC-layout-01 字面检查：原来生成汉字方块的代码已删除", () => {
  const panel = readWeb("panel.js");
  const works = readWeb("works.html");
  const css = readWeb("app.css");
  assert.doesNotMatch(panel, /\bpfOf\b/, "panel.js 不再保留 pfOf");
  assert.doesNotMatch(panel, /\["[小抖视BTY官公]",/, "panel.js 不再有单字映射");
  assert.doesNotMatch(panel, /slice\(0,\s*1\)/, "panel.js 不再截单字回落");
  assert.doesNotMatch(panel, /upgradeLogos|回落字母徽章/, "panel.js 不再做字母回落升级");
  assert.doesNotMatch(works, /\bpfOf\b/, "works.html 不再使用 pfOf");
  assert.doesNotMatch(works, /<span class="pf \$\{cls\}"/, "works.html 周视图不再手拼汉字方块");
  assert.doesNotMatch(css, /\.pf\.lg\b|回落字母/, "app.css 直接画标志，不再有 .pf.lg 切换");
  assert.match(css, /\.pf\.err\{[^}]*display:inline-flex/, ".pf.err 不应被后面的 .err{display:flex} 覆盖成块级");
  for (const cls of ["xhs", "dy", "tk", "yt", "bili", "sph", "mp", "web"]) {
    assert.match(css, new RegExp(`\\.pf\\.${cls}\\b[^}]*--logo:url\\("/logos/[a-z]+\\.svg"\\)`), `app.css 应为 .pf.${cls} 定义 --logo`);
  }
});

test("ACC-layout-01 pfBadge 为全部平台生成带无障碍标签的标志图形，不含单字", () => {
  const panel = loadPanel();
  const expected = [
    ["bilibili", "B站", "bilibili"],
    ["douyin", "抖音", "douyin"],
    ["tiktok", "TikTok", "tiktok"],
    ["tiktok-api", "TikTok", "tiktok"],
    ["xiaohongshu", "小红书", "xiaohongshu"],
    ["youtube", "YouTube", "youtube"],
    ["shipinhao", "视频号", "shipinhao"],
    ["web", "官网", "web"],
    ["gongzhonghao", "公众号", "gongzhonghao"],
    ["custom", "custom", "web"],
  ];
  for (const [key, name, file] of expected) {
    for (const [state, tip] of [["", ""], ["off", "还没发"], ["err", "出了问题"]]) {
      const html = panel.pfBadge(key, state, tip);
      assertAllBadgesUseLogos(html, `pfBadge(${key}, ${state})`);
      const label = tip ? `${name}：${tip}` : name;
      assert.match(html, new RegExp(`aria-label="${label}"`));
      assert.match(html, new RegExp(`data-logo="${file}"`));
      if (state) assert.match(html, new RegExp(`class="pf [^"]*\\b${state}\\b`));
    }
  }
});

test("ACC-layout-01 今天、作品（列表与周视图）、作品页、数据页、系统页均用标志而非汉字方块", async () => {
  const now = Date.now();
  const platforms = ["xiaohongshu", "douyin", "shipinhao", "bilibili", "tiktok", "tiktok-api", "youtube"];
  const publishes = platforms.map((platform, i) => ({
    id: `p_${i}`, platform, state: i === 0 ? "published" : i === 1 ? "failed" : "pending_confirm",
    title: `标题 ${platform}`, accountName: "演示号",
    scheduledAt: now + (i + 1) * 3600e3, publishedAt: i === 0 ? now - 86400e3 : null,
    error: i === 1 ? { code: "network", message: "网络超时" } : null,
    play24h: i === 0 ? 1200 : null, baselineMedian: i === 0 ? 600 : null, multiple: i === 0 ? 2.0 : null,
  }));
  const work = {
    id: "w1", title: "演示作品", createdAt: now - 3600e3, status: { key: "awaiting_confirm", label: "等你确认" },
    cuts: [{ id: "c1", title: "中文竖屏", versions: [{ id: "v1", language: "中文" }], publishes }],
  };

  async function renderPage(file, { routes = {}, hash = "", search = "" } = {}) {
    const byId = new Map();
    const makeEl = () => ({ innerHTML: "", textContent: "", hidden: false, value: "", addEventListener() {}, querySelectorAll: () => [], querySelector: () => null });
    const getEl = (id) => {
      if (!byId.has(id)) byId.set(id, makeEl());
      return byId.get(id);
    };
    const win = { addEventListener() {} };
    const doc = {
      readyState: "loading", title: "",
      getElementById: getEl, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null, documentElement: {},
    };
    const loc = { pathname: `/${file.replace(/\.html$/, "")}`, search, hash, replace() {} };
    const sandbox = vm.createContext({
      window: win, document: doc, location: loc, history: { replaceState() {} },
      URL, URLSearchParams, console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
      MutationObserver: class { observe() {} },
      CSS: { escape: (x) => x },
      async fetch(path) {
        const key = String(path).split("?")[0];
        if (routes[key]) return { ok: true, status: 200, json: async () => routes[key]() };
        if (key === "/api/bootstrap") return { ok: true, status: 200, json: async () => ({ current: { id: "g1", name: "演示组" }, groups: [{ id: "g1", name: "演示组" }], accounts: [] }) };
        return { ok: true, status: 200, json: async () => ({}) };
      },
    });
    for (const js of ["api.js", "shell.js", "panel.js"]) vm.runInContext(readWeb(js), sandbox);
    const scripts = [...readWeb(file).matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    for (const code of scripts) await vm.runInContext(code, sandbox);
    return [...byId.values()].map((n) => n.innerHTML).join("\n");
  }

  const todayHtml = await renderPage("today.html", {
    routes: {
      "/api/today": () => ({
        awaiting: [{ workId: "w1", title: "演示作品", cuts: work.cuts }],
        problems: [{ publishId: "p_1", workId: "w1", cutId: "c1", workTitle: "演示作品", platform: "douyin", state: "failed", error: { message: "网络超时" } }],
        scheduled: [{ publishId: "p_2", workId: "w1", workTitle: "演示作品", platform: "bilibili", scheduledAt: now + 7200e3 }],
        results: [{ workId: "w1", cutId: "c1", workTitle: "演示作品", cutTitle: "中文竖屏", platform: "xiaohongshu", publishedAt: now - 86400e3, play24h: 1200, baselineMedian: 600, multiple: 2.0, verdictLabel: "比平时好" }],
        relogin: [{ accountId: "a_sph", platform: "shipinhao", text: "视频号要重新扫码" }],
      }),
      "/api/works": () => ({ works: [{ id: "w1", coverVersionId: "v1" }] }),
      "/api/works/w1": () => ({ work }),
    },
  });
  assertAllBadgesUseLogos(todayHtml, "today.html");

  const workHtml = await renderPage("work.html", {
    search: "?id=w1",
    routes: { "/api/works/w1": () => ({ work }) },
  });
  assertAllBadgesUseLogos(workHtml, "work.html");

  const worksListHtml = await renderPage("works.html", {
    routes: {
      "/api/works": () => ({
        works: [{
          id: "w1", title: "演示作品", createdAt: now, status: { key: "awaiting_confirm" },
          platformList: platforms.map((platform, i) => ({ platform, state: i === 0 ? "published" : i === 1 ? "failed" : "pending_confirm" })),
          compared: [{ platform: "xiaohongshu", multiple: 2.0, verdictLabel: "比平时好" }],
        }],
      }),
    },
  });
  assertAllBadgesUseLogos(worksListHtml, "works.html (list)");

  const worksWeekHtml = await renderPage("works.html", {
    hash: "#view=week",
    routes: {
      "/api/works": () => ({ works: [] }),
      "/api/publishes": () => ({
        rows: platforms.map((platform, i) => ({
          id: `r_${i}`, workId: "w1", cutId: "c1", title: "演示作品", cutTitle: "中文竖屏", cutCount: 1,
          platform, at: now, cal: i === 0 ? "pub" : "wait", calLabel: i === 0 ? "已发布" : "等你确认",
        })),
        quota: [],
      }),
    },
  });
  assertAllBadgesUseLogos(worksWeekHtml, "works.html (week)");

  const dataHtml = await renderPage("data.html", {
    routes: {
      "/api/stats/works": () => ({
        rows: [
          { workId: "w1", cutId: "c1", title: "演示作品", cutTitle: "中文竖屏", platform: "youtube", publishedAt: now - 86400e3, baseline: { play24h: 2400, baselineMedian: 600, multiple: 4.0, verdict: "better", verdictLabel: "比平时好" } },
          { workId: "w1", cutId: "c1", title: "演示作品", cutTitle: "中文竖屏", platform: "bilibili", publishedAt: now - 86400e3, baseline: { play24h: 200, baselineMedian: 800, multiple: 0.25, verdict: "worse", verdictLabel: "比平时差" } },
        ],
      }),
      "/api/works": () => ({ works: [{ id: "w1", coverVersionId: "v1" }] }),
    },
  });
  assertAllBadgesUseLogos(dataHtml, "data.html");

  // system.html：直接用 panel.pfBadge 验证系统页账号与发布方案使用的 pfn 渲染。
  const panel = loadPanel();
  const sysHtml = platforms.map((p) => `<span class="pfn">${panel.pfBadge(p)}${panel.pfName(p)}</span>`).join("");
  assertAllBadgesUseLogos(sysHtml, "system.html");
});

test("ACC-layout-01 离线服务以 image/svg+xml 提供全部平台标志文件和 index.json", async () => {
  const home = mkdtempSync(join(tmpdir(), "vk-logos-http-"));
  const prevHome = process.env.HIFABU_HOME;
  process.env.HIFABU_HOME = home;
  let daemon;
  const core = await import("../src/index.mjs");
  try {
    const { createCoreHandlers } = await import("../src/handlers.mjs");
    const { startDaemon } = await import("../src/daemon.mjs");
    core.migrate();
    daemon = await startDaemon({ handlers: createCoreHandlers({ adapters: [] }), port: 0, offline: true, log: () => {} });
    const base = `http://127.0.0.1:${daemon.port}`;
    const idxRes = await fetch(`${base}/logos/index.json`);
    assert.equal(idxRes.status, 200);
    const list = await idxRes.json();
    for (const name of REQUIRED_LOGOS) assert.ok(list.includes(name), `HTTP index.json 缺少 ${name}`);
    for (const name of list) {
      const res = await fetch(`${base}/logos/${name}.svg`);
      assert.equal(res.status, 200, `/logos/${name}.svg 应返回 200`);
      assert.match(res.headers.get("content-type") ?? "", /image\/svg\+xml/);
      assert.match(await res.text(), /<svg\b/);
    }
  } finally {
    await daemon?.close?.();
    core.close();
    if (prevHome === undefined) delete process.env.HIFABU_HOME;
    else process.env.HIFABU_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  }
});
