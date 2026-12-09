#!/usr/bin/env node
/**
 * Generates Marge's PWA icons — a warm paper page with an espresso book block,
 * an amber margin rule, and paper text lines.
 *
 * Pure Node (zlib only): every PNG is drawn here with 4x supersampling so the
 * marks stay crisp from 180px up to 512px. Run: node scripts/generate-pwa-icons.mjs
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const PAPER = '#FAF8F5';
const ESPRESSO = '#1C1917';
const AMBER = '#92400E';

/** Shapes in a 512x512 design space, painted back to front. */
const SHAPES = [
  // The book block.
  { x: 92, y: 60, w: 328, h: 392, r: 46, color: ESPRESSO },
  // The margin rule running down the page.
  { x: 148, y: 116, w: 12, h: 272, r: 6, color: AMBER },
  // Five lines of margin-weighted text.
  { x: 188, y: 116, w: 176, h: 16, r: 8, color: PAPER },
  { x: 188, y: 180, w: 140, h: 16, r: 8, color: PAPER },
  { x: 188, y: 244, w: 164, h: 16, r: 8, color: PAPER },
  { x: 188, y: 308, w: 120, h: 16, r: 8, color: PAPER },
  { x: 188, y: 372, w: 88, h: 16, r: 8, color: PAPER },
];

const SS = 4; // supersampling per axis
const DESIGN = 512;

function rgbOf(hex) {
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}

/** Scales a shape about the centre of the design box (for maskable safe-zone padding). */
function scaled(shape, factor) {
  const mid = DESIGN / 2;
  return {
    ...shape,
    x: mid + (shape.x - mid) * factor,
    y: mid + (shape.y - mid) * factor,
    w: shape.w * factor,
    h: shape.h * factor,
    r: shape.r * factor,
  };
}

function insideRoundedRect(x, y, s) {
  const r = Math.min(s.r, s.w / 2, s.h / 2);
  const cx = Math.min(Math.max(x, s.x + r), s.x + s.w - r);
  const cy = Math.min(Math.max(y, s.y + r), s.y + s.h - r);
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= r * r;
}

/** Renders the mark at `size` px into a float RGB buffer, then quantises to bytes. */
function renderPixels(size, factor = 1) {
  const unit = DESIGN / size; // design units per output pixel
  const pixels = new Float32Array(size * size * 3);
  const paper = rgbOf(PAPER);

  for (let i = 0; i < size * size; i++) {
    pixels[i * 3] = paper[0];
    pixels[i * 3 + 1] = paper[1];
    pixels[i * 3 + 2] = paper[2];
  }

  for (const original of SHAPES) {
    const shape = scaled(original, factor);
    const color = rgbOf(shape.color);
    const minX = Math.max(0, Math.floor(shape.x / unit));
    const maxX = Math.min(size - 1, Math.ceil((shape.x + shape.w) / unit));
    const minY = Math.max(0, Math.floor(shape.y / unit));
    const maxY = Math.min(size - 1, Math.ceil((shape.y + shape.h) / unit));

    for (let py = minY; py <= maxY; py++) {
      for (let px = minX; px <= maxX; px++) {
        let hits = 0;
        for (let sy = 0; sy < SS; sy++) {
          const dy = (py + (sy + 0.5) / SS) * unit;
          for (let sx = 0; sx < SS; sx++) {
            const dx = (px + (sx + 0.5) / SS) * unit;
            if (insideRoundedRect(dx, dy, shape)) hits++;
          }
        }
        if (hits === 0) continue;
        const alpha = hits / (SS * SS);
        const at = (py * size + px) * 3;
        for (let c = 0; c < 3; c++) {
          pixels[at + c] = color[c] * alpha + pixels[at + c] * (1 - alpha);
        }
      }
    }
  }

  const bytes = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    bytes[i * 4] = Math.round(pixels[i * 3]);
    bytes[i * 4 + 1] = Math.round(pixels[i * 3 + 1]);
    bytes[i * 4 + 2] = Math.round(pixels[i * 3 + 2]);
    bytes[i * 4 + 3] = 255;
  }
  return bytes;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

/** Encodes RGBA pixels as a valid PNG (8-bit, truecolour + alpha, no interlace). */
function encodePng(size, rgba) {
  const stride = size * 4;
  const raw = Buffer.alloc(size * (stride + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(
      raw,
      y * (stride + 1) + 1
    );
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function svgMark() {
  const rects = SHAPES.map(
    (s) =>
      `  <rect x="${s.x}" y="${s.y}" width="${s.w}" height="${s.h}" rx="${s.r}" fill="${s.color}" />`
  ).join('\n');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="Marge">
  <rect width="512" height="512" fill="${PAPER}" />
${rects}
</svg>
`;
}

const here = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(here, '..', 'public', 'icons');
mkdirSync(outDir, { recursive: true });

const PNG_TARGETS = [
  { name: 'icon-192.png', size: 192 },
  { name: 'icon-512.png', size: 512 },
  { name: 'icon-maskable-512.png', size: 512, factor: 0.72 },
  { name: 'apple-touch-icon.png', size: 180 },
];

for (const target of PNG_TARGETS) {
  const bytes = encodePng(target.size, renderPixels(target.size, target.factor ?? 1));
  const file = resolve(outDir, target.name);
  writeFileSync(file, bytes);
  const magic = bytes.subarray(0, 4).toString('hex');
  console.log(
    `${target.name.padEnd(24)} ${String(target.size).padStart(3)}px  ${String(bytes.length).padStart(7)} bytes  magic=${magic}`
  );
  if (magic !== '89504e47') throw new Error(`Bad PNG magic for ${target.name}`);
}

writeFileSync(resolve(outDir, 'icon.svg'), svgMark());
console.log('icon.svg                 vector     written');
