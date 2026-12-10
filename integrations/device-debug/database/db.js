'use strict';
/**
 * HỢP ĐỒNG module cần (mọi hàm trả Promise, placeholder `?`):
 *   db.type                 'sqlite' | 'mysql'  (module tự chọn kiểu cột theo giá trị này)
 *   db.init() / db.close()
 *   db.run(sql, params)  -> { lastID, changes }
 *   db.get(sql, params)  -> row | undefined
 *   db.all(sql, params)  -> row[]
 *   db.exec(sqlNhieuCau) -> chạy DDL
 * Và 1 bảng `devices` (module CHỈ ĐỌC): id, slug, name, host, http_port, screen_type, status, enabled, last_ping, updated_at.
 * Các bảng device_debug_* module tự tạo (CREATE TABLE IF NOT EXISTS) lúc mount.
 */
const fs = require('fs');
const path = require('path');
const config = require('../config/config');

let conn = null;
const db = {
  type: 'sqlite',
  async init() {
    if (conn) return;
    const Database = require('better-sqlite3');
    fs.mkdirSync(path.dirname(config.db.sqlitePath), { recursive: true });
    conn = new Database(config.db.sqlitePath);
    conn.pragma('journal_mode = WAL');
    conn.exec(`CREATE TABLE IF NOT EXISTS devices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      host TEXT NOT NULL,              -- IP LAN của phone
      http_port INTEGER NOT NULL DEFAULT 46952,  -- cổng HTTP của XXTouch trên phone
      screen_type TEXT,
      status TEXT NOT NULL DEFAULT 'offline',
      enabled INTEGER NOT NULL DEFAULT 1,
      last_ping INTEGER,
      updated_at INTEGER
    )`);
    // 1 thiết bị mẫu để trang có dữ liệu ngay; sửa/xoá tuỳ ý (hoặc trỏ vào bảng thiết bị sẵn có của bạn)
    if (!conn.prepare('SELECT 1 FROM devices LIMIT 1').get()) {
      conn.prepare('INSERT INTO devices (slug, name, host, status, enabled, updated_at) VALUES (?, ?, ?, ?, 1, ?)').run('phone-01', 'Phone 01', '192.0.2.21', 'offline', Date.now());
    }
  },
  async run(sql, params = []) { const i = conn.prepare(sql).run(...params); return { lastID: Number(i.lastInsertRowid), changes: i.changes }; },
  async get(sql, params = []) { return conn.prepare(sql).get(...params); },
  async all(sql, params = []) { return conn.prepare(sql).all(...params); },
  async exec(sql) { conn.exec(sql); },
  async close() { if (conn) { conn.close(); conn = null; } },
};
module.exports = db;
