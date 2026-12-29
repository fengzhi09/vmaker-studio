import {
  CharacterDesignSchema,
  ModelLibrarySchema,
  ModelSpecSchema,
  TripoCreatedSchema,
  TripoTaskSchema,
  type Asset3dEngine,
  type CharacterDesign,
  type ModelSpec,
  type TripoRegion,
} from '@vmaker/shared';
import { normalizeOutfit, referenceBase64 } from './characterDesign';
import { rpc } from './rpc';
import type { StageDetail } from './stageBrief';

export type Model3dEngine = Asset3dEngine;

export type ModelSubject = 'scene' | 'prop' | 'person';

export type BuildModelFromImageInput = {
  kind: 'scene' | 'character';
  name: string;
  imageId?: string;
  brief: string;
  engine: Model3dEngine;
  spec?: ModelSpec;
  color?: string;
  series?: string;
  region?: TripoRegion;
  projectId: string;
  signal: AbortSignal;
  onProgress?: (text: string) => void;
  detail?: StageDetail;
  subject?: ModelSubject;
  review?: boolean;
  /** 单张定妆图本机拟合：跳过 126 格多视角衍生，直接用已保存定妆图调用本机拟合。 */
  singlePortrait?: boolean;
  /** 可注入调用器，便于自动化测试；生产默认走全局 rpc。 */
  call?: typeof rpc;
};

export type BuildModelFromImageResult = {
  modelSrc?: string;
  design?: CharacterDesign;
  modelName: string;
};

let studioWriteTail: Promise<void> = Promise.resolve();

/** 素材库、模型库与工程写入共用串行队列；读改写周期不重叠，队列任务执行前检查取消信号。 */
export function serializeStudioWrite<T>(task: () => Promise<T>): Promise<T> {
  const run = studioWriteTail.then(task);
  studioWriteTail = run.then(() => undefined, () => undefined);
  return run;
}

let characterBuildTail: Promise<void> = Promise.resolve();

function abortError(): Error {
  const err = new Error('请求已取消');
  err.name = 'AbortError';
  return err;
}

function errorCodeOf(err: unknown): string | undefined {
  if (!err || typeof err !== 'object' || !('code' in err)) return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function isCancellation(err: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  if (!(err instanceof Error)) return false;
  const code = errorCodeOf(err);
  return err.name === 'AbortError' || code === 'CANCELLED' || /取消/.test(err.message);
}

function rethrowCancellation(err: unknown, signal: AbortSignal): void {
  if (err instanceof Error && (err.name === 'AbortError' || errorCodeOf(err) === 'CANCELLED')) throw err;
  if (signal.aborted) signal.throwIfAborted();
  if (isCancellation(err, signal)) throw err;
}

function isFallbackEligible(err: unknown, stage: 'design' | 'build'): boolean {
  const code = errorCodeOf(err);
  if (!code) return true;
  if (stage === 'design') return !['BAD_REQUEST', 'CANCELLED', 'BUSY'].includes(code);
  return ['MODEL_FAILED', 'SHEET_UNAVAILABLE', 'SAVE_FAILED', 'INVALID_SHEET'].includes(code);
}

/** 服务端 character.build.one 按素材根目录全局互斥；前端排队避免并发人物拟合触发 BUSY。 */
async function queuedCharacterBuild<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let removeAbort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    const onAbort = () => reject(abortError());
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    removeAbort = () => signal.removeEventListener('abort', onAbort);
  });
  const run = characterBuildTail.then(async () => {
    signal.throwIfAborted();
    return task();
  });
  characterBuildTail = run.then(() => undefined, () => undefined);
  void run.catch(() => undefined);
  try {
    return await Promise.race([run, aborted]);
  } finally {
    removeAbort();
  }
}

async function saveSpecToModelLibrary(baseName: string, spec: ModelSpec, signal: AbortSignal, series?: string, call: typeof rpc = rpc): Promise<string> {
  return serializeStudioWrite(async () => {
    signal.throwIfAborted();
    const rawLib = await call<unknown>('model.list.all', {}, { signal });
    const lib = ModelLibrarySchema.parse(rawLib);
    const stem = Array.from(baseName.trim() || '3D模型').slice(0, 26).join('');
    const scopeKey = series?.trim() ?? '';
    let finalName = stem;
    let n = 2;
    while (lib.assets.some((a) => a.name === finalName && (a.series ?? '') === scopeKey) && n < 100) {
      finalName = `${Array.from(stem).slice(0, 22).join('')} (${n})`;
      n += 1;
    }
    const cleanSeries = scopeKey ? Array.from(scopeKey).slice(0, 40).join('') : undefined;
    signal.throwIfAborted();
    await call('model.save.one', {
      revision: lib.revision,
      asset: { id: crypto.randomUUID(), name: finalName, spec, ...(cleanSeries ? { series: cleanSeries } : {}) },
    }, { signal });
    return finalName;
  });
}

async function designAtlasWithCall(
  brief: string,
  reference: string,
  projectId: string,
  signal: AbortSignal,
  call: typeof rpc,
): Promise<CharacterDesign> {
  const description = brief.trim();
  const reply = await call<{ sheet: string }>('character.design.one', {
    description,
    reference,
    projectId,
    layout: 'atlas126',
  }, { signal });
  const sheet = CharacterDesignSchema.shape.sheet.safeParse(reply?.sheet);
  if (!sheet.success) throw new Error('未收到有效的设计图，请检查图片服务。');
  return CharacterDesignSchema.parse({
    sheet: sheet.data,
    style: 'casual',
    look: 1,
    layout: 'atlas126',
    outfit: 0,
    brief: description || undefined,
  });
}

async function buildAtlasWithCall(
  design: CharacterDesign,
  detail: StageDetail | undefined,
  signal: AbortSignal,
  call: typeof rpc,
): Promise<CharacterDesign & { src: string }> {
  const { sheet, layout } = design;
  if (!layout) throw new Error('未收到有效的设计图，请检查图片服务。');
  const resolvedDetail = detail ?? design.detail;
  const detailParam = resolvedDetail ? { detail: resolvedDetail } : {};
  const style = 'casual' as const;
  const look = 1 as const;
  const outfit = normalizeOutfit(layout, design.outfit);
  const reply = await queuedCharacterBuild(signal, () => call<{ src: unknown }>('character.build.one', {
    sheet,
    style,
    look,
    layout,
    outfit,
    ...detailParam,
  }, { signal }));
  const src = CharacterDesignSchema.shape.src.unwrap().safeParse(reply?.src);
  if (!src.success) throw new Error('未收到有效的模型，请重试建模。');
  return { ...design, style, look, layout, outfit, ...detailParam, src: src.data };
}

async function buildSinglePortraitWithCall(
  imageId: string,
  detail: StageDetail | undefined,
  signal: AbortSignal,
  call: typeof rpc,
): Promise<string> {
  const reply = await queuedCharacterBuild(signal, () => call<{ src?: unknown }>('character.build.one', {
    sheet: imageId,
    style: 'casual',
    look: 1,
    ...(detail ? { detail } : {}),
    singlePortrait: true,
  }, { signal }));
  const src = typeof reply?.src === 'string' && /^[0-9a-f]{64}$/.test(reply.src) ? reply.src : '';
  if (!src) throw new Error('单张定妆图本机拟合未返回有效的 GLB 模型编号');
  return src;
}

function waitMs(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException('操作已取消', 'AbortError'));
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(new DOMException('操作已取消', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

// 126 格多视角参考图与 apps/server/src/characters.ts 的 designRequest 同限：JPEG 最大 4 MiB。
const MAX_ATLAS_REFERENCE_BYTES = 4 * 1024 * 1024;

function exceedsAtlasReferenceLimit(encoded: string): boolean {
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  return Math.floor(encoded.length * 3 / 4) - padding > MAX_ATLAS_REFERENCE_BYTES;
}

async function fetchMediaBase64(imageId: string, signal: AbortSignal): Promise<string> {
  const res = await fetch(`/media/${imageId}.jpg`, { signal });
  if (!res.ok) throw new Error('无法读取已保存的图片文件');
  const buf = new Uint8Array(await res.arrayBuffer());
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < buf.length; i += chunk) {
    binary += String.fromCharCode(...buf.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** 通过已生成的场景图或人物图制作对应的 3D 场景/人物建模，并自动保存到本机 3D 模型库。 */
export async function buildModelFromImage(input: BuildModelFromImageInput): Promise<BuildModelFromImageResult> {
  const { kind, name, imageId, brief, engine, spec, color, series, region = 'ov', projectId, signal, onProgress, detail, subject, review, singlePortrait } = input;
  const call = input.call ?? rpc;
  const isProp = subject === 'prop';
  const suffix = isProp ? ' · 3D道具' : kind === 'scene' ? ' · 3D场景' : ' · 3D人物';
  const targetName = Array.from(name.trim()).slice(0, 20).join('') + suffix;

  if (engine === 'threejs' && kind === 'scene') {
    signal.throwIfAborted();
    onProgress?.(`正在 Three.js 统一管线中按草稿与 PBR 材质重建「${name}」3D 场景…`);
    const built = await call<{ src: string }>('scene.build.one', {
      name: Array.from(name.trim() || '场景').slice(0, 40).join(''),
      ...(imageId ? { sheetId: imageId } : {}),
      ...(spec && spec.parts.length ? { spec } : {}),
      ...(color ? { color } : {}),
      ...(detail ? { detail } : {}),
    }, { signal });
    if (!built?.src || !/^[0-9a-f]{64}$/.test(built.src)) {
      throw new Error('Three.js 场景重建未返回有效的 GLB 模型编号');
    }
    const modelName = await saveSpecToModelLibrary(targetName, { parts: [], base: { src: built.src } }, signal, series, call);
    return { modelSrc: built.src, modelName };
  }

  if (singlePortrait && kind === 'character' && !isProp) {
    if (!imageId) throw new Error('单张定妆图本机拟合需要提供人物定妆图');
    onProgress?.(`正在以「${name}」单张定妆图本机拟合 3D 人物（单视角复刻，不调用付费多视角）…`);
    const src = await buildSinglePortraitWithCall(imageId, detail, signal, call);
    const modelName = await saveSpecToModelLibrary(targetName, { parts: [], base: { src } }, signal, series, call);
    return { modelSrc: src, modelName };
  }

  if (engine === 'tripo') {
    if (!imageId) throw new Error('Tripo 图生 3D 需要先提供场景或人物图片');
    onProgress?.(`正在提交「${name}」图片到 Tripo 图生 3D…`);
    const createdRaw = await call<unknown>('tripo.create.image', {
      region,
      transport: 'cli',
      imageId,
      ...(brief.trim() ? { prompt: Array.from(brief.trim()).slice(0, 500).join('') } : {}),
    }, { signal });
    const { taskId } = TripoCreatedSchema.parse(createdRaw);
    signal.throwIfAborted();

    for (let attempt = 0; attempt < 180; attempt += 1) {
      signal.throwIfAborted();
      const taskRaw = await call<unknown>('tripo.task', { region, transport: 'cli', taskId }, { signal });
      const task = TripoTaskSchema.parse(taskRaw);
      if (task.status === 'success') break;
      if (task.status === 'failed' || task.status === 'cancelled' || task.status === 'banned' || task.status === 'expired') {
        throw new Error(`Tripo 3D 建模未成功（状态：${task.status}）`);
      }
      onProgress?.(`Tripo 正在为「${name}」生成 3D 模型（${task.progress ?? 0}%）…`);
      await waitMs(2500, signal);
    }

    signal.throwIfAborted();
    onProgress?.(`正在下载并校验「${name}」的 GLB 模型…`);
    const downloaded = await call<{ src: string }>('tripo.download', { region, transport: 'cli', taskId }, { signal });
    signal.throwIfAborted();
    if (!downloaded?.src || !/^[0-9a-f]{64}$/.test(downloaded.src)) {
      throw new Error('Tripo 下载的 GLB 模型编号无效');
    }
    const modelName = await saveSpecToModelLibrary(targetName, { parts: [], base: { src: downloaded.src } }, signal, series, call);
    return { modelSrc: downloaded.src, modelName };
  }

  if (engine === 'character-rig' && kind === 'character' && !isProp) {
    if (!imageId) throw new Error('本机设计图拟合骨骼需要提供人物定妆图');
    const base64 = await fetchMediaBase64(imageId, signal);
    signal.throwIfAborted();
    const reference = referenceBase64(base64);
    if (!reference) throw new Error('参考图数据格式无效，请重新选择图片。');
    const atlasInputTooLarge = exceedsAtlasReferenceLimit(reference);
    let designed: CharacterDesign | undefined;
    let builtDesign: (CharacterDesign & { src: string }) | undefined;
    let fallbackNotice = atlasInputTooLarge
      ? `已保存定妆图「${name}」超过 126 格多视角输入限制，已直接改用单张本机拟合（单视角复刻，不再计费）…`
      : '';
    if (!atlasInputTooLarge) {
      onProgress?.(`正在以「${name}」定妆图生成 126 格人物三视图…`);
      try {
        designed = await designAtlasWithCall(brief, reference, projectId, signal, call);
      } catch (err) {
        rethrowCancellation(err, signal);
        if (!isFallbackEligible(err, 'design')) throw err;
        fallbackNotice = `付费多视角生图未成功，已自动改用已保存定妆图「${name}」做单张本机拟合（单视角复刻，不再计费）…`;
      }
    }
    if (designed) {
      signal.throwIfAborted();
      onProgress?.(`正在本机拟合「${name}」骨骼 3D 人物并验证动作…`);
      try {
        builtDesign = await buildAtlasWithCall(designed, detail, signal, call);
      } catch (err) {
        rethrowCancellation(err, signal);
        if (!isFallbackEligible(err, 'build')) throw err;
        fallbackNotice = `付费多视角 126 格人物模型拟合未成功，已自动改用已保存定妆图「${name}」做单张本机拟合（单视角复刻，不再计费）…`;
      }
    }
    if (!builtDesign) {
      onProgress?.(fallbackNotice);
      const src = await buildSinglePortraitWithCall(imageId, detail, signal, call);
      const modelName = await saveSpecToModelLibrary(targetName, { parts: [], base: { src } }, signal, series, call);
      return { modelSrc: src, modelName };
    }
    const modelName = await saveSpecToModelLibrary(targetName, { parts: [], base: { src: builtDesign.src } }, signal, series, call);
    return { modelSrc: builtDesign.src, design: builtDesign, modelName };
  }

  if (engine === 'sculta' && kind === 'scene') {
    onProgress?.(`正在调用 Sculta Rust 精密 CAD 为「${name}」构建水密 3D 模型并执行五闸门自审…`);
    const promptText = `根据以下设定构建高精度工业/场景 3D 可编辑模型（带合理分组）：${name}。${brief}`;
    const rawSpec = await call<unknown>('model.sculta.generate', {
      projectId,
      prompt: Array.from(promptText).slice(0, 1200).join(''),
    }, { signal });
    const generatedSpec = ModelSpecSchema.parse(rawSpec);
    signal.throwIfAborted();
    const glbSrc = generatedSpec.base?.src;
    if (!glbSrc || !/^[0-9a-f]{64}$/.test(glbSrc)) {
      throw new Error('Sculta CAD 建模未返回有效的 GLB 模型编号');
    }
    const modelName = await saveSpecToModelLibrary(targetName, generatedSpec, signal, series, call);
    return { modelSrc: glbSrc, modelName };
  }

  // 本机 AI 声明式 3D 建模 + Three.js 导出真实 GLB（无需 Tripo 账号）；可关闭四视角自审并按精细度/参考图驱动
  const resolvedSubject: ModelSubject = subject ?? (isProp ? 'prop' : kind === 'scene' ? 'scene' : 'person');
  onProgress?.(`正在由 AI 3D 建模引擎为「${name}」构建几何${review === false ? '' : '并执行四视角视觉自审'}…`);
  const promptText = isProp || resolvedSubject === 'prop'
    ? `根据道具设定构建一份可编辑 3D 道具模型（可含合理分组与部件）：${name}。${brief}。仅依据参考图这张 H3 Image 单张 5120×3328 横版白底 6 列×5 行 30 格结构设计稿，禁止用旧三视图（含XY重复版）、旧 3/9/24 格稿或旧模型投影新建（历史文件不删）。同一设备固定直立，只移动相机，不是旋转图片；镜头方向以正面朝 +Z、+Y 向上、左视从 -X 看为准；每个视角唯一不重复；只建同一件物体一份，不得复制成多件或并排摆放，不得把格子或多个视角变成多个物体；各格共用同一轮轴与旋转中心、坐标轴向、接地面与离地间隙。格位：第1行正交6面：正面、左侧（车头朝右）、背面、右侧（车头朝左）、顶视、底视（俯底头均朝右）；第2行6斜视依次右前上、左后下、右中上、左中下、中前上、中后下（相机仰俯约35°，中=该轴0）；第3行装配6图：原位拆盖俯视（车头向右，各件原位）、整机爆炸、大部件装配、承载底架、外壳内侧、接口紧固特写；第4行机械6图：纵剖从左看车头向右、横剖从前看、驱动与接地、工作机构正面、传动轴特写、关键运动件特写；第5行仅换肤：红右上、红左下、绿右上、绿左下、蓝右上、蓝左下，RGB仅改外壳颜色，同形同部件，不计几何。分色几何：按分色区分外壳、底架、轮轴与传动件；以第1行6正交面主测量，第2行斜视与第3、4行装配/剖面交叉核对轮廓、比例、部件位置与遮挡；未确认结构按左右对称推定并标明不确定。机械轴向与接地：轮轴接地、传动符合剖面轴向与装配位置；不得把灯当轮，不得删成空壳或凭空造物。`
    : kind === 'scene' || resolvedSubject === 'scene'
      ? `根据设定构建高精度 3D 模型与舞台场景：${name}。${brief}`
      : `根据人物设定构建 3D 角色立体模型：${name}。${brief}`;
  const rawSpec = await call<unknown>('model.generate.one', {
    projectId,
    prompt: Array.from(promptText).slice(0, 1200).join(''),
    ...(imageId ? { referenceImageId: imageId } : {}),
    ...(detail ? { detail } : {}),
    subject: resolvedSubject,
    review: review ?? false,
  }, { signal });
  const generatedSpec = ModelSpecSchema.parse(rawSpec);
  signal.throwIfAborted();
  onProgress?.(`正在通过 Three.js 管线打包「${name}」GLB 模型…`);
  const built = await call<{ src: string }>('scene.build.one', {
    name: Array.from(name.trim() || '3D模型').slice(0, 40).join(''),
    spec: generatedSpec,
    ...(imageId ? { sheetId: imageId } : {}),
    ...(color ? { color } : {}),
    ...(detail ? { detail } : {}),
  }, { signal });
  signal.throwIfAborted();
  if (!built?.src || !/^[0-9a-f]{64}$/.test(built.src)) {
    throw new Error('Three.js 打包 GLB 失败，未返回有效的模型编号');
  }
  const modelName = await saveSpecToModelLibrary(targetName, generatedSpec, signal, series, call);
  return { modelSrc: built.src, modelName };
}
