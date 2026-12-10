# ORC_XXtouch — Vision OCR server cho XXTouch

Server độc lập ở **cổng 3011**, tách biệt hoàn toàn với server cấu hình 3001. Có ba chức năng chính:

- **OCR đa ngôn ngữ:** Việt (đủ dấu), Anh, Trung, Nhật, Hàn, Thái, Nga và khoảng 50 ngôn ngữ chữ Latin. Ả Rập và Hindi có mô hình nhưng chưa kiểm chứng.
- **Công cụ màu theo chuẩn XXTouch** (`0xRRGGBB`, độ giống 1..100) và **nhận diện màn hình mẫu**.
- **AI Vision (Claude)** để phân tích sâu khi cần. Mặc định đang tắt.

```text
client/VisionClient.lua   thư viện cho script XXTouch
public/vision_admin.html  trang quản trị  → http://<IP>:3011/vision_admin
src/                      server Node 20 (không có package npm nào)
python/                   worker OCR và AI (thư viện nằm trong .venv riêng)
tests/                    42 test:  npm test
bench/                    đo tải và độ chính xác, kèm kết quả trong bench/results
docs/                     API, triển khai, kiến trúc, hiệu năng
```

## Bắt đầu nhanh

```powershell
copy .env.example .env                  # đặt VISION_API_KEY (để trống thì server tự sinh)
pm2 start ecosystem.config.js           # chạy process "vision-ocr"
pm2 logs vision-ocr
```

Trên Ubuntu (22.04/24.04):

```bash
git clone <URL_REPO> ORC_XXtouch && cd ORC_XXtouch
bash deploy/setup_ubuntu.sh             # cài Node 20, PM2, .venv + requirements.txt, tạo .env
nano .env
pm2 start ecosystem.config.js && pm2 save && pm2 startup
```

Trong Lua:

```lua
local Vision = dofile("/var/mobile/Media/1ferver/lua/scripts/VisionClient.lua")
Vision.config({ server = "http://192.168.4.251:3011", key = "API_KEY", device_id = "iphone-01" })
local res = Vision.analyzeAndWait(Vision.capture(), { language = "vi" }, 30)
if res then Vision.tapText(res, "Tiếp tục", { no_accent = true }) end
```

Chạy `Vision.selftest()` một lần trên máy thật trước, vì API chụp màn hình của bản XXTouch đang dùng chưa được xác nhận.

## Tài liệu

- [docs/VISION_API_REFERENCE.md](docs/VISION_API_REFERENCE.md): endpoint, schema, mã lỗi, hệ toạ độ
- [docs/VISION_DEPLOYMENT.md](docs/VISION_DEPLOYMENT.md): cài đặt, cấu hình, chạy, gỡ
- [docs/VISION_IMPLEMENTATION.md](docs/VISION_IMPLEMENTATION.md): kiến trúc, lý do chọn engine, hạn chế
- [docs/VISION_PERFORMANCE_REPORT.md](docs/VISION_PERFORMANCE_REPORT.md): số đo thực tế
- Audit server 3001: `C:\NODEJS\WEB-CONFIG\VISION_AUDIT.md`

## Mẫu tích hợp vào server khác

[integrations/device-debug/](integrations/device-debug/) là một server Express tối thiểu đã gắn sẵn menu **AI Device Debug** và bộ API (gửi lỗi, ảnh, OCR trả chữ + toạ độ, IP bị ban). Xem [README trong đó](integrations/device-debug/README.md) để chạy thử hoặc chép module sang server của bạn theo 5 bước.
