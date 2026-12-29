"""Offline tests for dense dark-ring brush face evidence in seed_parts.

Uses only synthetic RGB discs. No network, weights, real data, or user home writes.
"""
from __future__ import annotations

import sys
import types
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import numpy as np

ENGINE_DIR = Path(__file__).resolve().parent
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import seed_parts  # noqa: E402

R = 0.12
PAD_T = 0.24 * R
RP_PX = 70.0
SIZE = 240
CENTER = SIZE / 2.0


def dense_ring_view(*, spokes: float = 35.0):
    """Bright neutral core + dark radial-textured annulus on neutral background."""
    yy, xx = np.mgrid[0:SIZE, 0:SIZE]
    dx = xx - CENTER
    dy = yy - CENTER
    rr = np.hypot(dx, dy) / RP_PX
    th = np.arctan2(dy, dx)
    lum = np.full((SIZE, SIZE), 120.0)
    core = rr <= 0.24
    lum[core] = 200.0
    ramp_in = (rr > 0.24) & (rr < 0.34)
    lum[ramp_in] = 200.0 - (rr[ramp_in] - 0.24) / 0.10 * 145.0
    ring = (rr >= 0.34) & (rr <= 0.80)
    lum[ring] = 55.0 + spokes * np.sin(40.0 * th[ring])
    ramp_out = (rr > 0.80) & (rr < 0.90)
    lum[ramp_out] = 55.0 + (rr[ramp_out] - 0.80) / 0.10 * 65.0
    gray = np.clip(np.rint(lum), 0, 255).astype(np.uint8)
    rgb = np.stack([gray, gray, gray], axis=-1)
    return SimpleNamespace(rgb=rgb)


class FaceDensityTests(unittest.TestCase):
    def _parts(self, front, observed=24):
        module = types.ModuleType("radial_count")
        module.estimate_radial_count = lambda *_args: observed
        brushes = [{"x": 0.15, "y": R, "u": CENTER, "v": CENTER, "r_px": RP_PX, "r_m": R}]
        warnings = []
        with mock.patch.dict(sys.modules, {"radial_count": module}):
            parts = seed_parts._brush_parts({"front": front}, brushes, 0.21, warnings)
        by_name = {p["name"]: p for p in parts}
        return by_name["刷盘1"], by_name["轴盖1"], by_name["刷毛1"]

    def test_dense_ring_measures_pad_and_cap_without_stretching_bristles(self):
        pad, cap, bristle = self._parts(dense_ring_view())
        pad_r = pad["size"][0] / 2.0
        self.assertGreaterEqual(pad_r, 0.78 * R)
        self.assertLessEqual(pad_r, 0.90 * R)
        self.assertAlmostEqual(pad_r, 0.87 * R, delta=0.03 * R)
        self.assertEqual(pad["color"], bristle["color"])
        self.assertAlmostEqual(pad["size"][1], PAD_T, places=6)

        cap_r = cap["size"][0] / 2.0
        self.assertAlmostEqual(cap_r, 0.29 * R, delta=0.02 * R)
        self.assertGreater(cap_r, 0.22 * R)

        length = bristle["size"][1]
        cone_d = bristle["size"][0]
        self.assertAlmostEqual(length, 0.85 * R, places=6)
        self.assertAlmostEqual(cone_d, 0.13 * R, places=6)
        self.assertAlmostEqual(bristle["size"][2], 0.13 * R, places=6)
        self.assertAlmostEqual(bristle["polarRadius"], R - 0.5 * 0.85 * R, places=6)
        self.assertAlmostEqual(bristle["polarRadius"] + 0.5 * length, R, places=6)
        self.assertLess(cone_d, PAD_T)
        self.assertGreater(PAD_T - cone_d, 0.05 * R)
        root_r = bristle["polarRadius"] - 0.5 * length
        self.assertLess(root_r, pad_r)

        gap = max(0.03 * R, 0.0005)
        pad_z = 0.21 + gap + 0.5 * PAD_T
        pad_front = pad_z + 0.5 * PAD_T
        self.assertAlmostEqual(pad["position"][2], pad_z, places=6)
        # polarTilt 90: length is radial, so the axial Z envelope uses cone_d only.
        self.assertAlmostEqual(bristle["position"][2], pad_front, places=6)
        bristle_back = bristle["position"][2] - 0.5 * cone_d
        bristle_front = bristle["position"][2] + 0.5 * cone_d
        self.assertGreater(bristle_back, pad["position"][2])
        self.assertLess(bristle_back, pad_front)
        self.assertGreater(bristle["position"][2], pad["position"][2])
        cap_front = cap["position"][2] + 0.5 * cap["size"][1]
        self.assertGreater(cap_front, bristle_front)
        # Bristle ring remains outside the bright shaft cap radius.
        inner_ring = bristle["polarRadius"] - 0.5 * cone_d
        self.assertGreater(inner_ring, cap_r)
        self.assertAlmostEqual(pad["position"][1], R, places=6)
        self.assertAlmostEqual(bristle["position"][1], R, places=6)

    def test_dense_ring_unknown_period_uses_coverage_and_radius(self):
        pad, cap, bristle = self._parts(dense_ring_view(), observed=None)
        self.assertGreaterEqual(bristle["polarCount"], 36)
        self.assertLessEqual(bristle["polarCount"], seed_parts.MAX_POLAR_COUNT)
        self.assertGreater(bristle["polarCount"], pad["polarCount"] if "polarCount" in pad else 0)

    def test_observed_count_is_respected(self):
        _pad, _cap, bristle = self._parts(dense_ring_view(), observed=24)
        self.assertEqual(bristle["polarCount"], 24)

    def test_without_dense_ring_evidence_keeps_default_brush_proportions(self):
        for front in (SimpleNamespace(rgb=None), dense_ring_view(spokes=0.0)):
            pad, cap, bristle = self._parts(front)
            self.assertAlmostEqual(pad["size"][0] / 2.0, 0.42 * R, places=6)
            self.assertAlmostEqual(cap["size"][0] / 2.0, 0.22 * R, places=6)
            self.assertAlmostEqual(bristle["size"][0], 0.13 * R, places=6)
            self.assertAlmostEqual(bristle["size"][1], 0.85 * R, places=6)
            self.assertAlmostEqual(bristle["polarRadius"], R - 0.5 * 0.85 * R, places=6)
            self.assertAlmostEqual(bristle["position"][2], pad["position"][2], places=6)
            self.assertAlmostEqual(bristle["polarRadius"] + 0.5 * bristle["size"][1], R, places=6)
            self.assertLess(bristle["size"][0], PAD_T)
            self.assertAlmostEqual(pad["position"][2], 0.21 + max(0.03 * R, 0.0005) + 0.5 * PAD_T, places=6)
            self.assertAlmostEqual(bristle["position"][1], R, places=6)


if __name__ == "__main__":
    unittest.main()
