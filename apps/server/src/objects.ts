import { join } from 'node:path';
import { z } from 'zod';
import { ObjectEditsSchema, SceneResultSchema } from '@vmaker/shared';
import { prepareGodot } from './animation/godot.js';
import { suggestScene } from './animation/scene-suggest.js';
import { loadStage, saveStage, sceneItems } from './animation/stage.js';
import { clipChecksum, commitTempFile, withMediaWorkspace } from './media-files.js';
import { StoreError } from './store.js';

const id = SceneResultSchema.shape.id;
const frame = z.number().int().min(0).max(1799);
const request = z.discriminatedUnion('method', [
  z.object({ method: z.literal('scene.info'), params: z.object({ id, frame: frame.optional() }).strict() }),
  z.object({ method: z.literal('scene.preview'), params: z.object({ id, frame, edits: ObjectEditsSchema.optional() }).strict() }),
  z.object({ method: z.literal('scene.render'), params: z.object({ id, edits: ObjectEditsSchema }).strict() }),
]);

export async function dispatchScene(method: string, params: unknown, root: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (method === 'scene.suggest') return suggestScene(params, root, signal);
  const parsed = request.safeParse({ method, params });
  if (!parsed.success) throw new StoreError('BAD_REQUEST', '片段编号、帧位置或对象修改无效，请重新选择。');
  const task = parsed.data;
  return withMediaWorkspace(root, async (dir, work) => {
    const source = await loadStage(dir, work, task.params.id, signal);
    const { frames, look, motion } = source;
    const index = task.method === 'scene.render' ? 0 : task.params.frame ?? 0;
    if (index >= frames) throw new StoreError('BAD_REQUEST', '当前帧超出源片段时长。');
    if (task.method === 'scene.info') {
      return { frames, edits: source.edits, objects: sceneItems(source, index) };
    }
    const edits = task.params.edits ?? source.edits;
    if (task.method === 'scene.render' && JSON.stringify(edits) === JSON.stringify(source.edits)) {
      return { id: source.id, frames };
    }
    const originId = source.originId ?? source.id;
    // 撤销全部改动时优先恢复原片，不做二次编码。缺原片时仍能从独立轨迹重绘。
    if (task.method === 'scene.render' && !edits.length && source.originId &&
        await clipChecksum(join(dir, originId + '.mp4')).catch(() => null) === originId) {
      return { id: originId, frames };
    }
    const godot = await prepareGodot(work, true, signal, look, join(root, '.scene-cache'));
    if (task.method === 'scene.preview') return godot.preview(motion, edits, index);
    const file = join(work, 'scene.mp4');
    await godot.edit(motion, edits, file, frames, originId);
    const digest = await clipChecksum(file);
    if (!digest) throw new Error('生成片段无效或超出大小限制。');
    await saveStage(dir, { id: digest, frames, motion, look, edits, originId }, signal);
    await commitTempFile(file, dir, digest + '.mp4', signal);
    return { id: digest, frames };
  });
}
