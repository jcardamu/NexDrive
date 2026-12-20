# syntax=docker/dockerfile:1

FROM node:22-alpine AS builder

WORKDIR /app

COPY frontend/package*.json ./
RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi

COPY frontend/ ./
RUN npm run build

FROM nginx:1.27-alpine

COPY --from=builder /app/dist /usr/share/nginx/html
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY docker/security-headers.inc /etc/nginx/conf.d/security-headers.inc

RUN sed -i 's/\r$//' /etc/nginx/conf.d/default.conf /etc/nginx/conf.d/security-headers.inc \
  && sed -i '/^user[[:space:]]/d' /etc/nginx/nginx.conf \
  && sed -i 's|pid[[:space:]]*/run/nginx.pid;|pid /tmp/nginx.pid;|' /etc/nginx/nginx.conf \
  && sed -i 's|worker_processes[[:space:]]*auto;|worker_processes 1;|' /etc/nginx/nginx.conf \
  && sed -i 's|worker_connections[[:space:]]*1024;|worker_connections 512;|' /etc/nginx/nginx.conf \
  && sed -i 's|keepalive_timeout[[:space:]]*65;|keepalive_timeout 30s;|' /etc/nginx/nginx.conf \
  && find /usr/share/nginx/html -type f \( -name '*.js' -o -name '*.mjs' -o -name '*.css' -o -name '*.html' -o -name '*.svg' -o -name '*.json' \) -exec sh -c 'for f; do gzip -k -9 "$f" 2>/dev/null || gzip -9 -c "$f" > "$f.gz"; done' _ {} + \
  && chmod -R a+rX /usr/share/nginx/html \
  && chown -R nginx:nginx /usr/share/nginx/html /etc/nginx/conf.d /var/cache/nginx /var/log/nginx

EXPOSE 8080

USER nginx

HEALTHCHECK --interval=45s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null || exit 1

ENTRYPOINT ["nginx", "-g", "daemon off;"]
