import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, open, rm, unlink, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { MAX_MODEL_BYTES, ProjectSchema, type Project } from '@vmaker/shared';
import { MAX_AUDIO_BYTES, MAX_CLIP_BYTES, MAX_IMAGE_BYTES, isMp3, sha256Hex, sniffImage, withMediaWorkspace } from './media-files.js';
import { InvalidGlb, validateGlb } from './model-glb.js';
import { readBounded } from './model-files.js';
import type { ProjectStore } from './store.js';

export const MAX_BUNDLE_BYTES = 1024 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAGIC = Buffer.from('VMKTBND1', 'ascii');
const HEADER_BYTES = MAGIC.length + 4;
const CHUNK_BYTES = 1024 * 1024;
const SAFE_READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const HEX64_RE = /^[0-9a-f]{64}$/;
const MP4_BRAND = /^(?:isom|iso[2-9]|mp4[12]|avc1|M4V |MSNV|dash|XAVC)$/;

type RefKind = 'image' | 'audio' | 'video' | 'model';
type FileRef = { kind: RefKind; id: string };

const LIMITS: Record<RefKind, number> = {
  image: MAX_IMAGE_BYTES,
  audio: MAX_AUDIO_BYTES,
  video: MAX_CLIP_BYTES,
  model: MAX_MODEL_BYTES,
};
const EXTENSIONS: Record<Exclude<RefKind, 'model'>, 'jpg' | 'mp3' | 'mp4'> = {
  image: 'jpg',
  audio: 'mp3',
  video: 'mp4',
};
const KNOWN_KEYS = new Set(['image', 'audio', 'video', 'model']);

const ManifestFileSchema = z.object({
  kind: z.enum(['image', 'audio', 'video', 'model']),
  id: z.string().regex(HEX64_RE),
  size: z.number().int().positive().max(MAX_BUNDLE_BYTES),
}).strict();

const ManifestSchema = z.object({
  version: z.literal(1),
  project: z.unknown(),
  files: z.array(ManifestFileSchema).max(10000),
}).strict();

function isMp4(header: Buffer): boolean {
  return header.length >= 12
    && header.toString('latin1', 4, 8) === 'ftyp'
    && MP4_BRAND.test(header.toString('latin1', 8, 12));
}

function validateKind(kind: RefKind, header: Buffer, id: string) {
  if (kind === 'image') {
    if (sniffImage(header) !== 'jpeg') throw new Error(`图片文件格式无效：${id}`);
    return;
  }
  if (kind === 'audio') {
    if (!isMp3(header)) throw new Error(`音频文件格式无效：${id}`);
    return;
  }
  if (kind === 'video') {
    if (!isMp4(header)) throw new Error(`视频文件格式无效：${id}`);
    return;
  }
  throw new Error(`不支持的文件类型：${String(kind)}`);
}

function referencedFiles(project: Project): FileRef[] {
  const refs = new Map<string, FileRef>();
  const addRef = (kind: RefKind, id: string) => {
    if (!HEX64_RE.test(id)) throw new Error(`工程引用了无效的文件编号：${id}`);
    refs.set(kind + ':' + id, { kind, id });
  };
  const addScene = (scene: Project['shots'][number]['placed']) => {
    if (scene.image) addRef('image', scene.image.id);
    if (scene.animation) {
      addRef('video', scene.animation.id);
      const base = scene.animation.live?.asset.spec.base;
      if (base) addRef('model', base.src);
    }
  };
  for (const shot of project.shots) {
    for (const choice of shot.choices) addScene(choice);
    addScene(shot.placed);
    if (shot.voice) addRef('audio', shot.voice.id);
    if (shot.motion?.trim) addRef('video', shot.motion.trim.src);
    for (const layer of shot.motion?.layers ?? []) addRef('video', layer.src);
    for (const clip of shot.models3d ?? []) {
      const base = clip.asset.spec.base;
      if (base) addRef('model', base.src);
    }
    const cinema = shot.cinema;
    if (cinema) {
      if (cinema.reference) addRef('image', cinema.reference);
      const design = cinema.characterAsset?.design;
      if (design?.sheet) addRef('image', design.sheet);
      if (design?.src) addRef('model', design.src);
    }
  }
  for (const sound of project.sounds ?? []) addRef('audio', sound.src);
  return [...refs.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
}

function sourcePath(mediaRoot: string, ref: FileRef): string {
  if (ref.kind === 'model') return join(mediaRoot, 'models', `${ref.id}.glb`);
  return join(mediaRoot, 'media', `${ref.id}.${EXTENSIONS[ref.kind]}`);
}

function targetPath(mediaDir: string, modelsDir: string | null, ref: FileRef): string {
  if (ref.kind === 'model') {
    if (!modelsDir) throw new Error('模型目录无效。');
    return join(modelsDir, `${ref.id}.glb`);
  }
  return join(mediaDir, `${ref.id}.${EXTENSIONS[ref.kind]}`);
}

async function existingDir(root: string, name: string, label: string): Promise<string> {
  const dir = join(root, name);
  let stat;
  try {
    stat = await lstat(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`${label}不存在：${name}`);
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${label}不安全：禁止使用符号链接或非目录项`);
  return dir;
}

async function ensureModelsDir(root: string): Promise<string> {
  const dir = join(root, 'models');
  await mkdir(dir, { recursive: true });
  const stat = await lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('模型目录不安全：禁止使用符号链接或非目录项');
  return dir;
}

async function openRegular(path: string, label: string, limit: number, allowEmpty = false): Promise<{ handle: FileHandle; size: number }> {
  let handle: FileHandle;
  try {
    handle = await open(path, SAFE_READ);
  } catch {
    throw new Error(`${label}不存在、是符号链接或不可读`);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`${label}不是普通文件`);
    if (!allowEmpty && stat.size === 0) throw new Error(`${label}为空`);
    if (stat.size > limit) throw new Error(`${label}超过大小上限`);
    return { handle, size: stat.size };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readRegularAll(path: string, label: string, limit: number, expectedSize?: number): Promise<Buffer> {
  const { handle, size } = await openRegular(path, label, limit);
  try {
    if (expectedSize !== undefined && size !== expectedSize) throw new Error(`${label}大小与清单不一致`);
    const data = await handle.readFile();
    if (data.length !== size) throw new Error(`${label}读取不完整`);
    return data;
  } finally {
    await handle.close();
  }
}

async function writeAll(handle: FileHandle, data: Buffer, position: number) {
  let offset = 0;
  while (offset < data.length) {
    const { bytesWritten } = await handle.write(data, offset, data.length - offset, position + offset);
    if (bytesWritten <= 0) throw new Error('写入工程包失败');
    offset += bytesWritten;
  }
}

async function readFully(handle: FileHandle, length: number, position: number): Promise<Buffer> {
  const data = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(data, offset, length - offset, position + offset);
    if (bytesRead === 0) throw new Error('工程包不完整');
    offset += bytesRead;
  }
  return data;
}

async function copyHashed(
  source: FileHandle,
  size: number,
  dest: FileHandle,
  destOffset: number,
  label: string,
): Promise<{ hash: string; header: Buffer; written: number }> {
  const hash = createHash('sha256');
  const header = Buffer.alloc(Math.min(16, size));
  let headerBytes = 0;
  let position = 0;
  let written = 0;
  while (written < size) {
    const remaining = size - written;
    const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, remaining));
    const { bytesRead } = await source.read(chunk, 0, chunk.length, position);
    if (bytesRead === 0) throw new Error(`${label}读取不完整`);
    const used = chunk.subarray(0, bytesRead);
    if (headerBytes < header.length) {
      const take = Math.min(header.length - headerBytes, used.length);
      used.copy(header, headerBytes, 0, take);
      headerBytes += take;
    }
    hash.update(used);
    await writeAll(dest, used, destOffset + written);
    position += bytesRead;
    written += bytesRead;
  }
  return { hash: hash.digest('hex'), header, written };
}

async function hashHandle(handle: FileHandle): Promise<string> {
  const hash = createHash('sha256');
  let position = 0;
  const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
  while (true) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
    if (bytesRead === 0) break;
    hash.update(chunk.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.digest('hex');
}

async function existingMatches(path: string, id: string, limit: number): Promise<boolean> {
  let stat;
  try {
    stat = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('目标路径已存在非普通文件，拒绝覆盖');
  if (!stat.size || stat.size > limit) throw new Error('目标路径已存在冲突文件，拒绝覆盖');
  const { handle } = await openRegular(path, '目标文件', limit);
  try {
    const hash = await hashHandle(handle);
    if (hash !== id) throw new Error('目标路径已存在同名但内容不同的文件，拒绝覆盖');
    return true;
  } finally {
    await handle.close();
  }
}

async function commitNoOverwrite(
  tempPath: string,
  finalPath: string,
  id: string,
  limit: number,
  created: string[],
): Promise<void> {
  if (await existingMatches(finalPath, id, limit)) return;
  try {
    await link(tempPath, finalPath);
    created.push(finalPath);
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      if (await existingMatches(finalPath, id, limit)) return;
      throw new Error('目标路径已存在冲突文件，拒绝覆盖');
    }
    if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'EXDEV') throw error;
  }
  const data = await readBounded(tempPath, limit);
  let handle: FileHandle;
  try {
    handle = await open(finalPath, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      if (await existingMatches(finalPath, id, limit)) return;
      throw new Error('目标路径已存在冲突文件，拒绝覆盖');
    }
    throw error;
  }
  try {
    await handle.writeFile(data);
    await handle.sync();
    created.push(finalPath);
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(finalPath).catch(() => undefined);
    throw error;
  }
  await handle.close();
}

export async function makeTeamBundle(
  mediaRoot: string,
  project: Project,
): Promise<{ path: string; size: number; cleanup: () => Promise<void> }> {
  const parsed = ProjectSchema.safeParse(project);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue && issue.path.length > 0 ? issue.path.join('.') : 'project';
    throw new Error(`工程数据不合法（${where}: ${issue ? issue.message : '格式错误'}）`);
  }
  const normalized = parsed.data;
  const refs = referencedFiles(normalized);
  await mkdir(mediaRoot, { recursive: true });
  const rootStat = await lstat(mediaRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('数据目录不安全：禁止使用符号链接或非目录项');
  if (refs.some((ref) => ref.kind !== 'model')) await existingDir(mediaRoot, 'media', '媒体目录');
  if (refs.some((ref) => ref.kind === 'model')) await existingDir(mediaRoot, 'models', '模型目录');

  const entries: { ref: FileRef; size: number }[] = [];
  let totalBytes = 0;
  for (const ref of refs) {
    const limit = LIMITS[ref.kind];
    const { handle, size } = await openRegular(sourcePath(mediaRoot, ref), `${ref.kind} 文件`, limit);
    await handle.close();
    totalBytes += size;
    if (totalBytes > MAX_BUNDLE_BYTES) throw new Error('工程包超过 1 GiB 上限');
    entries.push({ ref, size });
  }

  const manifest = {
    version: 1 as const,
    project: normalized,
    files: entries.map(({ ref, size }) => ({ kind: ref.kind, id: ref.id, size })),
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest), 'utf8');
  if (manifestBytes.length > MAX_MANIFEST_BYTES) throw new Error('工程清单超过大小上限');
  const totalSize = HEADER_BYTES + manifestBytes.length + totalBytes;
  if (totalSize > MAX_BUNDLE_BYTES) throw new Error('工程包超过 1 GiB 上限');

  const tempDir = await mkdtemp(join(mediaRoot, '.team-bundle-'));
  const cleanup = async () => {
    await rm(tempDir, { recursive: true, force: true });
  };
  const bundlePath = join(tempDir, 'bundle.vmtb');
  try {
    const out = await open(bundlePath, 'wx', 0o600);
    let outOffset = 0;
    try {
      await writeAll(out, MAGIC, outOffset);
      outOffset += MAGIC.length;
      const length = Buffer.alloc(4);
      length.writeUInt32BE(manifestBytes.length, 0);
      await writeAll(out, length, outOffset);
      outOffset += 4;
      await writeAll(out, manifestBytes, outOffset);
      outOffset += manifestBytes.length;

      for (const { ref, size } of entries) {
        const limit = LIMITS[ref.kind];
        const srcPath = sourcePath(mediaRoot, ref);
        if (ref.kind === 'model') {
          const data = await readRegularAll(srcPath, '模型文件', limit, size);
          if (sha256Hex(data) !== ref.id) throw new Error(`模型文件校验失败：${ref.id}`);
          try {
            validateGlb(data);
          } catch (error) {
            if (error instanceof InvalidGlb) throw new Error(`模型文件格式无效：${error.message}`);
            throw error;
          }
          await writeAll(out, data, outOffset);
          outOffset += data.length;
          continue;
        }
        const { handle, size: actualSize } = await openRegular(srcPath, `${ref.kind} 文件`, limit);
        try {
          if (actualSize !== size) throw new Error(`${ref.kind} 文件在打包过程中发生变化`);
          const copied = await copyHashed(handle, size, out, outOffset, `${ref.kind} 文件`);
          if (copied.written !== size) throw new Error(`${ref.kind} 文件读取不完整`);
          validateKind(ref.kind, copied.header, ref.id);
          if (copied.hash !== ref.id) throw new Error(`${ref.kind} 文件校验失败：${ref.id}`);
          outOffset += size;
        } finally {
          await handle.close();
        }
      }
      if (outOffset !== totalSize) throw new Error('工程包大小与清单不一致');
      await out.sync();
    } finally {
      await out.close();
    }
    return { path: bundlePath, size: totalSize, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export async function importTeamBundle(
  mediaRoot: string,
  store: ProjectStore,
  filePath: string,
): Promise<{ id: string; name: string }> {
  const { handle: input, size: fileSize } = await openRegular(filePath, '工程包文件', MAX_BUNDLE_BYTES);
  try {
    const header = await readFully(input, HEADER_BYTES, 0);
    const magic = header.subarray(0, MAGIC.length);
    if (!magic.equals(MAGIC)) throw new Error('工程包格式无效或版本不支持');
    const manifestLength = header.readUInt32BE(MAGIC.length);
    if (manifestLength === 0 || manifestLength > MAX_MANIFEST_BYTES) throw new Error('工程清单大小无效');
    if (HEADER_BYTES + manifestLength > fileSize) throw new Error('工程包不完整');
    const manifestBytes = await readFully(input, manifestLength, HEADER_BYTES);
    let manifestRaw: unknown;
    try {
      manifestRaw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes));
    } catch {
      throw new Error('工程清单不是有效 JSON');
    }
    const manifestParsed = ManifestSchema.safeParse(manifestRaw);
    if (!manifestParsed.success) throw new Error('工程清单格式无效');
    const manifest = manifestParsed.data;
    const projectParsed = ProjectSchema.safeParse(manifest.project);
    if (!projectParsed.success) throw new Error('工程清单中的项目数据无效');
    const project = projectParsed.data;

    const expectedRefs = referencedFiles(project);
    const seen = new Set<string>();
    let payloadBytes = 0;
    for (const file of manifest.files) {
      if (!KNOWN_KEYS.has(file.kind)) throw new Error('工程清单包含不支持的文件类型');
      const key = file.kind + ':' + file.id;
      if (seen.has(key)) throw new Error('工程清单包含重复文件');
      seen.add(key);
      if (file.size > LIMITS[file.kind]) throw new Error(`${file.kind} 文件超过大小上限`);
      payloadBytes += file.size;
    }
    if (payloadBytes > MAX_BUNDLE_BYTES || HEADER_BYTES + manifestLength + payloadBytes !== fileSize) {
      throw new Error('工程包大小与清单不一致');
    }
    const expectedKeys = new Set(expectedRefs.map((ref) => ref.kind + ':' + ref.id));
    if (seen.size !== expectedKeys.size || [...expectedKeys].some((key) => !seen.has(key))) {
      throw new Error('工程清单中的文件与工程引用不一致');
    }

    return await withMediaWorkspace(mediaRoot, async (mediaDir, work) => {
      const tempFiles: string[] = [];
      let position = HEADER_BYTES + manifestLength;
      for (let i = 0; i < manifest.files.length; i++) {
        const entry = manifest.files[i]!;
        const kind = entry.kind as RefKind;
        const limit = LIMITS[kind];
        const tempPath = join(work, `entry-${i}.bin`);
        const temp = await open(tempPath, 'wx', 0o600);
        try {
          const hash = createHash('sha256');
          const headerBuf = Buffer.alloc(Math.min(16, entry.size));
          let headerBytes = 0;
          let written = 0;
          while (written < entry.size) {
            const remaining = entry.size - written;
            const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, remaining));
            const { bytesRead } = await input.read(chunk, 0, chunk.length, position);
            if (bytesRead === 0) throw new Error('工程包文件数据不完整');
            const used = chunk.subarray(0, bytesRead);
            if (headerBytes < headerBuf.length) {
              const take = Math.min(headerBuf.length - headerBytes, used.length);
              used.copy(headerBuf, headerBytes, 0, take);
              headerBytes += take;
            }
            hash.update(used);
            let offset = 0;
            while (offset < used.length) {
              const { bytesWritten } = await temp.write(used, offset, used.length - offset, written + offset);
              if (bytesWritten <= 0) throw new Error('写入临时文件失败');
              offset += bytesWritten;
            }
            position += bytesRead;
            written += bytesRead;
          }
          if (hash.digest('hex') !== entry.id) throw new Error(`${kind} 文件内容校验失败：${entry.id}`);
          if (kind === 'model') {
            const data = await readBounded(tempPath, MAX_MODEL_BYTES);
            if (data.length !== entry.size) throw new Error('模型文件大小不一致');
            try {
              validateGlb(data);
            } catch (error) {
              if (error instanceof InvalidGlb) throw new Error(`模型文件格式无效：${error.message}`);
              throw error;
            }
          } else {
            validateKind(kind, headerBuf, entry.id);
          }
        } finally {
          await temp.close();
        }
        tempFiles.push(tempPath);
      }
      if (position !== fileSize) throw new Error('工程包包含多余数据');

      const hasModels = manifest.files.some((file) => file.kind === 'model');
      const modelsDir = hasModels ? await ensureModelsDir(mediaRoot) : null;
      const created: string[] = [];
      try {
        for (let i = 0; i < manifest.files.length; i++) {
          const entry = manifest.files[i]!;
          const kind = entry.kind as RefKind;
          const finalPath = targetPath(mediaDir, modelsDir, { kind, id: entry.id });
          await commitNoOverwrite(tempFiles[i]!, finalPath, entry.id, LIMITS[kind], created);
        }
        const imported: Project = { ...project, id: randomUUID(), revision: 0 };
        const saved = await store.save(imported);
        return { id: saved.id, name: saved.name };
      } catch (error) {
        for (const path of created) await unlink(path).catch(() => undefined);
        throw error;
      }
    });
  } finally {
    await input.close();
  }
}
