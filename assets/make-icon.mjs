// Draws assets/icon.png (512x512) with no dependencies: the plugin listing icon.
//   node assets/make-icon.mjs
import fs from "node:fs";
import zlib from "node:zlib";

const N = 512;
const px = Buffer.alloc(N * N * 4);
const mix = (a, b, t) => Math.round(a + (b - a) * t);
const set = (x, y, [r, g, b], a = 255) => {
  const i = (y * N + x) * 4;
  const k = a / 255;
  px[i] = mix(px[i], r, k);
  px[i + 1] = mix(px[i + 1], g, k);
  px[i + 2] = mix(px[i + 2], b, k);
  px[i + 3] = 255;
};
const distSeg = (x, y, ax, ay, bx, by) => {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(x - (ax + t * dx), y - (ay + t * dy));
};
const orange = [217, 119, 87];
const blue = [76, 139, 245];
for (let y = 0; y < N; y++)
  for (let x = 0; x < N; x++) {
    // rounded dark square with a diagonal gradient
    const r = 96;
    const cx = Math.min(Math.max(x, r), N - 1 - r);
    const cy = Math.min(Math.max(y, r), N - 1 - r);
    const inside = Math.hypot(x - cx, y - cy) <= r;
    const t = (x + y) / (2 * N);
    if (inside) set(x, y, [mix(13, 22, t), mix(17, 27, t), mix(23, 51, t)]);
    else continue;
    const cxm = N / 2;
    const ring = Math.abs(Math.hypot(x - cxm, y - cxm) - 190);
    if (ring < 7) set(x, y, [48, 54, 61], 255 * Math.min(1, 7 - ring));
    // the "A": two strokes with an orange-to-blue gradient, and a crossbar
    const w = 22;
    const d = Math.min(distSeg(x, y, 150, 370, 256, 140), distSeg(x, y, 256, 140, 362, 370));
    const col = [mix(orange[0], blue[0], x / N), mix(orange[1], blue[1], x / N), mix(orange[2], blue[2], x / N)];
    if (d < w) set(x, y, col, 255 * Math.min(1, w - d));
    const bar = distSeg(x, y, 200, 290, 312, 290);
    if (bar < 16) set(x, y, blue, 255 * Math.min(1, 16 - bar));
    const dot = Math.hypot(x - 256, y - 140);
    if (dot < 26) set(x, y, orange, 255 * Math.min(1, 26 - dot));
  }

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const c = Buffer.alloc(4);
  c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
};
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(N, 0);
ihdr.writeUInt32BE(N, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
const raw = Buffer.alloc((N * 4 + 1) * N);
for (let y = 0; y < N; y++) px.copy(raw, y * (N * 4 + 1) + 1, y * N * 4, (y + 1) * N * 4);
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", ihdr),
  chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
  chunk("IEND", Buffer.alloc(0)),
]);
fs.writeFileSync(new URL("./icon.png", import.meta.url), png);
console.log(`icon.png: ${png.length} bytes`);
