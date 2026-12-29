import { clampNumber, lerpAngle, smoothStep, wrapAngle } from './stage-motion.js';

export type StageKeyframe = {
  t: number;
  pos: [number, number, number];
  lookAt: [number, number, number];
};

export type SubjectBox = {
  center: [number, number, number];
  half: [number, number, number];
  role: 'person' | 'prop';
  height: number;
  lead?: boolean;
  /** 硬表面道具正面朝向（世界 Y 轴弧度，正面 = +Z 时 0）。 */
  frontYaw?: number;
};

export type OccluderBox = {
  min: [number, number, number];
  max: [number, number, number];
};

export type CameraSolveResult = {
  pos: [number, number, number];
  lookAt: [number, number, number];
  distance: number;
};

export function sortKeyframes(keys: StageKeyframe[]): StageKeyframe[] {
  return [...keys].sort((a, b) => a.t - b.t);
}

function smoothRatio(r: number): number {
  return r < 0.5 ? 2 * r * r : 1 - Math.pow(-2 * r + 2, 2) / 2;
}

export function sampleKeyframes(sorted: StageKeyframe[], u: number): { pos: [number, number, number]; lookAt: [number, number, number] } {
  const first = sorted[0]!;
  if (sorted.length === 1 || u <= first.t) return { pos: first.pos, lookAt: first.lookAt };
  const last = sorted[sorted.length - 1]!;
  if (u >= last.t) return { pos: last.pos, lookAt: last.lookAt };
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    if (u >= a.t && u <= b.t) {
      const span = Math.max(1e-5, b.t - a.t);
      const e = smoothRatio(clampNumber((u - a.t) / span, 0, 1));
      return {
        pos: [
          a.pos[0] + (b.pos[0] - a.pos[0]) * e,
          a.pos[1] + (b.pos[1] - a.pos[1]) * e,
          a.pos[2] + (b.pos[2] - a.pos[2]) * e,
        ],
        lookAt: [
          a.lookAt[0] + (b.lookAt[0] - a.lookAt[0]) * e,
          a.lookAt[1] + (b.lookAt[1] - a.lookAt[1]) * e,
          a.lookAt[2] + (b.lookAt[2] - a.lookAt[2]) * e,
        ],
      };
    }
  }
  return { pos: last.pos, lookAt: last.lookAt };
}

/** 关键帧机位方位角跨度；跨度大说明导演意图环绕，不能强制纠正到道具正面。 */
export function keyframeOrbitSpan(sorted: StageKeyframe[]): number {
  if (sorted.length < 2) return 0;
  const az0 = Math.atan2(sorted[0]!.pos[0] - sorted[0]!.lookAt[0], sorted[0]!.pos[2] - sorted[0]!.lookAt[2]);
  let span = 0;
  for (let i = 1; i < sorted.length; i++) {
    const k = sorted[i]!;
    const az = Math.atan2(k.pos[0] - k.lookAt[0], k.pos[2] - k.lookAt[2]);
    span = Math.max(span, Math.abs(wrapAngle(az - az0)));
  }
  return span;
}

const COVERAGE_BY_FRAMING: Record<string, number> = {
  特写: 0.74,
  近景: 0.6,
  中景: 0.46,
  全景: 0.32,
  远景: 0.2,
};

type Basis = {
  fx: number;
  fy: number;
  fz: number;
  rx: number;
  rz: number;
  ux: number;
  uy: number;
  uz: number;
};

function makeBasis(dir: [number, number, number]): Basis {
  const [dx, dy, dz] = dir;
  const fx = -dx;
  const fy = -dy;
  const fz = -dz;
  let rx = -fz;
  let rz = fx;
  let rl = Math.hypot(rx, rz);
  if (rl < 1e-5) {
    rx = 1;
    rz = 0;
    rl = 1;
  }
  rx /= rl;
  rz /= rl;
  const ux = -rz * fy;
  const uy = rz * fx - rx * fz;
  const uz = rx * fy;
  return { fx, fy, fz, rx, rz, ux, uy, uz };
}

function dirFromAngles(az: number, elev: number): [number, number, number] {
  const h = Math.cos(elev);
  return [Math.sin(az) * h, Math.sin(elev), Math.cos(az) * h];
}

/** 相对 lookAt 的投影约束：所有主体包围盒角点都落在视野安全边距内所需的最小相机距离。 */
function fitDistance(
  subjects: SubjectBox[],
  lookAt: [number, number, number],
  dir: [number, number, number],
  limX: number,
  limY: number,
): number {
  const b = makeBasis(dir);
  let fit = 0.35;
  for (const s of subjects) {
    for (let i = 0; i < 8; i++) {
      const sx = i & 1 ? 1 : -1;
      const sy = i & 2 ? 1 : -1;
      const sz = i & 4 ? 1 : -1;
      const px = s.center[0] + sx * s.half[0] - lookAt[0];
      const py = s.center[1] + sy * s.half[1] - lookAt[1];
      const pz = s.center[2] + sz * s.half[2] - lookAt[2];
      const projX = px * b.rx + pz * b.rz;
      const projY = px * b.ux + py * b.uy + pz * b.uz;
      const projF = px * b.fx + py * b.fy + pz * b.fz;
      fit = Math.max(fit, Math.abs(projX) / limX - projF, Math.abs(projY) / limY - projF);
    }
  }
  return fit;
}

function subjectsWithinView(
  subjects: SubjectBox[],
  pos: [number, number, number],
  lookAt: [number, number, number],
  tanV: number,
  tanH: number,
  margin: number,
): boolean {
  const fx = lookAt[0] - pos[0];
  const fy = lookAt[1] - pos[1];
  const fz = lookAt[2] - pos[2];
  const fl = Math.hypot(fx, fy, fz);
  if (fl < 1e-5) return false;
  const dir: [number, number, number] = [(pos[0] - lookAt[0]) / fl, (pos[1] - lookAt[1]) / fl, (pos[2] - lookAt[2]) / fl];
  const b = makeBasis(dir);
  const limX = tanH * margin;
  const limY = tanV * margin;
  for (const s of subjects) {
    const corners: Array<[number, number, number]> = [
      [s.center[0] - s.half[0], s.center[1] - s.half[1], s.center[2] - s.half[2]],
      [s.center[0] + s.half[0], s.center[1] + s.half[1], s.center[2] + s.half[2]],
      [s.center[0] - s.half[0], s.center[1] + s.half[1], s.center[2] + s.half[2]],
      [s.center[0] + s.half[0], s.center[1] - s.half[1], s.center[2] - s.half[2]],
    ];
    for (const c of corners) {
      const vx = c[0] - pos[0];
      const vy = c[1] - pos[1];
      const vz = c[2] - pos[2];
      const depth = vx * b.fx + vy * b.fy + vz * b.fz;
      if (depth < 0.12) return false;
      const px = vx * b.rx + vz * b.rz;
      const py = vx * b.ux + vy * b.uy + vz * b.uz;
      if (Math.abs(px) > limX * depth || Math.abs(py) > limY * depth) return false;
    }
  }
  return true;
}

function pointInBox(p: [number, number, number], box: OccluderBox, pad: number): boolean {
  return (
    p[0] >= box.min[0] - pad &&
    p[0] <= box.max[0] + pad &&
    p[1] >= box.min[1] - pad &&
    p[1] <= box.max[1] + pad &&
    p[2] >= box.min[2] - pad &&
    p[2] <= box.max[2] + pad
  );
}

/** 线段与 AABB 的 slab 相交测试（含起点内部）。 */
function segmentHitsBox(a: [number, number, number], b: [number, number, number], box: OccluderBox, pad: number): boolean {
  if (pointInBox(b, box, pad)) return false;
  let t0 = 0;
  let t1 = 1;
  for (let axis = 0; axis < 3; axis++) {
    const origin = a[axis]!;
    const delta = b[axis]! - origin;
    const min = box.min[axis]! - pad;
    const max = box.max[axis]! + pad;
    if (Math.abs(delta) < 1e-8) {
      if (origin < min || origin > max) return false;
      continue;
    }
    let ta = (min - origin) / delta;
    let tb = (max - origin) / delta;
    if (ta > tb) {
      const tmp = ta;
      ta = tb;
      tb = tmp;
    }
    t0 = Math.max(t0, ta);
    t1 = Math.min(t1, tb);
    if (t0 > t1) return false;
  }
  return true;
}

function cameraClear(
  pos: [number, number, number],
  lookAt: [number, number, number],
  subjects: SubjectBox[],
  occluders: OccluderBox[],
): boolean {
  for (const box of occluders) {
    if (pointInBox(pos, box, 0.2)) return false;
    if (segmentHitsBox(pos, lookAt, box, 0.08)) return false;
  }
  for (const s of subjects) {
    const c: [number, number, number] = [s.center[0], s.center[1], s.center[2]];
    for (const box of occluders) {
      if (segmentHitsBox(pos, c, box, 0.05)) return false;
    }
  }
  return true;
}

/** 从关键帧序列平滑采样环绕方位/俯仰（方位角按最短路径展开，俯仰取关键帧均值曲线），避免机位掠过主体时方向翻转。 */
function sampleOrbitDirection(keys: StageKeyframe[], u: number): [number, number, number] | null {
  const azOf = (k: StageKeyframe) => Math.atan2(k.pos[0] - k.lookAt[0], k.pos[2] - k.lookAt[2]);
  const elevOf = (k: StageKeyframe) =>
    Math.atan2(k.pos[1] - k.lookAt[1], Math.max(1e-4, Math.hypot(k.pos[0] - k.lookAt[0], k.pos[2] - k.lookAt[2])));
  if (keys.length === 1) {
    const az = azOf(keys[0]!);
    const el = clampNumber(elevOf(keys[0]!), -0.2, 0.42);
    return [Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)];
  }
  const first = keys[0]!;
  if (u <= first.t) {
    const az = azOf(first);
    const el = clampNumber(elevOf(first), -0.2, 0.42);
    return [Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)];
  }
  const last = keys[keys.length - 1]!;
  if (u >= last.t) {
    const az = azOf(last);
    const el = clampNumber(elevOf(last), -0.2, 0.42);
    return [Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)];
  }
  let accAz = azOf(first);
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i]!;
    const b = keys[i + 1]!;
    const azA = azOf(a);
    const bAz = azOf(b);
    const bUnwrapped = accAz + wrapAngle(bAz - azA);
    if (u >= a.t && u <= b.t) {
      const span = Math.max(1e-5, b.t - a.t);
      const e = smoothRatio(clampNumber((u - a.t) / span, 0, 1));
      const az = accAz + (bUnwrapped - accAz) * e;
      const elA = clampNumber(elevOf(a), -0.2, 0.42);
      const elB = clampNumber(elevOf(b), -0.2, 0.42);
      const el = elA + (elB - elA) * e;
      return [Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)];
    }
    accAz = bUnwrapped;
  }
  const az = azOf(last);
  const el = clampNumber(elevOf(last), -0.2, 0.42);
  return [Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)];
}

export function solveCameraFrame(input: {
  keyPos: [number, number, number];
  keyLookAt: [number, number, number];
  subjects: SubjectBox[];
  fovDeg: number;
  aspect: number;
  groundY: number;
  minCameraY: number;
  framing: string;
  orbitIntent: boolean;
  boundsMin?: [number, number, number];
  boundsMax?: [number, number, number];
  occluders?: OccluderBox[];
  /** 环绕镜头的关键帧序列与归一化时间：用于平滑提取方位/俯仰，避免关键帧掠过主体时方向翻转。 */
  orbitKeys?: StageKeyframe[];
  u?: number;
}): CameraSolveResult {
  const { keyPos, keyLookAt, subjects, fovDeg, aspect, groundY, minCameraY, framing, orbitIntent } = input;
  if (subjects.length === 0) {
    const pos: [number, number, number] = [keyPos[0], Math.max(minCameraY, keyPos[1]), keyPos[2]];
    let look: [number, number, number] = [keyLookAt[0], Math.max(groundY + 0.12, keyLookAt[1]), keyLookAt[2]];
    if (input.boundsMin && input.boundsMax) {
      look = [
        clampNumber(look[0], input.boundsMin[0], input.boundsMax[0]),
        clampNumber(look[1], input.boundsMin[1], input.boundsMax[1]),
        clampNumber(look[2], input.boundsMin[2], input.boundsMax[2]),
      ];
    }
    return { pos, lookAt: look, distance: Math.hypot(pos[0] - look[0], pos[1] - look[1], pos[2] - look[2]) };
  }

  // 主体聚类中心与散布半径
  const lead = subjects.find((s) => s.lead) ?? subjects[0]!;
  let cx = 0;
  let cy = 0;
  let cz = 0;
  let wsum = 0;
  for (const s of subjects) {
    const w = s === lead ? 1.8 : 1;
    cx += s.center[0] * w;
    cy += s.center[1] * w;
    cz += s.center[2] * w;
    wsum += w;
  }
  const center: [number, number, number] = [cx / wsum, cy / wsum, cz / wsum];
  // lookAt 锚定：关键帧瞄准仍在主体附近时尊重导演意图，偏离时平滑回收到主体中心
  const anchorOff = Math.hypot(keyLookAt[0] - center[0], keyLookAt[2] - center[2]);
  const keepLimit = Math.max(0.5, lead.height * 0.3);
  const recenterW = smoothStep(keepLimit, keepLimit * 1.8, anchorOff);
  const lookAt: [number, number, number] = [
    keyLookAt[0] + (center[0] - keyLookAt[0]) * recenterW,
    Math.max(groundY + 0.12, keyLookAt[1] + (center[1] - keyLookAt[1]) * recenterW),
    keyLookAt[2] + (center[2] - keyLookAt[2]) * recenterW,
  ];

  // 关键帧原始方位/俯仰与距离
  let kx = keyPos[0] - keyLookAt[0];
  let ky = keyPos[1] - keyLookAt[1];
  let kz = keyPos[2] - keyLookAt[2];
  let klen = Math.hypot(kx, ky, kz);
  if (klen < 1e-4) {
    kx = 0;
    ky = 0.18;
    kz = 1;
    klen = Math.hypot(kx, ky, kz);
  }
  kx /= klen;
  ky /= klen;
  kz /= klen;

  let baseAz = Math.atan2(kx, kz);
  let elev = clampNumber(Math.asin(clampNumber(ky, -1, 1)), -0.2, 0.42);
  let orbitDirection: [number, number, number] | null = null;
  if (orbitIntent && input.orbitKeys && input.orbitKeys.length > 0 && typeof input.u === 'number') {
    orbitDirection = sampleOrbitDirection(input.orbitKeys, input.u);
    if (orbitDirection) {
      baseAz = Math.atan2(orbitDirection[0], orbitDirection[2]);
      elev = clampNumber(Math.asin(clampNumber(orbitDirection[1], -1, 1)), -0.2, 0.42);
    }
  }

  // 硬表面道具：单体且无环绕意图时避免背面机位，倾向 3/4 正面
  if (subjects.length === 1 && lead.role === 'prop' && !orbitIntent && typeof lead.frontYaw === 'number') {
    const front = lead.frontYaw;
    const dot = Math.cos(wrapAngle(baseAz - front));
    const w = smoothStep(-0.08, -0.55, dot);
    if (w > 0.001) baseAz = lerpAngle(baseAz, front + 0.62, w);
  }

  const tanV = Math.tan((fovDeg * Math.PI) / 360);
  const tanH = tanV * aspect;
  const margin = 0.84;
  const limX = Math.max(1e-4, tanH * margin);
  const limY = Math.max(1e-4, tanV * margin);

  let target = COVERAGE_BY_FRAMING[framing] ?? 0.42;
  if (subjects.length > 1) target = Math.max(0.22, target * 0.68);
  if (lead.role === 'prop') {
    const propCap = framing === '特写' ? 0.78 : framing === '近景' ? 0.62 : 0.46;
    target = Math.min(target, propCap);
  }
  const span = Math.max(lead.height / (2 * tanV), (lead.half[0] * 2) / (2 * tanH));
  const idealDist = span / Math.max(0.08, target);

  // 非环绕镜头：在关键帧方位附近平滑寻找横向散布更小的机位方位（softmin 保证帧间连续）
  let bestAz = baseAz;
  let fitDist = fitDistance(subjects, lookAt, dirFromAngles(baseAz, elev), limX, limY);
  if (!orbitIntent && subjects.length > 1 && !orbitDirection) {
    {
      const steps = 13;
      // 关键帧原本就把主体框在理想覆盖内时强力偏向原方位，仅在横向散布迫使机位拉远时才让方位松弛
      const penMul = 0.45 + 4 * smoothStep(idealDist * 0.95, idealDist * 0.6, fitDist);
      const samples: Array<{ az: number; cost: number }> = [];
      let minCost = Infinity;
      for (let i = 0; i < steps; i++) {
        const dAz = (i / (steps - 1) - 0.5) * 1.4;
        const az = baseAz + dAz;
        const fit = fitDistance(subjects, lookAt, dirFromAngles(az, elev), limX, limY);
        const cost = fit + Math.abs(dAz) * idealDist * penMul;
        samples.push({ az, cost });
        if (cost < minCost) minCost = cost;
      }
      const temp = Math.max(0.25, idealDist * 0.12);
      let wsum = 0;
      let azSum = 0;
      for (const s of samples) {
        const w = Math.exp(-(s.cost - minCost) / temp);
        wsum += w;
        azSum += s.az * w;
      }
      const softAz = azSum / wsum;
      const softFit = fitDistance(subjects, lookAt, dirFromAngles(softAz, elev), limX, limY);
      if (softFit <= fitDist + 0.35) {
        bestAz = softAz;
        fitDist = softFit;
      }
    }
  }
  const dir = orbitDirection ?? dirFromAngles(bestAz, elev);

  const keyDist = Math.hypot(keyPos[0] - keyLookAt[0], keyPos[1] - keyLookAt[1], keyPos[2] - keyLookAt[2]);
  // 关键帧距离在合理区间时保留导演取景；主体太远时拉近到目标覆盖率，太近或被裁切时退到 fitDist
  const dist = Math.max(fitDist, Math.min(keyDist, Math.max(idealDist, fitDist)));

  let pos: [number, number, number] = [
    lookAt[0] + dir[0] * dist,
    Math.max(minCameraY, lookAt[1] + dir[1] * dist),
    lookAt[2] + dir[2] * dist,
  ];

  // 障碍物避让：机位落入灌木/墙体或视线被挡时，先抬高越过低矮障碍，再围绕主体偏转方位角
  const occluders = input.occluders ?? [];
  if (occluders.length > 0 && !cameraClear(pos, lookAt, subjects, occluders)) {
    const candidates: Array<[number, number, number]> = [];
    let askTop = -Infinity;
    for (const box of occluders) {
      const inside = pointInBox(pos, box, 0.2);
      const blocked =
        inside ||
        segmentHitsBox(pos, lookAt, box, 0.08) ||
        subjects.some((s) => segmentHitsBox(pos, [s.center[0], s.center[1], s.center[2]], box, 0.05));
      if (blocked) askTop = Math.max(askTop, box.max[1]);
    }
    if (askTop > groundY && askTop - groundY <= 2.8) {
      for (const lift of [0.32, 0.7, 1.2, 1.8]) {
        const y = Math.max(pos[1], askTop + lift);
        candidates.push([pos[0], y, pos[2]]);
      }
    }
    for (const dAz of [0.35, -0.35, 0.7, -0.7, 1.05, -1.05]) {
      const az = Math.atan2(pos[0] - lookAt[0], pos[2] - lookAt[2]) + dAz;
      const horiz = Math.hypot(pos[0] - lookAt[0], pos[2] - lookAt[2]);
      candidates.push([lookAt[0] + Math.sin(az) * horiz, pos[1], lookAt[2] + Math.cos(az) * horiz]);
    }
    for (const cand of candidates) {
      if (cand[1] < minCameraY) continue;
      if (!cameraClear(cand, lookAt, subjects, occluders)) continue;
      if (!subjectsWithinView(subjects, cand, lookAt, tanV, tanH, 1.0)) continue;
      pos = cand;
      break;
    }
  }

  return {
    pos,
    lookAt,
    distance: Math.hypot(pos[0] - lookAt[0], pos[1] - lookAt[1], pos[2] - lookAt[2]),
  };
}
