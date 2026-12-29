import random
from math import cos, pi, sin

from geometry import (
    CASUAL,
    LOOK,
    Surface,
    T,
    bright,
    data,
    gold,
    hair,
    jet,
    mat,
    materials,
    pearl,
    ramp,
    ring,
    rng,
    skin,
    spline,
    v3,
)
from mathutils import Matrix as M
from mathutils import Vector as V

faceTex = mat("FaceUV", data["skin"], 0.79, image="face.png")
wine = mat("Mucosa", "661427", 0.47)
inside = mat("Interior", "320c16", 0.82)
ivory = mat("Ivory", "f3dcc5", 0.51)
pome = mat("Garnet", "af0a26", 0.19, 0.38)
matEar = skin
look = LOOK


def makeFace():
    obj = Surface("Character_Face")
    mats = [faceTex, skin, wine, inside, ivory, jet, lowerTeeth]
    for p, uv in zip(data["vertices"], data["uv"]):
        obj.vertex(p, "Head", uv)
    for f, m in zip(data["faces"], data["mat"]):
        obj.faces(f, mats[m])
    ob = obj.mesh()
    ob.shape_key_add(name="Basis")
    for key, delta in data["morph"].items():
        k = ob.shape_key_add(name=key)
        k.slider_max = 1.15
        for i, d in enumerate(delta):
            k.data[i].co = obj.p[i] + v3(d)
    sub = ob.modifiers.new("Lid and jaw continuity", "SUBSURF")
    sub.levels = 1
    sub.render_levels = 2
    return ob


lowerTeeth = mat("Lower enamel", "b48575", 0.48)
inklight = mat("Hair highlights", data["highlight"], 0.47, 0.095)
inkmid = mat("Hair strands", data["hair"], 0.51, 0.08)
softHair = mat("Temple wisps", data["hair"], 0.56)
roseGold = mat("Warm antique gold", "dd8f37", 0.35, 0.64)
pale = mat("Champagne", "f5d89a", 0.30, 0.71)
enamel = mat("Cloisonne", ("b52f31", "7bc9ad", "712758", "fff1dc")[look - 1], 0.31, 0.18)
stone2 = mat("Petal", ("ffdbaf", "c0e8d7", "a45b99", "fff5eb")[look - 1], 0.36, 0.11)
insideEar = skin
earShadow = mat("Concha", data["shadow"], 0.67)


def soften(name):
    bs = materials[name].node_tree.nodes.get("Principled BSDF")
    bs.inputs["Specular IOR Level"].default_value = 0.23
    bs.inputs["Subsurface Weight"].default_value = 0.064
    bs.inputs["Subsurface Scale"].default_value = 0.004


for n in [skin, faceTex]:
    soften(n)
bs = materials[faceTex].node_tree.nodes.get("Principled BSDF")
bs.inputs["Specular IOR Level"].default_value = 0.23
bs.inputs["Roughness"].default_value = 0.65
for n in [hair, inklight, inkmid, jet]:
    bs = materials[n].node_tree.nodes.get("Principled BSDF")
    bs.inputs["Specular IOR Level"].default_value = 0.27
    bs.inputs["Roughness"].default_value = 0.46


def makeHair():
    m = Surface("Character_Coiffure")
    a = "Head"
    m.ball((0, 1.565, -0.034), (0.070, 0.097, 0.082), hair, a, 46, 32)

    def cap(t, v):
        q = abs((t + pi) % T - pi) / pi
        e = (
            0.600
            + 0.035 * sin(min(q / 0.18, 1) * pi)
            - 0.703 * ramp(q, 0.018, 0.445)
            - 0.892 * ramp(q, 0.54, 0.91)
        )
        e += 0.11 * ramp(q, 0.37, 0.466) * (1 - ramp(q, 0.5, 0.66))
        if CASUAL:
            e = 0.525 + 0.047 * sin(4.5 * t) - 0.633 * ramp(q, 0.015, 0.42) - 0.882 * ramp(q, 0.54, 0.96)
            e += 0.024 * cos(15 * t) * min(1, abs(t))
        angle = e + (pi / 2 - e) * v
        return V(
            (0.0847 * sin(t) * cos(angle), 1.558 + 0.104 * sin(angle), -0.009 + 0.107 * cos(t) * cos(angle))
        )

    rows = [[m.vertex(cap(T * i / 152, j / 40), a) for i in range(152)] for j in range(41)]
    m.patch(rows, hair)
    m.tube([cap(i * T / 200, 0) for i in range(200)], 0.00068, inkmid, a, 7, True)
    partline = [cap(0, j / 90) + V((0, 0, 0.00032)) for j in range(33)]
    if not CASUAL:
        m.tube(partline, [0.00059 * (1 - i / 42) for i in range(33)], matEar, a, 6)
    for s in [-1, 1]:
        for j in range(74):
            u = j / 74
            phi = 0.008 + u * 0.31
            path = []
            for i in range(42):
                t = i / 41
                ang = phi + t * (2.92 + 0.197 * sin(13 * u) + 0.025 * cos(17 * j))
                step = 0.005 + u * 0.53 + 0.056 * sin(t * pi) + 0.34 * t * t
                p = cap(s * ang, step)
                p.x *= 1.006
                p.z *= 1.009
                p.y += (p.y - 1.558) * 0.005
                path.append(p)
            m.tube(
                path,
                [0.00009 + (0.00036 + 0.00010 * cos(7 * j)) * sin(pi * t / 41) ** 0.35 for t in range(42)],
                rng.choice([hair, hair, hair, inkmid, inkmid, inklight]),
                a,
                4,
            )
        for j in range(33):
            u = j / 33
            path = []
            for i in range(44):
                t = i / 43
                phi = 0.29 + u * 1.90
                ang = phi + t * (pi - 0.05 - phi + 0.083 * sin(j * 6.1))
                p = cap(
                    s * ang,
                    0.003
                    + t * (0.32 + 0.15 * sin(u * 3) + 0.035 * sin(j * 1.33))
                    + 0.049 * sin(2 * pi * t - 0.5) * sin(t * pi),
                )
                p.x *= 1.012
                p.z *= 1.011
                path.append(p)
            m.tube(
                path,
                [0.00005 + 0.00037 * sin(pi * i / 43) ** 0.55 for i in range(44)],
                inkmid if j % 5 else inklight,
                a,
                4,
            )
        for j in range(18):
            u = j / 17
            line = [
                cap(s * t, 0) + V((s * 0.0003, 0.0002 * u, 0.0008))
                for t in [0.435 + 1.03 * i / 23 for i in range(24)]
            ]
            line[-1].y -= u * 0.013
            line[-2].y -= u * 0.006
            m.tube(
                line,
                [0.00018 + 0.00020 * sin(pi * t / 23) for t in range(24)],
                softHair if j % 3 == 0 else jet,
                a,
                4,
            )

        def pin(y, z, depth=0):
            return V((s * (0.0708 + depth - 0.075 * (y - 1.523) - 0.19 * z), y + 0.004, z - 0.004))

        path = spline(
            [
                pin(y, z, d)
                for y, z, d in [
                    (1.495, 0.006, 0.001),
                    (1.494, -0.005, 0.002),
                    (1.511, -0.014, 0.004),
                    (1.531, -0.016, 0.004),
                    (1.543, -0.005, 0.005),
                    (1.54, 0.01, 0.005),
                    (1.527, 0.014, 0.005),
                    (1.523, 0.006, 0.005),
                ]
            ],
            40,
        )
        m.ball(pin(1.516, -0.001), (0.0087, 0.024, 0.0175), insideEar, a, 24, 16)
        m.ball(pin(1.516, 0.003, 0.008), (0.0021, 0.0084, 0.0052), earShadow, a, 18, 12)
        m.tube(path, [0.0032 + 0.001 * max(0, cos(i / 39 * 2 * pi)) for i in range(40)], skin, a, 9)
        m.tube(
            spline(
                [
                    pin(1.500, -0.002, 0.005),
                    pin(1.514, -0.005, 0.008),
                    pin(1.53, 0.000, 0.008),
                    pin(1.531, 0.009, 0.007),
                ],
                24,
            ),
            0.0023,
            skin,
            a,
            8,
        )
        m.ball(pin(1.493, 0.001, 0.002), (0.006, 0.006, 0.006), skin, a, 16, 10)
        for j in range(16):
            t = j / 15
            wisps = spline(
                [
                    cap(s * 1.05, 0.005),
                    cap(s * 1.29, 0.0),
                    V((s * (0.078 + 0.003 * t), 1.543 + 0.012 * t, 0.017)),
                    V((s * (0.076 + 0.004 * t), 1.529 - 0.008 * t, 0.012)),
                ],
                22,
            )
            m.tube(wisps, [0.00043 * (1 - j / 24) for j in range(22)], inkmid if j % 4 else softHair, a, 5)
    if CASUAL:
        # Short locks follow the scalp, part a little to the left and taper at the brow.
        for j in range(62):
            u = j / 61.0
            theta = -1.21 + u * 2.42
            split = 0.33 if theta > -0.41 else -0.16
            phase = rng.uniform(-0.04, 0.055)
            path = []
            radii = []
            for k in range(24):
                v = k / 23
                a0 = theta - split * (1 - v) ** 1.7
                point = cap(a0, 0.963 * (1 - v) - phase * v)
                normal = (point - V((0, 1.556, -0.007))).normalized()
                point += normal * ((0.005 + 0.002 * sin(8 * theta + v * 5)) * sin(v * pi) ** 0.88)
                path.append(point)
                radii.append(0.00026 + 0.0041 * sin(pi * v) ** 0.68)
            m.tube(path, radii, hair if j % 7 else inklight, a, 5)
        return m.mesh()
    m.ball((0, 1.651, -0.046), (0.063, 0.057, 0.066), jet, a, 38, 24)
    for s in [-1, 1]:
        wid = 0.041 if look == 1 else 0.031
        for j in range(2):
            p = spline(
                [
                    (s * 0.021, 1.64, -0.051),
                    (-s * 0.023, 1.687, -0.09),
                    (-s * 0.042, 1.712, -0.068),
                    (-s * 0.047, 1.728, -0.042),
                    (-s * 0.022, 1.729, -0.035),
                    (0.008 * s, 1.700, -0.052),
                ],
                40,
            )
            p = [q + V((0, j * 0.002, -j * 0.005)) for q in p]
            m.tube(
                p, [wid * (0.5 + 0.29 * sin(i / 39 * pi)) for i in range(40)], jet if j == 0 else inkmid, a, 24
            )
        for j in range(45):
            t = j / 45
            p = spline(
                [
                    (s * 0.004, 1.682, -0.046),
                    (0.031 * s, 1.715, -0.012),
                    (0.052 * s, 1.729, -0.022),
                    (0.070 * s, 1.726, -0.054),
                    (0.050 * s, 1.705, -0.088),
                    (0.014 * s, 1.680, -0.105),
                ],
                29,
            )
            m.tube(
                [q + V((s * (t - 0.4) * 0.008, t * 0.015, -t * 0.02)) for q in p],
                0.00053,
                inkmid if j % 4 else inklight,
                a,
                5,
            )
    return m.mesh()


def makeCrown():
    m = Surface("Character_Phoenix")
    a = "Head"
    r = random.Random(801)

    def leaf(p, ang, h, width, tone, normal=0.0, w=a):
        R = M.Rotation(normal, 3, "Y") @ M.Rotation(ang, 3, "Z")
        rows = []
        mid = []
        for j in range(8):
            t = j / 7
            f = sin(pi * t) ** 0.84 + 0.015
            c = V(p) + R @ V((0.002 * t * t, h * t, 0.003 * sin(pi * t) + 0.001 * t))
            mid.append(c)
            rows.append(
                [
                    m.vertex(c + R @ V((width * u * f, 0, -0.00145 * abs(u) * f)), w)
                    for u in [-1, -0.5, 0, 0.5, 1]
                ]
            )
        m.patch(rows, tone, False)
        m.tube(mid, 0.00032, pale, w, 5)

    def flower(p, size, tone, normal=0, w=a):
        rot = M.Rotation(normal, 3, "Y")
        for j in range(8):
            ang = T * j / 8
            leaf(p, ang, size, 0.27 * size, tone, normal, w)
            mid = V(p) + rot @ V((-0.004 * sin(ang), 0.004 * cos(ang), 0.003))
            m.ball(mid, 0.00093, bright, w, 5, 4)
        m.ball(V(p) + rot @ V((0, 0, 0.004)), 0.00235, pearl, w, 9, 6)

    if look == 1:
        for y, radius in [(1.637, 0.073), (1.64, 0.073), (1.648, 0.073), (1.659, 0.070)]:
            ring(m, (0, y, -0.011), (radius, radius * 1.21), 0.00137, gold, a, n=78)
        for j in range(33):
            t = (j - 16) * 0.131
            q = V((0.074 * sin(t), 1.639 + 0.003 * cos(4 * t), -0.012 + 0.086 * cos(t)))
            R = M.Rotation(t, 3, "Y")
            m.tube(
                [
                    q + R @ V((0.008 * sin(k * pi / 6), 0.011 - 0.011 * cos(k * pi / 6), 0.0007))
                    for k in range(13)
                ],
                0.00091,
                roseGold,
                a,
                6,
            )
            for ss in [-1, 1]:
                leaf(q, ss * 0.85, 0.011, 0.0032, gold, t)
            if j % 2 == 0:
                flower(q + R @ V((0, 0.010, 0.002)), 0.008, pale, t)
            m.ball(q, 0.00115, bright, a, 7, 5)
        for s in (-1, 1):

            def pt(x, y, z):
                return V((x * s, 1.636 + y, z))

            for j in range(16):
                u = j / 15
                root = pt(0.016 + 0.015 * u, 0.019 - 0.006 * u, 0.076 - 0.002 * u)
                turn = pt(0.015 + 0.050 * u, 0.046 - 0.006 * u, 0.069 - 0.016 * u)
                tip = pt(
                    0.007 + 0.071 * u,
                    0.084 - 0.033 * u + 0.008 * sin(u * 5.5) + r.uniform(-0.006, 0.008),
                    0.055 - 0.029 * u,
                )
                q = spline([root, turn, tip], 21)
                m.tube(
                    q,
                    [0.0009 + 0.0011 * sin(i * pi / 20) for i in range(21)],
                    gold if j % 3 else roseGold,
                    a,
                    6,
                )
                leaf(q[13], s * (-0.12 - 1.03 * u), 0.020, 0.0039, bright if j % 2 else pale, s * (u * 0.7))
                m.ball(tip, 0.00145, pale, a, 7, 4)
            for j in range(6):
                x, z, h = [
                    (0.014, 0.078, 0.058),
                    (0.034, 0.075, 0.036),
                    (0.056, 0.055, 0.028),
                    (0.061, 0.037, 0.049),
                    (0.079, 0.038, 0.012),
                    (0.10, 0.023, 0.012),
                ][j]
                flower(pt(x, h, z), 0.010 if j else 0.014, bright if j % 2 else pale, s * 0.61)
            wing = pt(0.084, 0.013, 0.029)
            for j in range(15):
                t = j / 14
                leaf(
                    wing, s * (0.02 + 1.63 * t), 0.042 - 0.012 * t, 0.0038, bright if j % 2 else gold, s * 0.22
                )
            path = spline(
                [
                    pt(0.075, 0.009, 0.026),
                    pt(0.093, 0.007, 0.022),
                    pt(0.103, 0.009, 0.019),
                    pt(0.108, 0.017, 0.019),
                    pt(0.113, 0.015, 0.019),
                    pt(0.117, 0.012, 0.019),
                ]
            )
            m.tube(path, [0.0032 - 0.0027 * i / 27 for i in range(28)], roseGold, a, 8)
            m.ball(path[18], 0.0033, gold, a, 10, 7)
            m.ball(path[18] + V((s * 0.001, 0.0009, 0.003)), 0.0008, pome, a, 6, 4)
            for k in range(5):
                v = k * 0.0019
                q = spline(
                    [
                        pt(0.092, 0.006, 0.025),
                        pt(0.107, 0.002 - v, 0.019),
                        pt(0.124, 0.001, 0.015),
                        pt(0.129 + 0.003 * k, 0.006 + 0.002 * k, 0.014),
                    ]
                )
                m.tube(
                    q, [0.0009 + 0.00048 * sin(i / 27 * pi) for i in range(28)], gold if k % 2 else pale, a, 5
                )
            for j in range(38):
                t = r.uniform(0.09, 1.35)
                p = pt(0.079 * sin(t), 0.009 + r.random() * 0.024, 0.083 * cos(t))
                m.ball(p, r.uniform(0.0008, 0.0019), r.choice([pearl, pale, bright]), a, 7, 4)
            for j in range(8):
                start = pt(0.084, 0.012, 0.032)
                leaf(
                    start,
                    -s * (1.32 + j * 0.115),
                    0.035 - 0.002 * j,
                    0.0032,
                    bright if j % 2 else gold,
                    s * 0.51,
                )
            for j in range(8):
                start = pt(0.029, 0.037, 0.070)
                leaf(
                    start,
                    s * (0.18 + 0.21 * j),
                    0.036 + r.random() * 0.012,
                    0.0033,
                    bright if j % 3 else pale,
                    s * 0.68,
                )
            flower(pt(0.029, 0.05, 0.067), 0.011, pearl, s * 0.28)
        for i in range(20):
            t = i / 19
            leaf(
                (0, 1.656, 0.082),
                -1.39 + 2.78 * t,
                0.032 + 0.015 * (1 - abs(t - 0.5) * 2),
                0.003,
                gold if i % 2 else pale,
            )
        flower((0, 1.674, 0.087), 0.016, gold)
        m.ball((0, 1.674, 0.094), 0.0034, enamel, a, 9, 6)
    else:
        for s in [-1, 1]:
            center = V((0.057 * s, 1.677, -0.014))
            m.tube([center + V((s * 0.043, 0, -0.035)), center - V((s * 0.066, 0.015, 0.034))], 0.0021, pale, a)
            for i in range(7):
                leaf(center, (i - 3) * 0.544, 0.055, 0.008, stone2 if i % 2 else enamel, 0.39 * s)
            for i in range(6):
                q = center + V((0.013 * s * sin(i * 1.2), 0.018 * cos(i * 1.2), 0.010))
                flower(q, 0.013, stone2 if i % 2 else enamel, s * 0.46)
    for s in [-1, 1]:
        for ear in [True, False] if look == 1 else [True]:
            bone = ("Ear" if ear else "Drop") + str(s)
            x, y, z = (0.073 * s, 1.497, -0.005) if ear else (0.126 * s, 1.636, 0.015)
            H = 0.018 if ear else 0.047
            m.tube([(x, y, z), (x, y - H, z)], 0.00054, gold, bone, 6)
            for j in range(3):
                m.ball((x, y - H * j / 3, z), 0.0014 + j * 0.00043, bright, bone, 8, 6)
            flower((x, y - H, z), 0.0058 if ear else 0.008, enamel if look != 1 else gold, 0, bone)
            for k in range(-1, 2):
                X = x + k * (0.0035 if ear else 0.0055)
                L = 0.025 if ear else 0.086 + 0.009 * (1 - abs(k))
                m.tube([(x, y - H, z), (X, y - H - 0.006, z), (X, y - H - L, z)], 0.00043, roseGold, bone, 5)
                for u in range(12):
                    m.ball(
                        (X, y - H - 0.006 - (L - 0.006) * u / 12, z),
                        0.00083,
                        bright if u % 2 else gold,
                        bone,
                        5,
                        4,
                    )
                if not ear:
                    for hh in [0, 0.005, 0.033]:
                        m.ball((X, y - H - L + hh, z), (0.0024, 0.004, 0.0015), gold, bone, 8, 6)
                m.ball(
                    (X, y - H - L - 0.002, z),
                    (0.0023, 0.005, 0.0023),
                    enamel if look != 1 else bright,
                    bone,
                    9,
                    6,
                )
    return m.mesh()
