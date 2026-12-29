"""Synthetic tests for read-only H3 design-sheet evidence consistency checks."""
from __future__ import annotations

import sys
import types
import unittest
from pathlib import Path
from unittest import mock

import cv2
import numpy as np

ENGINE_DIR = Path(__file__).resolve().parent
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import design_sheet  # noqa: E402
import seed_parts  # noqa: E402
import sheet_consistency  # noqa: E402
import views as views_mod  # noqa: E402

W, H = 480, 380
HEIGHT_M = 0.5
WHITE = (255, 255, 255)
SHELL = (222, 222, 222)
TEAL = (45, 95, 90)
DARK = (34, 37, 40)
SILVER = (185, 188, 190)
GREEN_LIGHT = (70, 225, 125)
ORANGE = (238, 132, 28)
SKIN_RGB = {"red": (230, 62, 52), "green": (66, 205, 96), "blue": (68, 152, 232)}

ANGLED_KEYS = tuple(design_sheet.ROW_KEYS[1])
SKIN_KEYS = tuple(design_sheet.ROW_KEYS[4])
ANGLED_VARIANT = {key: idx for idx, key in enumerate(ANGLED_KEYS)}


def _canvas() -> np.ndarray:
    return np.full((H, W, 3), 255, dtype=np.uint8)


def _draw_front(rgb: np.ndarray, shell=SHELL, brushes: bool = True) -> None:
    cv2.rectangle(rgb, (118, 66), (362, 272), shell, -1)
    cv2.rectangle(rgb, (118, 226), (362, 272), TEAL, -1)
    cv2.rectangle(rgb, (142, 92), (338, 176), DARK, -1)
    cv2.circle(rgb, (166, 134), 11, GREEN_LIGHT, -1)
    cv2.circle(rgb, (314, 134), 11, GREEN_LIGHT, -1)
    cv2.rectangle(rgb, (92, 282), (146, 340), DARK, -1)
    cv2.rectangle(rgb, (334, 282), (388, 340), DARK, -1)
    if brushes:
        for cx in (146, 334):
            cv2.circle(rgb, (cx, 292), 50, DARK, -1)
            cv2.circle(rgb, (cx, 292), 15, SILVER, -1)


def _draw_left(rgb: np.ndarray, shell=SHELL) -> None:
    body = np.array([[86, 108], [392, 86], [362, 238], [100, 258]], np.int32)
    cv2.fillPoly(rgb, [body], shell)
    band = np.array([[98, 208], [364, 192], [402, 222], [100, 258]], np.int32)
    cv2.fillPoly(rgb, [band], TEAL)
    cv2.ellipse(rgb, (286, 78), (46, 13), 0, 0, 360, DARK, -1)
    cv2.circle(rgb, (386, 150), 12, GREEN_LIGHT, -1)
    for cx in (152, 344):
        cv2.circle(rgb, (cx, 292), 50, DARK, -1)
        cv2.circle(rgb, (cx, 292), 20, SILVER, -1)
        for ang in range(0, 360, 60):
            a = np.deg2rad(ang)
            p0 = (int(cx + 5 * np.cos(a)), int(292 + 5 * np.sin(a)))
            p1 = (int(cx + 19 * np.cos(a)), int(292 + 19 * np.sin(a)))
            cv2.line(rgb, p0, p1, DARK, 2)


def _draw_back(rgb: np.ndarray, shell=SHELL) -> None:
    cv2.rectangle(rgb, (126, 68), (354, 258), shell, -1)
    cv2.rectangle(rgb, (126, 196), (354, 258), TEAL, -1)
    cv2.rectangle(rgb, (178, 112), (302, 210), TEAL, -1)
    cv2.rectangle(rgb, (194, 128), (286, 194), (32, 70, 66), 3)
    cv2.circle(rgb, (240, 160), 19, DARK, -1)
    cv2.rectangle(rgb, (110, 270), (164, 340), DARK, -1)
    cv2.rectangle(rgb, (316, 270), (370, 340), DARK, -1)


def _draw_top(rgb: np.ndarray, shell=SHELL) -> None:
    cv2.ellipse(rgb, (240, 184), (156, 98), 0, 0, 360, shell, -1)
    cv2.ellipse(rgb, (240, 184), (156, 98), 0, 0, 360, (32, 70, 66), 4)
    cv2.circle(rgb, (306, 184), 45, DARK, -1)
    cv2.circle(rgb, (372, 138), 9, GREEN_LIGHT, -1)
    cv2.circle(rgb, (372, 230), 9, GREEN_LIGHT, -1)
    for y in (100, 268):
        cv2.rectangle(rgb, (92, y - 12), (150, y + 12), DARK, -1)
        cv2.rectangle(rgb, (330, y - 12), (388, y + 12), DARK, -1)


def _draw_bottom(rgb: np.ndarray) -> None:
    cv2.rectangle(rgb, (102, 94), (378, 274), (44, 88, 84), -1)
    cv2.rectangle(rgb, (140, 165), (340, 203), ORANGE, -1)
    for cx in (126, 354):
        for cy in (120, 248):
            cv2.circle(rgb, (cx, cy), 26, DARK, -1)


def _draw_angled(rgb: np.ndarray, variant: int, shell=SHELL) -> None:
    dx = (variant % 3) * 16 - 16
    dy = (variant // 3) * 14 - 7
    wshift = variant * 5
    outer = np.array([
        [96 + dx, 132 + dy], [380 + dx, 84 + dy],
        [344 + dx - wshift, 292 + dy], [126 + dx + wshift, 268 + dy],
    ], np.int32)
    cv2.fillPoly(rgb, [outer], shell)
    inner = np.array([
        [132 + dx, 168 + dy], [342 + dx, 132 + dy],
        [318 + dx - wshift, 256 + dy], [154 + dx + wshift, 242 + dy],
    ], np.int32)
    cv2.fillPoly(rgb, [inner], TEAL)
    cv2.circle(rgb, (236 + dx, 196 + dy), 26 + variant, DARK, -1)
    cv2.circle(rgb, (336 + dx, 150 + dy), 9, GREEN_LIGHT, -1)


def _draw_generic(rgb: np.ndarray, idx: int) -> None:
    cx = 150 + (idx * 37) % 180
    cy = 120 + (idx * 29) % 120
    color = (60 + (idx * 23) % 140, 70 + (idx * 17) % 130, 80 + (idx * 31) % 120)
    if idx % 3 == 0:
        cv2.rectangle(rgb, (cx - 70, cy - 45), (cx + 70, cy + 45), color, -1)
    elif idx % 3 == 1:
        cv2.circle(rgb, (cx, cy), 62, color, -1)
    else:
        pts = np.array([[cx - 75, cy + 55], [cx, cy - 62], [cx + 80, cy + 48]], np.int32)
        cv2.fillPoly(rgb, [pts], color)


def _make_view(key: str, rgb: np.ndarray):
    return views_mod._make_view(key, rgb, key)


def _skin_color_name(key: str) -> str:
    for name in ("red", "green", "blue"):
        if key.startswith(name):
            return name
    raise KeyError(key)


def build_views(*, right_duplicate: bool = False, angled_dups: bool = False,
                skins_reuse: bool = False, wrong_color=None,
                front_no_brushes: bool = False,
                mirrored_right: bool = False):
    wrong_color = dict(wrong_color or {})
    panels = {}

    front_rgb = _canvas()
    _draw_front(front_rgb, brushes=not front_no_brushes)
    panels["front"] = front_rgb

    left_rgb = _canvas()
    _draw_left(left_rgb)
    panels["left"] = left_rgb

    back_rgb = _canvas()
    _draw_back(back_rgb)
    panels["back"] = back_rgb

    if right_duplicate:
        panels["right"] = left_rgb.copy()
    elif mirrored_right:
        right_rgb = _canvas()
        _draw_left(right_rgb)
        panels["right"] = np.fliplr(right_rgb).copy()
    else:
        panels["right"] = np.fliplr(left_rgb).copy()

    top_rgb = _canvas()
    _draw_top(top_rgb)
    panels["top"] = top_rgb
    bottom_rgb = _canvas()
    _draw_bottom(bottom_rgb)
    panels["bottom"] = bottom_rgb

    for key in ANGLED_KEYS:
        rgb = _canvas()
        if angled_dups and key == "midFrontHigh":
            rgb = front_rgb.copy()
        elif angled_dups and key == "midBackLow":
            rgb = back_rgb.copy()
        else:
            _draw_angled(rgb, ANGLED_VARIANT[key])
        panels[key] = rgb

    for key in design_sheet.PLAN_KEYS:
        if key in panels:
            continue
        if key in SKIN_KEYS:
            rgb = _canvas()
            color_name = wrong_color.get(key, _skin_color_name(key))
            shell = SKIN_RGB[color_name]
            if skins_reuse:
                if key.endswith("High"):
                    _draw_left(rgb, shell=shell)
                else:
                    _draw_top(rgb, shell=shell)
            else:
                variant = ANGLED_VARIANT["rightFrontHigh" if key.endswith("High") else "leftBackLow"]
                _draw_angled(rgb, variant, shell=shell)
            panels[key] = rgb
        else:
            rgb = _canvas()
            _draw_generic(rgb, list(design_sheet.PLAN_KEYS).index(key) + 1)
            panels[key] = rgb

    view_map = {k: _make_view(k, panels[k]) for k in design_sheet.VIEW_KEYS}
    plan_map = {k: _make_view(k, panels[k]) for k in design_sheet.PLAN_KEYS}
    return views_mod.Views(views=view_map, warnings=[], plans=plan_map)


def _snapshot(view):
    return (view.rgb.copy(), view.mask.copy(),
            view.x0, view.y0, view.x1, view.y1, view.cx, view.bottom, view.height)


def _make_legacy_wheel_views(front_no_brushes: bool = True):
    front_rgb = _canvas()
    _draw_front(front_rgb, brushes=not front_no_brushes)
    left_rgb = _canvas()
    _draw_left(left_rgb)
    back_rgb = _canvas()
    _draw_back(back_rgb)
    vmap = {
        "front": _make_view("front", front_rgb),
        "left": _make_view("left", left_rgb),
        "back": _make_view("back", back_rgb),
    }
    return views_mod.Views(views=vmap, warnings=[], plans=None)


def _wheel_observations(legacy_views):
    left = legacy_views["left"]
    r_px = 50.0
    v = float(left.bottom) - r_px
    return [
        {"view": "left", "kind": "wheel", "u": 152.0, "v": v, "r": r_px, "confidence": 0.95},
        {"view": "left", "kind": "wheel", "u": 344.0, "v": v, "r": r_px, "confidence": 0.95},
    ]


def _stub_shell(views, observations, height_m):
    return {
        "parts": [{
            "name": "壳体", "group": "主体", "shape": "rounded_box", "color": "#9a9a9a",
            "position": [0, round(height_m / 2, 4), 0],
            "size": [0.56, round(height_m, 4), 0.42], "rotation": [0, 0, 0],
        }],
        "width": 0.58, "front_z": 0.21, "warnings": [],
    }


def _mock_plan_modules():
    plan_wheels = types.ModuleType("plan_wheels")
    plan_wheels.augment_wheels = lambda views_arg, obs: (obs, [])

    plan_shell = types.ModuleType("plan_shell")
    plan_shell.refine_shell = lambda views_arg, parts, height_m: (parts, [])

    plan_parts = types.ModuleType("plan_parts")
    plan_parts.refine_from_plans = lambda views_arg, parts, height_m: (parts, [])

    section_fit = types.ModuleType("section_fit")
    section_fit.refine_from_sections = lambda views_arg, parts, height_m: (parts, [])
    return {
        "plan_wheels": plan_wheels,
        "plan_shell": plan_shell,
        "plan_parts": plan_parts,
        "section_fit": section_fit,
    }


class SheetConsistencyTests(unittest.TestCase):
    def test_synthetic_fixture_covers_design_sheet_plan_keys(self):
        loaded = build_views()
        self.assertEqual(set(loaded.plans.keys()), set(design_sheet.PLAN_KEYS))
        self.assertEqual(set(loaded.views.keys()), set(design_sheet.VIEW_KEYS))
        self.assertEqual(sheet_consistency.ANGLED_KEYS, ANGLED_KEYS)
        self.assertEqual(sheet_consistency.SKIN_KEYS, SKIN_KEYS)
        clean = sheet_consistency.validate_sheet_evidence(loaded, [])
        self.assertFalse(any("【警告】" in w for w in clean), clean)

    def test_left_right_same_orientation_warns_and_mirror_is_clean(self):
        dup = build_views(right_duplicate=True)
        before = {k: _snapshot(v) for k, v in {**dup.views, **dup.plans}.items()}
        warns = sheet_consistency.validate_sheet_evidence(dup, [])
        joined = "\n".join(warns)
        self.assertIn("【警告】左右侧像是同一朝向，不能独立证实背侧", joined)
        self.assertIn("处理方式", joined)
        self.assertIn("不当作独立右侧/背侧几何证据", joined)
        self.assertIn("对称假设", joined)
        after = {k: _snapshot(v) for k, v in {**dup.views, **dup.plans}.items()}
        for key in before:
            for a, b in zip(before[key], after[key]):
                if isinstance(a, np.ndarray):
                    self.assertTrue(np.array_equal(a, b), key)
                else:
                    self.assertEqual(a, b, key)

        mirrored = build_views(mirrored_right=True)
        warns2 = sheet_consistency.validate_sheet_evidence(mirrored, [])
        self.assertNotIn("左右侧像是同一朝向", "\n".join(warns2))

        rgb = _canvas()
        cv2.rectangle(rgb, (140, 100), (340, 300), TEAL, -1)
        cv2.circle(rgb, (240, 200), 40, DARK, -1)
        left = _make_view("left", rgb)
        right = _make_view("right", np.fliplr(rgb).copy())
        sym = views_mod.Views(views={"left": left, "right": right}, warnings=[],
                              plans={"left": left, "right": right})
        sym_warns = sheet_consistency.validate_sheet_evidence(sym, [])
        self.assertNotIn("左右侧像是同一朝向", "\n".join(sym_warns))

    def test_angled_duplicate_screening_reports_cells_and_skips_symmetry(self):
        dup = build_views(angled_dups=True)
        warns = sheet_consistency.validate_sheet_evidence(dup, [])
        joined = "\n".join(warns)
        self.assertIn("第 2 排第 5 格 midFrontHigh", joined)
        self.assertIn("第 1 排第 1 格 front", joined)
        self.assertIn("第 2 排第 6 格 midBackLow", joined)
        self.assertIn("第 1 排第 3 格 back", joined)
        self.assertNotIn("第 2 排第 1 格 rightFrontHigh", joined)
        self.assertNotIn("第 2 排第 2 格 leftBackLow", joined)

        front = dup.views["front"]
        temp = _canvas()
        _draw_front(temp)
        cv2.rectangle(temp, (40, 40), (120, 120), DARK, -1)
        mirror_rgb = np.fliplr(temp).copy()
        mirror_view = _make_view("midBackLow", mirror_rgb)
        norms = {
            "front": sheet_consistency._normalize_view(front),
            "midBackLow": sheet_consistency._normalize_view(mirror_view),
        }
        sym_warns = []
        flagged = sheet_consistency.check_angled_duplicates(norms, sym_warns)
        self.assertEqual(flagged, [])
        self.assertEqual(sym_warns, [])

    def test_skin_colour_order_and_side_top_reuse_suspicion(self):
        correct = build_views()
        ok_warns = sheet_consistency.validate_sheet_evidence(correct, [])
        self.assertFalse(any("换肤格" in w for w in ok_warns), ok_warns)

        reuse = build_views(skins_reuse=True)
        warns = sheet_consistency.validate_sheet_evidence(reuse, [])
        joined = "\n".join(warns)
        for key in ("redHigh", "greenHigh", "blueHigh"):
            row = design_sheet.ROW_KEYS[4]
            label = f"第 5 排第 {row.index(key) + 1} 格 {key}"
            self.assertIn(label, joined)
        high_warns = [w for w in warns if "换肤格" in w and "High" in w]
        low_warns = [w for w in warns if "换肤格" in w and "Low" in w]
        self.assertEqual(len(high_warns), 3, warns)
        self.assertEqual(len(low_warns), 3, warns)
        for w in high_warns:
            self.assertIn("轮廓疑似重用", w)
            self.assertIn("侧视", w)
            self.assertIn("右上", w)
            self.assertIn("不能据此声称已看到右上目标视角", w)
            self.assertIn("不参与几何求解", w)
        for w in low_warns:
            self.assertIn("轮廓疑似重用", w)
            self.assertIn("顶视", w)
            self.assertIn("左下", w)
            self.assertIn("不能据此声称已看到左下目标视角", w)
            self.assertIn("不参与几何求解", w)

        wrong = build_views(wrong_color={"greenHigh": "blue", "redLow": "green"})
        wrong_warns = sheet_consistency.validate_sheet_evidence(wrong, [])
        joined_wrong = "\n".join(wrong_warns)
        self.assertIn("第 5 排第 3 格 greenHigh 外壳主色应为绿色", joined_wrong)
        self.assertIn("第 5 排第 2 格 redLow 外壳主色应为红色", joined_wrong)
        self.assertIn("实测主色为蓝色", joined_wrong)
        self.assertIn("实测主色为绿色", joined_wrong)

    def test_no_brush_front_does_not_claim_brush_bracket(self):
        legacy = _make_legacy_wheel_views(front_no_brushes=True)
        obs = _wheel_observations(legacy)
        res = seed_parts.build_seed_spec(legacy, obs, HEIGHT_M, shell_builder=_stub_shell)
        names = [p["name"] for p in res["spec"]["parts"]]
        self.assertFalse(any("刷轴" in n or "刷盘" in n or "刷毛" in n or "轴盖" in n for n in names))
        joined = "\n".join(res["warnings"])
        self.assertIn("未在正面视图检测到可靠刷盘", joined)
        for forbidden in ("刷轴支座", "刷盘支架", "刷盘轴", "刷毛尺寸", "正面刷盘的 X/Y"):
            self.assertNotIn(forbidden, joined)
        self.assertIn("【假设】内部支承梁、轮轴支臂未直接观测", joined)
        self.assertNotIn("来源：观测", joined)
        self.assertNotIn("推定", joined)

        with_brush_claim = ["【假设】内部支承梁、轮轴支臂与刷轴支座未直接观测，按左右轮内缘/轮轴/壳内包络与正面刷盘中心补足；宽度收窄避免碰胎与刷束，不改变轮胎、刷毛尺寸及外壳总高。"]
        kept = sheet_consistency.validate_sheet_evidence(
            legacy, list(with_brush_claim), has_brush_evidence=True)
        self.assertIn("刷轴支座", "\n".join(kept))

    def test_seed_parts_consistency_is_advisory_and_skins_never_change_geometry(self):
        base = build_views(right_duplicate=False, skins_reuse=False)
        dup_and_reuse = build_views(right_duplicate=True, skins_reuse=True)
        with_brush_claim = _make_legacy_wheel_views(front_no_brushes=True)
        obs = _wheel_observations(with_brush_claim)
        modules = _mock_plan_modules()
        with mock.patch.dict(sys.modules, modules):
            base_res = seed_parts.build_seed_spec(
                base, obs, HEIGHT_M, shell_builder=_stub_shell)
            defect_res = seed_parts.build_seed_spec(
                dup_and_reuse, obs, HEIGHT_M, shell_builder=_stub_shell)
        self.assertEqual(base_res["spec"]["parts"], defect_res["spec"]["parts"])
        self.assertEqual(base_res["fit_observations"], defect_res["fit_observations"])
        joined = "\n".join(defect_res["warnings"])
        self.assertIn("【警告】左右侧像是同一朝向，不能独立证实背侧", joined)
        self.assertIn("【警告】换肤格 第 5 排第 1 格 redHigh 轮廓疑似重用", joined)
        self.assertIn("不能据此声称已看到右上目标视角", joined)
        self.assertNotIn("【警告】换肤格", "\n".join(base_res["warnings"]))
        self.assertIn("未在正面视图检测到可靠刷盘", joined)
        self.assertNotIn("刷轴支座", joined)


if __name__ == "__main__":
    unittest.main()
