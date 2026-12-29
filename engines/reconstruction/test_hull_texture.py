"""Offline texture-projection tests for build_textured_glb (synthetic fixtures only).

Tests decode the real GLB bytes, read POSITION/NORMAL/TEXCOORD_0 and the embedded
PNG atlas, then sample the atlas in UV space to verify observed panels, hidden
or unobserved face fallback, depth occlusion, thin geometry, neighbour-consistent
view selection, foreground edge dilation and deterministic PBR output.
"""
from __future__ import annotations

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

import mesh_io  # noqa: E402
from texture_projection import PANEL_COUNT  # noqa: E402
from views import View, Views  # noqa: E402

TMP_ROOT = REPO_ROOT / "tmp" / "mvsolve"
FRONT = (196, 44, 44)
LEFT = (44, 176, 64)
BACK = (44, 72, 200)
FALLBACK = tuple(int(round((FRONT[i] + LEFT[i] + BACK[i]) / 3.0)) for i in range(3))


def _view_from_mask(key: str, rgb: np.ndarray, mask: np.ndarray) -> View:
    ys, xs = np.nonzero(mask)
    x0, x1 = int(xs.min()), int(xs.max())
    y0, y1 = int(ys.min()), int(ys.max())
    return View(key=key, rgb=rgb, mask=mask, x0=x0, y0=y0, x1=x1, y1=y1,
                cx=(x0 + x1) / 2.0, bottom=float(y1), height=float(y1 - y0))


def make_views(colors=None, overrides=None, width: int = 480, height: int = 400,
               obj_h: int = 240, bottom: int = 320, half_width: float = 0.35) -> Views:
    colors = colors or {"front": FRONT, "left": LEFT, "back": BACK}
    overrides = overrides or {}
    cx = width / 2.0
    x0 = int(round(cx - half_width * obj_h))
    x1 = int(round(cx + half_width * obj_h))
    y0 = int(round(bottom - obj_h))
    y1 = int(round(bottom))
    views = {}
    for key in ("front", "left", "back"):
        if key in overrides:
            rgb, mask = overrides[key]
            views[key] = _view_from_mask(key, rgb, mask)
            continue
        rgb = np.full((height, width, 3), 255, dtype=np.uint8)
        mask = np.zeros((height, width), dtype=bool)
        mask[y0:y1 + 1, x0:x1 + 1] = True
        rgb[mask] = np.asarray(colors[key], dtype=np.uint8)
        views[key] = _view_from_mask(key, rgb, mask)
    return Views(views=views, warnings=[])


def box_mesh(x0: float, x1: float, y0: float, y1: float,
             z0: float, z1: float):
    verts = np.array([
        [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
        [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
    ], dtype=np.float64)
    sides = {
        "front": [(4, 5, 6), (4, 6, 7)],
        "back": [(0, 3, 2), (0, 2, 1)],
        "right": [(1, 2, 6), (1, 6, 5)],
        "left": [(0, 4, 7), (0, 7, 3)],
        "top": [(3, 7, 6), (3, 6, 2)],
        "bottom": [(0, 1, 5), (0, 5, 4)],
    }
    faces = []
    ranges = {}
    for name, tris in sides.items():
        start = len(faces)
        faces.extend(tris)
        ranges[name] = (start, len(faces))
    return verts, np.asarray(faces, dtype=np.int64), ranges


def decode_glb(data: bytes) -> dict:
    doc, bin_chunk = mesh_io.parse_glb(data)
    prim = doc["meshes"][0]["primitives"][0]
    attrs = prim["attributes"]
    pos = mesh_io._read_accessor(doc, bin_chunk, attrs["POSITION"], "VEC3", {5126})
    nrm = mesh_io._read_accessor(doc, bin_chunk, attrs["NORMAL"], "VEC3", {5126})
    uv = mesh_io._read_accessor(doc, bin_chunk, attrs["TEXCOORD_0"], "VEC2", {5126})
    image = doc["images"][0]
    view = doc["bufferViews"][image["bufferView"]]
    start = view.get("byteOffset", 0)
    raw = bin_chunk[start:start + view["byteLength"]]
    img = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        raise AssertionError("embedded PNG atlas did not decode")
    atlas = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
    return {
        "doc": doc,
        "pos": pos.reshape(-1, 3, 3),
        "normal": nrm.reshape(-1, 3, 3),
        "uv": uv.reshape(-1, 3, 2),
        "atlas": atlas,
        "raw": raw,
    }


def sample_atlas(atlas: np.ndarray, u: float, v: float) -> np.ndarray:
    h, w = atlas.shape[:2]
    x = float(u) * w - 0.5
    y = float(v) * h - 0.5
    x0, y0 = int(np.floor(x)), int(np.floor(y))
    fx, fy = x - x0, y - y0

    def px(xx: int, yy: int) -> np.ndarray:
        xx = min(max(xx, 0), w - 1)
        yy = min(max(yy, 0), h - 1)
        return atlas[yy, xx].astype(np.float64)

    c00, c10 = px(x0, y0), px(x0 + 1, y0)
    c01, c11 = px(x0, y0 + 1), px(x0 + 1, y0 + 1)
    return (c00 * (1 - fx) * (1 - fy) + c10 * fx * (1 - fy)
            + c01 * (1 - fx) * fy + c11 * fx * fy)


def face_centroid(decoded: dict, face_idx: int):
    uv = decoded["uv"][face_idx]
    u = float(uv[:, 0].mean())
    v = float(uv[:, 1].mean())
    panel = int(np.floor(u * PANEL_COUNT))
    return panel, u, v, sample_atlas(decoded["atlas"], u, v)


def assert_close_color(test: unittest.TestCase, got, expected, atol: float = 4.0):
    test.assertTrue(np.allclose(np.asarray(got, dtype=np.float64),
                                np.asarray(expected, dtype=np.float64), atol=atol),
                    f"color {np.round(got, 1)} != {expected}")


class HullTextureTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        TMP_ROOT.mkdir(parents=True, exist_ok=True)
        cls.tmpdir = Path(tempfile.mkdtemp(prefix="hull-texture-test-", dir=str(TMP_ROOT)))

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmpdir, ignore_errors=True)

    def setUp(self):
        self.case_dir = Path(tempfile.mkdtemp(prefix="case-", dir=str(self.tmpdir)))

    def _assert_face(self, decoded, face_idx, panel, color):
        got_panel, _u, _v, rgb = face_centroid(decoded, face_idx)
        self.assertEqual(got_panel, panel, f"face {face_idx}")
        assert_close_color(self, rgb, color)

    def test_box_observed_panels_and_unobserved_fallback(self):
        views = make_views()
        verts, faces, ranges = box_mesh(-0.35, 0.35, 0.0, 1.0, -0.35, 0.35)
        data = mesh_io.build_textured_glb(verts, faces, views, 64, height_m=1.0)
        dec = decode_glb(data)
        self.assertEqual(dec["atlas"].shape[:2], (64, 64 * PANEL_COUNT))
        np.testing.assert_allclose(dec["pos"], verts[faces], atol=1e-5)
        self.assertTrue(np.isfinite(dec["uv"]).all())
        for k in range(3):
            panel = dec["atlas"][:, k * 64:(k + 1) * 64]
            white = ((panel[:, :, 0] >= 245) & (panel[:, :, 1] >= 245)
                     & (panel[:, :, 2] >= 245))
            self.assertEqual(int(white.sum()), 0, f"panel {k} leaked white background")
        fallback = dec["atlas"][:, 3 * 64:]
        self.assertTrue(np.allclose(fallback, np.asarray(FALLBACK, dtype=np.uint8), atol=1))
        expected = {
            "front": (0, FRONT), "left": (1, LEFT), "back": (2, BACK),
            "right": (3, FALLBACK), "top": (3, FALLBACK), "bottom": (3, FALLBACK),
        }
        for side, (panel, color) in expected.items():
            start, stop = ranges[side]
            for face_idx in range(start, stop):
                self._assert_face(dec, face_idx, panel, color)
                uv = dec["uv"][face_idx]
                self.assertTrue(np.all(np.floor(uv[:, 0] * PANEL_COUNT) == panel))
                for u, v in uv:
                    corner = sample_atlas(dec["atlas"], float(u), float(v))
                    self.assertLess(float(corner.min()), 245.0)

    def test_thin_box_edges_keep_front_back_left_panels(self):
        views = make_views()
        verts, faces, ranges = box_mesh(-0.35, 0.35, 0.0, 1.0, -0.01, 0.01)
        data = mesh_io.build_textured_glb(verts, faces, views, 64, height_m=1.0)
        dec = decode_glb(data)
        expected = {
            "front": (0, FRONT), "left": (1, LEFT), "back": (2, BACK),
            "right": (3, FALLBACK), "top": (3, FALLBACK), "bottom": (3, FALLBACK),
        }
        for side, (panel, color) in expected.items():
            start, stop = ranges[side]
            for face_idx in range(start, stop):
                self._assert_face(dec, face_idx, panel, color)

    def test_depth_occlusion_does_not_copy_front_onto_hidden_face(self):
        views = make_views()
        verts = np.array([
            [-0.30, 0.10, 0.35], [0.30, 0.10, 0.35], [0.30, 0.90, 0.35], [-0.30, 0.90, 0.35],
            [-0.30, 0.10, 0.00], [0.30, 0.10, 0.00], [0.30, 0.90, 0.00], [-0.30, 0.90, 0.00],
        ], dtype=np.float64)
        faces = np.array([
            [0, 1, 2], [0, 2, 3],
            [4, 5, 6], [4, 6, 7],
        ], dtype=np.int64)
        data = mesh_io.build_textured_glb(verts, faces, views, 64, height_m=1.0)
        dec = decode_glb(data)
        for face_idx in (0, 1):
            self._assert_face(dec, face_idx, 0, FRONT)
        for face_idx in (2, 3):
            self._assert_face(dec, face_idx, 3, FALLBACK)


    def test_neighbor_smoothing_keeps_adjacent_faces_consistent(self):
        views = make_views()
        verts = np.array([
            [0.0, 0.30, 0.0],
            [0.0, 0.60, 0.0],
            [0.0 - 0.02157, 0.45, 0.0 - 0.02085],
            [0.0 - 0.02085, 0.45, 0.0 - 0.02157],
        ], dtype=np.float64)
        faces = np.array([[0, 1, 2], [0, 1, 3]], dtype=np.int64)
        data = mesh_io.build_textured_glb(verts, faces, views, 64, height_m=1.0)
        dec = decode_glb(data)
        panels = []
        colors = []
        for face_idx in (0, 1):
            panel, _u, _v, rgb = face_centroid(dec, face_idx)
            panels.append(panel)
            colors.append(rgb)
        self.assertEqual(panels[0], panels[1], panels)
        self.assertIn(panels[0], (0, 1))
        expected = FRONT if panels[0] == 0 else LEFT
        for rgb in colors:
            assert_close_color(self, rgb, expected, atol=5.0)

    def test_atlas_edge_dilation_preserves_local_foreground_color(self):
        width, height = 120, 120
        front_rgb = np.full((height, width, 3), 255, dtype=np.uint8)
        front_mask = np.zeros((height, width), dtype=bool)
        front_mask[30:90, 30:90] = True
        left_tone = np.array([180, 40, 40], dtype=np.uint8)
        right_tone = np.array([200, 140, 30], dtype=np.uint8)
        front_rgb[30:90, 30:60] = left_tone
        front_rgb[30:90, 60:90] = right_tone
        overrides = {"front": (front_rgb, front_mask)}
        views = make_views(width=width, height=height, overrides=overrides)
        verts = np.array([
            [-0.30, 0.10, 0.20], [0.30, 0.10, 0.20],
            [0.30, 0.90, 0.20], [-0.30, 0.90, 0.20],
        ], dtype=np.float64)
        faces = np.array([[0, 1, 2], [0, 2, 3]], dtype=np.int64)
        data = mesh_io.build_textured_glb(verts, faces, views, 64, height_m=1.0)
        dec = decode_glb(data)
        panel = dec["atlas"][:, :64]
        white = ((panel[:, :, 0] >= 245) & (panel[:, :, 1] >= 245)
                 & (panel[:, :, 2] >= 245))
        self.assertEqual(int(white.sum()), 0)
        left_bg = panel[32, 5].astype(np.float64)
        right_bg = panel[32, 58].astype(np.float64)
        self.assertLess(np.linalg.norm(left_bg - left_tone),
                        np.linalg.norm(left_bg - right_tone))
        self.assertLess(np.linalg.norm(right_bg - right_tone),
                        np.linalg.norm(right_bg - left_tone))
        self.assertLess(float(left_bg.min()), 200.0)
        self.assertLess(float(right_bg.min()), 200.0)

    def test_pbr_glb_structure_and_reproducibility(self):
        views = make_views()
        verts, faces, _ranges = box_mesh(-0.35, 0.35, 0.0, 1.0, -0.35, 0.35)
        first = mesh_io.build_textured_glb(verts, faces, views, 64, height_m=1.0)
        second = mesh_io.build_textured_glb(verts, faces, views, 64, height_m=1.0)
        self.assertEqual(first, second)
        dec = decode_glb(first)
        doc = dec["doc"]
        self.assertEqual(doc["asset"]["generator"], "vmaker-reconstruction")
        prim = doc["meshes"][0]["primitives"][0]
        self.assertEqual(set(prim["attributes"]), {"POSITION", "NORMAL", "TEXCOORD_0"})
        mat = doc["materials"][0]
        pbr = mat["pbrMetallicRoughness"]
        self.assertEqual(pbr["baseColorTexture"], {"index": 0})
        self.assertEqual(pbr["metallicFactor"], 0.0)
        self.assertEqual(pbr["roughnessFactor"], 0.85)
        self.assertIs(mat["doubleSided"], False)
        self.assertEqual(doc["samplers"][0]["wrapS"], 33071)
        self.assertEqual(doc["samplers"][0]["wrapT"], 33071)
        self.assertEqual(doc["images"][0]["mimeType"], "image/png")
        self.assertEqual(dec["atlas"].shape[:2], (64, 64 * PANEL_COUNT))
        self.assertEqual(len(prim["attributes"]), 3)


    def test_grazing_face_falls_back_instead_of_front_panel(self):
        views = make_views()
        verts = np.array([
            [0.0, 0.40, 0.0],
            [0.0, 0.60, 0.0],
            [-0.015, 0.50, 0.099],
        ], dtype=np.float64)
        faces = np.array([[0, 1, 2]], dtype=np.int64)
        v0, v1, v2 = verts[faces[:, 0]], verts[faces[:, 1]], verts[faces[:, 2]]
        normal = np.cross(v1 - v0, v2 - v0)
        normal = normal / np.linalg.norm(normal, axis=1, keepdims=True)
        self.assertLess(float(normal[0, 2]), 0.25)
        data = mesh_io.build_textured_glb(verts, faces, views, 64, height_m=1.0)
        dec = decode_glb(data)
        self._assert_face(dec, 0, 3, FALLBACK)
