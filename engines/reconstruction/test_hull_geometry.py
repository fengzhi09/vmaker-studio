"""Synthetic geometry tests for CPU visual hull SDF meshing and hole inference."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path
from typing import Optional

import numpy as np

ENGINE_DIR = Path(__file__).resolve().parent
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import mesh_io  # noqa: E402
import visual_hull  # noqa: E402
from recon_common import WARN_STATIC, WARN_THREE_VIEW, WARN_VISUAL_HULL  # noqa: E402
from views import View, Views  # noqa: E402

W, H = 360, 360
CX, BOTTOM, SCALE = 180.0, 300.0, 240.0
BASE_RGB = {"front": (182, 84, 66), "left": (78, 166, 84), "back": (72, 112, 186)}


def _uv():
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float64)
    return (xx - CX) / SCALE, (BOTTOM - yy) / SCALE


def _make_view(key: str, mask: np.ndarray, rgb: Optional[np.ndarray] = None) -> View:
    if rgb is None:
        rgb = np.full((H, W, 3), 255, dtype=np.uint8)
        rgb[mask] = np.array(BASE_RGB[key], dtype=np.uint8)
    else:
        rgb = np.array(rgb, copy=True)
        rgb[~mask] = 255
    ys, xs = np.nonzero(mask)
    x0, x1 = int(xs.min()), int(xs.max())
    y0, y1 = int(ys.min()), int(ys.max())
    cx = (x0 + x1) / 2.0
    bottom = float(y1)
    return View(key=key, rgb=rgb, mask=mask, x0=x0, y0=y0, x1=x1, y1=y1,
                cx=cx, bottom=bottom, height=float(y1 - y0))


def _views(front, left, back, front_rgb=None, back_rgb=None, warnings=None) -> Views:
    views = {
        "front": _make_view("front", front, front_rgb),
        "left": _make_view("left", left),
        "back": _make_view("back", back, back_rgb),
    }
    return Views(views=views, warnings=list(warnings or []))


def _paint_holes(mask: np.ndarray, base, holes) -> np.ndarray:
    rgb = np.full((H, W, 3), 255, dtype=np.uint8)
    rgb[mask] = np.array(base, dtype=np.uint8)
    u, v = _uv()
    for cu, cv, radius in holes:
        rgb[(u - cu) ** 2 + (v - cv) ** 2 <= radius * radius + 1e-9] = 255
    return rgb

def _decode(glb: bytes, result: dict, height_m: float):
    mesh_io.check_glb_compatible(glb)
    _doc, _bin, verts, faces = mesh_io.extract_world_mesh(glb)
    if len(faces) != result["triangles"]:
        raise AssertionError("decoded triangle count mismatch")
    vmin, vmax = verts.min(axis=0), verts.max(axis=0)
    np.testing.assert_allclose(vmax[1] - vmin[1], height_m, atol=1e-3)
    np.testing.assert_allclose(vmin[1], 0.0, atol=1e-3)
    np.testing.assert_allclose(0.5 * (vmin[0] + vmax[0]), 0.0, atol=1e-3)
    np.testing.assert_allclose(0.5 * (vmin[2] + vmax[2]), 0.0, atol=1e-3)
    return verts, faces


def _signed_volume(verts, faces):
    v0, v1, v2 = verts[faces[:, 0]], verts[faces[:, 1]], verts[faces[:, 2]]
    return float(np.einsum("ij,ij->i", v0, np.cross(v1, v2)).sum() / 6.0)


def _closed_manifold(verts, faces):
    _uniq, inverse = np.unique(verts, axis=0, return_inverse=True)
    welded = inverse[faces]
    edges = np.concatenate([welded[:, [0, 1]], welded[:, [1, 2]], welded[:, [2, 0]]], axis=0)
    edges = np.sort(edges, axis=1)
    _edges, counts = np.unique(edges, axis=0, return_counts=True)
    return bool(np.all(counts == 2))


def _ray_hits_z(verts, faces, ox, oy):
    origin = np.array([ox, oy, -10.0])
    direction = np.array([0.0, 0.0, 1.0])
    v0 = verts[faces[:, 0]]
    e1 = verts[faces[:, 1]] - v0
    e2 = verts[faces[:, 2]] - v0
    pvec = np.cross(direction, e2)
    det = np.einsum("ij,ij->i", e1, pvec)
    ok = np.abs(det) > 1e-12
    inv = np.zeros_like(det)
    inv[ok] = 1.0 / det[ok]
    tvec = origin - v0
    u = np.einsum("ij,ij->i", tvec, pvec) * inv
    qvec = np.cross(tvec, e1)
    v = qvec[:, 2] * inv
    t = np.einsum("ij,ij->i", e2, qvec) * inv
    hit = ok & (u >= -1e-9) & (v >= -1e-9) & (u + v <= 1.0 + 1e-9)
    hit &= (t > 1e-6) & (t < 20.0)
    return bool(hit.any())


def _cylinder_views() -> Views:
    u, v = _uv()
    disk = (u * u + (v - 0.5) ** 2) <= 0.25 + 1e-6
    rect = (np.abs(u) <= 0.35 + 1e-6) & (v >= -1e-6) & (v <= 1.0 + 1e-6)
    return _views(disk, rect, disk)


def _wedge_views() -> Views:
    u, v = _uv()
    top = 0.7 + 0.6 * u
    front = ((u >= -0.5 - 1e-6) & (u <= 0.5 + 1e-6)
             & (v >= -1e-6) & (v <= top + 1e-6))
    rect = (np.abs(u) <= 0.3 + 1e-6) & (v >= -1e-6) & (v <= 1.0 + 1e-6)
    return _views(front, rect, np.fliplr(front))


def _disk_views_with_holes(front_holes, back_holes, depth: float = 0.25):
    u, v = _uv()
    disk = (u * u + (v - 0.5) ** 2) <= 0.25 + 1e-6
    rect = (np.abs(u) <= depth + 1e-6) & (v >= -1e-6) & (v <= 1.0 + 1e-6)
    front_rgb = _paint_holes(disk, BASE_RGB["front"], front_holes) if front_holes else None
    back_rgb = _paint_holes(disk, BASE_RGB["back"], back_holes) if back_holes else None
    return _views(disk, rect, disk, front_rgb=front_rgb, back_rgb=back_rgb)

class HullGeometryTests(unittest.TestCase):
    def test_cylinder_boundary_interpolation_beats_midpoint(self):
        views = _cylinder_views()
        occ, field, origin, spacing, _ = visual_hull._carve_volume(views, 64)
        v_new, f_new = visual_hull._surface_nets(occ, spacing, origin, field=field)
        v_old, f_old = visual_hull._surface_nets(occ, spacing, origin)
        self.assertEqual(len(f_new), len(f_old))
        lateral = np.abs(v_new[:, 2]) < 0.30
        self.assertGreater(int(lateral.sum()), 50)
        r_new = np.sqrt(v_new[lateral, 0] ** 2 + (v_new[lateral, 1] - 0.5) ** 2) - 0.5
        r_old = np.sqrt(v_old[lateral, 0] ** 2 + (v_old[lateral, 1] - 0.5) ** 2) - 0.5
        rms_new = float(np.sqrt(np.mean(r_new ** 2)))
        rms_old = float(np.sqrt(np.mean(r_old ** 2)))
        self.assertLess(rms_new, rms_old * 0.6)
        self.assertLess(float(np.max(np.abs(r_new))), float(np.max(np.abs(r_old))) * 0.85)

    def test_wedge_slope_interpolation_beats_midpoint(self):
        views = _wedge_views()
        occ, field, origin, spacing, _ = visual_hull._carve_volume(views, 64)
        v_new, f_new = visual_hull._surface_nets(occ, spacing, origin, field=field)
        v_old, f_old = visual_hull._surface_nets(occ, spacing, origin)
        self.assertEqual(len(f_new), len(f_old))
        sel = ((np.abs(v_new[:, 0]) < 0.45) & (np.abs(v_new[:, 2]) < 0.25)
               & (v_new[:, 1] > 0.2))
        self.assertGreater(int(sel.sum()), 30)
        e_new = v_new[sel, 1] - (0.7 + 0.6 * v_new[sel, 0])
        e_old = v_old[sel, 1] - (0.7 + 0.6 * v_old[sel, 0])
        rms_new = float(np.sqrt(np.mean(e_new ** 2)))
        rms_old = float(np.sqrt(np.mean(e_old ** 2)))
        self.assertLess(rms_new, rms_old * 0.6)
        self.assertLess(float(np.max(np.abs(e_new))), float(np.max(np.abs(e_old))) * 0.85)

    def test_cylinder_and_wedge_glb_decode_end_to_end(self):
        for views, kind in ((_cylinder_views(), "cylinder"), (_wedge_views(), "wedge")):
            height_m = 1.2
            glb, result, warnings = visual_hull.reconstruct_visual_hull(views, "low", height_m)
            verts, faces = _decode(glb, result, height_m)
            self.assertTrue(_closed_manifold(verts, faces))
            self.assertGreater(_signed_volume(verts, faces), 0.0)
            self.assertEqual(result["warnings"], warnings)
            for warn in (WARN_STATIC, WARN_THREE_VIEW, WARN_VISUAL_HULL):
                self.assertIn(warn, warnings)
            if kind == "cylinder":
                sel = np.abs(verts[:, 2]) < 0.25 * height_m
                r = np.sqrt(verts[sel, 0] ** 2 + (verts[sel, 1] - 0.5 * height_m) ** 2)
                self.assertLess(float(np.max(np.abs(r - 0.5 * height_m))), 0.08 * height_m)
            else:
                sel = ((np.abs(verts[:, 0]) < 0.42 * height_m)
                       & (np.abs(verts[:, 2]) < 0.22 * height_m)
                       & (verts[:, 1] > 0.25 * height_m))
                plane = height_m * (0.7 + 0.6 * verts[sel, 0] / height_m)
                rms = float(np.sqrt(np.mean((verts[sel, 1] - plane) ** 2)))
                self.assertLess(rms, 0.04 * height_m)

    def test_hollow_ring_preserves_inferred_through_hole(self):
        views = _disk_views_with_holes([(0.0, 0.5, 0.2)], [(0.0, 0.5, 0.2)])
        height_m = 1.0
        glb, result, warnings = visual_hull.reconstruct_visual_hull(views, "low", height_m)
        verts, faces = _decode(glb, result, height_m)
        self.assertTrue(_closed_manifold(verts, faces))
        volume = _signed_volume(verts, faces)
        self.assertGreater(volume, 0.0)
        self.assertEqual(result["warnings"], warnings)
        self.assertIn(visual_hull.WARN_HOLE_INFERRED, result["warnings"])
        self.assertIn("推断", visual_hull.WARN_HOLE_INFERRED)
        self.assertFalse(_ray_hits_z(verts, faces, 0.0, 0.5 * height_m))
        r = np.sqrt(verts[:, 0] ** 2 + (verts[:, 1] - 0.5 * height_m) ** 2)
        self.assertGreater(float(r.min()), 0.6 * 0.2 * height_m)
        self.assertLess(float(r.min()), 1.35 * 0.2 * height_m)
        expected = np.pi * (0.5 ** 2 - 0.2 ** 2) * 0.5 * height_m ** 3
        self.assertGreater(volume, expected * 0.70)
        self.assertLess(volume, expected * 1.25)

    def test_single_sided_and_misaligned_white_not_carved(self):
        height_m = 1.0
        cases = [
            _disk_views_with_holes([(0.0, 0.5, 0.2)], []),
            _disk_views_with_holes([(0.15, 0.5, 0.1)], [(0.15, 0.5, 0.1)]),
        ]
        for views in cases:
            glb, result, _ = visual_hull.reconstruct_visual_hull(views, "low", height_m)
            verts, faces = _decode(glb, result, height_m)
            self.assertNotIn(visual_hull.WARN_HOLE_INFERRED, result["warnings"])
            self.assertTrue(_ray_hits_z(verts, faces, 0.0, 0.5 * height_m))

    def test_mirrored_off_center_hole_is_carved(self):
        views = _disk_views_with_holes([(0.15, 0.5, 0.1)], [(-0.15, 0.5, 0.1)])
        height_m = 1.0
        glb, result, _ = visual_hull.reconstruct_visual_hull(views, "low", height_m)
        verts, faces = _decode(glb, result, height_m)
        self.assertIn(visual_hull.WARN_HOLE_INFERRED, result["warnings"])
        self.assertFalse(_ray_hits_z(verts, faces, 0.15 * height_m, 0.5 * height_m))
        self.assertTrue(_ray_hits_z(verts, faces, -0.15 * height_m, 0.5 * height_m))

    def test_hole_area_protection_rejects_tiny_and_oversized(self):
        height_m = 1.0
        for radius in (0.008, 0.32):
            views = _disk_views_with_holes([(0.0, 0.5, radius)], [(0.0, 0.5, radius)])
            glb, result, _ = visual_hull.reconstruct_visual_hull(views, "low", height_m)
            verts, faces = _decode(glb, result, height_m)
            self.assertNotIn(visual_hull.WARN_HOLE_INFERRED, result["warnings"])
            self.assertTrue(_ray_hits_z(verts, faces, 0.0, 0.5 * height_m))

    def test_large_view_sdf_is_resolution_bounded(self):
        h, w = 1400, 1100
        yy, xx = np.ogrid[0:h, 0:w]
        mask = (xx - w / 2.0) ** 2 + (yy - h / 2.0) ** 2 <= (h * 0.3) ** 2
        rgb = np.full((h, w, 3), 255, dtype=np.uint8)
        rgb[mask] = (120, 80, 60)
        ys, xs = np.nonzero(mask)
        x0, x1, y0, y1 = int(xs.min()), int(xs.max()), int(ys.min()), int(ys.max())
        view = View(key="front", rgb=rgb, mask=mask, x0=x0, y0=y0, x1=x1, y1=y1,
                    cx=(x0 + x1) / 2.0, bottom=float(y1), height=float(y1 - y0))
        sdf, sx, sy = visual_hull._view_sdf(view)
        self.assertLessEqual(max(sdf.shape), visual_hull.SDF_MAX_SIDE)
        self.assertLessEqual(sdf.size, visual_hull.SDF_MAX_PIXELS)
        self.assertTrue(np.isfinite(sdf).all())
        self.assertAlmostEqual(sx, sdf.shape[1] / float(w), places=6)
        self.assertAlmostEqual(sy, sdf.shape[0] / float(h), places=6)

    def test_disconnected_component_warning_is_returned(self):
        u, v = _uv()
        big = (u + 0.15) ** 2 + (v - 0.5) ** 2 <= 0.25 + 1e-6
        small = (u - 0.55) ** 2 + (v - 0.5) ** 2 <= 0.13 ** 2 + 1e-6
        front = big | small
        rect = (np.abs(u) <= 0.3 + 1e-6) & (v >= -1e-6) & (v <= 1.0 + 1e-6)
        views = _views(front, rect, np.fliplr(front), warnings=["输入视图提示"])
        glb, result, warnings = visual_hull.reconstruct_visual_hull(views, "low", 1.0)
        _decode(glb, result, 1.0)
        self.assertIn("输入视图提示", result["warnings"])
        self.assertIn(visual_hull.WARN_COMPONENT_REMOVED, result["warnings"])
        self.assertEqual(result["warnings"], warnings)
        occ, origin, spacing = visual_hull._carve_occupancy(views, 48)
        self.assertEqual(occ.ndim, 3)
        self.assertEqual(origin.shape, (3,))
        self.assertEqual(spacing.shape, (3,))


if __name__ == "__main__":
    unittest.main()
