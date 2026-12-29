"""按动作阶段约束采样关节的物理姿态：脚不陷地、髋部稳定，保留采样到的上身和手臂。"""

import numpy as np

KEY = ("抱书慢跑", "疾跑", "下蹲", "递物", "书架取物", "桌面取物", "正面坐下", "侧面坐下", "从地上站起")
SIDES = (("L", "1", 1.0), ("R", "-1", -1.0))


def ease(value, start, end):
    t = float(np.clip((value - start) / max(end - start, 1e-9), 0.0, 1.0))
    return t * t * (3.0 - 2.0 * t)


def curve(keys, x):
    for (x0, y0), (x1, y1) in zip(keys, keys[1:]):
        if x <= x1:
            return y0 + (y1 - y0) * ease(x, x0, x1)
    return keys[-1][1]


def mix(a, b, weight):
    return a * (1.0 - weight) + b * weight


def unit(vector):
    return vector / max(float(np.linalg.norm(vector)), 1e-9)


def hermite(points, x, start_slope=None, end_slope=None):
    """单调三次 Hermite：按相位锚点平滑插值，两端斜率与相邻片段衔接。"""
    xs = [float(p[0]) for p in points]
    ys = [float(p[1]) for p in points]
    count = len(xs)
    if count == 1:
        return ys[0]
    spans = [max(xs[i + 1] - xs[i], 1e-9) for i in range(count - 1)]
    secants = [(ys[i + 1] - ys[i]) / spans[i] for i in range(count - 1)]
    slopes = [0.0] * count
    slopes[0] = secants[0] if start_slope is None else float(start_slope)
    slopes[-1] = secants[-1] if end_slope is None else float(end_slope)
    for i in range(1, count - 1):
        if secants[i - 1] * secants[i] <= 0.0:
            slopes[i] = 0.0
        else:
            w0, w1 = 2.0 * spans[i] + spans[i - 1], spans[i] + 2.0 * spans[i - 1]
            slopes[i] = (w0 + w1) / (w0 / secants[i - 1] + w1 / secants[i])
    if slopes[0] * secants[0] <= 0.0:
        slopes[0] = 0.0
    else:
        slopes[0] = float(np.clip(slopes[0], -3.0 * abs(secants[0]), 3.0 * abs(secants[0])))
    if slopes[-1] * secants[-1] <= 0.0:
        slopes[-1] = 0.0
    else:
        slopes[-1] = float(np.clip(slopes[-1], -3.0 * abs(secants[-1]), 3.0 * abs(secants[-1])))
    if x <= xs[0]:
        return ys[0]
    for i in range(count - 1):
        if x <= xs[i + 1]:
            t = (x - xs[i]) / spans[i]
            t2, t3 = t * t, t * t * t
            return (
                (2.0 * t3 - 3.0 * t2 + 1.0) * ys[i]
                + (t3 - 2.0 * t2 + t) * spans[i] * slopes[i]
                + (-2.0 * t3 + 3.0 * t2) * ys[i + 1]
                + (t3 - t2) * spans[i] * slopes[i + 1]
            )
    return ys[-1]


def stabilize(rig, name, times, poses):
    """修正整套采样姿态的躯干、骨盆与下肢，保留采样对手臂和手势的影响。"""
    if not poses:
        return poses
    action = next((key for key in KEY if key in name), "")
    at, root = rig.at, rig.at["Root"]
    foot_world = [at["Foot" + key] for _, key, _ in SIDES]
    hip_rest = [at["Thigh" + key] - root for _, key, _ in SIDES]
    sh_rest = [at["Upper" + key] - root for _, key, _ in SIDES]
    an_rest = [at["Foot" + key] - root for _, key, _ in SIDES]
    thigh_len = [float(np.linalg.norm(at["Thigh" + key] - at["Shin" + key])) for _, key, _ in SIDES]
    shin_len = [float(np.linalg.norm(at["Shin" + key] - at["Foot" + key])) for _, key, _ in SIDES]
    arm_len = [
        (float(np.linalg.norm(at["Upper" + key] - at["Fore" + key])), float(np.linalg.norm(at["Fore" + key] - at["Hand" + key])))
        for _, key, _ in SIDES
    ]
    foot_y = float(np.mean([p[1] for p in foot_world]))
    stand = float(root[1])
    head_rel = float(at["Head"][1] - root[1]) + 0.08
    sit_root = foot_y + float(np.mean(shin_len)) - float(np.mean([h[1] for h in hip_rest])) + 0.02
    squat_root = max(foot_y + 0.22, stand - 0.42)
    ground_root = max(foot_y + 0.06, stand - 0.68)
    arm_rest = (np.array((0.05, -0.4, 0.18)), np.array((-0.05, -0.4, 0.18)))
    pole_rest = (np.array((0.07, -0.2, -0.02)), np.array((-0.07, -0.2, -0.02)))
    times = np.asarray(times, dtype=float)
    if len(times) == len(poses) and len(times) > 1:
        span = max(float(times[-1] - times[0]), 1e-9)
        frac = [float(np.clip((float(t) - times[0]) / span, 0.0, 1.0)) for t in times]
    else:
        frac = [float(f) for f in np.linspace(0.0, 1.0, len(poses))]
    running = action in ("抱书慢跑", "疾跑")
    sprint = action == "疾跑"
    cycles = 4 if sprint else 3
    stride = 0.16
    lift_max = 0.09
    drop_run = 0.10 if sprint else 0.04
    bob_amp = 0.038 if sprint else 0.018
    duty, front, back = 0.29, 0.21, -0.28
    sprint_z = sprint_lift = None
    if sprint:
        # 支撑段匀速后划；摆动段先继续后蹬，再折膝、高抬、前伸并回落到支撑起点。
        support_slope = (back - front) / duty
        sprint_z = (
            [(duty, back), (0.40, -0.52), (0.55, -0.33), (0.69, 0.04), (0.87, 0.42), (1.0, front)],
            support_slope,
            support_slope,
        )
        sprint_lift = (
            [(duty, 0.0), (0.40, 0.21), (0.55, 0.42), (0.69, 0.40), (0.87, 0.20), (1.0, 0.0)],
            0.0,
            0.0,
        )
    theta = [2.0 * np.pi * cycles * f for f in frac]
    phase = 0.0
    if running:
        swing = np.array([
            (p["j"]["wrL"][2] - p["j"]["shL"][2]) - (p["j"]["wrR"][2] - p["j"]["shR"][2]) for p in poses
        ])
        sin_t, cos_t = np.sin(theta), np.cos(theta)
        cs, cc = float(swing @ sin_t), float(swing @ cos_t)
        if np.hypot(cs, cc) / max(len(poses), 1) > 0.02:
            phase = float(np.arctan2(cc, cs))
    shelf_pick = hug_pick = 0
    if action == "书架取物":
        shelf_pick = 0 if float(np.mean([p["j"]["wrL"][1] - p["j"]["wrR"][1] for p in poses])) >= 0.0 else 1
    if action == "抱书慢跑":
        facing = []
        for tag in ("L", "R"):
            values = []
            for p in poses:
                arm = p["j"]["wr" + tag] - p["j"]["sh" + tag]
                values.append(float(arm[2]) / max(float(np.linalg.norm(arm)), 1e-6))
            facing.append(float(np.mean(values)))
        hug_pick = 0 if facing[0] >= facing[1] else 1
    head_yaw = None
    if action == "下蹲":
        # 侧脸采样不稳，限制头部左右转角并做时间平滑，去除突然转脸。
        head_yaw = [float(np.clip(p["head"][0], -0.16, 0.16)) for p in poses]
        for _ in range(2):
            if len(head_yaw) > 2:
                head_yaw = [head_yaw[0]] + [
                    0.25 * head_yaw[i - 1] + 0.5 * head_yaw[i] + 0.25 * head_yaw[i + 1]
                    for i in range(1, len(head_yaw) - 1)
                ] + [head_yaw[-1]]
    out = []
    for index, (pose, f, angle) in enumerate(zip(poses, frac, theta)):
        old = pose["j"]
        arms = [old["wrL"] - old["shL"], old["wrR"] - old["shR"]]
        poles = [old["elL"] - old["shL"], old["elR"] - old["shR"]]
        for k in range(2):
            if float(np.linalg.norm(arms[k])) < 0.03:
                arms[k] = arm_rest[k].copy()
            if float(np.linalg.norm(poles[k])) < 0.02:
                poles[k] = pole_rest[k].copy()
        rise = 0.5 * (old["shL"] + old["shR"]) - 0.5 * (old["hpL"] + old["hpR"])
        sampled = float(np.arctan2(rise[2], rise[1])) if rise[1] > 0.08 else 0.0
        sampled = float(np.clip(sampled, -0.12, 0.60))
        foot_z, widen, knee_out = 0.0, 0.0, 0.0
        shift, q, u_left, psi = 0.0, 0.0, 0.0, 0.0
        if running:
            psi = angle + phase
            if sprint:
                # 支撑占 29% 周期，腾空窗口增大；髋高在腾空中点最高、支撑中点最低。
                u_left = float((psi / (2.0 * np.pi) - 0.75) % 1.0)
                root_y = stand - drop_run + bob_amp * float(np.cos(4.0 * np.pi * (u_left - 0.40)))
                prior = 0.43
            else:
                root_y = stand - drop_run + bob_amp * float(np.cos(2.0 * psi))
                prior = 0.09
            widen = 0.01
        elif action == "下蹲":
            q = curve(((0, 0), (0.10, 0), (0.46, 1), (0.57, 1), (0.94, 0), (1, 0)), f)
            shift = -0.25 * q  # 脚底留在原地，骨盆后移替代脚向前滑。
            root_y = stand - (stand - squat_root) * q
            knee_out = 0.14 * q
            prior = 0.04 + 0.62 * q
        elif action in ("正面坐下", "侧面坐下"):
            q = curve(((0, 0), (0.14, 0), (0.34, 0.25), (0.55, 0.55), (0.76, 1), (1, 1)), f)
            root_y = stand + (sit_root - stand) * q
            foot_z, widen, knee_out = 0.90 * float(np.mean(thigh_len)) * q, 0.02 * q, 0.14 * q
            prior = 0.06 + 0.08 * q
        elif action == "从地上站起":
            q = curve(((0, 1), (0.12, 1), (0.26, 0.9), (0.50, 0.55), (0.72, 0.22), (0.88, 0), (1, 0)), f)
            root_y = stand - (stand - ground_root) * q
            foot_z, widen, knee_out = 0.90 * float(np.mean(thigh_len)) * q, 0.025 * q, 0.16 * q
            prior = 0.05 + 0.33 * q
        elif action == "桌面取物":
            env = curve(((0, 0), (0.14, 0), (0.34, 0.35), (0.55, 0.75), (0.76, 1), (0.90, 0), (1, 0)), f)
            root_y, knee_out, prior = stand - 0.014 - 0.025 * env, 0.03 * env, 0.05 + 0.28 * env
        elif action == "书架取物":
            env = curve(((0, 0), (0.14, 0), (0.34, 0.5), (0.55, 1), (0.76, 1), (0.90, 0), (1, 0)), f)
            root_y, prior = stand - 0.014 - 0.010 * env, 0.04 + 0.04 * env
        elif action == "递物":
            env = curve(((0, 0), (0.14, 0), (0.34, 0.35), (0.55, 0.75), (0.76, 1), (0.90, 0), (1, 0)), f)
            root_y, prior = stand - 0.012 - 0.012 * env, 0.04 + 0.06 * env
        else:
            root_y, prior = stand - 0.012, 0.06
        if action == "下蹲":
            pitch = float(np.clip(0.25 * sampled + 0.75 * prior, 0.0, 0.72))
        else:
            pitch = float(np.clip(0.32 * sampled + 0.68 * prior, 0.0, 0.42))
        c, s = float(np.cos(pitch)), float(np.sin(pitch))
        left = np.array((1.0, 0.0, 0.0))
        torso = np.column_stack((left, np.array((0.0, c, s)), np.cross(left, np.array((0.0, c, s)))))
        sh_new = [torso @ p for p in sh_rest]
        hp_new = [torso @ p for p in hip_rest]
        if action == "书架取物":
            target = np.array((sh_new[shelf_pick][0] * 0.78, head_rel, 0.34))
            arms[shelf_pick] = mix(arms[shelf_pick], target - sh_new[shelf_pick], 0.72 * env)
            desire = np.array((SIDES[shelf_pick][2] * 0.6, -0.85, -0.05))
            poles[shelf_pick] = mix(poles[shelf_pick], desire, 0.60 * env)
        if action == "抱书慢跑":
            side = SIDES[hug_pick][2]
            target = np.array((-side * 0.14, -0.10, 0.21))
            arms[hug_pick] = mix(arms[hug_pick], target, 0.55)
            poles[hug_pick] = mix(poles[hug_pick], np.array((side * 0.7, -0.8, 0.0)), 0.50)
        if action == "下蹲":
            # 参考姿态只通过双臂平均伸展长度轻微限制摆幅；不再混入不稳定的原始肘极点。
            span = 0.5 * (sum(arm_len[0]) + sum(arm_len[1]))
            reach = 0.5 * (float(np.linalg.norm(arms[0])) + float(np.linalg.norm(arms[1])))
            control = float(np.clip(reach / max(0.82 * span, 1e-9), 0.88, 1.04))
            weight = ease(q, 0.0, 0.12)
            for k, (_, _, side) in enumerate(SIDES):
                first, second = arm_len[k]
                # 上臂与小臂同面，随 q 从向下自然前摆；前臂比上臂早约 0.30~0.44 弧度。
                alpha = control * (0.08 + 1.08 * q)
                beta = alpha + 0.30 + 0.14 * q
                elbow = unit(np.array((side * (0.13 + 0.02 * q), -np.cos(alpha), np.sin(alpha)))) * first
                wrist = elbow + unit(np.array((side * 0.05, -np.cos(beta), np.sin(beta)))) * second
                poles[k] = elbow
                arms[k] = mix(arms[k], wrist, weight)
        if sprint:
            # 摆臂极值提前到 u≈0.90，与同侧腿前伸相位一致；后摆时手臂略外展避开大腿。
            turn = float(np.cos(2.0 * np.pi * (u_left - 0.90)))
            for k, (_, _, side) in enumerate(SIDES):
                first, second = arm_len[k]
                swing = -turn if k == 0 else turn  # 与对侧腿同向：左臂前摆时右腿在前。
                arm_back = float(np.clip(-swing, 0.0, 1.0))
                forward = max(swing, 0.0)
                alpha = 0.10 + 0.92 * swing - 0.18 * forward
                beta = alpha + 1.40 + 0.34 * swing - 0.12 * forward
                elbow = unit(np.array((side * (0.20 + 0.06 * arm_back), -np.cos(alpha), np.sin(alpha)))) * first
                wrist = elbow + unit(np.array((-side * (0.12 - 0.06 * arm_back), -np.cos(beta), np.sin(beta)))) * second
                poles[k] = mix(poles[k], elbow, 0.86)
                arms[k] = mix(arms[k], wrist, 0.82)
        if action == "抱书慢跑":
            for k, (_, _, side) in enumerate(SIDES):
                if k == hug_pick:
                    continue
                swing = side * float(np.sin(psi))
                elbow = np.array((side * 0.04, -0.22, -0.07 + 0.085 * swing))
                wrist = elbow + np.array((-side * 0.04, -0.06 + 0.7 * 0.085 * swing, 0.24 + 0.07 * 0.085 * swing))
                poles[k] = mix(poles[k], elbow, 0.75)
                arms[k] = mix(arms[k], wrist, 0.68)
                if arms[k][2] < poles[k][2] + 0.04:
                    arms[k][2] = poles[k][2] + 0.04
        hand = pose["hand"]
        if sprint:
            hand = {"L": None, "R": None}
        elif action == "下蹲":
            hand = {"L": None, "R": None}
        j = {
            "shL": sh_new[0], "shR": sh_new[1],
            "elL": sh_new[0] + poles[0], "elR": sh_new[1] + poles[1],
            "wrL": sh_new[0] + arms[0], "wrR": sh_new[1] + arms[1],
            "hpL": hp_new[0], "hpR": hp_new[1],
        }
        for k, (tag, _, side) in enumerate(SIDES):
            total = thigh_len[k] + shin_len[k]
            lift = 0.0
            if sprint:
                u = float((u_left + (0.5 if k == 1 else 0.0)) % 1.0)
                if u < duty:
                    zoff = front + (back - front) * (u / duty)
                    lift = 0.0
                else:
                    zoff = hermite(sprint_z[0], u, sprint_z[1], sprint_z[2])
                    lift = max(0.0, hermite(sprint_lift[0], u, sprint_lift[1], sprint_lift[2]))
                z = an_rest[k][2] + zoff
            elif running:
                wave = -np.sin(psi) if k == 0 else np.sin(psi)
                z = an_rest[k][2] + stride * wave
                if k == 0:
                    lift = lift_max * max(0.0, -float(np.cos(psi)))
                else:
                    lift = lift_max * max(0.0, float(np.cos(psi)))
            else:
                z = an_rest[k][2] + foot_z - shift
                if action == "下蹲":
                    # 32Hz 采样下蹲插值几乎无下俯，踝目标仅留 0.25mm 浮点余量并保持平放。
                    lift = 0.00025 * float(np.clip(q / 0.05, 0.0, 1.0))
            target = np.array((an_rest[k][0] + side * widen, foot_y - root_y + lift, z))
            delta = target - hp_new[k]
            dist = float(np.linalg.norm(delta))
            if dist > total * 0.999:
                target = hp_new[k] + delta * (total * 0.999 / dist)
            j["an" + tag] = target
            knee_side = 0.04 if running else 0.10
            j["kn" + tag] = hp_new[k] + np.array((side * (knee_side + knee_out), 0.0, 1.0))
        result = {**pose, "j": j, "hip": float(root_y), "hand": hand}
        if head_yaw is not None:
            head = np.array(pose["head"], dtype=float).copy()
            head[0] = head_yaw[index]
            result["head"] = head
        if sprint:
            # 足尖下垂从足够离地后开始，避免摆动早期脚尖扫到地面。
            result["foot_lift"] = (0.19, 0.25)
        if abs(shift) > 1e-9:
            result["shift"] = float(shift)
        out.append(result)
    return out
