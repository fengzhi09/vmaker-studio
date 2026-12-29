import os
import sys
import unittest
from types import SimpleNamespace

import numpy as np

sys.path.insert(0, os.path.dirname(__file__))

from pixel_density import REGIONS, apply_density_hints, classify_region  # noqa: E402


def make_front(rgb, mask, cx=60.0, bottom=99.0, height=90.0):
    return SimpleNamespace(rgb=rgb, mask=mask, cx=cx, bottom=bottom, height=height)


def sample_parts():
    return [
        {"name": "upper_shell", "group": "shell", "shape": "extrude",
         "position": [0.0, 0.30, 0.0], "size": [0.5, 0.2, 0.2], "rotation": [0, 0, 0]},
        {"name": "chassis_base", "group": "shell", "shape": "box",
         "position": [0.0, 0.09, 0.0], "size": [0.42, 0.12, 0.2], "rotation": [0, 0, 0]},
        {"name": "刷盘1", "group": "刷盘1", "shape": "cylinder",
         "position": [0.0, 0.10, 0.1], "size": [0.10, 0.03, 0.10], "rotation": [90, 0, 0]},
        {"name": "轴盖1", "group": "刷盘1", "shape": "cylinder",
         "position": [0.0, 0.10, 0.1], "size": [0.04, 0.02, 0.04], "rotation": [90, 0, 0]},
        {"name": "刷毛1", "group": "刷盘1", "shape": "cone",
         "position": [0.0, 0.10, 0.1], "size": [0.02, 0.05, 0.02], "rotation": [90, 0, 0],
         "polarCount": 12, "polarRadius": 0.07, "polarTilt": 90},
        {"name": "左1轮胎", "group": "左1车轮", "shape": "lathe",
         "position": [-0.18, 0.10, 0.0], "size": [1, 1, 1], "rotation": [0, 0, 90],
         "profile": [[0.001, -0.02], [0.06, -0.02], [0.06, 0.02], [0.001, 0.02]]},
        {"name": "左1轮毂", "group": "左1车轮", "shape": "cylinder",
         "position": [-0.18, 0.10, 0.0], "size": [0.04, 0.03, 0.04], "rotation": [0, 0, 90]},
        {"name": "右1轮胎", "group": "右1车轮", "shape": "lathe",
         "position": [0.18, 0.10, 0.0], "size": [1, 1, 1], "rotation": [0, 0, 90],
         "profile": [[0.001, -0.02], [0.06, -0.02], [0.06, 0.02], [0.001, 0.02]]},
        {"name": "右1轮毂", "group": "右1车轮", "shape": "cylinder",
         "position": [0.18, 0.10, 0.0], "size": [0.04, 0.03, 0.04], "rotation": [0, 0, 90]},
        {"name": "内支承梁", "group": "支承", "shape": "box",
         "position": [0.0, 0.12, -0.02], "size": [0.3, 0.03, 0.05], "rotation": [0, 0, 0]},
        {"name": "左1轮轴支臂", "group": "支承", "shape": "cylinder",
         "position": [-0.15, 0.12, +0.0], "size": [0.02, 0.12, 0.02], "rotation": [0, 0, 90]},
    ]


def make_scene(bright=True):
    h, w = 100, 120
    rgb = np.full((h, w, 3), 255, dtype=np.uint8)
    yy, xx = np.mgrid[0:h, 0:w]
    mask = np.zeros((h, w), dtype=bool)
    if bright:
        upper = (yy >= 20) & (yy <= 52) & (xx >= 18) & (xx <= 102)
        rgb[upper] = (235, 235, 235)
        mask |= upper
    base = (yy >= 60) & (yy <= 96) & (xx >= 22) & (xx <= 98)
    rgb[base] = (70, 74, 80)
    mask |= base
    # brush disk / ring around (60, 80)
    d2 = (xx - 60.0) ** 2 + (yy - 80.0) ** 2
    brush = d2 <= 22.0 ** 2
    # striped bristles for local gradient
    stripes = (((xx + yy) % 4) < 2).astype(np.uint8) * 70 + 40
    rgb[brush] = np.stack([stripes, stripes, stripes], axis=-1)[brush]
    mask |= brush
    cap = d2 <= 6.0 ** 2
    rgb[cap] = (180, 60, 60)
    # wheel side strips
    for x0, x1 in ((6, 24), (96, 114)):
        wheel = (yy >= 70) & (yy <= 98) & (xx >= x0) & (xx <= x1)
        tex = (((xx * 3 + yy) % 5) < 2).astype(np.uint8) * 60 + 30
        rgb[wheel] = np.stack([tex, tex, tex], axis=-1)[wheel]
        mask |= wheel
    return make_front(rgb, mask), h, w


class PixelDensityTest(unittest.TestCase):
    def test_classify_regions(self):
        parts = sample_parts()
        regions = [classify_region(p) for p in parts]
        self.assertEqual(regions, [
            "upper", "base", "brush", "brush", "brush",
            "wheel", "wheel", "wheel", "wheel", "other", "other",
        ])

    def test_hints_contract_and_balance(self):
        front, h, w = make_scene()
        spec = {"parts": sample_parts()}
        subject = int(front.mask.sum())
        apply_density_hints(spec, {"front": front}, 0.48)
        hints = [p["densityHint"] for p in spec["parts"]]
        for hint in hints:
            self.assertEqual(set(hint.keys()), {"subjectPixels", "pixels", "complexity", "colorDetail", "region"})
            self.assertTrue(0.0 <= hint["colorDetail"] <= 1.0)
            self.assertEqual(hint["subjectPixels"], subject)
            self.assertIsInstance(hint["pixels"], int)
            self.assertIsInstance(hint["subjectPixels"], int)
            self.assertTrue(0 <= hint["pixels"] <= subject)
            self.assertTrue(0.0 <= hint["complexity"] <= 1.0)
            self.assertIn(hint["region"], REGIONS)
        self.assertEqual(sum(h["pixels"] for h in hints), subject)
        by_name = {p["name"]: p["densityHint"] for p in spec["parts"]}
        self.assertGreater(by_name["upper_shell"]["pixels"], 0)
        self.assertGreater(by_name["chassis_base"]["pixels"], 0)
        self.assertGreater(by_name["刷毛1"]["pixels"], 0)
        self.assertGreater(by_name["刷盘1"]["pixels"], 0)
        self.assertGreater(by_name["轴盖1"]["pixels"], 0)
        self.assertGreater(by_name["左1轮胎"]["pixels"], 0)
        self.assertGreater(by_name["左1轮毂"]["pixels"], 0)
        # brush subregions do not overlap: cap + pad + bristle <= disk area
        disk_area = int(((np.mgrid[0:h, 0:w][1] - 60.0) ** 2 + (np.mgrid[0:h, 0:w][0] - 80.0) ** 2 <= 22.0 ** 2).sum())
        self.assertLessEqual(by_name["轴盖1"]["pixels"] + by_name["刷盘1"]["pixels"] + by_name["刷毛1"]["pixels"], disk_area)
        # striped bristle region should show non-zero local complexity
        self.assertGreater(by_name["刷毛1"]["complexity"], 0.0)

    def test_equal_luminance_two_color_edge_gives_color_detail(self):
        h, w = 60, 100
        rgb = np.full((h, w, 3), 255, dtype=np.uint8)
        mask = np.zeros((h, w), dtype=bool)
        region = np.zeros((h, w), dtype=bool)
        region[10:50, 10:90] = True
        # 等亮度红/绿双色：灰度梯度接近 0，RGB 通道梯度必须给出颜色细节。
        rgb[region] = (200, 0, 0)
        rgb[10:50, 50:90] = (0, 102, 0)
        mask |= region
        front = make_front(rgb, mask, cx=60.0, bottom=95.0, height=90.0)
        parts = [{"name": "chassis_base", "group": "shell", "shape": "box",
                  "position": [0.0, 0.225, 0.0], "size": [0.8, 0.45, 0.2], "rotation": [0, 0, 0]}]
        spec = {"parts": parts}
        apply_density_hints(spec, {"front": front}, 0.45)
        hint = spec["parts"][0]["densityHint"]
        self.assertGreater(hint["pixels"], 0)
        self.assertGreater(hint["colorDetail"], 0.0)
        self.assertLess(hint["complexity"], 0.1)
        zero = [
            {"name": "chassis_base", "group": "shell", "shape": "box",
             "position": [0.0, 0.225, 0.0], "size": [0.8, 0.45, 0.2], "rotation": [0, 0, 0]},
            {"name": "内支承梁", "group": "支承", "shape": "box",
             "position": [0.0, 0.2, 0.0], "size": [0.2, 0.1, 0.1], "rotation": [0, 0, 0]},
        ]
        spec2 = {"parts": zero}
        apply_density_hints(spec2, {"front": front}, 0.45)
        zh = spec2["parts"][1]["densityHint"]
        self.assertEqual(zh["pixels"], 0)
        self.assertEqual(zh["complexity"], 0.0)
        self.assertEqual(zh["colorDetail"], 0.0)

    def test_deterministic(self):
        front, _, _ = make_scene()
        a = {"parts": sample_parts()}
        b = {"parts": sample_parts()}
        apply_density_hints(a, {"front": front}, 0.48)
        apply_density_hints(b, {"front": front}, 0.48)
        self.assertEqual([p["densityHint"] for p in a["parts"]], [p["densityHint"] for p in b["parts"]])

    def test_fallback_without_bright_upper(self):
        front, _, _ = make_scene(bright=False)
        spec = {"parts": sample_parts()}
        subject = int(front.mask.sum())
        apply_density_hints(spec, {"front": front}, 0.48)
        hints = [p["densityHint"] for p in spec["parts"]]
        self.assertEqual(sum(h["pixels"] for h in hints), subject)
        self.assertTrue(all(h["subjectPixels"] == subject for h in hints))

    def test_empty_mask_untouched(self):
        front = make_front(np.full((40, 40, 3), 255, dtype=np.uint8), np.zeros((40, 40), dtype=bool))
        spec = {"parts": sample_parts()}
        apply_density_hints(spec, {"front": front}, 0.48)
        self.assertTrue(all("densityHint" not in p for p in spec["parts"]))

    def test_non_white_shell_and_hidden_structures_are_other_zero(self):
        parts = [
            {"name": "upper_shell", "group": "shell"},
            {"name": "front_panel", "group": "shell"},
            {"name": "front_light_1", "group": "shell"},
            {"name": "back_panel", "group": "shell"},
            {"name": "刷轴支座", "group": "支承"},
            {"name": "底部滚刷", "group": "刷"},
            {"name": "内部模块", "group": "内部"},
            {"name": "刷盘1", "group": "刷盘1"},
            {"name": "轴盖1", "group": "刷盘1"},
            {"name": "刷毛1", "group": "刷盘1"},
        ]
        regs = [classify_region(p) for p in parts]
        self.assertEqual(regs[0], "upper")
        for r in regs[1:7]:
            self.assertEqual(r, "other")
        self.assertTrue(all(r == "brush" for r in regs[7:]))

        front, _, _ = make_scene()
        full = sample_parts() + [
            {"name": "刷轴支座", "group": "支承", "shape": "box",
             "position": [0.0, 0.10, 0.0], "size": [0.3, 0.02, 0.3], "rotation": [0, 0, 0]},
            {"name": "底部滚刷", "group": "刷", "shape": "cylinder",
             "position": [0.0, 0.02, 0.0], "size": [0.04, 0.36, 0.04], "rotation": [0, 0, 90]},
            {"name": "内部模块", "group": "内部", "shape": "box",
             "position": [0.0, 0.14, 0.0], "size": [0.4, 0.2, 0.1], "rotation": [0, 0, 0]},
            {"name": "front_panel", "group": "shell", "shape": "box",
             "position": [0.0, 0.25, 0.15], "size": [0.2, 0.08, 0.02], "rotation": [0, 0, 0]},
        ]
        spec = {"parts": full}
        subject = int(front.mask.sum())
        apply_density_hints(spec, {"front": front}, 0.48)
        hints = [p["densityHint"] for p in spec["parts"]]
        self.assertEqual(sum(h["pixels"] for h in hints), subject)
        by_name = {p["name"]: p["densityHint"] for p in spec["parts"]}
        for name in ("刷轴支座", "底部滚刷", "内部模块"):
            self.assertEqual(by_name[name]["region"], "other")
            self.assertEqual(by_name[name]["pixels"], 0)
        self.assertEqual(by_name["front_panel"]["region"], "other")

    def test_front_bristle_gets_visible_ring_and_pad_no_overlap(self):
        parts = sample_parts()
        bristle = next(p for p in parts if p["name"] == "刷毛1")
        pad = next(p for p in parts if p["name"] == "刷盘1")
        bristle["position"] = [0.0, 0.10, 0.12]  # axial front of pad
        front, h, w = make_scene()
        spec = {"parts": parts}
        apply_density_hints(spec, {"front": front}, 0.48)
        by_name = {p["name"]: p["densityHint"] for p in spec["parts"]}
        disk_area = int(((np.mgrid[0:h, 0:w][1] - 60.0) ** 2 + (np.mgrid[0:h, 0:w][0] - 80.0) ** 2 <= 22.0 ** 2).sum())
        cap_px = by_name["轴盖1"]["pixels"]
        bristle_px = by_name["刷毛1"]["pixels"]
        pad_px = by_name["刷盘1"]["pixels"]
        self.assertGreater(cap_px, 0)
        self.assertGreater(bristle_px, 0)
        self.assertGreater(bristle_px, pad_px)
        self.assertLess(pad_px, 0.25 * bristle_px)
        self.assertLessEqual(cap_px + bristle_px + pad_px, disk_area)
        self.assertEqual(sum(p["densityHint"]["pixels"] for p in spec["parts"]), int(front.mask.sum()))

    def test_pad_without_front_bristle_evidence_keeps_original_allocation(self):
        front, _, _ = make_scene()
        back_parts = sample_parts()
        front_parts = sample_parts()
        next(p for p in front_parts if p["name"] == "刷毛1")["position"] = [0.0, 0.10, 0.12]
        spec_back = {"parts": back_parts}
        spec_front = {"parts": front_parts}
        apply_density_hints(spec_back, {"front": front}, 0.48)
        apply_density_hints(spec_front, {"front": front}, 0.48)
        back_h = {p["name"]: p["densityHint"] for p in spec_back["parts"]}
        front_h = {p["name"]: p["densityHint"] for p in spec_front["parts"]}
        self.assertGreater(back_h["刷盘1"]["pixels"], front_h["刷盘1"]["pixels"])
        self.assertGreater(front_h["刷毛1"]["pixels"], back_h["刷毛1"]["pixels"])
        self.assertGreater(back_h["刷盘1"]["pixels"], 0)


if __name__ == "__main__":
    unittest.main()
