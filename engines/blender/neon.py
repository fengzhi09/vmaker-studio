"""《断电以后》原剪辑的构图与调色。ID 图跟随几何位移，不做颜色插值。"""
from hashlib import sha256
import json
import math
from pathlib import Path

import cv2
import numpy as np

# 效果表只允许由双工程和原剪辑表生成的这一个版本。
EFFECTS_SHA256 = 'c70711c57823b7b0d035255d1d59e59f15e2946f528e33d59842272374224022'
SIZE = (1280, 720)


def timeline(raw):
    if not isinstance(raw, str) or sha256(raw.encode()).hexdigest() != EFFECTS_SHA256:
        raise ValueError('原剪辑表校验失败')
    return json.loads(raw)


def ramp(points, channels):
    return np.stack([np.interp(np.arange(256), points, c) for c in channels], axis=-1)[None].astype(np.uint8)


TONE = ramp([0, 24, 80, 140, 205, 255], [
    [8, 29, 84, 147, 212, 253], [4, 26, 81, 142, 208, 251], [2, 21, 80, 141, 208, 252],
])
BLUE = ramp([0, 94, 156, 225, 255], [
    [4, 7, 66, 232, 255], [2, 6, 54, 202, 250], [3, 3, 12, 34, 130],
])
SIDES = (
    ramp([0, 210, 255], [[10, 71, 118], [4, 61, 183], [22, 255, 255]]),
    ramp([0, 210, 255], [[15, 235, 251], [1, 178, 235], [8, 48, 144]]),
)


def ease(value):
    return 1 - (1 - max(0, min(1, value))) ** 3


def bloom(frame, energy):
    small = cv2.resize(frame, (256, 144), interpolation=cv2.INTER_AREA)
    glow = cv2.GaussianBlur(cv2.subtract(small, (106, 126, 112, 0)), (9, 9), 3)
    return cv2.addWeighted(frame, 1, cv2.resize(glow, SIZE), energy, 0)


def fragment(frame, now, strength, mask):
    rng = np.random.default_rng(now + 101)
    for _ in range(7):
        y = int(rng.uniform(5, 708))
        height = int(rng.uniform(2, 28))
        offset = int(rng.uniform(-55, 55) * strength)
        block = frame[y:y + height]
        block[:] = np.roll(block, offset, axis=1)
    if not mask:
        for channel, shift in ((2, 1), (0, -1)):
            frame[:, :, channel] = np.roll(frame[:, :, channel], shift * int(11 * strength), axis=1)


def split(frame, power, mask):
    center = frame[:, 454:826].copy()
    # 淡入和淡出时保留占比最大的几何，避免将两个编号混成第三个部件。
    if mask:
        if power >= .5:
            side = cv2.resize(center, (454, 720), interpolation=cv2.INTER_NEAREST_EXACT)
            frame[:, :454] = frame[:, 826:] = side
    else:
        gray = cv2.cvtColor(cv2.resize(center, (454, 720)), cv2.COLOR_BGR2GRAY)
        mono = cv2.cvtColor(gray, cv2.COLOR_GRAY2BGR)
        for sub, colors in zip((frame[:, :454], frame[:, 826:]), SIDES):
            cv2.addWeighted(cv2.LUT(mono, colors), power, sub, 1 - power, 0, sub)
    for x in (454, 826):
        cv2.line(frame, (x, 0), (x, 719), 0 if mask else (4, 3, 8), 4)


def grade(frame, now, effect):
    edit, beat, i, count, power, _ = effect
    if edit == 'pan' and i < 6:
        frame = cv2.blur(frame, (2 * round(22 * (1 - ease(i / 6))) + 1, 1))
    if edit == 'black' and beat == 64:
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        blues = cv2.LUT(cv2.cvtColor(gray, cv2.COLOR_GRAY2BGR), BLUE)
        low = min(1, i / 17)
        frame = cv2.addWeighted(blues, 1 - low, frame, low, 0)
    if edit == 'drum':
        frame = cv2.convertScaleAbs(frame, alpha=.21 + .79 * (1 - i / (count - 1)))
    if edit in ('spark', 'power', 'glint', 'arc') and i < 9:
        flash = (1 - ease(i / 9)) * (15 if edit == 'glint' else 24)
        frame = cv2.add(frame, (flash * 1.1, flash, flash * .72, 0))
    if edit == 'power' and 7 < i < 45:
        frame = bloom(frame, .18)
    if 29 < beat <= 225 and edit != 'black':
        frame = bloom(frame, .075 + .11 * power)
    if now < 12:
        frame = cv2.convertScaleAbs(frame, alpha=.48 + .52 * ease(now / 12))
    if now >= 3559:
        frame = cv2.convertScaleAbs(frame, alpha=.5 - .5 * math.cos(math.pi * (3599 - now) / 40))
    return frame


def arrange(frame, now, effect, mask=False):
    edit, _, i, count, _, zoom = effect
    if mask:
        frame = cv2.resize(frame, SIZE, interpolation=cv2.INTER_NEAREST)
    if zoom > 1.002:
        w, h = round(640 / zoom), round(360 / zoom)
        frame = cv2.resize(frame[360 - h:360 + h, 640 - w:640 + w], SIZE,
                           interpolation=cv2.INTER_NEAREST_EXACT if mask else cv2.INTER_LINEAR)
    if not mask:
        frame = cv2.LUT(frame, TONE)
    if edit == 'split':
        split(frame, ease(min(i, count - i) / 6), mask)
    if edit == 'fuzz' and i < 4:
        fragment(frame, now, 1 - i / 4, mask)
    if edit == 'drum' and i < 2:
        fragment(frame, now, .75, mask)
    if edit == 'sync' and i < 3:
        fragment(frame, now, .38 * (1 - i / 3), mask)
    return frame[2::4, 2::4] if mask else grade(frame, now, effect)


def finish(first, last, effects):
    cv2.setNumThreads(2)
    for number in range(first, last + 1):
        for folder in ('image', 'mask'):
            path = Path(folder) / f'{number:04d}.png'
            frame = cv2.imread(str(path), cv2.IMREAD_COLOR)
            if frame is None:
                raise ValueError('原始渲染帧缺失')
            frame = arrange(frame, number - 1, effects[number - 1], mask=folder == 'mask')
            if not cv2.imwrite(str(path), frame, [cv2.IMWRITE_PNG_COMPRESSION, 1]):
                raise ValueError('原剪辑合成失败')
