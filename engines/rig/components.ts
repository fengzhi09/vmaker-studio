// 通用双足网格的分量运动归属修正：按几何连通块识别手臂、上衣、腿脚，
// 把手臂块完整归到同侧上臂/前臂/手，并禁止非手臂块受手臂骨驱动。只改权重，不动网格。
import type { Piece } from './biped-mesh.js';
import { clamp, smooth, Union, weldOf, type Bone } from './rig.js';

type V3 = [number, number, number];
type Arm = { s: number; S: V3; E: V3; W: V3; tip: V3; lenU: number; lenF: number; lenH: number; iU: number; iF: number; iH: number };
type Leg = { s: number; T: V3; K: V3; A: V3; toe: V3; iT: number; iK: number; iF: number };

const H = 1.76;
const lerp = (a: number, b: number, t: number) => (1 - t) * a + t * b;

function distT(p: V3, a: V3, b: V3): [number, number] {
  const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
  const apx = p[0] - a[0], apy = p[1] - a[1], apz = p[2] - a[2];
  const len2 = abx * abx + aby * aby + abz * abz;
  const t = len2 > 1e-12 ? clamp((apx * abx + apy * aby + apz * abz) / len2, 0, 1) : 0;
  const dx = apx - abx * t, dy = apy - aby * t, dz = apz - abz * t;
  return [Math.sqrt(dx * dx + dy * dy + dz * dz), t];
}

function chainDist(p: V3, points: V3[]): number {
  let best = Infinity;
  for (let i = 1; i < points.length; i++) best = Math.min(best, distT(p, points[i - 1], points[i])[0]);
  return best;
}

function writeTop(joints: Uint16Array, weights: Float32Array, base: number, js: number[], ws: number[]) {
  let i0 = -1, i1 = -1, i2 = -1, i3 = -1;
  let w0 = 0, w1 = 0, w2 = 0, w3 = 0;
  for (let k = 0; k < js.length; k++) {
    const j = js[k], v = ws[k];
    if (j < 0 || !(v > 1e-7)) continue;
    if (v > w0) { w3 = w2; i3 = i2; w2 = w1; i2 = i1; w1 = w0; i1 = i0; w0 = v; i0 = j; }
    else if (v > w1) { w3 = w2; i3 = i2; w2 = w1; i2 = i1; w1 = v; i1 = j; }
    else if (v > w2) { w3 = w2; i3 = i2; w2 = v; i2 = j; }
    else if (v > w3) { w3 = v; i3 = j; }
  }
  const total = w0 + w1 + w2 + w3;
  if (!(total > 1e-9)) return false;
  const fill = i0 >= 0 ? i0 : 0;
  joints[base] = i0 >= 0 ? i0 : fill; weights[base] = w0 / total;
  joints[base + 1] = i1 >= 0 ? i1 : fill; weights[base + 1] = w1 / total;
  joints[base + 2] = i2 >= 0 ? i2 : fill; weights[base + 2] = w2 / total;
  joints[base + 3] = i3 >= 0 ? i3 : fill; weights[base + 3] = w3 / total;
  return true;
}

/** 去掉手臂权重并归一剩余槽位；返回剩余权重之和。 */
function stripArm(joints: Uint16Array, weights: Float32Array, base: number, isArm: Uint8Array) {
  let sum = 0;
  for (let k = 0; k < 4; k++) {
    const w = weights[base + k];
    if (!(w > 0)) { weights[base + k] = 0; continue; }
    if (isArm[joints[base + k]]) weights[base + k] = 0;
    else sum += w;
  }
  if (sum > 1e-6) for (let k = 0; k < 4; k++) weights[base + k] /= sum;
  return sum;
}

export function repairComponents(parts: Piece[], bones: Bone[], joints: Uint16Array, weights: Float32Array): void {
  const index = new Map<string, number>();
  bones.forEach((bone, i) => index.set(bone.name, i));
  const idx = (name: string) => index.get(name) ?? -1;
  const at = (name: string): V3 => {
    const i = index.get(name);
    if (i === undefined) return [0, 0, 0];
    const r = bones[i].rest;
    return [r[0], r[1], r[2]];
  };
  const isArm = new Uint8Array(bones.length);
  for (let i = 0; i < bones.length; i++) {
    if (/^(UpperArm|ForeArm|Hand)\./.test(bones[i].name)) isArm[i] = 1;
  }
  const hipsI = idx('Hips'), spineI = idx('Spine'), chestI = idx('Chest'), neckI = idx('Neck'), headI = idx('Head');
  const hips = at('Hips'), spine = at('Spine'), chest = at('Chest'), neck = at('Neck'), head = at('Head');
  const hipY = hips[1], centerX = hips[0], spineY = spine[1], chestY = chest[1], neckY = neck[1], headY = head[1];
  const hwSpine = clamp(0.22 * Math.abs(spineY - hipY), 0.022 * H, 0.055 * H);
  const hwChest = clamp(0.22 * Math.abs(chestY - spineY), 0.022 * H, 0.055 * H);
  const hwNeck = clamp(0.24 * Math.abs(neckY - chestY), 0.022 * H, 0.06 * H);
  const hwHead = clamp(0.65 * Math.abs(headY - neckY), 0.02 * H, 0.045 * H);
  const torsoChain: V3[] = [hips, spine, chest, neck, head];

  const makeArm = (s: number, side: 'L' | 'R'): Arm => {
    const S = at('UpperArm.' + side), E = at('ForeArm.' + side), W = at('Hand.' + side);
    let dx = W[0] - E[0], dy = W[1] - E[1], dz = W[2] - E[2];
    let len = Math.hypot(dx, dy, dz);
    if (!(len > 1e-6)) { dx = W[0] - S[0]; dy = W[1] - S[1]; dz = W[2] - S[2]; len = Math.hypot(dx, dy, dz) || 1; }
    const lenEW = Math.hypot(W[0] - E[0], W[1] - E[1], W[2] - E[2]);
    const handLen = clamp(0.68 * lenEW, 0.06 * H, 0.13 * H);
    const ux = dx / len, uy = dy / len, uz = dz / len;
    return {
      s, S, E, W, tip: [W[0] + ux * handLen, W[1] + uy * handLen, W[2] + uz * handLen],
      lenU: Math.hypot(E[0] - S[0], E[1] - S[1], E[2] - S[2]),
      lenF: lenEW, lenH: handLen,
      iU: idx('UpperArm.' + side), iF: idx('ForeArm.' + side), iH: idx('Hand.' + side),
    };
  };
  const arms: Arm[] = [makeArm(1, 'L'), makeArm(-1, 'R')];
  const makeLeg = (s: number, side: 'L' | 'R'): Leg => {
    const T = at('Thigh.' + side), K = at('Shin.' + side), A = at('Foot.' + side);
    return { s, T, K, A, toe: [A[0], A[1] * 0.15, A[2] + 0.07 * H], iT: idx('Thigh.' + side), iK: idx('Shin.' + side), iF: idx('Foot.' + side) };
  };
  const legs: Leg[] = [makeLeg(1, 'L'), makeLeg(-1, 'R')];

  const writeArm = (base: number, arm: Arm, p: V3) => {
    const [dU, tu] = distT(p, arm.S, arm.E);
    const [dF, tf] = distT(p, arm.E, arm.W);
    const [dH, th] = distT(p, arm.W, arm.tip);
    let sArc = tu * arm.lenU, best = dU;
    if (dF < best) { best = dF; sArc = arm.lenU + tf * arm.lenF; }
    if (dH < best) { sArc = arm.lenU + arm.lenF + th * arm.lenH; }
    const eT = smooth((sArc - (arm.lenU - 0.055 * H)) / (0.11 * H));
    const wT = smooth((sArc - (arm.lenU + arm.lenF - 0.04 * H)) / (0.08 * H));
    const wU = 1 - eT, wF = eT * (1 - wT), wH = eT * wT;
    const fill = arm.iU >= 0 ? arm.iU : 0;
    joints[base] = arm.iU >= 0 ? arm.iU : fill; weights[base] = wU;
    joints[base + 1] = arm.iF >= 0 ? arm.iF : fill; weights[base + 1] = wF;
    joints[base + 2] = arm.iH >= 0 ? arm.iH : fill; weights[base + 2] = wH;
    joints[base + 3] = fill; weights[base + 3] = 0;
  };

  const writeTorso = (base: number, p: V3) => {
    const y = p[1];
    const tSpine = smooth((y - (spineY - hwSpine)) / (2 * hwSpine));
    const tChest = smooth((y - (chestY - hwChest)) / (2 * hwChest));
    const tNeck = smooth((y - (neckY - hwNeck)) / (2 * hwNeck));
    const tHead = smooth((y - (headY - hwHead)) / (2 * hwHead));
    const wH = 1 - tSpine;
    const wSp = Math.max(0, tSpine - tChest);
    const wC = Math.max(0, tChest - tNeck);
    const wN = Math.max(0, tNeck - tHead);
    const wHead = Math.max(0, tHead);
    writeTop(joints, weights, base, [hipsI, spineI, chestI, neckI, headI], [wH, wSp, wC, wN, wHead]);
  };

  const legParts = (leg: Leg, p: V3) => {
    const dT = distT(p, leg.T, leg.K)[0], dS = distT(p, leg.K, leg.A)[0], dF = distT(p, leg.A, leg.toe)[0];
    const lv = clamp(1 - smooth((p[1] - (hipY - 0.055 * H)) / (0.11 * H)), 0, 1);
    let fg = 1 - smooth((p[1] - (leg.A[1] + 0.005 * H)) / (0.05 * H));
    const footProx = 1 - smooth((dF - 0.05 * H) / (0.06 * H));
    fg = clamp(fg * (0.30 + 0.70 * clamp(footProx, 0, 1)), 0, 1);
    const rr2 = (0.03 * H) ** 2;
    const st = 1 / ((dT * dT + rr2) ** 2), ss = 1 / ((dS * dS + rr2) ** 2);
    const sum = st + ss;
    const rest = lv * (1 - fg);
    return [lv * fg, sum > 0 ? rest * st / sum : rest, sum > 0 ? rest * ss / sum : 0, lv] as const;
  };
  const writeLeg = (base: number, leg: Leg, p: V3) => {
    const [wF, wT, wK, lv] = legParts(leg, p);
    writeTop(joints, weights, base, [hipsI, leg.iT, leg.iK, leg.iF], [1 - lv, wT, wK, wF]);
  };
  /** 跨越中线的下装（裙摆、短裤）在极端顶点缺失时仍保持左右腿平滑混合。 */
  const writeLegBlend = (base: number, p: V3) => {
    const [fL, tL, kL, lv] = legParts(legs[0], p), [fR, tR, kR] = legParts(legs[1], p);
    const w = 0.022 * H;
    const sl = smooth((p[0] - centerX + w) / (2 * w)), sr = 1 - sl;
    writeTop(joints, weights, base,
      [hipsI, legs[0].iT, legs[0].iK, legs[0].iF, legs[1].iT, legs[1].iK, legs[1].iF],
      [1 - lv, sl * tL, sl * kL, sl * fL, sr * tR, sr * kR, sr * fR]);
  };

  let offset = 0;
  for (const piece of parts) {
    const position = piece.position;
    const count = Math.floor(position.length / 3);
    const indexArr = piece.index;
    const weld = weldOf(position);
    const union = new Union(count);
    for (let t = 0; t + 2 < indexArr.length; t += 3) {
      const a = weld[indexArr[t]], b = weld[indexArr[t + 1]], c = weld[indexArr[t + 2]];
      union.join(a, b); union.join(a, c);
    }
    const groups = new Map<number, Set<number>>();
    for (let t = 0; t + 2 < indexArr.length; t += 3) {
      for (let e = 0; e < 3; e++) {
        const v = indexArr[t + e];
        const root = union.find(weld[v]);
        let set = groups.get(root);
        if (!set) { set = new Set(); groups.set(root, set); }
        set.add(v);
      }
    }
    for (const members of groups.values()) {
      if (members.size < 5) continue;
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
      let cx = 0, cy = 0, cz = 0;
      for (const v of members) {
        const x = position[3 * v], y = position[3 * v + 1], z = position[3 * v + 2];
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
        cx += x; cy += y; cz += z;
      }
      const n = members.size;
      cx /= n; cy /= n; cz /= n;
      const straddle = minX < centerX - 0.015 && maxX > centerX + 0.015;
      const spanY = maxY - minY;
      // 跨中线的宽大连体裙摆：横向按整幅宽度平滑混合左右腿，纵向从双脚→小腿→大腿→髋连续过渡。
      // 每段过渡互不重叠，任一顶点最多驱动四根骨骼。
      if (straddle && maxX - minX > 0.24 * H && maxZ - minZ > 0.18 * H
        && minY < 0.25 * H && maxY < 0.7 * H && spanY > 0.23 * H) {
        const halfW = (maxX - minX) * 0.5;
        for (const v of members) {
          const base = 4 * (offset + v);
          const x = position[3 * v], y = position[3 * v + 1];
          const t = clamp((y - minY) / spanY, 0, 1);
          const sL = clamp(0.5 + 0.35 * smooth((x - centerX) / halfW), 0.15, 0.85), sR = 1 - sL;
          const toShin = smooth((t - 0.05) / 0.25);
          const toThigh = smooth((t - 0.44) / 0.20);
          const toHips = smooth((t - 0.68) / 0.18);
          const legW = 1 - toHips, lower = legW * (1 - toThigh);
          const wFoot = lower * (1 - toShin), wShin = lower * toShin, wThigh = legW * toThigh;
          writeTop(joints, weights, base,
            [hipsI, legs[0].iT, legs[1].iT, legs[0].iK, legs[1].iK, legs[0].iF, legs[1].iF],
            [toHips, sL * wThigh, sR * wThigh, sL * wShin, sR * wShin, sL * wFoot, sR * wFoot]);
        }
        continue;
      }

      // 连通整身网格：沿用原蒙皮，只清理躯干中轴上的手臂权重并平滑极端跳变。
      if (maxY - minY > 0.75 * H && minX < centerX - 0.05 && maxX > centerX + 0.05) {
        const shoulderX = Math.max(Math.abs(arms[0].S[0] - centerX), Math.abs(arms[1].S[0] - centerX));
        for (const v of members) {
          const g = offset + v, base = 4 * g;
          const x = position[3 * v], y = position[3 * v + 1];
          if (Math.abs(x - centerX) < shoulderX * 0.65 && y < neckY) {
            if (stripArm(joints, weights, base, isArm) <= 1e-6) {
              const p: V3 = [x, y, position[3 * v + 2]];
              if (y < hipY) {
                if (straddle) writeLegBlend(base, p);
                else writeLeg(base, legs[x >= centerX ? 0 : 1], p);
              } else writeTorso(base, p);
            }
          }
        }
        // 一次受限平滑：只处理相邻顶点权重差过大的极端过渡。
        const neighbor = new Map<number, number[]>();
        for (let t = 0; t + 2 < indexArr.length; t += 3) {
          const a = indexArr[t], b = indexArr[t + 1], c = indexArr[t + 2];
          if (!members.has(a)) continue;
          for (const [u, v] of [[a, b], [b, a], [b, c], [c, b], [c, a], [a, c]] as const) {
            let list = neighbor.get(u);
            if (!list) { list = []; neighbor.set(u, list); }
            list.push(v);
          }
        }
        for (const v of members) {
          const list = neighbor.get(v);
          if (!list || !list.length) continue;
          const base = 4 * (offset + v);
          const wm = new Map<number, number>();
          for (let k = 0; k < 4; k++) if (weights[base + k] > 1e-6) wm.set(joints[base + k], weights[base + k]);
          let extreme = false;
          for (const u of list) {
            const ub = 4 * (offset + u);
            let diff = 0;
            const seen = new Set<number>();
            for (let k = 0; k < 4; k++) if (weights[ub + k] > 1e-6) {
              seen.add(joints[ub + k]);
              diff += Math.abs(weights[ub + k] - (wm.get(joints[ub + k]) ?? 0));
            }
            for (const [j, w] of wm) if (!seen.has(j)) diff += w;
            if (diff > 1.1) { extreme = true; break; }
          }
          if (!extreme) continue;
          const mean = new Map<number, number>();
          for (const u of list) {
            const ub = 4 * (offset + u);
            for (let k = 0; k < 4; k++) if (weights[ub + k] > 1e-6) {
              mean.set(joints[ub + k], (mean.get(joints[ub + k]) ?? 0) + weights[ub + k] / list.length);
            }
          }
          const js: number[] = [], ws: number[] = [];
          const keys = new Set([...wm.keys(), ...mean.keys()]);
          for (const j of keys) {
            const cur = wm.get(j) ?? 0, avg = mean.get(j) ?? 0;
            js.push(j); ws.push(lerp(cur, avg, 0.25));
          }
          writeTop(joints, weights, base, js, ws);
        }
        continue;
      }

      const side = cx >= centerX ? 0 : 1;
      const sideSign = side === 0 ? 1 : -1;
      let avgArm = 0, avgTorso = 0, avgLeg = 0;
      for (const v of members) {
        const p: V3 = [position[3 * v], position[3 * v + 1], position[3 * v + 2]];
        const a = arms[side];
        avgArm += Math.min(distT(p, a.S, a.E)[0], distT(p, a.E, a.W)[0], distT(p, a.W, a.tip)[0]);
        avgTorso += chainDist(p, torsoChain);
        const l = legs[side];
        avgLeg += Math.min(distT(p, l.T, l.K)[0], distT(p, l.K, l.A)[0], distT(p, l.A, l.toe)[0]);
      }
      avgArm /= n; avgTorso /= n; avgLeg /= n;
      const sideOffset = sideSign * (cx - centerX);
      const arm = arms[side];
      const shoulderOff = Math.abs(arm.S[0] - centerX);
      const dxSW = Math.abs(arm.W[0] - arm.S[0]), dySW = Math.abs(arm.W[1] - arm.S[1]);
      // 胳膊横向展开（T/A）：同侧且落在手臂高度带；远端 x>0.33 的手掌和手背必然归手臂。
      const spread = dxSW > 0.16 && dxSW > dySW * 0.6;
      const armLo = Math.min(arm.S[1], arm.E[1], arm.W[1], arm.tip[1]);
      const armHi = Math.max(arm.S[1], arm.E[1], arm.W[1], arm.tip[1]);
      const spreadArm = spread && cy > armLo - 0.12 && cy < armHi + 0.12
        && (sideOffset > 0.30 || (cy > hipY + 0.07 && sideOffset > Math.max(0.145, shoulderOff - 0.04)));
      // 垂手姿：不跨中线、位于身体 0.255~0.78 高度带、整块横向靠外。
      // 掌心贴近腿时 avgArm 可能反而更大，故用掌/前臂小块的几何特征兜底，避免落在腿骨权重分支。
      const hangArm = !spread && cy > 0.255 * H && cy < 0.78 * H
        && sideOffset >= clamp(0.80 * shoulderOff, 0.158, 0.185)
        && (avgArm < avgLeg || (minY > 0.22 * H
          && sideSign * (sideSign > 0 ? minX - centerX : maxX - centerX) > 0.115
          && maxY - minY < 0.35 * H));
      const nearArm = avgArm < 0.13 && avgArm < avgTorso && avgArm < avgLeg;
      const armLike = !straddle && sideOffset > 0.03 && minY > 0.10 && cy < neckY + 0.14
        && maxY < neckY + 0.28 && !(cy < hipY + 0.03 && sideOffset < 0.155)
        && (nearArm || spreadArm || hangArm);
      if (armLike) {
        for (const v of members) {
          const base = 4 * (offset + v);
          writeArm(base, arm, [position[3 * v], position[3 * v + 1], position[3 * v + 2]]);
        }
        continue;
      }
      const legLike = !straddle && sideOffset > 0.01 && cy < hipY - 0.02 && minY < hipY - 0.1;
      for (const v of members) {
        const g = offset + v, base = 4 * g;
        const p: V3 = [position[3 * v], position[3 * v + 1], position[3 * v + 2]];
        if (legLike) { writeLeg(base, legs[side], p); continue; }
        // 非手臂分量永不受手臂骨驱动：去掉手臂槽后按类别补齐。
        if (stripArm(joints, weights, base, isArm) > 1e-4) continue;
        if (cy < hipY) {
          if (straddle) writeLegBlend(base, p);
          else writeLeg(base, legs[side], p);
        }
        else if (cy > neckY + 0.02) writeTop(joints, weights, base, [neckI, headI], [0.25, 0.75]);
        else writeTorso(base, p);
      }
    }
    offset += count;
  }
}
