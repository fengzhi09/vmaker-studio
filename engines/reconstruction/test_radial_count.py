"""Offline tests for deterministic radial bundle-count estimation.

All fixtures are synthetic circular brush disks drawn in memory; no project
asset, reference photo or model prediction is read.
"""
from __future__ import annotations

import math
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

import cv2
import numpy as np

ENGINE_DIR = Path(__file__).resolve().parent
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import radial_count  # noqa: E402


def _disk(count: int | None, radius: int = 80, size: int = 240,
          seed: int = 0, spokes: int | None = None,
          arc: float = 1.0, span: tuple[float, float] = (0.25, 0.88),
          blur: float = 1.0, gain: float = 1.0,
          background: int = 230, disk_color: int = 170,
          ink: int = 60) -> np.ndarray:
    """Draw an anti-aliased disk with optional radial spokes (4x supersampled)."""
    ss = 4
    canvas = np.full((size * ss, size * ss), background, np.uint8)
    center = size * ss / 2.0
    rr = radius * ss
    cv2.circle(canvas, (int(center), int(center)), int(rr), disk_color, -1,
               cv2.LINE_AA)
    if count is not None:
        for i in range(count):
            if arc < 1.0 and i >= int(round(count * arc)):
                break
            angle = 2.0 * math.pi * i / count
            inner, outer = span[0] * rr, span[1] * rr
            p0 = (int(center + inner * math.cos(angle)),
                  int(center + inner * math.sin(angle)))
            p1 = (int(center + outer * math.cos(angle)),
                  int(center + outer * math.sin(angle)))
            cv2.line(canvas, p0, p1, ink, max(1, int(rr * 0.055)), cv2.LINE_AA)
    img = cv2.resize(canvas, (size, size), interpolation=cv2.INTER_AREA)
    if blur > 0:
        img = cv2.GaussianBlur(img, (0, 0), blur)
    if gain != 1.0:
        img = np.clip(img.astype(np.float32) * gain, 0, 255).astype(np.uint8)
    return img


def _estimate(img: np.ndarray, u: float, v: float, r: float):
    return radial_count.estimate_radial_count(
        SimpleNamespace(rgb=img), u, v, r)


class RadialCountTest(unittest.TestCase):
    def test_distinct_bundle_counts(self):
        for count in (8, 12, 16, 20, 24, 30):
            with self.subTest(count=count):
                img = _disk(count)
                self.assertEqual(_estimate(img, 120.0, 120.0, 80.0), count)

    def test_brightness_compression_and_blur(self):
        for count, blur, gain, quality in (
            (10, 0.8, 0.65, 95),
            (18, 1.5, 1.0, 70),
            (26, 1.2, 1.25, 80),
            (36, 0.7, 0.85, 85),
        ):
            with self.subTest(count=count, blur=blur, gain=gain):
                img = _disk(count, blur=blur, gain=gain)
                ok, buf = cv2.imencode(
                    ".jpg", img, [int(cv2.IMWRITE_JPEG_QUALITY), quality])
                self.assertTrue(ok)
                decoded = cv2.imdecode(buf, cv2.IMREAD_COLOR)
                self.assertEqual(_estimate(decoded, 120.0, 120.0, 80.0), count)

    def test_inverted_contrast_spokes(self):
        img = _disk(16, background=20, disk_color=85, ink=225, blur=0.8)
        self.assertEqual(_estimate(img, 120.0, 120.0, 80.0), 16)

    def test_observed_center_slightly_eccentric(self):
        img = _disk(22, radius=96, size=280)
        self.assertEqual(_estimate(img, 140.0 + 0.03 * 96, 140.0 - 0.02 * 96, 96.0), 22)

    def test_rejects_uniform_and_low_resolution(self):
        self.assertIsNone(_estimate(_disk(None), 120.0, 120.0, 80.0))
        tiny = _disk(12, radius=12, size=96)
        self.assertIsNone(_estimate(tiny, 48.0, 48.0, 12.0))

    def test_rejects_noise_and_occlusion_blotches(self):
        rng = np.random.default_rng(7)
        base = _disk(None).astype(np.int16)
        noisy = np.clip(base + rng.normal(0.0, 25.0, base.shape), 0, 255)
        self.assertIsNone(_estimate(noisy.astype(np.uint8), 120.0, 120.0, 80.0))
        blotched = _disk(None)
        for _ in range(30):
            a = rng.uniform(0.0, 2.0 * math.pi)
            d = rng.uniform(0.0, 80.0)
            cv2.circle(blotched, (int(120 + d * math.cos(a)),
                                  int(120 + d * math.sin(a))),
                       int(rng.integers(4, 12)), 50, -1)
        self.assertIsNone(_estimate(blotched, 120.0, 120.0, 80.0))

    def test_rejects_truncated_arc(self):
        arc = _disk(16, arc=0.5)
        self.assertIsNone(_estimate(arc, 120.0, 120.0, 80.0))
        occluded = _disk(16)
        cv2.ellipse(occluded, (120, 120), (80, 80), 0, 0, 130, 230, -1)
        self.assertIsNone(_estimate(occluded, 120.0, 120.0, 80.0))

    def test_invalid_inputs_return_none(self):
        img = _disk(12)
        self.assertIsNone(_estimate(img, float("nan"), 120.0, 80.0))
        self.assertIsNone(_estimate(img, 120.0, 120.0, 0.0))
        self.assertIsNone(_estimate(img, 5.0, 120.0, 80.0))
        self.assertIsNone(radial_count.estimate_radial_count(
            SimpleNamespace(rgb=None), 120.0, 120.0, 80.0))


if __name__ == "__main__":
    unittest.main()
