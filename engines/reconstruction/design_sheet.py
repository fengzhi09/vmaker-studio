"""Layout detection for the single 6x5 30-panel H3 structure design sheet."""
from __future__ import annotations

from typing import Dict, List, Optional, Tuple

import cv2
import numpy as np

from recon_common import ReconError

# The only H3 structure sheet is 5120x3328 landscape (17.04 MP). This exception
# applies only to the whole sheet; panels and legacy single-row sheets keep the
# old 4096-side / 16 MP limits.
H3_SHEET_SIZE = (5120, 3328)
H3_SHEET_PIXELS = H3_SHEET_SIZE[0] * H3_SHEET_SIZE[1]

STRUCTURE_ROWS = 5
STRUCTURE_COLS = 6
STRUCTURE_ERROR = "需要一张6列×5行的30格结构设计稿"

ROW_KEYS = (
    ("front", "left", "back", "right", "top", "bottom"),
    ("rightFrontHigh", "leftBackLow", "rightMidHigh", "leftMidLow", "midFrontHigh", "midBackLow"),
    ("inside", "exploded", "assembled", "chassis", "cover", "fastener"),
    ("longitudinal", "transverse", "drive", "tool", "axle", "motion"),
    ("redHigh", "redLow", "greenHigh", "greenLow", "blueHigh", "blueLow"),
)
VIEW_KEYS = ("front", "left", "back")
ALL_KEYS = tuple(key for row in ROW_KEYS for key in row)
PLAN_KEYS = tuple(key for key in ALL_KEYS if key not in VIEW_KEYS)

THUMB_MAX_SIDE = 1024
# Keep the same white-background boundary as views._segment_mask
# (INTENSITY_WHITE = 240): 240 itself stays background under strict `<`,
# while pale white shells and JPEG noise just below 240 count as ink.
STRONG_DARK = 240
STRONG_CHROMA = 26
# Rows may be slightly staggered, but a cell that drifts farther than this
# fraction of the median cell width is misplaced and must not be relabelled.
COLUMN_ALIGN_TOL = 0.20

Box = Tuple[int, int, int, int]


def is_h3_sheet_size(width: int, height: int) -> bool:
    return (width, height) == H3_SHEET_SIZE


def _thumbnail(rgb: np.ndarray) -> Tuple[np.ndarray, float, float]:
    h, w = rgb.shape[:2]
    scale = min(1.0, float(THUMB_MAX_SIDE) / float(max(h, w)))
    if scale >= 1.0:
        return rgb, 1.0, 1.0
    tw = max(1, int(round(w * scale)))
    th = max(1, int(round(h * scale)))
    small = cv2.resize(rgb, (tw, th), interpolation=cv2.INTER_AREA)
    return small, tw / float(w), th / float(h)


def _strong_mask(small: np.ndarray) -> Optional[np.ndarray]:
    """Keep structural ink including pale white shells; ignore pure white background."""
    arr = small.astype(np.int16)
    mn = arr.min(axis=2)
    mx = arr.max(axis=2)
    mask = (mn < STRONG_DARK) | ((mx - mn) > STRONG_CHROMA)
    if not mask.any():
        return None
    count, labels, stats, _ = cv2.connectedComponentsWithStats(
        mask.astype(np.uint8), connectivity=8
    )
    if count <= 1:
        return None
    h, w = mask.shape[:2]
    min_area = max(6, int(round(h * w * 0.00008)))
    areas = stats[1:, cv2.CC_STAT_AREA]
    keep = np.flatnonzero(areas >= min_area) + 1
    if keep.size == 0:
        return None
    cleaned = np.isin(labels, keep)
    return cleaned


def _flag_runs(flags: np.ndarray, merge_gap: int) -> List[Tuple[int, int]]:
    idx = np.flatnonzero(flags)
    if idx.size == 0:
        return []
    runs: List[Tuple[int, int]] = []
    start = prev = int(idx[0])
    for raw in idx[1:]:
        cur = int(raw)
        if cur - prev - 1 <= merge_gap:
            prev = cur
        else:
            runs.append((start, prev + 1))
            start = prev = cur
    runs.append((start, prev + 1))
    return runs


def _occupied_runs(sub: np.ndarray, axis: int, min_line: int,
                   merge_gap: int, min_ink_ratio: float) -> List[Tuple[int, int]]:
    counts = sub.sum(axis=axis)
    flags = counts >= min_line
    runs = _flag_runs(flags, merge_gap)
    total_ink = int(sub.sum())
    min_ink = max(1, int(round(total_ink * min_ink_ratio)))
    kept: List[Tuple[int, int]] = []
    for a, b in runs:
        if axis == 0:
            ink = int(sub[:, a:b].sum())
        else:
            ink = int(sub[a:b, :].sum())
        if ink >= min_ink:
            kept.append((a, b))
    return kept


def _clamp_box(x0: int, y0: int, x1: int, y1: int, w: int, h: int) -> Box:
    x0 = max(0, min(w - 1, int(x0)))
    y0 = max(0, min(h - 1, int(y0)))
    x1 = max(x0 + 1, min(w, int(x1)))
    y1 = max(y0 + 1, min(h, int(y1)))
    return x0, y0, x1, y1


def _fail(detail: str) -> None:
    raise ReconError(f"{STRUCTURE_ERROR}（{detail}）")


def _column_alignment_error(col_runs: List[List[Tuple[int, int]]]) -> Optional[str]:
    """Reject rows whose cells drift out of their expected column slots."""
    for col_index in range(STRUCTURE_COLS):
        centers: List[float] = []
        widths: List[int] = []
        for cols in col_runs:
            cx0, cx1 = cols[col_index]
            centers.append((cx0 + cx1) / 2.0)
            widths.append(cx1 - cx0)
        med_center = float(np.median(centers))
        med_width = float(np.median(widths))
        tol = max(1.0, COLUMN_ALIGN_TOL * med_width)
        for row_index, center in enumerate(centers):
            if abs(center - med_center) > tol:
                return f"第 {row_index + 1} 排第 {col_index + 1} 格横向错位"
    return None


def detect_structure_layout(rgb: np.ndarray) -> Optional[Dict[str, Box]]:
    """Return 30 content-padded panel boxes, or None for a legacy single row.

    A multi-row layout that is not exactly 5 rows x 6 columns (including the
    removed 2x3 six-panel, 3x3 nine-panel and 4x6 24-panel boards, extra or
    missing panels, empty cells, misaligned rows or incomplete 30-panel boards)
    raises ReconError. Boxes are half-open (x0, y0, x1, y1) in original image
    coordinates and never overlap.
    """
    h, w = rgb.shape[:2]
    small, sx, sy = _thumbnail(rgb)
    th, tw = small.shape[:2]
    mask = _strong_mask(small)
    if mask is None:
        return None

    row_min_line = max(2, int(round(tw * 0.003)))
    row_runs = _occupied_runs(
        mask, axis=1,
        min_line=row_min_line,
        merge_gap=max(2, int(round(th * 0.004))),
        min_ink_ratio=0.005,
    )
    if len(row_runs) <= 1:
        return None
    if len(row_runs) != STRUCTURE_ROWS:
        _fail(f"检测到 {len(row_runs)} 排，需要 {STRUCTURE_ROWS} 排")

    row_col_runs: List[List[Tuple[int, int]]] = []
    for row_index, (ry0, ry1) in enumerate(row_runs):
        if not (0 <= ry0 < ry1 <= th):
            _fail(f"第 {row_index + 1} 排边界无效")
        sub = mask[ry0:ry1, :]
        band_h = max(1, ry1 - ry0)
        col_min_line = max(2, int(round(band_h * 0.004)))
        cols = _occupied_runs(
            sub, axis=0,
            min_line=col_min_line,
            merge_gap=max(2, int(round(tw * 0.003))),
            min_ink_ratio=0.01,
        )
        if len(cols) > STRUCTURE_COLS:
            seam_gap = max(2, int(round(tw * 0.015)))
            if seam_gap > max(2, int(round(tw * 0.003))):
                merged = _occupied_runs(
                    sub, axis=0,
                    min_line=col_min_line,
                    merge_gap=seam_gap,
                    min_ink_ratio=0.01,
                )
                if len(merged) == STRUCTURE_COLS:
                    cols = merged
        if len(cols) != STRUCTURE_COLS:
            _fail(
                f"第 {row_index + 1} 排分离出 {len(cols)} 格而非 {STRUCTURE_COLS} 格"
            )
        for cx0, cx1 in cols:
            if not (0 <= cx0 < cx1 <= tw):
                _fail(f"第 {row_index + 1} 排列边界无效")
        row_col_runs.append(cols)

    align_error = _column_alignment_error(row_col_runs)
    if align_error:
        _fail(align_error)

    # Map strong content runs to original coordinates and tighten each cell to
    # its own ink. Unequal row offsets, cell sizes and gaps are all allowed.
    content: Dict[str, Box] = {}
    for row_index, (ry0, ry1) in enumerate(row_runs):
        for col_index, (cx0, cx1) in enumerate(row_col_runs[row_index]):
            key = ROW_KEYS[row_index][col_index]
            ys, xs = np.nonzero(mask[ry0:ry1, cx0:cx1])
            if ys.size == 0:
                _fail(f"第 {row_index + 1} 排第 {col_index + 1} 格为空")
            py0 = ry0 + int(ys.min())
            py1 = ry0 + int(ys.max()) + 1
            px0 = cx0 + int(xs.min())
            px1 = cx0 + int(xs.max()) + 1
            if not (ry0 <= py0 < py1 <= ry1 and cx0 <= px0 < px1 <= cx1):
                _fail(f"第 {row_index + 1} 排第 {col_index + 1} 格越过格界")
            if px1 - px0 < 4 or py1 - py0 < 4:
                _fail(f"第 {row_index + 1} 排第 {col_index + 1} 格主体过小")
            x0 = int(np.floor(px0 / sx)) if sx < 1.0 else int(px0)
            y0 = int(np.floor(py0 / sy)) if sy < 1.0 else int(py0)
            x1 = int(np.ceil(px1 / sx)) if sx < 1.0 else int(px1)
            y1 = int(np.ceil(py1 / sy)) if sy < 1.0 else int(py1)
            content[key] = _clamp_box(x0, y0, x1, y1, w, h)

    boxes: Dict[str, Box] = {}
    for row_index in range(STRUCTURE_ROWS):
        row_keys = ROW_KEYS[row_index]
        for col_index, key in enumerate(row_keys):
            cx0, cy0, cx1, cy1 = content[key]
            cw, ch = cx1 - cx0, cy1 - cy0
            desired = max(16, min(160, int(round(0.04 * max(cw, ch)))))

            if col_index > 0:
                left_room = cx0 - content[row_keys[col_index - 1]][2]
            else:
                left_room = cx0
            if col_index < STRUCTURE_COLS - 1:
                right_room = content[row_keys[col_index + 1]][0] - cx1
            else:
                right_room = w - cx1
            if row_index > 0:
                prev_bottom = max(content[k][3] for k in ROW_KEYS[row_index - 1])
                top_room = cy0 - prev_bottom
            else:
                top_room = cy0
            if row_index < STRUCTURE_ROWS - 1:
                next_top = min(content[k][1] for k in ROW_KEYS[row_index + 1])
                bottom_room = next_top - cy1
            else:
                bottom_room = h - cy1
            if left_room < 0 or right_room < 0 or top_room < 0 or bottom_room < 0:
                _fail(f"第 {row_index + 1} 排第 {col_index + 1} 格与相邻格重叠")

            def margin(room: int, outer: bool) -> int:
                room = max(0, int(room))
                if outer:
                    # Keep at least one white pixel inside the crop border so
                    # white-background segmentation never sees a cut object.
                    return min(desired, room)
                if room < 2:
                    return 0
                return min(desired, max(1, room // 2))

            ml = margin(left_room, col_index == 0)
            mr = margin(right_room, col_index == STRUCTURE_COLS - 1)
            mt = margin(top_room, row_index == 0)
            mb = margin(bottom_room, row_index == STRUCTURE_ROWS - 1)
            box = _clamp_box(cx0 - ml, cy0 - mt, cx1 + mr, cy1 + mb, w, h)
            if box[2] - box[0] < 8 or box[3] - box[1] < 8:
                _fail(f"第 {row_index + 1} 排第 {col_index + 1} 格过小")
            boxes[key] = box

    if len(boxes) != STRUCTURE_ROWS * STRUCTURE_COLS:
        _fail(f"有效格数为 {len(boxes)} 而非 {STRUCTURE_ROWS * STRUCTURE_COLS}")
    keys = list(boxes)
    for i in range(len(keys)):
        ax0, ay0, ax1, ay1 = boxes[keys[i]]
        for j in range(i + 1, len(keys)):
            bx0, by0, bx1, by1 = boxes[keys[j]]
            if ax0 < bx1 and bx0 < ax1 and ay0 < by1 and by0 < ay1:
                _fail("分离出的单格边界相互重叠")
    return boxes
