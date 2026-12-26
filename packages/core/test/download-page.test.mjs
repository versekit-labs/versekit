import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync,
  readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createServer as netServer } from "node:net";
import { arch, platform, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { formatBytes, renderDownloadPage, renderUnavailablePage } from "../../../site/download/render.mjs";
import { fakeRelease, installTestScope, NODE_VERSION } from "./install-fixtures.mjs";

const posixOnly = process.platform === "win32" && "runs the advertised POSIX install commands and shell release fixtures; Windows installer is covered by #1023";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const PUBLISH_SCRIPT = join(REPO, "deploy/hifabu/publish-release.mjs");
const INSTALL_TEMPLATE = join(REPO, "deploy/hifabu/install-template.sh");
const OS = platform() === "darwin" ? "darwin" : "linux";
const CPU = arch() === "arm64" ? "arm64" : "x64";
const PLATFORM = `${OS}-${CPU}`;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

function sampleManifest(overrides = {}) {
  const mkFile = (url, size, upstream) => ({ url, size, sha256: "a".repeat(64), upstream });
  return {
    schema: "hifabu.release/1",
    version: "0.3.0",
    commit: "1".repeat(40),
    releasedAt: "2026-12-01",
    app: { url: "https://hifabu.com/download/0.3.0/hifabu-app-0.3.0.tar.gz", size: 2_100_000, sha256: "b".repeat(64) },
    node: {
      version: "v26.13.1",
      files: {
        "darwin-arm64": mkFile("https://hifabu.com/download/deps/node-v26.13.1-darwin-arm64.tar.gz", 45_200_000, "https://nodejs.org/dist/v26.13.1/node-v26.13.1-darwin-arm64.tar.gz"),
        "darwin-x64": mkFile("https://hifabu.com/download/deps/node-v26.13.1-darwin-x64.tar.gz", 46_800_000, "https://nodejs.org/dist/v26.13.1/node-v26.13.1-darwin-x64.tar.gz"),
      },
    },
    components: {
      biliup: {
        version: "v0.2.4",
        files: {
          "darwin-arm64": mkFile("https://hifabu.com/download/deps/biliupR-v0.2.4-aarch64-macos.tar.xz", 5_200_000, "https://github.com/biliup/biliup-rs/releases/download/v0.2.4/biliupR-v0.2.4-aarch64-macos.tar.xz"),
        },
      },
      "lark-cli": {
        version: "1.0.97",
        files: {
          "darwin-arm64": mkFile("https://hifabu.com/download/deps/lark-cli-1.0.97-darwin-arm64.tar.gz", 10_400_000, "https://github.com/larksuite/cli/releases/download/v1.0.97/lark-cli-1.0.97-darwin-arm64.tar.gz"),
        },
      },
    },
    notes: "# Hifabu 0.3.0\n\n## 新增\n- 首个锁定版本发版，支持先校验再运行。\n- <script>alert(1)</script> 转义测试。",
    ...overrides,
  };
}

function unescapeHtml(text) {
  return text
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function visibleText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ");
}

test("ACC-release-05: 下载页全部动态字段取自清单、包含 §3.1 全部 9 块、不含 VerseKit/vk", () => {
  const manifestA = sampleManifest();
  const shaA = "c".repeat(64);
  const htmlA = renderDownloadPage({ manifest: manifestA, installSha256: shaA });

  // 1) 版本号、发布日期、大小、sha256、更新说明全部来自清单
  assert.match(htmlA, /0\.3\.0/);
  assert.match(htmlA, /2026-12-01/);
  assert.match(htmlA, /v26\.13\.1/);
  assert.match(htmlA, /~45 MB/);
  assert.match(htmlA, /约 45 MB/);
  assert.match(htmlA, /~2\.1 MB/);
  assert.match(htmlA, /~5\.2 MB/);
  assert.match(htmlA, /~10 MB/);
  assert.match(htmlA, new RegExp(shaA));
  assert.match(htmlA, /href="0\.3\.0\/SHA256SUMS"/);
  assert.match(htmlA, /href="0\.3\.0\/manifest\.json"/);
  assert.match(htmlA, /app-v0\.3\.0/);
  assert.ok(htmlA.includes('href="https://github.com/hifabu/hifabu/tree/app-v0.3.0"'), "ACC-brand-11：源码标签链接用新仓库地址");
  assert.match(htmlA, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(htmlA, /<script>alert\(1\)<\/script>/);
  assert.doesNotMatch(htmlA, /\{\{[A-Z0-9_]+\}\}/);

  // 换一份清单，版本号/大小/sha256 随之改变（证明没有手写）
  const manifestB = sampleManifest({
    version: "0.9.1",
    releasedAt: "2027-01-15",
    app: { url: "https://hifabu.com/download/0.9.1/hifabu-app-0.9.1.tar.gz", size: 3_400_000, sha256: "d".repeat(64) },
    notes: "# Hifabu 0.9.1\n\n- 更新测试说明。",
  });
  const shaB = "e".repeat(64);
  const htmlB = renderDownloadPage({ manifest: manifestB, installSha256: shaB });
  assert.doesNotMatch(htmlB, /0\.3\.0|2026-12-01|~2\.1 MB/);
  assert.match(htmlB, /0\.9\.1/);
  assert.match(htmlB, /2027-01-15/);
  assert.match(htmlB, /~3\.4 MB/);
  assert.match(htmlB, new RegExp(shaB));
  assert.match(htmlB, /https:\/\/hifabu\.com\/download\/0\.9\.1\/install\.sh/);

  // 2) 设计稿 §3.1 的 9 块都在，且第一块（hero 之后、安装之前）讲同网络
  const sectionIds = [...htmlA.matchAll(/<section\b(?![^>]*class="platform-install")[^>]*>/g)].map((m) => m[0]);
  assert.equal(sectionIds.length, 9);
  assert.match(sectionIds[0], /class="hero"/);
  assert.match(sectionIds[1], /id="network"/);
  assert.match(sectionIds[2], /id="requirements"/);
  assert.match(sectionIds[3], /id="install"/);
  assert.match(sectionIds[4], /id="contents"/);
  assert.match(sectionIds[5], /id="background-service"/);
  assert.match(sectionIds[6], /id="release"/);
  assert.match(sectionIds[7], /id="uninstall"/);
  assert.match(sectionIds[8], /id="versions"/);

  const uninstall = htmlA.match(/<section id="uninstall">([\s\S]*?)<\/section>/)[1];
  assert.match(uninstall, /hifabu service uninstall --human/);
  assert.match(uninstall, /发布机的「系统」页查看状态/);
  assert.match(uninstall, /若提示设备还在列表里，可以到<a href="\.\.\/account">「我的 Hifabu」/);
  assert.doesNotMatch(uninstall, /发布机控制台|系统 → 卸载 Hifabu|卸载后别忘了/);
  assert.match(htmlA, /同一个网络/);
  assert.match(htmlA, /com\.hifabu\.daemon/);
  assert.match(htmlA, /<details class="verify">/);
  assert.doesNotMatch(htmlA, /<details class="verify" open/);
  assert.match(htmlA, /href="versions\/"/);
  assert.match(htmlA, /href="\.\.\/account"/);
  assert.match(htmlA, /旧名，之后会改/);

  // 3) 页面上不出现 VerseKit 和独立的 vk（路径里的 .versekit/versekit 除外）
  const text = visibleText(htmlA);
  assert.doesNotMatch(text, /VerseKit/);
  assert.doesNotMatch(text, /\bvk\b/i);
  const withoutLegacyPaths = text
    .replaceAll("%USERPROFILE%\\.versekit", "")
    .replaceAll("~/.versekit/node", "")
    .replaceAll("~/.versekit/app", "")
    .replaceAll("~/.versekit/bin", "")
    .replaceAll("~/.versekit", "")
    .replaceAll("~/.config/versekit", "")
    .replaceAll("~/.local/state/versekit/", "")
    .replaceAll("~/.local/state/versekit", "");
  assert.doesNotMatch(withoutLegacyPaths, /versekit/i);

  // formatBytes 边界
  assert.deepEqual(formatBytes(512), { en: "512 B", zh: "512 B" });
  assert.deepEqual(formatBytes(12_300), { en: "~12 KB", zh: "约 12 KB" });
  assert.match(renderUnavailablePage(), /href="versions\/"/);
});

test("ACC-win-05: 下载页包含 Windows 安装说明且文档已去掉「不支持 Windows」", () => {
  const htmlA = renderDownloadPage({ manifest: sampleManifest(), installSha256: "c".repeat(64) });
  const htmlB = renderDownloadPage({ manifest: sampleManifest({ version: "0.9.1" }), installSha256: "e".repeat(64) });

  // 系统要求与去掉旧说法
  assert.match(htmlA, /Windows 10 1809 或更新、Windows 11（64 位/);
  assert.match(htmlA, /Windows 10 \(version 1809 or later\) or Windows 11/);
  assert.doesNotMatch(htmlA, /不支持 Windows|Windows is not supported/i);

  // 独立 Windows 安装块（带锚点），包含打开方式、版本锁定的可复制一行命令、不需要管理员、自动开浏览器
  const winBlock = htmlA.match(/<section id="install-windows"[^>]*>([\s\S]*?)<\/section>/)?.[1];
  assert.ok(winBlock, "下载页应包含 #install-windows 安装说明块");
  assert.match(winBlock, /右键点击开始菜单选「终端」/);
  assert.match(winBlock, /不需要管理员/);
  assert.match(winBlock, /浏览器会自动打开发布机的控制台/);
  assert.match(winBlock, /<code>irm https:\/\/hifabu\.com\/download\/0\.3\.0\/install\.ps1 \| iex<\/code>/);
  assert.match(winBlock, /data-copy="irm https:\/\/hifabu\.com\/download\/0\.3\.0\/install\.ps1 \| iex"/);
  assert.doesNotMatch(htmlA, /https:\/\/hifabu\.com\/download\/install\.ps1/);

  // 版本切换时 Windows 一行命令同步更新
  assert.match(htmlB, /<code>irm https:\/\/hifabu\.com\/download\/0\.9\.1\/install\.ps1 \| iex<\/code>/);
  assert.doesNotMatch(htmlB, /0\.3\.0\/install\.ps1/);

  // 设计文档和任务书不再写「不支持 Windows」或「不做 Windows」
  const designDoc = readFileSync(join(REPO, "docs/design/download/DESIGN.md"), "utf8");
  const surfaceBrief = readFileSync(join(REPO, ".impeccable/surfaces/site-download-index-html.md"), "utf8");
  assert.doesNotMatch(designDoc, /不支持 Windows|Windows 不支持|不做 Windows/);
  assert.doesNotMatch(surfaceBrief, /不支持 Windows|Windows 不支持|不做 Windows/);
});

test("ACC-win-08: 下载入口按系统推荐，锚点优先，静态页面保留完整步骤", () => {
  const html = renderDownloadPage({ manifest: sampleManifest(), installSha256: "c".repeat(64) });
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const ids = ["install-macos", "install-windows"];
  assert.deepEqual([...html.matchAll(/<a href="#(install-(?:macos|windows))"[^>]*>下载 (?:Mac|Windows) 版<\/a>/g)]
    .map((match) => match[1]), ids);
  assert.deepEqual([...html.matchAll(/<section id="(install-(?:macos|windows))"(?![^>]*\bhidden\b)[^>]*>[\s\S]*?<code>(?:curl|irm)\b/g)]
    .map((match) => match[1]), ids);
  assert.doesNotMatch(html, /Windows 安装说明|<a[^>]*class="primary"/);

  const cases = [
    ["Windows", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0", 0, "windows"],
    ["Mac", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.0 Safari/605.1.15", 0, "macos"],
    ["Mac, one touch point", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.0 Safari/605.1.15", 1, "macos"],
    ["iPhone", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148 Safari/604.1", 5, null],
    ["Android", "Mozilla/5.0 (Linux; Android 15) Chrome/131.0.0.0 Mobile Safari/537.36", 5, null],
    ["iPad desktop mode", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.0 Safari/605.1.15", 5, null],
    ["Linux", "Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0.0.0", 0, null],
    ["Unknown", "UnknownBrowser/1.0", 0, null],
    ["Windows client hint", "UnknownBrowser/1.0", 10, "windows", { platform: "Windows", mobile: false }],
  ];
  for (const [label, userAgent, maxTouchPoints, expected, userAgentData] of cases) {
    const recommended = new Set();
    const scrolled = [];
    const buttons = ids.map((id) => ({ id, classList: { add: () => recommended.add(id) } }));
    const steps = ids.map((id) => ({ id, scrollIntoView: () => scrolled.push(id) }));
    const group = (children) => ({
      children,
      get firstElementChild() { return children[0]; },
      prepend(node) { children.unshift(...children.splice(children.indexOf(node), 1)); },
    });
    const groups = { "download-actions": group(buttons), "install-platforms": group(steps) };
    groups["download-actions"].querySelector = (selector) => buttons.find(({ id }) => selector === `[href="#${id}"]`);
    const location = { hash: label === "Windows" ? "#install-macos" : "" };
    let onHashChange;
    runInNewContext(script, {
      navigator: { userAgent, maxTouchPoints, userAgentData },
      location,
      document: { getElementById: (id) => groups[id] ?? steps.find((step) => step.id === id), addEventListener() {} },
      window: { addEventListener(event, listener) { assert.equal(event, "hashchange"); onHashChange = listener; } },
    });
    assert.deepEqual([...recommended], expected ? [`install-${expected}`] : [], label);
    assert.equal(buttons[0].id, `install-${expected || "macos"}`, label);
    assert.equal(steps[0].id, location.hash.slice(1) || `install-${expected || "macos"}`, label);
    for (const id of ids.toReversed()) {
      const moved = steps[0].id !== id;
      scrolled.length = 0;
      location.hash = `#${id}`;
      onHashChange();
      assert.equal(steps[0].id, id, label);
      assert.deepEqual(scrolled, moved ? [id] : [], label);
      assert.deepEqual(steps.map((step) => step.id).sort(), ids, label);
    }
    location.hash = "";
    onHashChange();
    assert.equal(steps[0].id, `install-${expected || "macos"}`, label);
  }
});

test("ACC-release-05: 官网页头导航与首页链接指向下载页，插件页不链回下载页", () => {
  const home = readFileSync(join(REPO, "site/index.html"), "utf8");
  const privacy = readFileSync(join(REPO, "site/privacy/index.html"), "utf8");
  const terms = readFileSync(join(REPO, "site/terms/index.html"), "utf8");
  const plugin = readFileSync(join(REPO, "site/plugin/index.html"), "utf8");
  const downloadTemplate = readFileSync(join(REPO, "site/download/template.html"), "utf8");

  assert.match(home, /<nav[^>]*>[\s\S]*?<a href="download\/">Download<\/a>[\s\S]*?<\/nav>/);
  assert.match(home, /<footer>[\s\S]*?<a href="download\/">Download<\/a>[\s\S]*?<\/footer>/);
  assert.ok((home.match(/href="download\/"/g) ?? []).length >= 3, "首页正文、页头、页脚均应链到下载页");
  assert.match(privacy, /<nav[^>]*>[\s\S]*?<a href="\.\.\/download\/">Download<\/a>[\s\S]*?<\/nav>/);
  assert.match(privacy, /<footer>[\s\S]*?<a href="\.\.\/download\/">Download<\/a>[\s\S]*?<\/footer>/);
  assert.match(terms, /<nav[^>]*>[\s\S]*?<a href="\.\.\/download\/">Download<\/a>[\s\S]*?<\/nav>/);
  assert.match(terms, /<footer>[\s\S]*?<a href="\.\.\/download\/">Download<\/a>[\s\S]*?<\/footer>/);
  assert.match(downloadTemplate, /<nav[^>]*>[\s\S]*?<a href="\.\/" aria-current="page">Download<\/a>[\s\S]*?<\/nav>/);
  assert.doesNotMatch(plugin, /download\//, "插件页不链回下载页（DESIGN.md §3.1）");
});

test("ACC-cloud-10: 官网和两种下载页的最后一个导航项都链到 /login", () => {
  const pages = new Map(
    ["index.html", "privacy/index.html", "terms/index.html", "plugin/index.html"]
      .map((path) => [path, readFileSync(join(REPO, "site", path), "utf8")]),
  );
  pages.set("download (release)", renderDownloadPage({ manifest: sampleManifest(), installSha256: "c".repeat(64) }));
  pages.set("download (unavailable)", renderUnavailablePage());

  for (const [name, html] of pages) {
    const nav = html.match(/<header>[\s\S]*?<nav\b[^>]*>([\s\S]*?)<\/nav>/)?.[1];
    assert.ok(nav, name);
    assert.match(nav, /<a href="\/login">Sign in<\/a>\s*$/, name);
  }
});

test("ACC-release-05、ACC-sitefix-02：发布页按版本渲染，撤回时展示上一可用版且更新指针需显式指定", { skip: posixOnly }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "hifabu-pub-dl-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const primary = join(root, "primary");
  const second = join(root, "second");
  const publishDir = join(root, "published");
  const changelog = join(root, "notes.md");
  const fakeBin = join(root, "fake-bin");
  const out = join(root, "preview");
  mkdirSync(repo);
  const put = (path, data, mode) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data, { mode });
  };
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Release test", GIT_AUTHOR_EMAIL: "release@example.test",
    GIT_COMMITTER_NAME: "Release test", GIT_COMMITTER_EMAIL: "release@example.test",
    GIT_AUTHOR_DATE: "2026-12-01T09:00:00Z", GIT_COMMITTER_DATE: "2026-12-01T09:00:00Z",
  };
  const git = (...args) => execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: repo, env, encoding: "utf8" });
  git("init", "-q", "--template=", "-b", "main");
  for (const entry of ["hifabu.mjs", "vk.mjs"]) put(join(repo, "packages/cli/src", entry), "console.log('ok');\n", 0o755);
  put(join(repo, "package.json"), JSON.stringify({ type: "module", version: "0.3.0" }, null, 2) + "\n");
  git("add", ".");
  git("commit", "-qm", "init");
  git("tag", "-am", "v0.3.0", "app-v0.3.0");

  const nodeSums = [];
  const larkSums = [];
  const biliupAssets = [];
  const larkAssets = [];
  for (const [p, biliup, lark] of [
    ["darwin-arm64", "aarch64-macos", "darwin-arm64"],
    ["darwin-x64", "x86_64-macos", "darwin-amd64"],
    ["linux-arm64", "aarch64-linux", "linux-arm64"],
    ["linux-x64", "x86_64-linux", "linux-amd64"],
  ]) {
    const node = `node-v26.13.1-${p}.tar.gz`;
    const larkName = `lark-cli-1.0.97-${lark}.tar.gz`;
    const biliupName = `biliupR-v0.2.4-${biliup}.tar.xz`;
    for (const name of [node, larkName, biliupName]) put(join(primary, name), `payload-${name}\n`);
    put(join(second, biliupName), readFileSync(join(primary, biliupName)));
    nodeSums.push(`${sha(readFileSync(join(primary, node)))}  ${node}`);
    larkSums.push(`${sha(readFileSync(join(primary, larkName)))} *${larkName}`);
    larkAssets.push({ name: larkName, browser_download_url: "https://github.com/larksuite/cli/releases/download/v1.0.97/" + larkName });
    biliupAssets.push({
      name: biliupName, digest: "sha256:" + sha(readFileSync(join(primary, biliupName))),
      browser_download_url: "https://github.com/biliup/biliup-rs/releases/download/v0.2.4/" + biliupName,
    });
  }
  const windowsNode = "node-v26.13.1-win-x64.zip";
  put(join(primary, windowsNode), "payload-windows-node");
  nodeSums.push(`${sha(readFileSync(join(primary, windowsNode)))}  ${windowsNode}`);
  put(join(primary, "SHASUMS256.txt"), nodeSums.join("\n") + "\n");
  put(join(primary, "checksums.txt"), larkSums.join("\n") + "\n");
  put(join(primary, "biliup-release.json"), JSON.stringify({ tag_name: "v0.2.4", assets: biliupAssets }));
  put(join(primary, "lark-cli-release.json"), JSON.stringify({ tag_name: "v1.0.97", assets: larkAssets }));
  put(join(primary, "biliup-rs-v0.2.4-LICENSE.txt"), "MIT License\nCopyright (c) 2022 ForgQi\n");
  const windowsInstaller = join(root, "installer.ps1");
  put(windowsInstaller, "Write-Output 'installer fixture'\r\n");
  put(changelog, "# Hifabu 0.3.0\n\n- 首个锁定发版\n");
  put(join(fakeBin, "curl"), `#!${process.execPath}
const { copyFileSync } = require("node:fs");
const { basename, join } = require("node:path");
const args = process.argv.slice(2);
const url = args.at(-1);
const name = url.includes("api.github.com") ? (url.includes("/larksuite/") ? "lark-cli-release.json" : "biliup-release.json") :
  url.endsWith("/LICENSE") ? "biliup-rs-v0.2.4-LICENSE.txt" : basename(url);
copyFileSync(join(process.env.RELEASE_CURL_PRIMARY, name), args[args.indexOf("--output") + 1]);
`, 0o755);

  const invoke = (args) => spawnSync(process.execPath, [PUBLISH_SCRIPT, ...args], {
    cwd: repo, encoding: "utf8",
    env: { ...env, PATH: `${fakeBin}:${env.PATH}`, RELEASE_CURL_PRIMARY: primary },
  });
  const inputs = [
    "--deps-dir", primary, "--biliup-second-dir", second,
    "--installer-template", INSTALL_TEMPLATE, "--windows-installer", windowsInstaller, "--changelog", changelog,
  ];

  const dry = invoke(["--dry-run", "--output-dir", out, ...inputs]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.ok(existsSync(join(out, "index.html")));
  const installSha = sha(readFileSync(join(out, "0.3.0/install.sh")));
  const previewHtml = readFileSync(join(out, "index.html"), "utf8");
  assert.match(previewHtml, new RegExp(installSha));
  assert.match(previewHtml, /首个锁定发版/);

  // 候选就位时不提前改下载页，激活后才生成 index.html
  assert.equal(invoke(["--publish-dir", publishDir, ...inputs]).status, 0);
  assert.ok(!existsSync(join(publishDir, "index.html")));
  assert.equal(invoke(["--publish-dir", publishDir, "--activate", ...inputs]).status, 0);
  assert.equal(readFileSync(join(publishDir, "index.html"), "utf8"), previewHtml);
  assert.match(readFileSync(join(publishDir, "versions/index.html"), "utf8"), /0\.3\.0\/install\.ps1/);

  for (const [version, releasedAt] of [
    ["0.2.7", "2026-11-29"], ["0.2.8", "2026-11-30"], ["0.2.9", "2026-11-30"],
    ["0.3.1", "2026-12-02"],
  ]) {
    put(join(publishDir, version, "manifest.json"), JSON.stringify(sampleManifest({ version, releasedAt })));
    put(join(publishDir, version, "install.sh"), `installer for ${version}\n`);
  }
  const latestPath = join(publishDir, "latest.json");
  const initialPointer = readFileSync(latestPath);
  const withdraw = (version, ...args) => {
    const result = invoke(["--publish-dir", publishDir, "--withdraw", version, "--reason", "发现问题", ...args]);
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(join(publishDir, "index.html"), "utf8");
  };
  assert.equal(withdraw("0.2.9"), previewHtml, "撤回历史版本不应覆盖当前下载页");

  const fallbackHtml = withdraw("0.3.0");
  assert.match(fallbackHtml, /Hifabu 0\.3\.0 已撤回。请按下方步骤安装 0\.2\.8/);
  assert.match(fallbackHtml, /curl -fsSL https:\/\/hifabu\.com\/download\/0\.2\.8\/install\.sh \| bash/);
  assert.ok(fallbackHtml.includes(sha(readFileSync(join(publishDir, "0.2.8/install.sh")))));
  assert.doesNotMatch(fallbackHtml, /(?:0\.2\.9|0\.3\.[01])\/install\.sh/);
  assert.doesNotMatch(readFileSync(join(publishDir, "versions/index.html"), "utf8"), /install\.ps1/);
  assert.deepEqual(readFileSync(latestPath), initialPointer);

  const nextFallbackHtml = withdraw("0.2.8");
  assert.match(nextFallbackHtml, /0\.2\.7\/install\.sh/);
  assert.doesNotMatch(nextFallbackHtml, /0\.2\.8\/install\.sh/);
  assert.deepEqual(readFileSync(latestPath), initialPointer);

  assert.match(withdraw("0.3.0", "--replacement", "0.2.7"), /0\.2\.7\/install\.sh/);
  const replacementPointer = readFileSync(latestPath);
  assert.equal(JSON.parse(replacementPointer).version, "0.2.7");
  const withdrawnHtml = withdraw("0.2.7");
  assert.doesNotMatch(withdrawnHtml, /install\.sh/);
  assert.match(withdrawnHtml, /已撤回/);
  assert.deepEqual(readFileSync(latestPath), replacementPointer);
});

test("ACC-release-05: 页面「先校验再运行」三行命令在本地假下载源上原样跑通", { skip: posixOnly, timeout: 120000 }, async (t) => {
  const work = mkdtempSync(join(platform() === "darwin" ? "/tmp" : tmpdir(), "hifabu-dl-e2e-"));
  const home = join(work, "home");
  const scope = installTestScope(home, { dir: work });
  t.after(scope.close);
  const cwd = join(work, "run");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const port = await new Promise((resolve) => {
    const s = netServer().listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });

  // 构造假 Node + 真实程序包
  const nodeDir = join(work, "node-pkg", "node");
  mkdirSync(join(nodeDir, "bin"), { recursive: true });
  writeFileSync(join(nodeDir, "bin", "node"), `#!/bin/sh\n[ "$1" = "-v" ] && { echo ${NODE_VERSION}; exit 0; }\nexec "${process.execPath}" "$@"\n`);
  chmodSync(join(nodeDir, "bin", "node"), 0o755);
  execFileSync("tar", ["-czf", join(work, "node.tar.gz"), "-C", join(work, "node-pkg"), "node"]);

  const appDir = join(work, "app-src", "hifabu-app-0.3.0");
  mkdirSync(appDir, { recursive: true });
  const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
  pkg.version = "0.3.0";
  writeFileSync(join(appDir, "package.json"), JSON.stringify(pkg, null, 2));
  const skip = (src) => !/(^|\/)(node_modules|test|\.git)(\/|$)/.test(src);
  cpSync(join(REPO, "packages"), join(appDir, "packages"), { recursive: true, filter: skip });
  cpSync(join(REPO, "scripts"), join(appDir, "scripts"), { recursive: true, filter: skip });
  execFileSync("tar", ["-czf", join(work, "app.tar.gz"), "-C", join(work, "app-src"), "hifabu-app-0.3.0"]);

  const compDir = join(work, "comp-pkg");
  mkdirSync(compDir, { recursive: true });
  writeFileSync(join(compDir, "biliup"), "#!/bin/sh\necho biliup\n", { mode: 0o755 });
  writeFileSync(join(compDir, "lark-cli"), "#!/bin/sh\necho lark-cli\n", { mode: 0o755 });
  execFileSync("tar", ["-czf", join(work, "biliup.tar.gz"), "-C", compDir, "biliup"]);
  execFileSync("tar", ["-czf", join(work, "lark-cli.tar.gz"), "-C", compDir, "lark-cli"]);

  let files;
  const server = createServer((req, res) => {
    const body = files?.[req.url];
    if (body === undefined) return res.writeHead(404).end("not found");
    res.end(body);
  });
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}/download`;

  const env = {
    ...process.env,
    HOME: home,
    TMPDIR: home,
    HIFABU_HOME: home,
    HIFABU_PREFIX: join(home, ".versekit"),
    HIFABU_PORT: String(port),
    HIFABU_OFFLINE: "1",
    HIFABU_NO_OPEN: "1",
    HIFABU_INSTALL_TEST: "1",
    HIFABU_SERVICE_MANAGER: "detach",
    HIFABU_SERVICE_LABEL: `com.hifabu.test.dl.${process.pid}`,
    SHELL: "/bin/zsh",
  };
  const rel = fakeRelease(base, {
    version: "0.3.0",
    commit: "a".repeat(40),
    platform: PLATFORM,
    app: readFileSync(join(work, "app.tar.gz")),
    node: readFileSync(join(work, "node.tar.gz")),
    components: {
      biliup: readFileSync(join(work, "biliup.tar.gz")),
      "lark-cli": readFileSync(join(work, "lark-cli.tar.gz")),
    },
  });
  files = Object.fromEntries(Object.entries(rel).map(([k, v]) => [`/download${k}`, v]));

  const manifest = JSON.parse(rel["/0.3.0/manifest.json"]);
  const installSha = sha(Buffer.from(rel["/0.3.0/install.sh"]));
  const html = renderDownloadPage({ manifest, installSha256: installSha, publicUrl: `${base}/` });

  // 从生成的页面中直接提取「先校验再运行」三行命令并原样执行
  const match = /<pre id="verify-commands">([\s\S]*?)<\/pre>/.exec(html);
  assert.ok(match, "页面必须包含 verify-commands 三行命令");
  const lines = unescapeHtml(match[1]).trim().split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^curl -fsSLO http:\/\/127\.0\.0\.1:\d+\/download\/0\.3\.0\/install\.sh$/);
  assert.equal(lines[1], `echo "${installSha}  install.sh" | shasum -a 256 -c`);
  assert.equal(lines[2], "bash install.sh");

  const run = await scope.run("bash", ["-euo", "pipefail", "-c", lines.join("\n")], { cwd, env });
  assert.equal(run.code, 0, `stdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
  assert.match(run.stdout, /install\.sh: OK/);
  assert.match(run.stdout, /装好了/);
  assert.ok(existsSync(join(home, ".versekit", "node", "bin", "node")));
  assert.ok(existsSync(join(home, ".versekit", "app", "package.json")));
  assert.ok(!existsSync(join(home, ".versekit", "bin", "biliup")));
  assert.ok(!existsSync(join(home, ".versekit", "bin", "lark-cli")));

  const today = await fetch(`http://127.0.0.1:${port}/today`);
  assert.equal(today.status, 200);
});
