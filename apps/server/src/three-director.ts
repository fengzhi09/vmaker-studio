import { z } from 'zod';
import { auditAndRepairStageDirection, type Camera } from '@vmaker/shared';
import { buildAdaDirectorGuidance } from './ada-3d.js';
import { filmChat, getClipTarget } from './ai-provider.js';
import type { UsageContext } from './usage.js';

const Vec3 = z.tuple([z.number().min(-40).max(40), z.number().min(-10).max(40), z.number().min(-40).max(40)]);
const HexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/);

export const StageDirectionSchema = z.object({
  lighting: z.object({
    mood: z.enum(['warm_indoor', 'rainy_night', 'studio_commercial', 'bright_day']),
    bgColor: HexColor,
    fogDensity: z.number().min(0).max(0.15),
    ambientIntensity: z.number().min(0.1).max(3),
    keyColor: HexColor,
    keyIntensity: z.number().min(0.1).max(10),
    rimColor: HexColor,
    rimIntensity: z.number().min(0).max(40),
    bloomIntensity: z.number().min(0).max(2.5).optional(),
  }).strict(),
  particles: z.enum(['none', 'rain', 'warm_motes', 'cool_breeze', 'spark_droplets']),
  particleOrigin: Vec3.optional(),
  camera: z.object({
    fov: z.number().min(20).max(75),
    keyframes: z.array(z.object({
      t: z.number().min(0).max(1),
      pos: Vec3,
      lookAt: Vec3,
    }).strict()).min(2).max(4),
  }).strict(),
  actors: z.array(z.object({
    index: z.number().int().min(0).max(5),
    pos: Vec3,
    rotY: z.number().min(-6.3).max(6.3),
    scale: z.number().min(0.6).max(1.4).optional(),
    action: z.enum(['idle', 'walk', 'talk', 'raise', 'offer', 'crouch']).optional(),
    holdPhoneScreen: z.boolean().optional(),
    endPos: Vec3.optional(),
    endRotY: z.number().min(-6.3).max(6.3).optional(),
    spinSpeed: z.number().min(-8).max(8).optional(),
  }).strict()).max(6).optional(),
  actorMeta: z.array(z.object({
    role: z.enum(['person', 'prop']).optional(),
    heightM: z.number().min(0.05).max(5).optional(),
  }).strict()).max(6).optional(),
  spinRotors: z.boolean().optional(),
  heroSpin: z.object({
    enabled: z.boolean(),
    speed: z.number().min(-4).max(4).optional(),
    floatAmp: z.number().min(0).max(0.4).optional(),
  }).strict().optional(),
  screenBounceColor: HexColor.optional(),
}).strict();

export type StageDirection = z.infer<typeof StageDirectionSchema>;

/** 运行时守恒：演员与终点贴地、道具不套用人物动作、镜头 heroSpin 只表达环绕拍摄。 */
export function normalizeStageDirection<T extends StageDirection>(
  direction: T,
  actorRoles: Array<'person' | 'prop' | undefined> = [],
): T {
  const next: T = structuredClone(direction);
  for (const actor of next.actors ?? []) {
    const role = actorRoles[actor.index] ?? 'person';
    if (actor.pos[1] < 0) actor.pos[1] = 0;
    if (actor.endPos && actor.endPos[1] < 0) actor.endPos[1] = 0;
    if (role === 'prop') {
      delete actor.action;
      delete actor.holdPhoneScreen;
    }
  }
  return next;
}

export type SceneNodeInfo = {
  name: string;
  role: string;
  center: [number, number, number];
  size: [number, number, number];
};

export type SceneSummary = {
  bounds: { min: [number, number, number]; max: [number, number, number]; center: [number, number, number]; size: [number, number, number] };
  nodes: SceneNodeInfo[];
};

const DIRECTOR_GUIDANCE = buildAdaDirectorGuidance();

const vecSchema = { type: 'array', minItems: 3, maxItems: 3, items: { type: 'number' } };
const DIRECTOR_TOOL = {
  name: 'direct_three_shot',
  description: '提交 Three.js 三维镜头的灯光、粒子、相机关键帧与角色调度方案。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['lighting', 'particles', 'camera'],
    properties: {
      lighting: {
        type: 'object',
        additionalProperties: false,
        required: ['mood', 'bgColor', 'fogDensity', 'ambientIntensity', 'keyColor', 'keyIntensity', 'rimColor', 'rimIntensity'],
        properties: {
          mood: { type: 'string', enum: ['warm_indoor', 'rainy_night', 'studio_commercial', 'bright_day'] },
          bgColor: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
          fogDensity: { type: 'number', minimum: 0, maximum: 0.15 },
          ambientIntensity: { type: 'number', minimum: 0.1, maximum: 3 },
          keyColor: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
          keyIntensity: { type: 'number', minimum: 0.1, maximum: 10 },
          rimColor: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
          rimIntensity: { type: 'number', minimum: 0, maximum: 40 },
          bloomIntensity: { type: 'number', minimum: 0, maximum: 2.5 },
        },
      },
      particles: { type: 'string', enum: ['none', 'rain', 'warm_motes', 'cool_breeze', 'spark_droplets'] },
      particleOrigin: vecSchema,
      camera: {
        type: 'object',
        additionalProperties: false,
        required: ['fov', 'keyframes'],
        properties: {
          fov: { type: 'number', minimum: 20, maximum: 75 },
          keyframes: {
            type: 'array',
            minItems: 2,
            maxItems: 4,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['t', 'pos', 'lookAt'],
              properties: { t: { type: 'number', minimum: 0, maximum: 1 }, pos: vecSchema, lookAt: vecSchema },
            },
          },
        },
      },
      actors: {
        type: 'array',
        maxItems: 6,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['index', 'pos', 'rotY'],
          properties: {
            index: { type: 'integer', minimum: 0, maximum: 5 },
            pos: vecSchema,
            rotY: { type: 'number', minimum: -6.3, maximum: 6.3 },
            scale: { type: 'number', minimum: 0.6, maximum: 1.4 },
            action: { type: 'string', enum: ['idle', 'walk', 'talk', 'raise', 'offer', 'crouch'] },
            holdPhoneScreen: { type: 'boolean' },
            endPos: vecSchema,
            endRotY: { type: 'number', minimum: -6.3, maximum: 6.3 },
            spinSpeed: { type: 'number', minimum: -8, maximum: 8 },
          },
        },
      },
      spinRotors: { type: 'boolean' },
      heroSpin: {
        type: 'object',
        additionalProperties: false,
        required: ['enabled'],
        properties: {
          enabled: { type: 'boolean' },
          speed: { type: 'number', minimum: -4, maximum: 4 },
          floatAmp: { type: 'number', minimum: 0, maximum: 0.4 },
        },
      },
      screenBounceColor: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
    },
  },
};

/** 调用 vmaker 编导与导演大模型，基于真实场景 GLB 节点坐标与镜头剧本动态生成 3D 导演方案。 */
export async function directThreeShot(opts: {
  root: string;
  title?: string;
  caption?: string;
  prompt: string;
  camera?: Camera;
  scene?: SceneSummary;
  actorNames: string[];
  actorRoles?: Array<'person' | 'prop' | undefined>;
  actorHeights?: Array<number | undefined>;
  actorDetails?: Array<'low' | 'medium' | 'high' | 'ultra' | undefined>;
  hasScreenVideo: boolean;
  context?: UsageContext;
  signal: AbortSignal;
}): Promise<StageDirection | undefined> {
  let target;
  try {
    target = await getClipTarget(opts.root, 'director', opts.context);
  } catch {
    return undefined;
  }
  const payload = {
    title: opts.title ?? '',
    caption: opts.caption ?? '',
    prompt: opts.prompt,
    cameraPreference: opts.camera ?? {},
    scene: opts.scene ?? null,
    actorNames: opts.actorNames,
    actorBindings: opts.actorNames.map((name, index) => ({
      index,
      name,
      role: opts.actorRoles?.[index] ?? 'person',
      heightM: opts.actorHeights?.[index],
      detail: opts.actorDetails?.[index],
    })),
    stageRules: [
      '人物与道具都是舞台上的独立 GLB 演员：role=prop 是非人道具，禁止套用人物动作或手持手机，只安排位置、朝向、缩放、自转或平移。',
      'role=person 的真实身高为 heightM（米）。多演员时以 index 0 为主角，其余为次要陪衬，避免平均散到画面边缘；镜头必须框住主体，lookAt 不得落到地板或空场景处。',
      '若演员或道具需要位移，请给出 endPos（终点世界坐标，y=0 表示落地）；需要转身或自转时给出 endRotY（弧度）或 spinSpeed。',
      'heroSpin 仅表示镜头围绕主体环绕拍摄，不得用来旋转整个环境。',
    ],
    hasScreenVideo: opts.hasScreenVideo,
  };
  try {
    const raw = await filmChat(target, opts.signal, () => {}, DIRECTOR_GUIDANCE, payload, DIRECTOR_TOOL);
    const parsed = StageDirectionSchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      const promptText = [opts.title, opts.caption, opts.prompt].filter(Boolean).join(' ');
      const repaired = auditAndRepairStageDirection(parsed.data, opts.scene, promptText).direction;
      return normalizeStageDirection(repaired, opts.actorRoles);
    }
  } catch {
    // 若单次导演规划解析失败，交由渲染器回退到通用安全构图，不阻断测试
  }
  return undefined;
}
