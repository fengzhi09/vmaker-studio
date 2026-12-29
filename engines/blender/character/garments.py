from math import cos, pi, sin

import bpy
from geometry import (
    CASUAL,
    HERE,
    LOOK,
    Surface,
    T,
    data,
    jade,
    mat,
    materials,
    mix,
    pair,
    ramp,
    ring,
    rowsCount,
    sections,
    skin,
    sm,
    spline,
    torsoWeight,
)
from mathutils import Matrix as M
from mathutils import Vector as V

sleeveDrop = 0.005 if CASUAL else [0, 0.384, 0.005, 0.002, 0.004][LOOK]
sleeveScale = 0.08 if CASUAL else [0, 1.15, 0.08, 0.02, 0.16][LOOK]


def choice(a, b, c, d):
    return (a, b, c, d)[LOOK - 1]


outerTex = mat("Fabric", data["fabric"], 0.52, image="cloth.png")
nt = materials[outerTex].node_tree
node = nt.nodes.get("Principled BSDF")
orm = nt.nodes.new("ShaderNodeTexImage")
orm.location = (-752, -73)
orm.image = bpy.data.images.load(str(HERE / "surface.png"), check_existing=True)
orm.image.colorspace_settings.name = "Non-Color"
sep = nt.nodes.new("ShaderNodeSeparateColor")
sep.location = (-418, 11)
nt.links.new(orm.outputs[0], sep.inputs[0])
nt.links.new(sep.outputs[1], node.inputs["Roughness"])
nt.links.new(sep.outputs[2], node.inputs["Metallic"])
trimTex = mat("PipedEdge", data["trim"], 0.39, 0.15)
bindingTex = mat("Binding", data["lining"], 0.47, 0.07)
liningTex = mat("Lining", data["lining"], 0.50)
cuffTex = outerTex
chestTex = outerTex
panelTex = mat("Panel", data["fabric"], 0.48, 0.055)
shoeTex = mat("Slipper", data["shoes"], 0.49)
stockingTex = shoeTex if LOOK == 3 or CASUAL else skin
soleTex = mat("Leather", "e4ccaf", 0.60)


def jacket(m, shell):
    inner = mat("Undershirt", data["shirt"], 0.69)
    # A loosely tailored, gender-neutral jacket. The visible opening comes from the design.
    profile = [
        (0.900, 0.169, 0.123),
        (0.909, 0.174, 0.125),
        (0.930, 0.171, 0.123),
        (0.955, 0.166, 0.117),
        (1.005, 0.158, 0.105),
        (1.08, 0.154, 0.106),
        (1.16, 0.163, 0.115),
        (1.205, 0.170, 0.119),
        (1.25, 0.177, 0.115),
        (1.30, 0.182, 0.097),
        (1.334, 0.175, 0.085),
        (1.353, 0.145, 0.077),
        (1.366, 0.110, 0.070),
        (1.378, 0.075, 0.061),
    ]
    gap = 0.228 if data["open"] else 0.008
    shell([(y - 0.008, rx - 0.008, rz - 0.008, 0.003) for y, rx, rz in profile], inner, 64, 1)
    ring(m, (0, 1.370, 0.001), (0.078, 0.065), 0.0037, inner, "Chest")
    rows = []
    for y, rx, rz in profile:
        a = gap + 0.35 * ramp(y, 1.232, 1.385)
        row = []
        for j in range(129):
            t = a + (T - 2 * a) * j / 128
            r = 1.0 + 0.012 * sin(23 * t + y * 9) + 0.007 * sin(31 * t - y * 4)
            row.append(
                m.vertex((rx * r * sin(t), y, rz * r * cos(t) + 0.003), torsoWeight(y), (t / T * 3.32, y * 2.7))
            )
        rows.append(row)
    m.patch(rows, outerTex, False)
    for side in (-1, 1):
        j = 0 if side == 1 else -1
        line = [V((m.p[row[j]].x, m.p[row[j]].z, -m.p[row[j]].y)) for row in rows]
        m.tube(line, 0.0022, bindingTex, [torsoWeight(p.y) for p in line], 6)
        # A small folded lapel wraps the shirt neck.
        collar = []
        contour = spline(
            [
                (0.042 * side, 1.293, 0.105),
                (0.061 * side, 1.345, 0.076),
                (0.057 * side, 1.379, 0.038),
                (0.057 * side, 1.39, -0.023),
                (0.001 * side, 1.392, -0.057),
            ],
            16,
        )
        for k, p in enumerate(contour):
            factor = sin(pi * (0.23 + 0.77 * k / 15))
            q = p + V((side * 0.040 * factor, -0.022 * factor, 0.004))
            collar.append([m.vertex(p.lerp(q, t / 4), "Chest", (t / 4, k / 15)) for t in range(5)])
        m.patch(collar, outerTex, False, side < 0)
        m.tube(contour, 0.0018, bindingTex, "Chest", 6)
        flap = []
        for y, off in [(1.228, 0.0), (1.235, 0.004), (1.259, 0.002)]:
            flap.append(
                [
                    m.vertex(
                        (side * x, y, 0.005 + off + 0.118 * (1 - (x / 0.178) ** 2) ** 0.5),
                        "Chest",
                        (u / 9, y * 3),
                    )
                    for u, x in enumerate([0.062 + i * 0.008 for i in range(10)])
                ]
            )
        m.patch(flap, outerTex, False, side < 0)
        m.tube(
            [
                (side * x, 1.229, 0.007 + 0.118 * (1 - (x / 0.178) ** 2) ** 0.5)
                for x in [0.062 + i * 0.008 for i in range(10)]
            ],
            0.0016,
            bindingTex,
            "Chest",
            6,
        )
    ring(m, (0, 0.901, 0.003), (0.170, 0.123), 0.002, bindingTex, torsoWeight(0.903))


def build_robe():
    m = Surface("Character_Jacket" if CASUAL else "Character_Robe")

    # The fitted lining, bodice and loose robe are separate surfaces.
    def shell(profile, material, N=72, repeat=2.5):
        rows = []
        for y, rx, rz, oz in profile:
            rows.append(
                [
                    m.vertex(
                        (sin(i * T / N) * rx, y, cos(i * T / N) * rz + oz),
                        torsoWeight(y),
                        (i / N * repeat, y * 2.68),
                    )
                    for i in range(N + 1)
                ]
            )
        m.patch(rows, material, False)

    neck = [
        (1.187, 0.123, 0.102, 0.011),
        (1.225, 0.13, 0.101, 0.011),
        (1.264, 0.135, 0.087, 0.005),
        (1.31, 0.146, 0.072, 0),
        (1.342, 0.124, 0.064, 0),
        (1.363, 0.090, 0.053, -0.004),
        (1.379, 0.067, 0.050, -0.007),
        (1.401, 0.050, 0.046, -0.008),
        (1.428, 0.044, 0.044, -0.009),
        (1.46, 0.044, 0.045, -0.009),
        (1.49, 0.051, 0.053, -0.009),
    ]
    shell(neck[4:] if CASUAL else neck, skin)
    profile = [
        (0.953, 0.148, 0.111, 0.003, 0.406),
        (0.987, 0.142, 0.106, 0.005, 0.389),
        (1.028, 0.132, 0.096, 0.008, 0.39),
        (1.068, 0.132, 0.102, 0.011, 0.414),
        (1.110, 0.138, 0.112, 0.014, 0.449),
        (1.155, 0.148, 0.124, 0.017, 0.457),
        (1.19, 0.151, 0.125, 0.015, 0.455),
        (1.216, 0.154, 0.119, 0.011, 0.453),
        (1.242, 0.158, 0.106, 0.008, 0.445),
        (1.265, 0.163, 0.094, 0.005, 0.41),
        (1.291, 0.168, 0.087, 0.003, 0.373),
        (1.309, 0.171, 0.083, 0.001, 0.349),
        (1.327, 0.169, 0.080, 0.001, 0.333),
        (1.342, 0.151, 0.075, 0, 0.338),
        (1.354, 0.128, 0.072, -0.002, 0.39),
        (1.364, 0.098, 0.068, -0.004, 0.48),
        (1.377, 0.076, 0.061, -0.006, 0.583),
        (1.394, 0.06, 0.055, -0.009, 0.738),
        (1.409, 0.053, 0.051, -0.008, 0.94),
    ]
    # Front chest insert, including the woven roundel visible in the master sheet.
    if CASUAL:
        jacket(m, shell)
        return m.mesh()
    if LOOK in [1, 4]:
        shell([(y, rx - 0.009, rz - 0.005, oz) for y, rx, rz, oz, A in profile[:9]], panelTex)
        lines = []
        for j, (y, rx, rz, oz, A) in enumerate(profile[4:9]):
            row = []
            for k in range(35):
                v = k / 34
                t = (v - 0.5) * 1.03
                p = (
                    (rx - 0.006) * sin(t),
                    y + 0.015 * abs(2 * v - 1) * (1.0 - j / 4) ** 3,
                    oz + (rz - 0.001) * cos(t),
                )
                row.append(m.vertex(p, torsoWeight(y), (v, j / 4)))
            lines.append(row)
        m.patch(lines, chestTex, False)
        if LOOK == 1:
            for s in [-1, 1]:
                m.tube(
                    spline(
                        [
                            (0.033 * s, 1.24, 0.115),
                            (0.045 * s, 1.278, 0.083),
                            (0.047 * s, 1.33, 0.067),
                            (0.046 * s, 1.381, 0.038),
                        ]
                    ),
                    0.0011,
                    trimTex,
                    "Chest",
                    5,
                )
        for j in (0, 4):
            edge = [V((m.p[i].x, m.p[i].z, -m.p[i].y)) for i in lines[j]]
            m.tube(edge, 0.0016 if j == 0 else 0.0024, bindingTex, "Chest", 7)
            if j == 4 and LOOK == 1:
                for p in edge[2::2]:
                    m.ball(p + V((0, 0.0006, 0.0013)), 0.00123, trimTex, "Chest", 7, 5)
    if LOOK == 2:
        shell([(y, rx - 0.003, rz - 0.002, oz) for y, rx, rz, oz, A in profile[:10]], outerTex)

        # A narrow white strip borders the crossed collar.
    if LOOK == 3:
        shell(
            [
                (1.388, 0.06, 0.053, -0.007),
                (1.408, 0.056, 0.053, -0.007),
                (1.431, 0.056, 0.051, -0.009),
                (1.440, 0.057, 0.052, -0.009),
            ],
            outerTex,
        )
        ring(m, (0, 1.441, -0.009), (0.056, 0.051), 0.0021, trimTex, torsoWeight(1.438))
        ring(m, (0, 1.391, -0.009), (0.063, 0.058), 0.0012, bindingTex, torsoWeight(1.392))
    if LOOK in [1, 4]:
        profile = profile[:-1]
    shellRows = []

    def opening(y, A):
        if LOOK == 2:
            return max(0.0, ramp(y, 1.255, 1.403) * 0.745)
        if LOOK == 3:
            return 0.0
        return A

    for y, rx, rz, oz, A in profile:
        row = []
        A = opening(y, A)
        for i in range(129):
            theta = A + (T - 2 * A) * i / 128
            folds = (
                1.0
                + (
                    0.014 * sin(17 * theta + y * 8)
                    + 0.009 * cos(27 * theta + y * 15)
                    + 0.009 * sin(5 * theta + y * 17)
                )
                * sin(i * pi / 128) ** 0.44
            )
            p = (rx * folds * sin(theta), y, oz + rz * folds * cos(theta))
            row.append(
                m.vertex(
                    p,
                    torsoWeight(y),
                    (theta / T * choice(2.86, 2.0, 2.0, 2.25), y * choice(2.86, 2.0, 2.0, 2.45)),
                )
            )
        shellRows.append(row)
    m.patch(shellRows, outerTex, False)
    if LOOK in [1, 2, 4]:
        for s in [-1, 1]:
            rows = []
            outer = []
            edge = []
            ww = []
            for y, rx, rz, oz, A in profile:
                if LOOK == 2 and y < 1.264:
                    continue
                A = opening(y, A)
                row = []
                w = torsoWeight(y)
                for j in range(13):
                    t = max(0.0, A - 0.041) + choice(0.046, 0.037, 0.03, 0.043) * j / (12 * rx)
                    p = V((s * (rx + 0.004) * sin(t), y, oz + (rz + 0.005) * cos(t)))
                    row.append(m.vertex(p, w, (j / 12, y * 6.05)))
                    if j == 0:
                        edge.append(p)
                    if j == 12:
                        outer.append(p)
                rows.append(row)
                ww.append(w)
            mt = cuffTex if LOOK == 1 else (panelTex if LOOK == 4 else outerTex)
            m.patch(rows, mt, False, s < 0)
            m.tube(edge, 0.0021 if LOOK != 2 else 0.004, trimTex, ww, 7)
            m.tube(outer, 0.00165, bindingTex, ww, 6)
            if LOOK == 1:
                for p in spline(outer, 64):
                    m.ball(p + V((s * 0.0005, 0, 0.001)), 0.00112, trimTex, torsoWeight(p.y), 7, 5)
    if LOOK == 3:
        seam = []
        for y, rx, rz, oz, _ in profile[2:]:
            t = -0.19 - 1.15 * (1.0 - ramp(y, 1.01, 1.397))
            seam.append(V(((rx + 0.004) * sin(t), y, oz + (rz + 0.005) * cos(t))))
        m.tube(seam, 0.0017, bindingTex, [torsoWeight(p.y) for p in seam], 7)
        for p in seam[-9::3]:
            m.ball(p, 0.0038, panelTex, torsoWeight(p.y), 10, 7)
    if LOOK in [2, 3]:
        ring(m, (0, 0.951, 0.003), (0.15, 0.114), 0.0018, bindingTex, torsoWeight(0.951))
    return m.mesh()


def skirt():
    stations = []
    m = Surface("Character_Skirt")

    def wgt(u, t):
        x = u * rowsCount
        a = (t % T) * 8 / T
        weights = {}
        for k, v in [(int(x), 1 - x % 1), (int(x) + 1, x % 1)]:
            for j, b in [(int(a), 1 - a % 1), (int(a) + 1, a % 1)]:
                if v * b <= 0.00001:
                    continue
                key = "Root" if not k else "Cloth%d_%d" % (k, j % 8)
                weights[key] = weights.get(key, 0.0) + v * b
        return weights

    def point(u, t, extra=0.0, layer=False):
        rx = 0.128 + u * 0.125 + 0.011 * sin(u * pi) + 0.008 * ramp(u, 0, 0.3)
        rz = 0.093 + 0.137 * u + 0.005 * sin(u * pi)
        folded = (
            0.0047 * sin(t * 19 + 0.85 * sin(4 * u))
            + 0.0037 * cos(t * 31 + 4.4 * u)
            + 0.0042 * sin(t * 12 - u * 0.6)
        )
        folds = folded * (0.19 + 1.43 * u)
        if LOOK == 4:
            folds *= 1.44
        bias = choice(0.0, 0.0, 0.142, -0.014)
        y = 0.993 - (0.931 - bias) * u + u**4 * (0.005 * sin(t * 7 + 0.16) + 0.026 * cos(t))
        tail = 0.0
        if layer and LOOK in [2, 3]:
            y += 0.021 * u**2
            tail = 0.10 * u**2 * max(0.0, -cos(t))
        if layer and LOOK == 1:
            y += 0.012 * u
        if LOOK == 4:
            tail = 0.192 * u**3 * max(0.0, -cos(t))
        return V(((rx + folds + extra) * sin(t), y, (rz + folds + extra) * cos(t) - u * 0.033 - tail))

    def panel(start, end, mt, TEX, offset, kmax=58, layer=False):
        rows = []
        for k in range(kmax + 1):
            u = k / kmax
            row = []
            l = start(u)
            r = end(u)
            N = 144 if abs(r - l) > 4 else 80
            for j in range(N + 1):
                t = mix(l, r, j / N)
                p = point(u, t, offset, layer)
                stations.append((u, t, offset))
                row.append(m.vertex(p, wgt(u, t), (t / T * TEX, u * choice(2.03, 1.7, 1.8, 2.41))))
            rows.append(row)
        m.patch(rows, mt, False, True)

    panel(
        lambda u: 0,
        lambda u: T,
        liningTex if LOOK in [2, 3] else outerTex,
        choice(4.0, 2.0, 2.0, 2.9),
        -0.001 if LOOK in [2, 3] else 0.0,
    )
    if LOOK == 1:
        panel(lambda u: 0.40 + 0.14 * u, lambda u: T - 0.40 - 0.14 * u, outerTex, 4.0, 0.009, layer=True)
        for s in [-1, 1]:
            rows = []
            edges = [[], []]
            weights = [[], []]
            for k in range(59):
                u = k / 58
                row = []
                for j in range(9):
                    t = (0.37 + 0.14 * u + 0.035 * j / (1 + 0.84 * u)) * s
                    p = point(u, t, 0.0105, True)
                    w = wgt(u, t)
                    stations.append((u, t, 0.0105))
                    row.append(m.vertex(p, w, (j / 8, u * 4.75)))
                    if j in [0, 8]:
                        edges[j // 8].append(p)
                        weights[j // 8].append(w)
                rows.append(row)
            m.patch(rows, outerTex, False, s > 0)
            m.tube(edges[0], 0.00135, bindingTex, weights[0], 6)
            stations.extend((k / 58, (0.37 + 0.14 * k / 58) * s, 0.0105) for k in range(59) for _ in range(6))
    if LOOK in [2, 3]:
        panel(lambda u: -1.55 + 0.17 * u, lambda u: 1.55 - 0.17 * u, outerTex, 3.1, 0.007, layer=True)
        panel(lambda u: 1.49 + 0.21 * u, lambda u: T - 1.49 - 0.21 * u, outerTex, 3.1, 0.013, layer=True)
    return m.mesh(), stations


def sleeveMesh(m, s):
    n = str(s)
    sectionsFine = 3
    fore = "Fore" + n
    rows = []
    edge = []
    weights = []

    def influence(col, h):
        k = min(int(col), len(sections) - 2)
        u = col - k
        result = {}
        for j, weight in [(k, 1 - u), (k + 1, u)]:
            for prefix, ww in [("Sleeve", 1 - h), ("Fall", h)]:
                if ww * weight > 1.0e-6:
                    result[prefix + n + "_" + str(j)] = ww * weight
        return result

    K = sectionsFine * (len(sections) - 1)
    for i in range(K + 1):
        idx = i / sectionsFine
        k = min(int(idx), len(sections) - 2)
        u = idx - k
        x = mix(sections[k], sections[k + 1], u)
        radius = [
            0.017,
            0.022,
            0.031,
            0.040,
            0.053,
            0.055,
            0.055,
            0.054,
            0.057,
            0.054,
            0.049,
            0.044,
            0.040,
            0.038,
        ]
        r = mix(radius[k], radius[k + 1], u) * (1.09 if CASUAL else 1)
        sleeveWidth = sleeveScale * ramp(x, 0.245, 0.50)
        shape = 1.0 + 0.032 * sin(x * 119) + 0.021 * cos(x * 87)
        if LOOK != 1 or CASUAL:
            r *= 1.0 - 0.17 * ramp(x, 0.369, 0.66)
        row = []
        for j in range(65):
            t = T * j / 64
            radial = shape * (
                1.0
                + (0.038 + 0.026 * ramp(x, 0.25, 0.48)) * sin(t * 6 + x * 21)
                + 0.031 * sin(t * 13 - x * 12)
                + 0.042 * sin(t * 3 - x * 39)
            )
            drop = (1 - sin(t)) * 0.5
            h = sm(drop)
            Y = 1.33 + (0.977 * r * radial) * sin(t) - 0.026 * sleeveWidth * h
            Z = (r + 0.022 * sleeveWidth) * radial * cos(t)
            X = x + 0.004 * sin(7 * t + 2 * x) * sin(pi * i / K)
            P = (s * X, Y, Z)
            w = influence(idx, h)
            if LOOK == 1 and not CASUAL:
                U = j / 64 * (1.24 + 1.05 * ramp(x, 0.178, 0.431))
                V1 = (x - 0.13) * 2.16
                if i >= K - 5:
                    U, V1 = i / 5, (j / 64) * 5.0
            else:
                U, V1 = j / 64, (x - 0.13) * 2.04
            row.append(m.vertex(P, w, (U, V1)))
            if i == K:
                edge.append(P)
                weights.append(w)
        rows.append(row)
    m.patch(rows, lambda k, j: cuffTex if k >= K - 5 else outerTex, False, s > 0)
    # A real open cuff with a lining, a bound lip and a narrow under-sleeve.
    inner = []
    for j in range(65):
        t = T * j / 64
        inner.append(m.vertex((s * 0.613, 1.33 + 0.028 * sin(t), 0.028 * cos(t)), fore, (j / 64, 0.24)))
    m.patch([rows[-1], inner], liningTex, False, s > 0)
    m.tube(edge, 0.00185, trimTex, weights, 6)
    m.tube(
        [(s * 0.590, 1.33, 0), (s * 0.627, 1.33, 0), (s * 0.660, 1.33, 0)],
        [0.037, 0.035, 0.030],
        liningTex,
        fore,
        20,
    )
    ring(m, (s * 0.658, 1.33, 0), (0.030, 0.030), 0.0013, trimTex, fore, "X")


def handMesh(m, s):
    n = str(s)
    f = "Fore" + n
    h = "Hand" + n
    palm = []
    for x, ry, rz in [
        (0.594, 0.028, 0.029),
        (0.653, 0.023, 0.024),
        (0.665, 0.020, 0.024),
        (0.681, 0.017, 0.023),
        (0.694, 0.016, 0.022),
        (0.711, 0.016, 0.026),
        (0.729, 0.017, 0.031),
        (0.744, 0.016, 0.034),
        (0.762, 0.015, 0.034),
        (0.779, 0.013, 0.032),
        (0.788, 0.008, 0.029),
        (0.792, 0.004, 0.024),
        (0.795, 0.001, 0.008),
    ]:
        w = (
            pair(f, "Wrist" + n, ramp(x, 0.654, 0.689))
            if x <= 0.689
            else pair("Wrist" + n, h, ramp(x, 0.689, 0.725))
        )
        palm.append(
            [m.vertex((s * x, 1.33 + ry * sin(i * T / 28), rz * cos(i * T / 28)), w) for i in range(28)]
        )
    m.patch(palm, skin, True, s > 0)
    if s == -1 and LOOK == 1 and not CASUAL:
        ring(m, (s * 0.679, 1.33, 0), (0.033, 0.033), 0.0045, jade, f, "X")
        ring(m, (s * 0.686, 1.33, 0), (0.032, 0.032), 0.00125, trimTex, f, "X")
    for j, length in enumerate([0.062, 0.074, 0.080, 0.076]):
        z = s * (j - 1.49) * 0.0158
        width = [0.0065, 0.0072, 0.0079, 0.0073][j]
        path = []
        r = []
        weights = []
        finger = "Digit%d_%d" % (s, j)
        tip = "Tip%d_%d" % (s, j)
        for k in range(15):
            t = k / 14
            path.append(
                V(
                    (
                        s * (0.774 + t * length),
                        1.33 - 0.003 * t - 0.009 * t**2 * (1.19 - j * 0.155),
                        z * (1 + t * 0.18),
                    )
                )
            )
            rad = 1.0 - 0.28 * t + 0.103 * cos(4 * pi * t) * sin(pi * t)
            r.append(width * rad * (1.0 - 0.75 * ramp(t, 0.938, 1.0)))
            weights.append(
                pair(h, finger, ramp(t, 0.026, 0.248)) if t < 0.34 else pair(finger, tip, ramp(t, 0.38, 0.61))
            )
        m.tube(path, r, skin, weights, 12)
        m.ball(
            path[-3] + V((s * 0.0018, width * 0.714, 0)),
            (0.0057, 0.00125, 0.004),
            nail,
            tip,
            10,
            6,
            M.Rotation(-0.20 * s, 3, "Z"),
        )
    thumb = spline(
        [
            (0.718 * s, 1.328, 0.011 * s),
            (0.736 * s, 1.324, 0.026 * s),
            (0.756 * s, 1.318, 0.038 * s),
            (0.782 * s, 1.31, 0.049 * s),
        ],
        15,
    )
    m.tube(
        thumb,
        [0.013 - 0.0058 * i / 14 - 0.005 * ramp(i, 12, 14) for i in range(15)],
        skin,
        [
            pair(h, "Thumb" + n, ramp(i, 1, 5)) if i < 7 else pair("Thumb" + n, "ThumbTip" + n, ramp(i, 7, 11))
            for i in range(15)
        ],
        12,
    )
    m.ball(
        thumb[-3] + V((s * 0.0018, 0.006, 0.0009 * s)),
        (0.006, 0.0014, 0.0045),
        nail,
        "ThumbTip" + n,
        10,
        6,
        M.Rotation(-0.34 * s, 3, "Z"),
    )


def sleeves():
    m = Surface("Character_Sleeves")
    for s in [-1, 1]:
        sleeveMesh(m, s)
        handMesh(m, s)
    return m.mesh()


nail = mat("RoseNail", "d5a790", 0.39)


def shoes():
    m = Surface("Character_Shoes")
    for s in [-1, 1]:
        n = str(s)
        x = 0.082 * s
        b = "Foot" + n
        bh = "Shin" + n
        # Oval last with a flat outsole and a raised instep. Heel and toe stations coincide with the stance solver.
        rows = []
        for z, width, high, sole in [
            (-0.056, 0.002, 0.052, 0.005),
            (-0.052, 0.021, 0.078, 0.002),
            (-0.042, 0.033, 0.093, 0.001),
            (-0.024, 0.036, 0.098, 0.001),
            (0.011, 0.035, 0.094, 0.001),
            (0.042, 0.034, 0.079, 0.002),
            (0.077, 0.039, 0.067, 0.002),
            (0.109, 0.043, 0.057, 0.001),
            (0.139, 0.041, 0.054, 0.001),
            (0.152, 0.036, 0.051, 0.002),
            (0.165, 0.026, 0.044, 0.005),
            (0.176, 0.013, 0.038, 0.012),
            (0.178, 0.002, 0.032, 0.021),
        ]:
            row = []
            for k in range(25):
                ang = T * k / 24
                y = sole + (high - sole) * (0.5 + 0.5 * sin(ang)) ** 1.53
                pt = (x + width * cos(ang), y, z)
                row.append(m.vertex(pt, b, (k / 24, z * 3)))
            rows.append(row)
        m.patch(rows, lambda k, j: soleTex if j in range(13, 23) else shoeTex, False)
        m.faces(rows[-1][:-1], shoeTex)
        m.faces(rows[0][:-1][::-1], shoeTex)
        for h in [0.010, 0.048]:
            line = []
            for k in range(41):
                a = T * k / 40
                if h < 0.03:
                    pt = (
                        x + (0.043 + 0.004 * cos(a)) * sin(a),
                        0.011 + 0.006 * max(0.0, cos(a)) ** 4,
                        0.059 + 0.114 * cos(a),
                    )
                else:
                    pt = (x + 0.034 * sin(a), 0.069 + 0.016 * (1 - cos(a)), 0.012 + 0.064 * cos(a))
                line.append(pt)
            if h > 0.03 and not CASUAL:
                m.tube(line, 0.0018, trimTex, b, 6)
        shaft = (
            [
                (0.373, 0.035),
                (0.309, 0.042),
                (0.245, 0.039),
                (0.192, 0.035),
                (0.147, 0.032),
                (0.131, 0.034),
                (0.112, 0.031),
                (0.093, 0.034),
                (0.073, 0.033),
            ]
            if LOOK == 3
            else [(0.17, 0.026), (0.144, 0.027), (0.112, 0.026), (0.073, 0.027)]
        )
        m.tube(
            [(x, h, 0) for h, _ in shaft],
            [r for _, r in shaft],
            stockingTex,
            [bh if h > 0.097 else pair(bh, b, 0.39) for h, _ in shaft],
            20,
        )
        m.ball((x, 0.070, 0.004), (0.032, 0.041, 0.038), stockingTex, b, 18, 10)
    return m.mesh()


def trousers():
    m = Surface("Character_Trousers")
    pants = mat("Twill", data["trousers"], 0.76)
    for s in (-1, 1):
        n = str(s)
        rows = []
        for y, rx, rz in [
            (1.00, 0.075, 0.095),
            (0.956, 0.073, 0.086),
            (0.909, 0.077, 0.090),
            (0.868, 0.078, 0.097),
            (0.813, 0.078, 0.098),
            (0.733, 0.073, 0.086),
            (0.660, 0.068, 0.075),
            (0.56, 0.056, 0.062),
            (0.52, 0.055, 0.059),
            (0.485, 0.053, 0.058),
            (0.45, 0.053, 0.058),
            (0.418, 0.052, 0.056),
            (0.363, 0.052, 0.054),
            (0.284, 0.047, 0.051),
            (0.19, 0.045, 0.045),
            (0.101, 0.042, 0.043),
            (0.097, 0.044, 0.044),
        ]:
            w = (
                pair("Thigh" + n, "Root", ramp(y, 0.815, 0.928))
                if y > 0.6
                else pair("Shin" + n, "Thigh" + n, ramp(y, 0.437, 0.544))
            )
            x = s * (0.082 - 0.012 * ramp(y, 0.80, 0.92))
            row = []
            for i in range(33):
                a = T * i / 32
                ripple = 0.0015 * cos(8 * a + y * 33)
                row.append(m.vertex((x + (rx + ripple) * sin(a), y, (rz + ripple) * cos(a)), w))
            rows.append(row)
        m.patch(rows, pants, False, True)
    m.ball((0, 0.888, 0.005), (0.144, 0.096, 0.100), pants, "Root", 32, 18)
    return m.mesh()
