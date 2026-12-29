import { lstat, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  ModelAssetSchema, ModelRerenderResultSchema, ModelRerenderSourceSchema,
  type LiveAnimation, type ModelAsset, type ModelRerenderResult,
} from '@vmaker/shared';
import type { LiveJob } from './animation/live.js';
import { renderBeach } from './animation/godot.js';
import { run } from './animation/process.js';
import {
  MAX_CLIP_BYTES, clipChecksum, commitTempFile, sha256Hex, withMediaWorkspace,
} from './media-files.js';
import { atomicSave } from './film.js';
import { modelNodes, readBounded } from './model-files.js';
import { StoreError } from './store.js';
import { renderThreeStageClip, type ThreeStageRecipe } from './three-stage.js';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const key = z.number().int().min(1).max(255);
const selection = z.array(key).min(1).max(255).refine(ids => new Set(ids).size === ids.length);
const request = z.object({ source: hash, asset: ModelAssetSchema, omit: selection.optional() }).strict();
const name = z.string().min(1).max(128);
const part = z.object({ id: key, label: name, parent: z.number().int().min(0).max(255).optional() }).strict();
const sourceFields = z.object({
  overlay: hash, first: z.number().int().min(1).max(1000000), root: name,
  groups: z.record(name, key), special: z.record(name, key), omit: selection.optional(),
}).strict();
const beach = sourceFields.extend({
  engine: z.literal('beach'), root: z.literal('落日海滩'),
  groups: z.record(name, key).refine(groups => !Object.keys(groups).length),
});
const register = z.object({
  width: z.literal(320), height: z.literal(180), columns: z.literal(10),
  frames: z.number().int().min(1).max(1800),
  parts: z.array(part).max(255).refine(a => new Set(a.map(p => p.id)).size === a.length),
  asset: ModelAssetSchema,
  source: z.union([sourceFields.extend({ scene: hash }), beach]),
}).strict().refine(({ source, frames }) => 'scene' in source || source.first + frames - 1 <= 900);
type Registration = z.infer<typeof register>;
const script = fileURLToPath(new URL('../../../engines/blender/replace.py', import.meta.url));
const FRAME_POLL_MS = 250;
const frameFile = /^\d{4,}\.png$/;

export type ReplaceStage = 'preparing' | 'rendering' | 'compositing' | 'verifying';
export interface ReplaceProgress {
  phase: ReplaceStage;
  pass?: 'image' | 'mask';
  done?: number;
  total?: number;
}
type ProgressSink = (progress: ReplaceProgress) => void;

async function collectFrames(dir: string, first: number, frames: number, seen: Set<number>) {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !frameFile.test(entry.name)) continue;
      const text = entry.name.slice(0, -4);
      const frame = Number(text);
      if (frame < first || frame >= first + frames || text !== String(frame).padStart(4, '0')) continue;
      seen.add(frame);
    }
  } catch {
    // 目录尚未创建或暂时不可读时保持已确认的帧数。
  }
}

/** 轮询任务独立目录里两种引擎都会写出的 image 与 mask 帧，按真实新产出报告两类合计进度。 */
export function watchReplaceFrames(work: string, first: number, frames: number, signal: AbortSignal, emit?: ProgressSink) {
  if (!emit) return () => {};
  const total = frames * 2;
  const seen = { image: new Set<number>(), mask: new Set<number>() };
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastDone = 0;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = undefined;
    signal.removeEventListener('abort', stop);
  };
  const schedule = () => {
    if (stopped || signal.aborted) return;
    timer = setTimeout(() => { void tick(); }, FRAME_POLL_MS);
  };
  const tick = async () => {
    timer = undefined;
    if (stopped || signal.aborted) return;
    await Promise.all([
      collectFrames(join(work, 'image'), first, frames, seen.image),
      collectFrames(join(work, 'mask'), first, frames, seen.mask),
    ]);
    if (stopped || signal.aborted) return;
    const done = Math.min(seen.image.size + seen.mask.size, total);
    if (done > lastDone) {
      lastDone = done;
      emit({ phase: 'rendering', pass: seen.image.size < frames ? 'image' : 'mask', done, total });
    }
    schedule();
  };
  emit({ phase: 'rendering', pass: 'image', done: 0, total });
  signal.addEventListener('abort', stop, { once: true });
  schedule();
  return stop;
}

async function checked(root: string, directory: string, id: string, ext: string) {
  const folder = join(root, directory);
  if (!(await lstat(folder)).isDirectory()) throw new Error();
  const file = await readBounded(join(folder, id + ext), MAX_CLIP_BYTES);
  if (sha256Hex(file) !== id) throw new Error();
  return file;
}

async function registration(root: string, id: string) {
  try {
    const dir = join(root, 'model-picks');
    if (!hash.safeParse(id).success || !(await lstat(dir)).isDirectory()) throw new Error();
    const meta = await readBounded(join(dir, id + '.json'), 64 * 1024);
    return register.parse(JSON.parse(meta.toString('utf8')));
  } catch {
    throw new StoreError('SOURCE_UNAVAILABLE', '未找到有效的本机源场景。');
  }
}

async function loadSource(root: string, work: string, id: string) {
  try {
    const data = await registration(root, id);
    await checked(root, 'media', id, '.mp4');
    if ('scene' in data.source) {
      await writeFile(join(work, 'scene.blend'), await checked(root, 'model-sources', data.source.scene, '.blend'));
    }
    await writeFile(join(work, 'overlay.mov'), await checked(root, 'model-sources', data.source.overlay, '.mov'));
    return data;
  } catch {
    throw new StoreError('SOURCE_UNAVAILABLE', '未找到完整的本机源场景或摄影片段，请检查建模工程及原始文件。');
  }
}

/** 原始部件的编号跨版本固定。新增几何按当前物体清单重新编号，不能继承旧编号的删除状态。 */
export function selectParts(meta: Registration, asset: ModelAsset, omit: number[] = []) {
  const fixed = new Set([...Object.values(meta.source.groups), ...Object.values(meta.source.special)]);
  const partStart = 1 + Math.max(0, ...fixed);
  const removed = new Set(meta.source.omit);
  const selected = new Set(omit);
  if (omit.some(id => !meta.parts.some(p => p.id === id)) || [...removed].some(id => !fixed.has(id))) {
    throw new StoreError('BAD_REQUEST', '所选部件不在当前镜头中。');
  }
  if (omit.length && !isDeepStrictEqual(asset.spec, meta.asset.spec)) {
    throw new StoreError('CONFLICT', '删除前请重新选择当前镜头的模型版本。');
  }
  const include = (id: number) => {
    for (const child of meta.parts) {
      if (child.parent !== id || selected.has(child.id)) continue;
      selected.add(child.id);
      include(child.id);
    }
  };
  for (const id of omit) include(id);
  for (const id of selected) {
    if (fixed.has(id)) removed.add(id);
    else if (!asset.spec.parts[id - partStart]) throw new StoreError('BAD_REQUEST', '所选几何部件已经不存在。');
  }
  const parts = asset.spec.parts.filter((_, i) => !selected.has(partStart + i));
  if (partStart + parts.length > 256) throw new StoreError('BAD_REQUEST', '当前场景的部件数量已达上限。');
  const original = meta.parts.filter(p => fixed.has(p.id) && !removed.has(p.id));
  const added = parts.map((p, i) => ({ id: partStart + i, label: p.name, parent: 0 }));
  const source = { ...meta.source };
  if (removed.size) source.omit = [...removed].sort((a, b) => a - b);
  const next = { ...asset, spec: { ...asset.spec, parts } };
  return { source, asset: next, parts: [...original, ...added], partStart, removeAll: !original.length && !!removed.size };
}

async function config(root: string, meta: Registration, asset: ModelAsset, omit?: number[], mode: 'replace' | 'live' = 'replace') {
  const { base } = asset.spec;
  if (!base || base.src !== meta.asset.spec.base?.src) {
    throw new StoreError('WRONG_MODEL', '请选择与当前镜头同一原模型的版本。');
  }
  // 实时镜头的当前版本来自时间线，旧镜头则由上一次生成的注册表确定。
  const next = selectParts(mode === 'live' ? { ...meta, asset } : meta, asset, omit);
  const nodes = await modelNodes(root, base);
  const names: Record<number, string> = {};
  for (const { node } of base.nodes ?? []) {
    const label = nodes[node].name;
    if (!label || nodes.some((item, i) => i !== node && item.name === label)) {
      throw new StoreError('BAD_REQUEST', '无法唯一识别所选部件。');
    }
    names[node] = label;
  }
  return { ...next, names, frames: meta.frames };
}

/** 实时编辑保留源编号。删除只作用于固定部件，新增部件由当前模型快照决定。 */
export async function liveJob(root: string, id: string, live: LiveAnimation): Promise<LiveJob> {
  const meta = await registration(root, id);
  if (!('engine' in meta.source)) throw new StoreError('BAD_REQUEST', '当前镜头没有实时场景。');
  const fixed = new Set(Object.values(meta.source.special));
  if (live.omit?.some(item => !fixed.has(item))) throw new StoreError('BAD_REQUEST', '所选部件不在当前场景中。');
  const job = await config(root, meta, live.asset, live.omit, 'live');
  if (Object.values(job.names).some(label => !Object.hasOwn(meta.source.special, label))) {
    throw new StoreError('BAD_REQUEST', '所选模型节点不在当前场景中。');
  }
  return {
    source: { ...meta.source, omit: job.source.omit },
    frames: meta.frames, names: job.names, partStart: job.partStart, spec: job.asset.spec,
  };
}

async function render(work: string, signal: AbortSignal, meta: Registration, version: string, onProgress?: ProgressSink) {
  const env = { HOME: work, TMPDIR: work, LANG: 'C.UTF-8', PATH: '/usr/bin:/bin' };
  const { frames, source } = meta;
  const args = ['-nostdin', '-v', 'error', '-xerror', '-filter_threads', '3', '-filter_complex_threads', '3',
    '-threads', '3', '-framerate', '30', '-start_number', String(source.first)];
  const encode = ['-map', '[v]', '-an', '-frames:v', String(frames), '-metadata', 'comment=vmaker:' + version,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-threads', '5', '-crf', '14', '-preset', 'veryfast',
    '-g', '6', '-bf', '0', '-colorspace', 'bt709', '-color_trc', 'bt709', '-color_primaries', 'bt709',
    '-movflags', '+faststart', 'result.mp4'];
  const stopWatch = onProgress ? watchReplaceFrames(work, source.first, frames, signal, onProgress) : () => {};
  try {
    if ('engine' in source) {
      await renderBeach(work, signal, env);
    } else {
      const blend = ['--disable-autoexec', '-b', 'scene.blend', '-t', '5', '--python-exit-code', '1', '-P', script, '--', 'config.json'];
      await run(work, [{ command: 'blender', args: blend, env, label: '源场景渲染' }], signal, 1200000);
    }
  } finally {
    stopWatch();
  }
  signal.throwIfAborted();
  onProgress?.({ phase: 'compositing' });
  const mix = '[0:v][1:v]overlay=format=rgb:alpha=premultiplied:shortest=1,scale=out_color_matrix=bt709,format=yuv420p[v]';
  await run(work, [{
    command: 'ffmpeg', env, label: '源镜头合成', args: [...args, '-i', 'image/%04d.png', '-threads', '2',
      '-f', 'mov', '-protocol_whitelist', 'file', '-enable_drefs', '0', '-use_absolute_path', '0',
      '-i', 'overlay.mov', '-filter_complex', mix, ...encode],
  }], signal, 120000);
  await run(work, [{
    command: 'ffmpeg', env, label: '部件索引', args: [...args, '-i', 'mask/%04d.png', '-vf',
      'format=rgb24,tile=10x' + Math.ceil(frames / 10), '-frames:v', '1', '-threads', '2', '-update', '1', 'ids.png'],
  }], signal, 120000);
  signal.throwIfAborted();
  onProgress?.({ phase: 'verifying' });
  await run(work, [{
    command: 'ffprobe', env, label: '核对镜头', args: ['-v', 'error', '-show_entries',
      'stream=codec_name,width,height,nb_frames,r_frame_rate', '-of', 'json', '-o', 'probe.json', 'result.mp4'],
  }], signal, 30000);
  const probe = JSON.parse((await readBounded(join(work, 'probe.json'), 4096)).toString('utf8'));
  const video = probe.streams?.[0];
  const atlas = await readBounded(join(work, 'ids.png'), 32 * 1024 * 1024);
  if (probe.streams?.length !== 1 || video.codec_name !== 'h264' || video.r_frame_rate !== '30/1' ||
      video.width !== 1280 || video.height !== 720 || Number(video.nb_frames) !== frames ||
      atlas.readUInt32BE(16) !== 3200 || atlas.readUInt32BE(20) !== 180 * Math.ceil(frames / 10)) {
    throw new StoreError('MODEL_FAILED', '镜头时长、尺寸或部件索引与原镜头不符，未替换。');
  }
}

export async function loadThreeRecipe(root: string, id: string): Promise<{
  recipe: ThreeStageRecipe;
  parts: Array<{ id: number; label: string; parent?: number }>;
} | null> {
  if (!hash.safeParse(id).success) return null;
  try {
    const recipeBytes = await readBounded(join(root, 'model-sources', `${id}.three.json`), 256 * 1024);
    const recipe = JSON.parse(recipeBytes.toString('utf8')) as ThreeStageRecipe | null;
    if (!recipe || recipe.engine !== 'threejs' || !Number.isInteger(recipe.frames) || recipe.frames < 1) return null;
    let parts: Array<{ id: number; label: string; parent?: number }> = [];
    try {
      const metaBytes = await readBounded(join(root, 'model-picks', `${id}.json`), 64 * 1024);
      const parsed = JSON.parse(metaBytes.toString('utf8')) as { parts?: Array<{ id: number; label: string; parent?: number }> };
      if (Array.isArray(parsed.parts)) parts = parsed.parts;
    } catch {
      // ignore
    }
    return { recipe, parts };
  } catch {
    return null;
  }
}

/** JSON 序列化数组里的 undefined 会变成 null，缺省角色元数据占位按缺失处理。 */
const isMissingMeta = (value: unknown) => value === undefined || value === null;

function validThreeRecipe(recipe: unknown): recipe is ThreeStageRecipe {
  if (!recipe || typeof recipe !== 'object' || Array.isArray(recipe)) return false;
  const item = recipe as Partial<ThreeStageRecipe>;
  if (item.engine !== 'threejs' || !Number.isInteger(item.frames) || (item.frames as number) < 1 || (item.frames as number) > 1800) return false;
  if (typeof item.prompt !== 'string' || !Array.isArray(item.actorModelSrcs)) return false;
  if (item.actorModelSrcs.some((src) => typeof src !== 'string' || !hash.safeParse(src).success)) return false;
  if (item.sceneModelSrc !== undefined && (typeof item.sceneModelSrc !== 'string' || !hash.safeParse(item.sceneModelSrc).success)) return false;
  if (item.screenVideoId !== undefined && (typeof item.screenVideoId !== 'string' || !hash.safeParse(item.screenVideoId).success)) return false;
  if (item.omitPartIds !== undefined && (!Array.isArray(item.omitPartIds)
    || item.omitPartIds.some((id) => !Number.isInteger(id) || id < 1 || id > 255))) return false;
  if (item.actorNames !== undefined && (!Array.isArray(item.actorNames)
    || item.actorNames.some((name) => typeof name !== 'string'))) return false;
  if (item.actorRoles !== undefined && (!Array.isArray(item.actorRoles)
    || item.actorRoles.some((role) => !isMissingMeta(role) && role !== 'person' && role !== 'prop'))) return false;
  if (item.actorHeights !== undefined && (!Array.isArray(item.actorHeights)
    || item.actorHeights.some((height) => !isMissingMeta(height) && (typeof height !== 'number' || !Number.isFinite(height))))) return false;
  if (item.actorDetails !== undefined && (!Array.isArray(item.actorDetails)
    || item.actorDetails.some((detail) => !isMissingMeta(detail) && detail !== 'low' && detail !== 'medium' && detail !== 'high' && detail !== 'ultra'))) return false;
  return true;
}

type RecipeOverrides = { sceneName?: string; sceneModelSrc?: string; omitPartIds?: number[] };

const normalizedMeta = <T>(values: Array<T | null | undefined> | undefined): Array<T | undefined> | undefined =>
  values?.map((value) => (value === null ? undefined : value));

/** 配方字段完整透传，角色身份/身高/细节与舞台方向不得在重渲时丢失。 */
function recipeClipOptions(recipe: ThreeStageRecipe, overrides: RecipeOverrides = {}) {
  return {
    frames: recipe.frames,
    title: recipe.title,
    caption: recipe.caption,
    prompt: recipe.prompt,
    sceneName: overrides.sceneName ?? recipe.sceneName,
    camera: recipe.camera,
    sceneModelSrc: overrides.sceneModelSrc ?? recipe.sceneModelSrc,
    actorModelSrcs: recipe.actorModelSrcs,
    actorNames: recipe.actorNames,
    actorRoles: normalizedMeta(recipe.actorRoles),
    actorHeights: normalizedMeta(recipe.actorHeights),
    actorDetails: normalizedMeta(recipe.actorDetails),
    screenVideoId: recipe.screenVideoId,
    direction: recipe.direction,
    quality: recipe.quality,
    omitPartIds: overrides.omitPartIds ?? recipe.omitPartIds,
    useAiDirector: false as const,
  };
}

async function renderRecipeClip(
  root: string, recipe: ThreeStageRecipe, signal: AbortSignal,
  onProgress: ProgressSink | undefined, overrides: RecipeOverrides = {},
) {
  return renderThreeStageClip({
    root,
    ...recipeClipOptions(recipe, overrides),
    onFrame: (done, total) => onProgress?.({ phase: 'rendering', pass: 'image', done, total }),
    signal,
  });
}

const busy = new Set<string>();
export async function replaceModel(root: string, params: Record<string, unknown>, signal: AbortSignal, onProgress?: ProgressSink) {
  const input = request.safeParse(params);
  if (!input.success) throw new StoreError('BAD_REQUEST', '请选择原镜头和有效的模型版本。');
  signal.throwIfAborted();
  const { source, asset, omit } = input.data;
  if (busy.has(root)) throw new StoreError('BUSY', '已有镜头正在重渲染，请等候完成。');
  busy.add(root);
  try {
    onProgress?.({ phase: 'preparing' });
    const three = await loadThreeRecipe(root, source);
    if (three) {
      const { recipe, parts } = three;
      const omitSet = new Set<number>(recipe.omitPartIds ?? []);
      if (omit?.length) {
        for (const id of omit) omitSet.add(id);
        let grew = true;
        while (grew) {
          grew = false;
          for (const item of parts) {
            if (item.parent !== undefined && omitSet.has(item.parent) && !omitSet.has(item.id)) {
              omitSet.add(item.id);
              grew = true;
            }
          }
        }
      }
      const nextSceneModelSrc = !omit?.length && asset.spec.base?.src ? asset.spec.base.src : recipe.sceneModelSrc;
      onProgress?.({ phase: 'rendering', pass: 'image', done: 0, total: recipe.frames });
      const clip = await renderRecipeClip(root, recipe, signal, onProgress, {
        sceneName: asset.name || recipe.sceneName,
        sceneModelSrc: nextSceneModelSrc,
        omitPartIds: [...omitSet].sort((a, b) => a - b),
      });
      if (!clip.id || clip.id === source) throw new StoreError('MODEL_FAILED', '未能生成新镜头，请检查所选对象是否已变化。');
      return { id: clip.id, frames: clip.frames };
    }
    return await withMediaWorkspace(root, async (media, work) => {
      const meta = await loadSource(root, work, source);
      const scene = await config(root, meta, asset, omit);
      const { asset: next, parts, ...job } = scene;
      await writeFile(join(work, 'config.json'), JSON.stringify({ ...job, spec: next.spec }));
      const version = sha256Hex(Buffer.from(JSON.stringify({ source, asset: next, omit: scene.source.omit })));
      await render(work, signal, meta, version, onProgress);
      const id = await clipChecksum(join(work, 'result.mp4'));
      if (!id || id === source) throw new StoreError('MODEL_FAILED', '无法生成新镜头，请检查渲染结果。');
      const picks = join(root, 'model-picks');
      const metadata = JSON.stringify({ ...meta, source: job.source, parts, asset: next });
      await commitTempFile(join(work, 'ids.png'), picks, id + '.png', signal);
      await atomicSave(picks, id + '.json', metadata);
      await commitTempFile(join(work, 'result.mp4'), media, id + '.mp4', signal);
      return { id, frames: meta.frames };
    });
  } finally {
    busy.delete(root);
  }
}

const rerenderActive = new Map<string, Set<string>>();
const MAX_RERENDER_CONCURRENCY = 2;

/** 只读既有 Three.js 配方重渲：不调用新 AI，不覆盖原片，同 ID 直接返回，成功项由前端逐镜应用保存。 */
export async function rerenderModel(
  root: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
  onProgress?: ProgressSink,
  renderClip: typeof renderThreeStageClip = renderThreeStageClip,
): Promise<ModelRerenderResult> {
  const input = ModelRerenderSourceSchema.safeParse(params);
  if (!input.success) throw new StoreError('BAD_REQUEST', '请选择有效的本机 3D 镜头。');
  signal.throwIfAborted();
  const { source } = input.data;
  const running = rerenderActive.get(root) ?? new Set<string>();
  if (running.has(source)) throw new StoreError('BUSY', '该镜头正在本机重渲，请等候完成。');
  if (running.size >= MAX_RERENDER_CONCURRENCY) {
    throw new StoreError('BUSY', '最多同时重渲 2 个 3D 镜头，请等候当前重渲完成。');
  }
  running.add(source);
  rerenderActive.set(root, running);
  try {
    onProgress?.({ phase: 'preparing' });
    const three = await loadThreeRecipe(root, source);
    if (!three) {
      throw new StoreError('MODEL_UNAVAILABLE', '未找到该镜头的 Three.js 配方，无法本机重渲。原片与候选均未改动。');
    }
    if (!validThreeRecipe(three.recipe)) {
      throw new StoreError('MODEL_UNAVAILABLE', '该镜头的 Three.js 配方为空、来自旧版或缺少必要字段，无法本机重渲。原片与候选均未改动。');
    }
    signal.throwIfAborted();
    const { recipe } = three;
    onProgress?.({ phase: 'rendering', pass: 'image', done: 0, total: recipe.frames });
    const clip = await renderClip({
      root,
      ...recipeClipOptions(recipe),
      onFrame: (done, total) => onProgress?.({ phase: 'rendering', pass: 'image', done, total }),
      signal,
    });
    const result = ModelRerenderResultSchema.safeParse({ id: clip.id, frames: clip.frames });
    if (!result.success) {
      throw new StoreError('MODEL_FAILED', '本机重渲没有返回有效的镜头与拾取文件，原片未改动。');
    }
    if (result.data.frames !== recipe.frames) {
      throw new StoreError('MODEL_FAILED', '重渲镜头时长与配方不一致，原片未改动。');
    }
    return result.data;
  } finally {
    running.delete(source);
    if (!running.size && rerenderActive.get(root) === running) rerenderActive.delete(root);
  }
}
