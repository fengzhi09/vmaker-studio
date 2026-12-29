import { MAX_REFERENCE_DETAIL_BOOST } from '@vmaker/shared';

/**
 * 参考图区域细节度的通用校准（纯函数，无 IO）。
 *
 * 旧公式对 edgeSharpness/fineEnergy 使用极高固定门槛，自然照片的清晰区域几乎全部归零。
 * 这里保留原始统计字段不变，只用适用于自然图的连续尺度、局部方向一致性、边缘连续性与
 * 噪声/重采样判别，把真实清晰细节映射到 detailScore 与保守 boost：
 *  - 清晰且方向一致的边缘（结构张量局部相干 + 相邻梯度方向对齐）得到高分；
 *  - 纯色、平滑渐变、离焦模糊、双线性放大与随机噪声被质量门限压回 1；
 *  - 低密度但锐利的细节可由相干边缘分支撑，不因覆盖面积小被一刀切；
 *  - 尺寸因子只奖励真实清晰细节覆盖的像素规模，不奖励单纯放大（放大同时降低边缘清晰度与微细节）。
 */

export type ReferenceDetailRawStats = {
  sharpness: number;
  edgeSharpness: number;
  fineEnergy: number;
  edgeDensity: number;
  crispness: number;
};

export type ReferenceDetailSignals = {
  /** 3x3 局部结构张量方向相干度（能量加权，噪声趋近各向同性）。 */
  coherence: number;
  /** 相邻像素梯度方向对齐度（与幅值加权，随机噪声低、真实边缘/规则细纹高）。 */
  alignment: number;
  /** 中位拉普拉斯 / 平均拉普拉斯；随机噪声高，稀疏自然边缘低。 */
  noiseRatio: number;
};

export type ReferenceDetailCalibration = ReferenceDetailSignals & {
  edgeScore: number;
  microScore: number;
  densityScore: number;
  baseQuality: number;
  coherentGate: number;
  alignGate: number;
  cleanGate: number;
  crispGate: number;
  quality: number;
  sizeScore: number;
  detailScore: number;
  boost: number;
};

const clamp01 = (value: number): number => Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
const finiteNonNeg = (value: number): number => (Number.isFinite(value) ? Math.max(0, value) : 0);

const MIN_EDGE_SHARPNESS = 0.06;
const EDGE_SHARPNESS_SCALE = 0.12;
const MIN_FINE_ENERGY = 0.0005;
const FINE_ENERGY_SCALE = 0.03;
const DENSITY_SCALE = 0.8;
const COHERENCE_FLOOR = 0.45;
const COHERENCE_SCALE = 0.25;
const ALIGNMENT_FLOOR = 0.5;
const ALIGNMENT_SCALE = 0.3;
const INCOHERENT_FLOOR = 0.32;
const INCOHERENT_SCALE = 0.2;
const CRISPNESS_FLOOR = 0.08;
const CRISPNESS_SCALE = 0.3;
const DETAIL_BOOST_ONSET = 0.18;
const DETAIL_BOOST_SPAN = 0.55;
const LAP_HIST_BINS = 1024;

/**
 * 从区域亮度图测算结构信号：
 * - gx/gy 为内部像素中心差分；结构张量只在内部 3x3 邻域求和，避免边界伪影；
 * - 拉普拉斯分位数用 1024 桶直方图近似中位数，避免大区域排序分配。
 */
export function measureReferenceDetailSignals(
  lum: ArrayLike<number>,
  width: number,
  height: number,
): ReferenceDetailSignals {
  const empty = { coherence: 0, alignment: 0, noiseRatio: 0 };
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 3 || height < 3) return empty;
  if (!lum || lum.length < width * height) return empty;

  const gx = new Float32Array(width * height);
  const gy = new Float32Array(width * height);
  const hist = new Int32Array(LAP_HIST_BINS);
  let sumLap = 0;
  let count = 0;

  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const i = row + x;
      const l = Number(lum[i]) || 0;
      const left = Number(lum[i - 1]) || 0;
      const right = Number(lum[i + 1]) || 0;
      const up = Number(lum[i - width]) || 0;
      const down = Number(lum[i + width]) || 0;
      gx[i] = (right - left) * 0.5;
      gy[i] = (down - up) * 0.5;
      const lap = Math.max(0, Math.abs(4 * l - left - right - up - down) / 4);
      sumLap += lap;
      count++;
      const bin = Math.min(LAP_HIST_BINS - 1, Math.floor((lap / 255) * LAP_HIST_BINS));
      hist[bin]!++;
    }
  }
  if (count <= 0) return empty;

  const meanLap = sumLap / count;
  let noiseRatio = 0;
  if (meanLap > 1e-9) {
    const need = Math.ceil(count * 0.5);
    let acc = 0;
    let medianBin = 0;
    for (let b = 0; b < LAP_HIST_BINS; b++) {
      acc += hist[b]!;
      if (acc >= need) {
        medianBin = b;
        break;
      }
    }
    const medianLap = ((medianBin + 0.5) * 255) / LAP_HIST_BINS;
    noiseRatio = Math.max(0, medianLap / meanLap);
  }

  const rad = Math.min(width, height) >= 5 ? 1 : 0;
  const yMin = 1 + rad;
  const yMax = height - 2 - rad;
  const xMin = 1 + rad;
  const xMax = width - 2 - rad;
  let cohSum = 0;
  let cohWeight = 0;
  if (yMin <= yMax && xMin <= xMax) {
    for (let y = yMin; y <= yMax; y++) {
      for (let x = xMin; x <= xMax; x++) {
        let jxx = 0;
        let jyy = 0;
        let jxy = 0;
        for (let dy = -rad; dy <= rad; dy++) {
          const row = (y + dy) * width;
          for (let dx = -rad; dx <= rad; dx++) {
            const i = row + x + dx;
            const ax = gx[i]!;
            const ay = gy[i]!;
            jxx += ax * ax;
            jyy += ay * ay;
            jxy += ax * ay;
          }
        }
        const trace = jxx + jyy;
        if (trace <= 1e-9) continue;
        const coherence = Math.hypot(jxx - jyy, 2 * jxy) / trace;
        cohSum += coherence * trace;
        cohWeight += trace;
      }
    }
  }
  const coherence = cohWeight > 0 ? clamp01(cohSum / cohWeight) : 0;

  let alignSum = 0;
  let alignWeight = 0;
  for (let y = 1; y < height - 2; y++) {
    for (let x = 1; x < width - 2; x++) {
      const i = y * width + x;
      const ax = gx[i]!;
      const ay = gy[i]!;
      const m1 = Math.hypot(ax, ay);
      if (m1 < 3) continue;
      for (const j of [i + 1, i + width]) {
        const bx = gx[j]!;
        const by = gy[j]!;
        const m2 = Math.hypot(bx, by);
        if (m2 < 3) continue;
        const dot = (ax * bx + ay * by) / (m1 * m2);
        alignSum += Math.abs(dot) * m1;
        alignWeight += m1;
      }
    }
  }
  const alignment = alignWeight > 0 ? clamp01(alignSum / alignWeight) : 0;
  return { coherence, alignment, noiseRatio };
}

/**
 * 将原始统计与结构信号校准为 detailScore / boost。
 * 原始统计字段语义与测量方式不变，本函数只决定综合质量与保守增强倍率。
 */
export function calibrateReferenceRegionDetail(
  lum: ArrayLike<number>,
  width: number,
  height: number,
  raw: ReferenceDetailRawStats,
): ReferenceDetailCalibration {
  const signals = measureReferenceDetailSignals(lum, width, height);
  const edgeSharpness = clamp01(raw.edgeSharpness);
  const fineEnergy = clamp01(raw.fineEnergy);
  const edgeDensity = clamp01(raw.edgeDensity);
  const crispness = finiteNonNeg(raw.crispness);

  const edgeScore = 1 - Math.exp(-Math.max(0, edgeSharpness - MIN_EDGE_SHARPNESS) / EDGE_SHARPNESS_SCALE);
  const microScore = 1 - Math.exp(-Math.max(0, fineEnergy - MIN_FINE_ENERGY) / FINE_ENERGY_SCALE);
  const densityScore = Math.sqrt(clamp01(edgeDensity / DENSITY_SCALE));
  const baseQuality = clamp01(0.45 * edgeScore + 0.35 * microScore + 0.2 * densityScore);

  const coherentGate = clamp01((signals.coherence - COHERENCE_FLOOR) / COHERENCE_SCALE);
  const alignGate = clamp01((signals.alignment - ALIGNMENT_FLOOR) / ALIGNMENT_SCALE);
  const incoherent = signals.noiseRatio * (1 - Math.max(signals.alignment, signals.coherence * 0.9));
  const cleanGate = clamp01((INCOHERENT_FLOOR - incoherent) / INCOHERENT_SCALE);
  const crispGate = clamp01((crispness - CRISPNESS_FLOOR) / CRISPNESS_SCALE);

  const quality = clamp01(baseQuality * coherentGate * alignGate * cleanGate * crispGate);
  const sizeScore = clamp01((Math.log2(Math.max(1, width * height)) - 8) / 12);
  const detailScore = clamp01(quality * (0.35 + 0.65 * sizeScore));
  const rawBoost = 1 + (MAX_REFERENCE_DETAIL_BOOST - 1) * clamp01((detailScore - DETAIL_BOOST_ONSET) / DETAIL_BOOST_SPAN);
  const boost = rawBoost <= 1.0001 ? 1 : rawBoost;

  return {
    ...signals,
    edgeScore,
    microScore,
    densityScore,
    baseQuality,
    coherentGate,
    alignGate,
    cleanGate,
    crispGate,
    quality,
    sizeScore,
    detailScore,
    boost,
  };
}
