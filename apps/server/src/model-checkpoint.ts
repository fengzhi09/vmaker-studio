import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { ModelSpecSchema, type ModelSpec } from '@vmaker/shared';
import { commitTempFile, removeFileQuietly, sha256Hex, writeTempBinary } from './media-files.js';

/** 统一参考图建模断点仅保留短时窗口，供 scene.build.one 失败后的下一次重试免计费恢复。 */
export const MODEL_CHECKPOINT_TTL_MS = 10 * 60 * 1000;

const DIR_NAME = 'model-checkpoints';
const KEY_VERSION = 'vmaker-model-checkpoint-v1';
const MAX_ENTRY_BYTES = 1024 * 1024;
const KEY_RE = /^[a-f0-9]{64}$/;
const ENTRY_FILE_RE = /^[a-f0-9]{64}\.json$/;

export type ModelCheckpointKeyInput = {
  projectId: string;
  subject: string;
  prompt: string;
  referenceImageId: string;
  detail: string;
  method: string;
  model: string;
};

/** 真实稳定内容键：同一项目同一首次统一参考图建模请求（含生成方式/模型）才得到相同键。 */
export function modelCheckpointKey(input: ModelCheckpointKeyInput): string {
  return sha256Hex(Buffer.from(JSON.stringify([
    KEY_VERSION,
    input.projectId,
    input.subject,
    input.prompt,
    input.referenceImageId,
    input.detail,
    input.method,
    input.model,
  ]), 'utf8'));
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}

/** 声明式 spec 的稳定内容哈希，用于 scene.build.one 成功后失效对应断点。 */
export function modelSpecHash(spec: ModelSpec): string {
  return sha256Hex(Buffer.from(stableStringify(spec), 'utf8'));
}

const EntrySchema = z.object({
  version: z.literal(1),
  createdAt: z.number().int().nonnegative(),
  specHash: z.string().regex(KEY_RE),
  spec: ModelSpecSchema,
}).strict();

type Entry = z.infer<typeof EntrySchema>;

async function readCheckpointDir(root: string): Promise<string | undefined> {
  const dir = join(root, DIR_NAME);
  try {
    const info = await lstat(dir);
    if (info.isSymbolicLink() || !info.isDirectory()) return undefined;
    return dir;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

async function ensureCheckpointDir(root: string): Promise<string> {
  if (typeof root !== 'string' || !root.trim()) throw new Error('数据目录无效');
  const dir = join(root, DIR_NAME);
  await mkdir(dir, { recursive: true });
  const info = await lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('建模断点目录不安全');
  return dir;
}

async function readEntryFile(path: string, signal?: AbortSignal): Promise<Entry | undefined> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.size < 2 || info.size > MAX_ENTRY_BYTES) return undefined;
    const raw = await handle.readFile({ signal });
    if (raw.length !== info.size) return undefined;
    const parsed = EntrySchema.safeParse(JSON.parse(raw.toString('utf8')));
    if (!parsed.success) return undefined;
    if (parsed.data.spec.base) return undefined;
    if (modelSpecHash(parsed.data.spec) !== parsed.data.specHash) return undefined;
    return parsed.data;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** 读取未过期的最近一次声明式 spec；任何损坏、过期或不可用情况返回 undefined，不抛非 abort 错误。 */
export async function readModelCheckpoint(
  root: string,
  key: string,
  signal: AbortSignal,
  now = Date.now(),
): Promise<ModelSpec | undefined> {
  signal.throwIfAborted();
  if (!KEY_RE.test(key)) return undefined;
  const dir = await readCheckpointDir(root);
  if (!dir) return undefined;
  signal.throwIfAborted();
  const entry = await readEntryFile(join(dir, `${key}.json`), signal);
  signal.throwIfAborted();
  if (!entry) return undefined;
  const age = now - entry.createdAt;
  if (age < 0 || age > MODEL_CHECKPOINT_TTL_MS) return undefined;
  return entry.spec;
}

/** 原子写入最近一次已通过 schema 校验的首次声明式 spec（不保存原图、提示词或密钥）。 */
export async function writeModelCheckpoint(
  root: string,
  key: string,
  spec: ModelSpec,
  signal: AbortSignal,
  now = Date.now(),
): Promise<void> {
  signal.throwIfAborted();
  if (!KEY_RE.test(key) || spec.base) return;
  const checked = ModelSpecSchema.safeParse(spec);
  if (!checked.success || checked.data.base) return;
  const entry: Entry = {
    version: 1,
    createdAt: Math.trunc(now),
    specHash: modelSpecHash(checked.data),
    spec: checked.data,
  };
  const data = Buffer.from(JSON.stringify(entry));
  if (data.length > MAX_ENTRY_BYTES) return;
  const dir = await ensureCheckpointDir(root);
  signal.throwIfAborted();
  const temp = await writeTempBinary(dir, 'part', data);
  try {
    await commitTempFile(temp, dir, `${key}.json`, signal);
  } catch (err) {
    await removeFileQuietly(temp);
    throw err;
  }
}

/** scene.build.one 成功产出 GLB 后，按 spec 内容哈希清除对应断点，防止已完成资产被再次复用。 */
export async function invalidateModelCheckpoints(root: string, spec: ModelSpec): Promise<void> {
  if (spec.base) return;
  const targetHash = modelSpecHash(spec);
  let dir: string | undefined;
  try {
    dir = await readCheckpointDir(root);
  } catch {
    return;
  }
  if (!dir) return;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  await Promise.all(names.filter((name) => ENTRY_FILE_RE.test(name)).map(async (name) => {
    const entry = await readEntryFile(join(dir, name));
    if (entry && entry.specHash === targetHash) {
      await unlink(join(dir, name)).catch(() => undefined);
    }
  }));
}
