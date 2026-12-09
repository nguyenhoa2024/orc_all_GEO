'use strict';
// Nhận upload dạng STREAM, ghi thẳng ra file tạm tên ngẫu nhiên — không gom toàn bộ body vào RAM.
// Hỗ trợ 2 kiểu:
//   1) Raw body: Content-Type: image/png | image/jpeg | image/webp | application/octet-stream
//   2) multipart/form-data: field file "image" (và "image_b" cho /compare) + các field text
// Giới hạn: tổng byte, số field, byte mỗi field, thời gian upload. Lỗi/huỷ → xoá file tạm.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { E } = require('./errors');

function tmpName(dir) {
  return path.join(dir, `up_${Date.now().toString(36)}_${crypto.randomBytes(8).toString('hex')}.bin`);
}

function safeUnlink(p) { if (p) fs.unlink(p, () => {}); }

class FileSink {
  constructor(dir, field) {
    this.field = field;
    this.path = tmpName(dir);
    this.size = 0;
    this.head = Buffer.alloc(0);          // 64 byte đầu để kiểm tra signature
    this.hash = crypto.createHash('sha1');
    this.ws = fs.createWriteStream(this.path, { flags: 'wx' });
    this.ws.on('error', () => {});
  }
  write(buf) {
    if (!buf.length) return true;
    this.size += buf.length;
    if (this.head.length < 64) this.head = Buffer.concat([this.head, buf.subarray(0, 64 - this.head.length)]);
    this.hash.update(buf);
    return this.ws.write(buf);
  }
  end() {
    return new Promise((res, rej) => {
      this.ws.once('error', rej);
      this.ws.end(() => res({ field: this.field, path: this.path, size: this.size, head: this.head, sha1: this.hash.digest('hex') }));
    });
  }
  destroy() { try { this.ws.destroy(); } catch (_) {} safeUnlink(this.path); }
}

/**
 * @returns {Promise<{files: Object<string,{path,size,head,sha1}>, fields: Object<string,string>, cleanup: Function}>}
 */
function receiveUpload(req, opts) {
  const { tmpDir, maxBytes, maxFields, maxFieldBytes, timeoutMs, fileFields = ['image'] } = opts;
  const ctype = String(req.headers['content-type'] || '').toLowerCase();
  const declared = Number(req.headers['content-length'] || 0);
  const sinks = [];
  const done = { files: Object.create(null), fields: Object.create(null) };
  const cleanup = () => { for (const s of sinks) s.destroy(); for (const f of Object.values(done.files)) safeUnlink(f.path); };

  if (declared && declared > maxBytes + 64 * 1024) {
    req.resume();
    return Promise.reject(E.TOO_LARGE());
  }

  // Backpressure: ghi đĩa chậm hơn mạng → tạm dừng req. PHẢI resume cả khi file stream kết thúc
  // ('finish'/'close'), vì stream đã end thì không bao giờ phát 'drain' nữa → req treo tới timeout.
  const throttle = (sink, ok) => {
    if (ok) return;
    req.pause();
    let done = false;
    const go = () => { if (done) return; done = true; req.resume(); };
    sink.ws.once('drain', go); sink.ws.once('finish', go); sink.ws.once('close', go);
  };

  return new Promise((resolve, reject) => {
    let total = 0, finished = false;
    const fail = (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      req.removeAllListeners('data');
      req.resume();
      cleanup();
      reject(err);
    };
    const timer = setTimeout(() => { fail(E.UPLOAD_TIMEOUT()); try { req.destroy(); } catch (_) {} }, timeoutMs);
    req.on('aborted', () => fail(E.UPLOAD_ABORTED()));
    req.on('error', () => fail(E.UPLOAD_ABORTED()));
    const finish = async () => {
      if (finished) return;
      try {
        for (const s of sinks) if (!done.files[s.field]) done.files[s.field] = await s.end();
        finished = true; clearTimeout(timer);
        resolve({ ...done, cleanup: () => { for (const f of Object.values(done.files)) safeUnlink(f.path); } });
      } catch (e) { fail(E.INTERNAL('Không ghi được file tạm')); }
    };
    const count = (n) => { total += n; if (total > maxBytes + 64 * 1024) { fail(E.TOO_LARGE()); try { req.destroy(); } catch (_) {} return false; } return true; };

    // ── 1) RAW BODY ──────────────────────────────────────────────────────────
    if (!ctype.startsWith('multipart/form-data')) {
      const sink = new FileSink(tmpDir, fileFields[0]);
      sinks.push(sink);
      req.on('data', (chunk) => {
        if (finished || !count(chunk.length)) return;
        if (sink.size + chunk.length > maxBytes) { fail(E.TOO_LARGE()); try { req.destroy(); } catch (_) {} return; }
        throttle(sink, sink.write(chunk));
      });
      req.on('end', finish);
      return;
    }

    // ── 2) MULTIPART (state machine, chịu được boundary bị cắt giữa 2 chunk) ──
    // boundary PHÂN BIỆT hoa/thường → lấy từ header gốc, không dùng bản đã lowercase
    const bm = String(req.headers['content-type'] || '').match(/boundary=(?:"([^"]+)"|([^;]+))/i);
    if (!bm) return fail(E.BAD_REQUEST('Thiếu boundary multipart'));
    const boundary = Buffer.from('\r\n--' + (bm[1] || bm[2]).trim());
    let buf = Buffer.from('\r\n');     // giả lập CRLF trước boundary đầu tiên
    let state = 'preamble';           // preamble | headers | body | end
    let part = null;                  // { name, filename, sink?, chunks?, size }
    let fieldCount = 0;

    const openPart = (headerText) => {
      const disp = /content-disposition:[^\r\n]*/i.exec(headerText);
      const name = disp && /name="([^"]*)"/i.exec(disp[0]);
      const filename = disp && /filename="([^"]*)"/i.exec(disp[0]);
      if (!name) return fail(E.BAD_REQUEST('Part multipart thiếu name'));
      const n = name[1];
      if (filename && fileFields.includes(n)) {
        if (done.files[n] || sinks.some(s => s.field === n)) return fail(E.BAD_REQUEST(`Trùng field file "${n}"`));
        const sink = new FileSink(tmpDir, n); sinks.push(sink);
        part = { name: n, sink, size: 0 };
      } else if (filename) {
        part = { name: n, skip: true, size: 0 };   // file lạ → bỏ qua, không lưu
      } else {
        if (++fieldCount > maxFields) return fail(E.BAD_REQUEST('Quá nhiều field'));
        part = { name: n, chunks: [], size: 0 };
      }
    };
    const writePart = (data) => {
      if (!data.length || !part) return true;
      part.size += data.length;
      if (part.sink) {
        if (part.size > maxBytes) { fail(E.TOO_LARGE()); return false; }
        throttle(part.sink, part.sink.write(data));
      } else if (part.chunks) {
        if (part.size > maxFieldBytes) { fail(E.BAD_REQUEST(`Field "${part.name}" quá dài`)); return false; }
        part.chunks.push(data);
      }
      return true;
    };
    const closePart = async () => {
      if (!part) return;
      if (part.sink) { const s = part.sink; done.files[part.name] = await s.end(); sinks.splice(sinks.indexOf(s), 1); }
      else if (part.chunks) done.fields[part.name] = Buffer.concat(part.chunks).toString('utf8');
      part = null;
    };

    let chain = Promise.resolve();
    const pump = async () => {
      while (!finished) {
        if (state === 'preamble' || state === 'body') {
          const idx = buf.indexOf(boundary);
          if (idx === -1) {
            // giữ lại đuôi đủ dài để không cắt mất boundary
            const keep = boundary.length + 4;
            if (state === 'body' && buf.length > keep) { if (!writePart(buf.subarray(0, buf.length - keep))) return; buf = buf.subarray(buf.length - keep); }
            else if (state === 'preamble' && buf.length > keep) buf = buf.subarray(buf.length - keep);
            return;
          }
          if (state === 'body') { if (!writePart(buf.subarray(0, idx))) return; await closePart(); }
          const after = idx + boundary.length;
          if (buf.length < after + 2) return;
          const tail = buf.subarray(after, after + 2).toString('latin1');
          if (tail === '--') { state = 'end'; buf = Buffer.alloc(0); return; }
          if (tail !== '\r\n') { fail(E.BAD_REQUEST('Multipart sai định dạng')); return; }
          buf = buf.subarray(after + 2); state = 'headers';
        } else if (state === 'headers') {
          const idx = buf.indexOf('\r\n\r\n');
          if (idx === -1) { if (buf.length > 8192) fail(E.BAD_REQUEST('Header multipart quá dài')); return; }
          openPart(buf.subarray(0, idx).toString('utf8'));
          if (finished) return;
          buf = buf.subarray(idx + 4); state = 'body';
        } else return;   // end
      }
    };

    req.on('data', (chunk) => {
      if (finished || !count(chunk.length)) return;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      chain = chain.then(pump).catch(() => fail(E.BAD_REQUEST('Multipart sai định dạng')));
    });
    req.on('end', () => {
      chain = chain.then(() => {
        if (finished) return;
        if (state !== 'end') return fail(E.BAD_REQUEST('Multipart bị cắt cụt'));
        return finish();
      });
    });
  });
}

module.exports = { receiveUpload, safeUnlink };
