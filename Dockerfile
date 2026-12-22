# Публичный узел Vortex в контейнере (Render, Fly.io, Koyeb, Railway или свой VPS).
# На Render даётся только HTTP/HTTPS-порт (переменная окружения PORT); сырого TCP-порта нет,
# поэтому узлы общаются через HTTP-реле (см. /relay/*). Самообновление цепи идёт через опрос.
# Сборка:     docker build -t vortex-node vortex
# Запуск:     docker run -d -p 10000:10000 -v vortex-data:/data vortex-node
FROM node:22-alpine

WORKDIR /app
COPY . .

ENV VORTEX_DATADIR=/data
VOLUME ["/data"]

# 19555 — P2P (для VPS/контейнеров с открытым TCP; на Render не используется снаружи)
# PORT (по умолчанию 10000) — HTTP: обозреватель, веб-майнер (/mine), RPC, реле (/relay/*)
EXPOSE 19555 10000

CMD ["sh", "-c", "node vortex.js node --network main --datadir /data --port 19555 --rpc-port ${PORT:-10000} --rpc-bind 0.0.0.0 --no-discovery --public-url ${VORTEX_PUBLIC_URL:-}"]