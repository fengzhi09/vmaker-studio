import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ModelPart } from '@vmaker/shared';
import {
  DENSITY_LOCAL_MAX,
  DENSITY_TARGET,
  buildDensityPlan,
  formatDensityCount,
  formatDensityHeadline,
  formatDensityRatio,
  loadDensityReport,
  measureDensityGlb,
  normalizeDensityNodeName,
  parseDensityExtras,
  readRootDensityExtras,
  type DensityExtras,
  type DensityReadyPlan,
} from './assemblyDensity';

type FixtureNode = { name?: string; mesh?: number; children?: number[]; extras?: Record<string, unknown> };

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

function fixtureGlb(meshTriangles: number[], nodes: FixtureNode[], rootExtras?: Record<string, unknown>): Uint8Array {
  const chunks: Uint8Array[] = [];
  const bufferViews: Record<string, unknown>[] = [];
  const accessors: Record<string, unknown>[] = [];
  const meshes: Record<string, unknown>[] = [];
  let byteLength = 0;
  const addView = (bytes: Uint8Array, target: number) => {
    const pad = (4 - (byteLength % 4)) % 4;
    if (pad) { chunks.push(new Uint8Array(pad)); byteLength += pad; }
    bufferViews.push({ buffer: 0, byteOffset: byteLength, byteLength: bytes.byteLength, target });
    chunks.push(bytes);
    byteLength += bytes.byteLength;
    return bufferViews.length - 1;
  };
  meshTriangles.forEach((triangles, meshIndex) => {
    const positions = new Float32Array(triangles * 9);
    const indices = new Uint16Array(triangles * 3);
    for (let t = 0; t < triangles; t += 1) {
      const p = t * 9;
      positions[p] = t * 2;
      positions[p + 1] = 0;
      positions[p + 2] = 0;
      positions[p + 3] = t * 2 + 1;
      positions[p + 4] = 0;
      positions[p + 5] = 0;
      positions[p + 6] = t * 2;
      positions[p + 7] = 1;
      positions[p + 8] = 0;
      const base = t * 3;
      indices[base] = base;
      indices[base + 1] = base + 1;
      indices[base + 2] = base + 2;
    }
    const posView = addView(new Uint8Array(positions.buffer), 34962);
    const idxView = addView(new Uint8Array(indices.buffer), 34963);
    const posAccessor = accessors.length;
    accessors.push({
      bufferView: posView, componentType: 5126, count: triangles * 3, type: 'VEC3',
      min: [0, 0, 0], max: [Math.max(1, triangles * 2 - 1), 1, 0],
    });
    const idxAccessor = accessors.length;
    accessors.push({ bufferView: idxView, componentType: 5123, count: triangles * 3, type: 'SCALAR' });
    meshes.push({ name: 'mesh' + meshIndex, primitives: [{ attributes: { POSITION: posAccessor }, indices: idxAccessor, mode: 4 }] });
  });
  const clonedNodes = nodes.length > 0
    ? nodes.map((node, index) => (index === 0
      ? { ...node, name: node.name ?? 'SceneRoot', ...(rootExtras ? { extras: { ...(node.extras ?? {}), ...rootExtras } } : {}) }
      : { ...node }))
    : [{ name: 'SceneRoot' }];
  const bin = new Uint8Array(byteLength);
  let cursor = 0;
  for (const chunk of chunks) { bin.set(chunk, cursor); cursor += chunk.byteLength; }
  return makeGlb({
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: clonedNodes,
    meshes,
    accessors,
    bufferViews,
    buffers: [{ byteLength }],
  }, bin);
}

function modelPart(
  name: string,
  hint: ModelPart['densityHint'],
  polarCount?: number,
): ModelPart {
  return {
    name,
    shape: 'box',
    color: '#ffffff',
    position: [0, 0, 0],
    size: [1, 1, 1],
    rotation: [0, 0, 0],
    ...(polarCount !== undefined ? { polarCount } : {}),
    ...(hint !== undefined ? { densityHint: hint } : {}),
  };
}

const HINT_UPPER = { subjectPixels: 100, pixels: 40, complexity: 0.4, region: 'upper' as const };
const HINT_BRUSH = { subjectPixels: 100, pixels: 30, complexity: 0.8, region: 'brush' as const };
const HINT_WHEEL = { subjectPixels: 100, pixels: 30, complexity: 0.5, region: 'wheel' as const };

function validPlan(): DensityReadyPlan {
  const plan = buildDensityPlan([
    modelPart('壳体', HINT_UPPER),
    modelPart('刷毛', HINT_BRUSH, 3),
    modelPart('轮胎', HINT_WHEEL),
  ]);
  assert.equal(plan.status, 'ready');
  return plan as DensityReadyPlan;
}

function sampleNodes(): FixtureNode[] {
  return [
    { name: 'SceneRoot', children: [1, 2, 7] },
    { name: '壳体__role_rotor', mesh: 0 },
    { name: 'Group__刷组', children: [3] },
    { name: '刷毛', children: [4, 5, 6] },
    { name: '刷毛_1', mesh: 1 },
    { name: '刷毛_2', mesh: 1 },
    { name: '刷毛_3', mesh: 1 },
    { name: '轮胎__role_rotor', mesh: 2 },
  ];
}

test('格式化输出与约定单行格式一致', () => {
  assert.equal(formatDensityCount(499230), '499,230');
  assert.equal(formatDensityCount(250829), '250,829');
  assert.equal(formatDensityRatio(499230 / 250829), '1.99');
  assert.equal(formatDensityRatio(null), '—');
  assert.equal(
    formatDensityHeadline({ ratio: 499230 / 250829, triangles: 499230, subjectPixels: 250829 }),
    '面素比 1.99 · 499,230 面 / 250,829 像素',
  );
  assert.equal(
    formatDensityHeadline({ ratio: null, triangles: 0, subjectPixels: 10 }),
    '面素比 — · 0 面 / 10 像素',
  );
});

test('densityHint 计划：无 hint 返回 none，不一致返回 invalid，合法时按 region 归并与极性实例命名', () => {
  assert.equal(buildDensityPlan([modelPart('旧件', undefined)]).status, 'none');
  assert.equal(buildDensityPlan([
    modelPart('甲', { ...HINT_UPPER }),
    modelPart('乙', { ...HINT_UPPER, subjectPixels: 200 }),
  ]).status, 'invalid');
  assert.equal(buildDensityPlan([
    modelPart('甲', { ...HINT_UPPER, pixels: 99 }),
  ]).status, 'invalid');
  assert.equal(buildDensityPlan([
    modelPart('甲', { ...HINT_UPPER, pixels: 40 }),
    modelPart('乙', { ...HINT_BRUSH, pixels: 50 }),
  ]).status, 'invalid');

  const plan = validPlan();
  assert.equal(plan.subjectPixels, 100);
  assert.deepEqual(plan.regionPixels, { upper: 40, base: 0, brush: 30, wheel: 30, other: 0 });
  assert.equal(plan.nodeRegions.get('壳体'), 'upper');
  assert.equal(plan.nodeRegions.get('刷毛'), undefined, '极性阵列按子实例名归并，不按组名重复计');
  for (let k = 1; k <= 3; k += 1) assert.equal(plan.nodeRegions.get('刷毛_' + k), 'brush');
  assert.equal(normalizeDensityNodeName('壳体__role_rotor'), '壳体');
  assert.equal(normalizeDensityNodeName('LongName__role_video_screen'), 'LongName');
});

test('extras.faceDensity 严谨类型守卫拒绝伪造或自相矛盾的数据', () => {
  const valid: DensityExtras = {
    version: 1, subjectPixels: 100, target: 2, localMax: 10,
    triangles: 30, ratio: 0.3, limited: false,
    regions: [
      { region: 'upper', pixels: 40, triangles: 4, ratio: 0.1 },
      { region: 'brush', pixels: 60, triangles: 26, ratio: 26 / 60 },
    ],
  };
  assert.deepEqual(parseDensityExtras(valid), valid);
  assert.deepEqual(parseDensityExtras({ ...valid, target: 8 }), { ...valid, target: 8 }, '新档位目标按实际值接受');
  assert.equal(parseDensityExtras({ ...valid, target: 0.5 })?.target, 0.5);

  const bad: unknown[] = [
    null,
    { ...valid, extra: true, version: 2 },
    { ...valid, target: 0.1 },
    { ...valid, target: 10.1 },
    { ...valid, target: Number.NaN },
    { ...valid, localMax: 9 },
    { ...valid, subjectPixels: 100.5 },
    { ...valid, triangles: 30.1 },
    { ...valid, ratio: 0.31 },
    { ...valid, limited: 'false' },
    { ...valid, regions: [{ region: 'top', pixels: 100, triangles: 30, ratio: 0.3 }] },
    { ...valid, regions: [...valid.regions, { region: 'upper', pixels: 0, triangles: 0, ratio: null }] },
    { ...valid, regions: [{ region: 'upper', pixels: 40, triangles: 4, ratio: null }] },
    { ...valid, regions: [{ region: 'upper', pixels: 0, triangles: 4, ratio: 0 }] },
    { ...valid, regions: [{ region: 'upper', pixels: 99, triangles: 30, ratio: 30 / 99 }] },
    { ...valid, regions: [{ region: 'upper', pixels: 40, triangles: 4, ratio: 0.1 }, { region: 'brush', pixels: 60, triangles: 27, ratio: 27 / 60 }] },
  ];
  for (const candidate of bad) assert.equal(parseDensityExtras(candidate), undefined, JSON.stringify(candidate));

  const zeroPixel: DensityExtras = {
    version: 1, subjectPixels: 100, target: 2, localMax: 10,
    triangles: 30, ratio: 0.3, limited: true,
    regions: [
      { region: 'upper', pixels: 100, triangles: 25, ratio: 0.25 },
      { region: 'other', pixels: 0, triangles: 5, ratio: null },
    ],
  };
  assert.deepEqual(parseDensityExtras(zeroPixel), zeroPixel);
});

test('只从场景根节点读取 extras.faceDensity，子节点或非法值不作为真值', () => {
  const valid: DensityExtras = {
    version: 1, subjectPixels: 100, target: 2, localMax: 10,
    triangles: 30, ratio: 0.3, limited: false,
    regions: [{ region: 'upper', pixels: 100, triangles: 30, ratio: 0.3 }],
  };
  const rootGlb = fixtureGlb([1], [{ name: 'SceneRoot', children: [1] }, { name: '壳体', mesh: 0 }], { faceDensity: valid });
  assert.deepEqual(readRootDensityExtras(rootGlb), valid);

  const childGlb = fixtureGlb([1], [
    { name: 'SceneRoot', children: [1] },
    { name: '壳体', mesh: 0, extras: { faceDensity: valid } },
  ]);
  assert.equal(readRootDensityExtras(childGlb), undefined);

  const badRootGlb = fixtureGlb([1], [{ name: 'SceneRoot', children: [1] }, { name: '壳体', mesh: 0 }], {
    faceDensity: { ...valid, ratio: 0.31 },
  });
  assert.equal(readRootDensityExtras(badRootGlb), undefined);
  assert.equal(readRootDensityExtras(new Uint8Array([1, 2, 3])), undefined);
});

test('measureDensityGlb 实测有效三角面：展平极性实例计数、按名归并分区且不重复计', () => {
  const plan = validPlan();
  const glb = fixtureGlb([4, 2, 20], sampleNodes());
  const report = measureDensityGlb(glb, plan);
  assert.equal(report.version, 1);
  assert.equal(report.subjectPixels, 100);
  assert.equal(report.target, DENSITY_TARGET);
  assert.equal(report.localMax, DENSITY_LOCAL_MAX);
  assert.equal(report.triangles, 4 + 2 * 3 + 20, '共享网格按 3 个极性实例展平计数');
  assert.equal(report.ratio, 30 / 100);
  assert.equal(report.limited, false);
  assert.equal(report.extrasLimited, false);
  assert.deepEqual(report.regions, [
    { region: 'upper', pixels: 40, triangles: 4, ratio: 4 / 40 },
    { region: 'brush', pixels: 30, triangles: 6, ratio: 6 / 30 },
    { region: 'wheel', pixels: 30, triangles: 20, ratio: 20 / 30 },
  ]);
  assert.equal(report.regions.reduce((sum, item) => sum + item.triangles, 0), report.triangles);
  assert.equal(report.regions.reduce((sum, item) => sum + item.pixels, 0), report.subjectPixels);
  assert.equal(formatDensityHeadline(report), '面素比 0.30 · 30 面 / 100 像素');
  const dynamic = measureDensityGlb(glb, plan, 8);
  assert.equal(dynamic.target, 8, '按实际档位目标输出，不写死 2');
  const fallback = measureDensityGlb(glb, plan, 20);
  assert.equal(fallback.target, DENSITY_TARGET, '越界目标回退旧默认值');
});

test('名称无法归属时：一致的根 extras 作辅助分区，不一致则退回 other 且不冒充辅助数据', () => {
  const plan = validPlan();
  const nodes = [
    { name: 'SceneRoot', children: [1, 2] },
    { name: '壳体', mesh: 0 },
    { name: '未知件', mesh: 1 },
  ];
  const extras: DensityExtras = {
    version: 1, subjectPixels: 100, target: 2, localMax: 10,
    triangles: 30, ratio: 0.3, limited: true,
    regions: [
      { region: 'upper', pixels: 40, triangles: 4, ratio: 0.1 },
      { region: 'brush', pixels: 30, triangles: 6, ratio: 0.2 },
      { region: 'wheel', pixels: 30, triangles: 20, ratio: 20 / 30 },
    ],
  };
  const consistent = measureDensityGlb(fixtureGlb([4, 26], nodes, { faceDensity: extras }), plan);
  assert.equal(consistent.triangles, 30, '总面数仍取实际 GLB 解析值');
  assert.equal(consistent.extrasLimited, true);
  assert.equal(consistent.limited, true);
  assert.deepEqual(consistent.regions.map(item => [item.region, item.triangles]), [
    ['upper', 4], ['brush', 6], ['wheel', 20],
  ]);

  const inconsistentExtras: DensityExtras = {
    ...extras,
    triangles: 31, ratio: 0.31,
    regions: [
      { region: 'upper', pixels: 40, triangles: 5, ratio: 5 / 40 },
      { region: 'brush', pixels: 30, triangles: 6, ratio: 6 / 30 },
      { region: 'wheel', pixels: 30, triangles: 20, ratio: 20 / 30 },
    ],
    limited: true,
  };
  const inconsistent = measureDensityGlb(fixtureGlb([4, 26], nodes, { faceDensity: inconsistentExtras }), plan);
  assert.equal(inconsistent.triangles, 30);
  assert.equal(inconsistent.extrasLimited, false);
  assert.equal(inconsistent.limited, false);
  assert.deepEqual(inconsistent.regions, [
    { region: 'upper', pixels: 40, triangles: 4, ratio: 0.1 },
    { region: 'brush', pixels: 30, triangles: 0, ratio: 0 },
    { region: 'wheel', pixels: 30, triangles: 0, ratio: 0 },
    { region: 'other', pixels: 0, triangles: 26, ratio: null },
  ]);
});

test('局部像素为 0 时 ratio 为 null，超过局部上限 10 时 limited 如实标记', () => {
  const plan = buildDensityPlan([
    modelPart('壳体', { subjectPixels: 100, pixels: 0, complexity: 0.2, region: 'upper' }),
    modelPart('轮胎', { subjectPixels: 100, pixels: 100, complexity: 0.5, region: 'wheel' }),
  ]);
  assert.equal(plan.status, 'ready');
  const zeroPixel = measureDensityGlb(
    fixtureGlb([4, 20], [
      { name: 'SceneRoot', children: [1, 2] },
      { name: '壳体', mesh: 0 },
      { name: '轮胎', mesh: 1 },
    ]),
    plan as DensityReadyPlan,
  );
  assert.equal(zeroPixel.regions[0]?.region, 'upper');
  assert.equal(zeroPixel.regions[0]?.ratio, null);
  assert.equal(zeroPixel.regions[1]?.ratio, 0.2);
  assert.equal(zeroPixel.limited, false);

  const overPlan = buildDensityPlan([
    modelPart('壳体', { subjectPixels: 100, pixels: 10, complexity: 0.2, region: 'upper' }),
    modelPart('轮胎', { subjectPixels: 100, pixels: 90, complexity: 0.5, region: 'wheel' }),
  ]);
  const over = measureDensityGlb(
    fixtureGlb([15, 20], [
      { name: 'SceneRoot', children: [1, 2] },
      { name: '壳体', mesh: 0 },
      { name: '轮胎', mesh: 1 },
    ]),
    overPlan as DensityReadyPlan,
  );
  assert.equal(over.regions[0]?.ratio, 1.5);
  assert.equal(over.regions[1]?.ratio, 20 / 90);
  assert.equal(over.limited, false);

  const exceeding = measureDensityGlb(
    fixtureGlb([11, 20], [
      { name: 'SceneRoot', children: [1, 2] },
      { name: '壳体', mesh: 0 },
      { name: '轮胎', mesh: 1 },
    ]),
    overPlan as DensityReadyPlan,
  );
  assert.equal(exceeding.regions[0]?.ratio, 1.1);
  assert.ok((exceeding.regions[0]?.ratio ?? 0) <= 10);

  const exceedingWheel = measureDensityGlb(
    fixtureGlb([5, 901], [
      { name: 'SceneRoot', children: [1, 2] },
      { name: '壳体', mesh: 0 },
      { name: '轮胎', mesh: 1 },
    ]),
    overPlan as DensityReadyPlan,
  );
  assert.equal(exceedingWheel.regions[0]?.ratio, 0.5);
  assert.ok((exceedingWheel.regions[1]?.ratio ?? 0) > 10);
  assert.equal(exceedingWheel.limited, true);
});

test('同名部件指向不同分区时不猜测，实际三角面退回 other', () => {
  const plan = buildDensityPlan([
    modelPart('重复件', { subjectPixels: 100, pixels: 50, complexity: 0.3, region: 'upper' }),
    modelPart('重复件', { subjectPixels: 100, pixels: 50, complexity: 0.3, region: 'base' }),
  ]);
  assert.equal(plan.status, 'ready');
  const report = measureDensityGlb(fixtureGlb([2, 3], [
    { name: 'SceneRoot', children: [1, 2] },
    { name: '重复件', mesh: 0 },
    { name: '重复件', mesh: 1 },
  ]), plan as DensityReadyPlan);
  assert.equal(report.triangles, 5);
  assert.deepEqual(report.regions, [
    { region: 'upper', pixels: 50, triangles: 0, ratio: 0 },
    { region: 'base', pixels: 50, triangles: 0, ratio: 0 },
    { region: 'other', pixels: 0, triangles: 5, ratio: null },
  ]);
});

test('loadDensityReport 读取同源 /models/<sha>.glb、透传取消信号并传播失败', async () => {
  const plan = validPlan();
  const glb = fixtureGlb([4, 2, 20], sampleNodes());
  const digest = 'a'.repeat(64);
  let seenUrl = '';
  let seenInit: RequestInit | undefined;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seenUrl = String(input);
    seenInit = init;
    return new Response(Uint8Array.from(glb).buffer, { status: 200, headers: { 'content-length': String(glb.byteLength) } });
  }) as typeof fetch;
  const report = await loadDensityReport(digest, plan, undefined, { fetchImpl });
  assert.equal(seenUrl, '/models/' + digest + '.glb');
  assert.equal(seenInit?.cache, 'force-cache');
  assert.equal(seenInit?.credentials, 'same-origin');
  assert.equal(report.triangles, 30);

  const controller = new AbortController();
  controller.abort();
  let passedSignal: AbortSignal | null | undefined;
  const abortedFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    passedSignal = init?.signal;
    throw new DOMException('已中止', 'AbortError');
  }) as typeof fetch;
  await assert.rejects(
    () => loadDensityReport(digest, plan, controller.signal, { fetchImpl: abortedFetch }),
    /已中止/,
  );
  assert.equal(passedSignal, controller.signal);

  const failingFetch = (async () => new Response('nope', { status: 404 })) as typeof fetch;
  await assert.rejects(() => loadDensityReport(digest, plan, undefined, { fetchImpl: failingFetch }), /HTTP 404/);
});
