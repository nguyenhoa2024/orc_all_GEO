# UI_XTOUCH_TEST_REPORT — Kiểm thử UI 3011 và đồng bộ XXTouch

Đo ngày 2026-11-28. Dữ liệu gốc: `bench/results/H_*.json` / `.log`.

- **Môi trường:** Xeon E5-2666 v3 (10 nhân / 20 luồng), 31,8 GB RAM, Windows 10, Node 20.20.2. Client giả lập chạy trên **cùng máy**.
- Các bài đo chạy trên **server test cổng 3911** (cùng source, thư mục lưu trữ tạm riêng), không đụng production 3011.
- **Không có iPhone hay XXTouch thật** trong môi trường này. Thiết bị được giả lập bằng Node (`bench/devices.js`). `VisionClient.lua` chạy trên **Lua 5.4 thật** (lupa) với HTTP thật, nhưng **chưa xác nhận trên XXTouch thật**.

## 1. Test tự động: `npm test` → 57/57 pass

- 42 test Vision cũ: hợp đồng API giữ nguyên.
- 13 test Hub: heartbeat, online/offline, trùng, sai thứ tự (kể cả heartbeat gửi trước lô event), lọc secret, ảnh và TTL, ảnh kèm `analyze`, phát lại SSE theo `Last-Event-ID`, `resync` khi vượt bộ đệm, `device_id` không hợp lệ.
- Phiên cookie, chống CSRF, gzip/ETag/HEAD.
- Chế độ `VISION_AUTH=off`, và bộ lọc IP LAN được unit test riêng (test qua 127.0.0.1 thì luôn qua, nên phải test hàm lọc trực tiếp).

## 2. Lua client 2.0 (Lua 5.4 thật ↔ server thật)

14/14 mục pass:
- `device_id` ổn định (sinh một lần, lưu file, chạy lại dùng lại đúng ID).
- `tick()` gửi heartbeat và đẩy log; `setStatus` được áp dụng; secret trong log bị ẩn.
- 25 log chỉ tốn 1 request gửi theo lô.
- **Mất mạng: script không bị treo (0,00 giây)**. Có mạng lại thì gửi bù đủ 5/5 log, 0 `event_id` trùng.
- `sendScreenshot` kèm `analyze`: có ảnh và job Vision gắn đúng thiết bị.
- Script chạy lại (`boot_id` mới) vẫn được nhận.

**Lỗi đã tìm và sửa nhờ test này:**
1. Khi mất mạng, LuaSocket trả `code` là chuỗi, nên cơ chế giãn nhịp không kích hoạt.
2. Heartbeat gửi trước lô event đang xếp hàng làm các event đó bị đánh dấu sai thứ tự (trước khi sửa: 3 event bị đánh dấu oan, sau khi sửa: 0).

## 3. Đồng bộ nhiều thiết bị (60 giây mỗi mức, nhịp thực tế)

Cấu hình: heartbeat 15 giây, log khoảng 5 giây, ảnh khoảng 120 giây, 3 tab UI tự kết nối lại khoảng mỗi 20 giây, 5% lô gửi lại (trùng), 5% lô đảo thứ tự.

| Thiết bị | Req/s | Event mỗi tab UI | **Trùng / thiếu ở UI** | Kết nối lại | Thiết bị → UI P50 / P95 / P99 | RSS cao nhất | Event loop P99 |
|---|---|---|---|---|---|---|---|
| 1 | 0,2 | 61 | **0 / 0** | 7 | 121 / 182 / 182 ms | 43,7 MB | 40 ms |
| 10 | 2,6 | 336 | **0 / 0** | 8 | 127 / 214 / 340 ms | 43,6 MB | 41 ms |
| 30 | 7,2 | 1.131 | **0 / 0** | 7 | 111 / 208 / 471 ms | 43,3 MB | 41 ms |
| 100 | 24,9 | 3.852 | **0 / 0** | 7 | 120 / 213 / 716 ms | 46,6 MB | 41 ms |
| **100, ép tải ×15** (hb 1 s, log 0,33 s, ảnh 20 s, 5 tab) | **399** | 65.980 | **0 / 0** | 25 | 119 / 215 / 617 ms | 93,3 MB | 40 ms, CPU Node ≤ 9,1% |

## 4. Soak 30 phút: 100 thiết bị + 5 tab UI (kết nối lại khoảng mỗi 60 giây)

| Chỉ số | Kết quả |
|---|---|
| Heartbeat | 11.981 / 11.981 thành công |
| Event thiết bị | 71.581 gửi → 71.298 được nhận. **3.523 trùng bị bỏ đúng**, 1.873 sai thứ tự được đánh dấu |
| Ảnh chụp | 1.496 lần gửi. Server giữ đúng trần **300 ảnh** |
| Mỗi tab UI | **84.875 event, 0 trùng, 0 thiếu, 0 resync**, 27–30 lần kết nối lại mỗi tab, 0 lỗi kết nối |
| Độ trễ thiết bị → UI | **P50 114 ms · P95 207 ms · P99 272 ms** · max 5,8 s (trong lúc tab đang kết nối lại, event được phát lại) |
| Thiết bị online | luôn **100/100** trong suốt bài (không báo offline oan) |
| Client bị ngắt vì đọc chậm | 0 |
| CPU Node | cao nhất 4,4% |
| Event loop P99 | 35–43 ms (không đổi theo thời gian) |

Bộ nhớ theo thời gian:

| t | RSS | heap | external | arrayBuffers | Bộ đệm event | Ảnh |
|---|---|---|---|---|---|---|
| 1 phút | 53,8 MB | 9,5 MB | 2,2 | 0,2 | 2.621 | 44 |
| 5 phút | 65,7 | 15,6 | 2,3 | 0,3 | 5.000 (đầy) | 244 |
| 10 phút | 84,2 | 23,2 | 2,3 | 0,3 | 5.000 | 300 (đầy) |
| 15 phút | 65,8 | 19,7 | 2,3 | 0,3 | 5.000 | 300 |
| 20 phút | 68,4 | 24,8 | 2,4 | 0,4 | 5.000 | 300 |
| 25 phút | 88,3 | 20,9 | 2,5 | 0,5 | 5.000 | 300 |
| 30 phút | 59,5 | 20,7 | 2,2 | 0,2 | 5.000 | 300 |

**Kết luận:** heap tăng trong 5–10 phút đầu, đúng lúc bộ đệm event (5.000) và kho ảnh (300) lấp đầy tới trần. Từ phút 10 tới phút 30, heap dao động 20–25 MB và RSS 60–88 MB do GC, **không có xu hướng tăng**. `external` và `arrayBuffers` gần như không đổi, tức không giữ Buffer ảnh. Không thấy rò rỉ.

**Lỗi HTTP phía giả lập:** 156 lỗi trên khoảng 84.000 request. Phần lớn là các thiết bị giả lập cố ý gửi log **trước** heartbeat đầu tiên nên nhận 400 "chưa gửi heartbeat", và bộ giả lập không thử lại. `VisionClient.lua` thật xử lý tình huống này (heartbeat rồi gửi lại); điều này đã kiểm chứng ở mục 2. Bài ép tải dùng heartbeat 1 giây nên 0 lỗi.

## 5. UI: kiểm tra rò rỉ (Edge headless qua DevTools Protocol)

200 vòng: đổi qua 7 tab, mở và đóng drawer thiết bị, ép kết nối lại realtime 20 lần, mở ảnh vào tab OCR và tab Màu 40 lần, trong khi 30 máy ảo vẫn gửi dữ liệu.

| | Ban đầu | 100 vòng | 200 vòng |
|---|---|---|---|
| JS heap (sau GC) | 0,9 MB | 1,87 MB | **1,98 MB** |
| DOM node | 361 | 2.673 | **2.672** |
| EventSource đang mở | 1 | 1 | **1** (đã tạo lại 31 lần) |
| `setInterval` đang sống | 1 | 1 | **1** |
| Object URL chưa giải phóng | 0 | 2 | **2** (2 ảnh đang hiển thị) |

## 6. UI: responsive, trạng thái và bảo mật

- **Không tràn ngang** (`scrollWidth` = viewport) ở 14 ảnh chụp: 1440 (5 màn), 1024 (1), 390 (7 tab + drawer), dark mode. Ở 390 px: KPI chia 2×2, bảng thiết bị còn 4 cột.
- **Mất mạng:** badge "Kết nối lại (n)" cùng banner vàng có nút "Thử lại ngay". **Có mạng lại** thì badge trở về "Realtime", banner tự ẩn, dữ liệu đồng bộ lại.
- Console: 0 lỗi, 0 exception.
- Khi bật key (`VISION_AUTH=on`): `?key=` bị xoá khỏi URL, `localStorage` không chứa key, `document.cookie` rỗng (HttpOnly).

## 7. Production 3011 sau khi restart (đã được cho phép)

- `pm2 restart vision-ocr` chạy lúc người dùng chọn. 4/4 worker sẵn sàng sau 10 giây.
- Trang vào thẳng, không đăng nhập (`VISION_AUTH=off`). Gọi qua `192.168.4.251:3011` không cần key cũng hoạt động.
- Request OCR **đầu tiên** sau khi restart: **649 ms** (trước khi sửa là 4.332 ms).

### Sự cố đã xảy ra

Trước khi restart, server cũ phục vụ file HTML **mới** (bản cũ `readFileSync` mỗi lần tải) mà chưa có `/session`, nên UI báo nhầm "Máy này không nằm trong mạng LAN". Restart đã khắc phục. Bản mới cache file tĩnh trong RAM (kiểm tra mtime mỗi 2 giây), nhưng **vẫn tự nạp HTML mới khi file đổi**. Vì vậy lần sau **sửa HTML và server cùng lúc thì phải restart ngay**.

## 8. Chưa kiểm chứng

- Chạy `VisionClient.lua` 2.0 trên **iPhone / XXTouch thật**, đặc biệt `io.open` để lưu `device_id`, `ltn12.source.string` và `Vision.capture()`.
- Trình duyệt thật trên iPhone hay tablet. Các khổ màn hình đã kiểm bằng giả lập của Edge.
- 100 thiết bị **thật** qua Wi-Fi (độ trễ mạng thật, mất gói).
