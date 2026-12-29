import type { ModelReferenceDetail, ModelRefBox, ModelSpec } from '@vmaker/shared';
import { runProcess } from './media-files.js';
import { calibrateReferenceRegionDetail } from './model-reference-calibration.js';

/**
 * 服务端本地参考图细节测量（无外部网络、无计费）。
 * 只使用已校验 JPEG 的原始尺寸像素；所有输出均可由同一参考图与 refBox 复算。
 */
export const REFERENCE_DETAIL_SCHEMA = 'vmaker.referenceDetail.v1' as const;
export const MAX_REFERENCE_DECODE_PIXELS = 16_777_216;
export const MAX_REFERENCE_DECODE_SIDE = 8192;
const MIN_REGION_SIDE = 4;
const EDGE_GRADIENT_MIN = 12;
const MAX_GRADIENT = 255 * Math.SQRT2;

export type DecodedReferenceImage = {
  width: number;
  height: number;
  rgb: Uint8Array;
};

export type ReferenceRegionMetrics = {
  schema: typeof REFERENCE_DETAIL_SCHEMA;
  referenceId?: string;
  imageSize: [number, number];
  box: ModelRefBox;
  regionSize: [number, number];
  sharpness: number;
  edgeSharpness: number;
  fineEnergy: number;
  edgeDensity: number;
  crispness: number;
  detailScore: number;
  boost: number;
};

const clamp01 = (value: number): number => Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
const round = (value: number, digits: number): number => {
  const k = 10 ** digits;
  return Math.round(value * k) / k;
};

function parseFrameSize(stdout: Buffer): { width: number; height: number } | null {
  try {
    const parsed = JSON.parse(stdout.toString('utf8')) as { frames?: Array<{ width?: unknown; height?: unknown }> };
    const frame = Array.isArray(parsed.frames) ? parsed.frames[0] : undefined;
    const width = Number(frame?.width);
    const height = Number(frame?.height);
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return null;
    return { width, height };
  } catch {
    return null;
  }
}

/**
 * 安全解码已校验 JPEG 的原始像素（ffprobe 读原始尺寸，ffmpeg 白名单管道解码 RGB24）。
 * 超限、格式不完整、工具失败或超时返回 null；AbortSignal 中止时抛出 AbortError。
 */
export async function decodeReferenceJpeg(bytes: Buffer, signal: AbortSignal): Promise<DecodedReferenceImage | null> {
  try {
    const probe = await runProcess('ffprobe', [
      '-v', 'error', '-protocol_whitelist', 'pipe', '-max_alloc', String(128 * 1024 * 1024),
      '-max_pixels', String(MAX_REFERENCE_DECODE_PIXELS), '-threads', '2', '-err_detect', 'explode',
      '-f', 'jpeg_pipe', '-show_entries', 'frame=width,height', '-of', 'json', '-i', 'pipe:0',
    ], { input: bytes, signal, maxStdout: 4096, timeoutMs: 15_000, label: '测量参考图尺寸' });
    if (probe.exitCode !== 0 || probe.timedOut || probe.overflow) return null;
    const size = parseFrameSize(probe.stdout);
    if (!size) return null;
    if (
      size.width > MAX_REFERENCE_DECODE_SIDE ||
      size.height > MAX_REFERENCE_DECODE_SIDE ||
      size.width * size.height > MAX_REFERENCE_DECODE_PIXELS
    ) {
      return null;
    }
    const expected = size.width * size.height * 3;
    const decoded = await runProcess('ffmpeg', [
      '-nostdin', '-v', 'error', '-protocol_whitelist', 'pipe', '-noautorotate', '-threads', '2',
      '-f', 'jpeg_pipe', '-i', 'pipe:0', '-frames:v', '1', '-map_metadata', '-1',
      '-vf', 'format=rgb24', '-threads', '2', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
    ], { input: bytes, signal, maxStdout: expected + 1024, timeoutMs: 20_000, label: '测量参考图细节' });
    if (decoded.exitCode !== 0 || decoded.timedOut || decoded.overflow) return null;
    if (decoded.stdout.length !== expected) return null;
    return { width: size.width, height: size.height, rgb: decoded.stdout };
  } catch (err) {
    if (signal.aborted) throw err;
    return null;
  }
}

/**
 * 把一个估算 refBox 映射为裁剪后的原图像素区域，并测算真实清晰边缘/局部精细度。
 * 框只作估算区域，不做精确前景掩码；区域过小/坏框返回 null，由既有四档标准兜底。
 */
export function measureReferenceBox(
  image: DecodedReferenceImage,
  box: ModelRefBox,
  referenceId?: string,
): ReferenceRegionMetrics | null {
  const { width, height, rgb } = image;
  if (!(width > 0) || !(height > 0) || rgb.length < width * height * 3) return null;
  const [bx0, by0, bx1, by1] = box;
  if (![bx0, by0, bx1, by1].every((n) => Number.isFinite(n) && n >= 0 && n <= 1)) return null;
  if (!(bx1 > bx0) || !(by1 > by0)) return null;
  const x0 = Math.min(width - 1, Math.max(0, Math.floor(bx0 * width)));
  const y0 = Math.min(height - 1, Math.max(0, Math.floor(by0 * height)));
  const x1 = Math.min(width, Math.max(x0 + 1, Math.ceil(bx1 * width)));
  const y1 = Math.min(height, Math.max(y0 + 1, Math.ceil(by1 * height)));
  const w = x1 - x0;
  const h = y1 - y0;
  if (w < MIN_REGION_SIDE || h < MIN_REGION_SIDE) return null;

  const lum = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    let src = ((y0 + y) * width + x0) * 3;
    let dst = y * w;
    for (let x = 0; x < w; x++, src += 3, dst++) {
      lum[dst] = Math.round(0.299 * rgb[src]! + 0.587 * rgb[src + 1]! + 0.114 * rgb[src + 2]!);
    }
  }

  const hist = new Int32Array(256);
  let count = 0;
  let sumG = 0;
  let sumG2 = 0;
  let sumLap = 0;
  let edgeCount = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const l = lum[i]!;
      const dx = lum[i + 1]! - l;
      const dy = lum[i + w]! - l;
      const g = Math.hypot(dx, dy);
      const lap = Math.abs(4 * l - lum[i - 1]! - lum[i + 1]! - lum[i - w]! - lum[i + w]!) / 4;
      count++;
      sumG += g;
      sumG2 += g * g;
      sumLap += lap;
      if (g >= EDGE_GRADIENT_MIN) edgeCount++;
      hist[Math.min(255, Math.round(g))]++;
    }
  }
  if (count <= 0) return null;
  let percentile95 = 255;
  const need = Math.ceil(count * 0.95);
  let acc = 0;
  for (let b = 0; b < 256; b++) {
    acc += hist[b]!;
    if (acc >= need) {
      percentile95 = b;
      break;
    }
  }
  const sharpness = clamp01(percentile95 / 255);
  const edgeSharpness = sumG > 1e-6 ? clamp01(sumG2 / sumG / MAX_GRADIENT) : 0;
  const fineEnergy = clamp01(sumLap / count / 255);
  const edgeDensity = edgeCount / count;
  const crispness = sumG > 1e-6 ? Math.min(4, sumLap / sumG) : 0;

  const calibration = calibrateReferenceRegionDetail(lum, w, h, {
    sharpness, edgeSharpness, fineEnergy, edgeDensity, crispness,
  });
  const detailScore = calibration.detailScore;
  const boost = calibration.boost <= 1.0001 ? 1 : round(calibration.boost, 3);

  return {
    schema: REFERENCE_DETAIL_SCHEMA,
    ...(referenceId ? { referenceId } : {}),
    imageSize: [width, height],
    box,
    regionSize: [w, h],
    sharpness: round(sharpness, 4),
    edgeSharpness: round(edgeSharpness, 4),
    fineEnergy: round(fineEnergy, 4),
    edgeDensity: round(edgeDensity, 4),
    crispness: round(crispness, 4),
    detailScore: round(detailScore, 4),
    boost,
  };
}

/**
 * 为建模结果中带 refBox 的部件追加服务端实测 referenceDetail。
 * 旧图/坏框/解码失败/超限均原样返回，不阻断建模；显式中止时向上抛出。
 */
export async function attachReferenceDetails(
  spec: ModelSpec,
  bytes: Buffer,
  referenceId: string,
  signal: AbortSignal,
): Promise<ModelSpec> {
  const candidates = spec.parts.filter((part) => part.refBox && !part.referenceDetail);
  if (candidates.length === 0) return spec;
  let image: DecodedReferenceImage | null = null;
  try {
    image = await decodeReferenceJpeg(bytes, signal);
  } catch (err) {
    if (signal.aborted) throw err;
    return spec;
  }
  if (!image) return spec;
  let changed = false;
  const parts = spec.parts.map((part) => {
    if (!part.refBox || part.referenceDetail) return part;
    const measured = measureReferenceBox(image!, part.refBox, referenceId);
    if (!measured) return part;
    changed = true;
    const detail: ModelReferenceDetail = { ...measured, referenceId };
    return { ...part, referenceDetail: detail };
  });
  return changed ? { ...spec, parts } : spec;
}
