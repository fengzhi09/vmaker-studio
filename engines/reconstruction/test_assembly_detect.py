"""Offline tests for deterministic three-view rotor geometry detection.

Controlled, same-scale white-background three-view sheets are generated in a
temporary directory under TMPDIR; no external fixture images are required.
"""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

import cv2
import numpy as np

ENGINE_DIR = Path(__file__).resolve().parent
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import assembly_detect as detect_mod  # noqa: E402
import views as views_mod  # noqa: E402
from views import View  # noqa: E402

OBS_KEYS = {"view", "u", "v", "r", "kind", "confidence"}

PANEL_W, PANEL_H = 480, 720
OBJ_TOP, OBJ_BOTTOM = 160, 580
BODY_COLOR = (210, 200, 180)
OUTLINE_COLOR = (40, 40, 40)
EYES = ((190, 270), (290, 270))
BRUSHES = ((150, 480, 100), (330, 480, 100))
WHEELS = ((150, 508, 72), (330, 508, 72))


def _load_sheet(path: Path):
    args = SimpleNamespace(sheet=str(path), front=None, left=None, back=None)
    return views_mod.load_views(args)


def _check_obs_shape(case: unittest.TestCase, obs):
    case.assertIsInstance(obs, list)
    for item in obs:
        case.assertIsInstance(item, dict)
        case.assertEqual(set(item.keys()), OBS_KEYS)
        case.assertIn(item["view"], ("front", "left", "back"))
        case.assertIn(item["kind"], ("wheel", "brush"))
        for key in ("u", "v", "r", "confidence"):
            case.assertIsInstance(item[key], float)
        case.assertGreater(item["r"], 0.0)
        case.assertGreaterEqual(item["confidence"], 0.5)
        case.assertLessEqual(item["confidence"], 1.0)
    json.dumps(obs, ensure_ascii=False)


def _match_items(obs, view, kind):
    return sorted([o for o in obs if o["view"] == view and o["kind"] == kind],
                  key=lambda o: o["u"])


def _draw_body(img, x0, x1, y0, y1):
    cv2.rectangle(img, (x0, y0), (x1, y1), BODY_COLOR, -1)
    cv2.rectangle(img, (x0, y0), (x1, y1), OUTLINE_COLOR, 8)


def _draw_wheel(img, cx, cy, radius):
    cv2.circle(img, (cx, cy), radius, (20, 20, 22), -1)
    cv2.circle(img, (cx, cy), int(0.55 * radius), (60, 62, 66), -1)
    cv2.circle(img, (cx, cy), int(0.22 * radius), (150, 150, 155), -1)


def _draw_brush(img, cx, cy, radius, spokes=36):
    for k in range(spokes):
        angle = 2.0 * np.pi * k / spokes
        p1 = (int(round(cx + 0.22 * radius * np.cos(angle))),
              int(round(cy + 0.22 * radius * np.sin(angle))))
        p2 = (int(round(cx + radius * np.cos(angle))),
              int(round(cy + radius * np.sin(angle))))
        cv2.line(img, p1, p2, (35, 35, 35), 4)
    cv2.circle(img, (cx, cy), int(0.16 * radius), (40, 42, 46), -1)
    cv2.circle(img, (cx, cy), int(0.08 * radius), (100, 100, 105), -1)


def _controlled_panels():
    front = np.full((PANEL_H, PANEL_W, 3), 255, dtype=np.uint8)
    left = np.full((PANEL_H, PANEL_W, 3), 255, dtype=np.uint8)
    back = np.full((PANEL_H, PANEL_W, 3), 255, dtype=np.uint8)

    _draw_body(front, 40, 440, OBJ_TOP, 470)
    for ex, ey in EYES:
        cv2.circle(front, (ex, ey), 24, (20, 20, 20), -1)
        cv2.circle(front, (ex, ey), 16, (200, 255, 230), -1)
    for cx, cy, radius in BRUSHES:
        _draw_brush(front, cx, cy, radius)

    _draw_body(left, 50, 430, OBJ_TOP, 470)
    for cx, cy, radius in WHEELS:
        _draw_wheel(left, cx, cy, radius)

    _draw_body(back, 40, 440, OBJ_TOP, 470)
    cv2.rectangle(back, (50, 470), (430, OBJ_BOTTOM), BODY_COLOR, -1)
    for y in (240, 300, 360):
        cv2.line(back, (110, y), (370, y), (90, 90, 90), 6)
    return {"front": front, "left": left, "back": back}


def _write_sheet(path: Path, panels, quality: int | None = None) -> Path:
    sheet = np.concatenate([panels["front"], panels["left"], panels["back"]], axis=1)
    bgr = cv2.cvtColor(sheet, cv2.COLOR_RGB2BGR)
    if quality is None:
        ok = cv2.imwrite(str(path), bgr)
    else:
        ok = cv2.imwrite(str(path), bgr, [cv2.IMWRITE_JPEG_QUALITY, quality])
    if not ok:
        raise RuntimeError(f"failed to write synthetic sheet: {path}")
    return path


def _make_square_1024(view: View, size: int = 1024, fill: float = 0.78):
    obj_w = float(view.x1 - view.x0 + 1)
    obj_h = float(view.height)
    scale = min(fill * size / obj_h, 0.88 * size / obj_w)
    h, w = view.rgb.shape[:2]
    nw = max(1, int(round(w * scale)))
    nh = max(1, int(round(h * scale)))
    resized = cv2.resize(view.rgb, (nw, nh), interpolation=cv2.INTER_CUBIC)
    canvas = np.full((size, size, 3), 255, dtype=np.uint8)
    ocx = (view.x0 + view.x1) / 2.0
    ocy = (view.y0 + view.y1) / 2.0
    dst_cx = (ocx + 0.5) * scale - 0.5
    dst_cy = (ocy + 0.5) * scale - 0.5
    off_x = int(round(size / 2.0 - dst_cx))
    off_y = int(round(size / 2.0 - dst_cy))
    dx0 = max(0, off_x)
    dy0 = max(0, off_y)
    sx0 = max(0, -off_x)
    sy0 = max(0, -off_y)
    cw = min(size - dx0, nw - sx0)
    ch = min(size - dy0, nh - sy0)
    if cw > 0 and ch > 0:
        canvas[dy0:dy0 + ch, dx0:dx0 + cw] = resized[sy0:sy0 + ch, sx0:sx0 + cw]
    return canvas, scale, off_x, off_y


def _make_synthetic_front(hub: bool = True):
    W = Hh = 1024
    img = np.full((Hh, W, 3), 255, dtype=np.uint8)
    mask = np.zeros((Hh, W), dtype=np.uint8)
    top, bottom = 250, 770
    x0, x1 = W // 2 - 220, W // 2 + 220
    cv2.rectangle(img, (x0, top), (x1, bottom - 100), (210, 200, 180), -1)
    cv2.rectangle(img, (x0, top), (x1, bottom - 100), (40, 40, 40), 8)
    cv2.rectangle(mask, (x0, top), (x1, bottom - 100), 255, -1)
    # eyes: bright circles with dark rims, must never be reported as rotors
    for ex in (W // 2 - 110, W // 2 + 110):
        cv2.circle(img, (ex, top + 140), 45, (20, 20, 20), -1)
        cv2.circle(img, (ex, top + 140), 32, (200, 255, 230), -1)
        cv2.circle(mask, (ex, top + 140), 45, 255, -1)
    # support wheel touching bottom
    wx, wy, wr = W // 2, bottom - 130, 109
    cv2.circle(img, (wx, wy), wr, (20, 20, 22), -1)
    cv2.circle(img, (wx, wy), int(0.55 * wr), (60, 62, 66), -1)
    cv2.circle(img, (wx, wy), int(0.22 * wr), (150, 150, 155), -1)
    cv2.circle(mask, (wx, wy), wr, 255, -1)
    brushes = []
    for bx in (W // 2 - 140, W // 2 + 140):
        by, R = bottom - 110, 135
        for k in range(36):
            a = 2.0 * np.pi * k / 36
            p1 = (int(round(bx + 0.22 * R * np.cos(a))),
                  int(round(by + 0.22 * R * np.sin(a))))
            p2 = (int(round(bx + R * np.cos(a))),
                  int(round(by + R * np.sin(a))))
            cv2.line(img, p1, p2, (35, 35, 35), 6)
            cv2.line(mask, p1, p2, 255, 6)
        if hub:
            cv2.circle(img, (bx, by), int(0.16 * R), (40, 42, 46), -1)
            cv2.circle(img, (bx, by), int(0.08 * R), (100, 100, 105), -1)
            cv2.circle(mask, (bx, by), int(0.16 * R), 255, -1)
        brushes.append((bx, by, R))
    mb = mask > 0
    ys, xs = np.nonzero(mb)
    view = View(key="front", rgb=img, mask=mb, x0=int(xs.min()), y0=int(ys.min()),
                x1=int(xs.max()), y1=int(ys.max()),
                cx=float((xs.min() + xs.max()) / 2.0),
                bottom=float(ys.max()), height=float(ys.max() - ys.min()))
    return view, (wx, wy, wr), brushes


class _ViewMap:
    def __init__(self, items):
        self.views = dict(items)

    def __getitem__(self, key):
        return self.views[key]


class AssemblyDetectTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp_dir = Path(tempfile.mkdtemp(prefix="assembly-detect-test-"))
        cls.sheet_path = _write_sheet(
            cls.tmp_dir / "controlled_sheet.png", _controlled_panels())

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp_dir, ignore_errors=True)

    def _assert_measured(self, items, expected, pos_tol=10.0, rad_tol=8.0):
        self.assertEqual(len(items), len(expected))
        for item, (eu, ev, er) in zip(items, expected):
            self.assertAlmostEqual(item["u"], eu, delta=pos_tol)
            self.assertAlmostEqual(item["v"], ev, delta=pos_tol)
            self.assertAlmostEqual(item["r"], er, delta=max(rad_tol, 0.15 * er))

    def test_controlled_sheet_wheels_brushes_and_back_none(self):
        views = _load_sheet(self.sheet_path)
        t0 = time.time()
        obs = detect_mod.detect(views)
        self.assertLess(time.time() - t0, 30.0)
        _check_obs_shape(self, obs)
        # Presence: left -> 2 wheels, front -> 2 brushes, back -> none.
        front_brushes = _match_items(obs, "front", "brush")
        left_wheels = _match_items(obs, "left", "wheel")
        back_items = [o for o in obs if o["view"] == "back"]
        self.assertEqual(len(left_wheels), 2)
        self.assertEqual(len(front_brushes), 2)
        self.assertEqual(back_items, [])
        self.assertEqual(_match_items(obs, "front", "wheel"), [])
        self.assertEqual(len(obs), 4)
        self._assert_measured(front_brushes, BRUSHES)
        self._assert_measured(left_wheels, WHEELS)
        # Eyes and concentric hubs must not appear as extra rotors.
        for item in front_brushes:
            self.assertGreater(item["r"], 45.0)
            self.assertGreater(item["v"], 380.0)
        for item in left_wheels:
            self.assertGreater(item["r"], 50.0)
            self.assertGreater(item["v"], 380.0)
        for ex, ey in EYES:
            for item in obs:
                if item["view"] == "front":
                    dist = np.hypot(item["u"] - ex, item["v"] - ey)
                    self.assertGreater(dist, 35.0)
        # Coordinates are relative to the full panel, not the cropped bbox.
        left_view = views["left"]
        self.assertGreater(left_wheels[0]["u"], left_view.x0 + 40)
        front_view = views["front"]
        self.assertGreater(front_brushes[0]["u"], front_view.x0 + 20)

    def test_controlled_sheet_1024_square_views_scale_invariant(self):
        base_views = _load_sheet(self.sheet_path)
        paths = {}
        transforms = {}
        for key in ("front", "left", "back"):
            canvas, scale, off_x, off_y = _make_square_1024(base_views[key])
            paths[key] = str(self.tmp_dir / f"{key}_1024.png")
            cv2.imwrite(paths[key], cv2.cvtColor(canvas, cv2.COLOR_RGB2BGR))
            transforms[key] = (scale, off_x, off_y)
        args = SimpleNamespace(sheet=None, front=paths["front"],
                               left=paths["left"], back=paths["back"])
        views = views_mod.load_views(args)
        for key in ("front", "left", "back"):
            self.assertLessEqual(views[key].rgb.shape[0], 1024)
            self.assertLessEqual(views[key].rgb.shape[1], 1024)
        obs = detect_mod.detect(views)
        _check_obs_shape(self, obs)
        self.assertEqual(_match_items(obs, "back", "wheel"), [])
        self.assertEqual(_match_items(obs, "back", "brush"), [])
        front_brushes = _match_items(obs, "front", "brush")
        left_wheels = _match_items(obs, "left", "wheel")
        self.assertEqual(len(front_brushes), 2)
        self.assertEqual(len(left_wheels), 2)
        expected = {"front": BRUSHES, "left": WHEELS}
        for key, items in (("front", front_brushes), ("left", left_wheels)):
            scale, off_x, off_y = transforms[key]
            for item, (eu, ev, er) in zip(items, expected[key]):
                u2 = (eu + 0.5) * scale - 0.5 + off_x
                v2 = (ev + 0.5) * scale - 0.5 + off_y
                r2 = er * scale
                self.assertAlmostEqual(item["u"], u2, delta=16.0)
                self.assertAlmostEqual(item["v"], v2, delta=16.0)
                self.assertAlmostEqual(item["r"], r2, delta=max(8.0, 0.15 * r2))

    def test_compressed_and_partially_occluded_sheet(self):
        # Compression alone keeps all intended rotors measurable.
        compressed = _write_sheet(
            self.tmp_dir / "compressed.jpg", _controlled_panels(), quality=75)
        obs = detect_mod.detect(_load_sheet(compressed))
        _check_obs_shape(self, obs)
        self.assertEqual([o for o in obs if o["view"] == "back"], [])
        self.assertEqual(_match_items(obs, "front", "wheel"), [])
        self._assert_measured(_match_items(obs, "front", "brush"), BRUSHES)
        self._assert_measured(_match_items(obs, "left", "wheel"), WHEELS)
        # A light occlusion over one wheel weakens its radius signal. The
        # unoccluded wheel and both brushes must stay accurate and no bogus
        # rotor may be invented for the weak signal.
        panels = _controlled_panels()
        cv2.rectangle(panels["left"], (310, 480), (350, 580), (255, 255, 255), -1)
        occluded = _write_sheet(
            self.tmp_dir / "compressed_occluded.jpg", panels, quality=75)
        obs2 = detect_mod.detect(_load_sheet(occluded))
        _check_obs_shape(self, obs2)
        self.assertEqual([o for o in obs2 if o["view"] == "back"], [])
        self.assertEqual(_match_items(obs2, "front", "wheel"), [])
        self._assert_measured(_match_items(obs2, "front", "brush"), BRUSHES)
        left_wheels = _match_items(obs2, "left", "wheel")
        self.assertGreaterEqual(len(left_wheels), 1)
        self.assertLessEqual(len(left_wheels), 2)
        self._assert_measured([left_wheels[0]], [WHEELS[0]])
        for item in left_wheels[1:]:
            nearest = min(WHEELS, key=lambda w: np.hypot(item["u"] - w[0],
                                                         item["v"] - w[1]))
            self.assertAlmostEqual(item["u"], nearest[0], delta=14.0)
            self.assertAlmostEqual(item["v"], nearest[1], delta=14.0)
            self.assertAlmostEqual(item["r"], nearest[2],
                                   delta=max(10.0, 0.18 * nearest[2]))

    def test_synthetic_eyes_and_hubs_rejected_with_and_without_hub(self):
        for hub in (True, False):
            front, wheel, brushes = _make_synthetic_front(hub=hub)
            back_img = np.full((1024, 1024, 3), 255, dtype=np.uint8)
            cv2.rectangle(back_img, (300, 250), (724, 670), (210, 200, 180), -1)
            back_mask = np.zeros((1024, 1024), dtype=bool)
            back_mask[250:671, 300:725] = True
            back = View(key="back", rgb=back_img, mask=back_mask, x0=300, y0=250,
                        x1=724, y1=670, cx=512.0, bottom=670.0, height=420.0)
            obs = detect_mod.detect(_ViewMap({"front": front, "back": back}))
            _check_obs_shape(self, obs)
            items = _match_items(obs, "front", "wheel")
            self.assertEqual(len(items), 1, f"hub={hub}: {obs}")
            wx, wy, wr = wheel
            self.assertAlmostEqual(items[0]["u"], wx, delta=8.0)
            self.assertAlmostEqual(items[0]["v"], wy, delta=8.0)
            self.assertAlmostEqual(items[0]["r"], wr, delta=0.10 * wr)
            found_brushes = _match_items(obs, "front", "brush")
            self.assertEqual(len(found_brushes), 2, f"hub={hub}: {obs}")
            for item, (bx, by, radius) in zip(found_brushes, brushes):
                self.assertAlmostEqual(item["u"], bx, delta=8.0)
                self.assertAlmostEqual(item["v"], by, delta=8.0)
                self.assertAlmostEqual(item["r"], radius, delta=0.12 * radius)
                # Not the small hub radius and not the eye radius.
                self.assertGreater(item["r"], 0.7 * radius)
            self.assertEqual([o for o in obs if o["view"] == "back"], [])
            # No observation may land on either eye.
            for ex in (512 - 110, 512 + 110):
                for item in obs:
                    if item["view"] == "front":
                        dist = np.hypot(item["u"] - ex, item["v"] - (250 + 140))
                        self.assertGreater(dist, 35.0)

    def test_single_view_and_rotorless_view(self):
        front, _wheel, _brushes = _make_synthetic_front(hub=True)
        obs = detect_mod.detect(_ViewMap({"front": front}))
        _check_obs_shape(self, obs)
        self.assertTrue(obs)
        self.assertTrue(all(o["view"] == "front" for o in obs))
        # A plain rectangle with no wheels/brushes must yield low-confidence silence.
        img = np.full((600, 600, 3), 255, dtype=np.uint8)
        cv2.rectangle(img, (100, 120), (500, 470), (180, 170, 160), -1)
        mask = np.zeros((600, 600), dtype=bool)
        mask[120:471, 100:501] = True
        view = View(key="front", rgb=img, mask=mask, x0=100, y0=120,
                    x1=500, y1=470, cx=300.0, bottom=470.0, height=350.0)
        self.assertEqual(detect_mod.detect(_ViewMap({"front": view})), [])
        self.assertEqual(detect_mod.detect(_ViewMap({})), [])

    def test_cli_outputs_json_list_with_measurements(self):
        proc = subprocess.run(
            [sys.executable, str(ENGINE_DIR / "assembly_detect.py"),
             "--sheet", str(self.sheet_path)],
            cwd=str(ENGINE_DIR), capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        _check_obs_shape(self, data)
        self.assertEqual(len(data), 4)
        self.assertEqual(_match_items(data, "front", "wheel"), [])
        self._assert_measured(_match_items(data, "front", "brush"), BRUSHES)
        self._assert_measured(_match_items(data, "left", "wheel"), WHEELS)


if __name__ == "__main__":
    unittest.main()
