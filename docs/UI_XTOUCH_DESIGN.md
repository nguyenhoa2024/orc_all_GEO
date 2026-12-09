# UI_XTOUCH_DESIGN — Giao diện 3011 và đồng bộ XXTouch

Phạm vi (đã chốt với người dùng): **mọi sửa lỗi và tính năng mới làm trong `C:\ALL_CODE_BUIL_PC\ORC_XXtouch`**. Không đụng server 3001 (không đọc, không gọi, không gộp log), không thêm cổng mới. Lệnh điều khiển thiết bị giữ **tắt** (chỉ giám sát).

## 1. Kiến trúc

```text
 iPhone (XXTouch, VisionClient.lua 2.0)                    Trình duyệt (1 tab = 1 kết nối SSE)
   │ heartbeat 15s · event theo lô · ảnh khi cần                 ▲  event realtime (id tăng dần)
   ▼                                                             │
┌──────────────── server 3011 (Node 20, 1 process) ─────────────┴──────────────────┐
│ hub.js     registry thiết bị · offline-sweep 5s · event bus + ring 5.000 · SSE    │
│            chống trùng (event_id LRU, sequence theo boot_id) · lọc secret · ảnh   │
│ session.js cookie HttpOnly cho trang quản trị                                     │
│ service.js job Vision → phát vision.job.* qua bus (UI không cần poll /jobs)       │
│ metrics.js 1 bộ lấy mẫu nội bộ 5s (nhiều tab không làm méo số liệu)               │
└───────────────────────────────────────────────────────────────────────────────────┘
```

**Lý do chọn SSE** thay vì WebSocket hay polling:
- Luồng dữ liệu một chiều (server sang UI).
- Không cần package npm, vì Node 20 không có WebSocket server built-in.
- Trình duyệt có sẵn cơ chế kết nối lại và `Last-Event-ID`.
- Chạy qua HTTP/1.1 bình thường.
- Thiết bị không dùng SSE mà gọi HTTP ngắn, vì XXTouch chỉ có LuaSocket đồng bộ.

## 2. Đồng bộ và độ tin cậy

| Vấn đề | Cách xử lý |
|---|---|
| Event trùng (client gửi lại lô khi mất ACK) | Server: LRU 500 `event_id` mỗi thiết bị. UI: bỏ event có `id` ≤ id đã áp dụng |
| Event sai thứ tự | Vẫn lưu vào timeline nhưng gắn `out_of_order`. **Không** ghi đè trạng thái nếu `sequence` < `status_seq` |
| Script chạy lại | `boot_id` mới, dãy sequence mới. Server reset bộ đếm của thiết bị đó |
| Heartbeat gửi trước lô event đang xếp hàng | Sequence của heartbeat và của event được theo dõi **riêng** (đã sửa sau khi E2E Lua phát hiện lỗi) |
| UI mất kết nối | Backoff `1, 2, 4 … 30 s` + jitter ±50%. Kết nối lại kèm `last_event_id` thì nhận **đúng phần bị lỡ** |
| Lỡ quá nhiều (vượt bộ đệm) | Server gửi `event: resync`, UI tải `/snapshot` và `/events` rồi tiếp tục |
| Phiên hết hạn khi đang kết nối lại | UI kiểm tra `/session`, hiện màn hình đăng nhập thay vì thử lại mãi |
| Client đọc chậm | Bộ đệm ghi vượt 1 MB thì ngắt; client kết nối lại và được phát lại |
| Online/offline | Offline khi im lặng quá **45 giây** (3 nhịp heartbeat 15 giây), quét mỗi 5 giây. KPI "đang chạy" và "lỗi" chỉ tính máy online |
| Thiết bị mất mạng | Lua: hàng đợi ≤ 200 event, timeout 5 giây, giãn nhịp 2 → 60 giây, **không treo script**. Có mạng lại thì gửi bù |

## 3. Giao diện (`/vision_admin`)

| Khu vực (mục 15 tài liệu) | Vị trí |
|---|---|
| 1. Device overview | Thẻ KPI ở tab Tổng quan và tab Thiết bị (tổng, online, đang chạy, lỗi; ngưỡng offline) |
| 2. Device list | Tab Thiết bị: bảng có tìm kiếm (debounce 250 ms), lọc, phân trang 50 dòng, **vá theo dòng** |
| 3. Device detail | Drawer: thông tin, heartbeat và chu kỳ, lỗi gần nhất, ảnh chụp, 100 log, timeline |
| 4. Vision jobs | Bảng "Job Vision gần đây", cập nhật bằng event `vision.job.*` |
| 5. Screenshot / log viewer | Trong drawer. Ảnh tải qua URL có xác thực, `revokeObjectURL` khi thay hoặc đóng. Log đã lọc secret |
| 6. Event timeline | Tab Sự kiện: lọc theo loại và thiết bị, ẩn heartbeat, tạm dừng; giới hạn 200 dòng DOM và 500 trong bộ nhớ |
| 7. Connection health | Badge Realtime (đã kết nối / đang kết nối lại (n) / mất kết nối), tooltip thời điểm đồng bộ cuối, banner kèm nút "Thử lại ngay" |
| 8. Error state | Banner lỗi kết nối, badge OCR lỗi, trạng thái trống có hướng dẫn, nút thử lại khi tải danh sách thất bại |

Tiêu chuẩn đã áp dụng:
- Không vẽ lại toàn bộ bảng: bảng thiết bị, job và Engine đều vá theo khoá. Mọi event trong một khung hình được gom vào một lần `requestAnimationFrame`.
- Một timer duy nhất cập nhật cột "x giây trước", chỉ đụng các ô thời gian.
- `/stats` chỉ gọi khi đang xem Tổng quan và tab đang hiển thị: 5 giây/lần, lỗi thì giãn tới 60 giây.
- Responsive: không tràn ngang ở 1440, 1024 và 390 px. Ở mobile, bảng thiết bị ẩn 3 cột phụ và KPI chia 2×2.
- Truy cập: `aria-label` cho nút điều hướng, `aria-current`, `aria-live` cho trạng thái kết nối, focus rõ ràng, dùng được bằng bàn phím (Enter mở drawer, Esc đóng), tôn trọng `prefers-reduced-motion`.
- Không lưu secret: key chỉ gửi một lần để lấy cookie HttpOnly. Link `?key=` cũ được đổi sang cookie rồi **xoá khỏi URL**. `localStorage` chỉ giữ tab đang xem và theme.
- Bỏ Google Fonts nên chạy được trong LAN không có Internet. CSP `connect-src 'self'`, `form-action 'self'`.
