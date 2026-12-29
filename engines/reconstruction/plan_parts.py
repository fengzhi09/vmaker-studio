"""Refine template-free seed parts with bottom-row plan views (top / bottom / inside).

Only measurable, evidenced geometry from the three optional plan views modifies
the model.  Coordinates: +Y up, front +Z, left -X, meters.  Top/inside mapping:
z=(u-cx)*D/w, x=(cy-v)*W/h.  Bottom view keeps front to image right and flips
the x sign: x=-(cy-v)*W/h.
"""
from __future__ import annotations

import copy
import math
import re
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np
import cv2
from scipy import ndimage  # type: ignore

MIN_PART_SIZE = 0.01
MAX_PARTS = 120
MAX_INSIDE_MODULES = 6
MAX_BOTTOM_PARTS = 3
COLOR_DIFF_THR = 20.0
LIGHT_MAX = 232
CHROMA_MAX = 22
ROLLER_MIN_ASPECT = 2.5
ROLLER_MIN_SAT = 0.45
TOOL_BAR_MIN_ASPECT = 3.0
TOOL_BAR_MIN_WIDTH_FRAC = 0.10
TOOL_COLOR_LAB_MAX = 38.0


# ---------------------------------------------------------------------------
# basic helpers
# ---------------------------------------------------------------------------

def _finite(v: Any, default: Optional[float] = None) -> Optional[float]:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return default
    return f if math.isfinite(f) else default


def _hex(rgb: Sequence[float]) -> str:
    vals = [max(0, min(255, int(round(float(c))))) for c in rgb]
    return "#%02x%02x%02x" % (vals[0], vals[1], vals[2])


def _clamp(v: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, float(v)))


def _round(v: float, nd: int = 6) -> float:
    return round(float(v), nd)


def _rot_matrix(rot_deg: Sequence[float]) -> np.ndarray:
    rx, ry, rz = (math.radians(_finite(v, 0.0) or 0.0) for v in rot_deg)
    cx, sx = math.cos(rx), math.sin(rx)
    cy, sy = math.cos(ry), math.sin(ry)
    cz, sz = math.cos(rz), math.sin(rz)
    Rx = np.array([[1, 0, 0], [0, cx, -sx], [0, sx, cx]], dtype=float)
    Ry = np.array([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]], dtype=float)
    Rz = np.array([[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]], dtype=float)
    return Rx @ Ry @ Rz


def _profile(part: Dict[str, Any]) -> Optional[List[Tuple[float, float]]]:
    raw = part.get("profile")
    if not isinstance(raw, list):
        return None
    pts: List[Tuple[float, float]] = []
    for p in raw:
        if isinstance(p, (list, tuple)) and len(p) >= 2:
            a, b = _finite(p[0]), _finite(p[1])
            if a is not None and b is not None:
                pts.append((a, b))
    return pts if len(pts) >= 3 else None


def _part_bounds(part: Dict[str, Any]) -> Tuple[np.ndarray, np.ndarray]:
    """World AABB following scene-builder semantics (extrude / lathe aware)."""
    shape = str(part.get("shape", "box"))
    pos = np.array([_finite(v, 0.0) or 0.0 for v in (part.get("position") or [0, 0, 0])[:3]], dtype=float)
    rot = [_finite(v, 0.0) or 0.0 for v in (part.get("rotation") or [0, 0, 0])[:3]]
    size = [abs(_finite(v, 1.0) or 1.0) for v in (part.get("size") or [1, 1, 1])[:3]]
    while len(size) < 3:
        size.append(1.0)
    R = _rot_matrix(rot)
    center = np.zeros(3)
    half = np.array([max(0.01, size[0]) / 2.0, max(0.01, size[1]) / 2.0, max(0.01, size[2]) / 2.0])
    pts = _profile(part)
    if shape == "extrude" and pts and abs(size[0] - 1.0) < 1e-6 and abs(size[1] - 1.0) < 1e-6:
        xs = [p[0] for p in pts]
        ys = [p[1] for p in pts]
        center = np.array([(min(xs) + max(xs)) / 2.0, (min(ys) + max(ys)) / 2.0, 0.0])
        half = np.array([max(1e-6, (max(xs) - min(xs)) / 2.0),
                         max(1e-6, (max(ys) - min(ys)) / 2.0), size[2] / 2.0])
    elif shape == "lathe" and pts and all(abs(v - 1.0) < 1e-6 for v in size):
        xs = [abs(p[0]) for p in pts]
        ys = [p[1] for p in pts]
        r = max(max(xs), 1e-6)
        center = np.array([0.0, (min(ys) + max(ys)) / 2.0, 0.0])
        half = np.array([r, max(1e-6, (max(ys) - min(ys)) / 2.0), r])
    wc = pos + R @ center
    wh = np.abs(R) @ half
    return wc - wh, wc + wh


def _overlaps(a: Tuple[np.ndarray, np.ndarray], b: Tuple[np.ndarray, np.ndarray], gap: float = 0.0) -> bool:
    return bool(np.all(a[0] < b[1] + gap) and np.all(b[0] < a[1] + gap))


def _is_shell_extrude(part: Dict[str, Any]) -> bool:
    if part.get("shape") != "extrude":
        return False
    name = str(part.get("name", ""))
    if name in ("front_panel", "top_protrusion") or name.startswith("front_light"):
        return False
    return True


def _shell_bounds(parts: Sequence[Dict[str, Any]]) -> Optional[Tuple[np.ndarray, np.ndarray]]:
    boxes = [_part_bounds(p) for p in parts if _is_shell_extrude(p)]
    if not boxes:
        return None
    lo = np.min([b[0] for b in boxes], axis=0)
    hi = np.max([b[1] for b in boxes], axis=0)
    return lo, hi


def _is_tire(part: Dict[str, Any]) -> bool:
    return part.get("shape") == "lathe" and ("轮胎" in str(part.get("name", "")) or "轮胎" in str(part.get("group", "")))


def _is_external_mover(part: Dict[str, Any]) -> bool:
    name = str(part.get("name", ""))
    group = str(part.get("group", ""))
    if any(k in name for k in ("轮胎", "轮毂", "刷盘", "刷毛", "轴盖")):
        return True
    if group.endswith("车轮") or group.startswith("刷盘"):
        return True
    return False


def _is_obstacle_for_wheel(part: Dict[str, Any]) -> bool:
    if _is_tire(part) or _is_shell_extrude(part):
        return False
    name = str(part.get("name", ""))
    group = str(part.get("group", ""))
    if group.startswith("刷盘") or any(k in name for k in ("刷盘", "刷毛", "轴盖")):
        return True
    if group == "支承" or any(k in name for k in ("支承", "支臂", "支座")):
        return True
    return False


def _is_obstacle_for_interior(part: Dict[str, Any]) -> bool:
    if _is_shell_extrude(part):
        return False
    if str(part.get("name", "")) == "top_protrusion":
        return False
    return True


# ---------------------------------------------------------------------------
# view geometry / credibility
# ---------------------------------------------------------------------------

def _base_view(views: Any, key: str) -> Any:
    try:
        return views[key]
    except Exception:
        inner = getattr(views, "views", None)
        if isinstance(inner, dict) and key in inner:
            return inner[key]
        raise


def _view_ok(view: Any) -> bool:
    rgb = getattr(view, "rgb", None)
    mask = getattr(view, "mask", None)
    if rgb is None or mask is None:
        return False
    try:
        if rgb.ndim != 3 or rgb.shape[2] < 3 or mask.ndim != 2 or mask.shape != tuple(rgb.shape[:2]):
            return False
    except Exception:
        return False
    for attr in ("x0", "y0", "x1", "y1"):
        if not isinstance(getattr(view, attr, None), (int, float, np.integer, np.floating)):
            return False
    return float(view.x1) > float(view.x0) and float(view.y1) > float(view.y0)


def _physical_wd(views: Any, height_m: float) -> Tuple[Optional[float], Optional[float], List[str]]:
    notes: List[str] = []
    try:
        front = _base_view(views, "front")
        left = _base_view(views, "left")
    except Exception:
        return None, None, ["【俯视/底面/拆盖】缺少正面或左侧基础视图，无法换算物理宽深，计划图测量未采用。"]
    try:
        fw = float(front.x1) - float(front.x0)
        fh = float(front.height)
        lw = float(left.x1) - float(left.x0)
        lh = float(left.height)
    except Exception:
        return None, None, ["【俯视/底面/拆盖】基础视图缺少可信尺寸，无法换算物理宽深，计划图测量未采用。"]
    if min(fw, fh, lw, lh) <= 1e-6:
        return None, None, ["【俯视/底面/拆盖】基础视图宽高为零，无法换算物理宽深，计划图测量未采用。"]
    W = float(height_m) * fw / fh
    D = float(height_m) * lw / lh
    if not (0.01 <= W <= 30.0 and 0.01 <= D <= 30.0):
        return None, None, [f"【俯视/底面/拆盖】推算物理宽深异常（W={W:.3f}, D={D:.3f} m），计划图测量未采用。"]
    notes.append(
        f"【俯视/底面/拆盖-观测】按上排正面与左侧视图轮廓和 height={height_m:.4g}m 推算 "
        f"W={W:.4f}m（正面宽高比）、D={D:.4f}m（左侧宽高比），作为下排平面到三维的唯一比例尺。"
    )
    try:
        back = _base_view(views, "back")
        bw = float(back.x1) - float(back.x0)
        bh = float(back.height)
        if bh > 1e-6 and bw > 1e-6:
            Wb = float(height_m) * bw / bh
            dev = abs(Wb - W) / max(1e-6, W)
            if dev > 0.25:
                notes.append(
                    f"【俯视/底面/拆盖-拒绝依据】背面推算宽度 {Wb:.4f}m 与正面 {W:.4f}m 偏差 {dev * 100:.0f}%"
                    f"（超 25%），比例尺可信度低，下排测量需谨慎采用。"
                )
            else:
                notes.append(f"【俯视/底面/拆盖-核查】背面推算宽度 {Wb:.4f}m 与正面一致性偏差 {dev * 100:.0f}%。")
    except Exception:
        pass
    if max(W / max(1e-6, D), D / max(1e-6, W)) > 6.0:
        notes.append("【俯视/底面/拆盖-拒绝依据】物理宽深比超过 6，平面比例尺不可信。")
        return None, None, notes
    return W, D, notes


class _PlanFrame:
    def __init__(self, view: Any, W: float, D: float, height_m: float, flip_x: bool):
        self.view = view
        self.W = float(W)
        self.D = float(D)
        self.height_m = float(height_m)
        self.flip_x = bool(flip_x)
        self.x0 = int(round(float(view.x0)))
        self.x1 = int(round(float(view.x1)))
        self.y0 = int(round(float(view.y0)))
        self.y1 = int(round(float(view.y1)))
        self.w_px = max(1.0, float(self.x1 - self.x0))
        self.h_px = max(1.0, float(self.y1 - self.y0))
        self.cx = _finite(getattr(view, "cx", None), 0.5 * (self.x0 + self.x1))
        self.cy = 0.5 * (self.y0 + self.y1)
        self.sx = self.W / self.h_px
        self.sz = self.D / self.w_px
        self.vw = self.w_px
        self.vh = self.h_px

    def world(self, u: float, v: float) -> Tuple[float, float]:
        z = (u - self.cx) * self.sz
        x = (self.cy - v) * self.sx
        if self.flip_x:
            x = -x
        return float(x), float(z)

    def views_xy(self, v: np.ndarray, u: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        z = (u - self.cx) * self.sz
        x = (self.cy - v) * self.sx
        if self.flip_x:
            x = -x
        return x, z

    def aspect_ratio_ok(self, label: str) -> Tuple[bool, str]:
        ratio = self.D / max(1e-9, self.W)
        plan_ratio = self.w_px / max(1e-9, self.h_px)
        rel = plan_ratio / max(1e-9, ratio)
        if rel < 0.55 or rel > 1.8:
            return False, (
                f"【{label}-拒绝依据】拆出视图轮廓宽高比 {plan_ratio:.3f} 与上排推算 D/W={ratio:.3f} "
                f"相差 {abs(rel - 1.0) * 100:.0f}%（超 45%/80%），比例不一致，未采用其测量。"
            )
        if abs(rel - 1.0) > 0.15:
            return True, (
                f"【{label}-核查】视图轮廓宽高比 {plan_ratio:.3f} 与上排 D/W={ratio:.3f} 偏差 {abs(rel - 1.0) * 100:.0f}%"
                f"（视图非等比），不按可信比例处理；改用分轴标定 X=W/h_px、Z=D/w_px 换算，"
                f"平面位置与尺寸为分轴测量（可测），高度/厚度为推定。"
            )
        return True, f"【{label}-核查】视图轮廓宽高比 {plan_ratio:.3f} 与 D/W={ratio:.3f} 比值 {rel:.2f}，比例一致。"


# ---------------------------------------------------------------------------
# image segmentation in plan views
# ---------------------------------------------------------------------------

def _odd(n: float, lo: int = 3) -> int:
    v = max(lo, int(round(n)))
    return v if v % 2 == 1 else v + 1


def _roi_arrays(frame: _PlanFrame) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    view = frame.view
    rgb = np.asarray(view.rgb)[:, :, :3]
    mask = np.asarray(view.mask).astype(bool)
    h, w = mask.shape
    x0 = max(0, min(w - 1, frame.x0))
    x1 = max(0, min(w, frame.x1 + 1))
    y0 = max(0, min(h - 1, frame.y0))
    y1 = max(0, min(h, frame.y1 + 1))
    if x1 <= x0 or y1 <= y0:
        empty = np.zeros((0, 0), dtype=bool)
        return rgb, mask, empty, empty, empty, empty
    sub_rgb = rgb[y0:y1, x0:x1]
    sub_mask = mask[y0:y1, x0:x1]
    vv, uu = np.mgrid[y0:y1, x0:x1]
    X, Z = frame.views_xy(vv.astype(np.float32), uu.astype(np.float32))
    return sub_rgb, sub_mask, X, Z, uu, vv


def _external_footprint(frame: _PlanFrame, parts: Sequence[Dict[str, Any]],
                        X: np.ndarray, Z: np.ndarray) -> Tuple[np.ndarray, List[str]]:
    ext = np.zeros(X.shape, dtype=bool)
    names: List[str] = []
    pad = max(0.004, 0.015 * max(frame.W, frame.D))
    for p in parts:
        if not _is_external_mover(p):
            continue
        lo, hi = _part_bounds(p)
        ext |= (X >= lo[0] - pad) & (X <= hi[0] + pad) & (Z >= lo[2] - pad) & (Z <= hi[2] + pad)
        names.append(str(p.get("name", "")))
    return ext, names


def _find_blobs(view: Any, frame: _PlanFrame, parts: Sequence[Dict[str, Any]],
                label: str, exclude_movers: bool, frame_frac: float,
                min_frac: float, max_frac: float, min_fill: float,
                max_blobs: int, contrast_thr: float = COLOR_DIFF_THR,
                only_dark: bool = False) -> Tuple[List[Dict[str, Any]], List[str], Dict[str, Any]]:
    """Segment compact contrasting blobs inside the eroded plan silhouette."""
    notes: List[str] = []
    sub_rgb, sub_mask, X, Z, uu, vv = _roi_arrays(frame)
    info: Dict[str, Any] = {"fg_area": 0, "interior": 0, "reason": ""}
    if sub_mask.size == 0 or int(sub_mask.sum()) < 64:
        info["reason"] = "轮廓为空或过小"
        return [], [f"【{label}-拒绝依据】{info['reason']}，未提取到可度量色块。"], info
    fg = sub_mask.astype(np.uint8)
    # keep major foreground components only (drop stray speckles)
    n_fg, lab_fg, stats_fg, _ = cv2.connectedComponentsWithStats(fg, connectivity=8)
    if n_fg <= 1:
        info["reason"] = "无有效前景"
        notes.append(f"【{label}-拒绝依据】{info['reason']}。")
        return [], notes, info
    areas_fg = stats_fg[1:, cv2.CC_STAT_AREA]
    main_fg = np.zeros_like(fg, dtype=bool)
    for i in range(1, n_fg):
        if int(stats_fg[i, cv2.CC_STAT_AREA]) >= max(16, int(0.05 * int(areas_fg.max()))):
            main_fg |= lab_fg == i
    fg_bool = main_fg
    fg_area = int(fg_bool.sum())
    info["fg_area"] = fg_area
    dist = cv2.distanceTransform(fg.astype(np.uint8), cv2.DIST_L2, 5)
    frame_w = max(2.0, frame_frac * min(frame.vw, frame.vh))
    interior = fg_bool & (dist > frame_w)
    if exclude_movers:
        ext, ext_names = _external_footprint(frame, parts, X, Z)
        interior &= ~ext
    else:
        ext_names = []
    rgb_i = sub_rgb.astype(np.int16)
    near_white = (rgb_i.min(axis=2) >= LIGHT_MAX) & ((rgb_i.max(axis=2) - rgb_i.min(axis=2)) <= CHROMA_MAX)
    valid = interior & ~near_white
    valid_area = int(valid.sum())
    info["interior"] = valid_area
    if valid_area < max(48, int(0.002 * fg_area)):
        info["reason"] = "去外框/去运动件后内部像素不足"
        notes.append(f"【{label}-拒绝依据】{info['reason']}（仅 {valid_area} px，外框宽约 {frame_w:.1f}px）。")
        return [], notes, info
    if only_dark:
        luma = sub_rgb.astype(np.float32) @ np.array([0.299, 0.587, 0.114], dtype=np.float32)
        mask_c = valid & (luma < 82.0) & (sub_rgb.max(axis=2) < 120)
    else:
        lab = cv2.cvtColor(sub_rgb.astype(np.uint8), cv2.COLOR_RGB2LAB).astype(np.float32)
        dom = np.median(lab[valid], axis=0)
        diff = np.linalg.norm(lab - dom, axis=2)
        info["dominant_rgb"] = _hex(np.median(sub_rgb[valid], axis=0))
        mask_c = valid & (diff > contrast_thr)
    k_close = _odd(max(3.0, 0.015 * min(frame.vw, frame.vh)))
    k_open = _odd(max(3.0, 0.006 * min(frame.vw, frame.vh)))
    kc = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k_close, k_close))
    ko = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k_open, k_open))
    mc = cv2.morphologyEx(mask_c.astype(np.uint8), cv2.MORPH_CLOSE, kc)
    mc = cv2.morphologyEx(mc, cv2.MORPH_OPEN, ko)
    mc = ndimage.binary_fill_holes(mc.astype(bool)).astype(np.uint8)
    n, labels, stats, _ = cv2.connectedComponentsWithStats(mc, connectivity=8)
    blobs: List[Dict[str, Any]] = []
    rejected: List[str] = []
    min_area_px = max(32, int(min_frac * fg_area))
    max_area_px = max(min_area_px + 1, int(max_frac * fg_area))
    for i in range(1, n):
        area = int(stats[i, cv2.CC_STAT_AREA])
        if area < min_area_px:
            continue
        if area > max_area_px:
            rejected.append(f"面积 {area}px 超过上限 {max_area_px}px")
            continue
        comp = labels == i
        ys_loc, xs_loc = np.nonzero(comp)
        if xs_loc.size == 0:
            continue
        u_off = float(uu[0, 0])
        v_off = float(vv[0, 0])
        xs = xs_loc + u_off
        ys = ys_loc + v_off
        u0, u1 = np.percentile(xs, [1.0, 99.0])
        v0, v1 = np.percentile(ys, [1.0, 99.0])
        bw = max(1.0, float(u1 - u0))  # extend along z
        bh = max(1.0, float(v1 - v0))  # extend along x
        fill = float(area) / max(1.0, (float(xs_loc.max() - xs_loc.min() + 1) * float(ys_loc.max() - ys_loc.min() + 1)))
        if fill < min_fill:
            rejected.append(f"色块填充率 {fill:.2f}<{min_fill:.2f}（偏细碎/线状）")
            continue
        center_u = float(xs.mean())
        center_v = float(ys.mean())
        size_z = bw * frame.sz
        size_x = bh * frame.sx
        if min(size_x, size_z) < MIN_PART_SIZE * 0.98:
            rejected.append(f"物理尺寸 {size_x:.3f}x{size_z:.3f}m 小于 0.01m 下限")
            continue
        pixels = sub_rgb[ys_loc, xs_loc]
        color = _hex(np.median(pixels.astype(np.float32), axis=0))
        if not only_dark:
            lab = cv2.cvtColor(sub_rgb.astype(np.uint8), cv2.COLOR_RGB2LAB).astype(np.float32)
            dom = np.median(lab[valid], axis=0)
            med_diff = float(np.median(np.linalg.norm(lab[ys_loc, xs_loc] - dom, axis=1)))
            if med_diff < contrast_thr + 4.0:
                rejected.append(f"色差 {med_diff:.1f} 不足（可能为阴影/噪声）")
                continue
            # reject near-white leftovers
            rgb_med = np.median(pixels.astype(np.float32), axis=0)
            if float(rgb_med.min()) >= LIGHT_MAX and float(rgb_med.max() - rgb_med.min()) <= CHROMA_MAX:
                rejected.append("接近白色背景")
                continue
        cx_w, cz_w = frame.world(center_u, center_v)
        # bbox center is more stable for symmetric placement than pixel centroid
        bx_w, bz_w = frame.world((u0 + u1) / 2.0, (v0 + v1) / 2.0)
        circularity = float(area) / max(1e-6, math.pi * (max(bw, bh) / 2.0) ** 2)
        aspect = float(bw) / max(1e-6, float(bh))
        blobs.append({
            "area_px": area,
            "bbox_px": [float(xs.min()), float(ys.min()), float(xs.max()), float(ys.max())],
            "center": [bx_w if abs(bx_w) < 1e9 else cx_w, bz_w],
            "centroid": [cx_w, cz_w],
            "size": [size_x, size_z],
            "color": color,
            "fill": fill,
            "circularity": circularity,
            "aspect": aspect,
            "circle": bool(circularity >= 0.78 and 0.78 <= aspect <= 1.28),
        })
    blobs.sort(key=lambda b: -b["area_px"])
    blobs = blobs[:max_blobs]
    if out_names := ext_names:
        notes.append(f"【{label}-观测】已按已有运动件投影排除轮胎/刷子像素区：{', '.join(out_names[:8])}。")
    notes.append(
        f"【{label}-测量】去外框 {frame_w:.1f}px 与运动件后内部 {valid_area}px，"
        f"提取对比色块 {len(blobs)} 个（面积阈值 {min_area_px}..{max_area_px}px，填充率>={min_fill:.2f}）。"
    )
    if rejected:
        notes.append(f"【{label}-拒绝依据】" + "；".join(rejected[:4]) + "。")
    if not blobs:
        info["reason"] = "无满足面积/填充率/色差阈值的对比色块"
        notes.append(f"【{label}-拒绝依据】{info['reason']}。")
    return blobs, notes, info




# ---------------------------------------------------------------------------
# region fusion (plan_regions) + colour-region fallback
# ---------------------------------------------------------------------------

def _load_plan_regions():
    """Late import: plan_regions is an optional independent measurement module."""
    try:
        from plan_regions import plan_regions  # type: ignore
        return plan_regions if callable(plan_regions) else None
    except Exception:
        return None


def _valid_hex(text: Any) -> Optional[str]:
    s = str(text or "").strip().lower()
    if len(s) == 7 and s[0] == "#" and re.fullmatch(r"[0-9a-f]{6}", s[1:]):
        return s
    return None


def _is_dark_color(color: Any) -> bool:
    c = _valid_hex(color)
    if c is None:
        return False
    r, g, b = int(c[1:3], 16), int(c[3:5], 16), int(c[5:7], 16)
    return (0.299 * r + 0.587 * g + 0.114 * b) < 90.0 and max(r, g, b) < 130


def _rgb_from_hex(color: Any) -> Optional[Tuple[int, int, int]]:
    c = _valid_hex(color)
    if c is None:
        return None
    return int(c[1:3], 16), int(c[3:5], 16), int(c[5:7], 16)


def _hsv_sat_val(color: Any) -> Tuple[float, float]:
    rgb = _rgb_from_hex(color)
    if rgb is None:
        return 0.0, 0.0
    mx, mn = max(rgb), min(rgb)
    sat = (mx - mn) / float(mx) if mx > 0 else 0.0
    return float(sat), float(mx) / 255.0


def _tool_roller_evidence(tool: Any, color: Any, height_m: float) -> Optional[Dict[str, Any]]:
    """Find a same-colour horizontal elongated bar in the working-mechanism
    front (tool) plan view.  Returns measured evidence only, never invents one."""
    if tool is None or not _view_ok(tool):
        return None
    target = _rgb_from_hex(color)
    if target is None:
        return None
    rgb = np.asarray(tool.rgb)[:, :, :3].astype(np.uint8)
    mask = np.asarray(tool.mask).astype(bool)
    if mask.shape != rgb.shape[:2] or int(mask.sum()) < 64:
        return None
    lab = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
    target_lab = cv2.cvtColor(np.uint8([[target]]), cv2.COLOR_RGB2LAB).astype(np.float32)[0, 0]
    dist = np.linalg.norm(lab - target_lab, axis=2)
    hsv = cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV)
    sel = mask & (dist <= TOOL_COLOR_LAB_MAX) & (hsv[:, :, 1] >= 45) & (hsv[:, :, 2] >= 45)
    if int(sel.sum()) < 16:
        return None
    k = np.ones((3, 3), np.uint8)
    m = cv2.morphologyEx(sel.astype(np.uint8), cv2.MORPH_CLOSE, k)
    m = cv2.morphologyEx(m, cv2.MORPH_OPEN, k)
    n, labels, stats, _ = cv2.connectedComponentsWithStats(m, connectivity=8)
    view_w = max(1.0, float(tool.x1) - float(tool.x0))
    min_area = max(12, int(0.0008 * float(mask.sum())))
    best: Optional[Tuple[float, Dict[str, Any]]] = None
    for i in range(1, n):
        area = int(stats[i, cv2.CC_STAT_AREA])
        if area < min_area:
            continue
        x0, y0 = int(stats[i, cv2.CC_STAT_LEFT]), int(stats[i, cv2.CC_STAT_TOP])
        bw, bh = float(stats[i, cv2.CC_STAT_WIDTH]), float(stats[i, cv2.CC_STAT_HEIGHT])
        if bw <= 0 or bh <= 0:
            continue
        aspect = bw / bh
        if aspect < TOOL_BAR_MIN_ASPECT or bw < max(16.0, TOOL_BAR_MIN_WIDTH_FRAC * view_w):
            continue
        comp = labels == i
        med_rgb = np.median(rgb[comp].astype(np.float32), axis=0)
        med_lab = cv2.cvtColor(np.uint8([[med_rgb]]), cv2.COLOR_RGB2LAB).astype(np.float32)[0, 0]
        cdist = float(np.linalg.norm(med_lab - target_lab))
        if cdist > TOOL_COLOR_LAB_MAX:
            continue
        score = area * aspect / (1.0 + cdist)
        y1 = float(y0 + bh - 1)
        support = _finite(getattr(tool, "bottom", None), None)
        if support is None:
            support = _finite(getattr(tool, "y1", None), None)
        view_h = _finite(getattr(tool, "height", None), None)
        if view_h is None:
            try:
                view_h = float(tool.y1) - float(tool.y0)
            except Exception:
                view_h = None
        gap_px: Optional[float] = None
        clearance_m: Optional[float] = None
        if support is not None and view_h is not None and float(view_h) > 1.0:
            gap_px = float(support) - y1
            if gap_px >= 1.0:
                raw = gap_px * float(height_m) / float(view_h)
                if math.isfinite(raw) and 0.0 <= raw <= 0.45 * float(height_m):
                    clearance_m = float(raw)
        ev = {
            "bbox_px": [float(x0), float(y0), float(x0 + bw - 1), y1],
            "width_px": bw, "height_px": bh, "aspect": float(aspect),
            "color": _hex(med_rgb), "color_dist": cdist, "area_px": area,
            "bar_bottom_y": y1, "support_y": support, "tool_height_px": view_h,
            "gap_px": gap_px, "clearance_m": clearance_m,
        }
        if best is None or score > best[0]:
            best = (score, ev)
    return best[1] if best is not None else None


def _bbox_iou(a: Sequence[float], b: Sequence[float]) -> float:
    ax0, ay0, ax1, ay1 = (float(v) for v in a[:4])
    bx0, by0, bx1, by1 = (float(v) for v in b[:4])
    ix0, iy0 = max(ax0, bx0), max(ay0, by0)
    ix1, iy1 = min(ax1, bx1), min(ay1, by1)
    inter = max(0.0, ix1 - ix0) * max(0.0, iy1 - iy0)
    if inter <= 0.0:
        return 0.0
    ua = max(1e-6, (ax1 - ax0) * (ay1 - ay0) + (bx1 - bx0) * (by1 - by0) - inter)
    return float(inter / ua)


def _dedupe_blobs(blobs: Sequence[Dict[str, Any]]) -> List[Dict[str, Any]]:
    kept: List[Dict[str, Any]] = []
    for b in sorted(blobs, key=lambda x: -float(x.get("area_px", 0))):
        if any(_bbox_iou(b["bbox_px"], k["bbox_px"]) > 0.5 for k in kept):
            continue
        kept.append(b)
    return kept


def _regions_to_blobs(regions: Any, frame: _PlanFrame) -> List[Dict[str, Any]]:
    if not isinstance(regions, (list, tuple)):
        return []
    out: List[Dict[str, Any]] = []
    x0, x1, y0, y1 = frame.x0, frame.x1, frame.y0, frame.y1
    for r in regions:
        if not isinstance(r, dict):
            continue
        u = _finite(r.get("u"))
        v = _finite(r.get("v"))
        w = _finite(r.get("width"))
        h = _finite(r.get("height"))
        area = _finite(r.get("area"), 0.0) or 0.0
        color = _valid_hex(r.get("color"))
        if None in (u, v, w, h) or color is None or w <= 0 or h <= 0:
            continue
        # absolute pixel centre must lie in (or barely touch) the cropped view
        if u < x0 - 2 or u > x1 + 2 or v < y0 - 2 or v > y1 + 2:
            continue
        u0, u1 = max(float(x0), u - w / 2.0), min(float(x1), u + w / 2.0)
        v0, v1 = max(float(y0), v - h / 2.0), min(float(y1), v + h / 2.0)
        if u1 - u0 < 1.0 or v1 - v0 < 1.0:
            continue
        shape = str(r.get("shape", "rect")).strip().lower()
        if shape not in ("circle", "rect", "roller"):
            shape = "circle" if shape in ("disc", "disk", "cylinder") else "rect"
        sx = (v1 - v0) * frame.sx   # X extent (image rows)
        sz = (u1 - u0) * frame.sz   # Z extent (image cols)
        if min(sx, sz) < MIN_PART_SIZE * 0.98:
            continue
        rgb = [int(color[1:3], 16), int(color[3:5], 16), int(color[5:7], 16)]
        if min(rgb) >= LIGHT_MAX and (max(rgb) - min(rgb)) <= CHROMA_MAX:
            continue
        xc, zc = frame.world(u, v)
        bw, bh = float(u1 - u0), float(v1 - v0)
        effective_area = area if area > 0 else bw * bh * (0.785 if shape == "circle" else 0.92)
        fill = 0.785 if shape == "circle" else _clamp(effective_area / max(1.0, bw * bh), 0.3, 1.0)
        circularity = float(effective_area) / max(1e-6, math.pi * (max(bw, bh) / 2.0) ** 2)
        aspect = bw / max(1e-6, bh)
        is_circle = shape == "circle"
        out.append({
            "area_px": int(effective_area),
            "bbox_px": [u - bw / 2.0, v - bh / 2.0, u + bw / 2.0, v + bh / 2.0],
            "center": [xc, zc],
            "centroid": [xc, zc],
            "size": [sx, sz],
            "color": color,
            "fill": fill,
            "circularity": circularity,
            "aspect": aspect,
            "circle": is_circle,
            "kind": shape,
            "source": "plan_regions",
        })
    return _dedupe_blobs(out)


def _raw_regions(view: Any, kind: str) -> Optional[List[Dict[str, Any]]]:
    fn = _load_plan_regions()
    if fn is None:
        return None
    try:
        res = fn(view, kind)
    except Exception:
        return None
    if not isinstance(res, (list, tuple)):
        return None
    return [r for r in res if isinstance(r, dict)]


def _find_color_blobs(view: Any, frame: _PlanFrame, parts: Sequence[Dict[str, Any]],
                      kind: str, label: str, exclude_movers: bool, frame_frac: float,
                      min_frac: float, max_frac: float, min_fill: float,
                      max_blobs: int) -> Tuple[List[Dict[str, Any]], List[str], Dict[str, Any]]:
    """Deterministic quantised-colour region segmentation for busy/coloured sheets."""
    notes: List[str] = []
    info: Dict[str, Any] = {"source": "colour", "fg_area": 0, "interior": 0, "reason": ""}
    sub_rgb, sub_mask, X, Z, uu, vv = _roi_arrays(frame)
    if sub_mask.size == 0 or int(sub_mask.sum()) < 64:
        info["reason"] = "轮廓为空或过小"
        return [], notes, info
    fg = sub_mask.astype(np.uint8)
    n_fg, lab_fg, stats_fg, _ = cv2.connectedComponentsWithStats(fg, connectivity=8)
    if n_fg <= 1:
        info["reason"] = "无有效前景"
        return [], notes, info
    max_a = int(stats_fg[1:, cv2.CC_STAT_AREA].max())
    fg_bool = np.zeros_like(fg, dtype=bool)
    for i in range(1, n_fg):
        if int(stats_fg[i, cv2.CC_STAT_AREA]) >= max(16, int(0.05 * max_a)):
            fg_bool |= lab_fg == i
    fg_area = int(fg_bool.sum())
    info["fg_area"] = fg_area
    dist = cv2.distanceTransform(fg_bool.astype(np.uint8), cv2.DIST_L2, 5)
    frame_w = max(2.0, frame_frac * min(frame.vw, frame.vh))
    interior = fg_bool & (dist > frame_w)
    if exclude_movers:
        ext, _ = _external_footprint(frame, parts, X, Z)
        interior &= ~ext
    rgb_i = sub_rgb.astype(np.int16)
    near_white = (rgb_i.min(axis=2) >= LIGHT_MAX) & ((rgb_i.max(axis=2) - rgb_i.min(axis=2)) <= CHROMA_MAX)
    valid = interior & ~near_white
    valid_area = int(valid.sum())
    info["interior"] = valid_area
    if valid_area < max(48, int(0.002 * fg_area)):
        info["reason"] = "去外框/去运动件后内部像素不足"
        return [], notes, info
    r = sub_rgb[:, :, 0].astype(np.int32)
    g = sub_rgb[:, :, 1].astype(np.int32)
    b = sub_rgb[:, :, 2].astype(np.int32)
    q = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4)
    uniq, counts = np.unique(q[valid], return_counts=True)
    order = np.argsort(-counts)
    min_area_px = max(32, int(min_frac * fg_area))
    max_area_px = max(min_area_px + 1, int(max_frac * fg_area))
    k_close = _odd(max(3.0, 0.012 * min(frame.vw, frame.vh)))
    k_open = _odd(max(3.0, 0.006 * min(frame.vw, frame.vh)))
    kc = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k_close, k_close))
    ko = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k_open, k_open))
    consumed = np.zeros(valid.shape, dtype=bool)
    blobs: List[Dict[str, Any]] = []
    u_off = float(uu[0, 0]) if uu.size else 0.0
    v_off = float(vv[0, 0]) if vv.size else 0.0
    for idx in order[:24]:
        code = int(uniq[idx])
        if int(counts[idx]) < max(12, min_area_px // 4):
            break
        sel = valid & (q == code)
        if not np.any(sel):
            continue
        med = np.median(sub_rgb[sel], axis=0)
        diff = np.abs(rgb_i - med.astype(np.int16)).max(axis=2)
        m = valid & (diff <= 30) & ~consumed
        if int(m.sum()) < min_area_px:
            continue
        mc = cv2.morphologyEx(m.astype(np.uint8), cv2.MORPH_CLOSE, kc)
        mc = cv2.morphologyEx(mc, cv2.MORPH_OPEN, ko)
        mc = ndimage.binary_fill_holes(mc.astype(bool)).astype(np.uint8)
        n, labels, stats, _ = cv2.connectedComponentsWithStats(mc, connectivity=8)
        comp_order = sorted(range(1, n), key=lambda i: -int(stats[i, cv2.CC_STAT_AREA]))
        for i in comp_order:
            area = int(stats[i, cv2.CC_STAT_AREA])
            if area < min_area_px or area > max_area_px:
                continue
            comp = labels == i
            if int((comp & consumed).sum()) > 0.4 * max(1, area):
                continue
            ys_loc, xs_loc = np.nonzero(comp)
            if xs_loc.size < 8:
                continue
            xs = xs_loc + u_off
            ys = ys_loc + v_off
            u0, u1 = np.percentile(xs, [1.0, 99.0])
            v0, v1 = np.percentile(ys, [1.0, 99.0])
            bw = max(1.0, float(u1 - u0))
            bh = max(1.0, float(v1 - v0))
            bbox_area = max(1.0, float(xs_loc.max() - xs_loc.min() + 1) * float(ys_loc.max() - ys_loc.min() + 1))
            fill = float(area) / bbox_area
            if fill < min_fill:
                continue
            sx = bh * frame.sx
            sz = bw * frame.sz
            if min(sx, sz) < MIN_PART_SIZE * 0.98:
                continue
            pixels = sub_rgb[ys_loc, xs_loc]
            med_rgb = np.median(pixels.astype(np.float32), axis=0)
            if float(med_rgb.min()) >= LIGHT_MAX and float(med_rgb.max() - med_rgb.min()) <= CHROMA_MAX:
                continue
            color = _hex(med_rgb)
            circularity = float(area) / max(1e-6, math.pi * (max(bw, bh) / 2.0) ** 2)
            aspect = bw / max(1e-6, bh)
            is_circle = bool(0.88 <= circularity <= 1.22 and 0.80 <= aspect <= 1.25 and fill <= 0.88)
            is_roller = bool(kind == "bottom" and not is_circle and max(aspect, 1.0 / max(1e-6, aspect)) >= 1.8 and fill >= 0.70)
            xc, zc = frame.world((float(u0) + float(u1)) / 2.0, (float(v0) + float(v1)) / 2.0)
            consumed[ys_loc, xs_loc] = True
            blobs.append({
                "area_px": area,
                "bbox_px": [float(xs.min()), float(ys.min()), float(xs.max()), float(ys.max())],
                "center": [xc, zc],
                "centroid": [xc, zc],
                "size": [sx, sz],
                "color": color,
                "fill": fill,
                "circularity": circularity,
                "aspect": aspect,
                "circle": is_circle,
                "kind": "circle" if is_circle else ("roller" if is_roller else "rect"),
                "source": "colour",
            })
    blobs = _dedupe_blobs(blobs)[:max_blobs]
    if blobs:
        notes.append(
            f"【{label}-测量】彩色区域聚类（可测：来自平面像素颜色分块）提取 {len(blobs)} 个区域"
            f"（面积阈值 {min_area_px}..{max_area_px}px，填充率>={min_fill:.2f}；高度/厚度另行推定）。"
        )
    else:
        info["reason"] = "彩色区域聚类无满足面积/填充率区域"
    return blobs, notes, info


def _extract_blobs(view: Any, frame: _PlanFrame, parts: Sequence[Dict[str, Any]],
                   label: str, kind: str, exclude_movers: bool, frame_frac: float,
                   min_frac: float, max_frac: float, min_fill: float,
                   max_blobs: int, contrast_thr: float = COLOR_DIFF_THR,
                   only_dark: bool = False, fallback_exclude_movers: bool = True) -> Tuple[List[Dict[str, Any]], List[str], Dict[str, Any]]:
    """Prefer plan_regions when present, else old detector, else colour-region fallback."""
    raw = _raw_regions(view, kind)
    if raw:
        blobs = _regions_to_blobs(raw, frame)
        if blobs:
            blobs = _dedupe_blobs(blobs)[:max_blobs]
            notes = [f"【{label}-测量】融合 plan_regions({kind}) 独立区域 {len(blobs)} 个（优先用于复杂彩色图，已按中心/包围盒去重；平面位置与尺寸可测，高度/厚度推定）。"]
            return blobs, notes, {"fg_area": 0, "interior": 0, "source": "plan_regions"}
    blobs, notes, info = _find_blobs(
        view, frame, parts, label, exclude_movers=exclude_movers, frame_frac=frame_frac,
        min_frac=min_frac, max_frac=max_frac, min_fill=min_fill, max_blobs=max_blobs,
        contrast_thr=contrast_thr, only_dark=only_dark,
    )
    if blobs:
        return blobs, notes, info
    fb_blobs, fb_notes, fb_info = _find_color_blobs(
        view, frame, parts, kind, label, exclude_movers=fallback_exclude_movers,
        frame_frac=frame_frac, min_frac=min_frac, max_frac=max_frac,
        min_fill=min_fill, max_blobs=max_blobs,
    )
    if fb_blobs:
        return fb_blobs, fb_notes, fb_info
    return blobs, notes, info


# ---------------------------------------------------------------------------
# 1) top view: top_protrusion shape / position / size / color
# ---------------------------------------------------------------------------

def _apply_top(parts: List[Dict[str, Any]], top: Any, W: float, D: float,
               height_m: float, warnings: List[str]) -> None:
    frame = _PlanFrame(top, W, D, height_m, flip_x=False)
    ok, msg = frame.aspect_ratio_ok("俯视")
    warnings.append(msg)
    if not ok:
        return
    blobs, notes, info = _extract_blobs(
        top, frame, parts, "俯视", "top", exclude_movers=True, frame_frac=0.05,
        min_frac=0.0015, max_frac=0.45, min_fill=0.60, max_blobs=4, contrast_thr=18.0,
    )
    warnings.extend(notes)
    existing = next((p for p in parts if str(p.get("name", "")) == "top_protrusion"), None)
    if existing is None:
        warnings.append("【俯视-拒绝依据】基础部件中没有 top_protrusion，顶部色块测量未落盘（不凭空补件）。")
        return
    credible = []
    rejects: List[str] = []
    for b in blobs:
        sx, sz = b["size"]
        if b["circle"]:
            credible.append(b)
            continue
        if b["fill"] >= 0.72 and b["circularity"] >= 0.50 and b["aspect"] <= 3.2:
            credible.append(b)
            continue
        rejects.append(
            f"色块 {sx:.3f}x{sz:.3f}m 圆度 {b['circularity']:.2f}/填充率 {b['fill']:.2f} 不足以判定圆盘或圆角盖板"
        )
    if rejects:
        warnings.append("【俯视-拒绝依据】" + "；".join(rejects[:3]) + "。")
    if not credible:
        warnings.append("【俯视-拒绝依据】顶盖内部未测到可信圆盘/圆角盖板色块，保留原 top_protrusion（方形仅因无证据）。")
        return
    b = credible[0]
    sx, sz = b["size"]
    old_size = [abs(_finite(v, 0.01) or 0.01) for v in (existing.get("size") or [0.01, 0.01, 0.01])[:3]]
    y_thk = max(MIN_PART_SIZE, old_size[1])
    xc, zc = b["center"]
    if abs(xc) + 0.5 * sx > 0.5 * W * 1.02 or abs(zc) + 0.5 * sz > 0.5 * D * 1.02:
        warnings.append(
            f"【俯视-拒绝依据】测得色块中心({xc:.3f},{zc:.3f})m 尺寸({sx:.3f},{sz:.3f})m 超出物理轮廓 "
            f"W={W:.3f}/D={D:.3f}m，未采用。"
        )
        return
    shape = "cylinder" if b["circle"] else "rounded_box"
    if shape == "cylinder":
        d = min(sx, sz)
        size = [max(MIN_PART_SIZE, d), y_thk, max(MIN_PART_SIZE, d)]
    else:
        size = [max(MIN_PART_SIZE, sx), y_thk, max(MIN_PART_SIZE, sz)]
    existing["shape"] = shape
    existing["color"] = b["color"]
    existing["position"] = [_round(xc), _round(_finite((existing.get("position") or [0, 0, 0])[1], 0.0) or 0.0), _round(zc)]
    existing["size"] = [_round(v) for v in size]
    existing["rotation"] = [0.0, 0.0, 0.0]
    existing.pop("profile", None)
    if shape == "rounded_box":
        existing["bevel"] = _round(_clamp(0.12 * min(size[0], size[2]), 0.002, 0.5), 5)
    else:
        existing.pop("bevel", None)
    warnings.append(
        f"【俯视-采用】顶盖内部色块中心 x={xc:.3f}m,z={zc:.3f}m（图像 bbox 中心），"
        f"尺寸 x={size[0]:.3f}m,z={size[2]:.3f}m，颜色 {b['color']}；圆度 {b['circularity']:.2f}、"
        f"填充率 {b['fill']:.2f}，据此改为 {shape}（{'圆柱' if shape == 'cylinder' else '圆角矩形'}，非方形传感器）。"
    )
    warnings.append(
        f"【俯视-推断】top_protrusion 高度沿用上排正/左视顶出带推定的 {y_thk:.3f}m（俯视图不提供高度，推断范围 0.01..原高度），"
        f"X/Z 中心与平面尺寸来自俯视真实像素，不补造。"
    )


# ---------------------------------------------------------------------------
# 2) bottom view: wheels X/tire width + optional bottom components
# ---------------------------------------------------------------------------

def _apply_bottom(parts: List[Dict[str, Any]], bottom: Any, W: float, D: float,
                  height_m: float, warnings: List[str], tool: Any = None) -> List[Dict[str, Any]]:
    added: List[Dict[str, Any]] = []
    frame = _PlanFrame(bottom, W, D, height_m, flip_x=True)
    ok, msg = frame.aspect_ratio_ok("底面")
    warnings.append(msg)
    if not ok:
        return added
    # A) symmetric dark wheel blobs -> tire X / width (rollers/static bars excluded)
    raw_bottom = _raw_regions(bottom, "bottom") or []
    roller_boxes = []
    for r in raw_bottom:
        if str(r.get("shape", "")).lower() != "roller":
            continue
        ru, rv = _finite(r.get("u")), _finite(r.get("v"))
        rw, rh = _finite(r.get("width")), _finite(r.get("height"))
        if None not in (ru, rv, rw, rh) and rw and rh:
            roller_boxes.append([ru - rw / 2.0, rv - rh / 2.0, ru + rw / 2.0, rv + rh / 2.0])
    dark = _detect_wheel_pairs(bottom, frame, parts, warnings, roller_boxes=roller_boxes)
    if dark is not None:
        tire_x, tire_w, pair_note = dark
        warnings.append(pair_note)
        _refine_wheels(parts, tire_x, tire_w, W, height_m, warnings)
    else:
        warnings.append("【底面-拒绝依据】未发现可信的左右对称深色轮对，轮胎 X 与胎宽保留基础建模值。")

    # B) bottom colour blobs -> independent bottom components
    blobs, notes_b, info = _extract_blobs(
        bottom, frame, parts, "底面-色块", "bottom", exclude_movers=True, frame_frac=0.06,
        min_frac=0.002, max_frac=0.30, min_fill=0.60, max_blobs=MAX_BOTTOM_PARTS,
        contrast_thr=22.0, fallback_exclude_movers=False,
    )
    warnings.extend(notes_b)
    sb = _shell_bounds(parts)
    if not blobs:
        warnings.append("【底面-拒绝依据】仰视未测到独立对比色底部色块，不生成底部组件。")
        return added
    if sb is None:
        warnings.append("【底面-拒绝依据】缺少壳体包络，无法判断底部组件安装高度，未生成底部组件。")
        return added
    lo, hi = sb
    ground_clear = max(0.012, 0.04 * height_m)
    available = float(lo[1]) - ground_clear
    can_conservative = available >= 0.012
    if not can_conservative:
        warnings.append(
            f"【底面-拒绝依据】壳体底面 y={lo[1]:.3f}m 与离地净空 {ground_clear:.3f}m 之间不足 0.012m，"
            f"常规底部组件无法安装；仅第二视角有实测离地间隙的滚刷可独立评估。"
        )
    obstacles = [_part_bounds(p) for p in parts if not _is_shell_extrude(p)]
    idx = 0
    for b in blobs:
        if len(added) >= MAX_BOTTOM_PARTS or len(parts) + len(added) >= MAX_PARTS:
            break
        sx, sz = b["size"]
        xc, zc = b["center"]
        if min(sx, sz) < MIN_PART_SIZE:
            warnings.append(f"【底面-拒绝依据】色块尺寸 {sx:.3f}x{sz:.3f}m 低于 0.01m。")
            continue
        bkind = str(b.get("kind") or ("circle" if b.get("circle") else "rect")).lower()
        if bkind != "roller" and _is_dark_color(b.get("color")):
            ratio = max(sx, sz) / max(1e-6, min(sx, sz))
            if ratio <= 2.2 and abs(xc) >= 0.18 * W:
                warnings.append(
                    f"【底面-拒绝依据】深色紧凑色块中心({xc:.3f},{zc:.3f})m 疑似接地轮，未当作静态底部组件。"
                )
                continue
        ratio = max(sx, sz) / max(1e-6, min(sx, sz))
        sat, val = _hsv_sat_val(b.get("color"))
        roller_ev: Optional[Dict[str, Any]] = None
        upgraded = False
        if bkind == "roller":
            roller_ev = _tool_roller_evidence(tool, b.get("color"), height_m)
        elif not b.get("circle") and bkind != "circle" and ratio >= ROLLER_MIN_ASPECT and sat >= ROLLER_MIN_SAT:
            roller_ev = _tool_roller_evidence(tool, b.get("color"), height_m)
            if roller_ev is not None:
                bkind = "roller"
                upgraded = True
                warnings.append(
                    f"【底面-核查】底面高长宽比细长条中心({xc:.3f},{zc:.3f})m 尺寸({sx:.3f}x{sz:.3f})m "
                    f"长宽比 {ratio:.2f}、饱和度 {sat:.2f}，与 tool 工作机构正面同色({b['color']})横长条"
                    f"（像素 bbox {roller_ev['bbox_px']}，宽高比 {roller_ev['aspect']:.2f}，色差 {roller_ev['color_dist']:.1f}）互相印证，"
                    f"由 rect 升级为圆柱。"
                )
            else:
                warnings.append(
                    f"【底面-核查】高长宽比细长条中心({xc:.3f},{zc:.3f})m 长宽比 {ratio:.2f}、饱和度 {sat:.2f} "
                    f"缺少 tool 同色横长条第二视角证据，保持 rect（圆角矩形）与保守净空，不升级为圆柱。"
                )
        if xc - sx / 2 < lo[0] - 1e-6 or xc + sx / 2 > hi[0] + 1e-6 or zc - sz / 2 < lo[2] - 1e-6 or zc + sz / 2 > hi[2] + 1e-6:
            warnings.append(
                f"【底面-拒绝依据】底部色块中心({xc:.3f},{zc:.3f})m 尺寸({sx:.3f},{sz:.3f})m 超出壳体投影范围，未采用。"
            )
            continue
        t_infer_lo = 0.012
        t_infer_hi = min(0.10 * height_m, available)
        t = _clamp(0.08 * height_m, t_infer_lo, max(t_infer_lo, t_infer_hi))
        if t > available:
            t = available
        if t < MIN_PART_SIZE:
            warnings.append("【底面-拒绝依据】可安装厚度小于 0.01m，未采用。")
            continue
        rotation = [0.0, 0.0, 0.0]
        measured_clear = None
        if bkind == "roller" and roller_ev is not None:
            measured_clear = _finite(roller_ev.get("clearance_m"), None)
        use_tool_clear = measured_clear is not None
        if bkind == "roller":
            # long axis follows the measured bottom X/Z physical projection
            if sx >= sz:
                d_raw, length, rotation = sz, sx, [0.0, 0.0, 90.0]
                axis = "X"
            else:
                d_raw, length, rotation = sx, sz, [90.0, 0.0, 0.0]
                axis = "Z"
            if use_tool_clear:
                d = _clamp(d_raw, MIN_PART_SIZE, max(MIN_PART_SIZE, 0.5 * height_m))
                yc = float(_clamp(measured_clear, 0.0, 0.45 * height_m)) + d / 2.0
            else:
                if not can_conservative:
                    warnings.append(
                        f"【底面-拒绝依据】滚刷“{b['color']}”缺少 tool 支承地平线实测间隙且壳体底面可用净空不足，未采用。"
                    )
                    continue
                d = _clamp(d_raw, MIN_PART_SIZE, max(MIN_PART_SIZE, available))
                yc = float(lo[1]) - d / 2.0
            shape = "cylinder"
            size = [d, max(MIN_PART_SIZE, length), d]
            t = d
        else:
            if not can_conservative:
                warnings.append(
                    f"【底面-拒绝依据】底部色块中心({xc:.3f},{zc:.3f})m 在壳体底面可用净空不足时无第二视角间隙证据，未采用。"
                )
                continue
            yc = float(lo[1]) - t / 2.0
            shape = "cylinder" if (bkind == "circle" or b["circle"]) else "rounded_box"
            if shape == "cylinder":
                d = min(sx, sz)
                size = [max(MIN_PART_SIZE, d), max(MIN_PART_SIZE, t), max(MIN_PART_SIZE, d)]
            else:
                size = [sx, max(MIN_PART_SIZE, t), sz]
        if use_tool_clear:
            if yc - t / 2.0 < -1e-6 or yc - t / 2.0 > float(height_m):
                warnings.append("【底面-拒绝依据】tool 实测净空导致滚刷位置越界，未采用。")
                continue
        elif yc - t / 2.0 < ground_clear - 1e-6:
            warnings.append("【底面-拒绝依据】底部组件会贴地，未采用。")
            continue
        idx += 1
        part: Dict[str, Any] = {
            "name": f"底部组件{idx}" if bkind != "roller" else f"底部滚刷{idx}",
            "group": "底部组件",
            "shape": shape,
            "color": b["color"],
            "position": [_round(xc), _round(yc), _round(zc)],
            "size": [_round(v) for v in size],
            "rotation": rotation,
        }
        if shape == "rounded_box":
            part["bevel"] = _round(_clamp(0.12 * min(size[0], size[2]), 0.002, 0.5), 5)
        cand_bounds = _part_bounds(part)
        check_gap = 0.0 if use_tool_clear else 0.002
        if any(_overlaps(cand_bounds, ob, gap=check_gap) for ob in obstacles):
            idx -= 1
            warnings.append(
                f"【底面-拒绝依据】底部色块中心({xc:.3f},{zc:.3f})m 安装到壳体底面 y={yc:.3f}m 会与车轮/刷子/支承干涉，未采用。"
            )
            continue
        added.append(part)
        obstacles.append(cand_bounds)
        if bkind == "roller":
            basis = "底面像素投影 + tool 同色横长条第二视角" if upgraded or roller_ev is not None else "底面像素投影"
            warnings.append(
                f"【底面-采用】滚刷中心 x={xc:.3f}m,z={zc:.3f}m（可测：{basis}），长轴沿 {axis} 长 {length:.3f}m、"
                f"直径 {size[0]:.3f}m、颜色 {b['color']}，rotation={rotation}；显式圆柱，不替代为圆角盒，"
                f"不新增 role/转子，不当作接地轮。"
            )
            if use_tool_clear and roller_ev is not None:
                gap_src = (
                    f"tool 支承地平线 y={roller_ev['support_y']} 与同色横条下缘 y={roller_ev['bar_bottom_y']} "
                    f"像素差 {roller_ev['gap_px']:.1f}px / tool 轮廓高 {roller_ev['tool_height_px']}px "
                    f"× height={height_m:.3f}m"
                )
                warnings.append(
                    f"【底面-间隙】优先采用第二视角实测：离地净空 {measured_clear:.3f}m（{gap_src}），"
                    f"滚刷安装高度 y={yc:.3f}m；壳体底面 y={lo[1]:.3f}m 仅作包络参照。"
                )
            else:
                warnings.append(
                    f"【底面-推断】未获得 tool 支承地平线有效像素差，保持保守可用离地净空 {ground_clear:.3f}m；"
                    f"滚刷安装高度 y={yc:.3f}m（悬于壳体底面 y={lo[1]:.3f}m 下）。"
                )
            warnings.append(
                f"【底面-限制】直径 {size[0]:.3f}m 取底面细长条短轴物理尺寸，长度 {length:.3f}m 取底面长轴；"
                f"tool 正面横条高度可能被遮挡或透视压缩，仅作同色/横向第二视角证据，不用于反推直径；"
                f"tool 未提供有效地平线时不得声称实测间隙，改用保守可用净空；壳体底面仅作包络参照而非间隙来源；"
                f"静态滚刷不冒充可动轮。"
            )
        else:
            warnings.append(
                f"【底面-采用】色块中心 x={xc:.3f}m,z={zc:.3f}m，平面尺寸 {sx:.3f}x{sz:.3f}m，颜色 {b['color']}，"
                f"圆度 {b['circularity']:.2f}；生成独立底部组件“底部组件{idx}”（{shape}；平面可测，高度推定）。"
            )
            warnings.append(
                f"【底面-推断】壳体底面 y={lo[1]:.3f}m，离地净空 {ground_clear:.3f}m，安装厚度推定 {t:.3f}m"
                f"（推断范围 {t_infer_lo:.3f}..{t_infer_hi:.3f}m，上限含 0.10*height 与可用净空）。"
            )
    return added


def _detect_wheel_pairs(bottom: Any, frame: _PlanFrame, parts: Sequence[Dict[str, Any]],
                        warnings: List[str],
                        roller_boxes: Optional[Sequence[Sequence[float]]] = None) -> Optional[Tuple[float, float, str]]:
    sub_rgb, sub_mask, X, Z, uu, vv = _roi_arrays(frame)
    if sub_mask.size == 0 or int(sub_mask.sum()) < 64:
        return None
    fg = sub_mask.astype(np.uint8)
    n_fg, lab_fg, stats_fg, _ = cv2.connectedComponentsWithStats(fg, connectivity=8)
    if n_fg <= 1:
        return None
    main = np.zeros_like(fg, dtype=bool)
    max_area = int(stats_fg[1:, cv2.CC_STAT_AREA].max())
    for i in range(1, n_fg):
        if int(stats_fg[i, cv2.CC_STAT_AREA]) >= max(16, int(0.05 * max_area)):
            main |= lab_fg == i
    # exclude brushes (not wheels) using existing brush footprints
    brush_mask = np.zeros(main.shape, dtype=bool)
    pad = max(0.003, 0.01 * max(frame.W, frame.D))
    for p in parts:
        if str(p.get("group", "")).startswith("刷盘") or any(k in str(p.get("name", "")) for k in ("刷盘", "刷毛", "轴盖")):
            lo, hi = _part_bounds(p)
            brush_mask |= (X >= lo[0] - pad) & (X <= hi[0] + pad) & (Z >= lo[2] - pad) & (Z <= hi[2] + pad)
    for box in roller_boxes or []:
        bu0, bv0, bu1, bv1 = (float(v) for v in box[:4])
        brush_mask |= (uu >= bu0) & (uu <= bu1) & (vv >= bv0) & (vv <= bv1)
    luma = sub_rgb.astype(np.float32) @ np.array([0.299, 0.587, 0.114], dtype=np.float32)
    dark = main & ~brush_mask & (luma < 82.0) & (sub_rgb.max(axis=2) < 120)
    if int(dark.sum()) < 24:
        return None
    n, labels, stats, _ = cv2.connectedComponentsWithStats(dark.astype(np.uint8), connectivity=8)
    fg_area = int(main.sum())
    cands: List[Dict[str, Any]] = []
    for i in range(1, n):
        area = int(stats[i, cv2.CC_STAT_AREA])
        if area < max(16, int(0.001 * fg_area)) or area > int(0.20 * fg_area):
            continue
        ys_loc, xs_loc = np.nonzero(labels == i)
        if xs_loc.size < 8:
            continue
        u_off = float(uu[0, 0])
        v_off = float(vv[0, 0])
        xs = xs_loc + u_off
        ys = ys_loc + v_off
        u0, u1 = np.percentile(xs, [1.0, 99.0])
        v0, v1 = np.percentile(ys, [1.0, 99.0])
        bw, bh = float(u1 - u0), float(v1 - v0)
        if bw < 2 or bh < 2:
            continue
        if max(bw / bh, bh / bw) > 2.5:
            # elongated dark bars/rollers are static components, never ground wheels
            continue
        fill = float(area) / max(1.0, float((xs_loc.max() - xs_loc.min() + 1) * (ys_loc.max() - ys_loc.min() + 1)))
        if fill < 0.40:
            continue
        xc, zc = frame.world(float(xs.mean()), float(ys.mean()))
        sx = bh * frame.sx
        sz = bw * frame.sz
        if sx < 0.015 or sz < 0.015:
            continue
        cands.append({"x": xc, "z": zc, "sx": sx, "sz": sz, "area": area,
                      "bbox": [float(xs.min()), float(ys.min()), float(xs.max()), float(ys.max())]})
    if len(cands) < 2:
        return None
    pos = [c for c in cands if c["x"] >= 0.18 * frame.W]
    neg = [c for c in cands if c["x"] <= -0.18 * frame.W]
    pairs: List[Tuple[float, float, float, str]] = []
    for a in pos:
        for b in neg:
            dx = abs(abs(a["x"]) - abs(b["x"]))
            dz = abs(a["z"] - b["z"])
            sx_ratio = max(a["sx"], b["sx"]) / max(1e-6, min(a["sx"], b["sx"]))
            sz_ratio = max(a["sz"], b["sz"]) / max(1e-6, min(a["sz"], b["sz"]))
            if dx > 0.10 * frame.W or dz > 0.12 * frame.D:
                continue
            if sx_ratio > 2.0 or sz_ratio > 2.0:
                continue
            if min(abs(a["x"]), abs(b["x"])) > 0.55 * frame.W:
                continue
            tire_x = 0.5 * (abs(a["x"]) + abs(b["x"]))
            tire_w = 0.5 * (a["sx"] + b["sx"])
            score = float(a["area"] + b["area"])
            pairs.append((score, tire_x, tire_w,
                          f"对称深色轮对 2 组：x=±{tire_x:.3f}m，胎宽(沿X像素跨度)={tire_w:.3f}m，z≈{0.5 * (a['z'] + b['z']):.3f}m"))
    if not pairs:
        return None
    pairs.sort(key=lambda t: -t[0])
    # use median across credible pairs when available
    all_x = [p[1] for p in pairs[:4]]
    all_w = [p[2] for p in pairs[:4]]
    tire_x = float(np.median(all_x))
    tire_w = float(np.median(all_w))
    if tire_w < MIN_PART_SIZE:
        return None
    if tire_x + tire_w / 2 > 0.5 * frame.W * 1.03:
        warnings.append(
            f"【底面-拒绝依据】测得轮胎外缘 {tire_x + tire_w / 2:.3f}m 超出物理半宽 {0.5 * frame.W:.3f}m，轮胎修正未采用。"
        )
        return None
    return tire_x, tire_w, "【底面-观测】" + pairs[0][3] + "；已取多组中位数。"


def _refine_wheels(parts: List[Dict[str, Any]], tire_x: float, tire_w: float, W: float,
                   height_m: float, warnings: List[str]) -> None:
    tires = [p for p in parts if _is_tire(p)]
    if not tires:
        warnings.append("【底面-拒绝依据】基础部件中未找到 lathe 轮胎，轮位测量未落盘。")
        return
    obstacles = [(p, _part_bounds(p)) for p in parts if _is_obstacle_for_wheel(p)]
    new_parts: List[Tuple[Dict[str, Any], Dict[str, Any]]] = []
    for p in tires:
        old_b = _part_bounds(p)
        sign = -1.0 if float((p.get("position") or [0, 0, 0])[0]) < 0 else 1.0
        pts = _profile(p)
        if not pts:
            warnings.append(f"【底面-拒绝依据】轮胎“{p.get('name')}”缺少轮廓，无法更新胎宽。")
            return
        xs = [abs(q[0]) for q in pts]
        ys = [q[1] for q in pts]
        old_span = max(ys) - min(ys)
        if old_span <= 1e-6:
            warnings.append(f"【底面-拒绝依据】轮胎“{p.get('name')}”厚度轮廓无效，未采用。")
            return
        yc = 0.5 * (min(ys) + max(ys))
        scale = tire_w / old_span
        new_pts = [[_round(q[0]), _round(yc + (q[1] - yc) * scale)] for q in pts]
        cand = copy.deepcopy(p)
        cand["profile"] = new_pts
        pos = list(cand.get("position") or [0, 0, 0])
        pos[0] = _round(sign * tire_x)
        cand["position"] = pos
        nb = _part_bounds(cand)
        if nb[0][0] < -0.5 * W * 1.02 or nb[1][0] > 0.5 * W * 1.02:
            warnings.append(
                f"【底面-拒绝依据】修正后轮胎 X 范围 {nb[0][0]:.3f}..{nb[1][0]:.3f}m 超出物理半宽 ±{0.5 * W:.3f}m，未采用。"
            )
            return
        for ob_part, ob in obstacles:
            hit_new = _overlaps(nb, ob, gap=0.001)
            if not hit_new:
                continue
            hit_old = _overlaps(old_b, ob, gap=0.001)
            is_brush = str(ob_part.get("group", "")).startswith("刷盘") or any(
                k in str(ob_part.get("name", "")) for k in ("刷盘", "刷毛", "轴盖"))
            if is_brush or not hit_old:
                warnings.append(
                    f"【底面-拒绝依据】修正后轮胎“{p.get('name')}”会与“{ob_part.get('name')}”干涉，未采用该轮位/胎宽。"
                )
                return
        new_parts.append((p, cand))
    for p, cand in new_parts:
        p.clear()
        p.update(cand)
    warnings.append(
        f"【底面-采用】左右轮胎 X=±{tire_x:.3f}m、胎宽={tire_w:.3f}m（来自仰视对称深色轮像素跨度），"
        f"已更新 {len(new_parts)} 个轮胎的 X 位置与 lathe 轮廓轴向厚度；已通过支承杆/刷子 AABB 干涉检查。"
    )
    warnings.append(
        f"【底面-推断】仰视仅给出轮胎平面投影；轮径/轮心高度保留上排基础建模值，胎宽推断范围 "
        f"0.01..{0.5 * W:.3f}m（受物理半宽约束）。"
    )


# ---------------------------------------------------------------------------
# 3) inside view: internal structure modules
# ---------------------------------------------------------------------------

def _apply_inside(parts: List[Dict[str, Any]], inside: Any, W: float, D: float,
                  height_m: float, warnings: List[str]) -> List[Dict[str, Any]]:
    added: List[Dict[str, Any]] = []
    frame = _PlanFrame(inside, W, D, height_m, flip_x=False)
    ok, msg = frame.aspect_ratio_ok("拆盖")
    warnings.append(msg)
    if not ok:
        return added
    blobs, notes, info = _extract_blobs(
        inside, frame, parts, "拆盖", "inside", exclude_movers=False, frame_frac=0.06,
        min_frac=0.0015, max_frac=0.35, min_fill=0.55, max_blobs=MAX_INSIDE_MODULES + 4,
        contrast_thr=COLOR_DIFF_THR, fallback_exclude_movers=False,
    )
    warnings.extend(notes)
    sb = _shell_bounds(parts)
    if not blobs:
        warnings.append("【拆盖-拒绝依据】去外框/轮胎/刷子后未测到可信内部对比色模块，未新增内部结构。")
        return added
    if sb is None:
        warnings.append("【拆盖-拒绝依据】缺少壳体包络，无法保证内部模块不出壳，未新增内部结构。")
        return added
    lo, hi = sb
    span = hi - lo
    margin_x = max(0.012, 0.05 * float(span[0]))
    margin_z = max(0.012, 0.05 * float(span[2]))
    usable_x = (float(lo[0]) + margin_x, float(hi[0]) - margin_x)
    usable_z = (float(lo[2]) + margin_z, float(hi[2]) - margin_z)
    ground_clear = max(0.012, 0.05 * height_m)
    y_lo = max(float(lo[1]) + max(0.012, 0.05 * float(span[1])), ground_clear)
    y_hi = float(hi[1]) - max(0.01, 0.08 * float(span[1]))
    if usable_x[1] - usable_x[0] < MIN_PART_SIZE or usable_z[1] - usable_z[0] < MIN_PART_SIZE or y_hi - y_lo < MIN_PART_SIZE:
        warnings.append(
            f"【拆盖-拒绝依据】壳体内部可用空间不足（x {usable_x[1]-usable_x[0]:.3f}m, z {usable_z[1]-usable_z[0]:.3f}m, "
            f"y {y_hi-y_lo:.3f}m），未新增内部结构。"
        )
        return added
    warnings.append(
        f"【拆盖-推断】壳体包络 x[{lo[0]:.3f},{hi[0]:.3f}] y[{lo[1]:.3f},{hi[1]:.3f}] z[{lo[2]:.3f},{hi[2]:.3f}]m；"
        f"内缩安全边界后 x[{usable_x[0]:.3f},{usable_x[1]:.3f}] z[{usable_z[0]:.3f},{usable_z[1]:.3f}] "
        f"y[{y_lo:.3f},{y_hi:.3f}]m（离地净空 {ground_clear:.3f}m），模块安装高度与厚度在此区间内推断。"
    )
    obstacles: List[Tuple[Dict[str, Any], Tuple[np.ndarray, np.ndarray]]] = [
        (p, _part_bounds(p)) for p in parts if _is_obstacle_for_interior(p)
    ]
    gap = max(0.004, 0.012 * height_m)
    inferred_thk = _clamp(0.12 * height_m, 0.012, 0.25 * height_m)
    idx = 0
    for b in blobs:
        if len(added) >= MAX_INSIDE_MODULES or len(parts) + len(added) >= MAX_PARTS:
            break
        sx_meas, sz_meas = b["size"]
        sx, sz = sx_meas, sz_meas
        xc, zc = b["center"]
        if min(sx, sz) < MIN_PART_SIZE:
            warnings.append(f"【拆盖-拒绝依据】模块候选尺寸 {sx:.3f}x{sz:.3f}m 低于 0.01m。")
            continue
        bkind = str(b.get("kind") or ("circle" if b.get("circle") else "rect")).lower()
        circle_candidate = bool(bkind == "circle" or b.get("circle"))
        if circle_candidate:
            # A circle squashed by unequal X/Z calibration: restore its true
            # diameter first, then test the axis range instead of rejecting it.
            d_true = min(sx_meas, sz_meas)
            if abs(sx_meas - sz_meas) > 1e-6:
                warnings.append(
                    f"【拆盖-核查】圆形模块像素投影 {sx_meas:.3f}x{sz_meas:.3f}m 因分轴比例不等比压扁，"
                    f"先按真尺寸 min(sx,sz)={d_true:.3f}m 还原圆柱再检查轴向范围。"
                )
            sx = sz = d_true
        x_min, x_max = xc - sx / 2.0, xc + sx / 2.0
        z_min, z_max = zc - sz / 2.0, zc + sz / 2.0
        if x_min < usable_x[0] - 1e-6 or x_max > usable_x[1] + 1e-6 or z_min < usable_z[0] - 1e-6 or z_max > usable_z[1] + 1e-6:
            warnings.append(
                f"【拆盖-拒绝依据】模块中心({xc:.3f},{zc:.3f})m 尺寸({sx:.3f},{sz:.3f})m 越出壳体内缩范围，"
                f"会出壳或压框，未采用。"
            )
            continue
        # subtract y intervals of obstacles overlapping this x/z footprint
        free: List[Tuple[float, float]] = [(y_lo, y_hi)]
        hit_names: List[str] = []
        for p, ob in obstacles:
            if ob[1][0] < x_min - gap or ob[0][0] > x_max + gap:
                continue
            if ob[1][2] < z_min - gap or ob[0][2] > z_max + gap:
                continue
            oy0, oy1 = float(ob[0][1]) - gap, float(ob[1][1]) + gap
            if oy1 <= y_lo or oy0 >= y_hi:
                continue
            hit_names.append(str(p.get("name", "")))
            nxt: List[Tuple[float, float]] = []
            for a, c in free:
                if oy1 <= a or oy0 >= c:
                    nxt.append((a, c))
                else:
                    if oy0 > a:
                        nxt.append((a, min(c, oy0)))
                    if oy1 < c:
                        nxt.append((max(a, oy1), c))
            free = nxt
            if not free:
                break
        free = [(a, c) for a, c in free if c - a >= MIN_PART_SIZE]
        if not free:
            warnings.append(
                f"【拆盖-拒绝依据】模块中心({xc:.3f},{zc:.3f})m 在壳内 y[{y_lo:.3f},{y_hi:.3f}]m 全部被"
                f"内支承梁/外露部件（{', '.join(hit_names[:4])}）占据，避让后无有效厚度，未采用。"
            )
            continue
        # choose the widest free vertical interval, tie-break to higher mounting
        free.sort(key=lambda t: (-(t[1] - t[0]), -t[0]))
        a, c = free[0]
        thk = min(inferred_thk, 0.6 * (c - a))
        thk = max(MIN_PART_SIZE, thk)
        if thk > (c - a) + 1e-6:
            warnings.append("【拆盖-拒绝依据】可用竖向净空不足 0.01m，未采用该模块。")
            continue
        yc = 0.5 * (a + c)
        rotation = [0.0, 0.0, 0.0]
        if bkind == "roller":
            # explicit horizontal cylinder, long axis follows the measured Z/X projection
            if sz >= sx:
                d, length, rotation = sx, sz, [90.0, 0.0, 0.0]
            else:
                d, length, rotation = sz, sx, [0.0, 0.0, 90.0]
            shape = "cylinder"
            size = [max(MIN_PART_SIZE, d), max(MIN_PART_SIZE, length), max(MIN_PART_SIZE, d)]
        elif circle_candidate:
            # explicit circular region always stays a cylinder (never downgraded to rounded_box)
            d = min(sx, sz)
            shape = "cylinder"
            size = [max(MIN_PART_SIZE, d), thk, max(MIN_PART_SIZE, d)]
        else:
            shape = "rounded_box"
            size = [sx, thk, sz]
        idx += 1
        part: Dict[str, Any] = {
            "name": f"内部结构{idx}",
            "group": "内部结构",
            "shape": shape,
            "color": b["color"],
            "position": [_round(xc), _round(yc), _round(zc)],
            "size": [_round(v) for v in size],
            "rotation": rotation,
        }
        if shape == "rounded_box":
            part["bevel"] = _round(_clamp(0.12 * min(size[0], size[2]), 0.002, 0.5), 5)
        cand_bounds = _part_bounds(part)
        if any(_overlaps(cand_bounds, ob, gap=0.0) for _, ob in obstacles):
            idx -= 1
            warnings.append(
                f"【拆盖-拒绝依据】模块中心({xc:.3f},{zc:.3f})m 安装后仍与既有支承/外露部件 AABB 干涉，未采用。"
            )
            continue
        if cand_bounds[0][1] <= ground_clear - 1e-6 or cand_bounds[0][1] <= 0.0:
            idx -= 1
            warnings.append("【拆盖-拒绝依据】模块离地高度不足，未采用。")
            continue
        added.append(part)
        obstacles.append((part, cand_bounds))
        warnings.append(
            f"【拆盖-采用】模块{idx}：像素色块中心映射 x={xc:.3f}m,z={zc:.3f}m，平面尺寸 {sx:.3f}x{sz:.3f}m，"
            f"颜色 {b['color']}，圆度 {b['circularity']:.2f}/填充率 {b['fill']:.2f} -> {shape}"
            f"（{'圆柱' if shape == 'cylinder' else '圆角矩形'}），编为“内部结构{idx}”（独立非运动分组“内部结构”）。"
        )
        warnings.append(
            f"【拆盖-推断】模块{idx}厚度 {thk:.3f}m（推断：0.12*height={0.12 * height_m:.3f}m 与可用净空 "
            f"{a:.3f}..{c:.3f}m 的 60% 取小，下限 0.01m），安装高度 y={yc:.3f}m 取净空中心"
            f"（范围 {a:.3f}..{c:.3f}m）；避让障碍：{', '.join(hit_names[:5]) if hit_names else '无'}。"
        )
    if not added:
        warnings.append("【拆盖-拒绝依据】所有内部色块候选均未通过壳体内部/厚度/干涉检查，未新增内部结构。")
    return added


# ---------------------------------------------------------------------------
# public entry
# ---------------------------------------------------------------------------

def refine_from_plans(views: Any, parts: Sequence[Dict[str, Any]], height_m: float) -> Tuple[List[Dict[str, Any]], List[str]]:
    """Refine external seed parts using Views.plans (top, bottom, inside).

    Returns (new_parts, warnings).  When views.plans is None or empty the input
    parts are returned unchanged with no warnings.
    """
    plans = getattr(views, "plans", None)
    if plans is None:
        return list(parts), []
    if not isinstance(plans, dict):
        return copy.deepcopy(list(parts)), ["【俯视/底面/拆盖-拒绝依据】views.plans 不是字典，未采用任何计划图。"]
    keys = [k for k in ("top", "bottom", "inside") if plans.get(k) is not None]
    if not keys:
        return list(parts), []
    h = _finite(height_m)
    if h is None or h <= 0:
        return copy.deepcopy(list(parts)), ["【俯视/底面/拆盖-拒绝依据】height_m 无效，计划图测量未采用。"]
    height_m = float(h)
    out = copy.deepcopy(list(parts))
    warnings: List[str] = []
    W, D, meta_notes = _physical_wd(views, height_m)
    warnings.extend(meta_notes)
    if W is None or D is None:
        return out, warnings
    # cross-check physical W/D against existing shell bounds
    sb = _shell_bounds(out)
    if sb is not None:
        sw = float(sb[1][0] - sb[0][0])
        sd = float(sb[1][2] - sb[0][2])
        if sw > 1e-6 and sd > 1e-6:
            dw = abs(sw - W) / max(1e-6, W)
            dd = abs(sd - D) / max(1e-6, D)
            if dw > 0.35 or dd > 0.35:
                warnings.append(
                    f"【俯视/底面/拆盖-拒绝依据】上排推算 W={W:.3f}/D={D:.3f}m 与壳体包络 "
                    f"{sw:.3f}/{sd:.3f}m 偏差 {max(dw, dd) * 100:.0f}%（超 35%），计划图测量可信度低，未采用。"
                )
                return out, warnings
            warnings.append(
                f"【俯视/底面/拆盖-核查】推算 W={W:.3f}/D={D:.3f}m 与壳体包络 {sw:.3f}/{sd:.3f}m "
                f"偏差 {max(dw, dd) * 100:.0f}%（<=35%），比例可用于落盘。"
            )
    top = plans.get("top")
    bottom = plans.get("bottom")
    inside = plans.get("inside")
    tool = plans.get("tool")
    added_bottom: List[Dict[str, Any]] = []
    added_inside: List[Dict[str, Any]] = []
    if top is None:
        warnings.append("【俯视-拒绝依据】未提供俯视计划图，顶盖圆盘/圆角盖板未测量，top_protrusion 保持基础值。")
    elif not _view_ok(top):
        warnings.append("【俯视-拒绝依据】俯视图数据无效，未采用测量。")
    else:
        try:
            _apply_top(out, top, W, D, height_m, warnings)
        except Exception as exc:
            warnings.append(f"【俯视-拒绝依据】俯视图处理失败（{type(exc).__name__}），未采用其测量。")
    if bottom is None:
        warnings.append("【底面-拒绝依据】未提供仰视计划图，轮位/胎宽与底部组件未测量。")
    elif not _view_ok(bottom):
        warnings.append("【底面-拒绝依据】仰视图数据无效，未采用测量。")
    else:
        tool_view = tool if (tool is not None and _view_ok(tool)) else None
        if tool is not None and tool_view is None:
            warnings.append("【底面-拒绝依据】工作机构正面 tool 视图数据无效，第二视角证据未采用。")
        try:
            added_bottom = _apply_bottom(out, bottom, W, D, height_m, warnings, tool=tool_view)
        except Exception as exc:
            warnings.append(f"【底面-拒绝依据】仰视图处理失败（{type(exc).__name__}），未采用其测量。")
            added_bottom = []
    if inside is None:
        warnings.append("【拆盖-拒绝依据】未提供拆盖计划图，内部结构未测量。")
    elif not _view_ok(inside):
        warnings.append("【拆盖-拒绝依据】拆盖图数据无效，未采用测量。")
    else:
        try:
            added_inside = _apply_inside(out + added_bottom, inside, W, D, height_m, warnings)
        except Exception as exc:
            warnings.append(f"【拆盖-拒绝依据】拆盖图处理失败（{type(exc).__name__}），未采用其测量。")
            added_inside = []
    for p in added_bottom + added_inside:
        if len(out) >= MAX_PARTS:
            warnings.append(f"【总装-拒绝依据】达到部件上限 {MAX_PARTS}，“{p.get('name')}”未加入。")
            continue
        out.append(p)
    # sanitize warnings (unique, bounded)
    clean: List[str] = []
    seen = set()
    for w in warnings:
        s = "".join(ch for ch in str(w) if ch >= " " and ch != "\x7f").strip()[:500]
        if s and s not in seen:
            seen.add(s)
            clean.append(s)
    return out, clean[:80]
