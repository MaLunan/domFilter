#!/bin/bash
set -e

SCREEN_W=${SCREEN_W:-1280}
SCREEN_H=${SCREEN_H:-800}

# 0. 清理上次异常退出残留的锁，避免重启循环卡死：
#    /tmp/.X99-lock       → 残留会让新 Xvfb 起不来（Chromium 报 "Missing X server"）
#    profile/Singleton*   → 残留会让 Chromium 误判 "profile 被别的进程占用" 而退出
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99 2>/dev/null || true
rm -f /home/browser/profile/Singleton* 2>/dev/null || true

# 1. 虚拟屏幕
Xvfb :99 -screen 0 "${SCREEN_W}x${SCREEN_H}x24" -nolisten tcp &
for _ in $(seq 1 50); do
  xdpyinfo -display :99 >/dev/null 2>&1 && break
  sleep 0.1
done

# 2. 轻量窗口管理器（没有它 Chromium 弹窗/最大化行为会不正常）
fluxbox >/dev/null 2>&1 &

# 3. VNC 服务 + noVNC 网页端
x11vnc -display :99 -forever -shared -nopw -quiet -rfbport 5900 &
websockify --web=/usr/share/novnc 6080 localhost:5900 >/dev/null 2>&1 &

# 4. CDP 转发：Chromium 只监听 127.0.0.1:9222 且校验 Host 头，
#    用 socat 转发到 9223 才能从容器外连接
socat TCP-LISTEN:9223,fork,reuseaddr TCP:127.0.0.1:9222 &

# 5. 有头 Chromium（前台进程，退出即容器退出）
exec chromium \
  --no-sandbox \
  --disable-dev-shm-usage \
  --user-data-dir=/home/browser/profile \
  --remote-debugging-port=9222 \
  --no-first-run \
  --no-default-browser-check \
  --disable-session-crashed-bubble \
  --window-position=0,0 \
  --window-size="${SCREEN_W},${SCREEN_H}" \
  about:blank
