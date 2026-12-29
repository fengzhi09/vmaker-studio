import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import type { DetailLevel } from '@vmaker/shared';
import {
  MAX_POLAR_INSTANCES,
  SCENE_SIZE_BUDGET,
  gltfPrimitiveSize,
  planGeometryBudget,
  polarInstanceCount,
  type GeometryBudgetPart,
} from '../../../engines/threejs/mesh-budget';
import { validateGlb } from './model-glb.js';

type PartAuditLike = {
  schema: string;
  targetLevel: DetailLevel;
  target: { chordRatio: number; chordLimitM: number };
  actual: { maxSurfaceErrorM: number; maxTurnAngleDeg: number; pass: boolean };
  verdict: 'pass' | 'not_met';
  failures: string[];
  checks: Record<string, { segments: number; chordErrorM: number; pass: boolean; capped: boolean }>;
};
type GeometryLike = {
  userData: Record<string, unknown>;
  getAttribute(name: string): { count: number };
  getIndex(): { count: number } | null;
  dispose?(): void;
};
type SceneBuilderModule = {
  buildGeometry(part: Record<string, unknown>, detail?: DetailLevel, limit?: { maxSegments?: number }): GeometryLike;
};

async function bundleModule<T>(relativeEntry: string): Promise<T> {
  const webNodeModules = fileURLToPath(new URL('../../web/node_modules', import.meta.url));
  const result = await build({
    entryPoints: [fileURLToPath(new URL(relativeEntry, import.meta.url))],
    bundle: true, format: 'cjs', platform: 'node', target: 'node22',
    minify: false, write: false, nodePaths: [webNodeModules],
  });
  (globalThis as unknown as { window?: Record<string, unknown> }).window ??= {};
  const module = { exports: {} as Record<string, unknown> };
  new Function('module', 'exports', result.outputFiles[0]!.text)(module, module.exports);
  return module.exports as T;
}

test('几何总预算规划：未超限一件不降，实例放大按 polarCount 计入', () => {
  assert.equal(polarInstanceCount({ polarCount: 1.6 }), 1);
  assert.equal(polarInstanceCount({ polarCount: 2 }), 2);
  assert.equal(polarInstanceCount({ polarCount: 999 }), MAX_POLAR_INSTANCES);
  assert.equal(gltfPrimitiveSize(null, 360), 360);
  assert.equal(gltfPrimitiveSize(180, 360), 180);

  const parts: GeometryBudgetPart[] = [
    { instanceSize: 3000, instances: 1, allocationBytes: 50_000, currentSegments: 100, minSegments: 3, dimension: 2, diagonalM: 1 },
    { instanceSize: 500, instances: 16, allocationBytes: 20_000, currentSegments: 80, minSegments: 3, dimension: 1, diagonalM: 0.1 },
  ];
  const ok = planGeometryBudget(parts, { sizeBudget: 100_000, vertexBudget: 10_000_000 });
  assert.equal(ok.reduced, false);
  assert.equal(ok.overBudget, false);
  assert.deepEqual(ok.caps, [100, 80]);
});

test('几何总预算规划：超限只降高贡献非主体曲面，主体最后保护，顶点预算同样触发', () => {
  const parts: GeometryBudgetPart[] = [
    { instanceSize: 30_000, instances: 1, allocationBytes: 1_000_000, currentSegments: 170, minSegments: 3, dimension: 2, diagonalM: 2, protected: true },
    { instanceSize: 30_000, instances: 48, allocationBytes: 1_000_000, currentSegments: 170, minSegments: 3, dimension: 2, diagonalM: 1 },
    { instanceSize: 30_000, instances: 48, allocationBytes: 1_000_000, currentSegments: 170, minSegments: 3, dimension: 2, diagonalM: 1 },
  ];
  // 总成本 30k + 2*1.44M = 2.91M，预算 1.8M 且主体占 30k，仅需降两个副部件。
  const plan = planGeometryBudget(parts, { sizeBudget: 1_800_000, vertexBudget: 10_000_000 });
  assert.equal(plan.reduced, true);
  assert.equal(plan.overBudget, false);
  assert.equal(plan.caps[0], 170, '主体保持原分段不降');
  assert.ok(plan.caps[1]! < 170 && plan.caps[1]! >= 3);
  assert.ok(plan.caps[2]! < 170 && plan.caps[2]! >= 3);
  assert.ok(plan.estimatedSize <= 1_800_000 + 1e-6);

  // 仅顶点分配超限：非索引/高顶点比部件也按同一预算收敛。
  const allocPlan = planGeometryBudget(parts, { sizeBudget: 10_000_000, vertexBudget: 2_500_000 });
  assert.equal(allocPlan.reduced, true);
  assert.ok(allocPlan.estimatedAllocation <= 2_500_000 + 1e-6);
  assert.ok(allocPlan.caps[1]! < 170 && allocPlan.caps[2]! < 170);

  // 所有可降部件到最小仍不足时如实标记 overBudget。
  const impossible = planGeometryBudget(parts, { sizeBudget: 10, vertexBudget: 10 });
  assert.equal(impossible.overBudget, true);
  assert.ok(impossible.caps.every((c, i) => c === (i === 0 ? 3 : 3)));
});

let sceneBuilderPromise: Promise<SceneBuilderModule> | undefined;
const loadSceneBuilder = () => (sceneBuilderPromise ??= bundleModule<SceneBuilderModule>('../../../engines/threejs/scene-builder.ts'));

test('buildGeometry 分段上限保留目标档位并如实输出实际误差、capped 与 not_met', async () => {
  const { buildGeometry } = await loadSceneBuilder();
  const full = buildGeometry({ shape: 'sphere', size: [1, 1, 1] }, 'ultra');
  const fullAudit = full.userData.masterAudit as PartAuditLike;
  assert.equal(fullAudit.verdict, 'pass');
  const fullSeg = Math.max(...Object.values(fullAudit.checks).map((c) => c.segments));

  const capped = buildGeometry({ shape: 'sphere', size: [1, 1, 1] }, 'ultra', { maxSegments: 32 });
  const cappedAudit = capped.userData.masterAudit as PartAuditLike;
  assert.equal(cappedAudit.targetLevel, 'ultra');
  assert.equal(cappedAudit.target.chordRatio, 10000);
  assert.equal(cappedAudit.verdict, 'not_met');
  assert.ok(fullSeg > 32);
  for (const check of Object.values(cappedAudit.checks)) {
    assert.ok(check.segments <= 32);
    assert.equal(check.pass, false);
    assert.equal(check.capped, true);
    assert.ok(check.chordErrorM > 0);
  }
  assert.ok(cappedAudit.actual.maxSurfaceErrorM > cappedAudit.target.chordLimitM);
  assert.ok(cappedAudit.actual.maxTurnAngleDeg > 0);
  assert.ok(cappedAudit.failures.some((f) => /弦高/.test(f)));
  assert.ok(cappedAudit.failures.length > 0);
});

test('GLB 超预算 polar 场景：主体保留原精度，副部件按需降级并如实 not_met，可过 validateGlb 且 audit 不按实例重复', async (t) => {
  class StubFileReader {
    result: ArrayBuffer | string | null = null;
    onloadend: (() => void) | null = null;
    readAsArrayBuffer(blob: Blob) {
      blob.arrayBuffer().then((buf) => {
        this.result = buf;
        this.onloadend?.();
      });
    }
    readAsDataURL(blob: Blob) {
      blob.arrayBuffer().then((buf) => {
        this.result = 'data:application/octet-stream;base64,' + Buffer.from(buf).toString('base64');
        this.onloadend?.();
      });
    }
  }
  const originalFileReader = (globalThis as { FileReader?: unknown }).FileReader;
  (globalThis as { FileReader: unknown }).FileReader = StubFileReader;
  t.after(() => {
    if (originalFileReader === undefined) delete (globalThis as { FileReader?: unknown }).FileReader;
    else (globalThis as { FileReader: unknown }).FileReader = originalFileReader;
  });
  const win = globalThis as unknown as { window?: { buildThreeSceneGlb?: (input: unknown) => Promise<string> } };
  win.window ??= {};
  await loadSceneBuilder();
  const buildGlb = win.window.buildThreeSceneGlb;
  assert.equal(typeof buildGlb, 'function');
  const b64 = await buildGlb!({
    name: '预算回归', color: '#8899aa', detail: 'ultra',
    spec: { parts: [
      { name: '主体球', shape: 'sphere', color: '#8899aa', material: 'glass', size: [1.05, 1.05, 1.05], polarCount: 48, polarRadius: 1.2 },
      { name: '副球A', shape: 'sphere', color: '#8899aa', material: 'glass', size: [1, 1, 1], position: [2, 0, 0], polarCount: 48, polarRadius: 1.2 },
      { name: '副球B', shape: 'sphere', color: '#8899aa', material: 'glass', size: [1, 1, 1], position: [-2, 0, 0], polarCount: 48, polarRadius: 1.2 },
    ] },
  });
  const bytes = Buffer.from(b64, 'base64');
  // 硬上限校验器必须通过（不放宽导入限制）。
  const nodes = validateGlb(bytes);
  assert.ok(nodes.length <= 4097);
  const jsonLen = bytes.readUInt32LE(12);
  assert.ok(jsonLen <= 2 * 1024 * 1024, 'JSON chunk <= 2MiB');
  const doc = JSON.parse(bytes.toString('utf8', 20, 20 + jsonLen)) as {
    nodes: Array<{ name?: string; mesh?: number; extras?: Record<string, unknown> }>;
    meshes: Array<{ primitives: Array<{ extras?: Record<string, unknown> }> }>;
  };
  const rootAudit = doc.nodes.find((n) => n.name === 'SceneRoot')?.extras?.masterAudit as {
    schema: string; geometryVerdict: string; summary: { geometryPassed: number; geometryNotMet: number; triangles: number };
    failures: string[]; parts: Array<{ name: string; verdict: string; maxSurfaceErrorM: number; chordLimitM: number; failures: string[]; instances: number }>;
  };
  assert.ok(rootAudit);
  assert.equal(rootAudit.schema, 'vmaker.masterAudit.scene.v1');
  assert.equal(rootAudit.geometryVerdict, 'not_met');
  assert.equal(rootAudit.summary.geometryPassed, 1);
  assert.equal(rootAudit.summary.geometryNotMet, 2);
  assert.ok(rootAudit.failures.some((f) => /几何总预算/.test(f)));
  const main = rootAudit.parts.find((p) => p.name === '主体球')!;
  const subA = rootAudit.parts.find((p) => p.name === '副球A')!;
  const subB = rootAudit.parts.find((p) => p.name === '副球B')!;
  assert.equal(main.verdict, 'pass', '主体保持原目标精度');
  assert.equal(main.instances, 48);
  assert.ok(main.maxSurfaceErrorM <= main.chordLimitM + 1e-12);
  for (const sub of [subA, subB]) {
    assert.equal(sub.verdict, 'not_met');
    assert.equal(sub.instances, 48);
    assert.ok(sub.maxSurfaceErrorM > sub.chordLimitM, '按新实际误差写入 audit');
    assert.ok(sub.failures.some((f) => /几何总预算/.test(f)), '部件失败原因包含预算说明');
    assert.ok(sub.failures.some((f) => /弦高|转角/.test(f)));
  }
  // polar 阵列 audit JSON 只保留 组节点 + 图元 各一份，不按 48 实例复制。
  const jsonText = bytes.toString('utf8', 20, 20 + jsonLen);
  const occurrences = jsonText.split('vmaker.masterAudit.part.v1').length - 1;
  assert.equal(occurrences, 6, '3 部件 × (图元 1 + 组节点 1) 份 audit');
  assert.ok(doc.nodes.filter((n) => /^副球A_/.test(n.name ?? '')).every((n) => !n.extras?.masterAudit));
  assert.ok(doc.nodes.filter((n) => /^副球A_/.test(n.name ?? '')).length === 48, '实例一个不少');
});
