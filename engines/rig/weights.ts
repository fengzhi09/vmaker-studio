// 通用双足人形的蒙皮权重：按骨骼线段距离和归一化位置门控分区，分段处理头颈、躯干、双腿和双臂。
// 每个顶点固定 4 个槽，权重总和归一为 1；主动避免两腿之间串权和垂手黏到腰部。
import type { Bone } from './rig.js';

type V3 = [number, number, number];

const H = 1.76;
const clamp = (v: number, low: number, high: number) => Math.min(high, Math.max(low, v));
const smooth = (v: number) => { const t = clamp(v, 0, 1); return t * t * (3 - 2 * t); };
const lerp = (a: number, b: number, t: number) => (1 - t) * a + t * b;

function distSeg(p: V3, a: V3, b: V3): number {
  return segDistT(p, a, b)[0];
}

function segDistT(p: V3, a: V3, b: V3): [number, number] {
  const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
  const apx = p[0] - a[0], apy = p[1] - a[1], apz = p[2] - a[2];
  const len2 = abx * abx + aby * aby + abz * abz;
  const t = len2 > 1e-12 ? clamp((apx * abx + apy * aby + apz * abz) / len2, 0, 1) : 0;
  const dx = apx - abx * t, dy = apy - aby * t, dz = apz - abz * t;
  return [Math.sqrt(dx * dx + dy * dy + dz * dz), t];
}

export function weightBiped(position: Float32Array, bones: Bone[]): { joints: Uint16Array; weights: Float32Array } {
  const n = Math.floor(position.length / 3);
  const joints = new Uint16Array(4 * n);
  const weights = new Float32Array(4 * n);
  const index = new Map<string, number>();
  bones.forEach((bone, i) => index.set(bone.name, i));
  const idxOf = (name: string) => index.get(name) ?? -1;
  const at = (name: string): V3 => {
    const i = index.get(name);
    if (i === undefined) return [0, 0, 0];
    const rest = bones[i].rest;
    return [rest[0], rest[1], rest[2]];
  };

  const hips = at('Hips'), spine = at('Spine'), chest = at('Chest');
  const neck = at('Neck'), head = at('Head'), jaw = at('Jaw');
  const hipY = hips[1];
  const centerX = hips[0];
  const neckY = neck[1], spineY = spine[1], chestY = chest[1], headY = head[1], jawY = jaw[1];

  const hipsI = idxOf('Hips'), spineI = idxOf('Spine'), chestI = idxOf('Chest');
  const neckI = idxOf('Neck'), headI = idxOf('Head'), jawI = idxOf('Jaw');

  const hwSpine = clamp(0.22 * Math.abs(spineY - hipY), 0.022 * H, 0.055 * H);
  const hwChest = clamp(0.22 * Math.abs(chestY - spineY), 0.022 * H, 0.055 * H);
  const hwNeck = clamp(0.24 * Math.abs(neckY - chestY), 0.022 * H, 0.06 * H);
  const hwHead = clamp(0.65 * Math.abs(headY - neckY), 0.02 * H, 0.045 * H);
  const jawZ = jaw[2];

  type Arm = { s: number; S: V3; E: V3; W: V3; tip: V3; lenU: number; lenF: number; lenH: number; iU: number; iF: number; iH: number };
  const makeArm = (s: number, side: 'L' | 'R'): Arm => {
    const S = at('UpperArm.' + side), E = at('ForeArm.' + side), W = at('Hand.' + side);
    let dx = W[0] - E[0], dy = W[1] - E[1], dz = W[2] - E[2];
    let len = Math.hypot(dx, dy, dz);
    if (!(len > 1e-6)) {
      dx = W[0] - S[0]; dy = W[1] - S[1]; dz = W[2] - S[2];
      len = Math.hypot(dx, dy, dz) || 1;
    }
    const lenEW = Math.hypot(W[0] - E[0], W[1] - E[1], W[2] - E[2]);
    const handLen = clamp(0.68 * lenEW, 0.06 * H, 0.13 * H);
    const ux = dx / len, uy = dy / len, uz = dz / len;
    return {
      s, S, E, W, tip: [W[0] + ux * handLen, W[1] + uy * handLen, W[2] + uz * handLen],
      lenU: Math.hypot(E[0] - S[0], E[1] - S[1], E[2] - S[2]),
      lenF: lenEW,
      lenH: handLen,
      iU: idxOf('UpperArm.' + side), iF: idxOf('ForeArm.' + side), iH: idxOf('Hand.' + side),
    };
  };
  const arms: Arm[] = [makeArm(1, 'L'), makeArm(-1, 'R')];

  type Leg = { s: number; T: V3; K: V3; A: V3; toe: V3; iT: number; iK: number; iF: number };
  const makeLeg = (s: number, side: 'L' | 'R'): Leg => {
    const T = at('Thigh.' + side), K = at('Shin.' + side), A = at('Foot.' + side);
    return {
      s, T, K, A,
      toe: [A[0], A[1] * 0.15, A[2] + 0.07 * H],
      iT: idxOf('Thigh.' + side), iK: idxOf('Shin.' + side), iF: idxOf('Foot.' + side),
    };
  };
  const legs: Leg[] = [makeLeg(1, 'L'), makeLeg(-1, 'R')];

  const nb = bones.length;
  const col = new Float64Array(nb);
  const armMask = [0, 0], armU = [0, 0], armF = [0, 0], armH = [0, 0];
  const dThigh = [0, 0], dShin = [0, 0], dFoot = [0, 0];
  const p: V3 = [0, 0, 0];

  for (let i = 0; i < n; i++) {
    const x = position[3 * i], y = position[3 * i + 1], z = position[3 * i + 2];
    p[0] = x; p[1] = y; p[2] = z;
    const xoff = x - centerX;
    col.fill(0);

    // 躯干到头部：沿高度做平滑的逐节过渡。
    const tSpine = smooth((y - (spineY - hwSpine)) / (2 * hwSpine));
    const tChest = smooth((y - (chestY - hwChest)) / (2 * hwChest));
    const tNeck = smooth((y - (neckY - hwNeck)) / (2 * hwNeck));
    const tHead = smooth((y - (headY - hwHead)) / (2 * hwHead));
    const wH = 1 - tSpine;
    const wSp = Math.max(0, tSpine - tChest);
    const wC = Math.max(0, tChest - tNeck);
    const wN = Math.max(0, tNeck - tHead);
    const wHead = Math.max(0, tHead);

    // 手臂门控：优先用肩宽侧界的主臂包络，超界顶点整份归同侧手臂；高度门控排除头帽、裙摆。
    const upperFade = 1 - smooth((y - (neckY + 0.04 * H)) / (0.05 * H));
    const lowerFade = smooth((y - (hipY - 0.30 * H)) / (0.05 * H));
    let armTotal = 0;
    for (let k = 0; k < 2; k++) {
      armMask[k] = 0; armU[k] = 0; armF[k] = 0; armH[k] = 0;
      const arm = arms[k];
      if (arm.s * xoff <= 0) continue;
      const [dU, tu] = segDistT(p, arm.S, arm.E);
      const [dF, tf] = segDistT(p, arm.E, arm.W);
      const [dH, th] = segDistT(p, arm.W, arm.tip);
      const dArm = Math.min(dU, dF, dH);
      const sw = clamp(Math.abs(arm.S[0] - centerX), 0.065 * H, 0.115 * H);
      const lo = sw - 0.015 * H;
      const hi = clamp(sw + 0.02 * H, 0.10 * H, 0.13 * H);
      const lateral = smooth((arm.s * xoff - lo) / Math.max(1e-4, hi - lo));
      const prox = 1 - smooth((dArm - 0.035 * H) / (0.04 * H));
      const armZ = (arm.S[2] + arm.E[2] + arm.W[2]) / 3;
      const backGate = smooth((z - (armZ - 0.16 * H)) / (0.08 * H));
      const mask = clamp(Math.max(lateral, prox) * upperFade * lowerFade * backGate, 0, 1);
      if (mask <= 1e-5) continue;
      armMask[k] = mask;
      armTotal += mask;
      // 沿臂轴弧长百分比分配上臂/前臂/手，肘腕过渡区之外整段绑定。
      const lU = arm.lenU, lF = arm.lenF, lH = arm.lenH;
      let sArc = tu * lU;
      let bestD = dU;
      if (dF < bestD) { bestD = dF; sArc = lU + tf * lF; }
      if (dH < bestD) { sArc = lU + lF + th * lH; }
      const eT = smooth((sArc - (lU - 0.055 * H)) / (0.11 * H));
      const wT = smooth((sArc - (lU + lF - 0.04 * H)) / (0.08 * H));
      armU[k] = 1 - eT;
      armF[k] = eT * (1 - wT);
      armH[k] = eT * wT;
    }
    const armScale = armTotal > 1 ? 1 / armTotal : 1;
    const armWeightTotal = Math.min(1, armTotal);
    for (let k = 0; k < 2; k++) {
      const m = armMask[k] * armScale;
      if (m <= 1e-7) continue;
      const arm = arms[k];
      if (arm.iU >= 0) col[arm.iU] += m * armU[k];
      if (arm.iF >= 0) col[arm.iF] += m * armF[k];
      if (arm.iH >= 0) col[arm.iH] += m * armH[k];
    }

    // 腿部：先按到腿骨链的距离判断是否为实体腿，再按 x 位置拆分左右；裙摆中央两侧自然混合。
    let maxProx = 0;
    for (let k = 0; k < 2; k++) {
      const leg = legs[k];
      const dT = distSeg(p, leg.T, leg.K);
      const dS = distSeg(p, leg.K, leg.A);
      dThigh[k] = dT; dShin[k] = dS; dFoot[k] = distSeg(p, leg.A, leg.toe);
      const dLeg = Math.min(dT, dS, dFoot[k]);
      const prox = 1 - smooth((dLeg - 0.045 * H) / (0.06 * H));
      if (prox > maxProx) maxProx = prox;
    }
    const blendW = lerp(0.022 * H, 0.006 * H, smooth(maxProx));
    const sideL = smooth((xoff + blendW) / (2 * blendW));
    const sideR = smooth((-xoff + blendW) / (2 * blendW));
    const legVert = 1 - smooth((y - (hipY - 0.055 * H)) / (0.11 * H));
    const legFactor = smooth(clamp(maxProx * 1.35, 0, 1));
    const legMask = clamp(legVert * legFactor * (1 - armWeightTotal), 0, 1);
    if (legMask > 1e-6) {
      const rr = 0.03 * H, rr2 = rr * rr;
      for (let k = 0; k < 2; k++) {
        const sg = k === 0 ? sideL : sideR;
        if (sg <= 1e-6) continue;
        const leg = legs[k];
        const footProx = 1 - smooth((dFoot[k] - 0.05 * H) / (0.06 * H));
        let fg = 1 - smooth((y - (leg.A[1] + 0.005 * H)) / (0.05 * H));
        fg *= 0.30 + 0.70 * clamp(footProx, 0, 1);
        fg = clamp(fg, 0, 1);
        const part = legMask * sg;
        if (leg.iF >= 0) col[leg.iF] += part * fg;
        const st = 1 / ((dThigh[k] * dThigh[k] + rr2) ** 2);
        const ss = 1 / ((dShin[k] * dShin[k] + rr2) ** 2);
        const sum = st + ss;
        const rest = part * (1 - fg);
        if (sum > 0) {
          if (leg.iT >= 0) col[leg.iT] += rest * st / sum;
          if (leg.iK >= 0) col[leg.iK] += rest * ss / sum;
        } else if (leg.iT >= 0) col[leg.iT] += rest;
      }
    }

    // 躯干与头部只占剩余份额。
    const remTorso = Math.max(0, 1 - armWeightTotal - legMask);
    if (remTorso > 1e-6) {
      let jawGate = 0;
      if (wHead > 1e-5) {
        const lower = 1 - smooth((y - (jawY - 0.019 * H)) / (0.024 * H));
        const front = smooth((z - (jawZ - 0.02 * H)) / (0.055 * H));
        const lateral = 1 - smooth((Math.abs(x - centerX) - 0.03 * H) / (0.04 * H));
        jawGate = clamp(lower * front * lateral, 0, 1);
      }
      if (wHead > 1e-6) {
        if (jawI >= 0 && jawGate > 1e-6) {
          col[jawI] += remTorso * wHead * jawGate;
          if (headI >= 0) col[headI] += remTorso * wHead * (1 - jawGate);
        } else if (headI >= 0) col[headI] += remTorso * wHead;
      }
      if (hipsI >= 0) col[hipsI] += remTorso * wH;
      if (spineI >= 0) col[spineI] += remTorso * wSp;
      if (chestI >= 0) col[chestI] += remTorso * wC;
      if (neckI >= 0) col[neckI] += remTorso * wN;
    }

    // 取最大的四个骨权重并归一化。
    let i0 = 0, i1 = 0, i2 = 0, i3 = 0;
    let w0 = 0, w1 = 0, w2 = 0, w3 = 0;
    for (let k = 0; k < nb; k++) {
      const v = col[k];
      if (!(v > 1e-7)) continue;
      if (v > w0) { w3 = w2; i3 = i2; w2 = w1; i2 = i1; w1 = w0; i1 = i0; w0 = v; i0 = k; }
      else if (v > w1) { w3 = w2; i3 = i2; w2 = w1; i2 = i1; w1 = v; i1 = k; }
      else if (v > w2) { w3 = w2; i3 = i2; w2 = v; i2 = k; }
      else if (v > w3) { w3 = v; i3 = k; }
    }
    const base = 4 * i;
    const total = w0 + w1 + w2 + w3;
    if (!(total > 1e-9)) {
      joints[base] = hipsI >= 0 ? hipsI : 0;
      weights[base] = 1;
      continue;
    }
    joints[base] = i0; joints[base + 1] = i1; joints[base + 2] = i2; joints[base + 3] = i3;
    weights[base] = w0 / total; weights[base + 1] = w1 / total;
    weights[base + 2] = w2 / total; weights[base + 3] = w3 / total;
  }
  return { joints, weights };
}
