/**
 * modules/device-debug/store.js
 * -----------------------------------------------------------------------------
 * AI DEVICE DEBUG CENTER — lược đồ riêng (tiền tố device_debug_). CHỈ tạo bảng mới
 * bằng CREATE TABLE IF NOT EXISTS, dùng chung kết nối database/db.js. Chỉ ĐỌC bảng devices cũ.
 * Ảnh KHÔNG lưu trong CSDL — chỉ lưu đường dẫn file (uploads/device-debug/...).
 */
'use strict';

const db = require('../../database/db');

function ddl() {
  const isMy = db.type === 'mysql';
  const PK = isMy ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
  const TS = isMy ? 'BIGINT' : 'INTEGER';
  const INT = isMy ? 'INT' : 'INTEGER';
  const VC = (n) => (isMy ? `VARCHAR(${n})` : 'TEXT');
  const TXT = isMy ? 'MEDIUMTEXT' : 'TEXT';
  const E = isMy ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4' : '';
  return [
    // Sự kiện debug do phone gửi / server chụp theo yêu cầu.
    `CREATE TABLE IF NOT EXISTS device_debug_events (
      id ${PK},
      event_uid ${VC(80)} NOT NULL UNIQUE,
      device_id ${INT} NOT NULL,
      device_ip ${VC(64)},
      ip_verified ${INT} NOT NULL DEFAULT 0,
      event_type ${VC(24)} NOT NULL,
      category ${VC(24)} NOT NULL DEFAULT 'UNKNOWN',
      application ${VC(128)},
      message ${TXT},
      log_text ${TXT},
      stack ${TXT},
      info_json ${TXT},
      source ${VC(16)} NOT NULL DEFAULT 'agent',
      status ${VC(16)} NOT NULL DEFAULT 'NEW',
      session_id ${INT},
      created_at ${TS} NOT NULL,
      updated_at ${TS} NOT NULL
    )${E}`,
    `CREATE TABLE IF NOT EXISTS device_debug_images (
      id ${PK},
      image_uid ${VC(40)} NOT NULL UNIQUE,
      event_id ${INT},
      device_id ${INT} NOT NULL,
      kind ${VC(16)} NOT NULL DEFAULT 'screenshot',
      file_path ${VC(400)} NOT NULL,
      mime ${VC(32)} NOT NULL,
      size_bytes ${INT} NOT NULL,
      sha256 ${VC(64)} NOT NULL,
      width ${INT},
      height ${INT},
      source ${VC(16)} NOT NULL DEFAULT 'agent',
      created_at ${TS} NOT NULL
    )${E}`,
    `CREATE TABLE IF NOT EXISTS device_debug_sessions (
      id ${PK},
      session_uid ${VC(40)} NOT NULL UNIQUE,
      device_id ${INT} NOT NULL,
      status ${VC(20)} NOT NULL DEFAULT 'RECEIVED',
      title ${VC(200)},
      request_text ${TXT},
      analysis ${TXT},
      root_cause ${TXT},
      fix_plan ${TXT},
      result ${TXT},
      layer ${VC(16)},
      created_by ${VC(64)},
      created_at ${TS} NOT NULL,
      updated_at ${TS} NOT NULL
    )${E}`,
    // Dòng thời gian của phiên/sự kiện (log tiếp nhận, chuyển trạng thái, ghi chú của Claude...).
    `CREATE TABLE IF NOT EXISTS device_debug_logs (
      id ${PK},
      session_id ${INT},
      event_id ${INT},
      device_id ${INT},
      ts ${TS} NOT NULL,
      level ${VC(8)} NOT NULL DEFAULT 'info',
      actor ${VC(64)},
      event ${VC(48)} NOT NULL,
      message ${TXT}
    )${E}`,
    // Thao tác kiểm tra/FIX: thao tác thay đổi phải được DUYỆT trước khi chạy.
    `CREATE TABLE IF NOT EXISTS device_debug_actions (
      id ${PK},
      session_id ${INT} NOT NULL,
      device_id ${INT} NOT NULL,
      kind ${VC(16)} NOT NULL,
      title ${VC(200)} NOT NULL,
      detail ${TXT},
      needs_approval ${INT} NOT NULL DEFAULT 0,
      approval ${VC(12)} NOT NULL DEFAULT 'NONE',
      approved_by ${VC(64)},
      approved_at ${TS},
      status ${VC(12)} NOT NULL DEFAULT 'PROPOSED',
      output ${TXT},
      created_by ${VC(64)},
      created_at ${TS} NOT NULL,
      updated_at ${TS} NOT NULL
    )${E}`,
    // Quyền debug + cấu hình SSH THEO DEVICE (chỉ đường dẫn key trên PC, KHÔNG lưu mật khẩu).
    `CREATE TABLE IF NOT EXISTS device_debug_devices (
      device_id ${INT} NOT NULL PRIMARY KEY,
      debug_allowed ${INT} NOT NULL DEFAULT 0,
      ssh_user ${VC(32)},
      ssh_port ${INT},
      ssh_key_path ${VC(400)},
      last_ssh_check_at ${TS},
      last_ssh_ok ${INT},
      last_ssh_msg ${VC(300)},
      updated_at ${TS} NOT NULL
    )${E}`,
    // Device Token RIÊNG của module Debug (hash + bản mã hoá AES để nhúng vào agent).
    `CREATE TABLE IF NOT EXISTS device_debug_tokens (
      device_id ${INT} NOT NULL PRIMARY KEY,
      token_hash ${VC(64)} NOT NULL,
      token_enc TEXT NOT NULL,
      created_at ${TS} NOT NULL
    )${E}`,
    `CREATE TABLE IF NOT EXISTS device_debug_settings (
      skey ${VC(64)} NOT NULL PRIMARY KEY,
      svalue TEXT
    )${E}`,
    // IP BỊ BAN: phone báo IP lúc acc DIE kèm quốc gia -> xuất danh sách để LOẠI TRỪ IP. 1 dòng / IP (gộp số lần).
    // KHÔNG bị dọn theo hạn lưu trữ, KHÔNG bị xoá khi xoá lỗi; chỉ xoá bằng thao tác xoá IP riêng.
    `CREATE TABLE IF NOT EXISTS device_debug_banned_ips (
      id ${PK},
      ip ${VC(64)} NOT NULL UNIQUE,
      country ${VC(64)},
      report_count ${INT} NOT NULL DEFAULT 1,
      last_device_id ${INT},
      last_app ${VC(128)},
      last_account ${VC(128)},
      last_reason ${VC(500)},
      first_at ${TS} NOT NULL,
      last_at ${TS} NOT NULL
    )${E}`,
    // Lịch sử từng lần báo (acc nào, máy nào, app nào) — chi tiết cho Dashboard.
    // Kết quả OCR (đọc chữ) của ảnh debug — cache theo ảnh + ngôn ngữ, đọc lại không phải chạy OCR lần nữa.
    `CREATE TABLE IF NOT EXISTS device_debug_image_ocr (
      id ${PK},
      image_id ${INT} NOT NULL,
      lang ${VC(80)} NOT NULL,
      result_json ${TXT} NOT NULL,
      created_at ${TS} NOT NULL
    )${E}`,
    `CREATE TABLE IF NOT EXISTS device_debug_banned_ip_reports (
      id ${PK},
      ip_id ${INT} NOT NULL,
      device_id ${INT},
      country ${VC(64)},
      app ${VC(128)},
      account ${VC(128)},
      reason ${VC(500)},
      source ${VC(16)} NOT NULL DEFAULT 'agent',
      created_at ${TS} NOT NULL
    )${E}`,
  ];
}

const INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_dde_device ON device_debug_events(device_id)',
  'CREATE INDEX IF NOT EXISTS idx_dde_created ON device_debug_events(created_at)',
  'CREATE INDEX IF NOT EXISTS idx_ddi_event ON device_debug_images(event_id)',
  'CREATE INDEX IF NOT EXISTS idx_ddi_device ON device_debug_images(device_id)',
  'CREATE INDEX IF NOT EXISTS idx_ddl_session ON device_debug_logs(session_id)',
  'CREATE INDEX IF NOT EXISTS idx_dda_session ON device_debug_actions(session_id)',
  'CREATE INDEX IF NOT EXISTS idx_ddb_country ON device_debug_banned_ips(country)',
  'CREATE INDEX IF NOT EXISTS idx_ddb_last ON device_debug_banned_ips(last_at)',
  'CREATE INDEX IF NOT EXISTS idx_ddbr_ip ON device_debug_banned_ip_reports(ip_id)',
  'CREATE INDEX IF NOT EXISTS idx_ddo_image ON device_debug_image_ocr(image_id)',
];

async function init() {
  for (const sql of ddl()) await db.exec(sql);
  for (const sql of INDEXES) { try { await db.exec(sql); } catch (_) { /* MySQL */ } }
}

async function getSetting(k, def = null) {
  const r = await db.get('SELECT svalue FROM device_debug_settings WHERE skey = ?', [k]);
  return r ? r.svalue : def;
}
async function setSetting(k, v) {
  const ex = await db.get('SELECT skey FROM device_debug_settings WHERE skey = ?', [k]);
  if (ex) await db.run('UPDATE device_debug_settings SET svalue = ? WHERE skey = ?', [String(v), k]);
  else await db.run('INSERT INTO device_debug_settings (skey, svalue) VALUES (?, ?)', [k, String(v)]);
}

async function log(o) {
  try {
    await db.run(
      'INSERT INTO device_debug_logs (session_id, event_id, device_id, ts, level, actor, event, message) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [o.sessionId || null, o.eventId || null, o.deviceId || null, Date.now(), o.level || 'info', o.actor || null, String(o.event).slice(0, 48), o.message == null ? null : String(o.message).slice(0, 20000)]
    );
  } catch (_) { /* log không được làm hỏng luồng chính */ }
}

module.exports = { init, getSetting, setSetting, log, db };
