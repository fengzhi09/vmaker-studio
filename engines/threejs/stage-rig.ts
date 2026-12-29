import { clampNumber } from './stage-motion.js';

export type PartBox = {
  name: string;
  center: [number, number, number];
  size: [number, number, number];
  emissive?: boolean;
};

const FRONT_TOKENS = /(^|[^a-z])(front|fore|face)([^a-z]|$)|前面|前盖|前保|前灯|前脸|正面|前杠|显示|屏幕|屏|灯条|灯罩|灯带|lens|screen|display|beacon|emitter|sensor|双目|镜头/i;
const REAR_TOKENS = /(^|[^a-z])(back|rear|tail)([^a-z]|$)|后面|后盖|后保|后灯|背面|后杠|充电|触点|散热|排风|charge|recharge|exhaust|vent/i;

/** 通用硬表面道具正面轴推断：优先“前/后”语义部件质心差，其次发光/面板特征，再返回 0。 */
export function detectFrontYaw(parts: PartBox[]): { yaw: number; confidence: number } {
  if (parts.length < 2) return { yaw: 0, confidence: 0 };
  let frontW = 0, fx = 0, fy = 0, fz = 0;
  let rearW = 0, rx = 0, ry = 0, rz = 0;
  let allX = 0, allZ = 0, allN = 0;
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const p of parts) {
    const n = p.name || '';
    const weight = Math.max(0.2, p.size[0] * p.size[1] * p.size[2]) ** 0.35;
    allX += p.center[0];
    allZ += p.center[2];
    allN++;
    minX = Math.min(minX, p.center[0]);
    maxX = Math.max(maxX, p.center[0]);
    minZ = Math.min(minZ, p.center[2]);
    maxZ = Math.max(maxZ, p.center[2]);
    const isFront = FRONT_TOKENS.test(n);
    const isRear = REAR_TOKENS.test(n);
    if (isFront && !isRear) {
      frontW += weight;
      fx += p.center[0] * weight;
      fy += p.center[2] * weight;
    } else if (isRear && !isFront) {
      rearW += weight;
      rx += p.center[0] * weight;
      ry += p.center[2] * weight;
    }
  }
  const diag = Math.max(0.05, Math.hypot(maxX - minX, maxZ - minZ));
  let vx = 0;
  let vz = 0;
  let confidence = 0;
  if (frontW > 0 && rearW > 0) {
    vx = fx / frontW - rx / rearW;
    vz = fy / frontW - ry / rearW;
    confidence = Math.min(1, Math.hypot(vx, vz) / diag);
  } else if (frontW > 0 && allN > 0) {
    vx = fx / frontW - allX / allN;
    vz = fy / frontW - allZ / allN;
    confidence = Math.min(0.8, Math.hypot(vx, vz) / diag);
  } else {
    let emW = 0, ex = 0, ez = 0;
    for (const p of parts) {
      if (!p.emissive) continue;
      emW++;
      ex += p.center[0];
      ez += p.center[2];
    }
    if (emW > 0 && allN > 0) {
      vx = ex / emW - allX / allN;
      vz = ez / emW - allZ / allN;
      confidence = Math.min(0.6, Math.hypot(vx, vz) / diag);
    }
  }
  const len = Math.hypot(vx, vz);
  if (confidence < 0.08 || len < 1e-4) return { yaw: 0, confidence: 0 };
  // 前后特征质心在单一坐标轴上近似对齐时吸附到 0/π，避免单侧小部件（如充电触点）引入几度偏转。
  if (Math.abs(vx) < 0.12 * Math.abs(vz)) return { yaw: vz >= 0 ? 0 : Math.PI, confidence };
  if (Math.abs(vz) < 0.12 * Math.abs(vx)) return { yaw: vx >= 0 ? Math.PI / 2 : -Math.PI / 2, confidence };
  return { yaw: Math.atan2(vx, vz), confidence };
}

export type RotorKind = 'wheel' | 'brush';

export type RotorAxisTuple = [number, number, number];

const ROTOR_BRUSH_TOKENS = /刷|扫把|扫帚|滚刷|边刷|毛刷|brush|broom|sweeper|roller|mop/i;
const ROTOR_WHEEL_TOKENS = /轮|车轮|轮胎|轮盖|轮毂|滚轮|wheel|tyre|tire|hub|rim/i;

/** 几何兜底分类：横向轴(X)+圆盘才按轮子；Y/Z 轴默认按刷盘/端刷，避免见到横向圆柱就当轮子。 */
export function defaultRotorKindFromAxis(axisInActor: [number, number, number]): RotorKind {
  const ax = Math.abs(axisInActor[0]);
  const ay = Math.abs(axisInActor[1]);
  const az = Math.abs(axisInActor[2]);
  return ax >= 0.62 && ax >= ay && ax >= az ? 'wheel' : 'brush';
}

/** 语义名称/分组优先于几何轴；刷类关键词优先，防止“滚刷/边刷”横向轴被误判为车轮。 */
export function rotorKindFromActorAxis(axisInActor: [number, number, number], name = ''): RotorKind {
  if (ROTOR_BRUSH_TOKENS.test(name)) return 'brush';
  if (ROTOR_WHEEL_TOKENS.test(name)) return 'wheel';
  return defaultRotorKindFromAxis(axisInActor);
}

/**
 * 旋转轴的局部方向约定：回转体/车削件（cylinder/cone/lathe）默认绕局部 Y，X/Z 半径近似相等且 Y 不同；
 * 其他几何按最薄轴推断（兼容旧 GLB）。返回局部单位轴（符号由 canonicalAxisDirection 统一）。
 */
export function inferSpinAxisFromBoxSize(size: [number, number, number]): RotorAxisTuple {
  const x = Math.abs(size[0]);
  const y = Math.abs(size[1]);
  const z = Math.abs(size[2]);
  const max = Math.max(x, y, z);
  if (!(max > 1e-12)) return [0, 1, 0];
  if (Math.abs(x - z) <= 0.22 * Math.max(x, z, 1e-12) && Math.abs(y - Math.min(x, z)) > 0.08 * max) {
    return [0, 1, 0];
  }
  if (x <= y && x <= z) return [1, 0, 0];
  if (y <= z) return [0, 1, 0];
  return [0, 0, 1];
}

/** 统一旋转轴正方向：绝对值最大的分量取正，保证同轴左右/前后零件的角度符号一致。 */
export function canonicalAxisDirection(axis: [number, number, number]): RotorAxisTuple {
  const len = Math.hypot(axis[0], axis[1], axis[2]);
  if (!(len > 1e-12)) return [0, 1, 0];
  let x = axis[0] / len;
  let y = axis[1] / len;
  let z = axis[2] / len;
  const ax = Math.abs(x);
  const ay = Math.abs(y);
  const az = Math.abs(z);
  let sign = 1;
  if (ax >= ay && ax >= az) sign = x < 0 ? -1 : 1;
  else if (ay >= az) sign = y < 0 ? -1 : 1;
  else sign = z < 0 ? -1 : 1;
  if (sign < 0) {
    x = -x;
    y = -y;
    z = -z;
  }
  return [x, y, z];
}

/**
 * 极轴阵列单项变换（角度约定）：索引沿阵列局部 +Y 从 +Z 向 +X 逆时针分布，位置 = (sin a, 0, cos a) * radius。
 * - box 等常规形体保持旧语义：仅绕阵列 Y 轴 yaw = a + polarTilt。
 * - cylinder/cone（长轴默认局部 +Y）：polarTilt 为真实径向倾角，0 沿 +Y，+90 时局部 +Y（尖端）指向径向外侧，
 *   根部（-Y）指向轴心并与转盘重叠；四元数按 qYaw(a) * qTiltX(tilt) 组合。
 */
export function polarArrayItemTransform(input: {
  shape?: string;
  index: number;
  count: number;
  radius: number;
  tiltDeg: number;
}): { position: [number, number, number]; quaternion: [number, number, number, number]; radialTilt: boolean } {
  const count = Math.max(1, Math.round(input.count));
  const ang = (input.index / count) * Math.PI * 2;
  const radius = Number.isFinite(input.radius) ? input.radius : 0;
  const position: [number, number, number] = [Math.sin(ang) * radius, 0, Math.cos(ang) * radius];
  const tilt = (Number.isFinite(input.tiltDeg) ? input.tiltDeg : 0) * Math.PI / 180;
  const radialTilt = input.shape === 'cylinder' || input.shape === 'cone';
  if (!radialTilt) {
    const half = (ang + tilt) / 2;
    return { position, quaternion: [0, Math.sin(half), 0, Math.cos(half)], radialTilt: false };
  }
  const st = Math.sin(tilt / 2);
  const ct = Math.cos(tilt / 2);
  const sy = Math.sin(ang / 2);
  const cy = Math.cos(ang / 2);
  // qYaw(ang) * qTiltX(tilt)
  return {
    position,
    quaternion: [cy * st, sy * ct, -sy * st, cy * ct],
    radialTilt: true,
  };
}


/** 刷盘左右侧向内旋转的方向符号：右侧(+X)绕 +Y 负向、左侧(-X)绕 +Y 正向。 */
export function brushSideSign(centerX: number, name = '', index = 0): number {
  if (Math.abs(centerX) > 0.02) return centerX >= 0 ? -1 : 1;
  if (/(^|[^a-z])(right|r)([^a-z]|$)|右/i.test(name)) return -1;
  if (/(^|[^a-z])(left|l)([^a-z]|$)|左/i.test(name)) return 1;
  return index % 2 === 0 ? -1 : 1;
}

export function rotorRadiusFromSize(size: [number, number, number]): number {
  return Math.max(0.015, Math.max(size[0], size[1], size[2]) / 2);
}

/** 角度由累计路程驱动（与滚动无滑移一致），刷盘按半径放大转速并随左右侧反向向内聚拢。 */
export function computeRotorAngle(input: {
  kind: RotorKind;
  sideSign: number;
  radius: number;
  pathDistance: number;
  time: number;
  explicitSpinSpeed?: number;
  brushDriveRatio?: number;
}): number {
  const r = Math.max(0.015, input.radius);
  if (input.kind === 'wheel') {
    return (input.pathDistance / r) * input.sideSign;
  }
  const ratio = clampNumber(input.brushDriveRatio ?? 1.6, 0.2, 6);
  const drive = (input.pathDistance * ratio) / r;
  const extra = (input.explicitSpinSpeed ?? 0) * input.time;
  return (drive + extra) * input.sideSign;
}
