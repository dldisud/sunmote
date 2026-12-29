"""Example for the cloth solver: a mannequin walks into the wind, stops and turns around.
blender -b --factory-startup -P examples/cloak.py -- out/cloak.blend"""
import bpy, bmesh, sys, os, math, numpy as np
from mathutils import Matrix, Vector
A = sys.argv[sys.argv.index('--') + 1:]; bpy.ops.wm.read_factory_settings(use_empty=True); sc = bpy.context.scene; sc.render.fps = 24; sc.frame_start, sc.frame_end = 1, 120; put = sc.collection.objects.link
def key(o, f, m): o.rotation_mode = 'QUATERNION'; o.location, o.rotation_quaternion, _ = m.decompose(); o.keyframe_insert('location', frame=f); o.keyframe_insert('rotation_quaternion', frame=f)
def material(n, c, r): m = bpy.data.materials.new(n); m.use_nodes = True; b = next(x for x in m.node_tree.nodes if x.type == 'BSDF_PRINCIPLED'); b.inputs['Base Color'].default_value = (*c, 1); b.inputs['Roughness'].default_value = r; m.diffuse_color = (*c, 1); return m
grey, red = material('Body', (.32, .33, .34), .55), material('Cloak', (.42, .055, .03), .85)
def ellipsoid(name, size, at):
    bm = bmesh.new(); bmesh.ops.create_uvsphere(bm, u_segments=20, v_segments=12, radius=1); me = bpy.data.meshes.new(name); bm.transform(Matrix.Translation(at) @ Matrix.Diagonal((*size, 1))); bm.to_mesh(me); bm.free(); o = bpy.data.objects.new(name, me); put(o); me.materials.append(grey)
    me.polygons.foreach_set('use_smooth', [True] * len(me.polygons)); o.modifiers.new('Collision', 'COLLISION'); c = o.collision; c.thickness_outer = .0015; c.thickness_inner = .05; c.cloth_friction = 8; c.damping = .3; return o
torso = [ellipsoid('Chest', (.185, .125, .27), (0, 0, 1.24)), ellipsoid('Shoulders', (.235, .095, .085), (0, 0, 1.43)), ellipsoid('Hips', (.165, .12, .15), (0, 0, .96)), ellipsoid('Neck', (.056, .06, .11), (0, -.005, 1.54)), ellipsoid('Head', (.082, .098, .125), (0, -.02, 1.71))]
legs = [ellipsoid('Leg.L', (.082, .088, .47), (.095, 0, -.47)), ellipsoid('Leg.R', (.082, .088, .47), (-.095, 0, -.47))]
nu, nv = 110, 90; u, s = np.meshgrid(np.linspace(-1, 1, nu), np.linspace(0, 1.12, nv), indexing='ij'); a = u * math.radians(88); fold = .030 * np.minimum(s * 1.6, 1) * np.cos(u * 26)
P = np.stack([np.sin(a) * (.262 + .19 * s + fold), np.cos(a) * (.122 + .21 * s + fold), 1.475 - .96 * s], -1); I = np.arange(nu * nv).reshape(nu, nv)      # lies behind the shoulders, a little open and pleated
me = bpy.data.meshes.new('Cloak'); me.from_pydata(P.reshape(-1, 3).tolist(), [], np.stack([I[:-1, :-1], I[1:, :-1], I[1:, 1:], I[:-1, 1:]], -1).reshape(-1, 4).tolist()); cloak = bpy.data.objects.new('Cloak', me); put(cloak); me.materials.append(red); me.polygons.foreach_set('use_smooth', [True] * len(me.polygons))
pin = cloak.vertex_groups.new(name='Pin'); [pin.add(I[:, j].tolist(), w, 'REPLACE') for j, w in ((0, 1), (1, 1), (2, .6))]
ease = lambda x: (lambda t: t * t * t * (t * (6 * t - 15) + 10))(min(1, max(0, x)))
for f in range(1, sc.frame_end + 1):
    t = f / 24; go = ease(t / .7) * (1 - ease((t - 2.5) / .6)); far = sum((ease(q / 24 / .7) * (1 - ease((q / 24 - 2.5) / .6))) * 1.25 / 24 for q in range(1, f + 1)); step = 2 * math.pi * .95 * t
    root = Matrix.Translation((.018 * go * math.sin(step), -far, -.022 * go * (1 - abs(math.cos(step))))) @ Matrix.Rotation(math.radians(165) * ease((t - 3.0) / .75) + .06 * go * math.sin(step), 4, 'Z') @ Matrix.Rotation(.05 * go, 4, 'X')
    for o in [*torso, cloak]: key(o, f, root)
    for o, side in zip(legs, (1, -1)): key(o, f, root @ Matrix.Translation((0, 0, .94)) @ Matrix.Rotation(-.40 * go * side * math.sin(step), 4, 'X'))
m = cloak.modifiers.new('Cloth', 'CLOTH'); S = m.settings; S.quality = 8; S.mass = .2; S.tension_stiffness = 60; S.compression_stiffness = 30; S.shear_stiffness = 14; S.bending_stiffness = .3; S.tension_damping = S.compression_damping = S.shear_damping = 5; S.bending_damping = .5; S.air_damping = 1.4; S.vertex_group_mass = 'Pin'; S.pin_stiffness = 1
c = m.collision_settings; c.distance_min = .003; c.collision_quality = 3; c.use_self_collision = True; c.self_distance_min = .003; c.self_friction = 6; m.point_cache.frame_start, m.point_cache.frame_end = 1, sc.frame_end
bpy.ops.object.effector_add(type='WIND', location=(0, -4, 1.2)); w = bpy.context.object; w.name = 'Wind'; w.rotation_euler = Vector((.22, 1, .10)).to_track_quat('Z', 'Y').to_euler(); w.field.flow = .25
for f in range(1, sc.frame_end + 1): t = f / 24; w.field.strength = 5200 * (1 + .45 * math.sin(t * 2.7) * math.sin(t * 4.3 + 1)); w.field.keyframe_insert('strength', frame=f)
os.makedirs(os.path.dirname(os.path.abspath(A[0])), exist_ok=True); bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath(A[0])); print('SCENE', nu * nv, 'points')
