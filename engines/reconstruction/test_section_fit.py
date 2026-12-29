"""Offline synthetic tests for section_fit.refine_from_sections (no user data/network)."""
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

from section_fit import refine_from_sections  # noqa: E402

HEIGHT_M = 0.5
W_M, D_M = 0.6, 0.44
PX = 0.0025
CANVAS_W, CANVAS_H = 320, 260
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


def _hex(rgb):
    return "#%02x%02x%02x" % tuple(int(v) for v in rgb)


def _base_parts(module_pos=(0.06, 0.40, 0.04), module_size=(0.10, 0.04, 0.14),
                color=(205, 60, 50), extra=()):
    shell = {
        "name": "shell_body", "group": "shell", "shape": "extrude", "color": "#969696",
        "position": [0.0, 0.0, 0.0], "size": [1.0, 1.0, W_M], "rotation": [0.0, 90.0, 0.0],
        "profile": [[-0.22, 0.05], [-0.22, 0.48], [0.22, 0.48], [0.22, 0.05]],
    }
    module = {
        "name": "内部结构1", "group": "内部结构", "shape": "rounded_box",
        "color": _hex(color), "position": list(module_pos), "size": list(module_size),
        "rotation": [0.0, 0.0, 0.0], "bevel": 0.01,
    }
    return [shell, module, *[copy.deepcopy(p) for p in extra]]


def _base_views(plans, left_view=None):
    def base(key, x0, x1, y0=30, y1=230):
        return types.SimpleNamespace(key=key, x0=x0, x1=x1, y0=y0, y1=y1,
                                     cx=(x0 + x1) / 2.0, bottom=float(y1), height=float(y1 - y0))
    views = {
        "front": base("front", 40, 280),   # W = 0.5 * 240 / 200 = 0.6
        "left": left_view if left_view is not None else base("left", 72, 248),  # D = 0.44
        "back": base("back", 40, 280),
    }
    return types.SimpleNamespace(views=views, warnings=[], plans=plans)


def _draw_world(img, cx, bottom, scale, a0, a1, y0, y1, color):
    u0 = int(round(cx + a0 / scale))
    u1 = int(round(cx + a1 / scale))
    v_top = int(round(bottom - y1 / scale))
    v_bot = int(round(bottom - y0 / scale))
    cv2.rectangle(img, (u0, v_top), (u1 - 1, v_bot - 1), color, -1)


def _section_view(key: str, mod_a, mod_y, mod_color=(205, 60, 50), frame=True):
    """mod_a=(axis_lo, axis_hi) in Z for longitudinal and X for transverse."""
    img = np.full((CANVAS_H, CANVAS_W, 3), 255, dtype=np.uint8)
    if key == "longitudinal":
        x0, x1, cx, bottom = 72, 248, 160.0, 230.0
    else:
        x0, x1, cx, bottom = 40, 280, 160.0, 230.0
    top = 30
    cv2.rectangle(img, (x0, top), (x1 - 1, int(bottom) - 1), SHELL_RGB, -1)
    if frame:
        cv2.rectangle(img, (x0, top), (x1 - 1, int(bottom) - 1), (30, 30, 34), 4)
    _draw_world(img, cx, bottom, PX, mod_a[0], mod_a[1], mod_y[0], mod_y[1], mod_color)
    return _make_view(key, img)


def _sections(mod_y=(0.24, 0.36), color=(205, 60, 50), z=(-0.03, 0.11), x=(0.01, 0.11),
              long_y=None, trans_y=None, long_color=None, trans_color=None):
    return {
        "longitudinal": _section_view("longitudinal", z, long_y or mod_y,
                                      long_color or color),
        "transverse": _section_view("transverse", x, trans_y or mod_y,
                                    trans_color or color),
    }


NOTCH_XZ = [
    (-0.30, -0.35), (0.30, -0.35), (0.30, 0.05), (0.25, 0.05),
    (0.25, 0.30), (0.30, 0.30), (0.30, 0.35), (-0.26, 0.35),
    (-0.26, 0.10), (-0.30, 0.10),
]
ORANGE_RGB = (241, 151, 20)


def _world_xz_shell(position=(0.0, 0.30, 0.0), thickness=0.20, name="upper_shell"):
    return {
        "name": name, "group": "shell", "shape": "extrude", "color": "#f5f4f4",
        "position": list(position), "size": [1.0, 1.0, thickness],
        "rotation": [-90.0, 0.0, 0.0],
        "profile": [[float(x), float(-z)] for x, z in NOTCH_XZ],
    }


def _notch_parts(module_pos, module_size, color=ORANGE_RGB, extra=()):
    parts = _base_parts(module_pos=module_pos, module_size=module_size,
                        color=color, extra=extra)
    parts[0] = _world_xz_shell()
    parts[1]["material"] = {"finish": "matte"}
    return parts


class SectionFitTest(unittest.TestCase):
    def test_legacy_inputs_noop_without_warnings(self):
        parts = _base_parts()
        before = copy.deepcopy(parts)
        old_plans = {"top": object(), "bottom": object(), "inside": object()}
        out, warnings = refine_from_sections(_base_views(old_plans), parts, HEIGHT_M)
        self.assertEqual(warnings, [])
        self.assertEqual(out, before)
        self.assertEqual(parts, before)
        out2, warnings2 = refine_from_sections(_base_views(None), parts, HEIGHT_M)
        self.assertEqual(warnings2, [])
        self.assertEqual(out2, before)

    def test_both_sections_correct_y_and_thickness(self):
        parts = _base_parts()
        before = copy.deepcopy(parts)
        out, warnings = refine_from_sections(_base_views(_sections()), parts, HEIGHT_M)
        self.assertEqual(parts, before, "input parts must not be mutated")
        mod = next(p for p in out if p.get("group") == "内部结构")
        self.assertAlmostEqual(mod["position"][1], 0.30, delta=0.006)
        self.assertAlmostEqual(mod["size"][1], 0.12, delta=0.008)
        text = "\n".join(warnings)
        self.assertIn("剖面-采用", text)
        self.assertIn("纵剖与横剖一致", text)
        self.assertIn("右视-证据不足", text)

    def test_changing_section_yields_different_thickness(self):
        a_out, _ = refine_from_sections(_base_views(_sections(mod_y=(0.24, 0.36))),
                                        _base_parts(), HEIGHT_M)
        b_out, _ = refine_from_sections(_base_views(_sections(mod_y=(0.26, 0.35))),
                                        _base_parts(), HEIGHT_M)
        a_mod = next(p for p in a_out if p.get("group") == "内部结构")
        b_mod = next(p for p in b_out if p.get("group") == "内部结构")
        self.assertAlmostEqual(a_mod["size"][1], 0.12, delta=0.008)
        self.assertAlmostEqual(b_mod["size"][1], 0.09, delta=0.008)
        self.assertAlmostEqual(b_mod["position"][1], 0.305, delta=0.006)
        self.assertGreater(abs(a_mod["size"][1] - b_mod["size"][1]), 0.02)

    def test_single_matching_section_can_correct(self):
        plans = {"longitudinal": _section_view("longitudinal", (-0.03, 0.11), (0.25, 0.37))}
        out, warnings = refine_from_sections(_base_views(plans), _base_parts(), HEIGHT_M)
        mod = next(p for p in out if p.get("group") == "内部结构")
        self.assertAlmostEqual(mod["size"][1], 0.12, delta=0.008)
        self.assertAlmostEqual(mod["position"][1], 0.31, delta=0.006)
        self.assertIn("单剖面证据", "\n".join(warnings))

    def test_reject_color_axis_mismatch_keeps_prior(self):
        parts = _base_parts()
        before = copy.deepcopy(parts)
        # wrong color in both sections
        out, warnings = refine_from_sections(
            _base_views(_sections(color=(205, 60, 50), long_color=(40, 130, 190),
                                 trans_color=(40, 130, 190))), parts, HEIGHT_M)
        self.assertEqual(out, before)
        text = "\n".join(warnings)
        self.assertIn("剖面-证据不足", text)
        self.assertIn("保留拆盖推定", text)
        # wrong axis positions in both sections (far from module Z/X ranges)
        plans = {
            "longitudinal": _section_view("longitudinal", (0.20, 0.34), (0.24, 0.36)),
            "transverse": _section_view("transverse", (0.22, 0.32), (0.24, 0.36)),
        }
        out2, warnings2 = refine_from_sections(_base_views(plans), _base_parts(), HEIGHT_M)
        self.assertEqual(out2, before)
        self.assertIn("未找到颜色与轴向位置/尺寸匹配", "\n".join(warnings2))

    def test_conflicting_long_and_trans_sections_keep_prior(self):
        parts = _base_parts()
        before = copy.deepcopy(parts)
        plans = _sections(long_y=(0.24, 0.36), trans_y=(0.26, 0.32))
        out, warnings = refine_from_sections(_base_views(plans), parts, HEIGHT_M)
        self.assertEqual(out, before)
        text = "\n".join(warnings)
        self.assertIn("剖面-矛盾", text)
        self.assertIn("相互矛盾", text)
        self.assertIn("保留拆盖推定", text)

    def test_reject_out_of_shell_and_wheel_collision(self):
        # measured module exits usable shell/support range
        out, warnings = refine_from_sections(
            _base_views(_sections(mod_y=(0.42, 0.48))), _base_parts(), HEIGHT_M)
        self.assertEqual(out, _base_parts())
        self.assertIn("出壳或离开支承范围", "\n".join(warnings))
        # wheel obstacle occupies the measured section height but not the prior placement
        tire = {"name": "左1轮胎", "group": "左1车轮", "shape": "box", "color": "#1c1c20",
                "position": [0.06, 0.27, 0.04], "size": [0.05, 0.06, 0.05],
                "rotation": [0.0, 0.0, 0.0]}
        out2, warnings2 = refine_from_sections(
            _base_views(_sections()), _base_parts(extra=[tire]), HEIGHT_M)
        self.assertEqual(out2[1]["position"], [0.06, 0.40, 0.04])
        self.assertIn("碰轮", "\n".join(warnings2))

    def test_right_view_mirror_consistency_warns(self):
        img = np.full((CANVAS_H, CANVAS_W, 3), 255, dtype=np.uint8)
        cv2.rectangle(img, (72, 30), (247, 229), SHELL_RGB, -1)
        cv2.rectangle(img, (158, 30), (247, 119), (255, 255, 255), -1)  # asymmetric notch
        left = _make_view("left", img)
        right_ok = _make_view("right", np.fliplr(img))
        out, warnings = refine_from_sections(
            _base_views({"right": right_ok}, left_view=left), _base_parts(), HEIGHT_M)
        self.assertEqual(len(out), len(_base_parts()))
        text = "\n".join(warnings)
        self.assertIn("右视-核查", text)
        self.assertIn("IoU=", text)
        self.assertNotIn("右视-矛盾", text)
        right_bad = _make_view("right", img)  # not mirrored -> contradictory
        _, warnings_bad = refine_from_sections(
            _base_views({"right": right_bad}, left_view=left), _base_parts(), HEIGHT_M)
        text_bad = "\n".join(warnings_bad)
        self.assertIn("右视-矛盾", text_bad)
        self.assertIn("相互矛盾", text_bad)


    def test_shell_profile_narrowest_notch_moves_module_inward(self):
        parts = _notch_parts((0.22, 0.40, 0.04), (0.10, 0.04, 0.14))
        before = copy.deepcopy(parts)
        shell_before = copy.deepcopy(parts[0])
        plans = _sections(color=ORANGE_RGB, x=(0.17, 0.27), z=(-0.03, 0.11))
        out, warnings = refine_from_sections(_base_views(plans), parts, HEIGHT_M)
        self.assertEqual(parts, before, "input parts must not be mutated")
        self.assertEqual(out[0], shell_before, "shell extrude must stay untouched")
        mod = next(p for p in out if p.get("group") == "内部结构")
        margin = 0.01 * 0.60
        safe_lo, safe_hi = -0.26 + margin, 0.25 - margin
        self.assertGreaterEqual(mod["position"][0] - mod["size"][0] / 2.0, safe_lo - 1e-4)
        self.assertLessEqual(mod["position"][0] + mod["size"][0] / 2.0, safe_hi + 1e-4)
        self.assertAlmostEqual(mod["position"][1], 0.30, delta=0.006)
        self.assertAlmostEqual(mod["size"][1], 0.12, delta=0.008)
        self.assertEqual(mod["color"], _hex(ORANGE_RGB))
        self.assertEqual(mod["group"], "内部结构")
        self.assertEqual(mod["material"], {"finish": "matte"})
        text = "\n".join(warnings)
        self.assertIn("剖面-包络", text)
        self.assertIn("向中线平移", text)

    def test_shell_profile_shrinks_too_wide_module_proportionally_x_only(self):
        parts = _notch_parts((0.0, 0.40, 0.04), (0.56, 0.04, 0.14))
        plans = _sections(color=ORANGE_RGB, x=(-0.28, 0.28), z=(-0.03, 0.11))
        out, warnings = refine_from_sections(_base_views(plans), parts, HEIGHT_M)
        mod = next(p for p in out if p.get("group") == "内部结构")
        margin = 0.01 * 0.60
        safe_lo, safe_hi = -0.26 + margin, 0.25 - margin
        x0 = mod["position"][0] - mod["size"][0] / 2.0
        x1 = mod["position"][0] + mod["size"][0] / 2.0
        self.assertGreaterEqual(x0, safe_lo - 1e-4)
        self.assertLessEqual(x1, safe_hi + 1e-4)
        self.assertAlmostEqual(x1 - x0, safe_hi - safe_lo, delta=0.002)
        self.assertAlmostEqual(mod["size"][1], 0.12, delta=0.008)
        self.assertIn("宽度按比例微缩", "\n".join(warnings))

    def test_shell_envelope_avoids_neighbor_collision(self):
        blocker = {
            "name": "邻近支座", "group": "支承", "shape": "box", "color": "#555555",
            "position": [0.1325, 0.30, 0.04], "size": [0.025, 0.20, 0.14],
            "rotation": [0.0, 0.0, 0.0],
        }
        parts = _notch_parts((0.22, 0.40, 0.04), (0.10, 0.04, 0.14), extra=[blocker])
        plans = _sections(color=ORANGE_RGB, x=(0.17, 0.27), z=(-0.03, 0.11))
        out, warnings = refine_from_sections(_base_views(plans), parts, HEIGHT_M)
        mod = next(p for p in out if p.get("group") == "内部结构")
        margin = 0.01 * 0.60
        safe_lo, safe_hi = -0.26 + margin, 0.25 - margin
        x0 = mod["position"][0] - mod["size"][0] / 2.0
        x1 = mod["position"][0] + mod["size"][0] / 2.0
        self.assertGreaterEqual(x0, safe_lo - 1e-4)
        self.assertLessEqual(x1, safe_hi + 1e-4)
        bx0 = blocker["position"][0] - blocker["size"][0] / 2.0
        bx1 = blocker["position"][0] + blocker["size"][0] / 2.0
        self.assertFalse(x0 < bx1 - 1e-9 and bx0 < x1 - 1e-9,
                         "adjusted module must not collide with neighbor")
        self.assertIn("剖面-包络", "\n".join(warnings))

    def test_shell_envelope_unfixable_warns_and_keeps_prior(self):
        blocker = {
            "name": "阻挡梁", "group": "支承", "shape": "box", "color": "#555555",
            "position": [0.0, 0.30, 0.04], "size": [0.60, 0.20, 0.14],
            "rotation": [0.0, 0.0, 0.0],
        }
        parts = _notch_parts((0.22, 0.40, 0.04), (0.10, 0.04, 0.14), extra=[blocker])
        plans = _sections(color=ORANGE_RGB, x=(0.17, 0.27), z=(-0.03, 0.11))
        out, warnings = refine_from_sections(_base_views(plans), parts, HEIGHT_M)
        mod = next(p for p in out if p.get("group") == "内部结构")
        self.assertEqual(mod["position"], [0.22, 0.40, 0.04])
        self.assertEqual(mod["size"], [0.10, 0.04, 0.14])
        text = "\n".join(warnings)
        self.assertIn("剖面-包络", text)
        self.assertIn("无法修复", text)


if __name__ == "__main__":
    unittest.main()
