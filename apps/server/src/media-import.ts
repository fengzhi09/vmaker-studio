import { lstat, open, readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { FPS, MAX_MODEL_BYTES, type AnimationAsset, type ImageAsset, type SoundAsset } from '@vmaker/shared';
import { saveModel } from './model-files.js';
import { InvalidGlb } from './model-glb.js';
import { audioFormat, importSound } from './music.js';
import {
  CLIP_ENCODING, MAX_CLIP_BYTES, MAX_IMAGE_BYTES, STRUCTURE_SHEET_SIZE, clipChecksum, commitTempFile,
  probeImageSize, runProcess, sha256Hex, sniffImage, withMediaWorkspace,
} from './media-files.js';

const MAX_UPLOAD = 64 * 1024 * 1024;
const PROP_IMAGE_MAX_EDGE = 4096;
const PROP_IMAGE_MAX_PIXELS = 16_000_000;
const MAX_SECONDS = 60;
const MAX_FRAMES = MAX_SECONDS * FPS;
const INPUT_OPTIONS = [
  '-v', 'error', '-protocol_whitelist', 'file', '-max_streams', '16',
  '-max_alloc', String(128 * 1024 * 1024), '-max_pixels', String(32 * 1024 * 1024), '-threads', '2',
];
const MOV_OPTIONS = ['-f', 'mov', '-enable_drefs', '0', '-use_absolute_path', '0'];
const FIT_FRAME = 'scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1';
// 贴图平铺会把普通画面补出的黑边一起织进衣服。先取中心正方形再缩放。
const FIT_TEXTURE = "crop='min(iw,ih)':ow:exact=1,scale=1024:1024:flags=lanczos,setsar=1";
const MP4_BRAND = /^(?:isom|iso[2-9]|mp4[12]|avc1|M4V |MSNV|dash|XAVC)$/;
type Imported = { image: ImageAsset } | { animation: AnimationAsset } | { sound: SoundAsset };
class ImportError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function receive(req: IncomingMessage, path: string) {
  const propReference = req.headers['x-vmaker-kind'] === 'prop-reference';
  const maxBytes = propReference ? MAX_IMAGE_BYTES : MAX_UPLOAD;
  const file = await open(path, 'wx', 0o600);
  const header = Buffer.alloc(16);
  let size = 0;
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      if (size < header.length) chunk.copy(header, size);
      size += chunk.length;
      if (size > maxBytes) {
        throw new ImportError(413, propReference ? '文件不能超过 24 MiB' : '文件不能超过 64 MiB');
      }
      await file.writeFile(chunk);
    }
  } finally {
    await file.close();
  }
  if (!size) throw new ImportError(400, '请选择非空的素材文件');
  if (req.headers['x-vmaker-kind'] === 'audio') {
    const format = audioFormat(header);
    if (!format) throw new ImportError(415, '仅支持 MP3、WAV 和 FLAC 音频');
    return format;
  }
  const image = sniffImage(header);
  if (propReference) {
    if (image === 'png' || image === 'jpeg' || image === 'webp') return image;
    throw new ImportError(415, '道具参考图仅支持 JPEG、PNG 或 WebP 图片');
  }
  if (image === 'png' || image === 'jpeg' || image === 'webp') return image;
  if (req.headers['x-vmaker-kind'] === 'texture') throw new ImportError(415, '衣料贴图仅支持 JPEG、PNG 或 WebP 图片');
  if (header.toString('latin1', 4, 8) === 'ftyp' && MP4_BRAND.test(header.toString('latin1', 8, 12))) return 'mp4';
  throw new ImportError(415, '仅支持 JPEG、PNG、WebP 图片和 MP4 视频');
}

async function run(command: 'ffmpeg' | 'ffprobe', args: string[], signal: AbortSignal) {
  const result = await runProcess(command, [...INPUT_OPTIONS, ...args], {
    signal, timeoutMs: 120_000, maxStdout: 64 * 1024, label: '本地素材转码',
  });
  if (result.timedOut) throw new ImportError(422, '本地素材转码超时，请降低分辨率后重试');
  if (result.exitCode !== 0 || result.overflow) throw new ImportError(422, '无法解码素材，请检查格式、分辨率或文件是否完整');
  return result.stdout;
}

async function probeVideo(file: string, signal: AbortSignal) {
  const raw = await run('ffprobe', [
    ...MOV_OPTIONS, '-select_streams', 'V:0', '-show_entries', 'format=duration:stream=duration,width,height,nb_frames',
    '-of', 'json', '-i', file,
  ], signal);
  const { format, streams } = JSON.parse(raw.toString('utf8'));
  const video = streams?.[0];
  const duration = Number(video?.duration ?? format?.duration);
  if (!video?.width || !video.height || !Number.isFinite(duration) || duration <= 0) {
    throw new ImportError(422, '未找到可用视频轨道或时长无效');
  }
  if (duration > MAX_SECONDS || Number(format?.duration) > MAX_SECONDS) throw new ImportError(422, '视频时长不能超过 60 秒');
  return Number(video.nb_frames);
}

type PropImageKind = 'jpeg' | 'png' | 'webp';

async function probeWebpSize(input: string, signal: AbortSignal): Promise<{ width: number; height: number }> {
  const raw = await run('ffprobe', [
    '-f', 'webp_pipe', '-select_streams', 'V:0', '-show_entries', 'stream=width,height', '-of', 'json', '-i', input,
  ], signal);
  try {
    const parsed = JSON.parse(raw.toString('utf8')) as { streams?: unknown };
    const stream = Array.isArray(parsed.streams) ? parsed.streams[0] as { width?: unknown; height?: unknown } | undefined : undefined;
    const width = Number(stream?.width);
    const height = Number(stream?.height);
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 || width * height > 32 * 1024 * 1024) {
      throw new Error('invalid');
    }
    return { width, height };
  } catch {
    throw new ImportError(422, '道具参考图无法安全解码或数据不完整');
  }
}

async function probePropImage(input: string, bytes: Buffer, kind: PropImageKind, signal: AbortSignal) {
  if (kind === 'webp') return probeWebpSize(input, signal);
  const size = await probeImageSize(bytes, kind, signal);
  if (!size) throw new ImportError(422, '道具参考图无法安全解码或数据不完整');
  return size;
}

function propReferenceTarget(width: number, height: number) {
  if (width === STRUCTURE_SHEET_SIZE.width && height === STRUCTURE_SHEET_SIZE.height) {
    return { ...STRUCTURE_SHEET_SIZE, h3: true, scaled: false };
  }
  if (width <= PROP_IMAGE_MAX_EDGE && height <= PROP_IMAGE_MAX_EDGE && width * height <= PROP_IMAGE_MAX_PIXELS) {
    return { width, height, h3: false, scaled: false };
  }
  const ratio = Math.min(PROP_IMAGE_MAX_EDGE / Math.max(width, height), Math.sqrt(PROP_IMAGE_MAX_PIXELS / (width * height)));
  let w = Math.max(2, Math.floor((width * ratio) / 2) * 2);
  let h = Math.max(2, Math.floor((height * ratio) / 2) * 2);
  while (w > PROP_IMAGE_MAX_EDGE || h > PROP_IMAGE_MAX_EDGE || w * h > PROP_IMAGE_MAX_PIXELS) {
    w = Math.max(2, w - 2);
    h = Math.max(2, h - 2);
  }
  return { width: w, height: h, h3: false, scaled: true };
}

async function importPropReference(
  input: string, dir: string, work: string, kind: PropImageKind, signal: AbortSignal,
): Promise<ImageAsset> {
  const bytes = await readFile(input);
  if (bytes.length > MAX_IMAGE_BYTES) throw new ImportError(413, '文件不能超过 24 MiB');
  const size = await probePropImage(input, bytes, kind, signal);
  const target = propReferenceTarget(size.width, size.height);
  const keepNative = target.width === size.width && target.height === size.height;
  if (kind === 'jpeg' && keepNative) {
    const id = await clipChecksum(input);
    if (!id || id !== sha256Hex(bytes)) throw new ImportError(422, '道具参考图导入失败：文件校验不一致');
    await commitTempFile(input, dir, id + '.jpg', signal);
    return { id, model: 'local', prompt: '本地道具参考图' };
  }
  const output = join(work, 'prop-reference.jpg');
  const filters = target.scaled ? ['-vf', `scale=${target.width}:${target.height}:flags=lanczos,setsar=1`] : [];
  await run('ffmpeg', [
    '-nostdin', '-xerror', '-filter_threads', '2',
    // 强制图像解复用器，禁止把上传内容解释成播放列表或外部引用；只转码或等比缩小，不补边不放大。
    '-f', kind + '_pipe', '-i', input,
    '-map', '0:V:0', '-an', '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
    '-frames:v', '1', ...filters,
    '-c:v', 'mjpeg', '-q:v', target.h3 ? '1' : '2', '-pix_fmt', 'yuvj420p', '-threads', '2', '-update', '1',
    output,
  ], signal);
  const stat = await lstat(output);
  if (!stat.isFile() || stat.size === 0) throw new ImportError(422, '转码结果为空');
  if (stat.size > MAX_IMAGE_BYTES) throw new ImportError(422, '道具参考图超过 24 MiB 上限');
  const converted = await readFile(output);
  const convertedSize = await probeImageSize(converted, 'jpeg', signal);
  if (!convertedSize || convertedSize.width !== target.width || convertedSize.height !== target.height) {
    throw new ImportError(422, '道具参考图转码尺寸不符合约定');
  }
  const id = await clipChecksum(output);
  if (!id || id !== sha256Hex(converted)) throw new ImportError(422, '道具参考图导入失败：文件校验不一致');
  await commitTempFile(output, dir, id + '.jpg', signal);
  return { id, model: 'local', prompt: '本地道具参考图' };
}

async function convert(req: IncomingMessage, root: string, signal: AbortSignal): Promise<Imported> {
  return withMediaWorkspace<Imported>(root, async (dir, work) => {
    const input = join(work, 'input');
    const kind = await receive(req, input);
    if (kind === 'mp3' || kind === 'wav' || kind === 'flac') {
      try {
        return { sound: await importSound(dir, work, kind, signal) };
      } catch (error) {
        throw new ImportError(422, error instanceof Error && !('code' in error) ? error.message : '音频导入失败');
      }
    }
    if (req.headers['x-vmaker-kind'] === 'prop-reference') {
      if (kind !== 'jpeg' && kind !== 'png' && kind !== 'webp') {
        throw new ImportError(415, '道具参考图仅支持 JPEG、PNG 或 WebP 图片');
      }
      return { image: await importPropReference(input, dir, work, kind, signal) };
    }
    const video = kind === 'mp4';
    const ext = video ? 'mp4' : 'jpg';
    const output = join(work, 'output.' + ext);
    if (video) await probeVideo(input, signal);
    // 强制使用对应的解复用器，禁止将用户文件解释成播放列表或跟随 MOV 外部引用。
    const demuxer = video ? MOV_OPTIONS : ['-f', kind + '_pipe'];
    const texture = req.headers['x-vmaker-kind'] === 'texture';
    const encode = video
      ? ['-vf', `setpts=PTS-STARTPTS,fps=${FPS}:round=up,${FIT_FRAME}`, '-frames:v', String(MAX_FRAMES + 1),
        ...CLIP_ENCODING, '-fs', String(MAX_CLIP_BYTES)]
      : ['-vf', texture ? FIT_TEXTURE : FIT_FRAME, '-frames:v', '1', '-c:v', 'mjpeg', '-q:v', '3',
        '-pix_fmt', 'yuvj420p', '-threads', '2', '-update', '1'];
    await run('ffmpeg', [
      '-nostdin', '-xerror', '-filter_threads', '2', ...demuxer, '-i', input,
      '-map', '0:V:0', '-an', '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1', ...encode, output,
    ], signal);
    const id = await clipChecksum(output);
    if (!id) throw new ImportError(422, '转码结果为空或超出大小限制');
    const model = 'local';
    if (!video) {
      await commitTempFile(output, dir, id + '.jpg', signal);
      return { image: { id, model, prompt: texture ? '本地衣料' : '本地图片' } };
    }
    const frames = await probeVideo(output, signal);
    if (!Number.isInteger(frames) || frames < 1 || frames > MAX_FRAMES) throw new ImportError(422, '视频帧数无效或超过 60 秒');
    await commitTempFile(output, dir, id + '.mp4', signal);
    return { animation: { id, model, frames, prompt: '本地视频' } };
  });
}

let activeImports = 0;

async function importModel(req: IncomingMessage, root: string, signal: AbortSignal) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_MODEL_BYTES) throw new ImportError(413, 'GLB 不能超过 300 MiB');
    chunks.push(chunk);
  }
  return saveModel(root, Buffer.concat(chunks), signal);
}

export async function importMedia(req: IncomingMessage, res: ServerResponse, root: string, allowed: boolean) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  const controller = new AbortController();
  const model = req.url === '/models/import';
  const limit = model ? MAX_MODEL_BYTES : req.headers['x-vmaker-kind'] === 'prop-reference' ? MAX_IMAGE_BYTES : MAX_UPLOAD;
  res.once('close', () => controller.abort());
  try {
    const site = req.headers['sec-fetch-site'];
    if (!allowed || req.headers.origin !== new URL('http://' + req.headers.host).origin || (site && site !== 'same-origin')) {
      throw new ImportError(403, '仅允许从当前工作台导入素材');
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      throw new ImportError(405, '请使用 POST 上传文件');
    }
    if (req.headers['content-type']?.toLowerCase() !== 'application/octet-stream') throw new ImportError(415, '请上传原始二进制文件');
    if (Number(req.headers['content-length']) > limit) throw new ImportError(413, `文件不能超过 ${limit / 1048576} MiB`);
    if (activeImports >= 2) throw new ImportError(429, '已有素材正在导入，请稍后再试');
    activeImports++;
    try {
      const asset = await (model ? importModel : convert)(req, root, controller.signal);
      res.end(JSON.stringify(asset));
    } finally {
      activeImports--;
    }
  } catch (err) {
    if (res.destroyed) return;
    if (!req.complete) {
      res.setHeader('Connection', 'close');
      req.resume();
    }
    res.statusCode = err instanceof ImportError ? err.status : err instanceof InvalidGlb ? 422 : 500;
    const failure = model ? '无法写入模型，请检查磁盘和目录权限' : '本地导入失败，请检查磁盘、目录权限和 FFmpeg';
    res.end(JSON.stringify({ error: err instanceof ImportError || err instanceof InvalidGlb ? err.message : failure }));
  }
}
