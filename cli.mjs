#!/usr/bin/env node
// Render to files with headless Chrome.  node cli.mjs --help
import fs from 'node:fs'; import path from 'node:path'; import { openPage, arguments_, numbered } from './tools/browser.mjs';
import { exr, png } from './tools/images.mjs';
const { opt, has } = arguments_();
if (has('help')) { console.log(`node cli.mjs [--volume=dust_%04d.json] [--frames=1:100] [--scene=scene.json]
  --width=1920 --height=1080 --spp=16   size and samples per pixel
  --out=out/frame_%04d                  writes .exr (linear, with alpha and denoising guides) and .png
  --no-png --no-exr                     skip one of them
  --plume=160                           size of the built in example when there is no --volume
  --cpu                                 software rendering, slow, for testing without a GPU
CHROME=path of Chrome, PLAYWRIGHT=folder of playwright-core if it is not installed here`); process.exit(0); }
const W = +opt('width', 1920), H = +opt('height', 1080), spp = +opt('spp', 16), scene = opt('scene') ? JSON.parse(fs.readFileSync(opt('scene'), 'utf8')) : {};
const range = opt('frames', '1'), frames = range.includes(':') ? (([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => a + i))(range.split(':').map(Number)) : range.split(',').map(Number);
const out = opt('out', 'out/frame_%04d'), inbox = new Map();
const { page: pg, close } = await openPage({
  folders: [path.join(import.meta.dirname, 'src')], cpu: has('cpu'), post: (u, b) => { inbox.set(u.searchParams.get('k'), new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length))); },
  file: u => { if (u.pathname !== '/volume') return null; const j = path.resolve(numbered(opt('volume'), +u.searchParams.get('f'))); return u.searchParams.has('data') ? path.join(path.dirname(j), JSON.parse(fs.readFileSync(j, 'utf8')).file) : j; },
});
let code = 0; const t0 = performance.now();
try {
  console.log(await pg.evaluate(async ({ W, H, scene }) => {
    const { openDevice, VolumeRenderer } = await import('/renderer.js'), { device, info } = await openDevice(); window.R = await new VolumeRenderer(device, W, H).init(); R.setScene(scene);
    return `GPU: ${info.vendor} ${info.architecture} ${info.description}`;
  }, { W, H, scene }), `| start ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  for (const f of frames) {
    const began = performance.now();
    const t = await pg.evaluate(async ({ f, own, size, spp, guides }) => {
      const t0 = performance.now(); let v;
      if (own) v = (await import('/plume.js')).plume(size, .6);
      else { v = await (await fetch('/volume?f=' + f)).json(); v.data = new Uint16Array(await (await fetch('/volume?data&f=' + f)).arrayBuffer()); }
      const t1 = performance.now(); R.setVolume(v); await R.prepare(); const t2 = performance.now(); await R.render(spp); const t3 = performance.now();
      const send = (k, a) => fetch('/?k=' + k, { method: 'POST', body: new Blob([a]) }); await Promise.all([R.pixels().then(a => send('c', a)), guides ? R.guides().then(a => send('g', a)) : 0]);
      globalThis.gc?.(); return { load: t1 - t0, prepare: t2 - t1, trace: t3 - t2, back: performance.now() - t3 };
    }, { f, own: !opt('volume'), size: +opt('plume', 160), spp, guides: !has('no-exr') });
    const o = path.resolve(numbered(out, f)); fs.mkdirSync(path.dirname(o), { recursive: true }); const c = inbox.get('c');
    if (!has('no-exr')) fs.writeFileSync(o + '.exr', exr(W, H, c, inbox.get('g'))); if (!has('no-png')) fs.writeFileSync(o + '.png', png(W, H, c, scene.exposure ?? 1));
    console.log(`frame ${f}: load ${t.load.toFixed(0)}, prepare ${t.prepare.toFixed(0)}, trace ${t.trace.toFixed(0)} (${spp} spp), read back ${t.back.toFixed(0)}, all with saving ${(performance.now() - began).toFixed(0)} ms`);
  }
} catch (e) { console.error('Stopped:', e.message.slice(0, 900)); code = 1; }
await close(); process.exit(code);
