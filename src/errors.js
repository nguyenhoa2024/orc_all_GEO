'use strict';
// Mã lỗi có cấu trúc — Lua dựa vào `code` để quyết định retry hay không.
class VisionError extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

const E = {
  UNAUTHORIZED:      (m = 'Thiếu hoặc sai API key')                 => new VisionError('VISION_UNAUTHORIZED', m, 401),
  NOT_FOUND:         (m = 'Không tìm thấy')                         => new VisionError('VISION_NOT_FOUND', m, 404),
  BAD_REQUEST:       (m)                                            => new VisionError('VISION_BAD_REQUEST', m, 400),
  UNSUPPORTED_MEDIA: (m = 'Chỉ nhận ảnh PNG, JPEG hoặc WEBP')       => new VisionError('VISION_UNSUPPORTED_MEDIA', m, 415),
  TOO_LARGE:         (m = 'Ảnh vượt quá dung lượng cho phép')       => new VisionError('VISION_TOO_LARGE', m, 413),
  DIMENSIONS:        (m = 'Kích thước ảnh vượt giới hạn')           => new VisionError('VISION_IMAGE_DIMENSIONS', m, 413),
  CORRUPT:           (m = 'Ảnh hỏng hoặc không đọc được')           => new VisionError('VISION_IMAGE_CORRUPT', m, 422),
  UPLOAD_TIMEOUT:    (m = 'Upload quá thời gian cho phép')          => new VisionError('VISION_UPLOAD_TIMEOUT', m, 408),
  UPLOAD_ABORTED:    (m = 'Client ngắt kết nối khi đang upload')    => new VisionError('VISION_UPLOAD_ABORTED', m, 499),
  QUEUE_FULL:        (retryMs = 1000)                               => new VisionError('VISION_QUEUE_FULL', 'Hàng đợi đầy, thử lại sau', 503, { retry_after_ms: retryMs }),
  QUEUE_TIMEOUT:     ()                                             => new VisionError('VISION_QUEUE_TIMEOUT', 'Chờ trong hàng đợi quá lâu', 503, { retry_after_ms: 2000 }),
  RATE_LIMITED:      (retryMs = 1000)                               => new VisionError('VISION_RATE_LIMITED', 'Gửi quá nhanh, chậm lại', 429, { retry_after_ms: retryMs }),
  OCR_TIMEOUT:       ()                                             => new VisionError('VISION_OCR_TIMEOUT', 'OCR quá thời gian', 504),
  OCR_FAILED:        (m = 'OCR lỗi')                                => new VisionError('VISION_OCR_FAILED', m, 500),
  AI_UNAVAILABLE:    (m = 'AI Vision không khả dụng')               => new VisionError('VISION_AI_UNAVAILABLE', m, 503),
  INTERNAL:          (m = 'Lỗi nội bộ')                             => new VisionError('VISION_INTERNAL', m, 500),
};

function toPayload(err) {
  if (err instanceof VisionError) return { success: false, error: { code: err.code, message: err.message, ...err.extra } };
  return { success: false, error: { code: 'VISION_INTERNAL', message: 'Lỗi nội bộ' } };
}

module.exports = { VisionError, E, toPayload };
