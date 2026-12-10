/**
 * modules/device-debug/service.js
 * -----------------------------------------------------------------------------
 * AI DEVICE DEBUG CENTER — nghiệp vụ. Server là TRUNG GIAN: nhận + lưu lỗi/log/ảnh từ phone;
 * Claude Code (trên PC, khi người dùng yêu cầu) đọc qua tools/dbg.js hoặc API rồi ghi kết quả lại.
 * Hoàn toàn ĐỘC LẬP với module khác. Chỉ ĐỌC bảng devices của hệ thống.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const config = require('../../config/config');
const aes = require('../../services/crypto');
const store = require('./store');
const img = require('./lib/image');
const ssh = require('./lib/ssh');

const { db } = store;
const ROOT = path.resolve(__dirname, '..', '..');
// Server thử nghiệm (test/harness.js) đặt DEVICE_DEBUG_UPLOAD_DIR riêng -> KHÔNG bao giờ đụng ảnh của web thật.
const UPLOAD_DIR = path.resolve(process.env.DEVICE_DEBUG_UPLOAD_DIR || path.join(ROOT, 'uploads', 'device-debug'));

const EVENT_TYPES = ['ERROR', 'TEXT', 'LOG', 'STACK', 'SCREENSHOT', 'IMAGE', 'DEVICE_INFO', 'APP_INFO', 'NETWORK_ERROR', 'XTOUCH_RESULT'];
const SESSION_STATUSES = ['RECEIVED', 'ANALYZING', 'SSH_CONNECTING', 'INSPECTING', 'FIX_REQUIRED', 'FIXING', 'VERIFYING', 'SUCCESS', 'FAILED'];
const ACTION_KINDS = ['NOTE', 'INSPECT', 'SCREENSHOT', 'FIX', 'VERIFY'];
const LAYERS = ['PHONE', 'XTOUCH', 'APPLICATION', 'SERVER', 'NETWORK', 'UNKNOWN'];
const EVENT_UID_RE = /^[A-Za-z0-9_.:-]{4,80}$/;
const UID_RE = /^[a-f0-9-]{36}$/;

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const now = () => Date.now();
class HttpError extends Error { constructor(status, msg, code) { super(msg); this.status = status; this.code = code; } }

/* ================================ SETTINGS ================================ */
const DEFAULTS = { retentionDays: '7', maxStorageMB: '2048', maxImageMB: '5', serverUrl: '' };
function lanUrl() {
  const port = process.env.DEVICE_DEBUG_PORT_OVERRIDE || config.port;
  for (const list of Object.values(os.networkInterfaces())) {
    for (const n of list || []) if (n.family === 'IPv4' && !n.internal && /^(192\.168|10\.|172\.(1[6-9]|2\d|3[01]))/.test(n.address)) return `http://${n.address}:${port}`;
  }
  return `http://127.0.0.1:${port}`;
}
async function getSettings() {
  const o = {};
  for (const k of Object.keys(DEFAULTS)) o[k] = await store.getSetting(k, DEFAULTS[k]);
  o.effectiveServerUrl = o.serverUrl || lanUrl();
  return o;
}
async function saveSettings(b) {
  const lim = { retentionDays: [1, 365], maxStorageMB: [100, 100000], maxImageMB: [1, 20] };
  for (const [k, [lo, hi]] of Object.entries(lim)) {
    if (b[k] == null) continue;
    const v = Number(b[k]);
    if (!Number.isInteger(v) || v < lo || v > hi) throw new HttpError(400, `${k} phải trong ${lo}-${hi}`);
    await store.setSetting(k, v);
  }
  if (b.serverUrl != null) {
    const u = String(b.serverUrl).trim().replace(/\/+$/, '');
    if (u && !/^https?:\/\/[A-Za-z0-9.\-]+(:\d{1,5})?$/.test(u)) throw new HttpError(400, 'Server URL không hợp lệ');
    await store.setSetting('serverUrl', u);
  }
  return getSettings();
}

/* ============================== DEVICE TOKEN ============================== */
async function ensureToken(deviceId, rotate = false) {
  const cur = await db.get('SELECT * FROM device_debug_tokens WHERE device_id = ?', [deviceId]);
  if (cur && !rotate) { const p = aes.decrypt(cur.token_enc); if (p) return p; }
  const token = crypto.randomBytes(32).toString('hex');
  if (cur) await db.run('UPDATE device_debug_tokens SET token_hash=?, token_enc=?, created_at=? WHERE device_id=?', [sha(token), aes.encrypt(token), now(), deviceId]);
  else await db.run('INSERT INTO device_debug_tokens (device_id, token_hash, token_enc, created_at) VALUES (?, ?, ?, ?)', [deviceId, sha(token), aes.encrypt(token), now()]);
  return token;
}
async function verifyDeviceToken(deviceIdRaw, token) {
  const id = Number(deviceIdRaw);
  if (!Number.isInteger(id) || id <= 0 || !/^[a-f0-9]{64}$/.test(String(token || ''))) return null;
  const row = await db.get('SELECT token_hash FROM device_debug_tokens WHERE device_id = ?', [id]);
  if (!row) return null;
  const a = Buffer.from(sha(String(token)), 'hex'); const b = Buffer.from(row.token_hash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const dev = await getDevice(id);
  return dev && dev.enabled ? dev : null;
}

/* ================================ DEVICES ================================= */
async function getDevice(id) {
  return db.get('SELECT id, slug, name, host, http_port, screen_type, status, enabled, last_ping, updated_at FROM devices WHERE id = ?', [Number(id)]);
}
async function getDebugCfg(deviceId) {
  return (await db.get('SELECT * FROM device_debug_devices WHERE device_id = ?', [deviceId])) || { device_id: deviceId, debug_allowed: 0 };
}
/** Bản công khai — KHÔNG bao giờ trả đường dẫn key / user SSH ra API. */
function publicCfg(c) {
  return {
    debugAllowed: !!c.debug_allowed, sshConfigured: !!(c.ssh_user && c.ssh_key_path), sshPort: c.ssh_port || 22,
    lastSshCheckAt: c.last_ssh_check_at || null, lastSshOk: c.last_ssh_ok == null ? null : !!c.last_ssh_ok, lastSshMsg: c.last_ssh_msg || '',
  };
}
async function setDeviceDebug(deviceId, b, actor) {
  const dev = await getDevice(deviceId);
  if (!dev) throw new HttpError(404, 'Device không có trong Registry.');
  const cur = await getDebugCfg(dev.id);
  const next = { ...cur };
  if (b.debugAllowed != null) next.debug_allowed = b.debugAllowed ? 1 : 0;
  if (b.sshUser != null) { if (b.sshUser && !/^[a-z_][a-z0-9_-]{0,31}$/.test(b.sshUser)) throw new HttpError(400, 'SSH user không hợp lệ'); next.ssh_user = b.sshUser || null; }
  if (b.sshPort != null) { const p = Number(b.sshPort); if (!Number.isInteger(p) || p < 1 || p > 65535) throw new HttpError(400, 'SSH port không hợp lệ'); next.ssh_port = p; }
  if (b.sshKeyPath != null) {
    const kp = String(b.sshKeyPath).trim();
    if (kp && !fs.existsSync(kp)) throw new HttpError(400, 'File SSH key không tồn tại trên PC.');
    next.ssh_key_path = kp || null;
  }
  const exists = await db.get('SELECT device_id FROM device_debug_devices WHERE device_id = ?', [dev.id]);
  const args = [next.debug_allowed ? 1 : 0, next.ssh_user || null, next.ssh_port || null, next.ssh_key_path || null, now(), dev.id];
  if (exists) await db.run('UPDATE device_debug_devices SET debug_allowed=?, ssh_user=?, ssh_port=?, ssh_key_path=?, updated_at=? WHERE device_id=?', args);
  else await db.run('INSERT INTO device_debug_devices (debug_allowed, ssh_user, ssh_port, ssh_key_path, updated_at, device_id) VALUES (?, ?, ?, ?, ?, ?)', args);
  await store.log({ deviceId: dev.id, actor, event: 'device_cfg', message: `debugAllowed=${!!next.debug_allowed} sshConfigured=${!!(next.ssh_user && next.ssh_key_path)}` });
  return publicCfg(await getDebugCfg(dev.id));
}

async function listDevices() {
  const devs = await db.all('SELECT id, slug, name, host, screen_type, status, enabled, last_ping, updated_at FROM devices ORDER BY id');
  const cfg = new Map((await db.all('SELECT * FROM device_debug_devices')).map((c) => [c.device_id, c]));
  const lastEv = new Map((await db.all('SELECT e.device_id, e.created_at, e.event_type FROM device_debug_events e JOIN (SELECT device_id, MAX(id) mid FROM device_debug_events GROUP BY device_id) x ON x.mid = e.id')).map((r) => [r.device_id, r]));
  const lastErr = new Map((await db.all("SELECT e.device_id, e.created_at, e.message, e.category FROM device_debug_events e JOIN (SELECT device_id, MAX(id) mid FROM device_debug_events WHERE event_type IN ('ERROR','STACK','NETWORK_ERROR') GROUP BY device_id) x ON x.mid = e.id")).map((r) => [r.device_id, r]));
  const openSes = new Map((await db.all("SELECT s.device_id, s.status, s.session_uid FROM device_debug_sessions s JOIN (SELECT device_id, MAX(id) mid FROM device_debug_sessions GROUP BY device_id) x ON x.mid = s.id")).map((r) => [r.device_id, r]));
  const newCount = new Map((await db.all("SELECT device_id, COUNT(*) n FROM device_debug_events WHERE status='NEW' GROUP BY device_id")).map((r) => [r.device_id, Number(r.n)]));
  return devs.map((d) => {
    const le = lastEv.get(d.id); const lr = lastErr.get(d.id); const s = openSes.get(d.id);
    return {
      id: d.id, name: d.name, host: d.host, status: d.status, enabled: !!d.enabled, xtouch: d.screen_type === 'xxxviewcontrol',
      lastSeen: Math.max(le ? le.created_at : 0, d.status === 'online' ? (d.updated_at || 0) : 0) || null,
      lastEventAt: le ? le.created_at : null,
      lastError: lr ? { at: lr.created_at, message: String(lr.message || '').slice(0, 200), category: lr.category } : null,
      newEvents: newCount.get(d.id) || 0,
      debug: publicCfg(cfg.get(d.id) || {}),
      session: s ? { id: s.session_uid, status: s.status } : null,
    };
  });
}

/* ================================ EVENTS ================================== */
const SENSITIVE_KEY = /(pass(word)?|pwd|token|secret|cookie|authorization|api[_-]?key|private[_-]?key|session)/i;
function scrub(v, depth = 0) {
  if (depth > 6) return '[…]';
  if (Array.isArray(v)) return v.slice(0, 200).map((x) => scrub(x, depth + 1));
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v).slice(0, 200)) o[k] = SENSITIVE_KEY.test(k) ? '***' : scrub(x, depth + 1);
    return o;
  }
  if (typeof v === 'string') return maskText(v.slice(0, 4000));
  return v;
}
/** Che chuỗi bí mật trong text log (password=..., token: ..., Bearer ..., JWT). */
function maskText(s) {
  return String(s == null ? '' : s)
    .replace(/eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}/g, '***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***')
    .replace(/((?:password|passwd|pwd|pass|token|secret|api[_-]?key|cookie)\s*["']?\s*[=:]\s*["']?)([^\s"',;&]+)/gi, '$1***');
}

/** Phân loại lỗi (gợi ý ban đầu; Claude sẽ xác định lại khi phân tích). */
function classify(type, text) {
  const t = String(text || '').toLowerCase();
  if (type === 'NETWORK_ERROR' || /timeout|timed out|econn|connection (refused|reset)|network|dns|unreachable|socket|ssl|tls|proxy/.test(t)) return 'NETWORK';
  if (type === 'XTOUCH_RESULT' || /\.lua|lua:|attempt to (index|call|compare|perform)|stack traceback|xxtouch|xtouch|touch\.|screen\.find/.test(t)) return 'XTOUCH';
  if (/crash|sigsegv|exc_bad|exception|bundle|app\.run|not installed|terminated/.test(t)) return 'APPLICATION';
  if (/http\s?5\d\d|internal server|status 5\d\d|api .* (fail|error)/.test(t)) return 'SERVER';
  if (/not found|khong tim thay|không tìm thấy|find_color|ocr|ui|element|button/.test(t)) return 'UI';
  if (type === 'DEVICE_INFO' || type === 'APP_INFO') return 'INFO';
  return 'UNKNOWN';
}

function clientIp(req) { return String((req && (req.clientIp || req.ip)) || '').replace(/^::ffff:/, ''); }

async function activeSessionId(deviceId) {
  const s = await db.get("SELECT id FROM device_debug_sessions WHERE device_id = ? AND status NOT IN ('SUCCESS','FAILED') ORDER BY id DESC LIMIT 1", [deviceId]);
  return s ? s.id : null;
}

async function ingestEvent(device, b, req, source = 'agent') {
  const body = b || {};
  const type = String(body.eventType || 'ERROR').toUpperCase();
  if (!EVENT_TYPES.includes(type)) throw new HttpError(400, `eventType không hợp lệ (${EVENT_TYPES.join(', ')})`);
  let uid = body.eventId ? String(body.eventId) : `${device.id}-${crypto.randomUUID()}`;
  if (!EVENT_UID_RE.test(uid)) throw new HttpError(400, 'eventId không hợp lệ (4-80 ký tự A-Z a-z 0-9 _ . : -).');
  uid = `${device.id}:${uid.replace(/^\d+:/, '')}`; // gắn tiền tố device -> 2 device KHÔNG thể đụng event của nhau
  const ex = await db.get('SELECT * FROM device_debug_events WHERE event_uid = ?', [uid]);
  if (ex) return { duplicate: true, event: publicEvent(ex) };

  const message = maskText(String(body.message || '').slice(0, 4000));
  const logText = maskText(String(body.log || '').slice(0, 200000));
  const stack = maskText(String(body.stack || '').slice(0, 100000));
  let info = null;
  if (body.info != null || body.app != null) {
    const s = JSON.stringify(scrub({ device: body.info || undefined, app: body.app || undefined }));
    info = s.length > 20000 ? s.slice(0, 20000) : s;
  }
  const reportedIp = body.deviceIp ? String(body.deviceIp).slice(0, 64) : null;
  const sockIp = clientIp(req);
  const ipVerified = source === 'server' ? 1 : (sockIp === device.host ? 1 : 0);
  const ts = now();
  const sessionId = await activeSessionId(device.id);
  await db.run(
    `INSERT INTO device_debug_events (event_uid, device_id, device_ip, ip_verified, event_type, category, application, message, log_text, stack, info_json, source, status, session_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'NEW', ?, ?, ?)`,
    [uid, device.id, reportedIp || sockIp || null, ipVerified, type, classify(type, `${message}\n${logText}\n${stack}`), body.application ? String(body.application).slice(0, 128) : null,
      message, logText || null, stack || null, info, source, sessionId, ts, ts]);
  const ev = await db.get('SELECT * FROM device_debug_events WHERE event_uid = ?', [uid]);
  const warn = [];
  if (reportedIp && reportedIp !== device.host) warn.push(`IP phone báo (${reportedIp}) KHÁC Registry (${device.host})`);
  if (source !== 'server' && sockIp && sockIp !== device.host) warn.push(`IP kết nối (${sockIp}) KHÁC Registry (${device.host})`);
  await store.log({ eventId: ev.id, deviceId: device.id, sessionId, actor: source, event: 'event_received', level: warn.length ? 'warn' : 'info', message: `${type} ${message.slice(0, 200)}${warn.length ? ' | ' + warn.join('; ') : ''}` });
  return { duplicate: false, event: publicEvent(ev), warnings: warn };
}

async function appendLog(device, b) {
  const uid = `${device.id}:${String((b && b.eventId) || '').replace(/^\d+:/, '')}`;
  const ev = await db.get('SELECT * FROM device_debug_events WHERE event_uid = ?', [uid]);
  if (!ev) throw new HttpError(404, 'Không có event (eventId) của device này.');
  const add = maskText(String((b && b.log) || '').slice(0, 100000));
  if (!add) throw new HttpError(400, 'Log rỗng.');
  const merged = `${ev.log_text || ''}${ev.log_text ? '\n' : ''}${add}`.slice(-200000);
  await db.run('UPDATE device_debug_events SET log_text=?, updated_at=? WHERE id=?', [merged, now(), ev.id]);
  return { eventId: ev.event_uid, logBytes: merged.length };
}

function publicEvent(e) {
  if (!e) return null;
  let info = null; try { info = e.info_json ? JSON.parse(e.info_json) : null; } catch (_) {}
  return {
    eventId: e.event_uid, deviceId: e.device_id, deviceIp: e.device_ip, ipVerified: !!e.ip_verified, eventType: e.event_type, category: e.category,
    application: e.application, message: e.message, log: e.log_text, stack: e.stack, info, source: e.source, status: e.status,
    createdAt: e.created_at, updatedAt: e.updated_at,
  };
}

/* ================================ IMAGES ================================== */
async function saveImage(device, buf, opts = {}) {
  const s = await getSettings();
  const maxBytes = Number(s.maxImageMB) * 1024 * 1024;
  if (!Buffer.isBuffer(buf) || !buf.length) throw new HttpError(400, 'Không có dữ liệu ảnh (gửi bytes ảnh trong body, Content-Type image/jpeg|image/png).');
  if (buf.length > maxBytes) throw new HttpError(413, `Ảnh quá lớn (>${s.maxImageMB}MB).`);
  const kind = img.sniff(buf);
  if (!kind) throw new HttpError(415, 'File không phải ảnh JPEG/PNG hợp lệ (kiểm tra theo chữ ký file).');
  if (!img.looksComplete(buf, kind.mime)) throw new HttpError(400, 'Ảnh bị cắt/không trọn vẹn.');
  const dim = img.dimensions(buf, kind.mime);
  if (dim.width && (dim.width > 10000 || dim.height > 10000)) throw new HttpError(400, 'Kích thước ảnh bất thường.');

  let ev = null;
  if (opts.eventId) {
    const uid = `${device.id}:${String(opts.eventId).replace(/^\d+:/, '')}`;
    ev = await db.get('SELECT * FROM device_debug_events WHERE event_uid = ?', [uid]);
    if (!ev) throw new HttpError(404, 'eventId không thuộc device này.');
  } else {
    const r = await ingestEvent(device, { eventType: opts.eventType || 'SCREENSHOT', message: opts.message || 'Screenshot', application: opts.application, info: opts.info, deviceIp: opts.deviceIp }, opts.req, opts.source || 'agent');
    ev = await db.get('SELECT * FROM device_debug_events WHERE event_uid = ?', [r.event.eventId]);
  }
  const uidImg = crypto.randomUUID();
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const rel = path.join(String(device.id), day, `${uidImg}.${kind.ext}`);
  const abs = path.join(UPLOAD_DIR, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, buf, { flag: 'wx' });
  const k = ['screenshot', 'image'].includes(opts.kind) ? opts.kind : 'screenshot';
  await db.run(
    'INSERT INTO device_debug_images (image_uid, event_id, device_id, kind, file_path, mime, size_bytes, sha256, width, height, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [uidImg, ev.id, device.id, k, rel.replace(/\\/g, '/'), kind.mime, buf.length, sha(buf), dim.width, dim.height, opts.source || 'agent', now()]);
  await store.log({ eventId: ev.id, deviceId: device.id, sessionId: ev.session_id, actor: opts.source || 'agent', event: 'image_received', message: `${kind.mime} ${dim.width}x${dim.height} ${Math.round(buf.length / 1024)}KB` });
  return { imageId: uidImg, eventId: ev.event_uid, mime: kind.mime, width: dim.width, height: dim.height, bytes: buf.length };
}

function publicImage(r) { return { imageId: r.image_uid, kind: r.kind, mime: r.mime, bytes: r.size_bytes, width: r.width, height: r.height, source: r.source, createdAt: r.created_at, url: `/api/device-debug/image/${r.image_uid}` }; }

async function imageFile(imageUid) {
  if (!UID_RE.test(String(imageUid))) throw new HttpError(400, 'imageId không hợp lệ.');
  const r = await db.get('SELECT * FROM device_debug_images WHERE image_uid = ?', [imageUid]);
  if (!r) throw new HttpError(404, 'Không có ảnh.');
  const abs = path.resolve(UPLOAD_DIR, r.file_path);
  if (!abs.startsWith(UPLOAD_DIR + path.sep)) throw new HttpError(400, 'Đường dẫn ảnh không hợp lệ.');
  if (!fs.existsSync(abs)) throw new HttpError(410, 'File ảnh đã bị xoá theo chính sách lưu trữ.');
  return { abs, mime: r.mime, row: r };
}

async function listEvents(q = {}) {
  const w = []; const a = [];
  if (q.deviceId) { w.push('e.device_id = ?'); a.push(Number(q.deviceId)); }
  if (q.type) { w.push('e.event_type = ?'); a.push(String(q.type)); }
  if (q.category) { w.push('e.category = ?'); a.push(String(q.category)); }
  if (q.status) { w.push('e.status = ?'); a.push(String(q.status)); }
  if (q.q) { const s = `%${String(q.q).slice(0, 100)}%`; w.push('(e.message LIKE ? OR e.log_text LIKE ? OR e.stack LIKE ? OR e.application LIKE ?)'); a.push(s, s, s, s); }
  const limit = Math.min(Number(q.limit) || 200, 1000);
  const rows = await db.all(`SELECT e.*, d.name AS device_name, (SELECT COUNT(*) FROM device_debug_images i WHERE i.event_id = e.id) AS images
    FROM device_debug_events e LEFT JOIN devices d ON d.id = e.device_id ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY e.id DESC LIMIT ${limit}`, a);
  return rows.map((r) => { const e = publicEvent(r); e._id = r.id; e.deviceName = r.device_name; e.images = Number(r.images); e.log = e.log ? e.log.slice(0, 300) : null; e.stack = e.stack ? e.stack.slice(0, 200) : null; return e; });
}

async function getEvent(uid) {
  const e = await db.get('SELECT e.*, d.name AS device_name FROM device_debug_events e LEFT JOIN devices d ON d.id = e.device_id WHERE e.event_uid = ?', [String(uid)]);
  if (!e) throw new HttpError(404, 'Không có event.');
  const out = publicEvent(e); out._id = e.id; out.deviceName = e.device_name;
  out.images = (await db.all('SELECT * FROM device_debug_images WHERE event_id = ? ORDER BY id', [e.id])).map(publicImage);
  out.timeline = await db.all('SELECT ts, level, actor, event, message FROM device_debug_logs WHERE event_id = ? ORDER BY id', [e.id]);
  const s = e.session_id ? await db.get('SELECT session_uid, status FROM device_debug_sessions WHERE id = ?', [e.session_id]) : null;
  out.session = s ? { id: s.session_uid, status: s.status } : null;
  return out;
}

/**
 * Đánh dấu READ khi lỗi được LẤY QUA API (X-API-Key / Claude dbg.js). Admin xem trên Dashboard
 * KHÔNG đổi trạng thái -> NEW nghĩa là "chưa có bên nào gọi API lấy lỗi này". Chỉ NEW -> READ.
 */
async function markReadByApi(ids, actor) {
  const list = (ids || []).map(Number).filter(Boolean);
  let n = 0;
  for (let i = 0; i < list.length; i += 500) {
    const ch = list.slice(i, i + 500); const ph = ch.map(() => '?').join(',');
    const rows = await db.all(`SELECT id, device_id FROM device_debug_events WHERE status = 'NEW' AND id IN (${ph})`, ch);
    if (!rows.length) continue;
    const rid = rows.map((r) => r.id);
    await db.run(`UPDATE device_debug_events SET status = 'READ', updated_at = ? WHERE status = 'NEW' AND id IN (${rid.map(() => '?').join(',')})`, [now(), ...rid]);
    for (const r of rows) await store.log({ eventId: r.id, deviceId: r.device_id, actor, event: 'event_status', message: 'READ (lấy qua API)' });
    n += rows.length;
  }
  return n;
}

async function setEventStatus(uid, status, actor) {
  if (!['NEW', 'READ', 'RESOLVED', 'IGNORED'].includes(status)) throw new HttpError(400, 'status không hợp lệ');
  const e = await db.get('SELECT id, device_id FROM device_debug_events WHERE event_uid = ?', [String(uid)]);
  if (!e) throw new HttpError(404, 'Không có event.');
  await db.run('UPDATE device_debug_events SET status=?, updated_at=? WHERE id=?', [status, now(), e.id]);
  await store.log({ eventId: e.id, deviceId: e.device_id, actor, event: 'event_status', message: status });
  return { ok: true };
}

/**
 * XOÁ lỗi (kèm ảnh trên đĩa + nhật ký của lỗi). Phạm vi: eventIds cụ thể | 1 device | tất cả.
 * Phiên debug được GIỮ (chỉ mất liên kết tới lỗi đã xoá). Ghi lại ai xoá, xoá bao nhiêu.
 */
async function deleteEvents(b, actor) {
  const w = []; const a = [];
  if (Array.isArray(b.eventIds) && b.eventIds.length) { w.push(`event_uid IN (${b.eventIds.map(() => '?').join(',')})`); a.push(...b.eventIds.map(String).slice(0, 1000)); }
  else if (b.deviceId) { w.push('device_id = ?'); a.push(Number(b.deviceId)); }
  else if (b.all !== true) throw new HttpError(400, 'Chọn phạm vi xoá: eventIds, deviceId hoặc all:true.');
  const where = w.length ? 'WHERE ' + w.join(' AND ') : '';
  const evs = await db.all(`SELECT id, device_id FROM device_debug_events ${where}`, a);
  if (!evs.length) return { deletedEvents: 0, deletedImages: 0 };
  const ids = evs.map((e) => e.id);
  let deletedImages = 0;
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500); const ph = chunk.map(() => '?').join(',');
    const imgs = await db.all(`SELECT id, file_path FROM device_debug_images WHERE event_id IN (${ph})`, chunk);
    for (const im of imgs) { try { fs.unlinkSync(path.join(UPLOAD_DIR, im.file_path)); } catch (_) {} deletedImages++; }
    await db.run(`DELETE FROM device_debug_images WHERE event_id IN (${ph})`, chunk);
    await db.run(`DELETE FROM device_debug_logs WHERE event_id IN (${ph})`, chunk);
    await db.run(`DELETE FROM device_debug_events WHERE id IN (${ph})`, chunk);
  }
  const scope = b.eventIds && b.eventIds.length ? `${evs.length} lỗi chọn` : (b.deviceId ? `toàn bộ lỗi device #${b.deviceId}` : 'TẤT CẢ lỗi');
  await store.log({ deviceId: b.deviceId ? Number(b.deviceId) : null, actor, event: 'events_deleted', level: 'warn', message: `Xoá ${scope}: ${evs.length} lỗi, ${deletedImages} ảnh` });
  return { deletedEvents: evs.length, deletedImages };
}

/* ====================== MỐC ĐỌC RIÊNG CỦA CLAUDE ======================
 * Trạng thái NEW/READ là của người xem Dashboard. Claude dùng mốc riêng (id lỗi cuối đã lấy)
 * để "lấy lỗi mới" KHÔNG bao giờ lẫn lỗi cũ và KHÔNG sót lỗi mà người dùng đã mở xem trên web. */
// Mốc chung + mốc RIÊNG từng device (lấy "lỗi máy X" không làm sót/lặp lỗi máy khác).
const ckey = (deviceId) => (deviceId ? `claude_cursor_event_id:${Number(deviceId)}` : 'claude_cursor_event_id');
async function claudeCursor(deviceId) {
  const g = Number(await store.getSetting(ckey(), '0')) || 0;
  if (!deviceId) return g;
  return Math.max(g, Number(await store.getSetting(ckey(deviceId), '0')) || 0);
}
async function setClaudeCursor(id, deviceId) {
  await store.setSetting(ckey(deviceId), Number(id) || 0);
  await store.setSetting(deviceId ? `claude_cursor_at:${Number(deviceId)}` : 'claude_cursor_at', Date.now());
}
async function eventsForClaude(q = {}) {
  const cur = q.all ? 0 : await claudeCursor(q.deviceId);
  const w = ['e.id > ?', "e.status NOT IN ('IGNORED','RESOLVED')"]; const a = [cur];
  if (q.deviceId) { w.push('e.device_id = ?'); a.push(Number(q.deviceId)); }
  let rows = await db.all(`SELECT e.*, d.name AS device_name, (SELECT COUNT(*) FROM device_debug_images i WHERE i.event_id = e.id) AS images
    FROM device_debug_events e LEFT JOIN devices d ON d.id = e.device_id WHERE ${w.join(' AND ')} ORDER BY e.id LIMIT ${Math.min(Number(q.limit) || 100, 500)}`, a);
  // Lấy CHUNG: bỏ lỗi của máy đã được lấy riêng trước đó (<= mốc riêng của máy đó) -> không lặp lại.
  if (!q.deviceId && !q.all) {
    const per = await db.all("SELECT skey, svalue FROM device_debug_settings WHERE skey LIKE 'claude_cursor_event_id:%'");
    const m = new Map(per.map((p) => [Number(p.skey.split(':')[1]), Number(p.svalue) || 0]));
    rows = rows.filter((r) => r.id > (m.get(r.device_id) || 0));
  }
  const maxAll = await db.get('SELECT COALESCE(MAX(id),0) m FROM device_debug_events');
  const atKey = q.deviceId ? `claude_cursor_at:${Number(q.deviceId)}` : 'claude_cursor_at';
  return { cursor: cur, cursorAt: Number(await store.getSetting(atKey, '0')) || Number(await store.getSetting('claude_cursor_at', '0')) || null, maxId: Number(maxAll.m), rows };
}

async function listImages(q = {}) {
  const rows = await db.all(`SELECT i.*, e.event_uid FROM device_debug_images i LEFT JOIN device_debug_events e ON e.id = i.event_id WHERE i.device_id = ? ORDER BY i.id DESC LIMIT ? OFFSET ?`, [Number(q.deviceId), Math.min(Number(q.limit) || 60, 500), Math.max(0, Math.floor(Number(q.offset) || 0))]);
  return rows.map((r) => ({ ...publicImage(r), eventId: r.event_uid }));
}

/* ================================ SESSIONS ================================ */
function publicSession(s) {
  return { sessionId: s.session_uid, deviceId: s.device_id, status: s.status, title: s.title, request: s.request_text, analysis: s.analysis, rootCause: s.root_cause, fixPlan: s.fix_plan, result: s.result, layer: s.layer, createdBy: s.created_by, createdAt: s.created_at, updatedAt: s.updated_at };
}
async function sessionRow(uid) {
  if (!UID_RE.test(String(uid))) throw new HttpError(400, 'sessionId không hợp lệ.');
  const s = await db.get('SELECT * FROM device_debug_sessions WHERE session_uid = ?', [uid]);
  if (!s) throw new HttpError(404, 'Không có phiên debug.');
  return s;
}
async function createSession(b, actor) {
  const dev = await getDevice((b || {}).deviceId);
  if (!dev) throw new HttpError(404, 'Device không có trong Registry.');
  const active = await activeSessionId(dev.id);
  if (active) { const s = await db.get('SELECT session_uid FROM device_debug_sessions WHERE id = ?', [active]); throw new HttpError(409, `Device đang có phiên debug chưa đóng: ${s.session_uid}`, 'DUPLICATE_SESSION'); }
  const uid = crypto.randomUUID(); const ts = now();
  await db.run('INSERT INTO device_debug_sessions (session_uid, device_id, status, title, request_text, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [uid, dev.id, 'RECEIVED', String(b.title || '').slice(0, 200) || null, String(b.request || '').slice(0, 20000) || null, actor, ts, ts]);
  const s = await db.get('SELECT id FROM device_debug_sessions WHERE session_uid = ?', [uid]);
  const ids = Array.isArray(b.eventIds) ? b.eventIds.map(String).slice(0, 200) : [];
  for (const eid of ids) await db.run('UPDATE device_debug_events SET session_id=?, updated_at=? WHERE event_uid=? AND device_id=?', [s.id, ts, eid, dev.id]);
  // Không truyền eventIds -> chỉ gom lỗi CHƯA XEM (NEW) trong 24h; KHÔNG gom lỗi đã xử lý/bỏ qua (tránh lẫn lỗi cũ).
  if (!ids.length) {
    await db.run("UPDATE device_debug_events SET session_id=? WHERE device_id=? AND session_id IS NULL AND status='NEW' AND created_at > ?", [s.id, dev.id, ts - 86400000]);
  }
  await store.log({ sessionId: s.id, deviceId: dev.id, actor, event: 'session_create', message: b.request || b.title || '' });
  return getSession(uid);
}
async function getSession(uid) {
  const s = await sessionRow(uid);
  const out = publicSession(s);
  const dev = await getDevice(s.device_id);
  out.device = dev ? { id: dev.id, name: dev.name, host: dev.host, status: dev.status } : null;
  const evs = await db.all('SELECT * FROM device_debug_events WHERE session_id = ? ORDER BY id', [s.id]);
  out.events = evs.map((e) => { const p = publicEvent(e); p.log = p.log ? p.log.slice(0, 500) : null; return p; });
  out.images = (await db.all('SELECT i.*, e.event_uid FROM device_debug_images i JOIN device_debug_events e ON e.id = i.event_id WHERE e.session_id = ? ORDER BY i.id', [s.id])).map((r) => ({ ...publicImage(r), eventId: r.event_uid }));
  out.actions = (await db.all('SELECT * FROM device_debug_actions WHERE session_id = ? ORDER BY id', [s.id])).map(publicAction);
  out.timeline = await db.all('SELECT ts, level, actor, event, message FROM device_debug_logs WHERE session_id = ? ORDER BY id', [s.id]);
  return out;
}
async function listSessions(q = {}) {
  const w = []; const a = [];
  if (q.deviceId) { w.push('s.device_id = ?'); a.push(Number(q.deviceId)); }
  if (q.status) { w.push('s.status = ?'); a.push(String(q.status)); }
  const rows = await db.all(`SELECT s.*, d.name AS device_name FROM device_debug_sessions s LEFT JOIN devices d ON d.id = s.device_id ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY s.id DESC LIMIT 200`, a);
  return rows.map((r) => ({ ...publicSession(r), deviceName: r.device_name }));
}

/**
 * Ghi kết quả/phân tích (Claude hoặc admin). SUCCESS chỉ được đặt khi đã có hành động VERIFY
 * hoàn tất SAU hành động FIX cuối cùng (bắt buộc kiểm chứng, không báo thành công suông).
 */
async function updateSession(uid, b, actor) {
  const s = await sessionRow(uid);
  const f = {};
  for (const [k, col, max] of [['analysis', 'analysis', 50000], ['rootCause', 'root_cause', 20000], ['fixPlan', 'fix_plan', 20000], ['result', 'result', 50000], ['title', 'title', 200]]) {
    if (b[k] != null) f[col] = String(b[k]).slice(0, max);
  }
  if (b.layer != null) { if (!LAYERS.includes(b.layer)) throw new HttpError(400, `layer: ${LAYERS.join('|')}`); f.layer = b.layer; }
  if (b.status != null) {
    if (!SESSION_STATUSES.includes(b.status)) throw new HttpError(400, `status: ${SESSION_STATUSES.join('|')}`);
    if (b.status === 'SUCCESS') {
      const lastFix = await db.get("SELECT MAX(id) m FROM device_debug_actions WHERE session_id=? AND kind='FIX' AND status='DONE'", [s.id]);
      const verify = await db.get("SELECT MAX(id) m FROM device_debug_actions WHERE session_id=? AND kind='VERIFY' AND status='DONE'", [s.id]);
      if (!verify || !verify.m || (lastFix && lastFix.m && verify.m < lastFix.m)) throw new HttpError(409, 'Chưa có bước VERIFY hoàn tất sau FIX — không được báo SUCCESS.', 'NEED_VERIFY');
    }
    f.status = b.status;
  }
  const cols = Object.keys(f);
  if (!cols.length) throw new HttpError(400, 'Không có gì để cập nhật.');
  await db.run(`UPDATE device_debug_sessions SET ${cols.map((c) => c + '=?').join(', ')}, updated_at=? WHERE id=?`, [...cols.map((c) => f[c]), now(), s.id]);
  await store.log({ sessionId: s.id, deviceId: s.device_id, actor, event: 'session_update', message: cols.map((c) => `${c}${c === 'status' ? '=' + f.status : ''}`).join(', ') });
  return getSession(uid);
}

/* ================================ ACTIONS ================================= */
function publicAction(r) {
  return { actionId: r.id, kind: r.kind, title: r.title, detail: r.detail, needsApproval: !!r.needs_approval, approval: r.approval, approvedBy: r.approved_by, approvedAt: r.approved_at, status: r.status, output: r.output, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at };
}
async function addAction(uid, b, actor) {
  const s = await sessionRow(uid);
  const kind = String(b.kind || 'NOTE').toUpperCase();
  if (!ACTION_KINDS.includes(kind)) throw new HttpError(400, `kind: ${ACTION_KINDS.join('|')}`);
  const needs = kind === 'FIX' ? 1 : (b.needsApproval ? 1 : 0);   // FIX LUÔN cần duyệt
  const ts = now();
  const r = await db.run('INSERT INTO device_debug_actions (session_id, device_id, kind, title, detail, needs_approval, approval, status, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [s.id, s.device_id, kind, String(b.title || kind).slice(0, 200), b.detail == null ? null : String(b.detail).slice(0, 50000), needs, needs ? 'PENDING' : 'NONE', needs ? 'PROPOSED' : (b.status || 'DONE'), actor, ts, ts]);
  if (b.output != null) await db.run('UPDATE device_debug_actions SET output=? WHERE id=?', [String(b.output).slice(0, 200000), r.lastID]);
  if (needs && s.status !== 'FIX_REQUIRED') await db.run("UPDATE device_debug_sessions SET status='FIX_REQUIRED', updated_at=? WHERE id=?", [ts, s.id]);
  await store.log({ sessionId: s.id, deviceId: s.device_id, actor, event: 'action_' + kind.toLowerCase(), message: `#${r.lastID} ${b.title || ''}${needs ? ' (chờ duyệt)' : ''}` });
  return publicAction(await db.get('SELECT * FROM device_debug_actions WHERE id = ?', [r.lastID]));
}
async function approveAction(uid, b, actor) {
  const s = await sessionRow(uid);
  const a = await db.get('SELECT * FROM device_debug_actions WHERE id = ? AND session_id = ?', [Number(b.actionId), s.id]);
  if (!a) throw new HttpError(404, 'Không có thao tác trong phiên này.');
  if (!a.needs_approval) throw new HttpError(409, 'Thao tác này không cần duyệt.');
  if (a.approval !== 'PENDING') throw new HttpError(409, `Thao tác đã ${a.approval}.`);
  const ok = b.approve !== false;
  await db.run('UPDATE device_debug_actions SET approval=?, approved_by=?, approved_at=?, status=?, updated_at=? WHERE id=?', [ok ? 'APPROVED' : 'REJECTED', actor, now(), ok ? 'APPROVED' : 'REJECTED', now(), a.id]);
  await store.log({ sessionId: s.id, deviceId: s.device_id, actor, event: ok ? 'action_approved' : 'action_rejected', message: `#${a.id} ${a.title}` });
  return publicAction(await db.get('SELECT * FROM device_debug_actions WHERE id = ?', [a.id]));
}
async function setActionResult(uid, b, actor) {
  const s = await sessionRow(uid);
  const a = await db.get('SELECT * FROM device_debug_actions WHERE id = ? AND session_id = ?', [Number(b.actionId), s.id]);
  if (!a) throw new HttpError(404, 'Không có thao tác.');
  if (a.needs_approval && a.approval !== 'APPROVED') throw new HttpError(403, 'Thao tác CHƯA được duyệt — không được chạy/ghi kết quả.', 'NOT_APPROVED');
  const st = b.status === 'FAILED' ? 'FAILED' : 'DONE';
  await db.run('UPDATE device_debug_actions SET status=?, output=?, updated_at=? WHERE id=?', [st, b.output == null ? a.output : String(b.output).slice(0, 200000), now(), a.id]);
  await store.log({ sessionId: s.id, deviceId: s.device_id, actor, event: 'action_result', message: `#${a.id} ${a.kind} ${st}` });
  return publicAction(await db.get('SELECT * FROM device_debug_actions WHERE id = ?', [a.id]));
}

/* ======================= SCREENSHOT THEO YÊU CẦU ========================== */
function xreq(host, port, method, p, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.request({ host, port, path: p, method, headers: { Connection: 'close' } }, (r) => {
      const ch = []; r.on('data', (c) => ch.push(c)); r.on('end', () => resolve({ status: r.statusCode, body: Buffer.concat(ch), type: r.headers['content-type'] || '' }));
      r.on('error', () => resolve({ status: 0, body: Buffer.alloc(0) }));
    });
    req.on('error', (e) => resolve({ status: 0, body: Buffer.alloc(0), error: e.code || e.message }));
    req.setTimeout(timeoutMs, () => req.destroy(new Error('TIMEOUT')));
    req.end();
  });
}
const SAFE_INFO_KEYS = ['devname', 'marketing_name', 'devtype', 'model', 'sysversion', 'buildid', 'ipaddr', 'battery_level', 'battery_state', 'tsversion', 'pkgtype', 'is_running', 'is_paused', 'width', 'height'];

/**
 * Server tự chụp màn hình qua API XTouch (/snapshot) — chạy được cả khi phone đang bận script khác,
 * kèm trạng thái script (/is_running: runtime_error) + thông tin máy đã LỌC (bỏ serial/ECID/MAC/UDID).
 */
async function requestScreenshot(deviceId, actor, sessionUid, format) {
  const dev = await getDevice(deviceId);
  if (!dev) throw new HttpError(404, 'Device không có trong Registry.');
  if (dev.screen_type !== 'xxxviewcontrol') throw new HttpError(400, 'Device không chạy XTouch.');
  const port = dev.http_port || 46952;
  // Mặc định PNG (không nén mất dữ liệu -> màu trùng 100% screen.get_color, lại nhẹ hơn JPG của XTouch). format='jpg' để chụp JPG.
  const want = String(format || 'png').toLowerCase() === 'jpg' ? 'jpg' : 'png';
  let shot = await xreq(dev.host, port, 'POST', `/snapshot?ext=${want}`, 15000);
  if (want === 'png' && (shot.status !== 200 || !img.sniff(shot.body))) shot = await xreq(dev.host, port, 'POST', '/snapshot?ext=jpg', 15000);
  if (shot.status !== 200 || !img.sniff(shot.body)) {
    await store.log({ deviceId: dev.id, actor, event: 'screenshot_fail', level: 'error', message: `Không chụp được ${dev.host}: http ${shot.status} ${shot.error || ''}` });
    throw new HttpError(502, `Không chụp được màn hình (${dev.host}): ${shot.error || 'HTTP ' + shot.status}. Device offline?`, 'DEVICE_UNREACHABLE');
  }
  const run = await xreq(dev.host, port, 'POST', '/is_running', 5000);
  const info = await xreq(dev.host, port, 'POST', '/deviceinfo', 5000);
  let running = null; let devInfo = null;
  try { running = JSON.parse(run.body.toString('utf8')); } catch (_) {}
  try { const d = JSON.parse(info.body.toString('utf8')).data || {}; devInfo = {}; for (const k of SAFE_INFO_KEYS) if (d[k] != null) devInfo[k] = d[k]; } catch (_) {}
  let sid = null;
  if (sessionUid) { const s = await sessionRow(sessionUid); if (s.device_id !== dev.id) throw new HttpError(400, 'Phiên không thuộc device này.'); sid = s.id; }
  const xt = running ? { code: running.code, message: running.message, runtimeError: running.data && running.data.runtime_error, paused: running.data && running.data.is_script_paused } : null;
  const r = await saveImage(dev, shot.body, {
    source: 'server', kind: 'screenshot', eventType: 'SCREENSHOT', application: 'XTouch',
    message: `Screenshot theo yêu cầu (${actor})${xt && xt.runtimeError ? ' | XTouch runtime_error: ' + String(xt.runtimeError).slice(0, 300) : ''}`,
    info: { ...(devInfo || {}), xtouch: xt }, deviceIp: dev.host,
  });
  if (sid) await db.run('UPDATE device_debug_events SET session_id=? WHERE event_uid=?', [sid, r.eventId]);
  return { ...r, xtouch: xt, device: devInfo };
}

/* ================================== SSH =================================== */
/** Kiểm tra ĐỦ điều kiện SSH (đăng ký + quyền debug + key + IP Registry + cổng mở). */
async function sshTarget(deviceId) {
  const dev = await getDevice(deviceId);
  if (!dev) throw new HttpError(404, 'Device không có trong Registry — không SSH.');
  const c = await getDebugCfg(dev.id);
  if (!c.debug_allowed) throw new HttpError(403, 'Device CHƯA được cấp quyền Debug.', 'DEBUG_NOT_ALLOWED');
  if (!c.ssh_user || !c.ssh_key_path) throw new HttpError(412, 'Device chưa cấu hình SSH (user + key).', 'SSH_NOT_CONFIGURED');
  return { dev, cfg: { host: dev.host, port: c.ssh_port || 22, user: c.ssh_user, keyPath: c.ssh_key_path } };
}
async function sshCheck(deviceId, actor) {
  const dev = await getDevice(deviceId);
  if (!dev) throw new HttpError(404, 'Device không có trong Registry.');
  const c = await getDebugCfg(dev.id);
  const port = c.ssh_port || 22;
  const open = await ssh.tcpCheck(dev.host, port);
  let ok = false; let msg;
  if (!open) msg = `Cổng SSH ${dev.host}:${port} không mở (device offline hoặc không jailbreak).`;
  else if (!c.debug_allowed) msg = 'Cổng SSH mở nhưng device CHƯA được cấp quyền Debug.';
  else if (!c.ssh_user || !c.ssh_key_path) msg = 'Cổng SSH mở nhưng chưa cấu hình key.';
  else {
    const r = await ssh.run({ host: dev.host, port, user: c.ssh_user, keyPath: c.ssh_key_path }, 'echo dbg_ok; id -un', 15000);
    ok = r.ok && r.stdout.includes('dbg_ok');
    msg = ok ? `SSH OK (${r.stdout.split('\n')[1] || ''}, ${r.ms}ms)` : `SSH lỗi: ${(r.stderr || '').split('\n').slice(-2).join(' ').slice(0, 200)}`;
  }
  const exists = await db.get('SELECT device_id FROM device_debug_devices WHERE device_id = ?', [dev.id]);
  if (exists) await db.run('UPDATE device_debug_devices SET last_ssh_check_at=?, last_ssh_ok=?, last_ssh_msg=? WHERE device_id=?', [now(), ok ? 1 : 0, msg.slice(0, 300), dev.id]);
  else await db.run('INSERT INTO device_debug_devices (device_id, debug_allowed, last_ssh_check_at, last_ssh_ok, last_ssh_msg, updated_at) VALUES (?, 0, ?, ?, ?, ?)', [dev.id, now(), ok ? 1 : 0, msg.slice(0, 300), now()]);
  await store.log({ deviceId: dev.id, actor, event: 'ssh_check', level: ok ? 'info' : 'warn', message: msg });
  return { ok, portOpen: open, message: msg };
}
/** Kiểm tra CHỈ ĐỌC qua SSH (bộ lệnh cố định). Ghi thành action INSPECT vào phiên. */
async function sshInspect(deviceId, sessionUid, actor) {
  const { dev, cfg } = await sshTarget(deviceId);
  if (sessionUid) { const s = await sessionRow(sessionUid); if (s.device_id !== dev.id) throw new HttpError(400, 'Phiên không thuộc device này.'); }
  const out = {};
  for (const [k, cmd] of Object.entries(ssh.INSPECT_CMDS)) {
    const r = await ssh.run(cfg, cmd, 15000);
    out[k] = r.ok ? r.stdout.trim() : `ERR(${r.code}) ${r.stderr}`;
    if (r.code === 255) break; // lỗi kết nối -> dừng
  }
  if (sessionUid) await addAction(sessionUid, { kind: 'INSPECT', title: 'SSH inspect (chỉ đọc)', output: JSON.stringify(out, null, 2) }, actor);
  return out;
}
/** Chạy lệnh của 1 action FIX/VERIFY ĐÃ ĐƯỢC DUYỆT qua SSH. */
async function sshRunApproved(sessionUid, actionId, actor) {
  const s = await sessionRow(sessionUid);
  const a = await db.get('SELECT * FROM device_debug_actions WHERE id = ? AND session_id = ?', [Number(actionId), s.id]);
  if (!a) throw new HttpError(404, 'Không có thao tác.');
  if (a.needs_approval && a.approval !== 'APPROVED') throw new HttpError(403, 'Thao tác CHƯA được duyệt.', 'NOT_APPROVED');
  if (a.status === 'DONE') throw new HttpError(409, 'Thao tác đã chạy rồi (chống chạy trùng).', 'DUPLICATE');
  let spec; try { spec = JSON.parse(a.detail || '{}'); } catch (_) { spec = {}; }
  if (!spec.sshCommand) throw new HttpError(400, 'Thao tác không có sshCommand.');
  const { cfg } = await sshTarget(s.device_id);
  await db.run("UPDATE device_debug_actions SET status='RUNNING', updated_at=? WHERE id=?", [now(), a.id]);
  const r = await ssh.run(cfg, String(spec.sshCommand), 60000);
  await db.run('UPDATE device_debug_actions SET status=?, output=?, updated_at=? WHERE id=?', [r.ok ? 'DONE' : 'FAILED', `exit=${r.code}\n${r.stdout}\n${r.stderr}`.slice(0, 200000), now(), a.id]);
  await store.log({ sessionId: s.id, deviceId: s.device_id, actor, event: 'action_run', level: r.ok ? 'info' : 'error', message: `#${a.id} ssh exit=${r.code}` });
  return { ok: r.ok, code: r.code, stdout: r.stdout, stderr: r.stderr };
}

/* =============================== RETENTION ================================ */
async function cleanup() {
  const s = await getSettings();
  const cutoff = now() - Number(s.retentionDays) * 86400000;
  let removed = 0;
  const old = await db.all('SELECT id, file_path FROM device_debug_images WHERE created_at < ?', [cutoff]);
  for (const r of old) { try { fs.unlinkSync(path.join(UPLOAD_DIR, r.file_path)); } catch (_) {} removed++; }
  if (old.length) await db.run('DELETE FROM device_debug_images WHERE created_at < ?', [cutoff]);
  await db.run("DELETE FROM device_debug_events WHERE created_at < ? AND session_id IS NULL", [cutoff]);
  // Trần dung lượng: xoá ảnh cũ nhất tới khi dưới ngưỡng.
  const cap = Number(s.maxStorageMB) * 1024 * 1024;
  const tot = await db.get('SELECT COALESCE(SUM(size_bytes),0) n FROM device_debug_images');
  let total = Number(tot.n);
  if (total > cap) {
    const rows = await db.all('SELECT id, file_path, size_bytes FROM device_debug_images ORDER BY id LIMIT 5000');
    for (const r of rows) { if (total <= cap) break; try { fs.unlinkSync(path.join(UPLOAD_DIR, r.file_path)); } catch (_) {} await db.run('DELETE FROM device_debug_images WHERE id=?', [r.id]); total -= r.size_bytes; removed++; }
  }
  return { removedImages: removed, totalBytes: total };
}

/* ============================ OCR ẢNH DEBUG =============================== */
/**
 * Đọc chữ trong 1 ảnh debug (OCR có sẵn của Windows). Có cache theo (ảnh, ngôn ngữ yêu cầu);
 * refresh=true để đọc lại. Trả { imageId, lang, width, height, text, lines:[{text,x,y,w,h,cx,cy,words}] }
 * — toạ độ là pixel ảnh gốc, cx/cy = tâm dòng (dùng để tap).
 */
const ocrLib = require('./lib/ocr');
/** roi: "x1,y1,x2,y2" | [x1,y1,x2,y2] -> [x1,y1,x2,y2] đã sắp xếp + kẹp trong ảnh; null nếu không có. */
function parseRoi(v, W, H) {
  if (v == null || v === '') return null;
  let a = Array.isArray(v) ? v : String(v).replace(/[[\]\s]/g, '').split(',');
  a = a.map(Number);
  if (a.length !== 4 || a.some((n) => !Number.isFinite(n))) throw new HttpError(400, 'roi phải dạng x1,y1,x2,y2 (pixel ảnh gốc).');
  let [x1, y1, x2, y2] = a.map(Math.round);
  if (x1 > x2) [x1, x2] = [x2, x1]; if (y1 > y2) [y1, y2] = [y2, y1];
  if (W) { x1 = Math.max(0, x1); x2 = Math.min(W - 1, x2); } if (H) { y1 = Math.max(0, y1); y2 = Math.min(H - 1, y2); }
  if (x2 - x1 < 4 || y2 - y1 < 4) throw new HttpError(400, 'Vùng roi quá nhỏ (tối thiểu 4x4 px).');
  return [x1, y1, x2, y2];
}

async function ocrImage(imageUid, opts = {}) {
  const f = await imageFile(imageUid);
  const lang = ocrLib.LANGS.includes(String(opts.lang || '')) ? String(opts.lang) : 'auto';
  const roi = parseRoi(opts.roi, f.row.width, f.row.height);
  const key = roi ? `${lang}|${roi.join(',')}` : lang;
  if (!opts.refresh) {
    const c = await db.get('SELECT result_json, created_at FROM device_debug_image_ocr WHERE image_id = ? AND lang = ? ORDER BY id DESC LIMIT 1', [f.row.id, key]);
    if (c) { try { return Object.assign(JSON.parse(c.result_json), { cached: true, ocrAt: c.created_at }); } catch (_) { /* đọc lại */ } }
  }
  let r;
  try { r = await ocrLib.recognize(f.abs, { lang, roi }); } catch (e) { throw new HttpError(e.http && e.http < 500 ? 400 : 502, e.message, 'OCR_FAILED'); }
  const box = (b) => ({ x: b.x, y: b.y, w: b.w, h: b.h, cx: Math.round(b.x + b.w / 2), cy: Math.round(b.y + b.h / 2) });
  const lines = (r.lines || []).filter((l) => String(l.text || '').trim()).map((l) => Object.assign({ text: String(l.text) }, box(l), {
    conf: l.conf, by: l.by,
    words: (l.words || []).map((w) => Object.assign({ text: String(w.text || '') }, box(w))),
  }));
  const out = {
    imageId: f.row.image_uid, engine: r.engine, lang: r.lang, requestedLang: lang, roi, fallback: !!r.fallback, fallbackReason: r.fallbackReason || null,
    width: r.width || f.row.width, height: r.height || f.row.height, text: lines.map((l) => l.text).join('\n'), lines,
  };
  if (r.langs) out.langs = r.langs;
  const now = Date.now();
  await db.run('DELETE FROM device_debug_image_ocr WHERE image_id = ? AND lang = ?', [f.row.id, key]);
  await db.run('INSERT INTO device_debug_image_ocr (image_id, lang, result_json, created_at) VALUES (?, ?, ?, ?)', [f.row.id, key, JSON.stringify(out), now]);
  // Dọn cache của ảnh đã bị xoá (ảnh xoá theo lỗi / theo hạn lưu trữ).
  try { await db.run('DELETE FROM device_debug_image_ocr WHERE image_id NOT IN (SELECT id FROM device_debug_images)'); } catch (_) { /* */ }
  return Object.assign(out, { cached: false, ocrAt: now });
}

/* ===================== OCR TRỰC TIẾP (KHÔNG LƯU ẢNH) =====================
 * Trả về cho mỗi dòng chữ: text + VÙNG (x, y, w, h) + TOẠ ĐỘ tâm (cx, cy) để tap — pixel ảnh/màn gốc.
 * find="chữ cần tìm": lọc các dòng CHỨA chữ đó (không phân biệt hoa/thường & dấu) -> matches[] + found + first.
 */
const foldText = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase().replace(/\s+/g, ' ').trim();
async function ocrBuffer(buf, opts = {}) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw new HttpError(400, 'Thiếu ảnh (gửi bytes PNG/JPEG hoặc imageBase64).');
  const sn = img.sniff(buf);
  if (!sn) throw new HttpError(415, 'Chỉ nhận ảnh PNG hoặc JPEG.');
  const dim = img.dimensions(buf, sn.mime) || {};
  // Mặc định 'vi' (đo thật màn 750x1334: vi ~1.8s, auto ~3.3s; vi vẫn đọc tiếng Anh/Trung). Hàn/Thái/Nga... -> gửi lang=auto hoặc đúng mã.
  const lang = ocrLib.LANGS.includes(String(opts.lang || '')) ? String(opts.lang) : 'vi';
  const roi = parseRoi(opts.roi, dim.width, dim.height);
  const t0 = Date.now();
  let r;
  try { r = await ocrLib.recognizeBuffer(buf, { lang, roi }); } catch (e) { throw new HttpError(e.http && e.http < 500 ? 400 : 502, e.message, 'OCR_FAILED'); }
  const box = (b) => ({ x: b.x, y: b.y, w: b.w, h: b.h, cx: Math.round(b.x + b.w / 2), cy: Math.round(b.y + b.h / 2) });
  const lines = (r.lines || []).filter((l) => String(l.text || '').trim()).map((l) => Object.assign({ text: String(l.text) }, box(l), {
    conf: l.conf, by: l.by,
    words: (l.words || []).map((w) => Object.assign({ text: String(w.text || '') }, box(w))),
  }));
  const out = {
    engine: r.engine, lang: r.lang, requestedLang: lang, roi, fallback: !!r.fallback, fallbackReason: r.fallbackReason || null,
    width: r.width || dim.width || null, height: r.height || dim.height || null, format: sn.ext,
    text: lines.map((l) => l.text).join('\n'), count: lines.length, lines, ms: Date.now() - t0,
  };
  const q = foldText(opts.find);
  if (q) {
    out.find = String(opts.find);
    // Đo trên 55 màn phone thật (350 cụm chuẩn): chỉ bỏ dấu = tìm thấy 93.4%; thêm bước 2 = 98.9%, 0 báo nhầm / 5206.
    // Bước 2 (cụm >= 5 ký tự): bỏ cả khoảng trắng & ký hiệu -> chịu được lỗi OCR dính chữ ("Sốdi động") và nhầm dấu câu.
    // Cụm ngắn KHÔNG dùng bước 2 vì mất ranh giới từ sẽ khớp nhầm ("Họ" trong "cho").
    const tight = (t) => foldText(t).replace(/[^a-z0-9]/g, '');
    const qt = tight(opts.find);
    // Cụm ngắn (< 5 ký tự) phải khớp NGUYÊN TỪ: "Họ" không được khớp vào "không", "Ảnh" không khớp vào "nhanh".
    const esc = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const whole = qt.length > 0 && qt.length < 5 ? new RegExp(`(^|[^a-z0-9])${esc}([^a-z0-9]|$)`) : null;
    const exact = lines.filter((l) => (whole ? whole.test(foldText(l.text)) : foldText(l.text).includes(q)));
    const loose = qt.length >= 5 ? lines.filter((l) => !exact.includes(l) && tight(l.text).includes(qt)) : [];
    // Dòng TRÙNG HẲN chữ cần tìm xếp trước (tìm "Tên" -> lấy nhãn "Tên", không lấy câu "Nhập tên để tạo...").
    const same = exact.filter((l) => foldText(l.text) === q);
    out.matches = same.concat(exact.filter((l) => !same.includes(l)), loose);
    out.found = out.matches.length > 0;
    out.first = out.found ? out.matches[0] : null;
  }
  return out;
}

/** Chụp màn hình THẬT của device (PNG qua XTouch, lỗi thì JPG) rồi OCR. Không lưu ảnh, không tạo sự kiện. */
async function ocrScreen(deviceId, opts = {}) {
  const dev = await getDevice(deviceId);
  if (!dev) throw new HttpError(404, 'Device không có trong Registry.');
  if (dev.screen_type !== 'xxxviewcontrol') throw new HttpError(400, 'Device không chạy XTouch.');
  const port = dev.http_port || 46952;
  let shot = await xreq(dev.host, port, 'POST', '/snapshot?ext=png', 15000);
  if (shot.status !== 200 || !img.sniff(shot.body)) shot = await xreq(dev.host, port, 'POST', '/snapshot?ext=jpg', 15000);
  if (shot.status !== 200 || !img.sniff(shot.body)) throw new HttpError(502, `Không chụp được màn hình (${dev.host}): ${shot.error || 'HTTP ' + shot.status}. Device offline?`, 'DEVICE_UNREACHABLE');
  const capturedAt = Date.now();
  const r = await ocrBuffer(shot.body, opts);
  return Object.assign({ deviceId: dev.id, deviceIp: dev.host, capturedAt }, r);
}

module.exports = {
  ocrImage, ocrBuffer, ocrScreen,
  HttpError, EVENT_TYPES, SESSION_STATUSES, ACTION_KINDS, LAYERS, UPLOAD_DIR,
  getSettings, saveSettings, ensureToken, verifyDeviceToken,
  getDevice, listDevices, setDeviceDebug, getDebugCfg,
  ingestEvent, appendLog, saveImage, imageFile, listEvents, getEvent, setEventStatus, markReadByApi, listImages,
  deleteEvents, claudeCursor, setClaudeCursor, eventsForClaude,
  createSession, getSession, listSessions, updateSession, addAction, approveAction, setActionResult,
  requestScreenshot, sshCheck, sshInspect, sshRunApproved, cleanup, maskText,
};
