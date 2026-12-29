"""Recover support-wheel observations from the plan views of a six-panel sheet.

The legacy detector works per top-row view and can miss side wheels that are
fully or partly occluded by the body. This module keeps every original
observation, then uses paired dark tire blobs in the bottom plan view to
locate axles and the left-view lower silhouette arc to recover wheel centers
and radii. Old single-row sheets (plans is None) are returned unchanged.
"""
from __future__ import annotations

import math
from typing import Any, Dict, List, Optional, Tuple

import cv2
import numpy as np

VIEW_KEYS = ("front", "left", "back")
WHEEL_KIND = "wheel"
WHEEL_R_MAX_FRAC = 0.42
GROUND_TOL_FRAC = 0.14
HUB_EXPAND_MIN_FRAC = 1.12


def _copy_obs(observations: Any) -> List[Dict[str, Any]]:
    if not isinstance(observations, (list, tuple)):
        return []
    return [dict(o) for o in observations if isinstance(o, dict)]


def _is_left_wheel(o: Dict[str, Any]) -> bool:
    return o.get("view") == "left" and o.get("kind") == WHEEL_KIND


def _view_items(views: Any) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    for key in VIEW_KEYS:
        try:
            v = views[key]
        except Exception:
            v = None
        if v is not None:
            out[key] = v
    return out


def _support_plane(top_views: Dict[str, Any], left: Any) -> float:
    # Each panel is cropped independently, so the left-view support plane is
    # the left panel's own bottom rather than a cross-view median.
    try:
        b = float(left.bottom)
        if math.isfinite(b):
            return b
    except (TypeError, ValueError, AttributeError):
        pass
    bottoms: List[float] = []
    for v in top_views.values():
        try:
            b = float(v.bottom)
        except (TypeError, ValueError, AttributeError):
            continue
        if math.isfinite(b):
            bottoms.append(b)
    if bottoms:
        return float(np.median(bottoms))
    return float(left.bottom)


def _bottom_wheel_blobs(bottom: Any) -> List[Dict[str, float]]:
    """Find compact dark neutral tire blobs inside the bottom-view mask."""
    try:
        rgb = np.asarray(bottom.rgb)
        mask = np.asarray(bottom.mask, dtype=bool)
        h, w = mask.shape[:2]
    except Exception:
        return []
    if rgb.ndim != 3 or rgb.shape[2] < 3 or rgb.shape[:2] != (h, w) or h < 8 or w < 8:
        return []
    rgb = rgb[:, :, :3]
    fg = mask.copy()
    if int(fg.sum()) < 64:
        return []
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    hsv = cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV)
    sat = hsv[:, :, 1]
    vals = gray[fg]
    try:
        otsu, _ = cv2.threshold(vals.reshape(-1, 1), 0, 255,
                                cv2.THRESH_BINARY + cv2.THRESH_OTSU)
        dark_cut = float(otsu)
    except cv2.error:
        dark_cut = float(np.percentile(vals, 35))
    if not math.isfinite(dark_cut) or dark_cut <= 1.0:
        dark_cut = float(np.percentile(vals, 35))
    sat_cut = 115.0
    # Rubber is dark and achromatic; saturated body/brush paint is excluded.
    dark = fg & (gray <= dark_cut) & (sat <= sat_cut)
    if int(dark.sum()) < 32:
        return []
    k = max(3, int(round(0.002 * max(h, w))))
    if k % 2 == 0:
        k += 1
    kernel = np.ones((k, k), dtype=np.uint8)
    dm = cv2.morphologyEx(dark.astype(np.uint8), cv2.MORPH_CLOSE, kernel)
    dm = cv2.morphologyEx(dm, cv2.MORPH_OPEN, kernel)
    count, labels, stats, _ = cv2.connectedComponentsWithStats(dm, connectivity=8)
    if count <= 1:
        return []
    fg_area = float(max(1, int(fg.sum())))
    min_area = max(48, int(0.006 * fg_area))
    blobs: List[Dict[str, float]] = []
    for i in range(1, count):
        area = int(stats[i, cv2.CC_STAT_AREA])
        if area < min_area:
            continue
        x = float(stats[i, cv2.CC_STAT_LEFT])
        y = float(stats[i, cv2.CC_STAT_TOP])
        bw = float(stats[i, cv2.CC_STAT_WIDTH])
        bh = float(stats[i, cv2.CC_STAT_HEIGHT])
        if bw < 3 or bh < 3:
            continue
        aspect = bw / bh
        fill = area / max(1.0, bw * bh)
        if not (0.45 <= aspect <= 3.0):
            continue
        if fill < 0.32:
            continue
        blobs.append({
            "u": x + 0.5 * bw, "v": y + 0.5 * bh,
            "w": bw, "h": bh, "area": float(area),
        })
    return blobs


def _bottom_axles(bottom: Any) -> List[Dict[str, float]]:
    blobs = _bottom_wheel_blobs(bottom)
    if len(blobs) < 2:
        return []
    try:
        x0, x1 = float(bottom.x0), float(bottom.x1)
        y0, y1 = float(bottom.y0), float(bottom.y1)
    except Exception:
        return []
    obj_w = max(1.0, x1 - x0)
    obj_h = max(1.0, y1 - y0)
    mid_y = 0.5 * (y0 + y1)
    pairs: List[Tuple[float, Dict[str, float]]] = []
    for i in range(len(blobs)):
        for j in range(i + 1, len(blobs)):
            a, b = blobs[i], blobs[j]
            du = abs(a["u"] - b["u"])
            dv = abs(a["v"] - b["v"])
            if du > 0.09 * obj_w:
                continue
            if dv < 0.12 * obj_h:
                continue
            wa = max(1.0, a["w"])
            wb = max(1.0, b["w"])
            if not (0.6 <= wa / wb <= 1.7):
                continue
            if not (0.45 <= a["area"] / max(1.0, b["area"]) <= 2.2):
                continue
            mid_pair = 0.5 * (a["v"] + b["v"])
            sym = abs(mid_pair - mid_y) / obj_h
            if sym > 0.20:
                continue
            score = 1.0 - min(1.0, du / (0.09 * obj_w)) * 0.5 \
                - min(1.0, sym / 0.20) * 0.3 \
                - min(1.0, abs(wa / wb - 1.0)) * 0.2
            pairs.append((score, {
                "z_frac": float(np.clip(((a["u"] + b["u"]) * 0.5 - x0) / obj_w,
                                        0.0, 1.0)),
                "u_bottom": 0.5 * (a["u"] + b["u"]),
                "diameter_bottom": 0.5 * (wa + wb),
                "radius_bottom": 0.25 * (wa + wb),
                "width": obj_w,
                "score": float(score),
                "_i": i, "_j": j,
            }))
    if not pairs:
        return []
    pairs.sort(key=lambda item: -item[0])
    # Greedy non-overlapping pairing with a distinct-z guard.
    selected: List[Dict[str, float]] = []
    used = set()
    for _score, info in pairs:
        if info["_i"] in used or info["_j"] in used:
            continue
        if any(abs(info["z_frac"] - s["z_frac"]) <= 0.035 for s in selected):
            continue
        used.add(info["_i"])
        used.add(info["_j"])
        clean = {k: v for k, v in info.items() if not k.startswith("_")}
        selected.append(clean)
        if len(selected) >= 8:
            break
    selected.sort(key=lambda a: a["z_frac"])
    return selected


def _lower_boundary(view: Any) -> Tuple[np.ndarray, np.ndarray]:
    mask = np.asarray(view.mask, dtype=bool)
    if mask.ndim != 2 or mask.size == 0:
        return np.array([], dtype=np.int32), np.array([], dtype=np.float64)
    h, w = mask.shape
    rev = mask[::-1, :]
    has = rev.any(axis=0)
    idx = np.argmax(rev, axis=0)
    yb = (h - 1 - idx).astype(np.float64)
    xs = np.arange(w, dtype=np.int32)
    keep = has
    return xs[keep], yb[keep]


def _circle_from_three(x1: float, y1: float, x2: float, y2: float,
                       x3: float, y3: float) -> Optional[Tuple[float, float, float]]:
    d = 2.0 * (x1 * (y2 - y3) + x2 * (y3 - y1) + x3 * (y1 - y2))
    if abs(d) < 1e-6:
        return None
    a1 = x1 * x1 + y1 * y1
    a2 = x2 * x2 + y2 * y2
    a3 = x3 * x3 + y3 * y3
    ux = (a1 * (y2 - y3) + a2 * (y3 - y1) + a3 * (y1 - y2)) / d
    uy = (a1 * (x3 - x2) + a2 * (x1 - x3) + a3 * (x2 - x1)) / d
    r = math.hypot(x1 - ux, y1 - uy)
    if not (math.isfinite(r) and math.isfinite(ux) and math.isfinite(uy)):
        return None
    return ux, uy, r


def _fit_circle_ls(xs: np.ndarray, ys: np.ndarray) -> Optional[Tuple[float, float, float]]:
    if xs.size < 3:
        return None
    A = np.column_stack([2.0 * xs, 2.0 * ys, np.ones_like(xs)])
    b = xs * xs + ys * ys
    try:
        sol, *_ = np.linalg.lstsq(A, b, rcond=None)
    except np.linalg.LinAlgError:
        return None
    cx, cy, c = float(sol[0]), float(sol[1]), float(sol[2])
    r2 = c + cx * cx + cy * cy
    if not math.isfinite(r2) or r2 <= 1e-9:
        return None
    r = math.sqrt(r2)
    return cx, cy, r


def _arc_stats(xs: np.ndarray, ys: np.ndarray, cx: float, cy: float,
               r: float) -> Dict[str, float]:
    if xs.size < 3:
        return {"span": 0.0, "rms": 9.0, "bottom_frac": 0.0}
    dx = xs - cx
    dy = ys - cy
    dist = np.hypot(dx, dy)
    res = dist - r
    rms = float(np.sqrt(np.mean(res * res)))
    # Measure arc spread around the downward direction without wrap-around.
    dev = np.arctan2(dx, np.maximum(dy, -0.05 * r))
    lo = float(np.min(dev))
    hi = float(np.max(dev))
    span = hi - lo
    bottom_frac = float(np.mean(dy >= -0.05 * r))
    return {"span": span, "rms": rms, "bottom_frac": bottom_frac}


def _ransac_lower_arc(left: Any, x_prior: float, r_prior: float,
                      ground_y: float, boundary: Tuple[np.ndarray, np.ndarray]
                      ) -> Optional[Dict[str, float]]:
    bx, by = boundary
    if bx.size < 12:
        return None
    try:
        obj_w = max(1.0, float(left.x1 - left.x0))
        obj_h = max(1.0, float(left.height))
    except Exception:
        return None
    half = min(0.20 * obj_w, max(1.45 * r_prior, 0.07 * obj_w))
    lo_x = max(float(left.x0), x_prior - half)
    hi_x = min(float(left.x1), x_prior + half)
    sel = (bx >= lo_x) & (bx <= hi_x)
    if int(sel.sum()) < 12:
        return None
    px = bx[sel].astype(np.float64)
    py = by[sel].astype(np.float64)
    y_lo = ground_y - 1.25 * r_prior
    y_hi = ground_y + 0.06 * obj_h
    keep = (py >= y_lo) & (py <= y_hi)
    px, py = px[keep], py[keep]
    if px.size < 12:
        return None
    if px.size > 420:
        stride = int(math.ceil(px.size / 420.0))
        px, py = px[::stride], py[::stride]
    n = px.size
    rmin = max(0.045 * obj_h, 0.42 * r_prior)
    rmax = min(0.45 * obj_h, 1.95 * r_prior)
    if rmax <= rmin:
        return None
    tol_in = 1.8
    rng = np.random.default_rng(17)
    best: Optional[Tuple[float, int, float, float, float, np.ndarray]] = None
    for _ in range(150):
        idx = rng.choice(n, 3, replace=False)
        circ = _circle_from_three(float(px[idx[0]]), float(py[idx[0]]),
                                  float(px[idx[1]]), float(py[idx[1]]),
                                  float(px[idx[2]]), float(py[idx[2]]))
        if circ is None:
            continue
        cx, cy, r = circ
        if not (rmin <= r <= rmax):
            continue
        if abs(cx - x_prior) > half:
            continue
        if not (ground_y - 1.35 * obj_h <= cy < ground_y):
            continue
        if abs((cy + r) - ground_y) > GROUND_TOL_FRAC * obj_h:
            continue
        tol = max(tol_in, 0.022 * r)
        dist = np.hypot(px - cx, py - cy)
        inl = np.abs(dist - r) <= tol
        cnt = int(inl.sum())
        if cnt < 8:
            continue
        rms = float(np.sqrt(np.mean((dist[inl] - r) ** 2)))
        score = cnt - rms
        if best is None or score > best[0]:
            best = (score, cnt, rms, cx, cy, r, inl)
    if best is None:
        return None
    _, cnt, rms, cx, cy, r, inl = best
    # Refine on inliers twice.
    for _ in range(2):
        fit = _fit_circle_ls(px[inl], py[inl])
        if fit is None:
            break
        cx, cy, r = fit
        if not (rmin <= r <= rmax):
            break
        tol = max(tol_in, 0.022 * r)
        dist = np.hypot(px - cx, py - cy)
        inl = np.abs(dist - r) <= tol
        if int(inl.sum()) < 3:
            break
    if int(inl.sum()) < max(8, int(0.02 * obj_h)):
        return None
    rms = float(np.sqrt(np.mean((np.hypot(px[inl] - cx, py[inl] - cy) - r) ** 2)))
    if not (rmin <= r <= rmax):
        return None
    if abs(cx - x_prior) > half:
        return None
    if abs((cy + r) - ground_y) > GROUND_TOL_FRAC * obj_h:
        return None
    if rms > max(1.6, 0.025 * r):
        return None
    ixs, iys = px[inl], py[inl]
    stats = _arc_stats(ixs, iys, cx, cy, r)
    if stats["span"] < 0.45:
        return None
    if stats["bottom_frac"] < 0.75:
        return None
    if float(ixs.min()) > cx - 0.12 * r or float(ixs.max()) < cx + 0.12 * r:
        return None
    return {
        "u": float(cx), "v": float(cy), "r": float(r),
        "bottom": float(cy + r), "inliers": int(ixs.size),
        "span": float(stats["span"]), "rms": float(rms),
    }


def _occlusion_fraction(left: Any, cx: float, cy: float, r: float) -> float:
    """Colored shell pixels covering the upper wheel disk signal occlusion."""
    try:
        rgb = np.asarray(left.rgb)
        h, w = rgb.shape[:2]
    except Exception:
        return 1.0
    if rgb.ndim != 3 or rgb.shape[2] < 3 or r <= 2.0:
        return 1.0
    x0 = max(0, int(math.floor(cx - 0.95 * r)))
    x1 = min(w, int(math.ceil(cx + 0.95 * r)) + 1)
    y0 = max(0, int(math.floor(cy - 0.95 * r)))
    y1 = min(h, int(math.ceil(cy + 0.05 * r)) + 1)
    if x1 <= x0 or y1 <= y0:
        return 1.0
    yy, xx = np.ogrid[y0:y1, x0:x1]
    disk = (xx - cx) ** 2 + (yy - cy) ** 2 <= (0.95 * r) ** 2
    upper = disk & (yy < cy)
    if int(upper.sum()) < 8:
        return 1.0
    pix = rgb[y0:y1, x0:x1][upper].astype(np.int16)
    if pix.size == 0:
        return 1.0
    chroma = pix.max(axis=1) - pix.min(axis=1)
    return float(np.mean(chroma > 30))


def _to_obs(u: float, v: float, r: float, confidence: float) -> Dict[str, Any]:
    return {
        "view": "left", "kind": WHEEL_KIND,
        "u": round(float(u), 2), "v": round(float(v), 2),
        "r": round(float(r), 2),
        "confidence": round(float(np.clip(confidence, 0.0, 1.0)), 3),
    }


def _recover_left_from_hubs(left: Any, original: List[Dict[str, Any]],
                             ground_y: float) -> Tuple[List[Dict[str, Any]], int]:
    """Expand existing left-view hub observations to outer circles from the lower arc."""
    left_obs = [o for o in original if _is_left_wheel(o)]
    hubs = []
    for o in left_obs:
        try:
            u0 = float(o["u"])
            r0 = float(o["r"])
        except (KeyError, TypeError, ValueError):
            continue
        if not (math.isfinite(u0) and math.isfinite(r0)) or r0 <= 1.0:
            continue
        hubs.append((u0, r0))
    if not hubs:
        return [], 0
    boundary = _lower_boundary(left)
    left_h = float(left.height)
    min_r = 0.045 * left_h
    max_r = WHEEL_R_MAX_FRAC * left_h
    candidates: List[Tuple[float, Dict[str, Any]]] = []
    for u0, r0 in hubs:
        fit = _ransac_lower_arc(left, u0, r0, ground_y, boundary)
        if fit is None:
            continue
        r_new = float(np.clip(fit["r"], min_r, max_r))
        if r_new < r0 * HUB_EXPAND_MIN_FRAC or r_new - r0 < 1.0:
            continue
        u_new = float(fit["u"])
        v_new = ground_y - r_new
        occ = _occlusion_fraction(left, u_new, v_new, r_new)
        conf = 0.52 + 0.30 * min(1.0, fit["inliers"] / max(1.0, 0.10 * left_h)) \
            - fit["rms"] / 200.0 - (0.08 if occ > 0.25 else 0.0)
        score = float(fit["inliers"]) - float(fit["rms"])
        candidates.append((score, _to_obs(u_new, v_new, r_new, conf)))
    if not candidates:
        return [], 0
    candidates.sort(key=lambda item: -item[0])
    chosen: List[Dict[str, Any]] = []
    for _score, obs in candidates:
        if any(abs(obs["u"] - c["u"]) < 0.5 * (obs["r"] + c["r"]) for c in chosen):
            continue
        chosen.append(obs)
    kept_left: List[Dict[str, Any]] = []
    for o in left_obs:
        try:
            u0 = float(o["u"])
            r0 = float(o["r"])
        except (KeyError, TypeError, ValueError):
            kept_left.append(o)
            continue
        if any(abs(u0 - c["u"]) < 0.5 * (max(r0, 0.0) + c["r"]) for c in chosen):
            continue
        kept_left.append(o)
    result = kept_left + chosen
    result.sort(key=lambda o: o["u"])
    return result, len(chosen)


def _augment_wheels_body(views: Any, observations: Any) -> Tuple[List[Dict[str, Any]], List[str]]:
    """Add or correct left-view support-wheel observations on a six-panel sheet."""
    original = _copy_obs(observations)
    warnings: List[str] = []
    plans = getattr(views, "plans", None)
    if not isinstance(plans, dict):
        return original, warnings
    bottom = plans.get("bottom")
    if bottom is None:
        warnings.append("【警告】设计稿缺少底部仰视图，未补充左视轮组观测。")
        return original, warnings
    top_views = _view_items(views)
    left = top_views.get("left")
    if left is None:
        warnings.append("【警告】缺少左侧视图，未补充左视轮组观测。")
        return original, warnings
    try:
        left_h = float(left.height)
        left_w = float(left.x1 - left.x0)
        bottom_w = float(bottom.x1 - bottom.x0)
    except Exception:
        warnings.append("【警告】视图尺寸无效，未补充左视轮组观测。")
        return original, warnings
    if left_h <= 8 or left_w <= 8 or bottom_w <= 8:
        warnings.append("【警告】视图主体尺寸过小，未补充左视轮组观测。")
        return original, warnings
    z_scale = left_w / max(1.0, bottom_w)
    ground_y = _support_plane(top_views, left)
    axles = _bottom_axles(bottom)
    if not axles:
        recovered_left, replaced = _recover_left_from_hubs(left, original, ground_y)
        if replaced <= 0:
            warnings.append("【警告】底部仰视图未检测到成对暗色轮胎块证据，未补充左视轮组观测。")
            return original, warnings
        warnings.append(
            "【警告】底部仰视图未检测到成对暗色轮胎块证据，改用左视图已有轮毂中心与下缘轮廓拟圆恢复外轮。"
        )
        warnings.append(
            f"【观测】左视图下缘圆弧按 {replaced} 个已有轮毂中心扩为外圆轮观测并替换原轮毂观测，"
            "v+r 对齐上排支承面。"
        )
        kept = [o for o in original if not _is_left_wheel(o)]
        return kept + recovered_left, warnings
    boundary = _lower_boundary(left)
    recovered: List[Dict[str, Any]] = []
    for idx, axle in enumerate(axles, 1):
        z_frac = float(axle["z_frac"])
        u_prior = float(left.x0) + z_frac * left_w
        r_prior = max(1.0, float(axle["radius_bottom"]) * z_scale)
        fit = _ransac_lower_arc(left, u_prior, r_prior, ground_y, boundary)
        if fit is None:
            warnings.append(
                f"【警告】底视图第 {idx} 组成对轮组在左视图未见可靠下缘圆弧证据，证据不足未补充。"
            )
            continue
        occ = _occlusion_fraction(left, fit["u"], fit["v"], fit["r"])
        recovered.append({
            "axle": axle, "fit": fit, "u_prior": u_prior,
            "occluded": occ > 0.25, "occ": occ,
            "r_prior": r_prior, "z_frac": z_frac,
        })
    if not recovered:
        return original, warnings
    # Visible full wheels provide the same-class radius for partially hidden ones.
    clear = [item for item in recovered if not item["occluded"]]
    radius_pool = [item["fit"]["r"] for item in clear]
    if not radius_pool:
        radius_pool = [item["fit"]["r"] for item in recovered]
    class_radius = float(np.median(radius_pool))
    max_r = float(left.height) * WHEEL_R_MAX_FRAC
    class_radius = max(min(class_radius, max_r), float(left.height) * 0.045)
    new_left: List[Dict[str, Any]] = []
    observed_u: List[float] = []
    for item in recovered:
        fit = item["fit"]
        axle = item["axle"]
        if not item["occluded"]:
            r = float(np.clip(fit["r"], 0.045 * left_h, WHEEL_R_MAX_FRAC * left_h))
            # Snap vertical center to the shared top-row support plane.
            v = ground_y - r
            u = float(fit["u"])
            conf = float(np.clip(0.52 + 0.30 * min(1.0, fit["inliers"] / max(1.0, 0.10 * left_h))
                                 + axle["score"] * 0.12 - fit["rms"] / 200.0, 0.50, 0.92))
            new_left.append(_to_obs(u, v, r, conf))
            observed_u.append(u)
        else:
            r = class_radius
            u = float(item["u_prior"])
            v = ground_y - r
            conf = float(np.clip(0.50 + 0.18 * axle["score"] + 0.10 * min(1.0, fit["inliers"] / max(1.0, 0.10 * left_h)),
                                 0.45, 0.78))
            new_left.append(_to_obs(u, v, r, conf))
    # One wheel per axle; keep deterministic u order.
    new_left.sort(key=lambda o: o["u"])
    warnings.append(
        f"【观测】底部仰视图检测到 {len(axles)} 组成对暗色轮胎块，用于定位前/后轮组横向比例。"
    )
    if clear:
        warnings.append(
            f"【观测】左视图下缘圆拟合恢复 {len(clear)} 个无遮挡轮心/半径，v+r 对齐上排支承面。"
        )
    if len(new_left) > len(clear):
        warnings.append(
            f"【推定】左视图部分遮挡轮按同类轮径（{class_radius:.2f} px）与底视图占主体横向比例推定轮心，"
            "v+r 对齐上排支承面，位置为推定值。"
        )
    if len(recovered) < len(axles):
        warnings.append(
            f"【警告】底视图成对轮组共 {len(axles)} 组，其中 {len(recovered)} 组在左视图有可靠弧线证据，其余未强补。"
        )
    kept = [o for o in original if not _is_left_wheel(o)]
    return kept + new_left, warnings

def augment_wheels(views: Any, observations: Any) -> Tuple[List[Dict[str, Any]], List[str]]:
    """Add or correct left-view wheels and front-view brush disks on a sheet.

    Returns (observations, warnings). Every original observation is preserved
    except old left-view wheel entries, which are replaced when new left-view
    wheel evidence is recovered. Front-view brush disks are appended only when
    circular boundary, bright core ring and radial periodicity confirm them.
    Warnings are Chinese and tag 【观测】 or 【推定】.
    """
    out, warnings = _augment_wheels_body(views, observations)
    try:
        import plan_brush  # type: ignore
    except Exception:
        return out, warnings
    recover = getattr(plan_brush, "recover_brushes", None)
    if callable(recover):
        out, brush_warnings = recover(views, out)
        warnings.extend(brush_warnings)
    return out, warnings

