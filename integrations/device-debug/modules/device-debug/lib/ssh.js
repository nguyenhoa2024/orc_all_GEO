/**
 * modules/device-debug/lib/ssh.js
 * -----------------------------------------------------------------------------
 * SSH tới Device CHỈ bằng key + ssh.exe có sẵn của Windows (không thêm thư viện, không mật khẩu).
 * BatchMode=yes: không bao giờ hỏi/thử mật khẩu -> không thể "dò mật khẩu".
 * Điều kiện được gọi (service kiểm trước): device có trong Registry, đã cấp quyền Debug,
 * đã cấu hình key, IP lấy từ Registry (không nhận IP tuỳ ý).
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');

const SSH_BIN = fs.existsSync('C:/Windows/System32/OpenSSH/ssh.exe') ? 'C:/Windows/System32/OpenSSH/ssh.exe' : 'ssh';

/** Lệnh KIỂM TRA chỉ đọc (dùng cho "inspect"). Không ghi/xoá/khởi động lại gì. */
const INSPECT_CMDS = {
  ios: 'sw_vers 2>/dev/null || uname -a',
  uptime: 'uptime',
  jailbreak: 'ls -d /var/jb 2>/dev/null; ls /var/jb/.installed_* /var/jb/.procursus_strapped 2>/dev/null',
  xtouch: 'ps -axo pid,etime,comm 2>/dev/null | grep -iE "xxtouch|1ferver|xtouch|MKTouch" | grep -v grep',
  apps_running: 'ps -axo pid,comm 2>/dev/null | grep -E "/Applications/|/Bundle/Application/" | grep -v grep | head -40',
  xtouch_logs: 'ls -la /var/mobile/Media/1ferver/log 2>/dev/null | tail -20',
  disk: 'df -h /private/var 2>/dev/null | tail -2',
};

function tcpCheck(host, port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const s = net.connect(Number(port), host);
    const done = (ok) => { try { s.destroy(); } catch (_) {} resolve(ok); };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

/** Chạy 1 lệnh qua SSH. Trả { ok, code, stdout, stderr, ms }. */
function run(cfg, command, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    if (!cfg.keyPath || !fs.existsSync(cfg.keyPath)) return resolve({ ok: false, code: -1, stdout: '', stderr: 'SSH key chưa cấu hình hoặc không tồn tại trên PC', ms: 0 });
    const args = [
      '-i', cfg.keyPath, '-p', String(cfg.port || 22),
      '-o', 'BatchMode=yes', '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no',
      '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=6', '-o', 'ServerAliveInterval=5',
      `${cfg.user}@${cfg.host}`, command,
    ];
    const p = spawn(SSH_BIN, args, { windowsHide: true });
    let out = ''; let err = '';
    p.stdout.on('data', (d) => { if (out.length < 200000) out += d; });
    p.stderr.on('data', (d) => { if (err.length < 20000) err += d; });
    const timer = setTimeout(() => { try { p.kill(); } catch (_) {} err += '\n[TIMEOUT]'; }, timeoutMs);
    p.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, code, stdout: out, stderr: err.trim(), ms: Date.now() - t0 }); });
    p.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, code: -1, stdout: '', stderr: e.message, ms: Date.now() - t0 }); });
  });
}

module.exports = { run, tcpCheck, INSPECT_CMDS, SSH_BIN };
