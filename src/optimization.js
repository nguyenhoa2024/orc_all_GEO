'use strict';
// Cấu hình TỐI ƯU & BẢO VỆ tài nguyên — module RIÊNG, chỉ thêm, không thay config.js.
// Mọi giá trị đều đổi được bằng biến môi trường (ecosystem.config.js). Tắt toàn bộ: VISION_GUARD=0.
const C = require('./config');

const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);
const int = (k, d) => { const n = parseInt(env(k, ''), 10); return Number.isFinite(n) ? n : d; };
const bool = (k, d) => { const v = env(k, ''); return v === '' ? d : /^(1|true|yes|on)$/i.test(v); };

const OCR_OPTIMIZATION = {
  ENABLED: bool('VISION_GUARD', true),

  // Chỉ để hiển thị/đối chiếu: giá trị thật vẫn do config.js quyết định (không ghi đè).
  // Đo thật trên máy này: 4 worker × 2 luồng là tối ưu, thêm worker không tăng thông lượng → không tự co giãn.
  INITIAL_WORKERS: C.OCR_WORKERS,
  MIN_WORKERS: C.OCR_WORKERS,
  MAX_WORKERS: C.OCR_WORKERS,
  THREADS_PER_WORKER: C.OCR_THREADS_PER_WORKER,
  MAX_PENDING_JOBS: C.QUEUE_MAX_PENDING,
  JOB_TIMEOUT: C.OCR_TIMEOUT_MS,
  MAX_IMAGE_SIZE: C.MAX_UPLOAD_BYTES,
  TEMP_DIRECTORY: C.TMP,

  // Ngưỡng bộ nhớ TOÀN MÁY (% RAM đang dùng)
  MEMORY_WARNING_PERCENT: int('VISION_MEM_WARN_PERCENT', 80),
  MEMORY_CRITICAL_PERCENT: int('VISION_MEM_CRIT_PERCENT', 92),
  // Node điều phối: PM2 tự restart ở 600MB → chặn nhận việc trước đó
  NODE_RSS_CRITICAL_MB: int('VISION_NODE_RSS_CRIT_MB', 500),
  // Mỗi worker Python (bình thường 400-800MB). Vượt → khởi động lại RIÊNG worker đó lúc rảnh.
  WORKER_RSS_LIMIT_MB: int('VISION_WORKER_RSS_LIMIT_MB', 3000),
  // Tổng RAM cho các worker OCR
  WORKERS_RSS_BUDGET_MB: int('VISION_WORKERS_RSS_BUDGET_MB', 16 * 1024),
  // Tối đa bao nhiêu lần bộ canh được khởi động lại worker trong 1 giờ (chống vòng lặp restart)
  WORKER_RESTART_LIMIT: int('VISION_WORKER_RESTART_LIMIT', 3),

  CPU_WARNING_PERCENT: int('VISION_CPU_WARN_PERCENT', 90),

  // Thư mục tạm + ổ đĩa
  TEMP_STORAGE_LIMIT_MB: int('VISION_TMP_LIMIT_MB', 1024),
  DISK_FREE_MIN_MB: int('VISION_DISK_FREE_MIN_MB', 2048),
  AUTO_CLEANUP: bool('VISION_AUTO_CLEANUP', true),

  // Cache kết quả /analyze (giá trị thật ở config.js)
  CACHE_TTL: C.CACHE_TTL_MS,
  // Job /analyze: sau khi client ĐÃ NHẬN kết quả thì xoá khỏi RAM sau bấy nhiêu ms (0 = xoá ngay; -1 = giữ như cũ)
  DELIVERED_JOB_TTL_MS: int('VISION_JOB_DELIVERED_TTL_MS', 15_000),

  SAMPLE_MS: int('VISION_GUARD_SAMPLE_MS', 2000),
  SLOW_SAMPLE_MS: int('VISION_GUARD_SLOW_SAMPLE_MS', 15_000),
};

module.exports = { OCR_OPTIMIZATION };
