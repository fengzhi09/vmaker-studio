import type { DetailLevel } from './detail';

/**
 * ADR-006 共享母版档位画像（纯常量/纯类型，无 zod 运行时依赖，可安全进入浏览器 Three.js 构建包）。
 * 产品/硬表面、场景与写实人物都从这里读取同一套门槛；D 是单个设计部件本地坐标系应用实际尺寸后的包围盒对角线。
 */
export type MasterProfile = {
  /** 弦高比：弦高上限 = D / chordRatio（HOOPS Low/Medium/High/Extra High 对应值） */
  chordRatio: number;
  /** 同一条曲边上相邻折线段的转角上限（度） */
  angleDeg: number;
  /** 场景/建筑需要显式立体建模的凹凸结构边长门槛（毫米，CIM 4..7 级） */
  sceneFeatureMm: number;
  /** 写实人物头部/身体/服装各自源拓扑的顶点分档下限（low 无下限取 0） */
  minVertices: number;
};

export const MASTER_PROFILES: Record<DetailLevel, MasterProfile> = {
  low: { chordRatio: 600, angleDeg: 40, sceneFeatureMm: 200, minVertices: 0 },
  medium: { chordRatio: 2000, angleDeg: 40, sceneFeatureMm: 50, minVertices: 10000 },
  high: { chordRatio: 5000, angleDeg: 30, sceneFeatureMm: 20, minVertices: 20000 },
  ultra: { chordRatio: 10000, angleDeg: 20, sceneFeatureMm: 10, minVertices: 40000 },
};

/** 人物源拓扑顶点分档区间：头部、身体、服装分别计数；max=null 表示无上限。 */
export const MASTER_VERTEX_RANGES: Record<DetailLevel, { min: number; max: number | null }> = {
  low: { min: 0, max: 9999 },
  medium: { min: 10000, max: 19999 },
  high: { min: 20000, max: 39999 },
  ultra: { min: 40000, max: null },
};

export const masterProfileFor = (level: DetailLevel): MasterProfile => MASTER_PROFILES[level];
