"""Offline tests for six-panel support-wheel recovery in plan_wheels."""
from __future__ import annotations

import copy
import sys
import time
import unittest
from pathlib import Path

import cv2
import numpy as np

ENGINE_DIR = Path(__file__).resolve().parent
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import plan_wheels  # noqa: E402
import views as views_mod  # noqa: E402
from views import Views  # noqa: E402

PANEL_W, PANEL_H = 600, 420
BODY = (30, 140, 140)
TIRE = (24, 24, 26)
HUB = (190, 190, 195)
GROUND = 360


def _blank():
    return np.full((PANEL_H, PANEL_W, 3), 255, dtype=np.uint8)


def _left_panel(with_wheels=True, partial=True):
    img = _blank()
    cv2.rectangle(img, (80, 60), (520, 280), BODY, -1)
    if with_wheels:
        # Full wheel: drawn over the shell so rim and tire are visible.
        for cx, cy, r in ((190, GROUND - 60, 60),):
            cv2.circle(img, (cx, cy), r, TIRE, -1)
            cv2.circle(img, (cx, cy), int(0.55 * r), HUB, -1)
            cv2.circle(img, (cx, cy), int(0.20 * r), (90, 90, 95), -1)
        # Partially hidden wheel: lower arc visible below the body.
        if partial:
            cx, cy, r = 400, GROUND - 60, 60
            cv2.circle(img, (cx, cy), r, TIRE, -1)
            cv2.rectangle(img, (80, 60), (520, 280), BODY, -1)
            # keep only the exposed lower tire arc below the shell edge
            yy, xx = np.ogrid[:PANEL_H, :PANEL_W]
            disk = (xx - cx) ** 2 + (yy - cy) ** 2 <= r * r
            visible = disk & (yy > 280)
            img[visible] = TIRE
    return img


def _left_panel_visible(specs):
    img = _blank()
    cv2.rectangle(img, (80, 60), (520, 280), BODY, -1)
    for cx, cy, r in specs:
        cv2.circle(img, (cx, cy), r, TIRE, -1)
        cv2.circle(img, (cx, cy), int(0.55 * r), HUB, -1)
        cv2.circle(img, (cx, cy), int(0.20 * r), (90, 90, 95), -1)
    return img


def _bottom_panel(with_pairs=True, with_roller=True):
    img = _blank()
    cv2.rectangle(img, (80, 80), (520, 340), BODY, -1)
    if with_pairs:
        for cx in (190, 400):
            for cy in (130, 290):
                cv2.ellipse(img, (cx, cy), (60, 35), 0, 0, 360, TIRE, -1)
                cv2.ellipse(img, (cx, cy), (20, 11), 0, 0, 360, HUB, -1)
    if with_roller:
        cv2.rectangle(img, (230, 200), (430, 214), TIRE, -1)
    return img


def _front_panel():
    img = _blank()
    cv2.rectangle(img, (80, 60), (520, 300), BODY, -1)
    for cx in (180, 420):
        cv2.circle(img, (cx, 300), 60, (220, 220, 220), -1)
    return img


def _views(left=None, bottom=None):
    left = left if left is not None else _left_panel()
    bottom = bottom if bottom is not None else _bottom_panel()
    front = _front_panel()
    top = _front_panel()
    inside = _front_panel()
    top_views = {
        "front": views_mod._make_view("front", front, "front"),
        "left": views_mod._make_view("left", left, "left"),
        "back": views_mod._make_view("back", front, "back"),
    }
    plans = {
        "top": views_mod._make_view("top", top, "top"),
        "bottom": views_mod._make_view("bottom", bottom, "bottom"),
        "inside": views_mod._make_view("inside", inside, "inside"),
    }
    return Views(views=top_views, warnings=[], plans=plans)


ORIGINAL = [
    {"view": "front", "kind": "brush", "u": 150.0, "v": 300.0, "r": 70.0,
     "confidence": 0.71},
    {"view": "front", "kind": "wheel", "u": 300.0, "v": 300.0, "r": 40.0,
     "confidence": 0.62},
    {"view": "left", "kind": "wheel", "u": 196.0, "v": 300.0, "r": 58.0,
     "confidence": 0.61},
]


class PlanWheelTests(unittest.TestCase):
    def _left_wheels(self, obs):
        return sorted([o for o in obs if o["view"] == "left" and o["kind"] == "wheel"],
                      key=lambda o: o["u"])

    def test_legacy_single_row_is_unchanged(self):
        v = Views(views={"left": views_mod._make_view("left", _left_panel(), "left")},
                  warnings=[], plans=None)
        original = copy.deepcopy(ORIGINAL)
        out, warnings = plan_wheels.augment_wheels(v, original)
        self.assertEqual(out, ORIGINAL)
        self.assertEqual(warnings, [])
        self.assertEqual(original, ORIGINAL)

    def test_six_panel_adds_two_left_wheels_and_keeps_front_brushes(self):
        v = _views()
        original = copy.deepcopy(ORIGINAL)
        t0 = time.time()
        out, warnings = plan_wheels.augment_wheels(v, original)
        self.assertLess(time.time() - t0, 5.0)
        self.assertEqual(original, ORIGINAL)  # input list not mutated
        front_brush = [o for o in out if o["view"] == "front" and o["kind"] == "brush"]
        self.assertEqual(front_brush, [ORIGINAL[0]])
        self.assertEqual([o for o in out if o["view"] == "front" and o["kind"] == "wheel"],
                         [ORIGINAL[1]])
        wheels = self._left_wheels(out)
        self.assertEqual(len(wheels), 2)
        for o in wheels:
            self.assertEqual(set(o.keys()), {"view", "kind", "u", "v", "r", "confidence"})
            self.assertEqual(o["kind"], "wheel")
            self.assertAlmostEqual(o["u"], 190 if o["u"] < 300 else 400, delta=14.0)
            self.assertAlmostEqual(o["r"], 60.0, delta=max(8.0, 0.16 * 60.0))
            self.assertAlmostEqual(o["v"] + o["r"], v["left"].bottom, delta=2.0)
            self.assertGreaterEqual(o["confidence"], 0.45)
            self.assertLessEqual(o["confidence"], 1.0)
        self.assertTrue(any("【观测】" in w for w in warnings), warnings)
        self.assertTrue(any("【推定】" in w for w in warnings), warnings)
        # Central dark roller is not turned into a wheel at mid-chassis.
        for o in wheels:
            self.assertGreater(abs(o["u"] - 300.0), 60.0)

    def test_bottom_roller_without_paired_tires_adds_nothing(self):
        v = _views(bottom=_bottom_panel(with_pairs=False, with_roller=True))
        out, warnings = plan_wheels.augment_wheels(v, copy.deepcopy(ORIGINAL))
        self.assertEqual(out, ORIGINAL)
        self.assertEqual(self._left_wheels(out), [ORIGINAL[2]])
        self.assertTrue(warnings)
        self.assertTrue(any("未检测到成对" in w for w in warnings), warnings)

    def test_no_left_arc_evidence_does_not_force_wheels(self):
        v = _views(left=_left_panel(with_wheels=False),
                   bottom=_bottom_panel(with_pairs=True, with_roller=True))
        original = [ORIGINAL[0], ORIGINAL[1]]
        out, warnings = plan_wheels.augment_wheels(v, copy.deepcopy(original))
        self.assertEqual(out, original)
        self.assertTrue(any("证据不足" in w for w in warnings), warnings)

    def test_missing_bottom_pairs_expands_left_hubs_to_outer_circles(self):
        specs = ((165, GROUND - 64, 64), (455, GROUND - 58, 58))
        left = _left_panel_visible(specs)
        v = _views(left=left, bottom=_bottom_panel(with_pairs=False, with_roller=True))
        original = [
            ORIGINAL[0], ORIGINAL[1],
            {"view": "left", "kind": "wheel", "u": 165.0, "v": float(GROUND - 64),
             "r": 35.2, "confidence": 0.83},
            {"view": "left", "kind": "wheel", "u": 455.0, "v": float(GROUND - 58),
             "r": 31.9, "confidence": 0.81},
        ]
        out, warnings = plan_wheels.augment_wheels(v, copy.deepcopy(original))
        wheels = self._left_wheels(out)
        self.assertEqual(len(wheels), 2)
        for o, (cx, _cy, r) in zip(wheels, specs):
            self.assertEqual(set(o.keys()), {"view", "kind", "u", "v", "r", "confidence"})
            self.assertAlmostEqual(o["u"], float(cx), delta=6.0)
            self.assertAlmostEqual(o["r"], float(r), delta=3.0)
            self.assertAlmostEqual(o["v"] + o["r"], v["left"].bottom, delta=1.5)
            self.assertGreaterEqual(o["confidence"], 0.45)
            self.assertLessEqual(o["confidence"], 1.0)
        self.assertGreater(abs(wheels[0]["u"] - wheels[1]["u"]), 100.0)
        self.assertEqual([o for o in out if o["view"] == "front"], [ORIGINAL[0], ORIGINAL[1]])
        self.assertTrue(any("未检测到成对" in w for w in warnings), warnings)
        self.assertTrue(any("【观测】" in w and "外圆" in w for w in warnings), warnings)

    def test_missing_bottom_pairs_does_not_invent_unobserved_wheels(self):
        specs = ((165, GROUND - 64, 64), (455, GROUND - 58, 58))
        v = _views(left=_left_panel_visible(specs),
                   bottom=_bottom_panel(with_pairs=False, with_roller=True))
        hub = {"view": "left", "kind": "wheel", "u": 165.0, "v": float(GROUND - 64),
               "r": 35.2, "confidence": 0.83}
        original = [ORIGINAL[0], ORIGINAL[1], hub, copy.deepcopy(hub)]
        out, warnings = plan_wheels.augment_wheels(v, original)
        wheels = self._left_wheels(out)
        self.assertEqual(len(wheels), 1)
        self.assertAlmostEqual(wheels[0]["u"], 165.0, delta=6.0)
        self.assertAlmostEqual(wheels[0]["r"], 64.0, delta=3.0)
        self.assertTrue(all(abs(o["u"] - 455.0) > 40.0 for o in wheels))
        self.assertTrue(original[2:] == [hub, hub])


if __name__ == "__main__":
    unittest.main()
