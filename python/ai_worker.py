"""
AI Vision worker (Cloud, I/O-bound) — JSON-lines qua stdin/stdout, xử lý song song bằng thread pool.
Provider: anthropic (SDK chính thức) | mock (test, không gọi mạng).
- SDK tự retry lỗi tạm thời (429/5xx/kết nối) với backoff, KHÔNG retry lỗi 4xx (auth/validation).
- Structured output (json_schema) để kết quả luôn đúng schema cho Lua.
- Server-side fallback khi model từ chối (refusal) — bật mặc định.
Toạ độ: model làm việc trên ảnh đã thu nhỏ; worker quy đổi về PIXEL ẢNH GỐC trước khi trả.
"""
import sys, os, json, time, base64, threading, traceback
from concurrent.futures import ThreadPoolExecutor

sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)
PROVIDER = os.environ.get("VISION_AI_PROVIDER", "off")
MODEL = os.environ.get("VISION_AI_MODEL", "claude-opus-5-5")
EFFORT = os.environ.get("VISION_AI_EFFORT", "medium")
MAX_SIDE = int(os.environ.get("VISION_AI_MAX_SIDE", "1568"))
CONC = int(os.environ.get("VISION_AI_CONCURRENCY", "8"))
TIMEOUT_S = float(os.environ.get("VISION_AI_TIMEOUT_MS", "60000")) / 1000.0
MAX_RETRIES = int(os.environ.get("VISION_AI_MAX_RETRIES", "2"))
FALLBACK = os.environ.get("VISION_AI_FALLBACK", "default")     # "default" | "off"

_out_lock = threading.Lock()
def emit(obj):
    s = json.dumps(obj, ensure_ascii=False)
    with _out_lock:
        sys.stdout.write(s + "\n"); sys.stdout.flush()

ACTIONS = ["none", "tap", "wait", "retry", "back", "input_text", "scroll", "restart_app", "manual_check"]
SCHEMA = {
    "type": "object",
    "properties": {
        "screen": {"type": "object", "properties": {"name": {"type": "string"}, "confidence": {"type": "number"}},
                   "required": ["name", "confidence"], "additionalProperties": False},
        "ui_elements": {"type": "array", "items": {"type": "object", "properties": {
            "type": {"type": "string"}, "text": {"type": "string"},
            "x": {"type": "integer"}, "y": {"type": "integer"}, "width": {"type": "integer"}, "height": {"type": "integer"}},
            "required": ["type", "text", "x", "y", "width", "height"], "additionalProperties": False}},
        "errors": {"type": "array", "items": {"type": "object", "properties": {
            "type": {"type": "string"}, "message": {"type": "string"}, "evidence": {"type": "string"}},
            "required": ["type", "message", "evidence"], "additionalProperties": False}},
        "analysis": {"type": "object", "properties": {
            "status": {"type": "string", "enum": ["ok", "error", "warning", "uncertain"]},
            "cause": {"type": "string"}, "evidence": {"type": "array", "items": {"type": "string"}},
            "recommendation": {"type": "string"}},
            "required": ["status", "cause", "evidence", "recommendation"], "additionalProperties": False},
        "suggested_action": {"type": "object", "properties": {
            "type": {"type": "string", "enum": ACTIONS}, "reason": {"type": "string"},
            "x": {"type": "integer"}, "y": {"type": "integer"}, "text": {"type": "string"}},
            "required": ["type", "reason", "x", "y", "text"], "additionalProperties": False},
    },
    "required": ["screen", "ui_elements", "errors", "analysis", "suggested_action"],
    "additionalProperties": False,
}

SYSTEM = (
    "You analyze iPhone screenshots for an automation script (XXTouch Lua). "
    "Report only what is visible in the image or present in the OCR list. Do not guess hidden state. "
    "If the evidence is insufficient, set analysis.status to \"uncertain\", screen.name to \"unknown\", "
    "and suggested_action.type to \"none\" or \"manual_check\". "
    "Coordinates are integer pixels of the image you are given, origin at the top-left corner; "
    "x,y is the top-left of an element's bounding box. For suggested_action tap, x,y is the point to tap; use -1,-1 when no point applies. "
    "Use empty strings for fields that do not apply. Confidence values are between 0 and 1. "
    "Write cause, message and recommendation in Vietnamese; keep on-screen text exactly as shown, in its original language."
)

_client = None
def client():
    global _client
    if _client is None:
        import anthropic
        _client = anthropic.Anthropic(timeout=TIMEOUT_S, max_retries=MAX_RETRIES)
    return _client

def prepare_image(path):
    import cv2, numpy as np
    img = cv2.imdecode(np.fromfile(path, dtype=np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError("IMAGE_CORRUPT")
    H, W = img.shape[:2]
    scale = min(1.0, MAX_SIDE / float(max(H, W)))
    if scale < 1.0:
        img = cv2.resize(img, (max(1, int(W * scale)), max(1, int(H * scale))), interpolation=cv2.INTER_AREA)
    ok, buf = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 88])
    if not ok:
        raise ValueError("IMAGE_ENCODE_FAILED")
    return base64.standard_b64encode(buf.tobytes()).decode("ascii"), scale, W, H, img.shape[1], img.shape[0]

def build_prompt(req, scale, w, h):
    ocr = req.get("ocr_items") or []
    lines = []
    for it in ocr[:150]:
        lines.append("%s | x=%d y=%d w=%d h=%d conf=%.2f" % (
            it.get("text", "").replace("\n", " ")[:120], round(it["x"] * scale), round(it["y"] * scale),
            round(it["width"] * scale), round(it["height"] * scale), it.get("confidence", 0)))
    parts = ["Image size: %dx%d pixels." % (w, h)]
    if req.get("expected_screen"):
        parts.append("The script expects this screen: %s. Say whether the image matches it." % req["expected_screen"])
    if req.get("language"):
        parts.append("UI language hint: %s." % req["language"])
    if req.get("question"):
        parts.append("Question from the script: %s" % str(req["question"])[:500])
    parts.append("Local OCR results (text | box in this image's pixels | confidence):\n" + ("\n".join(lines) if lines else "(none)"))
    parts.append("Identify the screen, list the main interactive elements, list any error or warning shown, "
                 "and suggest the single next action for the script.")
    return "\n\n".join(parts)

def call_anthropic(req):
    import anthropic
    b64, scale, W, H, w, h = prepare_image(req["path"])
    params = dict(
        model=MODEL, max_tokens=8000, system=SYSTEM,
        output_config={"effort": EFFORT, "format": {"type": "json_schema", "schema": SCHEMA}},
        messages=[{"role": "user", "content": [
            {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": b64}},
            {"type": "text", "text": build_prompt(req, scale, w, h)}]}],
    )
    t = time.perf_counter()
    try:
        if FALLBACK == "off":
            resp = client().messages.create(**params)
        else:
            resp = client().beta.messages.create(betas=["server-side-fallback-2026-07-01"], fallbacks=FALLBACK, **params)
    except anthropic.AuthenticationError:
        return err("AI_AUTH", "API key AI không hợp lệ", transient=False)
    except anthropic.PermissionDeniedError:
        return err("AI_PERMISSION", "API key không có quyền dùng model này", transient=False)
    except anthropic.NotFoundError:
        return err("AI_MODEL_NOT_FOUND", "Không tìm thấy model %s" % MODEL, transient=False)
    except anthropic.BadRequestError as e:
        return err("AI_BAD_REQUEST", str(getattr(e, "message", e))[:300], transient=False)
    except anthropic.RateLimitError:
        return err("AI_RATE_LIMITED", "AI provider giới hạn tốc độ (429)", transient=True)
    except anthropic.APITimeoutError:
        return err("AI_TIMEOUT", "AI provider quá thời gian", transient=True)
    except anthropic.APIConnectionError:
        return err("AI_CONNECTION", "Không kết nối được AI provider", transient=True)
    except anthropic.APIStatusError as e:
        return err("AI_PROVIDER_%d" % e.status_code, "AI provider lỗi %d" % e.status_code, transient=e.status_code >= 500)
    ms = round((time.perf_counter() - t) * 1000)
    if resp.stop_reason == "refusal":
        cat = getattr(getattr(resp, "stop_details", None), "category", None)
        return err("AI_REFUSED", "Model từ chối phân tích ảnh này (%s)" % cat, transient=False)
    if resp.stop_reason == "max_tokens":
        return err("AI_TRUNCATED", "Kết quả AI bị cắt do vượt max_tokens", transient=True)
    text = next((b.text for b in resp.content if b.type == "text"), "")
    try:
        data = json.loads(text)
    except Exception:
        return err("AI_BAD_OUTPUT", "AI trả về JSON không hợp lệ", transient=True)
    return {"ok": True, "result": {"data": data, "scale": scale, "model": getattr(resp, "model", MODEL), "latency_ms": ms,
            "usage": {"input_tokens": resp.usage.input_tokens, "output_tokens": resp.usage.output_tokens},
            "request_id": getattr(resp, "_request_id", None)}}

def call_mock(req):
    """Không gọi mạng: suy luận đơn giản từ OCR — chỉ dùng cho test/benchmark pipeline."""
    delay = float(os.environ.get("VISION_AI_MOCK_DELAY_MS", "300")) / 1000.0
    mode = os.environ.get("VISION_AI_MOCK_MODE", "ok")
    time.sleep(delay)
    if mode == "timeout":
        return err("AI_TIMEOUT", "mock timeout", transient=True)
    if mode == "429":
        return err("AI_RATE_LIMITED", "mock 429", transient=True)
    if mode == "500":
        return err("AI_PROVIDER_500", "mock 500", transient=True)
    words = [i.get("text", "") for i in (req.get("ocr_items") or [])]
    errs = [w for w in words if any(k in w.lower() for k in ["error", "lỗi", "failed", "thất bại", "try again", "thử lại"])]
    data = {"screen": {"name": "unknown", "confidence": 0.0}, "ui_elements": [],
            "errors": [{"type": "text_error", "message": "Màn hình có chữ báo lỗi", "evidence": e} for e in errs],
            "analysis": {"status": "error" if errs else "uncertain", "cause": "Có thông báo lỗi trên màn hình" if errs else "",
                         "evidence": errs, "recommendation": ""},
            "suggested_action": {"type": "none", "reason": "Mock provider", "x": -1, "y": -1, "text": ""}}
    return {"ok": True, "result": {"data": data, "scale": 1.0, "model": "mock", "latency_ms": int(delay * 1000), "usage": None}}

def err(code, msg, transient):
    return {"ok": False, "code": code, "error": msg, "transient": transient}

def handle(line):
    rid = None
    try:
        req = json.loads(line); rid = req.get("id")
        if req.get("cmd") == "ping":
            out = {"ok": True, "result": {"pong": True, "provider": PROVIDER, "model": MODEL}}
        elif PROVIDER == "anthropic":
            out = call_anthropic(req)
        elif PROVIDER == "mock":
            out = call_mock(req)
        else:
            out = err("AI_DISABLED", "AI provider đang tắt", transient=False)
    except Exception as e:
        sys.stderr.write(traceback.format_exc(limit=3))
        out = err("AI_WORKER_ERROR", str(e)[:300], transient=True)
    out["id"] = rid
    emit(out)

def main():
    emit({"type": "ready", "provider": PROVIDER, "model": MODEL, "effort": EFFORT, "concurrency": CONC, "pid": os.getpid()})
    with ThreadPoolExecutor(max_workers=CONC) as ex:
        for line in sys.stdin:
            line = line.strip()
            if line:
                ex.submit(handle, line)

if __name__ == "__main__":
    main()
