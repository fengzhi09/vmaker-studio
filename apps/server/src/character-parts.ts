import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import {
  AssetId, ActionPlanSchema, CharacterPartsSchema, OutfitSchema, type CharacterParts, type Outfit,
} from '@vmaker/shared';
import { jpegSize, readCharacterSheet } from './characters.js';
import { atomicSave } from './film.js';
import { queueLibrary } from './library-queue.js';
import { MAX_IMAGE_BYTES, ensureMediaDir, sha256Hex } from './media-files.js';
import { readBounded } from './model-files.js';
import { StoreError } from './store.js';

const filename = 'character-parts.json';
const limit = 8 * 1024 * 1024;
const revision = z.number().int().nonnegative().safe();
const save = z.discriminatedUnion('kind', [
  z.object({ revision, kind: z.literal('outfit'), asset: OutfitSchema }).strict(),
  z.object({ revision, kind: z.literal('plan'), asset: ActionPlanSchema }).strict(),
]);
const remove = z.object({ revision, kind: z.enum(['outfit', 'plan']), id: AssetId }).strict();

async function read(root: string): Promise<CharacterParts> {
  try {
    const data = await readBounded(join(root, filename), limit);
    return CharacterPartsSchema.parse(JSON.parse(data.toString('utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { revision: 0, plans: [], outfits: [] };
    throw new StoreError('CORRUPT', '无法读取服装与动作库，请检查 character-parts.json 文件和权限。');
  }
}

async function checkImages(root: string, outfit: Outfit) {
  const signal = new AbortController().signal;
  try {
    const file = join(await ensureMediaDir(root), outfit.texture + '.jpg');
    const bytes = await readBounded(file, MAX_IMAGE_BYTES);
    if (sha256Hex(bytes) !== outfit.texture || !await jpegSize(bytes, signal)) throw new Error();
  } catch {
    throw new StoreError('TEXTURE_UNAVAILABLE', '贴图不存在或已损坏，请重新导入图片。');
  }
  if (outfit.sheet) await readCharacterSheet(root, outfit.sheet, signal);
  if (outfit.reference) await readCharacterSheet(root, outfit.reference, signal);
}

async function update(root: string, method: string, params: Record<string, unknown>) {
  const library = await read(root);
  if (method === 'parts.list.all' && !Object.keys(params).length) return library;
  const change = method === 'parts.save.one' ? save.safeParse(params).data
    : method === 'parts.delete.one' ? remove.safeParse(params).data : undefined;
  if (!change) throw new StoreError('BAD_REQUEST', '请检查服装或动作内容、编号和版本。');
  if (change.revision !== library.revision) throw new StoreError('CONFLICT', '服装与动作库已更新，请刷新后重试。');
  const key = change.kind === 'outfit' ? 'outfits' : 'plans';
  const id = 'asset' in change ? change.asset.id : change.id;
  const items = library[key].filter(item => item.id !== id);
  if ('asset' in change) {
    if (items.some(item => item.name === change.asset.name)) {
      throw new StoreError('DUPLICATE', '该分类已存在同名素材，请另取名称。');
    }
    if (change.kind === 'outfit') await checkImages(root, change.asset);
    items.unshift(change.asset);
  } else if (items.length === library[key].length) {
    throw new StoreError('NOT_FOUND', '未找到指定的服装或动作。');
  }
  const result = CharacterPartsSchema.safeParse({ ...library, [key]: items, revision: library.revision + 1 });
  if (!result.success) throw new StoreError('BAD_REQUEST', '无法保存，请检查是否与其他素材编号重复。');
  const bytes = Buffer.from(JSON.stringify(result.data) + '\n');
  if (bytes.length > limit) throw new StoreError('LIBRARY_FULL', '服装与动作库已满，请先移除不需要的素材。');
  await mkdir(root, { recursive: true });
  await atomicSave(root, filename, bytes);
  return result.data;
}

export function createCharacterParts(directory: string) {
  const root = resolve(directory);
  return (method: string, params: Record<string, unknown>) =>
    queueLibrary(join(root, filename), () => update(root, method, params));
}
