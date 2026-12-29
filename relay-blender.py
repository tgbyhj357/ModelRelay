"""Batch scene builder. All inputs are validated numeric and text data."""
import json
from pathlib import Path

import bpy
from mathutils import Vector


def xyz(values):
    return [round(x, 5) for x in values]


def material(title, color):
    def linear(channel):
        x = int(channel, 16) / 255
        return x / 12.92 if x <= .04045 else ((x + .055) / 1.055) ** 2.4
    rgb = tuple(linear(color[i:i + 2]) for i in (1, 3, 5))
    mat = bpy.data.materials.new(name=title)
    mat.diffuse_color = (*rgb, 1)
    mat.use_nodes = True
    shader = mat.node_tree.nodes.get('Principled BSDF')
    shader.inputs['Base Color'].default_value = mat.diffuse_color
    shader.inputs['Roughness'].default_value = .42
    return mat


def add_shape(item):
    center, size = item['center'], item['size']
    if item['type'] == 'box':
        bpy.ops.mesh.primitive_cube_add(size=1, location=center)
    elif item['type'] == 'cylinder':
        bpy.ops.mesh.primitive_cylinder_add(vertices=64, radius=.5, depth=1, location=center)
    elif item['type'] == 'sphere':
        bpy.ops.mesh.primitive_uv_sphere_add(segments=48, ring_count=32, radius=.5, location=center)
    else:
        raise ValueError('Unknown primitive')
    obj = bpy.context.object
    obj.name = item['name']
    obj.data.name = item['name']
    obj.dimensions = size
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    obj.data.materials.append(material(item['name'], item['color']))
    if item['type'] == 'sphere':
        for polygon in obj.data.polygons:
            polygon.use_smooth = True
    else:
        mod = obj.modifiers.new('Edge finish', 'BEVEL')
        mod.width = min(size) * .022
        mod.segments = 3
        mod.limit_method = 'ANGLE'
        if item['type'] == 'cylinder':
            for polygon in obj.data.polygons:
                polygon.use_smooth = abs(polygon.normal.z) < .1
        obj.modifiers.new('Normals', 'WEIGHTED_NORMAL')
    return obj


def measure(objects):
    bpy.context.view_layer.update()
    mesh_points, records = [], []
    for obj in objects:
        corners = [obj.matrix_world @ Vector(vertex) for vertex in obj.bound_box]
        mesh_points.extend(corners)
        records.append(dict(name=obj.name, center=xyz(obj.location), size=xyz(obj.dimensions)))
    lower = Vector(min(p[i] for p in mesh_points) for i in range(3))
    upper = Vector(max(p[i] for p in mesh_points) for i in range(3))
    issues = []
    if lower.z < -.0001:
        issues.append('整体最低点低于地面 Z=0，最低 Z 为 %.4f。' % lower.z)
    if lower.z > .0001:
        issues.append('整体悬空，最低点距地面 %.4f。' % lower.z)
    report = dict(count=len(records), bounds=dict(min=xyz(lower), max=xyz(upper), size=xyz(upper-lower)),
                  objects=records, issues=issues)
    return mesh_points, lower, upper, report


def studio(scene, points, lower, upper):
    target = (lower + upper) * .5
    span = max(upper - lower)
    direction = Vector((1.24, -1.84, 1.24)).normalized()
    orient = (-direction).to_track_quat('-Z', 'Y')
    camera = bpy.data.cameras.new('Studio camera')
    eye = bpy.data.objects.new('[Camera]', camera)
    scene.collection.objects.link(eye)
    scene.camera = eye
    eye.location = target + direction * (span * 4)
    eye.rotation_euler = orient.to_euler()
    camera.type = 'ORTHO'
    camera.clip_start = max(span * .001, .0001)
    camera.clip_end = span * 30
    projected = [orient.inverted() @ (p - target) for p in points]
    ratio = scene.render.resolution_x / scene.render.resolution_y
    camera.ortho_scale = 2.42 * max(max(abs(p.x), abs(p.y)*ratio) for p in projected)

    floor_z = min(lower.z, max(lower.z - .16 * span, 0))
    bpy.ops.mesh.primitive_plane_add(size=span*80, location=(target.x, target.y, floor_z-.00001*span))
    floor = bpy.context.object
    floor.name = '[Backdrop]'
    floor.data.materials.append(material('Studio grey', '#DFE3E8'))

    scene.world.use_nodes = True
    sky = scene.world.node_tree.nodes['Background']
    sky.inputs['Color'].default_value = (.78, .87, 1, 1)
    sky.inputs['Strength'].default_value = .36
    for name, offset, power, color, radius in [
            ('Key', (-1.6, -2.0, 3.2), 190, (1, .9, .8), 1.6),
            ('Fill', (2.4, -.4, 1.6), 58, (.74, .84, 1), 1.9),
            ('Rim', (.4, 2.4, 2.8), 135, (1, .98, .93), 1.3)]:
        light = bpy.data.lights.new(name, 'AREA')
        light.shape = 'DISK'
        light.energy = power * span**2
        light.size = radius * span
        light.color = color
        lamp = bpy.data.objects.new('[' + name + ']', light)
        scene.collection.objects.link(lamp)
        lamp.location = target + Vector(offset) * span
        lamp.rotation_euler = (target - lamp.location).to_track_quat('-Z', 'Y').to_euler()


def main():
    root = Path.cwd()
    items = json.loads((root / 'input.json').read_text(encoding='utf-8'))['objects']
    if not 1 <= len(items) <= 40:
        raise ValueError('Invalid object count')
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.world = bpy.data.worlds.new('Studio')
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = 12
    scene.cycles.max_bounces = 4
    scene.cycles.use_denoising = True
    scene.render.resolution_x = 800
    scene.render.resolution_y = 640
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGB'
    scene.render.use_stamp = False
    scene.render.filepath = '//preview.png'
    objects = [add_shape(item) for item in items]
    points, lower, upper, report = measure(objects)
    studio(scene, points, lower, upper)
    bpy.ops.object.select_all(action='DESELECT')
    for obj in objects:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = objects[0]
    bpy.ops.wm.save_as_mainfile(filepath=str(root / 'scene.blend'), compress=True, relative_remap=False)
    bpy.ops.render.render(write_still=True)
    (root / 'measure.json').write_text(json.dumps(report), encoding='utf-8')


if __name__ == '__main__':
    main()
