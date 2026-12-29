"""Offline unit tests for engines/reconstruction/seed_shell.py.

Uses only generated white-background synthetic views and synthetic observations.
No network, weights, real acceptance images, or user home writes.
"""
from __future__ import annotations

import argparse
import json
import math
import re
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

ENGINE_DIR = Path(__file__).resolve().parent
REPO_ROOT = ENGINE_DIR.parents[1]
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import assembly  # noqa: E402
import seed_shell  # noqa: E402
from recon_common import ReconError  # noqa: E402
from views import load_views  # noqa: E402

HEIGHT_M = 0.5
CANVAS_W, CANVAS_H = 320, 280
BOTTOM = 250
CX = 160
SCALE = 440.0
HEX_RE = re.compile(r"^#[0-9a-f]{6}$")
ALLOWED_SHAPES = {"box", "sphere", "cylinder", "cone", "torus", "rounded_box", "lathe", "extrude", "tube"}


def _px_h(v: float) -> int:
    return int(round(CX + v * SCALE))


def _px_v(v: float) -> int:
    return int(round(BOTTOM - v * SCALE))


def _rect(img, x0, x1, y0, y1, color):
    cv2.rectangle(img, (_px_h(x0), _px_v(y1)), (_px_h(x1), _px_v(y0)), color, -1)


def _circle(img, x, y, r, color):
    cv2.circle(img, (_px_h(x), _px_v(y)), int(round(r * SCALE)), color, -1)


def _save_sheet(tmp: Path, name: str, panels) -> Path:
    sheet = np.hstack(panels)
    path = tmp / name
    ok, buf = cv2.imencode(".png", sheet)
    assert ok
    buf.tofile(str(path))
    return path


def draw_detailed_sheet(tmp: Path) -> Path:
    """Generic prop with layered shell, wheel wells, front panel/lights and top ridge."""
    shell = (198, 192, 180)
    base = (12, 72, 84)
    dark = (35, 35, 35)
    panel = (145, 145, 145)
    light = (170, 245, 225)
    brush = (18, 18, 22)
    panels = []
    for key in ("front", "left", "back"):
        img = np.full((CANVAS_H, CANVAS_W, 3), 255, dtype=np.uint8)
        if key == "left":
            _rect(img, -0.25, 0.25, 0.04, 0.20, base)
            pts = np.array([
                [_px_h(-0.18), _px_v(0.46)], [_px_h(0.18), _px_v(0.46)],
                [_px_h(0.23), _px_v(0.43)], [_px_h(0.26), _px_v(0.36)],
                [_px_h(0.26), _px_v(0.20)], [_px_h(-0.26), _px_v(0.20)],
                [_px_h(-0.26), _px_v(0.36)], [_px_h(-0.23), _px_v(0.43)],
            ], dtype=np.int32)
            cv2.fillPoly(img, [pts], shell)
            _rect(img, -0.08, 0.04, 0.46, 0.50, dark)
            for z in (-0.12, 0.11):
                _circle(img, z, 0.075, 0.075, (20, 20, 20))
                _circle(img, z, 0.075, 0.040, (70, 70, 72))
        else:
            _rect(img, -0.27, 0.27, 0.04, 0.20, base)
            _rect(img, -0.28, 0.28, 0.20, 0.46, shell)
            _rect(img, -0.07, 0.07, 0.46, 0.50, dark)
            if key == "back":
                _rect(img, -0.265, -0.235, 0.0, 0.16, (20, 20, 20))
                _rect(img, 0.235, 0.265, 0.0, 0.16, (20, 20, 20))
        if key == "front":
            _rect(img, -0.18, 0.18, 0.27, 0.42, panel)
            _circle(img, -0.09, 0.33, 0.028, light)
            _circle(img, 0.09, 0.33, 0.028, light)
            for cx in (-0.15, 0.15):
                cy = 0.105
                _circle(img, cx, cy, 0.105, brush)
                for k in range(20):
                    ang = 2.0 * math.pi * k / 20.0
                    p0 = (_px_h(cx + 0.04 * math.cos(ang)), _px_v(cy + 0.04 * math.sin(ang)))
                    p1 = (_px_h(cx + 0.100 * math.cos(ang)), _px_v(cy + 0.100 * math.sin(ang)))
                    cv2.line(img, p0, p1, (15, 15, 18), 2)
        panels.append(img)
    return _save_sheet(tmp, "shell-detailed.png", panels)


def draw_flat_sheet(tmp: Path) -> Path:
    """Plain monochrome body: no top ridge, panel, layers or lights."""
    colors = {"front": (188, 188, 188), "left": (176, 176, 176), "back": (166, 166, 166)}
    panels = []
    for key in ("front", "left", "back"):
        img = np.full((CANVAS_H, CANVAS_W, 3), 255, dtype=np.uint8)
        if key == "left":
            _rect(img, -0.20, 0.20, 0.0, 0.50, colors[key])
        else:
            _rect(img, -0.25, 0.25, 0.0, 0.50, colors[key])
        panels.append(img)
    return _save_sheet(tmp, "shell-flat.png", panels)


def load_sheet(path: Path):
    ns = argparse.Namespace(sheet=str(path), front=None, left=None, back=None)
    return load_views(ns)


def detailed_observations():
    return [
        {"view": "front", "kind": "brush", "u": _px_h(-0.15), "v": BOTTOM - 0.105 * SCALE,
         "r": 0.105 * SCALE, "confidence": 0.95},
        {"view": "front", "kind": "brush", "u": _px_h(0.15), "v": BOTTOM - 0.105 * SCALE,
         "r": 0.105 * SCALE, "confidence": 0.95},
        {"view": "left", "kind": "wheel", "u": _px_h(-0.12), "v": BOTTOM - 0.075 * SCALE,
         "r": 0.075 * SCALE, "confidence": 0.95},
        {"view": "left", "kind": "wheel", "u": _px_h(0.11), "v": BOTTOM - 0.075 * SCALE,
         "r": 0.075 * SCALE, "confidence": 0.95},
    ]


class SeedShellTests(unittest.TestCase):
    def setUp(self):
        self.tmp_root = REPO_ROOT / "tmp"
        self.tmp_root.mkdir(exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(prefix="seed-shell-test-", dir=str(self.tmp_root)))
        self.addCleanup(lambda: shutil.rmtree(self.tmp, ignore_errors=True))

    def _assert_part_contract(self, parts):
        self.assertTrue(parts)
        self.assertLessEqual(len(parts), 40, "壳体与表面细节应保持精简")
        for p in parts:
            self.assertRegex(p["name"], r"^.{1,32}$")
            self.assertIn(p["shape"], ALLOWED_SHAPES)
            self.assertRegex(p["color"], HEX_RE)
            self.assertEqual(len(p["position"]), 3)
            self.assertEqual(len(p["size"]), 3)
            self.assertEqual(len(p["rotation"]), 3)
            for value in list(p["position"]) + list(p["size"]) + list(p["rotation"]):
                self.assertTrue(math.isfinite(float(value)))
            self.assertGreaterEqual(min(float(v) for v in p["size"]), 0.01)
            if "profile" in p:
                self.assertGreaterEqual(len(p["profile"]), 3)
                self.assertLessEqual(len(p["profile"]), 47)
            self.assertNotEqual(p.get("role"), "rotor")

    def test_detailed_shell_builds_layers_panel_lights_and_top_ridge(self):
        views = load_sheet(draw_detailed_sheet(self.tmp))
        obs = detailed_observations()
        res = seed_shell.build_shell(views, obs, HEIGHT_M)
        self.assertEqual(set(res.keys()), {"parts", "width", "front_z", "warnings"})
        parts = res["parts"]
        self._assert_part_contract(parts)
        names = [p["name"] for p in parts]
        self.assertIn("upper_shell", names)
        self.assertIn("chassis_base", names)
        self.assertIn("top_protrusion", names)
        self.assertIn("front_panel", names)
        for p in parts:
            low = p["name"].lower()
            for token in ("wheel", "brush", "tire", "bristle", "轮胎", "刷"):
                self.assertNotIn(token, low, "静态壳体不得复制轮/刷转子")

        self.assertAlmostEqual(res["width"], 0.56, delta=0.03)
        self.assertAlmostEqual(res["front_z"], 0.26, delta=0.025)
        shell_layers = [p for p in parts if p["shape"] == "extrude"]
        self.assertEqual({p["name"] for p in shell_layers}, {"upper_shell", "chassis_base"})
        for p in shell_layers:
            self.assertEqual(p["rotation"], [0.0, 90.0, 0.0])
            self.assertAlmostEqual(p["size"][2], res["width"], places=5)
            self.assertGreater(p["bevel"], 0.0)
        layer_front = max(max(-float(q[0]) for q in p["profile"]) + p["bevel"] for p in shell_layers)
        self.assertAlmostEqual(res["front_z"], layer_front, delta=0.004)

        base = next(p for p in shell_layers if p["name"] == "chassis_base")
        wheel_centers = ((-0.12, 0.075), (0.11, 0.075))
        for u, v in base["profile"]:
            z, y = -float(u), float(v)
            self.assertGreaterEqual(
                min(math.hypot(z - wz, y - wy) for wz, wy in wheel_centers),
                0.060,
                "底盘截面应保留轮拱间隙，不得把轮子封进壳体",
            )

        top = next(p for p in parts if p["name"] == "top_protrusion")
        self.assertAlmostEqual(top["size"][0], 0.14, delta=0.03)
        self.assertAlmostEqual(top["size"][2], 0.12, delta=0.035)
        self.assertTrue(0.025 <= top["size"][1] <= 0.065)
        self.assertAlmostEqual(top["position"][0], 0.0, delta=0.02)
        self.assertAlmostEqual(top["position"][2], -0.02, delta=0.04)
        self.assertAlmostEqual(assembly.part_world_bounds(top)[1][1], HEIGHT_M, delta=0.015)

        panel = next(p for p in parts if p["name"] == "front_panel")
        self.assertAlmostEqual(panel["size"][0], 0.36, delta=0.04)
        self.assertAlmostEqual(panel["size"][1], 0.15, delta=0.035)
        panel_front = panel["position"][2] + panel["size"][2] / 2.0
        self.assertAlmostEqual(panel_front, res["front_z"], delta=0.02)

        lights = sorted((p for p in parts if p["name"].startswith("front_light_")),
                        key=lambda p: float(p["position"][0]))
        self.assertEqual(len(lights), 2)
        self.assertAlmostEqual(lights[0]["position"][0], -0.09, delta=0.02)
        self.assertAlmostEqual(lights[1]["position"][0], 0.09, delta=0.02)
        self.assertEqual(lights[0]["shape"], "cylinder")
        self.assertEqual(lights[0].get("role"), "light")

        warnings = res["warnings"]
        self.assertTrue(any("观测" in w for w in warnings))
        self.assertTrue(any("假设" in w for w in warnings))
        self.assertTrue(any("轮/刷" in w for w in warnings))
        again = seed_shell.build_shell(views, obs, HEIGHT_M)
        self.assertEqual(json.dumps(res, sort_keys=True, ensure_ascii=False),
                         json.dumps(again, sort_keys=True, ensure_ascii=False))

    def test_flat_monochrome_shell_skips_absent_details(self):
        views = load_sheet(draw_flat_sheet(self.tmp))
        res = seed_shell.build_shell(views, [], HEIGHT_M)
        parts = res["parts"]
        self._assert_part_contract(parts)
        self.assertEqual(len(parts), 1)
        part = parts[0]
        self.assertEqual(part["name"], "shell_body")
        self.assertEqual(part["shape"], "extrude")
        self.assertIsNone(part.get("role"))
        self.assertAlmostEqual(res["width"], 0.50, delta=0.03)
        self.assertAlmostEqual(res["front_z"], 0.20, delta=0.02)
        self.assertEqual(part["rotation"], [0.0, 90.0, 0.0])
        self.assertTrue(any("观测" in w for w in res["warnings"]))
        self.assertTrue(any("假设" in w for w in res["warnings"]))

    def test_degenerate_inputs_are_rejected(self):
        views = load_sheet(draw_flat_sheet(self.tmp))
        with self.assertRaises(ReconError):
            seed_shell.build_shell({"front": views["front"], "left": views["left"]}, [], HEIGHT_M)
        with self.assertRaises(ReconError):
            seed_shell.build_shell(views, [], 0.0)
        with self.assertRaises(ReconError):
            seed_shell.build_shell(views, "not-a-list", HEIGHT_M)
        with self.assertRaises(ReconError):
            seed_shell.build_shell(views, [], float("nan"))


if __name__ == "__main__":
    unittest.main()
