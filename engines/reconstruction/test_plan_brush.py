"""Offline synthetic tests for front-view brush recovery in plan_brush."""
from __future__ import annotations

import math
import sys
import types
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

ENGINE_DIR = Path(__file__).resolve().parent
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import plan_brush  # noqa: E402

PANEL_W, PANEL_H = 640, 420
GROUND = 360.0
HEIGHT = 320.0
RADIUS = 64.0


def _render(centers, radius=RADIUS, cy=None, bg=250, ring=(140, 140, 140),
            ring_frac=0.92, spokes=18, spoke_duty=0.15, core=(210, 210, 210),
            core_frac=0.34, with_spokes=True, with_core=True):
    if cy is None:
        cy = GROUND - radius
    img = np.full((PANEL_H, PANEL_W, 3), bg, np.uint8)
    yy, xx = np.ogrid[:PANEL_H, :PANEL_W]
    for cx in centers:
        dist = np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2)
        ang = np.arctan2(yy - cy, xx - cx) % (2.0 * math.pi)
        disk = dist <= radius
        gray = np.full(dist.shape, 22.0, np.float32)
        if with_spokes:
            period = 2.0 * math.pi / spokes
            spoke = (ang % period) < spoke_duty * period
            gray = np.where(spoke, 80.0, 15.0).astype(np.float32)
        rgb = np.stack((gray, gray, gray), axis=-1)
        if ring is not None:
            rgb[disk & (dist >= ring_frac * radius)] = np.asarray(ring, np.float32)
        if with_core:
            rgb[dist <= core_frac * radius] = np.asarray(core, np.float32)
        img[disk] = rgb[disk].astype(np.uint8)
    return img


def _view(img):
    mask = np.ones(img.shape[:2], dtype=bool)
    return types.SimpleNamespace(
        rgb=img, mask=mask, height=HEIGHT, bottom=GROUND,
        x0=20.0, y0=40.0, x1=620.0, y1=GROUND)


class PlanBrushTests(unittest.TestCase):
    def test_fallback_recovers_two_brushes_aligned_to_support_plane(self):
        view = _view(_render((180.0, 420.0)))
        prep = plan_brush._prepare(view)
        self.assertIsNotNone(prep)
        centers = plan_brush._hough_centers(prep)
        self.assertEqual(len(centers), 2)
        for cx, cy in centers:
            self.assertLess(plan_brush._boundary_radius(prep["gray"], cx, cy), 0.5 * RADIUS)
        obs, warnings = plan_brush.recover_brushes({"front": view}, [])
        brushes = sorted([o for o in obs if o.get("kind") == "brush"], key=lambda o: o["u"])
        self.assertEqual(len(brushes), 2)
        self.assertAlmostEqual(brushes[0]["u"], 180.0, delta=1.5)
        self.assertAlmostEqual(brushes[1]["u"], 420.0, delta=1.5)
        for brush in brushes:
            self.assertEqual(brush["view"], "front")
            self.assertAlmostEqual(brush["v"] + brush["r"], GROUND, places=4)
            self.assertGreater(brush["r"], 60.0)
        self.assertTrue(any("2 个接地刷盘" in w for w in warnings))

    def test_original_boundary_radius_path_preserved(self):
        view = _view(_render((180.0, 420.0), ring=(15, 15, 15)))
        prep = plan_brush._prepare(view)
        centers = plan_brush._hough_centers(prep)
        self.assertEqual(len(centers), 2)
        cx, cy = centers[0]
        boundary = plan_brush._boundary_radius(prep["gray"], cx, cy)
        self.assertIsNotNone(boundary)
        self.assertGreater(boundary, 0.9 * RADIUS)
        self.assertIsNotNone(plan_brush._verify(prep, cx, cy, boundary))
        obs, _warnings = plan_brush.recover_brushes({"front": view}, [])
        brushes = [o for o in obs if o.get("kind") == "brush"]
        self.assertEqual(len(brushes), 2)
        self.assertGreater(brushes[0]["r"], 60.0)

    def test_fallback_tries_scales_and_snaps_radius_to_ground(self):
        view = _view(_render((180.0,)))
        prep = plan_brush._prepare(view)
        cx, cy = plan_brush._hough_centers(prep)[0]
        r0 = float(prep["bottom"]) - cy
        seen = []

        def fake_verify(_prep, _cx, _cy, r):
            seen.append(round(r / r0, 4))
            if abs(r / r0 - 1.03) < 1e-6:
                return {"confidence": 0.75}
            return None

        with mock.patch.object(plan_brush, "_verify", side_effect=fake_verify):
            match = plan_brush._match_ground_radius(prep, cx, cy)
        self.assertIsNotNone(match)
        self.assertEqual(seen, [1.0, 0.98, 1.02, 1.03])
        radius, metrics = match
        self.assertAlmostEqual(radius, r0, places=6)
        self.assertEqual(metrics["confidence"], 0.75)

    def test_wrong_existing_wheel_kept_and_does_not_block_brushes(self):
        view = _view(_render((180.0, 420.0)))
        wrong_wheel = {"view": "front", "kind": "wheel", "u": 180.0, "v": 295.5,
                       "r": 50.0, "confidence": 0.7}
        left_wheel = {"view": "left", "kind": "wheel", "u": 152.0, "v": 335.0,
                      "r": 120.0, "confidence": 0.9}
        obs, _warnings = plan_brush.recover_brushes(
            {"front": view}, [wrong_wheel, left_wheel])
        self.assertEqual(obs[:2], [wrong_wheel, left_wheel])
        brushes = [o for o in obs if o.get("kind") == "brush"]
        self.assertEqual(len(brushes), 2)
        self.assertEqual(len([o for o in obs if o.get("kind") == "wheel"]), 2)

    def test_hough_casts_float_blur_to_uint8(self):
        view = _view(_render((180.0, 420.0)))
        prep = plan_brush._prepare(view)
        prep["blur"] = prep["blur"].astype(np.float32)
        centers = plan_brush._hough_centers(prep)
        self.assertEqual(len(centers), 2)

    def test_dark_tire_without_radial_texture_rejected(self):
        view = _view(_render((180.0, 420.0), with_spokes=False, core=(200, 200, 200)))
        obs, _warnings = plan_brush.recover_brushes({"front": view}, [])
        self.assertEqual([o for o in obs if o.get("kind") == "brush"], [])

    def test_dark_hub_without_bright_core_rejected(self):
        view = _view(_render((180.0, 420.0), with_spokes=False, core=(40, 40, 40)))
        obs, _warnings = plan_brush.recover_brushes({"front": view}, [])
        self.assertEqual([o for o in obs if o.get("kind") == "brush"], [])

    def test_saturated_lamp_core_rejected(self):
        view = _view(_render((180.0, 420.0), core=(220, 20, 20)))
        obs, _warnings = plan_brush.recover_brushes({"front": view}, [])
        self.assertEqual([o for o in obs if o.get("kind") == "brush"], [])

    def test_hovering_disk_rejected(self):
        view = _view(_render((180.0, 420.0), radius=40.0, cy=280.0))
        obs, _warnings = plan_brush.recover_brushes({"front": view}, [])
        self.assertEqual([o for o in obs if o.get("kind") == "brush"], [])

    def test_missing_outer_contour_edge_rejected(self):
        view = _view(_render((180.0, 420.0), bg=180, ring=(165, 165, 165)))
        prep = plan_brush._prepare(view)
        centers = plan_brush._hough_centers(prep)
        self.assertTrue(centers)
        cx, cy = centers[0]
        r0 = float(prep["bottom"]) - cy
        self.assertFalse(plan_brush._fallback_edge_ok(prep["gray"], cx, cy, r0))
        obs, _warnings = plan_brush.recover_brushes({"front": view}, [])
        self.assertEqual([o for o in obs if o.get("kind") == "brush"], [])


if __name__ == "__main__":
    unittest.main()
