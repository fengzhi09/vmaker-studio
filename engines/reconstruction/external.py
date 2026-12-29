"""Canonical alignment, orientation selection and mesh utilities for external engines."""
from __future__ import annotations

import itertools
from typing import Dict, List, Tuple

import numpy as np

from recon_common import (
    MAX_EXTERNAL_TRIANGLES, MAX_SOLVER_TRIANGLES, WARN_LOW_IOU, WARN_STATIC,
    WARN_THREE_VIEW, ReconError,
)
from views import Views, mesh_silhouette_iou


def _proper_rotations() -> List[np.ndarray]:
    rotations: List[np.ndarray] = []
    for perm in itertools.permutations(range(3)):
        for signs in itertools.product((-1, 1), repeat=3):
            mat = np.zeros((3, 3), dtype=np.float64)
            for row, (axis, sign) in enumerate(zip(perm, signs)):
                mat[row, axis] = sign
            if round(float(np.linalg.det(mat))) == 1:
                rotations.append(mat)
    identity = np.eye(3, dtype=np.float64)
    rotations.sort(key=lambda m: 0 if np.allclose(m, identity) else 1)
    return rotations


def clean_trimesh(verts: np.ndarray, faces: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
    verts = np.asarray(verts, dtype=np.float64)
    faces = np.asarray(faces, dtype=np.int64)
    if verts.ndim != 2 or verts.shape[1] != 3 or len(verts) == 0:
        raise ReconError("模型顶点数据无效。")
    if faces.ndim != 2 or faces.shape[1] != 3 or len(faces) == 0:
        raise ReconError("模型面数据无效。")
    if not np.isfinite(verts).all():
        raise ReconError("模型包含非有限坐标。")
    valid = (faces >= 0).all(axis=1) & (faces < len(verts)).all(axis=1)
    faces = faces[valid]
    if len(faces) == 0:
        raise ReconError("模型没有有效三角面。")
    distinct = (faces[:, 0] != faces[:, 1]) & (faces[:, 1] != faces[:, 2]) & (faces[:, 0] != faces[:, 2])
    faces = faces[distinct]
    if len(faces) == 0:
        raise ReconError("模型三角面全部退化。")
    v0, v1, v2 = verts[faces[:, 0]], verts[faces[:, 1]], verts[faces[:, 2]]
    cross = np.cross(v1 - v0, v2 - v0)
    diag = float(np.linalg.norm(verts.max(axis=0) - verts.min(axis=0)))
    eps = max(diag * diag, 1e-18) * 1e-12
    keep = np.linalg.norm(cross, axis=1) > eps
    faces = faces[keep]
    if len(faces) == 0:
        raise ReconError("模型三角面面积为零。")
    if len(faces) > MAX_EXTERNAL_TRIANGLES:
        raise ReconError("模型面数超过本机求解上限。")
    used, inverse = np.unique(faces, return_inverse=True)
    return verts[used], inverse.reshape(-1, 3).astype(np.int64)


def decimate_vertex_cluster(verts: np.ndarray, faces: np.ndarray, max_faces: int) -> Tuple[np.ndarray, np.ndarray, bool]:
    if len(faces) <= max_faces:
        return verts, faces, False
    vmin = verts.min(axis=0)
    vmax = verts.max(axis=0)
    diag = float(np.linalg.norm(vmax - vmin))
    if diag <= 1e-12:
        raise ReconError("网格尺寸退化，无法简化。")
    for grid in (1024, 768, 512, 384, 256, 192, 128, 96, 64, 48, 32, 24):
        cell = diag / grid
        keys = np.floor((verts - vmin) / cell).astype(np.int64)
        _, inverse = np.unique(keys, axis=0, return_inverse=True)
        labels = inverse.reshape(-1)
        nlab = int(labels.max()) + 1
        sums = np.zeros((nlab, 3), dtype=np.float64)
        counts = np.zeros(nlab, dtype=np.float64)
        np.add.at(sums, labels, verts)
        np.add.at(counts, labels, 1.0)
        new_verts = sums / counts[:, None]
        nf = labels[faces]
        ok = (nf[:, 0] != nf[:, 1]) & (nf[:, 1] != nf[:, 2]) & (nf[:, 0] != nf[:, 2])
        nf = nf[ok]
        if len(nf):
            sorted_faces = np.sort(nf, axis=1)
            _, keep_idx = np.unique(sorted_faces, axis=0, return_index=True)
            nf = nf[np.sort(keep_idx)]
        if len(nf) <= max_faces and len(nf) > 0:
            used, inv2 = np.unique(nf, return_inverse=True)
            return new_verts[used], inv2.reshape(-1, 3).astype(np.int64), True
    raise ReconError("网格面数过多且无法在限制内简化。")


def _target_extents(views: Views) -> Tuple[float, float]:
    front, back, left = views["front"], views["back"], views["left"]
    tx = 0.5 * ((front.x1 - front.x0) / front.height + (back.x1 - back.x0) / back.height)
    tz = (left.x1 - left.x0) / left.height
    return tx, tz


def _rotation_candidates(views: Views, verts: np.ndarray) -> List[Tuple[np.ndarray, float]]:
    tx, tz = _target_extents(views)
    step = max(1, len(verts) // 20000)
    sample = verts[::step]
    rotations = _proper_rotations()
    scored: List[Tuple[float, int, np.ndarray]] = []
    for idx, rot in enumerate(rotations):
        rotated = sample @ rot.T
        dims = rotated.max(axis=0) - rotated.min(axis=0)
        dy = float(dims[1])
        if dy <= 1e-9:
            score = float("inf")
        else:
            score = abs(float(dims[0]) / dy - tx) + abs(float(dims[2]) / dy - tz)
        scored.append((score, idx, rot))
    scored.sort(key=lambda item: (item[0], item[1]))
    best_score = scored[0][0]
    cutoff = best_score + 0.06
    chosen = []
    for score, _idx, rot in scored:
        if score <= cutoff:
            chosen.append((rot, score))
        if len(chosen) >= 12:
            break
    return chosen


def _orient_vertices(verts: np.ndarray, rot: np.ndarray) -> Tuple[np.ndarray, np.ndarray, float]:
    rotated = verts @ rot.T
    vmin = rotated.min(axis=0)
    vmax = rotated.max(axis=0)
    dy = float(vmax[1] - vmin[1])
    if dy <= 1e-12:
        raise ReconError("模型沿竖直方向退化。")
    cx = 0.5 * float(vmin[0] + vmax[0])
    cz = 0.5 * float(vmin[2] + vmax[2])
    return rotated, np.array([cx, vmin[1], cz], dtype=np.float64), dy


def choose_orientation(views: Views, verts: np.ndarray, faces: np.ndarray) -> np.ndarray:
    candidates = _rotation_candidates(views, verts)
    identity = np.eye(3, dtype=np.float64)
    results = []
    for rot, score in candidates:
        try:
            rotated, offset, dy = _orient_vertices(verts, rot)
        except ReconError:
            continue
        verts_norm = (rotated - offset) / dy
        iou = mesh_silhouette_iou(views, verts_norm, faces, cap=128)
        mean_iou = float(sum(iou.values()) / 3.0)
        results.append((mean_iou, -score, np.allclose(rot, identity), rot, score))
        if mean_iou >= 0.985:
            break
    if not results:
        raise ReconError("模型几何退化，无法匹配三视图朝向。")
    results.sort(key=lambda item: (item[0], item[1], item[2]), reverse=True)
    best = results[0]
    ident = next((r for r in results if r[2]), None)
    if ident is not None and best[0] - ident[0] < 0.01 and ident[4] <= best[4] + 0.02:
        best = ident
    return best[3]


def canonicalize_mesh(
    views: Views,
    verts: np.ndarray,
    faces: np.ndarray,
    height_m: float,
    preserve_geometry: bool = False,
) -> dict:
    verts_clean, faces_clean = clean_trimesh(verts, faces)
    rot = choose_orientation(views, verts_clean, faces_clean)
    rotated, offset, dy = _orient_vertices(verts_clean, rot)
    scale = height_m / dy
    matrix = np.eye(4, dtype=np.float64)
    matrix[:3, :3] = scale * rot
    matrix[:3, 3] = -scale * offset
    verts_can = (rotated - offset) * scale
    decimated = False
    if not preserve_geometry and len(faces_clean) > MAX_SOLVER_TRIANGLES:
        verts_can, faces_clean, decimated = decimate_vertex_cluster(verts_can, faces_clean, MAX_SOLVER_TRIANGLES)
        if decimated:
            vmin2 = verts_can.min(axis=0)
            vmax2 = verts_can.max(axis=0)
            dy2 = float(vmax2[1] - vmin2[1])
            if dy2 <= 1e-12:
                raise ReconError("简化后网格高度退化。")
            cx2 = 0.5 * float(vmin2[0] + vmax2[0])
            cz2 = 0.5 * float(vmin2[2] + vmax2[2])
            s2 = height_m / dy2
            shift = np.array([cx2, float(vmin2[1]), cz2], dtype=np.float64)
            verts_can = (verts_can - shift) * s2
            matrix[:3, :3] = s2 * matrix[:3, :3]
            matrix[:3, 3] = s2 * (matrix[:3, 3] - shift)
    verts_norm = verts_can / height_m
    iou = mesh_silhouette_iou(views, verts_norm, faces_clean, cap=512)
    warnings: List[str] = []
    if not np.allclose(rot, np.eye(3)):
        warnings.append("已自动校正模型朝向以匹配正面/左侧/背面视图。")
    if decimated:
        warnings.append("网格面数超过本机上限，已按顶点聚类简化后导出。")
    if min(iou.values()) < 0.6:
        warnings.append(WARN_LOW_IOU)
    return {
        "matrix": matrix,
        "rotation": rot,
        "verts": verts_can,
        "verts_norm": verts_norm,
        "faces": faces_clean,
        "iou": iou,
        "warnings": warnings,
        "decimated": decimated,
        "rotation_applied": not np.allclose(rot, np.eye(3)),
    }


def external_warnings(base: List[str], iou: Dict[str, float]) -> List[str]:
    warnings = list(base)
    if min(iou.values()) < 0.6 and WARN_LOW_IOU not in warnings:
        warnings.append(WARN_LOW_IOU)
    warnings.extend([WARN_STATIC, WARN_THREE_VIEW])
    return warnings
