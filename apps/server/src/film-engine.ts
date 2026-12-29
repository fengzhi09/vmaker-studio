import { LibraryLookSchema, type LibraryLook, type Camera } from '@vmaker/shared';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkGodot, prepareGodot } from './animation/godot.js';
import { run } from './animation/process.js';
import { drawFrame, parseProgram, type Shot } from './animation/program.js';
import { CLIP_ENCODING, clipChecksum } from './media-files.js';

export { studioDescription, programmingGuide } from './animation/guide.js';
export { AnimationProgramError, checkProgram } from './animation/program.js';

const assets = fileURLToPath(new URL('../../../examples/ferry/', import.meta.url));
const renderer = fileURLToPath(new URL('./animation/studio.cpp', import.meta.url));
const compiling = ['-std=c++17', '-O3', '-I', assets, renderer, '-lGL', '-lEGL'];

const engineNames = { godot: 'Godot + Blender', egl: 'EGL' };
type VideoEngine = keyof typeof engineNames;

function videoEngine(engine?: VideoEngine, look?: LibraryLook): VideoEngine {
  const value = engine || process.env.VMAKER_VIDEO_ENGINE?.trim() || (look ? 'godot' : 'egl');
  if (look && value === 'egl') throw new Error('EGL 不支持素材库人物和场景，请选择 Godot 引擎或取消绑定。');
  if (value === 'godot' || value === 'egl') return value;
  throw new Error('VMAKER_VIDEO_ENGINE 只支持 godot 或 egl');
}

export function videoEngineName(look?: LibraryLook) {
  return engineNames[videoEngine(undefined, look)];
}

/** 在发出可能计费的请求之前检查本机引擎和角色资源。 */
export async function checkVideoEngine(look?: LibraryLook) {
  const engine = videoEngine(undefined, look);
  if (engine === 'godot') await checkGodot();
  return engine;
}

function eglEncoding(workbench: boolean) {
  const size = workbench ? '1280:720' : '1920:1080';
  const options = workbench ? CLIP_ENCODING : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '14', '-threads', '8'];
  return [
    '-hide_banner', '-nostdin', '-loglevel', 'error', '-xerror',
    '-f', 'rawvideo', '-s', '2560x1440', '-pixel_format', 'rgb24', '-framerate', '30', '-i', 'pipe:0',
    '-an', '-filter_threads', '6', '-vf', `scale=${size}:flags=lanczos:out_color_matrix=bt709,format=yuv420p`,
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
    ...options,
  ];
}

async function sourceKey(settings: string[] | string) {
  const hash = createHash('sha256').update(JSON.stringify([compiling, settings]));
  hash.update(await readFile(renderer));
  for (const file of (await readdir(assets)).sort()) {
    if (/\.(cpp|h|glsl|vert|frag)$/.test(file)) hash.update(await readFile(join(assets, file)));
  }
  return hash.digest('hex');
}

async function cachedDigest(file: string, key: string) {
  try {
    const mark = file + '.sha256';
    const stat = await lstat(mark);
    if (!stat.isFile() || stat.size !== 129) return null;
    const digest = await clipChecksum(file);
    return digest && (await readFile(mark, 'utf8')) === key + ' ' + digest ? digest : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function studioInput(shot: Shot, count: number, shotNumber: number, offset: number) {
  let input = `${offset} ${count}\n`;
  for (let f = 0; f < count; f++) input += drawFrame(shot, f, count, shotNumber);
  return input;
}

async function compileStudio(binary: string, signal: AbortSignal) {
  await run(assets, [{ command: 'g++', args: [...compiling, '-o', binary], label: '编译三维渲染器' }], signal, 120_000);
}

/** 旧单镜只有受限程序。首次编辑补存数值骨架，随后复用。 */
export async function recoverMotion(
  work: string, clip: { program: string; frames: number; camera?: Camera }, signal: AbortSignal,
) {
  const binary = join(work, 'studio');
  const data = join(work, 'frames');
  const motion = join(work, 'recovered.txt');
  const [shot] = parseProgram(clip.program, 1, clip.camera);
  await writeFile(data, studioInput(shot, clip.frames, 1, 0), { flag: 'wx', signal });
  await compileStudio(binary, signal);
  await run(work, [{ command: binary, args: ['--motion', data, motion], label: '恢复三维运动' }], signal, 120_000);
  return readFile(motion, { encoding: 'utf8', signal });
}

const active = new Set<string>();

interface RenderOptions {
  program: string;
  dir: string;
  frames: number[];
  signal: AbortSignal;
  engine?: VideoEngine;
  workbench?: boolean;
  camera?: Camera;
  look?: LibraryLook;
  onMotion?: (source: string) => void;
  onProgress?: (done: number, total: number) => void;
}

/** 进度只统计已通过校验并写入制作目录的无声片段。 */
export async function renderClips({ program, dir, frames, signal, engine, workbench = false, camera, look, onMotion, onProgress }: RenderOptions) {
  signal.throwIfAborted();
  const appearance = LibraryLookSchema.optional().parse(look);
  const backend = videoEngine(engine, appearance);
  const shots = parseProgram(program, frames.length, camera);
  if (frames.some(n => !Number.isInteger(n) || n < 1 || n > 1800) || frames.reduce((a, b) => a + b, 0) > 4500) {
    throw new Error('动画帧数超出范围');
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const root = await realpath(dir);
  if (active.has(root)) throw new Error('该目录正在渲染');
  active.add(root);
  let work: string | undefined;
  try {
    work = await mkdtemp(join(root, '.render-'));
    const binary = join(work, 'studio');
    const data = join(work, 'frames');
    const temp = join(work, 'video.mp4');
    const godot = backend === 'godot' ? await prepareGodot(work, workbench, signal, appearance) : undefined;
    const source = await sourceKey(godot?.key ?? eglEncoding(workbench));
    const clips: { file: string; id: string }[] = [];
    let compiled = false;
    let offset = 0;
    for (const [i, shot] of shots.entries()) {
      signal.throwIfAborted();
      const file = join(root, `clip-${i}.mp4`);
      const input = studioInput(shot, frames[i], i + 1, offset);
      offset += frames[i];
      const key = createHash('sha256').update(source).update(input).digest('hex');
      let digest = await cachedDigest(file, key);
      if (!digest) {
        if (!compiled) {
          await compileStudio(binary, signal);
          compiled = true;
        }
        await writeFile(data, input);
        if (godot) {
          const motion = await godot.render(binary, data, temp, frames[i], onMotion ? key : undefined);
          if (onMotion) onMotion(await readFile(motion, { encoding: 'utf8', signal }));
        } else {
          await run(assets, [
            { command: binary, args: [data], label: 'EGL 三维绘制' },
            { command: 'ffmpeg', args: [...eglEncoding(workbench), temp], label: 'FFmpeg 编码' },
          ], signal, 600_000);
        }
        digest = await clipChecksum(temp);
        if (!digest) throw new Error('编码后动画片段无效');
        await writeFile(temp + '.sha256', key + ' ' + digest);
        signal.throwIfAborted();
        await rename(temp, file);
        await rename(temp + '.sha256', file + '.sha256');
      }
      signal.throwIfAborted();
      clips.push({ file, id: digest });
      onProgress?.(i + 1, shots.length);
    }
    return clips;
  } finally {
    active.delete(root);
    if (work) await rm(work, { recursive: true, force: true });
  }
}
