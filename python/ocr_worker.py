"""
Vision OCR + pixel worker — chạy THƯỜNG TRÚ, nhận lệnh JSON-lines qua stdin, trả JSON-lines qua stdout.
Một request tại một thời điểm (CPU-bound). Node điều phối nhiều worker song song.

Pipeline OCR (đã benchmark trên máy chủ, xem VISION_PERFORMANCE_REPORT.md):
  1) det : RapidOCR PP-OCRv6 tiny (limit 736px)                → hộp chữ, toạ độ ảnh gốc
  2) rec : RapidOCR PP-OCRv6 small (zh/ja/en + ~50 ngôn ngữ Latin)
  3) hộp tin cậy thấp → thử recognizer theo hệ chữ (ko, th, cyrillic, arabic, ...) → giữ điểm cao nhất
  4) tiếng Việt (language=vi hoặc tự nhận diện) → hộp Latin đọc lại bằng EasyOCR 'vi' (đủ dấu)
Pixel ops trả màu dạng 0xRRGGBB theo đúng quy ước XXTouch.
"""
import sys, os, json, time, traceback, unicodedata, re

sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)
THREADS = int(os.environ.get("VISION_OCR_THREADS", "2"))
os.environ.setdefault("OMP_NUM_THREADS", str(THREADS))
# Luồng OpenMP của torch mặc định quay vòng 200ms chờ việc → ăn thêm ~1 nhân/worker khi nhiều worker chạy song song
# (đo: 4 worker x 2 luồng dùng ~12 luồng CPU). Tắt → +10% thông lượng.
os.environ.setdefault("KMP_BLOCKTIME", "0")
os.environ.setdefault("OMP_WAIT_POLICY", "PASSIVE")
ENGINE = os.environ.get("VISION_OCR_ENGINE", "rapidocr")

import numpy as np
import cv2

cv2.setNumThreads(1)

# ─────────────────────────────── Ảnh ────────────────────────────────
def load_rgb(path):
    data = np.fromfile(path, dtype=np.uint8)            # an toàn với path Unicode trên Windows
    img = cv2.imdecode(data, cv2.IMREAD_COLOR)           # áp EXIF orientation (JPEG)
    if img is None:
        raise ValueError("IMAGE_CORRUPT")
    return img                                           # BGR

def crop_roi(img, roi):
    """roi = [x1, y1, x2, y2] (pixel ảnh gốc). Trả (ảnh cắt, offset_x, offset_y)."""
    if not roi:
        return img, 0, 0
    h, w = img.shape[:2]
    x1, y1, x2, y2 = [int(v) for v in roi]
    x1, y1 = max(0, min(x1, w)), max(0, min(y1, h))
    x2, y2 = max(x1 + 1, min(x2, w)), max(y1 + 1, min(y2, h))
    return img[y1:y2, x1:x2], x1, y1

def hexc(c):
    return "0x%06x" % c

def rgb_int(bgr):
    b, g, r = [int(v) for v in bgr[:3]]
    return (r << 16) | (g << 8) | b

def split_color(c):
    return (c >> 16) & 255, (c >> 8) & 255, c & 255

def tol_from_sim(sim):
    """Quy ước XXTouch: độ giống 1..100 → sai lệch tối đa mỗi kênh màu."""
    sim = max(1, min(100, float(sim)))
    return (100.0 - sim) * 2.55

# ─────────────────────────────── OCR ────────────────────────────────
_det = None
_rec_main = None
_rec_alt = {}
_easy = {}
ALT_LANGS = [s.strip() for s in os.environ.get("VISION_ALT_LANGS", "korean,th,cyrillic,arabic").split(",") if s.strip()]
# v6 đọc nhầm chữ Kirin/Hàn... thành Latin nhưng vẫn cho điểm ~0.85-0.9 → ngưỡng thử lại phải cao.
# Chữ Latin/CJK thật thường ≥ 0.97 nên ít khi tốn thêm thời gian.
LOW_CONF = float(os.environ.get("VISION_RECHECK_CONF", "0.95"))
VI_MIN_SCORE = float(os.environ.get("VISION_VI_MIN_SCORE", "0.3"))
LANG_TO_ALT = {"ko": "korean", "kr": "korean", "korean": "korean", "th": "th", "thai": "th",
               "ru": "cyrillic", "uk": "cyrillic", "bg": "cyrillic", "be": "cyrillic", "sr": "cyrillic", "kk": "cyrillic",
               "mn": "cyrillic", "cyrillic": "cyrillic", "ar": "arabic", "fa": "arabic", "ur": "arabic", "arabic": "arabic",
               "hi": "devanagari", "mr": "devanagari", "ne": "devanagari", "devanagari": "devanagari",
               "el": "el", "ta": "ta", "te": "te", "ka": "ka"}
VI_STRONG = re.compile(r"[ăđơưĂĐƠƯ]")

_ort_patched = False
def _patch_ort():
    """Tắt spin-wait của onnxruntime. Mặc định luồng ORT quay vòng chờ việc → khi nhiều worker chạy
    song song chúng giành nhân CPU của nhau (đo được: 8 worker = 100% CPU nhưng thông lượng ≈ 4 worker).
    Chỉ thay lớp SessionOptions mà RapidOCR dùng, KHÔNG sửa file của thư viện."""
    global _ort_patched
    if _ort_patched or os.environ.get("VISION_ORT_SPIN", "0") == "1":
        return
    import onnxruntime as ort
    import rapidocr.inference_engine.onnxruntime.main as rmain
    base = ort.SessionOptions
    class NoSpinSessionOptions(base):
        def __init__(self, *a, **k):
            super().__init__(*a, **k)
            self.add_session_config_entry("session.intra_op.allow_spinning", "0")
            self.add_session_config_entry("session.inter_op.allow_spinning", "0")
    rmain.SessionOptions = NoSpinSessionOptions
    _ort_patched = True

def _common():
    _patch_ort()
    return {"Global.log_level": "error", "Global.text_score": 0.0,
            "EngineConfig.onnxruntime.intra_op_num_threads": THREADS,
            "EngineConfig.onnxruntime.inter_op_num_threads": 1}

def get_det():
    global _det
    if _det is None:
        from rapidocr import RapidOCR, OCRVersion, ModelType
        _det = RapidOCR(params={**_common(), "Det.ocr_version": OCRVersion.PPOCRV6, "Det.model_type": ModelType.TINY,
                                "Det.lang_type": "vi", "Det.limit_side_len": int(os.environ.get("VISION_DET_SIDE", "736")),
                                "Det.limit_type": "max"})
    return _det

def get_rec_main():
    global _rec_main
    if _rec_main is None:
        from rapidocr import RapidOCR, OCRVersion, ModelType
        _rec_main = RapidOCR(params={**_common(), "Rec.ocr_version": OCRVersion.PPOCRV6, "Rec.model_type": ModelType.SMALL,
                                     "Rec.lang_type": "vi"})
    return _rec_main

def get_rec_alt(lang):
    if lang not in _rec_alt:
        from rapidocr import RapidOCR, OCRVersion, ModelType
        _rec_alt[lang] = RapidOCR(params={**_common(), "Rec.ocr_version": OCRVersion.PPOCRV5,
                                          "Rec.model_type": ModelType.MOBILE, "Rec.lang_type": lang})
    return _rec_alt[lang]

def get_easy(lang):
    if lang not in _easy:
        import torch, easyocr
        torch.set_num_threads(THREADS)
        try:
            torch.set_num_interop_threads(1)      # mặc định ~10 luồng/worker → thừa và tranh CPU
        except RuntimeError:
            pass
        _easy[lang] = easyocr.Reader([lang], gpu=False, verbose=False)
    return _easy[lang]

# ── Tiếng Việt NHANH (đo thật màn phone 750x1334, 2 luồng: 1650-2200ms → 400-590ms, chữ đọc ra như cũ) ──
#  • recognizer EasyOCR 'vi' chạy bằng onnxruntime (CÙNG trọng số; xuất bằng python/export_vi_onnx.py)
#    thay cho torch quantized-LSTM (chiếm ~63% thời gian)
#  • gộp mẻ các hộp có độ dài gần nhau (EasyOCR trên CPU đọc TỪNG hộp một)
# Tắt: VISION_VI_FAST=0. Thiếu file model hoặc lỗi bất kỳ → tự quay về đường EasyOCR cũ.
VI_ONNX = os.environ.get("VISION_VI_ONNX") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "models", "easyocr_vi.onnx")
VI_GROUP = float(os.environ.get("VISION_VI_GROUP", "1.3"))      # hộp dài hơn hộp ngắn nhất của nhóm quá 30% → sang nhóm mới
VI_BATCH = int(os.environ.get("VISION_VI_BATCH", "16"))
_vi_fast = None            # None = chưa thử nạp · False = không dùng được

def get_vi_fast():
    global _vi_fast
    if _vi_fast is None:
        _vi_fast = False
        if os.environ.get("VISION_VI_FAST", "1") == "1" and os.path.isfile(VI_ONNX):
            try:
                import torch
                import onnxruntime as ort
                so = ort.SessionOptions()
                so.intra_op_num_threads = THREADS
                so.inter_op_num_threads = 1
                if os.environ.get("VISION_ORT_SPIN", "0") != "1":
                    so.add_session_config_entry("session.intra_op.allow_spinning", "0")
                    so.add_session_config_entry("session.inter_op.allow_spinning", "0")
                sess = ort.InferenceSession(VI_ONNX, so, providers=["CPUExecutionProvider"])
                class _OrtRecognizer:              # đủ giao diện mà easyocr.recognition.recognizer_predict cần
                    def eval(self):
                        return self
                    def __call__(self, image, text=None):
                        return torch.from_numpy(sess.run(None, {"x": image.numpy()})[0])
                _vi_fast = _OrtRecognizer()
            except Exception:
                sys.stderr.write("vi-fast: không nạp được ONNX → dùng EasyOCR thường\n" + traceback.format_exc(limit=2))
    return _vi_fast

def _vi_fast_run(ez, rec, img, hl):
    from easyocr.utils import get_image_list, reformat_input
    from easyocr.recognition import get_text
    _, grey = reformat_input(img)
    ignore = "".join(set(ez.character) - set(ez.lang_char))
    ratio = lambda b: max(1.0, (b[1] - b[0]) / max(1, b[3] - b[2]))
    groups, cur, base = [], [], 1.0
    for i in sorted(range(len(hl)), key=lambda k: ratio(hl[k])):
        r = ratio(hl[i])
        if cur and r > base * VI_GROUP:
            groups.append(cur); cur = []
        if not cur:
            base = r
        cur.append(i)
    if cur:
        groups.append(cur)
    out = [("", 0.0)] * len(hl)
    for g in groups:
        imgs, maxw = [], 0
        for i in g:                                # cắt từng hộp (giữ đúng thứ tự), chỉ GỘP ở bước nhận dạng
            one, w1 = get_image_list([hl[i]], [], grey, model_height=64)
            imgs += one; maxw = max(maxw, w1)
        res = get_text(ez.character, 64, int(maxw), rec, ez.converter, imgs, ignore, "greedy", 5, VI_BATCH,
                       0.1, 0.5, 0.003, 0, "cpu")
        if len(res) != len(g):
            raise RuntimeError("vi-fast: lệch số hộp")
        for i, r in zip(g, res):
            out[i] = (r[1], float(r[2]))
    return out

def easy_vi_recognize(img, hl):
    """Đọc các hộp hl = [[x0, x1, y0, y1], ...] bằng EasyOCR 'vi' → [(text, score)] đúng thứ tự hl."""
    global _vi_fast
    ez = get_easy("vi")
    rec = get_vi_fast()
    if rec:
        try:
            return _vi_fast_run(ez, rec, img, hl)
        except Exception:
            _vi_fast = False                       # lỗi 1 lần → worker này dùng đường cũ cho tới khi khởi động lại
            sys.stderr.write("vi-fast: lỗi khi đọc → quay về EasyOCR thường\n" + traceback.format_exc(limit=3))
    res = ez.recognize(img, horizontal_list=hl, free_list=[], detail=1, batch_size=8, paragraph=False)
    return [(r[1], float(r[2])) for r in res]

def rec_one(engine, crop):
    out = engine(crop, use_det=False, use_cls=False)
    if out.txts and out.txts[0].strip():
        return out.txts[0], float(out.scores[0])
    return "", 0.0          # model đôi khi trả "" kèm điểm cao → coi như không đọc được

def nfc(s):
    return unicodedata.normalize("NFC", s or "").strip()

def is_cjk(s):
    return any("぀" <= ch <= "ヿ" or "一" <= ch <= "鿿" or "가" <= ch <= "힯" for ch in s)

def cmd_ocr(req):
    t0 = time.perf_counter()
    img = load_rgb(req["path"])
    H, W = img.shape[:2]
    sub, ox, oy = crop_roi(img, req.get("roi"))
    lang = (req.get("language") or "auto").lower()
    timing = {}

    if ENGINE == "mock":   # chỉ dùng cho test: không nạp model, độ trễ + text giả lập cấu hình được
        time.sleep(float(os.environ.get("VISION_OCR_MOCK_DELAY_MS", "0")) / 1000.0)
        txt = os.environ.get("VISION_OCR_MOCK_TEXT", "MOCK TEXT")
        items = [{"text": txt, "confidence": 0.99, "engine": "mock", "x": ox + 10, "y": oy + 20, "width": 100, "height": 30,
                  "box": [[ox + 10, oy + 20], [ox + 110, oy + 20], [ox + 110, oy + 50], [ox + 10, oy + 50]]}] if txt else []
        return {"image": {"width": W, "height": H}, "roi": req.get("roi"), "items": items, "language": lang, "engine": "mock",
                "timing": {"total_ms": 0}}

    t = time.perf_counter()
    det = get_det()(sub, use_rec=False, use_cls=False)
    timing["det_ms"] = round((time.perf_counter() - t) * 1000, 1)
    boxes = [] if det.boxes is None else det.boxes
    pad = 3
    items = []
    t = time.perf_counter()
    forced_alt = LANG_TO_ALT.get(lang)
    vi_hint = lang in ("vi", "vie", "vietnamese") and os.environ.get("VISION_VI_ENGINE", "easyocr") == "easyocr"
    rec_main = get_rec_main()
    affinity = {al: 0 for al in ALT_LANGS}     # hệ chữ đã đọc đúng trong ảnh này → thử trước
    for b in boxes:
        xs, ys = b[:, 0], b[:, 1]
        x0, x1 = int(max(0, xs.min() - pad)), int(min(sub.shape[1], xs.max() + pad))
        y0, y1 = int(max(0, ys.min() - pad)), int(min(sub.shape[0], ys.max() + pad))
        if x1 - x0 < 4 or y1 - y0 < 4:
            continue
        crop = sub[y0:y1, x0:x1]
        if vi_hint:
            # đã biết là tiếng Việt → bỏ lượt v6 (v6 không có đủ dấu), EasyOCR đọc ở bước sau
            items.append({"text": "", "confidence": 0.0, "engine": "rapidocr:ppocrv6", "x": x0 + ox, "y": y0 + oy,
                          "width": x1 - x0, "height": y1 - y0, "box": [[int(p[0]) + ox, int(p[1]) + oy] for p in b.tolist()],
                          "_crop": (x0, x1, y0, y1), "_pending": True})
            continue
        if forced_alt:
            txt, sc = rec_one(get_rec_alt(forced_alt), crop); used = "rapidocr:" + forced_alt
        else:
            txt, sc = rec_one(rec_main, crop); used = "rapidocr:ppocrv6"
            if sc < LOW_CONF and lang in ("auto", ""):
                for al in sorted(ALT_LANGS, key=lambda a: -affinity[a]):
                    t2, s2 = rec_one(get_rec_alt(al), crop)
                    if s2 > sc + 0.05:
                        txt, sc, used = t2, s2, "rapidocr:" + al
                    if s2 >= 0.9:
                        affinity[al] += 1
                        break
        if not txt.strip():
            continue
        items.append({"text": nfc(txt), "confidence": round(sc, 4), "engine": used,
                      "x": x0 + ox, "y": y0 + oy, "width": x1 - x0, "height": y1 - y0,
                      "box": [[int(p[0]) + ox, int(p[1]) + oy] for p in b.tolist()],
                      "_crop": (x0, x1, y0, y1)})
    timing["rec_ms"] = round((time.perf_counter() - t) * 1000, 1)

    # Tiếng Việt: hộp Latin (không phải CJK, không phải hệ chữ khác) đọc lại bằng EasyOCR 'vi'
    vi = lang in ("vi", "vie", "vietnamese") or (lang in ("auto", "") and any(VI_STRONG.search(i["text"]) for i in items))
    if vi and items and os.environ.get("VISION_VI_ENGINE", "easyocr") == "easyocr":
        t = time.perf_counter()
        targets = [i for i in items if i["engine"] == "rapidocr:ppocrv6" and not is_cjk(i["text"])]
        if targets:
            hl = [[c["_crop"][0], c["_crop"][1], c["_crop"][2], c["_crop"][3]] for c in targets]
            res = easy_vi_recognize(sub, hl)
            for it, r in zip(targets, res):
                txt, sc = nfc(r[0]), float(r[1])
                if txt and sc >= VI_MIN_SCORE:
                    it["text"], it["confidence"], it["engine"] = txt, round(sc, 4), "easyocr:vi"
                    it.pop("_pending", None)
        timing["vi_ms"] = round((time.perf_counter() - t) * 1000, 1)

    # Hộp EasyOCR không đọc được (vd chữ Hán/Hàn lẫn trong màn hình tiếng Việt) → đọc lại bằng v6
    for it in items:
        if it.get("_pending"):
            x0, x1, y0, y1 = it["_crop"]
            txt, sc = rec_one(rec_main, sub[y0:y1, x0:x1])
            it["text"], it["confidence"] = nfc(txt), round(sc, 4)
    items = [i for i in items if i["text"]]
    for i in items:
        i.pop("_crop", None); i.pop("_pending", None)
    items.sort(key=lambda i: (round(i["y"] / 12), i["x"]))      # đọc trên→dưới, trái→phải
    timing["total_ms"] = round((time.perf_counter() - t0) * 1000, 1)
    return {"image": {"width": W, "height": H}, "roi": req.get("roi"), "items": items,
            "language": "vi" if vi else lang, "engine": "rapidocr+easyocr" if vi else "rapidocr", "timing": timing}

# ─────────────────────────────── Màu (XXTouch) ───────────────────────
def cmd_colors(req):
    img = load_rgb(req["path"]); H, W = img.shape[:2]
    out = []
    for p in req.get("points", [])[:500]:
        x, y = int(p[0]), int(p[1])
        if 0 <= x < W and 0 <= y < H:
            c = rgb_int(img[y, x]); out.append({"x": x, "y": y, "color": c, "hex": hexc(c)})
        else:
            out.append({"x": x, "y": y, "color": None, "hex": None, "error": "OUT_OF_BOUNDS"})
    return {"image": {"width": W, "height": H}, "points": out}

def _parse_spec(spec):
    """spec XXTouch: [[x, y, 0xRRGGBB, (độ lệch tuỳ chọn)], ...]; điểm đầu là gốc, các điểm sau tính offset so với điểm đầu."""
    pts = []
    for p in spec[:200]:
        c = p[2] if not isinstance(p[2], str) else int(p[2], 16)
        pts.append((int(p[0]), int(p[1]), int(c), float(p[3]) if len(p) > 3 and p[3] is not None else None))
    if not pts:
        raise ValueError("BAD_SPEC")
    return pts

def _match_mask(arr, color, tol):
    r, g, b = split_color(color)
    a = arr.astype(np.int16)
    return (np.abs(a[..., 2] - r) <= tol) & (np.abs(a[..., 1] - g) <= tol) & (np.abs(a[..., 0] - b) <= tol)

def cmd_is_colors(req):
    img = load_rgb(req["path"]); H, W = img.shape[:2]
    base_tol = tol_from_sim(req.get("similarity", 90))
    res, ok = [], True
    for (x, y, c, t) in _parse_spec(req["spec"]):
        tol = t if t is not None else base_tol
        if not (0 <= x < W and 0 <= y < H):
            res.append({"x": x, "y": y, "match": False, "error": "OUT_OF_BOUNDS"}); ok = False; continue
        got = rgb_int(img[y, x]); gr, gg, gb = split_color(got); er, eg, eb = split_color(c)
        diff = max(abs(gr - er), abs(gg - eg), abs(gb - eb))
        m = diff <= tol; ok = ok and m
        res.append({"x": x, "y": y, "expected": hexc(c), "actual": hexc(got), "max_channel_diff": diff, "match": bool(m)})
    return {"match": ok, "points": res}

def cmd_find_color(req):
    img = load_rgb(req["path"]); H, W = img.shape[:2]
    pts = _parse_spec(req["spec"])
    base_tol = tol_from_sim(req.get("similarity", 90))
    reg = req.get("region") or [0, 0, W - 1, H - 1]
    x1, y1, x2, y2 = max(0, int(reg[0])), max(0, int(reg[1])), min(W - 1, int(reg[2])), min(H - 1, int(reg[3]))
    ax, ay, ac, at = pts[0]
    sub = img[y1:y2 + 1, x1:x2 + 1]
    cand = _match_mask(sub, ac, at if at is not None else base_tol)
    for (px, py, pc, pt) in pts[1:]:
        dx, dy = px - ax, py - ay
        m = _match_mask(img, pc, pt if pt is not None else base_tol)
        shifted = np.zeros_like(cand)
        # vị trí gốc (x,y) trong sub ⇔ (x1+x, y1+y) ảnh; điểm phụ ở (x1+x+dx, y1+y+dy)
        ys0, ys1 = max(0, -(y1 + dy)), min(cand.shape[0], H - (y1 + dy))
        xs0, xs1 = max(0, -(x1 + dx)), min(cand.shape[1], W - (x1 + dx))
        if ys1 > ys0 and xs1 > xs0:
            shifted[ys0:ys1, xs0:xs1] = m[y1 + dy + ys0:y1 + dy + ys1, x1 + dx + xs0:x1 + dx + xs1]
        cand &= shifted
        if not cand.any():
            break
    ys, xs = np.nonzero(cand)
    limit = int(req.get("max_results", 1))
    found = [{"x": int(x) + x1, "y": int(y) + y1} for y, x in list(zip(ys, xs))[:max(1, min(limit, 100))]]
    return {"found": bool(found), "x": found[0]["x"] if found else -1, "y": found[0]["y"] if found else -1,
            "results": found, "total_matches": int(len(xs))}

def cmd_signature(req):
    """Sinh bộ điểm màu đặc trưng cho 1 màn hình mẫu (dùng cho screen.is_colors / nhận diện màn hình)."""
    img = load_rgb(req["path"]); H, W = img.shape[:2]
    n = max(6, min(int(req.get("points", 24)), 120))
    reg = req.get("region") or [0, 0, W - 1, H - 1]
    x1, y1, x2, y2 = int(reg[0]), int(reg[1]), int(reg[2]), int(reg[3])
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    # ưu tiên điểm có màu khác biệt với lân cận (biên của nút/chữ) nhưng nằm TRONG vùng phẳng 3x3 (ổn định khi lệch 1px)
    blur = cv2.blur(gray, (3, 3)).astype(np.int16)
    local_var = np.abs(gray.astype(np.int16) - blur)
    edges = cv2.Canny(gray, 50, 150)
    near_edge = cv2.dilate(edges, np.ones((9, 9), np.uint8)) > 0
    stable = local_var <= 2
    score = (near_edge & stable).astype(np.uint8)
    pts = []
    gx = max(2, int(np.sqrt(n * (x2 - x1 + 1) / max(1, (y2 - y1 + 1)))))
    gy = max(2, int(np.ceil(n / gx)))
    cw, ch = (x2 - x1 + 1) / gx, (y2 - y1 + 1) / gy
    for j in range(gy):
        for i in range(gx):
            cx0, cy0 = int(x1 + i * cw), int(y1 + j * ch)
            cx1, cy1 = int(min(x2, cx0 + cw - 1)), int(min(y2, cy0 + ch - 1))
            cell = score[cy0:cy1 + 1, cx0:cx1 + 1]
            ys, xs = np.nonzero(cell)
            if len(xs):
                k = len(xs) // 2; x, y = int(xs[k]) + cx0, int(ys[k]) + cy0
            else:
                x, y = (cx0 + cx1) // 2, (cy0 + cy1) // 2
            c = rgb_int(img[y, x]); pts.append([x, y, c])
            if len(pts) >= n:
                break
        if len(pts) >= n:
            break
    lua = "{\n" + ",\n".join("  {%d, %d, 0x%06x}" % (x, y, c) for x, y, c in pts) + "\n}"
    return {"image": {"width": W, "height": H}, "points": pts, "points_hex": [[x, y, hexc(c)] for x, y, c in pts], "lua": lua}

def cmd_match_screens(req):
    img = load_rgb(req["path"]); H, W = img.shape[:2]
    best = {"name": "unknown", "confidence": 0.0}
    scores = []
    for s in req.get("screens", []):
        sw, sh = s.get("width") or W, s.get("height") or H
        fx, fy = W / sw, H / sh
        tol = tol_from_sim(s.get("similarity", 90))
        pts = s.get("points") or []
        if not pts:
            continue
        hit = 0
        for x, y, c in pts:
            X, Y = int(round(x * fx)), int(round(y * fy))
            if 0 <= X < W and 0 <= Y < H:
                gr, gg, gb = split_color(rgb_int(img[Y, X])); er, eg, eb = split_color(int(c))
                if max(abs(gr - er), abs(gg - eg), abs(gb - eb)) <= tol:
                    hit += 1
        conf = hit / len(pts)
        scores.append({"name": s["name"], "confidence": round(conf, 4), "matched": hit, "total": len(pts)})
        if conf > best["confidence"]:
            best = {"name": s["name"], "confidence": round(conf, 4)}
    scores.sort(key=lambda x: -x["confidence"])
    return {"best": best, "scores": scores[:10]}

def cmd_compare(req):
    a = load_rgb(req["path"]); b = load_rgb(req["path_b"])
    resized = False
    if a.shape[:2] != b.shape[:2]:
        b = cv2.resize(b, (a.shape[1], a.shape[0]), interpolation=cv2.INTER_AREA); resized = True
    tol = tol_from_sim(req.get("similarity", 95))
    diff = np.abs(a.astype(np.int16) - b.astype(np.int16)).max(axis=2)
    mask = diff > tol
    ratio = float(mask.mean())
    out = {"image": {"width": int(a.shape[1]), "height": int(a.shape[0])}, "resized_b": resized,
           "changed_ratio": round(ratio, 6), "similarity": round((1 - ratio) * 100, 3), "changed_box": None}
    if mask.any():
        ys, xs = np.nonzero(mask)
        out["changed_box"] = {"x": int(xs.min()), "y": int(ys.min()), "width": int(xs.max() - xs.min() + 1), "height": int(ys.max() - ys.min() + 1)}
    return out

def cmd_dominant(req):
    img = load_rgb(req["path"])
    sub, ox, oy = crop_roi(img, req.get("region"))
    k = max(1, min(int(req.get("k", 5)), 16))
    q = (sub[..., :3] >> 3).reshape(-1, 3).astype(np.int32)          # 5 bit/kênh
    keys = (q[:, 2] << 10) | (q[:, 1] << 5) | q[:, 0]
    vals, counts = np.unique(keys, return_counts=True)
    order = np.argsort(-counts)[:k]
    total = keys.size
    out = []
    for i in order:
        v = int(vals[i]); r, g, b = ((v >> 10) & 31) << 3 | 4, ((v >> 5) & 31) << 3 | 4, (v & 31) << 3 | 4
        c = (r << 16) | (g << 8) | b
        out.append({"color": c, "hex": hexc(c), "ratio": round(int(counts[i]) / total, 4)})
    return {"colors": out}

def cmd_ping(req):
    return {"pong": True, "engine": ENGINE, "threads": THREADS}

CMDS = {"ping": cmd_ping, "ocr": cmd_ocr, "colors": cmd_colors, "is_colors": cmd_is_colors, "find_color": cmd_find_color,
        "signature": cmd_signature, "match_screens": cmd_match_screens, "compare": cmd_compare, "dominant": cmd_dominant}

def lower_priority():
    """Hạ ưu tiên CPU của CHÍNH tiến trình này (trên Windows, python.exe trong venv là launcher —
    đặt priority từ Node chỉ trúng launcher, không trúng process OCR thật)."""
    if os.environ.get("VISION_LOW_PRIORITY", "1") != "1":
        return
    try:
        if os.name == "nt":
            import ctypes
            BELOW_NORMAL = 0x00004000
            ctypes.windll.kernel32.SetPriorityClass(ctypes.windll.kernel32.GetCurrentProcess(), BELOW_NORMAL)
        else:
            os.nice(5)
    except Exception:
        pass

def main():
    lower_priority()
    info = {"type": "ready", "engine": ENGINE, "threads": THREADS, "pid": os.getpid()}
    if ENGINE != "mock":
        t = time.perf_counter()
        warm = np.full((64, 256, 3), 255, np.uint8)
        cv2.putText(warm, "Warmup 123", (5, 45), cv2.FONT_HERSHEY_SIMPLEX, 1.2, (0, 0, 0), 2)
        get_det()(warm, use_rec=False, use_cls=False)
        rec_one(get_rec_main(), warm)
        if os.environ.get("VISION_PRELOAD_ALT", "1") == "1":     # nạp sẵn recognizer phụ (~8-13MB/model) → request đầu không bị chậm
            for al in ALT_LANGS:
                rec_one(get_rec_alt(al), warm)
        if os.environ.get("VISION_PRELOAD_VI", "1") == "1":
            # chạy THỬ 1 lần: lần nhận dạng đầu của torch tốn vài giây (audit U10: request đầu 4.3s)
            get_easy("vi").recognize(warm, horizontal_list=[[0, 256, 0, 64]], free_list=[], detail=0)
            easy_vi_recognize(warm, [[0, 256, 0, 64]])           # nạp sẵn đường nhanh (ONNX)
            info["vi_fast"] = bool(_vi_fast)
        info["warmup_ms"] = round((time.perf_counter() - t) * 1000)
    print(json.dumps(info), flush=True)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        rid = None
        try:
            req = json.loads(line); rid = req.get("id")
            fn = CMDS.get(req.get("cmd"))
            if not fn:
                raise ValueError("UNKNOWN_CMD")
            res = fn(req)
            print(json.dumps({"id": rid, "ok": True, "result": res}, ensure_ascii=False), flush=True)
        except Exception as e:
            code = str(e) if str(e).isupper() else "WORKER_ERROR"
            sys.stderr.write(traceback.format_exc(limit=3))
            print(json.dumps({"id": rid, "ok": False, "code": code, "error": str(e)[:300]}), flush=True)

if __name__ == "__main__":
    main()
