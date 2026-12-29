import { z } from 'zod';
import { AssetId, CharacterBriefSchema, CharacterBuildSchema } from './library';

const name = z.string().trim().regex(/^[^\p{Cs}\p{Cc}\u2028\u2029]{1,24}$/u, '名称需 1 到 24 字');
const color = z.string().regex(/^#[\da-f]{6}$/i, '颜色应为 #RRGGBB');
const { sheet: image, style } = CharacterBuildSchema.shape;
export const OutfitRowsSchema = z.union([z.literal(3), z.literal(4), z.literal(5)]);
export const OutfitSchema = z.object({
  id: AssetId, name, style, texture: image, color, trim: color,
  repeat: z.number().min(.5).max(3).default(1),
  hem: z.number().min(.85).max(1.3).default(1),
  sleeve: z.number().min(.85).max(1.3).default(1),
  fold: z.number().min(.7).max(1.3).default(1),
  sheet: image.optional(), reference: image.optional(), rows: OutfitRowsSchema.optional(),
  description: CharacterBriefSchema.refine(Boolean).optional(),
}).strict().refine(o => !!o.sheet === !!o.rows && (!o.reference || !!o.sheet), '请同时保存换装总图与动作行数');
export type Outfit = z.infer<typeof OutfitSchema>;

const progress = z.number().min(0).max(100);
export const ActionStepSchema = z.object({
  key: z.enum(['crouch', 'talk', 'raise', 'run', 'offer', 'walk']),
  from: progress, to: progress, seconds: z.number().min(.1).max(10),
  ease: z.enum(['linear', 'smooth']),
}).strict();
export type ActionStep = z.infer<typeof ActionStepSchema>;
export const ActionPlanSchema = z.object({
  id: AssetId, name, steps: z.array(ActionStepSchema).min(1).max(12),
}).strict().refine(p => p.steps.reduce((sum, step) => sum + step.seconds, 0) <= 60, '动作最长 60 秒');
export type ActionPlan = z.infer<typeof ActionPlanSchema>;

export const CharacterPartsSchema = z.object({
  revision: z.number().int().nonnegative().safe(),
  outfits: z.array(OutfitSchema), plans: z.array(ActionPlanSchema),
}).strict().refine(({ outfits, plans }) => {
  const ids = [...outfits, ...plans].map(asset => asset.id);
  return ids.length === new Set(ids).size;
}, '服装或动作编号重复');
export type CharacterParts = z.infer<typeof CharacterPartsSchema>;
