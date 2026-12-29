// SPDX-License-Identifier: GPL-3.0-or-later
// Compute passes of the cloth solver. Buffers after a name: ' written, " atomic.
//  X V position, speed at the start of the step   VN speed from the solver   TX TV trial position and movement   DC what collisions changed
//  PIN point in cloth space, w = pin strength (2 = fixed)   SP springs   BD bends   TR triangles   VA springs of a point   GL bends and triangles of a point
//  SO BO TO their forces   AD diagonal blocks (second w = 1: fixed)   R D E Q DV conjugate gradient   PT PU partial sums   S its state
//  MB motion of the bodies   HU convex pieces   PL their planes   IM strongest push on a point   HN NX TC hash grid   PR close triangle pairs   CT contacts
export const NONE = 0xffffffff;
export const TYPES = { SP: 'Spring', BD: 'Bend', TR: 'vec4u', VA: 'u32', GL: 'u32', SO: 'SpringForce', BO: 'BendForce', TO: 'WindForce', AR: 'vec4u', IM: 'i32', HU: 'Hull', HN: 'u32', NX: 'u32', PR: 'vec2u', CT: 'Contact', AP: 'vec4u', AC: 'vec4u', OV: 'u32' };

export const head = (n, groups) => /* wgsl */`
struct P {
  dt: f32, inv: f32, u0: f32, u1: f32, wind: vec3f, flow: f32, frame: u32, bodies: u32, points: u32, springs: u32, A: array<vec4f, 3>, B: array<vec4f, 3>,
  tension: f32, tensionD: f32, compression: f32, compressionD: f32, shear: f32, shearD: f32, z0: f32, bendD: f32, mass: f32, air: f32, pin: f32, perFrame: f32, gap: f32, rub: f32, selfGap: f32, selfRub: f32,
  g: vec3f, z1: f32, step: u32, hulls: u32, tris: u32, z2: u32, reach: f32, z3: f32, z4: f32, z5: f32,
}
struct Spring { i: u32, j: u32, L: f32, shear: u32 }
struct SpringForce { b: vec4f, a: vec4f, c: vec4f }
struct Bend { i: u32, j: u32, a: array<u32, 4>, b: array<u32, 4>, rest: f32, k: f32 }
struct BendForce { a: vec4f, b: vec4f, e: vec4f }
struct WindForce { n: vec4f, f: vec4f }
struct Contact { n: vec4f, w: vec4f, t: vec2u, z: vec2u }
struct Hull { body: f32, first: f32, count: f32, z: f32, c: vec3f, r: f32 }
@group(0) @binding(0) var<uniform> p: P;
const NONE = 0xffffffffu; const N = ${n}u; const GROUPS = ${groups}u;
fn place(a: array<vec4f, 3>, x: vec3f) -> vec3f { let h = vec4f(x, 1.); return vec3f(dot(a[0], h), dot(a[1], h), dot(a[2], h)); }
fn pinAt(c: vec3f, u: f32) -> vec3f { return mix(place(p.A, c), place(p.B, c), u); }
fn sym(a: vec4f, b: vec4f, v: vec3f) -> vec3f { return vec3f(a.x * v.x + a.w * v.y + b.x * v.z, a.w * v.x + a.y * v.y + b.y * v.z, b.x * v.x + b.y * v.y + a.z * v.z); }
`;
const main = size => `@compute @workgroup_size(${size ?? 64}) fn main(@builtin(global_invocation_id) g: vec3u, @builtin(local_invocation_index) li: u32, @builtin(workgroup_id) wi: vec3u) {\n  let i = g.x;`;
const points = main() + ' if (i >= N) { return; }\n';
const summed = 'var<workgroup> w: array<f32, 64>;\n';
const total = out => `
  w[li] = v; workgroupBarrier();
  if (li == 0u) { var s = 0.; for (var k = 0u; k < 64u; k++) { s += w[k]; } ${out}[wi.x] = vec4f(s, 0., 0., 0.); }
}`;
// Every point keeps only the strongest push of each sign, as fixed point numbers so that the order does not matter.
const push = `
fn push(i: u32, q: vec3f) {
  let k = vec3i(clamp(q * 4e7, vec3f(-2e9), vec3f(2e9)));
  for (var c = 0u; c < 3u; c++) {
    if (k[c] > 0) { if (k[c] > atomicLoad(&IM[i * 8u + c])) { atomicMax(&IM[i * 8u + c], k[c]); } }
    else if (k[c] < 0) { if (k[c] < atomicLoad(&IM[i * 8u + 3u + c])) { atomicMin(&IM[i * 8u + 3u + c], k[c]); } }
  }
}
`;
// Conjugate gradient. The direction moves between two buffers, D and E.
const multiply = (from, to) => [`SP VA SO AD R S ${from} ${to}' Q' PT'`, summed, main() + `
  var v = 0.;
  if (i < N) {
    let be = S[0].w; let d = R[i].xyz + be * ${from}[i].xyz;
    if (AD[i * 2u + 1u].w > 0.) { Q[i] = vec4f(0.); ${to}[i] = vec4f(0.); }
    else {
      ${to}[i] = vec4f(d, 0.); var q = sym(AD[i * 2u], AD[i * 2u + 1u], d);
      for (var k = 0u; k < 8u; k++) {
        let e = VA[i * 8u + k]; if (e == NONE) { break; } let s = SP[e >> 1u]; let j = select(s.j, s.i, (e & 1u) == 1u);
        q -= sym(SO[e >> 1u].a, SO[e >> 1u].c, R[j].xyz + be * ${from}[j].xyz);
      }
      Q[i] = vec4f(q, 0.); v = dot(d, q);
    }
  }` + total('PT')];
const advance = dir => [`${dir} Q S PT DV' R' PU'`, summed + 'var<workgroup> shared_: f32;\n', main() + `
  if (li == 0u) { var s = 0.; for (var k = 0u; k < GROUPS; k++) { s += PT[k].x; } shared_ = S[0].x / s; }
  let a = workgroupUniformLoad(&shared_); var v = 0.;
  if (i < N) { DV[i] += ${dir}[i] * a; let r = R[i] - Q[i] * a; R[i] = r; v = dot(r.xyz, r.xyz); }` + total('PU')];

export const passes = ({ cells, cell, maxPairs, maxContacts, tolerance }) => {
  const grid = `const H = ${cell};
fn slot(c: vec3i) -> u32 { return ((u32(c.x) * 73856093u) ^ (u32(c.y) * 19349663u) ^ (u32(c.z) * 83492791u)) & ${cells - 1}u; }
fn key(c: vec3i) -> u32 { return (u32(c.x) & 1023u) | ((u32(c.y) & 1023u) << 10u) | ((u32(c.z) & 511u) << 20u); }
`, PAIRS = `HN[${cells}u]`, CONTACTS = `HN[${cells}u + 1u]`;
  return {
    pin: ["PIN V'", '', points + '  let c = PIN[i]; if (c.w >= 2.) { V[i] = vec4f((place(p.B, c.xyz) - place(p.A, c.xyz)) * p.perFrame, 0.); }\n}'],

    springs: ["SP X V SO'", 'fn outer_(d: vec3f) -> mat3x3f { return mat3x3f(d * d.x, d * d.y, d * d.z); }\n', main() + `
  if (i >= p.springs) { return; }
  let s = SP[i]; let xi = X[s.i].xyz; let xj = X[s.j].xyz; let vi = V[s.i].xyz; let vj = V[s.j].xyz; let e = xj - xi; let l = length(e); let d = e / max(l, 1e-9);
  let I = mat3x3f(1., 0., 0., 0., 1., 0., 0., 0., 1.); var f = 0.; var c = 0.; var J = mat3x3f(); let L = s.L;
  if (l >= L && l > 0.) {
    let k = select(p.tension, p.shear, s.shear == 1u); c = select(p.tensionD, p.shearD, s.shear == 1u); f = k * (l - L); J = ((I - outer_(d)) * (L / l) - I) * k;
  } else if (s.shear == 0u) {                      // pressed together the cloth buckles instead of shrinking (Choi and Ko 2002)
    let k = p.compression; c = p.compressionD; let x = l / L; let a = k * (((-11.541 * x + 34.193) * x - 39.083) * x * x + 23.116 * x - 9.713); let b = k * (l - L);
    if (a < b) { f = b; J = outer_(d) * (-k); } else { f = a; J = outer_(d) * (-k * (((-46.164 * x + 102.579) * x - 78.166) * x + 23.116)); }
  } else { SO[i] = SpringForce(vec4f(0.), vec4f(0.), vec4f(0.)); return; }
  let F = d * (f + c * dot(vj - vi, d)); let b = p.dt * F + p.dt * p.dt * (J * (vi - vj)); let Q = outer_(d) * (p.dt * c) - J * (p.dt * p.dt);
  SO[i] = SpringForce(vec4f(b, 0.), vec4f(Q[0].x, Q[1].y, Q[2].z, Q[0].y), vec4f(Q[0].z, Q[1].z, 0., 0.));
}`],

    bends: ["BD X V BO'", 'fn normal(a: vec3f, b: vec3f, c: vec3f) -> vec3f { let q = cross(a - b, b - c); return q / max(length(q), 1e-20); }\n', main() + `
  if (i >= arrayLength(&BD)) { return; } let b = BD[i]; if (b.i == b.j) { return; }
  var ma = vec3f(0.); var mb = vec3f(0.); var va = vec3f(0.); var vb = vec3f(0.); var na = 0.; var nb = 0.;
  for (var k = 0u; k < 4u; k++) {
    if (b.a[k] != NONE) { ma += X[b.a[k]].xyz; va += V[b.a[k]].xyz; na += 1.; }
    if (b.b[k] != NONE) { mb += X[b.b[k]].xyz; vb += V[b.b[k]].xyz; nb += 1.; }
  }
  let xi = X[b.i].xyz; let xj = X[b.j].xyz; let da = normal(xj, xi, ma / na); let db = normal(xi, xj, mb / nb); let e = normalize(xi - xj);
  let angle = atan2(dot(cross(da, db), e), dot(da, db)); let ve = .5 * (V[b.i].xyz + V[b.j].xyz);
  let f = b.k * (angle - b.rest) - p.bendD * (dot(va / na - ve, da) + dot(vb / nb - ve, db));
  BO[i] = BendForce(vec4f(da * (f / na), 0.), vec4f(db * (f / nb), 0.), vec4f((da + db) * (-.5 * f), 0.));
}`],

    wind: ["TR X V TO'", '', main() + `
  if (i >= p.tris) { return; } let t = TR[i]; let a = X[t.x].xyz; let b = X[t.y].xyz; let c = X[t.z].xyz;
  let q = cross(a - b, b - c); let l = length(q); let m = q / max(l, 1e-20); let k = .02 * (l * .5) / 12.;
  let f = vec3f(dot(p.wind - p.flow * V[t.x].xyz, m), dot(p.wind - p.flow * V[t.y].xyz, m), dot(p.wind - p.flow * V[t.z].xyz, m)) * k;
  TO[i] = WindForce(vec4f(m, f.x + f.y + f.z), vec4f(f, 0.));
}`],

    // The linear system of one implicit step: right hand side R and the diagonal blocks AD.
    assemble: ["PIN X V VA GL SO BO TO AD' R'", '', points + `
  let c = PIN[i]; if (c.w >= 2.) { R[i] = vec4f(0.); AD[i * 2u] = vec4f(1., 1., 1., 0.); AD[i * 2u + 1u] = vec4f(0., 0., 0., 1.); return; }
  let v = V[i].xyz; var f = p.g * p.mass - p.air * v;
  for (var k = GL[i]; k < GL[i + 1u]; k++) {
    let e = GL[N + 1u + k]; let q = e >> 2u;
    switch (e & 3u) {
      case 0u: { f += BO[q].a.xyz; } case 1u: { f += BO[q].b.xyz; } case 2u: { f += BO[q].e.xyz; }
      default: { let t = TO[q >> 2u]; f += t.n.xyz * (t.n.w + t.f[q & 3u]); }
    }
  }
  var b = p.dt * f; var dg = p.mass + p.dt * p.air;
  if (c.w > 1.2e-7) { let k = c.w * p.pin; b += p.dt * k * (pinAt(c.xyz, p.u0) - X[i].xyz) - p.dt * p.dt * k * v; dg += p.dt * p.dt * k; }
  var A = vec4f(dg, dg, dg, 0.); var B = vec4f(0.);
  for (var k = 0u; k < 8u; k++) { let e = VA[i * 8u + k]; if (e == NONE) { break; } let s = SO[e >> 1u]; b += select(s.b.xyz, -s.b.xyz, (e & 1u) == 1u); A += s.a; B += s.c; }
  AD[i * 2u] = A; AD[i * 2u + 1u] = B; R[i] = vec4f(b, 0.);
}`],
    begin: ["R DV' PT'", summed, main() + '\n  var v = 0.; if (i < N) { v = dot(R[i].xyz, R[i].xyz); DV[i] = vec4f(0.); }' + total('PT')],
    begin2: ["PT S' AR'", '', main(1) + `
  var s = 0.; for (var k = 0u; k < GROUPS; k++) { s += PT[k].x; }
  let go = select(0u, 1u, s > 1e-30); S[0] = vec4f(s, s * ${tolerance}, 0., 0.); S[1] = vec4f(0., 1. - f32(go), 0., 0.); AR[0] = vec4u(go * GROUPS, 1u, 1u, 0u);
}`],
    multiply0: multiply('D', 'E'), multiply1: multiply('E', 'D'), advance0: advance('E'), advance1: advance('D'),
    check: ["PU S' AR'", '', main(1) + `
  if (S[1].y > 0.) { return; } var s = 0.; for (var k = 0u; k < GROUPS; k++) { s += PU[k].x; }
  S[0].w = s / S[0].x; S[0].x = s; S[1].x += 1.; if (!(s > S[0].y)) { AR[0].x = 0u; S[1].y = 1.; }
}`],
    speed: ["V DV X S VN' TX' TV' DC' LG'", '', points + `
  if (i == 0u) { LG[p.step] = vec4f(S[1].x, S[0].x, S[0].y, 0.); }
  let v = V[i].xyz + DV[i].xyz; VN[i] = vec4f(v, 0.); TV[i] = vec4f(v * p.dt, 0.); TX[i] = vec4f(X[i].xyz + v * p.dt, 0.); DC[i] = vec4f(0.);
}`],

    // Triangles of the cloth against convex pieces that move as solids.
    bodies: ['TX TV TR PIN HU PL MB IM"', push + 'fn motion(o: u32, f: u32) -> array<vec4f, 3> { let k = (f * p.bodies + o) * 3u; return array<vec4f, 3>(MB[k], MB[k + 1u], MB[k + 2u]); }\n', main() + `
  if (i >= p.tris) { return; } let t = TR[i]; if (PIN[t.x].w >= 2. && PIN[t.y].w >= 2. && PIN[t.z].w >= 2.) { return; }
  let x0 = TX[t.x].xyz; let x1 = TX[t.y].xyz; let x2 = TX[t.z].xyz; let v1 = (TV[t.x].xyz + TV[t.y].xyz + TV[t.z].xyz) / 3.; let size = max(max(distance(x0, x1), distance(x0, x2)), distance(x1, x2));
  var last = NONE; var turn = mat3x3f(); var y0 = vec3f(0.); var y1 = vec3f(0.); var y2 = vec3f(0.); var A = array<vec4f, 3>(); var B = array<vec4f, 3>();
  for (var h = 0u; h < p.hulls; h++) {
    let H = HU[h]; let body = u32(H.body);
    if (body != last) {
      last = body; A = motion(body, p.frame - 1u); B = motion(body, p.frame); let a0 = mix(A[0], B[0], p.u1); let a1 = mix(A[1], B[1], p.u1); let a2 = mix(A[2], B[2], p.u1);
      turn = mat3x3f(vec3f(a0.x, a1.x, a2.x), vec3f(a0.y, a1.y, a2.y), vec3f(a0.z, a1.z, a2.z)); let w = vec3f(a0.w, a1.w, a2.w); y0 = (x0 - w) * turn; y1 = (x1 - w) * turn; y2 = (x2 - w) * turn;
    }
    if (distance(y0, H.c) > H.r + p.gap + size) { continue; }
    var depth = -1e9; var bn = vec3f(0.); var y = y0; let first = u32(H.first);
    for (var k = first; k < first + u32(H.count); k++) {
      let q = PL[k]; let d = vec3f(dot(q.xyz, y0), dot(q.xyz, y1), dot(q.xyz, y2)) - q.w; let m = min(d.x, min(d.y, d.z));
      if (m > depth) { depth = m; bn = q.xyz; y = select(select(y2, y1, d.y <= d.z), y0, d.x <= min(d.y, d.z)); if (depth > p.gap * 1.125) { break; } }
    }
    if (depth > p.gap * 1.125) { continue; }
    let nn = normalize(turn * bn); let v2 = (place(B, y) - place(A, y)) * (p.u1 - p.u0); let rel = v2 - v1; let mg = dot(rel, nn); let d = p.gap - max(depth, 0.); var q = vec3f(0.);
    if (mg > 0.) {
      let s = rel - nn * mg; let l = length(s); let mt = min(p.rub * mg, l); if (mt > 1.2e-7) { q += s / l * (mt / 4.5); }
      let im = mg / 1.5; q += nn * (im / 3.);
      if (mg < .1 * d * p.inv && d > 1.2e-7) { var r = min(d * p.dt, .1 * d * p.inv - mg); if (im > 1.2e-7) { r = min(r, 5. * im); } r = max(im, r); q += nn * (r / 1.5); }
    } else if (d > 1.2e-7) { q = nn * (d * p.dt / 13.5); } else { continue; }
    push(t.x, q); push(t.y, q); push(t.z, q);
  }
}`],
    pushed: ["PIN IM\" TV' DC'", '', points + `
  var q = vec3f(0.);
  for (var k = 0u; k < 3u; k++) {
    let a = atomicLoad(&IM[i * 8u + k]); let b = atomicLoad(&IM[i * 8u + 3u + k]);
    if (a != 0) { atomicStore(&IM[i * 8u + k], 0); } if (b != 0) { atomicStore(&IM[i * 8u + 3u + k], 0); }
    q[k] = f32(select(b, a, a >= -b)) / 4e7;
  }
  if (all(q == vec3f(0.))) { return; } TV[i] += vec4f(q, 0.); DC[i] += vec4f(q, 0.);
}`],
    trial: ["PIN X TV TX'", '', main() + ' if (i < N && PIN[i].w < 2.) { TX[i] = X[i] + TV[i]; }\n}'],
    finish: ["PIN X' V' VN DC", '', points + `
  let c = PIN[i]; if (c.w >= 2.) { X[i] = vec4f(pinAt(c.xyz, p.u1), 0.); return; }
  let v = VN[i].xyz + DC[i].xyz * p.inv; V[i] = vec4f(v, 0.); X[i] += vec4f(v * p.dt, 0.);
}`],

    // Cloth against itself: triangles are sorted into a hash grid once per step, near pairs are kept, and measured again in every round.
    clearGrid: ['HN"', '', main() + ` atomicStore(&HN[i], NONE); if (i < 4u) { atomicStore(&HN[${cells}u + i], 0u); }\n}`],
    fillGrid: ["TR X PIN HN\" NX' TC'", grid, main() + `
  if (i >= p.tris) { return; } let t = TR[i]; let a = X[t.x].xyz; let b = X[t.y].xyz; let e = X[t.z].xyz; let c = vec3i(floor((a + b + e) / 3. / H));
  TC[i * 2u] = vec4f(min(a, min(b, e)), bitcast<f32>(key(c))); TC[i * 2u + 1u] = vec4f(max(a, max(b, e)), select(0., 1., PIN[t.x].w >= 2. && PIN[t.y].w >= 2. && PIN[t.z].w >= 2.));
  NX[i] = atomicExchange(&HN[slot(c)], i);
}`],
    pairs: ["TR X TC NX HN\" PR'", grid + `
fn overlap(a: mat3x3f, b: mat3x3f, x: vec3f, e: f32) -> bool { let u = x * a; let v = x * b; return min(u.x, min(u.y, u.z)) - e <= max(v.x, max(v.y, v.z)) + e && min(v.x, min(v.y, v.z)) - e <= max(u.x, max(u.y, u.z)) + e; }
fn near(a: mat3x3f, b: mat3x3f, e: f32) -> bool {
  return overlap(a, b, vec3f(1., 1., 1.), e) && overlap(a, b, vec3f(1., -1., 1.), e) && overlap(a, b, vec3f(1., 1., -1.), e) && overlap(a, b, vec3f(1., -1., -1.), e) && overlap(a, b, vec3f(1., 1., 0.), e)
    && overlap(a, b, vec3f(1., 0., 1.), e) && overlap(a, b, vec3f(0., 1., 1.), e) && overlap(a, b, vec3f(1., -1., 0.), e) && overlap(a, b, vec3f(1., 0., -1.), e) && overlap(a, b, vec3f(0., 1., -1.), e);
}
`, main() + `
  if (i >= p.tris) { return; } let t = TR[i].xyz; let lo = TC[i * 2u].xyz - p.reach; let U = TC[i * 2u + 1u]; let hi = U.xyz + p.reach; let A = mat3x3f(X[t.x].xyz, X[t.y].xyz, X[t.z].xyz); let c0 = vec3i(floor((A[0] + A[1] + A[2]) / 3. / H));
  let A0 = mat3x3f(vec3f(0.), A[1] - A[0], A[2] - A[0]); var L: array<vec2u, 16>; var n = 0u;
  for (var z = -1; z <= 1; z++) { for (var y = -1; y <= 1; y++) { for (var x = -1; x <= 1; x++) {
    let c = c0 + vec3i(x, y, z); let k = key(c); var j = atomicLoad(&HN[slot(c)]); var guard = 0u;
    for (; j != NONE && guard < p.tris; j = NX[j]) {
      guard++; if (j <= i) { continue; } let a = TC[j * 2u]; if (bitcast<u32>(a.w) != k || any(a.xyz > hi)) { continue; }
      let b = TC[j * 2u + 1u]; if (any(b.xyz < lo) || (U.w > 0. && b.w > 0.)) { continue; }
      let s = TR[j].xyz; if (any(s == t) || any(s.yzx == t) || any(s.zxy == t)) { continue; }
      if (!near(A0, mat3x3f(X[s.x].xyz - A[0], X[s.y].xyz - A[0], X[s.z].xyz - A[0]), p.reach * .5)) { continue; }
      L[n] = vec2u(i, j); n++;
      if (n == 16u) { let o = atomicAdd(&${PAIRS}, n); for (var q = 0u; q < n; q++) { if (o + q < ${maxPairs}u) { PR[o + q] = L[q]; } } n = 0u; }
    }
  } } }
  if (n > 0u) { let o = atomicAdd(&${PAIRS}, n); for (var q = 0u; q < n; q++) { if (o + q < ${maxPairs}u) { PR[o + q] = L[q]; } } }
}`],
    pairCount: ["HN\" AP' OV'", '', main(1) + ` let c = atomicLoad(&${PAIRS}); if (c > ${maxPairs}u) { OV[0] += 1u; } OV[2] = max(OV[2], c); AP[0] = vec4u((min(c, ${maxPairs}u) + 63u) / 64u, 1u, 1u, 0u);\n}`],
    clearContacts: ['HN"', '', main(1) + ` atomicStore(&${CONTACTS}, 0u);\n}`],
    contacts: ["TR TX PR HN\" CT'", `
struct Cross { hit: bool, kind: i32, p: vec3f, q: vec3f }
struct Range { lo: f32, hi: f32, p: vec3f, q: vec3f }
fn closest(p: vec3f, a: vec3f, b: vec3f, c: vec3f) -> vec3f {      // barycentric weights of the point of a triangle that is nearest to p
  let ab = b - a; let ac = c - a; let ap = p - a; let d1 = dot(ab, ap); let d2 = dot(ac, ap); if (d1 <= 0. && d2 <= 0.) { return vec3f(1., 0., 0.); }
  let bp = p - b; let d3 = dot(ab, bp); let d4 = dot(ac, bp); if (d3 >= 0. && d4 <= d3) { return vec3f(0., 1., 0.); }
  let vc = d1 * d4 - d3 * d2; if (vc <= 0. && d1 >= 0. && d3 <= 0.) { let v = d1 / (d1 - d3); return vec3f(1. - v, v, 0.); }
  let cq = p - c; let d5 = dot(ab, cq); let d6 = dot(ac, cq); if (d6 >= 0. && d5 <= d6) { return vec3f(0., 0., 1.); }
  let vb = d5 * d2 - d1 * d6; if (vb <= 0. && d2 >= 0. && d6 <= 0.) { let w = d2 / (d2 - d6); return vec3f(1. - w, 0., w); }
  let va = d3 * d6 - d5 * d4; if (va <= 0. && (d4 - d3) >= 0. && (d5 - d6) >= 0.) { let w = (d4 - d3) / ((d4 - d3) + (d5 - d6)); return vec3f(0., 1. - w, w); }
  let q = 1. / (va + vb + vc); return vec3f(1. - (vb + vc) * q, vb * q, vc * q);
}
fn edges(p1: vec3f, q1: vec3f, p2: vec3f, q2: vec3f) -> mat2x3f {   // nearest points of two segments
  let d1 = q1 - p1; let d2 = q2 - p2; let r = p1 - p2; let a = dot(d1, d1); let e = dot(d2, d2); let f = dot(d2, r); let c = dot(d1, r); let b = dot(d1, d2); let dn = a * e - b * b;
  var s = 0.; if (dn > 1e-7 * a * e) { s = clamp((b * f - c * e) / dn, 0., 1.); } var t = (b * s + f) / max(e, 1e-20);
  if (t < 0.) { t = 0.; s = clamp(-c / max(a, 1e-20), 0., 1.); } else if (t > 1.) { t = 1.; s = clamp((b - c) / max(a, 1e-20), 0., 1.); }
  return mat2x3f(p1 + d1 * s, p2 + d2 * t);
}
fn same(a: f32, b: f32) -> bool { return a != 0. && b != 0. && (a < 0.) == (b < 0.); }
fn range_(T: mat3x3f, s: vec3f, D: vec3f) -> Range {
  var a = T[0]; var b = T[1]; var c = T[2]; var sa = s.x; var sb = s.y; var sc = s.z;
  if (same(s.x, s.y)) { a = T[1]; b = T[2]; c = T[0]; sa = s.y; sb = s.z; sc = s.x; } else if (same(s.y, s.z)) { a = T[2]; b = T[0]; c = T[1]; sa = s.z; sb = s.x; sc = s.y; }
  let db = dot(D, b); if (sb == 0.) { return Range(db, db, b, b); }
  let f0 = sb / (sb - sa); let f1 = sb / (sb - sc); let o0 = f0 * dot(D, a - b); let o1 = f1 * dot(D, c - b); let P = mix(b, a, f0); let Q = mix(b, c, f1);
  if (o0 > o1) { return Range(db + o1, db + o0, Q, P); } return Range(db + o0, db + o1, P, Q);
}
fn crossing(A: mat3x3f, B: mat3x3f) -> Cross {                       // where two triangles cut through each other
  let no = Cross(false, 0, vec3f(0.), vec3f(0.)); let na = normalize(cross(A[0] - A[1], A[2] - A[1]) + vec3f(1e-20)); let s1 = vec3f(dot(na, B[0] - A[1]), dot(na, B[1] - A[1]), dot(na, B[2] - A[1]));
  if (all(s1 == vec3f(0.)) || all(s1 > vec3f(0.)) || all(s1 < vec3f(0.))) { return no; }
  let nb = normalize(cross(B[0] - B[1], B[2] - B[1]) + vec3f(1e-20)); let s0 = vec3f(dot(nb, A[0] - B[1]), dot(nb, A[1] - B[1]), dot(nb, A[2] - B[1]));
  if (all(s0 == vec3f(0.)) || all(s0 > vec3f(0.)) || all(s0 < vec3f(0.))) { return no; }
  let D = cross(na, nb); let a = range_(A, s0, D); let b = range_(B, s1, D); if (!(a.hi > b.lo && a.lo < b.hi)) { return no; }
  if (a.lo >= b.lo) { if (a.hi <= b.hi) { return Cross(true, 2, a.p, a.q); } return Cross(true, 1, a.p, b.q); }
  if (a.hi <= b.hi) { return Cross(true, 1, a.q, b.p); } return Cross(true, 0, b.p, b.q);
}
fn weights(v: vec3f, T: mat3x3f) -> vec2f {
  let p = T[0] - T[2]; let q = T[1] - T[2]; let r = v - T[2]; let a = dot(p, p); let b = dot(p, q); let c = dot(q, q); let e = dot(p, r); let f = dot(q, r); let d = a * c - b * b;
  if (abs(d) < 1.1920929e-7) { return vec2f(1. / 3.); } let w = max((e * c - b * f) / d, 0.); return vec2f(w, max((f - b * w) / c, 0.));
}
`, main() + `
  if (i >= min(atomicLoad(&${PAIRS}), ${maxPairs}u)) { return; }
  let pr = PR[i]; let t = TR[pr.x].xyz; let s = TR[pr.y].xyz; let o = TX[t.x].xyz; let A = mat3x3f(vec3f(0.), TX[t.y].xyz - o, TX[t.z].xyz - o); let B = mat3x3f(TX[s.x].xyz - o, TX[s.y].xyz - o, TX[s.z].xyz - o);
  let apart = max(max(min(A[0], min(A[1], A[2])) - max(B[0], max(B[1], B[2])), min(B[0], min(B[1], B[2])) - max(A[0], max(A[1], A[2]))), vec3f(0.)); if (dot(apart, apart) > p.reach * p.reach) { return; }
  let I = crossing(A, B); var ra = I.p; var rb = I.q; var v = rb - ra; var ds = 0.;
  if (!(I.hit && I.kind == 1)) {
    var m = 1e9;
    for (var k = 0; k < 3; k++) { let u = closest(A[k], B[0], B[1], B[2]); let q = B * u; let r = A[k] - q; let l = dot(r, r); if (l < m) { m = l; ra = A[k]; rb = q; } }
    for (var k = 0; k < 3; k++) { let u = closest(B[k], A[0], A[1], A[2]); let q = A * u; let r = B[k] - q; let l = dot(r, r); if (l < m) { m = l; ra = q; rb = B[k]; } }
    if (!I.hit) {
      for (var k = 0; k < 3; k++) { for (var j = 0; j < 3; j++) { let q = edges(A[k], A[(k + 1) % 3], B[j], B[(j + 1) % 3]); let r = q[0] - q[1]; let l = dot(r, r); if (l < m) { m = l; ra = q[0]; rb = q[1]; } } }
      ds = sqrt(m); v = ra - rb;
    } else { v = rb - ra; }
  }
  if (ds > p.reach + 1.2e-7 || dot(v, v) <= 1.1920929e-7) { return; }
  let wa = weights(ra, A); let wb = weights(rb, B); let c = atomicAdd(&${CONTACTS}, 1u); if (c < ${maxContacts}u) { CT[c] = Contact(vec4f(normalize(v), ds), vec4f(wa, wb), pr, vec2u(0u)); }
}`],
    contactCount: ["HN\" AC' OV'", '', main(1) + ` let c = atomicLoad(&${CONTACTS}); if (c > ${maxContacts}u) { OV[1] += 1u; } OV[3] = max(OV[3], c); AC[0] = vec4u((min(c, ${maxContacts}u) + 63u) / 64u, 1u, 1u, 0u);\n}`],
    itself: ['TR TV CT HN" IM"', push, main() + `
  if (i >= min(atomicLoad(&${CONTACTS}), ${maxContacts}u)) { return; }
  let C = CT[i]; let t = TR[C.t.x].xyz; let s = TR[C.t.y].xyz; let w = vec3f(C.w.xy, 1. - C.w.x - C.w.y); let u = vec3f(C.w.zw, 1. - C.w.z - C.w.w); let nn = C.n.xyz;
  let rel = TV[s.x].xyz * u.x + TV[s.y].xyz * u.y + TV[s.z].xyz * u.z - (TV[t.x].xyz * w.x + TV[t.y].xyz * w.y + TV[t.z].xyz * w.z); let mg = dot(rel, nn); let d = p.selfGap - C.n.w; var q = vec3f(0.);
  if (mg > 0.) {
    let z = rel - nn * mg; let l = length(z); let mt = min(p.selfRub * mg, l); if (mt > 1.2e-7) { q += z / l * (mt / 1.5); }
    let im = mg / 3.; q += nn * im;
    if (mg < .1 * d * p.inv && d > 1.2e-7) { var r = min(d * p.dt, .1 * d * p.inv - mg); if (im > 1.2e-7) { r = min(r, 5. * im); } r = max(im, r); q += nn * (r / 1.5); }
  } else if (d > 1.2e-7) { q = nn * (d * p.dt / 9.); } else { return; }
  push(t.x, q * w.x); push(t.y, q * w.y); push(t.z, q * w.z); push(s.x, -q * u.x); push(s.y, -q * u.y); push(s.z, -q * u.z);
}`],
  };
};
