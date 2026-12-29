# SPDX-License-Identifier: GPL-3.0-or-later
"""Puts a finished cloth back: blender -b file.blend -P cloth/to_blender.py -- ObjectName out/name.pc2 [new.blend]
The cloth modifier is switched off and a Mesh Cache takes its place. The result is saved as a new file, the old one stays as it is."""
import bpy, sys, os
A = sys.argv[sys.argv.index('--') + 1:]; o = bpy.data.objects[A[0]]; src = bpy.data.filepath; new = os.path.abspath(A[2]) if len(A) > 2 else os.path.splitext(src or os.path.abspath('scene.blend'))[0] + '_cloth.blend'
if src and os.path.normcase(os.path.abspath(src)) == os.path.normcase(new): sys.exit('Give the new file another name')
k = next(i for i, m in enumerate(o.modifiers) if m.type == 'CLOTH'); o.modifiers[k].show_viewport = o.modifiers[k].show_render = False
m = o.modifiers.new('Sunmote cloth', 'MESH_CACHE'); m.cache_format = 'PC2'; m.filepath = os.path.abspath(A[1]); m.frame_start = 0; o.modifiers.move(len(o.modifiers) - 1, k)
bpy.ops.wm.save_as_mainfile(filepath=new, copy=True); print('SAVED', os.path.basename(new))
