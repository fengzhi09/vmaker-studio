import assert from 'node:assert/strict';
import test from 'node:test';
import { ModelReferenceDetailSchema } from '@vmaker/shared';
import { measureReferenceBox, type DecodedReferenceImage } from './model-reference-detail.js';
import {
  calibrateReferenceRegionDetail,
  measureReferenceDetailSignals,
} from './model-reference-calibration.js';
import { tessellateArc } from '../../../engines/threejs/mesh-tessellation.js';
import { MASTER_PROFILES } from '../../../packages/shared/src/master-profile.js';

const REF_ID = 'a'.repeat(64);

function makeGray(width: number, height: number, fn: (x: number, y: number) => number): DecodedReferenceImage {
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const value = Math.max(0, Math.min(255, Math.round(fn(x, y))));
      const i = (y * width + x) * 3;
      rgb[i] = value;
      rgb[i + 1] = value;
      rgb[i + 2] = value;
    }
  }
  return { width, height, rgb };
}

function lumOf(image: DecodedReferenceImage): Float32Array {
  const { width, height, rgb } = image;
  const lum = new Float32Array(width * height);
  for (let i = 0; i < width * height; i++) {
    lum[i] = Math.round(0.299 * rgb[i * 3]! + 0.587 * rgb[i * 3 + 1]! + 0.114 * rgb[i * 3 + 2]!);
  }
  return lum;
}

function blurLum(lum: Float32Array, width: number, height: number, sigma: number): Float32Array {
  if (!(sigma > 0)) return lum;
  const radius = Math.ceil(sigma * 2.5);
  const kernel: number[] = [];
  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    kernel.push(v);
    sum += v;
  }
  const weights = kernel.map((v) => v / sum);
  const tmp = new Float32Array(width * height);
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let acc = 0;
      for (let i = -radius; i <= radius; i++) {
        const xx = Math.min(width - 1, Math.max(0, x + i));
        acc += lum[y * width + xx]! * weights[i + radius]!;
      }
      tmp[y * width + x] = acc;
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let acc = 0;
      for (let i = -radius; i <= radius; i++) {
        const yy = Math.min(height - 1, Math.max(0, y + i));
        acc += tmp[yy * width + x]! * weights[i + radius]!;
      }
      out[y * width + x] = acc;
    }
  }
  return out;
}

function blurImage(image: DecodedReferenceImage, sigma: number): DecodedReferenceImage {
  const { width, height } = image;
  const blurred = blurLum(lumOf(image), width, height, sigma);
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    const v = Math.max(0, Math.min(255, Math.round(blurred[i]!)));
    rgb[i * 3] = v;
    rgb[i * 3 + 1] = v;
    rgb[i * 3 + 2] = v;
  }
  return { width, height, rgb };
}

function bilinear(image: DecodedReferenceImage, nw: number, nh: number): DecodedReferenceImage {
  const { width: w, height: h, rgb } = image;
  const out = new Uint8Array(nw * nh * 3);
  for (let y = 0; y < nh; y++) {
    for (let x = 0; x < nw; x++) {
      const sx = (x * (w - 1)) / (nw - 1);
      const sy = (y * (h - 1)) / (nh - 1);
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const x1 = Math.min(w - 1, x0 + 1);
      const y1 = Math.min(h - 1, y0 + 1);
      const fx = sx - x0;
      const fy = sy - y0;
      const mix = (a: number, b: number, t: number) => a * (1 - t) + b * t;
      const value = Math.round(mix(
        mix(rgb[(y0 * w + x0) * 3]!, rgb[(y0 * w + x1) * 3]!, fx),
        mix(rgb[(y1 * w + x0) * 3]!, rgb[(y1 * w + x1) * 3]!, fx),
        fy,
      ));
      const i = (y * nw + x) * 3;
      out[i] = value;
      out[i + 1] = value;
      out[i + 2] = value;
    }
  }
  return { width: nw, height: nh, rgb: out };
}

function seededNoise(width: number, height: number, amplitude: number, seed = 1): DecodedReferenceImage {
  let state = seed >>> 0;
  const rand = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
  return makeGray(width, height, () => 128 + (rand() - 0.5) * 2 * amplitude);
}

function sceneBase(x: number, y: number): number {
  let v = 90 + 40 * Math.sin(x * 0.05) + 25 * Math.cos(y * 0.037);
  const dx = x - 80;
  const dy = y - 60;
  const r = Math.hypot(dx, dy);
  if (r < 35) v = 190 + 30 * Math.sin(x * 0.33) * Math.cos(y * 0.31);
  if (r >= 35 && r < 38) v = 25;
  if (x > 120 && x < 180 && y > 20 && y < 100) v = 50 + ((x + y) % 7) * 5;
  if (y > 120 && y < 125) v = 235;
  return v;
}

/** 同一构图下仅在面板区域逐步加密清晰细线：step 越小可辨识细节越多。 */
function sceneWithFineLines(x: number, y: number, step: number): number {
  let v = sceneBase(x, y);
  if (x > 115 && x < 170 && y > 18 && y < 105 && x % step === 0) v = 20;
  return v;
}

function measure(image: DecodedReferenceImage, box: [number, number, number, number] = [0, 0, 1, 1]) {
  const metrics = measureReferenceBox(image, box, REF_ID);
  assert.ok(metrics, '有效框应返回测量结果');
  return metrics;
}

test('自然边缘与局部区域：清晰主体区域局部增强，平滑背景/纯色/渐变保持 1', () => {
  const natural = makeGray(160, 140, sceneBase);
  const m = measure(natural);
  assert.ok(m.boost > 1.05, `自然清晰场景应增强，实际 boost=${m.boost}`);
  assert.ok(m.detailScore > 0.2, `detailScore 应有意义，实际 ${m.detailScore}`);
  assert.ok(m.edgeSharpness > 0.1 && m.fineEnergy > 0.005, '原始统计仍反映真实清晰边缘与微能量');
  assert.equal(ModelReferenceDetailSchema.safeParse(m).success, true, '字段语义与共享契约保持一致');

  const regional = makeGray(240, 140, (x, y) => (x < 140 ? sceneBase(x, y) : 128));
  const left = measure(regional, [0, 0, 140 / 240, 1]);
  const right = measure(regional, [140 / 240, 0, 1, 1]);
  assert.ok(left.boost > 1.05, `同一张图的清晰物体区域应增强，实际 ${left.boost}`);
  assert.equal(right.boost, 1, '同图平滑背景区域不得增强');
  assert.equal(right.detailScore, 0);

  const solid = measure(makeGray(160, 140, () => 128));
  assert.equal(solid.boost, 1);
  assert.equal(solid.detailScore, 0);

  const gradient = measure(makeGray(160, 140, (x, y) => 30 + x + 0.5 * y));
  assert.equal(gradient.boost, 1, '平滑渐变不是细节');
});

test('低密度高质量细节：稀疏清晰边缘可增强，噪声相近原始统计下被结构门限拒绝', () => {
  const sparse = makeGray(160, 140, (x, y) => {
    let v = 120;
    if (Math.hypot(x - 80, y - 70) < 30) v = 220;
    if (Math.abs(x - 40) < 1 || Math.abs(y - 100) < 1) v = 20;
    return v;
  });
  const m = measure(sparse);
  assert.ok(m.edgeDensity < 0.1, `本用例应确实低密度，实际 ${m.edgeDensity}`);
  assert.ok(m.edgeSharpness > 0.2, '稀疏边缘仍是高质量清晰边');
  assert.ok(m.boost > 1.05, `低密度高质量细节应增强，实际 ${m.boost}`);
  assert.ok(m.detailScore > 0.2);

  const lum = lumOf(sparse);
  const signals = measureReferenceDetailSignals(lum, 160, 140);
  assert.ok(signals.coherence > 0.7, `清晰边缘相干度高，实际 ${signals.coherence}`);
  assert.ok(signals.alignment > 0.7, `清晰边缘梯度方向连续，实际 ${signals.alignment}`);
  const raw = {
    sharpness: m.sharpness,
    edgeSharpness: m.edgeSharpness,
    fineEnergy: m.fineEnergy,
    edgeDensity: m.edgeDensity,
    crispness: m.crispness,
  };
  const calibrated = calibrateReferenceRegionDetail(lum, 160, 140, raw);
  assert.ok(calibrated.boost > 1 && calibrated.detailScore > 0.2);
  assert.deepEqual(
    calibrateReferenceRegionDetail(lum, 160, 140, raw),
    calibrated,
    '纯函数可复算，确定性一致',
  );

  // 同样给高原始统计，但换成随机噪声亮度：结构门限必须拒绝，不因统计数值高误增强。
  const noiseLum = lumOf(seededNoise(160, 140, 120, 9));
  const noiseCal = calibrateReferenceRegionDetail(noiseLum, 160, 140, raw);
  assert.equal(noiseCal.boost, 1);
  assert.ok(noiseCal.coherentGate < calibrated.coherentGate * 0.5);

  assert.deepEqual(measureReferenceDetailSignals(new Float32Array(4), 4, 1), {
    coherence: 0, alignment: 0, noiseRatio: 0,
  });
});

test('同一构图两档细节：清晰细线更密时 detailScore 与 boost 严格提升', () => {
  const coarse = measure(makeGray(160, 140, (x, y) => sceneWithFineLines(x, y, 8)));
  const medium = measure(makeGray(160, 140, (x, y) => sceneWithFineLines(x, y, 4)));
  const fine = measure(makeGray(160, 140, (x, y) => sceneWithFineLines(x, y, 2)));
  assert.ok(fine.detailScore > medium.detailScore && medium.detailScore > coarse.detailScore,
    `同一构图细节越细得分越高：${coarse.detailScore} < ${medium.detailScore} < ${fine.detailScore}`);
  assert.ok(fine.boost > coarse.boost, `精细版本 boost 应更高：${coarse.boost} vs ${fine.boost}`);
  assert.ok(coarse.boost > 1 && fine.boost > 1);
  assert.deepEqual(coarse.regionSize, fine.regionSize);
  assert.deepEqual(coarse.imageSize, fine.imageSize);
});

test('极高清晰度判别：清晰 > 轻微模糊 > 失焦，重模糊回退 1', () => {
  const crisp = makeGray(160, 140, sceneBase);
  const sharp = measure(crisp);
  const soft = measure(blurImage(crisp, 0.4));
  const blurred = measure(blurImage(crisp, 1.2));
  const outOfFocus = measure(blurImage(crisp, 2.5));
  assert.ok(sharp.detailScore > soft.detailScore && soft.detailScore > blurred.detailScore
    && blurred.detailScore > outOfFocus.detailScore,
    `清晰度应单调区分：${sharp.detailScore} > ${soft.detailScore} > ${blurred.detailScore} > ${outOfFocus.detailScore}`);
  assert.ok(sharp.boost > soft.boost, `清晰版本增强应高于轻微模糊：${sharp.boost} vs ${soft.boost}`);
  assert.equal(blurred.boost, 1, '失焦不得增强');
  assert.equal(outOfFocus.boost, 1, '重失焦不得增强');
});

test('均匀双线性放大与随机噪声不误增强', () => {
  const natural = makeGray(160, 140, sceneBase);
  const base = measure(natural);
  for (const factor of [2, 3]) {
    const upscaled = bilinear(natural, 160 * factor, 140 * factor);
    const m = measure(upscaled);
    assert.equal(m.boost, 1, `双线性放大 ${factor}× 不应增强，实际 ${m.boost}`);
    assert.ok(m.detailScore < base.detailScore, '放大不产生新的可辨识像素细节，得分应下降');
  }

  const fine = makeGray(160, 140, (x, y) => sceneWithFineLines(x, y, 2));
  const fineBase = measure(fine);
  const fineUp = measure(bilinear(fine, 320, 280));
  assert.equal(fineUp.boost, 1, '高细节图像双线性 2× 放大同样不得误增强');
  assert.ok(fineUp.detailScore < fineBase.detailScore);

  for (const [amplitude, seed] of [[8, 1], [40, 2], [120, 3]] as const) {
    const noise = seededNoise(160, 140, amplitude, seed);
    const m = measure(noise);
    assert.equal(m.boost, 1, `随机噪声 amp=${amplitude} 不应增强`);
    assert.ok(m.detailScore < 0.05, `随机噪声 detailScore 应接近 0，实际 ${m.detailScore}`);
  }
  const strongNoise = measure(seededNoise(160, 140, 120, 3));
  assert.ok(strongNoise.edgeSharpness > 0.2 && strongNoise.fineEnergy > 0.1,
    '原始统计仍如实测出噪声的高梯度/高拉普拉斯，不被校准改写');
  assert.equal(strongNoise.boost, 1);
});

test('区域更精细真正提升同一档母版曲面分段（只升不降）', () => {
  const detailed = measure(makeGray(160, 140, (x, y) => sceneWithFineLines(x, y, 2)));
  const coarse = measure(blurImage(makeGray(160, 140, sceneBase), 1.2));
  assert.ok(detailed.boost > 1, `精细区域应产生增强倍率，实际 ${detailed.boost}`);
  assert.equal(coarse.boost, 1, '粗糙/失焦区域保持原档标准');
  assert.ok(detailed.boost > coarse.boost);

  const profile = MASTER_PROFILES.medium;
  const arc = {
    radiusM: 0.1,
    sweepRad: Math.PI * 2,
    diagonalM: Math.hypot(0.2, 0.2, 0.05),
    profile,
    toleranceFraction: 1,
  };
  const baseline = tessellateArc(arc);
  assert.ok(baseline.pass);
  const segmentsForBoost = (boost: number) => {
    const target = Math.min(256, Math.max(baseline.segments, Math.ceil(baseline.segments * boost)));
    return tessellateArc({ ...arc, minSegments: target });
  };
  const coarseSurface = segmentsForBoost(coarse.boost);
  const detailedSurface = segmentsForBoost(detailed.boost);
  assert.equal(coarseSurface.segments, baseline.segments, '未增强区域沿用 ADR-006 原档分段');
  assert.ok(detailedSurface.segments > baseline.segments,
    `精细区域应实际增加曲面分段：${baseline.segments} -> ${detailedSurface.segments}`);
  assert.ok(detailedSurface.pass, '增强后仍需满足原档弦高/转角标准');
  assert.ok(detailedSurface.segments > coarseSurface.segments);
});
