"""Postprocesamiento para POST /remove: composición, auto-recorte y exportación."""

from __future__ import annotations

from io import BytesIO
import re

import numpy as np
from PIL import Image

_HEX_COLOR_RE = re.compile(r"^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$")


def parse_hex_color(raw: str | None, default: str = "#FFFFFF") -> tuple[int, int, int, int]:
    """Convierte un color hexadecimal (#RGB, #RRGGBB, #RRGGBBAA) a RGBA."""
    text = (raw or default).strip()
    match = _HEX_COLOR_RE.match(text)
    if not match:
        raise ValueError(f"Color de fondo hexadecimal inválido: '{text}'. Usa formato #RRGGBB.")
    hx = match.group(1)
    if len(hx) == 3:
        r = int(hx[0] * 2, 16)
        g = int(hx[1] * 2, 16)
        b = int(hx[2] * 2, 16)
        return (r, g, b, 255)
    if len(hx) == 6:
        r = int(hx[0:2], 16)
        g = int(hx[2:4], 16)
        b = int(hx[4:6], 16)
        return (r, g, b, 255)
    r = int(hx[0:2], 16)
    g = int(hx[2:4], 16)
    b = int(hx[4:6], 16)
    a = int(hx[6:8], 16)
    return (r, g, b, a)


def normalize_output_format(raw: str | None) -> tuple[str, str]:
    """Devuelve (formato_pillow, content_type) para png|webp|jpg."""
    fmt = (raw or "png").strip().lower()
    if fmt == "png":
        return ("PNG", "image/png")
    if fmt == "webp":
        return ("WEBP", "image/webp")
    if fmt in ("jpg", "jpeg"):
        return ("JPEG", "image/jpeg")
    raise ValueError(f"Formato de salida inválido: '{fmt}'. Formatos válidos: png, webp, jpg.")


def auto_crop_by_alpha(image: Image.Image, alpha_mask: Image.Image, padding_pct: float = 5.0) -> tuple[Image.Image, Image.Image]:
    """Recorta al cuadro delimitador del sujeto con un margen porcentual (0..25%)."""
    clamped_pct = max(0.0, min(25.0, float(padding_pct)))
    alpha_arr = np.asarray(alpha_mask, dtype=np.uint8)
    ys, xs = np.where(alpha_arr > 8)
    if ys.size == 0 or xs.size == 0:
        return image, alpha_mask

    width, height = image.size
    left = int(xs.min())
    top = int(ys.min())
    right = int(xs.max()) + 1
    bottom = int(ys.max()) + 1

    box_w = right - left
    box_h = bottom - top
    pad = int(round(max(box_w, box_h) * (clamped_pct / 100.0)))

    crop_left = max(0, left - pad)
    crop_top = max(0, top - pad)
    crop_right = min(width, right + pad)
    crop_bottom = min(height, bottom + pad)

    return (
        image.crop((crop_left, crop_top, crop_right, crop_bottom)),
        alpha_mask.crop((crop_left, crop_top, crop_right, crop_bottom)),
    )


def render_removed_background(
    original_rgba: Image.Image,
    alpha_mask: Image.Image,
    bg_mode: str = "transparent",
    bg_color: str = "#FFFFFF",
    auto_crop: bool = False,
    padding_pct: float = 5.0,
    output_format: str = "png",
    quality: int = 90,
) -> tuple[bytes, str, tuple[int, int]]:
    """Aplica la máscara alfa, compone el fondo, recorta opcionalmente y serializa la imagen."""
    mode = (bg_mode or "transparent").strip().lower()
    if mode not in ("transparent", "solid"):
        raise ValueError(f"Modo de fondo inválido: '{mode}'. Valores válidos: transparent, solid.")

    pillow_format, content_type = normalize_output_format(output_format)
    rgba_bg = parse_hex_color(bg_color)
    clamped_quality = max(1, min(100, int(quality)))

    if alpha_mask.size != original_rgba.size:
        alpha_mask = alpha_mask.resize(original_rgba.size, Image.Resampling.BICUBIC)

    # Si la imagen de entrada ya traía transparencia propia, combinar multiplicando alfas.
    orig_alpha = np.asarray(original_rgba.getchannel("A"), dtype=np.float32) / 255.0
    pred_alpha = np.asarray(alpha_mask, dtype=np.float32) / 255.0
    combined_alpha = Image.fromarray(np.clip(np.round(orig_alpha * pred_alpha * 255.0), 0.0, 255.0).astype(np.uint8), mode="L")

    fg_rgba = original_rgba.copy()
    fg_rgba.putalpha(combined_alpha)

    if auto_crop:
        fg_rgba, combined_alpha = auto_crop_by_alpha(fg_rgba, combined_alpha, padding_pct=padding_pct)

    # JPEG no soporta canal alfa: si el usuario pide jpg + transparente, se compone sobre bg_color.
    if mode == "solid" or pillow_format == "JPEG":
        base_rgb = Image.new("RGB", fg_rgba.size, rgba_bg[:3])
        base_rgb.paste(fg_rgba, mask=combined_alpha)
        final_img: Image.Image = base_rgb
    else:
        final_img = fg_rgba

    buf = BytesIO()
    if pillow_format == "PNG":
        final_img.save(buf, format="PNG", compress_level=6)
    elif pillow_format == "WEBP":
        final_img.save(buf, format="WEBP", quality=clamped_quality, method=4)
    elif pillow_format == "JPEG":
        final_img.save(buf, format="JPEG", quality=clamped_quality, optimize=True)

    return buf.getvalue(), content_type, final_img.size
