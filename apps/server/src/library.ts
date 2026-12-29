import { constants } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { AssetId, LibraryAssetSchema, LibrarySchema, isBuiltin, type Library } from '@vmaker/shared';
import { queueLibrary } from './library-queue.js';
import { atomicSave } from './film.js';
import { readCharacterSheet } from './characters.js';
import { readModel } from './model-files.js';
import { ensureMediaDir, MAX_IMAGE_BYTES, sha256Hex, sniffImage } from './media-files.js';
import { StoreError } from './store.js';

async function verifyAssetImage(root: string, id: string): Promise<void> {
  const dir = await ensureMediaDir(root);
  let handle;
  try {
    handle = await open(join(dir, `${id}.jpg`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.size < 4 || info.size > MAX_IMAGE_BYTES) {
      throw new StoreError('BAD_REQUEST', '关联的图片文件无效或超出大小限制。');
    }
    const bytes = await handle.readFile();
    if (bytes.length !== info.size || sha256Hex(bytes) !== id || sniffImage(bytes) !== 'jpeg') {
      throw new StoreError('BAD_REQUEST', '关联的图片文件校验失败。');
    }
  } catch (err) {
    if (err instanceof StoreError) throw err;
    throw new StoreError('BAD_REQUEST', '关联的图片文件不存在，请重新生成或导入。');
  } finally {
    await handle?.close();
  }
}

const filename = 'library.json';
const revision = z.number().int().nonnegative().safe();
const mutation = z.union([
  z.object({ method: z.literal('library.save.one'), params: z.object({ revision, asset: LibraryAssetSchema }).strict() }),
  z.object({ method: z.literal('library.delete.one'), params: z.object({ revision, id: AssetId }).strict() }),
]);

async function readLibrary(root: string): Promise<Library> {
  try {
    const file = await open(join(root, filename), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw new Error();
      const parsed = LibrarySchema.parse(JSON.parse(await file.readFile('utf8')));
      if (parsed.assets.some(item => isBuiltin(item.id))) throw new Error();
      return parsed;
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { revision: 0, assets: [] };
    throw new StoreError('CORRUPT', '无法读取本机素材库，请检查 library.json 文件和权限。');
  }
}

function edit(library: Library, change: z.infer<typeof mutation>): Library {
  if (change.params.revision !== library.revision) {
    throw new StoreError('CONFLICT', '素材库已在其他窗口更新，请刷新列表后重新编辑。');
  }
  const id = change.method === 'library.save.one' ? change.params.asset.id : change.params.id;
  if (isBuiltin(id)) throw new StoreError('READ_ONLY', '内置素材只能复制。');
  const existing = library.assets.find(a => a.id === id);
  const assets = library.assets.filter(a => a.id !== id);
  if (change.method === 'library.delete.one') {
    if (!existing) throw new StoreError('NOT_FOUND', '素材不存在。');
  } else {
    const { asset } = change.params;
    if (existing && existing.kind !== asset.kind) throw new StoreError('BAD_REQUEST', '无法更改素材类型。');
    if (assets.some(a => a.kind === asset.kind && a.name === asset.name && (a.series ?? '') === (asset.series ?? ''))) {
      throw new StoreError('DUPLICATE', '该系列分类已有同名素材，请换个名称。');
    }
    assets.unshift(asset);
  }
  return { revision: library.revision + 1, assets };
}

export function createLibrary(directory: string) {
  const root = resolve(directory);
  async function run(method: string, params: Record<string, unknown>): Promise<Library> {
    const library = await readLibrary(root);
    if (method === 'library.list.all' && !Object.keys(params).length) return library;
    const change = mutation.safeParse({ method, params });
    if (!change.success) throw new StoreError('BAD_REQUEST', '素材编号、版本或素材内容不合法。');
    const next = edit(library, change.data);
    if (change.data.method === 'library.save.one') {
      const { asset } = change.data.params;
      // 同一素材中一个图片/模型可能同时被 portrait、views、modelSrc、result.src 引用，同一保存内只校验一次。
      const verifiedImages = new Set<string>();
      const verifiedModels = new Set<string>();
      const ensureImage = async (id: string) => {
        if (verifiedImages.has(id)) return;
        await verifyAssetImage(root, id);
        verifiedImages.add(id);
      };
      const ensureModel = async (id: string) => {
        if (verifiedModels.has(id)) return;
        await readModel(root, id);
        verifiedModels.add(id);
      };
      if (asset.kind === 'character' && asset.design) {
        await readCharacterSheet(root, asset.design.sheet, new AbortController().signal, asset.design.layout);
        if (asset.design.src) await ensureModel(asset.design.src);
      }
      if (asset.kind === 'character' && asset.portrait) {
        await ensureImage(asset.portrait.id);
      }
      if (asset.kind === 'character' && asset.modelSrc) {
        await ensureModel(asset.modelSrc);
      }
      if (asset.kind === 'character' && asset.propReconstruction) {
        const views = asset.propReconstruction.views;
        if ('sheet' in views) {
          await ensureImage(views.sheet);
        } else {
          await ensureImage(views.front);
          await ensureImage(views.left);
          await ensureImage(views.back);
        }
        if (asset.propReconstruction.result) {
          await ensureModel(asset.propReconstruction.result.src);
        }
      }
      if (asset.kind === 'scene' && asset.image) {
        await ensureImage(asset.image.id);
      }
      if (asset.kind === 'scene' && asset.modelSrc) {
        await ensureModel(asset.modelSrc);
      }
    }
    await mkdir(root, { recursive: true });
    await atomicSave(root, filename, JSON.stringify(next, null, 2) + '\n');
    return next;
  }
  return async (method: string, params: Record<string, unknown>): Promise<Library> => {
    const { revision, assets } = await queueLibrary(join(root, filename), () => run(method, params));
    return { revision, assets };
  };
}
