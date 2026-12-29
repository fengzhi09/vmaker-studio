import { useEffect, useRef } from 'react';

export const ACTIVE_KEY = 'vmaker.v5.activeProjectId';

export function errorText(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  if (err && typeof err === 'object' && 'message' in err) {
    const message = (err as { message?: unknown }).message;
    if (typeof message === 'string' && message) return message;
  }
  try {
    return JSON.stringify(err) || '未知错误';
  } catch {
    return '未知错误';
  }
}

export function writeActive(id: string | null): boolean {
  try {
    if (id) localStorage.setItem(ACTIVE_KEY, id);
    else localStorage.removeItem(ACTIVE_KEY);
    return true;
  } catch {
    return false;
  }
}

export function rememberNote(message: string, remembered: boolean): string {
  return remembered ? message : message + '；但无法写入浏览器存储，下次打开不会自动打开此项目';
}

export function useNativeDialog(onClose: () => void) {
  const ref = useRef<HTMLDialogElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    const handleClose = () => {
      dialog.returnValue = '';
      closeRef.current();
    };
    dialog.addEventListener('close', handleClose);
    return () => dialog.removeEventListener('close', handleClose);
  }, []);
  return ref;
}

import { SeriesMetaSchema, type SeriesMeta } from '@vmaker/shared';

export type Summary = {
  id: string;
  name: string;
  revision: number;
  series?: SeriesMeta;
  shotCount?: number;
  voicedCount?: number;
  updatedAt?: string;
};

export function parseSummaries(raw: unknown): Summary[] {
  if (!Array.isArray(raw)) throw new Error('项目列表格式无效');
  const out: Summary[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    if (typeof row.id !== 'string' || typeof row.name !== 'string') continue;
    const series = row.series ? SeriesMetaSchema.safeParse(row.series).data : undefined;
    out.push({
      id: row.id,
      name: row.name,
      revision: typeof row.revision === 'number' ? row.revision : 0,
      ...(series ? { series } : {}),
      ...(typeof row.shotCount === 'number' ? { shotCount: row.shotCount } : {}),
      ...(typeof row.voicedCount === 'number' ? { voicedCount: row.voicedCount } : {}),
      ...(typeof row.updatedAt === 'string' ? { updatedAt: row.updatedAt } : {}),
    });
  }
  return out;
}

export function clipName(name: string): string {
  const chars = Array.from(name.trim() || '未命名项目');
  return chars.length <= 60 ? chars.join('') : chars.slice(0, 60).join('');
}
