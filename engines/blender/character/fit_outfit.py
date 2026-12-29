"""按参考模板逐格量衣，保留原始骨骼和衣料形态键。"""

import json
from pathlib import Path
import sys

import cv2 as cv
import numpy as np

from textile import color, woven_tile


def profile(cell):
    """排除格线和背景，按身高归一化返回袖子及下摆的外轮廓宽度。"""
    cell = cell[12:-12, 8:-8]
    background = np.median(np.vstack([cell[:10], cell[-10:]]).reshape(-1, 3), axis=0)
    mask = np.max(np.abs(cell.astype(np.float32) - background.astype(np.float32)), axis=2) > 13
    rows = np.flatnonzero(mask.sum(axis=1) > 6)
    if not len(rows):
        return None
    top, end = rows[0], rows[-1] + 1
    height = end - top
    if height < 0.13 * len(mask) or height > 0.99 * len(mask):
        return None
    widths = mask.shape[1] - mask.argmax(axis=1) - mask[:, ::-1].argmax(axis=1)

    def span(start, stop):
        values = widths[top + int(height * start) : top + int(height * stop)]
        return np.median(values) / height

    sleeve, hem = span(.23, .46), span(.73, .94)
    if min(sleeve, hem) < .06 or max(sleeve, hem) > 1.65:
        return None
    return height, sleeve, hem


def fit_outline(sheet, reference, rows):
    paired = []
    for row in range(rows):
        y = slice(round(row * 2560 / rows), round((row + 1) * 2560 / rows))
        for col in range(24):
            x = slice(round(col * 5120 / 24), round((col + 1) * 5120 / 24))
            target = profile(sheet[y, x])
            source = profile(reference[y, x])
            if source and target and .75 < target[0] / source[0] < 1.28:
                paired.append((source[0], target[1] / source[1], target[2] / source[2]))
    # 人物数或排版失配时，保留原版型，仍然可用新贴图。
    if len(paired) < rows * 6:
        return dict(sleeve=1, hem=1, fold=1)
    heights, sleeves, hems = np.asarray(paired).T
    crouch = heights < .81 * np.percentile(heights, 90)
    hem = np.median(hems[~crouch])
    # 屈膝时衣料在地面的额外铺展随折叠强度调整，不能把它计入站姿裙宽。
    fold = np.median(hems[crouch]) / hem if crouch.sum() >= 6 else 1.
    return dict(
        sleeve=round(float(np.clip(np.median(sleeves), .85, 1.3)), 3),
        hem=round(float(np.clip(hem, .85, 1.3)), 3),
        fold=round(float(np.clip(fold, .7, 1.3)), 3),
    )


def read(name):
    image = cv.imread(name, cv.IMREAD_COLOR)
    if image is None or image.shape[:2] != (3328, 5120):
        raise ValueError("请使用 5120 × 3328 的完整总图。")
    return image[:, :, ::-1]


def fit(rows, style):
    sheet = read("sheet.jpg")
    values = fit_outline(sheet, read("reference.jpg"), rows)
    if style == "casual":
        values["fold"] = 1
    # 从 2:1 的主布样中截正方形，保留刺绣宽高比。浅色花纹作为锁边色。
    tile = sheet[2584:3304, 408:1128]
    cloth, _, base = woven_tile(tile, False)
    pixels = tile.reshape(-1, 3)
    luma = np.mean(pixels, axis=1)
    trim = np.median(pixels[luma >= np.percentile(luma, 91)], axis=0)
    values.update(color="#" + color(base), trim="#" + color(trim), repeat=1)
    if not cv.imwrite("texture.jpg", np.clip(cloth, 0, 255).astype(np.uint8)[:, :, ::-1], [cv.IMWRITE_JPEG_QUALITY, 96]):
        raise OSError("保存贴图失败。")
    Path("fit.json").write_text(json.dumps(values), encoding="utf-8")


if __name__ == "__main__":
    cv.setNumThreads(2)
    fit(int(sys.argv[1]), sys.argv[2])
