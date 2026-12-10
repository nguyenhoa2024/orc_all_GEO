'use strict';
/**
 * HỢP ĐỒNG module cần từ host (index.js của module import đúng 5 tên này):
 *   ADMIN_COOKIE          tên cookie phiên đăng nhập
 *   verifyAdmin(token)    -> payload { username, role } | null
 *   requireAdmin          middleware: nhận Cookie phiên HOẶC X-API-Key; đặt req.admin (+ req.viaApiKey = true nếu dùng key)
 *   requireRole(...roles) middleware: chạy SAU requireAdmin
 *   STAFF_ROLES           các role được vào Dashboard
 * Bản mẫu ký token bằng HMAC-SHA256 (không cần thư viện). Server của bạn đã có JWT thì chỉ cần export đúng các tên trên.
 */
const crypto = require('crypto');
const config = require('../config/config');

const ADMIN_COOKIE = 'admin_token';
const STAFF_ROLES = ['admin', 'manager', 'viewer', 'developer'];
const TTL_MS = 12 * 3600 * 1000;

const b64 = (s) => Buffer.from(s).toString('base64url');
const mac = (s) => crypto.createHmac('sha256', config.jwtSecret).update(s).digest('base64url');
const sameStr = (a, b) => { const h = (s) => crypto.createHash('sha256').update(String(s)).digest(); return crypto.timingSafeEqual(h(a), h(b)); };

function signAdmin(user) {
  const body = b64(JSON.stringify({ username: user.username, role: user.role, exp: Date.now() + TTL_MS }));
  return body + '.' + mac(body);
}
function verifyAdmin(token) {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig || !sameStr(sig, mac(body))) return null;
  try { const p = JSON.parse(Buffer.from(body, 'base64url').toString()); return p.exp > Date.now() ? p : null; } catch (_) { return null; }
}
function checkApiKey(req) {
  const got = req.get('x-api-key') || (req.query && req.query.token) || '';
  return !!got && sameStr(got, config.apiKey);
}
function requireAdmin(req, res, next) {
  if (checkApiKey(req)) { req.admin = { role: 'admin', via: 'apikey', username: 'apikey' }; req.viaApiKey = true; return next(); }
  const p = verifyAdmin(req.cookies && req.cookies[ADMIN_COOKIE]);
  if (!p || !STAFF_ROLES.includes(p.role)) return res.status(401).json({ ok: false, error: 'Chưa đăng nhập hoặc thiếu API Key hợp lệ.' });
  req.admin = p;
  next();
}
const requireRole = (...roles) => (req, res, next) => (req.admin && roles.includes(req.admin.role) ? next() : res.status(403).json({ ok: false, error: 'Không đủ quyền.' }));

module.exports = { ADMIN_COOKIE, STAFF_ROLES, signAdmin, verifyAdmin, requireAdmin, requireRole, sameStr };
