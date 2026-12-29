import { BRICKS, SUN, TRACE, VIEW } from './shaders.js';

export const DEFAULTS = {
  camera: { from: [7.5, -9, 2.2], to: [0, 0, 1.9], fov: 38 },
  sun: { azimuth: 145, elevation: 28, strength: 4, color: [1, .9, .76] },
  sky: { low: [.42, .40, .38], high: [.16, .22, .34] },
  medium: { density: 1, albedo: [.9, .77, .6], anisotropy: .45 },
  ground: { on: true, height: 0, albedo: [.42, .30, .19], size: 2000 },
  bounces: 4, step: 1, bounceStep: 2.5, sunScale: 1, exposure: 1,
};
const merge = (a, b) => { const o = { ...a }; for (const k in b ?? {}) o[k] = b[k] && typeof b[k] === 'object' && !Array.isArray(b[k]) ? merge(a[k] ?? {}, b[k]) : b[k]; return o; };
const sub = (a, b) => a.map((x, i) => x - b[i]), dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = a => { const l = Math.sqrt(dot(a, a)); return a.map(x => x / l); };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const sunVector = s => { const a = s.azimuth * Math.PI / 180, e = s.elevation * Math.PI / 180; return [Math.cos(e) * Math.sin(a), Math.cos(e) * Math.cos(a), Math.sin(e)]; };

export async function openDevice(options = {}) {
  if (!navigator.gpu) throw Error('This browser has no WebGPU');
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance', ...options });
  if (!adapter) throw Error('No WebGPU adapter found');
  const l = adapter.limits, device = await adapter.requestDevice({ requiredLimits: { maxStorageBufferBindingSize: l.maxStorageBufferBindingSize, maxBufferSize: l.maxBufferSize } });
  return { device, info: adapter.info };
}

export class VolumeRenderer {
  constructor(device, width, height) {
    this.dev = device; this.w = width; this.h = height; this.samples = 0; this.scene = merge(DEFAULTS, {}); this.error = null;
    device.lost.then(e => { if (e.reason !== 'destroyed') this.error = Error('GPU device lost: ' + e.message); });
    device.addEventListener('uncapturederror', e => { this.error ??= Error(e.error.message); });
    const G = GPUBufferUsage;
    this.ub = device.createBuffer({ size: 256, usage: G.UNIFORM | G.COPY_DST });
    this.vb = device.createBuffer({ size: 16, usage: G.UNIFORM | G.COPY_DST });
    this.acc = device.createBuffer({ size: width * height * 16, usage: G.STORAGE | G.COPY_SRC });
    this.aux = device.createBuffer({ size: width * height * 16, usage: G.STORAGE | G.COPY_SRC });
    this.smp = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
  }
  async init() {
    const mk = async (name, code) => {
      const m = this.dev.createShaderModule({ label: name, code }), bad = (await m.getCompilationInfo()).messages.filter(x => x.type === 'error');
      if (bad.length) throw Error(name + ': ' + bad.map(x => `${x.lineNum}:${x.linePos} ${x.message}`).join(' | '));
      return this.dev.createComputePipelineAsync({ label: name, layout: 'auto', compute: { module: m, entryPoint: 'main' } });
    };
    [this.pBricks, this.pSun, this.pTrace] = await Promise.all([mk('bricks', BRICKS), mk('sun', SUN), mk('trace', TRACE)]);
    return this;
  }
  /** v = { data: Uint16Array of half floats, x fastest, dims: [x,y,z], min: [x,y,z], max: [x,y,z] } in metres, z up */
  setVolume(v) {
    const d = this.dev, T = GPUTextureUsage, [x, y, z] = v.dims;
    if (v.data.length !== x * y * z) throw Error(`Volume has ${v.data.length} values, ${x}x${y}x${z} needs ${x * y * z}`);
    const same = this.vol && this.vol.width === x && this.vol.height === y && this.vol.depthOrArrayLayers === z;
    if (!same) {
      [this.vol, this.bricks].forEach(t => t?.destroy());
      const tex = (size, format, usage) => d.createTexture({ size, dimension: '3d', format, usage });
      this.vol = tex([x, y, z], 'r16float', T.TEXTURE_BINDING | T.COPY_DST);
      this.bricks = tex(v.dims.map(n => Math.ceil(n / 8)), 'r32float', T.TEXTURE_BINDING | T.STORAGE_BINDING);
    }
    d.queue.writeTexture({ texture: this.vol }, v.data, { bytesPerRow: x * 2, rowsPerImage: y }, [x, y, z]);
    let top = 0; for (const h of v.data) if (h > top && h < 0x7c00) top = h;            // positive half floats sort like integers
    const e = top >> 10, peak = e ? (1 + (top & 1023) / 1024) * 2 ** (e - 15) : (top & 1023) / 1024 * 2 ** -14;
    this.v = { dims: v.dims, min: v.min, max: v.max, peak }; this.dirty = true; this.samples = 0;
  }
  setScene(s) { this.scene = merge(DEFAULTS, s); this.dirty = true; this.samples = 0; }
  setCamera(c) { Object.assign(this.scene.camera, c); this.samples = 0; }
  uniforms(sample, row = 0, rows = this.h, slab = 0) {
    const s = this.scene, v = this.v, f = new Float32Array(64), u = new Uint32Array(f.buffer), c = s.camera;
    const z = unit(sub(c.to, c.from)), x = unit(cross(z, [0, 0, 1])), y = cross(x, z), t = Math.tan(c.fov * Math.PI / 360);   // fov is horizontal
    const cell = Math.min(...v.dims.map((n, i) => (v.max[i] - v.min[i]) / n)), g = s.ground, k = g.size / 2;
    const step = q => cell * Math.min(q, Math.max(.5, .5 / (this.v.peak * s.medium.density * cell + 1e-9)));                       // thick media get shorter steps, never below half a cell
    f.set([...c.from, 0, ...x.map(q => q * t), 0, ...y.map(q => q * t * this.h / this.w), 0, ...z, 0,
      ...v.min, s.medium.density, ...v.max, step(s.step), ...sunVector(s.sun), s.medium.anisotropy, ...s.sun.color.map(q => q * s.sun.strength), step(s.bounceStep),
      ...s.medium.albedo, 0, ...s.sky.low, 0, ...s.sky.high, 0, ...g.albedo, g.height, -k, -k, k, k]);
    u.set([this.w, this.h, sample, s.bounces, row, rows, g.on ? 1 : 0, slab], 52);
    this.dev.queue.writeBuffer(this.ub, 0, f);
  }
  group(p, i, list) { return this.dev.createBindGroup({ layout: p.getBindGroupLayout(i), entries: list.map(([binding, resource]) => ({ binding, resource })) }); }
  run(pipe, groups, size) {
    const e = this.dev.createCommandEncoder(), p = e.beginComputePass(); p.setPipeline(pipe); groups.forEach((g, i) => p.setBindGroup(i, g)); p.dispatchWorkgroups(...size); p.end(); this.dev.queue.submit([e.finish()]);
  }
  done() { return this.dev.queue.onSubmittedWorkDone().then(() => { if (this.error) throw this.error; }); }
  /** Per frame work: brick maxima and the sunlight grid. Small slabs keep every GPU job short. */
  async prepare() {
    const T = GPUTextureUsage, S = this.scene.sunScale, n = this.v.dims.map(q => Math.max(4, Math.round(q * S))), U = { buffer: this.ub };
    if (!this.sun || [this.sun.width, this.sun.height, this.sun.depthOrArrayLayers].some((q, i) => q !== n[i])) {
      this.sun?.destroy(); this.sun = this.dev.createTexture({ size: n, dimension: '3d', format: 'rgba16float', usage: T.TEXTURE_BINDING | T.STORAGE_BINDING });
    }
    this.uniforms(0);
    this.run(this.pBricks, [this.group(this.pBricks, 0, [[2, this.vol.createView()]]), this.group(this.pBricks, 1, [[0, this.bricks.createView()]])], [this.bricks.width, this.bricks.height, this.bricks.depthOrArrayLayers].map(q => Math.ceil(q / 4)));
    const g = [this.group(this.pSun, 0, [[0, U], [1, this.smp], [2, this.vol.createView()], [3, this.bricks.createView()]]), this.group(this.pSun, 1, [[0, this.sun.createView()]])];
    const slab = Math.max(4, Math.floor(1.5e6 / (n[0] * n[1]) / 4) * 4);
    for (let z = 0; z < n[2]; z += slab) { this.uniforms(0, 0, this.h, z); this.run(this.pSun, g, [Math.ceil(n[0] / 4), Math.ceil(n[1] / 4), Math.ceil(Math.min(slab, n[2] - z) / 4)]); }
    this.tg = [this.group(this.pTrace, 0, [[0, U], [1, this.smp], [2, this.vol.createView()], [3, this.bricks.createView()], [4, this.sun.createView()]]), this.group(this.pTrace, 1, [[0, { buffer: this.acc }], [1, { buffer: this.aux }]])];
    this.dirty = false; await this.done();
  }
  /** Adds n samples per pixel to the picture. */
  async render(n = 1) {
    if (this.error) throw this.error; if (this.dirty) await this.prepare();
    const band = Math.max(8, Math.floor(2.2e6 / this.w / 8) * 8);
    for (let i = 0; i < n; i++) {
      for (let y = 0; y < this.h; y += band) { const r = Math.min(band, this.h - y); this.uniforms(this.samples, y, r); this.run(this.pTrace, this.tg, [Math.ceil(this.w / 8), Math.ceil(r / 8)]); }
      this.samples++; if (i % 4 === 3) await this.done();
    }
    await this.done();
  }
  async read(buffer) {
    const b = this.dev.createBuffer({ size: buffer.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }), e = this.dev.createCommandEncoder();
    e.copyBufferToBuffer(buffer, 0, b, 0, buffer.size); this.dev.queue.submit([e.finish()]); await b.mapAsync(GPUMapMode.READ);
    const a = new Float32Array(b.getMappedRange().slice(0)), k = 1 / this.samples; b.destroy(); for (let i = 0; i < a.length; i++) a[i] *= k; return a;
  }
  /** Linear picture: colour rgb + alpha. The background is included in the colour. */
  pixels() { return this.read(this.acc); }
  /** Guides for a denoiser: albedo rgb + how much of the ground is seen. */
  guides() { return this.read(this.aux); }
  async view(ctx, format) {
    if (!this.pView) {
      const m = this.dev.createShaderModule({ code: VIEW }); this.pView = await this.dev.createRenderPipelineAsync({ layout: 'auto', vertex: { module: m, entryPoint: 'vs' }, fragment: { module: m, entryPoint: 'fs', targets: [{ format }] } });
      this.vg = this.group(this.pView, 0, [[0, { buffer: this.vb }], [1, { buffer: this.acc }]]);
    }
    this.dev.queue.writeBuffer(this.vb, 0, new Float32Array([this.w, this.h, 1 / Math.max(1, this.samples), this.scene.exposure]));
    const e = this.dev.createCommandEncoder(), p = e.beginRenderPass({ colorAttachments: [{ view: ctx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store' }] });
    p.setPipeline(this.pView); p.setBindGroup(0, this.vg); p.draw(3); p.end(); this.dev.queue.submit([e.finish()]);
  }
}
