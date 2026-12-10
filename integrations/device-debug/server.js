'use strict';
/**
 * HOST MẪU TỐI THIỂU — cho thấy đủ các bước để gắn module AI Device Debug vào 1 server Express:
 *   1) cookie-parser + express.json (giới hạn nhỏ)   2) phát cookie CSRF
 *   3) API đăng nhập (/api/auth/login|me|logout)      4) MOUNT MODULE (1 dòng)   5) menu trong public/admin/index.html
 * Server của bạn đã có các phần 1-3 thì chỉ cần bước 4 + 5.
 */
const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const config = require('./config/config');
const db = require('./database/db');
const { ADMIN_COOKIE, STAFF_ROLES, signAdmin, verifyAdmin, requireAdmin, sameStr } = require('./middleware/auth');
const { issueCsrf, verifyCsrf } = require('./middleware/security');

(async () => {
  await db.init();                                   // PHẢI xong trước khi mount module
  const app = express();
  app.disable('x-powered-by');
  app.use(cookieParser());
  app.use(express.json({ limit: '256kb' }));         // ảnh base64 đi qua media type riêng của module, không qua đây
  app.use(issueCsrf);
  app.use('/static', express.static(path.join(__dirname, 'public', 'static')));

  // ── Đăng nhập (mẫu: 1 tài khoản admin lấy từ .env) ──
  const fails = new Map();                           // chống dò mật khẩu: 5 lần sai / 10 phút / IP
  app.post('/api/auth/login', verifyCsrf, (req, res) => {
    const ip = req.ip; const f = fails.get(ip) || { n: 0, at: Date.now() };
    if (Date.now() - f.at > 600000) { f.n = 0; f.at = Date.now(); }
    if (f.n >= 5) return res.status(429).json({ ok: false, error: 'Sai quá nhiều lần, thử lại sau 10 phút.' });
    const { username, password } = req.body || {};
    if (!config.adminPass || !sameStr(username || '', config.adminUser) || !sameStr(password || '', config.adminPass)) {
      f.n++; fails.set(ip, f);
      return res.status(401).json({ ok: false, error: 'Sai tài khoản hoặc mật khẩu.' });
    }
    fails.delete(ip);
    res.cookie(ADMIN_COOKIE, signAdmin({ username: config.adminUser, role: 'admin' }), { httpOnly: true, sameSite: 'strict', maxAge: 12 * 3600 * 1000 });
    res.json({ ok: true });
  });
  app.get('/api/auth/me', requireAdmin, (req, res) => res.json({ ok: true, user: { username: req.admin.username, role: req.admin.role } }));
  app.post('/api/auth/logout', verifyCsrf, (req, res) => { res.clearCookie(ADMIN_COOKIE); res.json({ ok: true }); });

  // ── BƯỚC 4: MOUNT MODULE — đặt TRƯỚC router /api chung của bạn (nếu có) ──
  require('./modules/device-debug').mount(app);
  //    → /api/device-debug/*  (API)   và   /device-debug/  (trang menu "AI Device Debug")

  // ── Trang ──
  const page = (f) => (req, res) => res.sendFile(path.join(__dirname, 'public', f));
  const staff = (req) => { const p = verifyAdmin(req.cookies && req.cookies[ADMIN_COOKIE]); return p && STAFF_ROLES.includes(p.role); };
  app.get('/', (req, res) => (staff(req) ? res.redirect('/admin') : page('login.html')(req, res)));
  app.get(['/admin', '/admin/*'], (req, res) => (staff(req) ? page('admin/index.html')(req, res) : res.redirect('/')));

  app.use('/api', (req, res) => res.status(404).json({ ok: false, error: 'Not found' }));
  app.listen(config.port, '0.0.0.0', () => console.log(`Host mẫu: http://127.0.0.1:${config.port}  →  menu AI Device Debug: /device-debug/`));
})().catch((e) => { console.error(e); process.exit(1); });
