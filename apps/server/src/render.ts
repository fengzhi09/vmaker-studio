import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright-core';
import { FPS, hasSound, type Project, type Shot, type VoiceAsset } from '@vmaker/shared';
import { assertMediaId, mediaRootFor, mixAudioTrack, planVoices, prepareShotImage, verifyAudioTrack } from './mix.js';
import { getClipTarget } from './ai-provider.js';
import { readModel } from './model-files.js';
import { liveImage } from './model-live.js';
import { clipChecksum } from './media-files.js';
import type { ClipMix } from './clip-export.js';
import { fastVideoFfmpegArgs, isExactLocalVideoSource, isLocalFastVideoShot, JpegStreamParser, type ExactVideoProbe } from './render-fast-video.js';

export type RenderPreset = '720p' | '1080p' | 'portrait';
const PRESET_SPECS: Record<RenderPreset, { width: number; height: number; vf?: string }> = {
  '720p': { width: 1280, height: 720 },
  '1080p': { width: 1920, height: 1080, vf: 'scale=1920:1080:flags=lanczos,setsar=1' },
  portrait: { width: 720, height: 1280, vf: 'scale=720:1280:force_original_aspect_ratio=increase:flags=lanczos,crop=720:1280,setsar=1' },
};

const WIDTH = 1280;
const HEIGHT = 720;
const PROGRESS_LIMIT = 6;
const PUBLIC_DIR = fileURLToPath(new URL('../../web/public/', import.meta.url));
const SCRIPT_NAMES = ['text-paint.js', 'paper.js', 'type-art.js', 'media-art.js', 'motion.js', 'frame.js'] as const;
const PAGE_HTML = '<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;background:#000"><input id="source" type="file" hidden multiple><canvas id="stage" width="1280" height="720" style="display:block"></canvas></body></html>';
const OVERLAY_IMAGE_ID = '__vmaker_static_overlay_blank__';
const OVERLAY_IMAGE_SRC = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==';

interface CanvasLike {
  width: number;
  height: number;
  toDataURL(type?: string, quality?: number): string;
}

interface BrowserGlobal {
  document: { getElementById(id: string): CanvasLike | null };
  prepareImage?: (id: string, src?: string) => Promise<void>;
  readyMediaImage?: (id: string) => unknown;
  frozen?: HTMLCanvasElement;
  current: { shot: Shot; previous?: Shot; next?: Shot; videos: Map<string, File> };
  drawFrame?: (canvas: HTMLCanvasElement, shot: Shot, localFrame: number, scene?: Shot['placed'], file?: File,
    playing?: boolean, previous?: Shot, next?: Shot, frozen?: HTMLCanvasElement, videos?: Map<string, File>) => void | Promise<void>;
}

interface ProcessResult {
  code: number | null;
  error: Error | null;
  stderr: string;
}

interface ProbeOutput { streams?: Array<{ codec_name?: unknown; width?: unknown; height?: unknown; nb_read_frames?: unknown }>; }

interface FfmpegSession {
  proc: ReturnType<typeof spawn>;
  stdin: Writable;
  exited: Promise<ProcessResult>;
}

interface FastVideoSession {
  proc: ReturnType<typeof spawn>;
  stdout: Readable;
  exited: Promise<ProcessResult>;
}

function abortError(): Error {
  const error = new Error('渲染已取消');
  error.name = 'AbortError';
  return error;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function assertStdinWritable(stdin: Writable): void {
  const failure = stdin.errored;
  if (failure) throw new Error(`写入 FFmpeg 管道失败：${failure.message}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function spawnFfmpeg(outputPath: string, preset: RenderPreset = '720p'): FfmpegSession {
  const spec = PRESET_SPECS[preset];
  const args = [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'image2pipe', '-vcodec', 'mjpeg', '-framerate', String(FPS), '-i', 'pipe:0',
    ...(spec.vf ? ['-vf', spec.vf] : []),
    '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-threads', '4',
    '-pix_fmt', 'yuv420p', '-r', String(FPS), '-movflags', '+faststart',
    '-f', 'mp4', outputPath,
  ];
  const proc = spawn('ffmpeg', args, { shell: false, stdio: ['pipe', 'ignore', 'pipe'] });
  if (!proc.stdin || !proc.stderr) {
    proc.kill('SIGKILL');
    throw new Error('FFmpeg 标准输入输出管道不可用');
  }
  const stdin = proc.stdin;
  const stderr = proc.stderr;
  let stderrText = '';
  stderr.setEncoding('utf8');
  stderr.on('data', (chunk: unknown) => {
    if (stderrText.length >= 8192) return;
    stderrText += String(chunk).slice(0, 8192 - stderrText.length);
  });
  stdin.on('error', () => {
    // 管道错误通过 stdin.errored、drain 等待及进程退出结果统一暴露。
  });
  const exited = new Promise<ProcessResult>((resolve) => {
    let settled = false;
    const settle = (result: ProcessResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    proc.once('error', (error) => settle({ code: null, error, stderr: stderrText }));
    proc.once('close', (code) => settle({ code, error: null, stderr: stderrText }));
  });
  return { proc, stdin, exited };
}

function ffmpegError(result: ProcessResult): Error {
  if (result.error) {
    return new Error(`启动 FFmpeg 失败：${result.error.message}`, { cause: result.error });
  }
  const detail = result.stderr.trim();
  return new Error(`FFmpeg 编码失败（退出码 ${result.code ?? '无'}）${detail ? `：${detail}` : ''}`);
}

function runCapture(command: string, args: string[], signal: AbortSignal): Promise<ProcessResult & { stdout: string }> {
  return new Promise((resolve) => {
    const proc = spawn(command, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const onAbort = () => {
      if (proc.exitCode === null) proc.kill('SIGKILL');
    };
    const finish = (result: ProcessResult & { stdout: string }) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(result);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    proc.stdout?.setEncoding('utf8');
    proc.stderr?.setEncoding('utf8');
    proc.stdout?.on('data', (chunk: unknown) => {
      if (stdout.length < 1_000_000) stdout += String(chunk);
    });
    proc.stderr?.on('data', (chunk: unknown) => {
      if (stderr.length < 8192) stderr += String(chunk).slice(0, 8192 - stderr.length);
    });
    proc.once('error', (error) => finish({ code: null, error, stderr, stdout }));
    proc.once('close', (code) => finish({ code, error: null, stderr, stdout }));
    if (signal.aborted) onAbort();
  });
}

async function writeFrame(stdin: Writable, exited: Promise<ProcessResult>, frame: Buffer, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw abortError();
  if (stdin.errored) throw new Error(`写入 FFmpeg 管道失败：${stdin.errored.message}`);
  if (stdin.destroyed) throw new Error('FFmpeg 管道已关闭');
  if (stdin.write(frame)) return;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      stdin.off('drain', onDrain);
      stdin.off('error', onError);
      stdin.off('close', onClose);
      signal.removeEventListener('abort', onAbort);
      action();
    };
    const onDrain = () => finish(resolve);
    const onError = (error: Error) =>
      finish(() => reject(new Error(`写入 FFmpeg 管道失败：${error.message}`, { cause: error })));
    const onClose = () => finish(() => reject(new Error('FFmpeg 管道提前关闭')));
    const onAbort = () => finish(() => reject(abortError()));
    stdin.once('drain', onDrain);
    stdin.once('error', onError);
    stdin.once('close', onClose);
    signal.addEventListener('abort', onAbort, { once: true });
    if (!stdin.writableNeedDrain) finish(resolve);
    void exited.then((result) => {
      if (settled) return;
      if (result.code === 0 && !result.error) finish(() => reject(new Error('FFmpeg 管道意外关闭')));
      else finish(() => reject(ffmpegError(result)));
    });
  });
}

async function loadModelRenderer(page: Page, root: string) {
  const { build } = await import('esbuild');
  const bundle = await build({
    entryPoints: [join(PUBLIC_DIR, '..', 'models3d.js')], bundle: true,
    format: 'iife', platform: 'browser', minify: true, write: false,
  });
  await page.exposeFunction('readExportModel', async (src: string) => (await readModel(root, src)).toString('base64'));
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
}

async function setupPage(browser: Browser, signal: AbortSignal, modelRoot?: string): Promise<Page> {
  const context = await browser.newContext({ offline: true, viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 1 });
  await context.route('**/*', (route) => route.abort());
  const page = await context.newPage();
  await page.setContent(PAGE_HTML, { waitUntil: 'load' });
  for (const name of SCRIPT_NAMES) {
    try {
      await page.addScriptTag({ path: join(PUBLIC_DIR, name) });
    } catch (error) {
      throw new Error(`加载画面脚本失败（${name}）：${errorMessage(error)}`, { cause: error });
    }
  }
  if (modelRoot) await loadModelRenderer(page, modelRoot);
  const ready = await page.evaluate(() => {
    const g = globalThis as unknown as BrowserGlobal;
    const canvas = g.document.getElementById('stage');
    return {
      hasCanvas: Boolean(canvas),
      width: canvas?.width ?? 0,
      height: canvas?.height ?? 0,
      hasDrawFrame: typeof g.drawFrame === 'function',
    };
  });
  if (!ready.hasCanvas || !ready.hasDrawFrame) {
    throw new Error('渲染页面初始化失败：画布或 drawFrame 缺失');
  }
  if (ready.width !== WIDTH || ready.height !== HEIGHT) {
    throw new Error(`渲染画布尺寸异常：${ready.width}×${ready.height}`);
  }
  if (signal.aborted) throw abortError();
  return page;
}

async function prepareCapture(page: Page, shot: Shot, previous?: Shot, next?: Shot) {
  await page.evaluate(({ shot, previous, next }) => {
    const g = globalThis as unknown as BrowserGlobal;
    const files = document.querySelector<HTMLInputElement>('#source')!.files!;
    const videos = new Map(Array.from(files, file => [file.name.slice(0, -4), file]));
    const animation = shot.placed.animation;
    if (animation && !animation.live && !videos.has(animation.id)) throw new Error('视频素材未载入');
    if (shot.motion?.layers?.some(l => l.video && !l.hidden && !videos.has(l.src))) throw new Error('叠加视频未载入');
    g.current = { shot, previous, next, videos };
  }, { shot, previous, next });
}

async function captureFrame(page: Page, localFrame: number): Promise<string> {
  return page.evaluate(async frame => {
    const g = globalThis as unknown as BrowserGlobal;
    const canvas = document.querySelector<HTMLCanvasElement>('#stage');
    if (!canvas) throw new Error('画布节点缺失');
    if (typeof g.drawFrame !== 'function') throw new Error('drawFrame 未加载');
    const { shot, previous, next, videos } = g.current;
    const file = shot.placed.animation && videos.get(shot.placed.animation.id);
    await g.drawFrame(canvas, shot, frame, shot.placed, file, false, previous, next, g.frozen, videos);
    if (frame === shot.frames - 1) {
      const kind = shot.motion?.transition?.kind;
      if (next && (kind === 'wipe' || kind === 'dissolve')) {
        const frozen = g.frozen ??= document.createElement('canvas');
        frozen.width = canvas.width;
        frozen.height = canvas.height;
        frozen.getContext('2d')!.drawImage(canvas, 0, 0);
      } else g.frozen = undefined;
    }
    return canvas.toDataURL('image/jpeg', 0.95);
  }, localFrame);
}

function assertJpegBuffer(buffer: Buffer, frameNumber: number): Buffer {
  const length = buffer.length;
  if (length < 100 || buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[length - 2] !== 0xff || buffer[length - 1] !== 0xd9) {
    throw new Error(`第 ${frameNumber} 帧编码失败：JPEG 数据不完整`);
  }
  return buffer;
}

function decodeJpeg(dataUrl: string, frameNumber: number): Buffer {
  const prefix = 'data:image/jpeg;base64,';
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith(prefix)) {
    throw new Error(`第 ${frameNumber} 帧编码失败：返回值不是 JPEG data URL`);
  }
  const base64 = dataUrl.slice(prefix.length);
  if (!base64) throw new Error(`第 ${frameNumber} 帧编码失败：画面为空`);
  return assertJpegBuffer(Buffer.from(base64, 'base64'), frameNumber);
}

function decodePngDataUrl(dataUrl: string, shotNumber: number): Buffer {
  const prefix = 'data:image/png;base64,';
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith(prefix)) {
    throw new Error(`第 ${shotNumber} 镜静态字幕/效果层编码失败：返回值不是 PNG data URL`);
  }
  const base64 = dataUrl.slice(prefix.length);
  if (!base64) throw new Error(`第 ${shotNumber} 镜静态字幕/效果层编码失败：画面为空`);
  const buffer = Buffer.from(base64, 'base64');
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const footer = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  if (buffer.length < 100 || !buffer.subarray(0, 8).equals(signature) || !buffer.subarray(buffer.length - 12).equals(footer)) {
    throw new Error(`第 ${shotNumber} 镜静态字幕/效果层编码失败：PNG 数据不完整`);
  }
  return buffer;
}

async function prepareOverlayLayer(page: Page): Promise<void> {
  await page.evaluate(async ({ id, src }) => {
    const g = globalThis as unknown as BrowserGlobal;
    if (typeof g.prepareImage !== 'function') throw new Error('prepareImage 未加载（media-art.js 缺失）');
    await g.prepareImage(id, src);
  }, { id: OVERLAY_IMAGE_ID, src: OVERLAY_IMAGE_SRC });
}

// 复用现有 drawFrame 在透明画布上只绘制一次静态氛围、标题、字幕与文字层。
async function captureStaticOverlay(page: Page, shot: Shot): Promise<string> {
  return page.evaluate(async ({ sourceShot, transparentId, width, height }) => {
    const g = globalThis as unknown as BrowserGlobal;
    if (typeof g.drawFrame !== 'function') throw new Error('drawFrame 未加载');
    if (typeof g.readyMediaImage !== 'function' || !g.readyMediaImage(transparentId)) {
      throw new Error('静态字幕/效果层底图未准备');
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const { animation: _animation, image: _image, ...sceneBase } = sourceShot.placed;
    const scene = {
      ...sceneBase,
      image: { id: transparentId, prompt: '渲染静态叠加层', model: 'local' },
    };
    const { models3d: _models, motion: _motion, ...shotBase } = sourceShot;
    const overlayShot = { ...shotBase, placed: scene };
    await g.drawFrame(canvas, overlayShot, 0, scene, undefined, false, undefined, undefined, undefined, new Map<string, File>());
    return canvas.toDataURL('image/png');
  }, { sourceShot: shot, transparentId: OVERLAY_IMAGE_ID, width: WIDTH, height: HEIGHT });
}

function spawnFastVideo(args: string[]): FastVideoSession {
  const proc = spawn('ffmpeg', args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  if (!proc.stdout || !proc.stderr) {
    proc.kill('SIGKILL');
    throw new Error('Fast video FFmpeg 标准输出管道不可用');
  }
  const stdout = proc.stdout;
  const stderr = proc.stderr;
  let stderrText = '';
  stderr.setEncoding('utf8');
  stderr.on('data', (chunk: unknown) => {
    if (stderrText.length >= 8192) return;
    stderrText += String(chunk).slice(0, 8192 - stderrText.length);
  });
  const exited = new Promise<ProcessResult>((resolve) => {
    let settled = false;
    const settle = (result: ProcessResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    proc.once('error', (error) => settle({ code: null, error, stderr: stderrText }));
    proc.once('close', (code) => settle({ code, error: null, stderr: stderrText }));
  });
  return { proc, stdout, exited };
}

// 把 FFmpeg stdout 的连续 MJPEG 帧流拆成校验前的完整 JPEG 帧，带背压与中止。
async function* readJpegFrames(stream: Readable, signal: AbortSignal): AsyncGenerator<Buffer, void, unknown> {
  const frames: Buffer[] = [];
  let ended = false;
  let failure: Error | null = null;
  let wake: (() => void) | null = null;
  let paused = false;
  const notify = () => {
    const resolve = wake;
    wake = null;
    resolve?.();
  };
  const parser = new JpegStreamParser((frame) => {
    frames.push(frame);
    notify();
  });
  const pause = () => {
    if (paused) return;
    paused = true;
    stream.pause();
  };
  const onData = (chunk: Buffer) => {
    try {
      parser.push(chunk);
      if (frames.length >= 4) pause();
    } catch (error) {
      failure ??= error instanceof Error ? error : new Error(String(error));
      pause();
    }
    notify();
  };
  const onError = (error: Error) => {
    failure ??= error;
    notify();
  };
  const onEnd = () => {
    ended = true;
    notify();
  };
  const onAbort = () => {
    failure ??= abortError();
    pause();
    notify();
  };
  stream.on('data', onData);
  stream.once('error', onError);
  stream.once('end', onEnd);
  stream.once('close', onEnd);
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    while (true) {
      if (failure) throw failure;
      if (frames.length > 0) {
        const frame = frames.shift()!;
        if (paused && frames.length < 2) {
          paused = false;
          stream.resume();
        }
        yield frame;
        continue;
      }
      if (ended) return;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    stream.off('data', onData);
    stream.off('error', onError);
    stream.off('end', onEnd);
    stream.off('close', onEnd);
    pause();
  }
}

async function verifyMp4(tmpPath: string, expectedFrames: number, signal: AbortSignal, preset: RenderPreset = '720p'): Promise<void> {
  const args = [
    '-v', 'error', '-select_streams', 'v:0', '-count_frames',
    '-show_entries', 'stream=codec_name,width,height,nb_read_frames',
    '-of', 'json', tmpPath,
  ];
  const result = await runCapture('ffprobe', args, signal);
  if (signal.aborted) throw abortError();
  if (result.error) {
    throw new Error(`启动 ffprobe 失败：${result.error.message}`, { cause: result.error });
  }
  if (result.code !== 0) {
    const detail = result.stderr.trim();
    throw new Error(`ffprobe 校验失败（退出码 ${result.code ?? '无'}）${detail ? `：${detail}` : ''}`);
  }
  let parsed: ProbeOutput;
  try {
    parsed = JSON.parse(result.stdout) as ProbeOutput;
  } catch (error) {
    throw new Error('ffprobe 输出无法解析', { cause: error });
  }
  const stream = parsed.streams?.[0];
  if (!stream) throw new Error('导出文件缺少视频流');
  if (stream.codec_name !== 'h264') {
    throw new Error(`导出编码异常：${String(stream.codec_name ?? '未知')}`);
  }
  const expected = PRESET_SPECS[preset];
  if (stream.width !== expected.width || stream.height !== expected.height) {
    throw new Error(`导出画幅异常：${String(stream.width)}×${String(stream.height)}`);
  }
  const frames = Number(stream.nb_read_frames);
  if (!Number.isInteger(frames) || frames !== expectedFrames) {
    throw new Error(`导出帧数异常：期望 ${expectedFrames}，实际 ${Number.isFinite(frames) ? frames : '未知'}`);
  }
}

export async function renderMp4(
  project: Project,
  filePath: string,
  onProgress: (done: number, total: number) => void,
  signal: AbortSignal,
  mute = false,
  agent = false,
  preset: RenderPreset = '720p',
): Promise<ClipMix | undefined> {
  if (signal.aborted) throw abortError();
  const total = project.shots.reduce((sum, shot) => sum + shot.frames, 0);
  if (total <= 0) throw new Error('工程没有可渲染的镜头');
  const mediaRoot = mediaRootFor(filePath);
  const voices: Array<VoiceAsset | null> = mute ? project.shots.map(() => null) : planVoices(project);
  const hasVoice = voices.some(voice => voice !== null);
  const hasClips = hasSound(project.sounds, total);
  const hasAudio = !mute && (hasVoice || hasClips);
  if (agent && !hasVoice) throw new Error('AI 合成需要至少一段有效配音，请使用本机导出');
  const target = agent ? await getClipTarget(dirname(mediaRoot), 'agent', { projectId: project.id }) : undefined;
  if (signal.aborted) throw abortError();
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = join(dir, `${basename(filePath)}.${randomUUID()}.tmp.mp4`);
  const mixedTmpPath = join(dir, `${basename(filePath)}.${randomUUID()}.mix.tmp.mp4`);

  let browser: Browser | undefined;
  let ffmpeg: FfmpegSession | undefined;
  const onAbort = () => {
    ffmpeg?.proc.kill('SIGKILL');
    void browser?.close().catch(() => undefined);
  };
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    const executablePath = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';
    const { shots } = project;
    const needModels = shots.some(shot => shot.models3d?.some(m => !m.hidden));
    const launchPromise = chromium.launch({
      executablePath,
      headless: true,
      args: [
        '--no-sandbox', '--disable-dev-shm-usage',
        ...(needModels ? [] : ['--disable-gpu']),
        '--disable-background-networking', '--disable-component-update',
        '--disable-sync', '--no-first-run', '--no-default-browser-check',
      ],
    });
    launchPromise.then(
      (b) => {
        if (signal.aborted) void b.close().catch(() => undefined);
      },
      () => undefined,
    );
    const launched = await withAbort(launchPromise, signal).catch((error: unknown) => {
      if (signal.aborted) throw abortError();
      throw new Error(`启动 Chrome 失败（${executablePath}）：${errorMessage(error)}`, { cause: error });
    });
    browser = launched;
    const page = await withAbort(setupPage(launched, signal, needModels ? dirname(mediaRoot) : undefined), signal).catch((error: unknown) => {
      if (signal.aborted) throw abortError();
      throw error;
    });
    if (shots.some(shot => shot.placed.animation?.live)) {
      const root = dirname(mediaRoot);
      await page.exposeFunction('readExportLive', async (source: string, live: unknown, frame: number) => {
        const { data } = await liveImage(root, { source, live, frame, pass: 'color' }, signal);
        return 'data:image/jpeg;base64,' + data.toString('base64');
      });
    }
    if (signal.aborted) throw abortError();

    ffmpeg = spawnFfmpeg(tmpPath, preset);
    if (signal.aborted) {
      ffmpeg.proc.kill('SIGKILL');
      throw abortError();
    }
    const { stdin, exited } = ffmpeg;
    const progressTimes: number[] = [];
    let lastDone = -1;
    const report = (frameDone: number, force: boolean) => {
      if (frameDone === lastDone) return;
      const now = Date.now();
      if (!force) {
        while (progressTimes.length > 0 && now - progressTimes[0] >= 1000) progressTimes.shift();
        if (progressTimes.length >= PROGRESS_LIMIT) return;
        progressTimes.push(now);
      }
      lastDone = frameDone;
      onProgress(frameDone, total);
    };

    let done = 0;
    let hadVideo = false;
    const sourceProbeCache = new Map<string, Promise<boolean>>();
    const exactLocalVideoSource = (sourcePath: string, frames: number): Promise<boolean> => {
      const key = `${sourcePath}:${frames}`;
      let task = sourceProbeCache.get(key);
      if (!task) {
        task = (async () => {
          const result = await runCapture('ffprobe', [
            '-v', 'error', '-select_streams', 'v:0',
            '-show_entries', 'stream=codec_name,pix_fmt,width,height,r_frame_rate,avg_frame_rate,nb_frames,duration,sample_aspect_ratio:format=duration',
            '-of', 'json', sourcePath,
          ], signal);
          if (signal.aborted) throw abortError();
          if (result.error || result.code !== 0) return false;
          try {
            return isExactLocalVideoSource(JSON.parse(result.stdout) as ExactVideoProbe, frames);
          } catch {
            return false;
          }
        })();
        sourceProbeCache.set(key, task);
        task.catch(() => undefined);
      }
      return withAbort(task, signal);
    };
    for (let shotIndex = 0; shotIndex < shots.length; shotIndex += 1) {
      const shot = shots[shotIndex];
      const previous = shots[shotIndex - 1];
      const layers = (shot.motion?.layers ?? []).filter(layer => !layer.hidden);
      const videos = new Set(layers.filter(layer => layer.video).map(layer => layer.src));
      if (shot.placed.animation && !shot.placed.animation.live) videos.add(shot.placed.animation.id);
      const files: string[] = [];
      for (const id of videos) {
        const label = `第 ${shotIndex + 1} 镜视频`;
        assertMediaId(id, label);
        const source = join(mediaRoot, `${id}.mp4`);
        const digest = await withAbort(clipChecksum(source).catch(() => null), signal);
        if (digest !== id) throw new Error(`${label}缺失或已损坏，请重新添加素材`);
        files.push(source);
      }
      let fastSource: string | undefined;
      if (process.env.VMAKER_RENDER_SERIAL !== '1' && isLocalFastVideoShot(shot, previous)) {
        const animation = shot.placed.animation!;
        const sourcePath = join(mediaRoot, `${animation.id}.mp4`);
        if (await exactLocalVideoSource(sourcePath, shot.frames)) fastSource = sourcePath;
      }
      if (fastSource) {
        let overlayPath: string | undefined;
        try {
          await withAbort(prepareOverlayLayer(page), signal);
          let overlayUrl: string;
          try {
            overlayUrl = await withAbort(captureStaticOverlay(page, shot), signal);
          } catch (error) {
            if (signal.aborted) throw abortError();
            throw new Error(`第 ${shotIndex + 1} 镜静态字幕/效果层生成失败：${errorMessage(error)}`, { cause: error });
          }
          const overlayPng = decodePngDataUrl(overlayUrl, shotIndex + 1);
          overlayPath = join(dir, `${basename(filePath)}.${randomUUID()}.overlay.png`);
          await writeFile(overlayPath, overlayPng, { flag: 'wx' });
          const fastProc = spawnFastVideo(fastVideoFfmpegArgs(fastSource, overlayPath, shot.frames));
          const onFastAbort = () => {
            if (fastProc.proc.exitCode === null) fastProc.proc.kill('SIGKILL');
          };
          signal.addEventListener('abort', onFastAbort, { once: true });
          if (signal.aborted) onFastAbort();
          let produced = 0;
          try {
            for await (const jpeg of readJpegFrames(fastProc.stdout, signal)) {
              if (signal.aborted) throw abortError();
              produced += 1;
              if (produced > shot.frames) {
                fastProc.proc.kill('SIGKILL');
                throw new Error(`第 ${shotIndex + 1} 镜视频帧数异常：超过工程记录的 ${shot.frames} 帧`);
              }
              assertJpegBuffer(jpeg, done + 1);
              await writeFrame(stdin, exited, jpeg, signal);
              done += 1;
              report(done, done === total);
            }
            const result = await withAbort(fastProc.exited, signal);
            if (result.error || result.code !== 0) {
              const failure = ffmpegError(result);
              throw new Error(`第 ${shotIndex + 1} 镜本地视频合成失败：${failure.message}`, { cause: failure });
            }
            if (produced !== shot.frames) {
              throw new Error(`第 ${shotIndex + 1} 镜视频帧数异常：期望 ${shot.frames} 帧，实际 ${produced} 帧`);
            }
          } finally {
            signal.removeEventListener('abort', onFastAbort);
            if (fastProc.proc.exitCode === null) {
              try {
                fastProc.proc.kill('SIGKILL');
              } catch {
                // 进程可能已经退出。
              }
            }
            await Promise.race([fastProc.exited, sleep(2000)]);
          }
        } finally {
          if (overlayPath) await rm(overlayPath, { force: true }).catch(() => undefined);
        }
        continue;
      }
      // 离线页面只接收本镜引用的文件。多层可复用同一文件，解码定位互不干扰。
      if (files.length || hadVideo) await withAbort(page.locator('#source').setInputFiles(files), signal);
      hadVideo = files.length > 0;
      const images = new Set(layers.filter(layer => !layer.video).map(layer => layer.src));
      if (shot.placed.image) images.add(shot.placed.image.id);
      for (const clip of shot.models3d ?? []) {
        if (!clip.hidden && clip.outfit) images.add(clip.outfit.texture);
      }
      for (const id of images) {
        const outfit = shot.models3d?.some(c => c.outfit?.texture === id);
        const label = `第 ${shotIndex + 1} 镜` + (outfit ? '服装贴图' : id === shot.placed.image?.id ? '' : '叠加画面');
        await withAbort(prepareShotImage(page, mediaRoot, id, label), signal);
      }
      const enter = previous?.motion?.transition ? previous : undefined;
      const next = shot.motion?.transition ? shots[shotIndex + 1] : undefined;
      await withAbort(prepareCapture(page, shot, enter, next), signal);
      for (let localFrame = 0; localFrame < shot.frames; localFrame += 1) {
        if (signal.aborted) throw abortError();
        let dataUrl: string;
        try {
          dataUrl = await withAbort(captureFrame(page, localFrame), signal);
        } catch (error) {
          if (signal.aborted) throw abortError();
          throw new Error(`第 ${done + 1} 帧绘制失败：${errorMessage(error)}`, { cause: error });
        }
        const jpeg = decodeJpeg(dataUrl, done + 1);
        await writeFrame(stdin, exited, jpeg, signal);
        done += 1;
        report(done, done === total);
      }
    }
    if (signal.aborted) throw abortError();
    assertStdinWritable(stdin);
    stdin.end();
    const result = await withAbort(exited, signal);
    if (result.error || result.code !== 0) throw ffmpegError(result);
    assertStdinWritable(stdin);
    if (signal.aborted) throw abortError();

    if (hasAudio) {
      const mix = await mixAudioTrack({ project, mediaRoot, voices, videoPath: tmpPath, outPath: mixedTmpPath, signal, target });
      if (signal.aborted) throw abortError();
      await verifyMp4(mixedTmpPath, total, signal, preset);
      await verifyAudioTrack(mixedTmpPath, signal, hasClips ? 2 : 1);
      if (signal.aborted) throw abortError();
      await rename(mixedTmpPath, filePath);
      return mix;
    } else {
      await verifyMp4(tmpPath, total, signal, preset);
      if (signal.aborted) throw abortError();
      await rename(tmpPath, filePath);
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (ffmpeg && ffmpeg.proc.exitCode === null) {
      try {
        ffmpeg.proc.kill('SIGKILL');
      } catch {
        // 进程可能已经退出。
      }
    }
    if (ffmpeg) await Promise.race([ffmpeg.exited, sleep(2000)]);
    if (browser) await Promise.race([browser.close().catch(() => undefined), sleep(2000)]);
    await rm(tmpPath, { force: true }).catch(() => undefined);
    await rm(mixedTmpPath, { force: true }).catch(() => undefined);
  }
}
