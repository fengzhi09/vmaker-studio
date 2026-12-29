import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  extrudeGeometryPlan,
  latheGeometryPlan,
  latheProfileUsesMeters,
} from '../../../packages/shared/src/profile-geometry';

;(globalThis as unknown as { window: Record<string, unknown> }).window ??= {};

type Vec3 = [number, number, number];
interface GeometryLike {
  type: string;
  attributes: { position: { count: number } };
  boundingBox: { min: { toArray(): number[] }; max: { toArray(): number[] } } | null;
  computeBoundingBox(): void;
}

async function loadWithoutTypes<T>(specifier: string): Promise<T> {
  return import(specifier) as Promise<T>;
}
const { Box3, Vector3 } = await loadWithoutTypes<{
  Box3: new () => { copy(box: unknown): { getSize(v: unknown): { toArray(): number[] } } };
  Vector3: new () => unknown;
}>('three');
const { partGeometry } = await loadWithoutTypes<{
  partGeometry(part: Record<string, unknown>): GeometryLike;
}>('../model-renderer.js');

function extentOf(geometry: GeometryLike): Vec3 {
  geometry.computeBoundingBox();
  return new Box3().copy(geometry.boundingBox).getSize(new Vector3()).toArray() as Vec3;
}

function centerOf(geometry: GeometryLike): Vec3 {
  geometry.computeBoundingBox();
  const min = geometry.boundingBox!.min.toArray();
  const max = geometry.boundingBox!.max.toArray();
  return [(min[0]! + max[0]!) / 2, (min[1]! + max[1]!) / 2, (min[2]! + max[2]!) / 2];
}

function minOf(geometry: GeometryLike): Vec3 {
  geometry.computeBoundingBox();
  return geometry.boundingBox!.min.toArray() as Vec3;
}

function near(actual: number, expected: number, tolerance: number, message?: string) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message ?? 'value'} expected ${expected} ± ${tolerance}, got ${actual}`);
}

test('lathe 米制小轮廓在 size=[1,1,1] 下保留半径和 Y 原点，不再拉成整米', () => {
  // 台灯灯罩：半径 0.132m、高 0.08m、底部锚定 y=0。
  const shade = [[0, 0], [0.08, 0], [0.12, 0.02], [0.132, 0.045], [0.132, 0.08], [0, 0.08]];
  assert.equal(latheProfileUsesMeters(shade, [1, 1, 1]), true);
  const plan = latheGeometryPlan(shade, [1, 1, 1]);
  assert.equal(plan.metric, true);
  assert.deepEqual(plan.points, shade);

  const geometry = partGeometry({ shape: 'lathe', size: [1, 1, 1], profile: shade });
  const [x, y, z] = extentOf(geometry);
  assert.ok(x > 0.2 && x < 0.32, `灯罩直径应按真实半径约 0.264m，实际 ${x}`);
  assert.ok(y > 0.06 && y < 0.11, `灯罩高度应约 0.08m，实际 ${y}`);
  near(z, x, 0.02, '灯罩旋转对称直径');
  const minY = minOf(geometry)[1];
  assert.ok(minY >= -0.02 && minY <= 0.02, `底部 y=0 锚点不应被居中到负半轴，实际 minY=${minY}`);

  // 1m 高细长米制轮廓（半径 0.132m）也不能因高度接近 1 被误判为旧单位轮廓拉成直径 1m。
  const tallThin = [[0, -0.5], [0.132, -0.5], [0.132, 0.5], [0, 0.5]];
  assert.equal(latheProfileUsesMeters(tallThin, [1, 1, 1]), true);
  const tallGeometry = partGeometry({ shape: 'lathe', size: [1, 1, 1], profile: tallThin });
  const [tx, ty] = extentOf(tallGeometry);
  assert.ok(tx > 0.2 && tx < 0.32, `细长轮廓直径应保持约 0.264m，实际 ${tx}`);
  assert.ok(ty > 0.9 && ty < 1.2, `细长轮廓高度应保持约 1m 量级，实际 ${ty}`);

  // 车轮：半径 0.32m、轴向厚 0.12m。
  const wheel = [[0.16, -0.06], [0.32, -0.06], [0.32, 0.06], [0.16, 0.06]];
  const wheelGeometry = partGeometry({ shape: 'lathe', size: [1, 1, 1], profile: wheel });
  const [wx, wy, wz] = extentOf(wheelGeometry);
  assert.ok(wx > 0.58 && wx < 0.7, `车轮直径应约 0.64m，实际 ${wx}`);
  assert.ok(wy > 0.08 && wy < 0.16, `车轮轴向厚度应约 0.12m，实际 ${wy}`);
  near(wz, wx, 0.03, '车轮圆周直径');
  near(centerOf(wheelGeometry)[1], 0, 0.02, '居中车轮轴向中心保持 0');
});

test('lathe 旧单位轮廓和显式非 1 size 保持原有归一化缩放', () => {
  const legacy = [[0, -0.5], [0.45, -0.5], [0.5, 0], [0.45, 0.5], [0, 0.5]];
  assert.equal(latheProfileUsesMeters(legacy, [1, 1, 1]), false);
  const legacyGeometry = partGeometry({ shape: 'lathe', size: [1, 1, 1], profile: legacy });
  const [lx, ly, lz] = extentOf(legacyGeometry);
  near(lx, 1, 0.02);
  near(ly, 1, 0.02);
  near(lz, 1, 0.02);
  near(centerOf(legacyGeometry)[1], 0, 0.02);

  const explicit = partGeometry({
    shape: 'lathe',
    size: [0.3, 0.5, 0.3],
    profile: [[0, 0], [0.132, 0], [0.132, 0.08], [0, 0.08]],
  });
  const [ex, ey, ez] = extentOf(explicit);
  near(ex, 0.3, 0.002);
  near(ey, 0.5, 0.002);
  near(ez, 0.3, 0.002);
});

test('extrude 薄铭牌 XY=[1,1] 时保留真实 XY 坐标与锚点，厚度按 size[2] 居中且倒角不压没面板', () => {
  const nameplate = [[0, 0], [0.52, 0], [0.52, 0.09], [0, 0.09]];
  const plan = extrudeGeometryPlan(nameplate, [1, 1, 0.012], 0.04);
  assert.equal(plan.metricXY, true);
  assert.equal(plan.normalize, false);
  near(plan.bevelThickness, 0.003, 1e-6, '倒角受厚度 25% 限制');
  near(plan.depth + 2 * plan.bevelThickness, 0.012, 1e-6, '总厚度精确等于 size[2]');

  const geometry = partGeometry({ shape: 'extrude', size: [1, 1, 0.012], profile: nameplate });
  const [x, y, z] = extentOf(geometry);
  assert.ok(x >= 0.52 && x < 0.545, `铭牌宽应保持约 0.52m 而非 1m，实际 ${x}`);
  assert.ok(y >= 0.09 && y < 0.105, `铭牌高应保持约 0.09m 而非 1m，实际 ${y}`);
  near(z, 0.012, 0.0005, '铭牌厚度精确为 0.012m');
  near(centerOf(geometry)[2], 0, 0.0005, '厚度在 z=0 居中');
  const min = minOf(geometry);
  assert.ok(min[1]! > -0.01 && min[1]! < 0.002, `底边 y=0 锚点不应被居中到 -0.045，实际 minY=${min[1]}`);

  // 显式非 [1,1] 的 size 继续按包围盒归一化到目标尺寸。
  const explicit = partGeometry({ shape: 'extrude', size: [0.52, 0.09, 0.012], profile: nameplate });
  const [sx, sy, sz] = extentOf(explicit);
  near(sx, 0.52, 0.002);
  near(sy, 0.09, 0.002);
  near(sz, 0.012, 0.0005);
  const legacySquare = partGeometry({ shape: 'extrude', size: [2, 1, 3] });
  const [qx, qy, qz] = extentOf(legacySquare);
  near(qx, 2, 0.002);
  near(qy, 1, 0.002);
  near(qz, 3, 0.002);
});
