import {
  addedObjectLabels, ObjectEditsSchema, SceneInfoSchema, ScenePreviewSchema, SceneResultSchema,
  type AddedKind, type ObjectChange, type Project, type SceneItem, type ScenePreview, type SceneResult, type Shot,
} from '@vmaker/shared';
import { rpc } from './rpc';
import { directOperations, replaceAnimations, sourceFrame, updateObjects, type Operation } from './objectEdits';
import { newSceneObject } from './sceneObjects';

export type Target = { shot: Shot; frame: number; index: number };
export type PreviewRow = {
  target: Target;
  edits: ObjectChange[];
  objects: SceneItem[];
  preview?: ScenePreview;
};
export type Batch = { rows: PreviewRow[]; notes: string[]; addedId?: string };
type Progress = (status: string) => void;

export function sceneTargets(project: Project, current: number, local: number, ids: Set<string>) {
  return project.shots.flatMap((shot, index) => !ids.has(shot.id) || !shot.placed.animation ? [] : [{
    shot, index, frame: sourceFrame(shot, index === current ? local : Math.floor(shot.frames / 2)),
  }]).sort((a, b) => Number(b.index === current) - Number(a.index === current));
}

function query(target: Target) {
  return { id: target.shot.placed.animation!.id, frame: target.frame };
}

export async function previewFrame(target: Target, signal: AbortSignal, edits?: ObjectChange[]) {
  const raw = await rpc('scene.preview', { ...query(target), edits }, { signal });
  return ScenePreviewSchema.parse(raw);
}

export async function suggestObjects(projectId: string, instruction: string, objects: SceneItem[], selected: string[], signal: AbortSignal) {
  const data = await rpc<{ edits: ObjectChange[] }>('scene.suggest', { projectId, instruction, objects, selected }, { signal });
  const changes = ObjectEditsSchema.parse(data.edits);
  const allowed = new Set(selected.length ? selected : objects.map(o => o.id));
  if (!changes.length || changes.some(o => !allowed.has(o.id))) throw new Error('没有可用于所选对象的建议。');
  return directOperations(changes);
}

export async function previewChanges(
  targets: Target[], first: ScenePreview | null, previous: Batch | null, operations: Operation[] | AddedKind, selected: string[],
  signal: AbortSignal, progress: Progress, reference = first?.objects,
): Promise<Batch> {
  const rows: PreviewRow[] = [], notes: string[] = [];
  const sources: PreviewRow[] = [];
  const infos = new Map<string, Pick<ScenePreview, 'objects' | 'edits'>>();
  let changed = false;
  for (const [i, target] of targets.entries()) {
    signal.throwIfAborted();
    const prefix = '第 ' + (target.index + 1) + ' 镜';
    progress('预览 ' + (i + 1) + '/' + targets.length + ' · ' + prefix);
    const before = previous?.rows.find(r => r.target.shot.id === target.shot.id);
    const key = JSON.stringify(query(target));
    try {
      let info: Pick<ScenePreview, 'objects' | 'edits'> | undefined = before ?? (!i ? first : null) ?? infos.get(key);
      if (!info) {
        info = SceneInfoSchema.parse(await rpc('scene.info', query(target), { signal }));
        infos.set(key, info);
      }
      sources.push(before ?? { target, objects: info.objects, edits: info.edits });
    } catch (err) {
      if ((err as { code?: string })?.code === 'SCENE_UNAVAILABLE') {
        notes.push(prefix + ' · 没有三维源数据');
        continue;
      }
      throw err;
    }
  }
  signal.throwIfAborted();
  // 批量添加必须共用一个未占用的编号，后续选中并编辑时才能命中同一个新对象。
  if (!sources.length) throw new Error(notes.join('；') || '请选择动画片段。');
  if (typeof operations === 'string') {
    const added = newSceneObject(operations, sources.flatMap(s => s.objects));
    for (const { target, objects, edits } of sources) {
      const next = ObjectEditsSchema.safeParse([...edits, { id: added.id, added: true }]);
      if (!next.success) throw new Error('第 ' + (target.index + 1) + ' 镜已达到对象修改上限。');
      rows.push({ target, objects: [...objects, added], edits: next.data });
    }
    return { rows, notes, addedId: added.id };
  }
  for (const source of sources) {
    const { target, objects, edits } = source;
    const prefix = '第 ' + (target.index + 1) + ' 镜';
    const next = updateObjects(objects, edits, operations, selected, reference);
    if (next.ignored.length) notes.push(prefix + ' · ' + next.ignored.join('、'));
    if (!next.changed) {
      if (previous?.rows.includes(source)) rows.push(source);
      if (!next.ignored.length) notes.push(prefix + ' · 无变化');
      continue;
    }
    const kept = objects.filter(o => !Object.hasOwn(addedObjectLabels, o.kind) || next.edits.some(e => e.id === o.id));
    changed = true;
    rows.push({ target, objects: kept, edits: next.edits });
  }
  if (!changed) throw new Error(notes.join('；') || '画面没有变化，请检查选择和源数据。');
  return { rows, notes };
}

export async function renderChanges(project: Project, batch: Batch, signal: AbortSignal, progress: Progress) {
  const cache = new Map<string, SceneResult>();
  const replacements = new Map<string, SceneResult>();
  for (const [i, { target, edits }] of batch.rows.entries()) {
    signal.throwIfAborted();
    const shot = target.shot;
    progress('渲染 ' + (i + 1) + '/' + batch.rows.length + ' · 第 ' + (target.index + 1) + ' 镜');
    const data = { id: shot.placed.animation!.id, edits };
    const key = JSON.stringify(data);
    const result = cache.get(key) ?? SceneResultSchema.parse(await rpc('scene.render', data, { signal }));
    cache.set(key, result);
    replacements.set(shot.id, result);
  }
  signal.throwIfAborted();
  return replaceAnimations(project, replacements);
}
