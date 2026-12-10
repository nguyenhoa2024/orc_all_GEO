#!/usr/bin/env node
/**
 * modules/device-debug/tools/dbg.js — công cụ cho Claude Code đọc/xử lý lỗi debug từ server.
 * Server là trung gian; công cụ này đọc trực tiếp CSDL + thư mục ảnh của server (cùng máy PC).
 * Mọi thao tác ghi đều được log với actor "claude-code".
 *
 *   node modules/device-debug/tools/dbg.js devices
 *   node modules/device-debug/tools/dbg.js new [--device 49] [--peek] [--all]   # CHỈ lỗi MỚI kể từ lần Claude lấy trước (khuyên dùng)
 *   node modules/device-debug/tools/dbg.js list [--device 49] [--status NEW] [--type ERROR] [--q text] [--limit 20]
 *   node modules/device-debug/tools/dbg.js show <eventId> [--out <dir>]        # in log + xuất ảnh ra file để xem
 *   node modules/device-debug/tools/dbg.js shot <deviceId> [--session <uid>]   # chụp màn hình mới qua XTouch
 *   node modules/device-debug/tools/dbg.js images <deviceId> [--limit 5] [--out <dir>]
 *   node modules/device-debug/tools/dbg.js session-create <deviceId> "<yêu cầu>"
 *   node modules/device-debug/tools/dbg.js session <sessionId>
 *   node modules/device-debug/tools/dbg.js sessions [--device 49]
 *   node modules/device-debug/tools/dbg.js note <sessionId> [--status S] [--layer L] [--analysis ..] [--root ..] [--plan ..] [--result ..]
 *   node modules/device-debug/tools/dbg.js action <sessionId> --kind NOTE|INSPECT|SCREENSHOT|FIX|VERIFY --title ".." [--detail '{"sshCommand":".."}'] [--output ..]
 *   node modules/device-debug/tools/dbg.js action-done <sessionId> <actionId> [--status DONE|FAILED] [--output ..]
 *   node modules/device-debug/tools/dbg.js ssh-check <deviceId>
 *   node modules/device-debug/tools/dbg.js ssh-inspect <deviceId> [--session <uid>]
 *   node modules/device-debug/tools/dbg.js ssh-run <sessionId> <actionId>      # CHỈ chạy action đã DUYỆT
 *   node modules/device-debug/tools/dbg.js ips [--country VN] [--days 7] [--limit 50]   # IP bị ban (acc DIE)
 *   node modules/device-debug/tools/dbg.js ocr <imageId> [--lang vi] [--roi x1,y1,x2,y2] [--refresh]   # đọc chữ + toạ độ trong ảnh
 */
'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.resolve(__dirname, '..', '..', '..');
process.chdir(ROOT);
if (process.env.DBG_DB) {                     // trỏ CSDL test -> đồng thời dùng thư mục ảnh test (không đụng ảnh thật)
  process.env.DB_SQLITE_PATH = process.env.DBG_DB;
  if (!process.env.DEVICE_DEBUG_UPLOAD_DIR) {
    const m = /ddc-harness-(\d+)\.db$/.exec(process.env.DBG_DB);
    process.env.DEVICE_DEBUG_UPLOAD_DIR = path.join(path.dirname(process.env.DBG_DB), `ddc-uploads-${m ? m[1] : 'test'}`);
  }
}
const db = require(path.join(ROOT, 'database', 'db'));
const store = require('../store');
const svc = require('../service');

const ACTOR = 'claude-code';
const argv = process.argv.slice(2);
const cmd = argv.shift();
const pos = []; const opt = {};
for (let i = 0; i < argv.length; i++) {
  if (argv[i].startsWith('--')) { const k = argv[i].slice(2); const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; opt[k] = v; } else pos.push(argv[i]);
}
const fmt = (ms) => (ms ? new Date(ms).toLocaleString('vi-VN', { hour12: false }) : '-');
const OUT = opt.out || path.join(os.tmpdir(), 'dpm-debug');

async function exportImages(images) {
  fs.mkdirSync(OUT, { recursive: true });
  const files = [];
  for (const im of images) {
    const f = await svc.imageFile(im.imageId);
    const dst = path.join(OUT, `${im.imageId}.${f.mime === 'image/png' ? 'png' : 'jpg'}`);
    fs.copyFileSync(f.abs, dst);
    files.push(`${dst}  (${im.width}x${im.height}, ${Math.round(im.bytes / 1024)}KB, ${fmt(im.createdAt)}, ${im.source})`);
  }
  return files;
}

const C = {
  async devices() {
    for (const d of await svc.listDevices()) {
      if (!opt.all && !d.lastEventAt && !d.debug.debugAllowed) continue;
      console.log(`#${d.id} ${d.name} ${d.host} ${d.status} | events NEW=${d.newEvents} last=${fmt(d.lastEventAt)} | debug=${d.debug.debugAllowed} ssh=${d.debug.sshConfigured}${d.debug.lastSshOk != null ? '/' + (d.debug.lastSshOk ? 'OK' : 'FAIL') : ''} | session=${d.session ? d.session.status : '-'}${d.lastError ? ' | lastErr[' + d.lastError.category + '] ' + d.lastError.message : ''}`);
    }
  },
  /**
   * Lỗi MỚI cho Claude: chỉ lỗi có id > mốc lần lấy trước (bỏ IGNORED/RESOLVED), cũ -> mới.
   * In đầy đủ + xuất ảnh, rồi dời mốc (trừ --peek). --device lọc máy; --all bỏ qua mốc (xem lại tất cả).
   */
  async new() {
    const r = await svc.eventsForClaude({ deviceId: opt.device, all: !!opt.all, limit: opt.limit });
    console.log(`MỐC CLAUDE: event #${r.cursor}${r.cursorAt ? ' (lấy lúc ' + fmt(r.cursorAt) + ')' : ' (chưa lấy lần nào)'} | event mới nhất trên server: #${r.maxId}`);
    if (!r.rows.length) { console.log('KHÔNG có lỗi mới kể từ lần lấy trước.'); return; }
    console.log(`=> ${r.rows.length} lỗi MỚI${opt.device ? ' của device #' + opt.device : ''} (cũ -> mới):\n`);
    for (const row of r.rows) {
      const e = await svc.getEvent(row.event_uid);
      console.log(`────────── #${row.id} | ${e.eventId} | ${fmt(e.createdAt)}`);
      console.log(` device #${e.deviceId} ${e.deviceName || ''} ip=${e.deviceIp}${e.ipVerified ? ' (khớp Registry)' : ' (IP CHƯA xác minh)'} | ${e.eventType}/${e.category} | app=${e.application || ''} | nguồn=${e.source} | trạng thái web=${e.status}`);
      console.log(` MESSAGE: ${e.message || ''}`);
      if (e.stack) console.log(` STACK:\n${e.stack}`);
      if (e.log) console.log(` LOG:\n${e.log}`);
      if (e.info) console.log(` INFO: ${JSON.stringify(e.info)}`);
      if (e.images.length) console.log(` ẢNH:\n${(await exportImages(e.images)).map((x) => '  ' + x).join('\n')}`);
    }
    // Dời mốc tới event lớn nhất ĐÃ IN ra (không nhảy qua lỗi chưa in khi bị giới hạn --limit).
    // --device: dời mốc RIÊNG máy đó (không ảnh hưởng máy khác). Không --device: dời mốc chung.
    if (!opt.peek && !opt.all) {
      const last = r.rows[r.rows.length - 1].id;
      await svc.setClaudeCursor(last, opt.device);
      await svc.markReadByApi(r.rows.map((x) => x.id), ACTOR); // Claude đã lấy -> READ
      console.log(`\n(Đã dời mốc Claude${opt.device ? ' của device #' + opt.device : ''} tới #${last} — lần sau chỉ lấy lỗi sau mốc này.)`);
    } else console.log('\n(Không dời mốc: dùng --peek/--all.)');
  },
  async cursor() {
    if (pos[0] != null) { await svc.setClaudeCursor(Number(pos[0])); console.log(`Đặt mốc Claude = #${pos[0]}`); return; }
    const r = await svc.eventsForClaude({ limit: 1 });
    console.log(`Mốc Claude: #${r.cursor} ${r.cursorAt ? fmt(r.cursorAt) : ''} | event mới nhất: #${r.maxId}`);
  },
  async list() {
    const evs = await svc.listEvents({ deviceId: opt.device, status: opt.status, type: opt.type, category: opt.category, q: opt.q, limit: opt.limit || 30 });
    for (const e of evs) console.log(`${fmt(e.createdAt)} | ${e.eventId} | #${e.deviceId} ${e.deviceName || ''} ${e.deviceIp || ''}${e.ipVerified ? '' : ' (IP chưa xác minh)'} | ${e.eventType}/${e.category} | ${e.status} | img=${e.images} | ${String(e.message || '').slice(0, 140)}`);
    if (!evs.length) console.log('(không có event)');
  },
  async show() {
    const e = await svc.getEvent(pos[0]);
    console.log(`EVENT ${e.eventId}\n device: #${e.deviceId} ${e.deviceName} ip=${e.deviceIp} verified=${e.ipVerified}\n type: ${e.eventType} category: ${e.category} app: ${e.application} source: ${e.source} status: ${e.status}\n time: ${fmt(e.createdAt)}\n session: ${e.session ? e.session.id + ' ' + e.session.status : '-'}`);
    console.log(`\nMESSAGE:\n${e.message || ''}`);
    if (e.stack) console.log(`\nSTACK:\n${e.stack}`);
    if (e.log) console.log(`\nLOG:\n${e.log}`);
    if (e.info) console.log(`\nINFO:\n${JSON.stringify(e.info, null, 2)}`);
    if (e.images.length) console.log(`\nIMAGES (đã xuất để xem):\n${(await exportImages(e.images)).join('\n')}`);
    if (e.timeline.length) console.log(`\nTIMELINE:\n${e.timeline.map((t) => `${fmt(t.ts)} ${t.level} [${t.event}] ${t.actor || ''} ${t.message || ''}`).join('\n')}`);
    if (e.status === 'NEW') await svc.setEventStatus(e.eventId, 'READ', ACTOR);
  },
  async images() {
    const ims = await svc.listImages({ deviceId: pos[0], limit: opt.limit || 5 });
    console.log((await exportImages(ims)).join('\n') || '(không có ảnh)');
  },
  async shot() {
    const r = await svc.requestScreenshot(pos[0], ACTOR, opt.session);
    const f = await exportImages([{ imageId: r.imageId, width: r.width, height: r.height, bytes: r.bytes, createdAt: Date.now(), source: 'server' }]);
    console.log(`SCREENSHOT event=${r.eventId}\n${f[0]}\nXTouch: ${JSON.stringify(r.xtouch)}\nDevice: ${JSON.stringify(r.device)}`);
  },
  async 'session-create'() { const s = await svc.createSession({ deviceId: pos[0], request: pos.slice(1).join(' ') }, ACTOR); console.log(`SESSION ${s.sessionId} ${s.status} events=${s.events.length}`); },
  async sessions() { for (const s of await svc.listSessions({ deviceId: opt.device })) console.log(`${fmt(s.createdAt)} | ${s.sessionId} | #${s.deviceId} ${s.deviceName} | ${s.status} | ${s.layer || ''} | ${String(s.request || s.title || '').slice(0, 100)}`); },
  async session() {
    const s = await svc.getSession(pos[0]);
    console.log(JSON.stringify({ ...s, images: undefined, timeline: undefined }, null, 2));
    if (s.images.length) console.log(`\nIMAGES:\n${(await exportImages(s.images)).join('\n')}`);
    console.log(`\nTIMELINE:\n${s.timeline.map((t) => `${fmt(t.ts)} ${t.level} [${t.event}] ${t.actor || ''} ${t.message || ''}`).join('\n')}`);
  },
  async note() {
    const s = await svc.updateSession(pos[0], { status: opt.status, layer: opt.layer, analysis: opt.analysis, rootCause: opt.root, fixPlan: opt.plan, result: opt.result, title: opt.title }, ACTOR);
    console.log(`SESSION ${s.sessionId} -> ${s.status}`);
  },
  async action() {
    const a = await svc.addAction(pos[0], { kind: opt.kind, title: opt.title, detail: opt.detail, output: opt.output }, ACTOR);
    console.log(`ACTION #${a.actionId} ${a.kind} ${a.status} approval=${a.approval}`);
  },
  async 'action-done'() { const a = await svc.setActionResult(pos[0], { actionId: pos[1], status: opt.status, output: opt.output }, ACTOR); console.log(`ACTION #${a.actionId} ${a.status}`); },
  async 'ssh-check'() { console.log(JSON.stringify(await svc.sshCheck(pos[0], ACTOR), null, 2)); },
  async 'ssh-inspect'() { console.log(JSON.stringify(await svc.sshInspect(pos[0], opt.session, ACTOR), null, 2)); },
  async ips() {
    const r = await require('../banned-ip').list({ country: opt.country, days: opt.days, limit: opt.limit || 50 }, true);
    console.log(`IP banned: tổng ${r.total} | khớp ${r.matched} | theo quốc gia: ${JSON.stringify(r.countries)}`);
    for (const x of r.items) console.log(`${x.ip} | ${x.country || '?'} | ${x.reports} lần | ${x.accounts} acc | máy #${x.lastDeviceId || '-'} ${x.lastDeviceName || ''} | ${x.lastApp || ''} | ${x.lastReason || ''} | cuối ${fmt(x.lastAt)}`);
  },
  async ocr() {
    const r = await svc.ocrImage(pos[0], { lang: opt.lang, roi: opt.roi, refresh: !!opt.refresh });
    console.log(`OCR ${r.imageId} | ${r.engine} | lang ${r.lang} | ${r.width}x${r.height}${r.roi ? ' | roi ' + r.roi.join(',') : ''}${r.cached ? ' | cached' : ''}`);
    for (const l of r.lines) console.log(`(${l.cx},${l.cy}) [${l.x},${l.y},${l.x + l.w - 1},${l.y + l.h - 1}]${l.conf != null ? ' ' + Math.round(l.conf * 100) + '%' : ''}  ${l.text}`);
  },
  async 'ssh-run'() { console.log(JSON.stringify(await svc.sshRunApproved(pos[0], pos[1], ACTOR), null, 2)); },
};

(async () => {
  if (!C[cmd]) { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 24).join('\n')); process.exit(cmd ? 1 : 0); }
  await db.init();
  await store.init();
  try { await C[cmd](); } catch (e) { console.error(`LỖI: ${e.message}${e.code ? ' [' + e.code + ']' : ''}`); process.exitCode = 1; }
  await db.close();
})();
