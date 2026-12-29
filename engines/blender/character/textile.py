"""Sample fabric within the chosen outfit cell and make edge-matched, woven tiles."""

import cv2 as cv
import numpy as np


def color(rgb):
    return "".join(f"{int(c):02x}" for c in np.clip(rgb, 0, 255))


def swatch(sheet, look, casual):
    # 主装用背面无手部遮挡的布料，另外三套从递物、跑动、下蹲的服装内取样。
    column = (2, 4, 5, 6)[look - 1]
    x = round(sheet.shape[1] * column / 7)
    y = 132
    # 位置相对于各格左上角，适配不同构图时在邻近部位查找连续面料。
    regions = [
        (0.50, 0.76, 0.305, 0.229),
        (0.472, 0.627, 0.153, 0.20),
        (0.536, 0.594, 0.174, 0.18),
        (0.486, 0.881, 0.27, 0.105),
    ]
    if casual:
        regions = [
            (0.389, 0.330, 0.092, 0.162),
            (0.481, 0.361, 0.118, 0.103),
            (0.525, 0.343, 0.112, 0.106),
            (0.568, 0.552, 0.113, 0.094),
        ]
    cx, cy, w, h = regions[look - 1]
    panel = sheet[y : y + 1060, x : x + 731]
    bg = np.median(np.vstack([panel[30:150, :70].reshape(-1, 3), panel[30:150, -70:].reshape(-1, 3)]), axis=0)
    options = []
    for dr, dc in [(0, 0), (0, -0.06), (0, 0.06), (-0.08, 0), (0.06, 0), (-0.05, -0.04), (0.06, 0.04)]:
        crop = panel[
            round((cy + dr - h / 2) * 1060) : round((cy + dr + h / 2) * 1060),
            round((cx + dc - w / 2) * 731) : round((cx + dc + w / 2) * 731),
        ]
        light = crop.astype(float)
        distance = np.linalg.norm(light - bg, axis=-1)
        score = np.mean(distance > 12) - 2.2 * (abs(dc) + abs(dr)) - 0.10 * np.mean(distance < 8)
        options.append((score, crop))
    return max(options, key=lambda item: item[0])[1]


def woven_tile(tile, casual):
    size = 768
    a = cv.resize(tile, (size, size), interpolation=cv.INTER_CUBIC).astype("float32")
    base = np.median(a.reshape(-1, 3), axis=0)
    # Keep the embroidered high frequencies. Suppress broad baked-in shadows over actual folds.
    blurred = cv.GaussianBlur(a, (0, 0), 32.0)
    a -= 0.46 * (blurred - base)
    if casual:
        a = base + 0.29 * (a - base)
    for axis in (0, 1):
        v = a.swapaxes(0, axis)
        n = 42
        w = np.linspace(0.5, 1, n)[:, None, None]
        first = v[:n].copy()
        last = v[-n:][::-1].copy()
        v[:n] = first * w + last * (1 - w)
        v[-n:] = (last * w + first * (1 - w))[::-1]
    brightness = np.mean(a, axis=-1)
    t = np.clip((brightness - np.median(brightness)) / 102, 0, 1)
    y, x = np.mgrid[:size, :size]
    weave = 2 * np.sin((x + y) * 2.18) + 1.3 * np.cos((x - y) * 2.67)
    surface = np.stack([t * 0 + 255, 168 - 67 * t + weave, t * (98 if not casual else 14)], -1)
    return a + weave[..., None], surface, base


def bake(sheet, look, casual, work):
    tile = swatch(sheet, look, casual)
    cloth_map, surface, base = woven_tile(tile, casual)

    def write(name, values):
        pixels = np.clip(values, 0, 255).astype("uint8")
        if not cv.imwrite(str(work / name), pixels[:, :, ::-1]):
            raise OSError("无法保存衣料贴图。")

    write("cloth.png", cloth_map)
    write("surface.png", surface)
    trim = np.clip(np.percentile(tile.reshape(-1, 3), 89, axis=0) * 1.25 + 12, 0, 255)
    notes = {
        "fabric": color(base),
        "trim": color(trim),
        "lining": color(base * 0.70),
        "shoes": color(base * 0.55),
    }
    if casual:
        # 识别上装是否敞开。前片与侧片差异小的套装使用闭合式上衣。
        x = round(sheet.shape[1] * (2, 4, 5, 6)[look - 1] / 7)
        panel = sheet[132:1192, x : x + 731]
        center = np.median(panel[292:441, 351:385], axis=(0, 1)) if look == 1 else base
        leg_x, leg_y = [(0.436, 0.724), (0.436, 0.685), (0.552, 0.637), (0.647, 0.711)][look - 1]
        u, v = int(leg_x * 731), int(leg_y * 1060)
        cloth = np.median(panel[v - 47 : v + 47, u - 24 : u + 24], axis=(0, 1))
        if np.linalg.norm(cloth - np.median(panel[:90, :90], axis=(0, 1))) < 18:
            cloth = base * 0.66
        notes.update(
            shirt=color(center),
            trousers=color(cloth),
            shoes=color(cloth * 0.67),
            open=np.linalg.norm(center - base).item() > 43,
        )
    return notes
