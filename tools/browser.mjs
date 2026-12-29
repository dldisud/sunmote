// Opens a hidden Chrome with WebGPU and a small local server that hands it scripts and takes back results.
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import { createRequire } from 'node:module';
/** folders: where scripts may be read from. file(url): path of any other file. post(url, body): takes results. */
export async function openPage({ folders, cpu = false, file = () => null, post = () => { } }) {
  const { chromium } = createRequire(process.env.PLAYWRIGHT ? path.join(process.env.PLAYWRIGHT, 'package.json') : import.meta.url)('playwright-core');
  const chrome = process.env.CHROME ?? ['C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(p => fs.existsSync(p));
  if (!chrome) throw Error('Chrome was not found, set CHROME to its path');
  const server = http.createServer((q, s) => {
    const u = new URL(q.url, 'http://x'); s.setHeader('cache-control', 'no-store');
    if (q.method === 'POST') { const c = []; q.on('data', d => c.push(d)); q.on('end', async () => { try { await post(u, Buffer.concat(c)); } catch (e) { console.error(e.message); s.statusCode = 500; } s.end(); }); return; }
    if (u.pathname === '/blank') { s.setHeader('content-type', 'text/html'); s.end('<!doctype html><link rel="icon" href="data:,">'); return; }
    const f = file(u) ?? (u.pathname.endsWith('.js') ? folders.map(d => path.join(d, path.basename(u.pathname))).find(p => fs.existsSync(p)) : null);
    if (!f || !fs.existsSync(f)) { s.statusCode = 404; s.end(); return; }
    s.setHeader('content-type', f.endsWith('.js') ? 'text/javascript' : 'application/octet-stream'); fs.createReadStream(f).pipe(s);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sunmote_'));
  const br = await chromium.launchPersistentContext(profile, { executablePath: chrome, headless: true, args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--js-flags=--expose-gc', ...(cpu ? ['--use-webgpu-adapter=swiftshader', '--enable-unsafe-swiftshader', '--disable-gpu'] : [])] });
  const page = br.pages()[0]; page.setDefaultTimeout(0); page.on('console', m => /powerPreference/.test(m.text()) || console.log('  page:', m.text())); await page.goto(`http://127.0.0.1:${server.address().port}/blank`);
  return { page, close: async () => { await br.close(); server.close(); fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } };
}
export const arguments_ = () => { const a = process.argv.slice(2); return { opt: (k, d) => a.find(x => x.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d, has: k => a.includes('--' + k), first: a.find(x => !x.startsWith('--')) }; };
export const numbered = (p, f) => p.replace(/%0?(\d*)d/, (_, n) => String(f).padStart(+n, '0'));
