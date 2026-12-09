'use strict';
// Kiểm tra ảnh bằng SIGNATURE thật (không tin Content-Type/đuôi file) + đọc width/height từ header
// mà không giải mã toàn ảnh → chặn "ảnh bom" (file nhỏ nhưng giải nén ra hàng trăm triệu pixel).
const fs = require('fs');
const { E } = require('./errors');

function sniff(head) {
  if (head.length >= 8 && head.readUInt32BE(0) === 0x89504e47 && head.readUInt32BE(4) === 0x0d0a1a0a) return 'png';
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
  if (head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

function readSlice(fd, pos, len) {
  const b = Buffer.alloc(len);
  const n = fs.readSync(fd, b, 0, len, pos);
  return b.subarray(0, n);
}

function pngSize(fd) {
  const b = readSlice(fd, 0, 33);
  if (b.length < 33 || b.toString('latin1', 12, 16) !== 'IHDR') throw E.CORRUPT();
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20), interlaced: b[28] === 1 };
}

function jpegSize(fd, fileSize) {
  let pos = 2;
  while (pos < fileSize) {
    const m = readSlice(fd, pos, 4);
    if (m.length < 4) break;
    if (m[0] !== 0xff) { pos++; continue; }
    const marker = m[1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { pos += 2; continue; }
    if (marker === 0xff) { pos++; continue; }
    const len = m.readUInt16BE(2);
    if (len < 2) break;
    // SOF0..SOF15 trừ DHT(C4), JPG(C8), DAC(CC)
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      const s = readSlice(fd, pos + 4, 5);
      if (s.length < 5) break;
      return { width: s.readUInt16BE(3), height: s.readUInt16BE(1) };
    }
    if (marker === 0xda || marker === 0xd9) break;
    pos += 2 + len;
  }
  throw E.CORRUPT();
}

function webpSize(fd) {
  const b = readSlice(fd, 0, 30);
  if (b.length < 30) throw E.CORRUPT();
  const chunk = b.toString('latin1', 12, 16);
  if (chunk === 'VP8 ') return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  if (chunk === 'VP8L') {
    if (b[20] !== 0x2f) throw E.CORRUPT();
    const bits = b.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X') return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
  throw E.CORRUPT();
}

/** Kiểm tra file đã upload. Ném VisionError nếu không hợp lệ. */
function inspect(file, limits) {
  const format = sniff(file.head);
  if (!format) throw E.UNSUPPORTED_MEDIA();
  if (file.size < 24) throw E.CORRUPT();
  const fd = fs.openSync(file.path, 'r');
  let dim;
  try {
    dim = format === 'png' ? pngSize(fd) : format === 'jpeg' ? jpegSize(fd, file.size) : webpSize(fd);
  } finally { fs.closeSync(fd); }
  const { width, height } = dim;
  if (!width || !height) throw E.CORRUPT();
  if (width > limits.maxDimension || height > limits.maxDimension || width * height > limits.maxPixels)
    throw E.DIMENSIONS(`Ảnh ${width}x${height} vượt giới hạn (tối đa ${limits.maxDimension}px mỗi cạnh, ${limits.maxPixels} pixel)`);
  return { format, width, height, orientation: height >= width ? 'portrait' : 'landscape' };
}

module.exports = { sniff, inspect };
