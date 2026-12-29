import { AnimationAssetSchema, LiveAnimationSchema, ProjectSchema, type LiveAnimation, type ModelAsset, type Project, type Shot } from '@vmaker/shared';
import { attachVisual, MAX_CHOICES } from './generation';
import { rpc, type RenderProgress } from './rpc';

export function replaceSourceClip(project: Project, shot: Shot, data: { id: string; frames: number }, name: string): Project {
  const source = shot.placed.animation;
  if (!source || data.frames !== source.frames || !project.shots.includes(shot)) throw new Error('新镜头帧数或来源不符');
  const animation = AnimationAssetSchema.parse({ id: data.id, frames: data.frames, model: 'local', prompt: '更新建模 · ' + name });
  const next = attachVisual(project, shot.id, { animation }, 'automatic');
  const trim = shot.motion?.trim;
  if (trim?.src === source.id) {
    const updated = next.shots.find(item => item.id === shot.id)!;
    updated.motion = { ...updated.motion, trim: { ...trim, src: animation.id } };
  }
  return ProjectSchema.parse(next);
}

/** 原片与实时版共享剪辑区间。切回原片时保留可继续编辑的实时快照。 */
export function toggleLive(project: Project, shot: Shot, asset?: ModelAsset): Project {
  if (!shot.placed.animation || !project.shots.includes(shot)) throw new Error('请重新选择镜头');
  const { live, ...source } = shot.placed.animation;
  const choices = [...shot.choices];
  const version = (active: boolean) => choices.findIndex(c => c.animation?.id === source.id && !!c.animation.live === active);
  if (version(!!live) < 0) choices.push(shot.placed);
  let selected = version(!live);
  if (selected < 0) {
    if (!live && !asset) throw new Error('原生场景不可用');
    const animation = live ? source : { ...source, live: LiveAnimationSchema.parse({ asset }) };
    selected = choices.push({ ...shot.placed, animation }) - 1;
  }
  if (choices.length > MAX_CHOICES) throw new Error('候选已满，请先移除一个未上片版本，再切换预览。');
  const next = { ...shot, choices, selected, placed: { ...shot.placed, animation: choices[selected].animation } };
  return { ...project, shots: project.shots.map(s => s === shot ? next : s) };
}

function removeLiveParts(live: LiveAnimation, ids: number[], partStart?: number): LiveAnimation {
  if (!partStart) throw new Error('部件已改变，请重新选择');
  const omit = new Set(live.omit);
  for (const id of ids) if (id < partStart) omit.add(id);
  const { asset } = live;
  const parts = asset.spec.parts.filter((_, i) => !ids.includes(partStart + i));
  return { asset: { ...asset, spec: { ...asset.spec, parts } }, ...(omit.size && { omit: [...omit] }) };
}

export async function replaceSource(project: Project, shot: Shot, asset: ModelAsset, signal: AbortSignal,
  options: { omit?: number[]; partStart?: number; onProgress?: (progress: RenderProgress) => void } = {}) {
  const { omit, partStart, onProgress } = options;
  const clip = shot.placed.animation;
  if (!clip || !project.shots.includes(shot)) throw new Error('没有可替换的原镜头');
  const source = clip.id;
  if (clip.live) {
    signal.throwIfAborted();
    if (!asset.spec.base || asset.spec.base.src !== clip.live.asset.spec.base?.src) throw new Error('请选择同源模型版本');
    const change = omit ? removeLiveParts(clip.live, omit, partStart) : { ...clip.live, asset };
    const live = LiveAnimationSchema.parse(change);
    const placed = { ...shot.placed, animation: { ...clip, live } };
    const choices = shot.choices.map(c => c.animation?.id === source && c.animation.live
      ? { ...c, animation: { ...c.animation, live } } : c);
    const next = { ...shot, choices, placed };
    return { ...project, shots: project.shots.map(s => s === shot ? next : s) };
  }
  const result = await rpc<{ id: string; frames: number }>('model.replace.one', { source, asset, omit }, {
    signal,
    onRenderProgress: onProgress,
  });
  return replaceSourceClip(project, shot, result, asset.name);
}
