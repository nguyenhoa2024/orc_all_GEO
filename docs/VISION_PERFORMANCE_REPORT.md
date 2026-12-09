# VISION PERFORMANCE REPORT — ORC_XXtouch

Mọi số dưới đây là **đo thực tế** ngày 2026-11-28. Dữ liệu gốc nằm trong `bench/results/*.json`, có mẫu 5 giây một lần cho RSS, heap, external, arrayBuffers, CPU, độ trễ event loop, hàng đợi và file tạm. Không số nào được ước lượng hay giả lập, trừ phần AI (xem mục 5).

## 1. Môi trường

| Hạng mục | Giá trị |
|---|---|
| CPU | **Intel Xeon E5-2666 v3 @ 2.90 GHz**: 10 nhân vật lý / 20 luồng (Haswell, 2014, có AVX2, không có AVX-512) |
| RAM | 31,8 GB |
| OS / Node / Python | Windows 10 Pro for Workstations 19045 / Node 20.20.2 / Python 3.13.13 |
| Tải nền | Server 3001 và khoảng 13 app PM2 khác vẫn chạy song song trong suốt lúc đo |
| Client đo tải | `bench/load.js` chạy trên **cùng máy**, gọi `127.0.0.1:3011` |

> ⚠ **Khác môi trường mục tiêu** (8 nhân / 16 GB) của tài liệu quy trình: máy này nhiều luồng hơn nhưng CPU đời cũ và có hyper-threading. Cấu hình **4 worker × 2 luồng** dùng khoảng 8 luồng CPU nên gần với ngân sách 8 nhân nhất. Kết quả trên máy 8 nhân đời mới **chưa đo** và có thể khác.

## 2. Bộ ảnh

Bảy ảnh 1170×2532 (độ phân giải iPhone 12–14), do `bench/make_fixtures.py` vẽ bằng font hệ thống: màn hình đăng nhập Việt, Anh, Hàn, Thái, Trung, Nga, và màn hình chính tiếng Việt (bản JPEG). Mỗi ảnh có tiêu đề, 1–2 ô nhập, 1 nút và có thể có dòng báo lỗi. Dung lượng 32–111 KB.

> Đây là ảnh **sạch** (không icon, ảnh nền hay hiệu ứng mờ). Chi phí và độ chính xác trên màn hình app thật có thể khác. Ảnh có nhiều chữ hơn thì tốn thời gian gần như tỉ lệ với số ô chữ.

## 3. Độ chính xác OCR (`bench/ocr_check.js`)

31 dòng chữ kỳ vọng, chế độ `language=auto`:

| Lần đo | Khớp tuyệt đối | CER trung bình |
|---|---|---|
| Pipeline đầu tiên | 29/31 | 4,67% |
| **Sau khi sửa** (ngưỡng thử lại 0,95, coi chuỗi rỗng là điểm 0) | **30/31** | **0,31%** |

Dòng còn sai: tiếng Thái `เข้าสู่ระบบ` bị đọc thành `เข้าสูระบบ` (mất dấu thanh ่).

Tiếng Việt đúng 100% đủ dấu nhờ EasyOCR. **Chỉ dùng RapidOCR PP-OCRv6 thì không đạt được**, vì bảng ký tự của mô hình thiếu ậ ả ủ ạ ế ệ ọ…

## 4. Độ trễ một request (không tải, ms)

| Ảnh | `auto` | Có gửi `language` |
|---|---|---|
| Anh | 237 | ≈ 226 |
| Trung | 255 | – |
| Hàn | 640 | **278** |
| Thái | 540 | **219** |
| Nga | 650 | **304** |
| Việt (đăng nhập) | 828 | **590–710** (EasyOCR chiếm khoảng 490–560 ms) |
| Việt (màn hình chính, JPEG) | 433 | **317** |

CPU cho mỗi ảnh (đo `process_time`, sau khi tắt spin-wait của onnxruntime): Anh khoảng 0,38 giây CPU, Hàn khoảng 0,42, Việt khoảng 1,2.

## 5. Tải 100 thiết bị

### 5.1 Dồn tối đa (100 thiết bị gửi liên tục, 90 giây)

| | A: 4 worker, `auto` | B: 4 worker, có `language` | C: 8 worker, có `language` | **D: 8 worker, có `language`, tắt spin** |
|---|---|---|---|---|
| Ảnh hoàn thành / lỗi | 641 / 0 | 793 / 0 | 811 / 0 | **896 / 0** |
| **Thông lượng** | 6,06 ảnh/s | 7,69 ảnh/s | 7,97 ảnh/s | **8,94 ảnh/s** |
| Độ trễ P50 / P95 / P99 (s) | 16,2 / 17,4 / 17,8 | 12,8 / 13,6 / 14,1 | 12,5 / 13,8 / 14,9 | 10,8 / 12,8 / 13,2 |
| CPU toàn máy, cao nhất | 63% | 63% | 99,7% | 94,9% |
| Node RSS cao nhất | 53 MB | 57 MB | 53 MB | 59 MB |
| RAM worker Python | 2,5 GB | 2,5 GB | 5,0 GB | 4,9 GB |
| Event loop P99 / max | 37 / 56 ms | 38 / 53 ms | 76 / 123 ms | 42 / 56 ms |
| Hàng đợi chờ cao nhất | 96 | 96 | 92 | 92 |
| File tạm sau tải | 0 | 0 | 0 | 0 |

Diễn giải:

- Ở chế độ dồn tối đa, độ trễ cao là **do xếp hàng**: 100 máy chờ 4–8 worker. Hàng đợi giữ đúng giới hạn và không request nào bị lỗi.
- **Gửi kèm `language` tăng thông lượng 27%** (A sang B).
- **Tăng từ 4 lên 8 worker gần như không tăng thông lượng (C)** vì CPU đã đầy, do hyper-threading và spin-wait của onnxruntime.
- **Tắt spin-wait tăng thêm 12% (D)**. Trần thực tế của máy này với bộ ảnh trên (2/7 ảnh tiếng Việt) là khoảng **9 ảnh/giây**.

### 5.2 Soak 30 phút: 100 thiết bị, mỗi máy gửi rồi nghỉ 12 giây (E, 8 worker)

| Chỉ số | Kết quả |
|---|---|
| Thời lượng | 1.812 giây |
| Ảnh hoàn thành / lỗi / bị từ chối | **13.263 / 0 / 0** (100% HTTP 200) |
| Thông lượng trung bình | 7,32 ảnh/s (khoảng 80% trần) |
| **Độ trễ P50 / P95 / P99 / max** | **1,36 / 3,16 / 4,26 / 12,5 giây** |
| CPU trung bình / cao nhất | 77% / 98% |
| Event loop P99 trung bình / cao nhất | 38 / 67 ms |
| Hàng đợi chờ cao nhất | 56 (có đợt dồn khi nhiều máy gửi trùng lúc) |

**Bộ nhớ theo thời gian**, kiểm tra rò rỉ:

| t | Node RSS | heap used | external | arrayBuffers | Python (mọi worker) | Job trong RAM |
|---|---|---|---|---|---|---|
| 1 phút | 57,7 MB | 17,8 MB | 2,8 MB | 0,8 MB | 4.800 MB | 2.155 |
| 5 phút | 66,5 | 25,7 | 3,2 | 1,2 | 4.626 | 3.949 |
| 10 phút | 74,0 | 27,3 | 2,4 | 0,4 | 4.627 | **5.000** (chạm trần) |
| 15 phút | 76,6 | 31,0 | 2,5 | 0,5 | 4.600 | 5.000 |
| 20 phút | 76,5 | 32,2 | 2,9 | 0,9 | 4.727 | 5.000 |
| 25 phút | 74,9 | 27,5 | 2,3 | 0,3 | 4.602 | 5.000 |
| 30 phút | 76,0 | 32,5 | 2,9 | 0,9 | 4.604 | 5.000 |
| Sau tải 60 giây | 75,8 | 33,5 | – | – | 4.616 | 5.000 (hết hạn dần theo TTL) |

**Kết luận về bộ nhớ:**

- Node RSS và heap tăng trong 10 phút đầu, **đúng lúc kho job lấp đầy tới trần 5.000** (TTL 10 phút). Từ phút 10 đến phút 30 thì **đi ngang** (74–77 MB).
- `external` và `arrayBuffers` dao động quanh 2–3 MB và dưới 1 MB, tức không giữ Buffer ảnh.
- RAM worker Python ổn định quanh 4,6 GB (dao động ±100 MB, không có xu hướng tăng).
- File tạm về 0, hàng đợi về 0.
- **Không thấy dấu hiệu rò bộ nhớ** trong 30 phút. Mức heap ổn định khoảng 30 MB là do kho job có trần, không phải leak.

### 5.3 Kết luận năng lực

> Không có con số "đạt 100 thiết bị" chung chung, vì kết quả phụ thuộc vào **mỗi máy gửi bao lâu một ảnh**.

Trên **máy này** với bộ ảnh trên (đo thực):

- **100 thiết bị, mỗi máy gửi một ảnh rồi nghỉ khoảng 12 giây** (khoảng 7,3 ảnh/s): **đạt ổn định 30 phút**, P50 1,4 s, P95 3,2 s, 0 lỗi.
- **100 thiết bị gửi liên tục không nghỉ**: server không lỗi và không rò file hay bộ nhớ, nhưng mỗi ảnh phải chờ khoảng 11–13 giây. Trần khoảng 9 ảnh/s.

Muốn nhiều hơn mà không đổi phần cứng:

1. **Luôn gửi `language`**: +27% thông lượng. Với tiếng Việt, gửi `language=vi` bỏ được một lượt đọc thừa.
2. **Kiểm tra màu ngay trên máy** (`screen.is_colors`), chỉ gửi ảnh khi thật sự cần đọc chữ.
3. **Gửi `roi`** (chỉ vùng cần đọc): ít ô chữ hơn, chi phí giảm gần tỉ lệ.
4. Cache 5 giây cho ảnh giống hệt trên cùng thiết bị (mặc định bật, **bị tắt trong lúc đo**). Hữu ích cho các vòng chờ lặp lại.
5. Trên máy 8 nhân / 16 GB: đặt `VISION_OCR_WORKERS=4` (RAM OCR khoảng 2,5 GB). **Thông lượng trên máy đó chưa đo.**

## 6. AI Cloud

**Chưa đo AI thật**, vì không có API key trên máy. Mọi kịch bản AI trong test dùng provider `mock` với độ trễ giả lập 50–1.500 ms. Mock chỉ chứng minh pipeline hoạt động đúng: hàng đợi riêng, ngắt mạch, fallback chỉ dùng OCR, quy đổi toạ độ. **Mock không đại diện cho độ trễ hay chi phí AI thật.** Khi có key, chạy lại `bench/load.js --mode deep` để đo.

## 7. Kết quả test chức năng

`npm test`: **42/42 pass** (`node:test`, chạy server tạm ở cổng ngẫu nhiên, OCR/AI mock), gồm:

- PNG/JPEG/WEBP hợp lệ; file hỏng, MIME giả, "ảnh bom" khai báo 60000×60000 px; thiếu hoặc sai key.
- Hàng đợi đầy (503 kèm `Retry-After`); OCR quá giờ (worker bị kill và tự dựng lại).
- AI 500 liên tiếp làm mở mạch, AI 429 và timeout, đều fallback về OCR.
- Client ngắt giữa lúc upload; dọn file tạm khi thành công, thất bại và bị từ chối; job hết TTL.
- Hai thiết bị không đọc chéo job của nhau; quy đổi toạ độ ROI và toạ độ AI về ảnh gốc.
- Các thao tác màu theo chuẩn XXTouch; đăng ký và nhận diện màn hình mẫu; chặn `__proto__`.
- 120 job liên tiếp; parser multipart với chunk 1 byte đến 64 KB.

Ngoài ra:

- **Lua client chạy thật** (Lua 5.4 qua `lupa`) với server 3011: upload, long-poll, `findText` / `tapText` / `hasError`, cách ly thiết bị, sai key. Các hàm thuần (bỏ dấu, tìm chữ, quy đổi toạ độ) pass 13/13.
- **Tự phục hồi:** kill toàn bộ worker trong khi server đang chạy, tất cả tự dựng lại sau 9 giây.

**Chưa kiểm chứng:** chạy trên iPhone/XXTouch thật, đặc biệt `Vision.capture()`; OCR tiếng Ả Rập; AI thật; máy 8 nhân đời mới.
