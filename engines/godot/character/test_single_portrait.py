"""单张定妆图拟合的离线测试：合成正面全身像，真实人脸模板关键点，校验测色、形体与六段动画 GLB。"""

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import cv2 as cv
import numpy as np

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
import build
import single_portrait
import verify_glb

single_portrait._paths()
from sheet import template  # noqa: E402

SKIN = (214, 172, 140)
HAIR = (46, 34, 26)
JACKET = (38, 72, 132)
SHIRT = (224, 222, 230)
TROUSERS = (58, 60, 74)
SHOES = (28, 28, 30)
BG = (238, 234, 228)


def portrait(long_hair=True):
    """合成 480×800 正面全身定妆图：浅背景、短发/齐肩发、外套与内搭、长裤和鞋。"""
    image = np.zeros((800, 480, 3), np.uint8)
    image[:] = BG
    cv.ellipse(image, (240, 96), (56, 44), 0, 0, 360, HAIR, -1)
    cv.ellipse(image, (240, 158), (46, 40), 0, 0, 360, SKIN, -1)
    cv.rectangle(image, (228, 192), (252, 224), SKIN, -1)
    # 躯干外套与双袖
    cv.rectangle(image, (180, 220), (300, 440), JACKET, -1)
    cv.rectangle(image, (124, 220), (180, 360), JACKET, -1)
    cv.rectangle(image, (300, 220), (356, 360), JACKET, -1)
    cv.rectangle(image, (218, 220), (262, 440), SHIRT, -1)
    cv.rectangle(image, (178, 440), (302, 690), TROUSERS, -1)
    cv.rectangle(image, (170, 690), (310, 750), SHOES, -1)
    if long_hair:
        # 长发垂到肩前，覆盖在外套上方
        cv.rectangle(image, (146, 86), (176, 300), HAIR, -1)
        cv.rectangle(image, (304, 86), (334, 300), HAIR, -1)
    return image


def landmarks():
    vertices = template().vertices
    points = np.zeros((468, 3), dtype=np.float64)
    points[:, 0] = 240.0 + vertices[:, 0] * 4.8
    points[:, 1] = 152.0 - vertices[:, 1] * 4.8
    points[:, 2] = vertices[:, 2] * 4.8
    return points


def rgb(code):
    code = code.lstrip("#")
    return np.array([int(code[i : i + 2], 16) for i in (0, 2, 4)], dtype=np.float64)


def close(test, measured, expected, tolerance=32):
    distance = float(np.linalg.norm(rgb(measured) - np.array(expected, dtype=np.float64)))
    test.assertLess(distance, tolerance, f"{measured} 与预期 {expected} 色差 {distance:.1f}")


class SinglePortraitTest(unittest.TestCase):
    def fit(self, long_hair=True):
        raw = tempfile.TemporaryDirectory()
        self.addCleanup(raw.cleanup)
        work = Path(raw.name)
        sheet = work / "portrait.jpg"
        ok, encoded = cv.imencode(".jpg", portrait(long_hair)[:, :, ::-1], [cv.IMWRITE_JPEG_QUALITY, 96])
        self.assertTrue(ok)
        sheet.write_bytes(encoded.tobytes())
        marks = landmarks()
        with mock.patch.object(single_portrait, "detect_face", lambda _rgb: marks):
            single_portrait.fit(sheet, work)
        return json.loads((work / "model.json").read_text()), work, sheet

    def test_single_front_view_measures_real_colors_and_long_hair(self):
        model, work, _ = self.fit(long_hair=True)
        self.assertTrue(model["single_portrait"])
        self.assertTrue(model["long_hair"])
        close(self, model["skin"], SKIN)
        close(self, model["hair"], HAIR)
        close(self, model["fabric"], JACKET, 44)
        close(self, model["trousers"], TROUSERS)
        close(self, model["shoes"], SHOES)
        self.assertTrue(model["open"])
        self.assertGreater(model["shape"]["shoulders"], 0.2)
        self.assertLess(model["shape"]["headToBody"], 0.4)
        for name in ("face.png", "cloth.png", "surface.png"):
            self.assertTrue((work / name).read_bytes().startswith(b"\x89PNG\r\n\x1a\n"), name)

    def test_short_hair_is_not_marked_long(self):
        model, _, _ = self.fit(long_hair=False)
        self.assertFalse(model["long_hair"])

    def test_build_outputs_six_segment_animation_glb_passing_verification(self):
        model, work, sheet = self.fit(long_hair=True)
        out = work / "out"
        marks = landmarks()
        with mock.patch.object(single_portrait, "detect_face", lambda _rgb: marks):
            build.build(sheet, out, 1, "casual", detail="low", single_portrait=True)
            with self.assertRaises(ValueError):
                build.build(sheet, out, 1, "casual", layout="atlas126", single_portrait=True)
            with self.assertRaises(ValueError):
                build.build(sheet, out, 1, "casual", outfit=1, single_portrait=True)
        raw = (out / "character.glb").read_bytes()
        report = verify_glb.verify(raw)
        self.assertEqual(report["clips"], ["Character"])
        self.assertGreaterEqual(report["bones"], 98)
        doc, _ = build.unpack(raw)
        self.assertEqual(sum(1 for image in doc["images"] if image.get("name") == "face"), 1)
        self.assertEqual(sum(1 for image in doc["images"] if image.get("name") == "cloth_normal"), 1)
        self.assertTrue(model["single_portrait"])
        self.assertLess(len(raw), 32 * 1024 * 1024)
        audit = doc["asset"]["extras"]["masterAudit"]
        self.assertEqual(audit["standard"], "ADR-006")
        self.assertEqual(audit["target"], "low")
        self.assertEqual(audit["measuredTier"], "low")
        self.assertEqual(audit["verdict"], "缺少基准")
        for region in ("head", "body", "clothing"):
            self.assertEqual(audit["parts"][region]["verdict"], "pass", region)
            self.assertLess(audit["actual"][region]["sourceVertices"], 10000)
        self.assertGreater(audit["hair"]["removedVertices"], 0)
        self.assertGreater(audit["surface"]["nonPlanarNewVertices"], 0)
        self.assertLessEqual(audit["surface"]["maxCurvatureOffsetM"], 0.02)
        self.assertTrue(audit["skinning"]["weightsNormalized"])
        self.assertEqual(audit["skinning"]["badWeightRows"], 0)
        self.assertTrue(audit["skinning"]["sixSegmentPreserved"])
        self.assertIn("Jaw_A", audit["skinning"]["morphTargetNames"])
        self.assertEqual(audit["texture"]["verdict"], "pass")
        self.assertTrue(audit["sourceLimits"])
        self.assertIsInstance(audit["reasons"], list)

    def test_blank_image_has_no_face(self):
        blank = np.full((240, 160, 3), 200, np.uint8)
        self.assertIsNone(single_portrait.detect_face(blank))


if __name__ == "__main__":
    unittest.main()
