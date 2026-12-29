import { constants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  AssemblyFitReportSchema,
  AssemblyFitRequestSchema,
  AssemblyFitResultSchema,
  DensityGuideSchema,
  IndustrialAuditMeasurementsSchema,
  IndustrialAuditRequestSchema,
  IndustrialAuditResultSchema,
  MAX_MODEL_BYTES,
  ModelSpecSchema,
  PROP_RECONSTRUCTION_DEFAULT_HEIGHT_M,
  PropReconstructionResultSchema,
  PropReconstructionRequestSchema,
  PropReconstructionStatusSchema,
  type AssemblyFitReport,
  type AssemblyFitRequest,
  type AssemblyFitResult,
  type AssemblyFitViewsRequest,
  type DensityDesign,
  type DensityGuide,
  type IndustrialAuditMeasurements,
  type IndustrialAuditRequest,
  type IndustrialAuditResult,
  type ModelSpec,
  type PropReconstructionEngine,
  type PropReconstructionResult,
  type PropReconstructionStatus,
} from '@vmaker/shared';
import {
  MAX_IMAGE_BYTES,
  ensureMediaDir,
  makeAbortError,
  sha256Hex,
  sniffImage,
  withMediaWorkspace,
} from './media-files.js';
import { readBounded, readModel, saveModel } from './model-files.js';
import { buildScene } from './scenes.js';
import { lookupDensityProfile } from './density-catalog.js';
import { StoreError } from './store.js';

const RECONSTRUCT_SCRIPT = fileURLToPath(new URL('../../../engines/reconstruction/reconstruct.py', import.meta.url));
const ASSEMBLY_SCRIPT = fileURLToPath(new URL('../../../engines/reconstruction/assembly.py', import.meta.url));
const INDUSTRIAL_AUDIT_SCRIPT = fileURLToPath(new URL('../../../engines/reconstruction/industrial_audit.py', import.meta.url));
const RECONSTRUCT_TIMEOUT_MS = 15 * 60 * 1000;
const ASSEMBLY_FIT_TIMEOUT_MS = 5 * 60 * 1000;
const INDUSTRIAL_AUDIT_TIMEOUT_MS = 5 * 60 * 1000;
const STATUS_TIMEOUT_MS = 10_000;
const MAX_CHILD_STDOUT = 256 * 1024;
const MAX_CHILD_STDERR = 64 * 1024;

/** 仅用于测试注入固定脚本/解释器与缩短超时；生产路径全部使用默认值。 */
export interface ReconstructOptions {
  scriptPath?: string;
  python?: string;
  timeoutMs?: number;
  statusTimeoutMs?: number;
}

/** 仅用于测试注入固定脚本/解释器与缩短超时；生产路径全部使用默认值。 */
export interface AssemblyFitOptions {
  scriptPath?: string;
  python?: string;
  timeoutMs?: number;
}

/** 仅用于测试注入固定脚本/解释器与缩短超时；生产路径全部使用默认值。 */
export interface IndustrialAuditOptions {
  scriptPath?: string;
  python?: string;
  timeoutMs?: number;
}

type ChildOutcome = {
  exitCode: number | null;
  stdout: Buffer;
  stderr: string;
  timedOut: boolean;
  overflow: boolean;
  spawnError: NodeJS.ErrnoException | null;
};

type RunChildOptions = {
  cwd?: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  timeoutMs: number;
  maxStdout: number;
};

const childResultSchema = PropReconstructionResultSchema.omit({ src: true });

const assemblyChildResultSchema = z.object({
  spec: ModelSpecSchema,
  report: AssemblyFitReportSchema,
}).strict();

const childErrorSchema = z.object({ error: z.string().min(1).max(500) }).strict();

const emptyParamsSchema = z.object({}).strict();

const PASS_ENV_KEYS = [
  'HOME',
  'PATH',
  'VMAKER_V5_HY3D_MODEL',
  'VMAKER_V5_PIXAL3D_ROOT',
  'VMAKER_V5_PIXAL3D_PYTHON',
  'VMAKER_V5_PIXAL3D_MODEL',
  'HF_HOME',
  'HF_HUB_CACHE',
  'HUGGINGFACE_HUB_CACHE',
  'TRANSFORMERS_CACHE',
  'HF_DATASETS_CACHE',
  'HF_XET_CACHE',
  'TORCH_HOME',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'CUDA_VISIBLE_DEVICES',
  'NVIDIA_VISIBLE_DEVICES',
  'LD_LIBRARY_PATH',
  'VIRTUAL_ENV',
  'CONDA_PREFIX',
  'CONDA_DEFAULT_ENV',
  'CONDA_SHLVL',
  'PYTHONNOUSERSITE',
  'PYTHONIOENCODING',
  'ATTN_BACKEND',
  'TZ',
  'USER',
  'LOGNAME',
  'SHELL',
] as const;

const SECRET_ENV_PARTS = [
  'KEY',
  'TOKEN',
  'SECRET',
  'PASS',
  'PWD',
  'AUTH',
  'CRED',
  'COOKIE',
  'SESSION',
  'BEARER',
  'PRIVATE',
] as const;

/** 同一数据目录一次只跑一个重建，避免并发占满 GPU 或写坏产物。 */
const activeRoots = new Set<string>();
const activeFitRoots = new Set<string>();
const activeAuditRoots = new Set<string>();

function pythonCommand(override?: string): string {
  if (override !== undefined) return override;
  const configured = process.env.VMAKER_V5_RECON_PYTHON?.trim();
  return configured || 'python3';
}

function isSecretEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return SECRET_ENV_PARTS.some((part) => upper.includes(part));
}

function childEnv(workdir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    LANG: 'C.UTF-8',
    PYTHONDONTWRITEBYTECODE: '1',
    TMPDIR: workdir,
    MPLCONFIGDIR: workdir,
    HF_HUB_OFFLINE: '1',
    TRANSFORMERS_OFFLINE: '1',
    HF_DATASETS_OFFLINE: '1',
    DIFFUSERS_OFFLINE: '1',
    HF_HUB_DISABLE_TELEMETRY: '1',
    DO_NOT_TRACK: '1',
    GIT_TERMINAL_PROMPT: '0',
    HTTP_PROXY: 'http://127.0.0.1:9',
    HTTPS_PROXY: 'http://127.0.0.1:9',
    ALL_PROXY: 'http://127.0.0.1:9',
    http_proxy: 'http://127.0.0.1:9',
    https_proxy: 'http://127.0.0.1:9',
    all_proxy: 'http://127.0.0.1:9',
    NO_PROXY: '',
    no_proxy: '',
  };
  for (const key of PASS_ENV_KEYS) {
    if (isSecretEnvKey(key)) continue;
    const value = process.env[key];
    if (typeof value === 'string' && value.trim()) env[key] = value;
  }
  return env;
}

function statusWorkdir(): string {
  return process.env.TMPDIR?.trim() || tmpdir();
}

const SECRET_VALUE_RE = /(?:sk|ak|pk)-[A-Za-z0-9_-]{8,}|\b(?:hf|gh[pousr])_[A-Za-z0-9]{10,}|\bAKIA[0-9A-Z]{16}\b|Bearer\s+[A-Za-z0-9._~+/=-]+|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/i;
const SECRET_ASSIGN_RE = /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|authorization|password|passwd|credential|session|cookie)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;'"]+)/gi;

function redactForLog(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/\b(?:sk|ak|pk)-[A-Za-z0-9_-]{8,}/g, '***')
    .replace(/\b(?:hf|gh[pousr])_[A-Za-z0-9]{10,}/g, '***')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '***')
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '***')
    .replace(/(\/\/)[^\s/@:]+:[^\s/@]+@/g, '$1***@')
    .replace(SECRET_ASSIGN_RE, '$1***')
    .slice(-1200);
}

function killChildTree(child: ReturnType<typeof spawn>): void {
  if (child.pid && process.platform !== 'win32') {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch {
      // 进程组可能已经结束，回退到单进程结束
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // 子进程可能已经退出
  }
}

function runChild(command: string, args: string[], options: RunChildOptions): Promise<ChildOutcome> {
  return new Promise<ChildOutcome>((resolvePromise, rejectPromise) => {
    if (options.signal.aborted) {
      rejectPromise(makeAbortError('操作已取消'));
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      resolvePromise({
        exitCode: null,
        stdout: Buffer.alloc(0),
        stderr: '',
        timedOut: false,
        overflow: false,
        spawnError: Object.assign(new Error('spawn failed'), { code: 'EINVAL' }) as NodeJS.ErrnoException,
      });
      return;
    }

    let settled = false;
    let timedOut = false;
    let overflow = false;
    let spawnError: NodeJS.ErrnoException | null = null;
    let stdoutBytes = 0;
    let stderr = '';
    const chunks: Buffer[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      options.signal.removeEventListener('abort', onAbort);
    };
    const settleResolve = (code: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise({
        exitCode: code,
        stdout: Buffer.concat(chunks),
        stderr,
        timedOut,
        overflow,
        spawnError,
      });
    };
    const onAbort = () => {
      if (settled) return;
      killChildTree(child);
      settled = true;
      cleanup();
      rejectPromise(makeAbortError('操作已取消'));
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (overflow) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > options.maxStdout) {
        overflow = true;
        killChildTree(child);
        return;
      }
      chunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-MAX_CHILD_STDERR);
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      spawnError = err;
      settleResolve(null);
    });
    child.on('close', (code: number | null) => {
      settleResolve(code);
    });
    options.signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killChildTree(child);
    }, options.timeoutMs);
    timer.unref?.();
  });
}

function unavailableStatus(reason: string): PropReconstructionStatus {
  return {
    engines: {
      'pixal3d-mv': { available: false, reason },
      'hunyuan3d-2mv': { available: false, reason },
      'visual-hull': { available: false, reason },
    },
  };
}

function parseStatusOutput(stdout: Buffer): PropReconstructionStatus {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(stdout).trim();
    const parsed = PropReconstructionStatusSchema.safeParse(JSON.parse(text));
    if (parsed.success) return parsed.data;
  } catch {
    // 输出无效时统一回退为不可用，不返回子进程原文
  }
  return unavailableStatus('本机重建引擎状态返回无效。');
}

export async function reconstructStatus(
  params: unknown,
  signal: AbortSignal,
  options: ReconstructOptions = {},
): Promise<PropReconstructionStatus> {
  if (signal.aborted) throw makeAbortError('操作已取消');
  if (!emptyParamsSchema.safeParse(params).success) {
    throw new StoreError('BAD_REQUEST', '模型重建状态请求不需要参数。');
  }
  const scriptPath = options.scriptPath ?? RECONSTRUCT_SCRIPT;
  const work = statusWorkdir();
  let outcome: ChildOutcome;
  try {
    outcome = await runChild(pythonCommand(options.python), [scriptPath, '--status'], {
      cwd: work,
      env: childEnv(work),
      signal,
      timeoutMs: options.statusTimeoutMs ?? STATUS_TIMEOUT_MS,
      maxStdout: MAX_CHILD_STDOUT,
    });
  } catch {
    if (signal.aborted) throw makeAbortError('操作已取消');
    return unavailableStatus('本机道具重建引擎尚未就绪。');
  }
  if (signal.aborted) throw makeAbortError('操作已取消');
  if (outcome.spawnError) {
    return unavailableStatus(outcome.spawnError.code === 'ENOENT'
      ? '未找到本机 Python 重建环境。'
      : '无法启动本机道具重建进程。');
  }
  if (outcome.timedOut) return unavailableStatus('本机重建引擎状态检查超时。');
  if (outcome.overflow) return unavailableStatus('本机重建引擎状态输出超出限制。');
  if (outcome.exitCode !== 0) return unavailableStatus('本机道具重建引擎尚未就绪。');
  return parseStatusOutput(outcome.stdout);
}

function childErrorDetail(stdout: Buffer): string | undefined {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(stdout).trim();
    const parsed = childErrorSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return undefined;
    const clean = parsed.data.error.replace(/[\p{Cc}\p{Cs}]/gu, ' ').trim();
    if (!clean || clean.length > 120) return undefined;
    if (clean.includes('/') || clean.includes('\\')) return undefined;
    if (SECRET_VALUE_RE.test(clean) || /(?:token|secret|password|api[_-]?key)\s*[:=]/i.test(clean)) return undefined;
    return clean;
  } catch {
    return undefined;
  }
}

type ViewInput = { name: string; id: string };

const STRUCTURE_SHEET_REQUIRED = '请生成或导入一张6列×5行的30格结构设计稿';

function requireStructureSheet(
  views: { sheet: string } | { front: string; left: string; back: string },
): { sheet: string } {
  if (!('sheet' in views)) {
    throw new StoreError('BAD_REQUEST', STRUCTURE_SHEET_REQUIRED);
  }
  return { sheet: views.sheet };
}

function viewInputs(views: { sheet: string }): ViewInput[] {
  return [{ name: 'sheet.jpg', id: views.sheet }];
}

async function readVerifiedJpeg(root: string, id: string, signal: AbortSignal): Promise<Buffer> {
  const dir = await ensureMediaDir(root);
  let handle;
  try {
    handle = await open(join(dir, `${id}.jpg`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.size < 4 || info.size > MAX_IMAGE_BYTES) {
      throw new StoreError('BAD_REQUEST', '重建视图图片无效或超出大小限制，请重新选择。');
    }
    const bytes = await handle.readFile({ signal });
    if (bytes.length !== info.size || sha256Hex(bytes) !== id || sniffImage(bytes) !== 'jpeg') {
      throw new StoreError('BAD_REQUEST', '重建视图图片校验失败，请重新选择。');
    }
    return bytes;
  } catch (err) {
    if (err instanceof StoreError) throw err;
    if (signal.aborted) throw makeAbortError('操作已取消');
    throw new StoreError('BAD_REQUEST', '找不到对应的重建视图图片文件。');
  } finally {
    await handle?.close();
  }
}

function parseChildResult(stdout: Buffer, engine: PropReconstructionEngine) {
  let raw: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(stdout).trim();
    if (!text) throw new Error('empty');
    raw = JSON.parse(text);
  } catch {
    throw new StoreError('RECONSTRUCT_FAILED', '道具重建返回结果格式无效，未保存模型。');
  }
  const parsed = childResultSchema.safeParse(raw);
  if (!parsed.success) {
    throw new StoreError('RECONSTRUCT_FAILED', '道具重建返回结果不符合契约，未保存模型。');
  }
  if (parsed.data.engine !== engine) {
    throw new StoreError('RECONSTRUCT_FAILED', '道具重建返回的引擎与请求不一致，未保存模型。');
  }
  return parsed.data;
}

function parseAssemblyChildResult(stdout: Buffer) {
  let raw: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(stdout).trim();
    if (!text) throw new Error('empty');
    raw = JSON.parse(text);
  } catch {
    throw new StoreError('ASSEMBLY_FIT_FAILED', '道具装配拟合返回结果格式无效，未保存模型。');
  }
  const parsed = assemblyChildResultSchema.safeParse(raw);
  if (!parsed.success) {
    throw new StoreError('ASSEMBLY_FIT_FAILED', '道具装配拟合返回结果不符合契约，未保存模型。');
  }
  return parsed.data;
}

function assemblyPartSignature(part: { name: string; shape: string }): string {
  return part.name + '\u0000' + part.shape;
}

function validateAssemblyFittedSpec(input: ModelSpec, output: ModelSpec): void {
  if (output.base) {
    throw new StoreError('ASSEMBLY_FIT_FAILED', '装配拟合结果不能包含导入基模，未保存模型。');
  }
  if (output.scultaScript !== undefined) {
    throw new StoreError('ASSEMBLY_FIT_FAILED', '装配拟合结果格式不符合契约，未保存模型。');
  }
  if (input.parts.length !== output.parts.length) {
    throw new StoreError('ASSEMBLY_FIT_FAILED', '装配拟合结果改动了部件数量，未保存模型。');
  }
  const before = input.parts.map(assemblyPartSignature).sort();
  const after = output.parts.map(assemblyPartSignature).sort();
  if (before.some((item, index) => item !== after[index])) {
    throw new StoreError('ASSEMBLY_FIT_FAILED', '装配拟合结果改动了部件名称或形状，未保存模型。');
  }
  const rotorBefore = input.parts.filter((part) => part.role === 'rotor').map(assemblyPartSignature).sort();
  const rotorAfter = output.parts.filter((part) => part.role === 'rotor').map(assemblyPartSignature).sort();
  if (
    rotorBefore.length !== rotorAfter.length ||
    rotorBefore.some((item, index) => item !== rotorAfter[index])
  ) {
    throw new StoreError('ASSEMBLY_FIT_FAILED', '装配拟合结果丢失了可动转子部件，未保存模型。');
  }
}

function isViewsAssemblyRequest(request: AssemblyFitRequest): request is AssemblyFitViewsRequest {
  return 'source' in request && request.source === 'views';
}

function validateViewsAssemblySpec(output: ModelSpec): void {
  if (output.base) {
    throw new StoreError('ASSEMBLY_FIT_FAILED', '装配拟合结果不能包含导入基模，未保存模型。');
  }
  if (output.scultaScript !== undefined) {
    throw new StoreError('ASSEMBLY_FIT_FAILED', '装配拟合结果不能包含脚本建模数据，未保存模型。');
  }
  if (output.parts.length === 0) {
    throw new StoreError('ASSEMBLY_FIT_FAILED', '装配拟合结果不能为空，未保存模型。');
  }
  if (!output.parts.some((part) => part.role === 'rotor')) {
    throw new StoreError('ASSEMBLY_FIT_FAILED', '装配拟合结果缺少可动转子部件，未保存模型。');
  }
  if (!output.parts.some((part) => part.role !== 'rotor')) {
    throw new StoreError('ASSEMBLY_FIT_FAILED', '装配拟合结果缺少壳体部件，未保存模型。');
  }
}

function validateViewsAssemblyReport(report: AssemblyFitReport): void {
  if (report.warnings.length === 0) {
    throw new StoreError('ASSEMBLY_FIT_FAILED', '装配拟合报告缺少观测与假设说明，未保存模型。');
  }
  if (!report.groups.some((group) => group.kind === 'wheel' && group.source !== 'prior')) {
    throw new StoreError('ASSEMBLY_FIT_FAILED', '装配拟合报告缺少轮子视图观测，未保存模型。');
  }
}

function assemblyFitErrorDetail(stdout: Buffer): string | undefined {
  const detail = childErrorDetail(stdout);
  if (!detail || !/[\u4e00-\u9fff]/.test(detail)) return undefined;
  return detail;
}

export async function reconstructProp(
  params: unknown,
  root: string,
  signal: AbortSignal,
  options: ReconstructOptions = {},
): Promise<PropReconstructionResult> {
  if (signal.aborted) throw makeAbortError('操作已取消');
  const parsed = PropReconstructionRequestSchema.safeParse(params);
  if (!parsed.success) {
    throw new StoreError('BAD_REQUEST', '道具重建参数无效，请检查引擎、精细度、高度和结构设计稿编号。');
  }
  const request = parsed.data;
  const views = requireStructureSheet(request.views);
  const heightM = request.heightM ?? PROP_RECONSTRUCTION_DEFAULT_HEIGHT_M;
  const home = resolve(root);
  if (activeRoots.has(home) || activeAuditRoots.has(home)) {
    throw new StoreError('BUSY', '正在重建道具模型，请等待本次重建完成。');
  }
  activeRoots.add(home);
  try {
    const scriptPath = options.scriptPath ?? RECONSTRUCT_SCRIPT;
    const inputs = viewInputs(views);
    const snapshots: Array<{ name: string; bytes: Buffer }> = [];
    for (const input of inputs) {
      snapshots.push({ name: input.name, bytes: await readVerifiedJpeg(home, input.id, signal) });
    }
    return await withMediaWorkspace(home, async (_mediaDir, work) => {
      const args = [
        scriptPath,
        '--engine', request.engine,
        '--detail', request.detail,
        '--height-m', String(heightM),
        '--output', join(work, 'result.glb'),
      ];
      for (const snapshot of snapshots) {
        const filePath = join(work, snapshot.name);
        await writeFile(filePath, snapshot.bytes, { flag: 'wx', mode: 0o600, signal });
      }
      args.push('--sheet', join(work, 'sheet.jpg'), '--require-structure');
      const outcome = await runChild(pythonCommand(options.python), args, {
        cwd: work,
        env: childEnv(work),
        signal,
        timeoutMs: options.timeoutMs ?? RECONSTRUCT_TIMEOUT_MS,
        maxStdout: MAX_CHILD_STDOUT,
      });
      if (signal.aborted) throw makeAbortError('操作已取消');
      if (outcome.spawnError) {
        if (outcome.spawnError.code === 'ENOENT') {
          throw new StoreError('ENGINE_UNAVAILABLE', '未找到本机 Python 重建环境，请检查 VMAKER_V5_RECON_PYTHON 或 python3。');
        }
        throw new StoreError('MODEL_FAILED', '无法启动本机道具重建进程。');
      }
      if (outcome.timedOut) {
        throw new StoreError('RECONSTRUCT_TIMEOUT', '道具三维重建超时，已停止，未保存模型。');
      }
      if (outcome.overflow) {
        throw new StoreError('RECONSTRUCT_FAILED', '道具重建输出超出限制，未保存模型。');
      }
      if (outcome.exitCode !== 0) {
        if (outcome.stderr.trim()) console.error('道具重建进程日志：', redactForLog(outcome.stderr));
        const detail = childErrorDetail(outcome.stdout);
        throw new StoreError(
          'RECONSTRUCT_FAILED',
          detail ? `道具重建失败：${detail}` : '道具重建失败，未生成可用模型。',
        );
      }
      const result = parseChildResult(outcome.stdout, request.engine);
      const outputPath = join(work, 'result.glb');
      let glb: Buffer;
      try {
        glb = await readBounded(outputPath, MAX_MODEL_BYTES);
      } catch {
        if (signal.aborted) throw makeAbortError('操作已取消');
        throw new StoreError('RECONSTRUCT_FAILED', '道具重建未生成有效的模型文件，未保存。');
      }
      let saved: { src: string };
      try {
        saved = await saveModel(home, glb, signal);
      } catch {
        if (signal.aborted) throw makeAbortError('操作已取消');
        throw new StoreError('RECONSTRUCT_FAILED', '道具重建输出的模型未通过格式校验，未保存。');
      }
      const warnings = result.warnings
        .map((item) => item.replace(/[\p{Cc}\p{Cs}]/gu, ' ').trim())
        .filter(Boolean);
      return PropReconstructionResultSchema.parse({
        src: saved.src,
        engine: result.engine,
        triangles: result.triangles,
        iou: result.iou,
        warnings,
      });
    });
  } catch (err) {
    if (signal.aborted) throw makeAbortError('操作已取消');
    if (err instanceof StoreError) throw err;
    throw new StoreError('RECONSTRUCT_FAILED', '道具重建失败，请检查本机重建引擎状态。');
  } finally {
    activeRoots.delete(home);
  }
}

export async function fitPropAssembly(
  params: unknown,
  root: string,
  signal: AbortSignal,
  options: AssemblyFitOptions = {},
): Promise<AssemblyFitResult> {
  if (signal.aborted) throw makeAbortError('操作已取消');
  const parsed = AssemblyFitRequestSchema.safeParse(params);
  if (!parsed.success) {
    throw new StoreError('BAD_REQUEST', '道具装配拟合参数无效，请检查名称、纯部件规格、转子、精细度、高度和结构设计稿编号。');
  }
  const request = parsed.data;
  const views = requireStructureSheet(request.views);
  const home = resolve(root);
  if (activeFitRoots.has(home) || activeAuditRoots.has(home)) {
    throw new StoreError('BUSY', '正在装配拟合道具模型，请等待本次拟合完成。');
  }
  activeFitRoots.add(home);
  try {
    const scriptPath = options.scriptPath ?? ASSEMBLY_SCRIPT;
    const selection = isViewsAssemblyRequest(request) ? request.densityDesign : undefined;
    let densityDesign: DensityDesign | undefined;
    if (selection) {
      // 仅服务端按用户选择读取同一 SQLite 密度库写入快照，客户端不得提交 profile。
      const profile = lookupDensityProfile(home, {
        style: selection.style,
        shell: selection.shell,
        form: selection.form,
        detail: request.detail,
      });
      densityDesign = { ...selection, profile };
    }
    const inputs = viewInputs(views);
    const snapshots: Array<{ name: string; bytes: Buffer }> = [];
    for (const input of inputs) {
      snapshots.push({ name: input.name, bytes: await readVerifiedJpeg(home, input.id, signal) });
    }
    return await withMediaWorkspace(home, async (_mediaDir, work) => {
      const requestPath = join(work, 'request.json');
      // Python 侧仅接受布尔 densityEnabled；剔除客户端选择字段，避免把新契约透传给旧校验。
      let childRequest: unknown = request;
      if (densityDesign) {
        const { densityDesign: _selection, ...rest } = request as typeof request & { densityDesign?: unknown };
        childRequest = { ...rest, densityEnabled: true };
      }
      await writeFile(requestPath, JSON.stringify(childRequest), { flag: 'wx', mode: 0o600, signal });
      for (const snapshot of snapshots) {
        await writeFile(join(work, snapshot.name), snapshot.bytes, { flag: 'wx', mode: 0o600, signal });
      }
      const args = [scriptPath, '--request', requestPath, '--sheet', join(work, 'sheet.jpg'), '--require-structure'];
      const outcome = await runChild(pythonCommand(options.python), args, {
        cwd: work,
        env: childEnv(work),
        signal,
        timeoutMs: options.timeoutMs ?? ASSEMBLY_FIT_TIMEOUT_MS,
        maxStdout: MAX_CHILD_STDOUT,
      });
      if (signal.aborted) throw makeAbortError('操作已取消');
      if (outcome.spawnError) {
        if (outcome.spawnError.code === 'ENOENT') {
          throw new StoreError('ENGINE_UNAVAILABLE', '未找到本机 Python 装配拟合环境，请检查 VMAKER_V5_RECON_PYTHON 或 python3。');
        }
        throw new StoreError('ASSEMBLY_FIT_FAILED', '无法启动本机装配拟合进程。');
      }
      if (outcome.timedOut) {
        throw new StoreError('ASSEMBLY_FIT_TIMEOUT', '道具装配拟合超时，已停止，未保存模型。');
      }
      if (outcome.overflow) {
        throw new StoreError('ASSEMBLY_FIT_FAILED', '道具装配拟合输出超出限制，未保存模型。');
      }
      if (outcome.exitCode !== 0) {
        if (outcome.stderr.trim()) console.error('道具装配拟合进程日志：', redactForLog(outcome.stderr));
        const detail = assemblyFitErrorDetail(outcome.stdout);
        throw new StoreError(
          'ASSEMBLY_FIT_FAILED',
          detail ? `道具装配拟合失败：${detail}` : '道具装配拟合失败，未生成可用模型。',
        );
      }
      const child = parseAssemblyChildResult(outcome.stdout);
      const report = AssemblyFitReportSchema.parse({
        ...child.report,
        warnings: child.report.warnings
          .map((item) => item.replace(/[\p{Cc}\p{Cs}]/gu, ' ').trim())
          .filter(Boolean),
      });
      if (isViewsAssemblyRequest(request)) {
        validateViewsAssemblySpec(child.spec);
        validateViewsAssemblyReport(report);
      } else {
        validateAssemblyFittedSpec(request.spec, child.spec);
      }
      // 仅在显式选择形状与质感设计时写入，构建与返回使用同一设计对象；旧请求与纯校正保持原样。
      const spec = densityDesign ? { ...child.spec, densityDesign } : child.spec;
      const built = await buildScene(
        { name: request.name, spec, detail: request.detail },
        home,
        signal,
      );
      return AssemblyFitResultSchema.parse({ src: built.src, spec, report });
    });
  } catch (err) {
    if (signal.aborted) throw makeAbortError('操作已取消');
    if (err instanceof StoreError) throw err;
    throw new StoreError('ASSEMBLY_FIT_FAILED', '道具装配拟合失败，请检查本机装配求解环境。');
  } finally {
    activeFitRoots.delete(home);
  }
}

const MAX_DENSITY_GUIDE_JSON_BYTES = 16 * 1024 * 1024;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 从已验证 GLB 的根 SceneRoot 节点（或根场景）extras 读取预算记录，有界解析且异常安全。 */
function readDensityGuideFromGlb(modelBytes: Buffer): unknown {
  try {
    if (modelBytes.length < 20) return undefined;
    if (modelBytes.readUInt32LE(0) !== 0x46546c67 || modelBytes.readUInt32LE(4) !== 2) return undefined;
    const declared = modelBytes.readUInt32LE(8);
    if (declared < 20 || declared > modelBytes.length) return undefined;
    const jsonLength = modelBytes.readUInt32LE(12);
    if (jsonLength === 0 || jsonLength > declared - 20 || jsonLength > MAX_DENSITY_GUIDE_JSON_BYTES) return undefined;
    if (modelBytes.readUInt32LE(16) !== 0x4e4f534a) return undefined;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(modelBytes.subarray(20, 20 + jsonLength));
    const gltf = JSON.parse(text) as unknown;
    if (!isPlainRecord(gltf)) return undefined;
    const scenes = Array.isArray(gltf.scenes) ? gltf.scenes : [];
    const sceneIndex = typeof gltf.scene === 'number' && Number.isInteger(gltf.scene) && gltf.scene >= 0 && gltf.scene < scenes.length
      ? gltf.scene
      : scenes.length > 0 ? 0 : -1;
    const scene = sceneIndex >= 0 && isPlainRecord(scenes[sceneIndex]) ? scenes[sceneIndex] as Record<string, unknown> : undefined;
    const nodes = Array.isArray(gltf.nodes) ? gltf.nodes : [];
    let sceneRootNode: Record<string, unknown> | undefined;
    if (scene && Array.isArray(scene.nodes)) {
      for (const nodeIndex of scene.nodes) {
        if (typeof nodeIndex !== 'number' || !Number.isInteger(nodeIndex) || nodeIndex < 0 || nodeIndex >= nodes.length) continue;
        const node = nodes[nodeIndex];
        if (isPlainRecord(node) && node.name === 'SceneRoot') {
          if (sceneRootNode) return undefined;
          sceneRootNode = node;
        }
      }
    }
    const extras = sceneRootNode && isPlainRecord(sceneRootNode.extras)
      ? sceneRootNode.extras
      : scene && isPlainRecord(scene.extras) ? scene.extras : undefined;
    if (!extras) return undefined;
    return extras.densityGuide;
  } catch {
    return undefined;
  }
}

function parseDensityGuide(modelBytes: Buffer, measurements: IndustrialAuditMeasurements): DensityGuide | undefined {
  try {
    const raw = readDensityGuideFromGlb(modelBytes);
    if (raw === undefined) return undefined;
    const parsed = DensityGuideSchema.safeParse(raw);
    if (!parsed.success) return undefined;
    const guide = parsed.data;
    let triangleSum = 0;
    let pixelSum = 0;
    for (const item of guide.items) {
      triangleSum += item.triangles;
      pixelSum += item.pixels;
    }
    // 必须与实测整机逐项闭合，避免外来记录篡改或遗漏；缺失或无效时直接不返回。
    if (triangleSum !== measurements.validTriangles || pixelSum !== measurements.subjectPixels) return undefined;
    return guide;
  } catch {
    return undefined;
  }
}

function industrialAuditErrorDetail(stdout: Buffer): string | undefined {
  const detail = childErrorDetail(stdout);
  if (!detail || !/[\u4e00-\u9fff]/.test(detail)) return undefined;
  return detail;
}

function parseIndustrialAuditOutput(stdout: Buffer): IndustrialAuditMeasurements {
  let raw: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(stdout).trim();
    if (!text) throw new Error('empty');
    raw = JSON.parse(text);
  } catch {
    throw new StoreError('INDUSTRIAL_AUDIT_FAILED', '工业产品复核返回结果格式无效。');
  }
  const parsed = IndustrialAuditMeasurementsSchema.safeParse(raw);
  if (!parsed.success) {
    throw new StoreError('INDUSTRIAL_AUDIT_FAILED', '工业产品复核返回结果不符合契约。');
  }
  return parsed.data;
}

export async function auditIndustrialModel(
  params: unknown,
  root: string,
  signal: AbortSignal,
  options: IndustrialAuditOptions = {},
): Promise<IndustrialAuditResult> {
  if (signal.aborted) throw makeAbortError('操作已取消');
  const parsed = IndustrialAuditRequestSchema.safeParse(params);
  if (!parsed.success) {
    throw new StoreError('BAD_REQUEST', '工业产品复核参数无效，请检查结构设计稿编号、模型编号和设计参考高度。');
  }
  const request: IndustrialAuditRequest = parsed.data;
  const home = resolve(root);
  if (activeAuditRoots.has(home) || activeRoots.has(home) || activeFitRoots.has(home)) {
    throw new StoreError('BUSY', '正在对该工作目录执行建模或复核，请等待本次操作完成。');
  }
  activeAuditRoots.add(home);
  try {
    const scriptPath = options.scriptPath ?? INDUSTRIAL_AUDIT_SCRIPT;
    const sheetBytes = await readVerifiedJpeg(home, request.sheet, signal);
    const modelBytes = await readModel(home, request.src);
    return await withMediaWorkspace(home, async (_mediaDir, work) => {
      const sheetPath = join(work, 'sheet.jpg');
      const modelPath = join(work, 'model.glb');
      await writeFile(sheetPath, sheetBytes, { flag: 'wx', mode: 0o600, signal });
      await writeFile(modelPath, modelBytes, { flag: 'wx', mode: 0o600, signal });
      const outcome = await runChild(
        pythonCommand(options.python),
        [scriptPath, '--sheet', sheetPath, '--model', modelPath],
        {
          cwd: work,
          env: childEnv(work),
          signal,
          timeoutMs: options.timeoutMs ?? INDUSTRIAL_AUDIT_TIMEOUT_MS,
          maxStdout: MAX_CHILD_STDOUT,
        },
      );
      if (signal.aborted) throw makeAbortError('操作已取消');
      if (outcome.spawnError) {
        if (outcome.spawnError.code === 'ENOENT') {
          throw new StoreError('ENGINE_UNAVAILABLE', '未找到本机 Python 工业复核环境，请检查 VMAKER_V5_RECON_PYTHON 或 python3。');
        }
        throw new StoreError('INDUSTRIAL_AUDIT_FAILED', '无法启动本机工业复核进程。');
      }
      if (outcome.timedOut) {
        throw new StoreError('INDUSTRIAL_AUDIT_TIMEOUT', '工业产品复核超时，已停止。');
      }
      if (outcome.overflow) {
        throw new StoreError('INDUSTRIAL_AUDIT_FAILED', '工业产品复核输出超出限制。');
      }
      if (outcome.exitCode !== 0) {
        if (outcome.stderr.trim()) console.error('工业产品复核进程日志：', redactForLog(outcome.stderr));
        const detail = industrialAuditErrorDetail(outcome.stdout);
        throw new StoreError(
          'INDUSTRIAL_AUDIT_FAILED',
          detail ? `工业产品复核失败：${detail}` : '工业产品复核失败，未生成可用结果。',
        );
      }
      const measurements = parseIndustrialAuditOutput(outcome.stdout);
      const warnings = measurements.warnings
        .map((item) => item.replace(/[\p{Cc}\p{Cs}]/gu, ' ').trim())
        .filter(Boolean);
      const densityGuide = parseDensityGuide(modelBytes, measurements);
      return IndustrialAuditResultSchema.parse({
        ...measurements,
        schema: 'vmaker.industrial-audit.v1',
        sheet: request.sheet,
        src: request.src,
        heightM: request.heightM,
        warnings,
        ratio: measurements.validTriangles / measurements.subjectPixels,
        heightErrorMm: (measurements.sizeM[1] - request.heightM) * 1000,
        ...(densityGuide ? { densityGuide } : {}),
        reviewRequired: true,
      });
    });
  } catch (err) {
    if (signal.aborted) throw makeAbortError('操作已取消');
    if (err instanceof StoreError) throw err;
    throw new StoreError('INDUSTRIAL_AUDIT_FAILED', '工业产品复核失败，请检查模型、结构设计稿与本机复核环境。');
  } finally {
    activeAuditRoots.delete(home);
  }
}
