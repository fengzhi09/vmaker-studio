import assert from 'node:assert/strict';
import test from 'node:test';
import { HEIGHT, loadSurface } from './figure.js';

const FLOAT = 5126, UINT32 = 5125;
type Box = { x: [number, number]; y: [number, number]; z: [number, number] };
type Layer = [name: string, type: string, data: Float32Array];

/** 以身体中轴为中心的一层方盒，halfWidth、halfDepth 是到中轴的距离。 */
const slab = (from: number, to: number, halfWidth: number, halfDepth: number, center = 0): Box => ({
  x: [center - halfWidth, center + halfWidth], y: [from, to], z: [-halfDepth, halfDepth],
});

/** 直立宽袖长袍人形，身高 1.76：衣领和肩部在 1.36 以下宽 0.2，颈部从 1.35 到 1.42 才收窄。 */
function robe(neckWidth = .05, neckDepth = neckWidth) {
  return [
    slab(0, .1, .22, .14),
    slab(.1, .35, .2, .12), slab(.39, .6, .2, .12), slab(.6, .7, .2, .12),
    slab(.7, .96, .05, .06, .25), slab(.7, .96, .05, .06, -.25),
    slab(.96, 1.1, .2, .12), slab(1.1, 1.3, .2, .12), slab(1.3, 1.35, .2, .12),
    slab(1.35, 1.38, neckWidth, neckDepth), slab(1.38, 1.42, neckWidth, neckDepth),
    slab(1.42, 1.6, .1, .11), slab(1.6, HEIGHT, .1, .11),
  ];
}

// 方盒六个面，每面两个三角，角点顺序让叉积得到的法线朝外。
const faces = [[0, 4, 6, 2], [1, 3, 7, 5], [0, 1, 5, 4], [2, 6, 7, 3], [0, 2, 3, 1], [4, 5, 7, 6]];

/** 把方盒拼成三角网格，角点编号的低位到高位对应 x、y、z。 */
function mesh(boxes: Box[]) {
  const position: number[] = [], index: number[] = [];
  for (const { x: [x0, x1], y: [y0, y1], z: [z0, z1] } of boxes) {
    const base = position.length / 3;
    for (let i = 0; i < 8; i++) position.push(i & 1 ? x1 : x0, i & 2 ? y1 : y0, i & 4 ? z1 : z0);
    for (const [a, b, c, d] of faces) index.push(base + a, base + b, base + c, base + a, base + c, base + d);
  }
  return { position: Float32Array.from(position), index: Uint32Array.from(index) };
}

/** 拼出恰好含 JSON 与 BIN 两块的 GLB，JSON 补空格到 4 字节对齐。 */
function file(json: object, bin: Buffer) {
  const text = Buffer.from(JSON.stringify(json));
  const span = text.length + (4 - text.length % 4) % 4;
  const data = Buffer.alloc(28 + span + bin.length);
  data.write('glTF', 0, 'latin1');
  data.writeUInt32LE(2, 4);
  data.writeUInt32LE(data.length, 8);
  data.writeUInt32LE(span, 12);
  data.write('JSON', 16, 'latin1');
  text.copy(data, 20);
  data.fill(32, 20 + text.length, 20 + span);
  data.writeUInt32LE(bin.length, 20 + span);
  data.write('BIN\0', 24 + span, 'latin1');
  bin.copy(data, 28 + span);
  return data;
}

/** 把索引、位置和其余属性各放进一个 4 字节对齐的视图，拼成只有一个网格的 GLB。 */
function pack(position: Float32Array, index: Uint32Array, layers: Layer[] = []) {
  const parts = [index, position, ...layers.map(([, , data]) => data)].map(data => Buffer.from(data.buffer));
  let span = 0;
  const views = parts.map(part => {
    const view = { buffer: 0, byteOffset: span, byteLength: part.length };
    span += Math.ceil(part.length / 4) * 4;
    return view;
  });
  const bin = Buffer.alloc(span);
  parts.forEach((part, i) => part.copy(bin, views[i].byteOffset));
  const attributes: Record<string, number> = { POSITION: 1 };
  const accessors = [
    { bufferView: 0, componentType: UINT32, count: index.length, type: 'SCALAR' },
    { bufferView: 1, componentType: FLOAT, count: position.length / 3, type: 'VEC3' },
  ];
  layers.forEach(([name, type, data], i) => {
    attributes[name] = accessors.length;
    accessors.push({ bufferView: 2 + i, componentType: FLOAT, count: data.length / (type === 'VEC3' ? 3 : 2), type });
  });
  return file({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes, indices: 0, material: 0 }] }], materials: [{}],
    accessors, bufferViews: views, buffers: [{ byteLength: bin.length }],
  }, bin);
}

/** count 个 width 分量的属性，每个都填同一组数值。 */
function repeated(count: number, width: number, values: number[]) {
  const data = new Float32Array(count * width);
  for (let i = 0; i < count; i++) data.set(values, i * width);
  return data;
}

/** 高度带 [low, high) 内最远的 |x|，用来对照新旧颈部范围。 */
function widest(p: Float32Array, low: number, high: number) {
  let width = 0;
  for (let i = 0; i < p.length; i += 3) if (p[i + 1] >= low && p[i + 1] < high) width = Math.max(width, Math.abs(p[i]));
  return width;
}

test('衣领和肩部不算颈部：1.36 以下带衣领的长袍人形可以取到表面', () => {
  const { position, index } = mesh(robe());
  const surface = loadSurface(pack(position, index));
  assert.equal(surface.position.length, 104 * 3);
  assert.equal(surface.index.length, 156 * 3);
  assert.equal(surface.uv, null);
  // 旧范围 1.3 到 1.37 量到的是宽 0.2 的衣领，会被当成没有脖子。
  assert.ok(widest(surface.position, 1.3, 1.37) > .13);
  assert.ok(widest(surface.position, 1.36, 1.4) <= .13);
});

test('颈部在 1.36 到 1.4 没有收窄的人形仍然拒绝', () => {
  const neck = { name: 'RigError', code: 'UNSUPPORTED', message: '颈部没有收窄，无法确定头和躯干的分界。' };
  for (const [width, depth] of [[.14, .05], [.05, .18]]) {
    const { position, index } = mesh(robe(width, depth));
    assert.throws(() => loadSurface(pack(position, index)), neck, `${width}×${depth}`);
  }
});

/** 位置是 float32，比较要留舍入余量。 */
const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;

test('缺少法线时按三角面自动计算：数量与顶点一致、都是单位向量、朝外', () => {
  const { position, index } = mesh(robe());
  const { normal } = loadSurface(pack(position, index));
  assert.equal(normal.length, position.length);
  let outward = 0;
  for (let i = 0; i < normal.length; i += 3) {
    assert.ok(Math.abs(Math.hypot(normal[i], normal[i + 1], normal[i + 2]) - 1) < 1e-6);
    // 脚底朝下、头顶朝上、两袖外侧朝左右，各 4 个角点。
    if (near(position[i + 1], 0)) { assert.ok(normal[i + 1] < 0); outward++; }
    if (near(position[i + 1], HEIGHT)) { assert.ok(normal[i + 1] > 0); outward++; }
    if (near(Math.abs(position[i]), .3)) { assert.ok(Math.sign(normal[i]) === Math.sign(position[i])); outward++; }
  }
  assert.equal(outward, 16);
});

test('带有法线或贴图坐标时沿用模型数据，数量对不上仍然拒绝', () => {
  const { position, index } = mesh(robe());
  const count = position.length / 3;
  const up = repeated(count, 3, [0, 1, 0]), uv = repeated(count, 2, [.25, .75]);
  assert.deepEqual([...loadSurface(pack(position, index, [['NORMAL', 'VEC3', up]])).normal], [...up]);
  assert.deepEqual([...loadSurface(pack(position, index, [['TEXCOORD_0', 'VEC2', uv]])).uv!], [...uv]);
  const mismatch = { name: 'RigError', code: 'UNSUPPORTED', message: '法线或贴图坐标与顶点数量不一致。' };
  assert.throws(() => loadSurface(pack(position, index, [['NORMAL', 'VEC3', repeated(count - 1, 3, [0, 1, 0])]])), mismatch);
  assert.throws(() => loadSurface(pack(position, index, [['TEXCOORD_0', 'VEC2', repeated(count - 1, 2, [.25, .75])]])), mismatch);
});
