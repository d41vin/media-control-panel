// Generates the extension icon set: a burgundy rounded tile with three white
// level bars that step down left to right, so they read as both an equalizer
// and a play triangle. Geometry is on a 32 px-per-unit grid of a 512 master,
// so bar edges land on whole pixels at 16 px. No dependencies beyond node:zlib.
//
//   node scripts/make-icons.mjs

import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'extension', 'icons');

const S = 512;
const BURGUNDY = [150, 41, 74]; // #96294a, the popup's --accent
const WHITE = [255, 255, 255];
const TILE = { x: 0, y: 0, w: 512, h: 512, r: 112 };
const BARS = [
  { x: 80, y: 96, w: 96, h: 320, r: 48 },
  { x: 208, y: 160, w: 96, h: 192, r: 48 },
  { x: 336, y: 192, w: 96, h: 128, r: 48 },
];
const BARS_16 = [
  { x: 96, y: 96, w: 64, h: 320, r: 32 },
  { x: 224, y: 160, w: 64, h: 192, r: 32 },
  { x: 352, y: 192, w: 64, h: 128, r: 32 },
];

function inRoundRect(px, py, { x, y, w, h, r }) {
  if (px < x || px > x + w || py < y || py > y + h) return false;
  const dx = Math.max(x + r - px, 0, px - (x + w - r));
  const dy = Math.max(y + r - py, 0, py - (y + h - r));
  return dx * dx + dy * dy <= r * r;
}

// --- render: supersample each output pixel (transparent outside the tile) ----
function render(size) {
  const N = 8;
  const f = S / size;
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, hit = 0;
      for (let j = 0; j < N; j++) {
        for (let i = 0; i < N; i++) {
          const px = (x + (i + 0.5) / N) * f;
          const py = (y + (j + 0.5) / N) * f;
          if (!inRoundRect(px, py, TILE)) continue;
          const bars = size === 16 ? BARS_16 : BARS;
          const c = bars.some((bar) => inRoundRect(px, py, bar)) ? WHITE : BURGUNDY;
          r += c[0]; g += c[1]; b += c[2]; hit++;
        }
      }
      const o = (y * size + x) * 4;
      if (hit) {
        out[o] = Math.round(r / hit);
        out[o + 1] = Math.round(g / hit);
        out[o + 2] = Math.round(b / hit);
      }
      out[o + 3] = Math.round((hit / (N * N)) * 255);
    }
  }
  return out;
}

// --- minimal PNG encoder ------------------------------------------------------
const CRC_TABLE = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

function crc32(buf) {
  let c = -1;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    Buffer.from(rgba.buffer, y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

mkdirSync(OUT, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  writeFileSync(join(OUT, `icon${size}.png`), encodePng(size, render(size)));
  console.log(`icon${size}.png`);
}
