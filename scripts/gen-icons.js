'use strict';

// Generates the extension toolbar/notification icons as simple two-tone PNGs.
// Zero dependencies: raw PNG encoding (IHDR/IDAT/IEND) with zlib deflate.
// Run: node scripts/gen-icons.js

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const BG = [11, 18, 32, 255];      // dark navy
const BORDER = [31, 41, 55, 255];   // slate ring
const ACCENT = [245, 158, 11, 255]; // amber M

// 16x16 source bitmap, scaled up with nearest neighbor for 32/48/128.
const ROWS = [
  '................',
  '.##############.',
  '.#XX........XX#.',
  '.#XX........XX#.',
  '.#XX..X....X.X#.',
  '.#XX..X....X.X#.',
  '.#XXX.X....XXX#.',
  '.#XXXXX..XXXXX#.',
  '.#XXXXXXXXXXXX#.',
  '.#XX........XX#.',
  '.#XX........XX#.',
  '.#XX........XX#.',
  '.#XX........XX#.',
  '.#XX........XX#.',
  '.##############.',
  '................'
];

function crc32(buffer) {
  let crc = -1;
  for (let index = 0; index < buffer.length; index += 1) {
    crc ^= buffer[index];
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xEDB88320 & -(crc & 1));
  }
  return (crc ^ -1) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function encodePng(pixels, width, height) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  let offset = 0;
  for (let y = 0; y < height; y += 1) {
    raw[offset] = 0; // filter: none
    offset += 1;
    for (let x = 0; x < width; x += 1) {
      pixels[y][x].forEach((value) => { raw[offset] = value; offset += 1; });
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function render(size) {
  const scale = size / 16;
  const pixels = [];
  for (let y = 0; y < size; y += 1) {
    const row = [];
    const sourceY = Math.floor(y / scale);
    for (let x = 0; x < size; x += 1) {
      const cell = ROWS[sourceY][Math.floor(x / scale)];
      row.push(cell === 'X' ? ACCENT : cell === '#' ? BORDER : BG);
    }
    pixels.push(row);
  }
  return pixels;
}

const outDir = path.join(__dirname, '..', 'icons');
fs.mkdirSync(outDir, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  fs.writeFileSync(path.join(outDir, `icon${size}.png`), encodePng(render(size), size, size));
  console.log(`icons/icon${size}.png`);
}
