"""Refine a static shell from a two-row six-panel design sheet.

The top plan view supplies the rounded footprint and the split between the
light upper cover and the darker base. Front/back/left views calibrate physical
width/depth and provide the front panel, indicator lights and rear door.
All dimensions come from the supplied views and height; no product constants.
"""
from __future__ import annotations

import copy
import math
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

import cv2
import numpy as np
from scipy import ndimage

MIN_PART_SIZE = 0.01
MAX_PROFILE_POINTS = 46
SHELL_NAMES = ("upper_shell", "chassis_base", "shell_body", "front_panel", "front_light_", "back_panel")
KEEP_SUFFIXES = ("top_protrusion",)


def _hex(rgb: Sequence[float]) -> str:
    vals = []
    for c in rgb:
        try:
            v = float(c)
        except (TypeError, ValueError):
            v = 0.0
        if not math.isfinite(v):
            v = 0.0
        vals.append(int(np.clip(round(v), 0, 255)))
    return "#%02x%02x%02x" % (vals[0], vals[1], vals[2])


def _lab(rgb: np.ndarray) -> np.ndarray:
    arr = np.asarray(rgb, dtype=np.float32) / 255.0
    if arr.ndim == 1:
        arr = arr.reshape(1, 1, 3)
    elif arr.ndim == 2:
        arr = arr.reshape(-1, 1, 3)
    else:
        arr = arr.reshape(-1, 1, 3)
    return cv2.cvtColor(arr, cv2.COLOR_RGB2LAB).reshape(-1, 3)


def _median_rgb(rgb: np.ndarray, mask: np.ndarray, fallback=(128, 128, 128)) -> Tuple[float, float, float]:
    if mask is None or not bool(np.any(mask)):
        return float(fallback[0]), float(fallback[1]), float(fallback[2])
    px = rgb[mask]
    if px.size == 0:
        return float(fallback[0]), float(fallback[1]), float(fallback[2])
    med = np.median(px.reshape(-1, 3), axis=0)
    return float(med[0]), float(med[1]), float(med[2])


def _dominant_rgb(rgb: np.ndarray, mask: np.ndarray, fallback=(128, 128, 128)) -> Tuple[float, float, float]:
    if mask is None or not bool(np.any(mask)):
        return float(fallback[0]), float(fallback[1]), float(fallback[2])
    px = rgb[mask].reshape(-1, 3).astype(np.float32)
    if px.shape[0] < 8:
        return _median_rgb(rgb, mask, fallback)
    q = np.clip((px // 16.0).astype(np.int32), 0, 15)
    keys = q[:, 0] * 256 + q[:, 1] * 16 + q[:, 2]
    counts = np.bincount(keys, minlength=4096)
    top_key = int(np.argmax(counts))
    sel = keys == top_key
    if int(sel.sum()) < 4:
        return _median_rgb(rgb, mask, fallback)
    med = np.median(px[sel], axis=0)
    return float(med[0]), float(med[1]), float(med[2])


def _clamp_pos(v: float) -> float:
    return round(float(np.clip(v, -29.5, 29.5)), 5)


def _clamp_size(v: float) -> float:
    return round(float(np.clip(v, MIN_PART_SIZE, 30.0)), 5)


def _largest_component(mask: np.ndarray, min_area: int = 12) -> Optional[np.ndarray]:
    if not bool(np.any(mask)):
        return None
    n, labels, stats, _ = cv2.connectedComponentsWithStats(mask.astype(np.uint8), connectivity=8)
    if n <= 1:
        return None
    best = None
    for i in range(1, n):
        a = int(stats[i, cv2.CC_STAT_AREA])
        if a >= min_area and (best is None or a > best[0]):
            best = (a, i)
    if best is None:
        return None
    return labels == best[1]


def _clean_mask(mask: np.ndarray, close_k: int = 3) -> Optional[np.ndarray]:
    m = np.asarray(mask, dtype=np.uint8)
    if not bool(m.any()):
        return None
    if close_k >= 3:
        k = int(close_k) | 1
        m = cv2.morphologyEx(m, cv2.MORPH_CLOSE, np.ones((k, k), np.uint8))
    m = ndimage.binary_fill_holes(m > 0)
    comp = _largest_component(m, min_area=max(16, int(0.02 * int(m.sum()))))
    return comp


def _despike_near_convex(comp: np.ndarray, max_pts: int = MAX_PROFILE_POINTS) -> np.ndarray:
    """Remove short spikes on near-convex masks without erasing real notches."""
    m = np.asarray(comp, dtype=np.uint8)
    if m.ndim != 2 or not bool(m.any()):
        return m.astype(bool)
    cnts, _ = cv2.findContours(m, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    cnts = [c for c in cnts if c.shape[0] >= 3]
    if not cnts:
        return m.astype(bool)
    outer = max(cnts, key=cv2.contourArea)
    area = float(cv2.contourArea(outer))
    hull = cv2.convexHull(outer)
    hull_area = float(cv2.contourArea(hull))
    if area < 16.0 or hull_area <= 1e-6:
        return m.astype(bool)
    # Only near-convex panels: conspicuous notches keep their original silhouette.
    if area / hull_area < 0.72:
        return m.astype(bool)
    hh, ww = m.shape[:2]
    k = int(round(0.22 * float(min(hh, ww))))
    k = max(3, min(11, k | 1))
    kernel = np.ones((k, k), np.uint8)
    opened = cv2.morphologyEx(m, cv2.MORPH_OPEN, kernel)
    opened = cv2.morphologyEx(opened, cv2.MORPH_CLOSE, kernel)
    oc, _ = cv2.findContours(opened, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    oc = [c for c in oc if c.shape[0] >= 3]
    if not oc:
        return m.astype(bool)
    clean_contour = max(oc, key=cv2.contourArea)
    clean_area = float(cv2.contourArea(clean_contour))
    if clean_area < 0.72 * area:
        return m.astype(bool)
    clean_hull = cv2.convexHull(clean_contour)
    clean_hull_area = float(cv2.contourArea(clean_hull))
    if clean_hull_area > 1e-6 and clean_area / clean_hull_area >= 0.92 \
            and (clean_hull_area - clean_area) <= 0.03 * clean_hull_area:
        filled = np.zeros_like(m)
        cv2.fillConvexPoly(filled, clean_hull, 1)
        fc, _ = cv2.findContours(filled, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
        if fc and len(cv2.approxPolyDP(max(fc, key=cv2.contourArea),
                                      max(0.6, 0.0015 * float(max(filled.shape))), True)) <= max_pts:
            clean_contour = max(fc, key=cv2.contourArea)
            out = filled.astype(bool)
            return ndimage.binary_fill_holes(out)
    out = np.zeros_like(m)
    cv2.drawContours(out, [clean_contour], -1, 1, thickness=-1)
    return ndimage.binary_fill_holes(out.astype(bool))


def _mask_to_profile(mask: np.ndarray, place: Callable[[float, float], Tuple[float, float]],
                     max_pts: int = MAX_PROFILE_POINTS, inset_px: float = 0.0,
                     smooth_px: float = 0.0) -> Optional[List[List[float]]]:
    comp = _clean_mask(mask, 3)
    if comp is None:
        return None
    if smooth_px > 0.0:
        blur = cv2.GaussianBlur(comp.astype(np.uint8) * 255, (0, 0), smooth_px)
        sm = _largest_component(blur > 127, 12)
        if sm is not None and int(sm.sum()) >= 0.4 * int(comp.sum()):
            comp = ndimage.binary_fill_holes(sm)
    if inset_px > 0.25:
        dist = cv2.distanceTransform(comp.astype(np.uint8), cv2.DIST_L2, 5)
        inner = _largest_component(dist > float(inset_px), 12)
        if inner is not None and int(inner.sum()) >= 0.3 * int(comp.sum()):
            comp = ndimage.binary_fill_holes(inner)
    contours, _ = cv2.findContours(comp.astype(np.uint8) * 255, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    contours = [c for c in contours if c.shape[0] >= 3]
    if not contours:
        return None
    contour = max(contours, key=cv2.contourArea)
    if cv2.contourArea(contour) < 16.0:
        return None
    eps = max(0.6, 0.0015 * float(max(comp.shape)))
    approx = cv2.approxPolyDP(contour, eps, True)
    guard = 0
    while len(approx) > max_pts and guard < 24:
        eps *= 1.2
        approx = cv2.approxPolyDP(contour, eps, True)
        guard += 1
    if len(approx) > max_pts:
        return None
    pts: List[List[float]] = []
    for item in approx.reshape(-1, 2):
        u, v = place(float(item[0]), float(item[1]))
        if not (math.isfinite(u) and math.isfinite(v)) or abs(u) > 29.5 or abs(v) > 29.5:
            return None
        if pts and abs(pts[-1][0] - u) < 1e-6 and abs(pts[-1][1] - v) < 1e-6:
            continue
        pts.append([round(float(u), 6), round(float(v), 6)])
    if len(pts) > 1 and abs(pts[0][0] - pts[-1][0]) < 1e-6 and abs(pts[0][1] - pts[-1][1]) < 1e-6:
        pts.pop()
    if len(pts) < 3 or len(pts) >= 48:
        return None
    return pts


def _extrude(name: str, profile: List[List[float]], thickness: float, y_center: float,
             rgb: Sequence[float], bevel: float, roughness: float, metalness: float) -> Dict[str, Any]:
    return {
        "name": name,
        "group": "shell",
        "shape": "extrude",
        "color": _hex(rgb),
        "position": [0.0, _clamp_pos(y_center), 0.0],
        "size": [1.0, 1.0, _clamp_size(thickness)],
        "rotation": [-90.0, 0.0, 0.0],
        "bevel": round(float(np.clip(bevel, 0.0, 0.5)), 5),
        "roughness": round(float(roughness), 3),
        "metalness": round(float(metalness), 3),
        "profile": profile,
    }


def _view_width(view: Any) -> float:
    return float(view.x1 - view.x0)


def _split_threshold(top: Any) -> Optional[Tuple[float, float, float, bool]]:
    rgb = np.asarray(top.rgb, dtype=np.float32)
    mask = np.asarray(top.mask, dtype=bool)
    lum = rgb[mask].mean(axis=1)
    if lum.size < 64:
        return None
    u8 = np.clip(lum, 0, 255).astype(np.uint8).reshape(-1, 1)
    thr, _ = cv2.threshold(u8, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    thr = float(thr)
    bright = lum > thr
    frac = float(bright.mean())
    if frac < 0.08 or frac > 0.94:
        return thr, 128.0, 128.0, False
    mb = float(np.median(lum[bright]))
    md = float(np.median(lum[~bright]))
    distinct = (mb - md) > 38.0 and frac > 0.10 and frac < 0.92
    return thr, mb, md, distinct


def _light_split_height(views: Dict[str, Any], keys: Sequence[str], thr: float, height_m: float) -> Optional[float]:
    fracs: List[float] = []
    for key in keys:
        view = views.get(key)
        if view is None:
            continue
        mask = np.asarray(view.mask, dtype=bool)
        lum = np.asarray(view.rgb, dtype=np.float32).mean(axis=2)
        h = int(view.height)
        if h < 8:
            continue
        split_py = None
        for py in range(int(view.y1), int(view.y0) - 1, -1):
            sel = mask[py]
            if int(sel.sum()) < 6:
                continue
            frac = float((lum[py][sel] > thr).mean())
            if frac >= 0.5:
                above = 0
                checked = 0
                for py2 in range(py, max(int(view.y0), py - max(3, int(0.08 * h))), -1):
                    s2 = mask[py2]
                    if int(s2.sum()) < 6:
                        continue
                    checked += 1
                    if float((lum[py2][s2] > thr).mean()) >= 0.35:
                        above += 1
                if checked == 0 or above / float(checked) >= 0.6:
                    split_py = py
                    break
        if split_py is None:
            continue
        frac_el = (float(view.bottom) - float(split_py)) / float(view.height)
        if 0.12 <= frac_el <= 0.95:
            fracs.append(frac_el)
    if not fracs:
        return None
    frac = float(np.median(fracs))
    return float(np.clip(frac, 0.18, 0.93)) * height_m


def _wheel_parts(parts: Sequence[Dict[str, Any]]) -> List[Dict[str, float]]:
    raw: List[Dict[str, Any]] = []
    for p in parts:
        if not isinstance(p, dict):
            continue
        name = str(p.get("name", ""))
        group = str(p.get("group", ""))
        shape = str(p.get("shape", ""))
        label = (name + " " + group).lower()
        if not any(tok in label for tok in ("轮", "tire", "wheel", "tyre")):
            continue
        if shape not in ("cylinder", "torus", "lathe"):
            continue
        try:
            pos = [float(x) for x in p.get("position", [0, 0, 0])]
            size = [float(x) for x in p.get("size", [0, 0, 0])]
        except (TypeError, ValueError):
            continue
        if len(pos) != 3 or len(size) != 3:
            continue
        radius = 0.5 * max(size[0], size[2])
        width = size[1] if abs(size[1]) <= max(size[0], size[2]) else min(size)
        if shape == "lathe":
            prof = p.get("profile")
            if isinstance(prof, (list, tuple)) and len(prof) >= 3:
                try:
                    radii = [abs(float(pt[0])) for pt in prof if len(pt) >= 2]
                    half_w = [abs(float(pt[1])) for pt in prof if len(pt) >= 2]
                except (TypeError, ValueError):
                    radii, half_w = [], []
                if radii:
                    radius = max(radii)
                    width = 2.0 * max(half_w)
        if radius <= 0.0 or width <= 0.0:
            continue
        raw.append({"x": pos[0], "y": pos[1], "z": pos[2], "r": radius,
                    "inner_x": abs(pos[0]) - 0.5 * width, "width": width})
    # A wheel group (tire + hub) yields several coaxial parts; keep the outer tire.
    raw.sort(key=lambda w: w["r"], reverse=True)
    out: List[Dict[str, float]] = []
    for w in raw:
        dup = False
        for k in out:
            if abs(k["x"] - w["x"]) < 0.06 and abs(k["z"] - w["z"]) < 0.06:
                dup = True
                break
        if not dup:
            out.append(w)
    return out


def _wheel_notch_retreats(top: Any, mask_shape: Sequence[int],
                          wheel: Dict[str, float], sx: float, sz: float,
                          bevel: float) -> Tuple[float, float]:
    """Lateral X retreat and axial Z margin from bevel, contour error and wheel size."""
    r = max(1e-6, float(wheel["r"]))
    eps_px = max(0.6, 0.0015 * float(max(mask_shape)))
    smooth_px = max(0.6, 0.004 * float(top.height))
    lateral = float(bevel) + (3.0 * eps_px + 2.0 * smooth_px) * max(1e-6, float(sx))
    axial_frac = float(np.clip(0.20 + 3.0 * max(1e-6, float(sz)) / r, 0.20, 0.28))
    return lateral, axial_frac


def _apply_wheel_notches(mask: np.ndarray, top: Any, wheels: Sequence[Dict[str, float]],
                         sx: float, sz: float, half_w: float,
                         bevel: float = 0.0) -> Tuple[np.ndarray, bool]:
    if not wheels:
        return mask, False
    out = mask.astype(np.uint8).copy()
    hit = False
    hh, ww = out.shape
    min_inner = 0.12 * half_w
    for w in wheels:
        inner = float(w["inner_x"])
        if inner <= min_inner or inner >= half_w:
            continue
        lateral, axial_frac = _wheel_notch_retreats(top, out.shape, w, sx, sz, bevel)
        x_cut = max(min_inner, inner - lateral)
        rad_z = max(0.012, float(w["r"]) * (1.0 + axial_frac))
        px0 = int(math.floor(float(top.cx) + (float(w["z"]) - rad_z) / sz))
        px1 = int(math.ceil(float(top.cx) + (float(w["z"]) + rad_z) / sz))
        px0, px1 = max(0, px0), min(ww, px1)
        if px1 <= px0:
            continue
        center_py = float(top.bottom) - 0.5 * float(top.height)
        py_in = int(math.floor(center_py - x_cut / sx)) + 1
        orig = int(out.sum())
        if 0 <= py_in < hh:
            out[:py_in, px0:px1] = 0
        py_neg = int(math.ceil(center_py + x_cut / sx))
        if 0 < py_neg <= hh:
            out[py_neg:, px0:px1] = 0
        if int(out.sum()) > 0.55 * orig:
            hit = True
        else:
            out = mask.astype(np.uint8).copy()
    comp = _largest_component(out > 0, 16)
    if comp is not None and int(comp.sum()) >= 0.55 * int(mask.sum()):
        return comp, hit
    return mask, False


def _project_wheel_mask(view: Any, wheels: Sequence[Dict[str, float]], height_m: float,
                        sign_x: float, margin: float = 1.05, axis: str = "x") -> np.ndarray:
    hh, ww = view.mask.shape
    out = np.zeros((hh, ww), dtype=bool)
    s = float(view.height) / float(height_m)
    for w in wheels:
        coord = float(w[axis]) if axis in w else float(w["x"])
        cu = float(view.cx) + sign_x * coord * s
        cv = float(view.bottom) - float(w["y"]) * s
        rad = float(w["r"]) * s * margin
        if rad <= 1.0:
            continue
        x0 = max(0, int(math.floor(cu - rad)))
        x1 = min(ww, int(math.ceil(cu + rad)) + 1)
        y0 = max(0, int(math.floor(cv - rad)))
        y1 = min(hh, int(math.ceil(cv + rad)) + 1)
        if x1 <= x0 or y1 <= y0:
            continue
        yy, xx = np.ogrid[y0:y1, x0:x1]
        out[y0:y1, x0:x1] |= (xx - cu) ** 2 + (yy - cv) ** 2 <= rad * rad
    return out


def _underside_clearance(view: Any, wheels: Sequence[Dict[str, float]], height_m: float,
                         axis: str, sign: float) -> List[float]:
    mask = np.asarray(view.mask, dtype=bool)
    if mask.ndim != 2 or mask.shape[1] < 8:
        return []
    s = float(view.height) / float(height_m)
    if s <= 0.0:
        return []
    occ = _project_wheel_mask(view, wheels, height_m, sign, 1.06, axis=axis) if wheels         else np.zeros(mask.shape, dtype=bool)
    wheel_cols = occ.any(axis=0)
    ww = mask.shape[1]
    x0 = max(0, int(round(float(view.x0))))
    x1 = min(ww - 1, int(round(float(view.x1))))
    vals: List[float] = []
    for u in range(x0, x1 + 1):
        if bool(wheel_cols[u]):
            continue
        ys = np.flatnonzero(mask[:, u])
        if ys.size < 2:
            continue
        vals.append((float(view.bottom) - float(ys[-1])) / s)
    return vals


def _measure_clearance(front: Any, back: Any, left: Any,
                       wheels: Sequence[Dict[str, float]], height_m: float) -> Optional[float]:
    per_view: List[float] = []
    for view, axis, sign in ((front, "x", 1.0), (back, "x", -1.0), (left, "z", 1.0)):
        vals = [v for v in _underside_clearance(view, wheels, height_m, axis, sign) if v > -1e-6]
        if len(vals) < 8:
            continue
        arr = np.asarray(vals, dtype=np.float64)
        # 60th percentile favours the flat underside over round corners / inner lip.
        per_view.append(float(np.percentile(arr, 60.0)))
    if not per_view:
        return None
    return float(np.clip(np.median(per_view), 0.0, 0.45 * height_m))


def _accent_rgb_from_view(view: Any) -> Optional[Tuple[float, float, float]]:
    if view is None or not hasattr(view, "mask") or not hasattr(view, "rgb"):
        return None
    mask = np.asarray(view.mask, dtype=bool)
    if int(mask.sum()) < 128:
        return None
    rgb = np.asarray(view.rgb, dtype=np.uint8)
    px = rgb[mask].astype(np.int16)
    if px.size == 0:
        return None
    mx = px.max(axis=1)
    mn = px.min(axis=1)
    chroma = mx - mn
    sel = (chroma >= 12) & (mx < 150) & (mx >= 28)
    if int(sel.sum()) < max(200, int(0.01 * int(mask.sum()))):
        return None
    m = np.zeros_like(mask)
    ys, xs = np.nonzero(mask)
    m[ys[sel], xs[sel]] = True
    return _median_rgb(rgb, m)


def _chassis_rgb(views: Any, plans: Any, front: Any, back: Any, left: Any) -> Optional[Tuple[float, float, float]]:
    cands: List[Tuple[float, float, float]] = []
    bottom = plans.get("bottom") if isinstance(plans, dict) else None
    for view in (bottom, left, front, back):
        c = _accent_rgb_from_view(view)
        if c is not None:
            cands.append(c)
    if not cands:
        return None
    arr = np.asarray(cands, dtype=np.float32)
    med = np.median(arr, axis=0)
    return float(med[0]), float(med[1]), float(med[2])


def _detect_panel_and_lights(view: Any, height_m: float, split_m: float, width_m: float,
                             wheels: Sequence[Dict[str, float]], side: str, front_z: float,
                             back_z: float, warnings: List[str]) -> List[Dict[str, Any]]:
    mask = np.asarray(view.mask, dtype=bool)
    rgb = np.asarray(view.rgb, dtype=np.uint8)
    hh, ww = mask.shape
    s = float(view.height) / float(height_m)
    yy, xx = np.mgrid[0:hh, 0:ww]
    x_m = (xx.astype(np.float32) - float(view.cx)) / s
    y_m = (float(view.bottom) - yy.astype(np.float32)) / s
    sign_x = 1.0 if side == "front" else -1.0
    if side == "back":
        x_m = -x_m
    lower = mask & (y_m >= 0.015 * height_m) & (y_m <= 0.97 * height_m) \
        & (np.abs(x_m) <= 0.55 * width_m)
    lower_area = int(lower.sum())
    if lower_area < 120:
        return []
    lpx = rgb[lower].astype(np.int16)
    chroma_all = lpx.max(axis=1) - lpx.min(axis=1)
    chroma_mask = np.zeros_like(lower)
    if int((chroma_all > 12).sum()) >= 200:
        cy, cx_ = np.nonzero(lower)
        selc = chroma_all > 12
        chroma_mask[cy[selc], cx_[selc]] = True
    base_rgb = _dominant_rgb(rgb, chroma_mask if bool(chroma_mask.any()) else lower)
    base_lab = _lab(np.asarray(base_rgb, dtype=np.float32))[0]
    ys, xs = np.nonzero(lower)
    px_lab = _lab(rgb[ys, xs])
    dist = np.linalg.norm(px_lab - base_lab, axis=1)
    lum_px = px_lab[:, 0]
    dark_lim = float(min(55.0, max(22.0, float(base_lab[0]) - 2.0)))
    cand_sel = (dist > 11.5) & (lum_px < dark_lim)
    cand = np.zeros((hh, ww), dtype=np.uint8)
    cand[ys[cand_sel], xs[cand_sel]] = 1
    k = max(3, int(round(0.008 * float(view.height))) | 1)
    cand = cv2.morphologyEx(cand, cv2.MORPH_OPEN, np.ones((k, k), np.uint8))
    cand = cv2.morphologyEx(cand, cv2.MORPH_CLOSE, np.ones((k, k), np.uint8))
    ring = cand > 0
    cand = ndimage.binary_fill_holes(ring).astype(np.uint8)
    wheel_occ = _project_wheel_mask(view, wheels, height_m, sign_x)
    n, labels, stats, _ = cv2.connectedComponentsWithStats(cand, connectivity=8)
    best = None
    for i in range(1, n):
        area = int(stats[i, cv2.CC_STAT_AREA])
        bx = int(stats[i, cv2.CC_STAT_LEFT])
        by = int(stats[i, cv2.CC_STAT_TOP])
        bw = int(stats[i, cv2.CC_STAT_WIDTH])
        bh = int(stats[i, cv2.CC_STAT_HEIGHT])
        if area < max(120, int(0.01 * lower_area)) or bw <= 0 or bh <= 0:
            continue
        if by <= int(float(view.y0)) + max(2, int(0.03 * float(view.height))):
            continue
        comp = labels == i
        overlap = float((comp & wheel_occ).sum()) / float(area)
        if overlap > 0.30:
            continue
        pw = bw / s
        ph = bh / s
        if pw < 0.18 * width_m or pw > 0.96 * width_m or ph < 0.022 * height_m or ph > 0.90 * height_m:
            continue
        cx_m = ((bx + bw / 2.0) - float(view.cx)) / s * sign_x
        if abs(cx_m) > 0.20 * width_m:
            continue
        fill = area / float(max(1, bw * bh))
        if fill < 0.42 or fill > 0.995:
            continue
        aspect = bw / float(max(1, bh))
        if aspect < 1.05 or aspect > 10.0:
            continue
        comp_rgb = _median_rgb(rgb, comp)
        comp_lab = _lab(np.asarray(comp_rgb, dtype=np.float32))[0]
        ring_frac = float((comp & ring).sum()) / float(max(1, area))
        same_accent = float(np.linalg.norm(comp_lab - base_lab)) < 10.0
        if same_accent:
            # A rear service door can share the accent colour when framed by a dark trim on a lighter shell.
            if not (side == "back" and 0.02 <= ring_frac <= 0.60 and fill >= 0.75):
                continue
        elif float(comp_lab[0]) > 62.0:
            continue
        score = area * (1.0 - abs(cx_m) / max(1e-6, width_m))
        if best is None or score > best[0]:
            best = (score, comp, bx, by, bw, bh, comp_rgb)
    if best is None:
        return []
    _sc, comp, bx, by, bw, bh, panel_rgb = best
    panel_w = bw / s
    panel_h = bh / s
    panel_x = ((bx + bw / 2.0) - float(view.cx)) / s * sign_x
    panel_y = (float(view.bottom) - (by + bh / 2.0)) / s
    thickness = float(np.clip(0.022 * height_m, MIN_PART_SIZE, 0.06))
    seat = 0.0015 * height_m
    if side == "front":
        z_center = front_z + thickness / 2.0 - seat
        panel_outer = z_center + thickness / 2.0
        name = "front_panel"
    else:
        z_center = back_z - thickness / 2.0 + seat
        panel_outer = z_center - thickness / 2.0
        name = "back_panel"
    bevel = float(min(0.5, 0.012 * height_m, thickness * 0.4))
    panel_profile: Optional[List[List[float]]] = None
    comp_crop = comp[by:by + bh, bx:bx + bw]
    row_w = comp_crop.sum(axis=1).astype(np.float64)
    row_valid = np.flatnonzero(row_w > 0)
    if row_valid.size >= 4:
        band = max(1, int(row_valid.size // 5))
        top_w = float(np.median(row_w[row_valid[:band]]))
        bot_w = float(np.median(row_w[row_valid[-band:]]))
        width_ratio = abs(top_w - bot_w) / max(1.0, max(top_w, bot_w))
        comp_fill = float(comp_crop.sum()) / float(max(1, bw * bh))
        if width_ratio >= 0.12 or (comp_fill <= 0.86 and width_ratio >= 0.05):
            cu = bx + bw / 2.0
            cv = by + bh / 2.0

            def place_panel(u: float, v: float) -> Tuple[float, float]:
                return (u - cu) / s * sign_x, (cv - v) / s

            panel_max_pts = 16
            panel_comp = _despike_near_convex(comp, max_pts=panel_max_pts)
            cand = _mask_to_profile(panel_comp, place_panel, max_pts=panel_max_pts,
                                    smooth_px=max(0.6, 0.004 * float(view.height)))
            if cand is not None and len(cand) >= 3:
                panel_profile = cand
    if panel_profile is not None:
        panel_part = {
            "name": name,
            "group": "shell",
            "shape": "extrude",
            "color": _hex(panel_rgb),
            "position": [_clamp_pos(panel_x), _clamp_pos(panel_y), _clamp_pos(z_center)],
            "size": [1.0, 1.0, _clamp_size(thickness)],
            "rotation": [0.0, 0.0, 0.0],
            "bevel": round(bevel, 5),
            "roughness": 0.42,
            "metalness": 0.05,
            "profile": panel_profile,
        }
        warnings.append(f"【观测】{'正面' if side == 'front' else '背面'}面板轮廓呈明显梯形/圆弧，按真实掩膜轮廓生成贴合薄板。")
    else:
        panel_part = {
            "name": name,
            "group": "shell",
            "shape": "rounded_box",
            "color": _hex(panel_rgb),
            "position": [_clamp_pos(panel_x), _clamp_pos(panel_y), _clamp_pos(z_center)],
            "size": [_clamp_size(panel_w), _clamp_size(panel_h), _clamp_size(thickness)],
            "rotation": [0.0, 0.0, 0.0],
            "bevel": round(bevel, 5),
            "roughness": 0.42,
            "metalness": 0.05,
        }
    parts = [panel_part]
    panel_lab = _lab(np.asarray(panel_rgb, dtype=np.float32))[0]
    pys, pxs = np.nonzero(comp)
    pxlab = _lab(rgb[pys, pxs])
    light_sel = (pxlab[:, 0] > float(panel_lab[0]) + 30.0) & (pxlab[:, 0] < 245.0)
    lmask = np.zeros((hh, ww), dtype=np.uint8)
    lmask[pys[light_sel], pxs[light_sel]] = 1
    lmask = cv2.morphologyEx(lmask, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    ln, llab, lstats, _ = cv2.connectedComponentsWithStats(lmask, connectivity=8)
    panel_area = max(1, len(pys))
    lights: List[Dict[str, Any]] = []
    for i in range(1, ln):
        la = int(lstats[i, cv2.CC_STAT_AREA])
        lx = int(lstats[i, cv2.CC_STAT_LEFT])
        ly = int(lstats[i, cv2.CC_STAT_TOP])
        lw = int(lstats[i, cv2.CC_STAT_WIDTH])
        lh = int(lstats[i, cv2.CC_STAT_HEIGHT])
        if la < max(10, int(0.0004 * panel_area)) or la > 0.12 * panel_area:
            continue
        if lw <= 0 or lh <= 0 or max(lw, lh) / float(min(lw, lh)) > 1.7:
            continue
        if lx <= bx or ly <= by or lx + lw >= bx + bw or ly + lh >= by + bh:
            continue
        blob = llab[ly:ly + lh, lx:lx + lw] == i
        if la / float(max(1, lw * lh)) < 0.50:
            continue
        cnts, _ = cv2.findContours(blob.astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        if not cnts:
            continue
        c = max(cnts, key=cv2.contourArea)
        per = cv2.arcLength(c, True)
        if per <= 1e-3 or 4.0 * math.pi * cv2.contourArea(c) / (per * per) < 0.48:
            continue
        blob_rgb = _median_rgb(rgb[ly:ly + lh, lx:lx + lw], blob)
        blob_lab = _lab(np.asarray(blob_rgb, dtype=np.float32))[0]
        if float(blob_lab[0]) <= float(panel_lab[0]) + 22.0:
            continue
        diameter = 2.0 * math.sqrt(la / math.pi) / s * 0.94
        if diameter < MIN_PART_SIZE:
            continue
        light_x = ((lx + lw / 2.0) - float(view.cx)) / s * sign_x
        light_y = (float(view.bottom) - (ly + lh / 2.0)) / s
        lt = float(np.clip(0.012 * height_m, MIN_PART_SIZE, 0.035))
        light_z = panel_outer + 0.15 * lt if side == "front" else panel_outer - 0.15 * lt
        lights.append({
            "name": f"{side}_light_{len(lights) + 1}",
            "group": "shell",
            "shape": "cylinder",
            "color": _hex(blob_rgb),
            "position": [_clamp_pos(light_x), _clamp_pos(light_y), _clamp_pos(light_z)],
            "size": [_clamp_size(diameter), _clamp_size(lt), _clamp_size(diameter)],
            "rotation": [90.0, 0.0, 0.0],
            "emissive": _hex(blob_rgb),
            "emissiveIntensity": 0.6,
            "roughness": 0.25,
            "metalness": 0.0,
            "role": "light",
        })
        if len(lights) >= 6:
            break
    if lights:
        lights.sort(key=lambda p: float(p["position"][0]))
        for idx, item in enumerate(lights):
            item["name"] = f"{side}_light_{idx + 1}"
        parts.extend(lights)
    label = "正面" if side == "front" else "背面"
    what = "深色圆角面板" if side == "front" else "深色检修门"
    warnings.append(
        f"【观测】{label}检出可信{what}（约 {panel_w:.3f}×{panel_h:.3f} 米），按薄板贴合外壳表面。"
    )
    if lights:
        warnings.append(f"【观测】{label}面板内检出 {len(lights)} 个浅色圆形指示灯，按薄圆柱发光件贴合面板。")
    return parts


def _strip_old(parts: Sequence[Dict[str, Any]]) -> Tuple[List[Dict[str, Any]], Optional[Dict[str, Any]]]:
    kept: List[Dict[str, Any]] = []
    old_front_panel: Optional[Dict[str, Any]] = None
    for p in parts:
        if not isinstance(p, dict):
            continue
        name = str(p.get("name", ""))
        if any(name.startswith(prefix) for prefix in KEEP_SUFFIXES):
            kept.append(copy.deepcopy(p))
            continue
        if name in ("upper_shell", "chassis_base", "shell_body", "front_panel", "back_panel") \
                or name.startswith("upper_shell_") or name.startswith("front_light_") \
                or name.startswith("back_light_"):
            if name == "front_panel":
                old_front_panel = copy.deepcopy(p)
            continue
        kept.append(copy.deepcopy(p))
    return kept, old_front_panel


def _detect_back_door_lines(view: Any, height_m: float, split_m: float, width_m: float,
                             front_z: float, back_z: float, warnings: List[str]) -> List[Dict[str, Any]]:
    mask = np.asarray(view.mask, dtype=bool)
    rgb = np.asarray(view.rgb, dtype=np.uint8)
    hh, ww = mask.shape
    s = float(view.height) / float(height_m)
    yy, xx = np.mgrid[0:hh, 0:ww]
    x_m = -((xx.astype(np.float32) - float(view.cx)) / s)
    y_m = (float(view.bottom) - yy.astype(np.float32)) / s
    lower = mask & (y_m >= 0.03 * height_m) & (y_m <= max(0.02 * height_m, split_m * 0.96)) \
        & (np.abs(x_m) <= 0.34 * width_m)
    if int(lower.sum()) < 200:
        return []
    probe = np.zeros_like(mask)
    probe[lower] = True
    base_rgb = _dominant_rgb(rgb, probe)
    base_lab = _lab(np.asarray(base_rgb, dtype=np.float32))[0]
    ys, xs = np.nonzero(probe)
    lab = _lab(rgb[ys, xs])
    grow = int(round(0.30 * (float(lab[:, 0].max() - lab[:, 0].min()) + 1.0)))
    line_sel = (lab[:, 0] < float(base_lab[0]) - max(5.0, 0.28 * grow)) & \
        (np.linalg.norm(lab - base_lab, axis=1) > 9.0)
    line = np.zeros((hh, ww), dtype=np.uint8)
    line[ys[line_sel], xs[line_sel]] = 1
    k = max(3, int(round(0.004 * float(view.height))) | 1)
    line = cv2.morphologyEx(line, cv2.MORPH_CLOSE, np.ones((k, 3), np.uint8))
    y0i, y1i = int(max(0, np.floor(float(view.bottom) - split_m * s))), int(min(hh, np.ceil(float(view.bottom))))
    cx0 = max(0, int(round(float(view.cx) - 0.34 * width_m * s)))
    cx1 = min(ww, int(round(float(view.cx) + 0.34 * width_m * s)))
    if y1i <= y0i + 4 or cx1 <= cx0 + 4:
        return []
    sub = line[y0i:y1i, cx0:cx1]
    row_counts = sub.sum(axis=1)
    col_counts = sub.sum(axis=0)
    min_row = max(8, int(0.10 * (cx1 - cx0)))
    min_col = max(8, int(0.18 * (y1i - y0i)))
    rows = np.flatnonzero(row_counts >= min_row)
    cols = np.flatnonzero(col_counts >= min_col)
    if rows.size < 4 or cols.size < 4:
        return []
    # cluster adjacent row/col indices
    def clusters(idx: np.ndarray, gap: int = 4) -> List[Tuple[int, int]]:
        out: List[Tuple[int, int]] = []
        start = prev = int(idx[0])
        for raw in idx[1:]:
            cur = int(raw)
            if cur - prev - 1 <= gap:
                prev = cur
            else:
                out.append((start, prev))
                start = prev = cur
        out.append((start, prev))
        return out
    rc = clusters(rows)
    cc = clusters(cols)
    if len(rc) < 2 or len(cc) < 2:
        return []
    top_r = rc[0]
    bot_r = rc[-1]
    left_c = cc[0]
    right_c = cc[-1]
    by0 = y0i + top_r[0]
    by1 = y0i + bot_r[1] + 1
    bx0 = cx0 + left_c[0]
    bx1 = cx0 + right_c[1] + 1
    bw, bh = bx1 - bx0, by1 - by0
    if bw <= 0 or bh <= 0:
        return []
    pw = bw / s
    ph = bh / s
    if pw < 0.18 * width_m or pw > 0.96 * width_m or ph < 0.025 * height_m or ph > 0.95 * split_m:
        return []
    fill = float((line[by0:by1, bx0:bx1] > 0).mean())
    if fill > 0.45:
        return []
    center_x = -((bx0 + bw / 2.0) - float(view.cx)) / s
    if abs(center_x) > 0.18 * width_m:
        return []
    thickness = float(np.clip(0.022 * height_m, MIN_PART_SIZE, 0.06))
    z_face = back_z - 0.002 * height_m
    panel_y = (float(view.bottom) - (by0 + bh / 2.0)) / s
    part = {
        "name": "back_panel",
        "group": "shell",
        "shape": "rounded_box",
        "color": _hex(base_rgb),
        "position": [_clamp_pos(center_x), _clamp_pos(panel_y), _clamp_pos(z_face + thickness / 2.0)],
        "size": [_clamp_size(pw), _clamp_size(ph), _clamp_size(thickness)],
        "rotation": [0.0, 0.0, 0.0],
        "bevel": round(float(min(0.5, 0.012 * height_m, thickness * 0.4)), 5),
        "roughness": 0.42,
        "metalness": 0.05,
    }
    warnings.append(
        f"【观测】背面检出可信深色检修门轮廓（约 {pw:.3f}×{ph:.3f} 米），按薄板贴合外壳表面。"
    )
    return [part]


def refine_shell(views: Any, parts: Sequence[Dict[str, Any]], height_m: Any
                 ) -> Tuple[List[Dict[str, Any]], List[str]]:
    """Refine shell parts from plan views; returns (parts, warnings)."""
    warnings: List[str] = []
    try:
        h = float(height_m)
    except (TypeError, ValueError):
        return copy.deepcopy(list(parts)), ["【警告】目标高度无效，保留原壳体部件。"]
    if not math.isfinite(h) or h <= 0.0:
        return copy.deepcopy(list(parts)), ["【警告】目标高度无效，保留原壳体部件。"]
    plans = getattr(views, "plans", None)
    top = plans.get("top") if isinstance(plans, dict) else None
    if top is None or not hasattr(top, "mask") or not hasattr(top, "rgb"):
        return copy.deepcopy(list(parts)), ["【假设】未检测到俯视图，保留原有壳体与面板部件。"]
    try:
        front = views["front"]
        left = views["left"]
        back = views["back"]
    except Exception:
        return copy.deepcopy(list(parts)), ["【假设】缺少正/侧/背视图，保留原有壳体与面板部件。"]
    top_mask = np.asarray(top.mask, dtype=bool)
    if int(top_mask.sum()) < 64 or float(top.height) < 8.0:
        return copy.deepcopy(list(parts)), ["【假设】俯视图主体过小，保留原有壳体与面板部件。"]

    width_m = h * _view_width(front) / max(1.0, float(front.height))
    depth_m = h * _view_width(left) / max(1.0, float(left.height))
    back_w = h * _view_width(back) / max(1.0, float(back.height))
    if abs(back_w - width_m) / max(1e-6, width_m) > 0.08:
        warnings.append(
            f"【警告】背面实测宽 {back_w:.3f} m 与正面 {width_m:.3f} m 偏差较大，按正面宽度标定并请复核视角比例。"
        )
    if width_m < 0.05 or depth_m < 0.05:
        return copy.deepcopy(list(parts)), ["【警告】正/侧视主体比例无效，保留原有壳体与面板部件。"]
    sx = width_m / max(1.0, float(top.height))
    span_z_px = max(1.0, float(top.x1 - top.x0))
    sz = depth_m / span_z_px

    kept, old_front_panel = _strip_old(parts)
    wheels = _wheel_parts(parts)
    top_pro = next((p for p in kept if str(p.get("name", "")).startswith("top_protrusion")), None)
    upper_top = h
    if top_pro is not None:
        try:
            pro_pos = [float(v) for v in top_pro.get("position", [0, 0, 0])]
            pro_size = [float(v) for v in top_pro.get("size", [0, 0, 0])]
            bottom = pro_pos[1] - pro_size[1] / 2.0
            if 0.1 * h < bottom <= h:
                upper_top = min(h, bottom)
        except (TypeError, ValueError, IndexError):
            pass

    thr_info = _split_threshold(top)
    if thr_info is None:
        thr, bright_med, dark_med, distinct = 128.0, 128.0, 128.0, False
    else:
        thr, bright_med, dark_med, distinct = thr_info
    top_lum = np.asarray(top.rgb, dtype=np.float32).mean(axis=2)
    bright_mask = top_mask & (top_lum > thr)
    dark_mask = top_mask & ~(top_lum > thr)
    use_bicolor = distinct and int(bright_mask.sum()) > 64 and int(dark_mask.sum()) > 64

    split_h = _light_split_height({"front": front, "left": left, "back": back}, ("front", "left", "back"),
                                  thr, h) if use_bicolor else None
    if split_h is None:
        split_h = 0.5 * h
        warnings.append("【假设】正/侧视未能测出上盖亮暗分界高度，暂按半高拆分为可隐藏上盖与底盘并请复核。")
    split_h = float(np.clip(split_h, 0.16 * h, 0.94 * h))
    if upper_top <= split_h + 0.02 * h:
        upper_top = h
    upper_t = max(MIN_PART_SIZE, upper_top - split_h)
    base_t = max(MIN_PART_SIZE, split_h)
    bevel = float(min(0.5, 0.012 * h, 0.45 * min(upper_t, base_t)))

    full_mask, notched = _apply_wheel_notches(top_mask, top, wheels, sx, sz, 0.5 * width_m, bevel)
    if use_bicolor:
        cover_core = bright_mask
        k = max(5, int(round(0.025 * float(top.height))) | 1)
        closed = cv2.morphologyEx(cover_core.astype(np.uint8), cv2.MORPH_CLOSE, np.ones((k, k), np.uint8))
        closed = ndimage.binary_fill_holes(closed > 0)
        upper_mask = _largest_component(closed, max(16, int(0.25 * int(top_mask.sum()))))
        if upper_mask is None or int(upper_mask.sum()) < 0.25 * int(top_mask.sum()):
            upper_mask = top_mask if notched else full_mask
            warnings.append("【假设】俯视上盖色块不足以稳定提取独立轮廓，上壳暂按整体平面轮廓拆层。")
        dark_sel = dark_mask & full_mask
        dark_px = np.asarray(top.rgb, dtype=np.int16)[dark_sel]
        chroma = (dark_px.max(axis=1) - dark_px.min(axis=1)) if dark_px.size else np.zeros(0)
        chroma_sel = chroma > 10 if chroma.size else None
        base_rgb = _dominant_rgb(top.rgb, dark_sel)
        if chroma_sel is not None and int(chroma_sel.sum()) > 32:
            cm = np.zeros_like(dark_sel)
            dys, dxs = np.nonzero(dark_sel)
            cm[dys[chroma_sel], dxs[chroma_sel]] = True
            base_rgb = _median_rgb(top.rgb, cm, base_rgb)
        upper_rgb = _median_rgb(top.rgb, bright_mask, _median_rgb(top.rgb, top_mask))
    else:
        upper_mask = top_mask if notched else full_mask
        base_rgb = _median_rgb(top.rgb, full_mask)
        upper_rgb = _median_rgb(top.rgb, full_mask)
        warnings.append("【假设】俯视图未见明显亮暗分色，上壳与底盘暂按同一轮廓与色层拆分并请复核。")
    # Only wheels that actually reach above the split height may notch the upper cover;
    # wheels wholly below the split leave the bright smooth top silhouette uncut.
    upper_wheels = [w for w in wheels if float(w["y"]) + float(w["r"]) > split_h + 0.01 * h]
    if upper_wheels:
        upper_mask, upper_notched = _apply_wheel_notches(upper_mask, top, upper_wheels, sx, sz, 0.5 * width_m, bevel)
    else:
        upper_notched = False

    def place(px: float, py: float) -> Tuple[float, float]:
        x = ((float(top.bottom) - py) - 0.5 * float(top.height)) * sx
        z = (px - float(top.cx)) * sz
        return x, -z

    inset_px = bevel / max(1e-6, (sx + sz) / 2.0) if bevel > 0.001 else 0.0
    smooth_px = max(0.6, 0.004 * float(top.height))
    upper_profile = _mask_to_profile(upper_mask, place, inset_px=inset_px, smooth_px=smooth_px)
    base_profile = _mask_to_profile(full_mask, place, inset_px=inset_px, smooth_px=smooth_px)
    if base_profile is None:
        return copy.deepcopy(list(parts)), ["【假设】俯视轮廓过于退化，保留原有壳体与面板部件。"]
    if upper_profile is None:
        upper_profile = base_profile

    accent_rgb = _chassis_rgb(views, plans, front, back, left)
    if accent_rgb is not None:
        base_rgb = accent_rgb
        warnings.append(
            "【观测】底盘/饰层颜色取自底视或侧面实测深色饰面（%s），不沿用顶面雷达灰。"
            % _hex(base_rgb)
        )
    clearance = _measure_clearance(front, back, left, wheels, h)
    if clearance is None:
        clearance = 0.0
        warnings.append("【假设】正/背/左侧视图未测出非轮区壳底净空，暂按底盘贴地处理并请复核。")
    clearance = float(min(max(clearance, 0.0), max(0.0, split_h - max(MIN_PART_SIZE, 0.012 * h))))
    base_t = max(MIN_PART_SIZE, split_h - clearance)
    base_part = _extrude("chassis_base", base_profile, base_t, clearance + base_t / 2.0,
                         base_rgb, bevel, 0.48, 0.16)
    upper_part = _extrude("upper_shell", upper_profile, upper_t, split_h + upper_t / 2.0,
                          upper_rgb, bevel, 0.42, 0.05)
    shell_parts = [upper_part, base_part]

    # New density-shell geometry does not expand the profile outward by bevel;
    # seat front/back panels and lights on the actual upper shell envelope.
    upper_z_vals = [-float(p[1]) for p in upper_profile]
    front_z = max(upper_z_vals)
    back_z = min(upper_z_vals)
    warnings.append(
        "【观测】壳体平面轮廓取自俯视图并保留圆角，宽/深按正面与左侧视图主体比例标定（正/背视宽约 %.3f m，左侧深约 %.3f m）。"
        % (width_m, depth_m)
    )
    if use_bicolor:
        warnings.append(
            "【观测】俯视图按上盖亮色与主体深色分界拆出可隐藏上盖（厚约 %.3f m）与底盘（高约 %.3f m），分界高度由正/侧视亮暗过渡核对。"
            % (upper_t, base_t)
        )
    warnings.append(
        "【观测】底盘离地净空约 %.3f m 由正面/背面中间去轮区底边与左侧非轮区下缘中位测得；底盘自该高度起，轮组保持接地。"
        % clearance
    )
    if notched:
        scoped = "底盘与上盖" if upper_notched else "底盘"
        warnings.append(
            "【假设】%s平面轮廓在轮位处开设避让缺口，横向按倒角与采样简化误差退让，纵向按轮径外扩 20%%~28%% 容纳轮位拟合偏差，避免埋轮。"
            % scoped
        )
    warnings.append("【假设】上盖可隐藏后露出的内部未逐件测量，底盘按实体平面拉伸近似；内部组件与轮/刷保持原有分件。")

    panel_parts = _detect_panel_and_lights(front, h, split_h, width_m, wheels, "front", front_z, back_z, warnings)
    if not panel_parts and old_front_panel is not None:
        panel_parts = [old_front_panel]
        warnings.append("【假设】正面未检出新的深色面板，保留原有 front_panel 以避免重复。")
    back_parts = _detect_panel_and_lights(back, h, split_h, width_m, wheels, "back", front_z, back_z, warnings)
    if not back_parts:
        back_parts = _detect_back_door_lines(back, h, split_h, width_m, front_z, back_z, warnings)

    new_parts = shell_parts + panel_parts + back_parts
    out = new_parts + kept
    if len(out) > 120:
        out = out[:120]
        warnings.append("【警告】细化后部件总数超过 120 上限，已截断多余保留部件。")
    return out, warnings
