"""Read-only input-evidence consistency checks for the 6x5 H3 structure sheet.

The checks only append explainable warnings. They never edit views, plans,
part geometry or source images. Row 5 skin panels are colour references only
and never participate in geometry solving.
"""
from __future__ import annotations

from typing import Any, Dict, List, Optional, Tuple

import cv2
import numpy as np

import design_sheet

NORM_SIZE = 128

LEFT_RIGHT_MIN_IOU = 0.95
LEFT_RIGHT_MAX_RGB_MAD = 20.0
LEFT_RIGHT_MAX_GRAY_MAD = 0.12
LEFT_RIGHT_MIN_GRAY_GAP = 0.04
LEFT_RIGHT_MIN_RGB_GAP = 6.0

ANGLE_DUP_MIN_IOU = 0.97
ANGLE_DUP_MAX_GRAY_MAD = 0.55
ANGLE_DUP_MAX_RGB_MAD = 50.0
ANGLE_DUP_MAX_ASPECT_DIFF = 0.20

SKIN_REUSE_MIN_IOU = 0.97
SKIN_REUSE_MAX_GRAY_MAD = 2.5
SKIN_TARGET_MIN_IOU = 0.90

ORTHO_KEYS = tuple(design_sheet.ROW_KEYS[0])
ANGLED_KEYS = tuple(design_sheet.ROW_KEYS[1])
SKIN_KEYS = tuple(design_sheet.ROW_KEYS[4])

_COLOR_CN = {"red": "红色", "green": "绿色", "blue": "蓝色", "other": "其他颜色"}

_NO_BRUSH_REPLACEMENTS = (
    ("内部支承梁、轮轴支臂与刷轴支座未直接观测", "内部支承梁、轮轴支臂未直接观测"),
    ("与正面刷盘中心补足", "按支撑轮位与壳内包络补足"),
    ("宽度收窄避免碰胎与刷束", "宽度收窄避免碰胎"),
    ("不改变轮胎、刷毛尺寸及外壳总高", "不改变轮胎尺寸及外壳总高"),
    ("轮轴沿 X 轴，刷盘轴沿 Z 轴", "轮轴沿 X 轴"),
    ("【假设】轮毂厚度/直径、刷盘/轴盖厚度与刷毛长度按观测轮径比例补足；",
     "【假设】轮毂厚度/直径按观测轮径比例补足；"),
)


def _views_maps(views: Any) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    base = getattr(views, "views", None)
    plans = getattr(views, "plans", None)
    base_map = base if isinstance(base, dict) else {}
    plan_map = plans if isinstance(plans, dict) else {}
    return base_map, plan_map


def _cell_label(key: str) -> str:
    for row_index, row_keys in enumerate(design_sheet.ROW_KEYS):
        if key in row_keys:
            col_index = row_keys.index(key)
            return f"第 {row_index + 1} 排第 {col_index + 1} 格 {key}"
    return key


def _add_warning(warnings: List[str], message: str) -> None:
    if message not in warnings:
        warnings.append(message)


def _sanitize_no_brush_warnings(warnings: List[str]) -> None:
    cleaned: List[str] = []
    for warning in warnings:
        if not isinstance(warning, str):
            cleaned.append(warning)
            continue
        text = warning
        for old, new in _NO_BRUSH_REPLACEMENTS:
            text = text.replace(old, new)
        if text.startswith("【假设】正面刷盘") or "刷轴支座" in text or "刷盘支架" in text:
            continue
        cleaned.append(text)
    warnings[:] = cleaned


def _normalize_view(view: Any) -> Optional[Dict[str, Any]]:
    rgb = getattr(view, "rgb", None)
    mask = getattr(view, "mask", None)
    if rgb is None or mask is None:
        return None
    rgb = np.asarray(rgb)
    mask = np.asarray(mask)
    if rgb.ndim != 3 or rgb.shape[2] < 3 or mask.ndim != 2 or mask.shape != rgb.shape[:2]:
        return None
    h, w = mask.shape
    try:
        x0 = max(0, min(w - 1, int(getattr(view, "x0", 0))))
        y0 = max(0, min(h - 1, int(getattr(view, "y0", 0))))
        x1 = max(x0, min(w - 1, int(getattr(view, "x1", w - 1))))
        y1 = max(y0, min(h - 1, int(getattr(view, "y1", h - 1))))
    except (TypeError, ValueError):
        return None
    crop_mask = mask[y0:y1 + 1, x0:x1 + 1].astype(bool)
    if crop_mask.shape[0] < 4 or crop_mask.shape[1] < 4 or not crop_mask.any():
        return None
    crop_rgb = np.ascontiguousarray(rgb[y0:y1 + 1, x0:x1 + 1, :3])
    small_mask = cv2.resize(crop_mask.astype(np.uint8) * 255, (NORM_SIZE, NORM_SIZE),
                            interpolation=cv2.INTER_AREA) > 127
    if not small_mask.any():
        return None
    small_rgb = cv2.resize(crop_rgb, (NORM_SIZE, NORM_SIZE),
                           interpolation=cv2.INTER_AREA).astype(np.float32)
    gray = cv2.cvtColor(small_rgb.astype(np.uint8), cv2.COLOR_RGB2GRAY).astype(np.float32)
    values = gray[small_mask]
    gray_norm = (gray - float(values.mean())) / (float(values.std()) + 1e-6)
    aspect = float(crop_mask.shape[1]) / max(1.0, float(crop_mask.shape[0]))
    return {"mask": small_mask, "rgb": small_rgb, "gray": gray_norm, "aspect": aspect}


def _similarity(a: Dict[str, Any], b: Dict[str, Any], flip: bool = False) -> Dict[str, float]:
    mask_a = a["mask"]
    mask_b = b["mask"][:, ::-1] if flip else b["mask"]
    rgb_b = b["rgb"][:, ::-1] if flip else b["rgb"]
    gray_b = b["gray"][:, ::-1] if flip else b["gray"]
    inter = mask_a & mask_b
    union = mask_a | mask_b
    iou = float(inter.sum()) / max(1, int(union.sum()))
    if inter.any():
        rgb_mad = float(np.mean(np.abs(a["rgb"][inter] - rgb_b[inter])))
    else:
        rgb_mad = 255.0
    gray_mad = float(np.mean(np.abs(a["gray"] - gray_b)))
    aspect_diff = abs(float(a["aspect"]) - float(b["aspect"])) / max(
        0.05, float(a["aspect"]), float(b["aspect"]))
    return {"iou": iou, "rgb_mad": rgb_mad, "gray_mad": gray_mad, "aspect_diff": aspect_diff}


def check_left_right_consistency(norms: Dict[str, Dict[str, Any]],
                                 warnings: List[str]) -> bool:
    left = norms.get("left")
    right = norms.get("right")
    if left is None or right is None:
        return False
    direct = _similarity(left, right)
    flipped = _similarity(left, right, flip=True)
    shape_ok = direct["iou"] >= LEFT_RIGHT_MIN_IOU and direct["iou"] >= flipped["iou"] - 0.005
    direct_close = (direct["rgb_mad"] <= LEFT_RIGHT_MAX_RGB_MAD
                    and direct["gray_mad"] <= LEFT_RIGHT_MAX_GRAY_MAD)
    flip_worse = (
        flipped["gray_mad"] >= direct["gray_mad"] * 1.6 + LEFT_RIGHT_MIN_GRAY_GAP
        and flipped["rgb_mad"] >= direct["rgb_mad"] + LEFT_RIGHT_MIN_RGB_GAP
    )
    if not (shape_ok and direct_close and flip_worse):
        return False
    message = (
        "【警告】左右侧像是同一朝向，不能独立证实背侧"
        f"（右侧格与左侧格直接比对归一掩模 IoU={direct['iou']:.3f}、"
        f"亮度归一差={direct['gray_mad']:.3f}、像素差={direct['rgb_mad']:.1f}；"
        f"镜像翻转后 IoU={flipped['iou']:.3f}、亮度归一差={flipped['gray_mad']:.3f}、"
        f"像素差={flipped['rgb_mad']:.1f}）。"
        "处理方式：右侧格仅保留为重复参考，不当作独立右侧/背侧几何证据；"
        "背侧轮廓仍按正面、背面与左右对称假设处理，不追加右侧独立轮位或结构约束，"
        "请改稿重生成正确的右视图后再量测。"
    )
    _add_warning(warnings, message)
    return True


def check_angled_duplicates(norms: Dict[str, Dict[str, Any]], warnings: List[str]) -> List[str]:
    flagged: List[str] = []
    for angled_key in ANGLED_KEYS:
        angled = norms.get(angled_key)
        if angled is None:
            continue
        best: Optional[Tuple[Tuple[float, float], str, Dict[str, float]]] = None
        for ortho_key in ORTHO_KEYS:
            ortho = norms.get(ortho_key)
            if ortho is None:
                continue
            sim = _similarity(angled, ortho)
            if (sim["iou"] < ANGLE_DUP_MIN_IOU
                    or sim["gray_mad"] > ANGLE_DUP_MAX_GRAY_MAD
                    or sim["rgb_mad"] > ANGLE_DUP_MAX_RGB_MAD
                    or sim["aspect_diff"] > ANGLE_DUP_MAX_ASPECT_DIFF):
                continue
            score = (sim["iou"], -sim["gray_mad"])
            if best is None or score > best[0]:
                best = (score, ortho_key, sim)
        if best is None:
            continue
        _, ref_key, sim = best
        message = (
            f"【警告】{_cell_label(angled_key)} 疑似与{_cell_label(ref_key)}重复复用"
            f"（归一掩模 IoU={sim['iou']:.3f}、亮度归一差={sim['gray_mad']:.3f}、"
            f"像素差={sim['rgb_mad']:.1f}）；该斜视格不能独立证实对应斜角结构，"
            "仅保留为重复参考，不影响源几何。"
        )
        _add_warning(warnings, message)
        flagged.append(angled_key)
    return flagged


def classify_shell_color(view: Any) -> Tuple[Optional[str], Dict[str, float]]:
    rgb = getattr(view, "rgb", None)
    mask = getattr(view, "mask", None)
    if rgb is None or mask is None:
        return None, {}
    rgb = np.asarray(rgb)
    mask = np.asarray(mask)
    if rgb.ndim != 3 or rgb.shape[2] < 3 or mask.ndim != 2 or mask.shape != rgb.shape[:2]:
        return None, {}
    m = mask.astype(bool)
    total_mask = int(m.sum())
    if total_mask <= 0:
        return None, {}
    hsv = cv2.cvtColor(np.ascontiguousarray(rgb[:, :, :3]), cv2.COLOR_RGB2HSV)
    h = hsv[:, :, 0][m].astype(np.int32)
    s = hsv[:, :, 1][m].astype(np.int32)
    v = hsv[:, :, 2][m].astype(np.int32)
    chroma = (s >= 60) & (v >= 50)
    chroma_count = int(chroma.sum())
    if chroma_count < max(24, int(total_mask * 0.05)):
        return None, {"chroma_frac": chroma_count / max(1, total_mask)}
    hist = np.bincount(h[chroma], minlength=180).astype(np.float64)
    counts = {
        "red": float(hist[0:13].sum() + hist[166:180].sum()),
        "green": float(hist[45:86].sum()),
        "blue": float(hist[95:131].sum()),
    }
    total = float(chroma_count)
    fracs = {name: count / total for name, count in counts.items()}
    best = max(counts, key=counts.get)
    if fracs[best] < 0.35:
        return "other", fracs
    return best, fracs


def _skin_spec(key: str) -> Tuple[str, str, Tuple[str, ...]]:
    if key.startswith("red"):
        color = "red"
    elif key.startswith("green"):
        color = "green"
    elif key.startswith("blue"):
        color = "blue"
    else:
        color = "other"
    high = key.endswith("High")
    pose = "右上" if high else "左下"
    targets = ("rightFrontHigh", "rightMidHigh") if high else ("leftBackLow", "leftMidLow")
    return color, pose, targets


def _best_reference(skin_norm: Dict[str, Any], norms: Dict[str, Dict[str, Any]],
                    keys: Tuple[str, ...]) -> Optional[Tuple[str, Dict[str, float]]]:
    best: Optional[Tuple[Tuple[float, float], str, Dict[str, float]]] = None
    for ref_key in keys:
        ref = norms.get(ref_key)
        if ref is None:
            continue
        sim = _similarity(skin_norm, ref)
        score = (sim["iou"], -sim["gray_mad"])
        if best is None or score > best[0]:
            best = (score, ref_key, sim)
    if best is None:
        return None
    return best[1], best[2]


def _ortho_kind(ref_key: str) -> str:
    if ref_key in ("top", "bottom"):
        return "顶视" if ref_key == "top" else "底视"
    return "侧视"


def check_skin_panels(all_views: Dict[str, Any], norms: Dict[str, Dict[str, Any]],
                      warnings: List[str]) -> None:
    for position, key in enumerate(SKIN_KEYS):
        view = all_views.get(key)
        if view is None:
            continue
        expected_color, pose, target_keys = _skin_spec(key)
        actual_color, fracs = classify_shell_color(view)
        if actual_color != expected_color:
            if actual_color is None:
                detail = "彩色外壳像素不足，无法确认主色"
            elif actual_color == "other":
                detail = (
                    f"红/绿/蓝占比 {fracs.get('red', 0.0):.2f}/"
                    f"{fracs.get('green', 0.0):.2f}/{fracs.get('blue', 0.0):.2f}"
                )
            else:
                detail = f"实测主色为{_COLOR_CN.get(actual_color, actual_color)}"
            _add_warning(
                warnings,
                f"【警告】换肤格 {_cell_label(key)} 外壳主色应为"
                f"{_COLOR_CN.get(expected_color, expected_color)}，{detail}；"
                "换肤色序或格位不符，换肤格仅作配色参考，不参与几何求解。",
            )
        skin_norm = norms.get(key)
        if skin_norm is None:
            continue
        ortho = _best_reference(skin_norm, norms, ORTHO_KEYS)
        if ortho is not None:
            ref_key, sim = ortho
            if (sim["iou"] >= SKIN_REUSE_MIN_IOU
                    and sim["gray_mad"] <= SKIN_REUSE_MAX_GRAY_MAD):
                kind = _ortho_kind(ref_key)
                _add_warning(
                    warnings,
                    f"【警告】换肤格 {_cell_label(key)} 轮廓疑似重用"
                    f"{_cell_label(ref_key)}的{kind}轮廓"
                    f"（归一掩模 IoU={sim['iou']:.3f}、亮度归一差={sim['gray_mad']:.3f}），"
                    f"并非目标{pose}斜视；不能据此声称已看到{pose}目标视角，"
                    "该格仅作换肤配色参考且不参与几何求解。",
                )
                continue
        target = _best_reference(skin_norm, norms, target_keys)
        if target is not None:
            target_key, sim = target
            if sim["iou"] < SKIN_TARGET_MIN_IOU:
                _add_warning(
                    warnings,
                    f"【警告】换肤格 {_cell_label(key)} 与目标{pose}斜视参考"
                    f"（{target_key}）轮廓不一致（归一掩模 IoU={sim['iou']:.3f}、"
                    f"亮度归一差={sim['gray_mad']:.3f}）；不能确认已看到{pose}目标视角，"
                    "该格仅作换肤配色参考且不参与几何求解。",
                )


def validate_sheet_evidence(views: Any, warnings: Optional[List[str]] = None,
                            *, has_brush_evidence: bool = True) -> List[str]:
    """Validate extra input evidence and append explainable warnings only.

    Returns the same warnings list (mutated in place) for callers that chain
    it. Never modifies views, plans, parts or source pixels.
    """
    warns = warnings if isinstance(warnings, list) else []
    if not has_brush_evidence:
        _sanitize_no_brush_warnings(warns)
    base_map, plan_map = _views_maps(views)
    if not plan_map:
        return warns
    all_views: Dict[str, Any] = dict(base_map)
    all_views.update(plan_map)
    norms: Dict[str, Dict[str, Any]] = {}
    for key in design_sheet.ALL_KEYS:
        view = all_views.get(key)
        if view is None:
            continue
        normalized = _normalize_view(view)
        if normalized is not None:
            norms[key] = normalized
    check_left_right_consistency(norms, warns)
    check_angled_duplicates(norms, warns)
    check_skin_panels(all_views, norms, warns)
    return warns
