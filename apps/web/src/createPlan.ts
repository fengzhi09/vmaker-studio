import type { Asset3dEngine, MusicProvider, Shot } from '@vmaker/shared';

type CreateRoute = 'mv' | 'product' | 'custom';

export type CreateCallPlan = {
  images: number;
  animations: number;
  voices: number;
  music?: number;
  prepImages?: number;
  prep3d?: number;
  videos?: number;
  videoCharRefs?: number;
  videoKeyframes?: number;
  videoPrepImages?: number;
};

export type CreateCallLine = { key: string; label: string; count: number };

/** 按固定顺序展开自动成片的调用明细；视频首帧图使用合并后的 videoPrepImages，避免重复计数。 */
export function createCallLines(plan: CreateCallPlan): CreateCallLine[] {
  const rows: Array<[string, string, number | undefined]> = [
    ['music', '生歌', plan.music],
    ['prepImages', '图', plan.prepImages],
    ['prep3d', '建模', plan.prep3d],
    ['animations', '动画', plan.animations],
    ['videos', '视频', plan.videos],
    ['images', '生图', plan.images],
    ['voices', '配音', plan.voices],
    ['videoPrepImages', '首帧图', plan.videoPrepImages],
  ];
  return rows
    .filter(([, , count]) => (count ?? 0) > 0)
    .map(([key, label, count]) => ({ key, label, count: count ?? 0 }));
}

export function createPlanTotal(plan: CreateCallPlan): number {
  return createCallLines(plan).reduce((sum, line) => sum + line.count, 0);
}

export function createCallSummary(plan: CreateCallPlan): string {
  return createCallLines(plan).map((line) => line.label + ' ' + line.count).join(' · ');
}

export function routeHeading(route: CreateRoute): string {
  if (route === 'mv') return '从音轨建分镜';
  if (route === 'product') return '创建广告分镜';
  return '新建短片';
}

export function namingSummary(
  projectName: string,
  seriesCode: string,
  title: string,
  fallback: string,
): string {
  const cleanProject = projectName.trim();
  if (cleanProject && seriesCode) return cleanProject + ' · ' + seriesCode;
  if (title.trim()) return title.trim();
  return fallback;
}

export type ModelBindingStatus = {
  image: string;
  tts: string;
  reason?: string;
  video?: string;
};

export function parseModelStatus(raw: unknown): ModelBindingStatus | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const data = raw as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  return {
    image: text(data.image),
    tts: text(data.tts),
    reason: text(data.reason),
    ...(typeof data.video === 'string' ? { video: data.video.trim() } : {}),
  };
}

export function parseTripoStatus(raw: unknown): { configured: boolean } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const data = raw as Record<string, unknown>;
  if (typeof data.configured !== 'boolean') return null;
  return { configured: data.configured };
}

const SCENE_ENGINE_LABELS: Record<Exclude<Asset3dEngine, 'character-rig'>, string> = {
  sculta: 'Sculta 精密 CAD 3D',
  code: 'AI 场景图 3D',
  tripo: 'Tripo 图生 3D',
  threejs: '快速参考图舞台',
};

const CHARACTER_ENGINE_LABELS: Record<'character-rig' | 'tripo' | 'code', string> = {
  'character-rig': '3D 骨骼人物',
  tripo: 'Tripo 角色模型',
  code: 'AI 场景 3D 角色',
};

const MUSIC_PROVIDER_LABELS: Record<MusicProvider, string> = {
  'ace-step': '本机 ACE-Step 1.5',
  mcode: 'MCODE Agent · MiniMax 音乐',
  official: 'MiniMax API · 音乐',
  'minimax-compatible': '本机兼容音乐',
};

export type PlanChecklistInput = {
  route: CreateRoute;
  modeTitle: string;
  steps: readonly string[];
  sceneEngine: string;
  characterEngine: string;
  plan: CreateCallPlan;
  mvAudioMode?: 'generate' | 'existing';
  mvTrackName?: string;
  mvMusicProvider?: string;
  musicUnconfigured?: boolean;
  musicChecking?: boolean;
  musicCheckFailed?: boolean;
  /** undefined 表示正在检查，null 表示读取失败。 */
  status?: ModelBindingStatus | null;
  /** undefined 表示正在检查，null 表示读取失败；仅在三方建模被选用时检查。 */
  tripoStatus?: { configured: boolean } | null;
};

export type PlanChecklist = {
  models: string[];
  missing: string[];
  note: string;
  loading: boolean;
  failed: boolean;
  modeTitle: string;
  steps: string[];
};

/** 把自动成片将要使用的模型与缺少的配置整理成确认清单，不在前端触发任何模型调用。 */
export function describePlanModels(input: PlanChecklistInput): PlanChecklist {
  const { plan, status } = input;
  const models: string[] = [];
  const missing: string[] = [];
  const notes: string[] = [];
  let loading = false;
  let failed = false;
  let tripoNote = false;

  const has3d = plan.animations > 0 || (plan.prep3d ?? 0) > 0;
  if (has3d) {
    models.push('画面引擎：' + (SCENE_ENGINE_LABELS[input.sceneEngine as keyof typeof SCENE_ENGINE_LABELS] ?? input.sceneEngine));
    if (input.characterEngine === 'tripo') {
      if (input.tripoStatus?.configured === true) {
        models.push('角色引擎：' + CHARACTER_ENGINE_LABELS.tripo);
      } else {
        // 与 autoPrep 一致：Tripo 未配置或不可读时角色回退本机 3D 骨骼人物。
        models.push('角色引擎：' + CHARACTER_ENGINE_LABELS['character-rig']);
        if (input.tripoStatus === undefined) {
          loading = true;
          notes.push('正在检查 Tripo 配置…');
          tripoNote = true;
        } else if (input.tripoStatus === null) {
          notes.push('未能读取 Tripo 配置，角色将按回退规则使用本机 3D 骨骼人物。');
        } else if (!input.tripoStatus.configured) {
          notes.push('Tripo 未配置，角色将按回退规则使用本机 3D 骨骼人物。');
        }
      }
    } else {
      models.push('角色引擎：' + (CHARACTER_ENGINE_LABELS[input.characterEngine as keyof typeof CHARACTER_ENGINE_LABELS] ?? input.characterEngine));
    }
    if (input.sceneEngine === 'tripo') {
      if (input.tripoStatus?.configured === true) {
        // 画面引擎已标注 Tripo。
      } else if (input.tripoStatus === undefined) {
        loading = true;
        if (!tripoNote) notes.push('正在检查 Tripo 配置…');
      } else if (input.tripoStatus === null) {
        failed = true;
        notes.push('未能读取 Tripo 配置状态；请重试检查后再授权。');
      } else {
        missing.push('Tripo 图生 3D 需要先配置 Tripo Key');
      }
    }
  }
  const musicCalls = plan.music ?? 0;
  if (musicCalls > 0) {
    const provider = input.mvMusicProvider ?? '';
    const label = MUSIC_PROVIDER_LABELS[provider as MusicProvider] ?? (provider || '未指定');
    models.push('音乐模型：' + label);
    if (input.musicChecking) {
      loading = true;
      notes.push('正在读取音乐服务设置…');
    } else if (input.musicCheckFailed) {
      failed = true;
      notes.push('未能读取音乐服务设置；请重试检查后再授权。');
    } else if (input.musicUnconfigured) {
      missing.push('本机音乐服务尚未保存地址，请先配置或改选已配置音乐模型');
    }
  } else if (input.route === 'mv' && input.mvAudioMode === 'existing' && input.mvTrackName) {
    models.push('配乐：已有曲目《' + input.mvTrackName + '》，不调用生歌');
  }

  const needsImage = plan.images > 0 || (plan.prepImages ?? 0) > 0 || (plan.videoPrepImages ?? 0) > 0;
  const needsVideo = (plan.videos ?? 0) > 0;
  const needsVoice = plan.voices > 0;

  if (needsImage) {
    if (status && status.image) models.push('图片模型：' + status.image);
    else if (status && !status.image) missing.push('未绑定图片模型（概念图 / 分镜画面）');
  }
  if (needsVideo) {
    if (status?.video) models.push('视频模型：' + status.video);
    else if (status && status.video === '') missing.push('未配置视频模型（H3 / Hailuo）');
  }
  if (needsVoice) {
    if (status && status.tts) models.push('语音模型：' + status.tts);
    else if (status && !status.tts) missing.push('未绑定语音模型（配音）');
  }

  if (status === undefined) {
    loading = true;
    notes.unshift('正在检查模型绑定…');
  } else if (status === null) {
    failed = true;
    notes.unshift('模型绑定检查失败；请重试检查后再授权。');
  } else if (status.reason) {
    notes.unshift(status.reason);
  }

  return {
    models,
    missing,
    note: notes.join(' '),
    loading,
    failed,
    modeTitle: input.modeTitle,
    steps: [...input.steps],
  };
}

/** 授权开始的统一闸门：本次已授权、绑定检查成功且无缺少项时才返回 null。 */
export function autoAuthorizeBlocker(input: { authorized: boolean; checklist: PlanChecklist | null }): string | null {
  const { checklist, authorized } = input;
  if (!checklist) return '尚未生成调用清单';
  if (checklist.loading) return '正在检查模型与配置，请稍候';
  if (checklist.failed) return '配置检查失败，请重试检查';
  if (checklist.missing.length > 0) return '请先补齐缺少的配置';
  if (!authorized) return '请先勾选明确授权';
  return null;
}

/** 同步草稿、全部候选与当前上片镜头字幕，避免编辑内容在采用或切换候选后丢失。 */
export function withEditedShot(shot: Shot, patch: { caption?: string; direction?: string }): Shot {
  const caption = patch.caption ?? shot.draft.caption;
  const choices = shot.choices.map((choice) => ({ ...choice, caption }));
  const placed = { ...shot.placed, caption };
  return {
    ...shot,
    ...(patch.direction !== undefined ? { direction: patch.direction } : {}),
    draft: { ...shot.draft, caption },
    choices,
    placed,
  };
}

export const DRAFT_PAGE_SIZE = 5;

/** 草稿长列表按需分页：只渲染当前前缀，返回剩余镜头数。 */
export function draftPageSlice<T>(items: readonly T[], limit: number): { visible: T[]; remaining: number } {
  const size = Number.isFinite(limit) && limit >= 1 ? Math.trunc(limit) : DRAFT_PAGE_SIZE;
  const visible = items.slice(0, size);
  return { visible, remaining: Math.max(0, items.length - visible.length) };
}
