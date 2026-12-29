import { SceneItemsSchema, type ObjectChange, type LibraryLook } from '@vmaker/shared';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLIP_ENCODING, runProcess } from '../media-files.js';
import { run } from './process.js';

const projectRoot = fileURLToPath(new URL('../../../../engines/godot/', import.meta.url));
const encoding = [
  '-hide_banner', '-nostdin', '-loglevel', 'error', '-xerror', '-err_detect', 'explode',
  '-f', 'image2', '-framerate', '30', '-start_number', '0', '-c:v', 'mjpeg', '-i', 'images/%06d.jpg',
  '-an', '-filter_threads', '6', '-vf', 'scale=iw:ih:in_range=pc:out_range=tv:out_color_matrix=bt709,format=yuv420p',
  '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
  ...CLIP_ENCODING,
];

async function godotBinary() {
  const name = process.env.VMAKER_GODOT_BIN?.trim() || 'godot';
  const dirs = name.includes('/') ? ['.'] : (process.env.PATH ?? '').split(delimiter);
  for (const dir of dirs) {
    const file = resolve(dir, name);
    try {
      await access(file, constants.X_OK);
      const path = await realpath(file);
      const stat = await lstat(path);
      if (stat.isFile()) return { path, size: stat.size, mtime: stat.mtimeMs };
    } catch (err) {
      if (!['ENOENT', 'EACCES', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
    }
  }
  throw new Error('找不到可执行的 Godot，请检查 VMAKER_GODOT_BIN');
}

export async function checkGodot(scene: 'ferry' | 'beach' = 'ferry') {
  const godot = await godotBinary();
  const files = (await readdir(projectRoot, { recursive: true }))
    .filter(file => !file.startsWith('.') && !file.includes('/.') && /\.(?:godot|gd|tscn|tres|gdshader|gdshaderinc|glb)$/.test(file))
    .filter(file => scene === 'beach' || !file.startsWith('beach/'))
    .sort();
  if (!files.includes('project.godot') || !files.includes('cast.gd') || !files.some(file => file.startsWith('cast/') && file.endsWith('.glb'))) {
    throw new Error('Godot 工程或 Blender 角色资产不完整');
  }
  return { godot, files };
}

// 只运行随应用发布的工程。缓存键基于本次实际加载的脚本、着色器和 Blender 资产。
async function copyProject(target: string, files: string[], signal: AbortSignal) {
  const hash = createHash('sha256');
  for (const file of files) {
    signal.throwIfAborted();
    const src = join(projectRoot, file);
    if (!(await lstat(src)).isFile()) throw new Error('Godot 工程包含无效文件');
    const bytes = await readFile(src, { signal });
    hash.update(JSON.stringify([file, bytes.length])).update(bytes);
    const dest = join(target, file);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, bytes, { flag: 'wx', signal });
  }
  return hash.digest('hex');
}

/** 实时与整镜渲染使用相同的受信任工程和显示参数。 */
export async function prepareBeach(work: string, signal: AbortSignal, mode: 'live' | 'stage') {
  const { godot, files } = await checkGodot('beach');
  const project = resolve(work, 'project');
  const scene = `beach/${mode}.tscn`;
  if (!files.includes(scene)) throw new Error('落日海滩工程不完整');
  await copyProject(project, files, signal);
  return [
    '-a', '-s', '-screen 0 1280x720x24 -nolisten tcp', godot.path,
    '--display-driver', 'x11', '--rendering-driver', 'vulkan', '--audio-driver', 'Dummy',
    '--resolution', '1280x720', '--disable-vsync', '--fixed-fps', '30',
    '--path', project, 'res://' + scene,
  ];
}

/** 只运行随应用分发的海滩工程。媒体库仅提供已校验的参数和包装图层。 */
export async function renderBeach(work: string, signal: AbortSignal, env: NodeJS.ProcessEnv) {
  const args = [...await prepareBeach(work, signal, 'stage'), '--', resolve(work, 'config.json')];
  await run(work, [{
    command: 'xvfb-run', args, env, label: '落日海滩源场景渲染', fatalOutput: /^(?:SCRIPT |SHADER )?ERROR:/m,
  }], signal, 600_000);
}

async function checkImages(dir: string, count: number, signal: AbortSignal) {
  const images = (await readdir(dir)).sort();
  if (images.length !== count) throw new Error(`Godot 应输出 ${count} 帧，实际收到 ${images.length} 帧`);
  for (const [index, file] of images.entries()) {
    signal.throwIfAborted();
    const frame = join(dir, file);
    const stat = await lstat(frame);
    if (file !== String(index).padStart(6, '0') + '.jpg' || !stat.isFile() || stat.size < 4) {
      throw new Error(`Godot 的第 ${index + 1} 帧缺失或无效`);
    }
  }
}

async function checkClip(file: string, count: number, size: string, signal: AbortSignal) {
  const probe = await runProcess('ffprobe', [
    '-v', 'error', '-count_frames', '-show_entries', 'stream=codec_name,pix_fmt,width,height,r_frame_rate,nb_read_frames',
    '-of', 'json', '-protocol_whitelist', 'file', '-f', 'mov', file,
  ], { signal, label: 'Godot 视频检查', timeoutMs: 120_000 });
  if (probe.exitCode !== 0 || probe.overflow || probe.stderr) throw new Error('Godot 视频解码失败');
  const { streams } = JSON.parse(probe.stdout.toString('utf8'));
  const video = streams?.[0];
  if (!video || streams.length !== 1 || video.codec_name !== 'h264' || video.pix_fmt !== 'yuv420p'
    || `${video.width}x${video.height}` !== size || video.r_frame_rate !== '30/1' || Number(video.nb_read_frames) !== count) {
    throw new Error(`Godot 视频格式或帧数有误，应为 ${size}、30 fps、${count} 帧`);
  }
}

export async function prepareGodot(
  work: string, workbench: boolean, signal: AbortSignal, look?: LibraryLook, cache?: string,
) {
  const { godot, files } = await checkGodot();
  const project = join(work, 'project');
  const motion = join(work, 'motion.txt');
  const images = join(work, 'images');
  const size = workbench ? '1280x720' : '1920x1080';
  const args = [
    '-a', '-s', '-screen 0 1920x1080x24 -nolisten tcp', godot.path,
    '--display-driver', 'x11', '--rendering-driver', 'vulkan', '--audio-driver', 'Dummy',
    '--resolution', size, '--disable-vsync', '--fixed-fps', '30',
  ];
  // 同一工作台复用显卡及 Godot 着色器缓存。脚本、轨迹和画面仍在每次请求的独立目录。
  if (cache) {
    await mkdir(cache, { recursive: true, mode: 0o700 });
    if (!(await lstat(cache)).isDirectory()) throw new Error('三维缓存目录无效');
  }
  const env = {
    ...process.env, TMPDIR: work, XDG_DATA_HOME: cache ?? join(work, 'data'),
    XDG_CONFIG_HOME: join(work, 'config'), XDG_CACHE_HOME: cache ?? join(work, 'cache'),
  };
  const assets = await copyProject(project, files, signal);
  const settings = JSON.stringify(look);
  if (settings) await writeFile(join(project, 'look.json'), settings, { flag: 'wx', signal });

  async function draw(count: number) {
    await mkdir(images);
    await run(work, [{
      command: 'xvfb-run', args: [...args, '--path', project, '--', motion, images], env, label: 'Godot 三维绘制',
      // 脚本编译失败时主场景不会进入 _ready，也就无法主动退出。
      fatalOutput: /^(?:SCRIPT |SHADER )?ERROR:/m,
    }], signal, 600_000);
    await checkImages(images, count, signal);
  }

  async function encode(output: string, count: number, sceneKey?: string) {
    // 镜外对象的改动也要保有独立的媒体编号，不能覆盖原场景。
    const metadata = sceneKey ? ['-metadata', 'comment=' + sceneKey] : [];
    await run(work, [{ command: 'ffmpeg', args: [...encoding, ...metadata, output], label: 'FFmpeg 编码' }], signal, 600_000);
    await checkClip(output, count, size, signal);
    await rm(images, { recursive: true });
  }

  async function prepareEdit(source: string, edits: ObjectChange[], previewFrame?: number) {
    await writeFile(motion, source, { flag: 'wx', signal });
    await writeFile(join(project, 'edit.json'), JSON.stringify({ edits, previewFrame }), { flag: 'wx', signal });
  }

  return {
    key: JSON.stringify([godot, assets, args, encoding]) + (settings ?? ''),
    async render(binary: string, data: string, output: string, count: number, sceneKey?: string) {
      await run(work, [{ command: binary, args: ['--motion', data, motion], label: '求解三维运动' }], signal, 120_000);
      await draw(count);
      await encode(output, count, sceneKey);
      return motion;
    },
    async preview(source: string, edits: ObjectChange[], frame: number) {
      await prepareEdit(source, edits, frame);
      await draw(1);
      const raw = await readFile(join(project, 'objects.json'), { encoding: 'utf8', signal });
      const objects = SceneItemsSchema.parse(JSON.parse(raw).objects);
      const jpeg = await readFile(join(images, '000000.jpg'), { signal });
      return { objects, edits, image: 'data:image/jpeg;base64,' + jpeg.toString('base64') };
    },
    async edit(source: string, edits: ObjectChange[], output: string, count: number, originId: string) {
      await prepareEdit(source, edits);
      await draw(count);
      const key = createHash('sha256').update(source).update(JSON.stringify([look, edits, originId])).digest('hex');
      await encode(output, count, key);
    },
  };
}
