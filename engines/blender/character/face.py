"""Fit the mesh and blend visible cheek regions from the selected views."""

import cv2 as cv
import numpy as np
from sheet import align, face_score, register, template


def ramp(x):
    x = np.clip(x, 0, 1)
    return x * x * (3 - 2 * x)


def make_face(tex, marks, frontal, opened, useful, skin, work):
    model = template()
    mirror = model.mirror
    tri = model.triangles

    def sym(v):
        return (v + v[mirror] * [-1, 1, 1]) / 2

    contour = [
        10,
        338,
        297,
        332,
        284,
        251,
        389,
        356,
        454,
        323,
        361,
        288,
        397,
        365,
        379,
        378,
        400,
        377,
        152,
        148,
        176,
        149,
        150,
        136,
        172,
        58,
        132,
        93,
        234,
        127,
        162,
        21,
        54,
        103,
        67,
        109,
    ]
    upper = [78, 191, 80, 81, 82, 13, 312, 311, 310, 415, 308]
    lower = [78, 95, 88, 178, 87, 14, 317, 402, 318, 324, 308]
    upperEye = [33, 246, 161, 160, 159, 158, 157, 173, 133]
    lowerEye = [33, 7, 163, 144, 145, 153, 154, 155, 133]
    lips = set(upper + lower)
    keep = [list(map(int, t)) for t in tri if not set(t) <= lips]
    front = align(marks[frontal])
    P = sym(front)
    joint = np.array(
        [10, 6, 168, 33, 263, 133, 362, 1, 234, 454, 127, 356, 61, 291, 152, 9, 66, 296, 148, 389, 162, 153]
    )
    cloud = np.stack([register(align(marks[i]), P, joint) for i in useful])
    profile = sym(np.median(cloud, axis=0))
    base = 0.46 * P + 0.36 * profile + 0.18 * front
    base[:, 2] += 0.0020
    x, y, z = base.T
    base[:, 0] *= 1 - 0.038 * ramp((-y - 0.013) / 0.069)
    base[:, 2] += np.exp(-((x / 0.014) ** 2 + ((y + 0.002) / 0.026) ** 2)) * (-0.004)
    base[:, 2] += np.interp(
        y,
        [-0.09, -0.075, -0.05, -0.026, -0.021, -0.011, -0.006, 0.008, 0.022, 0.033, 0.043, 0.057, 0.085],
        [0.002, 0.0006, 0.002, 0.0015, 0.0005, -0.0025, -0.0034, -0.004, -0.0005, 0.003, 0.005, 0.002, 0],
    ) * np.exp(-((x / 0.025) ** 2))
    base[:, 2] += (
        0.0033
        * ramp((y + 0.009) / 0.033)
        * np.exp(-(((y - 0.046) / 0.042) ** 2))
        * np.exp(-(((abs(x) - 0.030) / 0.028) ** 2))
    )
    base[:, 1] += np.maximum(-0.0012, np.minimum(0.0012, x * 0.014))

    # Fit the UV surface to frontal and oblique landmarks on the one H3 sheet.
    uv = model.uv
    S = 1024
    target = uv * [S, -S] + [0, S]
    # 每侧只选两个有足够转角的头像，不依赖具体哪一格检测成功。
    layers = [frontal]
    for direction in (-1, 1):
        candidates = [
            i
            for i in useful
            if i != frontal
            and 0.14 < face_score(marks[i])[0] < 0.83
            and np.sign(marks[i][454, 2] - marks[i][234, 2]) == direction
        ]
        layers.extend(sorted(candidates, key=lambda i: abs(face_score(marks[i])[0] - 0.48))[:2])
    pos = np.stack([marks[i][:468, :2] for i in layers])
    rim = np.asarray(contour)
    pos[:, rim] = pos[:, rim] * 0.962 + pos[:, 4:5] * 0.038
    weight = np.ones((len(layers), len(base)))
    side = ramp((abs(x) - 0.047) / 0.029) * ramp((0.045 - y) / 0.024) * 0.53
    for j, i in enumerate(layers[1:], 1):
        weight[j] = side * 0.6 * (np.sign(x) == -np.sign(marks[i][454, 2] - marks[i][234, 2]))
    weight /= weight.sum(axis=0)
    proj = np.zeros((S, S, 3), np.uint8)
    mask = np.zeros((S, S), np.uint8)

    shade = np.zeros(468)
    shade[contour] = 1.0
    shade = np.maximum(shade, 0.52 * ramp((-y - 0.022) / 0.055) * ramp((abs(x) - 0.029) / 0.027))
    for t in tri:
        points = target[t]
        A = np.vstack((points.T, np.ones(3)))
        x0, y0 = np.maximum(np.floor(points.min(0)).astype(int), 0)
        x1, y1 = np.minimum(np.ceil(points.max(0)).astype(int) + 1, S)
        gy, gx = np.mgrid[y0:y1, x0:x1]
        bary = np.linalg.inv(A) @ np.stack([gx.ravel(), gy.ravel(), np.ones(gx.size)])
        hit = np.all(bary >= -0.004, axis=0)
        bary = bary[:, hit]
        yy, xx = gy.ravel()[hit], gx.ravel()[hit]
        color = np.zeros((len(yy), 3), np.float64)
        for j in range(len(layers)):
            if weight[j, t].max() == 0:
                continue
            p = pos[j, t].T @ bary
            p = np.clip(p, 0, np.array([tex.shape[1] - 2, tex.shape[0] - 2])[:, None])
            a, b = p.astype(np.int32)
            u = (p[0] - a)[:, None]
            v = (p[1] - b)[:, None]
            val = (
                tex[b, a] * (1 - u) * (1 - v)
                + tex[b, a + 1] * u * (1 - v)
                + tex[b + 1, a] * (1 - u) * v
                + tex[b + 1, a + 1] * u * v
            )
            if j:
                val = np.maximum(skin * 0.60, val)
            color += val * (weight[j, t] @ bary)[:, None]
        factor = (shade[t] @ bary)[:, None]
        xyz = base[t].T @ bary
        xx0, yy0, zz0 = xyz
        lateral = ramp((abs(xx0) - 0.038) / 0.027) * ramp((0.003 - yy0) / 0.028)
        earblend = np.maximum(lateral, ramp((abs(xx0) - 0.051) / 0.022) * ramp((0.024 - yy0) / 0.027))
        factor = np.maximum(factor, earblend[:, None] * 0.975)

        # Blend in model space so cheek transitions do not follow the triangles.
        factor = np.maximum(factor, (ramp((abs(xx0) - 0.028) / 0.026) * ramp((-0.014 - yy0) / 0.030))[:, None])
        factor = np.maximum(factor, (ramp((0.006 - yy0) / 0.017) * ramp((abs(xx0) - 0.047) / 0.015))[:, None])
        factor = np.maximum(factor, (ramp((-yy0 - 0.062) / 0.026))[:, None])
        factor = 0.5 * factor + 0.5 * ramp(factor)

        shadecolor = color * (1 - factor) + skin * factor
        shadecolor[:, 0] *= 1 - 0.084 * ramp((-yy0 - 0.026) / 0.010) * ramp((yy0 + 0.064) / 0.009) * ramp(
            (0.041 - abs(xx0)) / 0.012
        ) * ramp((color[:, 0] - color[:, 1] - 70) / 24)
        proj[yy, xx] = np.clip(shadecolor, 0, 255)
        mask[yy, xx] = 1
    for _ in range(6):
        grow = cv.dilate(mask, np.ones((3, 3), np.uint8))
        diff = grow != mask
        proj[diff] = cv.dilate(proj, np.ones((3, 3), np.uint8))[diff]
        mask = grow
    cv.imwrite(str(work / "face.png"), proj[:, :, ::-1])
    anchors = np.array([10, 168, 6, 133, 362, 127, 356, 33, 263, 234, 454, 4, 197])
    if opened is not None:
        openedFace = sym(register(align(marks[opened]), P, anchors))
        A = (openedFace - P) * ramp((0.002 - y) / 0.032)[:, None]
    else:
        A = np.zeros_like(base)
        A[:, 1] = -0.010 * ramp((-y - 0.040) / 0.022) * ramp((0.063 - abs(x)) / 0.025)
        A[upper, 1] = 0.001
        A[lower[1:-1], 1] = -0.010
    q = ramp((-y - 0.005) / 0.022) * ramp((0.066 - abs(x)) / 0.031)
    O = np.column_stack((-x * 0.24 * q, 0.0 * x, q * 0.006))
    eyeDelta = np.zeros_like(base)
    gaze = np.zeros_like(base)
    for sign in [-1, 1]:
        ids = [upperEye, lowerEye] if sign < 0 else [mirror[upperEye], mirror[lowerEye]]
        for j, (u, d) in enumerate(zip(*ids)):
            h = base[u, 1] - base[d, 1]
            eyeDelta[u, 1] = -h * 0.87
            eyeDelta[d, 1] = h * 0.13
            sv = np.sin(j * np.pi / 8) ** 0.5
            eyeDelta[u, 2] = h * 0.06
            gaze[u, 0] = 0.0018 * sv
            gaze[d, 0] = 0.0018 * sv
    for i in range(len(base)):
        if i not in upperEye + lowerEye + list(mirror[upperEye]) + list(mirror[lowerEye]):
            if abs(x[i]) > 0.010 and 0.025 < y[i] < 0.041:
                eyeDelta[i, 1] = (
                    -0.005
                    * np.exp(-(((abs(x[i]) - 0.034) / 0.016) ** 2))
                    * np.clip((0.043 - y[i]) / 0.014, 0, 1)
                )
    q = np.exp(-(((abs(x) - 0.022) / 0.018) ** 2 + ((y - 0.043) / 0.016) ** 2))
    morph = {
        "Jaw_A": A,
        "Lip_O": O,
        "Blink": eyeDelta,
        "Brow": np.column_stack((-np.sign(x) * q * 0.001, -q * 0.003, -q * 0.0004)),
        "Gaze": gaze,
    }
    for i, j in zip(upper[1:-1], lower[1:-1]):
        base[i, 1] -= 0.00032
        base[j, 1] += 0.00028
    base[:, 1] += 1.531
    v = base.tolist()
    uv = uv.tolist()
    surface = [0] * len(keep)

    def add(i, offset, tex=None):
        j = len(v)
        v.append((np.array(v[i]) + offset).tolist())
        uv.append(uv[i] if tex is None else tex)
        for k in morph:
            morph[k] = np.vstack((morph[k], morph[k][i]))
        return j

    def quad(a, b, c, d, mat):
        keep.append(list(map(int, [a, b, c, d])))
        surface.append(mat)

    # Soften the jaw edge and form the sides of the skull.
    shell = [contour]
    for r1, r2, depth in [(0.997, 0.988, -0.006), (0.945, 0.943, -0.026), (0.76, 0.69, -0.057)]:
        shell.append([add(i, [base[i, 0] * (r1 - 1), (base[i, 1] - 1.531) * (r2 - 1), depth]) for i in contour])
    for ring, nextrow in zip(shell, shell[1:]):
        for i in range(len(contour)):
            quad(ring[i - 1], ring[i], nextrow[i], nextrow[i - 1], 1)
    # A recessed vermilion rim around a real mouth opening and a rounded upper tooth row.
    for i in range(10):
        a, b, c, d = upper[i], lower[i], lower[i + 1], upper[i + 1]
        newU = [add(k, [0, 0.00036, -0.007]) for k in [a, d]]
        newL = [add(k, [0, -0.00019, -0.0075]) for k in [b, c]]
        quad(a, newU[0], newU[1], d, 2)
        quad(newL[0], b, c, newL[1], 2)
        quad(newU[0], newL[0], newL[1], newU[1], 3)
    for seg in range(6):
        left = np.interp(seg, [0, 1, 2, 3, 4, 5, 6], [1.3, 2.85, 4, 5, 6, 7.15, 8.7])
        right = np.interp(seg + 1, [0, 1, 2, 3, 4, 5, 6], [1.3, 2.85, 4, 5, 6, 7.15, 8.7])

        cols = []
        for f in [0.02, 0.15, 0.50, 0.85, 0.98]:
            u = left + (right - left) * f
            i = min(9, int(u))
            t = u - i
            top = (1 - t) * base[upper[i]] + t * base[upper[i + 1]]
            bottom = -(0.0058 - 0.0024 * abs(u - 5) / 4 - 0.0006 * abs(f - 0.5) ** 3 * 8)
            col = []
            for depth in [0, 1]:
                pt = top + np.array(
                    [0, 0.00025 + depth * bottom, -0.0052 + 0.00065 * (1 - abs(2 * f - 1) ** 2)]
                )
                new = add(upper[i], pt - base[upper[i]])
                col.append(new)
                for name in morph:
                    morph[name][new] = (1 - t) * morph[name][upper[i]] + t * morph[name][upper[i + 1]]
            cols.append(col)
        for u, d in zip(cols, cols[1:]):
            quad(u[0], u[1], d[1], d[0], 4)
    # Sculpt an animated eyelid margin.
    for indices in (upperEye, list(mirror[upperEye])):
        rows = []
        for j, k in enumerate(indices):
            h = 0.00010 + 0.00065 * np.sin(np.pi * j / 8) ** 0.4
            rows.append([add(k, [0, -h / 2, 0.00042]), add(k, [0, h / 2, 0.0015])])
        for a, b in zip(rows, rows[1:]):
            quad(a[0], b[0], b[1], a[1], 5)
    for i in range(2, 8):
        a, b = lower[i], lower[i + 1]
        u = add(a, [0, 0.0027, -0.0045])
        w = add(b, [0, 0.0027, -0.0045])
        j = add(a, [0, 0, -0.004])
        k = add(b, [0, 0, -0.004])
        quad(u, j, k, w, 6)
    return dict(vertices=v, faces=keep, uv=uv, mat=surface, morph={k: m.tolist() for k, m in morph.items()})
