import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  formatAspectRatio,
  formatFacesPer10kPixels,
  loadProjectionGlb,
  measureGlbProjection,
  parseProjectionGlb,
  PROJECTION_LIMITS,
} from './projectionMetrics';

function makeGlb(json: unknown, bin?: Uint8Array): Uint8Array {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
  const binBytes = bin ?? new Uint8Array();
  const binPad = bin ? (4 - (binBytes.length % 4)) % 4 : 0;
  const total = 12 + 8 + jsonBytes.length + jsonPad + (bin ? 8 + binBytes.length + binPad : 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  let offset = 12;
  view.setUint32(offset, jsonBytes.length + jsonPad, true);
  view.setUint32(offset + 4, 0x4e4f534a, true);
  offset += 8;
  out.set(jsonBytes, offset);
  out.fill(0x20, offset + jsonBytes.length, offset + jsonBytes.length + jsonPad);
  offset += jsonBytes.length + jsonPad;
  if (bin) {
    view.setUint32(offset, binBytes.length + binPad, true);
    view.setUint32(offset + 4, 0x004e4942, true);
    offset += 8;
    out.set(binBytes, offset);
  }
  return out;
}

type FixturePart = {
  name: string;
  positions: number[][];
  indices?: number[];
  mode?: number;
  translation?: [number, number, number];
  scale?: [number, number, number];
  targets?: unknown[];
};

type FixtureOptions = {
  extensionsUsed?: string[];
  bufferUri?: string;
  forceUint32?: boolean;
  extra?: Record<string, unknown>;
};

function fixtureGlb(parts: FixturePart[], options: FixtureOptions = {}): Uint8Array {
  const chunks: Uint8Array[] = [];
  const bufferViews: Record<string, unknown>[] = [];
  const accessors: Record<string, unknown>[] = [];
  const meshes: Record<string, unknown>[] = [];
  const nodes: Record<string, unknown>[] = [];
  let byteLength = 0;
  const pushChunk = (bytes: Uint8Array) => {
    const pad = (4 - (byteLength % 4)) % 4;
    if (pad) { chunks.push(new Uint8Array(pad)); byteLength += pad; }
    chunks.push(bytes);
    byteLength += bytes.byteLength;
  };
  const addView = (bytes: Uint8Array, target: number) => {
    const pad = (4 - (byteLength % 4)) % 4;
    if (pad) { chunks.push(new Uint8Array(pad)); byteLength += pad; }
    bufferViews.push({ buffer: 0, byteOffset: byteLength, byteLength: bytes.byteLength, target });
    pushChunk(bytes);
    return bufferViews.length - 1;
  };
  nodes.push({ name: 'SceneRoot', children: parts.map((_, index) => index + 1) });
  parts.forEach((part, index) => {
    const pos = new Float32Array(part.positions.flat());
    const posView = addView(new Uint8Array(pos.buffer), 34962);
    const mins = [0, 1, 2].map(axis => Math.min(...part.positions.map(p => p[axis]!)));
    const maxs = [0, 1, 2].map(axis => Math.max(...part.positions.map(p => p[axis]!)));
    const posAccessor = accessors.length;
    accessors.push({ bufferView: posView, componentType: 5126, count: part.positions.length, type: 'VEC3', min: mins, max: maxs });
    const primitive: Record<string, unknown> = { attributes: { POSITION: posAccessor }, mode: part.mode ?? 4 };
    if (part.indices) {
      const use32 = options.forceUint32 || Math.max(...part.indices) > 65535;
      const idx = use32 ? new Uint32Array(part.indices) : new Uint16Array(part.indices);
      const idxView = addView(new Uint8Array(idx.buffer), 34963);
      const idxAccessor = accessors.length;
      accessors.push({ bufferView: idxView, componentType: use32 ? 5125 : 5123, count: part.indices.length, type: 'SCALAR' });
      primitive.indices = idxAccessor;
    }
    if (part.targets) primitive.targets = part.targets;
    meshes.push({ name: part.name + '网格', primitives: [primitive] });
    nodes.push({
      name: part.name,
      mesh: index,
      ...(part.translation ? { translation: part.translation } : {}),
      ...(part.scale ? { scale: part.scale } : {}),
    });
  });
  const bin = new Uint8Array(byteLength);
  let cursor = 0;
  for (const chunk of chunks) { bin.set(chunk, cursor); cursor += chunk.byteLength; }
  return makeGlb({
    asset: { version: '2.0' },
    ...(options.extensionsUsed ? { extensionsUsed: options.extensionsUsed } : {}),
    buffers: [{ byteLength, ...(options.bufferUri ? { uri: options.bufferUri } : {}) }],
    bufferViews,
    accessors,
    meshes,
    nodes,
    scenes: [{ nodes: [0] }],
    ...(options.extra ?? {}),
  }, bin);
}

const quadPositions = (z: number, half = 1) => [
  [-half, -half, z], [half, -half, z], [half, half, z], [-half, half, z],
];
const quadIndices = [0, 2, 1, 0, 3, 2];

// 100×100、aspect=1、padding=0.05 时 2×2 正面方块恰好覆盖 90×90 = 8100 像素。
const FIT_PIXELS = 8100;

function frontQuadGlb(name = '面板', z = 0): Uint8Array {
  return fixtureGlb([{ name, positions: quadPositions(z), indices: quadIndices }]);
}

test('数学遮挡：正面 2×2 方块正交适配后精确覆盖 8100 像素，背面同投影面完全被遮挡显示不可见', () => {
  const glb = fixtureGlb([
    { name: '前板', positions: quadPositions(1), indices: quadIndices },
    { name: '背板', positions: quadPositions(-1), indices: quadIndices },
  ]);
  const result = measureGlbProjection(glb, { aspect: 1, maxDimension: 100 });
  assert.equal(result.width, 100);
  assert.equal(result.height, 100);
  const front = result.views.find(view => view.id === 'front')!;
  assert.equal(front.visible, true);
  assert.equal(front.visibleFaces, 2);
  assert.equal(front.coveredPixels, FIT_PIXELS);
  assert.equal(front.facesPer10kPixels, (2 / FIT_PIXELS) * 10000);
  assert.equal(front.parts[0]!.name, '前板');
  assert.equal(front.parts[0]!.visibleFaces, 2);
  assert.equal(front.parts[0]!.visiblePixels, FIT_PIXELS);
  assert.equal(front.parts[0]!.facesPer10kPixels, (2 / FIT_PIXELS) * 10000);
  assert.equal(front.parts[1]!.name, '背板');
  assert.equal(front.parts[1]!.visibleFaces, 0);
  assert.equal(front.parts[1]!.visiblePixels, 0);
  assert.equal(front.parts[1]!.visible, false);
  assert.equal(front.parts[1]!.facesPer10kPixels, null, '零可见面零像素为 null，不是 0 或满分');
  assert.equal(front.parts[1]!.pixelShare, 0);
  assert.equal(formatFacesPer10kPixels(front.parts[1]!.facesPer10kPixels), '该视角不可见');
  assert.equal(formatFacesPer10kPixels(front.facesPer10kPixels), '2.47');

  const side = result.views.find(view => view.id === 'side')!;
  assert.equal(side.coveredPixels, 0);
  assert.equal(side.visibleFaces, 0);
  assert.equal(side.visible, false);
  assert.equal(side.facesPer10kPixels, null);
  assert.equal(formatFacesPer10kPixels(side.facesPer10kPixels), '该视角不可见');
  assert.ok(side.parts.every(part => !part.visible && part.facesPer10kPixels === null));
  assert.ok(side.zeroAreaInView >= 4, '侧面看两张平面片均为零投影面积');

  const oblique = result.views.find(view => view.id === 'oblique')!;
  assert.equal(oblique.visible, true);
  assert.ok(oblique.coveredPixels > 0 && oblique.coveredPixels < FIT_PIXELS * 2);
  assert.equal(oblique.facesPer10kPixels, (oblique.visibleFaces / oblique.coveredPixels) * 10000);
});

test('部分遮挡：每个像素只属于最近可见面，部件面/素比以自身可见像素为分母', () => {
  const glb = fixtureGlb([
    { name: '小板', positions: quadPositions(1, 0.5), indices: quadIndices },
    { name: '大背板', positions: quadPositions(-1, 1), indices: quadIndices },
  ]);
  const result = measureGlbProjection(glb, { aspect: 1, maxDimension: 100 });
  const front = result.views.find(view => view.id === 'front')!;
  const small = front.parts.find(part => part.name === '小板')!;
  const back = front.parts.find(part => part.name === '大背板')!;
  assert.equal(front.coveredPixels, FIT_PIXELS, '两台并集覆盖大背板的 90×90 像素');
  assert.ok(small.visiblePixels > 0 && back.visiblePixels > 0);
  assert.equal(small.visiblePixels + back.visiblePixels, front.coveredPixels, '每像素只计一次（z-buffer 胜者）');
  assert.ok(small.visiblePixels < back.visiblePixels);
  assert.equal(front.visibleFaces, 4);
  assert.equal(small.visibleFaces, 2);
  assert.equal(back.visibleFaces, 2);
  assert.equal(small.facesPer10kPixels, (2 / small.visiblePixels) * 10000);
  assert.equal(back.facesPer10kPixels, (2 / back.visiblePixels) * 10000);
  assert.equal(front.facesPer10kPixels, (4 / front.coveredPixels) * 10000);
  assert.ok(Math.abs(small.pixelShare + back.pixelShare - 1) < 1e-9);
});

test('退化与非法三角形不计入有效面：重复索引记为退化，越界索引记为非法', () => {
  const glb = fixtureGlb([{
    name: '混合',
    positions: quadPositions(0),
    indices: [0, 2, 1, 0, 3, 2, 0, 0, 1, 0, 1, 9],
  }]);
  const result = measureGlbProjection(glb, { aspect: 1, maxDimension: 100 });
  assert.equal(result.summary.rawTriangles, 4);
  assert.equal(result.summary.validTriangles, 2);
  assert.equal(result.summary.degenerateTriangles, 1);
  assert.equal(result.summary.invalidTriangles, 1);
  assert.equal(result.parts[0]!.triangles, 4);
  assert.equal(result.parts[0]!.validTriangles, 2);
  assert.ok(result.summary.notes.some(line => line.includes('退化')));
  assert.ok(result.summary.notes.some(line => line.includes('越界')));
  const front = result.views.find(view => view.id === 'front')!;
  assert.equal(front.coveredPixels, FIT_PIXELS);
  assert.equal(front.visibleFaces, 2);
});

test('非索引三角形条带、节点平移缩放与包围盒正确；扇面模式生成正确三角面', () => {
  const strip = fixtureGlb([{
    name: '条带',
    positions: [[-1, -1, 0], [1, -1, 0], [-1, 1, 0], [1, 1, 0]],
    mode: 5,
    translation: [10, 0, 0],
    scale: [2, 2, 1],
  }]);
  const stripResult = measureGlbProjection(strip, { aspect: 1, maxDimension: 100 });
  assert.deepEqual(stripResult.bounds!.size, [4, 4, 0]);
  assert.deepEqual(stripResult.bounds!.min, [8, -2, 0]);
  assert.deepEqual(stripResult.bounds!.max, [12, 2, 0]);
  const stripFront = stripResult.views.find(view => view.id === 'front')!;
  assert.equal(stripFront.coveredPixels, FIT_PIXELS);
  assert.equal(stripFront.visibleFaces, 2);
  assert.equal(stripFront.parts[0]!.validTriangles, 2);

  const fan = fixtureGlb([{
    name: '扇面',
    positions: [[0, 0, 0], [-1, -1, 0], [1, -1, 0], [1, 1, 0], [-1, 1, 0]],
    indices: [0, 1, 2, 3, 4, 1],
    mode: 6,
  }]);
  const fanResult = measureGlbProjection(fan, { aspect: 1, maxDimension: 100 });
  assert.equal(fanResult.summary.validTriangles, 4);
  const fanFront = fanResult.views.find(view => view.id === 'front')!;
  assert.equal(fanFront.coveredPixels, FIT_PIXELS);
  assert.equal(fanFront.visibleFaces, 4);
});

test('宽高比跟随参考图、最长边受限、均匀缩放适配不拉伸', () => {
  const glb = frontQuadGlb();
  const wide = measureGlbProjection(glb, { aspect: 16 / 9, maxDimension: 100 });
  assert.equal(wide.width, 100);
  assert.equal(wide.height, 56);
  assert.equal(wide.referenceAspect, 16 / 9);
  assert.ok(Math.abs(wide.aspect - 100 / 56) < 1e-9);
  const view = wide.views.find(item => item.id === 'front')!;
  assert.ok(view.visible && view.coveredPixels > 0);
  assert.equal(view.facesPer10kPixels, (view.visibleFaces / view.coveredPixels) * 10000);

  const portrait = measureGlbProjection(glb, { aspect: 0.5, maxDimension: 80 });
  assert.equal(portrait.height, 80);
  assert.equal(portrait.width, 40);
  const portraitFront = portrait.views.find(item => item.id === 'front')!;
  assert.equal(portraitFront.coveredPixels, Math.round(40 * 0.9) * Math.round(40 * 0.9));
});

test('预览缓冲：彩色 ID 与深度图按像素覆盖写入 alpha，空白透明', () => {
  const glb = frontQuadGlb();
  const result = measureGlbProjection(glb, { aspect: 1, maxDimension: 100 });
  const front = result.views.find(view => view.id === 'front')!;
  assert.equal(front.preview.idRgba.length, 100 * 100 * 4);
  assert.equal(front.preview.depthRgba.length, 100 * 100 * 4);
  assert.equal(front.preview.idRgba[3], 0, '角落像素无覆盖，alpha 为 0');
  const center = (50 * 100 + 50) * 4;
  assert.equal(front.preview.idRgba[center + 3], 255);
  assert.equal(front.preview.depthRgba[center + 3], 255);
  assert.ok(front.preview.idRgba[center]! > 0 || front.preview.idRgba[center + 1]! > 0 || front.preview.idRgba[center + 2]! > 0);
  assert.equal(front.preview.partIds.length, 100 * 100);
  assert.equal(front.preview.partIds[0], 0, '角落背景部件 ID 为 0');
  assert.equal(front.preview.partIds[50 * 100 + 50], 1, '部件索引 0 对应 ID 1');
  const side = result.views.find(view => view.id === 'side')!;
  assert.ok(side.preview.idRgba.every(value => value === 0));
  assert.ok(side.preview.partIds.every(value => value === 0));
});

test('部件 ID 映射：背景 0，部件 index+1，每像素指向最近可见部件', () => {
  const glb = fixtureGlb([
    { name: '小板', positions: quadPositions(1, 0.5), indices: quadIndices },
    { name: '大背板', positions: quadPositions(-1, 1), indices: quadIndices },
  ]);
  const result = measureGlbProjection(glb, { aspect: 1, maxDimension: 100 });
  const front = result.views.find(view => view.id === 'front')!;
  const ids = front.preview.partIds;
  assert.equal(ids.length, 100 * 100);
  assert.equal(ids[0], 0, '未覆盖背景为 0');
  assert.equal(ids[50 * 100 + 50], 1, '中心被最近的小板覆盖（部件索引 0 + 1）');
  assert.equal(ids[50 * 100 + 10], 2, '外围只被大背板覆盖（部件索引 1 + 1）');
  let nonZero = 0;
  for (const id of ids) if (id > 0) nonZero += 1;
  assert.equal(nonZero, front.coveredPixels);
});

test('worker 回传结果并转移 partIds 缓冲，空白视角全 0，错误走 error 消息', async () => {
  const glb = frontQuadGlb();
  const posted: Array<{ message: any; transfer: Transferable[] }> = [];
  const scope = {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    postMessage(message: any, transfer?: Transferable[]) {
      posted.push({ message, transfer: transfer ?? [] });
    },
  };
  (globalThis as { self?: unknown }).self = scope;
  try {
    await import('./projectionWorker');
  } finally {
    delete (globalThis as { self?: unknown }).self;
  }
  assert.ok(scope.onmessage, 'worker 注册 onmessage');
  const bytes = new Uint8Array(glb).buffer as ArrayBuffer;
  scope.onmessage!({ data: { type: 'measure', bytes, options: { aspect: 1, maxDimension: 100 } } });
  assert.equal(posted.length, 1);
  const { message, transfer } = posted[0]!;
  assert.equal(message.type, 'result');
  const result = message.result;
  assert.equal(result.views.length, 3);
  assert.equal(transfer.length, 9, '三视角各转移 idRgba、depthRgba、partIds');
  for (const view of result.views) {
    assert.ok(transfer.includes(view.preview.idRgba.buffer));
    assert.ok(transfer.includes(view.preview.depthRgba.buffer));
    assert.ok(transfer.includes(view.preview.partIds.buffer));
  }
  const front = result.views.find((view: any) => view.id === 'front');
  assert.equal(front.preview.partIds.length, 100 * 100);
  assert.equal(front.preview.partIds[50 * 100 + 50], 1);
  assert.equal(front.preview.partIds[0], 0);
  const side = result.views.find((view: any) => view.id === 'side');
  assert.ok(side.preview.partIds.every((value: number) => value === 0));

  scope.onmessage!({ data: { type: 'measure', bytes: new ArrayBuffer(8), options: {} } });
  assert.equal(posted.length, 2);
  assert.equal(posted[1]!.message.type, 'error');
  assert.equal(posted[1]!.transfer.length, 0);
});

test('PROJECTION_LIMITS 使用屏幕投影密度并说明与参考图面素比（F÷P）的区别', () => {
  const text = PROJECTION_LIMITS.join('\n');
  assert.ok(text.includes('屏幕投影密度'));
  assert.ok(text.includes('参考图面素比'));
  assert.ok(text.includes('F ÷ P'));
  assert.equal(text.includes('面／素比'), false);
});

test('解析限制：拒绝外部缓冲、压缩/量化扩展、超上限、稀疏访问器与纯非三角图元', () => {
  const glb = frontQuadGlb();
  assert.throws(() => measureGlbProjection(fixtureGlb([{ name: '外链', positions: quadPositions(0), indices: quadIndices }], { bufferUri: 'model.bin' })), /外部缓冲引用/);
  assert.throws(() => measureGlbProjection(fixtureGlb([{ name: '压缩', positions: quadPositions(0), indices: quadIndices }], { extensionsUsed: ['KHR_draco_mesh_compression'] })), /不支持的几何扩展/);
  assert.throws(() => measureGlbProjection(fixtureGlb([{ name: '量化', positions: quadPositions(0), indices: quadIndices }], { extensionsUsed: ['KHR_mesh_quantization'] })), /不支持的几何扩展/);
  assert.throws(() => parseProjectionGlb(glb, { maxBytes: 64 }), /超过本机验收解析上限/);
  assert.throws(() => parseProjectionGlb(glb, { maxTriangles: 1 }), /三角面数超过本机测量上限/);
  assert.throws(() => parseProjectionGlb(glb, { maxVertices: 3 }), /顶点数超过本机测量上限/);
  assert.throws(() => parseProjectionGlb(fixtureGlb([{ name: '线', positions: [[0, 0, 0], [1, 0, 0]], indices: [0, 1], mode: 1 }])), /未找到可测量的三角网格/);

  const mixed = fixtureGlb([
    { name: '线', positions: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], indices: [0, 1], mode: 1 },
    { name: '面', positions: quadPositions(0), indices: quadIndices },
  ]);
  const parsedMixed = parseProjectionGlb(mixed);
  assert.equal(parsedMixed.summary.skippedNonTrianglePrimitives, 1);
  assert.equal(parsedMixed.parts.length, 1);
  assert.ok(parsedMixed.summary.notes.some(line => line.includes('非三角图元')));

  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const sparseGlb = makeGlb({
    asset: { version: '2.0' },
    buffers: [{ byteLength: pos.byteLength }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: pos.byteLength }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', sparse: { count: 0 } }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
  }, new Uint8Array(pos.buffer));
  assert.throws(() => parseProjectionGlb(sparseGlb), /稀疏访问器不支持/);
});

test('解析说明记录蒙皮、形变、动画与材质纹理不参与几何覆盖', () => {
  const glb = fixtureGlb([{
    name: '带形变',
    positions: quadPositions(0),
    indices: quadIndices,
    targets: [{ POSITION: 0 }],
  }], {
    extra: {
      skins: [{}],
      animations: [{}],
      materials: [{}],
      textures: [{}],
    },
  });
  const scene = parseProjectionGlb(glb);
  assert.ok(scene.summary.notes.some(line => line.includes('绑定姿态')));
  assert.ok(scene.summary.notes.some(line => line.includes('形变目标')));
  assert.ok(scene.summary.notes.some(line => line.includes('动画')));
  assert.ok(scene.summary.notes.some(line => line.includes('不加载材质与纹理')));
  assert.equal(scene.summary.skinCount, 1);
  assert.equal(scene.summary.animationCount, 1);
  assert.equal(scene.summary.materialCount, 1);
  assert.equal(scene.summary.textureCount, 1);
});

test('格式化：不可见视角明确显示“该视角不可见”，宽高比标签准确', () => {
  assert.equal(formatFacesPer10kPixels(null), '该视角不可见');
  assert.equal(formatFacesPer10kPixels(undefined), '该视角不可见');
  assert.equal(formatFacesPer10kPixels(Number.NaN), '该视角不可见');
  assert.equal(formatFacesPer10kPixels(0), '0');
  assert.equal(formatFacesPer10kPixels(1234.56), '1234.6');
  assert.equal(formatFacesPer10kPixels(3152), '3152');
  assert.equal(formatAspectRatio(1), '1:1');
  assert.equal(formatAspectRatio(16 / 9), '16:9');
  assert.equal(formatAspectRatio(9 / 16), '9:16');
  assert.equal(formatAspectRatio(1.2346), '1.235:1');
});

test('loadProjectionGlb 只请求同源 /models/<sha>.glb，复用本地缓存并执行大小上限', async () => {
  const digest = 'a'.repeat(64);
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const glb = frontQuadGlb();
  const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(new Uint8Array(glb), { status: 200 });
  }) as unknown as typeof fetch;
  const bytes = await loadProjectionGlb(digest, undefined, { fetchImpl });
  assert.equal(bytes.byteLength, glb.byteLength);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, '/models/' + digest + '.glb');
  assert.equal(calls[0]!.init?.credentials, 'same-origin');
  assert.equal(calls[0]!.init?.cache, 'force-cache');

  let called = false;
  const never = (async () => { called = true; return new Response(new Uint8Array()); }) as unknown as typeof fetch;
  await assert.rejects(() => loadProjectionGlb('../bad', undefined, { fetchImpl: never }), /摘要格式无效/);
  assert.equal(called, false);

  const missing = (async () => new Response(new Uint8Array(), { status: 404 })) as unknown as typeof fetch;
  await assert.rejects(() => loadProjectionGlb(digest, undefined, { fetchImpl: missing }), /HTTP 404/);

  const headerTooLarge = (async () => new Response(new Uint8Array([1, 2, 3]), {
    status: 200,
    headers: { 'content-length': '999' },
  })) as unknown as typeof fetch;
  await assert.rejects(() => loadProjectionGlb(digest, undefined, { fetchImpl: headerTooLarge, maxBytes: 100 }), /超过本机验收解析上限/);

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(60));
      controller.enqueue(new Uint8Array(60));
      controller.close();
    },
  });
  const streamFetch = (async () => new Response(stream, { status: 200 })) as unknown as typeof fetch;
  await assert.rejects(() => loadProjectionGlb(digest, undefined, { fetchImpl: streamFetch, maxBytes: 100 }), /超过本机验收解析上限/);

  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { value: { origin: 'http://127.0.0.1:5288' }, configurable: true, writable: true });
  try {
    const crossOrigin = (async () => ({
      ok: true,
      status: 200,
      url: 'https://evil.example/models/' + digest + '.glb',
      headers: new Headers(),
      body: null,
      arrayBuffer: async () => new ArrayBuffer(0),
    })) as unknown as typeof fetch;
    await assert.rejects(() => loadProjectionGlb(digest, undefined, { fetchImpl: crossOrigin }), /不是本地同源/);
  } finally {
    if (previousLocation) Object.defineProperty(globalThis, 'location', previousLocation);
    else delete (globalThis as { location?: unknown }).location;
  }
});
