"""无需 Godot 的人物 GLB 验证器单测。"""

import gzip
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build  # noqa: E402
import verify_glb  # noqa: E402

HERE = Path(__file__).resolve().parent


class VerifyGlbTest(unittest.TestCase):
    def template(self):
        return gzip.decompress((HERE / "casual-1.glb.gz").read_bytes())

    def test_accepts_bundled_character_template(self):
        report = verify_glb.verify(self.template())
        self.assertGreater(report["bones"], 0)
        self.assertGreater(report["skinned"], 0)
        self.assertEqual(report["clips"], ["Character"])

    def test_rejects_broken_or_unskeined_glb(self):
        raw = self.template()
        with self.assertRaises(verify_glb.Reject):
            verify_glb.verify(b"not a glb")
        doc, base = build.unpack(raw)
        doc.pop("skins")
        doc["nodes"] = [node for node in doc["nodes"] if "skin" not in node]
        with self.assertRaisesRegex(verify_glb.Reject, "骨架"):
            verify_glb.verify(build.save(doc, build.Pack(base)))

    def test_rejects_missing_and_wrong_duration_animations(self):
        raw = self.template()
        doc, base = build.unpack(raw)
        doc.pop("animations")
        with self.assertRaisesRegex(verify_glb.Reject, "没有动作"):
            verify_glb.verify(build.save(doc, build.Pack(base)))
        values = np.array([[0.0, 0.0, 0.0], [0.0, 0.0, 0.0]])
        tracks = [("translation", np.array([0.0, 2.0]), values, "LINEAR")]
        with self.assertRaisesRegex(verify_glb.Reject, "不足六段"):
            verify_glb.verify_main("Character", 2.0, tracks)
        with self.assertRaisesRegex(verify_glb.Reject, "没有离开起始姿态"):
            verify_glb.verify_main(
                "Character", 18.0, [("translation", np.array([0.0, 18.0]), np.zeros((2, 3)), "LINEAR")]
            )
        with self.assertRaisesRegex(verify_glb.Reject, "不是约 3 秒"):
            verify_glb.verify_short("wave", 9.0, tracks)


if __name__ == "__main__":
    unittest.main()
