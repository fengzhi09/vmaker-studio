import {
  actionGroups, actionPresets, ObjectEditsSchema, ProjectSchema, type ObjectChange, type Project, type Scene,
  type SceneItem, type SceneResult, type Shot,
} from '@vmaker/shared';

type Kind = SceneItem['kind'];
type Field = 'x' | 'y' | 'z' | 'scale';
type Patch = Omit<ObjectChange, 'id'>;
type Action = { set: Patch } | { field: Field; delta: number } | { reset: true } | { remove: true };
export type Operation = {
  kind?: Kind;
  ids?: string[];
  needs?: Kind;
  text?: string;
  action: Action;
};

export function sourceFrame(shot: Shot, local: number) {
  const clip = shot.placed.animation;
  if (!clip) throw new Error('当前镜头没有三维片段');
  const trim = shot.motion?.trim;
  const { start, end } = trim?.src === clip.id ? trim : { start: 0, end: clip.frames };
  // 与 frame.js 的视频采样顺序一致，先除再乘会把部分半帧向下舍入。
  const last = shot.frames - 1;
  const frame = Math.min(last, Math.max(0, local));
  return start + (last ? Math.round(frame * (end - start - 1) / last) : 0);
}

type Point = { x: number; y: number };
export type Marquee = Point & { w: number; h: number; shot: string; src?: string; local: number };

/** 画面上的百分比框，按主轨裁切和当前关键帧反算到 Godot 源画面。 */
export function unproject(box: Marquee, shot: Shot, local: number) {
  const main = shot.motion?.main;
  const pose = main ? window.motionPose(main, local) : { scale: 100, x: 50, y: 50 };
  const { left, right, top, bottom } = main?.crop ?? { left: 0, right: 0, top: 0, bottom: 0 };
  const factor = pose.scale / Math.min(100 - left - right, 100 - top - bottom);
  const point = (x: number, y: number) => ({
    x: 12.8 * (50 + (left - right) / 2 + (x - pose.x) / factor),
    y: 7.2 * (50 + (top - bottom) / 2 + (y - pose.y) / factor),
  });
  return [point(box.x, box.y), point(box.x + box.w, box.y + box.h)] as const;
}
export function boundsBetween(a: Point, b: Point) {
  return [Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(a.x - b.x), Math.abs(a.y - b.y)] as const;
}
const background = new Set<Kind>(['box', 'line', 'reed', 'steam', 'birds', 'leaves', 'lantern']);
function hitPriority(item: SceneItem) {
  if (background.has(item.kind)) return 3;
  if (item.kind === 'buns') return 0;
  if (item.kind === 'ribbon' || item.kind === 'basket') return 1;
  return 2;
}
export function hitObjects(items: SceneItem[], a: Point, b: Point, point: boolean): string[] {
  const [x, y, w, h] = boundsBetween(a, b);
  // 老 Godot 源片只提供投影包围盒，以交集面积近似实际可见面积。
  const hits = items.flatMap(item => {
    if (!item.bounds) return [];
    const [l, t, width, height] = item.bounds;
    const dx = Math.min(x + w, l + width) - Math.max(x, l);
    const dy = Math.min(y + h, t + height) - Math.max(y, t);
    if (point ? dx < 0 || dy < 0 : dx <= 0 || dy <= 0) return [];
    return [{ item, area: width * height, overlap: dx * dy }];
  });
  if (point) {
    return hits.sort((a, b) => hitPriority(a.item) - hitPriority(b.item)
      || a.area - b.area || (a.item.depth ?? 0) - (b.item.depth ?? 0)).map(hit => hit.item.id);
  }
  // 拖框碰到横穿画面的桥栏等背景时，保留前景；单独框背景仍可选中。
  const foreground = hits.filter(hit => !background.has(hit.item.kind));
  return (foreground.length ? foreground : hits)
    .sort((a, b) => b.overlap - a.overlap).map(hit => hit.item.id);
}

const terms: [Kind, RegExp][] = [
  ['buns', /包子|馒头|面包/], ['basket', /篮|篓/], ['ribbon', /红领巾|领巾|围巾|丝带|飘带|红绸/],
  ['pet', /狗|犬|宠物/], ['reptile', /蜥蜴|爬行动物|爬虫/], ['car', /汽车|轿车|小车/],
  ['actor', /人物|角色|人|主角|阿焰|青禾|男孩|姑娘|女孩|船夫|老人|他|她/],
  ['bike', /单车|自行车|脚踏车|车子|车/], ['boat', /船|舟/], ['lantern', /灯笼/],
  ['birds', /鸟/], ['leaves', /叶/], ['steam', /蒸汽/], ['pole', /竹篙/], ['ball', /球/],
];
const actions = Object.values(actionPresets).flat();
const axes = { 左: 'left', 右: 'right', 上: 'up', 下: 'down', 前: 'forward', 后: 'back' } as const;

function parseClause(text: string, selected: string[]): Operation {
  const kind = terms.find(([, pattern]) => pattern.test(text))?.[0];
  const explicit = /选中|选定|这些|框选/.test(text);
  const target = !kind || explicit ? { ids: selected } : { kind };
  if (/别|不用|不要再|不要去|不要删|不要移|不要隐/.test(text)) {
    throw new Error('请直接说明要执行的动作，如“显示包子”。');
  }
  if (/取消隐藏|显示|重新出现|放回|恢复可见/.test(text)) return { ...target, action: { set: { hidden: false } } };
  if (/去掉|隐藏|移除|删除|删掉|拿掉|拿走|去除|干掉|清掉|清除|不要|消失|关掉/.test(text)) {
    return { ...target, action: { set: { hidden: true } } };
  }
  if (/复位|重置|还原|恢复/.test(text)) return { ...target, action: { reset: true } };
  if (/解绑|解除|解开|松开|取下/.test(text)) return { ...target, action: { set: { bind: 'free' } } };
  if (/骑|推车|推着|推自行车|推单车/.test(text)) {
    return { kind: 'actor', needs: 'bike', action: { set: { bind: /骑/.test(text) ? 'ride' : 'push' } } };
  }
  if (/系|绑|挂|拴|戴|帮到|放到|固定|围在/.test(text)) {
    const neck = /脖|颈|领口|身上/.test(text);
    if (neck || /车|把手/.test(text)) {
      return { kind: 'ribbon', needs: neck ? 'actor' : 'bike', action: { set: { bind: neck ? 'neck' : 'handle' } } };
    }
  }
  const preset = actions.find(a => text.includes(a.label)) ?? (/飘(?!带|叶)|漂移/.test(text) ? actionPresets.floating[0] : undefined);
  if (preset) {
    const { name } = preset;
    const axis = /[向往朝]([左右上下前后])/.exec(text)?.[1] as keyof typeof axes | undefined;
    const direction = axis ? axes[axis] : preset.direction;
    const length = /(\d+(?:\.\d+)?)(厘米|米)/.exec(text);
    const distance = length ? Number(length[1]) / (length[2] === '米' ? 1 : 100) : preset.distance;
    const rate = /(\d+(?:\.\d+)?)倍/.exec(text);
    const speed = rate ? Number(rate[1]) : preset.speed;
    return { ...target, action: { set: { action: { name, distance, direction, speed } } } };
  }
  const number = text.match(/\d+(?:\.\d+)?/)?.[0];
  const direction = /(?:向|往|移到|挪到|靠)?([左右上下前后])/.exec(text);
  if (direction && /向|往|移|挪|靠/.test(text)) {
    const dir = direction[1];
    const field = /[左右]/.test(dir) ? 'x' : /[上下]/.test(dir) ? 'y' : 'z';
    const amount = number ? Number(number) / (/厘米|公分|cm/i.test(text) ? 100 : 1) : .2;
    return { ...target, action: { field, delta: /[左下后]/.test(dir) ? -amount : amount } };
  }
  if (/放大|缩小|变大|变小/.test(text)) {
    const sign = /放大|变大/.test(text) ? 1 : -1;
    const value = number ? Number(number) : .1;
    if (/倍/.test(text)) return { ...target, action: { set: { scale: value } } };
    return { ...target, action: { field: 'scale', delta: sign * value / (/%|％/.test(text) ? 100 : 1) } };
  }
  throw new Error('没有识别“' + text.slice(0, 28) + '”。可试试“去掉包子，红领巾系在车把上”。');
}

export function localOperations(instruction: string, selected: string[]) {
  const clauses = instruction.replace(/[ \t]+/gu, '').split(/[，,。；;！!、\r\n]|然后|并且|同时|再把|再让|并(?=把|让|将|去掉|删除|隐藏)/).filter(Boolean);
  if (!clauses.length) throw new Error('请输入编辑要求或点选快捷动作。');
  const ops = clauses.map(text => ({ ...parseClause(text, selected), text }));
  if (ops.some(op => op.ids && !op.ids.length)) throw new Error('请先框选对象，或在指令里写出对象名称。');
  return ops;
}

export function directOperations(changes: ObjectChange[]): Operation[] {
  return changes.map(({ id, ...set }) => ({ ids: [id], action: { set } }));
}

export function updateObjects(
  objects: SceneItem[], original: ObjectChange[], actions: Operation[], selected: string[], reference = objects,
) {
  const changes = new Map(original.map(e => [e.id, e]));
  const ignored = new Set<string>();
  // 编号只在单镜内稳定。点名或选中的对象需与当前预览一致，按类别下达的指令则逐镜匹配。
  const labels = new Map(reference.map(o => [o.id, o.label]));
  function sameObject(item: SceneItem) {
    const label = labels.get(item.id);
    if (label === item.label) return true;
    ignored.add(`「${label ?? item.id}」在本镜对应「${item.label}」，已跳过该对象`);
    return false;
  }
  function byKind(kind: Kind, text?: string) {
    const named = kind === 'actor' ? reference.filter(o => o.kind === kind && text?.includes(o.label)) : [];
    const scoped = selected.some(id => id.startsWith(kind + ':'));
    const matches = objects.filter(o => o.kind === kind);
    if (!scoped && !named.length) return matches;
    return matches.filter(o => (!scoped || selected.includes(o.id)) &&
      (!named.length || named.some(n => n.id === o.id)) && sameObject(o));
  }
  let matches = 0;
  for (const { ids, kind, needs, action, text } of actions) {
    const subjects = ids ? objects.filter(o => ids.includes(o.id) && sameObject(o)) : kind ? byKind(kind, text) : [];
    const destinations = needs ? byKind(needs, text) : [];
    const binding = 'set' in action && action.set.bind && action.set.bind !== 'free';
    if (binding && (subjects.length > 1 || destinations.length > 1)) {
      const ambiguous = subjects.length > 1 ? subjects[0].kind : needs;
      const name = ambiguous === 'actor' ? '人物' : ambiguous === 'ribbon' ? '红领巾' : '自行车';
      ignored.add('有多个' + name + '，请先选中一个' + name);
      continue;
    }
    const explicitTarget = 'set' in action ? action.set.target : undefined;
    const target = explicitTarget ?? destinations[0]?.id;
    const destination = explicitTarget && objects.find(o => o.id === explicitTarget);
    if (destination && !sameObject(destination)) continue;
    if (ids && ids.length > subjects.length) ignored.add('缺少所选对象');
    if (!subjects.length || (needs && !target) || (target && !objects.some(o => o.id === target))) {
      ignored.add('缺少对象或绑定目标');
      continue;
    }
    if ('set' in action && (action.set.bind === 'ride' || action.set.bind === 'push') &&
        [...changes.values()].some(other => other.id !== subjects[0].id && other.target === target &&
          (other.bind === 'ride' || other.bind === 'push'))) {
      ignored.add('自行车已绑定其他人物，请先解除原绑定');
      continue;
    }
    for (const { id, kind: subject } of subjects) {
      matches++;
      const prior: ObjectChange = changes.get(id) ?? { id };
      if ('reset' in action) {
        if (prior.added) changes.set(id, { id, added: true });
        else changes.delete(id);
        continue;
      }
      if ('remove' in action) {
        if (prior.added) changes.delete(id);
        else ignored.add('只可移除后加的对象');
        continue;
      }
      const patch: Patch = 'set' in action ? action.set : {
        [action.field]: Number(((prior[action.field] ?? (action.field === 'scale' ? 1 : 0)) + action.delta).toFixed(4)),
      };
      if (patch.bind && !['ribbon', 'actor'].includes(subject)) { ignored.add('该对象无法绑定'); continue; }
      const motion = patch.action;
      if (motion && motion.name !== 'custom' && !actionPresets[actionGroups[subject]].some(p => p.name === motion.name)) {
        ignored.add('对象不支持该动作');
        continue;
      }
      const change = { ...prior, ...patch };
      if (target) change.target = target;
      if ((change.bind === 'ride' || change.bind === 'push') && change.action && change.action.name !== 'wave') {
        if (motion) { delete change.bind; delete change.target; }
        else delete change.action;
      }
      if (!change.action) delete change.action;
      if (change.bind === 'free') { delete change.target; delete change.bind; }
      if (change.hidden === false) delete change.hidden;
      for (const field of ['x', 'y', 'z'] as const) if (!change[field]) delete change[field];
      if (change.scale === 1) delete change.scale;
      if (Object.keys(change).length === 1) changes.delete(id);
      else changes.set(id, change);
    }
  }
  const parsed = ObjectEditsSchema.safeParse([...changes.values()]);
  if (!parsed.success) throw new Error('请检查动作、绑定、位移（±12 米）或比例（25% 至 300%）。');
  return { edits: parsed.data, changed: JSON.stringify(parsed.data) !== JSON.stringify(original), matches, ignored: [...ignored] };
}

export function replaceAnimations(project: Project, replacements: Map<string, SceneResult>): Project {
  const shots = project.shots.map(shot => {
    const result = replacements.get(shot.id);
    if (!result) return shot;
    const before = shot.placed.animation;
    if (!before || before.frames !== result.frames) throw new Error('渲染帧数与源素材不一致，未替换。');
    const swap = (scene: Scene) => scene.animation?.id === before.id
      ? { ...scene, animation: { ...scene.animation, id: result.id } }
      : scene;
    const motion = shot.motion, trim = motion?.trim;
    return { ...shot, placed: swap(shot.placed), choices: shot.choices.map(swap),
      ...(motion && trim?.src === before.id && { motion: { ...motion, trim: { ...trim, src: result.id } } }),
    };
  });
  return ProjectSchema.parse({ ...project, shots });
}
