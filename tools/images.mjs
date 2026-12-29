// Small writers for EXR (32 bit float, uncompressed) and PNG, so nothing extra has to be installed.
import zlib from 'node:zlib';
/** colour: rgba floats, guides: albedo rgb + ground weight (optional) */
export function exr(W, H, colour, guides) {
  const ch = [['A', colour, 3], ['B', colour, 2], ['G', colour, 1], ['R', colour, 0], ...(guides ? [['albedo.B', guides, 2], ['albedo.G', guides, 1], ['albedo.R', guides, 0], ['ground.V', guides, 3]] : [])];
  const s = t => Buffer.from(t + '\0', 'latin1'), i32 = (...v) => { const b = Buffer.alloc(4 * v.length); v.forEach((x, i) => b.writeInt32LE(x, i * 4)); return b; }, f32 = (...v) => { const b = Buffer.alloc(4 * v.length); v.forEach((x, i) => b.writeFloatLE(x, i * 4)); return b; };
  const at = (n, t, b) => Buffer.concat([s(n), s(t), i32(b.length), b]), list = Buffer.concat([...ch.map(([n]) => Buffer.concat([s(n), i32(2, 0, 1, 1)])), Buffer.from([0])]), box = i32(0, 0, W - 1, H - 1);
  const head = Buffer.concat([Buffer.from([0x76, 0x2f, 0x31, 0x01, 2, 0, 0, 0]), at('channels', 'chlist', list), at('compression', 'compression', Buffer.from([0])), at('dataWindow', 'box2i', box), at('displayWindow', 'box2i', box), at('lineOrder', 'lineOrder', Buffer.from([0])), at('pixelAspectRatio', 'float', f32(1)), at('screenWindowCenter', 'v2f', f32(0, 0)), at('screenWindowWidth', 'float', f32(1)), Buffer.from([0])]);
  const row = ch.length * W * 4, table = Buffer.alloc(8 * H), body = Buffer.alloc(H * (row + 8)), start = head.length + table.length, line = new Float32Array(W);
  for (let y = 0; y < H; y++) { let o = y * (row + 8); table.writeBigUInt64LE(BigInt(start + o), y * 8); body.writeInt32LE(y, o); body.writeInt32LE(row, o + 4); o += 8; for (const [, a, k] of ch) { for (let x = 0, q = y * W * 4 + k; x < W; x++, q += 4) line[x] = a[q]; Buffer.from(line.buffer).copy(body, o); o += W * 4; } }
  return Buffer.concat([head, table, body]);
}
const CRC = Int32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n; });
export function png(W, H, a, exposure = 1) {
  const lut = Uint8Array.from({ length: 4097 }, (_, i) => { const c = i / 4096; return Math.round(255 * (c < .0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - .055)); }), raw = Buffer.alloc(H * (W * 3 + 1));
  for (let y = 0, o = 0, q = 0; y < H; y++) { o++; for (let x = 0; x < W; x++, q += 4) for (let k = 0; k < 3; k++) { const c = Math.max(0, a[q + k] * exposure); raw[o++] = lut[Math.round(4096 * Math.min(1, c * (2.51 * c + .03) / (c * (2.43 * c + .59) + .14)))]; } }
  const chunk = (t, d) => { const b = Buffer.alloc(d.length + 12); b.writeUInt32BE(d.length); b.write(t, 4, 'latin1'); d.copy(b, 8); let c = -1; for (let i = 4; i < d.length + 8; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); b.writeInt32BE(~c, d.length + 8); return b; };
  const h = Buffer.alloc(13); h.writeUInt32BE(W); h.writeUInt32BE(H, 4); h[8] = 8; h[9] = 2; return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', h), chunk('IDAT', zlib.deflateSync(raw, { level: 3 })), chunk('IEND', Buffer.alloc(0))]);
}
