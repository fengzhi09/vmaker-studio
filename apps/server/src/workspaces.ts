import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { WorkspaceContainerSchema, WorkspaceListSchema, type WorkspaceList } from '@vmaker/shared';
import { atomicSave } from './film.js';
import { queueLibrary } from './library-queue.js';
import { readBounded } from './model-files.js';
import { StoreError } from './store.js';

const filename = 'workspaces.json';
const MAX_BYTES = 2 * 1024 * 1024;
const revisionSchema = z.number().int().nonnegative().safe();
const mutation = z.union([
  z.object({
    method: z.literal('workspace.save.one'),
    params: z.object({ revision: revisionSchema, item: WorkspaceContainerSchema }).strict(),
  }),
  z.object({
    method: z.literal('workspace.delete.one'),
    params: z.object({ revision: revisionSchema, id: z.string().uuid() }).strict(),
  }),
]);

async function readList(root: string): Promise<WorkspaceList> {
  try {
    const data = await readBounded(join(root, filename), MAX_BYTES);
    return WorkspaceListSchema.parse(JSON.parse(data.toString('utf8')));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { revision: 0, items: [] };
    throw new StoreError('CORRUPT', '无法读取项目列表，请检查 workspaces.json 文件和权限。');
  }
}

async function update(root: string, method: string, params: Record<string, unknown>): Promise<WorkspaceList> {
  const list = await readList(root);
  if (method === 'workspace.list.all' && !Object.keys(params).length) return list;
  const parsed = mutation.safeParse({ method, params });
  if (!parsed.success) throw new StoreError('BAD_REQUEST', '项目名称、编号或版本不合法。');
  const change = parsed.data;
  if (change.params.revision !== list.revision) {
    throw new StoreError('CONFLICT', '项目列表已在其他窗口更新，请刷新后重试。');
  }
  const id = change.method === 'workspace.save.one' ? change.params.item.id : change.params.id;
  const rest = list.items.filter((item) => item.id !== id);
  if (change.method === 'workspace.save.one') {
    const item = change.params.item;
    if (rest.some((existing) => existing.name === item.name)) {
      throw new StoreError('DUPLICATE', `已存在同名项目「${item.name}」，请换个名称。`);
    }
    rest.unshift({
      ...item,
      ...(item.description?.trim() ? { description: item.description.trim() } : { description: undefined }),
      createdAt: item.createdAt ?? new Date().toISOString(),
    });
  } else if (rest.length === list.items.length) {
    throw new StoreError('NOT_FOUND', '未找到该项目。');
  }
  const next: WorkspaceList = { revision: list.revision + 1, items: rest };
  const bytes = Buffer.from(JSON.stringify(next, null, 2) + '\n', 'utf8');
  if (bytes.length > MAX_BYTES) throw new StoreError('LIBRARY_FULL', '项目数量已达上限。');
  await mkdir(root, { recursive: true });
  await atomicSave(root, filename, bytes);
  return next;
}

export function createWorkspaces(directory: string) {
  const root = resolve(directory);
  return (method: string, params: Record<string, unknown>) =>
    queueLibrary(join(root, filename), () => update(root, method, params));
}
