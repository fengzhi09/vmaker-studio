/**
 * 纯函数 GLB 几何总预算规划（无 three / DOM / IO 依赖）。
 * 与 apps/server/src/model-glb.ts 的校验上限对齐，但保留安全余量，避免贴边触发 BUILD_FAILED。
 */

/** model-glb.ts inspectScene 的硬上限：默认场景节点累计 primitive 索引/非索引位置数。 */
export const GLB_SCENE_SIZE_LIMIT = 9_000_000;
/** 实际导出预算（保留 60 万条余量给后续序列化与节点统计）。 */
export const SCENE_SIZE_BUDGET = 8_900_000;
/** model-glb.ts inspectGeometry 的顶点 accessor 总分配硬上限（128 MiB）。 */
export const GLB_VERTEX_BYTES_LIMIT = 128 * 1024 * 1024;
/** 顶点分配预算（保留余量，按 GLTFExporter 实际 accessor 行宽估算）。 */
export const SCENE_VERTEX_BYTES_BUDGET = 126 * 1024 * 1024;
export const GLB_JSON_BYTES_LIMIT = 2 * 1024 * 1024;
export const SCENE_JSON_BYTES_BUDGET = 1_900_000;
export const GLB_MAX_IMAGES = 128;
export const GLB_MAX_TEXTURE_PIXELS = 64 * 1024 * 1024;
export const GLB_MAX_TEXTURE_SIDE = 8192;
export const MAX_POLAR_INSTANCES = 48;

/** 与 scene-builder 径向阵列完全一致的实例数（保留原 clamp 语义）。 */
export function polarInstanceCount(part: { polarCount?: number }): number {
  return part.polarCount && part.polarCount >= 2
    ? Math.min(MAX_POLAR_INSTANCES, Math.max(2, Math.round(part.polarCount)))
    : 1;
}

export type GeometryBudgetPart = {
  /** 每实例计入 inspectScene 的 primitive 数量（索引 primitive 取 indices.count，非索引取 POSITION.count）。 */
  instanceSize: number;
  /** 实例放大倍数（polarCount）。 */
  instances: number;
  /** 本部件唯一几何的 accessor 分配字节（实例共享几何只计一次）。 */
  allocationBytes: number;
  /** 当前几何实际达到的最大曲线分段数（audit checks 最大值）。 */
  currentSegments: number;
  /** 该形状可降到的最少曲线分段（受 three 几何最小分段限制）。 */
  minSegments: number;
  /** 成本随分段数增长阶数：双向网格曲面 2，单曲率 1，平面 0。 */
  dimension: 0 | 1 | 2;
  /** 设计包围盒对角线，用于识别主体并最后才降级。 */
  diagonalM: number;
  /** 主体保护标记（由调用方按设计尺寸标记；未标记时本函数取候选里 D 最大者）。 */
  protected?: boolean;
};

export type GeometryBudgetPlan = {
  /** 每个部件下一步应使用的曲线最大分段数（绝对段数，<= currentSegments）。 */
  caps: number[];
  /** 按幂律估算的规划后总量。 */
  estimatedSize: number;
  estimatedAllocation: number;
  /** 规划后是否仍超预算（所有可降部件已到最小分段）。 */
  overBudget: boolean;
  /** 是否有任何部件被下调。 */
  reduced: boolean;
};

const COST_WEIGHT_TIER = 0.25;

/**
 * 两阶段规划：先不损失精度去冗余（调用方已做实例共享/audit 去重），仍超预算时仅对高贡献曲面按需降段。
 * 优先降非主体高贡献部件；若仍不足再扩展到其余非主体部件，最后才动主体。
 * 规划用幂律近似，调用方按新 caps 实际重建几何后再实测复核（迭代收敛）。
 */
export function planGeometryBudget(
  parts: GeometryBudgetPart[],
  opts: { sizeBudget?: number; vertexBudget?: number } = {},
): GeometryBudgetPlan {
  const sizeBudget = opts.sizeBudget ?? SCENE_SIZE_BUDGET;
  const vertexBudget = opts.vertexBudget ?? SCENE_VERTEX_BYTES_BUDGET;
  const n = parts.length;
  const caps = parts.map((p) => Math.max(1, Math.floor(p.currentSegments)));
  const weighted = parts.map((p) => Math.max(0, p.instanceSize) * Math.max(1, p.instances));
  const alloc = parts.map((p) => Math.max(0, p.allocationBytes));

  let totalSize = weighted.reduce((sum, v) => sum + v, 0);
  let totalAlloc = alloc.reduce((sum, v) => sum + v, 0);
  const fit = (s: number, a: number) => s <= sizeBudget + 1e-9 && a <= vertexBudget + 1e-9;
  if (fit(totalSize, totalAlloc)) {
    return { caps, estimatedSize: totalSize, estimatedAllocation: totalAlloc, overBudget: false, reduced: false };
  }

  const reducible = (i: number): boolean => {
    const p = parts[i]!;
    return p.dimension > 0 && p.currentSegments > p.minSegments && weighted[i]! > 0;
  };
  const candidates = parts.map((_, i) => i).filter(reducible);
  if (candidates.length === 0) {
    return { caps, estimatedSize: totalSize, estimatedAllocation: totalAlloc, overBudget: true, reduced: false };
  }

  // 主体：显式标记优先；否则取候选里设计尺寸最大者（平分取成本更小者以外的稳定首项）。
  let protectedIndex = parts.findIndex((p, i) => reducible(i) && p.protected === true);
  if (protectedIndex < 0) {
    protectedIndex = candidates.reduce((best, i) =>
      parts[i]!.diagonalM > parts[best]!.diagonalM ? i : best, candidates[0]!);
  }
  const others = candidates.filter((i) => i !== protectedIndex);
  const maxWeight = others.reduce((m, i) => Math.max(m, weighted[i]!), 0);
  const highContrib = others.filter((i) => weighted[i]! >= maxWeight * COST_WEIGHT_TIER);
  const lowContrib = others.filter((i) => weighted[i]! < maxWeight * COST_WEIGHT_TIER);
  const tiers: number[][] = [highContrib, lowContrib];
  if (protectedIndex >= 0) tiers.push([protectedIndex]);

  const costAt = (i: number, cap: number): number => {
    const p = parts[i]!;
    const ratio = p.currentSegments > 0 ? Math.min(1, Math.max(0, cap / p.currentSegments)) : 1;
    return weighted[i]! * Math.pow(ratio, p.dimension);
  };
  const allocAt = (i: number, cap: number): number => {
    const p = parts[i]!;
    const ratio = p.currentSegments > 0 ? Math.min(1, Math.max(0, cap / p.currentSegments)) : 1;
    return alloc[i]! * Math.pow(ratio, p.dimension);
  };

  let reduced = false;
  for (const tier of tiers) {
    if (tier.length === 0 || fit(totalSize, totalAlloc)) continue;
    const oldSize = tier.reduce((sum, i) => sum + weighted[i]!, 0);
    const oldAlloc = tier.reduce((sum, i) => sum + alloc[i]!, 0);
    const minSize = tier.reduce((sum, i) => sum + costAt(i, parts[i]!.minSegments), 0);
    const minAlloc = tier.reduce((sum, i) => sum + allocAt(i, parts[i]!.minSegments), 0);

    if (!fit(totalSize - oldSize + minSize, totalAlloc - oldAlloc + minAlloc)) {
      // 本层全降到最小仍不够：全部降到最小，继续下一层。
      for (const i of tier) {
        if (caps[i]! > parts[i]!.minSegments) {
          caps[i] = parts[i]!.minSegments;
          reduced = true;
        }
      }
      totalSize = totalSize - oldSize + minSize;
      totalAlloc = totalAlloc - oldAlloc + minAlloc;
      continue;
    }

    const capsFor = (s: number): number[] => tier.map((i) => {
      const p = parts[i]!;
      const raw = Math.floor(Math.min(1, Math.max(0, s)) * p.currentSegments + 1e-12);
      return Math.min(p.currentSegments, Math.max(p.minSegments, raw));
    });
    const evalRatio = (s: number) => {
      const cs = capsFor(s);
      let size = totalSize - oldSize;
      let bytes = totalAlloc - oldAlloc;
      for (let k = 0; k < tier.length; k++) {
        size += costAt(tier[k]!, cs[k]!);
        bytes += allocAt(tier[k]!, cs[k]!);
      }
      return { size, bytes };
    };
    const fitsScale = (s: number): boolean => {
      const e = evalRatio(s);
      return fit(e.size, e.bytes);
    };

    let capsTier = capsFor(0);
    if (fitsScale(0)) {
      // 0 缩放即全部最小分段已在前面的检查确认能 fit；寻找最大可行 s。
      let lo = 0;
      let hi = 1;
      for (let iter = 0; iter < 48; iter++) {
        const mid = (lo + hi) / 2;
        if (fitsScale(mid)) lo = mid;
        else hi = mid;
      }
      capsTier = capsFor(lo);
      // 离散取整兜底：若不满足，逐次降低最大 cap 直到满足。
      let guard = 0;
      while (guard++ < 4096) {
        let size = totalSize - oldSize;
        let bytes = totalAlloc - oldAlloc;
        for (let k = 0; k < tier.length; k++) {
          size += costAt(tier[k]!, capsTier[k]!);
          bytes += allocAt(tier[k]!, capsTier[k]!);
        }
        if (fit(size, bytes)) break;
        let idx = 0;
        for (let k = 1; k < tier.length; k++) {
          if (capsTier[k]! > parts[tier[k]!]!.minSegments && capsTier[k]! > capsTier[idx]!) idx = k;
        }
        if (capsTier[idx]! <= parts[tier[idx]!]!.minSegments) break;
        capsTier[idx] = capsTier[idx]! - 1;
      }
    }

    let newSize = totalSize - oldSize;
    let newAlloc = totalAlloc - oldAlloc;
    for (let k = 0; k < tier.length; k++) {
      const i = tier[k]!;
      const cap = Math.min(caps[i]!, capsTier[k]!);
      if (cap < caps[i]!) {
        caps[i] = cap;
        reduced = true;
      }
      newSize += costAt(i, caps[i]!);
      newAlloc += allocAt(i, caps[i]!);
    }
    totalSize = newSize;
    totalAlloc = newAlloc;
  }

  return {
    caps,
    estimatedSize: totalSize,
    estimatedAllocation: totalAlloc,
    overBudget: !fit(totalSize, totalAlloc),
    reduced,
  };
}

/** 非索引几何的 glTF 计数：inspectGeometry 对无索引 primitive 取 POSITION.count。 */
export function gltfPrimitiveSize(indexCount: number | null | undefined, positionCount: number): number {
  return indexCount && indexCount > 0 ? indexCount : positionCount;
}

/** 审计 JSON 近似 UTF-8 字节数（浏览器 TextEncoder / Node 都可用）。 */
export function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
  return text.length * 3;
}
