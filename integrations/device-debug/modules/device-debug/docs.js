/**
 * modules/device-debug/docs.js
 * -----------------------------------------------------------------------------
 * Tự ĐĂNG KÝ API của AI Device Debug vào trang "API Documentation" lúc server khởi động.
 * KHÔNG sửa docs/api-registry.js: chỉ thêm phần tử vào mảng groups/endpoints mà registry
 * export ra (docs đọc các mảng này mỗi request) + thêm nhóm vào danh sách nhóm công khai.
 * -> trang docs, code mẫu (curl/axios/fetch/python/php/nodejs/lua), Try API, OpenAPI/Postman
 *    tự có mục "AI Device Debug". Xác thực hiển thị: X-API-Key (như mọi API công khai khác).
 */
'use strict';

const GROUP = 'DeviceDebug';

function register() {
  let registry; let policy;
  try {
    registry = require('../../docs/api-registry');
    policy = require('../../docs/policy');
  } catch (_) { return false; }
  if (!registry || !Array.isArray(registry.endpoints) || !Array.isArray(registry.groups)) return false;
  if (registry.endpoints.some((e) => e.id === 'dd_event')) return true; // đã đăng ký

  const T = (vi, en) => ({ vi, en: en || vi });
  const H_JSON = { name: 'Content-Type', value: 'application/json', required: true };
  const H_IMG = { name: 'Content-Type', value: 'application/vnd.dpm-debug+json', required: true, desc: T('Bắt buộc đúng giá trị này khi gửi ảnh dạng JSON base64.', 'Must be exactly this when sending a base64 JSON image.') };
  const E = (code, msg, err) => ({ code, message: msg, example: { ok: false, error: err } });
  const ERRS = [E(400, 'Bad Request', 'eventType không hợp lệ'), E(401, 'Unauthorized', 'Chưa đăng nhập hoặc thiếu API Key hợp lệ.'), E(404, 'Not Found', 'deviceId không có trong danh sách Thiết bị.')];
  const ep = (o) => Object.assign({ version: 'v1', status: 'stable', headers: [], pathParams: [], query: [], body: null, responses: {}, errors: [], auth: 'apikey', group: GROUP }, o);
  const TYPES = 'ERROR | TEXT | LOG | STACK | SCREENSHOT | IMAGE | DEVICE_INFO | APP_INFO | NETWORK_ERROR | XTOUCH_RESULT';

  registry.groups.push({ id: GROUP, icon: 'bi-bug', label: T('AI Device Debug', 'AI Device Debug') });
  registry.endpoints.push(
    ep({
      id: 'dd_event', method: 'POST', path: '/api/device-debug/event',
      summary: T('Gửi lỗi / log / thông tin', 'Send error / log / info'),
      description: T(
        'Gửi 1 sự kiện debug của 1 thiết bị lên server (lỗi, log, stack trace, thông tin máy/app...). deviceId phải có trong danh sách Thiết bị. '
        + 'Gửi lại cùng eventId sẽ KHÔNG tạo bản trùng (trả duplicate:true). Mật khẩu/token trong log được server tự che. '
        + `eventType: ${TYPES}. Trên phone có thể dùng sẵn thư viện dpm_debug.lua (AI Device Debug → Cài đặt).`,
        'Send one debug event of a device (error, log, stack trace, device/app info...). deviceId must exist in the Devices list. '
        + `Re-sending the same eventId does NOT create a duplicate (returns duplicate:true). Passwords/tokens in logs are masked by the server. eventType: ${TYPES}.`),
      headers: [H_JSON],
      body: {
        example: {
          deviceId: 49, eventId: 'LOGIN-0001', eventType: 'ERROR', application: 'LoginScript.lua',
          message: 'Không tìm thấy nút Đăng nhập', log: 'step1 ok\nstep2 fail', stack: 'main.lua:42: in function <main.lua:30>',
          deviceIp: '192.168.5.21', info: { frontApp: 'com.facebook.Facebook', battery: 0.8 },
        },
        fields: [
          { name: 'deviceId', type: 'number', required: true, desc: T('ID thiết bị (cột ID ở trang AI Device Debug → Thiết bị)', 'Device ID') },
          { name: 'eventId', type: 'string', required: false, desc: T('Mã sự kiện do bạn đặt (4-80 ký tự A-Z a-z 0-9 _ . : -). Bỏ trống = server tự sinh.', 'Your event id; empty = auto') },
          { name: 'eventType', type: 'string', required: false, desc: T(`Loại sự kiện (mặc định ERROR): ${TYPES}`, `Event type (default ERROR): ${TYPES}`) },
          { name: 'application', type: 'string', required: false, desc: T('Tên app/script phát sinh lỗi', 'App/script name') },
          { name: 'message', type: 'string', required: false, desc: T('Thông báo lỗi ngắn (≤ 4000 ký tự)', 'Short error message') },
          { name: 'log', type: 'string', required: false, desc: T('Nội dung log (≤ 200KB)', 'Log text (≤ 200KB)') },
          { name: 'stack', type: 'string', required: false, desc: T('Stack trace (≤ 100KB)', 'Stack trace (≤ 100KB)') },
          { name: 'deviceIp', type: 'string', required: false, desc: T('IP máy tự báo (server đối chiếu với danh sách Thiết bị)', 'Self-reported device IP') },
          { name: 'info', type: 'object', required: false, desc: T('Thông tin thêm (object JSON ≤ 20KB)', 'Extra info (JSON object)') },
        ],
      },
      responses: { 200: { example: { ok: true, duplicate: false, event: { eventId: '49:LOGIN-0001', deviceId: 49, eventType: 'ERROR', category: 'UI', status: 'NEW', createdAt: 1795847409687 }, warnings: [] } } },
      errors: ERRS,
    }),
    ep({
      id: 'dd_log', method: 'POST', path: '/api/device-debug/log',
      summary: T('Ghi thêm log vào sự kiện', 'Append log to an event'),
      description: T('Nối thêm log vào 1 sự kiện ĐÃ GỬI của cùng thiết bị (dùng eventId đã gửi ở /event).', 'Append log text to an already-sent event of the same device.'),
      headers: [H_JSON],
      body: {
        example: { deviceId: 49, eventId: 'LOGIN-0001', log: 'retry 3 -> fail' },
        fields: [
          { name: 'deviceId', type: 'number', required: true, desc: T('ID thiết bị', 'Device ID') },
          { name: 'eventId', type: 'string', required: true, desc: T('eventId đã gửi', 'Existing eventId') },
          { name: 'log', type: 'string', required: true, desc: T('Log cần nối thêm (≤ 100KB)', 'Log to append') },
        ],
      },
      responses: { 200: { example: { ok: true, eventId: '49:LOGIN-0001', logBytes: 42 } } },
      errors: ERRS,
    }),
    ep({
      id: 'dd_image', method: 'POST', path: '/api/device-debug/image',
      summary: T('Gửi ảnh màn hình', 'Send screenshot'),
      description: T(
        'Gửi ảnh JPEG/PNG (≤ 5MB) dạng base64 trong JSON. BẮT BUỘC header Content-Type: application/vnd.dpm-debug+json và deviceId trên URL (?deviceId=). '
        + 'Có eventId -> gắn ảnh vào sự kiện đó; không có -> tự tạo sự kiện SCREENSHOT. Server kiểm tra chữ ký file, từ chối file không phải ảnh. '
        + 'Cách khác: gửi BYTES ẢNH THÔ với Content-Type image/jpeg (metadata đặt trên URL: ?deviceId=&eventId=&message=).',
        'Send a JPEG/PNG (≤ 5MB) as base64 in JSON. REQUIRED header Content-Type: application/vnd.dpm-debug+json and deviceId in the URL (?deviceId=). '
        + 'With eventId -> attached to that event; without -> a SCREENSHOT event is created. Alternative: raw image bytes with Content-Type image/jpeg (metadata in the query string).'),
      headers: [H_IMG],
      query: [{ name: 'deviceId', required: true, example: '49', desc: T('ID thiết bị', 'Device ID') }],
      body: {
        example: { eventId: 'LOGIN-0001', kind: 'screenshot', message: 'Màn hình lúc lỗi', imageBase64: '/9j/4AAQSkZJRgABAQAAAQABAAD...' },
        fields: [
          { name: 'imageBase64', type: 'string', required: true, desc: T('Ảnh JPEG/PNG mã hoá base64 (có/không tiền tố data:image/...;base64,)', 'Base64 JPEG/PNG') },
          { name: 'eventId', type: 'string', required: false, desc: T('Gắn vào sự kiện đã gửi', 'Attach to an existing event') },
          { name: 'kind', type: 'string', required: false, desc: T('screenshot | image', 'screenshot | image') },
          { name: 'message', type: 'string', required: false, desc: T('Ghi chú (khi tự tạo sự kiện mới)', 'Note (when a new event is created)') },
        ],
      },
      responses: { 200: { example: { ok: true, imageId: '2e3d3a7c-89e0-4dbc-9e2c-9b32152d2a88', eventId: '49:LOGIN-0001', mime: 'image/jpeg', width: 750, height: 1334, bytes: 166138 } } },
      errors: [E(400, 'Bad Request', 'Thiếu imageBase64.'), E(413, 'Payload Too Large', 'Ảnh quá lớn (>5MB).'), E(415, 'Unsupported Media Type', 'File không phải ảnh JPEG/PNG hợp lệ.'), ERRS[1], ERRS[2]],
    }),
    ep({
      id: 'dd_events', method: 'GET', path: '/api/device-debug/events',
      summary: T('Danh sách sự kiện', 'List events'),
      description: T('Lấy danh sách sự kiện debug (mới nhất trước), lọc theo thiết bị / loại / nhóm lỗi / trạng thái / từ khoá. '
        + 'Lỗi NEW được trả về sẽ tự chuyển READ sau lần gọi này (lấy lỗi mới: ?status=NEW — mỗi lỗi chỉ nhận 1 lần). Admin xem trên Dashboard KHÔNG đổi trạng thái.',
      'List debug events (newest first) with filters. NEW events returned are marked READ after this call (use ?status=NEW to fetch each new error once). Viewing on the Dashboard does not change status.'),
      query: [
        { name: 'deviceId', required: false, example: '49', desc: T('Lọc theo thiết bị', 'Filter by device') },
        { name: 'type', required: false, example: '', desc: T(`Loại: ${TYPES}`, `Type: ${TYPES}`) },
        { name: 'category', required: false, example: '', desc: T('NETWORK | XTOUCH | APPLICATION | SERVER | UI | INFO | UNKNOWN', 'Category') },
        { name: 'status', required: false, example: '', desc: T('NEW | READ | RESOLVED | IGNORED', 'Status') },
        { name: 'q', required: false, example: '', desc: T('Từ khoá trong lỗi / log / stack', 'Keyword') },
        { name: 'limit', required: false, example: '50', desc: T('Số dòng (≤ 1000)', 'Rows (≤ 1000)') },
      ],
      responses: { 200: { example: { ok: true, events: [{ eventId: '49:LOGIN-0001', deviceId: 49, deviceName: '5.21 TEST', eventType: 'ERROR', category: 'UI', message: 'Không tìm thấy nút Đăng nhập', images: 1, status: 'NEW', createdAt: 1795847409687 }] } } },
      errors: [ERRS[1]],
    }),
    ep({
      id: 'dd_event_detail', method: 'GET', path: '/api/device-debug/events/{eventId}',
      summary: T('Chi tiết sự kiện', 'Event detail'),
      description: T('Chi tiết 1 sự kiện: lỗi, log, stack, thông tin, danh sách ảnh (url xem ảnh) và lịch sử xử lý. Lỗi đang NEW sẽ chuyển READ sau lần gọi này.', 'Event detail with log, stack, info, images and timeline. A NEW event is marked READ after this call.'),
      pathParams: [{ name: 'eventId', example: '49:LOGIN-0001', desc: T('eventId đầy đủ (dạng <deviceId>:<eventId>)', 'Full eventId') }],
      responses: { 200: { example: { ok: true, event: { eventId: '49:LOGIN-0001', message: 'Không tìm thấy nút Đăng nhập', log: 'step1 ok\nstep2 fail', images: [{ imageId: '2e3d3a7c-...', url: '/api/device-debug/image/2e3d3a7c-...', width: 750, height: 1334 }], timeline: [] } } } },
      errors: [ERRS[1], E(404, 'Not Found', 'Không có event.')],
    }),
    ep({
      id: 'dd_image_ocr', method: 'GET', path: '/api/device-debug/image/{imageId}/ocr',
      summary: T('Đọc chữ (OCR) trong ảnh debug', 'OCR text of a debug image'),
      description: T(
        'Đọc chữ trong 1 ảnh debug đã gửi lên, nhiều ngôn ngữ (Việt đủ dấu, Anh, Trung, Nhật, Hàn, Thái, Nga...). Mỗi dòng có toạ độ pixel ảnh gốc '
        + '(x, y, w, h) và tâm cx, cy để tap. roi=x1,y1,x2,y2 để chỉ đọc 1 vùng (toạ độ trả về vẫn theo ảnh gốc). Kết quả được lưu lại, gọi lại trả ngay (cached:true); refresh=1 để đọc lại.',
        'OCR a stored debug image, multi-language. Each line has original-image pixel box (x, y, w, h) and centre cx, cy for tapping. roi=x1,y1,x2,y2 reads only that region. Results are cached; refresh=1 to re-read.'),
      pathParams: [{ name: 'imageId', example: '2e3d3a7c-...', desc: T('imageId (lấy từ chi tiết sự kiện / danh sách ảnh)', 'imageId from event detail / image list') }],
      query: [
        { name: 'lang', required: false, example: 'vi', desc: T('auto | vi | en | zh | ja | ko | th | ru | ar | hi | el | uk | he | km | lo | my | bn | ta | te | si | ka | hy | am | gu | pa | kn | ml (mặc định auto; chọn đúng ngôn ngữ sẽ nhanh và chuẩn hơn)', 'auto | vi | en | zh | ja | ko | th | ru | ar | hi | el | uk | he | km | lo | my | bn | ta | te | si | ka | hy | am | gu | pa | kn | ml') },
        { name: 'roi', required: false, example: '30,740,720,830', desc: T('Vùng cần đọc x1,y1,x2,y2', 'Region x1,y1,x2,y2') },
        { name: 'refresh', required: false, example: '1', desc: T('1 = bỏ kết quả đã lưu, đọc lại', '1 = ignore cache') },
      ],
      responses: { 200: { example: { ok: true, ocr: { imageId: '2e3d3a7c-...', engine: 'vision-ocr (rapidocr+easyocr)', lang: 'vi', roi: null, width: 750, height: 1334, text: 'Tiếp tục\nMất khoảng 30 giây', lines: [{ text: 'Tiếp tục', x: 300, y: 756, w: 152, h: 63, cx: 376, cy: 788, conf: 0.98 }], cached: false } } } },
      errors: [E(400, 'Bad Request', 'roi phải dạng x1,y1,x2,y2 (pixel ảnh gốc).'), ERRS[1], E(404, 'Not Found', 'Không có ảnh.'), E(502, 'Bad Gateway', 'Server OCR 3011 không dùng được ...')],
    }),
    ep({
      id: 'dd_ocr', method: 'POST', path: '/api/device-debug/ocr',
      summary: T('OCR ảnh: lấy text + vùng + toạ độ', 'OCR an image: text + box + coordinates'),
      description: T(
        'Gửi 1 ảnh PNG/JPEG, nhận ngay chữ trong ảnh. MỖI DÒNG có: text, VÙNG (x, y, w, h — góc trái trên + rộng/cao) và TOẠ ĐỘ tâm (cx, cy) để tap — pixel theo ảnh gốc. '
        + 'roi=x1,y1,x2,y2 chỉ đọc 1 vùng (toạ độ trả về vẫn theo ảnh gốc). find="chữ" trả thêm matches/found/first = các dòng chứa chữ đó (không phân biệt hoa thường & dấu). '
        + 'Ảnh KHÔNG được lưu lại. Gửi base64 trong JSON với Content-Type: application/vnd.dpm-debug+json; hoặc gửi BYTES ẢNH THÔ (Content-Type image/png | image/jpeg) và đặt lang/roi/find trên URL. '
        + 'Phone dùng Device Token (X-Device-Id + X-Device-Token, có sẵn trong dpm_debug.lua: DBG.ocr{...}).',
        'Send a PNG/JPEG and get its text immediately. EACH LINE has text, BOX (x, y, w, h) and CENTRE (cx, cy) for tapping, in original-image pixels. '
        + 'roi=x1,y1,x2,y2 reads only a region. find="text" adds matches/found/first (case & accent insensitive). The image is NOT stored. '
        + 'Send base64 JSON with Content-Type application/vnd.dpm-debug+json, or raw image bytes (image/png | image/jpeg) with lang/roi/find in the query.'),
      headers: [H_IMG],
      query: [
        { name: 'lang', required: false, example: 'vi', desc: T('vi | en | auto | zh | ja | ko | th | ru | ar | hi | el | uk | he | km | lo | my | bn | ta | te | si | ka | hy | am | gu | pa | kn | ml (mặc định vi — nhanh nhất cho màn tiếng Việt/Anh; màn Hàn/Thái/Nga dùng auto hoặc đúng mã)', 'vi | en | auto | zh | ja | ko | th | ru | ar | hi | el | uk | he | km | lo | my | bn | ta | te | si | ka | hy | am | gu | pa | kn | ml (default vi)') },
        { name: 'roi', required: false, example: '30,740,720,830', desc: T('Chỉ đọc vùng x1,y1,x2,y2 (khi gửi bytes thô)', 'Region x1,y1,x2,y2 (raw-bytes mode)') },
        { name: 'find', required: false, example: 'Tiếp tục', desc: T('Tìm dòng chứa chữ này (khi gửi bytes thô)', 'Find lines containing this text (raw-bytes mode)') },
      ],
      body: {
        example: { imageBase64: 'iVBORw0KGgoAAAANSUhEUgAA...', lang: 'vi', roi: '0,600,750,1000', find: 'Tiếp tục' },
        fields: [
          { name: 'imageBase64', type: 'string', required: true, desc: T('Ảnh PNG/JPEG base64 (có/không tiền tố data:image/...;base64,)', 'Base64 PNG/JPEG') },
          { name: 'lang', type: 'string', required: false, desc: T('Ngôn ngữ (mặc định vi)', 'Language (default vi)') },
          { name: 'roi', type: 'string', required: false, desc: T('Vùng cần đọc x1,y1,x2,y2', 'Region x1,y1,x2,y2') },
          { name: 'find', type: 'string', required: false, desc: T('Chữ cần tìm -> matches, found, first', 'Text to find -> matches, found, first') },
        ],
      },
      responses: { 200: { example: { ok: true, ocr: { engine: 'vision-ocr (rapidocr+easyocr)', lang: 'vi', roi: [0, 600, 750, 1000], width: 750, height: 1334, format: 'png', text: 'Tiếp tục\nMất khoảng 30 giây', count: 2,
        lines: [{ text: 'Tiếp tục', x: 300, y: 756, w: 152, h: 63, cx: 376, cy: 788, conf: 0.98 }, { text: 'Mất khoảng 30 giây', x: 250, y: 840, w: 250, h: 40, cx: 375, cy: 860, conf: 0.95 }],
        find: 'Tiếp tục', found: true, first: { text: 'Tiếp tục', x: 300, y: 756, w: 152, h: 63, cx: 376, cy: 788, conf: 0.98 }, matches: [{ text: 'Tiếp tục', x: 300, y: 756, w: 152, h: 63, cx: 376, cy: 788, conf: 0.98 }], ms: 850 } } } },
      errors: [E(400, 'Bad Request', 'roi phải dạng x1,y1,x2,y2 (pixel ảnh gốc).'), ERRS[1], E(413, 'Payload Too Large', 'Dữ liệu quá lớn.'), E(415, 'Unsupported Media Type', 'Chỉ nhận ảnh PNG hoặc JPEG.'), E(502, 'Bad Gateway', 'Server OCR 3011 không dùng được ...')],
    }),
    ep({
      id: 'dd_screen_ocr', method: 'GET', path: '/api/device-debug/device/{deviceId}/screen-ocr',
      summary: T('OCR màn hình hiện tại của thiết bị', 'OCR the current screen of a device'),
      description: T(
        'Server chụp màn hình THẬT của thiết bị qua XTouch (PNG, chạy được cả khi phone đang chạy script) rồi đọc chữ. Trả text + VÙNG (x, y, w, h) + TOẠ ĐỘ tâm (cx, cy) theo pixel màn hình — dùng để tap. '
        + 'roi chỉ đọc 1 vùng; find tìm chữ (không phân biệt hoa thường & dấu). Không lưu ảnh, không tạo sự kiện.',
        'The server captures the device screen via XTouch (PNG) and OCRs it. Returns text + BOX + CENTRE in screen pixels. roi / find as in OCR. Nothing is stored.'),
      pathParams: [{ name: 'deviceId', example: '49', desc: T('ID thiết bị', 'Device ID') }],
      query: [
        { name: 'lang', required: false, example: 'vi', desc: T('vi | en | auto | zh | ja | ko | th | ru | ar | hi | el | uk | he | km | lo | my | bn | ta | te | si | ka | hy | am | gu | pa | kn | ml (mặc định vi)', 'Language (default vi)') },
        { name: 'roi', required: false, example: '0,600,750,1000', desc: T('Vùng x1,y1,x2,y2', 'Region x1,y1,x2,y2') },
        { name: 'find', required: false, example: 'Đăng nhập', desc: T('Chữ cần tìm -> matches, found, first', 'Text to find') },
      ],
      responses: { 200: { example: { ok: true, ocr: { deviceId: 49, deviceIp: '192.168.5.21', capturedAt: 1796000000000, engine: 'vision-ocr (rapidocr+easyocr)', lang: 'vi', roi: null, width: 750, height: 1334, format: 'png', text: 'Đăng nhập\nTạo tài khoản mới', count: 2,
        lines: [{ text: 'Đăng nhập', x: 290, y: 700, w: 170, h: 50, cx: 375, cy: 725, conf: 0.99 }, { text: 'Tạo tài khoản mới', x: 230, y: 1180, w: 290, h: 46, cx: 375, cy: 1203, conf: 0.97 }],
        find: 'dang nhap', found: true, first: { text: 'Đăng nhập', x: 290, y: 700, w: 170, h: 50, cx: 375, cy: 725, conf: 0.99 }, matches: [{ text: 'Đăng nhập', x: 290, y: 700, w: 170, h: 50, cx: 375, cy: 725, conf: 0.99 }], ms: 1200 } } } },
      errors: [E(400, 'Bad Request', 'Device không chạy XTouch.'), ERRS[1], E(404, 'Not Found', 'Device không có trong Registry.'), E(502, 'Bad Gateway', 'Không chụp được màn hình (...). Device offline?')],
    }),
    ep({
      id: 'dd_screenshot_request', method: 'POST', path: '/api/device-debug/device/{deviceId}/screenshot-request',
      summary: T('Yêu cầu chụp màn hình ngay', 'Request a screenshot now'),
      description: T('Server chụp màn hình thiết bị qua XTouch ngay lập tức (kể cả khi phone đang chạy script khác) và lưu thành sự kiện SCREENSHOT.', 'Server captures the device screen via XTouch immediately and stores it as a SCREENSHOT event.'),
      pathParams: [{ name: 'deviceId', example: '49', desc: T('ID thiết bị', 'Device ID') }],
      headers: [H_JSON],
      body: { example: { format: 'png' }, fields: [
        { name: 'format', type: 'string', required: false, desc: T('png (mặc định — màu chuẩn 100% như screen.get_color, dùng để lấy điểm màu) | jpg', 'png (default — exact colours, same as screen.get_color) | jpg') },
        { name: 'sessionId', type: 'string', required: false, desc: T('Gắn ảnh vào phiên debug', 'Attach to a debug session') },
      ] },
      responses: { 200: { example: { ok: true, imageId: '6cf9c678-...', eventId: '49:49-800e4917-...', width: 750, height: 1334, xtouch: { code: 0, message: 'Operation succeeded' } } } },
      errors: [ERRS[1], E(404, 'Not Found', 'Device không có trong Registry.'), E(502, 'Bad Gateway', 'Không chụp được màn hình. Device offline?')],
    }),
    ep({
      id: 'dd_banned_ip', method: 'POST', path: '/api/device-debug/banned-ip',
      summary: T('Báo IP bị ban (acc DIE)', 'Report a banned IP (dead account)'),
      description: T(
        'Báo IP mà acc bị DIE kèm quốc gia của IP đó. Server gộp 1 dòng / IP: báo lại cùng IP chỉ tăng "số lần" và lưu lịch sử (acc, máy, app). '
        + 'Gửi nhiều IP 1 lần: { items: [ {ip, country}, ... ] } (≤ 500; có 1 IP sai thì cả lô bị từ chối, không ghi dở dang). '
        + 'IPv4/IPv6 đều được; "1.2.3.4:8080" tự bỏ cổng. deviceId tuỳ chọn (có thì phải nằm trong danh sách Thiết bị). Danh sách này KHÔNG bị tự dọn theo hạn lưu trữ.',
        'Report the IP on which an account died, with its country. One row per IP: re-reporting increments the count and stores history. '
        + 'Batch: { items: [ {ip, country}, ... ] } (≤ 500, all-or-nothing). IPv4/IPv6; ports are stripped. deviceId is optional.'),
      headers: [H_JSON],
      body: {
        example: { ip: '203.0.113.8', country: 'VN', account: '100089xxxx', app: 'Facebook', reason: 'checkpoint 956', deviceId: 49 },
        fields: [
          { name: 'ip', type: 'string', required: true, desc: T('IP lúc acc DIE (IP proxy / IP public)', 'IP at the time the account died') },
          { name: 'country', type: 'string', required: false, desc: T('Quốc gia của IP (VN, US… — mã 2 chữ tự viết HOA). Báo lại không kèm country thì giữ giá trị cũ.', 'Country of the IP (VN, US…)') },
          { name: 'account', type: 'string', required: false, desc: T('Acc bị DIE (uid / email, ≤ 128 ký tự). KHÔNG gửi mật khẩu.', 'Dead account id (no passwords)') },
          { name: 'app', type: 'string', required: false, desc: T('App / nền tảng (Facebook, TikTok…)', 'App / platform') },
          { name: 'reason', type: 'string', required: false, desc: T('Lý do (checkpoint, disabled…; ≤ 500 ký tự)', 'Reason') },
          { name: 'deviceId', type: 'number', required: false, desc: T('ID thiết bị báo (tuỳ chọn)', 'Reporting device id (optional)') },
          { name: 'items', type: 'array', required: false, desc: T('Gửi nhiều IP: mảng các object như trên (≤ 500)', 'Batch of objects as above (≤ 500)') },
        ],
      },
      responses: { 200: { example: { ok: true, ip: '203.0.113.8', country: 'VN', isNew: true, reports: 1 } } },
      errors: [E(400, 'Bad Request', 'IP không hợp lệ: abc'), ERRS[1], ERRS[2]],
    }),
    ep({
      id: 'dd_banned_ips', method: 'GET', path: '/api/device-debug/banned-ips',
      summary: T('Xuất toàn bộ IP bị ban', 'Export all banned IPs'),
      description: T(
        'Xuất TOÀN BỘ IP đã bị báo ban để so sánh / loại trừ. format=txt trả mỗi dòng 1 IP (dễ nạp vào script nhất); withCountry=1 -> "IP|VN". '
        + 'format=csv mở được bằng Excel; format=json kèm thống kê theo quốc gia. Lọc: country (nhiều mã cách nhau dấu phẩy), days, q, minReports. download=1 -> tải file.',
        'Export ALL banned IPs for comparison / exclusion. format=txt returns one IP per line; withCountry=1 -> "IP|VN". format=csv or json (with per-country counts). '
        + 'Filters: country (comma list), days, q, minReports. download=1 -> file download.'),
      query: [
        { name: 'format', required: false, example: 'txt', desc: T('json (mặc định) | txt | csv', 'json (default) | txt | csv') },
        { name: 'country', required: false, example: '', desc: T('Chỉ IP của quốc gia này, VD: VN hoặc VN,US', 'Only these countries, e.g. VN,US') },
        { name: 'days', required: false, example: '', desc: T('Chỉ IP bị báo trong N ngày gần nhất', 'Reported within the last N days') },
        { name: 'minReports', required: false, example: '', desc: T('Chỉ IP bị báo ≥ N lần', 'Reported at least N times') },
        { name: 'withCountry', required: false, example: '', desc: T('1 = định dạng txt kèm quốc gia "IP|VN"', '1 = txt as "IP|VN"') },
        { name: 'download', required: false, example: '', desc: T('1 = tải về dạng file', '1 = file download') },
      ],
      responses: { 200: { example: { ok: true, total: 2, matched: 2, countries: { VN: 1, US: 1 }, items: [{ ip: '203.0.113.8', country: 'VN', reports: 3, devices: 2, accounts: 3, lastApp: 'Facebook', firstAt: 1795847409687, lastAt: 1795933809687 }] } } },
      errors: [ERRS[1]],
    }),
    ep({
      id: 'dd_banned_check', method: 'POST', path: '/api/device-debug/banned-ip/check',
      summary: T('Lọc danh sách IP (loại trừ IP bị ban)', 'Filter IPs (exclude banned)'),
      description: T(
        'Gửi danh sách IP cần dùng -> server tách IP ĐÃ BỊ BAN và IP SẠCH (≤ 5000 IP / lần). Hỏi nhanh 1 IP: GET /api/device-debug/banned-ip/check?ip=1.2.3.4.',
        'Send candidate IPs -> server splits banned vs clean (≤ 5000 per call). Quick single check: GET /api/device-debug/banned-ip/check?ip=1.2.3.4.'),
      headers: [H_JSON],
      body: {
        example: { ips: ['203.0.113.8', '198.51.100.1', '1.2.3'] },
        fields: [{ name: 'ips', type: 'array', required: true, desc: T('Mảng IP cần kiểm tra', 'IPs to check') }],
      },
      responses: { 200: { example: { ok: true, banned: [{ ip: '203.0.113.8', country: 'VN', reports: 3, lastAt: 1795933809687 }], clean: ['198.51.100.1'], invalid: ['1.2.3'] } } },
      errors: [E(400, 'Bad Request', 'Thiếu ip / ips.'), ERRS[1]],
    }),
  );
  try { if (policy && policy.PUBLIC_GROUPS && policy.PUBLIC_GROUPS.add) policy.PUBLIC_GROUPS.add(GROUP); } catch (_) { /* bỏ qua */ }
  return true;
}

module.exports = { register };
