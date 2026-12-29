/**
 * 面素比（有效三角面 / 正视图主体可见像素）预算规划与汇总（纯函数，无 three / DOM / IO 依赖）。
 * 仅在超高精度且所有部件具备合法 densityHint 时由 scene-builder 调用。
 */

export const FACE_DENSITY_REGIONS = ['upper', 'base', 'brush', 'wheel', 'other'] as const;
export type FaceDensityRegion = (typeof FACE_DENSITY_REGIONS)[number];

export const FACE_DENSITY_VERSION = 1 as const;
export const FACE_DENSITY_TARGET = 2;
export const FACE_DENSITY_LOCAL_MAX = 10;
export const FACE_DENSITY_TOLERANCE = 0.02;
export const FACE_DENSITY_HARD_MAX_TRIANGLES = 1_200_000;
export const FACE_DENSITY_MAX_SUBJECT_PIXELS = 18_000_000;

const REGION_SET = new Set<string>(FACE_DENSITY_REGIONS);
const HINT_KEYS = ['subjectPixels', 'pixels', 'complexity', 'region'] as const;
const HINT_KEYS_COLOR = ['subjectPixels', 'pixels', 'complexity', 'region', 'colorDetail'] as const;

export type DensityHint = {
  subjectPixels: number;
  pixels: number;
  complexity: number;
  colorDetail?: number;
  region: FaceDensityRegion;
};

type UnknownRecord = Record<string, unknown>;

const isPlainObject = (value: unknown): value is UnknownRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

const isInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value);

const emptyRegionPixels = (): Record<FaceDensityRegion, number> => ({
  upper: 0, base: 0, brush: 0, wheel: 0, other: 0,
});

export type DensityHintValidation =
  | {
    ok: true;
    subjectPixels: number;
    hints: DensityHint[];
    regionPixels: Record<FaceDensityRegion, number>;
  }
  | { ok: false; reason: string };

/**
 * 严格校验所有部件的 densityHint：字段/范围与共享 ModelDensityHintSchema 一致，
 * 所有部件 subjectPixels 相同，按 region 归并后的 pixels 总和必须等于 subjectPixels。
 */
export function validateDensityHints(parts: readonly { densityHint?: unknown }[]): DensityHintValidation {
  if (!Array.isArray(parts) || parts.length === 0) {
    return { ok: false, reason: 'no-parts' };
  }
  const hints: DensityHint[] = [];
  let subjectPixels: number | undefined;
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    const raw = entry && isPlainObject(entry) ? entry.densityHint : undefined;
    if (!isPlainObject(raw)) return { ok: false, reason: `part ${i}: missing densityHint` };
    const keys = Object.keys(raw);
    const hasColor = Object.prototype.hasOwnProperty.call(raw, 'colorDetail');
    const expectedKeys: readonly string[] = hasColor ? HINT_KEYS_COLOR : HINT_KEYS;
    if (keys.length !== expectedKeys.length || !expectedKeys.every((key) => Object.prototype.hasOwnProperty.call(raw, key))) {
      return { ok: false, reason: `part ${i}: densityHint keys must be exactly ${expectedKeys.join(',')}` };
    }
    const { subjectPixels: sp, pixels, complexity, region, colorDetail } = raw;
    if (!isInteger(sp) || sp < 1 || sp > FACE_DENSITY_MAX_SUBJECT_PIXELS) {
      return { ok: false, reason: `part ${i}: subjectPixels must be an integer in 1..${FACE_DENSITY_MAX_SUBJECT_PIXELS}` };
    }
    if (!isInteger(pixels) || pixels < 0 || pixels > sp) {
      return { ok: false, reason: `part ${i}: pixels must be an integer in 0..subjectPixels` };
    }
    if (!isFiniteNumber(complexity) || complexity < 0 || complexity > 1) {
      return { ok: false, reason: `part ${i}: complexity must be a finite number in 0..1` };
    }
    if (typeof region !== 'string' || !REGION_SET.has(region)) {
      return { ok: false, reason: `part ${i}: region must be one of ${FACE_DENSITY_REGIONS.join('|')}` };
    }
    if (hasColor && (!isFiniteNumber(colorDetail) || colorDetail < 0 || colorDetail > 1)) {
      return { ok: false, reason: `part ${i}: colorDetail must be a finite number in 0..1` };
    }
    if (subjectPixels === undefined) subjectPixels = sp;
    else if (subjectPixels !== sp) {
      return { ok: false, reason: `part ${i}: subjectPixels ${sp} differs from ${subjectPixels}` };
    }
    hints.push({
      subjectPixels: sp, pixels, complexity,
      ...(hasColor ? { colorDetail: colorDetail as number } : {}),
      region: region as FaceDensityRegion,
    });
  }
  const regionPixels = emptyRegionPixels();
  let sum = 0;
  for (const hint of hints) {
    sum += hint.pixels;
    regionPixels[hint.region] += hint.pixels;
  }
  if (sum !== subjectPixels) {
    return { ok: false, reason: `sum pixels ${sum} !== subjectPixels ${subjectPixels}` };
  }
  return { ok: true, subjectPixels: subjectPixels!, hints, regionPixels };
}

export type FaceDensityRegionSummary = {
  region: FaceDensityRegion;
  pixels: number;
  triangles: number;
  ratio: number | null;
};

export type FaceDensitySummary = {
  version: 1;
  subjectPixels: number;
  target: number;
  localMax: number;
  triangles: number;
  ratio: number | null;
  regions: FaceDensityRegionSummary[];
  limited: boolean;
};

/** ratio = F / P；P=0 时返回 null。 */
export function faceDensityRatio(triangles: number, pixels: number): number | null {
  if (!isFiniteNumber(triangles) || triangles < 0) {
    throw new RangeError('triangles must be a finite number >= 0');
  }
  if (!isFiniteNumber(pixels) || pixels < 0) {
    throw new RangeError('pixels must be a finite number >= 0');
  }
  return pixels > 0 ? triangles / pixels : null;
}

export type FaceDensityEntry = {
  region: FaceDensityRegion;
  pixels: number;
  triangles: number;
};

/**
 * 生成最终 root.userData.faceDensity 契约对象；固定输出全部五个 region 的实际值，
 * 无像素的 region ratio 为 null，全局与分组 triangles 都是有效三角面实测/规划值。
 */
export function buildFaceDensitySummary(input: {
  subjectPixels: number;
  entries: ReadonlyArray<FaceDensityEntry>;
  limited: boolean;
  target?: number;
  localMax?: number;
}): FaceDensitySummary {
  if (!isFiniteNumber(input.subjectPixels) || input.subjectPixels < 0) {
    throw new RangeError('subjectPixels must be a finite number >= 0');
  }
  if (!Array.isArray(input.entries)) {
    throw new TypeError('entries must be an array');
  }
  if (typeof input.limited !== 'boolean') {
    throw new TypeError('limited must be a boolean');
  }
  const target = input.target ?? FACE_DENSITY_TARGET;
  const localMax = input.localMax ?? FACE_DENSITY_LOCAL_MAX;
  if (!isFiniteNumber(target) || target <= 0) throw new RangeError('target must be a finite number > 0');
  if (!isFiniteNumber(localMax) || localMax <= 0) throw new RangeError('localMax must be a finite number > 0');
  const pixels = emptyRegionPixels();
  const triangles = emptyRegionPixels();
  let total = 0;
  for (const entry of input.entries) {
    if (!isPlainObject(entry)) throw new TypeError('entry must be an object');
    const { region, pixels: p, triangles: f } = entry;
    if (typeof region !== 'string' || !REGION_SET.has(region)) {
      throw new TypeError(`unknown region: ${String(region)}`);
    }
    if (!isFiniteNumber(p) || p < 0) throw new RangeError('entry pixels must be a finite number >= 0');
    if (!isInteger(f) || f < 0) throw new RangeError('entry triangles must be an integer >= 0');
    pixels[region as FaceDensityRegion] += p;
    triangles[region as FaceDensityRegion] += f;
    total += f;
  }
  const regions = FACE_DENSITY_REGIONS.map((region): FaceDensityRegionSummary => ({
    region,
    pixels: pixels[region],
    triangles: triangles[region],
    ratio: pixels[region] > 0 ? triangles[region] / pixels[region] : null,
  }));
  return {
    version: FACE_DENSITY_VERSION,
    subjectPixels: input.subjectPixels,
    target,
    localMax,
    triangles: total,
    ratio: input.subjectPixels > 0 ? total / input.subjectPixels : null,
    regions,
    limited: input.limited,
  };
}

export type FaceBudgetPartKind = 'shell' | 'brush' | 'generic' | 'fixed';

export type FaceBudgetPartInput = {
  index: number;
  name?: string;
  region: FaceDensityRegion;
  pixels: number;
  complexity: number;
  instances: number;
  /** 单个实例（共享几何）当前真实索引三角面数。 */
  baselineTriangles: number;
  kind: FaceBudgetPartKind;
  curvature?: 0 | 1 | 2;
  /** 逐件分档权重（如 gradeDensity.reference），与 pixels 相乘参与分配。 */
  weight?: number;
};

export type FaceBudgetPartPlan = {
  index: number;
  name?: string;
  region: FaceDensityRegion;
  pixels: number;
  complexity: number;
  instances: number;
  kind: FaceBudgetPartKind;
  baselineInstanceTriangles: number;
  targetInstanceTriangles: number;
  baselineTriangles: number;
  targetTriangles: number;
  locked: boolean;
  capped: boolean;
};

export type FaceBudgetRegionPlan = {
  region: FaceDensityRegion;
  pixels: number;
  baselineTriangles: number;
  targetTriangles: number;
  capTriangles: number;
  ratio: number | null;
};

export type FaceBudgetPlan = {
  parts: FaceBudgetPartPlan[];
  subjectPixels: number;
  goalTriangles: number;
  baselineTriangles: number;
  targetTriangles: number;
  hardMaxTriangles: number;
  toleratedMin: number;
  toleratedMax: number;
  limited: boolean;
  reasons: string[];
  regions: FaceBudgetRegionPlan[];
};

export type FaceBudgetOptions = {
  targetRatio?: number;
  localMax?: number;
  hardMaxTriangles?: number;
  tolerance?: number;
  /** 刷毛区域最多占全局目标三角面的比例，防止刷毛挤占大头。 */
  brushShare?: number;
  /** 壳体（upper/base）合计面素比最低保证。 */
  shellMinRatio?: number;
  /** 单壳单实例目标三角面上限（防止大目标超出壳体生成器能力回退）。 */
  maxShellInstanceTriangles?: number;
};

const REGION_PRIORITY: Record<FaceDensityRegion, number> = {
  upper: 1.5,
  base: 1.5,
  brush: 1.0,
  wheel: 0.65,
  other: 1.0,
};

function kindCurvatureFactor(part: FaceBudgetPartInput): number {
  if (part.kind === 'shell') return 1.3;
  if (part.kind === 'brush') return 1.15;
  if (part.kind === 'fixed') return 0;
  const curvature = part.curvature ?? 1;
  return curvature >= 2 ? 1.1 : curvature === 1 ? 1.0 : 0.5;
}

type WaterEntry = { coeff: number; cap: number };

/** 加权水位分配：在 cap 约束下按 coeff 比例分配整数面数预算，返回整数增量。 */
function waterFill(entries: ReadonlyArray<WaterEntry>, budget: number): number[] {
  const n = entries.length;
  const out = new Array<number>(n).fill(0);
  if (n === 0 || !(budget > 0)) return out;
  const caps = entries.map((e) => Math.max(0, Math.floor(isFiniteNumber(e.cap) ? e.cap : 0)));
  const totalCap = caps.reduce((sum, cap) => sum + cap, 0);
  const target = Math.min(Math.floor(budget), totalCap);
  if (target <= 0) return out;
  if (target >= totalCap) return caps.slice();
  const coeffs = entries.map((e, i) =>
    isFiniteNumber(e.coeff) && e.coeff > 0 && caps[i]! > 0 ? e.coeff : 0);
  if (coeffs.every((c) => c <= 0)) {
    for (let i = 0; i < n; i++) coeffs[i] = caps[i]! > 0 ? 1 : 0;
  }
  const rawAt = (lambda: number): number[] =>
    entries.map((_, i) => Math.min(caps[i]!, coeffs[i]! * lambda));
  const sumAt = (lambda: number): number => rawAt(lambda).reduce((a, b) => a + b, 0);
  let lo = 0;
  let hi = 1;
  let guard = 0;
  while (sumAt(hi) < target && guard++ < 200) hi *= 2;
  for (let iter = 0; iter < 90; iter++) {
    const mid = (lo + hi) / 2;
    if (sumAt(mid) < target) lo = mid;
    else hi = mid;
  }
  const raw = rawAt(hi);
  const rawTotal = raw.reduce((a, b) => a + b, 0);
  if (rawTotal > target && rawTotal > 0) {
    const scale = target / rawTotal;
    for (let i = 0; i < n; i++) raw[i] = Math.min(caps[i]!, raw[i]! * scale);
  }
  let used = 0;
  const frac: number[] = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    const value = Math.min(caps[i]!, Math.max(0, raw[i]!));
    const floor = Math.floor(value + 1e-12);
    out[i] = Math.min(caps[i]!, floor);
    used += out[i]!;
    frac[i] = value - floor;
  }
  let residual = target - used;
  const order = entries.map((_, i) => i).sort((a, b) =>
    (frac[b]! - frac[a]!) || (coeffs[b]! - coeffs[a]!) || (a - b));
  let progress = true;
  while (residual > 0 && progress) {
    progress = false;
    for (const i of order) {
      if (residual <= 0) break;
      if (out[i]! < caps[i]!) {
        out[i]! += 1;
        residual -= 1;
        progress = true;
      }
    }
  }
  return out;
}

/**
 * 按真实基准面数与 densityHint 分配目标面数：
 * - 基准面素比已高于目标的部件/区域不增加；
 * - 先补足 upper/base 壳体最低 1.2 面/像素，再按 像素×复杂度×区域/曲率权重 做全局限额水位分配；
 * - 每个区域最终 <= localMax × regionPixels，刷毛区域另有份额上限（不挤占大头）；
 * - 预算受 hardMaxTriangles（默认 1.2M）保护；无法落入目标带或满足限制时 limited=true 并给出原因。
 */
export function planFaceBudget(input: {
  subjectPixels: number;
  parts: ReadonlyArray<FaceBudgetPartInput>;
  options?: FaceBudgetOptions;
}): FaceBudgetPlan {
  const opts = input.options ?? {};
  const targetRatio = opts.targetRatio ?? FACE_DENSITY_TARGET;
  const localMax = opts.localMax ?? FACE_DENSITY_LOCAL_MAX;
  const hardMaxTriangles = opts.hardMaxTriangles ?? FACE_DENSITY_HARD_MAX_TRIANGLES;
  const tolerance = opts.tolerance ?? FACE_DENSITY_TOLERANCE;
  const brushShare = opts.brushShare ?? 0.25;
  const shellMinRatio = opts.shellMinRatio ?? 1.2;
  const maxShellInstanceTriangles = opts.maxShellInstanceTriangles;

  if (!isInteger(input.subjectPixels) || input.subjectPixels < 1 || input.subjectPixels > FACE_DENSITY_MAX_SUBJECT_PIXELS) {
    throw new RangeError(`subjectPixels must be an integer in 1..${FACE_DENSITY_MAX_SUBJECT_PIXELS}`);
  }
  if (!Array.isArray(input.parts) || input.parts.length === 0) {
    throw new TypeError('parts must be a non-empty array');
  }
  if (!isFiniteNumber(targetRatio) || targetRatio <= 0) throw new RangeError('targetRatio must be > 0');
  if (!isFiniteNumber(localMax) || localMax <= 0) throw new RangeError('localMax must be > 0');
  if (!isFiniteNumber(hardMaxTriangles) || hardMaxTriangles < 0) throw new RangeError('hardMaxTriangles must be >= 0');
  if (!isFiniteNumber(tolerance) || tolerance < 0 || tolerance >= 1) throw new RangeError('tolerance must be in [0,1)');
  if (!isFiniteNumber(brushShare) || brushShare < 0 || brushShare > 1) throw new RangeError('brushShare must be in [0,1]');
  if (!isFiniteNumber(shellMinRatio) || shellMinRatio < 0) throw new RangeError('shellMinRatio must be >= 0');
  if (maxShellInstanceTriangles !== undefined
    && (!isInteger(maxShellInstanceTriangles) || maxShellInstanceTriangles < 1)) {
    throw new RangeError('maxShellInstanceTriangles must be a positive integer');
  }

  let sumPixels = 0;
  for (let i = 0; i < input.parts.length; i++) {
    const p = input.parts[i]!;
    if (!isPlainObject(p)) throw new TypeError(`part ${i} must be an object`);
    if (typeof p.region !== 'string' || !REGION_SET.has(p.region)) throw new TypeError(`part ${i}: unknown region`);
    if (!isFiniteNumber(p.pixels) || p.pixels < 0) throw new RangeError(`part ${i}: pixels must be >= 0`);
    if (p.pixels > input.subjectPixels) throw new RangeError(`part ${i}: pixels exceeds subjectPixels`);
    if (!isFiniteNumber(p.complexity) || p.complexity < 0 || p.complexity > 1) {
      throw new RangeError(`part ${i}: complexity must be in 0..1`);
    }
    if (!isInteger(p.instances) || p.instances < 1) throw new RangeError(`part ${i}: instances must be a positive integer`);
    if (!isInteger(p.baselineTriangles) || p.baselineTriangles < 0) {
      throw new RangeError(`part ${i}: baselineTriangles must be a non-negative integer`);
    }
    if (!['shell', 'brush', 'generic', 'fixed'].includes(p.kind)) {
      throw new TypeError(`part ${i}: unknown kind`);
    }
    if (p.curvature !== undefined && p.curvature !== 0 && p.curvature !== 1 && p.curvature !== 2) {
      throw new RangeError(`part ${i}: curvature must be 0, 1 or 2`);
    }
    if (p.weight !== undefined && (!isFiniteNumber(p.weight) || p.weight <= 0)) {
      throw new RangeError(`part ${i}: weight must be a finite number > 0`);
    }
    sumPixels += p.pixels;
  }
  if (sumPixels !== input.subjectPixels) {
    throw new RangeError(`sum pixels ${sumPixels} !== subjectPixels ${input.subjectPixels}`);
  }

  const subjectPixels = input.subjectPixels;
  const goalTriangles = targetRatio * subjectPixels;
  const toleratedMin = goalTriangles * (1 - tolerance);
  const toleratedMax = goalTriangles * (1 + tolerance);
  const budgetLimit = Math.min(goalTriangles, hardMaxTriangles);

  const n = input.parts.length;
  const regionPixels = emptyRegionPixels();
  const regionBaseline = emptyRegionPixels();
  const regionHasShellOrBrush: Record<FaceDensityRegion, boolean> = {
    upper: false, base: false, brush: false, wheel: false, other: false,
  };
  const baseEff = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    const p = input.parts[i]!;
    const eff = p.baselineTriangles * p.instances;
    baseEff[i] = eff;
    regionPixels[p.region] += p.pixels;
    regionBaseline[p.region] += eff;
    if (p.kind === 'shell' || p.kind === 'brush') {
      regionHasShellOrBrush[p.region] = true;
    }
  }
  const baselineTriangles = regionBaseline.upper + regionBaseline.base + regionBaseline.brush
    + regionBaseline.wheel + regionBaseline.other;

  const regionCap = emptyRegionPixels();
  const regionRoom = emptyRegionPixels();
  const regionLocked: Record<FaceDensityRegion, boolean> = {
    upper: false, base: false, brush: false, wheel: false, other: false,
  };
  for (const region of FACE_DENSITY_REGIONS) {
    const pixels = regionPixels[region];
    const base = regionBaseline[region];
    let cap = localMax * pixels;
    if (region === 'brush' && pixels > 0) {
      cap = Math.min(cap, Math.max(base, Math.floor(goalTriangles * brushShare)));
    }
    const localHardCap = localMax * pixels;
    if (pixels > 0 && regionHasShellOrBrush[region] && cap > localHardCap * 0.99) {
      // 实例/采样取整可能让实测面数略高于目标；仅对实际含壳体/刷毛的分区接近局部硬上限时预留 1% 余量。
      cap = localHardCap * 0.99;
    }
    regionCap[region] = Math.max(0, Math.floor(cap));
    if (pixels <= 0 || base >= targetRatio * pixels - 1e-9) {
      regionLocked[region] = true;
      regionRoom[region] = 0;
    } else {
      regionRoom[region] = Math.max(0, Math.floor(regionCap[region] - base));
    }
  }

  const locked = new Array<boolean>(n).fill(false);
  const partRoom = new Array<number>(n).fill(0);
  const coeff = new Array<number>(n).fill(0);
  const addEff = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    const p = input.parts[i]!;
    const eff = baseEff[i]!;
    const ratio = p.pixels > 0 ? eff / p.pixels : null;
    const partLocked = p.kind === 'fixed' || p.pixels <= 0
      || regionLocked[p.region]
      || (ratio !== null && ratio >= targetRatio - 1e-9)
      || eff >= localMax * p.pixels - 1e-9;
    locked[i] = partLocked;
    if (!partLocked) {
      const localRoom = Math.max(0, Math.floor(localMax * p.pixels - eff));
      const shellRoom = p.kind === 'shell' && maxShellInstanceTriangles !== undefined
        ? Math.max(0, Math.floor(maxShellInstanceTriangles - eff))
        : Infinity;
      partRoom[i] = Math.max(0, Math.min(localRoom, regionRoom[p.region], shellRoom));
    }
    const compFactor = Math.max(0.05, Math.min(1, p.complexity));
    const weight = p.weight ?? 1;
    coeff[i] = p.pixels * compFactor * weight * REGION_PRIORITY[p.region] * kindCurvatureFactor(p);
  }

  let budgetRemaining = Math.max(0, Math.floor(budgetLimit - baselineTriangles + 1e-9));

  const allocateGroup = (indices: number[], budget: number): number => {
    if (budget <= 0 || indices.length === 0) return 0;
    const byRegion = new Map<FaceDensityRegion, number[]>();
    for (const i of indices) {
      const region = input.parts[i]!.region;
      const list = byRegion.get(region) ?? [];
      list.push(i);
      byRegion.set(region, list);
    }
    const regionEntries: Array<{ region: FaceDensityRegion; coeff: number; cap: number }> = [];
    for (const [region, list] of byRegion) {
      const partCap = list.reduce((sum, i) => sum + partRoom[i]!, 0);
      const cap = Math.min(regionRoom[region], partCap);
      if (cap <= 0) continue;
      const regionCoeff = list.reduce((sum, i) => sum + coeff[i]!, 0);
      regionEntries.push({ region, coeff: regionCoeff, cap });
    }
    if (regionEntries.length === 0) return 0;
    const regionAlloc = waterFill(
      regionEntries.map((e) => ({ coeff: e.coeff, cap: e.cap })),
      budget,
    );
    let allocated = 0;
    for (let r = 0; r < regionEntries.length; r++) {
      const amount = regionAlloc[r]!;
      if (amount <= 0) continue;
      const region = regionEntries[r]!.region;
      const list = byRegion.get(region)!;
      const partAlloc = waterFill(
        list.map((i) => ({ coeff: coeff[i]!, cap: partRoom[i]! })),
        amount,
      );
      let regionUsed = 0;
      for (let k = 0; k < list.length; k++) {
        const i = list[k]!;
        const take = Math.min(partAlloc[k]!, partRoom[i]!);
        if (take <= 0) continue;
        addEff[i]! += take;
        partRoom[i]! -= take;
        regionUsed += take;
      }
      regionRoom[region] = Math.max(0, regionRoom[region] - regionUsed);
      allocated += regionUsed;
    }
    return allocated;
  };

  // 1) 优先保证 upper/base 壳体合计达到 shellMinRatio 面/像素（可能时）。
  let shellPixels = 0;
  let shellBase = 0;
  const shellEligible: number[] = [];
  for (let i = 0; i < n; i++) {
    const p = input.parts[i]!;
    if (p.kind !== 'shell') continue;
    shellPixels += p.pixels;
    shellBase += baseEff[i]!;
    if (!locked[i] && partRoom[i]! > 0) shellEligible.push(i);
  }
  const shellMinimumFaces = Math.ceil(shellMinRatio * shellPixels);
  const shellDeficit = Math.max(0, shellMinimumFaces - shellBase);
  if (shellDeficit > 0 && budgetRemaining > 0 && shellEligible.length > 0) {
    const wanted = Math.min(shellDeficit, budgetRemaining);
    const used = allocateGroup(shellEligible, wanted);
    budgetRemaining -= used;
  }

  // 2) 剩余预算按区域/部件加权水位分配。
  if (budgetRemaining > 0) {
    const candidates: number[] = [];
    for (let i = 0; i < n; i++) {
      if (!locked[i] && partRoom[i]! > 0 && regionRoom[input.parts[i]!.region] > 0) candidates.push(i);
    }
    const used = allocateGroup(candidates, budgetRemaining);
    budgetRemaining -= used;
  }

  const partPlans: FaceBudgetPartPlan[] = [];
  const targetRegionFaces = emptyRegionPixels();
  for (let i = 0; i < n; i++) {
    const p = input.parts[i]!;
    const inst = p.instances;
    const deltaInst = Math.floor((addEff[i]! + 1e-9) / inst);
    const deltaEff = deltaInst * inst;
    const targetEff = baseEff[i]! + deltaEff;
    targetRegionFaces[p.region] += targetEff;
    const capped = p.pixels > 0 && targetEff >= Math.floor(localMax * p.pixels) - 1e-9 && deltaEff > 0;
    const plan: FaceBudgetPartPlan = {
      index: p.index,
      ...(p.name !== undefined ? { name: p.name } : {}),
      region: p.region,
      pixels: p.pixels,
      complexity: p.complexity,
      instances: inst,
      kind: p.kind,
      baselineInstanceTriangles: p.baselineTriangles,
      targetInstanceTriangles: p.baselineTriangles + deltaInst,
      baselineTriangles: baseEff[i]!,
      targetTriangles: targetEff,
      locked: locked[i]!,
      capped,
    };
    partPlans.push(plan);
  }

  const regions: FaceBudgetRegionPlan[] = FACE_DENSITY_REGIONS.map((region) => ({
    region,
    pixels: regionPixels[region],
    baselineTriangles: regionBaseline[region],
    targetTriangles: targetRegionFaces[region],
    capTriangles: regionCap[region],
    ratio: regionPixels[region] > 0 ? targetRegionFaces[region] / regionPixels[region] : null,
  }));
  const targetTriangles = targetRegionFaces.upper + targetRegionFaces.base + targetRegionFaces.brush
    + targetRegionFaces.wheel + targetRegionFaces.other;

  const reasons: string[] = [];
  if (targetTriangles < toleratedMin - 1e-6) reasons.push('below-target-band');
  if (targetTriangles > toleratedMax + 1e-6) reasons.push('above-target-band');
  if (targetTriangles > hardMaxTriangles + 1e-6) reasons.push('hard-max-exceeded');
  for (const region of regions) {
    if (region.pixels > 0 && region.targetTriangles > localMax * region.pixels + 1e-6) {
      reasons.push(`region-${region.region}-over-local-max`);
    }
  }
  if (shellPixels > 0 && shellBase < shellMinimumFaces - 1e-6) {
    let shellFinal = 0;
    for (let i = 0; i < n; i++) {
      if (input.parts[i]!.kind === 'shell') shellFinal += baseEff[i]! + Math.floor((addEff[i]! + 1e-9) / input.parts[i]!.instances) * input.parts[i]!.instances;
    }
    if (shellFinal < shellMinimumFaces - 1e-6) reasons.push('shell-minimum-unmet');
  }

  return {
    parts: partPlans,
    subjectPixels,
    goalTriangles,
    baselineTriangles,
    targetTriangles,
    hardMaxTriangles,
    toleratedMin,
    toleratedMax,
    limited: reasons.length > 0,
    reasons,
    regions,
  };
}
