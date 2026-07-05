FROM debian:bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    xvfb x11vnc x11-utils fluxbox \
    novnc websockify \
    socat \
    fonts-noto-cjk fonts-liberation \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

RUN useradd -m -s /bin/bash browser

COPY start.sh /start.sh
RUN chmod +x /start.sh

USER browser
ENV DISPLAY=:99

# 5900: VNC  6080: noVNC 网页画面  9223: CDP（socat 转发）
EXPOSE 5900 6080 9223

CMD ["/start.sh"]
