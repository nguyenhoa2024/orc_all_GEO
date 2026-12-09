'use strict';
// Device Hub trong server 3011: registry thiết bị XXTouch + heartbeat + event bus + SSE + screenshot.
// - Event envelope thống nhất (schema_version 1), server gắn id tăng dần + received_at.
// - Idempotent: bỏ event trùng event_id (LRU/thiết bị) và heartbeat có sequence cũ (theo boot_id).
// - Event đến SAI THỨ TỰ: vẫn lưu vào timeline (đánh dấu out_of_order) nhưng KHÔNG ghi đè trạng thái mới hơn.
// - SSE: 1 kết nối/tab, gửi theo lô mỗi 200ms, replay bằng Last-Event-ID; client chậm bị ngắt để tự resync.
// - Không broadcast ảnh (chỉ URL có xác thực), log bị cắt độ dài + lọc secret.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ID_RE = /^[A-Za-z0-9_\-.:]{3,64}$/;
const CLIENT_EVENT_TYPES = new Set(['device.log', 'device.status', 'device.error', 'task.progress']);
const DEVICE_STATUS = new Set(['idle', 'running', 'paused', 'error', 'stopped', 'unknown']);
const LOG_LEVELS = new Set(['debug', 'info', 'warn', 'error']);

// ── lọc secret ───────────────────────────────────────────────────────────────
const SECRET_PATTERNS = [
  [/\b(password|passwd|pwd|pass|secret|token|access_token|refresh_token|api[_-]?key|x-vision-key|authorization|cookie|session(?:id)?|sid|c_user|xs|datr|fr)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;&|]+)/gi, '$1=[ĐÃ ẨN]'],
  [/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [ĐÃ ẨN]'],
  [/\bEAA[A-Za-z0-9]{20,}\b/g, '[TOKEN ĐÃ ẨN]'],                       // access token Facebook
  [/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, '[JWT ĐÃ ẨN]'],
  [/\b[A-Fa-f0-9]{40,}\b/g, '[HEX ĐÃ ẨN]'],
];
function redact(s, max = 2000) {
  let t = String(s == null ? '' : s);
  if (t.length > max) t = t.slice(0, max) + '…';
  for (const [re, rep] of SECRET_PATTERNS) t = t.replace(re, rep);
  return t.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
}
const str = (v, max) => (v == null ? null : String(v).slice(0, max));

class LRUSet {
  constructor(n) { this.n = n; this.m = new Map(); }
  has(k) { return this.m.has(k); }
  add(k) { this.m.set(k, 1); if (this.m.size > this.n) this.m.delete(this.m.keys().next().value); }
}

class Hub {
  constructor(opts) {
    this.o = {
      storage: opts.storage, offlineMs: opts.offlineMs || 45_000, ringSize: opts.ringSize || 5000,
      maxDevices: opts.maxDevices || 2000, logsPerDevice: opts.logsPerDevice || 200, maxSseClients: opts.maxSseClients || 50,
      shotsPerDevice: opts.shotsPerDevice || 3, shotTtlMs: opts.shotTtlMs || 10 * 60_000, shotMaxTotal: opts.shotMaxTotal || 300,
      flushMs: opts.flushMs || 200, log: opts.log || console.error,
    };
    this.devices = new Map();
    this.ring = [];                 // event đã phát (để replay)
    this.seq = 0;                   // id event toàn cục (SSE id)
    this.clients = new Set();       // { res, pending: [], connectedAt }
    this.stats = { events_in: 0, events_dup: 0, events_out_of_order: 0, heartbeats: 0, heartbeats_dup: 0, sse_dropped_slow: 0, sse_connects: 0 };
    this.shotDir = path.join(this.o.storage, 'device_shots');
    fs.mkdirSync(this.shotDir, { recursive: true });
    this.file = path.join(this.o.storage, 'devices.json');
    this._load();
    this.timers = [
      setInterval(() => this._sweepOffline(), 5000),
      setInterval(() => this._flush(), this.o.flushMs),
      setInterval(() => this._keepalive(), 15_000),
      setInterval(() => this._sweepShots(), 30_000),
      setInterval(() => this._save(), 30_000),
    ];
    for (const t of this.timers) t.unref();
    this._sweepShots(true);
  }

  // ── persistence (chỉ metadata thiết bị, không log/ảnh) ─────────────────────
  _load() {
    try {
      const arr = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const d of Array.isArray(arr) ? arr : []) {
        if (!ID_RE.test(d.device_id || '')) continue;
        this.devices.set(d.device_id, this._blank(d.device_id, { ...d, online: false, logs: [], shots: [], seen_ids: null }));
      }
    } catch (_) {}
  }
  _save() {
    try {
      const arr = Array.from(this.devices.values()).map((d) => this.publicDevice(d, false));
      const tmp = this.file + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(arr));
      fs.renameSync(tmp, this.file);
    } catch (e) { this.o.log('[hub] save: ' + e.message); }
  }

  _blank(id, base = {}) {
    return {
      device_id: id, name: base.name || null, client_version: base.client_version || null, platform: base.platform || null,
      status: base.status || 'unknown', task: base.task || null, ip: base.ip || null, capabilities: base.capabilities || [],
      first_seen: base.first_seen || Date.now(), last_seen: base.last_seen || null, online: !!base.online,
      boot_id: base.boot_id || null, last_seq: -1, last_ev_seq: -1, status_seq: -1, heartbeat_count: base.heartbeat_count || 0,
      interval_ms: base.interval_ms || null, last_error: base.last_error || null, counts: base.counts || { log: 0, error: 0, jobs: 0 },
      logs: [], shots: [], seen_ids: new LRUSet(500),
    };
  }

  publicDevice(d, withDerived = true) {
    const out = {
      device_id: d.device_id, name: d.name, client_version: d.client_version, platform: d.platform, status: d.status, task: d.task,
      ip: d.ip, capabilities: d.capabilities, first_seen: d.first_seen, last_seen: d.last_seen, online: d.online,
      boot_id: d.boot_id, heartbeat_count: d.heartbeat_count, interval_ms: d.interval_ms, last_error: d.last_error, counts: d.counts,
    };
    if (withDerived) {
      const s = d.shots[d.shots.length - 1];
      out.latest_screenshot = s ? this._shotView(d, s) : null;
      out.log_count = d.logs.length;
    }
    return out;
  }

  // ── event bus ──────────────────────────────────────────────────────────────
  publish(type, deviceId, payload, extra = {}) {
    const ev = {
      id: ++this.seq, event_id: extra.event_id || 'srv_' + this.seq.toString(36) + crypto.randomBytes(3).toString('hex'),
      event_type: type, device_id: deviceId || null, sequence: extra.sequence ?? null, timestamp: extra.timestamp || null,
      received_at: Date.now(), schema_version: 1, source: extra.source || 'server', payload: payload || {},
    };
    if (extra.out_of_order) ev.out_of_order = true;
    this.ring.push(ev);
    if (this.ring.length > this.o.ringSize) this.ring.splice(0, this.ring.length - this.o.ringSize);
    for (const c of this.clients) c.pending.push(ev);
    return ev;
  }

  // ── heartbeat ──────────────────────────────────────────────────────────────
  heartbeat(body, ip) {
    const id = String(body.device_id || '');
    if (!ID_RE.test(id)) return { error: 'device_id không hợp lệ (3-64 ký tự: chữ, số, _ - . :)' };
    let d = this.devices.get(id);
    if (!d) {
      if (this.devices.size >= this.o.maxDevices) return { error: 'Đã đạt số thiết bị tối đa' };
      d = this._blank(id); this.devices.set(id, d);
    }
    const boot = str(body.boot_id, 64);
    const seq = Number.isFinite(+body.sequence) ? +body.sequence : null;
    const newBoot = boot && boot !== d.boot_id;
    if (newBoot) { d.boot_id = boot; d.last_seq = -1; d.last_ev_seq = -1; d.status_seq = -1; }
    if (seq != null && !newBoot && seq <= d.last_seq) { this.stats.heartbeats_dup++; return { duplicate: true, device: this.publicDevice(d) }; }
    if (seq != null) d.last_seq = Math.max(d.last_seq, seq);

    const now = Date.now();
    const wasOnline = d.online;
    const prevStatus = d.status;
    if (d.last_seen) d.interval_ms = Math.round(d.interval_ms ? d.interval_ms * 0.7 + (now - d.last_seen) * 0.3 : now - d.last_seen);
    d.last_seen = now; d.online = true; d.ip = ip; d.heartbeat_count++;
    d.name = str(body.name, 64) || d.name;
    d.client_version = str(body.client_version, 32) || d.client_version;
    d.platform = str(body.platform, 64) || d.platform;
    if (Array.isArray(body.capabilities)) d.capabilities = body.capabilities.slice(0, 20).map((c) => str(c, 32));
    if (body.task != null) d.task = redact(body.task, 120);
    if (body.status && DEVICE_STATUS.has(body.status) && (seq == null || seq >= d.status_seq)) { d.status = body.status; if (seq != null) d.status_seq = seq; }
    this.stats.heartbeats++;

    const meta = { sequence: seq, timestamp: body.timestamp, source: 'device' };
    if (!wasOnline) this.publish('device.online', id, { device: this.publicDevice(d) }, meta);
    else if (prevStatus !== d.status) this.publish('device.status', id, { status: d.status, previous: prevStatus, task: d.task }, meta);
    this.publish('device.heartbeat', id, { status: d.status, task: d.task, last_seen: now }, meta);
    return { ok: true, device: this.publicDevice(d), offline_after_ms: this.o.offlineMs, server_time: now };
  }

  // ── event batch từ thiết bị ────────────────────────────────────────────────
  ingest(body, ip) {
    const id = String(body.device_id || '');
    if (!ID_RE.test(id)) return { error: 'device_id không hợp lệ' };
    const d = this.devices.get(id);
    if (!d) return { error: 'Thiết bị chưa gửi heartbeat' };
    const list = Array.isArray(body.events) ? body.events.slice(0, 100) : [];
    const res = { accepted: 0, duplicate: 0, out_of_order: 0, rejected: [] };
    const boot = str(body.boot_id, 64);
    if (boot && boot !== d.boot_id) { d.boot_id = boot; d.last_seq = -1; d.last_ev_seq = -1; d.status_seq = -1; }   // script chạy lại → dãy sequence mới
    d.last_seen = Date.now(); d.ip = ip;
    if (!d.online) { d.online = true; this.publish('device.online', id, { device: this.publicDevice(d) }); }
    for (const e of list) {
      const eid = str(e && e.event_id, 80);
      const type = str(e && e.event_type, 40);
      if (!eid || !/^[A-Za-z0-9_\-.:]{4,80}$/.test(eid) || !CLIENT_EVENT_TYPES.has(type)) { res.rejected.push(eid || null); continue; }
      if (d.seen_ids.has(eid)) { res.duplicate++; this.stats.events_dup++; continue; }
      d.seen_ids.add(eid);
      const seq = Number.isFinite(+e.sequence) ? +e.sequence : null;
      // heartbeat (last_seq) và event (last_ev_seq) theo dõi RIÊNG: heartbeat gửi trước lô event đã xếp hàng
      // không được làm các event đó bị coi là sai thứ tự. Thứ tự TRẠNG THÁI vẫn so chung status_seq.
      const ooo = seq != null && seq < d.last_ev_seq;
      if (seq != null) d.last_ev_seq = Math.max(d.last_ev_seq, seq);
      if (ooo) { res.out_of_order++; this.stats.events_out_of_order++; }
      const p = e.payload && typeof e.payload === 'object' ? e.payload : {};
      let payload;
      if (type === 'device.log' || type === 'device.error') {
        const level = type === 'device.error' ? 'error' : (LOG_LEVELS.has(p.level) ? p.level : 'info');
        payload = { level, message: redact(p.message, 2000), code: str(p.code, 64) };
        d.logs.push({ ts: Date.now(), device_ts: e.timestamp || null, level, message: payload.message, code: payload.code, seq, event_id: eid });
        if (d.logs.length > this.o.logsPerDevice) d.logs.splice(0, d.logs.length - this.o.logsPerDevice);
        d.counts.log++;
        if (level === 'error') { d.counts.error++; d.last_error = { message: payload.message, code: payload.code, at: Date.now() }; }
      } else if (type === 'device.status') {
        const st = DEVICE_STATUS.has(p.status) ? p.status : 'unknown';
        payload = { status: st, task: p.task != null ? redact(p.task, 120) : null };
        if (!ooo && (seq == null || seq >= d.status_seq)) { d.status = st; if (payload.task != null) d.task = payload.task; if (seq != null) d.status_seq = seq; }
      } else {   // task.progress
        payload = { task: redact(p.task, 120), done: Number(p.done) || 0, total: Number(p.total) || 0, note: redact(p.note, 200) };
      }
      this.publish(type, id, payload, { event_id: eid, sequence: seq, timestamp: str(e.timestamp, 40), source: 'device', out_of_order: ooo });
      this.stats.events_in++; res.accepted++;
    }
    return res;
  }

  // ── screenshot ─────────────────────────────────────────────────────────────
  addScreenshot(deviceId, file, info) {
    const d = this.devices.get(deviceId);
    if (!d) return { error: 'Thiết bị chưa gửi heartbeat' };
    const sid = 'shot_' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
    const dest = path.join(this.shotDir, sid + '.' + (info.format === 'jpeg' ? 'jpg' : info.format));
    fs.renameSync(file.path, dest);
    const s = { id: sid, path: dest, format: info.format, width: info.width, height: info.height, size: file.size, at: Date.now() };
    d.shots.push(s);
    while (d.shots.length > this.o.shotsPerDevice) { const old = d.shots.shift(); fs.unlink(old.path, () => {}); }
    this._capTotalShots();
    const view = this._shotView(d, s);
    this.publish('device.screenshot.available', deviceId, view);
    return { ok: true, screenshot: view };
  }
  _shotView(d, s) {
    return { screenshot_id: s.id, width: s.width, height: s.height, size: s.size, format: s.format, at: s.at, expires_at: s.at + this.o.shotTtlMs,
      url: `/api/v1/vision/devices/${encodeURIComponent(d.device_id)}/screenshots/${s.id}` };
  }
  getShot(deviceId, sid) {
    const d = this.devices.get(deviceId);
    return d ? d.shots.find((s) => s.id === sid) || null : null;
  }
  _capTotalShots() {
    const all = [];
    for (const d of this.devices.values()) for (const s of d.shots) all.push([d, s]);
    if (all.length <= this.o.shotMaxTotal) return;
    all.sort((a, b) => a[1].at - b[1].at);
    for (const [d, s] of all.slice(0, all.length - this.o.shotMaxTotal)) { d.shots.splice(d.shots.indexOf(s), 1); fs.unlink(s.path, () => {}); }
  }
  _sweepShots(startup = false) {
    const now = Date.now();
    for (const d of this.devices.values()) {
      d.shots = d.shots.filter((s) => { if (now - s.at > this.o.shotTtlMs) { fs.unlink(s.path, () => {}); return false; } return true; });
    }
    // file mồ côi (sau restart registry không còn trỏ tới) → xoá
    try {
      const live = new Set(); for (const d of this.devices.values()) for (const s of d.shots) live.add(path.basename(s.path));
      for (const f of fs.readdirSync(this.shotDir)) if (startup || !live.has(f)) {
        const p = path.join(this.shotDir, f);
        if (startup || now - fs.statSync(p).mtimeMs > 60_000) fs.unlink(p, () => {});
      }
    } catch (_) {}
  }

  _sweepOffline() {
    const now = Date.now();
    for (const d of this.devices.values()) {
      if (d.online && d.last_seen && now - d.last_seen > this.o.offlineMs) {
        d.online = false;
        this.publish('device.offline', d.device_id, { last_seen: d.last_seen, silent_ms: now - d.last_seen });
      }
    }
  }

  // ── truy vấn ───────────────────────────────────────────────────────────────
  list({ q, status, online, page = 1, per = 50 } = {}) {
    let arr = Array.from(this.devices.values());
    if (q) { const s = String(q).toLowerCase(); arr = arr.filter((d) => d.device_id.toLowerCase().includes(s) || (d.name || '').toLowerCase().includes(s) || (d.ip || '').includes(s)); }
    if (status) arr = arr.filter((d) => d.status === status);
    if (online === 'true' || online === 'false') arr = arr.filter((d) => d.online === (online === 'true'));
    arr.sort((a, b) => (b.online - a.online) || ((b.last_seen || 0) - (a.last_seen || 0)));
    per = Math.max(1, Math.min(200, per | 0)); page = Math.max(1, page | 0);
    return { total: arr.length, page, per, devices: arr.slice((page - 1) * per, page * per).map((d) => this.publicDevice(d)) };
  }
  get(id) { const d = this.devices.get(id); return d ? { ...this.publicDevice(d), logs: d.logs.slice(-100), screenshots: d.shots.map((s) => this._shotView(d, s)) } : null; }
  summary() {
    let online = 0, running = 0, error = 0;
    // "đang chạy"/"lỗi" chỉ tính máy ĐANG online (máy offline giữ trạng thái cuối, không phản ánh hiện tại)
    for (const d of this.devices.values()) { if (!d.online) continue; online++; if (d.status === 'running') running++; if (d.status === 'error') error++; }
    return { total: this.devices.size, online, offline: this.devices.size - online, running, error, offline_after_ms: this.o.offlineMs };
  }
  snapshot() { return { last_event_id: this.seq, summary: this.summary(), devices: this.list({ per: 200 }).devices, server_time: Date.now() }; }
  events({ since = 0, device_id, type, limit = 200 } = {}) {
    let arr = this.ring.filter((e) => e.id > since);
    if (device_id) arr = arr.filter((e) => e.device_id === device_id);
    if (type) arr = arr.filter((e) => e.event_type === type || e.event_type.startsWith(type + '.'));
    limit = Math.max(1, Math.min(1000, limit | 0));
    return { last_event_id: this.seq, oldest_event_id: this.ring.length ? this.ring[0].id : this.seq, events: arr.slice(-limit) };
  }

  // ── SSE ────────────────────────────────────────────────────────────────────
  openStream(req, res, lastId) {
    if (this.clients.size >= this.o.maxSseClients) return false;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive',
      'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff',
    });
    req.socket.setNoDelay(true);
    req.socket.setKeepAlive(true, 30_000);
    const c = { res, pending: [], connectedAt: Date.now() };
    let head = 'retry: 3000\n\n';
    const oldest = this.ring.length ? this.ring[0].id : this.seq + 1;
    if (lastId != null && lastId < this.seq) {
      if (lastId + 1 < oldest) head += `event: resync\ndata: {"reason":"buffer_overflow","last_event_id":${this.seq}}\n\n`;   // quá xa → client tải /snapshot
      else c.pending.push(...this.ring.filter((e) => e.id > lastId));
    } else if (lastId == null) {
      head += `event: hello\ndata: ${JSON.stringify({ last_event_id: this.seq, server_time: Date.now() })}\n\n`;
    }
    res.write(head);
    this.clients.add(c); this.stats.sse_connects++;
    const close = () => this.clients.delete(c);
    req.on('close', close); res.on('error', close);
    return true;
  }
  _flush() {
    for (const c of this.clients) {
      if (!c.pending.length) continue;
      // client không đọc kịp (buffer > 1MB) → ngắt; trình duyệt reconnect + replay/resync
      if (c.res.writableLength > 1024 * 1024) { this.stats.sse_dropped_slow++; this.clients.delete(c); try { c.res.destroy(); } catch (_) {} continue; }
      let out = '';
      for (const e of c.pending) out += `id: ${e.id}\nevent: ${e.event_type}\ndata: ${JSON.stringify(e)}\n\n`;
      c.pending = [];
      try { c.res.write(out); } catch (_) { this.clients.delete(c); }
    }
  }
  _keepalive() { for (const c of this.clients) { try { c.res.write(`: ping ${Date.now()}\n\n`); } catch (_) {} } }

  status() {
    return { ...this.summary(), sse_clients: this.clients.size, ring: { size: this.ring.length, max: this.o.ringSize, last_event_id: this.seq },
      screenshots: Array.from(this.devices.values()).reduce((a, d) => a + d.shots.length, 0), ...this.stats };
  }
  close() { this._save(); for (const t of this.timers) clearInterval(t); for (const c of this.clients) { try { c.res.end(); } catch (_) {} } this.clients.clear(); }
}

module.exports = { Hub, redact, ID_RE };
