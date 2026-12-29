import * as THREE from 'three';
import type { OccluderBox } from './stage-camera.js';

export type GroundRect = { minX: number; maxX: number; minZ: number; maxZ: number };
type AffineUV = { x0: number; z0: number; au: number; bu: number; cu: number; av: number; bv: number; cv: number };

export type GroundSurfaceInfo = {
  mesh: THREE.Mesh;
  box: THREE.Box3;
  rect: GroundRect;
  area: number;
  topY: number;
  road: boolean;
  axis: 'x' | 'z';
  uvMap?: AffineUV;
};

export type GroundAnalysis = {
  surfaces: GroundSurfaceInfo[];
  footprint: GroundRect;
  baseY: number;
  outer: GroundRect;
  terrainSource?: GroundSurfaceInfo;
  roads: GroundSurfaceInfo[];
  groundLikeSet: Set<THREE.Mesh>;
};

export type OutdoorGround = {
  group: THREE.Group;
  analysis: GroundAnalysis;
  groundLikeSet: Set<THREE.Mesh>;
  addedMeshes: THREE.Mesh[];
  corridors: Array<{ rect: GroundRect; topY: number }>;
  terrainHeightAt: (x: number, z: number) => number;
  heightAt: (x: number, z: number, fallback: number) => number;
};

const DEFAULT_GROUND_COLOR = '#4f6a36';
const EARTH_COLOR = '#6a5f45';
const SHOULDER_COLOR = '#7c7565';

function hashString(s: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function valueNoise(x: number, z: number): number {
  const xi = Math.floor(x);
  const zi = Math.floor(z);
  const fx = x - xi;
  const fz = z - zi;
  const h = (ix: number, iz: number) => {
    let n = Math.imul(ix, 374761393) + Math.imul(iz, 668265263);
    n = Math.imul(n ^ (n >>> 13), 1274126177);
    return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
  };
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = h(xi, zi);
  const b = h(xi + 1, zi);
  const c = h(xi, zi + 1);
  const d = h(xi + 1, zi + 1);
  return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
}

function rectDistanceOutside(x: number, z: number, r: GroundRect): number {
  const dx = x < r.minX ? r.minX - x : x > r.maxX ? x - r.maxX : 0;
  const dz = z < r.minZ ? r.minZ - z : z > r.maxZ ? z - r.maxZ : 0;
  return Math.max(dx, dz);
}

function rectContains(r: GroundRect, x: number, z: number, eps = 1e-6): boolean {
  return x > r.minX + eps && x < r.maxX - eps && z > r.minZ + eps && z < r.maxZ - eps;
}

function rectContainsRect(outer: GroundRect, inner: GroundRect, tol = 1e-4): boolean {
  return (
    inner.minX >= outer.minX - tol &&
    inner.maxX <= outer.maxX + tol &&
    inner.minZ >= outer.minZ - tol &&
    inner.maxZ <= outer.maxZ + tol
  );
}

function firstMaterial(mesh: THREE.Mesh): THREE.Material | undefined {
  return Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
}

function materialColor(mat: THREE.Material | undefined): THREE.Color {
  const m = mat as THREE.MeshStandardMaterial | undefined;
  if (m && m.color && m.color.isColor) return m.color.clone();
  return new THREE.Color(DEFAULT_GROUND_COLOR);
}

function isVegetationMaterial(mat: THREE.Material | undefined, color: THREE.Color): boolean {
  const m = mat as THREE.MeshStandardMaterial | undefined;
  if (!m) return false;
  if (m.map) return false;
  return color.g > color.r * 1.25 && color.g > color.b * 1.25 && color.g > 0.04;
}

function forEachTriangleWorld(
  mesh: THREE.Mesh,
  cb: (a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, ia: number, ib: number, ic: number) => void,
): void {
  const geom = mesh.geometry;
  if (!geom) return;
  const pos = geom.getAttribute('position');
  if (!pos || pos.count < 3) return;
  const index = geom.getIndex();
  const triCount = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  for (let t = 0; t < triCount; t++) {
    const ia = index ? index.getX(t * 3) : t * 3;
    const ib = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const ic = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    a.fromBufferAttribute(pos, ia).applyMatrix4(mesh.matrixWorld);
    b.fromBufferAttribute(pos, ib).applyMatrix4(mesh.matrixWorld);
    c.fromBufferAttribute(pos, ic).applyMatrix4(mesh.matrixWorld);
    cb(a, b, c, ia, ib, ic);
  }
}

function measureUpwardSurface(mesh: THREE.Mesh): { projected: number; topSum: number } {
  let projected = 0;
  let topSum = 0;
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  const cross = new THREE.Vector3();
  forEachTriangleWorld(mesh, (a, b, c) => {
    ab.subVectors(b, a);
    ac.subVectors(c, a);
    cross.crossVectors(ab, ac);
    if (cross.y <= 0) return;
    const len = cross.length();
    if (len <= 1e-9) return;
    const ny = cross.y / len;
    if (ny < 0.45) return;
    const proj = cross.y * 0.5;
    projected += proj;
    topSum += proj * ((a.y + b.y + c.y) / 3);
  });
  return { projected, topSum };
}

function solve3(A: number[][], b: number[]): number[] | null {
  const det =
    A[0]![0]! * (A[1]![1]! * A[2]![2]! - A[1]![2]! * A[2]![1]!) -
    A[0]![1]! * (A[1]![0]! * A[2]![2]! - A[1]![2]! * A[2]![0]!) +
    A[0]![2]! * (A[1]![0]! * A[2]![1]! - A[1]![1]! * A[2]![0]!);
  if (!Number.isFinite(det) || Math.abs(det) < 1e-7) return null;
  const solveCol = (col: number) => {
    const M = A.map((row, i) => row.map((v, j) => (j === col ? b[i]! : v)));
    const d =
      M[0]![0]! * (M[1]![1]! * M[2]![2]! - M[1]![2]! * M[2]![1]!) -
      M[0]![1]! * (M[1]![0]! * M[2]![2]! - M[1]![2]! * M[2]![0]!) +
      M[0]![2]! * (M[1]![0]! * M[2]![1]! - M[1]![1]! * M[2]![0]!);
    return d / det;
  };
  return [solveCol(0), solveCol(1), solveCol(2)];
}

function extractTopUVMapping(mesh: THREE.Mesh, rect: GroundRect): AffineUV | undefined {
  const geom = mesh.geometry;
  if (!geom) return undefined;
  const uv = geom.getAttribute('uv');
  if (!uv) return undefined;
  const x0 = (rect.minX + rect.maxX) / 2;
  const z0 = (rect.minZ + rect.maxZ) / 2;
  const rows: Array<{ x: number; z: number; u: number; v: number }> = [];
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  const cross = new THREE.Vector3();
  forEachTriangleWorld(mesh, (a, b, c, ia, ib, ic) => {
    if (rows.length >= 6000) return;
    ab.subVectors(b, a);
    ac.subVectors(c, a);
    cross.crossVectors(ab, ac);
    if (cross.y <= 0) return;
    const len = cross.length();
    if (len <= 1e-9 || cross.y / len < 0.6) return;
    for (const idx of [ia, ib, ic]) {
      const p = idx === ia ? a : idx === ib ? b : c;
      const u = uv.getX(idx);
      const v = uv.getY(idx);
      if (Number.isFinite(u) && Number.isFinite(v)) rows.push({ x: p.x, z: p.z, u, v });
    }
  });
  if (rows.length < 3) return undefined;
  const S = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  const rhsU = [0, 0, 0];
  const rhsV = [0, 0, 0];
  for (const r of rows) {
    const dx = r.x - x0;
    const dz = r.z - z0;
    const v3 = [dx, dz, 1];
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) S[i]![j]! += v3[i]! * v3[j]!;
      rhsU[i]! += v3[i]! * r.u;
      rhsV[i]! += v3[i]! * r.v;
    }
  }
  const su = solve3(S, rhsU);
  const sv = solve3(S, rhsV);
  if (!su || !sv) return undefined;
  return { x0, z0, au: su[0]!, bu: su[1]!, cu: su[2]!, av: sv[0]!, bv: sv[1]!, cv: sv[2]! };
}

/** 识别低矮、朝上、成片的可行走室外基面（路面、草地、门廊台阶等），排除建筑/树冠/长椅等。 */
export function analyzeOutdoorGround(root: THREE.Object3D, groundY: number): GroundAnalysis | null {
  root.updateMatrixWorld(true);
  const surfaces: GroundSurfaceInfo[] = [];
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.visible) return;
    if (mesh.name.startsWith('GroundExtension') || mesh.userData?.groundExtension) return;
    const role = (mesh.name || '').toLowerCase();
    if (role.includes('video_screen')) return;
    const geom = mesh.geometry;
    if (!geom) return;
    const box = new THREE.Box3().setFromObject(mesh);
    if (box.isEmpty()) return;
    const size = box.getSize(new THREE.Vector3());
    const minHoriz = Math.min(size.x, size.z);
    const maxHoriz = Math.max(size.x, size.z);
    const area = size.x * size.z;
    if (minHoriz < 0.8 || maxHoriz < 2 || area < 2) return;
    const maxTop = groundY + Math.min(2.5, Math.max(0.9, 0.12 * minHoriz));
    const maxThick = Math.max(0.6, 0.3 * minHoriz);
    if (box.min.y > groundY + 0.75) return;
    if (box.max.y > maxTop) return;
    if (size.y > maxThick) return;
    if (size.x > 300 || size.z > 300) return;
    const measured = measureUpwardSurface(mesh);
    if (measured.projected <= 0) return;
    if (measured.projected / area < 0.5) return;
    const topY = measured.topSum / measured.projected;
    const mat = firstMaterial(mesh);
    const color = materialColor(mat);
    const axis: 'x' | 'z' = size.x >= size.z ? 'x' : 'z';
    const aspect = maxHoriz / Math.max(1e-4, minHoriz);
    const road = !isVegetationMaterial(mat, color) && aspect >= 2 && maxHoriz >= 5 && minHoriz >= 1 && minHoriz <= 14;
    const rect: GroundRect = { minX: box.min.x, maxX: box.max.x, minZ: box.min.z, maxZ: box.max.z };
    const info: GroundSurfaceInfo = { mesh, box, rect, area, topY, road, axis };
    if (road) info.uvMap = extractTopUVMapping(mesh, rect);
    surfaces.push(info);
  });
  if (surfaces.length === 0) return null;

  const footprint: GroundRect = {
    minX: Math.min(...surfaces.map((s) => s.rect.minX)),
    maxX: Math.max(...surfaces.map((s) => s.rect.maxX)),
    minZ: Math.min(...surfaces.map((s) => s.rect.minZ)),
    maxZ: Math.max(...surfaces.map((s) => s.rect.maxZ)),
  };
  const totalArea = surfaces.reduce((sum, s) => sum + s.area, 0);
  const byTop = [...surfaces].sort((a, b) => a.topY - b.topY);
  let acc = 0;
  let baseY = byTop[0]!.topY;
  for (const s of byTop) {
    acc += s.area;
    if (acc >= totalArea * 0.5) {
      baseY = s.topY;
      break;
    }
  }
  const roads = surfaces.filter((s) => s.road);
  const nonRoad = surfaces.filter((s) => !s.road);
  const terrainSource = (nonRoad.length > 0 ? nonRoad : surfaces).slice().sort((a, b) => b.area - a.area)[0];
  const span = Math.max(footprint.maxX - footprint.minX, footprint.maxZ - footprint.minZ);
  const margin = Math.max(80, Math.min(220, span * 3.5));
  const outer: GroundRect = {
    minX: footprint.minX - margin,
    maxX: footprint.maxX + margin,
    minZ: footprint.minZ - margin,
    maxZ: footprint.maxZ + margin,
  };
  const groundLikeSet = new Set<THREE.Mesh>(surfaces.map((s) => s.mesh));
  return { surfaces, footprint, baseY, outer, terrainSource, roads, groundLikeSet };
}

function buildAxisCoords(footMin: number, footMax: number, outerMin: number, outerMax: number, extras: number[]): number[] {
  const round = (v: number) => Math.round(v * 1000) / 1000;
  const extrasSorted = [...new Set([footMin, footMax, ...extras].map(round))]
    .filter((v) => v > outerMin + 1e-4 && v < outerMax - 1e-4)
    .sort((a, b) => a - b);
  const pts: number[] = [round(outerMin)];
  let v = round(outerMin);
  let guard = 0;
  while (v < outerMax - 1e-4 && guard++ < 2000) {
    const dist = v < footMin ? footMin - v : v > footMax ? v - footMax : 0;
    const step = dist < 6 ? 2.0 : dist < 24 ? 4.5 : 12;
    let next = Math.min(round(outerMax), round(v + step));
    for (const e of extrasSorted) {
      if (e > v + 1e-4 && e < next - 1e-4) {
        next = e;
        break;
      }
    }
    if (next <= v + 0.05) next = round(Math.min(outerMax, v + 0.5));
    v = next;
    pts.push(v);
  }
  if (pts[pts.length - 1] !== round(outerMax)) pts.push(round(outerMax));
  return pts;
}

function makeTerrainHeight(
  footprint: GroundRect,
  outer: GroundRect,
  baseY: number,
  seed: number,
): (x: number, z: number) => number {
  return (x: number, z: number) => {
    const d = rectDistanceOutside(x, z, footprint);
    if (d <= 4) return baseY;
    const t = smoothstep(4, 30, d);
    const broad =
      Math.sin(x * 0.055 + seed * 1.3) * Math.cos(z * 0.047 - seed * 0.7) * 0.55 +
      Math.sin((x + z) * 0.11 + seed * 0.4) * 0.3;
    const fine = Math.sin(x * 0.31 + seed * 2.1) * Math.cos(z * 0.27 - seed) * 0.08;
    let y = baseY + t * (0.1 + broad + fine) * 0.38;
    const farStart = Math.min(60, Math.max(25, 0.28 * Math.max(outer.maxX - outer.minX, outer.maxZ - outer.minZ)));
    const far = smoothstep(farStart, farStart + 75, d);
    y += far * (0.35 + 0.55 * Math.sin(x * 0.021 + z * 0.017 + seed * 2.2) + 0.25 * Math.cos(z * 0.043 - x * 0.019));
    return y;
  };
}

/** 在原可行走基面外生成真正有起伏、色层、草簇与路延续的室外地面，不修改/覆盖原 mesh，保留其拾取。 */
export function extendOutdoorGround(
  analysis: GroundAnalysis,
  parent: THREE.Object3D,
  options: { groundY: number; hideDuringPick?: THREE.Object3D[] },
): OutdoorGround {
  const { footprint, outer, baseY, terrainSource, roads, groundLikeSet } = analysis;
  const group = new THREE.Group();
  group.name = 'GroundExtensionGroup';
  group.userData.groundExtension = true;

  const corridors: Array<{ rect: GroundRect; topY: number }> = [];
  for (const road of roads) {
    const r = road.rect;
    if (road.axis === 'z') {
      if (r.minZ <= footprint.minZ + 0.25) {
        const rect = { minX: r.minX, maxX: r.maxX, minZ: outer.minZ, maxZ: footprint.minZ };
        if (rect.maxZ - rect.minZ > 0.5) corridors.push({ rect, topY: road.topY });
      }
      if (r.maxZ >= footprint.maxZ - 0.25) {
        const rect = { minX: r.minX, maxX: r.maxX, minZ: footprint.maxZ, maxZ: outer.maxZ };
        if (rect.maxZ - rect.minZ > 0.5) corridors.push({ rect, topY: road.topY });
      }
    } else {
      if (r.minX <= footprint.minX + 0.25) {
        const rect = { minX: outer.minX, maxX: footprint.minX, minZ: r.minZ, maxZ: r.maxZ };
        if (rect.maxX - rect.minX > 0.5) corridors.push({ rect, topY: road.topY });
      }
      if (r.maxX >= footprint.maxX - 0.25) {
        const rect = { minX: footprint.maxX, maxX: outer.maxX, minZ: r.minZ, maxZ: r.maxZ };
        if (rect.maxX - rect.minX > 0.5) corridors.push({ rect, topY: road.topY });
      }
    }
  }

  const seed = hashString(
    `${footprint.minX.toFixed(2)}|${footprint.maxX.toFixed(2)}|${footprint.minZ.toFixed(2)}|${footprint.maxZ.toFixed(2)}|${baseY.toFixed(2)}`,
  ) % 997;
  const terrainHeightAt = makeTerrainHeight(footprint, outer, baseY, seed);
  const inCorridor = (x: number, z: number) => corridors.find((c) => rectContains(c.rect, x, z, -1e-6));

  const srcMat = terrainSource ? firstMaterial(terrainSource.mesh) : undefined;
  let baseColor = terrainSource ? materialColor(srcMat) : new THREE.Color(DEFAULT_GROUND_COLOR);
  const srcStd = srcMat as THREE.MeshStandardMaterial | undefined;
  if (!srcMat || ((srcStd?.map || baseColor.r > 0.82) && baseColor.g > 0.82 && baseColor.b > 0.82)) {
    baseColor = new THREE.Color(DEFAULT_GROUND_COLOR);
  }
  if (terrainSource?.road) baseColor = new THREE.Color(DEFAULT_GROUND_COLOR);
  const tonedBase = baseColor.clone().multiplyScalar(0.85);
  const earthColor = new THREE.Color(EARTH_COLOR);
  const shoulderColor = new THREE.Color(SHOULDER_COLOR);

  const terrainColorAt = (x: number, z: number): THREE.Color => {
    const dFoot = rectDistanceOutside(x, z, footprint);
    let corridorEdge = Infinity;
    for (const c of corridors) corridorEdge = Math.min(corridorEdge, rectDistanceOutside(x, z, c.rect) + (rectContains(c.rect, x, z, -1e-6) ? -1 : 0));
    let col = tonedBase.clone();
    const n1 = valueNoise(x * 0.085 + seed * 0.17, z * 0.085 - seed * 0.29);
    const n2 = valueNoise(x * 0.27 - seed * 0.11, z * 0.27 + seed * 0.41);
    if (n1 > 0.56) col.lerp(earthColor, smoothstep(0.56, 0.84, n1) * 0.3);
    else if (n1 < 0.4) col.lerp(tonedBase.clone().multiplyScalar(0.72), smoothstep(0.4, 0.14, n1) * 0.55);
    col.multiplyScalar(0.93 + 0.12 * n2);
    if (Number.isFinite(corridorEdge) && corridorEdge > -1 && corridorEdge < 1.6) {
      const w = (1 - Math.max(0, corridorEdge) / 1.6) * 0.3;
      col.lerp(shoulderColor, w);
    }
    const seamFade = smoothstep(0, 1.4, dFoot);
    col.lerp(baseColor, 1 - seamFade);
    return col;
  };

  // terrain grid with holes for existing footprint + road continuations
  const extrasX: number[] = [];
  const extrasZ: number[] = [];
  for (const c of corridors) {
    extrasX.push(c.rect.minX, c.rect.maxX);
    extrasZ.push(c.rect.minZ, c.rect.maxZ);
  }
  const xs = buildAxisCoords(footprint.minX, footprint.maxX, outer.minX, outer.maxX, extrasX);
  const zs = buildAxisCoords(footprint.minZ, footprint.maxZ, outer.minZ, outer.maxZ, extrasZ);
  const vertexMap = new Map<number, number>();
  const positions: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  const cols = xs.length;
  const vertexAt = (ix: number, iz: number): number => {
    const key = iz * cols + ix;
    const existing = vertexMap.get(key);
    if (existing !== undefined) return existing;
    const x = xs[ix]!;
    const z = zs[iz]!;
    const y = terrainHeightAt(x, z);
    const col = terrainColorAt(x, z);
    const idx = positions.length / 3;
    positions.push(x, y, z);
    colors.push(col.r, col.g, col.b);
    vertexMap.set(key, idx);
    return idx;
  };
  for (let iz = 0; iz < zs.length - 1; iz++) {
    for (let ix = 0; ix < xs.length - 1; ix++) {
      const x0 = xs[ix]!;
      const x1 = xs[ix + 1]!;
      const z0 = zs[iz]!;
      const z1 = zs[iz + 1]!;
      const cx = (x0 + x1) / 2;
      const cz = (z0 + z1) / 2;
      if (rectContains(footprint, cx, cz, -1e-4)) continue;
      if (corridors.some((c) => rectContains(c.rect, cx, cz, -1e-4))) continue;
      const i00 = vertexAt(ix, iz);
      const i01 = vertexAt(ix, iz + 1);
      const i10 = vertexAt(ix + 1, iz);
      const i11 = vertexAt(ix + 1, iz + 1);
      indices.push(i00, i01, i10, i10, i01, i11);
    }
  }
  const terrainGeom = new THREE.BufferGeometry();
  terrainGeom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  terrainGeom.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  terrainGeom.setIndex(indices);
  terrainGeom.computeVertexNormals();
  terrainGeom.computeBoundingBox();
  terrainGeom.computeBoundingSphere();
  const terrainMat = new THREE.MeshStandardMaterial({
    name: 'GroundExtensionTerrain',
    color: new THREE.Color('#ffffff'),
    vertexColors: true,
    roughness: 0.93,
    metalness: 0,
    envMapIntensity: 0.3,
  });
  const terrain = new THREE.Mesh(terrainGeom, terrainMat);
  terrain.name = 'GroundExtension_Terrain';
  terrain.userData.groundExtension = true;
  terrain.receiveShadow = true;
  terrain.castShadow = false;
  terrain.frustumCulled = false;
  group.add(terrain);

  // road continuation strips, matching original width/material/UV extrapolation and top height
  const roadMeshes: THREE.Mesh[] = [];
  for (const road of roads) {
    const uvMap = road.uvMap;
    const r = road.rect;
    const roadTop = road.topY;
    const srcRMat = firstMaterial(road.mesh);
    let mat: THREE.Material;
    if (srcRMat && (srcRMat as THREE.MeshStandardMaterial).isMeshStandardMaterial) {
      const cloned = (srcRMat as THREE.MeshStandardMaterial).clone();
      cloned.side = THREE.FrontSide;
      if (cloned.map) {
        const mapClone = cloned.map.clone();
        mapClone.wrapS = THREE.RepeatWrapping;
        mapClone.wrapT = THREE.RepeatWrapping;
        mapClone.needsUpdate = true;
        cloned.map = mapClone;
      }
      cloned.polygonOffset = true;
      cloned.polygonOffsetFactor = 0;
      cloned.polygonOffsetUnits = 0;
      mat = cloned;
    } else {
      mat = new THREE.MeshStandardMaterial({
        color: materialColor(srcRMat),
        roughness: 0.85,
        metalness: 0.02,
      });
    }
    const fallbackU = (x: number, z: number): [number, number] => {
      if (road.axis === 'z') return [(x - r.minX) / Math.max(1e-4, r.maxX - r.minX), (z - r.minZ) / Math.max(1e-4, r.maxZ - r.minZ)];
      return [(z - r.minZ) / Math.max(1e-4, r.maxZ - r.minZ), (x - r.minX) / Math.max(1e-4, r.maxX - r.minX)];
    };
    const evalUV = (x: number, z: number): [number, number] => {
      if (!uvMap) return fallbackU(x, z);
      return [uvMap.cu + uvMap.au * (x - uvMap.x0) + uvMap.bu * (z - uvMap.z0), uvMap.cv + uvMap.av * (x - uvMap.x0) + uvMap.bv * (z - uvMap.z0)];
    };
    for (const corridor of corridors) {
      // Only generate the continuation belonging to this road surface (matching axis/width/top).
      const c = corridor.rect;
      const matches =
        Math.abs(corridor.topY - roadTop) < 1e-3 &&
        ((road.axis === 'z' && Math.abs(c.minX - r.minX) < 1e-3 && Math.abs(c.maxX - r.maxX) < 1e-3) ||
          (road.axis === 'x' && Math.abs(c.minZ - r.minZ) < 1e-3 && Math.abs(c.maxZ - r.maxZ) < 1e-3));
      if (!matches) continue;
      const corners: Array<[number, number]> = [
        [c.minX, c.minZ],
        [c.minX, c.maxZ],
        [c.maxX, c.minZ],
        [c.maxX, c.maxZ],
      ];
      const posArr: number[] = [];
      const uvArr: number[] = [];
      for (const [px, pz] of corners) {
        posArr.push(px, roadTop, pz);
        const [u, v] = evalUV(px, pz);
        uvArr.push(u, v);
      }
      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.Float32BufferAttribute(posArr, 3));
      geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvArr, 2));
      geom.setIndex([0, 1, 2, 2, 1, 3]);
      geom.computeVertexNormals();
      geom.computeBoundingBox();
      geom.computeBoundingSphere();
      const strip = new THREE.Mesh(geom, mat);
      strip.name = 'GroundExtension_Road';
      strip.userData.groundExtension = true;
      strip.receiveShadow = true;
      strip.castShadow = false;
      group.add(strip);
      roadMeshes.push(strip);
    }
  }

  // detail geometry: grass tufts + layered surface patches near the staged area
  const rng = mulberry32(hashString(`ground-detail|${seed}|${footprint.minX.toFixed(1)}|${footprint.maxZ.toFixed(1)}`));
  const perimeter = 2 * ((footprint.maxX - footprint.minX) + (footprint.maxZ - footprint.minZ));
  const sampleNearBand = (minOff: number, maxOff: number): [number, number] | null => {
    for (let attempt = 0; attempt < 12; attempt++) {
      const side = rng();
      const t = rng();
      const off = minOff + Math.pow(rng(), 1.4) * (maxOff - minOff);
      let x: number;
      let z: number;
      if (side < 0.35) {
        x = footprint.minX + t * (footprint.maxX - footprint.minX);
        z = footprint.maxZ + off;
      } else if (side < 0.68) {
        x = footprint.minX + t * (footprint.maxX - footprint.minX);
        z = footprint.minZ - off;
      } else if (side < 0.84) {
        x = footprint.maxX + off;
        z = footprint.minZ + t * (footprint.maxZ - footprint.minZ);
      } else {
        x = footprint.minX - off;
        z = footprint.minZ + t * (footprint.maxZ - footprint.minZ);
      }
      if (rectContains(footprint, x, z, -0.05)) continue;
      if (inCorridor(x, z)) continue;
      if (perimeter <= 0) continue;
      return [x, z];
    }
    return null;
  };

  const tuftPos: number[] = [];
  const tuftCol: number[] = [];
  const tuftNorm: number[] = [];
  const tuftCount = 100;
  for (let i = 0; i < tuftCount; i++) {
    const pt = sampleNearBand(0.45, 9.5);
    if (!pt) continue;
    const [bx, bz] = pt;
    const baseYAt = terrainHeightAt(bx, bz);
    const blades = 4 + Math.floor(rng() * 3);
    for (let b = 0; b < blades; b++) {
      const ang = rng() * Math.PI * 2;
      const off = rng() * 0.1;
      const x = bx + Math.cos(ang) * off;
      const z = bz + Math.sin(ang) * off;
      const h = 0.05 + rng() * 0.1;
      const yaw = rng() * Math.PI;
      const halfW = 0.012 + rng() * 0.016;
      const wx = Math.cos(yaw) * halfW;
      const wz = Math.sin(yaw) * halfW;
      const lean = (rng() - 0.5) * 0.18;
      const y = terrainHeightAt(x, z);
      const bl = [x - wx, y + 0.001, z - wz];
      const br = [x + wx, y + 0.001, z + wz];
      const tip = [x + lean, y + h, z + lean * 0.6];
      const shade = 0.72 + rng() * 0.32;
      const cr = tonedBase.r * shade;
      const cg = tonedBase.g * shade;
      const cb = tonedBase.b * shade;
      const n = new THREE.Vector3(lean * 0.8, 1, 0.18).normalize();
      for (const tri of [
        [bl, br, tip],
        [br, bl, tip],
      ]) {
        for (const v of tri) {
          tuftPos.push(v[0]!, v[1]!, v[2]!);
          tuftCol.push(cr, cg, cb);
          tuftNorm.push(n.x, n.y, n.z);
        }
      }
    }
  }
  if (tuftPos.length > 0) {
    const tuftGeom = new THREE.BufferGeometry();
    tuftGeom.setAttribute('position', new THREE.Float32BufferAttribute(tuftPos, 3));
    tuftGeom.setAttribute('color', new THREE.Float32BufferAttribute(tuftCol, 3));
    tuftGeom.setAttribute('normal', new THREE.Float32BufferAttribute(tuftNorm, 3));
    tuftGeom.computeBoundingSphere();
    const tuftMat = new THREE.MeshStandardMaterial({
      name: 'GroundExtensionTufts',
      color: new THREE.Color('#ffffff'),
      vertexColors: true,
      roughness: 1,
      metalness: 0,
      envMapIntensity: 0.25,
      side: THREE.FrontSide,
    });
    const tufts = new THREE.Mesh(tuftGeom, tuftMat);
    tufts.name = 'GroundExtension_Tufts';
    tufts.userData.groundExtension = true;
    tufts.receiveShadow = true;
    tufts.castShadow = false;
    tufts.frustumCulled = false;
    group.add(tufts);
  }

  const patchPos: number[] = [];
  const patchCol: number[] = [];
  const patchNorm: number[] = [];
  for (let i = 0; i < 18; i++) {
    const pt = sampleNearBand(0.35, 8);
    if (!pt) continue;
    const [cx0, cz0] = pt;
    const cy = terrainHeightAt(cx0, cz0) + 0.006;
    const radius = 0.24 + rng() * 0.55;
    const sides = 6;
    const rot = rng() * Math.PI * 2;
    const tone = rng();
    const col = tonedBase.clone().lerp(tone > 0.5 ? earthColor : tonedBase.clone().multiplyScalar(0.68), 0.18 + rng() * 0.2);
    const ring: Array<[number, number, number]> = [];
    for (let s = 0; s < sides; s++) {
      const a = rot + (s / sides) * Math.PI * 2;
      const r = radius * (0.72 + rng() * 0.4);
      const px = cx0 + Math.cos(a) * r;
      const pz = cz0 + Math.sin(a) * r;
      ring.push([px, terrainHeightAt(px, pz) + 0.006, pz]);
    }
    for (let s = 0; s < sides; s++) {
      const p1 = ring[s]!;
      const p2 = ring[(s + 1) % sides]!;
      for (const v of [[cx0, cy, cz0], p1, p2] as Array<[number, number, number]>) {
        patchPos.push(v[0], v[1], v[2]);
        patchCol.push(col.r, col.g, col.b);
        patchNorm.push(0, 1, 0);
      }
    }
  }
  if (patchPos.length > 0) {
    const patchGeom = new THREE.BufferGeometry();
    patchGeom.setAttribute('position', new THREE.Float32BufferAttribute(patchPos, 3));
    patchGeom.setAttribute('color', new THREE.Float32BufferAttribute(patchCol, 3));
    patchGeom.setAttribute('normal', new THREE.Float32BufferAttribute(patchNorm, 3));
    patchGeom.computeBoundingSphere();
    const patchMat = new THREE.MeshStandardMaterial({
      name: 'GroundExtensionPatches',
      color: new THREE.Color('#ffffff'),
      vertexColors: true,
      roughness: 1,
      metalness: 0,
      envMapIntensity: 0.25,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -2,
      side: THREE.FrontSide,
    });
    const patches = new THREE.Mesh(patchGeom, patchMat);
    patches.name = 'GroundExtension_Patches';
    patches.userData.groundExtension = true;
    patches.receiveShadow = true;
    patches.castShadow = false;
    patches.frustumCulled = false;
    group.add(patches);
  }

  parent.add(group);
  group.updateMatrixWorld(true);
  const addedMeshes: THREE.Mesh[] = [];
  group.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) addedMeshes.push(o as THREE.Mesh);
  });
  options.hideDuringPick?.push(group);

  const raycaster = new THREE.Raycaster();
  const down = new THREE.Vector3(0, -1, 0);
  const origin = new THREE.Vector3();
  const groundMeshes = analysis.surfaces.map((s) => s.mesh);
  const maxSurfaceTop = Math.max(...analysis.surfaces.map((s) => s.topY), baseY);

  const heightAt = (x: number, z: number, fallback: number): number => {
    // highest authored walkable surface at (x,z)
    origin.set(x, maxSurfaceTop + 4, z);
    raycaster.set(origin, down);
    raycaster.near = 0;
    raycaster.far = 12;
    const hits = raycaster.intersectObjects(groundMeshes, false);
    for (const hit of hits) {
      if (hit.point.y <= maxSurfaceTop + 0.75 && hit.point.y >= Math.min(fallback, baseY) - 1.5) return hit.point.y;
    }
    // continuation road corridors
    for (const c of corridors) {
      if (rectContains(c.rect, x, z, -1e-6) || (x >= c.rect.minX - 1e-6 && x <= c.rect.maxX + 1e-6 && z >= c.rect.minZ - 1e-6 && z <= c.rect.maxZ + 1e-6)) {
        return c.topY;
      }
    }
    // extended terrain within outer coverage
    if (x >= outer.minX && x <= outer.maxX && z >= outer.minZ && z <= outer.maxZ) {
      if (!rectContains(footprint, x, z, -1e-6)) return terrainHeightAt(x, z);
    }
    return fallback;
  };

  return {
    group,
    analysis,
    groundLikeSet,
    addedMeshes,
    corridors,
    terrainHeightAt,
    heightAt,
  };
}

/** 兼容旧调用：地平线外延+遮挡盒过滤后的统一入口。 */
export function buildOutdoorGround(
  root: THREE.Object3D,
  parent: THREE.Object3D,
  options: { groundY: number; hideDuringPick?: THREE.Object3D[] },
): OutdoorGround | null {
  const analysis = analyzeOutdoorGround(root, options.groundY);
  if (!analysis) return null;
  return extendOutdoorGround(analysis, parent, options);
}

/** 收集静态遮挡盒：排除可行走地面/薄板/延展地面，去重被大楼包含的内部小盒并按体积优先截断，避免整楼被漏掉。 */
export function collectOccluderBoxes(
  scene: THREE.Object3D,
  options: { groundLikeSet?: Set<THREE.Mesh>; groundY: number; limit?: number; extensionGroup?: THREE.Object3D },
): OccluderBox[] {
  const limit = options.limit ?? 180;
  const groundLike = options.groundLikeSet ?? new Set<THREE.Mesh>();
  const candidates: Array<{ box: OccluderBox; volume: number }> = [];
  scene.updateMatrixWorld(true);
  scene.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.visible) return;
    if (mesh.name.startsWith('GroundExtension') || mesh.userData?.groundExtension) return;
    if (groundLike.has(mesh)) return;
    const role = (mesh.name || '').toLowerCase();
    if (role.includes('video_screen') || role.endsWith('__role_light')) return;
    const bb = new THREE.Box3().setFromObject(mesh);
    if (bb.isEmpty()) return;
    const sz = bb.getSize(new THREE.Vector3());
    if (sz.y < 0.2) return;
    if (sz.x < 0.22 && sz.z < 0.22) return;
    const area = sz.x * sz.z;
    const minHoriz = Math.min(sz.x, sz.z);
    if (area >= 0.8 && sz.y <= Math.max(0.35, 0.12 * minHoriz) && bb.max.y <= options.groundY + 1.0) return;
    if (area > 120 && sz.y < 1.5 && bb.max.y <= options.groundY + 0.8) return;
    if (sz.x > 60 && sz.z > 60) return;
    const box: OccluderBox = { min: [bb.min.x, bb.min.y, bb.min.z], max: [bb.max.x, bb.max.y, bb.max.z] };
    candidates.push({ box, volume: sz.x * sz.y * sz.z });
  });
  candidates.sort((a, b) => b.volume - a.volume);
  const kept: OccluderBox[] = [];
  const contained = (outer: OccluderBox, inner: OccluderBox, tol = 0.08) =>
    outer.min[0] - tol <= inner.min[0] &&
    outer.min[1] - tol <= inner.min[1] &&
    outer.min[2] - tol <= inner.min[2] &&
    outer.max[0] + tol >= inner.max[0] &&
    outer.max[1] + tol >= inner.max[1] &&
    outer.max[2] + tol >= inner.max[2];
  for (const cand of candidates) {
    if (kept.length >= limit) break;
    if (kept.some((k) => contained(k, cand.box))) continue;
    kept.push(cand.box);
  }
  return kept;
}
