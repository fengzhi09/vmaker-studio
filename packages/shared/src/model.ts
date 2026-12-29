import { z } from 'zod';
import { AssetId, AssetSeriesSchema } from './library';
import { ActionPlanSchema, OutfitSchema } from './character-parts';
import { DensityDesignSchema } from './density-grade-schema';

export const MAX_MODELS_PER_SHOT = 8;
export const MAX_MODEL_BYTES = 300 * 1024 * 1024;
export const MAX_MODEL_PARTS = 120;
const vec = (n: z.ZodNumber) => z.tuple([n, n, n]);
export const Vec3Schema = vec(z.number().finite());
export type Vec3 = z.infer<typeof Vec3Schema>;

const color = z.string().regex(/^#[\da-f]{6}$/i, '颜色应为 #RRGGBB');
const name = z.string().trim().regex(/^[^\p{Cs}\p{Cc}]{1,32}$/u, '模型或部件名称需 1 到 32 字');
const rotation = vec(z.number().min(-360).max(360));
const position = vec(z.number().min(-30).max(30));
const size = vec(z.number().min(0.01).max(30));
const fraction = z.number().min(0).max(1);
const percent = z.number().min(0).max(100);

export const modelMaterials = [
  'default', 'wood', 'brick', 'tile', 'fabric', 'glass', 'metal', 'cobble',
  'anodized_metal', 'cnc_steel', 'champagne_gold', 'matte_elastomer', 'optical_glass', 'piano_lacquer', 'velvet',
] as const;
export const modelRoles = ['default', 'video_screen', 'image_panel', 'rotor', 'light'] as const;

const point2d = z.tuple([z.number().min(-30).max(30), z.number().min(-30).max(30)]);
const point3d = z.tuple([z.number().min(-30).max(30), z.number().min(-30).max(30), z.number().min(-30).max(30)]);

/** 参考图细节增强上限：只在 ADR-006 原档位标准之上保守增加曲面采样，不改档位标准。 */
export const MAX_REFERENCE_DETAIL_BOOST = 1.5;
const normalizedCoord = z.number().min(0).max(1);
/** M4 估算的参考图部件区域（左上到右下归一化坐标）；仅作估算框，不作精确掩码。 */
export const ModelRefBoxSchema = z.tuple([normalizedCoord, normalizedCoord, normalizedCoord, normalizedCoord])
  .refine(([x0, y0, x1, y1]) => x1 - x0 >= 0.001 && y1 - y0 >= 0.001, '参考框需为左上到右下且宽高为正');
export type ModelRefBox = z.infer<typeof ModelRefBoxSchema>;
/** 服务端根据已校验 JPEG 原尺寸像素测得并写入部件的可验证参考图细节信息。 */
export const ModelReferenceDetailSchema = z.object({
  schema: z.literal('vmaker.referenceDetail.v1'),
  referenceId: z.string().regex(/^[a-f0-9]{64}$/),
  imageSize: z.tuple([z.number().int().min(1).max(32768), z.number().int().min(1).max(32768)]),
  box: ModelRefBoxSchema,
  regionSize: z.tuple([z.number().int().min(1).max(32768), z.number().int().min(1).max(32768)]),
  sharpness: fraction,
  edgeSharpness: fraction,
  fineEnergy: fraction,
  edgeDensity: fraction,
  crispness: z.number().min(0).max(4),
  detailScore: fraction,
  boost: z.number().min(1).max(MAX_REFERENCE_DETAIL_BOOST),
}).strict();
export type ModelReferenceDetail = z.infer<typeof ModelReferenceDetailSchema>;
/** 原生正视图主体像素与局部复杂度提示：仅超高精度新建道具由装配阶段写入，旧模型不带此字段。 */
export const ModelDensityHintSchema = z.object({
  subjectPixels: z.number().finite().int().min(1).max(18_000_000),
  pixels: z.number().finite().int().min(0),
  complexity: z.number().finite().min(0).max(1),
  colorDetail: z.number().finite().min(0).max(1).optional(),
  region: z.enum(['upper', 'base', 'brush', 'wheel', 'other']),
}).strict().refine(d => d.pixels <= d.subjectPixels, '部件可见像素不得超过主体总像素');
export type ModelDensityHint = z.infer<typeof ModelDensityHintSchema>;

export const ModelPartSchema = z.object({
  name,
  group: name.optional(),
  shape: z.enum(['box', 'sphere', 'cylinder', 'cone', 'torus', 'rounded_box', 'lathe', 'extrude', 'tube']),
  color, position, size, rotation,
  metalness: fraction.optional(),
  roughness: fraction.optional(),
  emissive: color.optional(),
  emissiveIntensity: z.number().min(0).max(10).optional(),
  material: z.enum(modelMaterials).optional(),
  role: z.enum(modelRoles).optional(),
  bevel: z.number().min(0).max(0.5).optional(),
  profile: z.array(point2d).min(3).max(48).optional(),
  path: z.array(point3d).min(2).max(32).optional(),
  tubeRadius: z.number().min(0.002).max(2).optional(),
  polarCount: z.number().int().min(2).max(48).optional(),
  polarRadius: z.number().min(0).max(10).optional(),
  polarTilt: z.number().min(-90).max(90).optional(),
  refBox: ModelRefBoxSchema.optional(),
  referenceDetail: ModelReferenceDetailSchema.optional(),
  densityHint: ModelDensityHintSchema.optional(),
}).strict();
export type ModelPart = z.infer<typeof ModelPartSchema>;

const transform = {
  tint: color.optional(), size: size.optional(), rotation: rotation.optional(), position: position.optional(),
};
export const ModelNodeSchema = z.object({
  node: z.number().int().min(0).max(4095), hidden: z.boolean().optional(), ...transform,
}).strict();
export type ModelNode = z.infer<typeof ModelNodeSchema>;

export const ModelReviewGatesSchema = z.object({
  silhouette: z.number().min(1).max(10),
  topology: z.number().min(1).max(10),
  detail: z.number().min(1).max(10),
  material: z.number().min(1).max(10),
  sightline: z.number().min(1).max(10),
}).strict();
export type ModelReviewGates = z.infer<typeof ModelReviewGatesSchema>;

export const ModelReviewSchema = z.object({
  score: z.number().min(1).max(10),
  approved: z.boolean(),
  comment: z.string().trim().max(300).optional(),
  tags: z.array(z.string().trim().min(1).max(24)).max(8).optional(),
  gates: ModelReviewGatesSchema.optional(),
}).strict();
export type ModelReview = z.infer<typeof ModelReviewSchema>;

export const ModelSpecSchema = z.object({
  parts: z.array(ModelPartSchema).max(MAX_MODEL_PARTS),
  base: z.object({
    src: z.string().regex(/^[a-f0-9]{64}$/), ...transform,
    nodes: z.array(ModelNodeSchema).max(32)
      .refine(a => new Set(a.map(n => n.node)).size === a.length, '原模型部件编号重复').optional(),
  }).strict().optional(),
  review: ModelReviewSchema.optional(),
  densityDesign: DensityDesignSchema.optional(),
  scultaScript: z.string().max(40_000).optional(),
}).strict().refine(m => m.base || m.parts.length, '请导入模型或至少添加一个部件');
export type ModelSpec = z.infer<typeof ModelSpecSchema>;

export const ModelAssetSchema = z.object({
  id: AssetId,
  name,
  spec: ModelSpecSchema,
  series: AssetSeriesSchema.optional(),
}).strict();
export type ModelAsset = z.infer<typeof ModelAssetSchema>;

// 源场景中的固定部件沿用 8 位拾取编号，0 留给背景。
export const LiveAnimationSchema = z.object({
  asset: ModelAssetSchema,
  omit: z.array(z.number().int().min(1).max(255)).max(255)
    .refine(ids => new Set(ids).size === ids.length, '隐藏的场景部件编号重复').optional(),
}).strict();
export type LiveAnimation = z.infer<typeof LiveAnimationSchema>;

export const ModelLibrarySchema = z.object({
  revision: z.number().int().nonnegative().safe(), assets: z.array(ModelAssetSchema),
}).strict().refine(m => new Set(m.assets.map(a => a.id)).size === m.assets.length, '模型编号重复');
export type ModelLibrary = z.infer<typeof ModelLibrarySchema>;

const ModelActionSchema = z.object({
  key: z.string().regex(/^(?:crouch|talk|raise|run|offer|walk|ride|plan|clip:(?:0|[1-9]\d*))$/, '模型动作编号无效'),
  plan: ActionPlanSchema.optional(),
  speed: z.number().min(0.25).max(3),
  loop: z.boolean(),
}).strict().refine(a => (a.key === 'plan') === !!a.plan, '动作过程与动作类型不匹配');

// 镜头持有完整的模型快照，素材库改名、编辑、删除都不会改写已采用该模型的镜头。
export const ModelClipSchema = z.object({
  id: AssetId, asset: ModelAssetSchema, start: z.number().int().min(0).max(1799),
  end: z.number().int().min(1).max(1800), x: percent, y: percent, scale: z.number().min(5).max(300),
  label: name.optional(), category: z.enum(['prop', 'scene']).optional(),
  rotation, spin: z.number().min(-360).max(360), hidden: z.boolean().optional(),
  action: ModelActionSchema.optional(),
  outfit: OutfitSchema.optional(),
}).strict().refine(c => c.start < c.end, '3D 物体的出点须晚于入点')
  .refine(c => !c.outfit || c.asset.spec.base, '服装需要人物骨模')
  .refine(c => !c.action || c.asset.spec.base, '模型动作需要导入的基模');
export type ModelClip = z.infer<typeof ModelClipSchema>;
