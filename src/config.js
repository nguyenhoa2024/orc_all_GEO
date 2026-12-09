'use strict';
// Cấu hình đọc từ biến môi trường (+ file .env cạnh project nếu có). Không ghi giá trị bí mật vào log.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');

(function loadDotEnv() {
  const f = path.join(ROOT, '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
})();

const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);
const int = (k, d) => { const n = parseInt(env(k, ''), 10); return Number.isFinite(n) ? n : d; };
const bool = (k, d) => { const v = env(k, ''); return v === '' ? d : /^(1|true|yes|on)$/i.test(v); };

const STORAGE = path.resolve(ROOT, env('VISION_STORAGE_DIR', 'storage'));
const TMP = path.join(STORAGE, 'tmp');
for (const d of [STORAGE, TMP]) fs.mkdirSync(d, { recursive: true });

// API key: ưu tiên env; nếu không có thì sinh 1 lần, lưu storage/api-key.txt (KHÔNG để trống = cho qua).
function resolveApiKey() {
  const k = env('VISION_API_KEY', '');
  if (k) return { key: k, source: 'env' };
  const f = path.join(STORAGE, 'api-key.txt');
  if (fs.existsSync(f)) {
    const v = fs.readFileSync(f, 'utf8').trim();
    if (v) return { key: v, source: f };
  }
  const v = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(f, v + '\n', { mode: 0o600 });
  return { key: v, source: f, generated: true };
}

const pyDefault = path.join(ROOT, '.venv', process.platform === 'win32' ? 'Scripts\\python.exe' : 'bin/python');

module.exports = {
  ROOT, STORAGE, TMP,
  HOST: env('VISION_HOST', '0.0.0.0'),
  PORT: int('VISION_PORT', 3011),
  API: resolveApiKey(),
  // Dùng nội bộ: mặc định KHÔNG yêu cầu API key, nhưng chỉ nhận máy này + mạng LAN riêng.
  // VISION_AUTH=on → bắt buộc key (header X-Vision-Key) / cookie phiên như trước.
  AUTH: /^(1|true|yes|on)$/i.test(env('VISION_AUTH', 'off')),
  PYTHON: env('VISION_PYTHON', pyDefault),

  // Upload / ảnh
  MAX_UPLOAD_BYTES: int('VISION_MAX_UPLOAD_BYTES', 15 * 1024 * 1024),
  MAX_PIXELS: int('VISION_MAX_PIXELS', 40_000_000),
  MAX_DIMENSION: int('VISION_MAX_DIMENSION', 10000),
  UPLOAD_TIMEOUT_MS: int('VISION_UPLOAD_TIMEOUT_MS', 30_000),
  MAX_FIELDS: 20,
  MAX_FIELD_BYTES: 64 * 1024,

  // OCR pool (CPU)
  OCR_ENGINE: env('VISION_OCR_ENGINE', 'rapidocr'),        // rapidocr | mock
  OCR_WORKERS: int('VISION_OCR_WORKERS', 6),
  OCR_THREADS_PER_WORKER: int('VISION_OCR_THREADS', 2),
  OCR_TIMEOUT_MS: int('VISION_OCR_TIMEOUT_MS', 20_000),
  OCR_DEFAULT_LANG: env('VISION_DEFAULT_LANG', 'auto'),
  LOW_PRIORITY: bool('VISION_LOW_PRIORITY', true),

  // Queue
  QUEUE_MAX_PENDING: int('VISION_QUEUE_MAX', 300),
  QUEUE_WAIT_MS: int('VISION_QUEUE_WAIT_MS', 30_000),

  // AI Cloud (I/O)
  AI_PROVIDER: env('VISION_AI_PROVIDER', 'off'),            // off | anthropic | mock
  AI_MODEL: env('VISION_AI_MODEL', 'claude-opus-5-5'),
  AI_EFFORT: env('VISION_AI_EFFORT', 'medium'),
  AI_CONCURRENCY: int('VISION_AI_CONCURRENCY', 8),
  AI_TIMEOUT_MS: int('VISION_AI_TIMEOUT_MS', 60_000),
  AI_MAX_SIDE: int('VISION_AI_MAX_SIDE', 1568),
  AI_BREAKER_FAILS: int('VISION_AI_BREAKER_FAILS', 5),
  AI_BREAKER_COOLDOWN_MS: int('VISION_AI_BREAKER_COOLDOWN_MS', 60_000),
  AI_LOW_CONF: Number(env('VISION_AI_LOW_CONF', '0.6')),

  // Jobs / cache
  JOB_TTL_MS: int('VISION_JOB_TTL_MS', 10 * 60_000),
  JOB_MAX: int('VISION_JOB_MAX', 5000),
  CACHE_TTL_MS: int('VISION_CACHE_TTL_MS', 5_000),
  CACHE_MAX_ENTRIES: int('VISION_CACHE_MAX', 500),
  CACHE_MAX_BYTES: int('VISION_CACHE_MAX_BYTES', 20 * 1024 * 1024),
  WAIT_MAX_MS: int('VISION_WAIT_MAX_MS', 25_000),

  // Device Hub (heartbeat / event / SSE / screenshot thiết bị XXTouch)
  HUB_OFFLINE_MS: int('VISION_HUB_OFFLINE_MS', 45_000),        // = 3 nhịp heartbeat 15s
  HUB_RING: int('VISION_HUB_EVENT_BUFFER', 5000),
  HUB_MAX_DEVICES: int('VISION_HUB_MAX_DEVICES', 2000),
  HUB_LOGS_PER_DEVICE: int('VISION_HUB_LOGS_PER_DEVICE', 200),
  HUB_MAX_SSE: int('VISION_HUB_MAX_SSE', 50),
  HUB_SHOTS_PER_DEVICE: int('VISION_HUB_SHOTS_PER_DEVICE', 3),
  HUB_SHOT_TTL_MS: int('VISION_HUB_SHOT_TTL_MS', 10 * 60_000),
  HUB_SHOT_MAX_BYTES: int('VISION_HUB_SHOT_MAX_BYTES', 3 * 1024 * 1024),
  SESSION_TTL_MS: int('VISION_SESSION_TTL_MS', 12 * 3600_000),

  // Rate limit (mỗi IP)
  RATE_PER_SEC: int('VISION_RATE_PER_SEC', 30),
  RATE_BURST: int('VISION_RATE_BURST', 60),
  TRUST_PROXY: bool('VISION_TRUST_PROXY', false),
};
