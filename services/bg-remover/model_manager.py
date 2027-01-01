"""Gestor de modelos ONNX con lazy-load, descarga atómica y Auto-Sleep real."""

from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
import logging
import os
from pathlib import Path
import time
from typing import Any, Callable
import uuid

import httpx
import numpy as np
from PIL import Image

from config import (
    DEFAULT_PROFILE,
    DOWNLOAD_TIMEOUT_SECONDS,
    IDLE_TIMEOUT_SECONDS,
    MODELS_DIR,
    ORT_INTER_OP_NUM_THREADS,
    ORT_INTRA_OP_NUM_THREADS,
    SLEEP_CHECK_MAX_INTERVAL,
    SLEEP_CHECK_MIN_INTERVAL,
)
from matting import refine_alpha_matting
from memory import get_rss_mb, release_memory
from models_registry import AVAILABLE_PROFILES, MODELS_REGISTRY, ModelSpec, resolve_model_spec
from preprocess import postprocess_mask, prepare_model_tensor

logger = logging.getLogger("bg-remover.manager")


class ModelLoadError(Exception):
    """Error controlado al descargar o inicializar un modelo ONNX."""

    def __init__(self, message: str, status_code: int = 502) -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code


def _default_create_session(model_path: Path) -> Any:
    import onnxruntime as ort

    opts = ort.SessionOptions()
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    opts.intra_op_num_threads = ORT_INTRA_OP_NUM_THREADS
    opts.inter_op_num_threads = ORT_INTER_OP_NUM_THREADS
    opts.enable_cpu_mem_arena = False
    opts.enable_mem_pattern = False
    return ort.InferenceSession(str(model_path), sess_options=opts, providers=["CPUExecutionProvider"])


class ModelManager:
    """Administra sesiones ONNX en RAM, descargas atómicas y suspensión automática."""

    def __init__(
        self,
        models_dir: Path = MODELS_DIR,
        idle_timeout_seconds: int = IDLE_TIMEOUT_SECONDS,
        default_profile: str = DEFAULT_PROFILE,
        session_factory: Callable[[Path], Any] | None = None,
    ) -> None:
        self.models_dir = Path(models_dir)
        self.default_profile = default_profile if default_profile in MODELS_REGISTRY else "balanced"
        self._idle_timeout_seconds = max(1, int(idle_timeout_seconds))
        self._session_factory = session_factory or _default_create_session

        self._sessions: dict[str, Any] = {}
        self._input_names: dict[str, str] = {}
        self._model_locks: dict[str, asyncio.Lock] = {}
        self._loading_profiles: set[str] = set()
        self._state_lock = asyncio.Lock()

        self._active_inferences = 0
        self._last_activity = time.monotonic()

        self._stop_event: asyncio.Event | None = None
        self._config_event: asyncio.Event | None = None
        self._sleep_task: asyncio.Task[None] | None = None
        # Serializa inferencias pesadas para contener el pico de RAM en hosts compactos.
        self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="ort-worker")

    def _get_model_lock(self, profile: str) -> asyncio.Lock:
        lock = self._model_locks.get(profile)
        if lock is None:
            lock = asyncio.Lock()
            self._model_locks[profile] = lock
        return lock

    def model_path(self, spec: ModelSpec) -> Path:
        return self.models_dir / spec.filename

    def cached_models(self) -> list[str]:
        cached: list[str] = []
        for profile, spec in MODELS_REGISTRY.items():
            path = self.model_path(spec)
            try:
                if path.is_file() and path.stat().st_size > 0:
                    cached.append(profile)
            except OSError:
                continue
        return cached

    def loaded_models(self) -> list[str]:
        return [p for p in AVAILABLE_PROFILES if p in self._sessions]

    @property
    def idle_timeout_seconds(self) -> int:
        return self._idle_timeout_seconds

    def get_status(self) -> dict[str, Any]:
        loaded = self.loaded_models()
        cached = self.cached_models()
        if self._loading_profiles:
            state = "loading"
            seconds_until_sleep = self._idle_timeout_seconds
        elif loaded:
            state = "ready"
            if self._active_inferences > 0:
                seconds_until_sleep = self._idle_timeout_seconds
            else:
                elapsed = max(0.0, time.monotonic() - self._last_activity)
                seconds_until_sleep = max(0, int(round(self._idle_timeout_seconds - elapsed)))
        else:
            state = "sleeping"
            seconds_until_sleep = 0

        return {
            "status": state,
            "loaded_models": loaded,
            "cached_models": cached,
            "idle_timeout_seconds": self._idle_timeout_seconds,
            "seconds_until_sleep": seconds_until_sleep,
            "rss_mb": get_rss_mb(),
            "available_profiles": list(AVAILABLE_PROFILES),
        }

    def update_idle_timeout(self, seconds: int) -> dict[str, Any]:
        self._idle_timeout_seconds = max(1, int(seconds))
        if self._config_event is not None:
            self._config_event.set()
        return self.get_status()

    async def start(self) -> None:
        self.models_dir.mkdir(parents=True, exist_ok=True)
        self._stop_event = asyncio.Event()
        self._config_event = asyncio.Event()
        self._sleep_task = asyncio.create_task(self._auto_sleep_loop(), name="bg-remover-autosleep")

    async def stop(self) -> None:
        if self._stop_event is not None:
            self._stop_event.set()
        if self._config_event is not None:
            self._config_event.set()
        if self._sleep_task is not None:
            try:
                await asyncio.wait_for(self._sleep_task, timeout=5.0)
            except (asyncio.TimeoutError, asyncio.CancelledError):
                self._sleep_task.cancel()
        await self.sleep_now()
        self._executor.shutdown(wait=False)

    async def _auto_sleep_loop(self) -> None:
        assert self._stop_event is not None and self._config_event is not None
        while not self._stop_event.is_set():
            timeout = self._idle_timeout_seconds
            interval = min(SLEEP_CHECK_MAX_INTERVAL, max(SLEEP_CHECK_MIN_INTERVAL, timeout / 4.0))
            self._config_event.clear()
            try:
                await asyncio.wait_for(self._config_event.wait(), timeout=interval)
            except asyncio.TimeoutError:
                pass
            if self._stop_event.is_set():
                break

            if not self._sessions:
                continue
            if self._active_inferences > 0 or self._loading_profiles:
                continue

            elapsed = time.monotonic() - self._last_activity
            if elapsed >= self._idle_timeout_seconds:
                logger.info("Auto-Sleep activado tras %.1fs de inactividad. Liberando sesiones ONNX.", elapsed)
                await self.sleep_now()

    async def sleep_now(self) -> dict[str, Any]:
        """Descarga todas las sesiones ONNX y libera memoria de vuelta al SO."""
        async with self._state_lock:
            if self._active_inferences > 0:
                logger.info("Solicitud /sleep diferida: hay inferencias activas (%d).", self._active_inferences)
                return self.get_status()

            had_models = bool(self._sessions)
            if had_models:
                self._sessions.clear()
                self._input_names.clear()
            trimmed = release_memory()
            if had_models:
                logger.info("Sesiones ONNX liberadas (malloc_trim=%s, rss_mb=%.2f).", trimmed, get_rss_mb())
        return self.get_status()

    async def _download_model(self, spec: ModelSpec, dest_path: Path) -> None:
        self.models_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = self.models_dir / f".{spec.filename}.{os.getpid()}.{uuid.uuid4().hex}.tmp"
        timeout = httpx.Timeout(connect=15.0, read=DOWNLOAD_TIMEOUT_SECONDS, write=15.0, pool=15.0)
        logger.info("Descargando modelo '%s' (%s)...", spec.profile, spec.filename)
        try:
            async with httpx.AsyncClient(follow_redirects=True, timeout=timeout) as client:
                async with client.stream("GET", spec.url) as response:
                    if response.status_code != 200:
                        raise ModelLoadError(
                            f"No se pudo descargar el modelo '{spec.filename}' (HTTP {response.status_code}).",
                            status_code=502,
                        )
                    total_bytes = 0
                    with open(tmp_path, "wb") as fh:
                        async for chunk in response.aiter_bytes(chunk_size=1024 * 256):
                            if chunk:
                                fh.write(chunk)
                                total_bytes += len(chunk)
                        fh.flush()
                        os.fsync(fh.fileno())
            if total_bytes <= 0:
                raise ModelLoadError(
                    f"La descarga del modelo '{spec.filename}' resultó vacía.",
                    status_code=502,
                )
            os.replace(tmp_path, dest_path)
            logger.info("Modelo '%s' descargado (%d bytes).", spec.filename, total_bytes)
        except ModelLoadError:
            tmp_path.unlink(missing_ok=True)
            raise
        except httpx.HTTPError as exc:
            tmp_path.unlink(missing_ok=True)
            logger.warning("Fallo de red descargando %s: %s", spec.filename, exc)
            raise ModelLoadError(
                f"Error de red al descargar el modelo '{spec.filename}'.",
                status_code=502,
            ) from exc
        except OSError as exc:
            tmp_path.unlink(missing_ok=True)
            logger.error("Error de disco guardando %s: %s", spec.filename, exc)
            raise ModelLoadError(
                f"No se pudo guardar el modelo '{spec.filename}' en disco.",
                status_code=500,
            ) from exc

    async def ensure_session(self, profile: str) -> tuple[ModelSpec, Any, str]:
        spec = resolve_model_spec(profile, default_profile=self.default_profile)
        session = self._sessions.get(spec.profile)
        if session is not None:
            return spec, session, self._input_names[spec.profile]

        lock = self._get_model_lock(spec.profile)
        async with lock:
            session = self._sessions.get(spec.profile)
            if session is not None:
                return spec, session, self._input_names[spec.profile]

            self._loading_profiles.add(spec.profile)
            try:
                dest_path = self.model_path(spec)
                needs_download = not (dest_path.is_file() and dest_path.stat().st_size > 0)
                if needs_download:
                    await self._download_model(spec, dest_path)

                loop = asyncio.get_running_loop()
                try:
                    new_session = await loop.run_in_executor(self._executor, self._session_factory, dest_path)
                except Exception as exc:
                    logger.error("Error cargando sesión ONNX %s: %s", spec.filename, exc)
                    raise ModelLoadError(
                        f"No se pudo inicializar el modelo '{spec.filename}'.",
                        status_code=500,
                    ) from exc

                input_name = new_session.get_inputs()[0].name
                self._sessions[spec.profile] = new_session
                self._input_names[spec.profile] = input_name
                self._last_activity = time.monotonic()
                logger.info("Sesión ONNX lista para '%s' (%s, rss_mb=%.2f).", spec.profile, spec.filename, get_rss_mb())
                return spec, new_session, input_name
            finally:
                self._loading_profiles.discard(spec.profile)

    @asynccontextmanager
    async def inference_guard(self):
        async with self._state_lock:
            self._active_inferences += 1
            self._last_activity = time.monotonic()
        try:
            yield
        finally:
            async with self._state_lock:
                self._active_inferences = max(0, self._active_inferences - 1)
                self._last_activity = time.monotonic()

    async def predict_mask(
        self,
        rgb_image: Image.Image,
        profile: str | None = None,
        alpha_matting: bool | None = None,
        fg_threshold: int = 240,
        bg_threshold: int = 10,
        erode_size: int = 10,
    ) -> tuple[Image.Image, ModelSpec, int]:
        """Ejecuta inferencia ONNX + Alpha Matting opcional y devuelve (mask_L, spec, inference_ms)."""
        spec = resolve_model_spec(profile, default_profile=self.default_profile)
        use_matting = spec.prefer_alpha_matting if alpha_matting is None else bool(alpha_matting)

        async with self.inference_guard():
            t0 = time.perf_counter()
            spec, session, input_name = await self.ensure_session(spec.profile)

            def _run_sync() -> Image.Image:
                tensor = prepare_model_tensor(rgb_image, spec)
                outputs = session.run(None, {input_name: tensor})
                raw_mask = np.asarray(outputs[0])
                mask = postprocess_mask(raw_mask, target_size=rgb_image.size)
                if use_matting:
                    mask = refine_alpha_matting(
                        rgb_image,
                        mask,
                        fg_threshold=fg_threshold,
                        bg_threshold=bg_threshold,
                        erode_size=erode_size,
                    )
                return mask

            loop = asyncio.get_running_loop()
            mask = await loop.run_in_executor(self._executor, _run_sync)
            elapsed_ms = max(1, int(round((time.perf_counter() - t0) * 1000.0)))
            return mask, spec, elapsed_ms
