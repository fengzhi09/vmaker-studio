import type { Camera } from '@vmaker/shared';
import { cameraView, sun } from './camera.js';
import { formula, type Formula, type Variables } from './expression.js';

const cast = ['old', 'man', 'boy', 'girl', 'young'];
const poses = [0, 0, 0.25, 0, 0, 0, 0, 0, 0];
const colors = new Map([['box', 6], ['line', 7], ['ball', 4], ['ribbon', 4]]);
const commands = new Map<string, [required: number, ...defaults: number[]]>([
  ['dock', [0]], ['river', [0]], ['lake', [0]],
  ['light', [1, 0.26, 0.23, -1, 0.04]],
  ['cam', [6, 35, 2]], ['orbit', [6, 35, 2]],
  ['boat', [2, 0, 1, 0]], ['actor', [4, ...poses]], ['deck', [3, ...poses]],
  ['basket', [3, 1]], ['lantern', [3, 1]], ['bike', [3, 0, 0]], ['reed', [3, 1]],
  ['birds', [3, 1]], ['leaves', [3, 1]], ['steam', [3, 1]], ['ripple', [3]],
  ['ribbon', [5]], ['box', [7, 0]], ['ball', [5]], ['line', [8]],
  ['pose', [1, 0, 0, 0]], ['pole', [3]], ['cord', [3, 0]], ['carry', [0, 1]], ['scarf', [0, 0.64]],
]);
const attachments = new Set(['pose', 'pole', 'cord', 'carry', 'scarf']);

export class AnimationProgramError extends Error {
  constructor(readonly shot: number, readonly line: number, message: string) {
    super(`动画程序第 ${shot} 段第 ${line} 行，${message}`);
    this.name = 'AnimationProgramError';
  }
}

interface Instruction {
  op: string;
  args: Formula[];
  line: number;
}
interface Cut {
  start: number;
  steps: Instruction[];
  camera?: Camera;
  opening?: number[];
}
export type Shot = Cut[];

const times = ['pi', 't', 's', 'u'];
function fields(line: string) {
  const parts: string[] = [];
  let token = '', level = 0;
  for (const c of line) {
    if (c === '(') level++;
    if (c === ')') level--;
    if (!level && /[\s,]/.test(c)) {
      if (token) parts.push(token);
      token = '';
    } else token += c;
  }
  if (token) parts.push(token);
  return parts;
}

function instruction(line: number, code: string, names: Set<string>): Instruction {
  const assignment = /^(?:let\s+)?([a-z_]\w*)\s*=\s*(.+)$/.exec(code);
  if (assignment) {
    const [, name, value] = assignment;
    if (times.includes(name)) throw new Error('不可修改时间变量或 pi');
    const arg = formula(value, names);
    names.add(name);
    return { line, op: '=' + name, args: [arg] };
  }

  let [op, ...args] = fields(code);
  if (cast.includes(op)) {
    args.unshift(op);
    op = 'actor';
  }
  if (op === 'actor' || op === 'deck') {
    const id = cast.indexOf(args[0]);
    if (id < 0) throw new Error('角色名无效');
    args[0] = String(id);
  }
  const spec = commands.get(op);
  if (!spec) throw new Error('不支持的动画命令');
  const [required, ...defaults] = spec;
  const max = required + defaults.length;
  while (args.length > max && /^[+-]?0+(?:\.0*)?$/.test(args.at(-1)!)) args.pop();
  if (args.length < required || args.length > max) {
    throw new Error(`${op} 需要 ${required} 到 ${max} 个参数，收到 ${args.length} 个`);
  }
  const color = colors.get(op);
  const values = args.map((arg, index) => formula(arg, names, index === color));
  // 单车省略朝向时沿轨迹转向，显式 0 则始终朝 +x。
  if (op !== 'bike') for (const fallback of defaults.slice(args.length - required)) values.push(() => fallback);
  return { op, line, args: values };
}

function fail(line: number, message: string): never {
  throw new Error(`动画程序第 ${line} 行，${message}`);
}

export function parseProgram(program: string, count: number, camera?: Camera): Shot[] {
  if (typeof program !== 'string' || !program.trim() || program.length > 65536) throw new Error('动画程序为空或过长');
  if (!Number.isInteger(count) || count < 1 || count > 32) throw new Error('分镜数量超出范围');
  const shots: Shot[] = [];
  let names = new Set(times);
  for (const [index, raw] of program.split(/\r?\n/).entries()) {
    const line = index + 1;
    const code = raw.split('//', 1)[0].trim().toLowerCase().replace(/[;:]+$/, '');
    if (!code || code.startsWith('#')) continue;
    if (code.length > 1200) fail(line, '指令过长');
    const shot = /^shot\s+(\d+)$/.exec(code);
    if (shot) {
      if (+shot[1] !== shots.length + 1 || shots.length === count) fail(line, 'shot 应从 1 开始连续编号');
      shots.push([{ start: 0, steps: [] }]);
      names = new Set(times);
      continue;
    }
    const current = shots.at(-1);
    if (!current) fail(line, '请先写 shot 1');
    const cut = current.at(-1)!;
    const split = /^cut\s+([\d.]+)$/.exec(code);
    if (split) {
      const start = Number(split[1]);
      if (!(start > cut.start && start < 1) || current.length >= 4) fail(line, '切镜比例或次数无效');
      current.push({ start, steps: cut.steps.filter(step => step.op.startsWith('=')) });
      continue;
    }
    if (cut.steps.length >= 48) fail(line, '每镜最多 48 条指令');
    try {
      const step = instruction(line, code, names);
      if (step.op === 'deck' && !cut.steps.some(item => item.op === 'boat')) throw new Error('请在 deck 之前放置船');
      if (attachments.has(step.op)) {
        const last = cut.steps.map(item => item.op);
        const actor = Math.max(last.lastIndexOf('actor'), last.lastIndexOf('deck'));
        if (actor < 0) throw new Error(`${step.op} 前须有人物`);
        if (step.op === 'pose' && last.indexOf('pose', actor) >= 0) throw new Error('每个人物只写一次 pose');
      }
      cut.steps.push(step);
    } catch (error) {
      fail(line, error instanceof Error ? error.message : '指令无效');
    }
  }
  if (shots.length !== count) throw new Error(`应有 ${count} 段动画，收到 ${shots.length} 段`);
  shots.forEach((shot, i) => {
    for (const cut of shot) {
      const ops = cut.steps.map(step => step.op);
      for (const [type, choices] of [['相机', ['cam', 'orbit']], ['布景', ['dock', 'river', 'lake']]] as const) {
        if (ops.filter(op => choices.some(c => c === op)).length !== 1) {
          throw new Error(`第 ${i + 1} 段的每个镜头须有一个${type}`);
        }
      }
      if (camera) {
        cut.camera = camera;
        if (camera.move) {
          // 逐帧访问可以乱序。预先按本次切镜的起点求值，固定运镜基准。
          const vars = variables(0, cut.start, 0);
          for (const step of cut.steps) {
            if (step.op.startsWith('=')) vars.set(step.op.slice(1), step.args[0](vars));
            if (step.op === 'cam' || step.op === 'orbit') {
              cut.opening = step.args.map(evaluate => evaluate(vars));
              break;
            }
          }
        }
      }
    }
  });
  return shots;
}

// 每帧只传白名单中的指令名及有界数值。let 名称始终留在解释器内。
export function drawFrame(shot: Shot, frame: number, frames: number, shotNumber = 1): string {
  const u = frames === 1 ? 0 : frame / (frames - 1);
  let i = 0;
  while (i + 1 < shot.length && u >= shot[i + 1].start) i++;
  const { start } = shot[i];
  const end = shot[i + 1]?.start ?? 1;
  const boundary = i > 0 && (frame - 1) / (frames - 1) < start;
  return (boundary ? 'cut\n' : '') + evaluateCut(shot[i], shotNumber, (u - start) / (end - start), u, (u - start) * (frames - 1) / 30);
}

function variables(t: number, u: number, s: number): Variables {
  return new Map([['pi', Math.PI], ['t', t], ['u', u], ['s', s]]);
}

function evaluateCut({ steps, camera, opening }: Cut, shotNumber: number, t: number, u: number, s: number): string {
  const fail = (line: number, message: string) => { throw new AnimationProgramError(shotNumber, line, message); };
  const vars = variables(t, u, s);
  const result: string[] = camera?.light ? ['light ' + sun[camera.light].join(' ')] : [];
  let actor = -1;
  for (const step of steps) {
    const values = step.args.map(evaluate => evaluate(vars));
    if (values.some(x => !Number.isFinite(x) || Math.abs(x) > 0xffffff)) fail(step.line, '数值越界或除以零');
    if (step.op.startsWith('=')) {
      vars.set(step.op.slice(1), values[0]);
      continue;
    }
    const color = colors.get(step.op);
    if (values.some((x, k) => k === color ? !Number.isInteger(x) || x < 0 : Math.abs(x) > 1024)) {
      fail(step.line, '非颜色参数绝对值须在 1024 以内，颜色用 #rrggbb');
    }
    if (step.op === 'deck' && (Math.abs(values[1]) > 3.5 || Math.abs(values[2]) > 0.8)) fail(step.line, '甲板位置超出船体');
    if (step.op === 'cam' && Math.hypot(values[0] - values[3], values[2] - values[5]) < 0.001) fail(step.line, '相机不能垂直对准看点');
    if (camera?.light && step.op === 'light') continue;
    if ((step.op === 'cam' || step.op === 'orbit') && camera && (camera.angle || camera.move || camera.framing || camera.focus)) {
      const view = cameraView(camera, step.op, values, opening, t);
      if (view.some(x => !Number.isFinite(x) || Math.abs(x) > 1024)) fail(step.line, '相机参数越界');
      result.push('orbit ' + view.join(' '));
      continue;
    }
    if (step.op === 'actor' || step.op === 'deck') actor = result.length;
    if (step.op === 'pose') result[actor] += ' ' + values.join(' ');
    else result.push(step.op + ' ' + values.join(' '));
  }
  return result.join('\n') + '\nend\n';
}

export function checkProgram(program: string, count: number, camera?: Camera): void {
  for (const [i, shot] of parseProgram(program, count, camera).entries()) {
    for (const [index, cut] of shot.entries()) {
      const span = (shot[index + 1]?.start ?? 1) - cut.start;
      for (let f = 0; f < 30; f++) {
        const elapsed = f / 30 * span;
        evaluateCut(cut, i + 1, f / 30, cut.start + elapsed, elapsed);
      }
    }
    drawFrame(shot, 30, 31, i + 1);
  }
}
