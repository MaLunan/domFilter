#!/usr/bin/env bash
# 确保浏览器容器在跑、且 CDP 已就绪（幂等）。被 `npm run dev` 调用，也可单独执行。
# 关键：容器"running" ≠ 里面 Chromium 已在服务，必须探到 :9223/json/version 才算好，
# 否则控制端会连太早报 ECONNRESET。
set -euo pipefail
cd "$(dirname "$0")/.." # → 仓库根（docker-compose.yml 所在）

CDP="http://127.0.0.1:9223/json/version"

if ! docker info >/dev/null 2>&1; then
  echo "❌ Docker 没运行，请先启动 Docker Desktop 再试" >&2
  exit 1
fi

if [ -z "$(docker compose ps --status running -q browser 2>/dev/null)" ]; then
  echo "▶ 启动浏览器容器（首次会 build，稍等）…"
  docker compose up -d
else
  echo "✅ 浏览器容器已在运行，等 CDP 就绪…"
fi

# 等 CDP 真正就绪（最多 ~60s）
printf "⏳ 探测 CDP"
for _ in $(seq 1 60); do
  if curl -s --max-time 2 "$CDP" >/dev/null 2>&1; then
    echo " → ✅ 就绪（实时画面 http://localhost:6080/vnc.html?autoconnect=1&resize=scale ）"
    exit 0
  fi
  printf "."
  sleep 1
done

echo ""
echo "❌ CDP 60s 内仍未就绪，容器可能在崩溃重启。查日志定位：" >&2
echo "   docker compose logs --tail=40 browser" >&2
exit 1
