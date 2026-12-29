import type { ModelPart } from '@vmaker/shared';
import { loadProjectionGlb, parseProjectionGlb } from './projectionMetrics';

/** 密度分区：与共享契约 ModelDensityHintSchema.region 保持一致。 */
export type DensityRegion = 'upper' | 'base' | 'brush' | 'wheel' | 'other';

export const DENSITY_REGIONS: readonly DensityRegion[] = ['upper', 'base', 'brush', 'wheel', 'other'];
export const DENSITY_REGION_LABELS: Record<DensityRegion, string> = {
  upper: '上部',
  base: '底座',
  brush: '刷组',
  wheel: '轮组',
  other: '其他',
};
export const DENSITY_TARGET = 2 as const;
export const DENSITY_TARGET_MIN = 0.2 as const;
export const DENSITY_TARGET_MAX = 10 as const;
export const DENSITY_LOCAL_MAX = 10 as const;

/** 目标预算按实际选型档位（0.2..10）读取；旧规格或缺失时退回历史默认 2。 */
export function normalizeDensityTarget(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    && value >= DENSITY_TARGET_MIN && value <= DENSITY_TARGET_MAX
    ? value
    : DENSITY_TARGET;
}
const DENSITY_MAX_SUBJECT_PIXELS = 18_000_000;
const MAX_POLAR_INSTANCES = 48;

export type DensityRegionStat = {
  region: DensityRegion;
  pixels: number;
  triangles: number;
  ratio: number | null;
};

/** GLB 根节点 extras.faceDensity 的严格类型（仅作辅助显示，不替代本机实测）。 */
export type DensityExtras = {
  version: 1;
  subjectPixels: number;
  target: number;
  localMax: 10;
  triangles: number;
  ratio: number | null;
  regions: DensityRegionStat[];
  limited: boolean;
};

/** 网页密度读数：F 取本机 parseProjectionGlb 实测有效三角面，P 取共享契约原稿像素。 */
export type DensityReport = {
  version: 1;
  subjectPixels: number;
  target: number;
  localMax: 10;
  triangles: number;
  ratio: number | null;
  regions: DensityRegionStat[];
  limited: boolean;
  extrasLimited: boolean;
};

export type DensityReadyPlan = {
  status: 'ready';
  key: string;
  subjectPixels: number;
  regionPixels: Record<DensityRegion, number>;
  /** GLB 节点名（已剥离 __role_ 后缀）到分区的映射；冲突名不猜测。 */
  nodeRegions: ReadonlyMap<string, DensityRegion>;
  hintPartCount: number;
};

export type DensityPlan =
  | { status: 'none' }
  | { status: 'invalid'; reason: string }
  | DensityReadyPlan;

type JsonRecord = Record<string, unknown>;

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g;

function emptyRegionCounts(): Record<DensityRegion, number> {
  return { upper: 0, base: 0, brush: 0, wheel: 0, other: 0 };
}

function polarInstances(part: Pick<ModelPart, 'polarCount'>): number {
  const count = part.polarCount;
  return typeof count === 'number' && count >= 2
    ? Math.min(MAX_POLAR_INSTANCES, Math.max(2, Math.round(count)))
    : 1;
}

/**
 * 与 projectionMetrics.cleanName 及 scene-builder 的节点命名对齐：
 * 折叠空白、去掉 scene-builder 的 __role_ 后缀，并在被 48 字截断时去掉追加的省略号。
 */
export function normalizeDensityNodeName(raw: string): string {
  let flat = raw.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
  let chars = Array.from(flat);
  if (chars.length > 48 && chars[chars.length - 1] === '…') chars = chars.slice(0, -1);
  flat = chars.join('');
  if (flat.includes('__role_')) flat = flat.replace(/__role_\w+/g, '');
  return flat.trim();
}

/** 汇总 densityHint：要求 subjectPixels 一致、pixels 总和等于 subjectPixels，并按 region 归并。 */
export function buildDensityPlan(parts: readonly ModelPart[]): DensityPlan {
  const hinted: Array<{ part: ModelPart; index: number }> = [];
  parts.forEach((part, index) => {
    if (part.densityHint) hinted.push({ part, index });
  });
  if (hinted.length === 0) return { status: 'none' };

  const subjectPixels = hinted[0]!.part.densityHint!.subjectPixels;
  if (!Number.isInteger(subjectPixels) || subjectPixels < 1 || subjectPixels > DENSITY_MAX_SUBJECT_PIXELS) {
    return { status: 'invalid', reason: 'subjectPixels 超出有效范围' };
  }
  const regionPixels = emptyRegionCounts();
  let pixelSum = 0;
  for (const { part } of hinted) {
    const hint = part.densityHint!;
    if (hint.subjectPixels !== subjectPixels) {
      return { status: 'invalid', reason: '各部件 subjectPixels 不一致' };
    }
    if (!Number.isInteger(hint.pixels) || hint.pixels < 0 || hint.pixels > subjectPixels) {
      return { status: 'invalid', reason: '部件 pixels 超出有效范围' };
    }
    if (!DENSITY_REGIONS.includes(hint.region)) {
      return { status: 'invalid', reason: '未知 densityHint 分区' };
    }
    regionPixels[hint.region] += hint.pixels;
    pixelSum += hint.pixels;
  }
  if (pixelSum !== subjectPixels) {
    return { status: 'invalid', reason: '部件 pixels 总和不等于 subjectPixels' };
  }

  const nodeRegions = new Map<string, DensityRegion>();
  const ambiguous = new Set<string>();
  const addName = (name: string, region: DensityRegion) => {
    if (ambiguous.has(name)) return;
    const previous = nodeRegions.get(name);
    if (previous !== undefined && previous !== region) {
      nodeRegions.delete(name);
      ambiguous.add(name);
      return;
    }
    nodeRegions.set(name, region);
  };
  for (const { part, index } of hinted) {
    const region = part.densityHint!.region;
    const base = normalizeDensityNodeName(part.name || 'Part_' + index);
    const instances = polarInstances(part);
    if (instances >= 2) {
      for (let k = 1; k <= instances; k += 1) addName(base + '_' + k, region);
    } else {
      addName(base, region);
    }
  }

  const key = [
    'v1',
    String(subjectPixels),
    ...DENSITY_REGIONS.map(region => region + ':' + regionPixels[region]),
    ...Array.from(nodeRegions.entries())
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, region]) => name + '=' + region),
  ].join('|');

  return {
    status: 'ready',
    key,
    subjectPixels,
    regionPixels,
    nodeRegions,
    hintPartCount: hinted.length,
  };
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIntegerIn(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function isRatioFor(value: unknown, triangles: number, pixels: number): value is number | null {
  if (pixels === 0) return value === null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return false;
  const expected = triangles / pixels;
  return Math.abs(value - expected) <= 1e-9 * Math.max(1, Math.abs(expected));
}

/** 严格类型守卫：字段范围、分区唯一、比例与总和必须自洽，任一不符返回 undefined。 */
export function parseDensityExtras(value: unknown): DensityExtras | undefined {
  if (!isRecord(value)) return undefined;
  const { version, subjectPixels, target, localMax, triangles, ratio, regions, limited } = value;
  if (version !== 1 || localMax !== DENSITY_LOCAL_MAX) return undefined;
  if (typeof target !== 'number' || !Number.isFinite(target)
    || target < DENSITY_TARGET_MIN || target > DENSITY_TARGET_MAX) return undefined;
  if (!isIntegerIn(subjectPixels, 1, DENSITY_MAX_SUBJECT_PIXELS)) return undefined;
  if (!isIntegerIn(triangles, 0)) return undefined;
  if (typeof ratio !== 'number' || !isRatioFor(ratio, triangles, subjectPixels)) return undefined;
  if (typeof limited !== 'boolean') return undefined;
  if (!Array.isArray(regions) || regions.length > DENSITY_REGIONS.length) return undefined;

  const seen = new Set<DensityRegion>();
  const parsedRegions: DensityRegionStat[] = [];
  let pixelSum = 0;
  let triangleSum = 0;
  for (const raw of regions) {
    if (!isRecord(raw)) return undefined;
    const regionValue = raw.region;
    if (typeof regionValue !== 'string' || !DENSITY_REGIONS.includes(regionValue as DensityRegion)) {
      return undefined;
    }
    const region = regionValue as DensityRegion;
    if (seen.has(region)) return undefined;
    const pixels = raw.pixels;
    const regionTriangles = raw.triangles;
    const regionRatio = raw.ratio;
    if (!isIntegerIn(pixels, 0, subjectPixels)) return undefined;
    if (!isIntegerIn(regionTriangles, 0)) return undefined;
    if (!isRatioFor(regionRatio, regionTriangles, pixels)) return undefined;
    seen.add(region);
    pixelSum += pixels;
    triangleSum += regionTriangles;
    parsedRegions.push({ region, pixels, triangles: regionTriangles, ratio: regionRatio });
  }
  if (pixelSum !== subjectPixels || triangleSum !== triangles) return undefined;

  return {
    version: 1,
    subjectPixels,
    target,
    localMax: DENSITY_LOCAL_MAX,
    triangles,
    ratio,
    regions: parsedRegions,
    limited,
  };
}

function readGlbJson(bytes: Uint8Array): JsonRecord | undefined {
  if (bytes.byteLength < 20) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2) return undefined;
  const declared = view.getUint32(8, true);
  if (declared < 20 || declared > bytes.byteLength) return undefined;
  let offset = 12;
  while (offset + 8 <= declared) {
    const chunkLength = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + chunkLength;
    if (end > declared) return undefined;
    if (chunkType === 0x4e4f534a) {
      try {
        const text = new TextDecoder().decode(bytes.subarray(start, end)).replace(/\0+$/g, '').trim();
        const parsed: unknown = JSON.parse(text);
        return isRecord(parsed) ? parsed : undefined;
      } catch {
        return undefined;
      }
    }
    offset = end;
  }
  return undefined;
}

/** 只从 glTF 场景根节点读取 root.extras.faceDensity，并经过严格守卫。 */
export function readRootDensityExtras(bytes: Uint8Array): DensityExtras | undefined {
  const json = readGlbJson(bytes);
  if (!json) return undefined;
  const nodes = Array.isArray(json.nodes) ? json.nodes : [];
  const scenes = Array.isArray(json.scenes) ? json.scenes : [];
  const sceneIndex = isIntegerIn(json.scene, 0) ? json.scene : 0;
  const scene = scenes[sceneIndex] ?? scenes[0];
  const sceneRoots = isRecord(scene) && Array.isArray(scene.nodes) ? scene.nodes : [];
  const candidates: unknown[] = [];
  for (const entry of sceneRoots) {
    if (isIntegerIn(entry, 0) && entry < nodes.length) candidates.push(nodes[entry]);
  }
  if (candidates.length === 0) {
    for (const node of nodes) {
      if (isRecord(node) && node.name === 'SceneRoot') candidates.push(node);
    }
  }
  for (const node of candidates) {
    if (!isRecord(node) || !isRecord(node.extras)) continue;
    const parsed = parseDensityExtras(node.extras.faceDensity);
    if (parsed) return parsed;
  }
  return undefined;
}

function extrasMatchesPlan(extras: DensityExtras, totalTriangles: number, plan: DensityReadyPlan): boolean {
  if (extras.triangles !== totalTriangles) return false;
  if (extras.subjectPixels !== plan.subjectPixels) return false;
  const pixels = emptyRegionCounts();
  for (const region of extras.regions) pixels[region.region] += region.pixels;
  return DENSITY_REGIONS.every(region => pixels[region] === plan.regionPixels[region]);
}

/**
 * 用候选真实 GLB 测量总有效三角面（展平节点实例后计数，parseProjectionGlb 不重复解析）：
 * 三角面按 spec 部件名到 region 的映射归并；根节点 extras.faceDensity 仅在严格校验且与实测一致时
 * 作为无法按名归属时的辅助分区来源；仍无法归属的面如实计入 other。
 */
export function measureDensityGlb(bytes: Uint8Array, plan: DensityReadyPlan, targetValue?: number): DensityReport {
  const target = normalizeDensityTarget(targetValue);
  const scene = parseProjectionGlb(bytes);
  const totalTriangles = scene.summary.validTriangles;
  const trianglesByRegion = emptyRegionCounts();
  let unmappedTriangles = 0;
  for (const part of scene.parts) {
    if (!(part.validTriangles > 0)) continue;
    const region = plan.nodeRegions.get(normalizeDensityNodeName(part.name));
    if (region) trianglesByRegion[region] += part.validTriangles;
    else unmappedTriangles += part.validTriangles;
  }

  const extras = readRootDensityExtras(bytes);
  const extrasConsistent = !!extras && extrasMatchesPlan(extras, totalTriangles, plan);
  if (extrasConsistent && extras && unmappedTriangles > 0) {
    for (const region of DENSITY_REGIONS) trianglesByRegion[region] = 0;
    for (const region of extras.regions) trianglesByRegion[region.region] += region.triangles;
  } else if (unmappedTriangles > 0) {
    trianglesByRegion.other += unmappedTriangles;
  }

  const regions: DensityRegionStat[] = [];
  for (const region of DENSITY_REGIONS) {
    const pixels = plan.regionPixels[region];
    const triangles = trianglesByRegion[region];
    if (pixels === 0 && triangles === 0) continue;
    regions.push({ region, pixels, triangles, ratio: pixels > 0 ? triangles / pixels : null });
  }

  const ratio = plan.subjectPixels > 0 ? totalTriangles / plan.subjectPixels : null;
  const exceedsLocalMax = regions.some(region => region.ratio !== null && region.ratio > DENSITY_LOCAL_MAX);
  const extrasLimited = extrasConsistent && extras?.limited === true;
  return {
    version: 1,
    subjectPixels: plan.subjectPixels,
    target,
    localMax: DENSITY_LOCAL_MAX,
    triangles: totalTriangles,
    ratio,
    regions,
    limited: exceedsLocalMax || extrasLimited,
    extrasLimited,
  };
}

/** 读取同源 /models/<sha256>.glb 并实测密度；不调用 AI、不上传、不改模型。 */
export async function loadDensityReport(
  src: string,
  plan: DensityReadyPlan,
  signal?: AbortSignal,
  options: { fetchImpl?: typeof fetch; target?: number } = {},
): Promise<DensityReport> {
  const bytes = await loadProjectionGlb(src, signal, options.fetchImpl ? { fetchImpl: options.fetchImpl } : {});
  if (signal?.aborted) throw new DOMException('已中止', 'AbortError');
  return measureDensityGlb(bytes, plan, options.target);
}

export function formatDensityTarget(target: number): string {
  if (!Number.isFinite(target)) return '—';
  return String(Math.round(target * 1000) / 1000);
}

export function formatDensityCount(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const rounded = Math.round(value);
  const sign = rounded < 0 ? '-' : '';
  return sign + String(Math.abs(rounded)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function formatDensityRatio(ratio: number | null): string {
  return ratio === null || !Number.isFinite(ratio) ? '—' : ratio.toFixed(2);
}

/** 固定单行格式：面素比 1.99 · 499,230 面 / 250,829 像素 */
export function formatDensityHeadline(report: Pick<DensityReport, 'ratio' | 'triangles' | 'subjectPixels'>): string {
  return '面素比 ' + formatDensityRatio(report.ratio) + ' · '
    + formatDensityCount(report.triangles) + ' 面 / '
    + formatDensityCount(report.subjectPixels) + ' 像素';
}
