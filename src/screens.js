'use strict';
// Kho "màn hình mẫu" (dấu vân màu) — dùng Map, KHÔNG dùng object thường làm bảng tra (chống prototype pollution).
const fs = require('fs');
const path = require('path');

const SAFE_NAME = /^[A-Za-z0-9_\-.]{1,64}$/;
const BAD = new Set(['__proto__', 'constructor', 'prototype']);
const SLEEP = new Int32Array(new SharedArrayBuffer(4));

class ScreenStore {
  constructor(file) {
    this.file = file;
    this.map = new Map();
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const s of Array.isArray(raw) ? raw : []) if (ScreenStore.validName(s.name)) this.map.set(s.name, s);
    } catch (_) {}
  }
  static validName(n) { return typeof n === 'string' && SAFE_NAME.test(n) && !BAD.has(n); }
  list() { return Array.from(this.map.values()); }
  get(n) { return this.map.get(n) || null; }
  set(s) { this.map.set(s.name, s); this._save(); }
  delete(n) { const ok = this.map.delete(n); if (ok) this._save(); return ok; }
  _save() {
    const tmp = this.file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.list(), null, 1));
    for (let i = 0; i < 6; i++) {
      try { fs.renameSync(tmp, this.file); return; } catch (e) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code) || i === 5) throw e;
        Atomics.wait(SLEEP, 0, 0, 10 * 2 ** i);   // chờ antivirus/indexer nhả file, không đốt CPU
      }
    }
  }
}

module.exports = { ScreenStore };
