import type { LocalRerenderTarget } from './localRerender';

export type ShotRangeParse =
  | { ok: true; shots: number[] | null }
  | { ok: false; message: string };

export type RerenderRangeSelection =
  | { ok: true; specified: boolean; shots: number[]; targets: LocalRerenderTarget[] }
  | { ok: false; message: string };

/**
 * 解析镜头编号输入。空值返回 shots: null（表示全部）。
 * 支持 1,3-5，并容忍中文标点、全角数字、空白和重复编号。
 */
export function parseShotRange(input: string, totalShots: number): ShotRangeParse {
  const raw = input.trim();
  if (!raw) return { ok: true, shots: null };
  const normalized = raw
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[，、；;]/g, ',')
    .replace(/[－–—―−~～至]/g, '-')
    .replace(/\s*-\s*/g, '-')
    .replace(/\s+/g, ',');
  const tokens = normalized.split(',').map((token) => token.trim()).filter(Boolean);
  if (!tokens.length) return { ok: true, shots: null };
  const picks = new Set<number>();
  for (const token of tokens) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(token);
    if (!match) {
      const shown = token.length > 24 ? token.slice(0, 24) + '…' : token;
      return { ok: false, message: `无法识别“${shown}”，请输入如 1,3-5 的镜头编号（留空为全部）。` };
    }
    const start = Number(match[1]);
    const end = match[2] === undefined ? start : Number(match[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < 1) {
      return { ok: false, message: `镜头编号需从 1 开始（共 ${totalShots} 镜）。` };
    }
    if (start > end) {
      return { ok: false, message: `范围 ${start}-${end} 的起始镜号不能大于结束镜号。` };
    }
    if (end > totalShots) {
      return {
        ok: false,
        message: start === end
          ? `第 ${start} 镜超出范围（共 ${totalShots} 镜）。`
          : `范围 ${start}-${end} 超出范围（共 ${totalShots} 镜）。`,
      };
    }
    for (let n = start; n <= end; n += 1) picks.add(n);
  }
  return { ok: true, shots: [...picks].sort((a, b) => a - b) };
}

/** 把编号输入映射到已上片的本机 3D 镜头；越界或非本机给出明确提示。 */
export function resolveRerenderRange(
  targets: LocalRerenderTarget[],
  totalShots: number,
  input: string,
): RerenderRangeSelection {
  const parsed = parseShotRange(input, totalShots);
  if (!parsed.ok) return parsed;
  if (parsed.shots === null) {
    return { ok: true, specified: false, shots: targets.map((target) => target.shotNo), targets };
  }
  const byNo = new Map(targets.map((target) => [target.shotNo, target]));
  const missing = parsed.shots.filter((shotNo) => !byNo.has(shotNo));
  if (missing.length) {
    const available = targets.map((target) => target.shotNo);
    const hint = available.length
      ? `可指定的本机 3D 镜头：第 ${available.join('、')} 镜。`
      : '当前没有可重渲的本机 3D 镜头。';
    return { ok: false, message: `第 ${missing.join('、')} 镜不是已上片的本机 3D 镜头。${hint}` };
  }
  return {
    ok: true,
    specified: true,
    shots: parsed.shots,
    targets: parsed.shots.map((shotNo) => byNo.get(shotNo)!),
  };
}
