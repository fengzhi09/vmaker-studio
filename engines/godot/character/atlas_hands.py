"""给工作台人物模型追加 9 种手势与 9 种手臂动作（全本地算法，不调用外部服务）。

布局坐标按相对比例计算：
- atlas126：18 列 × 7 行等分；手势在第 4 行，手臂在第 5 行，前 9 格正面、后 9 格侧面。
- legacy108：以 1152×864 为基准，x 从 48 到 1133 均分 12 列，每行 y 范围见 LEGACY_ROWS；
  手势在第 6、7 行（各取前 9 列），手臂在第 8 行 12 格，按实际指向分类并跳过置信度低的单元。

手势先用 MediaPipe Hands 采样每格手指弯曲，失败时按动作意图预设；手臂先用 MediaPipe Pose
估计肩肘腕方向并约束在动作预设附近，识别不足时使用预设。每个动作的 extras.source 标为
“参考”或“预设”。人物每根手指只有 Digit + Tip 两节骨骼（拇指 Thumb + ThumbTip），无法精确
反推三节指骨，按总弯曲角近似分配。动画 name 使用中文，如“手势 · 手心（参考）”，
稳定 ID 保存在 extras.key。新增动作各 3 秒，共用 0/1/2/3 秒时间轴和精简通道，
已有 Character 动画与其他访问器保持原样。
"""

from __future__ import annotations

import math
from pathlib import Path

import numpy as np

GESTURES = (
    {"key": "palm", "name": "Gesture_Palm", "label": "手心",
     "curls": [-0.15, -0.15, -0.15, -0.15], "thumb": -0.08, "palm": (0.0, 0.0, 1.0)},
    {"key": "back", "name": "Gesture_Back", "label": "手背",
     "curls": [-0.15, -0.15, -0.15, -0.15], "thumb": -0.08, "palm": (0.0, 0.0, -1.0)},
    {"key": "fist", "name": "Gesture_Fist", "label": "握拳",
     "curls": [1.0, 1.0, 1.0, 1.0], "thumb": 0.95, "palm": (0.0, 0.0, 1.0)},
    {"key": "heart", "name": "Gesture_Heart", "label": "比心",
     "curls": [0.32, 0.95, 0.95, 0.95], "thumb": 0.72, "palm": (0.0, 0.0, 1.0)},
    {"key": "grab", "name": "Gesture_Grab", "label": "抓",
     "curls": [0.72, 0.72, 0.72, 0.72], "thumb": 0.66, "palm": (0.0, 0.0, 1.0)},
    {"key": "grip", "name": "Gesture_Grip", "label": "握",
     "curls": [0.96, 0.96, 0.96, 0.96], "thumb": 0.9, "palm": (0.55, 0.15, 0.85)},
    {"key": "twist", "name": "Gesture_Twist", "label": "扭",
     "curls": [0.55, 0.6, 0.85, 0.9], "thumb": 0.7, "palm": (0.0, 0.0, 1.0)},
    {"key": "pinch", "name": "Gesture_Pinch", "label": "捏",
     "curls": [0.55, 0.85, 0.85, 0.85], "thumb": 0.88, "palm": (0.0, 0.0, 1.0)},
    {"key": "poke", "name": "Gesture_Poke", "label": "戳",
     "curls": [-0.12, 0.95, 0.95, 0.95], "thumb": 0.9, "palm": (0.0, -1.0, 0.0)},
)

ARMS = (
    ("down", "Arm_Down", "垂臂"),
    ("front", "Arm_Front", "前举"),
    ("side", "Arm_Side", "侧举"),
    ("up", "Arm_Up", "上举"),
    ("bent", "Arm_Bent", "屈肘"),
    ("cross", "Arm_Cross", "交叉"),
    ("wave", "Arm_Wave", "挥手"),
    ("point", "Arm_Point", "指向"),
    ("hold", "Arm_Hold", "抱物"),
)

LEGACY_ROWS = (
    (74, 177), (192, 261), (277, 346), (361, 432), (446, 513),
    (528, 598), (610, 681), (695, 759), (773, 844),
)

CURL_DIGIT = math.radians(78.0)
CURL_TIP = math.radians(70.0)
THUMB_X = math.radians(95.0)
THUMB_Z = math.radians(45.0)
POSE_MIN_VIS = 0.35
POSE_MIN_JOINT = 0.12
CATEGORY_NAMES = {"gesture": "手势", "arm": "手臂"}


def _unit(v):
    v = np.asarray(v, dtype=float)
    n = float(np.linalg.norm(v))
    return v / n if n > 1e-9 else np.array([0.0, 0.0, 1.0])


def _v(side, x, y, z):
    return _unit(np.array([side * x, y, z], dtype=float))


def _qnorm(q):
    q = np.asarray(q, dtype=float)
    n = float(np.linalg.norm(q))
    return q / n if n > 1e-12 else np.array([0.0, 0.0, 0.0, 1.0])


def _qmul(a, b):
    ax, ay, az, aw = a
    bx, by, bz, bw = b
    return np.array([
        aw * bx + ax * bw + ay * bz - az * by,
        aw * by - ax * bz + ay * bw + az * bx,
        aw * bz + ax * by - ay * bx + az * bw,
        aw * bw - ax * bx - ay * by - az * bz,
    ], dtype=float)


def _q2m(q):
    x, y, z, w = _qnorm(q)
    return np.array([
        [1.0 - 2.0 * (y * y + z * z), 2.0 * (x * y - z * w), 2.0 * (x * z + y * w)],
        [2.0 * (x * y + z * w), 1.0 - 2.0 * (x * x + z * z), 2.0 * (y * z - x * w)],
        [2.0 * (x * z - y * w), 2.0 * (y * z + x * w), 1.0 - 2.0 * (x * x + y * y)],
    ], dtype=float)


def _m2q(m):
    m = np.asarray(m, dtype=float)
    tr = float(m[0, 0] + m[1, 1] + m[2, 2])
    if tr > 0.0:
        s = math.sqrt(tr + 1.0) * 2.0
        w = 0.25 * s
        x = (m[2, 1] - m[1, 2]) / s
        y = (m[0, 2] - m[2, 0]) / s
        z = (m[1, 0] - m[0, 1]) / s
    elif m[0, 0] > m[1, 1] and m[0, 0] > m[2, 2]:
        s = math.sqrt(1.0 + m[0, 0] - m[1, 1] - m[2, 2]) * 2.0
        w = (m[2, 1] - m[1, 2]) / s
        x = 0.25 * s
        y = (m[0, 1] + m[1, 0]) / s
        z = (m[0, 2] + m[2, 0]) / s
    elif m[1, 1] > m[2, 2]:
        s = math.sqrt(1.0 + m[1, 1] - m[0, 0] - m[2, 2]) * 2.0
        w = (m[0, 2] - m[2, 0]) / s
        x = (m[0, 1] + m[1, 0]) / s
        y = 0.25 * s
        z = (m[1, 2] + m[2, 1]) / s
    else:
        s = math.sqrt(1.0 + m[2, 2] - m[0, 0] - m[1, 1]) * 2.0
        w = (m[1, 0] - m[0, 1]) / s
        x = (m[0, 2] + m[2, 0]) / s
        y = (m[1, 2] + m[2, 1]) / s
        z = 0.25 * s
    return _qnorm(np.array([x, y, z, w], dtype=float))


def _rot_axis(axis, angle):
    ax = np.asarray(axis, dtype=float)
    n = float(np.linalg.norm(ax))
    if n < 1e-12:
        return np.eye(3)
    x, y, z = ax / n
    c, s = math.cos(angle), math.sin(angle)
    t = 1.0 - c
    return np.array([
        [t * x * x + c, t * x * y - s * z, t * x * z + s * y],
        [t * x * y + s * z, t * y * y + c, t * y * z - s * x],
        [t * x * z - s * y, t * y * z + s * x, t * z * z + c],
    ], dtype=float)


def _qaxis(axis, angle):
    ax = _unit(axis)
    s = math.sin(angle / 2.0)
    return np.array([ax[0] * s, ax[1] * s, ax[2] * s, math.cos(angle / 2.0)], dtype=float)


def _rot_between(a, b):
    a = _unit(a)
    b = _unit(b)
    c = float(np.dot(a, b))
    v = np.cross(a, b)
    s = float(np.linalg.norm(v))
    if s < 1e-8:
        if c > 0.0:
            return np.eye(3)
        axis = np.array([-1.0, 0.0, 0.0])
        if abs(float(np.dot(a, axis))) > 0.9:
            axis = np.array([0.0, 1.0, 0.0])
        axis = _unit(axis - float(np.dot(axis, a)) * a)
        return _rot_axis(axis, math.pi)
    return _rot_axis(v / s, math.atan2(s, c))


def _rot_vec(v, axis, angle):
    return _rot_axis(_unit(axis), angle) @ np.asarray(v, dtype=float)


def _angle3(a, b):
    a = _unit(a)
    b = _unit(b)
    return math.acos(float(np.clip(np.dot(a, b), -1.0, 1.0)))


# ---------------------------------------------------------------- 画格与识别


def _cell_rect(layout, row, col):
    if layout == "atlas126":
        return (col / 18.0, row / 7.0, (col + 1) / 18.0, (row + 1) / 7.0)
    x0 = 48.0 / 1152.0
    w = (1133.0 - 48.0) / 1152.0 / 12.0
    y0, y1 = LEGACY_ROWS[row]
    return (x0 + col * w, y0 / 864.0, x0 + (col + 1) * w, y1 / 864.0)


def _gesture_cells(layout):
    if layout == "atlas126":
        return [[(3, i), (3, 9 + i)] for i in range(9)]
    return [[(5, i), (6, i)] for i in range(9)]


def _crop(img, cv2, rect, max_side):
    h, w = img.shape[:2]
    x0, y0, x1, y1 = rect
    a = max(0, min(w - 1, int(round(x0 * w))))
    b = max(0, min(h - 1, int(round(y0 * h))))
    c = max(a + 1, min(w, int(round(x1 * w))))
    d = max(b + 1, min(h, int(round(y1 * h))))
    cell = img[b:d, a:c]
    if cell.size == 0:
        return None
    ch, cw = cell.shape[:2]
    scale = max_side / float(max(ch, cw))
    if scale < 0.92 or scale > 1.08:
        size = (max(1, int(round(cw * scale))), max(1, int(round(ch * scale))))
        cell = cv2.resize(cell, size, interpolation=cv2.INTER_AREA if scale < 1.0 else cv2.INTER_CUBIC)
    return np.ascontiguousarray(cell)


def _hand_sample(result, crop_shape, cell):
    if not getattr(result, "multi_hand_landmarks", None):
        return None
    lm = result.multi_hand_landmarks[0].landmark
    h, w = crop_shape[:2]
    if len(lm) < 21:
        return None
    planar = []
    for p in lm[:21]:
        if not (math.isfinite(p.x) and math.isfinite(p.y)):
            return None
        planar.append((p.x * w, p.y * h))
    xs = [p[0] for p in planar]
    ys = [p[1] for p in planar]
    if max(max(xs) - min(xs), max(ys) - min(ys)) < 0.08 * min(w, h):
        return None

    # 正侧视图缺少深度时，优先用世界坐标的三维角度，否则带上图像坐标的 z。
    pts = None
    world = getattr(result, "multi_hand_world_landmarks", None)
    if world:
        try:
            cand = []
            for p in world[0].landmark[:21]:
                if not (math.isfinite(p.x) and math.isfinite(p.y) and math.isfinite(p.z)):
                    cand = []
                    break
                cand.append((float(p.x), float(p.y), float(p.z)))
            if len(cand) == 21:
                pts = np.asarray(cand, dtype=float)
        except Exception:
            pts = None
    if pts is None:
        pts = np.array([
            [p.x * w, p.y * h, float(getattr(p, "z", 0.0)) * w]
            for p in lm[:21]
        ], dtype=float)

    def angle(a, b, c):
        v1 = np.asarray(a, dtype=float) - np.asarray(b, dtype=float)
        v2 = np.asarray(c, dtype=float) - np.asarray(b, dtype=float)
        n1 = float(np.linalg.norm(v1))
        n2 = float(np.linalg.norm(v2))
        if n1 < 1e-6 or n2 < 1e-6:
            return math.pi
        return math.acos(float(np.clip(np.dot(v1, v2) / (n1 * n2), -1.0, 1.0)))

    # angle 返回骨骼内角：伸直为 π，弯曲时减小；总弯曲角为 2π 减两关节内角之和。
    curls = []
    for base in (5, 9, 13, 17):
        b1 = angle(pts[base], pts[base + 1], pts[base + 2])
        b2 = angle(pts[base + 1], pts[base + 2], pts[base + 3])
        raw = max(0.0, 2.0 - (b1 + b2) / math.pi)
        curls.append(float(np.clip((raw - 0.14) / 0.86, -0.15, 1.0)))
    t1 = angle(pts[1], pts[2], pts[3])
    t2 = angle(pts[2], pts[3], pts[4])
    raw_t = max(0.0, 2.0 - (t1 + t2) / math.pi)
    palm = float(np.linalg.norm(pts[0] - pts[9])) + 1e-6
    pinch = float(np.linalg.norm(pts[4] - pts[8])) / palm
    thumb = float(np.clip((raw_t - 0.12) / 0.80 + max(0.0, 0.45 - pinch) * 0.6, -0.1, 1.0))
    score = 1.0
    if getattr(result, "multi_handedness", None):
        try:
            score = float(result.multi_handedness[0].classification[0].score)
        except Exception:
            score = 1.0
    return {
        "curls": curls, "thumb": thumb,
        "conf": float(np.clip(score, 0.0, 1.0)), "cell": list(cell),
    }


def _sample_gestures(img, layout):
    out = [None] * 9
    try:
        import cv2
        import mediapipe as mp
    except Exception:
        return out
    hands = None
    try:
        hands = mp.solutions.hands.Hands(
            static_image_mode=True, max_num_hands=1, min_detection_confidence=0.2
        )
        for i, pair in enumerate(_gesture_cells(layout)):
            found = []
            for row, col in pair:
                try:
                    crop = _crop(img, cv2, _cell_rect(layout, row, col), 448)
                    if crop is None:
                        continue
                    sample = _hand_sample(hands.process(crop), crop.shape, (row, col))
                    if sample:
                        found.append(sample)
                except Exception:
                    continue
            if found:
                weights = [max(float(s["conf"]), 1e-6) for s in found]
                weight = sum(weights)
                curls = [sum(s["curls"][j] * wt for s, wt in zip(found, weights)) / weight
                         for j in range(4)]
                thumb = sum(s["thumb"] * wt for s, wt in zip(found, weights)) / weight
                out[i] = {
                    "curls": curls, "thumb": thumb,
                    "conf": max(s["conf"] for s in found),
                    "cells": [s["cell"] for s in found],
                }
    except Exception:
        pass
    finally:
        if hands is not None:
            try:
                hands.close()
            except Exception:
                pass
    return out


def _pose_sample(result, crop_shape, cell):
    if not getattr(result, "pose_landmarks", None):
        return None
    lm = result.pose_landmarks.landmark
    h, w = crop_shape[:2]
    if len(lm) < 25:
        return None
    pts = []
    for i in range(25):
        p = lm[i]
        if not (math.isfinite(p.x) and math.isfinite(p.y)):
            return None
        vis = float(np.clip(getattr(p, "visibility", 0.0), 0.0, 1.0))
        pts.append((np.array([p.x * w, p.y * h], dtype=float), vis))
    sn = (pts[11][0] + pts[12][0]) / 2.0
    hp = (pts[23][0] + pts[24][0]) / 2.0
    torso = float(np.linalg.norm(hp - sn))
    if torso < 0.06 * h:
        return None
    arms = {}
    for label, (si, ei, wi) in (("L", (11, 13, 15)), ("R", (12, 14, 16))):
        S, vs = pts[si]
        E, ve = pts[ei]
        Wp, vw = pts[wi]
        vis = (vs + ve + vw) / 3.0
        if vis < POSE_MIN_VIS or min(vs, ve, vw) < POSE_MIN_JOINT:
            arms[label] = None
            continue
        du = E - S
        df = Wp - E
        nu = float(np.linalg.norm(du))
        nf = float(np.linalg.norm(df))
        if nu < 0.03 * h or nf < 0.03 * h:
            arms[label] = None
            continue
        u = np.array([du[0], -du[1]], dtype=float) / nu
        f = np.array([df[0], -df[1]], dtype=float) / nf
        reach = np.array([(Wp[0] - S[0]) / torso, -(Wp[1] - S[1]) / torso], dtype=float)
        center = np.array([(Wp[0] - sn[0]) / torso, -(Wp[1] - sn[1]) / torso], dtype=float)
        arms[label] = {
            "vis": float(vis), "u": u, "f": f, "reach": reach, "center": center,
            "flex": math.acos(float(np.clip(np.dot(u, f), -1.0, 1.0))),
            "min_vis": float(min(vs, ve, vw)),
        }
    valid = [k for k, v in arms.items() if v is not None]
    if not valid:
        return None

    def score(label):
        a = arms[label]
        reach = a["reach"]
        spread = min(float(np.linalg.norm(reach)), 2.0)
        hanging = (a["u"][1] < -0.88 and a["flex"] < math.radians(28.0)
                   and abs(float(reach[0])) < 0.3)
        bonus = 0.65 if abs(float(a["u"][1])) < 0.75 else 0.0
        return a["vis"] * (0.35 + spread + max(0.0, float(reach[1])) * 0.8 + bonus) - (1.2 if hanging else 0.0)

    label = max(valid, key=score)
    active = arms[label]
    return {
        "conf": active["vis"], "u": active["u"], "f": active["f"],
        "flex": active["flex"], "reach": active["reach"], "center": active["center"],
        "label": label, "side": 1 if label == "L" else -1, "arms": arms, "cell": list(cell),
    }


def _sample_pose_atlas(img):
    out = [[] for _ in range(9)]
    try:
        import cv2
        import mediapipe as mp
    except Exception:
        return out
    pose = None
    try:
        pose = mp.solutions.pose.Pose(
            static_image_mode=True, model_complexity=1, min_detection_confidence=0.22
        )
        for i in range(9):
            for view, col in (("front", i), ("side", 9 + i)):
                row = 4
                try:
                    crop = _crop(img, cv2, _cell_rect("atlas126", row, col), 448)
                    if crop is None:
                        continue
                    sample = _pose_sample(pose.process(crop), crop.shape, (row, col))
                    if sample and sample["conf"] >= POSE_MIN_VIS:
                        sample["view"] = view
                        out[i].append(sample)
                except Exception:
                    continue
    except Exception:
        pass
    finally:
        if pose is not None:
            try:
                pose.close()
            except Exception:
                pass
    return out


def _classify_arm(sample):
    """按 Pose 估计的实际指向判断 legacy 第 8 行单元属于哪种手臂动作。"""
    a = sample["arms"]
    L, R = a.get("L"), a.get("R")
    if L is not None and R is not None:
        lc, rc = L["center"], R["center"]
        both_bent = L["flex"] > math.radians(50.0) and R["flex"] > math.radians(50.0)
        if both_bent and abs(float(lc[0])) < 0.55 and abs(float(rc[0])) < 0.55:
            crossed = (lc[0] < 0.15 and rc[0] > -0.05 and (rc[0] - lc[0]) > 0.12)
            if crossed:
                return "cross"
        if both_bent and abs(float(lc[0])) < 0.85 and abs(float(rc[0])) < 0.85:
            if float(np.linalg.norm(np.array(lc) - np.array(rc))) < 0.75:
                return "hold"
    u = sample["u"]
    f = sample["f"]
    flex = sample["flex"]
    reach = sample["reach"]
    rx, ry = float(reach[0]), float(reach[1])
    ux, uy = float(u[0]), float(u[1])
    fx, fy = float(f[0]), float(f[1])
    if ry > 0.45:
        return "up" if flex < math.radians(42.0) else "wave"
    if ry < -0.65 and flex < math.radians(48.0):
        return "down"
    if flex < math.radians(38.0):
        if abs(ux) > 0.72:
            if abs(ry) < 0.45 and abs(rx) > 0.55 and abs(ux) > 0.80:
                return "point"
            if uy > 0.45:
                return "up"
            if uy < -0.55:
                return "down"
            return "side"
        if ux < 0.45 and uy > -0.35 and abs(ry) < 0.75:
            return "front"
        if uy > 0.55:
            return "up"
        if uy < -0.55:
            return "down"
        return "front"
    if abs(fy) > 0.55 and fy > 0.0 and abs(fx) < 0.65:
        return "bent"
    if abs(ry) < 0.5 and abs(ux) > 0.55:
        return "bent"
    return "bent"


def _sample_pose_legacy(img):
    groups = {key: [] for key, _, _ in ARMS}
    skipped = 0
    try:
        import cv2
        import mediapipe as mp
    except Exception:
        return groups, 12
    pose = None
    try:
        pose = mp.solutions.pose.Pose(
            static_image_mode=True, model_complexity=1, min_detection_confidence=0.22
        )
        for col in range(12):
            row = 7
            try:
                crop = _crop(img, cv2, _cell_rect("legacy108", row, col), 448)
                sample = None if crop is None else _pose_sample(pose.process(crop), crop.shape, (row, col))
                if not sample or sample["conf"] < POSE_MIN_VIS:
                    skipped += 1
                    continue
                key = _classify_arm(sample)
                if key not in groups:
                    skipped += 1
                    continue
                sample["view"] = "legacy"
                groups[key].append(sample)
            except Exception:
                skipped += 1
                continue
    except Exception:
        pass
    finally:
        if pose is not None:
            try:
                pose.close()
            except Exception:
                pass
    return groups, skipped


# ---------------------------------------------------------------- 骨骼与动画


class _Rig:
    def __init__(self, doc):
        self.nodes = doc["nodes"]
        self.index = {}
        for i, node in enumerate(self.nodes):
            name = node.get("name")
            if isinstance(name, str) and name not in self.index:
                self.index[name] = i
        n = len(self.nodes)
        self.parent = {}
        for i, node in enumerate(self.nodes):
            for child in node.get("children", []):
                if isinstance(child, int) and 0 <= child < n:
                    self.parent[child] = i
        self.default_q = {}
        self.default_t = {}
        self.local_mats = []
        for i, node in enumerate(self.nodes):
            q = _qnorm(np.asarray(node.get("rotation", [0.0, 0.0, 0.0, 1.0]), dtype=float))
            t = np.asarray(node.get("translation", [0.0, 0.0, 0.0]), dtype=float)
            self.default_q[i] = q
            self.default_t[i] = t
            mat = np.eye(4)
            mat[:3, :3] = _q2m(q)
            mat[:3, 3] = t
            self.local_mats.append(mat)
        children = {}
        for i in range(n):
            children.setdefault(self.parent.get(i), []).append(i)
        self.world = [None] * n
        stack = list(children.get(None, []))
        for i in stack:
            self.world[i] = self.local_mats[i].copy()
        while stack:
            j = stack.pop()
            for c in children.get(j, []):
                self.world[c] = self.world[j] @ self.local_mats[c]
                stack.append(c)
        for i in range(n):
            if self.world[i] is None:
                chain = []
                k = i
                seen = set()
                while k is not None and k not in seen:
                    seen.add(k)
                    chain.append(k)
                    k = self.parent.get(k)
                mat = np.eye(4)
                for j in reversed(chain):
                    mat = mat @ self.local_mats[j]
                self.world[i] = mat
        self.arm_cache = {}

    def find(self, name):
        return self.index.get(name)

    def pos(self, i):
        return self.world[i][:3, 3]

    def rot(self, i):
        return self.world[i][:3, :3]

    def arm(self, side):
        if side in self.arm_cache:
            return self.arm_cache[side]
        tag = "1" if side > 0 else "-1"
        nodes = {k: self.find(f"{k}{tag}") for k in ("Upper", "Fore", "Hand", "Wrist")}
        if any(v is None for v in nodes.values()):
            self.arm_cache[side] = None
            return None
        u, f, h, w = nodes["Upper"], nodes["Fore"], nodes["Hand"], nodes["Wrist"]
        info = {
            "side": side, "tag": tag, "nodes": nodes,
            "u0": self.rot(u), "f0": self.rot(f), "h0": self.rot(h), "w0": self.rot(w),
            "shoulder": self.pos(u), "elbow": self.pos(f), "wrist": self.pos(h),
            "lu": float(np.linalg.norm(self.pos(f) - self.pos(u))),
            "lf": float(np.linalg.norm(self.pos(h) - self.pos(f))),
            "parent_u": self.parent.get(u),
        }
        self.arm_cache[side] = info
        return info


def _add_accessor(doc, pack, values, type_, bounds=False):
    arr = np.ascontiguousarray(values, dtype="<f4")
    offset = pack.add(arr.tobytes())
    doc["bufferViews"].append({
        "buffer": 0, "byteOffset": int(offset), "byteLength": int(arr.nbytes),
    })
    acc = {
        "bufferView": len(doc["bufferViews"]) - 1,
        "componentType": 5126,
        "count": int(len(arr)),
        "type": type_,
    }
    if bounds:
        acc["min"] = np.atleast_1d(np.min(arr, axis=0)).astype(float).tolist()
        acc["max"] = np.atleast_1d(np.max(arr, axis=0)).astype(float).tolist()
    doc["accessors"].append(acc)
    return len(doc["accessors"]) - 1


def _solve_arm(rig, side, target, out):
    info = rig.arm(side)
    if info is None:
        return
    nodes = info["nodes"]
    R_u0, R_f0, R_h0, R_w0 = info["u0"], info["f0"], info["h0"], info["w0"]
    up = _unit(np.asarray(target["upper"], dtype=float))
    fo = _unit(np.asarray(target["fore"], dtype=float))
    R_u = _rot_between(R_u0[:, 1], up) @ R_u0
    D_f = _rot_between(R_f0[:, 1], fo)
    R_f = D_f @ R_f0
    if target.get("hand") is not None and target.get("palm") is not None and side > 0:
        y = _unit(np.asarray(target["hand"], dtype=float))
        p = np.asarray(target["palm"], dtype=float)
        z = -p
        z = z - float(np.dot(z, y)) * y
        if float(np.linalg.norm(z)) < 1e-6:
            z = np.cross(y, np.array([1.0, 0.0, 0.0]))
            if float(np.linalg.norm(z)) < 1e-6:
                z = np.cross(y, np.array([0.0, 0.0, 1.0]))
        z = _unit(z)
        x = _unit(np.cross(y, z))
        R_h = np.column_stack([x, y, z])
    else:
        R_h = D_f @ R_h0
    parent_u = info["parent_u"]
    R_parent = rig.rot(parent_u) if parent_u is not None else np.eye(3)
    out[(nodes["Upper"], "rotation")] = _m2q(R_parent.T @ R_u)
    out[(nodes["Fore"], "rotation")] = _m2q(R_u.T @ R_f)
    out[(nodes["Hand"], "rotation")] = _m2q(R_f.T @ R_h)
    old_hand_local = R_f0.T @ R_h0
    new_hand_local = R_f.T @ R_h
    delta_hand = new_hand_local @ old_hand_local.T
    R_w_local0 = R_f0.T @ R_w0
    out[(nodes["Wrist"], "rotation")] = _m2q(delta_hand @ R_w_local0)

    # 短袖/长袖挂在 Chest 上，按肩臂 0..7 与肘下 8..13 跟随旋转和平移。
    shoulder = info["shoulder"]
    elbow_new = shoulder + R_u[:, 1] * info["lu"]
    dR_u = R_u @ R_u0.T
    dR_f = R_f @ R_f0.T
    # 新位置 = 关节 + dR * (旧位置 - 关节)。
    seg_delta = (
        (dR_u, shoulder - dR_u @ shoulder),
        (dR_f, elbow_new - dR_f @ info["elbow"]),
    )
    for i in range(14):
        dR, dt = seg_delta[0 if i <= 7 else 1]
        for stem in ("Sleeve", "Fall"):
            node = rig.find(f"{stem}{info['tag']}_{i}")
            if node is None:
                continue
            W = rig.world[node]
            R_s1 = dR @ W[:3, :3]
            t_s1 = dR @ W[:3, 3] + dt
            par = rig.parent.get(node)
            if par is not None:
                R_l = rig.rot(par).T @ R_s1
                t_l = rig.rot(par).T @ (t_s1 - rig.pos(par))
            else:
                R_l, t_l = R_s1, t_s1
            out[(node, "rotation")] = _m2q(R_l)
            out[(node, "translation")] = t_l


def _solve_fingers(rig, side, curls, thumb, out):
    tag = "1" if side > 0 else "-1"
    vals = [float(np.clip(c, -0.2, 1.0)) for c in curls]
    if len(vals) != 4:
        vals = (vals + [0.0] * 4)[:4]
    for i in range(4):
        c = vals[3 - i]  # 语义顺序 index..pinky 对应骨骼 Digit_3..Digit_0
        dig = rig.find(f"Digit{tag}_{i}")
        tip = rig.find(f"Tip{tag}_{i}")
        if dig is not None:
            out[(dig, "rotation")] = _qmul(rig.default_q[dig], _qaxis((1.0, 0.0, 0.0), -CURL_DIGIT * c))
        if tip is not None:
            out[(tip, "rotation")] = _qmul(rig.default_q[tip], _qaxis((1.0, 0.0, 0.0), -CURL_TIP * c))
    th = float(np.clip(thumb, -0.15, 1.0))
    delta = _qmul(_qaxis((1.0, 0.0, 0.0), -THUMB_X * th),
                  _qaxis((0.0, 0.0, 1.0), THUMB_Z * th))
    delta_tip = _qmul(_qaxis((1.0, 0.0, 0.0), -THUMB_X * 0.65 * th),
                      _qaxis((0.0, 0.0, 1.0), THUMB_Z * 0.65 * th))
    node = rig.find(f"Thumb{tag}")
    if node is not None:
        out[(node, "rotation")] = _qmul(rig.default_q[node], delta)
    node = rig.find(f"ThumbTip{tag}")
    if node is not None:
        out[(node, "rotation")] = _qmul(rig.default_q[node], delta_tip)


def _append_animation(doc, pack, rig, name, frames, extras, time_acc):
    node_paths = {}
    for k, frame in enumerate(frames):
        solved = {}
        for side, target in frame.get("arms", {}).items():
            _solve_arm(rig, side, target, solved)
        for side, (curls, thumb) in frame.get("fingers", {}).items():
            _solve_fingers(rig, side, curls, thumb, solved)
        for key, value in solved.items():
            node_paths.setdefault(key, [None, None, None, None])[k] = value
    samplers = []
    channels = []
    for node, path in sorted(node_paths, key=lambda item: (item[0], 0 if item[1] == "rotation" else 1)):
        vals = node_paths[(node, path)]
        if path == "rotation":
            default = rig.default_q[node]
            filled = [default if v is None else v for v in vals]
            qs = []
            for q in filled:
                q = _qnorm(np.asarray(q, dtype=float))
                if qs and float(np.dot(qs[-1], q)) < 0.0:
                    q = -q
                qs.append(q)
            if all(float(np.max(np.abs(q - qs[0]))) < 1e-4 for q in qs):
                if abs(float(np.dot(qs[0], default))) > 0.9999995:
                    continue
            acc = _add_accessor(doc, pack, np.asarray(qs, dtype="<f4"), "VEC4")
        else:
            default = rig.default_t[node]
            filled = [default if v is None else np.asarray(v, dtype=float) for v in vals]
            if all(float(np.max(np.abs(v - filled[0]))) < 1e-5 for v in filled):
                if float(np.max(np.abs(filled[0] - default))) < 1e-5:
                    continue
            acc = _add_accessor(doc, pack, np.asarray(filled, dtype="<f4"), "VEC3")
        samplers.append({"input": time_acc, "output": acc, "interpolation": "LINEAR"})
        channels.append({
            "sampler": len(samplers) - 1,
            "target": {"node": int(node), "path": path},
        })
    if not channels:
        return None
    anim = {"name": name, "channels": channels, "samplers": samplers, "extras": extras}
    doc.setdefault("animations", []).append(anim)
    return anim


# ---------------------------------------------------------------- 姿势数据


def _display_name(extras):
    """由 extras 的 category、label、source 生成中文动画名。"""
    prefix = CATEGORY_NAMES.get(extras.get("category"), "")
    label = str(extras.get("label", ""))
    source = str(extras.get("source", ""))
    base = f"{prefix} · {label}" if prefix else label
    return f"{base}（{source}）" if source else base


def _blend_curl(measured, preset, weight):
    """融合实测与动作预设，并按动作语义约束弯曲幅度。"""
    mixed = float(preset) * (1.0 - weight) + float(measured) * weight
    if preset >= 0.7:
        lo, hi = 0.55, 1.0
    elif preset <= 0.1:
        lo, hi = -0.15, 0.35
    else:
        lo, hi = max(-0.15, preset - 0.3), min(1.0, preset + 0.3)
    return float(np.clip(mixed, lo, hi))


def _gesture_frames(spec, curls, thumb):
    side = 1
    main = np.clip(np.asarray(curls, dtype=float), -0.2, 1.0)
    th = float(np.clip(thumb, -0.15, 1.0))
    prep = np.clip(main * 0.45 + 0.24, -0.08, 0.9)
    prep_th = float(np.clip(th * 0.5 + 0.28, 0.0, 0.92))
    accent = np.clip(main + np.where(main > 0.25, 0.05, -0.04), -0.2, 1.0)
    accent_th = float(np.clip(th + (0.06 if th > 0.25 else -0.04), -0.15, 1.0))
    U0 = _v(side, -0.10, -0.93, 0.34)
    F0 = _v(side, -0.34, 0.24, 0.81)
    U1 = _v(side, -0.15, -0.88, 0.45)
    F1 = _v(side, -0.35, 0.35, 0.87)
    U2 = _v(side, -0.15, -0.85, 0.50)
    F2 = _v(side, -0.34, 0.40, 0.85)
    H = _v(side, -0.05, 0.85, 0.52)
    p0 = np.asarray(spec["palm"], dtype=float)
    palm = np.array([p0[0] * side, p0[1], p0[2]], dtype=float)

    def frame(up, fo, hand, p, c, t):
        return {
            "arms": {side: {"upper": up, "fore": fo, "hand": hand, "palm": p}},
            "fingers": {side: (c, t)},
        }

    frames = [
        frame(U0, F0, H, palm, prep, prep_th),
        frame(U1, F1, H, palm, main, th),
        frame(U2, F2, H, palm, accent, accent_th),
        frame(U0, F0, H, palm, prep, prep_th),
    ]
    key = spec["key"]
    if key == "heart":
        frames[1]["arms"][side]["hand"] = _v(side, -0.24, 0.86, 0.45)
        frames[2]["arms"][side]["hand"] = _v(side, -0.22, 0.85, 0.48)
    elif key == "twist":
        frames[1]["arms"][side]["palm"] = _rot_vec(palm, H, math.radians(20.0))
        frames[2]["arms"][side]["palm"] = _rot_vec(palm, H, math.radians(105.0))
    elif key == "poke":
        hp = _v(side, -0.03, 0.10, 0.99)
        pp = np.array([0.0, -1.0, 0.0])
        for k in range(4):
            fr = frames[k]["arms"][side]
            fr["hand"] = hp
            fr["palm"] = pp
            if k == 1:
                fr["fore"] = _v(side, -0.30, 0.12, 0.95)
            elif k == 2:
                fr["fore"] = _v(side, -0.26, 0.08, 0.96)
    return frames


def _arm_action_frames(key, sides):
    frames = [{"arms": {}, "fingers": {}} for _ in range(4)]

    def put(k, side, up, fo, hand=None, palm=None):
        target = {"upper": _unit(up), "fore": _unit(fo)}
        if hand is not None:
            target["hand"] = _unit(hand)
        if palm is not None:
            target["palm"] = np.asarray(palm, dtype=float)
        frames[k]["arms"][side] = target

    def set_fingers(side, curls, thumb):
        for k in range(4):
            frames[k]["fingers"][side] = (list(curls), float(thumb))

    if key == "down":
        us = [_v(1, 0.09, -0.99, 0.08), _v(1, 0.10, -0.99, 0.03),
              _v(1, 0.11, -0.99, -0.02), _v(1, 0.09, -0.99, 0.08)]
        fs = [_v(1, -0.03, -0.97, 0.22), _v(1, -0.03, -0.99, 0.14),
              _v(1, -0.03, -0.99, 0.10), _v(1, -0.03, -0.97, 0.22)]
        for k in range(4):
            put(k, 1, us[k], fs[k])
    elif key == "front":
        pre_u = _v(1, 0.08, -0.45, 0.89)
        pre_f = _v(1, 0.05, -0.15, 0.99)
        show_u = _v(1, 0.08, 0.02, 0.99)
        show_f = _v(1, 0.05, 0.04, 0.99)
        acc_u = _v(1, 0.08, 0.10, 0.99)
        acc_f = _v(1, 0.08, 0.12, 0.99)
        seq = [(pre_u, pre_f), (show_u, show_f), (acc_u, acc_f), (pre_u, pre_f)]
        for k, (up, fo) in enumerate(seq):
            put(k, 1, up, fo)
    elif key == "side":
        pre_u = _v(1, 0.45, -0.85, 0.25)
        pre_f = _v(1, 0.40, -0.75, 0.52)
        show_u = _v(1, 1.0, 0.02, 0.06)
        show_f = _v(1, 1.0, 0.03, 0.06)
        acc_u = _v(1, 0.99, 0.12, 0.06)
        acc_f = _v(1, 0.99, 0.12, 0.06)
        seq = [(pre_u, pre_f), (show_u, show_f), (acc_u, acc_f), (pre_u, pre_f)]
        for k, (up, fo) in enumerate(seq):
            put(k, 1, up, fo)
    elif key == "up":
        pre_u = _v(1, 0.08, 0.30, 0.95)
        pre_f = _v(1, 0.06, 0.38, 0.92)
        show_u = _v(1, 0.05, 0.99, 0.10)
        show_f = _v(1, 0.04, 0.99, 0.10)
        acc_u = _v(1, 0.14, 0.98, 0.08)
        acc_f = _v(1, 0.12, 0.99, 0.06)
        seq = [(pre_u, pre_f), (show_u, show_f), (acc_u, acc_f), (pre_u, pre_f)]
        for k, (up, fo) in enumerate(seq):
            put(k, 1, up, fo)
    elif key == "bent":
        pre_u = _v(1, 0.08, -0.99, 0.08)
        pre_f = _v(1, -0.02, -0.65, 0.76)
        show_u = _v(1, 0.08, -0.97, 0.20)
        show_f = _v(1, -0.05, 0.25, 0.97)
        acc_f = _v(1, -0.05, 0.38, 0.92)
        palm = (-1.0, 0.0, 0.0)
        put(0, 1, pre_u, pre_f, palm=palm)
        put(1, 1, show_u, show_f, palm=palm)
        put(2, 1, show_u, acc_f, palm=palm)
        put(3, 1, pre_u, pre_f, palm=palm)
    elif key == "cross":
        for s in (1, -1):
            pre_u = _v(s, -0.15, -0.88, 0.45)
            pre_f = _v(s, -0.55, 0.15, 0.82)
            show_u = _v(s, -0.42, -0.78, 0.46)
            show_f = _v(s, -0.94, 0.22, 0.26 if s > 0 else 0.08)
            acc_u = _v(s, -0.44, -0.76, 0.48)
            acc_f = _v(s, -0.96, 0.18, 0.22 if s > 0 else 0.04)
            seq = [(pre_u, pre_f), (show_u, show_f), (acc_u, acc_f), (pre_u, pre_f)]
            for k, (up, fo) in enumerate(seq):
                put(k, s, up, fo)
            set_fingers(s, [0.35, 0.35, 0.35, 0.35], 0.3)
    elif key == "wave":
        up = _v(1, 0.80, 0.35, 0.30)
        fs = [
            _v(1, 0.55, 0.80, 0.20), _v(1, 0.15, 0.97, 0.18),
            _v(1, -0.25, 0.94, 0.22), _v(1, 0.55, 0.80, 0.20),
        ]
        for k in range(4):
            put(k, 1, up, fs[k], hand=fs[k], palm=(0.0, 0.0, 1.0))
        set_fingers(1, [-0.12, -0.12, -0.12, -0.12], -0.05)
    elif key == "point":
        pre_u = _v(1, 0.25, -0.55, 0.80)
        pre_f = _v(1, 0.25, -0.45, 0.86)
        show_u = _v(1, 0.25, 0.03, 0.97)
        show_f = _v(1, 0.25, 0.03, 0.97)
        acc_u = _v(1, 0.25, 0.10, 0.96)
        acc_f = _v(1, 0.25, 0.08, 0.96)
        seq = [(pre_u, pre_f), (show_u, show_f), (acc_u, acc_f), (pre_u, pre_f)]
        for k, (up, fo) in enumerate(seq):
            put(k, 1, up, fo, hand=fo, palm=(0.0, -1.0, 0.0))
        set_fingers(1, [-0.15, 0.9, 0.9, 0.9], 0.85)
    elif key == "hold":
        for s in (1, -1):
            pre_u = _v(s, -0.15, -0.88, 0.42)
            pre_f = _v(s, -0.45, 0.18, 0.87)
            show_u = _v(s, -0.25, -0.78, 0.57)
            show_f = _v(s, -0.65, 0.35, 0.67)
            acc_u = _v(s, -0.25, -0.74, 0.62)
            acc_f = _v(s, -0.68, 0.42, 0.60)
            seq = [(pre_u, pre_f), (show_u, show_f), (acc_u, acc_f), (pre_u, pre_f)]
            for k, (up, fo) in enumerate(seq):
                put(k, s, up, fo)
            set_fingers(s, [0.45, 0.45, 0.45, 0.45], 0.5)
    return frames


def _nudge_vec(vec, measured, view, weight):
    vec = _unit(vec)
    m = np.asarray(measured, dtype=float)
    if m.shape != (2,) or not np.all(np.isfinite(m)):
        return vec
    if view == "front":
        cand = _unit(np.array([vec[0] * (1.0 - weight) + m[0] * weight,
                               vec[1] * (1.0 - weight) + m[1] * weight, vec[2]]))
        limit = math.radians(30.0)
    else:
        cand = _unit(np.array([vec[0], vec[1] * (1.0 - weight) + m[1] * weight, vec[2]]))
        limit = math.radians(24.0)
    ang = _angle3(vec, cand)
    if ang > limit:
        axis = np.cross(vec, cand)
        if float(np.linalg.norm(axis)) > 1e-8:
            cand = _rot_axis(_unit(axis), limit) @ vec
        else:
            cand = vec
    return cand


def _measured(sample, side, view):
    u = np.asarray(sample["u"], dtype=float)
    f = np.asarray(sample["f"], dtype=float)
    if view == "front" and int(sample.get("side", side)) != side:
        u = np.array([-u[0], u[1]])
        f = np.array([-f[0], f[1]])
    return u, f


def _apply_ref(target, side, samples):
    up = _unit(np.asarray(target["upper"], dtype=float))
    fo = _unit(np.asarray(target["fore"], dtype=float))
    up0 = up.copy()
    fo0 = fo.copy()
    changed = False
    for sample in samples[:3]:
        view = sample.get("view", "front")
        u2, f2 = _measured(sample, side, view)
        cand_u = _nudge_vec(up, u2, view, 0.32)
        cand_f = _nudge_vec(fo, f2, view, 0.32)
        if float(np.dot(cand_u, up0)) < 0.55 or float(np.dot(cand_f, fo0)) < 0.55:
            continue
        if _angle3(cand_u, cand_f) > math.radians(172.0):
            continue
        up, fo = cand_u, cand_f
        changed = True
    if not changed:
        return target, False
    result = dict(target)
    result["upper"] = up
    result["fore"] = fo
    return result, True


def _arm_frames_with_ref(key, ref, sides):
    frames = _arm_action_frames(key, sides)
    applied = False
    used = []
    confs = []
    if ref:
        single = len(sides) == 1
        for frame in frames:
            for side in list(frame["arms"].keys()):
                samples = ref if single else [r for r in ref if r.get("side") == side]
                if not samples:
                    continue
                new_target, ok = _apply_ref(frame["arms"][side], side, samples)
                if ok:
                    frame["arms"][side] = new_target
                    applied = True
        if applied:
            seen = set()
            for sample in ref:
                cell = tuple(sample.get("cell", ()))
                if cell and cell not in seen:
                    seen.add(cell)
                    used.append(list(cell))
                    confs.append(float(sample.get("conf", 0.0)))
            if not confs:
                confs = [0.0]
    return frames, applied, used, confs


def add_gestures(doc, base, pack, sheet, layout) -> None:
    """在 doc 末尾追加 9 个手势和 9 个手臂动作，保留已有动画与访问器。"""
    if layout not in ("atlas126", "legacy108"):
        raise ValueError(f"未知人物设定图布局 {layout!r}。")
    if not isinstance(doc, dict) or not isinstance(doc.get("nodes"), list):
        raise ValueError("人物模型缺少节点数据。")
    rig = _Rig(doc)
    img = None
    try:
        import cv2
        cv2.setNumThreads(1)
        raw = cv2.imread(str(Path(sheet)))
        if raw is not None:
            img = raw[:, :, ::-1].copy()
    except Exception:
        img = None
    gesture_samples = _sample_gestures(img, layout) if img is not None else [None] * 9
    if img is not None:
        if layout == "atlas126":
            arm_samples = _sample_pose_atlas(img)
            legacy_skipped = 0
        else:
            arm_samples, legacy_skipped = _sample_pose_legacy(img)
    else:
        arm_samples = ([[] for _ in range(9)] if layout == "atlas126"
                       else {key: [] for key, _, _ in ARMS})
        legacy_skipped = 12 if layout == "legacy108" else 0

    existing = {}
    for anim in doc.get("animations", []):
        if not isinstance(anim, dict):
            continue
        name = anim.get("name")
        if isinstance(name, str) and name:
            existing.setdefault(name, anim)
        extras = anim.get("extras")
        if isinstance(extras, dict):
            key = extras.get("key")
            if isinstance(key, str) and key:
                existing.setdefault(key, anim)
    doc.setdefault("animations", [])

    def keep_existing(display, stable_id):
        anim = existing.get(display) or existing.get(stable_id)
        if anim is None:
            return False
        extras = anim.get("extras")
        if not isinstance(extras, dict):
            extras = {}
            anim["extras"] = extras
        if not extras.get("key"):
            extras["key"] = stable_id
        if isinstance(anim.get("name"), str) and anim["name"] != display:
            anim["name"] = display
        existing[display] = anim
        existing[stable_id] = anim
        return True
    time_acc = None

    def ensure_time():
        nonlocal time_acc
        if time_acc is None:
            time_acc = _add_accessor(
                doc, pack, np.array([0.0, 1.0, 2.0, 3.0], dtype="<f4"), "SCALAR", bounds=True
            )
        return time_acc

    added = 0
    refs = 0
    for i, spec in enumerate(GESTURES):
        stable_id = spec["name"]
        sample = gesture_samples[i] if i < 9 else None
        if sample:
            preset_c = [float(v) for v in spec["curls"]]
            preset_t = float(spec["thumb"])
            weight = float(np.clip(0.62 + 0.28 * float(sample["conf"]), 0.62, 0.90))
            curls = [_blend_curl(sample["curls"][j], preset_c[j], weight) for j in range(4)]
            thumb = _blend_curl(sample["thumb"], preset_t, weight)
            source, origin = "参考", "reference"
            extras = {
                "key": stable_id, "source": source, "origin": origin, "category": "gesture",
                "label": spec["label"],
                "cells": [list(c) for c in sample["cells"]],
                "confidence": round(float(sample["conf"]), 3),
                "note": "每指仅2节骨骼，按MediaPipe总弯曲角近似分配，无法精确反推三节指骨",
            }
        else:
            curls = list(spec["curls"])
            thumb = float(spec["thumb"])
            source, origin = "预设", "preset"
            extras = {
                "key": stable_id, "source": source, "origin": origin, "category": "gesture",
                "label": spec["label"],
                "note": "每指仅2节骨骼，按动作意图近似预设，无法精确反推三节指骨",
            }
        display = _display_name(extras)
        if keep_existing(display, stable_id):
            continue
        frames = _gesture_frames(spec, curls, thumb)
        anim = _append_animation(doc, pack, rig, display, frames, extras, ensure_time())
        if anim is not None:
            existing[display] = anim
            existing[stable_id] = anim
            added += 1
            if origin == "reference":
                refs += 1

    for idx, (key, stable_id, label) in enumerate(ARMS):
        if layout == "atlas126":
            ref = arm_samples[idx] if idx < len(arm_samples) else []
        else:
            ref = arm_samples.get(key, [])
        sides = [1, -1] if key in ("cross", "hold") else [1]
        frames, applied, used, confs = _arm_frames_with_ref(key, ref, sides)
        extras = {
            "key": stable_id,
            "source": "参考" if applied else "预设",
            "origin": "reference" if applied else "preset",
            "category": "arm",
            "label": label,
            "note": "MediaPipe Pose 关节方向约束到动作幅度" if applied
                    else "识别不足，按动作方向与幅度约束预设",
        }
        if applied and used:
            extras["cells"] = used
            extras["confidence"] = round(float(np.mean(confs)), 3)
        if layout == "legacy108" and legacy_skipped:
            extras["skipped"] = int(legacy_skipped)
        display = _display_name(extras)
        if keep_existing(display, stable_id):
            continue
        anim = _append_animation(doc, pack, rig, display, frames, extras, ensure_time())
        if anim is not None:
            existing[display] = anim
            existing[stable_id] = anim
            added += 1
            if applied:
                refs += 1
    print(f"已追加 {added} 个动作（参考 {refs} 个、预设 {added - refs} 个）。", flush=True)
