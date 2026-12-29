# SPDX-License-Identifier: GPL-3.0-or-later
"""Bake a dust scene with Blender's own gas solver and write it in the same volume format.
blender -b --factory-startup -P dust/compare_blender.py -- examples/blast.json out/blender_%04d
Wind is left out: Blender gives a new wind object a random strength, so it cannot be compared."""
import bpy, sys, os, json, time, tempfile, shutil, glob, numpy as np, openvdb
A = sys.argv[sys.argv.index('--') + 1:]; S = json.load(open(A[0])); out = os.path.abspath(A[1]); size = S['size']; res = S['resolution']; end = S['frames']; cache = tempfile.mkdtemp()
bpy.ops.wm.read_factory_settings(use_empty=True); s = bpy.context.scene; s.frame_start = 1; s.frame_end = end; s.render.fps = S.get('fps', 24); half = np.array([size[0] / 2, size[1] / 2, 0])
bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0, size[2] / 2)); d = bpy.context.object; d.scale = size; bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
m = d.modifiers.new('f', 'FLUID'); m.fluid_type = 'DOMAIN'; D = m.domain_settings; n = S.get('noise', {}); D.domain_type = 'GAS'; D.resolution_max = res; D.cache_directory = cache; D.cache_type = 'ALL'; D.cache_data_format = 'OPENVDB'; D.cache_frame_end = end; D.use_adaptive_domain = False
D.alpha = -S.get('weight', .22); D.beta = 0; D.vorticity = S.get('vorticity', .28); D.use_collision_border_bottom = True; D.use_noise = True; D.noise_scale = 2; D.noise_strength = n.get('strength', 1); D.noise_pos_scale = n.get('scale', 1.8)
if S.get('fade'): D.use_dissolve_smoke = True; D.dissolve_speed = S['fade']; D.use_dissolve_smoke_log = True
for e in S['emitters']:
    bpy.ops.mesh.primitive_ico_sphere_add(radius=e['radius'], location=e.get('position') or e['path'][0][1:], subdivisions=2); o = bpy.context.object; f = o.modifiers.new('f', 'FLUID'); f.fluid_type = 'FLOW'; f = f.flow_settings
    f.flow_type = 'SMOKE'; f.flow_behavior = 'INFLOW'; f.density = e.get('density', 1); f.temperature = 0; f.use_initial_velocity = True; f.velocity_coord = e.get('velocity', (0, 0, 0)); f.velocity_normal = e.get('outward', 0)
    f.use_inflow = e['frames'][0][0] <= 1; f.keyframe_insert('use_inflow', frame=1)
    for a, b in e['frames']: f.use_inflow = True; f.keyframe_insert('use_inflow', frame=a); f.use_inflow = False; f.keyframe_insert('use_inflow', frame=b)
    for t, *p in e.get('path') or []: o.location = p; o.keyframe_insert('location', frame=t)
bpy.context.view_layer.objects.active = d; d.select_set(True); t0 = time.time(); bpy.ops.fluid.bake_all(); print('BAKE %d frames %.1f s' % (end, time.time() - t0), flush=True)
cell = max(size) / res; N = [int(round(x / cell)) * 2 for x in size]; os.makedirs(os.path.dirname(out), exist_ok=True); lo = [-N[0] * cell / 4, -N[1] * cell / 4, 0]
for f in range(1, end + 1):
    p = glob.glob(os.path.join(cache, '**', 'fluid_noise_%04d.vdb' % f), recursive=True); a = np.zeros(N, 'f4')
    if p: openvdb.read(p[0], 'density_noise').copyToArray(a)
    q = out % f; a.transpose(2, 1, 0).astype('<f2').tofile(q + '.f16'); json.dump(dict(file=os.path.basename(q) + '.f16', dims=N, min=lo, max=[-lo[0], -lo[1], N[2] * cell / 2]), open(q + '.json', 'w'))
shutil.rmtree(cache, ignore_errors=True)
