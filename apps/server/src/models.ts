import { join, resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { z } from 'zod';
import { AssetId, ModelAssetSchema, ModelLibrarySchema, type ModelLibrary } from '@vmaker/shared';
import { queueLibrary } from './library-queue.js';
import { atomicSave } from './film.js';
import { readBounded, modelNodes } from './model-files.js';
import { StoreError } from './store.js';

const revision = z.number().int().nonnegative().safe();
const mutation = z.union([
  z.object({ method: z.literal('model.save.one'), params: z.object({ revision, asset: ModelAssetSchema }).strict() }),
  z.object({ method: z.literal('model.delete.one'), params: z.object({ revision, id: AssetId }).strict() }),
]);
const filename = 'models.json';
const MAX_LIBRARY_BYTES = 8 * 1024 * 1024;

async function read(root: string): Promise<ModelLibrary> {
  try {
    const data = await readBounded(join(root, filename), MAX_LIBRARY_BYTES);
    return ModelLibrarySchema.parse(JSON.parse(data.toString('utf8')));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { revision: 0, assets: [] };
    throw new StoreError('CORRUPT', '无法读取本机 3D 模型库，请检查 models.json 文件和权限。');
  }
}

async function update(root: string, method: string, params: Record<string, unknown>) {
  const library = await read(root);
  if (method === 'model.list.all' && !Object.keys(params).length) return library;
  const parsed = mutation.safeParse({ method, params });
  if (!parsed.success) throw new StoreError('BAD_REQUEST', '模型、编号或版本不符合要求。');
  const change = parsed.data;
  if (change.params.revision !== library.revision) {
    throw new StoreError('CONFLICT', '模型库已更新，请刷新后再编辑。');
  }
  const id = change.method === 'model.save.one' ? change.params.asset.id : change.params.id;
  const assets = library.assets.filter(a => a.id !== id);
  if (change.method === 'model.save.one') {
    const { asset } = change.params;
    if (assets.some(a => a.name === asset.name && (a.series ?? '') === (asset.series ?? ''))) {
      throw new StoreError('DUPLICATE', '该系列已有同名模型，请换个名称。');
    }
    if (asset.spec.base) await modelNodes(root, asset.spec.base);
    assets.unshift(asset);
  } else if (assets.length === library.assets.length) {
    throw new StoreError('NOT_FOUND', '模型不存在。');
  }
  const next = { revision: library.revision + 1, assets };
  const bytes = Buffer.from(JSON.stringify(next) + '\n');
  if (bytes.length > MAX_LIBRARY_BYTES) throw new StoreError('LIBRARY_FULL', '模型库已满，请先移除不需要的素材。');
  await mkdir(root, { recursive: true });
  await atomicSave(root, filename, bytes);
  return next;
}

export function createModels(directory: string) {
  const root = resolve(directory);
  return (method: string, params: Record<string, unknown>) =>
    queueLibrary(join(root, filename), () => update(root, method, params));
}
