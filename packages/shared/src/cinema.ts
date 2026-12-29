import { z } from 'zod';
import { assetFields } from './library';

export const cameraOptions = {
  framing: ['远景', '全景', '中景', '近景', '特写'],
  angle: ['平视', '仰拍', '俯拍', '高位俯拍'],
  move: ['固定', '缓推', '后拉', '跟拍', '弧移'],
  focus: ['深焦', '浅焦'],
  light: ['晨雾侧光', '正午顺光', '夕阳逆光', '冷调侧光', '暖调侧光'],
} as const;

export const CameraSchema = z.object({
  framing: z.enum(cameraOptions.framing).optional(),
  angle: z.enum(cameraOptions.angle).optional(),
  move: z.enum(cameraOptions.move).optional(),
  focus: z.enum(cameraOptions.focus).optional(),
  light: z.enum(cameraOptions.light).optional(),
}).strict();
export type Camera = z.infer<typeof CameraSchema>;

// 给 1000 字原画面说明和上片文案留足空间，首尾状态等长，便于相邻镜头衔接。
export const cinemaLimits = { character: 70, scene: 52, start: 32, action: 44, end: 32 } as const;
const description = (max: number) => z.string()
  .refine(s => s.trim().length > 0 && Array.from(s).length <= max, `分镜设定需为 1-${max} 字`)
  .refine(s => !/[\p{Cs}\p{Cc}]|<\/?think(?:ing)?\b/iu.test(s), '分镜设定含非法字符')
  .optional();

export const ReferenceSchema = z.string().regex(/^[0-9a-f]{64}$/, '参考图编号无效');
export const DirectorCinemaSchema = CameraSchema.extend({
  character: description(cinemaLimits.character),
  scene: description(cinemaLimits.scene),
  start: description(cinemaLimits.start),
  action: description(cinemaLimits.action),
  end: description(cinemaLimits.end),
});
export const CinemaSchema = DirectorCinemaSchema.extend({
  reference: ReferenceSchema.optional(),
  sceneReference: ReferenceSchema.optional(),
  screenVideoId: ReferenceSchema.optional(),
  renderQuality: z.enum(['studio', 'ultra', 'photoreal']).optional(),
  ...assetFields,
});
export type Cinema = z.infer<typeof CinemaSchema>;
