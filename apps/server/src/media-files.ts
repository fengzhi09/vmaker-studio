import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, rename, rm, unlink } from 'node:fs/promises';
import path from 'node:path';

export const MAX_IMAGE_BYTES = 24 * 1024 * 1024;
export const MAX_AUDIO_BYTES = 24 * 1024 * 1024;
export const MAX_CLIP_BYTES = 256 * 1024 * 1024;
export const CLIP_ENCODING = [
  '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '17', '-threads', '4',
  '-pix_fmt', 'yuv420p', '-g', '6', '-bf', '0', '-movflags', '+faststart',
];
const MAX_FFMPEG_OUTPUT = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 45_000;
const STDERR_LIMIT = 8 * 1024;
const FRAME_RATE = 30;

export type ImageKind = 'png' | 'jpeg' | 'webp' | 'gif' | 'bmp';

export function makeAbortError(message = '操作已取消'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === 'AbortError' || (err as { code?: string }).code === 'ABORT_ERR';
}

export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function sniffImage(data: Buffer): ImageKind | null {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47 && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a) {
    return 'png';
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'jpeg';
  if (data.length >= 12 && data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  if (data.length >= 6) {
    const head = data.subarray(0, 6).toString('latin1');
    if (head === 'GIF87a' || head === 'GIF89a') return 'gif';
  }
  if (data.length >= 2 && data[0] === 0x42 && data[1] === 0x4d) return 'bmp';
  return null;
}

export function isMp3(data: Buffer): boolean {
  if (data.length < 4) return false;
  if (data[0] === 0x49 && data[1] === 0x44 && data[2] === 0x33) return data.length >= 10;
  if (data[0] !== 0xff || (data[1] & 0xe0) !== 0xe0) return false;
  const version = (data[1] >> 3) & 0x03;
  const layer = (data[1] >> 1) & 0x03;
  const bitrate = (data[2] >> 4) & 0x0f;
  const sampleRate = (data[2] >> 2) & 0x03;
  return version !== 1 && layer !== 0 && bitrate !== 0x0f && sampleRate !== 0x03;
}

export async function ensureMediaDir(root: string): Promise<string> {
  if (typeof root !== 'string' || !root.trim()) throw new Error('数据目录无效');
  const dir = path.join(root, 'media');
  await mkdir(dir, { recursive: true });
  const st = await lstat(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error('媒体目录不安全：禁止使用符号链接或非目录项');
  }
  return dir;
}

export async function withMediaWorkspace<T>(root: string, run: (dir: string, work: string) => Promise<T>): Promise<T> {
  const dir = await ensureMediaDir(root);
  const work = await mkdtemp(path.join(dir, '.clip-'));
  try {
    return await run(dir, work);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export async function clipChecksum(file: string) {
  const stat = await lstat(file);
  if (!stat.isFile() || !stat.size || stat.size > MAX_CLIP_BYTES) return null;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function removeFileQuietly(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch {
    // 临时文件可能已不存在，忽略清理失败
  }
}

export async function writeTempBinary(dir: string, ext: string, data: Buffer): Promise<string> {
  const tmpPath = path.join(dir, `.tmp-${process.pid}-${randomUUID()}.${ext}`);
  let ok = false;
  try {
    const fh = await open(tmpPath, 'wx', 0o600);
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    ok = true;
    return tmpPath;
  } finally {
    if (!ok) await removeFileQuietly(tmpPath);
  }
}

export async function commitTempFile(tmpPath: string, dir: string, fileName: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw makeAbortError('操作已取消');
  const finalPath = path.join(dir, fileName);
  if (path.dirname(finalPath) !== dir) throw new Error('媒体文件名无效');
  await rename(tmpPath, finalPath);
  return finalPath;
}

export async function saveMediaBytes(
  root: string,
  ext: 'jpg' | 'mp3',
  data: Buffer,
  signal?: AbortSignal,
): Promise<{ id: string; filePath: string; dir: string }> {
  if (signal?.aborted) throw makeAbortError('操作已取消');
  const dir = await ensureMediaDir(root);
  const id = sha256Hex(data);
  const tmpPath = await writeTempBinary(dir, ext, data);
  let committed = false;
  try {
    const filePath = await commitTempFile(tmpPath, dir, `${id}.${ext}`, signal);
    committed = true;
    return { id, filePath, dir };
  } finally {
    if (!committed) await removeFileQuietly(tmpPath);
  }
}

type RunOptions = {
  cwd?: string;
  input?: Buffer | null;
  signal: AbortSignal;
  maxStdout?: number;
  timeoutMs?: number;
  label: string;
};

type RunResult = {
  stdout: Buffer;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  overflow: boolean;
};

function killQuietly(child: ReturnType<typeof spawn>): void {
  try {
    child.kill('SIGKILL');
  } catch {
    // 进程可能已退出
  }
}

export function runProcess(cmd: 'ffmpeg' | 'ffprobe', args: string[], opts: RunOptions): Promise<RunResult> {
  return new Promise<RunResult>((resolve, reject) => {
    if (opts.signal.aborted) {
      reject(makeAbortError('操作已取消'));
      return;
    }
    let settled = false;
    let spawnError: Error | null = null;
    let timedOut = false;
    let overflow = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrText = '';
    const maxStdout = opts.maxStdout ?? 8 * 1024 * 1024;

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, { cwd: opts.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch {
      reject(new Error(`${opts.label}启动失败：无法运行本机媒体工具`));
      return;
    }

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (onAbort) opts.signal.removeEventListener('abort', onAbort);
      if (timer) clearTimeout(timer);
      fn();
    };

    onAbort = () => {
      killQuietly(child);
    };
    opts.signal.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(() => {
      timedOut = true;
      killQuietly(child);
    }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxStdout) {
        overflow = true;
        killQuietly(child);
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrText.length < STDERR_LIMIT) {
        stderrText += chunk.toString('utf8').slice(0, STDERR_LIMIT - stderrText.length);
      }
    });

    child.stdin?.on('error', () => {
      // 子进程提前退出时写入管道会 EPIPE，由 close 事件统一处理
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      spawnError = err;
      if (err.code === 'ENOENT') {
        finish(() => reject(new Error(`${opts.label}失败：未找到本机媒体工具`)));
      } else {
        finish(() => reject(new Error(`${opts.label}失败：无法启动本机媒体工具`)));
      }
    });

    child.on('close', (code: number | null) => {
      finish(() => {
        if (spawnError) {
          reject(new Error(`${opts.label}失败：无法启动本机媒体工具`));
          return;
        }
        if (opts.signal.aborted) {
          reject(makeAbortError('操作已取消'));
          return;
        }
        resolve({
          stdout: Buffer.concat(stdoutChunks),
          stderr: stderrText,
          exitCode: code,
          timedOut,
          overflow,
        });
      });
    });

    try {
      if (opts.input && opts.input.length > 0) child.stdin?.end(opts.input);
      else child.stdin?.end();
    } catch {
      killQuietly(child);
    }
  });
}

export async function transcodeJpegCover(input: Buffer, signal: AbortSignal): Promise<Buffer> {
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    'pipe:0',
    '-frames:v',
    '1',
    '-vf',
    'scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720',
    '-pix_fmt',
    'yuvj420p',
    '-q:v',
    '3',
    '-f',
    'image2pipe',
    '-vcodec',
    'mjpeg',
    'pipe:1',
  ];
  const out = await runProcess('ffmpeg', args, {
    input,
    signal,
    maxStdout: MAX_FFMPEG_OUTPUT,
    timeoutMs: 60_000,
    label: '图片转码',
  });
  if (out.overflow) throw new Error('图片转码失败：输出数据过大');
  if (out.timedOut) throw new Error('图片转码超时，请重试');
  if (out.exitCode !== 0) throw new Error('图片转码失败：生成内容无法按图片解析');
  if (out.stdout.length === 0) throw new Error('图片转码失败：没有得到有效图片');
  if (sniffImage(out.stdout) !== 'jpeg') throw new Error('图片转码失败：输出不是有效的 JPEG 图片');
  return out.stdout;
}

export const STRUCTURE_SHEET_SIZE = { width: 5120, height: 3328 } as const;

const PROBE_MAX_PIXELS = 32 * 1024 * 1024;
const PROBE_MAX_ALLOC = 128 * 1024 * 1024;
const PNG_IEND = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

/** 通过受限管道安全探测 JPEG/PNG 唯一解码帧尺寸；不接触文件路径与网络协议。 */
export async function probeImageSize(
  input: Buffer,
  kind: 'jpeg' | 'png',
  signal: AbortSignal,
): Promise<{ width: number; height: number } | null> {
  if (sniffImage(input) !== kind) return null;
  if (kind === 'jpeg' && (input.length < 4 || input.readUInt16BE(input.length - 2) !== 0xffd9)) return null;
  if (kind === 'png' && (input.length < PNG_IEND.length || !input.subarray(-PNG_IEND.length).equals(PNG_IEND))) return null;
  let result: RunResult;
  try {
    result = await runProcess('ffprobe', [
      '-v', 'error', '-protocol_whitelist', 'pipe',
      '-max_alloc', String(PROBE_MAX_ALLOC), '-max_pixels', String(PROBE_MAX_PIXELS),
      '-threads', '2', '-err_detect', 'explode',
      '-f', kind === 'jpeg' ? 'jpeg_pipe' : 'png_pipe',
      '-show_entries', 'frame=width,height', '-of', 'json', '-i', 'pipe:0',
    ], { input, signal, maxStdout: 4096, timeoutMs: 15_000, label: '产品设计稿校验' });
  } catch (err) {
    if (signal.aborted) throw makeAbortError('操作已取消');
    return null;
  }
  if (result.exitCode !== 0 || result.timedOut || result.overflow || result.stderr) return null;
  try {
    const parsed = JSON.parse(result.stdout.toString('utf8')) as { frames?: unknown };
    if (!Array.isArray(parsed.frames) || parsed.frames.length !== 1) return null;
    const frame = parsed.frames[0] as { width?: unknown; height?: unknown };
    const width = Number(frame.width);
    const height = Number(frame.height);
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return null;
    if (width * height > PROBE_MAX_PIXELS) return null;
    return { width, height };
  } catch {
    return null;
  }
}

/** 将回复图安全归一为 5120x3328 JPEG：原尺寸 JPEG 原样保留，其余等比缩放后白底补齐，不拉伸不裁切。 */
export async function normalizePropStructureSheet(input: Buffer, signal: AbortSignal): Promise<Buffer> {
  const kind = sniffImage(input);
  if (kind !== 'jpeg' && kind !== 'png') throw new Error('产品设计稿图片仅支持 JPEG 或 PNG');
  const size = await probeImageSize(input, kind, signal);
  if (!size) throw new Error('产品设计稿图片无法安全解码或数据不完整');
  const target = STRUCTURE_SHEET_SIZE;
  if (kind === 'jpeg' && size.width === target.width && size.height === target.height) return input;
  let out: RunResult;
  try {
    out = await runProcess('ffmpeg', [
      '-nostdin', '-v', 'error', '-filter_threads', '2',
      '-protocol_whitelist', 'pipe', '-max_alloc', String(PROBE_MAX_ALLOC), '-max_pixels', String(PROBE_MAX_PIXELS),
      '-f', kind === 'jpeg' ? 'jpeg_pipe' : 'png_pipe', '-i', 'pipe:0',
      '-frames:v', '1',
      '-vf', `scale=${target.width}:${target.height}:flags=lanczos:force_original_aspect_ratio=decrease,pad=${target.width}:${target.height}:(ow-iw)/2:(oh-ih)/2:color=white,setsar=1`,
      '-map_metadata', '-1', '-threads', '2',
      '-c:v', 'mjpeg', '-pix_fmt', 'yuvj420p', '-q:v', '1',
      '-f', 'image2pipe', 'pipe:1',
    ], { input, signal, maxStdout: MAX_IMAGE_BYTES, timeoutMs: 60_000, label: '产品设计稿标准化' });
  } catch (err) {
    if (signal.aborted) throw makeAbortError('操作已取消');
    throw new Error('产品设计稿图片标准化失败，请检查本机 FFmpeg');
  }
  if (out.exitCode !== 0 || out.timedOut || out.overflow || out.stderr) {
    throw new Error(out.overflow ? '产品设计稿图片超过大小上限' : '产品设计稿图片标准化失败，请检查本机 FFmpeg');
  }
  if (out.stdout.length === 0 || out.stdout.length > MAX_IMAGE_BYTES) throw new Error('产品设计稿图片超过大小上限');
  const normalized = await probeImageSize(out.stdout, 'jpeg', signal);
  if (!normalized || normalized.width !== target.width || normalized.height !== target.height) {
    throw new Error('产品设计稿图片标准化失败：输出尺寸不符合约定');
  }
  return out.stdout;
}

const DECODE_SAMPLE_RATE = 48000;
const DECODE_BYTES_PER_SAMPLE = 2;
const PCM_BYTES_PER_SECOND = DECODE_SAMPLE_RATE * DECODE_BYTES_PER_SAMPLE;
const MAX_AUDIO_SECONDS = 60;
const MAX_PCM_BYTES = MAX_AUDIO_SECONDS * PCM_BYTES_PER_SECOND;

export async function decodeMp3(filePath: string, signal: AbortSignal): Promise<Buffer> {
  const out = await runProcess(
    'ffmpeg',
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'mp3',
      '-i',
      filePath,
      '-vn',
      '-f',
      's16le',
      '-acodec',
      'pcm_s16le',
      '-ac',
      '1',
      '-ar',
      String(DECODE_SAMPLE_RATE),
      'pipe:1',
    ],
    { signal, maxStdout: MAX_PCM_BYTES, timeoutMs: 60_000, label: '音频探测' },
  );
  if (out.overflow) throw new Error('音频探测失败：音频超过 60 秒上限');
  if (out.timedOut) throw new Error('音频探测超时，请重试');
  if (out.exitCode !== 0) {
    const detail = out.stderr.trim().slice(0, 300);
    throw new Error(`音频探测失败：无法解码 MP3 音频${detail ? `（${detail}）` : ''}`);
  }
  if (out.stdout.length === 0) throw new Error('音频探测失败：MP3 解码结果为空');
  if (out.stdout.length % DECODE_BYTES_PER_SAMPLE !== 0) {
    throw new Error('音频探测失败：MP3 解码数据不完整');
  }
  const seconds = out.stdout.length / PCM_BYTES_PER_SECOND;
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('音频探测失败：MP3 时长无效');
  if (seconds > MAX_AUDIO_SECONDS) throw new Error('音频探测失败：音频超过 60 秒上限');
  return out.stdout;
}

export async function probeMp3Duration(filePath: string, signal: AbortSignal): Promise<number> {
  return (await decodeMp3(filePath, signal)).length / PCM_BYTES_PER_SECOND;
}

export function framesFromSeconds(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('音频时长无效，无法计算帧数');
  return Math.ceil(seconds * FRAME_RATE - 1e-6);
}

export const MEDIA_MIME: Record<string, string> = { jpg: 'image/jpeg', mp3: 'audio/mpeg', mp4: 'video/mp4' };

const MEDIA_FILE_RE = /^([0-9a-f]{64})\.(jpg|mp3|mp4)$/;

export function mediaFileNameFromPath(decodedPath: string): string | null {
  if (typeof decodedPath !== 'string') return null;
  let p = decodedPath;
  const query = p.indexOf('?');
  if (query >= 0) p = p.slice(0, query);
  const hash = p.indexOf('#');
  if (hash >= 0) p = p.slice(0, hash);
  if (!p || p.includes('\\') || p.includes('\0')) return null;
  if (p.startsWith('/media/')) p = p.slice('/media/'.length);
  else if (p.startsWith('media/')) p = p.slice('media/'.length);
  else if (p.startsWith('/')) return null;
  if (!p || p.includes('/')) return null;
  return MEDIA_FILE_RE.test(p) ? p : null;
}

export type ByteRange = { start: number; end: number } | 'unsatisfiable' | null;

export function parseByteRange(header: string | undefined, size: number): ByteRange {
  if (header === undefined) return null;
  const value = header.trim();
  if (!value.toLowerCase().startsWith('bytes=')) return 'unsatisfiable';
  const spec = value.slice(6).trim();
  if (!spec || spec.includes(',')) return 'unsatisfiable';
  const m = /^(\d*)-(\d*)$/.exec(spec);
  if (!m) return 'unsatisfiable';
  const startText = m[1];
  const endText = m[2];
  if (startText === '' && endText === '') return 'unsatisfiable';
  if (size <= 0) return 'unsatisfiable';
  if (startText === '') {
    const suffix = Number(endText);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'unsatisfiable';
    const length = Math.min(suffix, size);
    return { start: size - length, end: size - 1 };
  }
  const start = Number(startText);
  if (!Number.isSafeInteger(start)) return 'unsatisfiable';
  let end: number;
  if (endText === '') {
    end = size - 1;
  } else {
    end = Number(endText);
    if (!Number.isSafeInteger(end) || end < start) return 'unsatisfiable';
  }
  if (start >= size) return 'unsatisfiable';
  if (end >= size) end = size - 1;
  return { start, end };
}

export type PlainResponder = {
  statusCode: number;
  headersSent: boolean;
  writableEnded: boolean;
  destroyed: boolean;
  setHeader(name: string, value: string): unknown;
  end(chunk?: string): unknown;
};

export function sendPlainText(res: PlainResponder, status: number, message: string): void {
  if (res.writableEnded || res.destroyed) return;
  if (!res.headersSent) {
    res.statusCode = status;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Length', String(Buffer.byteLength(message)));
    res.setHeader('X-Content-Type-Options', 'nosniff');
  }
  res.end(message);
}
