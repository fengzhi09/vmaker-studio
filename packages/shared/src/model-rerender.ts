import { z } from 'zod';

export const ModelRerenderSourceSchema = z.object({
  source: z.string().regex(/^[a-f0-9]{64}$/, '镜头编号无效'),
}).strict();
export type ModelRerenderSource = z.infer<typeof ModelRerenderSourceSchema>;

export const ModelRerenderResultSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/, '新镜头编号无效'),
  frames: z.number().int().min(1).max(1800),
}).strict();
export type ModelRerenderResult = z.infer<typeof ModelRerenderResultSchema>;
