"""Blender entry point. Build the editable source before arranging the playback timeline."""

import sys
from pathlib import Path

import bpy

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
bpy.ops.wm.read_factory_settings(use_empty=True)
from animation import animate
from folds import fit_folds
from garments import build_robe, shoes, skirt, sleeves, trousers
from geometry import CASUAL, HERE, rig, sc
from head import makeCrown, makeFace, makeHair


def arrange_playback():
    # The editor timeline keeps the six original shots, 1-based. The playback stream starts at rest.
    for action in bpy.data.actions:
        for curve in action.fcurves:
            for key in curve.keyframe_points:
                f = round(key.co.x) - 1
                if f < 72:
                    f += 360
                elif f >= 360:
                    f -= 360
                key.co.x = f
                key.interpolation = "LINEAR"
            curve.update()
    sc.frame_start = 0
    sc.frame_end = 432
    sc.frame_set(0)
    bpy.context.view_layer.update()


def assemble():
    face = makeFace()
    makeHair()
    if not CASUAL:
        makeCrown()
    build_robe()
    sleeves()
    shoes()
    if CASUAL:
        trousers()
    else:
        drape = skirt()
    animate(face)
    if not CASUAL:
        fit_folds(*drape)
    sc.frame_set(361)
    bpy.context.view_layer.objects.active = rig
    bpy.context.view_layer.update()
    bpy.ops.file.pack_all()
    for img in bpy.data.images:
        if img.packed_file:
            img.filepath = "//" + Path(img.filepath).name
    bpy.ops.wm.save_as_mainfile(filepath=str(HERE / "character.blend"))
    arrange_playback()
    bpy.ops.export_scene.gltf(
        filepath=str(HERE / "character.glb"),
        export_format="GLB",
        export_animation_mode="SCENE",
        export_anim_scene_split_object=False,
        export_image_format="AUTO",
        export_animations=True,
        export_skins=True,
        export_morph=True,
        export_morph_animation=True,
        export_lights=False,
        export_cameras=False,
        export_rest_position_armature=False,
    )


assemble()
