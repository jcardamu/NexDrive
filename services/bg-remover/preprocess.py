"""Preprocesamiento seguro de imágenes y postprocesamiento de máscaras ONNX."""

from __future__ import annotations

from io import BytesIO

import numpy as np
from PIL import Image, ImageOps, UnidentifiedImageError

from config import MAX_IMAGE_PIXELS
from models_registry import ModelSpec

Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS


class ImageValidationError(Exception):
    """Error controlado de validación de imagen."""

    def __init__(self, status_code: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


def load_image_safe(data: bytes, max_bytes: int, max_pixels: int = MAX_IMAGE_PIXELS) -> tuple[Image.Image, Image.Image]:
    """Valida tamaño/resolución, aplica exif_transpose y devuelve (rgb_for_model, rgba_original)."""
    if not data:
        raise ImageValidationError(400, "EMPTY_FILE", "El archivo de imagen está vacío.")
    if len(data) > max_bytes:
        limit_mb = max_bytes // (1024 * 1024)
        raise ImageValidationError(
            413,
            "FILE_TOO_LARGE",
            f"La imagen supera el tamaño máximo permitido ({limit_mb} MB).",
        )

    try:
        with Image.open(BytesIO(data)) as probe:
            width, height = probe.size
            if width <= 0 or height <= 0:
                raise ImageValidationError(400, "INVALID_IMAGE", "La imagen tiene dimensiones inválidas.")
            if width * height > max_pixels:
                mp = max_pixels // 1_000_000
                raise ImageValidationError(
                    413,
                    "IMAGE_TOO_MANY_PIXELS",
                    f"La resolución de la imagen supera el límite máximo permitido ({mp} MP).",
                )
            transposed = ImageOps.exif_transpose(probe)
            tw, th = transposed.size
            if tw * th > max_pixels:
                mp = max_pixels // 1_000_000
                raise ImageValidationError(
                    413,
                    "IMAGE_TOO_MANY_PIXELS",
                    f"La resolución de la imagen supera el límite máximo permitido ({mp} MP).",
                )
            # Materializa la imagen dentro del context manager para evitar handles cerrados.
            rgba = transposed.convert("RGBA")
            if transposed.mode in ("RGBA", "LA", "PA") or (
                transposed.mode == "P" and "transparency" in transposed.info
            ):
                # Componer sobre blanco para que píxeles transparentes no generen artefactos oscuros al inferir.
                bg = Image.new("RGB", rgba.size, (255, 255, 255))
                bg.paste(rgba, mask=rgba.getchannel("A"))
                rgb = bg
            else:
                rgb = transposed.convert("RGB")
            return rgb, rgba
    except ImageValidationError:
        raise
    except Image.DecompressionBombError:
        mp = max_pixels // 1_000_000
        raise ImageValidationError(
            413,
            "IMAGE_TOO_MANY_PIXELS",
            f"La resolución de la imagen supera el límite máximo permitido ({mp} MP).",
        )
    except (UnidentifiedImageError, OSError, SyntaxError, ValueError):
        raise ImageValidationError(
            400,
            "INVALID_IMAGE",
            "El archivo enviado no es una imagen válida o está dañado.",
        )


def prepare_model_tensor(rgb_image: Image.Image, spec: ModelSpec) -> np.ndarray:
    """Redimensiona y normaliza la imagen RGB al tensor float32 (1, 3, H, W)."""
    resized = rgb_image.resize(spec.input_size, Image.Resampling.LANCZOS)
    arr = np.asarray(resized, dtype=np.float32) / 255.0

    mean = np.asarray(spec.mean, dtype=np.float32).reshape(1, 1, 3)
    std = np.asarray(spec.std, dtype=np.float32).reshape(1, 1, 3)
    arr = (arr - mean) / std

    # HWC -> NCHW contiguo
    tensor = np.transpose(arr, (2, 0, 1))[np.newaxis, ...]
    return np.ascontiguousarray(tensor, dtype=np.float32)


def postprocess_mask(raw_output: np.ndarray, target_size: tuple[int, int]) -> Image.Image:
    """Normaliza la salida ONNX y la reescala suavemente a (W, H) en modo L (8-bit)."""
    pred = np.asarray(raw_output, dtype=np.float32)
    while pred.ndim > 2:
        pred = pred[0]
    if pred.ndim != 2:
        raise ValueError(f"Forma de máscara inesperada del modelo ONNX: {pred.shape}")

    pred = np.nan_to_num(pred, nan=0.0, posinf=1.0, neginf=0.0)
    mi = float(pred.min())
    ma = float(pred.max())
    if ma - mi > 1e-8:
        pred = (pred - mi) / (ma - mi)
    else:
        pred = np.zeros_like(pred, dtype=np.float32)

    mask_u8 = np.clip(pred * 255.0, 0.0, 255.0).astype(np.uint8)
    mask_img = Image.fromarray(mask_u8, mode="L")
    if mask_img.size != target_size:
        mask_img = mask_img.resize(target_size, Image.Resampling.BICUBIC)
    return mask_img
