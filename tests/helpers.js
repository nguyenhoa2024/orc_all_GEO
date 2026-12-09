'use strict';
// Khởi chạy server test cô lập (cổng riêng, storage tạm, OCR/AI mock) — không đụng server thật.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
let portSeq = 39100 + Math.floor(Math.random() * 500);

async function startServer(env = {}) {
  const port = portSeq++;
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-test-'));
  const key = 'k-' + Math.random().toString(36).slice(2);
  const proc = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js')], {
    cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
    env: {
      ...process.env, VISION_PORT: String(port), VISION_HOST: '127.0.0.1', VISION_STORAGE_DIR: storage, VISION_API_KEY: key,
      VISION_OCR_ENGINE: 'mock', VISION_OCR_WORKERS: '1', VISION_AI_PROVIDER: 'mock', VISION_AI_MOCK_DELAY_MS: '50',
      VISION_PRELOAD_VI: '0', VISION_CACHE_TTL_MS: '0', VISION_AUTH: 'on', ...env,
    },
  });
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d; });
  const base = `http://127.0.0.1:${port}`;
  const t0 = Date.now();
  while (Date.now() - t0 < 60_000) {
    try {
      const r = await fetch(`${base}/api/v1/vision/health?key=${key}`);
      const j = await r.json();
      if (j.ocr && j.ocr.ready_workers >= 1) break;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 300));
  }
  const api = (p, opt = {}) => fetch(base + '/api/v1/vision' + p, { ...opt, headers: { 'X-Vision-Key': key, ...(opt.headers || {}) } });
  const stop = () => new Promise((res) => {
    proc.once('exit', () => { setTimeout(() => { try { fs.rmSync(storage, { recursive: true, force: true }); } catch (_) {} res(); }, 300); });
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    else proc.kill();
  });
  return { base, key, api, stop, storage, tmpFiles: () => fs.readdirSync(path.join(storage, 'tmp')), stderr: () => stderr };
}

// PNG hợp lệ tự sinh (RGB, không nén phức tạp) — có thể tô màu từng pixel
function makePNG(w, h, pixel = () => [255, 255, 255]) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) { const [r, g, b] = pixel(x, y); const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const l = Buffer.alloc(4); l.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// PNG chỉ có header khai báo kích thước khổng lồ ("ảnh bom")
function fakeHugePNGHeader(w, h) {
  const b = makePNG(4, 4);
  b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
  return b;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
module.exports = { startServer, makePNG, fakeHugePNGHeader, sleep, ROOT };
