"""Generic colour-region candidates for plan views (inside / top / bottom).

Large saturated regions are found by hue, same-colour fragments are merged
across shading, parallel same-colour bars flanking an axis become one roller,
and a single elongated part with stable curved shading is also a roller.
Near black/white views fall back to Lab contrast blobs.
"""
from __future__ import annotations

import math

import cv2
import numpy as np
from scipy import ndimage

MAX_SIDE = 768
HUE_BINS = 15
MIN_SAT = 45
MIN_VAL = 45
MIN_AREA_FRAC = 0.0012
MAX_AREA_FRAC = 0.50
KINDS = ("inside", "top", "bottom")
RING_MIN_SAT = 90
RING_MIN_VAL = 120


def _odd(v):
    v = max(1, int(round(v)))
    return v if v % 2 else v + 1


def _clean(mask, close_k, open_k):
    kc = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (close_k, close_k))
    ko = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (open_k, open_k))
    m = cv2.morphologyEx(mask.astype(np.uint8), cv2.MORPH_CLOSE, kc)
    m = cv2.morphologyEx(m, cv2.MORPH_OPEN, ko)
    return ndimage.binary_fill_holes(m.astype(bool))


def _hue_dist(a, b):
    d = abs(float(a) - float(b))
    return min(d, 180.0 - d)


def _axes(mask):
    ys, xs = np.nonzero(mask)
    pts = np.stack([xs, ys], axis=1).astype(np.float64)
    pts -= pts.mean(axis=0)
    vals, vecs = np.linalg.eigh(pts.T @ pts / max(1, len(pts)))
    major = vecs[:, 1]
    along = pts @ major
    across = pts @ np.array([-major[1], major[0]])
    la, sa = float(np.ptp(along)), float(np.ptp(across))
    return la, sa, la / max(1.0, sa), major


def _flanking(a, b):
    inter = int(np.logical_and(a["mask"], b["mask"]).sum())
    if inter > 0.1 * min(a["area"], b["area"]):
        return False
    la, sa, ra, va = _axes(a["mask"])
    lb, sb, rb, vb = _axes(b["mask"])
    if ra < 1.8 or rb < 1.8 or abs(float(va @ vb)) < 0.94:
        return False
    axis = va if la >= lb else vb
    minor = np.array([-axis[1], axis[0]])
    pa = np.argwhere(a["mask"])[:, ::-1] @ axis
    pb = np.argwhere(b["mask"])[:, ::-1] @ axis
    qa = np.argwhere(a["mask"])[:, ::-1] @ minor
    qb = np.argwhere(b["mask"])[:, ::-1] @ minor
    ov = min(pa.max(), pb.max()) - max(pa.min(), pb.min())
    gap = max(qa.min(), qb.min()) - min(qa.max(), qb.max())
    return ov >= 0.5 * min(la, lb) and 0 < gap <= 2.2 * max(sa, sb)


def _merge(cands, min_dim):
    gap_k = _odd(max(3, 0.025 * min_dim))
    kg = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (gap_k, gap_k))
    changed = True
    while changed:
        changed = False
        for i in range(len(cands)):
            for j in range(i + 1, len(cands)):
                a, b = cands[i], cands[j]
                if _hue_dist(a["hue"], b["hue"]) > 12:
                    continue
                inter = int(np.logical_and(a["mask"], b["mask"]).sum())
                small = min(a["area"], b["area"])
                paired = a["paired"] or b["paired"]
                if _flanking(a, b):
                    paired = True
                elif inter < 0.4 * small:
                    da = cv2.dilate(a["mask"].astype(np.uint8), kg).astype(bool)
                    if not np.logical_and(da, b["mask"]).any():
                        continue
                mask = np.logical_or(a["mask"], b["mask"])
                hues = a["hues"] + b["hues"]
                merged = {"mask": mask, "area": int(mask.sum()),
                          "hue": float(np.median(hues)), "hues": hues, "paired": paired}
                cands = cands[:i] + cands[i + 1:j] + cands[j + 1:] + [merged]
                changed = True
                break
            if changed:
                break
    return cands


def _detect_rings(rgb, mask, sat, val, exclude_masks, taken, min_area, max_area, sx, sy, min_dim):
    """Find bright high-saturation annular bands enclosing a dark circular core.

    Generic ring detector, independent from solid colour regions: the bright
    band is taken across hues, the outer contour must be near-circular, the
    interior hole must be dark and roughly centred, and pixels of already
    accepted regions are excluded.
    """
    bright = mask & (sat >= RING_MIN_SAT) & (val >= RING_MIN_VAL)
    for cm in exclude_masks:
        bright &= ~cm
    if int(bright.sum()) < min_area:
        return []
    close_k = _odd(max(3, 0.008 * min_dim))
    open_k = _odd(max(3, 0.003 * min_dim))
    kc = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (close_k, close_k))
    ko = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (open_k, open_k))
    m = cv2.morphologyEx(bright.astype(np.uint8), cv2.MORPH_CLOSE, kc)
    m = cv2.morphologyEx(m, cv2.MORPH_OPEN, ko)
    n, labels, stats, _ = cv2.connectedComponentsWithStats(m, connectivity=8)
    rings = []
    for i in range(1, n):
        area = int(stats[i, cv2.CC_STAT_AREA])
        if area < min_area or area > max_area:
            continue
        x0 = int(stats[i, cv2.CC_STAT_LEFT])
        y0 = int(stats[i, cv2.CC_STAT_TOP])
        bw = int(stats[i, cv2.CC_STAT_WIDTH])
        bh = int(stats[i, cv2.CC_STAT_HEIGHT])
        if bw < 12 or bh < 12:
            continue
        aspect = max(bw, bh) / float(max(1, min(bw, bh)))
        if aspect > 1.28:
            continue
        fill = float(area) / float(bw * bh)
        if not (0.12 <= fill <= 0.62):
            continue
        cm = labels == i
        filled = ndimage.binary_fill_holes(cm)
        hole = filled & ~cm
        hole_area = int(hole.sum())
        if hole_area < 0.12 * bw * bh:
            continue
        outer_fill = float(area + hole_area) / float(bw * bh)
        if not (0.68 <= outer_fill <= 0.88):
            continue
        cnts, _ = cv2.findContours(cm.astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
        if not cnts:
            continue
        cnt = max(cnts, key=cv2.contourArea)
        per = max(1.0, cv2.arcLength(cnt, True))
        circ = 4.0 * math.pi * cv2.contourArea(cnt) / (per * per)
        if circ < 0.80:
            continue
        hy, hx = np.nonzero(hole)
        hx0, hx1, hy0, hy1 = int(hx.min()), int(hx.max()), int(hy.min()), int(hy.max())
        hw, hh = hx1 - hx0 + 1, hy1 - hy0 + 1
        if hw < 0.30 * bw or hh < 0.30 * bh or hw > 0.90 * bw or hh > 0.90 * bh:
            continue
        if max(hw, hh) / float(max(1, min(hw, hh))) > 1.5:
            continue
        hfill = float(hole_area) / float(hw * hh)
        if not (0.55 <= hfill <= 0.92):
            continue
        ox, oy = x0 + (bw - 1) / 2.0, y0 + (bh - 1) / 2.0
        hcx, hcy = (hx0 + hx1) / 2.0, (hy0 + hy1) / 2.0
        if math.hypot(hcx - ox, hcy - oy) > 0.12 * max(bw, bh):
            continue
        ring_val = float(np.median(val[cm]))
        hole_val = float(np.median(val[hole]))
        if ring_val < 140.0 or hole_val > 0.70 * ring_val:
            continue
        med_rgb = np.median(rgb[cm].astype(np.float32), axis=0)
        color = "#%02x%02x%02x" % tuple(max(0, min(255, int(round(float(v))))) for v in med_rgb)
        u = (x0 + bw / 2.0) * sx
        v = (y0 + bh / 2.0) * sy
        rw, rh = bw * sx, bh * sy
        rbox = [u - rw / 2.0, v - rh / 2.0, u + rw / 2.0, v + rh / 2.0]
        overlap = False
        for t in taken:
            tbox = [t["u"] - t["width"] / 2.0, t["v"] - t["height"] / 2.0,
                    t["u"] + t["width"] / 2.0, t["v"] + t["height"] / 2.0]
            ix0, iy0 = max(rbox[0], tbox[0]), max(rbox[1], tbox[1])
            ix1, iy1 = min(rbox[2], tbox[2]), min(rbox[3], tbox[3])
            inter = max(0.0, ix1 - ix0) * max(0.0, iy1 - iy0)
            union = rw * rh + t["width"] * t["height"] - inter
            if inter / max(1e-6, union) > 0.12:
                overlap = True
                break
        if overlap:
            continue
        rings.append({
            "u": round(u, 1),
            "v": round(v, 1),
            "width": round(rw, 1),
            "height": round(rh, 1),
            "color": color,
            "shape": "circle",
            "area": int(round(area * sx * sy)),
        })
    return rings


def _single_roller(mask, gray):
    """Curved-surface evidence for one elongated roller candidate."""
    ys, xs = np.nonzero(mask)
    if xs.size < 64:
        return False
    pts = np.stack([xs, ys], axis=1).astype(np.float64)
    pts -= pts.mean(axis=0)
    vals, vecs = np.linalg.eigh(pts.T @ pts / max(1, len(pts)))
    major = vecs[:, 1]
    minor = np.array([-major[1], major[0]])
    along = pts @ major
    across = pts @ minor
    la, sa = float(np.ptp(along)), float(np.ptp(across))
    if sa < 4.0 or la / max(1.0, sa) < 2.8:
        return False
    g = gray[ys, xs].astype(np.float64)
    nb = max(8, int(round(sa)))
    edges = np.linspace(across.min(), across.max() + 1e-6, nb + 1)
    bi = np.clip(np.searchsorted(edges, across) - 1, 0, nb - 1)
    cnt = np.bincount(bi, minlength=nb)
    sums = np.bincount(bi, weights=g, minlength=nb)
    valid = cnt > 0
    if int(valid.sum()) < 6:
        return False
    prof = np.full(nb, np.nan)
    prof[valid] = sums[valid] / cnt[valid]
    p = prof[valid]
    t = ((np.arange(nb) + 0.5) / nb)[valid]
    mean = float(p.mean())
    if mean < 60.0:
        return False
    contrast = float(p.max() - p.min()) / mean
    if contrast < 0.12:
        return False
    spread = float(p.max() - p.min())
    if (float(p.max()) - max(float(p[0]), float(p[-1]))) < 0.30 * spread:
        return False
    coef = np.polyfit(t, p, 2)
    if coef[0] >= 0.0:
        return False
    fit = np.polyval(coef, t)
    ss_tot = float(((p - p.mean()) ** 2).sum())
    if ss_tot <= 1e-6:
        return False
    r2 = 1.0 - float(((p - fit) ** 2).sum()) / ss_tot
    peak = -coef[1] / (2.0 * coef[0])
    if not (0.18 <= peak <= 0.82):
        return False
    drop = (np.polyval(coef, peak) - 0.5 * (np.polyval(coef, 0.0) + np.polyval(coef, 1.0))) / mean
    half = 0.5 * float(p.max() + p.min())
    width_frac = float((p >= half).sum()) / len(p)
    ncol = max(8, int(round(la)) + 1)
    cedges = np.linspace(along.min(), along.max() + 1e-6, ncol + 1)
    ci = np.clip(np.searchsorted(cedges, along) - 1, 0, ncol - 1)
    ccnt = np.bincount(ci, minlength=ncol)
    csum = np.bincount(ci, weights=g, minlength=ncol)
    cvalid = ccnt > 0
    colprof = csum[cvalid] / ccnt[cvalid]
    hf = float(np.abs(np.diff(colprof)).mean() / max(1.0, float(colprof.mean()))) if colprof.size > 1 else 0.0
    dome = contrast >= 0.22 and r2 >= 0.65 and drop >= 0.18 and width_frac >= 0.35
    bristle = hf >= 0.04 and r2 >= 0.50 and drop >= 0.08
    if not (dome or bristle):
        return False
    seg_n = 5
    sedges = np.linspace(along.min(), along.max() + 1e-6, seg_n + 1)
    si = np.clip(np.searchsorted(sedges, along) - 1, 0, seg_n - 1)
    good = 0
    total = 0
    for k in range(seg_n):
        sel = si == k
        if int(sel.sum()) < 20:
            continue
        total += 1
        seg_cnt = np.bincount(bi[sel], minlength=nb)
        seg_sum = np.bincount(bi[sel], weights=g[sel], minlength=nb)
        vm = seg_cnt > 0
        if int(vm.sum()) < 4:
            continue
        q = seg_sum[vm] / seg_cnt[vm]
        pv = prof[vm]
        qc = float(q.max() - q.min()) / max(1.0, float(q.mean()))
        corr = 0.0
        if float(q.std()) > 1e-3 and float(pv.std()) > 1e-3:
            corr = float(np.corrcoef(q, pv)[0, 1])
        if qc >= max(0.10, 0.4 * contrast) and corr >= 0.45:
            good += 1
    return total >= 3 and good >= max(2, int(round(0.6 * total)))


def plan_regions(view, kind: str) -> list[dict]:
    if kind not in KINDS:
        raise ValueError("kind must be inside, top or bottom")
    rgb = np.asarray(view.rgb)[:, :, :3]
    h, w = rgb.shape[:2]
    mask = np.asarray(view.mask).astype(bool)
    if mask.shape != (h, w) or not mask.any():
        return []
    scale = min(1.0, MAX_SIDE / float(max(h, w)))
    sw, sh = max(8, int(round(w * scale))), max(8, int(round(h * scale)))
    s_rgb = cv2.resize(rgb, (sw, sh), interpolation=cv2.INTER_AREA if scale < 1 else cv2.INTER_NEAREST)
    s_mask = cv2.resize(mask.astype(np.uint8), (sw, sh), interpolation=cv2.INTER_NEAREST).astype(bool)
    s_gray = cv2.cvtColor(s_rgb, cv2.COLOR_RGB2GRAY).astype(np.float32)
    if not s_mask.any():
        return []
    hsv = cv2.cvtColor(s_rgb, cv2.COLOR_RGB2HSV)
    hue, sat, val = hsv[:, :, 0], hsv[:, :, 1], hsv[:, :, 2]
    lab_img = cv2.cvtColor(s_rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
    dom_lab = np.median(lab_img[s_mask], axis=0)
    mask_area = int(s_mask.sum())
    min_area = max(12, int(MIN_AREA_FRAC * mask_area))
    max_area = int(MAX_AREA_FRAC * mask_area)
    min_dim = min(sw, sh)
    close_k = _odd(max(3, 0.012 * min_dim))
    open_k = _odd(max(3, 0.004 * min_dim))
    chroma = s_mask & (sat >= MIN_SAT) & (val >= MIN_VAL)
    cands = []
    step = 180 // HUE_BINS
    for center in range(0, 180, step):
        d = np.minimum(np.abs(hue.astype(np.int16) - center), 180 - np.abs(hue.astype(np.int16) - center))
        sel = chroma & (d <= step - 1)
        if int(sel.sum()) < min_area:
            continue
        cleaned = _clean(sel, close_k, open_k)
        n, labels, stats, _ = cv2.connectedComponentsWithStats(cleaned.astype(np.uint8), connectivity=8)
        for i in range(1, n):
            area = int(stats[i, cv2.CC_STAT_AREA])
            if area < min_area:
                continue
            cm = labels == i
            hs = hue[cm]
            med_h = float(np.median(hs))
            cands.append({"mask": cm, "area": area, "hue": med_h, "hues": [med_h], "paired": False})
    if cands:
        cands = _merge(cands, min_dim)
    if not cands or float(chroma.sum()) / mask_area < 0.06:
        diff = np.linalg.norm(lab_img - dom_lab, axis=2)
        cleaned = _clean(s_mask & (diff > 18.0), close_k, open_k)
        n, labels, stats, _ = cv2.connectedComponentsWithStats(cleaned.astype(np.uint8), connectivity=8)
        for i in range(1, n):
            area = int(stats[i, cv2.CC_STAT_AREA])
            if min_area <= area <= max_area:
                cm = labels == i
                cands.append({"mask": cm, "area": area, "hue": 0.0, "hues": [0.0],
                              "paired": False, "fallback": True})
    sx, sy = w / float(sw), h / float(sh)
    out = []
    accepted_masks = []
    for c in cands:
        area = int(c["area"])
        if area < min_area or area > max_area:
            continue
        cm = c["mask"]
        ys, xs = np.nonzero(cm)
        if xs.size == 0:
            continue
        x0, x1, y0, y1 = int(xs.min()), int(xs.max()), int(ys.min()), int(ys.max())
        bw, bh = x1 - x0 + 1, y1 - y0 + 1
        fill = float(area) / float(bw * bh)
        aspect = max(bw, bh) / float(max(1, min(bw, bh)))
        if fill < 0.25 or (aspect >= 3.0 and fill < 0.50):
            continue
        cnts, _ = cv2.findContours(cm.astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
        circ = 0.0
        if cnts:
            cnt = max(cnts, key=cv2.contourArea)
            per = max(1.0, cv2.arcLength(cnt, True))
            circ = 4.0 * math.pi * cv2.contourArea(cnt) / (per * per)
        med_rgb = np.median(s_rgb[cm].astype(np.float32), axis=0)
        med_lab = cv2.cvtColor(np.uint8([[med_rgb]]), cv2.COLOR_RGB2LAB).astype(np.float32)[0, 0]
        if float(np.linalg.norm(med_lab - dom_lab)) < 8.0:
            continue
        color = "#%02x%02x%02x" % tuple(max(0, min(255, int(round(float(v))))) for v in med_rgb)
        if c["paired"]:
            shape = "roller"
        elif 0.78 <= aspect <= 1.28 and 0.58 <= fill <= 0.90 and circ >= 0.68:
            shape = "circle"
        elif kind == "bottom" and aspect >= 2.8 and _single_roller(cm, s_gray):
            shape = "roller"
        else:
            shape = "rect"
        out.append({
            "u": round((x0 + x1 + 1) / 2.0 * sx, 1),
            "v": round((y0 + y1 + 1) / 2.0 * sy, 1),
            "width": round(bw * sx, 1),
            "height": round(bh * sy, 1),
            "color": color,
            "shape": shape,
            "area": int(round(area * sx * sy)),
        })
        accepted_masks.append(cm)
    rings = _detect_rings(s_rgb, s_mask, sat, val, accepted_masks, out,
                          min_area, max_area, sx, sy, min_dim)
    out.extend(rings)
    out.sort(key=lambda r: -r["area"])
    return out
