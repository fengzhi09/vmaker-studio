import * as THREE from 'three';

/** 明确刷毛语义标记：仅匹配刷毛/刷束/刷丝/bristle，不误伤普通尖刺/轮胎/圆锥/盒体。 */
export const BRISTLE_TUFT_TOKENS = /刷毛|刷束|刷丝|bristle/i;

export type BristleTuftPartLike = {
  name?: string;
  role?: string;
  shape?: string;
  size?: readonly number[] | [number, number, number];
  polarCount?: number;
  polarRadius?: number;
  polarTilt?: number;
};

export type BristleTuftMeta = {
  schema: 'vmaker.bristleTuft.v1';
  /** 名义设计包络 [sx, sy, sz]，用于接地轴向延长后如实重算 masterAudit 对角线。 */
  envelope: [number, number, number];
  /** 几何局部根端平面（朝向轮毂/轴心一端）。 */
  rootLocalY: number;
  strandCount: number;
  strandRadius: number;
  rootClusterFraction: number;
  tipClusterFraction: number;
  tipRadiusScale: number;
  radialSegments: number;
};

const OUTER_STRAND_COUNT = 6;
export const BRISTLE_TUFT_STRAND_COUNT = 1 + OUTER_STRAND_COUNT;
const STRAND_RADIUS_FRACTION = 0.17;
const ROOT_CLUSTER_FRACTION = 0.28;
const TIP_CLUSTER_FRACTION = 0.66;
const TIP_RADIUS_SCALE = 0.82;

export function clampedBristleSize(size: readonly number[] | undefined): [number, number, number] {
  const raw = size ?? [1, 1, 1];
  const sx = Math.max(0.008, Number(raw[0]) || 1);
  const sy = Math.max(0.008, Number(raw[1]) || 1);
  const sz = Math.max(0.008, Number(raw[2]) || 1);
  return [sx, sy, sz];
}

/** 单股刷丝半径：取细长截面较小包络半径的固定比例，保证多股纤维真实可见且不超出名义截面。 */
export function bristleStrandRadius(sx: number, sz: number): number {
  return (Math.min(sx, sz) / 2) * STRAND_RADIUS_FRACTION;
}

/**
 * 仅对“明确刷毛/刷束/刷丝/bristle 标记 + role=rotor + 细长 cone/cylinder + 径向极轴阵列”
 * 启用细丝束几何；其余普通尖刺、单件、盒体、轮胎及非径向阵列全部保持原逻辑。
 */
export function isBristleTuftPart(part: BristleTuftPartLike): boolean {
  if (part.role !== 'rotor') return false;
  if (!BRISTLE_TUFT_TOKENS.test(part.name || '')) return false;
  const shape = part.shape || 'box';
  if (shape !== 'cone' && shape !== 'cylinder') return false;
  const [sx, sy, sz] = clampedBristleSize(part.size);
  if (!(sy > 2 * Math.max(sx, sz))) return false;
  const count = Number(part.polarCount);
  if (!(Number.isFinite(count) && count >= 2)) return false;
  const radius = Number(part.polarRadius ?? 0.2);
  if (!(Number.isFinite(radius) && radius > 0)) return false;
  const tilt = Number(part.polarTilt ?? 0);
  if (!(Number.isFinite(tilt) && tilt >= 60 && tilt <= 120)) return false;
  return true;
}

/**
 * 确定性多股截头锥刷丝束：局部 +Y 为刷尖径向外侧（-Y 为刷根朝轴心），
 * 根部端面与原极轴阵列几何一致，整体位于名义包络内；近轮毂聚拢、外端微张。
 */
export function buildBristleTuftGeometry(opts: {
  sx: number;
  sy: number;
  sz: number;
  radialSegments: number;
}): THREE.BufferGeometry {
  const sx = Math.max(0.008, Number(opts.sx) || 1);
  const sy = Math.max(0.008, Number(opts.sy) || 1);
  const sz = Math.max(0.008, Number(opts.sz) || 1);
  const radialSegments = Math.max(3, Math.floor(Number(opts.radialSegments) || 3));
  const rx = sx / 2;
  const rz = sz / 2;
  const strandRadius = bristleStrandRadius(sx, sz);
  const rootY = -sy / 2;
  const tipY = sy / 2;

  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const up = new THREE.Vector3(0, 1, 0);
  const scale = new THREE.Vector3(1, 1, 1);

  const appendStrand = (root: THREE.Vector3, tip: THREE.Vector3, rBottom: number, rTop: number): void => {
    const dir = tip.clone().sub(root);
    const height = dir.length();
    if (!(height > 1e-9)) return;
    const quat = new THREE.Quaternion().setFromUnitVectors(up, dir.clone().normalize());
    const midpoint = root.clone().add(tip).multiplyScalar(0.5);
    const strand = new THREE.CylinderGeometry(rTop, rBottom, height, radialSegments, 1, false);
    strand.applyMatrix4(new THREE.Matrix4().compose(midpoint, quat, scale));
    const pos = strand.getAttribute('position');
    const nor = strand.getAttribute('normal');
    const uv = strand.getAttribute('uv');
    const index = strand.getIndex();
    const base = positions.length / 3;
    for (let i = 0; i < pos.count; i++) {
      positions.push(pos.getX(i), pos.getY(i), pos.getZ(i));
      if (nor) normals.push(nor.getX(i), nor.getY(i), nor.getZ(i));
      if (uv) uvs.push(uv.getX(i), uv.getY(i));
    }
    if (index) {
      for (let i = 0; i < index.count; i++) indices.push(base + index.getX(i));
    } else {
      for (let i = 0; i < pos.count; i++) indices.push(base + i);
    }
    strand.dispose();
  };

  appendStrand(
    new THREE.Vector3(0, rootY, 0),
    new THREE.Vector3(0, tipY, 0),
    strandRadius,
    strandRadius * TIP_RADIUS_SCALE,
  );
  for (let i = 0; i < OUTER_STRAND_COUNT; i++) {
    const theta = (i / OUTER_STRAND_COUNT) * Math.PI * 2 + Math.PI / OUTER_STRAND_COUNT;
    const dx = Math.cos(theta);
    const dz = Math.sin(theta);
    const root = new THREE.Vector3(dx * rx * ROOT_CLUSTER_FRACTION, rootY, dz * rz * ROOT_CLUSTER_FRACTION);
    const tip = new THREE.Vector3(dx * rx * TIP_CLUSTER_FRACTION, tipY, dz * rz * TIP_CLUSTER_FRACTION);
    appendStrand(root, tip, strandRadius, strandRadius * TIP_RADIUS_SCALE);
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  if (normals.length === positions.length) geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  if (uvs.length === (positions.length / 3) * 2) geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  const rootLocalY = geometry.boundingBox ? geometry.boundingBox.min.y : rootY;
  const meta: BristleTuftMeta = {
    schema: 'vmaker.bristleTuft.v1',
    envelope: [sx, sy, sz],
    rootLocalY,
    strandCount: BRISTLE_TUFT_STRAND_COUNT,
    strandRadius,
    rootClusterFraction: ROOT_CLUSTER_FRACTION,
    tipClusterFraction: TIP_CLUSTER_FRACTION,
    tipRadiusScale: TIP_RADIUS_SCALE,
    radialSegments,
  };
  geometry.userData = { ...geometry.userData, bristleTuft: meta };
  return geometry;
}
