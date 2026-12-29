import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { commitTempFile, removeFileQuietly, writeTempBinary } from './media-files.js';
import { type ProjectStore, StoreError } from './store.js';

const id = z.string().uuid().regex(/^[a-f0-9-]{36}$/);
// 没有打开工程时，素材库请求共用一个用量目录，不创建空工程。
export const LIBRARY_USAGE_ID = '00000000-0000-0000-0000-000000000000';
const count = z.number().int().nonnegative().safe();
const positive = count.positive();
const query = z.object({ projectId: id }).strict();
const shotId = z.string().uuid().optional();
export const UsageContextSchema = query.extend({ shot: positive.optional(), shotId });
export type UsageContext = z.infer<typeof UsageContextSchema>;

const modelName = z.string().regex(/^[\w.:-]{1,180}$/).refine(name => !/^(sk|ak|pk)-/i.test(name));
const baseEntry = z.object({
  id, at: z.string().datetime({ offset: true }), shot: positive.optional(),
  model: modelName, status: z.enum(['ok', 'error', 'cancelled', 'unknown']),
  input: count.optional(), output: count.optional(),
  total: count.optional(), elapsedMs: positive.optional(),
}).strict();
const textEntry = baseEntry.extend({ cached: count.optional(), reasoning: count.optional() });
const audioEntry = baseEntry.omit({ input: true, output: true, total: true }).extend({
  stage: z.enum(['voice', 'music']), characters: count.optional(), frames: positive.optional(),
});
type AudioEntry = z.infer<typeof audioEntry>;
const entrySchema = z.discriminatedUnion('stage', [
  textEntry.extend({ stage: z.enum(['director', 'agent', 'assistant']) }),
  textEntry.extend({ stage: z.literal('code'), shotId, frames: positive.optional() }),
  baseEntry.extend({ stage: z.literal('image'), imageInput: count.optional() }),
]).transform(entry => {
  if (entry.total === undefined && entry.input !== undefined && entry.output !== undefined) {
    entry.total = count.safeParse(entry.input + entry.output).data;
  }
  return entry;
});
const recordSchema = z.union([entrySchema, audioEntry]);
type UsageEntry = z.infer<typeof entrySchema>;
type Receipt = z.infer<typeof recordSchema>;
export type UsageTarget = UsageContext & { root: string; stage: UsageEntry['stage']; frames?: number };
export type CaptureUsage = (response: unknown) => void;

const measured = count.optional().catch(undefined);
const imageEnvelope = z.object({
  usage: z.object({
    input_tokens: measured, output_tokens: measured, total_tokens: measured,
    input_tokens_details: z.object({ text_tokens: measured, image_tokens: measured }).nullish().catch(undefined),
    output_tokens_details: z.object({ image_tokens: measured }).nullish().catch(undefined),
  }),
});
const usageEnvelope = z.object({
  usage: z.object({
    prompt_tokens: measured, completion_tokens: measured, total_tokens: measured,
    prompt_tokens_details: z.object({ cached_tokens: measured }).nullish().catch(undefined),
    completion_tokens_details: z.object({ reasoning_tokens: measured }).nullish().catch(undefined),
    prompt_cache_hit_tokens: measured, cache_read_input_tokens: measured,
  }),
});

// 写盘失败时保留本进程已收到的回执，下次查询补写，避免把缺失请求误报为完整总量。
const pending = new Map<string, Set<Receipt>>();

async function directory(root: string, projectId: string, create: boolean) {
  const base = join(root, 'usage');
  const dir = join(base, id.parse(projectId));
  for (const path of [base, dir]) {
    if (create) await mkdir(path, { recursive: true, mode: 0o700 });
    if (!(await lstat(path)).isDirectory()) throw new Error('用量目录不合法');
  }
  return dir;
}

async function save(root: string, projectId: string, entry: Receipt) {
  const dir = await directory(root, projectId, true);
  const bytes = Buffer.from(JSON.stringify(recordSchema.parse(entry)) + '\n');
  const temp = await writeTempBinary(dir, 'part', bytes);
  try {
    await commitTempFile(temp, dir, entry.id + '.json');
  } catch (error) {
    await removeFileQuietly(temp);
    throw error;
  }
}

async function finishRequest(root: string, projectId: string, entry: Receipt, signal: AbortSignal, start: number) {
  entry.elapsedMs = Math.max(1, Math.round(performance.now() - start));
  if (signal.aborted) entry.status = 'cancelled';
  try {
    await save(root, projectId, entry);
  } catch {
    const key = resolve(root, 'usage', projectId);
    const queue = pending.get(key) ?? new Set<Receipt>();
    pending.set(key, queue.add(entry));
    console.warn('模型用量暂未保存，请检查用量目录和磁盘空间。');
  }
}

export type AudioStart = (model: string, voiceText?: string) => void;

/** 在参数与模型配置校验通过、即将请求时开始计量。只保留计费字数和实测源时长。 */
export async function measureAudio<T extends { frames: number } | { sourceFrames: number }>(
  root: string, context: UsageContext | undefined, stage: AudioEntry['stage'], signal: AbortSignal,
  request: (onStart: AudioStart) => Promise<T>,
): Promise<T> {
  if (!context) return request(() => {});
  let entry: AudioEntry | undefined;
  let start = 0;
  const onStart: AudioStart = (model, text) => {
    start = performance.now();
    entry = {
      id: randomUUID(), at: new Date().toISOString(), stage, shot: context.shot,
      model: modelName.safeParse(model).data ?? 'unknown', status: 'error',
    };
    if (stage === 'voice' && text !== undefined) {
      entry.characters = 0;
      for (const char of text) entry.characters += /\p{Script=Han}/u.test(char) ? 2 : 1;
    }
  };
  try {
    const result = await request(onStart);
    if (entry) {
      entry.status = 'ok';
      entry.frames = 'sourceFrames' in result ? result.sourceFrames : result.frames;
    }
    return result;
  } finally {
    if (entry) await finishRequest(root, context.projectId, entry, signal, start);
  }
}

/** 同一请求的流式用量是累计值。只替换本次明确给出的字段，不能把各块相加。 */
export async function measureRequest<T>(
  target: UsageTarget | undefined, model: string, signal: AbortSignal,
  request: (capture: CaptureUsage) => Promise<T>,
): Promise<T> {
  if (!target) return request(() => {});
  const entry: UsageEntry = {
    id: randomUUID(), at: new Date().toISOString(), stage: target.stage, shot: target.shot,
    model: modelName.safeParse(model).data ?? 'unknown', status: 'error',
  };
  if (entry.stage === 'code') {
    entry.shotId = target.shotId;
    entry.frames = target.frames;
  }
  const capture = (response: unknown) => {
    if (!response || typeof response !== 'object' || !('usage' in response)) return;
    if (entry.stage === 'image') {
      const usage = imageEnvelope.safeParse(response).data?.usage;
      if (!usage) return;
      const details = usage.input_tokens_details;
      entry.imageInput = details?.image_tokens;
      entry.input = usage.input_tokens;
      if (entry.input === undefined && details?.text_tokens !== undefined && entry.imageInput !== undefined) {
        entry.input = count.safeParse(details.text_tokens + entry.imageInput).data;
      }
      entry.output = usage.output_tokens_details?.image_tokens ?? usage.output_tokens;
      entry.total = usage.total_tokens;
      return;
    }
    const usage = usageEnvelope.safeParse(response).data?.usage;
    if (!usage) return;
    const cached = usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? usage.cache_read_input_tokens;
    entry.input = usage.prompt_tokens ?? entry.input;
    entry.cached = cached ?? entry.cached;
    entry.output = usage.completion_tokens ?? entry.output;
    // 推理是输出的子项。上游未拆分时留空，不再加到总数。
    entry.reasoning = usage.completion_tokens_details?.reasoning_tokens ?? entry.reasoning;
    entry.total = usage.total_tokens ?? entry.total;
  };
  const start = performance.now();
  try {
    const result = await request(capture);
    entry.status = 'ok';
    return result;
  } finally {
    await finishRequest(target.root, target.projectId, entry, signal, start);
  }
}

async function readEntry(dir: string, name: string): Promise<Receipt> {
  const file = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 4096) throw new Error('用量文件无效');
    const entry = recordSchema.parse(JSON.parse(await file.readFile('utf8')));
    if (name !== entry.id + '.json') throw new Error('记录编号不匹配');
    return entry;
  } finally {
    await file.close();
  }
}

async function readUsage(root: string, projectId: string, partial = false) {
  const key = resolve(root, 'usage', projectId);
  const queue = pending.get(key);
  const records: Receipt[] = [];
  let unavailable = false;
  try {
    if (queue) {
      for (const entry of queue) {
        await save(root, projectId, entry);
        queue.delete(entry);
      }
      if (pending.get(key) === queue) pending.delete(key);
    }
    const dir = await directory(root, projectId, false).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (dir) {
      for (const name of await readdir(dir)) {
        if (!name.endsWith('.json')) continue;
        try {
          records.push(await readEntry(dir, name));
        } catch (error) {
          if (!partial) throw error;
          unavailable = true;
        }
      }
    }
  } catch {
    if (!partial) throw new StoreError('CORRUPT', '工程用量记录不可读，请检查文件和权限。');
    unavailable = true;
  }
  records.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id));
  const entries = records.filter((e): e is Exclude<UsageEntry, { stage: 'image' }> =>
    e.stage !== 'image' && e.stage !== 'voice' && e.stage !== 'music');
  const images = records.filter(e => e.stage === 'image');
  const audio = records.filter((e): e is AudioEntry => e.stage === 'voice' || e.stage === 'music');
  return { entries, images, audio, unavailable };
}

export async function listUsage(root: string, params: unknown) {
  const parsed = query.safeParse(params);
  if (!parsed.success) throw new StoreError('BAD_REQUEST', '请提供有效的工程编号。');
  const { entries, images } = await readUsage(root, parsed.data.projectId);
  return images.length ? { entries, images } : { entries };
}

/** 工程和回执独立落盘，未保存的工程也会有真实请求。仅返回通过白名单的字段。 */
export async function usageOverview(root: string, store: ProjectStore, params: Record<string, unknown>) {
  if (Object.keys(params).length) throw new StoreError('BAD_REQUEST', '用量总览无需参数。');
  const names = new Map<string, string>();
  const unavailable = new Set<string>();
  const base = resolve(root, 'usage');
  try {
    for (const { id, name } of await store.list(key => unavailable.add(key))) names.set(id, name);
    for (const key of unavailable) names.set(key, '不可读工程 ' + key.slice(0, 8));
    const discover = (key: string) => {
      if (!names.has(key) && id.safeParse(key).success) {
        names.set(key, key === LIBRARY_USAGE_ID ? '素材库' : '未保存工程 ' + key.slice(0, 8));
      }
    };
    for (const key of pending.keys()) if (dirname(key) === base) discover(basename(key));
    const stat = await lstat(base).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (stat) {
      if (!stat.isDirectory()) throw new Error('用量目录不合法');
      for (const key of await readdir(base)) discover(key);
    }
  } catch {
    throw new StoreError('CORRUPT', '工程或用量目录不可读，请检查文件和权限。');
  }
  const projects = [];
  for (const [key, name] of names) {
    const data = await readUsage(root, key, true);
    projects.push({
      id: key, name, entries: data.entries, images: data.images, audio: data.audio,
      ...((data.unavailable || unavailable.has(key)) && { unavailable: true }),
    });
  }
  return { projects };
}
