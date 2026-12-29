import { constants } from 'node:fs';
import { access, lstat, mkdir, open, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { ModelLibrarySchema, type AnimationAsset, type ImageAsset } from '@vmaker/shared';
import {
  DIRECTOR_FPS, DIRECTOR_HEIGHT, DIRECTOR_MAX_SECONDS, DIRECTOR_WIDTH, DirectorClipRequestSchema, DirectorClipSchema,
  DirectorFactsSchema, DirectorShotSchema, DirectorStillRequestSchema, DirectorStillSchema,
  DirectorSuggestRequestSchema, DirectorSuggestSchema, directorFrames, directorLights,
  directorMoves, directorPrompt, directorSummary, type DirectorFacts, type DirectorShot, type DirectorSuggest,
} from '@vmaker/shared/director';
import { filmChat, getClipTarget } from './ai-provider.js';
import { run } from './animation/process.js';
import {
  CLIP_ENCODING, MAX_CLIP_BYTES, MAX_IMAGE_BYTES, clipChecksum, commitTempFile, isAbortError, makeAbortError,
  runProcess, saveMediaBytes, sniffImage, transcodeJpegCover, withMediaWorkspace,
} from './media-files.js';
import { readBounded, readModel } from './model-files.js';

/**
 * 三维导演：浏览器只提交白名单镜头参数，服务端在一次性目录里用随应用发布的 Godot 工程离线渲染，
 * 结果按本地素材的方式入库。模型只来自 readModel 校验过的原 GLB，不接收路径或代码。
 */

const projectSource = fileURLToPath(new URL('../../../engines/godot/director/', import.meta.url));
/** 只复制这三个文件，工程目录里的其他内容不会进入渲染。 */
const PROJECT_FILES = ['project.godot', 'main.tscn', 'main.gd'];
const MAX_BODY = 64 * 1024;
const MAX_OUTPUT = 64 * 1024;
const MAX_LIBRARY_BYTES = 8 * 1024 * 1024;
const STILL_TIMEOUT_MS = 180_000;
const CLIP_TIMEOUT_MS = 600_000;
const ENCODE_TIMEOUT_MS = 300_000;

type DirectorStill = z.infer<typeof DirectorStillSchema>;
type DirectorClip = z.infer<typeof DirectorClipSchema>;
export type DirectorKind = 'still' | 'clip' | 'suggest';
export type DirectorOptions = {
  /** 只运行随应用发布的导演工程；测试可指向临时目录。 */
  project?: string;
  timeoutMs?: number;
  /** 镜头建议使用的对话通道，默认请求已配置的模型。 */
  chat?: typeof filmChat;
};

export class DirectorError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'DirectorError';
  }
}

const VideoStream = z.object({
  streams: z.array(z.object({
    codec_name: z.string(), pix_fmt: z.string(), width: z.number(), height: z.number(),
    r_frame_rate: z.string(), nb_frames: z.union([z.number(), z.string()]),
  })).length(1),
});

/** 同一时间只放行 limit 个任务，超出的请求立即拒绝，不排队占用连接。 */
function gate(limit: number, busy: string) {
  let active = 0;
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= limit) throw new DirectorError(429, busy);
    active++;
    try {
      return await task();
    } finally {
      active--;
    }
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function issueMessage(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return '镜头参数无效';
  if (issue.code === 'unrecognized_keys') return `包含不支持的参数：${issue.keys.join('、')}`;
  const message = /[\u4e00-\u9fff]/.test(issue.message) ? issue.message : '参数格式无效';
  const where = issue.path.join('.');
  return where ? `${where}：${message}` : message;
}

/** 引擎输出和模型服务的错误只保留可读说明，凭据与路径不带回浏览器。 */
function redact(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/\b(?:sk|ak|pk)-[A-Za-z0-9_-]{8,}/g, '***')
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '***')
    .replace(/((?:api[_-]?key|token|secret|authorization|password|credential)\s*[:=]\s*)[^\s,;'"&]+/gi, '$1***');
}

function brief(text: string, limit: number): string {
  return Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, limit).join('');
}

function publicMessage(err: unknown, fallback: string): string {
  const message = err instanceof Error ? err.message : '';
  if (!/[\u4e00-\u9fff]/.test(message)) return fallback;
  return brief(redact(message), 200) || fallback;
}

async function godotBinary(): Promise<string> {
  const name = process.env.VMAKER_GODOT_BIN?.trim() || 'godot';
  for (const dir of name.includes('/') ? ['.'] : (process.env.PATH ?? '').split(delimiter)) {
    try {
      const file = resolve(dir, name);
      await access(file, constants.X_OK);
      const real = await realpath(file);
      if ((await lstat(real)).isFile()) return real;
    } catch {
      // 此目录没有可执行的 Godot，继续找下一个
    }
  }
  throw new DirectorError(503, '找不到可执行的 Godot，请检查 VMAKER_GODOT_BIN');
}

/**
 * xvfb 和 Godot 只继承白名单里的变量，本机的密钥、代理和服务配置都不进入渲染进程。
 * 显卡与显示相关的只放行驱动选择的常用项；XDG_、NODE_ 与测试夹具的 FAKE_ 按前缀放行。
 */
const RENDER_ENV: readonly string[] = [
  'HOME', 'PATH', 'LANG', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'DRI_PRIME', 'EGL_PLATFORM', 'GBM_BACKEND',
  'GALLIUM_DRIVER', 'LIBGL_ALWAYS_SOFTWARE', 'LIBGL_DRIVERS_PATH', 'MESA_LOADER_DRIVER_OVERRIDE',
  'MESA_GL_VERSION_OVERRIDE', 'VK_ICD_FILENAMES', 'VK_DRIVER_FILES', 'VK_INSTANCE_LAYERS', 'VK_LAYER_PATH',
  '__GLX_VENDOR_LIBRARY_NAME', '__NV_PRIME_RENDER_OFFLOAD', '__VK_LAYER_NV_optimus',
];
const RENDER_ENV_PREFIX = ['XDG_', 'NODE_', 'FAKE_'];

/** 显示授权文件和 Godot 缓存都落在本次的工作目录，并发渲染互不干扰，结束后一并删除。 */
function renderEnv(work: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && (RENDER_ENV.includes(key) || RENDER_ENV_PREFIX.some(prefix => key.startsWith(prefix)))) {
      env[key] = value;
    }
  }
  return {
    ...env, TMPDIR: work, XDG_DATA_HOME: join(work, 'data'),
    XDG_CONFIG_HOME: join(work, 'config'), XDG_CACHE_HOME: join(work, 'cache'),
  };
}

async function copyProject(target: string, source: string, signal: AbortSignal): Promise<void> {
  try {
    await mkdir(target);
    for (const file of PROJECT_FILES) {
      if (!(await lstat(join(source, file))).isFile()) throw new Error('missing');
      await writeFile(join(target, file), await readFile(join(source, file), { signal }), { flag: 'wx', mode: 0o600 });
    }
  } catch (err) {
    if (signal.aborted) throw makeAbortError('操作已取消');
    throw new DirectorError(503, '三维导演渲染工程不完整，请重新安装应用');
  }
}

/** Godot 的 error.txt 只取第一行说明并去掉路径。 */
async function engineFailure(work: string): Promise<string> {
  const text = await readBounded(join(work, 'error.txt'), 4096).then(data => data.toString('utf8'), () => '');
  const line = text.split(/\r?\n/)
    .map(s => brief(redact(s).replace(/(?:[a-zA-Z]:)?[\\/][^\s'"]*/g, '…'), 200))
    .find(Boolean);
  return line || '三维导演渲染失败，请检查模型文件与本机渲染环境';
}

async function readFacts(work: string, shot: DirectorShot): Promise<DirectorFacts> {
  const raw = await readBounded(join(work, 'facts.json'), MAX_OUTPUT).then(data => data.toString('utf8'), () => '');
  const facts = DirectorFactsSchema.safeParse(parseJson(raw)).data;
  if (!facts) throw new DirectorError(502, '三维导演没有返回有效的模型信息');
  if (shot.action !== undefined && !facts.animations.some(item => item.name === shot.action)) {
    throw new DirectorError(422, `所选动作「${shot.action}」不在该模型的动画清单中`);
  }
  return facts;
}

/** 素材说明里写模型在素材库中的名称；模型已移出素材库或清单损坏时退回编号前缀。 */
async function modelName(root: string, src: string): Promise<string> {
  try {
    const raw = await readBounded(join(root, 'models.json'), MAX_LIBRARY_BYTES);
    const library = ModelLibrarySchema.safeParse(parseJson(raw.toString('utf8'))).data;
    return library?.assets.find(asset => asset.spec.base?.src === src)?.name ?? src.slice(0, 12);
  } catch {
    return src.slice(0, 12);
  }
}

async function videoStream(file: string, signal: AbortSignal) {
  const probe = await runProcess('ffprobe', [
    '-v', 'error', '-show_entries', 'stream=codec_name,pix_fmt,width,height,r_frame_rate,nb_frames',
    '-of', 'json', '-protocol_whitelist', 'file', '-f', 'mov', file,
  ], { signal, maxStdout: MAX_OUTPUT, timeoutMs: 120_000, label: '三维导演视频检查' });
  if (probe.timedOut || probe.exitCode !== 0) throw new DirectorError(502, '三维导演视频无法读取，未保存');
  return VideoStream.safeParse(parseJson(probe.stdout.toString('utf8'))).data?.streams[0];
}

const guidance = `你是三维导演的摄影指导。按 prompt 理解用户想要的镜头，只调用一次 set_director_shot 提交机位参数，不输出解释、脚本、文件、路径或代码。
move 是运镜：fixed 固定、push 推近、orbit 环绕。light 是灯光：studio 棚拍、warm 暖色、stage 舞台。
seconds 是 1 到 10 秒的时长，取 0.5 秒的整数倍。angle 是方位角（-180 到 180 度），tilt 是俯仰角（-10 到 60 度）。
用户没有提到的设置沿用默认：推近、棚拍、3 秒、方位 25 度、俯仰 12 度。描述含糊时靠近默认值，不要夸大角度和时长。
animations 列出模型已有的动作。只有用户明确要求播放某个动作时才把其中一个名称填入 action，没有合适的就不填 action。
note 用一句不超过 80 字的中文说明取值理由。`;

function shotTool(actions: string[]) {
  return {
    name: 'set_director_shot', description: '按用户的镜头描述设置三维导演的机位。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['move', 'light', 'seconds', 'note'],
      properties: {
        move: { type: 'string', enum: [...directorMoves] },
        light: { type: 'string', enum: [...directorLights] },
        seconds: { type: 'number', minimum: 1, maximum: DIRECTOR_MAX_SECONDS, multipleOf: 0.5 },
        angle: { type: 'number', minimum: -180, maximum: 180 },
        tilt: { type: 'number', minimum: -10, maximum: 60 },
        note: { type: 'string', description: '给用户的中文说明。' },
        ...(actions.length ? { action: { type: 'string', enum: actions, description: '用户明确要求播放的动作。' } } : {}),
      },
    },
  };
}

type Store<T> = (media: string, work: string, facts: DirectorFacts) => Promise<T>;

export function createDirector(options: DirectorOptions = {}) {
  const project = resolve(options.project ?? projectSource);
  const chat = options.chat ?? filmChat;
  const renders = gate(2, '已有镜头正在渲染，请稍后再试');
  const suggestions = gate(4, '镜头建议正在生成，请稍后再试');

  async function render<T>(
    root: string, src: string, shot: DirectorShot, mode: 'still' | 'clip', at: number, signal: AbortSignal, store: Store<T>,
  ): Promise<T> {
    return renders(() => withMediaWorkspace(root, async (media, work) => {
      const model = await readModel(root, src)
        .catch(() => { throw new DirectorError(404, '原模型不存在或已损坏，请重新导入 GLB 文件。'); });
      const godot = await godotBinary();
      const copied = join(work, 'project');
      await copyProject(copied, project, signal);
      await writeFile(join(work, 'model.glb'), model, { flag: 'wx', mode: 0o600, signal });
      await writeFile(join(work, 'input.json'), JSON.stringify({ shot, mode, at }), { flag: 'wx', signal });
      if (mode === 'clip') await mkdir(join(work, 'frames'));
      try {
        await run(work, [{
          command: 'xvfb-run',
          args: [
            '-a', '-s', '-screen 0 1280x720x24 -nolisten tcp', godot, '--audio-driver', 'Dummy',
            '--resolution', `${DIRECTOR_WIDTH}x${DIRECTOR_HEIGHT}`, '--disable-vsync', '--fixed-fps', String(DIRECTOR_FPS),
            '--path', copied, '--', resolve(work),
          ],
          env: renderEnv(work), label: '三维导演渲染',
          // 脚本编译失败时主场景不会运行，也就不会写 error.txt 退出，见到首条脚本错误就停止。
          fatalOutput: /^SCRIPT ERROR:/m,
        }], signal, options.timeoutMs ?? (mode === 'still' ? STILL_TIMEOUT_MS : CLIP_TIMEOUT_MS));
      } catch (err) {
        if (signal.aborted) throw makeAbortError('操作已取消');
        if (err instanceof Error && err.message === '三维渲染超时') {
          throw new DirectorError(504, '三维导演渲染超时，请缩短时长或稍后重试');
        }
        if (err instanceof Error && err.message.includes('启动失败')) {
          throw new DirectorError(503, '无法启动 Godot，请检查 VMAKER_GODOT_BIN 与 xvfb-run');
        }
        console.error('三维导演渲染失败：', err instanceof Error ? String(err.cause ?? err.message).slice(-2000) : '未知错误');
        throw new DirectorError(422, await engineFailure(work));
      }
      return store(media, work, await readFacts(work, shot));
    }));
  }

  async function storeStill(root: string, work: string, shot: DirectorShot, model: string, signal: AbortSignal): Promise<ImageAsset> {
    const png = await readBounded(join(work, 'still.png'), MAX_IMAGE_BYTES).catch(() => null);
    if (!png || sniffImage(png) !== 'png') throw new DirectorError(502, '三维导演没有输出有效的图片');
    const { id } = await saveMediaBytes(root, 'jpg', await transcodeJpegCover(png, signal), signal);
    return { id, model: 'local', prompt: directorPrompt(model, shot) };
  }

  async function storeClip(
    media: string, work: string, shot: DirectorShot, model: string, signal: AbortSignal,
  ): Promise<AnimationAsset> {
    const count = directorFrames(shot);
    const frames = join(work, 'frames');
    const names = (await readdir(frames).catch(() => [] as string[])).sort();
    if (names.length !== count) throw new DirectorError(502, `三维导演应输出 ${count} 帧，实际收到 ${names.length} 帧`);
    for (const [index, name] of names.entries()) {
      signal.throwIfAborted();
      const jpeg = await open(join(frames, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        .then(async handle => {
          try {
            const info = await handle.stat();
            const head = Buffer.alloc(3);
            await handle.read(head, 0, 3, 0);
            return info.isFile() && info.size > 3 && info.size <= MAX_IMAGE_BYTES && sniffImage(head) === 'jpeg';
          } finally {
            await handle.close();
          }
        })
        .catch(() => false);
      if (name !== String(index).padStart(6, '0') + '.jpg' || !jpeg) {
        throw new DirectorError(502, `三维导演的第 ${index + 1} 帧缺失或无效`);
      }
    }
    const output = join(work, 'result.mp4');
    const encoded = await runProcess('ffmpeg', [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-xerror', '-err_detect', 'explode',
      '-max_alloc', String(128 * 1024 * 1024),
      '-f', 'image2', '-framerate', String(DIRECTOR_FPS), '-start_number', '0', '-c:v', 'mjpeg', '-threads', '2',
      '-i', join(frames, '%06d.jpg'),
      '-map', '0:V:0', '-an', '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1', '-frames:v', String(count),
      '-filter_threads', '2',
      '-vf', 'scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,scale=iw:ih:in_range=pc:out_range=tv:out_color_matrix=bt709,format=yuv420p',
      '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
      ...CLIP_ENCODING, '-fs', String(MAX_CLIP_BYTES), output,
    ], { cwd: work, signal, timeoutMs: ENCODE_TIMEOUT_MS, label: '三维导演视频编码' });
    if (encoded.timedOut) throw new DirectorError(504, '三维导演视频编码超时，请缩短时长后重试');
    if (encoded.exitCode !== 0 || encoded.overflow) throw new DirectorError(500, '三维导演视频编码失败，请检查本机 FFmpeg');
    const id = await clipChecksum(output);
    const video = await videoStream(output, signal);
    if (!id || video?.codec_name !== 'h264' || video.pix_fmt !== 'yuv420p' || video.width !== DIRECTOR_WIDTH
      || video.height !== DIRECTOR_HEIGHT || video.r_frame_rate !== `${DIRECTOR_FPS}/1` || Number(video.nb_frames) !== count) {
      throw new DirectorError(502, '三维导演视频的尺寸、帧率或帧数有误，未保存');
    }
    await commitTempFile(output, media, id + '.mp4', signal);
    return { id, model: 'local', frames: count, prompt: directorPrompt(model, shot) };
  }

  async function still(root: string, input: unknown, signal: AbortSignal): Promise<DirectorStill> {
    const parsed = DirectorStillRequestSchema.safeParse(input);
    if (!parsed.success) throw new DirectorError(400, issueMessage(parsed.error));
    const { src, shot, at } = parsed.data;
    return DirectorStillSchema.parse(await render(root, src, shot, 'still', at, signal, async (media, work, facts) => ({
      image: await storeStill(root, work, shot, await modelName(root, src), signal), shot, facts,
    })));
  }

  async function clip(root: string, input: unknown, signal: AbortSignal): Promise<DirectorClip> {
    const parsed = DirectorClipRequestSchema.safeParse(input);
    if (!parsed.success) throw new DirectorError(400, issueMessage(parsed.error));
    const { src, shot } = parsed.data;
    return DirectorClipSchema.parse(await render(root, src, shot, 'clip', 0, signal, async (media, work, facts) => ({
      animation: await storeClip(media, work, shot, await modelName(root, src), signal), shot, facts,
    })));
  }

  async function suggest(root: string, input: unknown, signal: AbortSignal): Promise<DirectorSuggest> {
    const parsed = DirectorSuggestRequestSchema.safeParse(input);
    if (!parsed.success) throw new DirectorError(400, issueMessage(parsed.error));
    const { projectId, prompt, animations } = parsed.data;
    return suggestions(async () => {
      const actions = [...new Set(animations)];
      const invalid = () => new DirectorError(502, '模型没有给出有效的镜头建议，请换个描述再试');
      let raw: string;
      try {
        const target = await getClipTarget(root, 'code', { projectId });
        raw = await chat(target, signal, () => {}, guidance, { prompt, animations: actions }, shotTool(actions));
      } catch (err) {
        if (signal.aborted) throw makeAbortError('操作已取消');
        throw new DirectorError(502, publicMessage(err, '镜头建议生成失败，请检查本机模型配置后重试'));
      }
      const value = parseJson(raw);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
      const { note, ...shot } = value as Record<string, unknown>;
      const suggested = DirectorShotSchema.safeParse(shot).data;
      if (!suggested || typeof note !== 'string') throw invalid();
      // 模型只能从浏览器报告的动作清单里选，清单之外的动作一律不采纳。
      if (suggested.action !== undefined && !actions.includes(suggested.action)) throw invalid();
      return DirectorSuggestSchema.parse({ shot: suggested, note: brief(note, 300) || directorSummary(suggested) });
    });
  }

  const requests = { still, clip, suggest };

  async function serve(
    req: IncomingMessage, res: ServerResponse, root: string, kind: DirectorKind, allowed: boolean,
  ): Promise<void> {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      const site = req.headers['sec-fetch-site'];
      if (!allowed || req.headers.origin !== new URL('http://' + req.headers.host).origin || (site && site !== 'same-origin')) {
        throw new DirectorError(403, '仅允许从当前工作台使用三维导演');
      }
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        throw new DirectorError(405, '请使用 POST 提交镜头');
      }
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) throw new DirectorError(415, '请提交 JSON 数据');
      if (Number(req.headers['content-length']) > MAX_BODY) throw new DirectorError(413, '请求内容过大');
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > MAX_BODY) throw new DirectorError(413, '请求内容过大');
        chunks.push(chunk);
      }
      const input: unknown = parseJson(Buffer.concat(chunks).toString('utf8'));
      if (input === undefined) throw new DirectorError(400, '请求不是有效的 JSON');
      res.end(JSON.stringify(await requests[kind](root, input, controller.signal)));
    } catch (err) {
      // 浏览器断开后不再回写，渲染由同一信号停止。
      if (res.destroyed || controller.signal.aborted || isAbortError(err)) return;
      if (!req.complete) {
        res.setHeader('Connection', 'close');
        req.resume();
      }
      if (!(err instanceof DirectorError)) {
        console.error('三维导演请求失败', err instanceof Error ? err.message : '未知错误');
      }
      res.statusCode = err instanceof DirectorError ? err.status : 500;
      res.end(JSON.stringify({
        error: err instanceof DirectorError ? err.message : publicMessage(err, '三维导演处理失败，请检查本机渲染环境'),
      }));
    }
  }

  return { still, clip, suggest, serve };
}
