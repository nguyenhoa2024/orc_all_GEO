'use strict';
// Device Hub: heartbeat, online/offline, chống trùng, sai thứ tự, lọc secret, screenshot, SSE replay/resync,
// phiên cookie + chống CSRF, file tĩnh gzip/ETag.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { startServer, makePNG, sleep } = require('./helpers');
const { redact } = require('../src/hub');

const png = makePNG(60, 40, () => [10, 20, 30]);

// Đọc SSE thô (không dùng EventSource) → kiểm soát Last-Event-ID và ngắt kết nối
function sse(S, { lastId, headers = {} } = {}) {
  const u = new URL(S.base);
  const events = []; let buf = ''; let req;
  const ready = new Promise((resolve, reject) => {
    req = http.get({ host: u.hostname, port: u.port, path: '/api/v1/vision/stream', headers: { 'X-Vision-Key': S.key, ...(lastId != null ? { 'Last-Event-ID': String(lastId) } : {}), ...headers } }, (res) => {
      if (res.statusCode !== 200) { reject(new Error('SSE status ' + res.statusCode)); return; }
      res.setEncoding('utf8');
      res.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = { event: 'message', data: '', id: null };
          for (const line of block.split('\n')) {
            if (line.startsWith('event: ')) ev.event = line.slice(7);
            else if (line.startsWith('data: ')) ev.data += line.slice(6);
            else if (line.startsWith('id: ')) ev.id = +line.slice(4);
          }
          if (ev.data) { try { ev.json = JSON.parse(ev.data); } catch (_) {} events.push(ev); }
        }
      });
      resolve(res);
    });
    req.on('error', () => {});
  });
  return { events, ready, close: () => req.destroy(), waitFor: async (pred, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { const e = events.find(pred); if (e) return e; await sleep(30); } throw new Error('Không nhận được event mong đợi'); } };
}

test('Device Hub', async (t) => {
  const S = await startServer({ VISION_HUB_OFFLINE_MS: '1500', VISION_HUB_EVENT_BUFFER: '50', VISION_RATE_PER_SEC: '1000', VISION_RATE_BURST: '1000' });
  t.after(() => S.stop());
  const post = (p, body) => S.api(p, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
  const hb = (seq, extra = {}) => post('/devices/heartbeat', { device_id: 'dev-01', boot_id: 'boot-a', sequence: seq, status: 'running', task: 'Đăng ký', name: 'iPhone 01', client_version: 't/1', ...extra });

  const live = sse(S); await live.ready;

  await t.test('heartbeat → device.online + device.heartbeat qua SSE', async () => {
    const r = await (await hb(1)).json();
    assert.strictEqual(r.success, true); assert.strictEqual(r.device.online, true); assert.strictEqual(r.offline_after_ms, 1500);
    const on = await live.waitFor((e) => e.event === 'device.online');
    assert.strictEqual(on.json.device_id, 'dev-01'); assert.strictEqual(on.json.schema_version, 1);
    assert.ok(on.json.event_id && on.json.received_at && on.id > 0);
    await live.waitFor((e) => e.event === 'device.heartbeat');
  });

  await t.test('heartbeat trùng / cũ hơn bị bỏ; boot_id mới reset sequence', async () => {
    const dup = await (await hb(1)).json(); assert.strictEqual(dup.duplicate, true);
    const old = await (await hb(0)).json(); assert.strictEqual(old.duplicate, true);
    const nb = await (await hb(1, { boot_id: 'boot-b' })).json(); assert.ok(!nb.duplicate, 'script chạy lại phải được nhận');
  });

  await t.test('event batch: trùng event_id bỏ, sai thứ tự được đánh dấu & KHÔNG ghi đè status mới hơn', async () => {
    await hb(10, { boot_id: 'boot-c', status: 'running' });
    const evs = [
      { event_id: 'boot-c-11', event_type: 'device.log', sequence: 11, payload: { level: 'info', message: 'password=abc123 token: EAAGxxxxxxxxxxxxxxxxxxxxxxxx xong' } },
      { event_id: 'boot-c-12', event_type: 'device.status', sequence: 12, payload: { status: 'error', task: 'Bị chặn' } },
      { event_id: 'boot-c-5', event_type: 'device.status', sequence: 5, payload: { status: 'idle' } },   // đến muộn
      { event_id: 'boot-c-11', event_type: 'device.log', sequence: 11, payload: { message: 'trùng' } },  // trùng trong lô
      { event_id: 'x', event_type: 'shell.exec', payload: {} },                                            // không được phép
    ];
    const r = await (await post('/devices/events', { device_id: 'dev-01', boot_id: 'boot-c', events: evs })).json();
    assert.strictEqual(r.accepted, 3); assert.strictEqual(r.duplicate, 1); assert.strictEqual(r.out_of_order, 1); assert.strictEqual(r.rejected.length, 1);
    const again = await (await post('/devices/events', { device_id: 'dev-01', boot_id: 'boot-c', events: evs.slice(0, 2) })).json();
    assert.strictEqual(again.accepted, 0); assert.strictEqual(again.duplicate, 2, 'gửi lại cả lô (retry) phải idempotent');
    const d = (await (await S.api('/devices/dev-01')).json()).device;
    assert.strictEqual(d.status, 'error', 'event cũ (seq 5) không được ghi đè trạng thái mới');
    assert.ok(!d.logs[0].message.includes('abc123') && !d.logs[0].message.includes('EAAG'), 'secret phải bị ẩn: ' + d.logs[0].message);
    const ooo = await live.waitFor((e) => e.json && e.json.event_id === 'boot-c-5');
    assert.strictEqual(ooo.json.out_of_order, true);
  });

  await t.test('heartbeat gửi TRƯỚC lô event đã xếp hàng (seq lớn hơn) → event KHÔNG bị coi là sai thứ tự', async () => {
    await hb(4, { boot_id: 'boot-q', status: 'running' });
    const evs = [1, 2, 3].map((s) => ({ event_id: 'boot-q-' + s, event_type: 'device.log', sequence: s, payload: { message: 'xếp hàng ' + s } }));
    const r = await (await post('/devices/events', { device_id: 'dev-01', boot_id: 'boot-q', events: evs })).json();
    assert.strictEqual(r.accepted, 3); assert.strictEqual(r.out_of_order, 0);
  });

  await t.test('thiết bị im lặng quá ngưỡng → device.offline', async () => {
    const off = await live.waitFor((e) => e.event === 'device.offline' && e.json.device_id === 'dev-01', 9000);
    assert.ok(off.json.payload.silent_ms >= 1500);
    const sum = (await (await S.api('/devices')).json()).summary;
    assert.strictEqual(sum.online, 0);
  });

  await t.test('screenshot: lưu theo thiết bị, giữ tối đa 3 ảnh, tải qua URL có xác thực', async () => {
    await hb(100, { boot_id: 'boot-d' });
    let last;
    for (let i = 0; i < 4; i++) last = await (await S.api('/devices/dev-01/screenshot', { method: 'POST', body: png, headers: { 'Content-Type': 'image/png' } })).json();
    assert.strictEqual(last.success, true, JSON.stringify(last));
    const d = (await (await S.api('/devices/dev-01')).json()).device;
    assert.strictEqual(d.screenshots.length, 3);
    const img = await fetch(S.base + last.screenshot.url, { headers: { 'X-Vision-Key': S.key } });
    assert.strictEqual(img.status, 200); assert.strictEqual(img.headers.get('content-type'), 'image/png');
    assert.ok(Buffer.from(await img.arrayBuffer()).equals(png));
    assert.strictEqual((await fetch(S.base + last.screenshot.url)).status, 401, 'không có key/cookie → 401');
    const unknown = await S.api('/devices/khong-ton-tai/screenshot', { method: 'POST', body: png });
    assert.strictEqual(unknown.status, 400);
    const ev = await live.waitFor((e) => e.event === 'device.screenshot.available');
    assert.ok(!ev.data.includes('base64'), 'không đẩy ảnh qua SSE');
  });

  await t.test('screenshot ?analyze=1 → job Vision gắn thiết bị, phát vision.job.* realtime', async () => {
    const r = await (await S.api('/devices/dev-01/screenshot?analyze=1&mode=ocr', { method: 'POST', body: png, headers: { 'Content-Type': 'image/png' } })).json();
    assert.ok(r.job_id);
    const done = await live.waitFor((e) => e.event === 'vision.job.completed' && e.json.payload.job_id === r.job_id, 8000);
    assert.strictEqual(done.json.device_id, 'dev-01');
    assert.ok(live.events.some((e) => e.event === 'vision.job.created' && e.json.payload.job_id === r.job_id));
  });

  await t.test('SSE: reconnect với Last-Event-ID → chỉ nhận event bị lỡ, đúng thứ tự, không trùng', async () => {
    const lastSeen = Math.max(...live.events.filter((e) => e.id).map((e) => e.id));
    live.close();
    await hb(200, { boot_id: 'boot-e' });
    await post('/devices/events', { device_id: 'dev-01', boot_id: 'boot-e', events: [{ event_id: 'boot-e-201', event_type: 'device.log', sequence: 201, payload: { message: 'lỡ khi mất mạng' } }] });
    const re = sse(S, { lastId: lastSeen }); await re.ready;
    await re.waitFor((e) => e.json && e.json.event_id === 'boot-e-201');
    const ids = re.events.filter((e) => e.id).map((e) => e.id);
    assert.ok(ids.every((id) => id > lastSeen), 'không gửi lại event đã có');
    assert.deepStrictEqual(ids, [...ids].sort((a, b) => a - b));
    assert.strictEqual(new Set(ids).size, ids.length);
    re.close();
  });

  await t.test('SSE: Last-Event-ID quá cũ (vượt bộ đệm) → event resync', async () => {
    for (let i = 0; i < 60; i++) await hb(300 + i, { boot_id: 'boot-f' });   // bộ đệm test = 50
    const old = sse(S, { lastId: 1 }); await old.ready;
    await old.waitFor((e) => e.event === 'resync');
    old.close();
    const snap = await (await S.api('/snapshot')).json();
    assert.ok(snap.last_event_id > 60 && snap.devices.length === 1);
  });

  await t.test('device_id không hợp lệ bị từ chối', async () => {
    for (const id of ['__proto__x', 'a', 'x'.repeat(65), '../etc']) {
      const r = await post('/devices/heartbeat', { device_id: id, sequence: 1 });
      if (id === '__proto__x') { assert.strictEqual(r.status, 200); continue; }      // hợp lệ theo regex, lưu bằng Map nên an toàn
      assert.strictEqual(r.status, 400, id);
    }
    assert.strictEqual(({}).device_id, undefined);
  });
});

test('Phiên đăng nhập cookie + chống CSRF + file tĩnh', async (t) => {
  const S = await startServer();
  t.after(() => S.stop());
  const bad = await fetch(S.base + '/api/v1/vision/session', { method: 'POST', body: JSON.stringify({ key: 'sai' }), headers: { 'Content-Type': 'application/json' } });
  assert.strictEqual(bad.status, 401);
  const ok = await fetch(S.base + '/api/v1/vision/session', { method: 'POST', body: JSON.stringify({ key: S.key }), headers: { 'Content-Type': 'application/json' } });
  assert.strictEqual(ok.status, 200);
  const setCookie = ok.headers.get('set-cookie');
  assert.match(setCookie, /vsid=[\w-]{20,}; HttpOnly; SameSite=Strict; Path=\//);
  assert.ok(!(await ok.text()).includes(S.key), 'không trả key về');
  const cookie = setCookie.split(';')[0];
  assert.strictEqual((await fetch(S.base + '/api/v1/vision/stats', { headers: { cookie } })).status, 200);
  // ghi bằng cookie từ origin lạ → chặn
  const csrf = await fetch(S.base + '/api/v1/vision/screens/abc', { method: 'DELETE', headers: { cookie, origin: 'http://evil.example' } });
  assert.strictEqual(csrf.status, 401);
  const same = await fetch(S.base + '/api/v1/vision/screens/abc', { method: 'DELETE', headers: { cookie, origin: S.base } });
  assert.strictEqual(same.status, 200);
  // đăng xuất → cookie hết hiệu lực
  await fetch(S.base + '/api/v1/vision/session', { method: 'DELETE', headers: { cookie } });
  assert.strictEqual((await fetch(S.base + '/api/v1/vision/stats', { headers: { cookie } })).status, 401);
  // trang admin: gzip + ETag + 304 + HEAD, không còn font ngoài
  const pg = await fetch(S.base + '/vision_admin', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.strictEqual(pg.status, 200);
  const etag = pg.headers.get('etag'); assert.ok(etag);
  const html = await pg.text();
  assert.ok(!html.includes('fonts.googleapis.com'));
  assert.ok(!/localStorage\.setItem\(\s*'vision_key'/.test(html), 'không lưu key vào localStorage');
  assert.strictEqual((await fetch(S.base + '/vision_admin', { headers: { 'If-None-Match': etag } })).status, 304);
  assert.strictEqual((await fetch(S.base + '/vision_admin', { method: 'HEAD' })).status, 200);
});

test('VISION_AUTH=off (dùng nội bộ): không cần key từ LAN, vẫn chặn trang web lạ gọi lén', async (t) => {
  const S = await startServer({ VISION_AUTH: 'off' });
  t.after(() => S.stop());
  const sess = await (await fetch(S.base + '/api/v1/vision/session')).json();
  assert.deepStrictEqual([sess.authenticated, sess.auth_required], [true, false]);
  assert.strictEqual((await fetch(S.base + '/api/v1/vision/stats')).status, 200, 'không key vẫn đọc được');
  const hb = await fetch(S.base + '/api/v1/vision/devices/heartbeat', { method: 'POST', body: JSON.stringify({ device_id: 'lan-01', sequence: 1 }), headers: { 'Content-Type': 'application/json' } });
  assert.strictEqual(hb.status, 200, 'thiết bị (không gửi Origin) không cần key');
  const evil = await fetch(S.base + '/api/v1/vision/screens/abc', { method: 'DELETE', headers: { origin: 'http://evil.example' } });
  assert.strictEqual(evil.status, 401, 'trang lạ không được ghi');
});

test('isLocalNet: chỉ máy này + dải mạng riêng', () => {
  const { isLocalNet } = require('../src/netutil');
  for (const ip of ['127.0.0.1', '::1', '10.0.0.5', '192.168.4.251', '172.16.0.1', '172.31.255.1', 'fd00::1', 'fe80::1']) assert.ok(isLocalNet(ip), ip);
  for (const ip of ['8.8.8.8', '172.15.0.1', '172.32.0.1', '100.64.0.1', '1.1.1.1', '2001:4860::8888', '', 'unknown', '192.169.1.1']) assert.ok(!isLocalNet(ip), ip);
});

test('redact: ẩn secret phổ biến', () => {
  const s = redact('login ok password=Abc@123 cookie: c_user=100;xs=abc Authorization: Bearer eyJhbGciOi.eyJzdWIiOiIx.sig123456 EAAGabcdefghijklmnopqrstuvwxyz0123');
  for (const bad of ['Abc@123', 'c_user=100', 'eyJhbGciOi', 'EAAGabcdef']) assert.ok(!s.includes(bad), bad + ' còn trong: ' + s);
  assert.ok(s.includes('login ok'));
  assert.strictEqual(redact('x'.repeat(3000)).length, 2001);
});
