import * as THREE from 'three';
import { inferSpinAxisFromBoxSize, rotorKindFromActorAxis } from './stage-rig.js';
import { BRISTLE_TUFT_TOKENS } from './brush-geometry.js';

export type AssemblyFitMove = {
  group: string;
  kind: 'front-panel' | 'rotor-mount' | 'brush-ground';
  translation: [number, number, number];
  rotationDeg: number;
  layerShifts: number;
  /** brush-ground：仅刷丝几何沿局部 +Y 轴向延长比例（根部/刷盘位置不动）。 */
  axialScale?: number;
  /** brush-ground：拟合后刷尖最低点相对轮底支撑平面的误差（米）。 */
  groundErrorM?: number;
};

export type AssemblyFitSummary = {
  applied: boolean;
  alreadyFitted: boolean;
  prop: boolean;
  shell?: string;
  moves: AssemblyFitMove[];
};

const FIT_MARK = 'vmakerPropAssemblyFit';
const FRONT_PANEL_TOKENS = /前脸|前面板|前面罩|面板|正面|显示屏|屏幕|玻璃|灯具|灯罩|灯条|灯带|透镜|镜头|发光|face|front|panel|glass|screen|display|lamp|light|lens|optic|emitter/i;
const BACKING_TOKENS = /背板|底板|基板|后盖|背壳|backing|backplate|backer/i;
const FRAME_TOKENS = /眼框|边框|框圈|框体|框架|frame|bezel|rim|surround|ring/i;
const GLASS_TOKENS = /玻璃|透明|镜片|glass|transparent|lens|screen|display/i;
const LIGHT_TOKENS = /发光|灯|light|lamp|emitter|led/i;
const SHELL_TOKENS = /外壳|壳体|机身|主体|机壳|shell|body|casing|housing/i;

interface FitContext {
  root: THREE.Object3D;
  vertexCache: Map<THREE.Mesh, Float32Array>;
  boxCache: Map<THREE.Mesh, THREE.Box3>;
  rootBox: THREE.Box3;
  rootDiag: number;
  clearance: number;
  layerGap: number;
}

function roleOf(name: string): string {
  const m = /__role_([a-z_]+)$/.exec(name || '');
  return m ? m[1]! : '';
}

function cleanMeshName(name: string): string {
  return (name || '').replace(/__role_[a-z_]+$/, '');
}

function materialOf(mesh: THREE.Mesh): THREE.MeshStandardMaterial | undefined {
  const m = mesh.material as THREE.MeshStandardMaterial | THREE.MeshStandardMaterial[] | undefined;
  if (Array.isArray(m)) return m[0];
  return m;
}

function isEmissiveMesh(mesh: THREE.Mesh): boolean {
  if (roleOf(mesh.name) === 'light') return true;
  const mat = materialOf(mesh) as (THREE.MeshStandardMaterial & { emissive?: THREE.Color }) | undefined;
  if (mat && mat.emissive && mat.emissive.getHex() !== 0) return true;
  return LIGHT_TOKENS.test(cleanMeshName(mesh.name));
}

function isTransparentMesh(mesh: THREE.Mesh): boolean {
  const name = cleanMeshName(mesh.name);
  if (BACKING_TOKENS.test(name)) return false;
  const mat = materialOf(mesh) as (THREE.MeshStandardMaterial & { transmission?: number; transparent?: boolean; opacity?: number }) | undefined;
  if (mat) {
    if (typeof mat.transmission === 'number' && mat.transmission > 0.05) return true;
    if (mat.transparent === true) return true;
    if (typeof mat.opacity === 'number' && mat.opacity < 0.98) return true;
  }
  return GLASS_TOKENS.test(name);
}

function collectMeshes(node: THREE.Object3D): THREE.Mesh[] {
  const out: THREE.Mesh[] = [];
  node.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) out.push(obj as THREE.Mesh);
  });
  return out;
}

function worldVertices(ctx: FitContext, mesh: THREE.Mesh): Float32Array {
  const hit = ctx.vertexCache.get(mesh);
  if (hit) return hit;
  const pos = mesh.geometry.getAttribute('position');
  if (!pos) {
    const empty = new Float32Array(0);
    ctx.vertexCache.set(mesh, empty);
    return empty;
  }
  const arr = new Float32Array(pos.count * 3);
  mesh.updateWorldMatrix(true, false);
  const m = mesh.matrixWorld;
  const v = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) {
    v.set(pos.getX(i), pos.getY(i), pos.getZ(i)).applyMatrix4(m);
    arr[i * 3] = v.x;
    arr[i * 3 + 1] = v.y;
    arr[i * 3 + 2] = v.z;
  }
  ctx.vertexCache.set(mesh, arr);
  return arr;
}

function boxOfMesh(ctx: FitContext, mesh: THREE.Mesh): THREE.Box3 {
  const cached = ctx.boxCache.get(mesh);
  if (cached) return cached;
  const arr = ctx.vertexCache.get(mesh) ?? worldVertices(ctx, mesh);
  const box = new THREE.Box3();
  const v = new THREE.Vector3();
  for (let i = 0; i < arr.length; i += 3) {
    v.set(arr[i]!, arr[i + 1]!, arr[i + 2]!);
    box.expandByPoint(v);
  }
  ctx.boxCache.set(mesh, box);
  return box;
}

function boxOfMeshes(ctx: FitContext, meshes: THREE.Mesh[]): THREE.Box3 {
  const box = new THREE.Box3();
  for (const mesh of meshes) box.union(boxOfMesh(ctx, mesh));
  return box;
}

function insideBoxFraction(ctx: FitContext, meshes: THREE.Mesh[], box: THREE.Box3, maxSamples = 900): number {
  const eps = Math.max(1e-5, ctx.rootDiag * 1e-4);
  let total = 0;
  let inside = 0;
  const counts = meshes.map((m) => worldVertices(ctx, m).length / 3);
  const sum = counts.reduce((a, b) => a + b, 0);
  if (sum === 0) return 0;
  for (let mi = 0; mi < meshes.length; mi++) {
    const arr = worldVertices(ctx, meshes[mi]!);
    const n = counts[mi]!;
    const take = Math.max(1, Math.min(n, Math.max(8, Math.floor((maxSamples * n) / sum))));
    const step = n / take;
    for (let k = 0; k < take; k++) {
      const idx = Math.min(n - 1, Math.floor((k + 0.5) * step)) * 3;
      const x = arr[idx]!;
      const y = arr[idx + 1]!;
      const z = arr[idx + 2]!;
      total++;
      if (
        x >= box.min.x - eps &&
        x <= box.max.x + eps &&
        y >= box.min.y - eps &&
        y <= box.max.y + eps &&
        z >= box.min.z - eps &&
        z <= box.max.z + eps
      ) {
        inside++;
      }
    }
  }
  return total > 0 ? inside / total : 0;
}

function thinAxisWorld(mesh: THREE.Mesh): THREE.Vector3 | null {
  mesh.geometry.computeBoundingBox();
  const box = mesh.geometry.boundingBox;
  if (!box) return null;
  const size = box.getSize(new THREE.Vector3());
  if (!(size.x > 0 && size.y > 0 && size.z > 0)) return null;
  const axis = inferSpinAxisFromBoxSize([size.x, size.y, size.z]);
  return new THREE.Vector3(axis[0], axis[1], axis[2]).transformDirection(mesh.matrixWorld).normalize();
}

/** 收集组内真实转子枢轴：父组带 role=rotor 时整组为一个绕局部 +Y 的枢轴，剪枝子件避免重复计算。 */
function collectRotorPivots(node: THREE.Object3D, out: THREE.Object3D[] = []): THREE.Object3D[] {
  if (roleOf(node.name) === 'rotor') {
    out.push(node);
    return out;
  }
  for (const child of node.children) collectRotorPivots(child, out);
  return out;
}

function rotorPivotAxisWorld(node: THREE.Object3D): THREE.Vector3 | null {
  const mesh = node as THREE.Mesh;
  if (mesh.isMesh) return thinAxisWorld(mesh);
  node.updateWorldMatrix(true, false);
  return new THREE.Vector3(0, 1, 0).transformDirection(node.matrixWorld).normalize();
}

function semanticNameOf(node: THREE.Object3D, stopAt: THREE.Object3D): string {
  const parts: string[] = [];
  let cur: THREE.Object3D | null = node;
  while (cur && cur !== stopAt) {
    const nm = cleanMeshName(cur.name || '').replace(/^Group__/, '').trim();
    if (nm) parts.push(nm);
    cur = cur.parent;
  }
  return parts.join(' ');
}

function plateAreaLocal(mesh: THREE.Mesh): number {
  mesh.geometry.computeBoundingBox();
  const box = mesh.geometry.boundingBox;
  if (!box) return 0;
  const s = box.getSize(new THREE.Vector3()).toArray().sort((a, b) => b - a);
  return (s[0] ?? 0) * (s[1] ?? 0);
}

function isThinPlate(mesh: THREE.Mesh): boolean {
  mesh.geometry.computeBoundingBox();
  const box = mesh.geometry.boundingBox;
  if (!box) return false;
  const s = box.getSize(new THREE.Vector3()).toArray().sort((a, b) => b - a);
  if (!(s[0]! > 0 && s[1]! > 0)) return false;
  return s[2]! / Math.max(1e-9, s[1]!) < 0.28 && s[0]! * s[1]! > 0;
}

function buildWorldTriangles(mesh: THREE.Mesh): Float32Array {
  const geom = mesh.geometry;
  const pos = geom.getAttribute('position');
  const index = geom.getIndex();
  const triCount = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);
  const out = new Float32Array(triCount * 9);
  mesh.updateWorldMatrix(true, false);
  const m = mesh.matrixWorld;
  const v = new THREE.Vector3();
  let o = 0;
  for (let t = 0; t < triCount; t++) {
    for (let k = 0; k < 3; k++) {
      const vi = index ? index.getX(t * 3 + k) : t * 3 + k;
      v.set(pos.getX(vi), pos.getY(vi), pos.getZ(vi)).applyMatrix4(m);
      out[o++] = v.x;
      out[o++] = v.y;
      out[o++] = v.z;
    }
  }
  return out;
}

function raycastTriangles(
  tris: Float32Array,
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  tMin = 1e-5,
): number | null {
  let best: number | null = null;
  for (let i = 0; i < tris.length; i += 9) {
    const ax = tris[i]!, ay = tris[i + 1]!, az = tris[i + 2]!;
    const e1x = tris[i + 3]! - ax, e1y = tris[i + 4]! - ay, e1z = tris[i + 5]! - az;
    const e2x = tris[i + 6]! - ax, e2y = tris[i + 7]! - ay, e2z = tris[i + 8]! - az;
    const px = dy * e2z - dz * e2y;
    const py = dz * e2x - dx * e2z;
    const pz = dx * e2y - dy * e2x;
    const det = e1x * px + e1y * py + e1z * pz;
    if (Math.abs(det) < 1e-12) continue;
    const inv = 1 / det;
    const tx = ox - ax, ty = oy - ay, tz = oz - az;
    const u = (tx * px + ty * py + tz * pz) * inv;
    if (u < -1e-7 || u > 1 + 1e-7) continue;
    const qx = ty * e1z - tz * e1y;
    const qy = tz * e1x - tx * e1z;
    const qz = tx * e1y - ty * e1x;
    const v = (dx * qx + dy * qy + dz * qz) * inv;
    if (v < -1e-7 || u + v > 1 + 1e-7) continue;
    const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
    if (t > tMin && (best === null || t < best)) best = t;
  }
  return best;
}

function perpendicularBasis(axis: THREE.Vector3): { u: THREE.Vector3; w: THREE.Vector3 } {
  const helper = Math.abs(axis.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
  const u = new THREE.Vector3().crossVectors(helper, axis).normalize();
  const w = new THREE.Vector3().crossVectors(axis, u).normalize();
  return { u, w };
}

function collectSamples(ctx: FitContext, meshes: THREE.Mesh[], budget: number): THREE.Vector3[] {
  const counts = meshes.map((m) => Math.floor(worldVertices(ctx, m).length / 3));
  const total = counts.reduce((a, b) => a + b, 0);
  if (total === 0) return [];
  const out: THREE.Vector3[] = [];
  for (let mi = 0; mi < meshes.length; mi++) {
    const arr = worldVertices(ctx, meshes[mi]!);
    const n = counts[mi]!;
    if (n === 0) continue;
    const take = Math.max(8, Math.min(n, Math.floor((budget * n) / total)));
    const pickIdx = new Set<number>();
    if (n <= take) {
      for (let i = 0; i < n; i++) pickIdx.add(i);
    } else {
      const step = n / take;
      for (let k = 0; k < take; k++) pickIdx.add(Math.min(n - 1, Math.floor((k + 0.5) * step)));
      let minX = 0, maxX = 0, minY = 0, maxY = 0, minZ = 0, maxZ = 0;
      for (let i = 1; i < n; i++) {
        if (arr[i * 3]! < arr[minX * 3]!) minX = i;
        if (arr[i * 3]! > arr[maxX * 3]!) maxX = i;
        if (arr[i * 3 + 1]! < arr[minY * 3 + 1]!) minY = i;
        if (arr[i * 3 + 1]! > arr[maxY * 3 + 1]!) maxY = i;
        if (arr[i * 3 + 2]! < arr[minZ * 3 + 2]!) minZ = i;
        if (arr[i * 3 + 2]! > arr[maxZ * 3 + 2]!) maxZ = i;
      }
      for (const idx of [minX, maxX, minY, maxY, minZ, maxZ]) pickIdx.add(idx);
    }
    for (const idx of pickIdx) {
      out.push(new THREE.Vector3(arr[idx * 3]!, arr[idx * 3 + 1]!, arr[idx * 3 + 2]!));
    }
  }
  return out;
}

function solve3(m: number[][], b: number[]): number[] | null {
  const a = [
    [m[0]![0]!, m[0]![1]!, m[0]![2]!, b[0]!],
    [m[1]![0]!, m[1]![1]!, m[1]![2]!, b[1]!],
    [m[2]![0]!, m[2]![1]!, m[2]![2]!, b[2]!],
  ];
  for (let col = 0; col < 3; col++) {
    let pivot = col;
    for (let r = col + 1; r < 3; r++) if (Math.abs(a[r]![col]!) > Math.abs(a[pivot]![col]!)) pivot = r;
    if (Math.abs(a[pivot]![col]!) < 1e-12) return null;
    if (pivot !== col) {
      const tmp = a[col]!;
      a[col] = a[pivot]!;
      a[pivot] = tmp;
    }
    const pv = a[col]![col]!;
    for (let c = col; c < 4; c++) a[col]![c] = a[col]![c]! / pv;
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const f = a[r]![col]!;
      if (f === 0) continue;
      for (let c = col; c < 4; c++) a[r]![c] = a[r]![c]! - f * a[col]![c]!;
    }
  }
  return [a[0]![3]!, a[1]![3]!, a[2]![3]!];
}

function applyWorldMatrixDelta(obj: THREE.Object3D, worldDelta: THREE.Matrix4): void {
  obj.updateWorldMatrix(true, false);
  const desired = new THREE.Matrix4().multiplyMatrices(worldDelta, obj.matrixWorld);
  let local = desired;
  if (obj.parent) {
    const invParent = new THREE.Matrix4().copy(obj.parent.matrixWorld).invert();
    local = new THREE.Matrix4().multiplyMatrices(invParent, desired);
  }
  local.decompose(obj.position, obj.quaternion, obj.scale);
  obj.updateMatrixWorld(true);
}

function translationMatrix(delta: THREE.Vector3): THREE.Matrix4 {
  return new THREE.Matrix4().makeTranslation(delta.x, delta.y, delta.z);
}

function invalidateVertices(ctx: FitContext, meshes?: THREE.Mesh[]): void {
  if (!meshes) {
    ctx.vertexCache.clear();
    ctx.boxCache.clear();
    return;
  }
  for (const mesh of meshes) {
    ctx.vertexCache.delete(mesh);
    ctx.boxCache.delete(mesh);
  }
}

function layerRank(mesh: THREE.Mesh): number {
  const name = cleanMeshName(mesh.name);
  if (BACKING_TOKENS.test(name)) return 0;
  if (isEmissiveMesh(mesh)) return 3;
  if (FRAME_TOKENS.test(name)) return 2;
  if (isTransparentMesh(mesh) || GLASS_TOKENS.test(name)) return 1;
  return 0;
}

function ensureLayerVisibility(
  ctx: FitContext,
  meshes: THREE.Mesh[],
  normal: THREE.Vector3,
  rAxis: THREE.Vector3,
  uAxis: THREE.Vector3,
): number {
  type Layer = {
    mesh: THREE.Mesh;
    rank: number;
    minD: number;
    maxD: number;
    uMin: number;
    uMax: number;
    wMin: number;
    wMax: number;
    widthU: number;
    widthW: number;
  };
  const layers: Layer[] = [];
  for (const mesh of meshes) {
    const arr = worldVertices(ctx, mesh);
    if (arr.length === 0) continue;
    let minD = Infinity, maxD = -Infinity, uMin = Infinity, uMax = -Infinity, wMin = Infinity, wMax = -Infinity;
    for (let i = 0; i < arr.length; i += 3) {
      const x = arr[i]!, y = arr[i + 1]!, z = arr[i + 2]!;
      const d = x * normal.x + y * normal.y + z * normal.z;
      const u = x * rAxis.x + y * rAxis.y + z * rAxis.z;
      const w = x * uAxis.x + y * uAxis.y + z * uAxis.z;
      if (d < minD) minD = d;
      if (d > maxD) maxD = d;
      if (u < uMin) uMin = u;
      if (u > uMax) uMax = u;
      if (w < wMin) wMin = w;
      if (w > wMax) wMax = w;
    }
    layers.push({ mesh, rank: layerRank(mesh), minD, maxD, uMin, uMax, wMin, wMax, widthU: uMax - uMin, widthW: wMax - wMin });
  }
  layers.sort((a, b) => a.rank - b.rank || a.maxD - b.maxD);
  let shifts = 0;
  for (let i = 0; i < layers.length; i++) {
    const upper = layers[i]!;
    let target = -Infinity;
    for (let j = 0; j < i; j++) {
      const lower = layers[j]!;
      if (lower.rank >= upper.rank) continue;
      const overlapU = Math.min(upper.uMax, lower.uMax) - Math.max(upper.uMin, lower.uMin);
      const overlapW = Math.min(upper.wMax, lower.wMax) - Math.max(upper.wMin, lower.wMin);
      const needU = Math.max(1e-5, 0.02 * Math.min(upper.widthU, lower.widthU));
      const needW = Math.max(1e-5, 0.02 * Math.min(upper.widthW, lower.widthW));
      if (overlapU <= needU || overlapW <= needW) continue;
      target = Math.max(target, lower.maxD + ctx.layerGap);
    }
    if (Number.isFinite(target) && upper.maxD < target) {
      const shift = target - upper.maxD;
      const delta = normal.clone().multiplyScalar(shift);
      applyWorldMatrixDelta(upper.mesh, translationMatrix(delta));
      upper.minD += shift;
      upper.maxD += shift;
      invalidateVertices(ctx, [upper.mesh]);
      shifts++;
    }
  }
  return shifts;
}

function fitPanelGroup(
  ctx: FitContext,
  group: THREE.Object3D,
  meshes: THREE.Mesh[],
  shellMesh: THREE.Mesh,
  shellTris: Float32Array,
  shellBox: THREE.Box3,
  shellCenter: THREE.Vector3,
): { move: AssemblyFitMove | null; frontAxis?: THREE.Vector3 } {
  const groupBox = boxOfMeshes(ctx, meshes);
  const groupCenter = groupBox.getCenter(new THREE.Vector3());
  const outwardHint = groupCenter.clone().sub(shellCenter);
  outwardHint.y = 0;
  if (outwardHint.lengthSq() < 1e-8) return { move: null };
  outwardHint.normalize();

  const plates = meshes.filter((m) => isThinPlate(m)).sort((a, b) => plateAreaLocal(b) - plateAreaLocal(a));
  let currentNormal: THREE.Vector3 | null = null;
  for (const plate of plates) {
    const n = thinAxisWorld(plate);
    if (!n) continue;
    if (n.dot(outwardHint) < 0) n.negate();
    const horizontal = Math.hypot(n.x, n.z);
    if (horizontal >= 0.35) {
      currentNormal = n;
      break;
    }
  }
  if (!currentNormal) {
    currentNormal = new THREE.Vector3(outwardHint.x, 0, outwardHint.z).normalize();
  }
  const F = new THREE.Vector3(currentNormal.x, 0, currentNormal.z);
  if (F.lengthSq() < 1e-8) return { move: null };
  F.normalize();
  const R0 = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), F).normalize();
  const Y = new THREE.Vector3(0, 1, 0);

  const triSamples = collectSamples(ctx, meshes, 600);
  const foot = { uMin: Infinity, uMax: -Infinity, vMin: Infinity, vMax: -Infinity };
  for (const p of triSamples) {
    const u = p.x * R0.x + p.y * R0.y + p.z * R0.z;
    const v = p.y;
    if (u < foot.uMin) foot.uMin = u;
    if (u > foot.uMax) foot.uMax = u;
    if (v < foot.vMin) foot.vMin = v;
    if (v > foot.vMax) foot.vMax = v;
  }
  const margin = Math.max(0.002, 0.03 * Math.max(foot.uMax - foot.uMin, foot.vMax - foot.vMin));
  foot.uMin -= margin;
  foot.uMax += margin;
  foot.vMin -= margin * 0.5;
  foot.vMax += margin * 0.5;

  let farF = -Infinity;
  const shellVerts = worldVertices(ctx, shellMesh);
  for (let i = 0; i < shellVerts.length; i += 3) {
    const d = shellVerts[i]! * F.x + shellVerts[i + 1]! * F.y + shellVerts[i + 2]! * F.z;
    if (d > farF) farF = d;
  }
  farF += Math.max(0.5, ctx.rootDiag);

  const hits: THREE.Vector3[] = [];
  const nx = 9;
  const ny = 7;
  for (let ix = 0; ix < nx; ix++) {
    const u = foot.uMin + ((ix + 0.5) / nx) * (foot.uMax - foot.uMin);
    for (let iy = 0; iy < ny; iy++) {
      const v = foot.vMin + ((iy + 0.5) / ny) * (foot.vMax - foot.vMin);
      const ox = R0.x * u + Y.x * v + F.x * farF;
      const oy = R0.y * u + Y.y * v + F.y * farF;
      const oz = R0.z * u + Y.z * v + F.z * farF;
      const t = raycastTriangles(shellTris, ox, oy, oz, -F.x, -F.y, -F.z);
      if (t === null) continue;
      hits.push(new THREE.Vector3(ox - F.x * t, oy - F.y * t, oz - F.z * t));
    }
  }

  let targetNormal = F.clone();
  if (hits.length >= 3) {
    let suu = 0, suv = 0, su = 0, svv = 0, sv = 0, sn = 0, suw = 0, svw = 0, sw = 0;
    for (const h of hits) {
      const u = h.x * R0.x + h.y * R0.y + h.z * R0.z;
      const v = h.y;
      const w = h.x * F.x + h.y * F.y + h.z * F.z;
      suu += u * u; suv += u * v; su += u; svv += v * v; sv += v; sn += 1;
      suw += u * w; svw += v * w; sw += w;
    }
    const solved = solve3([[suu, suv, su], [suv, svv, sv], [su, sv, sn]], [suw, svw, sw]);
    if (solved) {
      const n = new THREE.Vector3(
        R0.x * -solved[0]! + Y.x * -solved[1]! + F.x,
        R0.y * -solved[0]! + Y.y * -solved[1]! + F.y,
        R0.z * -solved[0]! + Y.z * -solved[1]! + F.z,
      ).normalize();
      if (Number.isFinite(n.length()) && n.dot(F) > 0.35) targetNormal = n;
    }
  }

  const triCount = Math.max(1, Math.floor(shellTris.length / 9));
  const sampleBudget = Math.max(120, Math.min(1600, Math.floor(1_200_000 / triCount)));
  const samples = collectSamples(ctx, meshes, sampleBudget);
  if (samples.length === 0) return { move: null, frontAxis: F };

  const centroid = new THREE.Vector3();
  for (const s of samples) centroid.add(s);
  centroid.multiplyScalar(1 / samples.length);

  const align = new THREE.Quaternion().setFromUnitVectors(currentNormal, targetNormal);
  const angleRad = 2 * Math.acos(Math.min(1, Math.max(-1, Math.abs(align.w))));
  const rotationDeg = (angleRad * 180) / Math.PI;
  const rotAround = new THREE.Matrix4()
    .makeTranslation(centroid.x, centroid.y, centroid.z)
    .multiply(new THREE.Matrix4().makeRotationFromQuaternion(align))
    .multiply(new THREE.Matrix4().makeTranslation(-centroid.x, -centroid.y, -centroid.z))
    .clone();

  const r1 = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), targetNormal);
  if (r1.lengthSq() < 1e-8) r1.copy(R0);
  r1.normalize();
  const u1 = new THREE.Vector3().crossVectors(targetNormal, r1).normalize();

  let farN = -Infinity;
  for (let i = 0; i < shellVerts.length; i += 3) {
    const d = shellVerts[i]! * targetNormal.x + shellVerts[i + 1]! * targetNormal.y + shellVerts[i + 2]! * targetNormal.z;
    if (d > farN) farN = d;
  }
  farN += Math.max(0.5, ctx.rootDiag);

  let delta = 0;
  const rotated = new THREE.Vector3();
  for (const s of samples) {
    rotated.copy(s).applyMatrix4(rotAround);
    const u = rotated.x * r1.x + rotated.y * r1.y + rotated.z * r1.z;
    const w = rotated.x * u1.x + rotated.y * u1.y + rotated.z * u1.z;
    const ox = r1.x * u + u1.x * w + targetNormal.x * farN;
    const oy = r1.y * u + u1.y * w + targetNormal.y * farN;
    const oz = r1.z * u + u1.z * w + targetNormal.z * farN;
    const t = raycastTriangles(shellTris, ox, oy, oz, -targetNormal.x, -targetNormal.y, -targetNormal.z);
    if (t === null) continue;
    const hx = ox - targetNormal.x * t;
    const hy = oy - targetNormal.y * t;
    const hz = oz - targetNormal.z * t;
    const shellDepth = hx * targetNormal.x + hy * targetNormal.y + hz * targetNormal.z;
    const vDepth = rotated.x * targetNormal.x + rotated.y * targetNormal.y + rotated.z * targetNormal.z;
    const need = shellDepth + ctx.clearance - vDepth;
    if (need > delta) delta = need;
  }
  if (delta < 0.0002) delta = 0;

  const shiftVec = targetNormal.clone().multiplyScalar(delta);
  const total = new THREE.Matrix4().multiplyMatrices(translationMatrix(shiftVec), rotAround);
  if (rotationDeg > 0.05 || delta > 0) {
    applyWorldMatrixDelta(group, total);
    invalidateVertices(ctx, meshes);
  }
  const layerShifts = ensureLayerVisibility(ctx, meshes, targetNormal, r1, u1);
  const applied = rotationDeg > 0.05 || delta > 0 || layerShifts > 0;
  if (!applied) return { move: null, frontAxis: F };
  return {
    move: {
      group: group.name || 'panel',
      kind: 'front-panel',
      translation: [shiftVec.x, shiftVec.y, shiftVec.z],
      rotationDeg,
      layerShifts,
    },
    frontAxis: F,
  };
}

function fitRotorGroup(
  ctx: FitContext,
  group: THREE.Object3D,
  meshes: THREE.Mesh[],
  shellMesh: THREE.Mesh,
  shellTris: Float32Array,
  shellBox: THREE.Box3,
  shellCenter: THREE.Vector3,
  frontAxis: THREE.Vector3 | null,
): AssemblyFitMove | null {
  const rotorNodes = collectRotorPivots(group);
  if (rotorNodes.length === 0) return null;
  const axis = new THREE.Vector3();
  let axisRef: THREE.Vector3 | null = null;
  for (const node of rotorNodes) {
    const a = rotorPivotAxisWorld(node);
    if (!a) continue;
    if (axisRef && a.dot(axisRef) < 0) a.negate();
    if (!axisRef) axisRef = a.clone();
    axis.add(a);
  }
  if (!axisRef || axis.lengthSq() < 1e-8) return null;
  axis.normalize();
  for (const node of rotorNodes) {
    const a = rotorPivotAxisWorld(node);
    if (!a) continue;
    if (a.dot(axis) < 0) a.negate();
    if (a.dot(axis) < 0.85) return null;
  }

  const groupBox = boxOfMeshes(ctx, meshes);
  const propMinY = ctx.rootBox.min.y;
  const propH = Math.max(1e-3, ctx.rootBox.max.y - ctx.rootBox.min.y);
  const grounded = groupBox.min.y - propMinY < 0.04 * propH;
  // 水平转轴的刷类执行件即使刷毛贴地，也允许沿真实轴水平外移（不改变 y 接地）；
  // 轮组保持原地，竖直轴（水平刷盘）贴地时不得抬升。
  const rotorNames = rotorNodes.map((n) => semanticNameOf(n, ctx.root)).join(' ');
  const rotorKind = rotorKindFromActorAxis([axis.x, axis.y, axis.z], rotorNames);
  if (grounded && (rotorKind !== 'brush' || Math.abs(axis.y) > 0.5)) return null;

  const embedded = insideBoxFraction(ctx, meshes, shellBox);
  if (embedded < 0.05) return null;

  const groupCenter = groupBox.getCenter(new THREE.Vector3());
  const deltaC = groupCenter.clone().sub(shellCenter);
  const along = axis.dot(deltaC);
  if (Math.abs(along) < 0.15 * Math.max(1e-6, deltaC.length())) return null;
  const outward = axis.clone().multiplyScalar(along >= 0 ? 1 : -1).normalize();
  if (frontAxis && Math.abs(outward.dot(frontAxis)) < 0.5) return null;

  const { u, w } = perpendicularBasis(outward);
  let far = -Infinity;
  const shellVerts = worldVertices(ctx, shellMesh);
  for (let i = 0; i < shellVerts.length; i += 3) {
    const d = shellVerts[i]! * outward.x + shellVerts[i + 1]! * outward.y + shellVerts[i + 2]! * outward.z;
    if (d > far) far = d;
  }
  far += Math.max(0.5, ctx.rootDiag);

  const triCount = Math.max(1, Math.floor(shellTris.length / 9));
  const sampleBudget = Math.max(120, Math.min(1200, Math.floor(1_000_000 / triCount)));
  const samples = collectSamples(ctx, meshes, sampleBudget);
  if (samples.length === 0) return null;
  let shift = 0;
  for (const s of samples) {
    const uu = s.x * u.x + s.y * u.y + s.z * u.z;
    const ww = s.x * w.x + s.y * w.y + s.z * w.z;
    const ox = u.x * uu + w.x * ww + outward.x * far;
    const oy = u.y * uu + w.y * ww + outward.y * far;
    const oz = u.z * uu + w.z * ww + outward.z * far;
    const t = raycastTriangles(shellTris, ox, oy, oz, -outward.x, -outward.y, -outward.z);
    if (t === null) continue;
    const hx = ox - outward.x * t;
    const hy = oy - outward.y * t;
    const hz = oz - outward.z * t;
    const shellDepth = hx * outward.x + hy * outward.y + hz * outward.z;
    const vDepth = s.x * outward.x + s.y * outward.y + s.z * outward.z;
    const need = shellDepth + ctx.clearance - vDepth;
    if (need > shift) shift = need;
  }
  if (shift < 0.0004) return null;
  const moveVec = outward.clone().multiplyScalar(shift);
  applyWorldMatrixDelta(group, translationMatrix(moveVec));
  invalidateVertices(ctx, meshes);
  return {
    group: group.name || 'rotor',
    kind: 'rotor-mount',
    translation: [moveVec.x, moveVec.y, moveVec.z],
    rotationDeg: 0,
    layerShifts: 0,
  };
}

const BRUSH_GROUND_BRUSH_TOKENS = /刷|brush|broom|sweeper|mop/i;
const BRUSH_GROUND_DISC_TOKENS = /盘|disc|disk/i;
const WHEEL_GROUND_TOKENS = /轮|tire|tyre|wheel/i;
/** 仅当刷尖与轮底支撑面误差不超过刷毛长度 20%（小修边界）才允许自动接地拟合。 */
const BRISTLE_GROUND_MAX_ERROR_RATIO = 0.2;
/** 接地拟合验收阈值：刷尖最低点与轮底支撑面误差 < 1mm。 */
const BRISTLE_GROUND_ACCEPT_M = 0.001;
const BRISTLE_GROUND_EPS = 1e-9;

const roundAudit = (v: number): number => (Number.isFinite(v) ? Number(v.toPrecision(12)) : 0);
const roundMm = (v: number): number => Math.round(v * 1000) / 1000;
const roundPct = (v: number): number => Math.round(v * 10000) / 10000;

type GroundDisk = {
  node: THREE.Object3D;
  meshes: THREE.Mesh[];
  axis: THREE.Vector3;
  center: THREE.Vector3;
  radius: number;
  halfThickness: number;
};

type GroundArray = {
  node: THREE.Object3D;
  meshes: THREE.Mesh[];
  axis: THREE.Vector3;
  center: THREE.Vector3;
  length: number;
  geometries: THREE.BufferGeometry[];
};

function minWorldY(meshes: THREE.Mesh[]): number {
  let minY = Infinity;
  const v = new THREE.Vector3();
  for (const mesh of meshes) {
    const pos = mesh.geometry.getAttribute('position');
    if (!pos) continue;
    for (let i = 0; i < pos.count; i++) {
      v.set(pos.getX(i), pos.getY(i), pos.getZ(i)).applyMatrix4(mesh.matrixWorld);
      if (v.y < minY) minY = v.y;
    }
  }
  return minY;
}

function measureDisk(
  meshes: THREE.Mesh[],
  axisWorld: THREE.Vector3,
): { center: THREE.Vector3; radius: number; halfThickness: number } | null {
  const first = meshes[0];
  if (!first) return null;
  first.geometry.computeBoundingBox();
  const firstBox = first.geometry.boundingBox;
  if (!firstBox) return null;
  const center = firstBox.getCenter(new THREE.Vector3()).applyMatrix4(first.matrixWorld);
  let radius = 0;
  let halfThickness = 0;
  const v = new THREE.Vector3();
  for (const mesh of meshes) {
    const pos = mesh.geometry.getAttribute('position');
    if (!pos) continue;
    for (let i = 0; i < pos.count; i++) {
      v.set(pos.getX(i), pos.getY(i), pos.getZ(i)).applyMatrix4(mesh.matrixWorld).sub(center);
      const axial = v.dot(axisWorld);
      if (Math.abs(axial) > halfThickness) halfThickness = Math.abs(axial);
      const radial = v.clone().addScaledVector(axisWorld, -axial).length();
      if (radial > radius) radius = radial;
    }
  }
  if (!(radius > 0)) return null;
  return { center, radius, halfThickness };
}

/** 识别显式刷毛极轴阵列：role=rotor 父组、多个子网格、细长局部 +Y 且子件 +Y 指向径向外侧。 */
function inspectBristleArray(node: THREE.Object3D, root: THREE.Object3D): GroundArray | null {
  if ((node as THREE.Mesh).isMesh) return null;
  if (!node.children || node.children.length < 2) return null;
  const names = semanticNameOf(node, root);
  if (!BRISTLE_TUFT_TOKENS.test(names)) return null;
  const meshes: THREE.Mesh[] = [];
  for (const child of node.children) {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh) return null;
    meshes.push(mesh);
  }
  if (meshes.length < 2) return null;
  node.updateWorldMatrix(true, false);
  const center = new THREE.Vector3().setFromMatrixPosition(node.matrixWorld);
  const axis = new THREE.Vector3(0, 1, 0).transformDirection(node.matrixWorld).normalize();
  if (!(axis.lengthSq() > 0.5)) return null;
  const geometries = new Set<THREE.BufferGeometry>();
  let length = 0;
  for (const mesh of meshes) {
    mesh.updateWorldMatrix(true, false);
    const geom = mesh.geometry;
    geom.computeBoundingBox();
    const bb = geom.boundingBox;
    if (!bb) return null;
    const size = bb.getSize(new THREE.Vector3());
    if (!(size.y > 2 * Math.max(size.x, size.z))) return null;
    if (size.y > length) length = size.y;
    geometries.add(geom);
    const pos = new THREE.Vector3().setFromMatrixPosition(mesh.matrixWorld);
    const radial = pos.clone().sub(center);
    radial.addScaledVector(axis, -radial.dot(axis));
    if (radial.lengthSq() < 1e-10) return null;
    radial.normalize();
    const dir = new THREE.Vector3(0, 1, 0).transformDirection(mesh.matrixWorld).normalize();
    if (dir.dot(radial) < 0.5) return null;
  }
  if (!(length > 1e-6)) return null;
  return { node, meshes, axis, center, length, geometries: [...geometries] };
}

/** 同轴且刷根实际接触盘体：轴线共线/平行、根部在刷盘半径内且轴向落在盘厚附近。 */
function arrayCoaxialWithDisk(arr: GroundArray, disk: GroundDisk): boolean {
  if (Math.abs(arr.axis.dot(disk.axis)) < 0.97) return false;
  const rel = arr.center.clone().sub(disk.center);
  const lineOffset = rel.addScaledVector(disk.axis, -rel.dot(disk.axis));
  if (lineOffset.length() > Math.max(0.004, 0.12 * disk.radius)) return false;
  const maxAxial = disk.halfThickness + Math.max(0.002, 0.08 * disk.radius);
  const rootCache = new Map<THREE.BufferGeometry, number>();
  const rootPoint = new THREE.Vector3();
  for (const mesh of arr.meshes) {
    const geom = mesh.geometry;
    let rootLocalY = rootCache.get(geom);
    if (rootLocalY === undefined) {
      geom.computeBoundingBox();
      const bb = geom.boundingBox;
      if (!bb) return false;
      rootLocalY = bb.min.y;
      rootCache.set(geom, rootLocalY);
    }
    rootPoint.set(0, rootLocalY, 0).applyMatrix4(mesh.matrixWorld);
    const rr = rootPoint.clone().sub(disk.center);
    const axial = rr.dot(disk.axis);
    const radial = rr.addScaledVector(disk.axis, -axial).length();
    if (radial > disk.radius * 1.05 + 1e-4) return false;
    if (Math.abs(axial) > maxAxial) return false;
  }
  return true;
}

function applyAxialScaleAbout(geometry: THREE.BufferGeometry, rootY: number, k: number): void {
  const matrix = new THREE.Matrix4()
    .makeTranslation(0, rootY, 0)
    .multiply(new THREE.Matrix4().makeScale(1, k, 1))
    .multiply(new THREE.Matrix4().makeTranslation(0, -rootY, 0));
  geometry.applyMatrix4(matrix);
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
}

function auditObjectsOf(node: THREE.Object3D): Array<Record<string, any>> {
  const seen = new Set<object>();
  const out: Array<Record<string, any>> = [];
  const push = (audit: unknown) => {
    if (!audit || typeof audit !== 'object') return;
    const a = audit as { schema?: string };
    if (typeof a.schema !== 'string' || !a.schema.startsWith('vmaker.masterAudit.part.')) return;
    if (seen.has(audit as object)) return;
    seen.add(audit as object);
    out.push(audit as Record<string, any>);
  };
  node.traverse((obj) => {
    push((obj.userData as { masterAudit?: unknown } | undefined)?.masterAudit);
    const mesh = obj as THREE.Mesh;
    if (mesh.isMesh) push((mesh.geometry?.userData as { masterAudit?: unknown } | undefined)?.masterAudit);
  });
  push((node.userData as { masterAudit?: unknown } | undefined)?.masterAudit);
  return out;
}

function updateBristleGroundAudit(audit: Record<string, any>, newDiagonalM: number, note: string): void {
  const chordRatio = Number(audit.target?.chordRatio);
  const angleLimit = Number(audit.target?.angleDeg);
  const ratio = Number.isFinite(chordRatio) && chordRatio > 0 ? chordRatio : 2000;
  const angle = Number.isFinite(angleLimit) && angleLimit > 0 ? angleLimit : 40;
  const D = Number.isFinite(newDiagonalM) && newDiagonalM > 0
    ? newDiagonalM
    : Number(audit.design?.diagonalM);
  if (!Number.isFinite(D)) return;
  const wasPass = audit.verdict === 'pass';
  if (audit.design && typeof audit.design === 'object') {
    audit.design = { ...audit.design, diagonalM: roundAudit(D) };
  }
  const fullLimit = D / ratio;
  if (audit.target && typeof audit.target === 'object') {
    audit.target = { ...audit.target, chordLimitM: roundAudit(fullLimit) };
  }
  const checkFailures: string[] = [];
  let maxDir = 0;
  let maxTurn = 0;
  let chordsWithinDirection = true;
  if (audit.checks && typeof audit.checks === 'object') {
    const nextChecks: Record<string, any> = {};
    for (const [name, raw] of Object.entries(audit.checks)) {
      const c = raw as Record<string, any>;
      const tol = Number.isFinite(Number(c.toleranceFraction)) ? Number(c.toleranceFraction) : 1;
      const eff = fullLimit * tol;
      const chord = Number.isFinite(Number(c.chordErrorM)) ? Number(c.chordErrorM) : 0;
      const turn = Number.isFinite(Number(c.turnAngleDeg)) ? Number(c.turnAngleDeg) : 0;
      const chordOk = chord <= eff * (1 + BRISTLE_GROUND_EPS);
      const angleOk = turn <= angle * (1 + BRISTLE_GROUND_EPS);
      const pass = chordOk && angleOk && !c.capped;
      nextChecks[name] = { ...c, effectiveChordLimitM: roundAudit(eff), pass };
      maxDir = Math.max(maxDir, chord);
      maxTurn = Math.max(maxTurn, turn);
      if (!chordOk) chordsWithinDirection = false;
      if (!pass) {
        const reasons: string[] = [];
        if (!chordOk) reasons.push(`弦高 ${chord}m > 有效上限 ${roundAudit(eff)}m`);
        if (!angleOk) reasons.push(`转角 ${turn}° > 上限 ${angle}°`);
        if (c.capped) reasons.push(`达到分段上限 ${c.segments}`);
        checkFailures.push(`${name}: ${reasons.join('；') || '未通过'}`);
      }
    }
    audit.checks = nextChecks;
  }
  const maxSurface = audit.shape === 'bristle_tuft'
    ? maxDir
    : Math.max(Number(audit.actual?.maxSurfaceErrorM) || 0, maxDir);
  const chordPass = chordsWithinDirection
    && maxDir <= fullLimit * (1 + BRISTLE_GROUND_EPS)
    && maxSurface <= fullLimit * (1 + BRISTLE_GROUND_EPS);
  const anglePass = maxTurn <= angle * (1 + BRISTLE_GROUND_EPS);
  if (audit.actual && typeof audit.actual === 'object') {
    audit.actual = {
      ...audit.actual,
      maxDirectionalChordErrorM: roundAudit(maxDir),
      maxSurfaceErrorM: roundAudit(maxSurface),
      maxTurnAngleDeg: roundAudit(maxTurn),
      chordPass,
      anglePass,
      pass: wasPass ? checkFailures.length === 0 && chordPass && anglePass : Boolean(audit.actual.pass),
    };
  }
  if (wasPass) {
    audit.verdict = checkFailures.length === 0 && chordPass && anglePass ? 'pass' : 'not_met';
    audit.failures = checkFailures;
  } else if (Array.isArray(audit.failures)) {
    for (const f of checkFailures) if (!audit.failures.includes(f)) audit.failures.push(f);
  }
  if (Array.isArray(audit.evidence)) audit.evidence.push(note);
  else if (audit.evidence === undefined) audit.evidence = [note];
}

/**
 * 通用机械扫刷接地约束：仅当同一可动道具同时存在 (1) 水平轴轮胎支撑平面、(2) 竖直刷盘
 * (水平轴、盘状)、且 (3) 同轴且刷根接触盘体的显式刷毛极轴阵列，且刷尖-轮底误差 <= 刷毛长度 20%
 * 时，才沿局部 +Y 从固定根部缩放刷丝几何拟合轮底（悬空延长、穿透微缩）；不改变任何节点/刷盘/整机姿态。
 */
function fitBrushGrounding(ctx: FitContext, moves: AssemblyFitMove[]): number {
  const root = ctx.root;
  root.updateMatrixWorld(true);
  const rotorNodes = collectRotorPivots(root);
  if (rotorNodes.length === 0) return 0;

  let supportY = Infinity;
  const disks: GroundDisk[] = [];
  const arrays: GroundArray[] = [];

  for (const node of rotorNodes) {
    const axis = rotorPivotAxisWorld(node);
    if (!axis) continue;
    axis.normalize();
    if (!(axis.lengthSq() > 0.5)) continue;
    const names = semanticNameOf(node, root);
    const meshes = collectMeshes(node);
    if (meshes.length === 0) continue;
    const isBristle = BRISTLE_TUFT_TOKENS.test(names);
    const kind = rotorKindFromActorAxis([axis.x, axis.y, axis.z], names);
    if (kind === 'wheel' && !isBristle && WHEEL_GROUND_TOKENS.test(names) && Math.abs(axis.y) <= 0.35) {
      const minY = minWorldY(meshes);
      if (minY < supportY) supportY = minY;
      continue;
    }
    if (
      kind === 'brush' && !isBristle
      && BRUSH_GROUND_BRUSH_TOKENS.test(names)
      && BRUSH_GROUND_DISC_TOKENS.test(names)
      && Math.abs(axis.y) <= 0.35
    ) {
      const metrics = measureDisk(meshes, axis);
      if (metrics && metrics.radius > 0 && metrics.halfThickness <= 0.8 * metrics.radius) {
        disks.push({ node, meshes, axis: axis.clone(), ...metrics });
      }
      continue;
    }
    if (isBristle) {
      const arr = inspectBristleArray(node, root);
      if (arr) arrays.push(arr);
    }
  }

  if (!Number.isFinite(supportY) || disks.length === 0 || arrays.length === 0) return 0;

  let grounded = 0;
  const scaledGeometries = new Set<THREE.BufferGeometry>();
  for (const arr of arrays) {
    if (arr.geometries.some((g) => scaledGeometries.has(g))) continue;
    if (!disks.some((disk) => arrayCoaxialWithDisk(arr, disk))) continue;
    const rootYs = new Map<THREE.BufferGeometry, number>();
    let length = 0;
    for (const geom of arr.geometries) {
      geom.computeBoundingBox();
      const bb = geom.boundingBox;
      if (!bb) { length = 0; break; }
      rootYs.set(geom, bb.min.y);
      length = Math.max(length, bb.max.y - bb.min.y);
    }
    if (!(length > 1e-6)) continue;

    let beforeMinY = Infinity;
    let scaleK = Infinity;
    for (const mesh of arr.meshes) {
      const geom = mesh.geometry;
      const rootY = rootYs.get(geom);
      if (rootY === undefined) continue;
      const pos = geom.getAttribute('position');
      if (!pos) continue;
      const e = mesh.matrixWorld.elements;
      const e1 = e[1]!;
      const e5 = e[5]!;
      const e9 = e[9]!;
      const e13 = e[13]!;
      for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i);
        const y = pos.getY(i);
        const z = pos.getZ(i);
        const A = e1 * x + e5 * rootY + e9 * z + e13;
        const B = e5 * (y - rootY);
        const current = A + B;
        if (current < beforeMinY) beforeMinY = current;
        if (B < -1e-9) {
          const k = (supportY - A) / B;
          if (k < scaleK) scaleK = k;
        }
      }
    }
    if (!Number.isFinite(beforeMinY) || !Number.isFinite(scaleK)) continue;
    const error = beforeMinY - supportY;
    // 小修范围：接地误差绝对值 > 1mm 且 <= 20% 刷毛长度；已接触/大悬空不自动拟合。
    if (Math.abs(error) < BRISTLE_GROUND_ACCEPT_M) continue;
    if (Math.abs(error) > BRISTLE_GROUND_MAX_ERROR_RATIO * length) continue;
    if (!(scaleK > 0.5 && scaleK <= 1.5) || Math.abs(scaleK - 1) < 1e-9) continue;

    for (const geom of arr.geometries) {
      applyAxialScaleAbout(geom, rootYs.get(geom)!, scaleK);
    }
    const afterMinY = minWorldY(arr.meshes);
    if (!(Math.abs(afterMinY - supportY) < BRISTLE_GROUND_ACCEPT_M)) {
      // 理论线性解应精确命中；数值异常时回滚，保持原几何。
      for (const geom of arr.geometries) {
        applyAxialScaleAbout(geom, rootYs.get(geom)!, 1 / scaleK);
      }
      continue;
    }

    const audits = auditObjectsOf(arr.node);
    const newDiagonals: number[] = [];
    for (const geom of arr.geometries) {
      const meta = (geom.userData as { bristleTuft?: { envelope?: number[] } } | undefined)?.bristleTuft;
      if (meta && Array.isArray(meta.envelope) && meta.envelope.length === 3) {
        const [sx, sy, sz] = meta.envelope as [number, number, number];
        const nextSy = sy * scaleK;
        geom.userData = { ...geom.userData, bristleTuft: { ...meta, envelope: [sx, nextSy, sz] } };
        newDiagonals.push(Math.hypot(sx, nextSy, sz));
      } else {
        geom.computeBoundingBox();
        if (geom.boundingBox) newDiagonals.push(geom.boundingBox.getSize(new THREE.Vector3()).length());
      }
    }
    const newDiagonal = newDiagonals.length ? Math.max(...newDiagonals) : NaN;
    const direction = scaleK >= 1 ? '延长' : '回缩';
    const note = `bristle-ground-fit: 轮底支撑面 y=${roundMm(supportY)}m；刷尖最低点 ${roundMm(beforeMinY)}→${roundMm(afterMinY)}m（误差<${BRISTLE_GROUND_ACCEPT_M * 1000}mm），沿局部 +Y 从固定根部${direction} ${roundMm(Math.abs(scaleK - 1) * length * 1000)}mm（${roundPct(Math.abs(scaleK - 1) * 100)}% 刷毛长度），刷盘与整机姿态不动，共享刷丝几何同步变化`;
    for (const audit of audits) updateBristleGroundAudit(audit, newDiagonal, note);
    for (const geom of arr.geometries) scaledGeometries.add(geom);
    moves.push({
      group: arr.node.name || 'bristle-tuft',
      kind: 'brush-ground',
      translation: [0, 0, 0],
      rotationDeg: 0,
      layerShifts: 0,
      axialScale: scaleK,
      groundErrorM: Math.abs(afterMinY - supportY),
    });
    grounded++;
  }
  return grounded;
}

/** 通用硬表面道具装配拟合：把被外壳包住的前置面板/玻璃/灯具组整组对齐并贴到外壳表面外侧，
 *  把前向旋转执行件连同支架沿转轴整体外移脱离外壳；只读声明式 masterAudit 硬表面部件，幂等。 */
export function fitPropAssembly(root: THREE.Object3D): AssemblyFitSummary {
  if (!root || !root.isObject3D) return { applied: false, alreadyFitted: false, prop: false, moves: [] };
  const previous = root.userData?.[FIT_MARK] as AssemblyFitSummary | undefined;
  if (previous) {
    return { ...previous, applied: false, alreadyFitted: true, moves: [] };
  }
  root.updateMatrixWorld(true);
  const allMeshes = collectMeshes(root);
  let hasAudit = false;
  root.traverse((obj) => {
    if (hasAudit) return;
    const ma = (obj.userData as { masterAudit?: { schema?: string } } | undefined)?.masterAudit;
    if (ma && typeof ma.schema === 'string' && ma.schema.startsWith('vmaker.masterAudit.part.')) {
      hasAudit = true;
      return;
    }
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const gma = (mesh.geometry?.userData as { masterAudit?: { schema?: string } } | undefined)?.masterAudit;
    if (gma && typeof gma.schema === 'string' && gma.schema.startsWith('vmaker.masterAudit.part.')) hasAudit = true;
  });
  if (!hasAudit) return { applied: false, alreadyFitted: false, prop: false, moves: [] };

  const rootBox = new THREE.Box3().setFromObject(root);
  if (rootBox.isEmpty()) return { applied: false, alreadyFitted: false, prop: false, moves: [] };
  const rootSize = rootBox.getSize(new THREE.Vector3());
  const rootDiag = Math.max(0.01, rootSize.length());
  const ctx: FitContext = {
    root,
    vertexCache: new Map(),
    boxCache: new Map(),
    rootBox,
    rootDiag,
    clearance: Math.max(0.0008, Math.min(0.004, rootDiag * 0.0018)),
    layerGap: Math.max(0.0004, Math.min(0.002, rootDiag * 0.0008)),
  };

  const rootVolume = Math.max(1e-6, rootSize.x * rootSize.y * rootSize.z);
  let shellMesh: THREE.Mesh | null = null;
  let bestScore = -Infinity;
  for (const mesh of allMeshes) {
    const box = new THREE.Box3().setFromObject(mesh);
    if (box.isEmpty()) continue;
    const s = box.getSize(new THREE.Vector3());
    const vol = s.x * s.y * s.z;
    const name = cleanMeshName(mesh.name);
    const score = vol * (SHELL_TOKENS.test(name) ? 5 : 1);
    if (vol / rootVolume >= 0.08 && score > bestScore) {
      bestScore = score;
      shellMesh = mesh;
    }
  }
  const moves: AssemblyFitMove[] = [];
  let fitted = false;
  let frontAxis: THREE.Vector3 | null = null;
  let hasShell = false;
  let shellName = '';

  if (shellMesh) {
    const shell = shellMesh;
    shell.updateWorldMatrix(true, false);
    const shellBox = boxOfMesh(ctx, shell);
    if (!shellBox.isEmpty()) {
      hasShell = true;
      shellName = cleanMeshName(shell.name) || 'shell';
      const shellCenter = shellBox.getCenter(new THREE.Vector3());
      const shellTris = buildWorldTriangles(shell);

      let container: THREE.Object3D = root;
      while (container.children.length === 1) {
        const child = container.children[0]!;
        if ((child as THREE.Mesh).isMesh) break;
        if (child.children.length === 0) break;
        container = child;
      }
      const candidates = container.children.length > 0 ? [...container.children] : [root];

      const skip = new Set<THREE.Object3D>();
      for (let o: THREE.Object3D | null = shell; o && o !== root; o = o.parent) {
        if (candidates.includes(o)) {
          skip.add(o);
          break;
        }
      }
      if (candidates.includes(shell)) skip.add(shell);

      type PendingRotor = { group: THREE.Object3D; meshes: THREE.Mesh[] };
      const pendingRotors: PendingRotor[] = [];

      for (const candidate of candidates) {
        if (skip.has(candidate)) continue;
        const meshes = collectMeshes(candidate);
        if (meshes.length === 0) continue;
        if (meshes.includes(shell)) continue;
        const hasLight = meshes.some((m) => isEmissiveMesh(m));
        const hasGlass = meshes.some((m) => isTransparentMesh(m));
        const hasPlate = meshes.some((m) => isThinPlate(m));
        const namePanel = FRONT_PANEL_TOKENS.test(candidate.name || '') || meshes.some((m) => FRONT_PANEL_TOKENS.test(cleanMeshName(m.name)));
        const semanticPanel = namePanel || (hasLight && (hasGlass || hasPlate));
        const hasRotor = collectRotorPivots(candidate).length > 0;
        // 含真实转子的前/后挡板或面板组不得按面板旋转，避免改变旋转轴；只允许随后沿真实轴整体平移。
        if (semanticPanel && !hasRotor) {
          const embedded = insideBoxFraction(ctx, meshes, shellBox);
          const groupBox = boxOfMeshes(ctx, meshes);
          const centerInside = shellBox.containsPoint(groupBox.getCenter(new THREE.Vector3()));
          if (embedded >= 0.7 || (centerInside && embedded >= 0.5)) {
            const res = fitPanelGroup(ctx, candidate, meshes, shell, shellTris, shellBox, shellCenter);
            if (res.frontAxis) frontAxis = res.frontAxis;
            if (res.move) {
              moves.push(res.move);
              fitted = true;
            }
            continue;
          }
        }
        if (hasRotor) {
          pendingRotors.push({ group: candidate, meshes });
        }
      }

      for (const pending of pendingRotors) {
        const move = fitRotorGroup(ctx, pending.group, pending.meshes, shell, shellTris, shellBox, shellCenter, frontAxis);
        if (move) {
          moves.push(move);
          fitted = true;
        }
      }
    }
  }

  root.updateMatrixWorld(true);
  if (fitBrushGrounding(ctx, moves) > 0) fitted = true;

  if (!hasShell) {
    if (!fitted) return { applied: false, alreadyFitted: false, prop: false, moves: [] };
    const summary: AssemblyFitSummary = {
      applied: true,
      alreadyFitted: false,
      prop: true,
      moves,
    };
    root.userData[FIT_MARK] = summary;
    return summary;
  }

  const summary: AssemblyFitSummary = {
    applied: fitted,
    alreadyFitted: false,
    prop: true,
    shell: shellName,
    moves,
  };
  root.userData[FIT_MARK] = summary;
  return summary;
}
