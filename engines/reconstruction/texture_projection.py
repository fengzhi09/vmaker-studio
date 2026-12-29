"""Visibility-aware three-view texture projection and atlas encoding.

The projection is implemented from scratch with the project's NumPy/OpenCV/SciPy
dependencies, following the geometric visibility and neighbour-consistent view
selection ideas of Waechter et al. ("Let There Be Color!"):
orthographic z-buffer occlusion, non-grazing face orientation, and a smooth
panel choice over adjacent faces.  Only the observed front/left/back views add
image detail; faces hidden from every view use a flat conservative base colour
instead of borrowing another view's pixels.
"""
from __future__ import annotations

from typing import Dict

import cv2
import numpy as np
from scipy import ndimage

from recon_common import MAX_TEXTURE_PIXELS, MAX_TEXTURE_SIDE, ReconError

VIEW_ORDER = ("front", "left", "back")
PANEL_COUNT = 4
FALLBACK_PANEL = 3
FALLBACK_UV = ((FALLBACK_PANEL + 0.5) / PANEL_COUNT, 0.5)

MIN_FACING = 0.25
DEPTH_BUFFER_SIDE = 384
DEPTH_DENSITY = 2.5
LARGE_TRIANGLE_AREA = 128.0
SAMPLE_LIMIT = 200_000
FACE_CHUNK = 100_000
NEIGHBOR_SMOOTH = 0.08
STABILITY_BONUS = 0.005
SMOOTH_ITERS = 2

_SAMPLES = np.array([
    (1.0 / 3.0, 1.0 / 3.0, 1.0 / 3.0),
    (0.6, 0.2, 0.2),
    (0.2, 0.6, 0.2),
    (0.2, 0.2, 0.6),
], dtype=np.float64)
_PATTERN_CACHE: Dict[int, np.ndarray] = {}


def _check_panel(panel_size: int) -> int:
    if not isinstance(panel_size, int) or isinstance(panel_size, bool) or panel_size < 2:
        raise ReconError("贴图尺寸无效。")
    width = panel_size * PANEL_COUNT
    if (width > MAX_TEXTURE_SIDE or panel_size > MAX_TEXTURE_SIDE
            or width * panel_size > MAX_TEXTURE_PIXELS):
        raise ReconError("贴图尺寸超过上限。")
    return panel_size


def _panel_and_mean(view, panel_size: int):
    rgb = np.asarray(view.rgb, dtype=np.uint8)
    mask = np.asarray(view.mask).astype(np.float32)
    if rgb.ndim != 3 or rgb.shape[2] != 3 or mask.shape != rgb.shape[:2]:
        raise ReconError("三视图颜色与遮罩尺寸无效。")
    shrink = max(rgb.shape[:2]) > panel_size
    interp = cv2.INTER_AREA if shrink else cv2.INTER_LINEAR
    small_rgb = cv2.resize(rgb, (panel_size, panel_size), interpolation=interp)
    small_mask = cv2.resize(mask, (panel_size, panel_size), interpolation=interp)
    fg = small_mask > 0.5
    if not fg.any() and mask.any():
        nearest = cv2.resize((mask > 0.5).astype(np.uint8) * 255,
                             (panel_size, panel_size), interpolation=cv2.INTER_NEAREST)
        fg = nearest > 127
    if not fg.any():
        raise ReconError("三视图缺少前景区域。")
    pixels = small_rgb[fg].astype(np.float64)
    if len(pixels) > 50_000:
        stride = int(np.ceil(len(pixels) / 50_000.0))
        pixels = pixels[::stride]
    mean = pixels.mean(axis=0)
    if fg.all():
        return small_rgb, mean
    _, indices = ndimage.distance_transform_edt(~fg, return_indices=True)
    extended = small_rgb[indices[0], indices[1]]
    return extended, mean


def build_texture_atlas(views, panel_size: int) -> np.ndarray:
    """Return an RGB atlas with three colour-extended views plus a fallback swatch."""
    panel_size = _check_panel(panel_size)
    panels = []
    means = []
    for key in VIEW_ORDER:
        panel, mean = _panel_and_mean(views[key], panel_size)
        panels.append(panel)
        means.append(mean)
    base = np.clip(np.rint(np.mean(means, axis=0)), 0, 255).astype(np.uint8)
    fallback = np.empty((panel_size, panel_size, 3), dtype=np.uint8)
    fallback[:, :] = base
    panels.append(fallback)
    return np.concatenate(panels, axis=1)


def build_atlas_png(views, panel_size: int) -> bytes:
    atlas = build_texture_atlas(views, panel_size)
    ok, buf = cv2.imencode(".png", cv2.cvtColor(atlas, cv2.COLOR_RGB2BGR),
                           [cv2.IMWRITE_PNG_COMPRESSION, 4])
    if not ok:
        raise ReconError("贴图编码失败。")
    return buf.tobytes()


def _depth_axis(tri_norm: np.ndarray, key: str) -> np.ndarray:
    if key == "front":
        return tri_norm[..., 2]
    if key == "left":
        return -tri_norm[..., 0]
    if key == "back":
        return -tri_norm[..., 2]
    raise ReconError("未知视图方向。")


def _facing(normals: np.ndarray, key: str) -> np.ndarray:
    if key == "front":
        return normals[:, 2]
    if key == "left":
        return -normals[:, 0]
    if key == "back":
        return -normals[:, 2]
    raise ReconError("未知视图方向。")


def _bary_pattern(step: int) -> np.ndarray:
    cached = _PATTERN_CACHE.get(step)
    if cached is not None:
        return cached
    pts = []
    for i in range(step):
        for j in range(step - i):
            a = (i + 1.0 / 3.0) / step
            b = (j + 1.0 / 3.0) / step
            pts.append((a, b, 1.0 - a - b))
    if step > 1:
        pts.append((1.0 / 3.0, 1.0 / 3.0, 1.0 / 3.0))
    pat = np.asarray(pts, dtype=np.float64)
    _PATTERN_CACHE[step] = pat
    return pat


def _raster_large(buf: np.ndarray, x: np.ndarray, y: np.ndarray, z: np.ndarray) -> None:
    bh, bw = buf.shape
    x0 = max(0, int(np.floor(x.min())))
    x1 = min(bw - 1, int(np.ceil(x.max())))
    y0 = max(0, int(np.floor(y.min())))
    y1 = min(bh - 1, int(np.ceil(y.max())))
    if x1 < x0 or y1 < y0:
        return
    den = (y[1] - y[2]) * (x[0] - x[2]) + (x[2] - x[1]) * (y[0] - y[2])
    if abs(den) < 1e-12:
        return
    xs = np.arange(x0, x1 + 1, dtype=np.float64) + 0.5
    ys = np.arange(y0, y1 + 1, dtype=np.float64) + 0.5
    gx, gy = np.meshgrid(xs, ys)
    l0 = ((y[1] - y[2]) * (gx - x[2]) + (x[2] - x[1]) * (gy - y[2])) / den
    l1 = ((y[2] - y[0]) * (gx - x[2]) + (x[0] - x[2]) * (gy - y[2])) / den
    l2 = 1.0 - l0 - l1
    eps = -1e-7
    inside = (l0 >= eps) & (l1 >= eps) & (l2 >= eps)
    depth = l0 * z[0] + l1 * z[1] + l2 * z[2]
    region = buf[y0:y1 + 1, x0:x1 + 1]
    np.maximum(region, np.where(inside, depth, -np.inf), out=region)


def _rasterize_depth(buf: np.ndarray, bx: np.ndarray, by: np.ndarray,
                     depth: np.ndarray) -> None:
    if len(bx) == 0:
        return
    bh, bw = buf.shape
    area = 0.5 * np.abs((bx[:, 1] - bx[:, 0]) * (by[:, 2] - by[:, 0])
                        - (bx[:, 2] - bx[:, 0]) * (by[:, 1] - by[:, 0]))
    large = area > LARGE_TRIANGLE_AREA
    if large.any():
        for i in np.nonzero(large)[0]:
            _raster_large(buf, bx[i], by[i], depth[i])
    small = np.nonzero(~large)[0]
    if len(small) == 0:
        return
    steps = np.maximum(1, np.ceil(np.sqrt(2.0 * DEPTH_DENSITY * area[small]))).astype(np.int64)
    flat_buf = buf.reshape(-1)
    for step in np.unique(steps):
        idx = small[steps == step]
        pat = _bary_pattern(int(step))
        batch = max(1, SAMPLE_LIMIT // len(pat))
        for start in range(0, len(idx), batch):
            sub = idx[start:start + batch]
            tx, ty, tz = bx[sub], by[sub], depth[sub]
            sx = tx @ pat.T
            sy = ty @ pat.T
            sz = tz @ pat.T
            ix = np.floor(sx).astype(np.int64)
            iy = np.floor(sy).astype(np.int64)
            keep = (ix >= 0) & (ix < bw) & (iy >= 0) & (iy < bh)
            if keep.any():
                np.maximum.at(flat_buf, (iy[keep] * bw + ix[keep]), sz[keep])


def _build_depth_buffer(view, key: str, verts: np.ndarray, faces: np.ndarray,
                        height_m: float):
    h_px, w_px = view.shape
    scale = DEPTH_BUFFER_SIDE / float(max(h_px, w_px))
    bw = max(8, int(round(w_px * scale)))
    bh = max(8, int(round(h_px * scale)))
    sx = bw / float(w_px)
    sy = bh / float(h_px)
    buf = np.full((bh, bw), -np.inf, dtype=np.float64)
    for start in range(0, len(faces), FACE_CHUNK):
        tri = np.asarray(verts[faces[start:start + FACE_CHUNK]], dtype=np.float64)
        tri = tri / height_m
        px, py = view.project(tri[..., 0], tri[..., 1], tri[..., 2])
        depth = _depth_axis(tri, key)
        _rasterize_depth(buf, px * sx, py * sy, depth)
    return buf, sx, sy


def _view_scores(view, key: str, tri_norm: np.ndarray, normals: np.ndarray,
                 depth_buf: np.ndarray, sx: float, sy: float,
                 base_tol: float) -> np.ndarray:
    n = len(normals)
    out = np.full(n, -1e9, dtype=np.float64)
    facing = _facing(normals, key)
    sel = np.nonzero(facing >= MIN_FACING)[0]
    if len(sel) == 0:
        return out
    sub = tri_norm[sel]
    px, py = view.project(sub[..., 0], sub[..., 1], sub[..., 2])
    dep = _depth_axis(sub, key)
    spx = px @ _SAMPLES.T
    spy = py @ _SAMPLES.T
    sdep = dep @ _SAMPLES.T
    h_px, w_px = view.shape
    mxi = np.floor(spx + 0.5).astype(np.int64)
    myi = np.floor(spy + 0.5).astype(np.int64)
    in_img = ((spx >= 0) & (spx <= w_px - 1)
              & (spy >= 0) & (spy <= h_px - 1))
    mask_ok = in_img & view.mask[np.clip(myi, 0, h_px - 1),
                                 np.clip(mxi, 0, w_px - 1)]
    mask_frac = mask_ok.mean(axis=1)
    mask_valid = mask_ok[:, 0] & (mask_frac >= 0.5)
    bh, bw = depth_buf.shape
    bxi = np.floor(spx * sx).astype(np.int64)
    byi = np.floor(spy * sy).astype(np.int64)
    in_buf = (bxi >= 0) & (bxi < bw) & (byi >= 0) & (byi < bh)
    buf_d = depth_buf[np.clip(byi, 0, bh - 1), np.clip(bxi, 0, bw - 1)]
    xb = px * sx
    yb = py * sy
    e1x, e1y = xb[:, 1] - xb[:, 0], yb[:, 1] - yb[:, 0]
    e2x, e2y = xb[:, 2] - xb[:, 0], yb[:, 2] - yb[:, 0]
    dz1 = dep[:, 1] - dep[:, 0]
    dz2 = dep[:, 2] - dep[:, 0]
    den = e1x * e2y - e2x * e1y
    safe = np.where(np.abs(den) < 1e-12, np.nan, den)
    gx = (dz1 * e2y - dz2 * e1y) / safe
    gy = (e1x * dz2 - e2x * dz1) / safe
    grad = np.hypot(gx, gy)
    grad = np.where(np.isfinite(grad), grad, 0.0)
    tol = base_tol + 1.5 * grad
    depth_ok = (~in_buf) | (sdep >= buf_d - tol[:, None])
    depth_frac = depth_ok.mean(axis=1)
    depth_valid = depth_ok[:, 0] & (depth_frac >= 0.5)
    valid = mask_valid & depth_valid
    if valid.any():
        scores = facing[sel] * (0.5 + 0.5 * mask_frac) * (0.5 + 0.5 * depth_frac)
        out[sel[valid]] = scores[valid]
    return out


def _neighbor_counts(faces: np.ndarray, labels: np.ndarray, n_verts: int) -> np.ndarray:
    counts = np.zeros((len(labels), 3), dtype=np.float32)
    for k in range(3):
        sel = labels == k
        if not sel.any():
            continue
        vc = np.bincount(faces[sel].reshape(-1), minlength=n_verts).astype(np.float32)
        c = vc[faces].sum(axis=1)
        c -= 3.0 * sel.astype(np.float32)
        counts[:, k] = c
    return counts


def _select_panels(faces: np.ndarray, scores: np.ndarray) -> np.ndarray:
    n_faces, n_verts = len(faces), int(faces.max()) + 1
    data = scores.astype(np.float32, copy=False)
    valid_any = data.max(axis=1) > -1e8
    labels = np.argmax(data, axis=1).astype(np.int64)
    labels[~valid_any] = -1
    if n_faces < 2 or not valid_any.any():
        return labels
    parity = np.arange(n_faces) & 1
    rows = np.arange(n_faces)
    for _ in range(SMOOTH_ITERS):
        changed = False
        for phase in (0, 1):
            counts = _neighbor_counts(faces, labels, n_verts)
            total = counts.sum(axis=1, keepdims=True)
            support = counts / np.maximum(total, 1.0)
            combined = data + NEIGHBOR_SMOOTH * support
            current = np.maximum(labels, 0)
            combined[rows[valid_any], current[valid_any]] += STABILITY_BONUS
            next_labels = np.argmax(combined, axis=1).astype(np.int64)
            active = valid_any & (parity == phase)
            if active.any():
                changed |= bool(np.any(next_labels[active] != labels[active]))
                labels[active] = next_labels[active]
        if not changed:
            break
    return labels


def project_triangle_uvs(verts: np.ndarray, faces: np.ndarray,
                         face_normals: np.ndarray, views, panel_size: int,
                         height_m: float) -> np.ndarray:
    panel_size = _check_panel(panel_size)
    if height_m <= 0:
        raise ReconError("目标高度必须为正数。")
    verts = np.asarray(verts, dtype=np.float64)
    faces = np.asarray(faces, dtype=np.int64)
    normals = np.asarray(face_normals, dtype=np.float64)
    n_faces = len(faces)
    if n_faces == 0 or len(verts) == 0:
        raise ReconError("网格为空，无法投影贴图。")
    vmin = verts.min(axis=0) / height_m
    vmax = verts.max(axis=0) / height_m
    diag = float(np.linalg.norm(vmax - vmin))
    base_tol = max(1e-4, 0.0015 * diag)
    scores = np.full((n_faces, 3), -1e9, dtype=np.float32)
    for k, key in enumerate(VIEW_ORDER):
        view = views[key]
        depth_buf, sx, sy = _build_depth_buffer(view, key, verts, faces, height_m)
        for start in range(0, n_faces, FACE_CHUNK):
            stop = min(n_faces, start + FACE_CHUNK)
            tri = verts[faces[start:stop]] / height_m
            scores[start:stop, k] = _view_scores(
                view, key, tri, normals[start:stop], depth_buf, sx, sy, base_tol)
    labels = _select_panels(faces, scores)
    uv = np.empty((n_faces, 3, 2), dtype=np.float32)
    uv[...] = np.asarray(FALLBACK_UV, dtype=np.float32)
    margin = 0.5 / float(panel_size)
    for k, key in enumerate(VIEW_ORDER):
        idx = np.nonzero(labels == k)[0]
        if len(idx) == 0:
            continue
        view = views[key]
        h_px, w_px = view.shape
        for start in range(0, len(idx), FACE_CHUNK):
            sub_idx = idx[start:start + FACE_CHUNK]
            tri = verts[faces[sub_idx]] / height_m
            px, py = view.project(tri[..., 0], tri[..., 1], tri[..., 2])
            u_local = np.clip((px + 0.5) / w_px, margin, 1.0 - margin)
            v_local = np.clip((py + 0.5) / h_px, margin, 1.0 - margin)
            uv[sub_idx, :, 0] = (k + u_local) / PANEL_COUNT
            uv[sub_idx, :, 1] = v_local
    if not np.isfinite(uv).all():
        raise ReconError("贴图坐标包含非有限数值。")
    return uv
