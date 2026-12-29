"""TencentARC Pixal3D multi-view backend adapter for vmaker.

This module only wires local, already installed official code
(VMAKER_V5_PIXAL3D_ROOT/inference_mv.py) into the prop reconstruction solver.
It never downloads weights or reaches the network: status() is a conservative,
filesystem-only preflight and reconstruct() launches the official CLI with
offline flags and an allow-listed environment.

World/camera convention expected from the solver:
  * input views are RGBA uint8 silhouettes (front, left, back),
  * our world: +Y up, front faces +Z, left view is captured from -X with +Z
    pointing to the right of the image (no mirroring),
  * Pixal3D reference world: Z-up, canonical front camera at (0, -d, 0),
    horizontal FOV 20 degrees, distance d = 1.1 * 0.5 / tan(10deg).

Mapping (pure rotation about X by +90deg, (x, y, z) -> (x, -z, y)):
  * front  -> official canonical front frame (azim 0, camera at (0, -d, 0))
  * left   -> camera at (-d, 0, 0) (official azim 270 frame, image right = +Z)
  * back   -> camera at (0, +d, 0) (official azim 180 frame)
All three frames are rigid (+1 determinant) camera-to-world matrices, so the
left view is never mirrored.
"""

from __future__ import annotations

import json
import math
import os
import shutil
import signal
import stat
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Mapping

ENGINE = "pixal3d-mv"
_VIEW_KEYS = ("front", "left", "back")
_VIEW_FILENAMES = {
    "front": "view00_front.png",
    "left": "view01_left.png",
    "back": "view02_back.png",
}

_FOV_DEG = 20.0
_FOV_RAD = math.radians(_FOV_DEG)
_VIEW_PAD = 1.1
_CAMERA_DISTANCE = _VIEW_PAD * 0.5 / math.tan(_FOV_RAD / 2.0)

_CANVAS = 1024
_DETAIL_RESOLUTION = {
    "low": 1024,
    "medium": 1024,
    "high": 1536,
    "ultra": 1536,
}

_ALPHA_MIN = 16
_MIN_SIDE = 8
_MAX_SIDE = 8192
_MAX_INPUT_PIXELS = 64_000_000

_MODEL_REPO_DIR = "models--TencentARC--Pixal3D"
_DINO_REPO_DIR = "models--camenduru--dinov3-vitl16-pretrain-lvd1689m"
_REQUIRED_MODULES = (
    "torch",
    "numpy",
    "PIL",
    "transformers",
    "o_voxel",
    "pixal3d",
    "natten",
)

_ALLOWED_ENV_KEYS = {
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "LANGUAGE",
    "TZ",
    "TERM",
    "SHELL",
    "TMPDIR",
    "TEMP",
    "TMP",
    "VIRTUAL_ENV",
    "CONDA_PREFIX",
    "CONDA_DEFAULT_ENV",
    "CONDA_SHLVL",
    "LD_LIBRARY_PATH",
    "DYLD_LIBRARY_PATH",
    "CUDA_VISIBLE_DEVICES",
    "NVIDIA_VISIBLE_DEVICES",
    "CUDA_HOME",
    "CUDA_PATH",
    "CUDA_ROOT",
    "XDG_CACHE_HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "HF_HOME",
    "HF_HUB_CACHE",
    "HUGGINGFACE_HUB_CACHE",
    "TRANSFORMERS_CACHE",
    "HF_DATASETS_CACHE",
    "HF_XET_CACHE",
    "TORCH_HOME",
    "TORCH_EXTENSIONS_DIR",
    "TRITON_CACHE_DIR",
    "TORCHINDUCTOR_CACHE_DIR",
    "INDUCTOR_CACHE_DIR",
    "PYTHONNOUSERSITE",
    "PYTHONIOENCODING",
}
_SECRET_NAME_PARTS = (
    "KEY",
    "TOKEN",
    "SECRET",
    "PASS",
    "PWD",
    "AUTH",
    "CRED",
    "COOKIE",
    "SESSION",
    "BEARER",
    "PRIVATE",
)
_VALID_ATTN_BACKENDS = {"sdpa", "flash_attn", "flash_attn_3", "flash_attn_4"}

_PROBE_CODE = (
    "import importlib.util as u, json, os, sys\n"
    "sys.path.insert(0, os.getcwd())\n"
    "names = " + repr(list(_REQUIRED_MODULES)) + "\n"
    "def chk(n):\n"
    "    try:\n"
    "        return u.find_spec(n) is not None\n"
    "    except Exception:\n"
    "        return False\n"
    "print(json.dumps({n: chk(n) for n in names}))\n"
)


# ---------------------------------------------------------------------------
# Camera rig / transforms.json
# ---------------------------------------------------------------------------

def build_transforms() -> dict:
    """Return the official Pixal3D transforms.json for front/left/back views.

    Matrices follow the Blender/NeRF camera-to-world convention used by the
    upstream training renders: Z-up world, camera looks along its own -Z axis
    with +Y as up. Frame 0 is the canonical front view, frame 1 is the left
    view from -X (our +Z maps to image right), frame 2 is the back view.
    """
    d = _CAMERA_DISTANCE
    frames = [
        {
            "file_path": _VIEW_FILENAMES["front"],
            "name": "front",
            "transform_matrix": [
                [1.0, 0.0, 0.0, 0.0],
                [0.0, 0.0, -1.0, -d],
                [0.0, 1.0, 0.0, 0.0],
                [0.0, 0.0, 0.0, 1.0],
            ],
        },
        {
            "file_path": _VIEW_FILENAMES["left"],
            "name": "left",
            "transform_matrix": [
                [0.0, 0.0, -1.0, -d],
                [-1.0, 0.0, 0.0, 0.0],
                [0.0, 1.0, 0.0, 0.0],
                [0.0, 0.0, 0.0, 1.0],
            ],
        },
        {
            "file_path": _VIEW_FILENAMES["back"],
            "name": "back",
            "transform_matrix": [
                [-1.0, 0.0, 0.0, 0.0],
                [0.0, 0.0, 1.0, d],
                [0.0, 1.0, 0.0, 0.0],
                [0.0, 0.0, 0.0, 1.0],
            ],
        },
    ]
    return {"camera_angle_x": _FOV_RAD, "mesh_scale": 1.0, "frames": frames}


def _matrix_close(a: Any, b: Any, tol: float = 1e-6) -> bool:
    try:
        if not isinstance(a, list) or len(a) != 4:
            return False
        for row_a, row_b in zip(a, b):
            if not isinstance(row_a, list) or len(row_a) != 4:
                return False
            for va, vb in zip(row_a, row_b):
                if not isinstance(va, (int, float)) or isinstance(va, bool):
                    return False
                if abs(float(va) - float(vb)) > tol:
                    return False
        return True
    except (TypeError, ValueError):
        return False


def validate_transforms(meta: Any) -> None:
    """Validate transforms.json against the official multi-view rig contract.

    Raises ValueError on any camera mismatch (including a left view placed on
    the +X side or a mirrored rotation).
    """
    if not isinstance(meta, dict):
        raise ValueError("相机矩阵校验失败")
    try:
        fov = float(meta.get("camera_angle_x"))
        mesh_scale = float(meta.get("mesh_scale"))
    except (TypeError, ValueError):
        raise ValueError("相机矩阵校验失败") from None
    if abs(fov - _FOV_RAD) > 1e-9 or abs(mesh_scale - 1.0) > 1e-9:
        raise ValueError("相机矩阵校验失败")
    frames = meta.get("frames")
    expected = build_transforms()["frames"]
    if not isinstance(frames, list) or len(frames) != len(expected):
        raise ValueError("相机矩阵校验失败")
    for frame, exp in zip(frames, expected):
        if not isinstance(frame, dict):
            raise ValueError("相机矩阵校验失败")
        if frame.get("name") != exp["name"] or frame.get("file_path") != exp["file_path"]:
            raise ValueError("相机矩阵校验失败")
        mat = frame.get("transform_matrix")
        if not _matrix_close(mat, exp["transform_matrix"]):
            raise ValueError("相机矩阵校验失败")
        # Sanity checks independent of the expected table: rigid rotation
        # (det +1, orthonormal) and camera looking at the origin.
        rows = mat[:3]
        cols = [[rows[r][c] for r in range(3)] for c in range(3)]
        for i in range(3):
            for j in range(3):
                dot = sum(cols[i][k] * cols[j][k] for k in range(3))
                target = 1.0 if i == j else 0.0
                if abs(dot - target) > 1e-6:
                    raise ValueError("相机矩阵校验失败")
        det = (
            cols[0][0] * (cols[1][1] * cols[2][2] - cols[1][2] * cols[2][1])
            - cols[1][0] * (cols[0][1] * cols[2][2] - cols[0][2] * cols[2][1])
            + cols[2][0] * (cols[0][1] * cols[1][2] - cols[0][2] * cols[1][1])
        )
        if abs(det - 1.0) > 1e-6:
            raise ValueError("相机矩阵校验失败")
        t = [rows[r][3] for r in range(3)]
        back = cols[2]
        dist = math.sqrt(sum(v * v for v in t))
        if abs(dist - _CAMERA_DISTANCE) > 1e-4:
            raise ValueError("相机矩阵校验失败")
        for r in range(3):
            if abs(t[r] - _CAMERA_DISTANCE * back[r]) > 1e-4:
                raise ValueError("相机矩阵校验失败")


# ---------------------------------------------------------------------------
# View normalization
# ---------------------------------------------------------------------------

def _premultiplied_resize(crop, new_w: int, new_h: int):
    """LANCZOS resize of an RGBA uint8 crop using premultiplied alpha."""
    import numpy as np
    from PIL import Image

    data = crop.astype(np.float32)
    rgb = data[..., :3]
    alpha = data[..., 3] / 255.0
    premul = rgb * alpha[..., None]

    def _resize_plane(plane, size):
        img = Image.fromarray(np.ascontiguousarray(plane, dtype=np.float32))
        return np.asarray(img.resize(size, Image.Resampling.LANCZOS), dtype=np.float32)

    size = (new_w, new_h)
    a_res = np.clip(_resize_plane(data[..., 3], size), 0.0, 255.0)
    out_alpha = np.rint(a_res).astype(np.uint8)
    out = np.zeros((new_h, new_w, 4), dtype=np.uint8)
    out[..., 3] = out_alpha
    if np.any(out_alpha > 0):
        planes = []
        for c in range(3):
            p_res = _resize_plane(premul[..., c], size)
            rgb_out = np.zeros_like(p_res)
            valid = a_res > 0.5
            rgb_out[valid] = np.clip(p_res[valid] * 255.0 / a_res[valid], 0.0, 255.0)
            planes.append(np.rint(rgb_out))
        stack = np.stack(planes, axis=-1)
        stack[out_alpha == 0] = 0.0
        out[..., :3] = np.clip(stack, 0.0, 255.0).astype(np.uint8)
    return out


def prepare_views(views: Mapping[str, Any]) -> dict:
    """Normalize front/left/back RGBA views into equal square canvases.

    All views share one scale factor so the object's largest silhouette extent
    across the three views spans 1/1.1 of the square frame (matching the
    upstream camera rig distance/FOV), are bottom aligned on the ground line
    z = -0.5 and centered horizontally. Orientation is preserved exactly.
    """
    import numpy as np

    if not isinstance(views, Mapping):
        raise ValueError("视图输入无效")
    for key in _VIEW_KEYS:
        if key not in views:
            raise ValueError("缺少视图：" + key)

    infos = {}
    shapes = []
    for key in _VIEW_KEYS:
        arr = views[key]
        if not isinstance(arr, np.ndarray):
            raise ValueError("视图输入无效：" + key)
        if arr.dtype != np.uint8:
            raise ValueError("视图输入无效：" + key)
        if arr.ndim != 3 or arr.shape[2] != 4:
            raise ValueError("视图缺少透明通道：" + key)
        h, w = int(arr.shape[0]), int(arr.shape[1])
        if h < _MIN_SIDE or w < _MIN_SIDE or h > _MAX_SIDE or w > _MAX_SIDE:
            raise ValueError("视图尺寸无效：" + key)
        if h * w > _MAX_INPUT_PIXELS:
            raise ValueError("视图尺寸无效：" + key)
        alpha = arr[..., 3]
        if not np.any(alpha < 128):
            raise ValueError("视图缺少透明背景：" + key)
        mask = alpha >= _ALPHA_MIN
        if not mask.any():
            raise ValueError("视图缺少有效主体：" + key)
        ys, xs = np.where(mask)
        x0, x1 = int(xs.min()), int(xs.max()) + 1
        y0, y1 = int(ys.min()), int(ys.max()) + 1
        bw, bh = x1 - x0, y1 - y0
        if max(bw, bh) < 16:
            raise ValueError("视图主体过小：" + key)
        infos[key] = {
            "arr": arr,
            "h": h,
            "w": w,
            "bbox": (x0, y0, x1, y1),
            "bw": bw,
            "bh": bh,
            "cx": (x0 + x1) / 2.0,
            "bottom": float(y1),
        }
        shapes.append((h, w))

    same_shape = len(set(shapes)) == 1
    frame_w = shapes[0][1]

    max_dim = max(max(info["bw"], info["bh"]) for info in infos.values())
    inner = _CANVAS / _VIEW_PAD
    scale = inner / max_dim
    margin = (_CANVAS - inner) / 2.0
    center = _CANVAS / 2.0
    baseline_dest = _CANVAS - margin

    pad = 2
    out = {}
    for key in _VIEW_KEYS:
        info = infos[key]
        arr = info["arr"]
        h, w = info["h"], info["w"]
        x0, y0, x1, y1 = info["bbox"]
        bw, bh = info["bw"], info["bh"]

        if same_shape:
            raw_offset = (info["cx"] - frame_w / 2.0) * scale
            limit = max(0.0, (inner - bw * scale) / 2.0)
            offset_x = max(-limit, min(limit, raw_offset))
        else:
            offset_x = 0.0

        cx0 = max(0, x0 - pad)
        cy0 = max(0, y0 - pad)
        cx1 = min(w, x1 + pad)
        cy1 = min(h, y1 + pad)
        crop = arr[cy0:cy1, cx0:cx1, :]
        cw, ch = cx1 - cx0, cy1 - cy0
        new_w = max(1, int(round(cw * scale)))
        new_h = max(1, int(round(ch * scale)))
        resized = _premultiplied_resize(crop, new_w, new_h)
        rmask = resized[..., 3] >= _ALPHA_MIN
        if not rmask.any():
            raise ValueError("视图规范化失败：" + key)
        rys, rxs = np.where(rmask)
        rbx0, rbx1 = int(rxs.min()), int(rxs.max()) + 1
        rby0, rby1 = int(rys.min()), int(rys.max()) + 1
        # Align the resized content itself (not the padded crop frame) so the
        # bottom lands exactly on z=-0.5 and the horizontal anchor is exact.
        dest_x0 = int(round(center + offset_x - (rbx0 + rbx1) / 2.0))
        dest_y0 = int(round(baseline_dest - rby1))

        canvas = np.zeros((_CANVAS, _CANVAS, 4), dtype=np.uint8)
        sx0, sy0 = max(0, dest_x0), max(0, dest_y0)
        sx1, sy1 = min(_CANVAS, dest_x0 + new_w), min(_CANVAS, dest_y0 + new_h)
        if sx1 > sx0 and sy1 > sy0:
            canvas[sy0:sy1, sx0:sx1, :] = resized[
                sy0 - dest_y0 : sy1 - dest_y0,
                sx0 - dest_x0 : sx1 - dest_x0,
                :,
            ]
        # Content must stay inside the central 1/1.1 square (small rounding slack).
        amask = canvas[..., 3] >= _ALPHA_MIN
        if not amask.any():
            raise ValueError("视图规范化失败：" + key)
        ys, xs = np.where(amask)
        bx0, bx1 = int(xs.min()), int(xs.max()) + 1
        by0, by1 = int(ys.min()), int(ys.max()) + 1
        # Small LANCZOS ringing extends the >=16 alpha mask a couple of pixels
        # beyond the geometric silhouette; allow that resampling halo.
        if (
            bx0 < margin - 8
            or bx1 > _CANVAS - margin + 8
            or by0 < margin - 8
            or by1 > baseline_dest + 8
        ):
            raise ValueError("视图规范化失败：" + key)
        if abs(by1 - baseline_dest) > 3:
            raise ValueError("视图规范化失败：" + key)
        out[key] = canvas
    return out


def write_view_dataset(views: Mapping[str, Any], view_dir: os.PathLike | str) -> dict:
    """Write normalized PNG views plus transforms.json into view_dir."""
    from PIL import Image

    prepared = prepare_views(views)
    directory = Path(view_dir)
    directory.mkdir(parents=True, exist_ok=True)
    for key in _VIEW_KEYS:
        Image.fromarray(prepared[key]).save(
            directory / _VIEW_FILENAMES[key], format="PNG"
        )
    meta = build_transforms()
    validate_transforms(meta)
    payload = json.dumps(meta, ensure_ascii=False, indent=2)
    (directory / "transforms.json").write_text(payload, encoding="utf-8")
    with open(directory / "transforms.json", "r", encoding="utf-8") as fh:
        validate_transforms(json.load(fh))
    return meta


# ---------------------------------------------------------------------------
# Conservative local preflight (no network, no heavy imports)
# ---------------------------------------------------------------------------

def _is_within(path: str, root: str) -> bool:
    try:
        return os.path.commonpath([path, root]) == root
    except ValueError:
        return False


def _resolve_root():
    raw = os.environ.get("VMAKER_V5_PIXAL3D_ROOT", "").strip()
    if not raw:
        return None, "未配置本机 Pixal3D 源码目录"
    if not os.path.isabs(raw):
        return None, "Pixal3D 源码目录无效"
    try:
        root = os.path.realpath(raw)
    except OSError:
        return None, "Pixal3D 源码目录无效"
    if not os.path.isdir(root):
        return None, "未找到本机 Pixal3D 源码目录"
    script = os.path.realpath(os.path.join(root, "inference_mv.py"))
    if not _is_within(script, root) or not os.path.isfile(script):
        return None, "缺少 Pixal3D 官方多视图推理脚本"
    try:
        size = os.path.getsize(script)
        if size <= 0 or size > 8 * 1024 * 1024:
            return None, "Pixal3D 推理脚本校验失败"
        with open(script, "rb") as fh:
            content = fh.read(4 * 1024 * 1024)
    except OSError:
        return None, "Pixal3D 推理脚本校验失败"
    if b"--views_dir" not in content or b"--output" not in content:
        return None, "Pixal3D 推理脚本校验失败"
    return {"root": root, "script": script}, None


def _resolve_python():
    raw = os.environ.get("VMAKER_V5_PIXAL3D_PYTHON", "").strip()
    if raw:
        if os.path.isabs(raw):
            cand = raw
        else:
            cand = shutil.which(raw)
    else:
        cand = sys.executable or shutil.which("python3") or shutil.which("python")
    if not cand:
        return None, "未找到 Pixal3D Python 解释器"
    # Do not resolve symlinks here: venv interpreters are symlinks to the base
    # interpreter and resolving them would drop the venv site-packages.
    cand = os.path.abspath(cand)
    if not (os.path.isfile(cand) and os.access(cand, os.X_OK)):
        return None, "未找到 Pixal3D Python 解释器"
    return cand, None


def _hf_hub_cache_dir() -> Path:
    for key in ("HF_HUB_CACHE", "HUGGINGFACE_HUB_CACHE"):
        val = os.environ.get(key, "").strip()
        if val:
            return Path(val)
    hf_home = os.environ.get("HF_HOME", "").strip()
    if hf_home:
        return Path(hf_home) / "hub"
    xdg = os.environ.get("XDG_CACHE_HOME", "").strip()
    if xdg:
        return Path(xdg) / "huggingface" / "hub"
    home = os.environ.get("HOME", "").strip() or os.path.expanduser("~")
    return Path(home) / ".cache" / "huggingface" / "hub"


def _torch_hub_dir() -> Path:
    torch_home = os.environ.get("TORCH_HOME", "").strip()
    if torch_home:
        return Path(torch_home) / "hub"
    xdg = os.environ.get("XDG_CACHE_HOME", "").strip()
    if xdg:
        return Path(xdg) / "torch" / "hub"
    home = os.environ.get("HOME", "").strip() or os.path.expanduser("~")
    return Path(home) / ".cache" / "torch" / "hub"


def _snapshot_dirs(cache: Path, repo_dir: str) -> list:
    repo = cache / repo_dir
    snapshots = repo / "snapshots"
    if not snapshots.is_dir():
        return []
    result = []
    seen = set()
    ref_main = repo / "refs" / "main"
    try:
        if ref_main.is_file():
            name = ref_main.read_text(encoding="utf-8").strip()
            if name and os.path.basename(name) == name and (snapshots / name).is_dir():
                result.append(snapshots / name)
                seen.add(name)
    except OSError:
        pass
    try:
        entries = list(snapshots.iterdir())
    except OSError:
        return result
    entries.sort(key=lambda p: p.stat().st_mtime if p.exists() else 0, reverse=True)
    for entry in entries:
        try:
            if entry.is_dir() and entry.name not in seen:
                result.append(entry)
                seen.add(entry.name)
        except OSError:
            continue
    return result


def _has_weight_file(directory: Path, max_entries: int = 400) -> bool:
    suffixes = (".safetensors", ".pt", ".pth", ".bin", ".ckpt")
    count = 0
    try:
        for root, _dirs, files in os.walk(directory, followlinks=False):
            depth = len(Path(root).relative_to(directory).parts)
            if depth > 3:
                continue
            for name in files:
                count += 1
                if count > max_entries:
                    return False
                if name.lower().endswith(suffixes):
                    fp = Path(root) / name
                    try:
                        if fp.is_file() and fp.stat().st_size > 0:
                            return True
                    except OSError:
                        continue
    except OSError:
        return False
    return False


def _valid_prefix_pair(snapshot: Path, prefix: str) -> bool:
    """Upstream pipeline configs name checkpoints as filename prefixes.

    Each prefix resolves to a config `<prefix>.json` and weights
    `<prefix>.safetensors`; both must be present and non-empty.
    """
    for suffix in (".json", ".safetensors"):
        path = snapshot / (prefix + suffix)
        try:
            if not path.is_file() or path.stat().st_size <= 0:
                return False
        except OSError:
            return False
    return True


def _valid_model_entry(snapshot: Path, norm: str) -> bool:
    target = snapshot / norm
    try:
        if target.is_dir():
            return _has_weight_file(target)
        if target.is_file():
            return target.stat().st_size > 0
    except OSError:
        return False
    return _valid_prefix_pair(snapshot, norm)


def _valid_model_snapshot(snapshot: Path) -> bool:
    if not snapshot.is_dir():
        return False
    cfg = snapshot / "pipeline_mv.json"
    if not cfg.is_file():
        return False
    try:
        if cfg.stat().st_size <= 0 or cfg.stat().st_size > 4 * 1024 * 1024:
            return False
        data = json.loads(cfg.read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeDecodeError):
        return False
    if not isinstance(data, dict):
        return False
    args = data.get("args")
    if not isinstance(args, dict):
        return False
    models = args.get("models")
    if not isinstance(models, dict) or not models:
        return False
    for rel in models.values():
        if not isinstance(rel, str) or not rel or os.path.isabs(rel):
            return False
        norm = os.path.normpath(rel)
        if norm in (".", "") or norm.startswith(".." + os.sep) or norm == "..":
            return False
        if not _valid_model_entry(snapshot, norm):
            return False
    return True


def _valid_text_model_snapshot(snapshot: Path) -> bool:
    if not snapshot.is_dir():
        return False
    cfg = snapshot / "config.json"
    if not cfg.is_file():
        return False
    try:
        if cfg.stat().st_size <= 0:
            return False
    except OSError:
        return False
    return _has_weight_file(snapshot)


def _find_model_dir(root: str):
    override = os.environ.get("VMAKER_V5_PIXAL3D_MODEL", "").strip()
    if override:
        try:
            path = Path(override)
            if not path.is_absolute() or not path.is_dir():
                return None
            path = path.resolve()
            return path if _valid_model_snapshot(path) else None
        except OSError:
            return None
    root_path = Path(root)
    if (root_path / "pipeline_mv.json").is_file():
        if _valid_model_snapshot(root_path):
            return root_path
    cache = _hf_hub_cache_dir()
    for snapshot in _snapshot_dirs(cache, _MODEL_REPO_DIR):
        if _valid_model_snapshot(snapshot):
            return snapshot
    return None


def _has_dino_cache() -> bool:
    cache = _hf_hub_cache_dir()
    for snapshot in _snapshot_dirs(cache, _DINO_REPO_DIR):
        if _valid_text_model_snapshot(snapshot):
            return True
    return False


def _has_naf_cache() -> bool:
    hub = _torch_hub_dir()
    repo_ok = False
    for name in ("valeoai_NAF_main", "valeoai_NAF_master"):
        repo = hub / name
        try:
            if (
                (repo / "hubconf.py").is_file()
                and (repo / "src" / "model" / "naf.py").is_file()
            ):
                repo_ok = True
                break
        except OSError:
            continue
    if not repo_ok:
        return False
    ckpt = hub / "checkpoints" / "naf_release.pth"
    try:
        return ckpt.is_file() and ckpt.stat().st_size > 0
    except OSError:
        return False


def _child_env() -> dict:
    """Build a minimal offline environment for the official inference process.

    Only allow-listed runtime variables are inherited; anything that looks
    like a credential is never forwarded. Network egress is forced through an
    unreachable local proxy and HuggingFace/transformers offline flags.
    """
    env = {}
    for key, value in os.environ.items():
        if key not in _ALLOWED_ENV_KEYS:
            continue
        upper = key.upper()
        if any(part in upper for part in _SECRET_NAME_PARTS):
            continue
        env[key] = value
    env["HF_HUB_OFFLINE"] = "1"
    env["TRANSFORMERS_OFFLINE"] = "1"
    env["HF_DATASETS_OFFLINE"] = "1"
    env["HF_HUB_DISABLE_TELEMETRY"] = "1"
    env["DO_NOT_TRACK"] = "1"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["PYTHONUNBUFFERED"] = "1"
    env["GIT_TERMINAL_PROMPT"] = "0"
    attn = os.environ.get("ATTN_BACKEND", "").strip()
    env["ATTN_BACKEND"] = attn if attn in _VALID_ATTN_BACKENDS else "sdpa"
    for key in (
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    ):
        env[key] = "http://127.0.0.1:9"
    env["NO_PROXY"] = ""
    env["no_proxy"] = ""
    return env


def _probe_python(python: str, root: str) -> bool:
    try:
        proc = subprocess.run(
            [python, "-B", "-c", _PROBE_CODE],
            cwd=root,
            env=_child_env(),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=8,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    if proc.returncode != 0:
        return False
    try:
        lines = [line for line in proc.stdout.decode("utf-8", "replace").splitlines() if line.strip()]
        if not lines:
            return False
        payload = json.loads(lines[-1])
    except (ValueError, UnicodeDecodeError):
        return False
    if not isinstance(payload, dict):
        return False
    return all(bool(payload.get(name)) for name in _REQUIRED_MODULES)


def _preflight() -> dict:
    try:
        root_info, err = _resolve_root()
        if err:
            return {"available": False, "reason": err}
        python, err = _resolve_python()
        if err:
            return {"available": False, "reason": err}
        model_dir = _find_model_dir(root_info["root"])
        if model_dir is None:
            return {"available": False, "reason": "缺少本地缓存的多视图模型权重"}
        if not _has_dino_cache():
            return {"available": False, "reason": "缺少本地缓存的 DINOv3 权重"}
        if not _has_naf_cache():
            return {"available": False, "reason": "缺少本地缓存的 NAF 权重"}
        if not _probe_python(python, root_info["root"]):
            return {"available": False, "reason": "Pixal3D Python 环境缺少必要依赖"}
        return {
            "available": True,
            "_root": root_info["root"],
            "_script": root_info["script"],
            "_python": python,
            "_model_dir": str(model_dir),
        }
    except Exception:
        return {"available": False, "reason": "Pixal3D 本地预检失败"}


def status() -> dict:
    """Conservative local preflight; never imports torch, never uses network."""
    result = _preflight()
    if result.get("available"):
        return {"available": True}
    reason = result.get("reason") or "Pixal3D 本机环境未就绪"
    return {"available": False, "reason": str(reason)}


# ---------------------------------------------------------------------------
# Inference subprocess
# ---------------------------------------------------------------------------

def _is_cancelled(cancel: Any) -> bool:
    if cancel is None:
        return False
    try:
        if hasattr(cancel, "is_set"):
            return bool(cancel.is_set())
        if callable(cancel):
            return bool(cancel())
        return bool(cancel)
    except Exception:
        return False


def _pid_alive(pid: int) -> bool:
    if pid <= 1 or pid == os.getpid():
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    try:
        with open(f"/proc/{pid}/stat", "rb") as fh:
            data = fh.read(4096)
        rparen = data.rfind(b")")
        if rparen >= 0 and data[rparen + 2 : rparen + 3] == b"Z":
            return False
    except OSError:
        pass
    return True


def _collect_descendants(roots) -> list:
    """Collect descendant PIDs of roots from /proc without touching the group."""
    children: dict = {}
    try:
        entries = os.listdir("/proc")
    except OSError:
        return []
    for entry in entries:
        if not entry.isdigit():
            continue
        pid = int(entry)
        try:
            with open(f"/proc/{pid}/stat", "rb") as fh:
                data = fh.read(4096)
        except OSError:
            continue
        rparen = data.rfind(b")")
        if rparen < 0:
            continue
        fields = data[rparen + 2 :].split()
        if len(fields) < 2:
            continue
        try:
            ppid = int(fields[1])
        except ValueError:
            continue
        children.setdefault(ppid, []).append(pid)
    self_pid = os.getpid()
    result = []
    seen = set(roots)
    seen.add(self_pid)
    stack = [root for root in seen if root > 1 and root != self_pid]
    while stack:
        parent = stack.pop()
        for child in children.get(parent, ()):
            if child in seen or child <= 1 or child == self_pid:
                continue
            seen.add(child)
            result.append(child)
            stack.append(child)
    return result


def _signal_pid(pid: int, sig: int) -> None:
    if pid <= 1 or pid == os.getpid():
        return
    try:
        os.kill(pid, sig)
    except OSError:
        pass


def _terminate_process(proc: subprocess.Popen) -> None:
    """Terminate this child and its descendants only.

    The inference child inherits our process group so an outer killpg from the
    Node host reaches the whole tree. Local cancellation must therefore never
    signal our own group: we target the child PID tree explicitly and leave
    sibling processes in the shared group untouched.
    """
    tracked = set(_collect_descendants([proc.pid]))
    if proc.poll() is None:
        try:
            proc.terminate()
        except OSError:
            pass
    for pid in tracked:
        _signal_pid(pid, signal.SIGTERM)
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        tracked.update(_collect_descendants([proc.pid, *tracked]))
        alive = [pid for pid in tracked if _pid_alive(pid)]
        if proc.poll() is not None and not alive:
            return
        time.sleep(0.05)
    tracked.update(_collect_descendants([proc.pid, *tracked]))
    if proc.poll() is None:
        try:
            proc.kill()
        except OSError:
            pass
    for pid in tracked:
        _signal_pid(pid, signal.SIGKILL)
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass


def _wait_process(proc: subprocess.Popen, cancel: Any) -> None:
    while True:
        try:
            proc.wait(timeout=0.2)
            return
        except subprocess.TimeoutExpired:
            if _is_cancelled(cancel):
                raise RuntimeError("Pixal3D 多视图重建已取消") from None


def _validate_glb(path: Path) -> None:
    try:
        st = os.stat(path, follow_symlinks=False)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError("not regular")
        size = st.st_size
        if size < 20 or size > 2 * 1024 * 1024 * 1024:
            raise ValueError("size")
        with open(path, "rb") as fh:
            header = fh.read(12)
            if len(header) != 12:
                raise ValueError("header")
            magic, version, length = struct.unpack("<4sII", header)
            if magic != b"glTF" or version != 2 or length != size:
                raise ValueError("glb")
            chunk_header = fh.read(8)
            if len(chunk_header) != 8:
                raise ValueError("chunk")
            chunk_len, chunk_type = struct.unpack("<II", chunk_header)
            if chunk_type != 0x4E4F534A or chunk_len <= 0 or chunk_len > 64 * 1024 * 1024:
                raise ValueError("json")
            if 12 + 8 + chunk_len > size:
                raise ValueError("json length")
            doc = json.loads(fh.read(chunk_len).decode("utf-8"))
            if not isinstance(doc, dict):
                raise ValueError("json doc")
            meshes = doc.get("meshes")
            if not isinstance(meshes, list) or not meshes:
                raise ValueError("meshes")
            if not any(
                isinstance(mesh, dict)
                and isinstance(mesh.get("primitives"), list)
                and mesh["primitives"]
                for mesh in meshes
            ):
                raise ValueError("primitives")
    except (OSError, ValueError, struct.error, UnicodeDecodeError):
        raise RuntimeError("Pixal3D 输出网格无效") from None


def reconstruct(
    views: Mapping[str, Any],
    detail: str,
    output: os.PathLike | str,
    *,
    cancel: Any = None,
) -> None:
    """Run official Pixal3D multi-view inference into output GLB (PBR kept).

    views: dict with 'front', 'left', 'back' RGBA uint8 numpy arrays using the
    vmaker convention described in the module docstring.
    detail: one of low/medium/high/ultra (resolution 1024 for low/medium and
    1536 for high/ultra, always low-VRAM mode).
    output: pathlib.Path for the resulting GLB; written atomically.
    cancel: optional threading.Event-like object or callable; the subprocess
    group is terminated when set.
    """
    if not isinstance(detail, str) or detail not in _DETAIL_RESOLUTION:
        raise ValueError("不支持的细节档位")
    resolution = _DETAIL_RESOLUTION[detail]
    try:
        out_path = Path(os.path.abspath(os.fspath(output)))
    except (TypeError, ValueError):
        raise ValueError("输出路径无效") from None
    if out_path.exists() and out_path.is_dir():
        raise ValueError("输出路径无效")
    if _is_cancelled(cancel):
        raise RuntimeError("Pixal3D 多视图重建已取消")

    preflight = _preflight()
    if not preflight.get("available"):
        reason = preflight.get("reason") or "环境未就绪"
        raise RuntimeError("Pixal3D 多视图后端不可用：" + str(reason))

    try:
        out_path.parent.mkdir(parents=True, exist_ok=True)
    except OSError:
        raise RuntimeError("Pixal3D 输出路径不可写") from None
    base_tmp = os.environ.get("TMPDIR", "").strip()
    tmp_parent = base_tmp if base_tmp and os.path.isdir(base_tmp) else None
    try:
        temp_dir_ctx = tempfile.TemporaryDirectory(prefix="vmaker-pixal-", dir=tmp_parent)
    except OSError:
        raise RuntimeError("Pixal3D 临时目录不可用") from None

    with temp_dir_ctx as workdir_str:
        workdir = Path(workdir_str)
        views_dir = workdir / "views"
        try:
            views_dir.mkdir()
            write_view_dataset(views, views_dir)
        except ValueError:
            raise
        except OSError:
            raise RuntimeError("Pixal3D 视图准备失败") from None
        if _is_cancelled(cancel):
            raise RuntimeError("Pixal3D 多视图重建已取消")

        try:
            fd, tmp_out_str = tempfile.mkstemp(
                prefix=".pixal-", suffix=".part.glb", dir=str(out_path.parent)
            )
            os.close(fd)
        except OSError:
            raise RuntimeError("Pixal3D 输出路径不可写") from None
        tmp_out = Path(tmp_out_str)
        try:
            cmd = [
                preflight["_python"],
                "-B",
                "-u",
                preflight["_script"],
                "--views_dir",
                str(views_dir),
                "--output",
                str(tmp_out),
                "--num_views",
                "3",
                "--seed",
                "42",
                "--low_vram",
                "--resolution",
                str(resolution),
                "--model_path",
                preflight["_model_dir"],
            ]
            log_path = workdir / "inference.log"
            try:
                with open(log_path, "wb") as log_fh:
                    try:
                        proc = subprocess.Popen(
                            cmd,
                            cwd=str(workdir),
                            env=_child_env(),
                            stdin=subprocess.DEVNULL,
                            stdout=log_fh,
                            stderr=log_fh,
                            # Inherit the outer process group so the host's
                            # killpg(-child.pid) also reaches this inference
                            # process and any descendants it spawns.
                            close_fds=True,
                        )
                    except OSError:
                        raise RuntimeError("Pixal3D 多视图重建启动失败") from None
                    try:
                        _wait_process(proc, cancel)
                    except BaseException:
                        _terminate_process(proc)
                        raise
            except OSError:
                raise RuntimeError("Pixal3D 多视图重建启动失败") from None
            if proc.returncode != 0:
                raise RuntimeError("Pixal3D 多视图重建失败")
            _validate_glb(tmp_out)
            try:
                os.replace(tmp_out, out_path)
            except OSError:
                raise RuntimeError("Pixal3D 输出写入失败") from None
        finally:
            try:
                tmp_out.unlink()
            except OSError:
                pass
    return None
