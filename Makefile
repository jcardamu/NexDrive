COMPOSE ?= docker compose

.PHONY: help up down restart logs logs-worker ps build build-ocr test clean

help:
	@echo "NexDrive Operations"
	@echo "  make up          - Build (if needed) and start all services in background"
	@echo "  make build       - Build or rebuild Docker images (backend, media-worker, app-proxy)"
	@echo "  make build-ocr   - Rebuild media-worker with OCRmyPDF + Tesseract OCR enabled"
	@echo "  make down        - Stop and remove containers and network"
	@echo "  make restart     - Restart running services"
	@echo "  make logs        - Follow container logs"
	@echo "  make logs-worker - Follow media-worker and gotenberg logs"
	@echo "  make ps          - Show service status"
	@echo "  make test        - Validate compose config and run backend/frontend checks"
	@echo "  make clean       - Stop containers, remove orphans/volumes (preserves ./data/)"

up:
	$(COMPOSE) up -d --build

down:
	$(COMPOSE) down

restart:
	$(COMPOSE) restart

logs:
	$(COMPOSE) logs -f --tail=100

logs-worker:
	$(COMPOSE) logs -f --tail=100 media-worker gotenberg

ps:
	$(COMPOSE) ps

build:
	$(COMPOSE) build

build-ocr:
	$(COMPOSE) build --build-arg INSTALL_OCR=true media-worker

test:
	$(COMPOSE) config -q
	@if [ -f backend/go.mod ]; then (cd backend && go test -v ./...); fi
	@if [ -f frontend/package.json ]; then (cd frontend && npm run build); fi

clean:
	$(COMPOSE) down --volumes --remove-orphans
