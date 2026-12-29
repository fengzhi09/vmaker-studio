import { AssetPackSchema, type AssetPack } from '@vmaker/shared';
import { rpc } from './rpc';

export type CloneSeriesResult = {
  targetSeries: string | null;
  cloned: { assets: number; models: number; audios: number };
  library?: { assets: Array<{ series?: string }> };
  models?: { assets: Array<{ series?: string }> };
  audios?: { assets: Array<{ series?: string }> };
};

export type ImportAssetPackResult = {
  targetSeries: string | null;
  imported: { assets: number; models: number; audios: number; files: number };
  library?: { assets: Array<{ series?: string }> };
  models?: { assets: Array<{ series?: string }> };
  audios?: { assets: Array<{ series?: string }> };
};

export async function cloneAssetsToSeries(params: {
  sourceSeries?: string;
  targetSeries?: string | null;
  assetIds?: string[];
  modelIds?: string[];
  audioIds?: string[];
}): Promise<CloneSeriesResult> {
  return rpc<CloneSeriesResult>('assets.series.clone', params);
}

export async function exportAssetPackDownload(params: {
  series?: string;
  assetIds?: string[];
  modelIds?: string[];
  audioIds?: string[];
}): Promise<{ count: number; fileCount: number }> {
  const res = await fetch('/assets/export', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...params, includeFiles: true }),
  });
  const body = await res.json().catch(() => undefined);
  if (!res.ok) throw new Error(body?.error || '导出资产包失败');
  const pack = body as AssetPack;
  const count = pack.assets.length + pack.models.length + pack.audios.length;
  const fileCount = pack.files?.length ?? 0;
  const blob = new Blob([JSON.stringify(pack, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const safeName = (params.series || 'vmaker-assets').replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 32);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${safeName}.vmaker-assets.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
  return { count, fileCount };
}

/** 导入前在本地校验资产包结构与数量，不发起任何写请求。 */
export async function parseAssetPackFile(file: File): Promise<AssetPack> {
  if (!file || !file.size) throw new Error('所选文件为空，请重新选择资产包文件。');
  if (file.size > 128 * 1024 * 1024) throw new Error('资产包超过 128 MiB 上限，请分批导出后再导入。');
  const text = await file.text();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('所选文件不是有效的 JSON 资产包，请选择由本工作台导出的 .vmaker-assets.json 文件。');
  }
  const checked = AssetPackSchema.safeParse(raw);
  if (!checked.success) {
    const issue = checked.error.issues[0];
    const path = issue?.path?.length ? '（' + issue.path.join('.') + '）' : '';
    throw new Error('资产包格式校验未通过' + path + '：' + (issue?.message || '结构不完整'));
  }
  return checked.data;
}

export function assetPackCounts(pack: AssetPack) {
  return {
    assets: pack.assets.length,
    models: pack.models.length,
    audios: pack.audios.length,
    files: pack.files?.length ?? 0,
  };
}

export async function importAssetPackFile(
  file: File,
  targetSeries?: string | null,
  prechecked?: AssetPack,
): Promise<ImportAssetPackResult> {
  const pack = prechecked ?? await parseAssetPackFile(file);
  const res = await fetch('/assets/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      pack,
      // 明确传入 null 表示全局通用库；传项目名表示指定项目。
      targetSeries: targetSeries ? targetSeries : null,
    }),
  });
  const body = await res.json().catch(() => undefined);
  if (!res.ok) throw new Error(body?.error || '导入资产包失败，请保留文件后重试。');
  return body as ImportAssetPackResult;
}
