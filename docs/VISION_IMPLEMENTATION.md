# VISION IMPLEMENTATION — ORC_XXtouch

## 1. Bối cảnh và quyết định

| Câu hỏi | Kết luận |
|---|---|
| Server 3001 có cơ chế plugin hoặc hook không? | **Không.** Audit (`C:\NODEJS\WEB-CONFIG\VISION_AUDIT.md`): toàn bộ route nằm trong một chuỗi `if` của `sever-config.js`, không có `require` động, `admin.html` được nạp vào RAM lúc khởi động |
| Tích hợp vào 3001 thế nào? | **Không tích hợp.** Người dùng chọn build server riêng tại `C:\ALL_CODE_BUIL_PC\ORC_XXtouch` |
| File của 3001 bị sửa không? | **Không.** Đã kiểm chứng bằng manifest SHA256 (xem mục 6) |

## 2. Kiến trúc

```text
 iPhone (XXTouch Lua)                     Trang quản trị (/vision_admin)
        │  HTTP raw body / multipart             │
        ▼                                        ▼
┌───────────────────────── Node 20 (1 process, không thêm package npm) ─────────────────────────┐
│ server.js   router · xác thực key (timing-safe) · rate limit theo IP · long-poll ?wait=        │
│ multipart.js  nhận upload STREAM → file tạm ngẫu nhiên (giới hạn byte/field/thời gian)         │
│ image.js    kiểm signature PNG/JPEG/WEBP + đọc kích thước từ header (chống "ảnh bom")          │
│ service.js  điều phối: hàng đợi OCR → màn hình mẫu → (AI nếu cần, có breaker) → normalizer     │
│ queue.js    bounded queue (concurrency, max pending, wait timeout, huỷ khi client ngắt)       │
│ store.js    JobStore (TTL, tách theo device) · ResultCache (TTL + trần entry/byte)             │
│ breaker.js  circuit breaker cho AI · metrics.js  RSS/heap/ELD/P50-P99                          │
└──────────────┬───────────────────────────────────────────────────┬────────────────────────────┘
               │ JSON-lines qua stdin/stdout                        │
     ┌─────────▼──────────┐  × N worker (thường trú)      ┌──────────▼──────────┐ × 1 (thread pool)
     │ python/ocr_worker  │  ưu tiên CPU Below Normal      │ python/ai_worker    │
     │ RapidOCR + EasyOCR │                                │ SDK anthropic       │
     │ thao tác màu (cv2) │                                │ structured output   │
     └────────────────────┘                                └─────────────────────┘
```

- **Một process Node** chỉ điều phối I/O, không làm việc CPU nặng. Event loop P99 khoảng 35 ms dưới tải, xem báo cáo hiệu năng.
- **Worker Python thường trú:** nạp mô hình một lần. Không tạo process mới cho từng request.
  - Worker treo quá `VISION_OCR_TIMEOUT_MS` thì bị kill cả cây tiến trình (`taskkill /T`, vì `python.exe` của venv là launcher), sau đó tự khởi động lại với backoff tăng dần.
  - Worker chết thì request đang chạy trên nó bị reject có mã lỗi, và worker được dựng lại.
- **AI tách khỏi CPU:** AI là I/O nên dùng hàng đợi riêng (giới hạn `VISION_AI_CONCURRENCY`) và một worker riêng chạy thread pool. AI chậm không chặn OCR.

## 3. Pipeline OCR (đã benchmark trên chính máy chủ)

| Bước | Engine | Lý do chọn (đo thực tế) |
|---|---|---|
| Tìm vị trí chữ (det) | RapidOCR **PP-OCRv6 tiny**, cạnh dài giới hạn 736 px | 145 ms so với 1.020 ms của bản `small` mặc định. Vẫn bắt đủ dòng chữ trên ảnh thử đa ngôn ngữ |
| Đọc chữ chính (rec) | RapidOCR **PP-OCRv6 small** | Trung, Nhật, Anh và khoảng 50 ngôn ngữ Latin, độ tin cậy 0,98–1,00 |
| Đọc theo hệ chữ | RapidOCR PP-OCRv5: `korean`, `th`, `cyrillic`, `arabic` (thêm `devanagari`, `el`, `ta`, `te`, `ka` khi gửi `language`) | Đọc từng ô chỉ khoảng 25 ms. Hàn 1,00, Thái 0,95, Nga 0,98 |
| Tiếng Việt | **EasyOCR `vi`** | Bảng ký tự của PP-OCRv6 (cả tiny, small, medium) **thiếu** ậ ả ủ ạ ế ệ ọ…, nên "Đăng nhập" bị đọc thành "Đăng nhp". EasyOCR đọc đúng 100% trên ảnh mẫu |

Luồng xử lý:

1. Tìm vị trí chữ một lần, ra các ô chữ với toạ độ theo ảnh gốc (đã cộng offset nếu có `roi`).
2. Đọc chữ trên từng ô:
   - Có `language` thuộc nhóm hệ chữ riêng: dùng thẳng mô hình của hệ chữ đó.
   - `language=vi`: bỏ lượt v6, đọc bằng EasyOCR. Ô nào EasyOCR không đọc được (chữ Hán lẫn vào…) thì đọc lại bằng v6.
   - `auto`: đọc bằng v6. Ô có điểm dưới 0,95 thì thử các mô hình phụ, giữ điểm cao nhất. Hệ chữ nào đã đúng trong ảnh thì được thử trước cho các ô sau, đạt từ 0,9 trở lên thì dừng sớm.
3. Tự nhận ra tiếng Việt khi chưa có gợi ý: thấy ký tự đặc trưng (ă đ ơ ư) thì các ô Latin được đọc lại bằng EasyOCR.
4. Chuẩn hoá Unicode NFC, sắp xếp từ trên xuống dưới, trái sang phải, bỏ ô rỗng. Lưu ý: mô hình đôi khi trả chuỗi rỗng kèm điểm 0,98, nên chuỗi rỗng được coi là điểm 0.

## 4. Màu (XXTouch)

- Mọi thao tác điểm ảnh làm bằng OpenCV/NumPy trong worker (giải mã PNG, JPEG, WEBP). Màu trả về dạng `0xRRGGBB`, độ giống 1..100 quy ra sai lệch mỗi kênh `(100 − sim) × 2.55`.
- `find_color` dùng mask vector hoá cho điểm gốc, rồi lần lượt AND với mask của các điểm offset. Trên ảnh 1170×2532 chạy hết vài chục ms.
- `signature` chọn điểm nằm gần biên (Canny, giãn 9×9) nhưng trong vùng màu phẳng 3×3, để bộ điểm ổn định khi ảnh lệch 1 px. Kết quả có sẵn chuỗi Lua.
- Kiểm tra màu thường ngày **nên làm trên máy** bằng `screen.is_colors` / `screen.find_color`. Server chỉ dùng để tạo bộ điểm, nhận diện màn hình mẫu và chẩn đoán.

## 5. AI Cloud

- `python/ai_worker.py` dùng **SDK Python chính thức `anthropic`**. Model mặc định `claude-opus-5-5`, effort `medium` (cấu hình được).
- **Structured output** (`output_config.format` dạng `json_schema`, `additionalProperties: false`) nên kết quả luôn đúng schema.
- **Server-side fallback** (`betas=["server-side-fallback-2026-07-01"]`, `fallbacks="default"`) được bật mặc định: khi model từ chối, API tự chạy lại trên model dự phòng. Tắt bằng `VISION_AI_FALLBACK=off`.
- SDK tự retry lỗi tạm thời (429, 5xx, lỗi kết nối) với backoff, tối đa 2 lần. Lỗi 4xx không retry.
- Có xử lý `stop_reason = refusal` và `max_tokens`.
- Circuit breaker: lỗi provider liên tiếp từ `VISION_AI_BREAKER_FAILS` lần thì mở mạch trong khoảng cooldown. Khi đó job vẫn hoàn thành với OCR, kèm `warnings: VISION_AI_UNAVAILABLE`. Lỗi do chính request (refusal, bad request) không tính vào breaker.
- Ảnh gửi AI được thu nhỏ (cạnh dài tối đa 1568 px, JPEG chất lượng 88). Danh sách OCR gửi kèm cũng được quy đổi sang toạ độ ảnh thu nhỏ. Toạ độ AI trả về được nhân ngược về ảnh gốc.
- System prompt yêu cầu chỉ báo điều nhìn thấy được, thiếu bằng chứng thì trả `uncertain` hoặc `unknown`.
- **Trạng thái:** mặc định `VISION_AI_PROVIDER=off`. **Chưa gọi AI thật**: máy không có API key. Mọi test AI chạy bằng provider `mock`.

## 6. File được tạo

Toàn bộ là file **mới** trong `C:\ALL_CODE_BUIL_PC\ORC_XXtouch`, thư mục ban đầu trống:

| File | Mục đích |
|---|---|
| `src/server.js`, `config.js`, `errors.js`, `multipart.js`, `image.js`, `queue.js`, `pool.js`, `breaker.js`, `store.js`, `screens.js`, `normalizer.js`, `service.js`, `metrics.js` | Server Node |
| `python/ocr_worker.py`, `python/ai_worker.py` | Worker |
| `public/vision_admin.html` | Trang quản trị |
| `client/VisionClient.lua` | Thư viện XXTouch |
| `tests/*.test.js`, `tests/helpers.js` | 42 test (`node:test`, không thêm dependency) |
| `bench/load.js`, `bench/ocr_check.js`, `bench/make_fixtures.py`, `bench/fixtures/*`, `bench/results/*.json` | Benchmark, kiểm tra độ chính xác và số liệu đo được |
| `package.json` (không có dependency), `ecosystem.config.js`, `.env.example`, `.gitignore`, `docs/*.md` | Cấu hình và tài liệu |

Ở `C:\NODEJS\WEB-CONFIG` chỉ có **một** file mới là `VISION_AUDIT.md` (Giai đoạn A). File đó không thay đổi gì của server.

**Dependency thêm vào:** không có package npm nào. Thư viện Python nằm trong `.venv` riêng: `rapidocr`, `onnxruntime`, `python-bidi`, `easyocr`, `torch`/`torchvision` bản CPU, `anthropic`. Lý do:
- RapidOCR: OCR nhanh, nhiều hệ chữ.
- EasyOCR: tiếng Việt đủ dấu, kéo theo torch.
- python-bidi: chữ viết phải sang trái (Ả Rập).
- anthropic: SDK chính thức cho AI.

## 7. Chưa kiểm chứng hoặc hạn chế đã biết

- **Chưa chạy trên iPhone/XXTouch thật.** Riêng `Vision.capture()` (chụp màn hình ra file) **chưa xác nhận** API có trên bản XXTouch đang dùng. Script cũ có ghi chú "screen.image … gốc không có → crash", nên hàm này bọc `pcall` và thử nhiều cách. Cần chạy `Vision.selftest()` trên một máy.
- **Ả Rập:** chưa kiểm chứng. Ảnh thử do PIL vẽ không xếp chữ phải sang trái đúng (thiếu libraqm), nên không dùng làm thước đo được.
- **Thái:** đôi khi mất dấu thanh nhỏ (ví dụ `สู่` thành `สู`).
- **AI thật:** chưa gọi. Độ trễ và chi phí AI trong báo cáo đều là **mock**.
- Ảnh mẫu là ảnh **vẽ bằng font**, sạch hơn ảnh chụp màn hình thật (không có icon, ảnh nền, hiệu ứng mờ). Độ chính xác trên app thật có thể thấp hơn. Nên thu một bộ ảnh thật để đo lại bằng `bench/ocr_check.js`.
- Job store nằm trong RAM của một process: restart là mất các job đang chờ. Client gửi lại khi gặp `404` hoặc `expired`.
