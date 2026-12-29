"""Synthetic tests for the single 6x5 30-panel H3 structure design sheet."""
from __future__ import annotations

import argparse
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

ENGINE_DIR = Path(__file__).resolve().parent
REPO_ROOT = ENGINE_DIR.parents[1]
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

from recon_common import ReconError  # noqa: E402
from views import load_views  # noqa: E402
import design_sheet  # noqa: E402

TMP_ROOT = REPO_ROOT / "tmp" / "mvsolve"
STRUCTURE_ERROR = "需要一张6列×5行的30格结构设计稿"
MARKER = (250, 0, 250)

PALETTE = {
    "front": (150, 70, 160),
    "left": (60, 150, 170),
    "back": (130, 130, 60),
    "right": (180, 80, 60),
    "top": (70, 150, 80),
    "bottom": (80, 90, 170),
    "rightFrontHigh": (110, 140, 190),
    "leftBackLow": (160, 110, 70),
    "rightMidHigh": (90, 170, 140),
    "leftMidLow": (170, 90, 120),
    "midFrontHigh": (140, 160, 80),
    "midBackLow": (80, 130, 150),
    "inside": (160, 90, 60),
    "exploded": (80, 80, 80),
    "assembled": (100, 130, 70),
    "chassis": (140, 100, 120),
    "cover": (110, 120, 150),
    "fastener": (120, 90, 60),
    "longitudinal": (70, 110, 120),
    "transverse": (130, 70, 90),
    "drive": (90, 140, 100),
    "tool": (110, 90, 140),
    "axle": (60, 120, 110),
    "motion": (150, 120, 100),
    "redHigh": (220, 60, 60),
    "redLow": (210, 75, 70),
    "greenHigh": (60, 190, 80),
    "greenLow": (75, 180, 90),
    "blueHigh": (60, 100, 220),
    "blueLow": (75, 110, 210),
}

ROW_CY = [330, 995, 1660, 2325, 2990]
ROW_HEIGHTS = [420, 440, 440, 420, 440]
ROW_OFFSETS = [0, -30, 20, -25, 15]
COL_STARTS = [90, 935, 1780, 2625, 3470, 4315]
COL_WIDTHS = [600, 600, 600, 600, 600, 600]


def args_ns(sheet=None, front=None, left=None, back=None):
    return argparse.Namespace(sheet=sheet, front=front, left=left, back=back)


def save_png(path: Path, rgb: np.ndarray) -> Path:
    ok, buf = cv2.imencode(".png", cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR))
    if not ok:
        raise RuntimeError("png encode failed")
    path.write_bytes(buf.tobytes())
    return path


def structure_gallery(width: int, height: int, front_back_different: bool = False) -> np.ndarray:
    rgb = np.full((height, width, 3), 255, dtype=np.uint8)
    sx, sy = width / 5120.0, height / 3328.0

    def rect(x0, y0, x1, y1, color):
        px0 = max(0, int(round(x0 * sx)))
        py0 = max(0, int(round(y0 * sy)))
        px1 = min(width, max(px0 + 1, int(round(x1 * sx))))
        py1 = min(height, max(py0 + 1, int(round(y1 * sy))))
        cv2.rectangle(rgb, (px0, py0), (px1 - 1, py1 - 1), color, -1)

    def inner(cx, cy, w, h, color):
        ic = tuple(min(255, c + 55) for c in color)
        rect(cx - 0.16 * w, cy - 0.08 * h, cx + 0.16 * w, cy + 0.08 * h, ic)

    high_keys = ("rightFrontHigh", "redHigh", "greenHigh", "blueHigh")
    low_keys = ("leftBackLow", "redLow", "greenLow", "blueLow")
    for r, row_keys in enumerate(design_sheet.ROW_KEYS):
        cy = ROW_CY[r]
        h = ROW_HEIGHTS[r]
        for c, key in enumerate(row_keys):
            cx = COL_STARTS[c] + ROW_OFFSETS[r] + COL_WIDTHS[c] / 2.0
            w = COL_WIDTHS[c]
            color = PALETTE[key]
            x0, x1 = cx - w / 2.0, cx + w / 2.0
            y0, y1 = cy - h / 2.0, cy + h / 2.0

            if key in high_keys:
                rect(x0, y0, x1, y1, color)
                inner(cx, cy, w, h, color)
            elif key in low_keys:
                rect(x0, y0, x1, y0 + 0.52 * h, color)
                rect(x0, y1 - 0.30 * h, x0 + 0.62 * w, y1, color)
                inner(cx, y0 + 0.26 * h, w, h, color)
            elif key in ("left", "top", "bottom", "inside"):
                rect(x0, y0, x1, y1, color)
                inner(cx, cy, w, h, color)
                rect(x1 - 0.25 * w, cy - 0.09 * h, x1 - 0.04 * w, cy + 0.09 * h, MARKER)
            elif key == "right":
                rect(x0, y0, x1, y1, color)
                inner(cx, cy, w, h, color)
                rect(x0 + 0.04 * w, cy - 0.09 * h, x0 + 0.25 * w, cy + 0.09 * h, MARKER)
            elif key == "exploded":
                rect(x0, y0, x1, y0 + 0.36 * h, color)
                rect(x0, y1 - 0.46 * h, x1, y1, color)
                inner(cx, y1 - 0.23 * h, w, h, color)
            elif key == "back" and front_back_different:
                rect(x0, cy - 0.35 * h, x1, cy - 0.21 * h, color)
                rect(x0, cy + 0.21 * h, x1, cy + 0.35 * h, color)
            elif key == "longitudinal":
                rect(x0, cy - 0.18 * h, x1, cy + 0.10 * h, color)
                rect(x0 + 0.12 * w, cy + 0.10 * h, x0 + 0.34 * w, cy + 0.34 * h, color)
                rect(x1 - 0.34 * w, cy + 0.10 * h, x1 - 0.12 * w, cy + 0.34 * h, color)
            elif key == "transverse":
                rect(cx - 0.32 * w, cy - 0.4 * h, cx + 0.32 * w, cy + 0.4 * h, color)
                rect(x0, cy - 0.2 * h, cx - 0.4 * w, cy + 0.2 * h, color)
                rect(cx + 0.4 * w, cy - 0.2 * h, x1, cy + 0.2 * h, color)
            elif key == "drive":
                for dx in (-0.28, 0.28):
                    ctr = (int(round((cx + dx * w) * sx)), int(round(cy * sy)))
                    rad = max(2, int(round(0.22 * h * sx)))
                    cv2.circle(rgb, ctr, rad, color, -1)
                rect(cx - 0.3 * w, cy - 0.06 * h, cx + 0.3 * w, cy + 0.06 * h, color)
            elif key == "tool":
                ctr = (int(round((cx - 0.18 * w) * sx)), int(round(cy * sy)))
                rad = max(2, int(round(0.22 * h * sx)))
                cv2.circle(rgb, ctr, rad, color, -1)
                rect(x0, cy - 0.07 * h, x1, cy + 0.07 * h, color)
            elif key == "axle":
                rect(x0, cy - 0.05 * h, x1, cy + 0.05 * h, color)
                rect(x0, cy - 0.16 * h, x0 + 0.14 * w, cy + 0.16 * h, color)
                rect(x1 - 0.14 * w, cy - 0.16 * h, x1, cy + 0.16 * h, color)
            else:
                rect(x0, y0, x1, y1, color)
                inner(cx, cy, w, h, color)
    return rgb


def wrong_grid(width: int, height: int, rows: int, cols: int,
               missing=(), extra: bool = False, row_shift=None) -> np.ndarray:
    rgb = np.full((height, width, 3), 255, dtype=np.uint8)
    mx, my = 0.1 * width, 0.06 * height
    cell_w = (width - 2 * mx) / cols
    cell_h = (height - 2 * my) / rows
    colors = list(PALETTE.values())
    missing = set(missing)
    for r in range(rows):
        for c in range(cols):
            if (r, c) in missing:
                continue
            cx = mx + (c + 0.5) * cell_w
            if row_shift is not None and r == row_shift[0]:
                cx += row_shift[1] * cell_w
            cy = my + (r + 0.5) * cell_h
            bw, bh = 0.62 * cell_w, 0.62 * cell_h
            color = colors[(r * cols + c) % len(colors)]
            cv2.rectangle(rgb, (int(cx - bw / 2), int(cy - bh / 2)),
                          (int(cx + bw / 2), int(cy + bh / 2)), color, -1)
    if extra:
        cy = my + 0.5 * cell_h
        cv2.rectangle(rgb, (int(0.025 * width), int(cy - 0.25 * cell_h)),
                      (int(0.09 * width), int(cy + 0.25 * cell_h)), (190, 80, 80), -1)
    return rgb


def dominant_color(view) -> tuple:
    pixels = view.rgb[view.mask].reshape(-1, 3)
    colors, counts = np.unique(pixels, axis=0, return_counts=True)
    return tuple(int(v) for v in colors[int(counts.argmax())])


def marker_relative(view, color=MARKER):
    diff = np.abs(view.rgb.astype(np.int16) - np.array(color, dtype=np.int16))
    sel = np.all(diff <= 8, axis=2)
    if not sel.any():
        raise AssertionError("marker missing")
    ys, xs = np.nonzero(sel)
    rx = (float(xs.mean()) - view.x0) / max(1.0, float(view.x1 - view.x0))
    ry = (float(ys.mean()) - view.y0) / max(1.0, float(view.y1 - view.y0))
    return rx, ry


class DesignSheetTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        TMP_ROOT.mkdir(parents=True, exist_ok=True)
        cls.tmpdir = Path(tempfile.mkdtemp(prefix="design-sheet-test-", dir=str(TMP_ROOT)))

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmpdir, ignore_errors=True)

    def test_h3_5120x3328_landscape_30_panel_split_keys_and_orientation(self):
        rgb = structure_gallery(5120, 3328)
        path = save_png(self.tmpdir / "h3-30.png", rgb)
        self.assertEqual(design_sheet.H3_SHEET_SIZE, (5120, 3328))
        self.assertEqual(design_sheet.H3_SHEET_PIXELS, 5120 * 3328)
        self.assertGreater(design_sheet.H3_SHEET_PIXELS, 16_000_000)
        self.assertTrue(design_sheet.is_h3_sheet_size(5120, 3328))
        self.assertFalse(design_sheet.is_h3_sheet_size(3328, 5120))
        self.assertEqual((design_sheet.STRUCTURE_ROWS, design_sheet.STRUCTURE_COLS), (5, 6))
        self.assertEqual(design_sheet.ROW_KEYS, (
            ("front", "left", "back", "right", "top", "bottom"),
            ("rightFrontHigh", "leftBackLow", "rightMidHigh", "leftMidLow",
             "midFrontHigh", "midBackLow"),
            ("inside", "exploded", "assembled", "chassis", "cover", "fastener"),
            ("longitudinal", "transverse", "drive", "tool", "axle", "motion"),
            ("redHigh", "redLow", "greenHigh", "greenLow", "blueHigh", "blueLow"),
        ))
        self.assertEqual(design_sheet.VIEW_KEYS, ("front", "left", "back"))

        layout = design_sheet.detect_structure_layout(rgb)
        self.assertEqual(len(layout), 30)
        self.assertEqual(tuple(layout.keys()), design_sheet.ALL_KEYS)
        keys = list(layout)
        for i, a in enumerate(keys):
            ax0, ay0, ax1, ay1 = layout[a]
            self.assertTrue(0 <= ax0 < ax1 <= 5120 and 0 <= ay0 < ay1 <= 3328)
            for b in keys[i + 1:]:
                bx0, by0, bx1, by1 = layout[b]
                self.assertFalse(ax0 < bx1 and bx0 < ax1 and ay0 < by1 and by0 < ay1)

        loaded = load_views(args_ns(sheet=str(path)), require_structure=True)
        self.assertEqual(set(loaded.views.keys()), {"front", "left", "back"})
        self.assertIsNotNone(loaded.plans)
        self.assertEqual(set(loaded.plans.keys()), set(design_sheet.PLAN_KEYS))
        self.assertEqual(len(loaded.plans), 27)
        self.assertEqual(len(loaded.views), 3)
        for key in design_sheet.PLAN_KEYS:
            self.assertNotIn(key, loaded.views)
        for key in ("right", "top", "bottom", "rightFrontHigh", "leftBackLow",
                    "rightMidHigh", "leftMidLow", "midFrontHigh", "midBackLow",
                    "inside", "exploded", "assembled", "chassis", "cover", "fastener",
                    "longitudinal", "transverse", "drive", "tool", "axle", "motion",
                    "redHigh", "redLow", "greenHigh", "greenLow", "blueHigh", "blueLow"):
            self.assertIn(key, loaded.plans)

        every = dict(loaded.views)
        every.update(loaded.plans)
        self.assertEqual(set(every.keys()), set(design_sheet.ALL_KEYS))
        for key, view in every.items():
            self.assertEqual(view.key, key)
            self.assertEqual(view.mask.shape, view.rgb.shape[:2])
            self.assertTrue(view.mask.any())
            self.assertGreater(view.x0, 0)
            self.assertGreater(view.y0, 0)
            self.assertLess(view.x1, view.rgb.shape[1])
            self.assertLess(view.y1, view.rgb.shape[0])
            self.assertEqual(dominant_color(view), PALETTE[key], key)

        # Row 1: left faces head-right, right faces head-left, top/bottom stay
        # head-right without any rotation or flip.
        left = loaded.views["left"]
        rx, ry = marker_relative(left)
        self.assertGreater(rx, 0.68)
        self.assertGreater(ry, 0.25)
        self.assertLess(ry, 0.75)
        for key in ("top", "bottom"):
            plan = loaded.plans[key]
            self.assertGreater(plan.x1 - plan.x0, plan.height, key)
            rx, ry = marker_relative(plan)
            self.assertGreater(rx, 0.68, key)
            self.assertGreater(ry, 0.25, key)
            self.assertLess(ry, 0.75, key)
        right = loaded.plans["right"]
        rx, ry = marker_relative(right)
        self.assertLess(rx, 0.32)
        self.assertGreater(ry, 0.25)
        self.assertLess(ry, 0.75)
        inside = loaded.plans["inside"]
        self.assertGreater(inside.x1 - inside.x0, inside.height)
        rx, ry = marker_relative(inside)
        self.assertGreater(rx, 0.68)
        self.assertGreater(ry, 0.25)
        self.assertLess(ry, 0.75)

        # Row 5 skins share the silhouette of the high/low diagonal views but
        # only change shell colour and never enter views.
        high_ref = loaded.plans["rightFrontHigh"]
        low_ref = loaded.plans["leftBackLow"]
        for key in ("redHigh", "greenHigh", "blueHigh"):
            skin = loaded.plans[key]
            self.assertAlmostEqual(skin.height, high_ref.height,
                                   delta=max(3.0, 0.03 * high_ref.height))
            self.assertAlmostEqual(skin.x1 - skin.x0, high_ref.x1 - high_ref.x0,
                                   delta=max(3.0, 0.03 * (high_ref.x1 - high_ref.x0)))
            self.assertNotEqual(dominant_color(skin), PALETTE["rightFrontHigh"])
        for key in ("redLow", "greenLow", "blueLow"):
            skin = loaded.plans[key]
            self.assertAlmostEqual(skin.height, low_ref.height,
                                   delta=max(3.0, 0.03 * low_ref.height))
            self.assertAlmostEqual(skin.x1 - skin.x0, low_ref.x1 - low_ref.x0,
                                   delta=max(3.0, 0.03 * (low_ref.x1 - low_ref.x0)))
            self.assertNotEqual(dominant_color(skin), PALETTE["leftBackLow"])
        self.assertTrue(any("30格" in w and "设计稿" in w for w in loaded.warnings))
        self.assertTrue(any("换肤" in w for w in loaded.warnings))

    def test_adaptive_comparison_keeps_explainable_warnings(self):
        rgb = structure_gallery(2048, 1331, front_back_different=True)
        path = save_png(self.tmpdir / "adaptive-30.png", rgb)
        loaded = load_views(args_ns(sheet=str(path)), require_structure=True)
        self.assertEqual(set(loaded.plans.keys()), set(design_sheet.PLAN_KEYS))
        joined = " ".join(loaded.warnings)
        self.assertIn("高度差异较大", joined)
        self.assertIn("IoU", joined)
        self.assertTrue(any("30格" in w for w in loaded.warnings))

    def test_legacy_single_row_sheet_works_only_without_structure_requirement(self):
        width, height = 1280, 480
        rgb = np.full((height, width, 3), 255, dtype=np.uint8)
        bounds = [int(round(i * width / 3.0)) for i in range(4)]
        for i, color in enumerate(((180, 80, 60), (70, 150, 90), (60, 100, 180))):
            cx = (bounds[i] + bounds[i + 1]) // 2
            half = 70 if i != 1 else 48
            cv2.rectangle(rgb, (cx - half, 140), (cx + half, 400), color, -1)
        path = save_png(self.tmpdir / "legacy-three.png", rgb)
        loaded = load_views(args_ns(sheet=str(path)))
        self.assertEqual(set(loaded.views.keys()), {"front", "left", "back"})
        self.assertIsNone(loaded.plans)
        self.assertFalse(any("设计稿" in w for w in loaded.warnings))
        with self.assertRaises(ReconError) as ctx:
            load_views(args_ns(sheet=str(path)), require_structure=True)
        self.assertIn(STRUCTURE_ERROR, ctx.exception.message)

    def test_separate_files_work_legacy_but_rejected_as_structure(self):
        paths = {}
        for key, color, half in (("front", (180, 80, 60), 60),
                                 ("left", (70, 150, 90), 45),
                                 ("back", (60, 100, 180), 60)):
            panel = np.full((320, 320, 3), 255, dtype=np.uint8)
            cv2.rectangle(panel, (160 - half, 70), (160 + half, 250), color, -1)
            paths[key] = save_png(self.tmpdir / f"legacy-{key}.png", panel)
        loaded = load_views(args_ns(front=str(paths["front"]), left=str(paths["left"]),
                                    back=str(paths["back"])))
        self.assertEqual(set(loaded.views.keys()), {"front", "left", "back"})
        self.assertIsNone(loaded.plans)
        with self.assertRaises(ReconError) as ctx:
            load_views(args_ns(front=str(paths["front"]), left=str(paths["left"]),
                               back=str(paths["back"])), require_structure=True)
        self.assertIn(STRUCTURE_ERROR, ctx.exception.message)

    def test_old_six_nine_and_24_grids_are_eliminated(self):
        for name, rgb in (
            ("nine", wrong_grid(1000, 1400, 3, 3)),
            ("six", wrong_grid(1200, 900, 2, 3)),
            ("old24", wrong_grid(1100, 1650, 6, 4)),
        ):
            path = save_png(self.tmpdir / f"{name}.png", rgb)
            for require in (False, True):
                with self.assertRaises(ReconError) as ctx:
                    load_views(args_ns(sheet=str(path)), require_structure=require)
                self.assertIn(STRUCTURE_ERROR, ctx.exception.message, f"{name}:{require}")

    def test_incomplete_empty_or_extra_30_layouts_rejected(self):
        cases = (
            ("four-rows", wrong_grid(1200, 1000, 4, 6)),
            ("five-cols", wrong_grid(1200, 1000, 5, 5)),
            ("missing", wrong_grid(1300, 1100, 5, 6, missing={(2, 3)})),
            ("empty-corner", wrong_grid(1300, 1100, 5, 6, missing={(0, 0)})),
            ("extra", wrong_grid(1300, 1100, 5, 6, extra=True)),
        )
        for name, rgb in cases:
            path = save_png(self.tmpdir / f"{name}.png", rgb)
            with self.assertRaises(ReconError) as ctx:
                load_views(args_ns(sheet=str(path)), require_structure=True)
            self.assertIn(STRUCTURE_ERROR, ctx.exception.message, name)

    def test_misaligned_rows_rejected_instead_of_relabelled(self):
        for name, shift in (("half-cell", (1, 0.5)), ("full-cell", (4, 1.0))):
            rgb = wrong_grid(1300, 1100, 5, 6, row_shift=shift)
            path = save_png(self.tmpdir / f"misaligned-{name}.png", rgb)
            for require in (False, True):
                with self.assertRaises(ReconError) as ctx:
                    load_views(args_ns(sheet=str(path)), require_structure=require)
                self.assertIn(STRUCTURE_ERROR, ctx.exception.message, f"{name}:{require}")

    def test_blank_and_single_row_h3_sheets_never_fall_back(self):
        blank = np.full((3328, 5120, 3), 255, dtype=np.uint8)
        blank_path = save_png(self.tmpdir / "h3-blank.png", blank)
        for require in (True, False):
            with self.assertRaises(ReconError) as ctx:
                load_views(args_ns(sheet=str(blank_path)), require_structure=require)
            self.assertIn(STRUCTURE_ERROR, ctx.exception.message, str(require))
        rgb = wrong_grid(5120, 3328, 1, 3)
        path = save_png(self.tmpdir / "h3-single-row.png", rgb)
        for require in (True, False):
            with self.assertRaises(ReconError) as ctx:
                load_views(args_ns(sheet=str(path)), require_structure=require)
            self.assertIn(STRUCTURE_ERROR, ctx.exception.message, str(require))


if __name__ == "__main__":
    unittest.main()
