import { constants as fsConstants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, open, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { collectProjectMediaRefs, type Project, type ProjectMediaKind, type ProjectMediaRef } from '@vmaker/shared';
import { MAX_AUDIO_BYTES, MAX_CLIP_BYTES, MAX_IMAGE_BYTES, isMp3 } from './media-files.js';

const RULES: Record<ProjectMediaKind, { ext: string; limit: number }> = {
  image: { ext: 'jpg', limit: MAX_IMAGE_BYTES },
  video: { ext: 'mp4', limit: MAX_CLIP_BYTES },
  audio: { ext: 'mp3', limit: MAX_AUDIO_BYTES },
};
const HASH_CHUNK = 1024 * 1024;

async function hashHandle(handle: FileHandle): Promise<string> {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(HASH_CHUNK);
  let offset = 0;
  while (true) {
    const { bytesRead } = await handle.read(buffer, 0, HASH_CHUNK, offset);
    if (bytesRead === 0) break;
    hash.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return hash.digest('hex');
}

async function fileExists(mediaDir: string, kind: ProjectMediaKind, id: string): Promise<boolean> {
  const rule = RULES[kind];
  const filePath = path.join(mediaDir, id + '.' + rule.ext);
  if (path.dirname(filePath) !== mediaDir) return false;
  let handle: FileHandle | undefined;
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > rule.limit) return false;
    if (kind === 'image') {
      if (info.size < 4) return false;
      const head = Buffer.alloc(2);
      const tail = Buffer.alloc(2);
      const headRead = await handle.read(head, 0, 2, 0);
      const tailRead = await handle.read(tail, 0, 2, info.size - 2);
      if (headRead.bytesRead !== 2 || tailRead.bytesRead !== 2) return false;
      if (head[0] !== 0xff || head[1] !== 0xd8 || tail[0] !== 0xff || tail[1] !== 0xd9) return false;
    } else if (kind === 'audio') {
      const size = Math.min(10, info.size);
      const head = Buffer.alloc(size);
      const read = await handle.read(head, 0, size, 0);
      if (read.bytesRead !== size) return false;
      if (!isMp3(head.subarray(0, read.bytesRead))) return false;
    }
    // 复用已安全打开的文件句柄计算内容哈希，避免关闭后按路径二次打开跟随符号链接。
    const digest = await hashHandle(handle);
    return digest === id;
  } catch {
    return false;
  } finally {
    if (handle) await handle.close().catch(() => undefined);
  }
}

/** 导入前核对工程引用的媒体文件，任何符号链接、越界、损坏或缺失条目都会列入缺失清单。 */
export async function checkProjectMedia(homeRoot: string, project: Project): Promise<ProjectMediaRef[]> {
  const refs = collectProjectMediaRefs(project);
  if (refs.length === 0) return [];
  const mediaDir = path.join(homeRoot, 'media');
  let dirOk = false;
  try {
    const info = await lstat(mediaDir);
    dirOk = !info.isSymbolicLink() && info.isDirectory();
  } catch {
    dirOk = false;
  }
  if (!dirOk) return refs;
  const missing: ProjectMediaRef[] = [];
  for (const ref of refs) {
    if (!(await fileExists(mediaDir, ref.kind, ref.id))) missing.push(ref);
  }
  return missing;
}
