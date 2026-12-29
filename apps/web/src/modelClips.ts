import { MAX_MODELS_PER_SHOT, type ModelAsset, type ModelClip, type ModelSpec, type Project, type Shot, type Vec3 } from '@vmaker/shared';

export type ModelHit = { id: string | number; count: number };
export type SelectionBox = { x: number; y: number; w: number; h: number };

declare global {
  interface Window {
    previewModel(canvas: HTMLCanvasElement, spec: ModelSpec, rotation: Vec3): Promise<void>;
    rankModels(canvas: HTMLCanvasElement, box: SelectionBox, map?: ImageData): ModelHit[];
    maskSourceHighlights(canvas: HTMLCanvasElement, overlay: HTMLCanvasElement): void;
    pickModels(canvas: HTMLCanvasElement, box: SelectionBox): string[];
    outlineModels(canvas: HTMLCanvasElement, overlay: HTMLCanvasElement, ids: string[], part?: string): void;
  }
}

export function newModelClip(shot: Shot, asset: ModelAsset): ModelClip {
  const items = shot.models3d ?? [];
  if (items.length >= MAX_MODELS_PER_SHOT) throw new Error('本镜已达到 3D 物体上限');
  const count = items.length;
  return {
    id: crypto.randomUUID(), asset, start: 0, end: shot.frames,
    x: 50 + (count % 2 ? 1 : -1) * Math.ceil(count / 2) * 10,
    y: 50, scale: 100, rotation: [0, 0, 0], spin: 0,
  };
}

export function resizeModels(clips: ModelClip[], before: number, after: number) {
  const resize = (frame: number) => Math.round(frame * after / before);
  return clips.map(clip => {
    const start = Math.min(after - 1, resize(clip.start));
    return { ...clip, start, end: Math.max(start + 1, resize(clip.end)) };
  });
}

export function withModels(project: Project, shot: Shot, models: ModelClip[]): Project {
  const next = { ...shot };
  if (models.length) next.models3d = models;
  else delete next.models3d;
  return { ...project, shots: project.shots.map(s => s === shot ? next : s) };
}

export function patchModel(project: Project, shot: Shot, id: string, patch: Partial<ModelClip>): Project {
  return withModels(project, shot, (shot.models3d ?? []).map(clip => {
    if (clip.id !== id) return clip;
    const next = { ...clip, ...patch };
    if (!next.outfit || next.asset.spec.base?.src !== clip.asset.spec.base?.src) delete next.outfit;
    if (!next.action || next.asset.spec.base?.src !== clip.asset.spec.base?.src) delete next.action;
    return next;
  }));
}

export function nextModelName(asset: ModelAsset, library: ModelAsset[]): string {
  const base = Array.from(asset.name.replace(/ · v\d+$/, '')).slice(0, 23).join('');
  let version = 2;
  const names = new Set([asset, ...library].map(a => a.name));
  while (names.has(base + ' · v' + version)) version++;
  return base + ' · v' + version;
}
