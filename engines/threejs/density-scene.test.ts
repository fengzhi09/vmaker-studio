import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { buildGeometry, buildSceneRoot } from './scene-builder.js';

// Minimal headless canvas stub: ultra default material builds procedural micro-grain textures.
const noop = () => {};
const fakeCtx = new Proxy({} as Record<string, unknown>, {
  get: (_t, prop) => {
    if (prop === 'createImageData') {
      return (w: number, h: number) => ({ data: new Uint8ClampedArray(Math.max(4, w * h * 4)), width: w, height: h });
    }
    if (prop === 'getImageData') {
      return () => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 });
    }
    return noop;
  },
  set: () => true,
});
(globalThis as unknown as { document?: unknown }).document = {
  createElement: () => ({ width: 1, height: 1, style: {}, getContext: () => fakeCtx }),
};

const SUBJECT = 20_000;

function trianglesOf(geo: THREE.BufferGeometry): number {
  const index = geo.getIndex();
  if (index) return Math.floor(index.count / 3);
  const pos = geo.getAttribute('position');
  return Math.floor((pos ? pos.count : 0) / 3);
}

type Hint = { subjectPixels: number; pixels: number; complexity: number; region: 'upper' | 'base' | 'brush' | 'wheel' };

function makeParts(withHints: boolean): Array<Record<string, unknown> & { densityHint?: Hint }> {
  const hint = (pixels: number, complexity: number, region: Hint['region']): { densityHint?: Hint } => (
    withHints ? { densityHint: { subjectPixels: SUBJECT, pixels, complexity, region } } : {}
  );
  return [
    {
      name: 'UpperShell', shape: 'extrude' as const, size: [0.6, 0.2, 0.3] as [number, number, number],
      profile: [[0, 0], [0.8, 0], [0.8, 0.2], [0, 0.2]] as Array<[number, number]>,
      position: [0, 0.5, 0] as [number, number, number],
      ...hint(6000, 0.8, 'upper'),
    },
    {
      name: 'BaseShell', shape: 'extrude' as const, size: [0.8, 0.1, 0.8] as [number, number, number],
      profile: [[0, 0], [1, 0], [1, 0.5], [0, 0.5]] as Array<[number, number]>,
      position: [0, 0.1, 0] as [number, number, number],
      ...hint(2000, 0.5, 'base'),
    },
    {
      name: 'BristleTuft', shape: 'cylinder' as const, role: 'rotor' as const,
      size: [0.1, 0.5, 0.1] as [number, number, number],
      position: [0, 0.3, 0] as [number, number, number],
      polarCount: 8, polarRadius: 0.2, polarTilt: 90,
      ...hint(4000, 0.8, 'brush'),
    },
    {
      name: 'Wheel', shape: 'cylinder' as const,
      size: [0.2, 0.06, 0.2] as [number, number, number],
      position: [0, 0.03, 0] as [number, number, number],
      ...hint(8000, 0.5, 'wheel'),
    },
  ];
}

function collectMeshTriangles(root: THREE.Object3D): number {
  let total = 0;
  root.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) {
      const mesh = obj as THREE.Mesh;
      total += trianglesOf(mesh.geometry as THREE.BufferGeometry);
    }
  });
  return total;
}

test('ultra + valid densityHint: shell/brush 重生成，固定件保持，faceDensity 汇总实际值', async () => {
  const parts = makeParts(true);
  const baselineWheel = trianglesOf(buildGeometry(parts[3]! as never, 'ultra'));
  const baselineUpper = trianglesOf(buildGeometry(parts[0]! as never, 'ultra'));
  const baselineBrush = trianglesOf(buildGeometry(parts[2]! as never, 'ultra'));
  const root = await buildSceneRoot({
    name: 'DensityTest', detail: 'ultra', spec: { parts: parts as never },
  });
  const summary = (root.userData as { faceDensity?: Record<string, unknown> }).faceDensity;
  assert.equal(!!summary, true);
  assert.equal(summary!.version, 1);
  assert.equal(summary!.subjectPixels, SUBJECT);
  assert.equal(summary!.target, 2);
  assert.equal(summary!.localMax, 10);
  const total = summary!.triangles as number;
  assert.equal(total, collectMeshTriangles(root));
  const regions = summary!.regions as Array<{ region: string; pixels: number; triangles: number }>;
  assert.equal(regions.find((r) => r.region === 'upper')!.pixels, 6000);
  assert.equal(regions.find((r) => r.region === 'brush')!.pixels, 4000);
  assert.equal(regions.find((r) => r.region === 'wheel')!.triangles, baselineWheel);
  assert.ok((regions.find((r) => r.region === 'upper')!.triangles) > baselineUpper * 8, 'upper shell should be densified');
  assert.ok((regions.find((r) => r.region === 'brush')!.triangles) > baselineBrush * 8, 'brush should be densified');
  const meshes = new Map<string, THREE.Mesh>();
  root.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) meshes.set(obj.name, obj as THREE.Mesh);
  });
  const upper = meshes.get('UpperShell')!;
  assert.equal(!!upper.geometry.userData.densitySurface, true);
  assert.ok(trianglesOf(upper.geometry) > baselineUpper);
  assert.equal(trianglesOf(meshes.get('Wheel')!.geometry), baselineWheel);
  const brushGeo = meshes.get('BristleTuft_1')!.geometry;
  const tuftMeta = brushGeo.userData.bristleTuft as { density?: { targetFaces: number; triangleCount: number } } | undefined;
  assert.equal(!!tuftMeta?.density, true);
  assert.ok(trianglesOf(brushGeo) > baselineBrush);
  assert.equal(trianglesOf(brushGeo), tuftMeta!.density!.triangleCount);

  // 新生成几何未复测弦高/转角：审计必须 not_met、checks 为空且明确未验证，不得沿用旧 pass。
  const upperAudit = (upper.userData as { masterAudit?: Record<string, unknown> }).masterAudit!;
  assert.equal(upperAudit.verdict, 'not_met');
  assert.deepEqual(upperAudit.checks, {});
  assert.ok((upperAudit.failures as string[]).some((f) => f.includes('未复测')));
  assert.ok((upperAudit.unverified as Array<{ item: string; reason: string }>)
    .some((u) => u.item === 'density-regenerated-chord-angle' && u.reason.includes('未重新测量')));
  assert.ok((upperAudit.evidence as string[]).some((e) => e.includes('density-shell 实际') && e.includes('上壳环数')));
  const brushAudit = (brushGeo.userData as { masterAudit?: Record<string, unknown> }).masterAudit!;
  assert.equal(brushAudit.verdict, 'not_met');
  assert.deepEqual(brushAudit.checks, {});
  assert.ok((brushAudit.evidence as string[]).some((e) => e.includes('每束刷丝股数') && e.includes('径向分段')));
});

test('ultra + invalid densityHint 或旧无 hint 不改变原行为', async () => {
  const badParts = makeParts(true).map((p, i) => i === 0
    ? { ...p, densityHint: { ...p.densityHint!, pixels: 5999 } }
    : p);
  const badRoot = await buildSceneRoot({ detail: 'ultra', spec: { parts: badParts as never } });
  assert.equal((badRoot.userData as { faceDensity?: unknown }).faceDensity, undefined);

  const oldParts = makeParts(false);
  const baselineUpper = trianglesOf(buildGeometry(oldParts[0]! as never, 'ultra'));
  const oldRoot = await buildSceneRoot({ detail: 'ultra', spec: { parts: oldParts as never } });
  assert.equal((oldRoot.userData as { faceDensity?: unknown }).faceDensity, undefined);
  let upperMesh: THREE.Mesh | undefined;
  oldRoot.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh && obj.name === 'UpperShell') upperMesh = obj as THREE.Mesh;
  });
  assert.equal(trianglesOf(upperMesh!.geometry), baselineUpper);
  assert.equal(!!upperMesh!.geometry.userData.densitySurface, false);

  const highParts = makeParts(true);
  const highRoot = await buildSceneRoot({ detail: 'high', spec: { parts: highParts as never } });
  assert.equal((highRoot.userData as { faceDensity?: unknown }).faceDensity, undefined);
});

function makePanelParts(profileValid: boolean): Array<Record<string, unknown> & { densityHint?: Hint }> {
  const base = makeParts(true);
  const panelProfile = profileValid
    ? [[-0.18, -0.07], [0.18, -0.07], [0.15, 0.07], [-0.15, 0.07]] as Array<[number, number]>
    : [[0, 0], [0.1, 0.1]] as Array<[number, number]>;
  const panel = {
    name: 'ArbitraryPlate', shape: 'extrude' as const, color: '#336699',
    size: [0.36, 0.14, 0.012] as [number, number, number],
    profile: panelProfile, bevel: 0.002,
    position: [0, 0.5, 0] as [number, number, number],
    densityHint: { subjectPixels: SUBJECT, pixels: 3000, complexity: 0.6, region: 'other' as const },
  };
  const shifted = base.map((p) => {
    const h = p.densityHint as Hint;
    const px = h.region === 'wheel' ? 5000 : h.region === 'brush' ? 4000 : h.region === 'base' ? 3000 : 5000;
    return { ...p, densityHint: { ...h, pixels: px } };
  });
  return [...shifted, panel];
}

const PANEL_PROFILE = {
  version: 1, styleLabel: '工业版', materialLabel: '金属烤漆', formLabel: '圆角',
  roughness: 0.35, metalness: 0.62, clearcoat: 0.8,
  materialFactor: 1.6, formFactor: 1.1, styleFactor: 1,
  ratios: { low: 0.5, medium: 1, high: 4, ultra: 8 },
  detail: 'high', prompt: '工业版金属烤漆圆角产品：结构克制；细腻烤漆；圆角过渡',
};
const PANEL_DESIGN = {
  style: 'industrial', shell: 'paint', form: 'rounded', gloss: 'glossy', color: 'split', profile: PANEL_PROFILE,
};

test('新路径 other 区域可信 profile 的 extrude 薄板随外壳重采样并校核厚度包络与颜色', async () => {
  const parts = makePanelParts(true);
  const baselinePanelGeo = buildGeometry(parts[4]! as never, 'high');
  baselinePanelGeo.computeBoundingBox();
  const baseBox = baselinePanelGeo.boundingBox!;
  const baselineTriangles = trianglesOf(baselinePanelGeo);
  const root = await buildSceneRoot({
    name: 'PanelDesignTest', detail: 'high', spec: { parts: parts as never, densityDesign: PANEL_DESIGN as never },
  });
  const meshes = new Map<string, THREE.Mesh>();
  root.traverse((obj) => { if ((obj as THREE.Mesh).isMesh) meshes.set(obj.name, obj as THREE.Mesh); });
  const panel = meshes.get('ArbitraryPlate')!;
  assert.equal(!!panel.geometry.userData.densitySurface, true, '可信薄板应按第三类零件重采样');
  const surface = panel.geometry.userData.densitySurface as { region?: string; thicknessM?: number; actualFaces?: number };
  assert.ok(surface.region === 'base' || surface.region === 'upper', '薄板使用 base/upper 曲面模式而非机壳 region');
  assert.ok(trianglesOf(panel.geometry) > baselineTriangles, '薄板应细化');
  assert.ok((surface.actualFaces ?? 0) <= 500000);
  panel.geometry.computeBoundingBox();
  const nb = panel.geometry.boundingBox!;
  const extent = baseBox.max.clone().sub(baseBox.min);
  assert.ok(Math.abs((nb.max.z - nb.min.z) - extent.z) <= Math.max(1e-4, 0.02 * extent.z), '厚度保持');
  assert.ok(Math.abs((nb.max.x - nb.min.x) - extent.x) <= Math.max(1e-3, 0.03 * extent.x), 'X 包络保持');
  assert.ok(Math.abs((nb.max.y - nb.min.y) - extent.y) <= Math.max(1e-3, 0.03 * extent.y), 'Y 包络保持');
  assert.ok(Math.abs((nb.min.x + nb.max.x) / 2 - (baseBox.min.x + baseBox.max.x) / 2) <= 1e-3);
  assert.ok(Math.abs((nb.min.y + nb.max.y) / 2 - (baseBox.min.y + baseBox.max.y) / 2) <= 1e-3);
  const mat = panel.material as THREE.MeshPhysicalMaterial;
  assert.equal(mat.color.getHex(), new THREE.Color('#336699').getHex(), '不改变薄板颜色');
  const summary = (root.userData as { faceDensity?: Record<string, unknown> }).faceDensity;
  assert.equal(!!summary, true);
  const regions = summary!.regions as Array<{ region: string; triangles: number }>;
  assert.equal(regions.find((r) => r.region === 'other')!.triangles, trianglesOf(panel.geometry));
});

test('新路径 other 区域无有效 profile 的 extrude 保持固定并兼容旧模型', async () => {
  const parts = makePanelParts(false);
  const baselinePanelGeo = buildGeometry(parts[4]! as never, 'high');
  const baselineTriangles = trianglesOf(baselinePanelGeo);
  const root = await buildSceneRoot({
    name: 'PanelNoProfile', detail: 'high', spec: { parts: parts as never, densityDesign: PANEL_DESIGN as never },
  });
  const meshes = new Map<string, THREE.Mesh>();
  root.traverse((obj) => { if ((obj as THREE.Mesh).isMesh) meshes.set(obj.name, obj as THREE.Mesh); });
  const panel = meshes.get('ArbitraryPlate')!;
  assert.equal(!!panel.geometry.userData.densitySurface, false);
  assert.equal(trianglesOf(panel.geometry), baselineTriangles);
  assert.equal(!!(root.userData as { faceDensity?: unknown }).faceDensity, true);
});

test('设计 profile + 有效 hints：低档也走新路径，PBR/动态目标/densityGuide 生效', async () => {
  const parts = makeParts(true).map((p) => ({
    ...p,
    densityHint: { ...(p.densityHint as Hint), colorDetail: 0.5 },
  }));
  const profile = {
    version: 1, styleLabel: '工业版', materialLabel: '金属烤漆', formLabel: '圆角',
    roughness: 0.35, metalness: 0.62, clearcoat: 0.8,
    materialFactor: 1.6, formFactor: 1.1, styleFactor: 1,
    ratios: { low: 0.5, medium: 1, high: 4, ultra: 8 },
    detail: 'high', prompt: '工业版金属烤漆圆角产品：结构克制；细腻烤漆；圆角过渡',
  };
  const design = {
    style: 'industrial', shell: 'paint', form: 'rounded', gloss: 'glossy', color: 'split', profile,
  };
  const root = await buildSceneRoot({
    name: 'DesignTest', detail: 'high', spec: { parts: parts as never, densityDesign: design as never },
  });
  const summary = (root.userData as { faceDensity?: Record<string, unknown> }).faceDensity;
  assert.equal(!!summary, true);
  assert.equal(summary!.target, 4);
  assert.equal((root.userData as { densityGuide?: { version: number; items: unknown[] } }).densityGuide?.version, 1);
  const guide = (root.userData as { densityGuide: { version: 1; design: unknown; items: Array<{ name: string; pixels: number; triangles: number; input: { sizeM: number[]; colorDetail: number } }> } }).densityGuide;
  assert.equal(guide.items.length, 4);
  assert.equal(guide.items[0]!.input.colorDetail, 0.5);
  for (const item of guide.items) {
    assert.equal(item.input.sizeM.length, 3);
    assert.ok(item.input.sizeM.every((v) => Number.isFinite(v) && v > 0));
    assert.ok(item.triangles >= 0);
  }
  const meshes = new Map<string, THREE.Mesh>();
  root.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) meshes.set(obj.name, obj as THREE.Mesh);
  });
  const upperMat = meshes.get('UpperShell')!.material as THREE.MeshPhysicalMaterial;
  assert.ok(Math.abs(upperMat.roughness - 0.16) < 1e-6, 'glossy 覆盖粗糙度');
  assert.ok(Math.abs(upperMat.metalness - 0.62) < 1e-6);
  assert.ok(Math.abs(upperMat.clearcoat - 0.8) < 1e-6);
  assert.notEqual(upperMat.color.getHex(), 0xffffff, '保留部件底色');
  const baseMat = meshes.get('BaseShell')!.material as THREE.MeshPhysicalMaterial;
  assert.ok(Math.abs(baseMat.roughness - 0.16) < 1e-6);
  assert.ok(trianglesOf(meshes.get('UpperShell')!.geometry) > trianglesOf(buildGeometry(parts[0]! as never, 'high')), '新路径重生成外壳');
  const brushGeo = meshes.get('BristleTuft_1')!.geometry;
  const tuftMeta = brushGeo.userData.bristleTuft as { density?: { requestedMinSegments: number; segmentMin: number } } | undefined;
  assert.equal(tuftMeta?.density?.requestedMinSegments, 5);
  assert.ok((tuftMeta?.density?.segmentMin ?? 0) >= 5);
});
