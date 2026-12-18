# syntax=docker/dockerfile:1

FROM golang:1.23-alpine AS builder

WORKDIR /src

COPY backend/go.mod backend/go.sum* ./
RUN go mod download

COPY backend/ ./
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/nexdrive ./cmd/nexdrive

FROM debian:bookworm-slim

ARG INSTALL_OCR=false

ENV DEBIAN_FRONTEND=noninteractive \
    XDG_CONFIG_HOME=/tmp/.config

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    ffmpeg \
    ghostscript \
    imagemagick \
    libheif-examples \
    libheif1 \
    p7zip-full \
    pandoc \
    poppler-utils \
    qpdf \
    tzdata \
    webp \
  && if [ "${INSTALL_OCR}" = "true" ]; then \
    apt-get install -y --no-install-recommends \
      ocrmypdf \
      tesseract-ocr \
      tesseract-ocr-eng \
      tesseract-ocr-spa; \
  fi \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd -g 1000 -r nexdrive \
  && useradd -u 1000 -g nexdrive -r -m -d /home/nexdrive -s /usr/sbin/nologin nexdrive \
  && mkdir -p /data/storage /data/thumbnails /data/uploads /tmp/nexdrive-jobs \
  && chown -R 1000:1000 /data /tmp/nexdrive-jobs

COPY docker/imagemagick-policy.xml /tmp/imagemagick-policy.xml
RUN sed -i 's/\r$//' /tmp/imagemagick-policy.xml \
  && found=0 \
  && for dir in /etc/ImageMagick-*; do \
    if [ -d "$dir" ]; then \
      cp /tmp/imagemagick-policy.xml "$dir/policy.xml"; \
      chmod 644 "$dir/policy.xml"; \
      found=1; \
    fi; \
  done \
  && rm -f /tmp/imagemagick-policy.xml \
  && [ "$found" -eq 1 ]

COPY --from=builder /out/nexdrive /usr/local/bin/nexdrive
COPY docker/worker-entrypoint.sh /usr/local/bin/worker-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/worker-entrypoint.sh && chmod +x /usr/local/bin/worker-entrypoint.sh

EXPOSE 8081

USER 1000:1000

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD curl -fsS "http://127.0.0.1:${WORKER_HEALTH_PORT:-8081}/healthz" >/dev/null || exit 1

ENTRYPOINT ["/usr/local/bin/worker-entrypoint.sh"]
