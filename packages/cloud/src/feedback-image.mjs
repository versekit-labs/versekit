import { crc32, inflateSync } from "node:zlib";
import { FeedbackError } from "./feedback-store.mjs";

export const imageMaxBytes = 4 * 1024 ** 2;
export const imageTimeoutMs = 12_000;
const maxPixels = 16_000_000;
const maxSide = 8192;
const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");
const pngDepths = new Map([[0, [1, 2, 4, 8, 16]], [2, [8, 16]], [3, [1, 2, 4, 8]], [4, [8, 16]], [6, [8, 16]]]);
const pngChannels = new Map([[0, 1], [2, 3], [3, 1], [4, 2], [6, 4]]);

function requireImage(ok) {
  if (!ok) throw new FeedbackError("feedback_image_rejected");
}

function checkDimensions(width, height) {
  requireImage(width > 0 && height > 0 && width <= maxSide && height <= maxSide && width * height <= maxPixels);
}

function checkPngPixels(header, compressed) {
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const bitsPerPixel = pngChannels.get(header[9]) * header[8];
  const passes = header[12] === 0 ? [[0, 0, 1, 1]] :
    [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];
  const rows = passes.filter(([x, y]) => width > x && height > y).map(([x, y, dx, dy]) => ({
    bytes: 1 + Math.ceil(Math.ceil((width - x) / dx) * bitsPerPixel / 8),
    count: Math.ceil((height - y) / dy),
  }));
  const expected = rows.reduce((sum, { bytes, count }) => sum + bytes * count, 0);
  requireImage(expected <= 64 * 1024 ** 2);
  const input = Buffer.concat(compressed);
  let result;
  try {
    result = inflateSync(input, { maxOutputLength: expected, info: true });
  } catch {
    requireImage(false);
  }
  requireImage(result.buffer.length === expected && result.engine.bytesWritten === input.length);
  let offset = 0;
  for (const { bytes, count } of rows) {
    for (let row = 0; row < count; row++, offset += bytes) requireImage(result.buffer[offset] <= 4);
  }
}

function sanitizePng(bytes) {
  requireImage(bytes.subarray(0, 8).equals(pngSignature));
  const output = [pngSignature];
  const compressed = [];
  let header;
  let palette;
  let transparency = false;
  let dataEnded = false;
  let offset = 8;
  for (let chunks = 0; offset + 12 <= bytes.length && chunks < 4096; chunks++) {
    const start = offset;
    const size = bytes.readUInt32BE(start);
    offset += size + 12;
    requireImage(offset <= bytes.length);
    const type = bytes.toString("latin1", start + 4, start + 8);
    const data = bytes.subarray(start + 8, offset - 4);
    requireImage(/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type) &&
      crc32(bytes.subarray(start + 4, offset - 4)) === bytes.readUInt32BE(offset - 4));
    requireImage(header || type === "IHDR");
    if (compressed.length && type !== "IDAT") dataEnded = true;
    switch (type) {
      case "IHDR":
        requireImage(!header && size === 13);
        checkDimensions(data.readUInt32BE(0), data.readUInt32BE(4));
        requireImage(pngDepths.get(data[9])?.includes(data[8]) && data[10] === 0 && data[11] === 0 && data[12] <= 1);
        header = data;
        break;
      case "PLTE":
        requireImage(!palette && !transparency && !compressed.length && ![0, 4].includes(header[9]) &&
          size > 0 && size % 3 === 0 && size / 3 <= (header[9] === 3 ? 2 ** header[8] : 256));
        palette = size / 3;
        break;
      case "tRNS":
        requireImage(!transparency && !compressed.length &&
          ((header[9] === 0 && size === 2) || (header[9] === 2 && size === 6) ||
            (header[9] === 3 && size > 0 && size <= palette)));
        transparency = true;
        break;
      case "IDAT":
        requireImage(!dataEnded && (header[9] !== 3 || palette));
        compressed.push(data);
        break;
      case "IEND":
        requireImage(size === 0 && offset === bytes.length && compressed.length > 0);
        checkPngPixels(header, compressed);
        output.push(bytes.subarray(start, offset));
        return Buffer.concat(output);
      default:
        // Ancillary chunks can contain GPS, text, profiles and embedded thumbnails.
        requireImage(type[0] === type[0].toLowerCase());
        continue;
    }
    output.push(bytes.subarray(start, offset));
  }
  requireImage(false);
}

function jpegFrame(data) {
  requireImage(data.length >= 6 && data[0] === 8);
  checkDimensions(data.readUInt16BE(3), data.readUInt16BE(1));
  const count = data[5];
  requireImage([1, 3].includes(count) && data.length === 6 + 3 * count);
  const components = new Map();
  for (let i = 6; i < data.length; i += 3) {
    const h = data[i + 1] >> 4;
    const v = data[i + 1] & 15;
    requireImage(!components.has(data[i]) && h > 0 && h <= 4 && v > 0 && v <= 4 && data[i + 2] <= 3);
    components.set(data[i], data[i + 2]);
  }
  return components;
}

function jpegTables(data, marker, tables) {
  requireImage(data.length > 0);
  let offset = 0;
  while (offset < data.length) {
    const table = data[offset++];
    requireImage((table & 15) <= 3 && (table >> 4) <= 1);
    if (marker === 0xdb) {
      offset += table >> 4 ? 128 : 64;
    } else {
      requireImage(offset + 16 <= data.length);
      let available = 1;
      let symbols = 0;
      for (const count of data.subarray(offset, offset + 16)) {
        available = available * 2 - count;
        requireImage(available > 0);
        symbols += count;
      }
      requireImage(symbols > 0 && symbols <= 256);
      offset += 16 + symbols;
    }
    requireImage(offset <= data.length);
    tables.add(table);
  }
}

function jpegScanEnd(bytes, start, restartInterval) {
  let expectedRestart = 0;
  let sawData = false;
  for (let offset = start; offset < bytes.length; offset++) {
    if (bytes[offset] !== 0xff) {
      sawData = true;
      continue;
    }
    const markerStart = offset;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset];
    if (marker === 0 && offset === markerStart + 1) {
      sawData = true;
    } else if (marker >= 0xd0 && marker <= 0xd7) {
      requireImage(restartInterval && sawData && marker === 0xd0 + expectedRestart);
      expectedRestart = (expectedRestart + 1) % 8;
      sawData = false;
    } else {
      requireImage(sawData && marker !== undefined);
      return markerStart;
    }
  }
  requireImage(false);
}

function sanitizeJpeg(bytes) {
  requireImage(bytes.length >= 4 && bytes.readUInt16BE(0) === 0xffd8);
  const output = [bytes.subarray(0, 2)];
  const quantization = new Set();
  const huffman = new Set();
  const scanned = new Set();
  let components;
  let progressive;
  let restartInterval = 0;
  let offset = 2;
  for (let segments = 0; offset + 2 <= bytes.length && segments < 1024; segments++) {
    const start = offset;
    requireImage(bytes[offset++] === 0xff);
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xd9) {
      requireImage(offset === bytes.length && components && scanned.size === components.size);
      output.push(bytes.subarray(start, offset));
      return Buffer.concat(output);
    }
    requireImage(offset + 2 <= bytes.length);
    const end = offset + bytes.readUInt16BE(offset);
    requireImage(end >= offset + 2 && end <= bytes.length);
    const data = bytes.subarray(offset + 2, end);
    offset = end;
    // APPn/COM include EXIF, XMP, ICC profiles, comments and thumbnails.
    if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) continue;
    switch (marker) {
      case 0xc0:
      case 0xc1:
      case 0xc2:
        requireImage(!components);
        components = jpegFrame(data);
        progressive = marker === 0xc2;
        break;
      case 0xdb:
        jpegTables(data, marker, quantization);
        break;
      case 0xc4:
        jpegTables(data, marker, huffman);
        break;
      case 0xdd:
        requireImage(data.length === 2);
        restartInterval = data.readUInt16BE(0);
        break;
      case 0xda: {
        const count = data[0];
        requireImage(components && count > 0 && count <= components.size && data.length === 4 + count * 2);
        const [first, last, approx] = data.subarray(1 + count * 2);
        requireImage(progressive ? first <= last && last <= 63 && (first === 0 ? last === 0 : count === 1) &&
          (approx & 15) <= 13 && (approx >> 4 === 0 || (approx >> 4) === (approx & 15) + 1) :
          first === 0 && last === 63 && approx === 0);
        const selectors = new Set();
        for (let i = 1; i <= count * 2; i += 2) {
          const component = data[i];
          const table = data[i + 1];
          requireImage(components.has(component) && !selectors.has(component) &&
            (quantization.has(components.get(component)) || quantization.has(16 + components.get(component))));
          const needsDc = !progressive || (first === 0 && (approx >> 4) === 0);
          const needsAc = !progressive || first !== 0;
          requireImage((!needsDc || huffman.has(table >> 4)) && (!needsAc || huffman.has(16 + (table & 15))));
          selectors.add(component);
          if (first === 0 && approx >> 4 === 0) {
            requireImage(!scanned.has(component));
            scanned.add(component);
          } else {
            requireImage(scanned.has(component));
          }
        }
        offset = jpegScanEnd(bytes, end, restartInterval);
        break;
      }
      default:
        requireImage(false);
    }
    output.push(bytes.subarray(start, offset));
  }
  requireImage(false);
}

function webpFrame(type, data) {
  if (type === "VP8L") {
    requireImage(data.length >= 7 && data[0] === 0x2f && data[4] >> 5 === 0);
    const bits = data.readUInt32LE(1);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, alpha: Boolean(bits & 0x10000000) };
  }
  requireImage(data.length >= 11 && data.readUIntBE(3, 3) === 0x9d012a);
  const tag = data.readUIntLE(0, 3);
  requireImage(!(tag & 1) && (tag & 14) <= 6 && (tag & 16) && tag >> 5 > 0 && 10 + (tag >> 5) < data.length);
  return { width: data.readUInt16LE(6) & 0x3fff, height: data.readUInt16LE(8) & 0x3fff, alpha: false };
}

function sanitizeWebp(bytes) {
  requireImage(bytes.length >= 20 && bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.toString("latin1", 8, 12) === "WEBP" && bytes.readUInt32LE(4) === bytes.length - 8);
  const output = [];
  let canvas;
  let frame;
  let alpha;
  let offset = 12;
  const metadata = new Map([["ICCP", 32], ["EXIF", 8], ["XMP ", 4]]);
  let seenMetadata = 0;
  while (offset + 8 <= bytes.length) {
    const start = offset;
    const type = bytes.toString("latin1", start, start + 4);
    const size = bytes.readUInt32LE(start + 4);
    const end = start + 8 + size;
    offset = end + (size % 2);
    requireImage(offset <= bytes.length && (offset === end || bytes[end] === 0));
    const data = bytes.subarray(start + 8, end);
    if (metadata.has(type)) {
      const flag = metadata.get(type);
      requireImage(canvas && (canvas.flags & flag) && !(seenMetadata & flag));
      seenMetadata |= flag;
      continue;
    }
    if (type === "VP8X") {
      requireImage(start === 12 && size === 10 && (data.readUInt32BE(0) & 0xc3000000) === 0 &&
        data.readUIntBE(1, 3) === 0);
      canvas = { flags: data[0], width: data.readUIntLE(4, 3) + 1, height: data.readUIntLE(7, 3) + 1 };
      checkDimensions(canvas.width, canvas.height);
      const cleaned = Buffer.from(bytes.subarray(start, offset));
      cleaned[8] &= 16;
      output.push(cleaned);
      continue;
    }
    if (type === "ALPH") {
      requireImage(canvas && (canvas.flags & 16) && !alpha && !frame && size >= 2 && !(data[0] & 0xc0) &&
        (data[0] & 3) <= 1 && ((data[0] >> 4) & 3) <= 1);
      if (!(data[0] & 3)) requireImage(size === 1 + canvas.width * canvas.height);
      alpha = true;
    } else {
      requireImage(!frame && (type === "VP8 " || (type === "VP8L" && !alpha)));
      frame = webpFrame(type, data);
      checkDimensions(frame.width, frame.height);
    }
    output.push(bytes.subarray(start, offset));
  }
  requireImage(offset === bytes.length && frame);
  if (canvas) {
    requireImage(canvas.width === frame.width && canvas.height === frame.height &&
      Boolean(canvas.flags & 16) === Boolean(alpha || frame.alpha) && (canvas.flags & 44) === seenMetadata);
  }
  const riff = Buffer.from(bytes.subarray(0, 12));
  riff.writeUInt32LE(4 + output.reduce((sum, chunk) => sum + chunk.length, 0), 4);
  return Buffer.concat([riff, ...output]);
}

const imageReaders = new Map([["image/png", sanitizePng], ["image/jpeg", sanitizeJpeg], ["image/webp", sanitizeWebp]]);

export function sanitizeFeedbackImage(mediaType, bytes) {
  const sanitize = imageReaders.get(mediaType);
  requireImage(sanitize && bytes.length > 0 && bytes.length <= imageMaxBytes);
  return sanitize(bytes);
}

export function createImageReceiver({ clock = Date.now, quotas } = {}) {
  const windowMs = 10 * 60_000;
  const maxAccountBytes = quotas?.accountUploadBytes ?? 24 * 1024 ** 2;
  const maxTotalBytes = quotas?.totalUploadBytes ?? 256 * 1024 ** 2;
  const maxImageBytes = Math.min(imageMaxBytes, quotas?.imageBytes ?? imageMaxBytes);
  const accounts = new Map();
  let total = 0;
  let attempts = 0;
  let windowEnd = 0;
  let active = 0;
  function charge(userId, received, start = false) {
    const now = clock();
    if (now >= windowEnd) {
      windowEnd = now + windowMs;
      accounts.clear();
      total = 0;
      attempts = 0;
    }
    const account = accounts.get(userId) ?? { bytes: 0, attempts: 0 };
    if (start) {
      attempts++;
      account.attempts++;
    }
    account.bytes += received;
    total += received;
    if (attempts <= 1000 && total <= maxTotalBytes) accounts.set(userId, account);
    if (account.bytes > maxAccountBytes || total > maxTotalBytes || account.attempts > 36 || attempts > 1000) {
      throw new FeedbackError("feedback_rate_limited", { retryAt: windowEnd });
    }
  }

  return async function receiveImage(req, userId, reservedBytes) {
    if (active >= 8) throw new FeedbackError("feedback_rate_limited", { retryAt: clock() + 1000 });
    charge(userId, 0, true);
    active++;
    try {
      return await new Promise((resolve, reject) => {
        const chunks = [];
        let length = 0;
        const timer = setTimeout(onFailure, imageTimeoutMs);
        function finish(error) {
          clearTimeout(timer);
          req.off("data", onData);
          req.off("end", onEnd);
          req.off("close", onFailure);
          if (!error || req.destroyed) req.off("error", onFailure);
          if (error) {
            req.pause();
            reject(error);
          } else {
            resolve(Buffer.concat(chunks, length));
          }
        }
        function onEnd() { finish(); }
        function onFailure() { finish(new FeedbackError("feedback_image_failed")); }
        function onData(chunk) {
          try {
            charge(userId, chunk.length);
            length += chunk.length;
            requireImage(length <= maxImageBytes);
            if (length > reservedBytes) throw new FeedbackError("feedback_full");
            chunks.push(chunk);
          } catch (error) {
            finish(error);
          }
        }
        req.on("data", onData);
        req.once("end", onEnd);
        req.once("close", onFailure);
        req.once("error", onFailure);
      });
    } finally {
      active--;
    }
  };
}
