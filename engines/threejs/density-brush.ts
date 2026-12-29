import * as THREE from 'three';
import { bristleStrandRadius, type BristleTuftMeta } from './brush-geometry.js';

const MIN_STRANDS = 7;
const MAX_STRANDS = 128;
const MAX_RINGS = 8;
const MAX_TARGET_FACES = 12000;
const MAX_STRAND_SEGMENTS = 512;
const ROOT_FRACTION = 0.28;
const TIP_FRACTION = 0.66;
const TIP_RADIUS_SCALE = 0.82;
const PACK_CLEARANCE = 0.42;
const TIP_STAGGER_FRACTION = 0.04;
const GOLDEN_FRACTION = 0.3819660112501051;
const TWO_PI = Math.PI * 2;

type StrandPlan = {
  rootX: number;
  rootZ: number;
  tipX: number;
  tipZ: number;
  tipY: number;
  lengthFraction: number;
  segments: number;
};

function allocateRingCounts(outer: number): number[] {
  const kByCount = Math.max(1, Math.floor(outer / 3));
  const kByPacking = Math.max(1, Math.round(Math.sqrt(outer / 3)));
  const ringCount = Math.max(1, Math.min(MAX_RINGS, kByCount, kByPacking));
  const weightSum = (ringCount * (ringCount + 1)) / 2;
  const raw = Array.from({ length: ringCount }, (_, i) => (outer * (i + 1)) / weightSum);
  const counts = raw.map((v) => Math.max(3, Math.floor(v)));
  let sum = counts.reduce((a, b) => a + b, 0);
  while (sum < outer) {
    let best = 0;
    let bestGap = -Infinity;
    for (let i = 0; i < ringCount; i++) {
      const gap = raw[i]! - counts[i]!;
      if (gap > bestGap) {
        bestGap = gap;
        best = i;
      }
    }
    counts[best]! += 1;
    sum += 1;
  }
  while (sum > outer) {
    let best = -1;
    let bestGap = Infinity;
    for (let i = 0; i < ringCount; i++) {
      if (counts[i]! <= 3) continue;
      const gap = raw[i]! - counts[i]!;
      if (gap < bestGap) {
        bestGap = gap;
        best = i;
      }
    }
    if (best < 0) break;
    counts[best]! -= 1;
    sum -= 1;
  }
  return counts;
}

type DensityBrushMeta = BristleTuftMeta & {
  density: {
    targetFaces: number;
    triangleCount: number;
    requestedMinSegments: number;
    segmentMin: number;
    segmentMax: number;
    ringCount: number;
    ringStrandCounts: number[];
    tipStaggerFraction: number;
  };
};

/**
 * 面向超高精度道具的多圈交错刷束：按三角面预算分配单根刷丝股数与周向分段，
 * 每根刷丝分段不少于 minSegments；局部 +Y 保持指向径向外端，根部聚拢、外端张开。
 * targetFaces 是单个极轴实例（单束）的目标面数，不乘 polarCount。
 */
export function buildDensityBrush(
  size: readonly number[],
  targetFaces: number,
  minSegments: number,
): THREE.BufferGeometry | undefined {
  if (!Array.isArray(size) || size.length !== 3) return undefined;
  const sx = Number(size[0]);
  const sy = Number(size[1]);
  const sz = Number(size[2]);
  if (![sx, sy, sz].every((v) => Number.isFinite(v) && v > 0)) return undefined;
  if (!Number.isFinite(targetFaces) || targetFaces <= 0) return undefined;
  const requestedFaces = Math.floor(targetFaces);
  if (requestedFaces < 1 || requestedFaces > MAX_TARGET_FACES) return undefined;
  if (!Number.isFinite(minSegments) || minSegments <= 0) return undefined;
  const segmentFloor = Math.max(3, Math.floor(minSegments));
  if (segmentFloor > MAX_STRAND_SEGMENTS) return undefined;

  const totalQuarterSegments = Math.round(requestedFaces / 4);
  if (totalQuarterSegments < MIN_STRANDS * segmentFloor) return undefined;
  if (totalQuarterSegments > (MAX_TARGET_FACES / 4) + 1) return undefined;
  const strandTotal = Math.min(MAX_STRANDS, Math.floor(totalQuarterSegments / segmentFloor));
  if (strandTotal < MIN_STRANDS) return undefined;

  const extraTotal = totalQuarterSegments - strandTotal * segmentFloor;
  const extraPerStrand = Math.floor(extraTotal / strandTotal);
  const extraRemainder = extraTotal % strandTotal;
  const segmentsFor = (index: number): number =>
    segmentFloor + extraPerStrand + (index < extraRemainder ? 1 : 0);
  const maxSegments = segmentsFor(0);
  if (maxSegments > MAX_STRAND_SEGMENTS) return undefined;

  const rx = sx / 2;
  const rz = sz / 2;
  const ringCounts = allocateRingCounts(strandTotal - 1);
  const totalOuterPlanned = ringCounts.reduce((a, b) => a + b, 0);
  if (totalOuterPlanned !== strandTotal - 1) return undefined;

  const plans: Array<Omit<StrandPlan, 'tipY'>> = [{
    rootX: 0, rootZ: 0, tipX: 0, tipZ: 0, lengthFraction: 1, segments: segmentsFor(0),
  }];
  const ringCount = ringCounts.length;
  let planIndex = 1;
  for (let r = 0; r < ringCount; r++) {
    const k = r + 1;
    const count = ringCounts[r]!;
    const radial = k / ringCount;
    const pitch = TWO_PI / count;
    const offset = pitch * ((k * GOLDEN_FRACTION) % 1);
    for (let j = 0; j < count; j++) {
      const theta = offset + j * pitch;
      const c = Math.cos(theta);
      const s = Math.sin(theta);
      const rootX = ROOT_FRACTION * radial * rx * c;
      const rootZ = ROOT_FRACTION * radial * rz * s;
      const tipX = TIP_FRACTION * radial * rx * c;
      const tipZ = TIP_FRACTION * radial * rz * s;
      const pattern = ((k + j) % 3) / 2;
      const lengthFraction = 1 - TIP_STAGGER_FRACTION * pattern;
      plans.push({
        rootX, rootZ, tipX, tipZ, lengthFraction, segments: segmentsFor(planIndex),
      });
      planIndex++;
    }
  }
  if (plans.length !== strandTotal) return undefined;

  let minRootSeparation = Infinity;
  let minTipSeparation = Infinity;
  for (let i = 0; i < plans.length; i++) {
    const a = plans[i]!;
    for (let j = i + 1; j < plans.length; j++) {
      const b = plans[j]!;
      const dr = Math.hypot(a.rootX - b.rootX, a.rootZ - b.rootZ);
      if (dr < minRootSeparation) minRootSeparation = dr;
      const dt = Math.hypot(a.tipX - b.tipX, a.tipZ - b.tipZ);
      if (dt < minTipSeparation) minTipSeparation = dt;
    }
  }
  if (!Number.isFinite(minRootSeparation) || !Number.isFinite(minTipSeparation)) return undefined;

  const oldStrandRadius = bristleStrandRadius(sx, sz);
  const r0 = Math.min(oldStrandRadius, PACK_CLEARANCE * Math.min(minRootSeparation, minTipSeparation));
  const tipEnvelopeMargin = (1 - TIP_FRACTION) * Math.min(rx, rz);
  const r1 = Math.min(r0 * TIP_RADIUS_SCALE, tipEnvelopeMargin);
  if (!(r0 > 1e-9) || !(r1 > 1e-9)) return undefined;
  const tipRadiusScale = r1 / r0;

  let maxProvSinTilt = 0;
  let maxTipExtentRatio = 0;
  for (const p of plans) {
    const horizontal = Math.hypot(p.tipX - p.rootX, p.tipZ - p.rootZ);
    const verticalProv = sy * p.lengthFraction;
    const sinTiltProv = horizontal / Math.hypot(horizontal, verticalProv);
    if (sinTiltProv > maxProvSinTilt) maxProvSinTilt = sinTiltProv;
    const ratio = verticalProv + r1 * sinTiltProv;
    if (ratio > maxTipExtentRatio) maxTipExtentRatio = ratio;
  }
  if (!(maxTipExtentRatio > 0)) return undefined;
  const rootLift = r0 * maxProvSinTilt;
  const rootCenterY = -sy / 2 + rootLift;
  const availableSpan = sy - rootLift;
  const verticalScale = availableSpan / maxTipExtentRatio;
  if (!(verticalScale > 0) || !Number.isFinite(verticalScale)) return undefined;

  const plansWithY: StrandPlan[] = plans.map((p) => ({
    ...p,
    tipY: rootCenterY + p.lengthFraction * sy * verticalScale,
  }));

  const sumSegments = plansWithY.reduce((a, p) => a + p.segments, 0);
  if (sumSegments !== totalQuarterSegments) return undefined;
  const faces = sumSegments * 4;
  const totalVertices = sumSegments * 4 + plansWithY.length * 6;
  const totalIndices = faces * 3;
  const positions = new Float32Array(totalVertices * 3);
  const normals = new Float32Array(totalVertices * 3);
  const uvs = new Float32Array(totalVertices * 2);
  const indices = totalVertices > 65535
    ? new Uint32Array(totalIndices)
    : new Uint16Array(totalIndices);

  let vertexCursor = 0;
  let indexCursor = 0;
  const writeVertex = (
    index: number,
    px: number, py: number, pz: number,
    nx: number, ny: number, nz: number,
    u: number, v: number,
  ): void => {
    const p3 = index * 3;
    positions[p3] = px;
    positions[p3 + 1] = py;
    positions[p3 + 2] = pz;
    normals[p3] = nx;
    normals[p3 + 1] = ny;
    normals[p3 + 2] = nz;
    const p2 = index * 2;
    uvs[p2] = u;
    uvs[p2 + 1] = v;
  };

  for (const plan of plansWithY) {
    const s = plan.segments;
    const rootX = plan.rootX;
    const rootZ = plan.rootZ;
    const tipX = plan.tipX;
    const tipZ = plan.tipZ;
    const rootY = rootCenterY;
    const tipY = plan.tipY;
    const ax = tipX - rootX;
    const ay = tipY - rootY;
    const az = tipZ - rootZ;
    const height = Math.hypot(ax, ay, az);
    if (!(height > 1e-12)) return undefined;
    const ux = ax / height;
    const uy = ay / height;
    const uz = az / height;
    let e1x = uy;
    let e1y = -ux;
    let e1z = 0;
    let e1Len = Math.hypot(e1x, e1y, e1z);
    if (e1Len < 1e-8) {
      e1x = 0;
      e1y = uz;
      e1z = -uy;
      e1Len = Math.hypot(e1x, e1y, e1z);
    }
    e1x /= e1Len;
    e1y /= e1Len;
    e1z /= e1Len;
    const e2x = e1y * uz - e1z * uy;
    const e2y = e1z * ux - e1x * uz;
    const e2z = e1x * uy - e1y * ux;
    const slope = (r1 - r0) / height;

    const sideBase = vertexCursor;
    const rootCapBase = sideBase + 2 * (s + 1);
    const tipCapBase = rootCapBase + (s + 2);
    const strandVertices = 4 * s + 6;
    vertexCursor += strandVertices;

    writeVertex(rootCapBase, rootX, rootY, rootZ, -ux, -uy, -uz, 0.5, 0.5);
    writeVertex(tipCapBase, tipX, tipY, tipZ, ux, uy, uz, 0.5, 0.5);

    for (let i = 0; i <= s; i++) {
      const theta = i === s ? TWO_PI : (TWO_PI * i) / s;
      const c = i === s ? 1 : Math.cos(theta);
      const sn = i === s ? 0 : Math.sin(theta);
      const radX = e1x * c + e2x * sn;
      const radY = e1y * c + e2y * sn;
      const radZ = e1z * c + e2z * sn;
      const nX0 = radX - ux * slope;
      const nY0 = radY - uy * slope;
      const nZ0 = radZ - uz * slope;
      const nLen = Math.hypot(nX0, nY0, nZ0);
      const nX = nX0 / nLen;
      const nY = nY0 / nLen;
      const nZ = nZ0 / nLen;
      const u = i / s;
      const sideRoot = sideBase + 2 * i;
      const sideTip = sideRoot + 1;
      writeVertex(
        sideRoot,
        rootX + radX * r0, rootY + radY * r0, rootZ + radZ * r0,
        nX, nY, nZ, u, 0,
      );
      writeVertex(
        sideTip,
        tipX + radX * r1, tipY + radY * r1, tipZ + radZ * r1,
        nX, nY, nZ, u, 1,
      );
      const capU = 0.5 + 0.5 * c;
      const capV = 0.5 + 0.5 * sn;
      writeVertex(
        rootCapBase + 1 + i,
        rootX + radX * r0, rootY + radY * r0, rootZ + radZ * r0,
        -ux, -uy, -uz, capU, capV,
      );
      writeVertex(
        tipCapBase + 1 + i,
        tipX + radX * r1, tipY + radY * r1, tipZ + radZ * r1,
        ux, uy, uz, capU, capV,
      );
    }

    for (let i = 0; i < s; i++) {
      const rootI = sideBase + 2 * i;
      const tipI = rootI + 1;
      const rootNext = rootI + 2;
      const tipNext = rootI + 3;
      indices[indexCursor++] = rootI;
      indices[indexCursor++] = tipI;
      indices[indexCursor++] = tipNext;
      indices[indexCursor++] = rootI;
      indices[indexCursor++] = tipNext;
      indices[indexCursor++] = rootNext;
      const rootRim = rootCapBase + 1 + i;
      indices[indexCursor++] = rootCapBase;
      indices[indexCursor++] = rootRim;
      indices[indexCursor++] = rootRim + 1;
      const tipRim = tipCapBase + 1 + i;
      indices[indexCursor++] = tipCapBase;
      indices[indexCursor++] = tipRim + 1;
      indices[indexCursor++] = tipRim;
    }
  }
  if (vertexCursor !== totalVertices || indexCursor !== totalIndices) return undefined;

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();

  const rootLocalY = geometry.boundingBox ? geometry.boundingBox.min.y : rootCenterY;
  const segmentMin = Math.min(...plansWithY.map((p) => p.segments));
  const segmentMax = Math.max(...plansWithY.map((p) => p.segments));
  const meta: DensityBrushMeta = {
    schema: 'vmaker.bristleTuft.v1',
    envelope: [sx, sy, sz],
    rootLocalY,
    strandCount: plansWithY.length,
    strandRadius: r0,
    rootClusterFraction: ROOT_FRACTION,
    tipClusterFraction: TIP_FRACTION,
    tipRadiusScale,
    radialSegments: segmentMin,
    density: {
      targetFaces: requestedFaces,
      triangleCount: faces,
      requestedMinSegments: segmentFloor,
      segmentMin,
      segmentMax,
      ringCount: ringCounts.length,
      ringStrandCounts: ringCounts.slice(),
      tipStaggerFraction: TIP_STAGGER_FRACTION,
    },
  };
  geometry.userData = { ...geometry.userData, bristleTuft: meta };
  return geometry;
}
