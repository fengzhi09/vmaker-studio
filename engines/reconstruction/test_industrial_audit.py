"""Synthetic tests for read-only industrial audit measurements."""
from __future__ import annotations

import contextlib
import io
import json
import math
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import cv2
import numpy as np

ENGINE_DIR = Path(__file__).resolve().parent
REPO_ROOT = ENGINE_DIR.parents[1]
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import industrial_audit  # noqa: E402
import mesh_io  # noqa: E402
from test_design_sheet import structure_gallery  # noqa: E402
from views import load_views  # noqa: E402


def make_glb(meshes, nodes, root_children, extras=None):
    """meshes: list of (verts, faces); nodes: list of node dicts."""
    bin_parts = []
    views = []
    accessors = []
    offset = 0
    for verts, faces in meshes:
        pos = np.asarray(verts, dtype="<f4").reshape(-1, 3)
        idx = np.asarray(faces, dtype="<u4").reshape(-1)
        pos_bytes = pos.tobytes()
        idx_bytes = idx.tobytes()
        views.append({"buffer": 0, "byteOffset": offset, "byteLength": len(pos_bytes), "target": 34962})
        accessors.append({
            "bufferView": len(views) - 1,
            "componentType": 5126,
            "count": int(len(pos)),
            "type": "VEC3",
            "min": pos.min(axis=0).tolist(),
            "max": pos.max(axis=0).tolist(),
        })
        bin_parts.append(pos_bytes)
        offset += len(pos_bytes)
        views.append({"buffer": 0, "byteOffset": offset, "byteLength": len(idx_bytes), "target": 34963})
        accessors.append({
            "bufferView": len(views) - 1,
            "componentType": 5125,
            "count": int(len(idx)),
            "type": "SCALAR",
        })
        bin_parts.append(idx_bytes)
        offset += len(idx_bytes)
    glb_nodes = []
    for node in nodes:
        glb_nodes.append(dict(node))
    glb_nodes.append({"name": "SceneRoot", "children": list(root_children)})
    root_idx = len(glb_nodes) - 1
    doc = {
        "asset": {"version": "2.0"},
        "scene": 0,
        "scenes": [{"nodes": [root_idx]}],
        "nodes": glb_nodes,
        "meshes": [
            {"primitives": [{"attributes": {"POSITION": 2 * i}, "indices": 2 * i + 1, "mode": 4}]}
            for i in range(len(meshes))
        ],
        "accessors": accessors,
        "bufferViews": views,
        "buffers": [{"byteLength": offset}],
    }
    if extras is not None:
        doc["extras"] = extras
    return mesh_io.pack_glb(doc, b"".join(bin_parts), update_byte_length=True)


def box_mesh(x0, x1, y0, y1, z0, z1):
    verts = np.array([
        [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
        [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
    ], dtype=np.float32)
    faces = np.array([
        [0, 1, 2], [0, 2, 3],
        [4, 6, 5], [4, 7, 6],
        [0, 4, 5], [0, 5, 1],
        [1, 5, 6], [1, 6, 2],
        [2, 6, 7], [2, 7, 3],
        [3, 7, 4], [3, 4, 0],
    ], dtype=np.int64)
    return verts, faces


def save_sheet(path: Path) -> Path:
    rgb = structure_gallery(2048, 1331)
    ok, buf = cv2.imencode(".jpg", cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 96])
    if not ok:
        raise RuntimeError("jpg encode failed")
    path.write_bytes(buf.tobytes())
    return path


class IndustrialAuditTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp_root = REPO_ROOT / "tmp"
        tmp_root.mkdir(parents=True, exist_ok=True)
        cls.tmpdir = Path(tempfile.mkdtemp(prefix="industrial-audit-test-", dir=str(tmp_root)))
        cls.sheet = save_sheet(cls.tmpdir / "sheet.jpg")
        loaded = load_views(
            SimpleNamespace(sheet=str(cls.sheet), front=None, left=None, back=None),
            require_structure=True,
        )
        cls.expected_pixels = int(np.count_nonzero(loaded["front"].mask))

    @classmethod
    def tearDownClass(cls):
        for item in cls.tmpdir.glob("*"):
            try:
                item.unlink()
            except OSError:
                pass
        try:
            cls.tmpdir.rmdir()
        except OSError:
            pass

    def write_model(self, name: str, data: bytes) -> Path:
        path = self.tmpdir / name
        path.write_bytes(data)
        return path

    def test_static_audit_and_cli_contract(self):
        verts, faces = box_mesh(-0.2, 0.2, -0.1, 0.3, -0.15, 0.15)
        glb = make_glb([(verts, faces)], [{"name": "static_box", "mesh": 0}], [0])
        model = self.write_model("static.glb", glb)
        result = industrial_audit.run_audit(str(self.sheet), str(model))
        self.assertEqual(
            set(result.keys()),
            {"subjectPixels", "validTriangles", "degenerateTriangles", "sizeM", "iou", "rotors", "warnings"},
        )
        self.assertEqual(result["subjectPixels"], self.expected_pixels)
        self.assertEqual(result["validTriangles"], 12)
        self.assertEqual(result["degenerateTriangles"], 0)
        for got, want in zip(result["sizeM"], (0.4, 0.4, 0.3)):
            self.assertAlmostEqual(got, want, delta=1e-4)
        self.assertEqual(set(result["iou"].keys()), {"front", "left", "back"})
        for value in result["iou"].values():
            self.assertGreaterEqual(value, 0.0)
            self.assertLessEqual(value, 1.0)
        self.assertEqual(result["rotors"], [])
        self.assertTrue(any("30格" in w for w in result["warnings"]))
        self.assertTrue(any("不代表制造合格" in w for w in result["warnings"]))
        self.assertLessEqual(len(result["warnings"]), 64)
        self.assertTrue(all(len(w) <= 500 and w.strip() for w in result["warnings"]))

        proc = subprocess.run(
            [sys.executable, str(ENGINE_DIR / "industrial_audit.py"),
             "--sheet", str(self.sheet), "--model", str(model)],
            capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        cli = json.loads(proc.stdout)
        self.assertEqual(cli, result)

    def test_degenerate_and_unused_vertices_ignored(self):
        base_verts, base_faces = box_mesh(-0.2, 0.2, -0.1, 0.3, -0.15, 0.15)
        extra = np.array([
            [10.0, 10.0, 10.0],
            [0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0],
            [2.0, 0.0, 0.0],
        ], dtype=np.float32)
        verts = np.vstack([base_verts, extra])
        deg_faces = np.array([
            [0, 0, 1],
            [9, 10, 11],
            [0, 1, 1],
        ], dtype=np.int64)
        faces = np.vstack([base_faces, deg_faces])
        glb = make_glb(
            [(verts, faces)],
            [{"name": "degenerate_box", "mesh": 0}],
            [0],
            extras={"validTriangles": 999, "degenerateTriangles": 0, "sizeM": [9, 9, 9]},
        )
        model = self.write_model("degenerate.glb", glb)
        result = industrial_audit.run_audit(str(self.sheet), str(model))
        self.assertEqual(result["validTriangles"], 12)
        self.assertEqual(result["degenerateTriangles"], 3)
        for got, want in zip(result["sizeM"], (0.4, 0.4, 0.3)):
            self.assertAlmostEqual(got, want, delta=1e-4)
        self.assertEqual(result["rotors"], [])

    def test_rotors_vertical_horizontal_and_array_subtree(self):
        static_verts, static_faces = box_mesh(-0.3, 0.3, 0.0, 0.1, -0.2, 0.2)
        child1_verts, child1_faces = box_mesh(-0.04, 0.04, -0.20, -0.05, -0.04, 0.04)
        child2_verts, child2_faces = box_mesh(-0.02, 0.02, -0.15, 0.10, -0.02, 0.02)
        # Local box maps to world y in [0.25, 0.55] after local +Y -> world +X.
        horiz_verts, horiz_faces = box_mesh(-0.30, 0.0, -0.05, 0.05, -0.01, 0.01)
        half = 0.7071067811865476
        meshes = [
            (static_verts, static_faces),
            (child1_verts, child1_faces),
            (child2_verts, child2_faces),
            (horiz_verts, horiz_faces),
        ]
        nodes = [
            {"name": "static_floor", "mesh": 0},
            {
                "name": "竖直刷__role_rotor",
                "translation": [0.0, 0.25, 0.0],
                "children": [2, 3],
            },
            {"name": "array_part_a", "mesh": 1},
            {"name": "array_part_b", "mesh": 2, "translation": [0.1, 0.0, 0.0]},
            {
                "name": "水平杆__role_rotor",
                "mesh": 3,
                "translation": [0.0, 0.25, 0.0],
                "rotation": [0.0, 0.0, -half, half],
            },
        ]
        glb = make_glb(meshes, nodes, [0, 1, 4])
        model = self.write_model("rotors.glb", glb)
        result = industrial_audit.run_audit(str(self.sheet), str(model))
        self.assertEqual(len(result["rotors"]), 2)
        vertical, horizontal = result["rotors"]
        self.assertEqual(vertical["name"], "竖直刷")
        self.assertEqual(horizontal["name"], "水平杆")
        for got, want in zip(vertical["axis"], (0.0, 1.0, 0.0)):
            self.assertAlmostEqual(got, want, delta=1e-6)
        for got, want in zip(horizontal["axis"], (1.0, 0.0, 0.0)):
            self.assertAlmostEqual(got, want, delta=1e-6)
        self.assertAlmostEqual(vertical["minGapMm"], 50.0, delta=0.05)
        self.assertAlmostEqual(vertical["maxGapMm"], 50.0, delta=0.05)
        expected_horizontal_min = (
            0.25
            - 0.30 * math.cos(math.radians(2))
            - 0.01 * math.sin(math.radians(2))
        ) * 1000.0
        self.assertAlmostEqual(horizontal["minGapMm"], expected_horizontal_min, places=3)
        self.assertAlmostEqual(horizontal["maxGapMm"], 250.0, places=4)
        self.assertTrue(any("整机最低平面" in w and "不推断转向" in w for w in result["warnings"]))

    def test_rotor_gap_uses_whole_model_floor_below_chassis(self):
        shell_verts, shell_faces = box_mesh(-0.2, 0.2, 0.1, 0.4, -0.2, 0.2)
        wheel_verts, wheel_faces = box_mesh(-0.05, 0.05, 0.0, 0.1, -0.05, 0.05)
        brush_verts, brush_faces = box_mesh(-0.02, 0.02, 0.2, 0.3, -0.02, 0.02)
        glb = make_glb(
            [
                (shell_verts, shell_faces),
                (wheel_verts, wheel_faces),
                (brush_verts, brush_faces),
            ],
            [
                {"name": "chassis", "mesh": 0},
                {"name": "轮子__role_rotor", "mesh": 1},
                {"name": "刷丝__role_rotor", "mesh": 2},
            ],
            [0, 1, 2],
        )
        model = self.write_model("lower-wheel.glb", glb)
        result = industrial_audit.run_audit(str(self.sheet), str(model))
        by_name = {rotor["name"]: rotor for rotor in result["rotors"]}
        self.assertEqual(set(by_name), {"轮子", "刷丝"})
        self.assertAlmostEqual(by_name["轮子"]["minGapMm"], 0.0, places=3)
        self.assertAlmostEqual(by_name["轮子"]["maxGapMm"], 0.0, places=3)
        self.assertAlmostEqual(by_name["刷丝"]["minGapMm"], 200.0, places=3)
        self.assertAlmostEqual(by_name["刷丝"]["maxGapMm"], 200.0, places=3)

    def test_invalid_rotor_axis_warns_and_skips(self):
        static_verts, static_faces = box_mesh(-0.2, 0.2, 0.0, 0.1, -0.2, 0.2)
        rotor_verts, rotor_faces = box_mesh(-0.02, 0.02, 0.1, 0.3, -0.02, 0.02)
        glb = make_glb(
            [(static_verts, static_faces), (rotor_verts, rotor_faces)],
            [
                {"name": "base", "mesh": 0},
                {"name": "坏轴__role_rotor", "mesh": 1, "scale": [1.0, 0.0, 1.0]},
            ],
            [0, 1],
        )
        model = self.write_model("bad-axis.glb", glb)
        result = industrial_audit.run_audit(str(self.sheet), str(model))
        self.assertEqual(result["rotors"], [])
        self.assertTrue(any("旋转轴无效" in w and "未评估" in w for w in result["warnings"]))

    def test_failure_output_is_safe_json(self):
        missing = self.tmpdir / "missing-model.glb"
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = industrial_audit.main(["--sheet", str(self.sheet), "--model", str(missing)])
        self.assertNotEqual(code, 0)
        payload = json.loads(out.getvalue())
        self.assertEqual(set(payload.keys()), {"error"})
        self.assertTrue(payload["error"].strip())
        self.assertNotIn(str(self.tmpdir), payload["error"])
        self.assertNotIn("Traceback", payload["error"])

        bad = self.write_model("bad.glb", b"not a glb")
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = industrial_audit.main(["--sheet", str(self.sheet), "--model", str(bad)])
        self.assertNotEqual(code, 0)
        payload = json.loads(out.getvalue())
        self.assertEqual(set(payload.keys()), {"error"})
        self.assertNotIn(str(bad), payload["error"])


if __name__ == "__main__":
    unittest.main()
