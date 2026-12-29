// 通用双足人形的骨骼拟合。输入是统一到“身高 1.76、脚底 y=0、朝前 +Z、左手 +X”的顶点坐标。
// 全部关节位置由占用栅格上的横向/纵向包络估计，不依赖旧版长袍的固定坐标。
import { reject } from './glb.js';
import type { Bone } from './rig.js';

type V3 = [number, number, number];
type Side = readonly [number, 'L' | 'R'];

const LEVELS = 100;
const SIDES: Side[] = [[1, 'L'], [-1, 'R']];
const clamp = (v: number, low: number, high: number) => Math.min(high, Math.max(low, v));
const smooth = (v: number) => { const t = clamp(v, 0, 1); return t * t * (3 - 2 * t); };
const lerp = (a: number, b: number, t: number) => (1 - t) * a + t * b;

function quantile(values: number[], p: number) {
  if (!values.length) return NaN;
  const sorted = values.slice().sort((a, b) => a - b);
  const at = (sorted.length - 1) * clamp(p, 0, 1);
  const lo = Math.floor(at), hi = Math.ceil(at);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (at - lo);
}

/** 用分段线性插值补齐稀疏行（低模的环间隙）留下的空层。 */
function fillMissing(arr: number[], valid: boolean[]) {
  const ids: number[] = [];
  for (let i = 0; i < arr.length; i++) if (valid[i]) ids.push(i);
  if (!ids.length) return;
  const first = ids[0], last = ids[ids.length - 1];
  for (let i = 0; i < first; i++) arr[i] = arr[first];
  for (let i = last + 1; i < arr.length; i++) arr[i] = arr[last];
  let k = 0;
  for (let i = first; i <= last; i++) {
    if (valid[i]) { k++; continue; }
    const a = ids[k - 1], b = ids[k];
    arr[i] = lerp(arr[a], arr[b], (i - a) / (b - a));
  }
}

/** 稳定地把球、盒、薄片和缺少基本人体轮廓的网格挡在拟合之前。 */
function rejectUnfit(position: Float32Array, minX: number, maxX: number, minZ: number, maxZ: number,
  W: number, D: number, H: number, width: number[], depth: number[], coverage: number) {
  if (!(W > 0) || !(D > 0)) reject('模型顶点共面或退化，无法识别直立人形。');
  if (D < 0.04 * H) reject('模型前后方向过薄，像平面或剃须刀片，无法识别为直立人形。');
  if (coverage < 0.45) reject('模型表面顶点只集中在少数高度，缺少连续的人体截面，无法识别为直立人形。');
  const depths: number[] = [];
  for (let l = 15; l <= 85; l++) depths.push(depth[l]);
  if (!(quantile(depths, 0.5) > 0.055 * H)) reject('模型前后方向太薄，无法形成人形躯干。');
  if (D > 0.42 * H && W > 0.42 * H && H / Math.max(W, D) < 1.72) {
    reject('模型整体接近球体，缺少人形的头颈与四肢，无法试绑。');
  }
  if (D > 0.8 * H || W > 1.9 * H) reject('模型宽深比例不像站立人形，无法试绑。');
  const ws: number[] = [], ds: number[] = [];
  for (let l = 10; l <= 88; l++) { ws.push(width[l]); ds.push(depth[l]); }
  const medW = quantile(ws, 0.5), medD = quantile(ds, 0.5);
  let uniformW = 0, uniformD = 0;
  for (let l = 10; l <= 88; l++) {
    if (width[l] > 0.85 * medW && width[l] < 1.15 * medW) uniformW++;
    if (depth[l] > 0.8 * medD && depth[l] < 1.2 * medD) uniformD++;
  }
  const topW = width[95];
  if (uniformW / ws.length > 0.76 && uniformD / ds.length > 0.68 && topW > 0.78 * medW) {
    reject('模型外形接近长方体或圆柱，缺少收窄的头颈和分开的四肢，无法试绑。');
  }
  let differs = 0;
  for (let i = 0; i < position.length; i += 3) {
    if (Math.abs(position[i]) > 1e-6 || Math.abs(position[i + 2]) > 1e-6) { differs = 1; break; }
  }
  if (!differs && maxX - minX < 0.001 * H && maxZ - minZ < 0.001 * H) reject('模型没有可辨识的宽度与厚度。');
}

export function fitBiped(position: Float32Array): Bone[] {
  if (!(position instanceof Float32Array) || position.length % 3 !== 0 || position.length < 90) {
    reject('模型顶点数据不足，无法识别直立人形。');
  }
  const count = position.length / 3;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (let i = 0; i < count; i++) {
    const x = position[3 * i], y = position[3 * i + 1], z = position[3 * i + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) reject('模型顶点含有无效坐标，无法试绑。');
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  const H = maxY - minY, W = maxX - minX, D = maxZ - minZ;
  if (!(H > 0.4) || H > 4) reject('模型高度异常，无法识别直立人形。');

  // 二值占用格栅：同一体素的重复顶点只计一次，减少网格密度差异对包络的影响。
  const cell = Math.max(H / 88, W / 160, D / 72, 1e-4);
  const nx = Math.max(1, Math.ceil(W / cell) + 1), ny = Math.max(1, Math.ceil(H / cell) + 1), nz = Math.max(1, Math.ceil(D / cell) + 1);
  const occ = new Uint8Array(nx * ny * nz);
  const cx: number[] = [], cy: number[] = [], cz: number[] = [], cix: number[] = [], ciy: number[] = [], ciz: number[] = [];
  const mark = (ix: number, iy: number, iz: number) => {
    if (ix < 0 || iy < 0 || iz < 0 || ix >= nx || iy >= ny || iz >= nz) return;
    const key = (iy * nx + ix) * nz + iz;
    if (occ[key]) return;
    occ[key] = 1;
    cix.push(ix); ciy.push(iy); ciz.push(iz);
    cx.push(minX + (ix + 0.5) * cell); cy.push(minY + (iy + 0.5) * cell); cz.push(minZ + (iz + 0.5) * cell);
  };
  for (let i = 0; i < count; i++) {
    const ix = clamp(Math.floor((position[3 * i] - minX) / cell), 0, nx - 1);
    const iy = clamp(Math.floor((position[3 * i + 1] - minY) / cell), 0, ny - 1);
    const iz = clamp(Math.floor((position[3 * i + 2] - minZ) / cell), 0, nz - 1);
    mark(ix, iy, iz);
  }
  const nCells = cx.length;
  if (nCells < 24) reject('模型可用于识别的表面顶点过少，无法识别人形。');

  const rows: number[][] = Array.from({ length: ny }, () => []);
  const colZmin = new Float32Array(nx * ny).fill(Infinity);
  const colZmax = new Float32Array(nx * ny).fill(-Infinity);
  for (let id = 0; id < nCells; id++) {
    rows[ciy[id]].push(id);
    const k = ciy[id] * nx + cix[id];
    if (cz[id] < colZmin[k]) colZmin[k] = cz[id];
    if (cz[id] > colZmax[k]) colZmax[k] = cz[id];
  }
  const colDepth = new Float32Array(nx * ny);
  for (let k = 0; k < colDepth.length; k++) {
    if (colZmax[k] >= colZmin[k]) colDepth[k] = colZmax[k] - colZmin[k] + cell;
  }
  const band = nCells < 200 ? 4 : nCells < 800 ? 3 : nCells < 3000 ? 2 : 1;

  const pXmin = new Array<number>(LEVELS + 1).fill(0), pXmax = new Array<number>(LEVELS + 1).fill(0);
  const pZmin = new Array<number>(LEVELS + 1).fill(0), pZmax = new Array<number>(LEVELS + 1).fill(0);
  const coreL = new Array<number>(LEVELS + 1).fill(0), coreR = new Array<number>(LEVELS + 1).fill(0);
  const vAll = new Array<boolean>(LEVELS + 1).fill(false), vCore = new Array<boolean>(LEVELS + 1).fill(false);
  const colD = new Float32Array(nx);
  const ixZero = clamp(Math.floor((0 - minX) / cell), 0, nx - 1);
  for (let l = 0; l <= LEVELS; l++) {
    const y = minY + (l / LEVELS) * H;
    const iy = clamp(Math.floor((y - minY) / cell), 0, ny - 1);
    const lo = Math.max(0, iy - band), hi = Math.min(ny - 1, iy + band);
    let n = 0, x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    colD.fill(0);
    for (let r = lo; r <= hi; r++) {
      for (const id of rows[r]) {
        const x = cx[id], z = cz[id];
        n++;
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (z < z0) z0 = z; if (z > z1) z1 = z;
        const ix = cix[id], dep = colDepth[r * nx + ix];
        if (dep > colD[ix]) colD[ix] = dep;
      }
    }
    if (!n) continue;
    vAll[l] = true; pXmin[l] = x0; pXmax[l] = x1; pZmin[l] = z0; pZmax[l] = z1;
    let depthMax = 0;
    for (let ix = 0; ix < nx; ix++) if (colD[ix] > depthMax) depthMax = colD[ix];
    if (!(depthMax > 0)) continue;
    let start = -1;
    const startReach = Math.max(4, Math.ceil(0.06 * H / cell));
    for (let d = 0; d <= startReach && start < 0; d++) {
      const a = ixZero - d, b = ixZero + d;
      if (a >= 0 && colD[a] > 0 && start < 0) start = a;
      if (b < nx && colD[b] > 0 && start < 0) start = b;
    }
    if (start < 0) continue;
    const thresh = 0.62 * depthMax;
    const gapAllow = nCells < 200 ? 4 : nCells < 1000 ? 3 : nCells < 3000 ? 2 : 0;
    let right = start, miss = 0;
    for (let ix = start + 1; ix < nx; ix++) {
      if (minX + (ix + 1) * cell > 0.18 * H) break;
      if (colD[ix] >= thresh) { right = ix; miss = 0; }
      else if (colD[ix] === 0 && miss < gapAllow) miss++;
      else break;
    }
    let left = start; miss = 0;
    for (let ix = start - 1; ix >= 0; ix--) {
      if (minX + ix * cell < -0.18 * H) break;
      if (colD[ix] >= thresh) { left = ix; miss = 0; }
      else if (colD[ix] === 0 && miss < gapAllow) miss++;
      else break;
    }
    coreL[l] = minX + left * cell; coreR[l] = minX + (right + 1) * cell;
    vCore[l] = true;
  }

  let covered = 0;
  for (let l = 2; l <= 98; l++) if (vAll[l]) covered++;
  const coverage = covered / 97;
  fillMissing(pXmin, vAll); fillMissing(pXmax, vAll); fillMissing(pZmin, vAll); fillMissing(pZmax, vAll);
  const width = new Array<number>(LEVELS + 1).fill(0), depth = new Array<number>(LEVELS + 1).fill(0);
  for (let l = 0; l <= LEVELS; l++) {
    width[l] = (pXmax[l] - pXmin[l]) + cell;
    depth[l] = (pZmax[l] - pZmin[l]) + cell;
  }
  if (vCore.some(Boolean)) {
    fillMissing(coreL, vCore); fillMissing(coreR, vCore);
  } else {
    for (let l = 0; l <= LEVELS; l++) { coreL[l] = -0.4 * width[l]; coreR[l] = 0.4 * width[l]; }
  }
  rejectUnfit(position, minX, maxX, minZ, maxZ, W, D, H, width, depth, coverage);

  // 躯干中心：取躯干高度的横向包络中点中位数，避免稀疏占用行把核心中点拖向单侧。
  const torsoCenters: number[] = [];
  for (let l = 46; l <= 70; l++) {
    const c = (pXmin[l] + pXmax[l]) / 2;
    if (Number.isFinite(c)) torsoCenters.push(c);
  }
  const centerX = torsoCenters.length ? clamp(quantile(torsoCenters, 0.5), -0.02 * H, 0.02 * H) : 0;
  const levelY = (f: number) => minY + clamp(f, 0, 1) * H;
  const cellF = (id: number) => (cy[id] - minY) / H;

  // 远端手臂列中线：在躯干外 .18H 的区域按 x 列取 y/z 中位数，再用稳健直线判断 T 姿或 A 姿。
  type ArmPose = { kind: 'T' | 'A'; slope: number; intercept: number; zSlope: number; zIntercept: number; uMax: number };
  const armPoses = {} as Record<'L' | 'R', ArmPose | null>;
  const theilSen = (xs: number[], ys: number[]) => {
    const slopes: number[] = [];
    for (let i = 0; i < xs.length; i++) {
      for (let j = i + 1; j < xs.length; j++) {
        const dx = xs[j] - xs[i];
        if (Math.abs(dx) > 1e-6) slopes.push((ys[j] - ys[i]) / dx);
      }
    }
    const slope = slopes.length ? quantile(slopes, 0.5) : 0;
    return { slope, intercept: quantile(ys.map((y, i) => y - slope * xs[i]), 0.5) };
  };
  const fitArmPose = (s: number): ArmPose | null => {
    const u0 = 0.18 * H, yLo = minY + 0.36 * H, yHi = minY + 0.86 * H, bw = 0.03 * H;
    const bins = new Map<number, { ys: number[]; zs: number[] }>();
    for (let id = 0; id < nCells; id++) {
      const y = cy[id];
      if (y < yLo || y > yHi) continue;
      const u = s * (cx[id] - centerX);
      if (u <= u0) continue;
      const k = Math.floor((u - u0) / bw);
      let c = bins.get(k);
      if (!c) { c = { ys: [], zs: [] }; bins.set(k, c); }
      c.ys.push(y); c.zs.push(cz[id]);
    }
    type Col = { u: number; y: number; z: number };
    const mids: Col[] = [];
    for (const [k, c] of bins) {
      if (c.ys.length < 3) continue;
      const yMid = 0.5 * (quantile(c.ys, 0.25) + quantile(c.ys, 0.75));
      mids.push({ u: u0 + (k + 0.5) * bw, y: yMid, z: quantile(c.zs, 0.5) });
    }
    if (mids.length < 3) return null;
    const fitCols = (cs: Col[]) => {
      const fy = theilSen(cs.map(c => c.u), cs.map(c => c.y));
      const fz = theilSen(cs.map(c => c.u), cs.map(c => c.z));
      return { slope: fy.slope, intercept: fy.intercept, zSlope: fz.slope, zIntercept: fz.intercept };
    };
    const lsq = (xs: number[], ys: number[]) => {
      let mx = 0, my = 0;
      for (let i = 0; i < xs.length; i++) { mx += xs[i]; my += ys[i]; }
      mx /= xs.length; my /= ys.length;
      let vx = 0, cov = 0;
      for (let i = 0; i < xs.length; i++) {
        const dx = xs[i] - mx;
        vx += dx * dx; cov += dx * (ys[i] - my);
      }
      const slope = vx > 1e-8 ? cov / vx : 0;
      return { slope, intercept: my - slope * mx };
    };
    let fit = fitCols(mids);
    let inliers = mids.filter(c => Math.abs(c.y - (fit.intercept + fit.slope * c.u)) <= 0.04 * H);
    if (inliers.length < 3) return null;
    {
      const xs = inliers.map(c => c.u);
      const fy = lsq(xs, inliers.map(c => c.y));
      const fz = lsq(xs, inliers.map(c => c.z));
      fit = { slope: fy.slope, intercept: fy.intercept, zSlope: fz.slope, zIntercept: fz.intercept };
    }
    const us = inliers.map(c => c.u);
    if (Math.max(...us) - Math.min(...us) < 0.10 * H) return null;
    const resid = Math.max(...inliers.map(c => Math.abs(c.y - (fit.intercept + fit.slope * c.u))));
    const ys = inliers.map(c => c.y);
    const spread = Math.max(...ys) - Math.min(...ys);
    let kind: 'T' | 'A' | null = null;
    if (Math.abs(fit.slope) <= 0.28 && resid <= 0.03 * H) kind = 'T';
    else if (fit.slope <= -0.45 && fit.slope >= -1.9 && resid <= 0.045 * H && spread >= 0.07 * H) kind = 'A';
    if (!kind) return null;
    const perpScale = Math.sqrt(1 + fit.slope * fit.slope);
    const tipUs: number[] = [];
    for (let id = 0; id < nCells; id++) {
      const y = cy[id];
      if (y < yLo || y > yHi) continue;
      const u = s * (cx[id] - centerX);
      if (u <= u0) continue;
      if (Math.abs(y - (fit.intercept + fit.slope * u)) / perpScale > 0.075 * H) continue;
      tipUs.push(u);
    }
    if (tipUs.length < 4) return null;
    return { kind, slope: fit.slope, intercept: fit.intercept, zSlope: fit.zSlope, zIntercept: fit.zIntercept, uMax: quantile(tipUs, 0.99) };
  };
  for (const [s, name] of SIDES) armPoses[name] = fitArmPose(s);

  const cwUse = new Array<number>(LEVELS + 1).fill(0);
  for (let l = 0; l <= LEVELS; l++) {
    const cw = coreR[l] - coreL[l];
    cwUse[l] = cw > 0.01 * H ? cw : width[l] * 0.75;
  }
  const cwSmooth = new Array<number>(LEVELS + 1).fill(0);
  for (let l = 0; l <= LEVELS; l++) {
    let s = 0, n = 0;
    for (let j = Math.max(0, l - 1); j <= Math.min(LEVELS, l + 1); j++) { s += cwUse[j]; n++; }
    cwSmooth[l] = s / n;
  }

  // 头颈：头顶下方、头部最宽处与肩部之间最窄的一层。
  let headPeakL = 90, headPeak = -Infinity;
  for (let l = 84; l <= 98; l++) if (cwSmooth[l] > headPeak) { headPeak = cwSmooth[l]; headPeakL = l; }
  let neckL = -1, neckMin = Infinity;
  const neckHi = Math.min(88, headPeakL - 2);
  for (let l = 70; l <= neckHi; l++) if (cwSmooth[l] < neckMin) { neckMin = cwSmooth[l]; neckL = l; }
  let goodNeck = false;
  if (neckL > 70 && neckL <= 88) {
    let headAbove = 0, shoulderBelow = 0;
    for (let l = Math.max(neckL + 3, 84); l <= 99; l++) if (cwSmooth[l] > headAbove) headAbove = cwSmooth[l];
    for (let l = Math.max(0, neckL - 9); l <= neckL - 2; l++) if (cwSmooth[l] > shoulderBelow) shoulderBelow = cwSmooth[l];
    goodNeck = headAbove > neckMin * 1.04 && shoulderBelow > neckMin * 1.04;
  }
  if (!goodNeck) neckL = clamp(Math.round((headPeakL / LEVELS - 0.11) * LEVELS), 74, 86);
  const fNeck = neckL / LEVELS;
  const fHead = clamp(fNeck + 0.045, fNeck + 0.025, 0.935);
  const fJaw = clamp(fHead + 0.038, fHead + 0.02, 0.955);

  // 下半身：中线出现空隙说明两腿分开；用腰部轮廓交叉检查裙摆遮住的裆部。
  const centerEmpty = new Array<boolean>(LEVELS + 1).fill(false);
  for (let l = 4; l <= 64; l++) {
    const y = minY + (l / LEVELS) * H;
    const iy = clamp(Math.floor((y - minY) / cell), 0, ny - 1);
    const lo = Math.max(0, iy - band), hi = Math.min(ny - 1, iy + band);
    let center = false, pos = false, neg = false;
    for (let r = lo; r <= hi; r++) {
      for (const id of rows[r]) {
        const xo = cx[id] - centerX;
        if (Math.abs(xo) <= 0.015 * H) center = true;
        if (xo > 0.025 * H) pos = true;
        if (xo < -0.025 * H) neg = true;
      }
    }
    centerEmpty[l] = !center && pos && neg;
  }
  let runTop = -1, started = false, closed = 0;
  for (let l = 6; l <= 64; l++) {
    if (centerEmpty[l]) { started = true; closed = 0; runTop = l; }
    else if (started) { closed++; if (closed >= 2) break; }
  }
  const avgWidth = (a: number, b: number) => {
    let s = 0, n = 0;
    for (let l = Math.max(0, a); l <= Math.min(LEVELS, b); l++) { s += width[l]; n++; }
    return n ? s / n : 0;
  };
  let fWaist = 0.61;
  let waistL = 52, waistMin = Infinity;
  for (let l = 52; l <= 72; l++) if (cwSmooth[l] < waistMin) { waistMin = cwSmooth[l]; waistL = l; }
  fWaist = waistL / LEVELS;
  const hipWaist = clamp(fWaist - 0.085, 0.30, 0.57);

  let skirtMode = false, legTopF = 0, hipF = hipWaist;
  const gapTopF = runTop >= 6 ? runTop / LEVELS : -1;
  if (gapTopF > 0) {
    const below = avgWidth(runTop - 5, runTop - 1);
    const above = avgWidth(runTop + 2, runTop + 6);
    const ratio = above / Math.max(below, 1e-6);
    const hipGap = clamp(gapTopF + 0.045, 0.30, 0.59);
    const hemLike = ratio > 1.55 || (gapTopF < 0.42 && ratio > 1.25)
      || (Math.abs(hipGap - hipWaist) > 0.075 && gapTopF < hipWaist - 0.04);
    if (hemLike) { skirtMode = true; hipF = hipWaist; legTopF = gapTopF; }
    else { skirtMode = false; hipF = hipGap; legTopF = gapTopF; }
  } else {
    skirtMode = true; hipF = hipWaist; legTopF = 0;
  }
  hipF = clamp(hipF, 0.27, Math.min(0.59, fNeck - 0.13));
  // 腰线法在稀疏环上可能给出过高的髋位；超过 0.55H 时改用双腿并拢高度与肩部比例重估。
  if (hipF > 0.55) {
    const poseShoulders: number[] = [];
    for (const [, name] of SIDES) {
      const pose = armPoses[name];
      if (pose) poseShoulders.push(pose.intercept + pose.slope * 0.10 * H);
    }
    const shoulderYHip = poseShoulders.length ? poseShoulders.reduce((a, b) => a + b, 0) / poseShoulders.length : levelY(0.758);
    const gapWin = Math.max(1, Math.round(0.018 * H / cell));
    let legTopL = -1, opened = false, closed = 0;
    for (let l = 8; l <= 60; l++) {
      const y = levelY(l / LEVELS);
      const iy = clamp(Math.floor((y - minY) / cell), 0, ny - 1);
      const lo = Math.max(0, iy - gapWin), hi = Math.min(ny - 1, iy + gapWin);
      let left = -Infinity, right = Infinity, pos = false, neg = false;
      for (let r = lo; r <= hi; r++) {
        for (const id of rows[r]) {
          const d = cx[id] - centerX;
          if (d < 0) { neg = true; if (d > left) left = d; }
          else { pos = true; if (d < right) right = d; }
        }
      }
      const gapOpen = pos && neg && right - left > 1.2 * cell;
      if (gapOpen) { if (closed < 3) legTopL = l; closed = 0; opened = true; }
      else if (opened) { closed++; if (closed >= 3) break; }
    }
    const legJoinF = legTopL >= 0 ? legTopL / LEVELS : 0;
    hipF = clamp(Math.max(0.61 * (shoulderYHip - minY) / H, legJoinF + 0.145, 0.47), 0.42, 0.55);
  }
  if (!(hipF > 0.25) || !(hipF < fNeck - 0.08)) reject('模型上身与下半身比例异常，无法识别直立人形。');
  const hipL = clamp(Math.round(hipF * LEVELS), 0, LEVELS);
  const zHip = (pZmin[hipL] + pZmax[hipL]) / 2;

  // 每条腿的脚底/腿中心估计。布料遮住的地方用骨骼比例与轮廓兜底。
  type LegFit = { ankleF: number; ankleXRel: number; hipXRel: number; kneeXRel: number; hipZ: number; kneeZ: number; ankleZ: number; has: boolean; zSlope: number; zConst: number; };
  const legFallbackX = clamp(0.55 * ((coreR[hipL] - coreL[hipL]) / 2), 0.03 * H, 0.075 * H);
  const legs: Record<'L' | 'R', LegFit> = {
    L: { ankleF: 0.038, ankleXRel: legFallbackX, hipXRel: legFallbackX, kneeXRel: legFallbackX, hipZ: zHip, kneeZ: zHip + 0.004 * H, ankleZ: zHip, has: false, zSlope: 0, zConst: 0 },
    R: { ankleF: 0.038, ankleXRel: legFallbackX, hipXRel: legFallbackX, kneeXRel: legFallbackX, hipZ: zHip, kneeZ: zHip + 0.004 * H, ankleZ: zHip, has: false, zSlope: 0, zConst: 0 },
  };
  for (const [s, name] of SIDES) {
    const leg = legs[name];
    if (legTopF <= 0.07) continue;
    const ids: number[] = [];
    for (let id = 0; id < nCells; id++) {
      const f = cellF(id);
      if (f <= legTopF + 0.025 && s * (cx[id] - centerX) > 0) ids.push(id);
    }
    if (ids.length < 4) continue;
    const halfL = Math.max(0.02, (band * cell) / H);
    const bounds = (f0: number, half: number) => {
      let a = Infinity, b = -Infinity, c = Infinity, d = -Infinity, n = 0, sumX = 0, sumZ = 0;
      for (const id of ids) {
        if (Math.abs(cellF(id) - f0) > half) continue;
        n++; const x = cx[id], z = cz[id];
        sumX += x; sumZ += z;
        if (x < a) a = x; if (x > b) b = x; if (z < c) c = z; if (z > d) d = z;
      }
      return n ? { n, x: (a + b) / 2, z: (c + d) / 2, zmax: d, zmin: c, meanX: sumX / n, meanZ: sumZ / n } : null;
    };
    const fShin = clamp(legTopF - 0.03, 0.07, 0.14);
    const shinB = bounds(fShin, Math.max(0.025, halfL));
    const footB = bounds(0.025, Math.max(0.03, halfL));
    let ankleF = 0.038;
    if (shinB && footB) {
      const extent = footB.zmax - shinB.zmax;
      if (extent > 0.035 * H) {
        let top = 0.025;
        for (let l = 12; l >= 2; l--) {
          const b = bounds(l / LEVELS, Math.max(0.02, halfL * 0.8));
          if (b && b.zmax > shinB.zmax + 0.25 * extent) { top = l / LEVELS; break; }
        }
        ankleF = clamp(top, 0.025, 0.058);
      }
    }
    leg.ankleF = ankleF;
    const ankleBand = bounds(Math.min(legTopF - 0.01, ankleF + 0.025), Math.max(0.02, halfL * 0.8));
    let ankleX = ankleBand ? ankleBand.x : footB ? footB.x : centerX + s * legFallbackX;
    let ankleZ = ankleBand ? ankleBand.z : footB ? footB.zmin + 0.35 * (footB.zmax - footB.zmin) : zHip;
    leg.ankleXRel = clamp(Math.abs(ankleX - centerX), 0.012 * H, 0.10 * H);
    ankleX = centerX + s * leg.ankleXRel;
    leg.ankleZ = ankleZ;

    type Pt = { f: number; x: number; z: number };
    const pts: Pt[] = [];
    const l0 = Math.ceil((ankleF + 0.03) * LEVELS), l1 = Math.floor((legTopF - 0.01) * LEVELS);
    for (let l = l0; l <= l1; l += 2) {
      const b = bounds(l / LEVELS, Math.max(0.018, halfL * 0.8));
      if (b && b.n >= 1) pts.push({ f: l / LEVELS, x: b.x, z: b.z });
    }
    let axisA = 0, axisB = 0, zSlope = 0, zConst = zHip;
    if (pts.length >= 3) {
      let mf = 0, mx = 0, mz = 0;
      for (const p of pts) { mf += p.f; mx += p.x; mz += p.z; }
      mf /= pts.length; mx /= pts.length; mz /= pts.length;
      let vf = 0, cfx = 0, cfz = 0;
      for (const p of pts) { const df = p.f - mf; vf += df * df; cfx += df * (p.x - mx); cfz += df * (p.z - mz); }
      axisB = vf > 1e-5 ? clamp(cfx / vf, -0.25, 0.25) : 0;
      axisA = mx - axisB * mf;
      zSlope = vf > 1e-5 ? clamp(cfz / vf, -0.35, 0.35) : 0;
      zConst = mz - zSlope * mf;
    } else {
      axisA = ankleX - centerX; axisB = 0;
      zConst = ankleZ;
    }
    const xAt = (f: number) => axisA + axisB * f;
    const zAt = (f: number) => zConst + zSlope * f;
    let hipX = xAt(hipF) - centerX;
    let kneeX = xAt((hipF + ankleF) / 2) - centerX;
    leg.hipXRel = clamp(Math.abs(hipX), 0.022 * H, 0.09 * H);
    leg.kneeXRel = clamp(Math.abs(kneeX), 0.014 * H, 0.095 * H);
    const kneeF = (hipF + ankleF) / 2;
    const kneeB = kneeF <= legTopF - 0.015 ? bounds(kneeF, Math.max(0.02, halfL)) : null;
    leg.kneeXRel = kneeB ? clamp(Math.abs(kneeB.x - centerX), 0.014 * H, 0.095 * H) : leg.kneeXRel;
    leg.kneeZ = kneeB ? kneeB.z : lerp(ankleZ, zHip, clamp((kneeF - ankleF) / Math.max(hipF - ankleF, 1e-3), 0, 1)) + 0.004 * H;
    leg.hipZ = zHip;
    leg.ankleZ = ankleZ;
    leg.has = true;
    leg.zSlope = zSlope; leg.zConst = zConst;
  }
  // 一侧完全看不到时，用另一侧的腿型镜像兜底，保证骨长和站姿对称。
  for (const [s, name] of SIDES) {
    const other = legs[name === 'L' ? 'R' : 'L'];
    if (!legs[name].has && other.has) {
      Object.assign(legs[name], other, { has: true });
    }
  }

  const hipY = levelY(hipF);
  for (const [, name] of SIDES) {
    const leg = legs[name];
    const kneeF = (hipF + leg.ankleF) / 2;
    leg.kneeXRel = clamp(leg.kneeXRel, 0.014 * H, 0.095 * H);
    if (!(hipF > leg.ankleF + 0.15)) reject('模型腿长比例异常，无法识别直立人形。');
    void kneeF;
  }

  // 肩宽先由胸廓核心宽度估计，再由手臂中心线在肩部附近投影修正。
  let fSh = clamp(fNeck - 0.04, hipF + 0.16, 0.88);
  if (fSh <= hipF + 0.10) fSh = hipF + 0.14;
  fSh = clamp(fSh, 0.35, 0.9);
  const chestL = clamp(Math.round((fSh - 0.06) * LEVELS), 0, LEVELS);
  const chestHalves: number[] = [];
  for (let l = Math.max(0, chestL - 2); l <= Math.min(LEVELS, chestL + 2); l++) {
    const hw = (coreR[l] - coreL[l]) / 2;
    if (hw > 0.02 * H) chestHalves.push(hw);
  }
  const coreHalf = chestHalves.length ? quantile(chestHalves, 0.5) : 0.08 * H;
  const xShoulderRel = clamp(1.24 * coreHalf, 0.065 * H, 0.12 * H);
  const lSh = clamp(Math.round(fSh * LEVELS), 0, LEVELS);
  const zShoulderPrior = (pZmin[lSh] + pZmax[lSh]) / 2;
  const shoulderYPrior = levelY(fSh);

  type ArmFit = { S: V3; E: V3; W: V3; cells: number; found: boolean };
  const arms = {} as Record<'L' | 'R', ArmFit>;
  const margin = 0.015 * H;
  for (const [s, name] of SIDES) {
    const fArmLo = Math.max(0.25, hipF - 0.20);
    const fArmHi = Math.min(0.92, fNeck + 0.022);
    const armCells: number[] = [];
    for (let id = 0; id < nCells; id++) {
      const f = cellF(id);
      if (f < fArmLo || f > fArmHi) continue;
      const u = s * (cx[id] - centerX);
      if (u <= 0) continue;
      const l = clamp(Math.round(f * LEVELS), 0, LEVELS);
      const bound = s > 0 ? coreR[l] : coreL[l];
      if (s * (cx[id] - bound) > margin) armCells.push(id);
    }
    const leg = legs[name];
    const legLenSide = Math.max(0.18 * H, hipY - levelY(leg.ankleF));
    const pose = armPoses[name];
    if (pose) {
      const capY = levelY(0.760);
      let uS = xShoulderRel;
      const yArm = pose.intercept + pose.slope * uS;
      let yS = Math.min(yArm, capY);
      if (pose.kind === 'A' && yArm > capY) {
        uS = clamp((capY - pose.intercept) / pose.slope, xShoulderRel, xShoulderRel + 0.06 * H);
        yS = capY;
      }
      const slope = pose.kind === 'A' ? pose.slope : 0;
      const dirNorm = Math.sqrt(1 + slope * slope);
      const dirX = 1 / dirNorm, dirY = slope / dirNorm;
      const zAtU = (u: number) => pose.zIntercept + pose.zSlope * u;
      const tipDist = Math.max(0, (pose.uMax - uS) * dirNorm);
      const handLen = clamp((pose.kind === 'A' ? 0.22 : 0.27) * tipDist, 0.065 * H, 0.115 * H);
      let wristDist = tipDist - handLen;
      wristDist = clamp(wristDist, 0.50 * legLenSide, 0.80 * legLenSide);
      wristDist = clamp(wristDist, 0.18 * H, 0.35 * H);
      const at = (dist: number): V3 => {
        const u = uS + dist * dirX;
        return [centerX + s * u, yS + dist * dirY, zAtU(u)];
      };
      arms[name] = { S: at(0), E: at(0.52 * wristDist), W: at(wristDist), cells: armCells.length, found: true };
      continue;
    }
    const fallback = (): ArmFit => {
      const len = clamp(0.67 * legLenSide, 0.22 * H, 0.34 * H);
      const dx = s * 0.17, dy = -0.985, dl = Math.hypot(dx, dy);
      const ux = dx / dl, uy = dy / dl;
      const S: V3 = [centerX + s * xShoulderRel, shoulderYPrior, zShoulderPrior];
      const E: V3 = [S[0] + ux * 0.52 * len, S[1] + uy * 0.52 * len, S[2]];
      const W: V3 = [S[0] + ux * len, S[1] + uy * len, S[2]];
      return { S, E, W, cells: armCells.length, found: false };
    };
    if (armCells.length < 4) { arms[name] = fallback(); continue; }
    const fitFMin = clamp(hipF + 0.025, 0.40, 0.62);
    let fit = armCells.filter(id => cellF(id) >= fitFMin);
    if (fit.length < 4) fit = armCells.slice();
    const fitLine = (ids: number[]) => {
      let mx = 0, my = 0;
      for (const id of ids) { mx += cx[id]; my += cy[id]; }
      mx /= ids.length; my /= ids.length;
      let sxx = 0, syy = 0, sxy = 0;
      for (const id of ids) { const dx = cx[id] - mx, dy = cy[id] - my; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }
      const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
      let dx = Math.cos(theta), dy = Math.sin(theta);
      if (s * dx - dy < 0) { dx = -dx; dy = -dy; }
      return { mx, my, dx, dy };
    };
    let line = fitLine(fit);
    {
      let nx0 = -line.dy, ny0 = line.dx;
      const inliers = fit.filter(id => Math.abs((cx[id] - line.mx) * nx0 + (cy[id] - line.my) * ny0) <= 0.08 * H);
      if (inliers.length >= 4) fit = inliers;
      line = fitLine(fit);
    }
    let { mx: c0x, my: c0y, dx, dy } = line;
    // 去除手臂纵向斜率造成的包装偏差。
    let nx = -dy, ny = dx;
    if (Math.abs(dy) >= Math.abs(dx) * 0.8) { if (s * nx < 0) { nx = -nx; ny = -ny; } }
    else { if (ny < 0) { nx = -nx; ny = -ny; } }
    const deps: number[] = [];
    for (const id of fit) {
      const dep = colDepth[ciy[id] * nx + cix[id]];
      if (dep > 0) deps.push(dep);
    }
    const rArm = clamp(0.5 * (deps.length ? quantile(deps, 0.8) : 0.05 * H), 0.016 * H, 0.052 * H);
    const qRel: number[] = [];
    for (const id of fit) qRel.push((cx[id] - c0x) * nx + (cy[id] - c0y) * ny);
    const qHigh = quantile(qRel, 0.97);
    if (Number.isFinite(qHigh)) { c0x += nx * (qHigh - rArm); c0y += ny * (qHigh - rArm); }
    // 沿轴回归 z，兼容手臂略微前伸。
    let meanT = 0, meanZ = 0;
    for (const id of fit) { meanT += (cx[id] - c0x) * dx + (cy[id] - c0y) * dy; meanZ += cz[id]; }
    meanT /= fit.length; meanZ /= fit.length;
    let vtt = 0, ctz = 0;
    for (const id of fit) {
      const t = (cx[id] - c0x) * dx + (cy[id] - c0y) * dy;
      vtt += (t - meanT) ** 2; ctz += (t - meanT) * (cz[id] - meanZ);
    }
    const slope = vtt > 1e-5 ? clamp(ctz / vtt, -0.65, 0.65) : 0;
    const c0z = meanZ - slope * meanT;
    const at = (t: number): V3 => [c0x + dx * t, c0y + dy * t, c0z + slope * t];

    const priorX = centerX + s * xShoulderRel;
    let tS = (priorX - c0x) * dx + (shoulderYPrior - c0y) * dy;
    if (Math.abs(dy) > 0.25) {
      const lineY = c0y + dy * tS;
      const low = shoulderYPrior - 0.075 * H, high = shoulderYPrior + 0.045 * H;
      if (lineY < low || lineY > high) tS = (clamp(lineY, low, high) - c0y) / dy;
    }
    const perpLim = Math.max(2.0 * rArm, 0.035 * H);
    const tipFMin = Math.max(0.18, hipF - 0.18);
    const ts: number[] = [];
    for (const id of armCells) {
      const f = cellF(id);
      if (f < tipFMin) continue;
      const px = cx[id] - c0x, py = cy[id] - c0y;
      const t = px * dx + py * dy, q = px * nx + py * ny;
      if (q >= -0.3 * rArm && q <= perpLim && t > tS - 0.025 * H) ts.push(t);
    }
    let tTip = ts.length >= 4 ? quantile(ts, 0.97) : NaN;
    if (!Number.isFinite(tTip) || !(tTip - tS > 0.05 * H)) { arms[name] = fallback(); continue; }
    const tipDistRaw = tTip - tS;
    const handLen = clamp(0.24 * tipDistRaw, 0.065 * H, 0.105 * H);
    let wristDist = tipDistRaw - handLen;
    wristDist = clamp(wristDist, 0.50 * legLenSide, 0.80 * legLenSide);
    wristDist = clamp(wristDist, 0.18 * H, 0.35 * H);
    const S = at(tS), E = at(tS + 0.52 * wristDist), W = at(tS + wristDist);
    arms[name] = { S, E, W, cells: armCells.length, found: true };
  }
  // 垂手姿肩宽取上身躯干与手臂总宽中位数的 38%，让肩与手落在躯干两侧。
  for (const [s, name] of SIDES) {
    if (armPoses[name]) continue;
    const a = arms[name];
    const lo = clamp(Math.round((hipF + 0.06) * LEVELS), 0, LEVELS);
    const hi = clamp(Math.round((fNeck - 0.02) * LEVELS), lo, LEVELS);
    const ws: number[] = [];
    for (let j = lo; j <= hi; j++) ws.push(width[j]);
    const shoulderHalf = 0.38 * quantile(ws, 0.5);
    const dx = centerX + s * shoulderHalf - a.S[0];
    if (Math.abs(dx) > 0.004 * H) {
      const shift = clamp(dx, -0.10 * H, 0.10 * H);
      a.S[0] += shift; a.E[0] += shift; a.W[0] += shift;
    }
  }
  if (arms.L.cells < 2 && arms.R.cells < 2) {
    reject('模型没有可辨识的双臂，无法识别为直立人形。');
  }
  // 真实静姿左右对称：对两侧同名关节取镜像平均。
  for (const key of ['S', 'E', 'W'] as const) {
    const a = arms.L[key], b = arms.R[key];
    const u = ((a[0] - centerX) - (b[0] - centerX)) / 2;
    const y = (a[1] + b[1]) / 2, z = (a[2] + b[2]) / 2;
    a[0] = centerX + u; a[1] = y; a[2] = z;
    b[0] = centerX - u; b[1] = y; b[2] = z;
  }

  // 头、颈、下颌的 z 中心与面部前沿。
  const lNeck = neckL, lHead = clamp(Math.round(fHead * LEVELS), 0, LEVELS), lJaw = clamp(Math.round(fJaw * LEVELS), 0, LEVELS);
  const zNeck = (pZmin[lNeck] + pZmax[lNeck]) / 2;
  let headZ0 = Infinity, headZ1 = -Infinity;
  for (let l = lHead; l <= Math.min(LEVELS, lJaw + 4); l++) {
    if (pZmin[l] < headZ0) headZ0 = pZmin[l];
    if (pZmax[l] > headZ1) headZ1 = pZmax[l];
  }
  const zHead = Number.isFinite((headZ0 + headZ1) / 2) ? (headZ0 + headZ1) / 2 : zNeck;
  const zFaceFront = Number.isFinite(headZ1) ? headZ1 : zHead + 0.08 * H;
  const zJaw = zHead + 0.42 * Math.max(0.05 * H, zFaceFront - zHead);

  const neckY = levelY(fNeck), headY = levelY(fHead), jawY = levelY(fJaw);
  const hipsY = hipY + 0.006 * H;
  const spineY = hipsY + 0.38 * (neckY - hipsY);
  const chestY = hipsY + 0.68 * (neckY - hipsY);
  const zAt = (f: number) => {
    const l = clamp(Math.round(f * LEVELS), 0, LEVELS);
    return (pZmin[l] + pZmax[l]) / 2;
  };
  const chestZ = zAt((chestY - minY) / H);
  const spineZActual = zAt((spineY - minY) / H);
  const hipsZ = zHip;

  const P = new Map<string, V3>();
  P.set('Hips', [centerX, hipsY, hipsZ]);
  P.set('Spine', [centerX, spineY, spineZActual]);
  P.set('Chest', [centerX, chestY, chestZ]);
  P.set('Neck', [centerX, neckY, zNeck]);
  P.set('Head', [centerX, headY, zHead]);
  P.set('Jaw', [centerX, jawY, zJaw]);
  for (const [, name] of SIDES) {
    P.set('UpperArm.' + name, arms[name].S);
    P.set('ForeArm.' + name, arms[name].E);
    P.set('Hand.' + name, arms[name].W);
  }
  for (const [s, name] of SIDES) {
    const leg = legs[name];
    P.set('Thigh.' + name, [centerX + s * leg.hipXRel, hipY, leg.hipZ]);
    P.set('Shin.' + name, [centerX + s * leg.kneeXRel, levelY((hipF + leg.ankleF) / 2), leg.kneeZ]);
    P.set('Foot.' + name, [centerX + s * leg.ankleXRel, levelY(leg.ankleF), leg.ankleZ]);
  }

  // 再次核对骨长：退化的肢体说明不是可绑定的直立人形。
  for (const [, name] of SIDES) {
    const s1 = P.get('UpperArm.' + name)!, e1 = P.get('ForeArm.' + name)!, w1 = P.get('Hand.' + name)!;
    if (!(Math.hypot(e1[0] - s1[0], e1[1] - s1[1], e1[2] - s1[2]) > 0.04 * H) ||
      !(Math.hypot(w1[0] - e1[0], w1[1] - e1[1], w1[2] - e1[2]) > 0.04 * H)) {
      reject('手臂骨骼长度异常，无法识别直立人形。');
    }
  }

  const spec: [string, number][] = [
    ['Hips', -1], ['Spine', 0], ['Chest', 1], ['Neck', 2], ['Head', 3], ['Jaw', 4],
    ['UpperArm.L', 2], ['ForeArm.L', 6], ['Hand.L', 7],
    ['UpperArm.R', 2], ['ForeArm.R', 9], ['Hand.R', 10],
    ['Thigh.L', 0], ['Shin.L', 12], ['Foot.L', 13],
    ['Thigh.R', 0], ['Shin.R', 15], ['Foot.R', 16],
  ];
  return spec.map(([name, parent]) => {
    const p = P.get(name)!;
    return { name, parent, rest: Float64Array.from(p) };
  });
}
