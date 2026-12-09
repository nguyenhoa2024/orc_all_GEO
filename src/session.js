'use strict';
// Phiên đăng nhập cho trang quản trị: đổi API key lấy cookie HttpOnly (audit U2 — trước đây key nằm
// trong localStorage và trên URL). Cookie SameSite=Strict + kiểm tra Origin cho request ghi.
const crypto = require('crypto');

const COOKIE = 'vsid';

class Sessions {
  constructor({ ttlMs = 12 * 3600_000, max = 200 } = {}) {
    this.ttlMs = ttlMs; this.max = max; this.map = new Map();
    setInterval(() => this.sweep(), 10 * 60_000).unref();
  }
  create(meta = {}) {
    if (this.map.size >= this.max) this.map.delete(this.map.keys().next().value);
    const sid = crypto.randomBytes(32).toString('base64url');
    this.map.set(this.hash(sid), { created: Date.now(), last: Date.now(), ...meta });
    return sid;
  }
  hash(sid) { return crypto.createHash('sha256').update(sid).digest('hex'); }   // không giữ sid gốc trong RAM
  valid(sid) {
    if (!sid) return false;
    const k = this.hash(sid); const s = this.map.get(k);
    if (!s) return false;
    if (Date.now() - s.last > this.ttlMs) { this.map.delete(k); return false; }
    s.last = Date.now(); return true;
  }
  destroy(sid) { if (sid) this.map.delete(this.hash(sid)); }
  sweep() { const now = Date.now(); for (const [k, s] of this.map) if (now - s.last > this.ttlMs) this.map.delete(k); }
  static fromReq(req) {
    const m = String(req.headers.cookie || '').match(/(?:^|;\s*)vsid=([A-Za-z0-9_-]{20,})/);
    return m ? m[1] : null;
  }
  cookie(sid, maxAgeS) {
    return `${COOKIE}=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeS}`;
  }
  clearCookie() { return `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`; }
}

module.exports = { Sessions };
