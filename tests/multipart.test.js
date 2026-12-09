'use strict';
// Test parser multipart streaming: body bị cắt thành chunk ngẫu nhiên, boundary nằm vắt giữa 2 chunk.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');
const { receiveUpload } = require('../src/multipart');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vmp-'));
const opts = (o = {}) => ({ tmpDir: TMP, maxBytes: 1024 * 1024, maxFields: 10, maxFieldBytes: 1024, timeoutMs: 3000, fileFields: ['image', 'image_b'], ...o });

function fakeReq(headers, body, chunk = 7) {
  const r = new PassThrough();
  r.headers = headers;
  setImmediate(() => {
    let i = 0;
    const step = () => {
      if (i >= body.length) return r.end();
      const n = typeof chunk === 'function' ? chunk() : chunk;
      r.write(body.subarray(i, i + n)); i += n; setImmediate(step);
    };
    step();
  });
  return r;
}

function multipart(parts, boundary = '----X' + Date.now()) {
  const bufs = [];
  for (const p of parts) {
    bufs.push(Buffer.from(`--${boundary}\r\n`));
    if (p.filename) bufs.push(Buffer.from(`Content-Disposition: form-data; name="${p.name}"; filename="${p.filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`));
    else bufs.push(Buffer.from(`Content-Disposition: form-data; name="${p.name}"\r\n\r\n`));
    bufs.push(Buffer.isBuffer(p.data) ? p.data : Buffer.from(p.data));
    bufs.push(Buffer.from('\r\n'));
  }
  bufs.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(bufs), ctype: `multipart/form-data; boundary=${boundary}` };
}

const bin = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 37) % 256));

for (const chunk of [1, 3, 7, 64, 4096, () => 1 + Math.floor(Math.random() * 300)]) {
  test(`multipart file + fields, chunk=${typeof chunk === 'function' ? 'random' : chunk}`, async () => {
    const { body, ctype } = multipart([
      { name: 'image', filename: 'a.png', data: bin },
      { name: 'language', data: 'vi' },
      { name: 'mode', data: 'ocr' },
    ]);
    const up = await receiveUpload(fakeReq({ 'content-type': ctype }, body, chunk), opts());
    assert.strictEqual(up.fields.language, 'vi');
    assert.strictEqual(up.fields.mode, 'ocr');
    assert.ok(fs.readFileSync(up.files.image.path).equals(bin));
    up.cleanup();                                   // xoá bất đồng bộ (không chặn event loop)
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(!fs.existsSync(up.files.image.path));
  });
}

// Hồi quy: file lớn là part CUỐI + chunk to → stream file end trước khi 'drain' → req từng bị treo tới timeout
for (const order of ['file-only', 'file-first', 'name-first']) {
  test(`fetch FormData thật, file 60KB, chunk 64KB (${order})`, async () => {
    const big = Buffer.alloc(60 * 1024); for (let i = 0; i < big.length; i++) big[i] = (i * 31) & 255;
    const fd = new FormData();
    if (order === 'name-first') fd.append('name', 'abc');
    fd.append('image', new Blob([big]), 'x.png');
    if (order === 'file-first') fd.append('name', 'abc');
    const resp = new Response(fd);
    const body = Buffer.from(await resp.arrayBuffer());
    const up = await receiveUpload(fakeReq({ 'content-type': resp.headers.get('content-type') }, body, 65536), opts());
    assert.ok(fs.readFileSync(up.files.image.path).equals(big));
    if (order !== 'file-only') assert.strictEqual(up.fields.name, 'abc');
    up.cleanup();
  });
}

test('raw body', async () => {
  const up = await receiveUpload(fakeReq({ 'content-type': 'image/png' }, bin, 100), opts());
  assert.ok(fs.readFileSync(up.files.image.path).equals(bin));
  up.cleanup();
});

test('two files (compare)', async () => {
  const b2 = Buffer.from('second-file-data\r\n--not-a-boundary');
  const { body, ctype } = multipart([{ name: 'image', filename: 'a', data: bin }, { name: 'image_b', filename: 'b', data: b2 }]);
  const up = await receiveUpload(fakeReq({ 'content-type': ctype }, body, 13), opts());
  assert.ok(fs.readFileSync(up.files.image_b.path).equals(b2));
  up.cleanup();
});

test('too large → VISION_TOO_LARGE and temp file removed', async () => {
  const big = Buffer.alloc(200 * 1024, 1);
  const before = fs.readdirSync(TMP).length;
  await assert.rejects(receiveUpload(fakeReq({ 'content-type': 'image/png' }, big, 8192), opts({ maxBytes: 50 * 1024 })), (e) => e.code === 'VISION_TOO_LARGE');
  await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual(fs.readdirSync(TMP).length, before);
});

test('truncated multipart → error, no leftover file', async () => {
  const { body, ctype } = multipart([{ name: 'image', filename: 'a', data: bin }]);
  const before = fs.readdirSync(TMP).length;
  await assert.rejects(receiveUpload(fakeReq({ 'content-type': ctype }, body.subarray(0, 3000), 500), opts()), (e) => e.code === 'VISION_BAD_REQUEST');
  await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual(fs.readdirSync(TMP).length, before);
});

test('client aborts mid upload → VISION_UPLOAD_ABORTED', async () => {
  const r = new PassThrough(); r.headers = { 'content-type': 'image/png' };
  const p = receiveUpload(r, opts());
  r.write(bin.subarray(0, 100));
  setImmediate(() => r.emit('aborted'));
  await assert.rejects(p, (e) => e.code === 'VISION_UPLOAD_ABORTED');
});

test('too many fields', async () => {
  const parts = Array.from({ length: 15 }, (_, i) => ({ name: 'f' + i, data: 'x' }));
  const { body, ctype } = multipart(parts);
  await assert.rejects(receiveUpload(fakeReq({ 'content-type': ctype }, body, 50), opts()), (e) => e.code === 'VISION_BAD_REQUEST');
});
