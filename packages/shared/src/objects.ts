import { z } from 'zod';

const originalKinds = [
  'actor', 'bike', 'basket', 'buns', 'ribbon', 'boat', 'lantern', 'reed',
  'ball', 'box', 'line', 'birds', 'leaves', 'steam', 'pole', 'cord',
] as const;
const addedKinds = ['pet', 'reptile', 'car'] as const;
export type AddedKind = typeof addedKinds[number];
export const addedObjectLabels = { pet: '小狗', reptile: '蜥蜴', car: '汽车' } as const satisfies Record<AddedKind, string>;
export const sceneKinds = [...originalKinds, ...addedKinds] as const;
type SceneKind = typeof sceneKinds[number];
export const actionGroupLabels = {
  person: '人物', vehicle: '车辆', pet: '宠物', reptile: '爬行动物', floating: '漂浮物', fixed: '固定物',
} as const;
export type ActionGroup = keyof typeof actionGroupLabels;
export const actionGroups = {
  actor: 'person', bike: 'vehicle', car: 'vehicle', pet: 'pet', reptile: 'reptile',
  ribbon: 'floating', birds: 'floating', leaves: 'floating', steam: 'floating', boat: 'floating',
  basket: 'fixed', buns: 'fixed', lantern: 'fixed', reed: 'fixed', ball: 'fixed', box: 'fixed',
  line: 'fixed', pole: 'fixed', cord: 'fixed',
} as const satisfies Record<SceneKind, ActionGroup>;
export const actionDirections = ['left', 'right', 'forward', 'back', 'up', 'down'] as const;
export type ActionDirection = typeof actionDirections[number];
type Preset = { name: string; label: string; direction: ActionDirection; distance: number; speed: number };
export const actionPresets = {
  person: [
    { name: 'walk', label: '行走', direction: 'right', distance: 1.5, speed: 1 },
    { name: 'run', label: '奔跑', direction: 'right', distance: 2.8, speed: 1 },
    { name: 'wave', label: '挥手', direction: 'right', distance: 0, speed: 1 },
  ],
  vehicle: [
    { name: 'drive', label: '前行', direction: 'right', distance: 2, speed: 1 },
    { name: 'brake', label: '减速停止', direction: 'right', distance: 1.4, speed: 1 },
  ],
  pet: [
    { name: 'trot', label: '小跑', direction: 'right', distance: 1.6, speed: 1 },
    { name: 'wag', label: '摇尾巴', direction: 'right', distance: 0, speed: 1 },
  ],
  reptile: [
    { name: 'crawl', label: '爬行', direction: 'right', distance: 1, speed: 1 },
    { name: 'bask', label: '探头', direction: 'right', distance: 0, speed: 1 },
  ],
  floating: [
    { name: 'drift', label: '飘动', direction: 'right', distance: .8, speed: 1 },
    { name: 'bob', label: '浮沉', direction: 'up', distance: .2, speed: 1 },
  ],
  fixed: [
    { name: 'sway', label: '轻摆', direction: 'right', distance: .15, speed: 1 },
    { name: 'pulse', label: '轻微缩放', direction: 'up', distance: .08, speed: 1 },
  ],
} as const satisfies Record<ActionGroup, readonly Preset[]>;
const presetNames = Object.values(actionPresets).flat().map(preset => preset.name);
export const ObjectActionSchema = z.object({
  name: z.enum(['custom', ...presetNames]),
  direction: z.enum(actionDirections),
  distance: z.number().min(0).max(8),
  speed: z.number().min(.25).max(3),
}).strict();
export type ObjectAction = z.infer<typeof ObjectActionSchema>;
export type ActionName = ObjectAction['name'];

export const sceneBindings = ['free', 'handle', 'neck', 'ride', 'push'] as const;
export const ObjectIdSchema = z.string().regex(new RegExp(
  '^(?:(' + originalKinds.join('|') + '):[1-9][0-9]{0,3}|(' + addedKinds.join('|') + '):[1-4])$'
));
const offset = z.number().min(-12).max(12).optional();
export const ObjectChangeSchema = z.object({
  id: ObjectIdSchema,
  hidden: z.boolean().optional(),
  x: offset, y: offset, z: offset,
  scale: z.number().min(.25).max(3).optional(),
  bind: z.enum(sceneBindings).optional(),
  target: ObjectIdSchema.optional(),
  added: z.literal(true).optional(),
  action: ObjectActionSchema.optional(),
}).strict().refine(({ id, added, action, bind }) => {
  const kind = id.split(':')[0] as SceneKind;
  if (Object.hasOwn(addedObjectLabels, kind) !== !!added) return false;
  if (!action) return true;
  if ((bind === 'ride' || bind === 'push') && action.name !== 'wave') return false;
  const allowed = actionPresets[actionGroups[kind]];
  return action.name === 'custom' || allowed?.some(option => option.name === action.name);
}, '该对象不支持此动作或新增方式').refine(({ id, bind, target }) => {
  if (!bind || bind === 'free') return target === undefined;
  const source = bind === 'handle' || bind === 'neck' ? 'ribbon:' : 'actor:';
  return id.startsWith(source) && target?.startsWith(bind === 'neck' ? 'actor:' : 'bike:');
}, '对象与绑定目标不匹配');
export type ObjectChange = z.infer<typeof ObjectChangeSchema>;

function unique(items: { id: string }[]) {
  return new Set(items.map(item => item.id)).size === items.length;
}
export const ObjectEditsSchema = z.array(ObjectChangeSchema).max(256).refine(unique, '同一对象不可提交多次');
const pixel = z.number().finite();
export const SceneItemSchema = z.object({
  id: ObjectIdSchema,
  kind: z.enum(sceneKinds),
  label: z.string().min(1).max(100).regex(/^[^\p{Cc}\p{Cs}]+$/u),
  bounds: z.tuple([pixel, pixel, pixel.nonnegative(), pixel.nonnegative()]).optional(),
  depth: pixel.optional(),
}).strict().refine(item => item.id.startsWith(item.kind + ':'), '对象类型不匹配');
export type SceneItem = z.infer<typeof SceneItemSchema>;
export const SceneItemsSchema = z.array(SceneItemSchema).max(1024).refine(unique, '对象编号重复');
export const ScenePreviewSchema = z.object({
  objects: SceneItemsSchema, edits: ObjectEditsSchema,
  image: z.string().startsWith('data:image/jpeg;base64,'),
});
export type ScenePreview = z.infer<typeof ScenePreviewSchema>;
export const SceneResultSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  frames: z.number().int().min(1).max(1800),
});
export type SceneResult = z.infer<typeof SceneResultSchema>;
export const SceneInfoSchema = z.object({ frames: SceneResultSchema.shape.frames, edits: ObjectEditsSchema, objects: SceneItemsSchema });
export type SceneInfo = z.infer<typeof SceneInfoSchema>;
