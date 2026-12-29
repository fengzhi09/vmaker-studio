import { AsyncLocalStorage } from 'node:async_hooks';
import { constants } from 'node:fs';
import { mkdir, open, readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { atomicSave } from './film.js';
import { queueLibrary } from './library-queue.js';
import { geometryReportSchema } from './model-inspection.js';
import type { ModelReviewCheck, ModelReviewResult } from './model-review.js';
import { StoreError } from './store.js';

export type Patch = {
  refit?: boolean;
  liftCm?: number;
  armOutDeg?: number;
  swing?: number;
  curl?: number;
  leanDeg?: number;
  smooth?: number;
  hair?: string;
  shoes?: string;
};

export type Version = {
  id: string;
  runId: string;
  round: number;
  limit: number;
  baseSrc: string;
  parentSrc: string;
  src: string;
  key: string;
  action: string;
  createdAt: number;
  summary: string;
  patch: Patch;
  requestId?: string;
  tokens?: number;
  before: ModelReviewCheck[];
  review?: ModelReviewResult;
};

type RoundInfo = { runId: string; round: number; limit: number; baseSrc: string; src: string; key: string };
type CancelInfo = { baseSrc: string; key: string; runId: string; round: number };
type Pending = RoundInfo & { process: string; owner: string; startedAt: number };
type StoredRun = { runId: string; limit: number; versions: Version[] };
type SettledRound = {
  runId: string; round: number; limit: number; baseSrc: string; src: string; key: string;
  summary: string; at: number;
};
type Stored = { format: 1; baseSrc: string; key: string; runs: StoredRun[]; pending?: Pending; settled?: SettledRound[] };

const DIR_NAME = 'model-repairs';
const PROCESS_ID = randomUUID();
const MAX_RUNS = 10;
const MAX_SETTLED = 20;
const MAX_VERSION_BYTES = 64 * 1024;
const MAX_HISTORY_BYTES = 2 * 1024 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIGEST_RE = /^[a-f0-9]{64}$/;
const GEOMETRY_KEYS = new Set(['crouch', 'talk', 'raise', 'offer', 'walk']);
const CLIP_KEY_RE = /^clip:(?:0|[1-9]\d*)$/;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

const ownerContext = new AsyncLocalStorage<string>();
const pendingCleanups = new Map<string, () => void>();

export function withRepairOwner<T>(run: () => Promise<T>): Promise<T> {
  return ownerContext.run(randomUUID(), run);
}

function currentOwner(): string {
  return ownerContext.getStore() ?? PROCESS_ID;
}

const charLen = (value: string) => Array.from(value).length;

export function isRepairKey(key: string): boolean {
  return key.length > 0 && key.length <= 100 && (GEOMETRY_KEYS.has(key) || CLIP_KEY_RE.test(key));
}

const uuid = z.string().regex(UUID_RE, 'UUID 格式无效');
const digest = z.string().regex(DIGEST_RE, '模型摘要格式无效');
const keySchema = z.string().refine(isRepairKey, '仅支持 24fps 原始动作键（内置动作或 clip:N）');
const text = (max: number) => z.string().refine(value => {
  const trimmed = value.trim();
  return charLen(trimmed) >= 1 && charLen(trimmed) <= max
    && !CONTROL_RE.test(value) && !LONE_SURROGATE_RE.test(value);
}, `文本需为 1 到 ${max} 字且不含控制字符`);
const actionText = text(100);
const summaryText = text(300);
const requestIdText = text(200);
const colorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/, '颜色应为 #RRGGBB');
const tokenSchema = z.number().int().min(0).max(1_000_000_000);

const patchSchema = z.object({
  refit: z.boolean().optional(),
  liftCm: z.number().finite().min(-1).max(4).optional(),
  armOutDeg: z.number().finite().min(-3).max(12).optional(),
  swing: z.number().finite().min(0.8).max(1.25).optional(),
  curl: z.number().finite().min(-0.2).max(0.25).optional(),
  leanDeg: z.number().finite().min(-6).max(8).optional(),
  smooth: z.number().finite().min(0).max(0.65).optional(),
  hair: colorSchema.optional(),
  shoes: colorSchema.optional(),
}).strict();

const checkSchema = z.object({
  kind: z.enum(['穿模', '动作', '协调', '保真度']),
  status: z.enum(['issue', 'uncertain', 'clear']),
  frame: z.number().int().min(1),
  angle: z.union([z.literal(0), z.literal(90)]),
  evidence: text(120),
  fix: text(120),
}).strict();
const checksSchema = z.array(checkSchema).length(4)
  .refine(checks => new Set(checks.map(item => item.kind)).size === 4, '检查项缺失或重复');

const reviewSchema = z.object({
  model: z.literal('MiniMax-M4'),
  requestId: requestIdText.optional(),
  tokens: tokenSchema.optional(),
  checks: checksSchema,
  inspection: geometryReportSchema.optional(),
}).strict();

const roundSchema = z.object({
  runId: uuid,
  round: z.number().int().min(1).max(5),
  limit: z.number().int().min(1).max(5),
  baseSrc: digest,
  src: digest,
  key: keySchema,
}).strict().refine(value => value.round <= value.limit, '轮次不能超过上限');

const versionSchema = z.object({
  id: uuid,
  runId: uuid,
  round: z.number().int().min(1).max(5),
  limit: z.number().int().min(1).max(5),
  baseSrc: digest,
  parentSrc: digest,
  src: digest,
  key: keySchema,
  action: actionText,
  createdAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  summary: summaryText,
  patch: patchSchema,
  requestId: requestIdText.optional(),
  tokens: tokenSchema.optional(),
  before: checksSchema,
  review: reviewSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.round > value.limit) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '轮次不能超过上限' });
  }
  if (value.round === 1 && value.parentSrc !== value.baseSrc) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '首轮输入必须是起点模型' });
  }
  if (value.src === value.parentSrc) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '修复没有产生新模型' });
  }
  if (!hasPatchChange(value.patch)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '修复补丁没有实际变化' });
  }
  if (value.patch.refit === true && !CLIP_KEY_RE.test(value.key)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'refit 仅支持 clip:N 动作' });
  }
});

const pendingSchema = z.object({
  runId: uuid,
  round: z.number().int().min(1).max(5),
  limit: z.number().int().min(1).max(5),
  baseSrc: digest,
  src: digest,
  key: keySchema,
  process: z.string().min(1).max(100),
  owner: z.string().min(1).max(100),
  startedAt: z.number().int().min(0),
}).strict().refine(value => value.round <= value.limit, '轮次不能超过上限');

const runSchema = z.object({
  runId: uuid,
  limit: z.number().int().min(1).max(5),
  versions: z.array(versionSchema).min(1).max(5),
}).strict().refine(run => run.versions.every((version, index) =>
  version.round === index + 1 && version.round <= run.limit
  && version.runId === run.runId && version.limit === run.limit), '轮次记录不完整');

const settledSchema = z.object({
  runId: uuid,
  round: z.number().int().min(1).max(5),
  limit: z.number().int().min(1).max(5),
  baseSrc: digest,
  src: digest,
  key: keySchema,
  summary: summaryText,
  at: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
}).strict().refine(value => value.round <= value.limit, '轮次不能超过上限');

const storedSchema = z.object({
  format: z.literal(1),
  baseSrc: digest,
  key: keySchema,
  runs: z.array(runSchema).max(MAX_RUNS),
  pending: pendingSchema.optional(),
  settled: z.array(settledSchema).max(MAX_SETTLED).optional(),
}).strict().superRefine((value, ctx) => {
  const runIds = new Set<string>();
  const versionIds = new Set<string>();
  const settledIds = new Set<string>();
  for (const item of value.settled ?? []) {
    if (item.baseSrc !== value.baseSrc || item.key !== value.key) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: '模型或动作记录不匹配' });
      return;
    }
    const marker = item.runId + ':' + item.round;
    if (settledIds.has(marker)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: '重复的轮次结束记录' });
      return;
    }
    settledIds.add(marker);
  }
  for (const run of value.runs) {
    if (runIds.has(run.runId)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: '重复的运行编号' });
      return;
    }
    runIds.add(run.runId);
    for (const version of run.versions) {
      if (versionIds.has(version.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: '重复的版本编号' });
        return;
      }
      versionIds.add(version.id);
      if (version.baseSrc !== value.baseSrc || version.key !== value.key) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: '模型或动作记录不匹配' });
        return;
      }
    }
  }
});

function hasPatchChange(patch: Patch): boolean {
  return patch.refit === true
    || (patch.liftCm !== undefined && patch.liftCm !== 0)
    || (patch.armOutDeg !== undefined && patch.armOutDeg !== 0)
    || (patch.swing !== undefined && patch.swing !== 1)
    || (patch.curl !== undefined && patch.curl !== 0)
    || (patch.leanDeg !== undefined && patch.leanDeg !== 0)
    || (patch.smooth !== undefined && patch.smooth !== 0)
    || patch.hair !== undefined
    || patch.shoes !== undefined;
}

function location(root: string, baseSrc: string, key: string) {
  const dir = join(resolve(root), DIR_NAME, baseSrc);
  return { dir, file: join(dir, key + '.json'), filename: key + '.json' };
}

function cleanupKey(file: string, runId: string, round: number) {
  return file + '\0' + runId + '\0' + round;
}

function clearCleanup(cleanupId: string) {
  const remove = pendingCleanups.get(cleanupId);
  if (remove !== undefined) {
    pendingCleanups.delete(cleanupId);
    remove();
  }
}

async function readText(file: string): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new StoreError('CORRUPT', '无法读取本机修复历史，请检查文件权限。');
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_HISTORY_BYTES) {
      throw new StoreError('CORRUPT', '本机修复历史文件格式或大小无效。');
    }
    return await handle.readFile('utf8');
  } catch (err) {
    if (err instanceof StoreError) throw err;
    throw new StoreError('CORRUPT', '无法读取本机修复历史，请稍后重试。');
  } finally {
    await handle.close();
  }
}

async function readStored(baseSrc: string, key: string, file: string): Promise<Stored> {
  const raw = await readText(file);
  if (raw === undefined) return { format: 1, baseSrc, key, runs: [] };
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new StoreError('CORRUPT', '本机修复历史损坏，无法读取。');
  }
  const parsed = storedSchema.safeParse(json);
  if (!parsed.success || parsed.data.baseSrc !== baseSrc || parsed.data.key !== key) {
    throw new StoreError('CORRUPT', '本机修复历史损坏或与当前模型动作不匹配。');
  }
  return parsed.data;
}

async function writeStored(dir: string, filename: string, stored: Stored, signal?: AbortSignal) {
  if (signal?.aborted) throw new Error('操作已取消');
  const raw = JSON.stringify(stored, null, 2) + '\n';
  if (Buffer.byteLength(raw) > MAX_HISTORY_BYTES) {
    throw new StoreError('LIBRARY_FULL', '本机修复历史记录过大，请清理旧记录。');
  }
  await mkdir(dir, { recursive: true });
  await atomicSave(dir, filename, raw);
}

function assertSignal(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error('操作已取消');
}

function trimRuns(stored: Stored) {
  if (stored.runs.length > MAX_RUNS) stored.runs = stored.runs.slice(stored.runs.length - MAX_RUNS);
}

function parentAllowed(run: StoredRun, baseSrc: string, parentSrc: string, round: number): boolean {
  if (parentSrc === baseSrc) return true;
  return run.versions.some(version =>
    version.round < round && version.src === parentSrc && version.review !== undefined);
}

export async function beginRound(root: string, info: RoundInfo, signal: AbortSignal): Promise<void> {
  assertSignal(signal);
  const parsed = roundSchema.safeParse(info);
  if (!parsed.success) throw new StoreError('BAD_REQUEST', '修复轮次参数无效，请检查轮次、上限、模型编号和动作标识。');
  const { runId, round, limit, baseSrc, src, key } = parsed.data;
  if (round === 1 && src !== baseSrc) throw new StoreError('BAD_REQUEST', '首轮修复必须从起点模型开始。');
  const place = location(root, baseSrc, key);
  const cleanupId = cleanupKey(place.file, runId, round);
  await queueLibrary(place.file, async () => {
    assertSignal(signal);
    const stored = await readStored(baseSrc, key, place.file);
    if (stored.pending && stored.pending.process === PROCESS_ID) {
      throw new StoreError('BUSY', '当前修复轮次正在进行，请勿重复提交。');
    }
    if (stored.settled?.some(item => item.runId === runId && item.round === round)) {
      throw new StoreError('CONFLICT', '该修复轮次已结束且未产生新版本，不能重复登记以免重复计费。');
    }
    const run = stored.runs.find(item => item.runId === runId);
    if (round === 1) {
      if (run !== undefined) throw new StoreError('CONFLICT', '该修复运行的首轮已经登记，不能重复开始。');
    } else {
      if (run === undefined) throw new StoreError('BAD_REQUEST', '请先完成首轮修复，不能跳过轮次。');
      if (run.limit !== limit) throw new StoreError('BAD_REQUEST', '修复上限与首轮不一致，不能中途修改。');
      if (round > limit) throw new StoreError('BAD_REQUEST', '修复轮次不能超过设定上限。');
      if (run.versions.some(item => item.round === round)) {
        throw new StoreError('CONFLICT', '该修复轮次已经完成，不能重复登记。');
      }
      const previous = run.versions.find(item => item.round === round - 1);
      if (previous === undefined) throw new StoreError('BAD_REQUEST', '请按顺序完成上一轮修复，不能跳轮。');
      if (previous.review === undefined) {
        throw new StoreError('BAD_REQUEST', '上一轮尚未完成 M4 复验，不能开始下一轮。');
      }
      if (!parentAllowed(run, baseSrc, src, round)) {
        throw new StoreError('BAD_REQUEST', '本轮输入必须来自本次运行中已复验的版本或起点模型。');
      }
    }
    const owner = currentOwner();
    stored.pending = {
      runId, round, limit, baseSrc, src, key,
      process: PROCESS_ID, owner, startedAt: Date.now(),
    };
    await writeStored(place.dir, place.filename, stored, signal);
    if (signal.aborted) {
      delete stored.pending;
      await writeStored(place.dir, place.filename, stored);
      throw new Error('操作已取消');
    }
    clearCleanup(cleanupId);
    const onAbort = () => {
      pendingCleanups.delete(cleanupId);
      void releasePending(root, { baseSrc, key, runId, round }, PROCESS_ID, owner).catch(() => undefined);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    pendingCleanups.set(cleanupId, () => signal.removeEventListener('abort', onAbort));
  });
}

export async function saveVersion(root: string, version: Version, signal: AbortSignal): Promise<void> {
  assertSignal(signal);
  const parsed = versionSchema.safeParse(version);
  if (!parsed.success) throw new StoreError('BAD_REQUEST', '修复版本记录无效：请检查编号、摘要、补丁范围与检查项。');
  const data = parsed.data;
  if (Buffer.byteLength(JSON.stringify(data)) > MAX_VERSION_BYTES) {
    throw new StoreError('BAD_REQUEST', '修复版本记录过大。');
  }
  const place = location(root, data.baseSrc, data.key);
  const cleanupId = cleanupKey(place.file, data.runId, data.round);
  await queueLibrary(place.file, async () => {
    assertSignal(signal);
    const stored = await readStored(data.baseSrc, data.key, place.file);
    const pending = stored.pending;
    const owner = currentOwner();
    if (pending === undefined || pending.process !== PROCESS_ID || pending.owner !== owner
        || pending.runId !== data.runId || pending.round !== data.round || pending.limit !== data.limit
        || pending.baseSrc !== data.baseSrc || pending.key !== data.key || pending.src !== data.parentSrc) {
      throw new StoreError('CONFLICT', '本轮修复尚未登记、已取消或与登记信息不一致。');
    }
    if (stored.runs.some(run => run.versions.some(item => item.id === data.id))) {
      throw new StoreError('CONFLICT', '修复版本编号重复。');
    }
    const existing = stored.runs.find(run => run.runId === data.runId);
    if (data.round === 1) {
      if (existing !== undefined) throw new StoreError('CONFLICT', '该修复运行已存在首轮版本。');
      stored.runs.push({ runId: data.runId, limit: data.limit, versions: [data] });
    } else {
      if (existing === undefined) throw new StoreError('CONFLICT', '请先保存首轮修复版本。');
      if (existing.limit !== data.limit) throw new StoreError('CONFLICT', '修复上限与首轮不一致。');
      if (existing.versions.some(item => item.round === data.round)) {
        throw new StoreError('CONFLICT', '该修复轮次已有版本，请修改补丁后重新开始。');
      }
      const previous = existing.versions.find(item => item.round === data.round - 1);
      if (previous === undefined) throw new StoreError('CONFLICT', '缺少上一轮修复版本，不能跳轮。');
      if (previous.review === undefined) throw new StoreError('CONFLICT', '上一轮尚未完成 M4 复验。');
      if (!parentAllowed(existing, data.baseSrc, data.parentSrc, data.round)) {
        throw new StoreError('CONFLICT', '本轮输入必须来自本次运行中已复验的版本或起点模型。');
      }
      existing.versions.push(data);
    }
    delete stored.pending;
    trimRuns(stored);
    await writeStored(place.dir, place.filename, stored, signal);
    clearCleanup(cleanupId);
  });
}

async function releasePending(root: string, info: CancelInfo, processId: string, owner: string) {
  if (!UUID_RE.test(info.runId) || !Number.isInteger(info.round) || info.round < 1 || info.round > 5
      || !DIGEST_RE.test(info.baseSrc) || !isRepairKey(info.key)) return;
  const place = location(root, info.baseSrc, info.key);
  const cleanupId = cleanupKey(place.file, info.runId, info.round);
  await queueLibrary(place.file, async () => {
    if (!(await readText(place.file))) return;
    const stored = await readStored(info.baseSrc, info.key, place.file);
    const pending = stored.pending;
    if (pending === undefined || pending.process !== processId || pending.owner !== owner
        || pending.runId !== info.runId || pending.round !== info.round
        || pending.baseSrc !== info.baseSrc || pending.key !== info.key) return;
    delete stored.pending;
    await writeStored(place.dir, place.filename, stored);
    clearCleanup(cleanupId);
  });
}

export async function cancelRound(root: string, info: CancelInfo, signal?: AbortSignal): Promise<void> {
  assertSignal(signal);
  await releasePending(root, info, PROCESS_ID, currentOwner());
}

const settleSchema = z.object({
  baseSrc: digest,
  key: keySchema,
  runId: uuid,
  round: z.number().int().min(1).max(5),
  summary: summaryText,
}).strict();

export async function settleRound(
  root: string,
  info: CancelInfo & { summary: string },
  signal?: AbortSignal,
): Promise<void> {
  assertSignal(signal);
  const parsed = settleSchema.safeParse(info);
  if (!parsed.success) throw new StoreError('BAD_REQUEST', '修复轮次结束记录无效。');
  const { baseSrc, key, runId, round, summary } = parsed.data;
  const place = location(root, baseSrc, key);
  const cleanupId = cleanupKey(place.file, runId, round);
  await queueLibrary(place.file, async () => {
    assertSignal(signal);
    if (!(await readText(place.file))) return;
    const stored = await readStored(baseSrc, key, place.file);
    const pending = stored.pending;
    if (pending === undefined || pending.process !== PROCESS_ID || pending.owner !== currentOwner()
        || pending.runId !== runId || pending.round !== round
        || pending.baseSrc !== baseSrc || pending.key !== key) return;
    const existing = stored.settled?.filter(item => !(item.runId === runId && item.round === round)) ?? [];
    stored.settled = [...existing, {
      runId, round, limit: pending.limit, baseSrc, key, src: pending.src, summary, at: Date.now(),
    }].slice(-MAX_SETTLED);
    delete stored.pending;
    await writeStored(place.dir, place.filename, stored, signal);
    clearCleanup(cleanupId);
  });
}

export async function list(root: string, query: unknown, signal?: AbortSignal): Promise<Version[]> {
  assertSignal(signal);
  const parsed = z.object({ baseSrc: digest, key: keySchema }).strict().safeParse(query);
  if (!parsed.success) throw new StoreError('BAD_REQUEST', '请提供有效的模型编号和动作标识。');
  const { baseSrc, key } = parsed.data;
  const place = location(root, baseSrc, key);
  return queueLibrary(place.file, async () => {
    assertSignal(signal);
    const stored = await readStored(baseSrc, key, place.file);
    return stored.runs.flatMap(run => run.versions);
  });
}

export const history = list;

async function locateVersion(root: string, id: string, signal?: AbortSignal) {
  assertSignal(signal);
  const dirRoot = join(resolve(root), DIR_NAME);
  let bases;
  try {
    bases = await readdir(dirRoot, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new StoreError('CORRUPT', '无法读取本机修复历史目录。');
  }
  for (const base of bases) {
    assertSignal(signal);
    if (!base.isDirectory() || !DIGEST_RE.test(base.name)) continue;
    let files;
    try {
      files = await readdir(join(dirRoot, base.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of files) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const key = entry.name.slice(0, -'.json'.length);
      if (!isRepairKey(key)) continue;
      const baseSrc = base.name;
      const place = location(root, baseSrc, key);
      const found = await queueLibrary(place.file, async () => {
        try {
          const stored = await readStored(baseSrc, key, place.file);
          return stored.runs.flatMap(run => run.versions).find(version => version.id === id);
        } catch {
          return undefined;
        }
      });
      if (found !== undefined) return { baseSrc, key, place, version: found };
    }
  }
  return undefined;
}

export async function findVersion(root: string, id: string, signal?: AbortSignal): Promise<Version | undefined> {
  if (!UUID_RE.test(id)) throw new StoreError('BAD_REQUEST', '修复版本编号无效。');
  return (await locateVersion(root, id, signal))?.version;
}

export async function finish(
  root: string,
  versionId: string,
  review: ModelReviewResult,
  signal: AbortSignal,
): Promise<Version> {
  assertSignal(signal);
  if (!UUID_RE.test(versionId)) throw new StoreError('BAD_REQUEST', '修复版本编号无效。');
  const parsedReview = reviewSchema.safeParse(review);
  if (!parsedReview.success) throw new StoreError('BAD_REQUEST', 'M4 复验结果格式无效。');
  const located = await locateVersion(root, versionId, signal);
  if (located === undefined) throw new StoreError('NOT_FOUND', '未找到对应的修复版本。');
  const { baseSrc, key, place } = located;
  return queueLibrary(place.file, async () => {
    assertSignal(signal);
    const stored = await readStored(baseSrc, key, place.file);
    let updated: Version | undefined;
    for (const run of stored.runs) {
      const version = run.versions.find(item => item.id === versionId);
      if (version === undefined) continue;
      if (version.review !== undefined) {
        throw new StoreError('CONFLICT', '该修复版本已完成 M4 复验，每轮最多复验一次。');
      }
      version.review = parsedReview.data;
      if (Buffer.byteLength(JSON.stringify(version)) > MAX_VERSION_BYTES) {
        throw new StoreError('BAD_REQUEST', '修复版本记录过大。');
      }
      updated = version;
      break;
    }
    if (updated === undefined) throw new StoreError('NOT_FOUND', '未找到对应的修复版本。');
    await writeStored(place.dir, place.filename, stored, signal);
    return updated;
  });
}
