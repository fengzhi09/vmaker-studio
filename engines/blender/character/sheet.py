"""Read the 7 × 3 design sheet. All landmark positions use sheet pixels."""

from dataclasses import dataclass
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.spatial import cKDTree


@dataclass
class Template:
    vertices: np.ndarray
    triangles: np.ndarray
    uv: np.ndarray
    mirror: np.ndarray


def template():
    vertices, faces, coords, indices = [], [], [], {}
    for line in Path(__file__).with_name("canonical.obj").read_text().splitlines():
        kind, *fields = line.split()
        if kind == "v":
            vertices.append([float(n) for n in fields])
        if kind == "vt":
            coords.append([float(n) for n in fields])
        if kind == "f":
            face = []
            for field in fields:
                i, j = (int(n) - 1 for n in field.split("/"))
                indices[i] = j
                face.append(i)
            faces.append(face)
    vertices = np.array(vertices)
    mirror = cKDTree(vertices).query(vertices * [-1, 1, 1])[1]
    return Template(
        vertices, np.array(faces), np.array([coords[indices[i]] for i in range(len(vertices))]), mirror
    )


def read_sheet(path):
    with Image.open(path) as image:
        if image.format != "JPEG" or image.size != (5120, 3328):
            raise ValueError("需要一张 5120 × 3328 的 JPEG 人物设定图。")
        return np.asarray(image.convert("RGB"))


def face_cells(sheet):
    import mediapipe as mp

    height, width = sheet.shape[:2]
    marks = {}
    with mp.solutions.face_mesh.FaceMesh(
        static_image_mode=True, max_num_faces=1, refine_landmarks=True, min_detection_confidence=0.34
    ) as mesh:
        for row, (start, stop) in enumerate(((0.39, 0.692), (0.70, 0.997))):
            y, end = round(start * height), round(stop * height)
            for col in range(7):
                left, right = round(col * width / 7), round((col + 1) * width / 7)
                crop = sheet[y:end, left:right]
                result = mesh.process(np.ascontiguousarray(crop))
                if not result.multi_face_landmarks:
                    continue
                points = np.array(
                    [
                        (p.x * (right - left) + left, p.y * (end - y) + y, p.z * (right - left))
                        for p in result.multi_face_landmarks[0].landmark[:468]
                    ]
                )
                span = np.linalg.norm(points[33] - points[263])
                if (
                    70 < span < 650
                    and np.isfinite(points).all()
                    and np.linalg.norm(points[234] - points[454]) > 110
                ):
                    marks[7 * row + col] = points
    return marks


def align(points):
    p = points * [1.0, -1.0, -1.0]
    horizontal = p[454] - p[234]
    up = p[10] - p[152]
    side = np.linalg.norm(horizontal)
    x = horizontal / side
    z = np.cross(x, up)
    z = z / np.linalg.norm(z)
    return ((p - (p[454] + p[234]) / 2) @ np.array([x, np.cross(z, x), z]).T) * 0.145 / side


def register(points, target, anchors):
    a, b = points[anchors], target[anchors]
    p1, p2 = a.mean(axis=0), b.mean(axis=0)
    u, s, v = np.linalg.svd((a - p1).T @ (b - p2))
    return (points - p1) @ (u @ v) * (s.sum() / np.sum((a - p1) ** 2)) + p2


def face_score(points):
    width = np.linalg.norm(points[454] - points[234])
    turn = abs(points[454, 2] - points[234, 2]) / width
    gap = np.linalg.norm(points[13, :2] - points[14, :2]) / width
    return float(turn), float(gap)


def select_faces(marks):
    """Labels can drift by one cell. Select the anchor by actual symmetry and lip separation."""
    scores = {i: face_score(p) for i, p in marks.items()}
    candidates = [i for i, (turn, gap) in scores.items() if turn < 0.42 and gap < 0.043]
    if not candidates or len(marks) < 2:
        raise ValueError("无法辨认闭口正脸和辅助视角，请确认设定图下两排的人脸清晰、分格完整。")
    front = min(candidates, key=lambda i: scores[i][0] + 3 * scores[i][1] + (0.012 if i != 6 else 0.0))
    opened = [i for i, (turn, gap) in scores.items() if turn < 0.46 and gap > 0.042 and i != front]
    mouth = max(opened, key=lambda i: scores[i][1] - 0.12 * scores[i][0], default=None)
    useful = [i for i, (turn, gap) in scores.items() if turn < 0.92 and gap < 0.069 and i != mouth]
    return front, mouth, useful


def swatch(sheet, point, radius=8):
    x, y = np.rint(point[:2]).astype(int)
    x = int(np.clip(x, radius, sheet.shape[1] - 1 - radius))
    y = int(np.clip(y, radius, sheet.shape[0] - 1 - radius))
    return np.median(sheet[y - radius : y + radius, x - radius : x + radius, :], axis=(0, 1))


def palette(sheet, front):
    skin = np.median([swatch(sheet, front[i], 10) for i in (50, 280, 117, 346, 205, 425)], axis=0)
    strand = front[10] - front[152]
    hair = np.median([swatch(sheet, front[10] + strand * s, 17) for s in (0.085, 0.125, 0.16)], axis=0)
    if np.linalg.norm(hair - skin) < 32:
        hair = skin * 0.17
    return skin, hair
