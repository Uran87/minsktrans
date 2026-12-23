# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e

# ---------------------------------------------------------------------------
# 1. Сборка статики
# ---------------------------------------------------------------------------
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS build

WORKDIR /app

# package-lock.json появится после npm install; звёздочка позволяет собрать
# образ и без него.
COPY package*.json ./
RUN if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi

COPY . .

# Значения по умолчанию можно переопределить при сборке:
#   docker build --build-arg VITE_MOCK_DEFAULT=true .
ARG VITE_API_BASE=
ARG VITE_MOCK_DEFAULT=false
ARG HOME_PAGE=
ENV VITE_API_BASE=$VITE_API_BASE \
    VITE_MOCK_DEFAULT=$VITE_MOCK_DEFAULT \
    HOME_PAGE=$HOME_PAGE

RUN npm run build

# ---------------------------------------------------------------------------
# 2. API и фоновые задачи (SQLite + сбор GPS + построение геометрии)
# ---------------------------------------------------------------------------
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS api

WORKDIR /app

COPY package.json ./
COPY server ./server

ENV NODE_ENV=production \
    API_PORT=3000 \
    DATA_DIR=/data

RUN mkdir -p /data

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/health >/dev/null 2>&1 || exit 1

CMD ["node", "server/index.js"]

# ---------------------------------------------------------------------------
# 3. Раздача статики + reverse-proxy к API (обходим CORS)
# ---------------------------------------------------------------------------
FROM nginx:1.27-alpine@sha256:65645c7bb6a0661892a8b03b89d0743208a18dd2f3f17a54ef4b76fb8e2f2a10 AS runtime

# Адрес API и доверенный прокси подставляются в nginx.conf при старте (envsubst).
ENV API_ORIGIN=http://194.158.195.62:41290 \
    TRUSTED_PROXY_CIDR=172.16.0.0/12

RUN mkdir -p /etc/nginx/snippets
COPY docker/nginx-security-headers.conf /etc/nginx/snippets/security-headers.conf
COPY docker/nginx-api-proxy.conf /etc/nginx/snippets/api-proxy.conf
COPY docker/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY docker/cache-init.sh /docker-entrypoint.d/15-cache-init.sh
RUN chmod +x /docker-entrypoint.d/15-cache-init.sh
COPY --from=build /app/dist /usr/share/nginx/html

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1/healthz >/dev/null 2>&1 || exit 1

CMD ["nginx", "-g", "daemon off;"]
