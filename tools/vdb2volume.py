"""blender -b -P tools/vdb2volume.py -- in.vdb out_name [grid]   writes out_name.json + out_name.f16 (axis aligned grids only)"""
import sys, os, json, numpy as np, openvdb
A = sys.argv[sys.argv.index('--') + 1:]; src, out, name = A[0], A[1], A[2] if len(A) > 2 else 'density'
g = openvdb.read(src, name); lo, hi = g.evalActiveVoxelBoundingBox(); lo = [v - 1 for v in lo]; n = [hi[i] - lo[i] + 2 for i in range(3)]   # one empty cell all round
a = np.zeros(n, 'f4'); g.copyToArray(a, ijk=tuple(lo)); at = lambda p: g.transform.indexToWorld(tuple(p))
o, e = at([v - .5 for v in lo]), at([lo[i] + n[i] - .5 for i in range(3)]); x = at((1, 0, 0)); z = at((0, 0, 0))
if abs(x[1] - z[1]) + abs(x[2] - z[2]) > 1e-6 or any(e[i] <= o[i] for i in range(3)): sys.exit('The grid is rotated or mirrored, resample it first')
np.clip(a, 0, 65504).transpose(2, 1, 0).astype('<f2').tofile(out + '.f16'); json.dump(dict(file=os.path.basename(out) + '.f16', dims=n, min=list(o), max=list(e)), open(out + '.json', 'w'))
print('VOLUME', n, 'max %.4g' % a.max())
