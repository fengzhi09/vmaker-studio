import { z } from 'zod';
import { DetailLevelSchema } from './detail';

/** 本机道具结构设计稿重建引擎（按用户显式选择执行，服务端不做自动降级或回退）。 */
export const PropStructurePurposeSchema = z.literal('prop-structure');
export type PropStructurePurpose = z.infer<typeof PropStructurePurposeSchema>;

export const PROP_RECONSTRUCTION_ENGINES = ['pixal3d-mv', 'hunyuan3d-2mv', 'visual-hull'] as const;
export const PropReconstructionEngineSchema = z.enum(PROP_RECONSTRUCTION_ENGINES);
export type PropReconstructionEngine = z.infer<typeof PropReconstructionEngineSchema>;

/** 与项目现有道具/人物高度范围保持一致。 */
export const PROP_RECONSTRUCTION_HEIGHT_MIN_M = 0.05;
export const PROP_RECONSTRUCTION_HEIGHT_MAX_M = 5;
export const PROP_RECONSTRUCTION_DEFAULT_HEIGHT_M = 1;

const MEDIA_ID_RE = /^[0-9a-f]{64}$/;
const mediaId = z.string().regex(MEDIA_ID_RE, '图片编号需为 64 位小写十六进制');

/** 视图来源：单张 6 列×5 行 30 格结构设计稿；兼容读取旧分文件正面/左侧/背面三图，重建请求仅接受严格单张。 */
export const PropReconstructionViewsSchema = z.union([
  z.object({ sheet: mediaId }).strict(),
  z.object({ front: mediaId, left: mediaId, back: mediaId }).strict(),
]);
export type PropReconstructionViews = z.infer<typeof PropReconstructionViewsSchema>;

export const PropReconstructionRequestSchema = z.object({
  engine: PropReconstructionEngineSchema,
  detail: DetailLevelSchema,
  heightM: z.number().finite('高度需为有限数字')
    .min(PROP_RECONSTRUCTION_HEIGHT_MIN_M, '高度需在 0.05-5 米之间')
    .max(PROP_RECONSTRUCTION_HEIGHT_MAX_M, '高度需在 0.05-5 米之间')
    .optional(),
  views: PropReconstructionViewsSchema,
}).strict();
export type PropReconstructionRequest = z.infer<typeof PropReconstructionRequestSchema>;

const iou = z.number().finite('IoU 需为有限数字').min(0).max(1);

/** 重建结果只描述静态网格与结构设计稿回投 IoU，不代表完整几何或动作还原通过。 */
export const PropReconstructionResultSchema = z.object({
  src: z.string().regex(MEDIA_ID_RE, '模型编号需为 64 位小写十六进制'),
  engine: PropReconstructionEngineSchema,
  triangles: z.number().int().positive().max(9_000_000),
  iou: z.object({ front: iou, left: iou, back: iou }).strict(),
  warnings: z.array(z.string().max(500)).max(64),
}).strict();
export type PropReconstructionResult = z.infer<typeof PropReconstructionResultSchema>;

const EngineAvailabilitySchema = z.object({
  available: z.boolean(),
  reason: z.string().max(300).optional(),
}).strict();
export type PropReconstructionEngineAvailability = z.infer<typeof EngineAvailabilitySchema>;

export const PropReconstructionStatusSchema = z.object({
  engines: z.object({
    'pixal3d-mv': EngineAvailabilitySchema,
    'hunyuan3d-2mv': EngineAvailabilitySchema,
    'visual-hull': EngineAvailabilitySchema,
  }).strict(),
}).strict();
export type PropReconstructionStatus = z.infer<typeof PropReconstructionStatusSchema>;
