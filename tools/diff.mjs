// node tools/diff.mjs a.exr b.exr [x0,y0,x1,y1 as fractions] : mean colour, mean difference and noise of two uncompressed float EXR files
import fs from 'node:fs';
export function readExr(f) {
  const b = fs.readFileSync(f); let p = 8; const str = () => { const e = b.indexOf(0, p), s = b.toString('latin1', p, e); p = e + 1; return s; }; let ch = [], W, H, y0;
  while (b[p]) { const n = str(); str(); const l = b.readInt32LE(p); p += 4; const e = p + l; if (n === 'channels') while (b[p]) { const c = str(); ch.push([c, b.readInt32LE(p)]); p += 16; } if (n === 'compression' && b[p]) throw Error('compressed EXR'); if (n === 'dataWindow') { y0 = b.readInt32LE(p + 4); W = b.readInt32LE(p + 8) - b.readInt32LE(p) + 1; H = b.readInt32LE(p + 12) - y0 + 1; } p = e; }
  p++; const o = {}; for (const [c, t] of ch) { if (t !== 2) throw Error('only 32 bit float'); o[c.replace(/^.*Combined\./, '')] = new Float32Array(W * H); }
  for (let y = 0; y < H; y++) { let q = Number(b.readBigUInt64LE(p + y * 8)); const Y = b.readInt32LE(q) - y0; q += 8; for (const k in o) { for (let x = 0; x < W; x++, q += 4) o[k][Y * W + x] = b.readFloatLE(q); } }
  return { W, H, ...o };
}
export function compare(A, B, box = [0, 0, 1, 1]) {
  const [a, b, c, d] = box.map((v, i) => Math.round(v * (i % 2 ? A.H : A.W))); let n = 0, se = 0; const ma = [0, 0, 0], mb = [0, 0, 0];
  for (let y = b; y < d; y++) for (let x = a; x < c; x++) { n++; ['R', 'G', 'B'].forEach((k, i) => { const p = A[k][y * A.W + x], q = B[k][y * A.W + x]; ma[i] += p; mb[i] += q; se += (p - q) ** 2; }); }
  return { a: ma.map(v => v / n), b: mb.map(v => v / n), rmse: Math.sqrt(se / n / 3) };
}
if (process.argv[1]?.endsWith('diff.mjs')) { const [a, b, box] = process.argv.slice(2), r = compare(readExr(a), readExr(b), box?.split(',').map(Number)), f = v => v.map(x => x.toFixed(4)).join(' '); console.log(`mean ${f(r.a)} | ${f(r.b)} | ratio ${f(r.a.map((x, i) => x / r.b[i]))} | rmse ${r.rmse.toFixed(5)}`); }
