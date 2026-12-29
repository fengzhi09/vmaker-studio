import * as THREE from 'three';
import {
  brushSideSign,
  canonicalAxisDirection,
  inferSpinAxisFromBoxSize,
  rotorKindFromActorAxis,
  type RotorKind,
} from './stage-rig.js';
import { BRISTLE_TUFT_TOKENS } from './brush-geometry.js';

/**
 * 旋转控制约定：
 * - 角度单位为弧度，正方向为右手绕 canonical 轴（绝对值最大的分量取正：+X/+Y/+Z）旋转；
 * - 同一同轴总成（轴共线且同类型）共用同一个 assembly 与 radius/sideSign，保证轮胎/轮盖/轮毂或盘/盖/刷束刚性同步；
 * - 兼容旧 GLB：角色在单 mesh 上时按几何中心重定轴；角色在父 Group 时整组绕父组局部 +Y 公共枢轴旋转，且不重复收集子件。
 */
export type RotorControl = {
  target: THREE.Object3D;
  isGroup: boolean;
  baseQuat: THREE.Quaternion;
  localAxis: THREE.Vector3;
  kind: RotorKind;
  sideSign: number;
  radius: number;
  assembly: number;
};

function roleOf(name: string): string {
  const m = /__role_([a-z_]+)$/.exec(name || '');
  return m ? m[1]! : '';
}

/** 深度优先收集旋转枢轴：父节点带 role=rotor 时整组作为单一枢轴，剪枝子件避免各自绕自身/多次转动。 */
export function collectRotorNodes(root: THREE.Object3D): THREE.Object3D[] {
  const out: THREE.Object3D[] = [];
  const visit = (obj: THREE.Object3D) => {
    if (roleOf(obj.name) === 'rotor') {
      out.push(obj);
      return;
    }
    for (const child of obj.children) visit(child);
  };
  visit(root);
  return out;
}

function quatLocalTo(node: THREE.Object3D, stopAt: THREE.Object3D): THREE.Quaternion {
  const total = new THREE.Quaternion();
  let cur: THREE.Object3D | null = node;
  while (cur && cur !== stopAt) {
    total.premultiply(cur.quaternion.clone());
    cur = cur.parent;
  }
  total.normalize();
  return total;
}

function semanticNames(node: THREE.Object3D, stopAt: THREE.Object3D): string {
  const parts: string[] = [];
  let cur: THREE.Object3D | null = node;
  while (cur && cur !== stopAt) {
    const nm = (cur.name || '')
      .replace(/__role_[a-z_]+$/, '')
      .replace(/^Group__/, '')
      .trim();
    if (nm) parts.push(nm);
    cur = cur.parent;
  }
  return parts.join(' ');
}

function radialExtentOfGeometry(
  geometry: THREE.BufferGeometry,
  axis: THREE.Vector3,
  matrix?: THREE.Matrix4,
): number {
  const pos = geometry.getAttribute('position');
  if (!pos || pos.count === 0) return 0;
  let maxR = 0;
  const v = new THREE.Vector3();
  const step = Math.max(1, Math.floor(pos.count / 20000));
  for (let i = 0; i < pos.count; i += step) {
    v.fromBufferAttribute(pos, i);
    if (matrix) v.applyMatrix4(matrix);
    const along = v.dot(axis);
    const rx = v.x - axis.x * along;
    const ry = v.y - axis.y * along;
    const rz = v.z - axis.z * along;
    const r = Math.hypot(rx, ry, rz);
    if (r > maxR) maxR = r;
  }
  return maxR;
}

function radialExtentOfGroup(pivot: THREE.Object3D, axisLocal: THREE.Vector3): number {
  const invPivot = new THREE.Matrix4().copy(pivot.matrixWorld).invert();
  let maxR = 0;
  const rel = new THREE.Matrix4();
  pivot.traverse((obj) => {
    if (obj === pivot) return;
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    rel.multiplyMatrices(invPivot, obj.matrixWorld);
    maxR = Math.max(maxR, radialExtentOfGeometry(mesh.geometry, axisLocal, rel));
  });
  return maxR;
}

function brushSideFor(
  kind: RotorKind,
  axisInActor: [number, number, number],
  localX: number,
  names: string,
  index: number,
): number {
  if (kind === 'wheel') return 1;
  const ax = Math.abs(axisInActor[0]);
  const ay = Math.abs(axisInActor[1]);
  const az = Math.abs(axisInActor[2]);
  // 横向滚刷（轴 X）像滚轮一样沿宽度同向滚动，不做左右反向聚拢。
  if (ax >= 0.62 && ax >= ay && ax >= az) return 1;
  return brushSideSign(localX, names, index);
}

type PendingEntry = {
  node: THREE.Object3D;
  isGroup: boolean;
  baseQuat: THREE.Quaternion;
  localAxis: THREE.Vector3;
  canonicalActor: [number, number, number];
  perp: THREE.Vector3;
  kind: RotorKind;
  sideSign: number;
  radius: number;
};

export function setupRotorControls(root: THREE.Object3D, actorRoot: THREE.Object3D): RotorControl[] {
  const nodes = collectRotorNodes(root);
  if (nodes.length === 0) return [];
  actorRoot.updateMatrixWorld(true);

  // 旧 GLB 兼容：单 mesh 旋转件按几何包围盒中心重定旋转中心，不改变世界位置；父组保持自身枢轴。
  for (const node of nodes) {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh) continue;
    const geom = mesh.geometry;
    geom.computeBoundingBox();
    if (!geom.boundingBox) continue;
    const center = geom.boundingBox.getCenter(new THREE.Vector3());
    if (center.lengthSq() > 1e-12) {
      geom.translate(-center.x, -center.y, -center.z);
      const baseQuat = mesh.quaternion.clone();
      const offset = center.applyQuaternion(baseQuat).multiply(mesh.scale);
      mesh.position.add(offset);
    }
  }
  actorRoot.updateMatrixWorld(true);

  const rootBox = new THREE.Box3().setFromObject(root);
  const frameCenterLocal = rootBox.isEmpty()
    ? new THREE.Vector3()
    : actorRoot.worldToLocal(rootBox.getCenter(new THREE.Vector3()));

  const entries: PendingEntry[] = [];
  for (let index = 0; index < nodes.length; index++) {
    const node = nodes[index]!;
    const mesh = node as THREE.Mesh;
    const isGroup = !mesh.isMesh;
    const baseQuat = node.quaternion.clone();
    const qActor = quatLocalTo(node, actorRoot);

    let axisLocalCandidate: THREE.Vector3;
    if (isGroup) {
      // 极轴阵列组绕阵列平面法线（局部 +Y）旋转，绕共同枢轴而非各子件自身中心。
      axisLocalCandidate = new THREE.Vector3(0, 1, 0);
    } else {
      mesh.geometry.computeBoundingBox();
      const bb = mesh.geometry.boundingBox;
      if (!bb) continue;
      const s = bb.getSize(new THREE.Vector3());
      const axis = inferSpinAxisFromBoxSize([s.x, s.y, s.z]);
      axisLocalCandidate = new THREE.Vector3(axis[0], axis[1], axis[2]);
    }
    const axisActorRaw = axisLocalCandidate.clone().applyQuaternion(qActor).normalize();
    const canonical = canonicalAxisDirection([axisActorRaw.x, axisActorRaw.y, axisActorRaw.z]);
    const canonicalVec = new THREE.Vector3(canonical[0], canonical[1], canonical[2]);
    const localAxis = canonicalVec.clone().applyQuaternion(qActor.clone().invert()).normalize();

    const worldPos = new THREE.Vector3().setFromMatrixPosition(node.matrixWorld);
    const localPos = actorRoot.worldToLocal(worldPos.clone());
    const names = semanticNames(node, actorRoot);
    // 明确刷毛/刷束/刷丝/bristle 标记优先归为刷类，避免英文 bristle 横向轴被几何兜底误判为车轮。
    const kind = BRISTLE_TUFT_TOKENS.test(names) ? 'brush' : rotorKindFromActorAxis(canonical, names);
    const sideSign = brushSideFor(kind, canonical, localPos.x - frameCenterLocal.x, names, index);

    let radius = 0.015;
    if (isGroup) {
      node.updateMatrixWorld(true);
      radius = Math.max(0.015, radialExtentOfGroup(node, localAxis));
    } else {
      mesh.geometry.computeBoundingBox();
      radius = Math.max(0.015, radialExtentOfGeometry(mesh.geometry, localAxis));
    }
    const perp = localPos.clone().sub(canonicalVec.clone().multiplyScalar(localPos.dot(canonicalVec)));
    entries.push({
      node, isGroup, baseQuat, localAxis, canonicalActor: canonical, perp, kind, sideSign, radius,
    });
  }
  if (entries.length === 0) return [];

  const maxRadiusAll = Math.max(...entries.map((e) => e.radius));
  const lineTolerance = Math.max(1e-4, 0.05 * maxRadiusAll);

  type Assembly = { axis: THREE.Vector3; perp: THREE.Vector3; kind: RotorKind; radius: number; sideSign: number };
  const assemblies: Assembly[] = [];
  const entryAssembly: number[] = [];
  for (const entry of entries) {
    const axis = new THREE.Vector3(entry.canonicalActor[0], entry.canonicalActor[1], entry.canonicalActor[2]);
    let found = -1;
    for (let a = 0; a < assemblies.length; a++) {
      const asm = assemblies[a]!;
      if (asm.kind !== entry.kind) continue;
      if (Math.abs(asm.axis.dot(axis)) < 0.999) continue;
      if (asm.perp.distanceTo(entry.perp) > lineTolerance) continue;
      found = a;
      break;
    }
    if (found < 0) {
      assemblies.push({ axis, perp: entry.perp.clone(), kind: entry.kind, radius: entry.radius, sideSign: entry.sideSign });
      found = assemblies.length - 1;
    } else {
      const asm = assemblies[found]!;
      asm.radius = Math.max(asm.radius, entry.radius);
    }
    entryAssembly.push(found);
  }

  return entries.map((entry, i) => {
    const asm = assemblies[entryAssembly[i]!]!;
    return {
      target: entry.node,
      isGroup: entry.isGroup,
      baseQuat: entry.baseQuat,
      localAxis: entry.localAxis,
      kind: entry.kind,
      sideSign: asm.sideSign,
      radius: asm.radius,
      assembly: entryAssembly[i]!,
    };
  });
}

export function applyRotorAngle(ctrl: RotorControl, angle: number, tmpQ: THREE.Quaternion): void {
  tmpQ.setFromAxisAngle(ctrl.localAxis, angle);
  ctrl.target.quaternion.copy(ctrl.baseQuat).multiply(tmpQ);
}

/** 每个同轴 assembly 只求值一次角度并应用到全部零件，避免同总成内部出现转速/相位漂移。 */
export function applyRotorAssemblyAngles(
  controls: RotorControl[],
  computeAngle: (ctrl: RotorControl) => number,
  tmpQ: THREE.Quaternion,
): void {
  const angles = new Map<number, number>();
  for (const ctrl of controls) {
    let angle = angles.get(ctrl.assembly);
    if (angle === undefined) {
      angle = computeAngle(ctrl);
      angles.set(ctrl.assembly, angle);
    }
    applyRotorAngle(ctrl, angle, tmpQ);
  }
}
