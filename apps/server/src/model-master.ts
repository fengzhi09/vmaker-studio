import {
  MASTER_PROFILES,
  detailLevels,
  type DetailLevel,
  type MasterProfile,
  type ModelPart,
  type ModelSpec,
} from '@vmaker/shared';

export type { MasterProfile };
export type MasterSubject = 'scene' | 'prop' | 'person';

/** 直接读取 packages/shared/src/detail.ts 导出的 ADR-006 MASTER_PROFILES 契约。 */
export function masterProfileFor(level: DetailLevel): MasterProfile {
  return MASTER_PROFILES[level];
}

export function masterProfiles(): Record<DetailLevel, MasterProfile> {
  const out = {} as Record<DetailLevel, MasterProfile>;
  for (const level of detailLevels) out[level] = masterProfileFor(level);
  return out;
}

/** ADR-006 圆柱离散化算例：n 同时满足弦高 R×(1-cos(π/n)) ≤ D/ratio 与 360°/n ≤ angleDeg。 */
export function minCylinderSegments(level: DetailLevel, diagonalM: number, radiusM: number): number {
  if (!(diagonalM > 0) || !(radiusM > 0)) return 0;
  const profile = masterProfileFor(level);
  const sagittaRatio = diagonalM / profile.chordRatio / radiusM;
  const angleSegments = Math.ceil(360 / profile.angleDeg);
  if (sagittaRatio >= 1) return Math.max(angleSegments, 360);
  const chordSegments = Math.ceil(Math.PI / Math.acos(1 - sagittaRatio));
  return Math.max(3, chordSegments, angleSegments);
}

export type MasterDetailMetrics = MasterProfile & {
  budget: { min: number; max: number };
  vertexRange: { min: number; maxExclusive?: number };
  wheelSegments: number;
};

export function masterDetailMetrics(level: DetailLevel): MasterDetailMetrics {
  const profile = masterProfileFor(level);
  const budget = MASTER_PART_BUDGET[level];
  const order = detailLevels.indexOf(level);
  const next = order >= 0 && order < detailLevels.length - 1 ? masterProfileFor(detailLevels[order + 1]!) : undefined;
  return {
    ...profile,
    budget,
    vertexRange: { min: profile.minVertices, ...(next ? { maxExclusive: next.minVertices } : {}) },
    wheelSegments: minCylinderSegments(level, Math.hypot(0.2, 0.2, 0.05), 0.1),
  };
}

export function vertexTierText(level: DetailLevel): string {
  const { vertexRange } = masterDetailMetrics(level);
  const fmt = (n: number) => (n >= 10000 && n % 10000 === 0 ? `${n / 10000} 万` : String(n));
  if (level === 'low') return `少于 ${fmt(vertexRange.maxExclusive ?? 10000)}`;
  if (vertexRange.maxExclusive === undefined) return `${fmt(vertexRange.min)} 及以上`;
  return `${fmt(vertexRange.min)} 至不足 ${fmt(vertexRange.maxExclusive)}`;
}

/** 各档母版部件预算（重复小件需合并，复杂主体优先 36–58 组有意义部件，避免输出截断）。 */
export const MASTER_PART_BUDGET: Record<DetailLevel, { min: number; max: number }> = {
  low: { min: 4, max: 14 },
  medium: { min: 10, max: 28 },
  high: { min: 22, max: 56 },
  ultra: { min: 36, max: 58 },
};

/** 各档 polarCount 阵列上限：仅用于基本体小件，禁止复制高成本曲面推高三角面。 */
export const MASTER_POLAR_MAX: Record<DetailLevel, number> = {
  low: 8,
  medium: 12,
  high: 16,
  ultra: 24,
};

const CURVED_ARRAY_SHAPES = new Set(['lathe', 'extrude', 'sphere', 'torus', 'tube', 'rounded_box']);

type Vec3 = [number, number, number];
type Aabb = { min: Vec3; max: Vec3 };

const UNIT_EPS = 1e-6;

function isUnitSize3(size: Vec3): boolean {
  return size.length === 3 && size.every((n) => Math.abs(n - 1) <= UNIT_EPS);
}

function centeredBox(size: Vec3): Aabb {
  const hx = Math.max(0.008, size[0]) / 2;
  const hy = Math.max(0.008, size[1]) / 2;
  const hz = Math.max(0.008, size[2]) / 2;
  return { min: [-hx, -hy, -hz], max: [hx, hy, hz] };
}

function cleanProfile(profile: unknown): Array<[number, number]> | undefined {
  if (!Array.isArray(profile)) return undefined;
  const points: Array<[number, number]> = [];
  for (const item of profile) {
    if (!Array.isArray(item) || item.length < 2) continue;
    const x = Number(item[0]);
    const y = Number(item[1]);
    if (Number.isFinite(x) && Number.isFinite(y)) points.push([x, y]);
  }
  return points.length >= 3 ? points : undefined;
}

function isLegacyUnitLatheProfile(points: Array<[number, number]>): boolean {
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
  const maxRadius = Math.max(Math.abs(minX), Math.abs(maxX));
  const height = maxY - minY;
  return height >= 0.85 && height <= 1.15 && minY <= -0.25 && maxY >= 0.25 && maxRadius >= 0.4 && maxRadius <= 0.6;
}

/** 按真实引擎语义估算部件本地包围盒（lathe 米制保留半径与 Y 原点；extrude 米制保留 XY 与厚度居中；tube 取路径包围盒）。 */
function localBounds(part: ModelPart): Aabb {
  const size: Vec3 = [
    Math.max(0.008, Number(part.size[0]) || 1),
    Math.max(0.008, Number(part.size[1]) || 1),
    Math.max(0.008, Number(part.size[2]) || 1),
  ];
  const points = cleanProfile(part.profile);
  let local: Aabb;
  if (part.shape === 'lathe' && points && isUnitSize3(size) && !isLegacyUnitLatheProfile(points)) {
    let maxR = 0;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const [r, y] of points) {
      maxR = Math.max(maxR, Math.abs(r));
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
    local = maxR > 0 ? { min: [-maxR, minY, -maxR], max: [maxR, maxY, maxR] } : centeredBox(size);
  } else if (
    part.shape === 'extrude' &&
    points &&
    Math.abs(size[0] - 1) <= UNIT_EPS &&
    Math.abs(size[1] - 1) <= UNIT_EPS
  ) {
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
    const hz = size[2] / 2;
    local = { min: [minX, minY, -hz], max: [maxX, maxY, hz] };
  } else if (part.shape === 'tube' && Array.isArray(part.path) && part.path.length >= 2) {
    const radius = Math.max(0.004, Number(part.tubeRadius) || Math.min(size[0], size[2]) * 0.15);
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (const point of part.path) {
      const x = Number(point[0]);
      const y = Number(point[1]);
      const z = Number(point[2]);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }
    local = Number.isFinite(minX)
      ? {
          min: [minX - radius, minY - radius, minZ - radius],
          max: [maxX + radius, maxY + radius, maxZ + radius],
        }
      : centeredBox(size);
  } else {
    local = centeredBox(size);
  }
  if (part.polarCount && part.polarRadius) {
    const span = part.polarRadius * 2 + Math.max(local.max[0] - local.min[0], local.max[2] - local.min[2]);
    local = { min: [-span / 2, local.min[1], -span / 2], max: [span / 2, local.max[1], span / 2] };
  }
  return local;
}

/** 应用 position + rotation（Three.js Euler XYZ）后的世界轴对齐包围盒。 */
export function partBounds(part: ModelPart): Aabb {
  const local = localBounds(part);
  const rx = (part.rotation[0] * Math.PI) / 180;
  const ry = (part.rotation[1] * Math.PI) / 180;
  const rz = (part.rotation[2] * Math.PI) / 180;
  const c1 = Math.cos(rx);
  const s1 = Math.sin(rx);
  const c2 = Math.cos(ry);
  const s2 = Math.sin(ry);
  const c3 = Math.cos(rz);
  const s3 = Math.sin(rz);
  const m00 = c2 * c3;
  const m01 = -c2 * s3;
  const m02 = s2;
  const m10 = c1 * s3 + s1 * s2 * c3;
  const m11 = c1 * c3 - s1 * s2 * s3;
  const m12 = -s1 * c2;
  const m20 = s1 * s3 - c1 * s2 * c3;
  const m21 = s1 * c3 + c1 * s2 * s3;
  const m22 = c1 * c2;
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const x of [local.min[0], local.max[0]]) {
    for (const y of [local.min[1], local.max[1]]) {
      for (const z of [local.min[2], local.max[2]]) {
        const wx = m00 * x + m01 * y + m02 * z + part.position[0];
        const wy = m10 * x + m11 * y + m12 * z + part.position[1];
        const wz = m20 * x + m21 * y + m22 * z + part.position[2];
        min[0] = Math.min(min[0], wx);
        min[1] = Math.min(min[1], wy);
        min[2] = Math.min(min[2], wz);
        max[0] = Math.max(max[0], wx);
        max[1] = Math.max(max[1], wy);
        max[2] = Math.max(max[2], wz);
      }
    }
  }
  return { min, max };
}

const FLOOR_NAME_RE = /(地面|地板|ground|floor|路面|道路|road|地毯|rug|水面|water|草坪|lawn|雪地|sand)/i;
const SKY_NAME_RE = /(天空|sky|云|cloud|雾|fog|背景|backdrop)/i;
const PLANT_NAME_RE = /(树|tree|灌木|树冠|canopy|bush|foliage|绿篱)/i;
const PLANT_EXCLUDE_RE = /(树池|花坛|花箱|树盆|花盆|pot|planter)/;
const PLANT_TRUNK_RE = /(树干|主干|树枝|分枝|枝干|trunk|branch)/;

/**
 * 确定性母版结构体检（ADR-006）：
 * 1) 母版部件预算与重复小件（应使用 polarCount/合并压缩输出）；
 * 2) lathe/extrude 缺少 profile、role:"light" 缺 emissive、产品/人物接地；
 * 3) 场景真实层次与 CIM 门槛：是否缺水平地面、中央贯穿 Z 轴通道被占、+Z 正面封镜、盒子树、低于门槛的微件；
 * 4) 部件包围盒按真实引擎 lathe/extrude 米制语义与旋转计算，避免尺寸语义误判。
 */
export function auditMasterSpec(
  spec: ModelSpec,
  opts: { detail: DetailLevel; subject: MasterSubject; referenceAttached?: boolean },
): string[] {
  const parts = spec.parts;
  if (parts.length === 0) return [];
  const profile = masterProfileFor(opts.detail);
  const budget = MASTER_PART_BUDGET[opts.detail];
  const warnings: string[] = [];
  const push = (message: string) => {
    if (!warnings.includes(message) && warnings.length < 12) warnings.push(message);
  };

  if (parts.length > budget.max) {
    push(`共 ${parts.length} 个部件，超出 ${opts.detail} 档母版预算上限 ${budget.max}：请把重复小件合并为带 polarCount/polarRadius 的单个部件，删除参考图与任务未要求的装饰/螺钉，压缩冗余输出并保持 JSON 完整。`);
  }

  const curvedArrays = parts.filter(
    (part) => Number(part.polarCount) > 1 && CURVED_ARRAY_SHAPES.has(part.shape),
  );
  if (curvedArrays.length > 0) {
    const first = curvedArrays[0]!;
    push(`部件「${first.name}」在 ${first.shape} 曲面上使用 polarCount=${first.polarCount} 会复制大量高成本曲面：阵列仅用 box/cylinder/cone 等基本体，或改为少量独立部件。`);
  }
  const polarMax = MASTER_POLAR_MAX[opts.detail];
  const oversizedArrays = parts.filter((part) => Number(part.polarCount) > polarMax);
  if (oversizedArrays.length > 0) {
    const first = oversizedArrays[0]!;
    push(`部件「${first.name}」polarCount=${first.polarCount} 超过 ${opts.detail} 档阵列上限 ${polarMax}：请用基本体阵列并降低数量，或合并为少量有意义部件。`);
  }

  const stems = new Map<string, number>();
  for (const part of parts) {
    const stem = part.name.replace(/[一二三四五六七八九十百千0-9]+$/u, '').trim();
    if (Array.from(stem).length >= 2) stems.set(stem, (stems.get(stem) ?? 0) + 1);
  }
  const repeated = [...stems.entries()].filter(([, count]) => count >= 4).sort((a, b) => b[1] - a[1]);
  if (repeated.length > 0) {
    const labels = repeated.slice(0, 3).map(([stem, count]) => `${stem}×${count}`).join('、');
    push(`重复小件过多（${labels}）：同类重复结构应改用 1 个带 polarCount/polarRadius 的部件或合并表达，避免把每个刷毛/格栅/螺钉拆成独立部件。`);
  }

  const missingProfile = parts
    .filter((part) => (part.shape === 'lathe' || part.shape === 'extrude') && !cleanProfile(part.profile))
    .map((part) => part.name);
  if (missingProfile.length > 0) {
    push(`部件「${missingProfile.slice(0, 3).join('」「')}」使用 lathe/extrude 却缺少有效米制 profile 轮廓，会退回默认轮廓导致参考外形失真；请提供 ≥3 个真实坐标点。`);
  }

  const silentLights = parts.filter((part) => part.role === 'light' && !part.emissive).map((part) => part.name);
  if (silentLights.length > 0) {
    push(`部件「${silentLights.slice(0, 3).join('」「')}」标 role:"light" 但未设置 emissive，真实灯具需同时给出 emissive 与 emissiveIntensity；普通反光/装饰件请改回 role:"default"。`);
  }

  const bounds = parts.map((part) => ({ part, box: partBounds(part) }));
  let minY = Infinity;
  for (const { box } of bounds) minY = Math.min(minY, box.min[1]);

  if (opts.subject !== 'scene') {
    if (minY > 0.03) {
      push(`模型最低点 y=${minY.toFixed(3)}m 未贴地（悬空 ${minY.toFixed(2)}m），请让底座/鞋底/轮底紧贴 y=0。`);
    } else if (minY < -0.05) {
      push(`模型有部件埋入地面（最低点 y=${minY.toFixed(3)}m），请把支撑面校正到 y=0 附近。`);
    }
  }

  if (opts.subject === 'scene') {
    const hasFloor = parts.some((part) => {
      if (FLOOR_NAME_RE.test(part.name)) return true;
      return part.size[1] <= 0.4 && part.position[1] <= 0.3 && Math.min(part.size[0], part.size[2]) >= 3;
    });
    if (!hasFloor) {
      push('场景缺少有厚度的水平地面（薄板顶面在 y=0，最低点不低于地面以下 0.5m），无法承托主体与演员。');
    }

    const corridorBlockers = bounds.filter(({ part, box }) => {
      if (FLOOR_NAME_RE.test(part.name) || SKY_NAME_RE.test(part.name)) return false;
      return (
        box.max[1] > 0.12 &&
        box.min[1] < 2.4 &&
        box.max[0] > -1.5 &&
        box.min[0] < 1.5 &&
        box.max[2] > -1.5 &&
        box.min[2] < 5
      );
    });
    if (corridorBlockers.length > 0) {
      const names = corridorBlockers.slice(0, 3).map(({ part }) => `「${part.name}」`).join('');
      push(`场景部件${names}占据中央贯穿 Z 轴的通道（x±1.5m、z -1.5..5m、y 0.1..2.4m），请留出 ≥3×3m 无遮挡演员动线与 +Z→−Z 视线通道。`);
    }

    const frontSeal = bounds.find(({ part, box }) => {
      if (FLOOR_NAME_RE.test(part.name) || SKY_NAME_RE.test(part.name)) return false;
      const width = box.max[0] - box.min[0];
      const height = box.max[1] - box.min[1];
      return height >= 2 && width >= 3 && box.min[2] > 0.5;
    });
    if (frontSeal) {
      push(`相机侧 (+Z) 存在大面积高墙/遮挡物「${frontSeal.part.name}」有封镜风险，请保持镜头侧通透，不建正面围墙。`);
    }

    const boxTrees = parts.filter(
      (part) =>
        PLANT_NAME_RE.test(part.name) &&
        !PLANT_EXCLUDE_RE.test(part.name) &&
        !PLANT_TRUNK_RE.test(part.name) &&
        (part.shape === 'box' || part.shape === 'rounded_box' || part.shape === 'cylinder'),
    );
    if (boxTrees.length > 0) {
      push(`场景树木/植被部件「${boxTrees[0]!.name}」用 ${boxTrees[0]!.shape} 方块/柱体充当树冠，属于盒子树；请用主干+分枝+多层错落球/锥树冠簇构建真实层次。`);
    }

    const thresholdM = profile.sceneFeatureMm / 1000;
    const micro = parts.filter((part) => {
      if (FLOOR_NAME_RE.test(part.name)) return false;
      return Math.max(part.size[0], part.size[1], part.size[2]) < thresholdM;
    });
    if (micro.length >= 3) {
      push(`场景有 ${micro.length} 个部件最大尺寸小于本档 CIM 显式建模门槛 ${profile.sceneFeatureMm}mm（如「${micro[0]!.name}」），低于门槛的微小凹凸无需逐件建模；只保留影响轮廓/接触/运动/阴影/剧情的几何。`);
    }
  }

  return warnings.slice(0, 12);
}
