/**
 * PM2 — ORC_XXtouch Vision (process RIÊNG, cổng 3011). Chạy được trên Windows và Ubuntu.
 *   pm2 start ecosystem.config.js
 *   pm2 save
 * Gỡ: pm2 delete vision-ocr
 */
module.exports = {
  apps: [
    {
      name: 'vision-ocr',
      cwd: __dirname,
      script: 'src/server.js',
      exec_mode: 'fork',        // 1 process Node; song song nằm ở pool Python bên dưới
      instances: 1,
      autorestart: true,
      kill_timeout: 5000,
      // Node chỉ điều phối (~100MB). Worker Python là process con, không tính vào ngưỡng này.
      max_memory_restart: '600M',
      env: {
        VISION_PORT: '3011',
        VISION_OCR_WORKERS: '4',
        VISION_OCR_THREADS: '2',
        // Mọi phone gọi qua web đều tới từ 127.0.0.1 (chung 1 hạn mức) → nới giới hạn tốc độ; hàng đợi mới là lớp chặn thật
        VISION_RATE_PER_SEC: '2000',
        VISION_RATE_BURST: '4000',
        VISION_QUEUE_MAX: '600',
        VISION_QUEUE_WAIT_MS: '50000',   // < 60s timeout của web/phone
        VISION_AI_PROVIDER: 'off',   // đổi 'anthropic' sau khi đặt ANTHROPIC_API_KEY trong .env
      },
    },
  ],
};
