"""Recover front-view brush disk observations from a multi-panel design sheet.

The legacy detector relies on fine high-pass radial texture and misses dense
black bristle disks with a bright metallic core. This module proposes circle
centers with multi-threshold Hough, refines the outer radius from the radial
boundary edge peak, then keeps a candidate only when it shows a bright neutral
core, a dark achromatic bristle annulus, full circular radial periodicity and
ground support in the front view (brush axis along Z). When the boundary peak
locks onto the bright axle cap instead of the bristle rim, a ground-aligned
radius is tested on a small scale neighborhood and snapped back to the support
plane after the same verification thresholds pass. Old single-row sheets with
no front view are returned unchanged.
"""
from __future__ import annotations

import math
from typing import Any, Dict, List, Optional, Tuple

import cv2
import numpy as np
from scipy import ndimage

VIEW_KEY = "front"
BRUSH_KIND = "brush"
WORK_HEIGHT = 320.0

# All size/position thresholds are fractions of the segmented object height.
R_MIN_FRAC = 0.06
R_MAX_FRAC = 0.30
CENTER_CLUSTER_FRAC = 0.06
LOWER_MIN_FRAC = 0.50
SUPPORT_TOL_FRAC = 0.08

CORE_REL = 0.30
ANNULUS_IN = 0.38
ANNULUS_OUT = 0.90
SPOKE_IN = 0.45
SPOKE_OUT = 0.88

MIN_CORE_BRIGHT = 0.35
MIN_CORE_CONTRAST = 40.0
MIN_ANNULUS_DARK = 0.55
MAX_ANNULUS_SAT = 60.0
MAX_ANNULUS_LUM = 110.0
MIN_ANNULUS_IN_MASK = 0.85
MIN_RADIAL_HP = 3.0
MIN_SPOKE_PEAKS = 10
MIN_RADIAL_COHERENCE = 0.55
MIN_CONFIDENCE = 0.50

# Ground-aligned fallback when the boundary peak locks onto the axle cap.
GROUND_RADIUS_SCALES = (1.0, 0.98, 1.02, 1.03)
FALLBACK_CORE_FRAC = 0.08
MIN_FALLBACK_CORE_BRIGHT = 0.50
FALLBACK_EDGE_WINDOW = 1.5
MIN_FALLBACK_EDGE = 15.0
MIN_FALLBACK_EDGE_RATIO = 2.0


def _copy_obs(observations: Any) -> List[Dict[str, Any]]:
    if not isinstance(observations, (list, tuple)):
        return []
    return [dict(o) for o in observations if isinstance(o, dict)]


def _prepare(view: Any) -> Optional[Dict[str, Any]]:
    try:
        rgb = np.asarray(view.rgb)
        mask = np.asarray(view.mask, dtype=bool)
        height = float(view.height)
        bottom = float(view.bottom)
        x0, y0 = float(view.x0), float(view.y0)
        x1, y1 = float(view.x1), float(view.y1)
    except (AttributeError, TypeError, ValueError):
        return None
    if rgb.ndim != 3 or rgb.shape[2] < 3 or mask.ndim != 2:
        return None
    h, w = rgb.shape[:2]
    if mask.shape[:2] != (h, w) or h < 8 or w < 8 or height < 4.0:
        return None
    if int(mask.sum()) < 16:
        return None
    rgb3 = np.ascontiguousarray(rgb[:, :, :3])
    gray = cv2.cvtColor(rgb3, cv2.COLOR_RGB2GRAY)
    sat = cv2.cvtColor(rgb3, cv2.COLOR_RGB2HSV)[:, :, 1]
    scale = WORK_HEIGHT / height
    sw = max(8, int(round(w * scale)))
    sh = max(8, int(round(h * scale)))
    interp = cv2.INTER_AREA if scale < 1.0 else cv2.INTER_LINEAR
    gray_u8 = cv2.resize(gray, (sw, sh), interpolation=interp)
    gray_w = gray_u8.astype(np.float32)
    sat_w = cv2.resize(sat, (sw, sh), interpolation=interp).astype(np.float32)
    mask_w = cv2.resize(mask.astype(np.uint8) * 255, (sw, sh),
                        interpolation=interp) > 127
    blur = cv2.GaussianBlur(gray_u8, (0, 0), 1.4)
    sx = sw / float(w)
    sy = sh / float(h)
    return {
        "gray": gray_w,
        "sat": sat_w,
        "mask": mask_w,
        "blur": blur,
        "sx": sx,
        "sy": sy,
        "x0": x0 * sx,
        "y0": y0 * sy,
        "x1": x1 * sx,
        "y1": y1 * sy,
        "height": max(1.0, (y1 - y0) * sy),
        "bottom": bottom * sy,
    }


def _hough_centers(prep: Dict[str, Any]) -> List[Tuple[float, float]]:
    H = WORK_HEIGHT
    rmin = max(4, int(round(R_MIN_FRAC * H)))
    rmax = max(rmin + 1, int(round(R_MAX_FRAC * H)))
    min_dist = max(4, int(round(0.08 * H)))
    blur = np.ascontiguousarray(prep["blur"], dtype=np.uint8)
    raw: List[Tuple[float, float]] = []
    for p2 in (0.60, 0.45):
        circles = cv2.HoughCircles(
            blur, cv2.HOUGH_GRADIENT_ALT, dp=1.5, minDist=min_dist,
            param1=120.0, param2=p2, minRadius=rmin, maxRadius=rmax)
        if circles is None:
            continue
        for x, y, _r in circles[0]:
            xf, yf = float(x), float(y)
            if math.isfinite(xf) and math.isfinite(yf):
                raw.append((xf, yf))
    clusters: List[Dict[str, Any]] = []
    tol = CENTER_CLUSTER_FRAC * H
    for x, y in raw:
        best = None
        best_d = tol * tol
        for cl in clusters:
            d = (x - cl["x"]) ** 2 + (y - cl["y"]) ** 2
            if d <= best_d:
                best_d = d
                best = cl
        if best is None:
            clusters.append({"x": x, "y": y, "pts": [(x, y)]})
        else:
            best["pts"].append((x, y))
            best["x"] = float(np.mean([p[0] for p in best["pts"]]))
            best["y"] = float(np.mean([p[1] for p in best["pts"]]))
    clusters.sort(key=lambda c: -len(c["pts"]))
    return [(float(c["x"]), float(c["y"])) for c in clusters]


def _radial_edge_profile(gray: np.ndarray, cx: float, cy: float
                         ) -> Tuple[np.ndarray, np.ndarray]:
    H = WORK_HEIGHT
    r_lo = R_MIN_FRAC * H
    r_hi = R_MAX_FRAC * H
    step = 0.5
    r_start = max(2.0, 0.6 * r_lo)
    radii = np.arange(r_start, r_hi * 1.05 + step, step, dtype=np.float32)
    if radii.size < 8:
        return radii, np.zeros_like(radii)
    nth = 240
    th = np.linspace(0.0, 2.0 * math.pi, nth, endpoint=False, dtype=np.float32)
    map_x = (cx + radii[:, None] * np.cos(th)[None, :]).astype(np.float32)
    map_y = (cy + radii[:, None] * np.sin(th)[None, :]).astype(np.float32)
    polar = cv2.remap(gray, map_x, map_y, cv2.INTER_LINEAR,
                      borderMode=cv2.BORDER_REPLICATE)
    d = 2  # +/- 1.0 normalized pixel
    diff = np.zeros_like(polar)
    diff[d:-d] = np.abs(polar[2 * d:] - polar[:-2 * d])
    edge = diff.mean(axis=1)
    return radii, edge


def _boundary_radius(gray: np.ndarray, cx: float, cy: float) -> Optional[float]:
    H = WORK_HEIGHT
    r_lo = R_MIN_FRAC * H
    r_hi = R_MAX_FRAC * H
    step = 0.5
    radii, edge = _radial_edge_profile(gray, cx, cy)
    if radii.size < 8:
        return None
    valid = np.flatnonzero((radii >= r_lo) & (radii <= r_hi))
    if valid.size == 0:
        return None
    idx = int(valid[int(np.argmax(edge[valid]))])
    best = float(radii[idx])
    if 0 < idx < len(radii) - 1:
        a, b, c = float(edge[idx - 1]), float(edge[idx]), float(edge[idx + 1])
        denom = a - 2.0 * b + c
        if abs(denom) > 1e-6:
            delta = float(np.clip(0.5 * (a - c) / denom, -0.5, 0.5))
            best = float(radii[idx]) + delta * step
    return best


def _fallback_core_ok(prep: Dict[str, Any], cx: float, cy: float, r0: float) -> bool:
    gray = prep["gray"]
    sat = prep["sat"]
    h, w = gray.shape
    rad = max(2.0, FALLBACK_CORE_FRAC * r0)
    x0 = max(0, int(math.floor(cx - rad)))
    x1 = min(w, int(math.ceil(cx + rad)) + 1)
    y0 = max(0, int(math.floor(cy - rad)))
    y1 = min(h, int(math.ceil(cy + rad)) + 1)
    if x1 <= x0 or y1 <= y0:
        return False
    yy, xx = np.ogrid[y0:y1, x0:x1]
    core = ((xx - cx) ** 2 + (yy - cy) ** 2) <= rad * rad
    if not core.any():
        return False
    bright = (gray[y0:y1, x0:x1][core] > 140.0) & (sat[y0:y1, x0:x1][core] < 70.0)
    return float(np.mean(bright)) >= MIN_FALLBACK_CORE_BRIGHT


def _fallback_edge_ok(gray: np.ndarray, cx: float, cy: float, r0: float) -> bool:
    H = WORK_HEIGHT
    radii, edge = _radial_edge_profile(gray, cx, cy)
    if radii.size < 8:
        return False
    valid = (radii >= R_MIN_FRAC * H) & (radii <= R_MAX_FRAC * H)
    near = (radii >= r0 - FALLBACK_EDGE_WINDOW) & (radii <= r0 + FALLBACK_EDGE_WINDOW)
    if not valid.any() or not near.any():
        return False
    at_ground = float(edge[near].max())
    baseline = float(np.median(edge[valid]))
    return (at_ground >= MIN_FALLBACK_EDGE
            and at_ground >= MIN_FALLBACK_EDGE_RATIO * max(baseline, 1.0))


def _match_ground_radius(prep: Dict[str, Any], cx: float, cy: float
                         ) -> Optional[Tuple[float, Dict[str, float]]]:
    H = WORK_HEIGHT
    r0 = float(prep["bottom"]) - cy
    if not (R_MIN_FRAC * H <= r0 <= R_MAX_FRAC * H):
        return None
    gray = prep["gray"]
    if not _fallback_core_ok(prep, cx, cy, r0):
        return None
    if not _fallback_edge_ok(gray, cx, cy, r0):
        return None
    for scale in GROUND_RADIUS_SCALES:
        r_test = r0 * scale
        if not (R_MIN_FRAC * H <= r_test <= R_MAX_FRAC * H):
            continue
        metrics = _verify(prep, cx, cy, r_test)
        if metrics is not None:
            return r0, metrics
    return None


def _polar(gray: np.ndarray, cx: float, cy: float, r_in: float, r_out: float,
           nr: int, nth: int) -> np.ndarray:
    th = np.linspace(0.0, 2.0 * math.pi, nth, endpoint=False, dtype=np.float32)
    radii = np.linspace(r_in, r_out, nr, dtype=np.float32)
    map_x = (cx + radii[:, None] * np.cos(th)[None, :]).astype(np.float32)
    map_y = (cy + radii[:, None] * np.sin(th)[None, :]).astype(np.float32)
    return cv2.remap(gray, map_x, map_y, cv2.INTER_LINEAR,
                     borderMode=cv2.BORDER_REPLICATE)


def _verify(prep: Dict[str, Any], cx: float, cy: float, r: float
            ) -> Optional[Dict[str, float]]:
    H = WORK_HEIGHT
    gray = prep["gray"]
    sat = prep["sat"]
    mask = prep["mask"]
    h, w = gray.shape
    if not (R_MIN_FRAC * H <= r <= R_MAX_FRAC * H):
        return None
    rel = (cy - float(prep["y0"])) / float(prep["height"])
    if rel < LOWER_MIN_FRAC:
        return None
    support_gap = (float(prep["y1"]) - (cy + r)) / float(prep["height"])
    if abs(support_gap) > SUPPORT_TOL_FRAC:
        return None
    ix, iy = int(round(cx)), int(round(cy))
    if ix < 0 or iy < 0 or ix >= w or iy >= h:
        return None
    if not bool(mask[iy, ix]):
        return None
    x0 = max(0, int(math.floor(cx - 1.15 * r)))
    x1 = min(w, int(math.ceil(cx + 1.15 * r)) + 1)
    y0 = max(0, int(math.floor(cy - 1.15 * r)))
    y1 = min(h, int(math.ceil(cy + 1.15 * r)) + 1)
    if x1 <= x0 or y1 <= y0:
        return None
    yy, xx = np.ogrid[y0:y1, x0:x1]
    d2 = (xx - cx) ** 2 + (yy - cy) ** 2
    core = d2 <= (CORE_REL * r) ** 2
    ann = (d2 >= (ANNULUS_IN * r) ** 2) & (d2 <= (ANNULUS_OUT * r) ** 2)
    if int(core.sum()) < 8 or int(ann.sum()) < 16:
        return None
    g_crop = gray[y0:y1, x0:x1]
    s_crop = sat[y0:y1, x0:x1]
    m_crop = mask[y0:y1, x0:x1]
    core_bright = float(np.mean((g_crop[core] > 140.0) & (s_crop[core] < 70.0)))
    core_med = float(np.median(g_crop[core]))
    ann_med = float(np.median(g_crop[ann]))
    core_contrast = core_med - ann_med
    ann_dark = float(np.mean(g_crop[ann] < 90.0))
    ann_sat = float(np.median(s_crop[ann]))
    ann_in_mask = float(np.mean(m_crop[ann]))
    if core_bright < MIN_CORE_BRIGHT or core_contrast < MIN_CORE_CONTRAST:
        return None
    if ann_dark < MIN_ANNULUS_DARK or ann_sat > MAX_ANNULUS_SAT:
        return None
    if ann_med > MAX_ANNULUS_LUM or ann_in_mask < MIN_ANNULUS_IN_MASK:
        return None
    nr = 24
    polar = _polar(gray, cx, cy, SPOKE_IN * r, SPOKE_OUT * r, nr, 360)
    med = ndimage.median_filter(polar, size=(1, 9), mode="wrap")
    hp = np.abs(polar - med)
    hp_mean = float(hp.mean())
    if hp_mean < MIN_RADIAL_HP:
        return None
    prof = hp.mean(axis=0)
    prof = prof - float(prof.mean())
    peak = float(prof.max()) if prof.size else 0.0
    thr = max(4.0, 0.45 * peak)
    peaks = int(np.sum((prof >= thr) & (np.roll(prof, 1) < thr)))
    if peaks < MIN_SPOKE_PEAKS:
        return None
    spec = np.fft.rfft(polar - med, axis=1)
    amp = np.abs(spec)
    amp[:, :6] = 0.0
    coh = np.abs(spec.mean(axis=0)) / (amp.mean(axis=0) + 1e-9)
    hi = min(48, coh.size - 1)
    if hi <= 6:
        return None
    k = int(np.argmax(coh[6:hi + 1])) + 6
    radial_coh = float(coh[k])
    if radial_coh < MIN_RADIAL_COHERENCE:
        return None
    m = {
        "core_bright": core_bright,
        "core_contrast": core_contrast,
        "ann_dark": ann_dark,
        "ann_sat": ann_sat,
        "ann_lum": ann_med,
        "ann_in_mask": ann_in_mask,
        "hp_mean": hp_mean,
        "peaks": float(peaks),
        "radial_coh": radial_coh,
        "support_gap": support_gap,
    }
    m["confidence"] = _confidence(m)
    if m["confidence"] < MIN_CONFIDENCE:
        return None
    return m


def _confidence(m: Dict[str, float]) -> float:
    def clip01(v: float) -> float:
        return float(np.clip(v, 0.0, 1.0))
    parts = (
        clip01(m["core_bright"]),
        clip01(m["core_contrast"] / 120.0),
        clip01(m["ann_dark"] / 0.90),
        clip01(m["hp_mean"] / 6.0),
        clip01(m["peaks"] / 16.0),
        clip01(m["radial_coh"]),
        clip01(1.0 - abs(m["support_gap"]) / SUPPORT_TOL_FRAC),
    )
    weights = (0.20, 0.15, 0.15, 0.20, 0.10, 0.10, 0.10)
    return float(np.clip(sum(w * p for w, p in zip(weights, parts)), 0.0, 1.0))


def _to_obs(prep: Dict[str, Any], cx: float, cy: float, r: float,
            confidence: float) -> Dict[str, Any]:
    sx, sy = float(prep["sx"]), float(prep["sy"])
    u = (cx + 0.5) / sx - 0.5
    v = (cy + 0.5) / sy - 0.5
    rad = r / ((sx + sy) / 2.0)
    return {
        "view": VIEW_KEY, "kind": BRUSH_KIND,
        "u": round(float(u), 2), "v": round(float(v), 2),
        "r": round(float(rad), 2),
        "confidence": round(float(np.clip(confidence, 0.0, 1.0)), 3),
    }


def _detect(front: Any) -> Tuple[List[Dict[str, Any]], List[float]]:
    prep = _prepare(front)
    if prep is None:
        return [], []
    found: List[Tuple[float, Dict[str, Any], float, float, float]] = []
    for cx, cy in _hough_centers(prep):
        ix, iy = int(round(cx)), int(round(cy))
        if ix < 0 or iy < 0 or iy >= prep["mask"].shape[0] or ix >= prep["mask"].shape[1]:
            continue
        if not bool(prep["mask"][iy, ix]):
            continue
        rel = (cy - float(prep["y0"])) / float(prep["height"])
        if rel < LOWER_MIN_FRAC:
            continue
        r = _boundary_radius(prep["gray"], cx, cy)
        metrics = None
        if r is not None:
            metrics = _verify(prep, cx, cy, r)
        if metrics is None:
            ground = _match_ground_radius(prep, cx, cy)
            if ground is None:
                continue
            r, metrics = ground
        obs = _to_obs(prep, cx, cy, r, metrics["confidence"])
        found.append((metrics["confidence"], obs, cx, cy, r))
    if not found:
        return [], []
    found.sort(key=lambda item: -item[0])
    chosen: List[Tuple[float, Dict[str, Any], float, float, float]] = []
    for item in found:
        _conf, obs, cx, cy, r = item
        duplicate = False
        for _c2, o2, cx2, cy2, r2 in chosen:
            dist = math.hypot(cx - cx2, cy - cy2)
            if dist <= 0.5 * (r + r2):
                duplicate = True
                break
        if not duplicate:
            chosen.append(item)
    chosen.sort(key=lambda item: float(item[1]["u"]))
    return [item[1] for item in chosen], [item[0] for item in chosen]


def recover_brushes(views: Any, observations: Any
                    ) -> Tuple[List[Dict[str, Any]], List[str]]:
    """Add verified front-view brush disk observations for a multi-panel sheet.

    Every original observation is preserved. Brushes are detected only from
    front-view circular evidence: Hough center votes, outer boundary edge
    radius, bright neutral core ring, dark achromatic radially periodic
    annulus and alignment of the disk bottom with the front support plane.
    Warnings are Chinese and tagged with 【观测】.
    """
    original = _copy_obs(observations)
    warnings: List[str] = []
    try:
        front = views[VIEW_KEY]
    except Exception:
        return original, warnings
    if front is None:
        return original, warnings
    try:
        detected, _confs = _detect(front)
    except cv2.error:
        return original, warnings
    if not detected:
        return original, warnings
    existing = [o for o in original
                if o.get("view") == VIEW_KEY and o.get("kind") == BRUSH_KIND]
    added: List[Dict[str, Any]] = []
    for obs in detected:
        duplicate = False
        for old in existing + added:
            try:
                du = float(obs["u"]) - float(old["u"])
                dv = float(obs["v"]) - float(old["v"])
                rr = max(float(obs["r"]), float(old.get("r", 0.0)))
            except (KeyError, TypeError, ValueError):
                continue
            if math.hypot(du, dv) <= 0.6 * max(rr, 1.0):
                duplicate = True
                break
        if not duplicate:
            added.append(obs)
    if added:
        warnings.append(
            f"【观测】正面视图用 Hough 圆心、径向边界定半径并通过中心亮环与径向周期确认 "
            f"{len(added)} 个接地刷盘观测，v+r 对齐正视支承面。"
        )
    return original + added, warnings
