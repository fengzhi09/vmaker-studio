import { z } from 'zod';

export const MAX_OVERLAYS = 8;
export const MAX_KEYS = 64;
const source = z.string().regex(/^[a-f0-9]{64}$/);
const frame = z.number().int().min(0).max(1799);
const span = { start: frame, end: z.number().int().min(1).max(1800) };
const validSpan = (s: { start: number; end: number }) => s.start < s.end;
const edge = z.number().min(0).max(95);
const crop = z.object({ left: edge, right: edge, top: edge, bottom: edge }).strict()
  .refine(c => c.left + c.right <= 95 && c.top + c.bottom <= 95, '裁切后至少保留 5% 的宽高');
const center = z.number().min(-100).max(200);
const pose = { x: center, y: center, scale: z.number().min(1).max(500) };
const key = z.object({
  ...pose, frame, ease: z.enum(['linear', 'in', 'out', 'smooth', 'hold']),
}).strict();
const visual = {
  ...pose,
  crop: crop.optional(),
  keys: z.array(key).max(MAX_KEYS)
    .refine(keys => keys.every((k, i) => i === 0 || k.frame > keys[i - 1].frame), '关键帧须按时间排列且不能重复')
    .optional(),
};
const main = z.object(visual).strict();
const overlay = z.object({
  ...visual, ...span, id: z.string().uuid(), src: source,
  video: z.object({ ...span, frames: z.number().int().min(1).max(1800) }).strict()
    .refine(v => validSpan(v) && v.end <= v.frames, '叠加视频入出点须在源范围内').optional(),
  name: z.string().trim().min(1).max(80).regex(/^[^\p{Cc}\p{Cs}]+$/u), hidden: z.boolean().optional(),
}).strict().refine(validSpan, '叠加画面的出点须晚于入点');

export const MotionSchema = z.object({
  main: main.optional(),
  layers: z.array(overlay).max(MAX_OVERLAYS)
    .refine(items => new Set(items.map(s => s.id.toLowerCase())).size === items.length, '叠加画面编号重复')
    .optional(),
  trim: z.object({ src: source, ...span }).strict().refine(validSpan, '源视频出点须晚于入点').optional(),
  transition: z.object({
    kind: z.enum(['black', 'white', 'wipe', 'dissolve']),
    frames: z.number().int().min(2).max(60),
  }).strict().optional(),
}).strict();
export type Motion = z.infer<typeof MotionSchema>;
export type VisualLayer = z.infer<typeof main>;
export type Overlay = z.infer<typeof overlay>;
export type MotionKey = z.infer<typeof key>;
export type Pose = Pick<VisualLayer, 'x' | 'y' | 'scale'>;

/** 改变镜头时长时同比分配本镜图层和关键帧。被压到同一帧的关键帧保留后一个。 */
export function resizeMotion(motion: Motion, before: number, after: number): Motion {
  function resize<T extends VisualLayer>(layer: T): T {
    if (!layer.keys?.length) return layer;
    const keys = new Map<number, MotionKey>();
    for (const key of layer.keys) {
      const frame = Math.round(key.frame * (after - 1) / (before - 1));
      keys.set(frame, { ...key, frame });
    }
    return { ...layer, keys: [...keys.values()] };
  }
  const next = { ...motion };
  if (motion.main) next.main = resize(motion.main);
  if (motion.layers) next.layers = motion.layers.map(layer => ({
    ...resize(layer),
    start: Math.floor(layer.start * after / before),
    end: Math.ceil(layer.end * after / before),
  }));
  return next;
}
