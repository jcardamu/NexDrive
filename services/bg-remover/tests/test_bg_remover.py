"""Pruebas unitarias e integración para el microservicio bg-remover."""

from __future__ import annotations

import asyncio
from io import BytesIO
from pathlib import Path
import time
from typing import Any

from fastapi.testclient import TestClient
import numpy as np
from PIL import Image, ImageDraw
import pytest

from main import create_app
from matting import refine_alpha_matting
from model_manager import ModelManager
from models_registry import AVAILABLE_PROFILES, MODELS_REGISTRY
from postprocess import parse_hex_color, render_removed_background
from preprocess import ImageValidationError, load_image_safe, postprocess_mask, prepare_model_tensor


def _make_sample_image(width: int = 240, height: int = 180, mode: str = "RGB") -> bytes:
    """Crea una imagen sintética con un sujeto rojo centrado sobre fondo blanco."""
    img = Image.new(mode, (width, height), (245, 245, 245, 255) if mode == "RGBA" else (245, 245, 245))
    draw = ImageDraw.Draw(img)
    draw.ellipse(
        (width * 0.25, height * 0.15, width * 0.75, height * 0.85),
        fill=(210, 45, 45, 255) if mode == "RGBA" else (210, 45, 45),
    )
    buf = BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _make_exif_rotated_jpeg(width: int = 200, height: int = 100) -> bytes:
    """Crea un JPEG con orientación EXIF 6 (90° CW => visualmente height x width)."""
    img = Image.new("RGB", (width, height), (20, 120, 220))
    draw = ImageDraw.Draw(img)
    draw.rectangle((40, 20, 160, 80), fill=(240, 240, 240))
    exif = Image.Exif()
    exif[0x0112] = 6  # Rotate 90 CW
    buf = BytesIO()
    img.save(buf, format="JPEG", exif=exif.tobytes())
    return buf.getvalue()


class _FakeInput:
    name = "input"


class _FakeSession:
    """Sesión ONNX simulada para pruebas rápidas y deterministas."""

    def get_inputs(self) -> list[_FakeInput]:
        return [_FakeInput()]

    def run(self, _outputs: Any, feed: dict[str, np.ndarray]) -> list[np.ndarray]:
        tensor = next(iter(feed.values()))
        _, _, h, w = tensor.shape
        yy, xx = np.ogrid[:h, :w]
        cy, cx = h / 2.0, w / 2.0
        ry, rx = h * 0.35, w * 0.28
        inside = ((yy - cy) / ry) ** 2 + ((xx - cx) / rx) ** 2 <= 1.0
        mask = np.where(inside, 1.0, 0.0).astype(np.float32)
        return [mask[np.newaxis, np.newaxis, :, :]]


# --- Pruebas unitarias puras -------------------------------------------------


def test_preprocess_exif_transpose_and_normalization():
    raw = _make_exif_rotated_jpeg(200, 100)
    rgb, rgba = load_image_safe(raw, max_bytes=32 * 1024 * 1024)
    # Orientación EXIF 6 transpone 200x100 -> 100x200.
    assert rgb.size == (100, 200)
    assert rgba.size == (100, 200)

    u2net_tensor = prepare_model_tensor(rgb, MODELS_REGISTRY["balanced"])
    assert u2net_tensor.shape == (1, 3, 320, 320)
    assert u2net_tensor.dtype == np.float32
    assert np.isfinite(u2net_tensor).all()

    anime_tensor = prepare_model_tensor(rgb, MODELS_REGISTRY["anime"])
    assert anime_tensor.shape == (1, 3, 1024, 1024)
    assert anime_tensor.min() >= -0.51
    assert anime_tensor.max() <= 0.51


def test_preprocess_rejects_empty_and_invalid_and_oversized():
    with pytest.raises(ImageValidationError) as exc_empty:
        load_image_safe(b"", max_bytes=1024)
    assert exc_empty.value.status_code == 400

    with pytest.raises(ImageValidationError) as exc_big:
        load_image_safe(b"x" * 2048, max_bytes=1024)
    assert exc_big.value.status_code == 413

    with pytest.raises(ImageValidationError) as exc_bad:
        load_image_safe(b"not an image at all", max_bytes=1024)
    assert exc_bad.value.status_code == 400


def test_postprocess_mask_dimensions_and_constant_safety():
    raw = np.zeros((1, 1, 32, 32), dtype=np.float32)
    mask = postprocess_mask(raw, (137, 211))
    assert mask.mode == "L"
    assert mask.size == (137, 211)
    assert np.asarray(mask).max() == 0

    grad = np.linspace(0.0, 1.0, 32 * 32, dtype=np.float32).reshape(1, 1, 32, 32)
    mask2 = postprocess_mask(grad, (150, 90))
    assert mask2.mode == "L"
    assert mask2.size == (150, 90)
    arr = np.asarray(mask2)
    assert arr.min() <= 5 and arr.max() >= 250


def test_alpha_matting_preserves_dimensions_and_refines_edges():
    raw = _make_sample_image(300, 220)
    rgb, _ = load_image_safe(raw, max_bytes=10 * 1024 * 1024)
    coarse = Image.new("L", rgb.size, 0)
    draw = ImageDraw.Draw(coarse)
    draw.ellipse((70, 30, 230, 190), fill=255)
    refined = refine_alpha_matting(rgb, coarse, fg_threshold=240, bg_threshold=10, erode_size=10)
    assert refined.mode == "L"
    assert refined.size == rgb.size
    arr = np.asarray(refined)
    assert arr[0, 0] == 0
    assert arr[rgb.size[1] // 2, rgb.size[0] // 2] == 255


def test_postprocess_hex_formats_and_autocrop():
    assert parse_hex_color("#fff") == (255, 255, 255, 255)
    assert parse_hex_color("#112233") == (0x11, 0x22, 0x33, 255)
    with pytest.raises(ValueError):
        parse_hex_color("not-a-color")

    img = Image.new("RGBA", (200, 200), (200, 50, 50, 255))
    mask = Image.new("L", (200, 200), 0)
    draw = ImageDraw.Draw(mask)
    draw.rectangle((60, 70, 140, 130), fill=255)

    png_bytes, ct_png, sz_png = render_removed_background(
        img, mask, bg_mode="transparent", auto_crop=True, padding_pct=5, output_format="png"
    )
    assert ct_png == "image/png"
    assert sz_png[0] < 200 and sz_png[1] < 200
    assert Image.open(BytesIO(png_bytes)).mode == "RGBA"

    webp_bytes, ct_webp, _ = render_removed_background(
        img, mask, bg_mode="transparent", auto_crop=False, output_format="webp", quality=85
    )
    assert ct_webp == "image/webp"
    assert Image.open(BytesIO(webp_bytes)).size == (200, 200)

    jpg_bytes, ct_jpg, _ = render_removed_background(
        img, mask, bg_mode="solid", bg_color="#00FF00", auto_crop=False, output_format="jpg", quality=90
    )
    assert ct_jpg == "image/jpeg"
    jpg_img = Image.open(BytesIO(jpg_bytes))
    assert jpg_img.mode == "RGB"
    # Esquina superior izquierda debe ser verde (#00FF00 aproximadamente por JPEG).
    r, g, b = jpg_img.getpixel((5, 5))
    assert g > 220 and r < 40 and b < 40

    # JPEG con bg_mode=transparent también debe componer sin error.
    jpg_t_bytes, ct_jpg_t, _ = render_removed_background(
        img, mask, bg_mode="transparent", bg_color="#FFFFFF", output_format="jpg"
    )
    assert ct_jpg_t == "image/jpeg"
    assert Image.open(BytesIO(jpg_t_bytes)).mode == "RGB"


# --- Pruebas de API con sesión simulada --------------------------------------


def test_api_contract_with_fake_session(tmp_path: Path):
    # Crear archivo dummy para evitar descarga en este test determinista.
    (tmp_path / "u2netp.onnx").write_bytes(b"fake-onnx")
    manager = ModelManager(
        models_dir=tmp_path,
        idle_timeout_seconds=300,
        session_factory=lambda _p: _FakeSession(),
    )
    app = create_app(manager=manager)

    with TestClient(app) as client:
        # /health y /status en reposo.
        r = client.get("/health")
        assert r.status_code == 200 and r.json() == {"status": "ok"}

        st = client.get("/status")
        assert st.status_code == 200
        body = st.json()
        assert body["status"] == "sleeping"
        assert body["loaded_models"] == []
        assert "balanced" in body["cached_models"]
        assert body["available_profiles"] == AVAILABLE_PROFILES
        assert body["idle_timeout_seconds"] == 300

        # /mask con EXIF rotado.
        jpeg = _make_exif_rotated_jpeg(200, 100)
        mr = client.post("/mask", files={"file": ("rot.jpg", jpeg, "image/jpeg")}, data={"profile": "balanced"})
        assert mr.status_code == 200
        assert mr.headers["content-type"] == "image/png"
        assert mr.headers["x-mask-width"] == "100"
        assert mr.headers["x-mask-height"] == "200"
        assert mr.headers["x-model-used"] == "u2netp.onnx"
        assert int(mr.headers["x-inference-ms"]) >= 1
        mask_img = Image.open(BytesIO(mr.content))
        assert mask_img.mode == "L"
        assert mask_img.size == (100, 200)

        # /health y /status NO reinician el timer de inactividad.
        time.sleep(0.1)
        st2 = client.get("/status").json()
        assert st2["status"] == "ready"
        assert st2["loaded_models"] == ["balanced"]

        # /remove en PNG/WEBP/JPG + auto_crop.
        sample = _make_sample_image(240, 180)
        rr = client.post(
            "/remove",
            files={"file": ("s.png", sample, "image/png")},
            data={
                "profile": "balanced",
                "alpha_matting": "true",
                "bg_mode": "transparent",
                "auto_crop": "true",
                "padding_pct": "5",
                "output_format": "png",
            },
        )
        assert rr.status_code == 200
        assert rr.headers["content-type"] == "image/png"
        out_png = Image.open(BytesIO(rr.content))
        assert out_png.mode == "RGBA"
        assert out_png.size[0] < 240

        # /config valida rango.
        bad_cfg = client.post("/config", json={"idle_timeout_seconds": 1})
        assert bad_cfg.status_code == 400
        ok_cfg = client.post("/config", json={"idle_timeout_seconds": 120})
        assert ok_cfg.status_code == 200
        assert ok_cfg.json()["idle_timeout_seconds"] == 120

        # /sleep descarga sesiones ONNX.
        sl = client.post("/sleep")
        assert sl.status_code == 200
        assert sl.json()["status"] == "sleeping"
        assert sl.json()["loaded_models"] == []

        # Errores limpios 400.
        bad_profile = client.post(
            "/mask",
            files={"file": ("s.png", sample, "image/png")},
            data={"profile": "unknown_profile"},
        )
        assert bad_profile.status_code == 400
        bad_thresh = client.post(
            "/mask",
            files={"file": ("s.png", sample, "image/png")},
            data={"fg_threshold": "10", "bg_threshold": "200"},
        )
        assert bad_thresh.status_code == 400


# --- Pruebas reales con u2netp.onnx + Auto-Sleep real ------------------------


@pytest.mark.asyncio
async def test_real_u2netp_inference_and_autosleep(tmp_path: Path):
    """Prueba end-to-end con descarga real de u2netp.onnx, /mask, /remove y Auto-Sleep."""
    manager = ModelManager(models_dir=tmp_path, idle_timeout_seconds=2)
    await manager.start()
    try:
        rss_idle = manager.get_status()["rss_mb"]
        assert manager.get_status()["status"] == "sleeping"

        sample_bytes = _make_sample_image(320, 240)
        rgb, rgba = load_image_safe(sample_bytes, max_bytes=32 * 1024 * 1024)

        mask, spec, elapsed_ms = await manager.predict_mask(rgb, profile="balanced", alpha_matting=False)
        assert spec.filename == "u2netp.onnx"
        assert mask.mode == "L"
        assert mask.size == (320, 240)
        assert elapsed_ms > 0
        assert (tmp_path / "u2netp.onnx").is_file()

        st_active = manager.get_status()
        assert st_active["status"] == "ready"
        assert st_active["loaded_models"] == ["balanced"]
        rss_active = st_active["rss_mb"]

        # Verificar /remove PNG, WEBP, JPG + auto_crop usando la máscara real.
        for fmt, expected_ct in (("png", "image/png"), ("webp", "image/webp"), ("jpg", "image/jpeg")):
            out_bytes, ct, out_size = render_removed_background(
                rgba, mask, bg_mode="transparent", auto_crop=True, padding_pct=5, output_format=fmt, quality=90
            )
            assert ct == expected_ct
            assert len(out_bytes) > 0
            assert out_size[0] <= 320 and out_size[1] <= 240

        # Esperar a que Auto-Sleep descargue el modelo (timeout = 2s).
        deadline = time.monotonic() + 8.0
        while time.monotonic() < deadline:
            st = manager.get_status()
            if st["status"] == "sleeping" and not st["loaded_models"]:
                break
            await asyncio.sleep(0.25)

        st_sleep = manager.get_status()
        assert st_sleep["status"] == "sleeping"
        assert st_sleep["loaded_models"] == []
        assert "balanced" in st_sleep["cached_models"]
        rss_post_sleep = st_sleep["rss_mb"]

        # Confirmar recarga rápida desde caché en la siguiente petición.
        mask2, spec2, _ = await manager.predict_mask(rgb, profile="balanced", alpha_matting=True)
        assert spec2.filename == "u2netp.onnx"
        assert mask2.size == (320, 240)
        assert manager.get_status()["status"] == "ready"

        print(
            f"\n[MEM_METRICS] rss_idle_mb={rss_idle:.2f} "
            f"rss_active_mb={rss_active:.2f} "
            f"rss_post_sleep_mb={rss_post_sleep:.2f} "
            f"inference_ms={elapsed_ms}"
        )
    finally:
        await manager.stop()
