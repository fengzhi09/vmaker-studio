import {
  ProjectSchema, formatSeriesCode, looksLikeMvProductionDraft, parseScriptProject,
  type Project, type SeriesMeta, type Shot, type StoryboardKind, type StoryboardRequest,
} from '@vmaker/shared';

export { looksLikeMvProductionDraft };

export const MAX_SCRIPT_SHOTS = 300;
export type ScriptPasteMode = 'append' | 'replace';

export type ScriptPastePlan = {
  mode: ScriptPasteMode;
  project: Project;
  parsedCount: number;
  titles: Array<{ title: string; caption: string }>;
  addedIds: string[];
  addedCount: number;
  firstIndex: number;
  keptCount: number;
  removedCount: number;
  beforeCount: number;
  afterCount: number;
};

/** 显式规划的镜头（AI / 本地按段）替换全稿时，标题、字幕、时长、方向与说话人都一致才复用旧镜头。 */
function plannedShotKey(shot: Shot): string {
  return JSON.stringify([shot.draft.title, shot.draft.caption, shot.frames, shot.direction ?? '', shot.speaker ?? '']);
}

/** 普通手动文稿未明确传入镜长，替换全稿时同标题正文即可复用原已编辑镜头与媒体。 */
function manualShotKey(shot: Shot): string {
  return JSON.stringify([shot.draft.title, shot.draft.caption]);
}

export function scriptSeriesLabel(series?: SeriesMeta): string {
  if (!series) return '单条视频';
  return series.name + ' · ' + formatSeriesCode(series);
}

/** 既有视频按系列类型选择分镜场景；未分类旧工程的明确制作稿按 MV 处理，其余走通用兜底。 */
export function storyboardKindFor(series?: SeriesMeta, raw?: string): StoryboardKind {
  const kind = series?.kind;
  if (kind === 'mv' || kind === 'product' || kind === 'drama') return kind;
  if (raw && looksLikeMvProductionDraft(raw)) return 'mv';
  return 'general';
}

/** 现有音乐轨在时间线上实际可播放到的终点帧；静音或无音量片段不计入。 */
export function existingMusicTrackFrames(project: Project): number | undefined {
  const clips = (project.sounds ?? []).filter((clip) => clip.kind === 'music' && !clip.muted && clip.gain > 0);
  let end = 0;
  for (const clip of clips) {
    const sourceLeft = Math.max(0, clip.sourceFrames - clip.offset);
    const playable = clip.loop ? clip.frames : Math.min(clip.frames, sourceLeft);
    end = Math.max(end, clip.start + playable);
  }
  return end > 0 ? end : undefined;
}

/** 粘贴入口统一请求：仅全稿替换时带入已有音乐轨实际可用时长。 */
export function storyboardRequestFor(project: Project, raw: string, mode: ScriptPasteMode = 'append'): StoryboardRequest {
  const trackFrames = mode === 'replace' ? existingMusicTrackFrames(project) : undefined;
  return {
    kind: storyboardKindFor(project.series, raw),
    raw,
    ...(trackFrames !== undefined ? { trackFrames } : {}),
  };
}

function validateProject(project: Project): Project {
  const parsed = ProjectSchema.safeParse(project);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new Error(`分镜应用失败：${first?.path.join('.') || '镜头数据'} ${first?.message || '格式无效'}`.trim());
  }
  return parsed.data;
}

function planPaste(project: Project, parsedShots: Shot[], mode: ScriptPasteMode, keyOf: (shot: Shot) => string): ScriptPastePlan {
  const titles = parsedShots.map((shot) => ({ title: shot.draft.title, caption: shot.draft.caption }));
  if (mode === 'append') {
    const after = project.shots.length + parsedShots.length;
    if (after > MAX_SCRIPT_SHOTS) {
      throw new Error('追加后共 ' + after + ' 个镜头，超过上限 ' + MAX_SCRIPT_SHOTS + ' 个，请删减文稿或改用替换全稿');
    }
    const shots = [...project.shots, ...parsedShots];
    const next = validateProject({ ...project, shots });
    return {
      mode,
      project: next,
      parsedCount: parsedShots.length,
      titles,
      addedIds: parsedShots.map((shot) => shot.id),
      addedCount: parsedShots.length,
      firstIndex: project.shots.length,
      keptCount: project.shots.length,
      removedCount: 0,
      beforeCount: project.shots.length,
      afterCount: after,
    };
  }
  const buckets = new Map<string, Shot[]>();
  for (const shot of project.shots) {
    const key = keyOf(shot);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(shot);
    else buckets.set(key, [shot]);
  }
  const reused = new Set<string>();
  const addedIds: string[] = [];
  const shots = parsedShots.map((shot) => {
    const old = buckets.get(keyOf(shot))?.find((item) => !reused.has(item.id));
    if (old) {
      reused.add(old.id);
      return old;
    }
    addedIds.push(shot.id);
    return shot;
  });
  const next = validateProject({ ...project, shots });
  return {
    mode,
    project: next,
    parsedCount: parsedShots.length,
    titles,
    addedIds,
    addedCount: addedIds.length,
    firstIndex: 0,
    keptCount: reused.size,
    removedCount: project.shots.length - reused.size,
    beforeCount: project.shots.length,
    afterCount: shots.length,
  };
}

/** 预览或应用粘贴文稿。默认追加到末尾；替换全稿时保留内容一致的旧镜头绑定，且不改变工程 id/系列/名称。 */
export function planScriptPaste(project: Project, raw: string, mode: ScriptPasteMode = 'append'): ScriptPastePlan {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('请先粘贴文稿');
  const parsed = parseScriptProject(project.name, raw, project.series);
  return planPaste(project, parsed.shots, mode, manualShotKey);
}

/** 直接应用已经分镜好的镜头（AI 结果或 MV 按段结果），不再次拆句。 */
export function planScriptPasteFromShots(project: Project, plannedShots: Shot[], mode: ScriptPasteMode = 'append'): ScriptPastePlan {
  if (!Array.isArray(plannedShots) || plannedShots.length === 0) {
    throw new Error('还没有可应用的分镜结果，请先生成或按段分镜');
  }
  if (plannedShots.length > MAX_SCRIPT_SHOTS) {
    throw new Error(`分镜结果共 ${plannedShots.length} 个镜头，最多生成 ${MAX_SCRIPT_SHOTS} 个镜头`);
  }
  return planPaste(project, plannedShots, mode, plannedShotKey);
}
