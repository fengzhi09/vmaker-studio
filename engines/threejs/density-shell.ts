import * as THREE from 'three';
import { cleanProfile, extrudeGeometryPlan, profileBounds } from '../../packages/shared/src/profile-geometry';

export type DensityShellRegion = 'upper' | 'base';

type Point2 = { x: number; y: number };

type EdgeFeature = {
  kind: 'edge';
  length: number;
  minSeg: number;
  from: Point2;
  to: Point2;
};

type ArcFeature = {
  kind: 'arc';
  length: number;
  minSeg: number;
  center: Point2;
  radius: number;
  startAngle: number;
  sweep: number;
};

type Feature = EdgeFeature | ArcFeature;

type VertexArc = {
  entry: Point2;
  exit: Point2;
  radius: number;
  center: Point2 | null;
  startAngle: number;
  sweep: number;
  theta: number;
};

const MAX_TARGET_FACES = 500_000;
const MIN_TARGET_FACES = 2_000;
const FACE_TOLERANCE = 0.01;
const CAP_COLLINEAR_SIN = 1e-6;
const EPS = 1e-9;

function cross2(a: Point2, b: Point2): number {
  return a.x * b.y - a.y * b.x;
}

function dot2(a: Point2, b: Point2): number {
  return a.x * b.x + a.y * b.y;
}

function dist2(a: Point2, b: Point2): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function polygonArea(points: readonly Point2[]): number {
  let sum = 0;
  for (let i = 0, n = points.length; i < n; i++) {
    const a = points[i]!;
    const b = points[(i + 1) % n]!;
    sum += a.x * b.y - b.x * a.y;
  }
  return sum / 2;
}

function polygonCentroid(points: readonly Point2[]): Point2 {
  let area = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0, n = points.length; i < n; i++) {
    const a = points[i]!;
    const b = points[(i + 1) % n]!;
    const f = a.x * b.y - b.x * a.y;
    area += f;
    cx += (a.x + b.x) * f;
    cy += (a.y + b.y) * f;
  }
  if (Math.abs(area) <= 1e-15) {
    let sx = 0;
    let sy = 0;
    for (const p of points) {
      sx += p.x;
      sy += p.y;
    }
    return { x: sx / points.length, y: sy / points.length };
  }
  return { x: cx / (3 * area), y: cy / (3 * area) };
}

function cleanPolygon(raw: readonly Point2[]): Point2[] | undefined {
  const pts: Point2[] = [];
  for (const p of raw) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    const prev = pts[pts.length - 1];
    if (prev && Math.hypot(p.x - prev.x, p.y - prev.y) <= 1e-8) continue;
    pts.push({ x: p.x, y: p.y });
  }
  if (pts.length > 1) {
    const first = pts[0]!;
    const last = pts[pts.length - 1]!;
    if (Math.hypot(first.x - last.x, first.y - last.y) <= 1e-8) pts.pop();
  }
  // Remove exactly redundant collinear intermediate vertices while preserving every turn.
  const cleaned: Point2[] = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[(i - 1 + pts.length) % pts.length]!;
    const b = pts[i]!;
    const c = pts[(i + 1) % pts.length]!;
    const v1 = { x: b.x - a.x, y: b.y - a.y };
    const v2 = { x: c.x - b.x, y: c.y - b.y };
    const l1 = Math.hypot(v1.x, v1.y);
    const l2 = Math.hypot(v2.x, v2.y);
    if (l1 <= 1e-9 || l2 <= 1e-9) continue;
    const sinTurn = Math.abs(cross2(v1, v2)) / (l1 * l2);
    if (sinTurn <= 1e-7 && dot2(v1, v2) > 0) continue;
    cleaned.push(b);
  }
  if (cleaned.length < 3) return undefined;
  const area = polygonArea(cleaned);
  if (!Number.isFinite(area) || Math.abs(area) <= 1e-12) return undefined;
  if (area < 0) cleaned.reverse();
  return cleaned;
}

function buildVertexArcs(points: readonly Point2[], filletRadius: number): VertexArc[] {
  const n = points.length;
  const arcs: VertexArc[] = [];
  const radii = new Array<number>(n).fill(0);
  const tangents = new Array<number>(n).fill(0);
  const thetas = new Array<number>(n).fill(0);
  const convex = new Array<boolean>(n).fill(false);

  for (let i = 0; i < n; i++) {
    const prev = points[(i - 1 + n) % n]!;
    const curr = points[i]!;
    const next = points[(i + 1) % n]!;
    const ePrev = { x: curr.x - prev.x, y: curr.y - prev.y };
    const eNext = { x: next.x - curr.x, y: next.y - curr.y };
    const lPrev = Math.hypot(ePrev.x, ePrev.y);
    const lNext = Math.hypot(eNext.x, eNext.y);
    if (lPrev <= EPS || lNext <= EPS) continue;
    const cross = cross2(ePrev, eNext);
    const dot = dot2(ePrev, eNext);
    const theta = Math.atan2(cross, dot);
    if (theta > 1e-4 && theta < Math.PI - 1e-4) {
      convex[i] = true;
      thetas[i] = theta;
      const maxTangent = 0.4 * Math.min(lPrev, lNext);
      const halfTan = Math.tan(theta / 2);
      const rByTangent = maxTangent / Math.max(1e-6, halfTan);
      radii[i] = Math.max(0, Math.min(filletRadius, rByTangent));
    }
  }

  // Shrink radii until adjacent fillets leave a visible straight edge between them.
  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const a = points[i]!;
      const b = points[j]!;
      const len = dist2(a, b);
      if (len <= EPS) continue;
      const ti = convex[i] ? radii[i]! * Math.tan(thetas[i]! / 2) : 0;
      const tj = convex[j] ? radii[j]! * Math.tan(thetas[j]! / 2) : 0;
      const budget = 0.84 * len;
      if (ti + tj > budget && ti + tj > EPS) {
        const factor = budget / (ti + tj);
        if (convex[i]) radii[i] = radii[i]! * factor;
        if (convex[j]) radii[j] = radii[j]! * factor;
        changed = true;
      }
    }
    if (!changed) break;
  }

  for (let i = 0; i < n; i++) {
    const curr = points[i]!;
    if (!convex[i] || !(radii[i]! > EPS)) {
      arcs.push({ entry: curr, exit: curr, radius: 0, center: null, startAngle: 0, sweep: 0, theta: 0 });
      continue;
    }
    const prev = points[(i - 1 + n) % n]!;
    const next = points[(i + 1) % n]!;
    const ePrev = { x: curr.x - prev.x, y: curr.y - prev.y };
    const eNext = { x: next.x - curr.x, y: next.y - curr.y };
    const lPrev = Math.hypot(ePrev.x, ePrev.y);
    const lNext = Math.hypot(eNext.x, eNext.y);
    const theta = thetas[i]!;
    const r = radii[i]!;
    const t = r * Math.tan(theta / 2);
    const toPrev = { x: -ePrev.x / lPrev, y: -ePrev.y / lPrev };
    const toNext = { x: eNext.x / lNext, y: eNext.y / lNext };
    let bx = toPrev.x + toNext.x;
    let by = toPrev.y + toNext.y;
    let bl = Math.hypot(bx, by);
    if (bl <= 1e-8) {
      // Extremely sharp corner: inward normal of the incoming edge.
      bx = -ePrev.y / lPrev;
      by = ePrev.x / lPrev;
      bl = 1;
    } else {
      bx /= bl;
      by /= bl;
    }
    const halfInterior = (Math.PI - theta) / 2;
    const centerDist = r / Math.max(1e-6, Math.sin(halfInterior));
    const center = { x: curr.x + bx * centerDist, y: curr.y + by * centerDist };
    const entry = { x: curr.x + toPrev.x * t, y: curr.y + toPrev.y * t };
    const exit = { x: curr.x + toNext.x * t, y: curr.y + toNext.y * t };
    const startAngle = Math.atan2(entry.y - center.y, entry.x - center.x);
    arcs.push({ entry, exit, radius: r, center, startAngle, sweep: theta, theta });
  }
  return arcs;
}

function buildFeatures(points: readonly Point2[], arcs: readonly VertexArc[]): Feature[] {
  const features: Feature[] = [];
  const n = points.length;
  for (let i = 0; i < n; i++) {
    const prevExit = arcs[(i - 1 + n) % n]!.exit;
    const entry = arcs[i]!.entry;
    const edgeLen = dist2(prevExit, entry);
    if (edgeLen > 1e-8) {
      features.push({ kind: 'edge', length: edgeLen, minSeg: 1, from: prevExit, to: entry });
    }
    const arc = arcs[i]!;
    if (arc.center && arc.radius > EPS && arc.sweep > 1e-4) {
      const minSeg = Math.max(1, Math.min(4, Math.ceil(arc.sweep / (Math.PI / 4))));
      features.push({
        kind: 'arc', length: arc.radius * arc.sweep, minSeg,
        center: arc.center, radius: arc.radius, startAngle: arc.startAngle, sweep: arc.sweep,
      });
    }
  }
  return features;
}

function featurePointAt(f: Feature, t: number): Point2 {
  if (f.kind === 'edge') {
    return { x: f.from.x + (f.to.x - f.from.x) * t, y: f.from.y + (f.to.y - f.from.y) * t };
  }
  const angle = f.startAngle + f.sweep * t;
  return { x: f.center.x + Math.cos(angle) * f.radius, y: f.center.y + Math.sin(angle) * f.radius };
}

function allocateSegments(features: readonly Feature[], perimeter: number, totalPoints: number): number[] | undefined {
  const n = features.length;
  if (n === 0) return undefined;
  const minTotal = features.reduce((sum, f) => sum + f.minSeg, 0);
  if (totalPoints < minTotal) return undefined;
  const ideal = features.map((f) => (totalPoints * f.length) / Math.max(1e-12, perimeter));
  const floors = features.map((f, i) => Math.max(f.minSeg, Math.floor(Math.min(f.minSeg + ideal[i]!, totalPoints))));
  const frac = features.map((f, i) => Math.max(f.minSeg, ideal[i]!) - floors[i]!);
  let sum = floors.reduce((s, v) => s + v, 0);
  if (sum < totalPoints) {
    const order = floors.map((_, i) => i).sort((a, b) => frac[b]! - frac[a]! || ideal[b]! - ideal[a]!);
    let k = 0;
    while (sum < totalPoints) {
      floors[order[k % n]!]! += 1;
      sum += 1;
      k += 1;
    }
  } else if (sum > totalPoints) {
    const order = floors.map((_, i) => i).filter((i) => floors[i]! > features[i]!.minSeg)
      .sort((a, b) => frac[a]! - frac[b]! || ideal[a]! - ideal[b]!);
    let k = 0;
    let guard = 0;
    while (sum > totalPoints && order.length > 0 && guard < totalPoints * 4) {
      const idx = order[k % order.length]!;
      if (floors[idx]! > features[idx]!.minSeg) {
        floors[idx]! -= 1;
        sum -= 1;
      }
      k += 1;
      guard += 1;
    }
    if (sum !== totalPoints) return undefined;
  }
  return floors;
}

function sampleProfile(features: readonly Feature[], segCounts: readonly number[]): Point2[] {
  const pts: Point2[] = [];
  for (let j = 0; j < features.length; j++) {
    const k = segCounts[j]!;
    for (let m = 0; m < k; m++) {
      pts.push(featurePointAt(features[j]!, m / k));
    }
  }
  return pts;
}

function triArea2(a: Point2, b: Point2, c: Point2): number {
  return cross2({ x: b.x - a.x, y: b.y - a.y }, { x: c.x - a.x, y: c.y - a.y });
}

/**
 * 端盖三角化：主体轮廓的直边采样点彼此共线，直接交给 earcut 会退化或丢点。
 * 先只对真正的转角顶点（含弧段采样点）做简化三角化，再把每条简化边上的
 * 共线中间顶点按扇形分摊回对应三角形，保持 N-2 面且全部非退化、使用全部边界点。
 */
function triangulateCap(ring: readonly Point2[], wantPositiveZ: boolean): number[][] | undefined {
  const n = ring.length;
  if (n < 3) return undefined;
  if (!(polygonArea(ring) > 1e-10)) return undefined;

  const keyRing: number[] = [];
  for (let i = 0; i < n; i++) {
    const prev = ring[(i - 1 + n) % n]!;
    const curr = ring[i]!;
    const next = ring[(i + 1) % n]!;
    const v1 = { x: curr.x - prev.x, y: curr.y - prev.y };
    const v2 = { x: next.x - curr.x, y: next.y - curr.y };
    const l1 = Math.hypot(v1.x, v1.y);
    const l2 = Math.hypot(v2.x, v2.y);
    if (l1 <= 1e-12 || l2 <= 1e-12) continue;
    const sinTurn = Math.abs(cross2(v1, v2)) / (l1 * l2);
    if (sinTurn <= CAP_COLLINEAR_SIN && dot2(v1, v2) > 0) continue;
    keyRing.push(i);
  }
  const m = keyRing.length;
  if (m < 3) return undefined;

  const keyContour = keyRing.map((idx) => new THREE.Vector2(ring[idx]!.x, ring[idx]!.y));
  let faces: number[][];
  try {
    faces = THREE.ShapeUtils.triangulateShape(keyContour, []);
  } catch {
    return undefined;
  }
  if (faces.length !== m - 2) return undefined;

  const chains = new Array<number[] | undefined>(m);
  const getChain = (keyIndex: number): number[] => {
    const cached = chains[keyIndex];
    if (cached) return cached;
    const start = keyRing[keyIndex]!;
    const end = keyRing[(keyIndex + 1) % m]!;
    const chain: number[] = [start];
    let idx = start;
    let guard = 0;
    while (idx !== end && guard <= n) {
      idx = (idx + 1) % n;
      chain.push(idx);
      guard += 1;
    }
    chains[keyIndex] = chain;
    return chain;
  };
  const isBoundary = (u: number, v: number): boolean => v === (u + 1) % m;

  const expanded: number[][] = [];
  for (const face of faces) {
    if (!face || face.length !== 3) return undefined;
    let ia = face[0]!, ib = face[1]!, ic = face[2]!;
    if (!Number.isInteger(ia) || !Number.isInteger(ib) || !Number.isInteger(ic)) return undefined;
    if (ia < 0 || ib < 0 || ic < 0 || ia >= m || ib >= m || ic >= m) return undefined;
    if (ia === ib || ib === ic || ic === ia) return undefined;
    let area2 = triArea2(ring[keyRing[ia]!]!, ring[keyRing[ib]!]!, ring[keyRing[ic]!]!);
    if (!Number.isFinite(area2) || Math.abs(area2) <= 1e-14) return undefined;
    if (area2 < 0) {
      const swap = ib;
      ib = ic;
      ic = swap;
      area2 = -area2;
    }
    const verts = [ia, ib, ic];
    const flags = [isBoundary(ia, ib), isBoundary(ib, ic), isBoundary(ic, ia)];
    const boundaryCount = flags.filter(Boolean).length;

    if (boundaryCount === 0) {
      expanded.push([keyRing[ia]!, keyRing[ib]!, keyRing[ic]!]);
      continue;
    }
    if (boundaryCount === 3) return undefined;
    if (boundaryCount === 1) {
      const p = flags.findIndex(Boolean);
      const a = verts[p]!;
      const b = verts[(p + 1) % 3]!;
      const c = verts[(p + 2) % 3]!;
      const chain = getChain(a);
      if (chain.length < 2) return undefined;
      const cRing = keyRing[c]!;
      for (let t = 0; t < chain.length - 1; t++) {
        expanded.push([chain[t]!, chain[t + 1]!, cRing]);
      }
      continue;
    }
    // boundaryCount === 2: two adjacent boundary edges share corner b = verts[(p+1)%3].
    let p = -1;
    for (let candidate = 0; candidate < 3; candidate++) {
      if (flags[candidate] && flags[(candidate + 1) % 3]) {
        p = candidate;
        break;
      }
    }
    if (p < 0) return undefined;
    const a = verts[p]!;
    const b = verts[(p + 1) % 3]!;
    const chainA = getChain(a);
    const chainB = getChain(b);
    if (chainA.length < 2 || chainB.length < 2) return undefined;
    const mm = chainA.length - 1;
    const nn = chainB.length - 1;
    if (mm === 1) {
      for (let j = 0; j < nn; j++) {
        expanded.push([chainA[0]!, chainB[j]!, chainB[j + 1]!]);
      }
    } else {
      expanded.push([chainA[mm - 1]!, chainA[mm]!, chainB[1]!]);
      for (let i = mm - 1; i >= 1; i--) {
        expanded.push([chainA[i - 1]!, chainA[i]!, chainB[1]!]);
      }
      for (let j = 1; j < nn; j++) {
        expanded.push([chainA[0]!, chainB[j]!, chainB[j + 1]!]);
      }
    }
  }
  if (expanded.length !== n - 2) return undefined;

  const oriented: number[][] = [];
  for (const tri of expanded) {
    const ia = tri[0]!, ib = tri[1]!, ic = tri[2]!;
    if (ia < 0 || ib < 0 || ic < 0 || ia >= n || ib >= n || ic >= n) return undefined;
    if (ia === ib || ib === ic || ic === ia) return undefined;
    const area2 = triArea2(ring[ia]!, ring[ib]!, ring[ic]!);
    if (!Number.isFinite(area2) || Math.abs(area2) <= 1e-14) return undefined;
    if (area2 < 0) return undefined;
    if (wantPositiveZ) oriented.push([ia, ib, ic]);
    else oriented.push([ia, ic, ib]);
  }
  return oriented;
}

function chooseResolution(
  targetFaces: number,
  perimeter: number,
  meridianLength: number,
  minPoints: number,
  idealPoints: number,
): { reps: number; rings: number; faces: number } | undefined {
  const targetWithCaps = targetFaces + 4;
  let best: { reps: number; rings: number; faces: number; score: number } | undefined;
  const low = Math.max(minPoints, Math.floor(idealPoints * 0.45));
  const high = Math.min(50000, Math.max(low + 1, Math.ceil(idealPoints * 2.2)));
  for (let reps = low; reps <= high; reps++) {
    const ringsCandidate = Math.max(5, Math.round(targetWithCaps / (2 * reps)));
    for (const rings of [ringsCandidate, ringsCandidate + 1, ringsCandidate - 1]) {
      if (rings < 5) continue;
      const faces = 2 * reps * rings - 4;
      const relErr = Math.abs(faces - targetFaces) / targetFaces;
      if (relErr > FACE_TOLERANCE) continue;
      const circStep = perimeter / reps;
      const merStep = meridianLength / (rings - 1);
      const aspect = merStep / Math.max(1e-12, circStep);
      if (aspect < 0.35 || aspect > 2.8) continue;
      const score = relErr + 0.012 * Math.abs(Math.log(aspect));
      if (!best || score < best.score) best = { reps, rings, faces, score };
    }
  }
  return best ? { reps: best.reps, rings: best.rings, faces: best.faces } : undefined;
}

/**
 * 将 extrude 轮廓升级为带圆肩、圆角外壁与周向圆角的多高度环 loft 索引几何。
 * 轮廓沿用 shared/profile-geometry 的米制 XY 坐标与 Z 居中厚度；+Z 为壳顶。
 * 仅在不超原包络、面数误差不超过约 1% 且单件预算内时返回几何，否则返回 undefined。
 */
export function buildDensityShell(
  part: { size?: readonly number[]; profile?: readonly (readonly number[])[]; bevel?: number },
  targetFaces: number,
  region: DensityShellRegion,
): THREE.BufferGeometry | undefined {
  if (!part || typeof part !== 'object') return undefined;
  if (!Number.isFinite(targetFaces) || targetFaces < MIN_TARGET_FACES || targetFaces > MAX_TARGET_FACES) return undefined;
  if (region !== 'upper' && region !== 'base') return undefined;

  const size = Array.isArray(part.size) && part.size.length === 3 ? part.size.map(Number) : [1, 1, 1];
  if (size.some((v) => !Number.isFinite(v) || v <= 0)) return undefined;
  const profile = cleanProfile(part.profile);
  if (!profile) return undefined;
  const plan = extrudeGeometryPlan(profile, size, part.bevel);
  if (!plan.points || plan.points.length < 3) return undefined;

  let rawPoints: Point2[];
  let thickness: number;
  if (plan.metricXY) {
    rawPoints = plan.points.map(([x, y]) => ({ x, y }));
    thickness = Math.max(0.008, plan.depth + 2 * plan.bevelThickness);
  } else {
    const b = profileBounds(plan.points);
    const cx = (b.minX + b.maxX) / 2;
    const cy = (b.minY + b.maxY) / 2;
    const kx = b.width > 1e-9 ? size[0]! / b.width : 1;
    const ky = b.height > 1e-9 ? size[1]! / b.height : 1;
    rawPoints = plan.points.map(([x, y]) => ({ x: (x - cx) * kx, y: (y - cy) * ky }));
    thickness = Math.max(0.008, size[2]!);
  }

  const polygon = cleanPolygon(rawPoints);
  if (!polygon) return undefined;
  const bounds = {
    minX: Math.min(...polygon.map((p) => p.x)),
    maxX: Math.max(...polygon.map((p) => p.x)),
    minY: Math.min(...polygon.map((p) => p.y)),
    maxY: Math.max(...polygon.map((p) => p.y)),
  };
  const minDim = Math.min(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY);
  if (!(minDim > 1e-4)) return undefined;

  const h = thickness;
  const cfg = region === 'upper'
    ? { topFrac: 0.28, bottomFrac: 0.12, topCap: 0.14, bottomCap: 0.10 }
    : { topFrac: 0.10, bottomFrac: 0.16, topCap: 0.10, bottomCap: 0.12 };
  let rTop = Math.min(h * cfg.topFrac, minDim * cfg.topCap);
  let rBottom = Math.min(h * cfg.bottomFrac, minDim * cfg.bottomCap);
  if (rTop + rBottom > h * 0.8) {
    const k = (h * 0.8) / (rTop + rBottom);
    rTop *= k;
    rBottom *= k;
  }
  if (!(rTop > 1e-5) || !(rBottom > 1e-5)) return undefined;
  const z0 = -h / 2;
  const z1 = h / 2;
  const wallLen = h - rTop - rBottom;
  if (!(wallLen > 1e-5)) return undefined;

  const bevelNumber = Number(part.bevel);
  const bevel = Number.isFinite(bevelNumber) ? Math.max(0, bevelNumber) : 0;
  const filletRadius = Math.max(bevel * 1.25, minDim * 0.018, h * 0.05);
  const arcs = buildVertexArcs(polygon, filletRadius);
  const features = buildFeatures(polygon, arcs);
  const perimeter = features.reduce((sum, f) => sum + f.length, 0);
  if (!(perimeter > 1e-4) || features.length === 0) return undefined;
  const minPoints = features.reduce((sum, f) => sum + f.minSeg, 0);
  if (minPoints > 50000) return undefined;

  const meridianLength = rBottom * (Math.PI / 2) + wallLen + rTop * (Math.PI / 2);
  const idealPoints = Math.sqrt((targetFaces / 2) * (perimeter / Math.max(1e-9, meridianLength)));
  const res = chooseResolution(targetFaces, perimeter, meridianLength, minPoints, idealPoints);
  if (!res) return undefined;
  const Np = res.reps;
  const Nz = res.rings;

  const segCounts = allocateSegments(features, perimeter, Np);
  if (!segCounts) return undefined;
  const sampled = sampleProfile(features, segCounts);
  if (sampled.length !== Np) return undefined;

  // Reject accidental consecutive duplicates from feature stitching.
  for (let i = 0; i < Np; i++) {
    const a = sampled[i]!;
    const b = sampled[(i + 1) % Np]!;
    if (dist2(a, b) <= 1e-9) return undefined;
  }
  if (!(polygonArea(sampled) > 1e-10)) return undefined;

  const center = polygonCentroid(sampled);
  let rChar = 0;
  for (const p of sampled) {
    rChar = Math.max(rChar, Math.hypot(p.x - center.x, p.y - center.y));
  }
  if (!(rChar > 1e-5)) return undefined;

  const lb = rBottom * (Math.PI / 2);
  const lt = rTop * (Math.PI / 2);
  const ringScales = new Array<number>(Nz).fill(1);
  const ringZ = new Array<number>(Nz).fill(0);
  for (let k = 0; k < Nz; k++) {
    const ell = (meridianLength * k) / (Nz - 1);
    let delta = 0;
    let z = z0;
    if (ell <= lb) {
      const phi = Math.max(0, Math.min(Math.PI / 2, ell / rBottom));
      delta = rBottom * (1 - Math.sin(phi));
      z = z0 + rBottom * (1 - Math.cos(phi));
    } else if (ell <= lb + wallLen) {
      delta = 0;
      z = z0 + rBottom + (ell - lb);
    } else {
      const psi = Math.max(0, Math.min(Math.PI / 2, (ell - lb - wallLen) / rTop));
      delta = rTop * (1 - Math.cos(psi));
      z = z1 - rTop + rTop * Math.sin(psi);
    }
    const scale = 1 - delta / rChar;
    if (!(scale > 0.05) || !Number.isFinite(z)) return undefined;
    ringScales[k] = scale;
    ringZ[k] = k === 0 ? z0 : k === Nz - 1 ? z1 : z;
  }

  const positions = new Float32Array(Np * Nz * 3);
  const uvs = new Float32Array(Np * Nz * 2);
  for (let k = 0; k < Nz; k++) {
    const s = ringScales[k]!;
    const z = ringZ[k]!;
    for (let i = 0; i < Np; i++) {
      const p = sampled[i]!;
      const idx = (k * Np + i) * 3;
      positions[idx] = center.x + s * (p.x - center.x);
      positions[idx + 1] = center.y + s * (p.y - center.y);
      positions[idx + 2] = z;
      const uvidx = (k * Np + i) * 2;
      uvs[uvidx] = i / Np;
      uvs[uvidx + 1] = k / (Nz - 1);
    }
  }

  const ringXY = (k: number): Point2[] => {
    const s = ringScales[k]!;
    const pts: Point2[] = [];
    for (let i = 0; i < Np; i++) {
      const p = sampled[i]!;
      pts.push({ x: center.x + s * (p.x - center.x), y: center.y + s * (p.y - center.y) });
    }
    return pts;
  };
  const topRing = ringXY(Nz - 1);
  const bottomRing = ringXY(0);
  const topFaces = triangulateCap(topRing, true);
  const bottomFaces = triangulateCap(bottomRing, false);
  if (!topFaces || !bottomFaces) return undefined;
  if (topFaces.length !== Np - 2 || bottomFaces.length !== Np - 2) return undefined;

  const indices: number[] = [];
  for (let k = 0; k < Nz - 1; k++) {
    for (let i = 0; i < Np; i++) {
      const ni = (i + 1) % Np;
      const a = k * Np + i;
      const b = k * Np + ni;
      const c = (k + 1) * Np + ni;
      const d = (k + 1) * Np + i;
      indices.push(a, b, c, a, c, d);
    }
  }
  const bottomBase = 0;
  for (const f of bottomFaces) indices.push(bottomBase + f[0]!, bottomBase + f[1]!, bottomBase + f[2]!);
  const topBase = (Nz - 1) * Np;
  for (const f of topFaces) indices.push(topBase + f[0]!, topBase + f[1]!, topBase + f[2]!);

  const actualFaces = indices.length / 3;
  if (Math.abs(actualFaces - targetFaces) / targetFaces > FACE_TOLERANCE) return undefined;

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  geo.computeBoundingSphere();

  let maxFilletRadius = 0;
  for (const arc of arcs) maxFilletRadius = Math.max(maxFilletRadius, arc.radius);
  const circStep = perimeter / Np;
  const meridianStep = meridianLength / (Nz - 1);
  geo.userData.densitySurface = {
    schema: 'vmaker.densitySurface.v1',
    strategy: 'rounded-loft-homothetic-v1',
    region,
    targetFaces,
    actualFaces,
    faceError: Math.abs(actualFaces - targetFaces) / targetFaces,
    profileSegments: Np,
    ringCount: Nz,
    thicknessM: h,
    shoulderRadiusM: rTop,
    bottomRoundingM: rBottom,
    topInsetM: rTop,
    topScale: ringScales[Nz - 1]!,
    bottomScale: ringScales[0]!,
    cornerFilletRadiusM: maxFilletRadius,
    circumferentialStepM: circStep,
    meridianStepM: meridianStep,
    envelope: {
      minX: bounds.minX, maxX: bounds.maxX,
      minY: bounds.minY, maxY: bounds.maxY,
      minZ: z0, maxZ: z1,
    },
    masterProfileAssumed: false,
  };
  return geo;
}
