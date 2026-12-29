"""从整张人物设定全景图取脸和服装。脸取首行的人脸格，服装取指定造型的三视图，拟合沿用旧版算法。"""

import json
import sys
from pathlib import Path

import cv2 as cv
import numpy as np
from PIL import Image

BLENDER = Path(__file__).resolve().parents[2] / "blender" / "character"
# 旧算法的取样半径按 5120 × 3328 的设定图标定；atlas126 仍归一到这个尺寸，legacy108 保持 4:3 原比例。
SIZES = {"atlas126": (5120, 3328), "legacy108": (4096, 3072)}
# 首行第 4…9 格是每隔 60 度的头像，第 7 格是后脑，没有脸。
FACES = (4, 5, 6, 8, 9)
# legacy108 的格子范围记在 1152 × 864 原图上，已避开标题、行标和格线。
LEGACY_X = (48, 1133)
LEGACY_Y = ((74, 177), (192, 261), (277, 346), (361, 432), (446, 513), (528, 598), (610, 681), (695, 759), (773, 844))
LEGACY_SIZE = (1152, 864)
# 换装所在的行与总套数；atlas126 每行 6 套共 12 套，legacy108 第 9 行只有 4 套。每套占正、侧、背三格。
OUTFITS = {"atlas126": ((6, 7), 12), "legacy108": ((9,), 4)}
# 旧版 select_faces 偏向下标 6 的格子。版式规定第 4 格是正脸，把它排到下标 6，与第 6 格互换。
SEAT = dict(zip(FACES, (6, 5, 4, 8, 9)))


def read(path, layout=None):
    """整图按版式归一到目标尺寸，默认同 atlas126。PNG、JPEG、其他尺寸和旧临时图都按相对比例读取。"""
    name = "atlas126" if layout is None else layout
    if name not in SIZES:
        raise ValueError(f"未知人物设定图版式 {layout!r}。")
    width, height = SIZES[name]
    with Image.open(path) as image:
        rgb = np.ascontiguousarray(image.convert("RGB"))
    if rgb.shape[:2] == (height, width):
        return rgb
    way = cv.INTER_CUBIC if rgb.shape[1] < width else cv.INTER_AREA
    return cv.resize(rgb, (width, height), interpolation=way)


def cell(sheet, layout, row, column):
    """第 row 行第 column 格在整图上的像素范围 (左, 上, 右, 下)，行、列都从 1 数起。"""
    height, width = sheet.shape[:2]
    atlas = layout == "atlas126"
    if layout not in OUTFITS or not 1 <= row <= (7 if atlas else 9) or not 1 <= column <= (18 if atlas else 12):
        raise ValueError(f"{layout} 版式没有第 {row} 行第 {column} 格。")
    if atlas:
        left, right, top, bottom = (column - 1) / 18, column / 18, (row - 1) / 7, row / 7
    else:
        base_w, base_h = LEGACY_SIZE
        span = (LEGACY_X[1] - LEGACY_X[0]) / 12
        left, right = (LEGACY_X[0] + span * (column - 1)) / base_w, (LEGACY_X[0] + span * column) / base_w
        top, bottom = (y / base_h for y in LEGACY_Y[row - 1])
    return round(left * width), round(top * height), round(right * width), round(bottom * height)


def cells(sheet, layout, row, columns):
    """取出一行里若干格的图像，顺序同 columns。"""
    return [sheet[top:bottom, left:right] for left, top, right, bottom in (cell(sheet, layout, row, c) for c in columns)]


def outfit_cells(layout, outfit):
    """造型所在的三视图格子。0 号取首行主装，其余按版式数到换装行。"""
    if layout not in OUTFITS:
        raise ValueError(f"未知人物设定图版式 {layout!r}。")
    if outfit == 0:
        return 1, (1, 2, 3)
    rows, total = OUTFITS[layout]
    if not 1 <= outfit <= total:
        raise ValueError(f"{layout} 全景图只有 {total} 套换装，没有第 {outfit} 套。")
    first = 3 * ((outfit - 1) % 6) + 1
    return rows[(outfit - 1) // 6], (first, first + 1, first + 2)


def face_cells(sheet, layout):
    """首行的人脸格放大后逐格检测，脸点的位置和深度换算回整图像素。"""
    import mediapipe as mp

    marks = {}
    with mp.solutions.face_mesh.FaceMesh(
        static_image_mode=True, max_num_faces=1, refine_landmarks=True, min_detection_confidence=0.20
    ) as mesh:
        for column in FACES:
            left, top, right, bottom = cell(sheet, layout, 1, column)
            crop = sheet[top:bottom, left:right]
            height, width = crop.shape[:2]
            # 卡通小脸放大后再送检。MediaPipe 内部还会缩到固定尺寸，放大不改变结果精度。
            scale = max(1.0, 512 / width)
            crop = cv.resize(crop, (round(width * scale), round(height * scale)), interpolation=cv.INTER_CUBIC)
            result = mesh.process(np.ascontiguousarray(crop))
            if not result.multi_face_landmarks:
                continue
            points = np.array(
                [
                    (p.x * width + left, p.y * height + top, p.z * width)
                    for p in result.multi_face_landmarks[0].landmark[:468]
                ]
            )
            span = np.linalg.norm(points[33] - points[263])
            cheek = np.linalg.norm(points[234] - points[454])
            if 24 < span < 650 and cheek > 60 and np.isfinite(points).all():
                marks[column] = points
    return marks


def dominant(pixels, avoid=()):
    """前景像素里占最多的一簇颜色。先剔除接近 avoid 的颜色，剔得剩不下时逐级放宽。"""
    pixels = np.asarray(pixels, np.float32).reshape(-1, 3)
    for skip in (avoid, avoid[:2], avoid[:1], ()):
        keep = pixels
        for tone in skip:
            keep = keep[np.linalg.norm(keep - tone, axis=1) > 48]
        if len(keep) >= max(40, 0.2 * len(pixels)):
            break
    if not len(keep):
        return None
    bins = (keep // 24).astype(np.int64)
    keys = (bins[:, 0] * 11 + bins[:, 1]) * 11 + bins[:, 2]
    values, counts = np.unique(keys, return_counts=True)
    core = keep[keys == values[counts.argmax()]].mean(axis=0)
    return np.median(keep[np.linalg.norm(keep - core, axis=1) < 48], axis=0)


class Body:
    """一格里的全身像。位置以头顶为原点、人物身高为单位，横坐标左负右正，纵坐标向下为正。"""

    def __init__(self, image, label):
        h, w = image.shape[:2]
        edge = np.concatenate(
            [
                image[: h // 8].reshape(-1, 3),
                image[h * 7 // 8 :].reshape(-1, 3),
                image[:, : w // 8].reshape(-1, 3),
                image[:, w * 7 // 8 :].reshape(-1, 3),
            ]
        )
        self.image = image
        self.bg = np.median(edge, axis=0)
        mask = (np.linalg.norm(image.astype(np.float32) - self.bg, axis=-1) > 34).astype(np.uint8)
        # 开运算去掉格线和标题，闭运算接回脖子等细处，然后只留最大的一块。
        k = max(3, round(h * 0.015)) | 1
        kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, (k, k))
        mask = cv.morphologyEx(mask, cv.MORPH_OPEN, kernel)
        mask = cv.morphologyEx(mask, cv.MORPH_CLOSE, kernel)
        count, labels, stats, _ = cv.connectedComponentsWithStats(mask, connectivity=8)
        areas = stats[1:, cv.CC_STAT_AREA]
        if not len(areas) or areas.max() < 0.05 * h * w:
            raise ValueError(f"{label}的格子里没有辨认到全身人物，请确认是完整的全身像。")
        mask = (labels == 1 + int(areas.argmax())).astype(np.uint8)
        contours, _ = cv.findContours(mask, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE)
        # 填实轮廓，接近背景色的浅色衣料也算进人物。
        self.solid = np.zeros_like(mask)
        cv.drawContours(self.solid, contours, -1, 1, cv.FILLED)
        ys, xs = np.nonzero(self.solid)
        self.top, self.height = int(ys.min()), int(ys.max() - ys.min() + 1)
        self.center = (int(xs.min()) + int(xs.max())) / 2

    def _box(self, dx, dy, w, h):
        x, y = round(self.center + dx * self.height), round(self.top + dy * self.height)
        hw, hh = max(1, round(w * self.height / 2)), max(1, round(h * self.height / 2))
        return slice(max(0, y - hh), y + hh), slice(max(0, x - hw), x + hw)

    def inside(self, dx, dy, w, h):
        """比例坐标矩形里属于人物的像素。"""
        rows, cols = self._box(dx, dy, w, h)
        return self.image[rows, cols][self.solid[rows, cols] > 0]

    def window(self, dx, dy, w, h):
        """比例坐标矩形里的整块像素，含背景。"""
        rows, cols = self._box(dx, dy, w, h)
        return np.ascontiguousarray(self.image[rows, cols])


def head_cell(rgb, layout, column):
    """首行头像格里最大的前景人物，返回裁切、背景、掩码和上下边界。"""
    left, top, right, bottom = cell(rgb, layout, 1, column)
    crop = rgb[top:bottom, left:right].astype(np.float32)
    h, w = crop.shape[:2]
    k = max(4, round(min(h, w) * 0.055))
    m = max(2, round(min(h, w) * 0.045))
    corners = np.concatenate(
        [
            crop[m : m + k, m : m + k].reshape(-1, 3),
            crop[m : m + k, w - m - k : w - m].reshape(-1, 3),
            crop[h - m - k : h - m, m : m + k].reshape(-1, 3),
            crop[h - m - k : h - m, w - m - k : w - m].reshape(-1, 3),
        ]
    )
    bg = np.median(corners, axis=0)
    fg = (np.linalg.norm(crop - bg, axis=-1) > 30).astype(np.uint8)
    size = max(3, round(min(h, w) * 0.03)) | 1
    fg = cv.morphologyEx(fg, cv.MORPH_OPEN, cv.getStructuringElement(cv.MORPH_ELLIPSE, (size, size)))
    count, labels, stats, _ = cv.connectedComponentsWithStats(fg, connectivity=8)
    if count <= 1:
        return None
    biggest = 1 + int(stats[1:, cv.CC_STAT_AREA].argmax())
    if stats[biggest, cv.CC_STAT_AREA] < 0.12 * h * w:
        return None
    mask = labels == biggest
    ys = np.nonzero(mask.any(axis=1))[0]
    return crop, bg, mask, int(ys.min()), int(ys.max())


def crown_tone(rgb, layout):
    """兜底取头发顶部中央一块，避免回落到前额肤色。"""
    for column in (7, 8, 6, 5, 9, 4):
        data = head_cell(rgb, layout, column)
        if data is None:
            continue
        crop, _, mask, top, bottom = data
        span = bottom - top
        if span < 24:
            continue
        rows = np.arange(crop.shape[0])[:, None]
        pixels = crop[mask & (rows >= top + 0.02 * span) & (rows <= top + 0.22 * span)]
        if len(pixels) >= 80:
            return np.median(pixels, axis=0)
    return None


def hair_color(rgb, layout, skin):
    """全景图发色：优先后脑，再侧面多点，避开背景与肤色，不压暗浅发。"""
    tones = {}
    for column in (7, 8, 6, 5, 9, 4):
        data = head_cell(rgb, layout, column)
        if data is None:
            continue
        crop, bg, mask, top, bottom = data
        span = bottom - top
        if span < 24:
            continue
        rows = np.arange(crop.shape[0])[:, None]
        pixels = crop[mask & (rows <= top + 0.52 * span)]
        if len(pixels) < 80:
            continue
        if column != 7:
            keep = pixels[np.linalg.norm(pixels - skin, axis=1) > 40]
            if len(keep) >= max(80, 0.25 * len(pixels)):
                pixels = keep
        tone = dominant(pixels)
        if tone is None or np.linalg.norm(tone - bg) < 28:
            continue
        if column != 7 and np.linalg.norm(tone - skin) < 24:
            continue
        tones[column] = np.asarray(tone, np.float32)
    back = [tones[c] for c in (7, 8) if c in tones]
    side = [tones[c] for c in (6, 5, 9) if c in tones]
    pool = back + back[:1] + side if back else side
    if not pool and 4 in tones:
        pool = [tones[4]]
    if not pool:
        return crown_tone(rgb, layout)
    pool = np.asarray(pool, np.float32)
    middle = np.median(pool, axis=0)
    close = pool[np.linalg.norm(pool - middle, axis=1) < 90]
    return np.median(close if len(close) else pool, axis=0)


def hair_length(rgb, layout, skin, hair):
    """按后脑主、侧面辅测量头发向下覆盖程度，返回 (是否齐肩, 分数)。"""
    seen = {}
    for column in (7, 8, 6, 5, 9):
        data = head_cell(rgb, layout, column)
        if data is None:
            continue
        crop, bg, mask, top, bottom = data
        span = bottom - top
        if span < 24:
            continue
        rows = np.arange(crop.shape[0])[:, None]
        low = mask & (rows >= top + 0.78 * span)
        clothes = dominant(crop[low]) if low.sum() > 80 else None
        tones = [hair, skin, bg] + ([clothes] if clothes is not None else [])
        dists = np.stack([np.linalg.norm(crop - tone, axis=-1) for tone in tones])
        which = dists.argmin(axis=0)
        hm = (mask & (which == 0) & (dists[0] < 64)).astype(np.uint8)
        count, labels, stats, _ = cv.connectedComponentsWithStats(hm, connectivity=8)
        keepmask = np.zeros(mask.shape, bool)
        for i in range(1, count):
            if (
                stats[i, cv.CC_STAT_TOP] <= top + 0.24 * span
                and stats[i, cv.CC_STAT_AREA] >= 0.008 * span * span
            ):
                keepmask |= labels == i
        hy = np.nonzero(keepmask)[0]
        if len(hy) < 0.01 * span * span:
            continue
        reach = float(np.percentile((hy - top) / span, 95))
        band = ((rows >= top + 0.50 * span) & (rows <= top + 0.68 * span))[:, 0]
        cover = float(keepmask[band].sum() / max(1, int(mask[band].sum())))
        seen[column] = (reach, cover)
    back = [c for c in (7, 8) if c in seen and seen[c][0] >= 0.58 and seen[c][1] >= 0.32]
    side = [c for c in (6, 5, 9) if c in seen and seen[c][0] >= 0.58 and seen[c][1] >= 0.20]
    if back:
        long = len(back) + len(side) >= 2
    else:
        long = len(side) >= 2 and all(seen[c][0] >= 0.62 for c in side)
    good = [seen[c][0] for c in back + side]
    return bool(long), float(np.median(good)) if good else 0.0


def garment(views, skin, hair, work, label):
    """从造型的正、侧、背三视图取主面料、内搭和裤装，写出与旧版相同的布料贴图和取色。"""
    from textile import color, woven_tile

    front, _, back = (Body(view, label) for view in views)
    # 主料避开中线的内搭、头发和手：背面取躯干两侧，正面只取两只袖子。
    spots = [(back, dx, dy) for dx in (-0.135, -0.075, 0.075, 0.135) for dy in (0.27, 0.33, 0.39)]
    spots += [(front, dx, dy) for dx in (-0.135, 0.135) for dy in (0.27, 0.33)]
    pixels = np.concatenate([body.inside(dx, dy, 0.07, 0.07) for body, dx, dy in spots])
    fabric = dominant(pixels, (skin, hair, front.bg))
    if fabric is None:
        raise ValueError(f"{label}的格子里没有取到衣料，请确认是完整的全身像。")

    def match(tile):
        return np.mean(np.linalg.norm(tile.astype(np.float32) - fabric, axis=-1) < 48)

    # 布样取最接近主料的那一块，混进的背景和别的颜色越少分越高。
    tile = max([body.window(dx, dy, 0.09, 0.1) for body, dx, dy in spots], key=match)
    cloth_map, surface, base = woven_tile(tile, True)

    def write(name, values):
        if not cv.imwrite(str(work / name), np.clip(values, 0, 255).astype("uint8")[:, :, ::-1]):
            raise OSError("无法保存衣料贴图。")

    write("cloth.png", cloth_map)
    write("surface.png", surface)
    # 内搭在正面胸口中线，裤装在正面大腿到膝盖，横跨两腿。
    shirt = dominant(front.inside(0, 0.25, 0.05, 0.07), (skin,))
    leg = dominant(front.inside(0, 0.65, 0.24, 0.18), (skin, front.bg))
    leg = base * 0.66 if leg is None else leg
    return {
        "fabric": color(base),
        "trim": color(np.clip(np.percentile(tile.reshape(-1, 3), 89, axis=0) * 1.25 + 12, 0, 255)),
        "lining": color(base * 0.70),
        "shirt": color(base if shirt is None else shirt),
        "trousers": color(leg),
        "shoes": color(leg * 0.67),
        "open": bool(shirt is not None and np.linalg.norm(shirt - base) > 43),
    }


def fit(sheet, work, layout, outfit):
    """整图拟合。产物与旧版 prepare 相同：model.json 和 face、cloth、surface 三张贴图。"""
    if layout not in OUTFITS:
        raise ValueError(f"未知人物设定图版式 {layout!r}。")
    if str(BLENDER) not in sys.path:
        sys.path.insert(0, str(BLENDER))
    from face import make_face
    from sheet import palette, select_faces
    from textile import color

    cv.setNumThreads(2)
    rgb = read(sheet, layout)
    row, columns = outfit_cells(layout, outfit)
    marks = {SEAT[c]: points for c, points in face_cells(rgb, layout).items()}
    try:
        front, opened, useful = select_faces(marks)
    except ValueError as error:
        raise ValueError("首行没有同时辨认到闭口正脸和侧脸，请换一张首行人脸清晰的整图。") from error
    seat = {index: c for c, index in SEAT.items()}
    used = "、".join(str(seat[index]) for index in useful)
    print(f"首行辨认到 {len(marks)} 张脸，闭口正脸取自第 {seat[front]} 格，参与拟合的还有第 {used} 格。", flush=True)
    if all(index == front for index in useful):
        print("侧脸没有参与拟合，五官只按正脸重建。", flush=True)
    skin, fallback_hair = palette(rgb, marks[front])
    measured = hair_color(rgb, layout, skin)
    hair = fallback_hair if measured is None else measured
    long_hair, hair_score = hair_length(rgb, layout, skin, hair)
    model = make_face(rgb, marks, front, opened, useful, skin, work)
    label = "首行主装" if outfit == 0 else f"第 {outfit} 套造型"
    model.update(garment(cells(rgb, layout, row, columns), skin, hair, work, label))
    model.update(
        look=1,
        style="casual",
        skin=color(skin),
        hair=color(hair),
        shadow=color(skin * [0.78, 0.65, 0.55]),
        highlight=color(hair * 1.28 + 6),
        long_hair=long_hair,
        hair_length=round(hair_score, 3),
    )
    (work / "model.json").write_text(json.dumps(model, allow_nan=False))
    print(f"{label}取自第 {row} 行第 {columns[0]}…{columns[-1]} 格。", flush=True)
