"""Template-free three-view reconstruction of wheeled brush props.

Builds a pure-parts ModelSpec seed from raw wheel/brush observations
(3-Sweep style visible cross-sections + PartCrafter style part separation)
and delegates the body/shell to seed_shell.build_shell. The seed is then
refined by assembly.fit_assembly projection constraints.

Coordinates: x/z origin = whole-prop silhouette bbox center, y=0 at wheel
contact plane, meters. Front camera +Z (image right +X), left camera -X
(image right +Z), back camera -Z (image right -X), +Y up.
"""
from __future__ import annotations

import copy
import math
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

import numpy as np

import sheet_consistency


VIEW_KEYS = ("front", "left", "back")
MIN_POLAR_COUNT = 2       # shared ModelPartSchema polarCount lower bound
MAX_POLAR_COUNT = 48      # shared ModelPartSchema / renderer MAX_POLAR_INSTANCES bound
MIN_OBSERVED_RADIAL_COUNT = 6
MAX_OBSERVED_RADIAL_COUNT = 48
MIN_INFERRED_RADIAL_COUNT = 12
TARGET_ROTATION_GAP_M = 0.002


class SeedError(Exception):
    """Safe user-facing Chinese failure reason."""

    def __init__(self, message: str):
        super().__init__(message)
        self.message = message


def _finite(v: Any) -> Optional[float]:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _inside_mask(view: Any, u: float, v: float) -> bool:
    mask = getattr(view, "mask", None)
    if mask is None or getattr(mask, "ndim", 0) != 2:
        return True
    h, w = mask.shape
    x, y = int(round(u)), int(round(v))
    if x < 0 or y < 0 or x >= w or y >= h:
        return False
    return bool(mask[y, x])


def _view_scale(view: Any, height_m: float) -> float:
    h = _finite(getattr(view, "height", None))
    if h is None or h <= 1e-6:
        raise SeedError("三视图主体高度无效，无法换算米制尺寸。")
    return float(height_m) / h


def _world_from_pixel(view_key: str, view: Any, u: float, v: float,
                      r: float, height_m: float) -> Tuple[float, float, float, float]:
    s = _view_scale(view, height_m)
    y = (float(view.bottom) - float(v)) * s
    if view_key == "front":
        x = (float(u) - float(view.cx)) * s
        z = 0.0
    elif view_key == "back":
        x = (float(view.cx) - float(u)) * s
        z = 0.0
    else:
        x = 0.0
        z = (float(u) - float(view.cx)) * s
    return x, y, z, float(r) * s


def _rgb_to_hex(rgb: Sequence[float]) -> str:
    vals = [max(0, min(255, int(round(float(c))))) for c in rgb]
    return "#%02x%02x%02x" % (vals[0], vals[1], vals[2])


def _sample_pixels(view: Any, points: Sequence[Tuple[float, float]]) -> List[np.ndarray]:
    rgb = getattr(view, "rgb", None)
    if rgb is None or rgb.ndim != 3:
        return []
    h, w = rgb.shape[:2]
    out: List[np.ndarray] = []
    for u, v in points:
        x, y = int(round(u)), int(round(v))
        if 0 <= x < w and 0 <= y < h:
            c = rgb[y, x].astype(float)
            if float(c.max()) < 250.0 or float(c.max() - c.min()) > 12.0:
                out.append(c)
    return out


def _disc_color(view: Any, u: float, v: float, r_px: float) -> Optional[str]:
    pts: List[Tuple[float, float]] = [(u, v)]
    for dr in (0.06, 0.12):
        for ang in range(0, 360, 45):
            a = math.radians(ang)
            pts.append((u + r_px * dr * math.cos(a), v + r_px * dr * math.sin(a)))
    pixels = _sample_pixels(view, pts)
    if not pixels:
        return None
    arr = np.array(pixels, dtype=float)
    return _rgb_to_hex(np.median(arr, axis=0))


def _fallback_color(view: Any) -> str:
    rgb = getattr(view, "rgb", None)
    mask = getattr(view, "mask", None)
    if rgb is None or getattr(rgb, "ndim", 0) != 3:
        return "#000000"
    if mask is not None and getattr(mask, "shape", None) == rgb.shape[:2] and bool(mask.any()):
        arr = rgb[mask].astype(float)
        return _rgb_to_hex(np.median(arr, axis=0))
    flat = rgb.reshape(-1, 3).astype(float)
    keep = flat[flat.max(axis=1) < 250]
    if len(keep):
        return _rgb_to_hex(np.median(keep, axis=0))
    return _rgb_to_hex(np.median(flat, axis=0))


def _ring_color(view: Any, u: float, v: float, r_px: float,
                f0: float, f1: float, prefer_dark: bool = True) -> Optional[str]:
    pts: List[Tuple[float, float]] = []
    for fr in (f0, 0.5 * (f0 + f1), f1):
        rad = r_px * fr
        for ang in range(0, 360, 15):
            a = math.radians(ang + (17 if fr != f0 else 0))
            pts.append((u + rad * math.cos(a), v + rad * math.sin(a)))
    pixels = _sample_pixels(view, pts)
    if not pixels:
        return None
    arr = np.array(pixels, dtype=float)
    if prefer_dark and len(arr) > 3:
        luma = arr @ np.array([0.299, 0.587, 0.114])
        order = np.argsort(luma)
        arr = arr[order[: max(3, len(arr) // 2)]]
    return _rgb_to_hex(np.median(arr, axis=0))


# ---- Wheel observations (left view circles) ----

def _extract_raw(observations: Any) -> List[Dict[str, Any]]:
    if not isinstance(observations, (list, tuple)):
        raise SeedError("三视图观测结果格式无效，无法重建。")
    return [o for o in observations if isinstance(o, dict)]


def _parsed_obs(observations: Any, views: Any, height_m: float,
                view_key: str, kind: str, min_conf: float = 0.30) -> List[Dict[str, Any]]:
    view = views[view_key]
    out: List[Dict[str, Any]] = []
    for raw in _extract_raw(observations):
        if raw.get("view") != view_key or raw.get("kind") != kind:
            continue
        u, v, r, conf = (_finite(raw.get("u")), _finite(raw.get("v")),
                         _finite(raw.get("r")), _finite(raw.get("confidence", 0.5)))
        if None in (u, v, r, conf) or r <= 2.0 or conf < min_conf:
            continue
        if not _inside_mask(view, u, v):
            continue
        x, y, z, r_m = _world_from_pixel(view_key, view, u, v, r, height_m)
        out.append({"view": view_key, "kind": kind, "u": u, "v": v, "r_px": r,
                    "x": x, "y": y, "z": z, "r_m": r_m, "conf": conf})
    return out


def _support_y(view: Any, u: float, v: float, r: float, height_m: float) -> float:
    return (float(view.bottom) - (float(v) + float(r))) * _view_scale(view, height_m)


def _left_wheels(views: Any, observations: Any, height_m: float,
                 warnings: List[str]) -> List[Dict[str, Any]]:
    view = views["left"]
    raw = _parsed_obs(observations, views, height_m, "left", "wheel")
    if not raw:
        raise SeedError("未在左侧视图找到可靠的支撑轮观测，无法按轮式结构重建。")
    cand: List[Dict[str, Any]] = []
    rejected = 0
    for o in raw:
        if not (0.045 * height_m <= o["r_m"] <= 0.45 * height_m):
            rejected += 1
            continue
        sup = _support_y(view, o["u"], o["v"], o["r_px"], height_m)
        if abs(sup) > 0.12 * height_m:
            rejected += 1
            continue
        o["support_y"] = sup
        cand.append(o)
    if not cand:
        raise SeedError("左侧视图中的圆形候选均远离支承面或尺寸异常，缺少可用支撑轮。")
    # Drop concentric inner rings/hubs retained by detection noise.
    by_conf = sorted(cand, key=lambda o: -o["conf"])
    kept: List[Dict[str, Any]] = []
    for o in by_conf:
        inner = False
        for big in kept:
            dist = math.hypot(o["y"] - big["y"], o["z"] - big["z"])
            if dist <= 0.35 * max(o["r_m"], big["r_m"]) and o["r_m"] < 0.72 * big["r_m"]:
                inner = True
                break
        if not inner:
            kept.append(o)
    # Keep the largest coherent ground-contact cluster (shared support plane).
    best: List[Dict[str, Any]] = []
    tol = max(0.03 * height_m, 0.02)
    for seed in kept:
        group = [o for o in kept if abs(o["support_y"] - seed["support_y"]) <= tol]
        if (len(group), sum(o["conf"] for o in group)) > (len(best), sum(o["conf"] for o in best)):
            best = group
    rejected += len(kept) - len(best)
    # Deduplicate repeated detections of the same wheel; keep highest confidence.
    chosen: List[Dict[str, Any]] = []
    for o in sorted(best, key=lambda o: -o["conf"]):
        dup = False
        for k in chosen:
            dist = math.hypot(o["y"] - k["y"], o["z"] - k["z"])
            ratio = max(o["r_m"], k["r_m"]) / max(1e-6, min(o["r_m"], k["r_m"]))
            if dist <= 0.25 * max(o["r_m"], k["r_m"]) and ratio <= 1.3:
                dup = True
                break
        if not dup:
            chosen.append(o)
    if not chosen:
        raise SeedError("未在左侧视图找到可用的支撑轮。")
    chosen.sort(key=lambda o: o["z"])
    if rejected:
        warnings.append(f"【观测】已排除 {rejected} 个不可靠或非支承面的圆形候选（如眼睛/内毂或重复检测）。")
    return chosen


def _overall_width(views: Any, height_m: float, warnings: List[str]) -> float:
    widths = {}
    for key in ("front", "back"):
        v = views[key]
        widths[key] = (float(v.x1) - float(v.x0)) * _view_scale(v, height_m)
    wf, wb = widths["front"], widths["back"]
    w = max(wf, wb)
    if w <= 1e-6:
        raise SeedError("正面与背面视图主体宽度无效，无法确定轮距。")
    if abs(wf - wb) > max(0.03 * w, 0.01):
        warnings.append(f"【警告】正面宽度 {wf:.4g} m 与背面 {wb:.4g} m 不一致，按较大值确定整车宽度。")
    return w


def _strip_width_px(view: Any, row: int, from_right: bool, max_px: int) -> Optional[float]:
    mask = getattr(view, "mask", None)
    rgb = getattr(view, "rgb", None)
    if mask is None or rgb is None:
        return None
    h, w = mask.shape[:2]
    y = max(0, min(h - 1, int(row)))
    xs = np.nonzero(mask[y])[0]
    if len(xs) < 3:
        return None
    edge = int(xs.max()) if from_right else int(xs.min())
    step = -1 if from_right else 1
    limit = min(int(max_px), w)
    ref_i = min(3, limit - 1)
    ref_x = edge + step * ref_i
    if ref_x < 0 or ref_x >= w or not mask[y, ref_x]:
        ref_x = edge
    ref_c = rgb[y, ref_x].astype(float)
    count = 0
    for i in range(limit):
        x = edge + step * i
        if x < 0 or x >= w or not mask[y, x]:
            break
        c = rgb[y, x].astype(float)
        if count >= ref_i + 2 and float(np.max(np.abs(c - ref_c))) > 48.0:
            break
        count += 1
    return float(count) if count >= 2 else None


def _estimate_thickness(views: Any, wheel: Dict[str, Any], height_m: float,
                        warnings: List[str]) -> float:
    r_m = wheel["r_m"]
    for key in ("back", "front"):  # back view usually exposes clean tire edge strips
        v = views[key]
        s = _view_scale(v, height_m)
        row = int(round(float(v.bottom) - wheel["y"] / s))
        r_px = r_m / s
        samples: List[float] = []
        for from_right in (False, True):
            wpx = _strip_width_px(v, row, from_right, int(1.2 * r_px))
            if wpx is None:
                continue
            ratio = (wpx * s) / max(1e-6, r_m)
            if 0.12 <= ratio <= 0.65:
                samples.append(wpx * s)
        if samples:
            warnings.append("【观测】轮胎厚度依据正/背视外缘条带宽度估计。")
            t = float(np.median(samples))
            return max(0.10 * r_m, min(0.68 * r_m, t))
    warnings.append("【假设】轮胎厚度未能从正面/背面外缘可靠观测，按轮径的 0.32 倍补足。")
    return 0.32 * (2.0 * r_m)


def _tire_profile(radius: float, thickness: float) -> List[List[float]]:
    hw = 0.5 * thickness
    r = radius
    pts = [
        [0.001, -hw * 0.86], [0.35 * r, -hw], [0.75 * r, -hw],
        [0.92 * r, -hw * 0.78], [r, -hw * 0.35], [r, hw * 0.35],
        [0.92 * r, hw * 0.78], [0.75 * r, hw], [0.35 * r, hw],
        [0.001, hw * 0.86],
    ]
    return [[round(float(a), 6), round(float(b), 6)] for a, b in pts]


def _wheel_parts(views: Any, wheels: List[Dict[str, Any]], width: float,
                 height_m: float, warnings: List[str]) -> List[Dict[str, Any]]:
    parts: List[Dict[str, Any]] = []
    view = views["left"]
    outer = 0.5 * width

    def _measure_hub_ratio(wl: Dict[str, Any]) -> Optional[float]:
        rgb = getattr(view, "rgb", None)
        if rgb is None or getattr(rgb, "ndim", 0) != 3 or rgb.shape[2] < 3:
            return None
        arr = np.asarray(rgb, dtype=np.float32)
        h, w = arr.shape[:2]
        mask = getattr(view, "mask", None)
        use_mask = isinstance(mask, np.ndarray) and mask.shape == (h, w)
        u, v, rp = (_finite(wl.get("u")), _finite(wl.get("v")), _finite(wl.get("r_px")))
        if None in (u, v, rp) or rp < 4.0:
            return None
        fracs = np.arange(0.08, 0.901, 0.02, dtype=np.float64)
        n_ang = 96
        ang = np.arange(n_ang, dtype=np.float64) * (2.0 * math.pi / n_ang)
        xs = np.rint(u + np.outer(fracs, np.cos(ang)) * rp).astype(int)
        ys = np.rint(v + np.outer(fracs, np.sin(ang)) * rp).astype(int)
        inb = (xs >= 0) & (xs < w) & (ys >= 0) & (ys < h)
        xc = np.clip(xs, 0, w - 1)
        yc = np.clip(ys, 0, h - 1)
        if use_mask:
            inb &= mask[yc, xc].astype(bool)
        cols = arr[yc, xc]
        lum = cols @ np.array([0.299, 0.587, 0.114], dtype=np.float32)
        mx = cols.max(axis=2)
        mn = cols.min(axis=2)
        chroma = mx - mn
        sat = chroma / np.maximum(mx, 1.0)
        fg = inb & ((mx < 250.0) | (chroma > 12.0))
        min_px = max(6, int(0.35 * n_ang))
        valid_rows = fg.sum(axis=1) >= min_px
        if int(valid_rows.sum()) < int(0.85 * len(fracs)):
            return None
        delta = np.where(chroma > 1e-6, chroma, 1.0)
        hue = np.where(
            mx == cols[..., 0],
            ((cols[..., 1] - cols[..., 2]) / delta) % 6.0,
            np.where(mx == cols[..., 1],
                     (cols[..., 2] - cols[..., 0]) / delta + 2.0,
                     (cols[..., 0] - cols[..., 1]) / delta + 4.0),
        ) * 60.0
        ring_l = np.full(len(fracs), np.nan, dtype=np.float64)
        ring_sat = np.full(len(fracs), np.nan, dtype=np.float64)
        ring_chroma = np.zeros(len(fracs), dtype=np.float64)
        ring_hue_coh = np.full(len(fracs), np.nan, dtype=np.float64)
        for i in range(len(fracs)):
            if not valid_rows[i]:
                continue
            valid = fg[i]
            ring_l[i] = float(np.median(lum[i, valid]))
            ring_sat[i] = float(np.median(sat[i, valid]))
            cm = valid & (chroma[i] > 20.0)
            n_cm = int(cm.sum())
            ring_chroma[i] = n_cm / max(1, int(valid.sum()))
            if n_cm >= max(3, int(0.15 * int(valid.sum()))):
                ha = np.radians(hue[i, cm])
                ring_hue_coh[i] = float(np.hypot(np.cos(ha).mean(), np.sin(ha).mean()))
        finite = np.isfinite(ring_l)
        if int(finite.sum()) < int(0.85 * len(fracs)):
            return None
        L = np.interp(fracs, fracs[finite], ring_l[finite])
        best = None
        for fb in np.arange(0.18, 0.841, 0.02):
            inner = L[fracs <= fb - 0.04]
            outer_band = L[fracs >= fb + 0.04]
            if len(inner) < 2 or len(outer_band) < 3:
                continue
            lin = float(np.median(inner))
            lout = float(np.median(outer_band))
            score = lin - lout
            if best is None or score > best[0] + 1e-9:
                best = (score, fb, lin, lout)
        if best is None:
            return None
        _, _fb, lin, lout = best
        if lin < 75.0 or lout > 110.0 or lin - lout < 35.0:
            return None
        mid = 0.5 * (lin + lout)
        cross = None
        for i in range(1, len(L)):
            if L[i - 1] > mid >= L[i]:
                frac = float(fracs[i - 1] + (fracs[i] - fracs[i - 1]) *
                             (L[i - 1] - mid) / max(1e-6, L[i - 1] - L[i]))
                if float((L[i:] <= mid).mean()) >= 0.80:
                    cross = frac
                    break
        if cross is None or not (0.14 <= cross <= 0.88):
            return None
        inner_mask = (fracs >= 0.08) & (fracs <= cross - 0.04)
        outer_mask = (fracs >= cross + 0.04) & (fracs <= 0.90)
        if int(inner_mask.sum()) < 2 or int(outer_mask.sum()) < 2:
            return None
        if float((L[inner_mask] >= mid).mean()) < 0.80:
            return None
        if float((L[outer_mask] <= mid).mean()) < 0.80:
            return None
        if float(np.nanmedian(ring_sat[outer_mask])) > 0.45:
            return None

        def _hue_coherent(band_mask: np.ndarray) -> bool:
            idx = np.nonzero(band_mask & np.isfinite(ring_hue_coh))[0]
            if idx.size == 0:
                return True
            active = idx[ring_chroma[idx] >= 0.15]
            if active.size < 2:
                return True
            return float(np.median(ring_hue_coh[active])) >= 0.55

        if not _hue_coherent(inner_mask) or not _hue_coherent(outer_mask):
            return None
        return float(cross)

    for idx, wl in enumerate(wheels, 1):
        r = wl["r_m"]
        thickness = _estimate_thickness(views, wl, height_m, warnings)
        hub_proud = 0.06 * thickness
        hub_w = 0.35 * thickness
        tire_x = outer - hub_proud - 0.5 * thickness
        hub_x = outer - 0.5 * hub_w
        tire_color = _ring_color(view, wl["u"], wl["v"], wl["r_px"], 0.55, 0.80) or _disc_color(view, wl["u"], wl["v"], wl["r_px"]) or _fallback_color(view)
        measured = _measure_hub_ratio(wl)
        if measured is None:
            hub_ratio = 0.24
            hub_probe = 0.22
        else:
            hub_ratio = max(0.10, min(0.92, measured))
            hub_probe = max(0.08, min(0.22, 0.5 * hub_ratio))
        hub_color = _disc_color(view, wl["u"], wl["v"], wl["r_px"] * hub_probe) or tire_color
        hub_r = max(0.001, min(0.92 * r, max(0.006, hub_ratio * r)))
        center_y = r  # ground contact assumption; fit refines against observation
        for side, sign, rot in (("左", -1.0, [0, 0, 90]), ("右", 1.0, [0, 0, -90])):
            group = f"{side}{idx}车轮"
            parts.append({
                "name": f"{side}{idx}轮胎", "group": group, "shape": "lathe",
                "color": tire_color, "position": [round(sign * tire_x, 6), round(center_y, 6), round(wl["z"], 6)],
                "size": [1, 1, 1], "rotation": list(rot), "role": "rotor",
                "material": "matte_elastomer", "profile": _tire_profile(r, thickness),
            })
            parts.append({
                "name": f"{side}{idx}轮毂", "group": group, "shape": "cylinder",
                "color": hub_color, "position": [round(sign * hub_x, 6), round(center_y, 6), round(wl["z"], 6)],
                "size": [round(2 * hub_r, 6), round(hub_w, 6), round(2 * hub_r, 6)],
                "rotation": list(rot), "role": "rotor",
            })
    warnings.append(f"【观测】左侧视图识别 {len(wheels)} 个支撑轮中心/半径，轮轴沿 X 轴并映射到左右两侧。")
    return parts

def _brush_candidates(views: Any, observations: Any, height_m: float,
                      warnings: List[str]) -> List[Dict[str, Any]]:
    front = _parsed_obs(observations, views, height_m, "front", "brush")
    back = _parsed_obs(observations, views, height_m, "back", "brush")
    if not front:
        if back:
            raise SeedError("仅在背面视图检测到刷盘而正面未确认，视图顺序可能颠倒或不支持该形态。")
        warnings.append("【观测】未在正面视图检测到可靠刷盘，仅重建支撑轮与壳体。")
        return []
    valid: List[Dict[str, Any]] = []
    rejected = 0
    for o in sorted(front, key=lambda o: -o["conf"]):
        if not (0.035 * height_m <= o["r_m"] <= 0.45 * height_m):
            rejected += 1
            continue
        sup = _support_y(views["front"], o["u"], o["v"], o["r_px"], height_m)
        if abs(sup) > 0.15 * height_m:
            rejected += 1
            continue
        # Front/back consistency for mirrored brush observations.
        for b in back:
            rmax = max(o["r_m"], b["r_m"], 0.01)
            dx = abs(o["x"] + b["x"])
            dy = abs(o["y"] - b["y"])
            if dx <= max(0.25 * height_m, 0.9 * rmax) and dy <= max(0.20 * height_m, 0.9 * rmax):
                ratio = max(o["r_m"], b["r_m"]) / max(1e-6, min(o["r_m"], b["r_m"]))
                if dx > max(0.08 * height_m, 0.5 * rmax) or dy > max(0.06 * height_m, 0.45 * rmax) or ratio > 1.45:
                    raise SeedError("正面与背面刷盘观测位置或半径不一致，输入视图可能矛盾或顺序错误。")
        dup = False
        for k in valid:
            if abs(o["x"] - k["x"]) <= 0.3 * max(o["r_m"], k["r_m"]) and abs(o["y"] - k["y"]) <= 0.3 * max(o["r_m"], k["r_m"]):
                dup = True
                break
        if not dup:
            valid.append(o)
    if rejected:
        warnings.append(f"【观测】已排除 {rejected} 个远离支承面或尺寸异常的正面刷盘候选。")
    valid.sort(key=lambda o: (o["x"], o["y"]))
    return valid


def _rotation_gap_m(radius_m: float, count: int) -> float:
    return float(radius_m) * (1.0 - math.cos(math.pi / max(1, int(count))))


def _infer_radial_count(radius_m: float) -> Tuple[int, float]:
    """Pick the smallest legal bundle count >= 12 whose rotation gap is < 2 mm."""
    radius = max(1e-9, float(radius_m))
    lo = max(MIN_INFERRED_RADIAL_COUNT, MIN_POLAR_COUNT)
    hi = min(MAX_POLAR_COUNT, MAX_OBSERVED_RADIAL_COUNT)
    for count in range(lo, hi + 1):
        gap = _rotation_gap_m(radius, count)
        if gap < TARGET_ROTATION_GAP_M:
            return count, gap
    return hi, _rotation_gap_m(radius, hi)


def _observe_radial_count(front: Any, b: Dict[str, Any]) -> Tuple[Optional[int], Optional[str]]:
    try:
        from radial_count import estimate_radial_count  # type: ignore
    except Exception:
        return None, "径向周期估计模块不可用"
    try:
        raw = estimate_radial_count(front, b["u"], b["v"], b["r_px"])
    except Exception:
        return None, "径向周期估计失败"
    if raw is None:
        return None, None
    if isinstance(raw, bool):
        return None, "径向周期估计值无效"
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return None, "径向周期估计值无效"
    if not math.isfinite(value) or not value.is_integer():
        return None, "径向周期估计值无效"
    count = int(value)
    if not (MIN_OBSERVED_RADIAL_COUNT <= count <= MAX_OBSERVED_RADIAL_COUNT):
        return None, f"径向周期估计值 {count} 超出观测范围 {MIN_OBSERVED_RADIAL_COUNT}..{MAX_OBSERVED_RADIAL_COUNT}"
    return count, None


def _radial_count_choice(front: Any, b: Dict[str, Any]) -> Tuple[int, str, float, Optional[str]]:
    observed, note = _observe_radial_count(front, b)
    if observed is not None:
        return observed, "observed", 0.0, None
    inferred, gap = _infer_radial_count(b["r_m"])
    return inferred, "inferred", gap, note


def _dense_radial_count_choice(b: Dict[str, Any],
                               evidence: Dict[str, Optional[float]]) -> Tuple[int, float, str]:
    """Dense dark radial ring with unknown period: coverage and pixel radius drive count."""
    radius_m = max(1e-9, float(b["r_m"]))
    r_px = max(4.0, float(_finite(b.get("r_px")) or 0.0))
    coverage = float(evidence.get("coverage") or 0.0)
    base, _ = _infer_radial_count(radius_m)
    hi = min(MAX_POLAR_COUNT, MAX_OBSERVED_RADIAL_COUNT)
    frac = float(np.clip((coverage - 0.80) / 0.15, 0.0, 1.0))
    resolved = int(round(math.pi * r_px * 0.22))
    cap = max(base, min(hi, resolved))
    count = int(round(base + frac * (cap - base)))
    count = int(np.clip(count, max(MIN_INFERRED_RADIAL_COUNT, MIN_POLAR_COUNT), cap))
    count = min(count, MAX_POLAR_COUNT)
    gap = _rotation_gap_m(radius_m, count)
    note = (f"深色径向刷环密集（覆盖率 {coverage:.2f}，半径 {radius_m:.4g} m），"
            f"由图像覆盖率与半径推定 {count} 束")
    return count, gap, note


def _brush_parts(views: Any, brushes: List[Dict[str, Any]], front_z: float,
                 warnings: List[str]) -> List[Dict[str, Any]]:
    front = views["front"]
    parts: List[Dict[str, Any]] = []

    def _dense_ring_evidence(b: Dict[str, Any]) -> Optional[Dict[str, Optional[float]]]:
        rgb = getattr(front, "rgb", None)
        if rgb is None or getattr(rgb, "ndim", 0) != 3 or rgb.shape[2] < 3:
            return None
        arr = np.asarray(rgb, dtype=np.float32)
        h, w = arr.shape[:2]
        u, v, rp = (_finite(b.get("u")), _finite(b.get("v")), _finite(b.get("r_px")))
        if None in (u, v, rp) or rp < 4.0:
            return None
        fracs = np.arange(0.04, 0.941, 0.02, dtype=np.float64)
        n_ang = 360
        ang = np.arange(n_ang, dtype=np.float64) * (2.0 * math.pi / n_ang)
        xs = np.rint(u + np.outer(fracs, np.cos(ang)) * rp).astype(int)
        ys = np.rint(v + np.outer(fracs, np.sin(ang)) * rp).astype(int)
        inb = (xs >= 0) & (xs < w) & (ys >= 0) & (ys < h)
        xc = np.clip(xs, 0, w - 1)
        yc = np.clip(ys, 0, h - 1)
        cols = arr[yc, xc]
        lum = cols @ np.array([0.299, 0.587, 0.114], dtype=np.float32)
        mx = cols.max(axis=2)
        mn = cols.min(axis=2)
        chroma = mx - mn
        sat = chroma / np.maximum(mx, 1.0)
        valid_rows = inb.sum(axis=1) >= max(8, int(0.50 * n_ang))
        if int(valid_rows.sum()) < int(0.85 * len(fracs)):
            return None
        min_valid = max(8, int(0.50 * n_ang))
        ring_l = np.full(len(fracs), np.nan, dtype=np.float64)
        ring_dark = np.full(len(fracs), np.nan, dtype=np.float64)
        ring_sat = np.full(len(fracs), np.nan, dtype=np.float64)
        ring_chroma = np.zeros(len(fracs), dtype=np.float64)
        ring_hue_coh = np.full(len(fracs), np.nan, dtype=np.float64)
        delta = np.where(chroma > 1e-6, chroma, 1.0)
        hue = np.where(
            mx == cols[..., 0],
            ((cols[..., 1] - cols[..., 2]) / delta) % 6.0,
            np.where(mx == cols[..., 1],
                     (cols[..., 2] - cols[..., 0]) / delta + 2.0,
                     (cols[..., 0] - cols[..., 1]) / delta + 4.0),
        ) * 60.0
        for i in range(len(fracs)):
            valid = inb[i]
            n_valid = int(valid.sum())
            if n_valid < min_valid:
                continue
            lv = lum[i, valid]
            cv = chroma[i, valid]
            ring_l[i] = float(np.median(lv))
            ring_dark[i] = float(((lv < 110.0) & (cv <= 60.0)).mean())
            ring_sat[i] = float(np.median(sat[i, valid]))
            cm = valid & (chroma[i] > 20.0)
            n_cm = int(cm.sum())
            ring_chroma[i] = n_cm / max(1, n_valid)
            if n_cm >= max(3, int(0.15 * n_valid)):
                ha = np.radians(hue[i, cm])
                ring_hue_coh[i] = float(np.hypot(np.cos(ha).mean(), np.sin(ha).mean()))
        band_idx = np.nonzero((fracs >= 0.42 - 1e-6) & (fracs <= 0.92 + 1e-6))[0]
        if band_idx.size < 6 or not np.isfinite(ring_l[band_idx]).all():
            return None
        coverage = float(np.nanmean(ring_dark[band_idx]))
        if coverage < 0.80:
            return None
        V = np.empty((band_idx.size, n_ang), dtype=np.float64)
        for row_i, ring_i in enumerate(band_idx):
            row = np.where(inb[ring_i], lum[ring_i], np.nan)
            if np.isnan(row).any():
                med = float(np.nanmedian(row))
                row = np.where(np.isnan(row), med, row)
            V[row_i] = row
        centered = V - np.median(V, axis=1, keepdims=True)
        lag = 3
        a = centered[:-lag].ravel()
        c = centered[lag:].ravel()
        if float(np.std(a)) < 1e-6 or float(np.std(c)) < 1e-6:
            radial_coh = 0.0
        else:
            radial_coh = float(np.corrcoef(a, c)[0, 1])
        ang_std = float(np.mean(np.std(centered, axis=1)))
        ang_edge = float(np.mean(np.abs(np.diff(V, axis=1))))
        rad_edge = float(np.mean(np.abs(np.diff(V, axis=0))))
        anisotropy = ang_edge / max(rad_edge, 1e-6)
        if radial_coh < 0.18 or anisotropy < 1.2 or ang_std < 2.0:
            return None
        dark_strip = (fracs >= 0.40 - 1e-6) & (fracs <= 0.94 + 1e-6) & np.isfinite(ring_dark) & (ring_dark >= 0.50)
        if not bool(dark_strip.any()):
            return None
        outer_edge = float(fracs[np.nonzero(dark_strip)[0][-1]])
        if outer_edge < 0.72:
            return None
        core_ratio: Optional[float] = None
        finite_rings = np.isfinite(ring_l)
        if int(finite_rings.sum()) >= int(0.85 * len(fracs)):
            L = np.interp(fracs, fracs[finite_rings], ring_l[finite_rings])
            core_l = float(np.median(L[fracs <= 0.22]))
            ring_l_dark = float(np.median(L[(fracs >= 0.48) & (fracs <= 0.90)]))
            if core_l >= 110.0 and ring_l_dark <= 100.0 and core_l - ring_l_dark >= 50.0:
                mid = 0.5 * (core_l + ring_l_dark)
                for i in range(1, len(L)):
                    if L[i - 1] > mid >= L[i]:
                        frac = float(fracs[i - 1] + (fracs[i] - fracs[i - 1]) *
                                     (L[i - 1] - mid) / max(1e-6, L[i - 1] - L[i]))
                        core_mask = fracs <= frac * 0.8
                        core_sat = float(np.nanmedian(ring_sat[core_mask]))
                        hue_idx = np.nonzero(core_mask & np.isfinite(ring_hue_coh))[0]
                        hue_ok = True
                        if hue_idx.size >= 2:
                            active = hue_idx[ring_chroma[hue_idx] >= 0.15]
                            if active.size >= 2:
                                hue_ok = float(np.median(ring_hue_coh[active])) >= 0.55
                        if 0.12 <= frac <= 0.60 and core_sat <= 0.50 and hue_ok and float((L[i:] <= mid).mean()) >= 0.80:
                            core_ratio = frac
                        break
        return {"outer_edge": outer_edge, "core_ratio": core_ratio, "coverage": coverage}

    for idx, b in enumerate(brushes, 1):
        R = b["r_m"]
        pad_r, pad_t = 0.42 * R, 0.24 * R
        cap_r, cap_t = 0.22 * R, 0.14 * R
        length = 0.85 * R
        polar_r = max(0.0, R - 0.5 * length)
        cone_d = 0.13 * R
        gap = max(0.03 * R, 0.0005)
        pad_z = front_z + gap + 0.5 * pad_t
        cap_z = pad_z + 0.5 * pad_t + 0.5 * cap_t - 0.03 * R
        pad_color = _disc_color(front, b["u"], b["v"], b["r_px"] * 0.25) or _fallback_color(front)
        cap_color = _disc_color(front, b["u"], b["v"], b["r_px"] * 0.10) or pad_color
        bristle_color = _ring_color(front, b["u"], b["v"], b["r_px"], 0.55, 0.90, True) or pad_color
        evidence = _dense_ring_evidence(b)
        radial_count, count_source, rotation_gap, count_note = _radial_count_choice(front, b)
        if evidence is not None and count_source != "observed":
            radial_count, rotation_gap, count_note = _dense_radial_count_choice(b, evidence)
            count_source = "inferred"
        if evidence is not None:
            pad_r = min(0.90, max(0.78, float(evidence["outer_edge"]))) * R
            pad_color = bristle_color
            core_ratio = evidence["core_ratio"]
            if core_ratio is not None:
                cap_r = float(core_ratio) * R
                cap_color = _disc_color(front, b["u"], b["v"], b["r_px"] * max(0.06, 0.5 * float(core_ratio))) or cap_color
        if count_source == "observed":
            warnings.append(
                f"【观测】刷盘{idx} 刷束数量 {radial_count} 束（来源：观测；正面视图径向周期，观测范围 "
                f"{MIN_OBSERVED_RADIAL_COUNT}..{MAX_OBSERVED_RADIAL_COUNT}）。"
            )
        else:
            reason = f"，{count_note}" if count_note else ""
            capped = "，已取合法上限" if radial_count >= MAX_POLAR_COUNT else ""
            warnings.append(
                f"【假设】刷盘{idx} 正面刷束周期不够清晰{reason}，按刷盘半径 {R:.4g} m 与转动接地最大理论间隙 "
                f"R*(1-cos(pi/N)) 推定 {radial_count} 束（来源：推定；目标间隙<{TARGET_ROTATION_GAP_M * 1000:g} mm，"
                f"理论间隙 {rotation_gap * 1000:.3g} mm，至少 {MIN_INFERRED_RADIAL_COUNT} 束且不超过合法上限 "
                f"{MAX_POLAR_COUNT}{capped}）。"
            )
        group = f"刷盘{idx}"
        rot = [90, 0, 0]
        # Dense ring evidence: polarTilt 90 means length is radial, not axial; the
        # bristle centerline sits on the pad front face, its axial width is cone_d,
        # and the shaft cap protrudes further forward than the bristle envelope.
        bristle_z = pad_z + 0.5 * pad_t if evidence is not None else pad_z
        parts.append({
            "name": f"刷盘{idx}", "group": group, "shape": "cylinder", "color": pad_color,
            "position": [round(b["x"], 6), round(b["y"], 6), round(pad_z, 6)],
            "size": [round(2 * pad_r, 6), round(pad_t, 6), round(2 * pad_r, 6)],
            "rotation": list(rot), "role": "rotor",
        })
        parts.append({
            "name": f"轴盖{idx}", "group": group, "shape": "cylinder", "color": cap_color,
            "position": [round(b["x"], 6), round(b["y"], 6), round(cap_z, 6)],
            "size": [round(2 * cap_r, 6), round(cap_t, 6), round(2 * cap_r, 6)],
            "rotation": list(rot), "role": "rotor",
        })
        parts.append({
            "name": f"刷毛{idx}", "group": group, "shape": "cone", "color": bristle_color,
            "position": [round(b["x"], 6), round(b["y"], 6), round(bristle_z, 6)],
            "size": [round(cone_d, 6), round(length, 6), round(cone_d, 6)],
            "rotation": list(rot), "role": "rotor",
            "polarCount": int(radial_count), "polarRadius": round(polar_r, 6), "polarTilt": 90,
        })
    if brushes:
        warnings.append(f"【观测】正面视图识别 {len(brushes)} 个接地刷盘的 X/Y 中心与半径，建成轴向 Z 的刷盘、轴盖与圆周放射刷毛；各刷盘的束数和测量依据见分项记录。")
    return parts

def _support_parts(shell_parts: List[Dict[str, Any]], wheel_parts: List[Dict[str, Any]],
                   brush_parts: List[Dict[str, Any]], height_m: float,
                   front_z: float, warnings: List[str]) -> List[Dict[str, Any]]:
    """Inferred static internal mount: narrow base beam + axle arms + brush shafts."""
    try:
        import assembly  # type: ignore
        bounds = assembly.part_world_bounds
    except Exception:
        return []
    groups: Dict[str, List[Dict[str, Any]]] = {}
    for p in wheel_parts:
        groups.setdefault(str(p.get("group", "")), []).append(p)
    wheels = []
    for parts in groups.values():
        tire = next((p for p in parts if p.get("shape") == "lathe"), None)
        hub = next((p for p in parts if p.get("shape") == "cylinder"), None)
        if tire is None or hub is None:
            continue
        tmin, tmax = bounds(tire)
        hmin, hmax = bounds(hub)
        if not all(np.all(np.isfinite(v)) for v in (tmin, tmax, hmin, hmax)):
            continue
        wheels.append({
            "tire": (tmin, tmax), "hub": hub, "hub_bounds": (hmin, hmax),
            "x": float(hub["position"][0]), "y": float(hub["position"][1]),
            "z": float(hub["position"][2]),
            "inner_x": float(min(abs(tmin[0]), abs(tmax[0]))),
            "width_x": float(tmax[0] - tmin[0]),
            "radius_y": float((tmax[1] - tmin[1]) / 2.0),
        })
    if not wheels or not shell_parts:
        return []
    smins, smaxs = zip(*(bounds(p) for p in shell_parts))
    smin = np.min(np.array(smins), axis=0)
    smax = np.max(np.array(smaxs), axis=0)
    margin = max(0.001, 0.15 * min(w["width_x"] for w in wheels))
    half_x = min(w["inner_x"] for w in wheels) - margin
    if half_x < 0.01 * height_m or not (np.all(np.isfinite(smin)) and np.all(np.isfinite(smax))):
        return []
    pads = []
    bgroups: Dict[str, List[Dict[str, Any]]] = {}
    for p in brush_parts:
        bgroups.setdefault(str(p.get("group", "")), []).append(p)
    for parts in bgroups.values():
        cyls = [p for p in parts if p.get("shape") == "cylinder"]
        if not cyls or not parts:
            continue
        pad = max(cyls, key=lambda p: float(p.get("size", [0])[0]))
        pmin, pmax = bounds(pad)
        if not (np.all(np.isfinite(pmin)) and np.all(np.isfinite(pmax))):
            continue
        pads.append({"x": float(pad["position"][0]), "y": float(pad["position"][1]),
                     "diameter": float(pmax[0] - pmin[0]), "back_z": float(pmin[2]),
                     "thick_z": float(pmax[2] - pmin[2])})
    target_ys = [w["y"] for w in wheels] + [p["y"] for p in pads]
    y_pad = max(0.02 * height_m, 0.35 * min(w["radius_y"] for w in wheels))
    y0 = max(float(smin[1]) + 0.002 * height_m, min(target_ys) - y_pad, 0.0)
    y1 = min(float(smax[1]) - 0.002 * height_m, max(target_ys) + y_pad)
    if y1 - y0 < 0.02 * height_m or y0 > min(target_ys) or y1 < max(target_ys):
        return []
    z_margin = max(0.02 * height_m, 0.12 * min(w["radius_y"] for w in wheels))
    zs = [w["z"] for w in wheels]
    z_lo = max(float(smin[2]), min(zs) - z_margin)
    z_hi = max(zs) + z_margin
    if pads:
        embed = max(0.03 * height_m, 0.5 * max(p["thick_z"] for p in pads))
        z_front = max(z_hi, float(front_z) - embed)
        z_front = min(z_front, float(smax[2]))
    else:
        z_front = min(z_hi, float(smax[2]))
    if z_front - z_lo < 0.02 * height_m:
        return []
    color = next((p.get("color") for p in shell_parts
                  if p.get("name") == "chassis_base" and isinstance(p.get("color"), str)), None)
    if color is None:
        color = next((p.get("color") for p in shell_parts if isinstance(p.get("color"), str)), "#3a3a3e")
    parts: List[Dict[str, Any]] = []
    parts.append({
        "name": "内支承梁", "group": "支承", "shape": "box", "color": color,
        "position": [0.0, round((y0 + y1) / 2.0, 6), round((z_lo + z_front) / 2.0, 6)],
        "size": [round(2.0 * half_x, 6), round(y1 - y0, 6), round(z_front - z_lo, 6)],
        "rotation": [0, 0, 0],
    })
    for w in wheels:
        sign = -1.0 if w["x"] < 0 else 1.0
        hmin, hmax = w["hub_bounds"]
        hub_inner = float(min(abs(hmin[0]), abs(hmax[0])))
        length = hub_inner - half_x
        if length <= 0.002 * height_m:
            continue
        d = max(0.004, 0.50 * float(hmax[1] - hmin[1]))
        arm_prefix = str(w["hub"]["name"]).replace("轮毂", "")
        parts.append({
            "name": f"{arm_prefix}轮轴支臂", "group": "支承", "shape": "cylinder", "color": color,
            "position": [round(sign * (half_x + length / 2.0), 6), round(w["y"], 6), round(w["z"], 6)],
            "size": [round(d, 6), round(length, 6), round(d, 6)],
            "rotation": [0, 0, 90 if sign < 0 else -90],
        })
    for idx, pad in enumerate(pads, 1):
        if abs(pad["x"]) > half_x + 1e-6 or not (y0 - 1e-6 <= pad["y"] <= y1 + 1e-6):
            continue
        length = pad["back_z"] - z_front
        if length <= 0.002 * height_m:
            continue
        d = max(0.004, 0.20 * pad["diameter"])
        parts.append({
            "name": f"刷轴支座{idx}", "group": "支承", "shape": "cylinder", "color": color,
            "position": [round(pad["x"], 6), round(pad["y"], 6), round((z_front + pad["back_z"]) / 2.0, 6)],
            "size": [round(d, 6), round(length, 6), round(d, 6)],
            "rotation": [90, 0, 0],
        })
    if len(parts) <= 1:
        return []
    warnings.append("【假设】内部支承梁、轮轴支臂与刷轴支座未直接观测，按左右轮内缘/轮轴/壳内包络与正面刷盘中心补足；宽度收窄避免碰胎与刷束，不改变轮胎、刷毛尺寸及外壳总高。")
    return parts


def _load_shell_builder() -> Callable[..., Dict[str, Any]]:
    try:
        from seed_shell import build_shell  # type: ignore
    except Exception as exc:
        raise SeedError("主体壳体建模模块尚未就绪，无法从三视图生成完整模型。") from exc
    if not callable(build_shell):
        raise SeedError("主体壳体建模模块不可用，无法从三视图生成完整模型。")
    return build_shell


def _validate_shell(result: Any) -> Tuple[List[Dict[str, Any]], float, float, List[str]]:
    if not isinstance(result, dict):
        raise SeedError("主体壳体建模结果格式无效。")
    parts = result.get("parts")
    if not isinstance(parts, list) or not parts:
        raise SeedError("主体壳体建模未返回有效部件。")
    for p in parts:
        if not isinstance(p, dict) or not isinstance(p.get("name"), str) or not p["name"] \
                or not isinstance(p.get("shape"), str):
            raise SeedError("主体壳体部件格式无效。")
    width = _finite(result.get("width"))
    front_z = _finite(result.get("front_z"))
    if width is None or width <= 0 or front_z is None:
        raise SeedError("主体壳体宽度或前端位置无效。")
    raw_warn = result.get("warnings", [])
    warnings = [str(w) for w in raw_warn if isinstance(w, str) and w.strip()] if isinstance(raw_warn, list) else []
    return copy.deepcopy(parts), float(width), float(front_z), warnings


_PLAN_WARNING_OLD = "下排俯视/仰视/内部视图仅作结构参考。"
_PLAN_WARNING_NEW = (
    "已从单张结构设计稿分离所需视图格：三立面用于主轮廓重建，"
    "其余俯视/仰视/拆盖及纵/横剖面与右视图用于轮位、壳体细节、内部结构和一致性的可动补充重建与核对。"
)


def _has_plans(views: Any) -> bool:
    return bool(getattr(views, "plans", None))


def _rewrite_plan_warnings(views: Any) -> None:
    warns = getattr(views, "warnings", None)
    if not isinstance(warns, list):
        return
    for i, w in enumerate(warns):
        if isinstance(w, str) and _PLAN_WARNING_OLD in w:
            warns[i] = w.replace(_PLAN_WARNING_OLD, _PLAN_WARNING_NEW)


def _load_plan_callable(module_name: str, func_name: str, label: str) -> Callable[..., Any]:
    try:
        mod = __import__(module_name)
    except Exception as exc:
        raise SeedError(f"{label}模块尚未就绪，无法完成结构设计稿重建。") from exc
    fn = getattr(mod, func_name, None)
    if not callable(fn):
        raise SeedError(f"{label}模块不可用，无法完成结构设计稿重建。")
    return fn


def _call_plan(fn: Callable[..., Any], label: str, *args: Any) -> Tuple[Any, List[str]]:
    try:
        result = fn(*args)
    except SeedError:
        raise
    except Exception as exc:
        msg = getattr(exc, "message", None)
        if isinstance(msg, str) and msg.strip():
            raise SeedError(msg) from exc
        raise SeedError(f"{label}失败，无法完成结构设计稿重建。") from exc
    if not isinstance(result, tuple) or len(result) != 2:
        raise SeedError(f"{label}返回格式无效，应为 (结果, 警告) 二元组。")
    payload, raw_warnings = result
    if not isinstance(raw_warnings, (list, tuple)):
        raise SeedError(f"{label}警告列表格式无效。")
    clean_warnings = [str(w) for w in raw_warnings if isinstance(w, str) and w.strip()]
    return payload, clean_warnings


def _validate_plan_obs(payload: Any, label: str) -> Any:
    if not isinstance(payload, (list, tuple)):
        raise SeedError(f"{label}观测结果格式无效。")
    return payload


def _validate_plan_parts(payload: Any, label: str) -> List[Dict[str, Any]]:
    if not isinstance(payload, list) or not payload:
        raise SeedError(f"{label}未返回有效部件。")
    for p in payload:
        if not isinstance(p, dict) or not isinstance(p.get("name"), str) or not p["name"] \
                or not isinstance(p.get("shape"), str):
            raise SeedError(f"{label}部件格式无效。")
    return payload


WARNING_LIMIT = 48
_WARNING_PREFIX = "【警告】"
_CORE_WARNING_TAGS = ("【假设】", "【观测】", "测量")


def _bound_warnings(warnings: Sequence[Any], limit: int = WARNING_LIMIT) -> List[str]:
    """Deduplicate in order, put warnings first, and keep core notes in budget."""
    clean: List[str] = []
    seen = set()
    for w in warnings:
        s = "".join(ch for ch in str(w) if ch >= " " and ch != "\x7f")[:500]
        if s and s not in seen:
            seen.add(s)
            clean.append(s)
    tagged = [w for w in clean if w.startswith(_WARNING_PREFIX)]
    others = [w for w in clean if not w.startswith(_WARNING_PREFIX)]
    if len(tagged) >= limit:
        return tagged[:limit]
    room = limit - len(tagged)
    if len(others) <= room:
        return tagged + others

    def _core_note(text: str) -> bool:
        return any(tag in text for tag in _CORE_WARNING_TAGS)

    keep = list(range(len(others)))
    removable = sorted(
        (i for i in keep if not _core_note(others[i])),
        key=lambda i: (len(others[i]), i),
        reverse=True,
    )
    drop = set(removable[:len(others) - room])
    keep = [i for i in keep if i not in drop]
    if len(keep) > room:
        remaining = sorted(keep, key=lambda i: (len(others[i]), i), reverse=True)
        drop_extra = set(remaining[:len(keep) - room])
        keep = [i for i in keep if i not in drop_extra]
    return tagged + [others[i] for i in keep]


def build_seed_spec(views: Any, observations: Any, height_m: float,
                    shell_builder: Optional[Callable[..., Dict[str, Any]]] = None) -> Dict[str, Any]:
    """Build a wheeled-brush ModelSpec seed from three views and raw observations."""
    h = _finite(height_m)
    if h is None or not (0.05 <= h <= 5.0):
        raise SeedError("重建高度需在 0.05-5 米之间。")
    height_m = float(h)
    try:
        for key in VIEW_KEYS:
            views[key]
    except Exception as exc:
        raise SeedError("三视图输入不完整，需要正面、左侧、背面三张视图。") from exc
    warnings: List[str] = []
    has_plans = _has_plans(views)
    if has_plans:
        _rewrite_plan_warnings(views)
        augment_wheels = _load_plan_callable("plan_wheels", "augment_wheels", "轮位增强")
        observations, wheel_warnings = _call_plan(
            augment_wheels, "轮位增强", views, observations)
        observations = _validate_plan_obs(observations, "轮位增强")
        warnings.extend(wheel_warnings)
    raw_obs = _extract_raw(observations)
    wheels = _left_wheels(views, observations, height_m, warnings)
    width = _overall_width(views, height_m, warnings)
    brushes = _brush_candidates(views, observations, height_m, warnings)
    builder = shell_builder if callable(shell_builder) else _load_shell_builder()
    try:
        shell_raw = builder(views, raw_obs, height_m)
    except SeedError:
        raise
    except Exception as exc:
        msg = getattr(exc, "message", None)
        if isinstance(msg, str) and msg.strip():
            raise SeedError(msg) from exc
        raise SeedError("主体壳体建模失败，无法从三视图生成完整模型。") from exc
    shell_parts, shell_width, front_z, shell_warnings = _validate_shell(shell_raw)
    if shell_width > width * 1.02:
        warnings.append(f"【警告】主体壳体宽度 {shell_width:.4g} m 超过正视轮廓实测总宽 {width:.4g} m，壳体可能超出三视图轮廓。")
    warnings.extend(shell_warnings)
    wheel_parts = _wheel_parts(views, wheels, width, height_m, warnings)
    brush_parts = _brush_parts(views, brushes, front_z, warnings)
    support_parts = _support_parts(shell_parts, wheel_parts, brush_parts, height_m, front_z, warnings)
    warnings.extend([
        "【观测】轮子外缘按正/背视轮廓实测总宽对齐；轮轴沿 X 轴，刷盘轴沿 Z 轴。",
        "【假设】左视图仅直接看到单侧车轮，另一侧车轮按左右对称假设镜像生成；未观测的轮距与轮毂尺寸按整车宽度及比例补足。",
        "【假设】轮毂厚度/直径、刷盘/轴盖厚度与刷毛长度按观测轮径比例补足；被遮挡的背面部件按可见观测对称补足。",
        "【假设】正面刷盘的 X/Y 与半径来自正面视图，Z 位置未直接观测，按壳体前端面加刷盘厚度确定以避免刷丝穿壳。",
        "旋向未知：仅依据三视图轮廓确定旋转轴，不推断正反转。",
    ])
    parts = shell_parts + support_parts + wheel_parts + brush_parts
    if has_plans:
        refine_shell = _load_plan_callable("plan_shell", "refine_shell", "壳体细化")
        parts, shell_detail_warnings = _call_plan(
            refine_shell, "壳体细化", views, parts, height_m)
        parts = _validate_plan_parts(parts, "壳体细化")
        warnings.extend(shell_detail_warnings)
        refine_from_plans = _load_plan_callable("plan_parts", "refine_from_plans", "内部结构细化")
        parts, plan_detail_warnings = _call_plan(
            refine_from_plans, "内部结构细化", views, parts, height_m)
        parts = _validate_plan_parts(parts, "内部结构细化")
        warnings.extend(plan_detail_warnings)
        refine_sections = _load_plan_callable("section_fit", "refine_from_sections", "剖面细化")
        parts, section_warnings = _call_plan(
            refine_sections, "剖面细化", views, parts, height_m)
        parts = _validate_plan_parts(parts, "剖面细化")
        warnings.extend(section_warnings)
    warnings = sheet_consistency.validate_sheet_evidence(
        views, warnings, has_brush_evidence=bool(brush_parts))
    if len(parts) > 120:
        raise SeedError("生成的部件数量超过 120 个上限，无法保存模型。")
    # Deduplicate and prioritize warnings within the 48-item budget.
    clean = _bound_warnings(warnings)
    fit_obs: List[Dict[str, Any]] = []
    for w in wheels:
        fit_obs.append({"view": "left", "u": round(w["u"], 3), "v": round(w["v"], 3),
                        "r": round(w["r_px"], 3), "kind": "wheel", "confidence": round(w["conf"], 3)})
    for b in brushes:
        fit_obs.append({"view": "front", "u": round(b["u"], 3), "v": round(b["v"], 3),
                        "r": round(b["r_px"], 3), "kind": "brush", "confidence": round(b["conf"], 3)})
    return {"spec": {"parts": parts}, "warnings": clean[:48], "fit_observations": fit_obs}
