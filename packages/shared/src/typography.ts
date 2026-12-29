import { z } from 'zod';

const animation = z.enum(['none', 'fade', 'rise', 'slide', 'pop', 'zoom', 'wipe', 'typewriter']);
const color = z.string().regex(/^#[0-9a-f]{6}$/i, '花字颜色需为 #rrggbb');
const duration = z.number().int().min(1).max(1800);

export const effectFields = {
  start: z.number().int().min(0).max(1799).optional(),
  end: duration.optional(),
  hidden: z.boolean().optional(),
  stroke: color.optional(),
  strokeWidth: z.number().int().min(0).max(16).optional(),
  shadow: color.optional(),
  background: color.optional(),
  enter: animation.optional(),
  exit: animation.optional(),
  enterFrames: duration.optional(),
  exitFrames: duration.optional(),
};
