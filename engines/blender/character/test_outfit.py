"""比较 24 列视角的站姿与下蹲姿态。"""

import unittest

import numpy as np

from fit_outfit import fit_outline, profile


def matrix(rows, sleeve, hem, fold):
    sheet = np.full((2560, 5120, 3), 242, dtype=np.uint8)
    for row in range(rows):
        low = row == rows // 2
        height = 224 if low else 360
        top = round(2560 * row / rows) + 40
        for col in range(24):
            center = round(5120 * (col + .5) / 24)
            width = 40 if col % 2 else 30
            cell = sheet[top : top + height]
            cell[:, center - 15 : center + 15] = 12
            cuff = round(width * sleeve)
            hem_span = round(width * hem * (fold if low else 1))
            cell[height // 5 : height // 2, center - cuff : center + cuff] = 21
            cell[height * 2 // 3 :, center - hem_span : center + hem_span] = 81
    return sheet


class FitTest(unittest.TestCase):
    def test_shifted_grid_line(self):
        cell = matrix(5, 1, 1, 1)[2048:, :213]
        original = profile(cell)
        cell[5:8, :] = 10
        self.assertEqual(original, profile(cell))

    def test_all_angles_and_phases(self):
        for rows in (3, 4, 5):
            original = matrix(rows, 1, 1, 1)
            target = matrix(rows, .9, 1.1, 1.2)
            target[:, :420] = 0
            fit = fit_outline(target, original, rows)
            self.assertAlmostEqual(fit["hem"], 1.1, places=2)
            self.assertAlmostEqual(fit["sleeve"], .9, places=2)
            self.assertAlmostEqual(fit["fold"], 1.2, delta=.02)

    def test_invalid_grid_preserves_shape(self):
        original = matrix(5, 1, 1, 1)
        self.assertEqual(fit_outline(np.zeros_like(original), original, 5), {"hem": 1, "sleeve": 1, "fold": 1})


if __name__ == "__main__":
    unittest.main()
