"""Synthetic coverage for plan-sheet shell refinement."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

from plan_shell import refine_shell  # noqa: E402
from views import Views, _make_view  # noqa: E402

HEIGHT = 0.48
LIGHT = (230, 232, 235)
TEAL = (25, 70, 73)
BLACK = (34, 34, 35)
GREEN = (170, 240, 190)


def _canvas(w, h):
    img = np.full((h, w, 3), 255, dtype=np.uint8)

    def rounded(x0, y0, x1, y1, color, r=14):
        cv2.rectangle(img, (x0 + r, y0), (x1 - r, y1), color, -1)
        cv2.rectangle(img, (x0, y0 + r), (x1, y1 - r), color, -1)
        for cx, cy in ((x0 + r, y0 + r), (x1 - r, y0 + r), (x0 + r, y1 - r), (x1 - r, y1 - r)):
            cv2.circle(img, (cx, cy), r, color, -1)

    return img, rounded


def _scene():
    front, fdraw = _canvas(360, 240)
    fdraw(30, 90, 330, 220, TEAL)
    fdraw(30, 48, 330, 118, LIGHT)
    fdraw(118, 132, 242, 186, BLACK, 12)
    cv2.circle(front, (150, 159), 8, GREEN, -1)
    cv2.circle(front, (210, 159), 8, GREEN, -1)

    back, bdraw = _canvas(360, 240)
    bdraw(30, 90, 330, 220, TEAL)
    bdraw(30, 48, 330, 118, LIGHT)
    bdraw(110, 132, 250, 190, (12, 44, 47), 8)

    left, ldraw = _canvas(300, 240)
    ldraw(30, 90, 270, 220, TEAL)
    ldraw(30, 48, 270, 118, LIGHT)

    top, tdraw = _canvas(340, 300)
    tdraw(20, 20, 320, 280, TEAL, 24)
    tdraw(34, 34, 306, 266, LIGHT, 22)

    views = Views(
        views={
            "front": _make_view("front", front, "front"),
            "left": _make_view("left", left, "left"),
            "back": _make_view("back", back, "back"),
        },
        warnings=[],
        plans={
            "top": _make_view("top", top, "top"),
            "bottom": _make_view("bottom", top, "bottom"),
            "inside": _make_view("inside", top, "inside"),
        },
    )
    parts = [
        {"name": "upper_shell", "group": "shell", "shape": "extrude", "color": "#e0e0e0",
         "position": [0, 0.2, 0], "size": [1, 1, 0.2], "rotation": [0, 90, 0],
         "profile": [[-0.1, 0.1], [0.1, 0.1], [0.1, 0.2]]},
        {"name": "front_panel", "group": "shell", "shape": "rounded_box", "color": "#111111",
         "position": [0, 0.2, 0.2], "size": [0.2, 0.1, 0.01], "rotation": [0, 0, 0]},
        {"name": "top_protrusion", "group": "shell", "shape": "rounded_box", "color": "#333333",
         "position": [0, 0.455, 0], "size": [0.15, 0.05, 0.15], "rotation": [0, 0, 0]},
        {"name": "左前轮", "group": "wheel", "shape": "cylinder", "color": "#222222",
         "position": [-0.26, 0.11, 0.12], "size": [0.22, 0.06, 0.22], "rotation": [0, 0, 90]},
        {"name": "右前轮", "group": "wheel", "shape": "cylinder", "color": "#222222",
         "position": [0.26, 0.11, 0.12], "size": [0.22, 0.06, 0.22], "rotation": [0, 0, 90]},
        {"name": "内支承梁", "group": "支承", "shape": "box", "color": "#2a2a2a",
         "position": [0, 0.14, 0], "size": [0.4, 0.12, 0.3], "rotation": [0, 0, 0]},
        {"name": "刷盘", "group": "刷", "shape": "cylinder", "color": "#444444",
         "position": [0, 0.08, 0.26], "size": [0.18, 0.03, 0.18], "rotation": [90, 0, 0]},
    ]
    return views, parts


def _assert_schema(tc, part):
    import re
    tc.assertTrue(0 < len(part["name"]) <= 32)
    tc.assertRegex(part["color"], r"^#[0-9a-f]{6}$")
    tc.assertEqual(part["shape"] in ("box", "sphere", "cylinder", "cone", "torus",
                                      "rounded_box", "lathe", "extrude", "tube"), True)
    tc.assertEqual(len(part["position"]), 3)
    tc.assertEqual(len(part["size"]), 3)
    tc.assertEqual(len(part["rotation"]), 3)
    for v in part["position"]:
        tc.assertTrue(-30.0 <= v <= 30.0)
    for v in part["size"]:
        tc.assertTrue(0.01 <= v <= 30.0)
    for v in part["rotation"]:
        tc.assertTrue(-360.0 <= v <= 360.0)
    if "profile" in part:
        tc.assertTrue(3 <= len(part["profile"]) < 48)
        for pt in part["profile"]:
            tc.assertEqual(len(pt), 2)
            tc.assertTrue(-30.0 <= pt[0] <= 30.0 and -30.0 <= pt[1] <= 30.0)
    if "bevel" in part:
        tc.assertTrue(0.0 <= part["bevel"] <= 0.5)


class PlanShellTest(unittest.TestCase):
    def test_refine_uses_plan_outline_layers_and_surface_details(self):
        views, parts = _scene()
        out, warnings = refine_shell(views, parts, HEIGHT)
        names = [p["name"] for p in out]
        self.assertEqual(len(names), len(set(names)))
        self.assertEqual(sum(1 for n in names if n == "front_panel"), 1)
        for p in out:
            _assert_schema(self, p)

        upper = next(p for p in out if p["name"] == "upper_shell")
        base = next(p for p in out if p["name"] == "chassis_base")
        for shell in (upper, base):
            self.assertEqual(shell["shape"], "extrude")
            self.assertEqual(shell["rotation"], [-90.0, 0.0, 0.0])
            self.assertEqual(shell["size"][:2], [1.0, 1.0])
            self.assertGreater(shell["size"][2], 0.01)
            self.assertAlmostEqual(shell["position"][0], 0.0)
            self.assertAlmostEqual(shell["position"][2], 0.0)
            xs = [pt[0] for pt in shell["profile"]]
            self.assertLess(min(xs), -0.15)
            self.assertGreater(max(xs), 0.15)
        self.assertGreater(upper["color"][1:3], "c0")
        self.assertLess(int(base["color"][1:3], 16), 100)
        self.assertGreater(upper["position"][1], base["position"][1])
        self.assertLessEqual(upper["position"][1] + upper["size"][2] / 2.0, HEIGHT + 1e-4)

        top_pro = next(p for p in parts if p["name"] == "top_protrusion")
        self.assertEqual(next(p for p in out if p["name"] == "top_protrusion"), top_pro)
        for keep in ("左前轮", "右前轮", "内支承梁", "刷盘"):
            self.assertEqual(next(p for p in out if p["name"] == keep),
                             next(p for p in parts if p["name"] == keep))

        panel = next(p for p in out if p["name"] == "front_panel")
        self.assertEqual(panel["shape"], "rounded_box")
        self.assertGreater(panel["position"][2], 0.1)
        lights = [p for p in out if p["name"].startswith("front_light_")]
        self.assertGreaterEqual(len(lights), 2)
        for light in lights:
            self.assertEqual(light["shape"], "cylinder")
            self.assertEqual(light.get("role"), "light")
            self.assertRegex(light.get("emissive", ""), r"^#[0-9a-f]{6}$")

        back_panel = next(p for p in out if p["name"] == "back_panel")
        self.assertEqual(back_panel["shape"], "rounded_box")
        self.assertLess(back_panel["position"][2], -0.1)
        self.assertTrue(any("俯视图" in w or "观测" in w for w in warnings))

    def test_missing_plan_keeps_parts_with_warning(self):
        views, parts = _scene()
        views.plans = None
        out, warnings = refine_shell(views, parts, HEIGHT)
        self.assertEqual(out, parts)
        self.assertTrue(warnings)

    def test_monochrome_plan_falls_back_to_layered_outline(self):
        views, parts = _scene()
        top = views.plans["top"]
        rgb = np.full_like(top.rgb, 255)
        mask = top.mask
        rgb[mask] = TEAL
        views.plans["top"] = _make_view("top", rgb, "mono")
        out, warnings = refine_shell(views, parts, HEIGHT)
        names = [p["name"] for p in out]
        self.assertIn("upper_shell", names)
        self.assertIn("chassis_base", names)
        self.assertTrue(any("假设" in w for w in warnings))


GRAY = (92, 92, 92)
DOOR_TEAL = (30, 58, 61)


def _raised_scene(back_variant=False):
    """Body floats clear of the ground; tires touch y=0; panel sits on the white upper shell."""
    front, fdraw = _canvas(360, 240)
    fdraw(30, 48, 330, 122, LIGHT)
    fdraw(30, 100, 330, 186, TEAL)
    fdraw(118, 66, 242, 108, BLACK, 10)
    cv2.circle(front, (150, 87), 8, GREEN, -1)
    cv2.circle(front, (210, 87), 8, GREEN, -1)
    cv2.circle(front, (87, 181), 39, (28, 28, 28), -1)
    cv2.circle(front, (273, 181), 39, (28, 28, 28), -1)

    back, bdraw = _canvas(360, 240)
    if back_variant:
        bdraw(30, 48, 330, 186, LIGHT)
        bdraw(30, 118, 330, 186, TEAL)
        bdraw(108, 60, 252, 140, (10, 12, 12), 16)
        bdraw(114, 66, 246, 134, TEAL, 12)
    else:
        bdraw(30, 48, 330, 122, LIGHT)
        bdraw(30, 100, 330, 186, TEAL)
    cv2.circle(back, (87, 181), 39, (28, 28, 28), -1)
    cv2.circle(back, (273, 181), 39, (28, 28, 28), -1)

    left, ldraw = _canvas(300, 240)
    ldraw(30, 48, 270, 122, LIGHT)
    ldraw(30, 100, 270, 186, TEAL)
    cv2.circle(left, (193, 181), 39, (28, 28, 28), -1)

    top, tdraw = _canvas(340, 300)
    tdraw(20, 20, 320, 280, GRAY, 24)
    tdraw(34, 34, 306, 266, LIGHT, 22)

    bottom, bmdraw = _canvas(340, 300)
    bmdraw(20, 20, 320, 280, TEAL, 24)

    views = Views(
        views={
            "front": _make_view("front", front, "front"),
            "left": _make_view("left", left, "left"),
            "back": _make_view("back", back, "back"),
        },
        warnings=[],
        plans={
            "top": _make_view("top", top, "top"),
            "bottom": _make_view("bottom", bottom, "bottom"),
            "inside": _make_view("inside", bottom, "inside"),
        },
    )
    tire_profile = [[0.03, 0.0], [0.11, -0.02], [0.11, 0.02], [0.03, 0.012]]
    parts = [
        {"name": "upper_shell", "group": "shell", "shape": "extrude", "color": "#e0e0e0",
         "position": [0, 0.2, 0], "size": [1, 1, 0.2], "rotation": [0, 90, 0],
         "profile": [[-0.1, 0.1], [0.1, 0.1], [0.1, 0.2]]},
        {"name": "top_protrusion", "group": "shell", "shape": "rounded_box", "color": "#5c5c5c",
         "position": [0, 0.455, 0], "size": [0.15, 0.05, 0.15], "rotation": [0, 0, 0]},
        {"name": "左前轮胎", "group": "左前车轮", "shape": "lathe", "color": "#2e2e2e",
         "position": [-0.26, 0.11, 0.12], "size": [1, 1, 1], "rotation": [0, 0, 90],
         "profile": tire_profile, "role": "rotor"},
        {"name": "右前轮胎", "group": "右前车轮", "shape": "lathe", "color": "#2e2e2e",
         "position": [0.26, 0.11, 0.12], "size": [1, 1, 1], "rotation": [0, 0, -90],
         "profile": tire_profile, "role": "rotor"},
        {"name": "左前轮毂", "group": "左前车轮", "shape": "cylinder", "color": "#bdbdbd",
         "position": [-0.26, 0.11, 0.12], "size": [0.04, 0.03, 0.04], "rotation": [0, 0, 90]},
        {"name": "右前轮毂", "group": "右前车轮", "shape": "cylinder", "color": "#bdbdbd",
         "position": [0.26, 0.11, 0.12], "size": [0.04, 0.03, 0.04], "rotation": [0, 0, -90]},
        {"name": "内支承梁", "group": "支承", "shape": "box", "color": "#2a2a2a",
         "position": [0, 0.14, 0], "size": [0.4, 0.12, 0.3], "rotation": [0, 0, 0]},
    ]
    return views, parts


class PlanShellClearanceTest(unittest.TestCase):
    def test_chassis_clears_ground_uses_accent_colour_and_keeps_tires(self):
        views, parts = _raised_scene()
        out, warnings = refine_shell(views, parts, HEIGHT)
        for p in out:
            _assert_schema(self, p)
        upper = next(p for p in out if p["name"] == "upper_shell")
        base = next(p for p in out if p["name"] == "chassis_base")
        base_bottom = base["position"][1] - base["size"][2] / 2.0
        base_top = base["position"][1] + base["size"][2] / 2.0
        upper_bottom = upper["position"][1] - upper["size"][2] / 2.0
        self.assertGreater(base_bottom, 0.04)
        self.assertLess(base_bottom, 0.14)
        self.assertAlmostEqual(base_bottom + base["size"][2], base_top, places=4)
        self.assertAlmostEqual(base_top, upper_bottom, places=4)
        self.assertTrue(any("净空" in w for w in warnings))

        # Chassis takes the measured deep-teal accent, never the top radar grey.
        def rgb(hex_color):
            return tuple(int(hex_color[i:i + 2], 16) for i in (1, 3, 5))
        base_rgb = rgb(base["color"])
        for got, want in zip(base_rgb, TEAL):
            self.assertLess(abs(got - want), 16)
        self.assertGreater(sum(abs(g - w) for g, w in zip(base_rgb, GRAY)), 60)
        for keep in ("左前轮胎", "右前轮胎", "左前轮毂", "右前轮毂", "内支承梁"):
            self.assertEqual(next(p for p in out if p["name"] == keep),
                             next(p for p in parts if p["name"] == keep))

    def test_lathe_tire_notches_cut_both_sides_and_keep_centre_skeleton(self):
        views, parts = _raised_scene()
        out, _ = refine_shell(views, parts, HEIGHT)
        base = next(p for p in out if p["name"] == "chassis_base")
        prof = np.asarray(base["profile"], dtype=np.float32).reshape(-1, 1, 2)
        z_world = 0.12 + 0.05  # inside the wheel band, away from its centre
        y_prof = -z_world
        for x in (-0.30, 0.30):
            self.assertLess(cv2.pointPolygonTest(prof, (float(x), float(y_prof)), False), 0)
        for x in (0.0, -0.18, 0.18):
            self.assertGreaterEqual(cv2.pointPolygonTest(prof, (float(x), float(y_prof)), False), 0)
        # Outside the wheel band the full body width remains.
        for x in (-0.30, 0.30):
            self.assertGreaterEqual(cv2.pointPolygonTest(prof, (float(x), 0.15), False), 0)

    def test_wheel_notches_retreat_laterally_and_extend_longitudinally(self):
        views, parts = _raised_scene()
        out, _ = refine_shell(views, parts, HEIGHT)
        base = next(p for p in out if p["name"] == "chassis_base")
        prof = np.asarray(base["profile"], dtype=np.float32).reshape(-1, 1, 2)
        wheel_z, wheel_r, inner_x = 0.12, 0.11, 0.24

        def inside(x, z):
            return cv2.pointPolygonTest(prof, (float(x), -float(z)), False) >= 0

        # Lateral retreat must cover bevel re-expansion plus contour simplification,
        # leaving a gap inboard of the tire inner face instead of cutting flush.
        probe_x = inner_x - 0.015
        for x in (-probe_x, probe_x):
            self.assertFalse(inside(x, wheel_z))

        # Axial notch extends 20%-28% of radius past the wheel, but not indefinitely.
        z_cut = wheel_r * 1.13
        z_keep = wheel_r * 1.36
        for x in (-0.28, 0.28):
            self.assertFalse(inside(x, wheel_z + z_cut))
            self.assertFalse(inside(x, wheel_z - z_cut))
            self.assertTrue(inside(x, wheel_z + z_keep))
            self.assertTrue(inside(x, wheel_z - z_keep))

        # Centre skeleton and full body width outside the notch stay unchanged.
        for x in (0.0, -0.18, 0.18):
            self.assertTrue(inside(x, wheel_z))
        for x in (-0.30, 0.30):
            self.assertTrue(inside(x, wheel_z + z_keep))

    def test_panel_lights_sit_proud_of_shell_and_are_symmetric(self):
        views, parts = _raised_scene()
        out, warnings = refine_shell(views, parts, HEIGHT)
        panel = next((p for p in out if p["name"] == "front_panel"), None)
        self.assertIsNotNone(panel)
        lights = [p for p in out if p["name"].startswith("front_light_")]
        self.assertEqual(len(lights), 2)
        self.assertTrue(any("指示灯" in w for w in warnings))
        xs = [float(p["position"][0]) for p in lights]
        self.assertAlmostEqual(xs[0] + xs[1], 2.0 * float(panel["position"][0]), places=2)
        self.assertLess(xs[0], float(panel["position"][0]) - 0.03)
        self.assertGreater(xs[1], float(panel["position"][0]) + 0.03)
        for light in lights:
            self.assertEqual(light["shape"], "cylinder")
            for got, want in zip(tuple(int(light["color"][i:i + 2], 16) for i in (1, 3, 5)), GREEN):
                self.assertLess(abs(got - want), 12)
        upper = next(p for p in out if p["name"] == "upper_shell")
        # density-shell keeps the true profile silhouette without outward bevel expansion.
        front_z = max(-float(pt[1]) for pt in upper["profile"])
        panel_outer = float(panel["position"][2]) + float(panel["size"][2]) / 2.0
        self.assertGreater(panel_outer, front_z)
        for light in lights:
            z_c = float(light["position"][2])
            thickness = float(light["size"][1])
            self.assertGreater(z_c - thickness / 2.0, front_z)  # no part buried inside shell
            self.assertGreater(z_c + thickness / 2.0, panel_outer + 0.001)  # visibly proud of panel

    def test_upper_cover_not_notched_when_wheel_top_below_split(self):
        views, parts = _raised_scene()
        out, warnings = refine_shell(views, parts, HEIGHT)
        upper = next(p for p in out if p["name"] == "upper_shell")
        base = next(p for p in out if p["name"] == "chassis_base")
        up = np.asarray(upper["profile"], dtype=np.float32).reshape(-1, 1, 2)
        bprof = np.asarray(base["profile"], dtype=np.float32).reshape(-1, 1, 2)
        for x in (-0.30, 0.30):
            self.assertGreaterEqual(cv2.pointPolygonTest(up, (float(x), -0.17), False), 0)
            self.assertLess(cv2.pointPolygonTest(bprof, (float(x), -0.17), False), 0)
        self.assertFalse(any("上盖" in w and "缺口" in w for w in warnings))

    def test_trapezoid_front_panel_uses_contour_extrude_and_lights_contact(self):
        views, parts = _raised_scene()
        front, fdraw = _canvas(360, 240)
        fdraw(30, 48, 330, 122, LIGHT)
        fdraw(30, 100, 330, 186, TEAL)
        cv2.fillPoly(front, [np.array([[150, 66], [210, 66], [242, 108], [118, 108]], np.int32)], BLACK)
        cv2.circle(front, (160, 87), 8, GREEN, -1)
        cv2.circle(front, (200, 87), 8, GREEN, -1)
        cv2.circle(front, (87, 181), 39, (28, 28, 28), -1)
        cv2.circle(front, (273, 181), 39, (28, 28, 28), -1)
        views.views["front"] = _make_view("front", front, "front")
        out, warnings = refine_shell(views, parts, HEIGHT)
        for p in out:
            _assert_schema(self, p)
        panel = next(p for p in out if p["name"] == "front_panel")
        self.assertEqual(panel["shape"], "extrude")
        self.assertEqual(panel["rotation"], [0.0, 0.0, 0.0])
        self.assertEqual(panel["size"][0], 1.0)
        self.assertEqual(panel["size"][1], 1.0)
        self.assertLess(len(panel["profile"]), 48)
        xs = [pt[0] for pt in panel["profile"]]
        ys = [pt[1] for pt in panel["profile"]]
        self.assertLess(max(abs(v) for v in xs), 0.22)
        self.assertLess(max(abs(v) for v in ys), 0.10)
        lights = [p for p in out if p["name"].startswith("front_light_")]
        self.assertGreaterEqual(len(lights), 2)
        upper = next(p for p in out if p["name"] == "upper_shell")
        front_z = max(-float(pt[1]) for pt in upper["profile"])
        panel_outer = float(panel["position"][2]) + float(panel["size"][2]) / 2.0
        for light in lights:
            z_c = float(light["position"][2])
            lt = float(light["size"][1])
            self.assertGreater(z_c - lt / 2.0, front_z)
            self.assertGreater(z_c + lt / 2.0, panel_outer + 0.001)

    def _panel_profile_for_front(self, front):
        views, parts = _raised_scene()
        views.views["front"] = _make_view("front", front, "front")
        out, _ = refine_shell(views, parts, HEIGHT)
        panel = next(p for p in out if p["name"] == "front_panel")
        self.assertEqual(panel["shape"], "extrude")
        return panel

    def test_noisy_near_convex_panel_spikes_are_removed_bounds_and_lights_kept(self):
        front, fdraw = _canvas(360, 240)
        fdraw(30, 48, 330, 122, LIGHT)
        fdraw(30, 100, 330, 186, TEAL)
        trap = np.array([[150, 66], [210, 66], [242, 108], [118, 108]], np.int32)
        cv2.fillPoly(front, [trap], BLACK)
        for x0 in range(154, 208, 9):
            cv2.fillPoly(front, [np.array([[x0, 66], [x0 + 4, 50], [x0 + 7, 66]], np.int32)], BLACK)
        for y0 in range(76, 106, 9):
            cv2.fillPoly(front, [np.array([[150 - (y0 - 66) * 0.52, y0],
                                           [148 - (y0 - 66) * 0.52 - 10, y0 + 4],
                                           [151 - (y0 - 66) * 0.52, y0 + 7]], np.int32)], BLACK)
        cv2.circle(front, (160, 87), 8, GREEN, -1)
        cv2.circle(front, (200, 87), 8, GREEN, -1)
        cv2.circle(front, (87, 181), 39, (28, 28, 28), -1)
        cv2.circle(front, (273, 181), 39, (28, 28, 28), -1)
        clean_front, cdraw = _canvas(360, 240)
        cdraw(30, 48, 330, 122, LIGHT)
        cdraw(30, 100, 330, 186, TEAL)
        cv2.fillPoly(clean_front, [trap], BLACK)
        cv2.circle(clean_front, (160, 87), 8, GREEN, -1)
        cv2.circle(clean_front, (200, 87), 8, GREEN, -1)
        cv2.circle(clean_front, (87, 181), 39, (28, 28, 28), -1)
        cv2.circle(clean_front, (273, 181), 39, (28, 28, 28), -1)
        noisy = self._panel_profile_for_front(front)
        clean = self._panel_profile_for_front(clean_front)
        self.assertLessEqual(len(noisy["profile"]), 16)
        nxs = [pt[0] for pt in noisy["profile"]]
        nys = [pt[1] for pt in noisy["profile"]]
        cxs = [pt[0] for pt in clean["profile"]]
        cys = [pt[1] for pt in clean["profile"]]
        self.assertLessEqual(max(nxs) - min(nxs), (max(cxs) - min(cxs)) * 1.08)
        self.assertLessEqual(max(nys) - min(nys), (max(cys) - min(cys)) * 1.08)
        self.assertAlmostEqual((max(nxs) + min(nxs)) / 2.0, (max(cxs) + min(cxs)) / 2.0, delta=0.02)
        self.assertAlmostEqual((max(nys) + min(nys)) / 2.0, (max(cys) + min(cys)) / 2.0, delta=0.02)
        # Panel thickness and light contact are unchanged by despiking.
        self.assertAlmostEqual(noisy["position"][2], clean["position"][2], places=4)
        self.assertAlmostEqual(noisy["size"][2], clean["size"][2], places=4)

    def test_panel_with_large_notch_keeps_concave_silhouette(self):
        front, fdraw = _canvas(360, 240)
        fdraw(30, 48, 330, 122, LIGHT)
        fdraw(30, 100, 330, 186, TEAL)
        cv2.rectangle(front, (118, 66), (242, 108), BLACK, -1)
        cv2.rectangle(front, (164, 60), (196, 90), LIGHT, -1)
        cv2.circle(front, (140, 96), 7, GREEN, -1)
        cv2.circle(front, (220, 96), 7, GREEN, -1)
        cv2.circle(front, (87, 181), 39, (28, 28, 28), -1)
        cv2.circle(front, (273, 181), 39, (28, 28, 28), -1)
        panel = self._panel_profile_for_front(front)
        prof = np.asarray(panel["profile"], dtype=np.float32).reshape(-1, 1, 2)
        area = abs(float(cv2.contourArea(prof)))
        hull = cv2.convexHull(prof)
        hull_area = abs(float(cv2.contourArea(hull)))
        self.assertLess(area, hull_area * 0.90)
        ys = [pt[1] for pt in panel["profile"]]
        # The open notch at the top centre stays outside the concave silhouette.
        test_pt = (0.0, (max(ys) + min(ys)) / 2.0 + 0.01)
        self.assertLess(cv2.pointPolygonTest(prof, test_pt, False), 0)

    def test_rounded_panel_without_contour_evidence_stays_rounded_box(self):
        views, parts = _raised_scene()
        out, _ = refine_shell(views, parts, HEIGHT)
        panel = next(p for p in out if p["name"] == "front_panel")
        self.assertEqual(panel["shape"], "rounded_box")

    def test_back_door_sharing_accent_colour_with_dark_trim_is_detected(self):
        views, parts = _raised_scene(back_variant=True)
        out, warnings = refine_shell(views, parts, HEIGHT)
        door = next((p for p in out if p["name"] == "back_panel"), None)
        self.assertIsNotNone(door)
        self.assertEqual(door["shape"], "rounded_box")
        self.assertLess(door["position"][2], -0.1)
        self.assertGreater(door["size"][0], 0.15)
        self.assertGreater(door["size"][1], 0.08)
        self.assertIn("检修门", "".join(warnings))


if __name__ == "__main__":
    unittest.main()
