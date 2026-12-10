/**
 * modules/device-debug/lib/image.js
 * Kiểm tra ảnh upload bằng CHỮ KÝ FILE (magic bytes) — không tin Content-Type/tên file.
 * Chỉ nhận JPEG/PNG. Đọc kích thước ảnh từ header (không giải mã ảnh, không chạy gì trong file).
 */
'use strict';

function sniff(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 32) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png' };
  return null;
}

function dimensions(buf, mime) {
  try {
    if (mime === 'image/png') return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    if (mime === 'image/jpeg') {
      let o = 2;
      while (o + 9 < buf.length) {
        if (buf[o] !== 0xff) { o++; continue; }
        const m = buf[o + 1];
        const len = buf.readUInt16BE(o + 2);
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
          return { height: buf.readUInt16BE(o + 5), width: buf.readUInt16BE(o + 7) };
        }
        o += 2 + len;
      }
    }
  } catch (_) { /* header hỏng */ }
  return { width: null, height: null };
}

/** JPEG phải kết thúc bằng FFD9, PNG phải có chunk IEND — loại file bị cắt/ghép đuôi lạ. */
function looksComplete(buf, mime) {
  if (mime === 'image/jpeg') {
    const tail = buf.slice(Math.max(0, buf.length - 4096));
    return tail.includes(Buffer.from([0xff, 0xd9]));
  }
  if (mime === 'image/png') return buf.slice(Math.max(0, buf.length - 64)).includes(Buffer.from('IEND'));
  return false;
}

module.exports = { sniff, dimensions, looksComplete };
