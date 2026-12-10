'use strict';
// Cấu hình host mẫu: đọc .env cạnh server.js (không cần gói dotenv). Module chỉ dùng config.port.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
const need = (k) => {
  const v = process.env[k];
  if (!v || v.length < 16) { console.error(`[config] Thiếu ${k} trong .env (>= 16 ký tự). Xem .env.example`); process.exit(1); }
  return v;
};

module.exports = {
  ROOT,
  port: parseInt(process.env.PORT, 10) || 8000,
  adminUser: process.env.ADMIN_USER || 'admin',
  adminPass: process.env.ADMIN_PASS || '',
  jwtSecret: need('JWT_SECRET'),
  aesKey: need('AES_KEY'),
  apiKey: need('API_KEY'),
  db: { type: 'sqlite', sqlitePath: path.resolve(ROOT, process.env.DB_SQLITE_PATH || './data/app.db') },
};
