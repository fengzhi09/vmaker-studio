import {
  AnimationAssetSchema,
  estimateWorkflowPrepCalls,
  FPS,
  ImageAssetSchema,
  PRODUCTION_MODES,
  ProjectSchema,
  totalFrames,
  VoiceAssetSchema,
  voiceState,
  type Project,
  type Shot,
  type VoiceAsset,
} from '@vmaker/shared';
import { animationLook, animationParams, attachVisual, attachVoice, defaultPrompt, missingVisual, videoPrompt } from './generation';
import { runAutoWorkflowPrep } from './autoPrep';
import { rpc } from './rpc';
import { usageContext } from './usage';
import { allCharacters, characterReferenceIds, imageParams } from './cinemaPrompt';
import { planVideoConsistency, prepareVideoFirstFrame } from './videoConsistency';
import { isStaticPropEngine, propImageId, propSheetQualified, resolvePropModelEngine } from './propReconstruction';
import {
  alignProjectDuration,
  applyUnifiedStageShots,
  isSinglePortrait,
  isStageWorkflow,
  parseStageBrief,
  stageAssetMatches,
  stageDetailOf,
  stageScopeKey,
  targetSecondsOf,
  type StageWorkflowOptions,
} from './stageBrief';

const DEFAULT_VOICE = 'male-qn-qingse';
const DEFAULT_SPEED = 1;
/** 统一 3D 布景并发上限：服务端 MAX_AI_CONCURRENCY=4，前端取 2 以缩短等待并保留本地渲染余量。 */
export const UNIFIED_STAGE_CONCURRENCY = 2;

/** 仅在统一 3D 布景工作流且显式 autoExport === true 时允许完成后自动导出。 */
export function autoExportEnabled(workflow?: StageWorkflowOptions): boolean {
  return Boolean(workflow && isStageWorkflow(workflow) && (workflow as { autoExport?: unknown }).autoExport === true);
}

export type NativeMp4Export = { url: string; frames: number };

/** 仅调用现有网页原生导出 RPC（本机画面 + 本机音频）：显式排队本机渲染、静音关闭、AI 付费混音关闭、不修改工程时间线。 */
export async function exportNativeMp4(
  project: Project,
  signal: AbortSignal,
  onProgress: (done: number, total: number) => void,
  request: typeof rpc = rpc,
  onQueue?: (position: number | null) => void,
): Promise<NativeMp4Export> {
  if (signal.aborted) {
    const err = new Error('请求已取消');
    err.name = 'AbortError';
    throw err;
  }
  const snapshot = JSON.parse(JSON.stringify(project)) as Project;
  const raw = await request<unknown>('media.render.mp4', { project: snapshot, queue: true }, {
    signal,
    onProgress: (done, total) => {
      if (!signal.aborted) onProgress(done, total);
    },
    onQueue: (position) => {
      if (!signal.aborted) onQueue?.(position);
    },
  });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('导出结果无效：服务端未返回本机 MP4 地址');
  }
  const result = raw as Record<string, unknown>;
  const url = typeof result.url === 'string' ? result.url.trim() : '';
  if (!url.startsWith('/exports/') || url.includes('..') || !url.endsWith('.mp4')) {
    throw new Error('导出结果无效：服务端未返回有效的本机 MP4 下载地址');
  }
  const frames = typeof result.frames === 'number' && Number.isInteger(result.frames) && result.frames > 0
    ? result.frames
    : null;
  if (frames === null) throw new Error('导出结果无效：缺少有效的成片帧数');
  return { url, frames };
}
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;

type AiStatus = { image: string; tts: string; reason: string; video?: string };

function voiceForShot(shot: Shot): { voice: string; speed: number } {
  const bound = allCharacters(shot.cinema);
  const speaker = shot.speaker?.trim();
  if (speaker) {
    const matched = bound.find((c) => c.name === speaker && c.voice);
    if (matched?.voice) return { voice: matched.voice, speed: matched.speed ?? DEFAULT_SPEED };
  }
  const primary = bound.find((c) => c.voice);
  if (primary?.voice) return { voice: primary.voice, speed: primary.speed ?? DEFAULT_SPEED };
  return { voice: DEFAULT_VOICE, speed: DEFAULT_SPEED };
}

function shouldSkipVoiceover(project: Project, workflow?: StageWorkflowOptions): boolean {
  if (workflow?.skipVoiceover !== undefined) return workflow.skipVoiceover;
  if (!workflow) return false;
  const mode = PRODUCTION_MODES[workflow.modeId];
  if (isStageWorkflow(workflow) && workflow.modeId === 'mv-3d-auto') return true;
  return mode.skipVoiceWhenMusicBound && (Boolean(workflow.autoMusic) || Boolean(project.sounds?.some((s) => s.kind === 'music')));
}

/** 剧集类模式无 speaker 的镜头不朗读动作描述；MV 不另配音。 */
function voiceAllowed(shot: Shot, workflow: StageWorkflowOptions | undefined, skipVoice: boolean): boolean {
  if (skipVoice) return false;
  if (workflow?.modeId === 'mv-3d-auto') return false;
  if (!shot.speaker && workflow?.modeId === 'story-3d-stage') return false;
  return true;
}

/** 统一 3D 布景的事前调用预估：与实际资产准备一一对应（同名同类别同精细度复用）。 */
function estimateStagePrep(project: Project, workflow: StageWorkflowOptions) {
  const items = parseStageBrief(workflow.stageBrief ?? '');
  const sceneDetail = stageDetailOf(workflow.sceneDetail);
  const modelDetail = stageDetailOf(workflow.modelDetail);
  const singlePortrait = isSinglePortrait(workflow);
  const propEngine = resolvePropModelEngine(workflow.propEngine);
  const scope = stageScopeKey(project, workflow);
  let sceneImageCalls = 0;
  let scene3dCalls = 0;
  let charImageCalls = 0;
  let charDesignImageCalls = 0;
  let char3dCalls = 0;
  type AnyAsset = NonNullable<NonNullable<Project['shots'][number]['cinema']>['sceneAsset']>
    | NonNullable<NonNullable<NonNullable<Project['shots'][number]['cinema']>['characterAssets']>[number]>;
  const bound = new Map<string, AnyAsset>();
  for (const shot of project.shots) {
    const c = shot.cinema;
    if (!c) continue;
    if (c.sceneAsset) bound.set(c.sceneAsset.id, c.sceneAsset);
    for (const item of c.characterAssets ?? []) bound.set(item.id, item);
    if (c.characterAsset) bound.set(c.characterAsset.id, c.characterAsset);
  }
  const assets = [...bound.values()];
  for (const item of items) {
    const detail = item.role === 'scene' ? sceneDetail : modelDetail;
    const existing = assets.find((a) => stageAssetMatches(a, item, detail, scope));
    if (item.role === 'scene') {
      const sc = existing && existing.kind === 'scene' ? existing : undefined;
      if (!sc?.image?.id) sceneImageCalls += 1;
      if (!sc?.modelSrc) scene3dCalls += 1;
    } else {
      const ch = existing && existing.kind === 'character' ? existing : undefined;
      const modeled = item.role === 'prop'
        ? Boolean(ch?.modelSrc || ch?.propReconstruction?.result?.src)
        : Boolean(ch?.modelSrc || ch?.design?.src);
      const staticProp = item.role === 'prop' && isStaticPropEngine(propEngine);
      // 本机静态道具：精确命中且已有模型按资产复用；否则旧单张/旧三文件需重出结构设计稿，已记录结构设计稿来源则复用图片。
      const hasSheet = staticProp
        ? (Boolean(existing) && modeled) || propSheetQualified(ch)
        : item.role === 'prop'
          ? Boolean(propImageId(ch))
          : Boolean(ch?.portrait?.id || ch?.design?.sheet);
      if (!hasSheet) charImageCalls += 1;
      // 126 格多视角贴图只对未建模人物触发 character.design.one；单张定妆图本机拟合与道具不调用。
      if (item.role === 'person' && !singlePortrait && !modeled) charDesignImageCalls += 1;
      if (!modeled) char3dCalls += 1;
    }
  }
  return { sceneImageCalls, scene3dCalls, charImageCalls, charDesignImageCalls, char3dCalls };
}

export function planAutomatic(input: Project, workflow?: StageWorkflowOptions) {
  const project = isStageWorkflow(workflow) ? applyUnifiedStageShots(input, workflow) : input;
  let animations = 0;
  let videos = 0;
  let images = 0;
  let voices = 0;
  const skipVoice = shouldSkipVoiceover(project, workflow);
  const videoIndices: number[] = [];
  for (let i = 0; i < project.shots.length; i += 1) {
    const shot = project.shots[i];
    const visual = missingVisual(shot);
    if (visual === 'animation') animations += 1;
    if (visual === 'video') {
      videos += 1;
      videoIndices.push(i);
    }
    if (visual === 'image') images += 1;
    if (voiceAllowed(shot, workflow, skipVoice)) {
      const state = voiceState(shot);
      if (state === 'none' || state === 'stale') voices += 1;
    }
  }
  const videoPlan = videoIndices.length > 0 ? planVideoConsistency(project.shots, videoIndices) : undefined;
  const prep = workflow && isStageWorkflow(workflow)
    ? {
        musicCalls: workflow.autoMusic && !(project.sounds?.some((s) => s.kind === 'music')) ? 1 : 0,
        ...estimateStagePrep(project, workflow),
      }
    : { ...estimateWorkflowPrepCalls(project, workflow), charDesignImageCalls: 0 };
  const prepImageCalls = prep.sceneImageCalls + prep.charImageCalls + prep.charDesignImageCalls;
  return {
    images,
    animations,
    voices,
    ...(prep.musicCalls > 0 ? { music: prep.musicCalls } : {}),
    ...(prepImageCalls > 0 ? { prepImages: prepImageCalls } : {}),
    ...(prep.scene3dCalls + prep.char3dCalls > 0 ? { prep3d: prep.scene3dCalls + prep.char3dCalls } : {}),
    ...(videos > 0 ? { videos } : {}),
    ...(videoPlan && videoPlan.totalImageCalls > 0
      ? {
        videoCharRefs: videoPlan.charRefCalls,
        videoKeyframes: videoPlan.keyframeCalls,
        videoPrepImages: videoPlan.totalImageCalls,
      }
      : {}),
  };
}

/** 统计可免费本地延长的过短配音镜头数（不调用模型）。 */
export function planExtensions(project: Project): number {
  return project.shots.filter((shot) => voiceState(shot) === 'short').length;
}

function errorDetail(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  const text = String(err ?? '').trim();
  return text || '未知错误';
}

function zodDetail(error: { issues: Array<{ message: string }> }): string {
  const first = error.issues[0];
  return first?.message || '数据格式无效';
}

function findShot(project: Project, id: string): Shot {
  const shot = project.shots.find((item) => item.id === id);
  if (!shot) throw new Error('未找到目标镜头，请刷新工程后重试');
  return shot;
}

/** 自动补齐的生图提示词：只读当前上片标题和正文，不带入未确认草稿。 */
export function imagePrompt(shot: Shot, previous?: Shot): string {
  return defaultPrompt({ ...shot, draft: shot.placed }, previous);
}

function extendShotForShortVoice(project: Project, shotId: string): Project {
  const shot = findShot(project, shotId);
  const voice = shot.voice;
  if (!voice || voice.frames <= shot.frames) return project;
  return attachVoice(project, shotId, voice);
}

function readStatus(raw: unknown): AiStatus {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('AI 服务状态返回格式无效');
  }
  const data = raw as Record<string, unknown>;
  const readModel = (value: unknown, label: string): string => {
    if (typeof value !== 'string') throw new Error('AI 服务状态缺少' + label);
    const trimmed = value.trim();
    if (!trimmed) return '';
    if (!MODEL_RE.test(trimmed)) throw new Error('AI 服务状态中的' + label + '格式无效');
    return trimmed;
  };
  const reason = typeof data.reason === 'string' ? data.reason.trim() : '';
  const video = typeof data.video === 'string' ? data.video.trim() : undefined;
  return {
    image: readModel(data.image, '图片模型'),
    tts: readModel(data.tts, '语音模型'),
    reason,
    ...(video !== undefined ? { video } : {}),
  };
}

function parseSavedProject(raw: unknown): Project | null {
  let candidate: unknown = raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    if (!('shots' in record) && 'project' in record) candidate = record.project;
  }
  const parsed = ProjectSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/** 校验保存返回：必须是同一工程且版本号严格递增。 */
export function validateSavedProject(raw: unknown, project: Project): Project {
  const saved = parseSavedProject(raw);
  if (!saved) throw new Error('服务端返回的工程数据无效');
  if (saved.id !== project.id) throw new Error('返回的工程与当前工程不一致');
  if (saved.revision <= project.revision) throw new Error('返回的版本号无效');
  return saved;
}

async function persist(
  project: Project,
  label: string,
  onProject: (p: Project, saved: boolean) => void,
  call: typeof rpc,
): Promise<Project> {
  onProject(project, false);
  let raw: unknown;
  try {
    raw = await call<unknown>('project.save.one', { project });
  } catch (err) {
    throw new Error(label + '保存失败：' + errorDetail(err));
  }
  let saved: Project;
  try {
    saved = validateSavedProject(raw, project);
  } catch (err) {
    throw new Error(label + '保存失败：' + errorDetail(err));
  }
  onProject(saved, true);
  return saved;
}

export async function runAutomatic(
  project: Project,
  signal: AbortSignal,
  onStep: (label: string) => void,
  onProject: (p: Project, saved: boolean) => void,
  request: typeof rpc = rpc,
  workflow?: StageWorkflowOptions,
  onCheckpoint?: (readyProject: Project) => Promise<Project | 'stop'>,
): Promise<Project> {
  const call = request;
  if (workflow && isStageWorkflow(workflow)) parseStageBrief(workflow.stageBrief ?? '');
  const staged = isStageWorkflow(workflow) ? applyUnifiedStageShots(project, workflow) : project;
  const plan = planAutomatic(staged, workflow);
  let current = staged;
  if (signal.aborted) return current;

  const appearance = animationLook(current.shots.filter(s => missingVisual(s) === 'animation'));
  const needsImage = plan.images > 0 || (plan.videoPrepImages ?? 0) > 0 || (plan.prepImages ?? 0) > 0;
  const needsVideo = (plan.videos ?? 0) > 0;
  if (needsImage || needsVideo || plan.voices > 0 || appearance.look) {
    onStep('检查 AI 模型绑定');
    if (signal.aborted) return current;
    let rawStatus: unknown;
    try {
      rawStatus = await call<unknown>('media.ai.status', appearance, { signal });
    } catch (err) {
      if (signal.aborted) return current;
      throw new Error('检查 AI 模型绑定失败：' + errorDetail(err));
    }
    if (signal.aborted) return current;
    const status = readStatus(rawStatus);
    if (needsVideo && status.video === '') {
      throw new Error('当前未配置 H3 / Hailuo 视频模型，请先在「设置 → 模型设置」填写 MiniMax API Key（未发起生图或扣费请求）');
    }
    if (needsImage && !status.image) {
      throw new Error('当前未绑定图片模型，无法自动生成概念图、人物参考图或分镜画面');
    }
    if (plan.voices > 0 && !status.tts) {
      throw new Error('当前未绑定语音模型，无法自动合成配音');
    }
  }

  if (workflow) {
    current = await runAutoWorkflowPrep(
      current,
      workflow,
      signal,
      onStep,
      (next, label) => persist(next, label, onProject, call),
      call,
    );
    if (signal.aborted) return current;
    const checkpointSec = workflow.checkpointSeconds ?? 15;
    if (onCheckpoint && checkpointSec > 0 && current.shots.some((s) => missingVisual(s) !== null)) {
      onStep('等待资产确认（超时自动继续）…');
      const verdict = await onCheckpoint(current);
      if (signal.aborted || verdict === 'stop') return current;
      current = verdict;
    }
  }

  const skipVoice = shouldSkipVoiceover(current, workflow);

  const unifiedParallel = Boolean(workflow && isStageWorkflow(workflow))
    && current.shots.every((shot) => {
      const visual = missingVisual(shot);
      return visual === null || visual === 'animation';
    });

  /** 统一 3D：按连续分镜分组（每组最多 2 镜），组内拍摄/配音并发，组间串行；保存统一排队。 */
  const shootUnifiedParallel = async (): Promise<void> => {
    let saveTail: Promise<void> = Promise.resolve();
    const queueSave = (label: string, apply: (project: Project) => Project): Promise<Project> => {
      const task = saveTail.then(async () => {
        const next = apply(current);
        if (next === current) return current;
        const saved = await persist(next, label, onProject, call);
        current = saved;
        return saved;
      });
      saveTail = task.then(() => undefined, () => undefined);
      return task;
    };
    const groupTitle = (from: number, to: number) => {
      const nums: number[] = [];
      for (let n = from; n < to; n += 1) nums.push(n + 1);
      return '第 ' + nums.join('、') + ' 镜';
    };
    const firstError = (errors: Array<{ index: number; error: Error }>): Error | undefined =>
      [...errors].sort((a, b) => a.index - b.index)[0]?.error;

    for (let i = 0; i < current.shots.length; i += UNIFIED_STAGE_CONCURRENCY) {
      if (signal.aborted) return;
      const groupEnd = Math.min(i + UNIFIED_STAGE_CONCURRENCY, current.shots.length);
      const base = current;
      const visualErrors: Array<{ index: number; error: Error }> = [];
      const visualJobs: Array<Promise<void>> = [];
      for (let j = i; j < groupEnd; j += 1) {
        const target = base.shots[j]!;
        if (missingVisual(target) !== 'animation') continue;
        const shotId = target.id;
        visualJobs.push((async () => {
          const label = '第 ' + (j + 1) + ' 镜';
          let raw: unknown;
          try {
            // 同组第二镜的上一镜连续性只读取 cinema/end/reference/assets（首镜生成只改 placed.animation），
            // 故使用组起始快照与逐镜串行等价；组间串行保证后续组看到前面全部结果。
            raw = await call<unknown>('media.animation.generate', {
              ...animationParams(target, target.placed, base.shots[j - 1]), ...usageContext(base.id, j, target.id),
            }, { signal });
          } catch (err) {
            if (!signal.aborted) visualErrors.push({ index: j, error: new Error(label + '生成动画失败：' + errorDetail(err)) });
            return;
          }
          if (signal.aborted) return;
          const parsed = AnimationAssetSchema.safeParse(raw);
          if (!parsed.success) {
            visualErrors.push({ index: j, error: new Error(label + '动画结果无效：' + zodDetail(parsed.error)) });
            return;
          }
          try {
            await queueSave(label, (project) => attachVisual(project, shotId, { animation: parsed.data }, 'automatic'));
          } catch (err) {
            if (!signal.aborted) visualErrors.push({ index: j, error: err instanceof Error ? err : new Error(label + '保存失败：' + errorDetail(err)) });
          }
        })());
      }
      if (visualJobs.length > 0) {
        onStep(groupTitle(i, groupEnd) + '：并行拍摄 3D 画面（最多 ' + UNIFIED_STAGE_CONCURRENCY + ' 路并发）');
        await Promise.allSettled(visualJobs);
      }
      if (signal.aborted) return;
      const visualError = firstError(visualErrors);
      if (visualError) throw visualError;

      const voiceBase = current;
      const voiceErrors: Array<{ index: number; error: Error }> = [];
      const voiceJobs: Array<Promise<void>> = [];
      let hasVoiceGenerate = false;
      for (let j = i; j < groupEnd; j += 1) {
        const target = voiceBase.shots[j]!;
        if (!voiceAllowed(target, workflow, skipVoice)) continue;
        const label = '第 ' + (j + 1) + ' 镜';
        const state = voiceState(target);
        if (state === 'short') {
          voiceJobs.push((async () => {
            try {
              await queueSave(label, (project) => extendShotForShortVoice(project, target.id));
            } catch (err) {
              if (!signal.aborted) voiceErrors.push({ index: j, error: err instanceof Error ? err : new Error(label + '保存失败：' + errorDetail(err)) });
            }
          })());
        } else if (state === 'none' || state === 'stale') {
          hasVoiceGenerate = true;
          const { voice, speed } = voiceForShot(target);
          voiceJobs.push((async () => {
            let rawVoice: unknown;
            try {
              rawVoice = await call<unknown>(
                'media.voice.generate',
                { text: target.placed.caption, voice, speed, ...usageContext(voiceBase.id, j) },
                { signal },
              );
            } catch (err) {
              if (!signal.aborted) voiceErrors.push({ index: j, error: new Error(label + '合成配音失败：' + errorDetail(err)) });
              return;
            }
            if (signal.aborted) return;
            const parsedVoice = VoiceAssetSchema.safeParse(rawVoice);
            if (!parsedVoice.success) {
              voiceErrors.push({ index: j, error: new Error(label + '配音结果无效：' + zodDetail(parsedVoice.error)) });
              return;
            }
            try {
              await queueSave(label, (project) => attachVoice(project, target.id, parsedVoice.data));
            } catch (err) {
              if (!signal.aborted) voiceErrors.push({ index: j, error: err instanceof Error ? err : new Error(label + '保存失败：' + errorDetail(err)) });
            }
          })());
        }
      }
      if (voiceJobs.length > 0) {
        onStep(groupTitle(i, groupEnd) + (hasVoiceGenerate
          ? '：并行合成配音（最多 ' + UNIFIED_STAGE_CONCURRENCY + ' 路并发）'
          : '：延长镜头时长以匹配已有配音'));
        await Promise.allSettled(voiceJobs);
      }
      if (signal.aborted) return;
      const voiceError = firstError(voiceErrors);
      if (voiceError) throw voiceError;
    }
  };

  if (unifiedParallel) {
    await shootUnifiedParallel();
    if (signal.aborted) return current;
  } else {
    for (let i = 0; i < current.shots.length; i += 1) {
    if (signal.aborted) return current;
    const label = '第 ' + (i + 1) + ' 镜';
    const shotId = current.shots[i].id;

    const target = current.shots[i];
    const visual = missingVisual(target);
    if (visual === 'animation') {
      onStep(label + '：生成 3D 动画');
      if (signal.aborted) return current;
      let raw: unknown;
      try {
        raw = await call<unknown>('media.animation.generate', {
          ...animationParams(target, target.placed, current.shots[i - 1]), ...usageContext(current.id, i, target.id),
        }, { signal });
      } catch (err) {
        if (signal.aborted) return current;
        throw new Error(label + '生成动画失败：' + errorDetail(err));
      }
      if (signal.aborted) return current;
      const parsed = AnimationAssetSchema.safeParse(raw);
      if (!parsed.success) throw new Error(label + '动画结果无效：' + zodDetail(parsed.error));
      current = attachVisual(current, shotId, { animation: parsed.data }, 'automatic');
      current = await persist(current, label, onProject, call);
      if (signal.aborted) return current;
    } else if (visual === 'video') {
      let prepared: Awaited<ReturnType<typeof prepareVideoFirstFrame>>;
      try {
        prepared = await prepareVideoFirstFrame(current, i, signal, {
          usePlaced: true,
          call,
          onStep,
          syncLibrary: call === rpc,
          onProject: async (next, stage) => {
            if (stage === 'charRef') return await persist(next, label + '人物参考图', onProject, call);
            onProject(next, false);
            return next;
          },
        });
      } catch (err) {
        if (signal.aborted) return current;
        throw new Error(label + '生成人物参考图/首帧图失败：' + errorDetail(err));
      }
      current = prepared.project;
      if (signal.aborted) return current;
      const readyTarget = current.shots[i];
      onStep(label + (prepared.firstFrame ? '：基于首帧图调用视频模型生成视频' : '：H3 视频模型直出'));
      let raw: unknown;
      try {
        const prompt = videoPrompt(readyTarget, current.shots[i - 1], true);
        raw = await call<unknown>('media.video.generate', {
          prompt,
          frames: readyTarget.frames,
          ...(prepared.firstFrame ? { firstFrame: prepared.firstFrame } : {}),
          ...usageContext(current.id, i),
        }, { signal });
      } catch (err) {
        if (signal.aborted) return current;
        throw new Error(label + 'H3 视频直出失败：' + errorDetail(err));
      }
      if (signal.aborted) return current;
      const parsed = AnimationAssetSchema.safeParse(raw);
      if (!parsed.success) throw new Error(label + 'H3 视频结果无效：' + zodDetail(parsed.error));
      current = attachVisual(current, shotId, { animation: parsed.data }, 'automatic');
      current = await persist(current, label, onProject, call);
      if (signal.aborted) return current;
    } else if (visual === 'image') {
      onStep(label + '：生成图片');
      if (signal.aborted) return current;
      const prompt = imagePrompt(target, current.shots[i - 1]);
      let rawImage: unknown;
      try {
        const charRefs = characterReferenceIds(target.cinema);
        rawImage = await call<unknown>('media.image.generate', {
          ...imageParams(prompt, charRefs[0] ?? target.cinema?.reference, target.cinema?.sceneReference, charRefs),
          ...usageContext(current.id, i),
        }, { signal });
      } catch (err) {
        if (signal.aborted) return current;
        throw new Error(label + '生成图片失败：' + errorDetail(err));
      }
      if (signal.aborted) return current;
      const parsedImage = ImageAssetSchema.safeParse(rawImage);
      if (!parsedImage.success) {
        throw new Error(label + '图片结果无效：' + zodDetail(parsedImage.error));
      }
      current = attachVisual(current, shotId, { image: parsedImage.data }, 'automatic');
      current = await persist(current, label, onProject, call);
      if (signal.aborted) return current;
    }

    const shot = findShot(current, shotId);
    if (!voiceAllowed(shot, workflow, skipVoice)) continue;
    const state = voiceState(shot);
    if (state === 'short') {
      onStep(label + '：延长镜头时长以匹配已有配音');
      if (signal.aborted) return current;
      const extended = extendShotForShortVoice(current, shotId);
      if (extended !== current) {
        current = await persist(extended, label, onProject, call);
      }
      if (signal.aborted) return current;
    } else if (state === 'none' || state === 'stale') {
      onStep(label + '：合成配音');
      if (signal.aborted) return current;
      let rawVoice: unknown;
      const { voice, speed } = voiceForShot(shot);
      try {
        rawVoice = await call<unknown>(
          'media.voice.generate',
          { text: shot.placed.caption, voice, speed, ...usageContext(current.id, i) },
          { signal },
        );
      } catch (err) {
        if (signal.aborted) return current;
        throw new Error(label + '合成配音失败：' + errorDetail(err));
      }
      if (signal.aborted) return current;
      const parsedVoice = VoiceAssetSchema.safeParse(rawVoice);
      if (!parsedVoice.success) {
        throw new Error(label + '配音结果无效：' + zodDetail(parsedVoice.error));
      }
      current = attachVoice(current, shotId, parsedVoice.data);
      current = await persist(current, label, onProject, call);
      if (signal.aborted) return current;
    }
    }
  }
  if (signal.aborted) return current;
  // 精确时长对齐：先保证配音完整（不截断），再整体调整到目标秒数或歌曲时长。
  const targetSec = targetSecondsOf(workflow);
  const musicClip = current.sounds?.find((clip) => clip.kind === 'music');
  const targetFrames = targetSec !== undefined
    ? Math.round(targetSec * FPS)
    : musicClip?.frames;
  if (targetFrames !== undefined && targetFrames > 0 && targetFrames !== totalFrames(current.shots)) {
    const aligned = alignProjectDuration(current, targetFrames, Boolean(musicClip));
    if (aligned.warning) onStep(aligned.warning);
    const changed = aligned.project.shots.some((shot, i) => shot.frames !== current.shots[i]?.frames)
      || Boolean(aligned.project.sounds?.some((clip, i) => clip.frames !== current.sounds?.[i]?.frames))
      || (aligned.project.sounds?.length ?? 0) !== (current.sounds?.length ?? 0);
    current = changed ? await persist(aligned.project, '精确对齐时长', onProject, call) : aligned.project;
  }
  return current;
}
