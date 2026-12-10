'use strict';
/** HỢP ĐỒNG module cần: encrypt(text) -> string, decrypt(string) -> text | null (để lưu Device Token). AES-256-GCM. */
const crypto = require('crypto');
const config = require('../config/config');

const KEY = crypto.createHash('sha256').update(config.aesKey).digest();
function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const enc = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString('base64')).join(':');
}
function decrypt(s) {
  try {
    const [iv, tag, enc] = String(s).split(':').map((x) => Buffer.from(x, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', KEY, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
  } catch (_) { return null; }
}
module.exports = { encrypt, decrypt };
