'use strict';
// Điều phối nghiệp vụ: OCR (CPU, pool Python) + nhận diện màn hình + AI Cloud (I/O, có breaker) → kết quả chuẩn.
const path = require('path');
const C = require('./config');
const { E, VisionError } = require('./errors');
const { PythonPool } = require('./pool');
const { BoundedQueue } = require('./queue');
const { Breaker } = require('./breaker');
const { JobStore, ResultCache } = require('./store');
const { ScreenStore } = require('./screens');
const { buildResult } = require('./normalizer');
const { safeUnlink } = require('./multipart');
const metrics = require('./metrics');

const PY_DIR = path.join(C.ROOT, 'python');
const LANG_RE = /^[a-z]{2,12}(?:[-_][a-z0-9]{2,8})?$/i;
const MODES = new Set(['ocr', 'auto', 'ai', 'deep']);

class VisionService {
  constructor(log = console.error) {
    this.log = log;
    const env = {
      VISION_OCR_THREADS: String(C.OCR_THREADS_PER_WORKER), VISION_OCR_ENGINE: C.OCR_ENGINE,
    };
    this.ocrPool = new PythonPool({
      name: 'ocr', size: C.OCR_WORKERS, perWorker: 1, python: C.PYTHON, script: path.join(PY_DIR, 'ocr_worker.py'),
      env, timeoutMs: C.OCR_TIMEOUT_MS, lowPriority: C.LOW_PRIORITY, log,
    });
    this.ocrQueue = new BoundedQueue({ name: 'ocr', concurrency: C.OCR_WORKERS, maxPending: C.QUEUE_MAX_PENDING, waitMs: C.QUEUE_WAIT_MS });
    this.aiEnabled = C.AI_PROVIDER !== 'off';
    if (this.aiEnabled) {
      this.aiPool = new PythonPool({
        name: 'ai', size: 1, perWorker: C.AI_CONCURRENCY, python: C.PYTHON, script: path.join(PY_DIR, 'ai_worker.py'),
        env: {
          VISION_AI_PROVIDER: C.AI_PROVIDER, VISION_AI_MODEL: C.AI_MODEL, VISION_AI_EFFORT: C.AI_EFFORT,
          VISION_AI_CONCURRENCY: String(C.AI_CONCURRENCY), VISION_AI_TIMEOUT_MS: String(C.AI_TIMEOUT_MS), VISION_AI_MAX_SIDE: String(C.AI_MAX_SIDE),
        },
        timeoutMs: C.AI_TIMEOUT_MS * 3 + 5000, log,
        timeoutError: () => Object.assign(E.AI_UNAVAILABLE('AI quá thời gian'), { aiCode: 'AI_TIMEOUT', transient: true }),
        errorFactory: (m) => Object.assign(E.AI_UNAVAILABLE(m.error || 'AI lỗi'), { aiCode: m.code, transient: !!m.transient }),
      });
      this.aiQueue = new BoundedQueue({ name: 'ai', concurrency: C.AI_CONCURRENCY, maxPending: C.QUEUE_MAX_PENDING, waitMs: C.AI_TIMEOUT_MS });
    }
    this.breaker = new Breaker({ fails: C.AI_BREAKER_FAILS, cooldownMs: C.AI_BREAKER_COOLDOWN_MS });
    this.jobs = new JobStore({ ttlMs: C.JOB_TTL_MS, max: C.JOB_MAX });
    this.cache = new ResultCache({ ttlMs: C.CACHE_TTL_MS, maxEntries: C.CACHE_MAX_ENTRIES, maxBytes: C.CACHE_MAX_BYTES });
    this.screens = new ScreenStore(path.join(C.STORAGE, 'screens.json'));
    this.onJob = null;   // (type, job, summary) → Hub phát event vision.job.* (không cần UI polling /jobs)
  }

  _emit(type, job, extra = {}) {
    if (!this.onJob) return;
    const r = job.result;
    const summary = {
      job_id: job.id, status: job.status, mode: job.meta && job.meta.mode, task_id: job.meta && job.meta.task_id,
      device_id: job.meta && job.meta.device_id, owner: job.owner, created_at: job.created_at, updated_at: job.updated_at,
      ms: r && r.timing ? r.timing.total_ms : null, cached: !!(r && r.cached),
      screen: r ? r.screen.name : null, items: r ? r.ocr.items.length : null, errors: r ? r.errors.length : null,
      analysis: r ? r.analysis.status : null, error: job.error ? job.error.code : null, ...extra,
    };
    try { this.onJob(type, job, summary); } catch (_) {}
  }

  // ── tham số ───────────────────────────────────────────────────────────────
  static parseMeta(fields, query) {
    const g = (k) => (fields[k] !== undefined ? fields[k] : query.get(k)) ?? undefined;
    const mode = String(g('mode') || 'auto').toLowerCase();
    if (!MODES.has(mode)) throw E.BAD_REQUEST('mode phải là ocr | auto | ai | deep');
    const language = String(g('language') || C.OCR_DEFAULT_LANG).toLowerCase();
    if (!LANG_RE.test(language)) throw E.BAD_REQUEST('language không hợp lệ');
    const parseJSONArr = (k, n) => {
      const v = g(k); if (v === undefined || v === '') return null;
      let a; try { a = typeof v === 'string' ? JSON.parse(v) : v; } catch (_) { throw E.BAD_REQUEST(`${k} phải là JSON`); }
      if (!Array.isArray(a) || (n && a.length !== n) || !a.every((x) => Number.isFinite(+x))) throw E.BAD_REQUEST(`${k} phải là mảng ${n || ''} số`);
      return a.map(Number);
    };
    const str = (k, max) => { const v = g(k); return v === undefined ? null : String(v).slice(0, max); };
    return {
      mode, language,
      roi: parseJSONArr('roi', 4),
      device_id: str('device_id', 64), task_id: str('task_id', 128), expected_screen: str('expected_screen', 64),
      question: str('question', 500),
    };
  }
  static owner(meta, ip) {
    const d = meta.device_id && /^[\w\-.:]{1,64}$/.test(meta.device_id) ? meta.device_id : null;
    return d ? 'dev:' + d : 'ip:' + ip;
  }

  // ── /analyze: tạo job, trả ngay ──────────────────────────────────────────
  createJob(file, info, meta, owner) {
    const ck = this.cache.key([owner, file.sha1, meta.mode, meta.language, JSON.stringify(meta.roi), meta.expected_screen || '', meta.question || '']);
    const job = this.jobs.create(owner, { mode: meta.mode, task_id: meta.task_id, device_id: meta.device_id });
    this._emit('vision.job.created', job);
    const hit = this.cache.get(ck);
    if (hit) {
      safeUnlink(file.path);
      metrics.inc('cache_hit');
      this.jobs.update(job, { status: 'completed', result: { ...hit, cached: true } });
      this._emit('vision.job.completed', job);
      return job;
    }
    this._run(job, file, info, meta, ck).catch(() => {});
    return job;
  }

  async _run(job, file, info, meta, ck) {
    const t0 = Date.now();
    const timing = {};
    const warnings = [];
    try {
      const ocrStart = Date.now();
      const { ocr, screenMatch } = await this.ocrQueue.push(async () => {
        this.jobs.update(job, { status: 'processing' });
        this._emit('vision.job.updated', job);
        timing.queue_wait_ms = Date.now() - ocrStart;
        const o = await this.ocrPool.call('ocr', { path: file.path, roi: meta.roi, language: meta.language });
        let sm = null;
        const list = this.screens.list();
        if (list.length) sm = await this.ocrPool.call('match_screens', { path: file.path, screens: list }, 5000).catch(() => null);
        return { ocr: o, screenMatch: sm };
      });
      timing.ocr_ms = ocr.timing ? ocr.timing.total_ms : null;
      if (ocr.timing) timing.ocr_detail = ocr.timing;
      metrics.observe('ocr', Date.now() - ocrStart);

      // Có cần AI không?
      let ai = null, aiSkipped = null;
      const want = this._wantAI(meta, ocr, screenMatch);
      if (!want.need) aiSkipped = want.reason;
      else if (!this.aiEnabled) { aiSkipped = 'AI_DISABLED'; if (meta.mode !== 'auto') warnings.push({ code: 'VISION_AI_DISABLED', message: 'AI đang tắt, chỉ trả OCR' }); }
      else if (!this.breaker.allow()) { aiSkipped = 'AI_CIRCUIT_OPEN'; warnings.push({ code: 'VISION_AI_UNAVAILABLE', message: 'AI tạm ngắt do lỗi liên tiếp, chỉ trả OCR' }); }
      else {
        const aiStart = Date.now();
        try {
          ai = await this.aiQueue.push(() => this.aiPool.call('analyze', {
            path: file.path, ocr_items: ocr.items, expected_screen: meta.expected_screen, language: meta.language, question: meta.question,
          }));
          this.breaker.success();
          metrics.observe('ai', Date.now() - aiStart);
          timing.ai_ms = Date.now() - aiStart;
        } catch (e) {
          // Lỗi do chính ảnh/request (refusal, bad request) không phải lỗi provider → không tính vào breaker
          if (!['AI_REFUSED', 'AI_BAD_REQUEST'].includes(e.aiCode)) this.breaker.failure();
          metrics.inc('ai_error');
          aiSkipped = e.aiCode || e.code || 'AI_ERROR';
          warnings.push({ code: 'VISION_AI_UNAVAILABLE', message: e.message, provider_code: e.aiCode || null });
        }
      }
      timing.total_ms = Date.now() - t0;
      const result = buildResult({ info, ocr, screenMatch, ai, aiSkipped, warnings, timing });
      this.cache.set(ck, result);
      this.jobs.update(job, { status: 'completed', result });
      this._emit('vision.job.completed', job);
      metrics.observe('analyze', timing.total_ms);
      metrics.inc('jobs_completed');
    } catch (e) {
      const err = e instanceof VisionError ? e : E.INTERNAL();
      if (!(e instanceof VisionError)) this.log('[job] ' + (e && e.stack || e));
      this.jobs.update(job, { status: 'failed', error: { code: err.code, message: err.message, ...err.extra } });
      this._emit('vision.job.failed', job);
      metrics.inc('jobs_failed');
    } finally {
      safeUnlink(file.path);       // xoá ảnh tạm cho cả success/failure
    }
  }

  _wantAI(meta, ocr, sm) {
    if (meta.mode === 'ocr') return { need: false, reason: 'MODE_OCR' };
    if (meta.mode === 'ai' || meta.mode === 'deep') return { need: true };
    const items = ocr.items || [];
    if (!items.length) return { need: true };
    const mean = items.reduce((a, i) => a + (i.confidence || 0), 0) / items.length;
    if (mean < C.AI_LOW_CONF) return { need: true };
    if (meta.expected_screen && !(sm && sm.best && sm.best.name === meta.expected_screen && sm.best.confidence >= 0.85)) return { need: true };
    if (meta.question) return { need: true };
    return { need: false, reason: 'OCR_SUFFICIENT' };
  }

  // ── lệnh đồng bộ (OCR chẩn đoán, màu, so sánh) ───────────────────────────
  async sync(cmd, payload, kind, signal) {
    const t = Date.now();
    try {
      const r = await this.ocrQueue.push(() => this.ocrPool.call(cmd, payload), { signal });
      metrics.observe(kind, Date.now() - t);
      return r;
    } catch (e) {
      if (e.workerCode === 'IMAGE_CORRUPT') throw E.CORRUPT();
      if (e.workerCode === 'BAD_SPEC') throw E.BAD_REQUEST('spec màu không hợp lệ');
      throw e;
    }
  }

  health() {
    return {
      ocr: { ready_workers: this.ocrPool.readyCount(), workers: this.ocrPool.workers.length, engine: C.OCR_ENGINE },
      ai: { enabled: this.aiEnabled, provider: C.AI_PROVIDER, model: this.aiEnabled ? C.AI_MODEL : null, breaker: this.breaker.snapshot().state,
        ready: this.aiEnabled ? this.aiPool.readyCount() > 0 : false },
    };
  }
  stats() {
    return {
      ...this.health(),
      queues: { ocr: this.ocrQueue.snapshot(), ai: this.aiQueue ? this.aiQueue.snapshot() : null },
      pools: { ocr: this.ocrPool.snapshot(), ai: this.aiPool ? this.aiPool.snapshot() : null },
      breaker: this.breaker.snapshot(), jobs: this.jobs.snapshot(), cache: this.cache.snapshot(), screens: this.screens.list().length,
      metrics: metrics.snapshot(),
    };
  }
  close() { this.ocrPool.close(); if (this.aiPool) this.aiPool.close(); }
}

module.exports = { VisionService };
