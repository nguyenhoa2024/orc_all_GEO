'use strict';
// ORC_XXtouch — Vision OCR server độc lập (cổng 3011). KHÔNG phụ thuộc/đụng server 3001.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const C = require('./config');
const { Hub } = require('./hub');
const { Sessions } = require('./session');
const { E, VisionError, toPayload } = require('./errors');
const { receiveUpload, safeUnlink } = require('./multipart');
const { inspect } = require('./image');
const { VisionService } = require('./service');
const { ScreenStore } = require('./screens');
const metrics = require('./metrics');

const log = (...a) => console.error(new Date().toISOString(), ...a);
const PREFIX = '/api/v1/vision';
const ADMIN_PATH = '/vision_admin';
const ADMIN_FILE = path.join(C.ROOT, 'public', 'vision_admin.html');
const LUA_FILE = path.join(C.ROOT, 'client', 'VisionClient.lua');

// ── dọn file tạm mồ côi (lúc khởi động + định kỳ) ────────────────────────────
function sweepTmp(maxAgeMs) {
  try {
    const now = Date.now();
    for (const f of fs.readdirSync(C.TMP)) {
      const p = path.join(C.TMP, f);
      try { if (now - fs.statSync(p).mtimeMs > maxAgeMs) fs.unlinkSync(p); } catch (_) {}
    }
  } catch (_) {}
}
sweepTmp(0);
setInterval(() => sweepTmp(Math.max(C.JOB_TTL_MS, 10 * 60_000)), 60_000).unref();

const svc = new VisionService(log);
metrics.setTmpDir(C.TMP);
// Bộ canh tài nguyên (module thêm): RAM/ổ đĩa nguy hiểm → hàng đợi OCR ngừng nhận việc mới. Tắt: VISION_GUARD=0
const { OCR_OPTIMIZATION: OPT } = require('./optimization');
const { ResourceGuard } = require('./guard');
const guard = new ResourceGuard({ opt: OPT, pool: svc.ocrPool, metrics, storageDir: C.STORAGE, log });
svc.ocrQueue.guard = guard;
// Đã trả kết quả job cho client → xoá khỏi RAM sau OPT.DELIVERED_JOB_TTL_MS (chỉ khi response gửi xong)
const sendJob = (res, status, j) => { res.once('finish', () => svc.jobs.delivered(j, OPT.DELIVERED_JOB_TTL_MS)); return send(res, status, jobView(j)); };
const hub = new Hub({
  storage: C.STORAGE, offlineMs: C.HUB_OFFLINE_MS, ringSize: C.HUB_RING, maxDevices: C.HUB_MAX_DEVICES,
  logsPerDevice: C.HUB_LOGS_PER_DEVICE, maxSseClients: C.HUB_MAX_SSE, shotsPerDevice: C.HUB_SHOTS_PER_DEVICE, shotTtlMs: C.HUB_SHOT_TTL_MS, log,
});
// Job Vision → event realtime (UI không còn phải poll /jobs)
svc.onJob = (type, job, summary) => hub.publish(type, summary.device_id, summary);
const sessions = new Sessions({ ttlMs: C.SESSION_TTL_MS });

// ── file tĩnh: cache RAM + gzip + ETag, tự nạp lại khi file đổi (audit U7) ──────
const STATIC = Object.create(null);
function staticFile(file, type) {
  const now = Date.now();
  let s = STATIC[file];
  if (s && now - s.checked < 2000) return s;
  const st = fs.statSync(file);
  if (!s || s.mtime !== st.mtimeMs) {
    const raw = fs.readFileSync(file);
    s = { raw, gz: zlib.gzipSync(raw, { level: 9 }), etag: '"' + crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16) + '"', mtime: st.mtimeMs, type };
  }
  s.checked = now;
  STATIC[file] = s;
  return s;
}
function serveStatic(req, res, file, type, extra = {}) {
  const s = staticFile(file, type);
  const h = { 'Content-Type': type, 'Cache-Control': 'no-cache', ETag: s.etag, Vary: 'Accept-Encoding', 'X-Content-Type-Options': 'nosniff', ...extra };
  if (req.headers['if-none-match'] === s.etag) { res.writeHead(304, h); return res.end(); }
  const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const body = gz ? s.gz : s.raw;
  if (gz) h['Content-Encoding'] = 'gzip';
  h['Content-Length'] = body.length;
  res.writeHead(200, h);
  res.end(req.method === 'HEAD' ? undefined : body);
}

// ── helpers ──────────────────────────────────────────────────────────────────
function send(res, status, obj, headers = {}) {
  if (res.writableEnded || res.headersSent) return;
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...headers,
  });
  res.end(body);
}
function sendErr(res, err) {
  const e = err instanceof VisionError ? err : E.INTERNAL();
  if (!(err instanceof VisionError)) log('[error]', err && err.stack || err);
  metrics.inc('http_' + e.status);
  const h = e.extra && e.extra.retry_after_ms ? { 'Retry-After': String(Math.ceil(e.extra.retry_after_ms / 1000)) } : {};
  send(res, e.status === 499 ? 400 : e.status, toPayload(e), h);
}

function clientIP(req) {
  const ra = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (C.TRUST_PROXY && (ra === '127.0.0.1' || ra === '::1')) {
    const h = req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0];
    if (h && /^[0-9a-f.:]{3,45}$/i.test(h.trim())) return h.trim();
  }
  return ra || 'unknown';
}

function keyMatches(got) {
  got = String(got || '');
  const a = crypto.createHash('sha256').update(got).digest(), b = crypto.createHash('sha256').update(C.API.key).digest();
  return got.length > 0 && crypto.timingSafeEqual(a, b);
}
// Thiết bị/script: header X-Vision-Key (hoặc ?key= cho tương thích). Trang quản trị: cookie phiên HttpOnly.
const { isLocalNet } = require('./netutil');
function authKind(req, url) {
  if (keyMatches(req.headers['x-vision-key'] || url.searchParams.get('key'))) return 'key';
  if (sessions.valid(Sessions.fromReq(req))) return 'session';
  if (!C.AUTH && isLocalNet(clientIP(req))) return 'local';
  return null;
}
function authOK(req, url) { return authKind(req, url) !== null; }
// Request GHI bằng cookie phải cùng origin (chống CSRF; SameSite=Strict là lớp thứ nhất)
function sameOrigin(req) {
  const o = req.headers.origin;
  if (!o) return true;
  try { return new URL(o).host === req.headers.host; } catch (_) { return false; }
}

// Token bucket mỗi IP
const buckets = new Map();
function rateOK(ip) {
  const now = Date.now();
  let b = buckets.get(ip);
  if (!b) { if (buckets.size > 20000) buckets.clear(); b = { t: C.RATE_BURST, at: now }; buckets.set(ip, b); }
  b.t = Math.min(C.RATE_BURST, b.t + ((now - b.at) / 1000) * C.RATE_PER_SEC); b.at = now;
  if (b.t < 1) return false;
  b.t -= 1; return true;
}
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now - b.at > 120_000) buckets.delete(k); }, 60_000).unref();

async function readJSON(req, max = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > max) { reject(E.TOO_LARGE('Body JSON quá lớn')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (_) { reject(E.BAD_REQUEST('Body không phải JSON hợp lệ')); } });
    req.on('error', () => reject(E.UPLOAD_ABORTED()));
  });
}

async function upload(req, fileFields = ['image']) {
  const up = await receiveUpload(req, {
    tmpDir: C.TMP, maxBytes: C.MAX_UPLOAD_BYTES, maxFields: C.MAX_FIELDS, maxFieldBytes: C.MAX_FIELD_BYTES,
    timeoutMs: C.UPLOAD_TIMEOUT_MS, fileFields,
  });
  try {
    const infos = {};
    for (const f of fileFields) {
      const file = up.files[f];
      if (!file || !file.size) throw E.BAD_REQUEST(`Thiếu ảnh (field "${f}" hoặc raw body)`);
      infos[f] = inspect(file, { maxPixels: C.MAX_PIXELS, maxDimension: C.MAX_DIMENSION });
    }
    return { ...up, infos };
  } catch (e) { up.cleanup(); throw e; }
}

const jsonField = (fields, url, k, def) => {
  const v = fields[k] !== undefined ? fields[k] : url.searchParams.get(k);
  if (v === undefined || v === null || v === '') return def;
  try { return JSON.parse(v); } catch (_) { throw E.BAD_REQUEST(`${k} phải là JSON`); }
};
const numField = (fields, url, k, def, min, max) => {
  const v = fields[k] !== undefined ? fields[k] : url.searchParams.get(k);
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v); if (!Number.isFinite(n) || n < min || n > max) throw E.BAD_REQUEST(`${k} phải trong khoảng ${min}..${max}`);
  return n;
};

function jobView(job) {
  const base = { success: job.status !== 'failed', job_id: job.id, status: job.status };
  if (job.meta && job.meta.task_id) base.task_id = job.meta.task_id;
  if (job.status === 'completed') base.result = job.result;
  if (job.status === 'failed') base.error = job.error;
  if (job.status === 'expired') { base.success = false; base.error = { code: 'VISION_JOB_EXPIRED', message: 'Job đã hết hạn' }; }
  return base;
}

// Lệnh pixel dùng chung: upload 1 ảnh → gọi worker → trả kết quả
async function pixelCmd(req, res, url, cmd, build, kind) {
  // Client ngắt kết nối khi đang chờ hàng đợi → huỷ việc (res 'close' trước khi gửi xong = client đã đi)
  const ac = new AbortController();
  res.on('close', () => { if (!res.writableFinished) ac.abort(); });
  const up = await upload(req);
  try {
    const payload = { path: up.files.image.path, ...build(up.fields, url, up.infos.image) };
    const r = await svc.sync(cmd, payload, kind, ac.signal);
    send(res, 200, { success: true, image: { width: up.infos.image.width, height: up.infos.image.height, format: up.infos.image.format }, ...r });
  } finally { up.cleanup(); }
}

// ── router ───────────────────────────────────────────────────────────────────
async function handle(req, res) {
  const url = new URL(req.url, 'http://local');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const m = req.method;
  const ip = clientIP(req);

  if ((m === 'GET' || m === 'HEAD') && (p === ADMIN_PATH || p.startsWith(ADMIN_PATH + '/'))) {
    return serveStatic(req, res, ADMIN_FILE, 'text/html; charset=utf-8', {
      'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
      // Không còn tải font ngoài (Google Fonts) → chạy tốt trong LAN không Internet
      'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    });
  }
  if ((m === 'GET' || m === 'HEAD') && p === '/client/VisionClient.lua') {
    return serveStatic(req, res, LUA_FILE, 'text/plain; charset=utf-8', { 'Content-Disposition': 'inline; filename="VisionClient.lua"' });
  }
  if (m === 'GET' && p === '/') return send(res, 200, { service: 'ORC_XXtouch Vision', api: PREFIX, admin: ADMIN_PATH });

  if (!p.startsWith(PREFIX)) return sendErr(res, E.NOT_FOUND());
  const r = p.slice(PREFIX.length) || '/';

  // ── phiên đăng nhập trang quản trị (đổi key → cookie HttpOnly) ──
  if (m === 'POST' && r === '/session') {
    if (!sameOrigin(req)) return sendErr(res, E.UNAUTHORIZED('Sai nguồn gọi'));
    if (!rateOK(ip)) return sendErr(res, E.RATE_LIMITED(1000));
    const body = await readJSON(req, 4096);
    if (!keyMatches(body.key)) { metrics.inc('login_fail'); return sendErr(res, E.UNAUTHORIZED('API key không đúng')); }
    const sid = sessions.create({ ip });
    return send(res, 200, { success: true, expires_in_s: Math.round(C.SESSION_TTL_MS / 1000) },
      { 'Set-Cookie': sessions.cookie(sid, Math.round(C.SESSION_TTL_MS / 1000)) });
  }
  if (m === 'DELETE' && r === '/session') {
    sessions.destroy(Sessions.fromReq(req));
    return send(res, 200, { success: true }, { 'Set-Cookie': sessions.clearCookie() });
  }
  if (m === 'GET' && r === '/session') return send(res, 200, { success: true, authenticated: authKind(req, url) !== null, auth_required: C.AUTH });

  if (m === 'GET' && r === '/health') {
    const h = svc.health();
    const status = h.ocr.ready_workers > 0 ? 'ok' : 'starting';
    if (!authOK(req, url)) return send(res, status === 'ok' ? 200 : 503, { success: true, status });
    return send(res, status === 'ok' ? 200 : 503, { success: true, status, ...h, version: require('../package.json').version });
  }

  const kind = authKind(req, url);
  if (!kind) { metrics.inc('auth_fail'); return sendErr(res, E.UNAUTHORIZED()); }
  // Request GHI từ trình duyệt (cookie hoặc không cần key) phải cùng origin → trang web lạ không gọi lén được
  if ((kind === 'session' || kind === 'local') && m !== 'GET' && m !== 'HEAD' && !sameOrigin(req)) return sendErr(res, E.UNAUTHORIZED('Sai nguồn gọi'));
  // SSE là kết nối dài, không tính vào token bucket (đã giới hạn số kết nối riêng)
  if (r !== '/stream' && !rateOK(ip)) return sendErr(res, E.RATE_LIMITED(1000));
  metrics.inc('requests');

  // ════════════════ DEVICE HUB ════════════════
  let dm;
  // Thiết bị → server
  if (m === 'POST' && r === '/devices/heartbeat') {
    const out = hub.heartbeat(await readJSON(req, 16 * 1024), ip);
    if (out.error) return sendErr(res, E.BAD_REQUEST(out.error));
    return send(res, 200, { success: true, ...out });
  }
  if (m === 'POST' && r === '/devices/events') {
    const out = hub.ingest(await readJSON(req, 256 * 1024), ip);
    if (out.error) return sendErr(res, E.BAD_REQUEST(out.error));
    return send(res, 200, { success: true, ...out });
  }
  if (m === 'POST' && (dm = r.match(/^\/devices\/([A-Za-z0-9_\-.:]{3,64})\/screenshot$/))) {
    if (!hub.devices.has(dm[1])) { req.resume(); return sendErr(res, E.BAD_REQUEST('Thiết bị chưa gửi heartbeat')); }
    const up = await upload(req);
    try {
      if (up.files.image.size > C.HUB_SHOT_MAX_BYTES) throw E.TOO_LARGE(`Ảnh chụp tối đa ${Math.round(C.HUB_SHOT_MAX_BYTES / 1048576)}MB`);
      // tuỳ chọn ?analyze=1 → chạy Vision trên chính ảnh này (bản sao), job gắn device
      let jobId = null;
      if (url.searchParams.get('analyze') === '1') {
        const copy = path.join(C.TMP, path.basename(up.files.image.path) + '.an');
        fs.copyFileSync(up.files.image.path, copy);
        const meta = VisionService.parseMeta(up.fields, url.searchParams);
        meta.device_id = dm[1];
        jobId = svc.createJob({ ...up.files.image, path: copy }, up.infos.image, meta, VisionService.owner(meta, ip)).id;
      }
      const out = hub.addScreenshot(dm[1], up.files.image, up.infos.image);
      if (out.error) throw E.BAD_REQUEST(out.error);
      return send(res, 200, { success: true, ...out, job_id: jobId });
    } finally { up.cleanup(); }
  }
  // Quản trị ← server
  if (m === 'GET' && r === '/stream') {
    const lastId = Number(req.headers['last-event-id'] || url.searchParams.get('last_event_id'));
    if (!hub.openStream(req, res, Number.isFinite(lastId) ? lastId : null)) return sendErr(res, E.QUEUE_FULL(5000));
    return;
  }
  if (m === 'GET' && r === '/snapshot') return send(res, 200, { success: true, ...hub.snapshot(), vision: svc.health() });
  if (m === 'GET' && r === '/devices') {
    const q = url.searchParams;
    return send(res, 200, { success: true, summary: hub.summary(), ...hub.list({ q: q.get('q'), status: q.get('status'), online: q.get('online'), page: +q.get('page') || 1, per: +q.get('per') || 50 }) });
  }
  if (m === 'GET' && r === '/events') {
    const q = url.searchParams;
    return send(res, 200, { success: true, ...hub.events({ since: +q.get('since') || 0, device_id: q.get('device_id'), type: q.get('type'), limit: +q.get('limit') || 200 }) });
  }
  if (m === 'GET' && (dm = r.match(/^\/devices\/([A-Za-z0-9_\-.:]{3,64})\/screenshots\/(shot_[a-z0-9]{8,40})$/))) {
    const s = hub.getShot(dm[1], dm[2]);
    if (!s || !fs.existsSync(s.path)) return sendErr(res, E.NOT_FOUND('Ảnh không còn (đã hết hạn)'));
    res.writeHead(200, { 'Content-Type': s.format === 'jpeg' ? 'image/jpeg' : 'image/' + s.format, 'Cache-Control': 'private, max-age=600', 'X-Content-Type-Options': 'nosniff', 'Content-Length': s.size });
    return fs.createReadStream(s.path).pipe(res);
  }
  if (m === 'GET' && (dm = r.match(/^\/devices\/([A-Za-z0-9_\-.:]{3,64})$/))) {
    const d = hub.get(dm[1]);
    if (!d) return sendErr(res, E.NOT_FOUND('Không có thiết bị này'));
    return send(res, 200, { success: true, device: d });
  }

  // POST /analyze — nhận ảnh, tạo job, trả job_id ngay (hoặc chờ tối đa ?wait=ms)
  if (m === 'POST' && r === '/analyze') {
    const up = await upload(req);
    let meta;
    try { meta = VisionService.parseMeta(up.fields, url.searchParams); } catch (e) { up.cleanup(); throw e; }
    const owner = VisionService.owner(meta, ip);
    const job = svc.createJob(up.files.image, up.infos.image, meta, owner);
    const wait = numField(up.fields, url, 'wait', 0, 0, 600000);
    const j = await svc.jobs.wait(job, Math.min(wait, C.WAIT_MAX_MS));
    return sendJob(res, j.status === 'completed' || j.status === 'failed' ? 200 : 202, j);
  }

  // GET /jobs/:id?device_id=...&wait=ms
  let mm;
  if (m === 'GET' && (mm = r.match(/^\/jobs\/(vision_[a-z0-9]{8,40})$/))) {
    const owner = VisionService.owner({ device_id: url.searchParams.get('device_id') }, ip);
    const job = svc.jobs.get(mm[1], owner);
    if (!job) return sendErr(res, E.NOT_FOUND('Không tìm thấy job (sai id, sai device_id hoặc đã bị dọn)'));
    const wait = numField({}, url, 'wait', 0, 0, 600000);
    const j = await svc.jobs.wait(job, Math.min(wait, C.WAIT_MAX_MS));
    return sendJob(res, 200, j);
  }
  if (m === 'GET' && r === '/jobs') return send(res, 200, { success: true, jobs: svc.jobs.list(100) });
  if (m === 'GET' && r === '/stats') return send(res, 200, { success: true, ...svc.stats(), hub: hub.status(), guard: guard.snapshot() });

  // POST /ocr — OCR đồng bộ (chẩn đoán)
  if (m === 'POST' && r === '/ocr') {
    return pixelCmd(req, res, url, 'ocr', (f, u) => {
      const meta = VisionService.parseMeta(f, u.searchParams);
      return { roi: meta.roi, language: meta.language };
    }, 'ocr_sync');
  }

  // POST /compare — so sánh 2 ảnh (field image + image_b)
  if (m === 'POST' && r === '/compare') {
    const up = await upload(req, ['image', 'image_b']);
    try {
      const sim = numField(up.fields, url, 'similarity', 95, 1, 100);
      const out = await svc.sync('compare', { path: up.files.image.path, path_b: up.files.image_b.path, similarity: sim }, 'compare');
      return send(res, 200, { success: true, ...out });
    } finally { up.cleanup(); }
  }

  // ── Màu (quy ước XXTouch: 0xRRGGBB, độ giống 1..100) ──
  if (m === 'POST' && r === '/color/points')
    return pixelCmd(req, res, url, 'colors', (f, u) => ({ points: jsonField(f, u, 'points', []) }), 'color');
  if (m === 'POST' && r === '/color/is')
    return pixelCmd(req, res, url, 'is_colors', (f, u) => ({ spec: jsonField(f, u, 'spec', []), similarity: numField(f, u, 'similarity', 90, 1, 100) }), 'color');
  if (m === 'POST' && r === '/color/find')
    return pixelCmd(req, res, url, 'find_color', (f, u) => ({
      spec: jsonField(f, u, 'spec', []), similarity: numField(f, u, 'similarity', 90, 1, 100),
      region: jsonField(f, u, 'region', null), max_results: numField(f, u, 'max_results', 1, 1, 100),
    }), 'color');
  if (m === 'POST' && r === '/color/dominant')
    return pixelCmd(req, res, url, 'dominant', (f, u) => ({ region: jsonField(f, u, 'region', null), k: numField(f, u, 'k', 5, 1, 16) }), 'color');
  if (m === 'POST' && r === '/color/signature')
    return pixelCmd(req, res, url, 'signature', (f, u) => ({ points: numField(f, u, 'points', 24, 6, 120), region: jsonField(f, u, 'region', null) }), 'color');

  // ── Màn hình mẫu ──
  if (m === 'GET' && r === '/screens') return send(res, 200, { success: true, screens: svc.screens.list().map((s) => ({ name: s.name, width: s.width, height: s.height, points: s.points.length, similarity: s.similarity, created_at: s.created_at })) });
  if (m === 'GET' && (mm = r.match(/^\/screens\/([A-Za-z0-9_\-.]{1,64})$/))) {
    const s = svc.screens.get(mm[1]); if (!s) return sendErr(res, E.NOT_FOUND('Không có màn hình mẫu này'));
    return send(res, 200, { success: true, screen: s });
  }
  if (m === 'POST' && r === '/screens') {
    const up = await upload(req);
    try {
      const name = String(up.fields.name || url.searchParams.get('name') || '');
      if (!ScreenStore.validName(name)) throw E.BAD_REQUEST('name chỉ gồm chữ, số, _ - . (tối đa 64 ký tự)');
      const n = numField(up.fields, url, 'points', 32, 6, 120);
      const sim = numField(up.fields, url, 'similarity', 90, 1, 100);
      const sig = await svc.sync('signature', { path: up.files.image.path, points: n, region: jsonField(up.fields, url, 'region', null) }, 'color');
      const s = { name, width: sig.image.width, height: sig.image.height, points: sig.points, similarity: sim, created_at: Date.now() };
      svc.screens.set(s);
      return send(res, 200, { success: true, screen: s, lua: sig.lua });
    } finally { up.cleanup(); }
  }
  if ((m === 'DELETE' && (mm = r.match(/^\/screens\/([A-Za-z0-9_\-.]{1,64})$/))) || (m === 'POST' && (mm = r.match(/^\/screens\/([A-Za-z0-9_\-.]{1,64})\/delete$/)))) {
    if (!ScreenStore.validName(mm[1])) return sendErr(res, E.BAD_REQUEST('Tên không hợp lệ'));
    return send(res, 200, { success: svc.screens.delete(mm[1]) });
  }
  if (m === 'POST' && r === '/screens/match') {
    return pixelCmd(req, res, url, 'match_screens', () => ({ screens: svc.screens.list() }), 'color');
  }

  return sendErr(res, E.NOT_FOUND());
}

const server = http.createServer((req, res) => {
  const t = Date.now();
  res.on('finish', () => metrics.observe('http', Date.now() - t));
  Promise.resolve().then(() => handle(req, res)).catch((e) => sendErr(res, e));
});
server.requestTimeout = C.UPLOAD_TIMEOUT_MS + C.WAIT_MAX_MS + 10_000;
server.headersTimeout = 15_000;
server.keepAliveTimeout = 30_000;

process.on('unhandledRejection', (r) => log('[unhandledRejection]', r && r.stack || r));
process.on('uncaughtException', (e) => log('[uncaughtException]', e && e.stack || e));
const shutdown = (sig) => { log(`[${sig}] dừng server`); hub.close(); server.close(); svc.close(); setTimeout(() => process.exit(0), 1500).unref(); };
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

server.on('error', (e) => { log('[listen]', e.code === 'EADDRINUSE' ? `Cổng ${C.PORT} đang bị dùng` : e.message); process.exit(1); });
server.listen(C.PORT, C.HOST, () => {
  log(`✅ ORC_XXtouch Vision đang chạy: http://${C.HOST}:${C.PORT}${PREFIX}  | Admin: ${ADMIN_PATH}`);
  log(`   OCR workers=${C.OCR_WORKERS} threads/worker=${C.OCR_THREADS_PER_WORKER} engine=${C.OCR_ENGINE} | AI=${C.AI_PROVIDER}${C.AI_PROVIDER !== 'off' ? ' ' + C.AI_MODEL : ''}`);
  if (!C.AUTH) log('   🔓 Xác thực: TẮT (dùng nội bộ) — chỉ nhận máy này + mạng LAN riêng (127.x, 10.x, 172.16-31.x, 192.168.x). Bật lại: VISION_AUTH=on');
  else if (C.API.generated) log(`   🔑 Đã tạo API key mới, xem tại: ${C.API.source}`);
  else log(`   🔑 API key lấy từ: ${C.API.source === 'env' ? 'biến môi trường VISION_API_KEY' : C.API.source}`);
});

module.exports = { server, svc };
