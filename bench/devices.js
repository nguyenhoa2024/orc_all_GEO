'use strict';
// Mô phỏng N thiết bị XXTouch + M tab UI (SSE) để đo đồng bộ realtime.
//   node bench/devices.js --server http://127.0.0.1:3911 --key KEY --devices 100 --duration 120 \
//        --hb 15 --log 5 --shot 120 --ui 5 --reconnect 20 --dup 0.05 --ooo 0.05 --out bench/results/x.json
// Thiết bị: heartbeat mỗi --hb giây (±10% jitter), log mỗi --log giây, ảnh mỗi --shot giây (0 = tắt).
// --dup: tỉ lệ lô event bị GỬI LẠI nguyên văn (giả lập retry) · --ooo: tỉ lệ lô bị đảo thứ tự.
// UI: mỗi tab mở /stream, kiểm tra id liên tục/không trùng; mỗi --reconnect giây ngắt & nối lại bằng Last-Event-ID.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const A = Object.fromEntries(process.argv.slice(2).reduce((acc, v, i, a) => (v.startsWith('--') ? acc.concat([[v.slice(2), a[i + 1]]]) : acc), []));
const SERVER = A.server || 'http://127.0.0.1:3911';
const KEY = A.key || process.env.VISION_API_KEY || '';
const N = +(A.devices || 10), DUR = +(A.duration || 60) * 1000;
const HB = +(A.hb || 15) * 1000, LOG = +(A.log || 5) * 1000, SHOT = +(A.shot || 0) * 1000;
const UI = +(A.ui || 3), RECON = +(A.reconnect || 0) * 1000;
const DUP = +(A.dup ?? 0.05), OOO = +(A.ooo ?? 0.05);
const OUT = A.out || path.join(__dirname, 'results', `devices_${N}_${Date.now()}.json`);
const u = new URL(SERVER);
const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });
const PNG = fs.readFileSync(path.join(__dirname, 'fixtures', 'home_vi.png'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function req(method, p, body, headers = {}) {
  return new Promise((resolve) => {
    const data = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const r = http.request({ host: u.hostname, port: u.port, path: '/api/v1/vision' + p, method, agent,
      headers: { 'X-Vision-Key': KEY, ...(data ? { 'Content-Length': data.length, 'Content-Type': Buffer.isBuffer(body) ? 'image/png' : 'application/json' } : {}), ...headers } }, (res) => {
      let s = ''; res.setEncoding('utf8'); res.on('data', (d) => (s += d)); res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch (_) {} resolve({ status: res.statusCode, json: j }); });
    });
    r.on('error', () => resolve({ status: 0 }));
    if (data) r.write(data); r.end();
  });
}

const st = { hb_sent: 0, hb_ok: 0, ev_sent: 0, ev_accepted: 0, ev_dup_reported: 0, ev_ooo_reported: 0, dup_batches: 0, ooo_batches: 0, shots: 0, http_err: 0 };
const lat = []; // ms: thiết bị gửi → UI nhận (cùng đồng hồ máy)
const sentAt = new Map(); // event_id → t gửi

async function device(i, stopAt) {
  const id = `sim-${String(i).padStart(3, '0')}`, boot = 'b' + Date.now().toString(36) + i;
  let seq = 0, nextHb = Date.now() + Math.random() * HB, nextLog = Date.now() + Math.random() * LOG, nextShot = SHOT ? Date.now() + Math.random() * SHOT : Infinity;
  let lastBatch = null;
  const status = ['running', 'running', 'running', 'idle', 'paused'][i % 5];
  while (Date.now() < stopAt) {
    const now = Date.now();
    if (now >= nextHb) {
      st.hb_sent++;
      const r = await req('POST', '/devices/heartbeat', { device_id: id, boot_id: boot, sequence: ++seq, status, task: 'Tác vụ ' + (i % 7), name: 'Sim ' + i, client_version: 'sim/1' });
      if (r.status === 200) st.hb_ok++; else st.http_err++;
      nextHb = now + HB * (0.9 + Math.random() * 0.2);
    }
    if (now >= nextLog) {
      const n = 1 + Math.floor(Math.random() * 3);
      let events = Array.from({ length: n }, () => { const s = ++seq; const eid = `${boot}-${s}`; sentAt.set(eid, Date.now()); return { event_id: eid, event_type: Math.random() < 0.05 ? 'device.error' : 'device.log', sequence: s, timestamp: new Date().toISOString(), payload: { level: 'info', message: `Thiết bị ${i} bước ${s} token=abc${s}` } }; });
      if (Math.random() < OOO && events.length > 1) { events = events.reverse(); st.ooo_batches++; }
      st.ev_sent += events.length;
      const r = await req('POST', '/devices/events', { device_id: id, boot_id: boot, events });
      if (r.status === 200) { st.ev_accepted += r.json.accepted; st.ev_dup_reported += r.json.duplicate; st.ev_ooo_reported += r.json.out_of_order; } else st.http_err++;
      if (lastBatch && Math.random() < DUP) {        // gửi lại lô trước (giả lập retry khi mất ACK)
        st.dup_batches++;
        const r2 = await req('POST', '/devices/events', { device_id: id, boot_id: boot, events: lastBatch });
        if (r2.status === 200) { st.ev_accepted += r2.json.accepted; st.ev_dup_reported += r2.json.duplicate; }
      }
      lastBatch = events;
      nextLog = now + LOG * (0.5 + Math.random());
    }
    if (now >= nextShot) {
      const r = await req('POST', `/devices/${id}/screenshot`, PNG);
      if (r.status === 200) st.shots++; else st.http_err++;
      nextShot = now + SHOT * (0.8 + Math.random() * 0.4);
    }
    await sleep(Math.max(20, Math.min(nextHb, nextLog, nextShot) - Date.now()));
  }
}

// Tab UI: 1 kết nối SSE; kiểm tra id liên tục & không trùng qua các lần reconnect
function uiClient(k, stopAt) {
  const c = { k, received: 0, dups: 0, gaps: 0, resyncs: 0, reconnects: 0, lastId: null, connectErr: 0 };
  let cur = null;
  const connect = () => new Promise((resolve) => {
    let buf = '';
    const r = http.get({ host: u.hostname, port: u.port, path: '/api/v1/vision/stream', headers: { 'X-Vision-Key': KEY, ...(c.lastId != null ? { 'Last-Event-ID': String(c.lastId) } : {}) } }, (res) => {
      if (res.statusCode !== 200) { c.connectErr++; res.resume(); return resolve(); }
      res.setEncoding('utf8');
      res.on('data', (d) => {
        buf += d; let i;
        while ((i = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          let ev = null, id = null, data = '';
          for (const line of block.split('\n')) { if (line.startsWith('event: ')) ev = line.slice(7); else if (line.startsWith('id: ')) id = +line.slice(4); else if (line.startsWith('data: ')) data += line.slice(6); }
          if (ev === 'hello') { try { c.lastId = JSON.parse(data).last_event_id; } catch (_) {} continue; }
          if (ev === 'resync') { c.resyncs++; try { c.lastId = JSON.parse(data).last_event_id; } catch (_) {} continue; }
          if (id == null) continue;
          if (c.lastId != null && id <= c.lastId) { c.dups++; continue; }
          if (c.lastId != null && id !== c.lastId + 1) c.gaps += id - c.lastId - 1;
          c.lastId = id; c.received++;
          if (k === 0 && (ev === 'device.log' || ev === 'device.error')) {
            try { const e = JSON.parse(data); const t0 = sentAt.get(e.event_id); if (t0) { lat.push(Date.now() - t0); sentAt.delete(e.event_id); } } catch (_) {}
          }
        }
      });
      res.on('end', resolve); res.on('error', resolve);
    });
    r.on('error', () => { c.connectErr++; resolve(); });
    cur = r;
  });
  (async () => {
    while (Date.now() < stopAt + 2000) {
      const p = connect();
      if (RECON) { await Promise.race([p, sleep(RECON * (0.7 + Math.random() * 0.6))]); if (Date.now() < stopAt) { c.reconnects++; cur.destroy(); await sleep(200 + Math.random() * 800); } else break; }
      else { await Promise.race([p, sleep(stopAt + 2000 - Date.now())]); break; }
    }
    if (cur) cur.destroy();
  })();
  return c;
}

const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
async function stats() { const r = await req('GET', '/stats'); return r.json; }

(async () => {
  const s0 = await stats();
  if (!s0 || !s0.success) { console.error('Không lấy được /stats'); process.exit(1); }
  console.log(`Thiết bị=${N} UI=${UI} thời lượng=${DUR / 1000}s hb=${HB / 1000}s log≈${LOG / 1000}s ảnh=${SHOT ? SHOT / 1000 + 's' : 'tắt'} reconnect=${RECON ? RECON / 1000 + 's' : 'không'} dup=${DUP} ooo=${OOO}`);
  const t0 = Date.now(), stopAt = t0 + DUR;
  const uis = Array.from({ length: UI }, (_, k) => uiClient(k, stopAt));
  await sleep(300);
  const samples = [];
  let sampling = true;
  (async () => { while (sampling) { await sleep(5000); const s = await stats(); if (!s) continue; const m = s.metrics.memory_mb;
    const smp = { t: Math.round((Date.now() - t0) / 1000), rss: m.rss, heap: m.heap_used, ext: m.external, ab: m.array_buffers, cpu: s.metrics.cpu_percent_node, eld_p99: s.metrics.event_loop_delay_ms.p99, eld_max: s.metrics.event_loop_delay_ms.max,
      online: s.hub.online, total: s.hub.total, sse: s.hub.sse_clients, ring: s.hub.ring.size, ev_in: s.hub.events_in, dropped_slow: s.hub.sse_dropped_slow, shots: s.hub.screenshots };
    samples.push(smp);
    console.log(`t=${smp.t}s online=${smp.online}/${smp.total} sse=${smp.sse} ev_in=${smp.ev_in} rss=${smp.rss}MB heap=${smp.heap}MB cpu=${smp.cpu}% eldP99=${smp.eld_p99}ms lat_p95=${pct(lat, 0.95)}ms`); } })();
  await Promise.all(Array.from({ length: N }, (_, i) => device(i, stopAt)));
  await sleep(2500);
  sampling = false;
  const s1 = await stats();
  const wall = (Date.now() - t0) / 1000;
  const report = {
    env: { cpu: os.cpus()[0].model, cpus: os.cpus().length, ram_gb: +(os.totalmem() / 2 ** 30).toFixed(1), node: process.version },
    params: { devices: N, ui_clients: UI, duration_s: DUR / 1000, heartbeat_s: HB / 1000, log_s: LOG / 1000, screenshot_s: SHOT / 1000, reconnect_s: RECON / 1000, dup_rate: DUP, ooo_rate: OOO },
    device_side: { ...st, req_per_s: +((st.hb_sent + st.ev_sent / 2 + st.dup_batches + st.shots) / wall).toFixed(1) },
    ui_side: uis.map(({ k, received, dups, gaps, resyncs, reconnects, connectErr }) => ({ k, received, dups, gaps, resyncs, reconnects, connectErr })),
    latency_device_to_ui_ms: { count: lat.length, p50: pct(lat, 0.5), p95: pct(lat, 0.95), p99: pct(lat, 0.99), max: lat.length ? Math.max(...lat) : null },
    server_end: { online: s1.hub.online, total: s1.hub.total, events_in: s1.hub.events_in, events_dup: s1.hub.events_dup, events_out_of_order: s1.hub.events_out_of_order, sse_dropped_slow: s1.hub.sse_dropped_slow, screenshots: s1.hub.screenshots,
      rss_mb: s1.metrics.memory_mb.rss, heap_mb: s1.metrics.memory_mb.heap_used },
    peak: { rss_mb: Math.max(...samples.map((x) => x.rss)), heap_mb: Math.max(...samples.map((x) => x.heap)), cpu_node: Math.max(...samples.map((x) => x.cpu)), eld_p99_ms: Math.max(...samples.map((x) => x.eld_p99)), eld_max_ms: Math.max(...samples.map((x) => x.eld_max)) },
    samples,
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
  const { samples: _s, ...brief } = report;
  console.log(JSON.stringify(brief, null, 1));
  console.log('Lưu:', OUT);
  agent.destroy();
  process.exit(0);
})();
