import { constants } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { AssetId, AudioLibraryAssetSchema, AudioLibrarySchema, type AudioLibrary } from '@vmaker/shared';
import { queueLibrary } from './library-queue.js';
import { atomicSave } from './film.js';
import { readBounded } from './model-files.js';
import { ensureMediaDir, isMp3, sha256Hex } from './media-files.js';
import { StoreError } from './store.js';

const revision = z.number().int().nonnegative().safe();
const mutation = z.union([
  z.object({ method: z.literal('audio.save.one'), params: z.object({ revision, asset: AudioLibraryAssetSchema }).strict() }),
  z.object({ method: z.literal('audio.delete.one'), params: z.object({ revision, id: AssetId }).strict() }),
]);
const filename = 'audio-library.json';
const MAX_LIBRARY_BYTES = 4 * 1024 * 1024;
const MAX_AUDIO_FILE_BYTES = 64 * 1024 * 1024;

async function verifyAudioMedia(root: string, src: string): Promise<void> {
  const dir = await ensureMediaDir(root);
  const filePath = join(dir, `${src}.mp3`);
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.size < 4 || info.size > MAX_AUDIO_FILE_BYTES) {
      throw new StoreError('BAD_REQUEST', '关联的音频文件无效或超出大小限制。');
    }
    const bytes = await handle.readFile();
    if (bytes.length !== info.size || !isMp3(bytes) || sha256Hex(bytes) !== src) {
      throw new StoreError('BAD_REQUEST', '关联的音频文件校验失败。');
    }
  } catch (err) {
    if (err instanceof StoreError) throw err;
    throw new StoreError('BAD_REQUEST', '关联的音频文件不存在或无法读取。');
  } finally {
    await handle?.close();
  }
}

async function read(root: string): Promise<AudioLibrary> {
  try {
    const data = await readBounded(join(root, filename), MAX_LIBRARY_BYTES);
    return AudioLibrarySchema.parse(JSON.parse(data.toString('utf8')));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { revision: 0, assets: [] };
    throw new StoreError('CORRUPT', '无法读取本机音乐库，请检查 audio-library.json 文件和权限。');
  }
}

async function update(root: string, method: string, params: Record<string, unknown>): Promise<AudioLibrary> {
  const library = await read(root);
  if (method === 'audio.list.all' && !Object.keys(params).length) return library;
  const parsed = mutation.safeParse({ method, params });
  if (!parsed.success) throw new StoreError('BAD_REQUEST', '音乐素材编号、版本或内容不符合要求。');
  const change = parsed.data;
  if (change.params.revision !== library.revision) {
    throw new StoreError('CONFLICT', '音乐库已更新，请刷新后再编辑。');
  }
  const id = change.method === 'audio.save.one' ? change.params.asset.id : change.params.id;
  const assets = library.assets.filter(a => a.id !== id);
  if (change.method === 'audio.save.one') {
    const { asset } = change.params;
    if (assets.some(a => a.name === asset.name && (a.series ?? '') === (asset.series ?? ''))) {
      throw new StoreError('DUPLICATE', '该系列音乐库已有同名素材，请换个名称。');
    }
    await verifyAudioMedia(root, asset.src);
    assets.unshift({ ...asset, createdAt: asset.createdAt ?? new Date().toISOString() });
  } else if (assets.length === library.assets.length) {
    throw new StoreError('NOT_FOUND', '音乐素材不存在。');
  }
  const next: AudioLibrary = { revision: library.revision + 1, assets };
  const bytes = Buffer.from(JSON.stringify(next, null, 2) + '\n');
  if (bytes.length > MAX_LIBRARY_BYTES) throw new StoreError('LIBRARY_FULL', '音乐库已满，请先移除不需要的素材。');
  await mkdir(root, { recursive: true });
  await atomicSave(root, filename, bytes);
  return next;
}

export function createAudioLibrary(directory: string) {
  const root = resolve(directory);
  return (method: string, params: Record<string, unknown>) =>
    queueLibrary(join(root, filename), () => update(root, method, params));
}
