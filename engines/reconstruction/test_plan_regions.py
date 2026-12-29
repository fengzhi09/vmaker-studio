"""Synthetic offline tests for plan_regions (no images/user data required)."""
from __future__ import annotations

import sys
import types
import unittest
from pathlib import Path

import cv2
import numpy as np

ENGINE_DIR = Path(__file__).resolve().parent
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

from plan_regions import plan_regions  # noqa: E402


def _view(key, rgb):
    arr = rgb.astype(np.int16)
    mn, mx = arr.min(axis=2), arr.max(axis=2)
    fg = ~((mn >= 240) & ((mx - mn) <= 18))
    n, labels, stats, _ = cv2.connectedComponentsWithStats(fg.astype(np.uint8), connectivity=8)
    keep = np.zeros_like(fg)
    for i in range(1, n):
        if int(stats[i, cv2.CC_STAT_AREA]) >= 32:
            keep |= labels == i
    ys, xs = np.nonzero(keep)
    x0, x1, y0, y1 = int(xs.min()), int(xs.max()), int(ys.min()), int(ys.max())
    return types.SimpleNamespace(
        key=key, rgb=rgb, mask=keep, x0=x0, y0=y0, x1=x1, y1=y1,
        cx=(x0 + x1) / 2.0, bottom=float(y1), height=float(y1 - y0),
    )


def _base(w=420, h=340, plate=(190, 190, 190)):
    img = np.full((h, w, 3), 255, dtype=np.uint8)
    cv2.rectangle(img, (20, 20), (w - 21, h - 21), plate, -1)
    return img


def _inside_sheet():
    img = _base()
    # two-tone same-hue vertical bar
    cv2.rectangle(img, (80, 80), (100, 260), (250, 165, 45), -1)
    cv2.rectangle(img, (101, 80), (120, 260), (220, 130, 25), -1)
    # blue horizontal bar
    cv2.rectangle(img, (160, 90), (360, 125), (70, 140, 235), -1)
    cv2.rectangle(img, (160, 126), (360, 140), (50, 115, 205), -1)
    # fan: cyan circle sliced by thin gaps + alternating shades
    cx, cy, r = 270, 235, 50
    cv2.circle(img, (cx, cy), r, (35, 155, 165), -1)
    for k in range(6):
        a0, a1 = k * np.pi / 3.0, (k + 1) * np.pi / 3.0
        pts = np.array([[cx, cy], [cx + r * np.cos(a0), cy + r * np.sin(a0)],
                        [cx + r * np.cos(a1), cy + r * np.sin(a1)]], dtype=np.int32)
        if k % 2:
            cv2.fillPoly(img, [pts], (55, 175, 185))
    for k in range(3):
        ang = k * np.pi / 3.0
        dx, dy = int(round(44 * np.cos(ang))), int(round(44 * np.sin(ang)))
        cv2.line(img, (cx - dx, cy - dy), (cx + dx, cy + dy), (255, 255, 255), 3)
    return _view("inside", img)


def _bottom_sheet(horizontal=True):
    img = _base(420, 340, (200, 200, 200))
    if horizontal:
        cv2.rectangle(img, (70, 110), (350, 134), (255, 110, 30), -1)
        cv2.rectangle(img, (70, 176), (350, 200), (215, 80, 20), -1)
    else:
        img = img.transpose(1, 0, 2).copy()
        cv2.circle(img, (210, 170), 4, (40, 40, 40), -1)
    return _view("bottom", img)


def _single_roller_sheet(style="curved"):
    img = _base(420, 340, (200, 200, 200))
    x0, x1, y0, y1 = 60, 360, 130, 180
    mid = (y0 + y1) / 2.0
    half = (y1 - y0) / 2.0
    if style == "curved":
        for y in range(y0, y1 + 1):
            u = (y - mid) / half
            shade = 0.55 + 0.55 * max(0.0, 1.0 - u * u)
            row = np.clip(np.array([240, 112, 32]) * shade, 0, 255).astype(np.uint8)
            img[y, x0:x1 + 1] = row
        for x in range(x0, x1 + 1, 4):
            col = np.clip(img[y0:y1 + 1, x].astype(np.float32) * 0.75, 0, 255).astype(np.uint8)
            img[y0:y1 + 1, x] = col
    else:
        cv2.rectangle(img, (x0, y0), (x1, y1), (240, 112, 32), -1)
        if style == "striped":
            for x in range(x0, x1 + 1, 4):
                cv2.line(img, (x, y0), (x, y1), (190, 88, 25), 1)
    return _view("bottom", img)


def _ring_sheet():
    """Bright two-tone ring around a dark radial fan, inside a bright plate."""
    img = np.full((360, 460, 3), 255, dtype=np.uint8)
    cv2.rectangle(img, (20, 20), (439, 339), (225, 225, 225), -1)
    cv2.rectangle(img, (85, 55), (375, 305), (28, 42, 40), -1)
    cx, cy, outer, inner = 230, 180, 110, 95
    # hue-split halves keep the legacy per-hue pass from forming a solid disc
    cv2.circle(img, (cx, cy), outer, (80, 180, 240), -1)
    cv2.ellipse(img, (cx, cy), (outer, outer), 0, 90, 270, (120, 220, 140), -1)
    cv2.circle(img, (cx, cy), inner, (28, 42, 40), -1)
    for k in range(8):
        ang = k * np.pi / 4.0
        cv2.line(img,
                 (cx + int(round(12 * np.cos(ang))), cy + int(round(12 * np.sin(ang)))),
                 (cx + int(round((inner - 4) * np.cos(ang))), cy + int(round((inner - 4) * np.sin(ang)))),
                 (33, 44, 42), 3)
    cv2.circle(img, (cx, cy), 10, (31, 43, 41), -1)
    return _view("inside", img)


def _top_sheet():
    img = np.full((340, 420, 3), 255, dtype=np.uint8)
    cv2.rectangle(img, (30, 30), (389, 309), (232, 232, 232), -1)
    cv2.circle(img, (210, 170), 45, (55, 55, 55), -1)
    return _view("top", img)


class PlanRegionsTest(unittest.TestCase):
    def test_inside_finds_two_bars_and_whole_fan(self):
        regs = plan_regions(_inside_sheet(), "inside")
        self.assertEqual([r["shape"] for r in regs].count("circle"), 1)
        self.assertEqual([r["shape"] for r in regs].count("rect"), 2)
        self.assertNotIn("roller", [r["shape"] for r in regs])
        self.assertEqual(len(regs), 3)
        self.assertEqual([r["area"] for r in regs],
                         sorted([r["area"] for r in regs], reverse=True))
        fan = next(r for r in regs if r["shape"] == "circle")
        self.assertAlmostEqual(fan["u"], 270, delta=6)
        self.assertAlmostEqual(fan["v"], 235, delta=6)
        self.assertGreater(fan["width"], 80)
        self.assertGreater(fan["height"], 80)
        orange = next(r for r in regs if r["color"].startswith("#f"))
        self.assertAlmostEqual(orange["u"], 100.5, delta=3)
        self.assertAlmostEqual(orange["v"], 170, delta=3)
        self.assertGreater(orange["height"], orange["width"])

    def test_bottom_parallel_bars_become_one_roller(self):
        regs = plan_regions(_bottom_sheet(True), "bottom")
        self.assertEqual(len(regs), 1)
        r = regs[0]
        self.assertEqual(r["shape"], "roller")
        self.assertAlmostEqual(r["u"], 210.5, delta=3)
        self.assertAlmostEqual(r["v"], 155, delta=3)
        self.assertAlmostEqual(r["width"], 281, delta=4)
        self.assertAlmostEqual(r["height"], 91, delta=4)
        self.assertGreater(r["area"], 13000)
        self.assertLess(r["area"], 16000)
        self.assertRegex(r["color"], r"^#[0-9a-f]{6}$")

    def test_top_white_plate_dark_disk_fallback(self):
        regs = plan_regions(_top_sheet(), "top")
        self.assertEqual(len(regs), 1)
        r = regs[0]
        self.assertEqual(r["shape"], "circle")
        self.assertAlmostEqual(r["u"], 210, delta=4)
        self.assertAlmostEqual(r["v"], 170, delta=4)
        self.assertAlmostEqual(r["width"], 91, delta=5)
        self.assertLess(r["area"], 9000)
        self.assertFalse(r["color"].startswith("#e"))

    def test_large_view_coords_are_absolute_pixels(self):
        img = _base(1200, 900, (200, 200, 200))
        cv2.rectangle(img, (200, 400), (999, 519), (60, 130, 230), -1)
        regs = plan_regions(_view("inside", img), "inside")
        bar = next(r for r in regs if r["shape"] == "rect")
        self.assertAlmostEqual(bar["u"], 600, delta=4)
        self.assertAlmostEqual(bar["v"], 460, delta=4)
        self.assertAlmostEqual(bar["width"], 800, delta=8)
        self.assertAlmostEqual(bar["height"], 120, delta=6)
        self.assertAlmostEqual(bar["area"], 96000, delta=5000)

    def test_inside_bright_ring_around_dark_fan(self):
        regs = plan_regions(_ring_sheet(), "inside")
        self.assertEqual(len(regs), 1)
        r = regs[0]
        self.assertEqual(r["shape"], "circle")
        self.assertAlmostEqual(r["u"], 230, delta=6)
        self.assertAlmostEqual(r["v"], 180, delta=6)
        self.assertAlmostEqual(r["width"], 221, delta=10)
        self.assertAlmostEqual(r["height"], 221, delta=10)
        rgb = [int(r["color"][i:i + 2], 16) for i in (1, 3, 5)]
        self.assertGreater(max(rgb), 150)
        self.assertLessEqual(min(rgb), max(rgb) - 40)

    def test_bottom_single_curved_roller(self):
        regs = plan_regions(_single_roller_sheet("curved"), "bottom")
        self.assertEqual(len(regs), 1)
        r = regs[0]
        self.assertEqual(r["shape"], "roller")
        self.assertAlmostEqual(r["u"], 210.5, delta=4)
        self.assertAlmostEqual(r["v"], 155, delta=4)
        self.assertAlmostEqual(r["width"], 301, delta=5)
        self.assertAlmostEqual(r["height"], 51, delta=4)

    def test_bottom_flat_strip_stays_rect(self):
        for style in ("flat", "striped"):
            with self.subTest(style=style):
                regs = plan_regions(_single_roller_sheet(style), "bottom")
                self.assertEqual(len(regs), 1)
                self.assertEqual(regs[0]["shape"], "rect")
                self.assertAlmostEqual(regs[0]["width"], 301, delta=5)

    def test_invalid_kind(self):
        with self.assertRaises(ValueError):
            plan_regions(_inside_sheet(), "side")


if __name__ == "__main__":
    unittest.main()
