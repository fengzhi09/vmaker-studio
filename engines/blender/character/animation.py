from math import cos, pi, radians, sin, sqrt

import bpy
from garments import sleeveDrop, sleeveScale
from geometry import (
    CASUAL,
    LOOK,
    B,
    T,
    cr,
    mix,
    ramp,
    rig,
    rowsCount,
    sc,
    sections,
    sm,
    unit,
)
from mathutils import Euler
from mathutils import Matrix as M
from mathutils import Vector as V


def Tr(p):
    return M.Translation(V(p))


def spin(x=0, y=0, z=0):
    return Euler(tuple(map(radians, [x, y, z])), "XYZ").to_matrix()


def frameAt(a, b, rotation):
    return Tr(a) @ rotation.to_4x4() @ Tr(-V(b))


def pivot(p, rotation):
    return frameAt(p, p, rotation)


def armAim(d, s, up):
    x = unit(d) * s
    z = unit(x.cross(V(up)))
    y = z.cross(x)
    return M([x, y, z]).transposed()


def legAim(d):
    y = -unit(d)
    x = y.cross(V((0, 0, 1))).normalized()
    z = x.cross(y)
    return M([x, y, z]).transposed()


def limb(a, b, pole, l1, l2):
    ab = V(b) - V(a)
    axis = unit(ab)
    dist = max(0.08, min(ab.length, l1 + l2 - 0.0001))
    L = (l1**2 - l2**2 + dist**2) / (2 * dist)
    return V(a) + axis * L + unit(V(pole) - axis * V(pole).dot(axis)) * sqrt(max(0, l1**2 - L**2)), V(
        a
    ) + axis * dist


def event(j, a, b, c, d):
    return ramp(j, a, b) - ramp(j, c, d)


def sleeveControls(pose, s, wrist, elbow, shoulder, n, move, run, down, lift, hold):
    key = str(s)
    hand = pose["Hand" + key]
    left = pose["Upper" + key]
    right = pose["Fore" + key]
    qa = left.to_quaternion()
    qb = right.to_quaternion()
    # Place the shoulder cap below the slope of the collar. Gravity is applied in world coordinates.
    for i, x in enumerate(sections):
        q = ramp(x, 0.335, 0.551)
        k = ramp(x, 0.13, 0.212)
        point = V((s * x, 1.33, 0))
        neck = pose["Chest"] @ point
        center = neck.lerp((left @ point).lerp(right @ point, q), k)
        center.y -= 0.025 * ramp(x, 0.112, 0.171) * (1.0 - ramp(x, 0.18, 0.291))
        orientation = pose["Chest"].to_quaternion().slerp(qa.slerp(qb, q), k).to_matrix()
        g = frameAt(center, point, orientation)
        pose["Sleeve" + key + "_" + str(i)] = g
        u = ramp(x, 0.20, 0.62)
        weave = sin(0.23 * n - 4 * u + s * 0.38)
        lag = (0.046 * run + 0.021 * move) * u
        drift = wrist.z - elbow.z
        sag = sleeveDrop * (0.12 * ramp(x, 0.18, 0.31) + 0.88 * u)
        dx = s * (0.014 + 0.016 * weave + 0.03 * down) * u
        dz = (-0.022 + 0.012 * weave - drift * 0.16) * u - lag * (1 + 0.7 * weave)
        pose["Fall" + key + "_" + str(i)] = (
            Tr((dx * sleeveScale, -sag * (1.0 - 0.30 * down), dz * sleeveScale)) @ g
        )
    curl = 0.23 + (0.25 if run else 0)
    if hold:
        curl = -0.35
    if s < 0 and lift:
        curl = mix(curl, 0.72, lift)
    pose["Thumb" + key] = hand @ pivot(B["Thumb" + key][0], spin(-s * 6, 7.3 * curl, -s * 10 * curl))
    pose["ThumbTip" + key] = pose["Thumb" + key] @ pivot(
        B["ThumbTip" + key][0], spin(-s * 3, 10.0 * curl, -s * 18 * curl)
    )


def footstep(j, run, s):
    cycle = 16 if run else 24
    f = (j / cycle + (s < 0) * 0.5) % 1.0
    support = 0.33 if run else 0.572
    distance = cycle * (0.099 if run else 0.044)
    progress = max(0.0, (f - support) / (1 - support))
    phase = f / support
    heel = -8 if run else -11
    toe = 28 if run else 19
    if f < support:
        pitch = heel * (1 - ramp(phase, 0, 0.19)) + toe * ramp(phase, 0.73, 1)
        elevation = 0.0
    else:
        pitch = toe + 21 * sin(pi * progress) * cos(pi * progress) - sm(progress) * (toe - heel)
        elevation = sin(pi * progress) ** 1.38 * (
            (0.165 if run else 0.054) + (0.131 if run else 0.022) * cos(progress * pi)
        )
    # Rotate about the heel and then the ball of the foot. The support contact stays still in world space.
    z0 = 0.151 if pitch > 0 else -0.056
    rad = radians(pitch)
    ankleHeight = 0.078 * cos(rad) + z0 * sin(rad) + elevation
    position = distance * (0.5 * support - f + sm(progress)) + z0 * (1 - cos(rad)) + 0.078 * sin(rad)
    return position, ankleHeight, pitch


def makePose(n):
    phase, j = divmod(n, 72)
    t = j / 71.0
    run = phase == 3
    move = phase in [0, 3]
    clock = n / 24
    z = 0.0
    stride = T * j / (16 if run else 24)
    gait = cos(stride + (0.39 if run else 0.19)) if move else 0
    bob = cos(2 * stride - (1.97 if run else 0.17)) if move else 0
    down = event(j, 6, 32, 45, 70) if phase == 5 else 0
    lift = event(j, 5, 28, 49, 71) if phase == 2 else 0
    hold = phase == 4
    offer = (ramp(j, 8, 51) + 0.023 * event(j, 28, 49, 51, 65)) if hold else 0
    breath = 0.005 * sin(n * 0.114)
    lean = (14.5 if run else 2.2 if move else 1.3) + down * (45 if not CASUAL else 32) + offer * 10.8
    yaw = (11 if run else 6.1) * gait + 1.9 * sin(n * 0.071) + lift * 13
    dy = (0.852 - 0.040 * bob if run else 0.857 - 0.019 * bob) if move else 0.890 + breath * 0.50
    root = V(
        (
            0.021 * sin(stride + 0.12) if move else 0.005 * sin(0.073 * n),
            dy - (0.607 if not CASUAL else 0.528) * down,
            z - 0.172 * down,
        )
    )
    pose = {"Root": frameAt(root, (0, 0.9, 0), spin(0, -4.3 * gait - 11 * down, 1.72 * gait))}
    pose["Spine"] = pose["Root"] @ pivot((0, 0.901, 0), spin(lean * 0.55, yaw * 0.55, -1.0 * gait))
    pose["Chest"] = pose["Spine"] @ pivot(
        (0, 1.118, 0), spin(lean * 0.45, yaw * 0.45, -1.6 * gait + breath * 100)
    )
    pitch = 1.8 * sin(clock * 3.8) + 0.8 * bob
    headYaw = [10, -5, 5, 7, 5, 13][phase] + 5 * sin(n * 0.066) - yaw * 0.57
    if phase == 1:
        headYaw = -8 + 6 * sm(t) + 2 * sin(t * T)
        pitch = -3 + 7 * ramp(j, 12, 23) - 5 * ramp(j, 38, 49) + 6 * ramp(j, 55, 71)
    if hold:
        pitch += 18 * event(j, 6, 39, 47, 68) - 2.2 * offer
    if phase == 2:
        headYaw -= 10 * lift
        pitch += 2 * lift
    if phase == 5:
        pitch += 4 + 21 * down
        headYaw = -11 * down
    tilt = 2.3 * sin(clock * 2.8) + lift * 4.3
    pose["Head"] = pose["Chest"] @ pivot((0, 1.437, 0), spin(pitch - lean * 0.78, headYaw, tilt))
    feet = []
    knees = []

    boxCenter = V(
        (
            0.004 * sin(0.089 * n),
            1.092 + 0.071 * offer + 0.008 * event(j, 2, 14, 19, 35) + breath,
            0.263 + 0.325 * offer,
        )
    )

    for s in [-1, 1]:
        key = str(s)
        for part, amt in [("Drop", 1.0), ("Ear", 0.66)]:
            k = part + key
            swing = (7 if run else 4) * gait + 2.5 * sin(n * 0.19 + s) + 2.0 * sin(n * 0.4)
            pose[k] = pose["Head"] @ pivot(
                B[k][0],
                spin(
                    (-0.7 * pitch + swing + lean * (-0.47 if run else -0.14)) * amt,
                    0,
                    (-tilt + sin(0.26 * n + s) * 4.5 + gait * 3) * amt,
                ),
            )
        hip = pose["Root"] @ V(B["Thigh" + key][0])
        if move:
            fwd, height, rot = footstep(j, run, s)
            foot = V((s * (0.067 if run else 0.058), height, z + fwd))
        else:
            foot = V(
                (s * (0.096 if phase == 5 else 0.069), 0.078, z + (0.032 * s if phase != 5 else -0.069 * s))
            )
            rot = 0
        knee, footGoal = limb(hip, foot, (s * (0.04 + (0.11 if CASUAL else 0.42) * down), 0, 1), 0.411, 0.411)
        # Contact is pinned by the ankle track. The extra reach is distributed up the leg.
        ankle = foot
        feet.append(ankle)
        knees.append(knee)
        for nm, src, dst in [("Thigh", hip, knee), ("Shin", knee, ankle)]:
            pose[nm + key] = frameAt(src, B[nm + key][0], legAim(dst - src))
        pose["Foot" + key] = frameAt(ankle, B["Foot" + key][0], spin(rot, s * (5 + down * 13), 0))
        shoulder = pose["Chest"] @ V(B["Upper" + key][0])
        rest = shoulder + V((s * 0.045, -0.399, 0.183))
        direction = (-s * 0.32, -0.52, 0.69)
        dorsal = (s * 0.64, 0.4, 0.78)
        pole = (s * 0.55, -0.85, -0.57)
        if move:
            swing = -s * cos(stride + (0.41 if run else 0.048))
            if run:
                rest = shoulder + V(
                    (s * (0.060 - 0.056 * swing), -0.238 + 0.166 * swing, 0.067 + 0.326 * swing)
                )
                direction = (-0.31 * s, 0.12 + 0.71 * swing, 0.87)
                dorsal = (s, 0.05, 0.13)
            else:
                rest = shoulder + V(
                    (s * (0.032 - 0.045 * swing), -0.379 + 0.033 * swing, 0.157 + 0.131 * swing)
                )
                direction = (-s * 0.36, -0.52 + 0.11 * swing, 0.84 + 0.2 * swing)
                dorsal = (s * 0.76, 0.36, 0.22)
        if phase in [1, 2] and (s == 1 or phase == 1):
            rest = shoulder + V((s * -0.063, -0.354, 0.171))
            direction = (-0.79 * s, -0.33, 0.26)
            dorsal = (s * 0.31, 0.48, 1)
            if phase == 1 and s < 0:
                rest = shoulder + V((0.091, -0.314, 0.196))
        if phase == 2 and s == -1:
            rest = rest.lerp(V((-0.211 - 0.009 * sin(j * 0.138), 1.414 + 0.016 * sin(j * 0.10), 0.276)), lift)
            direction = V((0.35 - 0.18 * lift, -cos(0.94 + 1.976 * lift), sin(0.94 + 1.976 * lift)))
            dorsal = V((-0.78, 0.19, cos(0.95 + 1.79 * lift)))
            pole = (-0.41, -0.95, -0.16)
        if hold:
            rest = boxCenter + V((s * 0.126, -0.019, -0.056))
            direction = (-s * 0.488, 0.015, 0.873)
            dorsal = (s * 0.15, -1, 0.01)
            pole = (s * 0.59, -1, -0.31)
        if phase == 5:
            rest = shoulder + V((s * 0.025, -0.518, 0.046))
            direction = (-s * 0.13, -0.97, 0.20)
            dorsal = (s * 0.62, 0.19, 0.41)
            rest = rest.lerp(shoulder + V((s * 0.012, -0.243, 0.394)), down)
            direction = V(direction).lerp(V((-0.31 * s, -0.19, 0.94)), down)
            dorsal = V(dorsal).lerp(V((s * 0.4, 0.92, 0.28)), down)
            if LOOK == 4 and not CASUAL:
                if s == -1:
                    rest = rest.lerp(V((-0.229, 0.085, 0.310)), down)
                    direction = V(direction).lerp(V((-0.223, -0.835, 0.485)), down)
                    dorsal = V(dorsal).lerp(V((-0.78, 0.14, 0.50)), down)
                else:
                    rest = rest.lerp(V((0.132, 0.452, 0.361)), down)
                    direction = V(direction).lerp(V((-0.862, -0.20, 0.404)), down)
                    dorsal = V(dorsal).lerp(V((0.069, 0.98, 0.41)), down)
            elif s == 1:
                rest = rest.lerp(V((0.107, 0.535, 0.272)), down)
                direction = V(direction).lerp(V((-0.781, -0.54, 0.28)), down)
        elbow, wrist = limb(shoulder, rest, pole, 0.284, 0.240)
        for nm, src, dst in [("Upper", shoulder, elbow), ("Fore", elbow, wrist)]:
            d = unit(dst - src)
            up = V((0.0, 1.0, 0.26))
            if abs(d.dot(up.normalized())) > 0.80:
                a = ramp(abs(d.dot(up.normalized())), 0.80, 0.972)
                up = up.lerp(V((s * 0.19, 0.1, 1 if d.y < 0 else -1)), a)
            pose[nm + key] = frameAt(src, B[nm + key][0], armAim(d, s, up))
        pose["Hand" + key] = frameAt(wrist, B["Hand" + key][0], armAim(direction, s, dorsal))
        upper = pose["Fore" + key].to_quaternion()
        lower = pose["Hand" + key].to_quaternion()
        if hold:
            midway = armAim(unit(wrist - elbow) + unit(direction), s, (s * 0.9, 0, 0.2))
        else:
            midway = upper.slerp(lower, 0.5).to_matrix()
        pose["Wrist" + key] = frameAt(wrist, B["Wrist" + key][0], midway)
        sleeveControls(pose, s, wrist, elbow, shoulder, n, move, run, down, lift, hold)
        for digit in range(4):
            curl = (7 + 2 * (3 - digit)) * (1 - lift if s == -1 else 1)
            if run:
                curl = 32.0 + (3 - digit) * 2
            if hold:
                curl = 1.3
            if down:
                curl *= 0.42
            if phase == 5 and LOOK == 4 and s == -1:
                curl += 11.8 * down
            if phase == 2 and s == -1:
                curl += ((3 - digit) ** 0.72 * 6.7) * lift
            k1 = "Digit%d_%d" % (s, digit)
            k2 = "Tip%d_%d" % (s, digit)
            pose[k1] = pose["Hand" + key] @ pivot(B[k1][0], spin(0.0, 0.7 * (1.5 - digit), -curl * s))
            pose[k2] = pose[k1] @ pivot(B[k2][0], spin(0.0, 0.0, -curl * s * 0.75))

    # The skirt has eight independently skinned sectors, interpolated around each ring.
    # Blending the leg extents and rearward drag keeps the floor fixed in a deep curtsy.
    for line in range(1, rowsCount + 1):
        u = line / rowsCount
        for j1 in range(8):
            angle = j1 * pi / 4
            fr = cos(angle)
            side = sin(angle)
            index = side * 0.45 + 0.5
            key = "Cloth%d_%d" % (line, j1)
            targets = []
            for knee, foot in zip(knees, feet):
                f = sm((u - 0.402) / 0.655)
                yk = knee.z - z
                fy = foot.z - z
                v = mix(yk, fy, f)
                targets.append(v)
            near = mix(targets[0], targets[1], index)
            back = min(targets)
            front = max(targets)
            protect = mix(back, front, fr * 0.5 + 0.5)
            longitudinal = (near * 0.54 + protect * 0.46) * ramp(u, 0.06, 0.77)
            if move:
                backfoot = min(p.z - z for p in feet)
                pull = (1.0 - ramp(fr, -1.0, 0.43)) * ramp(u, 0.19, 0.70)
                limit = min(0, backfoot) + 0.049
                longitudinal = mix(longitudinal, min(longitudinal, limit), pull * 0.82)
            rearLag = (-0.031 if move else 0) * u + (-0.052 if run else 0) * u**2
            lateral = (0.012 * sin(stride - u * 3) if move else 0.003 * sin(0.12 * n - u * 2)) * u
            yOffset = (root.y - 0.9) * (1 - u)
            deltaZ = z + rearLag + longitudinal
            if down:
                deltaZ = mix(
                    deltaZ,
                    z + (0.189 * max(fr, 0) - 0.061 * (1 - max(fr, 0))) * sin(u * pi) ** 0.8 - 0.18 * (1 - u),
                    down,
                )
                yOffset += 0.051 * sin(u * pi) * down
                if LOOK == 4:
                    yOffset += down * (0.056 * sin(u * pi) * max(fr, 0) - 0.046 * u * u)
                    deltaZ += down * (
                        0.094 * max(fr, 0) * sin(u * pi) ** 0.66
                        - 0.17 * u**2 * max(-fr, 0)
                        + 0.065 * max(fr, 0) * u**4
                    )
                if LOOK == 3:
                    yOffset -= 0.102 * down * u
            yOffset += (
                u**2
                * (
                    0.012
                    + (0.025 if run else 0.012) * sin(stride * 2 - u * 2 + angle)
                    + (0.038 if run else 0.0) * (0.6 + 0.4 * fr)
                )
                if move
                else 0
            )
            dx = root.x * (1 - u) + lateral + (0.045 if LOOK == 4 else 0.021) * side * down * sin(u * pi)
            if LOOK == 3 and run:
                yOffset += u**2 * (0.034 + 0.046 * max(-fr, 0))
                deltaZ -= 0.139 * max(-fr, 0) * u**2
                deltaZ += u**2 * 0.087 * max(fr, 0) * sin(stride - 0.65) * side
            if LOOK in [1, 2]:
                yOffset -= 0.023 * u**2 * down
            pose[key] = Tr((dx, yOffset, deltaZ))
    return pose


rest = {k: bone.matrix_local.copy() for k, bone in rig.data.bones.items()}
inv = {k: m.inverted() for k, m in rest.items()}
ci = cr.inverted()


def animate(face, steps=432):
    prior = {}
    for n in range(steps):
        gltf = makePose(n)
        mats = {key: cr @ mat @ ci for key, mat in gltf.items()}
        for k, (_, __, parent) in B.items():
            p = rig.pose.bones[k]
            mat = mats[k] if not parent else mats[parent].inverted() @ mats[k]
            basis = inv[k] @ mat @ rest[k]
            loc, rot, scale = basis.decompose()
            if k in prior and rot.dot(prior[k]) < 0:
                rot.negate()
            prior[k] = rot.copy()
            p.location = loc
            p.rotation_quaternion = rot
            p.keyframe_insert("location", frame=n + 1, group=k)
            p.keyframe_insert("rotation_quaternion", frame=n + 1, group=k)
        phase, j = divmod(n, 72)
        jaw, purse = (
            (0.56 * (0.5 + 0.5 * sin(j * 0.95)) ** 1.6, 0.52 * (0.5 + 0.5 * sin(j * 0.70)) ** 2)
            if phase == 1
            else (max(0, 0.027 * sin(n * 0.16)) if phase == 3 else 0, 0)
        )
        blink = max([event(n, f - 2, f, f + 0.25, f + 3) for f in [26, 74, 135, 179, 237, 327, 383, 424]])
        brow = (
            0.24 + 0.52 * event(j, 5, 24, 50, 71)
            if phase == 1
            else 0.10 + 0.18 * sm(0.5 + 0.5 * sin(n * 0.083))
        )
        for key, val in [
            ("Jaw_A", jaw),
            ("Lip_O", purse),
            ("Blink", blink),
            ("Brow", brow),
            ("Gaze", 0.13 + 0.48 * event(n, 72, 77, 89, 97) + 0.37 * event(n, 108, 113, 124, 130)),
        ]:
            shape = face.data.shape_keys.key_blocks[key]
            shape.value = val
            shape.keyframe_insert("value", frame=n + 1)
    for k, label in enumerate(["走动", "说话", "抬手", "跑步", "双手前伸", "蹲下"]):
        sc.timeline_markers.new(label, frame=72 * k + 1)
    sc.frame_set(1)
    bpy.context.view_layer.update()
