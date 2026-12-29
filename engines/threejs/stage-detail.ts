import * as THREE from 'three';

/**
 * AI 场景布景细节增强（仅作用于带 masterAudit 的 AI 建模场景）。
 * 纯几何语义规则：树冠→立体针阔叶簇+枝干、建筑→按米制窗格补齐可见立面、
 * 地面→落叶/草丛、户外白天→天空与暖色灯光矫正。仅替换既有 mesh 的 geometry/material，
 * 不新增任何可拾取 mesh，保留名称、父子层级、拾取 ID 与原有色系，随机量全部由名称+位置种子复现。
 */

export type StageDetailDirection = {
  lighting?: {
    mood?: string;
    bgColor?: string;
    fogDensity?: number;
    ambientIntensity?: number;
    keyColor?: string;
    keyIntensity?: number;
    rimColor?: string;
    rimIntensity?: number;
    bloomIntensity?: number;
  };
  [key: string]: unknown;
};

export type StageDetailContext = {
  scene?: THREE.Scene;
  mood?: string;
  direction?: StageDetailDirection;
  useGpuPathTracer?: boolean;
};

export type StageDetailSummary = {
  applied: boolean;
  reason?: string;
  canopiesUpgraded: number;
  leaves: number;
  twigs: number;
  buildingsDetailed: number;
  facadePieces: number;
  groundDetails: number;
  skyGraded: boolean;
  lightingGraded: boolean;
  trianglesBefore: number;
  trianglesAfter: number;
};

type MeshInfo = {
  mesh: THREE.Mesh;
  box: THREE.Box3;
  size: THREE.Vector3;
  center: THREE.Vector3;
  tris: number;
  verts: number;
  volume: number;
  hsl: { h: number; s: number; l: number };
  mat: THREE.MeshStandardMaterial | null;
  textured: boolean;
};

type Buff = {
  pos: number[];
  nor: number[];
  uv: number[];
  col?: number[];
};

type BoxSpec = { cx: number; cy: number; cz: number; dx: number; dy: number; dz: number };

type FacadeRole = 'glass' | 'frame' | 'mullionV' | 'mullionH' | 'slab' | 'railing';

const FOLIAGE_MIN_HUE = 15;
const FOLIAGE_MAX_HUE = 170;
const PICK_SAFE_ROLES: FacadeRole[] = ['glass', 'frame', 'mullionV', 'mullionH', 'slab', 'railing'];

function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function firstMaterial(mesh: THREE.Mesh): THREE.Material | null {
  const m = mesh.material;
  if (Array.isArray(m)) return m[0] ?? null;
  return m;
}

function colorHsl(color: THREE.Color): { h: number; s: number; l: number } {
  const c = new THREE.Color().copy(color).convertLinearToSRGB();
  const hsl = { h: 0, s: 0, l: 0 };
  c.getHSL(hsl, THREE.SRGBColorSpace);
  return hsl;
}

function triCountOf(geometry: THREE.BufferGeometry): number {
  const g = geometry.getIndex();
  if (g) return g.count / 3;
  const pos = geometry.getAttribute('position');
  return pos ? pos.count / 3 : 0;
}

function collectInfos(root: THREE.Object3D): MeshInfo[] {
  const infos: MeshInfo[] = [];
  root.updateMatrixWorld(true);
  root.traverse((obj) => {
    if (!(obj as THREE.Mesh).isMesh) return;
    const mesh = obj as THREE.Mesh;
    if (!mesh.geometry) return;
    const box = new THREE.Box3().setFromObject(mesh);
    if (box.isEmpty()) return;
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const mat = firstMaterial(mesh) as THREE.MeshStandardMaterial | null;
    const hsl = mat && mat.color ? colorHsl(mat.color) : { h: 0, s: 0, l: 0.5 };
    infos.push({
      mesh,
      box,
      size,
      center,
      tris: triCountOf(mesh.geometry),
      verts: mesh.geometry.getAttribute('position')?.count ?? 0,
      volume: Math.max(0, size.x) * Math.max(0, size.y) * Math.max(0, size.z),
      hsl,
      mat,
      textured: !!mat?.map,
    });
  });
  return infos;
}

function isFoliageLike(info: MeshInfo): boolean {
  const m = info.mat;
  if (!m || info.textured) return false;
  if (m.metalness > 0.35 || m.roughness < 0.15) return false;
  const hue = info.hsl.h * 360;
  return info.hsl.s >= 0.28 && info.hsl.l >= 0.12 && info.hsl.l <= 0.84 && hue >= FOLIAGE_MIN_HUE && hue <= 175;
}

function isRoundedBlob(info: MeshInfo): boolean {
  const dims = [info.size.x, info.size.y, info.size.z];
  const minD = Math.min(...dims);
  const maxD = Math.max(...dims);
  return info.tris >= 48 && info.verts >= 96 && minD >= 0.6 && maxD / Math.max(1e-6, minD) <= 1.85;
}

function isAxisAlignedBoxLike(info: MeshInfo): boolean {
  if (info.tris > 48) return false;
  const e = info.mesh.matrixWorld.elements;
  const axesOk =
    Math.abs(e[1]) < 1e-3 && Math.abs(e[2]) < 1e-3 &&
    Math.abs(e[4]) < 1e-3 && Math.abs(e[6]) < 1e-3 &&
    Math.abs(e[8]) < 1e-3 && Math.abs(e[9]) < 1e-3;
  return axesOk;
}

function createBuff(withColor: boolean): Buff {
  return { pos: [], nor: [], uv: [], ...(withColor ? { col: [] } : {}) };
}

function pushVert(b: Buff, x: number, y: number, z: number, nx: number, ny: number, nz: number, u: number, v: number, r = 1, g = 1, bl = 1): void {
  b.pos.push(x, y, z);
  b.nor.push(nx, ny, nz);
  b.uv.push(u, v);
  if (b.col) b.col.push(r, g, bl);
}

function pushFlatTri(b: Buff, p0: number[], p1: number[], p2: number[], n: number[], color?: [number, number, number], uvs?: number[][]): void {
  const c = color ?? [1, 1, 1];
  const u0 = uvs?.[0] ?? [0, 0];
  const u1 = uvs?.[1] ?? [0, 0];
  const u2 = uvs?.[2] ?? [0, 0];
  pushVert(b, p0[0], p0[1], p0[2], n[0], n[1], n[2], u0[0], u0[1], c[0], c[1], c[2]);
  pushVert(b, p1[0], p1[1], p1[2], n[0], n[1], n[2], u1[0], u1[1], c[0], c[1], c[2]);
  pushVert(b, p2[0], p2[1], p2[2], n[0], n[1], n[2], u2[0], u2[1], c[0], c[1], c[2]);
}

const BOX_FACES: Array<{ n: [number, number, number]; corners: number[][] }> = [
  { n: [1, 0, 0], corners: [[1, 0, 1], [1, 0, 0], [1, 1, 0], [1, 1, 1]] },
  { n: [-1, 0, 0], corners: [[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0]] },
  { n: [0, 1, 0], corners: [[0, 1, 1], [1, 1, 1], [1, 1, 0], [0, 1, 0]] },
  { n: [0, -1, 0], corners: [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]] },
  { n: [0, 0, 1], corners: [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]] },
  { n: [0, 0, -1], corners: [[1, 0, 0], [0, 0, 0], [0, 1, 0], [1, 1, 0]] },
];

function pushBox(b: Buff, cx: number, cy: number, cz: number, dx: number, dy: number, dz: number, color?: [number, number, number]): void {
  const x0 = cx - dx / 2, x1 = cx + dx / 2;
  const y0 = cy - dy / 2, y1 = cy + dy / 2;
  const z0 = cz - dz / 2, z1 = cz + dz / 2;
  for (const face of BOX_FACES) {
    const pts = face.corners.map((c) => [c[0] ? x1 : x0, c[1] ? y1 : y0, c[2] ? z1 : z0]);
    const uvOf = (p: number[]) => [(p[0] + p[2]) * 0.28, p[1] * 0.28];
    pushFlatTri(b, pts[0], pts[1], pts[2], face.n, color, [uvOf(pts[0]), uvOf(pts[1]), uvOf(pts[2])]);
    pushFlatTri(b, pts[0], pts[2], pts[3], face.n, color, [uvOf(pts[0]), uvOf(pts[2]), uvOf(pts[3])]);
  }
}

function pushBoxSpec(b: Buff, s: BoxSpec): void {
  pushBox(b, s.cx, s.cy, s.cz, s.dx, s.dy, s.dz);
}

function appendGeometryWorld(b: Buff, mesh: THREE.Mesh): void {
  const g = mesh.geometry.clone();
  g.applyMatrix4(mesh.matrixWorld);
  const pos = g.getAttribute('position');
  const nor = g.getAttribute('normal');
  const uv = g.getAttribute('uv');
  const index = g.getIndex();
  const count = index ? index.count : pos.count;
  for (let i = 0; i < count; i++) {
    const vi = index ? index.getX(i) : i;
    const nx = nor ? nor.getX(vi) : 0;
    const ny = nor ? nor.getY(vi) : 1;
    const nz = nor ? nor.getZ(vi) : 0;
    const u = uv ? uv.getX(vi) : 0;
    const v = uv ? uv.getY(vi) : 0;
    pushVert(b, pos.getX(vi), pos.getY(vi), pos.getZ(vi), nx, ny, nz, u, v, 1, 1, 1);
  }
  g.dispose();
}

function buffToGeometry(
  b: Buff,
  groups?: Array<{ start: number; count: number; materialIndex: number }>,
): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(b.pos, 3));
  geom.setAttribute('normal', new THREE.Float32BufferAttribute(b.nor, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(b.uv, 2));
  if (b.col) geom.setAttribute('color', new THREE.Float32BufferAttribute(b.col, 3));
  if (groups) {
    for (const g of groups) {
      if (g.count > 0) geom.addGroup(g.start, g.count, g.materialIndex);
    }
  }
  geom.computeBoundingBox();
  geom.computeBoundingSphere();
  return geom;
}

function buffVertCount(b: Buff): number {
  return b.pos.length / 3;
}

function toLocalGeometry(geom: THREE.BufferGeometry, mesh: THREE.Mesh): THREE.BufferGeometry {
  const inv = new THREE.Matrix4().copy(mesh.matrixWorld).invert();
  geom.applyMatrix4(inv);
  geom.computeBoundingBox();
  geom.computeBoundingSphere();
  return geom;
}

/* ----------------------------- foliage ----------------------------- */

const UP = new THREE.Vector3(0, 1, 0);

function findStemInfo(info: MeshInfo, all: MeshInfo[]): MeshInfo | null {
  let best: MeshInfo | null = null;
  for (const other of all) {
    if (other.mesh === info.mesh) continue;
    if (other.mesh.parent !== info.mesh.parent) continue;
    if (isFoliageLike(other) && isRoundedBlob(other)) continue;
    const h = other.size.y;
    const horiz = Math.max(other.size.x, other.size.z);
    if (h < 1.0 || h < 1.25 * Math.max(1e-3, Math.min(other.size.x, other.size.z))) continue;
    if (h < 1.15 * horiz) continue;
    const dx = other.center.x - info.center.x;
    const dz = other.center.z - info.center.z;
    const reach = Math.max(info.size.x, info.size.z) * 0.5 + Math.max(other.size.x, other.size.z) * 0.35 + 0.4;
    if (Math.hypot(dx, dz) > reach) continue;
    if (other.box.max.y < info.box.min.y - info.size.y * 0.55) continue;
    if (other.box.min.y > info.center.y) continue;
    if (!best || other.size.y > best.size.y) best = other;
  }
  return best;
}

type LeafPlan = {
  leafCount: number;
  twigSegments: number;
  twigCount: number;
};

function planCanopy(origTris: number, rng: () => number): LeafPlan {
  const maxLeafTris = Math.min(36000, Math.max(12000, Math.round(origTris * 0.92)));
  const mainTwigs = 9;
  const subTwigs = 18;
  const twigTris = mainTwigs * 2 * 5 * 2 + subTwigs * 4 * 2;
  const leafCount = clamp(Math.floor((maxLeafTris - twigTris) / 4), 1200, 8600);
  return { leafCount, twigSegments: 2, twigCount: mainTwigs + subTwigs };
}

function buildCanopyWorldBuff(
  info: MeshInfo,
  stem: MeshInfo | null,
  rng: () => number,
  stats: { leaves: number; twigs: number },
): { geom: THREE.BufferGeometry; groups: Array<{ start: number; count: number; materialIndex: number }> } {
  const c = info.center;
  const hx = Math.max(0.35, info.size.x * 0.5);
  const hy = Math.max(0.35, info.size.y * 0.5);
  const hz = Math.max(0.35, info.size.z * 0.5);
  const meanR = (hx + hy + hz) / 3;
  const plan = planCanopy(info.tris, rng);

  const buff = createBuff(true);
  const leafStart = 0;

  // Deterministic foliage puffs around a Fibonacci shell + inner filler.
  const puffCount = 26;
  const puffs: Array<{ p: THREE.Vector3; r: number; tint: [number, number, number] }> = [];
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < puffCount; i++) {
    const yN = 1 - (i / (puffCount - 1)) * 2;
    const rad = Math.sqrt(Math.max(0, 1 - yN * yN));
    const theta = golden * i + rng() * 0.5;
    const dir = new THREE.Vector3(Math.cos(theta) * rad, yN, Math.sin(theta) * rad).normalize();
    const shell = 0.66 + rng() * 0.32;
    const wobble = 1 + 0.08 * Math.sin(dir.x * 5.1 + dir.y * 3.7) + 0.06 * Math.cos(dir.z * 4.3 - dir.y * 2.9);
    const f = clamp(shell * wobble, 0.42, 0.96);
    const p = new THREE.Vector3(c.x - dir.x * f * hx, c.y - dir.y * f * hy * 0.86, c.z - dir.z * f * hz);
    // yN=1 → top hemisphere; flip so +1 maps to top and keep puff inside the ellipsoid
    p.set(c.x + dir.x * f * hx, c.y + dir.y * f * hy * 0.9, c.z + dir.z * f * hz);
    const lum = 0.78 + rng() * 0.3;
    const greenBias = rng();
    const tint: [number, number, number] = [
      lum * (0.94 + greenBias * 0.14),
      lum * (0.9 + (1 - greenBias) * 0.12),
      lum * (0.68 + rng() * 0.26),
    ];
    puffs.push({ p, r: meanR * (0.2 + rng() * 0.14), tint });
  }

  const leafCount = plan.leafCount;
  stats.leaves += leafCount;

  const ellipsoidClamp = (p: THREE.Vector3, maxFactor: number): void => {
    const nx = (p.x - c.x) / (hx * maxFactor);
    const ny = (p.y - c.y) / (hy * maxFactor);
    const nz = (p.z - c.z) / (hz * maxFactor);
    const len = Math.hypot(nx, ny, nz);
    if (len > 1) {
      const k = 1 / len;
      p.set(c.x + (p.x - c.x) * k, c.y + (p.y - c.y) * k, c.z + (p.z - c.z) * k);
    }
  };

  const tmpN = new THREE.Vector3();
  const tmpT = new THREE.Vector3();
  const tmpG = new THREE.Vector3();
  const tmpC = new THREE.Vector3();
  const tmpP = new THREE.Vector3();

  for (let i = 0; i < leafCount; i++) {
    const shellLeaf = rng() < 0.62;
    let p: THREE.Vector3;
    let tint: [number, number, number];
    if (shellLeaf) {
      const puff = puffs[Math.floor(rng() * puffs.length)]!;
      // Random point inside the puff sphere
      const u = rng() * 2 - 1;
      const phi = rng() * Math.PI * 2;
      const rr = Math.cbrt(rng()) * puff.r;
      const sr = Math.sqrt(Math.max(0, 1 - u * u));
      p = new THREE.Vector3(
        puff.p.x + sr * Math.cos(phi) * rr,
        puff.p.y + u * rr * 0.85,
        puff.p.z + sr * Math.sin(phi) * rr,
      );
      eellipsoidGuard(p, c, hx, hy, hz, 1.02, rng() < 0.35 ? 1.075 : 1.03);
      tint = puff.tint;
    } else {
      // Inner filler layer for depth (prevents see-through hollow)
      const u = rng() * 2 - 1;
      const phi = rng() * Math.PI * 2;
      const sr = Math.sqrt(Math.max(0, 1 - u * u));
      const f = 0.35 + Math.cbrt(rng()) * 0.55;
      p = new THREE.Vector3(
        c.x + sr * Math.cos(phi) * hx * f,
        c.y + u * hy * f * 0.9,
        c.z + sr * Math.sin(phi) * hz * f,
      );
      tint = [0.74 + rng() * 0.26, 0.72 + rng() * 0.24, 0.58 + rng() * 0.24];
    }

    // Outward normal of the ellipsoid blended with random orientation for a leafy, non-uniform look
    tmpN.set((p.x - c.x) / (hx * hx), (p.y - c.y) / (hy * hy), (p.z - c.z) / (hz * hz));
    if (tmpN.lengthSq() < 1e-6) tmpN.copy(UP);
    tmpN.normalize();
    const rv = new THREE.Vector3(rng() * 2 - 1, rng() * 2 - 1, rng() * 2 - 1).normalize();
    tmpN.multiplyScalar(0.55).addScaledVector(rv, 0.55);
    if (tmpN.lengthSq() < 1e-5) tmpN.copy(UP);
    tmpN.normalize();

    // Growth axis mostly tangential, slight droop
    tmpT.set(rng() * 2 - 1, rng() * 2 - 1, rng() * 2 - 1);
    tmpT.addScaledVector(tmpN, -tmpT.dot(tmpN));
    if (tmpT.lengthSq() < 1e-5) tmpT.set(1, 0, 0).addScaledVector(tmpN, -tmpN.x);
    tmpT.normalize();
    tmpG.copy(tmpT).multiplyScalar(0.86).addScaledVector(UP, -0.16 + (rng() - 0.5) * 0.16);
    tmpG.addScaledVector(tmpN, 0.12);
    if (tmpG.lengthSq() < 1e-5) tmpG.copy(tmpT);
    tmpG.normalize();
    tmpC.crossVectors(tmpG, tmpN);
    if (tmpC.lengthSq() < 1e-5) tmpC.crossVectors(tmpG, UP);
    tmpC.normalize();
    tmpN.crossVectors(tmpC, tmpG).normalize();

    const L = meanR * (0.072 + rng() * 0.058);
    const W = L * (0.42 + rng() * 0.22);
    const jitter = 0.9 + rng() * 0.2;
    const col: [number, number, number] = [tint[0] * jitter, tint[1] * jitter, tint[2] * jitter];

    const halfL = L * 0.5;
    const base = [p.x - tmpG.x * halfL, p.y - tmpG.y * halfL, p.z - tmpG.z * halfL];
    const tip = [
      p.x + tmpG.x * halfL + tmpC.x * (rng() - 0.5) * W * 0.3,
      p.y + tmpG.y * halfL + tmpC.y * (rng() - 0.5) * W * 0.3,
      p.z + tmpG.z * halfL + tmpC.z * (rng() - 0.5) * W * 0.3,
    ];
    const mid = [p.x, p.y, p.z];
    const cup = L * 0.09;
    const left = [mid[0] - tmpC.x * W * 0.5 - tmpN.x * cup, mid[1] - tmpC.y * W * 0.5 - tmpN.y * cup, mid[2] - tmpC.z * W * 0.5 - tmpN.z * cup];
    const right = [mid[0] + tmpC.x * W * 0.5 - tmpN.x * cup, mid[1] + tmpC.y * W * 0.5 - tmpN.y * cup, mid[2] + tmpC.z * W * 0.5 - tmpN.z * cup];
    const spine = [mid[0] + tmpN.x * cup, mid[1] + tmpN.y * cup, mid[2] + tmpN.z * cup];

    const n0 = leafTriNormal(base, left, spine, tmpN);
    pushFlatTri(buff, base, left, spine, n0, col);
    const n1 = leafTriNormal(left, tip, spine, tmpN);
    pushFlatTri(buff, left, tip, spine, n1, col);
    const n2 = leafTriNormal(base, spine, right, tmpN);
    pushFlatTri(buff, base, spine, right, n2, col);
    const n3 = leafTriNormal(spine, tip, right, tmpN);
    pushFlatTri(buff, spine, tip, right, n3, col);
  }

  const leafVertCount = buffVertCount(buff);

  // Twigs/branches inside the canopy (second material group -> bark material from stem sibling)
  const twigStartVert = leafVertCount;
  if (stem) {
    const twigBuff = createBuff(true);
    const origin = new THREE.Vector3(c.x, c.y - hy * 0.72, c.z);
    const mainTwigs = 9;
    const baseR = meanR * (0.028 + rng() * 0.01);
    const twigDirs: THREE.Vector3[] = [];
    for (let t = 0; t < mainTwigs; t++) {
      const az = (t / mainTwigs) * Math.PI * 2 + (rng() - 0.5) * 0.5;
      const elev = 0.12 + rng() * 0.55;
      const dir = new THREE.Vector3(Math.cos(az) * Math.cos(elev), Math.sin(elev) + 0.12, Math.sin(az) * Math.cos(elev)).normalize();
      const reach = 0.72 + rng() * 0.18;
      const end = new THREE.Vector3(
        c.x + dir.x * reach * hx * 0.92,
        c.y + dir.y * reach * hy * 0.95,
        c.z + dir.z * reach * hz * 0.92,
      );
      const mid = origin.clone().lerp(end, 0.55);
      mid.x += (rng() - 0.5) * 0.16 * meanR;
      mid.y += 0.08 * meanR;
      mid.z += (rng() - 0.5) * 0.16 * meanR;
      pushTubeSegment(twigBuff, origin, mid, baseR, baseR * 0.62, 5);
      pushTubeSegment(twigBuff, mid, end, baseR * 0.62, baseR * 0.22, 5);
      twigDirs.push(mid.clone());
      // sub twigs
      for (let k = 0; k < 2; k++) {
        const from = k === 0 ? mid : origin.clone().lerp(mid, 0.55);
        const jitterDir = dir.clone().add(new THREE.Vector3((rng() - 0.5) * 0.9, 0.25 + rng() * 0.3, (rng() - 0.5) * 0.9)).normalize();
        const subEnd = from.clone().add(new THREE.Vector3(jitterDir.x * hx * 0.36, jitterDir.y * hy * 0.38, jitterDir.z * hz * 0.36));
        eellipsoidGuard(subEnd, c, hx, hy, hz, 1.02, 1.0);
        pushTubeSegment(twigBuff, from, subEnd, baseR * 0.42, baseR * 0.16, 4);
      }
    }
    stats.twigs += mainTwigs + mainTwigs * 2;
    // append twig buffer into main buff (white color for leaves col attr)
    const tv = buffVertCount(twigBuff);
    for (let i = 0; i < tv; i++) {
      buff.pos.push(twigBuff.pos[i * 3]!, twigBuff.pos[i * 3 + 1]!, twigBuff.pos[i * 3 + 2]!);
      buff.nor.push(twigBuff.nor[i * 3]!, twigBuff.nor[i * 3 + 1]!, twigBuff.nor[i * 3 + 2]!);
      buff.uv.push(twigBuff.uv[i * 2]!, twigBuff.uv[i * 2 + 1]!);
      buff.col!.push(1, 1, 1);
    }
  }

  const totalVerts = buffVertCount(buff);
  const groups: Array<{ start: number; count: number; materialIndex: number }> = [
    { start: leafStart, count: leafVertCount, materialIndex: 0 },
  ];
  if (totalVerts > leafVertCount) groups.push({ start: twigStartVert, count: totalVerts - leafVertCount, materialIndex: 1 });
  return { geom: buffToGeometry(buff, groups), groups };
}

function eellipsoidGuard(p: THREE.Vector3, c: THREE.Vector3, hx: number, hy: number, hz: number, factor: number, maxFactor: number): void {
  const nx = (p.x - c.x) / (hx * maxFactor);
  const ny = (p.y - c.y) / (hy * maxFactor);
  const nz = (p.z - c.z) / (hz * maxFactor);
  const len = Math.hypot(nx, ny, nz);
  if (len > 1) {
    const k = 1 / len;
    p.set(c.x + (p.x - c.x) * k, c.y + (p.y - c.y) * k, c.z + (p.z - c.z) * k);
  } else if (len < factor * 0.2) {
    // keep away from exact center
  }
}

function leafTriNormal(a: number[], b: number[], c: number[], prefer: THREE.Vector3): [number, number, number] {
  const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
  const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
  let nx = uy * vz - uz * vy;
  let ny = uz * vx - ux * vz;
  let nz = ux * vy - uy * vx;
  const len = Math.hypot(nx, ny, nz) || 1;
  nx /= len; ny /= len; nz /= len;
  if (nx * prefer.x + ny * prefer.y + nz * prefer.z < 0) {
    nx = -nx; ny = -ny; nz = -nz;
  }
  return [nx, ny, nz];
}

function perpendicularBasis(axis: THREE.Vector3, outA: THREE.Vector3, outB: THREE.Vector3): void {
  const ref = Math.abs(axis.y) < 0.9 ? UP : new THREE.Vector3(1, 0, 0);
  outA.crossVectors(axis, ref);
  if (outA.lengthSq() < 1e-6) outA.set(1, 0, 0);
  outA.normalize();
  outB.crossVectors(axis, outA).normalize();
}

function pushTubeSegment(b: Buff, p0: THREE.Vector3, p1: THREE.Vector3, r0: number, r1: number, sides: number): void {
  const axis = new THREE.Vector3().subVectors(p1, p0);
  const len = axis.length();
  if (len < 1e-4) return;
  axis.multiplyScalar(1 / len);
  const u = new THREE.Vector3();
  const v = new THREE.Vector3();
  perpendicularBasis(axis, u, v);
  const ring = (center: THREE.Vector3, r: number): Array<{ p: THREE.Vector3; n: THREE.Vector3 }> => {
    const arr: Array<{ p: THREE.Vector3; n: THREE.Vector3 }> = [];
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * Math.PI * 2;
      const n = new THREE.Vector3().addScaledVector(u, Math.cos(a)).addScaledVector(v, Math.sin(a));
      const p = center.clone().addScaledVector(n, r);
      arr.push({ p, n });
    }
    return arr;
  };
  const ra = ring(p0, r0);
  const rb = ring(p1, r1);
  for (let i = 0; i < sides; i++) {
    const j = (i + 1) % sides;
    const a0 = ra[i]!, a1 = ra[j]!, b0 = rb[i]!, b1 = rb[j]!;
    const tri = (A: { p: THREE.Vector3; n: THREE.Vector3 }, B: { p: THREE.Vector3; n: THREE.Vector3 }, C: { p: THREE.Vector3; n: THREE.Vector3 }, u0: number, u1: number, u2: number, v0: number, v1: number, v2: number) => {
      pushVert(b, A.p.x, A.p.y, A.p.z, A.n.x, A.n.y, A.n.z, u0, v0, 1, 1, 1);
      pushVert(b, B.p.x, B.p.y, B.p.z, B.n.x, B.n.y, B.n.z, u1, v1, 1, 1, 1);
      pushVert(b, C.p.x, C.p.y, C.p.z, C.n.x, C.n.y, C.n.z, u2, v2, 1, 1, 1);
    };
    const ua = i / sides, ub = (i + 1) / sides;
    tri(a0, a1, b1, ua, ub, ub, 0, 0, 1);
    tri(a0, b1, b0, ua, ub, ua, 0, 1, 1);
  }
}

function upgradeCanopy(info: MeshInfo, stem: MeshInfo | null, summary: StageDetailSummary): void {
  const mesh = info.mesh;
  const baseMat = firstMaterial(mesh) as THREE.MeshStandardMaterial | null;
  if (!baseMat) return;
  const seedKey = `canopy|${mesh.name}|${info.center.x.toFixed(2)}|${info.center.y.toFixed(2)}|${info.center.z.toFixed(2)}|${info.size.x.toFixed(2)}|${info.size.y.toFixed(2)}|${info.size.z.toFixed(2)}`;
  const rng = makeRng(fnv1a(seedKey));
  const stats = { leaves: 0, twigs: 0 };
  const built = buildCanopyWorldBuff(info, stem, rng, stats);
  mesh.geometry = toLocalGeometry(built.geom, mesh);

  const leafMat = baseMat.clone() as THREE.MeshStandardMaterial & { clearcoat?: number; transmission?: number };
  leafMat.roughness = Math.max(0.86, baseMat.roughness);
  leafMat.metalness = 0;
  leafMat.envMapIntensity = 0.35;
  leafMat.vertexColors = true;
  leafMat.side = THREE.DoubleSide;
  if ('clearcoat' in leafMat) leafMat.clearcoat = 0;
  if ('transmission' in leafMat) leafMat.transmission = 0;
  leafMat.needsUpdate = true;

  if (built.groups.some((g) => g.materialIndex === 1) && stem) {
    const stemMatRaw = firstMaterial(stem.mesh) as THREE.MeshStandardMaterial | null;
    const barkMat = stemMatRaw ? (stemMatRaw.clone() as THREE.MeshStandardMaterial) : new THREE.MeshStandardMaterial({ color: '#4a3a2c' });
    barkMat.roughness = Math.max(0.82, barkMat.roughness);
    barkMat.metalness = 0;
    barkMat.envMapIntensity = 0.3;
    barkMat.vertexColors = false;
    barkMat.side = THREE.DoubleSide;
    barkMat.needsUpdate = true;
    mesh.material = [leafMat, barkMat];
  } else {
    mesh.material = leafMat;
  }
  (mesh.userData as Record<string, unknown>).stageDetail = 'canopy';
  summary.canopiesUpgraded++;
  summary.leaves += stats.leaves;
  summary.twigs += stats.twigs;
}

/* ----------------------------- buildings ----------------------------- */

function classifyKitRole(info: MeshInfo): FacadeRole | null {
  const mat = info.mat;
  if (!mat) return null;
  const s = info.size;
  const horizMin = Math.min(s.x, s.z);
  const horizMax = Math.max(s.x, s.z);
  const hue = info.hsl.h * 360;
  const glossy = mat.roughness <= 0.3;
  if (s.y <= 0.35 * Math.max(1e-3, horizMin) && horizMin >= 0.6 && horizMax >= 1.0) return 'slab';
  const physical = mat as THREE.MeshStandardMaterial & { transmission?: number };
  const blueGlass = glossy && (info.hsl.s >= 0.18 || (physical.transmission ?? 0) > 0.1) && hue >= 175 && hue <= 265;
  if (blueGlass) {
    if (s.y <= 0.5 * horizMax && s.y <= 1.5) return 'railing';
    return 'glass';
  }
  if (glossy) {
    const minHoriz = Math.min(s.x, s.z);
    if (minHoriz <= 0.32) {
      if (s.y >= 2 * Math.max(s.x, s.z) && s.y >= 0.6) return 'mullionV';
      if (horizMax >= 2 * s.y && s.y <= 0.4 && horizMax >= 0.6) return 'mullionH';
      if (s.y >= 0.8 && horizMax >= 0.8 && Math.max(s.y, horizMax) >= 2 * minHoriz) return 'frame';
    }
  }
  return null;
}

function isBuildingBody(info: MeshInfo, all: MeshInfo[]): boolean {
  if (!isAxisAlignedBoxLike(info) || info.tris > 48) return false;
  if (info.size.x < 2.5 || info.size.z < 2.5 || info.size.y < 3 || info.volume < 25) return false;
  // 排除窗框/玻璃等被更大建筑体包裹的盒体：若同级存在体积显著更大的盒体包住其中心，则不是楼体
  for (const other of all) {
    if (other.mesh === info.mesh) continue;
    if (other.mesh.parent !== info.mesh.parent) continue;
    if (!isAxisAlignedBoxLike(other) || other.tris > 48) continue;
    if (other.volume <= info.volume * 1.5) continue;
    const inside =
      info.center.x >= other.box.min.x - 0.5 && info.center.x <= other.box.max.x + 0.5 &&
      info.center.y >= other.box.min.y - 0.5 && info.center.y <= other.box.max.y + 0.5 &&
      info.center.z >= other.box.min.z - 0.5 && info.center.z <= other.box.max.z + 0.5;
    if (inside) return false;
  }
  return true;
}

type FaceDef = { key: string; alongX: boolean; sign: number; origin: number; fixed: number; span: number };

function faceBox(f: FaceDef, uCenter: number, y: number, widthU: number, height: number, depth: number, out: number): BoxSpec {
  if (f.alongX) {
    return {
      cx: f.origin + uCenter,
      cy: y,
      cz: f.fixed + f.sign * (out + depth / 2),
      dx: widthU,
      dy: height,
      dz: depth,
    };
  }
  return {
    cx: f.fixed + f.sign * (out + depth / 2),
    cy: y,
    cz: f.origin + uCenter,
    dx: depth,
    dy: height,
    dz: widthU,
  };
}

function planFacade(body: Box3): { byRole: Record<FacadeRole, BoxSpec[]>; relief: BoxSpec[]; estimatedPieces: number } {
  const byRole: Record<FacadeRole, BoxSpec[]> = { glass: [], frame: [], mullionV: [], mullionH: [], slab: [], railing: [] };
  const relief: BoxSpec[] = [];
  const min = body.min;
  const max = body.max;
  const sx = max.x - min.x;
  const sy = max.y - min.y;
  const sz = max.z - min.z;
  const floors = Math.max(1, Math.round(sy / 3.0));
  const fh = sy / floors;
  const faces: FaceDef[] = [
    { key: 'pz', alongX: true, sign: 1, origin: min.x, fixed: max.z, span: sx },
    { key: 'nz', alongX: true, sign: -1, origin: min.x, fixed: min.z, span: sx },
    { key: 'px', alongX: false, sign: 1, origin: min.z, fixed: max.x, span: sz },
    { key: 'nx', alongX: false, sign: -1, origin: min.z, fixed: min.x, span: sz },
  ];
  const midY = (min.y + max.y) / 2;
  const faceLayouts: Array<{ face: FaceDef; cols: number; bayW: number }> = [];
  for (const face of faces) {
    const cols = Math.max(1, Math.round(face.span / 2.6));
    const bayW = face.span / cols;
    faceLayouts.push({ face, cols, bayW });
    const winW = clamp(bayW * 0.62, 0.7, 1.7);
    const winH = clamp(fh * 0.5, 0.9, 1.65);
    for (let fl = 0; fl < floors; fl++) {
      const cy = min.y + (fl + 0.55) * fh;
      for (let c = 0; c < cols; c++) {
        const uc = (c + 0.5) * bayW;
        byRole.glass.push(faceBox(face, uc, cy, winW, winH, 0.04, 0));
        // frame bars
        byRole.frame.push(faceBox(face, uc, cy + winH / 2 + 0.04, winW + 0.16, 0.08, 0.1, 0));
        byRole.frame.push(faceBox(face, uc, cy - winH / 2 - 0.04, winW + 0.16, 0.08, 0.1, 0));
        byRole.frame.push(faceBox(face, uc - winW / 2 - 0.04, cy, 0.08, winH, 0.1, 0));
        byRole.frame.push(faceBox(face, uc + winW / 2 + 0.04, cy, 0.08, winH, 0.1, 0));
        // mullions
        byRole.mullionV.push(faceBox(face, uc, cy, 0.05, winH, 0.06, 0.035));
        byRole.mullionH.push(faceBox(face, uc, cy, winW, 0.05, 0.06, 0.035));
      }
    }
    // body relief: pilasters at bay boundaries + floor bands + parapet cap
    const pilW = clamp(bayW * 0.1, 0.12, 0.24);
    for (let c = 0; c <= cols; c++) {
      const uc = c * bayW;
      relief.push(faceBox(face, uc, midY, pilW, sy, 0.08, 0));
    }
    for (let fl = 1; fl < floors; fl++) {
      const y = min.y + fl * fh;
      relief.push(faceBox(face, face.span / 2, y, face.span + 0.04, 0.12, 0.1, 0));
    }
    relief.push(faceBox(face, face.span / 2, max.y - 0.11, face.span + 0.08, 0.22, 0.14, 0));
  }
  // balconies on the +Z face (street-facing default) for every other mid floor
  const front = faceLayouts.find((l) => l.face.key === 'pz');
  if (front && floors >= 3) {
    const face = front.face;
    const { cols, bayW } = front;
    const balconyW = Math.min(face.span * 0.66, bayW * Math.min(2, Math.max(1, cols - 1)) * 0.9);
    const uc = face.span / 2;
    for (let fl = 1; fl < floors - 1; fl += 2) {
      const baseY = min.y + fl * fh;
      const slabY = baseY + 0.08;
      byRole.slab.push(faceBox(face, uc, slabY, balconyW, 0.14, 0.85, 0));
      const railH = 0.82;
      byRole.railing.push(faceBox(face, uc, slabY + 0.07 + railH / 2 + 0.04, balconyW, railH, 0.05, 0.78));
    }
  }
  const estimatedPieces = PICK_SAFE_ROLES.reduce((n, r) => n + byRole[r].length, 0) + relief.length;
  return { byRole, relief, estimatedPieces };
}

function applyFacadeMaterialFix(role: FacadeRole, mesh: THREE.Mesh): void {
  const raw = firstMaterial(mesh) as (THREE.MeshStandardMaterial & { transmission?: number; clearcoat?: number }) | null;
  if (!raw) return;
  const mat = raw.clone() as THREE.MeshStandardMaterial & { transmission?: number; clearcoat?: number };
  if (role === 'glass') {
    mat.transparent = true;
    mat.opacity = 0.88;
    mat.roughness = 0.12;
    mat.metalness = 0.22;
    mat.envMapIntensity = 1.0;
    mat.side = THREE.FrontSide;
    mat.depthWrite = true;
    if ('transmission' in mat) mat.transmission = 0;
    if ('clearcoat' in mat) mat.clearcoat = 0.35;
  } else if (role === 'frame' || role === 'mullionV' || role === 'mullionH') {
    mat.transparent = false;
    mat.opacity = 1;
    mat.roughness = 0.58;
    mat.metalness = 0.08;
    mat.side = THREE.FrontSide;
    mat.depthWrite = true;
    if ('transmission' in mat) mat.transmission = 0;
    if ('clearcoat' in mat) mat.clearcoat = 0;
  } else if (role === 'railing') {
    mat.transparent = true;
    mat.opacity = 0.52;
    mat.roughness = 0.1;
    mat.metalness = 0.18;
    mat.envMapIntensity = 1.0;
    mat.side = THREE.DoubleSide;
    mat.depthWrite = false;
    if ('transmission' in mat) mat.transmission = 0;
    if ('clearcoat' in mat) mat.clearcoat = 0.2;
  } else if (role === 'slab') {
    mat.roughness = Math.max(0.62, mat.roughness);
    mat.metalness = 0;
    if ('clearcoat' in mat) mat.clearcoat = 0;
  }
  mat.needsUpdate = true;
  mesh.material = mat;
}

function fallbackFacadeMaterial(role: FacadeRole): THREE.MeshStandardMaterial {
  if (role === 'glass') {
    const m = new THREE.MeshPhysicalMaterial({ color: '#456f9c', roughness: 0.12, metalness: 0.22, transparent: true, opacity: 0.88 });
    m.transmission = 0;
    return m;
  }
  if (role === 'railing') {
    const m = new THREE.MeshPhysicalMaterial({ color: '#6f9cc4', roughness: 0.1, metalness: 0.18, transparent: true, opacity: 0.52, side: THREE.DoubleSide });
    m.transmission = 0;
    return m;
  }
  if (role === 'slab') return new THREE.MeshStandardMaterial({ color: '#cfc6b4', roughness: 0.72, metalness: 0 });
  return new THREE.MeshStandardMaterial({ color: '#e7e2d7', roughness: 0.58, metalness: 0.08 });
}

function buildRoleGeometryWorld(boxes: BoxSpec[]): THREE.BufferGeometry | null {
  if (boxes.length === 0) return null;
  const b = createBuff(false);
  for (const s of boxes) pushBoxSpec(b, s);
  return buffToGeometry(b);
}

function appendWorldBoxesToBody(bodyInfo: MeshInfo, relief: BoxSpec[], missing: Record<FacadeRole, BoxSpec[]>, roleMatCache: Map<FacadeRole, THREE.Material>): void {
  const mesh = bodyInfo.mesh;
  const bodyBuff = createBuff(false);
  appendGeometryWorld(bodyBuff, mesh);
  for (const s of relief) pushBoxSpec(bodyBuff, s);
  const bodyVertCount = buffVertCount(bodyBuff);
  const groups: Array<{ start: number; count: number; materialIndex: number }> = [{ start: 0, count: bodyVertCount, materialIndex: 0 }];
  const mats: THREE.Material[] = [firstMaterial(mesh) ?? new THREE.MeshStandardMaterial({ color: '#d8cfb8' })];
  for (const role of PICK_SAFE_ROLES) {
    const boxes = missing[role];
    if (!boxes || boxes.length === 0) continue;
    const b = createBuff(false);
    for (const s of boxes) pushBoxSpec(b, s);
    const start = buffVertCount(bodyBuff);
    bodyBuff.pos.push(...b.pos);
    bodyBuff.nor.push(...b.nor);
    bodyBuff.uv.push(...b.uv);
    const count = buffVertCount(b);
    const matIdx = mats.length;
    groups.push({ start, count, materialIndex: matIdx });
    let roleMat = roleMatCache.get(role);
    if (!roleMat) {
      roleMat = fallbackFacadeMaterial(role);
      roleMatCache.set(role, roleMat);
    }
    mats.push(roleMat);
  }
  const geom = buffToGeometry(bodyBuff, groups);
  mesh.geometry = toLocalGeometry(geom, mesh);
  if (mats.length > 1) mesh.material = mats;
}

function upgradeBuilding(
  bodyInfo: MeshInfo,
  all: MeshInfo[],
  roleMatCache: Map<FacadeRole, THREE.Material>,
  summary: StageDetailSummary,
): void {
  const body = bodyInfo.box;
  const plan = planFacade(body);
  // find window kit siblings inside this building body
  const kitByRole = new Map<FacadeRole, MeshInfo>();
  for (const other of all) {
    if (other.mesh === bodyInfo.mesh) continue;
    if (other.mesh.parent !== bodyInfo.mesh.parent) continue;
    if (!isAxisAlignedBoxLike(other) || other.tris > 48) continue;
    if (other.volume > bodyInfo.volume * 0.35) continue;
    const c = other.center;
    const inside =
      c.x >= body.min.x - 0.8 && c.x <= body.max.x + 0.8 &&
      c.y >= body.min.y - 0.8 && c.y <= body.max.y + 0.8 &&
      c.z >= body.min.z - 0.8 && c.z <= body.max.z + 0.8;
    if (!inside) continue;
    const role = classifyKitRole(other);
    if (role && !kitByRole.has(role)) kitByRole.set(role, other);
  }
  const missing: Record<FacadeRole, BoxSpec[]> = { glass: [], frame: [], mullionV: [], mullionH: [], slab: [], railing: [] };
  for (const role of PICK_SAFE_ROLES) {
    const boxes = plan.byRole[role];
    const kit = kitByRole.get(role);
    if (kit) {
      const geomWorld = buildRoleGeometryWorld(boxes);
      if (geomWorld) {
        kit.mesh.geometry = toLocalGeometry(geomWorld, kit.mesh);
        applyFacadeMaterialFix(role, kit.mesh);
      }
    } else if (boxes.length > 0) {
      missing[role] = boxes;
    }
  }
  appendWorldBoxesToBody(bodyInfo, plan.relief, missing, roleMatCache);
  (bodyInfo.mesh.userData as Record<string, unknown>).stageDetail = 'building';
  for (const kit of kitByRole.values()) (kit.mesh.userData as Record<string, unknown>).stageDetail = 'building';
  summary.buildingsDetailed++;
  summary.facadePieces += plan.estimatedPieces;
}

/* ----------------------------- ground details ----------------------------- */

function scatterFallenLeaves(info: MeshInfo, summary: StageDetailSummary): void {
  const mesh = info.mesh;
  const raw = firstMaterial(mesh) as THREE.MeshStandardMaterial | null;
  if (!raw) return;
  const seedKey = `litter|${mesh.name}|${info.center.x.toFixed(2)}|${info.center.z.toFixed(2)}|${info.size.x.toFixed(2)}|${info.size.z.toFixed(2)}`;
  const rng = makeRng(fnv1a(seedKey));
  const b = createBuff(true);
  const count = 9 + Math.floor(rng() * 5);
  const groundY = Math.max(0.004, info.box.min.y + 0.004);
  const baseColorHsl = info.hsl;
  for (let i = 0; i < count; i++) {
    const ang = rng() * Math.PI * 2;
    const rad = 0.15 + Math.sqrt(rng()) * 0.85;
    const px = info.center.x + Math.cos(ang) * rad;
    const pz = info.center.z + Math.sin(ang) * rad;
    const y = groundY + 0.002 + rng() * 0.006;
    const L = 0.085 + rng() * 0.075;
    const W = L * (0.55 + rng() * 0.3);
    const yaw = rng() * Math.PI * 2;
    const tiltA = (rng() - 0.5) * 0.22;
    const tiltB = (rng() - 0.5) * 0.22;
    const gx = Math.cos(yaw), gz = Math.sin(yaw);
    const cx = -Math.sin(yaw), cz = Math.cos(yaw);
    const nx = Math.sin(tiltA) * gx + Math.sin(tiltB) * cx;
    const ny = 1;
    const nz = Math.sin(tiltA) * gz + Math.sin(tiltB) * cz;
    const nLen = Math.hypot(nx, ny, nz);
    const n: [number, number, number] = [nx / nLen, ny / nLen, nz / nLen];
    const base = [px - gx * L * 0.5, y, pz - gz * L * 0.5];
    const tip = [px + gx * L * 0.5, y + (rng() - 0.5) * 0.008, pz + gz * L * 0.5];
    const left = [px - cx * W * 0.5, y + 0.003, pz - cz * W * 0.5];
    const right = [px + cx * W * 0.5, y + 0.003, pz + cz * W * 0.5];
    const lum = 0.72 + rng() * 0.38;
    const col: [number, number, number] = [
      lum * (0.95 + baseColorHsl.s * 0.1),
      lum * (0.86 + rng() * 0.12),
      lum * (0.58 + rng() * 0.2),
    ];
    pushFlatTri(b, base, right, tip, n, col);
    pushFlatTri(b, base, tip, left, n, col);
  }
  const geom = toLocalGeometry(buffToGeometry(b), mesh);
  mesh.geometry = geom;
  const leafMat = raw.clone() as THREE.MeshStandardMaterial;
  leafMat.roughness = Math.max(0.84, raw.roughness);
  leafMat.metalness = 0;
  leafMat.envMapIntensity = 0.35;
  leafMat.vertexColors = true;
  leafMat.side = THREE.DoubleSide;
  leafMat.needsUpdate = true;
  mesh.material = leafMat;
  (mesh.userData as Record<string, unknown>).stageDetail = 'ground';
  summary.groundDetails++;
}

function upgradeGrassGround(info: MeshInfo, summary: StageDetailSummary): void {
  const mesh = info.mesh;
  const raw = firstMaterial(mesh) as THREE.MeshStandardMaterial | null;
  if (!raw) return;
  const seedKey = `grass|${mesh.name}|${info.center.x.toFixed(2)}|${info.center.z.toFixed(2)}|${info.size.x.toFixed(2)}|${info.size.z.toFixed(2)}`;
  const rng = makeRng(fnv1a(seedKey));
  const b = createBuff(true);
  // Append existing ground box (converted to world) + tufts
  appendGeometryWorld(b, mesh);
  const minX = info.box.min.x, maxX = info.box.max.x;
  const minZ = info.box.min.z, maxZ = info.box.max.z;
  const topY = info.box.max.y;
  const innerEdge = Math.abs(minX) < Math.abs(maxX) ? minX : maxX; // edge nearest x=0 (path side)
  const innerSign = Math.sign(info.center.x - innerEdge) || 1; // inward direction from that edge
  const nearLimit = 2.2;
  const zNear = Math.max(minZ, -27);
  const zFar = Math.min(maxZ, 9);
  const zSpan = Math.max(1, zFar - zNear);
  const tufts = 480;
  for (let t = 0; t < tufts; t++) {
    const near = rng() < 0.74;
    const depthFromEdge = near ? Math.pow(rng(), 1.6) * nearLimit : rng() * Math.min(14, Math.abs(maxX - minX));
    const x = innerEdge + innerSign * depthFromEdge + (rng() - 0.5) * 0.25;
    if (x < minX + 0.05 || x > maxX - 0.05) continue;
    const z = zNear + rng() * zSpan;
    const densityFade = near ? 1 : 0.65;
    if (rng() > densityFade) continue;
    const blades = 5 + Math.floor(rng() * 3);
    const tuftH = 0.05 + rng() * 0.09;
    for (let bl = 0; bl < blades; bl++) {
      const ang = rng() * Math.PI * 2;
      const off = rng() * 0.09;
      const bx = x + Math.cos(ang) * off;
      const bz = z + Math.sin(ang) * off;
      const h = tuftH * (0.65 + rng() * 0.5);
      const lean = (rng() - 0.5) * 0.16;
      const yaw = rng() * Math.PI;
      const wx = Math.cos(yaw) * 0.016;
      const wz = Math.sin(yaw) * 0.016;
      const baseL = [bx - wx, topY + 0.001, bz - wz];
      const baseR = [bx + wx, topY + 0.001, bz + wz];
      const tip = [bx + lean, topY + h, bz + lean * 0.6];
      const mid = [
        (baseL[0] + baseR[0]) * 0.5 + lean * 0.35,
        topY + h * 0.58,
        (baseL[2] + baseR[2]) * 0.5 + lean * 0.2,
      ];
      const midL = [baseL[0] + (mid[0] - baseL[0]) * 0.55, mid[1], baseL[2] + (mid[2] - baseL[2]) * 0.55];
      const midR = [baseR[0] + (mid[0] - baseR[0]) * 0.55, mid[1], baseR[2] + (mid[2] - baseR[2]) * 0.55];
      const lum = 0.84 + rng() * 0.3;
      const col: [number, number, number] = [lum * (0.92 + rng() * 0.1), lum * (0.96 + rng() * 0.1), lum * (0.76 + rng() * 0.16)];
      // Duplicate each blade triangle with reversed winding and an upward normal (FrontSide material),
      // so both faces read the same soft sky/key light as the lawn instead of flipping a normal downward.
      const nLen0 = Math.hypot(-Math.sin(yaw), 1.2, Math.cos(yaw)) || 1;
      const n: [number, number, number] = [-Math.sin(yaw) * 0.35 / nLen0, 1.2 / nLen0, Math.cos(yaw) * 0.35 / nLen0];
      const nbLen = Math.hypot(n[0] + lean * 0.9, n[1], n[2] + lean * 0.5) || 1;
      const nb: [number, number, number] = [(n[0] + lean * 0.9) / nbLen, n[1] / nbLen, (n[2] + lean * 0.5) / nbLen];
      pushFlatTri(b, baseL, baseR, midR, n, col);
      pushFlatTri(b, baseR, baseL, midR, n, col);
      pushFlatTri(b, baseL, midR, midL, n, col);
      pushFlatTri(b, midL, midR, baseL, n, col);
      pushFlatTri(b, midL, midR, tip, nb, col);
      pushFlatTri(b, midR, midL, tip, nb, col);
    }
  }
  mesh.geometry = toLocalGeometry(buffToGeometry(b), mesh);
  const grassMat = raw.clone() as THREE.MeshStandardMaterial;
  grassMat.roughness = Math.max(0.88, raw.roughness);
  grassMat.metalness = 0;
  grassMat.envMapIntensity = 0.32;
  grassMat.vertexColors = true;
  grassMat.side = THREE.FrontSide;
  grassMat.needsUpdate = true;
  mesh.material = grassMat;
  (mesh.userData as Record<string, unknown>).stageDetail = 'ground';
  summary.groundDetails++;
}

/* ----------------------------- outdoor sky & lighting ----------------------------- */

function makeSkyGradientTexture(): THREE.DataTexture {
  const w = 8;
  const h = 128;
  const data = new Uint8Array(w * h * 4);
  // sRGB endpoints: pale haze at horizon -> clear azure zenith
  const horizon: [number, number, number] = [223, 235, 246];
  const mid: [number, number, number] = [150, 194, 234];
  const zenith: [number, number, number] = [72, 132, 208];
  for (let y = 0; y < h; y++) {
    const t = y / (h - 1);
    let r: number, g: number, b: number;
    if (t < 0.45) {
      const k = smoothstep(0, 0.45, t);
      r = horizon[0] + (mid[0] - horizon[0]) * k;
      g = horizon[1] + (mid[1] - horizon[1]) * k;
      b = horizon[2] + (mid[2] - horizon[2]) * k;
    } else {
      const k = smoothstep(0.45, 1, t);
      r = mid[0] + (zenith[0] - mid[0]) * k;
      g = mid[1] + (zenith[1] - mid[1]) * k;
      b = mid[2] + (zenith[2] - mid[2]) * k;
    }
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      data[idx] = Math.round(r);
      data[idx + 1] = Math.round(g);
      data[idx + 2] = Math.round(b);
      data[idx + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

function hexToSrgb(hex: string | undefined): [number, number, number] | null {
  if (!hex) return null;
  try {
    const c = new THREE.Color(hex);
    const s = new THREE.Color().copy(c).convertLinearToSRGB();
    return [s.r, s.g, s.b];
  } catch {
    return null;
  }
}

function isWarmOutdoorCast(hex: string | undefined): boolean {
  const rgb = hexToSrgb(hex);
  if (!rgb) return false;
  return rgb[0] - rgb[2] > 0.12 && rgb[0] > 0.55;
}

function gradeOutdoorDay(ctx: StageDetailContext, summary: StageDetailSummary): void {
  const lighting = ctx.direction?.lighting;
  if (!lighting) return;
  const bgWarm = isWarmOutdoorCast(lighting.bgColor);
  const keyWarm = isWarmOutdoorCast(lighting.keyColor);
  const rimHot = typeof lighting.rimIntensity === 'number' && lighting.rimIntensity > 4.0;
  const needs = bgWarm || keyWarm || rimHot;
  if (!needs) return;

  if (bgWarm) {
    lighting.bgColor = '#cfe3f4';
    lighting.fogDensity = Math.min(0.01, Math.max(0.005, (lighting.fogDensity ?? 0.012) * 0.75));
  }
  lighting.keyColor = '#fff2e4';
  if (typeof lighting.keyIntensity === 'number') lighting.keyIntensity = clamp(lighting.keyIntensity, 1.7, 2.9);
  lighting.rimColor = '#ffe8c6';
  if (typeof lighting.rimIntensity === 'number') lighting.rimIntensity = clamp(lighting.rimIntensity, 1.0, 2.6);
  lighting.ambientIntensity = clamp(lighting.ambientIntensity ?? 0.85, 0.74, 0.98);
  summary.lightingGraded = true;

  const scene = ctx.scene;
  if (scene) {
    if (scene.background instanceof THREE.Color) {
      const sky = makeSkyGradientTexture();
      scene.background = sky;
      summary.skyGraded = true;
    }
    if (scene.fog && 'color' in scene.fog) {
      (scene.fog as THREE.Fog | THREE.FogExp2).color.set('#d8e7f5');
      if ((scene.fog as THREE.FogExp2).isFogExp2) {
        (scene.fog as THREE.FogExp2).density = Math.min(0.011, Math.max(0.004, (scene.fog as THREE.FogExp2).density * 0.78));
      }
    }
  }
}

/* ----------------------------- entry ----------------------------- */

function findMasterAudit(root: THREE.Object3D): unknown {
  let found: unknown = null;
  root.traverse((obj) => {
    if (found) return;
    const audit = (obj.userData as Record<string, unknown> | undefined)?.masterAudit;
    if (audit && typeof audit === 'object') {
      const schema = (audit as { schema?: string }).schema;
      if (!schema || schema.startsWith('vmaker.masterAudit.scene')) found = audit;
    }
  });
  return found;
}

export function applyStageDetail(root: THREE.Object3D, ctx: StageDetailContext = {}): StageDetailSummary {
  const summary: StageDetailSummary = {
    applied: false,
    canopiesUpgraded: 0,
    leaves: 0,
    twigs: 0,
    buildingsDetailed: 0,
    facadePieces: 0,
    groundDetails: 0,
    skyGraded: false,
    lightingGraded: false,
    trianglesBefore: 0,
    trianglesAfter: 0,
  };
  root.updateMatrixWorld(true);
  if (!findMasterAudit(root)) {
    summary.reason = 'no-masterAudit';
    return summary;
  }
  const infos = collectInfos(root);
  summary.trianglesBefore = infos.reduce((n, i) => n + i.tris, 0);
  const meshCountBefore = infos.length;
  const nameSnap = infos.map((i) => i.mesh.name).join('|');

  // 1. buildings first (uses original boxes of all meshes)
  const roleMatCache = new Map<FacadeRole, THREE.Material>();
  const buildingBodies = new Set<MeshInfo>();
  for (const info of infos) {
    if (info.mesh.userData?.stageDetail) continue;
    if (!isBuildingBody(info, infos)) continue;
    buildingBodies.add(info);
    upgradeBuilding(info, infos, roleMatCache, summary);
  }

  // 2. foliage canopies (with stem sibling evidence)
  for (const info of infos) {
    if (buildingBodies.has(info) || info.mesh.userData?.stageDetail) continue;
    if (!isFoliageLike(info) || !isRoundedBlob(info)) continue;
    const stem = findStemInfo(info, infos);
    if (!stem) continue;
    upgradeCanopy(info, stem, summary);
  }

  // 3. ground: fallen leaf litter + grass tufts
  for (const info of infos) {
    if (buildingBodies.has(info) || info.mesh.userData?.stageDetail) continue;
    if (!info.mat) continue;
    const axisAligned = isAxisAlignedBoxLike(info);
    const flatGround =
      axisAligned &&
      info.size.y <= 0.35 &&
      Math.min(info.size.x, info.size.z) >= 2.5 &&
      info.center.y >= -0.8 &&
      info.center.y <= 0.6 &&
      !info.textured &&
      isFoliageLike(info) &&
      info.tris <= 12;
    if (flatGround) {
      const hue = info.hsl.h * 360;
      if (hue >= 50) {
        upgradeGrassGround(info, summary);
        continue;
      }
    }
    // Fallen leaf meshes may carry arbitrary yaw/tilt, so no axis-aligned requirement here.
    const smallLitter =
      info.size.y <= 0.12 &&
      Math.max(info.size.x, info.size.z) <= 0.7 &&
      info.tris <= 24 &&
      info.box.max.y <= 0.45 &&
      !info.textured &&
      isFoliageLike(info);
    if (smallLitter) scatterFallenLeaves(info, summary);
  }

  // 4. outdoor sky/lighting correction (bright_day only)
  const mood = ctx.mood ?? ctx.direction?.lighting?.mood;
  if (mood === 'bright_day') gradeOutdoorDay(ctx, summary);

  root.updateMatrixWorld(true);
  const after = collectInfos(root);
  summary.trianglesAfter = after.reduce((n, i) => n + i.tris, 0);
  const meshCountAfter = after.length;
  const nameSnapAfter = after.map((i) => i.mesh.name).join('|');
  if (meshCountAfter !== meshCountBefore || nameSnapAfter !== nameSnap) {
    // Never add or reorder pickable meshes; report invariant breach in reason.
    summary.reason = 'mesh-set-changed';
  }
  summary.applied =
    summary.canopiesUpgraded + summary.buildingsDetailed + summary.groundDetails > 0 ||
    summary.skyGraded || summary.lightingGraded;
  if (!summary.applied && !summary.reason) summary.reason = 'no-semantic-evidence';
  return summary;
}
