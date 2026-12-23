"""Headless Blender script to render elevated CCTV RGBA cutouts of a 3D vehicle mesh.

Usage:
    blender --background --python scripts/blender_render_cybercab.py -- \
        --mesh path/to/cybercab.glb --out assets/renders/cybercab --count 72

Renders transparent RGBA PNGs across CCTV mast pitch angles (15-55 deg), 360 deg yaw,
and daytime / overcast / dusk-night lighting presets.
"""

from __future__ import annotations

import argparse
import math
import sys
from pathlib import Path


def parse_args() -> argparse.Namespace:
    argv = sys.argv
    if "--" in argv:
        argv = argv[argv.index("--") + 1 :]
    else:
        argv = []
    parser = argparse.ArgumentParser(description="Render CCTV RGBA cutouts from a 3D mesh.")
    parser.add_argument("--mesh", required=True, type=Path, help="Path to .glb/.gltf/.obj/.fbx.")
    parser.add_argument("--out", required=True, type=Path, help="Output directory for RGBA PNGs.")
    parser.add_argument("--size", type=int, default=512, help="Square render resolution.")
    parser.add_argument("--yaw-steps", type=int, default=12, help="Yaw angles around 360 deg.")
    parser.add_argument(
        "--pitches",
        type=float,
        nargs="+",
        default=[18.0, 32.0, 48.0],
        help="Camera elevation pitch angles in degrees (typical Austin CCTV: 15-55 deg).",
    )
    parser.add_argument(
        "--lighting",
        type=str,
        nargs="+",
        default=["day", "overcast", "night"],
        help="Lighting presets to render.",
    )
    parser.add_argument("--distance", type=float, default=7.5, help="Camera orbit radius (meters).")
    return parser.parse_args(argv)


def main() -> None:
    import bpy  # Available inside Blender's bundled Python
    from mathutils import Vector

    args = parse_args()
    args.out.mkdir(parents=True, exist_ok=True)

    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.render.engine = "BLENDER_EEVEE_NEXT" if "BLENDER_EEVEE_NEXT" in dir(bpy.types) else "BLENDER_EEVEE"
    scene.render.resolution_x = args.size
    scene.render.resolution_y = args.size
    scene.render.film_transparent = True
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"

    ext = args.mesh.suffix.lower()
    if ext in {".glb", ".gltf"}:
        bpy.ops.import_scene.gltf(filepath=str(args.mesh))
    elif ext == ".obj":
        bpy.ops.wm.obj_import(filepath=str(args.mesh))
    elif ext == ".fbx":
        bpy.ops.import_scene.fbx(filepath=str(args.mesh))
    else:
        raise ValueError(f"Unsupported mesh extension: {ext}")

    # Add camera & key light
    cam_data = bpy.data.cameras.new("CCTVCam")
    cam_data.lens = 50.0
    cam_obj = bpy.data.objects.new("CCTVCam", cam_data)
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    light_data = bpy.data.lights.new("SunKey", type="SUN")
    light_obj = bpy.data.objects.new("SunKey", light_data)
    scene.collection.objects.link(light_obj)
    light_obj.rotation_euler = (math.radians(52), 0.0, math.radians(38))

    target = Vector((0.0, 0.0, 0.7))
    world = bpy.data.worlds.new("World")
    scene.world = world
    world.use_nodes = True
    bg_node = world.node_tree.nodes.get("Background")

    rendered = 0
    for preset in args.lighting:
        if preset == "day":
            light_data.energy = 4.2
            light_data.color = (1.0, 0.98, 0.92)
            if bg_node:
                bg_node.inputs[1].default_value = 0.8
        elif preset == "overcast":
            light_data.energy = 1.6
            light_data.color = (0.94, 0.96, 1.0)
            if bg_node:
                bg_node.inputs[1].default_value = 1.1
        elif preset == "night":
            light_data.energy = 0.45
            light_data.color = (0.75, 0.82, 1.0)
            if bg_node:
                bg_node.inputs[1].default_value = 0.12

        for pitch_deg in args.pitches:
            pitch = math.radians(pitch_deg)
            for yi in range(args.yaw_steps):
                yaw_deg = (360.0 / args.yaw_steps) * yi
                yaw = math.radians(yaw_deg)
                x = args.distance * math.cos(pitch) * math.cos(yaw)
                y = args.distance * math.cos(pitch) * math.sin(yaw)
                z = args.distance * math.sin(pitch)
                cam_obj.location = (x, y, z)
                direction = target - cam_obj.location
                cam_obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()

                out_file = args.out / f"render_{preset}_p{int(pitch_deg):02d}_y{int(yaw_deg):03d}.png"
                scene.render.filepath = str(out_file)
                bpy.ops.render.render(write_still=True)
                rendered += 1

    print(f"Rendered {rendered} RGBA cutouts to {args.out}")


if __name__ == "__main__":
    main()
