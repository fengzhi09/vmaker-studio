"""CPU visual hull from three orthographic silhouettes."""
from __future__ import annotations

from typing import List, Optional, Tuple

import cv2
import numpy as np
from scipy import ndimage
from scipy.sparse import csr_matrix

from recon_common import (
    VISUAL_HULL_PROFILES, WARN_LOW_IOU, WARN_STATIC, WARN_THREE_VIEW, WARN_VISUAL_HULL,
    ReconError,
)
from mesh_io import build_textured_glb
from views import CHROMA_WHITE, INTENSITY_WHITE, Views, mesh_silhouette_iou

SDF_MAX_SIDE = 1024
SDF_MAX_PIXELS = 2_000_000
HOLE_MIN_AREA_PX = 24
HOLE_MIN_AREA_RATIO = 0.0003
HOLE_MAX_AREA_FRACTION = 0.25
HOLE_MATCH_MIN_IOU = 0.6
HOLE_MATCH_MIN_RATIO = 0.5
HOLE_MIN_GRID_CELLS = 2
HOLE_MATCH_RES_MAX = 256
WARN_COMPONENT_REMOVED = "三视图剪影交集含不连通碎块，已保留最大主体。"
WARN_HOLE_INFERRED = (
    "贯穿孔依据正背面镜像一致的内部白底区域推断，属于推断而非直接观测；"
    "可能漏检非贯穿孔或误判白色图案。"
)


def _sample_image(view, image: np.ndarray, ys: np.ndarray, coords: np.ndarray,
                  direction: int) -> np.ndarray:
    h_px, w_px = image.shape
    py = np.round(view.bottom - ys * view.height).astype(np.int64)
    px = np.round(view.cx + direction * coords * view.height).astype(np.int64)
    vy = (py >= 0) & (py < h_px)
    vx = (px >= 0) & (px < w_px)
    py = np.clip(py, 0, h_px - 1)
    px = np.clip(px, 0, w_px - 1)
    grid = image[np.ix_(py, px)]
    return grid & vy[:, None] & vx[None, :]


def _sample_grid(view, ys: np.ndarray, coords: np.ndarray, direction: int) -> np.ndarray:
    return _sample_image(view, view.mask, ys, coords, direction)


def _view_sdf(view) -> Tuple[np.ndarray, float, float]:
    mask = view.mask
    h, w = mask.shape
    scale = min(1.0, SDF_MAX_SIDE / float(max(h, w)),
                (SDF_MAX_PIXELS / float(max(1, h * w))) ** 0.5)
    if scale < 1.0:
        nw = max(8, int(round(w * scale)))
        nh = max(8, int(round(h * scale)))
        small = cv2.resize(mask.astype(np.uint8) * 255, (nw, nh),
                           interpolation=cv2.INTER_AREA) > 127
    else:
        nw, nh = w, h
        small = mask
    if not small.any() or small.all():
        raise ReconError("视图剪影退化，无法计算距离场。")
    inside = ndimage.distance_transform_edt(small)
    outside = ndimage.distance_transform_edt(~small)
    sdf = np.where(small, -(inside - 0.5), outside - 0.5)
    sx = nw / float(w)
    sy = nh / float(h)
    sdf = sdf / max(1e-9, view.height * sy)
    return sdf.astype(np.float64), sx, sy


def _sample_bilinear(field: np.ndarray, py: np.ndarray, px: np.ndarray) -> np.ndarray:
    h, w = field.shape
    py = np.clip(py, 0.0, float(h - 1))
    px = np.clip(px, 0.0, float(w - 1))
    y0 = np.floor(py).astype(np.int64)
    x0 = np.floor(px).astype(np.int64)
    y1 = np.minimum(y0 + 1, h - 1)
    x1 = np.minimum(x0 + 1, w - 1)
    fy = (py - y0)[:, None]
    fx = (px - x0)[None, :]
    top = field[np.ix_(y0, x0)] * (1.0 - fx) + field[np.ix_(y0, x1)] * fx
    bot = field[np.ix_(y1, x0)] * (1.0 - fx) + field[np.ix_(y1, x1)] * fx
    return top * (1.0 - fy) + bot * fy


def _sample_sdf(view, sdf_info, ys: np.ndarray, coords: np.ndarray,
                direction: int) -> np.ndarray:
    sdf, sx, sy = sdf_info
    py = (view.bottom - ys * view.height) * sy
    px = (view.cx + direction * coords * view.height) * sx
    return _sample_bilinear(sdf, py, px)


def _hole_pixel_mask(view) -> np.ndarray:
    rgb = view.rgb.astype(np.int16)
    mn = rgb.min(axis=2)
    mx = rgb.max(axis=2)
    white = (mn >= INTENSITY_WHITE) & ((mx - mn) <= CHROMA_WHITE)
    cand = white & view.mask
    if not cand.any():
        return np.zeros_like(cand)
    labels, count = ndimage.label(cand, structure=np.ones((3, 3), dtype=np.uint8))
    if count <= 0:
        return np.zeros_like(cand)
    areas = np.bincount(labels.ravel(), minlength=count + 1)
    mask_area = int(view.mask.sum())
    min_area = max(HOLE_MIN_AREA_PX,
                   int(round(HOLE_MIN_AREA_RATIO * view.height * view.height)))
    max_area = max(min_area, int(round(mask_area * HOLE_MAX_AREA_FRACTION)))
    keep = np.zeros(count + 1, dtype=bool)
    for idx in range(1, count + 1):
        area = int(areas[idx])
        keep[idx] = min_area <= area <= max_area
    return keep[labels]


def _match_through_holes(front, back, xmin: float, xmax: float,
                         voxels: int) -> Optional[Tuple[np.ndarray, np.ndarray, np.ndarray]]:
    holes_f = _hole_pixel_mask(front)
    holes_b = _hole_pixel_mask(back)
    if not holes_f.any() or not holes_b.any():
        return None
    res = max(96, min(HOLE_MATCH_RES_MAX, voxels * 2))
    width_r = max(16, min(512, int(round((xmax - xmin) * res))))
    ys = np.linspace(0.0, 1.0, res)
    xs = np.linspace(xmin, xmax, width_r)
    f_r = _sample_image(front, holes_f, ys, xs, +1)
    b_r = _sample_image(back, holes_b, ys, xs, -1)
    if not f_r.any() or not b_r.any():
        return None
    inter = f_r & b_r
    if not inter.any():
        return None
    union = f_r | b_r
    iou = float(inter.sum()) / float(union.sum())
    area_f, area_b = int(f_r.sum()), int(b_r.sum())
    ratio = min(area_f, area_b) / float(max(area_f, area_b))
    if iou < HOLE_MATCH_MIN_IOU or ratio < HOLE_MATCH_MIN_RATIO:
        return None
    sil_area = int(_sample_image(front, front.mask, ys, xs, +1).sum())
    if sil_area <= 0:
        return None
    min_cells = max(HOLE_MIN_GRID_CELLS,
                    int(round(HOLE_MIN_AREA_RATIO * res * res * 0.5)))
    max_cells = max(min_cells, int(round(sil_area * HOLE_MAX_AREA_FRACTION)))
    labels, count = ndimage.label(inter, structure=np.ones((3, 3), dtype=np.uint8))
    keep = np.zeros_like(inter)
    total = 0
    for idx in range(1, count + 1):
        comp = labels == idx
        area = int(comp.sum())
        if area < min_cells or area > max_cells or total + area > max_cells:
            continue
        keep |= comp
        total += area
    if not keep.any():
        return None
    return keep, xs, ys


def _raster_to_hole_grid(matched: np.ndarray, xs_r: np.ndarray, ys_r: np.ndarray,
                         xs: np.ndarray, ys: np.ndarray) -> np.ndarray:
    x0, x1 = float(xs_r[0]), float(xs_r[-1])
    y0, y1 = float(ys_r[0]), float(ys_r[-1])
    ix = np.round((xs - x0) / max(1e-12, x1 - x0) * (len(xs_r) - 1)).astype(np.int64)
    iy = np.round((ys - y0) / max(1e-12, y1 - y0) * (len(ys_r) - 1)).astype(np.int64)
    ix = np.clip(ix, 0, len(xs_r) - 1)
    iy = np.clip(iy, 0, len(ys_r) - 1)
    return matched[np.ix_(iy, ix)].T


def _hole_sdf(hole_xy: np.ndarray, sx: float, sy: float) -> np.ndarray:
    to_material = ndimage.distance_transform_edt(hole_xy, sampling=(sx, sy))
    to_hole = ndimage.distance_transform_edt(~hole_xy, sampling=(sx, sy))
    return np.where(hole_xy, to_material, -to_hole)


def _carve_volume(views: Views, voxels: int) -> Tuple[
        np.ndarray, np.ndarray, np.ndarray, np.ndarray, List[str]]:
    front, left, back = views["front"], views["left"], views["back"]
    fx0 = (front.x0 - front.cx) / front.height
    fx1 = (front.x1 - front.cx) / front.height
    bx0 = (back.cx - back.x1) / back.height
    bx1 = (back.cx - back.x0) / back.height
    lx0 = (left.x0 - left.cx) / left.height
    lx1 = (left.x1 - left.cx) / left.height
    xmin, xmax = min(fx0, bx0), max(fx1, bx1)
    zmin, zmax = lx0, lx1
    if xmax - xmin < 1e-4 or zmax - zmin < 1e-4:
        raise ReconError("三视图剪影范围退化，无法重建。")
    warnings: List[str] = []
    max_extent = max(xmax - xmin, 1.0, zmax - zmin)
    step = max_extent / float(voxels)
    nx = max(2, int(round((xmax - xmin) / step)) + 1)
    ny = max(2, int(round(1.0 / step)) + 1)
    nz = max(2, int(round((zmax - zmin) / step)) + 1)
    xs = np.linspace(xmin, xmax, nx)
    ys = np.linspace(0.0, 1.0, ny)
    zs = np.linspace(zmin, zmax, nz)
    df = _sample_sdf(front, _view_sdf(front), ys, xs, +1)
    db = _sample_sdf(back, _view_sdf(back), ys, xs, -1)
    dl = _sample_sdf(left, _view_sdf(left), ys, zs, +1)
    field = np.maximum(np.maximum(df.T[:, :, None], db.T[:, :, None]), dl[None, :, :])
    occ = field <= 0.0
    if not occ.any():
        raise ReconError("三视图剪影交集为空，可能视图顺序错误或未对齐。")
    occ = ndimage.binary_fill_holes(occ)
    labeled, count = ndimage.label(occ)
    if count > 1:
        sizes = np.bincount(labeled.ravel())[1:]
        best = int(np.argmax(sizes)) + 1
        removed = int(occ.sum() - sizes[best - 1])
        if removed > 0:
            occ = labeled == best
            warnings.append(WARN_COMPONENT_REMOVED)
    if not occ.any():
        raise ReconError("三视图剪影交集为空，无法重建。")
    spacing = np.array([
        (xmax - xmin) / (nx - 1),
        1.0 / (ny - 1),
        (zmax - zmin) / (nz - 1),
    ])
    matched = _match_through_holes(front, back, xmin, xmax, voxels)
    if matched is not None:
        keep, xs_r, ys_r = matched
        hole_xy = _raster_to_hole_grid(keep, xs_r, ys_r, xs, ys)
        if hole_xy.any():
            carved = occ & ~hole_xy[:, :, None]
            if carved.any():
                hole_field = _hole_sdf(hole_xy, float(spacing[0]), float(spacing[1]))
                occ = carved
                field = np.maximum(field, hole_field[:, :, None])
                warnings.append(WARN_HOLE_INFERRED)
    return occ, field, np.array([xmin, 0.0, zmin]), spacing, warnings


def _carve_occupancy(views: Views, voxels: int) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    occ, _field, origin, spacing, _warnings = _carve_volume(views, voxels)
    return occ, origin, spacing


def _pad_field_axis(field: np.ndarray, axis: int, step: float) -> np.ndarray:
    lo = np.take(field, [0], axis=axis)
    hi = np.take(field, [-1], axis=axis)
    lo = np.maximum(lo + step, 0.25 * step)
    hi = np.maximum(hi + step, 0.25 * step)
    return np.concatenate([lo, field, hi], axis=axis)


def _pad_surface_field(field: np.ndarray, spacing: np.ndarray) -> np.ndarray:
    pf = np.asarray(field, dtype=np.float64)
    for axis in range(3):
        pf = _pad_field_axis(pf, axis, max(1e-9, float(spacing[axis])))
    return pf


def _surface_nets(vol: np.ndarray, spacing: np.ndarray, origin: np.ndarray,
                  field: Optional[np.ndarray] = None) -> Tuple[np.ndarray, np.ndarray]:
    padded = np.pad(vol, 1, mode="constant", constant_values=False)
    X, Y, Z = padded.shape
    shape = (X - 1, Y - 1, Z - 1)
    bits = np.zeros(shape, dtype=np.uint8)
    offsets = [(n & 1, (n >> 1) & 1, (n >> 2) & 1) for n in range(8)]
    for bit, (di, dj, dk) in enumerate(offsets):
        bits |= (padded[di:di + X - 1, dj:dj + Y - 1, dk:dk + Z - 1].astype(np.uint8) << bit)
    mixed = (bits != 0) & (bits != 255)
    ci, cj, ck = np.nonzero(mixed)
    if len(ci) == 0:
        raise ReconError("体素场没有可提取表面。")
    codes = bits[ci, cj, ck]
    edges = [
        (0, 1), (2, 3), (4, 5), (6, 7),
        (0, 2), (1, 3), (4, 6), (5, 7),
        (0, 4), (1, 5), (2, 6), (3, 7),
    ]
    corner_vals = None
    if field is not None:
        pf = _pad_surface_field(field, spacing)
        corner_vals = np.stack([
            pf[di:di + X - 1, dj:dj + Y - 1, dk:dk + Z - 1][ci, cj, ck]
            for (di, dj, dk) in offsets
        ], axis=1)
    pos = np.zeros((len(codes), 3), dtype=np.float64)
    cnt = np.zeros(len(codes), dtype=np.float64)
    for a, b in edges:
        diff = ((codes >> a) & 1) != ((codes >> b) & 1)
        if not diff.any():
            continue
        oa = np.array(offsets[a], dtype=np.float64)
        ob = np.array(offsets[b], dtype=np.float64)
        if corner_vals is not None:
            fa = corner_vals[diff, a]
            fb = corner_vals[diff, b]
            denom = fa - fb
            t = np.full_like(fa, 0.5)
            valid = np.abs(denom) > 1e-12
            t[valid] = fa[valid] / denom[valid]
            bad = (~valid) | (t < 0.0) | (t > 1.0) | ~np.isfinite(t)
            t[bad] = 0.5
            pos[diff] += oa[None, :] + t[:, None] * (ob - oa)[None, :]
        else:
            pos[diff] += (oa + ob) * 0.5
        cnt[diff] += 1.0
    if (cnt == 0).any():
        raise ReconError("体素表面提取失败。")
    pos /= cnt[:, None]
    grid_coords = np.stack([ci + pos[:, 0], cj + pos[:, 1], ck + pos[:, 2]], axis=1)
    verts = origin + (grid_coords - 1.0) * spacing

    cell_idx = np.full(shape, -1, dtype=np.int64)
    cell_idx[ci, cj, ck] = np.arange(len(codes), dtype=np.int64)
    quads = []

    change = padded[1:, :, :] != padded[:-1, :, :]
    ii, jj, kk = np.nonzero(change[:, 1:Y - 1, 1:Z - 1])
    jj = jj + 1
    kk = kk + 1
    low = padded[ii, jj, kk]
    q = np.stack([cell_idx[ii, jj - 1, kk - 1], cell_idx[ii, jj, kk - 1],
                  cell_idx[ii, jj, kk], cell_idx[ii, jj - 1, kk]], axis=1)
    if len(q):
        q[~low] = q[~low][:, ::-1]
        quads.append(q)

    change = padded[:, 1:, :] != padded[:, :-1, :]
    ii, jj, kk = np.nonzero(change[1:X - 1, :, 1:Z - 1])
    ii = ii + 1
    kk = kk + 1
    low = padded[ii, jj, kk]
    q = np.stack([cell_idx[ii - 1, jj, kk - 1], cell_idx[ii - 1, jj, kk],
                  cell_idx[ii, jj, kk], cell_idx[ii, jj, kk - 1]], axis=1)
    if len(q):
        q[~low] = q[~low][:, ::-1]
        quads.append(q)

    change = padded[:, :, 1:] != padded[:, :, :-1]
    ii, jj, kk = np.nonzero(change[1:X - 1, 1:Y - 1, :])
    ii = ii + 1
    jj = jj + 1
    low = padded[ii, jj, kk]
    q = np.stack([cell_idx[ii - 1, jj - 1, kk], cell_idx[ii, jj - 1, kk],
                  cell_idx[ii, jj, kk], cell_idx[ii - 1, jj, kk]], axis=1)
    if len(q):
        q[~low] = q[~low][:, ::-1]
        quads.append(q)

    if not quads:
        raise ReconError("体素表面为空，无法生成网格。")
    quads_arr = np.concatenate(quads, axis=0)
    quads_arr = quads_arr[(quads_arr >= 0).all(axis=1)]
    if len(quads_arr) == 0:
        raise ReconError("体素表面为空，无法生成网格。")
    a, b, c, d = quads_arr[:, 0], quads_arr[:, 1], quads_arr[:, 2], quads_arr[:, 3]
    use_ac = np.linalg.norm(verts[a] - verts[c], axis=1) <= np.linalg.norm(verts[b] - verts[d], axis=1)
    f1 = np.where(use_ac[:, None], np.stack([a, b, c], axis=1), np.stack([a, b, d], axis=1))
    f2 = np.where(use_ac[:, None], np.stack([a, c, d], axis=1), np.stack([b, c, d], axis=1))
    faces = np.concatenate([f1, f2], axis=0).astype(np.int64)
    used, inverse = np.unique(faces, return_inverse=True)
    verts = verts[used]
    faces = inverse.reshape(-1, 3).astype(np.int64)
    v0, v1, v2 = verts[faces[:, 0]], verts[faces[:, 1]], verts[faces[:, 2]]
    volume = float(np.einsum("ij,ij->i", v0, np.cross(v1, v2)).sum() / 6.0)
    if volume < 0:
        faces = faces[:, [0, 2, 1]]
    return verts, faces


def _smooth(verts: np.ndarray, faces: np.ndarray, iterations: int, lam: float = 0.5, mu: float = -0.53) -> np.ndarray:
    if iterations <= 0:
        return verts
    edges = np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]], axis=0)
    edges.sort(axis=1)
    edges = np.unique(edges, axis=0)
    src = np.concatenate([edges[:, 0], edges[:, 1]])
    dst = np.concatenate([edges[:, 1], edges[:, 0]])
    n = len(verts)
    deg = np.bincount(src, minlength=n).astype(np.float64)
    weights = 1.0 / np.maximum(deg[src], 1.0)
    adj = csr_matrix((weights, (src, dst)), shape=(n, n))
    cur = verts.copy()
    for _ in range(iterations):
        for factor in (lam, mu):
            avg = adj @ cur
            cur = cur + factor * (avg - cur)
    return cur


def reconstruct_visual_hull(views: Views, detail: str, height_m: float) -> Tuple[bytes, dict, List[str]]:
    profile = VISUAL_HULL_PROFILES[detail]
    warnings = list(views.warnings)
    occ, field, origin, spacing, carve_warnings = _carve_volume(views, profile["voxels"])
    warnings.extend(carve_warnings)
    verts, faces = _surface_nets(occ, spacing, origin, field=field)
    verts = _smooth(verts, faces, profile["smooth"])
    vmin = verts.min(axis=0)
    vmax = verts.max(axis=0)
    height = float(vmax[1] - vmin[1])
    if height <= 1e-9:
        raise ReconError("重建网格高度退化。")
    cx = float(vmin[0] + vmax[0]) * 0.5
    cz = float(vmin[2] + vmax[2]) * 0.5
    scale = height_m / height
    verts_final = np.stack([
        (verts[:, 0] - cx) * scale,
        (verts[:, 1] - vmin[1]) * scale,
        (verts[:, 2] - cz) * scale,
    ], axis=1)
    verts_norm = verts_final / height_m
    iou = mesh_silhouette_iou(views, verts_norm, faces)
    if min(iou.values()) < 0.6:
        warnings.append(WARN_LOW_IOU)
    warnings.extend([WARN_VISUAL_HULL, WARN_STATIC, WARN_THREE_VIEW])
    glb = build_textured_glb(verts_final, faces, views, profile["texture"], height_m=height_m)
    result = {
        "engine": "visual-hull",
        "triangles": int(len(faces)),
        "iou": iou,
        "warnings": warnings,
    }
    return glb, result, warnings
