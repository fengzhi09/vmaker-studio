"""按裙片剖面制作极限蹲姿和半蹲褶皱两个可编辑形态键。"""

from math import cos, pi, sin

import bpy
from geometry import rig
from mathutils import Vector as V

# Dressmaker's cardboard section templates, in centimetres from the stage origin.
sections = [
    [(0, 8, 38), (0, -4, 39), (0, -18, 38.5), (0, -27, 30), (0, -23, 16.6), (0, -17.8, 6.4), (0, -30, 2.6)],
    [
        (7.6, 9, 38),
        (15, 0, 39.6),
        (23, -11.5, 38.7),
        (29, -20.7, 31.2),
        (28.4, -23.5, 18.5),
        (21, -17, 7.9),
        (32, -26, 2.7),
    ],
    [
        (12.3, 14.8, 38),
        (20.6, 9.5, 33),
        (28, 2, 21.5),
        (32.5, 9.1, 14.7),
        (22.1, 14.2, 7.8),
        (34.7, 11.9, 5.6),
        (42.5, 1.5, 2.4),
    ],
    [
        (10, 21.9, 38),
        (17.6, 28, 26.7),
        (21, 27.5, 16.8),
        (27.1, 38, 13.3),
        (17.8, 30.2, 7.9),
        (29.6, 43.4, 5.0),
        (33, 51, 2.7),
    ],
    [
        (0, 26.2, 38),
        (0, 31.5, 27),
        (0, 29.7, 14.9),
        (0, 43.5, 12.6),
        (0, 34.9, 6.9),
        (0, 50.4, 4.6),
        (0, 63, 2.7),
    ],
]


def spline(pts, t):
    i = min(len(pts) - 2, int(t))
    a, b, c, d = [V(pts[max(0, min(len(pts) - 1, j))]) for j in (i - 1, i, i + 1, i + 2)]
    v = t - i
    return (
        b * 2 + (c - a) * v + (a * 2 - b * 5 + c * 4 - d) * v * v + (-a + b * 3 - c * 3 + d) * v * v * v
    ) * 0.5


def fit_folds(o, stations):
    s = bpy.context.scene
    s.frame_set(400)
    deps = bpy.context.evaluated_depsgraph_get()
    actual = [v.co.copy() for v in o.evaluated_get(deps).data.vertices]
    if len(stations) != len(actual):
        raise ValueError("裙摆采样数量与网格顶点数量不一致。")
    # 用裙中缝的真实长度决定可摊开的布量，较短的跑装会在脚边提早收住。
    center = [v.co for v in o.data.vertices[: 59 * 145][::145]]
    length = sum((a - b).length for a, b in zip(center, center[1:]))
    shorten = max(0.0, min(0.26, (0.923 - length) * 1.53))
    o.shape_key_add(name="Basis")
    key = o.shape_key_add(name="FloorFold")
    gather = o.shape_key_add(name="KneeDrape")
    for i, p in enumerate(actual):
        u, angle, layer = stations[i]
        if u == 0:
            continue
        angle %= 2 * pi
        a = min(angle, 2 * pi - angle)
        d = (0.049 * sin(angle * 3 + 0.4) + 0.045 * sin(angle * 5 - 0.2) + 0.043 * sin(angle * 2.0)) * sin(
            pi * u
        )
        t = 6 * (u + d * 0.36)
        rib = [spline(points, t) for points in sections]
        rib = [V((-rib[1].x, rib[1].y, rib[1].z))] + rib + [V((-rib[3].x, rib[3].y, rib[3].z))]
        dest = spline(rib, 1 + a * 4 / pi) * 0.01
        if angle > pi:
            dest.x *= -1
        scatter = 0.014 * sin(angle * 11 + u * 3.5) + 0.007 * sin(angle * 23 - u * 3.1) + 0.004 * sin(angle * 6)
        flute = 0.014 * sin(t * pi * 1.65 + 0.7 * sin(angle * 5) + 0.17 * cos(angle * 15)) * sin(u * pi)
        dest += V((sin(angle), -cos(angle), 0)) * (scatter * (u + 0.24) + flute)
        if angle > pi:
            dest.y += 0.066 * sin(a) ** 1.6 * max(0, 1 - abs(u - 0.53) * 2.15)
            dest.z += 0.061 * sin(a * 1.35) * max(0, 1 - abs(u - 0.33) * 4)
        pulsar = 0.025 * sin(12 * pi * u + 0.8 * sin(angle * 5) + 1.42 * cos(angle * 3)) * sin(pi * u) ** 0.62
        dest += V((sin(angle), -cos(angle), 0)) * (pulsar * 0.65)
        dest.z += pulsar * 0.80
        dest.z += (
            0.012 * sin(angle * 5 + 0.8 + t * 2) * sin(pi * u)
            + 0.006 * cos(angle * 13 + u * 5)
            + 0.014 * sin(14.5 * pi * u + 0.42 * cos(angle * 7)) * sin(pi * u)
        )
        # 不同襟片沿法向错开，避免叠层闪烁。最下端只留几毫米间距。
        dest += V((sin(angle), -cos(angle), 0)) * layer
        fraction = shorten * min(1.0, u / 0.23)
        dest.x *= 1 - fraction * 0.82
        dest.y = 0.17 + (dest.y - 0.17) * (1 - fraction)
        dest.z = max(0.007, dest.z - 0.014 * u**5) + max(0, layer) * 0.38
        dest.z += shorten * (0.036 - dest.z * 0.13) * sin(pi * u) ** 0.5

        mix = min(1, u / 0.1)
        key.data[i].co += mix * (dest - p)
        mid = sin(pi * u) ** 0.91
        lift = 0.025 * sin(11 * pi * u + 0.65 * sin(3 * angle) + 0.27 * cos(8 * angle)) + 0.016 * sin(
            16 * pi * u + 0.44 * sin(7 * angle)
        )
        bulge = mid * (lift + 0.027) * (1.0 - shorten)
        gather.data[i].co += V((sin(angle) * bulge, -cos(angle) * bulge, mid * 0.010 * cos(angle * 4 + 9 * u)))
    for f in range(361, 433):
        s.frame_set(f)
        root = rig.pose.bones["Root"].head.z
        w = min(1, max(0, (0.89 - root) / 0.605)) if 367 < f < 431 else 0
        key.value = w
        key.keyframe_insert(data_path="value", frame=f)
        gather.value = 4 * w * (1 - w)
        gather.keyframe_insert(data_path="value", frame=f)
