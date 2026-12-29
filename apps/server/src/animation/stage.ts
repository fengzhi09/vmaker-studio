import { constants } from 'node:fs';
import { link, open } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  addedObjectLabels, CameraSchema, LibraryLookSchema, ObjectEditsSchema, SceneResultSchema, stageModel,
  type AddedKind, type SceneItem,
} from '@vmaker/shared';
import { recoverMotion } from '../film-engine.js';
import { clipChecksum, removeFileQuietly, writeTempBinary } from '../media-files.js';
import { StoreError } from '../store.js';

const maxBytes = 64 * 1024 * 1024;
const stage = SceneResultSchema.extend({
  motion: z.string().min(1).max(maxBytes), look: LibraryLookSchema.optional(), edits: ObjectEditsSchema,
  originId: SceneResultSchema.shape.id.optional(),
}).strict();
export type Stage = z.infer<typeof stage>;
const program = SceneResultSchema.extend({
  program: z.string().min(1).max(65536), engine: z.literal('godot'),
  camera: CameraSchema.optional(), look: LibraryLookSchema.optional(),
});
const corrupt = () => new StoreError('SCENE_FAILED', '三维场景源数据损坏或与片段不符，请重新生成镜头。');

async function readJSON(path: string, signal: AbortSignal) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => {
      if (error.code === 'ENOENT') return;
      throw corrupt();
    });
  if (!file) return;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size || stat.size > maxBytes) throw corrupt();
    const text = await file.readFile({ encoding: 'utf8', signal });
    try { return JSON.parse(text) as unknown; } catch { throw corrupt(); }
  } finally {
    await file.close();
  }
}

// 不替换原片的轨迹。并发恢复同一旧片时第一个完整文件生效。
export async function saveStage(dir: string, source: Stage, signal: AbortSignal) {
  const bytes = Buffer.from(JSON.stringify(stage.parse(source)));
  if (bytes.length > maxBytes) throw new Error('三维镜头超出可编辑大小');
  const temp = await writeTempBinary(dir, 'part', bytes);
  const dest = join(dir, source.id + '.stage.json');
  try {
    signal.throwIfAborted();
    await link(temp, dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    const found = stage.safeParse(await readJSON(dest, signal));
    if (!found.success || JSON.stringify(found.data) !== bytes.toString('utf8')) throw corrupt();
  } finally { await removeFileQuietly(temp); }
}

export async function loadStage(dir: string, work: string, id: string, signal: AbortSignal): Promise<Stage> {
  const stored = await readJSON(join(dir, id + '.stage.json'), signal);
  const legacy = stored === undefined ? await readJSON(join(dir, id + '.program.json'), signal) : undefined;
  if (stored === undefined && (!legacy || (legacy as {engine?: string}).engine !== 'godot')) {
    throw new StoreError('SCENE_UNAVAILABLE', '该片段没有可编辑的 Godot 场景。请选择保留源数据的 3D 动画。');
  }
  if (await clipChecksum(join(dir, id + '.mp4')).catch(() => null) !== id) throw corrupt();
  signal.throwIfAborted();
  if (stored !== undefined) {
    const found = stage.safeParse(stored);
    if (!found.success || found.data.id !== id) throw corrupt();
    const { motion, frames } = found.data;
    const header = /^(\d{1,8}) (\d{1,4})\r?\n/.exec(motion);
    if (!header || Number(header[2]) !== frames || motion.match(/^end\r?$/gm)?.length !== frames ||
      /[^a-z0-9 .+\r\nE-]/.test(motion)) throw corrupt();
    return found.data;
  }
  const clip = program.safeParse(legacy);
  if (!clip.success || clip.data.id !== id) throw corrupt();
  const motion = await recoverMotion(work, clip.data, signal);
  const source = { id, frames: clip.data.frames, look: clip.data.look, motion, edits: [] };
  await saveStage(dir, source, signal);
  return source;
}

const labels = {
  actor: '人物', bike: '自行车', basket: '竹篮', buns: '包子', ribbon: '红领巾', boat: '木船',
  lantern: '灯笼', reed: '芦苇', ball: '球体', box: '方块', line: '线条', birds: '飞鸟',
  leaves: '飘叶', steam: '蒸汽', pole: '竹篙', cord: '缆绳',
} satisfies Record<Exclude<SceneItem['kind'], AddedKind>, string>;
const roles = ['old', 'man', 'boy', 'girl', 'young'];
const names = ['老船工', '米白衣青年', '男孩', '姑娘', '青年船工'];

// 批量选择只需编号。按 Godot 遇到对象的顺序枚举，车篮和手提篮共用序号。
export function sceneItems({ motion, look, edits }: Stage, frame: number): SceneItem[] {
  const rows = motion.slice(motion.indexOf('\n') + 1).split(/^end\r?$/m, frame + 1)[frame];
  const count = new Map<string, number>();
  const objects: SceneItem[] = [];
  const add = (kind: keyof typeof labels, label = labels[kind]) => {
    const n = (count.get(kind) ?? 0) + 1;
    count.set(kind, n);
    objects.push({ id: kind + ':' + n, kind, label });
  };
  const lines = rows.trim().split('\n');
  if (lines.length > 100 || !lines.some(s => /^(?:cam|orbit) /.test(s))) throw corrupt();
  for (const row of lines) {
    const [op, slot] = row.trim().split(/ +/, 2);
    if (op === 'actor' || op === 'deck') {
      const id = Number(slot);
      if (!Number.isInteger(id) || !names[id]) throw corrupt();
      const costume = look?.characterAsset;
      add('actor', costume && stageModel(costume.model) === roles[id] ? costume.name : names[id]);
    } else if (op === 'basket' || op === 'carry' || op === 'bike') {
      if (op === 'bike') add('bike');
      add('basket', op === 'bike' ? '车篮' : '竹篮');
      add('buns');
    } else if (op === 'scarf') add('ribbon');
    else if (Object.hasOwn(labels, op)) add(op as keyof typeof labels);
    else if (!['dock', 'river', 'lake', 'cut', 'light', 'cam', 'orbit', 'ripple', 'joints', 'wheels'].includes(op)) throw corrupt();
  }
  // 新增物体来自修改记录。删除前面的同类物体不能改变其余编号。
  for (const { id, added } of edits) {
    if (!added) continue;
    const kind = id.split(':')[0] as AddedKind;
    objects.push({ id, kind, label: addedObjectLabels[kind] });
  }
  return objects;
}
