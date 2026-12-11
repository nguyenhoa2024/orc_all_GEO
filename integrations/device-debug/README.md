# Mẫu tích hợp: menu "AI Device Debug" + API (kèm OCR)

Thư mục này là **một server Express tối thiểu chạy được**, đã gắn sẵn module `modules/device-debug`. Dùng nó theo hai cách:

- **Chạy thử ngay** để xem menu và gọi API (mục 1).
- **Chép module sang server của bạn** theo 5 bước (mục 2). Module không sửa file nào của server gốc ngoài 1 dòng mount và 1 dòng menu.

Module cung cấp:

- Trang `/device-debug/`: danh sách thiết bị, log lỗi phone gửi lên, ảnh màn hình, soi màu / đọc chữ trên ảnh, phiên debug, danh sách IP bị ban.
- API `/api/device-debug/*` cho phone (Lua) và cho code tích hợp, trong đó có **OCR trả chữ + vùng + toạ độ tâm để tap**.
- Thư viện Lua `agent/dpm_debug.lua` cho XXTouch.

OCR do server Vision ở gốc repo này (cổng 3011) xử lý; module chỉ gọi sang. Các chức năng khác chạy được khi chưa có server OCR.

## 1. Chạy thử host mẫu

Cần Node 18 trở lên.

```bash
cd integrations/device-debug
npm install
cp .env.example .env      # Windows: copy .env.example .env
# mở .env, điền ADMIN_PASS, JWT_SECRET, AES_KEY, API_KEY (mỗi giá trị >= 16 ký tự)
npm start
```

Mở `http://127.0.0.1:8000`, đăng nhập bằng `ADMIN_USER` / `ADMIN_PASS`, bấm **AI Device Debug** ở menu. Host mẫu tạo sẵn một thiết bị `Phone 01` (id 1) để có dữ liệu thử.

Thử API bằng API Key:

```bash
# gửi 1 lỗi
curl -H "X-API-Key: $API_KEY" -H "Content-Type: application/json" \
  -d '{"deviceId":1,"eventType":"ERROR","message":"Không thấy nút Đăng nhập"}' \
  http://127.0.0.1:8000/api/device-debug/event

# OCR 1 ảnh, tìm chữ "Tiếp tục" (cần server OCR 3011 đang chạy)
curl -H "X-API-Key: $API_KEY" -H "Content-Type: image/png" --data-binary @screen.png \
  "http://127.0.0.1:8000/api/device-debug/ocr?lang=vi&find=Ti%E1%BA%BFp%20t%E1%BB%A5c"
```

## 2. Gắn vào server của bạn (5 bước)

### Bước 1 — Chép module

Chép nguyên thư mục `modules/device-debug/` vào `modules/device-debug/` của server bạn. Module `require` các file host bằng đường dẫn tương đối `../../`, nên phải nằm đúng 2 cấp dưới thư mục gốc.

### Bước 2 — Bảo đảm host có 5 file "hợp đồng"

Module chỉ import những thứ dưới đây. Server của bạn đã có phần tương đương thì chỉ cần export đúng tên; chưa có thì chép file mẫu trong thư mục này.

| File host | Module dùng gì |
|---|---|
| `middleware/auth.js` | `ADMIN_COOKIE`, `verifyAdmin(token)` → `{username, role}` hoặc `null`, `requireAdmin` (nhận cookie phiên **hoặc** header `X-API-Key`; đặt `req.admin`, và `req.viaApiKey = true` khi dùng key), `requireRole(...roles)`, `STAFF_ROLES` |
| `middleware/security.js` | `verifyCsrf`: so cookie `csrf_token` với header `x-csrf-token` cho request không phải GET; bỏ qua khi `req.viaApiKey` |
| `config/config.js` | `port` |
| `services/crypto.js` | `encrypt(text)`, `decrypt(text)` (lưu Device Token) |
| `database/db.js` | `type` (`'sqlite'` hoặc `'mysql'`), `init()`, `run()` → `{lastID, changes}`, `get()`, `all()`, `exec()`, `close()`; tất cả trả Promise, placeholder `?` |

Cơ sở dữ liệu cần sẵn bảng `devices` (module chỉ đọc) với các cột: `id, slug, name, host, http_port, screen_type, status, enabled, last_ping, updated_at`. Các bảng `device_debug_*` module tự tạo khi khởi động.

Hai file `docs/api-registry.js` và `docs/policy.js` là tuỳ chọn: có thì module tự đăng ký API của nó vào trang tài liệu API của host, không có thì bỏ qua.

### Bước 3 — Middleware chung của app

Trước khi mount, app cần:

```js
app.use(cookieParser());
app.use(express.json({ limit: '256kb' }));
app.use(issueCsrf);          // phát cookie csrf_token (JS đọc được)
```

Trang của module còn gọi `GET /api/auth/me` (trả `{ ok: true, user: { username, role } }`) và `POST /api/auth/logout`.

### Bước 4 — Mount (1 dòng)

Đặt sau `await db.init()` và **trước** router `/api` chung:

```js
require('./modules/device-debug').mount(app);
```

Dòng này tạo `/api/device-debug/*`, `/device-debug/` và `/device-debug/assets/*`.

### Bước 5 — Menu (1 dòng)

Thêm vào sidebar trong `public/admin/index.html`:

```html
<a class="nav-link" href="/device-debug/" title="AI Device Debug"><i class="bi bi-bug"></i> <span class="nav-txt">AI Device Debug</span></a>
```

Trang `/device-debug/` tự lấy giao diện từ file đó: mọi thẻ `<link href="/static/css/...">` và nguyên khối `<aside class="sidebar ...">`. Mục menu có `data-page="x"` được đổi thành link `/admin/x`. Vì vậy sidebar phải là thẻ `aside` có class bắt đầu bằng `sidebar`. Host mẫu kèm `public/static/css/admin.css` và `stripe.css` để trang hiển thị đúng; server của bạn dùng CSS riêng thì giữ các class `sidebar`, `main`, `topbar`, `glass`, `nav-link`.

Khởi động lại server sau khi sửa module.

## 3. Biến môi trường của module

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `DEVICE_DEBUG_OCR_URL` | `http://127.0.0.1:3011/api/v1/vision` | Địa chỉ server OCR |
| `DEVICE_DEBUG_OCR_KEY` | trống | Key khi server OCR bật `VISION_AUTH` |
| `DEVICE_DEBUG_OCR_FALLBACK_URL` | 3011 cùng máy khi server chính ở máy khác | Server OCR dự phòng: dùng khi server chính không kết nối được trong 3 giây (để trống = tắt) |
| `DEVICE_DEBUG_OCR_FALLBACK_KEY` | trống | Key của server OCR dự phòng |
| `DEVICE_DEBUG_UPLOAD_DIR` | `<gốc>/uploads/device-debug` | Nơi lưu ảnh debug (tự có `.gitignore`) |

Server OCR không chạy thì trên Windows module dùng OCR có sẵn của hệ điều hành (kém hơn, tiếng Việt mất dấu).

## 4. Xác thực

| Ai gọi | Cách xác thực |
|---|---|
| Phone (Lua) | Header `X-Device-Id` + `X-Device-Token`. Token sinh riêng cho từng máy; tải file Lua đã điền sẵn ở tab Thiết bị. |
| Code tích hợp | Header `X-API-Key`. API gửi lỗi/ảnh cần thêm `deviceId`. |
| Trình duyệt | Cookie đăng nhập + header `x-csrf-token` cho request ghi. |

API Key có toàn quyền admin trên các API này, nên chỉ đặt ở server tin cậy.

## 5. API chính

Tiền tố `/api/device-debug`. Mọi phản hồi có dạng `{ ok: true, ... }` hoặc `{ ok: false, error }`.

**Gửi dữ liệu** (Device Token hoặc API Key + `deviceId`)

| Method | Đường dẫn | Việc |
|---|---|---|
| POST | `/event` | Gửi lỗi: `{ eventType, message, log, stack, application, info, eventId }` |
| POST | `/log` | Nối thêm log vào event: `{ eventId, log }` |
| POST | `/image` | Gửi ảnh: bytes thô (`image/png`, `image/jpeg`) với tham số ở query, hoặc JSON `{ imageBase64, ... }` với `Content-Type: application/vnd.dpm-debug+json` |

**OCR**

| Method | Đường dẫn | Việc |
|---|---|---|
| POST | `/ocr?lang=vi&roi=x1,y1,x2,y2&find=chữ` | Gửi ảnh, nhận chữ + vùng + toạ độ. Ảnh không được lưu. |
| GET | `/device/:id/screen-ocr` | Server tự chụp màn hình phone qua XXTouch rồi đọc |
| GET | `/image/:imageId/ocr` | Đọc chữ trong ảnh debug đã lưu |

Kết quả OCR:

```json
{ "ok": true, "ocr": {
  "lang": "vi", "width": 750, "height": 1334,
  "text": "Tiếp tục\n...",
  "lines": [ { "text": "Tiếp tục", "x": 290, "y": 1180, "w": 170, "h": 44, "cx": 375, "cy": 1202, "conf": 0.98 } ],
  "found": true, "first": { "text": "Tiếp tục", "cx": 375, "cy": 1202 }, "matches": [ ... ]
} }
```

Toạ độ là pixel của ảnh gốc. `find` không phân biệt hoa thường và dấu; từ ngắn dưới 5 ký tự phải khớp nguyên từ. `lang` mặc định `vi`; đọc theo vùng (`roi`) nhanh hơn cả màn hình khoảng 3 lần.

**IP bị ban**

| Method | Đường dẫn | Việc |
|---|---|---|
| POST | `/banned-ip` | Báo IP: `{ ip, country, account, app, reason }` hoặc `{ items: [...] }` (tối đa 500) |
| GET | `/banned-ips?format=json\|txt\|csv&country=VN` | Xuất danh sách |
| POST, GET | `/banned-ip/check` | Tách IP đã ban / IP sạch |

**Quản trị** (cookie hoặc API Key): `/devices`, `/events`, `/events/:id`, `/events/delete`, `/images`, `/image/:id`, `/sessions`, `/session/*`, `/device/:id/screenshot-request`, `/device/:id/agent`, `/device/:id/token-rotate`, `/settings`, `/cleanup`. Chi tiết tham số nằm trong `modules/device-debug/docs.js` và `index.js`.

## 6. Dùng trong Lua (XXTouch)

Tải file ở tab **Thiết bị → Agent** (đã điền sẵn địa chỉ server, id máy và token), đặt vào thư mục script của XXTouch:

```lua
local DBG = dofile("/var/mobile/Media/1ferver/lua/scripts/dpm_debug.lua")

DBG.report{ type = "ERROR", message = "Không tìm thấy nút Đăng nhập", screenshot = true }

local x, y = DBG.findText("Đăng nhập")          -- toạ độ tâm chữ
if x then touch.tap(x, y) end

local r = DBG.ocr{ roi = {0, 600, 750, 1000} }  -- r.lines[i] = { text, x, y, w, h, cx, cy }
```

## 7. Cấu trúc

```text
server.js                    host mẫu: đăng nhập, CSRF, mount module
config/ middleware/ services/ database/   5 file "hợp đồng" (bản tối thiểu)
public/login.html            trang đăng nhập mẫu
public/admin/index.html      Dashboard mẫu có sidebar + dòng menu
public/static/css/           CSS giao diện dùng chung
modules/device-debug/
  index.js                   router + mount + dựng khung trang
  service.js                 nghiệp vụ (event, ảnh, phiên debug, OCR, token)
  store.js                   tạo bảng device_debug_*
  banned-ip.js               danh sách IP bị ban
  docs.js                    đăng ký API vào trang tài liệu của host (tuỳ chọn)
  lib/ocr.js                 gọi server OCR 3011 (dự phòng OCR Windows)
  lib/image.js, lib/ssh.js   đọc kích thước ảnh, kiểm tra SSH
  public/                    giao diện trang /device-debug/
  agent/dpm_debug.lua        thư viện Lua cho phone
  tools/dbg.js               công cụ dòng lệnh đọc lỗi
```

Host mẫu chỉ có một tài khoản admin lấy từ `.env` và dùng SQLite. Đưa lên môi trường thật thì thay bằng hệ thống tài khoản của bạn và chạy sau HTTPS.
