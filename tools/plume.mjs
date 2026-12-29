// node tools/plume.mjs out/plume 160 : writes the built in example as a volume file (plume.json + plume.f16)
import fs from 'node:fs'; import path from 'node:path'; import { plume } from '../src/plume.js';
const [o = 'out/plume', n = 160, t = .6] = process.argv.slice(2), v = plume(+n, +t); fs.mkdirSync(path.dirname(o), { recursive: true });
fs.writeFileSync(o + '.f16', Buffer.from(v.data.buffer)); fs.writeFileSync(o + '.json', JSON.stringify({ file: path.basename(o) + '.f16', dims: v.dims, min: v.min, max: v.max })); console.log(v.dims.join('x'), 'filled', (v.data.reduce((a, x) => a + (x > 0), 0) / v.data.length * 100).toFixed(1) + '%');
