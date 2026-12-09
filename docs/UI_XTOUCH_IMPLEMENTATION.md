# UI_XTOUCH_IMPLEMENTATION — Thay đổi trong ORC_XXtouch

**Nguồn duy nhất bị thay đổi:** `C:\ALL_CODE_BUIL_PC\ORC_XXtouch`.

- `C:\NODEJS\WEB-CONFIG` và server 3001 **không bị đụng**: không đọc, không gọi, không sửa. File mới duy nhất ở đó là báo cáo `UI_XTOUCH_AUDIT.md`, tạo ở bước audit.
- Thư mục ORC_XXtouch không dùng Git. Diff dưới đây so với **bản chụp toàn bộ source trước khi sửa** (lưu ở scratchpad của phiên), dùng `git diff --no-index --numstat`.

## 1. File sửa

| File | +/− dòng | Thay đổi |
|---|---|---|
| `public/vision_admin.html` | +615 / −175 | Viết lại UI: đăng nhập bằng cookie, connection manager SSE, tab **Thiết bị** và **Sự kiện**, drawer chi tiết, bảng vá theo dòng, sửa tràn ngang, `revokeObjectURL`, aria, bỏ Google Fonts |
| `src/server.js` | +142 / −18 | Route `/session`, `/devices/*`, `/events`, `/snapshot`, `/stream`. Xác thực bằng key **hoặc** cookie, kiểm tra Origin khi ghi bằng cookie. File tĩnh dùng cache, gzip, ETag và hỗ trợ `HEAD`. SSE không tính vào rate limit |
| `src/service.js` | +20 / −1 | Hook `onJob`: phát `vision.job.created/updated/completed/failed` |
| `src/metrics.js` | +38 / −13 | Một bộ lấy mẫu 5 giây: `snapshot()` chỉ đọc, đếm thư mục tạm bằng I/O bất đồng bộ (audit U5) |
| `src/config.js` | +11 | Biến `VISION_HUB_*` và `VISION_SESSION_TTL_MS` |
| `client/VisionClient.lua` | +149 / −6 | `device_id` ổn định lưu file, `tick`, `heartbeat`, `setStatus`, `log`, `error`, `progress`, `flush`, `sendScreenshot`, giãn nhịp khi mất mạng |
| `python/ocr_worker.py` | +2 / −1 | Lúc khởi động chạy thử EasyOCR một lần (audit U10) |
| `tests/api.test.js` | +2 / −1 | Kiểm tra file tạm trực tiếp trên đĩa (metrics giờ lấy mẫu) |

## 2. File mới

| File | Dòng | Mục đích |
|---|---|---|
| `src/hub.js` | 332 | Registry, heartbeat, event bus, SSE, chống trùng và sai thứ tự, lọc secret, ảnh có TTL, lưu metadata thiết bị vào `storage/devices.json` mỗi 30 giây |
| `src/session.js` | 39 | Phiên cookie (chỉ lưu hash SHA-256 của session id) |
| `tests/hub.test.js` | 192 | 13 test Hub, phiên đăng nhập và lọc secret |
| `bench/devices.js` | 161 | Mô phỏng N thiết bị và M tab UI, đo độ trễ, trùng và thiếu sự kiện |
| `docs/UI_XTOUCH_*.md` | – | Tài liệu thiết kế, API, triển khai, kiểm thử |

## 3. Sửa lỗi từ audit (`UI_XTOUCH_AUDIT.md`)

| # | Trạng thái | Cách sửa |
|---|---|---|
| U1 tràn ngang 390 px | ✅ | Header tự xuống dòng, bảng bọc `overflow-x`, `minmax(0,1fr)`, ẩn cột phụ trên mobile. Đo `scrollWidth` = viewport ở 14 ảnh chụp |
| U2 key trong localStorage/URL | ✅ | Cookie HttpOnly + SameSite=Strict, `?key=` đổi sang cookie rồi xoá khỏi URL, dọn `vision_key` cũ |
| U3 vẽ lại toàn bộ bảng | ✅ | Vá theo khoá + `requestAnimationFrame` |
| U4 rò object URL | ✅ | `revokeObjectURL` khi thay hoặc đóng. Sau 200 vòng còn đúng 2 URL đang hiển thị |
| U5 `/stats` làm méo số liệu khi nhiều tab | ✅ | Bộ lấy mẫu nội bộ, `snapshot()` chỉ đọc |
| U6 không có retry hay loading | ✅ | Skeleton, banner, nút thử lại, giãn nhịp khi lỗi |
| U7 không gzip/ETag, `readFileSync` mỗi request | ✅ | Cache RAM + gzip + ETag/304 + HEAD. Trang mới 72,9 KB (thêm 2 tab và realtime), **truyền đi 22,1 KB** khi gzip (bản cũ truyền 37,7 KB không nén). Lần tải sau trả 304 |
| U8 aria | ✅ | `aria-label`, `aria-current`, `aria-live`, label ẩn cho input |
| U9 cảnh báo ô mật khẩu ngoài form | ✅ | Ô key nằm trong `<form>` kèm username ẩn |
| U10 request OCR đầu tiên chậm 4,3 giây | ✅ (code) | Chạy thử EasyOCR lúc khởi động. Chưa đo lại trên production vì chưa restart |
| U11 không có khái niệm thiết bị | ✅ | Hub + Lua 2.0 |
| U12 không có realtime | ✅ | SSE |

## 3b. Bỏ API key (yêu cầu bổ sung: "đang dùng local")

- `VISION_AUTH` mặc định là **`off`**: không cần key, không có màn đăng nhập hay nút đăng xuất. Script Lua không cần `key`.
- Bù lại, server chỉ nhận **máy này và mạng LAN riêng** (`src/netutil.js`, có unit test cho cả IP hợp lệ lẫn IP ngoài). Request ghi từ trình duyệt có `Origin` lạ thì bị chặn.
- Bật lại bằng `VISION_AUTH=on`. Khi đó key và cookie phiên hoạt động như mục 3.
- ⚠ Khi tắt xác thực, **mọi máy trong LAN** đều xem và dùng được API (gửi ảnh OCR, xem log và ảnh thiết bị). Không mở cổng 3011 ra Internet hay qua tunnel khi để `off`.

## 4. Tương thích ngược

- Mọi API Vision cũ (`/analyze`, `/jobs/:id`, `/ocr`, `/color/*`, `/compare`, `/screens*`, `/health`, `/stats`) **giữ nguyên hợp đồng**. Có 42 test cũ vẫn pass.
- `?key=` trên API vẫn được chấp nhận (cho script cũ).
- `VisionClient.lua` cũ vẫn chạy được với server mới. `VisionClient.lua` 2.0 giữ nguyên mọi hàm cũ.
- Một thay đổi hành vi: khi script **không** truyền `device_id`, bản 2.0 dùng ID ổn định đọc từ file thay vì `"xxt-" .. os.time()` hay UDID. Job vẫn đọc được vì cùng một ID trong suốt lần chạy.

## 5. Trạng thái triển khai

- Production `vision-ocr` (PM2 id 16, cổng 3011) **vẫn đang chạy bản cũ**. **Chưa restart**, theo quy tắc "không tự ý restart production".
- Mọi thứ đã kiểm chứng trên server test **cổng 3911** (thư mục lưu trữ tạm riêng), cùng source.
- Để áp dụng: `pm2 restart vision-ocr`. Các job đang chờ trong RAM sẽ mất (client tự gửi lại khi gặp 404 hoặc expired). Danh sách thiết bị được giữ qua `storage/devices.json`.
- Quay lại bản cũ (rollback): bản gốc của 8 file ở mục 1 được lưu tại **`backup\pre_ui_xtouch\`**. Chép đè lại chúng, xoá `src/hub.js` và `src/session.js`, rồi `pm2 restart vision-ocr`.
