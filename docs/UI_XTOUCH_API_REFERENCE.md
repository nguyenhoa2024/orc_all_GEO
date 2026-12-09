# UI_XTOUCH_API_REFERENCE — Đồng bộ thiết bị XXTouch (cổng 3011)

Base: `http://<IP_PC>:3011/api/v1/vision`.

API này nằm chung server với Vision OCR, **không** liên quan tới server 3001.

## Xác thực

**Mặc định (`VISION_AUTH=off`, dùng nội bộ): không cần API key.** Server chỉ nhận request từ chính máy này và dải mạng riêng (127.x, 10.x, 172.16–31.x, 192.168.x, IPv6 ULA/link-local). Request từ IP khác bị trả 401.

Request **ghi** từ trình duyệt có header `Origin` khác host thì bị chặn, để trang web lạ không gọi lén được. Script và thiết bị không gửi `Origin` nên không bị ảnh hưởng.

Khi đặt `VISION_AUTH=on`, việc xác thực hoạt động như bảng dưới:

| Ai gọi | Cách xác thực |
|---|---|
| Thiết bị / script | Header `X-Vision-Key: <key>` (giống các API Vision) |
| Trang quản trị | Cookie phiên `vsid` (HttpOnly, `SameSite=Strict`, 12 giờ), lấy qua `POST /session`. Request ghi bằng cookie phải **cùng origin** (kiểm tra header `Origin`) |

| Endpoint | Ý nghĩa |
|---|---|
| `POST /session` body `{ "key": "..." }` | Đăng nhập. Đúng thì trả `Set-Cookie`, sai thì 401. Key **không** được trả lại |
| `GET /session` | `{ authenticated: true/false }` |
| `DELETE /session` | Đăng xuất (huỷ phiên phía server và xoá cookie) |

## Định danh thiết bị và heartbeat

- **`device_id`**: 3–64 ký tự `[A-Za-z0-9_-.:]`, ổn định. `VisionClient.lua` sinh ngẫu nhiên **một lần** và lưu vào file `/var/mobile/Media/1ferver/lua/scripts/.vision_device_id`. **Không** dùng UDID, số điện thoại hay Apple ID.
- **`boot_id`**: sinh lại mỗi lần script chạy. Mỗi `boot_id` có dãy `sequence` riêng, tăng dần.
- **Heartbeat**: client gửi mỗi **15 giây**. Server coi là **offline khi im lặng quá 45 giây** (3 nhịp, chỉnh bằng `VISION_HUB_OFFLINE_MS`). Server quét offline mỗi 5 giây.

### `POST /devices/heartbeat`

```json
{ "device_id": "xxt-29fdede70732838d", "boot_id": "b6744a1c2f3e1a", "sequence": 42,
  "timestamp": "2026-11-28T06:30:00Z", "status": "running", "task": "Đăng ký tài khoản",
  "name": "iPhone 01", "client_version": "VisionClient.lua/2.0", "platform": "XXTouch", "capabilities": ["ocr","screenshot","log"] }
```

- `status`: `idle` · `running` · `paused` · `error` · `stopped` · `unknown`.
- Trả `{ ok, device, offline_after_ms, server_time }`.
- Heartbeat **trùng hoặc cũ** (`sequence` ≤ giá trị đã nhận trong cùng `boot_id`) trả `{ duplicate: true }` và không đổi trạng thái.

### `POST /devices/events` (theo lô, tối đa 100 sự kiện)

```json
{ "device_id": "xxt-…", "boot_id": "b67…", "events": [
  { "event_id": "b67…-43", "event_type": "device.log", "sequence": 43, "timestamp": "…", "payload": { "level": "info", "message": "Bắt đầu vòng 1" } },
  { "event_id": "b67…-44", "event_type": "device.status", "sequence": 44, "payload": { "status": "error", "task": "Bị chặn" } }
]}
```

| `event_type` (danh sách cho phép) | payload |
|---|---|
| `device.log` | `level` (debug · info · warn · error), `message` |
| `device.error` | `message`, `code` |
| `device.status` | `status`, `task` |
| `task.progress` | `task`, `done`, `total`, `note` |

Trả `{ accepted, duplicate, out_of_order, rejected[] }`.

- **Idempotent**: `event_id` đã nhận (LRU 500 id mỗi thiết bị) thì bị bỏ, nên client **gửi lại cả lô khi mất ACK là an toàn**.
- **Sai thứ tự**: sự kiện có `sequence` nhỏ hơn sự kiện mới nhất đã nhận vẫn được lưu vào timeline, nhưng gắn `out_of_order: true` và **không ghi đè** trạng thái mới hơn. Heartbeat và sự kiện theo dõi sequence riêng, nên heartbeat gửi trước lô đang xếp hàng không làm lô đó bị coi là sai thứ tự.
- **Log**: cắt ở 2.000 ký tự, **lọc secret** trước khi lưu và phát, gồm `password=`, `token=`, `cookie:`, `c_user`, `xs`, `Authorization`, `Bearer …`, JWT, token Facebook `EAA…`, chuỗi hex dài từ 40 ký tự. Mỗi thiết bị giữ 200 dòng log gần nhất, chỉ trong RAM.
- Thiết bị chưa gửi heartbeat thì trả 400, client tự heartbeat rồi gửi lại.

### `POST /devices/:id/screenshot[?analyze=1&language=vi&mode=ocr]`

- Body là ảnh PNG/JPEG/WEBP (raw hoặc multipart `image`), tối đa 3 MB.
- Mỗi thiết bị giữ **3 ảnh gần nhất**, mỗi ảnh sống **10 phút**, toàn server tối đa 300 ảnh.
- `analyze=1` thì chạy Vision trên bản sao ảnh, job gắn với thiết bị và trả kèm `job_id`.
- Trả `{ screenshot: { screenshot_id, width, height, size, at, expires_at, url } }`.
- Ảnh **không** đi qua SSE. UI tải qua `url` (cần key hoặc cookie).

## Đọc (trang quản trị)

| Endpoint | Ý nghĩa |
|---|---|
| `GET /devices?q=&status=&online=true|false&page=&per=` | Danh sách kèm `summary` (total, online, offline, running, error) |
| `GET /devices/:id` | Chi tiết, 100 log gần nhất, danh sách ảnh |
| `GET /devices/:id/screenshots/:sid` | File ảnh (`Cache-Control: private`) |
| `GET /events?since=<id>&device_id=&type=&limit=` | Sự kiện trong bộ đệm (mặc định 5.000 sự kiện gần nhất) |
| `GET /snapshot` | Toàn bộ trạng thái hiện tại + `last_event_id`, dùng để đồng bộ lại |
| `GET /stats` | Thêm khối `hub`: số SSE client, bộ đệm, sự kiện nhận / trùng / sai thứ tự, ảnh |

## Realtime: `GET /stream` (Server-Sent Events)

- **Một kết nối cho mỗi tab.** Server gom sự kiện gửi mỗi 200 ms, gửi comment ping mỗi 15 giây, `retry: 3000`. Tối đa `VISION_HUB_MAX_SSE` (50) kết nối; vượt thì trả 503.
- Mỗi sự kiện có `id:` tăng dần toàn server. Kết nối lại với header `Last-Event-ID` (hoặc `?last_event_id=`) thì server **phát lại đúng các sự kiện bị lỡ**.
- Nếu id đó đã trôi khỏi bộ đệm, server gửi `event: resync`. Client gọi `GET /snapshot` rồi tiếp tục.
- Kết nối lần đầu (không có id) nhận `event: hello` kèm `last_event_id`.
- Client đọc chậm (bộ đệm ghi vượt 1 MB) bị ngắt; trình duyệt kết nối lại rồi phát lại hoặc đồng bộ lại.

### Phong bì sự kiện (`schema_version` 1)

```json
{ "id": 1234, "event_id": "b67…-43", "event_type": "device.log", "device_id": "xxt-…", "sequence": 43,
  "timestamp": "2026-11-28T06:30:00Z", "received_at": 1795850000123, "schema_version": 1, "source": "device",
  "out_of_order": true, "payload": { "level": "info", "message": "…" } }
```

- `timestamp` là giờ của thiết bị, chỉ để tham khảo. `received_at` là giờ server, dùng để sắp xếp.

| `event_type` | Phát khi |
|---|---|
| `device.online` / `device.offline` | Lần đầu thấy hoặc thấy lại / im lặng quá ngưỡng |
| `device.heartbeat` | Mỗi heartbeat |
| `device.status` | Trạng thái đổi (từ heartbeat hoặc sự kiện) |
| `device.log` · `device.error` · `task.progress` | Thiết bị gửi |
| `device.screenshot.available` | Có ảnh mới (chỉ metadata và URL) |
| `vision.job.created` · `.updated` · `.completed` · `.failed` | Vòng đời job Vision (tóm tắt: `job_id`, `status`, `ms`, `screen`, số dòng chữ, số lỗi, `error`) |

## Lệnh từ UI xuống thiết bị

**Không triển khai.** Chế độ mặc định chỉ giám sát, theo mục 17 của tài liệu quy trình và lựa chọn đã thống nhất. Không có endpoint nào gửi hay thực thi lệnh trên thiết bị.

## Thư viện Lua (`client/VisionClient.lua` 2.0)

| Hàm | Ý nghĩa |
|---|---|
| `Vision.tick([status],[task])` | Gọi trong vòng lặp chính: đẩy sự kiện đang chờ, gửi heartbeat khi tới hạn (15 giây) |
| `Vision.heartbeat([status],[task])` | Gửi heartbeat ngay |
| `Vision.setStatus(status,[task])` · `Vision.log(msg,[level])` · `Vision.error(msg,[code])` · `Vision.progress(task,done,total,[note])` | Xếp sự kiện vào hàng đợi (đủ 20 thì tự gửi) |
| `Vision.flush()` | Gửi hết hàng đợi (nên gọi trước khi script kết thúc) |
| `Vision.sendScreenshot(path,{analyze,language,mode})` | Gửi ảnh, trả `ok, screenshot, job_id` |

- **Mất mạng không làm treo script**: lệnh đồng bộ dùng timeout 5 giây và giãn nhịp tăng dần khi lỗi (2, 4, 8 … 60 giây).
- Hàng đợi tối đa 200 sự kiện; đầy thì bỏ sự kiện **cũ nhất**.
- Có mạng lại thì tự gửi bù. Server bỏ trùng nên không lo nhân đôi.
