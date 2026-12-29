import {
  ImageAssetSchema,
  LibrarySchema,
  isBuiltin,
  type AssetImage,
  type ImageAsset,
  type LibraryAsset,
  type Project,
  type Shot,
} from '@vmaker/shared';
import { allCharacters, characterReferenceIds, imageParams } from './cinemaPrompt';
import { attachVisual, defaultPrompt, shotForm } from './generation';
import { rpc } from './rpc';
import { usageContext } from './usage';

type CharacterAsset = Extract<LibraryAsset, { kind: 'character' }>;

const NARRATOR_RE = /^(?:旁白|画外音|解说|字幕|系统|narrator|voiceover|vo)$/i;

export type CharacterSlot =
  | { kind: 'asset'; key: string; name: string; brief: string; asset: CharacterAsset; refId?: string; needsRef: boolean }
  | { kind: 'text'; key: string; name: string; brief: string; rawText: string; refId?: string; needsRef: boolean }
  | { kind: 'speaker'; key: string; name: string; brief: string; refId?: string; needsRef: boolean };

export type VideoConsistencyPlan = {
  videoCalls: number;
  charRefCalls: number;
  charRefNames: string[];
  keyframeCalls: number;
  reusedKeyframes: number;
  totalImageCalls: number;
};

export function isNarratorSpeaker(speaker?: string): boolean {
  const clean = speaker?.trim() ?? '';
  return !clean || NARRATOR_RE.test(clean);
}

function shortCharName(raw: string): string {
  const first = raw.trim().split(/[，,、：:；;。\s]/)[0]?.trim() || raw.trim();
  return Array.from(first).slice(0, 14).join('') || '主角';
}

/** 读取本镜已存在的定格画面（用于直接作为视频首帧，避免重复生图）。 */
export function existingShotKeyframe(shot: Shot): string | undefined {
  const selected = shot.choices[shot.selected];
  if (selected?.image?.id) return selected.image.id;
  if (shot.placed.image?.id) return shot.placed.image.id;
  for (let i = shot.choices.length - 1; i >= 0; i -= 1) {
    if (shot.choices[i]?.image?.id) return shot.choices[i].image!.id;
  }
  return undefined;
}

/** 识别本镜涉及的出镜角色及其参考图状态。 */
export function shotCharacterSlots(shot: Shot): CharacterSlot[] {
  const bound = allCharacters(shot.cinema);
  if (bound.length > 0) {
    return bound.map((asset, idx) => {
      const refId = asset.portrait?.id ?? asset.design?.sheet ?? (idx === 0 ? shot.cinema?.reference : undefined);
      const brief = (asset.portrait?.brief ?? asset.design?.brief ?? asset.description).trim() || asset.name;
      return {
        kind: 'asset',
        key: `asset:${asset.id}`,
        name: asset.name,
        brief,
        asset,
        refId,
        needsRef: !refId,
      };
    });
  }
  const textChar = shot.cinema?.character?.trim();
  if (textChar) {
    const refId = shot.cinema?.reference;
    return [{
      kind: 'text',
      key: `text:${textChar}`,
      name: shortCharName(textChar),
      brief: textChar,
      rawText: textChar,
      refId,
      needsRef: !refId,
    }];
  }
  const speaker = shot.speaker?.trim();
  if (speaker && !isNarratorSpeaker(speaker)) {
    const refId = shot.cinema?.reference;
    return [{
      kind: 'speaker',
      key: `speaker:${speaker}`,
      name: speaker,
      brief: `${speaker}，影视写实人物造型，清晰五官、稳定发型与完整服饰细节`,
      refId,
      needsRef: !refId,
    }];
  }
  return [];
}

/** 生成人物参考图（定妆照）的标准提示词。 */
export function characterReferencePrompt(name: string, brief: string): string {
  const detail = brief.trim().startsWith(name) ? brief.trim() : `${name}，${brief.trim()}`;
  const raw = `宽屏 16:9 影视角色定妆参考图，人物「${detail}」。正面半身至全身居中构图，五官、发型、衣着与随身道具清晰稳定，自然电影光影，简洁虚化背景，便于后续跨镜头保持人物一致，无文字无水印。`;
  const chars = Array.from(raw);
  return chars.length <= 1500 ? raw : chars.slice(0, 1500).join('');
}

function buildPortrait(brief: string, image: ImageAsset): AssetImage {
  const cleanBrief = Array.from(brief.trim()).slice(0, 500).join('');
  return {
    id: image.id,
    ...(cleanBrief ? { brief: cleanBrief } : {}),
    model: image.model,
  };
}

/** 将新生成的人物参考图写回本镜并同步到同片所有同角色镜头，保证整片一致。 */
export function propagateCharacterReference(project: Project, slot: CharacterSlot, image: ImageAsset): Project {
  const portrait = buildPortrait(slot.brief, image);
  let changed = false;
  const shots = project.shots.map((shot) => {
    const cinema = shot.cinema;
    if (slot.kind === 'asset') {
      const matchAsset = (c?: CharacterAsset) =>
        Boolean(c && (c.id === slot.asset.id || (c.name === slot.asset.name && !c.portrait && !c.design)));
      const hitPrimary = matchAsset(cinema?.characterAsset);
      const hitList = Boolean(cinema?.characterAssets?.some(matchAsset));
      const hitSpeaker = !hitPrimary && !hitList && !cinema?.character && !cinema?.reference
        && shot.speaker?.trim() === slot.asset.name && allCharacters(cinema).length === 0;
      if (!hitPrimary && !hitList && !hitSpeaker) return shot;
      changed = true;
      const patchChar = (c: CharacterAsset): CharacterAsset =>
        matchAsset(c) && !c.portrait && !c.design ? { ...c, portrait } : c;
      const nextPrimary = cinema?.characterAsset ? patchChar(cinema.characterAsset) : undefined;
      const nextList = cinema?.characterAssets?.map(patchChar);
      const nextRef = cinema?.reference ?? image.id;
      return {
        ...shot,
        cinema: {
          ...cinema,
          ...(nextPrimary ? { characterAsset: nextPrimary } : {}),
          ...(nextList ? { characterAssets: nextList } : {}),
          reference: nextRef,
        },
      };
    }
    if (slot.kind === 'text') {
      if (cinema?.character?.trim() !== slot.rawText || cinema.reference) return shot;
      changed = true;
      return { ...shot, cinema: { ...cinema, reference: image.id } };
    }
    if (
      shot.speaker?.trim() === slot.name
      && !cinema?.reference
      && !cinema?.character
      && allCharacters(cinema).length === 0
    ) {
      changed = true;
      return { ...shot, cinema: { ...cinema, reference: image.id } };
    }
    return shot;
  });
  return changed ? { ...project, shots } : project;
}

/** 预估视频镜头批量/单镜生成前，需要补齐的人物参考图与视频首帧图调用次数。 */
export function planVideoConsistency(shots: Shot[], indices?: number[]): VideoConsistencyPlan {
  const targets = indices ?? shots.map((_, i) => i).filter((i) => shotForm(shots[i]) === 'video');
  const resolvedCharKeys = new Set<string>();
  const charRefNames: string[] = [];
  let videoCalls = 0;
  let charRefCalls = 0;
  let keyframeCalls = 0;
  let reusedKeyframes = 0;

  for (const idx of targets) {
    const shot = shots[idx];
    if (!shot || shotForm(shot) !== 'video') continue;
    videoCalls += 1;
    if (existingShotKeyframe(shot)) {
      reusedKeyframes += 1;
      continue;
    }
    const slots = shotCharacterSlots(shot);
    for (const slot of slots) {
      if (slot.needsRef && !resolvedCharKeys.has(slot.key)) {
        resolvedCharKeys.add(slot.key);
        charRefCalls += 1;
        charRefNames.push(slot.name);
      }
    }
    if (slots.length > 0 || characterReferenceIds(shot.cinema).length > 0) {
      keyframeCalls += 1;
    }
  }

  return {
    videoCalls,
    charRefCalls,
    charRefNames,
    keyframeCalls,
    reusedKeyframes,
    totalImageCalls: charRefCalls + keyframeCalls,
  };
}

async function syncPortraitToLibrary(
  asset: CharacterAsset,
  brief: string,
  image: ImageAsset,
  signal: AbortSignal,
  call: typeof rpc,
): Promise<void> {
  if (isBuiltin(asset.id)) return;
  try {
    const raw = await call<unknown>('library.list.all', {}, { signal });
    const lib = LibrarySchema.parse(raw);
    const current = lib.assets.find((a): a is CharacterAsset => a.kind === 'character' && a.id === asset.id);
    if (!current || current.portrait?.id || current.design?.sheet) return;
    await call<unknown>('library.save.one', {
      revision: lib.revision,
      asset: { ...current, portrait: buildPortrait(brief, image) },
    }, { signal });
  } catch {
    // 素材库回写为尽力同步，不阻断当前镜头生成（例如离线测试或版本并发修改）
  }
}

export type PrepareVideoOptions = {
  usePlaced?: boolean;
  call?: typeof rpc;
  onStep?: (label: string) => void;
  onProject?: (next: Project, stage: 'charRef' | 'keyframe') => Promise<Project | void> | Project | void;
  syncLibrary?: boolean;
};

export type PrepareVideoResult = {
  project: Project;
  firstFrame?: string;
  generatedKeyframe?: ImageAsset;
};

/**
 * 调用视频生成模型前的一致性准备流水线：
 * 1. 若镜头已有定格首帧图，直接复用为视频首帧；
 * 2. 否则若出镜角色尚无人物参考图，先生成人物参考图并同步到同片同角色镜头（及自定义素材库）；
 * 3. 再基于全部人物参考图（+ 场景参考图）生成本镜一致的首帧图，作为视频生成模型的 firstFrame。
 */
export async function prepareVideoFirstFrame(
  project: Project,
  index: number,
  signal: AbortSignal,
  options: PrepareVideoOptions = {},
): Promise<PrepareVideoResult> {
  const call = options.call ?? rpc;
  let current = project;
  const label = `第 ${index + 1} 镜`;

  const initialShot = current.shots[index];
  if (!initialShot) throw new Error(`未找到${label}，请刷新工程后重试`);

  const reused = existingShotKeyframe(initialShot);
  if (reused) {
    return { project: current, firstFrame: reused };
  }

  // Stage 1: 确保所有出镜角色先有「人物参考图」
  const initialSlots = shotCharacterSlots(initialShot);
  for (const slot of initialSlots) {
    if (signal.aborted) return { project: current };
    const refreshedSlot = shotCharacterSlots(current.shots[index]).find((s) => s.key === slot.key);
    if (!refreshedSlot?.needsRef) continue;

    options.onStep?.(`${label}：先生成人物参考图「${refreshedSlot.name}」`);
    const rawChar = await call<unknown>('media.image.generate', {
      prompt: characterReferencePrompt(refreshedSlot.name, refreshedSlot.brief),
      ...usageContext(current.id, index),
    }, { signal });
    if (signal.aborted) return { project: current };
    const charImage = ImageAssetSchema.parse(rawChar);
    current = propagateCharacterReference(current, refreshedSlot, charImage);
    if (options.syncLibrary && refreshedSlot.kind === 'asset') {
      await syncPortraitToLibrary(refreshedSlot.asset, refreshedSlot.brief, charImage, signal, call);
    }
    const maybeSaved = await options.onProject?.(current, 'charRef');
    if (maybeSaved) current = maybeSaved;
  }

  if (signal.aborted) return { project: current };

  // Stage 2: 若本镜含人物参考图，先基于人物参考图（+ 场景参考图）生成一致的本镜首帧图
  const readyShot = current.shots[index];
  const charRefs = characterReferenceIds(readyShot.cinema);
  const sceneRef = readyShot.cinema?.sceneReference;
  if (charRefs.length > 0) {
    options.onStep?.(`${label}：基于人物参考图生成视频首帧图`);
    const promptShot = options.usePlaced ? { ...readyShot, draft: readyShot.placed } : readyShot;
    const kfPrompt = defaultPrompt(promptShot, current.shots[index - 1]);
    const rawKf = await call<unknown>('media.image.generate', {
      ...imageParams(kfPrompt, charRefs[0], sceneRef, charRefs),
      ...usageContext(current.id, index),
    }, { signal });
    if (signal.aborted) return { project: current };
    const keyframe = ImageAssetSchema.parse(rawKf);
    current = attachVisual(current, readyShot.id, { image: keyframe }, 'candidate');
    const maybeUpdated = await options.onProject?.(current, 'keyframe');
    if (maybeUpdated) current = maybeUpdated;
    return { project: current, firstFrame: keyframe.id, generatedKeyframe: keyframe };
  }

  // 无人物的纯空镜：若有场景参考图，可直接用作首帧
  if (sceneRef) {
    return { project: current, firstFrame: sceneRef };
  }

  return { project: current };
}
