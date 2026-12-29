"""Read-only industrial product audit measurements for VMaker.

The script compares one isolated structure design sheet with one isolated GLB.
It prints only IndustrialAuditMeasurements JSON on success and {"error": ...}
on failure. Result assembly and schema validation stay on the server.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
from types import SimpleNamespace
from typing import Any, Dict, List, Optional, Tuple

import numpy as np

ENGINE_DIR = os.path.dirname(os.path.abspath(__file__))
if ENGINE_DIR not in sys.path:
    sys.path.insert(0, ENGINE_DIR)

from mesh_io import extract_world_mesh  # noqa: E402
from recon_common import MAX_MODEL_BYTES, ReconError  # noqa: E402
from sheet_consistency import validate_sheet_evidence  # noqa: E402
from views import load_views, mesh_silhouette_iou  # noqa: E402

ROLE_ROTOR = "__role_rotor"
CHUNK_FACES = 32768
ROTOR_VERTEX_CHUNK = 4096
ROTOR_COUNT_LIMIT = 120
WARNING_LIMIT = 64
WARNING_CHARS = 500
SUBJECT_PIXEL_LIMIT = 18_000_000
TRIANGLE_LIMIT = 2_000_000
SIZE_LIMIT_M = 1000.0

_ANGLE_RAD = np.deg2rad(np.arange(360, dtype=np.float64))
_ANGLE_COS = np.cos(_ANGLE_RAD)
_ANGLE_SIN = np.sin(_ANGLE_RAD)

WARN_SCOPE = "复核仅对照输入结构设计稿与实际模型几何，不代表制造合格，仍需人工复核。"
WARN_VIEW_LIMIT = (
    "IoU 仅基于正面、左侧、背面正交剪影回投，未覆盖右侧、底面与遮挡内部；"
    "不能凭面数、IoU 或转子间距授予验收通过。"
)
WARN_ROTOR_SCOPE = (
    "旋转件间距按 0-359 度逐度绕局部 +Y 轴原地旋转测得，仅描述与模型静止姿态整机最低平面"
    "（含轮胎与刷丝）的间隙，不推断转向。"
)


def _sanitize_text(value: Any, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    cleaned = "".join(
        " " if (ord(ch) < 32 or 127 <= ord(ch) < 160 or 0xD800 <= ord(ch) <= 0xDFFF) else ch
        for ch in value
    )
    cleaned = cleaned.strip()
    if len(cleaned) > limit:
        cleaned = cleaned[:limit]
    return cleaned


def _sanitize_warnings(items: List[str]) -> List[str]:
    out: List[str] = []
    seen = set()
    for item in items:
        text = _sanitize_text(item, WARNING_CHARS)
        if not text or text in seen:
            continue
        seen.add(text)
        out.append(text)
        if len(out) >= WARNING_LIMIT:
            break
    return out


def _read_model_bytes(path: str) -> bytes:
    if not path:
        raise ReconError("模型路径为空。")
    try:
        if os.path.islink(path):
            raise ReconError("模型文件不能是符号链接。")
        st = os.stat(path)
    except ReconError:
        raise
    except OSError:
        raise ReconError("模型文件不存在或无法读取。") from None
    if not os.path.isfile(path) or st.st_size <= 0:
        raise ReconError("模型不是有效 GLB 文件。")
    if st.st_size > MAX_MODEL_BYTES:
        raise ReconError("模型文件超过大小上限。")
    try:
        with open(path, "rb") as handle:
            data = handle.read(MAX_MODEL_BYTES + 1)
    except OSError:
        raise ReconError("模型文件读取失败。") from None
    if len(data) <= 0 or len(data) > MAX_MODEL_BYTES:
        raise ReconError("模型文件超过大小上限。")
    return data


def _check_sheet_path(path: str) -> None:
    if not path:
        raise ReconError("结构设计稿路径为空。")
    try:
        if os.path.islink(path):
            raise ReconError("结构设计稿不能是符号链接。")
    except OSError:
        raise ReconError("结构设计稿文件不存在或无法读取。") from None


def _clean_rotor_name(raw_name: str, index: int) -> str:
    name = raw_name.split(ROLE_ROTOR)[0].strip()
    if not name:
        name = raw_name.strip()
    if not name:
        name = f"旋转件 {index + 1}"
    if len(name) > 160:
        name = name[:160]
    return name


def _collect_primitive(
    rotors: Dict[int, Dict[str, Any]],
    order: List[int],
    node_name: str,
    _world: np.ndarray,
    vertex_start: int,
    vertex_count: int,
    face_start: int,
    face_count: int,
    lineage: Tuple[Tuple[int, str, np.ndarray], ...],
) -> None:
    marker = None
    for node_idx, ancestor_name, ancestor_world in reversed(lineage):
        if ROLE_ROTOR in ancestor_name:
            marker = (node_idx, ancestor_name, ancestor_world)
            break
    if marker is None:
        return
    node_idx, raw_name, rotor_world = marker
    entry = rotors.get(node_idx)
    if entry is None:
        entry = {
            "raw_name": raw_name,
            "world": rotor_world,
            "vertex_ranges": [],
            "face_ranges": [],
        }
        rotors[node_idx] = entry
        order.append(node_idx)
    if vertex_count > 0:
        entry["vertex_ranges"].append((vertex_start, vertex_start + vertex_count))
    if face_count > 0:
        entry["face_ranges"].append((face_start, face_start + face_count))


def _measure_rotor(
    points: np.ndarray,
    pivot: np.ndarray,
    axis: np.ndarray,
    floor_y: float,
) -> Optional[Tuple[float, float]]:
    r = points - pivot[None, :]
    dot = r @ axis
    a = r[:, 1] - axis[1] * dot
    b = axis[2] * r[:, 0] - axis[0] * r[:, 2]
    base = pivot[1] + axis[1] * dot
    angle_min = np.full(360, np.inf, dtype=np.float64)
    for start in range(0, len(points), ROTOR_VERTEX_CHUNK):
        end = min(len(points), start + ROTOR_VERTEX_CHUNK)
        y = (
            base[start:end, None]
            + a[start:end, None] * _ANGLE_COS[None, :]
            + b[start:end, None] * _ANGLE_SIN[None, :]
        )
        np.minimum(angle_min, y.min(axis=0), out=angle_min)
    if not np.isfinite(angle_min).all():
        return None
    low = (float(angle_min.min()) - floor_y) * 1000.0
    high = (float(angle_min.max()) - floor_y) * 1000.0
    if not (math.isfinite(low) and math.isfinite(high)):
        return None
    if low > high:
        low, high = high, low
    return round(low, 4), round(high, 4)


def run_audit(sheet_path: str, model_path: str) -> Dict[str, Any]:
    _check_sheet_path(sheet_path)
    model_bytes = _read_model_bytes(model_path)
    try:
        views = load_views(
            SimpleNamespace(sheet=sheet_path, front=None, left=None, back=None),
            require_structure=True,
        )
    except ReconError:
        raise
    warnings: List[str] = list(views.warnings)
    validate_sheet_evidence(views, warnings)

    front_mask = views["front"].mask
    subject_pixels = int(np.count_nonzero(front_mask))
    if subject_pixels <= 0 or subject_pixels > SUBJECT_PIXEL_LIMIT:
        raise ReconError("结构设计稿正面主体像素数无效。")

    rotors: Dict[int, Dict[str, Any]] = {}
    rotor_order: List[int] = []

    def sink(node_name, world, vertex_start, vertex_count, face_start, face_count, lineage):
        _collect_primitive(
            rotors, rotor_order, node_name, world,
            vertex_start, vertex_count, face_start, face_count, lineage,
        )

    doc, bin_chunk, verts, faces = extract_world_mesh(model_bytes, primitive_sink=sink)
    del model_bytes, doc, bin_chunk

    face_total = int(len(faces))
    if face_total <= 0 or face_total > TRIANGLE_LIMIT:
        raise ReconError("模型面数超出复核范围。")

    degenerate = np.zeros(face_total, dtype=bool)
    min_corner = np.full(3, np.inf, dtype=np.float64)
    max_corner = np.full(3, -np.inf, dtype=np.float64)
    for start in range(0, face_total, CHUNK_FACES):
        end = min(face_total, start + CHUNK_FACES)
        chunk = faces[start:end]
        p0 = verts[chunk[:, 0]]
        p1 = verts[chunk[:, 1]]
        p2 = verts[chunk[:, 2]]
        edge1 = p1 - p0
        edge2 = p2 - p0
        cross = np.cross(edge1, edge2)
        cross_sq = np.einsum("ij,ij->i", cross, cross)
        len_sq = (
            np.einsum("ij,ij->i", edge1, edge1)
            * np.einsum("ij,ij->i", edge2, edge2)
        )
        deg = cross_sq <= 1e-24 * len_sq
        degenerate[start:end] = deg
        valid = ~deg
        if valid.any():
            valid_faces = chunk[valid]
            points = verts[valid_faces].reshape(-1, 3)
            chunk_min = points.min(axis=0)
            chunk_max = points.max(axis=0)
            np.minimum(min_corner, chunk_min, out=min_corner)
            np.maximum(max_corner, chunk_max, out=max_corner)

    valid_mask = ~degenerate
    valid_triangles = int(np.count_nonzero(valid_mask))
    degenerate_triangles = int(face_total - valid_triangles)
    if valid_triangles <= 0:
        raise ReconError("模型没有有效三角面。")
    if not (np.isfinite(min_corner).all() and np.isfinite(max_corner).all()):
        raise ReconError("模型外形尺寸无效。")
    size = max_corner - min_corner
    if not np.isfinite(size).all() or np.any(size <= 0):
        raise ReconError("模型外形尺寸无效。")
    if np.any(size > SIZE_LIMIT_M):
        raise ReconError("模型外形尺寸超出复核范围。")
    height = float(size[1])
    origin = np.array([
        (float(min_corner[0]) + float(max_corner[0])) * 0.5,
        float(min_corner[1]),
        (float(min_corner[2]) + float(max_corner[2])) * 0.5,
    ], dtype=np.float64)
    verts_norm = (verts - origin[None, :]) / height
    valid_faces = faces[valid_mask].astype(np.int32)
    iou_raw = mesh_silhouette_iou(views, verts_norm, valid_faces, cap=512)
    iou = {
        key: float(iou_raw[key])
        for key in ("front", "left", "back")
    }
    del verts_norm, valid_faces

    warnings.append(WARN_SCOPE)
    warnings.append(WARN_VIEW_LIMIT)
    if min(iou.values()) < 0.5:
        warnings.append("部分视角的模型剪影与设计稿轮廓 IoU 偏低，请人工检查模型朝向、比例与外形。")

    rotor_results: List[Dict[str, Any]] = []
    if rotor_order:
        warnings.append(WARN_ROTOR_SCOPE)
        floor_y = float(min_corner[1])
        skipped_for_limit = False
        for index, key in enumerate(rotor_order):
            if index >= ROTOR_COUNT_LIMIT:
                if not skipped_for_limit:
                    warnings.append("旋转件数量超过 120，仅评估前 120 个。")
                    skipped_for_limit = True
                break
            entry = rotors[key]
            name = _clean_rotor_name(entry["raw_name"], index)
            world = np.asarray(entry["world"], dtype=np.float64)
            axis_col = world[:3, 1]
            pivot = world[:3, 3]
            norm = float(np.linalg.norm(axis_col))
            if (
                not np.isfinite(axis_col).all()
                or not np.isfinite(pivot).all()
                or not math.isfinite(norm)
                or norm <= 1e-9
            ):
                warnings.append(f"旋转件「{name}」的旋转轴无效，未评估间距。")
                continue
            axis = axis_col / norm
            if not np.isfinite(axis).all():
                warnings.append(f"旋转件「{name}」的旋转轴无效，未评估间距。")
                continue
            parts: List[np.ndarray] = []
            for start, end in entry["face_ranges"]:
                lo = max(0, min(face_total, int(start)))
                hi = max(0, min(face_total, int(end)))
                if hi <= lo:
                    continue
                local_valid = valid_mask[lo:hi]
                if local_valid.any():
                    parts.append(faces[lo:hi][local_valid])
            if not parts:
                warnings.append(f"旋转件「{name}」缺少有效三角面，未评估间距。")
                continue
            rotor_faces = np.concatenate(parts, axis=0)
            vertex_ids = np.unique(rotor_faces.reshape(-1))
            if len(vertex_ids) == 0:
                warnings.append(f"旋转件「{name}」缺少有效三角面，未评估间距。")
                continue
            points = verts[vertex_ids]
            measured = _measure_rotor(points, pivot, axis, floor_y)
            if measured is None:
                warnings.append(f"旋转件「{name}」间距量测无效，未评估间距。")
                continue
            min_gap, max_gap = measured
            axis_out = [
                max(-1.0, min(1.0, round(float(axis[i]), 6)))
                for i in range(3)
            ]
            rotor_results.append({
                "name": name,
                "axis": axis_out,
                "minGapMm": min_gap,
                "maxGapMm": max_gap,
            })

    warnings = _sanitize_warnings(warnings)
    return {
        "subjectPixels": subject_pixels,
        "validTriangles": valid_triangles,
        "degenerateTriangles": degenerate_triangles,
        "sizeM": [round(float(size[i]), 6) for i in range(3)],
        "iou": {
            "front": round(iou["front"], 4),
            "left": round(iou["left"], 4),
            "back": round(iou["back"], 4),
        },
        "rotors": rotor_results,
        "warnings": warnings,
    }


def _parse_args(argv: Optional[List[str]]) -> Tuple[str, str]:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--sheet")
    parser.add_argument("--model")
    try:
        ns, extra = parser.parse_known_args(argv)
    except SystemExit:
        raise ReconError("参数无效，仅接受 --sheet 与 --model。") from None
    if extra or not ns.sheet or not ns.model:
        raise ReconError("参数无效，仅接受 --sheet 与 --model。")
    return ns.sheet, ns.model


def main(argv: Optional[List[str]] = None) -> int:
    try:
        sheet_path, model_path = _parse_args(argv)
        result = run_audit(sheet_path, model_path)
    except ReconError as exc:
        detail = _sanitize_text(exc.message, WARNING_CHARS) or "工业产品复核失败。"
        sys.stdout.write(json.dumps({"error": detail}, ensure_ascii=False, separators=(",", ":")))
        sys.stdout.write("\n")
        return 1
    except Exception:
        sys.stdout.write(json.dumps({"error": "工业产品复核失败，请检查模型与结构设计稿。"}, ensure_ascii=False, separators=(",", ":")))
        sys.stdout.write("\n")
        return 1
    sys.stdout.write(json.dumps(result, ensure_ascii=False, separators=(",", ":"), allow_nan=False))
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
