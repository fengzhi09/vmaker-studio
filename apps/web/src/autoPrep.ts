import {
  AudioLibrarySchema,
  assetLimits,
  builtinAssets,
  extractScriptPrep,
  FPS,
  ImageAssetSchema,
  LibrarySchema,
  MusicSettingsSchema,
  PRODUCTION_MODES,
  SoundAssetSchema,
  totalFrames,
  type Library,
  type LibraryAsset,
  type MusicProvider,
  type Project,
  type PropReconstructionEngine,
  type PropReconstructionStatus,
  type PropReconstructionViews,
  type SoundClip,
  type TripoStatus,
} from '@vmaker/shared';
import { buildModelFromImage, serializeStudioWrite } from './imageTo3d';
import {
  fetchPropReconstructionStatus,
  isStaticPropEngine,
  propEngineTitle,
  propHeightOrDefault,
  propImageId,
  propReconstructionViewsOf,
  propSheetQualified,
  PROP_STRUCTURE_SHEET_PURPOSE,
  propStructureSheetPrompt,
  reconstructPropMesh,
  resolvePropModelEngine,
} from './propReconstruction';
import { rpc } from './rpc';
import { usageContext } from './usage';
import {
  alignProjectDuration,
  applyUnifiedStageShots,
  isSinglePortrait,
  isStageWorkflow,
  parseStageBrief,
  stageAssetIdentityMatches,
  stageAssetMatches,
  stageDetailOf,
  stageScopeKey,
  targetSecondsOf,
  type StageBriefItem,
  type StageWorkflowOptions,
} from './stageBrief';

type SceneAsset = Extract<LibraryAsset, { kind: 'scene' }>;
type CharacterAsset = Extract<LibraryAsset, { kind: 'character' }>;

export type AutoSongLyricLimits = { min: number; max: number };

/** 与 apps/server/src/music.ts / packages/shared/src/sound.ts 的真实歌词限制保持一致。 */
export function autoSongLyricLimits(provider: MusicProvider): AutoSongLyricLimits {
  return provider === 'mcode' ? { min: 10, max: 600 } : { min: 1, max: 3500 };
}

function autoSongProviderLabel(provider: MusicProvider): string {
  if (provider === 'mcode') return 'MCODE 音乐';
  if (provider === 'ace-step') return 'ACE-Step 1.5';
  if (provider === 'minimax-compatible') return '本地兼容音乐';
  return 'MiniMax 音乐';
}

/**
 * 清洗后的唱词生歌前校验：空歌词按纯音乐放行；有歌词时按真实模型上限阻止半首歌静默截断。
 */
export function autoSongLyricError(provider: MusicProvider, lyrics: string): string | null {
  const clean = lyrics.trim();
  if (!clean) return null;
  const count = Array.from(clean).length;
  const { min, max } = autoSongLyricLimits(provider);
  const label = autoSongProviderLabel(provider);
  if (/[\0\p{Cs}]/u.test(clean)) {
    return `按歌词生歌：${label}的唱词包含无效字符。请清理唱词后重试，或切换音乐模型、改用「已有曲目」或先建分镜（不会自动生歌或扣费）。`;
  }
  if (count >= min && count <= max) return null;
  return `按歌词生歌：${label}要求唱词需为 ${min} 至 ${max} 字（当前 ${count} 字）。请切换音乐模型、改用「已有曲目」或先建分镜（不会自动生歌或扣费）。`;
}

function summarize(raw: string, limit: number, fallback: string): string {
  const clean = raw.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  return clean ? Array.from(clean).slice(0, limit).join('') : fallback;
}

function bindAssetsToShots(
  project: Project,
  prep: ReturnType<typeof extractScriptPrep>,
  sceneMap: Map<string, SceneAsset>,
  charMap: Map<string, CharacterAsset>,
): Project {
  const shots = project.shots.map((shot, idx) => {
    const sceneKey = prep.shotScenes[idx];
    const sceneAsset = sceneKey ? sceneMap.get(sceneKey) : undefined;
    const charNames = prep.shotCharacters[idx] ?? [];
    const boundChars = charNames.map((n) => charMap.get(n)).filter((c): c is CharacterAsset => Boolean(c));
    if (!sceneAsset && boundChars.length === 0) return shot;
    const primary = boundChars[0];
    return {
      ...shot,
      cinema: {
        ...shot.cinema,
        ...(sceneAsset ? { sceneAsset } : {}),
        ...(sceneAsset?.image?.id && !shot.cinema?.sceneReference ? { sceneReference: sceneAsset.image.id } : {}),
        ...(primary ? { characterAsset: primary } : {}),
        ...(boundChars.length > 1 ? { characterAssets: boundChars.slice(0, 6) } : {}),
        ...(primary && !shot.cinema?.reference && propImageId(primary)
          ? { reference: propImageId(primary) }
          : {}),
      },
    };
  });
  return { ...project, shots };
}

async function generateAutoSong(
  project: Project,
  options: StageWorkflowOptions,
  signal: AbortSignal,
  onStep: (label: string) => void,
  call: typeof rpc,
): Promise<Project> {
  const req = options.autoMusic;
  if (!req || project.sounds?.some((s) => s.kind === 'music')) return project;

  const lyrics = req.lyrics.trim();
  const lyricError = autoSongLyricError(req.provider, lyrics);
  if (lyricError) throw new Error(lyricError);

  const isUrl = req.provider === 'ace-step' || req.provider === 'minimax-compatible';
  let revision = req.revision;
  if (isUrl && revision === undefined) {
    const rawSettings = await call<unknown>('music.settings.get', {}, { signal });
    const parsed = MusicSettingsSchema.parse(rawSettings);
    const urlProvider = req.provider as 'ace-step' | 'minimax-compatible';
    if (!parsed.profiles[urlProvider]?.url) {
      throw new Error(`本地音乐渠道（${urlProvider}）尚未配置服务地址，请先在「设置 → 模型设置 → 音乐」保存`);
    }
    revision = parsed.revision;
  }

  const providerTitle = req.provider === 'ace-step'
    ? 'ACE-Step 1.5 本地音乐'
    : req.provider === 'minimax-compatible'
      ? '本地兼容音乐'
      : req.provider === 'mcode'
        ? 'MCODE 音乐'
        : 'MiniMax 音乐';
  onStep(`正在调用 ${providerTitle} 按歌词生成歌曲…`);

  const prompt = req.prompt.trim() || `${project.name} 氛围音乐`;
  const targetSec = targetSecondsOf(options);
  const payload = isUrl
    ? {
        kind: 'music',
        provider: req.provider,
        revision,
        prompt: Array.from(prompt).slice(0, 1900).join(''),
        ...(lyrics ? { lyrics } : {}),
        ...(req.provider === 'ace-step' && targetSec !== undefined
          ? { durationSeconds: Math.max(1, Math.min(600, Math.round(targetSec))) }
          : {}),
      }
    : req.provider === 'mcode'
      ? {
          provider: 'mcode',
          kind: 'music',
          prompt: Array.from(prompt).slice(0, 300).join(''),
          ...(req.songName?.trim() ? { songName: Array.from(req.songName.trim()).slice(0, 200).join('') } : {}),
          ...(lyrics ? { lyrics } : {}),
        }
      : {
          kind: 'music',
          prompt: Array.from(prompt).slice(0, 1900).join(''),
          ...(lyrics ? { lyrics } : {}),
        };

  const rawSound = await call<unknown>('media.music.generate', {
    ...payload,
    ...usageContext(project.id, 0),
  }, { signal });
  const asset = SoundAssetSchema.parse(rawSound);
  const title = Array.from((req.songName || project.name || 'MV 歌曲').trim()).slice(0, 60).join('') || 'MV 歌曲';

  // Best-effort save to Audio Library so it's reusable across episodes
  try {
    const rawLib = await call<unknown>('audio.list.all', {}, { signal });
    const lib = AudioLibrarySchema.parse(rawLib);
    if (!lib.assets.some((a) => a.src === asset.src)) {
      await call('audio.save.one', {
        revision: lib.revision,
        asset: {
          ...asset,
          id: crypto.randomUUID(),
          name: title,
          kind: 'music',
          prompt: Array.from(prompt).slice(0, 1900).join(''),
          ...(lyrics ? { lyrics } : {}),
          ...(options.seriesName?.trim() ? { series: Array.from(options.seriesName.trim()).slice(0, 40).join('') } : {}),
        },
      }, { signal });
    }
  } catch {
    // Non-fatal: song is still attached directly to this project
  }

  // 按歌曲实际时长精确对齐镜头：每镜只保底有效配音帧数，剩余按原比例分配，总帧数严格等于目标。
  const targetFrames = targetSec !== undefined ? Math.round(targetSec * FPS) : asset.sourceFrames;
  let alignedShots = project.shots;
  let alignedTotal = totalFrames(project.shots);
  let alignmentWarning = '';
  if (project.shots.length === 0) {
    alignedTotal = Math.max(1, targetFrames);
  } else {
    const aligned = alignProjectDuration(project, targetFrames, false);
    alignedShots = aligned.project.shots;
    alignedTotal = totalFrames(alignedShots);
    if (aligned.warning) {
      alignmentWarning = `歌曲已生成，但当前 ${project.shots.length} 镜无法与 ${(targetFrames / FPS).toFixed(1)} 秒${targetSec !== undefined ? '目标时长' : '曲目'}精确对齐（${aligned.warning}）；已保留歌曲与现有分镜，请在编辑台手动调整镜头时长`;
    }
  }
  const clipFrames = alignedTotal;
  const fade = Math.min(Math.floor(clipFrames / 3), 15);
  const soundClip: SoundClip = {
    id: crypto.randomUUID(),
    src: asset.src,
    sourceFrames: asset.sourceFrames,
    model: asset.model,
    name: title,
    kind: 'music',
    start: 0,
    offset: 0,
    frames: alignedTotal,
    loop: alignedTotal > asset.sourceFrames,
    muted: false,
    gain: options.modeId === 'mv-3d-auto' ? 0.85 : 0.16,
    fadeIn: fade,
    fadeOut: fade,
  };
  if (alignmentWarning) onStep(alignmentWarning);
  return {
    ...project,
    shots: alignedShots,
    sounds: [...(project.sounds ?? []), soundClip],
  };
}

function voiceForBrief(brief: string): string | undefined {
  const female = /(?:女|她|姐|妹|母|妈|娘|婆|公主|女王|少女|女孩|闺蜜|女声|woman|female|girl)/i.test(brief);
  const male = /(?:男|他|哥|弟|父|爸|爷|少年|男孩|男声|man|male|boy)/i.test(brief);
  if (female && !male) return 'female-shaonv';
  if (male && !female) return 'male-qn-qingse';
  return undefined;
}

type StageAsset = Extract<LibraryAsset, { kind: 'scene' }> | CharacterAsset;

function stageDesignPrompt(item: StageBriefItem): string {
  if (item.role === 'scene') {
    return `宽屏 16:9 影视舞台场景概念设定图，纯场景空镜无人物、纯色干净背景、结构清晰、保持场景原有比例与空间关系；无文字水印、无尺寸标注线、无标尺箭头、无杂乱参考面板拼贴：${item.name}，${item.brief}`;
  }
  if (item.role === 'person') {
    return `宽屏 16:9 影视人物单张正面全身标准定妆照，单人正视站立、全身完整入画、姿态自然、纯色干净背景、光线干净清晰、五官立体、服装完整、保持人物原有比例与设计特征；无文字水印、无尺寸标注线、无标尺箭头、无多视角或多视图参考面板拼贴：${item.name}，${item.brief}`;
  }
  return propStructureSheetPrompt(`${item.name}：${item.brief}`);
}

function bindStageShots(project: Project, scene: SceneAsset, cast: CharacterAsset[]): Project {
  const persons = cast.filter((c) => (c.assetRole ?? 'person') === 'person');
  const ordered = [...persons, ...cast.filter((c) => c.assetRole === 'prop')].slice(0, 6);
  const primary = ordered[0];
  const primaryRef = propImageId(primary);
  const sig = (a?: LibraryAsset) => a
    ? [
        a.id, a.kind, a.name,
        'image' in a ? a.image?.id : '',
        'modelSrc' in a ? a.modelSrc : '',
        'portrait' in a ? a.portrait?.id : '',
        'design' in a ? (a.design?.src ?? a.design?.sheet) : '',
        'propReconstruction' in a ? (a.propReconstruction ? JSON.stringify(a.propReconstruction) : '') : '',
        'detail' in a ? a.detail : '',
        'voice' in a ? a.voice : '',
        'heightM' in a ? a.heightM : '',
      ].join('|')
    : '';
  const same = project.shots.every((shot) => {
    const c = shot.cinema;
    if (!c || sig(c.sceneAsset) !== sig(scene) || c.sceneReference !== scene.image?.id) return false;
    if (sig(c.characterAsset) !== sig(primary) || c.reference !== primaryRef) return false;
    const list = c.characterAssets ?? [];
    return list.length === ordered.length && list.every((item, i) => sig(item) === sig(ordered[i]));
  });
  if (same) return project;
  return {
    ...project,
    shots: project.shots.map((shot) => {
      const { characterAsset: _ca, characterAssets: _cs, reference: _ref, sceneAsset: _sa, sceneReference: _sr, ...rest } = shot.cinema ?? {};
      return {
        ...shot,
        cinema: {
          ...rest,
          sceneAsset: scene,
          ...(scene.image?.id ? { sceneReference: scene.image.id } : {}),
          ...(ordered.length ? { characterAssets: ordered } : {}),
          ...(primary ? { characterAsset: primary } : {}),
          ...(primary && primaryRef ? { reference: primaryRef } : {}),
        },
      };
    }),
  };
}

/** 统一 3D 布景筹备：按「名称+类别+精细度」在同项目内复用，先落库真实参考图再图生 3D 并持久化可编辑规格与 GLB。 */
const STAGE_PREP_CONCURRENCY = 2;

function isAbortFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as Error & { code?: unknown }).code;
  return err.name === 'AbortError' || code === 'CANCELLED' || /取消/.test(err.message);
}

async function assertPropEngineStatus(
  engine: PropReconstructionEngine,
  statusPromise: Promise<PropReconstructionStatus>,
  signal: AbortSignal,
): Promise<void> {
  let status: PropReconstructionStatus;
  try {
    status = await statusPromise;
  } catch (err) {
    if (signal.aborted) signal.throwIfAborted();
    const detail = err instanceof Error && err.message.trim() ? err.message.trim() : '状态检查失败';
    throw new Error(`无法读取本机道具重建引擎状态（${detail}），已阻止道具生成，未切换其他引擎或发起额外请求。`);
  }
  const info = status.engines[engine];
  if (!info.available) {
    const reason = info.reason?.trim() ? `：${info.reason.trim()}` : '';
    throw new Error(`本机道具重建引擎「${propEngineTitle(engine)}」不可用${reason}。已阻止道具生成，未切换其他引擎或发起额外请求；可在布景设定改用「可动参数（AI 场景图 3D）」或修复本机环境后重试。`);
  }
}

function staticPropNeedsReconstruction(
  lib: Library,
  castItems: StageBriefItem[],
  modelDetail: ReturnType<typeof stageDetailOf>,
  scope: string,
): boolean {
  return castItems.some((item) => {
    if (item.role !== 'prop') return false;
    const exact = lib.assets.find((a) => stageAssetMatches(a, item, modelDetail, scope));
    if (!exact || exact.kind !== 'character') return true;
    return !(exact.modelSrc || exact.propReconstruction?.result?.src);
  });
}

type StaticPropPreflight = {
  lib: Library;
  propStatusPromise?: Promise<PropReconstructionStatus>;
};

async function runUnifiedStagePrep(
  project: Project,
  options: StageWorkflowOptions,
  signal: AbortSignal,
  onStep: (label: string) => void,
  persistProject: (next: Project, label: string) => Promise<Project>,
  call: typeof rpc,
  preflight?: StaticPropPreflight,
): Promise<Project> {
  const items = parseStageBrief(options.stageBrief ?? '');
  const sceneDetail = stageDetailOf(options.sceneDetail);
  const modelDetail = stageDetailOf(options.modelDetail);
  const singlePortrait = isSinglePortrait(options);
  const propEngine = resolvePropModelEngine(options.propEngine);
  const scope = stageScopeKey(project, options);
  let current = applyUnifiedStageShots(project, options);
  const sceneItem = items.find((item) => item.role === 'scene')!;
  const castItems = items.filter((item) => item.role !== 'scene');

  if (!preflight) onStep('读取素材库与 3D 引擎状态…');
  let lib: Library = preflight
    ? preflight.lib
    : LibrarySchema.parse(await call<unknown>('library.list.all', {}, { signal }));
  let sceneAsset: SceneAsset | undefined;
  const castSlots: Array<CharacterAsset | undefined> = new Array(castItems.length).fill(undefined);
  const orderedCast = (): CharacterAsset[] => castSlots.filter((asset): asset is CharacterAsset => Boolean(asset));
  let propStatusPromise: Promise<PropReconstructionStatus> | undefined = preflight?.propStatusPromise;
  const ensurePropEngine = async (): Promise<void> => {
    if (!isStaticPropEngine(propEngine)) return;
    signal.throwIfAborted();
    const pending = propStatusPromise ?? fetchPropReconstructionStatus(call, signal);
    propStatusPromise = pending;
    try {
      await assertPropEngineStatus(propEngine, pending, signal);
    } catch (err) {
      if (signal.aborted) {
        propStatusPromise = undefined;
        signal.throwIfAborted();
      }
      let statusFetchFailed = false;
      try {
        await pending;
      } catch {
        statusFetchFailed = true;
      }
      if (statusFetchFailed) propStatusPromise = undefined;
      throw err;
    }
  };
  let markSceneRefReady = () => {};
  const sceneRefReady = new Promise<void>((resolve) => {
    markSceneRefReady = resolve;
  });

  // 素材库、模型库与工程写入共用串行队列；读改写周期不重叠，取消后排队任务不再落盘。
  const saveAsset = (asset: LibraryAsset): Promise<Library> =>
    serializeStudioWrite(async () => {
      signal.throwIfAborted();
      const raw = await call<unknown>('library.save.one', { revision: lib.revision, asset }, { signal });
      lib = LibrarySchema.parse(raw);
      return lib;
    });

  const commitProject = (label: string): Promise<void> =>
    serializeStudioWrite(async () => {
      signal.throwIfAborted();
      if (!sceneAsset) return;
      const bound = bindStageShots(current, sceneAsset, orderedCast());
      if (bound === current) return;
      const saved = await persistProject(bound, label);
      signal.throwIfAborted();
      current = saved;
    });

  let stopLaunching = false;
  let abortFailure: unknown;
  // 同一筹备任务内本机静态重建串行执行（服务端同一根目录不允许并发）；其它场景/生图仍可并行。
  let reconstructTail: Promise<void> = Promise.resolve();
  let reconstructFailed = false;
  let reconstructFailure: unknown;
  const serializeReconstruct = <T>(task: () => Promise<T>): Promise<T> => {
    const previous = reconstructTail;
    let release!: () => void;
    reconstructTail = new Promise<void>((resolve) => { release = resolve; });
    return (async () => {
      await previous;
      try {
        signal.throwIfAborted();
        if (reconstructFailed) throw reconstructFailure;
        if (stopLaunching || abortFailure !== undefined) {
          throw new Error('同批次筹备已中止，不启动排队中的本机道具重建请求。');
        }
        try {
          return await task();
        } catch (err) {
          reconstructFailed = true;
          reconstructFailure = err;
          throw err;
        }
      } finally {
        release();
      }
    })();
  };

  const prepareItem = async (item: StageBriefItem, castIndex: number): Promise<void> => {
    signal.throwIfAborted();
    const isScene = item.role === 'scene';
    const singlePerson = singlePortrait && item.role === 'person';
    const detail = isScene ? sceneDetail : modelDetail;
    // 精确匹配「名称+类别+精细度+范围」直接复用；仅精细度不同则沿用同一资产 id 与参考图（换档重建，不报 DUPLICATE）。
    const exact = lib.assets.find((a) => stageAssetMatches(a, item, detail, scope));
    const existing = exact ?? lib.assets.find((a) => stageAssetIdentityMatches(a, item, scope));
    const keepModel = Boolean(exact);
    const assetId = existing?.id ?? crypto.randomUUID();
    const brief = summarize(item.brief, isScene ? assetLimits.scene : assetLimits.character, item.name);
    const existingChar = !isScene ? existing as CharacterAsset | undefined : undefined;
    let imageId = isScene
      ? (existing as SceneAsset | undefined)?.image?.id
      : propImageId(existingChar);
    let imageModel = isScene
      ? (existing as SceneAsset | undefined)?.image?.model
      : existingChar?.portrait?.model;
    let generatedImage = false;
    const staticProp = item.role === 'prop' && isStaticPropEngine(propEngine);
    const existingPropViews = item.role === 'prop' ? propReconstructionViewsOf(existingChar) : undefined;
    const existingPropQualified = item.role === 'prop' && propSheetQualified(existingChar, imageId);
    let propViews: PropReconstructionViews | undefined = staticProp && existingPropQualified ? existingPropViews : undefined;
    const exactHasModel = keepModel && Boolean(existing && !isScene && (item.role === 'prop'
      ? Boolean((existing as CharacterAsset).modelSrc || (existing as CharacterAsset).propReconstruction?.result?.src)
      : Boolean((existing as CharacterAsset).modelSrc || (existing as CharacterAsset).design?.src)));
    if (staticProp && !exactHasModel) await ensurePropEngine();
    if (staticProp && !exactHasModel && imageId && !existingPropQualified) {
      // 旧单张或旧三文件不冒充结构设计稿：重新生成一张结构设计稿再建模。
      imageId = undefined;
      imageModel = undefined;
      propViews = undefined;
    }

    if (!imageId) {
      const isPropItem = item.role === 'prop';
      const label = isScene ? '场景' : item.role === 'person' ? '人物' : '道具';
      const propBrief = `${item.name}：${item.brief}`;
      const prompt = isPropItem
        ? propStructureSheetPrompt(propBrief)
        : Array.from(stageDesignPrompt(item)).slice(0, 1500).join('');
      onStep(`正在生成${label}${isPropItem ? '结构设计稿' : '设计参考图'}「${item.name}」…`);
      const rawImg = await call<unknown>('media.image.generate', {
        ...(isPropItem ? { purpose: PROP_STRUCTURE_SHEET_PURPOSE } : {}),
        prompt,
        ...usageContext(project.id),
      }, { signal });
      signal.throwIfAborted();
      const img = ImageAssetSchema.parse(rawImg);
      imageId = img.id;
      imageModel = img.model;
      generatedImage = true;
      propViews = staticProp ? { sheet: imageId } : undefined;
      // 参考图先生成并立即落库：后续 3D 失败或取消后重试可复用该图，不重复计费。
      const partial: StageAsset = isScene
        ? {
            id: assetId,
            kind: 'scene',
            name: item.name,
            description: brief,
            color: (existing as SceneAsset | undefined)?.color ?? '#65dbc2',
            model: (existing as SceneAsset | undefined)?.model ?? 'city',
            series: scope,
            detail,
            ...(imageId ? { image: { id: imageId, model: imageModel ?? 'local', brief: summarize(item.brief, 180, item.name) } } : {}),
            ...(keepModel && (existing as SceneAsset | undefined)?.modelSrc ? { modelSrc: (existing as SceneAsset | undefined)!.modelSrc } : {}),
          }
        : {
            id: assetId,
            kind: 'character',
            name: item.name,
            description: brief,
            color: (existing as CharacterAsset | undefined)?.color ?? (item.role === 'prop' ? '#9c8b76' : '#ffb84a'),
            model: (existing as CharacterAsset | undefined)?.model ?? 'young',
            series: scope,
            detail,
            assetRole: item.role === 'person' ? 'person' : 'prop',
            ...(item.heightM !== undefined ? { heightM: item.heightM } : {}),
            ...((existing as CharacterAsset | undefined)?.voice ? { voice: (existing as CharacterAsset | undefined)!.voice! } : {}),
            ...(imageId ? { portrait: { id: imageId, model: imageModel ?? 'local', brief: summarize(item.brief, 180, item.name) } } : {}),
            ...(item.role === 'person' && keepModel && !singlePerson && existingChar?.design ? { design: existingChar.design } : {}),
            ...(staticProp && imageId ? { propReconstruction: { views: { sheet: imageId }, detail } } : {}),
            ...(item.role === 'person' && keepModel && existingChar?.modelSrc ? { modelSrc: existingChar.modelSrc } : {}),
          };
      await saveAsset(partial);
      signal.throwIfAborted();
      // 参考图落库后立即绑定到当前项目镜头，失败/重试可直接复用图且预估不重复计费。
      if (isScene) sceneAsset = partial as SceneAsset;
      else castSlots[castIndex] = partial as CharacterAsset;
      await commitProject(`设计参考图「${item.name}」`);
      if (isScene) markSceneRefReady();
    }

    signal.throwIfAborted();
    const reuse = lib.assets.find((a) => a.id === assetId);
    const reuseChar = !isScene ? reuse as CharacterAsset | undefined : undefined;
    const hasModel = keepModel && (isScene
      ? Boolean((reuse as SceneAsset | undefined)?.modelSrc)
      : item.role === 'prop'
        ? Boolean(reuseChar?.modelSrc || reuseChar?.propReconstruction?.result?.src)
        : Boolean(reuseChar?.modelSrc || reuseChar?.design?.src));
    if (hasModel && reuse) {
      if (staticProp) {
        const priorEngine = reuseChar?.propReconstruction?.result?.engine;
        const otherEngine = priorEngine && priorEngine !== propEngine
          ? `（已有模型来自「${propEngineTitle(priorEngine)}」，不改用、不删除本次所选「${propEngineTitle(propEngine)}」）`
          : '';
        onStep(`按既有资产复用道具「${item.name}」${otherEngine}：本次不重新解算结构设计稿，既有模型不视为本次结构设计稿解算结果；如需替换请在素材库编辑道具或检查点显式重建。`);
      }
      if (isScene) sceneAsset = reuse as SceneAsset;
      else {
        let existingChar = reuse as CharacterAsset;
        if (item.role === 'person' && !existingChar.voice) {
          const voice = voiceForBrief(`${item.name} ${item.brief}`);
          if (voice) {
            existingChar = { ...existingChar, voice };
            await saveAsset(existingChar);
            signal.throwIfAborted();
          }
        }
        castSlots[castIndex] = existingChar;
      }
      await commitProject(`复用 3D 资产「${item.name}」`);
      if (isScene) markSceneRefReady();
      return;
    }

    if (!generatedImage && imageId) {
      // 已有参考图（例如上次 3D 失败后重开）：先绑定并持久化到镜头，再发 3D 请求。
      if (isScene) sceneAsset = existing as SceneAsset;
      else if (existing) castSlots[castIndex] = existing as CharacterAsset;
      if (isScene) {
        await commitProject(`复用设计参考图「${item.name}」`);
        markSceneRefReady();
      }
    }
    if (!isScene) {
      // 对应参考图落库并绑定工程后才发该资产 3D 请求；等待场景参考图就绪不阻塞场景自身进入 3D。
      await sceneRefReady;
      signal.throwIfAborted();
      await commitProject(`设计参考图「${item.name}」`);
    }

    const builtResult: {
      modelSrc?: string;
      design?: CharacterAsset['design'];
      propReconstruction?: CharacterAsset['propReconstruction'];
    } = hasModel
      ? {
          modelSrc: isScene
            ? (reuse as SceneAsset).modelSrc
            : item.role === 'prop'
              ? reuseChar?.modelSrc ?? reuseChar?.propReconstruction?.result?.src
              : reuseChar?.modelSrc ?? reuseChar?.design?.src,
          design: item.role === 'person' ? reuseChar?.design : undefined,
          propReconstruction: item.role === 'prop' ? reuseChar?.propReconstruction : undefined,
        }
      : staticProp
        ? await (async () => {
            if (!imageId) throw new Error('本机道具结构稿建模需要结构设计稿，未生成或复用可用图片。');
            if (!propViews) throw new Error('缺少已记录的结构设计稿来源，未写入资产。');
            await ensurePropEngine();
            const heightM = propHeightOrDefault(item.heightM ?? existingChar?.heightM);
            onStep(`正在本机以「${propEngineTitle(propEngine)}」对道具「${item.name}」做结构稿建模（不调用付费模型）…`);
            const rec = await serializeReconstruct(() => reconstructPropMesh({ engine: propEngine, detail, heightM, views: propViews, call, signal }));
            const firstWarning = rec.warnings[0]?.trim().slice(0, 120);
            onStep(`道具「${item.name}」静态网格已生成（${rec.triangles} 三角面；回投 IoU 正 ${rec.iou.front.toFixed(2)} / 左 ${rec.iou.left.toFixed(2)} / 背 ${rec.iou.back.toFixed(2)}${rec.warnings.length > 0 ? `；提示 ${rec.warnings.length} 条${firstWarning ? `：${firstWarning}` : ''}` : ''}）。静态网格仅表示结构设计稿解算产物，不代表关节动作还原通过。`);
            return {
              modelSrc: rec.src,
              propReconstruction: { views: propViews, detail, result: rec },
            };
          })()
        : await buildModelFromImage({
          kind: isScene || item.role === 'prop' ? (isScene ? 'scene' : 'character') : 'character',
          name: item.name,
          ...(imageId ? { imageId } : {}),
          brief: item.brief,
          engine: isScene || item.role === 'prop' ? 'code' : 'character-rig',
          detail,
          subject: isScene ? 'scene' : item.role === 'prop' ? 'prop' : 'person',
          review: false,
          singlePortrait: singlePerson,
          series: scope,
          projectId: project.id,
          signal,
          onProgress: onStep,
          call,
        });
    signal.throwIfAborted();

    const voice = item.role === 'person'
      ? ((existing as CharacterAsset | undefined)?.voice ?? voiceForBrief(`${item.name} ${item.brief}`))
      : undefined;
    const finalAsset: StageAsset = isScene
      ? {
          id: assetId,
          kind: 'scene',
          name: item.name,
          description: brief,
          color: (reuse as SceneAsset | undefined)?.color ?? '#65dbc2',
          model: (reuse as SceneAsset | undefined)?.model ?? 'city',
          series: scope,
          detail,
          ...(imageId ? { image: { id: imageId, model: imageModel ?? 'local', brief: summarize(item.brief, 180, item.name) } } : {}),
          ...(builtResult.modelSrc ? { modelSrc: builtResult.modelSrc } : {}),
        }
      : {
          id: assetId,
          kind: 'character',
          name: item.name,
          description: brief,
          color: (reuse as CharacterAsset | undefined)?.color ?? (item.role === 'prop' ? '#9c8b76' : '#ffb84a'),
          model: (reuse as CharacterAsset | undefined)?.model ?? 'young',
          series: scope,
          detail,
          assetRole: item.role === 'person' ? 'person' : 'prop',
          ...(item.heightM !== undefined ? { heightM: item.heightM } : {}),
          ...(voice ? { voice } : {}),
          ...(imageId ? { portrait: { id: imageId, model: imageModel ?? 'local', brief: summarize(item.brief, 180, item.name) } } : {}),
          ...(item.role === 'person'
            ? singlePerson
              ? {}
              : builtResult.design
                ? { design: builtResult.design }
                : keepModel && reuseChar?.design
                  ? { design: reuseChar.design }
                  : {}
            : {}),
          ...(item.role === 'prop' && builtResult.propReconstruction ? { propReconstruction: builtResult.propReconstruction } : {}),
          ...(builtResult.modelSrc ? { modelSrc: builtResult.modelSrc } : {}),
        };
    await saveAsset(finalAsset);
    signal.throwIfAborted();
    if (isScene) sceneAsset = finalAsset as SceneAsset;
    else castSlots[castIndex] = finalAsset as CharacterAsset;
    await commitProject(`3D ${item.role === 'scene' ? '场景' : item.role === 'person' ? '人物' : '道具'}「${item.name}」`);
  };

  // 本机静态道具引擎：开始阶段先只读检查一次状态，不可用/不合格时在发起任何生图或建模前明确阻止。
  if (isStaticPropEngine(propEngine) && staticPropNeedsReconstruction(lib, castItems, modelDetail, scope)) {
    await ensurePropEngine();
  }

  const castJobs = castItems.map((item, castIndex) => ({ item, castIndex }));
  // 场景与道具优先占用并发槽，使 M4 长请求重叠；输出仍按简报原顺序槽位归并。
  const jobs = [
    { item: sceneItem, castIndex: -1 },
    ...castJobs.filter(({ item }) => item.role === 'prop'),
    ...castJobs.filter(({ item }) => item.role === 'person'),
  ];
  const failures: Array<{ index: number; error: unknown }> = [];
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      if (signal.aborted || stopLaunching || abortFailure !== undefined) return;
      const index = cursor;
      cursor += 1;
      const job = jobs[index];
      if (!job) return;
      try {
        await prepareItem(job.item, job.castIndex);
        if (job.castIndex === -1) markSceneRefReady();
      } catch (err) {
        if (job.castIndex === -1) markSceneRefReady();
        if (signal.aborted || isAbortFailure(err)) {
          abortFailure ??= err;
          stopLaunching = true;
          return;
        }
        failures.push({ index, error: err });
        stopLaunching = true;
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(STAGE_PREP_CONCURRENCY, jobs.length) }, () => worker()));
  if (signal.aborted) signal.throwIfAborted();
  if (abortFailure !== undefined) {
    if (isAbortFailure(abortFailure)) throw abortFailure;
    signal.throwIfAborted();
    throw abortFailure;
  }
  await commitProject('归并 3D 布景资产');
  if (signal.aborted) signal.throwIfAborted();
  if (failures.length > 0) {
    failures.sort((a, b) => a.index - b.index);
    throw failures[0]!.error;
  }
  return current;
}

/**
 * 固化自动化前置筹备流水线：
 * 1) 歌词自动生歌（MV 模式）；
 * 2) 场景/产品概念生图 -> 3D 复现（Sculta CAD / AI 场景图 3D / Tripo）并入库绑定；
 * 3) 主角/人物定妆生图 -> 3D 骨骼人物复现（126 格拟合 / Tripo）并入库绑定。
 * 每一步完成后即时持久化，确保中途停止后重跑可续接不浪费额度。
 */
export async function runAutoWorkflowPrep(
  project: Project,
  options: StageWorkflowOptions,
  signal: AbortSignal,
  onStep: (label: string) => void,
  persistProject: (next: Project, label: string) => Promise<Project>,
  call: typeof rpc = rpc,
): Promise<Project> {
  let current = isStageWorkflow(options) ? applyUnifiedStageShots(project, options) : project;
  signal.throwIfAborted();

  // 统一 3D 布景的静态道具引擎预检必须先于任何音乐/生图/生成；已建模资产按资产复用，不要求本机引擎可用。
  let staticPreflight: StaticPropPreflight | undefined;
  if (isStageWorkflow(options)) {
    const propEngine = resolvePropModelEngine(options.propEngine);
    const stageItems = parseStageBrief(options.stageBrief ?? '');
    const castItems = stageItems.filter((item) => item.role !== 'scene');
    if (isStaticPropEngine(propEngine) && castItems.some((item) => item.role === 'prop')) {
      onStep('读取素材库与 3D 引擎状态…');
      const lib: Library = LibrarySchema.parse(await call<unknown>('library.list.all', {}, { signal }));
      const scope = stageScopeKey(current, options);
      const modelDetail = stageDetailOf(options.modelDetail);
      let propStatusPromise: Promise<PropReconstructionStatus> | undefined;
      if (staticPropNeedsReconstruction(lib, castItems, modelDetail, scope)) {
        propStatusPromise = fetchPropReconstructionStatus(call, signal);
        await assertPropEngineStatus(propEngine, propStatusPromise, signal);
      }
      staticPreflight = { lib, ...(propStatusPromise ? { propStatusPromise } : {}) };
    }
  }

  // 1. Optional auto-music generation (e.g. MV lyrics -> ACE-Step 1.5 / MiniMax / MCODE)
  if (options.autoMusic && !current.sounds?.some((s) => s.kind === 'music')) {
    current = await generateAutoSong(current, options, signal, onStep, call);
    current = await persistProject(current, '自动生歌');
    signal.throwIfAborted();
  }

  // 统一 3D 布景：直接按设定文本准备场景/人物/道具并全镜绑定，不依赖脚本文稿抽取
  if (isStageWorkflow(options)) {
    return runUnifiedStagePrep(current, options, signal, onStep, persistProject, call, staticPreflight);
  }

  // Only run 3D concept-image -> 3D reconstruction when the project actually has 3D shots
  if (!current.shots.some((s) => s.form === 'animation')) return current;

  const prep = extractScriptPrep(options.scriptText);
  if (prep.scenes.length === 0 && prep.characters.length === 0) return current;

  const mode = PRODUCTION_MODES[options.modeId];
  const sceneEngine = options.sceneEngine ?? mode.sceneEngine;
  const charEngine = options.characterEngine ?? mode.characterEngine;
  const makeImgFirst = options.generateConceptImageFirst ?? mode.generateConceptImageFirst;
  const seriesClean = options.seriesName?.trim()
    ? Array.from(options.seriesName.trim()).slice(0, 40).join('')
    : current.series?.name;

  onStep('读取素材库与 3D 引擎状态…');
  let lib: Library = LibrarySchema.parse(await call<unknown>('library.list.all', {}, { signal }));
  const tripoStatus: TripoStatus = sceneEngine === 'tripo' || charEngine === 'tripo'
    ? await call<TripoStatus>('tripo.status', {}, { signal }).catch((): TripoStatus => ({ configured: false, region: 'ov', source: 'none' }))
    : { configured: false, region: 'ov', source: 'none' };

  const sceneMap = new Map<string, SceneAsset>();
  const charMap = new Map<string, CharacterAsset>();

  const scopeKey = seriesClean ?? '';
  // 2. Scenes / Products: Concept Image -> 3D Reconstruction (shared within the same series pool)
  for (const sc of prep.scenes) {
    signal.throwIfAborted();
    const existing = lib.assets.find((a): a is SceneAsset => a.kind === 'scene' && a.name === sc.name && (a.series ?? '') === scopeKey);
    if (existing?.modelSrc) {
      sceneMap.set(sc.key, existing);
      continue;
    }

    let imageId = existing?.image?.id;
    let imageModel = existing?.image?.model;
    if (makeImgFirst && !imageId) {
      onStep(`正在根据文稿生成概念图「${sc.name}」…`);
      const productSheet = options.modeId === 'product-3d-cad';
      const prompt = productSheet
        ? propStructureSheetPrompt(`${sc.name}：${sc.brief}`)
        : `宽屏 16:9 影视舞台场景概念设定图，纯场景空镜无人物、纯色干净背景、结构清晰、保持场景原有比例与空间关系；无文字水印、无尺寸标注线、无标尺箭头、无杂乱参考面板拼贴：${sc.name}，${sc.brief}`;
      const rawImg = await call<unknown>('media.image.generate', {
        ...(productSheet ? { purpose: PROP_STRUCTURE_SHEET_PURPOSE } : {}),
        prompt: productSheet ? prompt : Array.from(prompt).slice(0, 1500).join(''),
        ...usageContext(current.id),
      }, { signal });
      const img = ImageAssetSchema.parse(rawImg);
      imageId = img.id;
      imageModel = img.model;
    }

    let modelSrc = existing?.modelSrc;
    let usedEngine = sceneEngine;
    try {
      const built = await buildModelFromImage({
        kind: 'scene',
        name: sc.name,
        ...(imageId ? { imageId } : {}),
        brief: sc.brief,
        engine: usedEngine,
        ...(seriesClean ? { series: seriesClean } : {}),
        region: tripoStatus.region,
        projectId: current.id,
        signal,
        onProgress: onStep,
      });
      modelSrc = built.modelSrc;
    } catch (err) {
      // If sculta binary is missing on host, fall back gracefully to AI Scene-Graph 3D
      if (usedEngine === 'sculta' && err instanceof Error && /未安装 Sculta|ENGINE_UNAVAILABLE/.test(err.message)) {
        usedEngine = 'code';
        const fallbackBuilt = await buildModelFromImage({
          kind: 'scene',
          name: sc.name,
          ...(imageId ? { imageId } : {}),
          brief: sc.brief,
          engine: 'code',
          ...(seriesClean ? { series: seriesClean } : {}),
          projectId: current.id,
          signal,
          onProgress: onStep,
          call,
        });
        modelSrc = fallbackBuilt.modelSrc;
      } else {
        throw err;
      }
    }

    const isExistingCustom = Boolean(existing && !builtinAssets.some((b) => b.id === existing.id));
    const asset: SceneAsset = {
      id: isExistingCustom && existing ? existing.id : crypto.randomUUID(),
      kind: 'scene',
      name: Array.from(sc.name).slice(0, assetLimits.name).join('') || '场景',
      description: summarize(sc.brief, assetLimits.scene, sc.name),
      color: existing?.color ?? '#65dbc2',
      model: existing?.model ?? 'city',
      ...(seriesClean ? { series: seriesClean } : existing?.series ? { series: existing.series } : {}),
      ...(imageId ? { image: { id: imageId, model: imageModel ?? 'local', brief: summarize(sc.brief, 180, sc.name) } } : {}),
      ...(modelSrc ? { modelSrc } : {}),
    };
    lib = LibrarySchema.parse(await call<unknown>('library.save.one', { revision: lib.revision, asset }, { signal }));
    sceneMap.set(sc.key, asset);
    current = bindAssetsToShots(current, prep, sceneMap, charMap);
    current = await persistProject(current, `3D 场景「${sc.name}」`);
  }

  // 3. Characters / MV Lead Singer: Portrait Image -> 3D Rigged Character (shared within the same series pool)
  for (const ch of prep.characters) {
    signal.throwIfAborted();
    const existing = lib.assets.find((a): a is CharacterAsset => a.kind === 'character' && a.name === ch.name && (a.series ?? '') === scopeKey);
    if (existing?.modelSrc || existing?.design?.src) {
      charMap.set(ch.name, existing);
      continue;
    }

    let portraitId = existing?.portrait?.id ?? existing?.design?.sheet;
    let portraitModel = existing?.portrait?.model;
    if (makeImgFirst && !portraitId) {
      onStep(`正在根据歌词/剧本生成主角定妆图「${ch.name}」…`);
      const prompt = `宽屏 16:9 影视人物单张正面全身标准定妆照，单人正视站立、全身完整入画、姿态自然、纯色干净背景、光线干净清晰、五官立体、服装完整、保持人物原有比例与设计特征；无文字水印、无尺寸标注线、无标尺箭头、无多视角或多视图参考面板拼贴：${ch.name}，${ch.brief}`;
      const rawImg = await call<unknown>('media.image.generate', {
        prompt: Array.from(prompt).slice(0, 1500).join(''),
        ...usageContext(current.id),
      }, { signal });
      const img = ImageAssetSchema.parse(rawImg);
      portraitId = img.id;
      portraitModel = img.model;
    }

    const built = await buildModelFromImage({
      kind: 'character',
      name: ch.name,
      ...(portraitId ? { imageId: portraitId } : {}),
      brief: ch.brief,
      engine: charEngine === 'tripo' && !tripoStatus.configured ? 'character-rig' : charEngine,
      ...(seriesClean ? { series: seriesClean } : {}),
      region: tripoStatus.region,
      projectId: current.id,
      signal,
      onProgress: onStep,
    });

    const isExistingCustom = Boolean(existing && !builtinAssets.some((b) => b.id === existing.id));
    const asset: CharacterAsset = {
      id: isExistingCustom && existing ? existing.id : crypto.randomUUID(),
      kind: 'character',
      name: Array.from(ch.name).slice(0, assetLimits.name).join('') || '角色',
      description: summarize(ch.brief, assetLimits.character, ch.name),
      color: existing?.color ?? '#ffb84a',
      model: existing?.model ?? 'young',
      ...(seriesClean ? { series: seriesClean } : existing?.series ? { series: existing.series } : {}),
      ...(existing?.voice ? { voice: existing.voice } : {}),
      ...(portraitId && !built.design ? { portrait: { id: portraitId, model: portraitModel ?? 'local', brief: summarize(ch.brief, 180, ch.name) } } : {}),
      ...(built.design ? { design: built.design } : existing?.design ? { design: existing.design } : {}),
      ...(built.modelSrc ? { modelSrc: built.modelSrc } : {}),
    };
    lib = LibrarySchema.parse(await call<unknown>('library.save.one', { revision: lib.revision, asset }, { signal }));
    charMap.set(ch.name, asset);
    current = bindAssetsToShots(current, prep, sceneMap, charMap);
    current = await persistProject(current, `3D 角色「${ch.name}」`);
  }

  return bindAssetsToShots(current, prep, sceneMap, charMap);
}
