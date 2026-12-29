import { z } from 'zod';
import { DetailLevelSchema } from './detail';
import { DensityDesignSelectionSchema } from './density-grade-schema';
import { ModelSpecSchema } from './model';
import {
  PROP_RECONSTRUCTION_HEIGHT_MAX_M,
  PROP_RECONSTRUCTION_HEIGHT_MIN_M,
  PropReconstructionViewsSchema,
} from './reconstruction';

const MEDIA_ID_RE = /^[0-9a-f]{64}$/;
const NAME_MAX = 40;
const MAX_MODEL_PARTS = 120;

const label = z.string().regex(/^[^\p{Cs}\p{Cc}]{1,100}$/u, '名称需为 1-100 个有效字符');
const finite = (message: string) => z.number().finite(message);

const centerCoord = finite('中心坐标需为有限数字').min(-100, '中心坐标超出范围').max(100, '中心坐标超出范围');
const radiusM = finite('半径需为有限数字').min(0, '半径不能为负数').max(100, '半径超出范围');
const gapMm = finite('离地间隙需为有限数字').min(-100000, '离地间隙超出范围').max(100000, '离地间隙超出范围');
const sizeComponent = finite('尺寸需为有限数字').positive('尺寸需为正数').max(1000, '尺寸超出范围');
const pixels = finite('像素误差需为有限数字').min(0, '像素误差不能为负数').max(100000, '像素误差超出范围');

export const ASSEMBLY_FIT_GROUP_KINDS = ['wheel', 'brush'] as const;
export const AssemblyFitGroupKindSchema = z.enum(ASSEMBLY_FIT_GROUP_KINDS);
export type AssemblyFitGroupKind = z.infer<typeof AssemblyFitGroupKindSchema>;

export const ASSEMBLY_FIT_AXES = ['X', 'Y', 'Z'] as const;
export const AssemblyFitAxisSchema = z.enum(ASSEMBLY_FIT_AXES);
export type AssemblyFitAxis = z.infer<typeof AssemblyFitAxisSchema>;

export const ASSEMBLY_FIT_SOURCES = ['front', 'left', 'back', 'prior'] as const;
export const AssemblyFitSourceSchema = z.enum(ASSEMBLY_FIT_SOURCES);
export type AssemblyFitSource = z.infer<typeof AssemblyFitSourceSchema>;

/** 装配分组：axis 为旋转轴线（旋向未知），gapMm 正数离地、负数入地。 */
export const AssemblyFitGroupSchema = z.object({
  name: label,
  kind: AssemblyFitGroupKindSchema,
  axis: AssemblyFitAxisSchema,
  centerM: z.tuple([centerCoord, centerCoord, centerCoord]),
  radiusM,
  gapMm,
  source: AssemblyFitSourceSchema,
}).strict();
export type AssemblyFitGroup = z.infer<typeof AssemblyFitGroupSchema>;

/** sizeM 按宽、高、深排列；beforePx/afterPx 仅是已匹配约束的像素 RMS，不代表全图质量。 */
export const AssemblyFitReportSchema = z.object({
  sizeM: z.tuple([sizeComponent, sizeComponent, sizeComponent]),
  beforePx: pixels,
  afterPx: pixels,
  groups: z.array(AssemblyFitGroupSchema).max(MAX_MODEL_PARTS, '装配分组数量超过上限'),
  warnings: z.array(z.string().max(500)).max(64, '警告数量超过上限'),
}).strict();
export type AssemblyFitReport = z.infer<typeof AssemblyFitReportSchema>;

const purePartsSpec = ModelSpecSchema
  .refine((spec) => !spec.base, '装配拟合只接受纯部件模型，请先移除导入基模')
  .refine((spec) => !spec.scultaScript, '装配拟合只接受纯部件模型，不接受脚本建模数据')
  .refine((spec) => !spec.densityDesign?.profile, '客户端不能提交密度配置快照，请仅提交五个选型字段')
  .refine((spec) => spec.parts.some((part) => part.role === 'rotor'), '装配拟合需要包含转子部件的可动模型');

const assemblyFitBaseFields = {
  name: z.string().trim().min(1, `名称需为 1-${NAME_MAX} 字`).max(NAME_MAX, `名称需为 1-${NAME_MAX} 字`),
  views: PropReconstructionViewsSchema,
  heightM: z.number().finite('高度需为有限数字')
    .min(PROP_RECONSTRUCTION_HEIGHT_MIN_M, '高度需在 0.05-5 米之间')
    .max(PROP_RECONSTRUCTION_HEIGHT_MAX_M, '高度需在 0.05-5 米之间'),
  detail: DetailLevelSchema,
};

/** 旧模板分支：必须有先验纯部件模型；严格对象拒绝任何 source 字段。 */
export const AssemblyFitSpecRequestSchema = z.object({
  ...assemblyFitBaseFields,
  spec: purePartsSpec,
}).strict();
export type AssemblyFitSpecRequest = z.infer<typeof AssemblyFitSpecRequestSchema>;

/** 无模板分支：只由三视图观测生成纯部件，必须显式声明 source:'views' 且禁止 spec。 */
export const AssemblyFitViewsRequestSchema = z.object({
  ...assemblyFitBaseFields,
  source: z.literal('views'),
  densityDesign: DensityDesignSelectionSchema.optional(),
}).strict();
export type AssemblyFitViewsRequest = z.infer<typeof AssemblyFitViewsRequestSchema>;

/** 手动触发的参数装配拟合请求：两分支严格互斥，不触发任何本地 3D 生成模型。 */
export const AssemblyFitRequestSchema = z.union([
  AssemblyFitSpecRequestSchema,
  AssemblyFitViewsRequestSchema,
]);
export type AssemblyFitRequest = z.infer<typeof AssemblyFitRequestSchema>;

export const AssemblyFitResultSchema = z.object({
  src: z.string().regex(MEDIA_ID_RE, '模型编号需为 64 位小写十六进制'),
  spec: ModelSpecSchema
    .refine((spec) => !spec.base, '装配拟合结果不能包含导入基模')
    .refine((spec) => !spec.scultaScript, '装配拟合结果不能包含脚本建模数据'),
  report: AssemblyFitReportSchema,
}).strict();
export type AssemblyFitResult = z.infer<typeof AssemblyFitResultSchema>;
