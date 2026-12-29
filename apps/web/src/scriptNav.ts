import type { Shot } from '@vmaker/shared';

export const SCRIPT_PAGE_SIZE = 6;

export function pageCount(total: number): number {
  return Math.max(1, Math.ceil(Math.max(0, total) / SCRIPT_PAGE_SIZE));
}

export function clampPage(page: number, total: number): number {
  const n = Number.isFinite(page) ? Math.floor(page) : 0;
  return Math.min(pageCount(total) - 1, Math.max(0, n));
}

export function pageIndexes(total: number, page: number): number[] {
  const safe = clampPage(page, total);
  const start = safe * SCRIPT_PAGE_SIZE;
  return Array.from({ length: Math.max(0, Math.min(SCRIPT_PAGE_SIZE, total - start)) }, (_, i) => start + i);
}

/** 跨全部页面搜索标题、旁白、说话角色与镜号。 */
export function searchShots(shots: Shot[], query: string): number[] {
  const q = query.trim().toLowerCase();
  if (!q) return shots.map((_, i) => i);
  return shots.flatMap((shot, i) => {
    const hay = [shot.draft.title, shot.draft.caption, shot.speaker ?? '', '镜头 ' + (i + 1), '第' + (i + 1) + '镜']
      .join('\n').toLowerCase();
    return hay.includes(q) ? [i] : [];
  });
}
