"""Refinamiento de bordes mediante Trimap + Color Guided Filter (Alpha Matting)."""

from __future__ import annotations

import numpy as np
from PIL import Image
from scipy import ndimage

from config import MAX_MATTING_SIDE


def _build_trimap(
    coarse_alpha: np.ndarray,
    fg_threshold: int,
    bg_threshold: int,
    erode_size: int,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Construye máscaras booleanas (definite_fg, definite_bg, unknown)."""
    fg_t = max(0.0, min(1.0, fg_threshold / 255.0))
    bg_t = max(0.0, min(1.0, bg_threshold / 255.0))

    raw_fg = coarse_alpha >= fg_t
    raw_bg = coarse_alpha <= bg_t

    if erode_size > 0:
        # Radio suave proporcional a erode_size para no devorar sujetos pequeños.
        radius = max(1, min(16, int(round(erode_size / 2.0))))
        yy, xx = np.ogrid[-radius : radius + 1, -radius : radius + 1]
        structure = (xx * xx + yy * yy) <= (radius * radius)

        fg_eroded = ndimage.binary_erosion(raw_fg, structure=structure, border_value=0)
        bg_eroded = ndimage.binary_erosion(raw_bg, structure=structure, border_value=0)

        # Evitar colapsar completamente el frente o el fondo en objetos muy delgados.
        definite_fg = fg_eroded if np.any(fg_eroded) else raw_fg
        definite_bg = bg_eroded if np.any(bg_eroded) else raw_bg
    else:
        definite_fg = raw_fg
        definite_bg = raw_bg

    # Garantizar disjunción estricta.
    definite_bg = definite_bg & ~definite_fg
    unknown = ~(definite_fg | definite_bg)
    return definite_fg, definite_bg, unknown


def _color_guided_filter(
    guide_rgb: np.ndarray,
    src_alpha: np.ndarray,
    radius: int,
    eps: float = 1e-3,
) -> np.ndarray:
    """Guided Filter en color (He et al. 2013) vectorizado con scipy.ndimage.uniform_filter."""
    win = max(3, int(radius) * 2 + 1)

    I_r = guide_rgb[:, :, 0]
    I_g = guide_rgb[:, :, 1]
    I_b = guide_rgb[:, :, 2]

    mean_r = ndimage.uniform_filter(I_r, size=win, mode="reflect")
    mean_g = ndimage.uniform_filter(I_g, size=win, mode="reflect")
    mean_b = ndimage.uniform_filter(I_b, size=win, mode="reflect")
    mean_p = ndimage.uniform_filter(src_alpha, size=win, mode="reflect")

    cov_rp = ndimage.uniform_filter(I_r * src_alpha, size=win, mode="reflect") - mean_r * mean_p
    cov_gp = ndimage.uniform_filter(I_g * src_alpha, size=win, mode="reflect") - mean_g * mean_p
    cov_bp = ndimage.uniform_filter(I_b * src_alpha, size=win, mode="reflect") - mean_b * mean_p

    # Matriz de covarianza simétrica 3x3 + eps * I por píxel.
    var_rr = ndimage.uniform_filter(I_r * I_r, size=win, mode="reflect") - mean_r * mean_r + eps
    var_gg = ndimage.uniform_filter(I_g * I_g, size=win, mode="reflect") - mean_g * mean_g + eps
    var_bb = ndimage.uniform_filter(I_b * I_b, size=win, mode="reflect") - mean_b * mean_b + eps
    var_rg = ndimage.uniform_filter(I_r * I_g, size=win, mode="reflect") - mean_r * mean_g
    var_rb = ndimage.uniform_filter(I_r * I_b, size=win, mode="reflect") - mean_r * mean_b
    var_gb = ndimage.uniform_filter(I_g * I_b, size=win, mode="reflect") - mean_g * mean_b

    # Cofactores y determinante analítico de la matriz simétrica 3x3 (sin alojar tensor NxHxWx3x3).
    c_rr = var_gg * var_bb - var_gb * var_gb
    c_rg = var_rb * var_gb - var_rg * var_bb
    c_rb = var_rg * var_gb - var_rb * var_gg
    c_gg = var_rr * var_bb - var_rb * var_rb
    c_gb = var_rg * var_rb - var_rr * var_gb
    c_bb = var_rr * var_gg - var_rg * var_rg

    det = var_rr * c_rr + var_rg * c_rg + var_rb * c_rb
    inv_det = 1.0 / np.maximum(det, 1e-12)

    a_r = (c_rr * cov_rp + c_rg * cov_gp + c_rb * cov_bp) * inv_det
    a_g = (c_rg * cov_rp + c_gg * cov_gp + c_gb * cov_bp) * inv_det
    a_b = (c_rb * cov_rp + c_gb * cov_gp + c_bb * cov_bp) * inv_det
    b = mean_p - (a_r * mean_r + a_g * mean_g + a_b * mean_b)

    mean_a_r = ndimage.uniform_filter(a_r, size=win, mode="reflect")
    mean_a_g = ndimage.uniform_filter(a_g, size=win, mode="reflect")
    mean_a_b = ndimage.uniform_filter(a_b, size=win, mode="reflect")
    mean_b = ndimage.uniform_filter(b, size=win, mode="reflect")

    q = mean_a_r * I_r + mean_a_g * I_g + mean_a_b * I_b + mean_b
    return np.clip(q, 0.0, 1.0)


def refine_alpha_matting(
    rgb_image: Image.Image,
    coarse_mask: Image.Image,
    fg_threshold: int = 240,
    bg_threshold: int = 10,
    erode_size: int = 10,
    max_side: int = MAX_MATTING_SIDE,
) -> Image.Image:
    """Refina una máscara L (8-bit) con Trimap + Color Guided Filter.

    Reescala internamente a `<= max_side` px para evitar OOM en fotos 4K+ y
    devuelve la máscara refinada con las dimensiones exactas `(W, H)` originales.
    """
    orig_w, orig_h = rgb_image.size
    if coarse_mask.size != (orig_w, orig_h):
        coarse_mask = coarse_mask.resize((orig_w, orig_h), Image.Resampling.BICUBIC)

    longest = max(orig_w, orig_h)
    if longest > max_side:
        scale = max_side / float(longest)
        work_w = max(1, int(round(orig_w * scale)))
        work_h = max(1, int(round(orig_h * scale)))
        work_rgb = rgb_image.resize((work_w, work_h), Image.Resampling.LANCZOS)
        work_mask = coarse_mask.resize((work_w, work_h), Image.Resampling.BILINEAR)
        scaled_erode = max(1, int(round(erode_size * scale))) if erode_size > 0 else 0
    else:
        work_rgb = rgb_image
        work_mask = coarse_mask
        scaled_erode = erode_size

    guide = np.asarray(work_rgb, dtype=np.float32) / 255.0
    alpha_in = np.asarray(work_mask, dtype=np.float32) / 255.0

    definite_fg, definite_bg, unknown = _build_trimap(
        alpha_in,
        fg_threshold=fg_threshold,
        bg_threshold=bg_threshold,
        erode_size=scaled_erode,
    )

    if not np.any(unknown):
        return coarse_mask

    # Base del filtro: 1 en FG seguro, 0 en BG seguro, probabilidad gruesa en banda desconocida.
    trimap_seed = np.where(definite_fg, 1.0, np.where(definite_bg, 0.0, alpha_in)).astype(np.float32)
    radius = max(4, min(14, scaled_erode if scaled_erode > 0 else 8))
    guided = _color_guided_filter(guide, trimap_seed, radius=radius, eps=1e-3)

    # Mezcla controlada dentro de la banda desconocida para preservar transiciones suaves en cabello.
    refined = alpha_in.copy()
    refined[definite_fg] = 1.0
    refined[definite_bg] = 0.0
    refined[unknown] = guided[unknown]

    # Suavizado ligero exclusivamente en la frontera entre FG/BG y la banda desconocida.
    border_band = ndimage.binary_dilation(unknown, iterations=1) & ~unknown
    if np.any(border_band):
        smoothed = ndimage.gaussian_filter(refined, sigma=0.7)
        refined[border_band] = smoothed[border_band]

    refined_u8 = np.clip(np.round(refined * 255.0), 0.0, 255.0).astype(np.uint8)
    out = Image.fromarray(refined_u8, mode="L")
    if out.size != (orig_w, orig_h):
        out = out.resize((orig_w, orig_h), Image.Resampling.BICUBIC)
    return out
