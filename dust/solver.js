// SPDX-License-Identifier: GPL-3.0-or-later
// Dust and smoke on the GPU, in the order and units that Blender uses for its gas domains (Mantaflow).
// One frame: 1 to 4 steps of the air on the coarse grid, then the visible dust moves once on a grid twice as fine.
import { head, PASSES } from './passes.js';

const UP = 2, MAX_EMITTERS = 512, TILE = 64, SUB = 2, RELAX = 1.86, SWEEPS = 60;
export const DEFAULTS = { resolution: 96, fps: 24, frames: 60, weight: .22, vorticity: .28, fade: 0, noise: { strength: 1, scale: 1.8 }, wind: { velocity: [0, 0, 0], drag: .22 }, emitters: [] };

export async function openDevice() {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' }); if (!adapter) throw Error('No WebGPU adapter found');
  if (!adapter.features.has('float32-filterable')) throw Error('This GPU cannot filter 32 bit float textures');
  const { maxBufferSize, maxStorageBufferBindingSize } = adapter.limits;
  return { device: await adapter.requestDevice({ requiredFeatures: ['float32-filterable'], requiredLimits: { maxBufferSize, maxStorageBufferBindingSize } }), info: adapter.info };
}

/** Curl of band limited noise, a block that repeats without a seam. */
function noiseTile(seed = 11) {
  let s = seed; const n = TILE, m = n * SUB, random = () => ((s = Math.imul(s ^ s >>> 15, s | 1), s ^= s + Math.imul(s ^ s >>> 7, s | 61), (s ^ s >>> 14) >>> 0) + .5) / 4294967296;
  const a = new Float32Array(n ** 3); for (let i = 0; i < a.length; i++) a[i] = Math.sqrt(-2 * Math.log(random())) * Math.cos(6.283185 * random());
  const w = [1 / 8, 3 / 8, 3 / 8, 1 / 8], halve = (src, stride) => {      // down to half the size and back: what survives is too coarse to keep
    const o = new Float32Array(src.length), h = n >> 1;
    for (let q = 0; q < src.length; q++) {
      if (((q / stride) | 0) % n) continue; const d = new Float32Array(h);
      for (let i = 0; i < h; i++) for (let k = 0; k < 4; k++) d[i] += w[k] * src[q + ((2 * i + k - 1 + n) % n) * stride];
      for (let i = 0; i < n; i++) { const j = i >> 1; o[q + i * stride] = .75 * d[j] + .25 * d[(j + (i & 1 ? 1 : -1) + h) % h]; }
    } return o;
  };
  const low = halve(halve(halve(a, 1), n), n * n); for (let i = 0; i < a.length; i++) a[i] -= low[i];
  const at = (x, y, z) => a[((z + n) % n) * n * n + ((y + n) % n) * n + (x + n) % n], B = t => [.5 * (1 - t) ** 2, .75 - (t - .5) ** 2, .5 * t * t], dB = t => [t - 1, 1 - 2 * t, t], g = [0, 1, 2].map(() => new Float32Array(m ** 3));
  const slope = p => {
    const o = [0, 0, 0], f = p.map(v => { const i = Math.floor(v + .5), t = v + .5 - i; return [i - 1, B(t), dB(t)]; });
    for (let k = 0; k < 3; k++) for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) { const v = at(f[0][0] + i, f[1][0] + j, f[2][0] + k); o[0] += v * f[0][2][i] * f[1][1][j] * f[2][1][k]; o[1] += v * f[0][1][i] * f[1][2][j] * f[2][1][k]; o[2] += v * f[0][1][i] * f[1][1][j] * f[2][2][k]; }
    return o;
  };
  for (let c = 0, k = 0; k < m; k++) for (let j = 0; j < m; j++) for (let i = 0; i < m; i++, c++) slope([i / SUB, j / SUB, k / SUB]).forEach((v, q) => g[q][c] = v);
  const T = new Float16Array(m ** 3 * 4), shift = (i, j, k, q) => ((k + (q * m / 3 | 0) + m) % m * m + j) * m + (i + (q * m / 3 | 0)) % m;
  for (let k = 0, o = 0; k < m; k++) for (let j = 0; j < m; j++) for (let i = 0; i < m; i++, o += 4) { const p = shift(i, j, k, 0), q = shift(i, j, k, 1), r = shift(i, j, k, 2); T[o] = g[1][p] - g[2][q]; T[o + 1] = g[2][r] - g[0][p]; T[o + 2] = g[0][q] - g[1][r]; }
  return T;
}

export class DustSolver {
  constructor(device, scene) {
    const c = this.c = { ...DEFAULTS, ...scene, noise: { ...DEFAULTS.noise, ...scene.noise }, wind: { ...DEFAULTS.wind, ...scene.wind } }, d = this.dev = device, span = Math.max(...c.size), cell = span / c.resolution;
    this.N = c.size.map(s => Math.round(s / cell + 1e-6)); this.M = this.N.map(n => n * UP); this.perMetre = 1 / cell; this.span = span; this.len = 2.5 / c.fps; this.dt = this.len; this.frameNo = 0; this.steps = 0; this.error = null;
    this.min = [-this.N[0] * cell / 2, -this.N[1] * cell / 2, 0]; this.max = [this.N[0] * cell / 2, this.N[1] * cell / 2, this.N[2] * cell];
    d.lost.then(e => { if (e.reason !== 'destroyed') this.error = Error('GPU device lost: ' + e.message); }); d.addEventListener('uncapturederror', e => { this.error ??= Error(e.error.message); });
    const T = GPUTextureUsage, B = GPUBufferUsage, tex = (format, size = this.N) => d.createTexture({ size, dimension: '3d', format, usage: T.TEXTURE_BINDING | T.STORAGE_BINDING | T.COPY_SRC | T.COPY_DST }), many = (n, ...a) => Array.from({ length: n }, () => tex(...a)), V4 = 'rgba32float', H4 = 'rgba16float', R1 = 'r32float';
    this.V = many(3, V4); this.D = many(3, R1); this.F = many(4, R1, this.M); this.Q = [many(2, V4), many(2, V4)]; [this.old, this.wind, this.centre, this.spare, this.force] = many(5, V4);
    [this.p, this.div, this.e0, this.e1] = many(4, R1); [this.em, this.emV, this.keep] = many(3, H4); this.fineV = tex(H4, this.M);
    this.bytes = this.M[0] * this.M[1] * this.M[2] * 2; const buf = (size, usage) => d.createBuffer({ size, usage });
    this.ub = buf(80, B.UNIFORM | B.COPY_DST); this.eb = buf(MAX_EMITTERS * 48, B.STORAGE | B.COPY_DST); this.top = buf(16, B.STORAGE | B.COPY_SRC | B.COPY_DST); this.topRead = buf(16, B.MAP_READ | B.COPY_DST); this.out = buf(this.bytes, B.STORAGE | B.COPY_SRC);
    const m = TILE * SUB, sampler = mode => d.createSampler({ minFilter: 'linear', magFilter: 'linear', addressModeU: mode, addressModeV: mode, addressModeW: mode });
    this.tile = d.createTexture({ size: [m, m, m], dimension: '3d', format: H4, usage: T.TEXTURE_BINDING | T.COPY_DST }); d.queue.writeTexture({ texture: this.tile }, noiseTile(c.noise.seed), { bytesPerRow: m * 8, rowsPerImage: m }, [m, m, m]);
    this.clamp = sampler('clamp-to-edge'); this.wrap = sampler('repeat'); this.views = new Map(); this.pipes = {};
  }
  async init() {
    const d = this.dev, H = head(this.N, this.M, UP), C = GPUShaderStage.COMPUTE, F = { r1: 'r32float', v4: 'rgba32float', h4: 'rgba16float', rw: 'r32float' };
    await Promise.all(Object.entries(PASSES).map(async ([name, [binds, extra, body]]) => {
      const entries = [{ binding: 0, visibility: C, buffer: { type: 'uniform' } }, { binding: 1, visibility: C, sampler: {} }];
      const decl = binds.split(' ').map((b, i) => {
        const [n, t] = b.split(':'), at = `@group(0) @binding(${i + 2}) var`, e = { binding: i + 2, visibility: C }; entries.push(e);
        if (t === 't') { e.texture = { viewDimension: '3d' }; return `${at} ${n}: texture_3d<f32>;`; } if (t === 's') { e.sampler = {}; return `${at} ${n}: sampler;`; }
        if (F[t]) { const access = t === 'rw' ? 'read-write' : 'write-only'; e.storageTexture = { format: F[t], viewDimension: '3d', access }; return `${at} ${n}: texture_storage_3d<${F[t]}, ${t === 'rw' ? 'read_write' : 'write'}>;`; }
        e.buffer = { type: t === 'em' ? 'read-only-storage' : 'storage' }; return `${at}<storage, ${t === 'em' ? 'read' : 'read_write'}> ${n}: ${{ em: 'array<Emitter>', max: 'array<atomic<u32>>', out: 'array<u32>' }[t]};`;
      }).join('\n');
      const module = d.createShaderModule({ label: name, code: `${H}${decl}\n${extra}${body}` }), bad = (await module.getCompilationInfo()).messages.find(x => x.type === 'error'); if (bad) throw Error(`${name} ${bad.lineNum}: ${bad.message}`);
      const layout = d.createBindGroupLayout({ entries }); this.pipes[name] = { layout, pipe: await d.createComputePipelineAsync({ layout: d.createPipelineLayout({ bindGroupLayouts: [layout] }), compute: { module, entryPoint: 'main' } }) };
    }));
    this.begin(); for (const t of [...this.V, ...this.Q.flat(), this.old, this.wind, this.centre, this.spare, this.force]) this.run('clear4', [t]); for (const t of [...this.D, this.p, this.div, this.e0, this.e1]) this.run('clear1', [t]); for (const t of this.F) this.run('clearFine', [t], this.M); this.submit(); return this;
  }
  begin() { this.enc = this.dev.createCommandEncoder(); this.pass = this.enc.beginComputePass(); }
  submit() { this.pass.end(); this.dev.queue.submit([this.enc.finish()]); }
  copy(a, b, size = this.N) { this.pass.end(); this.enc.copyTextureToTexture({ texture: a }, { texture: b }, size); this.pass = this.enc.beginComputePass(); }
  run(name, list, size = this.N) {
    const { layout, pipe } = this.pipes[name], view = x => x instanceof GPUTexture ? this.views.get(x) ?? (this.views.set(x, x.createView()), this.views.get(x)) : x instanceof GPUBuffer ? { buffer: x } : x;
    this.pass.setPipeline(pipe); this.pass.setBindGroup(0, this.dev.createBindGroup({ layout, entries: [{ buffer: this.ub }, this.clamp, ...list.map(view)].map((resource, binding) => ({ binding, resource })) })); this.pass.dispatchWorkgroups(Math.ceil(size[0] / 8), Math.ceil(size[1] / 8), Math.ceil(size[2] / 4));
  }
  uniforms({ dt = this.len, way = 1, blend = [0, 0], last = this.len } = {}) {
    const c = this.c, L = this.len, k = this.perMetre, lost = c.fade ? 1 / c.fade : 0;
    this.dev.queue.writeBuffer(this.ub, 0, new Float32Array([dt, L, c.vorticity * dt / L, -9.81 * k / 6.25 * dt * c.weight / this.span, ...c.wind.velocity.map(v => v * k / 2.5), c.wind.velocity.some(v => v) ? c.wind.drag * dt / L : 0,
      1 - lost * dt / L, 1 - lost * last / L, ...blend, c.noise.strength * 1.6, 2 / c.noise.scale, RELAX, this.count, way, last, 0, 0]));
  }
  emitters(f) {
    const k = this.perMetre, o = [], where = (e, f) => {
      const p = e.path; if (!p) return e.position; if (f <= p[0][0]) return p[0].slice(1); if (f >= p.at(-1)[0]) return p.at(-1).slice(1);
      let i = 0; while (p[i + 1][0] < f) i++; const t = (f - p[i][0]) / (p[i + 1][0] - p[i][0]); return [1, 2, 3].map(q => p[i][q] + (p[i + 1][q] - p[i][q]) * t);
    };
    for (const e of this.c.emitters) {
      if (!e.frames.some(([a, b]) => f >= a && f < b)) continue; const p = where(e, f), q = e.path ? where(e, f - 1) : p, v = e.velocity ?? [0, 0, 0];
      o.push(...p.map((x, i) => (x - this.min[i]) * k), e.radius * k, ...v.map((x, i) => x * k / 2.5 + (p[i] - q[i]) * k / this.len), e.density ?? 1, (e.outward ?? 0) * k / 2.5, 0, 0, 0);
    }
    if (o.length > MAX_EMITTERS * 12) throw Error(`Frame ${f} has more than ${MAX_EMITTERS} emitters`); if (o.length) this.dev.queue.writeBuffer(this.eb, 0, new Float32Array(o)); this.count = o.length / 12;
  }
  async fastest() {                                            // submits what is recorded and returns the highest speed
    this.pass.end(); this.enc.copyBufferToBuffer(this.top, 0, this.topRead, 0, 16); this.dev.queue.submit([this.enc.finish()]); await this.topRead.mapAsync(GPUMapMode.READ);
    const v = new Uint32Array(this.topRead.getMappedRange())[0] / 1e4; this.topRead.unmap(); if (this.error) throw this.error; return v;
  }
  resetTop() { this.dev.queue.writeBuffer(this.top, 0, new Uint32Array(4)); }
  async step() {
    const f = ++this.frameNo, { V, D, F, Q, len: L } = this; this.emitters(f);
    this.resetTop(); this.uniforms({ dt: this.dt }); this.begin(); this.run('emit', [this.eb, this.em, this.emV]); this.run('fastest', [V[0], this.top]); let speed = await this.fastest(), t = 0, fixed = false, dt = this.dt;
    while (t + 1e-3 < L) {
      if (!fixed) {                                            // about one cell per step, at most four steps in a frame
        dt = Math.max(Math.min(dt / (speed * dt + 1e-5), L), L / 4);
        if (t + dt * 1.05 > L) dt = L - t + 1e-4; else if (t + dt + L / 4 > L || t + dt * 1.25 > L) { dt = (L - t + 1e-4) * .5; fixed = true; }
      }
      this.steps++; this.uniforms({ dt }); this.begin(); this.copy(V[0], this.old);
      this.run('wind', [V[0], D[0], this.wind]); this.run('keep', [D[0], this.em, this.keep]); this.run('source', [D[0], this.keep, D[1]]); this.run('moveD', [D[1], V[0], D[2]]); this.run('moveV', [V[0], V[0], V[1]]); this.submit();
      this.uniforms({ dt, way: -1 }); this.begin(); this.run('moveD', [D[2], V[0], D[0]]); this.run('moveV', [V[1], V[0], V[2]]); this.submit();
      this.uniforms({ dt }); this.begin(); this.run('fixD', [D[1], D[2], D[0], V[0], this.e1]); this.run('fixV', [V[0], V[1], V[2], this.spare]); this.copy(this.e1, D[0]); this.copy(this.spare, V[1]);
      this.run('centre', [V[1], this.centre]); this.run('curl', [this.centre, this.spare]); this.run('force', [this.spare, this.wind, this.force]); this.run('apply', [V[1], this.force, D[0], this.emV, V[2]]); this.run('divergence', [V[2], this.div]); this.submit();
      for (let j = 0; j < SWEEPS; j += 20) { this.begin(); for (let q = 0; q < 20; q++) { this.run('relax0', [this.p, this.div]); this.run('relax1', [this.p, this.div]); } this.submit(); }
      this.resetTop(); this.begin(); this.run('project', [V[2], this.p, V[0]]); this.run('fastest', [V[0], this.top]); speed = await this.fastest(); t += dt;
    }
    this.dt = dt;
    // The fine grid. Two sets of noise coordinates take turns, so that neither is stretched for long.
    const tri = [0, 1].map(i => { const q = ((f + i * 5) % 10) / 10; return q < .5 ? 2 * q : 2 - 2 * q; }), sum = tri[0] + tri[1];
    this.uniforms({ blend: tri.map(q => q / sum), last: Math.min(L, dt) }); this.begin(); this.run('energy', [this.old, this.e0]); this.run('band', [this.e0, this.e1]); this.run('smooth_', [this.e1, this.e0]);
    Q.forEach((q, i) => { if ((f + i * 5) % 10 === 0) this.run('clear4', [q[1]]); else this.run('carryNoise', [q[0], this.old, q[1]]); q.reverse(); });
    this.run('fineV', [this.old, this.e0, Q[0][0], Q[1][0], this.tile, this.wrap, this.fineV], this.M); this.run('fineSource', [F[0], this.keep, F[1]], this.M); this.submit();
    for (let q = 0; q < UP; q++) {
      const a = F[1 - q], b = F[q]; this.uniforms(); this.begin(); this.run('moveFine', [a, this.fineV, b], this.M); this.submit(); this.uniforms({ way: -1 }); this.begin(); this.run('moveFine', [b, this.fineV, F[2]], this.M); this.submit();
      this.uniforms(); this.begin(); this.run('fixFine', [a, b, F[2], this.fineV, F[3]], this.M); this.copy(F[3], F[0], this.M); this.submit();
    }
    this.begin(); this.run('pack', [F[0], this.out], [this.M[0] / 2, this.M[1], this.M[2]]); this.submit(); return f;
  }
  /** Copies the dust of the last step out of the GPU: half floats, x fastest. May run while the next step is computed. */
  async read(buffer) { const e = this.dev.createCommandEncoder(); e.copyBufferToBuffer(this.out, 0, buffer, 0, this.bytes); this.dev.queue.submit([e.finish()]); await buffer.mapAsync(GPUMapMode.READ); const b = new Blob([buffer.getMappedRange()]); buffer.unmap(); return b; }
  readBuffer() { return this.dev.createBuffer({ size: this.bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }); }
}
