import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { buildDensityShell } from './density-shell.js';

type SyntheticPart = {
  size: number[];
  bevel?: number;
  profile: number[][];
};

// Built-in synthetic contours only: no external spec/asset reads.
// Concave top notch with straight walls, rounded bottom corners.
const SYNTHETIC: SyntheticPart = {
  size: [1, 1, 0.12],
  profile: [
    [0.20, 0.12], [0.10, 0.12], [0.10, 0.18], [-0.10, 0.18], [-0.10, 0.12], [-0.20, 0.12],
    [-0.20, -0.10], [-0.16, -0.14], [-0.16, -0.26], [0.16, -0.26], [0.16, -0.14], [0.20, -0.10],
  ],
  bevel: 0.005,
};

// Curved-outline base with top and bottom concave slots.
const CURVED_BASE: SyntheticPart = {
  size: [1, 1, 0.10],
  profile: [
    [0.22, 0.00], [0.21, 0.07], [0.17, 0.12], [0.11, 0.15],
    [0.05, 0.15], [0.05, 0.07], [-0.05, 0.07], [-0.05, 0.15],
    [-0.11, 0.15], [-0.17, 0.12], [-0.21, 0.07], [-0.22, 0.00],
    [-0.22, -0.08], [-0.14, -0.12],
    [-0.09, -0.12], [-0.09, -0.20], [0.09, -0.20], [0.09, -0.12],
    [0.14, -0.12], [0.22, -0.08],
  ],
  bevel: 0.004,
};

type MeshStats = {
  positions: Float32Array;
  indices: number[];
  triangleCount: number;
  minArea: number;
  maxArea: number;
  signedVolume: number;
  duplicateTriangles: number;
};

function analyze(geo: THREE.BufferGeometry): MeshStats {
  const posAttr = geo.getAttribute('position') as THREE.BufferAttribute;
  const normAttr = geo.getAttribute('normal') as THREE.BufferAttribute;
  const uvAttr = geo.getAttribute('uv') as THREE.BufferAttribute;
  assert.ok(posAttr, 'position attribute');
  assert.ok(normAttr, 'normal attribute');
  assert.ok(uvAttr, 'uv attribute');
  assert.equal(posAttr.count, normAttr.count);
  assert.equal(posAttr.count, uvAttr.count);
  const index = geo.getIndex();
  assert.ok(index, 'indexed geometry required');
  const indices = Array.from(index.array as ArrayLike<number>);
  assert.equal(indices.length % 3, 0);

  const positions = posAttr.array as Float32Array;
  for (let i = 0; i < positions.length; i++) assert.ok(Number.isFinite(positions[i]!), 'finite position');
  for (let i = 0; i < normAttr.count; i++) {
    const nx = normAttr.getX(i);
    const ny = normAttr.getY(i);
    const nz = normAttr.getZ(i);
    const len = Math.hypot(nx, ny, nz);
    assert.ok(Number.isFinite(len) && Math.abs(len - 1) <= 1e-3, 'unit normal ' + len);
  }
  for (let i = 0; i < uvAttr.count; i++) {
    assert.ok(Number.isFinite(uvAttr.getX(i)) && Number.isFinite(uvAttr.getY(i)), 'finite uv');
  }

  const maxIndex = posAttr.count - 1;
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  const cross = new THREE.Vector3();
  let minArea = Infinity;
  let maxArea = 0;
  let signedVolume = 0;
  const triKeys = new Set<string>();
  let duplicateTriangles = 0;
  for (let t = 0; t < indices.length; t += 3) {
    const ia = indices[t]!, ib = indices[t + 1]!, ic = indices[t + 2]!;
    assert.ok(ia >= 0 && ib >= 0 && ic >= 0 && ia <= maxIndex && ib <= maxIndex && ic <= maxIndex, 'index range');
    assert.ok(ia !== ib && ib !== ic && ic !== ia, 'non-collapsed index triangle');
    a.fromArray(positions, ia * 3);
    b.fromArray(positions, ib * 3);
    c.fromArray(positions, ic * 3);
    ab.subVectors(b, a);
    ac.subVectors(c, a);
    cross.crossVectors(ab, ac);
    const area = cross.length() / 2;
    assert.ok(area > 1e-13, 'non-zero triangle area ' + area);
    minArea = Math.min(minArea, area);
    maxArea = Math.max(maxArea, area);
    signedVolume += a.dot(cross) / 6;
    const sorted = [ia, ib, ic].sort((x, y) => x - y).join(',');
    if (triKeys.has(sorted)) duplicateTriangles += 1;
    triKeys.add(sorted);
  }
  return {
    positions,
    indices,
    triangleCount: indices.length / 3,
    minArea,
    maxArea,
    signedVolume,
    duplicateTriangles,
  };
}

function bbox(geo: THREE.BufferGeometry) {
  geo.computeBoundingBox();
  const box = geo.boundingBox!;
  return {
    minX: box.min.x, maxX: box.max.x,
    minY: box.min.y, maxY: box.max.y,
    minZ: box.min.z, maxZ: box.max.z,
  };
}

function profileEnvelope(part: SyntheticPart) {
  const px = part.profile.map((p) => p[0]!);
  const py = part.profile.map((p) => p[1]!);
  return {
    minX: Math.min(...px), maxX: Math.max(...px),
    minY: Math.min(...py), maxY: Math.max(...py),
    thickness: part.size[2]!,
  };
}

function hasVertexNear(geo: THREE.BufferGeometry, x: number, y: number): boolean {
  const posAttr = geo.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < posAttr.count; i++) {
    if (Math.hypot(posAttr.getX(i) - x, posAttr.getY(i) - y) <= 1e-6) return true;
  }
  return false;
}

test('density shell synthetic: face budget, indexed non-zero triangles, outward normals, rounded shoulder', { timeout: 20_000 }, () => {
  const target = 80000;
  const geo = buildDensityShell(SYNTHETIC, target, 'upper');
  assert.ok(geo !== undefined, 'synthetic geometry built');
  if (!geo) return;
  const stats = analyze(geo);
  assert.ok(Math.abs(stats.triangleCount - target) / target <= 0.01, 'face count within 1%');
  assert.equal(stats.duplicateTriangles, 0, 'no duplicate triangles');
  assert.ok(stats.signedVolume > 0, 'outward orientation via positive signed volume');

  const meta = (geo.userData as any).densitySurface;
  assert.ok(meta, 'densitySurface metadata');
  assert.equal(meta.region, 'upper');
  assert.equal(meta.targetFaces, target);
  assert.equal(meta.actualFaces, stats.triangleCount);
  assert.ok(meta.faceError <= 0.01);
  assert.equal(meta.masterProfileAssumed, false);
  assert.ok(meta.shoulderRadiusM > 0.02);
  assert.ok(meta.topScale < 1 && meta.topScale > 0.75);

  const box = bbox(geo);
  assert.ok(box.minX >= -0.20 - 1e-6 && box.maxX <= 0.20 + 1e-6, 'X within profile envelope');
  assert.ok(box.minY >= -0.26 - 1e-6 && box.maxY <= 0.18 + 1e-6, 'Y within profile envelope');
  assert.ok(Math.abs(box.maxZ - 0.06) < 1e-6 && Math.abs(box.minZ + 0.06) < 1e-6, 'Z centered thickness');

  // Concave notch corner stays on the sampled wall ring.
  assert.ok(hasVertexNear(geo, 0.10, 0.12), 'concave notch vertex preserved');
  assert.ok(hasVertexNear(geo, -0.10, 0.12), 'second concave notch vertex preserved');

  // Top plateau is flat and inset compared with the vertical wall ring.
  const posAttr = geo.getAttribute('position') as THREE.BufferAttribute;
  let wallMaxX = 0;
  let topMaxX = 0;
  let topMinZ = Infinity;
  let topMaxZ = -Infinity;
  for (let i = 0; i < posAttr.count; i++) {
    const x = posAttr.getX(i);
    const z = posAttr.getZ(i);
    if (Math.abs(z) < 0.005) wallMaxX = Math.max(wallMaxX, Math.abs(x));
    if (z >= 0.06 - 1e-6) {
      topMaxX = Math.max(topMaxX, Math.abs(x));
      topMinZ = Math.min(topMinZ, z);
      topMaxZ = Math.max(topMaxZ, z);
    }
  }
  assert.ok(topMaxX < wallMaxX * 0.95, 'top shoulder insets inward');
  assert.ok(Math.abs(topMinZ - 0.06) < 1e-6 && Math.abs(topMaxZ - 0.06) < 1e-6, 'flat top plateau');
});

test('density shell synthetic parts: proportions, envelope, outward normals, preserved concave notches and curves', { timeout: 20_000 }, () => {
  const cases: Array<{ name: string; region: 'upper' | 'base'; target: number; part: SyntheticPart; notch: [number, number] }> = [
    { name: 'notched-upper', region: 'upper', target: 60000, part: SYNTHETIC, notch: [0.10, 0.12] },
    { name: 'curved-base', region: 'base', target: 60000, part: CURVED_BASE, notch: [0.05, 0.07] },
  ];
  for (const { name, region, target, part, notch } of cases) {
    const geo = buildDensityShell(part, target, region);
    assert.ok(geo !== undefined, name + ' geometry built');
    if (!geo) continue;
    const stats = analyze(geo);
    assert.ok(Math.abs(stats.triangleCount - target) / target <= 0.01, name + ' face count within 1%');
    assert.equal(stats.duplicateTriangles, 0, name + ' no duplicate triangles');
    assert.ok(stats.signedVolume > 0, name + ' positive signed volume');
    assert.ok(stats.minArea > 1e-12 && stats.maxArea < 1, name + ' sane triangle areas');

    const bounds = profileEnvelope(part);
    const box = bbox(geo);
    assert.ok(box.minX >= bounds.minX - 1e-6 && box.maxX <= bounds.maxX + 1e-6, name + ' X envelope');
    assert.ok(box.minY >= bounds.minY - 1e-6 && box.maxY <= bounds.maxY + 1e-6, name + ' Y envelope');
    assert.ok(Math.abs(box.minZ + bounds.thickness / 2) < 1e-6, name + ' min Z');
    assert.ok(Math.abs(box.maxZ - bounds.thickness / 2) < 1e-6, name + ' max Z');

    const meta = (geo.userData as any).densitySurface;
    assert.equal(meta.region, region);
    assert.equal(meta.masterProfileAssumed, false);
    assert.ok(meta.topScale < 1 && meta.bottomScale < 1);
    assert.ok(meta.profileSegments > 100 && meta.ringCount > 10);

    // Concave notch vertex is not rounded away by the convex fillets.
    assert.ok(hasVertexNear(geo, notch[0], notch[1]), name + ' concave notch preserved');

    // Vertical wall ring keeps original front (local -Y) silhouette for panel seating.
    const posAttr = geo.getAttribute('position') as THREE.BufferAttribute;
    const wallZStart = -bounds.thickness / 2 + meta.bottomRoundingM;
    const wallZEnd = bounds.thickness / 2 - meta.shoulderRadiusM;
    const zMid = wallZStart + (wallZEnd - wallZStart) * 0.5;
    let wallMinY = Infinity;
    for (let i = 0; i < posAttr.count; i++) {
      if (Math.abs(posAttr.getZ(i) - zMid) < meta.meridianStepM * 1.2) {
        wallMinY = Math.min(wallMinY, posAttr.getY(i));
      }
    }
    assert.ok(wallMinY <= bounds.minY + 0.005, name + ' front vertical wall stays near original outline');
    assert.ok(wallMinY >= bounds.minY - 1e-6, name + ' front wall does not exceed envelope');
  }
});

test('density shell: over-500k rejected, small targets have explicit floor, invalid profiles return undefined', { timeout: 20_000 }, () => {
  const over = buildDensityShell(SYNTHETIC, 500001, 'upper');
  assert.ok(over === undefined, 'over 500k rejected');
  const zero = buildDensityShell(SYNTHETIC, 0, 'upper');
  assert.ok(zero === undefined, 'zero target rejected');
  const nan = buildDensityShell(SYNTHETIC, Number.NaN, 'base');
  assert.ok(nan === undefined, 'NaN target rejected');
  const belowFloor = buildDensityShell(SYNTHETIC, 1999, 'upper');
  assert.ok(belowFloor === undefined, 'below explicit min target rejected');
  const twoPoint = buildDensityShell({ size: [1, 1, 0.1], profile: [[0, 0], [1, 0]] }, 50000, 'upper');
  assert.ok(twoPoint === undefined, '2-point profile rejected');
  const noProfile = buildDensityShell({ size: [1, 1, 0.1] }, 50000, 'upper');
  assert.ok(noProfile === undefined, 'missing profile rejected');
  const tiny = buildDensityShell(SYNTHETIC, 1000, 'base');
  assert.ok(tiny === undefined, 'small target rejected');
});

test('density shell: fine target within protection builds and keeps resolution floor', { timeout: 20_000 }, () => {
  const target = 160000;
  const geo = buildDensityShell(SYNTHETIC, target, 'upper');
  assert.ok(geo !== undefined, 'fine target geometry built');
  if (!geo) return;
  const stats = analyze(geo);
  assert.ok(Math.abs(stats.triangleCount - target) / target <= 0.01, 'fine target face count within 1%');
  const meta = (geo.userData as any).densitySurface;
  assert.ok(meta.circumferentialStepM < 0.006, 'circumferential resolution floor');
  assert.ok(meta.meridianStepM < 0.006, 'meridian resolution floor');
});
