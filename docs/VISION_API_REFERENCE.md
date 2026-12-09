# VISION API REFERENCE — ORC_XXtouch (cổng 3011)

Base URL: `http://<IP_MÁY_CHỦ>:3011/api/v1/vision`

Server này **độc lập** với server cấu hình ở cổng 3001: process, cổng, dữ liệu và API key đều riêng.

## Xác thực

Mọi endpoint (trừ `GET /health` bản rút gọn) cần API key:

- Header `X-Vision-Key: <key>` (khuyên dùng), hoặc
- Query `?key=<key>`.

Key lấy từ biến môi trường `VISION_API_KEY`. Nếu không đặt biến này, server tự sinh key ở lần chạy đầu và lưu vào `storage/api-key.txt`. Key rỗng **không** được cho qua.

## Gửi ảnh

Mọi endpoint nhận ảnh chấp nhận một trong hai cách:

1. **Raw body (khuyên dùng cho XXTouch):** `Content-Type: application/octet-stream` (hoặc `image/png`), body là nội dung file ảnh. Tham số khác truyền qua query string.
2. **multipart/form-data:** field file `image` (với `/compare` thêm `image_b`), các tham số khác là field text hoặc query.

Server nhận dạng ảnh bằng **signature thật** (PNG, JPEG, WEBP), không tin `Content-Type` hay đuôi file.

| Giới hạn | Mặc định | Biến môi trường |
|---|---|---|
| Dung lượng file | 15 MB | `VISION_MAX_UPLOAD_BYTES` |
| Mỗi cạnh ảnh | 10.000 px | `VISION_MAX_DIMENSION` |
| Tổng pixel | 40 triệu | `VISION_MAX_PIXELS` |
| Thời gian upload | 30 giây | `VISION_UPLOAD_TIMEOUT_MS` |
| Tốc độ mỗi IP | 30 req/s (burst 60) | `VISION_RATE_PER_SEC`, `VISION_RATE_BURST` |

## Hệ toạ độ

- Mọi `x, y, width, height` là **pixel của ảnh gửi lên (ảnh gốc)**, gốc toạ độ ở góc trên bên trái.
- Khi gửi `roi`, toạ độ trả về **vẫn theo ảnh gốc** (server đã cộng offset vùng cắt).
- Khi AI phân tích, ảnh được thu nhỏ (cạnh dài tối đa 1568 px). Server tự quy đổi toạ độ AI về ảnh gốc.
- `image.width/height` luôn trả kèm. Nếu ảnh gửi lên đã thu nhỏ so với màn hình thật, Lua quy đổi bằng `Vision.toDevice()`.
- Ảnh JPEG có EXIF xoay: server xoay theo EXIF trước khi xử lý, và toạ độ tính theo ảnh **sau khi xoay**. Ảnh chụp màn hình iPhone dạng PNG không gặp trường hợp này.

---

## POST /analyze

Tạo job phân tích (OCR, nhận diện màn hình, AI khi cần). Trả `job_id` ngay, hoặc chờ sẵn kết quả nếu có `wait`.

| Tham số | Ý nghĩa |
|---|---|
| `mode` | `ocr` (chỉ OCR) · `auto` (mặc định; gọi AI khi OCR yếu, khi `expected_screen` không khớp hoặc khi có `question`) · `ai` / `deep` (luôn gọi AI) |
| `language` | `auto` (mặc định) · `vi` · `en` · `zh` · `ja` · `ko` · `th` · `ru` · `ar` · `hi` · `el` … Gửi đúng ngôn ngữ sẽ **nhanh hơn rõ rệt** (xem báo cáo hiệu năng) |
| `roi` | JSON `[x1, y1, x2, y2]`: chỉ OCR vùng này |
| `device_id` | Định danh máy (`[A-Za-z0-9_-.:]`, tối đa 64 ký tự). **Job chỉ đọc được bởi đúng `device_id` đã tạo nó.** Thiếu thì phạm vi là IP gửi |
| `task_id` | Mã tác vụ của script, trả lại nguyên văn |
| `expected_screen` | Tên màn hình script đang mong đợi |
| `question` | Câu hỏi tự do cho AI (tối đa 500 ký tự) |
| `wait` | Số ms server chờ sẵn kết quả (tối đa `VISION_WAIT_MAX_MS`, mặc định 25.000). `0` = trả job ngay |

Kết quả: HTTP 200 nếu đã xong, 202 nếu còn đang xử lý.

```json
{ "success": true, "job_id": "vision_mwzy3r2od7672bd9510c", "status": "queued" }
```

Trạng thái job: `queued` → `processing` → `completed` | `failed`. Sau TTL (mặc định 10 phút) job thành `expired`.

## GET /jobs/:id?device_id=…&wait=ms

Lấy trạng thái hoặc kết quả. `wait` là long-poll: server giữ kết nối tới khi job xong hoặc hết `wait`. Nhờ vậy client **không cần poll dồn dập**.

Sai `device_id` → 404, kể cả khi job tồn tại.

### Schema kết quả (`result`)

```json
{
  "screen": { "name": "login_vi", "confidence": 0.97, "source": "template", "candidates": [] },
  "image": { "width": 1170, "height": 2532, "orientation": "portrait", "format": "png" },
  "ocr": {
    "items": [
      { "text": "Tiếp tục", "x": 457, "y": 1376, "width": 256, "height": 81,
        "confidence": 0.63, "engine": "easyocr:vi", "box": [[457,1376],[713,1376],[713,1457],[457,1457]] }
    ],
    "language": "vi", "engine": "rapidocr+easyocr", "roi": null
  },
  "ui": { "elements": [] },
  "errors": [
    { "type": "text_error", "source": "ocr", "message": "Mật khẩu không đúng, vui lòng thử lại",
      "evidence": "Mật khẩu không đúng, vui lòng thử lại", "x": 100, "y": 1095, "width": 900, "height": 60, "confidence": 0.62 }
  ],
  "analysis": { "status": "error", "cause": "Màn hình hiển thị thông báo lỗi (OCR)", "evidence": ["…"], "recommendation": null },
  "suggested_action": { "type": "none", "reason": "Insufficient evidence" },
  "ai": { "used": false, "model": null, "latency_ms": null, "skipped_reason": "MODE_OCR" },
  "warnings": [],
  "timing": { "queue_wait_ms": 1, "ocr_ms": 727, "total_ms": 731, "ocr_detail": { "det_ms": 66, "rec_ms": 153, "vi_ms": 472 } }
}
```

| Trường | Quy ước |
|---|---|
| `screen.source` | `template` (khớp màn hình mẫu đã đăng ký) · `ai` · `null` (`unknown`) |
| `confidence` | 0..1, lấy từ engine, không tự bịa |
| `errors[]` | Chỉ chứa lỗi **có bằng chứng**: chữ báo lỗi do OCR đọc được (`source: "ocr"`, từ khoá đa ngôn ngữ) hoặc lỗi AI thấy trong ảnh (`source: "ai"`) |
| `analysis.status` | `ok` · `error` · `warning` · `uncertain`. Thiếu bằng chứng thì luôn là `uncertain` |
| `suggested_action.type` | `none` · `tap` (kèm `x,y` theo ảnh gốc) · `wait` · `retry` · `back` · `input_text` (kèm `text`) · `scroll` · `restart_app` · `manual_check` |
| `ai.skipped_reason` | `MODE_OCR` · `OCR_SUFFICIENT` · `AI_DISABLED` · `AI_CIRCUIT_OPEN` · mã lỗi provider (`AI_TIMEOUT`, `AI_RATE_LIMITED`, `AI_PROVIDER_5xx`…) |
| `warnings[]` | Ví dụ `VISION_AI_UNAVAILABLE`: AI lỗi hoặc đang ngắt mạch, kết quả chỉ có OCR |

## POST /ocr

OCR đồng bộ (để chẩn đoán), cùng tham số `language`, `roi`. Trả `{ image, items, language, engine, timing }`.

## Màu (quy ước XXTouch)

Màu là số nguyên `0xRRGGBB`. Mỗi điểm trả kèm `hex` dạng chuỗi `"0xff0000"`. **Độ giống** `similarity` 1..100: sai lệch tối đa mỗi kênh R/G/B = `(100 − similarity) × 2.55`. Một điểm có thể kèm độ lệch riêng ở phần tử thứ tư: `[x, y, màu, độ_lệch]`.

| Endpoint | Tham số | Trả về |
|---|---|---|
| `POST /color/points` | `points=[[x,y],…]` (tối đa 500) | `points[]: {x, y, color, hex}`, điểm ngoài ảnh có `error: "OUT_OF_BOUNDS"` |
| `POST /color/is` | `spec=[[x,y,"0xRRGGBB"],…]`, `similarity` | `match` (tất cả điểm khớp) + chi tiết từng điểm (`actual`, `max_channel_diff`) |
| `POST /color/find` | `spec` (điểm đầu là gốc; các điểm sau tính **offset so với điểm đầu**, giống `screen.find_color`), `similarity`, `region=[x1,y1,x2,y2]`, `max_results` | `found`, `x`, `y` (vị trí điểm gốc, `-1` nếu không thấy), `results[]`, `total_matches` |
| `POST /color/dominant` | `region`, `k` (1..16) | `colors[]: {color, hex, ratio}` |
| `POST /color/signature` | `points` (6..120), `region` | Bộ điểm ổn định (gần biên, nằm giữa vùng màu phẳng 3×3) + chuỗi `lua` dán thẳng vào script |

> Kiểm tra màu thông thường nên làm **ngay trên máy** bằng `screen.is_colors` / `screen.find_color` (vài mili giây, không cần mạng). Các endpoint màu trên server dùng để **tạo** bộ điểm và chẩn đoán.

## POST /compare

multipart gồm `image` và `image_b`, tham số `similarity` (mặc định 95). Nếu khác kích thước, `image_b` được resize theo `image`.

Trả `changed_ratio` (0..1), `similarity` (%), `changed_box` (hình chữ nhật bao vùng thay đổi, `null` nếu giống hệt).

## Màn hình mẫu

| Endpoint | Ý nghĩa |
|---|---|
| `POST /screens` (`name`, `points`=32, `similarity`=90, `region`) | Đăng ký ảnh mẫu. Server sinh bộ điểm màu và trả kèm `lua` |
| `GET /screens` · `GET /screens/:name` | Danh sách · chi tiết |
| `DELETE /screens/:name` (hoặc `POST /screens/:name/delete`) | Xoá |
| `POST /screens/match` | So ảnh với mọi mẫu, trả `best` + `scores` |

`/analyze` tự so ảnh với các màn hình mẫu. Khớp từ 85% trở lên thì `screen.name` lấy từ mẫu. Ảnh khác độ phân giải với mẫu thì toạ độ điểm được co giãn tương ứng.

## Vận hành

| Endpoint | Ý nghĩa |
|---|---|
| `GET /health` | Không có key: `{status}`. Có key: thêm trạng thái OCR/AI. HTTP 503 khi chưa có worker OCR nào sẵn sàng |
| `GET /stats` | Hàng đợi, pool, breaker, job, cache, bộ nhớ (RSS/heap/external/arrayBuffers), độ trễ event loop, latency P50/P95/P99, số file tạm |
| `GET /jobs` | 100 job gần nhất (cho trang quản trị) |
| `GET /vision_admin` | Trang quản trị (ngoài prefix API) |
| `GET /client/VisionClient.lua` | Tải thư viện Lua |

## Mã lỗi

Mọi lỗi có dạng `{ "success": false, "error": { "code": "...", "message": "...", "retry_after_ms": 1000? } }`.

| HTTP | `code` | Retry? |
|---|---|---|
| 400 | `VISION_BAD_REQUEST` | Không, sửa tham số |
| 401 | `VISION_UNAUTHORIZED` | Không |
| 404 | `VISION_NOT_FOUND` | Không |
| 408 | `VISION_UPLOAD_TIMEOUT` | Có |
| 413 | `VISION_TOO_LARGE`, `VISION_IMAGE_DIMENSIONS` | Không, gửi ảnh nhỏ hơn hoặc dùng `roi` |
| 415 | `VISION_UNSUPPORTED_MEDIA` | Không |
| 422 | `VISION_IMAGE_CORRUPT` | Không |
| 429 | `VISION_RATE_LIMITED` | Có, sau `retry_after_ms` |
| 503 | `VISION_QUEUE_FULL`, `VISION_QUEUE_TIMEOUT` | Có, sau `retry_after_ms` (có cả header `Retry-After`) |
| 504 | `VISION_OCR_TIMEOUT` | Có, nhưng tối đa 1–2 lần |
| 500 | `VISION_OCR_FAILED`, `VISION_INTERNAL` | Có, có giới hạn |

Job `failed` mang `error` theo cùng bảng mã. Job `expired` có `error.code = "VISION_JOB_EXPIRED"`.
