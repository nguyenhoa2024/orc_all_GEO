'use strict';
// Kiểm tra độ chính xác OCR trên ảnh mẫu: so text kỳ vọng ↔ text nhận được.
// node bench/ocr_check.js [server] [key]
const fs = require('fs');
const path = require('path');
const SERVER = process.argv[2] || 'http://127.0.0.1:3011';
const KEY = process.argv[3] || process.env.VISION_API_KEY || '';
const FX = path.join(__dirname, 'fixtures');

const EXPECT = {
  'login_vi.png': ['Đăng nhập', 'Số điện thoại hoặc email', 'Mật khẩu', 'Mật khẩu không đúng, vui lòng thử lại', 'Tiếp tục'],
  'login_en.png': ['Sign in', 'Phone number or email', 'Password', 'Continue'],
  'login_ko.png': ['로그인', '전화번호 또는 이메일', '비밀번호', '오류: 비밀번호가 틀렸습니다', '계속'],
  'login_th.png': ['เข้าสู่ระบบ', 'หมายเลขโทรศัพท์', 'รหัสผ่าน', 'ดำเนินการต่อ'],
  'login_zh.png': ['登录', '手机号或邮箱', '密码', '错误：密码不正确', '继续'],
  'login_ru.png': ['Вход', 'Телефон или почта', 'Пароль', 'Ошибка: неверный пароль', 'Продолжить'],
  'home_vi.jpg': ['Trang chủ', 'Tìm kiếm bạn bè', 'Đăng bài'],
};

// Character Error Rate (Levenshtein / độ dài kỳ vọng)
function lev(a, b) {
  a = [...a]; b = [...b];
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
const N = (s) => s.normalize('NFC').replace(/[\s：:]+/g, ' ').trim().toLowerCase();

(async () => {
  let totalChars = 0, totalErr = 0, exact = 0, lines = 0;
  for (const [file, expect] of Object.entries(EXPECT)) {
    const body = fs.readFileSync(path.join(FX, file));
    const t = Date.now();
    const r = await fetch(`${SERVER}/api/v1/vision/analyze?device_id=ocrcheck&mode=ocr&wait=30000&key=${encodeURIComponent(KEY)}`, { method: 'POST', body, headers: { 'Content-Type': 'application/octet-stream' } });
    const j = await r.json();
    if (!j.result) { console.log(file, 'FAIL', JSON.stringify(j)); continue; }
    const res = j.result, d = res.timing.ocr_detail || {};
    const got = res.ocr.items.map((i) => i.text);
    console.log(`\n== ${file} lang=${res.ocr.language} wall=${Date.now() - t}ms ocr=${res.timing.ocr_ms}ms (det ${d.det_ms} / rec ${d.rec_ms} / vi ${d.vi_ms || 0}) errors=${res.errors.length} status=${res.analysis.status}`);
    for (const e of expect) {
      let best = null, bestE = Infinity;
      for (const g of got) { const k = lev(N(e), N(g)); if (k < bestE) { bestE = k; best = g; } }
      const cer = bestE / [...N(e)].length;
      totalChars += [...N(e)].length; totalErr += Math.min(bestE, [...N(e)].length); lines++;
      if (bestE === 0) exact++;
      const it = res.ocr.items.find((i) => i.text === best);
      console.log(`   ${bestE === 0 ? '✔' : '✘'} CER=${(cer * 100).toFixed(0).padStart(3)}%  "${e}"  →  "${best}"  ${it ? `[${it.engine} ${it.confidence.toFixed(2)}]` : ''}`);
    }
  }
  console.log(`\nTỔNG: ${exact}/${lines} dòng khớp tuyệt đối, CER trung bình ${(totalErr / totalChars * 100).toFixed(2)}%`);
})();
