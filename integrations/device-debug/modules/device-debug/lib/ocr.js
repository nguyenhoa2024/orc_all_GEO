/**
 * modules/device-debug/lib/ocr.js
 * -----------------------------------------------------------------------------
 * Đọc chữ (OCR) trong ảnh debug.
 *  1) CHÍNH: server Vision OCR đa ngôn ngữ ORC_XXtouch (cổng 3011, cùng máy) — Việt đủ dấu, Anh, Trung,
 *     Nhật, Hàn, Thái, Nga... hỗ trợ đọc theo VÙNG (roi). Địa chỉ: DEVICE_DEBUG_OCR_URL
 *     (mặc định http://127.0.0.1:3011/api/v1/vision), key nếu bật xác thực: DEVICE_DEBUG_OCR_KEY.
 *  2) DỰ PHÒNG khi 3011 không chạy: OCR có sẵn của Windows (winocr.ps1) — chỉ ngôn ngữ Windows đã cài.
 * Toạ độ trả về luôn là pixel ẢNH GỐC (kể cả khi đọc theo vùng).
 */
'use strict';

const path = require('path');
const http = require('http');
const https = require('https');
const fs = require('fs');
const { execFile } = require('child_process');

const VISION_URL = (process.env.DEVICE_DEBUG_OCR_URL || 'http://127.0.0.1:3011/api/v1/vision').replace(/\/+$/, '');
const VISION_KEY = process.env.DEVICE_DEBUG_OCR_KEY || '';
const LANGS = ['auto', 'vi', 'en', 'zh', 'ja', 'ko', 'th', 'ru', 'ar', 'hi', 'el'];
const WIN_LANG = { vi: 'vi', en: 'en-US', zh: 'zh-Hans', ja: 'ja', ko: 'ko', th: 'th', ru: 'ru', ar: 'ar', hi: 'hi', el: 'el' };

/* ------------------------------ Vision 3011 ------------------------------ */
function visionOcr(buf, lang, roi) {
  return new Promise((resolve, reject) => {
    const q = new URLSearchParams({ language: lang });
    if (roi) q.set('roi', JSON.stringify(roi));
    const u = new URL(`${VISION_URL}/ocr?${q}`);
    const headers = { 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length };
    if (VISION_KEY) headers['X-Vision-Key'] = VISION_KEY;
    const req = (u.protocol === 'https:' ? https : http).request(u, { method: 'POST', headers, timeout: 60000 }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let j = null; try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) { /* */ }
        if (res.statusCode === 200 && j && j.success) return resolve(j);
        const msg = (j && j.error && (j.error.message || j.error.code || j.error)) || `HTTP ${res.statusCode}`;
        const e = new Error(`Vision OCR: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`); e.http = res.statusCode; reject(e);
      });
    });
    req.on('timeout', () => req.destroy(new Error('Vision OCR: quá 60 giây')));
    req.on('error', (e) => { e.down = true; reject(e); });
    req.end(buf);
  });
}

/* ------------------------- Windows OCR (dự phòng) ------------------------- */
const SCRIPT = path.join(__dirname, 'winocr.ps1');
let running = 0; const queue = [];
function winRaw(absPath, lang) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') return reject(new Error('OCR Windows chỉ có khi server chạy trên Windows.'));
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-Path', absPath];
    if (lang) args.push('-Lang', lang);
    execFile('powershell.exe', args, { timeout: 30000, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }, (err, stdout) => {
      let j = null; try { j = JSON.parse(String(stdout || '').trim()); } catch (_) { /* */ }
      if (j && j.ok) return resolve(j);
      if (j && j.error === 'NO_OCR_LANGUAGE') return reject(new Error('Windows chưa có ngôn ngữ OCR nào.'));
      reject(new Error('OCR Windows lỗi: ' + ((j && j.error) || (err && (err.killed ? 'quá 30 giây' : err.message)) || 'không đọc được kết quả')));
    });
  });
}
function winOcr(absPath, lang) {
  return new Promise((resolve, reject) => {
    queue.push({ absPath, lang, resolve, reject });
    (function pump() {
      while (running < 2 && queue.length) {
        const j = queue.shift(); running++;
        winRaw(j.absPath, j.lang).then(j.resolve, j.reject).finally(() => { running--; pump(); });
      }
    }());
  });
}

const inRoi = (b, roi) => !roi || (b.x + b.w / 2 >= roi[0] && b.x + b.w / 2 <= roi[2] && b.y + b.h / 2 >= roi[1] && b.y + b.h / 2 <= roi[3]);

/**
 * recognize(absPath, { lang, roi:[x1,y1,x2,y2] }) -> { engine, lang, langs, width, height, fallback, lines:[{text,x,y,w,h,conf,words?}] }
 */
async function recognize(absPath, opts = {}) {
  return recognizeBuffer(fs.readFileSync(absPath), opts, absPath);
}

/**
 * recognizeBuffer(buf, opts, absPath?) — như recognize() nhưng nhận ẢNH TRONG BỘ NHỚ (API OCR trực tiếp,
 * không lưu ảnh). Dự phòng Windows OCR cần file -> ghi file tạm rồi xoá ngay.
 */
async function recognizeBuffer(buf, opts = {}, absPath) {
  const lang = LANGS.includes(opts.lang) ? opts.lang : 'auto';
  const roi = opts.roi || null;
  let visionErr = null;
  try {
    const j = await visionOcr(buf, lang, roi);
    return {
      engine: `vision-ocr (${j.engine || '3011'})`, lang: j.language || lang, width: j.image && j.image.width, height: j.image && j.image.height, fallback: false,
      lines: (j.items || []).map((it) => ({ text: String(it.text || ''), x: it.x, y: it.y, w: it.width, h: it.height, conf: it.confidence == null ? null : Number(it.confidence), by: it.engine || null })),
    };
  } catch (e) { visionErr = e; }
  // 3011 trả lỗi nghiệp vụ (ảnh hỏng, roi sai...) -> báo luôn, không dự phòng.
  if (!visionErr.down && visionErr.http && visionErr.http < 500 && visionErr.http !== 401 && visionErr.http !== 429) throw visionErr;
  let w; let tmp = null;
  if (!absPath) {
    tmp = path.join(require('os').tmpdir(), `dd-ocr-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${buf[0] === 0x89 ? 'png' : 'jpg'}`);
    fs.writeFileSync(tmp, buf); absPath = tmp;
  }
  try { w = await winOcr(absPath, lang === 'auto' ? '' : (WIN_LANG[lang] || '')); } catch (e2) {
    throw new Error(`Server OCR 3011 không dùng được (${visionErr.message}); OCR Windows cũng lỗi: ${e2.message}`);
  } finally { if (tmp) { try { fs.unlinkSync(tmp); } catch (_) { /* */ } } }
  const lines = (w.lines || []).map((l) => ({ text: String(l.text || ''), x: l.x, y: l.y, w: l.w, h: l.h, conf: null, by: 'windows', words: Array.isArray(l.words) ? l.words : [l.words].filter(Boolean) }))
    .filter((l) => inRoi(l, roi));
  return { engine: 'windows-ocr (dự phòng)', lang: w.lang, langs: Array.isArray(w.langs) ? w.langs : [w.langs].filter(Boolean), width: w.width, height: w.height, fallback: true, fallbackReason: visionErr.message, lines };
}

module.exports = { recognize, recognizeBuffer, LANGS };
