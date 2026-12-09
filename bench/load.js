'use strict';
// Benchmark tải: N thiết bị ảo gửi ảnh song song tới /analyze?wait, đo latency/throughput/lỗi
// + lấy mẫu RAM (Node + worker Python), CPU hệ thống, Event Loop delay, queue depth.
//   node bench/load.js --clients 100 --duration 120 --interval 0 --mode ocr --key KEY
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const A = Object.fromEntries(process.argv.slice(2).reduce((acc, v, i, a) => (v.startsWith('--') ? acc.concat([[v.slice(2), a[i + 1]]]) : acc), []));
const SERVER = A.server || 'http://127.0.0.1:3011';
const KEY = A.key || process.env.VISION_API_KEY || '';
const CLIENTS = +(A.clients || 100);
const DURATION = +(A.duration || 60) * 1000;
const INTERVAL = +(A.interval || 0);           // ms nghỉ giữa 2 request của 1 thiết bị (0 = dồn tối đa)
const MODE = A.mode || 'ocr';
const LANG = A.lang || 'auto';
const COOLDOWN = +(A.cooldown || 20) * 1000;   // đo bộ nhớ sau khi hết tải
const OUT = A.out || path.join(__dirname, 'results', `load_${Date.now()}.json`);
const FX = path.join(__dirname, 'fixtures');
const FILES = (A.files || 'login_vi.png,login_en.png,login_ko.png,login_zh.png,login_ru.png,login_th.png,home_vi.jpg').split(',').map((f) => ({ name: f, buf: fs.readFileSync(path.join(FX, f)) }));

const lat = []; const codes = {}; let done = 0, ok = 0, rejected = 0, failed = 0, inflight = 0, maxInflight = 0;
const samples = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pyMemMB() {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command',
      "(Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | ? { $_.CommandLine -like '*ORC_XXtouch*ocr_worker*' -or $_.CommandLine -like '*ORC_XXtouch*ai_worker*' } | Measure-Object -Property WorkingSetSize -Sum).Sum"], { encoding: 'utf8', timeout: 8000 });
    return Math.round((+out.trim() || 0) / 1048576);
  } catch (_) { return null; }
}
let lastCpu = os.cpus();
function sysCpu() {
  const now = os.cpus(); let idle = 0, total = 0;
  now.forEach((c, i) => { const p = lastCpu[i].times, t = c.times; const d = (k) => t[k] - p[k]; const tt = d('user') + d('nice') + d('sys') + d('idle') + d('irq'); total += tt; idle += d('idle'); });
  lastCpu = now; return total ? +((1 - idle / total) * 100).toFixed(1) : 0;
}
async function stats() {
  try { return await (await fetch(`${SERVER}/api/v1/vision/stats?key=${encodeURIComponent(KEY)}`)).json(); } catch (_) { return null; }
}

async function device(id, stopAt) {
  let i = id;
  while (Date.now() < stopAt) {
    const f = FILES[i++ % FILES.length];
    const t = Date.now(); inflight++; maxInflight = Math.max(maxInflight, inflight);
    try {
      // --lang file: lấy ngôn ngữ từ tên ảnh (login_vi.png → vi) — mô phỏng script biết app đang chạy ngôn ngữ nào
      const lang = LANG === 'file' ? ((f.name.match(/_([a-z]{2})\./) || [])[1] || 'auto') : LANG;
      const r = await fetch(`${SERVER}/api/v1/vision/analyze?device_id=bench-${id}&mode=${MODE}&language=${lang}&wait=60000&key=${encodeURIComponent(KEY)}`,
        { method: 'POST', body: f.buf, headers: { 'Content-Type': 'application/octet-stream' } });
      const j = await r.json();
      codes[r.status] = (codes[r.status] || 0) + 1;
      if (j.status === 'completed') { ok++; lat.push(Date.now() - t); }
      else if (r.status === 503 || r.status === 429) { rejected++; await sleep((j.error && j.error.retry_after_ms) || 1000); }
      else failed++;
    } catch (e) { failed++; codes.net = (codes.net || 0) + 1; }
    inflight--; done++;
    if (INTERVAL) await sleep(INTERVAL);
  }
}

const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

(async () => {
  const s0 = await stats();
  if (!s0 || !s0.success) { console.error('Không lấy được /stats — sai server/key?'); process.exit(1); }
  const env = { host: os.hostname().replace(/./g, '*').slice(0, 3), cpus: os.cpus().length, cpu_model: os.cpus()[0].model, ram_gb: +(os.totalmem() / 2 ** 30).toFixed(1),
    node: process.version, ocr_workers: s0.pools.ocr.size, ai: s0.ai };
  const baseline = { node_rss_mb: s0.metrics.memory_mb.rss, python_mb: pyMemMB() };
  console.log(`Bắt đầu: ${CLIENTS} thiết bị, ${DURATION / 1000}s, interval=${INTERVAL}ms, mode=${MODE}, lang=${LANG}, workers=${env.ocr_workers}`);
  console.log('Baseline:', baseline);
  sysCpu();
  const t0 = Date.now(); const stopAt = t0 + DURATION;
  let sampling = true;
  (async () => {
    while (sampling) {
      await sleep(5000);
      const s = await stats(); const cpu = sysCpu(); const py = pyMemMB();
      if (!s) continue;
      const smp = { t: Math.round((Date.now() - t0) / 1000), done, ok, rejected, failed, inflight, sys_cpu: cpu, node_rss: s.metrics.memory_mb.rss, heap: s.metrics.memory_mb.heap_used,
        external: s.metrics.memory_mb.external, array_buffers: s.metrics.memory_mb.array_buffers, python_mb: py, eld_p99: s.metrics.event_loop_delay_ms.p99, eld_max: s.metrics.event_loop_delay_ms.max,
        q_pending: s.queues.ocr.pending, q_active: s.queues.ocr.active, tmp_files: s.metrics.tmp.files, jobs: s.jobs.size };
      samples.push(smp);
      console.log(`t=${smp.t}s ok=${ok} rej=${rejected} fail=${failed} inflight=${inflight} cpu=${cpu}% nodeRSS=${smp.node_rss}MB py=${py}MB eldP99=${smp.eld_p99}ms q=${smp.q_pending}/${smp.q_active} tmp=${smp.tmp_files}`);
    }
  })();
  await Promise.all(Array.from({ length: CLIENTS }, (_, i) => device(i, stopAt)));
  const wall = (Date.now() - t0) / 1000;
  sampling = false;
  console.log(`Hết tải sau ${wall.toFixed(1)}s, chờ ${COOLDOWN / 1000}s đo bộ nhớ sau tải...`);
  await sleep(COOLDOWN);
  const s1 = await stats();
  const after = { node_rss_mb: s1.metrics.memory_mb.rss, heap_mb: s1.metrics.memory_mb.heap_used, python_mb: pyMemMB(), tmp_files: s1.metrics.tmp.files, queue: s1.queues.ocr, jobs: s1.jobs.size };
  const peak = (k) => Math.max(...samples.map((x) => x[k] || 0));
  const report = {
    env, params: { clients: CLIENTS, duration_s: DURATION / 1000, interval_ms: INTERVAL, mode: MODE, lang: LANG, files: FILES.map((f) => `${f.name} (${f.buf.length}B)`) },
    results: {
      requests: done, completed: ok, rejected_backpressure: rejected, failed, http_codes: codes, wall_s: +wall.toFixed(1),
      throughput_img_per_s: +(ok / wall).toFixed(2),
      latency_ms: { p50: pct(lat, 0.5), p95: pct(lat, 0.95), p99: pct(lat, 0.99), max: lat.length ? Math.max(...lat) : null },
      server_ocr_latency_ms: s1.metrics.latency_ms.ocr || null, max_inflight: maxInflight,
      peak: { sys_cpu: peak('sys_cpu'), node_rss_mb: peak('node_rss'), python_mb: peak('python_mb'), eld_p99_ms: peak('eld_p99'), eld_max_ms: peak('eld_max'), queue_pending: peak('q_pending'), tmp_files: peak('tmp_files') },
    },
    baseline, after_cooldown: after, samples,
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report.results, null, 2));
  console.log('Sau tải:', after);
  console.log('Lưu:', OUT);
})();
