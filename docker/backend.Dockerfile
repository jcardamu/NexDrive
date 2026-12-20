# syntax=docker/dockerfile:1

FROM golang:1.23-alpine AS builder

WORKDIR /src

COPY backend/go.mod backend/go.sum* ./
RUN go mod download

COPY backend/ ./
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/nexdrive ./cmd/nexdrive

FROM alpine:3.20

RUN apk add --no-cache \
    ca-certificates \
    tzdata \
    poppler-utils \
    libwebp-tools \
    wget \
  && addgroup -g 1000 -S nexdrive \
  && adduser -u 1000 -S -G nexdrive -h /home/nexdrive -s /sbin/nologin nexdrive \
  && mkdir -p /data/storage /data/thumbnails /data/uploads \
  && chown -R 1000:1000 /data

COPY --from=builder /out/nexdrive /usr/local/bin/nexdrive
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/entrypoint.sh && chmod +x /usr/local/bin/entrypoint.sh

ENV XDG_CONFIG_HOME=/tmp/.config

EXPOSE 8080

USER 1000:1000

HEALTHCHECK --interval=45s --timeout=5s --start-period=15s --retries=5 \
  CMD ["/usr/local/bin/nexdrive", "healthcheck", "--url", "http://127.0.0.1:8080/api/v1/health"]

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
