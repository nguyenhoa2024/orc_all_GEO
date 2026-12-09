'use strict';
// Bounded queue: giới hạn số việc chạy song song + số việc chờ + thời gian chờ tối đa.
// Đầy → ném VISION_QUEUE_FULL ngay (backpressure), không nhận vô hạn.
const { E } = require('./errors');

class BoundedQueue {
  constructor({ name, concurrency, maxPending, waitMs }) {
    Object.assign(this, { name, concurrency, maxPending, waitMs });
    this.active = 0;
    this.pending = [];        // { run, resolve, reject, timer, enq }
    this.stats = { accepted: 0, rejected: 0, timedOut: 0, completed: 0, failed: 0 };
  }

  get depth() { return this.pending.length; }

  /** Ước lượng thời gian nên chờ trước khi thử lại (ms). */
  retryHint() { return Math.min(10_000, 250 + Math.ceil(this.pending.length / Math.max(1, this.concurrency)) * 300); }

  push(run, { signal } = {}) {
    // Bộ canh tài nguyên (tuỳ chọn, gắn từ server.js): RAM/ổ đĩa nguy hiểm → không nhận việc mới
    if (this.guard && this.guard.blocked()) { this.stats.rejected++; return Promise.reject(E.QUEUE_FULL(5000)); }
    if (this.pending.length >= this.maxPending) { this.stats.rejected++; return Promise.reject(E.QUEUE_FULL(this.retryHint())); }
    this.stats.accepted++;
    return new Promise((resolve, reject) => {
      const item = { run, resolve, reject, enq: Date.now(), timer: null };
      item.timer = setTimeout(() => {
        const i = this.pending.indexOf(item);
        if (i !== -1) { this.pending.splice(i, 1); this.stats.timedOut++; reject(E.QUEUE_TIMEOUT()); }
      }, this.waitMs);
      item.timer.unref();
      if (signal) signal.addEventListener('abort', () => {
        const i = this.pending.indexOf(item);
        if (i !== -1) { this.pending.splice(i, 1); clearTimeout(item.timer); reject(E.UPLOAD_ABORTED('Đã huỷ')); }
      }, { once: true });
      this.pending.push(item);
      this._drain();
    });
  }

  _drain() {
    while (this.active < this.concurrency && this.pending.length) {
      const item = this.pending.shift();
      clearTimeout(item.timer);
      this.active++;
      Promise.resolve().then(item.run).then(
        (v) => { this.stats.completed++; item.resolve(v); },
        (e) => { this.stats.failed++; item.reject(e); },
      ).finally(() => { this.active--; this._drain(); });
    }
  }

  snapshot() { return { name: this.name, active: this.active, pending: this.pending.length, concurrency: this.concurrency, max_pending: this.maxPending, ...this.stats }; }
}

module.exports = { BoundedQueue };
