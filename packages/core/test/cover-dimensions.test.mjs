import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readCoverDimensions } from "../src/cover-dimensions.mjs";

// 3 × 7 images. WebP has three ways to encode the dimensions in its headers.
const IMAGES = {
  "cover.png": "iVBORw0KGgoAAAANSUhEUgAAAAMAAAAHCAYAAADNufepAAAAEklEQVR4nGMwDv2/CoYZqMoBABkZLgZo5PyjAAAAAElFTkSuQmCC",
  "cover.jpg": "/9j//gAPTGF2YzYzLjEuMTAyAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAE0AAQEAAAAAAAAAAAAAAAAAAAAGAQEBAQAAAAAAAAAAAAAAAAAABQcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAHAAMDARIAAhIAAxIA/9oADAMBAAIRAxEAPwCdGtCAP//Z",
  "extended.webp": "UklGRl4AAABXRUJQVlA4WAoAAAAQAAAAAgAABgAAQUxQSAoAAAABB1DViAhERP8DVlA4IC4AAACwAQCdASoDAAcAAgA0JaACdLoABDAAAP7uCmf+4OP+wcf9g4/et/xbSOhSeAAA",
  "lossless.webp": "UklGRh4AAABXRUJQVlA4TBEAAAAvAoABEAfQqs70v6qBiOh/AAA=",
  "lossy.webp": "UklGRjoAAABXRUJQVlA4IC4AAACwAQCdASoDAAcAAgA0JaACdLoABDAAAP7uCmf+4OP+wcf9g4/et/xbSOhSeAAA",
};

test("ACC-cover-07 reads PNG, JPEG and WebP headers and omits unreadable dimensions", (t) => {
  const root = mkdtempSync(join(tmpdir(), "vk-cover-dimensions-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, base64] of Object.entries(IMAGES)) {
    const file = join(root, name);
    writeFileSync(file, base64, "base64");
    assert.deepEqual(readCoverDimensions(file), { width: 3, height: 7 }, name);
  }

  const file = join(root, "cover.png");
  assert.deepEqual(readCoverDimensions(file), { width: 3, height: 7 }); // Cache hit.
  const replacement = join(root, "replacement.png");
  writeFileSync(replacement, Buffer.from(IMAGES["cover.png"], "base64").subarray(0, 24));
  renameSync(replacement, file);
  assert.equal(readCoverDimensions(file), null, "truncated replacement invalidates the cached dimensions");
  assert.equal(readCoverDimensions(join(root, "missing.jpg")), null);
  assert.equal(readCoverDimensions(root), null);
});
