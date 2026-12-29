import {
  FPS,
  detailLevels,
  totalFrames,
  validateStageBrief,
  type AutoWorkflowOptions,
  type DetailLevel,
  type LibraryAsset,
  type ModelAsset,
  type ProductionModeId,
  type Project,
  type SeriesKind,
} from '@vmaker/shared';
import { isStageWorkflow, type StageWorkflowOptions } from './stageBrief';

export type SceneAsset = Extract<LibraryAsset, { kind: 'scene' }>;
export type CharacterAsset = Extract<LibraryAsset, { kind: 'character' }>;
export type RepackableAsset = SceneAsset | (CharacterAsset & { assetRole: 'prop' });

export const DEFAULT_STAGE_DETAIL: DetailLevel = 'high';

export function isDetailLevel(value: unknown): value is DetailLevel {
  return typeof value === 'string' && (detailLevels as readonly string[]).includes(value);
}

export function isRepackableAsset(asset: LibraryAsset): asset is RepackableAsset {
  return asset.kind === 'scene' || (asset.kind === 'character' && asset.assetRole === 'prop');
}

/** 按项目系列类型选择制作模式：广告保留旁白，MV 按歌剪辑，短剧走舞台。 */
export function modeIdForSeriesKind(kind?: SeriesKind): ProductionModeId {
  if (kind === 'product') return 'product-3d-cad';
  if (kind === 'mv') return 'mv-3d-auto';
  return 'story-3d-stage';
}

export function modeIdForProject(project: Pick<Project, 'series'>): ProductionModeId {
  return modeIdForSeriesKind(project.series?.kind);
}

function formatSeconds(seconds: number): string {
  const rounded = Math.round(seconds * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export type RestoredStage = {
  stageBrief: string;
  targetSeconds: string;
  sceneDetail: DetailLevel;
  modelDetail: DetailLevel;
};

/**
 * 从当前工程已绑定的统一 3D 场景/道具恢复表单：
 * 仅在存在带 detail 且已绑定的场景或道具时生效，旧工程保持未启用默认。
 */
export function restoreStageFromProject(project: Project): RestoredStage | null {
  const scenes = new Map<string, SceneAsset>();
  const cast = new Map<string, CharacterAsset>();
  for (const shot of project.shots) {
    const cinema = shot.cinema;
    if (!cinema) continue;
    if (cinema.sceneAsset?.kind === 'scene') scenes.set(cinema.sceneAsset.id, cinema.sceneAsset);
    for (const asset of [cinema.characterAsset, ...(cinema.characterAssets ?? [])]) {
      if (asset?.kind === 'character') cast.set(asset.id, asset);
    }
  }
  const sceneList = [...scenes.values()];
  const castList = [...cast.values()];
  const scene = sceneList.find((a) => isDetailLevel(a.detail)) ?? sceneList[0];
  const hasDetail = sceneList.some((a) => isDetailLevel(a.detail))
    || castList.some((a) => a.assetRole === 'prop' && isDetailLevel(a.detail));
  if (!scene || !hasDetail) return null;

  const lines = [`场景 ${scene.name}：${scene.description}`];
  const seen = new Set<string>([`scene:${scene.name}`]);
  for (const asset of castList) {
    if (lines.length >= 7) break;
    const role = (asset.assetRole ?? 'person') === 'prop' ? 'prop' : 'person';
    const key = `${role}:${asset.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (role === 'prop') {
      const height = typeof asset.heightM === 'number' && asset.heightM >= 0.05 && asset.heightM <= 5
        ? ` ${asset.heightM}`
        : '';
      lines.push(`道具 ${asset.name}${height}：${asset.description}`);
    } else {
      lines.push(`人物 ${asset.name}：${asset.description}`);
    }
  }
  const stageBrief = lines.join('\n');
  if (!validateStageBrief(stageBrief).ok) return null;

  const sceneDetail = isDetailLevel(scene.detail) ? scene.detail : DEFAULT_STAGE_DETAIL;
  const propDetail = castList
    .filter((a) => a.assetRole === 'prop')
    .map((a) => a.detail)
    .find(isDetailLevel);
  const castDetail = castList.map((a) => a.detail).find(isDetailLevel);
  const modelDetail = propDetail ?? castDetail ?? sceneDetail;
  const seconds = Math.round((totalFrames(project.shots) / FPS) * 10) / 10;
  const targetSeconds = seconds >= 1 && seconds <= 600 ? formatSeconds(seconds) : '';
  return { stageBrief, targetSeconds, sceneDetail, modelDetail };
}

export type StageFormInit = {
  stageEnabled: boolean;
  stageBrief: string;
  targetSeconds: string;
  sceneDetail: DetailLevel;
  modelDetail: DetailLevel;
  singlePortrait: boolean;
  modeId: ProductionModeId;
  restored: boolean;
};

export function initialStageFormState(project: Project, workflow?: StageWorkflowOptions): StageFormInit {
  const modeId = workflow?.modeId ?? modeIdForProject(project);
  if (workflow) {
    return {
      stageEnabled: isStageWorkflow(workflow),
      stageBrief: workflow.stageBrief ?? '',
      targetSeconds: workflow.targetSeconds ? String(workflow.targetSeconds) : '',
      sceneDetail: isDetailLevel(workflow.sceneDetail) ? workflow.sceneDetail : DEFAULT_STAGE_DETAIL,
      modelDetail: isDetailLevel(workflow.modelDetail) ? workflow.modelDetail : DEFAULT_STAGE_DETAIL,
      singlePortrait: workflow.singlePortrait === true,
      modeId,
      restored: false,
    };
  }
  const restored = restoreStageFromProject(project);
  if (restored) {
    return {
      stageEnabled: true,
      stageBrief: restored.stageBrief,
      targetSeconds: restored.targetSeconds,
      sceneDetail: restored.sceneDetail,
      modelDetail: restored.modelDetail,
      singlePortrait: false,
      modeId,
      restored: true,
    };
  }
  return {
    stageEnabled: false,
    stageBrief: '',
    targetSeconds: '',
    sceneDetail: DEFAULT_STAGE_DETAIL,
    modelDetail: DEFAULT_STAGE_DETAIL,
    singlePortrait: false,
    modeId,
    restored: false,
  };
}

/** 与 imageTo3d.ts 保存模型库时的 targetName 保持一致。 */
export function targetModelName(asset: RepackableAsset): string {
  const suffix = asset.kind === 'scene' ? ' · 3D场景' : ' · 3D道具';
  return Array.from(asset.name.trim()).slice(0, 20).join('') + suffix;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 兼容 saveSpecToModelLibrary 对同名模型追加的「 (2)」「 (3)」候选名。 */
export function modelNameMatchesTarget(modelName: string, asset: RepackableAsset): boolean {
  const stem = Array.from(targetModelName(asset).trim() || '3D模型').slice(0, 26).join('');
  if (modelName === stem) return true;
  const prefix = Array.from(stem).slice(0, 22).join('');
  return new RegExp(`^${escapeRegExp(prefix)} \\(\\d+\\)$`).test(modelName);
}

/** 仅匹配当前项目范围、同名且含建模部件（parts）的已有模型；不匹配无 parts 的旧基模。 */
export function findRepackCandidates(models: readonly ModelAsset[], asset: RepackableAsset, scope: string): ModelAsset[] {
  const cleanScope = scope.trim();
  if (!cleanScope) return [];
  return models.filter((model) =>
    (model.series ?? '') === cleanScope
    && modelNameMatchesTarget(model.name, asset)
    && model.spec.parts.length > 0);
}

export function assetDetailOf(
  asset: LibraryAsset,
  workflow?: Pick<AutoWorkflowOptions, 'sceneDetail' | 'modelDetail'>,
): DetailLevel {
  const own = 'detail' in asset ? asset.detail : undefined;
  if (isDetailLevel(own)) return own;
  const fallback = asset.kind === 'scene' ? workflow?.sceneDetail : workflow?.modelDetail;
  return isDetailLevel(fallback) ? fallback : DEFAULT_STAGE_DETAIL;
}

export type RepackBuildPayload = {
  name: string;
  spec: ModelAsset['spec'];
  sheetId?: string;
  color?: string;
  detail: DetailLevel;
};

/** 与 imageTo3d.ts 调用 scene.build.one 的原有载荷一致，复用既有参考图与建模 spec（含 parts）。 */
export function repackBuildPayload(asset: RepackableAsset, candidate: ModelAsset, detail?: DetailLevel): RepackBuildPayload {
  const imageId = asset.kind === 'scene'
    ? asset.image?.id
    : (asset.portrait?.id ?? asset.design?.sheet);
  return {
    name: Array.from(asset.name.trim() || '3D模型').slice(0, 40).join(''),
    spec: candidate.spec,
    ...(imageId ? { sheetId: imageId } : {}),
    ...(asset.color ? { color: asset.color } : {}),
    detail: detail ?? assetDetailOf(asset),
  };
}

/** 只更新当前项目镜头中的资产引用快照，不改参考图、参考编号或其它工程/老片。 */
export function replaceProjectAssetReferences(
  project: Project,
  assetId: string,
  updated: LibraryAsset,
): { project: Project; changed: boolean } {
  let changed = false;
  const shots = project.shots.map((shot) => {
    const cinema = shot.cinema;
    if (!cinema) return shot;
    if (updated.kind === 'scene') {
      if (cinema.sceneAsset?.id !== assetId) return shot;
      changed = true;
      return { ...shot, cinema: { ...cinema, sceneAsset: updated } };
    }
    if (updated.kind === 'character') {
      const primary = cinema.characterAsset?.id === assetId;
      const inList = cinema.characterAssets?.some((item) => item.id === assetId) ?? false;
      if (!primary && !inList) return shot;
      changed = true;
      const characterAssets = inList
        ? cinema.characterAssets!.map((item) => (item.id === assetId ? updated : item))
        : cinema.characterAssets;
      return {
        ...shot,
        cinema: {
          ...cinema,
          ...(primary ? { characterAsset: updated } : {}),
          ...(characterAssets ? { characterAssets } : {}),
        },
      };
    }
    return shot;
  });
  return { project: changed ? { ...project, shots } : project, changed };
}
