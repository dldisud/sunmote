// SPDX-License-Identifier: GPL-3.0-or-later
// Cloth on the GPU, in the order and units of Blender's cloth: implicit springs solved with conjugate gradients, then collisions.
import { head, passes, TYPES, NONE } from './passes.js';

const SOLVE = 100, STRIDE = 256, CELLS = 1 << 15, BLOCK = 24;      // most solver rounds per step, bytes of settings per step, hash cells, frames per block
export async function openDevice() {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' }); if (!adapter) throw Error('No WebGPU adapter found');
  if (adapter.limits.maxStorageBuffersPerShaderStage < 10) throw Error('This GPU allows fewer than 10 storage buffers per shader');
  const { maxBufferSize, maxStorageBufferBindingSize } = adapter.limits;
  return { device: await adapter.requestDevice({ requiredLimits: { maxStorageBuffersPerShaderStage: 10, maxBufferSize, maxStorageBufferBindingSize } }), info: adapter.info };
}
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]], dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = a => { const l = Math.hypot(...a) || 1; return a.map(x => x / l); }, normal = (a, b, c) => unit(cross(sub(a, b), sub(b, c)));

/** Springs, bends and who touches what. The cloth is at rest in the shape of the first frame. */
function build(scene, points, quads, first) {
  const n = scene.points, X = Array.from({ length: n }, (_, i) => [0, 1, 2].map(r => first[r * 4] * points[i * 3] + first[r * 4 + 1] * points[i * 3 + 1] + first[r * 4 + 2] * points[i * 3 + 2] + first[r * 4 + 3]));
  const middle = L => { const o = [0, 0, 0]; for (const i of L) for (let k = 0; k < 3; k++) o[k] += X[i][k] / L.length; return o; };
  const angle = (i, j, a, b) => { const A = normal(X[j], X[i], middle(a)), B = normal(X[i], X[j], middle(b)), e = unit(sub(X[i], X[j])); return Math.atan2(dot(cross(A, B), e), dot(A, B)); };
  const springs = [], bends = [], edges = new Map(), faces = quads.length / 4, face = f => [...quads.subarray(f * 4, f * 4 + 4)], far = (i, j) => Math.hypot(...sub(X[i], X[j])); let mean = 0;
  for (let f = 0; f < faces; f++) { const q = face(f); for (let k = 0; k < 4; k++) { const i = Math.min(q[k], q[(k + 1) % 4]), j = Math.max(q[k], q[(k + 1) % 4]), key = i * n + j; if (edges.has(key)) edges.get(key).push(f); else { edges.set(key, [f]); springs.push([i, j, far(i, j), 0]); mean += far(i, j); } } }
  mean /= springs.length;
  for (const [key, F] of edges) if (F.length === 2) { const i = Math.floor(key / n), j = key % n, a = face(F[0]), b = face(F[1]); bends.push([i, j, a, b, angle(i, j, a, b), far(i, j)]); }
  for (let f = 0; f < faces; f++) { const q = face(f); for (const [j, k] of [[0, 2], [1, 3]]) { const i = Math.min(q[j], q[k]), l = Math.max(q[j], q[k]), a = q.slice(j, k + 1), b = [...q.slice(0, j + 1), ...q.slice(k)]; springs.push([i, l, far(i, l), 1]); bends.push([i, l, a, b, angle(i, l, a, b), far(i, l)]); } }
  const sA = new ArrayBuffer(springs.length * 16), sU = new Uint32Array(sA), sF = new Float32Array(sA); springs.forEach((s, i) => { sU.set([s[0], s[1], 0, s[3]], i * 4); sF[i * 4 + 2] = s[2]; });
  const bA = new ArrayBuffer(bends.length * 48), bU = new Uint32Array(bA), bF = new Float32Array(bA);
  bends.forEach(([i, j, a, b, rest, L], q) => { const o = q * 12; bU[o] = i; bU[o + 1] = j; for (let k = 0; k < 4; k++) { bU[o + 2 + k] = a[k] ?? NONE; bU[o + 6 + k] = b[k] ?? NONE; } bF[o + 10] = rest; bF[o + 11] = scene.material.bending * L * .1; });
  const tris = new Uint32Array(faces * 8); for (let f = 0; f < faces; f++) { const q = face(f); tris.set([q[0], q[1], q[2], 0, q[0], q[2], q[3], 0], f * 8); }
  const around = new Uint32Array(n * 8).fill(NONE), count = new Uint8Array(n), add = (v, x) => { if (count[v] === 8) throw Error(`Point ${v} has more than 8 springs, the cloth has to be a regular grid of quads`); around[v * 8 + count[v]++] = x; }; springs.forEach((s, i) => { add(s[0], i * 2); add(s[1], i * 2 + 1); });
  const lists = Array.from({ length: n }, () => []); bends.forEach(([i, j, a, b], q) => { for (const v of a) lists[v].push(q * 4); for (const v of b) lists[v].push(q * 4 + 1); lists[i].push(q * 4 + 2); lists[j].push(q * 4 + 2); }); for (let t = 0; t < faces * 2; t++) for (let k = 0; k < 3; k++) lists[tris[t * 4 + k]].push((t * 4 + k) * 4 + 3);
  const links = new Uint32Array(n + 1 + lists.reduce((a, l) => a + l.length, 0)); lists.forEach((l, i) => { links[i + 1] = links[i] + l.length; links.set(l, n + 1 + links[i]); });
  return { X, mean, springs: sA, bends: bA, tris, around, links, counts: { springs: springs.length, bends: bends.length, tris: faces * 2 } };
}

export class ClothSolver {
  /** scene and data as written by from_blender.py */
  constructor(device, scene, data) {
    const get = (k, T = Float32Array) => new T(data, ...scene.buffers[k]), n = scene.points, points = get('points'), pins = get('pins'), move = get('cloth'), wind = get('wind'), m = scene.material, c = scene.collision, s = scene.self, steps = scene.solver.steps, ts = scene.solver.timeScale, dt = ts / steps, frames = scene.frames;
    this.scene = scene; this.dev = device; this.n = n; this.steps = steps; this.frames = frames; this.error = null; const g = this.net = build(scene, points, get('quads', Uint32Array), move);
    device.lost.then(e => { if (e.reason !== 'destroyed') this.error = Error('GPU device lost: ' + e.message); }); device.addEventListener('uncapturederror', e => { this.error ??= Error(e.error.message); });
    const U = GPUBufferUsage, buf = (x, extra = 0) => { const size = Math.max(16, Math.ceil((typeof x === 'number' ? x : x.byteLength) / 16) * 16), b = device.createBuffer({ size, usage: U.STORAGE | U.COPY_DST | U.COPY_SRC | extra }); if (typeof x !== 'number') device.queue.writeBuffer(b, 0, x.buffer ?? x, x.byteOffset ?? 0, x.byteLength); return b; };
    const pin = new Float32Array(n * 4), start = new Float32Array(n * 4); for (let i = 0; i < n; i++) { const w = pins[i] ** 4; pin.set([points[i * 3], points[i * 3 + 1], points[i * 3 + 2], w >= .99999 ? 2 : w], i * 4); start.set(g.X[i], i * 4); }
    this.groups = Math.ceil(n / 64); this.limits = { cells: CELLS, cell: Math.max(.012, g.mean * 1.6 + s.distance * 2), maxPairs: s.on ? Math.min(4190000, g.counts.tris * 220) : 1, maxContacts: s.on ? Math.min(3000000, g.counts.tris * 160) : 1, tolerance: 1e-4 };
    const v = n * 16, sums = this.groups * 16 + 16, tri = g.counts.tris;
    this.G = {
      X: buf(start), V: buf(v), VN: buf(v), TX: buf(v), TV: buf(v), DC: buf(v), PIN: buf(pin), SP: buf(g.springs), BD: buf(g.bends), TR: buf(g.tris), VA: buf(g.around), GL: buf(g.links), SO: buf(g.counts.springs * 48), BO: buf(g.counts.bends * 48), TO: buf(tri * 32),
      AD: buf(v * 2), R: buf(v), D: buf(v), E: buf(v), Q: buf(v), DV: buf(v), PT: buf(sums), PU: buf(sums), S: buf(64), AR: buf(64, U.INDIRECT), IM: buf(n * 32), MB: buf(get('bodies')), HU: buf(new Float32Array(scene.hulls.length ? scene.hulls.flat() : [0, 0, 0, 0, 0, 0, 0, -1])), PL: buf(get('planes')),
      HN: buf(CELLS * 4 + 16), NX: buf(tri * 4), TC: buf(tri * 32), PR: buf(this.limits.maxPairs * 8), CT: buf(this.limits.maxContacts * 48), OV: buf(16), AP: buf(16, U.INDIRECT), AC: buf(16, U.INDIRECT), LG: buf(frames * steps * 16),
    };
    const A = new ArrayBuffer(frames * steps * STRIDE), F = new Float32Array(A), I = new Uint32Array(A), k = g.mean;
    for (let f = 1; f < frames; f++) for (let q = 0; q < steps; q++) {
      const o = (f * steps + q) * STRIDE / 4; F.set([dt, 1 / dt, q * dt / ts, (q + 1) * dt / ts, ...wind.subarray(f * 3, f * 3 + 3), scene.airFlow], o); I.set([f, Math.max(1, scene.bodies), n, g.counts.springs], o + 8); F.set(move.subarray((f - 1) * 12, (f + 1) * 12), o + 12);
      F.set([m.tension / k, m.tensionDamping, m.compression / k, m.compressionDamping, m.shear / k, m.shearDamping, 0, m.bendingDamping, m.mass, m.airDamping * .01, m.pinStiffness / k, 1 / ts, (c.distance + c.outer) * 8 / 9, c.friction * .01, s.distance * 2 * 8 / 9, s.friction * .01, ...scene.gravity.map(x => x * .001)], o + 36);
      I.set([f * steps + q, scene.hulls.length, tri, 0], o + 56); F[o + 60] = s.distance * 2;
    }
    this.ub = device.createBuffer({ size: A.byteLength, usage: U.UNIFORM | U.COPY_DST }); device.queue.writeBuffer(this.ub, 0, A);
  }
  async init() {
    const d = this.dev, H = head(this.n, this.groups), C = GPUShaderStage.COMPUTE; this.pipes = {};
    await Promise.all(Object.entries(passes(this.limits)).map(async ([name, [binds, extra, body]]) => {
      const list = binds.split(' ').map(b => ({ n: b.replace(/['"]/g, ''), write: /['"]/.test(b), atomic: b.endsWith('"') }));
      const decl = list.map((b, i) => { const t = TYPES[b.n] ?? 'vec4f'; return `@group(0) @binding(${i + 1}) var<storage, ${b.write ? 'read_write' : 'read'}> ${b.n}: array<${b.atomic ? `atomic<${t}>` : t}>;`; }).join('\n');
      const module = d.createShaderModule({ label: name, code: `${H}${decl}\n${extra}${body}` }), bad = (await module.getCompilationInfo()).messages.find(x => x.type === 'error'); if (bad) throw Error(`${name} ${bad.lineNum}: ${bad.message}`);
      const layout = d.createBindGroupLayout({ entries: [{ binding: 0, visibility: C, buffer: { type: 'uniform', hasDynamicOffset: true } }, ...list.map((b, i) => ({ binding: i + 1, visibility: C, buffer: { type: b.write ? 'storage' : 'read-only-storage' } }))] });
      this.pipes[name] = [await d.createComputePipelineAsync({ layout: d.createPipelineLayout({ bindGroupLayouts: [layout] }), compute: { module, entryPoint: 'main' } }), d.createBindGroup({ layout, entries: [{ binding: 0, resource: { buffer: this.ub, size: STRIDE } }, ...list.map((b, i) => ({ binding: i + 1, resource: { buffer: this.G[b.n] } }))] })];
    })); return this;
  }
  record(enc, frame) {
    const p = enc.beginComputePass(), { counts } = this.net, { G, n, scene } = this, bodies = scene.collision.on && scene.hulls.length > 0, itself = scene.self.on; let offset;
    const run = (name, count) => { const [pipe, group] = this.pipes[name]; p.setPipeline(pipe); p.setBindGroup(0, group, [offset]); if (count instanceof GPUBuffer) p.dispatchWorkgroupsIndirect(count, 0); else p.dispatchWorkgroups(Math.ceil(count / 64)); };
    for (let s = 0; s < this.steps; s++) {
      offset = (frame * this.steps + s) * STRIDE; if (s === 0) run('pin', n);
      run('springs', counts.springs); run('bends', counts.bends); run('wind', counts.tris); run('assemble', n); run('begin', n); run('begin2', 1);
      for (let c = 0; c < SOLVE; c++) { run('multiply' + (c & 1), G.AR); run('advance' + (c & 1), G.AR); run('check', 1); }
      run('speed', n); if (itself) { run('clearGrid', CELLS); run('fillGrid', counts.tris); run('pairs', counts.tris); run('pairCount', 1); }
      if (bodies || itself) for (let r = 0; r < scene.solver.collisionRounds; r++) {
        if (bodies) for (let j = 0; j < 2; j++) { run('bodies', counts.tris); run('pushed', n); }
        if (itself) { run('clearContacts', 1); run('contacts', G.AP); run('contactCount', 1); for (let j = 0; j < 2; j++) { run('itself', G.AC); run('pushed', n); } }
        run('trial', n);
      }
      run('finish', n);
    } p.end();
  }
  /** Solves everything. save(first frame, Float32Array of xyz in world space) is called for every block of frames, in order. */
  async solve(save) {
    const { n, frames, dev, G } = this, U = GPUBufferUsage, size = n * 16, keep = dev.createBuffer({ size: BLOCK * size, usage: U.COPY_DST | U.COPY_SRC }), read = [0, 1].map(() => dev.createBuffer({ size: BLOCK * size, usage: U.MAP_READ | U.COPY_DST }));
    const t0 = performance.now(), busy = [null, null]; await save(0, new Float32Array(this.net.X.flat())); let order = Promise.resolve();
    for (let f = 1, b = 0; f < frames; f += BLOCK, b ^= 1) {
      const end = Math.min(frames, f + BLOCK), r = read[b], count = (end - f) * n;
      for (let q = f; q < end; q++) { const e = dev.createCommandEncoder(); this.record(e, q); e.copyBufferToBuffer(G.X, 0, keep, (q - f) * size, size); dev.queue.submit([e.finish()]); }
      await busy[b]; if (this.error) throw this.error; const e = dev.createCommandEncoder(); e.copyBufferToBuffer(keep, 0, r, 0, BLOCK * size); dev.queue.submit([e.finish()]); const earlier = order;
      order = busy[b] = r.mapAsync(GPUMapMode.READ).then(async () => {
        const a = new Float32Array(r.getMappedRange()), o = new Float32Array(count * 3); for (let i = 0, j = 0; i < count; i++) { o[j++] = a[i * 4]; o[j++] = a[i * 4 + 1]; o[j++] = a[i * 4 + 2]; } r.unmap();
        for (let i = 0; i < o.length; i += 3) if (!(Math.abs(o[i]) < 1e6)) throw Error(`The cloth broke in frame ${f + Math.floor(i / 3 / n) + 1}`); await earlier; await save(f, o); globalThis.gc?.();
      }); order.catch(() => { });
    }
    await order; const seconds = (performance.now() - t0) / 1000, back = async (g, size) => { const r = dev.createBuffer({ size, usage: U.MAP_READ | U.COPY_DST }), e = dev.createCommandEncoder(); e.copyBufferToBuffer(g, 0, r, 0, size); dev.queue.submit([e.finish()]); await r.mapAsync(GPUMapMode.READ); return r.getMappedRange(); };
    const over = new Uint32Array(await back(G.OV, 16)), log = new Float32Array(await back(G.LG, frames * this.steps * 16)); let sum = 0, stuck = 0; for (let i = this.steps; i < frames * this.steps; i++) { sum += log[i * 4]; if (log[i * 4] >= SOLVE) stuck++; }
    if (this.error) throw this.error; return { seconds, rounds: sum / ((frames - 1) * this.steps), unsolved: stuck, overflow: over[0] + over[1], contacts: over[3] };
  }
}
