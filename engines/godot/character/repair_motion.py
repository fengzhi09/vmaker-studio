"""按 M4 动作检查结果局部修正人物 GLB，只输出当前目录的 output.glb。"""

from __future__ import annotations

import json
import math
import re
import struct
import sys
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import numpy as np
from scipy.spatial.transform import Rotation

from build import Pack, save
from inspect_motion import (
    MAX_ANIM_CHANNELS,
    MAX_INPUT_BYTES,
    MAX_JOINTS,
    MAX_KEYS,
    MAX_WEIGHTS_OUTPUT,
    SEGMENT_SECONDS,
    Reject,
    analyze_animation,
    load_glb,
    node_rest,
    parse_key,
    pick_skin,
    safe_read,
)

MAX_JSON_BYTES = 2 * 1024 * 1024 - 16384
MAX_OUTPUT_BYTES = 32 * 1024 * 1024
MAX_PATCH_BYTES = 4096
COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
NUMERIC = {
    "liftCm": (-1.0, 4.0),
    "armOutDeg": (-3.0, 12.0),
    "swing": (0.8, 1.25),
    "curl": (-0.2, 0.25),
    "leanDeg": (-6.0, 8.0),
    "smooth": (0.0, 0.65),
}
COLORS = {
    "hair": ("Hair", "Hair strands", "Hair highlights", "Temple wisps"),
    "shoes": ("Slipper",),
}
CURL = {"Digit": math.radians(78.0), "Tip": math.radians(70.0)}


class Track:
    __slots__ = (
        "node", "path", "times", "values", "interpolation", "constant",
        "input_index", "output_index", "template", "dirty",
    )

    def __init__(self, node, path, times, values, interpolation, constant, input_index, output_index, template):
        self.node = node
        self.path = path
        self.times = times
        self.values = values
        self.interpolation = interpolation
        self.constant = constant
        self.input_index = input_index
        self.output_index = output_index
        self.template = template
        self.dirty = False


def parse_patch(text):
    if not isinstance(text, str) or len(text.encode()) > MAX_PATCH_BYTES:
        raise ValueError("修复参数无效")
    try:
        data = json.loads(text)
    except (ValueError, TypeError):
        raise ValueError("修复参数不是合法 JSON")
    if not isinstance(data, dict):
        raise ValueError("修复参数必须是对象")
    allowed = {"refit", *NUMERIC, *COLORS}
    if any(not isinstance(key, str) or key not in allowed for key in data):
        raise ValueError("修复参数包含不支持的字段")
    out = {}
    if "refit" in data:
        if not isinstance(data["refit"], bool):
            raise ValueError("refit 参数无效")
        out["refit"] = data["refit"]
    for name, (low, high) in NUMERIC.items():
        if name not in data:
            continue
        value = data[name]
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError(f"{name} 参数无效")
        number = float(value)
        if not math.isfinite(number) or number < low or number > high:
            raise ValueError(f"{name} 超出允许范围")
        out[name] = number
    for name in COLORS:
        if name not in data:
            continue
        value = data[name]
        if not isinstance(value, str) or not COLOR_RE.fullmatch(value):
            raise ValueError(f"{name} 颜色应为 #rrggbb")
        out[name] = value
    return out


def open_glb(path, label):
    try:
        raw = Path(path).read_bytes()
    except OSError:
        raise ValueError(f"缺少{label}")
    if len(raw) > MAX_INPUT_BYTES:
        raise ValueError(f"{label}超过 32 MiB 上限")
    doc, base = load_glb(raw)
    buffers = doc.get("buffers")
    if not isinstance(buffers, list) or len(buffers) != 1 or not isinstance(buffers[0], dict) or "uri" in buffers[0]:
        raise ValueError(f"{label}必须内嵌数据块")
    images = doc.get("images")
    if isinstance(images, list) and any(isinstance(item, dict) and "uri" in item for item in images):
        raise ValueError(f"{label}包含外部资源")
    return raw, doc, base


def normalize(q):
    q = np.asarray(q, dtype=np.float64)
    length = np.linalg.norm(q, axis=-1, keepdims=True)
    return q / np.maximum(length, 1e-12)


def qmul(a, b):
    ax, ay, az, aw = (a[..., i] for i in range(4))
    bx, by, bz, bw = (b[..., i] for i in range(4))
    return np.stack(
        [
            aw * bx + ax * bw + ay * bz - az * by,
            aw * by - ax * bz + ay * bw + az * bx,
            aw * bz + ax * by - ay * bx + az * bw,
            aw * bw - ax * bx - ay * by - az * bz,
        ],
        axis=-1,
    )


def qaxis(axis, angle):
    x, y, z = axis
    s, c = math.sin(angle / 2.0), math.cos(angle / 2.0)
    return np.array([x * s, y * s, z * s, c], dtype=np.float64)


def same_hemisphere(new, old):
    dots = np.einsum("ij,ij->i", new, old)
    result = new.copy()
    result[dots < 0] *= -1.0
    return result


def append_accessor(doc, pack, values, kind, bounds=False):
    data = np.ascontiguousarray(np.asarray(values, dtype="<f4"))
    if data.ndim == 1:
        data = data.reshape(-1, 1)
    raw = data.tobytes()
    doc["bufferViews"].append({"buffer": 0, "byteOffset": pack.add(raw), "byteLength": len(raw)})
    accessor = {
        "bufferView": len(doc["bufferViews"]) - 1,
        "componentType": 5126,
        "count": len(data),
        "type": kind,
    }
    if bounds:
        accessor["min"] = data.min(axis=0).astype(float).tolist()
        accessor["max"] = data.max(axis=0).astype(float).tolist()
    doc["accessors"].append(accessor)
    return len(doc["accessors"]) - 1


def find_target(doc, base, spec):
    animations = doc.get("animations")
    if not isinstance(animations, list):
        animations = []
    if spec[0] == "clip":
        index = spec[1]
        if index >= len(animations) or not isinstance(animations[index], dict):
            raise ValueError("动作编号超出范围")
        return index, None
    kind, _, _, _ = pick_skin(doc, doc["nodes"])
    if kind != "character":
        raise ValueError("该动作需要 Character_Rig 骨架")
    offset = spec[1]
    seen = 0
    for index, item in enumerate(animations):
        if not isinstance(item, dict) or item.get("name") != "Character":
            continue
        seen += 1
        if seen > 8:
            break
        try:
            info = analyze_animation(doc, base, item)
        except Reject:
            continue
        if abs(info["duration"] - 18.0) <= 0.05:
            return index, (offset, offset + SEGMENT_SECONDS)
    raise ValueError("缺少 18 秒 Character 动作")


def skeleton_view(doc, base):
    nodes = doc["nodes"]
    kind, skin, joints, names = pick_skin(doc, nodes)
    if len(names) != len(joints):
        raise ValueError("关节名称重复")
    holder = {}
    for index, node in enumerate(nodes):
        children = node.get("children", [])
        if children is None:
            children = []
        if not isinstance(children, list):
            raise ValueError("节点层级无效")
        for child in children:
            if not isinstance(child, int) or isinstance(child, bool) or child < 0 or child >= len(nodes):
                raise ValueError("节点层级无效")
            if child in holder:
                raise ValueError("节点层级无效")
            holder[child] = index
    parents, rest = {}, {}
    for joint in joints:
        name = nodes[joint].get("name")
        if not isinstance(name, str):
            raise ValueError("关节缺少名称")
        parent = holder.get(joint)
        parents[name] = nodes[parent].get("name") if parent is not None else None
        rest_kind, data = node_rest(nodes[joint])
        if rest_kind != "trs":
            raise ValueError("关节含矩阵变换")
        rest[name] = data
    bind = None
    if "inverseBindMatrices" in skin:
        values = safe_read(
            doc, base, skin["inverseBindMatrices"], max_count=MAX_JOINTS, what="逆绑定矩阵", types=("MAT4",)
        )
        if len(values) != len(joints):
            raise ValueError("逆绑定矩阵数量不符")
        bind = {nodes[joint].get("name"): values[k] for k, joint in enumerate(joints)}
    return {
        "kind": kind,
        "names": set(names),
        "nodes": names,
        "joints": set(joints),
        "parents": parents,
        "rest": rest,
        "bind": bind,
    }


def same_skeleton(a, b):
    if a["kind"] != b["kind"] or a["names"] != b["names"] or a["parents"] != b["parents"]:
        return False
    for name in a["names"]:
        ta, qa, sa = a["rest"][name]
        tb, qb, sb = b["rest"][name]
        if not np.allclose(ta, tb, atol=1e-4) or not np.allclose(sa, sb, atol=1e-4):
            return False
        if abs(float(np.dot(qa, qb))) < 1.0 - 1e-6:
            return False
    if (a["bind"] is None) != (b["bind"] is None):
        return False
    if a["bind"] is not None:
        for name in a["names"]:
            if not np.allclose(a["bind"][name], b["bind"][name], atol=1e-4):
                return False
    return True


def animation_signature(doc, anim, info):
    sig = {}
    for channel in anim["channels"]:
        target = channel["target"]
        node, path = target["node"], target["path"]
        if path == "weights":
            return None
        name = doc["nodes"][node].get("name")
        if not isinstance(name, str):
            return None
        entry = info["channels"].get((node, path))
        if entry is None:
            return None
        sampler = anim["samplers"][channel["sampler"]]
        sig[(name, path)] = (sampler.get("interpolation", "LINEAR"), entry["times"], entry["values"])
    return sig


def same_animation_data(a, b):
    if a is None or b is None or set(a) != set(b):
        return False
    for key, (interpolation, times, values) in a.items():
        other_interp, other_times, other_values = b[key]
        if interpolation != other_interp or times.shape != other_times.shape or values.shape != other_values.shape:
            return False
        if not np.allclose(times, other_times, atol=1e-6, rtol=0):
            return False
        if key[1] == "rotation":
            if not np.allclose(np.abs(np.sum(values * other_values, axis=1)), 1.0, atol=1e-5, rtol=0):
                return False
        elif not np.allclose(values, other_values, atol=1e-5, rtol=0):
            return False
    return True


def refit_action(doc, base, pack, anim_index, spec):
    if spec[0] != "clip":
        return False
    fitted_path = Path("fitted.glb")
    if not fitted_path.is_file():
        return False
    try:
        _, fdoc, fbase = open_glb(fitted_path, "新拟合模型")
        tanim = doc["animations"][anim_index]
        if not isinstance(tanim, dict) or not isinstance(tanim.get("name"), str) or not tanim["name"]:
            return False
        tinfo = analyze_animation(doc, base, tanim)
        tview = skeleton_view(doc, base)
        fview = skeleton_view(fdoc, fbase)
        if not same_skeleton(tview, fview):
            return False
        fanimations = fdoc.get("animations")
        if not isinstance(fanimations, list):
            return False
        chosen = None
        for item in fanimations:
            if not isinstance(item, dict) or item.get("name") != tanim["name"]:
                continue
            try:
                finfo = analyze_animation(fdoc, fbase, item)
            except Reject:
                continue
            if abs(finfo["duration"] - tinfo["duration"]) <= 0.05:
                chosen = (item, finfo)
                break
        if chosen is None:
            return False
        fanim, finfo = chosen
        tsig = animation_signature(doc, tanim, tinfo)
        fsig = animation_signature(fdoc, fanim, finfo)
        if same_animation_data(tsig, fsig):
            return False
    except (Reject, ValueError, OSError, KeyError, TypeError, IndexError, struct.error):
        return False

    fnodes = fdoc["nodes"]
    tnodes = doc["nodes"]
    target_global = {}
    for index, node in enumerate(tnodes):
        name = node.get("name")
        if isinstance(name, str):
            target_global[name] = None if name in target_global else index

    plan = []
    for channel in fanim["channels"]:
        target = channel["target"]
        fnode, path = target["node"], target["path"]
        fname = fnodes[fnode].get("name")
        if not isinstance(fname, str):
            return False
        if fnode in fview["joints"]:
            tnode = tview["nodes"].get(fname)
        else:
            tnode = target_global.get(fname)
        if tnode is None:
            return False
        plan.append((channel, fanim["samplers"][channel["sampler"]], target, tnode, fnode, path))

    views_len = len(doc["bufferViews"])
    accessors_len = len(doc["accessors"])
    tail_len = len(pack.tail)
    try:
        input_cache, output_cache, sampler_cache = {}, {}, {}
        new_channels, new_samplers = [], []
        for channel, sampler, target, tnode, fnode, path in plan:
            source_sampler = channel["sampler"]
            if source_sampler in sampler_cache:
                new_sampler_index = sampler_cache[source_sampler]
            else:
                input_index = sampler.get("input")
                output_index = sampler.get("output")
                if input_index not in input_cache:
                    if path == "weights":
                        times = safe_read(
                            fdoc, fbase, input_index, max_count=MAX_KEYS, what="动画时间",
                            types=("SCALAR",), min_count=2,
                        )
                    else:
                        entry = finfo["channels"][(fnode, path)]
                        times = entry["times"].reshape(-1, 1)
                    input_cache[input_index] = append_accessor(doc, pack, times, "SCALAR", True)
                if output_index not in output_cache:
                    if path == "weights":
                        values = safe_read(
                            fdoc, fbase, output_index, max_count=MAX_WEIGHTS_OUTPUT, what="动画输出"
                        )
                        kind = fdoc["accessors"][output_index].get("type")
                        if kind not in ("SCALAR", "VEC2", "VEC3", "VEC4"):
                            raise ValueError("动画输出类型无效")
                    else:
                        entry = finfo["channels"][(fnode, path)]
                        values = entry["values"]
                        kind = {"rotation": "VEC4", "translation": "VEC3", "scale": "VEC3"}[path]
                    output_cache[output_index] = append_accessor(doc, pack, values, kind)
                new_sampler = {k: v for k, v in sampler.items() if k not in ("input", "output")}
                new_sampler["input"] = input_cache[input_index]
                new_sampler["output"] = output_cache[output_index]
                new_samplers.append(new_sampler)
                new_sampler_index = len(new_samplers) - 1
                sampler_cache[source_sampler] = new_sampler_index
            new_channel = {k: v for k, v in channel.items() if k not in ("sampler", "target")}
            new_target = {k: v for k, v in target.items() if k != "node"}
            new_target["node"] = tnode
            new_channel["sampler"] = new_sampler_index
            new_channel["target"] = new_target
            new_channels.append(new_channel)
        new_anim = dict(tanim)
        new_anim["channels"] = new_channels
        new_anim["samplers"] = new_samplers
        analyze_animation(doc, pack.blob(), new_anim)
    except (Reject, ValueError, KeyError, TypeError, IndexError):
        del doc["bufferViews"][views_len:]
        del doc["accessors"][accessors_len:]
        del pack.tail[tail_len:]
        return False
    doc["animations"][anim_index] = new_anim
    return True


def make_work(doc, binary, anim_index, window):
    anim = doc["animations"][anim_index]
    info = analyze_animation(doc, binary, anim)
    entries, tracks = [], {}
    ref, ref_score = None, None
    for channel in anim["channels"]:
        target = channel["target"]
        node, path, sampler_index = target["node"], target["path"], channel["sampler"]
        if path == "weights":
            entries.append({"channel": channel, "sampler_index": sampler_index, "track": None})
            continue
        sampler = anim["samplers"][sampler_index]
        entry = info["channels"][(node, path)]
        track = Track(
            node,
            path,
            entry["times"],
            entry["values"],
            entry["interpolation"],
            entry["constant"],
            sampler["input"],
            sampler["output"],
            {k: v for k, v in sampler.items() if k not in ("input", "output")},
        )
        tracks[(node, path)] = track
        entries.append({"channel": channel, "sampler_index": sampler_index, "track": track})
        score = (len(track.times), track.interpolation != "STEP")
        if ref is None or score > ref_score:
            ref, ref_score = track, score
    kind, _, joints, names = pick_skin(doc, doc["nodes"])
    return {
        "doc": doc,
        "nodes": doc["nodes"],
        "anim_index": anim_index,
        "anim": anim,
        "entries": entries,
        "tracks": tracks,
        "added": [],
        "window": window,
        "ref": ref,
        "kind": kind,
        "names": names,
        "joints": set(joints),
    }


def active_mask(work, track):
    window = work["window"]
    if window is None:
        return np.ones(len(track.times), dtype=bool)
    start, end = window
    return (track.times >= start - 1e-6) & (track.times < end - 1e-6)


def editable(track, mask):
    indices = np.flatnonzero(mask)
    if not len(indices):
        return None
    if (track.interpolation == "STEP" or track.constant) and len(indices) != len(track.times):
        return None
    return indices


def set_values(track, values, tol=1e-7):
    updated = np.asarray(values, dtype=np.float64)
    if updated.shape != track.values.shape:
        raise ValueError("动作数据形状异常")
    if not np.all(np.isfinite(updated)):
        raise ValueError("动作数据不是有限数")
    if float(np.max(np.abs(updated - track.values))) <= tol:
        return False
    track.values = updated
    track.dirty = True
    return True


def get_track(work, name, path, create=True):
    node = work["names"].get(name) if isinstance(name, str) else None
    if node is None:
        return None
    track = work["tracks"].get((node, path))
    if track is not None:
        return track
    if not create or path not in ("rotation", "translation"):
        return None
    ref = work["ref"]
    if ref is None or len(work["entries"]) + len(work["added"]) >= MAX_ANIM_CHANNELS:
        return None
    kind, data = node_rest(work["nodes"][node])
    if kind != "trs":
        return None
    translation, rotation, _scale = data
    if path == "translation":
        values = np.tile(translation, (len(ref.times), 1))
    else:
        values = np.tile(normalize(rotation), (len(ref.times), 1))
    track = Track(
        node, path, ref.times, values, "LINEAR", False, ref.input_index, None, {"interpolation": "LINEAR"}
    )
    work["tracks"][(node, path)] = track
    work["added"].append(track)
    return track


def arm_bones(work):
    names = work["names"]
    preferred = (
        [("Upper1", 1), ("Upper-1", -1)]
        if work["kind"] == "character"
        else [("UpperArm.L", 1), ("UpperArm.R", -1)]
    )
    found = [(name, side) for name, side in preferred if name in names]
    if found:
        return found
    found = []
    for name in names:
        if not isinstance(name, str):
            continue
        if not (name.startswith("UpperArm.") or name.startswith("UpperArm_") or name.startswith("Upper.")):
            continue
        if name.endswith((".L", "_L", ".1", "_1")):
            found.append((name, 1))
        elif name.endswith((".R", "_R", ".-1", "_-1")):
            found.append((name, -1))
    return sorted(found)


def torso_bone(work):
    for name in ("Spine", "Chest"):
        if name in work["names"]:
            return name
    return None


def root_bone(work):
    for name in ("Root", "Hips"):
        if name in work["names"]:
            return name
    parents = {}
    for index, node in enumerate(work["nodes"]):
        for child in node.get("children", []) or []:
            if isinstance(child, int) and not isinstance(child, bool):
                parents[child] = index
    roots = [
        name for name, node in work["names"].items()
        if isinstance(name, str) and parents.get(node) not in work["joints"]
    ]
    return roots[0] if len(roots) == 1 else None


def edit_lift(work, cm):
    if abs(cm) < 1e-12:
        return False
    name = root_bone(work)
    if name is None:
        return False
    track = get_track(work, name, "translation")
    if track is None:
        return False
    indices = editable(track, active_mask(work, track))
    if indices is None:
        return False
    values = track.values.copy()
    values[indices, 1] += cm / 100.0
    return set_values(track, values)


def edit_left(work, name, delta, create=True):
    if name is None:
        return False
    track = get_track(work, name, "rotation", create=create)
    if track is None:
        return False
    indices = editable(track, active_mask(work, track))
    if indices is None:
        return False
    q = track.values
    values = q.copy()
    values[indices] = same_hemisphere(normalize(qmul(delta, q[indices])), q[indices])
    return set_values(track, values)


def edit_arm_out(work, degrees):
    if abs(degrees) < 1e-12:
        return False
    changed = False
    for name, side in arm_bones(work):
        delta = qaxis((0.0, 0.0, 1.0), math.radians(degrees) * side)
        changed |= edit_left(work, name, delta)
    return changed


def edit_lean(work, degrees):
    if abs(degrees) < 1e-12:
        return False
    return edit_left(work, torso_bone(work), qaxis((1.0, 0.0, 0.0), math.radians(degrees)))


def edit_curl(work, amount):
    if abs(amount) < 1e-12:
        return False
    changed = False
    for name in sorted(work["names"]):
        if not isinstance(name, str) or "_" not in name:
            continue
        if name.startswith("Digit"):
            angle = -CURL["Digit"] * amount
        elif name.startswith("Tip"):
            angle = -CURL["Tip"] * amount
        else:
            continue
        track = get_track(work, name, "rotation")
        if track is None:
            continue
        indices = editable(track, active_mask(work, track))
        if indices is None:
            continue
        q = track.values
        values = q.copy()
        values[indices] = same_hemisphere(
            normalize(qmul(q[indices], qaxis((1.0, 0.0, 0.0), angle))), q[indices]
        )
        changed |= set_values(track, values)
    return changed


def arm_offset(work, node):
    nodes = work["nodes"]
    for child in nodes[node].get("children", []) or []:
        if not isinstance(child, int) or isinstance(child, bool) or child < 0 or child >= len(nodes):
            continue
        child_node = nodes[child]
        name = child_node.get("name")
        if not isinstance(name, str) or not name.startswith(("Fore", "ForeArm")) or "matrix" in child_node:
            continue
        offset = child_node.get("translation")
        if not isinstance(offset, list) or len(offset) != 3:
            continue
        if any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(float(v)) for v in offset):
            continue
        vector = np.asarray(offset, dtype=np.float64)
        if float(np.linalg.norm(vector)) > 1e-9:
            return vector
    return None


def edit_swing(work, factor):
    if abs(factor - 1.0) < 1e-12:
        return False
    changed = False
    for name, _side in arm_bones(work):
        track = get_track(work, name, "rotation", create=False)
        if track is None:
            continue
        indices = editable(track, active_mask(work, track))
        if indices is None or len(indices) < 2:
            continue
        offset = arm_offset(work, track.node)
        if offset is None:
            continue
        q = normalize(track.values[indices])
        direction = np.einsum("kij,j->ki", Rotation.from_quat(q).as_matrix(), offset)
        lengths = np.linalg.norm(direction, axis=1, keepdims=True)
        if np.any(lengths < 1e-9):
            continue
        direction = direction / lengths
        radius = np.hypot(direction[:, 1], direction[:, 2])
        valid = radius >= 0.25
        if not np.any(valid):
            continue
        angle = np.arctan2(direction[:, 2], -direction[:, 1])
        mean = float(np.arctan2(np.mean(np.sin(angle[valid])), np.mean(np.cos(angle[valid]))))
        offset_angle = (angle[valid] - mean + math.pi) % (2.0 * math.pi) - math.pi
        delta = np.zeros(len(indices))
        delta[valid] = (factor - 1.0) * offset_angle
        if float(np.max(np.abs(delta))) < 1e-9:
            continue
        c, s = np.cos(delta), np.sin(delta)
        target = np.column_stack(
            [direction[:, 0], c * direction[:, 1] + s * direction[:, 2], -s * direction[:, 1] + c * direction[:, 2]]
        )
        cross = np.cross(direction, target)
        sin_angle = np.linalg.norm(cross, axis=1)
        cos_angle = np.clip(np.sum(direction * target, axis=1), -1.0, 1.0)
        theta = np.arctan2(sin_angle, cos_angle)
        axis = np.zeros_like(cross)
        ok = sin_angle > 1e-12
        axis[ok] = cross[ok] / sin_angle[ok, None]
        rotation_delta = np.zeros((len(indices), 4))
        rotation_delta[:, :3] = axis * np.sin(theta / 2.0)[:, None]
        rotation_delta[:, 3] = np.cos(theta / 2.0)
        new_q = same_hemisphere(normalize(qmul(rotation_delta, q)), q)
        values = track.values.copy()
        values[indices] = new_q
        changed |= set_values(track, values)
    return changed


def edit_smooth(work, weight):
    if weight <= 1e-12:
        return False
    kernel = np.array([1.0, 4.0, 6.0, 4.0, 1.0])
    kernel /= kernel.sum()
    changed = False
    for track in list(work["tracks"].values()):
        if track.path != "rotation" or track.constant or track.interpolation == "STEP":
            continue
        indices = np.flatnonzero(active_mask(work, track))
        if len(indices) < 3:
            continue
        q = normalize(track.values[indices])
        for k in range(1, len(q)):
            if float(np.dot(q[k], q[k - 1])) < 0.0:
                q[k] = -q[k]
        smooth = np.zeros_like(q)
        for k in range(len(q)):
            acc = np.zeros(4)
            total = 0.0
            for offset, coeff in zip((-2, -1, 0, 1, 2), kernel):
                j = k + offset
                if 0 <= j < len(q):
                    acc += coeff * q[j]
                    total += coeff
            smooth[k] = normalize(acc / total)
        smooth = same_hemisphere(smooth, q)
        blended = normalize((1.0 - weight) * q + weight * smooth)
        old = track.values[indices]
        blended = same_hemisphere(blended, old)
        values = track.values.copy()
        values[indices] = blended
        changed |= set_values(track, values, tol=1e-6)
    return changed


def linear_color(value):
    srgb = [int(value[i : i + 2], 16) / 255.0 for i in (1, 3, 5)]
    return [c / 12.92 if c < 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in srgb] + [1.0]


def paint(doc, names, value):
    if not COLOR_RE.fullmatch(value):
        raise ValueError("颜色格式无效")
    target = linear_color(value)
    materials = doc.get("materials")
    if not isinstance(materials, list):
        return False
    changed = False
    for material in materials:
        if not isinstance(material, dict) or material.get("name") not in names:
            continue
        pbr = material.get("pbrMetallicRoughness")
        if pbr is None:
            pbr = {}
            material["pbrMetallicRoughness"] = pbr
        elif not isinstance(pbr, dict):
            raise ValueError("材质数据无效")
        old = pbr.get("baseColorFactor")
        if (
            isinstance(old, list)
            and len(old) == 4
            and all(
                isinstance(a, (int, float)) and not isinstance(a, bool) and abs(float(a) - b) <= 1e-6
                for a, b in zip(old, target)
            )
        ):
            continue
        pbr["baseColorFactor"] = target
        changed = True
    return changed


def rebuild_animation(work, doc, pack):
    anim = work["anim"]
    new_samplers = []
    sampler_map = {}
    new_channels = []
    materialized = False

    def add_sampler(track):
        nonlocal materialized
        kind = {"rotation": "VEC4", "translation": "VEC3", "scale": "VEC3"}.get(track.path)
        if kind is None:
            raise ValueError("不支持的动作轨道类型")
        output_index = append_accessor(doc, pack, track.values, kind)
        sampler = dict(track.template)
        sampler["input"] = track.input_index
        sampler["output"] = output_index
        new_samplers.append(sampler)
        materialized = True
        return len(new_samplers) - 1

    for entry in work["entries"]:
        channel = entry["channel"]
        track = entry["track"]
        old_index = entry["sampler_index"]
        if track is None or not track.dirty:
            if old_index not in sampler_map:
                new_samplers.append(dict(anim["samplers"][old_index]))
                sampler_map[old_index] = len(new_samplers) - 1
            new_channel = dict(channel)
            new_channel["sampler"] = sampler_map[old_index]
            new_channels.append(new_channel)
        else:
            new_channel = dict(channel)
            new_channel["sampler"] = add_sampler(track)
            new_channels.append(new_channel)
    for track in work["added"]:
        if not track.dirty:
            continue
        new_channels.append({"sampler": add_sampler(track), "target": {"node": track.node, "path": track.path}})
    if not materialized:
        return None
    result = dict(anim)
    result["channels"] = new_channels
    result["samplers"] = new_samplers
    return result


def run():
    if len(sys.argv) != 3:
        raise ValueError("修复参数无效")
    spec = parse_key(sys.argv[1])
    patch = parse_patch(sys.argv[2])
    raw, doc, base = open_glb("input.glb", "输入模型")
    pack = Pack(base)
    anim_index, window = find_target(doc, base, spec)
    changed = False
    if patch.get("refit") is True:
        changed |= refit_action(doc, base, pack, anim_index, spec)
    motion = (
        ("liftCm" in patch and abs(patch["liftCm"]) > 1e-12)
        or ("armOutDeg" in patch and abs(patch["armOutDeg"]) > 1e-12)
        or ("swing" in patch and abs(patch["swing"] - 1.0) > 1e-12)
        or ("curl" in patch and abs(patch["curl"]) > 1e-12)
        or ("leanDeg" in patch and abs(patch["leanDeg"]) > 1e-12)
        or ("smooth" in patch and patch["smooth"] > 1e-12)
    )
    if motion:
        work = make_work(doc, pack.blob(), anim_index, window)
        dirty = False
        if "liftCm" in patch:
            dirty |= edit_lift(work, patch["liftCm"])
        if "armOutDeg" in patch:
            dirty |= edit_arm_out(work, patch["armOutDeg"])
        if "swing" in patch:
            dirty |= edit_swing(work, patch["swing"])
        if "leanDeg" in patch:
            dirty |= edit_lean(work, patch["leanDeg"])
        if "curl" in patch:
            dirty |= edit_curl(work, patch["curl"])
        if "smooth" in patch:
            dirty |= edit_smooth(work, patch["smooth"])
        if dirty:
            new_anim = rebuild_animation(work, doc, pack)
            if new_anim is not None:
                analyze_animation(doc, pack.blob(), new_anim)
                doc["animations"][anim_index] = new_anim
                changed = True
    for name in ("hair", "shoes"):
        if name in patch:
            changed |= paint(doc, COLORS[name], patch[name])
    output = Path("output.glb")
    if not changed:
        output.write_bytes(raw)
        return
    raw_out = save(doc, pack)
    json_size = struct.unpack_from("<I", raw_out, 12)[0]
    if json_size > MAX_JSON_BYTES:
        raise ValueError("输出模型 JSON 超过上限")
    if not 28 < len(raw_out) < MAX_OUTPUT_BYTES:
        raise ValueError("输出模型超过 32 MiB 限制")
    output.write_bytes(raw_out)


def main():
    try:
        run()
    except (Reject, ValueError, OSError, KeyError, TypeError, IndexError) as error:
        message = str(error).replace("\n", " ").strip()
        sys.stderr.write((message[:160] or "动作修复失败") + "\n")
        raise SystemExit(1)
    except Exception:
        sys.stderr.write("动作修复失败\n")
        raise SystemExit(1)


if __name__ == "__main__":
    main()
