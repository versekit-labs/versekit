import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startDaemon } from "../../core/src/daemon.mjs";

const publicDir = new URL("../public/", import.meta.url);
const siteDir = new URL("../../../site/", import.meta.url);

test("ACC-web-icon-01 每个页面的 head 声明两种尺寸的本地图标", async () => {
  const pages = (await readdir(publicDir)).filter((name) => name.endsWith(".html"));
  assert.ok(pages.length > 0, "没有找到本地页面");

  for (const page of pages) {
    const html = await readFile(new URL(page, publicDir), "utf8");
    const head = html.replace(/<!--[\s\S]*?-->/g, "").match(/<head\b[^>]*>([\s\S]*?)<\/head>/i)?.[1];
    assert.ok(head, `${page} 缺少 head`);
    for (const size of [32, 16]) {
      const link = `<link rel="icon" type="image/png" sizes="${size}x${size}" href="/favicon-${size}.png">`;
      assert.ok(head.includes(link), `${page} 缺少 ${link}`);
    }
  }
});

test("ACC-web-icon-01 离线服务返回与官网一致的三个图标文件", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "vk-icon-"));
  let daemon;
  t.after(async () => {
    try {
      await daemon?.close();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
  daemon = await startDaemon({ offline: true, port: 0, socketPath: join(home, "vk.sock") });

  for (const [name, type] of [
    ["favicon-32.png", "image/png"],
    ["favicon-16.png", "image/png"],
    ["favicon.ico", "image/x-icon"],
  ]) {
    const response = await fetch(`http://127.0.0.1:${daemon.port}/${name}`);
    assert.equal(response.status, 200, name);
    assert.equal(response.headers.get("content-type"), type, name);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(new URL(name, siteDir)), name);
  }
});
