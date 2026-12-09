# VISION DEPLOYMENT — ORC_XXtouch

Server Vision là **process riêng**, chạy ở **cổng 3011**, đặt tại `C:\ALL_CODE_BUIL_PC\ORC_XXtouch`.

Nó **không** đọc, `require` hay ghi bất kỳ file nào của `C:\NODEJS\WEB-CONFIG`, và **không** dùng chung PM2 app, cổng hay API key với server 3001. Tắt hoặc xoá Vision không ảnh hưởng tới 3001.

## 1. Yêu cầu

| Thành phần | Phiên bản đã kiểm tra |
|---|---|
| Windows | 10 Pro for Workstations 19045 |
| Node.js | 20.20.2 (không thêm package npm nào) |
| Python | 3.13.13. Chỉ dùng để tạo `.venv`, mọi thư viện cài **trong** `.venv` của project |
| PM2 | Bản đang có trên máy |

Thư viện Python trong `.venv`: `rapidocr 3.10.0`, `onnxruntime 1.32.0`, `opencv-python-headless 5.1.0.95`, `numpy 2.5.5`, `python-bidi` (chữ viết phải sang trái), `easyocr 1.7.2`, `torch 2.15.0+cpu`, `torchvision 0.29.2+cpu`, `anthropic 2.14.0`.

Mô hình OCR tự tải về ở lần chạy đầu, nằm trong `.venv\Lib\site-packages\rapidocr\models` và `%USERPROFILE%\.EasyOCR\model`.

## 2. Cài lại từ đầu (máy mới)

```powershell
cd C:\ALL_CODE_BUIL_PC\ORC_XXtouch
& "C:\Users\PCs\AppData\Local\Programs\Python\Python313\python.exe" -m venv .venv
.venv\Scripts\python -m pip install rapidocr onnxruntime python-bidi anthropic
.venv\Scripts\python -m pip install torch torchvision --index-url https://download.pytorch.org/whl/cpu
.venv\Scripts\python -m pip install easyocr
copy .env.example .env      # rồi sửa .env
```

## 3. Cấu hình (`.env`)

Tên biến (giá trị bí mật **không** ghi vào tài liệu):

| Biến | Mặc định | Ghi chú |
|---|---|---|
| `VISION_API_KEY` | tự sinh → `storage/api-key.txt` | Key để XXTouch và trang quản trị gọi API |
| `VISION_PORT` / `VISION_HOST` | `3011` / `0.0.0.0` | |
| `VISION_OCR_WORKERS` | 6 (code), **4 trong `ecosystem.config.js`** | Số process OCR. Mỗi worker dùng khoảng 600 MB RAM (torch + mô hình) |
| `VISION_OCR_THREADS` | 2 | Số luồng CPU của mỗi worker |
| `VISION_DEFAULT_LANG` | `auto` | |
| `VISION_ALT_LANGS` | `korean,th,cyrillic,arabic` | Các mô hình phụ thử thêm khi `language=auto` |
| `VISION_AI_PROVIDER` | `off` | `off` · `anthropic` · `mock` |
| `VISION_AI_MODEL` | `claude-opus-5-5` | |
| `VISION_AI_EFFORT` | `medium` | `low` · `medium` · `high` … |
| `VISION_AI_FALLBACK` | `default` | Server-side fallback khi model từ chối. `off` để tắt |
| `ANTHROPIC_API_KEY` | – | Chỉ cần khi `VISION_AI_PROVIDER=anthropic` |
| `VISION_QUEUE_MAX` | 300 | Số job tối đa được chờ, vượt thì trả `VISION_QUEUE_FULL` |
| `VISION_JOB_TTL_MS` | 600000 | |
| `VISION_CACHE_TTL_MS` | 5000 | Trong 5 giây, ảnh giống hệt **từ cùng thiết bị** được trả lại kết quả cũ |
| `VISION_TRUST_PROXY` | `false` | Chỉ bật khi đứng sau cloudflared hoặc proxy chạy trên chính máy này |

**Gợi ý số worker:**

| Máy chủ | Cấu hình |
|---|---|
| 8 nhân / 16 GB | `VISION_OCR_WORKERS=4`, `VISION_OCR_THREADS=2` (khoảng 2,4 GB RAM cho OCR) |
| 20 nhân / 32 GB (máy hiện tại) | Có thể lên 8 worker. Xem số đo trong `VISION_PERFORMANCE_REPORT.md` |

Worker OCR tự hạ độ ưu tiên CPU xuống *Below Normal*, để server 3001 và các dịch vụ khác luôn được ưu tiên.

## 4. Chạy

> Claude **không** tự start hay restart production. Các lệnh dưới đây do bạn chạy khi sẵn sàng.

```powershell
pm2 start C:\ALL_CODE_BUIL_PC\ORC_XXtouch\ecosystem.config.js
pm2 save
pm2 logs vision-ocr --lines 50
```

Server sẵn sàng khi log in ra `✅ ORC_XXtouch Vision đang chạy` và `GET /health` trả `"status":"ok"`. Worker cần khoảng 10–15 giây để nạp mô hình.

- Trang quản trị: `http://<IP>:3011/vision_admin`. Nhập API key ở góc trên bên phải.
- Mở firewall Windows cho cổng **3011 TCP Inbound** nếu iPhone gọi qua LAN.

## 5. Kiểm tra sau khi chạy

```powershell
cd C:\ALL_CODE_BUIL_PC\ORC_XXtouch
npm test                                                 # test dùng server tạm ở cổng ngẫu nhiên, không đụng 3011
node bench\ocr_check.js http://127.0.0.1:3011 <API_KEY>  # độ chính xác trên ảnh mẫu
```

## 6. Gỡ hoặc quay lại trạng thái cũ (rollback)

```powershell
pm2 delete vision-ocr
pm2 save
# (tuỳ chọn) xoá hẳn thư mục C:\ALL_CODE_BUIL_PC\ORC_XXtouch
```

Server 3001 không cần làm gì, vì Vision không thay đổi bất kỳ file, process hay cấu hình nào của nó.

## 7. Bảo mật

- API key bắt buộc với mọi endpoint, so sánh chống dò theo thời gian (timing-safe). Key rỗng không được cho qua.
- Ảnh tạm lưu ở `storage/tmp` với tên ngẫu nhiên (không dùng tên file người gửi), xoá ngay sau khi xử lý, kể cả khi lỗi hoặc client ngắt kết nối. Mỗi phút dọn thêm file mồ côi.
- Không ghi ảnh hay nội dung OCR vào log.
- Tên màn hình mẫu được kiểm tra bằng regex, tra bằng `Map` và chặn `__proto__` / `constructor`.
- Job tách theo `device_id`: thiết bị khác không đọc được.
- `.env`, `storage/` và `.venv/` nằm trong `.gitignore`.
