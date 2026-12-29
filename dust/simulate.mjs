#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// node dust/simulate.mjs scene.json --out=out/dust_%04d : writes one volume per frame, ready for cli.mjs
import fs from 'node:fs'; import path from 'node:path'; import { openPage, arguments_, numbered } from '../tools/browser.mjs';
const { opt, has, first } = arguments_();
if (!first || has('help')) { console.log(`node dust/simulate.mjs examples/blast.json [--out=out/dust_%04d]
  --frames=60 --resolution=96     instead of the values in the scene
  --from=1 --every=1              which frames to write (all of them are computed)
  --cpu                           software rendering, slow, for testing without a GPU`); process.exit(first ? 0 : 1); }
const scene = JSON.parse(fs.readFileSync(first, 'utf8')), out = opt('out', 'out/dust_%04d'); for (const k of ['frames', 'resolution']) if (opt(k)) scene[k] = +opt(k);
let head; const t0 = performance.now(), { page, close } = await openPage({
  folders: [import.meta.dirname], cpu: has('cpu'), post: async (u, body) => {
    const o = path.resolve(numbered(out, +u.searchParams.get('f'))); fs.mkdirSync(path.dirname(o), { recursive: true });
    await fs.promises.writeFile(o + '.f16', body); await fs.promises.writeFile(o + '.json', JSON.stringify({ file: path.basename(o) + '.f16', ...head }));
  },
});
let code = 0;
try {
  head = await page.evaluate(async scene => { const { openDevice, DustSolver } = await import('/solver.js'), { device, info } = await openDevice(); console.log(`GPU: ${info.vendor} ${info.architecture}`); window.S = await new DustSolver(device, scene).init(); return { dims: S.M, min: S.min, max: S.max }; }, scene);
  console.log(`grid ${head.dims.map(x => x / 2).join('x')} for the air, ${head.dims.join('x')} for the dust | start ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  const r = await page.evaluate(async ({ frames, from, every }) => {
    const t0 = performance.now(), free = [S.readBuffer(), S.readBuffer(), S.readBuffer()], busy = new Set();
    for (let f = 1; f <= frames; f++) {
      await S.step(); if (f < from || (f - from) % every) continue; while (!free.length) await Promise.race(busy);
      const b = free.pop(), p = (async () => { const q = await fetch('/?f=' + f, { method: 'POST', body: await S.read(b) }); if (!q.ok) throw Error('Frame ' + f + ' could not be saved'); free.push(b); })().finally(() => busy.delete(p)); busy.add(p); p.catch(() => { });
      if (f % 6 === 0) { await Promise.all(busy); globalThis.gc?.(); }          // Chrome keeps sent blobs until it is told to clean up
    }
    await S.dev.queue.onSubmittedWorkDone(); await Promise.all(busy); if (S.error) throw S.error; return { s: (performance.now() - t0) / 1000, steps: S.steps };
  }, { frames: scene.frames ?? 60, from: +opt('from', 1), every: +opt('every', 1) });
  console.log(`${scene.frames ?? 60} frames, ${r.steps} steps in ${r.s.toFixed(1)} s with saving`);
} catch (e) { console.error('Stopped:', e.message.slice(0, 900)); code = 1; }
await close(); process.exit(code);
