import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { promisify } from "node:util";
import { findChrome } from "../../driver-browser/src/index.mjs";

const chrome = findChrome();
const exec = promisify(execFile);

test("ACC-cover-08 用真实 Canvas 核对缩放后的照片，拒绝同为 3:4 的另一张", {
  skip: chrome ? false : "Chrome/Chromium is not installed",
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vk-xhs-cover-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const page = join(dir, "covers.html");
  const source = await readFile(new URL("../src/index.mjs", import.meta.url), "utf8");
  // The adapter serializes these two functions into the page. Exercise the same code in Chrome.
  const compare = source.match(/function coverSample\([\s\S]+?(?=\nasync function setVideoCover)/)?.[0];
  assert.ok(compare, "cover matching functions are available to the offline page");
  const photos = await Promise.all(["1068", "c166"].map(async (name) => {
    const photo = new URL(`../../../.claude/skills/design-taste-frontend/assets/layout/img/photo-${name}.jpg`, import.meta.url);
    return `<img src="data:image/jpeg;base64,${(await readFile(photo)).toString("base64")}">`;
  }));
  await writeFile(page, `<!doctype html><meta charset="utf-8">
    ${photos.join("\n")}
    <output id="verdict">pending</output>
    <script>
    ${compare}
    function resize(image, width, height) {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      context.imageSmoothingQuality = "high";
      const scale = Math.max(width / image.width, height / image.height);
      const w = image.width * scale;
      const h = image.height * scale;
      context.drawImage(image, (width - w) / 2, (height - h) / 2, w, h);
      return canvas;
    }
    window.addEventListener("load", () => {
      const [photo, other] = document.images;
      const original = resize(photo, 1080, 1440);
      const expected = coverSample(original);
      const matches = [720, 360, 180].map((width) =>
        sameCover(coverSample(resize(original, width, width * 4 / 3)), expected));
      matches.push(sameCover(coverSample(resize(other, 720, 960)), expected));
      document.getElementById("verdict").textContent = JSON.stringify(matches);
    });
    </script>`);
  const { stdout } = await exec(chrome, [
    "--headless", "--no-sandbox", "--no-first-run", "--use-mock-keychain",
    "--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND",
    `--user-data-dir=${dir}`, "--dump-dom", pathToFileURL(page).href,
  ], { timeout: 30000 });
  const verdict = stdout.match(/<output id="verdict">([^<]+)<\/output>/)?.[1];
  assert.equal(verdict, "[true,true,true,false]");
});
