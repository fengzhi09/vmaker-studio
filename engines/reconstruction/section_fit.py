"""Refine 内部结构 modules with longitudinal/transverse sections + right-view check.

Active only when views.plans carries the 3x3 sheet keys (longitudinal / transverse /
right); legacy inputs return unchanged with no warnings.  Coordinates: +Y up, front
+Z, left -X, meters.  Longitudinal (from left): image right=+Z, vertical=Y.
Transverse (from front): image right=+X, vertical=Y.  Right view (from +X):
image right=-Z; it is mirrored and compared with the left-view silhouette.
"""
from __future__ import annotations

import copy
import math
import types
from typing import Any, Dict, List, Optional, Sequence, Tuple

import cv2
import numpy as np

import plan_parts as pp

SECTION_KEYS = ("longitudinal", "transverse", "right")
LONGITUDINAL, TRANSVERSE = "longitudinal", "transverse"
MIN_PART_SIZE = 0.01
FRAME_FRAC = 0.03
COLOR_LAB_TOL = 24.0
MATCH_IOU = 0.45
MATCH_CENTER = 0.35
MATCH_RATIO = 2.2
SHELL_MARGIN_FRAC = 0.01
SHELL_AXIS_TOL = 0.99
AXIS_ALIGN_MIN = 0.7


def _rgb(hexstr: Any) -> Optional[Tuple[int, int, int]]:
    s = str(hexstr or "").strip().lower()
    if len(s) != 7 or s[0] != "#":
        return None
    try:
        return int(s[1:3], 16), int(s[3:5], 16), int(s[5:7], 16)
    except ValueError:
        return None


def _lab_hsv(rgb: Sequence[int]) -> Tuple[np.ndarray, np.ndarray]:
    arr = np.uint8([[[int(rgb[0]), int(rgb[1]), int(rgb[2])]]])
    lab = cv2.cvtColor(arr, cv2.COLOR_RGB2LAB).astype(float)[0, 0]
    hsv = cv2.cvtColor(arr, cv2.COLOR_RGB2HSV).astype(float)[0, 0]
    return lab, hsv


def _color_match(a: Any, b: Any) -> Optional[float]:
    ca, cb = _rgb(a), _rgb(b)
    if ca is None or cb is None:
        return None
    la, ha = _lab_hsv(ca)
    lb, hb = _lab_hsv(cb)
    dl = float(np.linalg.norm(la - lb))
    dh = abs(float(ha[0] - hb[0]))
    dh = min(dh, 180.0 - dh)
    hue_ok = (ha[1] >= 45 and hb[1] >= 45 and dh <= 12
              and abs(ha[1] - hb[1]) <= 70 and abs(ha[2] - hb[2]) <= 70)
    if dl <= COLOR_LAB_TOL or hue_ok:
        return min(dl, COLOR_LAB_TOL)
    return None


def _view_ok(view: Any) -> bool:
    rgb = getattr(view, "rgb", None)
    mask = getattr(view, "mask", None)
    if rgb is None or mask is None or getattr(rgb, "ndim", 0) != 3 or getattr(mask, "ndim", 0) != 2:
        return False
    if rgb.shape[2] < 3 or mask.shape != tuple(rgb.shape[:2]) or not bool(np.asarray(mask).any()):
        return False
    try:
        return float(view.x1) > float(view.x0) and float(view.y1) > float(view.y0)
    except Exception:
        return False


def _cx(view: Any) -> float:
    return float(getattr(view, "cx", 0.5 * (float(view.x0) + float(view.x1))))


def _wpx(view: Any) -> float:
    return max(1.0, float(view.x1) - float(view.x0))


def _hpx(view: Any) -> float:
    h = getattr(view, "height", None)
    if h is None:
        h = float(view.y1) - float(view.y0)
    return max(1.0, float(h))


def _bottom(view: Any) -> float:
    b = getattr(view, "bottom", None)
    return float(b) if b is not None else float(view.y1)


def _base_view(views: Any, key: str) -> Any:
    try:
        return views[key]
    except Exception:
        inner = getattr(views, "views", None)
        if isinstance(inner, dict) and key in inner:
            return inner[key]
        raise


def _wd(views: Any, h: float) -> Tuple[Optional[float], Optional[float]]:
    try:
        f, l = _base_view(views, "front"), _base_view(views, "left")
        fw, fh = float(f.x1) - float(f.x0), float(f.height)
        lw, lh = float(l.x1) - float(l.x0), float(l.height)
    except Exception:
        return None, None
    if min(fw, fh, lw, lh) <= 1e-6:
        return None, None
    W, D = h * fw / fh, h * lw / lh
    if not (0.01 <= W <= 30.0 and 0.01 <= D <= 30.0):
        return None, None
    return W, D


def _inner_view(view: Any) -> Tuple[Optional[Any], float]:
    rgb = np.asarray(view.rgb)[:, :, :3].astype(np.uint8)
    mask = np.asarray(view.mask).astype(bool)
    dist = cv2.distanceTransform(mask.astype(np.uint8), cv2.DIST_L2, 5)
    limit = max(2.0, FRAME_FRAC * min(_wpx(view), _hpx(view)))
    inner = mask & (dist > limit)
    if int(inner.sum()) < 32:
        return None, limit
    stripped = rgb.copy()
    stripped[~inner] = (255, 255, 255)
    return types.SimpleNamespace(rgb=stripped, mask=inner, key=getattr(view, "key", "section")), limit


def _regions(view: Any, key: str, W: float, D: float, h: float) -> Tuple[List[Dict[str, Any]], List[str], bool]:
    label = "纵剖" if key == LONGITUDINAL else "横剖"
    inner, limit = _inner_view(view)
    if inner is None:
        return [], [f"【{label}-证据不足】去外框（{limit:.1f}px）后内部像素不足，未测到内部结构色块。"], False
    try:
        from plan_regions import plan_regions
        raw = plan_regions(inner, "inside")
    except Exception:
        raw = None
    if not isinstance(raw, (list, tuple)):
        return [], [f"【{label}-拒绝依据】区域分割不可用，未采用其测量。"], False
    notes: List[str] = []
    w_px, h_px = _wpx(view), _hpx(view)
    phys = (D if key == LONGITUDINAL else W) / max(1e-9, h)
    ratio = (w_px / h_px) / max(1e-9, phys)
    if ratio < 0.55 or ratio > 1.8:
        return [], [f"【{label}-拒绝依据】轮廓宽高比 {w_px / h_px:.3f} 与物理比值 {phys:.3f} "
                     f"相差 {abs(ratio - 1.0) * 100:.0f}%（超 45%/80%），比例不一致，未采用其测量。"], False
    if abs(ratio - 1.0) > 0.15:
        notes.append(f"【{label}-核查】轮廓宽高比与物理比值偏差 {abs(ratio - 1.0) * 100:.0f}%，"
                     f"改用分轴标定换算 Y 与 {'Z' if key == LONGITUDINAL else 'X'}。")
    sc_h = h / h_px
    sc_a = (D if key == LONGITUDINAL else W) / w_px
    cx, bottom = _cx(view), _bottom(view)
    regs: List[Dict[str, Any]] = []
    for r in raw:
        if not isinstance(r, dict):
            continue
        u, v, rw, rh = (pp._finite(r.get(k)) for k in ("u", "v", "width", "height"))
        if None in (u, v, rw, rh) or rw <= 0 or rh <= 0:
            continue
        a_c = (u - cx) * sc_a
        a_half = 0.5 * rw * sc_a
        y_c = (bottom - v) * sc_h
        y_half = 0.5 * rh * sc_h
        regs.append({"color": r.get("color"), "a0": a_c - a_half, "a1": a_c + a_half,
                     "y0": y_c - y_half, "y1": y_c + y_half, "y_c": y_c, "thk": 2.0 * y_half})
    if not regs:
        notes.append(f"【{label}-证据不足】去外框后未分割出可用对比色块。")
    return regs, notes, True


def _match_region(regs: Sequence[Dict[str, Any]], color: Any,
                  axis: Tuple[float, float]) -> Optional[Dict[str, Any]]:
    a0, a1 = axis
    span_m = max(1e-9, a1 - a0)
    best, best_score = None, 1e18
    for r in regs:
        cd = _color_match(color, r["color"])
        if cd is None:
            continue
        r0, r1 = float(r["a0"]), float(r["a1"])
        inter = max(0.0, min(a1, r1) - max(a0, r0))
        union = max(a1, r1) - min(a0, r0)
        if union <= 1e-9:
            continue
        iou = inter / union
        span_r = max(1e-9, r1 - r0)
        ratio = max(span_m, span_r) / min(span_m, span_r)
        cerr = abs(0.5 * (a0 + a1) - 0.5 * (r0 + r1)) / max(span_m, span_r)
        if iou < MATCH_IOU or ratio > MATCH_RATIO or cerr > MATCH_CENTER:
            continue
        score = cd * 0.2 + (1.0 - iou) * 10.0 + cerr * 5.0 + math.log(ratio)
        if score < best_score:
            best, best_score = r, score
    return best


def _usable_bounds(parts: Sequence[Dict[str, Any]], h: float) -> Optional[Tuple[float, float, float]]:
    sb = pp._shell_bounds(parts)
    if sb is None:
        return None
    lo, hi = sb
    span = hi - lo
    ground = max(0.012, 0.05 * h)
    y_lo = max(float(lo[1]) + max(0.012, 0.05 * float(span[1])), ground)
    y_hi = float(hi[1]) - max(0.01, 0.08 * float(span[1]))
    if y_hi - y_lo < MIN_PART_SIZE:
        return None
    return y_lo, y_hi, ground


def _candidate_part(part: Dict[str, Any], bounds: Tuple[np.ndarray, np.ndarray],
                    new_y0: float, new_y1: float) -> Tuple[Optional[Dict[str, Any]], str]:
    lo, hi = bounds
    old_span = max(1e-9, float(hi[1] - lo[1]))
    new_span = new_y1 - new_y0
    if new_span < MIN_PART_SIZE - 1e-9:
        return None, f"校正厚度 {new_span:.4f}m 小于 {MIN_PART_SIZE}m 下限"
    rot = [pp._finite(v, 0.0) or 0.0 for v in (part.get("rotation") or [0, 0, 0])[:3]]
    R = pp._rot_matrix(rot)
    map_row = np.abs(R[1, :])
    j = int(np.argmax(map_row))
    if float(map_row[j]) < 0.7:
        return None, "部件旋转非轴对齐，无法安全校正 Y/厚度"
    cand = copy.deepcopy(part)
    size = [abs(pp._finite(v, 1.0) or 1.0) for v in (part.get("size") or [1, 1, 1])[:3]]
    size[j] = max(MIN_PART_SIZE, size[j] * new_span / old_span)
    cand["size"] = [round(float(v), 6) for v in size]
    pos = [pp._finite(v, 0.0) or 0.0 for v in (part.get("position") or [0, 0, 0])[:3]]
    old_yc = 0.5 * (float(lo[1]) + float(hi[1]))
    pos[1] = pos[1] + (0.5 * (new_y0 + new_y1) - old_yc)
    cand["position"] = [round(float(v), 6) for v in pos]
    cb = pp._part_bounds(cand)
    if abs(float(cb[1][1] - cb[0][1]) - new_span) > max(0.002, 0.03 * new_span):
        return None, "校正后包围盒与测量厚度不符"
    return cand, ""


def _free_intervals(part: Dict[str, Any], lo: np.ndarray, hi: np.ndarray,
                    parts: Sequence[Dict[str, Any]], usable: Tuple[float, float, float]) -> List[Tuple[float, float]]:
    y_lo, y_hi, _ = usable
    x0, x1, z0, z1 = float(lo[0]), float(hi[0]), float(lo[2]), float(hi[2])
    intervals = [(y_lo, y_hi)]
    for other in parts:
        if other is part or not pp._is_obstacle_for_interior(other):
            continue
        ob = pp._part_bounds(other)
        if ob[1][0] <= x0 or ob[0][0] >= x1 or ob[1][2] <= z0 or ob[0][2] >= z1:
            continue
        oy0, oy1 = float(ob[0][1]), float(ob[1][1])
        if oy1 <= y_lo or oy0 >= y_hi:
            continue
        nxt: List[Tuple[float, float]] = []
        for a, c in intervals:
            if oy1 <= a or oy0 >= c:
                nxt.append((a, c))
            else:
                if oy0 > a:
                    nxt.append((a, min(c, oy0)))
                if oy1 < c:
                    nxt.append((max(a, oy1), c))
        intervals = nxt
    return intervals


def _check_fit(part: Dict[str, Any], bounds: Tuple[np.ndarray, np.ndarray],
               new_y0: float, new_y1: float, parts: Sequence[Dict[str, Any]],
               h: float, usable: Optional[Tuple[float, float, float]]) -> Tuple[Optional[Dict[str, Any]], str]:
    if usable is None:
        return None, "缺少壳体包络，无法保证不出壳"
    y_lo, y_hi, ground = usable
    if new_y0 < y_lo - 1e-6 or new_y1 > y_hi + 1e-6 or new_y0 <= ground - 1e-6:
        return None, (f"校正后 y[{new_y0:.3f},{new_y1:.3f}] 超出壳内可用安装/支承范围 "
                      f"[{y_lo:.3f},{y_hi:.3f}]（出壳或离开支承范围）")
    cand, err = _candidate_part(part, bounds, new_y0, new_y1)
    if cand is None:
        return None, err
    lo, hi = bounds
    cb = pp._part_bounds(cand)
    for other in parts:
        if other is part or not pp._is_obstacle_for_interior(other):
            continue
        ob = pp._part_bounds(other)
        if not pp._overlaps(cb, ob, gap=0.0):
            continue
        nm, gp = str(other.get("name", "")), str(other.get("group", ""))
        if pp._is_tire(other) or "轮" in nm or gp.endswith("车轮"):
            return None, f"校正后与车轮“{nm}”干涉（碰轮）"
        return None, f"校正后与“{nm}”干涉，离开可用支承空间"
    intervals = _free_intervals(part, lo, hi, parts, usable)
    old_yc = 0.5 * (float(lo[1]) + float(hi[1]))
    target = next(((a, c) for a, c in intervals if a - 1e-6 <= old_yc <= c + 1e-6), None)
    if target is not None and (new_y0 < target[0] - 1e-6 or new_y1 > target[1] + 1e-6):
        return None, (f"校正后 y[{new_y0:.3f},{new_y1:.3f}] 离开原支承/安装区间 "
                      f"[{target[0]:.3f},{target[1]:.3f}]")
    return cand, ""


def _shell_xz_profile(part: Dict[str, Any]) -> Optional[Tuple[List[Tuple[float, float]], Tuple[float, float], float]]:
    if not isinstance(part, dict) or part.get("shape") != "extrude":
        return None
    if str(part.get("group", "")) != "shell" or not pp._is_shell_extrude(part):
        return None
    pts = pp._profile(part)
    if not pts:
        return None
    size = [abs(pp._finite(v, 1.0) or 1.0) for v in (part.get("size") or [1, 1, 1])[:3]]
    while len(size) < 3:
        size.append(1.0)
    if abs(size[0] - 1.0) > 1e-6 or abs(size[1] - 1.0) > 1e-6:
        return None
    rot = [pp._finite(v, 0.0) or 0.0 for v in (part.get("rotation") or [0, 0, 0])[:3]]
    while len(rot) < 3:
        rot.append(0.0)
    R = pp._rot_matrix(rot)
    axis = R @ np.array([0.0, 0.0, 1.0])
    if abs(float(axis[1])) < SHELL_AXIS_TOL:
        return None
    raw_pos = part.get("position") or [0, 0, 0]
    pos = np.array([float(pp._finite(raw_pos[i], 0.0) or 0.0) if i < len(raw_pos) else 0.0
                    for i in range(3)], dtype=float)
    poly: List[Tuple[float, float]] = []
    for x, y in pts:
        q = pos + R @ np.array([float(x), float(y), 0.0])
        poly.append((float(q[0]), float(q[2])))
    if len(poly) < 3:
        return None
    xs = [q[0] for q in poly]
    width = max(xs) - min(xs)
    if width <= 1e-9:
        return None
    half = 0.5 * max(0.01, size[2]) * abs(float(axis[1]))
    return poly, (float(pos[1]) - half, float(pos[1]) + half), width


def _slice_x_bounds(poly: Sequence[Tuple[float, float]], z: float) -> Optional[Tuple[float, float]]:
    xs: List[float] = []
    n = len(poly)
    for i in range(n):
        x1, z1 = poly[i]
        x2, z2 = poly[(i + 1) % n]
        if (z1 <= z < z2) or (z2 <= z < z1):
            t = (z - z1) / (z2 - z1)
            xs.append(x1 + t * (x2 - x1))
    if len(xs) < 2:
        return None
    return min(xs), max(xs)


def _profile_x_bounds(poly: Sequence[Tuple[float, float]],
                      z0: float, z1: float) -> Optional[Tuple[float, float]]:
    zs = [z0, z1] + [z for _, z in poly if z0 < z < z1]
    zs = sorted(set(zs))
    samples: List[float] = []
    for i, z in enumerate(zs):
        samples.append(z)
        if i + 1 < len(zs):
            samples.append(0.5 * (z + zs[i + 1]))
    left, right = -math.inf, math.inf
    for z in samples:
        b = _slice_x_bounds(poly, z)
        if b is None:
            for eps in (1e-7, -1e-7):
                zz = min(z1, max(z0, z + eps))
                b = _slice_x_bounds(poly, zz)
                if b is not None:
                    break
        if b is None:
            return None
        left = max(left, float(b[0]))
        right = min(right, float(b[1]))
    if not (math.isfinite(left) and math.isfinite(right)) or right <= left:
        return None
    return left, right


def _x_axis_index(part: Dict[str, Any]) -> Optional[int]:
    rot = [pp._finite(v, 0.0) or 0.0 for v in (part.get("rotation") or [0, 0, 0])[:3]]
    while len(rot) < 3:
        rot.append(0.0)
    row = np.abs(pp._rot_matrix(rot)[0, :])
    j = int(np.argmax(row))
    return j if float(row[j]) >= AXIS_ALIGN_MIN else None


def _candidate_x_part(part: Dict[str, Any], lo: np.ndarray, hi: np.ndarray,
                      center_x: float, width_x: float) -> Tuple[Optional[Dict[str, Any]], str]:
    old_w = float(hi[0] - lo[0])
    if old_w <= 1e-9:
        return None, "部件 X 尺寸无效"
    j = _x_axis_index(part)
    if j is None:
        return None, "部件旋转非轴对齐，无法安全校正 X/宽度"
    cand = copy.deepcopy(part)
    size = [abs(pp._finite(v, 1.0) or 1.0) for v in (part.get("size") or [1, 1, 1])[:3]]
    while len(size) < 3:
        size.append(1.0)
    size[j] = max(MIN_PART_SIZE, size[j] * width_x / old_w)
    cand["size"] = [round(float(v), 6) for v in size]
    pos = [pp._finite(v, 0.0) or 0.0 for v in (part.get("position") or [0, 0, 0])[:3]]
    while len(pos) < 3:
        pos.append(0.0)
    pos[0] += center_x - 0.5 * (float(lo[0]) + float(hi[0]))
    cand["position"] = [round(float(v), 6) for v in pos]
    cb = pp._part_bounds(cand)
    new_w = float(cb[1][0] - cb[0][0])
    if abs(new_w - width_x) > max(0.002, 0.03 * max(width_x, 1e-6)):
        return None, "校正后包围盒与目标宽度不符"
    return cand, ""


def _free_x_intervals(c_lo: float, c_hi: float, hx: float,
                      y0: float, y1: float, z0: float, z1: float,
                      obstacles: Sequence[Tuple[np.ndarray, np.ndarray]]) -> List[Tuple[float, float]]:
    intervals: List[Tuple[float, float]] = [(c_lo, c_hi)]
    for ob in obstacles:
        if ob[1][1] <= y0 or ob[0][1] >= y1 or ob[1][2] <= z0 or ob[0][2] >= z1:
            continue
        f0 = float(ob[0][0]) - hx
        f1 = float(ob[1][0]) + hx
        nxt: List[Tuple[float, float]] = []
        for a, b in intervals:
            if f1 <= a or f0 >= b:
                nxt.append((a, b))
            else:
                if f0 > a:
                    nxt.append((a, min(b, f0)))
                if f1 < b:
                    nxt.append((max(a, f1), b))
        intervals = [(a, b) for a, b in nxt if b >= a - 1e-12]
        if not intervals:
            break
    return intervals


def _fit_shell_envelopes(parts: Sequence[Dict[str, Any]], modules: Sequence[Dict[str, Any]],
                         warnings: List[str]) -> None:
    shells = []
    for q in parts:
        info = _shell_xz_profile(q)
        if info is not None:
            shells.append(info)
    if not shells:
        return
    for p in modules:
        bounds = pp._part_bounds(p)
        lo, hi = bounds
        x0, x1 = float(lo[0]), float(hi[0])
        y0, y1 = float(lo[1]), float(hi[1])
        z0, z1 = float(lo[2]), float(hi[2])
        left, right = -math.inf, math.inf
        widths: List[float] = []
        incomplete = False
        for poly, (sy0, sy1), sw in shells:
            if min(y1, sy1) - max(y0, sy0) <= 1e-6:
                continue
            b = _profile_x_bounds(poly, z0, z1)
            if b is None:
                incomplete = True
                continue
            left = max(left, float(b[0]))
            right = min(right, float(b[1]))
            widths.append(sw)
        if not widths:
            if incomplete:
                warnings.append(f"【剖面-包络】{p.get('name')} 无法修复：内部件 Z 范围超出壳体剖面轮廓，"
                                f"保留原位置 X=[{x0:.3f},{x1:.3f}]m。")
            continue
        if incomplete:
            warnings.append(f"【剖面-包络】{p.get('name')} 无法修复：壳体剖面在内部件 Z 范围不完整，"
                            f"保留原位置 X=[{x0:.3f},{x1:.3f}]m。")
            continue
        margin = SHELL_MARGIN_FRAC * max(widths)
        safe_lo, safe_hi = left + margin, right - margin
        if x0 >= safe_lo - 1e-6 and x1 <= safe_hi + 1e-6:
            continue
        if safe_hi - safe_lo < MIN_PART_SIZE - 1e-9:
            warnings.append(f"【剖面-包络】{p.get('name')} 无法修复：轮槽最窄净空 "
                            f"{safe_hi - safe_lo:.3f}m 小于部件下限 {MIN_PART_SIZE}m，"
                            f"保留原位置 X=[{x0:.3f},{x1:.3f}]m。")
            continue
        obstacles = [pp._part_bounds(o) for o in parts
                     if o is not p and isinstance(o, dict) and pp._is_obstacle_for_interior(o)]
        old_w = x1 - x0
        old_xc = 0.5 * (x0 + x1)
        max_width = safe_hi - safe_lo
        w_cur = min(old_w, max_width)
        found: Optional[Dict[str, Any]] = None
        last_err = "壳体轮槽净空或相邻件限制，无可用安装空间"
        while w_cur >= MIN_PART_SIZE - 1e-9:
            hx = 0.5 * w_cur
            free = _free_x_intervals(safe_lo + hx, safe_hi - hx, hx,
                                     y0, y1, z0, z1, obstacles)
            if free:
                best_c, best_key = None, None
                for a, b in free:
                    c = min(max(old_xc, a), b)
                    key = (abs(c - old_xc), abs(c))
                    if best_key is None or key < best_key:
                        best_c, best_key = c, key
                cand, err = _candidate_x_part(p, lo, hi, float(best_c), w_cur)
                if cand is None:
                    last_err = err or last_err
                    if "旋转" in last_err:
                        break
                else:
                    cb = pp._part_bounds(cand)
                    if (float(cb[0][0]) >= safe_lo - 5e-5 and float(cb[1][0]) <= safe_hi + 5e-5
                            and not any(pp._overlaps(cb, ob, gap=0.0) for ob in obstacles)):
                        found = cand
                        break
                    last_err = "校正后仍与相邻件干涉或超出轮槽净空"
            w_cur *= 0.92
        if found is None:
            warnings.append(f"【剖面-包络】{p.get('name')} 无法修复：{last_err}；"
                            f"保留原位置 X=[{x0:.3f},{x1:.3f}]m。")
            continue
        cb = pp._part_bounds(found)
        new_x0, new_x1 = float(cb[0][0]), float(cb[1][0])
        new_w = new_x1 - new_x0
        new_xc = 0.5 * (new_x0 + new_x1)
        how: List[str] = []
        if new_w < old_w - 1e-5:
            how.append(f"宽度按比例微缩 {old_w:.3f}->{new_w:.3f}m")
        if abs(new_xc - old_xc) > 1e-5:
            how.append(f"向中线平移 {new_xc - old_xc:+.3f}m")
        if not how:
            how.append("校正 X")
        warnings.append(f"【剖面-包络】{p.get('name')} 按轮槽最窄 X=[{left:.3f},{right:.3f}]m "
                        f"留 {margin:.3f}m 间距校正：X=[{x0:.3f},{x1:.3f}]m -> "
                        f"[{new_x0:.3f},{new_x1:.3f}]m（{'，'.join(how)}）。")
        p.clear()
        p.update(found)


def _norm_mask(view: Any, size: int = 128) -> Optional[np.ndarray]:
    try:
        mask = np.asarray(view.mask).astype(np.uint8)
        h, w = mask.shape[:2]
        x0 = max(0, min(w - 1, int(round(float(view.x0)))))
        x1 = max(x0 + 1, min(w, int(round(float(view.x1))) + 1))
        y0 = max(0, min(h - 1, int(round(float(view.y0)))))
        y1 = max(y0 + 1, min(h, int(round(float(view.y1))) + 1))
        crop = mask[y0:y1, x0:x1] * 255
        return cv2.resize(crop, (size, size), interpolation=cv2.INTER_NEAREST) > 127
    except Exception:
        return None


def _right_check(views: Any, right: Any, warnings: List[str]) -> None:
    try:
        left = _base_view(views, "left")
    except Exception:
        warnings.append("【右视-拒绝依据】缺少左侧基础视图，未完成右视镜像一致性核对。")
        return
    if not _view_ok(left) or not _view_ok(right):
        warnings.append("【右视-拒绝依据】右视图或左侧视图数据无效，未完成镜像一致性核对。")
        return
    lm, rm = _norm_mask(left), _norm_mask(right)
    if lm is None or rm is None:
        warnings.append("【右视-拒绝依据】右视图或左侧视图轮廓无法提取，未完成镜像一致性核对。")
        return
    rm = np.fliplr(rm)
    iou = float(np.logical_and(lm, rm).sum() / max(1, int(np.logical_or(lm, rm).sum())))
    if iou < 0.72:
        warnings.append(f"【右视-矛盾】右视图镜像与左侧投影轮廓一致度 IoU={iou:.3f}（<0.72），"
                        "左右视图相互矛盾，请复核视角/比例，剖面测量可信度需谨慎。")
    elif iou < 0.88:
        warnings.append(f"【右视-核查】右视图镜像与左侧投影轮廓一致度 IoU={iou:.3f}"
                        "（0.72..0.88），仅大致镜像一致，建议复核。")
    else:
        warnings.append(f"【右视-核查】右视图镜像与左侧投影轮廓一致度 IoU={iou:.3f}（>=0.88），一致。")


def _clean_warnings(warnings: Sequence[str]) -> List[str]:
    out: List[str] = []
    seen = set()
    for w in warnings:
        s = "".join(ch for ch in str(w) if ch >= " " and ch != "\x7f").strip()[:500]
        if s and s not in seen:
            seen.add(s)
            out.append(s)
    return out


def refine_from_sections(views: Any, parts: Sequence[Dict[str, Any]],
                         height_m: float) -> Tuple[List[Dict[str, Any]], List[str]]:
    """Refine 内部结构 Y/thickness with section views; no-op without the 3x3 keys."""
    plans = getattr(views, "plans", None)
    if not isinstance(plans, dict):
        return list(parts), []
    if not any(plans.get(k) is not None for k in SECTION_KEYS):
        return list(parts), []
    h = pp._finite(height_m)
    out = copy.deepcopy(list(parts))
    warnings: List[str] = []
    if h is None or h <= 0:
        return out, ["【剖面-拒绝依据】height_m 无效，剖面与右视测量未采用。"]
    h = float(h)
    right = plans.get("right")
    long_v, trans_v = plans.get("longitudinal"), plans.get("transverse")
    if right is not None:
        _right_check(views, right, warnings)
    elif long_v is not None or trans_v is not None:
        warnings.append("【右视-证据不足】未提供右视图，未完成左右镜像一致性核对。")
    if long_v is None and trans_v is None:
        return out, _clean_warnings(warnings)
    modules = [p for p in out if isinstance(p, dict) and p.get("group") == "内部结构"]
    if not modules:
        warnings.append("【剖面-证据不足】拆盖未生成内部结构模块，纵/横剖未用于校正。")
        return out, _clean_warnings(warnings)
    W, D = _wd(views, h)
    if W is None or D is None:
        warnings.append("【剖面-拒绝依据】缺少可信的正面/左侧基础视图尺寸，无法换算剖面物理尺寸，纵/横剖未采用。")
        _fit_shell_envelopes(out, modules, warnings)
        return out, _clean_warnings(warnings)
    regs_by: Dict[str, Tuple[List[Dict[str, Any]], bool]] = {}
    for key, label, view in ((LONGITUDINAL, "纵剖", long_v), (TRANSVERSE, "横剖", trans_v)):
        if view is None:
            warnings.append(f"【{label}-证据不足】未提供{label}视图，未用其校正内部结构 Y/厚度。")
            regs_by[key] = ([], False)
            continue
        if not _view_ok(view):
            warnings.append(f"【{label}-拒绝依据】{label}视图数据无效，未采用其测量。")
            regs_by[key] = ([], False)
            continue
        try:
            regs, notes, ok = _regions(view, key, W, D, h)
        except Exception as exc:
            warnings.append(f"【{label}-拒绝依据】{label}视图处理失败（{type(exc).__name__}），未采用其测量。")
            regs_by[key] = ([], False)
            continue
        warnings.extend(notes)
        regs_by[key] = (regs, ok)
    usable = _usable_bounds(out, h)
    for p in modules:
        bounds = pp._part_bounds(p)
        lo, hi = bounds
        old_y0, old_y1 = float(lo[1]), float(hi[1])
        old_yc, old_thk = 0.5 * (old_y0 + old_y1), old_y1 - old_y0
        ev: Dict[str, Dict[str, Any]] = {}
        missing: List[str] = []
        for key, label, axis in ((LONGITUDINAL, "纵剖", (float(lo[2]), float(hi[2]))),
                                 (TRANSVERSE, "横剖", (float(lo[0]), float(hi[0])))):
            regs, ok = regs_by.get(key, ([], False))
            if not ok:
                missing.append(f"{label}视图缺失/无效/不可用")
                continue
            r = _match_region(regs, p.get("color"), axis)
            if r is None:
                missing.append(f"{label}未找到颜色与轴向位置/尺寸匹配的色块")
                continue
            ev[key] = r
        if not ev:
            warnings.append(f"【剖面-证据不足】{p.get('name')}（{p.get('color')}）{'；'.join(missing)}，"
                            f"保留拆盖推定 Y={old_yc:.3f}m 厚度={old_thk:.3f}m。")
            continue
        if len(ev) == 2:
            a, b = ev[LONGITUDINAL], ev[TRANSVERSE]
            tol_t = max(0.004, 0.15 * max(float(a["thk"]), float(b["thk"])))
            tol_c = max(0.003, 0.12 * max(float(a["thk"]), float(b["thk"])))
            if abs(float(a["thk"]) - float(b["thk"])) > tol_t or abs(float(a["y_c"]) - float(b["y_c"])) > tol_c:
                warnings.append(
                    f"【剖面-矛盾】{p.get('name')} 纵剖测得 Y={float(a['y_c']):.3f}m/厚度={float(a['thk']):.3f}m，"
                    f"横剖测得 Y={float(b['y_c']):.3f}m/厚度={float(b['thk']):.3f}m，相互矛盾，"
                    f"保留拆盖推定 Y={old_yc:.3f}m 厚度={old_thk:.3f}m。"
                )
                continue
            y0 = 0.5 * (float(a["y0"]) + float(b["y0"]))
            y1 = 0.5 * (float(a["y1"]) + float(b["y1"]))
            src = "纵剖与横剖一致"
        else:
            key = next(iter(ev))
            r = ev[key]
            y0, y1 = float(r["y0"]), float(r["y1"])
            src = ("仅纵剖匹配（横剖证据不足），属单剖面证据" if key == LONGITUDINAL
                   else "仅横剖匹配（纵剖证据不足），属单剖面证据")
        yc, thk = 0.5 * (y0 + y1), y1 - y0
        cand, err = _check_fit(p, bounds, y0, y1, out, h, usable)
        if cand is None:
            warnings.append(f"【剖面-拒绝依据】{p.get('name')} 由{src}校正为 Y={yc:.3f}m/厚度={thk:.3f}m "
                            f"未采用：{err}；保留拆盖推定 Y={old_yc:.3f}m 厚度={old_thk:.3f}m。")
            continue
        name = p.get("name")
        p.clear()
        p.update(cand)
        warnings.append(f"【剖面-采用】{name} 由{src}校正：Y={yc:.3f}m 厚度={thk:.3f}m"
                        f"（原推定 Y={old_yc:.3f}m 厚度={old_thk:.3f}m）。")
    _fit_shell_envelopes(out, modules, warnings)
    return out, _clean_warnings(warnings)
