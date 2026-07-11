#!/usr/bin/env bash
# 一键启动：构建并起浏览器容器 → 装依赖 → 启动网页控制台
# 用法：./run.sh [直播间URL]      URL 省略时用 .env 里的 DEFAULT_ROOM
set -euo pipefail
cd "$(dirname "$0")"

# 加载 .env（若存在）
if [ -f .env ]; then set -a; . ./.env; set +a; fi

ROOM="${1:-${DEFAULT_ROOM:-}}"
if [ -z "$ROOM" ]; then
  echo "用法：./run.sh <直播间URL>，或在 .env 里设置 DEFAULT_ROOM" >&2
  exit 1
fi

echo "▶ 构建并启动浏览器容器…"
docker compose up -d --build

echo "▶ 安装控制端依赖…"
cd controller
[ -d node_modules ] || npm install
# 首次运行从模板生成本地配置（真实配置不进 git）
[ -f reply-rules.json ] || cp reply-rules.example.json reply-rules.json

echo "▶ 实时画面：http://localhost:6080/vnc.html?autoconnect=1&resize=scale"
echo "▶ 功能入口：http://localhost:${CONSOLE_PORT:-3100}   （直播自动客服在 /douyin.html）"
CONSOLE_PORT="${CONSOLE_PORT:-3100}" npm run console -- "$ROOM"
