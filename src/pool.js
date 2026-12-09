'use strict';
// Pool tiến trình Python THƯỜNG TRÚ (không spawn mỗi request). Giao tiếp JSON-lines qua stdin/stdout.
// - Mỗi worker xử lý `perWorker` request cùng lúc (OCR = 1, AI = nhiều vì là I/O).
// - Quá timeout → kill worker đó và khởi động lại (model nạp lại), request trả lỗi timeout.
// - Worker chết → tự khởi động lại với backoff; request đang chạy trên nó bị reject.
const { spawn } = require('child_process');
const os = require('os');
const readline = require('readline');
const { E } = require('./errors');

class PythonWorker {
  constructor(pool, idx) {
    this.pool = pool; this.idx = idx;
    this.inflight = new Map();   // id → { resolve, reject, timer }
    this.ready = false; this.dead = false; this.restarts = 0;
    this.start();
  }

  start() {
    const { python, script, env, args } = this.pool.opts;
    this.ready = false; this.dead = false;
    this.startedAt = Date.now();
    this.proc = spawn(python, ['-u', script, ...(args || [])], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', ...env },
    });
    // Ưu tiên CPU thấp: Python tự đặt cho chính nó (xem lower_priority()); ở đây đặt thêm cho launcher.
    if (this.pool.opts.lowPriority) { try { os.setPriority(this.proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch (_) {} }
    const rl = readline.createInterface({ input: this.proc.stdout });
    rl.on('line', (line) => this.onLine(line));
    this.proc.stderr.on('data', (d) => {
      const s = d.toString().trim();
      if (s) this.pool.log(`[${this.pool.opts.name}#${this.idx}] ${s.slice(0, 500)}`);
    });
    this.proc.on('exit', (code) => this.onExit(code));
    this.proc.stdin.on('error', () => {});
  }

  onLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch (_) { return; }
    if (msg.type === 'ready') { this.ready = true; this.info = msg; this.pool._kick(); return; }
    const p = this.inflight.get(msg.id);
    if (!p) return;
    this.inflight.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.result);
    else {
      const f = this.pool.opts.errorFactory;
      p.reject(f ? f(msg) : Object.assign(E.OCR_FAILED(msg.error || 'Worker lỗi'), { workerCode: msg.code }));
    }
    this.pool._kick();
  }

  onExit(code) {
    this.dead = true; this.ready = false;
    for (const [, p] of this.inflight) { clearTimeout(p.timer); p.reject(E.OCR_FAILED(`Worker thoát (code ${code})`)); }
    this.inflight.clear();
    if (this.pool.closing) return;
    const alive = Date.now() - this.startedAt;
    this.restarts = alive > 60_000 ? 0 : this.restarts + 1;
    const delay = Math.min(30_000, 500 * 2 ** Math.min(this.restarts, 6));
    this.pool.log(`[${this.pool.opts.name}#${this.idx}] thoát code=${code}, khởi động lại sau ${delay}ms`);
    this.pool.stats.restarts++;
    setTimeout(() => { if (!this.pool.closing) this.start(); }, delay).unref();
  }

  send(cmd, payload, timeoutMs) {
    const id = ++this.pool.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.inflight.delete(id);
        this.pool.stats.timeouts++;
        reject(this.pool.opts.timeoutError ? this.pool.opts.timeoutError() : E.OCR_TIMEOUT());
        // treo → kill CẢ CÂY tiến trình để giải phóng CPU/RAM; onExit sẽ khởi động lại
        this.killTree();
      }, timeoutMs);
      this.inflight.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify({ id, cmd, ...payload }) + '\n');
    });
  }

  // Windows: python.exe của venv là launcher sinh thêm 1 process con → phải kill cả cây (/T)
  killTree() {
    const pid = this.proc && this.proc.pid;
    if (!pid) return;
    if (process.platform === 'win32') {
      try { spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {}); } catch (_) {}
    } else { try { this.proc.kill('SIGKILL'); } catch (_) {} }
  }

  get free() { return this.ready && !this.dead && this.inflight.size < this.pool.opts.perWorker; }
}

class PythonPool {
  constructor(opts) {
    this.opts = { perWorker: 1, timeoutMs: 20_000, log: console.error, ...opts };
    this.seq = 0; this.closing = false;
    this.waiters = [];
    this.stats = { calls: 0, timeouts: 0, restarts: 0 };
    this.workers = Array.from({ length: opts.size }, (_, i) => new PythonWorker(this, i));
  }
  log(s) { this.opts.log(s); }

  _kick() {
    while (this.waiters.length) {
      const w = this.workers.find(x => x.free);
      if (!w) return;
      this.waiters.shift()(w);
    }
  }
  _acquire() {
    const w = this.workers.find(x => x.free);
    if (w) return Promise.resolve(w);
    return new Promise((res) => this.waiters.push(res));
  }

  async call(cmd, payload = {}, timeoutMs = this.opts.timeoutMs) {
    this.stats.calls++;
    const w = await this._acquire();
    return w.send(cmd, payload, timeoutMs);
  }

  readyCount() { return this.workers.filter(w => w.ready && !w.dead).length; }
  snapshot() {
    return {
      name: this.opts.name, size: this.workers.length, ready: this.readyCount(),
      busy: this.workers.reduce((a, w) => a + w.inflight.size, 0), waiting: this.waiters.length,
      pids: this.workers.map(w => w.proc && w.proc.pid), info: (this.workers.find(w => w.info) || {}).info || null, ...this.stats,
    };
  }
  close() { this.closing = true; for (const w of this.workers) { try { w.proc.stdin.end(); } catch (_) {} w.killTree(); } }
}

module.exports = { PythonPool };
