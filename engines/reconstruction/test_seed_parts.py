"""Offline unit tests for template-free three-view seed_parts reconstruction.

Uses only generated white-background synthetic views and synthetic observations.
No network, weights, real data, or user home writes.
"""
from __future__ import annotations

import argparse
import copy
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

import cv2
import numpy as np

ENGINE_DIR = Path(__file__).resolve().parent
REPO_ROOT = ENGINE_DIR.parents[1]
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import assembly  # noqa: E402
import seed_parts  # noqa: E402
from assembly_detect import detect  # noqa: E402
from views import load_views  # noqa: E402

HEIGHT_M = 0.5
H_PX = 200
SCALE = H_PX / HEIGHT_M
CANVAS_W, CANVAS_H = 320, 260
BOTTOM = 230
CX = 160
HEX_RE = re.compile(r"^#[0-9a-f]{6}$")


def _px_h(x: float) -> int:
    return int(round(CX + x * SCALE))


def _px_v(y: float) -> int:
    return int(round(BOTTOM - y * SCALE))


def draw_synthetic_sheet(tmp: Path, *, wheel_z=(-0.13, 0.14), brush_x=(-0.18, 0.18),
                         wheel_r=0.12, brush_r=0.115, body_half_w=0.30,
                         body_half_d=0.22) -> Path:
    panels = []
    for key in ("front", "left", "back"):
        img = np.full((CANVAS_H, CANVAS_W, 3), 255, dtype=np.uint8)
        body = (176, 176, 176) if key != "back" else (140, 140, 140)
        if key == "left":
            cv2.rectangle(img, (_px_h(-body_half_d), _px_v(HEIGHT_M)),
                          (_px_h(body_half_d), _px_v(0.06)), body, -1)
            for z in wheel_z:
                c = (_px_h(z), _px_v(wheel_r))
                cv2.circle(img, c, int(round(wheel_r * SCALE)), (18, 18, 20), -1)
                cv2.circle(img, c, int(round(0.72 * wheel_r * SCALE)), (35, 35, 38), -1)
                cv2.circle(img, c, int(round(0.30 * wheel_r * SCALE)), (90, 90, 95), -1)
        else:
            cv2.rectangle(img, (_px_h(-body_half_w), _px_v(HEIGHT_M)),
                          (_px_h(body_half_w), _px_v(0.06)), body, -1)
            for x in (-body_half_w, body_half_w):
                x0, x1 = x - 0.04, x + 0.04
                if key == "back":
                    x0, x1 = -x - 0.04, -x + 0.04
                cv2.rectangle(img, (_px_h(x0), _px_v(2 * wheel_r)),
                              (_px_h(x1), _px_v(0.0)), (18, 18, 20), -1)
            for x in brush_x:
                bx = x if key == "front" else -x
                c = (_px_h(bx), _px_v(brush_r))
                cv2.circle(img, c, int(round(0.35 * brush_r * SCALE)), (25, 25, 28), -1)
                for k in range(24):
                    a = 2 * math.pi * k / 24
                    p0 = (int(c[0] + 0.38 * brush_r * SCALE * math.cos(a)),
                          int(c[1] + 0.38 * brush_r * SCALE * math.sin(a)))
                    p1 = (int(c[0] + brush_r * SCALE * math.cos(a)),
                          int(c[1] + brush_r * SCALE * math.sin(a)))
                    cv2.line(img, p0, p1, (20, 20, 22), 2)
        panels.append(img)
    sheet = np.hstack(panels)
    path = tmp / "seed-synthetic-sheet.png"
    ok, buf = cv2.imencode(".png", sheet)
    assert ok
    buf.tofile(str(path))
    return path


def draw_single(tmp: Path, name: str, painter) -> Path:
    img = np.full((CANVAS_H, CANVAS_W, 3), 255, dtype=np.uint8)
    painter(img)
    path = tmp / name
    ok, buf = cv2.imencode(".png", img)
    assert ok
    buf.tofile(str(path))
    return path


def painted_views(tmp: Path, wheel_z=(-0.13, 0.14), brush_x=(-0.18, 0.18)):
    def body(img):
        cv2.rectangle(img, (_px_h(-0.22), _px_v(HEIGHT_M)), (_px_h(0.22), _px_v(0.06)), (176, 176, 176), -1)
    def front(img):
        body(img)
        cv2.rectangle(img, (_px_h(-0.30), _px_v(HEIGHT_M)), (_px_h(0.30), _px_v(0.06)), (176, 176, 176), -1)
        for x in brush_x:
            c = (_px_h(x), _px_v(0.115))
            cv2.circle(img, c, int(round(0.04 * SCALE)), (25, 25, 28), -1)
            for k in range(24):
                a = 2 * math.pi * k / 24
                p0 = (int(c[0] + 0.045 * SCALE * math.cos(a)), int(c[1] + 0.045 * SCALE * math.sin(a)))
                p1 = (int(c[0] + 0.115 * SCALE * math.cos(a)), int(c[1] + 0.115 * SCALE * math.sin(a)))
                cv2.line(img, p0, p1, (20, 20, 22), 2)
    def left(img):
        body(img)
        for z in wheel_z:
            c = (_px_h(z), _px_v(0.12))
            cv2.circle(img, c, int(round(0.12 * SCALE)), (18, 18, 20), -1)
            cv2.circle(img, c, int(round(0.085 * SCALE)), (35, 35, 38), -1)
            cv2.circle(img, c, int(round(0.035 * SCALE)), (90, 90, 95), -1)
    def back(img):
        body(img)
        cv2.rectangle(img, (_px_h(-0.30), _px_v(HEIGHT_M)), (_px_h(0.30), _px_v(0.06)), (140, 140, 140), -1)
        cv2.rectangle(img, (_px_h(-0.34), _px_v(0.24)), (_px_h(-0.26), _px_v(0.0)), (18, 18, 20), -1)
        cv2.rectangle(img, (_px_h(0.26), _px_v(0.24)), (_px_h(0.34), _px_v(0.0)), (18, 18, 20), -1)
        for x in brush_x:
            c = (_px_h(-x), _px_v(0.115))
            cv2.circle(img, c, int(round(0.04 * SCALE)), (25, 25, 28), -1)
            for k in range(24):
                a = 2 * math.pi * k / 24
                p0 = (int(c[0] + 0.045 * SCALE * math.cos(a)), int(c[1] + 0.045 * SCALE * math.sin(a)))
                p1 = (int(c[0] + 0.115 * SCALE * math.cos(a)), int(c[1] + 0.115 * SCALE * math.sin(a)))
                cv2.line(img, p0, p1, (20, 20, 22), 2)
    paths = {
        "front": draw_single(tmp, "seed-front.png", front),
        "left": draw_single(tmp, "seed-left.png", left),
        "back": draw_single(tmp, "seed-back.png", back),
    }
    return load_views(argparse.Namespace(sheet=None, **paths))


def make_stub_shell(capture=None, *, width=0.58, front_z=0.21, warnings=None,
                    parts=None, top=HEIGHT_M):
    def build(views, observations, height_m):
        if capture is not None:
            capture.append((views, observations, height_m))
        if parts is not None:
            return {"parts": parts, "width": width, "front_z": front_z,
                    "warnings": list(warnings or [])}
        return {
            "parts": [{
                "name": "壳体", "group": "主体", "shape": "rounded_box", "color": "#9a9a9a",
                "position": [0, round(top / 2, 4), 0], "size": [0.56, round(top, 4), 0.42],
                "rotation": [0, 0, 0],
            }],
            "width": width, "front_z": front_z, "warnings": list(warnings or []),
        }
    return build


def radial_module(value, calls=None):
    module = types.ModuleType("radial_count")

    def estimate_radial_count(front, u, v, r_px):
        if calls is not None:
            calls.append((front, u, v, r_px))
        return value

    module.estimate_radial_count = estimate_radial_count
    return module


def expected_inferred_count(radius_m):
    for count in range(12, 49):
        if radius_m * (1.0 - math.cos(math.pi / count)) < 0.002:
            return count
    return 48


def world_bounds(part):
    return assembly.part_world_bounds(part) if hasattr(assembly, "part_world_bounds") else (None, None)


class SeedPartsTests(unittest.TestCase):
    def setUp(self):
        self.tmp_root = REPO_ROOT / "tmp"
        self.tmp_root.mkdir(exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(prefix="seed-parts-test-", dir=str(self.tmp_root)))
        self.addCleanup(lambda: shutil.rmtree(self.tmp, ignore_errors=True))

    def _views_and_obs(self, **kwargs):
        sheet = draw_synthetic_sheet(self.tmp, **kwargs)
        views = load_views(argparse.Namespace(sheet=str(sheet), front=None, left=None, back=None))
        return views, detect(views), sheet

    def test_seed_builds_mirrored_wheels_and_radial_brushes_then_fits(self):
        views, obs, sheet = self._views_and_obs()
        left_obs = [o for o in obs if o["view"] == "left" and o["kind"] == "wheel"]
        front_obs = [o for o in obs if o["view"] == "front" and o["kind"] == "brush"]
        self.assertGreaterEqual(len(left_obs), 2)
        self.assertGreaterEqual(len(front_obs), 2)
        capture = []
        stub = make_stub_shell(capture, warnings=["合成壳体提示"])
        res = seed_parts.build_seed_spec(views, obs, HEIGHT_M, shell_builder=stub)
        self.assertEqual(len(capture), 1)
        self.assertEqual(capture[0][1], obs)
        self.assertTrue(all(a is b for a, b in zip(capture[0][1], obs)),
                        "主体建模必须收到原始 detect 观测字典")
        self.assertAlmostEqual(capture[0][2], HEIGHT_M)
        spec = res["spec"]
        parts = spec["parts"]
        self.assertIn("合成壳体提示", res["warnings"])
        self.assertTrue(any("【观测】" in w for w in res["warnings"]))
        self.assertTrue(any("【假设】" in w for w in res["warnings"]))
        self.assertTrue(any("旋向未知" in w for w in res["warnings"]))

        tires = [p for p in parts if "轮胎" in p["name"]]
        hubs = [p for p in parts if "轮毂" in p["name"]]
        self.assertEqual(len(tires), 2 * len(left_obs))
        self.assertEqual(len(hubs), len(tires))
        for p in parts:
            self.assertRegex(p["color"], HEX_RE)
            self.assertTrue(1 <= len(p["name"]) <= 32)

        front_w = (views["front"].x1 - views["front"].x0) * HEIGHT_M / views["front"].height
        back_w = (views["back"].x1 - views["back"].x0) * HEIGHT_M / views["back"].height
        width = max(front_w, back_w)
        wheel_groups = {}
        for tire in tires:
            self.assertEqual(tire["shape"], "lathe")
            self.assertEqual(tire["role"], "rotor")
            self.assertEqual(tire["size"], [1, 1, 1])
            self.assertGreaterEqual(len(tire["profile"]), 6)
            self.assertLessEqual(len(tire["profile"]), 48)
            wheel_groups.setdefault(tire["group"], []).append(tire)
        self.assertEqual(len(wheel_groups), len(tires), "每个物理车轮应有独立组")
        for group, members in wheel_groups.items():
            self.assertEqual(len(members), 1)
            tire = members[0]
            hub = next(h for h in hubs if h["group"] == group)
            self.assertEqual(hub["shape"], "cylinder")
            self.assertEqual(hub["role"], "rotor")
            self.assertAlmostEqual(tire["position"][1], hub["position"][1], places=5)
            self.assertAlmostEqual(tire["position"][2], hub["position"][2], places=5)
            rot = 90 if tire["position"][0] < 0 else -90
            self.assertEqual(tire["rotation"], [0, 0, rot])
            self.assertEqual(hub["rotation"], [0, 0, rot])
            t_min, t_max = assembly.part_world_bounds(tire)
            h_min, h_max = assembly.part_world_bounds(hub)
            self.assertAlmostEqual(t_min[1], 0.0, delta=0.002, msg="轮胎应落在 Y=0 支承面")
            tire_width = t_max[0] - t_min[0]
            tire_diameter = t_max[1] - t_min[1]
            self.assertGreaterEqual(tire_width / tire_diameter, 0.22, "轮胎宽度应按轮径比例，而非半径比例")
            self.assertLessEqual(tire_width / tire_diameter, 0.45)
            self.assertAlmostEqual(max(abs(t_min[0]), abs(t_max[0]), abs(h_min[0]), abs(h_max[0])),
                                   width / 2.0, delta=0.003, msg="轮子外缘应支撑整车实测宽度")
        # Left/right mirror symmetry.
        lefts = {t["position"][2]: t for t in tires if t["position"][0] < 0}
        rights = {t["position"][2]: t for t in tires if t["position"][0] > 0}
        self.assertEqual(len(lefts), len(rights))
        for z, lt in lefts.items():
            rt = min(rights.values(), key=lambda p: abs(p["position"][2] - z))
            self.assertAlmostEqual(lt["position"][0] + rt["position"][0], 0.0, delta=1e-5)
            self.assertAlmostEqual(lt["position"][1], rt["position"][1], delta=1e-5)
            self.assertAlmostEqual(lt["position"][2], rt["position"][2], delta=1e-5)
        self.assertNotEqual(tires[0]["color"], next(h for h in hubs if h["group"] == tires[0]["group"])["color"])

        pads = [p for p in parts if "刷盘" in p["name"]]
        caps = [p for p in parts if "轴盖" in p["name"]]
        bristles = [p for p in parts if "刷毛" in p["name"]]
        self.assertEqual(len(pads), len(front_obs))
        self.assertEqual(len(caps), len(front_obs))
        self.assertEqual(len(bristles), len(front_obs))
        front_z = 0.21
        for pad in pads:
            idx = pad["name"].replace("刷盘", "")
            cap = next(p for p in caps if p["name"] == f"轴盖{idx}")
            bristle = next(p for p in bristles if p["name"] == f"刷毛{idx}")
            self.assertEqual(pad["group"], cap["group"])
            self.assertEqual(pad["group"], bristle["group"])
            for p, shp in ((pad, "cylinder"), (cap, "cylinder"), (bristle, "cone")):
                self.assertEqual(p["shape"], shp)
                self.assertEqual(p["role"], "rotor")
                self.assertEqual(p["rotation"], [90, 0, 0])
                bmin, bmax = assembly.part_world_bounds(p)
                self.assertGreater(bmin[2], front_z - 1e-6, "刷盘/刷丝不得穿入壳体内")
            self.assertEqual(bristle["polarTilt"], 90)
            self.assertGreaterEqual(bristle["polarCount"], 6)
            self.assertLessEqual(bristle["polarCount"], 48)
            self.assertGreater(bristle["polarRadius"], 0.0)
            bmin, bmax = assembly.part_world_bounds(bristle)
            radial = (bmax[0] - bmin[0]) / 2.0
            expected_radial = bristle["polarRadius"] + bristle["size"][1] / 2.0
            self.assertAlmostEqual(radial, expected_radial, delta=0.005)
            self.assertTrue(any(abs(radial - o["r"] * HEIGHT_M / views["front"].height) < 0.02
                                for o in front_obs), "放射刷毛外缘应匹配正面观测半径")
            self.assertAlmostEqual(bmin[1], pad["position"][1] - radial, delta=0.002)

        fit_obs = res["fit_observations"]
        self.assertFalse(any(o.get("view") == "back" for o in fit_obs), "背面误检不得进入拟合约束")
        self.assertEqual(sum(1 for o in fit_obs if o["kind"] == "wheel"), len(left_obs))
        self.assertEqual(sum(1 for o in fit_obs if o["kind"] == "brush"), len(front_obs))

        snapshot = copy.deepcopy(spec)
        fitted, report = assembly.fit_assembly(spec, views, fit_obs, HEIGHT_M)
        self.assertEqual(spec, snapshot, "拟合不得修改输入种子规格")
        expected_groups = 2 * len(left_obs) + len(front_obs)
        self.assertEqual(len(report["groups"]), expected_groups)
        for g in report["groups"]:
            self.assertLessEqual(abs(g["gapMm"]), 1.0, f"转子组应贴地: {g}")
            if g["kind"] == "wheel":
                self.assertEqual(g["axis"], "X")
                self.assertEqual(g["source"], "left")
            else:
                self.assertEqual(g["axis"], "Z")
                self.assertEqual(g["source"], "front")
        self.assertLessEqual(report["afterPx"], report["beforePx"] + 1e-6)
        self.assertLess(report["afterPx"], 2.0)
        self.assertAlmostEqual(report["sizeM"][1], HEIGHT_M, delta=0.02)
        self.assertTrue(any("RMS" in w for w in report["warnings"]))

    def test_noise_filtering_and_failures(self):
        views, obs, _ = self._views_and_obs()
        left_wheels = [o for o in obs if o["view"] == "left" and o["kind"] == "wheel"]
        front_brushes = [o for o in obs if o["view"] == "front" and o["kind"] == "brush"]
        w0 = left_wheels[0]
        noisy = list(obs)
        # High eye-like circle far from shared support plane: must be rejected.
        noisy.append({"view": "left", "u": views["left"].cx, "v": views["left"].y0 + 15.0,
                      "r": 12.0, "kind": "wheel", "confidence": 0.95})
        # Concentric inner hub platform: must be rejected in favor of larger wheel.
        noisy.append({"view": "left", "u": w0["u"] + 1.0, "v": w0["v"] + 1.0,
                      "r": w0["r"] * 0.45, "kind": "wheel", "confidence": 0.99})
        # Mounted high brush not touching support plane: must be rejected.
        noisy.append({"view": "front", "u": views["front"].cx, "v": views["front"].y0 + 40.0,
                      "r": 30.0, "kind": "brush", "confidence": 0.95})
        res = seed_parts.build_seed_spec(views, noisy, HEIGHT_M, shell_builder=make_stub_shell())
        self.assertEqual(len([p for p in res["spec"]["parts"] if "轮胎" in p["name"]]), 2 * len(left_wheels))
        self.assertEqual(len([p for p in res["spec"]["parts"] if "刷盘" in p["name"]]), len(front_brushes))
        self.assertTrue(any("排除" in w for w in res["warnings"]))
        self.assertFalse(any(o.get("view") == "back" for o in res["fit_observations"]))

        # No usable support wheel -> explicit Chinese error.
        with self.assertRaises(seed_parts.SeedError) as ctx:
            seed_parts.build_seed_spec(views, front_brushes, HEIGHT_M, shell_builder=make_stub_shell())
        self.assertIn("支撑轮", ctx.exception.message)

        # Wrong view order: wheels only in front view, brush in left view.
        swapped = [dict(o, view="front") if o["view"] == "left" else dict(o, view="left")
                   for o in obs if o["kind"] in ("wheel", "brush")]
        swapped = [o for o in swapped if not (o["view"] == "left" and o["kind"] == "brush")]
        with self.assertRaises(seed_parts.SeedError) as ctx2:
            seed_parts.build_seed_spec(views, swapped, HEIGHT_M, shell_builder=make_stub_shell())
        self.assertIn("左侧视图", ctx2.exception.message)

        # All wheel candidates rejectable (eye/hub) -> explicit error, no fake build.
        bad = [{"view": "left", "u": views["left"].cx, "v": views["left"].y0 + 10.0,
                "r": 15.0, "kind": "wheel", "confidence": 0.9}]
        with self.assertRaises(seed_parts.SeedError) as ctx3:
            seed_parts.build_seed_spec(views, bad, HEIGHT_M, shell_builder=make_stub_shell())
        self.assertTrue("支承面" in ctx3.exception.message or "支撑轮" in ctx3.exception.message)

        # Front/back brush contradiction.
        fb = next(o for o in front_brushes)
        wrong_back = {"view": "back", "u": fb["u"] + 25.0, "v": fb["v"],
                      "r": fb["r"], "kind": "brush", "confidence": 0.9}
        with self.assertRaises(seed_parts.SeedError) as ctx4:
            seed_parts.build_seed_spec(views, list(obs) + [wrong_back], HEIGHT_M,
                                       shell_builder=make_stub_shell())
        self.assertIn("矛盾", ctx4.exception.message)

        # Invalid shell result is rejected loudly.
        with self.assertRaises(seed_parts.SeedError):
            seed_parts.build_seed_spec(views, obs, HEIGHT_M, shell_builder=make_stub_shell(parts=[]))
        with self.assertRaises(seed_parts.SeedError):
            seed_parts.build_seed_spec(views, obs, HEIGHT_M,
                                       shell_builder=make_stub_shell(front_z=float("nan")))

    def test_brush_radial_count_uses_observation_and_reports_source(self):
        views, obs, _ = self._views_and_obs()
        front_obs = [o for o in obs if o["view"] == "front" and o["kind"] == "brush"]
        calls = []
        with mock.patch.dict(sys.modules, {"radial_count": radial_module(17, calls)}):
            res = seed_parts.build_seed_spec(views, obs, HEIGHT_M, shell_builder=make_stub_shell())
        bristles = [p for p in res["spec"]["parts"] if "刷毛" in p["name"]]
        self.assertEqual(len(bristles), len(front_obs))
        self.assertEqual(len(calls), len(front_obs))
        for call in calls:
            self.assertIs(call[0], views["front"])
        self.assertEqual(
            sorted((round(u, 3), round(v, 3), round(r, 3)) for _, u, v, r in calls),
            sorted((round(o["u"], 3), round(o["v"], 3), round(o["r"], 3)) for o in front_obs),
        )
        for p in bristles:
            self.assertEqual(p["polarCount"], 17)
        warnings = "\n".join(res["warnings"])
        for idx in range(1, len(front_obs) + 1):
            self.assertRegex(warnings, rf"刷盘{idx} 刷束数量 17 束.*来源：观测")
        self.assertNotIn("来源：推定", warnings)

    def test_brush_radial_count_infers_from_radius_when_unclear(self):
        views, obs, _ = self._views_and_obs(brush_r=0.16)
        front_obs = [o for o in obs if o["view"] == "front" and o["kind"] == "brush"]
        self.assertGreaterEqual(len(front_obs), 2)
        with mock.patch.dict(sys.modules, {"radial_count": radial_module(None)}):
            res = seed_parts.build_seed_spec(views, obs, HEIGHT_M, shell_builder=make_stub_shell())
        bristles = [p for p in res["spec"]["parts"] if "刷毛" in p["name"]]
        self.assertEqual(len(bristles), len(front_obs))
        warnings = "\n".join(res["warnings"])
        inferred_seen = []
        for p in bristles:
            radius = p["polarRadius"] + p["size"][1] / 2.0
            expected = expected_inferred_count(radius)
            self.assertEqual(p["polarCount"], expected)
            self.assertGreaterEqual(p["polarCount"], 12)
            self.assertLessEqual(p["polarCount"], 48)
            self.assertLess(radius * (1.0 - math.cos(math.pi / p["polarCount"])), 0.002)
            inferred_seen.append(expected)
            idx = p["name"].replace("刷毛", "")
            self.assertRegex(warnings, rf"【假设】刷盘{idx} .* 推定 {expected} 束（来源：推定")
        self.assertTrue(inferred_seen)
        self.assertNotIn("来源：观测", warnings)

    def test_invalid_observation_falls_back_and_large_radius_respects_legal_cap(self):
        views, obs, _ = self._views_and_obs(brush_r=0.16)
        for bad in (4, 60, 3.5, "x", True):
            with mock.patch.dict(sys.modules, {"radial_count": radial_module(bad)}):
                res = seed_parts.build_seed_spec(views, obs, HEIGHT_M, shell_builder=make_stub_shell())
            bristles = [p for p in res["spec"]["parts"] if "刷毛" in p["name"]]
            self.assertTrue(bristles)
            for p in bristles:
                radius = p["polarRadius"] + p["size"][1] / 2.0
                self.assertEqual(p["polarCount"], expected_inferred_count(radius))
                self.assertTrue(2 <= p["polarCount"] <= 48)
            self.assertFalse(any("来源：观测" in w for w in res["warnings"]))
            self.assertTrue(any("来源：推定" in w for w in res["warnings"]))

        count, gap = seed_parts._infer_radial_count(2.0)
        self.assertEqual(count, 48)
        self.assertAlmostEqual(gap, 2.0 * (1.0 - math.cos(math.pi / 48)), places=9)
        count_small, gap_small = seed_parts._infer_radial_count(0.14)
        self.assertEqual(count_small, expected_inferred_count(0.14))
        self.assertGreaterEqual(count_small, 12)
        self.assertLess(gap_small, 0.002)

    def test_no_brush_observation_adds_no_brush_parts_or_claim(self):
        views, obs, _ = self._views_and_obs()
        no_brush = [o for o in obs if o["kind"] != "brush"]
        res = seed_parts.build_seed_spec(views, no_brush, HEIGHT_M, shell_builder=make_stub_shell())
        names = [p["name"] for p in res["spec"]["parts"]]
        self.assertFalse(any(("刷毛" in n or "刷盘" in n or "轴盖" in n) for n in names))
        warnings = "\n".join(res["warnings"])
        self.assertIn("未在正面视图检测到可靠刷盘", warnings)
        self.assertNotIn("来源：观测", warnings)
        self.assertNotIn("推定", warnings)

    def test_static_internal_support_connects_wheels_and_brushes_without_rotor_claims(self):
        views, obs, _ = self._views_and_obs()
        res = seed_parts.build_seed_spec(views, obs, HEIGHT_M, shell_builder=make_stub_shell())
        parts = res["spec"]["parts"]
        support = [p for p in parts if p.get("group") == "支承"]
        self.assertTrue(support)
        self.assertTrue(all(p.get("role") != "rotor" for p in support))
        self.assertTrue(any("【假设】内部支承" in w for w in res["warnings"]))
        beam = next(p for p in support if p.get("shape") == "box")
        bmin, bmax = assembly.part_world_bounds(beam)
        tires = [p for p in parts if p.get("shape") == "lathe"]
        inner_edges = [min(abs(assembly.part_world_bounds(t)[0][0]), abs(assembly.part_world_bounds(t)[1][0]))
                       for t in tires]
        self.assertLessEqual(bmax[0], min(inner_edges) + 1e-6, "内梁应窄于轮胎内缘")
        wheel_zs = [t["position"][2] for t in tires]
        self.assertLessEqual(bmin[2], min(wheel_zs) + 1e-6)
        self.assertGreaterEqual(bmax[2], max(wheel_zs) - 1e-6)
        wheel_y = tires[0]["position"][1]
        self.assertLess(bmin[1], wheel_y)
        self.assertGreater(bmax[1], wheel_y)
        self.assertGreaterEqual(bmin[1], 0.0, "支承不得穿出底部")
        arms = [p for p in support if p.get("shape") == "cylinder" and "支臂" in p["name"]]
        self.assertEqual(len(arms), len(tires), "每个车轮应有横向轴支臂")
        for arm in arms:
            amin, amax = assembly.part_world_bounds(arm)
            self.assertAlmostEqual(min(abs(amin[0]), abs(amax[0])), bmax[0], delta=1e-4)
            self.assertGreater(max(abs(amin[0]), abs(amax[0])), bmax[0] + 0.005,
                               "支臂应由内梁伸向轮毂内侧")
            self.assertAlmostEqual(amin[1] + amax[1], 2 * arm["position"][1], delta=1e-4)
        shafts = [p for p in support if p.get("shape") == "cylinder" and "刷轴" in p["name"]]
        pads = [p for p in parts if "刷盘" in p["name"]]
        self.assertEqual(len(shafts), len(pads))
        for pad, shaft in zip(sorted(pads, key=lambda p: p["name"]), sorted(shafts, key=lambda p: p["name"])):
            pmin, _ = assembly.part_world_bounds(pad)
            smin, smax = assembly.part_world_bounds(shaft)
            self.assertAlmostEqual(smax[2], pmin[2], delta=1e-4, msg="刷轴应接至刷盘背面中心")
            self.assertLessEqual(smin[2], bmax[2] + 1e-4)
            self.assertGreaterEqual(smin[2], bmax[2] - 0.06, msg="刷轴应自梁前端伸出")
            self.assertAlmostEqual(shaft["position"][0], pad["position"][0], delta=1e-5)
            self.assertAlmostEqual(shaft["position"][1], pad["position"][1], delta=1e-5)

    def test_support_is_omitted_without_wheels_or_brush_evidence(self):
        self.assertEqual(seed_parts._support_parts([], [], [], HEIGHT_M, 0.2, []), [])
        views, obs, _ = self._views_and_obs()
        no_brush = [o for o in obs if o["kind"] != "brush"]
        res = seed_parts.build_seed_spec(views, no_brush, HEIGHT_M, shell_builder=make_stub_shell())
        support = [p for p in res["spec"]["parts"] if p.get("group") == "支承"]
        self.assertFalse(any("刷轴" in p["name"] for p in support))
        self.assertTrue(any(p.get("shape") == "box" for p in support))
        self.assertNotIn("来源：观测", "\n".join(res["warnings"]))

    def test_validate_request_and_cli_views_branch(self):
        ids = {"front": "a" * 64, "left": "b" * 64, "back": "c" * 64}
        req = {"source": "views", "name": "合成无模板", "views": ids,
               "heightM": HEIGHT_M, "detail": "medium"}
        self.assertIs(assembly.validate_request(req), req)

        for bad in (
            {**req, "spec": {"parts": []}},
            {**req, "source": "prior"},
            {**req, "extra": True},
            {**req, "name": ""},
            {**req, "heightM": 9.0},
            {**req, "views": {"front": "a" * 64}},
            {**req, "views": {"sheet": "z" * 64}},
        ):
            with self.assertRaises(assembly.FitError):
                assembly.validate_request(bad)
        # Old spec branch unchanged and strict.
        old = {"name": "旧分支", "spec": {"parts": [{"name": "a", "shape": "box", "color": "#ffffff",
               "position": [0, 0, 0], "size": [1, 1, 1], "rotation": [0, 0, 0], "role": "rotor"}]},
               "views": ids, "heightM": HEIGHT_M, "detail": "low"}
        self.assertIs(assembly.validate_request(old), old)
        with self.assertRaises(assembly.FitError):
            assembly.validate_request({**old, "source": "views"})

        # CLI accepts the views branch contract and fails safely on blank images.
        req_path = self.tmp / "views-request.json"
        req_path.write_text(json.dumps(req, ensure_ascii=False), encoding="utf-8")
        cmd = [sys.executable, str(ENGINE_DIR / "assembly.py"), "--request", str(req_path)]
        for key in ("front", "left", "back"):
            p = self.tmp / f"blank-{key}.png"
            ok, buf = cv2.imencode(".png", np.full((160, 160, 3), 255, dtype=np.uint8))
            self.assertTrue(ok)
            buf.tofile(str(p))
            cmd += [f"--{key}", str(p)]
        proc = subprocess.run(cmd, cwd=str(REPO_ROOT), capture_output=True, text=True, timeout=60)
        self.assertNotEqual(proc.returncode, 0)
        payload = json.loads(proc.stdout)
        self.assertIn("error", payload)
        self.assertTrue(payload["error"])
        self.assertNotIn("未知字段", payload["error"])

    def _stub_plan_modules(self, *, drop_one_wheel=False, refine_shell_ret=None, calls=None):
        calls = calls if calls is not None else []
        wheels = types.ModuleType("plan_wheels")

        def augment_wheels(views, observations):
            calls.append(("augment_wheels", views))
            out = [copy.deepcopy(o) for o in observations]
            if drop_one_wheel:
                left = [o for o in out if o.get("view") == "left" and o.get("kind") == "wheel"]
                if left:
                    out.remove(left[0])
            return out, ["【观测】六视轮位增强已应用。"]

        wheels.augment_wheels = augment_wheels
        shell = types.ModuleType("plan_shell")

        def refine_shell(views, parts, height_m):
            calls.append(("refine_shell", height_m))
            if refine_shell_ret is not None:
                return refine_shell_ret(views, parts, height_m)
            extra = {"name": "壳体细节", "group": "主体", "shape": "box", "color": "#9a9a9a",
                     "position": [0, 0.1, 0], "size": [0.1, 0.1, 0.1], "rotation": [0, 0, 0]}
            return list(parts) + [extra], ["【假设】六视壳体细节已细化。"]

        shell.refine_shell = refine_shell
        plan = types.ModuleType("plan_parts")

        def refine_from_plans(views, parts, height_m):
            calls.append(("refine_from_plans", height_m))
            extra = {"name": "内部细节", "group": "内部", "shape": "box", "color": "#666666",
                     "position": [0, 0.05, 0], "size": [0.08, 0.08, 0.08], "rotation": [0, 0, 0]}
            return list(parts) + [extra], ["【推定】六视内部结构已补充。"]

        plan.refine_from_plans = refine_from_plans
        return {"plan_wheels": wheels, "plan_shell": shell, "plan_parts": plan}

    def test_old_single_row_views_do_not_touch_plan_modules(self):
        views, obs, _ = self._views_and_obs()
        self.assertIsNone(views.plans)
        calls = []
        stubs = {}
        for name, attr in (("plan_wheels", "augment_wheels"),
                           ("plan_shell", "refine_shell"),
                           ("plan_parts", "refine_from_plans")):
            mod = types.ModuleType(name)

            def fail(*args, _name=name, **kwargs):
                calls.append(_name)
                raise AssertionError("旧单排三格不得调用六视模块")

            setattr(mod, attr, fail)
            stubs[name] = mod
        capture = []
        with mock.patch.dict(sys.modules, stubs):
            res = seed_parts.build_seed_spec(
                views, obs, HEIGHT_M, shell_builder=make_stub_shell(capture))
        self.assertEqual(calls, [])
        self.assertEqual(len(capture), 1)
        self.assertTrue(all(a is b for a, b in zip(capture[0][1], obs)))
        tires = [p for p in res["spec"]["parts"] if "轮胎" in p["name"]]
        left_wheels = [o for o in obs if o["view"] == "left" and o["kind"] == "wheel"]
        self.assertEqual(len(tires), 2 * len(left_wheels))
        self.assertFalse(any("六视" in w for w in res["warnings"]))
        self.assertFalse(any("仅作结构参考" in w for w in views.warnings))

    def test_six_view_plans_augment_shell_and_refine_parts_in_order(self):
        views, obs, _ = self._views_and_obs()
        views.plans = {"top": views["front"]}
        views.warnings.append(
            "已从单张设计稿分离两排三格：上排三视图用于重建，下排俯视/仰视/内部视图仅作结构参考。")
        left_wheels = [o for o in obs if o["view"] == "left" and o["kind"] == "wheel"]
        self.assertGreaterEqual(len(left_wheels), 2)
        calls = []
        stubs = self._stub_plan_modules(drop_one_wheel=True, calls=calls)
        capture = []
        with mock.patch.dict(sys.modules, stubs):
            res = seed_parts.build_seed_spec(
                views, obs, HEIGHT_M,
                shell_builder=make_stub_shell(capture, warnings=["合成壳体提示"]))
        self.assertEqual([c[0] for c in calls],
                         ["augment_wheels", "refine_shell", "refine_from_plans"])
        self.assertEqual(calls[1][1], HEIGHT_M)
        self.assertEqual(calls[2][1], HEIGHT_M)
        self.assertEqual(calls[0][1], views)
        self.assertEqual(len(capture), 1)
        dispatched = capture[0][1]
        self.assertEqual(len([o for o in dispatched if o.get("view") == "left"
                              and o.get("kind") == "wheel"]), len(left_wheels) - 1,
                         "壳体构造必须使用增强后的左轮观测")
        parts = res["spec"]["parts"]
        names = [p["name"] for p in parts]
        self.assertIn("壳体细节", names)
        self.assertIn("内部细节", names)
        self.assertEqual(len([p for p in parts if "轮胎" in p["name"]]),
                         2 * (len(left_wheels) - 1),
                         "左轮观测提取必须使用增强后的观测")
        joined = "\n".join(res["warnings"])
        for expected in ("合成壳体提示", "【观测】六视轮位增强已应用。",
                         "【假设】六视壳体细节已细化。", "【推定】六视内部结构已补充。",
                         "旋向未知"):
            self.assertIn(expected, joined)
        self.assertFalse(any("仅作结构参考" in w for w in views.warnings))
        self.assertTrue(any("可动补充重建" in w for w in views.warnings))

    def test_six_view_plan_interface_errors_are_reported(self):
        views, obs, _ = self._views_and_obs()
        views.plans = {"top": views["front"]}
        bad = self._stub_plan_modules(refine_shell_ret=lambda v, p, h: p)
        with mock.patch.dict(sys.modules, bad):
            with self.assertRaises(seed_parts.SeedError):
                seed_parts.build_seed_spec(views, obs, HEIGHT_M, shell_builder=make_stub_shell())
        with mock.patch.dict(sys.modules, {"plan_wheels": None}):
            with self.assertRaises(seed_parts.SeedError):
                seed_parts.build_seed_spec(views, obs, HEIGHT_M, shell_builder=make_stub_shell())
