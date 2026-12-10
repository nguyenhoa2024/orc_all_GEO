/**
 * modules/device-debug/banned-ip.js
 * -----------------------------------------------------------------------------
 * IP BỊ BAN (acc DIE): phone / code riêng báo IP + quốc gia lên server; server gộp 1 dòng / IP
 * (đếm số lần, lưu lịch sử acc/máy/app) và cho XUẤT toàn bộ danh sách để so sánh, LOẠI TRỪ IP.
 * Dữ liệu này KHÔNG bị dọn theo hạn lưu trữ ảnh/lỗi.
 */
'use strict';

const net = require('net');
const store = require('./store');
const { HttpError, maskText } = require('./service');

const { db } = store;
const MAX_BATCH = 500;
const now = () => Date.now();
const str = (v, n) => (v == null || v === '' ? null : String(v).replace(/[\r\n\t]+/g, ' ').trim().slice(0, n) || null);

/** Chuẩn hoá IP: bỏ ::ffff:, bỏ :port của IPv4, [v6]:port, viết thường v6. Trả null nếu không hợp lệ. */
function normIp(v) {
  let s = String(v == null ? '' : v).trim();
  if (!s) return null;
  let m = s.match(/^\[([0-9a-fA-F:.]+)\](?::\d+)?$/); if (m) s = m[1];
  m = s.match(/^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/); if (m) s = m[1];
  s = s.replace(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i, '$1');
  const t = net.isIP(s);
  if (t === 4) return s.split('.').map((x) => String(Number(x))).join('.'); // 001.002.003.004 -> 1.2.3.4
  if (t === 6) return s.toLowerCase();
  return null;
}
/** Quốc gia: mã 2-3 chữ -> viết HOA (vn -> VN); tên đầy đủ giữ nguyên. */
function normCountry(v) {
  const s = str(v, 64);
  if (!s) return null;
  return /^[A-Za-z]{2,3}$/.test(s) ? s.toUpperCase() : s;
}

async function addOne(it, device, source) {
  const ip = normIp(it.ip);
  if (!ip) throw new HttpError(400, `IP không hợp lệ: ${String(it.ip == null ? '' : it.ip).slice(0, 60)}`);
  const country = normCountry(it.country || it.countryCode);
  const app = str(it.app || it.application, 128);
  const account = str(it.account, 128);
  const reason = it.reason == null ? null : str(maskText(String(it.reason)), 500);
  const devId = device ? device.id : null;
  const ts = now();
  let row = await db.get('SELECT id, report_count FROM device_debug_banned_ips WHERE ip = ?', [ip]);
  if (!row) {
    try {
      const r = await db.run('INSERT INTO device_debug_banned_ips (ip, country, report_count, last_device_id, last_app, last_account, last_reason, first_at, last_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)',
        [ip, country, devId, app, account, reason, ts, ts]);
      row = { id: r.lastID, report_count: 1, isNew: true };
    } catch (_) { row = await db.get('SELECT id, report_count FROM device_debug_banned_ips WHERE ip = ?', [ip]); } // 2 máy báo cùng lúc
  }
  if (!row.isNew) {
    // Quốc gia mới (nếu có) ghi đè; báo thiếu quốc gia thì GIỮ quốc gia cũ.
    await db.run('UPDATE device_debug_banned_ips SET report_count = report_count + 1, country = COALESCE(?, country), last_device_id = ?, last_app = COALESCE(?, last_app), last_account = COALESCE(?, last_account), last_reason = COALESCE(?, last_reason), last_at = ? WHERE id = ?',
      [country, devId, app, account, reason, ts, row.id]);
  }
  await db.run('INSERT INTO device_debug_banned_ip_reports (ip_id, device_id, country, app, account, reason, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [row.id, devId, country, app, account, reason, source, ts]);
  return { ip, country, isNew: !!row.isNew, reports: row.isNew ? 1 : Number(row.report_count) + 1 };
}

/** Nhận 1 IP ({ip, country, ...}) hoặc nhiều ({items:[...]}, tối đa 500). */
async function report(device, b, source) {
  const body = b || {};
  const list = Array.isArray(body.items) ? body.items : [body];
  if (!list.length) throw new HttpError(400, 'Thiếu ip.');
  if (list.length > MAX_BATCH) throw new HttpError(400, `Tối đa ${MAX_BATCH} IP / lần.`);
  // Kiểm tra hết trước khi ghi -> lô có IP sai thì KHÔNG ghi dở dang.
  list.forEach((it) => { if (!it || !normIp(it.ip)) throw new HttpError(400, `IP không hợp lệ: ${String(it && it.ip != null ? it.ip : '').slice(0, 60)}`); });
  const out = [];
  for (const it of list) out.push(await addOne(it, device, source));
  await store.log({ deviceId: device ? device.id : null, actor: source, event: 'banned_ip', message: out.map((o) => `${o.ip}${o.country ? ' (' + o.country + ')' : ''}`).join(', ').slice(0, 2000) });
  return Array.isArray(body.items) ? { count: out.length, items: out } : out[0];
}

function where(q) {
  const w = []; const a = [];
  if (q.country) {
    const cs = String(q.country).split(',').map((c) => normCountry(c)).filter(Boolean).slice(0, 50);
    if (cs.length) { w.push(`b.country IN (${cs.map(() => '?').join(',')})`); a.push(...cs); }
  }
  if (q.noCountry === '1' || q.noCountry === true) w.push('b.country IS NULL');
  if (q.q) { w.push('b.ip LIKE ?'); a.push(`%${String(q.q).replace(/[%_]/g, '')}%`); }
  if (q.app) { w.push('b.last_app = ?'); a.push(String(q.app)); }
  if (q.deviceId) { w.push('b.id IN (SELECT ip_id FROM device_debug_banned_ip_reports WHERE device_id = ?)'); a.push(Number(q.deviceId)); }
  if (q.minReports && Number(q.minReports) > 1) { w.push('b.report_count >= ?'); a.push(Number(q.minReports)); }
  let since = Number(q.since) || 0;
  if (q.days && Number(q.days) > 0) since = Math.max(since, now() - Number(q.days) * 86400000);
  if (since) { w.push('b.last_at >= ?'); a.push(since); }
  return { sql: w.length ? 'WHERE ' + w.join(' AND ') : '', args: a };
}

/** Danh sách / xuất. detail=true (chỉ admin) kèm acc cuối + máy cuối. */
async function list(q = {}, detail = false) {
  const { sql, args } = where(q);
  const limit = Math.min(Math.max(Number(q.limit) || 100000, 1), 100000);
  const rows = await db.all(`SELECT b.*, d.name AS device_name,
      (SELECT COUNT(DISTINCT r.device_id) FROM device_debug_banned_ip_reports r WHERE r.ip_id = b.id) AS devices,
      (SELECT COUNT(DISTINCT r.account) FROM device_debug_banned_ip_reports r WHERE r.ip_id = b.id) AS accounts
    FROM device_debug_banned_ips b LEFT JOIN devices d ON d.id = b.last_device_id ${sql} ORDER BY b.last_at DESC LIMIT ${limit}`, args);
  const countries = {};
  for (const r of await db.all('SELECT COALESCE(country, \'?\') c, COUNT(*) n FROM device_debug_banned_ips GROUP BY country')) countries[r.c] = Number(r.n);
  const total = Number((await db.get('SELECT COUNT(*) n FROM device_debug_banned_ips')).n);
  const items = rows.map((r) => {
    const o = { ip: r.ip, country: r.country, reports: Number(r.report_count), devices: Number(r.devices), accounts: Number(r.accounts), lastApp: r.last_app, firstAt: r.first_at, lastAt: r.last_at };
    if (detail) Object.assign(o, { id: r.id, lastDeviceId: r.last_device_id, lastDeviceName: r.device_name, lastAccount: r.last_account, lastReason: r.last_reason });
    return o;
  });
  return { total, matched: items.length, countries, items };
}

/** Lịch sử báo của 1 IP (admin). */
async function history(ipRaw) {
  const ip = normIp(ipRaw);
  const b = ip && await db.get('SELECT id FROM device_debug_banned_ips WHERE ip = ?', [ip]);
  if (!b) throw new HttpError(404, 'IP không có trong danh sách.');
  const rows = await db.all('SELECT r.*, d.name AS device_name FROM device_debug_banned_ip_reports r LEFT JOIN devices d ON d.id = r.device_id WHERE r.ip_id = ? ORDER BY r.id DESC LIMIT 500', [b.id]);
  return { ip, reports: rows.map((r) => ({ at: r.created_at, deviceId: r.device_id, deviceName: r.device_name, country: r.country, app: r.app, account: r.account, reason: r.reason, source: r.source })) };
}

/** So sánh: gửi danh sách IP -> tách IP đã bị ban / IP sạch. */
async function check(b) {
  const raw = Array.isArray(b.ips) ? b.ips : String(b.ip || b.ips || '').split(/[\s,;]+/);
  const input = raw.map((x) => String(x).trim()).filter(Boolean);
  if (!input.length) throw new HttpError(400, 'Thiếu ip / ips.');
  if (input.length > 5000) throw new HttpError(400, 'Tối đa 5000 IP / lần.');
  const norm = [...new Set(input.map(normIp).filter(Boolean))];
  const found = new Map();
  for (let i = 0; i < norm.length; i += 500) {
    const ch = norm.slice(i, i + 500);
    for (const r of await db.all(`SELECT ip, country, report_count, last_at FROM device_debug_banned_ips WHERE ip IN (${ch.map(() => '?').join(',')})`, ch)) found.set(r.ip, r);
  }
  const banned = []; const clean = []; const invalid = [];
  for (const x of input) {
    const n = normIp(x);
    if (!n) { invalid.push(x); continue; }
    const r = found.get(n);
    if (r) banned.push({ ip: n, country: r.country, reports: Number(r.report_count), lastAt: r.last_at }); else clean.push(n);
  }
  const uniq = (arr) => [...new Set(arr)];
  return { banned: banned.filter((v, i, a) => a.findIndex((y) => y.ip === v.ip) === i), clean: uniq(clean), invalid };
}

/** Xoá: { ips:[...] } | { all:true }. */
async function remove(b, actor) {
  let ids;
  if (Array.isArray(b.ips) && b.ips.length) {
    const ips = b.ips.map(normIp).filter(Boolean).slice(0, 5000);
    if (!ips.length) throw new HttpError(400, 'Không có IP hợp lệ.');
    ids = [];
    for (let i = 0; i < ips.length; i += 500) { const ch = ips.slice(i, i + 500); ids.push(...(await db.all(`SELECT id FROM device_debug_banned_ips WHERE ip IN (${ch.map(() => '?').join(',')})`, ch)).map((r) => r.id)); }
  } else if (b.all === true) {
    ids = (await db.all('SELECT id FROM device_debug_banned_ips')).map((r) => r.id);
  } else throw new HttpError(400, 'Chọn phạm vi xoá: ips hoặc all:true.');
  for (let i = 0; i < ids.length; i += 500) {
    const ch = ids.slice(i, i + 500); const ph = ch.map(() => '?').join(',');
    await db.run(`DELETE FROM device_debug_banned_ip_reports WHERE ip_id IN (${ph})`, ch);
    await db.run(`DELETE FROM device_debug_banned_ips WHERE id IN (${ph})`, ch);
  }
  await store.log({ actor, event: 'banned_ip_deleted', level: 'warn', message: `Xoá ${b.all === true ? 'TẤT CẢ' : ''} ${ids.length} IP banned` });
  return { deleted: ids.length };
}

/* ------------------------------ định dạng xuất ------------------------------ */
const iso = (ms) => (ms ? new Date(ms).toISOString() : '');
function csvCell(v) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // chặn công thức khi mở bằng Excel
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function toCsv(items) {
  const head = ['ip', 'country', 'reports', 'devices', 'accounts', 'last_app', 'first_at', 'last_at'];
  return '﻿' + [head.join(','), ...items.map((r) => [r.ip, r.country, r.reports, r.devices, r.accounts, r.lastApp, iso(r.firstAt), iso(r.lastAt)].map(csvCell).join(','))].join('\n') + '\n';
}
function toTxt(items, withCountry) {
  return items.map((r) => (withCountry ? `${r.ip}${r.country ? '|' + r.country : ''}` : r.ip)).join('\n') + (items.length ? '\n' : '');
}

module.exports = { normIp, normCountry, report, list, history, check, remove, toCsv, toTxt };
