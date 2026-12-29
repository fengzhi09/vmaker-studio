import type { Cinema, Project, Scene, Shot } from './index';

type CharacterAsset = NonNullable<Cinema['characterAsset']>;
type SceneAsset = NonNullable<Cinema['sceneAsset']>;

export type ProjectMediaKind = 'image' | 'video' | 'audio';
export type ProjectMediaUsage = 'scene' | 'motion' | 'texture' | 'voice' | 'sound' | 'reference';

export type ProjectMediaRef = {
  kind: ProjectMediaKind;
  id: string;
  shots: number[];
  usages: ProjectMediaUsage[];
};

const HEX64_RE = /^[0-9a-f]{64}$/;
const MAX_NAME_CHARS = 60;

function charLen(text: string): number {
  return Array.from(text).length;
}

function propReconstructionViewIds(asset: { propReconstruction?: { views: { sheet: string } | { front: string; left: string; back: string } } }): string[] {
  const views = asset.propReconstruction?.views;
  if (!views) return [];
  return 'sheet' in views ? [views.sheet] : [views.front, views.left, views.back];
}

function collect(project: Project): ProjectMediaRef[] {
  const map = new Map<string, { kind: ProjectMediaKind; id: string; shots: Set<number>; usages: Set<ProjectMediaUsage> }>();
  const add = (kind: ProjectMediaKind, id: string | undefined, shotNo: number | null, usage: ProjectMediaUsage) => {
    if (!id || !HEX64_RE.test(id)) return;
    const key = kind + ':' + id;
    let item = map.get(key);
    if (!item) {
      item = { kind, id, shots: new Set(), usages: new Set() };
      map.set(key, item);
    }
    if (shotNo !== null) item.shots.add(shotNo);
    item.usages.add(usage);
  };
  const collectScene = (scene: Scene, shotNo: number) => {
    if (scene.image) add('image', scene.image.id, shotNo, 'scene');
    if (scene.animation && !scene.animation.live) add('video', scene.animation.id, shotNo, 'scene');
  };
  // 分镜设定里绑定的素材只取真实媒体文件：定妆图、设计总图与场景图是 jpg；
  // modelSrc / design.src / propReconstruction.result.src 指向 models/*.glb，素材 id 是 UUID，均不属于媒体。
  const collectCharacterAsset = (asset: Cinema['characterAsset'], shotNo: number) => {
    if (!asset) return;
    add('image', asset.portrait?.id, shotNo, 'reference');
    add('image', asset.design?.sheet, shotNo, 'reference');
    for (const viewId of propReconstructionViewIds(asset)) add('image', viewId, shotNo, 'reference');
  };
  const collectCinema = (cinema: Cinema | undefined, shotNo: number) => {
    if (!cinema) return;
    add('image', cinema.reference, shotNo, 'reference');
    add('image', cinema.sceneReference, shotNo, 'reference');
    add('video', cinema.screenVideoId, shotNo, 'texture');
    collectCharacterAsset(cinema.characterAsset, shotNo);
    for (const asset of cinema.characterAssets ?? []) collectCharacterAsset(asset, shotNo);
    add('image', cinema.sceneAsset?.image?.id, shotNo, 'reference');
  };

  project.shots.forEach((shot: Shot, index: number) => {
    const shotNo = index + 1;
    collectScene(shot.placed, shotNo);
    for (const choice of shot.choices) collectScene(choice, shotNo);
    for (const layer of shot.motion?.layers ?? []) {
      add(layer.video ? 'video' : 'image', layer.src, shotNo, 'motion');
    }
    if (shot.motion?.trim?.src) add('video', shot.motion.trim.src, shotNo, 'motion');
    if (shot.voice?.id) add('audio', shot.voice.id, shotNo, 'voice');
    collectCinema(shot.cinema, shotNo);
    for (const clip of shot.models3d ?? []) {
      const outfit = clip.outfit;
      if (!outfit) continue;
      add('image', outfit.texture, shotNo, 'texture');
      add('image', outfit.sheet, shotNo, 'texture');
      add('image', outfit.reference, shotNo, 'texture');
    }
  });
  for (const clip of project.sounds ?? []) add('audio', clip.src, null, 'sound');

  return [...map.values()].map((item) => ({
    kind: item.kind,
    id: item.id,
    shots: [...item.shots].sort((a, b) => a - b),
    usages: [...item.usages],
  }));
}

/** 按工程 Schema 中的全部媒体引用枚举去重后的媒体条目，镜号从 1 开始。 */
export function collectProjectMediaRefs(project: Project): ProjectMediaRef[] {
  return collect(project);
}

function clampSpan(start: number, end: number, frames: number): { start: number; end: number } {
  const limit = Math.max(1, Math.floor(frames));
  const safeEnd = Math.min(Math.max(1, end), limit);
  const safeStart = Math.min(Math.max(0, start), Math.max(0, safeEnd - 1));
  return { start: safeStart, end: Math.max(safeStart + 1, safeEnd) };
}

export type MediaReplacement = { id: string; frames?: number };

/** 把缺失媒体引用替换为补回后的内容编号，并收紧被替换视频/声音的时间范围。 */
export function replaceProjectMedia(
  project: Project,
  kind: ProjectMediaKind,
  oldId: string,
  replacement: MediaReplacement,
): Project {
  if (!HEX64_RE.test(oldId) || !HEX64_RE.test(replacement.id)) return project;

  const replaceId = (value: string | undefined) => (value === oldId ? replacement.id : value);
  const replaceCharacterAsset = (asset: CharacterAsset): CharacterAsset => {
    const portraitChanged = asset.portrait?.id === oldId;
    const sheetChanged = asset.design?.sheet === oldId;
    const recon = asset.propReconstruction;
    const reconViews = recon && propReconstructionViewIds(asset).includes(oldId) ? recon.views : undefined;
    if (!portraitChanged && !sheetChanged && !reconViews) return asset;
    let next = asset;
    if (portraitChanged && asset.portrait) next = { ...next, portrait: { ...asset.portrait, id: replacement.id } };
    if (sheetChanged && asset.design) next = { ...next, design: { ...asset.design, sheet: replacement.id } };
    if (recon && reconViews) {
      // 只替换命中的参考视图；视图换成不同图片后，旧求解结果的 src/engine/IoU 已不再对应当前参考图，必须清除，
      // 避免界面把旧成绩当作新图已验证；旧 modelSrc 保留，确保已完成的成片三维画面不被破坏。
      const views = 'sheet' in reconViews
        ? { sheet: replacement.id }
        : {
            front: reconViews.front === oldId ? replacement.id : reconViews.front,
            left: reconViews.left === oldId ? replacement.id : reconViews.left,
            back: reconViews.back === oldId ? replacement.id : reconViews.back,
          };
      if (replacement.id !== oldId) {
        const { result: _stale, ...rest } = recon;
        next = { ...next, propReconstruction: { ...rest, views } };
      } else {
        next = { ...next, propReconstruction: { ...recon, views } };
      }
    }
    return next;
  };
  const replaceSceneAsset = (asset: SceneAsset): SceneAsset => {
    if (asset.image?.id !== oldId) return asset;
    return { ...asset, image: { ...asset.image, id: replacement.id } };
  };
  const replaceScene = (scene: Scene): Scene => {
    if (kind === 'image') {
      if (scene.image?.id !== oldId) return scene;
      return { ...scene, image: { ...scene.image, id: replacement.id } };
    }
    if (kind === 'video') {
      if (!scene.animation || scene.animation.live || scene.animation.id !== oldId) return scene;
      return {
        ...scene,
        animation: {
          ...scene.animation,
          id: replacement.id,
          ...(replacement.frames ? { frames: Math.min(1800, Math.max(1, Math.round(replacement.frames))) } : {}),
        },
      };
    }
    return scene;
  };

  const shots = project.shots.map((shot) => {
    const placed = replaceScene(shot.placed);
    const choices = shot.choices.map(replaceScene);
    let motion = shot.motion;
    let voice = shot.voice;
    let cinema = shot.cinema;
    let models3d = shot.models3d;

    if (kind === 'video' && motion) {
      const videoFrames = replacement.frames
        ? Math.min(1800, Math.max(1, Math.round(replacement.frames)))
        : (shot.placed.animation && !shot.placed.animation.live && shot.placed.animation.id === oldId
            ? shot.placed.animation.frames
            : undefined);
      const layers = motion.layers?.map((layer) => {
        if (!layer.video || layer.src !== oldId) return layer;
        const frames = videoFrames ?? layer.video.frames;
        const span = clampSpan(layer.video.start, layer.video.end, frames);
        return { ...layer, src: replacement.id, video: { ...layer.video, frames, ...span } };
      });
      let trim = motion.trim;
      if (trim && trim.src === oldId) {
        const frames = videoFrames ?? trim.end;
        const span = clampSpan(trim.start, trim.end, frames);
        trim = { ...trim, src: replacement.id, ...span };
      }
      motion = {
        ...motion,
        ...(layers ? { layers } : {}),
        ...(trim ? { trim } : {}),
      };
    } else if (kind === 'image' && motion?.layers) {
      motion = {
        ...motion,
        layers: motion.layers.map((layer) => (!layer.video && layer.src === oldId ? { ...layer, src: replacement.id } : layer)),
      };
    }

    if (kind === 'audio' && voice?.id === oldId) voice = { ...voice, id: replacement.id };
    if (kind === 'image' && cinema) {
      let next = cinema;
      if (next.reference === oldId) next = { ...next, reference: replacement.id };
      if (next.sceneReference === oldId) next = { ...next, sceneReference: replacement.id };
      if (next.characterAsset) {
        const characterAsset = replaceCharacterAsset(next.characterAsset);
        if (characterAsset !== next.characterAsset) next = { ...next, characterAsset };
      }
      if (next.characterAssets?.length) {
        let changed = false;
        const characterAssets = next.characterAssets.map((asset) => {
          const replaced = replaceCharacterAsset(asset);
          if (replaced !== asset) changed = true;
          return replaced;
        });
        if (changed) next = { ...next, characterAssets };
      }
      if (next.sceneAsset) {
        const sceneAsset = replaceSceneAsset(next.sceneAsset);
        if (sceneAsset !== next.sceneAsset) next = { ...next, sceneAsset };
      }
      cinema = next;
    }
    if (kind === 'video' && cinema?.screenVideoId === oldId) cinema = { ...cinema, screenVideoId: replacement.id };
    if (kind === 'image' && models3d) {
      models3d = models3d.map((clip) => {
        const outfit = clip.outfit;
        if (!outfit) return clip;
        const texture = replaceId(outfit.texture);
        const sheet = replaceId(outfit.sheet);
        const reference = replaceId(outfit.reference);
        if (texture === outfit.texture && sheet === outfit.sheet && reference === outfit.reference) return clip;
        const nextOutfit = { ...outfit };
        if (texture) nextOutfit.texture = texture;
        if (sheet) nextOutfit.sheet = sheet;
        else delete nextOutfit.sheet;
        if (reference) nextOutfit.reference = reference;
        else delete nextOutfit.reference;
        return { ...clip, outfit: nextOutfit };
      });
    }

    return {
      ...shot,
      choices,
      placed,
      ...(motion ? { motion } : {}),
      ...(voice ? { voice } : {}),
      ...(cinema ? { cinema } : {}),
      ...(models3d ? { models3d } : {}),
    };
  });

  let sounds = project.sounds;
  if (kind === 'audio' && sounds?.some((clip) => clip.src === oldId)) {
    sounds = sounds.map((clip) => {
      if (clip.src !== oldId) return clip;
      const sourceFrames = replacement.frames ? Math.max(1, Math.round(replacement.frames)) : clip.sourceFrames;
      const offset = clip.offset >= sourceFrames ? 0 : clip.offset;
      const frames = clip.loop ? clip.frames : Math.max(1, Math.min(clip.frames, sourceFrames - offset));
      const fadeIn = Math.min(clip.fadeIn, frames);
      const fadeOut = Math.min(clip.fadeOut, frames - fadeIn);
      return { ...clip, src: replacement.id, sourceFrames, offset, frames, fadeIn, fadeOut };
    });
  }

  return { ...project, shots, ...(sounds ? { sounds } : {}) };
}

/** 导入或另存副本时的独立名称：默认追加「副本」，已占用则递增编号，且不超过 60 字。 */
export function nextCopyName(name: string, existing: Iterable<string>): string {
  const taken = new Set(Array.from(existing));
  const cleaned = Array.from((name || '').trim() || '未命名项目').slice(0, MAX_NAME_CHARS).join('');
  const stem = cleaned.replace(/ 副本(?: \d+)?$/, '').trim() || '未命名项目';
  const suffixLength = (n: number) => charLen(n === 1 ? ' 副本' : ' 副本 ' + n);
  for (let n = 1; n < 10000; n += 1) {
    const suffix = n === 1 ? ' 副本' : ' 副本 ' + n;
    const room = MAX_NAME_CHARS - suffixLength(n);
    const base = Array.from(stem).slice(0, Math.max(1, room)).join('');
    const candidate = base + suffix;
    if (!taken.has(candidate)) return candidate;
  }
  return Array.from(cleaned + ' 副本').slice(0, MAX_NAME_CHARS).join('');
}
