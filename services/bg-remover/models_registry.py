"""Registro de perfiles y modelos ONNX soportados por bg-remover."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Tuple


@dataclass(frozen=True)
class ModelSpec:
    profile: str
    filename: str
    url: str
    input_size: Tuple[int, int]  # (width, height)
    mean: Tuple[float, float, float]
    std: Tuple[float, float, float]
    prefer_alpha_matting: bool = False
    approx_size_mb: float = 0.0


MODELS_REGISTRY: dict[str, ModelSpec] = {
    "balanced": ModelSpec(
        profile="balanced",
        filename="u2netp.onnx",
        url="https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx",
        input_size=(320, 320),
        mean=(0.485, 0.456, 0.406),
        std=(0.229, 0.224, 0.225),
        prefer_alpha_matting=False,
        approx_size_mb=4.7,
    ),
    "portrait": ModelSpec(
        profile="portrait",
        filename="u2net_human_seg.onnx",
        url="https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2net_human_seg.onnx",
        input_size=(320, 320),
        mean=(0.485, 0.456, 0.406),
        std=(0.229, 0.224, 0.225),
        prefer_alpha_matting=True,
        approx_size_mb=176.0,
    ),
    "product": ModelSpec(
        profile="product",
        filename="silueta.onnx",
        url="https://github.com/danielgatis/rembg/releases/download/v0.0.0/silueta.onnx",
        input_size=(320, 320),
        mean=(0.485, 0.456, 0.406),
        std=(0.229, 0.224, 0.225),
        prefer_alpha_matting=False,
        approx_size_mb=43.0,
    ),
    "anime": ModelSpec(
        profile="anime",
        filename="isnet-anime.onnx",
        url="https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-anime.onnx",
        input_size=(1024, 1024),
        mean=(0.5, 0.5, 0.5),
        std=(1.0, 1.0, 1.0),
        prefer_alpha_matting=False,
        approx_size_mb=176.0,
    ),
}

AVAILABLE_PROFILES: list[str] = list(MODELS_REGISTRY.keys())


def resolve_model_spec(profile: str | None, default_profile: str = "balanced") -> ModelSpec:
    name = (profile or default_profile).strip().lower()
    if name not in MODELS_REGISTRY:
        valid = ", ".join(AVAILABLE_PROFILES)
        raise ValueError(f"Perfil de modelo inválido: '{name}'. Perfiles válidos: {valid}.")
    return MODELS_REGISTRY[name]
