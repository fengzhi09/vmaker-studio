"""Three-view image ingestion, white-background segmentation, alignment and IoU."""
from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Dict, Iterable, List, Optional, Tuple

import cv2
import numpy as np
from scipy import ndimage

import design_sheet
from recon_common import (
    MAX_IMAGE_PIXELS, MAX_IMAGE_SIDE, MAX_INPUT_BYTES, ReconError,
)

VIEW_KEYS = ("front", "left", "back")
MIN_VIEW_SIDE = 48
MIN_OBJECT_HEIGHT = 24
MIN_OBJECT_WIDTH = 6
INTENSITY_WHITE = 240
CHROMA_WHITE = 18


@dataclass
class View:
    key: str
    rgb: np.ndarray
    mask: np.ndarray
    x0: int
    y0: int
    x1: int
    y1: int
    cx: float
    bottom: float
    height: float

    @property
    def shape(self) -> Tuple[int, int]:
        return int(self.rgb.shape[0]), int(self.rgb.shape[1])

    def project(self, x: np.ndarray, y: np.ndarray, z: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        if self.key == "front":
            horizontal, vertical = x, y
        elif self.key == "left":
            horizontal, vertical = z, y
        elif self.key == "back":
            horizontal, vertical = -x, y
        elif self.key in ("top", "inside"):
            # Bottom-row views: horizontal is depth Z, vertical is width X.
            horizontal, vertical = z, x
        elif self.key == "bottom":
            horizontal, vertical = z, -x
        else:
            horizontal, vertical = -x, y
        return self.cx + horizontal * self.height, self.bottom - vertical * self.height


@dataclass
class Views:
    views: Dict[str, View]
    warnings: List[str]
    plans: Optional[Dict[str, View]] = None

    def __getitem__(self, key: str) -> View:
        return self.views[key]


def _load_rgb(path: str, label: str, allow_h3_sheet: bool = False) -> np.ndarray:
    if not path:
        raise ReconError(f"{label}路径为空。")
    try:
        st = os.stat(path)
    except OSError:
        raise ReconError(f"{label}文件不存在或无法读取。") from None
    if not os.path.isfile(path) or st.st_size <= 0:
        raise ReconError(f"{label}不是有效图片文件。")
    if st.st_size > MAX_INPUT_BYTES:
        raise ReconError(f"{label}图片文件过大。")
    try:
        data = np.fromfile(path, dtype=np.uint8)
    except OSError:
        raise ReconError(f"{label}图片读取失败。") from None
    img = cv2.imdecode(data, cv2.IMREAD_COLOR)
    if img is None or img.ndim != 3 or img.shape[2] != 3:
        raise ReconError(f"{label}无法解码为 RGB 图片。")
    h, w = img.shape[:2]
    h3_sheet = bool(allow_h3_sheet and design_sheet.is_h3_sheet_size(w, h))
    if not h3_sheet:
        if w < MIN_VIEW_SIDE or h < MIN_VIEW_SIDE or w > MAX_IMAGE_SIDE or h > MAX_IMAGE_SIDE:
            raise ReconError(f"{label}尺寸超出范围（需 48 到 4096 像素）。")
        if w * h > MAX_IMAGE_PIXELS:
            raise ReconError(f"{label}像素总数过大。")
    return cv2.cvtColor(img, cv2.COLOR_BGR2RGB)


def _segment_mask(rgb: np.ndarray, label: str) -> np.ndarray:
    arr = rgb.astype(np.int16)
    mn = arr.min(axis=2)
    mx = arr.max(axis=2)
    fg = ~((mn >= INTENSITY_WHITE) & ((mx - mn) <= CHROMA_WHITE))
    if not fg.any():
        raise ReconError(f"{label}未检测到主体，背景需为纯白。")
    count, labels, stats, _ = cv2.connectedComponentsWithStats(fg.astype(np.uint8), connectivity=8)
    if count <= 1:
        raise ReconError(f"{label}未检测到主体，背景需为纯白。")
    areas = stats[1:, cv2.CC_STAT_AREA]
    largest = int(areas.max())
    min_area = max(48, int(largest * 0.02))
    keep = np.zeros_like(fg)
    for idx in range(1, count):
        if int(stats[idx, cv2.CC_STAT_AREA]) >= min_area:
            keep |= labels == idx
    if not keep.any():
        raise ReconError(f"{label}主体过小或过于零散。")
    keep = ndimage.binary_fill_holes(keep)
    if keep[0, :].any() or keep[-1, :].any() or keep[:, 0].any() or keep[:, -1].any():
        raise ReconError(f"{label}主体贴边或被裁剪，请留出白边。")
    ys, xs = np.nonzero(keep)
    x0, x1 = int(xs.min()), int(xs.max())
    y0, y1 = int(ys.min()), int(ys.max())
    width = x1 - x0
    height = y1 - y0
    area = int(keep.sum())
    total = keep.size
    if height < MIN_OBJECT_HEIGHT or width < MIN_OBJECT_WIDTH or area < 96:
        raise ReconError(f"{label}主体过小，无法稳定重建。")
    if area > total * 0.9:
        raise ReconError(f"{label}背景非纯白或主体过满。")
    if area < total * 0.0015:
        raise ReconError(f"{label}主体占画面过小。")
    return keep


def _make_view(key: str, rgb: np.ndarray, label: str) -> View:
    mask = _segment_mask(rgb, label)
    ys, xs = np.nonzero(mask)
    x0, x1 = int(xs.min()), int(xs.max())
    y0, y1 = int(ys.min()), int(ys.max())
    cx = (x0 + x1) / 2.0
    bottom = float(y1)
    height = float(y1 - y0)
    return View(key=key, rgb=rgb, mask=mask, x0=x0, y0=y0, x1=x1, y1=y1,
                cx=cx, bottom=bottom, height=height)


def _mean_abs_diff(a: np.ndarray, b: np.ndarray) -> float:
    return float(np.mean(np.abs(a.astype(np.int16) - b.astype(np.int16))))


def _mask_iou(a: np.ndarray, b: np.ndarray) -> float:
    inter = int(np.logical_and(a, b).sum())
    union = int(np.logical_or(a, b).sum())
    return inter / union if union else 0.0


def _is_duplicate_view(a: View, b: View) -> bool:
    if a.mask.shape == b.mask.shape:
        if _mask_iou(a.mask, b.mask) < 0.98:
            return False
        return _mean_abs_diff(a.rgb, b.rgb) < 3.0
    if _mask_iou(_normalized_crop_mask(a), _normalized_crop_mask(b)) < 0.95:
        return False
    return _mean_abs_diff(_normalized_crop_rgb(a), _normalized_crop_rgb(b)) < 4.0


def _normalized_crop_mask(view: View, size: int = 128) -> np.ndarray:
    crop = view.mask[view.y0:view.y1 + 1, view.x0:view.x1 + 1].astype(np.uint8) * 255
    resized = cv2.resize(crop, (size, size), interpolation=cv2.INTER_NEAREST)
    return resized > 127


def _normalized_crop_rgb(view: View, size: int = 128) -> np.ndarray:
    crop = view.rgb[view.y0:view.y1 + 1, view.x0:view.x1 + 1]
    return cv2.resize(crop, (size, size), interpolation=cv2.INTER_AREA).astype(np.int16)


def _check_pair_consistency(views: Dict[str, View], warnings: List[str], from_sheet: bool,
                             adaptive: bool = False) -> None:
    front, left, back = views["front"], views["left"], views["back"]
    for a_key, b_key in (("front", "left"), ("front", "back"), ("left", "back")):
        if _is_duplicate_view(views[a_key], views[b_key]):
            raise ReconError("三视图存在重复面板，请提供正面、左侧、背面三个不同视角。")
    heights = [front.height, left.height, back.height]
    med = float(np.median(heights))
    height_ratio = max(heights) / max(1.0, min(heights))
    height_off = min(heights) < med * 0.75 or max(heights) > med * 1.25
    if height_off:
        if adaptive:
            warnings.append(
                "设计稿三视图主体高度差异较大（最高/最低=%.2f），已按各视主体框自适应对齐，请复核视角与比例。"
                % height_ratio
            )
        else:
            raise ReconError("三视图主体高度差异过大，可能未对齐或不是同一道具的正交视图。")
    if from_sheet:
        bottoms = [front.bottom, left.bottom, back.bottom]
        bottom_spread = max(bottoms) - min(bottoms)
        if bottom_spread > med * 0.06:
            if adaptive:
                warnings.append(
                    "设计稿三视图底部未严格对齐（偏差约 %.1f%% 高度），已按各视主体框自适应对齐。"
                    % (bottom_spread / max(1.0, med) * 100.0)
                )
            else:
                raise ReconError("三视图底部未对齐，请将三个视角底部放在同一水平线。")
        elif bottom_spread > med * 0.025:
            warnings.append("三视图底部存在轻微偏差，已按各视主体框重新对齐。")
    if height_ratio > 1.08 and not height_off:
        warnings.append("三视图主体高度略有差异，已按各视主体框归一化。")
    aspect_f = (front.x1 - front.x0) / max(1.0, front.height)
    aspect_b = (back.x1 - back.x0) / max(1.0, back.height)
    if abs(aspect_f - aspect_b) / max(0.05, aspect_f, aspect_b) > 0.12:
        warnings.append("正面与背面剪影宽度比例存在差异，请确认视角对齐。")
    fn = _normalized_crop_mask(front)
    bn = np.fliplr(_normalized_crop_mask(back))
    mirror_iou = float(np.logical_and(fn, bn).sum() / max(1, np.logical_or(fn, bn).sum()))
    if mirror_iou < 0.72:
        if adaptive:
            warnings.append(
                "设计稿正面与背面剪影镜像 IoU 偏低（%.2f），可能视角或造型不一致，重建结果需复核。"
                % mirror_iou
            )
        else:
            raise ReconError("正面与背面剪影不匹配，请确认三格顺序为正面、左侧、背面且为同一道具。")
    elif mirror_iou < 0.88:
        warnings.append("正面与背面剪影仅大致镜像一致，重建结果可能偏差。")


VMAKER_FRAME_SIZE = (1280, 720)
PAD_DARK_MAX = 48
PAD_DARK_RATIO = 0.995
PAD_MEDIAN_MAX = 24
PAD_SYMMETRY_PX = 6
PAD_WHITE_MIN = 232
PAD_CHROMA_MAX = 24
PAD_WHITE_RATIO = 0.995


def _strip_vmaker_padding(rgb: np.ndarray) -> np.ndarray:
    """Remove the symmetric black letterbox/pillarbox added by vmaker FIT_FRAME.

    Only fixed 1280x720 imports are touched. The crop is returned only when both
    opposite edges are uniform near-black bars within a small asymmetry, the
    remaining image still meets the minimum side, and its outer border is white
    background; otherwise the input is returned unchanged.
    """
    h, w = rgb.shape[:2]
    if (w, h) != VMAKER_FRAME_SIZE:
        return rgb
    mx = rgb.max(axis=2)

    def line_is_pad(vals: np.ndarray) -> bool:
        return (float((vals <= PAD_DARK_MAX).mean()) >= PAD_DARK_RATIO
                and float(np.median(vals)) <= PAD_MEDIAN_MAX)

    col_pad = [line_is_pad(mx[:, x]) for x in range(w)]
    row_pad = [line_is_pad(mx[y, :]) for y in range(h)]
    left = 0
    while left < w and col_pad[left]:
        left += 1
    right = 0
    while right < w and col_pad[w - 1 - right]:
        right += 1
    top = 0
    while top < h and row_pad[top]:
        top += 1
    bottom = 0
    while bottom < h and row_pad[h - 1 - bottom]:
        bottom += 1

    horizontal = left > 0 or right > 0
    vertical = top > 0 or bottom > 0
    if horizontal == vertical:
        return rgb
    if horizontal:
        if left <= 0 or right <= 0 or abs(left - right) > PAD_SYMMETRY_PX:
            return rgb
        if w - left - right < MIN_VIEW_SIDE or h < MIN_VIEW_SIDE:
            return rgb
        crop = rgb[:, left:w - right]
    else:
        if top <= 0 or bottom <= 0 or abs(top - bottom) > PAD_SYMMETRY_PX:
            return rgb
        if h - top - bottom < MIN_VIEW_SIDE or w < MIN_VIEW_SIDE:
            return rgb
        crop = rgb[top:h - bottom, :]

    border = np.concatenate([
        crop[0, :].reshape(-1, 3), crop[-1, :].reshape(-1, 3),
        crop[:, 0].reshape(-1, 3), crop[:, -1].reshape(-1, 3),
    ], axis=0)
    bmin = border.min(axis=1)
    bmax = border.max(axis=1)
    white = (bmin >= PAD_WHITE_MIN) & ((bmax - bmin) <= PAD_CHROMA_MAX)
    if float(white.mean()) < PAD_WHITE_RATIO:
        return rgb
    return crop


def _panel_label(key: str) -> str:
    for row_index, row_keys in enumerate(design_sheet.ROW_KEYS):
        if key in row_keys:
            col_index = row_keys.index(key)
            return f"{key}（设计稿第 {row_index + 1} 排第 {col_index + 1} 格）"
    return key


def _orient_panel(key: str, panel: np.ndarray) -> np.ndarray:
    """All H3 panels, including top and bottom, are already oriented head-right."""
    return panel


def load_views(args, *, require_structure: bool = False) -> Views:
    warnings: List[str] = []
    has_single = bool(args.sheet)
    individual = [args.front, args.left, args.back]
    has_individual = any(individual)

    def structure_error(detail: str = "") -> ReconError:
        if detail:
            return ReconError(f"{design_sheet.STRUCTURE_ERROR}（{detail}）")
        return ReconError(design_sheet.STRUCTURE_ERROR)

    if has_single and has_individual:
        message = "不能同时提供三格图与分文件视图。"
        raise structure_error(message) if require_structure else ReconError(message)
    if require_structure:
        if not has_single:
            raise structure_error("仅接受单张 6列×5行 30格 结构设计稿，不接受旧分文件")
    elif not has_single and not all(individual):
        if has_individual:
            raise ReconError("分文件视图需同时提供 --front、--left、--back。")
        raise ReconError("缺少三视图输入，请提供 --sheet 或 --front/--left/--back。")

    plans: Optional[Dict[str, View]] = None
    adaptive = False
    if has_single:
        try:
            sheet = _load_rgb(args.sheet, "结构设计稿" if require_structure else "三格图",
                              allow_h3_sheet=True)
        except ReconError as exc:
            if require_structure:
                raise structure_error(exc.message) from None
            raise
        if not require_structure:
            sheet = _strip_vmaker_padding(sheet)
        h, w = sheet.shape[:2]
        h3_size = design_sheet.is_h3_sheet_size(w, h)
        try:
            layout = design_sheet.detect_structure_layout(sheet)
        except ReconError as exc:
            if require_structure and design_sheet.STRUCTURE_ERROR not in exc.message:
                raise structure_error(exc.message) from None
            raise
        if layout is not None:
            try:
                plans = {}
                view_list = []
                for row_keys in design_sheet.ROW_KEYS:
                    for key in row_keys:
                        x0, y0, x1, y1 = layout[key]
                        pw, ph = x1 - x0, y1 - y0
                        if pw < MIN_VIEW_SIDE or ph < MIN_VIEW_SIDE:
                            raise ReconError("设计稿单格尺寸过小。")
                        if (pw > MAX_IMAGE_SIDE or ph > MAX_IMAGE_SIDE
                                or pw * ph > MAX_IMAGE_PIXELS):
                            raise ReconError(
                                "设计稿单格尺寸超出旧图限制（需 4096 像素、1600 万像素以内）。"
                            )
                        label = _panel_label(key)
                        panel = sheet[y0:y1, x0:x1]
                        if key in design_sheet.VIEW_KEYS:
                            labels = {
                                "front": f"{label} 正面 +Z 直立",
                                "left": f"{label} 左侧 -X 车头向右",
                                "back": f"{label} 背面 -Z 直立",
                            }
                            view_list.append(_make_view(key, panel, labels[key]))
                        else:
                            panel = _orient_panel(key, panel)
                            plans[key] = _make_view(key, panel, label)
                if (set(plans) != set(design_sheet.PLAN_KEYS)
                        or {v.key for v in view_list} != set(design_sheet.VIEW_KEYS)):
                    raise ReconError("30 格结构设计稿视图键不完整。")
            except ReconError as exc:
                if require_structure and design_sheet.STRUCTURE_ERROR not in exc.message:
                    raise structure_error(exc.message) from None
                raise
            warnings.append(
                "已从单张设计稿分离 6列×5行 30格：第 1 排前 3 格作为三正交工作视图"
                "（正面、左侧、背面），第 1 排后 3 格（右侧、顶视、底视）、"
                "第 2 排 6 个斜视、第 3 排装配与第 4 排机械视图作为结构参考；"
                "第 5 排 6 个换肤视图仅作配色参考，不参与几何求解。"
            )
            from_sheet = True
            adaptive = True
        else:
            if require_structure:
                raise structure_error("未检测到完整的 5 排×6 列 30 格")
            if h3_size:
                raise ReconError(
                    design_sheet.STRUCTURE_ERROR + "，未按旧单排三格处理。"
                )
            bounds = [int(round(i * w / 3.0)) for i in range(4)]
            panel_widths = [bounds[i + 1] - bounds[i] for i in range(3)]
            if min(panel_widths) < MIN_VIEW_SIDE or h < MIN_VIEW_SIDE:
                raise ReconError("三格图单格尺寸过小。")
            if max(panel_widths) > MAX_IMAGE_SIDE or h > MAX_IMAGE_SIDE:
                raise ReconError("三格图单格尺寸过大。")
            panels = [sheet[:, bounds[i]:bounds[i + 1]] for i in range(3)]
            view_list = [
                _make_view("front", panels[0], "正面（三格图第 1 格）"),
                _make_view("left", panels[1], "左侧（三格图第 2 格）"),
                _make_view("back", panels[2], "背面（三格图第 3 格）"),
            ]
            from_sheet = True
    else:
        view_list = []
        for key, path, label in (
            ("front", args.front, "正面图"),
            ("left", args.left, "左侧图"),
            ("back", args.back, "背面图"),
        ):
            rgb = _load_rgb(path, label)
            rgb = _strip_vmaker_padding(rgb)
            view_list.append(_make_view(key, rgb, label))
        for i in range(3):
            for j in range(i + 1, 3):
                if _is_duplicate_view(view_list[i], view_list[j]):
                    raise ReconError("三视图文件存在重复图像，请提供三个不同视角。")
        from_sheet = False

    views = {v.key: v for v in view_list}
    _check_pair_consistency(views, warnings, from_sheet, adaptive=adaptive)
    return Views(views=views, warnings=warnings, plans=plans)


def aligned_rgba(view: View, size: int = 512, fill: float = 0.74) -> np.ndarray:
    """Place the segmented view into a square RGBA canvas at a common height."""
    h, w = view.shape
    target_h = max(1.0, size * fill)
    scale = target_h / view.height
    new_w = max(1, int(round(w * scale)))
    new_h = max(1, int(round(h * scale)))
    interp = cv2.INTER_AREA if scale < 1 else cv2.INTER_LINEAR
    rgb = cv2.resize(view.rgb, (new_w, new_h), interpolation=interp)
    mask = cv2.resize(view.mask.astype(np.uint8) * 255, (new_w, new_h), interpolation=cv2.INTER_LINEAR)
    mask = (mask > 127).astype(np.uint8) * 255
    rgba = np.zeros((size, size, 4), dtype=np.uint8)
    cx = view.cx * scale
    bottom = view.bottom * scale
    dst_cx = size / 2.0
    dst_bottom = size * (1.0 - (1.0 - fill) / 2.0)
    offset_x = int(round(dst_cx - cx))
    offset_y = int(round(dst_bottom - bottom))
    x_src0 = max(0, -offset_x)
    y_src0 = max(0, -offset_y)
    x_src1 = min(new_w, size - offset_x)
    y_src1 = min(new_h, size - offset_y)
    if x_src1 > x_src0 and y_src1 > y_src0:
        dx0 = x_src0 + offset_x
        dy0 = y_src0 + offset_y
        dx1 = x_src1 + offset_x
        dy1 = y_src1 + offset_y
        rgba[dy0:dy1, dx0:dx1, :3] = rgb[y_src0:y_src1, x_src0:x_src1]
        rgba[dy0:dy1, dx0:dx1, 3] = mask[y_src0:y_src1, x_src0:x_src1]
    return rgba


def _raster_resolution(view: View, cap: int) -> Tuple[int, int, float, float]:
    h, w = view.shape
    scale = min(1.0, float(cap) / float(max(w, h)))
    rw = max(8, int(round(w * scale)))
    rh = max(8, int(round(h * scale)))
    return rw, rh, rw / float(w), rh / float(h)


def _projected_points(view: View, x: np.ndarray, y: np.ndarray, sx: float, sy: float) -> np.ndarray:
    px, py = view.project(x, y)
    return np.stack([px * sx, py * sy], axis=-1)


def _fill_triangles(canvas: np.ndarray, pts: np.ndarray) -> None:
    h, w = canvas.shape[:2]
    pts_int = np.round(pts).astype(np.int32)
    np.clip(pts_int[:, :, 0], 0, w - 1, out=pts_int[:, :, 0])
    np.clip(pts_int[:, :, 1], 0, h - 1, out=pts_int[:, :, 1])
    canvas[pts_int[:, :, 1], pts_int[:, :, 0]] = 1
    a = pts_int[:, 1] - pts_int[:, 0]
    b = pts_int[:, 2] - pts_int[:, 0]
    area = np.abs(a[:, 0] * b[:, 1] - a[:, 1] * b[:, 0])
    keep = area >= 1
    for tri in pts_int[keep]:
        cv2.fillConvexPoly(canvas, tri, 1)


def view_mesh_mask(view: View, verts_norm: np.ndarray, faces: np.ndarray, cap: int = 512) -> Tuple[np.ndarray, np.ndarray]:
    """Back-project mesh triangles and return (mesh_mask, original_mask) at capped resolution."""
    rw, rh, sx, sy = _raster_resolution(view, cap)
    canvas = np.zeros((rh, rw), dtype=np.uint8)
    if len(faces):
        px, py = view.project(verts_norm[:, 0], verts_norm[:, 1], verts_norm[:, 2])
        pxy = np.stack([px * sx, py * sy], axis=-1).astype(np.float32)
        step = 8000
        for start in range(0, len(faces), step):
            _fill_triangles(canvas, pxy[faces[start:start + step]])
    original = cv2.resize(view.mask.astype(np.uint8) * 255, (rw, rh), interpolation=cv2.INTER_NEAREST) > 127
    return canvas > 0, original


def mesh_silhouette_iou(views: Views, verts_norm: np.ndarray, faces: np.ndarray, cap: int = 512) -> Dict[str, float]:
    result: Dict[str, float] = {}
    for key in VIEW_KEYS:
        mesh_mask, original = view_mesh_mask(views[key], verts_norm, faces, cap=cap)
        inter = int(np.logical_and(mesh_mask, original).sum())
        union = int(np.logical_or(mesh_mask, original).sum())
        result[key] = round(inter / union if union else 0.0, 4)
    return result
