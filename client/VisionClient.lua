--[[
  VisionClient.lua — client XXTouch cho ORC_XXtouch Vision server (cổng 3011)

  API dùng ở đây ĐÃ đối chiếu với script XXTouch đang chạy thật (socket.http, ltn12, json, sys.toast,
  nLog, touch.tap, screen.size). RIÊNG hàm chụp màn hình ra file (Vision.capture) CHƯA kiểm chứng
  trên máy của bạn → chạy Vision.selftest() trên 1 máy trước, xem log.

  Dùng nhanh:
    local Vision = require("VisionClient")      -- hoặc dofile(".../VisionClient.lua")
    Vision.config({ server = "http://192.168.4.251:3011", key = "API_KEY", device_id = "iphone-01" })
    local path = Vision.capture()                -- hoặc tự chụp rồi đưa đường dẫn file PNG
    local res, err = Vision.analyzeAndWait(path, { language = "vi", mode = "auto" }, 30)
    if res then
      local x, y = Vision.getTextPosition(res, "Tiếp tục", { no_accent = true })
      if x then touch.tap(x, y) end
      if Vision.hasError(res) then nLog("Lỗi: " .. tostring(Vision.getErrorType(res))) end
    end

  Hệ toạ độ: mọi x, y, width, height trả về là PIXEL của ẢNH GỬI LÊN, gốc góc trên-trái.
  Nếu gửi ảnh chụp toàn màn hình đúng độ phân giải máy → dùng thẳng cho touch.tap.
  Nếu gửi ảnh đã thu nhỏ/cắt → dùng Vision.toDevice(x, y, scale, offset_x, offset_y).
]]

local http  = require("socket.http")
local ltn12 = require("ltn12")
local okj, json = pcall(require, "json")
if not okj then json = _G.json end

local Vision = {}
local CFG = {
  server = "http://127.0.0.1:3011",
  key = "",
  device_id = nil,
  timeout = 30,          -- giây cho 1 request HTTP
  retries = 2,           -- số lần thử lại khi lỗi mạng / 429 / 503
  log = true,
}

local function log(s) if CFG.log then pcall(nLog, "[Vision] " .. tostring(s)) end end

CFG.name = nil                    -- tên hiển thị trên trang Thiết bị
CFG.heartbeat_interval = 15       -- giây; server báo offline sau 45 giây im lặng
CFG.device_id_file = "/var/mobile/Media/1ferver/lua/scripts/.vision_device_id"
CFG.client_version = "VisionClient.lua/2.0"

-- device_id ỔN ĐỊNH: sinh ngẫu nhiên 1 lần rồi lưu file; KHÔNG dùng UDID/số điện thoại/Apple ID
local function stable_device_id()
  local f = io.open(CFG.device_id_file, "r")
  if f then
    local id = (f:read("*l") or ""):gsub("%s+", "")
    f:close()
    if id:match("^[%w_%-%.:]+$") and #id >= 3 and #id <= 64 then return id end
  end
  math.randomseed(os.time() + math.floor((os.clock() * 1e6) % 1e6))
  local id = ("xxt-%08x%04x%04x"):format(math.random(0, 0x7fffffff), math.random(0, 0xffff), math.random(0, 0xffff))
  local w = io.open(CFG.device_id_file, "w")
  if w then w:write(id); w:close() end
  return id
end

function Vision.config(t)
  for k, v in pairs(t or {}) do CFG[k] = v end
  if not CFG.device_id or CFG.device_id == "" then
    local ok, id = pcall(stable_device_id)
    CFG.device_id = ok and id or ("xxt-tmp-" .. tostring(os.time()))
  end
  return CFG
end

-- ───────────────────────── tiện ích ─────────────────────────
local function urlencode(s)
  return (tostring(s):gsub("[^%w%-_%.~]", function(c) return string.format("%%%02X", string.byte(c)) end))
end

local function query(params)
  local q = {}
  for k, v in pairs(params) do
    if v ~= nil and v ~= "" then
      if type(v) == "table" then v = json.encode(v) end
      q[#q + 1] = urlencode(k) .. "=" .. urlencode(v)
    end
  end
  return table.concat(q, "&")
end

local function sleep_ms(ms)
  if sys and sys.msleep then sys.msleep(ms) elseif sleep then sleep(ms) else os.execute("sleep " .. (ms / 1000)) end
end

local function decode(body)
  if not body or body == "" then return nil end
  local ok, data = pcall(json.decode, body)
  if ok then return data end
  return nil
end

-- Gửi request; trả (data, http_code). Thử lại có giới hạn với lỗi tạm thời.
-- body_file: đường dẫn file (stream) · json_body: table → gửi JSON
local function request(method, path, params, body_file, json_body, retries)
  local url = CFG.server .. "/api/v1/vision" .. path
  local qs = query(params or {})
  if qs ~= "" then url = url .. "?" .. qs end
  local attempt = 0
  local max_retries = retries or CFG.retries
  while true do
    attempt = attempt + 1
    local resp = {}
    local headers = { ["X-Vision-Key"] = CFG.key }
    local source
    if json_body then
      local s = json.encode(json_body)
      headers["Content-Type"] = "application/json"
      headers["Content-Length"] = tostring(#s)
      source = ltn12.source.string(s)
    elseif body_file then
      local f = io.open(body_file, "rb")
      if not f then return nil, -1, "Không mở được file " .. tostring(body_file) end
      local size = f:seek("end"); f:seek("set", 0)
      headers["Content-Type"] = "application/octet-stream"
      headers["Content-Length"] = tostring(size)
      source = ltn12.source.file(f)            -- stream file, không đọc hết vào RAM
    end
    http.TIMEOUT = CFG._timeout or CFG.timeout
    local ok, _, code = pcall(http.request, {
      url = url, method = method, headers = headers, source = source, sink = ltn12.sink.table(resp),
    })
    local data = decode(table.concat(resp))
    if ok and type(code) == "number" and code < 500 and code ~= 429 then
      return data, code
    end
    -- lỗi tạm thời: mạng, 429, 5xx
    local wait = 1000 * attempt
    if data and data.error and data.error.retry_after_ms then wait = data.error.retry_after_ms end
    if attempt > max_retries then
      log("request lỗi " .. method .. " " .. path .. " code=" .. tostring(code))
      return data, code
    end
    log("thử lại " .. attempt .. " sau " .. wait .. "ms (code=" .. tostring(code) .. ")")
    sleep_ms(wait)
  end
end

-- ───────────────────────── chụp màn hình ─────────────────────────
-- Thử lần lượt các API, mỗi API bọc pcall: không có thì sang cách sau, KHÔNG crash.
function Vision.capture(path)
  path = path or "/var/mobile/Media/1ferver/lua/scripts/vision_capture.png"
  local tries = {
    function() local img = screen.image(); return img and img.save_to_png_file and img:save_to_png_file(path) end,
    function() local img = screen.image(); return img and img.save_to_file and img:save_to_file(path) end,
    function() return screen.snapshot and screen.snapshot(path) end,
  }
  for i, fn in ipairs(tries) do
    local ok, r = pcall(fn)
    local f = io.open(path, "rb")
    if ok and f then f:close(); return path end
    if f then f:close() end
  end
  log("capture: không có API chụp màn hình phù hợp trên máy này")
  return nil
end

-- ───────────────────────── API chính ─────────────────────────
-- options: mode (ocr|auto|ai|deep), language (auto|vi|en|zh|ja|ko|th|ru|ar...), roi {x1,y1,x2,y2},
--          expected_screen, task_id, question, wait (ms, server chờ sẵn để khỏi poll)
function Vision.analyze(imagePath, options)
  options = options or {}
  local data, code = request("POST", "/analyze", {
    device_id = CFG.device_id, mode = options.mode, language = options.language, roi = options.roi,
    expected_screen = options.expected_screen, task_id = options.task_id, question = options.question,
    wait = options.wait,
  }, imagePath)
  if not data then return nil, "HTTP_" .. tostring(code) end
  if data.success == false and data.error then return nil, data.error.code, data end
  return data
end

function Vision.getJob(jobId, waitMs)
  local data, code = request("GET", "/jobs/" .. urlencode(jobId), { device_id = CFG.device_id, wait = waitMs })
  if not data then return nil, "HTTP_" .. tostring(code) end
  return data
end

-- Chờ job xong. Dùng long-poll của server (mỗi lần tối đa 20s) → rất ít request, không poll dồn dập.
function Vision.wait(jobId, timeoutSec)
  local deadline = os.time() + (timeoutSec or 30)
  local backoff = 500
  while os.time() < deadline do
    local remain = (deadline - os.time()) * 1000
    local job, err = Vision.getJob(jobId, math.max(1000, math.min(20000, remain)))
    if job then
      if job.status == "completed" then return job.result, nil, job end
      if job.status == "failed" or job.status == "expired" then
        return nil, (job.error and job.error.code) or job.status, job
      end
      backoff = 500
    else
      sleep_ms(backoff); backoff = math.min(backoff * 2, 4000)
    end
  end
  return nil, "VISION_CLIENT_TIMEOUT"
end

-- Gửi ảnh + chờ kết quả trong 1 lần gọi (khuyên dùng)
function Vision.analyzeAndWait(imagePath, options, timeoutSec)
  options = options or {}
  timeoutSec = timeoutSec or 30
  options.wait = options.wait or math.min(20000, timeoutSec * 1000)
  local job, err, raw = Vision.analyze(imagePath, options)
  if not job then return nil, err, raw end
  if job.status == "completed" then return job.result, nil, job end
  if job.status == "failed" then return nil, job.error and job.error.code, job end
  return Vision.wait(job.job_id, timeoutSec)
end

-- ───────────────────────── xử lý kết quả ─────────────────────────
local ACCENTS = {
  {"[àáạảãâầấậẩẫăằắặẳẵ]", "a"}, {"[ÀÁẠẢÃÂẦẤẬẨẪĂẰẮẶẲẴ]", "A"}, {"[èéẹẻẽêềếệểễ]", "e"}, {"[ÈÉẸẺẼÊỀẾỆỂỄ]", "E"},
  {"[ìíịỉĩ]", "i"}, {"[ÌÍỊỈĨ]", "I"}, {"[òóọỏõôồốộổỗơờớợởỡ]", "o"}, {"[ÒÓỌỎÕÔỒỐỘỔỖƠỜỚỢỞỠ]", "O"},
  {"[ùúụủũưừứựửữ]", "u"}, {"[ÙÚỤỦŨƯỪỨỰỬỮ]", "U"}, {"[ỳýỵỷỹ]", "y"}, {"[ỲÝỴỶỸ]", "Y"}, {"đ", "d"}, {"Đ", "D"},
}
-- Lua pattern không hiểu ký tự UTF-8 trong [...] → thay từng ký tự một
local ACCENT_MAP = {}
for _, pair in ipairs(ACCENTS) do
  local set = pair[1]:gsub("^%[", ""):gsub("%]$", "")
  for ch in set:gmatch("[%z\1-\127\194-\244][\128-\191]*") do ACCENT_MAP[ch] = pair[2] end
end
function Vision.removeAccents(s)
  return (tostring(s or ""):gsub("[%z\1-\127\194-\244][\128-\191]*", function(ch) return ACCENT_MAP[ch] or ch end))
end

local function norm(s, opt)
  s = tostring(s or "")
  if opt.no_accent then s = Vision.removeAccents(s) end
  if opt.ignore_case ~= false then s = s:lower() end
  return (s:gsub("%s+", " "))
end

-- Tìm dòng chữ. opt: exact (bool), no_accent (bool), ignore_case (mặc định true), min_confidence
function Vision.findText(result, text, opt)
  opt = opt or {}
  if not result or not result.ocr then return nil end
  local want = norm(text, opt)
  local best
  for _, it in ipairs(result.ocr.items or {}) do
    if (it.confidence or 0) >= (opt.min_confidence or 0) then
      local got = norm(it.text, opt)
      local hit = opt.exact and (got == want) or (not opt.exact and got:find(want, 1, true) ~= nil)
      if hit and (not best or (it.confidence or 0) > (best.confidence or 0)) then best = it end
    end
  end
  return best
end

-- Trả toạ độ TÂM của dòng chữ (dùng cho touch.tap)
function Vision.getTextPosition(result, text, opt)
  local it = Vision.findText(result, text, opt)
  if not it then return nil end
  return math.floor(it.x + it.width / 2), math.floor(it.y + it.height / 2), it
end

function Vision.tapText(result, text, opt)
  local x, y = Vision.getTextPosition(result, text, opt)
  if x then touch.tap(x, y); return true, x, y end
  return false
end

function Vision.hasError(result)
  if not result then return true end
  if result.errors and #result.errors > 0 then return true end
  return result.analysis and result.analysis.status == "error" or false
end

function Vision.getErrorType(result)
  if not result then return "NO_RESULT" end
  if result.errors and result.errors[1] then return result.errors[1].type, result.errors[1].message end
  if result.analysis and result.analysis.status == "error" then return "analysis_error", result.analysis.cause end
  return nil
end

-- Quy đổi toạ độ ảnh đã thu nhỏ/cắt → toạ độ màn hình thiết bị
function Vision.toDevice(x, y, scale, offset_x, offset_y)
  scale = scale or 1
  return math.floor(x / scale + (offset_x or 0)), math.floor(y / scale + (offset_y or 0))
end

-- Đăng ký màn hình mẫu (server sinh bộ điểm màu, dùng để nhận diện result.screen.name)
function Vision.registerScreen(name, imagePath, points)
  local data = request("POST", "/screens", { name = name, points = points or 32 }, imagePath)
  return data and data.success, data
end

-- Lấy bộ điểm màu chuẩn XXTouch từ 1 ảnh mẫu → dán vào screen.is_colors / screen.find_color
function Vision.colorSignature(imagePath, n)
  local data = request("POST", "/color/signature", { points = n or 16 }, imagePath)
  return data and data.points, data and data.lua
end

-- ═════════════════ ĐỒNG BỘ THIẾT BỊ (trang "Thiết bị" / "Sự kiện") ═════════════════
-- Mỗi lần script chạy có boot_id riêng; sequence tăng dần cho mọi heartbeat/event của lần chạy đó.
-- Server bỏ event trùng (event_id) và heartbeat cũ (sequence), nên GỬI LẠI khi lỗi mạng là an toàn.
local DEV = { boot_id = nil, seq = 0, queue = {}, last_hb = 0, status = "idle", task = nil, max_queue = 200,
              fail = 0, retry_at = 0 }
CFG.hub_timeout = 5   -- giây; lệnh đồng bộ không được làm treo script lâu khi mất mạng

-- gọi API đồng bộ với timeout ngắn + giãn nhịp khi đang lỗi (2,4,8..60s) → script không bị đứng
local function hub_call(method, path, body, file, params)
  if os.time() < DEV.retry_at then return nil, "BACKOFF" end
  CFG._timeout = CFG.hub_timeout
  local data, code = request(method, path, params or {}, file, body, 0)
  CFG._timeout = nil
  -- LuaSocket khi mất mạng trả (nil, "timeout"/"connection refused") → code là CHUỖI, cũng là lỗi
  if type(code) ~= "number" or code >= 500 or code == 429 then
    DEV.fail = DEV.fail + 1
    DEV.retry_at = os.time() + math.min(60, 2 ^ DEV.fail)
  else
    DEV.fail = 0; DEV.retry_at = 0
  end
  return data, code
end

local function iso_now() return os.date("!%Y-%m-%dT%H:%M:%SZ") end
local function next_seq() DEV.seq = DEV.seq + 1; return DEV.seq end
local function ensure_boot()
  if not DEV.boot_id then
    if not CFG.device_id then Vision.config({}) end
    math.randomseed(os.time() + math.floor((os.clock() * 1e6) % 1e6))
    DEV.boot_id = ("b%x%06x"):format(os.time(), math.random(0, 0xffffff))
  end
end

local function push_event(event_type, payload)
  ensure_boot()
  local seq = next_seq()
  DEV.queue[#DEV.queue + 1] = {
    event_id = DEV.boot_id .. "-" .. seq, event_type = event_type, sequence = seq,
    timestamp = iso_now(), payload = payload or {},
  }
  -- hàng đợi có trần: mất mạng lâu thì bỏ event CŨ nhất, không phình RAM của máy
  while #DEV.queue > DEV.max_queue do table.remove(DEV.queue, 1) end
  if #DEV.queue >= 20 then Vision.flush() end
end

-- Gửi các event đang chờ (theo lô ≤ 100). Lỗi → giữ lại để lần sau gửi tiếp (server tự bỏ trùng).
function Vision.flush()
  ensure_boot()
  while #DEV.queue > 0 do
    local batch = {}
    for i = 1, math.min(100, #DEV.queue) do batch[i] = DEV.queue[i] end
    local body = { device_id = CFG.device_id, boot_id = DEV.boot_id, events = batch }
    local data, code = hub_call("POST", "/devices/events", body)
    if code == 400 and data and data.error and tostring(data.error.message):find("heartbeat") then
      Vision.heartbeat() -- server chưa biết thiết bị (vd server vừa restart) → heartbeat rồi thử lại 1 lần
      data, code = hub_call("POST", "/devices/events", body)
    end
    if code ~= 200 then return false, code end
    for _ = 1, #batch do table.remove(DEV.queue, 1) end
  end
  return true
end

function Vision.heartbeat(status, task)
  ensure_boot()
  if status then DEV.status = status end
  if task ~= nil then DEV.task = task end
  local data, code = hub_call("POST", "/devices/heartbeat", {
    device_id = CFG.device_id, boot_id = DEV.boot_id, sequence = next_seq(), timestamp = iso_now(),
    status = DEV.status, task = DEV.task, name = CFG.name, client_version = CFG.client_version,
    platform = "XXTouch", capabilities = { "ocr", "screenshot", "log" },
  })
  DEV.last_hb = os.time()
  return code == 200, data
end

-- Gọi trong vòng lặp chính của script: đẩy log đang chờ + heartbeat khi tới hạn. Rẻ, gọi thường xuyên được.
function Vision.tick(status, task)
  if status then DEV.status = status end
  if task ~= nil then DEV.task = task end
  if #DEV.queue > 0 then pcall(Vision.flush) end
  if os.time() - DEV.last_hb >= (CFG.heartbeat_interval or 15) then pcall(Vision.heartbeat) end
end

-- status: idle | running | paused | error | stopped
function Vision.setStatus(status, task)
  DEV.status = status or DEV.status
  if task ~= nil then DEV.task = task end
  push_event("device.status", { status = DEV.status, task = DEV.task })
end

function Vision.log(message, level)
  push_event("device.log", { level = level or "info", message = tostring(message) })
end

function Vision.error(message, code)
  push_event("device.error", { message = tostring(message), code = code })
end

function Vision.progress(task, done, total, note)
  push_event("task.progress", { task = task, done = done, total = total, note = note })
end

-- Gửi ảnh chụp màn hình (chỉ khi cần: lúc lỗi / khi được hỏi). opts.analyze=true → chạy OCR luôn
function Vision.sendScreenshot(imagePath, opts)
  if not imagePath then return false, "NO_IMAGE" end
  opts = opts or {}
  ensure_boot()
  if DEV.last_hb == 0 then Vision.heartbeat() end
  local data, code = request("POST", "/devices/" .. urlencode(CFG.device_id) .. "/screenshot",
    { analyze = opts.analyze and "1" or nil, language = opts.language, mode = opts.mode }, imagePath, nil, 1)
  if type(data) ~= "table" then return false, "HTTP_" .. tostring(code) end
  if code ~= 200 then return false, (data and data.error and data.error.code) or ("HTTP_" .. tostring(code)) end
  return true, data.screenshot, data.job_id
end

-- Kiểm tra API trên máy thật. Chạy 1 lần, xem log nLog.
function Vision.selftest()
  log("server=" .. CFG.server .. " device_id=" .. tostring(CFG.device_id))
  local h = request("GET", "/health", {})
  log("health: " .. (h and json.encode(h) or "KHÔNG KẾT NỐI ĐƯỢC"))
  local w, hh = pcall(screen.size)
  log("screen.size: " .. tostring(w and hh))
  log("screen.image: " .. tostring(type(screen.image)))
  log("screen.snapshot: " .. tostring(type(screen.snapshot)))
  local p = Vision.capture()
  log("capture: " .. tostring(p))
  if p then
    local res, err = Vision.analyzeAndWait(p, { mode = "ocr" }, 30)
    if res then
      log("OCR OK: " .. #res.ocr.items .. " dòng, " .. tostring(res.timing and res.timing.total_ms) .. "ms")
      for i = 1, math.min(5, #res.ocr.items) do log("  " .. res.ocr.items[i].text) end
    else
      log("OCR lỗi: " .. tostring(err))
    end
  end
  pcall(sys.toast, "Vision selftest xong, xem log", 2)
end

return Vision
