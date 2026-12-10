'use strict';
/**
 * HỢP ĐỒNG module cần: verifyCsrf (middleware). Trang /device-debug/ đọc cookie `csrf_token`
 * rồi gửi lại ở header `x-csrf-token` cho mọi request không phải GET. Request dùng API Key được miễn.
 */
const crypto = require('crypto');

const CSRF_COOKIE = 'csrf_token';
function issueCsrf(req, res, next) {
  if (!req.cookies || !req.cookies[CSRF_COOKIE]) {
    res.cookie(CSRF_COOKIE, crypto.randomBytes(24).toString('hex'), { sameSite: 'strict', httpOnly: false });  // JS của trang phải đọc được
  }
  next();
}
function verifyCsrf(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || req.viaApiKey) return next();
  const c = req.cookies && req.cookies[CSRF_COOKIE];
  const h = req.get('x-csrf-token');
  if (!c || !h || c !== h) return res.status(403).json({ ok: false, error: 'CSRF token không hợp lệ.' });
  next();
}
module.exports = { CSRF_COOKIE, issueCsrf, verifyCsrf };
