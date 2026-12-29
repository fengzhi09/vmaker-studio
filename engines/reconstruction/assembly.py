#!/usr/bin/env python3
"""Parameteric assembly fitting from orthographic three-views.

Uses OpenCV-backed view ingestion (views.load_views), observations from
assembly_detect.detect and SciPy robust least_squares. No generative model,
network, weights or GPU are used. Only part placement/rotation (and measured
radial size) is adjusted; names, count, shapes and roles are preserved.
"""
from __future__ import annotations

import argparse
import copy
import json
import math
import os
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np
from scipy.optimize import least_squares

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from recon_common import ReconError, check_detail, check_height  # noqa: E402
from views import VIEW_KEYS, Views, load_views  # noqa: E402

AXES = ("X", "Y", "Z")
AXIS_VEC = {"X": np.array([1.0, 0.0, 0.0]), "Y": np.array([0.0, 1.0, 0.0]), "Z": np.array([0.0, 0.0, 1.0])}
AXIS_VIEWS = {"X": ("left",), "Y": (), "Z": ("front", "back")}
VIEW_AXIS = {"front": "Z", "back": "Z", "left": "X"}
KINDS = ("wheel", "brush")
SOURCES = ("front", "left", "back", "prior")


class FitError(Exception):
    """Safe user-facing Chinese failure reason."""

    def __init__(self, message: str):
        super().__init__(message)
        self.message = message


def _finite(v: Any, default: float = 0.0) -> float:
    try:
        x = float(v)
    except (TypeError, ValueError):
        return default
    return x if math.isfinite(x) else default


def _vec3(v: Any, label: str) -> np.ndarray:
    if not isinstance(v, (list, tuple)) or len(v) != 3 or not all(isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x) for x in v):
        raise FitError(f"部件{label}必须是三个有限数字。")
    return np.array([float(x) for x in v], dtype=float)


# ---- Three.js compatible transforms (Euler XYZ = Rx * Ry * Rz) ----

def _rot_matrix(rot_deg: Sequence[float]) -> np.ndarray:
    rx, ry, rz = (math.radians(_finite(v)) for v in rot_deg)
    cx, sx = math.cos(rx), math.sin(rx)
    cy, sy = math.cos(ry), math.sin(ry)
    cz, sz = math.cos(rz), math.sin(rz)
    Rx = np.array([[1, 0, 0], [0, cx, -sx], [0, sx, cx]], dtype=float)
    Ry = np.array([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]], dtype=float)
    Rz = np.array([[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]], dtype=float)
    return Rx @ Ry @ Rz


def _local_axis_name(part: Dict[str, Any]) -> str:
    shape = part.get("shape", "box")
    if shape in ("lathe", "cylinder", "cone", "tube", "box", "rounded_box", "sphere"):
        return "Y"
    if shape in ("torus", "extrude"):
        return "Z"
    return "Y"


def _local_axis_vector(part: Dict[str, Any]) -> np.ndarray:
    return AXIS_VEC[_local_axis_name(part)].copy()


def _part_world_axis(part: Dict[str, Any]) -> np.ndarray:
    R = _rot_matrix(_vec3(part.get("rotation", [0, 0, 0]), "旋转"))
    v = R @ _local_axis_vector(part)
    n = float(np.linalg.norm(v))
    if n < 1e-9:
        return np.array([0.0, 1.0, 0.0])
    return v / n


def _profile_points(profile: Any) -> Optional[List[Tuple[float, float]]]:
    if not isinstance(profile, list):
        return None
    pts: List[Tuple[float, float]] = []
    for p in profile:
        if isinstance(p, (list, tuple)) and len(p) >= 2 and math.isfinite(_finite(p[0], float("nan"))) and math.isfinite(_finite(p[1], float("nan"))):
            pts.append((float(p[0]), float(p[1])))
    return pts if len(pts) >= 3 else None


def _profile_bounds(pts: Sequence[Tuple[float, float]]) -> Tuple[float, float, float, float]:
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    return min(xs), max(xs), min(ys), max(ys)


def _nearly_one(v: Any) -> bool:
    return abs(_finite(v) - 1.0) <= 1e-6


def _is_unit3(size: Sequence[float]) -> bool:
    return len(size) == 3 and all(_nearly_one(v) for v in size)


def _is_unit_xy(size: Sequence[float]) -> bool:
    return len(size) == 3 and _nearly_one(size[0]) and _nearly_one(size[1])


def _is_legacy_unit_lathe(pts: Sequence[Tuple[float, float]]) -> bool:
    minx, maxx, miny, maxy = _profile_bounds(pts)
    h = maxy - miny
    maxr = max(abs(minx), abs(maxx))
    return 0.85 <= h <= 1.15 and miny <= -0.25 and maxy >= 0.25 and 0.4 <= maxr <= 0.6


def _lathe_metric(part: Dict[str, Any]) -> bool:
    pts = _profile_points(part.get("profile"))
    if not pts:
        return False
    size = [_finite(v, 1.0) for v in (part.get("size") or [1, 1, 1])]
    return _is_unit3(size) and not _is_legacy_unit_lathe(pts)


def _is_polar(part: Dict[str, Any]) -> bool:
    try:
        return int(part.get("polarCount") or 0) >= 2
    except (TypeError, ValueError):
        return False


def _polar_local_extents(part: Dict[str, Any]) -> Tuple[float, float, float]:
    size = [_finite(v) for v in (part.get("size") or [1, 1, 1])]
    sx, sy, sz = max(0.01, size[0]), max(0.01, size[1]), max(0.01, size[2])
    radius = max(0.0, _finite(part.get("polarRadius"), 0.2))
    tilt = abs(_finite(part.get("polarTilt"), 0.0))
    shape = part.get("shape", "box")
    if shape in ("cone", "cylinder") and tilt >= 60.0:
        radial = radius + sy / 2.0
        axial = max(sx, sz) / 2.0
    else:
        radial = radius + max(sx, sz) / 2.0
        axial = sy / 2.0
    return radial, axial, radial


def _local_bounds(part: Dict[str, Any]) -> Tuple[np.ndarray, np.ndarray]:
    """Local-space (center offset, half extents) following scene-builder semantics."""
    shape = part.get("shape", "box")
    size = [_finite(v, 1.0) for v in (part.get("size") or [1, 1, 1])]
    sx, sy, sz = (max(0.01, abs(v)) for v in size)
    zero = np.zeros(3)
    if shape == "lathe":
        pts = _profile_points(part.get("profile"))
        if pts and _lathe_metric(part):
            minx, maxx, miny, maxy = _profile_bounds(pts)
            r = max(abs(minx), abs(maxx), 1e-6)
            cy = (miny + maxy) / 2.0
            return np.array([0.0, cy, 0.0]), np.array([r, max(1e-6, (maxy - miny) / 2.0), r])
        return zero, np.array([sx / 2.0, sy / 2.0, sz / 2.0])
    if shape == "extrude":
        pts = _profile_points(part.get("profile"))
        if pts and _is_unit_xy(size):
            minx, maxx, miny, maxy = _profile_bounds(pts)
            return np.array([(minx + maxx) / 2.0, (miny + maxy) / 2.0, 0.0]), np.array([max(1e-6, (maxx - minx) / 2.0), max(1e-6, (maxy - miny) / 2.0), sz / 2.0])
        return zero, np.array([sx / 2.0, sy / 2.0, sz / 2.0])
    if shape == "torus":
        return zero, np.array([0.5 * sx, 0.5 * sy, 0.12 * sz])
    if shape == "tube":
        path = part.get("path")
        r = max(0.002, _finite(part.get("tubeRadius"), 0.05))
        if isinstance(path, list) and path:
            try:
                arr = np.array([[float(p[0]), float(p[1]), float(p[2])] for p in path], dtype=float)
                mn, mx = arr.min(axis=0), arr.max(axis=0)
                return (mn + mx) / 2.0, (mx - mn) / 2.0 + r
            except Exception:
                pass
        return zero, np.array([sx / 2.0, sy / 2.0, sz / 2.0])
    if _is_polar(part):
        return zero, np.array(_polar_local_extents(part))
    return zero, np.array([sx / 2.0, sy / 2.0, sz / 2.0])


def part_world_bounds(part: Dict[str, Any]) -> Tuple[np.ndarray, np.ndarray]:
    pos = _vec3(part.get("position", [0, 0, 0]), "位置")
    R = _rot_matrix(_vec3(part.get("rotation", [0, 0, 0]), "旋转"))
    local_c, local_h = _local_bounds(part)
    center = pos + R @ local_c
    half = np.abs(R) @ local_h
    return center - half, center + half


def spec_bounds(spec: Dict[str, Any]) -> Tuple[np.ndarray, np.ndarray]:
    parts = spec.get("parts") or []
    if not parts:
        raise FitError("模型没有可拟合的部件。")
    mins, maxs = [], []
    for p in parts:
        if not isinstance(p, dict):
            raise FitError("模型部件格式无效。")
        mn, mx = part_world_bounds(p)
        mins.append(mn)
        maxs.append(mx)
    return np.min(np.array(mins), axis=0), np.max(np.array(maxs), axis=0)


def _radial_extent_from_local(part: Dict[str, Any], axis_name: str) -> float:
    _, h = _local_bounds(part)
    if axis_name == "X":
        return float(max(h[1], h[2]))
    if axis_name == "Y":
        return float(max(h[0], h[2]))
    return float(max(h[0], h[1]))


def part_radial_extent(part: Dict[str, Any]) -> float:
    return _radial_extent_from_local(part, _local_axis_name(part))


def _clamp(v: float, lo: float, hi: float) -> float:
    return lo if v < lo else hi if v > hi else v


def _scale_part(part: Dict[str, Any], k: float) -> None:
    pos = part.get("position")
    if isinstance(pos, list) and len(pos) == 3:
        part["position"] = [_clamp(_finite(v) * k, -30.0, 30.0) for v in pos]
    shape = part.get("shape", "box")
    size = part.get("size")
    size_vals = [_finite(v, 1.0) for v in size] if isinstance(size, list) and len(size) == 3 else None
    pts = _profile_points(part.get("profile"))
    metric_lathe = shape == "lathe" and pts is not None and _is_unit3(size_vals or []) and not _is_legacy_unit_lathe(pts)
    metric_extrude = shape == "extrude" and pts is not None and _is_unit_xy(size_vals or [])
    if size_vals is not None:
        if metric_lathe:
            part["size"] = [1, 1, 1]
        elif metric_extrude:
            part["size"] = [1, 1, _clamp(float(size_vals[2]) * k, 0.01, 30.0)]
        else:
            part["size"] = [_clamp(float(v) * k, 0.01, 30.0) for v in size_vals]
    if isinstance(part.get("profile"), list):
        out = []
        for p in part["profile"]:
            if isinstance(p, list) and len(p) >= 2:
                out.append([_clamp(_finite(p[0]) * k, -30.0, 30.0), _clamp(_finite(p[1]) * k, -30.0, 30.0)])
        if out:
            part["profile"] = out
    if "bevel" in part:
        part["bevel"] = _clamp(_finite(part["bevel"]) * k, 0.0, 0.5)
    if "polarRadius" in part:
        part["polarRadius"] = _clamp(_finite(part["polarRadius"]) * k, 0.0, 10.0)
    if "tubeRadius" in part:
        part["tubeRadius"] = _clamp(_finite(part["tubeRadius"]) * k, 0.002, 2.0)
    if isinstance(part.get("path"), list):
        part["path"] = [[_clamp(_finite(v) * k, -30.0, 30.0) for v in p[:3]] if isinstance(p, list) and len(p) >= 3 else p for p in part["path"]]


def scale_spec_to_height(spec: Dict[str, Any], height_m: float) -> Tuple[Dict[str, Any], float, float]:
    """Uniformly scale the whole pure-parts spec to the target height.

    Props use ground plane Y=0 (views bottom). When the prior bottom sits near
    the ground, scale about the origin by top height; otherwise scale by the
    bbox range and lift so the bottom lands on Y=0.
    """
    mn, mx = spec_bounds(spec)
    range_h = float(mx[1] - mn[1])
    if not math.isfinite(range_h) or range_h <= 1e-9:
        raise FitError("模型高度无效，无法按标高缩放。")
    top = float(mx[1])
    if top > 1e-6 and abs(float(mn[1])) <= max(0.05, 0.2 * range_h):
        h0 = top
        lift = 0.0
    else:
        h0 = range_h
        lift = -float(mn[1])
    if not math.isfinite(h0) or h0 <= 1e-9:
        raise FitError("模型高度无效，无法按标高缩放。")
    k = float(height_m) / h0
    if not math.isfinite(k) or k <= 0:
        raise FitError("标高无效，无法缩放模型。")
    out = copy.deepcopy(spec)
    if abs(k - 1.0) > 1e-6:
        for p in out.get("parts", []):
            _scale_part(p, k)
    if lift > 1e-9 and isinstance(out.get("parts"), list):
        for p in out["parts"]:
            pos = p.get("position")
            if isinstance(pos, list) and len(pos) == 3:
                p["position"] = [_clamp(_finite(pos[0]) * k, -30.0, 30.0),
                                 _clamp((_finite(pos[1]) + lift) * k, -30.0, 30.0),
                                 _clamp(_finite(pos[2]) * k, -30.0, 30.0)]
    return out, k, h0


# ---- Rotor clustering and kinematic semantics ----

def _part_group(part: Dict[str, Any]) -> str:
    return str(part.get("group") or "").strip()


def _is_brush_part(part: Dict[str, Any]) -> bool:
    text = f"{part.get('name', '')} {part.get('group', '')}"
    if _is_polar(part):
        return True
    return any(tok in text.lower() for tok in ("刷", "brush", "bristle"))


def _center_of(part: Dict[str, Any]) -> np.ndarray:
    return _vec3(part.get("position", [0, 0, 0]), "位置")


def _cluster_rotors(spec: Dict[str, Any]) -> List[Dict[str, Any]]:
    parts = spec.get("parts", [])
    rotor = [i for i, p in enumerate(parts) if isinstance(p, dict) and p.get("role") == "rotor"]
    if not rotor:
        raise FitError("模型缺少可动转子部件，无法进行参数装配拟合。")
    parent = {i: i for i in rotor}

    def find(a: int) -> int:
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    def union(a: int, b: int) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[rb] = ra

    for ai in range(len(rotor)):
        i = rotor[ai]
        pi = parts[i]
        ci = _center_of(pi)
        ri = part_radial_extent(pi)
        gi = _part_group(pi)
        for bi in range(ai + 1, len(rotor)):
            j = rotor[bi]
            pj = parts[j]
            gj = _part_group(pj)
            if gi and gj and gi != gj:
                continue
            cj = _center_of(pj)
            rj = part_radial_extent(pj)
            dist = float(np.linalg.norm(ci - cj))
            threshold = max(0.03, 0.45 * max(ri, rj, 0.02))
            if dist <= threshold:
                union(i, j)

    buckets: Dict[int, List[int]] = {}
    for i in rotor:
        buckets.setdefault(find(i), []).append(i)
    clusters: List[Dict[str, Any]] = []
    for members in sorted(buckets.values(), key=lambda m: min(m)):
        # Anchor: largest non-polar rotor member; ties by original order.
        non_polar = [i for i in members if not _is_polar(parts[i])]
        pool = non_polar or members
        anchor_idx = max(pool, key=lambda i: (part_radial_extent(parts[i]), -i))
        anchor = parts[anchor_idx]
        prior_dir = _part_world_axis(anchor)
        prior_axis = AXES[int(np.argmax(np.abs(prior_dir)))]
        prior_dir = AXIS_VEC[prior_axis] * (1.0 if prior_dir[int(np.argmax(np.abs(prior_dir)))] >= 0 else -1.0)
        radius = max(part_radial_extent(parts[i]) for i in members)
        kind = "brush" if any(_is_brush_part(parts[i]) for i in members) else "wheel"
        clusters.append({
            "members": members,
            "anchor": anchor_idx,
            "kind": kind,
            "prior_axis": prior_axis,
            "prior_dir": prior_dir,
            "prior_center": _center_of(anchor).copy(),
            "prior_radius": float(max(radius, 1e-6)),
            "group": _part_group(anchor),
            "axis": prior_axis,
            "axis_dir": prior_dir.copy(),
            "changed_axis": False,
            "matched": [],
            "source": "prior",
            "obs_axis": prior_axis,
            "params": None,
            "pair_with": None,
        })
    group_counts: Dict[str, int] = {}
    for c in clusters:
        if c["group"]:
            group_counts[c["group"]] = group_counts.get(c["group"], 0) + 1
    for idx, c in enumerate(clusters):
        if c["group"] and group_counts.get(c["group"], 0) == 1:
            name = c["group"]
        else:
            name = str(parts[c["anchor"]].get("name") or c["group"] or f"转子{idx + 1}")
        c["name"] = name[:80]

    # Detect mirror symmetry across X=0 from the prior layout (tight tolerance).
    if len(clusters) >= 2:
        mn, mx = spec_bounds(spec)
        w = float(mx[0] - mn[0])
        h = float(mx[1] - mn[1])
        d = float(mx[2] - mn[2])
        candidates: List[Tuple[float, int, int]] = []
        for i in range(len(clusters)):
            a = clusters[i]
            for j in range(i + 1, len(clusters)):
                b = clusters[j]
                if a["kind"] != b["kind"]:
                    continue
                ca, cb = a["prior_center"], b["prior_center"]
                ra, rb = a["prior_radius"], b["prior_radius"]
                ratio = max(ra, rb) / max(1e-6, min(ra, rb))
                if ratio > 1.35:
                    continue
                if abs(ca[0] + cb[0]) > max(0.04, 0.08 * w):
                    continue
                if abs(ca[1] - cb[1]) > max(0.03, 0.08 * h):
                    continue
                if abs(ca[2] - cb[2]) > max(0.04, 0.12 * d):
                    continue
                score = abs(ca[0] + cb[0]) + abs(ca[1] - cb[1]) + abs(ca[2] - cb[2])
                candidates.append((score, i, j))
        used: set = set()
        for _, i, j in sorted(candidates):
            if i in used or j in used:
                continue
            used.add(i)
            used.add(j)
            clusters[i]["pair_with"] = j
            clusters[j]["pair_with"] = i
    for c in clusters:
        if c["pair_with"] is not None:
            a = c["prior_center"]
            b = clusters[c["pair_with"]]["prior_center"]
            c["pair_ref"] = np.array([-b[0], b[1], b[2]], dtype=float)
    return clusters


# ---- Observation validation and pixel <-> world mapping ----

def _view_scale(view: Any, height_m: float) -> float:
    return height_m / max(1e-6, float(view.height))


def _prepare_observations(observations: Any, views: Views, height_m: float,
                          bbox_center: np.ndarray) -> List[Dict[str, Any]]:
    if not isinstance(observations, (list, tuple)):
        raise FitError("三视图观测结果格式无效。")
    out: List[Dict[str, Any]] = []
    for raw in observations:
        if not isinstance(raw, dict):
            continue
        key = raw.get("view")
        if key not in VIEW_KEYS:
            continue
        kind = raw.get("kind")
        if kind not in KINDS:
            continue
        try:
            u = float(raw.get("u"))
            v = float(raw.get("v"))
            r = float(raw.get("r"))
            conf = float(raw.get("confidence", 0.5))
        except (TypeError, ValueError):
            continue
        if not all(math.isfinite(x) for x in (u, v, r, conf)):
            continue
        if r <= 1.0 or conf < 0.15:
            continue
        conf = _clamp(conf, 0.0, 1.0)
        view = views[key]
        s = _view_scale(view, height_m)
        y = (float(view.bottom) - v) * s
        if y < -0.15 * height_m or y > 1.2 * height_m:
            continue
        if key == "front":
            x = float(bbox_center[0]) + (u - float(view.cx)) * s
            pos = np.array([x, y, 0.0], dtype=float)
            free = "z"
        elif key == "back":
            x = float(bbox_center[0]) - (u - float(view.cx)) * s
            pos = np.array([x, y, 0.0], dtype=float)
            free = "z"
        else:
            z = float(bbox_center[2]) + (u - float(view.cx)) * s
            pos = np.array([0.0, y, z], dtype=float)
            free = "x"
        out.append({
            "view": key, "kind": kind, "u": u, "v": v, "r": r, "confidence": conf,
            "r_m": r * s, "pos": pos, "free": free, "axis_support": VIEW_AXIS[key],
        })
    return out


def _project_px(view_key: str, view: Any, point: Sequence[float], height_m: float,
                bbox_center: np.ndarray) -> Tuple[float, float, float]:
    h = max(1e-6, float(view.height))
    sx = height_m / h
    x, y, z = float(point[0]), float(point[1]), float(point[2])
    if view_key == "front":
        u = float(view.cx) + (x - bbox_center[0]) / sx
    elif view_key == "back":
        u = float(view.cx) - (x - bbox_center[0]) / sx
    else:
        u = float(view.cx) + (z - bbox_center[2]) / sx
    v = float(view.bottom) - y / sx
    return u, v, h


def _world_distance_in_view(obs: Dict[str, Any], point: np.ndarray, view: Any,
                            height_m: float, bbox_center: np.ndarray) -> float:
    u, v, h = _project_px(obs["view"], view, point, height_m, bbox_center)
    return math.hypot(obs["u"] - u, obs["v"] - v) * (height_m / h)


def _match_observations(clusters: List[Dict[str, Any]], obs_list: List[Dict[str, Any]],
                        views: Views, height_m: float, bbox_center: np.ndarray,
                        warnings: List[str]) -> int:
    matched_total = 0
    for cluster in clusters:
        by_view: Dict[str, Dict[str, Any]] = {}
        for cand in obs_list:
            if cand["kind"] != cluster["kind"]:
                continue
            view = views[cand["view"]]
            dist = _world_distance_in_view(cand, cluster["prior_center"], view, height_m, bbox_center)
            gate = 1.25 * max(cand["r_m"], cluster["prior_radius"], 0.03)
            ratio = cand["r_m"] / max(1e-6, cluster["prior_radius"])
            if dist > gate or not (0.45 <= ratio <= 2.2):
                continue
            old = by_view.get(cand["view"])
            if old is None or dist < old["_dist"]:
                cand = dict(cand)
                cand["_dist"] = dist
                by_view[cand["view"]] = cand
        M = list(by_view.values())
        if not M:
            continue
        axes = {o["axis_support"] for o in M}
        if len(axes) > 1:
            raise FitError("三视图对同一转子的旋转轴观测相互矛盾，请检查输入视图或模型。")
        axis = next(iter(axes))
        # Front/back duplicate evidence must agree geometrically.
        front = by_view.get("front")
        back = by_view.get("back")
        if axis == "Z" and front and back:
            if abs(front["pos"][0] - back["pos"][0]) > max(0.04, 0.35 * min(front["r_m"], back["r_m"])):
                raise FitError("正面与背面转子观测位置不一致，输入视图可能矛盾。")
            if abs(front["pos"][1] - back["pos"][1]) > max(0.035, 0.30 * min(front["r_m"], back["r_m"])):
                raise FitError("正面与背面转子高度不一致，输入视图可能矛盾。")
            if max(front["r_m"], back["r_m"]) / max(1e-6, min(front["r_m"], back["r_m"])) > 1.45:
                raise FitError("正面与背面转子半径不一致，输入视图可能矛盾。")
        cluster["matched"] = M
        cluster["obs_axis"] = axis
        matched_total += len(M)
    # Symmetric pairs must not carry contradictory observations.
    for i, cluster in enumerate(clusters):
        j = cluster.get("pair_with")
        if j is None or i > j:
            continue
        other = clusters[j]
        if cluster["matched"] and other["matched"] and cluster["obs_axis"] == other["obs_axis"]:
            ai, bi = cluster["matched"][0], other["matched"][0]
            # Compare the observable coordinates under mirror symmetry.
            ca = _estimated_center_from_obs(ai, cluster, bbox_center)
            cb = _estimated_center_from_obs(bi, other, bbox_center)
            ca = np.where(np.array([ai["free"] != "x", True, ai["free"] != "z"]), ca, np.nan)
            cb = np.where(np.array([bi["free"] != "x", True, bi["free"] != "z"]), cb, np.nan)
            # Only compare observed coordinates shared by both sides.
            diffs = []
            if ai["free"] != "x" and bi["free"] != "x":
                diffs.append(abs(ca[0] + cb[0]))
            if ai["free"] != "z" and bi["free"] != "z":
                diffs.append(abs(ca[2] - cb[2]))
            diffs.append(abs(ca[1] - cb[1]))
            diffs.append(abs(ai["r_m"] - bi["r_m"]))
            r = max(ai["r_m"], bi["r_m"])
            if diffs and max(diffs) > max(0.04, 0.45 * r):
                raise FitError("左右对称转子的三视图观测不一致，输入可能矛盾。")
    return matched_total


def _estimated_center_from_obs(obs: Dict[str, Any], cluster: Dict[str, Any],
                               bbox_center: np.ndarray) -> np.ndarray:
    c = cluster["prior_center"].copy()
    if obs["free"] == "z":
        c[0] = obs["pos"][0]
        c[1] = obs["pos"][1]
        c[2] = cluster["prior_center"][2]
    else:
        c[0] = cluster["prior_center"][0]
        c[1] = obs["pos"][1]
        c[2] = obs["pos"][2]
    return c


def _pick_axis_and_direction(cluster: Dict[str, Any]) -> None:
    matched = cluster["matched"]
    if not matched:
        return
    axis = cluster["obs_axis"]
    views_for_axis = [o for o in matched if o["axis_support"] == axis]
    best = max(views_for_axis, key=lambda o: (o["confidence"], -("front", "left", "back").index(o["view"])))
    cluster["axis"] = axis
    cluster["source"] = best["view"]
    cluster["changed_axis"] = axis != cluster["prior_axis"]
    dir0 = AXIS_VEC[axis]
    dot = float(np.dot(cluster["prior_dir"], dir0))
    if abs(dot) >= 0.5:
        sign = 1.0 if dot > 0 else -1.0
    else:
        if axis == "X":
            sign = 1.0 if cluster["prior_center"][0] >= 0 else -1.0
        else:
            sign = 1.0
    cluster["axis_dir"] = dir0 * sign


def _canonical_rotation(local_axis: str, target: np.ndarray) -> List[float]:
    idx = int(np.argmax(np.abs(target)))
    sign = "+" if target[idx] >= 0 else "-"
    key = sign + "XYZ"[idx]
    if local_axis == "Y":
        table = {"+Y": [0, 0, 0], "-Y": [180, 0, 0], "+X": [0, 0, -90], "-X": [0, 0, 90], "+Z": [90, 0, 0], "-Z": [-90, 0, 0]}
    elif local_axis == "Z":
        table = {"+Z": [0, 0, 0], "-Z": [0, 180, 0], "+X": [0, 90, 0], "-X": [0, -90, 0], "+Y": [-90, 0, 0], "-Y": [90, 0, 0]}
    else:
        table = {"+X": [0, 0, 0], "-X": [180, 0, 0], "+Y": [0, 0, 90], "-Y": [0, 0, -90], "+Z": [0, -90, 0], "-Z": [0, 90, 0]}
    return table[key]


def _scale_cluster_radial(part: Dict[str, Any], ratio: float) -> bool:
    shape = part.get("shape", "box")
    if shape == "lathe":
        if _lathe_metric(part) and isinstance(part.get("profile"), list):
            for p in part["profile"]:
                if isinstance(p, list) and len(p) >= 2:
                    p[0] = _clamp(_finite(p[0]) * ratio, -30.0, 30.0)
            return True
        size = part.get("size")
        if isinstance(size, list) and len(size) == 3:
            size[0] = _clamp(_finite(size[0]) * ratio, 0.01, 30.0)
            size[2] = _clamp(_finite(size[2]) * ratio, 0.01, 30.0)
            return True
        return False
    if shape in ("cylinder", "cone"):
        if _is_polar(part):
            part["polarRadius"] = _clamp(_finite(part.get("polarRadius"), 0.2) * ratio, 0.0, 10.0)
            size = part.get("size")
            if isinstance(size, list) and len(size) == 3:
                size[1] = _clamp(_finite(size[1]) * ratio, 0.01, 30.0)
            return True
        size = part.get("size")
        if isinstance(size, list) and len(size) == 3:
            size[0] = _clamp(_finite(size[0]) * ratio, 0.01, 30.0)
            size[2] = _clamp(_finite(size[2]) * ratio, 0.01, 30.0)
            return True
        return False
    if shape == "torus":
        size = part.get("size")
        if isinstance(size, list) and len(size) == 3:
            size[0] = _clamp(_finite(size[0]) * ratio, 0.01, 30.0)
            size[1] = _clamp(_finite(size[1]) * ratio, 0.01, 30.0)
            return True
        return False
    if shape == "sphere":
        size = part.get("size")
        if isinstance(size, list) and len(size) == 3:
            for k in range(3):
                size[k] = _clamp(_finite(size[k]) * ratio, 0.01, 30.0)
            return True
        return False
    if shape == "extrude":
        if _is_unit_xy([_finite(v, 1.0) for v in (part.get("size") or [1, 1, 1])]) and isinstance(part.get("profile"), list):
            for p in part["profile"]:
                if isinstance(p, list) and len(p) >= 2:
                    p[0] = _clamp(_finite(p[0]) * ratio, -30.0, 30.0)
                    p[1] = _clamp(_finite(p[1]) * ratio, -30.0, 30.0)
            return True
        size = part.get("size")
        if isinstance(size, list) and len(size) == 3:
            size[0] = _clamp(_finite(size[0]) * ratio, 0.01, 30.0)
            size[1] = _clamp(_finite(size[1]) * ratio, 0.01, 30.0)
            return True
        return False
    size = part.get("size")
    if isinstance(size, list) and len(size) == 3:
        axis_name = _local_axis_name(part)
        for idx, axis_ch in enumerate("XYZ"):
            if axis_ch != axis_name:
                size[idx] = _clamp(_finite(size[idx]) * ratio, 0.01, 30.0)
        return True
    return False


# ---- Robust parameter fit and application ----

def _obs_residual_components(center: np.ndarray, radius: float, cluster: Dict[str, Any],
                             views: Views, height_m: float, bbox_center: np.ndarray,
                             axis_dir: Optional[np.ndarray] = None) -> List[float]:
    vals: List[float] = []
    for obs in cluster["matched"]:
        view = views[obs["view"]]
        u, v, h = _project_px(obs["view"], view, center, height_m, bbox_center)
        r_px = radius * h / height_m
        vals.extend([u - obs["u"], v - obs["v"], r_px - obs["r"]])
    return vals


def _rms(vals: Sequence[float]) -> float:
    if not vals:
        return 0.0
    arr = np.asarray(vals, dtype=float)
    return float(np.sqrt(np.mean(arr * arr)))


def fit_assembly(spec: Dict[str, Any], views: Views, observations: Any,
                 height_m: float, _origin: Optional[np.ndarray] = None,
                 _depth: int = 0) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    if not isinstance(spec, dict) or not isinstance(spec.get("parts"), list) or not spec["parts"]:
        raise FitError("模型规格无效，需要纯部件列表。")
    if spec.get("base"):
        raise FitError("装配拟合只接受纯部件模型，请先移除导入基模。")
    if spec.get("scultaScript"):
        raise FitError("装配拟合只接受纯部件模型，不接受脚本建模数据。")
    if not any(isinstance(p, dict) and p.get("role") == "rotor" for p in spec["parts"]):
        raise FitError("模型缺少可动转子部件，无法进行参数装配拟合。")
    if not isinstance(views, Views):
        raise FitError("三视图输入无效。")
    if not isinstance(observations, (list, tuple)) or not observations:
        raise FitError("三视图中未检测到可靠的转子观测，无法拟合。")

    warnings: List[str] = []
    work, scale_k, h0 = scale_spec_to_height(spec, float(height_m))
    mn0, mx0 = spec_bounds(work)
    bbox_center = (mn0 + mx0) / 2.0
    if _origin is not None:
        bbox_center = np.asarray(_origin, dtype=float).copy()
    clusters = _cluster_rotors(work)
    obs_list = _prepare_observations(observations, views, float(height_m), bbox_center)
    if not obs_list:
        raise FitError("三视图观测无效或置信度过低，缺少可靠约束，无法拟合。")
    matched_total = _match_observations(clusters, obs_list, views, float(height_m), bbox_center, warnings)
    if matched_total == 0:
        raise FitError("三视图观测与模型转子无法建立可靠关联，缺少有效约束。")
    for cluster in clusters:
        _pick_axis_and_direction(cluster)

    observed = [c for c in clusters if c["matched"]]
    if not observed:
        raise FitError("三视图观测与模型转子无法建立可靠关联，缺少有效约束。")

    median_h_px = float(np.median([float(views[k].height) for k in VIEW_KEYS]))
    ppm = median_h_px / float(height_m)
    f_scale = max(1.5, 0.012 * median_h_px)

    params: List[float] = []
    lows: List[float] = []
    highs: List[float] = []
    for ci, cluster in enumerate(clusters):
        if not cluster["matched"]:
            continue
        c = cluster["prior_center"]
        r = cluster["prior_radius"]
        cluster["params"] = (len(params), len(params) + 3)
        delta = max(0.16, 1.5 * r)
        for val, dim in zip(c, (0, 1, 2)):
            lo = max(-100.0, float(val) - delta)
            hi = min(100.0, float(val) + delta)
            params.append(float(val))
            lows.append(lo)
            highs.append(hi)
        params.append(float(r))
        lows.append(max(0.004, 0.35 * r))
        highs.append(min(100.0, max(2.2 * r, r + 0.08)))

    pair_index = {}
    for ci, cluster in enumerate(clusters):
        pair_index[ci] = cluster

    def vec_values(vec: np.ndarray) -> Dict[int, Tuple[np.ndarray, float]]:
        out: Dict[int, Tuple[np.ndarray, float]] = {}
        for ci, cluster in enumerate(clusters):
            if cluster["params"] is None:
                out[ci] = (cluster["prior_center"].copy(), cluster["prior_radius"])
            else:
                a, b = cluster["params"]
                out[ci] = (np.array(vec[a:a + 3], dtype=float), float(vec[b]))
        return out

    def residual(vec: np.ndarray) -> np.ndarray:
        values = vec_values(vec)
        parts: List[float] = []
        for ci, cluster in enumerate(clusters):
            if cluster["params"] is None:
                continue
            center, radius = values[ci]
            parts.extend(_obs_residual_components(center, radius, cluster, views, float(height_m), bbox_center))
            # Support-plane contact: horizontal-axis rotors ride on ground Y=0.
            if cluster["axis"] in ("X", "Z"):
                parts.append((center[1] - radius) * ppm * 4.0)
            else:
                parts.append(max(0.0, -(center[1] - radius + 0.003)) * ppm * 1.0)
            # Weak prior anchor: unobserved coordinates stay at the prior value.
            prior = cluster["prior_center"]
            for k in range(3):
                parts.append((center[k] - prior[k]) * ppm * 0.01)
            parts.append((radius - cluster["prior_radius"]) * ppm * 0.01)
        # Soft mirror symmetry across X=0 when both pair members are observed.
        for ci, cluster in enumerate(clusters):
            cj = cluster.get("pair_with")
            if cj is None or ci > cj:
                continue
            if cluster["params"] is None or clusters[cj]["params"] is None:
                continue
            ca, ra = values[ci]
            cb, rb = values[cj]
            w = 0.5 * ppm
            parts.extend([
                (ca[0] + cb[0]) * w,
                (ca[1] - cb[1]) * w,
                (ca[2] - cb[2]) * w,
                (ra - rb) * w,
            ])
        return np.asarray(parts, dtype=float)

    def obs_rms_for(vec: np.ndarray) -> float:
        values = vec_values(vec)
        comps: List[float] = []
        for ci, cluster in enumerate(clusters):
            if cluster["params"] is None:
                continue
            center, radius = values[ci]
            comps.extend(_obs_residual_components(center, radius, cluster, views, float(height_m), bbox_center))
        return _rms(comps)

    x0 = np.asarray(params, dtype=float)
    if not np.all(np.isfinite(x0)) or len(x0) == 0:
        raise FitError("装配拟合参数无效，无法求解。")
    before_px = obs_rms_for(x0)
    try:
        result = least_squares(
            residual, x0, bounds=(np.asarray(lows), np.asarray(highs)),
            loss="soft_l1", f_scale=f_scale, max_nfev=300,
            xtol=1e-9, ftol=1e-9, gtol=1e-9,
        )
    except Exception as exc:
        raise FitError("装配参数优化失败，请检查三视图观测与模型约束。") from exc
    if not np.all(np.isfinite(result.x)):
        raise FitError("装配参数优化未得到有效结果。")
    after_px = obs_rms_for(result.x)
    if after_px > max(12.0, 0.08 * median_h_px):
        raise FitError("三视图约束残差过大，模型与输入视图可能矛盾，未生成拟合结果。")

    fitted = vec_values(result.x)
    parts = work["parts"]
    old_positions = {i: _center_of(p) for i, p in enumerate(parts)}
    prior_names: List[str] = []
    changed_axes: List[str] = []
    radial_changes: List[str] = []
    moved_any = False
    final_groups: List[Dict[str, Any]] = []

    for ci, cluster in enumerate(clusters):
        members = cluster["members"]
        anchor_idx = cluster["anchor"]
        if cluster["params"] is None:
            source = "prior"
            prior_names.append(cluster["name"])
            # Unobserved groups keep their original height gap and prior source;
            # never force a hovering non-ground brush onto the support plane.
            cluster["final_center"] = _center_of(parts[anchor_idx]).copy()
        else:
            center, rfit = fitted[ci]
            source = cluster["source"]
            if not (0.004 <= rfit <= 100.0):
                raise FitError("拟合得到的转子半径超出允许范围。")
            ratio = float(rfit) / max(1e-6, cluster["prior_radius"])
            if ratio < 0.35 or ratio > 2.8:
                raise FitError("三视图观测的转子半径与模型尺寸相差过大，输入可能矛盾。")
            if abs(ratio - 1.0) > 0.005:
                for idx in members:
                    _scale_cluster_radial(parts[idx], ratio)
                radial_changes.append(f"{cluster['name']}({ratio:.3f}x)")
            axis_dir = cluster["axis_dir"]
            old_anchor = old_positions[anchor_idx]
            for idx in members:
                part = parts[idx]
                oldp = old_positions[idx]
                axial_offset = float(np.dot(oldp - old_anchor, axis_dir))
                newp = np.asarray(center, dtype=float) + axis_dir * axial_offset
                part["position"] = [round(_clamp(float(v), -30.0, 30.0), 6) for v in newp]
                if cluster["changed_axis"]:
                    local_axis = _local_axis_name(part)
                    part["rotation"] = _canonical_rotation(local_axis, axis_dir)
            if float(np.linalg.norm(center - cluster["prior_center"])) > 0.001:
                moved_any = True
            if cluster["changed_axis"]:
                changed_axes.append(f"{cluster['name']}({cluster['prior_axis']}→{cluster['axis']})")

            # Ground-contact micro-adjustment using the delivered part geometry.
            # A fitted radius within the no-scale tolerance differs slightly from
            # the real radius, so the axle height can leave the rotor off Y=0.
            # Translate the whole group equally along Y; reject large conflicts
            # instead of lifting the vehicle or forcing a non-ground part down.
            if cluster["axis"] in ("X", "Z"):
                min_y = min(float(part_world_bounds(parts[idx])[0][1]) for idx in members)
                shift_y = -min_y
                if abs(shift_y) > 1e-9:
                    if abs(shift_y) > 0.01 * float(height_m):
                        raise FitError("转子组接地偏差超出可信微调范围，三视图约束与模型支承面矛盾，未生成拟合结果。")
                    for idx in members:
                        part = parts[idx]
                        pos = _vec3(part.get("position", [0, 0, 0]), "位置")
                        pos[1] = _clamp(float(pos[1]) + shift_y, -30.0, 30.0)
                        part["position"] = [round(float(v), 6) for v in pos]
                    moved_any = True
            cluster["final_center"] = _center_of(parts[anchor_idx]).copy()

        # Compute final group envelope from actual part geometry.
        min_y = min(float(part_world_bounds(parts[idx])[0][1]) for idx in members)
        geom_radius = max(part_radial_extent(parts[idx]) for idx in members)
        center_final = _center_of(parts[anchor_idx])
        gap_mm = (min_y - 0.0) * 1000.0
        if abs(gap_mm) < 1e-6:
            gap_mm = 0.0
        final_groups.append({
            "name": cluster["name"][:100],
            "kind": cluster["kind"],
            "axis": cluster["axis"],
            "centerM": [round(_clamp(float(v), -100.0, 100.0), 6) for v in center_final],
            "radiusM": round(_clamp(float(geom_radius), 0.0, 100.0), 6),
            "gapMm": round(_clamp(float(gap_mm), -100000.0, 100000.0), 3),
            "source": source,
        })

    # Recompute reported RMS from the actually delivered centers and radii
    # (matched observations only), never from pre-scaling optimizer parameters.
    delivered_comps: List[float] = []
    for ci, cluster in enumerate(clusters):
        if cluster["params"] is None:
            continue
        members = cluster["members"]
        center_final = _center_of(parts[cluster["anchor"]])
        geom_radius = max(float(part_radial_extent(parts[idx])) for idx in members)
        delivered_comps.extend(_obs_residual_components(
            center_final, geom_radius, cluster, views, float(height_m), bbox_center))
    after_px = _rms(delivered_comps)

    mn1, mx1 = spec_bounds(work)
    final_center = (mn1 + mx1) / 2.0
    if _depth < 2 and max(abs(float(final_center[0] - bbox_center[0])),
                          abs(float(final_center[2] - bbox_center[2]))) > 0.002:
        # The view horizontal origin is the silhouette bbox center. When prior
        # rotors are rotated off-axis, the input bbox center is biased; refine
        # the reference origin from the fitted multi-part layout once/twice.
        return fit_assembly(spec, views, observations, height_m,
                            _origin=final_center, _depth=_depth + 1)
    size = [max(1e-6, float(mx1[i] - mn1[i])) for i in range(3)]

    # Human-readable warnings (bounded by the shared schema limits).
    if abs(scale_k - 1.0) > 0.01:
        warnings.append(f"模型原始高度 {h0:.4g} m 与目标标高 {float(height_m):.4g} m 不一致，已整体缩放 {scale_k:.4f} 倍。")
    if prior_names:
        shown = "、".join(prior_names[:8])
        if len(prior_names) > 8:
            shown += f" 等 {len(prior_names)} 组"
        warnings.append(f"以下分组缺少可靠视图观测，保留原装配约束并标记 prior：{shown}。")
    if changed_axes:
        shown = "、".join(changed_axes[:8])
        if len(changed_axes) > 8:
            shown += f" 等 {len(changed_axes)} 组"
        warnings.append(f"以下分组轴向与先验不一致，已按视图证据修正并保留转向符号：{shown}。")
    if radial_changes:
        shown = "、".join(radial_changes[:8])
        if len(radial_changes) > 8:
            shown += f" 等 {len(radial_changes)} 组"
        warnings.append(f"已按视图观测缩放转子径向尺寸：{shown}。")
    if moved_any:
        warnings.append("已按三视图约束修正转子中心位置、同轴关系与接地间隙。")
    warnings.append("beforePx/afterPx 仅为已匹配约束的像素 RMS，不代表全图质量；旋转轴仅表示轴线，旋向未知。")
    # Deduplicate, sanitize length and cap.
    clean: List[str] = []
    seen = set()
    for w in warnings:
        s = "".join(ch for ch in str(w) if ch >= " " and ch not in "\x7f")[:500]
        if s and s not in seen:
            seen.add(s)
            clean.append(s)
        if len(clean) >= 64:
            break

    report = {
        "sizeM": [round(float(v), 6) for v in size],
        "beforePx": round(float(before_px), 4),
        "afterPx": round(float(after_px), 4),
        "groups": final_groups[:120],
        "warnings": clean,
    }
    return work, report


# ---- Request validation and CLI ----

HEX64 = set("0123456789abcdef")


def _sweep_overlap_warnings(groups: Any, height_m: float) -> List[str]:
    """Motion-envelope overlap risks for coplanar, same-axis rotor groups."""
    items: List[Tuple[str, str, str, np.ndarray, float]] = []
    for g in groups if isinstance(groups, list) else []:
        if not isinstance(g, dict) or g.get("source") == "prior":
            continue
        kind, axis = g.get("kind"), g.get("axis")
        center = g.get("centerM")
        radius = _finite(g.get("radiusM"), 0.0)
        if kind not in KINDS or axis not in ("X", "Z") or radius <= 0.0:
            continue
        if not isinstance(center, (list, tuple)) or len(center) != 3:
            continue
        c = np.array([_finite(v, float("nan")) for v in center], dtype=float)
        if not np.all(np.isfinite(c)):
            continue
        items.append((str(g.get("name") or kind), str(kind), str(axis), c, radius))
    plane_tol = max(0.002, 0.01 * max(0.05, _finite(height_m, 0.0)))
    out: List[str] = []
    for i in range(len(items)):
        for j in range(i + 1, len(items)):
            ni, ki, ai, ci, ri = items[i]
            nj, kj, aj, cj, rj = items[j]
            if ki != kj or ai != aj:
                continue
            if ai == "X":
                # Mirrored wheels sit on opposite X planes; same-axis X pairs need same plane.
                if ci[0] * cj[0] < 0.0 and min(abs(ci[0]), abs(cj[0])) > plane_tol:
                    continue
                axial = abs(float(ci[0] - cj[0]))
                p0, p1 = 1, 2
            else:
                axial = abs(float(ci[2] - cj[2]))
                p0, p1 = 0, 1
            if axial > plane_tol:
                continue
            dist = float(math.hypot(float(ci[p0] - cj[p0]), float(ci[p1] - cj[p1])))
            overlap = ri + rj - dist
            if overlap <= max(0.0015, 0.02 * min(ri, rj)):
                continue
            label = "刷盘" if ki == "brush" else "车轮"
            msg = (f"【警告】{label}「{ni}」与「{nj}」的旋转范围重叠约 {overlap * 1000.0:.1f} mm"
                   f"（同轴向 {ai}、同工作平面相邻的推定运动包络）。请核对间距；"
                   "此项为包络风险提示，不代表已确认碰撞。")
            s = "".join(ch for ch in msg if ch >= " " and ch != "\x7f")[:500]
            if s and s not in out:
                out.append(s)
            if len(out) >= 8:
                return out
    return out


def _check_id(value: Any, label: str) -> None:
    if not isinstance(value, str) or len(value) != 64 or any(ch not in HEX64 for ch in value):
        raise FitError(f"{label}编号无效。")


def validate_request(request: Any) -> Dict[str, Any]:
    if not isinstance(request, dict):
        raise FitError("装配拟合请求格式无效。")
    if "source" in request:
        if request.get("source") != "views":
            raise FitError("装配拟合请求来源无效。")
        allowed = {"source", "name", "views", "heightM", "detail", "densityEnabled"}
        if set(request.keys()) - allowed:
            raise FitError("装配拟合请求包含未知字段。")
        if "densityEnabled" in request and not isinstance(request.get("densityEnabled"), bool):
            raise FitError("densityEnabled 需为布尔值。")
        name = request.get("name")
        if not isinstance(name, str) or not (1 <= len(name.strip()) <= 40):
            raise FitError("名称需为 1-40 字。")
        try:
            height = check_height(request.get("heightM"))
        except ReconError as exc:
            raise FitError(exc.message) from exc
        if not (0.05 <= height <= 5.0):
            raise FitError("高度需在 0.05-5 米之间。")
        try:
            check_detail(request.get("detail"))
        except ReconError as exc:
            raise FitError(exc.message) from exc
        views = request.get("views")
        if not isinstance(views, dict):
            raise FitError("三视图参数无效。")
        keys = set(views.keys())
        if keys == {"sheet"}:
            _check_id(views.get("sheet"), "三视图")
        elif keys == {"front", "left", "back"}:
            for key, label in (("front", "正面图"), ("left", "左侧图"), ("back", "背面图")):
                _check_id(views.get(key), label)
        else:
            raise FitError("三视图需为一张三格图或正面、左侧、背面三张分图。")
        return request
    name = request.get("name")
    if not isinstance(name, str) or not (1 <= len(name.strip()) <= 40):
        raise FitError("名称需为 1-40 字。")
    spec = request.get("spec")
    if not isinstance(spec, dict):
        raise FitError("模型规格无效。")
    if spec.get("base"):
        raise FitError("装配拟合只接受纯部件模型，请先移除导入基模。")
    if spec.get("scultaScript"):
        raise FitError("装配拟合只接受纯部件模型，不接受脚本建模数据。")
    parts = spec.get("parts")
    if not isinstance(parts, list) or not (1 <= len(parts) <= 120):
        raise FitError("模型必须包含 1 到 120 个纯部件。")
    if not any(isinstance(p, dict) and p.get("role") == "rotor" for p in parts):
        raise FitError("模型缺少可动转子部件，无法进行参数装配拟合。")
    for p in parts:
        if not isinstance(p, dict):
            raise FitError("模型部件格式无效。")
        if not isinstance(p.get("name"), str) or not p["name"]:
            raise FitError("模型部件缺少名称。")
        if not isinstance(p.get("shape"), str):
            raise FitError("模型部件缺少形状。")
    try:
        height = check_height(request.get("heightM"))
    except ReconError as exc:
        raise FitError(exc.message) from exc
    try:
        check_detail(request.get("detail"))
    except ReconError as exc:
        raise FitError(exc.message) from exc
    views = request.get("views")
    if not isinstance(views, dict):
        raise FitError("三视图参数无效。")
    keys = set(views.keys())
    if keys == {"sheet"}:
        _check_id(views.get("sheet"), "三视图")
    elif keys == {"front", "left", "back"}:
        for key, label in (("front", "正面图"), ("left", "左侧图"), ("back", "背面图")):
            _check_id(views.get(key), label)
    else:
        raise FitError("三视图需为一张三格图或正面、左侧、背面三张分图。")
    if set(request.keys()) - {"name", "spec", "views", "heightM", "detail"}:
        raise FitError("装配拟合请求包含未知字段。")
    return request


def _load_views_from_cli(args: argparse.Namespace, request: Dict[str, Any]) -> Views:
    views_ids = request["views"]
    if "sheet" in views_ids:
        if not args.sheet or args.front or args.left or args.back:
            raise FitError("三视图输入方式与请求不一致。")
    else:
        if not (args.front and args.left and args.back) or args.sheet:
            raise FitError("三视图输入方式与请求不一致。")
    require_structure = bool(getattr(args, "require_structure", False))
    if require_structure and "sheet" not in views_ids:
        raise FitError("请生成或导入一张6列×5行的30格结构设计稿。")
    ns = argparse.Namespace(sheet=args.sheet, front=args.front, left=args.left, back=args.back)
    try:
        if require_structure:
            return load_views(ns, require_structure=True)
        return load_views(ns)
    except ReconError as exc:
        raise FitError(exc.message) from exc
    except Exception as exc:
        raise FitError("三视图读取失败，请检查白底图片、尺寸与视角顺序。") from exc


def _run_detector(views: Views) -> Any:
    try:
        from assembly_detect import detect  # type: ignore
    except Exception as exc:
        raise FitError("三视图转子测量模块不可用，无法提取观测。") from exc
    if not callable(detect):
        raise FitError("三视图转子测量模块不可用，无法提取观测。")
    try:
        return detect(views)
    except ReconError as exc:
        raise FitError(exc.message) from exc
    except FitError:
        raise
    except Exception as exc:
        raise FitError("三视图转子观测提取失败，请检查视图内容。") from exc


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--request")
    parser.add_argument("--sheet")
    parser.add_argument("--require-structure", action="store_true")
    parser.add_argument("--front")
    parser.add_argument("--left")
    parser.add_argument("--back")
    try:
        try:
            args = parser.parse_args(argv)
        except SystemExit:
            raise FitError("命令行参数无效，需要 --request 以及 --sheet 或 --front/--left/--back。")
        if not args.request:
            raise FitError("缺少 --request 装配请求文件。")
        try:
            raw = Path(args.request).read_text(encoding="utf-8")
        except Exception as exc:
            raise FitError("无法读取装配请求文件。") from exc
        if len(raw) > 8 * 1024 * 1024:
            raise FitError("装配请求文件过大。")
        try:
            request = json.loads(raw)
        except Exception as exc:
            raise FitError("装配请求文件不是有效 JSON。") from exc
        request = validate_request(request)
        views = _load_views_from_cli(args, request)
        observations = _run_detector(views)
        if request.get("source") == "views":
            try:
                from seed_parts import SeedError, build_seed_spec  # type: ignore
            except Exception as exc:
                raise FitError("无模板三视图重建模块不可用，无法生成模型。") from exc
            try:
                seed = build_seed_spec(views, observations, float(request["heightM"]))
            except SeedError as exc:
                raise FitError(exc.message) from exc
            except ReconError as exc:
                raise FitError(exc.message) from exc
            if not isinstance(seed, dict) or not isinstance(seed.get("spec"), dict):
                raise FitError("无模板三视图重建结果格式无效。")
            fit_obs = seed.get("fit_observations") or observations
            spec, report = fit_assembly(seed["spec"], views, fit_obs, float(request["heightM"]))
            density_enabled = request.get("detail") == "ultra" or request.get("densityEnabled") is True
            if density_enabled and getattr(views, "plans", None):
                try:
                    from pixel_density import apply_density_hints  # type: ignore
                except ImportError:
                    report.setdefault("warnings", []).append(
                        "【警告】像素密度提示模块不可用，未写入 densityHint。"
                    )
                else:
                    try:
                        apply_density_hints(spec, views, float(request["heightM"]))
                    except Exception as exc:
                        report.setdefault("warnings", []).append(
                            f"【警告】像素密度提示计算失败，未写入 densityHint（{type(exc).__name__}）。"
                        )
            merged: List[str] = []
            seen = set()
            for w in list(report.get("warnings") or []) + list(seed.get("warnings") or []):
                s = "".join(ch for ch in str(w) if ch >= " " and ch != "\x7f")[:500]
                if s and s not in seen and len(merged) < 64:
                    seen.add(s)
                    merged.append(s)
            risks = _sweep_overlap_warnings(report.get("groups"), float(request["heightM"]))
            report["warnings"] = (risks + merged)[:64]
        else:
            spec, report = fit_assembly(request["spec"], views, observations, float(request["heightM"]))
        payload = {"spec": spec, "report": report}
        sys.stdout.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")))
        sys.stdout.write("\n")
        return 0
    except FitError as exc:
        sys.stdout.write(json.dumps({"error": exc.message}, ensure_ascii=False))
        sys.stdout.write("\n")
        return 2
    except ReconError as exc:
        sys.stdout.write(json.dumps({"error": exc.message}, ensure_ascii=False))
        sys.stdout.write("\n")
        return 2
    except Exception as exc:
        if os.environ.get("VMAKER_ASSEMBLY_DEBUG"):
            import traceback
            traceback.print_exc(file=sys.stderr)
        sys.stdout.write(json.dumps({"error": "装配拟合内部错误，未生成模型。"}, ensure_ascii=False))
        sys.stdout.write("\n")
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
