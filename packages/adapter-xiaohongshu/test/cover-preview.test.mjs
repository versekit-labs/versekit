import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findChrome, openAccount, closeAccount } from "../../driver-browser/src/index.mjs";

const chrome = findChrome();

test("ACC-xhs-cover-01 用真实 CSS 背景图和 Canvas 核对封面，拒绝同为 3:4 的另一张", {
  skip: chrome ? false : "Chrome/Chromium is not installed",
  timeout: 30_000,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vk-xhs-cover-"));
  process.env.HIFABU_HOME = dir;
  process.env.HIFABU_CHROME_MOCK_KEYCHAIN = "1";
  process.env.HIFABU_TEST_CHROME_ARGS = JSON.stringify([
    "--no-sandbox", "--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND",
  ]);
  const accountId = `xhs-cover-${process.pid}`;
  t.after(async () => {
    await closeAccount(accountId);
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const source = await readFile(new URL("../src/index.mjs", import.meta.url), "utf8");
  // Exercise the same CSS source reader and pixel comparison that the adapter sends to Chrome.
  const compare = source.match(/function coverSample\([\s\S]+?(?=\nasync function setVideoCover)/)?.[0];
  assert.ok(compare, "cover matching functions are available to the offline page");
  const photos = await Promise.all(["1068", "c166"].map(async (name) => {
    const photo = new URL(`../../../.claude/skills/design-taste-frontend/assets/layout/img/photo-${name}.jpg`, import.meta.url);
    return `data:image/jpeg;base64,${(await readFile(photo)).toString("base64")}`;
  }));
  const tab = await openAccount({ accountId, headless: true, url: "about:blank" });
  const verdict = await tab.eval(`async (photos) => {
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
    const [photo, other] = await Promise.all(photos.map(async (source) => {
      const image = new Image();
      image.src = source;
      await image.decode();
      return image;
    }));
    const original = resize(photo, 1080, 1440);
    const expected = coverSample(original);
    document.body.innerHTML = '<div class="cover-plugin-preview"><div class="default"></div></div>';
    const thumbnail = document.querySelector(".cover-plugin-preview .default");
    async function matchesThumbnail(canvas) {
      thumbnail.style.backgroundImage = 'url("' + canvas.toDataURL("image/jpeg", 0.9) + '")';
      const image = await loadCoverImage(coverPreviewSource(thumbnail));
      if (!image) throw new Error("CSS background image could not be decoded");
      return sameCover(coverSample(image), expected);
    }
    const matches = [];
    for (const width of [720, 360, 180]) {
      matches.push(await matchesThumbnail(resize(original, width, width * 4 / 3)));
    }
    matches.push(await matchesThumbnail(resize(other, 720, 960)));
    return matches;
  }`, photos);
  assert.deepEqual(verdict, [true, true, true, false]);
});
