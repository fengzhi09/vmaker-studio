import { z } from 'zod';

export const detailLevels = ['low', 'medium', 'high', 'ultra'] as const;
export const DetailLevelSchema = z.enum(detailLevels);
export type DetailLevel = z.infer<typeof DetailLevelSchema>;
export const DEFAULT_DETAIL_LEVEL: DetailLevel = 'medium';
export const detailRank = (level: DetailLevel): number => detailLevels.indexOf(level);
export * from './master-profile';
