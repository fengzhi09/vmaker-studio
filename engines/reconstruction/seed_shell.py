"""Static shell reconstruction from three orthographic views.

The module builds only the static body shell and measurable surface details
(panels, lights, top protrusions). Rotating parts (wheels, brushes) are the
responsibility of the assembly layer: their observations are removed from the
masks with an explicit clearance margin, and the side profile keeps wheel-well
gaps instead of cloning rotors as static geometry.

Coordinates follow the project three-view convention: +Y up, y=0 at wheel
bottom, front camera looks from +Z, left camera from -X (image right = +Z),
back camera from -Z (image right = -X), metric units. The side profile is
emitted as a metric extrude rotated [0, 90, 0], so local (u, v, w) maps to
world (w, v, -u); u is therefore -world_z.
"""
from __future__ import annotations

import math
from typing import Any, Dict, List, Optional, Sequence, Tuple

import cv2
import numpy as np
from scipy import ndimage

from recon_common import ReconError

VIEW_KEYS = ("front", "left", "back")
ROTOR_KINDS = ("wheel", "brush")
MAX_PROFILE_POINTS = 46  # strictly below the 48-point schema limit
MIN_PART_SIZE = 0.012
BEVEL_FRAC = 0.008
CLEAR_FRAC = 0.012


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


def _rgb_to_lab(rgb: np.ndarray) -> np.ndarray:
    arr = np.asarray(rgb, dtype=np.float32) / 255.0
    if arr.ndim == 1:
        arr = arr.reshape(1, 1, 3)
    elif arr.ndim == 2:
        arr = arr.reshape(-1, 1, 3)
    else:
        arr = arr.reshape(-1, 1, 3)
    return cv2.cvtColor(arr, cv2.COLOR_RGB2LAB).reshape(-1, 3)


def _median_rgb(rgb: np.ndarray, mask: np.ndarray, fallback: Sequence[int] = (128, 128, 128)) -> Tuple[float, float, float]:
    if mask is None or not bool(np.any(mask)):
        return (float(fallback[0]), float(fallback[1]), float(fallback[2]))
    px = rgb[mask]
    if px.size == 0:
        return (float(fallback[0]), float(fallback[1]), float(fallback[2]))
    med = np.median(px.reshape(-1, 3), axis=0)
    return (float(med[0]), float(med[1]), float(med[2]))


def _validate(views: Any, observations: Any, height_m: Any) -> Tuple[Dict[str, Any], List[Dict[str, Any]], float]:
    try:
        h = float(height_m)
    except (TypeError, ValueError):
        raise ReconError("目标高度必须为正数。") from None
    if not math.isfinite(h) or h < 0.05 or h > 25.0:
        raise ReconError("目标高度需为 0.05 到 25 米之间的有限正数。")
    chosen: Dict[str, Any] = {}
    for key in VIEW_KEYS:
        try:
            view = views[key]
        except (KeyError, IndexError, TypeError):
            raise ReconError(f"缺少{key}视图，无法重建静态壳体。") from None
        if view is None:
            raise ReconError(f"缺少{key}视图，无法重建静态壳体。")
        rgb = np.asarray(getattr(view, "rgb", None))
        mask = np.asarray(getattr(view, "mask", None))
        if rgb.ndim != 3 or rgb.shape[2] < 3 or mask.ndim != 2 or mask.shape != rgb.shape[:2]:
            raise ReconError(f"{key}视图图像或掩码无效。")
        hh, ww = mask.shape
        if hh < 16 or ww < 16 or int(mask.sum()) < 64:
            raise ReconError(f"{key}视图主体过小或为空，无法重建。")
        try:
            height_px = float(view.height)
            cx = float(view.cx)
            bottom = float(view.bottom)
            x0, y0, x1, y1 = int(view.x0), int(view.y0), int(view.x1), int(view.y1)
        except (TypeError, ValueError, AttributeError):
            raise ReconError(f"{key}视图元数据不完整。") from None
        if not (math.isfinite(height_px) and math.isfinite(cx) and math.isfinite(bottom)) or height_px < 8.0:
            raise ReconError(f"{key}视图主体高度无效。")
        if x1 <= x0 or y1 <= y0 or x1 >= ww or y1 >= hh:
            raise ReconError(f"{key}视图主体边界无效。")
        chosen[key] = view
    if not isinstance(observations, (list, tuple)):
        raise ReconError("轮/刷观测必须为列表。")
    cleaned: List[Dict[str, Any]] = []
    for item in observations:
        if not isinstance(item, dict):
            continue
        view_key = item.get("view")
        kind = item.get("kind")
        if view_key not in chosen or kind not in ROTOR_KINDS:
            continue
        try:
            u = float(item.get("u"))
            v = float(item.get("v"))
            r = float(item.get("r"))
        except (TypeError, ValueError):
            continue
        if not (math.isfinite(u) and math.isfinite(v) and math.isfinite(r)) or r <= 0.0:
            continue
        view = chosen[view_key]
        if r > float(max(view.mask.shape)) or u < -r or v < -r or u > view.mask.shape[1] + r or v > view.mask.shape[0] + r:
            continue
        cleaned.append({"view": view_key, "kind": str(kind), "u": u, "v": v, "r": r})
    return chosen, cleaned, h


def _scale(view: Any, height_m: float) -> float:
    return height_m / float(view.height)


def _obs_for(obs: List[Dict[str, Any]], key: str) -> List[Dict[str, Any]]:
    return [o for o in obs if o["view"] == key]


def _rotor_mask(view: Any, obs: List[Dict[str, Any]], grow_px: float) -> np.ndarray:
    h, w = view.mask.shape
    out = np.zeros((h, w), dtype=bool)
    for o in obs:
        rad = float(o["r"]) + float(grow_px)
        if rad <= 0.0:
            continue
        x0 = max(0, int(math.floor(float(o["u"]) - rad)))
        x1 = min(w, int(math.ceil(float(o["u"]) + rad)) + 1)
        y0 = max(0, int(math.floor(float(o["v"]) - rad)))
        y1 = min(h, int(math.ceil(float(o["v"]) + rad)) + 1)
        if x1 <= x0 or y1 <= y0:
            continue
        yy, xx = np.ogrid[y0:y1, x0:x1]
        disk = (xx - float(o["u"])) ** 2 + (yy - float(o["v"])) ** 2 <= rad * rad
        out[y0:y1, x0:x1] |= disk
    return out


def _static_mask(view: Any, obs: List[Dict[str, Any]], grow_px: float) -> np.ndarray:
    base = np.asarray(view.mask, dtype=bool).copy()
    if obs:
        base &= ~_rotor_mask(view, obs, grow_px)
    return base


def _largest_component(mask: np.ndarray, min_area: int = 1, fill: bool = True) -> Optional[np.ndarray]:
    if mask is None or not bool(np.any(mask)):
        return None
    n, labels, stats, _ = cv2.connectedComponentsWithStats(mask.astype(np.uint8), connectivity=8)
    if n <= 1:
        return None
    areas = stats[1:, cv2.CC_STAT_AREA]
    order = np.argsort(-areas) + 1
    if int(stats[order[0], cv2.CC_STAT_AREA]) < min_area:
        return None
    keep = labels == int(order[0])
    if fill:
        keep = ndimage.binary_fill_holes(keep)
    return keep


def _open(mask: np.ndarray, k: int) -> np.ndarray:
    if k <= 1:
        return mask.astype(np.uint8)
    ker = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (int(k), int(k)))
    return cv2.morphologyEx(mask.astype(np.uint8), cv2.MORPH_OPEN, ker)


def _close(mask: np.ndarray, k: int) -> np.ndarray:
    if k <= 1:
        return mask.astype(np.uint8)
    ker = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (int(k), int(k)))
    return cv2.morphologyEx(mask.astype(np.uint8), cv2.MORPH_CLOSE, ker)


def _row_span(mask: np.ndarray, row: int) -> Tuple[float, float]:
    xs = np.nonzero(mask[row])[0]
    if xs.size == 0:
        return (0.0, 0.0)
    return (float(xs.min()), float(xs.max()))


def _band_width_center(view: Any, mask: np.ndarray, height_m: float,
                       band: Tuple[float, float], lateral_clip: Optional[float] = None
                       ) -> Optional[Tuple[float, float, int]]:
    """Median row width/center (meters) inside a normalized y-up band."""
    s = _scale(view, height_m)
    lo, hi = band
    h, w = mask.shape
    y_lo = max(0, int(math.floor(view.bottom - hi * view.height)))
    y_hi = min(h - 1, int(math.ceil(view.bottom - lo * view.height)))
    rows: List[Tuple[float, float]] = []
    half_clip = None if lateral_clip is None else lateral_clip / s
    for y in range(y_lo, y_hi + 1):
        xs = np.nonzero(mask[y])[0]
        if xs.size == 0:
            continue
        x0, x1 = float(xs.min()), float(xs.max())
        if half_clip is not None:
            x0 = max(x0, view.cx - half_clip)
            x1 = min(x1, view.cx + half_clip)
            if x1 <= x0:
                continue
        width = (x1 - x0) * s
        center = ((x0 + x1) / 2.0 - view.cx) * s
        if view.key == "back":
            center = -center
        rows.append((width, center))
    if len(rows) < 2:
        return None
    widths = np.asarray([r[0] for r in rows], dtype=float)
    maxw = float(widths.max())
    if maxw <= 0.0:
        return None
    keep = widths >= 0.60 * maxw
    if int(keep.sum()) < 2:
        keep = np.ones(len(rows), dtype=bool)
    chosen = [r for r, k in zip(rows, keep) if k]
    med_w = float(np.median([r[0] for r in chosen]))
    med_c = float(np.median([r[1] for r in chosen]))
    return med_w, med_c, len(chosen)


def _measure_width_top(front: Any, left: Any, back: Any, front_clean: np.ndarray,
                       back_clean: np.ndarray, obs: List[Dict[str, Any]],
                       height_m: float, warnings: List[str]
                       ) -> Tuple[float, float, Optional[Dict[str, float]]]:
    # Upper stable width: start above every rotor's vertical span.
    rotor_top = 0.0
    for key, view in (("front", front), ("left", left), ("back", back)):
        for o in _obs_for(obs, key):
            top = (float(view.bottom) - (float(o["v"]) - float(o["r"]))) / float(view.height)
            rotor_top = max(rotor_top, min(1.0, top))
    y_lo = max(0.55, min(0.80, rotor_top + 0.02))
    band = (y_lo, 0.94)
    f_res = _band_width_center(front, front_clean, height_m, band)
    b_res = _band_width_center(back, back_clean, height_m, band)
    if f_res is None and b_res is None:
        raise ReconError("无法从正面/背面视图确定稳定的主体宽度。")
    widths, centers = [], []
    if f_res is not None:
        widths.append(f_res[0])
        centers.append(f_res[1])
    if b_res is not None:
        widths.append(b_res[0])
        centers.append(b_res[1])
    if len(widths) == 2 and abs(widths[0] - widths[1]) > 0.09 * height_m:
        warnings.append(
            f"观测：正面与背面稳定宽度相差 {abs(widths[0] - widths[1]):.3f} 米，已取平均并需人工复核。"
        )
    width_m = float(np.mean(widths))
    center_x = float(np.mean(centers))
    if not math.isfinite(width_m) or width_m < 0.04 * height_m or width_m > 8.0 * height_m:
        raise ReconError("正面/背面主体宽度超出合理范围，无法重建壳体。")
    warnings.append(
        f"观测：正/背面上部稳定宽度约 {width_m:.3f} 米，用于壳体横向宽度；背面不可见细节按对称假设补足。"
    )

    # Top protrusion: narrow rows above the first full-width row.
    top_check = _detect_top_protrusion(front, back, front_clean, back_clean, height_m, width_m, warnings)
    return width_m, center_x, top_check


def _detect_top_protrusion(front: Any, back: Any, front_clean: np.ndarray,
                           back_clean: np.ndarray, height_m: float, width_m: float,
                           warnings: List[str]) -> Optional[Dict[str, float]]:
    views = (front, back)
    masks = (front_clean, back_clean)
    min_split = 0.0
    for view, mask in zip(views, masks):
        s = _scale(view, height_m)
        y_top = int(view.y0)
        y_bot = int(view.y1)
        split_px = None
        for y in range(y_top, min(mask.shape[0], y_bot + 1)):
            x0, x1 = _row_span(mask, y)
            if x1 <= x0:
                continue
            if (x1 - x0) * s >= 0.72 * width_m:
                split_px = y
                break
        if split_px is None:
            return None
        t_split = (float(view.bottom) - float(split_px)) / float(view.height)
        min_split = max(min_split, min(0.999, t_split))
    protrusion_h = (1.0 - min_split) * height_m
    if protrusion_h < max(0.012, 0.018 * height_m) or protrusion_h > 0.25 * height_m:
        return None
    # Measure the narrow band's width and center from both views.
    rows_w: List[float] = []
    rows_c: List[float] = []
    for view, mask in zip(views, masks):
        s = _scale(view, height_m)
        y_top = int(view.y0)
        y_split = int(round(view.bottom - min_split * view.height))
        for y in range(y_top, max(y_top, min(y_split, int(view.y1)))):
            x0, x1 = _row_span(mask, y)
            if x1 <= x0:
                continue
            w_m = (x1 - x0) * s
            if w_m <= 0.0 or w_m > 0.88 * width_m:
                continue
            c_m = ((x0 + x1) / 2.0 - view.cx) * s
            if view.key == "back":
                c_m = -c_m
            rows_w.append(w_m)
            rows_c.append(c_m)
    if len(rows_w) < 2:
        return None
    band_w = float(np.median(rows_w))
    band_c = float(np.median(rows_c))
    if band_w < MIN_PART_SIZE or band_w >= 0.88 * width_m:
        return None
    warnings.append(
        f"观测：顶面上部窄区宽约 {band_w:.3f} 米、高约 {protrusion_h:.3f} 米，按独立顶部突出建模。"
    )
    return {
        "split_m": float(min_split * height_m),
        "width": float(band_w),
        "center_x": float(band_c),
        "height": float(protrusion_h),
    }


def _sample_layers(view: Any, static_mask: np.ndarray, height_m: float
                   ) -> Tuple[np.ndarray, np.ndarray, Tuple[float, float, float], Tuple[float, float, float], bool]:
    ys, xs = np.nonzero(static_mask)
    rgb = view.rgb
    yn = (float(view.bottom) - ys.astype(np.float32)) / float(view.height)
    up = (yn >= 0.55) & (yn <= 0.90)
    if int(up.sum()) < 24:
        up = (yn >= 0.40) & (yn <= 0.96)
    low = (yn >= 0.07) & (yn <= 0.24)
    if int(low.sum()) < 24:
        low = (yn >= 0.03) & (yn <= 0.32)
    if int(up.sum()) < 8 or int(low.sum()) < 8:
        med = np.median(rgb[static_mask].reshape(-1, 3), axis=0)
        col = (float(med[0]), float(med[1]), float(med[2]))
        lab = _rgb_to_lab(np.asarray(col, dtype=np.float32))[0]
        return lab, lab, col, col, False
    shell_rgb = np.median(rgb[ys[up], xs[up]], axis=0)
    base_rgb = np.median(rgb[ys[low], xs[low]], axis=0)
    shell_lab = _rgb_to_lab(shell_rgb.astype(np.float32))[0]
    base_lab = _rgb_to_lab(base_rgb.astype(np.float32))[0]
    distinct = float(np.linalg.norm(shell_lab - base_lab)) > 18.0
    return shell_lab, base_lab, shell_rgb, base_rgb, bool(distinct)


def _build_body_mask(view: Any, static_mask: np.ndarray, height_m: float,
                     top_split_m: Optional[float], warnings: List[str]
                     ) -> Tuple[np.ndarray, np.ndarray, np.ndarray, bool]:
    shell_lab, base_lab, _srgb, _brgb, base_distinct = _sample_layers(view, static_mask, height_m)
    ys, xs = np.nonzero(static_mask)
    lab = _rgb_to_lab(view.rgb[ys, xs])
    ds = np.linalg.norm(lab - shell_lab, axis=1)
    db = np.linalg.norm(lab - base_lab, axis=1)
    chroma = np.linalg.norm(lab[:, 1:], axis=1)
    cb = float(np.linalg.norm(base_lab[1:]))
    sel = ds < 28.0
    if base_distinct:
        chroma_ok = (chroma > 0.50 * cb) if cb >= 7.0 else np.ones_like(chroma, dtype=bool)
        sel = sel | ((ds - db) > 4.0) & (db < 28.0) & chroma_ok
    body = np.zeros(view.mask.shape, dtype=np.uint8)
    body[ys[sel], xs[sel]] = 1
    k = max(3, min(7, int(round(0.022 * float(view.height))) | 1))
    opened = _open(body, k)
    main = _largest_component(opened > 0, min_area=max(48, int(0.03 * int(static_mask.sum()))), fill=True)
    static_area = max(1, int(static_mask.sum()))
    if main is None or int(main.sum()) < 0.55 * static_area:
        fallback = _open(static_mask.astype(np.uint8), k)
        main = _largest_component(fallback > 0, min_area=32, fill=True)
        if main is None:
            raise ReconError("左侧视图无法提取有效壳体区域。")
        body_mask = main
        warnings.append("假设：侧面色层不足以稳定分离，主壳体按去轮/刷后的整体剪影提取。")
    else:
        body_mask = main
        warnings.append("观测：侧面按图像主色（上壳色与底盘色）分离壳体，轮/刷观测圆盘已从剪影排除。")
    if top_split_m is not None:
        s = _scale(view, height_m)
        y_cut = float(view.bottom) - (top_split_m + 0.002 * height_m) / s
        hh = body_mask.shape[0]
        y_cut_i = max(0, min(hh, int(math.ceil(y_cut))))
        body_mask[:y_cut_i, :] = False
        body_mask = _largest_component(body_mask, min_area=32, fill=True)
        if body_mask is None:
            raise ReconError("剔除顶部突出后主体壳体为空。")
    return body_mask, shell_lab, base_lab, bool(base_distinct)


def _split_layers(view: Any, body: np.ndarray, shell_lab: np.ndarray, base_lab: np.ndarray,
                  base_distinct: bool, height_m: float, warnings: List[str]
                  ) -> List[Tuple[str, np.ndarray, Tuple[float, float, float]]]:
    body_area = int(body.sum())
    if not base_distinct or body_area <= 0:
        col = _median_rgb(view.rgb, body)
        return [("shell_body", body, col)]
    ys, xs = np.nonzero(body)
    lab = _rgb_to_lab(view.rgb[ys, xs])
    ds = np.linalg.norm(lab - shell_lab, axis=1)
    db = np.linalg.norm(lab - base_lab, axis=1)
    chroma = np.linalg.norm(lab[:, 1:], axis=1)
    cb = float(np.linalg.norm(base_lab[1:]))
    if cb >= 7.0:
        sel = ((ds - db) > 3.0) & (db < 30.0) & (chroma > 0.45 * cb)
    else:
        sel = ((ds - db) > 3.0) & (db < 24.0)
    base = np.zeros(body.shape, dtype=np.uint8)
    base[ys[sel], xs[sel]] = 1
    base = _close(base, 3)
    n, labels, stats, _ = cv2.connectedComponentsWithStats(base, connectivity=8)
    keep = np.zeros(body.shape, dtype=bool)
    for i in range(1, n):
        if int(stats[i, cv2.CC_STAT_AREA]) >= max(24, int(0.012 * body_area)):
            keep |= labels == i
    keep &= body
    base_frac = float(keep.sum()) / float(body_area)
    if base_frac < 0.03 or base_frac > 0.55:
        col = _median_rgb(view.rgb, body)
        return [("shell_body", body, col)]
    base_mean_y = float(np.mean((float(view.bottom) - np.nonzero(keep)[0]) / float(view.height)))
    body_mean_y = float(np.mean((float(view.bottom) - ys) / float(view.height)))
    if base_mean_y > body_mean_y - 0.03:
        col = _median_rgb(view.rgb, body)
        return [("shell_body", body, col)]
    shell = (body & ~keep).astype(np.uint8)
    n2, labels2, stats2, _ = cv2.connectedComponentsWithStats(shell, connectivity=8)
    clean_shell = np.zeros(body.shape, dtype=bool)
    for i in range(1, n2):
        if int(stats2[i, cv2.CC_STAT_AREA]) >= max(24, int(0.02 * body_area)):
            clean_shell |= labels2 == i
    keep = _close(keep.astype(np.uint8), 3).astype(bool) & body
    if int(clean_shell.sum()) < 0.08 * body_area or int(keep.sum()) < 0.08 * body_area:
        col = _median_rgb(view.rgb, body)
        return [("shell_body", body, col)]
    shell_rgb = _median_rgb(view.rgb, clean_shell)
    base_rgb = _median_rgb(view.rgb, keep)
    warnings.append("观测：侧面按大色块分出上壳与底盘/饰层；被遮挡内部与另一侧按对称假设补足。")
    return [("upper_shell", clean_shell, shell_rgb), ("chassis_base", keep, base_rgb)]


def _mask_to_profile(mask: np.ndarray, view: Any, height_m: float,
                     max_pts: int = MAX_PROFILE_POINTS,
                     inset_px: float = 0.0) -> List[List[float]]:
    arr = (mask.astype(np.uint8) * 255)
    sigma = max(0.8, 0.006 * float(view.height))
    blur = cv2.GaussianBlur(arr, (0, 0), sigma)
    smooth = blur > 127
    smooth = ndimage.binary_fill_holes(smooth) if bool(smooth.any()) else smooth
    comp = _largest_component(smooth, min_area=12, fill=True)
    if comp is None:
        raise ReconError("壳体轮廓为空，无法生成拉伸截面。")
    if inset_px > 0.25:
        # Inset the profile by the bevel allowance so the rendered bevel expands
        # back to the measured silhouette instead of growing past it.
        dist = cv2.distanceTransform(comp.astype(np.uint8), cv2.DIST_L2, 5)
        inner = _largest_component(dist > float(inset_px), min_area=12, fill=True)
        if inner is not None and int(inner.sum()) >= 0.35 * int(comp.sum()):
            comp = inner
    contours, _ = cv2.findContours(comp.astype(np.uint8) * 255, cv2.RETR_EXTERNAL,
                                   cv2.CHAIN_APPROX_NONE)
    contours = [c for c in contours if c.shape[0] >= 3]
    if not contours:
        raise ReconError("壳体轮廓退化，无法生成拉伸截面。")
    contour = max(contours, key=cv2.contourArea)
    if cv2.contourArea(contour) < 16.0:
        raise ReconError("壳体轮廓面积过小，无法生成拉伸截面。")
    eps_px = max(0.6, 0.0015 * float(view.height))
    approx = cv2.approxPolyDP(contour, eps_px, True)
    guard = 0
    while len(approx) > max_pts and guard < 24:
        eps_px *= 1.22
        approx = cv2.approxPolyDP(contour, eps_px, True)
        guard += 1
    if len(approx) > max_pts:
        raise ReconError("壳体轮廓过于复杂，无法压缩到部件点数上限。")
    if len(approx) < 3:
        raise ReconError("壳体轮廓点数过少，无法生成拉伸截面。")
    s = _scale(view, height_m)
    pts: List[List[float]] = []
    for item in approx.reshape(-1, 2):
        px, py = float(item[0]), float(item[1])
        z_m = (px - float(view.cx)) * s
        y_m = (float(view.bottom) - py) * s
        u = -z_m
        v = y_m
        if not (math.isfinite(u) and math.isfinite(v)):
            raise ReconError("壳体轮廓包含非有限坐标。")
        if abs(u) > 29.5 or abs(v) > 29.5:
            raise ReconError("模型尺寸超出部件坐标上限，请缩小目标高度。")
        if pts and abs(pts[-1][0] - u) < 1e-7 and abs(pts[-1][1] - v) < 1e-7:
            continue
        pts.append([round(float(u), 6), round(float(v), 6)])
    if len(pts) > 1 and abs(pts[0][0] - pts[-1][0]) < 1e-7 and abs(pts[0][1] - pts[-1][1]) < 1e-7:
        pts.pop()
    if len(pts) < 3 or len(pts) >= 48:
        raise ReconError("壳体轮廓点数不符合部件约束。")
    return pts


def _clamp_size(value: float, label: str) -> float:
    if not math.isfinite(value):
        raise ReconError(f"{label}尺寸无效。")
    if value > 30.0:
        raise ReconError(f"{label}尺寸超出 30 米上限。")
    return round(max(MIN_PART_SIZE, float(value)), 5)


def _clamp_pos(value: float, label: str) -> float:
    if not math.isfinite(value) or abs(value) > 29.5:
        raise ReconError(f"{label}位置超出部件坐标范围。")
    return round(float(value), 5)


def _shell_extrude_part(name: str, profile: List[List[float]], width_m: float,
                        center_x: float, rgb: Sequence[float], bevel: float,
                        roughness: float = 0.55, metalness: float = 0.06) -> Dict[str, Any]:
    if len(profile) < 3 or len(profile) >= 48:
        raise ReconError("拉伸轮廓点数需小于 48。")
    for p in profile:
        if not (math.isfinite(p[0]) and math.isfinite(p[1])) or abs(p[0]) > 29.5 or abs(p[1]) > 29.5:
            raise ReconError("拉伸轮廓坐标超出部件范围。")
    return {
        "name": name,
        "group": "shell",
        "shape": "extrude",
        "color": _hex(rgb),
        "position": [_clamp_pos(center_x, "壳体"), 0.0, 0.0],
        "size": [1.0, 1.0, _clamp_size(width_m, "壳体宽度")],
        "rotation": [0.0, 90.0, 0.0],
        "bevel": round(max(0.0, min(0.5, float(bevel))), 5),
        "roughness": round(float(roughness), 3),
        "metalness": round(float(metalness), 3),
        "profile": profile,
    }


def _profile_front_z(profile: List[List[float]]) -> float:
    return max(-float(p[0]) for p in profile)


def _front_panel_parts(view: Any, front_mask: np.ndarray, width_m: float, center_x: float,
                       height_m: float, top_split_m: Optional[float], front_z: float,
                       bevel_m: float, warnings: List[str]) -> List[Dict[str, Any]]:
    s = _scale(view, height_m)
    hh, ww = view.mask.shape
    yy, xx = np.mgrid[0:hh, 0:ww]
    x_m = (xx.astype(np.float32) - float(view.cx)) * s
    y_m = (float(view.bottom) - yy.astype(np.float32)) * s
    y_cap = (top_split_m - 0.004 * height_m) if top_split_m is not None else height_m
    face = front_mask & (np.abs(x_m - center_x) <= width_m * 0.52) & (y_m <= y_cap) & (y_m >= 0.0)
    face_area = int(face.sum())
    if face_area < 160:
        return []
    hi = (top_split_m - 0.006 * height_m) if top_split_m is not None else 0.94 * height_m
    lo = max(0.45 * height_m, hi - 0.10 * height_m)
    band = face & (y_m >= lo) & (y_m <= hi) & (np.abs(x_m - center_x) <= width_m * 0.30)
    if int(band.sum()) < 24:
        band = face & (y_m >= 0.72 * height_m) & (y_m <= hi)
    if int(band.sum()) < 12:
        return []
    shell_rgb = _median_rgb(view.rgb, band)
    shell_lab = _rgb_to_lab(np.asarray(shell_rgb, dtype=np.float32))[0]
    low_band = face & (y_m >= 0.04 * height_m) & (y_m <= 0.22 * height_m) & (np.abs(x_m - center_x) <= width_m * 0.40)
    base_distinct = False
    base_lab = shell_lab
    if int(low_band.sum()) >= 24:
        base_rgb = _median_rgb(view.rgb, low_band)
        base_lab = _rgb_to_lab(np.asarray(base_rgb, dtype=np.float32))[0]
        base_distinct = float(np.linalg.norm(base_lab - shell_lab)) > 18.0

    ys, xs = np.nonzero(face)
    lab = _rgb_to_lab(view.rgb[ys, xs])
    ds = np.linalg.norm(lab - shell_lab, axis=1)
    cand = ds > 5.0
    if base_distinct:
        db = np.linalg.norm(lab - base_lab, axis=1)
        chroma = np.linalg.norm(lab[:, 1:], axis=1)
        cb = float(np.linalg.norm(base_lab[1:]))
        if cb >= 7.0:
            is_base = ((ds - db) > 3.0) & (db < 30.0) & (chroma > 0.45 * cb)
        else:
            is_base = ((ds - db) > 3.0) & (db < 24.0)
        cand &= ~is_base
    cmask = np.zeros((hh, ww), dtype=np.uint8)
    cmask[ys[cand], xs[cand]] = 1
    ck = max(3, min(7, int(round(0.022 * float(view.height))) | 1))
    cmask = _close(cmask, 3)
    cmask = _open(cmask, 3)
    cmask = ndimage.binary_fill_holes(cmask > 0).astype(np.uint8)
    erode_k = max(3, int(round(0.045 * float(view.height))) | 1)
    eroded = _open(face.astype(np.uint8), erode_k) > 0
    n, labels, stats, _ = cv2.connectedComponentsWithStats(cmask, connectivity=8)
    best = None
    for i in range(1, n):
        x0 = int(stats[i, cv2.CC_STAT_LEFT])
        y0 = int(stats[i, cv2.CC_STAT_TOP])
        bw = int(stats[i, cv2.CC_STAT_WIDTH])
        bh = int(stats[i, cv2.CC_STAT_HEIGHT])
        area = int(stats[i, cv2.CC_STAT_AREA])
        if area < max(64, int(0.022 * face_area)) or bw <= 0 or bh <= 0:
            continue
        if bw * s < 0.12 * width_m or bh * s < 0.035 * height_m:
            continue
        fill = area / float(bw * bh)
        if fill < 0.60:
            continue
        comp = labels == i
        interior = float((comp & eroded).sum()) / float(area)
        if interior < 0.72:
            continue
        rgb_med = _median_rgb(view.rgb, comp)
        lab_med = _rgb_to_lab(np.asarray(rgb_med, dtype=np.float32))[0]
        if float(np.linalg.norm(lab_med - shell_lab)) < 4.5:
            continue
        if base_distinct and float(np.linalg.norm(lab_med - base_lab)) < 8.0:
            continue
        if best is None or area > best[0]:
            best = (area, x0, y0, bw, bh, rgb_med, comp)
    if best is None:
        return []
    _area, px0, py0, pbw, pbh, panel_rgb, panel_comp = best
    panel_w = float(pbw) * s
    panel_h = float(pbh) * s
    panel_cx = ((px0 + pbw / 2.0) - float(view.cx)) * s
    panel_top = (float(view.bottom) - float(py0)) * s
    panel_bot = (float(view.bottom) - float(py0 + pbh)) * s
    panel_cy = (panel_top + panel_bot) / 2.0
    thickness = max(MIN_PART_SIZE, min(0.06, 0.022 * height_m))
    panel_front = front_z + 0.002 * height_m
    panel_cz = panel_front - thickness / 2.0
    panel_part = {
        "name": "front_panel",
        "group": "shell",
        "shape": "rounded_box",
        "color": _hex(panel_rgb),
        "position": [_clamp_pos(panel_cx, "面板"), _clamp_pos(panel_cy, "面板"),
                     _clamp_pos(panel_cz, "面板")],
        "size": [_clamp_size(panel_w, "面板"), _clamp_size(panel_h, "面板"),
                 _clamp_size(thickness, "面板")],
        "rotation": [0.0, 0.0, 0.0],
        "bevel": round(max(0.0, min(0.5, min(0.012 * height_m, thickness * 0.4))), 5),
        "roughness": 0.42,
        "metalness": 0.05,
    }
    warnings.append(
        f"观测：正面检出大色块面板（约 {panel_w:.3f}×{panel_h:.3f} 米），按薄面板贴合前端。"
    )
    parts = [panel_part]
    # Lights or round markers inside the panel bounding box.
    panel_lab = _rgb_to_lab(np.asarray(panel_rgb, dtype=np.float32))[0]
    pys, pxs = np.nonzero(panel_comp)
    plab = _rgb_to_lab(view.rgb[pys, pxs])
    ld = np.linalg.norm(plab - panel_lab, axis=1)
    lmask = np.zeros((hh, ww), dtype=np.uint8)
    sel = ld > 16.0
    lmask[pys[sel], pxs[sel]] = 1
    lmask = _close(lmask, 3)
    ln, llab, lstats, _ = cv2.connectedComponentsWithStats(lmask, connectivity=8)
    lights: List[Dict[str, Any]] = []
    panel_area = max(1, len(pys))
    for i in range(1, ln):
        lx = int(lstats[i, cv2.CC_STAT_LEFT])
        ly = int(lstats[i, cv2.CC_STAT_TOP])
        lw = int(lstats[i, cv2.CC_STAT_WIDTH])
        lh = int(lstats[i, cv2.CC_STAT_HEIGHT])
        la = int(lstats[i, cv2.CC_STAT_AREA])
        if la < max(10, int(0.0015 * panel_area)) or la > 0.12 * panel_area:
            continue
        if lw <= 0 or lh <= 0 or max(lw, lh) / float(min(lw, lh)) > 1.7:
            continue
        if lx <= px0 or ly <= py0 or lx + lw >= px0 + pbw or ly + lh >= py0 + pbh:
            continue
        if la / float(lw * lh) < 0.58:
            continue
        blob = llab[ly:ly + lh, lx:lx + lw] == i
        cnts, _ = cv2.findContours(blob.astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        if not cnts:
            continue
        c = max(cnts, key=cv2.contourArea)
        per = cv2.arcLength(c, True)
        if per <= 1e-3 or 4.0 * math.pi * cv2.contourArea(c) / (per * per) < 0.50:
            continue
        blob_rgb = _median_rgb(view.rgb[ly:ly + lh, lx:lx + lw], blob)
        blob_lab = _rgb_to_lab(np.asarray(blob_rgb, dtype=np.float32))[0]
        if float(blob_lab[0]) < float(panel_lab[0]) + 4.0:
            continue
        diameter = 2.0 * math.sqrt(la / math.pi) * s * 0.92
        if diameter < MIN_PART_SIZE:
            continue
        light_cx = ((lx + lw / 2.0) - float(view.cx)) * s
        light_cy = (float(view.bottom) - (ly + lh / 2.0)) * s
        lt = max(MIN_PART_SIZE, min(0.035, 0.012 * height_m))
        light_cz = panel_front + 0.002 * height_m - lt / 2.0
        lights.append({
            "name": f"front_light_{len(lights) + 1}",
            "group": "shell",
            "shape": "cylinder",
            "color": _hex(blob_rgb),
            "position": [_clamp_pos(light_cx, "灯"), _clamp_pos(light_cy, "灯"),
                         _clamp_pos(light_cz, "灯")],
            "size": [_clamp_size(diameter, "灯"), _clamp_size(lt, "灯"),
                     _clamp_size(diameter, "灯")],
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
            item["name"] = f"front_light_{idx + 1}"
        parts.extend(lights)
        warnings.append(
            f"观测：面板内检出 {len(lights)} 个发光圆形细节，按薄圆柱贴合面板；未检出位置不补造。"
        )
    return parts


def _top_detail_parts(views: Dict[str, Any], masks: Dict[str, np.ndarray],
                      top: Optional[Dict[str, float]], height_m: float, width_m: float,
                      body_center_z: float, body_depth: float,
                      warnings: List[str]) -> List[Dict[str, Any]]:
    if top is None:
        return []
    left = views["left"]
    front = views["front"]
    split_m = float(top["split_m"])
    protrude_h = float(top["height"])
    top_w = float(top["width"])
    center_x = float(top["center_x"])
    if not all(math.isfinite(v) for v in (split_m, protrude_h, top_w, center_x)):
        return []
    if protrude_h < MIN_PART_SIZE or top_w < MIN_PART_SIZE:
        return []
    s = _scale(left, height_m)
    lmask = masks["left"]
    y_limit = int(math.floor(float(left.bottom) - (split_m + 0.0005 * height_m) / s))
    y_limit = max(int(left.y0) - 1, min(int(left.y1), y_limit))
    depth_cap = 0.92 * max(body_depth, width_m * 0.25, MIN_PART_SIZE)
    row_spans: List[Tuple[float, float]] = []
    left_pixels = np.zeros(left.mask.shape, dtype=bool)
    for y in range(int(left.y0), y_limit + 1):
        xs = np.nonzero(lmask[y])[0]
        if xs.size < 2:
            continue
        z0 = (float(xs.min()) - float(left.cx)) * s
        z1 = (float(xs.max()) - float(left.cx)) * s
        row_w = z1 - z0
        if row_w < MIN_PART_SIZE or row_w > depth_cap:
            continue
        row_spans.append((row_w, (z0 + z1) / 2.0))
        left_pixels[y, xs] = True
    measured_depth = len(row_spans) >= 2
    if measured_depth:
        depth = float(np.median([r[0] for r in row_spans]))
        center_z = float(np.median([r[1] for r in row_spans]))
    else:
        depth = max(MIN_PART_SIZE, min(0.55 * width_m, 0.55 * max(body_depth, width_m * 0.25)))
        center_z = float(body_center_z)
    depth = max(MIN_PART_SIZE, min(depth, 0.92 * max(width_m, body_depth, depth)))
    fmask = masks["front"]
    sf = _scale(front, height_m)
    y_lim_f = int(math.floor(float(front.bottom) - (split_m + 0.0005 * height_m) / sf))
    y_lim_f = max(int(front.y0) - 1, min(int(front.y1), y_lim_f))
    fx0 = int(math.floor(float(front.cx) + (center_x - 0.55 * top_w) / sf))
    fx1 = int(math.ceil(float(front.cx) + (center_x + 0.55 * top_w) / sf))
    fx0, fx1 = max(0, fx0), min(front.mask.shape[1], fx1 + 1)
    band = np.zeros(front.mask.shape, dtype=bool)
    if fx1 > fx0 and y_lim_f >= int(front.y0):
        band[int(front.y0):y_lim_f + 1, fx0:fx1] = fmask[int(front.y0):y_lim_f + 1, fx0:fx1]
    rgb = _median_rgb(front.rgb, band) if int(band.sum()) >= 6 else _median_rgb(left.rgb, left_pixels)
    if measured_depth:
        warnings.append(
            f"观测：顶部突出在左视图测得纵深约 {depth:.3f} 米、中心 Z 约 {center_z:.3f} 米，按独立顶部件建模。"
        )
    else:
        warnings.append("假设：左视图未分离出顶部突出的纵深，按主体纵深比例与居中对称补足。")
    y_center = split_m + protrude_h / 2.0
    radius = max(0.0, min(0.45 * protrude_h, 0.08 * depth, 0.012 * height_m))
    return [{
        "name": "top_protrusion",
        "group": "shell",
        "shape": "rounded_box",
        "color": _hex(rgb),
        "position": [_clamp_pos(center_x, "顶部突出"), _clamp_pos(y_center, "顶部突出"),
                     _clamp_pos(center_z, "顶部突出")],
        "size": [_clamp_size(top_w, "顶部突出"), _clamp_size(protrude_h, "顶部突出"),
                 _clamp_size(depth, "顶部突出")],
        "rotation": [0.0, 0.0, 0.0],
        "bevel": round(max(0.0, min(0.5, radius)), 5),
        "roughness": 0.38,
        "metalness": 0.12,
    }]


def _shell_layer_parts(views: Any, layers: List[Tuple[str, np.ndarray, Tuple[float, float, float]]],
                       width_m: float, center_x: float, height_m: float
                       ) -> Tuple[List[Dict[str, Any]], float, float, float]:
    s = _scale(views, height_m)
    requested_bevel = max(0.0, min(0.5, BEVEL_FRAC * height_m))
    parts: List[Dict[str, Any]] = []
    front_z = 0.0
    z_min, z_max = 0.0, 0.0
    have_z = False
    for name, mask, rgb in layers:
        ys, xs = np.nonzero(mask)
        if ys.size < 16:
            continue
        layer_w = (float(xs.max()) - float(xs.min())) * s
        layer_h = (float(ys.max()) - float(ys.min())) * s
        if layer_w < MIN_PART_SIZE or layer_h < MIN_PART_SIZE:
            continue
        bevel = min(requested_bevel, 0.08 * min(layer_w, layer_h), 0.25 * width_m)
        if bevel <= 0.001:
            bevel = 0.0
        inset_px = bevel / s if bevel > 0.0 else 0.0
        profile = _mask_to_profile(mask, views, height_m, inset_px=inset_px)
        is_base = name in ("chassis_base", "base")
        parts.append(_shell_extrude_part(
            name, profile, width_m, center_x, rgb, bevel,
            roughness=0.48 if is_base else 0.55,
            metalness=0.16 if is_base else 0.06,
        ))
        zs = [-float(p[0]) for p in profile]
        layer_front = max(zs) + bevel
        layer_back = min(zs) - bevel
        front_z = max(front_z, layer_front)
        if not have_z:
            z_min, z_max = layer_back, layer_front
            have_z = True
        else:
            z_min, z_max = min(z_min, layer_back), max(z_max, layer_front)
    if not parts:
        raise ReconError("未能从侧视图提取出有效壳体截面。")
    return parts, front_z, z_min, z_max


def build_shell(views: Any, observations: Any, height_m: Any) -> Dict[str, Any]:
    """Rebuild the static shell and evidenced surface details from three views.

    Returns parts, the stable shell width, the shell front Z (including bevel
    expansion) and warnings tagged as observations or assumptions.
    """
    vd, obs, h = _validate(views, observations, height_m)
    front, left, back = vd["front"], vd["left"], vd["back"]
    warnings: List[str] = []
    grow = {key: max(2.0, CLEAR_FRAC * float(vd[key].height)) for key in VIEW_KEYS}
    masks = {key: _static_mask(vd[key], _obs_for(obs, key), grow[key]) for key in VIEW_KEYS}
    width_m, center_x, top = _measure_width_top(
        front, left, back, masks["front"], masks["back"], obs, h, warnings
    )
    top_split_m = float(top["split_m"]) if top is not None else None
    body_mask, shell_lab, base_lab, base_distinct = _build_body_mask(
        left, masks["left"], h, top_split_m, warnings
    )
    layers = _split_layers(left, body_mask, shell_lab, base_lab, base_distinct, h, warnings)
    body_parts, front_z, z_min, z_max = _shell_layer_parts(
        left, layers, width_m, center_x, h
    )
    body_center_z = (z_min + z_max) / 2.0
    body_depth = max(MIN_PART_SIZE, z_max - z_min)
    top_parts = _top_detail_parts(
        vd, masks, top, h, width_m, body_center_z, body_depth, warnings
    )
    bevel_m = max(0.0, min(0.5, BEVEL_FRAC * h))
    panel_parts = _front_panel_parts(
        front, masks["front"], width_m, center_x, h, top_split_m, front_z, bevel_m, warnings
    )
    parts = body_parts + top_parts + panel_parts
    if not parts:
        raise ReconError("未能生成有效壳体部件。")
    warnings.append(
        "假设：壳体横截面由左侧可见轮廓沿横向对称拉伸，未直接观测的右侧曲面、内部结构与遮挡区域按对称与可见包络补足；轮/刷保持可动分件，不复制为静态壳体。"
    )
    warnings.append(
        "假设：顶部突出与正面面板/灯仅在检出可信轮廓或色块时生成，未观测的背面细节不补造，保持观测与假设边界。"
    )
    clean: List[str] = []
    seen = set()
    for w in warnings:
        text = "".join(ch for ch in str(w) if ch >= " " and ch != "\x7f")[:500]
        if text and text not in seen:
            seen.add(text)
            clean.append(text)
    return {
        "parts": parts,
        "width": round(float(width_m), 6),
        "front_z": round(float(front_z), 6),
        "warnings": clean[:32],
    }
