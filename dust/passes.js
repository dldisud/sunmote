// SPDX-License-Identifier: GPL-3.0-or-later
// Compute passes of the dust solver. Velocities sit on cell faces (MAC grid), in coarse cells per time unit.
// N is the coarse grid that solves the air, M = 2 N is the fine grid that carries the visible dust.
// Bindings: t sampled texture, r1 / v4 / h4 written texture, rw read and written r32, em emitters, max atomics, out packed halves, s sampler.

export const head = (N, M, up) => /* wgsl */`
struct U {
  dt: f32, frame: f32, vorticity: f32, buoyancy: f32,
  wind: vec3f, drag: f32,
  fade: f32, fadeFine: f32, blendA: f32, blendB: f32,
  noise: f32, noiseScale: f32, relax: f32, emitters: f32,
  way: f32, slip: f32,          // way: 1 forward, -1 backward advection
}
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var s: sampler;
const N = vec3i(${N}); const NF = vec3f(${N.map(x => x + '.')});
const M = vec3i(${M}); const MF = vec3f(${M.map(x => x + '.')}); const UP = ${up}.;
fn within(p: vec3f, n: vec3f) -> bool { return all(p >= vec3f(1.)) && all(p <= n - 1.); }
fn inside(i: vec3i) -> bool { return all(i >= vec3i(1)) && all(i <= N - 2); }
fn corner(k: i32) -> vec3i { return vec3i(k & 1, (k >> 1) & 1, k >> 2); }
fn face(a: u32) -> vec3f { return select(select(vec3f(0., 0., .5), vec3f(0., .5, 0.), a == 1u), vec3f(.5, 0., 0.), a == 0u); }
const X = vec3i(1, 0, 0); const Y = vec3i(0, 1, 0); const Z = vec3i(0, 0, 1);
`;
// Velocity of texture t at any point.
const mac = t => `fn ${t}at(p: vec3f) -> vec3f { return vec3f(textureSampleLevel(${t}, s, (p + face(0)) / NF, 0.).x, textureSampleLevel(${t}, s, (p + face(1)) / NF, 0.).y, textureSampleLevel(${t}, s, (p + face(2)) / NF, 0.).z); }\n`;
const main = '@compute @workgroup_size(8, 8, 4) fn main(@builtin(global_invocation_id) g: vec3u) {\n  let i = vec3i(g);';
const coarse = main + ' if (any(i >= N)) { return; }\n', fine = main + ' if (any(i >= M)) { return; }\n';
const relax = parity => ['p:rw d:t', '', coarse + `
  if (!inside(i) || ((i.x + i.y + i.z) & 1) != ${parity}) { return; }
  let c = textureLoad(p, i).x; let floor_ = select(0., 1., i.z == 1);
  let q = textureLoad(p, i + X).x + textureLoad(p, i - X).x + textureLoad(p, i + Y).x + textureLoad(p, i - Y).x + textureLoad(p, i + Z).x + (1. - floor_) * textureLoad(p, i - Z).x;
  textureStore(p, i, vec4f(c + u.relax * ((q - textureLoad(d, i, 0).x) / (6. - floor_) - c)));
}`];

export const PASSES = {
  // Emitters are spheres that blow dust from their skin only.
  emit: ['E:em amount:h4 speed:h4', 'struct Emitter { c: vec3f, r: f32, v: vec3f, d: f32, out: f32, x: f32, y: f32, z: f32 }', coarse + `
  let x = vec3f(g) + .5; var weight = 0.; var dens = 0.; var core = 0.; var hi = vec3f(0.); var lo = vec3f(0.);
  for (var k = 0u; k < u32(u.emitters); k++) {
    let m = E[k]; let r = x - m.c; let l = length(r);
    if (l < m.r) { core = 1.; }
    let gap = abs(l - m.r * .97); if (gap >= .95) { continue; }
    let w = 1. - gap / 1.5; weight = max(weight, w); dens = max(dens, w * m.d);
    let v = m.v + r / max(l, 1e-4) * m.out; hi = max(hi, v); lo = min(lo, v);
  }
  textureStore(amount, i, vec4f(weight, dens, core, 0.)); textureStore(speed, i, vec4f(hi + lo, select(0., 1., weight > 0.)));
}`],
  // Cells that are already thicker than the emitter keep their dust.
  keep: ['d:t em:t o:h4', '', coarse + `
  let e = textureLoad(em, i, 0); textureStore(o, i, vec4f(e.x, max(e.y, textureLoad(d, i, 0).x), e.z, 0.));
}`],
  source: ['d:t em:t o:r1', '', coarse + `
  let e = textureLoad(em, i, 0); var x = textureLoad(d, i, 0).x;
  if (e.x > 0.) { x = e.y; } if (!inside(i)) { x = 0.; }
  textureStore(o, i, vec4f(x * u.fade));
}`],
  // MacCormack advection: one step there, one back, then correct by half the error where that stays within the neighbours.
  moveD: ['d:t V:t o:r1', mac('V'), coarse + `
  let x = vec3f(g) + .5; textureStore(o, i, textureSampleLevel(d, s, (x - u.way * u.dt * Vat(x)) / NF, 0.));
}`],
  fixD: ['d:t f:t b:t V:t o:r1', mac('V'), coarse + `
  let x = vec3f(g) + .5; let a = textureLoad(f, i, 0).x; var q = a + .5 * (textureLoad(d, i, 0).x - textureLoad(b, i, 0).x);
  let w = u.dt * Vat(x); let c = vec3i(floor(x - w - .5)); var lo = 1e9; var hi = -1e9;
  for (var k = 0; k < 8; k++) { let z = textureLoad(d, clamp(c + corner(k), vec3i(0), N - 1), 0).x; lo = min(lo, z); hi = max(hi, z); }
  if (!within(x - w, NF) || !within(x + w, NF) || q < lo || q > hi) { q = a; }
  textureStore(o, i, vec4f(select(0., q, inside(i))));
}`],
  moveV: ['A:t V:t o:v4', mac('V') + mac('A'), coarse + `
  if (!inside(i)) { textureStore(o, i, vec4f(0.)); return; }
  let c = vec3f(g) + .5; let k = u.way * u.dt; let a = c - face(0); let b = c - face(1); let d = c - face(2);
  textureStore(o, i, vec4f(Aat(a - k * Vat(a)).x, Aat(b - k * Vat(b)).y, Aat(d - k * Vat(d)).z, 0.));
}`],
  fixV: ['V:t f:t b:t o:v4', mac('V') + `
fn limit(y: vec3f, a: u32, q: f32, r: f32) -> f32 {
  let w = u.dt * Vat(y); let p = y - w; if (!within(p, NF) || !within(y + w, NF)) { return r; }
  let c = vec3i(floor(p + face(a) - .5)); var lo = 1e9; var hi = -1e9;
  for (var k = 0; k < 8; k++) { let z = textureLoad(V, clamp(c + corner(k), vec3i(0), N - 1), 0)[a]; lo = min(lo, z); hi = max(hi, z); }
  return select(q, r, q < lo || q > hi);
}
`, coarse + `
  if (!inside(i)) { textureStore(o, i, vec4f(0.)); return; }
  let c = vec3f(g) + .5; let F = textureLoad(f, i, 0).xyz; let q = F + .5 * (textureLoad(V, i, 0).xyz - textureLoad(b, i, 0).xyz);
  textureStore(o, i, vec4f(limit(c - face(0), 0, q.x, F.x), limit(c - face(1), 1, q.y, F.y), limit(c - face(2), 2, q.z, F.z), 0.));
}`],
  centre: ['V:t o:v4', '', coarse + `
  let j = min(i + 1, N - 1); let a = textureLoad(V, i, 0).xyz;
  textureStore(o, i, vec4f(.5 * (a + vec3f(textureLoad(V, vec3i(j.x, i.yz), 0).x, textureLoad(V, vec3i(i.x, j.y, i.z), 0).y, textureLoad(V, vec3i(i.xy, j.z), 0).z)), 0.));
}`],
  curl: ['C:t o:v4', 'fn L(i: vec3i) -> vec3f { return textureLoad(C, clamp(i, vec3i(0), N - 1), 0).xyz; }\n', coarse + `
  let x = .5 * (L(i + X) - L(i - X)); let y = .5 * (L(i + Y) - L(i - Y)); let z = .5 * (L(i + Z) - L(i - Z));
  let w = vec3f(y.z - z.y, z.x - x.z, x.y - y.x); textureStore(o, i, vec4f(w, length(w)));
}`],
  // Wind drags only where there is dust.
  wind: ['V:t d:t o:v4', mac('V'), coarse + `
  var f = vec3f(0.); if (inside(i) && textureLoad(d, i, 0).x > 1e-6) { f = u.drag * (u.wind - Vat(vec3f(g) + .5)); }
  textureStore(o, i, vec4f(f, 0.));
}`],
  force: ['W:t wn:t o:v4', 'fn L(i: vec3i) -> f32 { return textureLoad(W, clamp(i, vec3i(0), N - 1), 0).w; }\n', coarse + `
  var f = vec3f(0.);
  if (inside(i)) {
    let h = .5 * vec3f(L(i + X) - L(i - X), L(i + Y) - L(i - Y), L(i + Z) - L(i - Z)); let l = length(h);
    if (l > 1e-6) { f = u.vorticity * cross(h / l, textureLoad(W, i, 0).xyz); }
    f += textureLoad(wn, i, 0).xyz;
  }
  textureStore(o, i, vec4f(f, 0.));
}`],
  // Forces, weight of the dust, and the speed given by the emitters (only where it is faster than the air already is).
  apply: ['V:t f:t d:t iv:t o:v4', '', coarse + `
  let a = textureLoad(f, i, 0).xyz; let x = max(i - X, vec3i(0)); let y = max(i - Y, vec3i(0)); let z = max(i - Z, vec3i(0));
  var v = textureLoad(V, i, 0).xyz + .5 * vec3f(a.x + textureLoad(f, x, 0).x, a.y + textureLoad(f, y, 0).y, a.z + textureLoad(f, z, 0).z);
  v.z += .5 * u.buoyancy * (textureLoad(d, i, 0).x + textureLoad(d, z, 0).x);
  let w = .5 * (textureLoad(iv, i, 0).xyz + vec3f(textureLoad(iv, x, 0).x, textureLoad(iv, y, 0).y, textureLoad(iv, z, 0).z));
  let m = select(max(min(v + w, min(v, w)), w), min(v + w, max(v, w)), w > vec3f(0.));
  v = select(v, m, abs(w) > vec3f(0.)); if (i.z <= 1) { v.z = 0.; }
  textureStore(o, i, vec4f(v, 0.));
}`],
  divergence: ['V:t o:r1', '', coarse + `
  if (!inside(i)) { textureStore(o, i, vec4f(0.)); return; } let a = textureLoad(V, i, 0).xyz;
  textureStore(o, i, vec4f(textureLoad(V, i + X, 0).x - a.x + textureLoad(V, i + Y, 0).y - a.y + textureLoad(V, i + Z, 0).z - a.z));
}`],
  // Pressure: red black over relaxation, open sides and top, solid floor.
  relax0: relax(0), relax1: relax(1),
  project: ['V:t p:t o:v4', 'fn q(i: vec3i) -> f32 { return textureLoad(p, max(i, vec3i(0)), 0).x; }\n', coarse + `
  var v = vec3f(0.); let me = inside(i); let c = select(0., q(i), me); let a = textureLoad(V, i, 0).xyz;
  if (me || inside(i - X)) { v.x = a.x - c + q(i - X); }
  if (me || inside(i - Y)) { v.y = a.y - c + q(i - Y); }
  if ((me || inside(i - Z)) && i.z > 1) { v.z = a.z - c + q(i - Z); }
  textureStore(o, i, vec4f(v, 0.));
}`],
  fastest: ['V:t top:max', '', coarse + `
  atomicMax(&top[0], u32(min(length(textureLoad(V, i, 0).xyz), 4e5) * 1e4));
}`],
  // Fine detail (wavelet turbulence): noise is added where the coarse flow carries energy near its own cell size.
  energy: ['V:t o:r1', mac('V'), coarse + `
  let v = Vat(vec3f(g) + .5); textureStore(o, i, vec4f(.5 * dot(v, v)));
}`],
  band: ['e:t o:r1', '', coarse + `
  let x = vec3f(g) + .5; var l = 0.;
  for (var k = 0; k < 8; k++) { l += textureSampleLevel(e, s, (x + vec3f(corner(k)) * 2. - 1.) / NF, 0.).x; }
  textureStore(o, i, vec4f(sqrt(abs(textureLoad(e, i, 0).x - l * .125))));
}`],
  smooth_: ['e:t o:r1', 'fn L(i: vec3i) -> f32 { return textureLoad(e, clamp(i, vec3i(0), N - 1), 0).x; }\n', coarse + `
  textureStore(o, i, vec4f((L(i + X) + L(i - X) + L(i + Y) + L(i - Y) + L(i + Z) + L(i - Z)) / 6.));
}`],
  carryNoise: ['q:t V:t o:v4', mac('V'), coarse + `
  let x = vec3f(g) + .5; let v = Vat(x) * u.slip; textureStore(o, i, vec4f(textureSampleLevel(q, s, (x - v) / NF, 0.).xyz - v, 0.));
}`],
  fineV: ['V:t w:t q0:t q1:t tile:t wrap:s o:h4', mac('V'), fine + `
  let p = (vec3f(g) + .5) / UP; let c = p / NF; let k = textureSampleLevel(w, s, c, 0.).x * u.noise;
  let a = (p + textureSampleLevel(q0, s, c, 0.).xyz) * u.noiseScale / 64.; let b = (p + textureSampleLevel(q1, s, c, 0.).xyz) * u.noiseScale / 64. + vec3f(.37, .61, .13);
  textureStore(o, i, vec4f(Vat(p) + k * (u.blendA * textureSampleLevel(tile, wrap, a, 0.).xyz + u.blendB * textureSampleLevel(tile, wrap, b, 0.).xyz), 0.));
}`],
  fineSource: ['d:t em:t o:r1', '', fine + `
  let e = textureSampleLevel(em, s, (vec3f(g) + .5) / MF, 0.); var x = textureLoad(d, i, 0).x;
  if (e.x > 1e-4 || e.z > .5) { x = e.y * UP; } if (any(i < vec3i(1)) || any(i > M - 2)) { x = 0.; }
  textureStore(o, i, vec4f(x * u.fadeFine));
}`],
  moveFine: ['d:t v:t o:r1', '', fine + `
  textureStore(o, i, textureSampleLevel(d, s, (vec3f(g) + .5 - u.way * u.frame * textureLoad(v, i, 0).xyz) / MF, 0.));
}`],
  fixFine: ['d:t f:t b:t v:t o:r1', '', fine + `
  let a = textureLoad(f, i, 0).x; var q = a + .5 * (textureLoad(d, i, 0).x - textureLoad(b, i, 0).x);
  let w = u.frame * textureLoad(v, i, 0).xyz; let x = vec3f(g) + .5; let c = vec3i(floor(vec3f(g) - w)); var lo = 1e9; var hi = -1e9;
  for (var k = 0; k < 8; k++) { let z = textureLoad(d, clamp(c + corner(k), vec3i(0), M - 1), 0).x; lo = min(lo, z); hi = max(hi, z); }
  if (!within(x - w, MF) || !within(x + w, MF) || q < lo || q > hi) { q = a; }
  textureStore(o, i, vec4f(q));
}`],
  pack: ['d:t O:out', '', `@compute @workgroup_size(8, 8, 4) fn main(@builtin(global_invocation_id) g: vec3u) {
  let m = vec3u(M); if (g.x * 2u >= m.x || g.y >= m.y || g.z >= m.z) { return; } let i = vec3i(i32(g.x) * 2, vec2i(g.yz));
  O[(g.z * m.y + g.y) * (m.x / 2u) + g.x] = pack2x16float(vec2f(textureLoad(d, i, 0).x, textureLoad(d, i + X, 0).x));
}`],
  clear4: ['o:v4', '', coarse + 'textureStore(o, i, vec4f(0.)); }'],
  clear1: ['o:r1', '', coarse + 'textureStore(o, i, vec4f(0.)); }'],
  clearFine: ['o:r1', '', fine + 'textureStore(o, i, vec4f(0.)); }'],
};
