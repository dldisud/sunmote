# SPDX-License-Identifier: GPL-3.0-or-later
"""Solves the same cloth with Blender itself: blender -b file.blend -P cloth/compare_blender.py -- ObjectName out/name_blender.pc2"""
import bpy, sys, os, time, struct, numpy as np
A = sys.argv[sys.argv.index('--') + 1:]; o = bpy.data.objects[A[0]]; sc = bpy.context.scene; k = next(i for i, m in enumerate(o.modifiers) if m.type == 'CLOTH'); m = o.modifiers[k]; m.point_cache.frame_start, m.point_cache.frame_end = sc.frame_start, sc.frame_end
for x in o.modifiers[k + 1:]: x.show_viewport = False
n = sc.frame_end - sc.frame_start + 1; out = []; t0 = time.time()
for f in range(sc.frame_start, sc.frame_end + 1): sc.frame_set(f); e = o.evaluated_get(bpy.context.evaluated_depsgraph_get()).data; a = np.empty(len(e.vertices) * 3, '<f4'); e.vertices.foreach_get('co', a); out.append(a)
print('BLENDER %d frames %.1f s' % (n, time.time() - t0)); os.makedirs(os.path.dirname(os.path.abspath(A[1])), exist_ok=True)
open(A[1], 'wb').write(b'POINTCACHE2\0' + struct.pack('<iiffi', 1, len(out[0]) // 3, sc.frame_start, 1, n) + np.concatenate(out).tobytes())
