import { crc32, deflateSync } from "node:zlib";

export function chunk(tag, data) {
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length);
  result.write(tag, 4);
  data.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}

export function demoPng({ width = 1, height = 1, pixel = 255, targetBytes, data } = {}) {
  const signature = Buffer.from("89504e470d0a1a0a", "hex");
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const image = chunk("IDAT", data ?? deflateSync(Buffer.from([0, pixel, 216, 74])));
  const parts = [signature, chunk("IHDR", header), image, chunk("IEND", Buffer.alloc(0))];
  if (targetBytes) {
    const padding = Buffer.alloc(targetBytes - parts.reduce((sum, part) => sum + part.length, 12));
    padding.write("demo-metadata\0GPS=DEMO");
    parts.splice(2, 0, chunk("tEXt", padding));
  }
  return Buffer.concat(parts);
}
