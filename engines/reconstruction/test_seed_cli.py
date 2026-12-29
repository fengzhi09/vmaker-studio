"""Real-CLI integration and envelope-overlap tests for source=views assembly fit."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ENGINE_DIR = Path(__file__).resolve().parent
REPO_ROOT = ENGINE_DIR.parent.parent
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import assembly  # noqa: E402
import test_assembly_detect as synthetic  # noqa: E402


class SweepOverlapUnitTests(unittest.TestCase):
    def test_same_plane_separated_brushes_no_warning(self):
        groups = [
            {"name": "刷盘A", "kind": "brush", "axis": "Z", "centerM": [-0.25, 0.1, 0.2],
             "radiusM": 0.08, "source": "front"},
            {"name": "刷盘B", "kind": "brush", "axis": "Z", "centerM": [0.1, 0.1, 0.2],
             "radiusM": 0.08, "source": "front"},
        ]
        self.assertEqual(assembly._sweep_overlap_warnings(groups, 0.4), [])

    def test_mirrored_wheels_on_opposite_planes_not_reported(self):
        groups = [
            {"name": "左1车轮", "kind": "wheel", "axis": "X", "centerM": [-0.2, 0.08, 0.0],
             "radiusM": 0.08, "source": "left"},
            {"name": "右1车轮", "kind": "wheel", "axis": "X", "centerM": [0.2, 0.08, 0.0],
             "radiusM": 0.08, "source": "left"},
        ]
        self.assertEqual(assembly._sweep_overlap_warnings(groups, 0.4), [])


class SeedViewsCliTests(unittest.TestCase):
    def setUp(self):
        self.tmp_root = REPO_ROOT / "tmp"
        self.tmp_root.mkdir(exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(prefix="seed-cli-test-", dir=str(self.tmp_root)))
        self.addCleanup(lambda: shutil.rmtree(self.tmp, ignore_errors=True))

    def test_views_cli_builds_wheels_brushes_shell_and_reports_overlap(self):
        sheet = synthetic._write_sheet(self.tmp / "sheet.jpg", synthetic._controlled_panels())
        request = {
            "source": "views", "name": "合成无模板",
            "views": {"sheet": "a" * 64}, "heightM": 0.4, "detail": "medium",
        }
        req_path = self.tmp / "request.json"
        req_path.write_text(json.dumps(request, ensure_ascii=False), encoding="utf-8")
        env = {**os.environ, "TMPDIR": str(self.tmp), "VMAKER_V5_HOME": str(self.tmp)}
        proc = subprocess.run(
            [sys.executable, str(ENGINE_DIR / "assembly.py"), "--request", str(req_path),
             "--sheet", str(sheet)],
            cwd=str(REPO_ROOT), env=env, capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stdout + proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertEqual(set(payload.keys()), {"spec", "report"})
        parts = payload["spec"]["parts"]
        report = payload["report"]
        warnings = report["warnings"]
        self.assertLessEqual(len(warnings), 64)

        groups = report["groups"]
        wheel_groups = [g for g in groups if g["kind"] == "wheel"]
        brush_groups = [g for g in groups if g["kind"] == "brush"]
        self.assertEqual(len(wheel_groups), 4)
        self.assertEqual(len(brush_groups), 2)
        self.assertEqual({g["source"] for g in wheel_groups}, {"left"})
        self.assertEqual({g["source"] for g in brush_groups}, {"front"})
        tires = [p for p in parts if p.get("shape") == "lathe" and p.get("role") == "rotor"]
        self.assertEqual(len(tires), 4)
        radial = [p for p in parts if "polarCount" in p]
        self.assertEqual(len(radial), 2)
        self.assertTrue(all(p["polarCount"] == 36 for p in radial), "每个刷盘应测出 36 束刷毛")
        shell = [p for p in parts if p.get("group") == "shell"]
        self.assertTrue(shell, "无模板重建应产出可用壳体")
        self.assertTrue(any(p.get("shape") in ("extrude", "lathe", "box") for p in shell))
        self.assertTrue(any("【观测】" in w for w in warnings))
        self.assertTrue(any("【假设】" in w for w in warnings))

        self.assertTrue(warnings[0].startswith("【警告】"), warnings[0])
        top = warnings[0]
        self.assertIn("旋转范围重叠约", top)
        self.assertIn("mm", top)
        self.assertIn("核对", top)
        self.assertIn("不代表已确认碰撞", top)
        self.assertIn("刷盘", top)
        self.assertFalse(any("【警告】车轮" in w for w in warnings), "镜像车轮不应误报")


if __name__ == "__main__":
    unittest.main()
