import assert from 'node:assert/strict';
import { test } from 'node:test';

// 仓库没有引入 three 类型包，渲染模块是未声明类型的 JS；这里用显式接口约束测试实际调用的能力。
type Vec3 = [number, number, number];
type PartShape = 'box' | 'sphere' | 'cylinder' | 'cone' | 'torus' | 'rounded_box' | 'lathe' | 'extrude' | 'tube';

interface Vector3Like {
  toArray(): number[];
}

interface Box3Like {
  copy(box: Box3Like): Box3Like;
  getSize(target: Vector3Like): Vector3Like;
}

interface Part {
  name: string;
  color: string;
  shape: PartShape;
  size?: Vec3;
  bevel?: number;
  position?: number[];
  rotation?: number[];
  emissive?: string;
  emissiveIntensity?: number;
  material?: 'metal' | 'glass';
  polarCount?: number;
  polarRadius?: number;
  polarTilt?: number;
  profile?: [number, number][];
  path?: Vec3[];
  tubeRadius?: number;
}

interface GeometryLike {
  type: string;
  attributes: { position: { count: number } };
  boundingBox: Box3Like | null;
  computeBoundingBox(): void;
}

interface MaterialLike {
  transparent: boolean;
  metalness: number;
  emissiveIntensity: number;
  emissive: { getHexString(): string };
}

interface Object3DLike {
  geometry: GeometryLike;
  material: MaterialLike;
  position: { x: number; y: number; z: number; toArray(): number[] };
  rotation: { x: number; y: number; z: number };
  children: Object3DLike[];
}

interface RendererModule {
  partGeometry(part: Part): GeometryLike;
  partObject(part: Part): Object3DLike;
}

async function loadWithoutTypes<T>(specifier: string): Promise<T> {
  return import(specifier) as Promise<T>;
}

// 渲染模块在顶层挂 window 调试入口；Node 测试只验证几何与部件构造，不启动 WebGL。
;(globalThis as unknown as { window: Record<string, unknown> }).window ??= {};
const { Box3, Vector3 } = await loadWithoutTypes<{
  Box3: new () => Box3Like;
  Vector3: new () => Vector3Like;
}>('three');
const { partGeometry, partObject } = await loadWithoutTypes<RendererModule>('../model-renderer.js');

const base = { name: '部件', color: '#88aacc', position: [0, 0, 0], rotation: [0, 0, 0] as [number, number, number] };
const size = [2, 1, 3] as [number, number, number];

function extent(geometry: ReturnType<typeof partGeometry>) {
  geometry.computeBoundingBox();
  return new Box3().copy(geometry.boundingBox!).getSize(new Vector3()).toArray();
}

test('前端预览支持全部九种部件形状与参数，旧五种几何尺寸保持一致', () => {
  for (const shape of ['box', 'sphere', 'cylinder', 'cone', 'torus', 'rounded_box'] as const) {
    const geometry = partGeometry({ ...base, shape, size, bevel: .1 });
    const [x, y, z] = extent(geometry);
    assert.ok(Math.abs(x - size[0]) < 1e-3 && Math.abs(y - size[1]) < 1e-3 && Math.abs(z - size[2]) < 1e-3, shape);
  }
  const box = partGeometry({ ...base, shape: 'box', size });
  const rounded = partGeometry({ ...base, shape: 'rounded_box', size, bevel: .2 });
  assert.ok(rounded.attributes.position.count > box.attributes.position.count, '倒角增加顶点');
  assert.deepEqual(extent(rounded).map(v => Math.round(v * 100) / 100), size);

  const lathe = partGeometry({ ...base, shape: 'lathe', size, profile: [[0, 0], [1, 0], [1, 2], [0, 2]] });
  assert.deepEqual(extent(lathe).map(v => Math.round(v * 100) / 100), size);
  const extrude = partGeometry({ ...base, shape: 'extrude', size, profile: [[-.5, -.5], [.5, -.5], [.5, .5], [-.5, .5]], bevel: .05 });
  assert.deepEqual(extent(extrude).map(v => Math.round(v * 100) / 100), size);
  const tube = partGeometry({ ...base, shape: 'tube', size, path: [[0, -1, 0], [1, 0, 0], [0, 1, 0]], tubeRadius: .2 });
  assert.ok(extent(tube)[1] > 2, '管线沿路径延伸');
});

test('部件保留位置、旋转、自发光、材质预设和极坐标阵列，异常形状安全降级', () => {
  const part = {
    ...base, shape: 'rounded_box' as const, size: [1, 1, 1] as [number, number, number], bevel: .1,
    position: [1, 2, 3] as [number, number, number], rotation: [10, 20, 30] as [number, number, number],
    emissive: '#ff0000', emissiveIntensity: 2, material: 'metal' as const,
  };
  const object = partObject(part);
  assert.deepEqual(object.position.toArray(), [1, 2, 3]);
  assert.ok(Math.abs(object.rotation.y - (20 * Math.PI) / 180) < 1e-6);
  assert.equal(object.material.emissive.getHexString(), 'ff0000');
  assert.equal(object.material.emissiveIntensity, 2);
  assert.equal(object.material.metalness, .92);

  const array = partObject({ ...part, polarCount: 8, polarRadius: .5, polarTilt: 15 });
  assert.equal(array.children.length, 8);
  assert.ok(Math.abs(array.children[0].position.z - .5) < 1e-6);
  const glass = partObject({ ...base, shape: 'box', size, material: 'glass' });
  assert.equal(glass.material.transparent, true);

  const fallback = partObject({ ...base, shape: 'unknown_shape' as never, size });
  assert.equal(fallback.geometry.type, 'BoxGeometry');
  assert.deepEqual(extent(fallback.geometry).map(v => Math.round(v)), size);
  const broken = partObject({ ...base, shape: 'extrude', size, profile: [[0, 0], [0, 0]] as never });
  assert.ok(extent(broken.geometry).every(v => v > 0), '退化轮廓退回默认方形挤出而不是抛错');
  const brokenTube = partObject({ ...base, shape: 'tube', size, path: [[0, 0, 0]] as never });
  assert.ok(extent(brokenTube.geometry)[1] > 0);
  const brokenLathe = partObject({ ...base, shape: 'lathe', size, profile: 'bad' as never });
  assert.ok(extent(brokenLathe.geometry).every(v => Number.isFinite(v) && v > 0));
});
