"""用设定图拟合中性人物模板，运行时只依赖 Python，不再调用 Blender。"""

import argparse
import gzip
import importlib.util
import json
import os
import struct
import sys
from pathlib import Path

# 仅在本机运行的角色建模器子进程内固定数值库线程数，保证跨进程拟合结果一致。
for _key in (
    "OMP_NUM_THREADS",
    "OPENBLAS_NUM_THREADS",
    "MKL_NUM_THREADS",
    "TF_NUM_INTEROP_THREADS",
    "TF_NUM_INTRAOP_THREADS",
):
    os.environ[_key] = "1"

import numpy as np

HERE = Path(__file__).resolve().parent
FACE = "Character_Face"
TEXTURES = ("face", "cloth", "surface")
NORMAL = "cloth_normal"
# 四档造型精细度：分辨率倍数、布纹法线强度与平滑遍数、贴图锐化量。缺省等于 medium（保持旧产物）。
DETAILS = ("low", "medium", "high", "ultra")
DETAIL_SCALE = {"low": 0.5, "medium": 1.0, "high": 1.25, "ultra": 1.5}
DETAIL_NORMAL = {
    "low": (0.10, 3),
    "medium": (0.18, 2),
    "high": (0.28, 1),
    "ultra": (0.38, 1),
}
DETAIL_SHARPEN = {"low": 0.0, "medium": 0.0, "high": 0.25, "ultra": 0.45}
PIGMENT = {
    "Skin": "skin",
    "Hair": "hair",
    "Hair strands": "hair",
    "Temple wisps": "hair",
    "Hair highlights": "highlight",
    "Concha": "shadow",
    "Panel": "fabric",
    "PipedEdge": "trim",
    "Binding": "lining",
    "Lining": "lining",
    "Slipper": "shoes",
    "Twill": "trousers",
    "Undershirt": "shirt",
}
WIDTH = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT2": 4, "MAT3": 9, "MAT4": 16}
FORMAT = {5120: "i1", 5121: "u1", 5122: "<i2", 5123: "<u2", 5125: "<u4", 5126: "<f4"}


class Pack:
    """新数据只追加到模板 BIN 末尾并按 4 字节对齐，旧 bufferView 原样保留。"""

    def __init__(self, base):
        self.base = bytes(base)
        self.tail = bytearray()

    def add(self, data):
        self.tail += b"\0" * (-(len(self.base) + len(self.tail)) % 4)
        start = len(self.base) + len(self.tail)
        self.tail += data
        return start

    def blob(self):
        return self.base + self.tail


def unpack(raw):
    """拆出 GLB 的 JSON 和 BIN，返回的 BIN 不含块头。"""
    magic, version = struct.unpack_from("<4sI", raw)
    if magic != b"glTF" or version != 2:
        raise ValueError("人物模板不是 GLB 2.0 文件。")
    doc, base, at = None, bytearray(), 12
    while at < len(raw):
        size, kind = struct.unpack_from("<I4s", raw, at)
        at += 8
        if kind == b"JSON":
            doc = json.loads(raw[at : at + size])
        elif kind == b"BIN\0":
            base += raw[at : at + size]
        at += size
    if doc is None or not base:
        raise ValueError("人物模板缺少 JSON 或 BIN 数据块。")
    return doc, bytes(base)


def part(doc, base, piece, dtype, width):
    view = doc["bufferViews"][piece["bufferView"]]
    offset = view.get("byteOffset", 0) + piece.get("byteOffset", 0)
    return np.frombuffer(base, dtype, piece["count"] * width, offset).reshape(piece["count"], width)


def read(doc, base, index):
    """读出一个 accessor，稀疏数据先展开成稠密数组。"""
    a = doc["accessors"][index]
    width, dtype = WIDTH[a["type"]], np.dtype(FORMAT[a["componentType"]])
    if "bufferView" in a:
        v = doc["bufferViews"][a["bufferView"]]
        view = np.ndarray(
            (a["count"], width),
            dtype,
            base,
            v.get("byteOffset", 0) + a.get("byteOffset", 0),
            (v.get("byteStride", width * dtype.itemsize), dtype.itemsize),
        )
        values = view.astype(np.float64)
    else:
        values = np.zeros((a["count"], width))
    if "sparse" in a:
        s = a["sparse"]
        rows = part(doc, base, s["indices"], np.dtype(FORMAT[s["indices"]["componentType"]]), 1)
        values[rows[:, 0]] = part(doc, base, s["values"], dtype, width)
    return values


def texture(image):
    name = image.get("name", "").lower().removesuffix(".png")
    return name if name in TEXTURES else None


def restore(doc, base, pack, model):
    """按占位坐标反解顶点序号，把真实几何写进新建的 accessor，不碰可能被复用的旧数据。"""
    vertices = np.asarray(model["vertices"], dtype=np.float64)
    coords = np.asarray(model["uv"], dtype=np.float64) * [1, -1] + [0, 1]
    morph = {name: np.asarray(delta, dtype=np.float64) for name, delta in model["morph"].items()}
    normals = np.zeros_like(vertices)
    plan, checked, seen, found = [], {}, set(), False

    def store(values, component):
        values = np.ascontiguousarray(values, dtype=FORMAT[component])
        offset = pack.add(values.tobytes())
        doc["bufferViews"].append({"buffer": 0, "byteOffset": offset, "byteLength": values.nbytes})
        doc["accessors"].append(
            {
                "bufferView": len(doc["bufferViews"]) - 1,
                "componentType": component,
                "count": len(values),
                "type": "VEC%d" % values.shape[1],
                "min": values.min(axis=0).tolist(),
                "max": values.max(axis=0).tolist(),
            }
        )
        index = len(doc["accessors"]) - 1
        checked[index] = values
        return index

    for mesh in doc.get("meshes", []):
        if mesh.get("name") != FACE:
            continue
        found = True
        names = mesh.get("extras", {}).get("targetNames")
        if not names:
            raise ValueError("人物模板的脸部网格缺少形态键名称。")
        for prim in mesh["primitives"]:
            if prim.get("mode", 4) != 4 or len(prim.get("targets", [])) != len(names):
                raise ValueError("人物模板的脸部网格不是带同名形态键的三角形列表。")
            point = read(doc, base, prim["attributes"]["POSITION"])
            grid = np.rint(point[:, :2] * 32)
            if np.abs(point[:, :2] * 32 - grid).max(initial=0) > 1e-3 or np.any(point[:, 2]):
                raise ValueError("人物模板的脸部顶点不是占位坐标。")
            rows = (grid[:, 0] + 32 * grid[:, 1]).astype(np.int64)
            if len(rows) and not (0 <= rows.min() and rows.max() < len(vertices)):
                raise ValueError("人物模板的脸部顶点序号越界。")
            if "indices" in prim:
                index = read(doc, base, prim["indices"])[:, 0].astype(np.int64)
            else:
                index = np.arange(len(rows))
            if len(index) % 3 or (len(index) and not (0 <= index.min() and index.max() < len(rows))):
                raise ValueError("人物模板的脸部三角形索引无效。")
            if "TEXCOORD_0" not in prim["attributes"]:
                raise ValueError("人物模板的脸部网格缺少 UV。")
            xyz = vertices[rows]
            a, b, c = (xyz[index[k::3]] for k in range(3))
            face = np.cross(b - a, c - a)
            # 按顶点序号跨材质片累加叉积，材质交界处的法线保持连续。
            for corner in range(3):
                np.add.at(normals, rows[index[corner::3]], face)
            seen.update(rows.tolist())
            plan.append((prim, rows, names))
    if not found:
        raise ValueError(f"人物模板缺少 {FACE} 网格。")
    used = {int(i) for face in model["faces"] for i in face}
    if seen != used:
        raise ValueError(f"脸部顶点与模板不一致，缺少 {len(used - seen)} 个，多出 {len(seen - used)} 个。")
    length = np.linalg.norm(normals, axis=1)
    ok = np.isfinite(length) & (length > 1e-18)
    normals[ok] /= length[ok, None]
    normals[~ok] = [0.0, 0.0, 1.0]
    for prim, rows, names in plan:
        prim["attributes"]["POSITION"] = store(vertices[rows], 5126)
        prim["attributes"]["TEXCOORD_0"] = store(coords[rows], 5126)
        prim["attributes"]["NORMAL"] = store(normals[rows], 5126)
        for target, name in zip(prim["targets"], names):
            if name not in morph:
                raise ValueError(f"设定图结果缺少 {name} 形态键。")
            target["POSITION"] = store(morph[name][rows], 5126)
            target.pop("NORMAL", None)
    return len(seen), checked


def append_data(doc, pack, values, component, kind, bounds=False):
    """把新属性写入 BIN 末尾并登记 accessor，不改模板原有数据。"""
    data = np.ascontiguousarray(values, dtype=FORMAT[component])
    doc["bufferViews"].append({"buffer": 0, "byteOffset": pack.add(data.tobytes()), "byteLength": data.nbytes})
    accessor = {
        "bufferView": len(doc["bufferViews"]) - 1,
        "componentType": component,
        "count": len(data),
        "type": kind,
    }
    if bounds:
        accessor["min"] = data.min(axis=0).tolist()
        accessor["max"] = data.max(axis=0).tolist()
    doc["accessors"].append(accessor)
    return len(doc["accessors"]) - 1


def add_hair_primitive(doc, pack, mesh, material_name, positions, normals, uvs, indices, head):
    """给 Character_Coiffure 追加同材质的蒙皮图元，仍只受 Head 骨骼控制。"""
    materials = {item.get("name"): index for index, item in enumerate(doc["materials"])}
    if material_name not in materials:
        raise ValueError(f"人物模板缺少 {material_name} 材质。")
    positions = np.asarray(positions, dtype=np.float64)
    normals = np.asarray(normals, dtype=np.float64)
    lengths = np.linalg.norm(normals, axis=1)
    normals = normals / np.maximum(lengths, 1e-9)[:, None]
    joints = np.zeros((len(positions), 4), dtype=np.uint8)
    joints[:, 0] = head
    weights = np.zeros((len(positions), 4), dtype=np.float32)
    weights[:, 0] = 1.0
    attributes = {
        "POSITION": append_data(doc, pack, positions.astype(np.float32), 5126, "VEC3", True),
        "NORMAL": append_data(doc, pack, normals.astype(np.float32), 5126, "VEC3"),
        "TEXCOORD_0": append_data(doc, pack, np.asarray(uvs, dtype=np.float32), 5126, "VEC2"),
        "JOINTS_0": append_data(doc, pack, joints, 5121, "VEC4"),
        "WEIGHTS_0": append_data(doc, pack, weights, 5126, "VEC4"),
    }
    mesh["primitives"].append(
        {
            "attributes": attributes,
            "indices": append_data(doc, pack, np.asarray(indices, dtype=np.uint16), 5123, "SCALAR"),
            "material": materials[material_name],
        }
    )


def shell_grid(doc, base, mesh):
    """找出头发材质里包住头顶的外层发壳网格，返回行数、列数和顶点网格。"""
    materials = {item.get("name"): index for index, item in enumerate(doc["materials"])}
    hair = next(
        (item for item in mesh["primitives"] if item.get("material") == materials.get("Hair")),
        None,
    )
    if hair is None:
        raise ValueError("人物模板的 Character_Coiffure 缺少 Hair 图元。")
    positions = read(doc, base, hair["attributes"]["POSITION"])
    if "indices" in hair:
        indices = read(doc, base, hair["indices"])[:, 0].astype(np.int64)
    else:
        indices = np.arange(len(positions), dtype=np.int64)
    triangles = indices.reshape(-1, 3)
    parent = list(range(len(positions)))

    def find(node):
        while parent[node] != node:
            parent[node] = parent[parent[node]]
            node = parent[node]
        return node

    for a, b, c in triangles:
        ra, rb, rc = find(int(a)), find(int(b)), find(int(c))
        if rb != ra:
            parent[rb] = ra
        if rc != ra:
            parent[find(int(rc))] = find(int(ra))
    groups = {}
    for vertex in range(len(positions)):
        groups.setdefault(find(vertex), []).append(vertex)
    group = max(groups.values(), key=len)
    start = group[0]
    if group[-1] - start + 1 != len(group) or len(group) < 256:
        raise ValueError("人物模板的外层发壳顶点不连续。")
    hits = triangles[(triangles == start).any(axis=1)]
    pair = hits[(hits == start + 1).any(axis=1)]
    if len(pair) != 1:
        raise ValueError("人物模板的外层发壳不是规则网格。")
    other = [int(value) for value in pair[0] if int(value) not in (start, start + 1)]
    width = other[0] - (start + 1)
    if width < 8 or len(group) % width:
        raise ValueError("人物模板的外层发壳网格尺寸无效。")
    rows = len(group) // width
    if rows < 16:
        raise ValueError("人物模板的外层发壳网格行数不足。")
    return rows, width, positions[group].reshape(rows, width, 3)


def lengthen_hair(doc, base, pack, model):
    """把 casual-1 模板后侧下缘发壳接成齐肩波波头，保留原发丝、UV 与骨架。"""
    mesh = next((item for item in doc.get("meshes", []) if item.get("name") == "Character_Coiffure"), None)
    if mesh is None:
        raise ValueError("人物模板缺少 Character_Coiffure 网格。")
    rows, width, grid = shell_grid(doc, base, mesh)
    mesh_node = next((item for item in doc["nodes"] if item.get("mesh") == doc["meshes"].index(mesh)), None)
    if mesh_node is None or "skin" not in mesh_node:
        raise ValueError("Character_Coiffure 没有绑定骨架。")
    skin = doc["skins"][mesh_node["skin"]]
    head = next(
        (index for index, joint in enumerate(skin["joints"]) if doc["nodes"][joint].get("name") == "Head"),
        None,
    )
    if head is None:
        raise ValueError("人物模板缺少 Head 骨骼。")

    zc, y_top = -0.020, 1.585
    theta_front, hem_limit = 58.0, 302.0
    rz_front, rz_back, hem_y = 0.086, 0.124, 1.416
    face_width = float(np.abs(np.asarray(model["vertices"], dtype=np.float64)[:, 0]).max())
    radius = max(0.106, face_width + 0.032)

    column_angles = np.zeros(width)
    for column in range(width):
        points = grid[1 : min(rows - 1, 25), column][:, [0, 2]] - [0.0, zc]
        unit = points / np.maximum(np.linalg.norm(points, axis=1, keepdims=True), 1e-9)
        direction = unit.mean(axis=0)
        column_angles[column] = (np.degrees(np.arctan2(direction[0], direction[1])) + 360.0) % 360.0
    ring = []
    for column in range(width):
        values = grid[:, column, 1]
        for row in range(1, rows):
            low, high = float(values[row - 1]), float(values[row])
            if low <= y_top <= high and high > low:
                t = (y_top - low) / (high - low)
                point = grid[row - 1, column] + (grid[row, column] - grid[row - 1, column]) * t
                ring.append((float(column_angles[column]), float(point[0]), float(point[2])))
                break
    ring.sort()
    if len(ring) < width // 2 or ring[0][0] > theta_front or ring[-1][0] < hem_limit:
        raise ValueError("人物模板的外层发壳找不到后侧上沿，无法生成垂坠发片。")
    ring_angles = np.array([item[0] for item in ring])
    ring_x = np.array([item[1] for item in ring])
    ring_z = np.array([item[2] for item in ring])

    def surface(theta, level):
        radians = np.radians(theta)
        sn, cs = np.sin(radians), np.cos(radians)
        xt = float(np.interp(theta % 360.0, ring_angles, ring_x))
        zt = float(np.interp(theta % 360.0, ring_angles, ring_z))
        vx, vz = xt, zt - zc
        length = max(1e-9, np.hypot(vx, vz))
        xt -= vx / length * 0.003
        zt -= vz / length * 0.003
        depth = rz_front if cs >= 0 else rz_back
        xh = radius * np.sign(sn) * abs(sn) ** 0.92 if abs(sn) > 1e-9 else 0.0
        zh = zc + depth * cs
        yh = hem_y + 0.030 * max(0.0, cs) ** 1.5
        ease = 1.0 - (1.0 - level) ** 1.6
        return np.array(
            [
                xt + (xh - xt) * ease,
                y_top + (yh - y_top) * level,
                zt + (zh - zt) * ease,
            ]
        )

    segments, steps = 61, 14
    thetas = np.linspace(theta_front, hem_limit, segments)
    outer = np.zeros((steps + 1, segments, 3))
    inner = np.zeros_like(outer)
    outer_normals = np.zeros_like(outer)
    inner_normals = np.zeros_like(outer)
    for column, theta in enumerate(thetas):
        edge = min(theta - theta_front, hem_limit - theta)
        taper = min(1.0, max(0.0, edge / 12.0))
        taper = 0.22 + 0.78 * taper * taper * (3.0 - 2.0 * taper)
        for row in range(steps + 1):
            level = row / steps
            point = surface(theta, level)
            vx, vz = point[0], point[2] - zc
            length = max(1e-9, np.hypot(vx, vz))
            normal = np.array([vx / length, 0.0, vz / length])
            thickness = 0.016 * taper * (0.15 + 0.85 * level * level)
            outer[row, column] = point
            outer_normals[row, column] = normal
            inner[row, column] = point - normal * thickness + [0.0, 0.005 * level**4 * taper, 0.0]
            inner_normals[row, column] = -normal

    outer_faces, inner_faces, rim_faces, right_faces, left_faces = [], [], [], [], []
    for row in range(steps):
        for column in range(segments - 1):
            a = row * segments + column
            b = (row + 1) * segments + column
            c = row * segments + column + 1
            d = (row + 1) * segments + column + 1
            outer_faces += [(a, b, c), (b, d, c)]
    offset = (steps + 1) * segments
    for row in range(steps):
        for column in range(segments - 1):
            a = offset + row * segments + column
            b = offset + (row + 1) * segments + column
            c = offset + row * segments + column + 1
            d = offset + (row + 1) * segments + column + 1
            inner_faces += [(a, c, b), (b, c, d)]
    for column in range(segments - 1):
        o0 = steps * segments + column
        o1 = steps * segments + column + 1
        i0 = offset + steps * segments + column
        i1 = offset + steps * segments + column + 1
        rim_faces += [(o0, i0, o1), (o1, i0, i1)]
    for row in range(steps):
        for column, target in ((0, right_faces), (segments - 1, left_faces)):
            o0 = row * segments + column
            o1 = (row + 1) * segments + column
            i0 = offset + row * segments + column
            i1 = offset + (row + 1) * segments + column
            if column == 0:
                target += [(o0, i0, o1), (o1, i0, i1)]
            else:
                target += [(o0, o1, i0), (i0, o1, i1)]
    shell_positions = np.concatenate([outer.reshape(-1, 3), inner.reshape(-1, 3)])
    shell_normals = np.concatenate([outer_normals.reshape(-1, 3), inner_normals.reshape(-1, 3)])
    grid_u = np.tile(np.linspace(0.0, 1.0, segments), steps + 1)
    grid_v = np.repeat(np.linspace(1.0, 0.0, steps + 1), segments)
    shell_uv = np.tile(np.column_stack([grid_u, grid_v]), (2, 1))
    shell_indices = [value for face in outer_faces + inner_faces + rim_faces + right_faces + left_faces for value in face]
    add_hair_primitive(doc, pack, mesh, "Hair", shell_positions, shell_normals, shell_uv, shell_indices, head)

    tube = {"Hair strands": ([], [], [], []), "Hair highlights": ([], [], [], [])}
    tube_count, tube_rings = 30, 12
    left_angle, right_angle = theta_front + 5.0, hem_limit - 5.0
    corners = ((1, 1), (-1, 1), (-1, -1), (1, -1))
    for index in range(tube_count):
        theta0 = left_angle + (right_angle - left_angle) * (
            index + 0.5 + 0.22 * np.sin(index * 2.1 + 0.4)
        ) / tube_count
        end = float(np.clip(0.90 + 0.07 * np.sin(index * 1.73 + 0.4), 0.86, 0.99))
        drift = 3.0 * np.sin(index * 1.27 + 0.8)
        name = "Hair highlights" if index % 4 == 1 else "Hair strands"
        positions, normals, uvs, indices = [], [], [], []

        def path(level):
            return theta0 + drift * np.sin(np.pi * level)

        for ring_index in range(tube_rings):
            level = 0.04 + (end - 0.04) * ring_index / (tube_rings - 1)
            theta = path(level)
            point = surface(theta, level)
            low_level, high_level = max(0.0, level - 0.004), min(1.0, level + 0.004)
            tangent = surface(path(high_level), high_level) - surface(path(low_level), low_level)
            tangent /= max(1e-9, np.linalg.norm(tangent))
            vx, vz = point[0], point[2] - zc
            length = max(1e-9, np.hypot(vx, vz))
            normal = np.array([vx / length, 0.0, vz / length])
            side = np.cross(tangent, normal)
            side /= max(1e-9, np.linalg.norm(side))
            tube_radius = 0.0019 * (0.55 + 0.55 * np.sin(np.pi * level) ** 0.7) * (
                1.0 - 0.55 * max(0.0, (level - 0.72) / 0.28) ** 1.5
            )
            tube_radius = max(0.0006, float(tube_radius))
            center = point + normal * tube_radius * 0.45
            for corner, (a, b) in enumerate(corners):
                positions.append(center + normal * (a * tube_radius) + side * (b * tube_radius))
                direction = normal * a + side * b
                normals.append(direction / max(1e-9, np.linalg.norm(direction)))
                uvs.append((corner / 4.0, 1.0 - ring_index / (tube_rings - 1)))
        for row in range(tube_rings - 1):
            for corner in range(4):
                following = (corner + 1) % 4
                a = row * 4 + corner
                b = row * 4 + following
                c = (row + 1) * 4 + corner
                d = (row + 1) * 4 + following
                indices += [a, b, c, b, d, c]
        base_corner = (tube_rings - 1) * 4
        indices += [base_corner, base_corner + 1, base_corner + 2, base_corner, base_corner + 2, base_corner + 3]
        start = len(tube[name][0])
        tube[name][0].extend(positions)
        tube[name][1].extend(normals)
        tube[name][2].extend(uvs)
        tube[name][3].extend(start + value for value in indices)
    for name, (positions, normals, uvs, indices) in tube.items():
        if positions:
            add_hair_primitive(doc, pack, mesh, name, positions, normals, uvs, indices, head)
    return len(shell_positions) + sum(len(value[0]) for value in tube.values())


def encode_png(rgb):
    """把 RGB uint8 图像写成 PNG，建模器无需额外图像编码库。"""
    import zlib

    height, width, channels = rgb.shape
    if channels != 3:
        raise ValueError("PNG 需要 RGB 三通道。")
    raw = bytearray()
    for row in rgb:
        raw.append(0)
        raw.extend(np.ascontiguousarray(row, dtype=np.uint8).tobytes())

    def chunk(kind, body):
        return (
            struct.pack(">I", len(body))
            + kind
            + body
            + struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF)
        )

    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", header)
        + chunk(b"IDAT", zlib.compress(bytes(raw), 9))
        + chunk(b"IEND", b"")
    )


def detail_normal(detail):
    """返回 (强度, 平滑遍数)；未指定或 medium 沿用旧的 0.18 / 2 遍。"""
    if detail is None:
        detail = "medium"
    if detail not in DETAIL_NORMAL:
        raise ValueError(f"未知人物精细度 {detail!r}。")
    return DETAIL_NORMAL[detail]


def apply_detail(out, detail):
    """按精细度重采样人物贴图；medium/缺省不改动旧产物。"""
    if detail is None:
        detail = "medium"
    if detail not in DETAILS:
        raise ValueError(f"未知人物精细度 {detail!r}。")
    if detail == "medium":
        return False
    from PIL import Image, ImageFilter

    scale = DETAIL_SCALE[detail]
    sharpen = DETAIL_SHARPEN[detail]
    for name in TEXTURES:
        path = out / f"{name}.png"
        with Image.open(path) as image:
            rgb = image.convert("RGB")
        width = max(64, round(rgb.width * scale))
        height = max(64, round(rgb.height * scale))
        resample = Image.Resampling.LANCZOS if scale < 1 else Image.Resampling.BICUBIC
        sized = rgb.resize((width, height), resample)
        if sharpen > 0:
            sized = sized.filter(ImageFilter.UnsharpMask(radius=1.2, percent=round(sharpen * 100), threshold=2))
        sized.save(path, format="PNG")
    return True


def fabric_normal_png(cloth_png, detail=None):
    """从现有布纹 PNG 生成克制的织物切线空间法线，环绕取样保持接缝连续。"""
    from io import BytesIO

    try:
        from PIL import Image
    except ImportError:
        import cv2 as cv

        decoded = cv.imdecode(np.frombuffer(cloth_png, np.uint8), cv.IMREAD_COLOR)
        if decoded is None:
            raise OSError("cloth.png 无法解码。")
        pixels = decoded[:, :, ::-1].astype(np.float64) / 255.0
    else:
        with Image.open(BytesIO(cloth_png)) as image:
            pixels = np.asarray(image.convert("RGB"), dtype=np.float64) / 255.0
    height = pixels @ np.array([0.299, 0.587, 0.114])
    # 去掉大块明暗和刺绣阴影，只留细织纹起伏；用环绕平均避免贴图边缘出现接缝。
    strength, passes = detail_normal(detail)
    blur = height
    for _ in range(passes):
        blur = sum(
            np.roll(np.roll(blur, dy, 0), dx, 1) for dy in (-1, 0, 1) for dx in (-1, 0, 1)
        ) / 9.0
    height = height - blur
    dx = (np.roll(height, -1, 1) - np.roll(height, 1, 1)) * 0.5
    dy = (np.roll(height, -1, 0) - np.roll(height, 1, 0)) * 0.5
    scale = float(np.percentile(np.hypot(dx, dy), 95))
    if not np.isfinite(scale) or scale < 1e-6:
        scale = 1.0
    # 克制幅度：95% 的像素倾斜约 10°，让布料在光照下有织纹而不改变轮廓和底色；精细度提高时加深法线。
    nx, ny = -strength * dx / scale, strength * dy / scale
    nz = np.ones_like(nx)
    length = np.sqrt(nx * nx + ny * ny + nz * nz)
    normal = np.stack([nx / length, ny / length, nz / length], -1)
    rgb = np.clip(np.rint((normal * 0.5 + 0.5) * 255.0), 0, 255).astype(np.uint8)
    return encode_png(rgb)


def add_fabric_normal(doc, pack, cloth_png, detail=None):
    """追加布纹法线图像和贴图，只绑定 Fabric 材质，不改动原有贴图索引。"""
    material = next((item for item in doc.get("materials", []) if item.get("name") == "Fabric"), None)
    if material is None:
        raise ValueError("人物模板缺少 Fabric 材质。")
    if "normalTexture" in material:
        raise ValueError("人物模板的 Fabric 材质已有法线贴图。")
    if not cloth_png.startswith(b"\x89PNG\r\n\x1a\n"):
        raise OSError("cloth.png 不是 PNG 图片。")
    data = fabric_normal_png(cloth_png, detail)
    doc["bufferViews"].append({"buffer": 0, "byteOffset": pack.add(data), "byteLength": len(data)})
    doc["images"].append(
        {"bufferView": len(doc["bufferViews"]) - 1, "mimeType": "image/png", "name": NORMAL}
    )
    sampler = doc["textures"][0].get("sampler", 0) if doc.get("textures") else 0
    doc["textures"].append({"sampler": sampler, "source": len(doc["images"]) - 1})
    material["normalTexture"] = {"index": len(doc["textures"]) - 1, "scale": 1.0}
    return len(doc["textures"]) - 1


def images(doc, pack, out, detail=None):
    """三张占位贴图换成设定图生成的同名 PNG，再追加 Fabric 织纹法线贴图。"""
    done = 0
    for image in doc.get("images", []):
        name = texture(image)
        if not name:
            continue
        data = (out / f"{name}.png").read_bytes()
        if not data.startswith(b"\x89PNG\r\n\x1a\n"):
            raise OSError(f"{name}.png 不是 PNG 图片。")
        doc["bufferViews"].append({"buffer": 0, "byteOffset": pack.add(data), "byteLength": len(data)})
        image.update(bufferView=len(doc["bufferViews"]) - 1, mimeType="image/png")
        image.pop("uri", None)
        done += 1
    if done != len(TEXTURES) or any("uri" in image for image in doc.get("images", [])):
        raise ValueError("人物模板必须内嵌 face、cloth、surface 三张贴图。")
    add_fabric_normal(doc, pack, (out / "cloth.png").read_bytes(), detail)


def pigments(doc, model):
    """模板里的中性色换成设定图取色，带贴图的材质保持白色系数以免贴图变暗。"""
    done = 0
    for material in doc.get("materials", []):
        key = PIGMENT.get(material.get("name"))
        if not key or key not in model:
            continue
        pbr = material.setdefault("pbrMetallicRoughness", {})
        if "baseColorTexture" in pbr:
            continue
        code = model[key].lstrip("#")
        if len(code) != 6:
            raise ValueError(f"设定图取色 {key}={model[key]} 不是六位十六进制。")
        srgb = [int(code[i : i + 2], 16) / 255 for i in (0, 2, 4)]
        pbr["baseColorFactor"] = [
            c / 12.92 if c < 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in srgb
        ] + [1.0]
        done += 1
    return done


def save(doc, pack):
    """按 GLB 2.0 重新封包，JSON 与 BIN 都补齐到 4 字节。"""
    blob = pack.blob()
    blob += b"\0" * (-len(blob) % 4)
    doc["buffers"][0]["byteLength"] = len(blob)
    text = json.dumps(doc, separators=(",", ":"), ensure_ascii=False).encode()
    text += b" " * (-len(text) % 4)
    head = struct.pack("<4sIII4s", b"glTF", 2, 28 + len(text) + len(blob), len(text), b"JSON")
    return head + text + struct.pack("<I4s", len(blob), b"BIN\0") + blob


def audit(raw, out, checked, detail=None):
    """回读成品，确认新写的 accessor 和贴图逐字节一致。"""
    doc, base = unpack(raw)
    for index, values in checked.items():
        if not np.array_equal(read(doc, base, index), values):
            raise ValueError("人物 GLB 的脸部数据回读不一致。")
    for image in doc["images"]:
        name = texture(image)
        if not name:
            continue
        view = doc["bufferViews"][image["bufferView"]]
        if base[view["byteOffset"] : view["byteOffset"] + view["byteLength"]] != (out / f"{name}.png").read_bytes():
            raise ValueError("人物 GLB 的贴图回读不一致。")
    normal_images = [image for image in doc["images"] if image.get("name") == NORMAL]
    fabric = next((item for item in doc.get("materials", []) if item.get("name") == "Fabric"), None)
    if len(normal_images) != 1 or fabric is None or "normalTexture" not in fabric:
        raise ValueError("人物 GLB 缺少 Fabric 织纹法线贴图。")
    if any(
        "normalTexture" in item for item in doc.get("materials", []) if item.get("name") != "Fabric"
    ):
        raise ValueError("人物 GLB 只允许 Fabric 材质使用法线贴图。")
    view = doc["bufferViews"][normal_images[0]["bufferView"]]
    expected = fabric_normal_png((out / "cloth.png").read_bytes(), detail)
    if base[view["byteOffset"] : view["byteOffset"] + view["byteLength"]] != expected:
        raise ValueError("人物 GLB 的织纹法线贴图回读不一致。")
    normal_texture = fabric["normalTexture"].get("index")
    textures = doc.get("textures", [])
    if not (isinstance(normal_texture, int) and 0 <= normal_texture < len(textures)):
        raise ValueError("人物 GLB 的 Fabric 法线贴图索引无效。")
    source = textures[normal_texture].get("source")
    if source != doc["images"].index(normal_images[0]):
        raise ValueError("人物 GLB 的 Fabric 法线贴图来源不一致。")
    if doc["buffers"][0]["byteLength"] != len(base):
        raise ValueError("人物 GLB 的数据块长度不一致。")


def prepare_legacy(sheet, out, look, style):
    """加载旧版 Blender 目录的 prepare，避免与本文件的模块名冲突。"""
    folder = HERE.parents[1] / "blender" / "character"
    if str(folder) not in sys.path:
        sys.path.insert(0, str(folder))
    spec = importlib.util.spec_from_file_location("blender_character_build", folder / "build.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.prepare(Path(sheet), out, int(look), style)


def local_path():
    """把当前模块目录放到导入路径首位，供 panorama 与动作模块使用。"""
    here = str(HERE)
    if here in sys.path:
        sys.path.remove(here)
    sys.path.insert(0, here)


def build(sheet, out, look, style, layout=None, outfit=0, detail=None, single_portrait=False):
    """layout 有值时按整张设定图取脸和服装，并在成品里追加参考动作片段；single_portrait 用单张定妆图拟合。"""
    sys.dont_write_bytecode = True
    if detail is not None and detail not in DETAILS:
        raise ValueError(f"未知人物精细度 {detail!r}。")
    if single_portrait and layout is not None:
        raise ValueError("单张定妆图模式与设定图版式互斥。")
    if layout is not None:
        if layout not in ("atlas126", "legacy108"):
            raise ValueError(f"未知人物设定图版式 {layout}。")
        outfit = int(0 if outfit is None else outfit)
        limit = 12 if layout == "atlas126" else 4
        if not 0 <= outfit <= limit:
            raise ValueError(f"{layout} 版式的造型编号应为 0 到 {limit}。")
        look, style = 1, "casual"
    elif single_portrait and outfit not in (None, 0):
        raise ValueError("单张定妆图模式不能指定服装编号。")
    elif not single_portrait and outfit not in (None, 0):
        raise ValueError("造型编号仅用于全景设定图。")

    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    local_path()
    if layout is None:
        if single_portrait:
            from single_portrait import fit as fit_portrait

            fit_portrait(Path(sheet), out)
        else:
            prepare_legacy(sheet, out, look, style)
    else:
        from panorama import fit

        fit(Path(sheet), out, layout, outfit)
    model = json.loads((out / "model.json").read_bytes())
    template = HERE / f"{style}-{look}.glb.gz"
    if not template.is_file():
        raise OSError(f"缺少人物模板 {template.name}。")
    doc, base = unpack(gzip.decompress(template.read_bytes()))
    if len(doc.get("buffers", [])) != 1 or "uri" in doc["buffers"][0]:
        raise ValueError("人物模板的数据块必须内嵌在 GLB 中。")
    pack = Pack(base)
    count, checked = restore(doc, base, pack, model)
    apply_detail(out, detail)
    images(doc, pack, out, detail)
    tinted = pigments(doc, model)
    if layout is not None:
        local_path()
        from atlas_motion import add_actions
        from atlas_hands import add_gestures

        add_actions(doc, base, pack, Path(sheet), layout)
        add_gestures(doc, base, pack, Path(sheet), layout)
        if model.get("long_hair"):
            added = lengthen_hair(doc, base, pack, model)
            print(f"已按发长证据补齐齐肩发片，新增 {added} 个发丝顶点。", flush=True)
    elif single_portrait and style == "casual" and look == 1 and model.get("long_hair"):
        # 单张定妆图同样按实测发长补齐齐肩发片；其余造型模板没有对应发壳接口，保持原模板。
        added = lengthen_hair(doc, base, pack, model)
        print(f"已按发长证据补齐齐肩发片，新增 {added} 个发丝顶点。", flush=True)
    level = detail or "medium"
    from master_mesh import apply as apply_master_mesh, build_audit

    mesh_info = apply_master_mesh(doc, pack, model, level, append_data, read)
    draft = save(doc, pack)
    master = build_audit(draft, out, level, model, mesh_info, DETAIL_SCALE[level], unpack, read)
    doc.setdefault("asset", {}).setdefault("extras", {})["masterAudit"] = master
    raw = save(doc, pack)
    audit(raw, out, checked, detail)
    if not 28 < len(raw) < 32 * 1024 * 1024:
        raise ValueError("人物 GLB 超出可导入的 32 MiB 限制。")
    staged = out / "character.glb.part"
    try:
        staged.write_bytes(raw)
        staged.replace(out / "character.glb")
    finally:
        staged.unlink(missing_ok=True)
    print(f"已复原 {count} 个脸部顶点和 {len(checked)} 份数据，替换 3 张贴图，着色 {tinted} 个材质，精细度 {level}。", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sheet", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--look", type=int, choices=(1, 2, 3, 4), required=True)
    parser.add_argument("--style", choices=("casual", "robe"), required=True)
    parser.add_argument("--layout", choices=("atlas126", "legacy108"))
    parser.add_argument("--outfit", type=int, default=0)
    parser.add_argument("--detail", choices=DETAILS, default=None)
    parser.add_argument("--single-portrait", action="store_true")
    args = parser.parse_args()
    try:
        build(**vars(args))
    except (ValueError, OSError, ImportError) as e:
        raise SystemExit(f"建模失败，{e}")


if __name__ == "__main__":
    main()
