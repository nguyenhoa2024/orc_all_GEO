'use strict';
// Bộ canh tài nguyên (RAM / CPU / ổ đĩa / thư mục tạm) — module thêm vào, không đổi nghiệp vụ.
// - Lấy mẫu nhẹ mỗi 2s (RAM máy, RSS Node, CPU máy); mẫu "chậm" mỗi 15s (RAM từng worker, ổ đĩa).
// - Mức NGUY HIỂM → blocked() = true: hàng đợi ngừng NHẬN việc mới (trả 503 VISION_QUEUE_FULL có Retry-After),
//   việc đang chạy / đang chờ vẫn hoàn tất. Có trễ (hysteresis) để không bật/tắt liên tục.
// - Worker phình RAM vượt ngưỡng → khởi động lại RIÊNG worker đó lúc nó rảnh, có trần số lần/giờ.
// - Chỉ ghi log khi ĐỔI trạng thái (không spam), không bao giờ ghi nội dung ảnh.
const os = require('os');
const fs = require('fs');
const { execFile } = require('child_process');

const MB = 1048576;

class ResourceGuard {
  constructor({ opt, pool, metrics, storageDir, log = console.error }) {
    Object.assign(this, { opt, pool, metrics, storageDir, log });
    this.level = 'ok';                 // ok | warning | critical
    this.reasons = [];
    this._blocked = false;
    this.stats = { blocked_rejects: 0, critical_events: 0, worker_restarts: 0, restart_skipped: 0 };
    this.cur = {
      mem_percent: 0, mem_total_mb: Math.round(os.totalmem() / MB), mem_free_mb: 0, node_rss_mb: 0, cpu_percent: 0,
      workers_rss_mb: null, worker_rss_mb: [], disk_free_mb: null, disk_total_mb: null, tmp_mb: 0, sampled_at: 0, slow_sampled_at: 0,
    };
    this.peak = { mem_percent: 0, cpu_percent: 0, workers_rss_mb: 0, node_rss_mb: 0 };
    this.restartLog = [];              // mốc thời gian các lần bộ canh restart worker (cửa sổ 1 giờ)
    this._cpuPrev = this._cpuTimes();
    this._slowBusy = false;
    if (!opt.ENABLED) return;
    this.fast(); this.slow();
    this.t1 = setInterval(() => this.fast(), opt.SAMPLE_MS); this.t1.unref();
    this.t2 = setInterval(() => this.slow(), opt.SLOW_SAMPLE_MS); this.t2.unref();
  }

  _cpuTimes() {
    let idle = 0, total = 0;
    for (const c of os.cpus()) { for (const k in c.times) total += c.times[k]; idle += c.times.idle; }
    return { idle, total };
  }

  fast() {
    const c = this.cur, o = this.opt;
    const total = os.totalmem(), free = os.freemem();
    c.mem_free_mb = Math.round(free / MB);
    c.mem_percent = +(((total - free) / total) * 100).toFixed(1);
    c.node_rss_mb = +(process.memoryUsage().rss / MB).toFixed(1);
    const now = this._cpuTimes(), dT = now.total - this._cpuPrev.total, dI = now.idle - this._cpuPrev.idle;
    if (dT > 0) c.cpu_percent = +((1 - dI / dT) * 100).toFixed(1);
    this._cpuPrev = now;
    try { c.tmp_mb = +((this.metrics.snapshot().tmp.bytes || 0) / MB).toFixed(1); } catch (_) {}
    c.sampled_at = Date.now();
    for (const k of ['mem_percent', 'cpu_percent', 'node_rss_mb']) if (c[k] > this.peak[k]) this.peak[k] = c[k];

    const crit = [], warn = [];
    // hysteresis: đang chặn thì phải xuống dưới ngưỡng 3 điểm % mới mở lại
    const memCrit = o.MEMORY_CRITICAL_PERCENT - (this._blocked ? 3 : 0);
    if (c.mem_percent >= memCrit) crit.push(`RAM máy ${c.mem_percent}% ≥ ${o.MEMORY_CRITICAL_PERCENT}%`);
    else if (c.mem_percent >= o.MEMORY_WARNING_PERCENT) warn.push(`RAM máy ${c.mem_percent}%`);
    if (c.node_rss_mb >= o.NODE_RSS_CRITICAL_MB * (this._blocked ? 0.9 : 1)) crit.push(`Node RSS ${c.node_rss_mb}MB ≥ ${o.NODE_RSS_CRITICAL_MB}MB`);
    if (c.workers_rss_mb != null && c.workers_rss_mb >= o.WORKERS_RSS_BUDGET_MB) crit.push(`RAM worker ${c.workers_rss_mb}MB ≥ ${o.WORKERS_RSS_BUDGET_MB}MB`);
    if (c.disk_free_mb != null && c.disk_free_mb < o.DISK_FREE_MIN_MB) crit.push(`Ổ đĩa còn ${c.disk_free_mb}MB < ${o.DISK_FREE_MIN_MB}MB`);
    if (c.tmp_mb >= o.TEMP_STORAGE_LIMIT_MB) crit.push(`Thư mục tạm ${c.tmp_mb}MB ≥ ${o.TEMP_STORAGE_LIMIT_MB}MB`);
    if (c.cpu_percent >= o.CPU_WARNING_PERCENT) warn.push(`CPU máy ${c.cpu_percent}%`);

    const level = crit.length ? 'critical' : warn.length ? 'warning' : 'ok';
    // CPU chỉ cảnh báo trên bảng theo dõi (không ghi log mỗi lần tải cao); log khi vào/ra mức nguy hiểm
    if ((level === 'critical') !== (this.level === 'critical')) {
      if (level === 'critical') { this.stats.critical_events++; this.log(`[guard] NGUY HIỂM → tạm ngừng nhận việc mới: ${crit.join('; ')}`); }
      else this.log('[guard] đã về mức an toàn → nhận việc lại');
    }
    this.level = level; this.reasons = crit.concat(warn); this._blocked = level === 'critical';
  }

  slow() {
    if (this._slowBusy) return;
    this._slowBusy = true;
    const done = () => { this._slowBusy = false; this.cur.slow_sampled_at = Date.now(); };
    const p1 = fs.promises.statfs
      ? fs.promises.statfs(this.storageDir).then((s) => {
        this.cur.disk_free_mb = Math.round((s.bavail * s.bsize) / MB);
        this.cur.disk_total_mb = Math.round((s.blocks * s.bsize) / MB);
      }, () => {})
      : Promise.resolve();
    const p2 = this._workerRss().then((list) => {
      if (!list) return;
      this.cur.worker_rss_mb = list;
      this.cur.workers_rss_mb = Math.round(list.reduce((a, b) => a + (b || 0), 0));
      if (this.cur.workers_rss_mb > this.peak.workers_rss_mb) this.peak.workers_rss_mb = this.cur.workers_rss_mb;
      this._checkWorkers(list);
    }, () => {});
    Promise.all([p1, p2]).then(done, done);
  }

  /** RSS (MB) của từng worker = launcher + mọi tiến trình con của nó. Chỉ Windows (wmic); nơi khác trả null. */
  _workerRss() {
    if (process.platform !== 'win32' || !this.pool) return Promise.resolve(null);
    return new Promise((resolve) => {
      execFile('wmic', ['process', 'where', "name='python.exe'", 'get', 'ProcessId,ParentProcessId,WorkingSetSize', '/format:csv'],
        { windowsHide: true, timeout: 8000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
          if (err || !stdout) return resolve(null);
          const procs = [];
          for (const line of String(stdout).split(/\r?\n/)) {
            const p = line.trim().split(',');
            if (p.length < 4 || !/^\d+$/.test(p[2])) continue;
            procs.push({ ppid: +p[1], pid: +p[2], rss: +p[3] || 0 });
          }
          const sumTree = (pid, depth = 0) => {
            let s = 0;
            for (const x of procs) {
              if (x.pid === pid) s += x.rss;
              else if (x.ppid === pid && depth < 4) s += sumTree(x.pid, depth + 1);
            }
            return s;
          };
          resolve(this.pool.workers.map((w) => (w.proc && w.proc.pid && !w.dead ? Math.round(sumTree(w.proc.pid) / MB) : 0)));
        }).on('error', () => resolve(null));
    });
  }

  /** Worker vượt ngưỡng RAM → restart riêng nó khi rảnh; tối đa WORKER_RESTART_LIMIT lần / giờ. */
  _checkWorkers(list) {
    const o = this.opt, now = Date.now();
    this.restartLog = this.restartLog.filter((t) => now - t < 3600_000);
    list.forEach((mb, i) => {
      if (mb < o.WORKER_RSS_LIMIT_MB) return;
      const w = this.pool.workers[i];
      if (!w || !w.ready || w.dead || w.inflight.size > 0) return;              // đang bận → để lượt sau
      if (this.pool.readyCount() <= 1) return;                                   // không tự hạ worker cuối cùng
      if (this.restartLog.length >= o.WORKER_RESTART_LIMIT) { this.stats.restart_skipped++; return; }
      this.restartLog.push(now); this.stats.worker_restarts++;
      this.log(`[guard] worker ocr#${i} dùng ${mb}MB ≥ ${o.WORKER_RSS_LIMIT_MB}MB → khởi động lại riêng worker này`);
      w.ready = false;      // không nhận việc mới nữa; pool tự dựng lại sau khi tiến trình thoát
      w.killTree();
    });
  }

  /** Hàng đợi hỏi trước khi nhận việc mới. */
  blocked() {
    if (!this.opt.ENABLED || !this._blocked) return false;
    this.stats.blocked_rejects++;
    return true;
  }

  snapshot() {
    const o = this.opt;
    return {
      enabled: o.ENABLED, level: this.level, accepting: !this._blocked, reasons: this.reasons,
      ...this.cur, peak: { ...this.peak }, ...this.stats, restarts_last_hour: this.restartLog.length,
      limits: {
        memory_warning_percent: o.MEMORY_WARNING_PERCENT, memory_critical_percent: o.MEMORY_CRITICAL_PERCENT, cpu_warning_percent: o.CPU_WARNING_PERCENT,
        node_rss_critical_mb: o.NODE_RSS_CRITICAL_MB, worker_rss_limit_mb: o.WORKER_RSS_LIMIT_MB, workers_rss_budget_mb: o.WORKERS_RSS_BUDGET_MB,
        tmp_limit_mb: o.TEMP_STORAGE_LIMIT_MB, disk_free_min_mb: o.DISK_FREE_MIN_MB, worker_restart_limit_per_hour: o.WORKER_RESTART_LIMIT,
        delivered_job_ttl_ms: o.DELIVERED_JOB_TTL_MS,
      },
    };
  }
}

module.exports = { ResourceGuard };
