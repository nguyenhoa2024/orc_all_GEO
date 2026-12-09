r"""
Xuất recognizer EasyOCR 'vi' sang ONNX (chạy 1 LẦN, hoặc khi nâng cấp easyocr) → python/models/easyocr_vi.onnx
Worker (ocr_worker.py) nạp file này bằng onnxruntime: cùng trọng số với EasyOCR nên kết quả như cũ, nhanh ~4 lần.

  .venv\Scripts\python.exe python\export_vi_onnx.py
Cần gói `onnx` chỉ cho bước xuất (không cần khi chạy server):  pip install onnx
"""
import os, sys
import numpy as np, torch, easyocr

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "models", "easyocr_vi.onnx")

class Wrap(torch.nn.Module):
    """Giống Model.forward của EasyOCR, chỉ thay AdaptiveAvgPool2d((None, 1)) bằng mean() tương đương để ONNX xuất được."""
    def __init__(self, m):
        super().__init__(); self.m = m
    def forward(self, x):
        v = self.m.FeatureExtraction(x).permute(0, 3, 1, 2).mean(dim=3)
        return self.m.Prediction(self.m.SequenceModeling(v).contiguous())

def main():
    ez = easyocr.Reader(["vi"], gpu=False, verbose=False, quantize=False)
    m = ez.recognizer; m.eval(); w = Wrap(m).eval()
    x = torch.rand(2, 1, 64, 320) * 2 - 1
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    torch.onnx.export(w, (x,), OUT, input_names=["x"], output_names=["y"],
                      dynamic_axes={"x": {0: "n", 3: "w"}, "y": {0: "n", 1: "t"}}, opset_version=17, dynamo=False)
    import onnxruntime as ort
    s = ort.InferenceSession(OUT, providers=["CPUExecutionProvider"])
    worst = 0.0
    for n, wd in [(1, 96), (2, 320), (5, 200), (3, 900)]:      # kiểm tra khớp bản gốc ở nhiều kích thước
        x = torch.rand(n, 1, 64, wd) * 2 - 1
        with torch.no_grad():
            a = m(x, None).numpy()
        b = s.run(None, {"x": x.numpy()})[0]
        assert (a.argmax(2) == b.argmax(2)).all(), "ONNX lệch so với EasyOCR gốc"
        worst = max(worst, float(np.abs(a - b).max()))
    print("OK", OUT, "%.1f MB" % (os.path.getsize(OUT) / 1e6), "maxdiff %.5f" % worst)

if __name__ == "__main__":
    main()
