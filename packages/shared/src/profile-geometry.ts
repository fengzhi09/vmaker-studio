/**
 * lathe / extrude 轮廓与 size 的统一尺寸规划（纯函数，无 IO / 无 three 依赖）。
 * 服务端 GLB 构建（engines/threejs/scene-builder.ts）与前端预览（apps/web/model-renderer.js）必须共用本文件，
 * 保证两边生成的真实几何与旧预览完全一致。
 *
 * 约定：
 * - 常规显式非 1 的 size 保持旧行为：轮廓按包围盒居中并拉伸到 size。
 * - lathe：size 恰为 [1,1,1] 且轮廓不是旧版居中单位轮廓时，profile 视为真实米制坐标，保留半径与 Y 原点（如底面 y=0）。
 * - extrude：size 的 XY 为 [1,1] 且有 profile 时，XY 视为真实米制坐标原样保留，size[2] 为真实总厚度并在 Z 方向居中。
 */

export type ProfilePoint = [number, number];

export type ProfileBounds = {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  width: number;
  height: number;
};

export const DEFAULT_LATHE_PROFILE: ProfilePoint[] = [
  [0, -0.5],
  [0.42, -0.48],
  [0.48, -0.2],
  [0.44, 0.15],
  [0.5, 0.42],
  [0.35, 0.5],
  [0, 0.5],
];

export const DEFAULT_EXTRUDE_PROFILE: ProfilePoint[] = [
  [-0.5, -0.5],
  [0.5, -0.5],
  [0.5, 0.5],
  [-0.5, 0.5],
];

/** 过滤非法点；至少 3 个有限坐标点才视为有效轮廓。 */
export function cleanProfile(profile: unknown): ProfilePoint[] | undefined {
  if (!Array.isArray(profile)) return undefined;
  const points: ProfilePoint[] = [];
  for (const point of profile) {
    if (!Array.isArray(point) || point.length < 2) continue;
    const x = Number(point[0]);
    const y = Number(point[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    points.push([x, y]);
  }
  return points.length >= 3 ? points : undefined;
}

export function profileBounds(points: ProfilePoint[]): ProfileBounds {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  if (!Number.isFinite(minX)) {
    return { minX: 0, maxX: 0, minY: 0, maxY: 0, width: 0, height: 0 };
  }
  return { minX, maxX, minY, maxY, width: maxX - minX, height: maxY - minY };
}

function nearlyOne(value: unknown): boolean {
  const n = Number(value);
  return Number.isFinite(n) && Math.abs(n - 1) <= 1e-6;
}

export function isUnitSize3(size: unknown): boolean {
  return Array.isArray(size) && size.length === 3 && size.every(nearlyOne);
}

export function isUnitSizeXY(size: unknown): boolean {
  return Array.isArray(size) && size.length === 3 && nearlyOne(size[0]) && nearlyOne(size[1]);
}

/**
 * 旧版 AI 常用 [-0.5, 0.5] 居中单位轮廓配 size [1,1,1] 再走归一化。
 * 仅当轮廓在 Y 方向占据约 1 个居中单位、半径不超过 0.6 时才判为旧单位轮廓，避免误伤真实小尺寸（如台灯灯罩 r=.132 h=.08）。
 */
export function isLegacyUnitLatheProfile(points: ProfilePoint[]): boolean {
  const bounds = profileBounds(points);
  const maxRadius = Math.max(Math.abs(bounds.minX), Math.abs(bounds.maxX));
  return bounds.height >= 0.85
    && bounds.height <= 1.15
    && bounds.minY <= -0.25
    && bounds.maxY >= 0.25
    && maxRadius >= 0.4
    && maxRadius <= 0.6;
}

/** lathe profile 是否按真实米制坐标直接构建（保留半径与 Y 原点，不做居中/拉伸）。 */
export function latheProfileUsesMeters(profile: unknown, size?: unknown): boolean {
  const points = cleanProfile(profile);
  if (!points) return false;
  const resolvedSize = size ?? [1, 1, 1];
  if (!isUnitSize3(resolvedSize)) return false;
  return !isLegacyUnitLatheProfile(points);
}

export type LatheGeometryPlan = {
  points: ProfilePoint[];
  /** true: 轮廓已是米制，保留半径与 Y 原点；false: 按 size 包围盒居中并缩放（旧行为） */
  metric: boolean;
};

export function latheGeometryPlan(profile: unknown, size?: unknown): LatheGeometryPlan {
  const explicit = cleanProfile(profile);
  if (!explicit) return { points: DEFAULT_LATHE_PROFILE, metric: false };
  return {
    points: explicit,
    metric: latheProfileUsesMeters(explicit, size ?? [1, 1, 1]),
  };
}

export type ExtrudeGeometryPlan = {
  points: ProfilePoint[];
  /** true: XY 使用 profile 原始米制坐标，不再居中/缩放 */
  metricXY: boolean;
  /** true: 旧路径，几何按 size 包围盒居中缩放 */
  normalize: boolean;
  /** ExtrudeGeometry 的 depth 参数（不含两端倒角，总厚度 = depth + 2 * bevelThickness） */
  depth: number;
  bevelSize: number;
  bevelThickness: number;
  bevelEnabled: boolean;
  /** 挤出后 Z 平移量（米制路径用 -depth/2 让总厚度中心落在 z=0） */
  translateZ: number;
};

/**
 * extrude 尺寸规划。
 * - size XY=[1,1] 且有 profile：保留 XY 真实坐标与原点锚点（如底边 y=0），总厚度精确等于 size[2] 并在 z=0 居中。
 * - 其余（显式非 1 的 size 或默认方形）：保持旧的归一化缩放居中行为。
 * - 倒角始终受轮廓尺寸限制，米制路径还受厚度限制，避免默认 0.04 倒角压没 0.012 厚薄铭牌。
 */
export function extrudeGeometryPlan(profile: unknown, size?: unknown, bevel?: number): ExtrudeGeometryPlan {
  const resolvedSize = Array.isArray(size) && size.length === 3 ? size : [1, 1, 1];
  const sz = Math.max(0.008, Number(resolvedSize[2]) || 1);
  const explicit = cleanProfile(profile);
  const points = explicit ?? DEFAULT_EXTRUDE_PROFILE;
  const metricXY = explicit !== undefined && isUnitSizeXY(resolvedSize);
  const bounds = profileBounds(points);
  const minDim = Math.max(1e-4, Math.min(bounds.width, bounds.height));
  const requested = Number.isFinite(Number(bevel)) ? Math.max(0, Number(bevel)) : 0.04;

  if (metricXY) {
    const amount = Math.min(requested, minDim * 0.1, sz * 0.25);
    const enabled = amount > 0.001;
    const thickness = enabled ? amount : 0;
    const depth = Math.max(1e-4, sz - 2 * thickness);
    return {
      points,
      metricXY: true,
      normalize: false,
      depth,
      bevelSize: thickness,
      bevelThickness: thickness,
      bevelEnabled: enabled,
      translateZ: -depth / 2,
    };
  }

  // 显式非 1 的 size 与旧默认方形保持原有倒角与归一化规则，避免改变既有工程预览和 GLB。
  const legacyAmount = Math.max(0, Math.min(0.25, requested));
  const enabled = legacyAmount > 0.001;
  const thickness = enabled ? legacyAmount : 0;
  return {
    points,
    metricXY: false,
    normalize: true,
    depth: 1,
    bevelSize: thickness,
    bevelThickness: thickness,
    bevelEnabled: enabled,
    translateZ: 0,
  };
}
