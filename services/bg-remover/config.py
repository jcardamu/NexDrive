"""Configuración del microservicio bg-remover."""

from __future__ import annotations

import os
from pathlib import Path


def _env_int(name: str, default: int, minimum: int = 1, maximum: int = 1_000_000) -> int:
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        value = int(raw.strip())
    except ValueError:
        return default
    return max(minimum, min(maximum, value))


MODELS_DIR: Path = Path(os.getenv("MODELS_DIR", "/models"))
DEFAULT_PROFILE: str = os.getenv("BG_REMOVER_DEFAULT_PROFILE", "balanced").strip().lower() or "balanced"
IDLE_TIMEOUT_SECONDS: int = _env_int("BG_REMOVER_IDLE_TIMEOUT_SECONDS", 300, minimum=1, maximum=7200)
MIN_CONFIG_TIMEOUT_SECONDS: int = _env_int("BG_REMOVER_MIN_TIMEOUT_SECONDS", 5, minimum=1, maximum=7200)
MAX_CONFIG_TIMEOUT_SECONDS: int = 7200

MAX_UPLOAD_BYTES: int = _env_int("BG_REMOVER_MAX_UPLOAD_BYTES", 32 * 1024 * 1024, minimum=1024 * 1024, maximum=128 * 1024 * 1024)
MAX_IMAGE_PIXELS: int = _env_int("BG_REMOVER_MAX_IMAGE_PIXELS", 50_000_000, minimum=100_000, maximum=100_000_000)
MAX_MATTING_SIDE: int = _env_int("BG_REMOVER_MAX_MATTING_SIDE", 1600, minimum=256, maximum=4096)

ORT_INTRA_OP_NUM_THREADS: int = _env_int("ORT_INTRA_OP_NUM_THREADS", 2, minimum=1, maximum=16)
ORT_INTER_OP_NUM_THREADS: int = _env_int("ORT_INTER_OP_NUM_THREADS", 1, minimum=1, maximum=8)

SLEEP_CHECK_MAX_INTERVAL: float = 5.0
SLEEP_CHECK_MIN_INTERVAL: float = 0.25
DOWNLOAD_TIMEOUT_SECONDS: float = 120.0
