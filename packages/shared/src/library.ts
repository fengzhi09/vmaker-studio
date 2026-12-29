import { z } from 'zod';
import { DetailLevelSchema } from './detail';
import { DensityDesignSelectionSchema } from './density-grade-schema';
import { PropReconstructionResultSchema, PropReconstructionViewsSchema } from './reconstruction';

export const assetKinds = ['character', 'scene', 'action'] as const;
export const characterModels = ['rock', 'folk', 'old', 'young', 'man', 'boy', 'girl'] as const;
export const sceneModels = ['city', 'valley', 'dock', 'river', 'lake'] as const;

// 名称、描述和色号合计不超过对应的分镜文字预算；详细场景/人物设定保存在 image.brief / portrait.brief / design.brief（最多 500 字）。
export const assetLimits = { name: 14, character: 46, scene: 29, action: 28 } as const;
export const AssetId = z.string().uuid().regex(/^[a-f0-9-]{36}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const VOICE_RE = /^[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff ._()-]{0,99}$/;
const MODEL_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;
export const CharacterBriefSchema = z.string().trim()
  .refine(s => s.length <= 1000 && Array.from(s).length <= 500, '描述最多 500 字')
  .refine(s => !/[\p{Cs}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]|<\/?think(?:ing)?\b/iu.test(s), '描述含非法字符');
export const AssetImageSchema = z.object({
  id: digest,
  brief: CharacterBriefSchema.optional(),
  model: z.string().regex(MODEL_LABEL_RE, '生图模型名无效').optional(),
}).strict();
export type AssetImage = z.infer<typeof AssetImageSchema>;
export const AssetSeriesSchema = z.string().trim()
  .refine(s => s.length > 0 && Array.from(s).length <= 40, '系列名称需为 1 到 40 字')
  .refine(s => !/[\p{Cs}\p{Cc}\u2028\u2029]|<\/?think(?:ing)?\b/iu.test(s), '系列名称含非法字符');
// 全景设定图的 outfit：0 为首行主装，126 格取 1…12，108 格取 1…4，上限由服务端按 layout 校验。
export const characterLayouts = ['atlas126', 'legacy108'] as const;
export const CharacterBuildSchema = z.object({
  sheet: digest,
  look: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  style: z.enum(['robe', 'casual']),
  layout: z.enum(characterLayouts).optional(),
  outfit: z.number().int().min(0).max(12).optional(),
  detail: DetailLevelSchema.optional(),
  // 单张正面全身定妆图拟合，与 layout/outfit 互斥（由建模入口校验）。
  singlePortrait: z.literal(true).optional(),
}).strict();
export const CharacterDesignSchema = CharacterBuildSchema.extend({
  src: digest.optional(), brief: CharacterBriefSchema.optional(),
});
export type CharacterDesign = z.infer<typeof CharacterDesignSchema>;

const text = (max: number) => z.string().trim()
  .refine(s => s.length > 0 && Array.from(s).length <= max, `请输入 1 到 ${max} 字`)
  .refine(s => !/[\p{Cs}\p{Cc}\u2028\u2029]|<\/?think(?:ing)?\b/iu.test(s), '素材含非法字符');

const asset = z.object({
  id: AssetId,
  name: text(assetLimits.name),
  color: z.string().regex(/^#[\da-f]{6}$/, '请使用六位小写十六进制色号'),
  series: AssetSeriesSchema.optional(),
}).strict();
const character = asset.extend({
  kind: z.literal('character'), model: z.enum(characterModels), description: text(assetLimits.character),
  design: CharacterDesignSchema.optional(),
  portrait: AssetImageSchema.optional(),
  modelSrc: digest.optional(),
  voice: z.string().trim().regex(VOICE_RE, '音色 id 格式无效').optional(),
  speed: z.number().finite().min(0.5, '语速需在 0.5-2 之间').max(2, '语速需在 0.5-2 之间').optional(),
  detail: DetailLevelSchema.optional(),
  assetRole: z.enum(['person', 'prop']).optional(),
  heightM: z.number().finite().min(0.05, '身高需在 0.05-5 米之间').max(5, '身高需在 0.05-5 米之间').optional(),
  // 道具结构设计稿重建来源：与人物 design（126 格设定总图）互不借用，仅道具资产可记录。
  propReconstruction: z.object({
    views: PropReconstructionViewsSchema,
    result: PropReconstructionResultSchema.optional(),
    detail: DetailLevelSchema,
  }).strict().optional(),
  // 道具五键选型（不含 profile/推荐值/提示词）；历史素材无此字段默认未启用。
  densitySelection: DensityDesignSelectionSchema.optional(),
});
const scene = asset.extend({
  kind: z.literal('scene'), model: z.enum(sceneModels), description: text(assetLimits.scene),
  image: AssetImageSchema.optional(),
  modelSrc: digest.optional(),
  detail: DetailLevelSchema.optional(),
});
const action = asset.extend({
  kind: z.literal('action'), model: z.literal('pose'), description: text(assetLimits.action),
});
export const LibraryAssetSchema = z.discriminatedUnion('kind', [character, scene, action])
  .superRefine((asset, ctx) => {
    if (asset.kind === 'character' && asset.propReconstruction && asset.assetRole !== 'prop') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['propReconstruction'], message: '仅道具素材可记录结构设计稿重建来源' });
    }
    if (asset.kind === 'character' && asset.densitySelection && asset.assetRole !== 'prop') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['densitySelection'], message: '仅道具素材可保存风格材质体形选型' });
    }
  });
export type LibraryAsset = z.infer<typeof LibraryAssetSchema>;
export const assetFields = {
  characterAsset: character.optional(),
  characterAssets: z.array(character).max(6, '单镜头最多绑定 6 个人物').optional(),
  sceneAsset: scene.optional(),
  actionAsset: action.optional(),
};
export const LibraryLookSchema = z.object({
  characterAsset: assetFields.characterAsset,
  characterAssets: assetFields.characterAssets,
  sceneAsset: assetFields.sceneAsset,
}).strict().refine(v => v.characterAsset || v.characterAssets?.length || v.sceneAsset, '请选择人物或场景');
export type LibraryLook = z.infer<typeof LibraryLookSchema>;

export const LibrarySchema = z.object({
  revision: z.number().int().nonnegative().safe(),
  assets: z.array(LibraryAssetSchema),
}).strict().refine(({ assets }) => new Set(assets.map(a => a.id)).size === assets.length, '素材编号重复');
export type Library = z.infer<typeof LibrarySchema>;

const id = (number: number) => '5a110000-0000-4000-8000-' + String(number).padStart(12, '0');
export const builtinAssets = [
  { id: id(1), kind: 'character', name: '阿焰', description: '橙红短发，黑色摇滚夹克，红色点缀', model: 'rock', color: '#e44035' },
  { id: id(2), kind: 'character', name: '青禾', description: '深色长辫，青绿色长裙，民谣歌手', model: 'folk', color: '#34887c' },
  { id: id(3), kind: 'scene', name: '霓虹高架', description: '夜色中高架桥的灯带延伸，远处是都市天际线', model: 'city', color: '#ff502d' },
  { id: id(4), kind: 'scene', name: '山谷小镇', description: '晚霞映照高山湖畔，松林间木屋炊烟升起', model: 'valley', color: '#86ad85' },
  { id: id(5), kind: 'character', name: '老船工', description: '灰发戴斗笠，右手持竹篙', model: 'old', color: '#745f47' },
  { id: id(6), kind: 'character', name: '青年船工', description: '藏蓝衣，右手握缆绳', model: 'young', color: '#384e71' },
  { id: id(7), kind: 'character', name: '米白衣青年', description: '短发，左手提竹篮', model: 'man', color: '#ede2ce' },
  { id: id(8), kind: 'character', name: '男孩', description: '红书包，系红领巾', model: 'boy', color: '#d14b41' },
  { id: id(9), kind: 'character', name: '姑娘', description: '黄衣白围裙，左手提竹篮', model: 'girl', color: '#ffc350' },
  { id: id(10), kind: 'scene', name: '江南渡口', description: '木桩在前，栈桥居中，左侧斜街，远岸柳树，船头朝右', model: 'dock', color: '#a58663' },
  { id: id(11), kind: 'scene', name: '江面', description: '船尾在左，船头在右，远岸村舍后是群山', model: 'river', color: '#5489a4' },
  { id: id(12), kind: 'scene', name: '开阔湖面', description: '前景水波，远山在后，从左向右行进', model: 'lake', color: '#4686aa' },
  { id: id(13), kind: 'action', name: '小跑站定', description: '沿栈桥向右小跑，减速站定，抬头望向江面', model: 'pose', color: '#78c3d9' },
  { id: id(14), kind: 'action', name: '挥手', description: '转头看向左侧，微笑，举起右手轻挥后放下', model: 'pose', color: '#dba352' },
  { id: id(15), kind: 'action', name: '递物', description: '身体微前倾，双手向前递出，再收回胸前', model: 'pose', color: '#d391b9' },
  { id: id(16), kind: 'action', name: '抬头', description: '低头，闭眼停顿，再缓缓抬头睁眼', model: 'pose', color: '#74e8c5' },
  { id: id(17), kind: 'action', name: '离岸回望', description: '船向右驶离，人物随船轻晃并回望岸边', model: 'pose', color: '#94a9ed' },
] as const satisfies readonly LibraryAsset[];

export function isBuiltin(id: string) {
  return builtinAssets.some(a => a.id === id);
}

export function stageModel(model: LibraryAsset['model']) {
  switch (model) {
    case 'rock': return 'young';
    case 'folk': return 'girl';
    case 'city': return 'river';
    case 'valley': return 'dock / river / lake';
    default: return model;
  }
}
