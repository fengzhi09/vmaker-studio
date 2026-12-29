import { lstat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FPS } from '@vmaker/shared';
import { MAX_CLIP_BYTES, runProcess, sha256Hex, sniffImage } from '../media-files.js';
import { readBounded } from '../model-files.js';

const WINDOW = 24;
const PNG_END = Buffer.from('0000000049454e44ae426082', 'hex');

async function decode(work: string, first: number, count: number, signal: AbortSignal) {
  const output = await runProcess('ffmpeg', [
    '-nostdin', '-v', 'error', '-xerror', '-filter_threads', '2', '-threads', '1',
    '-f', 'mov', '-protocol_whitelist', 'file', '-enable_drefs', '0', '-use_absolute_path', '0',
    '-max_pixels', String(1280 * 720), '-max_alloc', String(128 * 1024 * 1024),
    '-ss', String(first / FPS), '-i', 'overlay.mov',
    '-map', '0:v:0', '-frames:v', String(count), '-threads', '4', '-pix_fmt', 'rgba',
    '-compression_level', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1',
  ], { cwd: work, signal, label: '海滩包装图层', timeoutMs: 15000, maxStdout: 24 * 1024 * 1024 });
  if (output.exitCode !== 0 || output.overflow || output.timedOut || output.stderr) throw new Error('无法解码镜头包装图层');
  const images = [];
  for (let offset = 0; offset < output.stdout.length;) {
    const stop = output.stdout.indexOf(PNG_END, offset);
    if (stop < 0) throw new Error('镜头包装图层不完整');
    const image = output.stdout.subarray(offset, stop + PNG_END.length);
    if (sniffImage(image) !== 'png' || image.readUInt32BE(16) !== 1280 || image.readUInt32BE(20) !== 720) {
      throw new Error('镜头包装图层尺寸不符');
    }
    images.push(image);
    offset = stop + PNG_END.length;
  }
  if (images.length !== count) throw new Error('镜头包装图层帧数不符');
  return images;
}

/** 包装是原片已有的透明视频。只在内存保留当前区间和连续播放将要用到的下一区间。 */
export class LiveOverlay {
  private current = '';
  private previous = -1;
  private batches = new Map<number, Promise<Buffer[]>>();

  constructor(private root: string, private work: string, private signal: AbortSignal) {}

  async frame(id: string, frame: number, count: number) {
    const key = id + ':' + count;
    if (this.current !== key) {
      const dir = join(this.root, 'model-sources');
      if (!/^[a-f0-9]{64}$/.test(id) || !(await lstat(dir)).isDirectory()) throw new Error('包装图层来源无效');
      const mov = await readBounded(join(dir, id + '.mov'), MAX_CLIP_BYTES);
      if (sha256Hex(mov) !== id) throw new Error('包装图层校验失败');
      // 上一镜的预读也从这个临时文件取数据，等它关闭后才能换源。
      await Promise.allSettled(this.batches.values());
      this.batches.clear();
      this.previous = -1;
      await writeFile(join(this.work, 'overlay.mov'), mov, { signal: this.signal });
      this.current = key;
    }
    const start = frame - frame % WINDOW;
    for (const [offset, batch] of this.batches) {
      if (offset === start || offset === start + WINDOW) continue;
      await Promise.allSettled([batch]);
      this.batches.delete(offset);
    }
    const images = this.batches.get(start) ?? decode(this.work, start, Math.min(count - start, WINDOW), this.signal);
    this.batches.set(start, images);
    const result = await images;
    const next = start + WINDOW;
    const continuous = this.previous >= 0 && frame > this.previous && frame - this.previous <= 5;
    this.previous = frame;
    if (continuous && frame - start >= WINDOW / 2 && next < count && !this.batches.has(next)) {
      const ahead = decode(this.work, next, Math.min(count - next, WINDOW), this.signal);
      this.batches.set(next, ahead);
      // 预读失败时保留当前帧，真正读到下一段时重试并报告错误。
      void ahead.catch(() => { if (this.batches.get(next) === ahead) this.batches.delete(next); });
    }
    return result[frame - start];
  }
}
