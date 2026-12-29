import type { DensityDesignValue, DensityGuide, DensityProfile } from '@vmaker/shared';
import { ASSET_MESH_LIMITS } from './assetMeshEdit';

export type PbValues = { roughness: number; metalness: number; clearcoat: number };

export const DEFAULT_PB: PbValues & { useColor: boolean; color: string } = {
  roughness: 0.5, metalness: 0, clearcoat: 0, useColor: false, color: '#65dbc2',
};
export const DEFAULT_ADD: {
  enabled: boolean; name: string; size: [string, string, string]; position: [string, string, string]; color: string;
} = {
  enabled: false, name: '新增部件', size: ['0.1', '0.1', '0.1'], position: ['0', '0', '0'], color: '#65dbc2',
};

export const SCHEME_COLORS: Record<DensityDesignValue['color'], string | undefined> = {
  auto: undefined,
  plain: '#cfd8dc',
  split: '#65dbc2',
  intricate: '#3d7f8a',
};

export function cleanPartName(raw: string): string {
  return raw.replace(/__role_\w+/g, '').trim();
}

export function sameIndexSet(a: Set<number>, b: Set<number>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) if (!b.has(value)) return false;
  return true;
}

export function isMixedBaseParts(spec: { base?: unknown; parts?: unknown }): boolean {
  return !!spec.base && Array.isArray(spec.parts) && spec.parts.length > 0;
}

export function glossAdjustedRoughness(base: number, gloss: DensityDesignValue['gloss']): number {
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  if (gloss === 'matte') return clamp(Math.max(base, 0.7));
  if (gloss === 'satin') return clamp(Math.min(0.6, Math.max(0.3, base)));
  if (gloss === 'glossy') return clamp(Math.min(0.2, base));
  return clamp(base);
}

export function profilePb(profile: DensityProfile, gloss: DensityDesignValue['gloss']): PbValues {
  return {
    roughness: Number(glossAdjustedRoughness(profile.roughness, gloss).toFixed(3)),
    metalness: Number(profile.metalness.toFixed(3)),
    clearcoat: Number(profile.clearcoat.toFixed(3)),
  };
}

const SUGGEST_GLOSS: Record<DensityDesignValue['gloss'], number> = { auto: 1, matte: 0.92, satin: 1, glossy: 1.08 };
const SUGGEST_COLOR: Record<DensityDesignValue['color'], number> = { auto: 1, plain: 0.96, split: 1.04, intricate: 1.12 };

/** 显式「按质感建议」使用的相对系数建议值；SQLite 四档基准与用户自定义 F/P 不经过此函数。 */
export function suggestRatio(profile: DensityProfile, design: Pick<DensityDesignValue, 'gloss' | 'color'>, detail: keyof DensityProfile['ratios']): number {
  const base = profile.ratios[detail];
  const raw = base * profile.styleFactor * profile.materialFactor * profile.formFactor
    * SUGGEST_GLOSS[design.gloss] * SUGGEST_COLOR[design.color];
  const clamped = Math.min(ASSET_MESH_LIMITS.maxLocalRatio, Math.max(0.01, raw));
  return Math.round(clamped * 100) / 100;
}

export function schemeColor(color: DensityDesignValue['color']): string | undefined {
  return SCHEME_COLORS[color];
}

/**
 * 选区自动原图像素 P：只接受准确名称（允许去掉 __role_ 后缀）或完整选中的极轴序号实例 1..N。
 * 同名歧义、部分选中、未匹配部件或任一建议像素为 0 均返回 undefined，交给手工输入。
 */
export function resolveAutoP(
  parts: ReadonlyArray<{ name: string }>,
  selected: Iterable<number>,
  guide: DensityGuide | undefined,
): { pixels: number; names: string[] } | undefined {
  if (!guide || guide.items.length === 0) return undefined;
  const sel = Array.from(new Set(selected)).sort((a, b) => a - b);
  if (sel.length === 0) return undefined;
  const cleaned = parts.map(part => cleanPartName(part.name));
  const counts = new Map<string, number>();
  for (const name of cleaned) counts.set(name, (counts.get(name) ?? 0) + 1);

  const candidates = new Map<string, DensityGuide['items'][number][]>();
  const addCandidate = (name: string, item: DensityGuide['items'][number]) => {
    const list = candidates.get(name) ?? [];
    list.push(item);
    candidates.set(name, list);
  };
  for (const item of guide.items) {
    if (item.instances === 1) {
      addCandidate(item.name, item);
      addCandidate(item.name + '_1', item);
    } else {
      for (let k = 1; k <= item.instances; k++) addCandidate(item.name + '_' + k, item);
    }
  }

  const used = new Map<DensityGuide['items'][number], Set<number>>();
  for (const index of sel) {
    const name = cleaned[index];
    if (!name || (counts.get(name) ?? 0) !== 1) return undefined;
    const matches = candidates.get(name) ?? [];
    if (matches.length !== 1) return undefined;
    const item = matches[0];
    const set = used.get(item) ?? new Set<number>();
    set.add(index);
    used.set(item, set);
  }

  let pixels = 0;
  const names: string[] = [];
  for (const [item, indices] of used) {
    if (item.instances === 1) {
      const variants = [item.name, item.name + '_1'].filter(name => (counts.get(name) ?? 0) > 0);
      if (variants.length !== 1 || indices.size !== 1) return undefined;
      const chosen = cleaned[Array.from(indices)[0]];
      if (chosen !== variants[0]) return undefined;
    } else {
      const expected = Array.from({ length: item.instances }, (_, i) => item.name + '_' + (i + 1));
      if (indices.size !== item.instances) return undefined;
      for (const name of expected) if ((counts.get(name) ?? 0) !== 1) return undefined;
      const expectedSet = new Set(expected);
      for (const index of indices) if (!expectedSet.has(cleaned[index])) return undefined;
    }
    if (item.pixels <= 0) return undefined;
    pixels += item.pixels;
    names.push(item.name);
  }
  return pixels > 0 ? { pixels, names } : undefined;
}
