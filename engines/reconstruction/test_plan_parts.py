"""Offline synthetic tests for plan_parts.refine_from_plans (no network/user data)."""
from __future__ import annotations

import copy
import sys
import types
import unittest
from pathlib import Path

import cv2
import numpy as np

ENGINE_DIR = Path(__file__).resolve().parent
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

from plan_parts import refine_from_plans  # noqa: E402
from plan_parts import _part_bounds  # noqa: E402

HEIGHT_M = 0.5
W_M, D_M = 0.6, 0.44
PX = 0.0025
CANVAS_W, CANVAS_H = 320, 300
BX0, BY0, BX1, BY1 = 72, 30, 248, 270
BCX, BCY = 160.0, 150.0
SHELL_RGB = (150, 150, 150)


def _make_view(key: str, rgb: np.ndarray):
    arr = rgb.astype(np.int16)
    mn, mx = arr.min(axis=2), arr.max(axis=2)
    fg = ~((mn >= 240) & ((mx - mn) <= 18))
    n, labels, stats, _ = cv2.connectedComponentsWithStats(fg.astype(np.uint8), connectivity=8)
    keep = np.zeros_like(fg)
    for i in range(1, n):
        if int(stats[i, cv2.CC_STAT_AREA]) >= 32:
            keep |= labels == i
    ys, xs = np.nonzero(keep)
    x0, x1, y0, y1 = int(xs.min()), int(xs.max()), int(ys.min()), int(ys.max())
    return types.SimpleNamespace(
        key=key, rgb=rgb, mask=keep, x0=x0, y0=y0, x1=x1, y1=y1,
        cx=(x0 + x1) / 2.0, bottom=float(y1), height=float(y1 - y0),
    )


def _top_sheet(sensor_xy=(0.07, 0.04), sensor_r=20, sensor_color=(32, 32, 38)):
    img = np.full((CANVAS_H, CANVAS_W, 3), 255, dtype=np.uint8)
    cv2.rectangle(img, (BX0, BY0), (BX1, BY1), SHELL_RGB, -1)
    sx, sz = sensor_xy
    u = int(round(BCX + sz / PX))
    v = int(round(BCY - sx / PX))
    cv2.circle(img, (u, v), sensor_r, sensor_color, -1)
    return _make_view("top", img)


def _bottom_sheet(plate=(0.0, -0.10, 0.10, 0.14, (40, 90, 200))):
    img = np.full((CANVAS_H, CANVAS_W, 3), 255, dtype=np.uint8)
    cv2.rectangle(img, (BX0, BY0), (BX1, BY1), SHELL_RGB, -1)
    # symmetric dark wheel blobs: bottom x = -(cy-v)*W/h, center x=+-0.22, width 0.06
    for sign in (1.0, -1.0):
        v_c = BCY + sign * 0.22 / PX
        u_c = BCX + 0.10 / PX
        cv2.rectangle(img, (int(u_c - 16), int(v_c - 12)), (int(u_c + 16), int(v_c + 12)), (25, 25, 28), -1)
    if plate is not None:
        px, pz, psx, psz, col = plate
        u_c = BCX + pz / PX
        v_c = BCY + px / PX
        cv2.rectangle(img, (int(u_c - psz / 2 / PX), int(v_c - psx / 2 / PX)),
                      (int(u_c + psz / 2 / PX), int(v_c + psx / 2 / PX)), col, -1)
    return _make_view("bottom", img)


def _roller_bottom_sheet(axis="X", color=(216, 101, 25)):
    img = np.full((CANVAS_H, CANVAS_W, 3), 255, dtype=np.uint8)
    cv2.rectangle(img, (BX0, BY0), (BX1, BY1), SHELL_RGB, -1)
    for sign in (1.0, -1.0):
        v_c = BCY + sign * 0.22 / PX
        u_c = BCX + 0.10 / PX
        cv2.rectangle(img, (int(u_c - 16), int(v_c - 12)), (int(u_c + 16), int(v_c + 12)), (25, 25, 28), -1)
    if axis == "X":
        cv2.rectangle(img, (int(BCX - 6), int(BCY - 40)), (int(BCX + 6), int(BCY + 40)), color, -1)
    else:
        cv2.rectangle(img, (int(BCX - 40), int(BCY - 6)), (int(BCX + 40), int(BCY + 6)), color, -1)
    return _make_view("bottom", img)


def _tool_sheet(bar_color=(216, 101, 25)):
    img = np.full((CANVAS_H, CANVAS_W, 3), 255, dtype=np.uint8)
    cv2.rectangle(img, (70, 25), (250, 225), SHELL_RGB, -1)
    if bar_color is not None:
        cv2.rectangle(img, (80, 198), (240, 205), bar_color, -1)
    return _make_view("tool", img)


def _inside_sheet(modules=None):
    img = np.full((CANVAS_H, CANVAS_W, 3), 255, dtype=np.uint8)
    cv2.rectangle(img, (BX0, BY0), (BX1, BY1), SHELL_RGB, -1)
    if modules is None:
        modules = [
            ("rect", 0.06, 0.04, 0.10, 0.14, (205, 60, 50)),
            ("circle", -0.10, -0.06, 0.08, 0.08, (40, 130, 190)),
        ]
    for kind, x, z, sx, sz, col in modules:
        u_c = BCX + z / PX
        v_c = BCY - x / PX
        if kind == "circle":
            cv2.circle(img, (int(round(u_c)), int(round(v_c))), int(round(0.5 * sx / PX)), col, -1)
        else:
            cv2.rectangle(img, (int(round(u_c - 0.5 * sz / PX)), int(round(v_c - 0.5 * sx / PX))),
                          (int(round(u_c + 0.5 * sz / PX)), int(round(v_c + 0.5 * sx / PX))), col, -1)
    return _make_view("inside", img)


def _tire_profile(r=0.10, thk=0.14):
    hw = thk / 2.0
    return [[0.001, -hw * 0.86], [0.35 * r, -hw], [0.75 * r, -hw], [0.95 * r, -hw * 0.5],
            [r, -hw * 0.2], [r, hw * 0.2], [0.95 * r, hw * 0.5], [0.75 * r, hw], [0.35 * r, hw], [0.001, hw * 0.86]]


def _base_parts():
    shell = {
        "name": "shell_body", "group": "shell", "shape": "extrude", "color": "#969696",
        "position": [0.0, 0.0, 0.0], "size": [1.0, 1.0, W_M], "rotation": [0.0, 90.0, 0.0],
        "profile": [[-0.22, 0.05], [-0.22, 0.48], [0.22, 0.48], [0.22, 0.05]],
    }
    top = {
        "name": "top_protrusion", "group": "shell", "shape": "rounded_box", "color": "#8a8a8a",
        "position": [0.0, 0.5, 0.0], "size": [0.22, 0.04, 0.18], "rotation": [0.0, 0.0, 0.0],
        "bevel": 0.01,
    }
    panel = {
        "name": "front_panel", "group": "shell", "shape": "rounded_box", "color": "#555555",
        "position": [0.0, 0.25, 0.225], "size": [0.20, 0.20, 0.02], "rotation": [0.0, 0.0, 0.0],
    }
    beam = {
        "name": "内支承梁", "group": "支承", "shape": "box", "color": "#444444",
        "position": [0.0, 0.16, 0.0], "size": [0.18, 0.12, 0.24], "rotation": [0.0, 0.0, 0.0],
    }
    arm_l = {
        "name": "左1轮轴支臂", "group": "支承", "shape": "cylinder", "color": "#444444",
        "position": [-0.14, 0.10, 0.10], "size": [0.02, 0.06, 0.02], "rotation": [0.0, 0.0, 90.0],
    }
    arm_r = {
        "name": "右1轮轴支臂", "group": "支承", "shape": "cylinder", "color": "#444444",
        "position": [0.14, 0.10, 0.10], "size": [0.02, 0.06, 0.02], "rotation": [0.0, 0.0, -90.0],
    }
    tires = []
    for side, sign, rot in (("左", -1.0, [0.0, 0.0, 90.0]), ("右", 1.0, [0.0, 0.0, -90.0])):
        tires.append({
            "name": f"{side}1轮胎", "group": f"{side}1车轮", "shape": "lathe",
            "color": "#1c1c20", "position": [sign * 0.255, 0.10, 0.10],
            "size": [1, 1, 1], "rotation": rot, "role": "rotor",
            "material": "matte_elastomer", "profile": _tire_profile(),
        })
    brush = {
        "name": "刷盘1", "group": "刷盘1", "shape": "cylinder", "color": "#333333",
        "position": [0.18, 0.10, 0.26], "size": [0.08, 0.03, 0.08], "rotation": [90.0, 0.0, 0.0],
        "role": "rotor",
    }
    return [shell, top, panel, beam, arm_l, arm_r, *tires, brush]


def _views(plans):
    def base(key, x0, x1, y0=20, y1=220):
        return types.SimpleNamespace(key=key, x0=x0, x1=x1, y0=y0, y1=y1, cx=(x0 + x1) / 2.0,
                                     bottom=float(y1), height=float(y1 - y0))
    base_views = {
        "front": base("front", 30, 270),   # W = 0.5*240/200 = 0.6
        "left": base("left", 68, 244),     # D = 0.5*176/200 = 0.44
        "back": base("back", 30, 270),
    }
    return types.SimpleNamespace(views=base_views, warnings=[], plans=plans)


class PlanPartsTest(unittest.TestCase):
    def test_none_plans_returns_original_parts_and_no_warnings(self):
        parts = _base_parts()
        before = copy.deepcopy(parts)
        out, warnings = refine_from_plans(_views(None), parts, HEIGHT_M)
        self.assertEqual(warnings, [])
        self.assertEqual(out, before)
        self.assertEqual(parts, before)

    def test_synthetic_plans_modify_top_wheels_and_inside(self):
        parts = _base_parts()
        plans = {
            "top": _top_sheet(),
            "bottom": _bottom_sheet(),
            "inside": _inside_sheet(),
        }
        out, warnings = refine_from_plans(_views(plans), parts, HEIGHT_M)
        self.assertEqual(parts, _base_parts(), "input parts must not be mutated")
        wtext = "\n".join(warnings)
        for tag in ("俯视", "底面", "拆盖"):
            self.assertIn(tag, wtext)
        self.assertEqual(len(warnings), len(set(warnings)))

        top = next(p for p in out if p["name"] == "top_protrusion")
        self.assertEqual(top["shape"], "cylinder")
        self.assertEqual(top["color"], "#202026")
        self.assertAlmostEqual(top["position"][0], 0.07, delta=0.012)
        self.assertAlmostEqual(top["position"][2], 0.04, delta=0.012)
        self.assertAlmostEqual(top["size"][0], 0.10, delta=0.02)
        self.assertAlmostEqual(top["size"][1], 0.04, delta=1e-6)

        tires = [p for p in out if p["name"].endswith("轮胎")]
        self.assertEqual(len(tires), 2)
        for t in tires:
            sign = -1.0 if "左" in t["name"] else 1.0
            self.assertAlmostEqual(t["position"][0], sign * 0.22, delta=0.015)
            b = _part_bounds(t)
            self.assertAlmostEqual(float(b[1][0] - b[0][0]), 0.06, delta=0.015)

        bottom = [p for p in out if p.get("group") == "底部组件"]
        self.assertGreaterEqual(len(bottom), 1)
        b0 = bottom[0]
        self.assertEqual(b0["color"], "#285ac8")
        self.assertAlmostEqual(b0["position"][0], 0.0, delta=0.012)
        self.assertAlmostEqual(b0["position"][2], -0.10, delta=0.012)
        for v in b0["size"]:
            self.assertGreaterEqual(v, 0.01)
        self.assertGreater(_part_bounds(b0)[0][1], 0.01)

        inside = [p for p in out if p.get("group") == "内部结构"]
        self.assertEqual(len(inside), 2)
        self.assertEqual(sorted(p["name"] for p in inside), ["内部结构1", "内部结构2"])
        beam = next(p for p in out if p["name"] == "内支承梁")
        beam_b = _part_bounds(beam)
        shell_b = _part_bounds(next(p for p in out if p["name"] == "shell_body"))
        for p in inside:
            self.assertNotIn("role", p)
            for bad in ("灯", "转", "light", "rotor"):
                self.assertNotIn(bad, p["name"].lower())
                self.assertNotIn(bad, p.get("group", "").lower())
            for v in p["size"]:
                self.assertGreaterEqual(v, 0.01)
            b = _part_bounds(p)
            self.assertGreater(b[0][1], 0.02, "inside module must not touch ground")
            self.assertGreaterEqual(b[0][0], shell_b[0][0] - 1e-6)
            self.assertLessEqual(b[1][0], shell_b[1][0] + 1e-6)
            self.assertGreaterEqual(b[0][2], shell_b[0][2] - 1e-6)
            self.assertLessEqual(b[1][2], shell_b[1][2] + 1e-6)
            self.assertGreaterEqual(b[0][1], shell_b[0][1] - 1e-6)
            self.assertLessEqual(b[1][1], shell_b[1][1] + 1e-6)
            self.assertFalse(np.all(b[0] < beam_b[1]) and np.all(beam_b[0] < b[1]),
                             f"{p['name']} overlaps support beam")
        shapes = {p["shape"] for p in inside}
        self.assertIn("rounded_box", shapes)
        self.assertIn("cylinder", shapes)
        colors = {p["color"] for p in inside}
        self.assertIn("#cd3c32", colors)
        self.assertIn("#2882be", colors)

        # positions/sizes measured from image
        rect = next(p for p in inside if p["shape"] == "rounded_box")
        self.assertAlmostEqual(rect["position"][0], 0.06, delta=0.015)
        self.assertAlmostEqual(rect["position"][2], 0.04, delta=0.015)
        self.assertAlmostEqual(rect["size"][0], 0.10, delta=0.02)
        self.assertAlmostEqual(rect["size"][2], 0.14, delta=0.02)
        cyl = next(p for p in inside if p["shape"] == "cylinder")
        self.assertAlmostEqual(cyl["position"][0], -0.10, delta=0.015)
        self.assertAlmostEqual(cyl["position"][2], -0.06, delta=0.015)

    def test_changing_inside_position_and_color_changes_output(self):
        a_out, _ = refine_from_plans(_views({
            "top": _top_sheet(), "bottom": _bottom_sheet(), "inside": _inside_sheet(),
        }), _base_parts(), HEIGHT_M)
        mods_b = [
            ("rect", -0.05, -0.05, 0.07, 0.14, (50, 160, 80)),
            ("circle", 0.08, 0.07, 0.07, 0.07, (230, 150, 40)),
        ]
        b_out, _ = refine_from_plans(_views({
            "top": _top_sheet(sensor_xy=(-0.06, -0.05), sensor_r=16, sensor_color=(60, 90, 180)),
            "bottom": _bottom_sheet(plate=(0.02, 0.06, 0.08, 0.10, (180, 60, 160))),
            "inside": _inside_sheet(mods_b),
        }), _base_parts(), HEIGHT_M)
        a_in = [p for p in a_out if p.get("group") == "内部结构"]
        b_in = [p for p in b_out if p.get("group") == "内部结构"]
        self.assertEqual(len(a_in), 2)
        self.assertEqual(len(b_in), 2)
        self.assertNotEqual([(p["position"], p["size"], p["color"], p["shape"]) for p in a_in],
                            [(p["position"], p["size"], p["color"], p["shape"]) for p in b_in])
        b_colors = {p["color"] for p in b_in}
        self.assertTrue({"#32a050", "#e69628"}.issubset(b_colors), b_colors)
        b_rect = next(p for p in b_in if p["shape"] == "rounded_box")
        self.assertAlmostEqual(b_rect["position"][0], -0.05, delta=0.015)
        self.assertAlmostEqual(b_rect["position"][2], -0.05, delta=0.015)
        b_cyl = next(p for p in b_in if p["shape"] == "cylinder")
        self.assertAlmostEqual(b_cyl["position"][0], 0.08, delta=0.015)
        self.assertAlmostEqual(b_cyl["position"][2], 0.07, delta=0.015)
        # top sensor and bottom plate also follow new pixels
        a_top = next(p for p in a_out if p["name"] == "top_protrusion")
        b_top = next(p for p in b_out if p["name"] == "top_protrusion")
        self.assertNotEqual(a_top["position"], b_top["position"])
        self.assertEqual(b_top["color"], "#3c5ab4")
        b_bottom = [p for p in b_out if p.get("group") == "底部组件"]
        self.assertTrue(b_bottom)
        self.assertEqual(b_bottom[0]["color"], "#b43ca0")

    def test_uniform_top_and_inside_reject_without_fabrication(self):
        img = np.full((CANVAS_H, CANVAS_W, 3), 255, dtype=np.uint8)
        cv2.rectangle(img, (BX0, BY0), (BX1, BY1), SHELL_RGB, -1)
        blank = _make_view("top", img)
        inside = _make_view("inside", img.copy())
        out, warnings = refine_from_plans(_views({"top": blank, "inside": inside}), _base_parts(), HEIGHT_M)
        top = next(p for p in out if p["name"] == "top_protrusion")
        self.assertEqual(top, _base_parts()[1], "no evidence must keep original top part")
        self.assertFalse([p for p in out if p.get("group") in ("内部结构", "底部组件")])
        j = "\n".join(warnings)
        self.assertIn("俯视", j)
        self.assertIn("拆盖", j)
        self.assertIn("拒绝", j)

    def test_wheel_update_rejected_when_colliding_obstacle(self):
        parts = _base_parts()
        # thin old tires away from the arm; refined wider tire at +-0.22 would hit the arm
        for p in parts:
            if p["name"].endswith("轮胎"):
                p["profile"] = _tire_profile(thk=0.04)
                p["position"][0] = -0.27 if "左" in p["name"] else 0.27
            if p["name"] == "左1轮轴支臂":
                p["position"] = [-0.19, 0.10, 0.10]
                p["size"] = [0.02, 0.10, 0.02]
        out, warnings = refine_from_plans(_views({"bottom": _bottom_sheet(plate=None)}), parts, HEIGHT_M)
        left = next(p for p in out if p["name"] == "左1轮胎")
        self.assertAlmostEqual(left["position"][0], -0.27, delta=1e-6)
        self.assertIn("干涉", "\n".join(warnings))


    def test_bottom_thin_bar_upgraded_only_with_tool_second_view(self):
        out, warnings = refine_from_plans(
            _views({"bottom": _roller_bottom_sheet("X"), "tool": _tool_sheet()}),
            _base_parts(), HEIGHT_M)
        rollers = [p for p in out if p.get("group") == "底部组件"]
        self.assertEqual(len(rollers), 1, "\n".join(warnings))
        roller = rollers[0]
        self.assertEqual(roller["name"], "底部滚刷1")
        self.assertEqual(roller["shape"], "cylinder")
        self.assertEqual(roller["color"], "#d86519")
        self.assertEqual(roller["rotation"], [0.0, 0.0, 90.0])
        self.assertNotIn("role", roller)
        b = _part_bounds(roller)
        self.assertAlmostEqual(float(b[1][0] - b[0][0]), 0.20, delta=0.03)
        self.assertAlmostEqual(float(b[1][2] - b[0][2]), 0.03, delta=0.015)
        self.assertAlmostEqual(float(b[0][1]), 0.05, delta=0.01)
        j = "\n".join(warnings)
        self.assertIn("tool", j)
        self.assertIn("实测", j)
        self.assertIn("轴沿 X", j)
        self.assertIn("限制", j)

    def test_bottom_long_axis_z_maps_to_z_rotation_not_forced_x(self):
        out, warnings = refine_from_plans(
            _views({"bottom": _roller_bottom_sheet("Z"), "tool": _tool_sheet()}),
            _base_parts(), HEIGHT_M)
        rollers = [p for p in out if p.get("group") == "底部组件"]
        self.assertEqual(len(rollers), 1, "\n".join(warnings))
        roller = rollers[0]
        self.assertEqual(roller["shape"], "cylinder")
        self.assertEqual(roller["rotation"], [90.0, 0.0, 0.0])
        b = _part_bounds(roller)
        self.assertAlmostEqual(float(b[1][2] - b[0][2]), 0.20, delta=0.03)
        self.assertAlmostEqual(float(b[1][0] - b[0][0]), 0.03, delta=0.015)
        self.assertAlmostEqual(float(b[0][1]), 0.05, delta=0.01)

    def test_bottom_only_and_mismatched_tool_stay_conservative_rect(self):
        bottom = _roller_bottom_sheet("X")
        for tool in (None, _tool_sheet(bar_color=(40, 90, 210))):
            plans = {"bottom": bottom}
            if tool is not None:
                plans["tool"] = tool
            out, warnings = refine_from_plans(_views(plans), _base_parts(), HEIGHT_M)
            comps = [p for p in out if p.get("group") == "底部组件"]
            self.assertEqual(len(comps), 1, "\n".join(warnings))
            part = comps[0]
            self.assertEqual(part["shape"], "rounded_box")
            self.assertEqual(part["name"], "底部组件1")
            self.assertNotIn("role", part)
            b = _part_bounds(part)
            self.assertAlmostEqual(float(b[0][1]), 0.02, delta=0.006)
            self.assertIn("不升级为圆柱", "\n".join(warnings))

    def test_squashed_edge_circle_restored_to_min_diameter_before_axis_check(self):
        img = np.full((260, 400, 3), 255, dtype=np.uint8)
        cv2.rectangle(img, (40, 30), (359, 229), SHELL_RGB, -1)
        inside = _make_view("inside", img)
        fake = types.ModuleType("plan_regions")
        regions = {
            "inside": [
                {"u": 199.5, "v": 63.2, "width": 60.0, "height": 60.0,
                 "color": "#28bec8", "shape": "circle", "area": 2827},
            ],
            "bottom": [],
        }
        fake.plan_regions = lambda view, kind: regions.get(kind, [])
        old = sys.modules.get("plan_regions")
        sys.modules["plan_regions"] = fake
        try:
            out, warnings = refine_from_plans(
                _views_equal_wd({"inside": inside}), _base_parts(), HEIGHT_M)
        finally:
            if old is None:
                sys.modules.pop("plan_regions", None)
            else:
                sys.modules["plan_regions"] = old
        inside_parts = [p for p in out if p.get("group") == "内部结构"]
        self.assertEqual(len(inside_parts), 1, "\n".join(warnings))
        part = inside_parts[0]
        self.assertEqual(part["shape"], "cylinder")
        self.assertAlmostEqual(part["size"][0], part["size"][2], delta=1e-6)
        self.assertLess(part["size"][0], 0.15)
        self.assertGreater(part["size"][0], 0.08)
        j = "\n".join(warnings)
        self.assertIn("不等比压扁", j)
        self.assertIn("真尺寸", j)


NOISE_PALETTE = [
    (200, 40, 60), (40, 160, 60), (210, 190, 40), (160, 40, 180),
    (230, 90, 20), (90, 200, 40), (130, 30, 80), (60, 120, 40),
    (170, 150, 20), (120, 60, 40), (200, 120, 140),
]


def _paint_noisy_shell(img, x0=92, y0=50, x1=228, y1=250, cell=6):
    """Dense multi-colour block noise; old dominant-colour detector collapses, colour regions stay tiny."""
    h, w = img.shape[:2]
    ix = 0
    for y in range(y0, y1, cell):
        iy = (y - y0) // cell
        ix = 0
        for x in range(x0, x1, cell):
            col = NOISE_PALETTE[(ix * 3 + iy * 5) % len(NOISE_PALETTE)]
            img[y:min(y1, y + cell), x:min(x1, x + cell)] = col
            ix += 1


def _noisy_inside_sheet():
    img = np.full((CANVAS_H, CANVAS_W, 3), 255, dtype=np.uint8)
    cv2.rectangle(img, (BX0, BY0), (BX1, BY1), SHELL_RGB, -1)
    _paint_noisy_shell(img)
    # blue long box along Z (x=0.02, z=0.0, sx=0.07, sz=0.20)
    cv2.rectangle(img, (120, 128), (199, 155), (40, 90, 210), -1)
    # orange long box (x=-0.10, z=0.02, sx=0.07, sz=0.16)
    cv2.rectangle(img, (136, 176), (199, 203), (230, 150, 40), -1)
    # cyan round fan (x=0.10, z=-0.10, d=0.08)
    cv2.circle(img, (120, 110), 16, (40, 190, 200), -1)
    return _make_view("inside", img)


def _noisy_bottom_sheet():
    img = np.full((CANVAS_H, CANVAS_W, 3), 255, dtype=np.uint8)
    cv2.rectangle(img, (BX0, BY0), (BX1, BY1), SHELL_RGB, -1)
    _paint_noisy_shell(img)
    # dark roller: long axis along Z (image horizontal), x=0.0, z=0.0, diameter 0.07, length 0.28
    cv2.rectangle(img, (104, 136), (215, 163), (35, 35, 40), -1)
    return _make_view("bottom", img)


def _views_equal_wd(plans):
    return types.SimpleNamespace(
        views={k: types.SimpleNamespace(key=k, x0=30, x1=270, y0=20, y1=220, cx=150.0, bottom=220.0, height=200.0)
               for k in ("front", "left", "back")},
        warnings=[], plans=plans,
    )


class PlanRegionsFusionTest(unittest.TestCase):
    def _without_external_regions(self, fn):
        old = sys.modules.get("plan_regions")
        sys.modules["plan_regions"] = None
        try:
            return fn()
        finally:
            if old is None:
                sys.modules.pop("plan_regions", None)
            else:
                sys.modules["plan_regions"] = old

    def test_noisy_colour_sheet_yields_inside_modules_and_roller(self):
        out, warnings = self._without_external_regions(lambda: refine_from_plans(_views({
            "inside": _noisy_inside_sheet(),
            "bottom": _noisy_bottom_sheet(),
        }), _base_parts(), HEIGHT_M))
        inside = [p for p in out if p.get("group") == "内部结构"]
        self.assertEqual(len(inside), 3, "\n".join(warnings))
        colors = {p["color"] for p in inside}
        self.assertTrue({"#285ad2", "#e69628", "#28bec8"}.issubset(colors), colors)
        shapes = sorted(p["shape"] for p in inside)
        self.assertEqual(shapes, ["cylinder", "rounded_box", "rounded_box"])
        cyl = next(p for p in inside if p["shape"] == "cylinder")
        self.assertAlmostEqual(cyl["position"][0], 0.10, delta=0.015)
        self.assertAlmostEqual(cyl["position"][2], -0.10, delta=0.015)
        self.assertAlmostEqual(cyl["size"][0], 0.08, delta=0.02)
        for p in inside:
            b = _part_bounds(p)
            self.assertGreater(b[0][1], 0.02)
            self.assertIsNotNone(p.get("rotation"))

        bottom = [p for p in out if p.get("group") == "底部组件"]
        self.assertEqual(len(bottom), 1, "\n".join(warnings))
        roller = bottom[0]
        self.assertEqual(roller["shape"], "cylinder")
        self.assertEqual(roller["color"], "#232328")
        self.assertEqual(roller["rotation"], [90.0, 0.0, 0.0])
        self.assertAlmostEqual(roller["position"][2], 0.0, delta=0.02)
        rb = _part_bounds(roller)
        span_x = float(rb[1][0] - rb[0][0])
        span_z = float(rb[1][2] - rb[0][2])
        self.assertAlmostEqual(span_z, 0.28, delta=0.03)
        self.assertGreater(span_x, 0.02)
        self.assertLessEqual(span_x, 0.07 + 1e-6)
        self.assertGreater(span_z, span_x * 2.5)
        j = "\n".join(warnings)
        self.assertIn("滚刷", j)
        self.assertIn("可测", j)
        self.assertIn("推定", j)

    def test_aspect_mismatch_reports_per_axis_calibration_not_trusted_ratio(self):
        # top row W=D=0.6; plan silhouette w/h=1.48 -> must use per-axis calibration
        img = np.full((250, 320, 3), 255, dtype=np.uint8)
        cv2.rectangle(img, (60, 60), (260, 195), SHELL_RGB, -1)
        cv2.rectangle(img, (130, 90), (190, 165), (40, 90, 210), -1)
        view = _make_view("inside", img)
        out, warnings = self._without_external_regions(lambda: refine_from_plans(
            _views_equal_wd({"inside": view}), _base_parts(), HEIGHT_M))
        j = "\n".join(warnings)
        self.assertIn("分轴标定", j)
        self.assertNotIn("比例可信", j)
        inside = [p for p in out if p.get("group") == "内部结构"]
        self.assertGreaterEqual(len(inside), 1)

    def test_plan_regions_preferred_and_deduped_for_circle_rect_roller(self):
        fake = types.ModuleType("plan_regions")
        regions = {
            "inside": [
                {"u": 160.0, "v": 142.0, "width": 80.0, "height": 28.0, "color": "#285ad2", "shape": "rect", "area": 2240},
                {"u": 162.0, "v": 143.0, "width": 82.0, "height": 28.0, "color": "#2a5cd4", "shape": "rect", "area": 2250},
                {"u": 168.0, "v": 190.0, "width": 64.0, "height": 28.0, "color": "#e69628", "shape": "rect", "area": 1792},
                {"u": 120.0, "v": 110.0, "width": 32.0, "height": 32.0, "color": "#28bec8", "shape": "circle", "area": 804},
            ],
            "bottom": [
                {"u": 160.0, "v": 150.0, "width": 112.0, "height": 28.0, "color": "#232328", "shape": "roller", "area": 3136},
            ],
        }
        fake.plan_regions = lambda view, kind: regions.get(kind, [])
        old = sys.modules.get("plan_regions")
        sys.modules["plan_regions"] = fake
        try:
            out, warnings = refine_from_plans(_views({
                "inside": _noisy_inside_sheet(), "bottom": _noisy_bottom_sheet(),
            }), _base_parts(), HEIGHT_M)
        finally:
            if old is None:
                sys.modules.pop("plan_regions", None)
            else:
                sys.modules["plan_regions"] = old
        j = "\n".join(warnings)
        self.assertIn("plan_regions", j)
        inside = [p for p in out if p.get("group") == "内部结构"]
        self.assertEqual(len(inside), 3)
        self.assertEqual(sorted(p["shape"] for p in inside), ["cylinder", "rounded_box", "rounded_box"])
        bottom = [p for p in out if p.get("group") == "底部组件"]
        self.assertEqual(len(bottom), 1)
        self.assertEqual(bottom[0]["shape"], "cylinder")
        self.assertEqual(bottom[0]["rotation"], [90.0, 0.0, 0.0])
        self.assertEqual(bottom[0]["color"], "#232328")


if __name__ == "__main__":
    unittest.main()
