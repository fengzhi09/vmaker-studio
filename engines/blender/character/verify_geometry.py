"""用 Blender 读取输出工程，检查实际蒙皮后的顶点和可见性。"""

from statistics import median

import bpy
import numpy as np

scene = bpy.context.scene
rig = bpy.data.objects["Character_Rig"]


def vertices(obj):
    mesh = obj.evaluated_get(bpy.context.evaluated_depsgraph_get())
    values = np.empty(len(mesh.data.vertices) * 3, dtype=np.float32)
    mesh.data.vertices.foreach_get("co", values)
    return values.reshape(-1, 3)


def garment_metrics(obj):
    points = vertices(obj)
    # 第一层是贯穿腰口和下摆的整幅布。每列 59 点，以米计弧长。
    layer = points[: 59 * 145].reshape(59, 145, 3)[:, :144, :]
    lengths = np.linalg.norm(np.diff(layer, axis=0), axis=2).sum(axis=0)
    return lengths, float(points[:, 2].min()), float(np.ptp(points[:, 0]))


def check_skirt(obj):
    scene.frame_set(361)
    base, _, standing_width = garment_metrics(obj)
    lows = []
    for frame in range(361, 433):
        scene.frame_set(frame)
        lengths, floor, width = garment_metrics(obj)
        ratio = lengths / base
        value = median(ratio)
        lows.append(floor)
        assert np.isfinite(ratio).all()
        assert floor >= -0.001, (frame, "穿地", floor)
        assert 0.88 < value < 1.15, (frame, "布长中位数", value)
        if frame in [361, 383, 401, 419, 432]:
            print(f"帧 {frame} 布长中位数 {value:.3f} 最低点 {floor:.4f} 米 横向宽度 {width:.3f} 米")
        if frame == 401:
            assert width > standing_width * 1.25, (width, standing_width)
            assert floor < 0.03
        if frame == 432:
            assert abs(value - 1.0) < 0.01
    print("全段裙摆最低点", min(lows))


def verify():
    assert all(o.type in {"MESH", "ARMATURE"} for o in scene.objects)
    assert all(i.packed_file for i in bpy.data.images if i.source == "FILE")
    skirt = bpy.data.objects.get("Character_Skirt")
    if skirt:
        check_skirt(skirt)
    else:
        assert bpy.data.objects.get("Character_Trousers")
        assert not bpy.data.objects.get("Character_Phoenix")
    for frame in [1, 72, 108, 168, 216, 245, 310, 361, 383, 401, 432]:
        scene.frame_set(frame)
        geometry = np.vstack([vertices(o) for o in scene.objects if o.type == "MESH"])
        assert np.isfinite(geometry).all()
        assert abs(geometry[:, :2]).max() < 1.1, (frame, "道具或人物偏离原点")
        if frame == 361:
            assert 1.55 < geometry[:, 2].max() < 1.87
            assert np.ptp(geometry[:, 0]) < 1.25
            assert abs(geometry[:, 2].min()) < 0.004
            height = rig.pose.bones["Root"].head.z
        if frame == 401:
            assert height - rig.pose.bones["Root"].head.z > 0.43
        if frame == 432:
            assert abs(height - rig.pose.bones["Root"].head.z) < 0.01
    print("角色网格、站姿和蹲姿检查通过。")


verify()
