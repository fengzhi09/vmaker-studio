import { FPS, type Shot, type TextStyle } from '@vmaker/shared';

// 针对本机 3D 舞台导出的 1280×720@30fps 固定帧率片段。
export const FAST_VIDEO_WIDTH = 1280;
export const FAST_VIDEO_HEIGHT = 720;

type TimedText = Pick<TextStyle, 'hidden' | 'start' | 'end' | 'enter' | 'exit'> | undefined;

function animated(kind: TextStyle['enter']): boolean {
  return Boolean(kind && kind !== 'none');
}

function staticText(style: TimedText, shown: boolean, frames: number): boolean {
  if (!shown) return true;
  if (style?.hidden) return true;
  if ((style?.start ?? 0) > 0) return false;
  if ((style?.end ?? Infinity) < frames) return false;
  return !animated(style?.enter) && !animated(style?.exit);
}

// 与 media-art.js drawTitle/drawCaption 及 text-paint.js drawLayers 的可见性和入场规则一致。
export function hasStaticShotText(shot: Shot): boolean {
  const titleShown = String(shot.placed.title ?? '').replace(/[\r\n]+/g, ' ').trim().length > 0;
  if (!staticText(shot.text?.title, titleShown, shot.frames)) return false;
  const captionShown = String(shot.placed.caption ?? '').replace(/[\r\n]+/g, ' ').trim().length > 0;
  if (!staticText(shot.text?.caption, captionShown, shot.frames)) return false;
  for (const layer of shot.text?.layers ?? []) {
    if (!staticText(layer.style, String(layer.text ?? '').trim().length > 0, shot.frames)) return false;
  }
  return true;
}

// 无转场、无 motion/叠加、帧数一比一（无自动切片重定时）、静态字幕的本地视频镜头。
export function isLocalFastVideoShot(shot: Shot, previous?: Shot): boolean {
  const animation = shot.placed.animation;
  if (!animation || animation.live) return false;
  if (animation.model !== 'local') return false;
  if (animation.frames !== shot.frames) return false;
  if (shot.placed.image) return false;
  if (shot.motion || previous?.motion?.transition) return false;
  if (shot.models3d?.length) return false;
  return hasStaticShotText(shot);
}

export interface ExactVideoProbe {
  streams?: Array<Record<string, unknown>>;
  format?: { duration?: unknown };
}

// HTML 视频校验条件：30fps、720p、固定帧数与时长；不满足时回退 Chrome 原路径复核。
export function isExactLocalVideoSource(probe: ExactVideoProbe, frames: number): boolean {
  const stream = probe.streams?.[0];
  if (!stream) return false;
  if (stream.codec_name !== 'h264' || stream.pix_fmt !== 'yuv420p') return false;
  if (stream.width !== FAST_VIDEO_WIDTH || stream.height !== FAST_VIDEO_HEIGHT) return false;
  if (stream.r_frame_rate !== `${FPS}/1` || stream.avg_frame_rate !== `${FPS}/1`) return false;
  if (Number(stream.nb_frames) !== frames) return false;
  const sar = stream.sample_aspect_ratio;
  if (sar !== undefined && sar !== null && sar !== '1:1' && sar !== '0:1') return false;
  const durations = [stream.duration, probe.format?.duration]
    .filter(value => value !== undefined && value !== null && value !== 'N/A')
    .map(value => Number(value));
  if (!durations.length || durations.some(value => !Number.isFinite(value) || Math.round(value * FPS) !== frames)) return false;
  return true;
}

export function fastVideoFfmpegArgs(sourcePath: string, overlayPath: string, frames: number): string[] {
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-i', sourcePath,
    '-i', overlayPath,
    '-filter_complex',
    '[0:v]setpts=PTS-STARTPTS,format=rgba[base];[1:v]format=rgba[overlay];[base][overlay]overlay=0:0:format=rgb[comp];[comp]format=yuvj420p[out]',
    '-map', '[out]', '-an', '-sn', '-dn',
    '-frames:v', String(frames),
    '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '2', '-pix_fmt', 'yuvj420p',
    'pipe:1',
  ];
}

const SOI = 0xd8;
const EOI = 0xd9;
const SOS = 0xda;
const MAX_FRAME_BYTES = 32 * 1024 * 1024;

// 解析 FFmpeg image2pipe mjpeg 输出：按 JPEG 标记结构切分完整帧，兼容任意分块与渐进扫描。
export class JpegStreamParser {
  private buffer: Buffer = Buffer.alloc(0);
  private offset = 0;
  private state: 'soi' | 'marker' | 'entropy' = 'soi';

  constructor(private readonly onFrame: (frame: Buffer) => void) {}

  push(chunk: Buffer): void {
    if (!chunk.length) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    if (this.buffer.length > MAX_FRAME_BYTES) throw new Error('视频帧过大，无法解析');
    this.scan();
  }

  private emit(end: number): void {
    const frame = Buffer.from(this.buffer.subarray(0, end));
    this.buffer = this.buffer.subarray(end);
    this.offset = 0;
    this.state = 'soi';
    this.onFrame(frame);
  }

  private scan(): void {
    while (true) {
      if (this.state === 'soi') {
        let soi = -1;
        for (let index = this.offset; index + 1 < this.buffer.length; index += 1) {
          if (this.buffer[index] === 0xff && this.buffer[index + 1] === SOI) { soi = index; break; }
        }
        if (soi < 0) {
          const tail = this.buffer.length && this.buffer[this.buffer.length - 1] === 0xff ? this.buffer.subarray(this.buffer.length - 1) : Buffer.alloc(0);
          this.buffer = Buffer.from(tail);
          this.offset = 0;
          return;
        }
        this.buffer = Buffer.from(this.buffer.subarray(soi));
        this.offset = 2;
        this.state = 'marker';
        continue;
      }
      if (this.state === 'marker') {
        if (this.offset + 2 > this.buffer.length) return;
        if (this.buffer[this.offset] !== 0xff) throw new Error('JPEG 标记结构异常');
        const marker = this.buffer[this.offset + 1];
        if (marker === 0xff) { this.offset += 1; continue; }
        if (marker === 0x00) throw new Error('JPEG 标记结构异常');
        if (marker === SOI) throw new Error('JPEG 帧边界异常');
        if (marker === EOI) { this.emit(this.offset + 2); continue; }
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { this.offset += 2; continue; }
        if (this.offset + 4 > this.buffer.length) return;
        const length = this.buffer.readUInt16BE(this.offset + 2);
        if (length < 2) throw new Error('JPEG 段长度异常');
        const end = this.offset + 2 + length;
        if (end > this.buffer.length) return;
        this.offset = end;
        if (marker === SOS) this.state = 'entropy';
        continue;
      }
      // entropy-coded data
      const next = this.buffer.indexOf(0xff, this.offset);
      if (next < 0) { this.offset = this.buffer.length; return; }
      if (next + 1 >= this.buffer.length) { this.offset = next; return; }
      const follower = this.buffer[next + 1];
      if (follower === 0x00) { this.offset = next + 2; continue; }
      if (follower === 0xff) { this.offset = next + 1; continue; }
      if (follower >= 0xd0 && follower <= 0xd7) { this.offset = next + 2; continue; }
      if (follower === EOI) { this.emit(next + 2); continue; }
      // 多扫描段/其他标记：回到标记解析而不消费该标记。
      this.offset = next;
      this.state = 'marker';
    }
  }
}
