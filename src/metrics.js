'use strict';
// Số liệu vận hành: bộ nhớ, CPU, Event Loop delay, latency P50/P95/P99, đếm lỗi.
// MỘT bộ lấy mẫu nội bộ chạy mỗi 5s (cửa sổ ELD/CPU/thư mục tạm) → snapshot() CHỈ ĐỌC,
// nhiều tab admin / nhiều nơi gọi /stats không còn reset & làm méo số liệu của nhau (audit U5),
// và không còn readdirSync/statSync trên event loop ở mỗi request.
const { monitorEventLoopDelay } = require('perf_hooks');
const fs = require('fs');
const path = require('path');

const eld = monitorEventLoopDelay({ resolution: 20 });
eld.enable();

class Ring {
  constructor(n = 2000) { this.a = new Float64Array(n); this.n = 0; this.i = 0; }
  push(v) { this.a[this.i] = v; this.i = (this.i + 1) % this.a.length; if (this.n < this.a.length) this.n++; }
  pct() {
    if (!this.n) return { count: 0, p50: null, p95: null, p99: null, max: null };
    const s = Array.from(this.a.subarray(0, this.n)).sort((x, y) => x - y);
    const q = (p) => Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]);
    return { count: this.n, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: Math.round(s[s.length - 1]) };
  }
}

const lat = Object.create(null);
const counters = Object.create(null);
const gauges = Object.create(null);
const SAMPLE_MS = 5000;

// cửa sổ đã chốt gần nhất (đọc bởi snapshot)
let win = { eld: { p50: 0, p99: 0, max: 0 }, cpu: 0, tmp: { files: 0, bytes: 0 }, at: Date.now() };
let lastCpu = process.cpuUsage(), lastT = process.hrtime.bigint();
let tmpDir = null;

async function sample() {
  const cpu = process.cpuUsage(lastCpu); const now = process.hrtime.bigint();
  const wallUs = Number(now - lastT) / 1000; lastCpu = process.cpuUsage(); lastT = now;
  const e = { p50: +(eld.percentile(50) / 1e6).toFixed(2), p99: +(eld.percentile(99) / 1e6).toFixed(2), max: +(eld.max / 1e6).toFixed(2) };
  eld.reset();
  let tmp = win.tmp;
  if (tmpDir) {
    try {
      const names = await fs.promises.readdir(tmpDir);
      let bytes = 0;
      await Promise.all(names.map((n) => fs.promises.stat(path.join(tmpDir, n)).then((s) => { bytes += s.size; }, () => {})));
      tmp = { files: names.length, bytes };
    } catch (_) {}
  }
  win = { eld: e, cpu: wallUs > 0 ? +(((cpu.user + cpu.system) / wallUs) * 100).toFixed(1) : 0, tmp, at: Date.now() };
}
setInterval(() => { sample().catch(() => {}); }, SAMPLE_MS).unref();

module.exports = {
  setTmpDir(d) { tmpDir = d; sample().catch(() => {}); },
  observe(kind, ms) { (lat[kind] || (lat[kind] = new Ring())).push(ms); },
  inc(name, n = 1) { counters[name] = (counters[name] || 0) + n; },
  gauge(name, v) { gauges[name] = v; },
  snapshot() {
    const m = process.memoryUsage();
    return {
      uptime_s: Math.round(process.uptime()),
      sample_window_ms: SAMPLE_MS, sampled_at: win.at,
      memory_mb: { rss: +(m.rss / 1048576).toFixed(1), heap_used: +(m.heapUsed / 1048576).toFixed(1), heap_total: +(m.heapTotal / 1048576).toFixed(1),
        external: +(m.external / 1048576).toFixed(1), array_buffers: +(m.arrayBuffers / 1048576).toFixed(1) },
      cpu_percent_node: win.cpu,
      event_loop_delay_ms: win.eld,
      latency_ms: Object.fromEntries(Object.entries(lat).map(([k, r]) => [k, r.pct()])),
      counters: { ...counters },
      gauges: { ...gauges },
      tmp: win.tmp,
    };
  },
};
