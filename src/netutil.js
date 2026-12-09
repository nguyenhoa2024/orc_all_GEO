'use strict';
// IP thuộc máy này hoặc mạng riêng (LAN) — dùng khi tắt xác thực (VISION_AUTH=off).
// IP đã được chuẩn hoá (bỏ tiền tố ::ffff:) trước khi gọi.
function isLocalNet(ip) {
  ip = String(ip || '');
  if (ip === '::1' || /^127\./.test(ip) || /^10\./.test(ip) || /^192\.168\./.test(ip)) return true;
  const m = ip.match(/^172\.(\d{1,3})\./); if (m && +m[1] >= 16 && +m[1] <= 31) return true;
  return /^f[cd][0-9a-f]{2}:/i.test(ip) || /^fe80:/i.test(ip);   // IPv6 ULA / link-local
}
module.exports = { isLocalNet };
