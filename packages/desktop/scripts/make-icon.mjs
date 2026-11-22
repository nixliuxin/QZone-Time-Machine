/**
 * Generate the app icon (build/icon.png 1024px, build/icon.ico 16-256px, build/icon.svg)
 * from simple geometry: a rewind arrow around two clock hands on a dark rounded square.
 * Pure Node (zlib only), deterministic output. Run: node scripts/make-icon.mjs
 */
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const outDir = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'build');

// ─── geometry on a 64-unit canvas ───
const G = {
  corner: 14,
  c: [32, 33], r: 15, stroke: 4.6,
  a0: -160, a1: 130, // arc from a0 clockwise to a1 (degrees, screen coords)
  arrow: 6.2,        // chevron arm length
  hands: [[32, 33, 32, 24.5], [32, 33, 38.5, 37]],
  bg: [29, 28, 26], fg: [243, 239, 230], accent: [233, 185, 73],
};
const rad = (d) => (d * Math.PI) / 180;
const pt = (deg) => [G.c[0] + G.r * Math.cos(rad(deg)), G.c[1] + G.r * Math.sin(rad(deg))];

// Arrow at the a0 end, pointing counter-clockwise (the "rewind" direction).
const tip = pt(G.a0);
const dir = [Math.sin(rad(G.a0)), -Math.cos(rad(G.a0))]; // tangent for decreasing angle
const rot = (v, deg) => [v[0] * Math.cos(rad(deg)) - v[1] * Math.sin(rad(deg)), v[0] * Math.sin(rad(deg)) + v[1] * Math.cos(rad(deg))];
const back = [-dir[0], -dir[1]];
const armA = rot(back, 40);
const armB = rot(back, -40);
const chevron = [
  [tip[0] + armA[0] * G.arrow, tip[1] + armA[1] * G.arrow, tip[0], tip[1]],
  [tip[0], tip[1], tip[0] + armB[0] * G.arrow, tip[1] + armB[1] * G.arrow],
];

function segDist(px, py, [x1, y1, x2, y2]) {
  const dx = x2 - x1, dy = y2 - y1;
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function arcDist(px, py) {
  let a = (Math.atan2(py - G.c[1], px - G.c[0]) * 180) / Math.PI;
  // normalise into [a0, a0 + 360)
  while (a < G.a0) a += 360;
  while (a >= G.a0 + 360) a -= 360;
  if (a <= G.a1) return Math.abs(Math.hypot(px - G.c[0], py - G.c[1]) - G.r);
  const e0 = pt(G.a0), e1 = pt(G.a1);
  return Math.min(Math.hypot(px - e0[0], py - e0[1]), Math.hypot(px - e1[0], py - e1[1]));
}

function inRoundRect(px, py) {
  const k = G.corner;
  const qx = Math.max(k - px, px - (64 - k), 0);
  const qy = Math.max(k - py, py - (64 - k), 0);
  return Math.hypot(qx, qy) <= k && px >= 0 && px <= 64 && py >= 0 && py <= 64;
}

function render(size) {
  const ss = size <= 64 ? 6 : 3; // supersampling per axis
  const px = Buffer.alloc(size * size * 4);
  const half = G.stroke / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let a = 0, r = 0, g = 0, b = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const u = ((x + (sx + 0.5) / ss) / size) * 64;
          const v = ((y + (sy + 0.5) / ss) / size) * 64;
          if (!inRoundRect(u, v)) continue;
          let col = G.bg;
          if (G.hands.some((s) => segDist(u, v, s) <= half)) col = G.accent;
          else if (arcDist(u, v) <= half || chevron.some((s) => segDist(u, v, s) <= half)) col = G.fg;
          a += 1; r += col[0]; g += col[1]; b += col[2];
        }
      }
      const i = (y * size + x) * 4;
      if (a > 0) {
        px[i] = Math.round(r / a); px[i + 1] = Math.round(g / a); px[i + 2] = Math.round(b / a);
        px[i + 3] = Math.round((a / (ss * ss)) * 255);
      }
    }
  }
  return px;
}

// ─── PNG / ICO encoding ───
const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}
function ico(images) {
  const head = Buffer.alloc(6); head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(images.length, 4);
  const dirs = [];
  let offset = 6 + 16 * images.length;
  for (const { size, data } of images) {
    const d = Buffer.alloc(16);
    d[0] = size >= 256 ? 0 : size; d[1] = size >= 256 ? 0 : size; d[2] = 0; d[3] = 0;
    d.writeUInt16LE(1, 4); d.writeUInt16LE(32, 6); d.writeUInt32LE(data.length, 8); d.writeUInt32LE(offset, 12);
    offset += data.length;
    dirs.push(d);
  }
  return Buffer.concat([head, ...dirs, ...images.map((i) => i.data)]);
}

// ─── SVG (same geometry, used for reference / the in-app mark) ───
const f = (n) => Number(n.toFixed(2));
const e0 = pt(G.a0), e1 = pt(G.a1);
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="${G.corner}" fill="rgb(${G.bg})"/>
  <g fill="none" stroke-width="${G.stroke}" stroke-linecap="round" stroke-linejoin="round">
    <path d="M ${f(e0[0])} ${f(e0[1])} A ${G.r} ${G.r} 0 1 1 ${f(e1[0])} ${f(e1[1])}" stroke="rgb(${G.fg})"/>
    <path d="M ${f(chevron[0][0])} ${f(chevron[0][1])} L ${f(tip[0])} ${f(tip[1])} L ${f(chevron[1][2])} ${f(chevron[1][3])}" stroke="rgb(${G.fg})"/>
    <path d="M ${G.hands[0][2]} ${G.hands[0][3]} L ${G.c[0]} ${G.c[1]} L ${G.hands[1][2]} ${G.hands[1][3]}" stroke="rgb(${G.accent})"/>
  </g>
</svg>
`;

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'icon.png'), png(1024, render(1024)));
writeFileSync(join(outDir, 'icon.ico'), ico([16, 24, 32, 48, 64, 128, 256].map((size) => ({ size, data: png(size, render(size)) }))));
writeFileSync(join(outDir, 'icon.svg'), svg);
console.log('wrote build/icon.png, build/icon.ico, build/icon.svg');
