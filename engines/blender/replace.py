"""重渲本机已登记的 Blender 场景，保留原摄影机、灯光、动作与物体编号。"""
import json
import math
import sys
from pathlib import Path

import bpy
from mathutils import Matrix, Vector

config = json.loads(Path(sys.argv[sys.argv.index("--") + 1]).read_text())
scene = bpy.context.scene
source = config["source"]
first = source["first"]
last = first + config["frames"] - 1
base = config["spec"]["base"]
root = scene.objects[source["root"]]
if first < scene.frame_start or last > scene.frame_end or not scene.camera:
    raise ValueError("场景帧范围或相机无效")
scene.frame_set(first)
effects = None
if scene.get('vmaker_finish') == 'neon-v1' and root.name == '断电以后 · 机械乐手':
    # 只载入渲染器旁的固定实现，工程内仅存经校验的数值与剪辑参数。
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import neon
    effects = neon.timeline(scene.get('vmaker_effects'))
    if scene.frame_start != 1 or scene.frame_end != len(effects):
        raise ValueError('工程帧范围与原剪辑表不符')
geometry = ('MESH', 'CURVE', 'FONT') if effects is not None else ('MESH', 'CURVE')


def xyz(values):
    x, y, z = values
    return Vector((x, -z, y))


def scale(edit):
    x, y, z = edit.get("size", (1, 1, 1))
    return Vector((x, z, y))


def rotation(edit):
    x, y, z = map(math.radians, edit.get("rotation", (0, 0, 0)))
    return Matrix.Rotation(y, 4, 'Z') @ Matrix.Rotation(x, 4, 'X') @ Matrix.Rotation(-z, 4, 'Y')


def color(value):
    def linear(v):
        return v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4
    return tuple(linear(int(value[i:i+2], 16) / 255) for i in (1, 3, 5)) + (1,)


def tint(obj, value):
    if not obj.material_slots:
        raise ValueError("对象无法着色")
    for slot in obj.material_slots:
        material = slot.material.copy()
        material.use_nodes = True
        changed = False
        for node in material.node_tree.nodes:
            if node.type != 'BSDF_PRINCIPLED':
                continue
            socket = node.inputs["Base Color"]
            for link in list(socket.links):
                material.node_tree.links.remove(link)
            socket.default_value = color(value)
            if "Emission Color" in node.inputs:
                node.inputs["Emission Color"].default_value = color(value)
            changed = True
        if not changed:
            raise ValueError("材质没有可编辑的基础色")
        slot.link = 'OBJECT'
        slot.material = material


def ancestors(obj):
    while obj:
        yield obj
        obj = obj.parent


def bounds():
    lo, hi = [math.inf] * 3, [-math.inf] * 3
    # 预览中城市是缩比布景，新增部件的坐标仍以原尺寸乐手为准。
    subject = scene.objects['机器人吉他手'] if effects is not None else root
    for obj in subject.children_recursive:
        if obj.type not in geometry:
            continue
        transform = root.matrix_world.inverted() @ obj.matrix_world
        for corner in obj.bound_box:
            for i, v in enumerate(transform @ Vector(corner)):
                lo[i], hi[i] = min(lo[i], v), max(hi[i], v)
    half = max(Vector(hi) - Vector(lo)) * .5
    if not math.isfinite(half) or half <= 0:
        raise ValueError("无法计算模型尺寸")
    return (Vector(lo) + Vector(hi)) * .5, half


def transform(obj, edit):
    obj.delta_location += xyz(edit.get("position", [0, 0, 0]))
    obj.delta_scale = obj.delta_scale * scale(edit)
    if "rotation" in edit:
        if obj.rotation_mode == 'QUATERNION':
            obj.delta_rotation_quaternion = rotation(edit).to_quaternion()
        else:
            obj.delta_rotation_euler = rotation(edit).to_euler()


def modify_source(center, unit):
    edits = {scene.objects[config["names"][str(e["node"])]]: e for e in base.get("nodes", [])}
    members = [root, *root.children_recursive]
    if any(obj not in members for obj in edits):
        raise ValueError("部件不属于原模型")
    move = xyz(base.get("position", [0, 0, 0])) * unit
    matrix = (Matrix.Translation(center + move) @ rotation(base) @
              Matrix.Diagonal((*scale(base), 1.0)) @ Matrix.Translation(-center))
    # 保留主轴动画，绕原几何中心变换实体；新增几何使用独立的主轴局部坐标。
    for obj in root.children:
        obj.matrix_parent_inverse = matrix @ obj.matrix_parent_inverse
    for obj, edit in edits.items():
        transform(obj, edit)
    for obj in members:
        if obj.type not in geometry:
            continue
        changes = [edits[p] for p in ancestors(obj) if p in edits]
        if any(edit.get("hidden") for edit in changes):
            if effects is not None and obj.animation_data:
                for curve in obj.animation_data.action.fcurves:
                    if curve.data_path == 'hide_render':
                        curve.mute = True
            obj.hide_render = True
        value = next((e["tint"] for e in changes if "tint" in e), base.get("tint"))
        if value:
            tint(obj, value)


def add_part(part, center, unit):
    shape = part["shape"]
    mesh = bpy.ops.mesh
    if shape == 'torus':
        mesh.primitive_torus_add(major_radius=.4, minor_radius=.1, major_segments=64, minor_segments=16)
    elif shape == 'sphere':
        mesh.primitive_uv_sphere_add(radius=.5, segments=40, ring_count=24)
    elif shape == 'box':
        mesh.primitive_cube_add(size=1)
    elif shape == 'cone':
        mesh.primitive_cone_add(radius1=.5, radius2=0, depth=1, vertices=48)
    elif shape == 'cylinder':
        mesh.primitive_cylinder_add(radius=.5, depth=1, vertices=48)
    else:
        raise ValueError("不支持的建模部件")
    obj = bpy.context.object
    obj.parent = root
    obj.location = center + xyz(part["position"]) * unit
    obj.scale = scale(part) * unit
    obj.rotation_euler = rotation(part).to_euler()
    if shape == 'torus':
        obj.rotation_euler.rotate_axis('X', math.pi / 2)
        obj.scale = Vector((part["size"][0], part["size"][1], 5 * part["size"][2])) * unit
    mat = bpy.data.materials.new("新增部件")
    mat.use_nodes = True
    shader = mat.node_tree.nodes.get("Principled BSDF")
    shader.inputs["Base Color"].default_value = color(part["color"])
    shader.inputs["Metallic"].default_value = part.get("metalness", .16)
    shader.inputs["Roughness"].default_value = part.get("roughness", .38)
    obj.data.materials.append(mat)
    return obj


def render_frames(directory):
    scene.render.filepath = str(Path.cwd() / directory) + '/'
    bpy.ops.render.render(animation=True)


def part_id(obj, extras):
    if obj in extras:
        return extras[obj]
    groups, special = source["groups"], source["special"]
    for parent in ancestors(obj):
        if parent.name in special:
            return special[parent.name]
    return next((groups[c.name] for c in obj.users_collection if c.name in groups), 0)


def omit_parts(ids, extras):
    omitted = set(source.get("omit", []))
    if not omitted:
        return
    # 水滴等物体的可见性带逐帧关键帧。移出场景的渲染集合，避免下一帧重新出现。
    for obj, key in ids.items():
        if obj in extras or not key or obj.type not in geometry:
            continue
        if config["removeAll"] or key in omitted:
            for collection in list(obj.users_collection):
                collection.objects.unlink(obj)


def render_ids(ids):
    r = scene.render
    r.engine = 'BLENDER_WORKBENCH'
    r.resolution_x, r.resolution_y = 320, 180
    r.film_transparent = r.use_compositing = False
    r.dither_intensity = 0
    v = scene.view_settings
    v.view_transform, v.look, v.exposure, v.gamma = 'Raw', 'None', 0, 1
    scene.display.render_aa = 'OFF'
    shading = scene.display.shading
    shading.light, shading.color_type, shading.background_type = 'FLAT', 'OBJECT', 'WORLD'
    shading.show_object_outline = shading.show_cavity = shading.show_shadows = False
    scene.world.color = (0, 0, 0)
    scene.camera.data.dof.use_dof = False
    for obj in scene.objects:
        key = ids[obj]
        if not key and obj.type in geometry:
            obj.hide_render = True
        obj.color = (key / 255, 0, 0, 1)
    render_frames('mask')


origin, unit = bounds()
modify_source(origin, unit)
added = {add_part(item, origin, unit): config['partStart'] + i for i, item in enumerate(config['spec']['parts'])}
ids = {obj: part_id(obj, added) for obj in scene.objects}
omit_parts(ids, added)
scene.frame_start, scene.frame_end, scene.frame_step = first, last, 1
r = scene.render
r.resolution_x, r.resolution_y, r.resolution_percentage = 1280, 720, 100
r.use_file_extension = True
r.image_settings.file_format = 'PNG'
r.image_settings.color_mode = 'RGB'
r.image_settings.color_depth = '8'
r.image_settings.compression = 12
scene.eevee.taa_render_samples = 10
render_frames('image')
if effects is not None:
    # 音乐节拍驱动了曝光，颜色编号渲染必须在整段保持 Raw + 0 EV。
    scene.animation_data_clear()
render_ids(ids)
if effects is not None:
    neon.finish(first, last, effects)
