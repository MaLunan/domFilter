FROM debian:bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    xvfb x11vnc x11-utils fluxbox \
    novnc websockify \
    socat \
    fonts-noto-cjk fonts-liberation \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# 预建 profile 目录并归属 browser：新建的命名卷会继承镜像里该目录的属主，
# 避免卷首次挂载时变成 root:root 导致 Chromium 无权写（SingletonLock: Permission denied）
RUN useradd -m -s /bin/bash browser \
 && mkdir -p /home/browser/profile \
 && chown -R browser:browser /home/browser

COPY start.sh /start.sh
RUN chmod +x /start.sh

USER browser
ENV DISPLAY=:99

# 5900: VNC  6080: noVNC 网页画面  9223: CDP（socat 转发）
EXPOSE 5900 6080 9223

CMD ["/start.sh"]
