"""Offline unit tests for engines/reconstruction/pixal.py.

No real model, no network, no user project/service is touched. Fake official
inference scripts and stub caches live in tmp/mvsolve/pixelcam-test-*.
"""

import ast
import contextlib
import copy
import io
import json
import math
import os
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

ENGINE_DIR = Path(__file__).resolve().parent
REPO_ROOT = ENGINE_DIR.parents[1]
sys.path.insert(0, str(ENGINE_DIR))

import pixal  # noqa: E402

STUB_MODULES = ("torch", "numpy", "PIL", "transformers", "o_voxel", "pixal3d", "natten")
CLEAR_ENV_KEYS = [
    "VMAKER_V5_PIXAL3D_ROOT",
    "VMAKER_V5_PIXAL3D_PYTHON",
    "VMAKER_V5_PIXAL3D_MODEL",
    "HF_HOME",
    "HF_HUB_CACHE",
    "HUGGINGFACE_HUB_CACHE",
    "TRANSFORMERS_CACHE",
    "HF_DATASETS_CACHE",
    "HF_XET_CACHE",
    "XDG_CACHE_HOME",
    "TORCH_HOME",
    "ATTN_BACKEND",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "NO_PROXY",
    "no_proxy",
    "TMPDIR",
    "TEMP",
    "TMP",
    "HOME",
    "FAKE_API_KEY",
    "MY_SECRET_TOKEN",
    "HF_TOKEN",
    "OPENAI_API_KEY",
]
VIEW_NAMES = ("front", "left", "back")
# Structure mirrored from upstream pipeline_mv.json: seven args.models entries
# whose values are filename prefixes under the snapshot, each needing a
# matching .json config and .safetensors weight file.
UPSTREAM_MODEL_PREFIXES = {
    "sparse_structure_flow_model": "ckpts/ss_flow_img_dit_1_3B_32_bf16_proj_finetune",
    "sparse_structure_decoder": "ckpts/ss_dec_conv3d_16l8_fp16",
    "shape_slat_flow_model_512": "ckpts/shape_flow_dit_1_3B_512",
    "shape_slat_flow_model_1024": "ckpts/shape_flow_dit_1_3B_1024",
    "shape_slat_decoder": "ckpts/shape_dec_conv3d_16l8_fp16",
    "tex_slat_flow_model_512": "ckpts/tex_flow_dit_1_3B_512",
    "tex_slat_decoder": "ckpts/tex_dec_conv3d_16l8_fp16",
}
SAFE_FAILURE_MSGS = {
    "Pixal3D 多视图重建失败",
    "Pixal3D 输出网格无效",
    "Pixal3D 多视图重建启动失败",
    "Pixal3D 多视图重建已取消",
}

FAKE_OK_SCRIPT = r'''
import argparse, json, os, struct, sys
from pathlib import Path

def png_info(path):
    data = path.read_bytes()[:33]
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        return None
    w = struct.unpack(">I", data[16:20])[0]
    h = struct.unpack(">I", data[20:24])[0]
    return {"w": w, "h": h, "bit_depth": data[24], "color_type": data[25]}

def glb(payload_obj):
    payload = json.dumps(payload_obj).encode("utf-8")
    while len(payload) % 4:
        payload += b" "
    total = 12 + 8 + len(payload)
    return struct.pack("<4sII", b"glTF", 2, total) + struct.pack("<II", len(payload), 0x4E4F534A) + payload

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--views_dir")
    parser.add_argument("--output")
    parser.add_argument("--num_views", type=int)
    parser.add_argument("--seed", type=int)
    parser.add_argument("--model_path")
    parser.add_argument("--config_file", default="pipeline_mv.json")
    parser.add_argument("--low_vram", action="store_true")
    parser.add_argument("--resolution", type=int)
    args = parser.parse_args()
    sys.stdout.write("[Pipeline] fake official Pixal3D multi-view run\n")
    views_dir = Path(args.views_dir)
    out = Path(args.output)
    capture = {
        "argv": sys.argv[1:],
        "cwd": os.getcwd(),
        "views_dir": str(views_dir),
        "output": str(out),
        "resolution": args.resolution,
        "low_vram": bool(args.low_vram),
        "num_views": args.num_views,
        "seed": args.seed,
        "model_path": args.model_path,
        "config_file": args.config_file,
        "env": {k: os.environ.get(k) for k in [
            "HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_DATASETS_OFFLINE",
            "HF_HUB_DISABLE_TELEMETRY", "ATTN_BACKEND", "HTTP_PROXY", "HTTPS_PROXY",
            "NO_PROXY", "PYTHONDONTWRITEBYTECODE", "HF_HOME", "HF_HUB_CACHE",
            "HUGGINGFACE_HUB_CACHE", "TORCH_HOME", "XDG_CACHE_HOME"]},
        "secret_present": {k: (k in os.environ) for k in [
            "FAKE_API_KEY", "MY_SECRET_TOKEN", "HF_TOKEN", "OPENAI_API_KEY",
            "AWS_SECRET_ACCESS_KEY", "MY_API_KEY"]},
        "transforms": json.loads((views_dir / "transforms.json").read_text()),
        "pngs": {name: png_info(views_dir / name) for name in [
            "view00_front.png", "view01_left.png", "view02_back.png"]},
    }
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(glb({
        "asset": {"version": "2.0"},
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0}}]}],
        "materials": [{"pbrMetallicRoughness": {"baseColorTexture": {"index": 0}}}],
        "extras": {"marker": "FAKE_PBR_MARKER"},
    }))
    (out.parent / "capture.json").write_text(json.dumps(capture))

if __name__ == "__main__":
    main()
'''

FAKE_FAIL_SCRIPT = r'''
import argparse, os, sys
from pathlib import Path
parser = argparse.ArgumentParser()
parser.add_argument("--views_dir")
parser.add_argument("--output")
parser.add_argument("--num_views")
parser.add_argument("--seed")
parser.add_argument("--model_path")
parser.add_argument("--config_file")
parser.add_argument("--low_vram", action="store_true")
parser.add_argument("--resolution")
args = parser.parse_args()
partial = Path(args.output)
partial.write_bytes(b"partial-unsafe-data")
secret = os.environ.get("FAKE_API_KEY", "no-secret-in-child")
sys.stdout.write("STDOUT_LEAK " + secret + " " + str(args.views_dir) + "\n")
sys.stderr.write("STDERR_LEAK " + secret + " token=should-not-return\n")
sys.exit(7)
'''

FAKE_NO_OUTPUT_SCRIPT = r'''
import argparse, sys
parser = argparse.ArgumentParser()
parser.add_argument("--views_dir")
parser.add_argument("--output")
parser.add_argument("--num_views")
parser.add_argument("--seed")
parser.add_argument("--model_path")
parser.add_argument("--config_file")
parser.add_argument("--low_vram", action="store_true")
parser.add_argument("--resolution")
args = parser.parse_args()
sys.stdout.write("pretend success without output\n")
'''

FAKE_BAD_GLB_SCRIPT = r'''
import argparse, sys
from pathlib import Path
parser = argparse.ArgumentParser()
parser.add_argument("--views_dir")
parser.add_argument("--output")
parser.add_argument("--num_views")
parser.add_argument("--seed")
parser.add_argument("--model_path")
parser.add_argument("--config_file")
parser.add_argument("--low_vram", action="store_true")
parser.add_argument("--resolution")
args = parser.parse_args()
Path(args.output).write_bytes(b"not a valid glb file at all")
'''

FAKE_NO_MESH_GLB_SCRIPT = r'''
import argparse, json, struct, sys
from pathlib import Path
parser = argparse.ArgumentParser()
parser.add_argument("--views_dir")
parser.add_argument("--output")
parser.add_argument("--num_views")
parser.add_argument("--seed")
parser.add_argument("--model_path")
parser.add_argument("--config_file")
parser.add_argument("--low_vram", action="store_true")
parser.add_argument("--resolution")
args = parser.parse_args()
payload = json.dumps({"asset": {"version": "2.0"}}).encode("utf-8")
while len(payload) % 4:
    payload += b" "
total = 12 + 8 + len(payload)
Path(args.output).write_bytes(
    struct.pack("<4sII", b"glTF", 2, total)
    + struct.pack("<II", len(payload), 0x4E4F534A)
    + payload
)
'''

FAKE_SYMLINK_GLB_SCRIPT = r'''
import argparse, json, os, struct, sys
from pathlib import Path
parser = argparse.ArgumentParser()
parser.add_argument("--views_dir")
parser.add_argument("--output")
parser.add_argument("--num_views")
parser.add_argument("--seed")
parser.add_argument("--model_path")
parser.add_argument("--config_file")
parser.add_argument("--low_vram", action="store_true")
parser.add_argument("--resolution")
args = parser.parse_args()
payload = json.dumps({"asset": {"version": "2.0"}, "meshes": [{"primitives": [{}]}]}).encode("utf-8")
while len(payload) % 4:
    payload += b" "
total = 12 + 8 + len(payload)
target = Path(args.output).parent / "real-target.glb"
target.write_bytes(struct.pack("<4sII", b"glTF", 2, total) + struct.pack("<II", len(payload), 0x4E4F534A) + payload)
out = Path(args.output)
try:
    out.unlink()
except OSError:
    pass
os.symlink(target, out)
'''

FAKE_SLEEP_SCRIPT = r'''
import argparse, json, os, subprocess, sys, time
from pathlib import Path
parser = argparse.ArgumentParser()
parser.add_argument("--views_dir")
parser.add_argument("--output")
parser.add_argument("--num_views")
parser.add_argument("--seed")
parser.add_argument("--model_path")
parser.add_argument("--config_file")
parser.add_argument("--low_vram", action="store_true")
parser.add_argument("--resolution")
args = parser.parse_args()
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
out = Path(args.output)
out.parent.mkdir(parents=True, exist_ok=True)
(out.parent / "pids.json").write_text(json.dumps({"parent": os.getpid(), "child": child.pid}))
time.sleep(60)
'''

FAKE_TREE_SLEEP_SCRIPT = r'''
import argparse, json, os, subprocess, sys, time
from pathlib import Path
parser = argparse.ArgumentParser()
parser.add_argument("--views_dir")
parser.add_argument("--output")
parser.add_argument("--num_views")
parser.add_argument("--seed")
parser.add_argument("--model_path")
parser.add_argument("--config_file")
parser.add_argument("--low_vram", action="store_true")
parser.add_argument("--resolution")
args = parser.parse_args()
grandchild = subprocess.Popen(
    [sys.executable, "-c", "import time; time.sleep(60)"],
    stdin=subprocess.DEVNULL,
)
out = Path(args.output)
out.parent.mkdir(parents=True, exist_ok=True)
(out.parent / "pids.json").write_text(json.dumps({
    "inference": os.getpid(),
    "grandchild": grandchild.pid,
    "pgid": os.getpgrp(),
    "ppid": os.getppid(),
}))
time.sleep(60)
'''


def make_rgba(height, width, box, color, mark_right=(255, 255, 0), mark_left=(0, 255, 255)):
    arr = np.zeros((height, width, 4), dtype=np.uint8)
    x0, y0, x1, y1 = box
    arr[y0:y1, x0:x1, :3] = color
    arr[y0:y1, x0:x1, 3] = 255
    arr[y0:y1, x1 - 3 : x1 - 1, :3] = mark_right
    arr[y0:y1, x0 + 1 : x0 + 3, :3] = mark_left
    return arr


def bbox_of(alpha, min_alpha=16):
    mask = alpha >= min_alpha
    ys, xs = np.where(mask)
    return int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1


def parse_glb_json(data):
    magic, version, length = struct.unpack("<4sII", data[:12])
    assert magic == b"glTF" and version == 2 and length == len(data)
    chunk_len, chunk_type = struct.unpack("<II", data[12:20])
    assert chunk_type == 0x4E4F534A
    return json.loads(data[20 : 20 + chunk_len].decode("utf-8"))


class PixalTest(unittest.TestCase):
    def setUp(self):
        base_tmp = REPO_ROOT / "tmp" / "mvsolve"
        base_tmp.mkdir(parents=True, exist_ok=True)
        self._tmp = tempfile.TemporaryDirectory(prefix="pixelcam-test-", dir=str(base_tmp))
        self.base = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    # ---- fixtures / env ------------------------------------------------
    def make_env(self, **overrides):
        env = {k: v for k, v in os.environ.items() if k not in CLEAR_ENV_KEYS}
        home = self.base / "home"
        home.mkdir(exist_ok=True)
        tmp = self.base / "tmp"
        tmp.mkdir(exist_ok=True)
        env["HOME"] = str(home)
        env["TMPDIR"] = str(tmp)
        env["XDG_CACHE_HOME"] = str(self.base / "xdg")
        env.update({k: str(v) for k, v in overrides.items()})
        return env

    @contextlib.contextmanager
    def patched_env(self, env):
        old = os.environ.copy()
        os.environ.clear()
        os.environ.update(env)
        try:
            yield
        finally:
            os.environ.clear()
            os.environ.update(old)

    def make_fake_root(self, script_source=None, name="pixal-root"):
        root = self.base / name
        if root.exists():
            shutil.rmtree(root)
        root.mkdir(parents=True)
        for mod in STUB_MODULES:
            (root / mod).mkdir(parents=True, exist_ok=True)
            (root / mod / "__init__.py").write_text("")
        src = script_source if script_source is not None else "# fake official --views_dir --output\n"
        (root / "inference_mv.py").write_text(src)
        return root

    def make_weights(self, prefix_style=False):
        hf_home = self.base / ("hf-prefix" if prefix_style else "hf")
        cache = hf_home / "hub"
        snap = cache / "models--TencentARC--Pixal3D" / "snapshots" / (
            "revprefix" if prefix_style else "revpixal"
        )
        prefix_files = {}
        if prefix_style:
            (snap / "ckpts").mkdir(parents=True, exist_ok=True)
            for prefix in UPSTREAM_MODEL_PREFIXES.values():
                json_path = snap / (prefix + ".json")
                weight_path = snap / (prefix + ".safetensors")
                json_path.write_text(json.dumps({"args": {}}))
                weight_path.write_bytes(b"W" * 64)
                prefix_files[prefix] = (json_path, weight_path)
            models = dict(UPSTREAM_MODEL_PREFIXES)
        else:
            (snap / "ckpts" / "ss_mv").mkdir(parents=True, exist_ok=True)
            (snap / "ckpts" / "ss_mv" / "model.safetensors").write_bytes(b"W" * 64)
            models = {"ss": "ckpts/ss_mv"}
        (snap / "pipeline_mv.json").write_text(json.dumps({"args": {"models": models}}))
        refs = cache / "models--TencentARC--Pixal3D" / "refs"
        refs.mkdir(parents=True, exist_ok=True)
        (refs / "main").write_text(("revprefix" if prefix_style else "revpixal") + "\n")
        dino = cache / "models--camenduru--dinov3-vitl16-pretrain-lvd1689m" / "snapshots" / "revdino"
        dino.mkdir(parents=True, exist_ok=True)
        (dino / "config.json").write_text("{}")
        (dino / "model.safetensors").write_bytes(b"D" * 64)
        torch_home = self.base / "torch"
        naf_repo = torch_home / "hub" / "valeoai_NAF_master"
        (naf_repo / "src" / "model").mkdir(parents=True, exist_ok=True)
        (naf_repo / "hubconf.py").write_text("dependencies = ['torch', 'natten']\n")
        (naf_repo / "src" / "model" / "naf.py").write_text("class NAF: pass\n")
        ck = torch_home / "hub" / "checkpoints"
        ck.mkdir(parents=True, exist_ok=True)
        (ck / "naf_release.pth").write_bytes(b"P" * 64)
        return {
            "hf_home": hf_home,
            "torch_home": torch_home,
            "snapshot": snap,
            "prefix_files": prefix_files,
            "dino_snapshot": dino,
            "naf_repo": naf_repo,
            "naf_ckpt": ck / "naf_release.pth",
        }

    def ready_fixture(self, script_source=FAKE_OK_SCRIPT):
        root = self.make_fake_root(script_source)
        weights = self.make_weights()
        env = self.make_env(
            VMAKER_V5_PIXAL3D_ROOT=root,
            VMAKER_V5_PIXAL3D_PYTHON=sys.executable,
            HF_HOME=weights["hf_home"],
            TORCH_HOME=weights["torch_home"],
        )
        return root, weights, env

    def make_views(self):
        return {
            "front": make_rgba(220, 160, (20, 30, 140, 200), (200, 40, 40)),
            "left": make_rgba(200, 100, (10, 20, 70, 190), (40, 160, 80)),
            "back": make_rgba(210, 140, (30, 40, 120, 200), (50, 70, 200)),
        }

    # ---- camera / transforms --------------------------------------------
    def test_camera_matrices_match_official_rig(self):
        meta = pixal.build_transforms()
        pixal.validate_transforms(meta)
        self.assertEqual([f["name"] for f in meta["frames"]], ["front", "left", "back"])
        self.assertEqual(
            [f["file_path"] for f in meta["frames"]],
            ["view00_front.png", "view01_left.png", "view02_back.png"],
        )
        self.assertAlmostEqual(meta["camera_angle_x"], math.radians(20.0), places=12)
        self.assertEqual(meta["mesh_scale"], 1.0)
        d = 1.1 * 0.5 / math.tan(math.radians(20.0) / 2.0)
        # Official example distance constant (assets/mv_images/example/transforms.json).
        self.assertAlmostEqual(d, 3.1192049980163574, places=7)

        front, left, back = (f["transform_matrix"] for f in meta["frames"])
        # Official canonical front frame (camera at (0, -d, 0), Z-up, looking +Y).
        self.assertEqual(front[0][:4], [1.0, 0.0, 0.0, 0.0])
        self.assertEqual(front[1][:3], [0.0, 0.0, -1.0])
        self.assertAlmostEqual(front[1][3], -d, places=9)
        self.assertEqual(front[1][:3], [0.0, 0.0, -1.0])
        self.assertEqual(front[2][:4], [0.0, 1.0, 0.0, 0.0])
        # Left view must be the -X side camera (official azim270), not +X.
        self.assertEqual(left, [
            [0.0, 0.0, -1.0, -d],
            [-1.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ])
        # Camera right axis for left view in Pixal Z-up is -Y == our +Z:
        # +Z points to image right, and det=+1 so nothing is mirrored.
        self.assertEqual([left[r][0] for r in range(3)], [0.0, -1.0, 0.0])
        self.assertEqual(back, [
            [-1.0, 0.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, d],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ])
        # Verify camera positions and look-at-origin direction.
        expected_positions = {
            "front": (0.0, -d, 0.0),
            "left": (-d, 0.0, 0.0),
            "back": (0.0, d, 0.0),
        }
        for frame in meta["frames"]:
            mat = frame["transform_matrix"]
            pos = (mat[0][3], mat[1][3], mat[2][3])
            for got, exp in zip(pos, expected_positions[frame["name"]]):
                self.assertAlmostEqual(got, exp, places=9)
            dist = math.sqrt(sum(v * v for v in pos))
            self.assertAlmostEqual(dist, d, places=9)
            # Camera backward axis (col 2) points toward the camera position.
            for r in range(3):
                self.assertAlmostEqual(pos[r] / dist, mat[r][2], places=9)

    def test_camera_validation_rejects_mismatch(self):
        meta = pixal.build_transforms()
        pixal.validate_transforms(meta)

        bad = copy.deepcopy(meta)
        bad["frames"][1], bad["frames"][2] = bad["frames"][2], bad["frames"][1]
        with self.assertRaises(ValueError):
            pixal.validate_transforms(bad)

        # Left camera on +X (azim090 style) is a camera mismatch.
        bad = copy.deepcopy(meta)
        d = pixal._CAMERA_DISTANCE
        bad["frames"][1]["transform_matrix"] = [
            [0.0, 0.0, 1.0, d],
            [1.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ]
        with self.assertRaises(ValueError):
            pixal.validate_transforms(bad)

        # Mirrored left view (det -1) must be rejected.
        bad = copy.deepcopy(meta)
        bad["frames"][1]["transform_matrix"][0][2] = 1.0
        bad["frames"][1]["transform_matrix"][1][0] = 1.0
        with self.assertRaises(ValueError):
            pixal.validate_transforms(bad)

        bad = copy.deepcopy(meta)
        bad["camera_angle_x"] = math.radians(30.0)
        with self.assertRaises(ValueError):
            pixal.validate_transforms(bad)

        bad = copy.deepcopy(meta)
        bad["frames"][0]["transform_matrix"][1][3] = 0.0
        with self.assertRaises(ValueError):
            pixal.validate_transforms(bad)

        with self.assertRaises(ValueError):
            pixal.validate_transforms({"frames": []})

    # ---- view normalization --------------------------------------------
    def test_prepare_views_same_scale_bottom_aligned_no_mirror(self):
        views = self.make_views()
        bboxes = {}
        for key in VIEW_NAMES:
            arr = views[key]
            x0, y0, x1, y1 = bbox_of(arr[..., 3])
            bboxes[key] = (x0, y0, x1, y1, x1 - x0, y1 - y0)
        max_dim = max(max(b[4], b[5]) for b in bboxes.values())
        scale = (1024 / 1.1) / max_dim
        baseline = 1024 - (1024 - 1024 / 1.1) / 2.0

        prepared = pixal.prepare_views(views)
        self.assertEqual(set(prepared.keys()), set(VIEW_NAMES))
        for key in VIEW_NAMES:
            canvas = prepared[key]
            self.assertEqual(canvas.shape, (1024, 1024, 4))
            self.assertEqual(canvas.dtype, np.uint8)
            # transparent background
            self.assertEqual(int(canvas[0, 0, 3]), 0)
            self.assertEqual(int(canvas[-1, -1, 3]), 0)
            self.assertTrue(np.all(canvas[canvas[..., 3] == 0][:, :3] == 0))
            x0, y0, x1, y1 = bbox_of(canvas[..., 3])
            bw, bh = x1 - x0, y1 - y0
            _, _, _, _, sbw, sbh = bboxes[key]
            self.assertLessEqual(abs(bw - sbw * scale), 8)
            self.assertLessEqual(abs(bh - sbh * scale), 8)
            # bottom aligned to central 1/1.1 baseline
            self.assertLessEqual(abs(y1 - baseline), 3)
            # horizontally centered
            self.assertLessEqual(abs(((x0 + x1) / 2.0) - 512.0), 3)
            # no content beyond the central 1/1.1 square (rounding slack)
            self.assertGreaterEqual(x0, 38)
            self.assertLessEqual(x1, 986)
            self.assertGreaterEqual(y0, 38)
            self.assertLessEqual(y1, 986)
            # no mirror: right marker stays right of left marker
            rgb = canvas[..., :3].astype(np.int32)
            right_mask = (rgb[..., 0] > 200) & (rgb[..., 1] > 200) & (rgb[..., 2] < 80) & (canvas[..., 3] >= 16)
            left_mask = (rgb[..., 0] < 80) & (rgb[..., 1] > 200) & (rgb[..., 2] > 200) & (canvas[..., 3] >= 16)
            self.assertTrue(right_mask.any())
            self.assertTrue(left_mask.any())
            right_x = float(np.where(right_mask)[1].mean())
            left_x = float(np.where(left_mask)[1].mean())
            self.assertGreater(right_x, 512.0)
            self.assertLess(left_x, 512.0)
            self.assertGreater(right_x - left_x, 100.0)

    def test_prepare_views_equal_shape_panels_preserve_relative_offset(self):
        shape = (256, 256)
        views = {
            "front": make_rgba(shape[0], shape[1], (40, 60, 200, 200), (200, 40, 40)),
            "left": make_rgba(shape[0], shape[1], (20, 60, 120, 200), (40, 160, 80)),
            "back": make_rgba(shape[0], shape[1], (100, 60, 240, 200), (50, 70, 200)),
        }
        max_dim = 160  # front width
        scale = (1024 / 1.1) / max_dim
        baseline = 1024 - (1024 - 1024 / 1.1) / 2.0
        prepared = pixal.prepare_views(views)
        centers = {}
        for key in VIEW_NAMES:
            canvas = prepared[key]
            x0, y0, x1, y1 = bbox_of(canvas[..., 3])
            self.assertGreaterEqual(x0, 38)
            self.assertLessEqual(x1, 986)
            self.assertLessEqual(abs(y1 - baseline), 3)
            centers[key] = (x0 + x1) / 2.0
        # All views share the same scale: back (140px wide) -> 140*scale.
        x0, _, x1, _ = bbox_of(prepared["back"][..., 3])
        self.assertLessEqual(abs((x1 - x0) - 140 * scale), 8)
        x0, _, x1, _ = bbox_of(prepared["left"][..., 3])
        self.assertLessEqual(abs((x1 - x0) - 100 * scale), 8)
        self.assertGreater(centers["back"], centers["front"])
        self.assertGreater(centers["front"], centers["left"])

    def test_prepare_views_rejects_invalid_inputs(self):
        views = self.make_views()

        missing = dict(views)
        missing.pop("left")
        with self.assertRaises(ValueError):
            pixal.prepare_views(missing)

        bad = dict(views)
        bad["front"] = views["front"].astype(np.float32)
        with self.assertRaises(ValueError):
            pixal.prepare_views(bad)

        bad = dict(views)
        bad["front"] = views["front"][..., :3].copy()
        with self.assertRaises(ValueError):
            pixal.prepare_views(bad)

        opaque = views["front"].copy()
        opaque[..., 3] = 255
        bad = dict(views)
        bad["front"] = opaque
        with self.assertRaises(ValueError):
            pixal.prepare_views(bad)

        empty = views["front"].copy()
        empty[..., 3] = 0
        bad = dict(views)
        bad["front"] = empty
        with self.assertRaises(ValueError):
            pixal.prepare_views(bad)

        tiny = np.zeros((4, 4, 4), dtype=np.uint8)
        bad = dict(views)
        bad["back"] = tiny
        with self.assertRaises(ValueError):
            pixal.prepare_views(bad)

        bad = dict(views)
        bad["front"] = views["front"].tolist()
        with self.assertRaises(ValueError):
            pixal.prepare_views(bad)

        with self.assertRaises(ValueError):
            pixal.prepare_views([views["front"]])

    def test_write_view_dataset_files(self):
        views = self.make_views()
        vdir = self.base / "views-check"
        meta = pixal.write_view_dataset(views, vdir)
        self.assertEqual(meta["frames"][0]["name"], "front")
        on_disk = json.loads((vdir / "transforms.json").read_text())
        pixal.validate_transforms(on_disk)
        for name in ("view00_front.png", "view01_left.png", "view02_back.png"):
            with Image.open(vdir / name) as img:
                self.assertEqual(img.mode, "RGBA")
                self.assertEqual(img.size, (1024, 1024))

    # ---- status preflight ----------------------------------------------
    def test_status_unavailable_cases(self):
        env = self.make_env()
        with self.patched_env(env):
            st = pixal.status()
            self.assertEqual(st, {"available": False, "reason": "未配置本机 Pixal3D 源码目录"})

        env = self.make_env(VMAKER_V5_PIXAL3D_ROOT="relative/path")
        with self.patched_env(env):
            st = pixal.status()
            self.assertFalse(st["available"])

        env = self.make_env(VMAKER_V5_PIXAL3D_ROOT=self.base / "missing-root")
        with self.patched_env(env):
            st = pixal.status()
            self.assertFalse(st["available"])
            self.assertNotIn(str(self.base), st["reason"])

        root = self.make_fake_root()
        # missing official script
        (root / "inference_mv.py").unlink()
        env = self.make_env(VMAKER_V5_PIXAL3D_ROOT=root, VMAKER_V5_PIXAL3D_PYTHON=sys.executable)
        with self.patched_env(env):
            self.assertFalse(pixal.status()["available"])

        # script without expected CLI markers
        root = self.make_fake_root("# unrelated script\n")
        env = self.make_env(VMAKER_V5_PIXAL3D_ROOT=root, VMAKER_V5_PIXAL3D_PYTHON=sys.executable)
        with self.patched_env(env):
            self.assertFalse(pixal.status()["available"])

        # script symlink escaping root
        outside = self.base / "outside.py"
        outside.write_text("# --views_dir --output\n")
        root = self.make_fake_root()
        (root / "inference_mv.py").unlink()
        os.symlink(outside, root / "inference_mv.py")
        env = self.make_env(VMAKER_V5_PIXAL3D_ROOT=root, VMAKER_V5_PIXAL3D_PYTHON=sys.executable)
        with self.patched_env(env):
            self.assertFalse(pixal.status()["available"])

        # missing python interpreter
        root = self.make_fake_root()
        env = self.make_env(VMAKER_V5_PIXAL3D_ROOT=root, VMAKER_V5_PIXAL3D_PYTHON=self.base / "no-python")
        with self.patched_env(env):
            self.assertFalse(pixal.status()["available"])

    def test_status_ready_and_offline_weight_checks(self):
        root, weights, env = self.ready_fixture()
        with self.patched_env(env):
            st = pixal.status()
            self.assertEqual(st, {"available": True})

        # Offline missing weights: no local caches at all.
        empty_env = self.make_env(
            VMAKER_V5_PIXAL3D_ROOT=root,
            VMAKER_V5_PIXAL3D_PYTHON=sys.executable,
            HF_HOME=self.base / "empty-hf",
            TORCH_HOME=self.base / "empty-torch",
        )
        with self.patched_env(empty_env):
            st = pixal.status()
            self.assertFalse(st["available"])
            self.assertIn("多视图模型权重", st["reason"])

        # missing pipeline_mv.json / weight file / malformed config
        cfg = weights["snapshot"] / "pipeline_mv.json"
        original_cfg = cfg.read_text()
        cfg.unlink()
        with self.patched_env(env):
            st = pixal.status()
            self.assertFalse(st["available"])
            self.assertIn("多视图模型权重", st["reason"])
        cfg.write_text("{broken json")
        with self.patched_env(env):
            self.assertFalse(pixal.status()["available"])
        cfg.write_text(json.dumps({"args": {"models": {"ss": "../escape"}}}))
        with self.patched_env(env):
            self.assertFalse(pixal.status()["available"])
        cfg.write_text(original_cfg)
        weight_file = weights["snapshot"] / "ckpts" / "ss_mv" / "model.safetensors"
        weight_file.write_bytes(b"")
        with self.patched_env(env):
            self.assertFalse(pixal.status()["available"])
        weight_file.write_bytes(b"W" * 64)

        # missing DINOv3 cache
        dino_cfg = weights["dino_snapshot"] / "config.json"
        original_dino = dino_cfg.read_text()
        dino_cfg.unlink()
        with self.patched_env(env):
            st = pixal.status()
            self.assertFalse(st["available"])
            self.assertIn("DINOv3", st["reason"])
        dino_cfg.write_text(original_dino)

        # missing NAF checkpoint and repo
        ckpt_bytes = weights["naf_ckpt"].read_bytes()
        weights["naf_ckpt"].unlink()
        with self.patched_env(env):
            st = pixal.status()
            self.assertFalse(st["available"])
            self.assertIn("NAF", st["reason"])
        weights["naf_ckpt"].write_bytes(ckpt_bytes)
        hubconf = weights["naf_repo"] / "hubconf.py"
        hubconf.unlink()
        with self.patched_env(env):
            st = pixal.status()
            self.assertFalse(st["available"])
            self.assertIn("NAF", st["reason"])
        hubconf.write_text("dependencies = ['torch', 'natten']\n")
        with self.patched_env(env):
            self.assertEqual(pixal.status(), {"available": True})

        # missing python dependency via lightweight probe wrapper
        wrapper = self.base / "fake-python"
        wrapper.write_text(
            "#!/bin/sh\n"
            "for a in \"$@\"; do\n"
            "  if [ \"$a\" = \"-c\" ]; then\n"
            "    printf '%s\\n' '{\"torch\": true, \"numpy\": true, \"PIL\": true, \"transformers\": true, \"o_voxel\": true, \"pixal3d\": true, \"natten\": false}'\n"
            "    exit 0\n"
            "  fi\n"
            "done\n"
            "exit 1\n"
        )
        wrapper.chmod(0o755)
        dep_env = dict(env)
        dep_env["VMAKER_V5_PIXAL3D_PYTHON"] = str(wrapper)
        with self.patched_env(dep_env):
            st = pixal.status()
            self.assertFalse(st["available"])
            self.assertIn("依赖", st["reason"])

        # explicit local model override dir
        override_env = self.make_env(
            VMAKER_V5_PIXAL3D_ROOT=root,
            VMAKER_V5_PIXAL3D_PYTHON=sys.executable,
            HF_HOME=weights["hf_home"],
            TORCH_HOME=weights["torch_home"],
            VMAKER_V5_PIXAL3D_MODEL=weights["snapshot"],
        )
        with self.patched_env(override_env):
            self.assertEqual(pixal.status(), {"available": True})

    def test_status_accepts_upstream_prefix_pair_weights(self):
        root = self.make_fake_root()
        weights = self.make_weights(prefix_style=True)
        env = self.make_env(
            VMAKER_V5_PIXAL3D_ROOT=root,
            VMAKER_V5_PIXAL3D_PYTHON=sys.executable,
            HF_HOME=weights["hf_home"],
            TORCH_HOME=weights["torch_home"],
        )
        with self.patched_env(env):
            self.assertEqual(pixal.status(), {"available": True})
        self.assertTrue(pixal._valid_model_snapshot(weights["snapshot"]))
        self.assertEqual(len(weights["prefix_files"]), 7)

        # Explicit local model directory override also accepts prefix pairs.
        override_env = self.make_env(
            VMAKER_V5_PIXAL3D_ROOT=root,
            VMAKER_V5_PIXAL3D_PYTHON=sys.executable,
            HF_HOME=weights["hf_home"],
            TORCH_HOME=weights["torch_home"],
            VMAKER_V5_PIXAL3D_MODEL=weights["snapshot"],
        )
        with self.patched_env(override_env):
            self.assertEqual(pixal.status(), {"available": True})

        # Upstream HF cache snapshots are symlinks into blobs; both pair files
        # must resolve to readable regular files.
        snap = weights["snapshot"]
        prefix = UPSTREAM_MODEL_PREFIXES["sparse_structure_decoder"]
        blobs = snap.parents[1] / "blobs"
        blobs.mkdir(parents=True, exist_ok=True)
        for suffix in (".json", ".safetensors"):
            link = snap / (prefix + suffix)
            blob = blobs / ("blob-" + prefix.rsplit("/", 1)[-1] + suffix)
            shutil.move(str(link), str(blob))
            os.symlink(blob, link)
        with self.patched_env(env):
            self.assertEqual(pixal.status(), {"available": True})

    def test_status_rejects_incomplete_or_empty_prefix_pair(self):
        root = self.make_fake_root()
        weights = self.make_weights(prefix_style=True)
        env = self.make_env(
            VMAKER_V5_PIXAL3D_ROOT=root,
            VMAKER_V5_PIXAL3D_PYTHON=sys.executable,
            HF_HOME=weights["hf_home"],
            TORCH_HOME=weights["torch_home"],
        )
        prefix = UPSTREAM_MODEL_PREFIXES["sparse_structure_decoder"]
        json_path, weight_path = weights["prefix_files"][prefix]
        for suffix, path in ((".json", json_path), (".safetensors", weight_path)):
            for label, mutate in (
                ("missing", lambda p=path: p.unlink()),
                ("empty", lambda p=path: p.write_bytes(b"")),
            ):
                with self.subTest(file=suffix, defect=label):
                    original = path.read_bytes() if path.exists() else None
                    if original is None:
                        # Recreate from the paired fixture for repeated runs.
                        raise AssertionError("pair file missing before mutation")
                    mutate()
                    try:
                        with self.patched_env(env):
                            st = pixal.status()
                        self.assertFalse(st["available"])
                        self.assertIn("多视图模型权重", st["reason"])
                        self.assertFalse(pixal._valid_model_snapshot(weights["snapshot"]))
                    finally:
                        path.write_bytes(original)
        with self.patched_env(env):
            self.assertEqual(pixal.status(), {"available": True})

        # A directory that only contains config JSON has no weight files.
        bare = self.base / "bare-snapshot"
        snap = weights["snapshot"]
        shutil.copytree(snap, bare)
        for p in UPSTREAM_MODEL_PREFIXES.values():
            (bare / (p + ".safetensors")).unlink()
            (bare / (p + ".json")).write_text("{}")
        self.assertFalse(pixal._valid_model_snapshot(bare))

        # Prefix-style entry paired with .json only (no .safetensors) fails.
        pair_only_json = self.base / "pair-json-only"
        shutil.copytree(snap, pair_only_json)
        (pair_only_json / (prefix + ".safetensors")).unlink()
        self.assertFalse(pixal._valid_model_snapshot(pair_only_json))

    def test_naf_cache_path_matches_torch_hub_layout(self):
        torch_home = self.base / "torch-home"
        xdg = self.base / "xdg-home"
        home = self.base / "user-home"
        for root_dir in (torch_home / "hub", xdg / "torch" / "hub", home / ".cache" / "torch" / "hub"):
            repo = root_dir / "valeoai_NAF_main"
            (repo / "src" / "model").mkdir(parents=True, exist_ok=True)
            (repo / "hubconf.py").write_text("dependencies = ['torch']\n")
            (repo / "src" / "model" / "naf.py").write_text("class NAF: pass\n")
            ck = root_dir / "checkpoints"
            ck.mkdir(parents=True, exist_ok=True)
            (ck / "naf_release.pth").write_bytes(b"P" * 64)

        env = self.make_env(TORCH_HOME=torch_home, XDG_CACHE_HOME=xdg, HOME=home)
        with self.patched_env(env):
            self.assertEqual(pixal._torch_hub_dir(), torch_home / "hub")
            self.assertTrue(pixal._has_naf_cache())

        env = self.make_env(TORCH_HOME="", XDG_CACHE_HOME=xdg, HOME=home)
        with self.patched_env(env):
            self.assertEqual(pixal._torch_hub_dir(), xdg / "torch" / "hub")
            self.assertTrue(pixal._has_naf_cache())
            child = pixal._child_env()
            self.assertEqual(child.get("XDG_CACHE_HOME"), str(xdg))
            self.assertEqual(child.get("HTTP_PROXY"), "http://127.0.0.1:9")
            self.assertEqual(child.get("HTTPS_PROXY"), "http://127.0.0.1:9")
            self.assertEqual(child.get("NO_PROXY"), "")

        env = self.make_env(TORCH_HOME="", XDG_CACHE_HOME="", HOME=home)
        with self.patched_env(env):
            self.assertEqual(pixal._torch_hub_dir(), home / ".cache" / "torch" / "hub")
            self.assertTrue(pixal._has_naf_cache())
            child = pixal._child_env()
            self.assertEqual(child.get("HOME"), str(home))
            self.assertNotIn("GITHUB_TOKEN", child)
            self.assertNotIn("HF_TOKEN", child)

        # Incomplete cache repo or checkpoint must fail preflight offline.
        env = self.make_env(TORCH_HOME=torch_home, XDG_CACHE_HOME=xdg, HOME=home)
        with self.patched_env(env):
            (torch_home / "hub" / "valeoai_NAF_main" / "src" / "model" / "naf.py").unlink()
            self.assertFalse(pixal._has_naf_cache())
            (torch_home / "hub" / "valeoai_NAF_main" / "src" / "model" / "naf.py").write_text("class NAF: pass\n")
            self.assertTrue(pixal._has_naf_cache())
            (torch_home / "hub" / "checkpoints" / "naf_release.pth").unlink()
            self.assertFalse(pixal._has_naf_cache())

    def test_status_does_not_import_heavy_modules(self):
        tree = ast.parse((ENGINE_DIR / "pixal.py").read_text(encoding="utf-8"))
        forbidden = {"numpy", "PIL", "torch", "requests", "urllib", "socket", "http", "huggingface_hub"}
        top_level_imports = [
            node for node in tree.body if isinstance(node, (ast.Import, ast.ImportFrom))
        ]
        self.assertTrue(top_level_imports)
        for node in top_level_imports:
            if isinstance(node, ast.Import):
                for alias in node.names:
                    self.assertNotIn(alias.name.split(".")[0], forbidden)
            elif node.module:
                self.assertNotIn(node.module.split(".")[0], forbidden)

        root, weights, env = self.ready_fixture()
        code = (
            "import json, sys\n"
            f"sys.path.insert(0, {str(ENGINE_DIR)!r})\n"
            "import pixal\n"
            "st = pixal.status()\n"
            "heavy = [m for m in ['torch','numpy','PIL','transformers','o_voxel','pixal3d','natten'] if m in sys.modules]\n"
            "print(json.dumps({'status': st, 'heavy': heavy}))\n"
        )
        proc = subprocess.run(
            [sys.executable, "-B", "-c", code],
            cwd=str(REPO_ROOT),
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertEqual(data["status"], {"available": True})
        self.assertEqual(data["heavy"], [])

    # ---- reconstruct subprocess contract -------------------------------
    def test_reconstruct_calls_official_cli_with_safe_contract(self):
        root, weights, env = self.ready_fixture(FAKE_OK_SCRIPT)
        env.update(
            FAKE_API_KEY="topsecret-abc",
            MY_SECRET_TOKEN="token-xyz",
            HF_TOKEN="hf-secret",
            OPENAI_API_KEY="sk-secret",
            AWS_SECRET_ACCESS_KEY="aws-secret",
            MY_API_KEY="my-key-secret",
            HF_HUB_CACHE=str(weights["hf_home"] / "hub"),
        )
        views = self.make_views()
        out = self.base / "out-low" / "result.glb"
        stdout_buf, stderr_buf = io.StringIO(), io.StringIO()
        with self.patched_env(env):
            with contextlib.redirect_stdout(stdout_buf), contextlib.redirect_stderr(stderr_buf):
                ret = pixal.reconstruct(views, "low", out)
        self.assertIsNone(ret)
        self.assertEqual(stdout_buf.getvalue(), "")
        self.assertEqual(stderr_buf.getvalue(), "")
        self.assertTrue(out.is_file())
        doc = parse_glb_json(out.read_bytes())
        self.assertEqual(doc["extras"]["marker"], "FAKE_PBR_MARKER")
        self.assertIn("materials", doc)

        capture = json.loads((out.parent / "capture.json").read_text())
        # Fixed official script path, absolute views dir under TMPDIR workdir.
        self.assertEqual(capture["low_vram"], True)
        self.assertEqual(capture["resolution"], 1024)
        self.assertEqual(capture["num_views"], 3)
        self.assertEqual(capture["seed"], 42)
        self.assertEqual(Path(capture["model_path"]), weights["snapshot"])
        self.assertEqual(capture["config_file"], "pipeline_mv.json")
        self.assertNotEqual(capture["output"], str(out))
        self.assertTrue(capture["output"].endswith(".part.glb"))
        self.assertFalse(Path(capture["output"]).exists())
        self.assertEqual(list(out.parent.glob(".pixal-*")), [])
        # views dir and cwd are isolated temp dirs, gone afterwards.
        self.assertTrue(Path(capture["views_dir"]).is_absolute())
        self.assertFalse(Path(capture["views_dir"]).exists())
        self.assertFalse(Path(capture["cwd"]).exists())
        self.assertEqual(Path(capture["cwd"]).parent, self.base / "tmp")
        self.assertNotEqual(Path(capture["cwd"]), root)
        self.assertEqual(
            capture["argv"],
            [
                "--views_dir",
                capture["views_dir"],
                "--output",
                capture["output"],
                "--num_views",
                "3",
                "--seed",
                "42",
                "--low_vram",
                "--resolution",
                "1024",
                "--model_path",
                str(weights["snapshot"]),
            ],
        )
        # offline environment and no credentials forwarded
        self.assertEqual(capture["env"]["HF_HUB_OFFLINE"], "1")
        self.assertEqual(capture["env"]["TRANSFORMERS_OFFLINE"], "1")
        self.assertEqual(capture["env"]["HF_DATASETS_OFFLINE"], "1")
        self.assertEqual(capture["env"]["HF_HUB_DISABLE_TELEMETRY"], "1")
        self.assertEqual(capture["env"]["ATTN_BACKEND"], "sdpa")
        self.assertEqual(capture["env"]["HTTP_PROXY"], "http://127.0.0.1:9")
        self.assertEqual(capture["env"]["HTTPS_PROXY"], "http://127.0.0.1:9")
        self.assertEqual(capture["env"]["NO_PROXY"], "")
        self.assertEqual(capture["env"]["PYTHONDONTWRITEBYTECODE"], "1")
        self.assertEqual(capture["env"]["HF_HUB_CACHE"], str(weights["hf_home"] / "hub"))
        self.assertEqual(capture["env"]["HF_HOME"], str(weights["hf_home"]))
        self.assertEqual(capture["env"]["TORCH_HOME"], str(weights["torch_home"]))
        self.assertTrue(all(v is False for v in capture["secret_present"].values()))
        # transforms & views written into dataset directory
        pixal.validate_transforms(capture["transforms"])
        self.assertEqual(
            [f["name"] for f in capture["transforms"]["frames"]],
            ["front", "left", "back"],
        )
        for name in ("view00_front.png", "view01_left.png", "view02_back.png"):
            self.assertEqual(
                capture["pngs"][name],
                {"w": 1024, "h": 1024, "bit_depth": 8, "color_type": 6},
            )

        # detail high uses 1536 resolution while staying in low-VRAM mode
        out_high = self.base / "out-high" / "result.glb"
        with self.patched_env(env):
            pixal.reconstruct(views, "high", out_high, cancel=None)
        capture_high = json.loads((out_high.parent / "capture.json").read_text())
        self.assertEqual(capture_high["resolution"], 1536)
        self.assertEqual(capture_high["low_vram"], True)
        self.assertEqual(capture_high["seed"], 42)

    def test_reconstruct_rejects_bad_detail_and_output_dir(self):
        views = self.make_views()
        with self.assertRaises(ValueError):
            pixal.reconstruct(views, "extreme", self.base / "x.glb")
        with self.assertRaises(ValueError):
            pixal.reconstruct(views, None, self.base / "x.glb")
        out_dir = self.base / "is-a-dir"
        out_dir.mkdir()
        with self.assertRaises(ValueError):
            pixal.reconstruct(views, "low", out_dir)

    def test_reconstruct_does_not_spawn_when_preflight_unavailable(self):
        marker = self.base / "ran.marker"
        script = (
            "# --views_dir --output\n"
            "from pathlib import Path\n"
            f"Path({str(marker)!r}).write_text('ran')\n"
        )
        root = self.make_fake_root(script)
        empty_hf = self.base / "empty-hf"
        empty_hf.mkdir()
        env = self.make_env(
            VMAKER_V5_PIXAL3D_ROOT=root,
            VMAKER_V5_PIXAL3D_PYTHON=sys.executable,
            HF_HOME=empty_hf,
            TORCH_HOME=self.base / "empty-torch",
        )
        out = self.base / "blocked" / "result.glb"
        with self.patched_env(env):
            with self.assertRaises(RuntimeError) as ctx:
                pixal.reconstruct(self.make_views(), "low", out)
        msg = str(ctx.exception)
        self.assertIn("不可用", msg)
        self.assertIn("权重", msg)
        self.assertNotIn(str(self.base), msg)
        self.assertFalse(marker.exists())
        self.assertFalse(out.exists())

        with self.patched_env(self.make_env()):
            with self.assertRaises(RuntimeError) as ctx:
                pixal.reconstruct(self.make_views(), "low", out)
        self.assertNotIn(str(self.base), str(ctx.exception))

    def test_reconstruct_failure_is_safe_and_atomic(self):
        root, weights, env = self.ready_fixture(FAKE_FAIL_SCRIPT)
        env.update(FAKE_API_KEY="topsecret-abc")
        out = self.base / "fail-out" / "result.glb"
        out.parent.mkdir(parents=True)
        out.write_bytes(b"ORIGINAL-CONTENT")
        with self.patched_env(env):
            with self.assertRaises(RuntimeError) as ctx:
                pixal.reconstruct(self.make_views(), "low", out)
        msg = str(ctx.exception)
        self.assertIn(msg, SAFE_FAILURE_MSGS)
        for forbidden in ("topsecret-abc", "should-not-return", "LEAK", str(self.base), "no-secret-in-child"):
            self.assertNotIn(forbidden, msg)
        self.assertEqual(out.read_bytes(), b"ORIGINAL-CONTENT")
        self.assertEqual(list(out.parent.glob(".pixal-*")), [])

    def test_reconstruct_rejects_missing_or_invalid_glb(self):
        for script, label in (
            (FAKE_NO_OUTPUT_SCRIPT, "no-output"),
            (FAKE_BAD_GLB_SCRIPT, "bad-glb"),
            (FAKE_NO_MESH_GLB_SCRIPT, "no-mesh"),
            (FAKE_SYMLINK_GLB_SCRIPT, "symlink"),
        ):
            with self.subTest(label=label):
                root = self.make_fake_root(script, name=f"root-{label}")
                weights = self.make_weights()
                env = self.make_env(
                    VMAKER_V5_PIXAL3D_ROOT=root,
                    VMAKER_V5_PIXAL3D_PYTHON=sys.executable,
                    HF_HOME=weights["hf_home"],
                    TORCH_HOME=weights["torch_home"],
                )
                out = self.base / f"out-{label}" / "result.glb"
                with self.patched_env(env):
                    with self.assertRaises(RuntimeError) as ctx:
                        pixal.reconstruct(self.make_views(), "low", out)
                self.assertEqual(str(ctx.exception), "Pixal3D 输出网格无效")
                self.assertFalse(out.exists())
                self.assertEqual(list(out.parent.glob(".pixal-*")), [])

    def _pid_alive(self, pid):
        try:
            os.kill(pid, 0)
            return True
        except ProcessLookupError:
            return False
        except PermissionError:
            return True

    def test_reconstruct_cancel_before_start_does_not_spawn(self):
        marker = self.base / "cancel-early.marker"
        script = (
            "# --views_dir --output\n"
            "from pathlib import Path\n"
            f"Path({str(marker)!r}).write_text('ran')\n"
        )
        root = self.make_fake_root(script)
        weights = self.make_weights()
        env = self.make_env(
            VMAKER_V5_PIXAL3D_ROOT=root,
            VMAKER_V5_PIXAL3D_PYTHON=sys.executable,
            HF_HOME=weights["hf_home"],
            TORCH_HOME=weights["torch_home"],
        )
        out = self.base / "cancel-early" / "result.glb"
        cancel = threading.Event()
        cancel.set()
        with self.patched_env(env):
            with self.assertRaises(RuntimeError) as ctx:
                pixal.reconstruct(self.make_views(), "low", out, cancel=cancel)
        self.assertIn("取消", str(ctx.exception))
        self.assertFalse(marker.exists())
        self.assertFalse(out.exists())

    def test_reconstruct_cancellation_terminates_process_group(self):
        root, weights, env = self.ready_fixture(FAKE_SLEEP_SCRIPT)
        out = self.base / "cancel-out" / "result.glb"
        cancel = threading.Event()
        holder = {}

        def worker():
            try:
                pixal.reconstruct(self.make_views(), "low", out, cancel=cancel)
                holder["exc"] = None
            except BaseException as exc:  # noqa: BLE001
                holder["exc"] = exc

        with self.patched_env(env):
            thread = threading.Thread(target=worker)
            thread.start()
            pids_file = out.parent / "pids.json"
            deadline = time.time() + 10.0
            while time.time() < deadline and not pids_file.exists():
                time.sleep(0.05)
            self.assertTrue(pids_file.exists(), "fake inference did not start")
            pids = json.loads(pids_file.read_text())
            try:
                cancel.set()
                thread.join(timeout=10.0)
                self.assertFalse(thread.is_alive())
                self.assertIsInstance(holder.get("exc"), RuntimeError)
                self.assertIn("取消", str(holder["exc"]))
                self.assertNotIn(str(self.base), str(holder["exc"]))
                self.assertFalse(out.exists())
                deadline = time.time() + 5.0
                while time.time() < deadline and any(self._pid_alive(p) for p in pids.values()):
                    time.sleep(0.05)
                for pid in pids.values():
                    self.assertFalse(self._pid_alive(pid), f"process {pid} still alive")
            finally:
                for pid in pids.values():
                    try:
                        os.kill(pid, signal.SIGKILL)
                    except OSError:
                        pass

    def _wait_dead(self, pids, timeout=5.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if not any(self._pid_alive(pid) for pid in pids):
                return True
            time.sleep(0.05)
        return not any(self._pid_alive(pid) for pid in pids)

    def test_inference_child_inherits_outer_process_group(self):
        root, weights, env = self.ready_fixture(FAKE_TREE_SLEEP_SCRIPT)
        out = self.base / "group-inherit" / "result.glb"
        cancel = threading.Event()
        holder = {}

        def worker():
            try:
                pixal.reconstruct(self.make_views(), "low", out, cancel=cancel)
                holder["exc"] = None
            except BaseException as exc:  # noqa: BLE001
                holder["exc"] = exc

        with self.patched_env(env):
            thread = threading.Thread(target=worker)
            thread.start()
            pids_file = out.parent / "pids.json"
            deadline = time.time() + 10.0
            while time.time() < deadline and not pids_file.exists():
                time.sleep(0.05)
            self.assertTrue(pids_file.exists(), "fake inference did not start")
            pids = json.loads(pids_file.read_text())
            try:
                # No start_new_session: inference stays in the group that the
                # host created for our process, so host killpg reaches it.
                self.assertEqual(pids["pgid"], os.getpgrp())
                self.assertEqual(pids["ppid"], os.getpid())
                cancel.set()
                thread.join(timeout=10.0)
                self.assertFalse(thread.is_alive())
                self.assertIsInstance(holder.get("exc"), RuntimeError)
                self.assertIn("取消", str(holder["exc"]))
                self.assertTrue(
                    self._wait_dead([pids["inference"], pids["grandchild"]]),
                    f"descendants still alive: {pids}",
                )
            finally:
                for pid in (pids["inference"], pids["grandchild"]):
                    try:
                        os.kill(pid, signal.SIGKILL)
                    except OSError:
                        pass

    def test_cancel_kills_descendants_but_spares_group_siblings(self):
        root, weights, env = self.ready_fixture(FAKE_TREE_SLEEP_SCRIPT)
        out = self.base / "cancel-siblings" / "result.glb"
        sibling = subprocess.Popen(
            [sys.executable, "-c", "import time; time.sleep(60)"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            self.assertEqual(os.getpgid(sibling.pid), os.getpgrp())
            cancel = threading.Event()
            holder = {}

            def worker():
                try:
                    pixal.reconstruct(self.make_views(), "low", out, cancel=cancel)
                    holder["exc"] = None
                except BaseException as exc:  # noqa: BLE001
                    holder["exc"] = exc

            with self.patched_env(env):
                thread = threading.Thread(target=worker)
                thread.start()
                pids_file = out.parent / "pids.json"
                deadline = time.time() + 10.0
                while time.time() < deadline and not pids_file.exists():
                    time.sleep(0.05)
                self.assertTrue(pids_file.exists(), "fake inference did not start")
                pids = json.loads(pids_file.read_text())
                try:
                    cancel.set()
                    thread.join(timeout=10.0)
                    self.assertFalse(thread.is_alive())
                    self.assertIsInstance(holder.get("exc"), RuntimeError)
                    self.assertIn("取消", str(holder["exc"]))
                    self.assertTrue(
                        self._wait_dead([pids["inference"], pids["grandchild"]]),
                        f"descendants still alive: {pids}",
                    )
                    # Python-local cancel must not signal its own group.
                    self.assertIsNone(sibling.poll())
                    self.assertTrue(self._pid_alive(sibling.pid))
                finally:
                    for pid in (pids["inference"], pids["grandchild"]):
                        try:
                            os.kill(pid, signal.SIGKILL)
                        except OSError:
                            pass
        finally:
            try:
                sibling.kill()
                sibling.wait(timeout=5)
            except (OSError, subprocess.SubprocessError):
                pass

    def test_outer_killpg_reaches_inference_and_grandchildren(self):
        root, weights, env = self.ready_fixture(FAKE_TREE_SLEEP_SCRIPT)
        out = self.base / "outer-killpg" / "result.glb"
        views = self.make_views()
        for key in VIEW_NAMES:
            Image.fromarray(views[key]).save(self.base / f"view-{key}.png")
        wrapper = self.base / "run_pixal_wrapper.py"
        wrapper.write_text(
            "import sys\n"
            "from pathlib import Path\n"
            f"sys.path.insert(0, {str(ENGINE_DIR)!r})\n"
            "import numpy as np\n"
            "from PIL import Image\n"
            "import pixal\n"
            "views = {}\n"
            f"base = Path({str(self.base)!r})\n"
            "for key in ('front', 'left', 'back'):\n"
            "    views[key] = np.array(Image.open(base / f'view-{key}.png'))\n"
            f"pixal.reconstruct(views, 'low', Path({str(out)!r}))\n",
            encoding="utf-8",
        )
        # Simulate Node: detached/session leader owning the process group.
        outer = subprocess.Popen(
            [sys.executable, "-B", str(wrapper)],
            cwd=str(REPO_ROOT),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        pids = None
        try:
            pids_file = out.parent / "pids.json"
            deadline = time.time() + 10.0
            while time.time() < deadline and not pids_file.exists():
                time.sleep(0.05)
            self.assertTrue(pids_file.exists(), "fake inference did not start")
            pids = json.loads(pids_file.read_text())
            self.assertEqual(pids["pgid"], outer.pid)
            self.assertEqual(os.getpgid(pids["inference"]), outer.pid)
            self.assertEqual(os.getpgid(pids["grandchild"]), outer.pid)
            os.killpg(outer.pid, signal.SIGKILL)
            outer.wait(timeout=5)
            self.assertTrue(
                self._wait_dead([pids["inference"], pids["grandchild"]]),
                f"descendants survived outer killpg: {pids}",
            )
        finally:
            try:
                outer.kill()
            except OSError:
                pass
            try:
                outer.wait(timeout=5)
            except (OSError, subprocess.SubprocessError):
                pass
            if pids is not None:
                for pid in (pids["inference"], pids["grandchild"]):
                    try:
                        os.kill(pid, signal.SIGKILL)
                    except OSError:
                        pass

    def test_child_env_allowlist_excludes_secrets_and_keeps_cache_dirs(self):
        base_env = {
            "PATH": "/usr/bin",
            "HOME": "/home/x",
            "HF_HUB_CACHE": "/cache/hf-hub",
            "HUGGINGFACE_HUB_CACHE": "/cache/hf-legacy",
            "HF_HOME": "/cache/hf-home",
            "HF_TOKEN": "hf-secret-token",
            "HUGGINGFACE_HUB_TOKEN": "hf-secret-2",
            "OPENAI_API_KEY": "sk-secret",
            "AWS_SECRET_ACCESS_KEY": "aws-secret",
            "MY_API_KEY": "my-secret",
            "VMAKER_V5_PIXAL3D_ROOT": "/opt/pixal",
        }
        with self.patched_env(base_env):
            child_env = pixal._child_env()
        self.assertEqual(child_env.get("HF_HUB_CACHE"), "/cache/hf-hub")
        self.assertEqual(child_env.get("HUGGINGFACE_HUB_CACHE"), "/cache/hf-legacy")
        self.assertEqual(child_env.get("HF_HOME"), "/cache/hf-home")
        self.assertEqual(child_env.get("HF_HUB_OFFLINE"), "1")
        self.assertEqual(child_env.get("TRANSFORMERS_OFFLINE"), "1")
        for key in ("HF_TOKEN", "HUGGINGFACE_HUB_TOKEN", "OPENAI_API_KEY", "AWS_SECRET_ACCESS_KEY", "MY_API_KEY"):
            self.assertNotIn(key, child_env)
        for key, value in base_env.items():
            if "SECRET" in key or "TOKEN" in key or "KEY" in key:
                self.assertNotIn(value, " ".join(child_env.values()))


if __name__ == "__main__":
    unittest.main(verbosity=2)
