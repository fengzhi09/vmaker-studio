import { MAX_KEYS, type Motion, type MotionKey, type Project, type Overlay, type Pose, type Shot, type VisualLayer } from '@vmaker/shared';

declare global {
  interface Window {
    motionPose(layer: VisualLayer, frame: number): Pose;
    clearMotion(canvas: HTMLCanvasElement): void;
  }
}

export const DEFAULT_MAIN = { x: 50, y: 50, scale: 100 };
export const EMPTY_CROP = { left: 0, right: 0, top: 0, bottom: 0 };
export const TRANSITIONS = { black: '淡黑', white: '淡白', wipe: '向右划像', dissolve: '叠化' };
export const EASES = { linear: '匀速', in: '缓入', out: '缓出', smooth: '缓入缓出', hold: '保持' };

export function visualSources(shots: Shot[]) {
  const sources = new Map<string, { name: string; frames?: number }>();
  shots.forEach((shot, i) => {
    for (const item of [shot.placed, ...shot.choices]) {
      const media = item.animation ?? item.image;
      if (media && !sources.has(media.id)) sources.set(media.id, { name: `${i + 1} · ${item.title}`, frames: item.animation?.frames });
    }
    for (const layer of shot.motion?.layers ?? []) if (!sources.has(layer.src)) sources.set(layer.src, { name: layer.name, frames: layer.video?.frames });
  });
  return sources;
}

export function newOverlay(src: string, name: string, frames: number, sourceFrames?: number): Overlay {
  return {
    id: crypto.randomUUID(), src, name: Array.from(name.replace(/[\p{Cc}\p{Cs}]/gu, '').trim()).slice(0, 40).join('') || '画中画',
    x: 75, y: 32, scale: 36, start: 0, end: frames,
    ...(sourceFrames && { video: { frames: sourceFrames, start: 0, end: sourceFrames } }),
  };
}

export function updateVisual(motion: Motion, overlay: Overlay | undefined, layer: VisualLayer): Motion {
  if (!overlay) return { ...motion, main: layer };
  return { ...motion, layers: motion.layers?.map(item => item.id === overlay.id ? { ...item, ...layer } : item) };
}

export function withKey(layer: VisualLayer, frame: number, pose: Pose, ease?: MotionKey['ease']): VisualLayer {
  const keys = layer.keys ?? [];
  const existing = keys.find(k => k.frame === frame);
  if (!existing && keys.length >= MAX_KEYS) throw new Error(`每层最多 ${MAX_KEYS} 个关键帧`);
  const { x, y, scale } = pose;
  const next: MotionKey = { frame, x, y, scale, ease: ease ?? existing?.ease ?? 'smooth' };
  return { ...layer, keys: [...keys.filter(k => k.frame !== frame), next].sort((a, b) => a.frame - b.frame) };
}

export function poseAt(layer: VisualLayer, frame: number): Pose {
  const { x, y, scale } = window.motionPose(layer, frame);
  return { x, y, scale };
}

export function setPose(layer: VisualLayer, frame: number, pose: Pose): VisualLayer {
  return layer.keys?.length ? withKey(layer, frame, pose) : { ...layer, ...pose };
}

export function applyMotion(project: Project, shot: Shot, settings: Motion) {
  const motion = { ...settings };
  if (!motion.layers?.length) delete motion.layers;
  const next = { ...shot };
  if (motion.layers || motion.transition || motion.trim || motion.main) next.motion = motion;
  else delete next.motion;
  return { ...project, shots: project.shots.map(item => item === shot ? next : item) };
}
