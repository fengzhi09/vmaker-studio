import { z } from 'zod';
import {
  PROP_RECONSTRUCTION_HEIGHT_MAX_M,
  PROP_RECONSTRUCTION_HEIGHT_MIN_M,
} from './reconstruction';
import { DensityGuideSchema } from './density-grade-schema';

const MEDIA_ID_RE = /^[0-9a-f]{64}$/;
const finite = (message: string) => z.number().finite(message);
const id = (message: string) => z.string().regex(MEDIA_ID_RE, message);

const unitAxis = z.tuple([
  finite('旋转轴需为有限数字').min(-1).max(1),
  finite('旋转轴需为有限数字').min(-1).max(1),
  finite('旋转轴需为有限数字').min(-1).max(1),
]).refine(([x, y, z]) => Math.abs(Math.hypot(x, y, z) - 1) <= 1e-3, '旋转轴需为单位向量');
export type IndustrialAuditAxis = z.infer<typeof unitAxis>;

export const IndustrialAuditRotorSchema = z.object({
  name: z.string().refine((s) => s.trim().length > 0 && Array.from(s).length <= 160, '旋转件名称需为 1-160 字'),
  axis: unitAxis,
  minGapMm: finite('最小间距需为有限数字'),
  maxGapMm: finite('最大间距需为有限数字'),
}).strict();
export type IndustrialAuditRotor = z.infer<typeof IndustrialAuditRotorSchema>;

const silhouetteIou = finite('IoU 需为有限数字').min(0, 'IoU 需在 0-1 之间').max(1, 'IoU 需在 0-1 之间');

export const IndustrialAuditRequestSchema = z.object({
  sheet: id('结构设计稿编号需为 64 位小写十六进制'),
  src: id('模型编号需为 64 位小写十六进制'),
  heightM: finite('高度需为有限数字')
    .min(PROP_RECONSTRUCTION_HEIGHT_MIN_M, '高度需在 0.05-5 米之间')
    .max(PROP_RECONSTRUCTION_HEIGHT_MAX_M, '高度需在 0.05-5 米之间'),
}).strict();
export type IndustrialAuditRequest = z.infer<typeof IndustrialAuditRequestSchema>;

const sizeComponent = finite('尺寸需为有限数字').positive('尺寸需为正数').max(1000, '尺寸超出范围');

/** Python 引擎 stdout 唯一成功输出契约；失败输出 {"error": ...} 由服务端单独解析。 */
export const IndustrialAuditMeasurementsSchema = z.object({
  subjectPixels: z.number().int('主体像素数需为整数').positive('主体像素数需为正整数').max(18_000_000, '主体像素数超出上限'),
  validTriangles: z.number().int('有效三角面需为整数').positive('有效三角面需为正整数').max(2_000_000, '有效三角面超出上限'),
  degenerateTriangles: z.number().int('退化三角面需为整数').min(0, '退化三角面不能为负数').max(2_000_000, '退化三角面超出上限'),
  sizeM: z.tuple([sizeComponent, sizeComponent, sizeComponent]),
  iou: z.object({
    front: silhouetteIou,
    left: silhouetteIou,
    back: silhouetteIou,
  }).strict(),
  rotors: z.array(IndustrialAuditRotorSchema).max(120, '旋转件数量超过上限'),
  warnings: z.array(z.string().max(500, '单条警告最多 500 字')).max(64, '警告数量超过上限'),
}).strict();
export type IndustrialAuditMeasurements = z.infer<typeof IndustrialAuditMeasurementsSchema>;

/** 复核结果只描述拿来对照的两份文件，不代表制造合格，也不推断转向。 */
export const IndustrialAuditResultSchema = z.object({
  schema: z.literal('vmaker.industrial-audit.v1'),
  sheet: id('结构设计稿编号需为 64 位小写十六进制'),
  src: id('模型编号需为 64 位小写十六进制'),
  heightM: finite('高度需为有限数字')
    .min(PROP_RECONSTRUCTION_HEIGHT_MIN_M, '高度需在 0.05-5 米之间')
    .max(PROP_RECONSTRUCTION_HEIGHT_MAX_M, '高度需在 0.05-5 米之间'),
  subjectPixels: z.number().int('主体像素数需为整数').positive('主体像素数需为正整数').max(18_000_000, '主体像素数超出上限'),
  validTriangles: z.number().int('有效三角面需为整数').positive('有效三角面需为正整数').max(2_000_000, '有效三角面超出上限'),
  degenerateTriangles: z.number().int('退化三角面需为整数').min(0, '退化三角面不能为负数').max(2_000_000, '退化三角面超出上限'),
  sizeM: z.tuple([sizeComponent, sizeComponent, sizeComponent]),
  iou: z.object({
    front: silhouetteIou,
    left: silhouetteIou,
    back: silhouetteIou,
  }).strict(),
  rotors: z.array(IndustrialAuditRotorSchema).max(120, '旋转件数量超过上限'),
  warnings: z.array(z.string().max(500, '单条警告最多 500 字')).max(64, '警告数量超过上限'),
  ratio: finite('面素比需为有限数字').min(0, '面素比不能为负数'),
  heightErrorMm: finite('高度误差需为有限数字'),
  densityGuide: DensityGuideSchema.optional(),
  reviewRequired: z.literal(true),
}).strict();
export type IndustrialAuditResult = z.infer<typeof IndustrialAuditResultSchema>;
