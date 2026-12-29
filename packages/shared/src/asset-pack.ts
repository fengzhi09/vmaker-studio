import { z } from 'zod';
import { AssetSeriesSchema, LibraryAssetSchema } from './library';
import { ModelAssetSchema } from './model';
import { AudioLibraryAssetSchema } from './sound';

const HEX64_RE = /^[a-f0-9]{64}$/;

export const AssetPackFileSchema = z.object({
  kind: z.enum(['image', 'audio', 'model']),
  id: z.string().regex(HEX64_RE, '文件 SHA-256 编号无效'),
  base64: z.string().min(1).max(90 * 1024 * 1024),
}).strict();
export type AssetPackFile = z.infer<typeof AssetPackFileSchema>;

export const AssetPackSchema = z.object({
  version: z.literal(1),
  exportedAt: z.string().max(40).optional(),
  sourceSeries: AssetSeriesSchema.optional(),
  assets: z.array(LibraryAssetSchema).max(500),
  models: z.array(ModelAssetSchema).max(500),
  audios: z.array(AudioLibraryAssetSchema).max(500),
  files: z.array(AssetPackFileSchema).max(1000).optional(),
}).strict();
export type AssetPack = z.infer<typeof AssetPackSchema>;

export const AssetCloneRequestSchema = z.object({
  sourceSeries: AssetSeriesSchema.optional(),
  targetSeries: z.union([AssetSeriesSchema, z.null()]).optional(),
  assetIds: z.array(z.string().uuid()).max(200).optional(),
  modelIds: z.array(z.string().uuid()).max(200).optional(),
  audioIds: z.array(z.string().uuid()).max(200).optional(),
}).strict();
export type AssetCloneRequest = z.infer<typeof AssetCloneRequestSchema>;

export const AssetExportRequestSchema = z.object({
  series: AssetSeriesSchema.optional(),
  assetIds: z.array(z.string().uuid()).max(200).optional(),
  modelIds: z.array(z.string().uuid()).max(200).optional(),
  audioIds: z.array(z.string().uuid()).max(200).optional(),
  includeFiles: z.boolean().optional(),
}).strict();
export type AssetExportRequest = z.infer<typeof AssetExportRequestSchema>;

export const AssetImportRequestSchema = z.object({
  pack: AssetPackSchema,
  // null 表示明确导入全局通用库；省略时沿用旧协议回退到资产包来源项目。
  targetSeries: z.union([AssetSeriesSchema, z.null()]).optional(),
}).strict();
export type AssetImportRequest = z.infer<typeof AssetImportRequestSchema>;
