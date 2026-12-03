import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const gate = fileURLToPath(new URL("../../../scripts/design-check.mjs", import.meta.url));
const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const exec = promisify(execFile);

test("ACC-touch-01 触控闸门检查宽高，正文行内链接除外", {
  skip: !existsSync(chrome) && "设计闸门的运行时检查需要 macOS Chrome",
}, async (t) => {
  const fixture = `
    <style>
      .target { display: inline-block; box-sizing: border-box; width: 32px; height: 32px }
      .narrow { width: 30px }
      .short { height: 31px }
    </style>
    <a id="cancel" class="target narrow" href="/cancel">取消</a>
    <a id="exact" class="target" href="/cancel">取消</a>
    <p>见<a id="prose" href="/help">说明</a>了解详情。</p>
    <ul><li>见<a id="list-prose" href="/help">说明</a>了解详情。</li></ul>
    <p><a id="standalone" href="/cancel">取消</a></p>
    <button class="target short">好</button>
    <span id="role-button" class="target narrow" role="button" tabindex="0">返回</span>
    <span id="role-switch" class="target narrow" role="switch" aria-checked="false" tabindex="0">自动更新</span>
    <p>点<a id="button-link" href="/cancel" role="button">取消</a>返回。</p>
    <input id="narrow-input" class="target narrow" aria-label="搜索">
    <button id="hidden" class="target narrow" style="visibility: hidden">好</button>`;
  const server = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><body>${
      req.url === "/system.html" ? fixture : ""
    }</body>`);
  }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;

  await assert.rejects(exec(process.execPath, [gate, "--json", "--url", url], { timeout: 60_000 }), (error) => {
    assert.equal(error.code, 1, error.stderr);
    const report = JSON.parse(error.stdout);
    assert.equal(report.ok, false);
    assert.deepEqual(report.warnings, []);
    assert.equal(report.problems.length, 12);
    for (const { kind, msg } of report.problems) {
      assert.equal(kind, "tap-target");
      assert.match(msg, /^system\.html @(1360|390)\b/);
      assert.match(msg, /#cancel 30×32px/);
      assert.match(msg, /button\.target\.short 32×31px/);
      assert.match(msg, /#narrow-input 30×32px/);
      assert.match(msg, /#standalone [\d.]+×[\d.]+px/);
      assert.match(msg, /#role-button 30×32px/);
      assert.match(msg, /#role-switch 30×32px/);
      assert.match(msg, /#button-link [\d.]+×[\d.]+px/);
      assert.doesNotMatch(msg, /#(?:exact|prose|list-prose|hidden)\b/);
    }
    return true;
  });
});
