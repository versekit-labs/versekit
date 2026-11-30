import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";

const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const JPEG_FRAMES = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const dimensions = (width, height) => width > 0 && height > 0 ? { width, height } : null;

function jpegDimensions(fd, size) {
  const segment = Buffer.alloc(10);
  let offset = 2; // Skip SOI. Skip metadata by segment length without reading its contents.
  while (offset + 4 <= size) {
    const read = readSync(fd, segment, 0, segment.length, offset);
    if (read < 4 || segment[0] !== 0xff) return null;
    if (segment[1] === 0xff) { // Fill bytes may precede a marker.
      offset++;
      continue;
    }
    if (segment[1] === 0xda || segment[1] === 0xd9) return null; // Scan data or end of image.
    const length = segment.readUInt16BE(2);
    if (length < 2 || offset + 2 + length > size) return null;
    if (JPEG_FRAMES.has(segment[1])) {
      if (read < 10 || !segment[9] || length !== 8 + 3 * segment[9]) return null;
      return dimensions(segment.readUInt16BE(7), segment.readUInt16BE(5));
    }
    offset += 2 + length;
  }
  return null;
}

function webpDimensions(header, size) {
  const riffEnd = header.readUInt32LE(4) + 8;
  const chunkSize = header.readUInt32LE(16);
  if (riffEnd > size || 20 + chunkSize + (chunkSize % 2) > riffEnd) return null;
  switch (header.toString("latin1", 12, 16)) {
    case "VP8X":
      return chunkSize === 10 ? dimensions(header.readUIntLE(24, 3) + 1, header.readUIntLE(27, 3) + 1) : null;
    case "VP8L": {
      if (chunkSize < 5 || header[20] !== 0x2f || header[24] >> 5) return null;
      const bits = header.readUInt32LE(21);
      return dimensions((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    case "VP8 ":
      if (chunkSize < 10 || (header[20] & 1) || header.readUIntBE(23, 3) !== 0x9d012a) return null;
      return dimensions(header.readUInt16LE(26) & 0x3fff, header.readUInt16LE(28) & 0x3fff);
    default:
      return null;
  }
}

function headerDimensions(fd, size) {
  const buffer = Buffer.alloc(33);
  const header = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0));
  if (header.length >= 33 && header.subarray(0, 8).equals(PNG_SIGNATURE) && header.readUInt32BE(8) === 13 && header.toString("latin1", 12, 16) === "IHDR") {
    const width = header.readUInt32BE(16);
    const height = header.readUInt32BE(20);
    return width <= 0x7fffffff && height <= 0x7fffffff ? dimensions(width, height) : null;
  }
  if (header.length >= 2 && header.readUInt16BE(0) === 0xffd8) return jpegDimensions(fd, size);
  if (header.length >= 20 && header.toString("latin1", 0, 4) === "RIFF" && header.toString("latin1", 8, 12) === "WEBP") {
    return webpDimensions(header, size);
  }
  return null;
}

// Versions can share a cover file. Reuse the header result until that file changes.
const cache = new Map();
const CACHE_LIMIT = 256;
const fingerprint = (stat) => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;

export function readCoverDimensions(path) {
  if (typeof path !== "string" || !path) return null;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return null;
    const cached = cache.get(path);
    if (cached?.key === fingerprint(stat)) return cached.size;

    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const file = fstatSync(fd);
      if (!file.isFile()) return null;
      const size = headerDimensions(fd, file.size);
      if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
      cache.set(path, { key: fingerprint(file), size });
      return size;
    } finally {
      closeSync(fd);
    }
  } catch {
    // A moved, unreadable or unsupported cover simply has no aspect ratio to compare.
    return null;
  }
}
