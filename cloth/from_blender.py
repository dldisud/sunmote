# SPDX-License-Identifier: GPL-3.0-or-later
"""Takes a cloth out of a Blender file: blender -b file.blend -P cloth/from_blender.py -- ObjectName out/name
Writes out/name.json and out/name.bin for cloth/simulate.mjs. The file itself is not changed.
What works: a grid like mesh of quads, a pin group, bodies made of convex pieces that move as solids, wind without falloff, self collision."""
import bpy, sys, os, json, numpy as np
A = sys.argv[sys.argv.index('--') + 1:]; name, out = A[0], os.path.abspath(A[1]); sc = bpy.context.scene; ob = bpy.data.objects.get(name); F = range(sc.frame_start, sc.frame_end + 1)
def stop(t): print('Stopped:', t); sys.stdout.flush(); os._exit(1)
def note(t): print('Note:', t)
if ob is None: stop('There is no object called "%s". Cloth in this file: %s' % (name, [o.name for o in bpy.data.objects if any(m.type == 'CLOTH' for m in o.modifiers)]))
k = next((i for i, m in enumerate(ob.modifiers) if m.type == 'CLOTH'), None)
if k is None: stop('"%s" has no cloth modifier' % name)
S = ob.modifiers[k].settings; C = ob.modifiers[k].collision_settings
if S.bending_model != 'ANGULAR': note('the bending model is "%s", this solver only has the angular one' % S.bending_model)
for a, t in (('use_pressure', 'pressure'), ('use_sewing_springs', 'sewing'), ('use_internal_springs', 'internal springs'), ('use_dynamic_mesh', 'a dynamic mesh')):
    if getattr(S, a, False): note(t + ' is ignored')
if S.shrink_min: note('shrinking is ignored')
off = [m for m in ob.modifiers[k:] if m.show_viewport]
for m in off: m.show_viewport = False       # the cloth and what follows it, so that the shape before the cloth is seen
def shape(o): d = bpy.context.evaluated_depsgraph_get(); e = o.evaluated_get(d); m = e.to_mesh(); v = np.empty(len(m.vertices) * 3); m.vertices.foreach_get('co', v); f = [list(p.vertices) for p in m.polygons]; e.to_mesh_clear(); return v.reshape(-1, 3), f
def matrix(o): return np.array(o.evaluated_get(bpy.context.evaluated_depsgraph_get()).matrix_world)[:3].ravel()
def solid(o, what):                           # the shape has to stay the same while the object moves
    v = [];
    for f in (F[0], F[len(F) // 2], F[-1]): sc.frame_set(f); v.append(shape(o)[0])
    if any(x.shape != v[0].shape or np.abs(x - v[0]).max() > 1e-4 for x in v): stop(what)
solid(ob, 'The mesh of the cloth is deformed before its cloth modifier. Only movement of the whole object is supported')
sc.frame_set(F[0]); co, faces = shape(ob); n = len(co)
if any(len(f) != 4 for f in faces): stop('The cloth has faces that are not quads')
w = np.zeros(n); g = ob.vertex_groups.get(S.vertex_group_mass)
if g:
    if n != len(ob.data.vertices): stop('A modifier before the cloth changes the number of points, apply it first')
    for v in ob.data.vertices:
        for q in v.groups:
            if q.group == g.index: w[v.index] = q.weight
B = []; hulls = []; planes = []; rub = thick = 0.
for b in [o for o in sc.objects if o != ob and any(m.type == 'COLLISION' for m in o.modifiers)] if C.use_collision else []:
    if C.collection and b.name not in C.collection.all_objects: continue
    solid(b, 'The body "%s" changes its shape. Only bodies that move as solids are supported' % b.name); sc.frame_set(F[0]); v, f = shape(b); T = np.array([(p[0], p[i], p[i + 1]) for p in f for i in range(1, len(p) - 1)]); root = np.arange(len(v))
    def find(a):
        while root[a] != a: root[a] = root[root[a]]; a = root[a]
        return a
    for a, c, d in T:
        for y in (find(c), find(d)): root[y] = find(a)
    root = np.array([find(i) for i in range(len(v))]); filled = 0
    for q in np.unique(root[T[:, 0]]):
        t = T[root[T[:, 0]] == q]; P = v[np.unique(t)]; N = np.cross(v[t[:, 1]] - v[t[:, 0]], v[t[:, 2]] - v[t[:, 0]]); l = np.linalg.norm(N, axis=1); ok = l > 1e-12; N = N[ok] / l[ok][:, None]; own = (v[t[ok][:, 0]] * N).sum(1); d = (P @ N.T).max(0); size = np.ptp(P, 0).max(); filled += (d - own).max() > .02 * size
        K = np.unique(np.round(np.c_[N, d], 4), axis=0); K[:, :3] /= np.linalg.norm(K[:, :3], axis=1)[:, None]; K[:, 3] = (P @ K[:, :3].T).max(0); c = (P.min(0) + P.max(0)) / 2; hulls.append([len(B), len(planes), len(K), 0, *c, float(np.linalg.norm(P - c, axis=1).max())]); planes += K.tolist()
    if filled: note('%d pieces of "%s" have hollows, which are treated as filled. Split it into convex pieces for a closer fit' % (filled, b.name))
    B.append(b); rub = b.collision.cloth_friction; thick = b.collision.thickness_outer
W = [o for o in sc.objects if o.type == 'EMPTY' and o.field and o.field.type == 'WIND']
if any(o.field.use_max_distance or o.field.falloff_power for o in W): note('the falloff of the wind is ignored')
if any(o.field and o.field.type not in ('NONE', 'WIND') for o in sc.objects): note('force fields other than wind are ignored')
move = np.empty((len(F), 12)); body = np.empty((len(F), max(1, len(B)), 12)); wind = np.zeros((len(F), 3))
for i, f in enumerate(F):
    sc.frame_set(f); move[i] = matrix(ob)
    for j, b in enumerate(B): body[i, j] = matrix(b)
    for o in W: z = matrix(o).reshape(3, 4)[:, 2]; e = o.evaluated_get(bpy.context.evaluated_depsgraph_get()); wind[i] += z / np.linalg.norm(z) * e.field.strength / sc.render.fps
if not B: body[:] = np.eye(3, 4).ravel()
os.makedirs(os.path.dirname(out), exist_ok=True); buffers = {}; at = 0
with open(out + '.bin', 'wb') as h:
    for key, a, t in (('points', co, 'f4'), ('pins', w, 'f4'), ('quads', np.array(faces), 'u4'), ('cloth', move, 'f4'), ('bodies', body, 'f4'), ('wind', wind, 'f4'), ('planes', np.array(planes or [[0, 0, 1, -99]]), 'f4')): a = np.ascontiguousarray(a).astype('<' + t); buffers[key] = [at, a.size]; h.write(a.tobytes()); at += a.nbytes
grav = [x * S.effector_weights.gravity for x in sc.gravity] if sc.use_gravity else [0, 0, 0]
json.dump(dict(points=n, start=F[0], frames=len(F), fps=sc.render.fps, material=dict(mass=S.mass, tension=S.tension_stiffness, compression=S.compression_stiffness, shear=S.shear_stiffness, bending=S.bending_stiffness, tensionDamping=S.tension_damping, compressionDamping=S.compression_damping, shearDamping=S.shear_damping, bendingDamping=S.bending_damping, airDamping=S.air_damping, pinStiffness=S.pin_stiffness),
    solver=dict(steps=S.quality, timeScale=S.time_scale, collisionRounds=C.collision_quality), collision=dict(on=bool(B), distance=C.distance_min, outer=thick, friction=rub), self=dict(on=C.use_self_collision, distance=C.self_distance_min, friction=C.self_friction),
    gravity=grav, airFlow=sum(o.field.flow for o in W), bodies=len(B), hulls=hulls, buffers=buffers), open(out + '.json', 'w'), indent=1)
print('CLOTH %d points, %d pinned, %d body pieces, %d frames, %d wind' % (n, (w > .99).sum(), len(hulls), len(F), len(W)))
