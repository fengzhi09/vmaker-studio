"""Synthetic regression tests for narrow white gutters in the 6x5 30-panel sheet."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

import cv2
import numpy as np

ENGINE_DIR = Path(__file__).resolve().parent
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

from recon_common import ReconError  # noqa: E402
import design_sheet  # noqa: E402

WIDTH = 5120
HEIGHT = 3328
CENTERS = (460, 1260, 2060, 2860, 3660, 4460)
ROW_TOPS = (120, 770, 1420, 2070, 2720)
CELL_H = 500
DEFAULT_W = 700
NARROW_ROW = 3
NARROW_WIDTHS = (700, 700, 700, 750, 740, 740)
COLORS = (
    (180, 70, 60), (70, 150, 80), (60, 100, 170), (170, 140, 60), (150, 70, 150), (60, 150, 160),
    (120, 120, 60), (120, 60, 60), (90, 170, 90), (90, 90, 180), (180, 120, 90), (100, 160, 130),
    (160, 90, 60), (80, 80, 80), (140, 100, 120), (100, 130, 70), (70, 110, 120), (130, 70, 90),
    (90, 140, 100), (110, 90, 140), (200, 90, 90), (90, 200, 110), (90, 130, 200), (200, 170, 80),
    (160, 120, 80), (80, 160, 120), (120, 80, 160), (160, 80, 120), (80, 120, 160), (120, 160, 80),
)


def synthetic_sheet(widths=None, missing=(), shift=None, seam=None, extra=False):
    rgb = np.full((HEIGHT, WIDTH, 3), 255, dtype=np.uint8)
    shift = shift or {}

    def fill(x0, x1, y0, y1, color):
        cv2.rectangle(rgb, (int(x0), int(y0)), (int(x1) - 1, int(y1) - 1), color, -1)

    for r, top in enumerate(ROW_TOPS):
        if widths is not None:
            row_w = list(widths)
        elif r == NARROW_ROW:
            row_w = list(NARROW_WIDTHS)
        else:
            row_w = [DEFAULT_W] * 6
        for c, cx in enumerate(CENTERS):
            if (r, c) in missing:
                continue
            dx = shift.get((r, c), 0)
            w = row_w[c]
            x0, x1 = cx + dx - w // 2, cx + dx + w // 2
            color = COLORS[(r * 6 + c) % len(COLORS)]
            if seam == (r, c):
                left = cx - w // 2
                fill(left, left + 400, top, top + CELL_H, color)
                fill(left + 450, cx + w // 2, top, top + CELL_H, color)
            else:
                fill(x0, x1, top, top + CELL_H, color)
    if extra:
        fill(4930, 5040, ROW_TOPS[0], ROW_TOPS[0] + CELL_H, (190, 80, 80))
    return rgb


class NarrowGutterTests(unittest.TestCase):
    def test_narrow_row_gutters_preserve_all_30_cells(self):
        layout = design_sheet.detect_structure_layout(synthetic_sheet())
        self.assertEqual(set(layout), set(design_sheet.ALL_KEYS))
        self.assertEqual(len(layout), 30)
        for key, (x0, y0, x1, y1) in layout.items():
            self.assertTrue(0 <= x0 < x1 <= WIDTH and 0 <= y0 < y1 <= HEIGHT, key)
        keys = list(layout)
        for i, a in enumerate(keys):
            ax0, ay0, ax1, ay1 = layout[a]
            for b in keys[i + 1:]:
                bx0, by0, bx1, by1 = layout[b]
                self.assertFalse(ax0 < bx1 and bx0 < ax1 and ay0 < by1 and by0 < ay1, (a, b))
        for c in (3, 4, 5):
            x0, _, x1, _ = layout[design_sheet.ROW_KEYS[NARROW_ROW][c]]
            self.assertAlmostEqual((x0 + x1) / 2.0, CENTERS[c], delta=110)

    def test_thin_seam_inside_cell_retries_larger_gap(self):
        layout = design_sheet.detect_structure_layout(synthetic_sheet(seam=(1, 2)))
        self.assertEqual(len(layout), 30)
        x0, _, x1, _ = layout[design_sheet.ROW_KEYS[1][2]]
        self.assertGreaterEqual(x1 - x0, 650)

    def test_missing_extra_and_misaligned_cells_still_rejected(self):
        cases = (
            ("missing", synthetic_sheet(missing={(1, 2)}), "第 2 排分离出 5 格"),
            ("extra", synthetic_sheet(extra=True), "第 1 排分离出 7 格"),
            ("misaligned", synthetic_sheet(widths=(500,) * 6, shift={(2, 1): 200}),
             "第 3 排第 2 格横向错位"),
        )
        for name, sheet, detail in cases:
            with self.subTest(name=name):
                with self.assertRaises(ReconError) as ctx:
                    design_sheet.detect_structure_layout(sheet)
                self.assertIn(design_sheet.STRUCTURE_ERROR, ctx.exception.message)
                self.assertIn(detail, ctx.exception.message)


if __name__ == "__main__":
    unittest.main()
