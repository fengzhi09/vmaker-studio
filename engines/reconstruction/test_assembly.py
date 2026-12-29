"""Offline unit tests for engines/reconstruction/assembly.py.

Uses generated white-background orthographic views and a deterministic
three-panel synthetic sheet verified through real image detection and the
assembly CLI. No network, no weights, no user data or ~/.vmaker writes.
"""
from __future__ import annotations

import argparse
import copy
import json
import math
import os
import shutil
import subprocess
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
from assembly_detect import detect  # noqa: E402
from views import load_views  # noqa: E402

HEIGHT_M = 0.45
H_PX = 180
SCALE = H_PX / HEIGHT_M
CANVAS_W, CANVAS_H = 280, 240
BOTTOM = 210
CX = 140


def nominal_fixture():
    """Generic prop: symmetric rolling wheels + front brushes (no project names)."""
    parts = [
        {"name": "shell", "group": "body", "shape": "rounded_box", "color": "#b0b0b0",
         "position": [0, 0.25, 0], "size": [0.5, 0.4, 0.3], "rotation": [0, 0, 0]},
    ]

    def wheel(side: str, x: float, rot: float):
        return [
            {"name": f"roller_{side}", "group": "drive", "shape": "lathe", "color": "#151515",
             "position": [x, 0.10, -0.05], "size": [1, 1, 1], "rotation": [0, 0, rot],
             "role": "rotor", "material": "matte_elastomer",
             "profile": [[0.06, -0.03], [0.10, -0.03], [0.10, 0.03], [0.06, 0.03]]},
            {"name": f"hub_{side}", "group": "drive", "shape": "cylinder", "color": "#888888",
             "position": [x + (-0.03 if x < 0 else 0.03), 0.10, -0.05],
             "size": [0.06, 0.02, 0.06], "rotation": [0, 0, rot], "role": "rotor"},
        ]

    def brush(side: str, x: float):
        return [
            {"name": f"pad_{side}", "group": "sweep", "shape": "cylinder", "color": "#222222",
             "position": [x, 0.12, 0.20], "size": [0.10, 0.03, 0.10], "rotation": [90, 0, 0],
             "role": "rotor"},
            {"name": f"cap_{side}", "group": "sweep", "shape": "cylinder", "color": "#333333",
             "position": [x, 0.12, 0.215], "size": [0.06, 0.01, 0.06], "rotation": [90, 0, 0],
             "role": "rotor"},
            {"name": f"bristle_{side}", "group": "sweep", "shape": "cone", "color": "#111111",
             "position": [x, 0.12, 0.20], "size": [0.016, 0.12, 0.016], "rotation": [90, 0, 0],
             "role": "rotor", "polarCount": 12, "polarRadius": 0.06, "polarTilt": 90},
        ]

    parts += wheel("left", -0.27, 90) + wheel("right", 0.27, -90)
    parts += brush("left", -0.15) + brush("right", 0.15)
    return {"parts": parts}


def _px_h(world_h: float) -> int:
    return int(round(CX + world_h * SCALE))


def _px_v(world_y: float) -> int:
    return int(round(BOTTOM - world_y * SCALE))


def _draw_fixture_views(tmp: Path):
    """Draw white-background front/left/back views of the nominal fixture."""
    paths = {}
    for key in ("front", "left", "back"):
        img = np.full((CANVAS_H, CANVAS_W, 3), 255, dtype=np.uint8)
        if key == "front":
            c0, c1 = _px_h(-0.25), _px_h(0.25)
        elif key == "left":
            c0, c1 = _px_h(-0.15), _px_h(0.15)
        else:
            c0, c1 = _px_h(-0.25), _px_h(0.25)
        body_color = (176, 176, 176) if key != "back" else (96, 96, 96)
        cv2.rectangle(img, (c0, _px_v(0.45)), (c1, _px_v(0.05)), body_color, -1)
        # Wheels: edge-on strips in front/back, circles in left view.
        for x in (-0.27, 0.27):
            if key == "left":
                continue
            a = _px_h(x - 0.03) if key == "front" else _px_h(-(x + 0.03))
            b = _px_h(x + 0.03) if key == "front" else _px_h(-(x - 0.03))
            cv2.rectangle(img, (min(a, b), _px_v(0.20)), (max(a, b), _px_v(0.0)), (20, 20, 20), -1)
        if key == "left":
            cv2.circle(img, (_px_h(-0.05), _px_v(0.10)), int(round(0.10 * SCALE)), (20, 20, 20), -1)
            cv2.rectangle(img, (_px_h(0.185), _px_v(0.24)), (_px_h(0.22), _px_v(0.0)), (20, 20, 20), -1)
        else:
            for x in (-0.15, 0.15):
                hx = _px_h(x) if key == "front" else _px_h(-x)
                cv2.circle(img, (hx, _px_v(0.12)), int(round(0.12 * SCALE)), (20, 20, 20), -1)
        path = tmp / f"fixture-{key}.png"
        ok, buf = cv2.imencode(".png", img)
        assert ok
        buf.tofile(str(path))
        paths[key] = str(path)
    return paths


def make_views(tmp: Path):
    paths = _draw_fixture_views(tmp)
    ns = argparse.Namespace(sheet=None, front=paths["front"], left=paths["left"], back=paths["back"])
    return load_views(ns)


def sheet_fixture():
    """Generic wheeled prop fixture: shell + mirrored rotor wheels and hubs."""
    parts = [
        {"name": "shell", "group": "body", "shape": "rounded_box", "color": "#b0b0b0",
         "position": [0, 0.25, 0], "size": [0.5, 0.4, 0.3], "rotation": [0, 0, 0]},
    ]
    for side, x, rot in (("left", -0.27, 90), ("right", 0.27, -90)):
        parts += [
            {"name": f"roller_{side}", "group": "drive", "shape": "lathe", "color": "#151515",
             "position": [x, 0.10, -0.05], "size": [1, 1, 1], "rotation": [0, 0, rot],
             "role": "rotor", "material": "matte_elastomer",
             "profile": [[0.06, -0.03], [0.10, -0.03], [0.10, 0.03], [0.06, 0.03]]},
            {"name": f"hub_{side}", "group": "drive", "shape": "cylinder", "color": "#888888",
             "position": [x + (-0.03 if x < 0 else 0.03), 0.10, -0.05],
             "size": [0.06, 0.02, 0.06], "rotation": [0, 0, rot], "role": "rotor"},
        ]
    return {"parts": parts}


def draw_synthetic_sheet(tmp: Path) -> Path:
    """Draw a deterministic white-background front/left/back three-panel sheet."""
    panels = []
    for key in ("front", "left", "back"):
        img = np.full((CANVAS_H, CANVAS_W, 3), 255, dtype=np.uint8)
        body_color = (176, 176, 176) if key != "back" else (130, 130, 130)
        if key == "left":
            # Left camera -X: image horizontal is +Z; wheels project as a circle.
            cv2.rectangle(img, (_px_h(-0.15), _px_v(0.45)), (_px_h(0.15), _px_v(0.05)), body_color, -1)
            cv2.circle(img, (_px_h(-0.05), _px_v(0.10)), int(round(0.10 * SCALE)), (20, 20, 20), -1)
        else:
            cv2.rectangle(img, (_px_h(-0.25), _px_v(0.45)), (_px_h(0.25), _px_v(0.05)), body_color, -1)
            for x in (-0.27, 0.27):
                hx = x if key == "front" else -x
                cv2.rectangle(img, (_px_h(hx - 0.03), _px_v(0.20)), (_px_h(hx + 0.03), _px_v(0.0)), (20, 20, 20), -1)
                hubx = x + (-0.03 if x < 0 else 0.03)
                hubx = hubx if key == "front" else -hubx
                cv2.rectangle(img, (_px_h(hubx - 0.01), _px_v(0.13)), (_px_h(hubx + 0.01), _px_v(0.07)), (80, 80, 80), -1)
        panels.append(img)
    sheet = np.hstack(panels)
    path = tmp / "synthetic-sheet.png"
    ok, buf = cv2.imencode(".png", sheet)
    assert ok
    buf.tofile(str(path))
    return path


def observations_from_truth(views, spec, height_m=HEIGHT_M):
    """Project true rotor centers/radii into real loaded view pixels."""
    mn, mx = assembly.spec_bounds(spec)
    center = (mn + mx) / 2.0
    clusters = assembly._cluster_rotors(spec)
    out = []
    seen = set()
    for c in clusters:
        axis = c["prior_axis"]
        view_key = "left" if axis == "X" else "front" if axis == "Z" else None
        if view_key is None:
            continue
        center_w = c["prior_center"]
        radius = c["prior_radius"]
        view = views[view_key]
        key = (view_key, c["kind"], round(float(center_w[1]), 4), round(float(center_w[2] if view_key == "left" else center_w[0]), 4), round(float(radius), 4))
        if key in seen:
            continue
        seen.add(key)
        if view_key == "left":
            u = view.cx + (center_w[2] - center[2]) * view.height / height_m
        else:
            u = view.cx + (center_w[0] - center[0]) * view.height / height_m
        v = view.bottom - center_w[1] * view.height / height_m
        r_px = radius * view.height / height_m
        out.append({
            "view": view_key, "u": round(float(u), 3), "v": round(float(v), 3),
            "r": round(float(r_px), 3), "kind": c["kind"], "confidence": 0.95,
        })
    return out


def structures(spec):
    return [(p["name"], p.get("shape"), p.get("role"), p.get("group")) for p in spec["parts"]]


class AssemblyFitTests(unittest.TestCase):
    def setUp(self):
        self.tmp_root = REPO_ROOT / "tmp"
        self.tmp_root.mkdir(exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(prefix="assembly-test-", dir=str(self.tmp_root)))
        self.addCleanup(lambda: shutil.rmtree(self.tmp, ignore_errors=True))

    def test_off_center_wrong_axis_fit_uses_images_and_keeps_kinematics(self):
        nominal = nominal_fixture()
        views = make_views(self.tmp)
        obs = observations_from_truth(views, nominal)
        self.assertEqual(len(obs), 3)  # one shared left wheel + two front brushes
        bad = copy.deepcopy(nominal)
        for p in bad["parts"]:
            if p.get("role") != "rotor":
                continue
            if p.get("group") == "drive":
                p["rotation"] = [90, 0, 0]  # wrong: axis Z instead of X
                p["position"][1] += 0.012
                p["position"][2] += 0.018
                if p["name"].startswith("hub_"):
                    p["position"][2] += 0.010  # non-coaxial hub
            else:
                p["rotation"] = [0, 0, 90]  # wrong: axis X instead of Z
                p["position"][0] += 0.013
                p["position"][1] += 0.010
                if p["name"].startswith("cap_"):
                    p["position"][0] -= 0.008  # non-coaxial cap
        bad_snapshot = copy.deepcopy(bad)
        fitted, report = assembly.fit_assembly(bad, views, obs, HEIGHT_M)
        self.assertEqual(bad, bad_snapshot, "拟合不得修改输入原规格")

        self.assertEqual(structures(fitted), structures(nominal), "名称/数量/shape/role/group 必须保持不变")
        self.assertEqual(len(report["groups"]), 4)
        by_name = {g["name"]: g for g in report["groups"]}
        wheels = [g for g in report["groups"] if g["kind"] == "wheel"]
        brushes = [g for g in report["groups"] if g["kind"] == "brush"]
        self.assertEqual(len(wheels), 2)
        self.assertEqual(len(brushes), 2)
        for g in wheels:
            self.assertEqual(g["axis"], "X")
            self.assertEqual(g["source"], "left")
            self.assertAlmostEqual(g["radiusM"], 0.10, delta=0.012)
            self.assertLessEqual(abs(g["gapMm"]), 1.0, "轮组应贴地")
            self.assertAlmostEqual(g["centerM"][2], -0.05, delta=0.006)
            self.assertAlmostEqual(abs(g["centerM"][0]), 0.27, delta=0.006)
        for g in brushes:
            self.assertEqual(g["axis"], "Z")
            self.assertEqual(g["source"], "front")
            self.assertAlmostEqual(g["radiusM"], 0.12, delta=0.02)
            self.assertLessEqual(abs(g["gapMm"]), 1.0, "刷盘应按支承面接地")
            self.assertAlmostEqual(g["centerM"][2], 0.20, delta=0.004)
            self.assertAlmostEqual(abs(g["centerM"][0]), 0.15, delta=0.006)

        self.assertGreater(report["beforePx"], report["afterPx"])
        self.assertLess(report["afterPx"], 1.0)
        self.assertTrue(any("轴向" in w for w in report["warnings"]))
        self.assertTrue(any("RMS" in w and "不代表全图质量" in w for w in report["warnings"]))
        self.assertGreater(report["sizeM"][1], 0.3)
        self.assertAlmostEqual(report["sizeM"][1], HEIGHT_M, delta=0.01)

        out_by_name = {p["name"]: p for p in fitted["parts"]}
        # Opposite spin signs are preserved for mirrored wheels.
        lp, rp = out_by_name["roller_left"], out_by_name["roller_right"]
        self.assertGreaterEqual(abs(lp["rotation"][2]), 80)
        self.assertGreaterEqual(abs(rp["rotation"][2]), 80)
        self.assertEqual(lp["rotation"][2], -rp["rotation"][2])
        # Coaxial hubs keep axial offset but lose perpendicular skew.
        hub_l = out_by_name["hub_left"]
        self.assertAlmostEqual(lp["position"][2], hub_l["position"][2], delta=0.002)
        self.assertAlmostEqual(lp["position"][0] - hub_l["position"][0], 0.03, delta=0.004)
        # Brush cap keeps axial offset along Z and is coaxial with pad.
        pad_l, cap_l = out_by_name["pad_left"], out_by_name["cap_left"]
        self.assertAlmostEqual(pad_l["position"][0], cap_l["position"][0], delta=0.002)
        self.assertAlmostEqual(cap_l["position"][2] - pad_l["position"][2], 0.015, delta=0.004)
        # Metric lathe sentinel must stay [1,1,1].
        self.assertEqual(lp["size"], [1, 1, 1])
        for p in fitted["parts"]:
            if p.get("shape") == "lathe":
                self.assertEqual(p["size"], [1, 1, 1])

    def test_prior_when_group_unobserved_and_error_when_no_evidence(self):
        nominal = nominal_fixture()
        views = make_views(self.tmp)
        obs = observations_from_truth(views, nominal)
        wheel_obs = [o for o in obs if o["kind"] == "wheel"]
        self.assertTrue(wheel_obs)
        lifted = copy.deepcopy(nominal)
        for p in lifted["parts"]:
            if p.get("group") == "sweep":
                p["position"][1] += 0.02
        fitted, report = assembly.fit_assembly(lifted, views, wheel_obs, HEIGHT_M)
        brushes = [g for g in report["groups"] if g["kind"] == "brush"]
        self.assertTrue(brushes)
        for g in brushes:
            self.assertEqual(g["source"], "prior")
            self.assertEqual(g["axis"], "Z")
            self.assertAlmostEqual(g["gapMm"], 20.0, delta=1.0,
                                   msg="未观测 prior 分组必须保留原始离地间隙，不得强拉贴地")
        self.assertTrue(any("prior" in w for w in report["warnings"]))
        # Brushes keep their prior lateral position/axis/radius and original height.
        out = {p["name"]: p for p in fitted["parts"]}
        self.assertAlmostEqual(out["pad_left"]["position"][0], -0.15, delta=0.002)
        self.assertAlmostEqual(out["pad_left"]["position"][1], 0.14, delta=0.002)
        self.assertEqual(out["pad_left"]["rotation"], [90, 0, 0])
        # No evidence at all or unrelated evidence must fail loudly.
        with self.assertRaises(assembly.FitError):
            assembly.fit_assembly(nominal, views, [], HEIGHT_M)
        far = [{"view": "front", "u": 5.0, "v": 5.0, "r": 3.0, "kind": "brush", "confidence": 0.9}]
        with self.assertRaises(assembly.FitError):
            assembly.fit_assembly(nominal, views, far, HEIGHT_M)

    def test_unscaled_radius_deviation_grounds_actual_geometry_and_reports_delivered_rms(self):
        nominal = nominal_fixture()
        views = make_views(self.tmp)
        nominal_obs = observations_from_truth(views, nominal)
        # Perturb the observed radius by +0.4% (<0.5% no-scale threshold) while
        # keeping the true center; fitted axle height references the fitted radius
        # but the delivered geometry keeps the prior radius.
        obs = copy.deepcopy(nominal_obs)
        for o in obs:
            o["r"] = round(o["r"] * 1.004, 3)
        fitted, report = assembly.fit_assembly(nominal, views, obs, HEIGHT_M)
        self.assertFalse(any("缩放转子径向尺寸" in w for w in report["warnings"]))
        groups = report["groups"]
        self.assertEqual(len(groups), 4)
        for g in groups:
            self.assertLessEqual(abs(g["gapMm"]), 0.01,
                                 f"无缩放小偏差拟合后实际最低点须落在支承面: {g}")
            if g["kind"] == "wheel":
                self.assertAlmostEqual(g["radiusM"], 0.10, delta=1e-5)
                self.assertAlmostEqual(g["centerM"][1], 0.10, delta=0.002)
            else:
                self.assertAlmostEqual(g["radiusM"], 0.12, delta=1e-5)
                self.assertAlmostEqual(g["centerM"][1], 0.12, delta=0.002)
        # Every member of a group shares the same Y shift and keeps relative layout.
        out = {p["name"]: p for p in fitted["parts"]}
        for roller, hub in (("roller_left", "hub_left"), ("roller_right", "hub_right")):
            self.assertAlmostEqual(out[roller]["position"][1], out[hub]["position"][1], delta=1e-5)
        for pad, cap, bristle in (("pad_left", "cap_left", "bristle_left"),
                                  ("pad_right", "cap_right", "bristle_right")):
            self.assertAlmostEqual(out[pad]["position"][1], out[cap]["position"][1], delta=1e-5)
            self.assertAlmostEqual(out[pad]["position"][1], out[bristle]["position"][1], delta=1e-5)

        # Reported afterPx must be recomputed from the delivered report centers
        # and actual geometric radii against matched wheel observations only.
        mn, mx = assembly.spec_bounds(fitted)
        bbox_center = (mn + mx) / 2.0
        expected_vals = []
        obs_list = assembly._prepare_observations(obs, views, HEIGHT_M, bbox_center)
        for g in [g for g in groups if g["kind"] == "wheel"]:
            for o in obs_list:
                if o["kind"] != "wheel":
                    continue
                view = views[o["view"]]
                u, v, h = assembly._project_px(o["view"], view, g["centerM"], HEIGHT_M, bbox_center)
                expected_vals.extend([u - o["u"], v - o["v"], g["radiusM"] * h / HEIGHT_M - o["r"]])
        expected_rms = float(np.sqrt(np.mean(np.square(expected_vals))))
        self.assertAlmostEqual(report["afterPx"], round(expected_rms, 4), delta=0.02)

    def test_large_ground_conflict_is_rejected_not_forced(self):
        nominal = nominal_fixture()
        # A wheel-group rotor whose actual bounds extend far below the fitted
        # axle cannot be micro-adjusted within 1% height; reject the conflict.
        nominal["parts"].append({
            "name": "long_spindle", "group": "drive", "shape": "tube", "color": "#444444",
            "position": [-0.27, 0.10, -0.05], "rotation": [0, 0, 90], "role": "rotor",
            "path": [[-0.12, 0.0, 0.0], [0.12, 0.0, 0.0]], "tubeRadius": 0.02,
        })
        views = make_views(self.tmp)
        obs = observations_from_truth(views, nominal)
        with self.assertRaises(assembly.FitError) as ctx:
            assembly.fit_assembly(nominal, views, obs, HEIGHT_M)
        self.assertIn("矛盾", ctx.exception.message)

    def test_contradictory_observations_fail(self):
        nominal = nominal_fixture()
        views = make_views(self.tmp)
        obs = observations_from_truth(views, nominal)
        # Same brush observed as a circle in front (axis Z) and left (axis X).
        conflict = copy.deepcopy(obs)
        left_v = views["left"]
        mn, mx = assembly.spec_bounds(nominal)
        center = (mn + mx) / 2.0
        conflict.append({
            "view": "left",
            "u": round(float(left_v.cx + (0.20 - center[2]) * left_v.height / HEIGHT_M), 3),
            "v": round(float(left_v.bottom - 0.12 * left_v.height / HEIGHT_M), 3),
            "r": round(float(0.12 * left_v.height / HEIGHT_M), 3),
            "kind": "brush", "confidence": 0.9,
        })
        with self.assertRaises(assembly.FitError) as ctx:
            assembly.fit_assembly(nominal, views, conflict, HEIGHT_M)
        self.assertIn("矛盾", ctx.exception.message)

        # Front/back duplicate evidence disagreeing in horizontal position.
        front_b = next(o for o in obs if o["kind"] == "brush")
        back_b = dict(front_b)
        back_b["view"] = "back"
        # World x in back view has opposite pixel sign; make it inconsistent.
        back_b["u"] = views["back"].cx - (front_b["u"] - views["front"].cx) + 25.0
        with self.assertRaises(assembly.FitError) as ctx2:
            assembly.fit_assembly(nominal, views, obs + [back_b], HEIGHT_M)
        self.assertIn("矛盾", ctx2.exception.message)

    def test_cli_blank_and_invalid_requests_emit_safe_json(self):
        nominal = nominal_fixture()
        request = {
            "name": "fixture-fit",
            "spec": nominal,
            "views": {"front": "a" * 64, "left": "b" * 64, "back": "c" * 64},
            "heightM": HEIGHT_M,
            "detail": "medium",
        }
        req_path = self.tmp / "request.json"
        req_path.write_text(json.dumps(request, ensure_ascii=False), encoding="utf-8")
        blank_paths = []
        for key in ("front", "left", "back"):
            img = np.full((180, 180, 3), 255, dtype=np.uint8)
            p = self.tmp / f"blank-{key}.png"
            ok, buf = cv2.imencode(".png", img)
            self.assertTrue(ok)
            buf.tofile(str(p))
            blank_paths.append(str(p))

        def run(req, imgs):
            cmd = [sys.executable, str(ENGINE_DIR / "assembly.py"), "--request", str(req)]
            for key, p in zip(("front", "left", "back"), imgs):
                cmd += [f"--{key}", p]
            return subprocess.run(cmd, cwd=str(REPO_ROOT), capture_output=True, text=True, timeout=60)

        proc = run(req_path, blank_paths)
        self.assertNotEqual(proc.returncode, 0)
        payload = json.loads(proc.stdout)
        self.assertIn("error", payload)
        self.assertTrue(payload["error"])

        # Invalid contracts: imported base, no rotor, bad height.
        bad = copy.deepcopy(request)
        bad["spec"]["base"] = {"src": "f" * 64}
        req2 = self.tmp / "base.json"
        req2.write_text(json.dumps(bad), encoding="utf-8")
        p2 = run(req2, blank_paths)
        self.assertNotEqual(p2.returncode, 0)
        self.assertIn("error", json.loads(p2.stdout))

        no_rotor = copy.deepcopy(request)
        for p in no_rotor["spec"]["parts"]:
            p.pop("role", None)
        req3 = self.tmp / "norotor.json"
        req3.write_text(json.dumps(no_rotor), encoding="utf-8")
        p3 = run(req3, blank_paths)
        self.assertNotEqual(p3.returncode, 0)
        self.assertIn("error", json.loads(p3.stdout))

        bad_h = copy.deepcopy(request)
        bad_h["heightM"] = 9.0
        req4 = self.tmp / "badh.json"
        req4.write_text(json.dumps(bad_h), encoding="utf-8")
        p4 = run(req4, blank_paths)
        self.assertNotEqual(p4.returncode, 0)
        self.assertIn("error", json.loads(p4.stdout))

        # Inconsistent front/back silhouettes (different objects) must fail.
        mismatch_paths = []
        for key, kind in (("front", "circle"), ("left", "rect"), ("back", "triangle")):
            img = np.full((CANVAS_H, CANVAS_W, 3), 255, dtype=np.uint8)
            if kind == "circle":
                cv2.circle(img, (140, 120), 70, (20, 20, 20), -1)
            elif kind == "rect":
                cv2.rectangle(img, (70, 40), (210, 200), (20, 20, 20), -1)
            else:
                pts = np.array([[40, 200], [240, 200], [140, 40]], dtype=np.int32)
                cv2.fillPoly(img, [pts], (20, 20, 20))
            p = self.tmp / f"mismatch-{key}.png"
            ok, buf = cv2.imencode(".png", img)
            self.assertTrue(ok)
            buf.tofile(str(p))
            mismatch_paths.append(str(p))
        p5 = run(req_path, mismatch_paths)
        self.assertNotEqual(p5.returncode, 0)
        self.assertIn("error", json.loads(p5.stdout))

    def test_synthetic_sheet_cli_fits_wheels_with_real_detection(self):
        nominal = sheet_fixture()
        sheet = draw_synthetic_sheet(self.tmp)

        loaded = load_views(argparse.Namespace(sheet=str(sheet), front=None, left=None, back=None))
        detected = detect(loaded)
        self.assertTrue(
            any(o["view"] == "left" and o["kind"] == "wheel" for o in detected),
            "真实图像检测应能从合成三格左侧图识别车轮",
        )

        bad = copy.deepcopy(nominal)
        for p in bad["parts"]:
            if p.get("role") != "rotor":
                continue
            p["rotation"] = [90, 0, 0]  # wrong: axis Z instead of X
            p["position"][1] += 0.012
            p["position"][2] += 0.018
            if p["name"].startswith("hub_"):
                p["position"][2] += 0.010  # non-coaxial hub
        bad_snapshot = copy.deepcopy(bad)

        request = {
            "name": "synthetic-sheet-fit",
            "spec": bad,
            "views": {"sheet": "a" * 64},
            "heightM": HEIGHT_M,
            "detail": "medium",
        }
        req_path = self.tmp / "sheet-request.json"
        req_path.write_text(json.dumps(request, ensure_ascii=False), encoding="utf-8")
        proc = subprocess.run(
            [sys.executable, str(ENGINE_DIR / "assembly.py"),
             "--request", str(req_path), "--sheet", str(sheet)],
            cwd=str(REPO_ROOT), capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(proc.returncode, 0, f"合成三格图 CLI 失败: {proc.stdout[:300]} {proc.stderr[-300:]}")
        self.assertEqual(bad, bad_snapshot, "拟合不得修改输入原规格")
        out = json.loads(proc.stdout)
        self.assertEqual(set(out.keys()), {"spec", "report"})
        fitted, report = out["spec"], out["report"]

        self.assertEqual(structures(fitted), structures(nominal), "名称/数量/shape/role/group 必须保持不变")
        self.assertEqual(len(report["groups"]), 2)
        for g in report["groups"]:
            self.assertEqual(g["kind"], "wheel")
            self.assertEqual(g["axis"], "X")
            self.assertEqual(g["source"], "left")
            self.assertAlmostEqual(g["radiusM"], 0.10, delta=0.012)
            self.assertLessEqual(abs(g["gapMm"]), 1.0, "轮组应贴地")
            self.assertAlmostEqual(g["centerM"][2], -0.05, delta=0.006)
            self.assertAlmostEqual(abs(g["centerM"][0]), 0.27, delta=0.006)

        self.assertGreater(report["beforePx"], report["afterPx"])
        self.assertLess(report["afterPx"], 1.0)
        self.assertTrue(any("轴向" in w for w in report["warnings"]))
        self.assertTrue(any("RMS" in w and "不代表全图质量" in w for w in report["warnings"]))
        self.assertAlmostEqual(report["sizeM"][1], HEIGHT_M, delta=0.01)

        out_by_name = {p["name"]: p for p in fitted["parts"]}
        self.assertEqual(out_by_name["shell"], next(p for p in nominal["parts"] if p["name"] == "shell"))
        lp, rp = out_by_name["roller_left"], out_by_name["roller_right"]
        self.assertGreaterEqual(abs(lp["rotation"][2]), 80)
        self.assertGreaterEqual(abs(rp["rotation"][2]), 80)
        self.assertEqual(lp["rotation"][2], -rp["rotation"][2])
        # Coaxial hubs keep axial offset and lose perpendicular skew.
        for roller, hub in ((lp, out_by_name["hub_left"]), (rp, out_by_name["hub_right"])):
            self.assertEqual(roller["rotation"], hub["rotation"])
            self.assertAlmostEqual(roller["position"][1], hub["position"][1], delta=0.002)
            self.assertAlmostEqual(roller["position"][2], hub["position"][2], delta=0.002)
            self.assertAlmostEqual(abs(roller["position"][0] - hub["position"][0]), 0.03, delta=0.004)
        for p in fitted["parts"]:
            if p.get("shape") == "lathe":
                self.assertEqual(p["size"], [1, 1, 1])


class DensityRequestValidationTest(unittest.TestCase):
    def test_density_enabled_strict_bool_on_views_source(self):
        base = {
            "source": "views", "name": "道具", "views": {"sheet": "a" * 64},
            "heightM": 0.5, "detail": "high",
        }
        out = assembly.validate_request({**base, "densityEnabled": True})
        self.assertIs(out["densityEnabled"], True)
        out = assembly.validate_request({**base, "densityEnabled": False})
        self.assertIs(out["densityEnabled"], False)
        for bad in (1, 0, "true", None, [], {}):
            with self.assertRaises(assembly.FitError):
                assembly.validate_request({**base, "densityEnabled": bad})
        with self.assertRaises(assembly.FitError):
            assembly.validate_request({**base, "densityEnabled": True, "extra": 1})


if __name__ == "__main__":
    unittest.main()
