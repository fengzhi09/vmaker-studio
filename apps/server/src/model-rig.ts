// 自动绑骨的请求入口：只收原始静态 GLB 的 src，交给隔离子进程按体型选通用人形或旧版长袍流程，再把结果存成衍生模型。原模型不会被改写。
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WebSocket } from 'ws';
import { MAX_MODEL_BYTES } from '@vmaker/shared';
import { readModel, saveModel } from './model-files.js';
import { StoreError } from './store.js';

/** profile 由引擎判定：biped 是通用人形，robe 是连体长袍的旧版流程。 */
export type RigResult = { src: string; profile: 'biped' | 'robe'; bones: number; triangles: number; clips: string[] };
type RigSocket = Pick<WebSocket, 'once' | 'removeListener'>;
type Closed = { code: number | null; out: Buffer; err: string; oversize: boolean };

const runner = fileURLToPath(new URL('./model-rig-run.ts', import.meta.url));
const SRC_RE = /^[a-f0-9]{64}$/;
/** 自动绑骨占满一个核、峰值内存大，本机同一时刻只跑一个。 */
const MAX_RIG_JOBS = 1;
const STDERR_CHUNKS = 8;

function json(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

function coded(value: unknown): value is { code: string; message: string } {
  if (!value || typeof value !== 'object') return false;
  const { code, message } = value as Record<string, unknown>;
  return typeof code === 'string' && typeof message === 'string';
}

/** 取消直接结束子进程：引擎大部分是同步计算，运行中收不到中止通知。 */
async function execute(data: Buffer, signal: AbortSignal): Promise<Omit<RigResult, 'src'> & { glb: Buffer }> {
  signal.throwIfAborted();
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), runner], { shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
  const stop = () => child.kill('SIGKILL');
  const closed = new Promise<Closed>(done => {
    const out: Buffer[] = [], err: Buffer[] = [];
    let size = 0;
    child.once('error', () => done({ code: -1, out: Buffer.alloc(0), err: '', oversize: false }));
    child.once('close', code => done({
      code, out: Buffer.concat(out), err: Buffer.concat(err).toString('utf8'), oversize: size > MAX_MODEL_BYTES,
    }));
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_MODEL_BYTES) stop(); else out.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => { if (err.length < STDERR_CHUNKS) err.push(chunk); });
  });
  signal.addEventListener('abort', stop, { once: true });
  child.stdin.on('error', stop);
  child.stdin.end(data);
  try {
    const { code, out, err, oversize } = await closed;
    signal.throwIfAborted();
    if (oversize) throw new StoreError('RIG_FAILED', '试绑结果过大，请先压缩模型贴图。');
    // 子进程把拒绝原因写成标准错误的最后一行；读不出原因的异常退出只回笼统提示，细节留在本机日志。
    const failure = (json(err.trim().split('\n').pop() ?? '') as { error?: unknown } | null)?.error;
    if (coded(failure)) throw new StoreError(failure.code, failure.message);
    const split = out.indexOf(10);
    const stats = json(out.subarray(0, split).toString('utf8')) as Omit<RigResult, 'src'> | null;
    if (code !== 0 || !stats || !Number.isInteger(stats.triangles) || !Array.isArray(stats.clips) || out.toString('latin1', split + 1, split + 5) !== 'glTF') {
      console.error('试绑子进程异常退出', code, err.slice(-300));
      throw new StoreError('RIG_FAILED', '试绑失败，请稍后重试。');
    }
    return { ...stats, glb: out.subarray(split + 1) };
  } finally {
    signal.removeEventListener('abort', stop);
    if (child.exitCode === null && child.signalCode === null) stop();
    await closed;
  }
}

export function createModelRig(directory: string) {
  const root = resolve(directory);
  const running = new Map<RigSocket, AbortController>();

  /** 一个连接同一时刻只跑一个自动绑骨，连接关闭即取消。 */
  async function run(ws: RigSocket, params: Record<string, unknown>): Promise<RigResult> {
    const { src } = params;
    if (Object.keys(params).length !== 1 || typeof src !== 'string' || !SRC_RE.test(src)) {
      throw new StoreError('BAD_REQUEST', '试绑只接受原模型的 src（64 位小写 sha256）。');
    }
    if (running.has(ws)) throw new StoreError('BUSY', '当前连接已有试绑进行中，请等待完成。');
    if (running.size >= MAX_RIG_JOBS) throw new StoreError('BUSY', '已有试绑正在进行，请等待完成后再试。');
    const controller = new AbortController();
    const cancel = () => controller.abort();
    running.set(ws, controller);
    ws.once('close', cancel);
    try {
      const data = await readModel(root, src);
      const { glb, ...stats } = await execute(data, controller.signal);
      const { src: derived } = await saveModel(root, glb, controller.signal);
      return { src: derived, ...stats };
    } catch (err) {
      if (controller.signal.aborted) throw new StoreError('CANCELLED', '试绑已取消');
      throw err;
    } finally {
      ws.removeListener('close', cancel);
      running.delete(ws);
    }
  }

  return {
    run,
    dispose() { for (const controller of running.values()) controller.abort(); },
  };
}
