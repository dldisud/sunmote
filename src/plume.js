// A made up dust plume so the renderer can be tried without any simulation data.
const hash = (x, y, z) => { let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(z, 1274126177)) | 0; h = Math.imul(h ^ (h >>> 13), 1103515245); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };
const noise = (x, y, z) => {
  const i = Math.floor(x), j = Math.floor(y), k = Math.floor(z), f = x - i, g = y - j, h = z - k, s = t => t * t * (3 - 2 * t), a = s(f), b = s(g), c = s(h), m = (p, q, t) => p + (q - p) * t;
  const e = (J, K) => m(hash(i, J, K), hash(i + 1, J, K), a); return m(m(e(j, k), e(j + 1, k), b), m(e(j, k + 1), e(j + 1, k + 1), b), c);
};
const billow = (x, y, z, n) => { let s = 0, a = .5; for (let o = 0; o < n; o++) { s += a * Math.abs(2 * noise(x, y, z) - 1); a *= .52; x = x * 2.03 + 7.1; y = y * 2.03 + 3.7; z = z * 2.03 + 1.9; } return s; };
const F = new Float32Array(1), I = new Uint32Array(F.buffer);
export const half = v => { F[0] = v; const b = I[0], s = (b >>> 16) & 0x8000, e = ((b >>> 23) & 255) - 112, m = b & 0x7fffff; return e <= 0 ? s : e > 30 ? s | 0x7bff : s | (e << 10) | (m >>> 13); };
/** Blast of dust on the ground: a low rolling ring with a leaning column. t runs from 0 to 1. */
export function plume(size = 160, t = .6) {
  const dims = [size, size, Math.round(size * .75)], min = [-4, -4, 0], max = [4, 4, 6], data = new Uint16Array(dims[0] * dims[1] * dims[2]);
  const R = 1.2 + 1.9 * t, top = 1.6 + 3.2 * t, sm = (a, b, x) => { const q = Math.min(1, Math.max(0, (x - a) / (b - a))); return q * q * (3 - 2 * q); };
  let i = 0;
  for (let k = 0; k < dims[2]; k++) for (let j = 0; j < dims[1]; j++) for (let l = 0; l < dims[0]; l++, i++) {
    const x = min[0] + (l + .5) * 8 / dims[0], y = min[1] + (j + .5) * 8 / dims[1], z = (k + .5) * 6 / dims[2];
    const lean = z * z * .055, r = Math.hypot(x - lean, y), ring = .62 - Math.hypot((Math.hypot(x, y) - R) * .72, z - .42), h = z / top, col = (.80 + .75 * Math.sin(Math.min(1, h) * 2.3)) * (1 - .25 * h) - r - Math.max(0, z - top) * 1.6;
    const near = Math.max(ring, col); if (near < -.95) continue;
    const w = billow(x * .85 + 11 - t, y * .85 + 5, z * .85 - 2.2 * t, 5), d = near + (w - .33) * 2.2, edge = sm(0, .55, d);
    data[i] = half(edge * (1.6 + 6 * w) * (1 - .45 * sm(0, 1.2, h)) * sm(4, 3.6, Math.max(Math.abs(x), Math.abs(y))));
  }
  return { data, dims, min, max };
}
