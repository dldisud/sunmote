#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// node cloth/simulate.mjs out/cloak : reads out/cloak.json and .bin (see from_blender.py), writes out/cloak.pc2
import fs from 'node:fs'; import path from 'node:path'; import { openPage, arguments_ } from '../tools/browser.mjs';
const { opt, has, first } = arguments_();
if (!first || has('help')) { console.log(`node cloth/simulate.mjs name [--out=name.pc2]
  --world      write world space positions instead of the space of the cloth object
  --cpu        software rendering, slow, for testing without a GPU`); process.exit(first ? 0 : 1); }
const name = first.replace(/\.json$/, ''), scene = JSON.parse(fs.readFileSync(name + '.json', 'utf8')), data = fs.readFileSync(name + '.bin'), out = opt('out', name + '.pc2'), n = scene.points;
// Blender's Mesh Cache modifier wants positions in the space of the object, so each frame is turned back by the inverse of its matrix.
const [o, c] = scene.buffers.cloth, move = new Float32Array(data.buffer.slice(data.byteOffset + o, data.byteOffset + o + c * 4)), inverse = f => {
  const m = [...move.subarray(f * 12, f * 12 + 12)], [a, b, c, x, d, e, g, y, h, i, j, z] = m, A = e * j - g * i, B = g * h - d * j, C = d * i - e * h, D = 1 / (a * A + b * B + c * C), R = [A, c * i - b * j, b * g - c * e, B, a * j - c * h, c * d - a * g, C, b * h - a * i, a * e - b * d].map(v => v * D);
  return p => { const q = [p[0] - x, p[1] - y, p[2] - z]; return [0, 1, 2].map(r => R[r * 3] * q[0] + R[r * 3 + 1] * q[1] + R[r * 3 + 2] * q[2]); };
};
fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true }); const part = out + '.part', file = fs.openSync(part, 'w'), head = Buffer.alloc(32); head.write('POINTCACHE2\0', 'latin1'); head.writeInt32LE(1, 12); head.writeInt32LE(n, 16); head.writeFloatLE(scene.start, 20); head.writeFloatLE(1, 24); head.writeInt32LE(scene.frames, 28); fs.writeSync(file, head);
const t0 = performance.now(), { page, close } = await openPage({
  folders: [import.meta.dirname], cpu: has('cpu'), file: u => u.pathname === '/data' ? name + '.bin' : null, post: (u, body) => {
    const a = new Float32Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.length)), f0 = +u.searchParams.get('f');
    if (!has('world')) for (let f = 0; f < a.length / 3 / n; f++) { const back = inverse(f0 + f); for (let i = 0, k = f * n * 3; i < n; i++, k += 3) a.set(back([a[k], a[k + 1], a[k + 2]]), k); }
    fs.writeSync(file, new Uint8Array(a.buffer), 0, a.byteLength, 32 + f0 * n * 12);
  },
});
let code = 0;
try {
  console.log(await page.evaluate(async scene => {
    const { openDevice, ClothSolver } = await import('/solver.js'), { device, info } = await openDevice(), data = await (await fetch('/data')).arrayBuffer(); window.S = await new ClothSolver(device, scene, data).init(); return `GPU: ${info.vendor} ${info.architecture} | ${scene.points} points, ${scene.hulls.length} body pieces, ${scene.frames} frames`;
  }, scene), `| start ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  const r = await page.evaluate(() => S.solve(async (f, a) => { const q = await fetch('/?f=' + f, { method: 'POST', body: new Blob([a]) }); if (!q.ok) throw Error('Could not save'); }));
  console.log(`${scene.frames} frames in ${r.seconds.toFixed(1)} s with saving, ${r.rounds.toFixed(1)} solver rounds per step`);
  if (r.unsolved) console.log(`${r.unsolved} steps stopped before they were fully solved, more steps per frame may help`); if (r.overflow) console.log('Too many contacts at once, some were left out');
  fs.closeSync(file); fs.rmSync(out, { force: true }); fs.renameSync(part, out); console.log('written', out);
} catch (e) { console.error('Stopped:', e.message.slice(0, 900)); try { fs.closeSync(file); } catch { } fs.rmSync(part, { force: true }); code = 1; }
await close(); process.exit(code);
