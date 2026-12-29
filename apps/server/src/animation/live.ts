import { spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { ModelAsset } from '@vmaker/shared';
import { makeAbortError, sniffImage } from '../media-files.js';
import { prepareBeach } from './godot.js';
import { LiveOverlay } from './live-overlay.js';

export interface LiveJob {
  source: {
    engine: 'beach'; first: number; special: Record<string, number>; omit?: number[]; overlay?: string;
  };
  spec: ModelAsset['spec'];
  names: Record<number, string>;
  partStart: number;
  frames: number;
}

type Pass = 'preview' | 'color' | 'mask';

async function launch(root: string, signal: AbortSignal) {
  const temp = resolve(root, 'tmp');
  await mkdir(temp, { recursive: true, mode: 0o700 });
  if (!(await lstat(temp)).isDirectory()) throw new Error('实时渲染临时目录无效');
  const work = await mkdtemp(join(temp, 'live-'));
  try {
    const args = await prepareBeach(work, signal, 'live');
    signal.throwIfAborted();
    return start(root, work, args);
  } catch (err) {
    await rm(work, { recursive: true, force: true });
    throw err;
  }
}

function start(root: string, work: string, args: string[]) {
  const env = { HOME: work, TMPDIR: work, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
  const proc = spawn('xvfb-run', args, { cwd: work, env, detached: true, stdio: 'pipe' });
  const lifetime = new AbortController();
  const overlay = new LiveOverlay(root, work, lifetime.signal);
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  let diagnostic = '';
  let activeKey = '';
  let force: NodeJS.Timeout | undefined;
  const stop = () => {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    proc.stdin.end();
    force = setTimeout(() => {
      if (!proc.pid) return;
      try { process.kill(-proc.pid, 'SIGKILL'); }
      catch { proc.kill('SIGKILL'); }
    }, 1500);
  };
  const closed = new Promise<void>(done => proc.once('close', () => {
    lifetime.abort();
    clearTimeout(force);
    done();
  }));
  proc.on('error', error => { diagnostic = error.message; stop(); });
  proc.stdin.on('error', stop);
  proc.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-2048); });

  async function frame(job: LiveJob, index: number, pass: Pass, signal: AbortSignal) {
    const layer = pass !== 'mask' && job.source.overlay
      ? await overlay.frame(job.source.overlay, index, job.frames) : undefined;
    signal.throwIfAborted();
    lifetime.signal.throwIfAborted();
    const key = JSON.stringify([job, pass === 'mask']);
    const data = Buffer.from(JSON.stringify({
      frame: job.source.first + index, pass, overlay: layer?.length ?? 0,
      job: activeKey !== key ? job : undefined,
    }));
    const length = Buffer.alloc(4);
    length.writeUInt32LE(data.length);
    const timeout = setTimeout(stop, 30_000);
    try {
      proc.stdin.write(length);
      proc.stdin.write(data);
      if (layer) proc.stdin.write(layer);
      // 单进程每次只有一个在途请求。即使客户端已经离开，也先读完此帧再接受下一帧。
      while (true) {
        const line = await lines.next();
        if (line.done) throw new Error('实时渲染进程已退出', { cause: diagnostic });
        if (!line.value.startsWith('VFRAME ')) {
          diagnostic = (diagnostic + line.value).slice(-2048);
          if (/^(?:SCRIPT |SHADER )?ERROR:/.test(line.value)) throw new Error('实时渲染失败', { cause: diagnostic });
          continue;
        }
        const image = Buffer.from(line.value.slice(7), 'base64');
        const valid = pass === 'mask'
          ? sniffImage(image) === 'png' && image.length > 32 && image.readUInt32BE(16) === 320 &&
            image.readUInt32BE(20) === 180 && image.subarray(-8, -4).toString('ascii') === 'IEND'
          : sniffImage(image) === 'jpeg' && image.readUInt16BE(image.length - 2) === 0xffd9;
        if (!valid) throw new Error('实时渲染未返回有效画面');
        activeKey = key;
        return image;
      }
    } finally {
      clearTimeout(timeout);
    }
  }
  return {
    root, frame, signal: lifetime.signal,
    async close() {
      stop();
      await closed;
      await rm(work, { recursive: true, force: true });
    },
  };
}

type Task = {
  root: string; job: LiveJob; frame: number; pass: Pass; signal: AbortSignal;
  resolve: (value: Buffer) => void; reject: (err: unknown) => void;
};

let worker: ReturnType<typeof start> | undefined;
let idle: NodeJS.Timeout | undefined;
let active: Promise<void> | undefined;
const queue = new Set<Task>();
const shutdown = new AbortController();

async function release() {
  const current = worker;
  worker = undefined;
  await current?.close();
}

async function drain() {
  clearTimeout(idle);
  for (const task of queue) {
    queue.delete(task);
    try {
      if (worker?.root !== task.root || worker.signal.aborted) {
        await release();
        worker = await launch(task.root, shutdown.signal);
      }
      task.signal.throwIfAborted();
      task.resolve(await worker.frame(task.job, task.frame, task.pass, task.signal));
    } catch (error) {
      task.reject(error);
      if (!task.signal.aborted) await release();
    }
  }
}

function schedule() {
  if (active) return;
  active = drain().catch(err => console.error('实时渲染清理失败', err)).finally(() => {
    active = undefined;
    if (queue.size) schedule();
    else if (!shutdown.signal.aborted) {
      idle = setTimeout(() => void release().catch(err => console.error('实时渲染回收失败', err)), 30_000);
    }
  });
}

export async function closeLive() {
  clearTimeout(idle);
  shutdown.abort();
  for (const task of queue) task.reject(makeAbortError());
  queue.clear();
  await Promise.all([release(), active]);
}

/** 片内帧从 0 计数，只有与 Godot 通信时才换算为工程绝对帧。 */
export async function renderLive(root: string, job: LiveJob, frame: number, pass: Pass, signal: AbortSignal) {
  signal.throwIfAborted();
  shutdown.signal.throwIfAborted();
  if (!Number.isInteger(frame) || frame < 0 || frame >= job.frames ||
      !Number.isInteger(job.source.first) || job.source.first < 1 || job.source.first + frame > 900) {
    throw new Error('请求的帧超出镜头范围');
  }
  if (queue.size >= 12) throw new Error('实时渲染队列已满');
  return new Promise<Buffer>((resolve, reject) => {
    const cancel = () => {
      queue.delete(task);
      reject(makeAbortError());
    };
    const task: Task = {
      root, job, frame, pass, signal,
      resolve(image) { signal.removeEventListener('abort', cancel); resolve(image); },
      reject(err) { signal.removeEventListener('abort', cancel); reject(err); },
    };
    signal.addEventListener('abort', cancel, { once: true });
    queue.add(task);
    schedule();
  });
}
