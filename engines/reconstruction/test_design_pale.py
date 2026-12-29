"""Synthetic boundary-fidelity tests for pale shells on the 6x5 30-grid sheet."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

import cv2
import numpy as np

ENGINE_DIR = Path(__file__).resolve().parent
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import design_sheet  # noqa: E402
import views  # noqa: E402


def _synthetic_sheet() -> tuple[np.ndarray, tuple[int, int, int, int]]:
    """30-panel sheet: 29 dark cells plus one pale shell with a small button."""
    w, h = design_sheet.H3_SHEET_SIZE
    rgb = np.full((h, w, 3), 255, dtype=np.uint8)
    col_w = w / design_sheet.STRUCTURE_COLS
    row_h = h / design_sheet.STRUCTURE_ROWS
    shell_box = None
    for r in range(design_sheet.STRUCTURE_ROWS):
        for c in range(design_sheet.STRUCTURE_COLS):
            cx = int(round((c + 0.5) * col_w))
            cy = int(round((r + 0.5) * row_h))
            if r == 0 and c == 4:
                x0, y0, x1, y1 = cx - 230, cy - 270, cx + 230, cy + 270
                # Pale white shell just below the 240 white boundary.
                cv2.rectangle(rgb, (x0, y0), (x1, y1), (228, 230, 226), -1)
                # Small dark button, off-centre so a dark-only box misses the shell.
                bx0, by0 = x0 + 90, y0 + 150
                cv2.rectangle(rgb, (bx0, by0), (bx0 + 56, by0 + 56), (44, 47, 52), -1)
                shell_box = (x0, y0, x1, y1)
            else:
                color = (70 + (r * 17) % 90, 90 + (c * 23) % 80, 120 + (r * 11) % 70)
                cv2.rectangle(rgb, (cx - 200, cy - 200), (cx + 200, cy + 200), color, -1)
    assert shell_box is not None
    return rgb, shell_box


class PaleShellBoundaryTests(unittest.TestCase):
    def test_threshold_matches_white_boundary_strict_less(self):
        self.assertEqual(design_sheet.H3_SHEET_SIZE, (5120, 3328))
        self.assertEqual(design_sheet.STRONG_DARK, views.INTENSITY_WHITE)
        pure_240 = np.full((200, 200, 3), 255, dtype=np.uint8)
        pure_240[40:160, 40:160] = 240
        self.assertIsNone(design_sheet._strong_mask(pure_240))
        pale = pure_240.copy()
        pale[40:160, 40:160] = 239
        mask = design_sheet._strong_mask(pale)
        self.assertIsNotNone(mask)
        self.assertTrue(mask[40:160, 40:160].all())

    def test_pale_shell_with_small_dark_button_keeps_shell_boundary(self):
        rgb, (sx0, sy0, sx1, sy1) = _synthetic_sheet()
        layout = design_sheet.detect_structure_layout(rgb)
        self.assertIsNotNone(layout)
        self.assertEqual(len(layout), design_sheet.STRUCTURE_ROWS * design_sheet.STRUCTURE_COLS)
        x0, y0, x1, y1 = layout["top"]
        # The box must enclose the whole pale shell, not only the dark button.
        self.assertLessEqual(x0, sx0)
        self.assertLessEqual(y0, sy0)
        self.assertGreaterEqual(x1, sx1 + 1)
        self.assertGreaterEqual(y1, sy1 + 1)
        # Keep a real white border inside the crop (no edge-touching crop).
        self.assertLess(x0, sx0)
        self.assertLess(y0, sy0)
        self.assertGreater(x1, sx1 + 1)
        self.assertGreater(y1, sy1 + 1)
        pad = max(16, min(160, int(round(0.04 * max(sx1 - sx0 + 1, sy1 - sy0 + 1)))))
        self.assertLessEqual(x1 - x0, (sx1 - sx0 + 1) + 2 * pad + 24)
        self.assertLessEqual(y1 - y0, (sy1 - sy0 + 1) + 2 * pad + 24)
        # The cropped panel segments cleanly with a white margin on every side.
        crop = rgb[y0:y1, x0:x1]
        mask = views._segment_mask(crop, "top")
        ys, xs = np.nonzero(mask)
        self.assertGreater(int(xs.min()), 0)
        self.assertGreater(int(ys.min()), 0)
        self.assertLess(int(xs.max()), crop.shape[1] - 1)
        self.assertLess(int(ys.max()), crop.shape[0] - 1)


if __name__ == "__main__":
    unittest.main()
