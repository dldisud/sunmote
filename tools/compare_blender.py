"""Render the same volume, light, ground and camera with Blender Cycles.
blender -b --factory-startup -P tools/compare_blender.py -- volume.json scene.json out_prefix width height spp[,spp...] [--device=HIP|CUDA|OPTIX|METAL|CPU] [--biased] [--denoise]
Writes out_prefix_<spp>.exr (linear) and prints the time of every render. The first render only warms up."""
import bpy, sys, json, math, os, time, tempfile, numpy as np
from mathutils import Vector, Matrix
A = sys.argv[sys.argv.index('--') + 1:]; P = [a for a in A if not a.startswith('--')]; F = [a for a in A if a.startswith('--')]
vf, sf, out, W, H = P[0], P[1], os.path.abspath(P[2]), int(P[3]), int(P[4]); SPP = [int(x) for x in P[5].split(',')]
dev = next((a[9:] for a in F if a.startswith('--device=')), 'CPU'); v = json.load(open(vf)); s = json.load(open(sf))
import openvdb
d = np.ascontiguousarray(np.fromfile(os.path.join(os.path.dirname(os.path.abspath(vf)), v['file']), '<f2').reshape(v['dims'][::-1]).transpose(2, 1, 0).astype('f4'))   # VDB reads the memory as it lies
size = [(v['max'][i] - v['min'][i]) / v['dims'][i] for i in range(3)]; assert max(size) - min(size) < 1e-4 * max(size), 'cells must be cubes for this comparison'
g = openvdb.FloatGrid(); g.copyFromArray(d); g.name = 'density'; g.transform = openvdb.createLinearTransform(voxelSize=size[0]); g.transform.postTranslate([v['min'][i] + size[i] / 2 for i in range(3)])
g.gridClass = openvdb.GridClass.FOG_VOLUME; tmp = os.path.join(tempfile.mkdtemp(), 'v.vdb'); openvdb.write(tmp, grids=[g])
bpy.ops.wm.read_factory_settings(use_empty=True); sc = bpy.context.scene; link = sc.collection.objects.link; r = sc.render; c = sc.cycles; r.engine = 'CYCLES'
def material(n): m = bpy.data.materials.new(n); m.use_nodes = True; t = m.node_tree; t.nodes.clear(); return m, t, t.nodes.new('ShaderNodeOutputMaterial')
vd = bpy.data.volumes.new('v'); vd.filepath = tmp; vd.render.clipping = 0; link(bpy.data.objects.new('v', vd)); m, t, o = material('dust'); q = t.nodes.new('ShaderNodeVolumePrincipled'); q.inputs['Density'].default_value = s['medium']['density']; q.inputs['Color'].default_value = (*s['medium']['albedo'], 1); q.inputs['Anisotropy'].default_value = s['medium']['anisotropy']; t.links.new(q.outputs[0], o.inputs['Volume']); vd.materials.append(m)
if s['ground']['on']:
    k = s['ground']['size'] / 2; h = s['ground']['height'] - 1e-4; me = bpy.data.meshes.new('g'); me.from_pydata([(-k, -k, h), (k, -k, h), (k, k, h), (-k, k, h)], [], [(0, 1, 2, 3)]); link(bpy.data.objects.new('g', me)); m, t, o = material('ground'); q = t.nodes.new('ShaderNodeBsdfDiffuse'); q.inputs[0].default_value = (*s['ground']['albedo'], 1); t.links.new(q.outputs[0], o.inputs[0]); me.materials.append(m)
a, e = math.radians(s['sun']['azimuth']), math.radians(s['sun']['elevation']); L = Vector((math.cos(e) * math.sin(a), math.cos(e) * math.cos(a), math.sin(e))); l = bpy.data.lights.new('sun', 'SUN'); l.energy = s['sun']['strength']; l.color = s['sun']['color']; l.angle = 0; lo = bpy.data.objects.new('sun', l); lo.rotation_euler = L.to_track_quat('Z', 'Y').to_euler(); link(lo)
w = bpy.data.worlds.new('w'); sc.world = w; w.use_nodes = True; t = w.node_tree; bg = next(n for n in t.nodes if n.type == 'BACKGROUND')
gm = t.nodes.new('ShaderNodeNewGeometry'); sp = t.nodes.new('ShaderNodeSeparateXYZ'); up = t.nodes.new('ShaderNodeMath'); up.operation = 'MULTIPLY'; up.inputs[1].default_value = -1; cl = t.nodes.new('ShaderNodeClamp'); sq = t.nodes.new('ShaderNodeMath'); sq.operation = 'SQRT'; mx = t.nodes.new('ShaderNodeMix'); mx.data_type = 'VECTOR'
t.links.new(gm.outputs['Incoming'], sp.inputs[0]); t.links.new(sp.outputs[2], up.inputs[0]); t.links.new(up.outputs[0], cl.inputs[0]); t.links.new(cl.outputs[0], sq.inputs[0]); t.links.new(sq.outputs[0], mx.inputs[0]); mx.inputs[4].default_value = s['sky']['low']; mx.inputs[5].default_value = s['sky']['high']; t.links.new(mx.outputs[1], bg.inputs[0])
cam = bpy.data.cameras.new('c'); cam.sensor_fit = 'HORIZONTAL'; cam.angle = math.radians(s['camera']['fov']); co = bpy.data.objects.new('c', cam); co.location = s['camera']['from']; co.rotation_euler = (Vector(s['camera']['to']) - co.location).to_track_quat('-Z', 'Y').to_euler(); link(co); sc.camera = co
if dev != 'CPU':
    p = bpy.context.preferences.addons['cycles'].preferences; p.compute_device_type = dev; p.refresh_devices()
    for x in p.devices: x.use = x.type == dev
    if hasattr(p, 'use_hiprt'): p.use_hiprt = False       # hardware ray tracing cannot help a volume and is left alone
    c.device = 'GPU'
B = s['bounces']; c.max_bounces = c.volume_bounces = c.diffuse_bounces = B; c.use_adaptive_sampling = False; c.sample_clamp_direct = c.sample_clamp_indirect = 0; c.pixel_filter_type = 'BOX'; c.use_denoising = '--denoise' in F; c.denoiser = 'OPENIMAGEDENOISE'
if hasattr(c, 'volume_biased'): c.volume_biased = '--biased' in F
print('CYCLES', bpy.app.version_string, dev, 'biased' if getattr(c, 'volume_biased', False) else 'unbiased', flush=True)
r.use_persistent_data = True; r.resolution_x, r.resolution_y, r.resolution_percentage = W, H, 100; sc.view_settings.view_transform = 'Raw' if 'Raw' in [x.name for x in type(sc.view_settings).bl_rna.properties['view_transform'].enum_items] else sc.view_settings.view_transform
r.image_settings.file_format = 'OPEN_EXR'; r.image_settings.color_depth = '32'; r.image_settings.color_mode = 'RGBA'; r.image_settings.exr_codec = 'NONE'
def go(n, f): c.samples = n; r.filepath = f; sc.frame_set(1); t0 = time.time(); bpy.ops.render.render(write_still=True); return time.time() - t0
go(1, out + '_warm.exr'); os.remove(out + '_warm.exr')
for n in SPP: print('CYCLES %d spp %.3f s' % (n, go(n, f'{out}_{n}.exr')), flush=True)
