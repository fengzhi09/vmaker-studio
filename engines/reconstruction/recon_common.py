"""Shared constants and errors for prop reconstruction."""
from __future__ import annotations

MAX_INPUT_BYTES = 32 * 1024 * 1024
MAX_IMAGE_SIDE = 4096
MAX_IMAGE_PIXELS = 16_000_000
MAX_MODEL_BYTES = 300 * 1024 * 1024
MAX_GLB_JSON_BYTES = 2 * 1024 * 1024
MAX_GLB_ALLOCATION = 128 * 1024 * 1024
MAX_GLB_TRIANGLES = 9_000_000
MAX_GLB_IMAGES = 128
MAX_TEXTURE_SIDE = 8192
MAX_TEXTURE_PIXELS = 64 * 1024 * 1024

MAX_SOLVER_TRIANGLES = 1_000_000
MAX_EXTERNAL_TRIANGLES = 2_000_000
MAX_EXTERNAL_VERTICES = 3_000_000

WARN_STATIC = "结果为静态网格；面数或文件可读不等于三视图还原通过，请结合 IoU 与人工复核。"
WARN_THREE_VIEW = "IoU 仅基于正面/左侧/背面正交剪影回投，未覆盖右侧、底面与遮挡内部，不构成全几何验证。"
WARN_VISUAL_HULL = "视觉壳由三视图剪影交集求得，凹面、遮挡与不可见细节会被高估或丢失。"
WARN_LOW_IOU = "部分视图回投剪影 IoU 偏低，请检查输入视图、对齐或模型朝向。"

DETAILS = ("low", "medium", "high", "ultra")
ENGINES = ("pixal3d-mv", "hunyuan3d-2mv", "visual-hull")

DEFAULT_HEIGHT_M = 1.0

VISUAL_HULL_PROFILES = {
    "low": {"voxels": 48, "smooth": 1, "texture": 384},
    "medium": {"voxels": 64, "smooth": 2, "texture": 512},
    "high": {"voxels": 96, "smooth": 4, "texture": 768},
    "ultra": {"voxels": 128, "smooth": 6, "texture": 1024},
}

HUNYUAN_PROFILES = {
    "low": {"steps": 30, "octree": 256},
    "medium": {"steps": 40, "octree": 320},
    "high": {"steps": 50, "octree": 380},
    "ultra": {"steps": 60, "octree": 448},
}


class ReconError(Exception):
    """Safe user-facing reconstruction error."""

    def __init__(self, message: str):
        super().__init__(message)
        self.message = message


def check_detail(value: str) -> str:
    if value not in DETAILS:
        raise ReconError("细节档位无效，应为 low、medium、high 或 ultra。")
    return value


def check_engine(value: str) -> str:
    if value not in ENGINES:
        raise ReconError("重建引擎无效。")
    return value


def check_height(value: float) -> float:
    if not isinstance(value, (int, float)) or value != value or value <= 0 or value > 100:
        raise ReconError("目标高度必须为 0 到 100 米之间的正数。")
    return float(value)
