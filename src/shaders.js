// WGSL for the volume path tracer. All loops have a hard step limit so a bad ray can never hang the GPU.
export const COMMON = /* wgsl */`
struct Scene {
  camO: vec4f, camX: vec4f, camY: vec4f, camZ: vec4f,
  bmin: vec4f,      // xyz box min,  w density scale
  bmax: vec4f,      // xyz box max,  w primary step (m)
  sunDir: vec4f,    // xyz towards the sun, w anisotropy g
  sunCol: vec4f,    // rgb irradiance, w bounce step (m)
  albedo: vec4f,    // rgb single scattering albedo
  skyLow: vec4f, skyHigh: vec4f,
  ground: vec4f,    // rgb diffuse albedo, w height
  groundBox: vec4f, // x0 y0 x1 y1
  n: vec4u,         // width, height, sample index, max bounces
  m: vec4u,         // first row, rows, flags (1 = ground), first z slab
}
@group(0) @binding(0) var<uniform> S: Scene;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var vol: texture_3d<f32>;
const MAX_STEPS = 4096u;
const PI = 3.14159265;

fn finite3(v: vec3f) -> bool { return all(abs(v) < vec3f(1e18)); }
fn boxHit(o: vec3f, d: vec3f) -> vec2f {
  let id = 1. / select(d, vec3f(1e-9), abs(d) < vec3f(1e-9));
  let a = (S.bmin.xyz - o) * id; let b = (S.bmax.xyz - o) * id;
  let lo = min(a, b); let hi = max(a, b);
  return vec2f(max(max(lo.x, lo.y), max(lo.z, 0.)), min(hi.x, min(hi.y, hi.z)));
}
fn uvw(p: vec3f) -> vec3f { return (p - S.bmin.xyz) / (S.bmax.xyz - S.bmin.xyz); }
`;

export const MARCH = /* wgsl */`
@group(0) @binding(3) var bricks: texture_3d<f32>;
struct Hit { t: f32, tau: f32 }
// One jittered walk through the density. Returns the optical depth and the place where it first reaches goal.
// Empty bricks are skipped in whole steps, so the jittered lattice (and the estimate) does not change.
fn march(o: vec3f, d: vec3f, t0: f32, t1: f32, ds: f32, jitter: f32, goal: f32, full: bool) -> Hit {
  var h = Hit(-1., 0.);
  if (!(t1 > t0) || !finite3(o) || !finite3(d)) { return h; }
  let size = S.bmax.xyz - S.bmin.xyz; let nb = vec3f(textureDimensions(bricks));
  let id = 1. / select(d, vec3f(1e-9), abs(d) < vec3f(1e-9));
  var t = t0 + ds * jitter;
  for (var k = 0u; k < MAX_STEPS; k++) {
    if (!(t < t1)) { break; }
    let q = clamp((o + d * t - S.bmin.xyz) / size, vec3f(0.), vec3f(.999999));
    let b = floor(q * nb);
    if (textureLoad(bricks, vec3i(b), 0).r <= 0.) {
      let far = S.bmin.xyz + size * (b + select(vec3f(0.), vec3f(1.), id > vec3f(0.))) / nb;
      let e = (far - o) * id;
      t += max(1., ceil((min(e.x, min(e.y, e.z)) - t) / ds)) * ds;
      continue;
    }
    let dt = textureSampleLevel(vol, smp, q, 0.).r * S.bmin.w * ds;
    if (h.t < 0. && dt > 0. && h.tau + dt >= goal) {
      h.t = clamp(t + ds * ((goal - h.tau) / dt - .5), t0, t1);
      if (!full) { return h; }
    }
    h.tau += dt;
    if (h.tau > 14.) { break; }
    t += ds;
  }
  return h;
}
`;

// Largest density in each brick, with a one voxel border so that trilinear reads stay covered.
export const BRICKS = COMMON + /* wgsl */`
@group(1) @binding(0) var outBricks: texture_storage_3d<r32float, write>;
@compute @workgroup_size(4, 4, 4) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (any(g >= textureDimensions(outBricks))) { return; }
  let n = vec3i(textureDimensions(vol)); let nb = vec3f(textureDimensions(outBricks));
  let a = max(vec3i(floor(vec3f(g) / nb * vec3f(n))) - 1, vec3i(0));
  let b = min(vec3i(ceil(vec3f(g + 1u) / nb * vec3f(n))) + 1, n);
  var m = 0.;
  for (var z = a.z; z < b.z; z++) { for (var y = a.y; y < b.y; y++) { for (var x = a.x; x < b.x; x++) {
    m = max(m, textureLoad(vol, vec3i(x, y, z), 0).r);
  } } }
  textureStore(outBricks, g, vec4f(m, 0., 0., 0.));
}`;

// Sunlight that survives the way to every cell: walked once per frame, then only looked up.
export const SUN = COMMON + MARCH + /* wgsl */`
@group(1) @binding(0) var outSun: texture_storage_3d<rgba16float, write>;
@compute @workgroup_size(4, 4, 4) fn main(@builtin(global_invocation_id) id: vec3u) {
  let g = id + vec3u(0u, 0u, S.m.w); let n = textureDimensions(outSun);
  if (any(g >= n)) { return; }
  let p = mix(S.bmin.xyz, S.bmax.xyz, (vec3f(g) + .5) / vec3f(n));
  let r = boxHit(p, S.sunDir.xyz);
  let h = march(p, S.sunDir.xyz, 0., r.y, S.bmax.w, .5, 1e9, true);
  textureStore(outSun, g, vec4f(exp(-h.tau), 0., 0., 1.));
}`;

export const TRACE = COMMON + MARCH + /* wgsl */`
@group(0) @binding(4) var sunTex: texture_3d<f32>;
@group(1) @binding(0) var<storage, read_write> acc: array<vec4f>;
@group(1) @binding(1) var<storage, read_write> aux: array<vec4f>;

// Owen scrambled Sobol points (Burley 2020), a fresh shuffled pair for every dimension.
fn hash(a: u32) -> u32 { var x = a * 747796405u + 2891336453u; x = ((x >> ((x >> 28u) + 4u)) ^ x) * 277803737u; return (x >> 22u) ^ x; }
fn lk(a: u32, seed: u32) -> u32 { var x = a + seed; x ^= x * 0x6c50b47cu; x ^= x * 0xb82f1e52u; x ^= x * 0xc7afe638u; x ^= x * 0x8d22f6e6u; return x; }
fn owen(x: u32, seed: u32) -> u32 { return reverseBits(lk(reverseBits(x), seed)); }
fn rnd(px: u32, dim: u32) -> vec2f {
  let s = hash(px ^ hash(dim + 1u)); let i = owen(S.n.z, s);
  var y = 0u; var v = 0x80000000u; var k = i;
  for (var j = 0u; j < 32u && k != 0u; j++) { if ((k & 1u) != 0u) { y ^= v; } k >>= 1u; v ^= v >> 1u; }
  let r = vec2u(owen(reverseBits(i), hash(s ^ 0x9e3779b9u)), owen(y, hash(s ^ 0x7f4a7c15u)));
  return min(vec2f(r) * 2.3283064e-10, vec2f(.99999994));
}
fn basis(n: vec3f) -> mat3x3f {
  let s = select(-1., 1., n.z >= 0.); let a = -1. / (s + n.z); let b = n.x * n.y * a;
  return mat3x3f(vec3f(1. + s * n.x * n.x * a, s * b, -s * n.x), vec3f(b, s + n.y * n.y * a, -n.y), n);
}
fn phase(c: f32) -> f32 { let g = S.sunDir.w; let k = max(1e-6, 1. + g * g - 2. * g * c); return (1. - g * g) / (4. * PI * k * sqrt(k)); }
fn samplePhase(d: vec3f, u: vec2f) -> vec3f {
  let g = S.sunDir.w; var c = 1. - 2. * u.x;
  if (abs(g) > 1e-3) { let q = (1. - g * g) / (1. - g + 2. * g * u.x); c = clamp((1. + g * g - q * q) / (2. * g), -1., 1.); }
  let s = sqrt(max(0., 1. - c * c)); let a = 2. * PI * u.y;
  return normalize(basis(d) * vec3f(s * cos(a), s * sin(a), c));
}
fn sky(d: vec3f) -> vec3f { return mix(S.skyLow.xyz, S.skyHigh.xyz, sqrt(clamp(d.z, 0., 1.))); }
fn sunAt(p: vec3f) -> f32 {
  let q = uvw(p);
  if (all(q >= vec3f(0.)) && all(q <= vec3f(1.))) { return textureSampleLevel(sunTex, smp, q, 0.).r; }
  let r = boxHit(p, S.sunDir.xyz);          // outside: the value where the sun ray enters the box is the whole way
  if (r.x >= r.y) { return 1.; }
  return textureSampleLevel(sunTex, smp, uvw(p + S.sunDir.xyz * r.x), 0.).r;
}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) g: vec3u) {
  let W = S.n.x; let H = S.n.y; let y = g.y + S.m.x;
  if (g.x >= W || y >= H || g.y >= S.m.y) { return; }
  let i = y * W + g.x; let px = hash(i);
  let uv = (vec2f(f32(g.x), f32(y)) + rnd(px, 0u)) / vec2f(f32(W), f32(H)) * 2. - 1.;
  var o = S.camO.xyz; var d = normalize(S.camZ.xyz + S.camX.xyz * uv.x - S.camY.xyz * uv.y);
  var L = vec3f(0.); var thr = vec3f(1.); var alpha = 0.; var alb = vec3f(0.); var gw = 0.;
  for (var b = 0u; b <= S.n.w + 1u; b++) {     // the extra ray only asks whether the last point sees the sky
    var tg = 1e9; var onGround = false;
    if ((S.m.z & 1u) != 0u && d.z < -1e-6) {
      let t = (S.ground.w - o.z) / d.z; let p = o.xy + d.xy * t;
      if (t > 1e-4 && all(p > S.groundBox.xy) && all(p < S.groundBox.zw)) { tg = t; onGround = true; }
    }
    let r = boxHit(o, d); let u = rnd(px, 2u * b + 1u);
    let h = march(o, d, r.x, min(r.y, tg), select(S.sunCol.w, S.bmax.w, b == 0u), u.x, -log(max(1e-7, 1. - u.y)), b == 0u);
    if (b == 0u) {
      let T = exp(-h.tau); alpha = select(1. - T, 1., onGround);
      gw = select(0., T, onGround); alb = S.albedo.xyz * (1. - T) + S.ground.xyz * gw;
    }
    if (b > S.n.w && (h.t >= 0. || onGround)) { break; }
    let v = rnd(px, 2u * b + 2u);
    if (h.t >= 0.) {
      let p = o + d * h.t; thr *= S.albedo.xyz;
      L += thr * S.sunCol.xyz * sunAt(p) * phase(dot(d, S.sunDir.xyz));
      o = p; d = samplePhase(d, v);
    } else if (onGround) {
      let p = o + d * tg; thr *= S.ground.xyz;
      L += thr * S.sunCol.xyz * max(0., S.sunDir.z) * sunAt(p) / PI;
      let a = 2. * PI * v.y; o = vec3f(p.xy, S.ground.w + 1e-4);
      d = vec3f(sqrt(v.x) * cos(a), sqrt(v.x) * sin(a), sqrt(max(1e-6, 1. - v.x)));
    } else { L += thr * sky(d); break; }
  }
  if (!finite3(L)) { L = vec3f(0.); }
  let first = S.n.z == 0u;
  acc[i] = select(acc[i], vec4f(0.), first) + vec4f(L, alpha);
  aux[i] = select(aux[i], vec4f(0.), first) + vec4f(alb, gw);
}`;

export const VIEW = /* wgsl */`
struct V { n: vec4f }   // width, height, 1/samples, exposure
@group(0) @binding(0) var<uniform> P: V;
@group(0) @binding(1) var<storage, read> acc: array<vec4f>;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(f32(i & 1u) * 4. - 1., f32(i >> 1u) * 4. - 1., 0., 1.); }
@fragment fn fs(@builtin(position) q: vec4f) -> @location(0) vec4f {
  var c = acc[u32(q.y) * u32(P.n.x) + u32(q.x)].rgb * P.n.z * P.n.w;
  c = clamp(c * (2.51 * c + .03) / (c * (2.43 * c + .59) + .14), vec3f(0.), vec3f(1.));
  return vec4f(select(1.055 * pow(c, vec3f(1. / 2.4)) - .055, c * 12.92, c < vec3f(.0031308)), 1.);
}`;
