"""Sinh ảnh mẫu giống màn hình iPhone (1170x2532) cho test + benchmark. Chạy: .venv\\Scripts\\python bench\\make_fixtures.py"""
import os, sys
from PIL import Image, ImageDraw, ImageFont

OUT = os.path.join(os.path.dirname(__file__), "fixtures")
os.makedirs(OUT, exist_ok=True)
F = r"C:\Windows\Fonts"
def font(name, size):
    p = os.path.join(F, name)
    return ImageFont.truetype(p if os.path.exists(p) else os.path.join(F, "arial.ttf"), size)

def screen(name, title, fields, button, error=None, lang_font="arial.ttf", btn_color=(0, 120, 255)):
    W, H = 1170, 2532
    img = Image.new("RGB", (W, H), (245, 247, 250))
    d = ImageDraw.Draw(img)
    d.rectangle([0, 0, W, 140], fill=(255, 255, 255))
    d.text((60, 50), "9:41", fill=(17, 24, 39), font=font("arialbd.ttf", 44))
    d.text((60, 260), title, fill=(17, 24, 39), font=font(lang_font, 76))
    y = 460
    for f in fields:
        d.rounded_rectangle([60, y, W - 60, y + 150], radius=24, fill=(255, 255, 255), outline=(229, 231, 235), width=3)
        d.text((100, y + 45), f, fill=(148, 163, 184), font=font(lang_font, 52))
        y += 200
    if error:
        d.rounded_rectangle([60, y, W - 60, y + 130], radius=20, fill=(254, 226, 226))
        d.text((100, y + 35), error, fill=(185, 28, 28), font=font(lang_font, 48))
        y += 180
    d.rounded_rectangle([60, y + 40, W - 60, y + 200], radius=30, fill=btn_color)
    tw = d.textlength(button, font=font(lang_font, 58))
    d.text(((W - tw) / 2, y + 85), button, fill=(255, 255, 255), font=font(lang_font, 58))
    for fmt in ("png", "jpg"):
        p = os.path.join(OUT, f"{name}.{fmt}")
        img.save(p, quality=90) if fmt == "jpg" else img.save(p)
    print("ok", name)

screen("login_vi", "Đăng nhập", ["Số điện thoại hoặc email", "Mật khẩu"], "Tiếp tục",
       error="Mật khẩu không đúng, vui lòng thử lại")
screen("login_en", "Sign in", ["Phone number or email", "Password"], "Continue")
screen("login_ko", "로그인", ["전화번호 또는 이메일", "비밀번호"], "계속", error="오류: 비밀번호가 틀렸습니다", lang_font="malgun.ttf")
screen("login_th", "เข้าสู่ระบบ", ["หมายเลขโทรศัพท์", "รหัสผ่าน"], "ดำเนินการต่อ", lang_font="LeelawUI.ttf")
screen("login_zh", "登录", ["手机号或邮箱", "密码"], "继续", error="错误：密码不正确", lang_font="msyh.ttc")
screen("login_ru", "Вход", ["Телефон или почта", "Пароль"], "Продолжить", error="Ошибка: неверный пароль")
screen("home_vi", "Trang chủ", ["Tìm kiếm bạn bè"], "Đăng bài", btn_color=(22, 163, 74))
