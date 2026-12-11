/**
 * modules/device-debug/index.js
 * -----------------------------------------------------------------------------
 * AI DEVICE DEBUG CENTER — module ĐỘC LẬP (không phụ thuộc module nào khác).
 *   require('./modules/device-debug').mount(app)   // gọi TRƯỚC app.use('/api', apiRoutes)
 *
 *   /api/device-debug/*   phone: Device Token riêng (X-Device-Id + X-Device-Token)
 *                         admin: cookie JWT / API Key + CSRF (dùng lại middleware có sẵn, chỉ import)
 *   /device-debug/        Dashboard "AI Device Debug"
 * Server chỉ là TRUNG GIAN lưu lỗi/log/ảnh; Claude Code đọc qua tools/dbg.js khi người dùng yêu cầu.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const { requireAdmin, requireRole, verifyAdmin, ADMIN_COOKIE, STAFF_ROLES } = require('../../middleware/auth');
const { verifyCsrf } = require('../../middleware/security');
const store = require('./store');
const svc = require('./service');
const bip = require('./banned-ip');

const canManage = requireRole('admin', 'manager', 'developer');
const canApprove = requireRole('admin', 'manager');
let readyPromise = null;
let cleanupTimer = null;

function ready() {
  if (!readyPromise) {
    readyPromise = store.init().then(() => {
      fs.mkdirSync(svc.UPLOAD_DIR, { recursive: true });
      const gi = path.join(svc.UPLOAD_DIR, '.gitignore');
      if (!fs.existsSync(gi)) fs.writeFileSync(gi, '*\n!.gitignore\n'); // ảnh debug KHÔNG bao giờ lên git
      if (!cleanupTimer) {
        cleanupTimer = setInterval(() => svc.cleanup().catch(() => {}), 6 * 3600 * 1000);
        if (cleanupTimer.unref) cleanupTimer.unref();
        setTimeout(() => svc.cleanup().catch(() => {}), 60000).unref();
      }
    });
  }
  return readyPromise;
}

const h = (fn) => (req, res) => Promise.resolve()
  .then(() => ready())
  .then(() => fn(req, res))
  .then((data) => { if (!res.headersSent) res.json({ ok: true, ...(data || {}) }); })
  .catch((e) => {
    if (res.headersSent) return;
    if (e instanceof svc.HttpError) return res.status(e.status).json({ ok: false, error: e.message, code: e.code });
    if (e && e.type === 'entity.too.large') return res.status(413).json({ ok: false, error: 'Dữ liệu quá lớn.' });
    // eslint-disable-next-line no-console
    console.error('[device-debug]', e && e.message);
    res.status(500).json({ ok: false, error: 'Lỗi máy chủ (device-debug).' });
  });
const actorOf = (req) => (req.admin && (req.admin.username || req.admin.via)) || 'unknown';

async function requireDevice(req, res, next) {
  try {
    await ready();
    const dev = await svc.verifyDeviceToken(req.get('x-device-id'), req.get('x-device-token'));
    if (!dev) return res.status(401).json({ ok: false, error: 'Device Token không hợp lệ.' });
    req.ddDevice = dev;
    req.ddSource = 'agent';
    next();
  } catch (e) { next(e); }
}

/**
 * Xác thực cho API GỬI DỮ LIỆU (event/log/image), 2 cách:
 *  1) Device Token (X-Device-Id + X-Device-Token) — dpm_debug.lua trên phone.
 *  2) API Key (X-API-Key, như mọi API trên trang API Documentation) + deviceId trong body/query
 *     — cho code tích hợp riêng. deviceId PHẢI có trong Registry và đang bật.
 */
function requireDeviceOrApiKey(req, res, next) {
  if (req.get('x-device-token')) return requireDevice(req, res, next);
  return requireAdmin(req, res, async () => {
    try {
      if (!req.viaApiKey) return res.status(403).json({ ok: false, error: 'Cần X-API-Key (code tích hợp) hoặc Device Token (phone).' });
      await ready();
      const id = (req.body && !Buffer.isBuffer(req.body) && req.body.deviceId) || req.query.deviceId;
      const dev = id ? await svc.getDevice(id) : null;
      if (!dev) return res.status(404).json({ ok: false, error: 'deviceId không có trong danh sách Thiết bị.' });
      if (!dev.enabled) return res.status(403).json({ ok: false, error: 'Device đang bị tắt.' });
      req.ddDevice = dev;
      req.ddSource = 'api';
      next();
    } catch (e) { next(e); }
  });
}

/**
 * Xác thực cho API IP BANNED (báo IP / xuất / so sánh), 3 cách:
 *  1) Device Token (phone, dpm_debug.lua)   2) X-API-Key (code riêng; deviceId TUỲ CHỌN)
 *  3) Cookie đăng nhập Dashboard (+ CSRF với POST; viewer chỉ được đọc).
 */
function requireDeviceOrAdmin(req, res, next) {
  if (req.get('x-device-token')) return requireDevice(req, res, next);
  return requireAdmin(req, res, () => verifyCsrf(req, res, async () => {
    try {
      if (req.method !== 'GET' && !['admin', 'manager', 'developer'].includes(req.admin.role)) return res.status(403).json({ ok: false, error: 'Không đủ quyền thực hiện thao tác này.' });
      await ready();
      const id = req.method !== 'GET' && req.body && req.body.deviceId;
      if (id) {
        const dev = await svc.getDevice(id);
        if (!dev) return res.status(404).json({ ok: false, error: 'deviceId không có trong danh sách Thiết bị.' });
        req.ddDevice = dev;
      }
      req.ddSource = req.viaApiKey ? 'api' : 'web';
      req.ddAdmin = true;
      next();
    } catch (e) { next(e); }
  }));
}

function buildRouter() {
  const r = express.Router();
  const rawImage = express.raw({ type: ['image/jpeg', 'image/png', 'application/octet-stream'], limit: '21mb' });
  // Ảnh dạng JSON base64: dùng media type RIÊNG để parser JSON chung (256kb, chỉ application/json) bỏ qua.
  const JSON_IMG_TYPE = 'application/vnd.dpm-debug+json';
  const jsonImage = express.json({ type: JSON_IMG_TYPE, limit: '30mb' });

  /* ---------------- GỬI DỮ LIỆU (phone: Device Token | code riêng: API Key) ---------------- */
  r.post('/event', requireDeviceOrApiKey, h(async (req) => svc.ingestEvent(req.ddDevice, req.body || {}, req, req.ddSource)));
  r.post('/log', requireDeviceOrApiKey, h(async (req) => svc.appendLog(req.ddDevice, req.body || {})));
  // Ảnh: (a) BYTES THÔ (Content-Type image/jpeg|png), metadata qua query; hoặc
  //      (b) JSON { eventId, kind, message, imageBase64 } với Content-Type application/vnd.dpm-debug+json.
  // XÁC THỰC TRƯỚC rồi mới đọc body ảnh (người lạ không ép server đọc vài chục MB được).
  // Dùng API Key thì deviceId đặt ở QUERY (?deviceId=) vì lúc xác thực body chưa được đọc.
  r.post('/image', requireDeviceOrApiKey, rawImage, jsonImage, h(async (req) => {
    const isJson = req.body && !Buffer.isBuffer(req.body) && typeof req.body === 'object';
    const m = isJson ? req.body : req.query;
    let buf = req.body;
    if (isJson) {
      const b64 = String(m.imageBase64 || '').replace(/^data:image\/[a-z]+;base64,/i, '').replace(/\s+/g, '');
      if (!b64) throw new svc.HttpError(400, 'Thiếu imageBase64.');
      if (!/^[A-Za-z0-9+/]+=*$/.test(b64)) throw new svc.HttpError(400, 'imageBase64 không hợp lệ.');
      buf = Buffer.from(b64, 'base64');
    }
    return svc.saveImage(req.ddDevice, buf, {
      eventId: m.eventId, kind: m.kind, message: m.message, application: m.application,
      eventType: m.eventType ? String(m.eventType).toUpperCase() : undefined, deviceIp: m.deviceIp, req, source: req.ddSource,
    });
  }));

  /* ------------- IP BANNED (phone: Device Token | code riêng: API Key | Dashboard) ------------- */
  // Báo IP acc DIE: { ip, country, account?, app?, reason? } hoặc { items:[...] } (≤ 500).
  r.post('/banned-ip', requireDeviceOrAdmin, h(async (req) => bip.report(req.ddDevice, req.body || {}, req.ddSource)));
  // Xuất TOÀN BỘ IP đã ban: ?format=json|txt|csv &country=VN,US &days=30 &download=1 &withCountry=1
  r.get('/banned-ips', requireDeviceOrAdmin, h(async (req, res) => {
    const q = req.query || {};
    const fmtOut = String(q.format || 'json').toLowerCase();
    const data = await bip.list(q, req.ddAdmin && q.detail === '1');
    res.setHeader('Cache-Control', 'no-store');
    if (fmtOut === 'txt' || fmtOut === 'csv') {
      const stamp = new Date().toISOString().slice(0, 10);
      res.setHeader('Content-Type', fmtOut === 'csv' ? 'text/csv; charset=utf-8' : 'text/plain; charset=utf-8');
      if (q.download) res.setHeader('Content-Disposition', `attachment; filename="banned-ips-${stamp}.${fmtOut}"`);
      res.send(fmtOut === 'csv' ? bip.toCsv(data.items) : bip.toTxt(data.items, q.withCountry === '1'));
      return undefined;
    }
    return data;
  }));
  // So sánh: { ips:[...] } (POST) hoặc ?ip=a,b,c (GET) -> { banned, clean, invalid }
  r.post('/banned-ip/check', requireDeviceOrAdmin, h(async (req) => bip.check(req.body || {})));
  r.get('/banned-ip/check', requireDeviceOrAdmin, h(async (req) => bip.check(req.query || {})));

  /* ---------------- OCR TRỰC TIẾP: gửi ảnh -> nhận text + vùng + toạ độ (KHÔNG lưu ảnh) ----------------
   * Xác thực: Device Token (phone) | X-API-Key | cookie Dashboard (+CSRF). XÁC THỰC TRƯỚC rồi mới đọc ảnh.
   * Ảnh: (a) BYTES THÔ (image/png|jpeg|octet-stream) + tham số ở QUERY: lang, roi, find
   *      (b) JSON { imageBase64, lang, roi, find } với Content-Type application/vnd.dpm-debug+json. */
  const requireReader = (req, res, next) => (req.get('x-device-token') ? requireDevice(req, res, next) : requireAdmin(req, res, () => verifyCsrf(req, res, next)));
  r.post('/ocr', requireReader, rawImage, jsonImage, h(async (req) => {
    const isJson = req.body && !Buffer.isBuffer(req.body) && typeof req.body === 'object';
    const m = isJson ? Object.assign({}, req.query, req.body) : req.query;
    let buf = req.body;
    if (isJson) {
      const b64 = String(m.imageBase64 || '').replace(/^data:image\/[a-z]+;base64,/i, '').replace(/\s+/g, '');
      if (!b64) throw new svc.HttpError(400, 'Thiếu imageBase64.');
      if (!/^[A-Za-z0-9+/]+=*$/.test(b64)) throw new svc.HttpError(400, 'imageBase64 không hợp lệ.');
      buf = Buffer.from(b64, 'base64');
    }
    return { ocr: await svc.ocrBuffer(Buffer.isBuffer(buf) ? buf : null, { lang: m.lang, roi: m.roi, find: m.find }) };
  }));

  /* ----------------------------------- ADMIN ----------------------------------- */
  r.use(requireAdmin);
  r.use(verifyCsrf);

  r.get('/banned-ip/history', h(async (req) => bip.history(req.query.ip)));
  r.post('/banned-ips/delete', canApprove, h(async (req) => bip.remove(req.body || {}, actorOf(req))));

  r.get('/devices', h(async () => ({ devices: await svc.listDevices() })));
  // Lấy lỗi QUA API (X-API-Key) -> lỗi NEW chuyển READ (trả về vẫn hiện NEW = "lỗi mới với bạn").
  // Admin xem trên Dashboard (cookie) KHÔNG đổi trạng thái.
  const strip = (e) => { const o = { ...e }; delete o._id; return o; };
  r.get('/events', h(async (req) => {
    const evs = await svc.listEvents(req.query || {});
    if (req.viaApiKey) await svc.markReadByApi(evs.filter((e) => e.status === 'NEW').map((e) => e._id), 'api');
    return { events: evs.map(strip) };
  }));
  r.get('/events/:eventId', h(async (req) => {
    const ev = await svc.getEvent(req.params.eventId);
    if (req.viaApiKey && ev.status === 'NEW') await svc.markReadByApi([ev._id], 'api');
    return { event: strip(ev) };
  }));
  // Xoá lỗi: { all:true } | { deviceId } | { eventIds:[...] } — chỉ admin/manager.
  r.post('/events/delete', canApprove, h(async (req) => svc.deleteEvents(req.body || {}, actorOf(req))));
  r.post('/events/:eventId/status', canManage, h(async (req) => svc.setEventStatus(req.params.eventId, req.body.status, actorOf(req))));
  r.get('/images', h(async (req) => ({ images: await svc.listImages(req.query || {}) })));
  r.get('/image/:imageId', async (req, res) => {
    try {
      await ready();
      const f = await svc.imageFile(req.params.imageId);
      res.setHeader('Content-Type', f.mime);
      res.setHeader('Cache-Control', 'private, max-age=86400');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-DD-Device', String(f.row.device_id)); // trang Soi màu cần biết máy nào để "Chụp PNG chuẩn"
      if (req.query.download) res.setHeader('Content-Disposition', `attachment; filename="debug-${f.row.device_id}-${f.row.image_uid}.${f.mime === 'image/png' ? 'png' : 'jpg'}"`);
      fs.createReadStream(f.abs).pipe(res);
    } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message }); }
  });

  // Đọc chữ (OCR) trong ảnh debug: ?lang=auto|vi|en|zh|ja|ko|th|ru|ar|hi|el|uk|he|km|lo|my|bn|ta|te|si|ka|hy|am|gu|pa|kn|ml &roi=x1,y1,x2,y2 (chỉ đọc vùng) &refresh=1 (bỏ cache).
  r.get('/image/:imageId/ocr', h(async (req) => ({ ocr: await svc.ocrImage(req.params.imageId, { lang: req.query.lang, roi: req.query.roi, refresh: req.query.refresh === '1' || req.query.refresh === 'true' }) })));

  r.get('/sessions', h(async (req) => ({ sessions: await svc.listSessions(req.query || {}) })));
  r.post('/session/create', canManage, h(async (req) => ({ session: await svc.createSession(req.body || {}, actorOf(req)) })));
  r.get('/session/:sessionId', h(async (req) => ({ session: await svc.getSession(req.params.sessionId) })));
  r.post('/session/:sessionId/action', canManage, h(async (req) => ({ action: await svc.addAction(req.params.sessionId, req.body || {}, actorOf(req)) })));
  r.post('/session/:sessionId/approve', canApprove, h(async (req) => ({ action: await svc.approveAction(req.params.sessionId, req.body || {}, actorOf(req)) })));
  r.post('/session/:sessionId/action-result', canManage, h(async (req) => ({ action: await svc.setActionResult(req.params.sessionId, req.body || {}, actorOf(req)) })));
  r.post('/session/:sessionId/result', canManage, h(async (req) => ({ session: await svc.updateSession(req.params.sessionId, req.body || {}, actorOf(req)) })));

  r.post('/device/:deviceId/screenshot-request', canManage, h(async (req) => svc.requestScreenshot(req.params.deviceId, actorOf(req), req.body && req.body.sessionId, req.body && req.body.format)));
  // OCR màn hình HIỆN TẠI của device: server chụp qua XTouch rồi đọc — text + vùng + toạ độ. Không lưu ảnh.
  r.get('/device/:deviceId/screen-ocr', canManage, h(async (req) => ({ ocr: await svc.ocrScreen(req.params.deviceId, { lang: req.query.lang, roi: req.query.roi, find: req.query.find }) })));
  r.post('/device/:deviceId/config', requireRole('admin'), h(async (req) => ({ debug: await svc.setDeviceDebug(req.params.deviceId, req.body || {}, actorOf(req)) })));
  r.post('/device/:deviceId/ssh-check', canManage, h(async (req) => svc.sshCheck(req.params.deviceId, actorOf(req))));
  r.get('/device/:deviceId/agent', requireRole('admin'), h(async (req, res) => {
    const dev = await svc.getDevice(req.params.deviceId);
    if (!dev) throw new svc.HttpError(404, 'Device không có trong Registry.');
    const s = await svc.getSettings();
    const tok = await svc.ensureToken(dev.id);
    const safe = (v) => { if (!/^[\x20-\x7e]*$/.test(v) || /["\\]/.test(v)) throw new Error('unsafe'); return v; };
    const code = fs.readFileSync(path.join(__dirname, 'agent', 'dpm_debug.lua'), 'utf8')
      .replace('__SERVER_URL__', safe(s.effectiveServerUrl)).replace('__DEVICE_ID__', String(dev.id)).replace('__DEVICE_TOKEN__', safe(tok));
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="dpm_debug_${dev.id}.lua"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(code);
  }));
  r.post('/device/:deviceId/token-rotate', requireRole('admin'), h(async (req) => { const d = await svc.getDevice(req.params.deviceId); if (!d) throw new svc.HttpError(404, 'Không có device.'); await svc.ensureToken(d.id, true); return { deviceId: d.id }; }));
  r.get('/settings', h(async () => ({ settings: await svc.getSettings() })));
  r.post('/settings', requireRole('admin'), h(async (req) => ({ settings: await svc.saveSettings(req.body || {}) })));
  r.post('/cleanup', requireRole('admin'), h(async () => svc.cleanup()));

  r.use((req, res) => res.status(404).json({ ok: false, error: 'Not found' }));
  return r;
}

/** Khung giao diện đồng bộ Dashboard: đọc (CHỈ ĐỌC) public/admin/index.html lấy CSS + sidebar. */
function renderShell(pub) {
  const tpl = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
  let adminHtml = '';
  try { adminHtml = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'admin', 'index.html'), 'utf8'); } catch (_) {}
  const css = (adminHtml.match(/<link[^>]+href="\/static\/css\/[^"]+"[^>]*>/g) || []).join('\n');
  let side = (adminHtml.match(/<aside class="sidebar[\s\S]*?<\/aside>/) || [''])[0];
  side = side.replace(/<a class="nav-link( active)?" data-page="([a-z]+)"/g, (m, act, page) => `<a class="nav-link" data-page="${page}" href="${page === 'dashboard' ? '/admin' : '/admin/' + page}"`)
    .replace(/<a class="nav-link( active)?" href="\/device-debug\/"/, '<a class="nav-link active" href="/device-debug/"');
  if (!side) side = '<aside class="sidebar glass"><div class="brand"><i class="bi bi-broadcast text-info"></i> <span>View Control</span></div><nav class="nav flex-column" id="menu"><a class="nav-link" href="/admin"><i class="bi bi-speedometer2"></i> <span class="nav-txt">Dashboard</span></a><a class="nav-link active" href="/device-debug/"><i class="bi bi-bug"></i> <span class="nav-txt">AI Device Debug</span></a></nav></aside>';
  return tpl.replace('<!--DD_ADMIN_CSS-->', css).replace('<!--DD_SIDEBAR-->', side);
}

function mount(app) {
  app.use('/api/device-debug', buildRouter());
  // Đưa API gửi lỗi + mẫu code lên trang "API Documentation" (không sửa file docs cũ).
  try { require('./docs').register(); } catch (e) { console.error('[device-debug] docs:', e && e.message); } // eslint-disable-line no-console
  const pub = path.join(__dirname, 'public');
  app.use('/device-debug/assets', express.static(pub, { index: false, etag: true, maxAge: 0, setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') }));
  app.get(['/device-debug', '/device-debug/'], (req, res) => {
    const tok = req.cookies && req.cookies[ADMIN_COOKIE];
    const p = tok && verifyAdmin(tok);
    if (!p || !STAFF_ROLES.includes(p.role)) return res.redirect('/');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.type('html').send(renderShell(pub));
  });
  ready().catch((e) => { console.error('[device-debug] init lỗi:', e && e.message); readyPromise = null; }); // eslint-disable-line no-console
}

module.exports = { mount, ready };
