import type { DetailLevel, MasterProfile } from '../../packages/shared/src/detail';

/** 纯函数几何细分与验收工具（无 three / DOM / IO 依赖），供 scene-builder 与单元测试共用。 */

export const DEG_TO_RAD = Math.PI / 180;
export const DEFAULT_MAX_SEGMENTS = 256;
export const DEFAULT_CURVE_DENSE_SUBDIVISIONS = 24;
const REL_EPS = 1e-9;

const r12 = (value: number): number => (Number.isFinite(value) ? Number(value.toPrecision(12)) : 0);
const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

/** 内接正多边形的最大弦高（弓高）：R * (1 - cos(step/2))，用 2R·sin²(step/4) 避免小角相消。 */
export function chordSagitta(radiusM: number, stepRad: number): number {
  if (!(radiusM > 0) || !(stepRad > 0)) return 0;
  const s = Math.sin(stepRad / 4);
  return 2 * radiusM * s * s;
}

export type MasterAuditCheck = {
  kind: 'arc' | 'curve' | 'corner' | 'bevel' | 'planar';
  segments: number;
  radiusM?: number;
  sweepDeg?: number;
  chordErrorM: number;
  turnAngleDeg: number;
  toleranceFraction: number;
  effectiveChordLimitM: number;
  pass: boolean;
  capped: boolean;
  method: string;
};

export type PartMasterAudit = {
  schema: 'vmaker.masterAudit.part.v1';
  targetLevel: DetailLevel;
  target: MasterProfile & { chordLimitM: number };
  shape: string;
  design: { diagonalM: number; basis: string };
  checks: Record<string, MasterAuditCheck>;
  actual: {
    maxDirectionalChordErrorM: number;
    maxSurfaceErrorM: number;
    maxTurnAngleDeg: number;
    chordPass: boolean;
    anglePass: boolean;
    pass: boolean;
  };
  verdict: 'pass' | 'not_met';
  failures: string[];
  unverified: Array<{ item: string; reason: string }>;
  evidence: string[];
};

export type SceneAuditPart = {
  name: string;
  shape: string;
  diagonalM: number;
  chordLimitM: number;
  verdict: 'pass' | 'not_met';
  maxSurfaceErrorM: number;
  maxTurnAngleDeg: number;
  failures: string[];
  instances: number;
  triangles: number;
  vertices: number;
};

export type SceneMasterAudit = {
  schema: 'vmaker.masterAudit.scene.v1';
  targetLevel: DetailLevel;
  target: MasterProfile;
  geometryVerdict: 'pass' | 'not_met';
  designVerdict: 'unverified';
  summary: {
    parts: number;
    instances: number;
    geometryPassed: number;
    geometryNotMet: number;
    triangles: number;
    vertices: number;
    uniqueVertices: number;
    worstChordUtilization: number;
    maxSurfaceErrorM: number;
    maxTurnAngleDeg: number;
  };
  parts: SceneAuditPart[];
  failures: string[];
  unverified: Array<{ item: string; reason: string }>;
  evidence: string[];
};

export type ArcTessellationOptions = {
  radiusM: number;
  sweepRad: number;
  diagonalM: number;
  profile: MasterProfile;
  /** 允许的弦高份额：单曲率 1；双向网格曲面每方向 0.5，使两方向弦高和（面内对角线误差上界）不超总弦高上限。 */
  toleranceFraction?: number;
  minSegments?: number;
  maxSegments?: number;
};

/**
 * 按解析圆弧/椭圆保守半径求满足弦高与转角的最小整数分段。
 * 椭圆经缩放时以最大半轴为保守半径（同参数步长下最大弓高出现在最大半轴端点）。
 */
export function tessellateArc(opts: ArcTessellationOptions): MasterAuditCheck {
  const toleranceFraction = opts.toleranceFraction ?? 1;
  const sweep = Math.abs(opts.sweepRad);
  const radiusM = Math.max(0, opts.radiusM);
  const diagonalM = Math.max(1e-12, opts.diagonalM);
  const fullLimit = diagonalM / opts.profile.chordRatio;
  const effectiveLimit = fullLimit * toleranceFraction;
  const angleLimitDeg = opts.profile.angleDeg;
  const defaultMin = Math.abs(sweep - Math.PI * 2) < 1e-6 ? 3 : 1;
  const minSegments = Math.max(1, Math.floor(opts.minSegments ?? defaultMin));
  const maxSegments = Math.max(minSegments, Math.floor(opts.maxSegments ?? DEFAULT_MAX_SEGMENTS));

  const passFor = (n: number): { chord: number; turn: number; pass: boolean } => {
    const step = sweep / n;
    const chord = chordSagitta(radiusM, step);
    const turn = step / DEG_TO_RAD;
    return {
      chord,
      turn,
      pass: chord <= effectiveLimit * (1 + REL_EPS) && turn <= angleLimitDeg * (1 + REL_EPS),
    };
  };

  let needed = minSegments;
  if (sweep > 0) {
    const angleNeed = Math.ceil(sweep / (angleLimitDeg * DEG_TO_RAD) - 1e-12);
    let chordNeed = 1;
    if (radiusM > 0) {
      const ratio = effectiveLimit / radiusM;
      if (!(ratio > 0)) chordNeed = maxSegments + 1;
      else {
        const maxStep = ratio >= 1 ? Math.PI : 2 * Math.acos(1 - ratio);
        chordNeed = maxStep > 0 ? Math.ceil(sweep / maxStep - 1e-12) : maxSegments + 1;
      }
    }
    needed = Math.max(minSegments, angleNeed, chordNeed);
  }
  let segments = Math.min(maxSegments, Math.max(minSegments, needed));
  while (segments < maxSegments && !passFor(segments).pass) segments++;
  while (segments > minSegments && passFor(segments - 1).pass) segments--;
  const evaluated = passFor(segments);
  const capped = needed > maxSegments && !evaluated.pass;
  return {
    kind: 'arc',
    segments,
    radiusM: r12(radiusM),
    sweepDeg: r12(sweep / DEG_TO_RAD),
    chordErrorM: r12(evaluated.chord),
    turnAngleDeg: r12(evaluated.turn),
    toleranceFraction,
    effectiveChordLimitM: r12(effectiveLimit),
    pass: evaluated.pass,
    capped,
    method: 'analytic-arc-min-segments',
  };
}

/**
 * three RoundedBoxGeometry 的圆角按角点网格非均匀采样：segments=s 时一条 90° 圆角弧上的
 * 最大相邻法线转角为 atan(1/s)（s=1→45°，s=2→26.565°，s=3→18.435°...）。
 * 圆角角点为双向曲面，因此每方向按 tol/2 分配。
 */
export function roundedBoxCornerTessellation(opts: {
  radiusM: number;
  diagonalM: number;
  profile: MasterProfile;
  maxSegments?: number;
}): MasterAuditCheck {
  const radiusM = Math.max(0, opts.radiusM);
  const diagonalM = Math.max(1e-12, opts.diagonalM);
  const fullLimit = diagonalM / opts.profile.chordRatio;
  const effectiveLimit = fullLimit * 0.5;
  const angleLimitDeg = opts.profile.angleDeg;
  const maxSegments = Math.max(1, Math.floor(opts.maxSegments ?? DEFAULT_MAX_SEGMENTS));
  const evaluate = (s: number) => {
    const step = Math.atan(1 / s);
    const sag = chordSagitta(radiusM, step);
    const turn = step / DEG_TO_RAD;
    return {
      sag,
      turn,
      pass: sag <= effectiveLimit * (1 + REL_EPS) && turn <= angleLimitDeg * (1 + REL_EPS),
    };
  };
  let s = 1;
  while (s < maxSegments && !evaluate(s).pass) s++;
  const evaluated = evaluate(s);
  return {
    kind: 'corner',
    segments: s,
    radiusM: r12(radiusM),
    sweepDeg: 90,
    chordErrorM: r12(evaluated.sag),
    turnAngleDeg: r12(evaluated.turn),
    toleranceFraction: 0.5,
    effectiveChordLimitM: r12(effectiveLimit),
    pass: evaluated.pass,
    capped: !evaluated.pass,
    method: 'rounded-box-grid-max-step-atan(1/s)',
  };
}

type PointLike = ArrayLike<number>;

function sub(a: PointLike, b: PointLike): number[] {
  return [a[0]! - b[0]!, (a[1] ?? 0) - (b[1] ?? 0), (a[2] ?? 0) - (b[2] ?? 0)];
}
function len(v: number[]): number {
  return Math.hypot(v[0]!, v[1]!, v[2]!);
}
function dot(a: number[], b: number[]): number {
  return a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
}
function crossLen(a: number[], b: number[]): number {
  const cx = a[1]! * b[2]! - a[2]! * b[1]!;
  const cy = a[2]! * b[0]! - a[0]! * b[2]!;
  const cz = a[0]! * b[1]! - a[1]! * b[0]!;
  return Math.hypot(cx, cy, cz);
}
function turnAngleRadians(a: number[], b: number[]): number {
  const la = len(a);
  const lb = len(b);
  if (la < 1e-15 || lb < 1e-15) return 0;
  return Math.atan2(crossLen(a, b), dot(a, b));
}
function distPointSegment(p: PointLike, a: PointLike, b: PointLike): number {
  const ab = sub(b, a);
  const ap = sub(p, a);
  const abLen2 = dot(ab, ab);
  if (abLen2 <= 1e-30) return len(ap);
  const t = Math.min(1, Math.max(0, dot(ap, ab) / abLen2));
  const proj = [a[0]! + ab[0]! * t, (a[1] ?? 0) + ab[1]! * t, (a[2] ?? 0) + ab[2]! * t];
  const d = [p[0]! - proj[0]!, (p[1] ?? 0) - proj[1]!, (p[2] ?? 0) - proj[2]!];
  return len(d);
}

function normalizeSeedParams(seeds: number[]): number[] {
  const sorted = Array.from(seeds, Number).filter(Number.isFinite).map(clamp01).sort((a, b) => a - b);
  const out: number[] = [];
  for (const value of sorted) {
    if (out.length === 0 || value - out[out.length - 1]! > REL_EPS) out.push(value);
  }
  if (out.length === 0 || out[0]! > REL_EPS) out.unshift(0);
  else out[0] = 0;
  if (out[out.length - 1]! < 1 - REL_EPS) out.push(1);
  else out[out.length - 1] = 1;
  if (out.length < 2) return [0, 1];
  return out;
}

type CurveMeasure = {
  chordErrorM: number;
  turnAngleDeg: number;
  worstSpan: number;
  worstVertex: number;
};

function measureParamPolyline(
  params: number[],
  points: PointLike[],
  evalPoint: (t: number) => PointLike,
  denseSubdivisions: number,
): CurveMeasure {
  let maxChord = 0;
  let maxTurn = 0;
  let worstSpan = -1;
  let worstVertex = -1;
  for (let i = 1; i < points.length - 1; i++) {
    const angle = turnAngleRadians(sub(points[i]!, points[i - 1]!), sub(points[i + 1]!, points[i]!));
    const deg = angle / DEG_TO_RAD;
    if (deg > maxTurn) {
      maxTurn = deg;
      worstVertex = i;
    }
  }
  for (let k = 0; k < params.length - 1; k++) {
    const t0 = params[k]!;
    const t1 = params[k + 1]!;
    const a = points[k]!;
    const b = points[k + 1]!;
    for (let j = 1; j < denseSubdivisions; j++) {
      const t = t0 + ((t1 - t0) * j) / denseSubdivisions;
      const q = evalPoint(t);
      const dev = distPointSegment(q, a, b);
      if (dev > maxChord) {
        maxChord = dev;
        worstSpan = k;
      }
    }
  }
  return { chordErrorM: maxChord, turnAngleDeg: maxTurn, worstSpan, worstVertex };
}

export type CurveTessellationResult = {
  params: number[];
  check: MasterAuditCheck;
};

/**
 * 沿一条参数曲线（如 lathe 车削轮廓样条）自适应插入采样点，实测折线相对设计曲线的最大弦高与相邻段转角。
 * seedParams 必须包含所有原始控制点参数，保证设计控制点原样进入网格。
 */
export function adaptiveCurveByParams(opts: {
  evalPoint: (t: number) => PointLike;
  seedParams: number[];
  diagonalM: number;
  profile: MasterProfile;
  toleranceFraction?: number;
  maxSegments?: number;
  denseSubdivisions?: number;
}): CurveTessellationResult {
  const toleranceFraction = opts.toleranceFraction ?? 1;
  const diagonalM = Math.max(1e-12, opts.diagonalM);
  const fullLimit = diagonalM / opts.profile.chordRatio;
  const effectiveLimit = fullLimit * toleranceFraction;
  const angleLimitDeg = opts.profile.angleDeg;
  const maxSegments = Math.max(1, Math.floor(opts.maxSegments ?? DEFAULT_MAX_SEGMENTS));
  const maxPoints = maxSegments + 1;
  const denseSubdivisions = Math.max(4, Math.floor(opts.denseSubdivisions ?? DEFAULT_CURVE_DENSE_SUBDIVISIONS));
  let params = normalizeSeedParams(opts.seedParams);
  const evaluate = (ts: number[]): { points: PointLike[]; measure: CurveMeasure } => {
    const points = ts.map((t) => opts.evalPoint(t));
    return { points, measure: measureParamPolyline(ts, points, opts.evalPoint, denseSubdivisions) };
  };
  let { points, measure } = evaluate(params);
  let capped = false;
  const passes = (m: CurveMeasure): boolean =>
    m.chordErrorM <= effectiveLimit * (1 + REL_EPS) && m.turnAngleDeg <= angleLimitDeg * (1 + REL_EPS);
  let guard = 0;
  while (!passes(measure) && guard++ < maxSegments * 2) {
    if (params.length >= maxPoints) {
      capped = true;
      break;
    }
    const toInsert: number[] = [];
    if (measure.chordErrorM > effectiveLimit * (1 + REL_EPS) && measure.worstSpan >= 0) {
      toInsert.push((params[measure.worstSpan]! + params[measure.worstSpan + 1]!) / 2);
    }
    if (measure.turnAngleDeg > angleLimitDeg * (1 + REL_EPS) && measure.worstVertex >= 1) {
      for (const span of [measure.worstVertex - 1, measure.worstVertex]) {
        if (span >= 0 && span < params.length - 1) {
          toInsert.push((params[span]! + params[span + 1]!) / 2);
        }
      }
    }
    let inserted = false;
    for (const t of toInsert) {
      if (params.length >= maxPoints) break;
      if (!(t > REL_EPS && t < 1 - REL_EPS)) continue;
      if (params.some((existing) => Math.abs(existing - t) <= REL_EPS)) continue;
      let idx = 0;
      while (idx < params.length && params[idx]! < t) idx++;
      params.splice(idx, 0, t);
      inserted = true;
    }
    if (!inserted) break;
    const next = evaluate(params);
    points = next.points;
    measure = next.measure;
  }
  const pass =
    measure.chordErrorM <= effectiveLimit * (1 + REL_EPS) && measure.turnAngleDeg <= angleLimitDeg * (1 + REL_EPS);
  if (!pass && params.length >= maxPoints) capped = true;
  const check: MasterAuditCheck = {
    kind: 'curve',
    segments: params.length - 1,
    chordErrorM: r12(measure.chordErrorM),
    turnAngleDeg: r12(measure.turnAngleDeg),
    toleranceFraction,
    effectiveChordLimitM: r12(effectiveLimit),
    pass,
    capped,
    method: 'adaptive-curve-vs-design-dense-samples',
  };
  return { params, check };
}

function measureUniformCurve(
  segments: number,
  evalAt: (u: number) => PointLike,
  denseSamples: number,
): CurveMeasure {
  const pts: PointLike[] = [];
  for (let i = 0; i <= segments; i++) pts.push(evalAt(i / segments));
  let maxChord = 0;
  let maxTurn = 0;
  let worstVertex = -1;
  for (let i = 1; i < pts.length - 1; i++) {
    const deg = turnAngleRadians(sub(pts[i]!, pts[i - 1]!), sub(pts[i + 1]!, pts[i]!)) / DEG_TO_RAD;
    if (deg > maxTurn) {
      maxTurn = deg;
      worstVertex = i;
    }
  }
  for (let j = 0; j <= denseSamples; j++) {
    const u = j / denseSamples;
    const k = Math.min(segments - 1, Math.max(0, Math.floor(u * segments - 1e-12)));
    const q = evalAt(u);
    const dev = distPointSegment(q, pts[k]!, pts[k + 1]!);
    if (dev > maxChord) maxChord = dev;
  }
  return { chordErrorM: maxChord, turnAngleDeg: maxTurn, worstSpan: -1, worstVertex };
}

/**
 * 均匀弧长曲线采样（TubeGeometry 的 tubularSegments 只能取均匀弧长整数）。
 * 在 [minSegments, maxSegments] 中找满足弦高与转角的较小整数，并以密集设计采样复核实际误差。
 */
export function uniformCurveTessellation(opts: {
  evalAt: (u: number) => PointLike;
  diagonalM: number;
  profile: MasterProfile;
  toleranceFraction?: number;
  minSegments?: number;
  maxSegments?: number;
  denseSamples?: number;
}): { segments: number; check: MasterAuditCheck } {
  const toleranceFraction = opts.toleranceFraction ?? 1;
  const diagonalM = Math.max(1e-12, opts.diagonalM);
  const fullLimit = diagonalM / opts.profile.chordRatio;
  const effectiveLimit = fullLimit * toleranceFraction;
  const angleLimitDeg = opts.profile.angleDeg;
  const minSegments = Math.max(1, Math.floor(opts.minSegments ?? 2));
  const maxSegments = Math.max(minSegments, Math.floor(opts.maxSegments ?? DEFAULT_MAX_SEGMENTS));
  const denseSamples = Math.max(64, Math.floor(opts.denseSamples ?? 512));
  const passes = (n: number): CurveMeasure => measureUniformCurve(n, opts.evalAt, denseSamples);
  const ok = (m: CurveMeasure): boolean =>
    m.chordErrorM <= effectiveLimit * (1 + REL_EPS) && m.turnAngleDeg <= angleLimitDeg * (1 + REL_EPS);
  let segments: number;
  if (ok(passes(minSegments))) {
    segments = minSegments;
  } else if (!ok(passes(maxSegments))) {
    segments = maxSegments;
  } else {
    let lo = minSegments;
    let hi = maxSegments;
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (ok(passes(mid))) hi = mid;
      else lo = mid;
    }
    segments = hi;
    while (segments > minSegments && ok(passes(segments - 1))) segments--;
  }
  const measured = passes(segments);
  const pass = ok(measured);
  const capped = !pass && segments >= maxSegments;
  return {
    segments,
    check: {
      kind: 'curve',
      segments,
      chordErrorM: r12(measured.chordErrorM),
      turnAngleDeg: r12(measured.turnAngleDeg),
      toleranceFraction,
      effectiveChordLimitM: r12(effectiveLimit),
      pass,
      capped,
      method: 'uniform-arc-length-curve-vs-design-dense-samples',
    },
  };
}

export function defaultPartUnverified(profile: MasterProfile): Array<{ item: string; reason: string }> {
  return [
    {
      item: 'design-silhouette-proportions-materials',
      reason: '缺少参考设计图/设计基准；未核验设计比例、轮廓、部件齐全与材质分区（需上层按参考图验收）',
    },
    {
      item: 'cim-scene-relief-features',
      reason: `未核验场景/建筑显式凹凸特征清单（本档 CIM 特征边长门槛 ≥ ${profile.sceneFeatureMm} mm）；本函数只验已给参数曲面的离散误差`,
    },
    {
      item: 'assembly-motion-interior',
      reason: '装配间隙、运动干涉、材质/UV、透明件后结构与遮挡内部几何不在本几何函数核验范围',
    },
  ];
}

export function createPartAudit(opts: {
  targetLevel: DetailLevel;
  profile: MasterProfile;
  shape: string;
  diagonalM: number;
  designBasis: string;
  checks: Record<string, MasterAuditCheck>;
  /** 实际表面误差上界（单曲率=最大弦高；双向网格=两方向弦高之和，覆盖三角化面内对角误差）。 */
  surfaceErrorBoundM: number;
  evidence?: string[];
  extraUnverified?: Array<{ item: string; reason: string }>;
  extraFailures?: string[];
}): PartMasterAudit {
  const diagonalM = Math.max(1e-12, opts.diagonalM);
  const chordLimitM = diagonalM / opts.profile.chordRatio;
  const checks = opts.checks;
  const checkEntries = Object.entries(checks);
  const maxDirectional = checkEntries.reduce((max, [, c]) => Math.max(max, c.chordErrorM), 0);
  const maxTurn = checkEntries.reduce((max, [, c]) => Math.max(max, c.turnAngleDeg), 0);
  const failures: string[] = [...(opts.extraFailures ?? [])];
  for (const [name, c] of checkEntries) {
    if (c.pass) continue;
    const reasons: string[] = [];
    if (c.chordErrorM > c.effectiveChordLimitM * (1 + REL_EPS)) {
      reasons.push(`弦高 ${c.chordErrorM}m > 有效上限 ${c.effectiveChordLimitM}m`);
    }
    if (c.turnAngleDeg > opts.profile.angleDeg * (1 + REL_EPS)) {
      reasons.push(`转角 ${c.turnAngleDeg}° > 上限 ${opts.profile.angleDeg}°`);
    }
    if (c.capped) reasons.push(`达到分段上限 ${c.segments}`);
    failures.push(`${name}: ${reasons.join('；') || '未通过（k=' + c.kind + '）'}`);
  }
  const maxSurfaceErrorM = r12(opts.surfaceErrorBoundM);
  const maxTurnAngleDeg = r12(maxTurn);
  const chordPass = opts.surfaceErrorBoundM <= chordLimitM * (1 + REL_EPS)
    && checkEntries.every(([, c]) => c.chordErrorM <= c.effectiveChordLimitM * (1 + REL_EPS));
  const anglePass = maxTurn <= opts.profile.angleDeg * (1 + REL_EPS);
  if (!chordPass) {
    failures.push(`表面误差上界 ${maxSurfaceErrorM}m 或单方向弦高超过弦高上限 ${r12(chordLimitM)}m`);
  }
  if (!anglePass) {
    failures.push(`最大转角 ${r12(maxTurn)}° 超过上限 ${opts.profile.angleDeg}°`);
  }
  const unverified = [...defaultPartUnverified(opts.profile), ...(opts.extraUnverified ?? [])];
  const evidence = [
    `designBasis=${opts.designBasis}; D=${r12(diagonalM)}m; chordLimit=D/${opts.profile.chordRatio}=${r12(chordLimitM)}m; angleLimit=${opts.profile.angleDeg}°`,
    ...checkEntries.map(([name, c]) =>
      `${name}: ${c.method}; segments=${c.segments}; chordError=${c.chordErrorM}m (effLimit=${c.effectiveChordLimitM}m, frac=${c.toleranceFraction}); turn=${c.turnAngleDeg}°; pass=${c.pass}${c.capped ? '; capped' : ''}`,
    ),
    ...(opts.evidence ?? []),
  ];
  const verdict: 'pass' | 'not_met' = failures.length === 0 ? 'pass' : 'not_met';
  return {
    schema: 'vmaker.masterAudit.part.v1',
    targetLevel: opts.targetLevel,
    target: { ...opts.profile, chordLimitM: r12(chordLimitM) },
    shape: opts.shape,
    design: { diagonalM: r12(diagonalM), basis: opts.designBasis },
    checks,
    actual: {
      maxDirectionalChordErrorM: r12(maxDirectional),
      maxSurfaceErrorM,
      maxTurnAngleDeg,
      chordPass,
      anglePass,
      pass: verdict === 'pass',
    },
    verdict,
    failures,
    unverified,
    evidence,
  };
}

export function createSceneAudit(opts: {
  targetLevel: DetailLevel;
  profile: MasterProfile;
  parts: SceneAuditPart[];
  /** 场景级附加未达标原因（如 GLB 几何总预算按需降级说明），会纳入 failures 并使总体 not_met。 */
  extraFailures?: string[];
  /** 场景级补充证据。 */
  extraEvidence?: string[];
}): SceneMasterAudit {
  const parts = opts.parts;
  const failures: string[] = [...(opts.extraFailures ?? [])];
  let geometryPassed = 0;
  let geometryNotMet = 0;
  let instances = 0;
  let triangles = 0;
  let vertices = 0;
  let uniqueVertices = 0;
  let worstUtil = 0;
  let maxSurface = 0;
  let maxTurn = 0;
  for (const part of parts) {
    instances += part.instances;
    triangles += part.triangles;
    vertices += part.vertices;
    uniqueVertices += part.instances > 0 ? Math.round(part.vertices / part.instances) : part.vertices;
    const limit = Math.max(1e-15, part.diagonalM / opts.profile.chordRatio);
    worstUtil = Math.max(worstUtil, part.maxSurfaceErrorM / limit);
    maxSurface = Math.max(maxSurface, part.maxSurfaceErrorM);
    maxTurn = Math.max(maxTurn, part.maxTurnAngleDeg);
    if (part.verdict === 'pass') geometryPassed++;
    else {
      geometryNotMet++;
      for (const f of part.failures) failures.push(`${part.name}: ${f}`);
    }
  }
  const geometryVerdict: 'pass' | 'not_met' = geometryNotMet === 0 && failures.length === 0 ? 'pass' : 'not_met';
  return {
    schema: 'vmaker.masterAudit.scene.v1',
    targetLevel: opts.targetLevel,
    target: { ...opts.profile },
    geometryVerdict,
    designVerdict: 'unverified',
    summary: {
      parts: parts.length,
      instances,
      geometryPassed,
      geometryNotMet,
      triangles,
      vertices,
      uniqueVertices,
      worstChordUtilization: r12(worstUtil),
      maxSurfaceErrorM: r12(maxSurface),
      maxTurnAngleDeg: r12(maxTurn),
    },
    parts,
    failures,
    unverified: [
      {
        item: 'design-silhouette-proportions-materials',
        reason: '缺少参考设计图/设计基准；几何通过只证明参数曲面离散误差，不证明比例、轮廓、部件齐全、材质分区与参考图一致或形成可用成片',
      },
      {
        item: `cim-scene-relief-features-ge-${opts.profile.sceneFeatureMm}mm`,
        reason: `未提供场景/建筑凹凸特征清单，无法核验 ≥${opts.profile.sceneFeatureMm} mm 的显式立体特征是否齐全`,
      },
      {
        item: 'character-source-topology-vertices',
        reason: `写实人物头部/身体/服装各自源拓扑顶点分档（minVertices=${opts.profile.minVertices}）由人物/绑定引擎独立验收，不能计入本场景/道具 GLB`,
      },
      {
        item: 'assembly-motion-visual-promises',
        reason: '装配间隙、运动干涉、遮挡内部结构与画面承诺部件/动作清单需上层导演与视觉审查验收',
      },
    ],
    evidence: [
      `target=${opts.targetLevel}; parts=${parts.length}; geometryPassed=${geometryPassed}; geometryNotMet=${geometryNotMet}; triangles=${triangles}; vertices=${vertices}; uniqueVertices=${uniqueVertices}; worstChordUtilization=${r12(worstUtil)}; maxTurn=${r12(maxTurn)}°`,
      '每部件目标/实际/证据见节点 extras.masterAudit 与几何 primitive extras.masterAudit；双向网格每方向按 tol/2 求段数并以两方向弦高之和作为表面误差上界',
      ...(opts.extraEvidence ?? []),
    ],
  };
}
