import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { readModel } from './model-files.js';
import { StoreError } from './store.js';

export type GeometryUnsupportedReport = { supported: false; reason: string };
export type ContactTarget = 'trousers' | 'skirt';
export type GeometrySupportedReport = {
  supported: true;
  samples: number;
  hz: 120;
  sole?: { minCm: number; frame: number; flightCm: number };
  ankle?: { rangeCm: number; frame: number };
  contactTarget?: ContactTarget;
  contact?: { count: number; frame?: number };
  opposition?: number;
};
export type GeometryReport = GeometryUnsupportedReport | GeometrySupportedReport;

const INSPECT_SCRIPT = fileURLToPath(new URL('../../../engines/godot/character/inspect_motion.py', import.meta.url));
const MAX_INSPECTION_MODEL_BYTES = 32 * 1024 * 1024;
const INSPECT_TIMEOUT_MS = 45_000;
const MAX_INSPECT_STDOUT = 256 * 1024;
const MAX_INSPECT_STDERR = 64 * 1024;
const CACHE_LIMIT = 16;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

export const inspectionKeySchema = z.string().min(1).max(100)
  .regex(/^[A-Za-z0-9][A-Za-z0-9:_-]*$/);
const sourceSchema = z.string().regex(/^[a-f0-9]{64}$/);
const requestSchema = z.object({ src: sourceSchema, key: inspectionKeySchema }).strict();

const READY_FRAMES = new Set(['crouch', 'talk', 'raise', 'offer', 'walk']);
const CLIP_KEY_RE = /^clip:(?:0|[1-9]\d*)$/;

function isGeometryKey(key: string): boolean {
  return READY_FRAMES.has(key) || CLIP_KEY_RE.test(key);
}

const reasonText = z.string().refine(text => {
  const trimmed = text.trim();
  return trimmed.length >= 1 && Array.from(trimmed).length <= 200
    && !CONTROL_RE.test(text) && !LONE_SURROGATE_RE.test(text);
});
const frameSchema = z.number().int().min(1);
const finiteCm = z.number().finite().min(-100_000).max(100_000);
const nonNegativeCm = z.number().finite().min(0).max(100_000);

const supportedReportSchema = z.object({
  supported: z.literal(true),
  samples: z.number().int().min(1).max(1_000_000_000),
  hz: z.literal(120),
  sole: z.object({
    minCm: finiteCm,
    frame: frameSchema,
    flightCm: nonNegativeCm,
  }).strict().optional(),
  ankle: z.object({
    rangeCm: nonNegativeCm,
    frame: frameSchema,
  }).strict().optional(),
  contactTarget: z.enum(['trousers', 'skirt']).optional(),
  contact: z.object({
    count: z.number().int().min(0).max(1_000_000_000),
    frame: frameSchema.optional(),
  }).strict().refine(
    value => (value.count === 0 ? value.frame === undefined : value.frame !== undefined),
    'contact 命中次数为 0 时不得给帧号，命中时必须给首个命中帧',
  ).optional(),
  opposition: z.number().finite().min(-1).max(1).optional(),
}).strict().refine(
  value => value.contactTarget === undefined || value.contact !== undefined,
  'contactTarget 需与 contact 同时提供；未覆盖时两项均不得出现',
).refine(
  value => value.sole !== undefined || value.ankle !== undefined
    || value.contact !== undefined || value.opposition !== undefined,
  '至少需要一项几何测量',
);

const unsupportedReportSchema = z.object({
  supported: z.literal(false),
  reason: reasonText,
}).strict();

export const geometryReportSchema = z.union([unsupportedReportSchema, supportedReportSchema]);

export function parseGeometryReport(raw: string): GeometryReport {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new StoreError('INSPECTION_FAILED', '本机几何抽查结果格式无效，请稍后重试。');
  }
  const parsed = geometryReportSchema.safeParse(value);
  if (!parsed.success) {
    throw new StoreError('INSPECTION_FAILED', '本机几何抽查结果格式无效，请稍后重试。');
  }
  return parsed.data;
}

const cache = new Map<string, GeometryReport>();

function cacheKey(root: string, src: string, key: string): string {
  return resolve(root) + '\0' + src + '\0' + key;
}

function cloneReport(report: GeometryReport): GeometryReport {
  return JSON.parse(JSON.stringify(report)) as GeometryReport;
}

function cacheGet(key: string): GeometryReport | undefined {
  const hit = cache.get(key);
  if (hit === undefined) return undefined;
  cache.delete(key);
  cache.set(key, hit);
  return cloneReport(hit);
}

function cacheSet(key: string, report: GeometryReport) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, cloneReport(report));
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function abortError(): Error {
  const error = new Error('操作已取消');
  error.name = 'AbortError';
  return error;
}

function runInspector(key: string, glb: Buffer, signal: AbortSignal): Promise<Buffer> {
  return new Promise<Buffer>((resolveOutput, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('python3', ['-B', INSPECT_SCRIPT, key], {
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      reject(new StoreError('INSPECTION_FAILED', '本机几何抽查启动失败，请确认已安装 python3。'));
      return;
    }
    let settled = false;
    let timedOut = false;
    let overflow = false;
    let spawnFailed = false;
    let onAbort: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const chunks: Buffer[] = [];
    let bytes = 0;
    let stderrBytes = 0;
    const killQuietly = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // 进程可能已退出
      }
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (onAbort) signal.removeEventListener('abort', onAbort);
      if (timer) clearTimeout(timer);
      fn();
    };
    onAbort = () => {
      killQuietly();
      finish(() => reject(abortError()));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      timedOut = true;
      killQuietly();
    }, INSPECT_TIMEOUT_MS);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_INSPECT_STDOUT) {
        overflow = true;
        killQuietly();
        return;
      }
      chunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      // 只计数并排空标准错误，避免管道阻塞，也不把内部细节回传给网页
      stderrBytes += chunk.length;
      if (stderrBytes > MAX_INSPECT_STDERR) {
        overflow = true;
        killQuietly();
      }
    });
    child.stdin?.on('error', () => {
      // 子进程提前退出时写入管道会 EPIPE，由 close 事件统一处理
    });
    child.on('error', () => {
      spawnFailed = true;
      finish(() => reject(new StoreError('INSPECTION_FAILED', '本机几何抽查启动失败，请确认已安装 python3。')));
    });
    child.on('close', (code: number | null) => {
      finish(() => {
        if (spawnFailed) {
          reject(new StoreError('INSPECTION_FAILED', '本机几何抽查启动失败，请确认已安装 python3。'));
          return;
        }
        if (signal.aborted) {
          reject(abortError());
          return;
        }
        if (timedOut) {
          reject(new StoreError('INSPECTION_FAILED', '本机几何抽查超时，请稍后重试。'));
          return;
        }
        if (overflow) {
          reject(new StoreError('INSPECTION_FAILED', '本机几何抽查输出过大，已中止。'));
          return;
        }
        if (code !== 0) {
          reject(new StoreError('INSPECTION_FAILED', '本机几何抽查失败，请稍后重试。'));
          return;
        }
        resolveOutput(Buffer.concat(chunks));
      });
    });
    try {
      child.stdin?.end(glb);
    } catch {
      killQuietly();
    }
  });
}

export async function inspectModel(params: unknown, root: string, signal: AbortSignal): Promise<GeometryReport> {
  if (signal.aborted) throw abortError();
  const parsed = requestSchema.safeParse(params);
  if (!parsed.success) {
    throw new StoreError('BAD_REQUEST', '请提供有效的模型编号（64位十六进制）与动作编号。');
  }
  const { src, key } = parsed.data;
  const keyOfCache = cacheKey(root, src, key);
  const cached = cacheGet(keyOfCache);
  if (cached !== undefined) return cached;

  const data = await readModel(root, src);
  if (signal.aborted) throw abortError();
  if (data.length > MAX_INSPECTION_MODEL_BYTES) {
    throw new StoreError('BAD_REQUEST', '模型超过 32 MiB，无法进行本机几何抽查。');
  }
  if (!isGeometryKey(key)) {
    const report: GeometryReport = {
      supported: false,
      reason: '该动作暂不支持本机几何抽查，请以画面检查为准。',
    };
    cacheSet(keyOfCache, report);
    return cloneReport(report);
  }

  const stdout = await runInspector(key, data, signal);
  if (signal.aborted) throw abortError();
  const report = parseGeometryReport(stdout.toString('utf8'));
  cacheSet(keyOfCache, report);
  return cloneReport(report);
}
