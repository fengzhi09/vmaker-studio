"""Deterministic rotor geometry detection from orthographic three-view images.

Detects lower support wheels (outer tire circles) and brush disks (radial
bristle outer radius) using OpenCV multi-threshold Hough/contours plus radial
gradient, radial-texture and arc evidence. No ML models, no hard-coded part
counts, names or positions; every view is analysed independently.
"""
from __future__ import annotations

from typing import Dict, List, Optional, Tuple

import cv2
import numpy as np
from scipy import ndimage

VIEW_KEYS = ("front", "left", "back")
WORK_HEIGHT = 320.0
ANGLES = 360

# All radii/positions below are fractions of the segmented object height.
R_MIN = 0.07
R_MAX = 0.44
WHEEL_R_MIN = 0.09
WHEEL_R_MAX = 0.42
BRUSH_INNER_MIN = 0.02
BRUSH_INNER_MAX = 0.16
LOWER_MIN = 0.50
LOWER_MAX = 1.04
MIN_CONFIDENCE = 0.50


def _view_items(views) -> List[Tuple[str, object]]:
    out = []
    for key in VIEW_KEYS:
        try:
            view = views[key]
        except (KeyError, IndexError, TypeError):
            continue
        if view is not None:
            out.append((key, view))
    return out


def _prepare(view) -> Optional[Dict[str, object]]:
    """Rescale a view so object height is WORK_HEIGHT, preserving raw coords."""
    rgb = np.asarray(view.rgb)
    if rgb.ndim != 3 or rgb.shape[2] < 3:
        return None
    rgb = rgb[:, :, :3]
    mask = np.asarray(view.mask, dtype=bool)
    h, w = rgb.shape[:2]
    if h < 8 or w < 8 or mask.shape[:2] != (h, w):
        return None
    obj_h = float(max(1.0, view.height))
    if obj_h < 4.0 or int(mask.sum()) < 16:
        return None
    scale = WORK_HEIGHT / obj_h
    sw = max(8, int(round(w * scale)))
    sh = max(8, int(round(h * scale)))
    interp = cv2.INTER_AREA if scale < 1.0 else cv2.INTER_LINEAR
    rgb_w = cv2.resize(rgb, (sw, sh), interpolation=interp)
    mask_w = cv2.resize(mask.astype(np.uint8) * 255, (sw, sh),
                        interpolation=cv2.INTER_AREA if scale < 1.0 else cv2.INTER_NEAREST) > 127
    sx = sw / float(w)
    sy = sh / float(h)
    gray = cv2.cvtColor(rgb_w, cv2.COLOR_RGB2GRAY)
    return {
        "rgb": rgb_w,
        "gray": gray,
        "blur": cv2.GaussianBlur(gray, (0, 0), 1.6),
        "mask": mask_w,
        "sx": sx,
        "sy": sy,
        "scale": (sx + sy) / 2.0,
        "W": sw,
        "H": sh,
        "x0": float(view.x0) * sx,
        "x1": float(view.x1) * sx,
        "y0": float(view.y0) * sy,
        "y1": float(view.y1) * sy,
        "obj_h": WORK_HEIGHT,
    }


def _to_observation(key: str, prep: Dict[str, object], x: float, y: float,
                    r: float, kind: str, confidence: float) -> Dict[str, object]:
    sx, sy = float(prep["sx"]), float(prep["sy"])
    u = (x + 0.5) / sx - 0.5
    v = (y + 0.5) / sy - 0.5
    rad = r / ((sx + sy) / 2.0)
    return {
        "view": key,
        "u": round(float(u), 2),
        "v": round(float(v), 2),
        "r": round(float(rad), 2),
        "kind": kind,
        "confidence": round(float(np.clip(confidence, 0.0, 1.0)), 3),
    }


THETAS = np.linspace(0.0, 2.0 * np.pi, ANGLES, endpoint=False)
COS_T = np.cos(THETAS).astype(np.float32)
SIN_T = np.sin(THETAS).astype(np.float32)


def _polar(prep: Dict[str, object], cx: float, cy: float, r_max_px: float,
           image_key: str = "blur") -> Tuple[np.ndarray, np.ndarray]:
    """Sample a polar image P[radius_index, theta] around (cx, cy)."""
    img = prep[image_key]
    radii = np.arange(2.0, float(r_max_px) + 1.0, 1.0)
    rr = radii[:, None].astype(np.float32)
    map_x = cx + rr * COS_T[None, :]
    map_y = cy + rr * SIN_T[None, :]
    polar = cv2.remap(img.astype(np.float32), map_x, map_y, cv2.INTER_LINEAR,
                      borderMode=cv2.BORDER_REPLICATE)
    return radii, polar


def _circle_profile(prep: Dict[str, object], cx: float, cy: float
                    ) -> Dict[str, np.ndarray]:
    """Radial contrast/arc-coverage profile for concentric circle radii."""
    H = WORK_HEIGHT
    r_max = (WHEEL_R_MAX + 0.03) * H
    radii, polar = _polar(prep, cx, cy, r_max, image_key="blur")
    n = len(radii)
    diff = np.zeros_like(polar)
    d = 2
    diff[d:n - d, :] = np.abs(polar[2 * d:, :] - polar[:n - 2 * d, :])
    med = np.median(diff, axis=1)
    mean = np.mean(diff, axis=1)
    arc = np.mean(diff > 10.0, axis=1)
    arc2 = np.mean(diff > 18.0, axis=1)
    score = arc * np.minimum(med, 45.0) + 0.35 * arc2 * np.minimum(mean, 60.0)
    valid = (radii >= WHEEL_R_MIN * H) & (radii <= WHEEL_R_MAX * H)
    best_idx = int(np.argmax(np.where(valid, score, -1.0)))
    edge_row = diff[best_idx] > 10.0
    quads = edge_row.reshape(4, ANGLES // 4).mean(axis=1)
    missing = ~edge_row
    if missing.all():
        gap_deg = float(ANGLES)
    else:
        dbl = np.concatenate([missing, missing])
        run = 0
        longest = 0
        for flag in dbl:
            run = run + 1 if flag else 0
            if run > longest:
                longest = run
        gap_deg = float(min(longest, ANGLES))
    return {
        "radii": radii,
        "score": score,
        "arc": arc,
        "arc2": arc2,
        "median": med,
        "mean": mean,
        "best_r": float(radii[best_idx]),
        "best_arc": float(arc[best_idx]),
        "best_arc2": float(arc2[best_idx]),
        "best_median": float(med[best_idx]),
        "best_mean": float(mean[best_idx]),
        "best_score": float(score[best_idx]),
        "best_gap": gap_deg,
        "best_quad_min": float(quads.min()),
    }


def _count_angular_peaks(signal: np.ndarray) -> int:
    if signal.size < 16:
        return 0
    thr = max(5.0, 0.45 * float(signal.max()))
    above = signal >= thr
    count = 0
    n = len(signal)
    for i in range(n):
        if above[i] and not above[(i - 1) % n]:
            count += 1
    return count


def _spoke_analysis(prep: Dict[str, object], cx: float, cy: float
                    ) -> Dict[str, float]:
    """Radial high-pass texture: finds bristle annulus and outer radius."""
    H = WORK_HEIGHT
    radii, polar = _polar(prep, cx, cy, 0.42 * H, image_key="blur")
    med = ndimage.median_filter(polar, size=(1, 9), mode="wrap")
    hp = np.abs(polar - med)
    hpm = hp.mean(axis=1)
    smooth = np.convolve(hpm, np.ones(5) / 5.0, mode="same")
    lo_i = int(np.searchsorted(radii, 0.08 * H))
    hi_i = int(np.searchsorted(radii, 0.36 * H))
    if hi_i <= lo_i + 2:
        return {"peak": 0.0, "inner_r": 0.0, "outer_r": 0.0, "span_rel": 0.0,
                "peaks": 0.0}
    peak_idx = lo_i + int(np.argmax(smooth[lo_i:hi_i]))
    peak = float(smooth[peak_idx])
    threshold = max(1.5, 0.40 * peak)
    start = peak_idx
    while start > 1 and smooth[start - 1] >= threshold:
        start -= 1
    end = peak_idx
    while end < len(radii) - 2 and smooth[end + 1] >= threshold:
        end += 1
    # tolerate a single-pixel dip inside the sparse-spoke annulus
    while end + 2 < len(radii) - 1 and smooth[end + 1] < threshold <= smooth[end + 2]:
        end += 2
        while end < len(radii) - 2 and smooth[end + 1] >= threshold:
            end += 1
    inner_r = float(radii[start])
    outer_r = float(radii[end])
    band_counts = [_count_angular_peaks(hp[i]) for i in range(start, end + 1)]
    angular_peaks = float(np.percentile(band_counts, 60)) if band_counts else 0.0
    return {
        "peak": peak,
        "inner_r": inner_r,
        "outer_r": outer_r,
        "span_rel": (outer_r - inner_r) / H,
        "peaks": float(angular_peaks),
        "active_mean": float(smooth[start:end + 1].mean()),
    }


def _collect_hough(gray: np.ndarray, rmin: int, rmax: int, min_dist: int,
                   sigmas: Tuple[float, ...], alt_p2: Tuple[float, ...],
                   std_p2: Optional[float] = None, param1: float = 120.0
                   ) -> List[Tuple[float, float, float]]:
    out: List[Tuple[float, float, float]] = []
    for sigma in sigmas:
        g = cv2.GaussianBlur(gray, (0, 0), sigma)
        for p2 in alt_p2:
            circles = cv2.HoughCircles(
                g, cv2.HOUGH_GRADIENT_ALT, dp=1.5, minDist=min_dist,
                param1=param1, param2=p2, minRadius=int(rmin), maxRadius=int(rmax))
            if circles is not None:
                for x, y, r in circles[0]:
                    out.append((float(x), float(y), float(r)))
        if std_p2 is not None:
            circles = cv2.HoughCircles(
                g, cv2.HOUGH_GRADIENT, dp=1.2, minDist=min_dist,
                param1=min(80.0, param1), param2=std_p2,
                minRadius=int(rmin), maxRadius=int(rmax))
            if circles is not None:
                for x, y, r in circles[0]:
                    out.append((float(x), float(y), float(r)))
    return out


def _collect_contour_circles(gray: np.ndarray, specs: List[Tuple[float, float, float, float, int]]
                             ) -> List[List[Tuple[float, float, float]]]:
    """Multi-threshold Canny contours fitted with minEnclosingCircle."""
    results: List[List[Tuple[float, float, float]]] = [[] for _ in specs]
    scored: List[List[Tuple[float, float, float, float]]] = [[] for _ in specs]
    b = cv2.GaussianBlur(gray, (0, 0), 1.4)
    for lo, hi in ((25, 75), (50, 130), (80, 190)):
        edges = cv2.Canny(b, lo, hi)
        contours, _ = cv2.findContours(edges, cv2.RETR_LIST, cv2.CHAIN_APPROX_NONE)
        for c in contours:
            if c.shape[0] < 12:
                continue
            area = cv2.contourArea(c)
            per = cv2.arcLength(c, True)
            if per <= 1e-3:
                continue
            circ = 4.0 * np.pi * area / (per * per)
            if circ < 0.55:
                continue
            (x, y), r = cv2.minEnclosingCircle(c)
            for idx, (rmin, rmax, ymin, ymax, _limit) in enumerate(specs):
                if rmin * 0.85 <= r <= rmax * 1.15 and ymin <= y <= ymax:
                    q = circ * min(float(c.shape[0]), 80.0)
                    scored[idx].append((float(x), float(y), float(r), q))
    for idx, (spec, items) in enumerate(zip(specs, scored)):
        items.sort(key=lambda item: -item[3])
        results[idx] = [(x, y, r) for x, y, r, _q in items[:spec[4]]]
    return results


def _cluster_centers(points: List[Tuple[float, float, float]], tol: float
                     ) -> List[Dict[str, object]]:
    clusters: List[Dict[str, object]] = []
    for x, y, r in points:
        best = None
        best_d = tol * tol
        for cl in clusters:
            dx = x - float(cl["x"])
            dy = y - float(cl["y"])
            d = dx * dx + dy * dy
            if d <= best_d:
                best_d = d
                best = cl
        if best is None:
            clusters.append({"x": x, "y": y, "radii": [r], "pts": [(x, y, r)]})
        else:
            pts = best["pts"]
            pts.append((x, y, r))
            best["x"] = float(np.mean([p[0] for p in pts]))
            best["y"] = float(np.mean([p[1] for p in pts]))
            best["radii"].append(r)
    for cl in clusters:
        cl["votes"] = len(cl["pts"])
        cl["radius"] = float(np.median(cl["radii"]))
    clusters.sort(key=lambda c: -int(c["votes"]))
    return clusters


def _disk_mask_fraction(mask: np.ndarray, cx: float, cy: float, r: float) -> float:
    h, w = mask.shape[:2]
    x0 = max(0, int(np.floor(cx - r)))
    x1 = min(w, int(np.ceil(cx + r)) + 1)
    y0 = max(0, int(np.floor(cy - r)))
    y1 = min(h, int(np.ceil(cy + r)) + 1)
    if x1 <= x0 or y1 <= y0:
        return 0.0
    yy, xx = np.ogrid[y0:y1, x0:x1]
    disk = (xx - cx) ** 2 + (yy - cy) ** 2 <= r * r
    if not disk.any():
        return 0.0
    return float(mask[y0:y1, x0:x1][disk].mean())


def _inside_mask(mask: np.ndarray, x: float, y: float) -> bool:
    h, w = mask.shape[:2]
    ix = int(round(x))
    iy = int(round(y))
    if ix < 0 or iy < 0 or ix >= w or iy >= h:
        return False
    return bool(mask[iy, ix])


def _brush_shape_gates(sp: Dict[str, float]) -> bool:
    H = WORK_HEIGHT
    if sp["peak"] < 1.8 or sp["peaks"] < 6:
        return False
    if not (0.05 * H <= sp["inner_r"] <= 0.17 * H):
        return False
    if sp["span_rel"] < 0.11:
        return False
    if not (0.12 * H <= sp["outer_r"] <= 0.40 * H):
        return False
    return True


def _spoke_alignment(prep: Dict[str, object], cx: float, cy: float,
                     inner_r: float, outer_r: float) -> Tuple[float, float]:
    """Radial alignment: spoke edges stay at fixed angles only at the true hub."""
    H = WORK_HEIGHT
    radii, polar = _polar(prep, cx, cy, 0.42 * H, image_key="blur")
    med = ndimage.median_filter(polar, size=(1, 9), mode="wrap")
    hp = np.abs(polar - med)
    st = int(np.searchsorted(radii, inner_r))
    en = int(np.searchsorted(radii, outer_r))
    dr = 8
    shifts: List[float] = []
    for i in range(st, max(st + 1, en - dr)):
        a = hp[i] - hp[i].mean()
        b = hp[i + dr] - hp[i + dr].mean()
        na = float(np.linalg.norm(a))
        nb = float(np.linalg.norm(b))
        if na < 1e-3 or nb < 1e-3:
            continue
        cc = np.fft.irfft(np.fft.rfft(a) * np.conj(np.fft.rfft(b)), n=len(a))
        k = int(np.argmax(cc))
        if k > len(a) // 2:
            k -= len(a)
        shifts.append(float(k))
    if len(shifts) < 4:
        return 9.0, 9.0
    arr_abs = np.abs(np.asarray(shifts, dtype=np.float64))
    # Radial continuity: most ring pairs must preserve their angular phase.
    if float(np.mean(arr_abs <= 1.0)) < 0.60:
        return 9.0, 9.0
    # Ignore the top 10% extreme angular jumps before measuring alignment error.
    trim = min(arr_abs.size - 1, max(1, int(np.ceil(arr_abs.size * 0.10))))
    trimmed = np.sort(arr_abs)[:arr_abs.size - trim]
    return float(np.sqrt(np.mean(trimmed * trimmed))), float(np.mean(trimmed))


def _refine_spoke_center(prep: Dict[str, object], cx: float, cy: float,
                        inner_r: float, outer_r: float
                        ) -> Tuple[float, float, float, float]:
    """Local pattern search minimizing radial spoke alignment error."""
    cur_x, cur_y = cx, cy
    cur_rms, cur_mean = _spoke_alignment(prep, cur_x, cur_y, inner_r, outer_r)
    step = 1.0
    for _ in range(4):
        improved = False
        for dy in (-step, 0.0, step):
            for dx in (-step, 0.0, step):
                if dx == 0.0 and dy == 0.0:
                    continue
                nx, ny = cur_x + dx, cur_y + dy
                rms, mean_err = _spoke_alignment(prep, nx, ny, inner_r, outer_r)
                if rms < cur_rms - 1e-6:
                    cur_rms, cur_mean = rms, mean_err
                    cur_x, cur_y = nx, ny
                    improved = True
        if cur_rms < 0.01:
            break
        if not improved:
            step *= 0.5
            if step < 0.15:
                break
    return cur_x, cur_y, cur_rms, cur_mean


def _interior_texture(prep: Dict[str, object], cx: float, cy: float, r: float) -> float:
    if r < 6.0:
        return 9.0
    radii, polar = _polar(prep, cx, cy, r * 0.97, image_key="blur")
    med = ndimage.median_filter(polar, size=(1, 9), mode="wrap")
    hp = np.abs(polar - med)
    i0 = int(np.searchsorted(radii, 0.22 * r))
    i1 = int(np.searchsorted(radii, 0.95 * r))
    if i1 <= i0:
        return 9.0
    return float(hp[i0:i1].mean())


def _merge_observations(obs: List[Dict[str, object]], tol: float) -> List[Dict[str, object]]:
    kept: List[Dict[str, object]] = []
    for item in sorted(obs, key=lambda o: -float(o["confidence"])):
        duplicate = False
        for other in kept:
            if other["kind"] != item["kind"]:
                continue
            dist = float(np.hypot(float(other["x"]) - float(item["x"]),
                                  float(other["y"]) - float(item["y"])))
            if dist <= tol:
                duplicate = True
                break
        if not duplicate:
            kept.append(item)
    return kept


def _detect_wheels(prep: Dict[str, object], key: str,
                   spoke_cache: Dict[Tuple[int, int], Dict[str, float]]
                   ) -> List[Dict[str, object]]:
    H = WORK_HEIGHT
    gray = prep["gray"]
    mask = prep["mask"]
    y0, y1 = float(prep["y0"]), float(prep["y1"])
    height = max(1.0, y1 - y0)
    y_lo = y0 + LOWER_MIN * height
    y_hi = y1 + 0.04 * height
    rmin = int(round(WHEEL_R_MIN * H))
    rmax = int(round(WHEEL_R_MAX * H))
    min_dist = int(round(0.16 * H))
    pts = _collect_hough(gray, rmin, rmax, min_dist, (0.7, 1.4, 2.8), (0.78, 0.55), std_p2=32)
    contours = _collect_contour_circles(gray, [(WHEEL_R_MIN * H, WHEEL_R_MAX * H, y_lo, y_hi, 60)])
    pts.extend(contours[0])
    pts = [(x, y, r) for x, y, r in pts
           if np.isfinite(x) and np.isfinite(y) and y_lo <= y <= y_hi
           and _inside_mask(mask, x, y)]
    clusters = _cluster_centers(pts, tol=0.045 * H)
    out: List[Dict[str, object]] = []
    for cl in clusters[:32]:
        cx, cy = float(cl["x"]), float(cl["y"])
        key_c = (int(round(cx)), int(round(cy)))
        if key_c not in spoke_cache:
            spoke_cache[key_c] = _spoke_analysis(prep, cx, cy)
        spoke = spoke_cache[key_c]
        if _brush_shape_gates(spoke):
            continue
        rel = (cy - y0) / height
        if not (LOWER_MIN <= rel <= LOWER_MAX):
            continue
        prof = _circle_profile(prep, cx, cy)
        r = float(prof["best_r"])
        arc = float(prof["best_arc"])
        median_c = float(prof["best_median"])
        if arc < 0.42 or median_c < 12.0:
            continue
        if float(prof["best_gap"]) > 110.0 or float(prof["best_quad_min"]) < 0.10:
            continue
        solidity = _disk_mask_fraction(mask, cx, cy, 0.85 * r)
        if solidity < 0.55:
            continue
        support_gap = (cy + r - y1) / height
        if abs(support_gap) > 0.12:
            continue
        if _interior_texture(prep, cx, cy, r) > 0.45:
            continue
        arc_score = float(np.clip((arc - 0.30) / 0.50, 0.0, 1.0))
        contrast_score = float(np.clip(median_c / 35.0, 0.0, 1.0))
        solid_score = float(np.clip((solidity - 0.40) / 0.50, 0.0, 1.0))
        lower_score = float(np.clip(1.0 - abs(rel - 0.72) / 0.45, 0.0, 1.0))
        conf = 0.45 * arc_score + 0.30 * contrast_score + 0.15 * solid_score + 0.10 * lower_score
        if conf < MIN_CONFIDENCE:
            continue
        out.append({
            "view": key, "kind": "wheel", "x": cx, "y": cy, "r": r,
            "confidence": conf,
            "obs": _to_observation(key, prep, cx, cy, r, "wheel", conf),
        })
    # Keep the strongest non-concentric wheel; drop concentric inner rings/hubs.
    final: List[Dict[str, object]] = []
    for item in sorted(out, key=lambda o: -float(o["confidence"])):
        suppress = False
        for other in final:
            dist = float(np.hypot(float(other["x"]) - float(item["x"]),
                                  float(other["y"]) - float(item["y"])))
            if dist <= 0.12 * max(float(other["r"]), float(item["r"])) + 3.0:
                suppress = True
                break
        if not suppress:
            final.append(item)
    return final


def _detect_brushes(prep: Dict[str, object], key: str) -> List[Dict[str, object]]:
    H = WORK_HEIGHT
    gray = prep["gray"]
    mask = prep["mask"]
    y0, y1 = float(prep["y0"]), float(prep["y1"])
    height = max(1.0, y1 - y0)
    y_lo = y0 + LOWER_MIN * height
    y_hi = y1 + 0.04 * height
    rmin = max(6, int(round(BRUSH_INNER_MIN * H)))
    rmax = int(round(BRUSH_INNER_MAX * H))
    min_dist = int(round(0.075 * H))
    pts = _collect_hough(gray, rmin, rmax, min_dist, (0.6, 1.2, 2.2), (0.85, 0.68),
                         std_p2=20, param1=90.0)
    contours = _collect_contour_circles(gray, [(rmin * 0.8, rmax * 1.1, y_lo, y_hi, 60)])
    pts.extend(contours[0])
    pts = [(x, y, r) for x, y, r in pts
           if np.isfinite(x) and np.isfinite(y) and y_lo <= y <= y_hi
           and _inside_mask(mask, x, y)]
    clusters = _cluster_centers(pts, tol=0.045 * H)
    out: List[Dict[str, object]] = []
    for cl in clusters[:36]:
        cx, cy = float(cl["x"]), float(cl["y"])
        rel = (cy - y0) / height
        if not (LOWER_MIN <= rel <= LOWER_MAX):
            continue
        sp = _spoke_analysis(prep, cx, cy)
        if not _brush_shape_gates(sp):
            continue
        peak = float(sp["peak"])
        inner_r = float(sp["inner_r"])
        outer_r = float(sp["outer_r"])
        span_rel = float(sp["span_rel"])
        peaks = float(sp["peaks"])
        cx, cy, align_rms, align_mean = _refine_spoke_center(prep, cx, cy, inner_r, outer_r)
        if align_rms > 1.0 or align_mean > 0.75:
            continue
        sp = _spoke_analysis(prep, cx, cy)
        if not _brush_shape_gates(sp):
            continue
        inner_r = float(sp["inner_r"])
        outer_r = float(sp["outer_r"])
        span_rel = float(sp["span_rel"])
        peak = float(sp["peak"])
        peaks = float(sp["peaks"])
        r = outer_r
        if not _inside_mask(mask, cx, cy):
            continue
        spoke_score = float(np.clip((peak - 1.5) / 5.0, 0.0, 1.0))
        span_score = float(np.clip((span_rel - 0.08) / 0.10, 0.0, 1.0))
        ang_score = float(np.clip(peaks / 14.0, 0.0, 1.0))
        lower_score = float(np.clip(1.0 - abs(rel - 0.72) / 0.45, 0.0, 1.0))
        conf = 0.45 * spoke_score + 0.30 * span_score + 0.15 * ang_score + 0.10 * lower_score
        if conf < MIN_CONFIDENCE:
            continue
        out.append({
            "view": key, "kind": "brush", "x": cx, "y": cy, "r": r,
            "confidence": conf,
            "obs": _to_observation(key, prep, cx, cy, r, "brush", conf),
        })
    return out


def detect(views) -> List[Dict[str, object]]:
    """Detect wheels and brushes in each view; never forces cross-view pairs."""
    observations: List[Dict[str, object]] = []
    for key, view in _view_items(views):
        prep = _prepare(view)
        if prep is None:
            continue
        spoke_cache: Dict[Tuple[int, int], Dict[str, float]] = {}
        wheels = _detect_wheels(prep, key, spoke_cache)
        brushes = _detect_brushes(prep, key)
        merged = _merge_observations(wheels + brushes, tol=0.07 * WORK_HEIGHT)
        for item in merged:
            observations.append(item["obs"])
    order = {k: i for i, k in enumerate(VIEW_KEYS)}
    observations.sort(key=lambda o: (order.get(str(o["view"]), 9),
                                     str(o["kind"]), float(o["u"]), float(o["v"])))
    return observations


if __name__ == "__main__":
    import argparse
    import json

    parser = argparse.ArgumentParser(description="Detect wheel/brush rotors in three-view images.")
    parser.add_argument("--sheet")
    parser.add_argument("--front")
    parser.add_argument("--left")
    parser.add_argument("--back")
    args = parser.parse_args()
    import views as views_mod
    result = detect(views_mod.load_views(args))
    print(json.dumps(result, ensure_ascii=False))
