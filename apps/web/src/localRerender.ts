import {
  AnimationAssetSchema, ModelRerenderResultSchema, ProjectSchema,
  type Project, type Scene, type Shot,
} from '@vmaker/shared';
import { MAX_CHOICES, sameScene } from './generation';

export type LocalRerenderTarget = {
  shotId: string;
  shotNo: number;
  sourceId: string;
  frames: number;
};

/** 只列出当前已上片且由本机渲染的 3D 镜头；实时场景与付费视频不在范围内。 */
export function localRerenderTargets(project: Project): LocalRerenderTarget[] {
  const targets: LocalRerenderTarget[] = [];
  project.shots.forEach((shot, index) => {
    const clip = shot.placed.animation;
    if (!clip || clip.model !== 'local' || clip.live) return;
    if (!/^[a-f0-9]{64}$/.test(clip.id)) return;
    targets.push({ shotId: shot.id, shotNo: index + 1, sourceId: clip.id, frames: clip.frames });
  });
  return targets;
}

export type LocalRerenderApply = {
  project: Project;
  changed: boolean;
  animationId: string;
};

/**
 * 把重渲结果应用到指定镜头：只改该镜头的候选与上片，原片强制保留为候选，
 * 已存在同 id 候选时直接复用而不改写它；其余镜头字段（音频、时长、文字、剪辑）保持不变。
 */
export function applyLocalRerender(
  project: Project,
  shotId: string,
  sourceId: string,
  input: unknown,
): LocalRerenderApply {
  const data = ModelRerenderResultSchema.parse(input);
  const index = project.shots.findIndex((shot) => shot.id === shotId);
  if (index < 0) throw new Error('镜头已不存在，未应用本次重渲结果。');
  const shot = project.shots[index]!;
  const current = shot.placed.animation;
  if (!current || current.model !== 'local' || current.live) {
    throw new Error('该镜头已不是本机 3D 镜头，未应用本次重渲结果。');
  }
  if (current.id !== sourceId) throw new Error('镜头画面已改变，未应用本次重渲结果。');
  if (data.frames !== current.frames) {
    throw new Error('重渲镜头时长与原镜头不一致，未应用本次重渲结果。');
  }
  if (data.id === sourceId) return { project, changed: false, animationId: data.id };

  const existing = shot.choices.find((choice) => choice.animation?.id === data.id);
  const animation = existing?.animation
    ? existing.animation
    : AnimationAssetSchema.parse({
      id: data.id,
      frames: data.frames,
      model: 'local',
      prompt: current.prompt,
    });
  const candidate: Scene = existing
    ? structuredClone(existing)
    : {
      title: shot.placed.title,
      caption: shot.placed.caption,
      style: shot.placed.style,
      accent: shot.placed.accent,
      animation: structuredClone(animation),
    };
  const original = shot.placed;
  const desired: Scene[] = [];
  const push = (scene: Scene) => {
    if (!desired.some((item) => sameScene(item, scene))) desired.push(scene);
  };
  for (const choice of shot.choices) push(choice);
  push(original);
  push(candidate);
  const protectedScene = (scene: Scene) => sameScene(scene, original) || sameScene(scene, candidate);
  while (desired.length > MAX_CHOICES) {
    const template = desired.findIndex((scene) => !protectedScene(scene) && !scene.animation && !scene.image);
    const drop = template >= 0 ? template : desired.findIndex((scene) => !protectedScene(scene));
    if (drop < 0) break;
    desired.splice(drop, 1);
  }
  const selected = desired.findIndex((scene) => sameScene(scene, candidate));
  if (selected < 0) throw new Error('候选已满，未应用本次重渲结果。');
  const trim = shot.motion?.trim;
  const motion = trim?.src === sourceId
    ? { ...shot.motion!, trim: { ...trim, src: data.id } }
    : shot.motion;
  const nextShot: Shot = {
    ...shot,
    choices: desired,
    selected,
    placed: structuredClone(desired[selected]!),
    ...(motion !== shot.motion ? { motion } : {}),
  };
  const next: Project = {
    ...project,
    shots: project.shots.map((item, i) => (i === index ? nextShot : item)),
  };
  return { project: ProjectSchema.parse(next), changed: true, animationId: data.id };
}
