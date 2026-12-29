import processes, { type ChildProcessByStdio } from 'node:child_process';
import { lstat, mkdir, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  MAX_MODEL_BYTES, MAX_TRIPO_PROMPT, TripoBalanceSchema, TripoTaskIdSchema, TripoTaskSchema,
  type TripoRegion, type TripoTransport,
} from '@vmaker/shared';
import { z } from 'zod';
import { readBounded } from './model-files.js';
import { validateGlb } from './model-glb.js';

export type TripoConnection = {
  apiKey: string; region: TripoRegion; transport: TripoTransport; proxy?: string;
};
type Operation =
  | { kind: 'balance' }
  | { kind: 'create'; prompt: string }
  | { kind: 'create-image'; imagePath: string; prompt?: string }
  | { kind: 'rig'; taskId: string }
  | { kind: 'animate'; taskId: string; animation: string }
  | { kind: 'task'; taskId: string }
  | { kind: 'download'; taskId: string };

const maxReplyBytes = 1024 * 1024;
const exitCodes = new Map([
  [2, 'TRIPO_INPUT'], [3, 'TRIPO_AUTH'], [4, 'TRIPO_BALANCE'], [5, 'TRIPO_CONTENT'],
  [7, 'TRIPO_NETWORK'], [8, 'TRIPO_NOT_FOUND'], [9, 'TRIPO_RATE_LIMIT'], [10, 'TRIPO_INVALID_GLB'],
]);
class TripoTransportError extends Error {
  constructor(readonly code: string) { super(code); }
}

function commands(op: Operation, out: string) {
  const flags = ['--json', '--no-open'];
  switch (op.kind) {
    case 'balance':
      return { cli: ['balance', ...flags], tool: { name: 'tripo_balance', arguments: {} } };
    case 'create':
      return {
        cli: ['generate', 'text-to-model', '--no-wait', ...flags, '--', op.prompt],
        tool: { name: 'tripo_text_to_3d', arguments: { prompt: op.prompt } },
      };
    case 'create-image':
      return {
        cli: [
          'generate', 'image-to-model', op.imagePath, '--no-wait', ...flags,
          ...(op.prompt ? ['--prompt', op.prompt] : []),
        ],
        tool: { name: 'tripo_image_to_3d', arguments: { input: op.imagePath, ...(op.prompt ? { prompt: op.prompt } : {}) } },
      };
    case 'rig':
      return {
        cli: ['rig', op.taskId, '--no-wait', ...flags],
        tool: { name: 'tripo_rig', arguments: { task_id: op.taskId } },
      };
    case 'animate':
      return {
        cli: ['animate', op.taskId, '--animation', op.animation, '--no-wait', ...flags],
        tool: { name: 'tripo_animate', arguments: { task_id: op.taskId, animation: op.animation } },
      };
    case 'task':
      return {
        cli: ['task', 'get', op.taskId, ...flags],
        tool: { name: 'tripo_task_status', arguments: { task_id: op.taskId } },
      };
    case 'download':
      return {
        cli: ['task', 'get', op.taskId, '--download', '--out', out, ...flags],
        tool: { name: 'tripo_download', arguments: { task_id: op.taskId, output_dir: out } },
      };
  }
}

function environment(connection: TripoConnection, cwd: string) {
  const env: NodeJS.ProcessEnv = {
    HOME: cwd, TMPDIR: cwd, TRIPO_HOME: join(cwd, '.tripo'),
    TRIPO_API_KEY: connection.apiKey, TRIPO_REGION: connection.region,
    TRIPO_ANALYTICS_ENABLED: '0', TRIPO_NO_UPDATE_CHECK: '1',
  };
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  if (!env.HTTPS_PROXY && !env.https_proxy && connection.proxy) env.HTTPS_PROXY = connection.proxy;
  return env;
}

function mcpResult(raw: unknown) {
  const result = z.object({
    structuredContent: z.unknown(), isError: z.boolean().optional(),
    content: z.array(z.object({ text: z.string() })).optional(),
  }).parse(raw);
  const text = result.content?.[0]?.text ?? '';
  if (!result.isError) return result.structuredContent ?? JSON.parse(text);
  // 完整工具集只以自由文本报告错误，禁止透传工具原文及签名链接。
  if (/TRIPO_API_KEY|authentication failed|invalid key|wrong region/i.test(text)) throw new TripoTransportError('TRIPO_AUTH');
  if (/insufficient credits|top up/i.test(text)) throw new TripoTransportError('TRIPO_BALANCE');
  if (/content policy/i.test(text)) throw new TripoTransportError('TRIPO_CONTENT');
  if (/rate limit|concurrency limit/i.test(text)) throw new TripoTransportError('TRIPO_RATE_LIMIT');
  if (/task not found/i.test(text)) throw new TripoTransportError('TRIPO_NOT_FOUND');
  if (/network error|timed out|download failed|submission uncertain/i.test(text)) throw new TripoTransportError('TRIPO_NETWORK');
  throw new TripoTransportError('TRIPO_PROTOCOL');
}

type TripoProcess = ChildProcessByStdio<Writable, Readable, null>;
async function exchange(child: TripoProcess, tool?: ReturnType<typeof commands>['tool']) {
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  if (!tool) {
    child.stdin.end();
    let stdout = '';
    for await (const line of lines) stdout += line;
    return stdout;
  }
  const send = (message: object) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const protocolVersion = '2025-06-18';
  send({ id: 1, method: 'initialize', params: {
    protocolVersion, capabilities: {}, clientInfo: { name: 'vmaker', version: '5' },
  } });
  let expected = 1;
  for await (const line of lines) {
    if (!line.trim()) continue;
    const rpc = JSON.parse(line);
    if (rpc.id !== expected) continue;
    if (rpc.jsonrpc !== '2.0' || rpc.error || !rpc.result) throw new TripoTransportError('TRIPO_PROTOCOL');
    if (expected === 2) {
      child.stdin.end();
      return rpc.result;
    }
    if (rpc.result.protocolVersion !== protocolVersion || !rpc.result.capabilities?.tools) {
      throw new TripoTransportError('TRIPO_PROTOCOL');
    }
    expected = 2;
    send({ method: 'notifications/initialized' });
    send({ id: 2, method: 'tools/call', params: tool });
  }
}

async function invoke(connection: TripoConnection, op: Operation, cwd: string, out: string, signal: AbortSignal) {
  const { cli, tool } = commands(op, out);
  const mcp = connection.transport === 'mcp' && op.kind !== 'create-image';
  const file = fileURLToPath(import.meta.resolve('tripo-cli/dist/cli.js'));
  const guard = new URL('./tripo-transport-guard.ts', import.meta.url);
  const args = ['--import', guard.href, file, ...(mcp ? ['mcp', '--toolset', 'full'] : cli)];
  signal.throwIfAborted();
  const child = processes.spawn(process.execPath, args, {
    cwd, env: environment(connection, cwd), shell: false, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const stop = () => child.kill('SIGKILL');
  const closed = new Promise<number | null>(done => {
    child.once('error', () => done(null));
    child.once('close', done);
  });
  signal.addEventListener('abort', stop, { once: true });
  child.stdin.on('error', stop);
  let size = 0;
  child.stdout.on('data', chunk => {
    size += chunk.length;
    if (size > maxReplyBytes) stop();
  });
  try {
    const reply = await exchange(child, mcp ? tool : undefined);
    const code = await closed;
    if (size > maxReplyBytes) throw new TripoTransportError('TRIPO_PROTOCOL');
    if (code !== 0) throw new TripoTransportError(exitCodes.get(code ?? -1) ?? 'TRIPO_PROTOCOL');
    return mcp ? mcpResult(reply) : JSON.parse(String(reply));
  } finally {
    signal.removeEventListener('abort', stop);
    if (child.exitCode === null && child.signalCode === null) stop();
    await closed;
  }
}

async function modelFile(out: string, apiKey: string) {
  // 忽略远端或工具返回的文件路径，只看本次私有输出目录中的普通文件。
  if (!(await lstat(out)).isDirectory()) throw new TripoTransportError('TRIPO_INVALID_GLB');
  const entries = await readdir(out, { withFileTypes: true });
  const preferred = (name: string) => /^(pbr_)?model(\.url)?\.glb$/i.test(name) ? 0 : 1;
  for (const entry of entries.sort((a, b) => preferred(a.name) - preferred(b.name))) {
    if (!entry.isFile() || !/\.glb$/i.test(entry.name)) continue;
    const path = join(out, entry.name);
    try {
      if ((await lstat(path)).nlink !== 1) continue;
      const data = await readBounded(path, MAX_MODEL_BYTES);
      validateGlb(data);
      if (!data.includes(apiKey)) return data;
    } catch {
      continue;
    }
  }
  throw new TripoTransportError('TRIPO_INVALID_GLB');
}

/** 每次调用独占一个工作目录，由调用方负责清理。一次只启动指定通道，创建失败时不重试。 */
export async function runTripo(
  connection: TripoConnection, op: Operation, work: string, signal: AbortSignal,
): Promise<unknown> {
  const timeout = AbortSignal.timeout(op.kind === 'download' ? 120_000 : 40_000);
  const cancel = AbortSignal.any([signal, timeout]);
  const cwd = resolve(work);
  const home = join(cwd, '.tripo');
  const out = join(cwd, 'output');
  const { apiKey } = connection;
  try {
    cancel.throwIfAborted();
    if (!apiKey || /[\0\r\n]/.test(apiKey)) throw new TripoTransportError('TRIPO_AUTH');
    if (op.kind === 'create' && (!op.prompt.trim() || op.prompt.length > MAX_TRIPO_PROMPT ||
      op.prompt.includes('\0') || op.prompt.includes(apiKey))) throw new TripoTransportError('TRIPO_INPUT');
    if (op.kind === 'create-image') {
      const resolvedImage = resolve(op.imagePath);
      if (!resolvedImage.startsWith(cwd + '/') || op.imagePath.includes('\0')) throw new TripoTransportError('TRIPO_INPUT');
      if (op.prompt !== undefined && (op.prompt.length > MAX_TRIPO_PROMPT || op.prompt.includes('\0') || op.prompt.includes(apiKey))) {
        throw new TripoTransportError('TRIPO_INPUT');
      }
    }
    if ('taskId' in op && (!TripoTaskIdSchema.safeParse(op.taskId).success || op.taskId.includes(apiKey))) {
      throw new TripoTransportError('TRIPO_INPUT');
    }
    // CLI 会向上查找 context.json 并回写最近的任务，先用本次上下文截断查找。
    await mkdir(home, { mode: 0o700 });
    await writeFile(join(home, 'context.json'), '{}', { mode: 0o600, flag: 'wx' });
    if (op.kind === 'download') await mkdir(out, { mode: 0o700 });
    const result = await invoke(connection, op, cwd, out, cancel);
    cancel.throwIfAborted();
    if (op.kind === 'balance') return TripoBalanceSchema.parse(result);
    const taskId = TripoTaskIdSchema.parse(result.task_id);
    if (taskId.includes(apiKey)) throw new TripoTransportError('TRIPO_PROTOCOL');
    if (op.kind === 'create' || op.kind === 'create-image' || op.kind === 'rig' || op.kind === 'animate') return { taskId };
    if (taskId !== op.taskId) throw new TripoTransportError('TRIPO_PROTOCOL');
    if (op.kind === 'download') {
      if (result.status !== 'success') throw new TripoTransportError('TRIPO_INVALID_GLB');
      const data = await modelFile(out, apiKey);
      cancel.throwIfAborted();
      return data;
    }
    return TripoTaskSchema.parse({
      status: result.status,
      progress: result.progress ?? (result.status === 'success' ? 100 : 0),
      ...(result.credits_consumed == null ? {} : { credits: result.credits_consumed }),
    });
  } catch (error) {
    if (signal.aborted) throw new TripoTransportError('TRIPO_CANCELLED');
    if (timeout.aborted) throw new TripoTransportError('TRIPO_TIMEOUT');
    if (error instanceof TripoTransportError) throw error;
    throw new TripoTransportError('TRIPO_PROTOCOL');
  }
}
