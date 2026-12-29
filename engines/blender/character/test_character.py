"""本机单测。渲染后的几何回归检查见 verify_geometry.py。"""

import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
from PIL import Image
from sheet import read_sheet, select_faces, template
from textile import bake


def pose(turn=0.0, gap=0.0):
    points = np.zeros((468, 3))
    points[454] = [100, 0, 100 * turn]
    points[14] = [0, 100 * gap, 0]
    return points


class SheetTest(unittest.TestCase):
    def test_template_topology(self):
        face = template()
        self.assertEqual(face.vertices.shape, (468, 3))
        self.assertEqual(face.uv.shape, (468, 2))
        np.testing.assert_array_equal(face.mirror[face.mirror], np.arange(468))
        self.assertTrue(((0 <= face.triangles) & (face.triangles < 468)).all())

    def test_missing_primary_uses_near_frontal_closed_mouth(self):
        marks = {0: pose(0.89), 7: pose(0, 0.122), 8: pose(0.055, 0.002), 10: pose(0.53)}
        front, mouth, views = select_faces(marks)
        self.assertEqual((front, mouth), (8, 7))
        self.assertIn(10, views)
        self.assertNotIn(7, views)

    def test_open_mouth_is_optional(self):
        front, mouth, _ = select_faces({3: pose(0.61), 6: pose(0.01)})
        self.assertEqual(front, 6)
        self.assertIsNone(mouth)

    def test_lacks_usable_faces(self):
        for sample in ({}, {6: pose()}, {1: pose(0.9), 7: pose(0.0, 0.13)}):
            with self.assertRaisesRegex(ValueError, "闭口正脸"):
                select_faces(sample)

    def test_wrong_canvas(self):
        with TemporaryDirectory() as tmp:
            f = Path(tmp) / "bad.jpg"
            Image.new("RGB", (256, 256)).save(f)
            with self.assertRaisesRegex(ValueError, "5120"):
                read_sheet(f)

    def test_look_is_sampled_from_selected_panel(self):
        sheet = np.zeros((1230, 5120, 3), dtype=np.uint8)
        colors = [(170, 48, 65), (64, 153, 123), (62, 25, 99), (234, 231, 212)]
        with TemporaryDirectory() as tmp:
            for look, (col, expected) in enumerate(zip([2, 4, 5, 6], colors), 1):
                x = round(col * 5120 / 7)
                sheet[132:1192, x : x + 731] = expected
                result = bake(sheet, look, False, Path(tmp))
                self.assertEqual(result["fabric"], bytes(expected).hex())


if __name__ == "__main__":
    unittest.main()
