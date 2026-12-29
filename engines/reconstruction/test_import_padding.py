"""Offline tests for vmaker 1280x720 FIT_FRAME padding removal in views.py."""
from __future__ import annotations

import argparse
import hashlib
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

from recon_common import ReconError  # noqa: E402
import views as views_mod  # noqa: E402
from views import load_views  # noqa: E402

TMP_ROOT = REPO_ROOT / "tmp" / "mvsolve"
# Keep in sync with FIT_FRAME in apps/server/src/media-import.ts.
FIT_FRAME = (
    "scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2,"
    "pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1"
)


def args_ns(sheet=None, front=None, left=None, back=None):
    return argparse.Namespace(sheet=sheet, front=front, left=left, back=back)


def save_jpeg(path: Path, rgb: np.ndarray, quality: int = 88) -> Path:
    ok, buf = cv2.imencode(
        ".jpg", cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR),
        [int(cv2.IMWRITE_JPEG_QUALITY), quality],
    )
    if not ok:
        raise RuntimeError("jpeg encode failed")
    path.write_bytes(buf.tobytes())
    return path


def vmaker_fit_frame(src: Path, dst: Path) -> Path:
    """Run the same ffmpeg FIT_FRAME + JPEG encode as media-import.ts."""
    cmd = [
        "ffmpeg", "-nostdin", "-xerror", "-filter_threads", "2",
        "-f", "image2pipe", "-i", str(src),
        "-map", "0:V:0", "-an", "-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1",
        "-vf", FIT_FRAME, "-frames:v", "1", "-c:v", "mjpeg", "-q:v", "3",
        "-pix_fmt", "yuvj420p", "-threads", "2", "-update", "1", str(dst),
    ]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
    if proc.returncode != 0:
        raise RuntimeError(
            "ffmpeg FIT_FRAME failed: " + proc.stderr.decode("utf-8", errors="replace")
        )
    image = cv2.imread(str(dst))
    if image is None or image.shape[:2] != (720, 1280):
        raise RuntimeError("ffmpeg FIT_FRAME did not produce a 1280x720 JPEG")
    return dst


def compose_720_sheet(panels, width: int = 1280, height: int = 720) -> np.ndarray:
    bounds = [int(round(i * width / 3.0)) for i in range(4)]
    sheet = np.full((height, width, 3), 255, dtype=np.uint8)
    for i, panel in enumerate(panels):
        pw = bounds[i + 1] - bounds[i]
        sheet[:, bounds[i]:bounds[i + 1]] = cv2.resize(panel, (pw, height), interpolation=cv2.INTER_AREA)
    return sheet


def synthetic_view(key: str, width: int, height: int, touch_left: bool = False) -> np.ndarray:
    rgb = np.full((height, width, 3), 255, dtype=np.uint8)
    scale = height * 0.62
    bottom = int(round(height * 0.86))
    cx = width / 2.0
    if key in ("front", "back"):
        half = int(round(scale * 0.27))
        top = int(round(bottom - scale * 0.72))
        color = (182, 84, 66) if key == "front" else (68, 104, 178)
        rgb[top:bottom, int(cx) - half:int(cx) + half] = color
        # symmetric notch so front/back silhouettes stay mirrored and non-trivial
        rgb[top:top + int(scale * 0.12), int(cx) - half // 3:int(cx) + half // 3] = 255
    else:
        half = int(round(scale * 0.19))
        top = int(round(bottom - scale * 0.58))
        rgb[top:bottom, int(cx) - half:int(cx) + half] = (78, 158, 84)
    if touch_left:
        rgb[height // 4: height // 2, : max(12, width // 8)] = (40, 160, 120)
    return rgb


def compose_sheet(panels, width: int, height: int) -> np.ndarray:
    bounds = [int(round(i * width / 3.0)) for i in range(4)]
    sheet = np.full((height, width, 3), 255, dtype=np.uint8)
    for i, panel in enumerate(panels):
        pw = bounds[i + 1] - bounds[i]
        sheet[:, bounds[i]:bounds[i + 1]] = panel[:, :pw]
    return sheet


def pad_frame(inner: np.ndarray, width: int = 1280, height: int = 720,
              x: int | None = None, y: int | None = None,
              gray_max: int = 0) -> np.ndarray:
    ih, iw = inner.shape[:2]
    if x is None:
        x = (width - iw) // 2
    if y is None:
        y = (height - ih) // 2
    frame = np.zeros((height, width, 3), dtype=np.uint8)
    if gray_max > 0:
        rng = np.random.default_rng(7)
        noise = rng.integers(4, gray_max + 1, size=(height, width, 1), dtype=np.uint8)
        frame[:] = noise
    frame[y:y + ih, x:x + iw] = inner
    return frame


class ImportPaddingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        TMP_ROOT.mkdir(parents=True, exist_ok=True)
        cls.tmpdir = Path(tempfile.mkdtemp(prefix="import-padding-test-", dir=str(TMP_ROOT)))

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmpdir, ignore_errors=True)

    def setUp(self):
        self.case_dir = Path(tempfile.mkdtemp(prefix="case-", dir=str(self.tmpdir)))

    def _padded_individuals(self, gray_max=18, asymmetry=0, touch_left=False):
        inner_size = 720
        offsets = {
            "front": 280 + asymmetry,
            "left": 280,
            "back": 280 - asymmetry,
        }
        paths = {}
        for key in ("front", "left", "back"):
            inner = synthetic_view(key, inner_size, inner_size, touch_left=touch_left and key == "front")
            frame = pad_frame(inner, x=offsets[key], gray_max=gray_max)
            paths[key] = save_jpeg(self.case_dir / f"pad-{key}.jpg", frame, quality=82)
        return paths

    def test_real_vmaker_import_files_and_sheet(self):
        if shutil.which("ffmpeg") is None:
            self.skipTest("ffmpeg is not installed")
        source_dir = self.case_dir / "source"
        imported_dir = self.case_dir / "imported"
        source_dir.mkdir()
        imported_dir.mkdir()

        # Three distinct white-background 720x720 views, then the real vmaker
        # FIT_FRAME ffmpeg import path produces the padded 1280x720 JPEG files.
        raw_views = {}
        files = {}
        for key in ("front", "left", "back"):
            raw = synthetic_view(key, 720, 720)
            raw_views[key] = raw
            raw_path = save_jpeg(source_dir / f"raw-{key}.jpg", raw, quality=92)
            files[key] = vmaker_fit_frame(raw_path, imported_dir / f"fit-{key}.jpg")

        before = {key: hashlib.sha256(path.read_bytes()).hexdigest() for key, path in files.items()}
        views = load_views(args_ns(
            front=str(files["front"]), left=str(files["left"]), back=str(files["back"]),
        ))
        for key in ("front", "left", "back"):
            self.assertEqual(views[key].shape, (720, 720), key)
            self.assertGreater(views[key].y1 - views[key].y0, 100)
            self.assertNotEqual(views[key].x0, 0, key)
        self.assertFalse(any("贴边" in w for w in views.warnings))
        after = {key: hashlib.sha256(path.read_bytes()).hexdigest() for key, path in files.items()}
        self.assertEqual(before, after)

        # Compose the three 720x720 views into a 1280x720 sheet and run it through
        # the same ffmpeg FIT_FRAME JPEG import path.
        raw_sheet = save_jpeg(
            source_dir / "raw-sheet.jpg",
            compose_720_sheet([raw_views[k] for k in ("front", "left", "back")]),
            quality=90,
        )
        sheet = vmaker_fit_frame(raw_sheet, imported_dir / "fit-sheet.jpg")
        sheet_before = hashlib.sha256(sheet.read_bytes()).hexdigest()
        sheet_views = load_views(args_ns(sheet=str(sheet)))
        for key in ("front", "left", "back"):
            self.assertEqual(sheet_views[key].shape[0], 720)
            self.assertLessEqual(sheet_views[key].shape[1], 428)
        self.assertEqual(sheet_before, hashlib.sha256(sheet.read_bytes()).hexdigest())

    def test_pillarbox_jpeg_gray_and_slight_asymmetry(self):
        paths = self._padded_individuals(gray_max=22, asymmetry=2)
        views = load_views(args_ns(
            front=str(paths["front"]), left=str(paths["left"]), back=str(paths["back"]),
        ))
        for key in ("front", "left", "back"):
            self.assertEqual(views[key].shape, (720, 720), key)
            self.assertGreater(views[key].height, 200)

    def test_letterbox_sheet_and_three_panel_split(self):
        inner_h = 426
        inner_w = 1280
        bounds = [int(round(i * inner_w / 3.0)) for i in range(4)]
        panels = []
        for i, key in enumerate(("front", "left", "back")):
            pw = bounds[i + 1] - bounds[i]
            panels.append(synthetic_view(key, pw, inner_h))
        inner = compose_sheet(panels, inner_w, inner_h)
        frame = pad_frame(inner, y=148, gray_max=16)
        path = save_jpeg(self.case_dir / "letterbox-sheet.jpg", frame, quality=84)
        views = load_views(args_ns(sheet=str(path)))
        self.assertEqual(views["front"].shape[0], 426)
        self.assertEqual(views["left"].shape[0], 426)
        self.assertEqual(views["back"].shape[0], 426)
        self.assertEqual(views["front"].shape[1], 427)
        self.assertEqual(views["left"].shape[1], 426)
        self.assertEqual(views["back"].shape[1], 427)

    def test_valid_1280x720_and_other_sizes_are_unchanged(self):
        valid = compose_sheet(
            [synthetic_view(k, pw, 720) for k, pw in
             zip(("front", "left", "back"), (427, 426, 427))],
            1280, 720,
        )
        same = views_mod._strip_vmaker_padding(valid)
        self.assertIs(same, valid)
        self.assertTrue(np.array_equal(same, valid))

        # both axes padded is not a FIT_FRAME result; must stay untouched
        both = pad_frame(synthetic_view("front", 720, 360), y=180, gray_max=10)
        self.assertIs(views_mod._strip_vmaker_padding(both), both)

        # only 1280x720 is in scope
        other = np.zeros((700, 1280, 3), dtype=np.uint8)
        other[:, 280:1000] = 255
        self.assertIs(views_mod._strip_vmaker_padding(other), other)

        # unpadded valid sheet still loads with original geometry
        path = save_jpeg(self.case_dir / "valid-sheet.jpg", valid)
        views = load_views(args_ns(sheet=str(path)))
        self.assertEqual(views["front"].shape, (720, 427))
        self.assertEqual(views["left"].shape, (720, 426))

    def test_padded_touch_left_rejected_by_post_crop_white_check(self):
        paths = self._padded_individuals(gray_max=10, touch_left=True)
        with self.assertRaises(ReconError) as ctx:
            load_views(args_ns(
                front=str(paths["front"]), left=str(paths["left"]), back=str(paths["back"]),
            ))
        self.assertIn("贴边", ctx.exception.message)

    def test_existing_edge_duplicate_and_nonwhite_rules_preserved(self):
        # unpadded edge-touch still rejected
        edge = save_jpeg(self.case_dir / "edge.jpg", synthetic_view("front", 360, 360, touch_left=True))
        paths = self._padded_individuals()
        with self.assertRaises(ReconError) as ctx:
            load_views(args_ns(front=str(edge), left=str(paths["left"]), back=str(paths["back"])))
        self.assertIn("贴边", ctx.exception.message)

        # duplicate padded views still rejected
        dup = self._padded_individuals()
        shutil.copyfile(dup["front"], dup["left"])
        with self.assertRaises(ReconError) as ctx:
            load_views(args_ns(front=str(dup["front"]), left=str(dup["left"]), back=str(dup["back"])))
        self.assertIn("重复", ctx.exception.message)

        # non-white background still rejected
        gray = np.full((360, 360, 3), 228, dtype=np.uint8)
        gray[80:280, 120:240] = (120, 80, 60)
        gray_path = save_jpeg(self.case_dir / "gray.jpg", gray)
        good = {k: save_jpeg(self.case_dir / f"good-{k}.jpg", synthetic_view(k, 360, 360))
                for k in ("front", "left", "back")}
        with self.assertRaises(ReconError) as ctx:
            load_views(args_ns(front=str(gray_path), left=str(good["left"]), back=str(good["back"])))
        self.assertTrue("背景" in ctx.exception.message or "主体" in ctx.exception.message)


if __name__ == "__main__":
    unittest.main()
