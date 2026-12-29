import {
  PROP_RECONSTRUCTION_DEFAULT_HEIGHT_M,
  PropReconstructionRequestSchema,
  PropReconstructionResultSchema,
  PropReconstructionStatusSchema,
  type DetailLevel,
  type LibraryAsset,
  type PropReconstructionEngine,
  type PropReconstructionResult,
  type PropReconstructionStatus,
  type PropReconstructionViews,
} from '@vmaker/shared';
import {
  PROP_STRUCTURE_SHEET_HEADER,
  PROP_STRUCTURE_SHEET_ROWS,
  PROP_STRUCTURE_SHEET_SIZE,
} from './propStructureSheetLayout';
import { rpc } from './rpc';

export { PROP_STRUCTURE_SHEET_SIZE };

export const PROP_VIEW_SHEET_MAX_CHARS = 1500;

export type PropModelEngine = 'code' | PropReconstructionEngine;

export const PROP_MODEL_ENGINE_CHOICES: readonly PropModelEngine[] = ['code', 'visual-hull', 'hunyuan3d-2mv', 'pixal3d-mv'];

const PROP_ENGINE_STATIC_TAIL = `仅对道具生效；道具参考图为${PROP_STRUCTURE_SHEET_HEADER}；本机开始前只读预检，不可用即停止且不自动切换引擎；不自动绑定轮子或关节，也不以面数称还原通过。`;

export const PROP_MODEL_ENGINE_LABELS: Record<PropModelEngine, { title: string; hint: string }> = {
  code: {
    title: '可动参数（AI 场景图 3D，默认）',
    hint: '按 30 格结构设计稿生成，保留可动参数，可能调用付费建模模型。',
  },
  'visual-hull': {
    title: '本机视觉外壳（静态网格）',
    hint: '本机视觉外壳：从结构设计稿解算静态网格，不调用付费建模模型，但生成参考图仍可能收费。' + PROP_ENGINE_STATIC_TAIL,
  },
  'hunyuan3d-2mv': {
    title: '本机 Hunyuan3D 2MV（静态网格）',
    hint: '本机 Hunyuan3D 2MV：本机权重多视图重建静态网格，不调用付费建模模型，但生成参考图仍可能收费。' + PROP_ENGINE_STATIC_TAIL,
  },
  'pixal3d-mv': {
    title: '本机 Pixal3D MV（静态网格）',
    hint: '本机 Pixal3D MV：本机多视图重建静态网格，不调用付费建模模型，但生成参考图仍可能收费。' + PROP_ENGINE_STATIC_TAIL,
  },
};

export function propEngineHelp(engine: PropModelEngine): string {
  return PROP_MODEL_ENGINE_LABELS[engine].hint;
}

export function resolvePropModelEngine(value: unknown): PropModelEngine {
  return typeof value === 'string' && (PROP_MODEL_ENGINE_CHOICES as readonly string[]).includes(value)
    ? (value as PropModelEngine)
    : 'code';
}

export function isStaticPropEngine(value: unknown): value is PropReconstructionEngine {
  return value === 'visual-hull' || value === 'hunyuan3d-2mv' || value === 'pixal3d-mv';
}

export function propEngineTitle(engine: PropModelEngine): string {
  return PROP_MODEL_ENGINE_LABELS[engine].title;
}

export const PROP_STRUCTURE_SHEET_PURPOSE = 'prop-structure';
export const PROP_STRUCTURE_BRIEF_MAX_CHARS = 500;

/**
 * 道具结构设计稿唯一生图提示词（H3 Image 单次调用专用，稳定函数）：
 * - 唯一一张 5120×3328 横版纯白底 6 列 × 5 行 30 格 All-in-One 全彩结构设计稿；
 * - 每格一图、行列对齐、纯白间隙分隔，禁止重复与多张拼接；
 * - 行列表述全部取自 propStructureSheetLayout.ts，保证界面说明与提示词一致；
 * - 用户描述（最多 500 字）完整保留，硬约束在前，总长 ≤ 1500 字。
 */
export function propStructureSheetPrompt(brief: string, densityPrompt?: string, heightNote?: string): string {
  const hard = [
    '唯一一张' + PROP_STRUCTURE_SHEET_HEADER + '（All-in-One，工业道具全彩）：严格 6 列×5 行共 30 格，严格每格一图，行列对齐、纯白间隙分隔，禁止重复，抑制多张拼接与拼图分屏；无框线、无阴影、无文字、无数字、无标注、无尺寸线、无箭头、无标尺、无背景。同一设备固定不动、只移动相机（不是旋转图片），正交平行投影无透视，各格同比例、主体完整居中占格宽 78%，不镜像、不换件；用户描述的特征不可遗漏，同一设备在各视图的方位、分色与零部件严格一致。行列数字仅用于说明，不画入图中：',
    ...PROP_STRUCTURE_SHEET_ROWS,
    '非车辆以前面板为正面，格位中“车头朝右/朝左”等车辆方位按设备前进方向理解，无车头时不得画出；无传动部件时机械特写改画真实接口或结构连接，禁止虚构轮组、刷盘或传动轴。',
    '特写格仅画对应局部并与其他格一致。产品设定：',
  ].join('');
  const normalize = (value: unknown): string =>
    String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  const clean = normalize(brief);
  const cleanDensity = normalize(densityPrompt);
  const cleanHeight = normalize(heightNote);
  const sentence = (text: string): string => /[。！？.!?；;]$/.test(text) ? text : text + '。';
  const heightText = cleanHeight ? '独立高度说明：' + sentence(cleanHeight) : '';
  const densityText = cleanDensity ? '风格材质体形选型：' + sentence(cleanDensity) : '';
  const hardChars = Array.from(hard);
  const fixed = hardChars.length
    + Array.from(heightText).length
    + Array.from(densityText).length
    + 1;
  const remaining = Math.max(0, PROP_VIEW_SHEET_MAX_CHARS - fixed);
  const briefChars = Array.from(clean).slice(0, Math.min(PROP_STRUCTURE_BRIEF_MAX_CHARS, remaining));
  const briefText = briefChars.length > 0 ? sentence(briefChars.join('')) : '。';
  return hard + briefText + heightText + densityText;
}

export async function fetchPropReconstructionStatus(call: typeof rpc, signal?: AbortSignal): Promise<PropReconstructionStatus> {
  const raw = await call<unknown>('model.reconstruct.status', {}, signal ? { signal } : {});
  return PropReconstructionStatusSchema.parse(raw);
}

export async function assertPropEngineAvailable(
  engine: PropReconstructionEngine,
  call: typeof rpc,
  signal?: AbortSignal,
): Promise<PropReconstructionStatus> {
  let status: PropReconstructionStatus;
  try {
    status = await fetchPropReconstructionStatus(call, signal);
  } catch (err) {
    if (signal?.aborted) signal.throwIfAborted();
    const detail = err instanceof Error && err.message.trim() ? err.message.trim() : '状态检查失败';
    throw new Error(`无法读取本机道具重建引擎状态（${detail}），已阻止道具生成，未切换其他引擎或发起额外请求。`);
  }
  const info = status.engines[engine];
  if (!info.available) {
    const reason = info.reason?.trim() ? `：${info.reason.trim()}` : '';
    throw new Error(`本机道具重建引擎「${propEngineTitle(engine)}」不可用${reason}。已阻止道具生成，未切换其他引擎或发起额外请求；可在布景设定改用「可动参数（AI 场景图 3D）」或修复本机环境后重试。`);
  }
  return status;
}

export async function reconstructPropMesh(args: {
  engine: PropReconstructionEngine;
  detail: DetailLevel;
  heightM?: number;
  views: PropReconstructionViews;
  call: typeof rpc;
  signal: AbortSignal;
}): Promise<PropReconstructionResult> {
  const { call, signal } = args;
  const request = PropReconstructionRequestSchema.parse({
    engine: args.engine,
    detail: args.detail,
    ...(args.heightM !== undefined ? { heightM: args.heightM } : {}),
    views: args.views,
  });
  const raw = await call<unknown>('model.reconstruct.one', request, { signal });
  const result = PropReconstructionResultSchema.parse(raw);
  if (result.engine !== request.engine) {
    throw new Error('本机道具重建返回的引擎与所选不一致，未写入资产。');
  }
  return result;
}

/** 结构设计稿来源的展示图编号：30 格总图用 sheet；旧分图只读兼容返回 front。 */
export function propViewsImageId(views: PropReconstructionViews): string {
  return 'sheet' in views ? views.sheet : views.front;
}

/** 读取道具已记录的结构稿来源；人物或其他类别不读取。 */
export function propReconstructionViewsOf(asset: LibraryAsset | undefined): PropReconstructionViews | undefined {
  if (!asset || asset.kind !== 'character' || asset.assetRole !== 'prop') return undefined;
  return asset.propReconstruction?.views;
}

/** 道具参考图编号：优先结构稿来源展示图，其次已有 portrait；不使用人物 design 字段。 */
export function propImageId(asset: LibraryAsset | undefined): string | undefined {
  if (!asset || asset.kind !== 'character') return undefined;
  if (asset.assetRole === 'prop') {
    const views = propReconstructionViewsOf(asset);
    if (views) return propViewsImageId(views);
    return asset.portrait?.id;
  }
  return asset.portrait?.id ?? asset.design?.sheet;
}

/** 参考图是否为已记录的 30 格结构设计稿来源（即使上次建模失败也保留标记以复用图片）；旧参考图或旧分图不算合格结构稿。 */
export function propSheetQualified(asset: LibraryAsset | undefined, imageId?: string): boolean {
  if (!asset || asset.kind !== 'character' || asset.assetRole !== 'prop') return false;
  const views = propReconstructionViewsOf(asset);
  if (!views || !('sheet' in views)) return false;
  return imageId === undefined || views.sheet === imageId;
}

/** 道具是否由结构设计稿解算生成（模型与完整来源记录一致）；旧参考图、旧分图、旧模型投影、旧 GLB 或参数化模型不算。 */
export function isThreeViewReconstructedProp(asset: LibraryAsset | undefined): boolean {
  if (!asset || asset.kind !== 'character' || asset.assetRole !== 'prop') return false;
  if (!asset.modelSrc || !asset.propReconstruction?.result) return false;
  if (!propSheetQualified(asset)) return false;
  return asset.propReconstruction.result.src === asset.modelSrc;
}

export function propHeightOrDefault(heightM: number | undefined): number {
  return heightM ?? PROP_RECONSTRUCTION_DEFAULT_HEIGHT_M;
}
