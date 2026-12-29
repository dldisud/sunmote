#!/usr/bin/env node
// Render to files with headless Chrome.  node cli.mjs --help
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import { fileURLToPath } from 'node:url'; import { createRequire } from 'node:module';
import { exr, png } from './tools/images.mjs';
const args = process.argv.slice(2), opt = (k, d) => args.find(x => x.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d, has = k => args.includes('--' + k);
if (has('help')) { console.log(`node cli.mjs [--volume=dust_%04d.json] [--frames=1:100] [--scene=scene.json]
  --width=1920 --height=1080 --spp=16   size and samples per pixel
  --out=out/frame_%04d                  writes .exr (linear, with alpha and denoising guides) and .png
  --no-png --no-exr                     skip one of them
  --plume=160                           size of the built in example when there is no --volume
  --cpu                                 software rendering, slow, for testing without a GPU
CHROME=path of Chrome, PLAYWRIGHT=folder of playwright-core if it is not installed here`); process.exit(0); }
const root = path.dirname(fileURLToPath(import.meta.url)), W = +opt('width', 1920), H = +opt('height', 1080), spp = +opt('spp', 16), scene = opt('scene') ? JSON.parse(fs.readFileSync(opt('scene'), 'utf8')) : {};
const range = opt('frames', '1'), frames = range.includes(':') ? (([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => a + i))(range.split(':').map(Number)) : range.split(',').map(Number);
const name = (p, f) => p.replace(/%0?(\d*)d/, (_, n) => String(f).padStart(+n, '0')), out = opt('out', 'out/frame_%04d');
const { chromium } = createRequire(process.env.PLAYWRIGHT ? path.join(process.env.PLAYWRIGHT, 'package.json') : import.meta.url)('playwright-core');
const chrome = process.env.CHROME ?? ['C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(p => fs.existsSync(p));
const inbox = new Map(), server = http.createServer((q, s) => {
  const u = new URL(q.url, 'http://x'); s.setHeader('cache-control', 'no-store');
  if (q.method === 'POST') { const c = []; q.on('data', d => c.push(d)); q.on('end', () => { const b = Buffer.concat(c); inbox.set(u.searchParams.get('k'), new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length))); s.end(); }); return; }
  if (u.pathname === '/blank') { s.setHeader('content-type', 'text/html'); s.end('<!doctype html>'); return; }
  const f = u.pathname === '/volume' ? volumeFile(u.searchParams) : path.join(root, 'src', path.basename(u.pathname));
  if (!f || !fs.existsSync(f)) { s.statusCode = 404; s.end(); return; }
  s.setHeader('content-type', f.endsWith('.js') ? 'text/javascript' : 'application/octet-stream'); fs.createReadStream(f).pipe(s);
});
const volumeFile = q => { const j = path.resolve(name(opt('volume'), +q.get('f'))); return q.has('data') ? path.join(path.dirname(j), JSON.parse(fs.readFileSync(j, 'utf8')).file) : j; };
await new Promise(r => server.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${server.address().port}`;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sunmote_')), gpu = has('cpu') ? ['--use-webgpu-adapter=swiftshader', '--enable-unsafe-swiftshader', '--disable-gpu'] : [];
const br = await chromium.launchPersistentContext(profile, { executablePath: chrome, headless: true, args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', ...gpu] });
let code = 0; const t0 = performance.now();
try {
  const pg = br.pages()[0]; pg.setDefaultTimeout(600000); pg.on('console', m => /powerPreference/.test(m.text()) || console.log('  page:', m.text())); await pg.goto(base + '/blank');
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
      return { load: t1 - t0, prepare: t2 - t1, trace: t3 - t2, back: performance.now() - t3 };
    }, { f, own: !opt('volume'), size: +opt('plume', 160), spp, guides: !has('no-exr') });
    const o = path.resolve(name(out, f)); fs.mkdirSync(path.dirname(o), { recursive: true }); const c = inbox.get('c');
    if (!has('no-exr')) fs.writeFileSync(o + '.exr', exr(W, H, c, inbox.get('g'))); if (!has('no-png')) fs.writeFileSync(o + '.png', png(W, H, c, scene.exposure ?? 1));
    console.log(`frame ${f}: load ${t.load.toFixed(0)}, prepare ${t.prepare.toFixed(0)}, trace ${t.trace.toFixed(0)} (${spp} spp), read back ${t.back.toFixed(0)}, all with saving ${(performance.now() - began).toFixed(0)} ms`);
  }
} catch (e) { console.error('Stopped:', e.message.slice(0, 900)); code = 1; }
await br.close(); server.close(); fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); process.exit(code);
