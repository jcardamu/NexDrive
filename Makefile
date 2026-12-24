COMPOSE ?= docker compose

.PHONY: help up up-office down-office down restart logs logs-worker ps build build-ocr mobile-sync mobile-apk test clean

help:
	@echo "NexDrive Operations"
	@echo "  make up          - Start core services in background (no Office, fast/light)"
	@echo "  make up-office   - Start services with Collabora Online suite enabled (no rebuild)"
	@echo "  make down-office - Stop and remove Collabora Online container only"
	@echo "  make build       - Build or rebuild Docker images (backend, media-worker, app-proxy)"
	@echo "  make build-ocr   - Rebuild media-worker with OCRmyPDF + Tesseract OCR enabled"
	@echo "  make down        - Stop and remove containers (including optional profiles)"
	@echo "  make restart     - Restart running services"
	@echo "  make logs        - Follow container logs"
	@echo "  make logs-worker - Follow media-worker and gotenberg logs"
	@echo "  make ps          - Show service status"
	@echo "  make mobile-sync - Build frontend and sync Capacitor Android/iOS projects"
	@echo "  make mobile-apk  - Build debug Android APK via docker/docker-compose.mobile-build.yml"
	@echo "  make test        - Validate compose configs (default/office/antivirus) and checks"
	@echo "  make clean       - Stop containers, remove orphans/volumes (preserves ./data/)"

up:
	$(COMPOSE) up -d

up-office:
	COMPOSE_PROFILES=office ENABLE_OFFICE_SUITE=true $(COMPOSE) up -d

down-office:
	$(COMPOSE) --profile office rm -sf collabora

down:
	$(COMPOSE) --profile office --profile antivirus down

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

mobile-sync:
	cd frontend && npm run build
	cd mobile && npx cap sync

mobile-apk:
	$(COMPOSE) -f docker/docker-compose.mobile-build.yml run --rm android-builder

test:
	$(COMPOSE) config -q
	$(COMPOSE) --profile office config -q
	$(COMPOSE) --profile antivirus config -q
	@if [ -f backend/go.mod ]; then (cd backend && go test -v ./...); fi
	@if [ -f frontend/package.json ]; then (cd frontend && npm run build); fi

clean:
	$(COMPOSE) --profile office --profile antivirus down --volumes --remove-orphans
