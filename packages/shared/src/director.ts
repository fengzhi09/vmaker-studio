import { z } from 'zod';
import { AnimationAssetSchema, ImageAssetSchema } from './index';
import type { ModelSpec } from './model';

/**
 * 三维导演镜头参数。手动表单和 AI 生成共用这一份白名单结构，浏览器与服务端都按它校验。
 * 服务端只把这里通过校验的字段写给 Godot，浏览器从不传路径或代码。
 */

export const DIRECTOR_FPS = 30;
export const DIRECTOR_MAX_SECONDS = 10;
export const DIRECTOR_WIDTH = 1280;
/** 编辑台按 16:9 cover 绘制一切画面，导演台的静帧和视频沿用同一画幅才能直接进入候选、剪辑与导出。 */
export const DIRECTOR_HEIGHT = 720;
export const directorMoves = ['fixed', 'push', 'orbit'] as const;
export const directorLights = ['studio', 'warm', 'stage'] as const;

export const directorLabels = {
  move: { fixed: '固定', push: '推近', orbit: '环绕' } as const,
  light: { studio: '棚拍', warm: '暖色', stage: '舞台' } as const,
};

export const DirectorModelSchema = z.string().regex(/^[a-f0-9]{64}$/, '模型编号无效');
/** 动作名只是模型里已有动画的名称，渲染时由 Godot 报告的清单再核对一次。 */
export const DirectorActionSchema = z.string().trim().min(1).max(64)
  .regex(/^[^\p{Cc}\p{Cs}\u007f]+$/u, '动作名含非法字符');

export const DirectorShotSchema = z.object({
  move: z.enum(directorMoves),
  light: z.enum(directorLights),
  seconds: z.number().finite().min(1, '时长至少 1 秒').max(DIRECTOR_MAX_SECONDS, `时长最多 ${DIRECTOR_MAX_SECONDS} 秒`)
    .multipleOf(0.5, '时长需为 0.5 秒的整数倍'),
  angle: z.number().finite().min(-180, '方位角需在 -180 到 180 之间').max(180, '方位角需在 -180 到 180 之间').default(25),
  tilt: z.number().finite().min(-10, '俯仰角需在 -10 到 60 之间').max(60, '俯仰角需在 -10 到 60 之间').default(12),
  action: DirectorActionSchema.optional(),
}).strict();
export type DirectorShot = z.infer<typeof DirectorShotSchema>;

/** 取静帧的位置占镜头时长的比例，只属于出图请求，不写进镜头参数。 */
export const DirectorStillRequestSchema = z.object({
  src: DirectorModelSchema, shot: DirectorShotSchema, at: z.number().finite().min(0).max(1).default(0.5),
}).strict();
export const DirectorClipRequestSchema = z.object({ src: DirectorModelSchema, shot: DirectorShotSchema }).strict();
export const DirectorSuggestRequestSchema = z.object({
  projectId: z.string().uuid(),
  prompt: z.string().trim().min(1, '请描述想要的镜头').max(300, '镜头描述最多 300 字')
    .regex(/^[^\p{Cc}\p{Cs}\u007f]+$/u, '镜头描述含非法字符'),
  animations: z.array(DirectorActionSchema).max(64),
}).strict();

/** Godot 载入模型后报告的事实。没有动画的模型不出动作选项。 */
export const DirectorFactsSchema = z.object({
  meshes: z.number().int().nonnegative(),
  skeletons: z.number().int().nonnegative(),
  animations: z.array(z.object({ name: DirectorActionSchema, seconds: z.number().nonnegative() }).strict()).max(64),
}).strict();
export type DirectorFacts = z.infer<typeof DirectorFactsSchema>;

export const DirectorStillSchema = z.object({
  image: ImageAssetSchema, shot: DirectorShotSchema, facts: DirectorFactsSchema,
}).strict();
export const DirectorClipSchema = z.object({
  animation: AnimationAssetSchema, shot: DirectorShotSchema, facts: DirectorFactsSchema,
}).strict();
export const DirectorSuggestSchema = z.object({
  shot: DirectorShotSchema, note: z.string().max(300),
}).strict();
export type DirectorSuggest = z.infer<typeof DirectorSuggestSchema>;

export const DIRECTOR_DEFAULT_SHOT: DirectorShot = { move: 'push', light: 'studio', seconds: 3, angle: 25, tilt: 12 };

/** 只有原样导入的 GLB 才交给导演台。带部件、着色或隐藏改动的模型不会渲染这些改动，所以不显示入口。 */
export function directorSupported(spec: ModelSpec | undefined): boolean {
  return !!spec?.base && spec.parts.length === 0 && Object.keys(spec.base).length === 1;
}

export function directorFrames(shot: DirectorShot): number {
  return Math.round(shot.seconds * DIRECTOR_FPS);
}

/** 写入素材的说明，编辑台用它辨认画面来源和镜头设置。 */
export function directorPrompt(model: string, shot: DirectorShot): string {
  return ['三维导演 · ' + model, directorSummary(shot)].join('｜');
}

export function directorSummary(shot: DirectorShot): string {
  return [
    directorLabels.move[shot.move], directorLabels.light[shot.light], shot.seconds + ' 秒',
    `机位 ${Math.round(shot.angle)}° / ${Math.round(shot.tilt)}°`,
    shot.action === undefined ? '静止' : '动作「' + shot.action + '」',
  ].join(' · ');
}
