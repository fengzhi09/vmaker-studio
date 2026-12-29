"""Offline CPU tests for prop reconstruction views, solver utilities and CLI.

No model weights, no GPU inference, no network and no user workspace data are
touched. All synthetic images/meshes live under tmp/mvsolve/solverfollow-test-*.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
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

def _load_engines_module():
    spec = importlib.util.spec_from_file_location("recon_engines", ENGINE_DIR / "engines.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


engines = _load_engines_module()
import external  # noqa: E402
import mesh_io  # noqa: E402
import views as views_mod  # noqa: E402
from recon_common import (  # noqa: E402
    WARN_LOW_IOU, WARN_STATIC, WARN_THREE_VIEW, WARN_VISUAL_HULL, ReconError,
)
from views import load_views, mesh_silhouette_iou  # noqa: E402

TMP_ROOT = REPO_ROOT / "tmp" / "mvsolve"

NX, NZ = 12, 10
X_MIN, X_MAX = -0.6, 0.6
Z_MIN, Z_MAX = -0.5, 0.5


def make_heights() -> np.ndarray:
    h = np.full((NX, NZ), 0.30, dtype=np.float64)
    h[1:3, 1:3] = 1.00
    h[7:9, 5:8] = 0.62
    h[4:6, 0:2] = 0.48
    h[9:11, 7:9] = 0.72
    return h


def panel_bounds(width: int):
    return [int(round(i * width / 3.0)) for i in range(4)]


def render_view(key: str, width: int, height: int, fill: float = 0.68,
                touch_left: bool = False, dy: int = 0, seed: int = 0) -> np.ndarray:
    scale = height * fill
    bottom = height * (0.16 + fill)
    cx = width / 2.0
    h = make_heights()
    mask = np.zeros((height, width), dtype=bool)
    if key in ("front", "back"):
        step = (X_MAX - X_MIN) / NX
        for i in range(NX):
            lo, hi = X_MIN + i * step, X_MIN + (i + 1) * step
            if key == "back":
                lo, hi = -hi, -lo
            hmax = float(h[i, :].max())
            x0 = int(np.floor(cx + lo * scale + 0.5))
            x1 = int(np.floor(cx + hi * scale + 0.5))
            y0 = int(np.floor(bottom - hmax * scale + 0.5))
            y1 = int(np.floor(bottom + 0.5))
            mask[max(0, y0):min(height, y1), max(0, x0):min(width, x1)] = True
    else:
        step = (Z_MAX - Z_MIN) / NZ
        for j in range(NZ):
            lo, hi = Z_MIN + j * step, Z_MIN + (j + 1) * step
            hmax = float(h[:, j].max())
            x0 = int(np.floor(cx + lo * scale + 0.5))
            x1 = int(np.floor(cx + hi * scale + 0.5))
            y0 = int(np.floor(bottom - hmax * scale + 0.5))
            y1 = int(np.floor(bottom + 0.5))
            mask[max(0, y0):min(height, y1), max(0, x0):min(width, x1)] = True
    rgb = np.full((height, width, 3), 255, dtype=np.uint8)
    base = {
        "front": (182, 84, 66),
        "left": (78, 166, 84),
        "back": (72, 112, 186),
    }[key]
    ys, xs = np.nonzero(mask)
    if len(ys):
        y0, y1 = int(ys.min()), int(ys.max())
        t = ((ys - y0) / max(1.0, float(y1 - y0))).astype(np.float32)
        for c in range(3):
            vals = np.clip(base[c] * (1.0 - 0.35 * t) + ((xs + seed * 7) % 23) * 1.4, 0, 235)
            rgb[ys, xs, c] = vals.astype(np.uint8)
    if touch_left:
        cols = np.nonzero(mask.any(axis=0))[0]
        if len(cols) and cols[0] > 0:
            x0 = int(cols[0])
            out = np.full_like(rgb, 255)
            out[:, :width - x0] = rgb[:, x0:]
            rgb = out
    if dy:
        out = np.full_like(rgb, 255)
        if dy > 0:
            out[dy:, :] = rgb[:height - dy, :]
        else:
            out[:height + dy, :] = rgb[-dy:, :]
        rgb = out
    return rgb


def render_rect(width: int, height: int) -> np.ndarray:
    rgb = np.full((height, width, 3), 255, dtype=np.uint8)
    x0 = int(round(width * 0.42))
    x1 = int(round(width * 0.58))
    y0 = int(round(height * 0.16))
    y1 = int(round(height * 0.84))
    rgb[y0:y1, x0:x1] = (125, 85, 165)
    return rgb


def save_jpeg(path: Path, rgb: np.ndarray) -> None:
    ok, buf = cv2.imencode(".jpg", cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR),
                           [int(cv2.IMWRITE_JPEG_QUALITY), 95])
    if not ok:
        raise RuntimeError("jpeg encode failed")
    path.write_bytes(buf.tobytes())


def compose_sheet(panels, width: int, height: int, backgrounds=None) -> np.ndarray:
    bounds = panel_bounds(width)
    sheet = np.full((height, width, 3), 255, dtype=np.uint8)
    for i in range(3):
        pw = bounds[i + 1] - bounds[i]
        panel = panels[i]
        if panel.shape != (height, pw, 3):
            canvas = np.full((height, pw, 3), 255, dtype=np.uint8)
            cw = min(pw, panel.shape[1])
            canvas[:, :cw] = panel[:, :cw]
            panel = canvas
        sheet[:, bounds[i]:bounds[i + 1]] = panel
    return sheet


def write_three_sheet(base: Path, width: int = 1280, height: int = 480,
                      keys=("front", "left", "back"), name: str = "sheet.jpg",
                      panel_overrides=None) -> Path:
    bounds = panel_bounds(width)
    panels = []
    for i, key in enumerate(keys):
        pw = bounds[i + 1] - bounds[i]
        if panel_overrides and i in panel_overrides:
            panels.append(panel_overrides[i](pw, height))
        else:
            panels.append(render_view(key, pw, height))
    path = base / name
    save_jpeg(path, compose_sheet(panels, width, height))
    return path


def write_individual(base: Path, prefix: str = "v") -> dict:
    paths = {}
    for key in ("front", "left", "back"):
        p = base / f"{prefix}-{key}.jpg"
        save_jpeg(p, render_view(key, 320, 360))
        paths[key] = p
    return paths


def args_ns(sheet=None, front=None, left=None, back=None):
    return argparse.Namespace(sheet=sheet, front=front, left=left, back=back)


def build_heightfield_mesh(h=None):
    if h is None:
        h = make_heights()
    nx, nz = h.shape
    verts = []
    faces = []
    dx = (X_MAX - X_MIN) / nx
    dz = (Z_MAX - Z_MIN) / nz
    for i in range(nx):
        x0, x1 = X_MIN + i * dx, X_MIN + (i + 1) * dx
        for j in range(nz):
            top = float(h[i, j])
            if top <= 0:
                continue
            z0, z1 = Z_MIN + j * dz, Z_MIN + (j + 1) * dz
            base = len(verts)
            verts.extend([
                (x0, 0.0, z0), (x1, 0.0, z0), (x1, 0.0, z1), (x0, 0.0, z1),
                (x0, top, z0), (x1, top, z0), (x1, top, z1), (x0, top, z1),
            ])
            quads = (
                (4, 5, 6, 7),
                (0, 1, 5, 4),
                (1, 2, 6, 5),
                (2, 3, 7, 6),
                (3, 0, 4, 7),
            )
            for a, b, c, d in quads:
                faces.append((base + a, base + b, base + c))
                faces.append((base + a, base + c, base + d))
    return np.asarray(verts, dtype=np.float64), np.asarray(faces, dtype=np.int64)


def build_uv_sphere(segments: int = 760, rings: int = 700):
    theta = np.linspace(0.0, np.pi, rings + 1)[:, None]
    phi = np.linspace(0.0, 2.0 * np.pi, segments + 1)[None, :]
    sin_t = np.sin(theta)
    x = (0.5 * sin_t * np.cos(phi)).ravel()
    y = (0.5 + 0.5 * np.cos(theta) * np.ones_like(phi)).ravel()
    z = (0.5 * sin_t * np.sin(phi)).ravel()
    verts = np.stack([x, y, z], axis=1)
    i_idx = np.arange(rings)[:, None]
    j_idx = np.arange(segments)[None, :]
    stride = segments + 1
    a = i_idx * stride + j_idx
    b = a + 1
    c = a + stride
    d = c + 1
    f1 = np.stack([a, c, b], axis=-1).reshape(-1, 3)
    f2 = np.stack([b, c, d], axis=-1).reshape(-1, 3)
    faces = np.concatenate([f1, f2], axis=0).astype(np.int64)
    return verts, faces


def make_sphere_views(base: Path, width: int = 1200, height: int = 420) -> Path:
    bounds = panel_bounds(width)
    panels = []
    for i, key in enumerate(("front", "left", "back")):
        pw = bounds[i + 1] - bounds[i]
        scale = height * 0.68
        bottom = height * (0.16 + 0.68)
        cx = pw / 2.0
        mask = np.zeros((height, pw), dtype=np.uint8)
        center = (int(round(cx)), int(round(bottom - 0.5 * scale)))
        radius = int(round(0.5 * scale))
        cv2.circle(mask, center, radius, 255, -1)
        rgb = np.full((height, pw, 3), 255, dtype=np.uint8)
        base_color = {"front": (170, 70, 60), "left": (60, 150, 80), "back": (60, 90, 180)}[key]
        sel = mask > 0
        rgb[sel] = np.array(base_color, dtype=np.uint8)
        panels.append(rgb)
    path = base / "sphere-sheet.jpg"
    save_jpeg(path, compose_sheet(panels, width, height))
    return path


def make_simple_glb(verts: np.ndarray, faces: np.ndarray) -> bytes:
    pos = np.asarray(verts, dtype="<f4").reshape(-1, 3)
    idx = np.asarray(faces, dtype="<u4").reshape(-1)
    bin_chunk = pos.tobytes() + idx.tobytes()
    doc = {
        "asset": {"version": "2.0"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0}],
        "meshes": [{"primitives": [{
            "attributes": {"POSITION": 0},
            "indices": 1,
            "mode": 4,
        }]}],
        "buffers": [{"byteLength": len(bin_chunk)}],
        "bufferViews": [
            {"buffer": 0, "byteOffset": 0, "byteLength": pos.nbytes, "target": 34962},
            {"buffer": 0, "byteOffset": pos.nbytes, "byteLength": idx.nbytes, "target": 34963},
        ],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": int(len(pos)), "type": "VEC3",
             "min": pos.min(axis=0).tolist(), "max": pos.max(axis=0).tolist()},
            {"bufferView": 1, "componentType": 5125, "count": int(len(idx)), "type": "SCALAR"},
        ],
    }
    return mesh_io.pack_glb(doc, bin_chunk)


class ReconstructionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        TMP_ROOT.mkdir(parents=True, exist_ok=True)
        cls.tmpdir = Path(tempfile.mkdtemp(prefix="solverfollow-test-", dir=str(TMP_ROOT)))

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmpdir, ignore_errors=True)

    def setUp(self):
        self.case_dir = Path(tempfile.mkdtemp(prefix="case-", dir=str(self.tmpdir)))

    def _sheet(self, width=1280, height=480, **kw):
        return write_three_sheet(self.case_dir, width=width, height=height, **kw)

    def _cli(self, extra, env_extra=None):
        env = os.environ.copy()
        env["TMPDIR"] = str(self.case_dir)
        env["VMAKER_V5_HOME"] = str(self.case_dir / "home")
        if env_extra:
            env.update(env_extra)
        cmd = [sys.executable, str(ENGINE_DIR / "reconstruct.py")] + list(extra)
        return subprocess.run(cmd, capture_output=True, text=True, env=env,
                              cwd=str(REPO_ROOT), timeout=180)

    # ---- 1. sheet splitting / view validation ----

    def test_sheet_non_divisible_widths(self):
        for width, height in ((1280, 480), (2048, 640), (1001, 340)):
            sub = self.case_dir / f"w{width}"
            sub.mkdir()
            sheet = write_three_sheet(sub, width=width, height=height)
            views = load_views(args_ns(sheet=str(sheet)))
            bounds = panel_bounds(width)
            for i, key in enumerate(("front", "left", "back")):
                expect_w = bounds[i + 1] - bounds[i]
                self.assertEqual(views[key].shape, (height, expect_w))
                self.assertEqual(views[key].mask.shape, (height, expect_w))
                self.assertGreater(views[key].height, height * 0.6)
            self.assertGreater(views["front"].cx, 0)
            self.assertFalse(any("不匹配" in w or "偏差" in w for w in views.warnings))

    def test_sheet_duplicate_panel_with_unequal_panel_width(self):
        width, height = 1280, 480
        bounds = panel_bounds(width)
        shared = render_view("front", 426, height)
        sheet = np.full((height, width, 3), 255, dtype=np.uint8)
        sheet[:, bounds[0]:bounds[0] + 426] = shared
        sheet[:, bounds[1]:bounds[1] + 426] = shared
        back = render_view("back", bounds[3] - bounds[2], height)
        sheet[:, bounds[2]:bounds[3]] = back
        path = self.case_dir / "dup-sheet.jpg"
        save_jpeg(path, sheet)
        with self.assertRaises(ReconError) as ctx:
            load_views(args_ns(sheet=str(path)))
        self.assertIn("重复", ctx.exception.message)

    def test_duplicate_individual_views_rejected(self):
        paths = write_individual(self.case_dir)
        shutil.copyfile(paths["front"], paths["left"])
        with self.assertRaises(ReconError) as ctx:
            load_views(args_ns(front=str(paths["front"]), left=str(paths["left"]),
                              back=str(paths["back"])))
        self.assertIn("重复", ctx.exception.message)

    def test_single_or_mixed_views_rejected(self):
        paths = write_individual(self.case_dir)
        with self.assertRaises(ReconError) as ctx:
            load_views(args_ns(front=str(paths["front"])))
        self.assertIn("同时提供", ctx.exception.message)
        with self.assertRaises(ReconError) as ctx:
            load_views(args_ns())
        self.assertIn("缺少三视图输入", ctx.exception.message)
        sheet = self._sheet()
        with self.assertRaises(ReconError) as ctx:
            load_views(args_ns(sheet=str(sheet), front=str(paths["front"]),
                              left=str(paths["left"]), back=str(paths["back"])))
        self.assertIn("不能同时", ctx.exception.message)

    def test_edge_touching_rejected(self):
        width, height = 1280, 480
        sheet = write_three_sheet(
            self.case_dir, width=width, height=height,
            panel_overrides={0: lambda pw, h: render_view("front", pw, h, touch_left=True)},
        )
        with self.assertRaises(ReconError) as ctx:
            load_views(args_ns(sheet=str(sheet)))
        self.assertIn("贴边", ctx.exception.message)
        edge_path = self.case_dir / "edge.jpg"
        save_jpeg(edge_path, render_view("front", 320, 360, touch_left=True))
        paths = write_individual(self.case_dir, prefix="e")
        with self.assertRaises(ReconError) as ctx:
            load_views(args_ns(front=str(edge_path), left=str(paths["left"]),
                              back=str(paths["back"])))
        self.assertIn("贴边", ctx.exception.message)

    def test_misaligned_and_mismatched_views_rejected(self):
        width, height = 1280, 480
        shift = int(round(height * 0.68 * 0.14))
        sheet = write_three_sheet(
            self.case_dir, width=width, height=height,
            panel_overrides={1: lambda pw, h: render_view("left", pw, h, dy=shift)},
            name="shifted.jpg",
        )
        with self.assertRaises(ReconError) as ctx:
            load_views(args_ns(sheet=str(sheet)))
        self.assertIn("底部未对齐", ctx.exception.message)

        sheet_h = write_three_sheet(
            self.case_dir, width=width, height=height,
            panel_overrides={1: lambda pw, h: render_view("left", pw, h, fill=0.44)},
            name="scale.jpg",
        )
        with self.assertRaises(ReconError) as ctx:
            load_views(args_ns(sheet=str(sheet_h)))
        self.assertIn("高度差异过大", ctx.exception.message)

        # front and back must be mirror-consistent; a foreign back panel breaks it.
        sheet_o = write_three_sheet(
            self.case_dir, width=width, height=height,
            panel_overrides={2: lambda pw, h: render_rect(pw, h)},
            name="order.jpg",
        )
        with self.assertRaises(ReconError) as ctx:
            load_views(args_ns(sheet=str(sheet_o)))
        self.assertIn("不匹配", ctx.exception.message)

    def test_cli_error_is_single_safe_json(self):
        paths = write_individual(self.case_dir)
        proc = self._cli(["--engine", "visual-hull", "--output",
                          str(self.case_dir / "o.glb"), "--front", str(paths["front"])])
        self.assertEqual(proc.returncode, 1)
        payload = json.loads(proc.stdout)
        self.assertIn("error", payload)
        self.assertNotIn(str(self.case_dir), proc.stdout)

    # ---- 2. orientation / actual mesh reprojection / visual hull ----

    def test_view_direction_convention(self):
        sheet = self._sheet()
        views = load_views(args_ns(sheet=str(sheet)))
        x = np.array([0.25]); y = np.array([0.6]); z = np.array([-0.15])
        fp = views["front"].project(x, y, z)
        lp = views["left"].project(x, y, z)
        bp = views["back"].project(x, y, z)
        self.assertAlmostEqual(fp[0][0], views["front"].cx + 0.25 * views["front"].height)
        self.assertAlmostEqual(lp[0][0], views["left"].cx - 0.15 * views["left"].height)
        self.assertAlmostEqual(bp[0][0], views["back"].cx - 0.25 * views["back"].height)
        for v, p in ((views["front"], fp), (views["left"], lp), (views["back"], bp)):
            self.assertAlmostEqual(p[1][0], v.bottom - 0.6 * v.height)

    def test_canonicalize_recovers_rotation_and_actual_mesh_iou(self):
        sheet = self._sheet()
        views = load_views(args_ns(sheet=str(sheet)))
        verts, faces = build_heightfield_mesh()
        can0 = external.canonicalize_mesh(views, verts, faces, 1.0)
        self.assertFalse(can0["rotation_applied"])
        self.assertGreater(min(can0["iou"].values()), 0.93)
        self.assertNotIn("已自动校正模型朝向以匹配正面/左侧/背面视图。", can0["warnings"])

        # rotate 90 deg about Y, scale and translate: solver must recover canonical frame.
        rot = np.array([[0.0, 0.0, 1.0], [0.0, 1.0, 0.0], [-1.0, 0.0, 0.0]])
        moved = (verts @ rot.T) * 0.37 + np.array([2.0, -5.0, 1.0])
        can = external.canonicalize_mesh(views, moved, faces, 2.5)
        self.assertTrue(can["rotation_applied"])
        self.assertTrue(np.allclose(can["rotation"], rot.T, atol=1e-9))
        self.assertIn("已自动校正模型朝向以匹配正面/左侧/背面视图。", can["warnings"])
        self.assertGreater(min(can["iou"].values()), 0.9)
        vmin = can["verts"].min(axis=0)
        vmax = can["verts"].max(axis=0)
        self.assertAlmostEqual(float(vmin[1]), 0.0, places=5)
        self.assertAlmostEqual(float(vmax[1] - vmin[1]), 2.5, places=5)
        self.assertAlmostEqual(float(0.5 * (vmin[0] + vmax[0])), 0.0, places=5)
        self.assertAlmostEqual(float(0.5 * (vmin[2] + vmax[2])), 0.0, places=5)
        self.assertGreater(float(np.linalg.det(can["matrix"][:3, :3])), 0.0)
        mapped = moved @ can["matrix"][:3, :3].T + can["matrix"][:3, 3]
        mapped_min = mapped.min(axis=0)
        mapped_max = mapped.max(axis=0)
        for axis in range(3):
            self.assertAlmostEqual(float(mapped_min[axis]), float(vmin[axis]), places=4)
            self.assertAlmostEqual(float(mapped_max[axis]), float(vmax[axis]), places=4)

        # wrong orientation must score visibly lower than the recovered frame.
        wrong = can["verts"] @ rot.T
        wrong_norm = wrong / 2.5
        wrong_norm[:, 1] -= wrong_norm[:, 1].min()
        iou_wrong = mesh_silhouette_iou(views, wrong_norm, can["faces"])
        self.assertLess(sum(iou_wrong.values()) / 3.0,
                        sum(can["iou"].values()) / 3.0 - 0.08)

    def test_visual_hull_cli_three_tiers_actual_mesh_reprojection(self):
        sheet = self._sheet(width=1280, height=480)
        views = load_views(args_ns(sheet=str(sheet)))
        height_m = 1.5
        seen_triangles = []
        for detail in ("low", "medium", "high", "ultra"):
            out = self.case_dir / f"vh-{detail}.glb"
            proc = self._cli(["--engine", "visual-hull", "--detail", detail,
                              "--height-m", str(height_m), "--output", str(out),
                              "--sheet", str(sheet)])
            self.assertEqual(proc.returncode, 0, proc.stderr)
            lines = [line for line in proc.stdout.splitlines() if line.strip()]
            self.assertEqual(len(lines), 1, proc.stdout)
            res = json.loads(lines[0])
            self.assertEqual(set(res.keys()), {"engine", "triangles", "iou", "warnings"})
            self.assertEqual(res["engine"], "visual-hull")
            self.assertNotIn("src", res)
            self.assertIsInstance(res["triangles"], int)
            self.assertGreater(res["triangles"], 0)
            seen_triangles.append(res["triangles"])
            self.assertEqual(set(res["iou"].keys()), {"front", "left", "back"})
            for warn in (WARN_STATIC, WARN_THREE_VIEW, WARN_VISUAL_HULL):
                self.assertIn(warn, res["warnings"])

            data = out.read_bytes()
            mesh_io.check_glb_compatible(data)
            _doc, _bin, verts, faces = mesh_io.extract_world_mesh(data)
            self.assertEqual(len(faces), res["triangles"])
            vmin, vmax = verts.min(axis=0), verts.max(axis=0)
            self.assertAlmostEqual(float(vmax[1] - vmin[1]), height_m, places=3)
            self.assertAlmostEqual(float(vmin[1]), 0.0, places=3)
            self.assertAlmostEqual(float(0.5 * (vmin[0] + vmax[0])), 0.0, places=3)
            self.assertAlmostEqual(float(0.5 * (vmin[2] + vmax[2])), 0.0, places=3)
            recomputed = mesh_silhouette_iou(views, verts / height_m, faces)
            for key in ("front", "left", "back"):
                self.assertAlmostEqual(recomputed[key], res["iou"][key], delta=0.01)
                self.assertGreater(res["iou"][key], 0.80, (detail, res["iou"]))
                self.assertLessEqual(res["iou"][key], 1.0)
            # direction sensitivity on exported mesh: swapping X/Z breaks front/left.
            swapped = (verts / height_m)[:, [2, 1, 0]]
            iou_swapped = mesh_silhouette_iou(views, swapped, faces)
            self.assertLess(sum(iou_swapped.values()) / 3.0,
                            sum(res["iou"].values()) / 3.0 - 0.05)
        self.assertEqual(len(seen_triangles), 4)

    def test_visual_hull_cli_non_divisible_1280_and_2048(self):
        for width, height in ((1280, 480), (2048, 640)):
            sub = self.case_dir / f"cli{width}"
            sub.mkdir()
            sheet = write_three_sheet(sub, width=width, height=height)
            out = sub / "out.glb"
            proc = self._cli(["--engine", "visual-hull", "--detail", "low",
                              "--height-m", "1", "--output", str(out), "--sheet", str(sheet)])
            self.assertEqual(proc.returncode, 0, proc.stderr)
            lines = [line for line in proc.stdout.splitlines() if line.strip()]
            self.assertEqual(len(lines), 1, proc.stdout)
            res = json.loads(lines[0])
            self.assertGreater(res["triangles"], 0)
            self.assertGreater(min(res["iou"].values()), 0.80)

    def test_status_cli_stdout_only_json(self):
        proc = self._cli(["--status"])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        lines = [line for line in proc.stdout.splitlines() if line.strip()]
        self.assertEqual(len(lines), 1, proc.stdout)
        payload = json.loads(lines[0])
        self.assertEqual(set(payload["engines"].keys()),
                         {"pixal3d-mv", "hunyuan3d-2mv", "visual-hull"})
        for key, entry in payload["engines"].items():
            self.assertIsInstance(entry.get("available"), bool, key)
            if not entry["available"]:
                self.assertIsInstance(entry.get("reason"), str)

    # ---- 3. decimation / preserve geometry / Pixal ----

    def test_decimate_picks_finest_fitting_tier(self):
        n = 100
        gx, gy = np.meshgrid(np.linspace(0, 1, n + 1), np.linspace(0, 1, n + 1))
        verts = np.stack([gx.ravel(), gy.ravel(),
                          0.1 * np.sin(gx.ravel() * 3.0) * np.cos(gy.ravel() * 2.0)], axis=1)
        stride = n + 1
        ii = np.arange(n)[:, None]
        jj = np.arange(n)[None, :]
        a = (ii * stride + jj).ravel()
        b = a + 1
        c = a + stride
        d = c + 1
        faces = np.stack([np.stack([a, c, b], axis=-1),
                          np.stack([b, c, d], axis=-1)], axis=0).reshape(-1, 3)
        coarse_v, coarse_f, coarse_flag = external.decimate_vertex_cluster(verts, faces, 1200)
        fine_v, fine_f, fine_flag = external.decimate_vertex_cluster(verts, faces, 3000)
        self.assertTrue(coarse_flag and fine_flag)
        self.assertLessEqual(len(coarse_f), 1200)
        self.assertLessEqual(len(fine_f), 3000)
        self.assertGreater(len(fine_f), len(coarse_f) + 300)
        self.assertGreater(len(fine_v), len(coarse_v))
        same_v, same_f, same_flag = external.decimate_vertex_cluster(verts, faces, 10 ** 6)
        self.assertFalse(same_flag)
        self.assertEqual(len(same_f), len(faces))
        with self.assertRaises(ReconError):
            external.decimate_vertex_cluster(verts, faces, 1)

    def test_decimation_refits_height_ground_and_iou_uses_exported_mesh(self):
        sheet = self._sheet()
        views = load_views(args_ns(sheet=str(sheet)))
        dense_h = np.kron(make_heights(), np.ones((4, 3)))
        verts, faces = build_heightfield_mesh(dense_h)
        self.assertGreater(len(faces), 5000)
        with mock.patch.object(external, "MAX_SOLVER_TRIANGLES", 3000):
            can = external.canonicalize_mesh(views, verts, faces, 1.25)
            preserved = external.canonicalize_mesh(views, verts, faces, 1.25,
                                                   preserve_geometry=True)
        self.assertTrue(can["decimated"])
        self.assertLessEqual(len(can["faces"]), 3000)
        self.assertGreater(len(can["faces"]), 0)
        self.assertTrue(any("简化" in w for w in can["warnings"]))
        vmin, vmax = can["verts"].min(axis=0), can["verts"].max(axis=0)
        self.assertAlmostEqual(float(vmax[1] - vmin[1]), 1.25, places=6)
        self.assertAlmostEqual(float(vmin[1]), 0.0, places=6)
        self.assertAlmostEqual(float(0.5 * (vmin[0] + vmax[0])), 0.0, places=6)
        self.assertAlmostEqual(float(0.5 * (vmin[2] + vmax[2])), 0.0, places=6)
        recomputed = mesh_silhouette_iou(views, can["verts"] / 1.25, can["faces"])
        for key in ("front", "left", "back"):
            self.assertAlmostEqual(recomputed[key], can["iou"][key], delta=0.01)
        linear = can["matrix"][:3, :3]
        gram = linear.T @ linear
        self.assertTrue(np.allclose(gram, np.eye(3) * gram[0, 0], atol=1e-6))
        self.assertGreater(float(np.linalg.det(linear)), 0.0)
        self.assertFalse(preserved["decimated"])
        self.assertEqual(len(preserved["faces"]), len(faces))
        self.assertFalse(any("简化" in w for w in preserved["warnings"]))

    def test_pixal_preserves_million_face_geometry(self):
        verts, faces = build_uv_sphere(760, 700)
        self.assertGreater(len(faces), 1_000_000)
        sheet = make_sphere_views(self.case_dir)
        views = load_views(args_ns(sheet=str(sheet)))
        can = external.canonicalize_mesh(views, verts, faces, 1.0, preserve_geometry=True)
        self.assertFalse(can["decimated"])
        self.assertGreater(len(can["faces"]), 1_000_000)
        self.assertFalse(any("简化" in w for w in can["warnings"]))
        self.assertGreater(min(can["iou"].values()), 0.9)
        self.assertGreater(len(can["faces"]), 900_000)

    def test_pixal_runner_passes_preserve_geometry_and_reports_actual_mesh(self):
        sheet = self._sheet()
        views = load_views(args_ns(sheet=str(sheet)))
        verts, faces = build_heightfield_mesh()
        glb_bytes = make_simple_glb(verts, faces)
        captured = {}

        def fake_reconstruct(rgba, detail, out_path):
            self.assertEqual(set(rgba.keys()), {"front", "left", "back"})
            Path(out_path).write_bytes(glb_bytes)

        fake_pixal = types.SimpleNamespace(reconstruct=fake_reconstruct)
        orig = external.canonicalize_mesh

        def spy(*args, **kwargs):
            captured.update(kwargs)
            return orig(*args, **kwargs)

        out = self.case_dir / "pixal.glb"
        with mock.patch.object(engines, "pixal_status", return_value={"available": True}), \
                mock.patch.object(engines, "_import_pixal", return_value=fake_pixal), \
                mock.patch.object(external, "canonicalize_mesh", side_effect=spy):
            result = engines.run_pixal(views, "low", 1.0, str(out))
        self.assertTrue(captured.get("preserve_geometry"))
        self.assertEqual(result["engine"], "pixal3d-mv")
        self.assertEqual(result["triangles"], len(faces))
        self.assertFalse(any("简化" in w for w in result["warnings"]))
        self.assertTrue(any("PBR" in w for w in result["warnings"]))
        self.assertTrue(out.is_file())
        _doc, _bin, out_verts, out_faces = mesh_io.extract_world_mesh(out.read_bytes())
        self.assertEqual(len(out_faces), len(faces))
        self.assertAlmostEqual(float(out_verts.max(axis=0)[1] - out_verts.min(axis=0)[1]),
                               1.0, places=4)
        recomputed = mesh_silhouette_iou(views, out_verts, out_faces)
        for key in ("front", "left", "back"):
            self.assertAlmostEqual(recomputed[key], result["iou"][key], delta=0.02)

    # ---- 4. Hunyuan file layout and stdout protocol (no GPU inference) ----

    def _hunyuan_root(self, name, config_name="config.yaml", weights_name="model.fp16.safetensors",
                      weight_size=None, config_text="model: dit\n"):
        root = self.case_dir / name
        sub = root / engines.HUNYUAN_SUBDIR
        sub.mkdir(parents=True)
        if config_name:
            (sub / config_name).write_text(config_text, encoding="utf-8")
        if weights_name:
            size = engines.HUNYUAN_MIN_WEIGHT_BYTES if weight_size is None else weight_size
            with open(sub / weights_name, "wb") as handle:
                handle.truncate(size)
        return root

    def test_hunyuan_file_checks(self):
        env_key = "VMAKER_V5_HY3D_MODEL"
        valid = self._hunyuan_root("hy-ok")
        with mock.patch.dict(os.environ, {env_key: str(valid)}):
            self.assertEqual(engines._check_hunyuan_files(), str(valid))

        wrong_config = self._hunyuan_root("hy-json", config_name="config.json",
                                          config_text="{}\n")
        with mock.patch.dict(os.environ, {env_key: str(wrong_config)}):
            with self.assertRaises(ReconError) as ctx:
                engines._check_hunyuan_files()
            self.assertIn("config.yaml", ctx.exception.message)

        wrong_weight = self._hunyuan_root("hy-bin", weights_name="model.safetensors")
        (wrong_weight / engines.HUNYUAN_SUBDIR / "pytorch_model.bin").write_bytes(b"x")
        with mock.patch.dict(os.environ, {env_key: str(wrong_weight)}):
            with self.assertRaises(ReconError) as ctx:
                engines._check_hunyuan_files()
            self.assertIn("model.fp16.safetensors", ctx.exception.message)

        tiny = self._hunyuan_root("hy-tiny", weight_size=1024)
        with mock.patch.dict(os.environ, {env_key: str(tiny)}):
            with self.assertRaises(ReconError) as ctx:
                engines._check_hunyuan_files()
            self.assertIn("不完整", ctx.exception.message)

        empty_cfg = self._hunyuan_root("hy-emptycfg", config_text="")
        with mock.patch.dict(os.environ, {env_key: str(empty_cfg)}):
            with self.assertRaises(ReconError):
                engines._check_hunyuan_files()

        no_sub = self.case_dir / "hy-nosub"
        no_sub.mkdir()
        with mock.patch.dict(os.environ, {env_key: str(no_sub)}):
            with self.assertRaises(ReconError):
                engines._check_hunyuan_files()

        with mock.patch.dict(os.environ, {env_key: ""}):
            with self.assertRaises(ReconError) as ctx:
                engines._check_hunyuan_files()
            self.assertIn("VMAKER_V5_HY3D_MODEL", ctx.exception.message)

    def test_hunyuan_status_never_runs_inference(self):
        valid = self._hunyuan_root("hy-status")
        with mock.patch.dict(os.environ, {"VMAKER_V5_HY3D_MODEL": str(valid)}), \
                mock.patch.object(engines, "_module_present", return_value=True), \
                mock.patch.object(engines, "_gpu_device_present", return_value=True):
            self.assertEqual(engines.hunyuan_status(), {"available": True})
        bad = self._hunyuan_root("hy-status-bad", config_name="config.json")
        with mock.patch.dict(os.environ, {"VMAKER_V5_HY3D_MODEL": str(bad)}), \
                mock.patch.object(engines, "_module_present", return_value=True), \
                mock.patch.object(engines, "_gpu_device_present", return_value=True):
            status = engines.hunyuan_status()
            self.assertFalse(status["available"])
            self.assertIn("config.yaml", status["reason"])

    def test_hunyuan_cli_sdk_stdout_goes_to_stderr_and_safe_weights_used(self):
        fake_dir = self.case_dir / "fake-mods"
        pkg = fake_dir / "hy3dgen"
        pkg.mkdir(parents=True)
        (fake_dir / "torch.py").write_text(
            "class cuda:\n"
            "    @staticmethod\n"
            "    def is_available(): return True\n"
            "def manual_seed(seed): return {'seed': seed}\n",
            encoding="utf-8",
        )
        (pkg / "__init__.py").write_text("", encoding="utf-8")
        (pkg / "shapegen.py").write_text(
            "import json, os\n"
            "import numpy as np\n"
            "print('FAKE_SDK_IMPORT_STDOUT', flush=True)\n"
            "class _Mesh:\n"
            "    def __init__(self):\n"
            "        self.vertices = np.array([[0,0,0],[1,0,0],[1,0,1],[0,0,1],"
            "[0,1,0],[1,1,0],[1,1,1],[0,1,1]], dtype=np.float64)\n"
            "        self.faces = np.array([[4,5,6],[4,6,7],[0,1,5],[0,5,4],"
            "[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]], dtype=np.int64)\n"
            "class Hunyuan3DDiTFlowMatchingPipeline:\n"
            "    @classmethod\n"
            "    def from_pretrained(cls, root, **kwargs):\n"
            "        print('FAKE_SDK_LOAD_STDOUT', flush=True)\n"
            "        rec = {'root': str(root), 'kwargs': kwargs}\n"
            "        with open(os.environ['FAKE_HY3D_KWARGS'], 'w') as f:\n"
            "            json.dump(rec, f)\n"
            "        return cls()\n"
            "    def __call__(self, **kwargs):\n"
            "        print('FAKE_SDK_INFER_STDOUT', flush=True)\n"
            "        with open(os.environ['FAKE_HY3D_KWARGS'], 'r') as f:\n"
            "            rec = json.load(f)\n"
            "        call = {k: v for k, v in kwargs.items() if k != 'image'}\n"
            "        call['image_keys'] = sorted(kwargs['image'].keys())\n"
            "        rec['call'] = call\n"
            "        with open(os.environ['FAKE_HY3D_KWARGS'], 'w') as f:\n"
            "            json.dump(rec, f)\n"
            "        return [_Mesh()]\n",
            encoding="utf-8",
        )
        root = self._hunyuan_root("hy-cli")
        sheet = self._sheet()
        out = self.case_dir / "hy.glb"
        kwfile = self.case_dir / "kwargs.json"
        env_extra = {
            "PYTHONPATH": str(fake_dir),
            "VMAKER_V5_HY3D_MODEL": str(root),
            "FAKE_HY3D_KWARGS": str(kwfile),
        }
        proc = self._cli(["--engine", "hunyuan3d-2mv", "--detail", "low",
                          "--height-m", "1", "--output", str(out), "--sheet", str(sheet)],
                         env_extra=env_extra)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        lines = [line for line in proc.stdout.splitlines() if line.strip()]
        self.assertEqual(len(lines), 1, proc.stdout)
        self.assertNotIn("FAKE_SDK", proc.stdout)
        self.assertIn("FAKE_SDK_IMPORT_STDOUT", proc.stderr)
        self.assertIn("FAKE_SDK_INFER_STDOUT", proc.stderr)
        res = json.loads(lines[0])
        self.assertEqual(set(res.keys()), {"engine", "triangles", "iou", "warnings"})
        self.assertEqual(res["engine"], "hunyuan3d-2mv")
        self.assertGreater(res["triangles"], 0)
        self.assertTrue(out.is_file())
        recorded = json.loads(kwfile.read_text(encoding="utf-8"))
        self.assertEqual(recorded["root"], str(root))
        load_kwargs = recorded["kwargs"]
        self.assertEqual(load_kwargs["subfolder"], engines.HUNYUAN_SUBDIR)
        self.assertEqual(load_kwargs["variant"], "fp16")
        self.assertIs(load_kwargs["use_safetensors"], True)
        call = recorded["call"]
        self.assertEqual(call["image_keys"], ["back", "front", "left"])
        self.assertEqual(call["output_type"], "trimesh")
        self.assertEqual(call["num_inference_steps"], 30)
        self.assertEqual(call["octree_resolution"], 256)

    def test_hunyuan_cli_rejects_wrong_layout_before_inference(self):
        root = self._hunyuan_root("hy-bad-cli", config_name="config.json")
        sheet = self._sheet()
        out = self.case_dir / "bad.glb"
        proc = self._cli(["--engine", "hunyuan3d-2mv", "--detail", "low",
                          "--height-m", "1", "--output", str(out), "--sheet", str(sheet)],
                         env_extra={"VMAKER_V5_HY3D_MODEL": str(root)})
        self.assertEqual(proc.returncode, 1)
        payload = json.loads(proc.stdout)
        self.assertIn("config.yaml", payload["error"])
        self.assertFalse(out.exists())


if __name__ == "__main__":
    unittest.main()
