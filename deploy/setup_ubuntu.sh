#!/usr/bin/env bash
# Cài ORC_XXtouch Vision trên Ubuntu 22.04/24.04.
#   git clone <repo> ORC_XXtouch && cd ORC_XXtouch && bash deploy/setup_ubuntu.sh
set -euo pipefail
cd "$(dirname "$0")/.."

echo "==> Gói hệ thống"
sudo apt-get update
sudo apt-get install -y python3 python3-venv python3-pip curl ca-certificates libgl1 libglib2.0-0

if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  echo "==> Cài Node.js 20"
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
command -v pm2 >/dev/null || sudo npm install -g pm2

echo "==> Python venv"
[ -d .venv ] || python3 -m venv .venv
.venv/bin/python -m pip install --upgrade pip
.venv/bin/python -m pip install -r requirements.txt

[ -f .env ] || { cp .env.example .env; echo "==> Đã tạo .env từ .env.example — hãy sửa trước khi chạy production"; }

echo "==> Chạy test"
npm test || echo "!! Có test lỗi, xem log ở trên"

cat <<MSG

Xong. Khởi động:
  pm2 start ecosystem.config.js && pm2 save
  pm2 startup        # chạy lệnh nó in ra để tự khởi động cùng máy
  pm2 logs vision-ocr
Mở cổng nếu dùng ufw:  sudo ufw allow 3011/tcp
MSG
