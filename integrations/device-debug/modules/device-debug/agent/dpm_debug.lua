--[[
  AI DEVICE DEBUG CENTER — XTouch Debug Agent (dpm_debug.lua)
  ---------------------------------------------------------------------------
  Thư viện ĐỘC LẬP: KHÔNG ghi đè script XTouch đang dùng. Script của bạn tự nạp khi cần:

      local DBG = dofile("/var/mobile/Media/1ferver/lua/scripts/dpm_debug.lua")

      DBG.report{ type = "ERROR", message = "Không tìm thấy nút Đăng nhập", log = "...", screenshot = true }
      DBG.screenshot("Kiểm tra UI bước 3")
      DBG.run(function() ... code có thể lỗi ... end, "TenScript")   -- lỗi -> tự gửi stack + ảnh

      DBG.banIP{ ip = "1.2.3.4", country = "VN", account = "uid123", app = "Facebook" } -- acc DIE
      local list, set = DBG.bannedIPs()            -- toàn bộ IP đã ban; set[ip] == true -> bỏ qua IP đó
      if DBG.isBanned("1.2.3.4") then ... end      -- hỏi nhanh 1 IP

      local r = DBG.ocr{ roi = {0, 600, 750, 1000} }   -- r.lines[i] = {text, x, y, w, h, cx, cy}; lang mặc định "vi"
      local x, y = DBG.findText("Đăng nhập")       -- toạ độ tâm chữ -> touch.tap(x, y)

  Chỉ gửi khi script GỌI (lỗi / cần ảnh / task thất bại) — KHÔNG chụp liên tục.
  Không gửi mật khẩu/token: server còn che thêm một lớp nữa.
]]

local DBG = {}
local CFG = {
  server   = "__SERVER_URL__",
  deviceId = "__DEVICE_ID__",
  token    = "__DEVICE_TOKEN__",
  timeout  = 20,
  retries  = 2,
  jpegQuality = 0.6,
  imageFormat = "png",   -- "png" = màu chuẩn 100% như screen.get_color (để lấy điểm màu) | "jpg" = ảnh nhẹ hơn
}
DBG.CFG = CFG

local function headers(ct)
  return { ["Content-Type"] = ct or "application/json", ["X-Device-Id"] = CFG.deviceId, ["X-Device-Token"] = CFG.token, ["User-Agent"] = "dpm-debug/1.0" }
end

local function post(path, body, ct)
  local url = CFG.server .. "/api/device-debug" .. path
  local lastc, lastb
  for i = 1, CFG.retries + 1 do
    local ok, c, h, b = pcall(http.post, url, CFG.timeout, headers(ct), body)
    if ok and c and c > 0 and c < 500 then
      local okj, data = pcall(json.decode, b or "")
      return c, (okj and data or nil)
    end
    lastc, lastb = c, b
    sys.msleep(1000 * i)
  end
  return lastc or 0, nil
end

local function safe(f, ...) local ok, v = pcall(f, ...); if ok then return v end return nil end

-- Chụp màn hình -> (data, content-type). PNG không nén (màu chuẩn); lỗi thì tự quay về JPEG.
local function snap(img)
  img = img or screen.image()
  if CFG.imageFormat ~= "jpg" then
    local ok, d = pcall(function() return img:png_data() end)
    if ok and d and #d > 0 then return d, "image/png" end
  end
  return img:jpeg_data(CFG.jpegQuality), "image/jpeg"
end

local function device_ip()
  local ip = safe(function() return device.ifaddrs and device.ifaddrs() end)
  if type(ip) == "table" then
    for _, it in ipairs(ip) do
      local a = type(it) == "table" and (it[2] or it.addr or it.address) or nil
      if type(a) == "string" and a:match("^%d+%.%d+%.%d+%.%d+$") and not a:match("^127%.") then return a end
    end
  end
  return nil
end

local function base_info()
  local okS, w, h = pcall(screen.size)   -- screen.size trả 2 giá trị -> không dùng safe() (chỉ giữ 1)
  if not okS then w, h = nil, nil end
  return {
    name = safe(function() return device.name() end),
    screen = w and (w .. "x" .. (h or "?")) or nil,
    frontApp = safe(function() return app.front_bid() end),
    battery = safe(function() return device.battery_level() end),
  }
end

local seq = 0
local function new_event_id()
  seq = seq + 1
  return string.format("%d-%d-%04d", os.time(), math.random(100000, 999999), seq)
end

--- Gửi 1 sự kiện. o = { type, message, log, stack, application, info, screenshot=true|false }
function DBG.report(o)
  o = o or {}
  local eid = o.eventId or new_event_id()
  local c, res = post("/event", json.encode({
    eventId = eid,
    eventType = o.type or "ERROR",
    application = o.application or safe(function() return app.front_bid() end) or "XTouch",
    message = o.message and tostring(o.message) or nil,
    log = o.log and tostring(o.log) or nil,
    stack = o.stack and tostring(o.stack) or nil,
    deviceIp = device_ip(),
    info = o.info or base_info(),
  }))
  local out = { http = c, ok = res and res.ok, eventId = res and res.event and res.event.eventId or eid, error = res and res.error }
  if o.screenshot and out.ok then
    local img = screen.image()
    local data, ct = snap(img)
    local c2, r2 = post("/image?eventId=" .. eid .. "&kind=screenshot", data, ct)
    out.image = { http = c2, ok = r2 and r2.ok, imageId = r2 and r2.imageId, error = r2 and r2.error }
  end
  return out
end

--- Bổ sung log vào event đã gửi.
function DBG.log(eventId, text)
  local c, res = post("/log", json.encode({ eventId = eventId, log = tostring(text or "") }))
  return { http = c, ok = res and res.ok, error = res and res.error }
end

--- Chụp màn hình gửi lên (tạo event SCREENSHOT).
function DBG.screenshot(message, eventType)
  local data, ct = snap()
  local q = "/image?kind=screenshot&eventType=" .. (eventType or "SCREENSHOT")
  if message then q = q .. "&message=" .. tostring(message):gsub("[^%w%-%._~ ]", function(ch) return string.format("%%%02X", ch:byte()) end):gsub(" ", "%%20") end
  local c, res = post(q, data, ct)
  return { http = c, ok = res and res.ok, imageId = res and res.imageId, eventId = res and res.eventId, error = res and res.error }
end

--- Chạy fn; nếu lỗi -> gửi ERROR kèm stack trace + screenshot, rồi trả lỗi cho người gọi.
function DBG.run(fn, name)
  local ok, err = xpcall(fn, debug.traceback)
  if not ok then
    local msg = tostring(err):match("^[^\n]*") or tostring(err)
    DBG.report({ type = "ERROR", application = name or "XTouch", message = msg, stack = tostring(err), screenshot = true })
  end
  return ok, err
end

--------------------------------------------------------------------------
-- IP BANNED: báo IP lúc acc DIE + quốc gia, lấy danh sách IP đã ban để loại trừ.
--------------------------------------------------------------------------
local function urlenc(s) return (tostring(s):gsub("[^%w%-%._~]", function(ch) return string.format("%%%02X", ch:byte()) end)) end

local function get(path)
  local url = CFG.server .. "/api/device-debug" .. path
  for i = 1, CFG.retries + 1 do
    local ok, c, h, b = pcall(http.get, url, CFG.timeout, headers())
    if ok and c and c > 0 and c < 500 then return c, b end
    sys.msleep(1000 * i)
  end
  return 0, nil
end

--- Báo 1 IP bị ban. o = { ip = "1.2.3.4", country = "VN", account = "uid/email", app = "Facebook", reason = "checkpoint" }
--- Hoặc nhiều IP 1 lần: DBG.banIP{ items = { {ip=..., country=...}, ... } }
function DBG.banIP(o)
  o = o or {}
  local c, res = post("/banned-ip", json.encode(o))
  return { http = c, ok = res and res.ok, isNew = res and res.isNew, reports = res and res.reports, error = res and res.error }
end

--- Lấy TOÀN BỘ IP đã ban -> (list, set). list = { "1.2.3.4", ... }; set["1.2.3.4"] = true.
--- country (tuỳ chọn) = "VN" hoặc "VN,US" để chỉ lấy IP của quốc gia đó.
function DBG.bannedIPs(country)
  local q = "/banned-ips?format=txt"
  if country and country ~= "" then q = q .. "&country=" .. urlenc(country) end
  local c, body = get(q)
  if c ~= 200 or type(body) ~= "string" then return nil, nil, "HTTP " .. tostring(c) end
  local list, set = {}, {}
  for ip in body:gmatch("[^\r\n]+") do list[#list + 1] = ip; set[ip] = true end
  return list, set
end

--------------------------------------------------------------------------
-- OCR: đọc chữ trên màn -> text + VÙNG (x, y, w, h) + TOẠ ĐỘ tâm (cx, cy) để tap. Ảnh không bị lưu.
--------------------------------------------------------------------------
--- local r = DBG.ocr{ lang = "vi", roi = {0, 600, 750, 1000}, find = "Tiếp tục" }
---   r.text            toàn bộ chữ (mỗi dòng 1 hàng)
---   r.lines[i]        { text, x, y, w, h, cx, cy, conf }   (pixel màn hình gốc)
---   r.found/r.first   khi có find: dòng đầu tiên chứa chữ đó (không phân biệt hoa thường & dấu)
--- o.image = ảnh có sẵn (screen.image()); không có thì tự chụp màn. Lỗi -> trả nil, "lý do".
function DBG.ocr(o)
  o = o or {}
  local data, ct = snap(o.image)
  local q = {}
  if o.lang then q[#q + 1] = "lang=" .. urlenc(o.lang) end
  if o.roi then q[#q + 1] = "roi=" .. urlenc(type(o.roi) == "table" and table.concat(o.roi, ",") or o.roi) end
  if o.find then q[#q + 1] = "find=" .. urlenc(o.find) end
  local old = CFG.timeout
  CFG.timeout = o.timeout or 60            -- OCR ảnh lớn có thể mất vài giây
  local c, res = post("/ocr" .. (#q > 0 and ("?" .. table.concat(q, "&")) or ""), data, ct)
  CFG.timeout = old
  if c ~= 200 or type(res) ~= "table" or not res.ok or type(res.ocr) ~= "table" then
    local e = type(res) == "table" and res.error or nil
    return nil, (type(e) == "string" and e) or ("HTTP " .. tostring(c))
  end
  local r = res.ocr
  if type(r.first) ~= "table" then r.first = nil end          -- null -> nil cho dễ dùng: if r.first then ...
  if type(r.lines) ~= "table" then r.lines = {} end
  return r
end

--- Tìm chữ trên màn -> cx, cy, line (nil nếu không thấy). Ví dụ:
---   local x, y = DBG.findText("Đăng nhập"); if x then touch.tap(x, y) end
function DBG.findText(text, o)
  o = o or {}; o.find = text
  local r, err = DBG.ocr(o)
  if not r then return nil, nil, err end
  -- JSON null trên XXTouch là userdata (json.null), không phải nil -> phải kiểm type
  if type(r.first) == "table" then return r.first.cx, r.first.cy, r.first end
  return nil, nil, "không thấy chữ"
end

--- Hỏi server 1 IP đã bị ban chưa -> true/false (nil nếu lỗi mạng).
function DBG.isBanned(ip)
  local c, body = get("/banned-ip/check?ip=" .. urlenc(ip))
  local okj, res = pcall(json.decode, body or "")
  if c ~= 200 or not okj or type(res) ~= "table" or not res.ok then return nil end
  return type(res.banned) == "table" and #res.banned > 0
end

return DBG
