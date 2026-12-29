import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';
import { buildAdaModelGuidance, buildAdaModelReviewGuidance } from './ada-3d.js';

type Vec3 = [number, number, number];
interface GeometryLike {
  computeBoundingBox(): void;
  boundingBox: { min: { toArray(): number[] }; max: { toArray(): number[] } };
  getAttribute(name: string): { count: number };
}

async function loadSceneBuilder(): Promise<{ buildGeometry(part: Record<string, unknown>, detail?: string): GeometryLike }> {
  const webNodeModules = fileURLToPath(new URL('../../web/node_modules', import.meta.url));
  const result = await build({
    entryPoints: [fileURLToPath(new URL('../../../engines/threejs/scene-builder.ts', import.meta.url))],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node22',
    minify: false,
    write: false,
    nodePaths: [webNodeModules],
  });
  (globalThis as unknown as { window: Record<string, unknown> }).window ??= {};
  const module = { exports: {} as Record<string, unknown> };
  new Function('module', 'exports', result.outputFiles[0]!.text)(module, module.exports);
  return module.exports as unknown as { buildGeometry(part: Record<string, unknown>, detail?: string): GeometryLike };
}

function bounds(geometry: GeometryLike) {
  geometry.computeBoundingBox();
  const min = geometry.boundingBox.min.toArray() as Vec3;
  const max = geometry.boundingBox.max.toArray() as Vec3;
  return {
    min,
    max,
    size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]] as Vec3,
    center: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2] as Vec3,
  };
}

function near(actual: number, expected: number, tolerance: number, label: string) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: expected ${expected} ± ${tolerance}, got ${actual}`);
}

const { buildGeometry } = await loadSceneBuilder();

test('GLB 构建与前端预览同规则处理台灯灯罩、车轮和薄铭牌', () => {
  const shade = buildGeometry({ shape: 'lathe', size: [1, 1, 1], profile: [[0, 0], [0.08, 0], [0.12, 0.02], [0.132, 0.045], [0.132, 0.08], [0, 0.08]] });
  const shadeBounds = bounds(shade);
  assert.ok(shadeBounds.size[0] > 0.2 && shadeBounds.size[0] < 0.32, `灯罩直径实际 ${shadeBounds.size[0]}`);
  assert.ok(shadeBounds.size[1] > 0.06 && shadeBounds.size[1] < 0.11, `灯罩高度实际 ${shadeBounds.size[1]}`);
  assert.ok(shadeBounds.min[1] >= -0.02 && shadeBounds.min[1] <= 0.02, `灯罩底部锚点实际 ${shadeBounds.min[1]}`);

  const wheel = buildGeometry({ shape: 'lathe', size: [1, 1, 1], profile: [[0.16, -0.06], [0.32, -0.06], [0.32, 0.06], [0.16, 0.06]] });
  const wheelBounds = bounds(wheel);
  assert.ok(wheelBounds.size[0] > 0.58 && wheelBounds.size[0] < 0.7, `车轮直径实际 ${wheelBounds.size[0]}`);
  assert.ok(wheelBounds.size[1] > 0.08 && wheelBounds.size[1] < 0.16, `车轮轴向厚度实际 ${wheelBounds.size[1]}`);

  const nameplate = buildGeometry({ shape: 'extrude', size: [1, 1, 0.012], profile: [[0, 0], [0.52, 0], [0.52, 0.09], [0, 0.09]] });
  const plateBounds = bounds(nameplate);
  assert.ok(plateBounds.size[0] >= 0.52 && plateBounds.size[0] < 0.545, `铭牌宽实际 ${plateBounds.size[0]}`);
  assert.ok(plateBounds.size[1] >= 0.09 && plateBounds.size[1] < 0.105, `铭牌高实际 ${plateBounds.size[1]}`);
  near(plateBounds.size[2], 0.012, 0.0005, '铭牌厚度');
  near(plateBounds.center[2], 0, 0.0005, '铭牌 Z 居中');
  assert.ok(plateBounds.min[1]! > -0.01 && plateBounds.min[1]! < 0.002, `铭牌底边锚点实际 ${plateBounds.min[1]}`);

  const explicit = buildGeometry({ shape: 'extrude', size: [0.52, 0.09, 0.012], profile: [[0, 0], [0.52, 0], [0.52, 0.09], [0, 0.09]] });
  const explicitBounds = bounds(explicit);
  near(explicitBounds.size[0], 0.52, 0.002, '显式 size 宽度');
  near(explicitBounds.size[1], 0.09, 0.002, '显式 size 高度');
  near(explicitBounds.size[2], 0.012, 0.0005, '显式 size 厚度');
});

test('建模与自审提示词明确约束 lathe/extrude 轮廓与 size 一致性', () => {
  const guidance = buildAdaModelGuidance();
  assert.match(guidance, /保留半径 r 与 Y 原点/);
  assert.match(guidance, /size\[2\] 是真实总厚度/);
  assert.match(guidance, /倒角/);
  assert.match(buildAdaModelReviewGuidance(), /size 放大成 1 米巨块/);
});
