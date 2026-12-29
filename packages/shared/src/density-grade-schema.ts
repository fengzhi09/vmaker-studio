import { z } from 'zod';

export const DENSITY_STYLES = ['cartoon', 'industrial', 'realistic'] as const;
export const DENSITY_SHELLS = ['plastic', 'paint'] as const;
export const DENSITY_GLOSSES = ['auto', 'matte', 'satin', 'glossy'] as const;
export const DENSITY_COLORS = ['auto', 'plain', 'split', 'intricate'] as const;
export const DENSITY_REGIONS = ['upper', 'base', 'wheel', 'brush', 'other'] as const;
export const DENSITY_DETAILS = ['low', 'medium', 'high', 'ultra'] as const;

const unit = z.number().finite().min(0).max(1);
const sizeComponent = z.number().finite().positive().max(1000);
const chars = (min: number, max: number, message: string) =>
  z.string().refine((value) => {
    const len = Array.from(value).length;
    return len >= min && len <= max;
  }, message);

const densityKey = chars(1, 40, '选型键需为 1-40 字').refine(
  (value) => !/[\p{Cs}\p{Cc}]/u.test(value),
  '选型键包含无效字符',
);

export const DensityRatiosSchema = z.object({
  low: z.number().finite().positive().max(10),
  medium: z.number().finite().positive().max(10),
  high: z.number().finite().positive().max(10),
  ultra: z.number().finite().positive().max(10),
}).strict();
export type DensityRatiosValue = z.infer<typeof DensityRatiosSchema>;

/** 服务端从 SQLite 密度库查到的单组选型快照，与 GLB/spec 复核共用。 */
export const DensityProfileSchema = z.object({
  version: z.number().int().min(1).max(1000),
  styleLabel: chars(1, 60, '风格名称需为 1-60 字'),
  materialLabel: chars(1, 60, '材质名称需为 1-60 字'),
  formLabel: chars(1, 60, '体形名称需为 1-60 字'),
  roughness: unit,
  metalness: unit,
  clearcoat: unit,
  materialFactor: z.number().finite().positive().max(10),
  formFactor: z.number().finite().positive().max(10),
  styleFactor: z.number().finite().positive().max(10),
  ratios: DensityRatiosSchema,
  detail: z.enum(DENSITY_DETAILS),
  prompt: chars(1, 86, '生成提示词需为 1-86 字'),
}).strict();
export type DensityProfileValue = z.infer<typeof DensityProfileSchema>;

export const DensityDesignSchema = z.object({
  style: densityKey,
  shell: densityKey,
  form: densityKey,
  gloss: z.enum(DENSITY_GLOSSES),
  color: z.enum(DENSITY_COLORS),
  profile: DensityProfileSchema.optional(),
}).strict();
export type DensityDesignValue = z.infer<typeof DensityDesignSchema>;

/** 客户端请求只能提交五个选择字段，禁止塞入服务端快照 profile。 */
export const DensityDesignSelectionSchema = DensityDesignSchema.omit({ profile: true }).strict();
export type DensityDesignSelection = z.infer<typeof DensityDesignSelectionSchema>;

const optionList = z.array(z.object({
  key: densityKey,
  label: chars(1, 60, '名称需为 1-60 字'),
}).strict()).min(1).max(200);

export const DensityCatalogSchema = z.object({
  version: z.number().int().min(1).max(1000),
  styles: optionList,
  materials: optionList,
  forms: optionList,
}).strict();
export type DensityCatalog = z.infer<typeof DensityCatalogSchema>;

export const DensityLookupQuerySchema = z.object({
  style: densityKey,
  shell: densityKey,
  form: densityKey,
  detail: z.enum(DENSITY_DETAILS),
}).strict();
export type DensityLookupQuery = z.infer<typeof DensityLookupQuerySchema>;

const itemName = z.string().refine(
  (value) => {
    const count = Array.from(value).length;
    return count >= 1 && count <= 160;
  },
  '部件名称需为 1-160 字',
);

export const DensityGradeInputSchema = z.object({
  sizeM: z.tuple([sizeComponent, sizeComponent, sizeComponent]),
  shape: chars(1, 64, '形状名称需为 1-64 字'),
  region: z.enum(DENSITY_REGIONS),
  roughness: unit,
  metalness: unit,
  colorDetail: unit,
  complexity: unit,
  fiber: z.boolean(),
}).strict();
export type DensityGradeInputValue = z.infer<typeof DensityGradeInputSchema>;

export const DensityGuideItemSchema = z.object({
  name: itemName,
  instances: z.number().int().min(1).max(120),
  pixels: z.number().int().min(0).max(18_000_000),
  triangles: z.number().int().min(0).max(9_000_000),
  input: DensityGradeInputSchema,
}).strict();
export type DensityGuideItem = z.infer<typeof DensityGuideItemSchema>;

/** GLB 根 SceneRoot.extras.densityGuide 与复核结果共用的预算记录契约。 */
export const DensityGuideSchema = z.object({
  version: z.literal(1),
  design: DensityDesignSchema,
  items: z.array(DensityGuideItemSchema).min(1).max(120).refine(
    (items) => new Set(items.map((item) => item.name)).size === items.length,
    '预算记录部件名称重复',
  ),
}).strict();
export type DensityGuide = z.infer<typeof DensityGuideSchema>;
