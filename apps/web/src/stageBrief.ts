import {
  detailLevels,
  FPS,
  validateStageBrief,
  type AutoWorkflowOptions,
  type DetailLevel,
  type LibraryAsset,
  type Project,
  type Shot,
  type StageBriefItem,
} from '@vmaker/shared';

export {
  parseStageBrief,
  validateStageBrief,
  STAGE_BRIEF_DEFAULT_DETAIL,
  STAGE_BRIEF_DESCRIPTION_MAX as STAGE_MAX_BRIEF,
  STAGE_BRIEF_NAME_MAX as STAGE_MAX_NAME,
  STAGE_BRIEF_MAX_CHARS as STAGE_MAX_CHARS,
  STAGE_BRIEF_MAX_REST as STAGE_MAX_CAST,
  type StageBriefItem,
  type StageBriefRole,
} from '@vmaker/shared';

export const STAGE_DETAILS = detailLevels;
export type StageDetail = DetailLevel;
export const STAGE_DETAIL_LABELS: Record<StageDetail, string> = {
  low: '低',
  medium: '中',
  high: '高',
  ultra: '超高',
};

/** 统一 3D 布景扩展字段；入口组将其并入 AutoWorkflowOptions 后本交叉类型仍兼容。 */
export type StageWorkflowOptions = AutoWorkflowOptions & {
  sceneDetail?: StageDetail;
  modelDetail?: StageDetail;
  targetSeconds?: number;
  stageBrief?: string;
};

export function isSinglePortrait(workflow?: StageWorkflowOptions): boolean {
  return workflow?.singlePortrait === true;
}

/** 仅 MV 模式走按歌剪辑；广告/短剧附加纯配乐不得被误判为 3D 音乐 MV。 */
export function isMusicVideoWorkflow(workflow?: Pick<StageWorkflowOptions, 'modeId'>): boolean {
  return workflow?.modeId === 'mv-3d-auto';
}

/** 返回校验错误文本；通过时返回空字符串。统一由 @vmaker/shared 校验。 */
export function stageBriefError(raw: string): string {
  const result = validateStageBrief(raw);
  return result.ok ? '' : result.error;
}

export function isStageWorkflow(workflow?: StageWorkflowOptions): boolean {
  return Boolean(workflow?.stageBrief && workflow.stageBrief.trim());
}

export function stageDetailOf(value: unknown, fallback: StageDetail = STAGE_DETAILS[2]!): StageDetail {
  return (STAGE_DETAILS as readonly string[]).includes(value as string) ? (value as StageDetail) : fallback;
}

export function targetSecondsOf(workflow?: StageWorkflowOptions): number | undefined {
  const value = workflow?.targetSeconds;
  if (value === undefined || value === null) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.max(1, Math.min(600, Math.round(n * 10) / 10));
}

/**
 * 资产复用范围：优先剧集名（options.seriesName 或 project.series.name），
 * 同一剧集/项目下的 MV、广告、短剧复用资产不重复收费；单片才退回项目 id。
 */
export function stageScopeKey(
  project: Pick<Project, 'id'> & { series?: { name?: string } },
  options?: Pick<StageWorkflowOptions, 'seriesName'>,
): string {
  const series = options?.seriesName?.trim() || project.series?.name?.trim();
  return (series || `s:${project.id}`).slice(0, 40);
}

function templateScene(shot: Shot): Shot['placed'] {
  if (!shot.placed.animation && !shot.placed.image) return structuredClone(shot.placed);
  for (const choice of shot.choices) {
    if (!choice.animation && !choice.image) return structuredClone(choice);
  }
  const { animation: _a, image: _i, ...rest } = shot.placed;
  return structuredClone(rest);
}

/** 制作说明/舞台动作类字幕：不是台词，统一 3D 布景下不显示在画面底部。 */
const STAGE_NOTE_RE = /^[（(【\[]?\s*(?:空镜|舞台动作|舞台说明|动作|转场|镜头说明|制作说明)\s*[:：]/;

/**
 * 快捷统一 3D 自动导出 + 按歌词生歌的 MV：ACE-Step 只返回音频与总时长，没有逐句对齐时间码，
 * 歌词、章节名与间奏说明无法可靠对时。默认隐藏这些字幕（原文保留可编辑、可恢复），
 * 且仅在此模式生效，不改变历史工程或非自动导出模式。
 */
export function shouldHideUnsyncedMvCaptions(workflow?: StageWorkflowOptions): boolean {
  if (!isMusicVideoWorkflow(workflow)) return false;
  if (workflow?.autoExport !== true) return false;
  const lyrics = workflow?.autoMusic?.lyrics;
  return typeof lyrics === 'string' && lyrics.trim().length > 0;
}

function shouldHideCaption(shot: Shot, workflow?: StageWorkflowOptions): boolean {
  const caption = shot.placed.caption.trim();
  if (STAGE_NOTE_RE.test(caption)) return true;
  if (workflow?.modeId === 'story-3d-stage' && !shot.speaker?.trim()) return true;
  if (shouldHideUnsyncedMvCaptions(workflow) && caption.length > 0) return true;
  return false;
}

/**
 * 统一 3D 布景：全部镜头强制走 3D 动画逐帧拍摄（studio 画质），禁止 H3 精修；
 * 保留 Scene 标题（满足 1 字下限），用 text.title.hidden 隐藏画面大标题，
 * 底部 caption 保持可编辑字幕（size 32）；短剧无对白/动作说明与 MV 空镜说明不显示。
 * 已拍摄的真实 3D 动画（非 H3/海螺视频）保留不覆盖。
 */
export function applyUnifiedStageShots(project: Project, workflow?: StageWorkflowOptions): Project {
  const shots = project.shots.map((shot) => {
    const keeps3d = Boolean(shot.placed.animation) && !sceneIsVideo(shot.placed);
    const needsReset = !keeps3d;
    const base = needsReset ? templateScene(shot) : shot.placed;
    const placed = { ...base };
    const choices = (needsReset
      ? shot.choices.filter((choice) => !choice.animation && !choice.image).map((choice) => ({ ...choice }))
      : shot.choices.map((choice) => ({ ...choice })));
    if (choices.length === 0) choices.push(structuredClone(placed));
    if (!choices.some((choice) => choice.title === placed.title && choice.caption === placed.caption)) {
      choices.push(structuredClone(placed));
    }
    const selected = Math.max(0, choices.findIndex((choice) => choice.caption === placed.caption && choice.style === placed.style));
    const priorText = shot.text ?? {};
    const hideCaption = shouldHideCaption(shot, workflow);
    // 用户已明确设置可见(true/false)时保留其选择，默认隐藏只作用于未设置的镜头。
    const captionHidden = priorText.caption?.hidden ?? (hideCaption ? true : undefined);
    const text = {
      ...priorText,
      title: { ...(priorText.title ?? {}), hidden: true },
      caption: {
        ...(priorText.caption ?? {}),
        size: 32,
        ...(captionHidden === undefined ? {} : { hidden: captionHidden }),
      },
    };
    return {
      ...shot,
      form: 'animation' as const,
      draft: { ...shot.draft },
      placed,
      choices: choices.slice(0, 3),
      selected: Math.min(selected, Math.max(0, Math.min(3, choices.length) - 1)),
      text,
      cinema: { ...shot.cinema, renderQuality: 'studio' as const },
    };
  });
  return { ...project, shots };
}

function sceneIsVideo(scene: Shot['placed']): boolean {
  const model = scene.animation?.model;
  return model === 'MiniMax-Hailuo-2.3' || model === 'MiniMax-H3-Video';
}

/** 同名同类同范围的资产身份（忽略精细度），用于换档时复用同一资产 id 与已生成参考图。 */
export function stageAssetIdentityMatches(
  asset: LibraryAsset,
  item: StageBriefItem,
  scope: string,
): boolean {
  if ((asset.series ?? '') !== scope) return false;
  if (item.role === 'scene') {
    return asset.kind === 'scene' && asset.name === item.name;
  }
  if (asset.kind !== 'character') return false;
  return (asset.assetRole ?? 'person') === item.role && asset.name === item.name;
}

export function stageAssetMatches(
  asset: LibraryAsset,
  item: StageBriefItem,
  detail: StageDetail,
  scope: string,
): boolean {
  const detailValue = 'detail' in asset ? asset.detail : undefined;
  const stored = (detailValue ?? STAGE_DETAILS[2]!) === detail;
  return stored && stageAssetIdentityMatches(asset, item, scope);
}

export type DurationAlignResult = {
  project: Project;
  warning?: string;
};

/**
 * 把镜头总帧数精确对齐到目标帧数（歌曲时长或用户指定秒数）：
 * 每镜下限只取 max(30, 有效配音帧数)，不强制不小于原镜头帧数；
 * 先保证配音不截断，剩余帧数按原始镜头时长比例分配（长配音镜头借用其他镜头可用帧）。
 */
export function alignProjectDuration(project: Project, targetFrames: number, syncMusic = true): DurationAlignResult {
  const shots = project.shots;
  if (shots.length === 0) return { project };
  const target = Math.round(targetFrames);
  const mins = shots.map((shot) => {
    const voiceMin = shot.voice && shot.voice.text === shot.placed.caption ? shot.voice.frames : 30;
    return Math.max(30, Math.min(1800, voiceMin));
  });
  const minTotal = mins.reduce((sum, n) => sum + n, 0);
  if (!Number.isFinite(target) || target < shots.length * 30 || target > shots.length * 1800) {
    return { project, warning: `目标时长 ${(target / FPS).toFixed(1)} 秒超出 ${shots.length} 个镜头可对齐范围，已保留原分镜时长` };
  }
  if (target < minTotal) {
    const extended = shots.map((shot, i) => (shot.frames === mins[i] ? shot : { ...shot, frames: mins[i]! }));
    return {
      project: { ...project, shots: extended },
      warning: `目标 ${(target / FPS).toFixed(1)} 秒不足以容纳全部配音（需至少 ${(minTotal / FPS).toFixed(1)} 秒），已保留下限、不截断台词`,
    };
  }
  // 按原始镜头时长比例分配目标帧数；配音下限高于比例份额的镜头先锁定下限，其余镜头等比分配剩余帧数。
  const weights = shots.map((shot) => Math.max(1, shot.frames));
  const frames = mins.map((n) => n);
  const frozen = new Set<number>();
  let budget = target;
  let activeWeight = weights.reduce((sum, w) => sum + w, 0);
  for (let round = 0; round < shots.length; round += 1) {
    let changed = false;
    for (let i = 0; i < shots.length; i += 1) {
      if (frozen.has(i)) continue;
      const share = activeWeight > 0 ? (budget * weights[i]!) / activeWeight : 0;
      if (share < mins[i]!) {
        frames[i] = mins[i]!;
        frozen.add(i);
        budget -= mins[i]!;
        activeWeight -= weights[i]!;
        changed = true;
      }
    }
    if (!changed) break;
  }
  if (budget > 0) {
    const active = shots.map((_s, i) => i).filter((i) => !frozen.has(i));
    const exact = active.map((i) => (activeWeight > 0 ? (budget * weights[i]!) / activeWeight : 0));
    let given = 0;
    active.forEach((idx, k) => {
      const value = Math.max(mins[idx]!, Math.min(1800, Math.floor(exact[k]!)));
      frames[idx] = value;
      given += value;
    });
    let rest = budget - given;
    let guard = 0;
    while (rest > 0 && guard < 100000) {
      guard += 1;
      let progressed = false;
      for (const idx of active) {
        if (rest <= 0) break;
        if (frames[idx]! >= 1800) continue;
        frames[idx] = frames[idx]! + 1;
        rest -= 1;
        progressed = true;
      }
      if (!progressed) break;
    }
  }
  const alignedShots = shots.map((shot, i) => (shot.frames === frames[i] ? shot : { ...shot, frames: frames[i]! }));
  const sounds = syncMusic
    ? project.sounds?.map((clip) => clip.kind === 'music' && clip.start === 0
      ? { ...clip, frames: target, loop: target > clip.sourceFrames }
      : clip)
    : project.sounds;
  return { project: { ...project, shots: alignedShots, ...(sounds ? { sounds } : {}) } };
}
