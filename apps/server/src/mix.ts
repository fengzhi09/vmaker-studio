import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rm, stat, type FileHandle } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { Page } from 'playwright-core';
import { FPS, totalFrames, voiceState, type Project, type VoiceAsset } from '@vmaker/shared';
import { clipChecksum } from './media-files.js';
import { decodeSound, SAMPLE_RATE, SOUND_CHANNELS } from './music.js';
import type { FilmTargets } from './ai-provider.js';
import { applyGain, measureVoice, planClipMix, type ClipMix } from './clip-export.js';

export { SAMPLE_RATE };
export const SAMPLES_PER_FRAME = SAMPLE_RATE / FPS;
const BYTES_PER_SAMPLE = 2;
const MEDIA_ID_RE = /^[0-9a-f]{64}$/;
const ZERO_CHUNK = Buffer.alloc(64 * 1024);

function abortError(): Error {
  const error = new Error('渲染已取消');
  error.name = 'AbortError';
  return error;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

export function mediaRootFor(filePath: string): string {
  return resolve(dirname(filePath), '..', 'media');
}

export function assertMediaId(id: unknown, label: string): asserts id is string {
  if (typeof id !== 'string' || !MEDIA_ID_RE.test(id)) {
    throw new Error(`${label}资源 id 不合法，已拒绝读取`);
  }
}

export async function loadImageDataUrl(mediaRoot: string, id: string, label: string): Promise<string> {
  assertMediaId(id, label);
  const path = join(mediaRoot, `${id}.jpg`);
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      throw new Error(`${label}背景图缺失：media/${id.slice(0, 8)}….jpg 不存在，请重新生成或补齐 media 目录`);
    }
    throw new Error(`${label}背景图读取失败：${errorMessage(error)}`, { cause: error });
  }
  const length = bytes.length;
  if (length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[length - 2] !== 0xff || bytes[length - 1] !== 0xd9) {
    throw new Error(`${label}背景图已损坏：JPEG 数据不完整`);
  }
  return `data:image/jpeg;base64,${bytes.toString('base64')}`;
}

export async function prepareShotImage(page: Page, mediaRoot: string, id: string, label: string): Promise<void> {
  const src = await loadImageDataUrl(mediaRoot, id, label);
  try {
    await page.evaluate(
      async ({ imageId, dataUrl }) => {
        const g = globalThis as unknown as { prepareImage?: (id: string, src?: string) => Promise<void> };
        if (typeof g.prepareImage !== 'function') throw new Error('prepareImage 未加载（media-art.js 缺失）');
        await g.prepareImage(imageId, dataUrl);
      },
      { imageId: id, dataUrl: src },
    );
  } catch (error) {
    throw new Error(`${label}背景图加载失败：${errorMessage(error)}`, { cause: error });
  }
}

interface ToolResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runTool(command: string, args: string[], signal: AbortSignal, label: string): Promise<ToolResult> {
  return new Promise<ToolResult>((resolvePromise, rejectPromise) => {
    if (signal.aborted) {
      rejectPromise(abortError());
      return;
    }
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn(command, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      rejectPromise(new Error(`启动 ${label} 失败：${errorMessage(error)}`, { cause: error }));
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      action();
    };
    const onAbort = () => {
      try {
        if (proc.exitCode === null) proc.kill('SIGKILL');
      } catch {
        // 进程可能已经退出。
      }
      finish(() => rejectPromise(abortError()));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    proc.stdout?.setEncoding('utf8');
    proc.stderr?.setEncoding('utf8');
    proc.stdout?.on('data', (chunk: unknown) => {
      if (stdout.length < 1_000_000) stdout += String(chunk).slice(0, 1_000_000 - stdout.length);
    });
    proc.stderr?.on('data', (chunk: unknown) => {
      if (stderr.length < 8192) stderr += String(chunk).slice(0, 8192 - stderr.length);
    });
    proc.once('error', (error) => {
      finish(() => rejectPromise(new Error(`启动 ${label} 失败：${errorMessage(error)}`, { cause: error })));
    });
    proc.once('close', (code) => {
      finish(() => {
        if (signal.aborted) {
          rejectPromise(abortError());
          return;
        }
        resolvePromise({ code, stdout, stderr: stderr.trim() });
      });
    });
    if (signal.aborted) onAbort();
  });
}

export function planVoices(project: Project): Array<VoiceAsset | null> {
  return project.shots.map((shot, index) => {
    const n = index + 1;
    const state = voiceState(shot);
    if (state === 'stale') {
      throw new Error(`第 ${n} 镜配音已过期：配音文本与当前上片正文不一致，请重新配音或改用静音导出`);
    }
    if (state === 'short') {
      const need = shot.voice?.frames;
      throw new Error(`第 ${n} 镜镜头时长不足：至少需要 ${need ?? shot.frames} 帧才能容纳配音，请延长镜头或重新配音`);
    }
    if (state !== 'ready') return null;
    const voice = shot.voice;
    if (!voice) throw new Error(`第 ${n} 镜配音数据缺失，请重新配音`);
    assertMediaId(voice.id, `第 ${n} 镜配音`);
    return voice;
  });
}

async function writeAll(handle: FileHandle, data: Buffer): Promise<void> {
  let offset = 0;
  while (offset < data.length) {
    const { bytesWritten } = await handle.write(data, offset, data.length - offset);
    if (bytesWritten <= 0) throw new Error('写入临时 PCM 文件失败');
    offset += bytesWritten;
  }
}

async function writeZeros(handle: FileHandle, bytes: number): Promise<void> {
  let remaining = bytes;
  while (remaining > 0) {
    const size = Math.min(remaining, ZERO_CHUNK.length);
    const chunk = size === ZERO_CHUNK.length ? ZERO_CHUNK : ZERO_CHUNK.subarray(0, size);
    await writeAll(handle, chunk);
    remaining -= size;
  }
}

async function decodeShotPcm(
  mp3Path: string,
  pcmPath: string,
  voice: VoiceAsset,
  index: number,
  targetSamples: number,
  signal: AbortSignal,
): Promise<Buffer> {
  const n = index + 1;
  let info;
  try {
    info = await stat(mp3Path);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      throw new Error(`第 ${n} 镜配音文件缺失：media/${voice.id.slice(0, 8)}….mp3 不存在，请重新配音或改用静音导出`);
    }
    throw new Error(`第 ${n} 镜配音文件读取失败：${errorMessage(error)}`, { cause: error });
  }
  if (!info.isFile() || info.size < 16) {
    throw new Error(`第 ${n} 镜配音文件已损坏：文件为空或过小`);
  }
  if (!Number.isInteger(voice.frames) || voice.frames < 1) {
    throw new Error(`第 ${n} 镜配音帧数记录无效`);
  }
  const result = await runTool(
    'ffmpeg',
    [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', mp3Path,
      '-vn', '-f', 's16le', '-acodec', 'pcm_s16le', '-ac', '1', '-ar', String(SAMPLE_RATE),
      pcmPath,
    ],
    signal,
    'FFmpeg',
  );
  if (result.code !== 0) {
    const detail = result.stderr ? `：${result.stderr}` : '';
    throw new Error(`第 ${n} 镜配音解码失败（文件可能已损坏）${detail}`);
  }
  const pcmFile = await stat(pcmPath).catch(() => null);
  if (!pcmFile || pcmFile.size === 0 || pcmFile.size % BYTES_PER_SAMPLE !== 0) {
    throw new Error(`第 ${n} 镜配音解码结果为空或已损坏`);
  }
  const actualSamples = pcmFile.size / BYTES_PER_SAMPLE;
  if (actualSamples > targetSamples) {
    throw new Error(
      `第 ${n} 镜镜头时长不足：配音实际解码为 ${actualSamples} 个采样，超过镜头容量 ${targetSamples}，请延长镜头或重新配音`,
    );
  }
  const minExpected = Math.max(0, (voice.frames - 1) * SAMPLES_PER_FRAME);
  if (actualSamples < minExpected) {
    const seconds = Math.round((actualSamples / SAMPLE_RATE) * 100) / 100;
    throw new Error(
      `第 ${n} 镜配音文件实际长度与记录不符（记录 ${voice.frames} 帧，实际仅 ${seconds} 秒），文件可能已损坏`,
    );
  }
  const pcm = await readFile(pcmPath);
  if (pcm.length !== pcmFile.size) throw new Error(`第 ${n} 镜配音 PCM 读取长度不一致`);
  return pcm;
}

const pcmInput = (channels: 1 | 2) => ['-f', 's16le', '-ar', String(SAMPLE_RATE), '-ac', String(channels), '-i'];

async function soundInputs(project: Project, mediaRoot: string, work: string, signal: AbortSignal) {
  const total = totalFrames(project.shots);
  const clips = project.sounds?.filter(s => !s.muted && s.gain > 0 && s.start < total);
  if (!clips?.length) return { channels: 1, args: ['-map', '0:v:0', '-map', '1:a:0'] };
  const args: string[] = [];
  const filters = ['[1:a]pan=stereo|c0=c0|c1=c0[voice]'];
  const decoded = new Map<string, number>();
  let mix = '[voice]';
  for (const [i, clip] of clips.entries()) {
    signal.throwIfAborted();
    assertMediaId(clip.src, '音频');
    const file = join(mediaRoot, clip.src + '.mp3');
    const pcm = join(work, clip.src + '.pcm');
    if (!decoded.has(clip.src)) {
      if (await clipChecksum(file).catch(() => null) !== clip.src) {
        throw new Error(`音频「${clip.name}」缺失或已损坏，请重新导入或静音`);
      }
      decoded.set(clip.src, await decodeSound(file, pcm, signal));
    }
    if (decoded.get(clip.src) !== clip.sourceFrames) throw new Error(`音频「${clip.name}」实际时长与工程不符`);
    // 循环解码后的原始采样，避免按 MP3 封装时长反复拼接造成漂移。
    if (clip.loop) args.push('-stream_loop', '-1');
    args.push(...pcmInput(SOUND_CHANNELS), pcm);
    const start = clip.offset * SAMPLES_PER_FRAME;
    const end = start + Math.min(clip.frames, total - clip.start) * SAMPLES_PER_FRAME;
    const effects = [
      `[${i + 2}:a]atrim=start_sample=${start}:end_sample=${end}`,
      'asetpts=N/SR/TB', `volume=${clip.gain}`,
    ];
    if (clip.fadeIn) effects.push(`afade=t=in:ns=${clip.fadeIn * SAMPLES_PER_FRAME}`);
    if (clip.fadeOut) effects.push(`afade=t=out:ss=${(clip.frames - clip.fadeOut) * SAMPLES_PER_FRAME}:ns=${clip.fadeOut * SAMPLES_PER_FRAME}`);
    effects.push(`adelay=${clip.start * SAMPLES_PER_FRAME}S:all=1[s${i}]`);
    filters.push(effects.join(','));
    mix += `[s${i}]`;
  }
  filters.push(`${mix}amix=inputs=${clips.length + 1}:duration=first:normalize=0,alimiter=limit=0.98:level=0:latency=1[out]`);
  args.push('-filter_complex', filters.join(';'), '-map', '0:v:0', '-map', '[out]');
  return { channels: SOUND_CHANNELS, args };
}

export async function mixAudioTrack(opts: {
  project: Project;
  mediaRoot: string;
  voices: Array<VoiceAsset | null>;
  videoPath: string;
  outPath: string;
  signal: AbortSignal;
  target?: FilmTargets['agent'];
}): Promise<ClipMix | undefined> {
  const { project, mediaRoot, voices, videoPath, outPath, signal, target } = opts;
  if (signal.aborted) throw abortError();
  if (voices.length !== project.shots.length) throw new Error('配音计划与镜头数量不一致');
  const dir = dirname(outPath);
  await mkdir(dir, { recursive: true });
  const workDir = join(dir, `.mix-${randomUUID()}.tmp`);
  await mkdir(workDir, { recursive: true });
  try {
    const sounds = await soundInputs(project, mediaRoot, workDir, signal);
    const pcmPath = (i: number) => join(workDir, `shot-${i + 1}.pcm`);
    const decode = (voice: VoiceAsset, i: number) => decodeShotPcm(
      join(mediaRoot, `${voice.id}.mp3`), pcmPath(i), voice, i, project.shots[i].frames * SAMPLES_PER_FRAME, signal,
    );
    let mix: ClipMix | undefined;
    if (target) {
      const levels = new Map<number, ReturnType<typeof measureVoice>>();
      for (const [i, voice] of voices.entries()) {
        if (voice) levels.set(i + 1, measureVoice(await decode(voice, i)));
      }
      mix = await planClipMix(project, levels, target, signal);
    }
    const gains = new Map(mix?.levels.map(({ shot, gainDb }) => [shot, gainDb]));
    const masterPath = join(workDir, 'track.pcm');
    const handle = await open(masterPath, 'w');
    let writtenBytes = 0;
    try {
      for (let i = 0; i < project.shots.length; i += 1) {
        if (signal.aborted) throw abortError();
        const shot = project.shots[i];
        if (!Number.isInteger(shot.frames) || shot.frames <= 0) {
          throw new Error(`第 ${i + 1} 镜帧数异常，无法混音`);
        }
        const targetSamples = shot.frames * SAMPLES_PER_FRAME;
        const targetBytes = targetSamples * BYTES_PER_SAMPLE;
        const voice = voices[i];
        if (!voice) {
          await writeZeros(handle, targetBytes);
          writtenBytes += targetBytes;
          continue;
        }
        const pcm = mix ? await readFile(pcmPath(i)) : await decode(voice, i);
        await rm(pcmPath(i), { force: true });
        if (signal.aborted) throw abortError();
        if (mix) applyGain(pcm, gains.get(i + 1)!);
        await writeAll(handle, pcm);
        writtenBytes += pcm.length;
        const padBytes = targetBytes - pcm.length;
        if (padBytes > 0) {
          await writeZeros(handle, padBytes);
          writtenBytes += padBytes;
        }
      }
    } finally {
      await handle.close();
    }
    const masterInfo = await stat(masterPath);
    if (masterInfo.size !== writtenBytes) {
      throw new Error(`音轨长度异常：期望 ${writtenBytes} 字节，实际 ${masterInfo.size} 字节`);
    }
    if (signal.aborted) throw abortError();
    const result = await runTool(
      'ffmpeg',
      [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-i', videoPath,
        ...pcmInput(1), masterPath, ...sounds.args,
        '-c:v', 'copy', '-c:a', 'aac', '-b:a', sounds.channels === 2 ? '256k' : '192k',
        '-ar', String(SAMPLE_RATE), '-ac', String(sounds.channels),
        '-movflags', '+faststart',
        '-f', 'mp4', outPath,
      ],
      signal,
      'FFmpeg',
    );
    if (result.code !== 0) {
      const detail = result.stderr ? `：${result.stderr}` : '';
      throw new Error(`FFmpeg 音画合成失败（退出码 ${result.code ?? '无'}）${detail}`);
    }
    return mix;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

interface AudioProbeStream {
  codec_name?: unknown;
  channels?: unknown;
  sample_rate?: unknown;
}

export async function verifyAudioTrack(filePath: string, signal: AbortSignal, expectedChannels: 1 | 2 = 1): Promise<void> {
  const args = [
    '-v', 'error', '-select_streams', 'a:0',
    '-show_entries', 'stream=codec_name,channels,sample_rate',
    '-of', 'json', filePath,
  ];
  const result = await runTool('ffprobe', args, signal, 'ffprobe');
  if (result.code !== 0) {
    const detail = result.stderr ? `：${result.stderr}` : '';
    throw new Error(`音轨校验失败（ffprobe 退出码 ${result.code ?? '无'}）${detail}`);
  }
  let parsed: { streams?: AudioProbeStream[] };
  try {
    parsed = JSON.parse(result.stdout) as { streams?: AudioProbeStream[] };
  } catch (error) {
    throw new Error('ffprobe 音轨输出无法解析', { cause: error });
  }
  const stream = parsed.streams?.[0];
  if (!stream) throw new Error('混音结果缺少音频流');
  if (stream.codec_name !== 'aac') {
    throw new Error(`音轨编码异常：${String(stream.codec_name ?? '未知')}`);
  }
  if (Number(stream.channels) !== expectedChannels) {
    throw new Error(`音轨声道数异常：期望 ${expectedChannels}，实际 ${String(stream.channels ?? '未知')}`);
  }
  if (Number(stream.sample_rate) !== SAMPLE_RATE) {
    throw new Error(`音轨采样率异常：期望 ${SAMPLE_RATE}，实际 ${String(stream.sample_rate ?? '未知')}`);
  }
}
