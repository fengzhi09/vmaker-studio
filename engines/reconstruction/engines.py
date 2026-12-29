"""Engine status checks and runners (visual-hull, Hunyuan3D-2mv, Pixal3D)."""
from __future__ import annotations

import gc
import importlib.util
import os
import pathlib
import sys
from typing import Dict, List

from recon_common import HUNYUAN_PROFILES, MAX_MODEL_BYTES, ReconError

HUNYUAN_SUBDIR = "hunyuan3d-dit-v2-mv"
HUNYUAN_CONFIG_NAME = "config.yaml"
HUNYUAN_WEIGHTS_NAME = "model.fp16.safetensors"
HUNYUAN_MIN_WEIGHT_BYTES = 16_000_000
HUNYUAN_TEXTURE_SIZES = {"low": 384, "medium": 512, "high": 768, "ultra": 1024}


def _dedupe(items: List[str]) -> List[str]:
    out: List[str] = []
    for item in items:
        if item and item not in out:
            out.append(item)
    return out


def _safe_reason(reason, fallback: str) -> str:
    if not isinstance(reason, str):
        return fallback
    text = " ".join(reason.split())
    if not text or len(text) > 100:
        return fallback
    if any(ch in text for ch in ("/", "\\", ":", "\n", "\r", "\x00")):
        return fallback
    return text


def _module_present(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except Exception:
        return False


def _gpu_device_present() -> bool:
    try:
        for entry in os.listdir("/dev"):
            if entry.startswith("nvidia") and entry[6:].isdigit():
                return True
    except OSError:
        return False
    return False


def _check_hunyuan_files() -> str:
    root = os.environ.get("VMAKER_V5_HY3D_MODEL", "").strip()
    if not root:
        raise ReconError("未配置 VMAKER_V5_HY3D_MODEL 本地权重目录。")
    if not os.path.isdir(root):
        raise ReconError("本地 Hunyuan3D-2mv 权重根目录不存在。")
    sub = os.path.join(root, HUNYUAN_SUBDIR)
    if not os.path.isdir(sub):
        raise ReconError("本地权重目录缺少 hunyuan3d-dit-v2-mv 子目录。")
    config_path = os.path.join(sub, HUNYUAN_CONFIG_NAME)
    if not os.path.isfile(config_path):
        raise ReconError("本地 Hunyuan3D-2mv 权重缺少 config.yaml。")
    try:
        with open(config_path, "r", encoding="utf-8") as handle:
            config_text = handle.read(1024 * 1024)
    except (OSError, UnicodeDecodeError):
        raise ReconError("本地 Hunyuan3D-2mv 权重配置无法读取。") from None
    if not config_text.strip() or ":" not in config_text:
        raise ReconError("本地 Hunyuan3D-2mv 权重配置无效。")
    weights_path = os.path.join(sub, HUNYUAN_WEIGHTS_NAME)
    if not os.path.isfile(weights_path):
        raise ReconError("本地 Hunyuan3D-2mv 权重缺少 model.fp16.safetensors。")
    try:
        weight_size = os.path.getsize(weights_path)
    except OSError:
        raise ReconError("本地 Hunyuan3D-2mv 安全权重无法读取。") from None
    if weight_size < HUNYUAN_MIN_WEIGHT_BYTES:
        raise ReconError("本地 Hunyuan3D-2mv 安全权重文件不完整。")
    return root


def hunyuan_status() -> dict:
    if not _module_present("hy3dgen"):
        return {"available": False, "reason": "未安装本地 hy3dgen 推理库。"}
    if not _module_present("torch"):
        return {"available": False, "reason": "未安装 PyTorch。"}
    if not _module_present("PIL"):
        return {"available": False, "reason": "未安装 Pillow。"}
    if not _gpu_device_present():
        return {"available": False, "reason": "未检测到可用 NVIDIA GPU 设备。"}
    try:
        _check_hunyuan_files()
    except ReconError as exc:
        return {"available": False, "reason": exc.message}
    return {"available": True}


def visual_hull_status() -> dict:
    for module in ("numpy", "scipy", "cv2"):
        if not _module_present(module):
            return {"available": False, "reason": "缺少 OpenCV、NumPy 或 SciPy 依赖。"}
    return {"available": True}


def _import_pixal():
    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    import pixal  # type: ignore
    return pixal


def pixal_status() -> dict:
    try:
        pixal = _import_pixal()
    except Exception:
        return {"available": False, "reason": "Pixal3D 后端模块不可用。"}
    try:
        raw = pixal.status()
    except Exception:
        return {"available": False, "reason": "Pixal3D 后端状态检查失败。"}
    if not isinstance(raw, dict) or raw.get("available") is not True:
        reason = _safe_reason(raw.get("reason") if isinstance(raw, dict) else None,
                              "Pixal3D 本机依赖或权重不可用。")
        return {"available": False, "reason": reason}
    return {"available": True}


def build_status() -> dict:
    return {
        "engines": {
            "pixal3d-mv": pixal_status(),
            "hunyuan3d-2mv": hunyuan_status(),
            "visual-hull": visual_hull_status(),
        }
    }


def run_visual_hull(views, detail: str, height_m: float, output_path: str) -> dict:
    from mesh_io import atomic_write_bytes
    from visual_hull import reconstruct_visual_hull
    glb, result, _warnings = reconstruct_visual_hull(views, detail, height_m)
    atomic_write_bytes(output_path, glb)
    return result


def run_hunyuan(views, detail: str, height_m: float, output_path: str) -> dict:
    import numpy as np

    root = _check_hunyuan_files()
    for key, value in (
        ("HF_HUB_OFFLINE", "1"),
        ("TRANSFORMERS_OFFLINE", "1"),
        ("HF_DATASETS_OFFLINE", "1"),
        ("DIFFUSERS_OFFLINE", "1"),
        ("HF_HUB_DISABLE_TELEMETRY", "1"),
    ):
        os.environ[key] = value
    try:
        import torch
    except Exception:
        raise ReconError("未安装 PyTorch，无法使用 Hunyuan3D-2mv。") from None
    try:
        if not bool(torch.cuda.is_available()):
            raise ReconError("未检测到可用 CUDA GPU，Hunyuan3D-2mv 无法运行。")
    except ReconError:
        raise
    except Exception:
        raise ReconError("CUDA GPU 状态检查失败。") from None
    try:
        from hy3dgen.shapegen import Hunyuan3DDiTFlowMatchingPipeline
    except Exception:
        raise ReconError("未安装本地 hy3dgen 推理库，无法使用 Hunyuan3D-2mv。") from None
    try:
        from PIL import Image
    except Exception:
        raise ReconError("未安装 Pillow，无法准备透明背景视图。") from None

    from views import aligned_rgba
    images = {
        key: Image.fromarray(aligned_rgba(views[key], size=512, fill=0.74), mode="RGBA")
        for key in ("front", "left", "back")
    }
    profile = HUNYUAN_PROFILES[detail]
    pipeline = None
    result = None
    try:
        pipeline = Hunyuan3DDiTFlowMatchingPipeline.from_pretrained(
            root, subfolder=HUNYUAN_SUBDIR, variant="fp16", use_safetensors=True)
        result = pipeline(
            image=images,
            num_inference_steps=profile["steps"],
            octree_resolution=profile["octree"],
            generator=torch.manual_seed(12345),
            output_type="trimesh",
        )
    except ReconError:
        raise
    except Exception:
        print("hunyuan3d-2mv inference failed", file=sys.stderr)
        raise ReconError("Hunyuan3D-2mv 本机推理失败。") from None
    finally:
        if pipeline is not None:
            try:
                del pipeline
            except Exception:
                pass
        gc.collect()
    mesh = result[0] if isinstance(result, (list, tuple)) and len(result) > 0 else result
    if mesh is None or not hasattr(mesh, "vertices") or not hasattr(mesh, "faces"):
        raise ReconError("Hunyuan3D-2mv 返回网格无效。")
    try:
        verts = np.asarray(mesh.vertices, dtype=np.float64)
        faces = np.asarray(mesh.faces, dtype=np.int64)
    except Exception:
        raise ReconError("Hunyuan3D-2mv 返回网格无法解析。") from None
    del mesh, result
    gc.collect()

    from external import canonicalize_mesh, external_warnings
    from mesh_io import atomic_write_bytes, build_textured_glb
    warnings = list(views.warnings)
    can = canonicalize_mesh(views, verts, faces, height_m)
    warnings.extend(can["warnings"])
    warnings.append("Hunyuan3D-2mv 颜色由输入三视图投影生成近似贴图。")
    warnings.extend(external_warnings(warnings, can["iou"]))
    glb = build_textured_glb(
        can["verts"], can["faces"], views, HUNYUAN_TEXTURE_SIZES[detail], height_m=height_m)
    atomic_write_bytes(output_path, glb)
    return {
        "engine": "hunyuan3d-2mv",
        "triangles": int(len(can["faces"])),
        "iou": can["iou"],
        "warnings": _dedupe(warnings),
    }


def _view_rgba(views) -> Dict[str, "object"]:
    import numpy as np
    out = {}
    for key in ("front", "left", "back"):
        view = views[key]
        alpha = view.mask.astype(np.uint8) * 255
        out[key] = np.ascontiguousarray(np.dstack([view.rgb, alpha]).astype(np.uint8))
    return out


def run_pixal(views, detail: str, height_m: float, output_path: str) -> dict:
    status = pixal_status()
    if not status.get("available"):
        reason = status.get("reason") or "Pixal3D 本机依赖或权重不可用。"
        raise ReconError(f"Pixal3D 不可用：{reason}")
    try:
        pixal = _import_pixal()
        reconstruct = pixal.reconstruct
        if not callable(reconstruct):
            raise TypeError
    except Exception:
        raise ReconError("Pixal3D 后端接口不可用。") from None

    if os.path.exists(output_path):
        try:
            os.unlink(output_path)
        except OSError:
            raise ReconError("输出路径无法写入。") from None
    try:
        reconstruct(_view_rgba(views), detail, pathlib.Path(output_path))
    except ReconError:
        if os.path.exists(output_path):
            try:
                os.unlink(output_path)
            except OSError:
                pass
        raise
    except Exception:
        if os.path.exists(output_path):
            try:
                os.unlink(output_path)
            except OSError:
                pass
        print("pixal3d reconstruction failed", file=sys.stderr)
        raise ReconError("Pixal3D 本机推理失败。") from None
    if not os.path.isfile(output_path):
        raise ReconError("Pixal3D 未输出模型文件。")
    try:
        size = os.path.getsize(output_path)
    except OSError:
        raise ReconError("Pixal3D 输出模型无法读取。") from None
    if size <= 0 or size > MAX_MODEL_BYTES:
        raise ReconError("Pixal3D 输出模型大小无效。")
    try:
        with open(output_path, "rb") as handle:
            data = handle.read()
    except OSError:
        raise ReconError("Pixal3D 输出模型无法读取。") from None

    from external import canonicalize_mesh, external_warnings
    from mesh_io import atomic_write_bytes, extract_world_mesh, wrap_scene_with_matrix
    try:
        _doc, _bin, verts, faces = extract_world_mesh(data)
        can = canonicalize_mesh(views, verts, faces, height_m, preserve_geometry=True)
        packed = wrap_scene_with_matrix(data, can["matrix"])
        atomic_write_bytes(output_path, packed)
    except Exception as exc:
        if os.path.exists(output_path):
            try:
                os.unlink(output_path)
            except OSError:
                pass
        if isinstance(exc, ReconError):
            raise
        raise ReconError("Pixal3D 输出模型处理失败。") from None
    warnings = list(views.warnings)
    warnings.append("已保留 Pixal3D 输出的 PBR 材质与贴图，仅做统一朝向、尺度与落地对齐。")
    warnings.extend(can["warnings"])
    warnings.extend(external_warnings(warnings, can["iou"]))
    return {
        "engine": "pixal3d-mv",
        "triangles": int(len(faces)),
        "iou": can["iou"],
        "warnings": _dedupe(warnings),
    }
