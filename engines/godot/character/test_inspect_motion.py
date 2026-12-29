"""inspect_motion 单测。"""

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import inspect_motion as im  # noqa: E402


def sample_part():
    return {
        "v": np.zeros((3, 4)),
        "j": np.zeros((3, 4), dtype=np.int64),
        "w": np.full((3, 4), 0.25),
        "faces": np.array([[0, 1, 2]], dtype=np.int64),
    }


def metrics_doc(*names):
    return {"meshes": [{"name": name} for name in names], "materials": []}


class AabbPairsTest(unittest.TestCase):
    def test_matches_exact_broadcast(self):
        rng = np.random.default_rng(7)
        for _ in range(25):
            na, nb = 30, 40
            ca = rng.normal(0.0, 1.0, (na, 3))
            cb = rng.normal(0.0, 1.0, (nb, 3))
            ha = rng.uniform(0.0, 0.4, (na, 3))
            hb = rng.uniform(0.0, 0.4, (nb, 3))
            amin, amax = ca - ha, ca + ha
            bmin, bmax = cb - hb, cb + hb
            ix, iy = im.aabb_pairs(amin, amax, bmin, bmax)
            ex, ey = im.brute_pairs(amin, amax, bmin, bmax)
            self.assertEqual(set(zip(ix.tolist(), iy.tolist())), set(zip(ex.tolist(), ey.tolist())))

    def test_large_offset_and_degenerate_triangles(self):
        offset = 1e12
        amin = np.array([[offset, 0.0, 0.0], [offset + 0.2, 0.0, 0.0], [5.0, 5.0, 5.0]])
        amax = np.array([[offset + 0.1, 0.1, 0.1], [offset + 0.2, 0.05, 0.05], [5.0, 5.0, 5.0]])
        bmin = np.array([[offset + 0.05, 0.0, 0.0], [offset + 0.15, 0.0, 0.0]])
        bmax = np.array([[offset + 0.08, 0.05, 0.05], [offset + 0.25, 0.05, 0.05]])
        ix, iy = im.aabb_pairs(amin, amax, bmin, bmax)
        ex, ey = im.brute_pairs(amin, amax, bmin, bmax)
        self.assertEqual(set(zip(ix.tolist(), iy.tolist())), set(zip(ex.tolist(), ey.tolist())))
        self.assertEqual(set(zip(ix.tolist(), iy.tolist())), {(0, 0), (1, 1)})


class CrossingTest(unittest.TestCase):
    def test_exact_crossing_and_separation(self):
        hand = np.array([[-0.02, -0.02, 0.0], [0.02, -0.02, 0.0], [0.0, 0.02, 0.0]])
        legs = np.array([[0.0, 0.0, -0.05], [0.0, 0.0, 0.05], [0.02, 0.01, 0.0]])
        faces = np.array([[0, 1, 2]], dtype=np.int64)
        self.assertTrue(im.crossing(hand, legs, faces, faces))
        self.assertFalse(im.crossing(hand + 2.0, legs, faces, faces))

    def test_matches_brute_pairs_on_random_triangles(self):
        rng = np.random.default_rng(11)
        for _ in range(40):
            hand = rng.uniform(-0.3, 0.3, (12, 3))
            legs = rng.uniform(-0.3, 0.3, (12, 3))
            palm_faces = rng.integers(0, len(hand), (8, 3))
            leg_faces = rng.integers(0, len(legs), (10, 3))
            actual = im.crossing(hand, legs, palm_faces, leg_faces)
            with patch.object(im, "aabb_pairs", im.brute_pairs):
                expected = im.crossing(hand, legs, palm_faces, leg_faces)
            self.assertEqual(actual, expected)


class ContactTargetTest(unittest.TestCase):
    def run_metrics(self, doc, *, sleeves=True, trousers=True, trousers_material=True, skirt=True, hit=True):
        hands = sample_part() if sleeves else None

        def fake_load(_, __, mesh, materials, material_name, joint_count, *, want_faces):
            if mesh is None or material_name is None:
                return None
            name = mesh.get("name")
            if name == "Character_Sleeves" and material_name == "Skin":
                return hands
            if name == "Character_Trousers" and material_name == "Twill":
                return sample_part() if trousers and trousers_material else None
            if name == "Character_Skirt" and material_name == "Fabric":
                return sample_part() if skirt else None
            return None

        globals_ = np.broadcast_to(np.eye(4), (4, 4, 4, 4)).copy()
        names = {"Foot-1": 0, "Foot1": 1, "Hand-1": 2, "Hand1": 3}
        with (
            patch.object(im, "load_part", side_effect=fake_load),
            patch.object(im, "load_inverse_bind", return_value=np.eye(4)[None]),
            patch.object(im, "skin_points", return_value=np.zeros((3, 3))),
            patch.object(im, "crossing", return_value=hit),
        ):
            return im.compute_metrics(
                doc, b"", [{}] * 4, [], [], {}, globals_, "character", {}, [0], names, 0, lambda index: index + 1
            )

    def test_trousers_preferred_for_compatibility(self):
        report = self.run_metrics(metrics_doc("Character_Sleeves", "Character_Trousers", "Character_Skirt"))
        self.assertEqual(report["contactTarget"], "trousers")
        self.assertEqual(report["contact"], {"count": 4, "frame": 1})

    def test_skirt_used_when_only_skirt_is_valid(self):
        report = self.run_metrics(metrics_doc("Character_Sleeves", "Character_Skirt"))
        self.assertEqual(report["contactTarget"], "skirt")
        self.assertEqual(report["contact"], {"count": 4, "frame": 1})

    def test_invalid_trousers_fall_back_to_skirt(self):
        report = self.run_metrics(
            metrics_doc("Character_Sleeves", "Character_Trousers", "Character_Skirt"),
            trousers_material=False,
        )
        self.assertEqual(report["contactTarget"], "skirt")

    def test_zero_hits_has_no_frame(self):
        report = self.run_metrics(metrics_doc("Character_Sleeves", "Character_Trousers"), hit=False)
        self.assertEqual(report["contact"], {"count": 0})
        self.assertNotIn("frame", report["contact"])

    def test_uncovered_outfit_omits_both_fields(self):
        for doc, kwargs in (
            (metrics_doc("Character_Sleeves"), {}),
            (metrics_doc("Character_Sleeves", "Character_Skirt"), {"skirt": False}),
            (metrics_doc("Character_Sleeves", "Character_Skirt"), {"sleeves": False}),
        ):
            report = self.run_metrics(doc, **kwargs)
            self.assertNotIn("contact", report)
            self.assertNotIn("contactTarget", report)
            self.assertIn("ankle", report)


if __name__ == "__main__":
    unittest.main()
