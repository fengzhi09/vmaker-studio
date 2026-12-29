"""无需 Godot 的等效人物 GLB 验证：严检蒙皮骨架、六段 3 秒动作与附加短动作。"""

import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build import FORMAT, WIDTH, read, unpack  # noqa: E402

SEGMENTS = 6
SEGMENT = 3.0
LENGTH_TOLERANCE = 1.0
SHORT_LENGTH_TOLERANCE = 0.5
PROBE = 1.0
POSE_TOLERANCE = 1e-3
REST_TOLERANCE = 1e-4
MAX_BYTES = 32 * 1024 * 1024
MAX_CHANNELS = 4096
PATH_WIDTH = {"translation": 3, "rotation": 4, "scale": 3}


class Reject(Exception):
    """GLB 不符合人物骨架或动作契约。"""


def reject(reason):
    raise Reject(reason)


def bounded(doc, base, index, what, types=None):
    """校验访问器结构后读取数值，拒绝稀疏、越界、非有限与空数据。"""
    accessors = doc.get("accessors")
    if not isinstance(accessors, list) or not isinstance(index, int) or isinstance(index, bool):
        reject(f"{what}索引无效")
    if not 0 <= index < len(accessors):
        reject(f"{what}索引无效")
    acc = accessors[index]
    if not isinstance(acc, dict):
        reject(f"{what}数据无效")
    if "sparse" in acc:
        reject(f"{what}不支持稀疏数据")
    if acc.get("type") not in WIDTH or acc.get("componentType") not in FORMAT:
        reject(f"{what}类型无效")
    if types is not None and acc["type"] not in types:
        reject(f"{what}类型无效")
    count = acc.get("count")
    if not isinstance(count, int) or isinstance(count, bool) or count < 1:
        reject(f"{what}为空")
    views = doc.get("bufferViews")
    bv = acc.get("bufferView")
    if not isinstance(views, list) or not isinstance(bv, int) or isinstance(bv, bool) or not 0 <= bv < len(views):
        reject(f"{what}缺少缓冲")
    view = views[bv]
    if not isinstance(view, dict) or view.get("buffer", 0) != 0:
        reject(f"{what}缓冲无效")
    view_offset, view_length = view.get("byteOffset", 0), view.get("byteLength")
    if not all(isinstance(v, int) and not isinstance(v, bool) and v >= 0 for v in (view_offset, view_length)):
        reject("GLB 缓冲范围无效")
    if view_offset + view_length > len(base):
        reject("GLB 缓冲范围无效")
    width = WIDTH[acc["type"]]
    element = width * np.dtype(FORMAT[acc["componentType"]]).itemsize
    stride = view.get("byteStride", element)
    if not isinstance(stride, int) or isinstance(stride, bool) or stride < element or stride > 1024:
        reject("GLB 顶点步长无效")
    offset = acc.get("byteOffset", 0)
    if not isinstance(offset, int) or isinstance(offset, bool) or offset < 0:
        reject(f"{what}偏移无效")
    if offset + stride * (count - 1) + element > view_length:
        reject("GLB 访问器越界")
    try:
        values = read(doc, base, index)
    except Exception:
        reject(f"{what}读取失败")
    if values.shape != (count, width) or not np.isfinite(values).all():
        reject(f"{what}数据无效")
    if acc.get("normalized") and acc["componentType"] != 5126:
        divisor = {5120: 127.0, 5121: 255.0, 5122: 32767.0, 5123: 65535.0}.get(acc["componentType"])
        if divisor is None:
            reject(f"{what}归一化类型无效")
        values = values / divisor
    return acc, values


def sample(times, values, interpolation, at):
    """在指定时间点按 GLB 的线性或阶梯采样取值。"""
    if at <= times[0]:
        return values[0]
    if at >= times[-1]:
        return values[-1]
    index = int(np.searchsorted(times, at, side="right") - 1)
    if interpolation == "STEP":
        return values[index]
    low, high = float(times[index]), float(times[index + 1])
    weight = 0.0 if high <= low else (float(at) - low) / (high - low)
    return values[index] * (1.0 - weight) + values[index + 1] * weight


def check_skin(doc, base):
    nodes = doc.get("nodes")
    if not isinstance(nodes, list) or not nodes:
        reject("人物 GLB 缺少节点")
    if len(nodes) > 512 or any(not isinstance(node, dict) for node in nodes):
        reject("节点数据无效")
    skins = doc.get("skins")
    if not isinstance(skins, list) or not skins:
        reject("没有骨架")
    if len(skins) > 32:
        reject("骨架数量超过上限")
    bones = 0
    joint_sets = []
    for skin in skins:
        if not isinstance(skin, dict):
            reject("骨架数据无效")
        joints = skin.get("joints")
        if not isinstance(joints, list) or not joints:
            reject("没有骨架")
        if len(joints) > 256:
            reject("骨架关节超过上限")
        if any(not isinstance(j, int) or isinstance(j, bool) or not 0 <= j < len(nodes) for j in joints):
            reject("骨架关节无效")
        if len(set(joints)) != len(joints):
            reject("骨架关节重复")
        if "inverseBindMatrices" in skin:
            _, matrices = bounded(doc, base, skin["inverseBindMatrices"], "绑定矩阵", {"MAT4"})
            if len(matrices) != len(joints):
                reject("绑定矩阵数量与关节不符")
        bones += len(joints)
        joint_sets.append(set(joints))
    meshes = doc.get("meshes")
    if not isinstance(meshes, list):
        reject("人物 GLB 缺少网格")
    skinned = 0
    for node in nodes:
        if "mesh" not in node:
            continue
        mesh_index = node["mesh"]
        if not isinstance(mesh_index, int) or isinstance(mesh_index, bool) or not 0 <= mesh_index < len(meshes):
            reject("网格索引无效")
        if "skin" not in node:
            continue
        skin_index = node["skin"]
        if not isinstance(skin_index, int) or isinstance(skin_index, bool) or not 0 <= skin_index < len(skins):
            reject("蒙皮索引无效")
        joints = joint_sets[skin_index]
        mesh = meshes[mesh_index]
        primitives = mesh.get("primitives") if isinstance(mesh, dict) else None
        if not isinstance(primitives, list) or not primitives:
            reject("蒙皮网格没有图元")
        for primitive in primitives:
            if not isinstance(primitive, dict) or not isinstance(primitive.get("attributes"), dict):
                reject("蒙皮图元无效")
            attrs = primitive["attributes"]
            for required in ("POSITION", "JOINTS_0", "WEIGHTS_0"):
                if required not in attrs:
                    reject(f"蒙皮网格缺少 {required}")
            _, positions = bounded(doc, base, attrs["POSITION"], "顶点位置", {"VEC3"})
            _, joint_values = bounded(doc, base, attrs["JOINTS_0"], "关节索引")
            _, weights = bounded(doc, base, attrs["WEIGHTS_0"], "蒙皮权重")
            if not len(positions) == len(joint_values) == len(weights):
                reject("蒙皮属性数量不一致")
            if joint_values.min(initial=0) < 0 or joint_values.max(initial=0) >= len(joints):
                reject("关节索引越界")
            if weights.min(initial=1.0) < -1e-6 or weights.sum(axis=1).min(initial=1.0) <= 0:
                reject("蒙皮权重无效")
        skinned += 1
    if skinned == 0:
        reject("没有绑定骨架的蒙皮网格")
    return nodes, skins, joint_sets, bones, skinned


def check_animation(doc, base, anim, nodes, joint_sets):
    name = anim.get("name") or "?"
    channels = anim.get("channels")
    samplers = anim.get("samplers")
    if not isinstance(channels, list) or not channels or not isinstance(samplers, list) or not samplers:
        reject(f"动作「{name}」没有轨道")
    if len(channels) > MAX_CHANNELS:
        reject(f"动作「{name}」轨道过多")
    tracks = []
    duration = 0.0
    has_bone = False
    for channel in channels:
        if not isinstance(channel, dict) or not isinstance(channel.get("target"), dict):
            reject(f"动作「{name}」轨道无效")
        sampler_index = channel.get("sampler")
        if not isinstance(sampler_index, int) or isinstance(sampler_index, bool) or not 0 <= sampler_index < len(samplers):
            reject(f"动作「{name}」采样器无效")
        target = channel["target"]
        node_index, path = target.get("node"), target.get("path")
        if not isinstance(node_index, int) or isinstance(node_index, bool) or not 0 <= node_index < len(nodes):
            reject(f"动作「{name}」轨道未绑定节点")
        if path not in ("translation", "rotation", "scale", "weights"):
            reject(f"动作「{name}」轨道类型无效")
        node = nodes[node_index]
        if path == "weights":
            if "mesh" not in node:
                reject(f"动作「{name}」的形态键轨道未绑定形态键")
        else:
            if not any(node_index in joints for joints in joint_sets):
                reject(f"动作「{name}」的轨道未绑定骨骼")
            has_bone = True
        sampler = samplers[sampler_index]
        if not isinstance(sampler, dict):
            reject(f"动作「{name}」采样器无效")
        interpolation = sampler.get("interpolation", "LINEAR")
        if interpolation not in ("LINEAR", "STEP"):
            reject(f"动作「{name}」使用了不支持的插值 {interpolation}")
        _, times = bounded(doc, base, sampler.get("input"), "关键帧时间", {"SCALAR"})
        times = times[:, 0]
        if np.any(times < -1e-6) or np.any(np.diff(times) < -1e-6):
            reject(f"动作「{name}」关键帧时间无效")
        _, values = bounded(doc, base, sampler.get("output"), f"动作「{name}」关键帧值")
        if path == "weights":
            if len(values) % len(times):
                reject(f"动作「{name}」形态键关键帧数量不一致")
        else:
            if len(values) != len(times) or values.shape[1] != PATH_WIDTH[path]:
                reject(f"动作「{name}」关键帧数量不一致")
            if path == "rotation":
                norms = np.linalg.norm(values, axis=1)
                if not len(norms) or np.abs(norms - 1.0).max() > 0.05:
                    reject(f"动作「{name}」旋转关键帧不是单位四元数")
        duration = max(duration, float(times[-1]))
        tracks.append((path, times, values, interpolation))
    if not has_bone:
        reject(f"动作「{name}」没有骨骼轨道")
    return name, duration, tracks


def verify(raw):
    """验证完整人物 GLB，返回通过统计；任何不符抛出 Reject。"""
    if not isinstance(raw, (bytes, bytearray)) or not 28 < len(raw) < MAX_BYTES:
        reject("人物 GLB 文件大小无效")
    try:
        doc, base = unpack(raw)
    except Exception:
        reject("人物 GLB 无法读取")
    if not isinstance(doc, dict) or not isinstance(doc.get("buffers"), list) or not doc["buffers"]:
        reject("人物 GLB 无法读取")
    nodes, _, joint_sets, bones, skinned = check_skin(doc, base)
    animations = doc.get("animations")
    if not isinstance(animations, list) or not animations:
        reject("没有动作")
    clips, shorts = [], []
    for anim in animations:
        if not isinstance(anim, dict):
            reject("动作数据无效")
        name, duration, tracks = check_animation(doc, base, anim, nodes, joint_sets)
        if abs(duration - SEGMENTS * SEGMENT) <= LENGTH_TOLERANCE:
            verify_main(name, duration, tracks)
            clips.append(name)
        else:
            verify_short(name, duration, tracks)
            shorts.append(name)
    if not clips:
        reject(f"没有约 {round(SEGMENTS * SEGMENT)} 秒的动作")
    return {"bones": bones, "skinned": skinned, "clips": clips, "shorts": shorts}


def probe_tracks(name, tracks, points):
    """按时间点采样全部轨道，要求有限且至少一次明显离开起始姿态。"""
    if not tracks:
        reject(f"动作「{name}」没有轨道")
    first = [sample(times, values, interpolation, 0.0) for _, times, values, interpolation in tracks]
    moved = False
    observed = False
    for at in points:
        for index, (_, times, values, interpolation) in enumerate(tracks):
            value = sample(times, values, interpolation, at)
            if not np.isfinite(value).all():
                reject(f"动作「{name}」在 {at:.3f} 秒处取值无效")
            start = first[index]
            if start.shape == value.shape and np.abs(value - start).max(initial=0.0) > REST_TOLERANCE:
                if at > 0.0:
                    moved = True
            observed = True
    if not observed or not moved:
        reject(f"动作「{name}」播放后骨架没有离开起始姿态")


def verify_main(name, duration, tracks):
    for _, times, _, _ in tracks:
        if times[0] > POSE_TOLERANCE:
            reject(f"动作「{name}」没有从 0 秒开始")
    if duration < SEGMENTS * SEGMENT - LENGTH_TOLERANCE:
        reject(f"动作「{name}」时长 {duration:.3f} 秒，不足六段")
    points = [segment * SEGMENT + PROBE for segment in range(SEGMENTS)]
    probe_tracks(name, tracks, points)


def verify_short(name, duration, tracks):
    if abs(duration - SEGMENT) > SHORT_LENGTH_TOLERANCE:
        reject(f"短动作「{name}」时长 {duration:.3f} 秒，不是约 {round(SEGMENT)} 秒")
    probes = [at for at in (0.0, 0.25, 0.5, 0.75, 1.0, 1.5, 2.0, 2.25, 2.5, 3.0) if at <= duration + 1e-6]
    if len(probes) < 2:
        reject(f"短动作「{name}」采样点不足")
    probe_tracks(name, tracks, probes)


def main():
    if len(sys.argv) != 2:
        print("人物验证失败：应只传入一个人物 GLB 的路径", file=sys.stderr)
        return 2
    try:
        raw = Path(sys.argv[1]).read_bytes()
    except OSError:
        print("人物验证失败：人物 GLB 无法读取", file=sys.stderr)
        return 3
    try:
        report = verify(raw)
    except Reject as error:
        print(f"人物验证失败：{error}", file=sys.stderr)
        return 4
    except Exception:
        print("人物验证失败：人物 GLB 无法读取", file=sys.stderr)
        return 3
    print(
        "人物验证通过：骨骼 %d，蒙皮网格 %d，动作 %s，短动作 %s"
        % (report["bones"], report["skinned"], report["clips"], report["shorts"])
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
