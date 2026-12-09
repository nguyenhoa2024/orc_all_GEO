'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildResult } = require('../src/normalizer');
const { Breaker } = require('../src/breaker');
const { BoundedQueue } = require('../src/queue');

const info = { width: 1170, height: 2532, orientation: 'portrait', format: 'png' };

test('12) toạ độ AI (ảnh thu nhỏ scale=0.5) quy đổi về pixel ảnh GỐC', () => {
  const r = buildResult({
    info, ocr: { items: [], image: { width: 1170, height: 2532 } },
    ai: { scale: 0.5, model: 'm', latency_ms: 1, data: {
      screen: { name: 'login', confidence: 0.9 },
      ui_elements: [{ type: 'button', text: 'Tiếp tục', x: 100, y: 600, width: 200, height: 50 }],
      errors: [], analysis: { status: 'ok', cause: '', evidence: [], recommendation: '' },
      suggested_action: { type: 'tap', reason: 'nút tiếp tục', x: 200, y: 625, text: '' } } },
  });
  assert.deepStrictEqual(r.ui.elements[0], { type: 'button', text: 'Tiếp tục', x: 200, y: 1200, width: 400, height: 100, source: 'ai' });
  assert.strictEqual(r.suggested_action.x, 400); assert.strictEqual(r.suggested_action.y, 1250);
  assert.strictEqual(r.analysis.cause, null);              // chuỗi rỗng → null, không bịa
  assert.strictEqual(r.screen.source, 'ai');
});

test('màn hình nhận từ template được ưu tiên hơn AI; confidence bị kẹp 0..1', () => {
  const r = buildResult({
    info, ocr: { items: [{ text: 'x', x: 1, y: 1, width: 1, height: 1, confidence: 1.7, engine: 'e' }] },
    screenMatch: { best: { name: 'home', confidence: 0.95 }, scores: [] },
    ai: { scale: 1, data: { screen: { name: 'other', confidence: 0.99 }, ui_elements: [], errors: [], analysis: { status: 'weird', cause: '', evidence: [], recommendation: '' }, suggested_action: { type: 'none', reason: '', x: -1, y: -1, text: '' } } },
  });
  assert.strictEqual(r.screen.name, 'home');
  assert.strictEqual(r.ocr.items[0].confidence, 1);
  assert.strictEqual(r.analysis.status, 'uncertain');      // trạng thái lạ → uncertain
  assert.strictEqual(r.suggested_action.x, undefined);
});

test('không AI, không lỗi → uncertain + none (không suy diễn)', () => {
  const r = buildResult({ info, ocr: { items: [{ text: 'Trang chủ', x: 0, y: 0, width: 1, height: 1, confidence: 0.9 }] } });
  assert.strictEqual(r.analysis.status, 'uncertain');
  assert.deepStrictEqual(r.suggested_action, { type: 'none', reason: 'Insufficient evidence' });
  assert.strictEqual(r.errors.length, 0);
});

test('chữ báo lỗi đa ngôn ngữ trong OCR → errors có bằng chứng', () => {
  for (const t of ['Mật khẩu không đúng, vui lòng thử lại', '오류: 비밀번호', '错误：密码不正确', 'Ошибка: неверный пароль', 'Something went wrong']) {
    const r = buildResult({ info, ocr: { items: [{ text: t, x: 0, y: 0, width: 1, height: 1, confidence: 0.9 }] } });
    assert.strictEqual(r.errors.length, 1, t);
    assert.strictEqual(r.errors[0].evidence, t);
    assert.strictEqual(r.analysis.status, 'error');
  }
});

test('breaker: closed → open sau N lỗi → half-open cho 1 request thử', async () => {
  const b = new Breaker({ fails: 2, cooldownMs: 50 });
  assert.ok(b.allow()); b.failure(); assert.ok(b.allow()); b.failure();
  assert.strictEqual(b.state, 'open'); assert.ok(!b.allow());
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(b.allow()); assert.ok(!b.allow());              // chỉ 1 request thử
  b.success(); assert.strictEqual(b.state, 'closed');
});

test('queue: concurrency + giới hạn pending + timeout chờ', async () => {
  const q = new BoundedQueue({ name: 't', concurrency: 1, maxPending: 1, waitMs: 100 });
  const slow = () => new Promise((r) => setTimeout(() => r('ok'), 300));
  const a = q.push(slow);
  const b = q.push(slow);                                    // chờ
  await assert.rejects(q.push(slow), (e) => e.code === 'VISION_QUEUE_FULL');
  await assert.rejects(b, (e) => e.code === 'VISION_QUEUE_TIMEOUT');
  assert.strictEqual(await a, 'ok');
});
