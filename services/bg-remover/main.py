"""Servicio HTTP FastAPI para eliminación de fondo con IA (NexDrive bg-remover)."""

from __future__ import annotations

from contextlib import asynccontextmanager
from io import BytesIO
import logging
import os
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Form, UploadFile
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel

from config import (
    DEFAULT_PROFILE,
    IDLE_TIMEOUT_SECONDS,
    MAX_CONFIG_TIMEOUT_SECONDS,
    MAX_IMAGE_PIXELS,
    MAX_UPLOAD_BYTES,
    MIN_CONFIG_TIMEOUT_SECONDS,
    MODELS_DIR,
)
from model_manager import ModelLoadError, ModelManager
from postprocess import render_removed_background
from preprocess import ImageValidationError, load_image_safe

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
)
logger = logging.getLogger("bg-remover")


def _json_error(status_code: int, code: str, message: str) -> JSONResponse:
    return JSONResponse(
        status_code=status_code,
        content={"error": {"code": code, "message": message}, "detail": message},
    )


def _parse_optional_bool(raw: str | None) -> bool | None:
    if raw is None or raw.strip() == "":
        return None
    val = raw.strip().lower()
    if val in ("true", "1", "yes", "si", "sí", "on"):
        return True
    if val in ("false", "0", "no", "off"):
        return False
    raise ValueError(f"Valor booleano inválido: '{raw}'.")


def _parse_bool(raw: str | None, default: bool = False) -> bool:
    parsed = _parse_optional_bool(raw)
    return default if parsed is None else parsed


def _validate_thresholds(fg_threshold: int, bg_threshold: int, erode_size: int) -> None:
    if not (0 <= bg_threshold <= 255):
        raise ValueError("bg_threshold debe estar entre 0 y 255.")
    if not (0 <= fg_threshold <= 255):
        raise ValueError("fg_threshold debe estar entre 0 y 255.")
    if bg_threshold >= fg_threshold:
        raise ValueError("bg_threshold debe ser estrictamente menor que fg_threshold.")
    if not (0 <= erode_size <= 64):
        raise ValueError("erode_size debe estar entre 0 y 64.")


async def _read_upload_limited(upload: UploadFile, max_bytes: int) -> bytes:
    """Lee la subida por bloques cortando de inmediato si excede max_bytes."""
    chunks: list[bytes] = []
    total = 0
    chunk_size = 1024 * 1024
    while True:
        chunk = await upload.read(chunk_size)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            limit_mb = max_bytes // (1024 * 1024)
            raise ImageValidationError(
                413,
                "FILE_TOO_LARGE",
                f"La imagen supera el tamaño máximo permitido ({limit_mb} MB).",
            )
        chunks.append(chunk)
    return b"".join(chunks)


class ConfigUpdateRequest(BaseModel):
    idle_timeout_seconds: int


def create_app(manager: ModelManager | None = None) -> FastAPI:
    owned_manager = manager is None
    svc_manager = manager or ModelManager(
        models_dir=Path(os.getenv("MODELS_DIR", str(MODELS_DIR))),
        idle_timeout_seconds=IDLE_TIMEOUT_SECONDS,
        default_profile=DEFAULT_PROFILE,
    )

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        await svc_manager.start()
        try:
            yield
        finally:
            await svc_manager.stop()

    app = FastAPI(
        title="NexDrive bg-remover",
        version="1.0.0",
        lifespan=lifespan if owned_manager else None,
    )
    app.state.manager = svc_manager

    @app.get("/health")
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/status")
    async def status() -> dict[str, Any]:
        return svc_manager.get_status()

    @app.post("/config")
    async def update_config(payload: ConfigUpdateRequest) -> Response:
        timeout_s = payload.idle_timeout_seconds
        if timeout_s < MIN_CONFIG_TIMEOUT_SECONDS or timeout_s > MAX_CONFIG_TIMEOUT_SECONDS:
            return _json_error(
                400,
                "INVALID_CONFIG",
                f"idle_timeout_seconds debe estar entre {MIN_CONFIG_TIMEOUT_SECONDS} y {MAX_CONFIG_TIMEOUT_SECONDS} segundos.",
            )
        updated = svc_manager.update_idle_timeout(timeout_s)
        return JSONResponse(status_code=200, content=updated)

    @app.post("/sleep")
    async def trigger_sleep() -> dict[str, Any]:
        return await svc_manager.sleep_now()

    @app.post("/mask")
    async def generate_mask(
        file: UploadFile = File(...),
        profile: str | None = Form(default=None),
        alpha_matting: str | None = Form(default=None),
        fg_threshold: int = Form(default=240),
        bg_threshold: int = Form(default=10),
        erode_size: int = Form(default=10),
    ) -> Response:
        try:
            matting_opt = _parse_optional_bool(alpha_matting)
            _validate_thresholds(fg_threshold, bg_threshold, erode_size)
            raw_bytes = await _read_upload_limited(file, MAX_UPLOAD_BYTES)
            rgb_img, _rgba_img = load_image_safe(raw_bytes, max_bytes=MAX_UPLOAD_BYTES, max_pixels=MAX_IMAGE_PIXELS)
            mask, spec, elapsed_ms = await svc_manager.predict_mask(
                rgb_img,
                profile=profile,
                alpha_matting=matting_opt,
                fg_threshold=fg_threshold,
                bg_threshold=bg_threshold,
                erode_size=erode_size,
            )
        except ImageValidationError as exc:
            return _json_error(exc.status_code, exc.code, exc.message)
        except ValueError as exc:
            return _json_error(400, "INVALID_PARAMETER", str(exc))
        except ModelLoadError as exc:
            return _json_error(exc.status_code, "MODEL_LOAD_FAILED", exc.message)
        except Exception:
            logger.exception("Error inesperado generando máscara")
            return _json_error(500, "INFERENCE_FAILED", "No se pudo procesar la máscara de la imagen.")

        buf = BytesIO()
        mask.save(buf, format="PNG", compress_level=6)
        mask_w, mask_h = mask.size
        headers = {
            "X-Mask-Width": str(mask_w),
            "X-Mask-Height": str(mask_h),
            "X-Model-Used": spec.filename,
            "X-Inference-Ms": str(elapsed_ms),
            "Cache-Control": "no-store",
        }
        return Response(content=buf.getvalue(), media_type="image/png", headers=headers)

    @app.post("/remove")
    async def remove_background(
        file: UploadFile = File(...),
        profile: str | None = Form(default=None),
        alpha_matting: str | None = Form(default=None),
        fg_threshold: int = Form(default=240),
        bg_threshold: int = Form(default=10),
        erode_size: int = Form(default=10),
        bg_mode: str = Form(default="transparent"),
        bg_color: str = Form(default="#FFFFFF"),
        auto_crop: str | None = Form(default="false"),
        padding_pct: float = Form(default=5.0),
        output_format: str = Form(default="png"),
        quality: int = Form(default=90),
    ) -> Response:
        try:
            matting_opt = _parse_optional_bool(alpha_matting)
            do_crop = _parse_bool(auto_crop, default=False)
            _validate_thresholds(fg_threshold, bg_threshold, erode_size)
            if not (0.0 <= padding_pct <= 25.0):
                raise ValueError("padding_pct debe estar entre 0 y 25.")
            if not (1 <= quality <= 100):
                raise ValueError("quality debe estar entre 1 y 100.")
            raw_bytes = await _read_upload_limited(file, MAX_UPLOAD_BYTES)
            rgb_img, rgba_img = load_image_safe(raw_bytes, max_bytes=MAX_UPLOAD_BYTES, max_pixels=MAX_IMAGE_PIXELS)
            mask, spec, elapsed_ms = await svc_manager.predict_mask(
                rgb_img,
                profile=profile,
                alpha_matting=matting_opt,
                fg_threshold=fg_threshold,
                bg_threshold=bg_threshold,
                erode_size=erode_size,
            )
            out_bytes, content_type, out_size = render_removed_background(
                rgba_img,
                mask,
                bg_mode=bg_mode,
                bg_color=bg_color,
                auto_crop=do_crop,
                padding_pct=padding_pct,
                output_format=output_format,
                quality=quality,
            )
        except ImageValidationError as exc:
            return _json_error(exc.status_code, exc.code, exc.message)
        except ValueError as exc:
            return _json_error(400, "INVALID_PARAMETER", str(exc))
        except ModelLoadError as exc:
            return _json_error(exc.status_code, "MODEL_LOAD_FAILED", exc.message)
        except Exception:
            logger.exception("Error inesperado eliminando fondo")
            return _json_error(500, "INFERENCE_FAILED", "No se pudo eliminar el fondo de la imagen.")

        mask_w, mask_h = mask.size
        out_w, out_h = out_size
        headers = {
            "X-Mask-Width": str(mask_w),
            "X-Mask-Height": str(mask_h),
            "X-Output-Width": str(out_w),
            "X-Output-Height": str(out_h),
            "X-Model-Used": spec.filename,
            "X-Inference-Ms": str(elapsed_ms),
            "Cache-Control": "no-store",
        }
        return Response(content=out_bytes, media_type=content_type, headers=headers)

    return app


app = create_app()
