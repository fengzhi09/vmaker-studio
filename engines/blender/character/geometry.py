"""Shared coordinate transforms, skinned mesh construction and armature."""

import json
import random
from math import cos, pi, sin
from pathlib import Path

import bpy
from mathutils import Matrix as M
from mathutils import Vector as V

HERE = Path.cwd()
data = json.loads((HERE / "model.json").read_text())
LOOK = data["look"]
CASUAL = data["style"] == "casual"
sc = bpy.context.scene
sc.render.fps = 24
sc.frame_start = 1
sc.frame_end = 432
sc.name = "Character"
cr = M.Rotation(pi / 2, 4, "X")


def v3(p):
    return V((p[0], -p[2], p[1]))


def unit(p):
    return V(p).normalized()


def sm(t):
    t = max(0, min(1, t))
    return t * t * (3 - 2 * t)


def mix(a, b, t):
    return a + (b - a) * t


def ramp(v, lo, hi):
    return sm((v - lo) / (hi - lo))


def pair(a, b, t):
    if t <= 0.001:
        return a
    if t >= 0.999:
        return b
    return {a: 1 - t, b: t}


rng = random.Random(576)
T = 2 * pi
materials = {}


def mat(name, color, rough=0.46, metal=0, image=None):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    bs = nt.nodes.get("Principled BSDF")
    c = [int(color[i : i + 2], 16) / 255 for i in (0, 2, 4)]
    linear = tuple((a / 12.92 if a < 0.04045 else ((a + 0.055) / 1.055) ** 2.4) for a in c) + (1.0,)
    bs.inputs["Base Color"].default_value = linear
    bs.inputs["Metallic"].default_value = metal
    bs.inputs["Roughness"].default_value = rough
    if image:
        tex = nt.nodes.new("ShaderNodeTexImage")
        tex.location = (-630, 350)
        tex.image = bpy.data.images.load(str(HERE / image), check_existing=True)
        nt.links.new(tex.outputs[0], bs.inputs["Base Color"])
    materials[name] = m
    return name


skin = mat("Skin", data["skin"], 0.65)
hair = mat("Hair", data["hair"], 0.41)
gold = mat("Gold", "ffbe52", 0.26, 0.67)
bright = mat("Gold filigree", "ffda77", 0.20, 0.57)
jade = mat("Jade", "a8e1d5", 0.25, 0.17)
pearl = mat("Pearl", "fff2df", 0.31, 0.15)
jet = mat("Eyeliner", "161820", 0.33, 0.09)


class Surface:
    def __init__(self, name):
        self.name = name
        self.p = []
        self.poly = []
        self.uv = []
        self.mat = []
        self.bone = []

    def vertex(self, p, w, uv=(0.5, 0.5)):
        self.p.append(v3(p))
        self.uv.append(uv)
        self.bone.append(w)
        return len(self.p) - 1

    def faces(self, poly, material):
        self.poly.append(tuple(poly))
        self.mat.append(material)

    def mesh(self, skinRig=True):
        me = bpy.data.meshes.new(self.name)
        me.from_pydata(self.p, [], self.poly)
        m = me.uv_layers.new(name="UVMap")
        m.data.foreach_set("uv", [n for i in self.poly for j in i for n in self.uv[j]])
        keys = list(dict.fromkeys(self.mat))
        for k in keys:
            me.materials.append(materials[k])
        mi = {k: i for i, k in enumerate(keys)}
        me.polygons.foreach_set("material_index", [mi[k] for k in self.mat])
        me.polygons.foreach_set("use_smooth", [True] * len(me.polygons))
        me.update()
        ob = bpy.data.objects.new(self.name, me)
        sc.collection.objects.link(ob)
        if skinRig:
            ob.parent = rig
            mod = ob.modifiers.new("Skin", "ARMATURE")
            mod.object = rig
            mod.use_deform_preserve_volume = False
            groups = {}
            for i, w in enumerate(self.bone):
                for key, weight in w.items() if isinstance(w, dict) else [(w, 1.0)]:
                    if not key in groups:
                        groups[key] = ob.vertex_groups.new(name=key)
                    groups[key].add([i], weight, "REPLACE")
        return ob

    def patch(self, rows, m, col=True, flip=False):
        mp = len(rows[0])
        for k in range(len(rows) - 1):
            for i in range(mp - int(not col)):
                j = (i + 1) % mp
                f = [rows[k][i], rows[k][j], rows[k + 1][j], rows[k + 1][i]]
                self.faces(f[::-1] if flip else f, m if isinstance(m, str) else m(k, i))

    def ball(self, p, rad, m, w, seg=16, rings=10, O=None):
        rows = []
        p = V(p)
        if type(rad) in (int, float):
            rad = (rad, rad, rad)
        for j in range(rings + 1):
            b = pi * (j / rings - 0.5) * 0.999
            row = []
            for i in range(seg):
                t = T * i / seg
                q = V((sin(t) * cos(b) * rad[0], sin(b) * rad[1], cos(t) * cos(b) * rad[2]))
                if O is not None:
                    q = O @ q
                row.append(self.vertex(p + q, w, (i / seg, j / rings)))
            rows.append(row)
        self.patch(rows, m)

    def tube(self, line, r, m, w, seg=8, loop=False, tex=1):
        rows = []
        side = None
        for k, x in enumerate(line):
            p = V(x)
            d = unit(
                V(line[(k + 1) % len(line) if loop else min(k + 1, len(line) - 1)])
                - V(line[k - 1 if (k > 0 or loop) else 0])
            )
            if side is None:
                side = d.orthogonal().normalized()
            side = unit(side - d * d.dot(side))
            other = side.cross(d)
            r0 = r[k] if type(r) is list else r
            r1, r2 = (r0, r0) if type(r0) in (int, float) else r0
            b = w[k] if type(w) is list else w
            rows.append(
                [
                    self.vertex(
                        p + side * (cos(i * T / seg) * r1) + other * (sin(i * T / seg) * r2),
                        b,
                        (tex * i / seg, tex * k / (len(line) - 1)),
                    )
                    for i in range(seg)
                ]
            )
        self.patch(rows + ([rows[0]] if loop else []), m)
        if not loop:
            self.faces(rows[0], m)
            self.faces(rows[-1][::-1], m)


def ring(mesh, p, rad, r, m, w, axis="Y", n=32, arc=T):
    line = [
        (p[0] + rad[0] * sin(a * arc / n), p[1], p[2] + rad[1] * cos(a * arc / n))
        if axis == "Y"
        else (p[0], p[1] + rad[0] * sin(a * arc / n), p[2] + rad[1] * cos(a * arc / n))
        for a in range(n)
    ]
    mesh.tube(line, r, m, w, 8, True)


def spline(points, n=28):
    result = []
    for j in range(n):
        q = (j / (n - 1)) * (len(points) - 1)
        i = min(int(q), len(points) - 2)
        t = q - i
        a, b, c, d = [V(points[max(0, min(k, len(points) - 1))]) for k in range(i - 1, i + 3)]
        result.append(
            (b * 2 + (c - a) * t + (a * 2 - b * 5 + c * 4 - d) * t**2 + (-a + b * 3 - c * 3 + d) * t**3) * 0.5
        )
    return result


def torsoWeight(y):
    if y > 1.35:
        return pair("Chest", "Head", ramp(y, 1.36, 1.475))
    if y > 1.04:
        return pair("Spine", "Chest", ramp(y, 1.07, 1.28))
    return pair("Root", "Spine", ramp(y, 0.905, 1.047))


def boneList():
    B = {
        "Root": ((0, 0.9, 0), (0, 1.0, 0), None),
        "Spine": ((0, 1.0, 0), (0, 1.18, 0), "Root"),
        "Chest": ((0, 1.18, 0), (0, 1.36, 0), "Spine"),
        "Head": ((0, 1.40, 0), (0, 1.64, 0), "Chest"),
    }
    for s in (-1, 1):
        n = str(s)

        def put(nm, a, b, parent):
            B[nm + n] = (a, b, parent if parent in ("Root", "Spine", "Chest", "Head") else parent + n)

        for name, x, y, z in [("Drop", 0.126, 1.636, 0.015), ("Ear", 0.076, 1.502, 0.004)]:
            put(name, (x * s, y, z), (x * s, y - 0.045, z), "Head")
        put("Upper", (0.17 * s, 1.33, 0), (0.454 * s, 1.33, 0), "Chest")
        put("Fore", (0.454 * s, 1.33, 0), (0.694 * s, 1.33, 0), "Upper")
        put("Hand", (0.694 * s, 1.33, 0), (0.814 * s, 1.33, 0), "Fore")
        put("Thigh", (0.082 * s, 0.9, 0), (0.082 * s, 0.489, 0), "Root")
        put("Shin", (0.082 * s, 0.489, 0), (0.082 * s, 0.078, 0), "Thigh")
        put("Foot", (0.082 * s, 0.078, 0), (0.082 * s, 0.045, 0.145), "Shin")

    return B


B = boneList()
sections = (0.117, 0.142, 0.169, 0.195, 0.246, 0.315, 0.373, 0.419, 0.454, 0.496, 0.543, 0.589, 0.626, 0.657)
for side in [-1, 1]:
    suffix = str(side)
    for j, pos in enumerate(sections):
        for prefix in ["Fall", "Sleeve"]:
            B[prefix + suffix + "_" + str(j)] = ((pos * side, 1.33, 0), (pos * side, 1.352, 0), "Chest")
    B["Thumb" + suffix] = (
        (0.732 * side, 1.324, 0.018 * side),
        (0.757 * side, 1.317, 0.039 * side),
        "Hand" + suffix,
    )
    B["ThumbTip" + suffix] = (
        (0.757 * side, 1.317, 0.039 * side),
        (0.783 * side, 1.308, 0.049 * side),
        "Thumb" + suffix,
    )

for s in [-1, 1]:
    B["Wrist" + str(s)] = ((0.694 * s, 1.33, 0), (0.732 * s, 1.33, 0), "Fore" + str(s))
    for i in range(4):
        z = s * (i - 1.57) * 0.016
        B["Digit%d_%d" % (s, i)] = ((s * 0.781, 1.33, z), (s * 0.815, 1.325, z), "Hand" + str(s))
        B["Tip%d_%d" % (s, i)] = ((s * 0.815, 1.325, z), (s * 0.84, 1.32, z), "Digit%d_%d" % (s, i))
rowsCount = 0 if CASUAL else 6
for k in range(1, rowsCount + 1):
    for j in range(8):
        t = T * j / 8
        x = 0.18 * sin(t)
        z = 0.18 * cos(t)
        y = 0.94 - k * 0.148
        B["Cloth%d_%d" % (k, j)] = ((x, y, z), (x, y + 0.08, z), "Root")


def skeleton():
    arm = bpy.data.armatures.new("Character_Rig")
    r = bpy.data.objects.new("Character_Rig", arm)
    sc.collection.objects.link(r)
    bpy.context.view_layer.objects.active = r
    r.select_set(True)
    bpy.ops.object.mode_set(mode="EDIT")
    for k, (a, b, parent) in B.items():
        bone = arm.edit_bones.new(k)
        bone.head = v3(a)
        bone.tail = v3(b)
        if parent:
            bone.parent = arm.edit_bones[parent]
    bpy.ops.object.mode_set(mode="OBJECT")
    return r


rig = skeleton()
