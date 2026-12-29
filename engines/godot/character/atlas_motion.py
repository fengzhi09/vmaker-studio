"""从设定图的分格读出连续关节，在人物 GLB 上追加参考图里的具名动作；运行时不依赖 Blender。"""

import json

import cv2
import numpy as np
from scipy.optimize import least_squares
from scipy.spatial.transform import Rotation

ATLAS, LEGACY = "atlas126", "legacy108"
LIMIT = 2 * 1024 * 1024 - 16384  # 服务端对 GLB 内 JSON 的硬上限是 2 MiB。
UP, DOWN, FORWARD = np.array((0.0, 1.0, 0.0)), np.array((0.0, -1.0, 0.0)), np.array((0.0, 0.0, 1.0))
CORE = (
    "Root", "Spine", "Chest", "Head",
    "Upper1", "Fore1", "Hand1", "Upper-1", "Fore-1", "Hand-1",
    "Thigh1", "Shin1", "Foot1", "Thigh-1", "Shin-1", "Foot-1",
)
# MediaPipe Pose 的肩、肘、腕、髋、膝、踝，人物左侧的关节名以 L 结尾。
ORDER = (
    (11, "shL"), (12, "shR"), (13, "elL"), (14, "elR"), (15, "wrL"), (16, "wrR"),
    (23, "hpL"), (24, "hpR"), (25, "knL"), (26, "knR"), (27, "anL"), (28, "anR"),
)
SWAP = {name: name[:-1] + ("R" if name.endswith("L") else "L") for _, name in ORDER}
OTHER = {"L": "R", "R": "L"}
# 手骨的手背朝向参考，与离线建模器的垂臂和双手前伸一致。
HANG, HOLD = np.array((0.64, 0.4, 0.78)), np.array((0.15, -1.0, 0.01))
# 疾跑和下蹲中，手腕靠近髋腿时必须留出的横向净空（米）。裤腿外缘约 0.16~0.21m，
# 手掌连手指向内约 0.11m；手指顺前臂向下时，0.27m 足以避开裤腿。
CLEAR_X = 0.27
CLEAR_ACTIONS = ("疾跑", "下蹲")
# legacy108 以 1152×864 的原图为基准：横坐标 48..1133 均分 12 列，纵向只取各行的人物范围。
LEGACY_ROWS = ((74, 177), (192, 261), (277, 346), (361, 432), (446, 513), (528, 598), (610, 681), (695, 759), (773, 844))
KINDS = {  # 动作名 → (类型, 循环周期秒, 选项)；循环动作的选项是镜像合成时的髋部起伏米数。
    "抱书慢跑": ("cycle", 1.0, 0.02),
    "疾跑": ("cycle", 0.72, 0.03),
    "下蹲": ("return", None, None),
    "递物": ("return", None, "offer"),
    "书架取物": ("return", None, "shelf"),
    "桌面取物": ("return", None, "table"),
    "正面坐下": ("stay", None, None),
    "侧面坐下": ("stay", None, None),
    "从地上站起": ("rise", None, None),
}


def unit(vector):
    return vector / max(float(np.linalg.norm(vector)), 1e-9)


def ramp(value, start, end):
    return float(np.clip((value - start) / max(end - start, 1e-9), 0.0, 1.0))


def smooth(value, start, end):
    t = ramp(value, start, end)
    return t * t * (3.0 - 2.0 * t)


def quat(facing):
    return Rotation.from_matrix(facing).as_quat()


def slerp(a, b, weight):
    """两个单位四元数按权重插值，走符号上的短路径。"""
    if a @ b < 0:
        b = -b
    dot = min(float(a @ b), 1.0)
    if dot > 0.9995:
        return unit(a + (b - a) * weight)
    angle = np.arccos(dot)
    return (np.sin((1 - weight) * angle) * a + np.sin(weight * angle) * b) / np.sin(angle)


def static(node):
    """节点的静态局部矩阵。"""
    if "matrix" in node:
        return np.asarray(node["matrix"], dtype=float).reshape(4, 4).T
    matrix = np.eye(4)
    matrix[:3, :3] = Rotation.from_quat(node.get("rotation", (0, 0, 0, 1))).as_matrix() @ np.diag(node.get("scale", (1, 1, 1)))
    matrix[:3, 3] = node.get("translation", (0, 0, 0))
    return matrix


def read(doc, base, index):
    """按列主序读出 inverseBindMatrices，求逆得到每根骨骼的绑定世界矩阵。"""
    accessor = doc["accessors"][index]
    view = doc["bufferViews"][accessor["bufferView"]]
    raw = np.frombuffer(base, "<f4", accessor["count"] * 16, view.get("byteOffset", 0) + accessor.get("byteOffset", 0))
    return np.linalg.inv(raw.reshape(-1, 4, 4).transpose(0, 2, 1))


class Rig:
    """蒙皮关节的层级、绑定姿势和静态局部变换。绑定取自 inverseBindMatrices，节点上存的是模板动画的蹲姿。"""

    def __init__(self, doc, base):
        skin = doc["skins"][0]
        self.ids = list(skin["joints"])
        self.names = [doc["nodes"][node]["name"] for node in self.ids]
        missing = [name for name in CORE if name not in self.names]
        if missing or "inverseBindMatrices" not in skin:
            raise ValueError(f"人物模板缺少 {missing} 骨骼或 inverseBindMatrices。")
        self.index = {name: k for k, name in enumerate(self.names)}
        rank = {node: k for k, node in enumerate(self.ids)}
        rank.update(self.index)
        holder = {child: k for k, node in enumerate(doc["nodes"]) for child in node.get("children", [])}
        self.parent = [rank.get(holder.get(node), -1) for node in self.ids]
        depth = []
        for k in range(len(self.ids)):
            d, p = 0, self.parent[k]
            while p >= 0:
                d, p = d + 1, self.parent[p]
            depth.append(d)
        self.order = sorted(range(len(self.ids)), key=depth.__getitem__)
        self.bind = read(doc, base, skin["inverseBindMatrices"])
        self.inverse = np.linalg.inv(self.bind)
        self.at = {name: self.bind[k, :3, 3] for k, name in enumerate(self.names)}
        self.spin = {name: self.bind[k, :3, :3] for k, name in enumerate(self.names)}
        self.still = [static(doc["nodes"][node]) for node in self.ids]
        self.still_move = np.array([matrix[:3, 3] for matrix in self.still])
        self.still_turn = Rotation.from_matrix(np.array([matrix[:3, :3] for matrix in self.still])).as_quat()
        self.outer = []
        for node in self.ids:
            world, above = np.eye(4), holder.get(node)
            while above is not None:
                world = static(doc["nodes"][above]) @ world
                above = holder.get(above)
            self.outer.append(world)

        def length(a, b):
            return float(np.linalg.norm(self.at[a] - self.at[b]))

        self.torso = length("Root", "Upper1")
        self.bones = [
            (0, 2, length("Upper1", "Fore1")), (2, 4, length("Fore1", "Hand1")), (1, 3, length("Upper-1", "Fore-1")),
            (3, 5, length("Fore-1", "Hand-1")), (6, 8, length("Thigh1", "Shin1")), (8, 10, length("Shin1", "Foot1")),
            (7, 9, length("Thigh-1", "Shin-1")), (9, 11, length("Shin-1", "Foot-1")), (0, 1, length("Upper1", "Upper-1")),
            (6, 7, length("Thigh1", "Thigh-1")), (0, 6, length("Upper1", "Thigh1")), (1, 7, length("Upper-1", "Thigh-1")),
        ]
        # 袖口和垂袖骨直接挂在 Chest 下，按绑定位置归到同侧手臂；同编号的 Sleeve 与 Fall 同步运动，子骨保持绑定局部变换。
        self.sleeves, self.fixed = {}, []
        for key in ("1", "-1"):
            axis = unit(self.at["Fore" + key] - self.at["Upper" + key])
            self.sleeves[key] = [
                name for name in self.names
                if name.startswith(("Sleeve", "Fall")) and (self.at[name] - self.at["Chest"]) @ axis > 0
            ]
            for name in self.sleeves[key]:
                k = self.index[name]
                self.fixed += [
                    (child, name, self.inverse[k] @ self.bind[self.index[child]])
                    for child in self.names if self.parent[self.index[child]] == k
                ]

    def tracks(self, frames):
        """逐帧把指定骨骼的世界矩阵换成局部平移和四元数，其余关节沿用节点上的静态局部变换。"""
        count = len(frames)
        move = np.repeat(self.still_move[None], count, axis=0)
        turn = np.repeat(self.still_turn[None], count, axis=0)
        used = np.zeros(len(self.ids), bool)
        for f, worlds in enumerate(frames):
            cache = {}
            for k in self.order:
                above = cache[self.parent[k]] if self.parent[k] >= 0 else self.outer[k]
                world = worlds.get(self.names[k])
                if world is None:
                    cache[k] = above @ self.still[k]
                    continue
                local = np.linalg.solve(above, world)
                move[f, k], turn[f, k] = local[:3, 3], Rotation.from_matrix(local[:3, :3]).as_quat()
                used[k] = True
                cache[k] = world
        return move, turn, used


def grid(image, layout):
    """每格在图上的像素范围。atlas126 为 18×7 等分；legacy108 按 1152×864 原图的相对比例换算。"""
    height, width = image.shape[:2]
    if layout == ATLAS:
        return lambda row, col: (round(col * width / 18), round(row * height / 7), round((col + 1) * width / 18), round((row + 1) * height / 7))
    first, step = 48 / 1152, (1133 - 48) / 12 / 1152
    return lambda row, col: (
        round((first + col * step) * width), round(LEGACY_ROWS[row][0] * height / 864),
        round((first + (col + 1) * step) * width), round(LEGACY_ROWS[row][1] * height / 864),
    )


def plan(layout):
    """各动作用到的格：(行, 列, 视角提示)。提示为空时由图中的肩宽和朝向自行判断。"""

    def run(row, column, count=3, *hints):
        return [(row, column + k, hints[k % len(hints)] if hints else None) for k in range(count)]

    views = ("front", "side", "back")
    idle, jog = run(0, 0, 3, *views), run(0, 9)
    if layout == ATLAS:
        return {
            "idle": idle, "抱书慢跑": jog, "疾跑": run(0, 12, 6),
            "下蹲": run(1, 0, 3, "oblique"), "递物": run(1, 3), "书架取物": run(1, 6, 3, "side"),
            "桌面取物": run(1, 9, 3, "slant"), "正面坐下": run(1, 12, 3, "front"), "侧面坐下": run(1, 15, 3, "side"),
            "从地上站起": [run(2, 3 * k, 3, *views) for k in range(6)],
        }
    return {
        "idle": idle, "抱书慢跑": jog, "疾跑": run(1, 0, 6), "下蹲": run(1, 6, 3, "oblique"), "递物": run(1, 9),
        "书架取物": run(2, 0, 3, "side"), "桌面取物": run(2, 3, 3, "slant"), "正面坐下": run(2, 6, 3, "front"), "侧面坐下": run(2, 9, 3, "side"),
        "从地上站起": [run(3, 3 * k, 3, *views) for k in range(4)] + [run(4, 3 * k, 3, *views) for k in range(2)],
    }


def detect(image, rect, cells):
    """每格单独裁剪、放大到约 420px 后交给 MediaPipe Pose，返回归一化的 33 个关键点。"""
    import mediapipe as mp  # 延迟导入：只有带设定图的建模才用到。

    cv2.setNumThreads(1)
    found = {}
    with mp.solutions.pose.Pose(static_image_mode=True, model_complexity=1, min_detection_confidence=0.22) as pose:
        for cell in cells:
            x0, y0, x1, y1 = rect(*cell)
            crop = image[y0:y1, x0:x1]
            if not crop.size:
                continue
            zoom = 420 / max(crop.shape[:2])
            crop = cv2.resize(crop, None, fx=zoom, fy=zoom, interpolation=cv2.INTER_CUBIC if zoom > 1 else cv2.INTER_AREA)
            result = pose.process(cv2.cvtColor(crop, cv2.COLOR_BGR2RGB))
            marks = getattr(result, "pose_landmarks", None)
            found[cell] = np.array([[p.x, p.y, p.z, p.visibility] for p in marks.landmark]) if marks else None
    return found


def pixels(marks, box):
    """归一化关键点换回整图上的像素坐标，横纵同单位。"""
    px = marks.copy()
    px[:, 0] = box[0] + marks[:, 0] * (box[2] - box[0])
    px[:, 1] = box[1] + marks[:, 1] * (box[3] - box[1])
    return px


def facing(px):
    """人物的面向，图像向右为正：鼻尖、膝盖和脚尖都指向面向。"""
    vis = px[:, 3]
    torso = max(float(np.linalg.norm(px[[11, 12], :2].mean(axis=0) - px[[23, 24], :2].mean(axis=0))), 1e-6)
    value = 3.0 * (px[0, 0] - px[7:9, 0].mean()) / torso if vis[[0, 7, 8]].min() > 0.3 else 0.0
    for knee, hip, ankle in ((25, 23, 27), (26, 24, 28)):
        if vis[[knee, hip, ankle]].min() > 0.3:
            value += (px[knee, 0] - (px[hip, 0] + px[ankle, 0]) * 0.5) / torso
    for toe, heel in ((31, 29), (32, 30)):
        if vis[[toe, heel]].min() > 0.3:
            value += (px[toe, 0] - px[heel, 0]) / torso
    return 1.0 if abs(value) < 0.03 else float(np.sign(value))


def yaw(px, hint, scale, wide):
    """视角偏航角，人物面向图像右方为正。协议标明的视角直接采用，侧面和斜向的左右由图中朝向决定。"""
    turn = facing(px)
    if hint:
        return turn * {"front": 0.0, "oblique": np.pi / 6, "slant": np.pi / 4, "side": np.pi / 2, "back": np.pi}[hint]
    vis = px[:, 3]
    if vis[[2, 5]].mean() < 0.35 and vis[[2, 5]].mean() < vis[[7, 8]].mean() - 0.1:
        return np.pi
    # 未标注的格按肩宽判断正面、斜向或侧面；wide 是首行站立格量出的正面肩宽。
    width = float(np.linalg.norm(px[11, :2] - px[12, :2])) * scale
    return turn * np.arccos(np.clip((width - 0.35 * wide) / (0.65 * wide), 0.0, 1.0))


def view(marks, box, hint, scale, span, wide):
    """一格可用时返回以髋部中点为原点的米制关键点、视角和可见度。"""
    if marks is None or box[2] <= box[0] or box[3] <= box[1]:
        return None
    vis = marks[:, 3]
    if vis[[11, 12, 23, 24]].mean() < 0.4 or not (vis[[23, 24]] > 0.25).any():
        return None
    px = pixels(marks, box)
    if scale is None:  # 首行站立格读不出时，退回本格的肩到踝距离
        if not (vis[[11, 12, 27, 28]] > 0.5).all():
            return None
        distance = float(np.linalg.norm(px[[11, 12], :2].mean(axis=0) - px[[27, 28], :2].mean(axis=0)))
        if distance < 5:
            return None
        scale = span / distance
    center = px[23:25][vis[[23, 24]] > 0.25].mean(axis=0)
    return {
        "theta": yaw(px, hint, scale, wide), "px": px, "rate": scale, "vis": vis,
        "u": (px[:, 0] - center[0]) * scale, "y": (center[1] - px[:, 1]) * scale,
    }


def sheet_scale(found, rect, idle, span):
    """设定图各格同比例，用首行站立人物的肩到踝距离换算米/像素。"""
    for cell in idle:
        marks = found.get(cell[:2])
        if marks is not None and (marks[[11, 12, 27, 28], 3] > 0.5).all():
            px = pixels(marks, rect(*cell[:2]))
            distance = float(np.linalg.norm(px[[11, 12], :2].mean(axis=0) - px[[27, 28], :2].mean(axis=0)))
            if distance > 5:
                return span / distance
    return None


def lift(views, rig, priors=()):
    """把同一姿态的一个或多个视角抬成人体空间的三维关节（+X 人物左，+Y 向上，+Z 向前）。
    视线方向的深度看不到，由骨长、左右对称、膝肘单向弯曲和伸手先验补齐。"""
    picks = [mark for mark, _ in ORDER]
    seen = [(v["theta"], v["u"][picks], v["y"][picks], v["vis"][picks]) for v in views]
    trig = [(np.cos(theta), np.sin(theta)) for theta, *_ in seen]

    def residual(flat):
        points = flat.reshape(-1, 3)
        rows = []
        for (_, source, height, vis), (cos, sin) in zip(seen, trig):
            weight = 30.0 * vis
            rows += [weight * (points[:, 0] * cos + points[:, 2] * sin - source), weight * (points[:, 1] - height)]
        rows += [np.array([8.0 * (np.linalg.norm(points[a] - points[b]) - size)]) for a, b, size in rig.bones]
        rows.append(np.array([8.0 * (np.linalg.norm((points[0] + points[1] - points[6] - points[7]) * 0.5) - rig.torso)]))
        rows.append(6.0 * np.r_[points[[0, 6], 0] + points[[1, 7], 0], points[0, 2] - points[1, 2], points[6, 2] - points[7, 2]])
        # 膝盖只向前弯，肘部只向后弯。
        for joint, start, end, sign in ((8, 6, 10, -1.0), (9, 7, 11, -1.0), (2, 0, 4, 1.0), (3, 1, 5, 1.0)):
            rows.append(np.array([3.0 * max(0.0, sign * (points[joint] - (points[start] + points[end]) * 0.5)[2])]))
        left, right = points[[0, 2, 4, 6, 8, 10], 0], points[[1, 3, 5, 7, 9, 11], 0]
        # 人物左侧关节在 +X、右侧在 -X。
        rows += [
            3.0 * np.maximum(0.03 - left, 0.0), 3.0 * np.maximum(right + 0.03, 0.0),
            2.0 * (left[4:] - 0.8 * left[3]), 2.0 * (right[4:] - 0.8 * right[3]),
            2.0 * (left[1] - left[0] - 0.04), 2.0 * (right[1] - right[0] + 0.04),
            1.0 * (left[2] - left[0]), 1.0 * (right[2] - right[0]), 1.5 * points[:, 2],
        ]
        for start, end, gap in priors:
            rows.append(np.array([4.0 * max(0.0, points[start, 2] + gap - points[end, 2])]))
        return np.concatenate([np.ravel(row) for row in rows])

    cos, sin = trig[0]
    start = np.column_stack((seen[0][1] * cos, seen[0][2], seen[0][1] * sin))
    solved = least_squares(residual, start.ravel(), method="lm", max_nfev=600)
    return solved.x.reshape(-1, 3) if np.isfinite(solved.x).all() else start


def pointing(views, tips, root, low, high):
    """从几个视角里取投影最长、也就是没被透视压短的手或脚的指向；单位是米。"""
    best = None
    for view in views:
        px, vis = view["px"], view["vis"]
        if vis[root] > 0.3 and (vis[list(tips)] > 0.3).any():
            delta = (px[list(tips)][vis[list(tips)] > 0.3].mean(axis=0) - px[root])[:2] * view["rate"]
            length = float(np.linalg.norm(delta))
            if low <= length <= high and (best is None or length > float(np.linalg.norm(best))):
                best = np.array((delta[0] * np.cos(view["theta"]), -delta[1], delta[0] * np.sin(view["theta"])))
    return best


def head_angle(views):
    """头部相对躯干的转向和俯仰：由鼻尖相对双耳的偏移估计，优先取最接近侧面的视角。"""
    best = None
    for view in views:
        px, vis = view["px"], view["vis"]
        if vis[[0, 7, 8]].min() < 0.3:
            continue
        across = abs(px[7, 0] - px[8, 0])
        away = px[0, 0] - (px[7, 0] + px[8, 0]) * 0.5
        turn = np.arctan2(1.67 * away, across) - view["theta"]
        tilt = np.arctan2(px[0, 1] - (px[7, 1] + px[8, 1]) * 0.5, abs(away) + 0.3 * across)
        score = abs(np.sin(view["theta"]))
        if best is None or score > best[0]:
            best = (score, 0.7 * float(np.clip((turn + np.pi) % (2 * np.pi) - np.pi, -1.2, 1.2)), 0.7 * float(np.clip(tilt, -0.7, 0.7)))
    return np.array(best[1:]) if best else np.zeros(2)


def posture(views, rig, priors=()):
    """抬成人体空间的一个姿势：髋部中点为原点，另记髋部离地高度、头部转向和手脚指向。"""
    points = lift(views, rig, priors)
    shift = (points[6] + points[7]) * 0.5
    floor = min(float(v["y"][27:33][v["vis"][27:33] > 0.25].min() if (v["vis"][27:33] > 0.25).any() else v["y"][v["vis"] > 0.25].min()) for v in views) - shift[1]
    return {
        "j": {name: points[k] - shift for k, (_, name) in enumerate(ORDER)},
        "hip": float(np.clip(-floor, 0.1, 0.95)), "head": head_angle(views),
        "hand": {tag: pointing(views, tips, root, 0.025, 0.4) for tag, tips, root in (("L", (17, 18, 19), 15), ("R", (20, 21, 22), 16))},
        "toe": {tag: pointing(views, (tip,), root, 0.06, 0.3) for tag, tip, root in (("L", 31, 27), ("R", 32, 28))},
    }


def reaching(view, option):
    """取物时伸出的一侧手向身前送。递物和桌面取物取投影最短的手臂，书架取物取抬得更高的手。"""
    if option is None:
        return ()
    px, vis = view["px"], view["vis"]
    arms = [(shoulder, wrist) for shoulder, wrist in ((11, 15), (12, 16)) if vis[[shoulder, wrist]].min() > 0.3]
    if not arms:
        return ()
    if option == "shelf":
        chosen = [min(arms, key=lambda arm: px[arm[1], 1])]
    else:
        shortest = min(float(np.linalg.norm(px[w, :2] - px[s, :2])) for s, w in arms)
        chosen = [arm for arm in arms if float(np.linalg.norm(px[arm[1], :2] - px[arm[0], :2])) < 1.3 * shortest]
    return [((0 if s == 11 else 1), (4 if w == 15 else 5), 0.15 if option == "offer" else 0.1) for s, w in chosen]


def rest_pose(rig):
    """首行站立格读不出时的站姿：按绑定位置垂臂、双脚与髋同宽。"""
    at, drop = rig.at, rig.at["Root"]
    pose = {"j": {}, "hip": float(drop[1]), "head": np.zeros(2), "hand": {"L": None, "R": None}, "toe": {"L": None, "R": None}}
    for side, key, tag in ((1, "1", "L"), (-1, "-1", "R")):
        shoulder, hip = at["Upper" + key] - drop, at["Thigh" + key] - drop
        long = float(np.linalg.norm(at["Shin" + key] - at["Foot" + key]))
        pose["j"].update({
            "sh" + tag: shoulder, "el" + tag: shoulder + (side * 0.07, -0.2, -0.02), "wr" + tag: shoulder + (side * 0.045, -0.4, 0.18),
            "hp" + tag: hip, "kn" + tag: hip + (side * 0.004, -long, 0.01), "an" + tag: hip + (side * 0.008, -2 * long, 0.0),
        })
    return pose


def mirror(pose):
    """左右互换得到另一侧触地的姿态，用于只有单侧参考的循环动作。"""
    flip = np.array((-1.0, 1.0, 1.0))

    def swap(field):
        return {tag: None if pose[field][OTHER[tag]] is None else pose[field][OTHER[tag]] * flip for tag in "LR"}

    return {"j": {SWAP[name]: value * flip for name, value in pose["j"].items()}, "hip": pose["hip"], "head": pose["head"] * flip[:2], "hand": swap("hand"), "toe": swap("toe")}


def blend(poses, weights):
    """按权重合成姿态，用于关键姿态之间的矢量插值和 Catmull-Rom 插值。"""
    def merge(field):
        return {
            tag: None if any(p[field][tag] is None for p in poses) else unit(sum(w * p[field][tag] for p, w in zip(poses, weights)))
            for tag in poses[0][field]
        }

    return {
        "j": {name: sum(w * p["j"][name] for p, w in zip(poses, weights)) for name in poses[0]["j"]},
        "hip": float(sum(w * p["hip"] for p, w in zip(poses, weights))), "head": sum(w * p["head"] for p, w in zip(poses, weights)),
        "hand": merge("hand"), "toe": merge("toe"),
    }


def staged(phases, rest, kind):
    """非循环动作的关键姿态：下蹲、递物等从站立出发再回到站立，坐姿停在坐定，起身从坐地开始回到站立。"""
    if kind == "rise":
        last = max(len(phases) - 1, 1)
        moment = [0.26 + 0.56 * k / last for k in range(1, len(phases))]
        return [(0.0, phases[0]), (0.12, phases[0])] + list(zip(moment, phases[1:])) + [(0.9, rest), (1.0, rest)]
    moment = [0.55] if len(phases) == 1 else [0.34 + 0.42 * k / (len(phases) - 1) for k in range(len(phases))]
    tail = [(1.0, phases[-1])] if kind == "stay" else [(0.9, rest), (1.0, rest)]
    return [(0.0, rest), (0.14, rest)] + list(zip(moment, phases)) + tail


def sample(keys, shares):
    """关键姿态之间用平滑缓动过渡，按等间隔的关键帧取样。"""
    out = []
    for share in shares:
        k = min(max(i for i in range(len(keys) - 1) if keys[i][0] <= share), len(keys) - 2)
        part = float(np.clip((share - keys[k][0]) / max(keys[k + 1][0] - keys[k][0], 1e-9), 0.0, 1.0))
        ease = part * part * (3 - 2 * part)
        out.append(blend([keys[k][1], keys[k + 1][1]], [1 - ease, ease]))
    return out


def loop(phases, times, cycles, bob):
    """循环动作在 times 内重复 cycles 个完整周期：相位多时用 Catmull-Rom 保持速度连续，两个相位用缓动摆动并叠加髋部起伏。"""
    count = len(phases)
    span = max(float(times[-1] - times[0]), 1e-9) if len(times) > 1 else 1.0
    start = float(times[0]) if len(times) else 0.0
    out = []
    for at in times:
        fraction = (float(at) - start) / span
        step = fraction * cycles * count
        whole = int(np.floor(step + 1e-9))
        part = step - whole
        if count >= 3:
            near = [(whole + k - 1) % count for k in range(4)]
            weights = [-0.5 * part + part**2 - 0.5 * part**3, 1 - 2.5 * part**2 + 1.5 * part**3, 0.5 * part + 2 * part**2 - 1.5 * part**3, -0.5 * part**2 + 0.5 * part**3]
            pose = blend([phases[k] for k in near], weights)
        else:
            ease = part * part * (3 - 2 * part)
            pose = blend([phases[whole % count], phases[(whole + 1) % count]], [1 - ease, ease])
        pose["hip"] += bob * float(np.cos(4 * np.pi * cycles * fraction))
        out.append(pose)
    return out


def reach(origin, target, pole, first, second):
    """两段肢体朝目标伸展：够不到时沿方向收回末端，两段骨长保持不变。"""
    distance = float(np.linalg.norm(target))
    axis = target / max(distance, 1e-9)
    span = min(max(distance, abs(first - second) + 1e-4), first + second - 1e-4)
    along = (first**2 - second**2 + span**2) / (2 * span)
    side = pole - axis * (pole @ axis)
    if float(np.linalg.norm(side)) < 1e-6:
        side = FORWARD - axis * axis[2]
    return origin + axis * along + unit(side) * np.sqrt(max(first**2 - along**2, 0.0)), origin + axis * span


def arm_frame(direction, side, up=(0.0, 1.0, 0.26)):
    """与离线建模器 armAim 相同的手臂朝向：绑定 +X 沿手臂，+Y 尽量朝上。"""
    x = unit(direction) * side
    up = np.asarray(up, dtype=float)
    up = up - direction * (up @ direction)
    if float(np.linalg.norm(up)) < 1e-3:
        base = (1.0, 0.0, 0.0) if abs(float(direction[0])) < 0.8 else (0.0, 0.0, 1.0)
        up = np.cross(direction, base)
        if float(np.linalg.norm(up)) < 1e-6:
            up = np.cross(direction, UP)
    z = unit(np.cross(x, up))
    return np.column_stack((x, np.cross(z, x), z))


def hand_aim(direction, palm, side):
    """按手指方向和掌心朝向构造手骨坐标架，避免 up 与手臂方向共线时翻转。
    与 atlas_hands 相同：Hand 本地 +Y 指手指方向，-Z 指掌心，+X 为拇指侧。"""
    y = unit(direction)
    p = np.asarray(palm, dtype=float)
    p = p - y * (p @ y)
    if float(np.linalg.norm(p)) < 1e-4:
        p = DOWN - y * (DOWN @ y)
        if float(np.linalg.norm(p)) < 1e-4:
            p = np.cross(y, (1.0, 0.0, 0.0)) if abs(float(y[0])) < 0.8 else np.cross(y, FORWARD)
    return arm_frame(y, side, -unit(p))


def leg_frame(direction, sprint=False):
    """与离线建模器 legAim 相同的腿骨朝向：绑定 +Y 指回髋部，膝盖朝向前方的分量。
    疾跑时改用矢状面左右轴投影，避免腿骨接近正前方向时坐标架翻转。"""
    y = -unit(direction)
    if sprint:
        x = np.array((1.0, 0.0, 0.0)) - y * y[0]
        if float(np.linalg.norm(x)) >= 1e-3:
            x = unit(x)
            return np.column_stack((x, y, np.cross(x, y)))
    x = np.cross(y, FORWARD)
    if float(np.linalg.norm(x)) < 1e-3:
        x = np.cross(y, UP)
    x = unit(x)
    return np.column_stack((x, y, np.cross(x, y)))


def foot_frame(ahead, height, toe, tilt=(0.1, 0.16)):
    """脚掌：踝骨贴地时放平，抬起时脚尖下垂；参考图里脚尖清楚时偏向参考方向。
    按鞋格保守外包限制下倾角，踝高不足时鞋尖不穿到地面以下。"""
    horizontal = np.asarray(ahead, dtype=float) * (1, 0, 1)
    flat = unit(horizontal) if float(np.linalg.norm(horizontal)) > 0.2 else FORWARD
    lift = ramp(height, tilt[0], tilt[1])
    direction = unit(flat * (1 - lift) + (flat * 0.6 + DOWN * 0.8) * lift)
    if toe is not None and lift > 0.0:
        toe_dir = np.asarray(toe, dtype=float)
        if float(np.linalg.norm(toe_dir)) > 1e-3:
            weight = 0.20 * lift
            blended = direction * (1.0 - weight) + unit(toe_dir) * weight
            if float(np.linalg.norm(blended)) > 1e-3:
                direction = unit(blended)
    # 鞋网格前伸约 0.178m、鞋底低于踝骨约 0.077m；取保守值加 3mm 余量，随踝高限角。
    reach, drop, margin = 0.18, 0.078, 0.003
    room, span = float(height) - margin, float(np.hypot(reach, drop))
    if room <= drop:
        limit = 0.0
    elif room >= span:
        limit = np.pi / 2
    else:
        limit = float(np.arcsin(room / span) - np.arctan2(drop, reach))
    pitch = float(np.arctan2(-direction[1], np.hypot(direction[0], direction[2])))
    if pitch > limit:
        heading = direction * (1.0, 0.0, 1.0)
        heading = unit(heading) if float(np.linalg.norm(heading)) > 0.2 else flat
        direction = unit(heading * np.cos(limit) + DOWN * np.sin(limit))
    upright = UP - direction * direction[1]
    if float(np.linalg.norm(upright)) < 0.2:
        upright = np.cross(direction, (1.0, 0.0, 0.0))
    upright = unit(upright)
    return np.column_stack((np.cross(upright, direction), upright, direction))


def head_turn(torso, angles):
    """头随躯干转向，但比躯干更接近水平，弯腰时不至于脸朝地面。"""
    face = torso @ Rotation.from_euler("Y", angles[0]).as_matrix() @ Rotation.from_euler("X", angles[1]).as_matrix()
    flat = face[:, 2] * (1, 0, 1)
    if float(np.linalg.norm(flat)) < 0.2:
        flat = torso[:, 2] * (1, 0, 1)
    flat = unit(flat) if float(np.linalg.norm(flat)) > 0.2 else FORWARD
    level = np.column_stack((np.cross(UP, flat), UP, flat))
    return Rotation.from_quat(slerp(quat(face), quat(level), 0.5)).as_matrix()


def matrices(rig, pose, clear=False, sprint=False, crouch=False):
    """一个姿态下各骨骼的世界矩阵：关节放到目标点，朝向沿用离线建模器的约定，骨长由两段式反向运动学保持。"""
    joints, worlds, at = pose["j"], {}, rig.at

    def put(name, position, facing):
        world = np.eye(4)
        world[:3, :3], world[:3, 3] = facing @ rig.spin[name], position
        worlds[name] = world

    def follow(name, point):
        return (worlds[name] @ rig.inverse[rig.index[name]] @ np.r_[point, 1.0])[:3]

    def length(a, b):
        return float(np.linalg.norm(at[a] - at[b]))

    def limb(origin, target, pole, first, second):
        joint, end = reach(origin, target, pole, first, second)
        return joint, end, unit(joint - origin), unit(end - joint)

    hips = (joints["hpL"] + joints["hpR"]) * 0.5
    rise = (joints["shL"] + joints["shR"]) * 0.5 - hips
    up = unit(rise) if float(np.linalg.norm(rise)) > 0.1 else UP
    across = (joints["shL"] - joints["shR"]) + (joints["hpL"] - joints["hpR"])
    across = across - up * (across @ up)
    left = unit(np.cross(up, FORWARD)) if float(np.linalg.norm(across)) < 1e-3 else unit(across)
    torso = np.column_stack((left, up, np.cross(left, up)))
    put("Root", np.array((0.0, pose["hip"], float(pose.get("shift", 0.0)))), torso)
    for name in ("Spine", "Chest"):
        put(name, follow("Root", at[name]), torso)
    put("Head", follow("Chest", at["Head"]), head_turn(torso, pose["head"]))
    hip_center = (follow("Root", at["Thigh1"]) + follow("Root", at["Thigh-1"])) * 0.5
    for side, key, tag in ((1, "1", "L"), (-1, "-1", "R")):
        sh, el, wr, hp, kn, an = (joints[name + tag] for name in ("sh", "el", "wr", "hp", "kn", "an"))
        upper, fore, hand = "Upper" + key, "Fore" + key, "Hand" + key
        shoulder = follow("Chest", at[upper])
        arm, pole = wr - sh, el - sh
        near = 0.0
        if clear:
            target = shoulder + arm
            dy = float(target[1] - hip_center[1])
            dz = float(target[2] - hip_center[2])
            # 只在髋腿附近生效：高抬手和远离髋部前后方的前伸保持原姿态。
            near = (
                (1.0 - smooth(dy, 0.16, 0.30))
                * smooth(dy, -0.85, -0.70)
                * smooth(dz, -0.42, -0.28)
                * (1.0 - smooth(dz, 0.36, 0.52))
            )
            if near > 1e-6:
                shortfall = CLEAR_X - side * float(target[0] - hip_center[0])
                push = 0.5 * (shortfall + np.sqrt(shortfall * shortfall + 4e-4))
                arm = arm + np.array((side * push * near, 0.0, 0.0))
                pole = pole + np.array((side * 0.05 * near, 0.0, 0.0))
        elbow, wrist, upper_dir, fore_dir = limb(shoulder, arm, pole, length(upper, fore), length(fore, hand))
        top, lower = arm_frame(upper_dir, side), arm_frame(fore_dir, side)
        put(upper, shoulder, top)
        put(fore, elbow, lower)
        hand_point = pose["hand"][tag]
        direction = fore_dir if hand_point is None else unit(fore_dir + hand_point)
        if near > 1e-6:
            # 贴髋时手指顺前臂自然向下，去掉朝身体内侧的横向分量，避免指尖扎向裤腿。
            direction = unit(direction * (1.0 - 0.5 * near) + fore_dir * (0.5 * near))
            direction = direction + DOWN * (0.12 * near)
            direction = direction + np.array((side * max(0.0, -side * direction[0]) * near, 0.0, 0.0))
            direction = unit(direction)
        forward = direction[2] ** 2
        if sprint:
            # 摆臂时腕随前臂，掌心朝身体内侧；拇指方向由实际手骨绑定决定。
            hand_frame = hand_aim(direction, np.array((-side, 0.0, 0.0)), side)
        elif crouch:
            # 垂手沿用原朝向，前伸时平滑过渡到掌心向下略内斜，避免 HOLD 掌心朝上。
            hang_up = unit(HANG * (1 - forward) + HOLD * forward) * (side, 1, 1)
            reach_weight = smooth(direction[2], 0.45, 0.90)
            palm = unit(-hang_up * (1.0 - reach_weight) + np.array((-side * 0.25, -1.0, 0.0)) * reach_weight)
            hand_frame = hand_aim(direction, palm, side)
        else:
            hand_frame = arm_frame(direction, side, unit(HANG * (1 - forward) + HOLD * forward) * (side, 1, 1))
        put(hand, wrist, hand_frame)
        if "Wrist" + key in rig.index:
            put("Wrist" + key, wrist, hand_frame)
        # 袖骨与 Fall 垂袖按实际袖骨里程加权：从肩缝内侧短过渡到上臂，肘部在骨长 ±0.07m 内融合前臂。
        axis, upper_length = unit(at[fore] - at[upper]), length(upper, fore)
        width = abs(float((at[upper] - at["Chest"]) @ axis))
        for name in rig.sleeves[key]:
            along = float((at[name] - at[upper]) @ axis)
            weight = ramp(along, -0.235 * width, 0.25 * width)
            mix = ramp(along, upper_length - 0.07, upper_length + 0.07)
            position = (1 - weight) * follow("Chest", at[name]) + weight * ((1 - mix) * follow(upper, at[name]) + mix * follow(fore, at[name]))
            put(name, position, Rotation.from_quat(slerp(quat(torso), slerp(quat(top), quat(lower), mix), weight)).as_matrix())
        thigh, shin, foot = "Thigh" + key, "Shin" + key, "Foot" + key
        hip = follow("Root", at[thigh])
        knee, ankle, thigh_dir, shin_dir = limb(hip, an - hp, kn - hp, length(thigh, shin), length(shin, foot))
        put(thigh, hip, leg_frame(thigh_dir, sprint))
        put(shin, knee, leg_frame(shin_dir, sprint))
        put(foot, ankle, foot_frame(torso[:, 2], ankle[1], pose["toe"][tag], pose.get("foot_lift", (0.1, 0.16))))
    for name, sleeve, local in rig.fixed:
        worlds[name] = worlds[sleeve] @ local
    return worlds


def store(doc, pack, values, kind, bounds=False):
    """把一份关键帧数据追加到 BIN 末尾并登记访问器。"""
    data = np.ascontiguousarray(values, dtype="<f4").tobytes()
    doc["bufferViews"].append({"buffer": 0, "byteOffset": pack.add(data), "byteLength": len(data)})
    accessor = {"bufferView": len(doc["bufferViews"]) - 1, "componentType": 5126, "count": len(values), "type": kind}
    if bounds:
        accessor.update(min=[float(values[0])], max=[float(values[-1])])
    doc["accessors"].append(accessor)
    return len(doc["accessors"]) - 1


def finger_pose(name, pose, side):
    """疾跑与下蹲的放松手指弯曲：返回语义顺序食指到小指的弯曲量和拇指量。"""
    tag = "L" if side > 0 else "R"
    reach = float(pose["j"]["wr" + tag][2] - pose["j"]["sh" + tag][2])
    if name.startswith("疾跑"):
        phase = float(np.tanh((reach - 0.12) / 0.20))
        curls = [float(np.clip(c + 0.045 * phase, 0.05, 0.90)) for c in (0.73, 0.77, 0.79, 0.80)]
        thumb = float(np.clip(0.40 + 0.04 * phase, 0.10, 0.80))
    else:
        weight = smooth(reach, 0.16, 0.40)
        base, open_hand = (0.23, 0.26, 0.30, 0.34), (0.11, 0.14, 0.17, 0.20)
        curls = [float(a + (b - a) * weight) for a, b in zip(base, open_hand)]
        thumb = float(0.28 + (0.18 - 0.28) * weight)
    return curls, thumb


def apply_fingers(rig, name, poses, turn, used):
    """复用 atlas_hands._solve_fingers 的本地旋转逻辑与弯曲常量，写入手指骨骼的四元数通道。"""
    from atlas_hands import CURL_DIGIT, _qaxis, _qmul, _solve_fingers

    class Fingers:
        def __init__(self):
            self.default_q = {k: rig.still_turn[k] for k, bone in enumerate(rig.names)
                              if bone.startswith(("Digit", "Tip", "Thumb"))}

        def find(self, bone):
            return rig.index.get(bone)

    fingers = Fingers()
    # 四指根部绕掌面局部 Z 轻微收拢：小指与食指朝掌面中线靠拢，再叠加原本的弯曲。
    adduct = [float(np.radians(deg)) for deg in (-4.0, -1.0, 1.0, 4.0)]
    for f, pose in enumerate(poses):
        solved = {}
        for side in (1, -1):
            curls, thumb = finger_pose(name, pose, side)
            _solve_fingers(fingers, side, curls, thumb, solved)
            tag = "1" if side > 0 else "-1"
            for i, angle in enumerate(adduct):
                node = fingers.find(f"Digit{tag}_{i}")
                if node is None:
                    continue
                curl = float(np.clip(curls[3 - i], -0.2, 1.0))
                local = _qmul(_qaxis((0.0, 0.0, 1.0), angle),
                              _qaxis((1.0, 0.0, 0.0), -CURL_DIGIT * curl))
                solved[(node, "rotation")] = _qmul(fingers.default_q[node], local)
        for (node, path), value in solved.items():
            if path == "rotation":
                turn[f, node] = value
                used[node] = True


def append(doc, pack, rig, name, times, poses, extra, cache):
    """把一个动作写成共用时间轴的平移和旋转通道，只输出相对静态姿势有变化的关节。"""
    from atlas_constraints import stabilize
    poses = stabilize(rig, name, times, poses)
    clear = name.startswith(CLEAR_ACTIONS)
    sprint = name.startswith("疾跑")
    crouch = name.startswith("下蹲")
    move, turn, used = rig.tracks([matrices(rig, pose, clear, sprint, crouch) for pose in poses])
    if sprint or crouch:
        apply_fingers(rig, name, poses, turn, used)
    key = times.tobytes()
    if key not in cache:
        cache[key] = store(doc, pack, times, "SCALAR", True)
    channels, samplers = [], []
    for k in np.flatnonzero(used):
        for path, values in (("translation", move[:, k]), ("rotation", turn[:, k])):
            if path == "rotation":
                for f in range(1, len(values)):
                    if values[f] @ values[f - 1] < 0:
                        values[f] = -values[f]
                if np.all(np.abs(values @ rig.still_turn[k]) > 0.99999):
                    continue
            elif np.abs(values - rig.still_move[k]).max() < 1e-4:
                continue
            samplers.append({"input": cache[key], "output": store(doc, pack, values, "VEC3" if path == "translation" else "VEC4")})
            channels.append({"sampler": len(samplers) - 1, "target": {"node": rig.ids[k], "path": path}})
    doc["animations"].append({"name": name, "extras": extra, "channels": channels, "samplers": samplers})


def add_actions(doc, base, pack, sheet, layout):
    """在原有 Character 动画之后追加设定图分格里的动作。读不出关节的格明确跳过，不用同一套结果顶替。"""
    rig = Rig(doc, base)
    image = cv2.imread(str(sheet))
    if image is None:
        raise OSError(f"读不出设定图 {sheet}。")
    groups, rect = plan(layout), grid(image, layout)
    cells = []
    for group in groups.values():
        stack = list(group)
        while stack:
            item = stack.pop()
            if isinstance(item, tuple):
                cells.append(item)
            else:
                stack.extend(item)
    found = detect(image, rect, sorted({cell[:2] for cell in cells}))
    span = float(rig.at["Upper1"][1] - rig.at["Foot1"][1])
    scale = sheet_scale(found, rect, groups["idle"], span)
    front = found.get((0, 0))
    wide = float(np.linalg.norm(pixels(front, rect(0, 0))[11, :2] - pixels(front, rect(0, 0))[12, :2])) * scale if front is not None and scale else float(np.linalg.norm(rig.at["Upper1"] - rig.at["Upper-1"]))

    def usable(cell):
        return view(found.get(cell[:2]), rect(*cell[:2]), cell[2], scale, span, wide)

    idle = [v for v in map(usable, groups["idle"]) if v]
    rest = posture(idle, rig) if idle else rest_pose(rig)
    doc.setdefault("animations", [])
    cache, done, skipped, columns = {}, [], [], 18 if layout == ATLAS else 12
    for name, (kind, period, option) in KINDS.items():
        label = f"{name}（参考）"
        marks = (len(doc["bufferViews"]), len(doc["accessors"]))
        picked = [[(cell, usable(cell)) for cell in group] for group in groups[name]] if kind == "rise" else [[(cell, usable(cell)) for cell in groups[name]]]
        seen = [[v for _, v in group if v] for group in picked]
        used = [cell for group in picked for cell, v in group if v]
        mode = "phases"
        if kind == "rise":
            stages = [posture(group, rig) for group in seen if group]
            if len(stages) < 2:
                skipped.append(label)
                continue
            times, poses, mode = np.linspace(0.0, 3.0, 25), sample(staged(stages, rest, kind), np.linspace(0.0, 1.0, 25)), "stages"
        else:
            views = seen[0]
            if not views:
                skipped.append(label)
                continue
            if kind == "cycle":
                singles = [posture([v], rig) for v in views]

                def gap(a, b):
                    return float(np.mean([np.linalg.norm(a["j"][n] - b["j"][n]) for n in a["j"]]))

                spread = max((gap(singles[i], singles[j]) for i in range(len(singles)) for j in range(i)), default=1.0)
                if len(views) >= 2 and spread < 0.07:  # 几格是同一姿态的正侧背：合成一个姿态，另一半周期取镜像
                    half, mode = [posture(views, rig)], "views"
                elif len(singles) == 1:
                    half, mode = [singles[0]], "mirror"
                else:
                    size = (len(singles) + 1) // 2 if len(singles) % 2 else len(singles) // 2
                    half = []
                    for single in singles[:max(size, 1)]:
                        if not half or gap(half[-1], single) > 0.07:
                            half.append(single)
                    mode = "phases" if len(half) > 1 else "mirror"
                phases = half + [mirror(pose) for pose in half]  # 对侧半周期由镜像补齐，左右关节必然交替
                cycles = max(1, round(3.0 / period))
                frames = {"疾跑": 289, "抱书慢跑": 145}.get(name, 73)
                times = np.linspace(0.0, 3.0, frames)
                poses = loop(phases, times, cycles, 0.0 if mode == "phases" else option)
            else:
                phases = [posture([v], rig, reaching(v, option)) for v in views]
                frames = 97 if name == "下蹲" else 25
                times, poses = np.linspace(0.0, 3.0, frames), sample(staged(phases, rest, kind), np.linspace(0.0, 1.0, frames))
        extra = {"source": layout, "cells": [cell[0] * columns + cell[1] + 1 for cell in used], "mode": mode}
        append(doc, pack, rig, label, times, poses, extra, cache)
        if len(json.dumps(doc, separators=(",", ":"), ensure_ascii=False).encode()) > LIMIT:
            del doc["bufferViews"][marks[0]:], doc["accessors"][marks[1]:], doc["animations"][-1]
            cache.clear()
            skipped.append(f"{label}(超出 JSON 上限)")
            break
        done.append(label)
    print("分格动作：" + ("、".join(done) or "无") + "；跳过：" + ("、".join(skipped) or "无"), flush=True)
