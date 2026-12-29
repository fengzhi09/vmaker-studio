import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import {
  AssetCloneRequestSchema,
  AssetExportRequestSchema,
  AssetImportRequestSchema,
  AssetPackSchema,
  assetLimits,
  type AssetPack,
  type AssetPackFile,
  type AudioLibrary,
  type AudioLibraryAsset,
  type Library,
  type LibraryAsset,
  type ModelAsset,
  type ModelLibrary,
} from '@vmaker/shared';
import {
  ensureMediaDir,
  isMp3,
  MAX_AUDIO_BYTES,
  MAX_IMAGE_BYTES,
  saveMediaBytes,
  sha256Hex,
  sniffImage,
} from './media-files.js';
import { readBounded, readModel, saveModel } from './model-files.js';
import { validateGlb } from './model-glb.js';
import { StoreError } from './store.js';

const MAX_PACK_HTTP_BYTES = 128 * 1024 * 1024;
const MAX_PACK_EMBED_BYTES = 96 * 1024 * 1024;

type LibraryApi = (method: string, params: Record<string, unknown>) => Promise<Library>;
type ModelApi = (method: string, params: Record<string, unknown>) => Promise<ModelLibrary>;
type AudioApi = (method: string, params: Record<string, unknown>) => Promise<AudioLibrary>;

export type AssetPackDeps = {
  mediaRoot: string;
  library: LibraryApi;
  models: ModelApi;
  audioLibrary: AudioApi;
};

function uniqueName(base: string, taken: Set<string>, maxLen: number): string {
  const clean = Array.from(base.trim()).slice(0, maxLen).join('') || '素材';
  if (!taken.has(clean)) {
    taken.add(clean);
    return clean;
  }
  for (let i = 2; i < 1000; i += 1) {
    const suffix = ` ${i}`;
    const candidate = Array.from(clean).slice(0, Math.max(1, maxLen - suffix.length)).join('') + suffix;
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
  const fallback = Array.from(clean).slice(0, Math.max(1, maxLen - 5)).join('') + '-' + randomUUID().slice(0, 4);
  taken.add(fallback);
  return fallback;
}

function collectPackRefs(
  assets: LibraryAsset[],
  models: ModelAsset[],
  audios: AudioLibraryAsset[],
): Array<{ kind: 'image' | 'audio' | 'model'; id: string }> {
  const refs = new Map<string, { kind: 'image' | 'audio' | 'model'; id: string }>();
  const add = (kind: 'image' | 'audio' | 'model', id?: string) => {
    if (id && /^[a-f0-9]{64}$/.test(id)) refs.set(`${kind}:${id}`, { kind, id });
  };
  for (const asset of assets) {
    if (asset.kind === 'character') {
      add('image', asset.portrait?.id);
      add('image', asset.design?.sheet);
      add('model', asset.design?.src);
      add('model', asset.modelSrc);
      const recon = asset.propReconstruction;
      if (recon) {
        const views = recon.views;
        if ('sheet' in views) {
          add('image', views.sheet);
        } else {
          add('image', views.front);
          add('image', views.left);
          add('image', views.back);
        }
        add('model', recon.result?.src);
      }
    } else if (asset.kind === 'scene') {
      add('image', asset.image?.id);
      add('model', asset.modelSrc);
    }
  }
  for (const model of models) {
    add('model', model.spec.base?.src);
  }
  for (const audio of audios) {
    add('audio', audio.src);
  }
  return [...refs.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
}

async function localRefAvailable(
  root: string,
  mediaDir: string,
  ref: { kind: 'image' | 'audio' | 'model'; id: string },
): Promise<boolean> {
  try {
    if (ref.kind === 'model') {
      await readModel(root, ref.id);
      return true;
    }
    const ext = ref.kind === 'image' ? 'jpg' : 'mp3';
    const limit = ref.kind === 'image' ? MAX_IMAGE_BYTES : MAX_AUDIO_BYTES;
    const bytes = await readBounded(join(mediaDir, `${ref.id}.${ext}`), limit);
    if (sha256Hex(bytes) !== ref.id) return false;
    return ref.kind === 'image' ? sniffImage(bytes) === 'jpeg' : isMp3(bytes);
  } catch {
    return false;
  }
}

function withOptionalSeries<T extends { series?: string }>(item: T, series?: string): T {
  const copy = { ...item };
  if (series) copy.series = series;
  else delete copy.series;
  return copy;
}

export async function cloneSeriesAssets(deps: AssetPackDeps, rawParams: Record<string, unknown>) {
  const parsed = AssetCloneRequestSchema.safeParse(rawParams);
  if (!parsed.success) {
    throw new StoreError('BAD_REQUEST', parsed.error.issues[0]?.message || '克隆参数无效。');
  }
  const { sourceSeries, assetIds, modelIds, audioIds } = parsed.data;
  const targetSeries = parsed.data.targetSeries ?? undefined;
  const hasExplicitIds = Boolean(assetIds?.length || modelIds?.length || audioIds?.length);
  if (!sourceSeries && !hasExplicitIds) {
    throw new StoreError('BAD_REQUEST', '请指定来源系列或要克隆的素材。');
  }

  let lib = await deps.library('library.list.all', {});
  let modLib = await deps.models('model.list.all', {});
  let audLib = await deps.audioLibrary('audio.list.all', {});

  // 显式指定了任意类型 id 时，只克隆明确列出的条目；
  // 即使同时传了 sourceSeries，也不能连带把其它类型的整池素材克隆过去。
  const selectedAssets = hasExplicitIds
    ? lib.assets.filter((a) => Boolean(assetIds?.includes(a.id)))
    : (sourceSeries ? lib.assets.filter((a) => a.series === sourceSeries) : []);
  const selectedModels = hasExplicitIds
    ? modLib.assets.filter((m) => Boolean(modelIds?.includes(m.id)))
    : (sourceSeries ? modLib.assets.filter((m) => m.series === sourceSeries) : []);
  const selectedAudios = hasExplicitIds
    ? audLib.assets.filter((a) => Boolean(audioIds?.includes(a.id)))
    : (sourceSeries ? audLib.assets.filter((a) => a.series === sourceSeries) : []);

  if (selectedAssets.length + selectedModels.length + selectedAudios.length === 0) {
    throw new StoreError('NOT_FOUND', '所选来源下没有可克隆的素材或模型。');
  }

  const targetKey = targetSeries ?? '';
  const takenByKind = new Map<LibraryAsset['kind'], Set<string>>([
    ['character', new Set(lib.assets.filter((a) => a.kind === 'character' && (a.series ?? '') === targetKey).map((a) => a.name))],
    ['scene', new Set(lib.assets.filter((a) => a.kind === 'scene' && (a.series ?? '') === targetKey).map((a) => a.name))],
    ['action', new Set(lib.assets.filter((a) => a.kind === 'action' && (a.series ?? '') === targetKey).map((a) => a.name))],
  ]);
  const takenModels = new Set(modLib.assets.filter((m) => (m.series ?? '') === targetKey).map((m) => m.name));
  const takenAudios = new Set(audLib.assets.filter((a) => (a.series ?? '') === targetKey).map((a) => a.name));

  let clonedAssets = 0;
  for (const item of selectedAssets) {
    const taken = takenByKind.get(item.kind)!;
    const next = withOptionalSeries(
      { ...item, id: randomUUID(), name: uniqueName(item.name, taken, assetLimits.name) },
      targetSeries,
    );
    lib = await deps.library('library.save.one', { revision: lib.revision, asset: next });
    clonedAssets += 1;
  }

  let clonedModels = 0;
  for (const item of selectedModels) {
    const next = withOptionalSeries(
      { ...item, id: randomUUID(), name: uniqueName(item.name, takenModels, 32) },
      targetSeries,
    );
    modLib = await deps.models('model.save.one', { revision: modLib.revision, asset: next });
    clonedModels += 1;
  }

  let clonedAudios = 0;
  for (const item of selectedAudios) {
    const next = withOptionalSeries(
      { ...item, id: randomUUID(), name: uniqueName(item.name, takenAudios, 60), createdAt: new Date().toISOString() },
      targetSeries,
    );
    audLib = await deps.audioLibrary('audio.save.one', { revision: audLib.revision, asset: next });
    clonedAudios += 1;
  }

  return {
    targetSeries: targetSeries ?? null,
    cloned: { assets: clonedAssets, models: clonedModels, audios: clonedAudios },
    library: lib,
    models: modLib,
    audios: audLib,
  };
}

export async function exportAssetPack(deps: AssetPackDeps, rawParams: Record<string, unknown>): Promise<AssetPack> {
  const parsed = AssetExportRequestSchema.safeParse(rawParams);
  if (!parsed.success) {
    throw new StoreError('BAD_REQUEST', parsed.error.issues[0]?.message || '导出参数无效。');
  }
  const { series, assetIds, modelIds, audioIds, includeFiles = true } = parsed.data;
  const hasExplicitIds = Boolean(assetIds?.length || modelIds?.length || audioIds?.length);
  const root = resolve(deps.mediaRoot);

  const [lib, modLib, audLib] = await Promise.all([
    deps.library('library.list.all', {}),
    deps.models('model.list.all', {}),
    deps.audioLibrary('audio.list.all', {}),
  ]);

  const assets = lib.assets.filter((a) =>
    hasExplicitIds ? Boolean(assetIds?.includes(a.id)) : (series ? a.series === series : true),
  );
  const models = modLib.assets.filter((m) =>
    hasExplicitIds ? Boolean(modelIds?.includes(m.id)) : (series ? m.series === series : true),
  );
  const audios = audLib.assets.filter((a) =>
    hasExplicitIds ? Boolean(audioIds?.includes(a.id)) : (series ? a.series === series : true),
  );

  if (assets.length + models.length + audios.length === 0) {
    throw new StoreError('NOT_FOUND', '当前范围下没有可导出的素材或模型。');
  }

  const files: AssetPackFile[] = [];
  if (includeFiles) {
    const refs = collectPackRefs(assets, models, audios);
    const mediaDir = await ensureMediaDir(root);
    let totalBytes = 0;
    for (const ref of refs) {
      let bytes: Buffer;
      if (ref.kind === 'model') {
        bytes = await readModel(root, ref.id);
      } else if (ref.kind === 'image') {
        bytes = await readBounded(join(mediaDir, `${ref.id}.jpg`), MAX_IMAGE_BYTES);
        if (sha256Hex(bytes) !== ref.id || sniffImage(bytes) !== 'jpeg') {
          throw new StoreError('CORRUPT', `图片文件校验失败：${ref.id}`);
        }
      } else {
        bytes = await readBounded(join(mediaDir, `${ref.id}.mp3`), MAX_AUDIO_BYTES);
        if (sha256Hex(bytes) !== ref.id || !isMp3(bytes)) {
          throw new StoreError('CORRUPT', `音频文件校验失败：${ref.id}`);
        }
      }
      totalBytes += bytes.length;
      if (totalBytes > MAX_PACK_EMBED_BYTES) {
        throw new StoreError('TOO_LARGE', '资产包内嵌媒体体积超过 96 MiB 上限，请分批导出。');
      }
      files.push({ kind: ref.kind, id: ref.id, base64: bytes.toString('base64') });
    }
  }

  return AssetPackSchema.parse({
    version: 1,
    exportedAt: new Date().toISOString(),
    ...(series ? { sourceSeries: series } : {}),
    assets,
    models,
    audios,
    ...(files.length > 0 ? { files } : {}),
  });
}

export async function importAssetPack(
  deps: AssetPackDeps,
  rawParams: Record<string, unknown>,
  signal: AbortSignal,
) {
  const parsed = AssetImportRequestSchema.safeParse(rawParams);
  if (!parsed.success) {
    throw new StoreError('BAD_REQUEST', parsed.error.issues[0]?.message || '资产包格式无效。');
  }
  const { pack, targetSeries } = parsed.data;
  const root = resolve(deps.mediaRoot);
  // targetSeries === null 明确表示全局库；只有省略该字段的旧客户端才回退到来源项目。
  const resolvedSeries = targetSeries === null ? undefined : (targetSeries ?? pack.sourceSeries);

  // 先完整校验所有内嵌文件并确认引用的媒体要么随包提供、要么已存在于本地，
  // 全部通过后才开始落盘与入库，避免损坏或不全的资产包留下半个素材。
  const stagedFiles: Array<{ kind: AssetPackFile['kind']; bytes: Buffer }> = [];
  for (const file of pack.files ?? []) {
    signal.throwIfAborted();
    const bytes = Buffer.from(file.base64, 'base64');
    if (bytes.length === 0) throw new StoreError('BAD_REQUEST', `资产包包含空文件：${file.id}`);
    const digest = sha256Hex(bytes);
    if (digest !== file.id) {
      throw new StoreError('BAD_REQUEST', `资产包文件校验失败（SHA-256 不一致）：${file.id}`);
    }
    if (file.kind === 'model') {
      try {
        validateGlb(bytes);
      } catch {
        throw new StoreError('BAD_REQUEST', `资产包模型格式无效：${file.id}`);
      }
    } else if (file.kind === 'image') {
      if (bytes.length > MAX_IMAGE_BYTES || sniffImage(bytes) !== 'jpeg') {
        throw new StoreError('BAD_REQUEST', `资产包图片格式无效：${file.id}`);
      }
    } else {
      if (bytes.length > MAX_AUDIO_BYTES || !isMp3(bytes)) {
        throw new StoreError('BAD_REQUEST', `资产包音频格式无效：${file.id}`);
      }
    }
    stagedFiles.push({ kind: file.kind, bytes });
  }

  const embedded = new Set(stagedFiles.map((file, i) => `${file.kind}:${pack.files![i]!.id}`));
  const refs = collectPackRefs(pack.assets, pack.models, pack.audios);
  const mediaDir = join(root, 'media');
  const missingRefs: typeof refs = [];
  for (const ref of refs) {
    signal.throwIfAborted();
    if (embedded.has(`${ref.kind}:${ref.id}`)) continue;
    if (await localRefAvailable(root, mediaDir, ref)) continue;
    missingRefs.push(ref);
  }
  if (missingRefs.length > 0) {
    const kindLabel = { image: '图片', audio: '音频', model: '3D 模型' } as const;
    const detail = missingRefs.slice(0, 3).map((ref) => `${kindLabel[ref.kind]} ${ref.id.slice(0, 12)}…`).join('、');
    throw new StoreError(
      'BAD_REQUEST',
      `资产包缺少 ${missingRefs.length} 个引用的媒体文件且本地库不存在（${detail}${missingRefs.length > 3 ? ' 等' : ''}），未写入任何素材；请导出包含媒体文件的完整资产包后重试。`,
    );
  }

  let importedFiles = 0;
  for (const file of stagedFiles) {
    signal.throwIfAborted();
    if (file.kind === 'model') {
      await saveModel(root, file.bytes, signal);
    } else if (file.kind === 'image') {
      await saveMediaBytes(root, 'jpg', file.bytes, signal);
    } else {
      await saveMediaBytes(root, 'mp3', file.bytes, signal);
    }
    importedFiles += 1;
  }

  let lib = await deps.library('library.list.all', {});
  let modLib = await deps.models('model.list.all', {});
  let audLib = await deps.audioLibrary('audio.list.all', {});

  const targetKey = resolvedSeries ?? '';
  const takenByKind = new Map<LibraryAsset['kind'], Set<string>>([
    ['character', new Set(lib.assets.filter((a) => a.kind === 'character' && (a.series ?? '') === targetKey).map((a) => a.name))],
    ['scene', new Set(lib.assets.filter((a) => a.kind === 'scene' && (a.series ?? '') === targetKey).map((a) => a.name))],
    ['action', new Set(lib.assets.filter((a) => a.kind === 'action' && (a.series ?? '') === targetKey).map((a) => a.name))],
  ]);
  const takenModels = new Set(modLib.assets.filter((m) => (m.series ?? '') === targetKey).map((m) => m.name));
  const takenAudios = new Set(audLib.assets.filter((a) => (a.series ?? '') === targetKey).map((a) => a.name));

  let importedAssets = 0;
  for (const item of pack.assets) {
    signal.throwIfAborted();
    const taken = takenByKind.get(item.kind)!;
    const next = withOptionalSeries(
      { ...item, id: randomUUID(), name: uniqueName(item.name, taken, assetLimits.name) },
      resolvedSeries,
    );
    lib = await deps.library('library.save.one', { revision: lib.revision, asset: next });
    importedAssets += 1;
  }

  let importedModels = 0;
  for (const item of pack.models) {
    signal.throwIfAborted();
    const next = withOptionalSeries(
      { ...item, id: randomUUID(), name: uniqueName(item.name, takenModels, 32) },
      resolvedSeries,
    );
    modLib = await deps.models('model.save.one', { revision: modLib.revision, asset: next });
    importedModels += 1;
  }

  let importedAudios = 0;
  for (const item of pack.audios) {
    signal.throwIfAborted();
    const next = withOptionalSeries(
      { ...item, id: randomUUID(), name: uniqueName(item.name, takenAudios, 60), createdAt: new Date().toISOString() },
      resolvedSeries,
    );
    audLib = await deps.audioLibrary('audio.save.one', { revision: audLib.revision, asset: next });
    importedAudios += 1;
  }

  return {
    targetSeries: resolvedSeries ?? null,
    imported: { assets: importedAssets, models: importedModels, audios: importedAudios, files: importedFiles },
    library: lib,
    models: modLib,
    audios: audLib,
  };
}

function sendJsonResponse(res: ServerResponse, status: number, body: unknown): void {
  const buf = Buffer.from(JSON.stringify(body), 'utf8');
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', buf.length);
  res.setHeader('Cache-Control', 'no-store');
  res.end(buf);
}

async function readJsonBody(req: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > limit) throw new StoreError('TOO_LARGE', '请求体超出 128 MiB 限制。');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new StoreError('BAD_REQUEST', '请求不是有效的 JSON 资产包。');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new StoreError('BAD_REQUEST', '请求体必须是 JSON 对象。');
  }
  return parsed as Record<string, unknown>;
}

export async function serveAssetPackHttp(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AssetPackDeps,
  allowed: boolean,
): Promise<boolean> {
  const url = req.url ?? '';
  if (url !== '/assets/export' && url !== '/assets/import') return false;
  if (!allowed) {
    sendJsonResponse(res, 403, { error: '禁止跨源访问' });
    return true;
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendJsonResponse(res, 405, { error: '仅支持 POST' });
    return true;
  }
  // 只有客户端真正中途断开（请求未读完或响应未发完）时才中止；
  // Node 在请求体正常读完后也会触发 req 'close'，不能据此判定用户断开。
  const controller = new AbortController();
  let clientGone = false;
  const abortForDisconnect = () => {
    clientGone = true;
    if (!controller.signal.aborted) controller.abort();
  };
  req.on('aborted', abortForDisconnect);
  res.on('close', () => {
    if (!res.writableEnded) abortForDisconnect();
  });
  try {
    const body = await readJsonBody(req, MAX_PACK_HTTP_BYTES);
    if (url === '/assets/export') {
      const pack = await exportAssetPack(deps, body);
      sendJsonResponse(res, 200, pack);
    } else {
      const result = await importAssetPack(deps, body, controller.signal);
      sendJsonResponse(res, 200, result);
    }
  } catch (err) {
    if (clientGone || res.destroyed || res.writableEnded) return true;
    const aborted = err instanceof Error && err.name === 'AbortError';
    const status = aborted ? 499 : err instanceof StoreError
      ? (err.code === 'NOT_FOUND' ? 404 : err.code === 'TOO_LARGE' ? 413 : 400)
      : 500;
    const message = aborted ? '请求已中止，未完成资产包处理。' : err instanceof Error ? err.message : '资产包处理失败';
    sendJsonResponse(res, status, { error: message });
  }
  return true;
}
