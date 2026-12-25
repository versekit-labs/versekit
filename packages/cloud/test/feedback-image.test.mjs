import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { createImageReceiver, imageMaxBytes, sanitizeFeedbackImage } from "../src/feedback-image.mjs";
import { demoPng } from "./feedback-image-fixture.mjs";

// Yellow rectangles generated locally from a solid color.
const jpeg = Buffer.from("/9j/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABwEBAQAAAAAAAAAAAAAAAAAABQgQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAQABADASIAAhEAAxEA/9oADAMBAAIRAxEAPwCxAJ/KP//Z", "base64");
const webp = Buffer.from("UklGRjgAAABXRUJQVlA4ICwAAACQAQCdASoQABAAAgA0JaACdLoAA5gA/vjCq/+Rx/+Rx/+Rx/8jj9SMMXMgAA==", "base64");
const lossless = Buffer.from("UklGRhwAAABXRUJQVlA4TBAAAAAvD8ADAAdQ//pH/wMR0f8A", "base64");
const bad = { code: "feedback_image_rejected" };

test("ACC-userfb-image-01 检查 PNG 的尺寸、CRC、解压长度、结束位置和 4 MiB 原始字节", () => {
  const png = demoPng();
  const exact = demoPng({ targetBytes: imageMaxBytes });
  assert.deepEqual(sanitizeFeedbackImage("image/png", exact), png);
  assert.throws(() => sanitizeFeedbackImage("image/png", demoPng({ targetBytes: imageMaxBytes + 1 })), bad);
  const badCrc = Buffer.from(png);
  badCrc[0x1d] ^= 1;
  for (const input of [badCrc, png.subarray(0, -1), Buffer.concat([png, Buffer.from("demo")]),
    demoPng({ width: 8192, height: 8192 }), demoPng({ data: deflateSync(Buffer.from([5, 1, 2, 3])) }),
    demoPng({ data: deflateSync(Buffer.alloc(64)) })]) {
    assert.throws(() => sanitizeFeedbackImage("image/png", input), bad);
  }
});

test("ACC-userfb-image-01 JPEG 和 WebP 检查实际类型、边界及容器结构并移除定位附加信息", () => {
  const app = Buffer.from("ffe100104578696600004750533d44454d4f", "hex");
  const withExif = Buffer.concat([jpeg.subarray(0, 2), app, jpeg.subarray(2)]);
  assert.deepEqual(sanitizeFeedbackImage("image/jpeg", withExif), jpeg);
  const brokenJpeg = Buffer.from(jpeg);
  brokenJpeg[brokenJpeg.indexOf(Buffer.from([0xff, 0xc0])) + 5] = 0xff;
  const canvas = Buffer.from("565038580a000000080000000f00000f0000", "hex");
  const exif = Buffer.from("45584946080000004750533d44454d4f", "hex");
  const extended = Buffer.concat([webp.subarray(0, 12), canvas, webp.subarray(12), exif]);
  extended.writeUInt32LE(extended.length - 8, 4);
  const clean = sanitizeFeedbackImage("image/webp", extended);
  assert.equal(clean.includes(exif), false);
  assert.equal(clean[20], 0);
  assert.deepEqual(sanitizeFeedbackImage("image/webp", clean), clean);
  assert.deepEqual(sanitizeFeedbackImage("image/webp", lossless), lossless);
  for (const [type, input] of [["image/jpeg", jpeg.subarray(0, -3)], ["image/jpeg", brokenJpeg],
    ["image/webp", webp.subarray(0, -1)], ["image/webp", jpeg], ["image/png", webp], ["image/gif", jpeg]]) {
    assert.throws(() => sanitizeFeedbackImage(type, input), bad);
  }
});

test("ACC-userfb-image-01 拒收声明长度与实际字节不符的 PNG、JPEG 和 WebP", () => {
  const png = demoPng();
  // IEND 的数据长度应为零。保留文件尾，只改长度字段。
  png.writeUInt32BE(1, png.length - 12);
  const badJpeg = Buffer.from(jpeg);
  // SOI 和 DQT 标记各占两字节，随后是 DQT 段的长度。
  badJpeg.writeUInt16BE(badJpeg.length, 4);
  const badWebp = Buffer.from(webp);
  badWebp.writeUInt32LE(badWebp.readUInt32LE(4) + 1, 4);

  assert.throws(() => sanitizeFeedbackImage("image/png", png), bad);
  assert.throws(() => sanitizeFeedbackImage("image/jpeg", badJpeg), bad);
  assert.throws(() => sanitizeFeedbackImage("image/webp", badWebp), bad);
});

test("ACC-userfb-image-01 按读到的字节给断线和失败限流，限额到期可重试", async () => {
  let now = 0;
  const receive = createImageReceiver({ clock: () => now, quotas: { accountUploadBytes: 5, totalUploadBytes: 9 } });
  const partial = new PassThrough();
  const abort = receive(partial, "demo-user", 100);
  partial.write(Buffer.alloc(4));
  partial.destroy();
  await assert.rejects(abort, { code: "feedback_image_failed" });
  const upload = (userId, bytes) => {
    const input = new PassThrough();
    const result = receive(input, userId, 100);
    input.end(Buffer.alloc(bytes));
    return result;
  };
  await assert.rejects(upload("demo-user", 2), { code: "feedback_rate_limited" });
  assert.equal((await upload("demo-other", 3)).length, 3);
  await assert.rejects(upload("demo-other", 1), { code: "feedback_rate_limited" });
  now += 600_000;
  assert.equal((await upload("demo-user", 5)).length, 5);
});

test("ACC-userfb-image-01 慢传超时后停止接收且不会返回部分图片", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const receive = createImageReceiver();
  const input = new PassThrough();
  const done = receive(input, "demo-user", imageMaxBytes);
  input.write(Buffer.from("demo"));
  const failed = assert.rejects(done, { code: "feedback_image_failed" });
  t.mock.timers.tick(12_000);
  await failed;
  assert.equal(input.isPaused(), true);
  input.destroy();
});
