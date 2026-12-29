"""Warning budget tests for seed_parts output.

Covers late-arriving warnings beyond the 48-item cap, order-preserving
deduplication, warning-first stable ordering, length cap, and retention of
core assumption/observation notes. Offline synthetic fixtures only.
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest import mock

ENGINE_DIR = Path(__file__).resolve().parent
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import seed_parts  # noqa: E402
import test_sheet_consistency as fixture  # noqa: E402


class WarningBudgetTests(unittest.TestCase):
    def test_late_warnings_beyond_48_are_prioritized_and_capped(self):
        early = ["【观测】早期核心观测"] + [f"补充说明 {i}" for i in range(50)]
        early.append("【假设】末尾核心假设")
        late = [f"【警告】晚到风险 {i}" for i in range(9)]
        raw = early + late + [late[0], early[0]]

        out = seed_parts._bound_warnings(raw)
        self.assertEqual(len(out), 48)
        self.assertEqual(out[:len(late)], late)
        self.assertEqual(len(out), len(set(out)))
        self.assertEqual(out.count("【警告】晚到风险 0"), 1)
        self.assertEqual(out.count("【观测】早期核心观测"), 1)
        self.assertIn("【假设】末尾核心假设", out)
        self.assertIn("【观测】早期核心观测", out)

    def test_dedup_preserves_order_and_sanitizes_control_chars(self):
        raw = [
            "【观测】观测甲",
            "【警告】警告乙",
            "【观测】观测甲\x00",
            "【假设】假设丙",
            "【警告】警告乙\x07",
            "旋向未知",
        ]
        out = seed_parts._bound_warnings(raw)
        self.assertEqual(out, [
            "【警告】警告乙",
            "【观测】观测甲",
            "【假设】假设丙",
            "旋向未知",
        ])

    def test_long_redundant_notes_are_cut_before_core_notes(self):
        verbose_a = "【俯视-核查】" + "冗长冗余说明" * 40 + " A"
        verbose_b = "【底面-核查】" + "冗长冗余说明" * 40 + " B"
        short_notes = [f"短说明 {i}" for i in range(46)]
        core = ["【观测】核心测量说明", "【假设】核心假设说明"]
        raw = [verbose_a, verbose_b] + short_notes + core

        out = seed_parts._bound_warnings(raw)
        self.assertEqual(len(out), 48)
        self.assertNotIn(verbose_a, out)
        self.assertNotIn(verbose_b, out)
        for note in core:
            self.assertIn(note, out)
        kept_short = [w for w in out if w.startswith("短说明 ")]
        self.assertEqual(kept_short, sorted(kept_short, key=lambda s: int(s.split()[-1])))

    def test_warning_cap_holds_when_warnings_alone_exceed_48(self):
        warnings = [f"【警告】超量警告 {i}" for i in range(55)]
        raw = warnings + warnings[:3] + ["【观测】核心观测"]
        out = seed_parts._bound_warnings(raw)
        self.assertEqual(len(out), 48)
        self.assertEqual(out, warnings[:48])
        self.assertEqual(len(out), len(set(out)))

    def test_within_budget_keeps_all_in_warning_first_order(self):
        raw = [
            "【观测】观测一",
            "【假设】假设一",
            "【警告】警告晚到一",
            "旋向未知",
            "【警告】警告晚到二",
            "【观测】观测一",
        ]
        out = seed_parts._bound_warnings(raw)
        self.assertEqual(out, [
            "【警告】警告晚到一",
            "【警告】警告晚到二",
            "【观测】观测一",
            "【假设】假设一",
            "旋向未知",
        ])

    def test_build_seed_spec_preserves_late_sheet_consistency_warnings(self):
        views = fixture.build_views(right_duplicate=True, skins_reuse=True)
        obs = fixture._wheel_observations(views)
        filler = [
            f"【俯视-核查】补充冗长说明 {i} " + "补充" * 30
            for i in range(50)
        ]
        original = seed_parts.sheet_consistency.validate_sheet_evidence

        def validate_with_filler(views_arg, warns=None, **kwargs):
            merged = list(warns or []) + filler
            return original(views_arg, merged, **kwargs)

        with mock.patch.dict(sys.modules, fixture._mock_plan_modules()), \
                mock.patch.object(seed_parts.sheet_consistency,
                                  "validate_sheet_evidence", validate_with_filler):
            res = seed_parts.build_seed_spec(
                views, obs, fixture.HEIGHT_M, shell_builder=fixture._stub_shell)

        warns = res["warnings"]
        self.assertEqual(len(warns), 48)
        self.assertEqual(len(warns), len(set(warns)))
        warning_count = sum(1 for w in warns if w.startswith("【警告】"))
        self.assertGreaterEqual(warning_count, 7)
        self.assertTrue(all(w.startswith("【警告】") for w in warns[:warning_count]))
        self.assertTrue(all(not w.startswith("【警告】") for w in warns[warning_count:]))

        joined = "\n".join(warns)
        self.assertIn("【警告】左右侧像是同一朝向，不能独立证实背侧", joined)
        self.assertEqual(sum(1 for w in warns if "【警告】换肤格" in w), 6)
        self.assertIn("【假设】内部支承梁、轮轴支臂未直接观测", joined)
        self.assertIn("【观测】左侧视图识别", joined)


if __name__ == "__main__":
    unittest.main()
