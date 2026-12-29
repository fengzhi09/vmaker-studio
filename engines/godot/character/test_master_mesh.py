"""ADR-006 自适应母版网格的离线单测：真实曲面细分、边界保持减面、四档拓扑分档与既有契约。"""

import gzip
import sys
import time
import unittest
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
import build  # noqa: E402
import master_mesh  # noqa: E402
import verify_glb  # noqa: E402


def metrics():
    return {
        "tier": "low",
        "refinedComponents": 0,
        "addedVertices": 0,
        "nonPlanarVertices": 0,
        "maxCurvatureOffsetM": 0.0,
        "decimatedVertices": 0,
        "decimatedTriangles": 0,
        "hairRemovedVertices": 0,
        "hairRemovedComponents": 0,
        "hairKeptComponents": 0,
    }


def fake_prim(pos, tris, uv=None, morphs=None, joints=None, weights=None):
    p = object.__new__(master_mesh.Prim)
    p.mesh_i = 0
    p.prim_i = 0
    p.material = "FaceUV"
    p.prim = {}
    p.mesh_name = "Character_Face"
    p.target_names = ["Smile"] * len(morphs or [])
    p.dirty = False
    p.pos = np.asarray(pos, dtype=np.float64)
    p.tris = np.asarray(tris, dtype=np.int64).reshape(-1, 3)
    p.uv = np.asarray(uv, dtype=np.float64).reshape(-1, 3, 2)
    p.joints = np.asarray(joints if joints is not None else [[0, 1, 2, 3]] * len(p.pos), dtype=np.int64)
    p.weights = np.asarray(weights if weights is not None else [[0.4, 0.3, 0.2, 0.1]] * len(p.pos), dtype=np.float64)
    p.morphs = [np.asarray(m, dtype=np.float64) for m in (morphs or [])]
    p.gvid = None
    p.tri_comp = np.zeros(len(p.tris), dtype=np.int64)
    return p


class FakeModel:
    def __init__(self, prim):
        self.name = "Character_Face"
        self.prims = [prim]
        self.comps = {}


class MasterMeshTest(unittest.TestCase):
    def test_loop_refinement_fixes_controls_and_adds_real_curvature(self):
        # 3×3 抛物面网格：中心与邻边中点按 Loop 边点规则偏离原平面，证明不是共面复制。
        coords = [(x, y, x * x + y * y) for y in (-1.0, 0.0, 1.0) for x in (-1.0, 0.0, 1.0)]
        uv = [((x + 1) * 0.25, (y + 1) * 0.25) for y in (-1.0, 0.0, 1.0) for x in (-1.0, 0.0, 1.0)]
        tris = [(0, 3, 1), (1, 3, 4), (1, 4, 2), (2, 4, 5), (3, 6, 4), (4, 6, 7), (4, 7, 5), (5, 7, 8)]
        morph = [[0.0, 0.0, 0.1 * i] for i in range(9)]
        p = fake_prim(coords, tris, uv=[uv[i] for t in tris for i in t], morphs=[morph])
        model = FakeModel(p)
        m = metrics()
        added = master_mesh.refine_component(model, 0, m)
        self.assertGreater(added, 0)
        self.assertEqual(len(p.tris), len(tris) * 4)
        self.assertTrue(p.dirty)
        self.assertGreater(m["nonPlanarVertices"], 0)
        self.assertGreater(m["maxCurvatureOffsetM"], 1e-4)
        # 原始控制顶点位置不变
        self.assertTrue(np.allclose(p.pos[:9], np.asarray(coords)))
        # 新顶点法线、权重与形态键位移有效
        normals = p.normals()
        self.assertTrue(np.isfinite(normals).all())
        self.assertTrue(np.allclose(np.linalg.norm(normals, axis=1), 1.0, atol=1e-6))
        self.assertLess(np.abs(p.weights.sum(axis=1) - 1.0).max(), 1e-9)
        self.assertEqual(len(p.morphs[0]), len(p.pos))
        self.assertTrue(np.isfinite(p.morphs[0]).all())
        # UV 角点细分：原始角点 UV 仍保留
        flat_uv = p.uv.reshape(-1, 2)
        for original in uv:
            self.assertTrue(np.any(np.all(np.isclose(flat_uv, original, atol=1e-9), axis=1)))

    def test_decimation_keeps_boundary_vertices_uv_and_normalized_weights(self):
        # 4×4 平面网格减面：边界顶点固定，权重归一，三角面不退化。
        n = 4
        coords = [(float(x), float(y), 0.05 * x * y) for y in range(n) for x in range(n)]
        tris = []
        for y in range(n - 1):
            for x in range(n - 1):
                a = y * n + x
                tris += [(a, a + n, a + 1), (a + 1, a + n, a + n + 1)]
        uv = [((x) / (n - 1), (y) / (n - 1)) for y in range(n) for x in range(n)]
        p = fake_prim(coords, tris, uv=[uv[i] for t in tris for i in t])
        model = FakeModel(p)
        boundary = {0, 1, 2, 3, 4, 8, 12, 13, 14, 15, 7, 11}
        boundary_pos = {tuple(p.pos[i]) for i in boundary}
        m = metrics()
        collapsed = master_mesh.decimate_interior(p, 4, m)
        self.assertGreaterEqual(collapsed, 1)
        self.assertLessEqual(collapsed, 4)
        self.assertTrue(p.dirty)
        remaining = {tuple(round(v, 12) for v in row) for row in p.pos}
        for pos in boundary_pos:
            self.assertIn(tuple(round(v, 12) for v in pos), remaining)
        self.assertLess(np.abs(p.weights.sum(axis=1) - 1.0).max(), 1e-9)
        self.assertTrue(np.isfinite(p.uv).all())
        self.assertTrue(np.isfinite(p.normals()).all())
        self.assertGreater(m["decimatedVertices"], 0)

    def test_four_tiers_change_topology_hit_bands_and_keep_contracts(self):
        raw = gzip.decompress((HERE / "casual-1.glb.gz").read_bytes())
        counts = {}
        for tier in ("low", "medium", "high", "ultra"):
            doc, base = build.unpack(raw)
            pack = build.Pack(base)
            info = master_mesh.apply(doc, pack, {"single_portrait": False}, tier, build.append_data, build.read)
            out = build.save(doc, pack)
            self.assertLess(len(out), 32 * 1024 * 1024)
            report = verify_glb.verify(out)
            self.assertEqual(report["clips"], ["Character"])
            self.assertGreater(report["bones"], 90)
            clean_doc, clean_base = build.unpack(out)
            geometry, skin = master_mesh.measure_geometry(clean_doc, clean_base, build.read)
            self.assertLess(skin["maxWeightSumDeviation"], 1e-4)
            self.assertEqual(skin["badWeightRows"], 0)
            band = {"low": (0, 9999), "medium": (10000, 19999), "high": (20000, 39999), "ultra": (40000, 10**9)}[tier]
            for region in ("head", "body", "clothing"):
                value = geometry[region]["sourceVertices"]
                self.assertGreaterEqual(value, band[0], (tier, region, value))
                self.assertLessEqual(value, band[1], (tier, region, value))
                self.assertGreater(geometry[region]["nonDegenerateTriangles"], 0)
            self.assertGreater(geometry["hair"]["sourceVertices"], 0)
            face = next(m for m in clean_doc["meshes"] if m["name"] == "Character_Face")
            for prim in face["primitives"]:
                pos_count = clean_doc["accessors"][prim["attributes"]["POSITION"]]["count"]
                for target in prim.get("targets", []):
                    self.assertEqual(clean_doc["accessors"][target["POSITION"]]["count"], pos_count)
            names = [m["name"] for m in clean_doc.get("materials", [])]
            self.assertTrue(any(n == "Skin" for n in names))
            counts[tier] = {r: geometry[r]["sourceVertices"] for r in ("head", "body", "clothing", "hair")}
            self.assertGreater(info["nonPlanarVertices"], 0)
            self.assertGreater(info["addedVertices"], 0)
        for region in ("head", "body", "clothing", "hair"):
            self.assertLess(counts["low"][region], counts["medium"][region], region)
            self.assertLess(counts["medium"][region], counts["high"][region], region)
            self.assertLess(counts["high"][region], counts["ultra"][region], region)


if __name__ == "__main__":
    unittest.main()
