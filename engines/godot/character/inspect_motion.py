"""从 GLB 关节与蒙皮计算动作几何报告，供本机动作抽查使用。"""

from __future__ import annotations

import json
import math
import re
import sys
from pathlib import Path

import numpy as np
from scipy.spatial.transform import Rotation, Slerp

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build import FORMAT, WIDTH, read, unpack  # noqa: E402

MAX_INPUT_BYTES = 32 * 1024 * 1024
MAX_NODES = 512
MAX_JOINTS = 256
MAX_VERTICES = 200_000
MAX_FACES = 300_000
MAX_KEYS = 10_000
MAX_ANIM_CHANNELS = 4_096
MAX_ANIMATIONS = 512
MAX_WEIGHTS_OUTPUT = 1_000_000
MAX_CLIP_SECONDS = 10.0
MAX_PARSED_SECONDS = 20.0
HZ = 120
SEGMENT_SECONDS = 3.0
SEGMENT_ACTIONS = {"crouch": 0, "talk": 1, "raise": 2, "offer": 4, "walk": 5}
CHARACTER_BONES = ("Foot-1", "Foot1", "Hand-1", "Hand1")
GENERIC_BONES = ("Hips", "Foot.L", "Foot.R", "Hand.L", "Hand.R")
CONTACT_OUTFITS = (
    ("trousers", "Character_Trousers", "Twill"),
    ("skirt", "Character_Skirt", "Fabric"),
)


class Reject(Exception):
    """输入不支持或无效，按契约返回 supported:false。"""


def reject(reason: str):
    raise Reject(reason)


def finite_round(value: float, digits: int = 3) -> float:
    if not isinstance(value, (int, float, np.floating)) or not math.isfinite(float(value)):
        reject("检查结果不是有限数")
    result = round(float(value), digits)
    return 0.0 if result == 0 else result


def parse_key(key):
    if not isinstance(key, str) or not key or len(key) > 100:
        reject("不支持的动作编号")
    if key in SEGMENT_ACTIONS:
        return ("segment", SEGMENT_ACTIONS[key] * SEGMENT_SECONDS)
    if key in ("run", "ride"):
        reject("该动作由前端程序生成，不适用于 GLB 几何抽查")
    if key in ("plan", "outfit") or key.startswith("studio:"):
        reject("编辑台计划或换装暂只做画面检查")
    match = re.fullmatch(r"clip:(0|[1-9]\d*)", key)
    if match:
        index = int(match.group(1))
        if index > 9999:
            reject("动作编号超出范围")
        return ("clip", index)
    reject("不支持的动作编号")


def layout_accessor(doc, base, index, max_count, what, types=None, min_count=1):
    accessors = doc.get("accessors")
    if not isinstance(accessors, list):
        reject("访问器数据无效")
    if not isinstance(index, int) or isinstance(index, bool) or index < 0 or index >= len(accessors):
        reject(f"{what}索引无效")
    acc = accessors[index]
    if not isinstance(acc, dict):
        reject(f"{what}数据无效")
    if "sparse" in acc:
        reject("不支持稀疏访问器")
    kind, component, count = acc.get("type"), acc.get("componentType"), acc.get("count")
    if kind not in WIDTH or component not in FORMAT:
        reject(f"{what}类型无效")
    if types is not None and kind not in types:
        reject(f"{what}类型无效")
    if not isinstance(count, int) or isinstance(count, bool) or count < min_count:
        reject("模型数据为空")
    if count > max_count:
        reject("模型数据超过检查上限")
    if "bufferView" not in acc:
        reject(f"{what}缺少数据")
    bv = acc.get("bufferView")
    views = doc.get("bufferViews")
    if not isinstance(views, list) or not isinstance(bv, int) or isinstance(bv, bool) or bv < 0 or bv >= len(views):
        reject(f"{what}数据无效")
    view = views[bv]
    if not isinstance(view, dict) or view.get("buffer", 0) != 0:
        reject(f"{what}数据无效")
    view_offset, view_length = view.get("byteOffset", 0), view.get("byteLength")
    if (
        not isinstance(view_offset, int)
        or isinstance(view_offset, bool)
        or not isinstance(view_length, int)
        or isinstance(view_length, bool)
        or view_offset < 0
        or view_length < 0
        or view_offset + view_length > len(base)
    ):
        reject("GLB 缓冲范围无效")
    width = WIDTH[kind]
    element = width * np.dtype(FORMAT[component]).itemsize
    stride = view.get("byteStride", element)
    if not isinstance(stride, int) or isinstance(stride, bool) or stride < element or stride > 1024:
        reject("GLB 顶点步长无效")
    acc_offset = acc.get("byteOffset", 0)
    if not isinstance(acc_offset, int) or isinstance(acc_offset, bool) or acc_offset < 0:
        reject(f"{what}偏移无效")
    if acc_offset + stride * (count - 1) + element > view_length:
        reject("GLB 访问器越界")
    return acc, width, component, count


def safe_read(doc, base, index, *, max_count, what, types=None, min_count=1):
    acc, width, component, count = layout_accessor(doc, base, index, max_count, what, types, min_count)
    try:
        values = read(doc, base, index)
    except Exception:
        reject("GLB 访问器读取失败")
    if values.shape != (count, width):
        reject(f"{what}数据无效")
    if acc.get("normalized") and component != 5126:
        divisor = {5120: 127.0, 5121: 255.0, 5122: 32767.0, 5123: 65535.0}.get(component)
        if divisor is None:
            reject(f"{what}归一化类型无效")
        values = values / divisor
        if component in (5120, 5122):
            values = np.maximum(values, -1.0)
    return values


def load_glb(raw):
    if len(raw) < 20:
        reject("GLB 文件格式无效")
    try:
        doc, base = unpack(raw)
    except Exception:
        reject("GLB 文件格式无效")
    if not isinstance(doc, dict):
        reject("GLB 文件格式无效")
    nodes = doc.get("nodes")
    if not isinstance(nodes, list) or not nodes:
        reject("GLB 缺少节点")
    if len(nodes) > MAX_NODES:
        reject("模型数据超过检查上限")
    if any(not isinstance(node, dict) for node in nodes):
        reject("节点数据无效")
    return doc, base


def scene_order(doc, nodes):
    scenes = doc.get("scenes")
    if not isinstance(scenes, list) or not scenes or not isinstance(scenes[0], dict):
        reject("场景数据无效")
    roots = scenes[0].get("nodes")
    if not isinstance(roots, list) or not roots:
        reject("场景根节点无效")
    parent = [-2] * len(nodes)
    queue = []
    for root in roots:
        if not isinstance(root, int) or isinstance(root, bool) or root < 0 or root >= len(nodes) or parent[root] != -2:
            reject("场景节点引用无效")
        parent[root] = -1
        queue.append(root)
    order = []
    head = 0
    while head < len(queue):
        index = queue[head]
        head += 1
        order.append(index)
        if len(order) > MAX_NODES:
            reject("模型数据超过检查上限")
        children = nodes[index].get("children", [])
        if children is None:
            children = []
        if not isinstance(children, list):
            reject("节点子项无效")
        for child in children:
            if not isinstance(child, int) or isinstance(child, bool) or child < 0 or child >= len(nodes) or parent[child] != -2:
                reject("场景节点引用无效")
            parent[child] = index
            queue.append(child)
    return order, parent


def pick_skin(doc, nodes):
    skins = doc.get("skins")
    if not isinstance(skins, list) or not skins:
        reject("缺少蒙皮骨架")
    if len(skins) > 64:
        reject("模型数据超过检查上限")
    best = None
    for index, skin in enumerate(skins):
        if not isinstance(skin, dict):
            reject("蒙皮数据无效")
        joints = skin.get("joints")
        if not isinstance(joints, list) or not joints or len(joints) > MAX_JOINTS:
            reject("蒙皮关节数据无效")
        if any(
            not isinstance(joint, int) or isinstance(joint, bool) or joint < 0 or joint >= len(nodes)
            for joint in joints
        ):
            reject("蒙皮关节索引无效")
        if len(set(joints)) != len(joints):
            reject("蒙皮关节重复")
        names = {}
        for joint in joints:
            name = nodes[joint].get("name")
            if isinstance(name, str):
                names.setdefault(name, joint)
        if all(name in names for name in CHARACTER_BONES):
            kind = "character"
        elif all(name in names for name in GENERIC_BONES):
            kind = "generic"
        else:
            continue
        priority = 0 if kind == "character" and skin.get("name") == "Character_Rig" else (1 if kind == "character" else 2)
        candidate = (priority, index, kind, skin, joints, names)
        if best is None or candidate[:2] < best[:2]:
            best = candidate
    if best is None:
        reject("没有受支持的骨架")
    return best[2], best[3], best[4], best[5]


def load_inverse_bind(doc, base, skin, joints):
    if "inverseBindMatrices" not in skin:
        reject("缺少逆绑定矩阵")
    values = safe_read(
        doc,
        base,
        skin.get("inverseBindMatrices"),
        max_count=MAX_JOINTS,
        what="逆绑定矩阵",
        types=("MAT4",),
    )
    if len(values) != len(joints):
        reject("逆绑定矩阵数量不符")
    if not np.all(np.isfinite(values)):
        reject("逆绑定矩阵不是有限数")
    return values.reshape(len(joints), 4, 4).transpose(0, 2, 1)


def node_rest(node):
    if "matrix" in node:
        matrix = node.get("matrix")
        if not isinstance(matrix, list) or len(matrix) != 16 or any(
            not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value)
            for value in matrix
        ):
            reject("节点矩阵无效")
        local = np.array(matrix, dtype=float).reshape(4, 4).T
        return ("matrix", local)

    def vector(key, default, size):
        value = node.get(key, default)
        if not isinstance(value, list) or len(value) != size or any(
            not isinstance(item, (int, float)) or isinstance(item, bool) or not math.isfinite(item)
            for item in value
        ):
            reject("节点变换无效")
        return np.array(value, dtype=float)

    translation = vector("translation", [0, 0, 0], 3)
    rotation = vector("rotation", [0, 0, 0, 1], 4)
    scale = vector("scale", [1, 1, 1], 3)
    norm = float(np.linalg.norm(rotation))
    if norm < 1e-8:
        reject("节点旋转无效")
    return ("trs", (translation, rotation / norm, scale))


def analyze_animation(doc, base, animation):
    if not isinstance(animation, dict):
        reject("动作数据无效")
    channels = animation.get("channels")
    samplers = animation.get("samplers")
    if not isinstance(channels, list) or not isinstance(samplers, list):
        reject("动作数据无效")
    if not channels:
        reject("动作没有轨道")
    if len(channels) > MAX_ANIM_CHANNELS or len(samplers) > MAX_ANIM_CHANNELS:
        reject("模型数据超过检查上限")
    nodes = doc["nodes"]
    channel_list = []
    targets = set()
    sampler_paths = {}
    for channel in channels:
        if not isinstance(channel, dict):
            reject("动作轨道无效")
        sampler = channel.get("sampler")
        target = channel.get("target")
        if not isinstance(sampler, int) or isinstance(sampler, bool) or sampler < 0 or sampler >= len(samplers):
            reject("动作采样器索引无效")
        if not isinstance(target, dict):
            reject("动作目标无效")
        path, node = target.get("path"), target.get("node")
        if path not in ("translation", "rotation", "scale", "weights"):
            reject("动作轨道类型无效")
        if not isinstance(node, int) or isinstance(node, bool) or node < 0 or node >= len(nodes):
            reject("动作目标节点无效")
        key = (node, path)
        if key in targets:
            reject("动作轨道重复")
        targets.add(key)
        channel_list.append((node, path, sampler))
        sampler_paths.setdefault(sampler, set()).add(path)

    prepared = {}
    for sampler_index, paths in sampler_paths.items():
        if len(paths) != 1:
            reject("动作采样器混用")
        path = next(iter(paths))
        sampler = samplers[sampler_index]
        if not isinstance(sampler, dict):
            reject("动作采样器无效")
        interpolation = sampler.get("interpolation", "LINEAR")
        if interpolation not in ("LINEAR", "STEP"):
            reject("不支持非 LINEAR 插值")
        times = safe_read(
            doc,
            base,
            sampler.get("input"),
            max_count=MAX_KEYS,
            what="动画时间",
            types=("SCALAR",),
            min_count=2,
        ).reshape(-1)
        if not np.all(np.isfinite(times)):
            reject("动画时间轴异常")
        if times[0] < -1e-6 or times[0] > 1e-3 or not np.all(np.diff(times) > 0):
            reject("动画时间轴异常")
        if times[-1] > MAX_PARSED_SECONDS + 1e-6:
            reject("动作时间轴过长")

        if path == "weights":
            if interpolation != "LINEAR":
                reject("不支持非 LINEAR 插值")
            layout_accessor(doc, base, sampler.get("output"), MAX_WEIGHTS_OUTPUT, "动画输出")
            prepared[(path, sampler_index)] = None
            continue

        expected = "VEC4" if path == "rotation" else "VEC3"
        values = safe_read(
            doc,
            base,
            sampler.get("output"),
            max_count=MAX_KEYS,
            what="动画输出",
            types=(expected,),
        )
        if values.shape != (len(times), 4 if path == "rotation" else 3):
            reject("动画输出数据无效")
        if not np.all(np.isfinite(values)):
            reject("动画输出不是有限数")
        constant = interpolation == "STEP"
        if constant and float(np.max(np.ptp(values, axis=0))) > 1e-5:
            reject("不支持 STEP 插值")
        if path == "rotation":
            norms = np.linalg.norm(values, axis=1)
            if not np.all(norms > 1e-8):
                reject("动画旋转数据无效")
            values = values / norms[:, None]
        elif path == "scale" and not constant:
            if float(np.max(np.ptp(values, axis=0))) > 1e-6:
                reject("不支持缩放动画")
            constant = True
        prepared[(path, sampler_index)] = {
            "times": times,
            "values": values,
            "constant": constant,
            "interpolation": interpolation,
        }

    channel_map = {}
    duration = 0.0
    for node, path, sampler_index in channel_list:
        entry = prepared[(path, sampler_index)]
        if entry is None:
            continue
        duration = max(duration, float(entry["times"][-1]))
        channel_map[(node, path)] = entry
    if duration <= 0:
        reject("动作时长为空")
    return {"channels": channel_map, "duration": duration}


def evaluate_channels(channels, sample_times):
    count = len(sample_times)
    evaluated = {}
    for (node, path), entry in channels.items():
        times, values = entry["times"], entry["values"]
        if path == "rotation":
            if entry["constant"]:
                matrix = Rotation.from_quat(values[0]).as_matrix()
                evaluated[(node, "r")] = np.broadcast_to(matrix, (count, 3, 3)).copy()
            else:
                sampled = np.clip(sample_times, times[0], times[-1])
                evaluated[(node, "r")] = Slerp(times, Rotation.from_quat(values))(sampled).as_matrix()
        elif path == "translation":
            if entry["constant"]:
                evaluated[(node, "t")] = np.broadcast_to(values[0], (count, 3)).copy()
            else:
                sampled = np.clip(sample_times, times[0], times[-1])
                evaluated[(node, "t")] = np.column_stack(
                    [np.interp(sampled, times, values[:, axis]) for axis in range(3)]
                )
        elif path == "scale":
            if not entry["constant"]:
                reject("不支持缩放动画")
            evaluated[(node, "s")] = np.broadcast_to(values[0], (count, 3)).copy()
    return evaluated


def build_globals(nodes, order, parent, rest, channels, sample_times):
    count = len(sample_times)
    evaluated = evaluate_channels(channels, sample_times)
    globals_ = np.zeros((count, len(nodes), 4, 4))
    for index in order:
        kind, data = rest[index]
        if kind == "matrix":
            if any((index, path) in evaluated for path in ("r", "t", "s")):
                reject("不支持矩阵节点的动画")
            local = np.broadcast_to(data, (count, 4, 4)).copy()
        else:
            rest_translation, rest_rotation, rest_scale = data
            rotation = evaluated.get((index, "r"))
            if rotation is None:
                matrix = Rotation.from_quat(rest_rotation).as_matrix()
                rotation = np.broadcast_to(matrix, (count, 3, 3))
            scale = evaluated.get((index, "s"))
            if scale is None:
                scale = np.broadcast_to(rest_scale, (count, 3))
            translation = evaluated.get((index, "t"))
            if translation is None:
                translation = np.broadcast_to(rest_translation, (count, 3))
            local = np.zeros((count, 4, 4))
            local[:, :3, :3] = rotation * scale[:, None, :]
            local[:, :3, 3] = translation
            local[:, 3, 3] = 1.0
        parent_index = parent[index]
        if parent_index < 0:
            globals_[:, index] = local
        else:
            globals_[:, index] = globals_[:, parent_index] @ local
    return globals_


def load_part(doc, base, mesh, materials, material_name, joint_count, *, want_faces):
    if mesh is None:
        return None
    primitives = mesh.get("primitives")
    if not isinstance(primitives, list) or not primitives or len(primitives) > 64:
        reject("网格数据无效")
    positions, joints, weights, faces = [], [], [], []
    vertex_total = 0
    face_total = 0
    offset = 0
    for primitive in primitives:
        if not isinstance(primitive, dict):
            reject("图元数据无效")
        if material_name is not None:
            material_index = primitive.get("material")
            if material_index is None:
                continue
            if (
                not isinstance(material_index, int)
                or isinstance(material_index, bool)
                or material_index < 0
                or material_index >= len(materials)
                or not isinstance(materials[material_index], dict)
            ):
                reject("材质索引无效")
            if materials[material_index].get("name") != material_name:
                continue
        attributes = primitive.get("attributes")
        if not isinstance(attributes, dict) or any(
            name not in attributes for name in ("POSITION", "JOINTS_0", "WEIGHTS_0")
        ):
            reject("蒙皮属性缺失")
        if "JOINTS_1" in attributes or "WEIGHTS_1" in attributes:
            reject("仅支持四权重蒙皮")
        position = safe_read(
            doc,
            base,
            attributes["POSITION"],
            max_count=MAX_VERTICES - vertex_total,
            what="顶点",
            types=("VEC3",),
        )
        vertex_count = len(position)
        if not np.all(np.isfinite(position)):
            reject("顶点不是有限数")
        joint_values = safe_read(
            doc,
            base,
            attributes["JOINTS_0"],
            max_count=vertex_count,
            what="关节",
            types=("VEC4",),
            min_count=vertex_count,
        )
        if doc["accessors"][attributes["JOINTS_0"]].get("componentType") not in (5121, 5123):
            reject("关节索引类型无效")
        if not np.all(joint_values == np.floor(joint_values)):
            reject("关节索引无效")
        joint_values = joint_values.astype(np.int64)
        if joint_values.min() < 0 or joint_values.max() >= joint_count:
            reject("关节索引越界")
        weight_values = safe_read(
            doc,
            base,
            attributes["WEIGHTS_0"],
            max_count=vertex_count,
            what="权重",
            types=("VEC4",),
            min_count=vertex_count,
        )
        if not np.all(np.isfinite(weight_values)) or np.any(weight_values < -1e-6):
            reject("蒙皮权重无效")
        weight_values = np.clip(weight_values, 0.0, None)
        totals = weight_values.sum(axis=1)
        if np.any(totals <= 1e-8):
            reject("蒙皮权重为空")
        weight_values = weight_values / totals[:, None]

        if want_faces:
            mode = primitive.get("mode", 4)
            if not isinstance(mode, int) or isinstance(mode, bool) or mode != 4:
                reject("仅支持三角面网格")
            if "indices" in primitive:
                indices = safe_read(
                    doc,
                    base,
                    primitive.get("indices"),
                    max_count=(MAX_FACES - face_total) * 3,
                    what="三角面",
                    types=("SCALAR",),
                ).reshape(-1)
                if len(indices) % 3 != 0 or not np.all(indices == np.floor(indices)):
                    reject("三角面索引无效")
            else:
                if vertex_count % 3 != 0:
                    reject("三角面索引无效")
                indices = np.arange(vertex_count, dtype=float)
            if len(indices) == 0:
                reject("三角面为空")
            if indices.min() < 0 or indices.max() >= vertex_count:
                reject("三角面索引越界")
            face_total += len(indices) // 3
            if face_total > MAX_FACES:
                reject("模型数据超过检查上限")
            faces.append(indices.astype(np.int64).reshape(-1, 3) + offset)

        vertex_total += vertex_count
        if vertex_total > MAX_VERTICES:
            reject("模型数据超过检查上限")
        positions.append(np.concatenate([position, np.ones((vertex_count, 1))], axis=1))
        joints.append(joint_values)
        weights.append(weight_values)
        offset += vertex_count

    if not positions:
        return None
    part = {
        "v": np.concatenate(positions, axis=0),
        "j": np.concatenate(joints, axis=0),
        "w": np.concatenate(weights, axis=0),
    }
    if want_faces:
        if not faces:
            return None
        part["faces"] = np.concatenate(faces, axis=0)
    return part


def skin_points(matrices, v, j, w):
    blend = np.einsum("vkij,vk->vij", matrices[j], w)
    return np.einsum("vij,vj->vi", blend, v)[:, :3]


def load_contact_parts(doc, base, mesh_map, materials, joint_count):
    hands = load_part(
        doc, base, mesh_map.get("Character_Sleeves"), materials, "Skin", joint_count, want_faces=True
    )
    if hands is None or len(hands.get("faces", [])) == 0:
        return None, None, None
    for target, mesh_name, material_name in CONTACT_OUTFITS:
        outfit = load_part(
            doc, base, mesh_map.get(mesh_name), materials, material_name, joint_count, want_faces=True
        )
        if outfit is not None and len(outfit.get("faces", [])) > 0:
            return hands, outfit, target
    return None, None, None


def crosses(lines, triangles):
    starts = lines[:, 0, :]
    directions = lines[:, 1, :] - starts
    v0 = triangles[:, 0]
    edge1 = triangles[:, 1] - v0
    edge2 = triangles[:, 2] - v0
    h = np.cross(directions, edge2)
    dot = lambda a, b: np.einsum("ij,ij->i", a, b)
    det = dot(h, edge1)
    keep = np.abs(det) > 1e-12
    inv = 1.0 / np.where(keep, det, 1.0)
    s = starts - v0
    u = dot(s, h) * inv
    q = np.cross(s, edge1)
    v = dot(directions, q) * inv
    t = dot(edge2, q) * inv
    return bool(np.any(keep & (u > 0) & (v > 0) & (u + v < 1) & (t > 0) & (t < 1)))


def cell_entries(cmin, cmax, origin, base):
    index = np.arange(len(cmin), dtype=np.int64)
    keys, entries = [], []
    spans = cmax - cmin
    for ox in range(int(spans[:, 0].max()) + 1):
        for oy in range(int(spans[:, 1].max()) + 1):
            for oz in range(int(spans[:, 2].max()) + 1):
                mask = (
                    (cmin[:, 0] + ox <= cmax[:, 0])
                    & (cmin[:, 1] + oy <= cmax[:, 1])
                    & (cmin[:, 2] + oz <= cmax[:, 2])
                )
                if not np.any(mask):
                    continue
                rel = cmin[mask] - origin
                rel[:, 0] += ox
                rel[:, 1] += oy
                rel[:, 2] += oz
                keys.append((rel[:, 0] * base + rel[:, 1]) * base + rel[:, 2])
                entries.append(index[mask])
    return np.concatenate(keys), np.concatenate(entries)


def brute_pairs(amin, amax, bmin, bmax):
    return np.where(np.all((amax[:, None, :] > bmin) & (amin[:, None, :] < bmax), axis=2))


def aabb_pairs(amin, amax, bmin, bmax):
    na, nb = len(amin), len(bmin)
    empty = np.empty(0, dtype=np.int64)
    if not na or not nb:
        return empty, empty
    extent = np.maximum((amax - amin).max(0), (bmax - bmin).max(0))
    cell = extent * 1.001 + 1e-12
    with np.errstate(over="ignore", invalid="ignore", divide="ignore"):
        scaled = np.concatenate([amin, bmin, amax, bmax]) / cell
    if not np.all(np.isfinite(extent)) or not np.all(np.isfinite(scaled)) or float(np.abs(scaled).max()) > 4e15:
        return brute_pairs(amin, amax, bmin, bmax)
    bounds = np.floor(scaled).astype(np.int64)
    cmin = bounds[:na + nb]
    cmax = bounds[na + nb:]
    origin = cmin.min(0)
    base = int((cmax.max(0) - origin).max()) + 1
    if base <= 0 or base > 2_000_000:
        return brute_pairs(amin, amax, bmin, bmax)
    a_keys, a_entries = cell_entries(cmin[:na], cmax[:na], origin, base)
    b_keys, b_entries = cell_entries(cmin[na:], cmax[na:], origin, base)
    order = np.argsort(b_keys, kind="stable")
    b_keys = b_keys[order]
    b_entries = b_entries[order]
    left = np.searchsorted(b_keys, a_keys, side="left")
    right = np.searchsorted(b_keys, a_keys, side="right")
    counts = right - left
    keep = counts > 0
    if not np.any(keep):
        return empty, empty
    starts = left[keep]
    repeated = counts[keep]
    repeat_hand = np.repeat(a_entries[keep], repeated)
    offsets = np.arange(int(repeated.sum())) - np.repeat(np.cumsum(repeated) - repeated, repeated)
    pair_leg = b_entries[np.repeat(starts, repeated) + offsets]
    unique = np.unique(repeat_hand * nb + pair_leg)
    ix, iy = unique // nb, unique % nb
    overlap = np.all((amax[ix] > bmin[iy]) & (amin[ix] < bmax[iy]), axis=1)
    return ix[overlap], iy[overlap]


def crossing(hand, legs, palm_faces, leg_faces):
    if not len(palm_faces) or not len(leg_faces):
        return False
    bounds = np.all((hand >= legs.min(0) - 0.04) & (hand <= legs.max(0) + 0.04), axis=1)
    if not np.any(bounds):
        return False
    face_mask = bounds[palm_faces].any(axis=1)
    if not np.any(face_mask):
        return False
    a = hand[palm_faces[face_mask]]
    b = legs[leg_faces]
    valid = np.all((b.max(1) > a.min((0, 1))) & (b.min(1) < a.max((0, 1))), axis=1)
    if not np.any(valid):
        return False
    b = b[valid]
    amin, amax = a.min(1), a.max(1)
    bmin, bmax = b.min(1), b.max(1)
    ix, iy = aabb_pairs(amin, amax, bmin, bmax)
    if not len(ix):
        return False
    pair_a, pair_b = a[ix], b[iy]
    for edge in ((0, 1), (1, 2), (2, 0)):
        if crosses(pair_a[:, edge], pair_b) or crosses(pair_b[:, edge], pair_a):
            return True
    return False


def frame_mapper(samples, duration):
    max_frame = max(1, int(round(duration * 24)))

    def frame_of(index):
        frame = int(round(index * 24 / HZ)) + 1
        return max(1, min(max_frame, frame))

    return frame_of


def ankle_metric(left, right, frame_of):
    spreads = (float(np.ptp(left)), float(np.ptp(right)))
    chosen = left if spreads[0] >= spreads[1] else right
    deviation = np.abs(chosen - chosen[0])
    index = int(np.argmax(deviation))
    return {"rangeCm": finite_round(max(spreads) * 100), "frame": frame_of(index)}


def opposition_metric(hand_left, hand_right, foot_left, foot_right):
    hands = hand_left - hand_right
    feet = foot_left - foot_right
    if float(np.std(hands)) < 1e-9 or float(np.std(feet)) < 1e-9:
        return None
    correlation = float(np.corrcoef(hands, feet)[0, 1])
    if not math.isfinite(correlation):
        return None
    return finite_round(float(np.clip(correlation, -1.0, 1.0)))


def side_joints(joints, nodes):
    sides = np.zeros(len(joints), dtype=float)
    for index, joint in enumerate(joints):
        name = nodes[joint].get("name")
        if isinstance(name, str):
            if name.endswith("-1"):
                sides[index] = -1.0
            elif name.endswith("1"):
                sides[index] = 1.0
    return sides


def compute_metrics(doc, base, nodes, order, parent, rest, globals_, kind, skin, joints, names, first_index, frame_of):
    count = len(globals_)
    bone = lambda name: globals_[:, names[name], :3, 3]
    report = {}
    skin_matrices = None

    def matrices():
        nonlocal skin_matrices
        if skin_matrices is None:
            inverse = load_inverse_bind(doc, base, skin, joints)
            skin_matrices = globals_[:, joints] @ inverse
        return skin_matrices

    if kind == "character":
        z = {name: bone(name)[:, 2] for name in CHARACTER_BONES}
        report["ankle"] = ankle_metric(z["Foot1"], z["Foot-1"], frame_of)
        opposition = opposition_metric(z["Hand1"], z["Hand-1"], z["Foot1"], z["Foot-1"])
        if opposition is not None:
            report["opposition"] = opposition

        meshes = doc.get("meshes")
        materials = doc.get("materials", [])
        if not isinstance(materials, list):
            reject("材质数据无效")
        mesh_map = {}
        if isinstance(meshes, list):
            for mesh in meshes:
                if isinstance(mesh, dict) and isinstance(mesh.get("name"), str):
                    mesh_map.setdefault(mesh["name"], mesh)
        shoes = load_part(
            doc, base, mesh_map.get("Character_Shoes"), materials, None, len(joints), want_faces=False
        )
        hands, legs, contact_target = load_contact_parts(doc, base, mesh_map, materials, len(joints))

        left_mask = right_mask = None
        if shoes is not None:
            sides = side_joints(joints, nodes)
            scores = np.sum(shoes["w"] * sides[shoes["j"]], axis=1)
            left_mask = np.where(scores == 0, shoes["v"][:, 0] > 0, scores > 0)
            right_mask = ~left_mask
            if not np.any(left_mask) or not np.any(right_mask):
                shoes = None

        contact_faces = (
            hands is not None
            and legs is not None
            and len(hands.get("faces", [])) > 0
            and len(legs.get("faces", [])) > 0
            and contact_target is not None
        )
        if contact_faces:
            palm_faces, leg_faces = hands["faces"], legs["faces"]
        else:
            hands = legs = contact_target = None

        min_y = np.empty(count)
        flight = np.empty(count)
        contact_count = 0
        first_contact = None
        for index in range(count):
            matrices_now = matrices()[index]
            if shoes is not None:
                y = skin_points(matrices_now, shoes["v"], shoes["j"], shoes["w"])[:, 1]
                left_min = float(y[left_mask].min())
                right_min = float(y[right_mask].min())
                min_y[index] = min(left_min, right_min)
                flight[index] = min(left_min, right_min)
            if hands is not None:
                hand_points = skin_points(matrices_now, hands["v"], hands["j"], hands["w"])
                leg_points = skin_points(matrices_now, legs["v"], legs["j"], legs["w"])
                if crossing(hand_points, leg_points, palm_faces, leg_faces):
                    contact_count += 1
                    if first_contact is None:
                        first_contact = index

        if shoes is not None:
            lowest = int(np.argmin(min_y))
            report["sole"] = {
                "minCm": finite_round(float(min_y[lowest]) * 100),
                "frame": frame_of(lowest),
                "flightCm": finite_round(max(0.0, float(np.max(flight))) * 100),
            }
        if contact_faces:
            contact = {"count": int(contact_count)}
            if contact_count > 0:
                contact["frame"] = frame_of(first_contact)
            report["contactTarget"] = contact_target
            report["contact"] = contact
    else:
        z = {name: bone(name)[:, 2] for name in GENERIC_BONES}
        report["ankle"] = ankle_metric(z["Foot.L"], z["Foot.R"], frame_of)
        opposition = opposition_metric(z["Hand.L"], z["Hand.R"], z["Foot.L"], z["Foot.R"])
        if opposition is not None:
            report["opposition"] = opposition

    ordered = {}
    for key in ("sole", "ankle", "contactTarget", "contact", "opposition"):
        if key in report:
            ordered[key] = report[key]
    if not ordered:
        reject("没有可计算的几何指标")
    return ordered


def inspect(raw, key):
    spec = parse_key(key)
    doc, base = load_glb(raw)
    nodes = doc["nodes"]
    order, parent = scene_order(doc, nodes)
    kind, skin, joints, names = pick_skin(doc, nodes)
    if any(parent[joint] == -2 for joint in joints):
        reject("骨架节点不在场景中")
    rest = {index: node_rest(nodes[index]) for index in order}

    animations = doc.get("animations")
    if not isinstance(animations, list):
        animations = []
    if len(animations) > MAX_ANIMATIONS:
        reject("模型数据超过检查上限")

    if spec[0] == "segment":
        if kind != "character":
            reject("该动作需要 Character_Rig 骨架")
        candidates = [
            animation
            for animation in animations
            if isinstance(animation, dict) and animation.get("name") == "Character"
        ]
        if not candidates:
            reject("缺少 18 秒 Character 动作")
        chosen = None
        failure = None
        for candidate in candidates[:8]:
            try:
                info = analyze_animation(doc, base, candidate)
            except Reject as error:
                failure = error
                continue
            if abs(info["duration"] - 18.0) <= 0.05:
                chosen = info
                break
        if chosen is None:
            if failure is not None:
                raise failure
            reject("缺少 18 秒 Character 动作")
        offset = spec[1]
        samples = int(math.floor((SEGMENT_SECONDS - 1.0 / 24.0) * HZ + 1e-6)) + 1
        local_times = np.arange(samples, dtype=float) / HZ
        sample_times = offset + local_times
        duration = SEGMENT_SECONDS
    else:
        index = spec[1]
        if index >= len(animations):
            reject("动作编号超出 GLB 范围")
        chosen = analyze_animation(doc, base, animations[index])
        duration = chosen["duration"]
        if duration > MAX_CLIP_SECONDS + 1e-6:
            reject("动作时长超过 10 秒上限")
        samples = int(math.floor(duration * HZ + 1e-6)) + 1
        if samples < 2:
            reject("动作时长为空")
        local_times = np.arange(samples, dtype=float) / HZ
        sample_times = local_times

    globals_ = build_globals(nodes, order, parent, rest, chosen["channels"], sample_times)
    frame_of = frame_mapper(samples, duration)
    metrics = compute_metrics(
        doc, base, nodes, order, parent, rest, globals_, kind, skin, joints, names, 0, frame_of
    )
    report = {"supported": True, "samples": int(samples), "hz": HZ}
    report.update(metrics)
    return report


def main():
    try:
        raw = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
        if len(raw) > MAX_INPUT_BYTES:
            reject("GLB 超过 32 MiB 上限")
        if len(sys.argv) != 2:
            reject("动作参数无效")
        report = inspect(raw, sys.argv[1])
    except Reject as error:
        report = {"supported": False, "reason": str(error)}
    except Exception:
        report = {"supported": False, "reason": "GLB 解析失败"}
    try:
        text = json.dumps(report, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    except Exception:
        text = json.dumps({"supported": False, "reason": "检查结果无效"}, ensure_ascii=False)
    sys.stdout.write(text + "\n")


if __name__ == "__main__":
    main()
