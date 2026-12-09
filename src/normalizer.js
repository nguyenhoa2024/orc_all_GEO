'use strict';
// Chuẩn hoá kết quả về schema ỔN ĐỊNH cho Lua (theo CLAUDE_VISION_OCR_WORKFLOW.md §6).
// Toạ độ luôn là PIXEL ẢNH GỐC, gốc trên-trái. Confidence 0..1 lấy từ engine, không tự bịa.

// Từ khoá lỗi đa ngôn ngữ — chỉ dùng làm BẰNG CHỨNG (text thật trên màn hình), không suy diễn.
const ERROR_WORDS = [
  'error', 'failed', 'failure', 'try again', 'something went wrong', 'not available', 'invalid', 'denied', 'expired',
  'lỗi', 'thất bại', 'không thành công', 'thử lại', 'không hợp lệ', 'đã xảy ra', 'hết hạn', 'bị khóa', 'bị khoá',
  '错误', '失败', '重试', 'エラー', '失敗', '오류', '실패', 'ошибка', 'не удалось', 'ผิดพลาด', 'ล้มเหลว', 'خطأ', 'فشل',
];

const clamp01 = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);
const nz = (s) => (typeof s === 'string' && s.trim() ? s.trim() : null);

function textErrors(items) {
  const out = [];
  for (const it of items) {
    const t = (it.text || '').toLowerCase();
    if (t && ERROR_WORDS.some((w) => t.includes(w)))
      out.push({ type: 'text_error', source: 'ocr', message: it.text, evidence: it.text,
        x: it.x, y: it.y, width: it.width, height: it.height, confidence: it.confidence });
  }
  return out;
}

function scaleBox(o, inv) {
  return { x: Math.round(o.x * inv), y: Math.round(o.y * inv), width: Math.round(o.width * inv), height: Math.round(o.height * inv) };
}

/**
 * @param {object} p { jobId, info, ocr, screenMatch, ai, aiSkipped, warnings, timing }
 */
function buildResult(p) {
  const items = (p.ocr && p.ocr.items) || [];
  const res = {
    screen: { name: 'unknown', confidence: 0, source: null },
    image: { width: p.info.width, height: p.info.height, orientation: p.info.orientation, format: p.info.format },
    ocr: {
      items: items.map((i) => ({ text: i.text, x: i.x, y: i.y, width: i.width, height: i.height, confidence: clamp01(i.confidence), engine: i.engine, box: i.box })),
      language: p.ocr ? p.ocr.language : null,
      engine: p.ocr ? p.ocr.engine : null,
      roi: (p.ocr && p.ocr.roi) || null,
    },
    ui: { elements: [] },
    errors: textErrors(items),
    analysis: { status: 'uncertain', cause: null, evidence: [], recommendation: null },
    suggested_action: { type: 'none', reason: 'Insufficient evidence' },
    ai: { used: false, model: null, latency_ms: null, skipped_reason: p.aiSkipped || null },
    warnings: p.warnings || [],
    timing: p.timing || {},
  };

  // Ảnh giải mã có thể khác header (JPEG xoay EXIF) → tin kích thước thực từ decoder
  if (p.ocr && p.ocr.image) {
    res.image.width = p.ocr.image.width; res.image.height = p.ocr.image.height;
    res.image.orientation = res.image.height >= res.image.width ? 'portrait' : 'landscape';
  }

  if (p.screenMatch && p.screenMatch.best && p.screenMatch.best.confidence >= (p.screenThreshold || 0.85)) {
    res.screen = { name: p.screenMatch.best.name, confidence: p.screenMatch.best.confidence, source: 'template' };
  }
  if (p.screenMatch) res.screen.candidates = p.screenMatch.scores;

  if (res.errors.length) {
    res.analysis = { status: 'error', cause: 'Màn hình hiển thị thông báo lỗi (OCR)', evidence: res.errors.map((e) => e.evidence), recommendation: null };
  }

  if (p.ai && p.ai.data) {
    const d = p.ai.data;
    const inv = p.ai.scale > 0 ? 1 / p.ai.scale : 1;
    res.ai = { used: true, model: p.ai.model, latency_ms: p.ai.latency_ms, usage: p.ai.usage || null, skipped_reason: null };
    if (res.screen.source !== 'template' && d.screen && nz(d.screen.name)) {
      res.screen = { ...res.screen, name: d.screen.name, confidence: clamp01(d.screen.confidence), source: 'ai' };
    }
    res.ui.elements = (d.ui_elements || []).map((e) => ({ type: e.type, text: e.text, ...scaleBox(e, inv), source: 'ai' }));
    for (const e of d.errors || []) res.errors.push({ type: e.type || 'ai_error', source: 'ai', message: e.message, evidence: nz(e.evidence) });
    if (d.analysis) {
      res.analysis = {
        status: ['ok', 'error', 'warning', 'uncertain'].includes(d.analysis.status) ? d.analysis.status : 'uncertain',
        cause: nz(d.analysis.cause), evidence: (d.analysis.evidence || []).filter(nz), recommendation: nz(d.analysis.recommendation),
      };
    }
    const sa = d.suggested_action || {};
    res.suggested_action = { type: sa.type || 'none', reason: nz(sa.reason) || 'AI không đưa lý do' };
    if (sa.type === 'tap' && sa.x >= 0 && sa.y >= 0) { res.suggested_action.x = Math.round(sa.x * inv); res.suggested_action.y = Math.round(sa.y * inv); }
    if (nz(sa.text)) res.suggested_action.text = sa.text;
  }
  return res;
}

module.exports = { buildResult, textErrors, ERROR_WORDS };
