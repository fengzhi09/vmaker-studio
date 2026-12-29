import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { buildDensityBrush } from './density-brush.js';

const near = (a: number, b: number, eps = 1e-3) => assert.ok(Math.abs(a - b) <= eps, a + ' vs ' + b);
const STD_SIZE: [number, number, number] = [0.016, 0.08, 0.016];

type Tri = [number, number, number, number, number, number, number, number, number];

function trianglesOf(geo: THREE.BufferGeometry): Tri[] {
  const pos = geo.getAttribute('position');
  const index = geo.getIndex();
  if (!index) throw new Error('index missing');
  const tris: Tri[] = [];
  for (let t = 0; t < index.count; t += 3) {
    const a = index.getX(t), b = index.getX(t + 1), c = index.getX(t + 2);
    tris.push([
      pos.getX(a), pos.getY(a), pos.getZ(a),
      pos.getX(b), pos.getY(b), pos.getZ(b),
      pos.getX(c), pos.getY(c), pos.getZ(c),
    ]);
  }
  return tris;
}

function unit(v: [number, number, number]): [number, number, number] {
  const l = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / l, v[1] / l, v[2] / l];
}

function cross(a: [number, number, number], b: [number, number, number]): [number, number, number] {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function dot(a: [number, number, number], b: [number, number, number]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

test('density brush standard box: envelope, root plane, center strand, splay, accurate metadata', () => {
  const [sx, sy, sz] = STD_SIZE;
  const minSegments = 26;
  const geo = buildDensityBrush(STD_SIZE, 2000, minSegments);
  assert.ok(geo, 'geometry built for standard box');
  const meta = (geo.userData as any).bristleTuft;
  assert.equal(meta.schema, 'vmaker.bristleTuft.v1');
  assert.deepEqual(meta.envelope, [sx, sy, sz]);
  near(meta.rootLocalY, -sy / 2, 5e-4);
  assert.equal(meta.strandCount, 19);
  assert.ok(meta.strandCount > 7);
  assert.ok(meta.strandRadius > 0 && meta.strandRadius <= 0.17 * Math.min(sx, sz) / 2 + 1e-12);
  assert.equal(meta.density.triangleCount, 2000);
  assert.equal(meta.density.ringCount, 2);
  assert.equal(meta.density.ringStrandCounts.reduce((a: number, b: number) => a + b, 0), meta.strandCount - 1);
  assert.ok(meta.density.segmentMin >= minSegments);
  assert.ok(meta.density.segmentMax >= meta.density.segmentMin);

  const pos = geo.getAttribute('position');
  const index = geo.getIndex()!;
  assert.equal(index.count / 3, 2000);
  geo.computeBoundingBox();
  const box = geo.boundingBox!;
  assert.ok(box.min.x >= -sx / 2 - 1e-5 && box.max.x <= sx / 2 + 1e-5, 'X stays in nominal envelope');
  assert.ok(box.min.z >= -sz / 2 - 1e-5 && box.max.z <= sz / 2 + 1e-5, 'Z stays in nominal envelope');
  assert.ok(box.min.y >= -sy / 2 - 1e-5 && box.max.y <= sy / 2 + 1e-5, 'Y thickness stays within original size');
  assert.ok(box.max.y - box.min.y > sy * 0.98, 'keeps original bristle axial length');

  const height = box.max.y - box.min.y;
  let rootMaxR = 0;
  let tipMaxR = 0;
  let centerRoot = false;
  let centerTip = false;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const r = Math.hypot(x, z);
    if (y <= box.min.y + 0.12 * height) {
      rootMaxR = Math.max(rootMaxR, r);
      if (r < 1e-6) centerRoot = true;
    }
    if (y >= box.max.y - 0.12 * height) {
      tipMaxR = Math.max(tipMaxR, r);
      if (r < 1e-6) centerTip = true;
    }
  }
  assert.ok(centerRoot && centerTip, 'center strand kept on local axis');
  assert.ok(tipMaxR > rootMaxR * 1.4, 'tips splay wider than gathered roots');
  assert.ok(rootMaxR < Math.min(sx, sz) * 0.3, 'root cluster stays near hub');
  assert.ok(tipMaxR <= Math.min(sx, sz) / 2 + 1e-5, 'tip splay stays inside envelope');

  const tris = trianglesOf(geo);
  const keys = new Set<string>();
  for (const t of tris) {
    const pts = [[t[0], t[1], t[2]], [t[3], t[4], t[5]], [t[6], t[7], t[8]]]
      .map((p) => p.map((v) => Math.round(v * 1e6)).join(','))
      .sort()
      .join('|');
    assert.ok(!keys.has(pts), 'no duplicated overlapping face');
    keys.add(pts);
  }
  assert.equal(keys.size, 2000);
});

test('density brush returns undefined for non-finite, malformed and infeasible budgets', () => {
  const badSizeCases: Array<readonly number[]> = [
    [Number.NaN, 0.08, 0.016],
    [0.016, Number.POSITIVE_INFINITY, 0.016],
    [0.016, 0.08, Number.NEGATIVE_INFINITY],
    [0.016, 0, 0.016],
    [0.016, 0.08, -0.016],
    [0.016, 0.08],
  ];
  for (const size of badSizeCases) {
    assert.equal(buildDensityBrush(size, 2000, 26), undefined, 'invalid size ' + JSON.stringify(size));
  }
  for (const target of [Number.NaN, Number.POSITIVE_INFINITY, 0, -100]) {
    assert.equal(buildDensityBrush(STD_SIZE, target, 26), undefined, 'invalid target ' + target);
  }
  for (const segs of [Number.NaN, Number.POSITIVE_INFINITY, 0, -26]) {
    assert.equal(buildDensityBrush(STD_SIZE, 2000, segs), undefined, 'invalid minSegments ' + segs);
  }
  assert.equal(buildDensityBrush(STD_SIZE, 100, 26), undefined, 'below 7-strand hard floor is rejected');
  assert.equal(buildDensityBrush(STD_SIZE, 800, 30), undefined, 'floor above requested budget is admitted by undefined');
  assert.equal(buildDensityBrush(STD_SIZE, 1_000_000, 26), undefined, 'strict memory cap rejects huge budget');
});

test('density brush face budgets: count tracks target, hard floor holds, strands grow with budget', () => {
  const minSegments = 26;
  let previousStrands = 0;
  for (const target of [800, 2000, 5000, 10000]) {
    const geo = buildDensityBrush(STD_SIZE, target, minSegments);
    assert.ok(geo, 'built for target ' + target);
    const meta = (geo.userData as any).bristleTuft;
    const index = geo.getIndex()!;
    const faces = index.count / 3;
    assert.ok(Math.abs(faces - target) / target <= 0.03, `faces ${faces} within 3% of ${target}`);
    assert.equal(meta.density.triangleCount, faces);
    assert.ok(faces >= 7 * 4 * minSegments, 'hard sampling floor respected');
    assert.ok(meta.density.segmentMin >= minSegments, 'every strand keeps minSegments floor');
    assert.ok(meta.density.segmentMax - meta.density.segmentMin <= 1, 'per-strand segments balanced');
    assert.equal(meta.strandCount, 1 + meta.density.ringStrandCounts.reduce((a: number, b: number) => a + b, 0));
    assert.ok(meta.strandCount > previousStrands, 'more budget yields more real strands');
    previousStrands = meta.strandCount;
    const pos = geo.getAttribute('position');
    assert.ok(pos.count < 13000, 'strict vertex memory budget');
    const uv = geo.getAttribute('uv');
    for (let i = 0; i < pos.count; i++) {
      assert.ok(Number.isFinite(pos.getX(i)) && Number.isFinite(pos.getY(i)) && Number.isFinite(pos.getZ(i)));
      assert.ok(Number.isFinite(uv.getX(i)) && Number.isFinite(uv.getY(i)));
    }
  }
  const baseline = buildDensityBrush(STD_SIZE, 800, minSegments)!;
  assert.equal((baseline.userData as any).bristleTuft.strandCount, 7, 'minimum budget keeps 7-strand baseline');
  const higherFloor = buildDensityBrush(STD_SIZE, 10000, 30)!;
  const higherMeta = (higherFloor.userData as any).bristleTuft;
  assert.ok(higherMeta.density.segmentMin >= 30);
  assert.ok(Math.abs(higherMeta.density.triangleCount - 10000) / 10000 <= 0.03);
  const wide = buildDensityBrush([0.03, 0.1, 0.012], 2000, 26)!;
  wide.computeBoundingBox();
  const wideBox = wide.boundingBox!;
  assert.ok(wideBox.min.x >= -0.015 - 1e-5 && wideBox.max.x <= 0.015 + 1e-5);
  assert.ok(wideBox.min.z >= -0.006 - 1e-5 && wideBox.max.z <= 0.006 + 1e-5);
  assert.ok(wideBox.min.y >= -0.05 - 1e-5 && wideBox.max.y <= 0.05 + 1e-5);
});

test('density brush normals and UVs: unit normals, outward winding, orthogonal to surface tangents', () => {
  const minSegments = 26;
  const geo = buildDensityBrush(STD_SIZE, 2000, minSegments)!;
  const pos = geo.getAttribute('position');
  const nor = geo.getAttribute('normal');
  const uv = geo.getAttribute('uv');
  assert.ok(pos && nor && uv);
  assert.equal(pos.count, nor.count);
  assert.equal(pos.count, uv.count);
  for (let i = 0; i < pos.count; i++) {
    const n: [number, number, number] = [nor.getX(i), nor.getY(i), nor.getZ(i)];
    assert.ok(Number.isFinite(n[0]) && Number.isFinite(n[1]) && Number.isFinite(n[2]));
    near(Math.hypot(n[0], n[1], n[2]), 1, 1e-4);
    assert.ok(uv.getX(i) >= -1e-6 && uv.getX(i) <= 1 + 1e-6);
    assert.ok(uv.getY(i) >= -1e-6 && uv.getY(i) <= 1 + 1e-6);
  }
  const index = geo.getIndex()!;
  const edgeDotLimit = Math.sin(Math.PI / minSegments) + 0.03;
  for (let t = 0; t < index.count; t += 3) {
    const ia = index.getX(t), ib = index.getX(t + 1), ic = index.getX(t + 2);
    const a: [number, number, number] = [pos.getX(ia), pos.getY(ia), pos.getZ(ia)];
    const b: [number, number, number] = [pos.getX(ib), pos.getY(ib), pos.getZ(ib)];
    const c: [number, number, number] = [pos.getX(ic), pos.getY(ic), pos.getZ(ic)];
    const ab: [number, number, number] = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const ac: [number, number, number] = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const bc: [number, number, number] = [c[0] - b[0], c[1] - b[1], c[2] - b[2]];
    const fnRaw = cross(ab, ac);
    const area2 = Math.hypot(fnRaw[0], fnRaw[1], fnRaw[2]);
    assert.ok(area2 > 1e-12, 'non-degenerate triangle');
    const fn = unit(fnRaw);
    const abU = unit(ab), acU = unit(ac), bcU = unit(bc);
    for (const vi of [ia, ib, ic]) {
      const vn: [number, number, number] = [nor.getX(vi), nor.getY(vi), nor.getZ(vi)];
      assert.ok(dot(vn, fn) > 0.99, 'vertex normal matches outward face normal');
      assert.ok(Math.abs(dot(vn, abU)) <= edgeDotLimit, 'normal orthogonal to chord/edge within segment tolerance');
      assert.ok(Math.abs(dot(vn, acU)) <= edgeDotLimit);
      assert.ok(Math.abs(dot(vn, bcU)) <= edgeDotLimit);
    }
  }
});
