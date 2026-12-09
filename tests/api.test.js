'use strict';
// Test tích hợp API (server thật, OCR/AI mock) — phủ danh sách test bắt buộc §9 của tài liệu quy trình.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { startServer, makePNG, fakeHugePNGHeader, sleep, ROOT } = require('./helpers');

const FX = path.join(ROOT, 'bench', 'fixtures');
const png = makePNG(120, 80, (x, y) => (x < 60 ? [255, 0, 0] : [0, 0, 255]));

test('API chính', async (t) => {
  const S = await startServer();
  t.after(() => S.stop());
  const post = (p, body, headers = {}) => S.api(p, { method: 'POST', body, headers: { 'Content-Type': 'application/octet-stream', ...headers } });

  await t.test('health công khai không lộ chi tiết; có key mới thấy', async () => {
    const pub = await (await fetch(S.base + '/api/v1/vision/health')).json();
    assert.deepStrictEqual(Object.keys(pub).sort(), ['status', 'success']);
    const full = await (await S.api('/health')).json();
    assert.ok(full.ocr && full.ai);
  });

  await t.test('3) thiếu/sai API key → 401', async () => {
    const r1 = await fetch(S.base + '/api/v1/vision/analyze', { method: 'POST', body: png });
    assert.strictEqual(r1.status, 401);
    const r2 = await fetch(S.base + '/api/v1/vision/analyze', { method: 'POST', body: png, headers: { 'X-Vision-Key': 'sai' } });
    assert.strictEqual(r2.status, 401);
    assert.strictEqual((await r2.json()).error.code, 'VISION_UNAUTHORIZED');
  });

  await t.test('1) PNG/JPEG hợp lệ → job completed, schema chuẩn', async () => {
    for (const f of ['login_vi.png', 'login_vi.jpg']) {
      const r = await post('/analyze?device_id=dev-a&mode=ocr&wait=10000', fs.readFileSync(path.join(FX, f)));
      const j = await r.json();
      assert.strictEqual(r.status, 200, JSON.stringify(j));
      assert.strictEqual(j.status, 'completed');
      const res = j.result;
      for (const k of ['screen', 'image', 'ocr', 'ui', 'errors', 'analysis', 'suggested_action']) assert.ok(k in res, 'thiếu ' + k);
      assert.strictEqual(res.image.width, 1170); assert.strictEqual(res.image.height, 2532);
      assert.strictEqual(res.image.orientation, 'portrait');
      assert.ok(res.ocr.items[0].confidence >= 0 && res.ocr.items[0].confidence <= 1);
    }
  });

  await t.test('1b) WEBP được nhận diện bằng signature', async () => {
    // WEBP lossless 1x1 tối thiểu
    const webp = Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==', 'base64');
    const r = await post('/analyze?device_id=dev-a&mode=ocr&wait=10000', webp);
    const j = await r.json();
    assert.strictEqual(j.status, 'completed', JSON.stringify(j));
    assert.strictEqual(j.result.image.format, 'webp');
  });

  await t.test('2) file hỏng / MIME giả / dimensions vượt giới hạn', async () => {
    const r1 = await post('/analyze', Buffer.from('<?php echo 1; ?> not an image at all........'), { 'Content-Type': 'image/png' });
    assert.strictEqual(r1.status, 415);
    assert.strictEqual((await r1.json()).error.code, 'VISION_UNSUPPORTED_MEDIA');
    const r2 = await post('/analyze', fakeHugePNGHeader(60000, 60000));
    assert.strictEqual(r2.status, 413);
    assert.strictEqual((await r2.json()).error.code, 'VISION_IMAGE_DIMENSIONS');
    const corrupt = Buffer.concat([png.subarray(0, 40), Buffer.alloc(200, 7)]);
    const r3 = await post('/ocr', corrupt);
    assert.strictEqual(r3.status, 422);
    assert.strictEqual((await r3.json()).error.code, 'VISION_IMAGE_CORRUPT');
  });

  await t.test('11) hai thiết bị không đọc nhầm job của nhau', async () => {
    const j = await (await post('/analyze?device_id=dev-a&mode=ocr', png)).json();
    assert.ok(j.job_id);
    const own = await S.api(`/jobs/${j.job_id}?device_id=dev-a&wait=5000`);
    assert.strictEqual(own.status, 200);
    const other = await S.api(`/jobs/${j.job_id}?device_id=dev-b`);
    assert.strictEqual(other.status, 404);
    const noDev = await S.api(`/jobs/${j.job_id}`);
    assert.strictEqual(noDev.status, 404);
  });

  await t.test('12) ROI: toạ độ trả về theo ảnh GỐC (cộng offset vùng cắt)', async () => {
    const j = await (await post('/analyze?device_id=dev-a&mode=ocr&wait=5000&roi=' + encodeURIComponent('[40,30,110,70]'), png)).json();
    const it = j.result.ocr.items[0];
    assert.strictEqual(it.x, 40 + 10); assert.strictEqual(it.y, 30 + 20);   // mock trả (10,20) trong vùng cắt
    assert.strictEqual(j.result.image.width, 120);
  });

  await t.test('9) cleanup file tạm sau success', async () => {
    await sleep(200);
    assert.deepStrictEqual(S.tmpFiles(), []);
  });

  await t.test('màu XXTouch: points / is / find / dominant', async () => {
    const pts = await (await post('/color/points?points=' + encodeURIComponent('[[10,10],[100,10],[500,500]]'), png)).json();
    assert.strictEqual(pts.points[0].hex, '0xff0000');
    assert.strictEqual(pts.points[1].hex, '0x0000ff');
    assert.strictEqual(pts.points[2].error, 'OUT_OF_BOUNDS');
    const is = await (await post('/color/is?similarity=95&spec=' + encodeURIComponent('[[10,10,"0xff0000"],[100,10,"0x0000ff"]]'), png)).json();
    assert.strictEqual(is.match, true);
    const isNo = await (await post('/color/is?similarity=95&spec=' + encodeURIComponent('[[10,10,"0x00ff00"]]'), png)).json();
    assert.strictEqual(isNo.match, false);
    // tìm điểm đỏ mà bên phải 1px vẫn đỏ, cách +2px là xanh → chỉ khớp tại x=58 (biên)
    const fc = await (await post('/color/find?similarity=95&spec=' + encodeURIComponent('[[0,0,"0xff0000"],[1,0,"0xff0000"],[2,0,"0x0000ff"]]'), png)).json();
    assert.strictEqual(fc.found, true); assert.strictEqual(fc.x, 58);
    const dom = await (await post('/color/dominant?k=2', png)).json();
    assert.strictEqual(dom.colors.length, 2);
    assert.ok(Math.abs(dom.colors[0].ratio - 0.5) < 0.01);
  });

  await t.test('compare 2 ảnh (multipart image + image_b)', async () => {
    const b = makePNG(120, 80, (x, y) => (x < 60 ? [255, 0, 0] : (y < 40 ? [0, 0, 255] : [0, 255, 0])));
    const fd = new FormData();
    fd.append('image', new Blob([png]), 'a.png'); fd.append('image_b', new Blob([b]), 'b.png');
    const j = await (await S.api('/compare', { method: 'POST', body: fd })).json();
    assert.ok(Math.abs(j.changed_ratio - 0.25) < 0.01, JSON.stringify(j));
    assert.deepStrictEqual(j.changed_box, { x: 60, y: 40, width: 60, height: 40 });
  });

  await t.test('màn hình mẫu: đăng ký → nhận diện qua /analyze', async () => {
    const fd = new FormData();
    fd.append('image', new Blob([fs.readFileSync(path.join(FX, 'login_vi.png'))]), 'x.png'); fd.append('name', 'login_vi');
    const reg = await (await S.api('/screens', { method: 'POST', body: fd })).json();
    assert.ok(reg.success && reg.screen.points.length >= 6, JSON.stringify(reg));
    assert.match(reg.lua, /^\{\n\s+\{\d+, \d+, 0x[0-9a-f]{6}\}/);
    const j = await (await post('/analyze?device_id=dev-a&mode=ocr&wait=8000', fs.readFileSync(path.join(FX, 'login_vi.png')))).json();
    assert.strictEqual(j.result.screen.name, 'login_vi');
    assert.strictEqual(j.result.screen.source, 'template');
    const j2 = await (await post('/analyze?device_id=dev-a&mode=ocr&wait=8000', fs.readFileSync(path.join(FX, 'home_vi.jpg')))).json();
    assert.strictEqual(j2.result.screen.name, 'unknown');
    // chống prototype pollution qua tên
    const bad = new FormData(); bad.append('image', new Blob([png]), 'x.png'); bad.append('name', '__proto__');
    assert.strictEqual((await S.api('/screens', { method: 'POST', body: bad })).status, 400);
  });

  await t.test('AI mock: mode=deep dùng AI, phát hiện chữ lỗi từ OCR làm bằng chứng', async () => {
    const S2 = await startServer({ VISION_OCR_MOCK_TEXT: 'Đã xảy ra lỗi, thử lại' });
    try {
      const r = await S2.api('/analyze?device_id=d&mode=deep&wait=8000', { method: 'POST', body: png });
      const j = await r.json();
      assert.strictEqual(j.result.ai.used, true);
      assert.strictEqual(j.result.analysis.status, 'error');
      assert.ok(j.result.errors.some((e) => e.source === 'ocr'));
      const r2 = await S2.api('/analyze?device_id=d&mode=ocr&wait=8000', { method: 'POST', body: png });
      assert.strictEqual((await r2.json()).result.ai.used, false);
    } finally { await S2.stop(); }
  });
});

test('4) Queue đầy → VISION_QUEUE_FULL + retry hint', async (t) => {
  const S = await startServer({ VISION_OCR_MOCK_DELAY_MS: '1500', VISION_QUEUE_MAX: '1' });
  t.after(() => S.stop());
  const send = () => S.api('/ocr', { method: 'POST', body: png });
  const rs = await Promise.all([send(), send(), send(), send()]);
  const codes = rs.map((r) => r.status);
  assert.ok(codes.includes(503), 'phải có ít nhất 1 request bị từ chối: ' + codes);
  const rej = rs.find((r) => r.status === 503);
  const j = await rej.json();
  assert.strictEqual(j.error.code, 'VISION_QUEUE_FULL');
  assert.ok(j.error.retry_after_ms > 0);
  assert.ok(rej.headers.get('retry-after'));
  await sleep(4000);
  assert.deepStrictEqual(S.tmpFiles(), [], 'file tạm của request bị từ chối phải được xoá');
});

test('5) OCR timeout → worker bị kill & tự khởi động lại', async (t) => {
  const S = await startServer({ VISION_OCR_MOCK_DELAY_MS: '3000', VISION_OCR_TIMEOUT_MS: '800' });
  t.after(() => S.stop());
  const r = await S.api('/ocr', { method: 'POST', body: png });
  assert.strictEqual(r.status, 504);
  assert.strictEqual((await r.json()).error.code, 'VISION_OCR_TIMEOUT');
  // worker khởi động lại
  let ready = 0;
  for (let i = 0; i < 40 && !ready; i++) { await sleep(500); ready = (await (await S.api('/health')).json()).ocr.ready_workers; }
  assert.strictEqual(ready, 1);
});

test('6+7) AI 500 liên tiếp → circuit breaker mở → fallback OCR-only', async (t) => {
  const S = await startServer({ VISION_AI_MOCK_MODE: '500', VISION_AI_BREAKER_FAILS: '2', VISION_AI_BREAKER_COOLDOWN_MS: '60000' });
  t.after(() => S.stop());
  const one = async () => (await (await S.api('/analyze?device_id=d&mode=ai&wait=8000', { method: 'POST', body: png })).json()).result;
  const a = await one();
  assert.strictEqual(a.ai.used, false);
  assert.strictEqual(a.ai.skipped_reason, 'AI_PROVIDER_500');
  assert.ok(a.ocr.items.length, 'OCR vẫn phải có kết quả');
  await one();
  const c = await one();
  assert.strictEqual(c.ai.skipped_reason, 'AI_CIRCUIT_OPEN');
  const st = await (await S.api('/stats')).json();
  assert.strictEqual(st.breaker.state, 'open');
});

test('6b) AI 429 & timeout được báo là không khả dụng, OCR vẫn trả', async (t) => {
  for (const mode of ['429', 'timeout']) {
    const S = await startServer({ VISION_AI_MOCK_MODE: mode });
    try {
      const j = await (await S.api('/analyze?device_id=d&mode=ai&wait=8000', { method: 'POST', body: png })).json();
      assert.strictEqual(j.status, 'completed');
      assert.strictEqual(j.result.ai.used, false);
      assert.ok(j.result.warnings.some((w) => w.code === 'VISION_AI_UNAVAILABLE'));
    } finally { await S.stop(); }
  }
});

test('8+9) client ngắt kết nối giữa upload → không rò file tạm', async (t) => {
  const S = await startServer();
  t.after(() => S.stop());
  const http = require('http');
  const u = new URL(S.base);
  await new Promise((resolve) => {
    const req = http.request({ host: u.hostname, port: u.port, path: '/api/v1/vision/analyze', method: 'POST',
      headers: { 'X-Vision-Key': S.key, 'Content-Type': 'image/png', 'Content-Length': 5_000_000 } });
    req.on('error', () => resolve());
    req.write(png);
    setTimeout(() => { req.destroy(); resolve(); }, 300);
  });
  await sleep(800);
  assert.deepStrictEqual(S.tmpFiles(), []);
});

test('10) job hết TTL → expired', async (t) => {
  const S = await startServer({ VISION_JOB_TTL_MS: '800' });
  t.after(() => S.stop());
  const j = await (await S.api('/analyze?device_id=d&mode=ocr&wait=5000', { method: 'POST', body: png })).json();
  assert.strictEqual(j.status, 'completed');
  await sleep(1200);
  const g = await (await S.api(`/jobs/${j.job_id}?device_id=d`)).json();
  assert.strictEqual(g.status, 'expired');
  assert.strictEqual(g.error.code, 'VISION_JOB_EXPIRED');
});

test('upload quá dung lượng → 413', async (t) => {
  const S = await startServer({ VISION_MAX_UPLOAD_BYTES: '20000' });
  t.after(() => S.stop());
  const big = makePNG(300, 300, (x, y) => [(x * 7) & 255, (y * 13) & 255, (x * y) & 255]);
  const r = await S.api('/analyze', { method: 'POST', body: big });
  assert.strictEqual(r.status, 413);
});

test('14) nhiều job liên tục: không rò bộ nhớ job/temp, queue về 0', async (t) => {
  // mọi request đều từ 127.0.0.1 → nới rate limit theo IP (thực tế mỗi iPhone có IP LAN riêng)
  const S = await startServer({ VISION_OCR_WORKERS: '2', VISION_RATE_PER_SEC: '1000', VISION_RATE_BURST: '1000' });
  t.after(() => S.stop());
  const N = 120;
  let ok = 0;
  for (let i = 0; i < N; i += 10) {
    const rs = await Promise.all(Array.from({ length: 10 }, (_, k) => S.api(`/analyze?device_id=d${k}&mode=ocr&wait=10000`, { method: 'POST', body: png })));
    for (const r of rs) if ((await r.json()).status === 'completed') ok++;
  }
  assert.strictEqual(ok, N);
  const st = await (await S.api('/stats')).json();
  assert.strictEqual(st.queues.ocr.pending, 0);
  assert.strictEqual(st.queues.ocr.active, 0);
  await sleep(200);
  assert.deepStrictEqual(S.tmpFiles(), []);      // metrics.tmp được lấy mẫu 5s/lần → kiểm trực tiếp trên đĩa
});
