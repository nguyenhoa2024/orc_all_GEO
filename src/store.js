'use strict';
// Job store + result cache trong RAM, đều có TTL và trần (số entry + byte ước lượng).
// Không giữ Buffer ảnh — chỉ giữ kết quả JSON đã chuẩn hoá.
const crypto = require('crypto');

class JobStore {
  constructor({ ttlMs, max }) {
    Object.assign(this, { ttlMs, max });
    this.map = new Map();
    this.waiters = new Map();   // id → Set<fn>
    this.stats = { created: 0, expired: 0, evicted: 0 };
    this.timer = setInterval(() => this.sweep(), 15_000); this.timer.unref();
  }
  newId() { return 'vision_' + Date.now().toString(36) + crypto.randomBytes(6).toString('hex'); }

  create(owner, meta) {
    if (this.map.size >= this.max) this._evictOldest();
    const job = { id: this.newId(), owner, status: 'queued', created_at: Date.now(), updated_at: Date.now(), meta, result: null, error: null };
    this.map.set(job.id, job);
    this.stats.created++;
    return job;
  }
  /** Trả job nếu tồn tại VÀ đúng chủ (device scope). Job hết hạn → trạng thái expired. */
  get(id, owner) {
    const j = this.map.get(id);
    if (!j || j.owner !== owner) return null;
    if (Date.now() - j.updated_at > this.ttlMs) { j.status = 'expired'; j.result = null; }
    return j;
  }
  update(job, patch) {
    Object.assign(job, patch, { updated_at: Date.now() });
    if (job.status === 'completed' || job.status === 'failed') {
      const ws = this.waiters.get(job.id);
      if (ws) { this.waiters.delete(job.id); for (const fn of ws) fn(job); }
    }
  }
  /** Long-poll: chờ job xong tối đa ms. */
  wait(job, ms) {
    if (job.status === 'completed' || job.status === 'failed' || ms <= 0) return Promise.resolve(job);
    return new Promise((resolve) => {
      let set = this.waiters.get(job.id);
      if (!set) this.waiters.set(job.id, (set = new Set()));
      const fn = (j) => { clearTimeout(t); resolve(j); };
      const t = setTimeout(() => { set.delete(fn); resolve(job); }, ms);
      set.add(fn);
    });
  }
  /** Client ĐÃ NHẬN kết quả → xoá job khỏi RAM sau graceMs (0 = ngay; <0 = giữ theo TTL như cũ).
   *  Khoảng trễ ngắn để client gọi lại được nếu rớt mạng đúng lúc nhận. */
  delivered(job, graceMs) {
    if (!job || graceMs < 0 || job.delivered_at) return;
    if (job.status !== 'completed' && job.status !== 'failed') return;
    job.delivered_at = Date.now();
    const drop = () => { if (this.map.get(job.id) === job) { this.map.delete(job.id); this.stats.delivered = (this.stats.delivered || 0) + 1; } };
    if (graceMs === 0) drop(); else setTimeout(drop, graceMs).unref();
  }
  _evictOldest() {
    const k = this.map.keys().next().value;
    if (k) { this.map.delete(k); this.stats.evicted++; }
  }
  sweep() {
    const now = Date.now();
    for (const [k, j] of this.map) {
      if (now - j.updated_at > this.ttlMs * 2) { this.map.delete(k); this.stats.expired++; }
    }
  }
  snapshot() {
    const by = { queued: 0, processing: 0, completed: 0, failed: 0, expired: 0 };
    for (const j of this.map.values()) by[j.status] = (by[j.status] || 0) + 1;
    return { size: this.map.size, max: this.max, ttl_ms: this.ttlMs, by_status: by, ...this.stats };
  }
  list(limit = 50) {
    const out = [];
    for (const j of Array.from(this.map.values()).reverse()) {
      out.push({ id: j.id, status: j.status, owner: j.owner, mode: j.meta && j.meta.mode, created_at: j.created_at, updated_at: j.updated_at,
        ms: j.result && j.result.timing ? j.result.timing.total_ms : null, error: j.error && j.error.code });
      if (out.length >= limit) break;
    }
    return out;
  }
}

class ResultCache {
  constructor({ ttlMs, maxEntries, maxBytes }) {
    Object.assign(this, { ttlMs, maxEntries, maxBytes });
    this.map = new Map(); this.bytes = 0; this.stats = { hits: 0, misses: 0 };
  }
  key(parts) { return crypto.createHash('sha1').update(parts.join('\u0001')).digest('hex'); }
  get(k) {
    const e = this.map.get(k);
    if (!e) { this.stats.misses++; return null; }
    if (Date.now() > e.exp) { this._del(k, e); this.stats.misses++; return null; }
    this.stats.hits++;
    return e.value;
  }
  set(k, value) {
    if (this.ttlMs <= 0) return;
    const size = Buffer.byteLength(JSON.stringify(value));
    if (size > this.maxBytes / 4) return;
    const old = this.map.get(k); if (old) this._del(k, old);
    this.map.set(k, { value, exp: Date.now() + this.ttlMs, size });
    this.bytes += size;
    while (this.map.size > this.maxEntries || this.bytes > this.maxBytes) {
      const [fk, fe] = this.map.entries().next().value; this._del(fk, fe);
    }
  }
  _del(k, e) { this.map.delete(k); this.bytes -= e.size; }
  snapshot() { return { entries: this.map.size, bytes: this.bytes, max_entries: this.maxEntries, max_bytes: this.maxBytes, ttl_ms: this.ttlMs, ...this.stats }; }
}

module.exports = { JobStore, ResultCache };
