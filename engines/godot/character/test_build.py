"""建模器布纹法线贴图的离线测试。"""

import struct
import sys
import unittest
from io import BytesIO
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
import build


class FabricNormalTest(unittest.TestCase):
    def cloth(self, height=96, width=96, weave=True):
        y, x = np.mgrid[:height, :width]
        if weave:
            red = 178 + 18 * np.sin((x + y) * 1.1)
            green = 152 + 16 * np.cos((x - y) * 0.8)
            blue = 124 + 12 * np.sin((x - y) * 0.5)
        else:
            red = green = blue = np.full((height, width), 128.0)
        rgb = np.clip(np.stack([red, green, blue], -1), 0, 255).astype(np.uint8)
        return build.encode_png(rgb)

    def decode(self, png):
        from PIL import Image

        self.assertTrue(png.startswith(b"\x89PNG\r\n\x1a\n"))
        with Image.open(BytesIO(png)) as image:
            return np.asarray(image.convert("RGB"))

    def test_flat_cloth_gives_flat_normal(self):
        rgb = self.decode(build.fabric_normal_png(self.cloth(weave=False)))
        self.assertTrue(np.array_equal(np.unique(rgb.reshape(-1, 3), axis=0), [[128, 128, 255]]))

    def test_weave_normal_is_subtle_and_seamless(self):
        png = self.cloth()
        rgb = self.decode(build.fabric_normal_png(png))
        self.assertEqual(rgb.shape, (96, 96, 3))
        self.assertTrue(np.array_equal(rgb, self.decode(build.fabric_normal_png(png))))
        normal = rgb.astype(np.float64) / 255 * 2 - 1
        tilt = np.degrees(np.arctan2(np.hypot(normal[..., 0], normal[..., 1]), normal[..., 2]))
        self.assertGreater(np.percentile(tilt, 95), 2.0)
        self.assertLess(np.percentile(tilt, 95), 15.0)
        self.assertLess(tilt.max(), 20.0)
        self.assertGreater(normal[..., 2].mean(), 0.98)
        height = rgb[..., 0].astype(np.float64) / 255
        seam = np.abs(height[:, 0] - height[:, -1]).mean()
        interior = np.abs(np.diff(height, axis=1)).mean()
        self.assertLess(seam, max(0.02, interior * 1.6))

    def test_add_fabric_normal_appends_only_fabric_binding(self):
        doc = {
            "materials": [
                {"name": "FaceUV", "pbrMetallicRoughness": {"baseColorTexture": {"index": 0}}},
                {"name": "Fabric", "pbrMetallicRoughness": {"baseColorTexture": {"index": 1}, "metallicRoughnessTexture": {"index": 2}}},
            ],
            "images": [{"name": "face"}, {"name": "cloth"}, {"name": "surface"}],
            "textures": [{"sampler": 0, "source": 0}, {"sampler": 0, "source": 1}, {"sampler": 0, "source": 2}],
            "bufferViews": [],
        }
        pack = build.Pack(b"base")
        index = build.add_fabric_normal(doc, pack, self.cloth())
        self.assertEqual(index, 3)
        self.assertEqual(doc["textures"][:3], [{"sampler": 0, "source": 0}, {"sampler": 0, "source": 1}, {"sampler": 0, "source": 2}])
        self.assertEqual(doc["textures"][3], {"sampler": 0, "source": 3})
        self.assertEqual(doc["images"][3]["name"], build.NORMAL)
        self.assertEqual(doc["materials"][1]["normalTexture"], {"index": 3, "scale": 1.0})
        self.assertNotIn("normalTexture", doc["materials"][0])
        view = doc["bufferViews"][doc["images"][3]["bufferView"]]
        stored = pack.blob()[view["byteOffset"] : view["byteOffset"] + view["byteLength"]]
        self.assertTrue(np.array_equal(self.decode(stored), self.decode(build.fabric_normal_png(self.cloth()))))
        with self.assertRaises(ValueError):
            build.add_fabric_normal(doc, pack, self.cloth())
        with self.assertRaises(ValueError):
            build.add_fabric_normal({"materials": [], "images": [], "textures": [], "bufferViews": []}, pack, self.cloth())


class DetailTest(unittest.TestCase):
    def test_detail_changes_normal_strength_and_medium_matches_legacy(self):
        y, x = np.mgrid[:96, :96]
        red = 178 + 18 * np.sin((x + y) * 1.1)
        green = 152 + 16 * np.cos((x - y) * 0.8)
        blue = 124 + 12 * np.sin((x - y) * 0.5)
        rgb = np.clip(np.stack([red, green, blue], -1), 0, 255).astype(np.uint8)
        cloth = build.encode_png(rgb)
        legacy = build.fabric_normal_png(cloth)
        self.assertEqual(build.fabric_normal_png(cloth, None), legacy)
        self.assertEqual(build.fabric_normal_png(cloth, "medium"), legacy)
        tilts = {}
        for level in ("low", "high", "ultra"):
            normal = build.fabric_normal_png(cloth, level)
            self.assertNotEqual(normal, legacy, level)
            from io import BytesIO
            from PIL import Image

            with Image.open(BytesIO(normal)) as image:
                data = np.asarray(image.convert("RGB"), dtype=np.float64) / 255 * 2 - 1
            tilts[level] = np.degrees(np.arctan2(np.hypot(data[..., 0], data[..., 1]), data[..., 2])).mean()
        self.assertLess(tilts["low"], tilts["ultra"])

    def test_apply_detail_resizes_textures_and_keeps_medium_untouched(self):
        import tempfile
        from pathlib import Path
        from PIL import Image

        with tempfile.TemporaryDirectory() as raw:
            out = Path(raw)
            for name, size in (("face", (128, 128)), ("cloth", (96, 96)), ("surface", (96, 96))):
                rgb = np.zeros((size[1], size[0], 3), dtype=np.uint8)
                rgb[..., 0] = 180
                rgb[..., 1] = 120
                Image.fromarray(rgb).save(out / f"{name}.png")
            before = {name: (out / f"{name}.png").read_bytes() for name in build.TEXTURES}
            self.assertFalse(build.apply_detail(out, None))
            self.assertFalse(build.apply_detail(out, "medium"))
            self.assertEqual(
                {name: (out / f"{name}.png").read_bytes() for name in build.TEXTURES}, before
            )
            sizes = {}
            for level in ("low", "high", "ultra"):
                for name, size in (("face", (128, 128)), ("cloth", (96, 96)), ("surface", (96, 96))):
                    rgb = np.zeros((size[1], size[0], 3), dtype=np.uint8)
                    rgb[..., 0] = np.arange(size[0], dtype=np.uint8)[None, :]
                    rgb[..., 1] = np.linspace(0, 255, size[1]).astype(np.uint8)[:, None]
                    Image.fromarray(rgb).save(out / f"{name}.png")
                self.assertTrue(build.apply_detail(out, level))
                with Image.open(out / "face.png") as image:
                    sizes[level] = image.size
            self.assertLess(sizes["low"][0], sizes["high"][0])
            self.assertLess(sizes["high"][0], sizes["ultra"][0])
        with self.assertRaises(ValueError):
            build.detail_normal("other")
        with self.assertRaises(ValueError):
            build.apply_detail(Path("/nonexistent"), "other")


if __name__ == "__main__":
    unittest.main()
