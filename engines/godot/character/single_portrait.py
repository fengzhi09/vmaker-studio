"""用单张正面全身定妆图拟合人物：前视人脸单视角重建，真实测色与形体，不虚构多视角。"""

import json
import sys
from pathlib import Path

import cv2 as cv
import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
BLENDER = HERE.parents[1] / "blender" / "character"


def _paths():
    for folder in (str(HERE), str(BLENDER)):
        if folder not in sys.path:
            sys.path.insert(0, folder)


def _landmarks(mesh, crop, box, scale):
    left, top, right, bottom = box
    width, height = right - left, bottom - top
    if scale != 1.0:
        resized = cv.resize(crop, (round(width * scale), round(height * scale)), interpolation=cv.INTER_CUBIC)
    else:
        resized = crop
    result = mesh.process(np.ascontiguousarray(resized))
    if not result.multi_face_landmarks:
        return None
    points = np.array(
        [
            (p.x * width + left, p.y * height + top, p.z * width)
            for p in result.multi_face_landmarks[0].landmark[:468]
        ],
        dtype=np.float64,
    )
    span = np.linalg.norm(points[33, :2] - points[263, :2])
    cheek = np.linalg.norm(points[234, :2] - points[454, :2])
    if 10 < span < 650 and cheek > 16 and np.isfinite(points).all():
        return points
    return None


def detect_face(rgb):
    """在单张正面全身定妆图中检测人脸，先整图再放大头部局部，坐标统一折算回原图像素。"""
    import mediapipe as mp

    height, width = rgb.shape[:2]
    head_top, body_center, body_height = 0, width / 2, float(height)
    if str(HERE) not in sys.path:
        sys.path.insert(0, str(HERE))
    try:
        from panorama import Body

        body = Body(rgb, "定妆图")
        head_top, body_center, body_height = body.top, body.center, float(body.height)
    except (ValueError, OSError):
        pass
    boxes = [(0, 0, width, height)]
    # 全身图里的脸通常只占整图很小一块；按人物身高比例逐步收紧头部区域并放大后再送检。
    for ratio, span in ((0.46, 0.60), (0.34, 0.44), (0.28, 0.32), (0.24, 0.24), (0.42, 0.80)):
        top = max(0, round(head_top - 0.02 * body_height))
        bottom = min(height, round(head_top + ratio * body_height))
        half = max(8, round(body_height * span / 2))
        left, right = max(0, round(body_center - half)), min(width, round(body_center + half))
        if right - left > 16 and bottom - top > 16 and (left, top, right, bottom) not in boxes:
            boxes.append((left, top, right, bottom))
    # 兜底取整图上半部中央，兼容背景不均匀导致人物轮廓识别失败的定妆图。
    boxes.append((round(width * 0.2), 0, round(width * 0.8), round(height * 0.5)))
    with mp.solutions.face_mesh.FaceMesh(
        static_image_mode=True, max_num_faces=1, refine_landmarks=True, min_detection_confidence=0.20
    ) as mesh:
        for box in boxes:
            left, top, right, bottom = box
            crop = rgb[top:bottom, left:right]
            if crop.size == 0:
                continue
            crop_width = right - left
            scale = min(4.0, max(1.0, 512.0 / crop_width))
            longest = max(right - left, bottom - top) * scale
            if longest > 2048:
                scale = 2048.0 / max(right - left, bottom - top)
            points = _landmarks(mesh, crop, box, scale)
            if points is not None:
                return points
    return None


def swatch(image, point, radius):
    """按人脸尺度取点周围中位色，避免小脸时固定半径越过五官边界。"""
    radius = max(2, int(round(radius)))
    x, y = np.rint(np.asarray(point[:2])).astype(int)
    x = int(np.clip(x, radius, image.shape[1] - 1 - radius))
    y = int(np.clip(y, radius, image.shape[0] - 1 - radius))
    return np.median(image[y - radius : y + radius, x - radius : x + radius, :], axis=(0, 1))


def portrait_palette(rgb, points, body=None):
    """单张正脸取肤色与发色：沿用 sheet.palette 的采样点，半径随脸宽缩放。"""
    cheek = float(np.linalg.norm(points[454, :2] - points[234, :2]))
    face = max(cheek, 24.0)
    skin = np.median(
        [swatch(rgb, points[i], face * 0.045) for i in (50, 280, 117, 346, 205, 425)], axis=0
    )
    strand = points[10] - points[152]
    hair = np.median([swatch(rgb, points[10] + strand * s, face * 0.075) for s in (0.085, 0.125, 0.16)], axis=0)
    if np.linalg.norm(hair - skin) < 32:
        hair = skin * 0.17
    if body is not None and (np.linalg.norm(hair - body.bg) < 26 or np.linalg.norm(hair - skin) < 24):
        from panorama import dominant

        crown = dominant(body.inside(0, 0.07, 0.22, 0.14), (skin, body.bg))
        if crown is not None:
            hair = np.asarray(crown, dtype=np.float32)
    return skin, hair


def portrait_hair_length(rgb, points, body, skin, hair, fabric):
    """单视图测发长：人物轮廓内发色像素相对头顶和下巴的下探与肩部覆盖程度。"""
    top = float(body.top)
    head = max(8.0, float(points[152, 1]) - top)
    image = rgb.astype(np.float32)
    others = [skin, body.bg, fabric]
    near_hair = np.linalg.norm(image - hair, axis=-1) < 46
    near_other = np.zeros_like(near_hair)
    for tone in others:
        near_other |= np.linalg.norm(image - tone, axis=-1) < 36
    hm = (near_hair & ~near_other & (body.solid > 0)).astype(np.uint8)
    count, labels, stats, _ = cv.connectedComponentsWithStats(hm, connectivity=8)
    keep = np.zeros(hm.shape, dtype=bool)
    for i in range(1, count):
        if stats[i, cv.CC_STAT_TOP] <= top + 0.55 * head and stats[i, cv.CC_STAT_AREA] >= 0.05 * head * head:
            keep |= labels == i
    ys = np.nonzero(keep)[0]
    if len(ys) < 0.05 * head * head:
        return False, 0.0
    reach = float(np.percentile(ys - top, 95)) / head
    rows = np.arange(hm.shape[0])
    band = (rows >= top + 0.95 * head) & (rows <= top + 1.35 * head)
    mask = body.solid[band] > 0
    total = float(mask.sum())
    cover = float((keep[band] & mask).sum() / total) if total > 0 else 0.0
    return bool(reach >= 1.18 and cover >= 0.25), reach


def body_shape(body, points):
    """从人物轮廓真实量取头身比例与肩腰胯宽度，不依赖任何固定造型。"""
    height = float(body.height)

    def width_at(dy):
        y = int(round(body.top + dy * height))
        half = max(1, int(round(0.015 * height)))
        band = body.solid[max(0, y - half) : min(body.solid.shape[0], y + half + 1)]
        cols = np.nonzero(band.any(axis=0))[0]
        return round(float(cols[-1] - cols[0] + 1) / height, 4) if len(cols) else 0.0

    return {
        "heightPx": int(body.height),
        "headToBody": round((float(points[152, 1]) - float(body.top)) / height, 4),
        "shoulders": width_at(0.22),
        "waist": width_at(0.40),
        "hips": width_at(0.52),
    }


def portrait_garment(rgb, body, skin, hair, work):
    """单张正面像测主面料、内搭、裤装与鞋色，复用旧版织纹与主色聚类工具。"""
    from panorama import dominant
    from textile import color, woven_tile

    # 主料避开头脸、内搭中线与背景：取两侧袖口附近与躯干两侧，不合成侧背视图。
    spots = [(dx, dy) for dx in (-0.145, 0.145) for dy in (0.26, 0.32)]
    spots += [(dx, dy) for dx in (-0.085, 0.085) for dy in (0.32, 0.38)]
    pixels = np.concatenate([body.inside(dx, dy, 0.07, 0.07) for dx, dy in spots])
    fabric = dominant(pixels, (skin, hair, body.bg))
    if fabric is None:
        raise ValueError("定妆图中没有取到衣料，请确认是完整的正面全身像。")

    def match(tile):
        return np.mean(np.linalg.norm(tile.astype(np.float32) - fabric, axis=-1) < 48)

    tile = max([body.window(dx, dy, 0.09, 0.1) for dx, dy in spots], key=match)
    cloth_map, surface, base = woven_tile(tile, True)

    def write(name, values):
        if not cv.imwrite(str(work / name), np.clip(values, 0, 255).astype("uint8")[:, :, ::-1]):
            raise OSError("无法保存衣料贴图。")

    write("cloth.png", cloth_map)
    write("surface.png", surface)
    # 内搭在正面胸口中线，裤装在正面大腿到膝盖，鞋在脚部；都避开背景与肤色后真实取色。
    shirt = dominant(body.inside(0, 0.25, 0.05, 0.07), (skin,))
    leg = dominant(body.inside(0, 0.65, 0.24, 0.18), (skin, body.bg, hair))
    leg = base * 0.66 if leg is None else leg
    shoes = dominant(body.inside(0, 0.94, 0.26, 0.07), (skin, body.bg, leg))
    shoes = leg * 0.67 if shoes is None else shoes
    notes = {
        "fabric": color(base),
        "trim": color(np.clip(np.percentile(tile.reshape(-1, 3), 89, axis=0) * 1.25 + 12, 0, 255)),
        "lining": color(base * 0.70),
        "shirt": color(base if shirt is None else shirt),
        "trousers": color(leg),
        "shoes": color(shoes),
        "open": bool(shirt is not None and np.linalg.norm(shirt - base) > 43),
    }
    return notes, base


def fit(sheet, work):
    """单张定妆图拟合。输出与旧版 prepare 相同的 model.json 和三张贴图，供模板复原与六段动作验证。"""
    sys.dont_write_bytecode = True
    _paths()
    from face import make_face
    from panorama import Body
    from textile import color

    cv.setNumThreads(2)
    with Image.open(sheet) as image:
        rgb = np.ascontiguousarray(image.convert("RGB"))
    if rgb.shape[0] < 64 or rgb.shape[1] < 64:
        raise ValueError("定妆图分辨率过低，请提供正面全身人像。")
    points = detect_face(rgb)
    if points is None:
        raise ValueError("定妆图中没有辨认到正脸，请换一张正面全身、五官清晰的定妆图。")
    body = Body(rgb, "定妆图")
    skin, hair = portrait_palette(rgb, points, body)
    # 只有一张正脸：front 与 useful 都是它本人，opened 为 None 时沿用模板闭口形态，不虚构其他视角。
    model = make_face(rgb, {0: points}, 0, None, [0], skin, work)
    notes, base = portrait_garment(rgb, body, skin, hair, work)
    long_hair, hair_score = portrait_hair_length(rgb, points, body, skin, hair, base)
    model.update(notes)
    model.update(
        look=1,
        style="casual",
        skin=color(skin),
        hair=color(hair),
        shadow=color(skin * [0.78, 0.65, 0.55]),
        highlight=color(hair * 1.28 + 6),
        long_hair=long_hair,
        hair_length=round(hair_score, 3),
        single_portrait=True,
        shape=body_shape(body, points),
    )
    (work / "model.json").write_text(json.dumps(model, allow_nan=False))
    print(
        f"单张定妆图辨认到正脸，肤色 {model['skin']}、发色 {model['hair']}、主面料 {model['fabric']}，"
        f"{'齐肩发' if long_hair else '短发'}。",
        flush=True,
    )
