"""Front-view pixel evidence and densityHint assignment for ultra design-sheet builds.

Every value is estimated from the native front view mask/rgb and the front
projection of the fitted parts. No sample-specific dimensions, colours or
counts are encoded here.
"""
from __future__ import annotations

import re
from typing import Any, Dict, List, Optional, Tuple

import numpy as np

MAX_SUBJECT_PIXELS = 18_000_000
REGIONS = ("upper", "base", "brush", "wheel", "other")


def _is_hidden_structure(part: Dict[str, Any]) -> bool:
    """Fixed non-front-view parts: supports, bottom roller and internal modules."""
    name = str(part.get("name") or "")
    group = str(part.get("group") or "")
    name_l = name.lower()
    group_l = group.lower()
    if any(k in name or k in group for k in (
        "支座", "支承", "支架", "内部", "内支承", "滚刷", "底刷", "刷轴", "轴支",
    )):
        return True
    return any(k in name_l or k in group_l for k in (
        "support", "bracket", "internal", "roller", "axle",
    ))


def classify_region(part: Dict[str, Any]) -> str:
    name = str(part.get("name") or "")
    group = str(part.get("group") or "")
    name_l = name.lower()
    group_l = group.lower()
    if _is_hidden_structure(part):
        return "other"
    if any(k in name_l for k in ("upper_shell", "shell_body")) or "上壳" in name:
        return "upper"
    if "chassis_base" in name_l or name == "base" or any(k in name for k in ("底壳", "底盘")):
        return "base"
    if "刷" in name or "刷" in group or "brush" in name_l:
        return "brush"
    if any(k in name for k in ("轮胎", "轮毂")) or any(k in name_l for k in ("tire", "wheel")) \
            or any(k in group_l for k in ("wheel", "tire")) or "车轮" in group:
        return "wheel"
    return "other"


def _vec3(value: Any, default: float = 0.0) -> np.ndarray:
    if isinstance(value, (list, tuple)) and len(value) >= 3:
        out = []
        for v in value[:3]:
            try:
                f = float(v)
            except (TypeError, ValueError):
                f = default
            out.append(f if np.isfinite(f) else default)
        return np.asarray(out, dtype=float)
    return np.full(3, default, dtype=float)


def _part_bounds(part: Dict[str, Any]) -> Tuple[np.ndarray, np.ndarray]:
    try:
        from assembly import part_world_bounds  # lazy import avoids a module cycle
        mn, mx = part_world_bounds(part)
        mn = np.asarray(mn, dtype=float)
        mx = np.asarray(mx, dtype=float)
        if mn.shape == (3,) and mx.shape == (3,) and np.all(np.isfinite(mn)) and np.all(np.isfinite(mx)):
            return np.minimum(mn, mx), np.maximum(mn, mx)
    except Exception:
        pass
    pos = _vec3(part.get("position"), 0.0)
    size = np.abs(_vec3(part.get("size"), 1.0))
    size = np.where(size <= 0.0, 1.0, size)
    return pos - size * 0.5, pos + size * 0.5


def _footprint_rect(part: Dict[str, Any], front: Any, height_m: float,
                    shape: Tuple[int, int]) -> Optional[Tuple[int, int, int, int]]:
    scale = float(front.height) / float(height_m)
    cx = float(front.cx)
    bottom = float(front.bottom)
    mn, mx = _part_bounds(part)
    u0 = cx + float(mn[0]) * scale
    u1 = cx + float(mx[0]) * scale
    v0 = bottom - float(mx[1]) * scale
    v1 = bottom - float(mn[1]) * scale
    h, w = shape
    x0 = max(0, min(w, int(np.floor(min(u0, u1)))))
    x1 = max(0, min(w, int(np.ceil(max(u0, u1))) + 1))
    y0 = max(0, min(h, int(np.floor(min(v0, v1)))))
    y1 = max(0, min(h, int(np.ceil(max(v0, v1))) + 1))
    if x1 <= x0 or y1 <= y0:
        return None
    return y0, y1, x0, x1


def _circle_from_part(part: Dict[str, Any], front: Any, height_m: float) -> Tuple[float, float, float]:
    scale = float(front.height) / float(height_m)
    cx = float(front.cx)
    bottom = float(front.bottom)
    mn, mx = _part_bounds(part)
    u0 = cx + float(mn[0]) * scale
    u1 = cx + float(mx[0]) * scale
    v0 = bottom - float(mx[1]) * scale
    v1 = bottom - float(mn[1]) * scale
    u = (u0 + u1) * 0.5
    v = (v0 + v1) * 0.5
    r = max(abs(u1 - u0), abs(v1 - v0)) * 0.5
    return u, v, max(0.0, r)


def _largest_component(candidate: np.ndarray) -> np.ndarray:
    if not bool(candidate.any()):
        return np.zeros_like(candidate)
    try:
        import cv2
        count, labels, stats, _ = cv2.connectedComponentsWithStats(candidate.astype(np.uint8), connectivity=8)
        if count <= 1:
            return np.zeros_like(candidate)
        idx = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
        return labels == idx
    except Exception:
        return candidate


def _allocate(weights: List[float], total: int) -> List[int]:
    """Integer allocation summing exactly to total by largest remainder."""
    n = len(weights)
    if n == 0:
        return []
    if total <= 0:
        return [0] * n
    cleaned = [max(0.0, float(w)) if np.isfinite(w) else 0.0 for w in weights]
    s = sum(cleaned)
    if s <= 0.0:
        cleaned = [1.0] * n
        s = float(n)
    raw = [w * total / s for w in cleaned]
    base = [int(np.floor(v)) for v in raw]
    remainder = total - sum(base)
    if remainder > 0:
        order = sorted(range(n), key=lambda i: (-(raw[i] - base[i]), i))
        for k in range(remainder):
            base[order[k % n]] += 1
    return base


def _brush_kind(part: Dict[str, Any]) -> str:
    name = str(part.get("name") or "")
    name_l = name.lower()
    if "轴盖" in name or "cap" in name_l:
        return "cap"
    if "刷毛" in name or "bristle" in name_l or part.get("shape") == "cone":
        return "bristle"
    if "刷盘" in name or "pad" in name_l:
        return "pad"
    return "pad"


def _brush_group(part: Dict[str, Any], index: int) -> str:
    group = str(part.get("group") or "").strip()
    if group:
        return group
    name = str(part.get("name") or "")
    digits = re.findall(r"[0-9]+", name)
    if digits:
        return "brush" + "_".join(digits)
    stem = re.sub(r"[^0-9A-Za-z\u4e00-\u9fff]+", "", name)
    return stem or f"brush{index}"


def _hint(subject: int, pixels: int, complexity: float, region: str,
          color_detail: float = 0.0) -> Dict[str, Any]:
    return {
        "subjectPixels": int(subject),
        "pixels": int(pixels),
        "complexity": round(float(min(1.0, max(0.0, complexity))), 4),
        "colorDetail": round(float(min(1.0, max(0.0, color_detail))), 4),
        "region": region,
    }


def apply_density_hints(spec: Dict[str, Any], views: Any, height_m: float) -> Dict[str, Any]:
    """Attach densityHint to every part from native front-view pixel evidence."""
    if not isinstance(spec, dict):
        return spec
    parts = spec.get("parts")
    if not isinstance(parts, list) or not parts:
        return spec
    try:
        height = float(height_m)
    except (TypeError, ValueError):
        return spec
    if not np.isfinite(height) or height <= 0.0:
        return spec
    try:
        front = views["front"]
        mask = np.asarray(front.mask, dtype=bool)
        rgb = np.asarray(front.rgb)
    except Exception:
        return spec
    if mask.ndim != 2 or rgb.ndim not in (2, 3) or rgb.shape[:2] != mask.shape:
        return spec
    h, w = mask.shape
    if h < 1 or w < 1:
        return spec
    raw_total = int(mask.sum())
    if raw_total <= 0:
        return spec
    try:
        scale = float(front.height) / height
        cx = float(front.cx)
        bottom = float(front.bottom)
    except Exception:
        return spec
    if not np.isfinite(scale) or scale <= 0.0 or not np.isfinite(cx) or not np.isfinite(bottom):
        return spec

    n = len(parts)
    regions = [classify_region(p if isinstance(p, dict) else {}) for p in parts]
    hidden = [_is_hidden_structure(p) if isinstance(p, dict) else False for p in parts]
    count = [0] * n
    claim = np.zeros((h, w), dtype=bool)
    sample_masks: List[Optional[np.ndarray]] = [None] * n

    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    if rgb.ndim == 3 and rgb.shape[2] >= 3:
        rf = rgb[:, :, :3].astype(np.float32)
        gray = rf[:, :, 0] * 0.299 + rf[:, :, 1] * 0.587 + rf[:, :, 2] * 0.114
    else:
        gray = rgb.astype(np.float32) if rgb.ndim == 2 else rgb[:, :, 0].astype(np.float32)
    gx = np.zeros_like(gray)
    gy = np.zeros_like(gray)
    if w > 2:
        gx[:, 1:-1] = (gray[:, 2:] - gray[:, :-2]) * 0.5
    if h > 2:
        gy[1:-1, :] = (gray[2:, :] - gray[:-2, :]) * 0.5
    detail = np.minimum(1.0, np.hypot(gx, gy) / 48.0)
    # 颜色细节：等亮度双色边界在灰度梯度上为零，因此按 RGB 各通道梯度取模；
    # 仅统计前景内部（邻接背景的轮廓像素跳过），避免把背景抗锯齿边缘算作颜色细节。
    if rgb.ndim == 3 and rgb.shape[2] >= 3:
        ch = rgb[:, :, :3].astype(np.float32)
        cgx = np.zeros_like(ch)
        cgy = np.zeros_like(ch)
        if w > 2:
            valid_x = mask[:, 2:] & mask[:, 1:-1] & mask[:, :-2]
            diffx = (ch[:, 2:, :] - ch[:, :-2, :]) * 0.5
            diffx[~valid_x, :] = 0.0
            cgx[:, 1:-1, :] = diffx
        if h > 2:
            valid_y = mask[2:, :] & mask[1:-1, :] & mask[:-2, :]
            diffy = (ch[2:, :, :] - ch[:-2, :, :]) * 0.5
            diffy[~valid_y, :] = 0.0
            cgy[1:-1, :, :] = diffy
        color_mag = np.sqrt(np.sum(cgx * cgx + cgy * cgy, axis=2))
        color_detail = np.where(mask, np.minimum(1.0, color_mag / 96.0), 0.0)
    else:
        color_detail = detail

    evidenced: Dict[str, bool] = {"upper": False, "wheel": False, "brush": False}

    # --- Brush: disjoint cap center, pad disk and bristle (polarCount) annulus ---
    groups: Dict[str, List[int]] = {}
    for i, part in enumerate(parts):
        if regions[i] == "brush" and isinstance(part, dict):
            groups.setdefault(_brush_group(part, i), []).append(i)
    for gkey in sorted(groups.keys()):
        members = groups[gkey]
        circles = {}
        for i in members:
            circles[i] = _circle_from_part(parts[i], front, height)
        outer_r = max((c[2] for c in circles.values()), default=0.0)
        if outer_r < 0.5:
            continue
        u_c = float(np.mean([c[0] for c in circles.values()]))
        v_c = float(np.mean([c[1] for c in circles.values()]))
        pad_r = max((circles[i][2] for i in members if _brush_kind(parts[i]) == "pad"), default=outer_r)
        bx0 = max(0, int(np.floor(u_c - outer_r)) - 1)
        bx1 = min(w, int(np.ceil(u_c + outer_r)) + 2)
        by0 = max(0, int(np.floor(v_c - outer_r)) - 1)
        by1 = min(h, int(np.ceil(v_c + outer_r)) + 2)
        if bx1 <= bx0 or by1 <= by0:
            continue
        dist2 = (xx[by0:by1, bx0:bx1] - u_c) ** 2 + (yy[by0:by1, bx0:bx1] - v_c) ** 2
        base_mask = (dist2 <= outer_r * outer_r) & mask[by0:by1, bx0:bx1] & ~claim[by0:by1, bx0:bx1]
        if not bool(base_mask.any()):
            continue
        assigned_local = np.zeros_like(base_mask)
        kinds = {i: _brush_kind(parts[i]) for i in members}
        has_bristle = any(k == "bristle" for k in kinds.values())
        pad_z = max((_vec3(parts[i].get("position"))[2] for i in members if kinds[i] == "pad"), default=0.0)
        front_bristle = has_bristle and any(
            kinds[i] == "bristle" and _vec3(parts[i].get("position"))[2] > pad_z + 1e-6
            for i in members)
        cap_r_px = max((circles[i][2] for i in members if kinds[i] == "cap"), default=0.0)
        if front_bristle:
            order = sorted(members, key=lambda i: ({"cap": 0, "bristle": 1, "pad": 2}.get(kinds[i], 2), i))
        else:
            order = sorted(members, key=lambda i: ({"cap": 0, "pad": 1, "bristle": 2}.get(kinds[i], 1), i))
        d2_all = (xx[by0:by1, bx0:bx1] - u_c) ** 2 + (yy[by0:by1, bx0:bx1] - v_c) ** 2
        for i in order:
            kind = kinds[i]
            # Use each part's own projected radius for the cap; the pad disk is the pad/outer disk.
            r_i = circles[i][2]
            u_i, v_i = circles[i][0], circles[i][1]
            if kind == "bristle":
                if front_bristle:
                    outer_m = 0.0
                    try:
                        prf = float(parts[i].get("polarRadius"))
                    except (TypeError, ValueError):
                        prf = 0.0
                    if np.isfinite(prf) and prf > 0.0:
                        sz = np.abs(_vec3(parts[i].get("size"), 0.0))
                        outer_m = prf + 0.5 * float(np.max(sz))
                    outer_px = max(r_i, outer_m * scale) if outer_m > 0.0 else r_i
                    local = base_mask & ~assigned_local & (d2_all <= outer_px * outer_px) \
                        & (d2_all >= cap_r_px * cap_r_px)
                else:
                    local = base_mask & ~assigned_local
            else:
                d2 = (xx[by0:by1, bx0:bx1] - u_i) ** 2 + (yy[by0:by1, bx0:bx1] - v_i) ** 2
                r_use = max(r_i, pad_r) if (kind == "pad" and r_i <= 0.5) else r_i
                local = base_mask & ~assigned_local & (d2 <= r_use * r_use)
            c = int(local.sum())
            if c > 0:
                count[i] += c
                assigned_local |= local
                full = np.zeros((h, w), dtype=bool)
                full[by0:by1, bx0:bx1] = local
                sample_masks[i] = full
                claim[by0:by1, bx0:bx1] |= local
        if int(assigned_local.sum()) > 0:
            evidenced["brush"] = True

    # --- Upper: largest bright connected component in the upper part of the mask ---
    upper_indices = [i for i in range(n) if regions[i] == "upper"]
    if upper_indices:
        ys, xs = np.nonzero(mask)
        y_min, y_max = int(ys.min()), int(ys.max())
        cut = y_min + 0.60 * float(y_max - y_min)
        bright = (gray >= 200.0) & mask & (yy <= cut) & ~claim
        white = _largest_component(bright)
        if int(white.sum()) >= max(16, int(raw_total * 0.001)):
            e_upper = white & mask & ~claim
            total_e = int(e_upper.sum())
            if total_e > 0:
                weights = []
                for i in upper_indices:
                    rect = _footprint_rect(parts[i], front, height, (h, w))
                    wgt = 0.0
                    if rect is not None:
                        y0, y1, x0, x1 = rect
                        wgt = float(np.count_nonzero(e_upper[y0:y1, x0:x1]))
                        if wgt <= 0.0:
                            wgt = float(np.count_nonzero(mask[y0:y1, x0:x1]))
                    weights.append(wgt if wgt > 0.0 else 1.0)
                alloc = _allocate(weights, total_e)
                for i, px in zip(upper_indices, alloc):
                    count[i] += px
                    sample_masks[i] = e_upper
                claim |= e_upper
                evidenced["upper"] = True

    # --- Wheel: projected front footprints of tire/hub parts ---
    wheel_indices = [i for i in range(n) if regions[i] == "wheel"]
    if wheel_indices:
        union = np.zeros((h, w), dtype=bool)
        rects = {}
        for i in wheel_indices:
            rect = _footprint_rect(parts[i], front, height, (h, w))
            rects[i] = rect
            if rect is not None:
                y0, y1, x0, x1 = rect
                union[y0:y1, x0:x1] = True
        e_wheel = union & mask & ~claim
        total_e = int(e_wheel.sum())
        if total_e > 0:
            weights = []
            for i in wheel_indices:
                rect = rects[i]
                wgt = 0.0
                if rect is not None:
                    y0, y1, x0, x1 = rect
                    wgt = float(np.count_nonzero(e_wheel[y0:y1, x0:x1]))
                    if wgt <= 0.0:
                        wgt = float(np.count_nonzero(mask[y0:y1, x0:x1]))
                weights.append(wgt if wgt > 0.0 else 1.0)
            alloc = _allocate(weights, total_e)
            for i, px in zip(wheel_indices, alloc):
                count[i] += px
                sample_masks[i] = e_wheel
            claim |= e_wheel
            evidenced["wheel"] = True

    # --- Hidden fixed structures never claim front-visible pixels ---
    for i in range(n):
        if hidden[i]:
            count[i] = 0
            sample_masks[i] = None

    # --- Remaining pixels: base/other (and any region without evidence) ---
    leftover = mask & ~claim
    leftover_total = int(leftover.sum())
    if leftover_total > 0:
        eligible = [i for i in range(n) if not evidenced.get(regions[i], False) and not hidden[i]]
        if not eligible:
            eligible = [i for i in range(n) if not hidden[i]]
        if not eligible:
            eligible = list(range(n))
        weights = []
        for i in eligible:
            rect = _footprint_rect(parts[i], front, height, (h, w)) if isinstance(parts[i], dict) else None
            wgt = 0.0
            if rect is not None:
                y0, y1, x0, x1 = rect
                wgt = float(np.count_nonzero(leftover[y0:y1, x0:x1]))
                if wgt <= 0.0:
                    wgt = float(np.count_nonzero(mask[y0:y1, x0:x1]))
            weights.append(wgt if wgt > 0.0 else 1.0)
        alloc = _allocate(weights, leftover_total)
        for i, px in zip(eligible, alloc):
            count[i] += px

    # Final contract target and integer sum guard.
    raw_sum = sum(count)
    if raw_sum <= 0:
        return spec
    subject = raw_sum
    if subject > MAX_SUBJECT_PIXELS:
        alloc = _allocate([float(c) for c in count], MAX_SUBJECT_PIXELS)
        count = alloc
        subject = MAX_SUBJECT_PIXELS
    else:
        # Absorb any rounding drift into the largest owner so sum == subject exactly.
        drift = raw_total - sum(count)
        if drift != 0:
            biggest = max(range(n), key=lambda i: (count[i], -i))
            count[biggest] = max(0, count[biggest] + drift)
        subject = int(sum(count))

    for i, part in enumerate(parts):
        if not isinstance(part, dict):
            continue
        m = sample_masks[i]
        if m is None or not bool(m.any()):
            rect = _footprint_rect(part, front, height, (h, w))
            if rect is not None:
                y0, y1, x0, x1 = rect
                m = np.zeros((h, w), dtype=bool)
                sub = mask[y0:y1, x0:x1] if evidenced.get(regions[i], False) else leftover[y0:y1, x0:x1]
                if not bool(sub.any()):
                    sub = mask[y0:y1, x0:x1]
                m[y0:y1, x0:x1] = sub
        if count[i] <= 0 or m is None or not bool(m.any()):
            complexity = 0.0
            color_value = 0.0
        else:
            complexity = float(np.mean(detail[m]))
            color_value = float(np.mean(color_detail[m]))
        part["densityHint"] = _hint(subject, count[i], complexity, regions[i], color_value)
    return spec
